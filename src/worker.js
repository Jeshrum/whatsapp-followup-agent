// The scheduler tick: send reminders that are due, and raise an alert for messages nobody answered.
import { planReminders, localDate } from "./schedule.js";

// Template names must match templates approved in your WhatsApp Business Manager.
export const TEMPLATES = { before: "payment_due_soon", due: "payment_due_today", after: "payment_overdue", remind: "payment_reminder" };

/**
 * @param {{store, send, now: number, tz: string, startHour?: number, endHour?: number, currency: string, alert: (msg: string) => Promise<void>, watchdogMinutes?: number}} ctx
 * @returns {Promise<{sent: number, alerts: number}>}
 */
export async function tick(ctx) {
  const { store, send, now, tz, alert, watchdogMinutes = 10 } = ctx;
  let sent = 0;
  const today = localDate(now, tz);

  for (const p of store.allOpenPayments()) {
    if (p.human_handoff) continue; // a person owns this chat now
    if (store.sentToday(p.id, today)) continue; // at most one nudge per instalment per day
    const due = planReminders({ dueDate: p.due_date, remindOn: p.remind_on }, ctx)
      .find((r) => r.sendAt <= now && localDate(r.sendAt, tz) === today);
    if (!due) continue;
    // Claim the slot first: if two ticks overlap, only one of them sends.
    if (!store.markReminder(p.id, due.kind, today, now)) continue;
    const left = ((p.amount_due - p.amount_paid) / 100).toLocaleString("en");
    try {
      await send.template(p.phone, TEMPLATES[due.kind], [p.name.split(" ")[0], `${ctx.currency} ${left}`, p.due_date]);
      store.addMessage({ customerId: p.customer_id, direction: "out", body: `[${due.kind} reminder] ${p.label}: ${ctx.currency} ${left} due ${p.due_date}`, at: now });
      sent++;
    } catch (e) {
      await alert(`Reminder to ${p.name} failed: ${e.message}`);
    }
  }

  // Watchdog: an inbound message with no reply after N minutes means something broke.
  const stuck = store.unanswered(now - watchdogMinutes * 60_000);
  for (const m of stuck) {
    store.markAlerted(m.id);
    await alert(`No reply to ${m.name} (${m.phone}) for ${watchdogMinutes}+ min: "${m.body.slice(0, 80)}"`);
  }
  return { sent, alerts: stuck.length };
}
