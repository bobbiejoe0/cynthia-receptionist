import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { runSimulation } from "../src/simulator.js";
import { createApp } from "../src/app.js";
import { testEnv } from "./helpers.js";

test("WebSocket simulator: hours -> booking -> unknown question -> handover (full ConversationRelay session)", async () => {
  const lines: string[] = [];
  const result = await runSimulation({ log: (l) => lines.push(l) });
  for (const c of result.checks) assert.ok(c.pass, `${c.name}: ${c.detail ?? ""}\n${lines.join("\n")}`);
  assert.equal(result.checks.length, 10);
});

test("relay socket with a forged token is rejected", async () => {
  const env = testEnv({ validateTwilioSignature: true });
  const ada = createApp(env.cfg, { clock: env.clock });
  const port = await ada.listen(0);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
  await new Promise((r) => ws.once("open", r));
  const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
  ws.send(JSON.stringify({ type: "setup", callSid: "CAforged", from: "+1", customParameters: { profileId: "oakwood-dental", token: "nope" } }));
  assert.equal(await closed, 4001);
  await ada.close();
  env.cleanup();
});
