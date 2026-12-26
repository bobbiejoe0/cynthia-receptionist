import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { loadConfig, type AppConfig } from "./config.js";
import { createApp } from "./app.js";
import { RuleBasedLlm } from "./agent/mockLlm.js";
import type { LlmClient } from "./agent/llm.js";
import type { BusinessProfile } from "./types.js";

/**
 * Local ConversationRelay simulator. It plays Twilio's part end to end:
 *   1. POST /twilio/voice like Twilio does when a call arrives, read the TwiML
 *   2. open the WebSocket named in <ConversationRelay url=...> with its <Parameter>s
 *   3. send "setup", then caller "prompt" messages, collecting Cynthia's "text" tokens
 *   4. on "end", POST the handoff to /twilio/connect-action like Twilio would
 * With the rule-based mock LLM it is fully deterministic (used by `npm test`);
 * with --live it talks to the real LLM from .env.
 */

export interface SimStep {
  caller: string;
  /** Optional follow-up if a live model asks for confirmation instead of acting. */
  followUpIfNoBooking?: string;
}

export interface SimTurn {
  caller: string;
  ada: string;
}

export interface SimResult {
  turns: SimTurn[];
  ended: { handoffData: any } | null;
  connectActionTwiml: string | null;
  bookings: ReturnType<ReturnType<typeof createApp>["ctx"]["stores"]["bookings"]["all"]>;
  outbox: ReturnType<ReturnType<typeof createApp>["ctx"]["stores"]["outbox"]["all"]>;
  callRecord: ReturnType<ReturnType<typeof createApp>["ctx"]["stores"]["calls"]["get"]>;
  checks: { name: string; pass: boolean; detail?: string }[];
}

export const DEFAULT_SCRIPT: SimStep[] = [
  { caller: "Hi, what time are you open on Saturday?" },
  { caller: "Great. I'd like to book a check-up on Tuesday at 10am please." },
  { caller: "My name is Sam Taylor.", followUpIfNoBooking: "Yes, that's right, please go ahead and book it." },
  { caller: "One more thing, do you do Invisalign braces?" },
];

/** Monday 18 January 2027, 10:00 in London: the practice is open, so handover = live transfer. */
export const SIM_CLOCK = () => new Date("2027-01-18T10:00:00Z");

