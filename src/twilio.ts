import crypto from "node:crypto";
import type { AppConfig } from "./config.js";
import { twilioConfigured } from "./config.js";
import type { Outbox } from "./store/stores.js";
import { newId } from "./store/stores.js";
import type { OutboxMessage } from "./types.js";

/** Twilio request signature: base64(HMAC-SHA1(authToken, url + sorted(key+value)...)). */
export function computeTwilioSignature(authToken: string, url: string, params: Record<string, string> = {}): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + (params[k] ?? ""), url);
  return crypto.createHmac("sha1", authToken).update(Buffer.from(data, "utf8")).digest("base64");
}

export function validateTwilioSignature(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: Record<string, string> = {},
): boolean {
  if (!signature) return false;
  const expected = computeTwilioSignature(authToken, url, params);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Short-lived token tying a ConversationRelay socket to a call we issued TwiML for. */
export function relayToken(secret: string, callSid: string): string {
  return crypto.createHmac("sha256", secret).update(`relay:${callSid}`).digest("hex").slice(0, 32);
}

export interface Messenger {
  sendSms(to: string, body: string, kind: OutboxMessage["kind"]): Promise<OutboxMessage>;
}

/**
 * Thin Twilio REST client using fetch (no SDK needed). When Twilio credentials
 * are missing it runs in dry-run mode: messages are written to the outbox only,
 * which is what tests and the local simulator use.
 */
export class TwilioClient implements Messenger {
  constructor(
    private readonly cfg: AppConfig,
    private readonly outbox: Outbox,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get live(): boolean {
    return twilioConfigured(this.cfg);
  }

  private async post(path: string, form: Record<string, string>): Promise<any> {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${this.cfg.twilioAccountSid}/${path}`;
    const auth = Buffer.from(`${this.cfg.twilioAccountSid}:${this.cfg.twilioAuthToken}`).toString("base64");
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    const json = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(json?.message ?? `Twilio HTTP ${res.status}`);
    return json;
  }

  async sendSms(to: string, body: string, kind: OutboxMessage["kind"]): Promise<OutboxMessage> {
    const msg: OutboxMessage = { id: newId("sms"), to, body, kind, status: "dry-run", at: new Date().toISOString() };
    if (!to) {
      msg.status = "failed";
      msg.error = "no recipient";
      return this.outbox.add(msg);
    }
    if (this.live) {
      try {
        const res = await this.post("Messages.json", { To: to, From: this.cfg.twilioPhoneNumber, Body: body });
        msg.status = "sent";
        msg.providerId = res.sid;
      } catch (err) {
        msg.status = "failed";
        msg.error = (err as Error).message;
      }
    }
    return this.outbox.add(msg);
  }

  /** Point the browser-calls TwiML App at this server (the tunnel URL can change between restarts). */
  async updateVoiceApp(): Promise<void> {
    if (!this.live || !this.cfg.twilioTwimlAppSid || !this.cfg.publicBaseUrl.startsWith("https://")) return;
    await this.post(`Applications/${this.cfg.twilioTwimlAppSid}.json`, {
      VoiceUrl: `${this.cfg.publicBaseUrl}/twilio/client-voice`,
      VoiceMethod: "POST",
    });
  }

  /** Outbound call for the "Call me" demo button. Cynthia runs exactly as on an inbound call. */
  async callOut(to: string, profileId: string): Promise<{ sid: string }> {
    if (!this.live) throw new Error("Twilio is not configured (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER)");
    if (!this.cfg.publicBaseUrl.startsWith("https://")) throw new Error("PUBLIC_BASE_URL must be an https URL");
    const res = await this.post("Calls.json", {
      To: to,
      From: this.cfg.twilioPhoneNumber,
      Url: `${this.cfg.publicBaseUrl}/twilio/voice?profile=${encodeURIComponent(profileId)}`,
      Method: "POST",
      TimeLimit: String(this.cfg.demoCallMaxSeconds),
      Timeout: "25",
    });
    return { sid: res.sid };
  }
}
