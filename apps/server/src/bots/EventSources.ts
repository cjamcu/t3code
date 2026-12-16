import { transferEvidence, type TransferEvidence } from "./FollowupEvidence.ts";
import * as Schema from "effect/Schema";
import { digest, FeedFailure, fields, McpEvents } from "./McpEvents.ts";
import type { WatchRow } from "./WatchStore.ts";

// Only the host can grant these calls. Upstream descriptions and incoming messages cannot.
export const Adapters = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      server: Schema.String,
      url: Schema.String,
      account: Schema.String,
      uri: Schema.String,
      changes: Schema.String,
      lease: Schema.optionalKey(
        Schema.Struct({
          kind: Schema.Literals(["watch", "webhook"]),
          open: Schema.String,
          close: Schema.String,
          destination: Schema.String,
          stream: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
);
export type Adapter = (typeof Adapters.Type)[number];
const families = [
  [
    "bank",
    "banking",
    "banco",
    "bancos",
    "banks",
    "nubank",
    "nu",
    "bancario",
    "bancaria",
    "bancarios",
    "bancarias",
    "bancolombia",
    "davivienda",
    "bbva",
    "nequi",
  ],
  [
    "gasto",
    "gastos",
    "compra",
    "compras",
    "purchase",
    "debito",
    "pago",
    "pagos",
    "payment",
    "transaction",
    "transferencia",
    "transferencias",
    "transferiste",
    "transacciones",
    "purchases",
    "abono",
    "abonos",
    "consignacion",
    "consignaciones",
    "rechazado",
    "rechazada",
    "retiros",
    "compraste",
    "retiro",
    "consumo",
    "movimiento",
    "movimientos",
    "transfer",
    "debitos",
    "cargo",
    "cobro",
    "facturacion",
    "transaccion",
    "tarjeta",
    "expense",
  ],
  [
    "envio",
    "envios",
    "paquete",
    "paquetes",
    "shipment",
    "shipping",
    "parcel",
    "tracking",
    "entrega",
    "entregado",
    "delivery",
  ],
  ["mail", "inbox", "gmail", "correo", "correos", "email", "messages"],
  ["incidente", "incidentes", "incident", "incidents", "outage", "caida", "caidas"],
  ["error", "errores", "failure", "failed", "fallo", "fallos"],
  ["factura", "facturas", "invoice", "invoices"],
  ["soporte", "support", "tickets", "ticket"],
];
const filler = new Set(
  "para sobre avisame falta aviso avisos alertas alert pendiente estate notify cuando revisa revisar monitor watch nuevos nuevo only from with about cada solo quiero enviar alerta llegan todos todo avisa cualquier recibir avises Finanzar"
    .toLowerCase()
    .split(" "),
);
function tokens(text: string) {
  const words = text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return new Set(
    words
      .filter(
        (word) =>
          (word.length >= 4 || word === "nu" || word === "pqr" || word === "aip") &&
          !filler.has(word),
      )
      .map((word) => families.find((f) => f.includes(word))?.[0] ?? word),
  );
}
function overlap(left: Set<string>, right: Set<string>) {
  return [...left].filter((word) => right.has(word)).length;
}
export type Incoming = {
  evidence?: TransferEvidence;
  preview: string;
  conversation?: string;
  id: string;
  reference: string;
  terms: Set<string>;
};
export function route(watches: readonly WatchRow[], event: Incoming) {
  let best = 0;
  let selected: WatchRow | undefined;
  for (const watch of watches) {
    const criteria = tokens(watch.instruction);
    // Gmail is the channel, not a match for every topic on that channel.
    if (criteria.size > 1) criteria.delete("mail");
    const hits = overlap(criteria, event.terms);
    if (!hits) continue;
    // A generic receipt alone does not establish that it came from a bank.
    if (criteria.has("bank") && !event.terms.has("bank")) continue;
    if (criteria.has("bank") && criteria.has("gasto") && !event.terms.has("gasto")) continue;
    const score = hits * 100 + Math.min(99, overlap(tokens(watch.goal), event.terms));
    if (score > best) {
      best = score;
      selected = watch;
    }
  }
  return selected;
}

// Keep mailbox classification local. The ranking consumes headers only, never
// the message body, the bot's memory or its conversation history.
const topics = [
  [
    "finanzas",
    "finances",
    "finance",
    "financiero",
    "contabilidad",
    "bank",
    "gasto",
    "factura",
    "extracto",
    "saldo",
    "ahorro",
    "tarjetas",
    "presupuesto",
    "nomina",
    "ingresos",
  ],
  [
    "soporte",
    "pqr",
    "pqrs",
    "reclamo",
    "reclamacion",
    "queja",
    "clientes",
    "customers",
    "suscripcion",
    "suscripciones",
    "reembolso",
  ],
  ["agenda", "calendario", "calendar", "reunion", "invitacion", "meeting"],
  ["envio", "logistica", "courier", "mensajeria"],
  ["airac", "notam", "aip", "aeronauticas", "aeronauticos", "aeronautica"],
  ["ventas", "sales", "leads", "prospectos", "cotizacion", "cotizaciones"],
];
const generic = new Set([
  "mail",
  "general",
  "assistant",
  "asistente",
  "proyecto",
  "equipo",
  "persona",
  "personal",
  "cuenta",
  "datos",
  "informacion",
  "trabajo",
  "usuario",
  "usuarios",
  "mensaje",
  "mensajes",
  "acceso",
  "estado",
  "cambio",
  "cambios",
  "tipo",
  "responsable",
  "servicio",
  "servicios",
  "control",
  "gestion",
  "otros",
  "otras",
  "nueva",
  "nuevas",
  "check",
]);
export type Specialist = Pick<WatchRow, "name" | "threadId" | "goal"> & {
  groupName: string | null;
};
export function explicitRoute(owner: WatchRow, rules: readonly WatchRow[], event: Incoming) {
  const explicit = rules.filter((w) => w.id !== owner.id && route([w], event));
  return explicit.length > 1 ? owner : explicit[0];
}
export function autoRoute(
  owner: WatchRow,
  rules: readonly WatchRow[],
  profiles: readonly Specialist[],
  event: Incoming,
): WatchRow {
  const explicit = explicitRoute(owner, rules, event);
  if (explicit) return explicit;
  const terms = new Set([...event.terms].filter((word) => !generic.has(word)));
  let best = 0;
  let winner: Specialist | undefined;
  for (const p of profiles) {
    const name = tokens(p.name);
    const group = tokens(p.groupName ?? "");
    // The opening paragraph describes the job. Later paragraphs often contain
    // examples, exclusions and instructions about other specialists.
    const goal = tokens(p.goal.split(/\n\s*\n/u, 1)[0]!.slice(0, 320));
    const hasTopic = (words: Set<string>) =>
      topics.some((family) => family.some((k) => terms.has(k)) && family.some((k) => words.has(k)));
    const details = overlap(goal, terms);
    const score =
      (overlap(name, terms) > 0 ? 100 : 0) +
      (overlap(group, terms) > 0 ? 80 : 0) +
      (hasTopic(name) ? 40 : hasTopic(goal) ? 15 : 0) +
      (details >= 2 ? Math.min(10, details) : 0);
    if (score > best) {
      best = score;
      winner = p;
    } else if (score === best) winner = undefined;
  }
  return winner ? forSpecialist(owner, winner) : owner;
}
export function forSpecialist(owner: WatchRow, winner: Specialist): WatchRow {
  return {
    ...owner,
    name: winner.name,
    goal: winner.goal,
    threadId: winner.threadId,
    routedBy: owner.name,
    instruction:
      "Review the event within your specialty. Alert the user only if relevant. Ask for clarification if the purpose is unclear. Do not make changes.",
  };
}

export function decodeEvent(raw: unknown, account: string | undefined): Incoming {
  const obj = fields(raw);
  if (obj.account !== undefined && obj.account !== account) throw FeedFailure.ofMessage("account");
  const id = obj.id ?? obj.messageId ?? obj.eventId;
  const text =
    typeof raw === "string"
      ? raw
      : [
          obj.subject,
          obj.title,
          obj.type,
          obj.category,
          obj.from,
          obj.to,
          obj.sender,
          obj.summary,
          obj.snippet,
          obj.status,
          obj.label,
        ]
          .filter((v) => typeof v === "string")
          .join(" ");
  if (!text) throw FeedFailure.ofMessage("format");
  const evidence = transferEvidence(obj, text);
  const stable = typeof id === "string" || typeof id === "number" ? String(id) : digest(text);
  return {
    ...(evidence ? { evidence } : {}),
    id: digest(stable),
    reference: /^[A-Za-z0-9_.:-]{1,100}$/.test(stable) ? stable : digest(stable),
    preview: text.slice(0, 1024),
    terms: tokens(text.slice(0, 4000)),
  };
}

function items(data: unknown): unknown[] {
  const obj = fields(data);
  const list = obj.events ?? obj.messages ?? obj.items ?? data;
  return Array.isArray(list) ? list : [list];
}
export type Resource = {
  key: string;
  label: string;
  uri: string;
  account?: string;
  synthetic?: boolean;
};
export class EventSource {
  readonly client: McpEvents;
  readonly adapter: Adapter | undefined;
  resources: Resource[] = [];
  subscribed = false;
  private expires = 0;
  private leaseKey = "";
  constructor(client: McpEvents, adapter?: Adapter) {
    this.client = client;
    this.adapter = adapter;
  }
  async discover() {
    await this.client.connect();
    if (this.client.capabilities.resources) {
      const resources = await this.client.list("resources");
      for (const item of resources) {
        if (typeof item.uri !== "string" || typeof item.name !== "string") continue;
        const account = fields(item._meta)["t3.codes/account"];
        if (this.adapter && (this.adapter.uri !== item.uri || account !== this.adapter.account))
          continue;
        this.resources.push({
          key: digest(item.uri),
          uri: item.uri,
          label: item.name.slice(0, 90),
          ...(typeof account === "string" ? { account } : {}),
        });
      }
    }
    if (this.adapter) {
      const a = this.adapter;
      if (!this.client.capabilities.tools) throw FeedFailure.ofMessage("adapter");
      const tools = await this.client.list("tools");
      const required = [
        a.changes,
        ...(a.lease ? [a.lease.open, a.lease.close] : []),
        ...(a.lease?.stream ? [a.lease.stream] : []),
      ];
      for (const name of required) {
        const tool = tools.find((t) => t.name === name);
        const meta = fields(fields(tool?._meta)["t3.codes/events"]);
        if (
          !tool ||
          meta.account !== a.account ||
          meta.authorized !== true ||
          fields(tool.inputSchema).type !== "object" ||
          ((name === a.changes || name === a.lease?.stream) &&
            fields(tool.annotations).readOnlyHint !== true) ||
          (name === a.lease?.open && (meta.ready !== true || !a.lease.destination))
        )
          throw FeedFailure.ofMessage("adapter");
      }
      if ((!a.lease || a.lease.stream) && this.resources.length === 0)
        this.resources = [
          { key: digest(a.uri), uri: a.uri, label: a.server, account: a.account, synthetic: true },
        ];
    }
    if (!this.resources.length) throw FeedFailure.ofMessage("no-resource");
  }

  select(watch: WatchRow) {
    if (watch.resource) return this.resources.find((r) => r.key === watch.resource);
    if (this.resources.length === 1) return this.resources[0];
    const terms = tokens(watch.instruction);
    const ranked = this.resources
      .map((resource) => ({ resource, score: overlap(tokens(resource.label), terms) }))
      .sort((a, b) => b.score - a.score);
    return ranked[0] && ranked[0].score > (ranked[1]?.score ?? 0) ? ranked[0].resource : undefined;
  }

  private async tool(name: string, args: Record<string, unknown>) {
    const result = await this.client.call("tools/call", {
      name,
      arguments: { ...args, account: this.adapter?.account },
    });
    const data = fields(result.structuredContent);
    if (result.isError || data.account !== this.adapter?.account)
      throw FeedFailure.ofMessage("adapter");
    return data;
  }

  async start(resource: Resource, scope: string) {
    const stream = this.adapter?.lease?.stream;
    if (fields(this.client.capabilities.resources).subscribe === true && !resource.synthetic) {
      await this.client.subscribe(resource.uri);
    } else if (stream && this.adapter) {
      await this.client.subscribe(resource.uri, {
        tool: stream,
        account: this.adapter.account,
        key: scope,
      });
    } else return;
    this.subscribed = true;
    this.leaseKey = scope;
  }
  async renew(now: number) {
    const lease = this.adapter?.lease;
    if (!lease || !this.subscribed || this.expires > now + 60000) return;
    const result = await this.tool(lease.open, {
      key: this.leaseKey,
      destination: lease.destination,
      kind: lease.kind,
    });
    if (
      result.active !== true ||
      typeof result.expiresAt !== "number" ||
      result.expiresAt <= now + 60000
    )
      throw FeedFailure.ofMessage("adapter");
    this.expires = result.expiresAt;
  }
  async close() {
    const lease = this.adapter?.lease;
    try {
      if (lease && this.leaseKey) await this.tool(lease.close, { key: this.leaseKey });
    } finally {
      await this.client.close();
    }
  }

  async read(resource: Resource, cursor: string | null) {
    const events: Incoming[] = [];
    if (this.adapter) {
      const result = await this.tool(this.adapter.changes, { cursor });
      if (
        typeof result.cursor !== "string" ||
        result.cursor.length > 1024 ||
        !Array.isArray(result.events)
      )
        throw FeedFailure.ofMessage("format");
      for (const raw of result.events) events.push(decodeEvent(raw, resource.account));
      if (result.more === true) this.client.dirty = true;
      return { events, cursor: result.cursor };
    }
    const result = await this.client.call("resources/read", { uri: resource.uri });
    if (!Array.isArray(result.contents)) throw FeedFailure.ofMessage("format");
    for (const value of result.contents) {
      const content = fields(value);
      if (content.uri !== resource.uri || typeof content.text !== "string")
        throw FeedFailure.ofMessage("format");
      const text = content.text.trim();
      if (!text) continue;
      const raw: unknown = text.startsWith("[") || text.startsWith("{") ? JSON.parse(text) : text;
      if (fields(raw).account !== undefined && fields(raw).account !== resource.account)
        throw FeedFailure.ofMessage("account");
      for (const entry of items(raw)) events.push(decodeEvent(entry, resource.account));
    }
    return { events, cursor: null };
  }
}
