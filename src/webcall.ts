import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import type { AppContext } from "./app.js";
import { CallSession, type RelayOut } from "./agent/session.js";
import type { Messenger } from "./twilio.js";
import type { OutboxMessage } from "./types.js";
import { welcomeGreeting } from "./twiml.js";
import type { CallerLink } from "./ownerhub.js";
import type { BusinessProfile } from "./types.js";
import { voiceAccessToken, voiceClientConfigured } from "./voicetoken.js";
import { isOpenNow } from "./agent/session.js";

/** Can a website caller be put through to the owner's real phone right now? (Twilio set up, number known, open hours) */
export function phoneTransferReady(ctx: AppContext, p: BusinessProfile): boolean {
  return (
    voiceClientConfigured(ctx.cfg) &&
    ctx.cfg.publicBaseUrl.startsWith("https://") &&
    Boolean(p.handover.ownerPhone || ctx.cfg.ownerPhone) &&
    p.handover.mode === "transfer" &&
    isOpenNow(p, ctx.clock())
  );
}

/**
 * "Talk to Cynthia" in the browser. The page does speech-to-text and text-to-speech
 * itself (Web Speech API), so this socket only carries text, exactly like a
 * ConversationRelay call does. The same CallSession answers, with the same
 * grounding rules, booking tools and handovers as a phone call.
 *
 *   in:  start {profileId} | say {text} | interrupt {heard} | hangup
 *        | rtc {data} | chat {text}            (while talking to a person after a transfer)
 *   out: ready {business, maxTurns} | text {token, last} | sms {kind, body}
 *        | transfer {stage: ringing|accepted|connected|failed|ended, who} | rtc {data} | chat {from, text}
 *        | end {action, reason, summary} | error {message}
 *
 * Text messages a real call would send (booking confirmations, owner alerts) are
 * shown on the page instead of being sent, so a demo never texts anyone.
 */
export const WEB_MAX_TURNS = 20;
export const WEB_MAX_CHARS = 300;
const WEB_IDLE_MS = 3 * 60_000;
/** While on hold or talking to a person there may be long silences on the socket. */
const WEB_TRANSFER_IDLE_MS = 30 * 60_000;
/** Partial transcripts arriving within this window are merged into one turn. */
export const WEB_MERGE_MS = 900;

/** Calls per IP per hour, to keep the public demo affordable. */
export class WebCallLimiter {
  private hits = new Map<string, number[]>();
  constructor(private readonly perHour = 6, private readonly clock: () => number = Date.now) {}

