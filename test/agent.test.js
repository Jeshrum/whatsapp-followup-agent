// Agent tests run against a scripted fake Claude client: no network, no API key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { reply, runTool, toApiMessages } from "../src/agent.js";
import { localTime } from "../src/schedule.js";

const tz = "Africa/Lagos";
const now = localTime("2026-03-05", 12, tz);

function setup() {
  const store = openDb();
  const customerId = store.addCustomer({ name: "Ada Obi", phone: "2348000000001" });
  const paymentId = store.addPayment({ customerId, label: "Plot 4, instalment 2 of 6", amountDue: 25_000_000, dueDate: "2026-03-10" });
  return { store, customer: store.customer(customerId), paymentId };
}

/** Fake client that returns the scripted responses in order and records each request. */
function fakeClient(responses) {
  const requests = [];
  return {
    requests,
    beta: { messages: { create: async (req) => { requests.push(structuredClone(req)); return responses.shift(); } } },
  };
}

const ctxFor = (s, client) => ({ ...s, now, tz, business: "Acme Homes", currency: "NGN", model: "claude-opus-5-5", client });

test("toApiMessages merges runs and moves our opening reminder out of messages", () => {
  const { messages, opening } = toApiMessages([
    { direction: "out", body: "Reminder: payment due" },
    { direction: "in", body: "ok" },
    { direction: "in", body: "next week" },
    { direction: "out", body: "Which day?" },
  ]);
  assert.deepEqual(opening, ["Reminder: payment due"]);
  assert.deepEqual(messages, [
    { role: "user", content: "ok\nnext week" },
    { role: "assistant", content: "Which day?" },
  ]);
});

test("customer picks a day: agent checks the balance, saves the date, confirms", async () => {
  const s = setup();
  s.store.addMessage({ customerId: s.customer.id, direction: "in", body: "I will pay on the 15th", at: now });
  const client = fakeClient([
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "get_balance", input: {} }] },
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t2", name: "set_reminder_date", input: { payment_id: s.paymentId, date: "2026-03-15" } }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "Thank you, Ada. I will remind you on 15 March." }] },
  ]);
  const out = await reply(ctxFor(s, client));
  assert.equal(out.text, "Thank you, Ada. I will remind you on 15 March.");
  assert.equal(s.store.openPayments(s.customer.id)[0].remind_on, "2026-03-15");
  assert.deepEqual(out.events, [{ type: "remind_set", paymentId: s.paymentId, date: "2026-03-15" }]);
  // The balance went back to the model as a tool result.
  const balance = client.requests[1].messages.at(-1).content[0];
  assert.equal(balance.tool_use_id, "t1");
  assert.match(balance.content, /250,000/);
});

test("a bad date from the model is refused and nothing is saved", () => {
  const s = setup();
  const ctx = { ...ctxFor(s), events: [] };
  const res = runTool("set_reminder_date", { payment_id: s.paymentId, date: "2027-01-01" }, ctx);
  assert.ok(res.error);
  assert.equal(s.store.openPayments(s.customer.id)[0].remind_on, null);
});

test("the model cannot touch another customer's payment", () => {
  const s = setup();
  const otherId = s.store.addCustomer({ name: "Bola", phone: "2348000000002" });
  const otherPayment = s.store.addPayment({ customerId: otherId, label: "x", amountDue: 100, dueDate: "2026-03-10" });
  const res = runTool("set_reminder_date", { payment_id: otherPayment, date: "2026-03-12" }, { ...ctxFor(s), events: [] });
  assert.ok(res.error);
});

test("a refusal hands the chat to a person and sends a safe line", async () => {
  const s = setup();
  s.store.addMessage({ customerId: s.customer.id, direction: "in", body: "hello", at: now });
  const out = await reply(ctxFor(s, fakeClient([{ stop_reason: "refusal", content: [] }])));
  assert.match(out.text, /team will reply/);
  assert.equal(s.store.customer(s.customer.id).human_handoff, 1);
});

test("a model that keeps calling tools is stopped after 5 turns", async () => {
  const s = setup();
  s.store.addMessage({ customerId: s.customer.id, direction: "in", body: "balance?", at: now });
  const loop = Array.from({ length: 10 }, (_, i) => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id: `t${i}`, name: "get_balance", input: {} }] }));
  const client = fakeClient(loop);
  const out = await reply(ctxFor(s, client));
  assert.equal(client.requests.length, 5);
  assert.equal(s.store.customer(s.customer.id).human_handoff, 1);
  assert.match(out.text, /team will reply/);
});
