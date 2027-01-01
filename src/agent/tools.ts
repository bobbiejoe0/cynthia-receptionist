import type { ToolSpec } from "./llm.js";
import type { Booking, BusinessProfile } from "../types.js";
import type { Calendar } from "../calendar.js";
import { findService } from "../calendar.js";
import type { Messenger } from "../twilio.js";
import { speakDate, speakTime } from "../time.js";
import { describePrice } from "../profile.js";

export const TOOL_SPECS: ToolSpec[] = [
  {
    type: "function",
    function: {
      name: "get_availability",
      description:
        "Find free appointment times for a service. Give a date to list that day's free times, or omit date to get the next available slots.",
      parameters: {
        type: "object",
        properties: {
          service_id: { type: "string", description: "Service id from the business facts" },
          date: { type: "string", description: "YYYY-MM-DD (optional)" },
        },
        required: ["service_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "book_appointment",
      description: "Book a confirmed appointment after the caller agreed the service, date, time and gave their name. Sends an SMS confirmation.",
      parameters: {
        type: "object",
        properties: {
          service_id: { type: "string" },
          date: { type: "string", description: "YYYY-MM-DD" },
          time: { type: "string", description: "HH:MM 24h" },
          customer_name: { type: "string" },
          customer_phone: { type: "string", description: "The number to text the confirmation to, in international format starting with + and the country code (e.g. +447700900123). Required when the caller's number is unknown; otherwise only if they want a different number" },
        },
        required: ["service_id", "date", "time", "customer_name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "handover",
      description:
        "Pass the call to a human: when the caller asks for a person, is upset, or asks something not in the business facts.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", enum: ["asked-for-person", "upset", "unknown-question", "complex-request", "other"] },
          summary: { type: "string", description: "One sentence on what the caller needs" },
        },
        required: ["reason", "summary"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "end_call",
      description: "End the call after saying goodbye, when the caller has nothing else.",
      parameters: { type: "object", properties: {} },
    },
  },
];

export type ToolEffect =
  | { kind: "none" }
  | { kind: "transfer"; reason: string; summary: string }
  | { kind: "end" }
  | { kind: "ask"; line: string };

export interface ToolContext {
  profile: BusinessProfile;
  calendar: Calendar;
  messenger: Messenger;
  callSid: string;
  callerNumber: string;
  ownerPhone: string;
  /** Is a live transfer possible right now (owner phone set, Twilio live, business open)? */
  canTransfer: () => boolean;
  onBooked: (b: Booking) => void;
  onHandover: (reason: string, summary: string, mode: "transfer" | "callback") => void;
}

export interface ToolOutcome {
  result: Record<string, unknown>;
  effect: ToolEffect;
}

function parseArgs(raw: string): Record<string, any> {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function bookingSms(p: BusinessProfile, b: Booking): string {
  const service = p.services.find((s) => s.id === b.serviceId);
  const pay = service?.paymentLink ? ` Secure deposit link: ${service.paymentLink}` : "";
  return `${p.name}: your ${b.serviceName} is booked for ${speakDate(b.date)} at ${speakTime(b.time)}. Ref ${b.id.slice(-6).toUpperCase()}.${pay} ${p.policies?.cancellation ? "Need to change it? Please call us." : ""}`.trim();
}

export async function runTool(name: string, rawArgs: string, ctx: ToolContext): Promise<ToolOutcome> {
  const args = parseArgs(rawArgs);
  const p = ctx.profile;
  switch (name) {
    case "get_availability": {
      const service = findService(p, String(args.service_id ?? ""));
      if (!service) return { result: { error: "unknown service", services: p.services.map((s) => s.id) }, effect: { kind: "none" } };
      if (!service.bookable)
        return { result: { error: `${service.name} is not bookable by phone. Offer to pass the caller to the team.` }, effect: { kind: "none" } };
      if (args.date) {
        const day = ctx.calendar.availability(p, service, String(args.date));
        return {
          result: {
            service: service.name,
            date: day.date,
            spoken_date: day.open ? speakDate(day.date) : undefined,
            open: day.open,
            reason: day.reason,
            free_times: day.slots.slice(0, 8),
            more_times: Math.max(0, day.slots.length - 8),
            next_available: day.slots.length ? undefined : ctx.calendar.nextAvailable(p, service, day.date, 3),
          },
          effect: { kind: "none" },
        };
      }
      return {
        result: { service: service.name, price: describePrice(p, service), next_available: ctx.calendar.nextAvailable(p, service, undefined, 5) },
        effect: { kind: "none" },
      };
    }
    case "book_appointment": {
      // a caller ID that isn't a phone number (e.g. a browser call) can't receive the confirmation text
      const callerId = /^\+?[0-9 ()-]{7,20}$/.test(ctx.callerNumber || "") ? ctx.callerNumber : "";
      const given = String(args.customer_phone ?? "").trim();
      // the model only sees long numbers redacted, so fall back to the captured number when it passes a placeholder
      const phone = normalizePhone(/\d{5}/.test(given.replace(/[\s()-]/g, "")) ? given : callerId || given);
      if (!/^\+\d{7,15}$/.test(phone)) {
        return {
          result: { booked: false, error: "phone_needs_country_code", hint: "Ask for the mobile number including the country code. Never guess the country code." },
          effect: {
            kind: "ask",
            line: phone
              ? "Thanks. Which country code should I add to that number, for example plus 44 or plus 234?"
              : "Could I have your mobile number, including the country code, for the text confirmation?",
          },
        };
      }
      const res = ctx.calendar.book(p, {
        serviceId: String(args.service_id ?? ""),
        date: String(args.date ?? ""),
        time: String(args.time ?? ""),
        customerName: String(args.customer_name ?? ""),
        customerPhone: phone,
        callSid: ctx.callSid,
      });
      if (!res.ok) {
        console.warn("[book] refused:", res.error, JSON.stringify({ ...args, phone }));
        return { result: { booked: false, error: res.error, alternatives: res.alternatives }, effect: { kind: "none" } };
      }
      const sms = await ctx.messenger.sendSms(phone, bookingSms(p, res.booking), "booking-confirmation");
      ctx.onBooked(res.booking);
      const service = p.services.find((s) => s.id === res.booking.serviceId);
      return {
        result: {
          booked: true,
          reference: res.booking.id.slice(-6).toUpperCase(),
          service: res.booking.serviceName,
          spoken_date: speakDate(res.booking.date),
          spoken_time: speakTime(res.booking.time),
          sms_confirmation: sms.status === "failed" ? "could not send" : "sent",
          payment_link_texted: Boolean(service?.paymentLink),
        },
        effect: { kind: "none" },
      };
    }
    case "handover": {
      const reason = String(args.reason || "other");
      const summary = String(args.summary || "Caller needs help from the team.");
      if (ctx.canTransfer()) {
        ctx.onHandover(reason, summary, "transfer");
        return { result: { action: "transferring" }, effect: { kind: "transfer", reason, summary } };
      }
      ctx.onHandover(reason, summary, "callback");
      const alert = `Cynthia alert (${p.name}): caller ${ctx.callerNumber || "unknown"} needs a callback. Reason: ${reason}. ${summary}`;
      await ctx.messenger.sendSms(ctx.ownerPhone, alert, "owner-alert");
      return {
        result: {
          action: "callback-requested",
          say: `Tell the caller ${p.handover.ownerLabel ?? "the team"} has been alerted and will call them back on this number, then ask if there is anything else.`,
        },
        effect: { kind: "none" },
      };
    }
    case "end_call":
      return { result: { ok: true }, effect: { kind: "end" } };
    default:
      return { result: { error: `unknown tool ${name}` }, effect: { kind: "none" } };
  }
}

/** "+44 7700-900 123", "plus 44 ...", "0044 ..." -> "+447700900123". Numbers without a country code keep no "+". */
export function normalizePhone(raw: string): string {
  const t = raw.trim().replace(/^plus\s*/i, "+");
  const digits = t.replace(/\D/g, "");
  if (t.startsWith("+")) return "+" + digits;
  if (digits.startsWith("00")) return "+" + digits.slice(2);
  return digits;
}
