import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, type AppConfig } from "../src/config.js";
import { createStores, type Stores } from "../src/store/stores.js";
import { Calendar } from "../src/calendar.js";
import { TwilioClient } from "../src/twilio.js";
import type { BusinessProfile } from "../src/types.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../src/agent/llm.js";
import { CallSession, type RelayOut } from "../src/agent/session.js";

/** Monday 18 January 2027 09:00 London (GMT). */
export const MONDAY_9AM = new Date("2027-01-18T09:00:00Z");

export function testEnv(overrides: Partial<AppConfig> = {}, now: Date = MONDAY_9AM) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ada-test-"));
  const cfg = loadConfig({
    dataDir,
    profilesDir: path.resolve("profiles"),
    publicBaseUrl: "https://ada.example.test",
    twilioAccountSid: "",
    twilioAuthToken: "",
    twilioPhoneNumber: "",
    ownerPhone: "+15550000001",
    llmApiKey: "",
    speechMsPerChar: 0,
    sessionSecret: "test-secret",
    ...overrides,
  });
  const clock = () => now;
  const stores: Stores = createStores(cfg.dataDir, cfg.profilesDir);
  const calendar = new Calendar(stores.bookings, clock);
  const twilio = new TwilioClient(cfg, stores.outbox);
  const profile = (id = "oakwood-dental") => stores.profiles.get(id) as BusinessProfile;
  const cleanup = () => fs.rmSync(dataDir, { recursive: true, force: true });
  return { cfg, clock, stores, calendar, twilio, profile, cleanup };
}

/** LLM double that returns queued responses and records every request it saw. */
export class ScriptedLlm implements LlmClient {
  requests: LlmRequest[] = [];
  constructor(private readonly queue: LlmResponse[]) {}
  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push({ ...req, messages: JSON.parse(JSON.stringify(req.messages)) });
    const next = this.queue.shift() ?? { text: "Okay.", toolCalls: [] };
    if (next.text) for (const w of next.text.split(/(?<= )/)) req.onText?.(w);
    return next;
  }
}

export function makeSession(env: ReturnType<typeof testEnv>, llm: LlmClient, profileId = "oakwood-dental") {
  const sent: RelayOut[] = [];
  const session = new CallSession({
    cfg: env.cfg,
    profile: env.profile(profileId),
    llm,
    calendar: env.calendar,
    messenger: env.twilio,
    stores: env.stores,
    clock: env.clock,
    send: (m) => sent.push(m),
    call: { callSid: "CAtest", from: "+447700900123", to: "+15005550006", direction: "inbound" },
  });
  const spoken = () =>
    sent
      .filter((m): m is Extract<RelayOut, { type: "text" }> => m.type === "text")
      .map((m) => m.token)
      .join("")
      .trim();
  return { session, sent, spoken };
}

export const tc = (name: string, args: Record<string, unknown>, id = `t_${name}`) => ({ id, name, arguments: JSON.stringify(args) });
