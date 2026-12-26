import type { BusinessProfile, Service, Weekday } from "./types.js";
import { dayName, isValidTime, speakTime } from "./time.js";

const DAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

export function validateProfile(p: BusinessProfile): string[] {
  const errors: string[] = [];
  if (!p || typeof p !== "object") return ["profile must be an object"];
  if (!/^[a-z0-9-]+$/.test(p.id ?? "")) errors.push("id must be lowercase letters, digits and dashes");
  if (!p.name) errors.push("name is required");
  if (!p.timezone) errors.push("timezone is required");
  else {
    try {
      new Intl.DateTimeFormat("en", { timeZone: p.timezone });
    } catch {
      errors.push(`unknown timezone ${p.timezone}`);
    }
  }
  if (!p.currencySymbol) errors.push("currencySymbol is required");
  if (!p.hours) errors.push("hours are required");
  else
    for (const d of DAYS) {
      const windows = p.hours[d];
      if (!Array.isArray(windows)) {
        errors.push(`hours.${d} must be a list (empty = closed)`);
        continue;
      }
      for (const w of windows) {
        if (!isValidTime(w.open) || !isValidTime(w.close) || w.open >= w.close)
          errors.push(`hours.${d} has an invalid window ${JSON.stringify(w)}`);
      }
    }
  if (!Array.isArray(p.services) || p.services.length === 0) errors.push("at least one service is required");
  else {
    const ids = new Set<string>();
    for (const s of p.services) {
      if (!s.id || ids.has(s.id)) errors.push(`service id missing or duplicated: ${s.id}`);
      ids.add(s.id);
      if (!s.name) errors.push(`service ${s.id} needs a name`);
      if (!(s.durationMinutes > 0)) errors.push(`service ${s.id} needs durationMinutes > 0`);
      if (s.price !== null && typeof s.price !== "number") errors.push(`service ${s.id} price must be a number or null`);
    }
  }
  if (!p.booking || !(p.booking.slotMinutes > 0)) errors.push("booking.slotMinutes must be > 0");
  if (!p.handover || !["transfer", "callback"].includes(p.handover.mode))
    errors.push("handover.mode must be transfer or callback");
  return errors;
}

export function formatMoney(p: BusinessProfile, amount: number): string {
  const n = Number.isInteger(amount) ? amount.toLocaleString("en-GB") : amount.toFixed(2);
  return `${p.currencySymbol}${n}`;
}

export function describePrice(p: BusinessProfile, s: Service): string {
  if (s.price === null) return "price on consultation (do not quote a number)";
  const base = s.price === 0 ? "free" : formatMoney(p, s.price);
  return s.priceNote ? `${base} (${s.priceNote})` : base;
}

export function describeHours(p: BusinessProfile): string {
  return DAYS.map((d) => {
    const w = p.hours[d] ?? [];
    if (w.length === 0) return `${dayName(d)}: closed`;
    return `${dayName(d)}: ${w.map((x) => `${speakTime(x.open)} to ${speakTime(x.close)}`).join(" and ")}`;
  }).join("\n");
}

/** Every money amount Cynthia is allowed to say (used by the price guard). */
export function allowedAmounts(p: BusinessProfile): Set<number> {
  const set = new Set<number>();
  const collect = (text: string) => {
    for (const n of extractAmounts(text)) set.add(n);
  };
  for (const s of p.services) {
    if (typeof s.price === "number") set.add(s.price);
    collect(`${s.description ?? ""} ${s.priceNote ?? ""}`);
  }
  for (const v of Object.values(p.policies ?? {})) collect(v);
  for (const f of p.faqs ?? []) collect(f.a);
  return set;
}

/**
 * Pull money amounts out of text: "£65", "65 pounds", "₦45,000", "45000 naira",
 * "$20", "20 dollars", "N12,000". Plain numbers without a currency cue are ignored
 * (times, dates and phone numbers must not trigger the guard).
 */
export function extractAmounts(text: string): number[] {
  const out: number[] = [];
  const num = String.raw`(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?`;
  const symbolFirst = new RegExp(String.raw`(?:£|\$|€|₦|\bN(?=\d)|\bGBP\s?|\bNGN\s?|\bUSD\s?)\s?${num}(\s?(?:k|thousand)\b)?`, "gi");
  const wordAfter = new RegExp(String.raw`${num}(\s?(?:k|thousand))?\s?(?:pounds?|quid|naira|dollars?|euros?)\b`, "gi");
  const parse = (whole: string, dec: string | undefined, mult: string | undefined) => {
    let n = Number(whole.replace(/,/g, "") + (dec ? `.${dec}` : ""));
    if (mult) n *= 1000;
    return n;
  };
  for (const m of text.matchAll(symbolFirst)) out.push(parse(m[1], m[2], m[3]));
  for (const m of text.matchAll(wordAfter)) out.push(parse(m[1], m[2], m[3]));
  return out;
}
