import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { WebSocketServer } from "ws";
import type { AppConfig } from "./config.js";
import { twilioConfigured } from "./config.js";
import { createStores, type Stores } from "./store/stores.js";
import { Calendar } from "./calendar.js";
import { TwilioClient, validateTwilioSignature } from "./twilio.js";
import { OpenAICompatibleLlm, type LlmClient } from "./agent/llm.js";
import type { CallSession, HandoffData } from "./agent/session.js";
import { clientDialTwiml, connectTwiml, dialTwiml, sayTwiml, whisperTwiml } from "./twiml.js";
import { handleRelaySocket } from "./relay.js";
import { handleWebCallSocket, WebCallLimiter } from "./webcall.js";
import { synthesize, TtsLimiter, TTS_VOICES } from "./tts.js";
import { OwnerHub, type CallerLink } from "./ownerhub.js";
import { validateProfile } from "./profile.js";
import type { BusinessProfile } from "./types.js";

export interface AppContext {
  cfg: AppConfig;
  stores: Stores;
  calendar: Calendar;
  twilio: TwilioClient;
  llm: LlmClient;
  clock: () => Date;
  sessions: Map<string, CallSession>;
  /** Owners online in the owner console, for live transfers from browser calls. */
  owners: OwnerHub;
  /** Phone transfers waiting for the owner to accept (whisper briefing), by caller CallSid. */
  handoffs: Map<string, Handoff>;
}

/** A transfer waiting for the owner to answer their phone and press 1 after the briefing. */
export interface Handoff {
  business: string;
  reason: string;
  summary: string;
  caller: string;
  accepted: boolean;
  at: number;
  /** Website caller's side, when the transfer started from a browser call. */
  link?: CallerLink;
  ownerPhone?: string;
  profileId?: string;
}

export interface CreateAppOptions {
  llm?: LlmClient;
  clock?: () => Date;
  fetchImpl?: typeof fetch;
}

