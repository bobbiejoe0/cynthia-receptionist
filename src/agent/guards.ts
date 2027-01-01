import type { BusinessProfile } from "../types.js";
import { allowedAmounts, extractAmounts } from "../profile.js";

/**
 * Deterministic safety rails that run outside the LLM. The model is told the
 * rules too, but these make the important ones impossible to break.
 */

export const PRICE_FALLBACK =
  "I don't want to give you a wrong price, so I'll ask the team to confirm that for you.";

/** Replace any sentence that mentions a money amount not present in the business profile. */
export function guardPrices(p: BusinessProfile, sentence: string): { text: string; blocked: number[] } {
  const amounts = extractAmounts(sentence);
  if (amounts.length === 0) return { text: sentence, blocked: [] };
  const allowed = allowedAmounts(p);
  const blocked = amounts.filter((a) => !allowed.has(a));
  return blocked.length ? { text: PRICE_FALLBACK, blocked } : { text: sentence, blocked: [] };
}

/** True if the caller seems to be reading out a payment card number or security code. */
export function looksLikeCardDetails(text: string): boolean {
  const t = stripPhoneNumbers(text);
  const digits = t.replace(/[^0-9]/g, "");
  const longRun = /(?:\d[\s-]?){13,19}/.test(t);
  const cardWords = /\b(card number|long number|cvv|cvc|security code|expiry|expiration|sort code)\b/i.test(t);
  return longRun || (cardWords && digits.length >= 3);
}

export const CARD_REPLY =
  "For your security, please don't read out card details on this call. I can text you a secure payment link instead.";

/** International phone numbers ("+234 803...", "plus 44 7700...") said by the caller; never card numbers. */
const PHONE_RE = /(?:\+|\bplus\s*)\d[\d\s().-]{6,17}\d/gi;
function stripPhoneNumbers(text: string): string {
  return text.replace(PHONE_RE, " [phone] ");
}

/** Mask long digit runs (card numbers) before anything is stored or sent to the LLM. Phone numbers stay. */
export function redactDigits(text: string): string {
  const phones: string[] = [];
  return text
    .replace(PHONE_RE, (m) => `#PHONE${phones.push(m) - 1}#`)
    .replace(/(?:\d[\s-]?){12,19}/g, "[redacted number]")
    .replace(/\b(cvv|cvc|security code)\D{0,12}\d{3,4}\b/gi, "$1 [redacted]")
    .replace(/#PHONE(\d+)#/g, (_m, i) => phones[Number(i)]);
}

const HUMAN_REQUEST =
  /\b(speak|talk|put me through|transfer me|connect me)\b.{0,30}\b(human|person|someone|somebody|manager|owner|receptionist|staff|member of (the )?team|real person|actual person)\b|\b(real|actual|live) (person|human|agent)\b|\b(operator|human please)\b/i;
const UPSET =
  /\b(ridiculous|unacceptable|furious|outrageous|disgusting|useless|complain|complaint|angry|terrible service|worst|rubbish|sue you|lawyer)\b/i;

export type HandoverTrigger = "asked-for-person" | "upset" | null;

/** Cheap, instant check that runs before the LLM so escalation never depends on the model. */
export function detectHandover(text: string): HandoverTrigger {
  if (HUMAN_REQUEST.test(text)) return "asked-for-person";
  if (UPSET.test(text)) return "upset";
  return null;
}

/** Strip things a TTS engine would read badly (markdown, emoji, bullet characters, URLs). */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, "the link")
    .replace(/<[^>]*>?/g, "")
    .replace(/[*_#`>|]/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .replace(/\s+/g, " ");
}

/**
 * Splits streamed text into speakable sentences so each one can be checked by
 * the guards before it is sent to Twilio, while still speaking the first
 * sentence before the model has finished.
 */
export class SentenceBuffer {
  private buf = "";
  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (;;) {
      // require whitespace after the terminator so "£1.50" or "9.30" never splits
      const m = /^([\s\S]*?[.!?])(\s+)/.exec(this.buf);
      if (!m) break;
      out.push(m[1].trim());
      this.buf = this.buf.slice(m[0].length);
    }
    return out.filter(Boolean);
  }
  flush(): string | null {
    const rest = this.buf.trim();
    this.buf = "";
    return rest || null;
  }
}
