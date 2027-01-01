import crypto from "node:crypto";
import type { WebSocket } from "ws";

/**
 * Warm transfer for browser calls. The owner keeps the owner console open
 * (laptop or phone browser). When a caller needs a person, Cynthia puts them on
 * hold and the console rings with a full briefing. The owner accepts, hears the
 * briefing, then joins and talks to the caller directly (WebRTC audio + text,
 * signalled through this hub).
 *
 *   owner in:  hello {password} | accept {id} | decline {id} | join {id} | rtc {id, data} | chat {id, text} | hangup {id}
 *   owner out: welcome | denied | ring {call} | briefing {id, summary} | taken {id} | connected {id}
 *              | rtc {id, data} | chat {id, text} | caller-left {id} | missed {id}
 */
export const RING_TIMEOUT_MS = 30_000;
const JOIN_TIMEOUT_MS = 90_000;

export interface RingInfo {
  business: string;
  profileId: string;
  reason: string;
  summary: string;
  callerNumber: string;
  transcript: { role: "caller" | "cynthia"; text: string }[];
}

/** The caller's side of a transfer (implemented by the web call socket). */
export interface CallerLink {
  send(msg: object): void;
  accepted(): void;
  connected(): void;
  failed(why: "declined" | "no-answer"): void;
  ownerLeft(): void;
  log(who: "caller" | "owner", text: string): void;
}

type Stage = "ringing" | "briefing" | "connected";
interface Transfer {
  id: string;
  info: RingInfo;
  link: CallerLink;
  stage: Stage;
  owner?: WebSocket;
  declinedBy: Set<WebSocket>;
  timer?: NodeJS.Timeout;
  startedAt: number;
}

export class OwnerHub {
  private owners = new Set<WebSocket>();
  private calls = new Map<string, Transfer>();

  constructor(private readonly password: string, private readonly requirePassword: boolean) {}

  isOnline(): boolean {
    return this.owners.size > 0;
  }

  // ---------- owner side ----------

  addOwner(ws: WebSocket): void {
    let authed = false;
    const send = (m: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
    const authTimer = setTimeout(() => !authed && ws.close(4001, "auth"), 15_000);

    ws.on("message", (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!authed) {
        if (msg.type !== "hello") return;
        // a public deployment without ADMIN_PASSWORD never lets anyone in
        if (this.requirePassword && (!this.password || !safeEqual(String(msg.password ?? ""), this.password))) {
          send({ type: "denied" });
          // slow down password guessing
          setTimeout(() => ws.close(4003, "denied"), 1500);
          return;
        }
        authed = true;
        clearTimeout(authTimer);
        this.owners.add(ws);
        send({ type: "welcome" });
        // calls already waiting
        for (const t of this.calls.values()) if (t.stage === "ringing") send({ type: "ring", call: this.publicCall(t) });
        return;
      }
      const t = this.calls.get(String(msg.id ?? ""));
      if (!t) return;
      switch (msg.type) {
        case "accept":
          if (t.stage !== "ringing") return send({ type: "taken", id: t.id });
          clearTimeout(t.timer);
          t.stage = "briefing";
          t.owner = ws;
          for (const o of this.owners) if (o !== ws) o.send(JSON.stringify({ type: "taken", id: t.id }));
          t.link.accepted();
          // owner listens to the briefing, then joins; give up if they never do
          t.timer = setTimeout(() => this.fail(t, "no-answer"), JOIN_TIMEOUT_MS);
          break;
        case "decline":
          if (t.stage !== "ringing") return;
          t.declinedBy.add(ws);
          if ([...this.owners].every((o) => t.declinedBy.has(o))) this.fail(t, "declined");
          break;
        case "join":
          if (t.owner !== ws || t.stage !== "briefing") return;
          clearTimeout(t.timer);
          t.stage = "connected";
          t.link.connected();
          send({ type: "connected", id: t.id });
          break;
        case "rtc":
          if (t.owner === ws && t.stage === "connected") t.link.send({ type: "rtc", data: msg.data });
          break;
        case "chat": {
          if (t.owner !== ws || t.stage !== "connected") return;
          const text = String(msg.text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 500);
          if (!text) return;
          t.link.send({ type: "chat", from: "owner", text });
          t.link.log("owner", text);
          break;
        }
        case "hangup":
          if (t.owner !== ws) return;
          this.calls.delete(t.id);
          t.link.ownerLeft();
          break;
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      this.owners.delete(ws);
      for (const t of [...this.calls.values()]) {
        if (t.owner === ws) {
          if (t.stage === "connected") {
            this.calls.delete(t.id);
            t.link.ownerLeft();
          } else this.fail(t, "no-answer");
        } else if (t.stage === "ringing" && (this.owners.size === 0 || [...this.owners].every((o) => t.declinedBy.has(o)))) {
          this.fail(t, this.owners.size === 0 ? "no-answer" : "declined");
        }
      }
    });
  }

  // ---------- caller side ----------

  /** Ring every online owner. Returns the transfer id, or null if nobody is online. */
  ring(info: RingInfo, link: CallerLink): string | null {
    if (!this.isOnline()) return null;
    const id = crypto.randomUUID();
    const t: Transfer = { id, info, link, stage: "ringing", declinedBy: new Set(), startedAt: Date.now() };
    t.timer = setTimeout(() => this.fail(t, "no-answer"), RING_TIMEOUT_MS);
    this.calls.set(id, t);
    this.broadcast({ type: "ring", call: this.publicCall(t) });
    return id;
  }

  /** The AI-written summary arrives a moment after the ring. */
  briefing(id: string, summary: string): void {
    const t = this.calls.get(id);
    if (!t || !summary) return;
    t.info.summary = summary;
    if (t.owner) t.owner.send(JSON.stringify({ type: "briefing", id, summary }));
    else this.broadcast({ type: "briefing", id, summary });
  }

  fromCaller(id: string, msg: { type: "rtc"; data: unknown } | { type: "chat"; text: string }): void {
    const t = this.calls.get(id);
    if (!t || t.stage !== "connected" || !t.owner) return;
    t.owner.send(JSON.stringify({ ...msg, id }));
  }

  callerLeft(id: string): void {
    const t = this.calls.get(id);
    if (!t) return;
    clearTimeout(t.timer);
    this.calls.delete(id);
    if (t.owner) t.owner.send(JSON.stringify({ type: "caller-left", id }));
    else this.broadcast({ type: "caller-left", id });
  }

  private fail(t: Transfer, why: "declined" | "no-answer"): void {
    if (!this.calls.has(t.id)) return;
    clearTimeout(t.timer);
    this.calls.delete(t.id);
    this.broadcast({ type: "missed", id: t.id });
    t.link.failed(why);
  }

  private broadcast(m: object): void {
    const s = JSON.stringify(m);
    for (const o of this.owners) if (o.readyState === o.OPEN) o.send(s);
  }

  private publicCall(t: Transfer) {
    return { id: t.id, ...t.info, waitingSince: t.startedAt };
  }
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
