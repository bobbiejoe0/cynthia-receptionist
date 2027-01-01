import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { createApp } from "../src/app.js";
import { WebCallLimiter, WEB_MAX_TURNS, extractPhone, cleanSpeech } from "../src/webcall.js";
import { normalizePhone } from "../src/agent/tools.js";
import { ScriptedLlm, testEnv } from "./helpers.js";

function collect(ws: WebSocket) {
  const msgs: any[] = [];
  ws.on("message", (raw) => msgs.push(JSON.parse(raw.toString())));
  const waitFor = (pred: (m: any) => boolean, ms = 3000) =>
    new Promise<any>((resolve, reject) => {
      const t0 = Date.now();
      const tick = () => {
        const hit = msgs.find(pred);
        if (hit) return resolve(hit);
        if (Date.now() - t0 > ms) return reject(new Error("timeout; got " + JSON.stringify(msgs)));
        setTimeout(tick, 10);
      };
      tick();
    });
  return { msgs, waitFor };
}

test("browser call: start, ask a question, get a grounded spoken answer", async () => {
  const env = testEnv();
  const llm = new ScriptedLlm([{ text: "We're open from 9am until 1pm on Saturdays.", toolCalls: [] }]);
  const app = createApp(env.cfg, { clock: env.clock, llm });
  const port = await app.listen(0);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/web-call`);
  const { msgs, waitFor } = collect(ws);
  await new Promise((r) => ws.once("open", r));

  ws.send(JSON.stringify({ type: "start", profileId: "oakwood-dental" }));
  const ready = await waitFor((m) => m.type === "ready");
  assert.match(ready.business, /Oakwood/);
  assert.equal(ready.maxTurns, WEB_MAX_TURNS);

  ws.send(JSON.stringify({ type: "say", text: "What time are you open on Saturday?" }));
  await waitFor((m) => m.type === "text" && m.last === true);
  const spoken = msgs.filter((m) => m.type === "text").map((m) => m.token).join("");
  assert.match(spoken, /9am until 1pm/);

  // the caller's words reached the model
  const lastUser = llm.requests.at(-1)?.messages.filter((m: any) => m.role === "user").at(-1) as any;
  assert.match(String(lastUser?.content ?? ""), /Saturday/);

  ws.close();
  await app.close();
  env.cleanup();
});

test("browser call: rate limiter blocks a busy IP", () => {
  let now = 0;
  const lim = new WebCallLimiter(2, () => now);
  assert.equal(lim.allow("1.1.1.1"), true);
  assert.equal(lim.allow("1.1.1.1"), true);
  assert.equal(lim.allow("1.1.1.1"), false);
  assert.equal(lim.allow("2.2.2.2"), true);
  now += 3_600_001;
  assert.equal(lim.allow("1.1.1.1"), true);
});

test("the talk page is served", async () => {
  const env = testEnv();
  const app = createApp(env.cfg, { clock: env.clock });
  const port = await app.listen(0);
  const res = await fetch(`http://127.0.0.1:${port}/talk`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Talk to Cynthia/);
  await app.close();
  env.cleanup();
});

test("browser call: phone numbers said by the caller are picked up", () => {
  assert.equal(extractPhone("my number is +44 7700 900123."), "+447700900123");
  assert.equal(extractPhone("call me on 0803 123 4567 please"), "08031234567");
  assert.equal(extractPhone("Tuesday at 10am"), "");
  assert.equal(extractPhone("book 2 check-ups"), "");
});

test("phone numbers: country code handling", () => {
  assert.equal(extractPhone("it's plus 234 803 123 4567"), "+2348031234567");
  assert.equal(normalizePhone("0044 7700 900123"), "+447700900123");
  assert.equal(normalizePhone("plus 44 7700-900 123"), "+447700900123");
  assert.equal(normalizePhone("0803 123 4567"), "08031234567");
});

test("typed input is cleaned of markup and code symbols", () => {
  assert.equal(cleanSpeech("<script>alert(1)</script> hi {system}"), "script alert(1) /script hi system");
});

test("a phone number with a country code is not treated as a card number", async () => {
  const { looksLikeCardDetails, redactDigits } = await import("../src/agent/guards.js");
  assert.equal(looksLikeCardDetails("plus 234 803 123 4567"), false);
  assert.equal(looksLikeCardDetails("my number is +44 7700 900123"), false);
  assert.equal(looksLikeCardDetails("4111 1111 1111 1111"), true);
  assert.match(redactDigits("call +234 803 123 4567"), /\+234 803 123 4567/);
  assert.match(redactDigits("card 4111 1111 1111 1111"), /redacted/);
});
