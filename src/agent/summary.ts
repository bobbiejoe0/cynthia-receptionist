import type { BusinessProfile, CallRecord } from "../types.js";
import type { Stores } from "../store/stores.js";
import type { LlmClient } from "./llm.js";

/** Rule-based summary used when the LLM is unavailable (and as a fact source for the LLM). */
export function factualSummary(rec: CallRecord, stores: Stores): string {
  const parts: string[] = [];
  const asked = rec.transcript.filter((l) => l.role === "caller").map((l) => l.text);
  for (const id of rec.bookingIds) {
    const b = stores.bookings.get(id);
    if (b) parts.push(`Booked ${b.serviceName} for ${b.customerName} on ${b.date} at ${b.time}.`);
  }
  if (rec.handover) parts.push(`Handover (${rec.handover.mode}) because: ${rec.handover.reason}.`);
  if (!parts.length && asked.length) parts.push(`Caller asked: "${asked[0].slice(0, 120)}".`);
  if (!asked.length) parts.push("Caller hung up without speaking.");
  return parts.join(" ");
}

const AFTER_CALL = (p: BusinessProfile, facts: string) =>
  `Summarise this phone call to ${p.name} for the business owner in at most 2 short sentences. Include what the caller wanted, what was booked or promised, and any follow-up the owner must do. Facts that are certainly true: ${facts}`;
const BRIEFING = (p: BusinessProfile, facts: string) =>
  `You are briefing the person at ${p.name} who is about to take over this live call. In at most 2 short sentences, tell them who is calling (their name if given), what they want and any details already given (service, date, problem). Do not mention the transfer or the receptionist. If the caller has not said what it is about, say so. Facts that are certainly true: ${facts}`;

export async function summarizeCall(llm: LlmClient, p: BusinessProfile, rec: CallRecord, stores: Stores, mode: "after-call" | "briefing" = "after-call"): Promise<string> {
  const facts = factualSummary(rec, stores);
  const callerTurns = rec.transcript.filter((l) => l.role === "caller").length;
  if (callerTurns === 0) return facts;
  const transcript = rec.transcript
    .map((l) => `${l.role.toUpperCase()}: ${l.text}`)
    .join("\n")
    .slice(-6000);
  try {
    const timeout = AbortSignal.timeout(8000);
    const res = await llm.complete({
      signal: timeout,
      maxTokens: 120,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content: mode === "briefing" ? BRIEFING(p, facts) : AFTER_CALL(p, facts),
        },
        { role: "user", content: transcript },
      ],
    });
    const text = res.text.trim().replace(/\s+/g, " ");
    return text || facts;
  } catch {
    return facts;
  }
}
