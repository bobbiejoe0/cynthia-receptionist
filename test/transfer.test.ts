import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { createApp } from "../src/app.js";
import { whisperTwiml, dialTwiml } from "../src/twiml.js";
import { ScriptedLlm, testEnv } from "./helpers.js";

function client(url: string) {
  const ws = new WebSocket(url);
  const msgs: any[] = [];
  ws.on("message", (raw) => msgs.push(JSON.parse(raw.toString())));
  const open = new Promise((r) => ws.once("open", r));
  const waitFor = (pred: (m: any) => boolean, ms = 4000) =>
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
  const send = (m: object) => ws.send(JSON.stringify(m));
  return { ws, msgs, open, waitFor, send };
}

async function setup() {
  const env = testEnv();
  env.cfg.adminPassword = "owner-secret";
  const llm = new ScriptedLlm([{ text: "The caller wants to talk to the practice manager about a bill.", toolCalls: [] }]);
  const app = createApp(env.cfg, { clock: env.clock, llm });
  const port = await app.listen(0);
  return { env, app, port };
}

test("owner console: wrong password is refused", async () => {
  const { env, app, port } = await setup();
  const owner = client(`ws://127.0.0.1:${port}/owner-ws`);
  await owner.open;
  owner.send({ type: "hello", password: "guess" });
  await owner.waitFor((m) => m.type === "denied");
  assert.equal(app.ctx.owners.isOnline(), false);
  owner.ws.close();
  await app.close();
  env.cleanup();
});

test("warm transfer: hold, ring the owner with a briefing, connect, talk, hang up", async () => {
  const { env, app, port } = await setup();
  const owner = client(`ws://127.0.0.1:${port}/owner-ws`);
  await owner.open;
  owner.send({ type: "hello", password: "owner-secret" });
  await owner.waitFor((m) => m.type === "welcome");

  const caller = client(`ws://127.0.0.1:${port}/web-call`);
  await caller.open;
  caller.send({ type: "start", profileId: "oakwood-dental" });
  await caller.waitFor((m) => m.type === "ready");
  caller.send({ type: "say", text: "Can I speak to a real person please?" });

  // caller is told to hold while the owner's console rings with the conversation so far
  await caller.waitFor((m) => m.type === "transfer" && m.stage === "ringing");
  const ring = await owner.waitFor((m) => m.type === "ring");
  assert.equal(ring.call.business, "Oakwood Family Dental");
  assert.equal(ring.call.reason, "asked-for-person");
  assert.ok(ring.call.transcript.some((l: any) => l.role === "caller" && /real person/.test(l.text)));
  const brief = await owner.waitFor((m) => m.type === "briefing");
  assert.match(brief.summary, /practice manager/);

  // while on hold, Cynthia does not answer
  caller.send({ type: "say", text: "hello?" });

  owner.send({ type: "accept", id: ring.call.id });
  await caller.waitFor((m) => m.type === "transfer" && m.stage === "accepted");
  owner.send({ type: "join", id: ring.call.id });
  await caller.waitFor((m) => m.type === "transfer" && m.stage === "connected");
  await owner.waitFor((m) => m.type === "connected");

  // audio signalling and text both ways
  owner.send({ type: "rtc", id: ring.call.id, data: { sdp: { type: "offer", sdp: "v=0" } } });
  await caller.waitFor((m) => m.type === "rtc" && m.data.sdp.type === "offer");
  caller.send({ type: "rtc", data: { sdp: { type: "answer", sdp: "v=0" } } });
  await owner.waitFor((m) => m.type === "rtc" && m.data.sdp.type === "answer");
  owner.send({ type: "chat", id: ring.call.id, text: "Hi, it's Sarah, how can I help?" });
  await caller.waitFor((m) => m.type === "chat" && /Sarah/.test(m.text));
  caller.send({ type: "chat", text: "It's about my bill" });
  await owner.waitFor((m) => m.type === "chat" && /bill/.test(m.text));

  owner.send({ type: "hangup", id: ring.call.id });
  await caller.waitFor((m) => m.type === "transfer" && m.stage === "ended");

  const spokenWhileHeld = caller.msgs.filter((m) => m.type === "text").map((m) => m.token).join("");
  assert.doesNotMatch(spokenWhileHeld, /Okay\./);
  const rec = [...app.ctx.stores.calls.all()].at(-1)!;
  assert.equal(rec.outcome, "handover");
  assert.ok(rec.transcript.some((l) => /Owner: Hi, it's Sarah/.test(l.text)));

  owner.ws.close();
  await app.close();
  env.cleanup();
});

test("warm transfer: owner declines, Cynthia comes back and takes a message", async () => {
  const { env, app, port } = await setup();
  const owner = client(`ws://127.0.0.1:${port}/owner-ws`);
  await owner.open;
  owner.send({ type: "hello", password: "owner-secret" });
  await owner.waitFor((m) => m.type === "welcome");

  const caller = client(`ws://127.0.0.1:${port}/web-call`);
  await caller.open;
  caller.send({ type: "start", profileId: "oakwood-dental" });
  await caller.waitFor((m) => m.type === "ready");
  caller.send({ type: "say", text: "I want to talk to a human" });
  const ring = await owner.waitFor((m) => m.type === "ring");
  owner.send({ type: "decline", id: ring.call.id });

  await caller.waitFor((m) => m.type === "transfer" && m.stage === "failed");
  await caller.waitFor((m) => m.type === "text" && /couldn't pick up/.test(m.token));
  const rec = [...app.ctx.stores.calls.all()].at(-1)!;
  assert.equal(rec.outcome, "callback");

  owner.ws.close();
  await app.close();
  env.cleanup();
});

test("no owner online: Cynthia takes a message instead of holding", async () => {
  const { env, app, port } = await setup();
  const caller = client(`ws://127.0.0.1:${port}/web-call`);
  await caller.open;
  caller.send({ type: "start", profileId: "oakwood-dental" });
  await caller.waitFor((m) => m.type === "ready");
  caller.send({ type: "say", text: "Can I speak to a real person?" });
  await caller.waitFor((m) => m.type === "text" && /call you back/.test(m.token));
  assert.ok(!caller.msgs.some((m) => m.type === "transfer"));
  caller.ws.close();
  await app.close();
  env.cleanup();
});

test("phone transfer: owner hears a briefing and presses 1 to take the call", () => {
  const dial = dialTwiml({ say: "Please hold.", language: "en-GB", to: "+447700900999", callerId: "+15005550006", action: "https://x/dial", whisperUrl: "https://x/whisper?call=CA1" });
  assert.match(dial, /<Number url="https:\/\/x\/whisper\?call=CA1">\+447700900999<\/Number>/);
  const w = whisperTwiml({
    language: "en-GB",
    business: "Oakwood Family Dental",
    reason: "upset",
    summary: "Caller is unhappy about a bill & wants a refund.",
    caller: "+447700900123",
    acceptUrl: "https://x/accept?call=CA1",
  });
  assert.match(w, /<Gather numDigits="1"/);
  assert.match(w, /they sound unhappy/);
  assert.match(w, /bill &amp; wants a refund/);
  assert.match(w, /Press 1 to take the call/);
});
