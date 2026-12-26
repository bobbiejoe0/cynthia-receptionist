import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { JsonFile } from "./jsonFile.js";
import type { Booking, BusinessProfile, CallRecord, OutboxMessage } from "../types.js";
import { validateProfile } from "../profile.js";

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

/**
 * Profiles live in <dataDir>/profiles/<id>.json. On first run they are seeded
 * from the repo's ./profiles folder, so edits in the admin page survive restarts
 * and never touch the committed demo files.
 */
export class ProfileStore {
  private readonly dir: string;

  constructor(dataDir: string, seedDir: string) {
    this.dir = path.join(dataDir, "profiles");
    fs.mkdirSync(this.dir, { recursive: true });
    if (fs.existsSync(seedDir)) {
      for (const f of fs.readdirSync(seedDir)) {
        if (!f.endsWith(".json")) continue;
        const target = path.join(this.dir, f);
        if (!fs.existsSync(target)) fs.copyFileSync(path.join(seedDir, f), target);
      }
    }
  }

  list(): BusinessProfile[] {
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => this.get(f.replace(/\.json$/, "")))
      .filter((p): p is BusinessProfile => p !== undefined);
  }

  get(id: string): BusinessProfile | undefined {
    if (!/^[a-z0-9-]+$/.test(id)) return undefined;
    const file = path.join(this.dir, `${id}.json`);
    if (!fs.existsSync(file)) return undefined;
    return JSON.parse(fs.readFileSync(file, "utf8")) as BusinessProfile;
  }

  save(profile: BusinessProfile): BusinessProfile {
    const errors = validateProfile(profile);
    if (errors.length) throw new Error(`Invalid profile: ${errors.join("; ")}`);
    new JsonFile<BusinessProfile>(path.join(this.dir, `${profile.id}.json`), () => profile).write(profile);
    return profile;
  }
}

export class BookingStore {
  private readonly file: JsonFile<Booking[]>;
  constructor(dataDir: string) {
    this.file = new JsonFile<Booking[]>(path.join(dataDir, "bookings.json"), () => []);
  }
  all(): Booking[] {
    return this.file.read();
  }
  forProfile(profileId: string): Booking[] {
    return this.all().filter((b) => b.profileId === profileId);
  }
  get(id: string): Booking | undefined {
    return this.all().find((b) => b.id === id);
  }
  insert(b: Booking): Booking {
    this.file.update((list) => {
      list.push(b);
    });
    return b;
  }
  patch(id: string, patch: Partial<Booking>): Booking | undefined {
    let found: Booking | undefined;
    this.file.update((list) => {
      const b = list.find((x) => x.id === id);
      if (b) {
        Object.assign(b, patch);
        found = b;
      }
    });
    return found;
  }
}

export class CallStore {
  private readonly file: JsonFile<CallRecord[]>;
  constructor(dataDir: string) {
    this.file = new JsonFile<CallRecord[]>(path.join(dataDir, "calls.json"), () => []);
  }
  all(): CallRecord[] {
    return [...this.file.read()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  get(callSid: string): CallRecord | undefined {
    return this.file.read().find((c) => c.callSid === callSid);
  }
  upsert(rec: CallRecord): CallRecord {
    this.file.update((list) => {
      const i = list.findIndex((c) => c.callSid === rec.callSid);
      if (i >= 0) list[i] = rec;
      else list.push(rec);
      // keep the file small
      if (list.length > 1000) list.splice(0, list.length - 1000);
    });
    return rec;
  }
}

export class Outbox {
  private readonly file: JsonFile<OutboxMessage[]>;
  constructor(dataDir: string) {
    this.file = new JsonFile<OutboxMessage[]>(path.join(dataDir, "outbox.json"), () => []);
  }
  all(): OutboxMessage[] {
    return [...this.file.read()].reverse();
  }
  add(m: OutboxMessage): OutboxMessage {
    this.file.update((list) => {
      list.push(m);
      if (list.length > 1000) list.splice(0, list.length - 1000);
    });
    return m;
  }
}

export interface Stores {
  profiles: ProfileStore;
  bookings: BookingStore;
  calls: CallStore;
  outbox: Outbox;
}

export function createStores(dataDir: string, seedDir: string): Stores {
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    profiles: new ProfileStore(dataDir, seedDir),
    bookings: new BookingStore(dataDir),
    calls: new CallStore(dataDir),
    outbox: new Outbox(dataDir),
  };
}
