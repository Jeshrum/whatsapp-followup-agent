# whatsapp-followup-agent

An AI agent that chases instalment payments over WhatsApp, politely, on time, and without a person in the loop for the routine cases.

- **Reminders on a schedule:** 2 days before the due date, on the day, and 1 day after if still unpaid. They are only sent in business hours, and never twice in one day.
- **AI replies with tools:** when a customer answers, Claude reads their real balance, can save the day they promise to pay, and hands the chat to a person when it should.
- **A watchdog:** if a customer message gets no reply within 10 minutes, staff are alerted.

I run the same pattern in production for a real-estate company in Nigeria. It went live in November 2026 for 290+ customers after monthly collections had dropped 44% when manual follow-up stopped. This repository is a clean rewrite of the idea, with no client code or data.

## How it works

```mermaid
flowchart LR
  subgraph Scheduler [every minute]
    T[tick] -->|due today, in hours| R[template reminder]
  end
  C((Customer)) -- WhatsApp --> W[/webhook/]
  W -->|signature OK, not a retry| A[Claude agent]
  A -- get_balance --> DB[(SQLite)]
  A -- set_reminder_date --> DB
  A -- hand_to_human --> S[Staff alert]
  A -->|reply| C
  R --> C
  T -->|no reply after 10 min| S
```

| File | What it does |
|---|---|
| `src/schedule.js` | Pure date logic: reminder plan per instalment, time zones, quiet hours |
| `src/agent.js` | Claude reply loop with 3 tools, written by hand so every tool call is checked |
| `src/worker.js` | The tick: sends due reminders, runs the watchdog |
| `src/whatsapp.js` | WhatsApp Cloud API: send text and templates, verify and parse webhooks |
| `src/db.js` | SQLite on Node's built-in driver, no ORM |
| `src/server.js` | HTTP webhook and the one-minute timer |

## Decisions that matter for money and trust

- **The model never sees a number it did not look up.** Amounts come only from `get_balance`, and the prompt tells it to never guess a figure.
- **Every tool input is checked by code.** A reminder date must be a real date, from today up to 30 days ahead, on one of *this* customer's unpaid instalments. A bad value goes back to the model as an error, and nothing is saved.
- **The model cannot mark a payment as paid.** When a customer says "I have paid", it thanks them and staff confirm the receipt.
- **Sends are idempotent.** A reminder claims its slot in the database before it is sent, so two overlapping ticks cannot double-message a customer. Webhook retries are dropped by WhatsApp message id.
- **It always answers.** A refusal, or a model stuck calling tools for 5 turns, hands the chat to a person and sends the customer a safe holding line.
- **Webhooks are verified** with Meta's `X-Hub-Signature-256` HMAC, compared in constant time.
- **Handed-off chats stay with people:** no more reminders or AI replies until staff clear the flag.

## Run it

Needs Node 22.5 or newer.

```bash
npm install
cp .env.example .env   # fill in your WhatsApp Cloud API app and business settings
npm test               # 21 tests, no network or API key needed
npm start
```

For Claude, set `ANTHROPIC_API_KEY` in `.env`, or on your own machine run `ant auth login` instead. Point your Meta app's webhook at `https://<your-host>/webhook` with the same `WA_VERIFY_TOKEN`.

Reminders use WhatsApp message templates, because a business can only start a conversation with an approved template. Create four templates in WhatsApp Manager named `payment_due_soon`, `payment_due_today`, `payment_overdue` and `payment_reminder`, each taking three body values: first name, amount left, due date.

## Tests

The agent tests use a scripted fake Claude client, so the tool loop, input checks, refusal handling and turn limit are tested without the network. The scheduler is tested across time zones, including a zone with daylight saving.

```
✔ customer picks a day: agent checks the balance, saves the date, confirms
✔ the model cannot touch another customer's payment
✔ a model that keeps calling tools is stopped after 5 turns
✔ sends the due-day reminder once, even if the tick runs again
✔ watchdog alerts once for a message nobody answered
...
```

## Not included

Receipt checking, bank-alert matching and the staff dashboard from the production system are left out to keep this repo small.

## License

MIT