export async function runSimulation(opts: {
  llm?: (profile: BusinessProfile) => LlmClient;
  script?: SimStep[];
  log?: (line: string) => void;
  turnTimeoutMs?: number;
  cfg?: Partial<AppConfig>;
} = {}): Promise<SimResult> {
  const log = opts.log ?? (() => undefined);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ada-sim-"));
  const cfg = loadConfig({
    dataDir,
    publicBaseUrl: "https://ada.example.test",
    twilioAccountSid: "",
    twilioAuthToken: "",
    twilioPhoneNumber: "+15005550006",
    ownerPhone: "+15550000001",
    sessionSecret: "simulator-secret",
    validateTwilioSignature: true, // exercises the relay token check
    speechMsPerChar: 0,
    sendSummarySms: true,
    adminPassword: "",
    ...opts.cfg,
  });
  const profile = JSON.parse(fs.readFileSync(path.join(cfg.profilesDir, `${cfg.defaultProfileId}.json`), "utf8")) as BusinessProfile;
  const llm = opts.llm ? opts.llm(profile) : new RuleBasedLlm(profile, SIM_CLOCK);
  const ada = createApp(cfg, { llm, clock: SIM_CLOCK });
  const port = await ada.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const callSid = "CA" + "5".repeat(32);
  const caller = "+447700900123"; // Ofcom drama number

  const checks: SimResult["checks"] = [];
  const check = (name: string, pass: boolean, detail?: string) => {
    checks.push({ name, pass, detail });
    log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  };

  try {
    // 1. Incoming call webhook
    const voice = await fetch(`${base}/twilio/voice`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ CallSid: callSid, From: caller, To: cfg.twilioPhoneNumber, Direction: "inbound" }),
    });
    const twiml = await voice.text();
    const wsUrl = /<ConversationRelay[^>]*\surl="([^"]+)"/.exec(twiml)?.[1] ?? "";
    const greeting = /welcomeGreeting="([^"]+)"/.exec(twiml)?.[1] ?? "";
    const params = Object.fromEntries([...twiml.matchAll(/<Parameter name="([^"]+)" value="([^"]*)"\/>/g)].map((m) => [m[1], m[2]]));
    check("TwiML connects to ConversationRelay over wss", wsUrl.startsWith("wss://") && wsUrl.endsWith("/relay"), wsUrl);
    check("Greeting names the business and discloses recording", greeting.includes(profile.name) && /recorded/i.test(greeting));
    log(`ADA:    ${greeting.replace(/&apos;/g, "'")}`);

    // 2. Open the relay socket (locally instead of wss://public-host)
    const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
    await new Promise<void>((res, rej) => {
      ws.once("open", () => res());
      ws.once("error", rej);
    });
    const inbox: any[] = [];
    let wake: (() => void) | null = null;
    ws.on("message", (raw) => {
      inbox.push(JSON.parse(raw.toString()));
      wake?.();
    });
    const closed = new Promise<void>((r) => ws.once("close", () => r()));

    ws.send(
      JSON.stringify({
        type: "setup",
        sessionId: "VX" + "1".repeat(32),
        accountSid: "AC" + "0".repeat(32),
        callSid,
        from: caller,
        to: cfg.twilioPhoneNumber,
        direction: "inbound",
        customParameters: params,
      }),
    );

    const turns: SimTurn[] = [];
    let ended: SimResult["ended"] = null;

    const say = async (text: string): Promise<string> => {
      log(`CALLER: ${text}`);
      ws.send(JSON.stringify({ type: "prompt", voicePrompt: text, lang: profile.language, last: true }));
      let spoken = "";
      const deadline = Date.now() + (opts.turnTimeoutMs ?? 20_000);
      for (;;) {
        while (inbox.length) {
          const m = inbox.shift();
          if (m.type === "text") {
            spoken += m.token;
            if (m.last) {
              const line = spoken.trim();
              turns.push({ caller: text, ada: line });
              log(`ADA:    ${line}`);
              if (inbox[0]?.type === "end" || !line) continue; // let a trailing "end" be consumed too
              return line;
            }
          } else if (m.type === "end") {
            ended = { handoffData: JSON.parse(m.handoffData) };
            log(`RELAY:  end session -> ${m.handoffData}`);
            if (!turns.find((t) => t.caller === text)) turns.push({ caller: text, ada: spoken.trim() });
            return spoken.trim();
          }
        }
        if (Date.now() > deadline) throw new Error(`timed out waiting for Cynthia to answer "${text}"`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 200);
        });
      }
    };

    const script = opts.script ?? DEFAULT_SCRIPT;
    for (const step of script) {
      if (ended) break;
      await say(step.caller);
      if (step.followUpIfNoBooking && ada.ctx.stores.bookings.all().length === 0 && !ended) await say(step.followUpIfNoBooking);
    }

    // a trailing "end" can arrive just after the last text token
    for (let i = 0; i < 10 && !ended; i++) {
      const m = inbox.find((x) => x.type === "end");
      if (m) {
        ended = { handoffData: JSON.parse(m.handoffData) };
        log(`RELAY:  end session -> ${m.handoffData}`);
      } else await new Promise((r) => setTimeout(r, 50));
    }

    // 3. Twilio calls the <Connect action> URL with the handoff data
    let connectActionTwiml: string | null = null;
    if (ended) {
      const r = await fetch(`${base}/twilio/connect-action?profile=${profile.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          CallSid: callSid,
          From: caller,
          To: cfg.twilioPhoneNumber,
          SessionStatus: "ended",
          HandoffData: JSON.stringify((ended as { handoffData: any }).handoffData),
        }),
      });
      connectActionTwiml = await r.text();
      log(`TWIML:  ${connectActionTwiml}`);
    }

    ws.close();
    await closed;
    // wait for finalize() (summary + owner SMS)
    for (let i = 0; i < 50 && !ada.ctx.stores.calls.get(callSid)?.summary; i++) await new Promise((r) => setTimeout(r, 100));

    const bookings = ada.ctx.stores.bookings.all();
    const outbox = ada.ctx.stores.outbox.all();
    const callRecord = ada.ctx.stores.calls.get(callSid);

    const hoursTurn = turns[0]?.ada ?? "";
    check("Answers Saturday hours from the profile", /9\s?(am|a\.m\.)/i.test(hoursTurn) && /1\s?(pm|p\.m\.)/i.test(hoursTurn), hoursTurn);
    const b = bookings[0];
    check("Books the check-up into the calendar", Boolean(b && b.serviceId === "checkup" && b.date === "2027-01-19" && b.time === "10:00" && /sam/i.test(b.customerName)), b ? `${b.serviceName} ${b.date} ${b.time} ${b.customerName}` : "no booking");
    const conf = outbox.find((m) => m.kind === "booking-confirmation");
    check("Sends SMS confirmation to the caller", Boolean(conf && conf.to === caller), conf?.body);
    const hand = ended as { handoffData: any } | null;
    check("Unknown question hands over to a human", hand?.handoffData?.action === "transfer", JSON.stringify(hand?.handoffData ?? null));
    check("Connect action dials the owner", Boolean(connectActionTwiml?.includes("<Dial") && connectActionTwiml.includes(cfg.ownerPhone)));
    check("Call log has transcript and summary", Boolean(callRecord && callRecord.transcript.length >= 6 && callRecord.summary), callRecord?.summary);
    check("Owner gets a post-call summary SMS", outbox.some((m) => m.kind === "owner-summary" && m.to === cfg.ownerPhone));
    check("Cynthia never quoted a price", !turns.some((t) => /[£$₦]\s?\d/.test(t.ada)));

    return { turns, ended, connectActionTwiml, bookings, outbox, callRecord, checks };
  } finally {
    await ada.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}
