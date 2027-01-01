import type { AppConfig } from "../config.js";
import type { Booking, BusinessProfile, CallRecord, TranscriptLine } from "../types.js";
import type { Calendar } from "../calendar.js";
import type { Stores } from "../store/stores.js";
import type { Messenger } from "../twilio.js";
import type { ChatMessage, LlmClient } from "./llm.js";
import { buildSystemPrompt } from "./prompt.js";
import { runTool, TOOL_SPECS, type ToolContext, type ToolEffect } from "./tools.js";
import {
  CARD_REPLY,
  SentenceBuffer,
  cleanForSpeech,
  detectHandover,
  guardPrices,
  looksLikeCardDetails,
  redactDigits,
} from "./guards.js";
import { localNow, toMinutes } from "../time.js";
import { summarizeCall } from "./summary.js";

export type RelayOut =
  | { type: "text"; token: string; last: boolean; interruptible?: boolean }
  | { type: "end"; handoffData: string };

export interface SessionDeps {
  cfg: AppConfig;
  profile: BusinessProfile;
  llm: LlmClient;
  calendar: Calendar;
  messenger: Messenger;
  stores: Stores;
  clock: () => Date;
  send: (msg: RelayOut) => void;
  call: { callSid: string; from: string; to: string; direction: string };
  /** Browser calls: is a person available to take a live transfer right now? */
  transferAvailable?: () => boolean;
  /** Browser calls: hold the caller and ring the owner instead of ending the session. */
  onTransfer?: (reason: string, summary: string, briefing: Promise<string>) => void;
}

export interface HandoffData {
  action: "transfer" | "end";
  reason: string;
  summary: string;
  profileId: string;
}

const MAX_TOOL_ROUNDS = 4;
const TRANSFER_LINES: Record<string, string> = {
  "unknown-question": "That's one I don't have the answer to, so I'll put you through to a member of the team who can help. Please hold.",
  upset: "I'm sorry about that. Let me put you straight through to a member of the team. Please hold.",
  default: "Of course. I'm connecting you to a member of the team now, please hold.",
};
const ERROR_LINE = "Sorry, I'm having a little trouble on my side. I've asked the team to call you back on this number.";
const GOODBYE_LINE = "Thanks for calling, goodbye!";

export function isOpenNow(p: BusinessProfile, now: Date): boolean {
  const local = localNow(now, p.timezone);
  if (p.closures?.[local.date]) return false;
  return (p.hours[local.weekday] ?? []).some((w) => local.minutes >= toMinutes(w.open) && local.minutes < toMinutes(w.close));
}

/**
 * One phone call. Receives ConversationRelay events (caller speech as text) and
 * answers with text tokens that Twilio speaks. Owns the LLM conversation,
 * tool execution, guards, transcript and the post-call summary.
 */
export class CallSession {
  readonly record: CallRecord;
  private history: ChatMessage[] = [];
  private abort: AbortController | null = null;
  private turnSeq = 0;
  private ended = false;
  private finalized = false;
  private spokenThisTurn = "";
  /** Set when the model leaks its reasoning ("<think>"); nothing after that is spoken this turn. */
  private cutTurn = false;
  private lastAssistantIdx = -1;
  private turnActive = false;
  private errorAlertSent = false;
  /** On hold or talking to a person (browser warm transfer): Cynthia stays quiet. */
  private held = false;
  /** Resolves when the current turn has finished (used by tests / simulator). */
  idle: Promise<void> = Promise.resolve();

  constructor(private readonly d: SessionDeps) {
    this.record = {
      callSid: d.call.callSid,
      profileId: d.profile.id,
      from: d.call.from,
      to: d.call.to,
      direction: d.call.direction,
      startedAt: d.clock().toISOString(),
      transcript: [],
      bookingIds: [],
    };
    this.log("ada", "(greeting) " + "Hello, thanks for calling " + d.profile.name + ". I'm Cynthia, the virtual receptionist.");
    d.stores.calls.upsert(this.record);
  }

