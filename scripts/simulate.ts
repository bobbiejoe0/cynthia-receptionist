/**
 * Replays a scripted ConversationRelay call against a local Cynthia server.
 *   npm run simulate           -> deterministic rule-based mock LLM (no keys needed)
 *   npm run simulate -- --live -> the real LLM from .env (LLM_BASE_URL / LLM_API_KEY / LLM_MODEL)
 * Twilio is never contacted: SMS go to the in-memory outbox (dry-run).
 */
import "dotenv/config";
import { loadConfig } from "../src/config.js";
import { OpenAICompatibleLlm } from "../src/agent/llm.js";
import { runSimulation } from "../src/simulator.js";

const live = process.argv.includes("--live");
const envCfg = loadConfig();
if (live && !envCfg.llmApiKey) {
  console.error("--live needs LLM_API_KEY in .env");
  process.exit(1);
}

console.log(`Cynthia ConversationRelay simulator (${live ? `live LLM: ${envCfg.llmModel}` : "mock LLM"})\n`);
const result = await runSimulation({
  log: (l) => console.log(l),
  turnTimeoutMs: live ? 45_000 : 10_000,
  llm: live
    ? () => new OpenAICompatibleLlm({ baseUrl: envCfg.llmBaseUrl, apiKey: envCfg.llmApiKey, model: envCfg.llmModel, stream: envCfg.llmStream })
    : undefined,
});

console.log("\nOutbox (dry-run SMS):");
for (const m of result.outbox) console.log(`  [${m.kind}] to ${m.to}: ${m.body}`);
console.log(`\nSummary: ${result.callRecord?.summary ?? "(none)"}`);
const failed = result.checks.filter((c) => !c.pass);
console.log(`\n${result.checks.length - failed.length}/${result.checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
