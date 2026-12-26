import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { computeTwilioSignature, relayToken, validateTwilioSignature } from "../src/twilio.js";
import { connectTwiml, xmlEscape } from "../src/twiml.js";
import { parseSseStream } from "../src/agent/llm.js";
import { testEnv } from "./helpers.js";
import { createApp } from "../src/app.js";

describe("twilio plumbing", () => {
  test("webhook signature validates and rejects tampering", () => {
    const url = "https://ada.example.test/twilio/voice?profile=oakwood-dental";
    const params = { CallSid: "CA1", From: "+447700900123", To: "+15005550006" };
    const sig = computeTwilioSignature("token123", url, params);
    assert.ok(validateTwilioSignature("token123", sig, url, params));
    assert.ok(!validateTwilioSignature("token123", sig, url, { ...params, From: "+1999" }));
    assert.ok(!validateTwilioSignature("other", sig, url, params));
    assert.ok(!validateTwilioSignature("token123", undefined, url, params));
  });

  test("ConversationRelay TwiML has wss url, greeting, hints, and a per-call token", () => {
    const env = testEnv();
    const xml = connectTwiml(env.cfg, env.profile(), "CA123", "+447700900123");
    assert.match(xml, /<Connect action="https:\/\/ada\.example\.test\/twilio\/connect-action\?profile=oakwood-dental">/);
    assert.match(xml, /<ConversationRelay url="wss:\/\/ada\.example\.test\/relay"/);
    assert.match(xml, /welcomeGreeting="Hello, thanks for calling Oakwood Family Dental/);
    assert.match(xml, /language="en-GB"/);
    assert.match(xml, /interruptible="any"/);
    assert.ok(xml.includes(`<Parameter name="token" value="${relayToken("test-secret", "CA123")}"/>`));
    env.cleanup();
  });

  test("xml escaping", () => {
    assert.equal(xmlEscape(`Tom & "Jerry" <x>`), "Tom &amp; &quot;Jerry&quot; &lt;x&gt;");
  });

  test("voice webhook rejects unsigned requests when an auth token is set", async () => {
    const env = testEnv({ twilioAuthToken: "secret-token", validateTwilioSignature: true });
    const ada = createApp(env.cfg);
    const port = await ada.listen(0);
    const body = new URLSearchParams({ CallSid: "CA1", From: "+447700900123" });
    const bad = await fetch(`http://127.0.0.1:${port}/twilio/voice`, { method: "POST", body });
    assert.equal(bad.status, 403);
    const sig = computeTwilioSignature("secret-token", "https://ada.example.test/twilio/voice", Object.fromEntries(body));
    const good = await fetch(`http://127.0.0.1:${port}/twilio/voice`, { method: "POST", body, headers: { "X-Twilio-Signature": sig } });
    assert.equal(good.status, 200);
    assert.match(await good.text(), /<ConversationRelay/);
    await ada.close();
    env.cleanup();
  });

  test("public demo page refuses bad numbers and works without exposing admin data", async () => {
    const env = testEnv({ adminPassword: "pw" });
    const ada = createApp(env.cfg);
    const port = await ada.listen(0);
    const r = await fetch(`http://127.0.0.1:${port}/api/demo/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "12345" }),
    });
    assert.equal(r.status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/admin/bookings`)).status, 401);
    const auth = { Authorization: "Basic " + Buffer.from("admin:pw").toString("base64") };
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/admin/bookings`, { headers: auth })).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
    await ada.close();
    env.cleanup();
  });

  test("OpenAI-compatible SSE stream: text and fragmented tool calls are reassembled", async () => {
    const chunks = [
      `data: {"choices":[{"delta":{"content":"Let me "}}]}\n`,
      `data: {"choices":[{"delta":{"content":"check."}}]}\n\n`,
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"get_availability","arguments":"{\\"service_"}}]}}]}\n`,
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"id\\":\\"checkup\\"}"}}]}}]}\n`,
      `data: [DONE]\n`,
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
        c.close();
      },
    });
    const deltas: string[] = [];
    const r = await parseSseStream(stream, (d) => deltas.push(d));
    assert.equal(r.text, "Let me check.");
    assert.deepEqual(deltas, ["Let me ", "check."]);
    assert.deepEqual(r.toolCalls, [{ id: "c1", name: "get_availability", arguments: '{"service_id":"checkup"}' }]);
  });
});
