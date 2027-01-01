import path from "node:path";

function env(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v.trim();
}

function bool(name: string, fallback: boolean): boolean {
  const v = env(name);
  if (!v) return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

function int(name: string, fallback: number): number {
  const n = Number.parseInt(env(name), 10);
  return Number.isFinite(n) ? n : fallback;
}

export interface AppConfig {
  port: number;
  /** Interface to bind (blank = all). Use 127.0.0.1 behind a reverse proxy. */
  host: string;
  /** Public https base URL, e.g. https://ada.example.com (no trailing slash). */
  publicBaseUrl: string;
  dataDir: string;
  profilesDir: string;
  defaultProfileId: string;

  twilioAccountSid: string;
  twilioAuthToken: string;
  /** Your Twilio number in E.164, used as caller ID / SMS sender. */
  twilioPhoneNumber: string;
  /** Browser calls that ring the owner's phone (created by scripts/setup-voice.mjs). */
  twilioApiKey: string;
  twilioApiSecret: string;
  twilioTwimlAppSid: string;
  validateTwilioSignature: boolean;

  ownerPhone: string;
  sendSummarySms: boolean;

  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  llmFallbackModels: string[];
  llmStream: boolean;

  ttsProvider: string;
  ttsVoice: string;
  transcriptionProvider: string;

  adminPassword: string;
  sessionSecret: string;

  demoAccessCode: string;
  demoAllowedPrefixes: string[];
  demoMaxCallsPerDay: number;
  demoCallMaxSeconds: number;
  demoDisplayNumber: string;

  /** Delay before ending the relay session after a goodbye/transfer line (ms per character). */
  speechMsPerChar: number;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const root = process.cwd();
  const cfg: AppConfig = {
    port: int("PORT", 8080),
    host: env("HOST", ""),
    publicBaseUrl: env("PUBLIC_BASE_URL", "").replace(/\/+$/, ""),
    dataDir: path.resolve(root, env("DATA_DIR", "data")),
    profilesDir: path.resolve(root, env("PROFILES_DIR", "profiles")),
    defaultProfileId: env("DEFAULT_PROFILE", "oakwood-dental"),

    twilioAccountSid: env("TWILIO_ACCOUNT_SID"),
    twilioAuthToken: env("TWILIO_AUTH_TOKEN"),
    twilioPhoneNumber: env("TWILIO_PHONE_NUMBER"),
    twilioApiKey: env("TWILIO_API_KEY"),
    twilioApiSecret: env("TWILIO_API_SECRET"),
    twilioTwimlAppSid: env("TWILIO_TWIML_APP_SID"),
    validateTwilioSignature: bool("VALIDATE_TWILIO_SIGNATURE", true),

    ownerPhone: env("OWNER_PHONE"),
    sendSummarySms: bool("SEND_SUMMARY_SMS", true),

    llmBaseUrl: env("LLM_BASE_URL", "https://api.groq.com/openai/v1").replace(/\/+$/, ""),
    llmApiKey: env("LLM_API_KEY"),
    llmModel: env("LLM_MODEL", "openai/gpt-oss-120b"),
    llmFallbackModels: env("LLM_FALLBACK_MODELS", "openai/gpt-oss-20b").split(",").map((m) => m.trim()).filter(Boolean),
    llmStream: bool("LLM_STREAM", true),

    ttsProvider: env("TTS_PROVIDER"),
    ttsVoice: env("TTS_VOICE"),
    transcriptionProvider: env("TRANSCRIPTION_PROVIDER"),

    adminPassword: env("ADMIN_PASSWORD"),
    sessionSecret: env("SESSION_SECRET", env("TWILIO_AUTH_TOKEN", "dev-only-secret")),

    demoAccessCode: env("DEMO_ACCESS_CODE"),
    demoAllowedPrefixes: env("DEMO_ALLOWED_PREFIXES")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    demoMaxCallsPerDay: int("DEMO_MAX_CALLS_PER_DAY", 40),
    demoCallMaxSeconds: int("DEMO_CALL_MAX_SECONDS", 240),
    demoDisplayNumber: env("DEMO_DISPLAY_NUMBER", env("TWILIO_PHONE_NUMBER")),

    speechMsPerChar: int("SPEECH_MS_PER_CHAR", 65),
  };
  return { ...cfg, ...overrides };
}

export function twilioConfigured(cfg: AppConfig): boolean {
  return Boolean(cfg.twilioAccountSid && cfg.twilioAuthToken && cfg.twilioPhoneNumber);
}

/** wss:// URL of the ConversationRelay socket derived from PUBLIC_BASE_URL. */
export function relayWsUrl(cfg: AppConfig): string {
  return cfg.publicBaseUrl.replace(/^http/, "ws") + "/relay";
}