export function createApp(cfg: AppConfig, opts: CreateAppOptions = {}) {
  const clock = opts.clock ?? (() => new Date());
  const stores = createStores(cfg.dataDir, cfg.profilesDir);
  const ctx: AppContext = {
    cfg,
    stores,
    clock,
    calendar: new Calendar(stores.bookings, clock),
    twilio: new TwilioClient(cfg, stores.outbox, opts.fetchImpl),
    llm:
      opts.llm ??
      new OpenAICompatibleLlm({ baseUrl: cfg.llmBaseUrl, apiKey: cfg.llmApiKey, model: cfg.llmModel, stream: cfg.llmStream, fallbackModels: cfg.llmFallbackModels }, opts.fetchImpl),
    sessions: new Map(),
    // the owner console needs ADMIN_PASSWORD on a public deployment; open locally
    owners: new OwnerHub(cfg.adminPassword, Boolean(cfg.adminPassword) || cfg.publicBaseUrl.startsWith("https://")),
    handoffs: new Map(),
  };

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json({ limit: "200kb" }));

  // ---------- Twilio webhooks ----------
  const twilioAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!cfg.validateTwilioSignature || !cfg.twilioAuthToken) return next();
    if (!cfg.publicBaseUrl) {
      console.warn("[twilio] PUBLIC_BASE_URL not set; cannot validate signature");
      return res.status(500).type("text/xml").send(sayTwiml("This line is not configured yet."));
    }
    const url = cfg.publicBaseUrl + req.originalUrl;
    if (!validateTwilioSignature(cfg.twilioAuthToken, req.header("x-twilio-signature"), url, req.body ?? {})) {
      return res.status(403).send("invalid signature");
    }
    next();
  };

  const profileFor = (req: Request): BusinessProfile | undefined =>
    stores.profiles.get(String(req.query.profile ?? "")) ?? stores.profiles.get(cfg.defaultProfileId);

  app.post("/twilio/voice", twilioAuth, (req, res) => {
    const p = profileFor(req);
    res.type("text/xml");
    if (!p) return res.send(sayTwiml("Sorry, this line is not configured yet. Goodbye."));
    if (!cfg.publicBaseUrl.startsWith("https://"))
      return res.send(sayTwiml("Sorry, the assistant is not reachable right now. Please try again later.", p.language));
    const outbound = String(req.body.Direction ?? "").startsWith("outbound");
    const caller = String(outbound ? req.body.To ?? "" : req.body.From ?? "");
    res.send(connectTwiml(cfg, p, String(req.body.CallSid ?? ""), caller));
  });

  app.post("/twilio/connect-action", twilioAuth, (req, res) => {
    const p = profileFor(req);
    const lang = p?.language ?? "en-GB";
    res.type("text/xml");
    let data: HandoffData | undefined;
    try {
      data = req.body.HandoffData ? (JSON.parse(String(req.body.HandoffData)) as HandoffData) : undefined;
    } catch {
      data = undefined;
    }
    const ownerPhone = p?.handover.ownerPhone || cfg.ownerPhone;
    if (data?.action === "transfer" && ownerPhone) {
      const callSid = String(req.body.CallSid ?? "");
      ctx.handoffs.set(callSid, {
        business: p?.name ?? "the business",
        reason: data.reason,
        summary: data.summary,
        caller: String(req.body.From ?? ""),
        accepted: false,
        at: Date.now(),
      });
      for (const [k, h] of ctx.handoffs) if (Date.now() - h.at > 3_600_000) ctx.handoffs.delete(k);
      return res.send(
        dialTwiml({
          say: "Please hold while I get someone for you.",
          whisperUrl: `${cfg.publicBaseUrl}/twilio/whisper?call=${encodeURIComponent(callSid)}&profile=${encodeURIComponent(p?.id ?? "")}`,
          language: lang,
          to: ownerPhone,
          callerId: cfg.twilioPhoneNumber || String(req.body.To ?? ""),
          action: `${cfg.publicBaseUrl}/twilio/dial-status?profile=${encodeURIComponent(p?.id ?? "")}&caller=${encodeURIComponent(String(req.body.From ?? ""))}`,
        }),
      );
    }
    if (data?.action === "end") return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
    // session ended without a handoff (error or socket dropped)
    const failed = String(req.body.SessionStatus ?? "").toLowerCase() === "failed" || req.body.ErrorCode;
    res.send(sayTwiml(failed ? "Sorry, something went wrong on our side. Please call back in a moment. Goodbye." : "Goodbye.", lang));
  });

  // The owner's phone picked up: Cynthia briefs them before they are connected to the caller.
  app.post("/twilio/whisper", twilioAuth, (req, res) => {
    const p = profileFor(req);
    const call = String(req.query.call ?? "");
    const h = ctx.handoffs.get(call);
    // website caller: show "picked up, Cynthia is briefing them"
    h?.link?.accepted();
    res.type("text/xml");
    res.send(
      whisperTwiml({
        language: p?.language ?? "en-GB",
        business: h?.business ?? p?.name ?? "the business",
        reason: h?.reason ?? "",
        summary: h?.summary ?? "",
        caller: h?.caller ?? "",
        acceptUrl: `${cfg.publicBaseUrl}/twilio/whisper-accept?call=${encodeURIComponent(call)}&profile=${encodeURIComponent(p?.id ?? "")}`,
      }),
    );
  });

  app.post("/twilio/whisper-accept", twilioAuth, (req, res) => {
    const p = profileFor(req);
    const h = ctx.handoffs.get(String(req.query.call ?? ""));
    res.type("text/xml");
    if (String(req.body.Digits ?? "") === "1" && h) {
      h.accepted = true;
      h.link?.connected();
      // an empty response ends the whisper and bridges the two calls
      return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say${p?.language ? ` language="${p.language}"` : ""}>Connecting you now.</Say></Response>`);
    }
    res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
  });

  // A website caller's browser (Twilio Voice SDK) asks to be put through to the owner's phone.
  app.post("/twilio/client-voice", twilioAuth, (req, res) => {
    res.type("text/xml");
    const id = String(req.body.transferId ?? "");
    const h = ctx.handoffs.get(id);
    if (!h || !h.link || !h.ownerPhone || Date.now() - h.at > 5 * 60_000)
      return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
    res.send(
      clientDialTwiml({
        to: h.ownerPhone,
        callerId: cfg.twilioPhoneNumber,
        action: `${cfg.publicBaseUrl}/twilio/client-dial-status?t=${encodeURIComponent(id)}`,
        whisperUrl: `${cfg.publicBaseUrl}/twilio/whisper?call=${encodeURIComponent(id)}&profile=${encodeURIComponent(h.profileId ?? "")}`,
      }),
    );
  });

  app.post("/twilio/client-dial-status", twilioAuth, (req, res) => {
    res.type("text/xml");
    const id = String(req.query.t ?? "");
    const h = ctx.handoffs.get(id);
    ctx.handoffs.delete(id);
    const status = String(req.body.DialCallStatus ?? "");
    if (h?.link) {
      if (h.accepted && (status === "completed" || status === "answered")) h.link.ownerLeft();
      else h.link.failed("no-answer");
    }
    res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
  });

  app.post("/twilio/dial-status", twilioAuth, async (req, res) => {
    const p = profileFor(req);
    res.type("text/xml");
    const status = String(req.body.DialCallStatus ?? "");
    const h = ctx.handoffs.get(String(req.body.CallSid ?? ""));
    ctx.handoffs.delete(String(req.body.CallSid ?? ""));
    // connected only if the owner pressed 1 after the briefing (a declined whisper also reports "completed")
    if ((status === "completed" || status === "answered") && (!h || h.accepted))
      return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
    const ownerPhone = p?.handover.ownerPhone || cfg.ownerPhone;
    await ctx.twilio.sendSms(
      ownerPhone,
      `Cynthia alert (${p?.name ?? "business"}): missed transfer from ${String(req.query.caller ?? "unknown")}. Please call them back.`,
      "owner-alert",
    );
    res.send(sayTwiml("Sorry, nobody could pick up just now. I've passed on your number and someone will call you back soon. Goodbye.", p?.language));
  });

  // ---------- Public demo page (for judges) ----------
  const demoLimiter = new DemoLimiter(cfg.demoMaxCallsPerDay);
  app.get("/api/demo/info", (_req, res) => {
    const p = stores.profiles.get(cfg.defaultProfileId);
    res.json({
      business: p?.name,
      dialIn: cfg.demoDisplayNumber || null,
      callMeEnabled: twilioConfigured(cfg) && cfg.publicBaseUrl.startsWith("https://"),
      needsCode: Boolean(cfg.demoAccessCode),
      maxSeconds: cfg.demoCallMaxSeconds,
      profiles: stores.profiles.list().map((x) => ({ id: x.id, name: x.name })),
    });
  });

  app.post("/api/demo/call", async (req, res) => {
    const to = String(req.body.phone ?? "").replace(/[\s()-]/g, "");
    const profileId = String(req.body.profile ?? cfg.defaultProfileId);
    if (!/^\+[1-9]\d{7,14}$/.test(to)) return res.status(400).json({ error: "Enter your number in international format, e.g. +14155550123" });
    if (cfg.demoAccessCode && !safeEqual(String(req.body.code ?? ""), cfg.demoAccessCode))
      return res.status(403).json({ error: "Wrong access code (see the Devpost submission)" });
    if (cfg.demoAllowedPrefixes.length && !cfg.demoAllowedPrefixes.some((pre) => to.startsWith(pre)))
      return res.status(400).json({ error: "Calls to that country are not enabled for this demo" });
    if (!stores.profiles.get(profileId)) return res.status(400).json({ error: "Unknown demo business" });
    const limited = demoLimiter.check(req.ip ?? "?", to);
    if (limited) return res.status(429).json({ error: limited });
    try {
      const call = await ctx.twilio.callOut(to, profileId);
      demoLimiter.record(req.ip ?? "?", to);
      res.json({ ok: true, sid: call.sid, message: "Calling you now - answer and talk to Cynthia!" });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  // ---------- Admin ----------
  const adminAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!cfg.adminPassword) {
      if (cfg.publicBaseUrl.startsWith("https://"))
        return res.status(403).send("Set ADMIN_PASSWORD to use the admin page on a public deployment.");
      return next(); // local development
    }
    const [scheme, encoded] = String(req.header("authorization") ?? "").split(" ");
    const pass = scheme === "Basic" && encoded ? Buffer.from(encoded, "base64").toString().split(":").slice(1).join(":") : "";
    if (safeEqual(pass, cfg.adminPassword)) return next();
    res.set("WWW-Authenticate", 'Basic realm="Cynthia admin"').status(401).send("Authentication required");
  };

  app.get("/admin", adminAuth, (_req, res) => res.sendFile(path.join(publicDir(), "admin.html")));
  const admin = express.Router();
  admin.get("/status", (_req, res) =>
    res.json({
      twilio: twilioConfigured(cfg),
      llm: Boolean(cfg.llmApiKey),
      llmModel: cfg.llmModel,
      publicBaseUrl: cfg.publicBaseUrl || null,
      ownerPhone: Boolean(cfg.ownerPhone),
      defaultProfile: cfg.defaultProfileId,
      activeCalls: ctx.sessions.size,
    }),
  );
  admin.get("/profiles", (_req, res) => res.json(stores.profiles.list()));
  admin.get("/profiles/:id", (req, res) => {
    const p = stores.profiles.get(req.params.id);
    return p ? res.json(p) : res.status(404).json({ error: "not found" });
  });
  admin.put("/profiles/:id", (req, res) => {
    const p = req.body as BusinessProfile;
    if (p?.id !== req.params.id) return res.status(400).json({ errors: ["id in body must match the URL"] });
    const errors = validateProfile(p);
    if (errors.length) return res.status(400).json({ errors });
    res.json(stores.profiles.save(p));
  });
  admin.get("/bookings", (req, res) => {
    const list = req.query.profile ? stores.bookings.forProfile(String(req.query.profile)) : stores.bookings.all();
    res.json([...list].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)));
  });
  admin.post("/bookings", (req, res) => {
    const p = stores.profiles.get(String(req.body.profileId ?? ""));
    if (!p) return res.status(400).json({ error: "unknown profile" });
    const r = ctx.calendar.book(p, { ...req.body, source: "admin" });
    return r.ok ? res.json(r.booking) : res.status(409).json(r);
  });
  admin.post("/bookings/:id/cancel", (req, res) => {
    const b = ctx.calendar.cancel(req.params.id);
    return b ? res.json(b) : res.status(404).json({ error: "not found" });
  });
  admin.get("/calls", (_req, res) => res.json(stores.calls.all().slice(0, 200)));
  admin.get("/outbox", (_req, res) => res.json(stores.outbox.all().slice(0, 200)));
  admin.post("/call-me", async (req, res) => {
    try {
      const call = await ctx.twilio.callOut(String(req.body.phone ?? ""), String(req.body.profile ?? cfg.defaultProfileId));
      res.json({ ok: true, sid: call.sid });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });
  app.use("/api/admin", adminAuth, admin);

  app.get("/talk", (_req, res) => res.sendFile(path.join(publicDir(), "talk.html")));
  // the owner console signs in over its socket with ADMIN_PASSWORD
  app.get("/owner", (_req, res) => res.sendFile(path.join(publicDir(), "owner.html")));
  app.get("/api/owner/status", (_req, res) => res.json({ online: ctx.owners.isOnline() }));
  // STUN by default; set ICE_SERVERS (JSON list, e.g. with a TURN server) for callers behind strict networks
  app.get("/api/ice", (_req, res) => {
    let iceServers: unknown = [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun1.l.google.com:19302" }];
    try {
      if (process.env.ICE_SERVERS) iceServers = JSON.parse(process.env.ICE_SERVERS);
    } catch {
      /* keep the default */
    }
    res.json({ iceServers });
  });
  const ttsLimiter = new TtsLimiter(300);
  app.get("/api/tts", async (req, res) => {
    const text = String(req.query.text ?? "").trim();
    const voice = String(req.query.voice ?? "libby");
    if (!text) return res.status(400).end();
    if (!TTS_VOICES[voice]) return res.status(400).json({ error: "unknown voice" });
    if (!ttsLimiter.allow(req.ip ?? "?")) return res.status(429).end();
    try {
      const audio = await synthesize(text, voice);
      res.set("Content-Type", "audio/mpeg").set("Cache-Control", "public, max-age=86400").send(audio);
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });
  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.use(express.static(publicDir(), { index: "index.html" }));

  // ---------- HTTP + WebSocket server ----------
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const webLimiter = new WebCallLimiter(6);
  server.on("upgrade", (req, socket, head) => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    if (pathname === "/relay") return wss.handleUpgrade(req, socket, head, (ws) => handleRelaySocket(ctx, ws, req));
    if (pathname === "/web-call") return wss.handleUpgrade(req, socket, head, (ws) => handleWebCallSocket(ctx, ws, req, webLimiter));
    if (pathname === "/owner-ws") return wss.handleUpgrade(req, socket, head, (ws) => ctx.owners.addOwner(ws));
    socket.destroy();
  });

  return {
    app,
    server,
    ctx,
    listen(port = cfg.port): Promise<number> {
      return new Promise((resolve) => {
        server.listen(port, cfg.host || undefined, () => {
          const addr = server.address();
          resolve(typeof addr === "object" && addr ? addr.port : port);
        });
      });
    },
    close(): Promise<void> {
      for (const c of wss.clients) c.terminate();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function publicDir(): string {
  return path.resolve(process.cwd(), "public");
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** In-memory limits so a public "Call me" button can't be abused (per IP, per number, per day). */
class DemoLimiter {
  private events: { ip: string; to: string; at: number }[] = [];
  constructor(private readonly perDay: number) {}
  private prune() {
    const dayAgo = Date.now() - 86_400_000;
    this.events = this.events.filter((e) => e.at > dayAgo);
  }
  check(ip: string, to: string): string | null {
    this.prune();
    const hourAgo = Date.now() - 3_600_000;
    if (this.events.length >= this.perDay) return "The demo has reached today's call limit. Please dial the number instead.";
    if (this.events.filter((e) => e.ip === ip && e.at > hourAgo).length >= 3) return "Too many calls from this browser. Try again in an hour.";
    if (this.events.filter((e) => e.to === to && e.at > hourAgo).length >= 2) return "We already called that number recently. Try again later.";
    return null;
  }
  record(ip: string, to: string) {
    this.events.push({ ip, to, at: Date.now() });
  }
}
