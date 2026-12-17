// HTTP entry point: the WhatsApp webhook plus a one-minute scheduler tick.
import { createServer } from "node:http";
import { openDb } from "./db.js";
import { verifySignature, parseInbound, makeSender } from "./whatsapp.js";
import { reply } from "./agent.js";
import { tick } from "./worker.js";

const env = process.env;
const config = {
  business: env.BUSINESS_NAME ?? "Acme Homes",
  tz: env.TIMEZONE ?? "Africa/Lagos",
  startHour: Number(env.QUIET_START_HOUR ?? 8),
  endHour: Number(env.QUIET_END_HOUR ?? 20),
  currency: env.CURRENCY ?? "NGN",
  model: env.MODEL ?? "claude-opus-5-5",
};
const store = openDb(env.DB_PATH ?? "./followup.db");
const send = makeSender({ token: env.WA_TOKEN, phoneNumberId: env.WA_PHONE_NUMBER_ID });
// Replace with Telegram, Slack or email. Staff must see these quickly.
const alert = async (msg) => console.error(`[ALERT] ${msg}`);

async function handleInbound(msg) {
  const customer = store.customerByPhone(msg.from);
  if (!customer) return alert(`Message from unknown number ${msg.from}`);
  const id = store.addMessage({ customerId: customer.id, direction: "in", body: msg.text, waId: msg.waId, at: msg.at });
  if (id === null) return; // webhook retry of a message we already handled
  if (customer.human_handoff) return; // staff are handling this chat; the watchdog will flag it if they don't

  const { text, events } = await reply({ store, customer, now: Date.now(), ...config });
  for (const e of events) if (e.type === "handoff") await alert(`${customer.name} needs a person: ${e.reason}`);
  if (!text) return;
  await send.text(customer.phone, text);
  store.addMessage({ customerId: customer.id, direction: "out", body: text, at: Date.now() });
  store.markAnswered(customer.id);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname !== "/webhook") return res.writeHead(404).end();

  // Meta calls this once when you register the webhook.
  if (req.method === "GET") {
    const ok = url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === env.WA_VERIFY_TOKEN;
    return ok ? res.writeHead(200).end(url.searchParams.get("hub.challenge")) : res.writeHead(403).end();
  }
  if (req.method !== "POST") return res.writeHead(405).end();

  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  if (!verifySignature(raw, req.headers["x-hub-signature-256"], env.WA_APP_SECRET)) return res.writeHead(401).end();

  res.writeHead(200).end(); // answer Meta fast; do the slow work after
  let payload;
  try { payload = JSON.parse(raw.toString("utf8")); } catch { return; }
  for (const msg of parseInbound(payload)) {
    handleInbound(msg).catch((e) => alert(`Reply to ${msg.from} failed: ${e.message}`));
  }
});

setInterval(() => {
  tick({ store, send, now: Date.now(), alert, ...config }).catch((e) => alert(`Tick failed: ${e.message}`));
}, 60_000);

server.listen(Number(env.PORT ?? 3000), () => console.log(`Listening on :${env.PORT ?? 3000}`));
