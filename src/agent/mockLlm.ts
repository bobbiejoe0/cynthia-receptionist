import type { BusinessProfile } from "../types.js";
import type { ChatMessage, LlmClient, LlmRequest, LlmResponse } from "./llm.js";
import { describePrice } from "../profile.js";
import { addDays, dayName, localNow, speakTime } from "../time.js";
import { WEEKDAYS } from "../types.js";

/**
 * A deterministic, rule-based stand-in for the LLM. It speaks the same
 * OpenAI-style protocol (text + tool calls), so tests and the local simulator
 * exercise the real session, guards, tools, calendar and SMS code paths
 * without a network or an API key.
 */
export class RuleBasedLlm implements LlmClient {
  calls = 0;
  constructor(
    private readonly profile: BusinessProfile,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.calls++;
    const res = this.decide(req);
    // stream in small chunks like a real model so the sentence splitter is exercised
    if (res.text && req.onText) for (const chunk of res.text.match(/.{1,12}/gs) ?? []) req.onText(chunk);
    return res;
  }

  private decide(req: LlmRequest): LlmResponse {
    const msgs = req.messages;
    const last = msgs[msgs.length - 1];
    const p = this.profile;
    if (!req.tools) {
      // summary request: echo the verified facts the session passes in
      const sys = msgs[0]?.role === "system" ? msgs[0].content : "";
      return { text: /certainly true: (.*)$/s.exec(sys)?.[1]?.trim() ?? "Call handled by Cynthia.", toolCalls: [] };
    }

    if (last.role === "tool") {
      const result = JSON.parse(last.content);
      const callName = this.toolNameFor(msgs, last.tool_call_id);
      if (callName === "get_availability") {
        const wanted = this.requestedTime(msgs);
        if (result.free_times?.includes(wanted)) {
          return say(`Good news, ${speakTime(wanted)} on ${result.spoken_date} is free. Can I take your full name to book it?`);
        }
        const options = (result.free_times ?? []).slice(0, 3).map(speakTime).join(", ");
        return say(options ? `That time is taken, but I have ${options}. Would one of those work?` : `Sorry, we're ${result.reason ?? "fully booked"} then.`);
      }
      if (callName === "book_appointment") {
        if (!result.booked) return say(`Sorry, I couldn't book that: ${result.error}.`);
        return say(
          `You're all set for a ${result.service} on ${result.spoken_date} at ${result.spoken_time}. I've texted you a confirmation. Is there anything else I can help with?`,
        );
      }
      if (callName === "handover") return say("I've let the team know and they'll call you back on this number. Anything else?");
      return say("Okay.");
    }

    const text = (last.role === "user" ? last.content : "").toLowerCase();

    if (/\b(bye|that's all|that is all|no thanks|nothing else)\b/.test(text)) {
      return { text: "Thanks for calling, goodbye!", toolCalls: [tool("end_call", {})] };
    }

    const name = /(?:my name is|it's|it is|i'm|name's)\s+([a-z][a-z' -]+)/i.exec(last.role === "user" ? last.content : "");
    const pendingAvail = this.lastToolArgs(msgs, "get_availability");
    if (name && pendingAvail) {
      return {
        text: "",
        toolCalls: [
          tool("book_appointment", {
            service_id: pendingAvail.service_id,
            date: pendingAvail.date,
            time: this.requestedTime(msgs),
            customer_name: titleCase(name[1].trim()),
          }),
        ],
      };
    }

    if (/\b(open|hours|close|closing)\b/.test(text)) {
      const day = WEEKDAYS.find((d) => text.includes(dayName(d).toLowerCase()));
      if (day) {
        const w = p.hours[day];
        return say(
          w.length
            ? `On ${dayName(day)} we're open from ${speakTime(w[0].open)} to ${speakTime(w[w.length - 1].close)}.`
            : `We're closed on ${dayName(day)}s.`,
        );
      }
      return say("We're open Monday to Saturday. Which day were you thinking of?");
    }

    const service = this.serviceIn(text);
    if (/\b(how much|price|cost)\b/.test(text) && service) {
      return say(`A ${service.name} is ${describePrice(p, service)}.`);
    }

    if (/\b(book|appointment|come in)\b/.test(text) && service) {
      const date = this.dateIn(text);
      return { text: "Let me check that for you.", toolCalls: [tool("get_availability", date ? { service_id: service.id, date } : { service_id: service.id })] };
    }

    return {
      text: "",
      toolCalls: [tool("handover", { reason: "unknown-question", summary: `Caller asked: ${last.role === "user" ? last.content : ""}` })],
    };
  }

  private toolNameFor(msgs: ChatMessage[], id: string): string | undefined {
    for (const m of msgs) if (m.role === "assistant") for (const t of m.tool_calls ?? []) if (t.id === id) return t.function.name;
    return undefined;
  }

  private lastToolArgs(msgs: ChatMessage[], name: string): Record<string, any> | undefined {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === "assistant") for (const t of m.tool_calls ?? []) if (t.function.name === name) return JSON.parse(t.function.arguments);
    }
    return undefined;
  }

  /** The time the caller asked for in their booking request, e.g. "10am" -> "10:00". */
  private requestedTime(msgs: ChatMessage[]): string {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== "user") continue;
      const t = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(m.content);
      if (t) {
        let h = Number(t[1]) % 12;
        if (t[3].toLowerCase() === "pm") h += 12;
        return `${String(h).padStart(2, "0")}:${t[2] ?? "00"}`;
      }
    }
    return "";
  }

  private dateIn(text: string): string | undefined {
    const today = localNow(this.clock(), this.profile.timezone);
    if (text.includes("tomorrow")) return addDays(today.date, 1);
    const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text);
    if (iso) return iso[1];
    const day = WEEKDAYS.find((d) => text.includes(dayName(d).toLowerCase()));
    if (!day) return undefined;
    const delta = (WEEKDAYS.indexOf(day) - WEEKDAYS.indexOf(today.weekday) + 7) % 7 || 7;
    return addDays(today.date, delta);
  }

  private serviceIn(text: string) {
    const words = (s: string) => s.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter((w) => w.length > 3);
    return this.profile.services.find((s) => text.includes(s.id) || words(s.name).some((w) => text.replace(/-/g, "").includes(w.replace(/-/g, ""))));
  }
}

let seq = 0;
function tool(name: string, args: Record<string, unknown>) {
  return { id: `mock_${++seq}`, name, arguments: JSON.stringify(args) };
}
function say(text: string): LlmResponse {
  return { text, toolCalls: [] };
}
function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}
