import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import type { AppContext } from "./app.js";
import { CallSession, type RelayOut } from "./agent/session.js";
import { relayToken } from "./twilio.js";

/**
 * Handles one ConversationRelay WebSocket. Twilio does speech-to-text and
 * text-to-speech; we only exchange JSON text messages:
 *   in:  setup | prompt | interrupt | dtmf | error | info
 *   out: text (tokens to speak) | end (hand the call back to TwiML)
 */
export function handleRelaySocket(ctx: AppContext, ws: WebSocket, _req: IncomingMessage): void {
  let session: CallSession | null = null;
  let partial = "";

  const send = (msg: RelayOut) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  const setupTimer = setTimeout(() => {
    if (!session) ws.close(4000, "setup timeout");
  }, 10_000);

  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    switch (msg.type) {
      case "setup": {
        clearTimeout(setupTimer);
        const params = msg.customParameters ?? {};
        const callSid = String(msg.callSid ?? "");
        if (ctx.cfg.validateTwilioSignature && params.token !== relayToken(ctx.cfg.sessionSecret, callSid)) {
          console.warn("[relay] rejected socket: bad token for", callSid);
          ws.close(4001, "unauthorized");
          return;
        }
        const profile = ctx.stores.profiles.get(String(params.profileId ?? "")) ?? ctx.stores.profiles.get(ctx.cfg.defaultProfileId);
        if (!profile) {
          ws.close(4004, "unknown profile");
          return;
        }
        // "caller" is set by our voice webhook: the customer's number for both inbound and "Call me" outbound calls
        const from = String(params.caller || msg.from || "");
        session = new CallSession({
          cfg: ctx.cfg,
          profile,
          llm: ctx.llm,
          calendar: ctx.calendar,
          messenger: ctx.twilio,
          stores: ctx.stores,
          clock: ctx.clock,
          send,
          call: { callSid, from, to: String(msg.to ?? ""), direction: String(msg.direction ?? "inbound") },
        });
        ctx.sessions.set(callSid, session);
        console.log(`[relay] call ${callSid} connected (${profile.id})`);
        break;
      }
      case "prompt": {
        if (!session) return;
        partial += (partial ? " " : "") + String(msg.voicePrompt ?? "");
        if (msg.last === false) return;
        const text = partial;
        partial = "";
        void session.handlePrompt(text);
        break;
      }
      case "interrupt":
        session?.handleInterrupt(String(msg.utteranceUntilInterrupt ?? ""));
        break;
      case "dtmf":
        if (session) void session.handleDtmf(String(msg.digit ?? ""));
        break;
      case "error":
        console.warn("[relay] Twilio error:", msg.description);
        break;
      default:
        break;
    }
  });

  ws.on("close", () => {
    clearTimeout(setupTimer);
    const s = session;
    if (!s) return;
    void s.finalize().finally(() => {
      // keep it briefly so the connect-action webhook can still read it
      setTimeout(() => ctx.sessions.delete(s.record.callSid), 60_000).unref?.();
    });
  });
}
