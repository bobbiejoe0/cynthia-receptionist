// One-time setup for "ring the owner's phone" from website calls.
// Creates a Twilio API key and a TwiML App in your account and appends
// TWILIO_API_KEY, TWILIO_API_SECRET and TWILIO_TWIML_APP_SID to the env file.
// Secrets are written to the file only, never printed.
//
//   node scripts/setup-voice.mjs /opt/cynthia/.env
import fs from "node:fs";

const envPath = process.argv[2] || ".env";
const env = Object.fromEntries(
  fs
    .readFileSync(envPath, "utf8")
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const sid = env.TWILIO_ACCOUNT_SID;
const token = env.TWILIO_AUTH_TOKEN;
const base = env.PUBLIC_BASE_URL;
if (!sid || !token) throw new Error("TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be set in " + envPath);
if (env.TWILIO_API_KEY && env.TWILIO_TWIML_APP_SID) {
  console.log("Already set up (TWILIO_API_KEY and TWILIO_TWIML_APP_SID exist). Nothing to do.");
  process.exit(0);
}

const auth = "Basic " + Buffer.from(`${sid}:${token}`).toString("base64");
async function post(path, form) {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/${path}`, {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.message || `Twilio HTTP ${res.status}`);
  return json;
}

const key = await post("Keys.json", { FriendlyName: "Cynthia browser transfers" });
const app = await post("Applications.json", {
  FriendlyName: "Cynthia browser transfers",
  VoiceUrl: base ? `${base}/twilio/client-voice` : "https://example.com/twilio/client-voice",
  VoiceMethod: "POST",
});
fs.appendFileSync(
  envPath,
  `\n# Browser calls -> owner's phone (created by scripts/setup-voice.mjs)\nTWILIO_API_KEY=${key.sid}\nTWILIO_API_SECRET=${key.secret}\nTWILIO_TWIML_APP_SID=${app.sid}\n`,
);
console.log(`Created API key ${key.sid} and TwiML App ${app.sid}; saved to ${envPath}.`);
console.log("The server updates the app's voice URL on every start, so a changing tunnel URL is fine.");
