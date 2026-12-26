import "dotenv/config";
import { loadConfig, relayWsUrl, twilioConfigured } from "./config.js";
import { createApp } from "./app.js";

const cfg = loadConfig();
const ada = createApp(cfg);
const port = await ada.listen();

console.log(`Cynthia receptionist listening on http://localhost:${port}`);
console.log(`  demo page:    http://localhost:${port}/`);
console.log(`  admin page:   http://localhost:${port}/admin${cfg.adminPassword ? " (password protected)" : " (open - local only)"}`);
if (cfg.publicBaseUrl) {
  console.log(`  voice webhook: ${cfg.publicBaseUrl}/twilio/voice   (POST)`);
  console.log(`  relay socket:  ${relayWsUrl(cfg)}`);
} else {
  console.log("  PUBLIC_BASE_URL is not set - Twilio cannot reach this server yet (see DEPLOY.md).");
}
if (!twilioConfigured(cfg)) console.log("  Twilio credentials missing - SMS runs in dry-run mode (see data/outbox.json).");
if (!cfg.llmApiKey) console.log("  LLM_API_KEY missing - callers hear the greeting, then a polite callback message (owner alerted once per call).");

const shutdown = () => ada.close().then(() => process.exit(0));
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
