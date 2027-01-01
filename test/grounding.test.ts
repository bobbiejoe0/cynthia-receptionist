import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { testEnv, ScriptedLlm, makeSession, tc } from "./helpers.js";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import {
  PRICE_FALLBACK,
  SentenceBuffer,
  detectHandover,
  guardPrices,
  looksLikeCardDetails,
  redactDigits,
} from "../src/agent/guards.js";
import { extractAmounts } from "../src/profile.js";

describe("grounded answering: deterministic guards", () => {
  const env = testEnv();
  after(env.cleanup);
  const oak = env.profile();

  test("extracts money amounts but ignores times, dates and phone numbers", () => {
    assert.deepEqual(extractAmounts("A check-up is £65 and whitening is 295 pounds"), [65, 295]);
    assert.deepEqual(extractAmounts("Knotless braids are ₦45,000 or N12,000"), [45000, 12000]);
    assert.deepEqual(extractAmounts("We open at 9:30 on 19/01, call 020 7946 0527"), []);
  });

  test("allows prices that are in the profile (including ones inside descriptions)", () => {
    assert.equal(guardPrices(oak, "A check-up is £65.").text, "A check-up is £65.");
    assert.equal(guardPrices(oak, "The full whitening course is 295 pounds.").blocked.length, 0);
  });

  test("blocks invented prices", () => {
    const r = guardPrices(oak, "Invisalign is about £2,500.");
    assert.equal(r.text, PRICE_FALLBACK);
    assert.deepEqual(r.blocked, [2500]);
  });

  test("detects card numbers and security codes, and redacts them", () => {
    assert.ok(looksLikeCardDetails("my card number is 4242 4242 4242 4242"));
    assert.ok(looksLikeCardDetails("the CVV is 123"));
    assert.ok(!looksLikeCardDetails("can I come at 10:30 on the 19th"));
    assert.equal(redactDigits("it's 4242 4242 4242 4242 thanks"), "it's [redacted number]thanks");
  });

  test("escalation triggers for a person or an upset caller, not for normal questions", () => {
    assert.equal(detectHandover("Can I speak to a real person please"), "asked-for-person");
    assert.equal(detectHandover("Put me through to the manager"), "asked-for-person");
    assert.equal(detectHandover("This is ridiculous, I want to make a complaint"), "upset");
    assert.equal(detectHandover("What time do you close on Thursday?"), null);
  });

  test("sentence buffer streams sentences without splitting decimals or times", () => {
    const b = new SentenceBuffer();
    const out = [...b.push("It's £1.50 at 9.30am. Next "), ...b.push("sentence! And")];
    assert.deepEqual(out, ["It's £1.50 at 9.30am.", "Next sentence!"]);
    assert.equal(b.flush(), "And");
  });

  test("system prompt carries the business facts and the strict rules", () => {
    const prompt = buildSystemPrompt(oak, env.clock(), "+447700900123");
    assert.match(prompt, /Oakwood Family Dental/);
    assert.match(prompt, /Saturday: 9am to 1pm/);
    assert.match(prompt, /Sunday: closed/);
    assert.match(prompt, /id "checkup": Check-up\. 30 minutes\. Price: £65/);
    assert.match(prompt, /Implant consultation.*price on consultation/);
    assert.match(prompt, /Answer ONLY from the BUSINESS FACTS/);
    assert.match(prompt, /Never invent or estimate a price/);
    assert.match(prompt, /Never accept card numbers/);
    assert.match(prompt, /Monday 2027-01-18/);
  });
});

