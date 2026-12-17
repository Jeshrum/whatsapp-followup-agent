import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { openDb } from "../src/db.js";
import { tick } from "../src/worker.js";
import { verifySignature, parseInbound } from "../src/whatsapp.js";
import { localTime } from "../src/schedule.js";

const tz = "Africa/Lagos";

function setup() {
  const store = openDb();
  const customerId = store.addCustomer({ name: "Ada Obi", phone: "2348000000001" });
  const paymentId = store.addPayment({ customerId, label: "Plot 4, instalment 2 of 6", amountDue: 25_000_000, dueDate: "2026-03-10" });
  const sent = [];
  const alerts = [];
  const send = { template: async (to, name, params) => { sent.push({ to, name, params }); } };
  const alert = async (m) => { alerts.push(m); };
  return { store, customerId, paymentId, sent, alerts, send, alert };
}
const run = (s, now) => tick({ ...s, now, tz, startHour: 8, endHour: 20, currency: "NGN" });

test("sends the due-day reminder once, even if the tick runs again", async () => {
  const s = setup();
  const now = localTime("2026-03-10", 10, tz) + 60_000;
  await run(s, now);
  await run(s, now + 60_000);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].name, "payment_due_today");
  assert.deepEqual(s.sent[0].params, ["Ada", "NGN 250,000", "2026-03-10"]);
});

test("nothing is sent before 10:00 or during quiet hours", async () => {
  const s = setup();
  await run(s, localTime("2026-03-10", 7, tz));
  await run(s, localTime("2026-03-10", 9, tz));
  assert.equal(s.sent.length, 0);
});

test("paid instalments and handed-off chats get no reminders", async () => {
  const s = setup();
  s.store.recordPayment(s.paymentId, 25_000_000);
  await run(s, localTime("2026-03-10", 11, tz));
  assert.equal(s.sent.length, 0);

  const t = setup();
  t.store.setHandoff(t.customerId, true);
  await run(t, localTime("2026-03-10", 11, tz));
  assert.equal(t.sent.length, 0);
});

test("watchdog alerts once for a message nobody answered", async () => {
  const s = setup();
  const at = localTime("2026-03-09", 12, tz);
  s.store.addMessage({ customerId: s.customerId, direction: "in", body: "Are you there?", waId: "w1", at });
  await run(s, at + 5 * 60_000);
  assert.equal(s.alerts.length, 0);
  await run(s, at + 11 * 60_000);
  await run(s, at + 12 * 60_000);
  assert.equal(s.alerts.length, 1);
  assert.match(s.alerts[0], /Are you there/);
});

test("webhook retries are stored once", () => {
  const s = setup();
  const m = { customerId: s.customerId, direction: "in", body: "hi", waId: "wamid.1", at: 1 };
  assert.ok(s.store.addMessage(m));
  assert.equal(s.store.addMessage(m), null);
});

test("signature check accepts Meta's HMAC and rejects anything else", () => {
  const body = Buffer.from('{"a":1}');
  const sig = "sha256=" + createHmac("sha256", "secret").update(body).digest("hex");
  assert.equal(verifySignature(body, sig, "secret"), true);
  assert.equal(verifySignature(body, sig, "other"), false);
  assert.equal(verifySignature(body, undefined, "secret"), false);
  assert.equal(verifySignature(body, "sha256=abc", "secret"), false);
});

test("parseInbound keeps text messages and skips statuses", () => {
  const payload = { entry: [{ changes: [{ value: {
    messages: [{ id: "w1", from: "234800", timestamp: "1700000000", type: "text", text: { body: "hello" } }, { id: "w2", from: "234800", timestamp: "1", type: "image" }],
    statuses: [{ id: "w0", status: "read" }],
  } }] }] };
  assert.deepEqual(parseInbound(payload), [{ waId: "w1", from: "234800", text: "hello", at: 1_700_000_000_000 }]);
});
