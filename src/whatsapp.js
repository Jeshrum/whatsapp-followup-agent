// WhatsApp Cloud API: send messages, verify and parse webhooks.
import { createHmac, timingSafeEqual } from "node:crypto";

const GRAPH = "https://graph.facebook.com/v21.0";

/** Meta signs every webhook body with the app secret (X-Hub-Signature-256: sha256=<hex>). */
export function verifySignature(rawBody, header, appSecret) {
  if (!header || !appSecret || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(createHmac("sha256", appSecret).update(rawBody).digest("hex"));
  const given = Buffer.from(header.slice(7));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Pull inbound text messages out of a webhook payload. Status updates and media are skipped. */
export function parseInbound(payload) {
  const out = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value ?? {};
      for (const m of value.messages ?? []) {
        if (m.type !== "text") continue;
        out.push({ waId: m.id, from: m.from, text: m.text?.body ?? "", at: Number(m.timestamp) * 1000 });
      }
    }
  }
  return out;
}

export function makeSender({ token, phoneNumberId, fetchImpl = fetch }) {
  async function post(body) {
    const res = await fetchImpl(`${GRAPH}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
    });
    if (!res.ok) throw new Error(`WhatsApp send failed: ${res.status} ${await res.text()}`);
    return res.json();
  }
  return {
    /** Free-form text. Only allowed inside the 24-hour window after the customer's last message. */
    text: (to, body) => post({ to, type: "text", text: { body } }),
    /** Pre-approved template. Needed to start a conversation (reminders). */
    template: (to, name, params = [], lang = "en") => post({
      to,
      type: "template",
      template: {
        name,
        language: { code: lang },
        components: params.length ? [{ type: "body", parameters: params.map((t) => ({ type: "text", text: String(t) })) }] : [],
      },
    }),
  };
}
