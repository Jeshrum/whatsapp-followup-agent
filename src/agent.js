// The reply agent: Claude answers a customer's WhatsApp message, with three tools it may call.
// The loop is written by hand (not the SDK tool runner) so every tool call is checked by our code
// before it changes anything, and the number of turns is capped.
import Anthropic from "@anthropic-ai/sdk";
import { isValidRemindDate, localDate } from "./schedule.js";

const MAX_TURNS = 5;

export const TOOLS = [
  {
    name: "get_balance",
    description: "Get the customer's unpaid instalments: label, amount due, amount paid, due date. Call this before talking about any amount or date.",
    strict: true,
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "set_reminder_date",
    description: "Save the day the customer wants to be reminded about one instalment. Use only after the customer names a day. The date must be YYYY-MM-DD, today or within 30 days.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        payment_id: { type: "integer", description: "id from get_balance" },
        date: { type: "string", description: "YYYY-MM-DD" },
      },
      required: ["payment_id", "date"],
      additionalProperties: false,
    },
  },
  {
    name: "hand_to_human",
    description: "Pass the chat to a staff member. Use when the customer is upset, disputes an amount, asks for a person, or asks something you cannot answer from get_balance.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { reason: { type: "string" } },
      required: ["reason"],
      additionalProperties: false,
    },
  },
];

export function systemPrompt({ business, today }) {
  return `You reply to customers of ${business} on WhatsApp about their instalment payments. Today is ${today}.

Write like a polite member of the ${business} accounts team: short, warm, plain English, at most 3 short sentences. No markdown.
Only state amounts and dates you got from get_balance in this conversation. Never guess a figure.
If the customer says they will pay later, ask which day, then save it with set_reminder_date and confirm the day back to them.
If the customer says they have paid, thank them and say the team will confirm the receipt. Do not mark anything as paid.
You cannot take payments or share bank details. For those, or anything outside the customer's own balance, use hand_to_human and tell the customer a team member will reply soon.`;
}

/** Turn stored messages into API messages: user/assistant alternating, starting with the user. */
export function toApiMessages(history) {
  const msgs = [];
  for (const m of history) {
    const role = m.direction === "in" ? "user" : "assistant";
    const last = msgs.at(-1);
    if (last?.role === role) last.content += "\n" + m.body;
    else msgs.push({ role, content: m.body });
  }
  // Our own reminders often open the chat. They go into the system prompt instead of messages.
  const opening = [];
  while (msgs[0]?.role === "assistant") opening.push(msgs.shift().content);
  return { messages: msgs, opening };
}

const money = (minor, currency) =>
  new Intl.NumberFormat("en", { style: "currency", currency, maximumFractionDigits: 0 }).format(minor / 100);

/** Runs one tool call. Inputs come from the model, so every value is checked here. */
export function runTool(name, input, ctx) {
  const { store, customer, now, tz, currency } = ctx;
  if (name === "get_balance") {
    const open = store.openPayments(customer.id);
    if (!open.length) return "No unpaid instalments.";
    return JSON.stringify(open.map((p) => ({
      payment_id: p.id,
      label: p.label,
      amount_due: money(p.amount_due, currency),
      amount_paid: money(p.amount_paid, currency),
      still_to_pay: money(p.amount_due - p.amount_paid, currency),
      due_date: p.due_date,
      remind_on: p.remind_on,
    })));
  }
  if (name === "set_reminder_date") {
    const own = store.openPayments(customer.id).find((p) => p.id === input.payment_id);
    if (!own) return { error: "That payment_id is not one of this customer's unpaid instalments." };
    if (!isValidRemindDate(input.date, { now, tz })) return { error: "Date must be YYYY-MM-DD, from today up to 30 days ahead." };
    store.setRemindOn(own.id, input.date);
    ctx.events.push({ type: "remind_set", paymentId: own.id, date: input.date });
    return `Saved: reminder on ${input.date}.`;
  }
  if (name === "hand_to_human") {
    store.setHandoff(customer.id, true);
    ctx.events.push({ type: "handoff", reason: String(input.reason).slice(0, 300) });
    return "A staff member has been told.";
  }
  return { error: `Unknown tool ${name}` };
}

/**
 * Write the reply to the customer's latest message.
 * @returns {{text: string, events: object[]}} text to send ("" if nothing should be sent)
 */
export async function reply(ctx) {
  const { store, customer, now, tz, business, model, client = new Anthropic() } = ctx;
  ctx.events = [];
  const { messages, opening } = toApiMessages(store.history(customer.id));
  let system = systemPrompt({ business, today: localDate(now, tz) });
  if (opening.length) system += `\n\nThe chat started with this message from us:\n${opening.join("\n")}`;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const res = await client.beta.messages.create({
      model,
      max_tokens: 2000,
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system,
      tools: TOOLS,
      messages,
    });

    if (res.stop_reason === "refusal") {
      runTool("hand_to_human", { reason: "model declined to answer" }, ctx);
      return { text: "Thanks for your message. A member of our team will reply to you shortly.", events: ctx.events };
    }

    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    const calls = res.content.filter((b) => b.type === "tool_use");
    if (res.stop_reason !== "tool_use" || !calls.length) return { text, events: ctx.events };

    messages.push({ role: "assistant", content: res.content });
    messages.push({
      role: "user",
      content: calls.map((c) => {
        const out = runTool(c.name, c.input, ctx);
        const isError = typeof out === "object";
        return { type: "tool_result", tool_use_id: c.id, content: isError ? out.error : out, ...(isError && { is_error: true }) };
      }),
    });
  }
  // Too many turns: never leave the customer without an answer.
  runTool("hand_to_human", { reason: "agent hit the turn limit" }, ctx);
  return { text: "Thanks for your message. A member of our team will reply to you shortly.", events: ctx.events };
}
