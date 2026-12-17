// Reminder planning: pure functions, no I/O, so they are easy to test.
//
// For each instalment the agent sends up to three nudges:
//   "before" - 2 days before the due date
//   "due"    - on the due date
//   "after"  - 1 day after, only if still unpaid
// A customer can also ask to be reminded on a day of their choice ("remind").
// Every message is moved into the business's sending window (quiet hours).

const DAY = 24 * 60 * 60 * 1000;

/** Offset of `tz` from UTC at instant `ms`, in milliseconds. */
export function tzOffset(ms, tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** UTC instant for a wall-clock time in `tz`. `date` is "YYYY-MM-DD". */
export function localTime(date, hour, tz, minute = 0) {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, hour, minute);
  let ms = guess - tzOffset(guess, tz);
  ms = guess - tzOffset(ms, tz); // second pass settles DST edges
  return ms;
}

/** Local hour (0-23) of instant `ms` in `tz`. */
export function localHour(ms, tz) {
  return new Date(ms + tzOffset(ms, tz)).getUTCHours();
}

/** "YYYY-MM-DD" of instant `ms` in `tz`. */
export function localDate(ms, tz) {
  return new Date(ms + tzOffset(ms, tz)).toISOString().slice(0, 10);
}

export function addDays(date, n) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * DAY).toISOString().slice(0, 10);
}

/**
 * Move `ms` into the sending window [startHour, endHour) in `tz`.
 * Before the window: same day at startHour. After it: next day at startHour.
 */
export function intoWindow(ms, { tz, startHour = 8, endHour = 20 }) {
  const h = localHour(ms, tz);
  if (h >= startHour && h < endHour) return ms;
  const day = localDate(ms, tz);
  return h < startHour ? localTime(day, startHour, tz) : localTime(addDays(day, 1), startHour, tz);
}

/**
 * Plan the reminders for one unpaid instalment.
 * @param {{dueDate: string, remindOn?: string|null}} payment
 * @param {{now: number, tz: string, startHour?: number, endHour?: number, sendHour?: number}} opts
 * @returns {{kind: "before"|"due"|"after"|"remind", sendAt: number}[]} future reminders, oldest first
 */
export function planReminders(payment, opts) {
  const { now, tz, sendHour = 10 } = opts;
  const plan = [
    { kind: "before", date: addDays(payment.dueDate, -2) },
    { kind: "due", date: payment.dueDate },
    { kind: "after", date: addDays(payment.dueDate, 1) },
  ];
  if (payment.remindOn) plan.push({ kind: "remind", date: payment.remindOn });

  const today = localDate(now, tz);
  return plan
    .filter((r) => r.date >= today)
    .map((r) => ({ kind: r.kind, sendAt: intoWindow(localTime(r.date, sendHour, tz), opts) }))
    // A slot already passed today is sent now (if the window is still open) instead of being lost.
    .map((r) => (r.sendAt < now ? { ...r, sendAt: intoWindow(now, opts) } : r))
    .sort((a, b) => a.sendAt - b.sendAt);
}

/** Is `date` a valid reminder date the customer may pick: today..+maxDays, "YYYY-MM-DD". */
export function isValidRemindDate(date, { now, tz, maxDays = 30 }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split("-").map(Number);
  const back = new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
  if (back !== date) return false; // e.g. 2026-02-30
  const today = localDate(now, tz);
  return date >= today && date <= addDays(today, maxDays);
}
