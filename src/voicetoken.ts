import crypto from "node:crypto";
import type { AppConfig } from "./config.js";
import { twilioConfigured } from "./config.js";

/**
 * Twilio Voice access token (a signed JWT) so a website caller's browser can
 * place a call through Twilio. Used to ring the owner's real phone number and
 * bridge it to the browser call. Signed here with the API key secret; no SDK needed.
 */
export function voiceClientConfigured(cfg: AppConfig): boolean {
  return twilioConfigured(cfg) && Boolean(cfg.twilioApiKey && cfg.twilioApiSecret && cfg.twilioTwimlAppSid);
}

export function voiceAccessToken(cfg: AppConfig, identity: string, ttlSeconds = 600, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const header = { typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1" };
  const payload = {
    jti: `${cfg.twilioApiKey}-${iat}`,
    iss: cfg.twilioApiKey,
    sub: cfg.twilioAccountSid,
    iat,
    nbf: iat,
    exp: iat + ttlSeconds,
    grants: {
      identity,
      voice: { outgoing: { application_sid: cfg.twilioTwimlAppSid }, incoming: { allow: false } },
    },
  };
  const unsigned = `${b64(header)}.${b64(payload)}`;
  const sig = crypto.createHmac("sha256", cfg.twilioApiSecret).update(unsigned).digest("base64url");
  return `${unsigned}.${sig}`;
}
