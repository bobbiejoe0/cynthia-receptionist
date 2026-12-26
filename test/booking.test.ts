import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { testEnv } from "./helpers.js";

describe("calendar booking", () => {
  const env = testEnv();
  after(env.cleanup);
  const oak = env.profile();
  const checkup = oak.services.find((s) => s.id === "checkup")!;
  const filling = oak.services.find((s) => s.id === "filling")!;
  const book = (date: string, time: string, serviceId = "checkup", name = "Sam Taylor") =>
    env.calendar.book(oak, { serviceId, date, time, customerName: name, customerPhone: "+447700900123", source: "test" });

  test("lists half-hour slots inside opening hours (Tuesday 8am-6pm)", () => {
    const day = env.calendar.availability(oak, checkup, "2027-01-19");
    assert.equal(day.open, true);
    assert.equal(day.slots[0], "08:00");
    assert.equal(day.slots.at(-1), "17:30");
    assert.equal(day.slots.length, 20);
  });

  test("Saturday is 9am-1pm, Sunday is closed", () => {
    const sat = env.calendar.availability(oak, checkup, "2027-01-23");
    assert.deepEqual([sat.slots[0], sat.slots.at(-1)], ["09:00", "12:30"]);
    const sun = env.calendar.availability(oak, checkup, "2027-01-24");
    assert.equal(sun.open, false);
    assert.equal(sun.slots.length, 0);
  });

  test("respects minimum notice today and refuses past dates", () => {
    // clock is Monday 09:00, 60 min notice -> first slot 10:00
    const today = env.calendar.availability(oak, checkup, "2027-01-18");
    assert.equal(today.slots[0], "10:00");
    const past = env.calendar.availability(oak, checkup, "2027-01-15");
    assert.equal(past.open, false);
  });

  test("special closures and the booking horizon are enforced", () => {
    const march = testEnv({}, new Date("2027-03-22T09:00:00Z"));
    assert.match(march.calendar.availability(oak, checkup, "2027-03-26").reason ?? "", /Good Friday/);
    march.cleanup();
    assert.match(env.calendar.availability(oak, checkup, "2027-06-01").reason ?? "", /45 days/);
  });

  test("books a free slot", () => {
    const r = book("2027-01-19", "10:00");
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.booking.serviceName, "Check-up");
      assert.equal(r.booking.status, "confirmed");
    }
    assert.ok(!env.calendar.availability(oak, checkup, "2027-01-19").slots.includes("10:00"));
  });

  test("never double books the same slot and suggests nearby times", () => {
    const r = book("2027-01-19", "10:00", "checkup", "Second Caller");
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.match(r.error, /not available/);
      assert.ok(r.alternatives && r.alternatives.length > 0);
      assert.ok(r.alternatives!.every((a) => !a.endsWith("10:00")));
    }
    assert.equal(env.stores.bookings.all().filter((b) => b.date === "2027-01-19" && b.time === "10:00").length, 1);
  });

  test("a 60 minute filling blocks the overlapping 30 minute slot after it", () => {
    assert.equal(book("2027-01-20", "14:00", "filling").ok, true);
    const slots = env.calendar.availability(oak, checkup, "2027-01-20").slots;
    assert.ok(!slots.includes("14:00"));
    assert.ok(!slots.includes("14:30"));
    assert.ok(slots.includes("15:00"));
    // and a filling can't start at 13:30 (would overlap 14:00)
    assert.ok(!env.calendar.availability(oak, filling, "2027-01-20").slots.includes("13:30"));
  });

  test("a service can't run past closing time", () => {
    const sat = env.calendar.availability(oak, filling, "2027-01-23");
    assert.equal(sat.slots.at(-1), "12:00");
  });

  test("cancelling frees the slot again", () => {
    const r = book("2027-01-21", "09:00");
    assert.ok(r.ok);
    if (r.ok) env.calendar.cancel(r.booking.id);
    assert.ok(env.calendar.availability(oak, checkup, "2027-01-21").slots.includes("09:00"));
  });

  test("rejects closed days, unknown or non-bookable services and missing details", () => {
    assert.equal(book("2027-01-24", "10:00").ok, false); // Sunday
    assert.equal(book("2027-01-19", "10:00", "invisalign").ok, false);
    const implants = book("2027-01-19", "11:00", "implants");
    assert.equal(implants.ok, false);
    assert.equal(book("2027-01-19", "11:00", "checkup", "").ok, false);
    assert.equal(book("2027-01-19", "11:15").ok, false); // not on the slot grid
    assert.equal(book("19/01/2027", "11:00").ok, false);
  });

  test("capacity > 1 allows parallel bookings up to the limit (salon has 3 stylists)", () => {
    const salon = env.profile("lagos-salon");
    const b = () =>
      env.calendar.book(salon, { serviceId: "cornrows", date: "2027-01-19", time: "10:00", customerName: "Cynthia Obi", customerPhone: "+2348000000000" });
    assert.ok(b().ok);
    assert.ok(b().ok);
    assert.ok(b().ok);
    assert.equal(b().ok, false);
  });

  test("next available skips closed days", () => {
    const next = env.calendar.nextAvailable(oak, checkup, "2027-01-24", 1);
    assert.equal(next[0].date, "2027-01-25"); // Sunday -> Monday
  });
});