describe("grounded answering: call session with a mock LLM", () => {
  test("a hallucinated price never reaches the caller", async () => {
    const env = testEnv();
    const llm = new ScriptedLlm([{ text: "Sure! Invisalign costs £3,000 here. Anything else?", toolCalls: [] }]);
    const { session, spoken } = makeSession(env, llm);
    await session.handlePrompt("How much is Invisalign?");
    assert.ok(!spoken().includes("3,000"));
    assert.ok(spoken().includes(PRICE_FALLBACK));
    assert.ok(spoken().includes("Anything else?"));
    env.cleanup();
  });

  test("books through tools and texts the caller a confirmation with the payment link", async () => {
    const env = testEnv();
    const llm = new ScriptedLlm([
      { text: "", toolCalls: [tc("get_availability", { service_id: "whitening", date: "2027-01-19" }, "a1")] },
      { text: "I have 10am free on Tuesday. Can I take your name?", toolCalls: [] },
      { text: "", toolCalls: [tc("book_appointment", { service_id: "whitening", date: "2027-01-19", time: "10:00", customer_name: "Jo Bloggs" }, "b1")] },
      { text: "Booked! I've texted you the details and a secure deposit link.", toolCalls: [] },
    ]);
    const { session, spoken } = makeSession(env, llm);
    await session.handlePrompt("Can I book a whitening consultation on Tuesday at 10?");
    // the tool result was given back to the model
    const toolMsg = llm.requests[1].messages.find((m) => m.role === "tool");
    assert.ok(toolMsg && toolMsg.role === "tool" && toolMsg.content.includes('"10:00"'));
    await session.handlePrompt("It's Jo Bloggs");
    const bookings = env.stores.bookings.all();
    assert.equal(bookings.length, 1);
    assert.equal(bookings[0].customerPhone, "+447700900123"); // defaults to caller ID
    const sms = env.stores.outbox.all().find((m) => m.kind === "booking-confirmation")!;
    assert.equal(sms.status, "dry-run");
    assert.match(sms.body, /Tuesday 19 January at 10am/);
    assert.match(sms.body, /https:\/\/pay\.example\.com\/oakwood\/whitening-deposit/);
    assert.match(spoken(), /Booked!/);
    assert.deepEqual(session.record.bookingIds, [bookings[0].id]);
    env.cleanup();
  });

  test("unknown question -> handover tool -> owner alerted for a callback when transfer isn't possible", async () => {
    const env = testEnv({}, new Date("2027-01-17T12:00:00Z")); // Sunday: closed, so no live transfer
    const llm = new ScriptedLlm([
      { text: "", toolCalls: [tc("handover", { reason: "unknown-question", summary: "Asks about Invisalign" })] },
      { text: "I'm not sure about that, so I've asked the team to call you back. Anything else?", toolCalls: [] },
    ]);
    const { session, sent } = makeSession(env, llm);
    await session.handlePrompt("Do you do Invisalign?");
    const alert = env.stores.outbox.all().find((m) => m.kind === "owner-alert")!;
    assert.equal(alert.to, "+15550000001");
    assert.match(alert.body, /\+447700900123/);
    assert.match(alert.body, /unknown-question/);
    assert.equal(session.record.handover?.mode, "callback");
    assert.ok(!sent.some((m) => m.type === "end"));
    env.cleanup();
  });

  test("asking for a person during opening hours transfers without calling the LLM", async () => {
    const env = testEnv();
    const llm = new ScriptedLlm([{ text: "Caller asked for a person.", toolCalls: [] }]);
    const { session, sent } = makeSession(env, llm);
    await session.handlePrompt("Can I talk to a real person?");
    // the decision never waits for the model; the only request writes the owner's briefing
    assert.equal(llm.requests.filter((r) => r.tools).length, 0);
    const end = sent.find((m) => m.type === "end");
    assert.ok(end && end.type === "end");
    assert.equal(JSON.parse(end.handoffData).action, "transfer");
    assert.equal(JSON.parse(end.handoffData).summary, "Caller asked for a person.");
    assert.equal(session.record.outcome, "handover");
    env.cleanup();
  });

  test("card details are refused and never sent to the model or stored", async () => {
    const env = testEnv();
    const llm = new ScriptedLlm([{ text: "How else can I help?", toolCalls: [] }]);
    const { session, spoken } = makeSession(env, llm);
    await session.handlePrompt("Let me pay now, my card number is 4111 1111 1111 1111");
    assert.equal(llm.requests.length, 0);
    assert.match(spoken(), /don't read out card details/);
    await session.handlePrompt("Okay, what else?");
    const allText = JSON.stringify(llm.requests[0].messages) + JSON.stringify(session.record.transcript);
    assert.ok(!allText.includes("4111"));
    env.cleanup();
  });

  test("barge-in: interrupted reply is trimmed to what the caller actually heard", async () => {
    const env = testEnv();
    const llm = new ScriptedLlm([
      { text: "We are open Monday to Friday from 8am to 6pm, Thursday until 8pm, and Saturday mornings.", toolCalls: [] },
      { text: "Yes, on Saturday we're open 9am to 1pm.", toolCalls: [] },
    ]);
    const { session } = makeSession(env, llm);
    await session.handlePrompt("When are you open?");
    session.handleInterrupt("We are open Monday to Friday");
    await session.handlePrompt("Saturday?");
    const history = llm.requests[1].messages;
    const prev = history[history.length - 2];
    assert.equal(prev.role, "assistant");
    assert.match(String((prev as { content: string }).content), /^We are open Monday to Friday\.\.\. \[interrupted/);
    env.cleanup();
  });

  test("end_call ends the relay session and finalize writes a summary + owner SMS", async () => {
    const env = testEnv();
    const llm = new ScriptedLlm([
      { text: "Thanks for calling, goodbye!", toolCalls: [tc("end_call", {})] },
      { text: "Caller asked about parking; no booking.", toolCalls: [] }, // summary
    ]);
    const { session, sent } = makeSession(env, llm);
    await session.handlePrompt("That's all, bye");
    const end = sent.find((m) => m.type === "end");
    assert.ok(end && end.type === "end" && JSON.parse(end.handoffData).action === "end");
    await session.finalize();
    assert.equal(session.record.summary, "Caller asked about parking; no booking.");
    assert.ok(env.stores.outbox.all().some((m) => m.kind === "owner-summary"));
    env.cleanup();
  });

  test("LLM outage falls back to a callback instead of dead air", async () => {
    const env = testEnv();
    const llm = { complete: async () => Promise.reject(new Error("503")) };
    const { session, spoken } = makeSession(env, llm);
    await session.handlePrompt("Hello?");
    assert.match(spoken(), /call you back/);
    assert.ok(env.stores.outbox.all().some((m) => m.kind === "owner-alert"));
    env.cleanup();
  });
});