  allow(ip: string): boolean {
    const now = this.clock();
    const recent = (this.hits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= this.perHour) {
      this.hits.set(ip, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(ip, recent);
    return true;
  }
}

/** Shows would-be SMS on the page instead of sending them. */
class PageMessenger implements Messenger {
  constructor(private readonly push: (m: OutboxMessage) => void) {}

  async sendSms(to: string, body: string, kind: OutboxMessage["kind"]): Promise<OutboxMessage> {
    const msg: OutboxMessage = { id: crypto.randomUUID(), to, body, kind, status: "dry-run", at: new Date().toISOString() };
    this.push(msg);
    return msg;
  }
}

/** What a caller could actually say: drops control characters, markup and code-like symbols. */
export function cleanSpeech(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f<>{}\[\]`\\|^~]/g, " ").replace(/\s+/g, " ").trim();
}

/** A phone number said in the caller's words, normalised to +digits, or "". */
export function extractPhone(text: string): string {
  const m = /(\+?\d[\d\s().-]{6,18}\d)/.exec(text.replace(/\bplus\s*(?=\d)/gi, "+"));
  if (!m) return "";
  const digits = m[1].replace(/[^\d]/g, "");
  if (digits.length < 7 || digits.length > 15) return "";
  return (m[1].trim().startsWith("+") ? "+" : "") + digits;
}

export function handleWebCallSocket(ctx: AppContext, ws: WebSocket, req: IncomingMessage, limiter: WebCallLimiter): void {
  let session: CallSession | null = null;
  let turns = 0;
  let idle: NodeJS.Timeout | undefined;
  let pending = "";
  let flush: NodeJS.Timeout | undefined;
  /** Warm transfer in progress (ringing the owner or talking to them). */
  let transferId: string | null = null;
  let transferVia: "console" | "phone" = "console";
  let human = false;

  const send = (msg: object) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const bumpIdle = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => ws.close(4008, "idle"), transferId ? WEB_TRANSFER_IDLE_MS : WEB_IDLE_MS);
    idle.unref?.();
  };
  bumpIdle();

  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    bumpIdle();
    switch (msg.type) {
      case "start": {
        if (session) return;
        const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "?").split(",")[0].trim();
        if (!limiter.allow(ip)) {
          send({ type: "error", message: "You've reached the demo limit for this hour. Please try again later." });
          ws.close(4029, "rate limited");
          return;
        }
        const profile = ctx.stores.profiles.get(String(msg.profileId ?? "")) ?? ctx.stores.profiles.get(ctx.cfg.defaultProfileId);
        if (!profile) {
          send({ type: "error", message: "Unknown demo business." });
          ws.close(4004, "unknown profile");
          return;
        }
        const callSid = `WEB${crypto.randomUUID().replace(/-/g, "").slice(0, 29)}`;
        const who = profile.handover.ownerLabel ?? "the team";
        const link: CallerLink = {
          send,
          accepted: () => send({ type: "transfer", stage: "accepted", who }),
          connected: () => {
            human = true;
            session?.transferConnected();
            send({ type: "transfer", stage: "connected", who });
          },
          failed: (why) => {
            if (!transferId) return;
            transferId = null;
            human = false;
            send({ type: "transfer", stage: "failed", who });
            session?.transferFailed(why);
            bumpIdle();
          },
          ownerLeft: () => {
            if (!transferId) return;
            transferId = null;
            human = false;
            send({ type: "transfer", stage: "ended", who });
            setTimeout(() => ws.close(1000, "owner hung up"), 300);
          },
          log: (from, text) => session?.logHuman(from, text),
        };
        const relay = (m: RelayOut) => {
          if (m.type === "text") send({ type: "text", token: m.token, last: m.last });
          else {
            let data: any = {};
            try {
              data = JSON.parse(m.handoffData);
            } catch {
              /* keep empty */
            }
            send({ type: "end", action: data.action ?? "end", reason: data.reason ?? "", summary: data.summary ?? "" });
          }
        };
        session = new CallSession({
          cfg: ctx.cfg,
          profile,
          llm: ctx.llm,
          calendar: ctx.calendar,
          messenger: new PageMessenger((m) => {
            if (m.kind === "booking-confirmation") send({ type: "sms", kind: m.kind, body: m.body });
          }),
          stores: ctx.stores,
          clock: ctx.clock,
          send: relay,
          call: { callSid, from: "", to: "web", direction: "web" },
          transferAvailable: () => ctx.owners.isOnline() || phoneTransferReady(ctx, profile),
          onTransfer: (reason, summary, briefing) => {
            const rec = session!.record;
            const preferPhone = profile.handover.webTransfer === "phone";
            if ((preferPhone || !ctx.owners.isOnline()) && phoneTransferReady(ctx, profile)) {
              // ring the owner's real phone: the caller's browser dials through Twilio and is bridged after the briefing
              const id = `T${crypto.randomUUID().replace(/-/g, "")}`;
              ctx.handoffs.set(id, {
                business: profile.name,
                reason,
                summary,
                caller: rec.from,
                accepted: false,
                at: Date.now(),
                link,
                ownerPhone: profile.handover.ownerPhone || ctx.cfg.ownerPhone,
                profileId: profile.id,
              });
              transferId = id;
              transferVia = "phone";
              bumpIdle();
              send({ type: "transfer", stage: "ringing", via: "phone", who });
              send({ type: "voice-token", token: voiceAccessToken(ctx.cfg, `web-${callSid.slice(3, 19)}`), transferId: id });
              void briefing.then((s) => {
                const h = ctx.handoffs.get(id);
                if (h) h.summary = s;
              });
              // the browser never managed to place the call
              setTimeout(() => {
                if (transferId === id && !human && !ctx.handoffs.get(id)?.accepted) {
                  ctx.handoffs.delete(id);
                  link.failed("no-answer");
                }
              }, 60_000).unref?.();
              return;
            }
            const id = ctx.owners.ring(
              {
                business: profile.name,
                profileId: profile.id,
                reason,
                summary,
                callerNumber: rec.from,
                transcript: rec.transcript
                  .filter((l) => l.role !== "system")
                  .map((l) => ({ role: l.role === "caller" ? ("caller" as const) : ("cynthia" as const), text: l.text.replace(/^\(greeting\) /, "") })),
              },
              link,
            );
            if (!id) {
              // the owner went offline a moment ago
              setTimeout(() => session?.transferFailed("no-answer"), 0);
              return;
            }
            transferId = id;
            transferVia = "console";
            bumpIdle();
            send({ type: "transfer", stage: "ringing", via: "console", who });
            void briefing.then((s) => transferId === id && ctx.owners.briefing(id, s));
          },
        });
        ctx.sessions.set(callSid, session);
        send({ type: "ready", business: profile.name, maxTurns: WEB_MAX_TURNS, greeting: welcomeGreeting(profile) });
        console.log(`[webcall] ${callSid} started (${profile.id})`);
        break;
      }
      case "phone-failed": {
        // the caller's browser could not place the call to the owner's phone (no mic, blocked, SDK error)
        if (transferVia !== "phone" || !transferId || human) return;
        const h = ctx.handoffs.get(transferId);
        ctx.handoffs.delete(transferId);
        h?.link?.failed("no-answer");
        break;
      }
      case "rtc": {
        // WebRTC offer/answer/ICE for the live audio with the owner (small JSON only)
        if (!human || !transferId || JSON.stringify(msg.data ?? null).length > 20_000) return;
        ctx.owners.fromCaller(transferId, { type: "rtc", data: msg.data });
        break;
      }
      case "chat": {
        if (!human || !transferId) return;
        const text = cleanSpeech(String(msg.text ?? "")).slice(0, WEB_MAX_CHARS);
        if (!text) return;
        ctx.owners.fromCaller(transferId, { type: "chat", text });
        session?.logHuman("caller", text);
        break;
      }
      case "say": {
        if (!session || transferId) return;
        const text = cleanSpeech(String(msg.text ?? "")).slice(0, WEB_MAX_CHARS);
        if (!text) return;
        // Some phone browsers send growing partial transcripts ("Hi", "Hi my", "Hi my name"...).
        // Merge anything said within a short window into one turn so each utterance is one AI request.
        pending = !pending || text.startsWith(pending) ? text : pending.startsWith(text) ? pending : `${pending} ${text}`;
        if (flush) clearTimeout(flush);
        flush = setTimeout(() => {
          const said = pending;
          pending = "";
          if (!session || !said) return;
          if (++turns > WEB_MAX_TURNS) {
            send({ type: "end", action: "end", reason: "demo-limit", summary: "Demo turn limit reached." });
            ws.close(1000, "turn limit");
            return;
          }
          const spokenNumber = extractPhone(said);
          // only a full international number counts; otherwise Cynthia asks for the country code
          if (spokenNumber.startsWith("+")) session.setCallerNumber(spokenNumber);
          void session.handlePrompt(said);
        }, WEB_MERGE_MS);
        break;
      }
      case "interrupt":
        session?.handleInterrupt(String(msg.heard ?? ""));
        break;
      case "hangup":
        ws.close(1000, "hangup");
        break;
      default:
        break;
    }
  });

  ws.on("close", () => {
    if (idle) clearTimeout(idle);
    if (flush) clearTimeout(flush);
    if (transferId && transferVia === "phone") ctx.handoffs.delete(transferId);
    else if (transferId) ctx.owners.callerLeft(transferId);
    const s = session;
    if (!s) return;
    void s.finalize().finally(() => ctx.sessions.delete(s.record.callSid));
  });
}
