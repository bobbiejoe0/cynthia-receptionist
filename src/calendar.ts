import type { Booking, BusinessProfile, Service } from "./types.js";
import type { BookingStore } from "./store/stores.js";
import { newId } from "./store/stores.js";
import {
  addDays,
  daysBetween,
  fromMinutes,
  isValidDate,
  isValidTime,
  localNow,
  toMinutes,
  weekdayOf,
} from "./time.js";

export interface DayAvailability {
  date: string;
  open: boolean;
  reason?: string;
  slots: string[]; // HH:MM start times
}

export type BookingResult =
  | { ok: true; booking: Booking }
  | { ok: false; error: string; alternatives?: string[] };

export function findService(p: BusinessProfile, idOrName: string): Service | undefined {
  const q = (idOrName ?? "").toLowerCase().trim();
  if (!q) return undefined;
  return (
    p.services.find((s) => s.id.toLowerCase() === q) ??
    p.services.find((s) => s.name.toLowerCase() === q) ??
    p.services.find((s) => s.name.toLowerCase().includes(q) || q.includes(s.id.toLowerCase()))
  );
}

function overlaps(aStart: number, aDur: number, bStart: number, bDur: number): boolean {
  return aStart < bStart + bDur && bStart < aStart + aDur;
}

export class Calendar {
  constructor(
    private readonly bookings: BookingStore,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Free start times for a service on a date, honouring hours, closures, notice and capacity. */
  availability(p: BusinessProfile, service: Service, date: string): DayAvailability {
    if (!isValidDate(date)) return { date, open: false, reason: "invalid date", slots: [] };
    const now = localNow(this.clock(), p.timezone);
    const ahead = daysBetween(now.date, date);
    if (ahead < 0) return { date, open: false, reason: "that date is in the past", slots: [] };
    if (ahead > p.booking.maxDaysAhead)
      return { date, open: false, reason: `we only book up to ${p.booking.maxDaysAhead} days ahead`, slots: [] };
    const closure = p.closures?.[date];
    if (closure) return { date, open: false, reason: `closed: ${closure}`, slots: [] };
    const windows = p.hours[weekdayOf(date)] ?? [];
    if (windows.length === 0) return { date, open: false, reason: "closed that day", slots: [] };

    const taken = this.bookings
      .forProfile(p.id)
      .filter((b) => b.status === "confirmed" && b.date === date)
      .map((b) => ({ start: toMinutes(b.time), dur: b.durationMinutes }));
    const earliest = ahead === 0 ? now.minutes + p.booking.minNoticeMinutes : -1;
    const capacity = Math.max(1, p.booking.capacity || 1);

    const slots: string[] = [];
    for (const w of windows) {
      const close = toMinutes(w.close);
      for (let t = toMinutes(w.open); t + service.durationMinutes <= close; t += p.booking.slotMinutes) {
        if (t < earliest) continue;
        const clashes = taken.filter((b) => overlaps(t, service.durationMinutes, b.start, b.dur)).length;
        if (clashes < capacity) slots.push(fromMinutes(t));
      }
    }
    return { date, open: true, slots };
  }

  /** Next free slots across upcoming days (used when the caller asks "when's your next opening?"). */
  nextAvailable(p: BusinessProfile, service: Service, fromDate?: string, limit = 6): { date: string; time: string }[] {
    const today = localNow(this.clock(), p.timezone).date;
    const start = fromDate && isValidDate(fromDate) && fromDate > today ? fromDate : today;
    const out: { date: string; time: string }[] = [];
    for (let i = 0; i <= p.booking.maxDaysAhead && out.length < limit; i++) {
      const date = addDays(start, i);
      const day = this.availability(p, service, date);
      for (const time of day.slots) {
        out.push({ date, time });
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  /**
   * Book a slot. Availability is re-checked synchronously right before the insert,
   * so two callers can never get the same slot (no double booking).
   */
  book(
    p: BusinessProfile,
    input: { serviceId: string; date: string; time: string; customerName: string; customerPhone: string; callSid?: string; source?: Booking["source"] },
  ): BookingResult {
    const service = findService(p, input.serviceId);
    if (!service) return { ok: false, error: `unknown service "${input.serviceId}"` };
    if (!service.bookable) return { ok: false, error: `${service.name} cannot be booked by phone; offer a handover instead` };
    if (!isValidDate(input.date)) return { ok: false, error: "date must be YYYY-MM-DD" };
    if (!isValidTime(input.time)) return { ok: false, error: "time must be HH:MM (24h)" };
    const name = (input.customerName ?? "").trim();
    if (name.length < 2) return { ok: false, error: "customer name is required" };
    const phone = (input.customerPhone ?? "").trim();
    if (!/^\+?[0-9 ()-]{7,20}$/.test(phone)) return { ok: false, error: "a valid customer phone number is required" };

    const day = this.availability(p, service, input.date);
    if (!day.open) return { ok: false, error: day.reason ?? "closed", alternatives: this.alternatives(p, service, input.date) };
    if (!day.slots.includes(input.time)) {
      const nearby = day.slots
        .map((s) => ({ s, d: Math.abs(toMinutes(s) - toMinutes(input.time)) }))
        .sort((a, b) => a.d - b.d)
        .slice(0, 3)
        .map((x) => x.s)
        .sort();
      return {
        ok: false,
        error: "that time is not available",
        alternatives: nearby.length ? nearby.map((t) => `${input.date} ${t}`) : this.alternatives(p, service, input.date),
      };
    }

    const booking: Booking = {
      id: newId("bk"),
      profileId: p.id,
      serviceId: service.id,
      serviceName: service.name,
      date: input.date,
      time: input.time,
      durationMinutes: service.durationMinutes,
      customerName: name,
      customerPhone: phone,
      status: "confirmed",
      createdAt: this.clock().toISOString(),
      callSid: input.callSid,
      source: input.source ?? "phone",
    };
    return { ok: true, booking: this.bookings.insert(booking) };
  }

  cancel(id: string): Booking | undefined {
    return this.bookings.patch(id, { status: "cancelled" });
  }

  private alternatives(p: BusinessProfile, service: Service, date: string): string[] {
    const from = isValidDate(date) ? date : undefined;
    return this.nextAvailable(p, service, from, 3).map((x) => `${x.date} ${x.time}`);
  }
}
