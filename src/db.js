// SQLite storage using Node's built-in driver (node:sqlite, Node 22.5+). No ORM, no server.
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,          -- E.164 digits, no "+"
  human_handoff INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  label TEXT NOT NULL,                 -- e.g. "Plot 12, instalment 3 of 6"
  amount_due INTEGER NOT NULL,         -- minor units (kobo, cents)
  amount_paid INTEGER NOT NULL DEFAULT 0,
  due_date TEXT NOT NULL,              -- YYYY-MM-DD, business time zone
  remind_on TEXT                       -- customer-chosen reminder date
);
CREATE TABLE IF NOT EXISTS reminders_sent (
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  kind TEXT NOT NULL,
  for_date TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (payment_id, kind, for_date)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  body TEXT NOT NULL,
  wa_id TEXT UNIQUE,                   -- WhatsApp message id, used to drop webhook retries
  at INTEGER NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0, -- inbound only: has a reply gone out?
  alerted INTEGER NOT NULL DEFAULT 0   -- inbound only: has the watchdog already raised it?
);
`;

export function openDb(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  return makeStore(db);
}

function makeStore(db) {
  const q = (sql) => db.prepare(sql);
  return {
    db,
    addCustomer: (c) => Number(q("INSERT INTO customers (name, phone) VALUES (?, ?)").run(c.name, c.phone).lastInsertRowid),
    customerByPhone: (phone) => q("SELECT * FROM customers WHERE phone = ?").get(phone),
    customer: (id) => q("SELECT * FROM customers WHERE id = ?").get(id),
    setHandoff: (id, on) => q("UPDATE customers SET human_handoff = ? WHERE id = ?").run(on ? 1 : 0, id),

    addPayment: (p) => Number(q(
      "INSERT INTO payments (customer_id, label, amount_due, amount_paid, due_date) VALUES (?, ?, ?, ?, ?)",
    ).run(p.customerId, p.label, p.amountDue, p.amountPaid ?? 0, p.dueDate).lastInsertRowid),
    openPayments: (customerId) => q(
      "SELECT * FROM payments WHERE customer_id = ? AND amount_paid < amount_due ORDER BY due_date",
    ).all(customerId),
    allOpenPayments: () => q(
      "SELECT p.*, c.name, c.phone, c.human_handoff FROM payments p JOIN customers c ON c.id = p.customer_id WHERE p.amount_paid < p.amount_due",
    ).all(),
    setRemindOn: (paymentId, date) => q("UPDATE payments SET remind_on = ? WHERE id = ?").run(date, paymentId),
    recordPayment: (paymentId, amount) => q("UPDATE payments SET amount_paid = amount_paid + ? WHERE id = ?").run(amount, paymentId),

    /** Returns false if this reminder was already sent (the primary key makes sends idempotent). */
    markReminder: (paymentId, kind, forDate, at) => {
      try {
        q("INSERT INTO reminders_sent (payment_id, kind, for_date, sent_at) VALUES (?, ?, ?, ?)").run(paymentId, kind, forDate, at);
        return true;
      } catch (e) {
        if (String(e.message).includes("UNIQUE")) return false;
        throw e;
      }
    },
    sentToday: (paymentId, date) => q("SELECT 1 FROM reminders_sent WHERE payment_id = ? AND for_date = ?").get(paymentId, date) != null,

    /** Returns the new id, or null if this WhatsApp message id was seen before. */
    addMessage: (m) => {
      const r = q("INSERT OR IGNORE INTO messages (customer_id, direction, body, wa_id, at) VALUES (?, ?, ?, ?, ?)")
        .run(m.customerId, m.direction, m.body, m.waId ?? null, m.at);
      return r.changes ? Number(r.lastInsertRowid) : null;
    },
    history: (customerId, limit = 20) => q(
      "SELECT direction, body FROM messages WHERE customer_id = ? ORDER BY at DESC, id DESC LIMIT ?",
    ).all(customerId, limit).reverse(),
    markAnswered: (customerId) => q("UPDATE messages SET answered = 1 WHERE customer_id = ? AND direction = 'in'").run(customerId),
    unanswered: (olderThan) => q(
      "SELECT m.*, c.name, c.phone FROM messages m JOIN customers c ON c.id = m.customer_id WHERE m.direction = 'in' AND m.answered = 0 AND m.alerted = 0 AND m.at < ?",
    ).all(olderThan),
    markAlerted: (id) => q("UPDATE messages SET alerted = 1 WHERE id = ?").run(id),
  };
}
