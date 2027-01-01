import type { AppConfig } from "./config.js";
import { relayWsUrl } from "./config.js";
import type { BusinessProfile } from "./types.js";
import { relayToken } from "./twilio.js";

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function attrs(a: Record<string, string | undefined>): string {
  return Object.entries(a)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => ` ${k}="${xmlEscape(v as string)}"`)
    .join("");
}

export function welcomeGreeting(p: BusinessProfile): string {
  return `Hello, thanks for calling ${p.name}. I'm Cynthia, the virtual receptionist. This call is transcribed and may be recorded so we can help you. How can I help today?`;
}

/** TwiML that connects the call to our ConversationRelay WebSocket. */
export function connectTwiml(cfg: AppConfig, p: BusinessProfile, callSid: string, from: string): string {
  const conversationRelay = attrs({
    url: relayWsUrl(cfg),
    welcomeGreeting: welcomeGreeting(p),
    welcomeGreetingInterruptible: "any",
    interruptible: "any",
    language: p.language || "en-US",
    ttsProvider: cfg.ttsProvider || undefined,
    voice: cfg.ttsVoice || undefined,
    transcriptionProvider: cfg.transcriptionProvider || undefined,
    dtmfDetection: "true",
    hints: (p.speechHints ?? []).join(","),
  });
  const params = [
    ["profileId", p.id],
    ["token", relayToken(cfg.sessionSecret, callSid)],
    ["caller", from],
  ]
    .map(([n, v]) => `<Parameter${attrs({ name: n, value: v })}/>`)
    .join("");
  const action = `${cfg.publicBaseUrl}/twilio/connect-action?profile=${encodeURIComponent(p.id)}`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect${attrs({ action })}><ConversationRelay${conversationRelay}>${params}</ConversationRelay></Connect></Response>`;
}

export function sayTwiml(text: string, language = "en-GB", then: "hangup" | "" = "hangup"): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say${attrs({ language })}>${xmlEscape(text)}</Say>${then === "hangup" ? "<Hangup/>" : ""}</Response>`;
}

export function dialTwiml(opts: { say: string; language: string; to: string; callerId: string; action: string; whisperUrl?: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say${attrs({ language: opts.language })}>${xmlEscape(opts.say)}</Say><Dial${attrs({ callerId: opts.callerId, timeout: "25", action: opts.action })}><Number${attrs({ url: opts.whisperUrl })}>${xmlEscape(opts.to)}</Number></Dial></Response>`;
}

/** Website caller -> owner's phone. answerOnBridge: the browser hears ringing until the owner takes the call. */
export function clientDialTwiml(o: { to: string; callerId: string; action: string; whisperUrl: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Dial${attrs({ callerId: o.callerId, timeout: "25", action: o.action, answerOnBridge: "true" })}><Number${attrs({ url: o.whisperUrl })}>${xmlEscape(o.to)}</Number></Dial></Response>`;
}

/** Played to the owner only, before they are connected: why they are needed, then press 1 to take the call. */
export function whisperTwiml(o: { language: string; business: string; reason: string; summary: string; caller: string; acceptUrl: string }): string {
  const reasons: Record<string, string> = {
    "asked-for-person": "they asked to speak to a person",
    upset: "they sound unhappy",
    "unknown-question": "they asked something I couldn't answer",
  };
  const why = reasons[o.reason] ?? "they need help from the team";
  const from = o.caller ? ` from ${o.caller.replace(/(\d)/g, "$1 ").trim()}` : "";
  const text = `Hi, it's Cynthia from ${o.business}. I have a caller${from} on hold because ${why}. ${o.summary} Press 1 to take the call, or hang up and I'll take a message.`;
  const say = `<Say${attrs({ language: o.language })}>${xmlEscape(text)}</Say>`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Gather${attrs({ numDigits: "1", timeout: "8", action: o.acceptUrl })}>${say}</Gather><Hangup/></Response>`;
}