  get ownerPhone(): string {
    return this.d.profile.handover.ownerPhone || this.d.cfg.ownerPhone;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  private log(role: TranscriptLine["role"], text: string): void {
    this.record.transcript.push({ role, text, at: this.d.clock().toISOString() });
  }

  private save(): void {
    this.d.stores.calls.upsert(this.record);
  }

  private speak(raw: string): void {
    if (this.ended || this.cutTurn) return;
    const leak = raw.search(/<\/?think/i);
    if (leak >= 0) {
      this.cutTurn = true;
      raw = raw.slice(0, leak);
    }
    const cleaned = cleanForSpeech(raw).trim();
    if (!cleaned) return;
    const { text } = guardPrices(this.d.profile, cleaned);
    this.spokenThisTurn += (this.spokenThisTurn ? " " : "") + text;
    this.d.send({ type: "text", token: text + " ", last: false });
  }

  private finishSpeech(): void {
    if (this.ended) return;
    this.d.send({ type: "text", token: "", last: true });
    if (this.spokenThisTurn) this.log("ada", this.spokenThisTurn);
  }

  private toolContext(): ToolContext {
    return {
      profile: this.d.profile,
      calendar: this.d.calendar,
      messenger: this.d.messenger,
      callSid: this.d.call.callSid,
      callerNumber: this.d.call.from,
      ownerPhone: this.ownerPhone,
      canTransfer: () =>
        this.d.transferAvailable
          ? this.d.transferAvailable()
          : this.d.profile.handover.mode === "transfer" && Boolean(this.ownerPhone) && isOpenNow(this.d.profile, this.d.clock()),
      onBooked: (b: Booking) => {
        this.record.bookingIds.push(b.id);
        this.log("system", `Booked ${b.serviceName} on ${b.date} at ${b.time} for ${b.customerName} (${b.id})`);
      },
      onHandover: (reason, summary, mode) => {
        this.record.handover = { reason, mode, at: this.d.clock().toISOString() };
        this.log("system", `Handover (${mode}): ${reason} - ${summary}`);
      },
    };
  }

  /** Caller finished speaking (ConversationRelay "prompt" with last=true). */
  handlePrompt(rawText: string): Promise<void> {
    if (this.ended || this.held) return Promise.resolve();
    this.abort?.abort();
    const seq = ++this.turnSeq;
    const run = this.runTurn(rawText, seq).catch((err) => {
      if ((err as Error).name !== "AbortError") console.error("[session] turn failed", err);
    });
    this.idle = run;
    return run;
  }

  private async runTurn(rawText: string, seq: number): Promise<void> {
    const text = redactDigits(rawText.trim());
    if (!text) return;
    this.spokenThisTurn = "";
    this.cutTurn = false;
    this.log("caller", text);

    // 1. Card details: never let them reach the model or the logs.
    if (looksLikeCardDetails(rawText)) {
      this.history.push({ role: "user", content: "[caller started reading out payment card details - redacted]" });
      this.speak(CARD_REPLY);
      this.pushAssistant(CARD_REPLY);
      this.finishSpeech();
      this.save();
      return;
    }

    this.history.push({ role: "user", content: text });

    // 2. Explicit request for a person / clear upset: escalate without waiting for the model.
    const trigger = detectHandover(text);
    if (trigger) {
      const outcome = await runTool("handover", JSON.stringify({ reason: trigger, summary: `Caller said: "${text}"` }), this.toolContext());
      if (outcome.effect.kind === "transfer") return this.transfer(outcome.effect.reason, outcome.effect.summary);
      const line = `I understand. I've let ${this.d.profile.handover.ownerLabel ?? "the team"} know and they'll call you back on this number shortly. Is there anything else I can help with meanwhile?`;
      this.speak(line);
      this.pushAssistant(line);
      this.finishSpeech();
      this.save();
      return;
    }

    // 3. Normal turn: LLM with tools, streamed sentence by sentence through the guards.
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.turnActive = true;
    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const buffer = new SentenceBuffer();
        const messages: ChatMessage[] = [
          { role: "system", content: buildSystemPrompt(this.d.profile, this.d.clock(), this.d.call.from) },
          ...this.history,
        ];
        const before = this.spokenThisTurn;
        const res = await this.d.llm.complete({
          messages,
          tools: TOOL_SPECS,
          signal,
          onText: (delta) => {
            if (seq !== this.turnSeq) return;
            for (const s of buffer.push(delta)) this.speak(s);
          },
        });
        if (seq !== this.turnSeq) return;
        const rest = buffer.flush();
        if (rest) this.speak(rest);
        const spokenNow = this.spokenThisTurn.slice(before.length).trim();

        this.history.push({
          role: "assistant",
          content: spokenNow || null,
          tool_calls: res.toolCalls.length
            ? res.toolCalls.map((t) => ({ id: t.id, type: "function" as const, function: { name: t.name, arguments: t.arguments } }))
            : undefined,
        });
        this.lastAssistantIdx = this.history.length - 1;
        if (res.toolCalls.length === 0) break;

        let effect: ToolEffect = { kind: "none" };
        for (const call of res.toolCalls) {
          const outcome = await runTool(call.name, call.arguments, this.toolContext());
          this.history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(outcome.result) });
          if (outcome.effect.kind !== "none") effect = outcome.effect;
        }
        if (seq !== this.turnSeq) return;
        if (effect.kind === "transfer") return this.transfer(effect.reason, effect.summary);
        if (effect.kind === "ask") {
          // wait for the caller's answer instead of letting the model retry in a loop
          if (!this.spokenThisTurn.trim()) {
            this.speak(effect.line);
            this.pushAssistant(effect.line);
          }
          break;
        }
        if (effect.kind === "end") {
          if (!this.spokenThisTurn) this.speak(GOODBYE_LINE);
          this.finishSpeech();
          await this.endRelay({ action: "end", reason: "completed", summary: "", profileId: this.d.profile.id });
          return;
        }
      }
      this.finishSpeech();
    } catch (err) {
      if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      console.error("[session] LLM error:", (err as Error).message);
      // Alert the owner once per call, not on every failed turn.
      if (!this.errorAlertSent) {
        this.errorAlertSent = true;
        await runTool(
          "handover",
          JSON.stringify({ reason: "other", summary: `Assistant error while caller said: "${text}"` }),
          { ...this.toolContext(), canTransfer: () => false },
        );
      }
      this.speak(ERROR_LINE);
      this.pushAssistant(ERROR_LINE);
      this.finishSpeech();
    } finally {
      if (seq === this.turnSeq) this.turnActive = false;
      this.save();
    }
  }

  private pushAssistant(content: string): void {
    this.history.push({ role: "assistant", content });
    this.lastAssistantIdx = this.history.length - 1;
  }

  private async transfer(reason: string, summary: string): Promise<void> {
    const line = TRANSFER_LINES[reason] ?? TRANSFER_LINES.default;
    this.speak(line);
    this.pushAssistant(line);
    this.finishSpeech();
    this.record.outcome = "handover";
    this.save();
    // brief the person who picks up: what the caller wants and what happened so far
    const briefing = this.briefing(summary);
    if (this.d.onTransfer) {
      this.held = true;
      this.d.onTransfer(reason, summary, briefing);
      return;
    }
    await this.endRelay(briefing.then((s) => ({ action: "transfer" as const, reason, summary: s, profileId: this.d.profile.id })));
  }

  /** A short AI summary of the call so far for the owner, falling back to the handover note. */
  private briefing(fallback: string): Promise<string> {
    const cap = new Promise<string>((r) => setTimeout(() => r(fallback), 6000).unref?.());
    const ai = summarizeCall(this.d.llm, this.d.profile, this.record, this.d.stores, "briefing").catch(() => fallback);
    return Promise.race([ai, cap]).then((s) => s || fallback);
  }

  /** Browser warm transfer: nobody picked up, so Cynthia comes back and takes a message. */
  transferFailed(why: "declined" | "no-answer"): void {
    if (!this.held || this.ended) return;
    this.held = false;
    this.cutTurn = false;
    this.spokenThisTurn = "";
    const who = this.d.profile.handover.ownerLabel ?? "the team";
    this.record.handover = { reason: this.record.handover?.reason ?? "transfer", mode: "callback", at: this.d.clock().toISOString() };
    this.record.outcome = "callback";
    this.log("system", `Transfer not answered (${why})`);
    void this.d.messenger.sendSms(this.ownerPhone, `Cynthia alert (${this.d.profile.name}): you missed a transferred caller ${this.d.call.from || "(no number yet)"}. Please call them back.`, "owner-alert");
    const line = this.d.call.from
      ? `Sorry, ${who} couldn't pick up just now. I've passed on your details and they'll call you back on your number. Is there anything else I can help with meanwhile?`
      : `Sorry, ${who} couldn't pick up just now. Could I take your name and mobile number, with the country code, so they can call you back?`;
    this.speak(line);
    this.pushAssistant(line);
    this.finishSpeech();
    this.save();
  }

  /** Browser warm transfer: the owner joined and is now talking to the caller. */
  transferConnected(): void {
    this.record.outcome = "handover";
    this.log("system", "Owner joined the call");
    this.save();
  }

  /** Lines said while the caller talks to a person (kept in the call record). */
  logHuman(who: "caller" | "owner", text: string): void {
    this.log(who === "caller" ? "caller" : "system", who === "owner" ? `Owner: ${text}` : text);
    this.save();
  }

  /** Let the last line finish playing, then hand the call back to TwiML (connect action URL). */
  private async endRelay(data: HandoffData | Promise<HandoffData>): Promise<void> {
    if (this.ended) return;
    const wait = Math.min(12_000, this.spokenThisTurn.length * this.d.cfg.speechMsPerChar);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    data = await data;
    if (this.ended) return;
    this.ended = true;
    this.d.send({ type: "end", handoffData: JSON.stringify(data) });
  }

  /** Caller barged in. Stop generating and remember only what they actually heard. */
  handleInterrupt(heard: string): void {
    this.abort?.abort();
    this.turnSeq++;
    const note = heard ? `${heard}... [interrupted by caller]` : "[interrupted by caller]";
    if (this.turnActive) {
      // the reply was still being generated: record only the part the caller heard
      this.turnActive = false;
      if (this.spokenThisTurn) this.log("ada", this.spokenThisTurn);
      this.pushAssistant(note);
    } else {
      const msg = this.lastAssistantIdx >= 0 ? this.history[this.lastAssistantIdx] : undefined;
      if (msg && msg.role === "assistant") msg.content = note;
    }
    this.log("system", `Caller interrupted${heard ? ` after: "${heard}"` : ""}`);
  }

  handleDtmf(digit: string): Promise<void> {
    if (digit === "0") return this.handlePrompt("I'd like to speak to a person please");
    return Promise.resolve();
  }

  /** Called when the WebSocket closes. Saves the call and sends the owner a summary. */
  /** For callers without caller ID (browser calls): use the number they said, like caller ID on a phone call. */
  setCallerNumber(number: string): void {
    // real phone calls keep their caller ID; browser calls may correct the number they said
    if (this.d.call.from && this.d.call.direction !== "web") return;
    this.d.call.from = number;
    this.record.from = number;
  }

  async finalize(): Promise<void> {
    if (this.finalized) return;
    this.finalized = true;
    this.abort?.abort();
    await this.idle.catch(() => undefined);
    this.record.endedAt = this.d.clock().toISOString();
    if (!this.record.outcome) {
      this.record.outcome = this.record.handover
        ? this.record.handover.mode === "transfer"
          ? "handover"
          : "callback"
        : this.record.bookingIds.length
          ? "booked"
          : this.record.transcript.some((l) => l.role === "caller")
            ? "answered"
            : "abandoned";
    }
    this.record.summary = await summarizeCall(this.d.llm, this.d.profile, this.record, this.d.stores);
    this.save();
    if (this.d.cfg.sendSummarySms && this.ownerPhone && this.record.outcome !== "abandoned") {
      const link = this.d.cfg.publicBaseUrl ? ` ${this.d.cfg.publicBaseUrl}/admin#calls` : "";
      await this.d.messenger.sendSms(
        this.ownerPhone,
        `Cynthia call summary (${this.d.profile.name}) from ${this.record.from || "unknown"}: ${this.record.summary}`.slice(0, 600) + link,
        "owner-summary",
      );
    }
  }
}
