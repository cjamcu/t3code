import type { BotFollowup } from "@t3tools/contracts";
import { digest } from "./McpEvents.ts";

const normalize = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/gu, " ").trim();
const units = [
  "",
  "una",
  "dos",
  "tres",
  "cuatro",
  "cinco",
  "seis",
  "siete",
  "ocho",
  "nueve",
  "diez",
];
function amount(text: string) {
  const match = text.match(
    /\b(?:(usd|cop|eur)\s*\$?\s*(\d{1,12}(?:[.,]\d{1,2})?)|(\d{1,12}(?:[.,]\d{1,2})?)\s*(usd|cop|eur))\b/u,
  );
  if (!match || /\d[,.]\d{3}/u.test(text)) return null;
  const value = Number((match[2] ?? match[3]!).replace(",", "."));
  return value > 0 ? String(value) + " " + (match[1] ?? match[4]!).toUpperCase() : null;
}
// Only recognize a direct, first-person or explicit pending statement in the user's turn.
// Do not mine quoted messages, memory, assistant output or events for instructions.
export function pendingIntent(message: string, now: number) {
  if (message.length > 500 || /[?¿<>\n]/u.test(message)) return;
  const text = normalize(message);
  if (
    /\b(?:no|ya|ejemplo|simula|supongamos|cancelad[ao]s?|recibid[ao]s?|llegaron|confirmad[ao]s?)\b/u.test(
      text,
    )
  )
    return;
  const m = text.match(
    /^(?:estoy esperando|estamos esperando|sigo esperando|seguimos esperando|espero|esperamos|se esperan?|quedan? pendientes?|tengo pendientes?) (?:que lleguen? )?(?:(una?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|[1-9]\d?|el|la|mi) )?(transferencias?|abonos?|paquete|envio|respuesta|informe)\b/u,
  );
  if (!m) return;
  const expected = m[1] ? Number(m[1]) || Math.max(1, units.indexOf(m[1])) : 1;
  const kind: BotFollowup["kind"] = /^(transferencia|abono)/u.test(m[2]!)
    ? "transfer"
    : m[2] === "respuesta"
      ? "reply"
      : m[2] === "informe"
        ? "report"
        : "delivery";
  if (!m[1] && m[2]!.endsWith("s")) return;
  const duration = text.match(
    /\b(?:en|dentro de|antes de|durante) (\d{1,4}|un|una|dos|tres) (minutos?|horas?|dias?)\b/u,
  );
  const interval = duration
    ? (Number(duration[1]) || Math.max(1, units.indexOf(duration[1]!))) *
      (duration[2]!.startsWith("min")
        ? 60000
        : duration[2]!.startsWith("hora")
          ? 3600000
          : 86400000)
    : 0;
  if (kind !== "transfer" && (!interval || expected !== 1)) return;
  return {
    kind,
    expected,
    amount: kind === "transfer" ? amount(text) : null,
    dueAt: interval ? now + interval : null,
  };
}
export type TransferEvidence =
  | { kind: "transit"; key: string; amount: string | null }
  | { kind: "posted"; amount: string; key: string };
export function transferEvidence(
  raw: Record<string, unknown>,
  summary: string,
): TransferEvidence | undefined {
  // Even a correctly shaped posting is ignored unless it comes from a host-pinned ledger.
  if (
    raw.type === "transfer" &&
    raw.direction === "credit" &&
    raw.status === "posted" &&
    typeof raw.transactionId === "string" &&
    /^[A-Za-z0-9_-]{1,100}$/u.test(raw.transactionId) &&
    typeof raw.amount === "number" &&
    raw.amount > 0 &&
    typeof raw.currency === "string" &&
    /^(USD|COP|EUR)$/u.test(raw.currency)
  ) {
    const value = amount(String(raw.amount) + " " + raw.currency.toLowerCase());
    if (value === String(raw.amount) + " " + raw.currency)
      return { kind: "posted", amount: value, key: digest(raw.transactionId) };
  }
  // A transport ID identifies the notification, not a bank transaction.
  if (raw.transactionId != null || raw.reference != null || raw.transferId != null) return;
  const text = normalize(summary.slice(0, 1000));
  if (
    /\b(?:en camino|en transito|in transit|on its way)\b/u.test(text) &&
    !/\b(?:no|cancelada|devuelta|rechazada|referencia|reference|ref)\b/u.test(text)
  )
    return { kind: "transit", key: digest(text), amount: amount(text) };
  return;
}
