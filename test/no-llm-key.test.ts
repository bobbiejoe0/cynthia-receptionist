import { test } from "node:test";
import assert from "node:assert/strict";
import { testEnv, makeSession } from "./helpers.js";
import { OpenAICompatibleLlm } from "../src/agent/llm.js";

test("without LLM_API_KEY the call stays polite: no LLM request, callback line, one owner alert", async () => {
  const env = testEnv();
  try {
    let fetches = 0;
    const fetchImpl = (async () => {
      fetches++;
      throw new Error("should not be called");
    }) as unknown as typeof fetch;
    const llm = new OpenAICompatibleLlm({ baseUrl: "https://llm.invalid/v1", apiKey: "", model: "m", stream: true }, fetchImpl);
    const { session, spoken } = makeSession(env, llm);
    await session.handlePrompt("What time do you open on Saturday?");
    await session.handlePrompt("Can I book a check-up?");
    assert.equal(fetches, 0);
    assert.match(spoken(), /call you back on this number/);
    const alerts = env.stores.outbox.all().filter((m) => m.kind === "owner-alert");
    assert.equal(alerts.length, 1);
  } finally {
    env.cleanup();
  }
});
