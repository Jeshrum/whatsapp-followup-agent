import { test } from "node:test";
import assert from "node:assert/strict";
import { localTime, localHour, localDate, intoWindow, planReminders, isValidRemindDate, addDays } from "../src/schedule.js";

const tz = "Africa/Lagos"; // UTC+1, no DST
const win = { tz, startHour: 8, endHour: 20 };

test("localTime converts a Lagos wall clock to UTC", () => {
  assert.equal(new Date(localTime("2026-03-10", 10, tz)).toISOString(), "2026-03-10T09:00:00.000Z");
});

test("localTime handles a DST zone on both sides of the change", () => {
  const ny = "America/New_York";
  assert.equal(new Date(localTime("2026-01-15", 10, ny)).toISOString(), "2026-01-15T15:00:00.000Z");
  assert.equal(new Date(localTime("2026-07-15", 10, ny)).toISOString(), "2026-07-15T14:00:00.000Z");
});

test("intoWindow keeps times inside the window and moves the others", () => {
  const noon = localTime("2026-03-10", 12, tz);
  assert.equal(intoWindow(noon, win), noon);
  const early = localTime("2026-03-10", 6, tz);
  assert.equal(intoWindow(early, win), localTime("2026-03-10", 8, tz));
  const late = localTime("2026-03-10", 21, tz);
  assert.equal(intoWindow(late, win), localTime("2026-03-11", 8, tz));
});

test("planReminders: before, due and after at 10:00 local", () => {
  const now = localTime("2026-03-01", 9, tz);
  const plan = planReminders({ dueDate: "2026-03-10" }, { now, ...win });
  assert.deepEqual(plan.map((r) => r.kind), ["before", "due", "after"]);
  assert.deepEqual(plan.map((r) => localDate(r.sendAt, tz)), ["2026-03-08", "2026-03-10", "2026-03-11"]);
  assert.ok(plan.every((r) => localHour(r.sendAt, tz) === 10));
});

test("planReminders: a slot missed earlier today is sent now, not dropped", () => {
  const now = localTime("2026-03-10", 15, tz);
  const plan = planReminders({ dueDate: "2026-03-10" }, { now, ...win });
  assert.equal(plan[0].kind, "due");
  assert.equal(plan[0].sendAt, now);
});

test("planReminders: after quiet hours, today's slot moves to tomorrow 08:00", () => {
  const now = localTime("2026-03-10", 22, tz);
  const plan = planReminders({ dueDate: "2026-03-10" }, { now, ...win });
  assert.equal(plan[0].sendAt, localTime("2026-03-11", 8, tz));
});

test("planReminders adds the customer's chosen day", () => {
  const now = localTime("2026-03-01", 9, tz);
  const plan = planReminders({ dueDate: "2026-03-10", remindOn: "2026-03-20" }, { now, ...win });
  assert.equal(plan.at(-1).kind, "remind");
  assert.equal(localDate(plan.at(-1).sendAt, tz), "2026-03-20");
});

test("isValidRemindDate rejects bad, past and far dates", () => {
  const now = localTime("2026-03-10", 12, tz);
  const ok = (d) => isValidRemindDate(d, { now, tz });
  assert.equal(ok("2026-03-10"), true);
  assert.equal(ok(addDays("2026-03-10", 30)), true);
  assert.equal(ok(addDays("2026-03-10", 31)), false);
  assert.equal(ok("2026-03-09"), false);
  assert.equal(ok("2026-02-30"), false);
  assert.equal(ok("next friday"), false);
});
