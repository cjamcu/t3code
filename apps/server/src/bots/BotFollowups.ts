import * as Schema from "effect/Schema";
import { BotPanelError, type BotFollowup, type BotTopicOrder } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { pendingIntent, type TransferEvidence } from "./FollowupEvidence.ts";
import { digest } from "./McpEvents.ts";
import type { Principal } from "./BotAccess.ts";
import type { Bots } from "./Bots.ts";

// Only a confined host can link already-pinned watches for the SAME account.
// No event, quote, memory or panel RPC can construct or extend this capability.
export type Grant = {
  watchId: string;
  binding: string;
  account: string;
  resource: string;
  source: "Gmail" | "MCP" | "Banco";
  authority: "notice" | "ledger";
};
export type Policy = {
  domain: string;
  // A trusted reconciliation adapter must independently associate a posted credit
  // with this request. An equal amount, subject or event-supplied topic ID is insufficient.
  matchesCredit?: (original: string, receipt: string) => Effect.Effect<boolean>;
  grants: readonly Grant[];
  allowed: (grant: Grant) => Effect.Effect<boolean>;
};
export type Batch = Pick<Grant, "watchId" | "binding" | "account" | "resource"> & {
  feed: string;
  events: readonly { id: string; evidence: TransferEvidence }[];
};
export type Sink = (batch: Batch) => Effect.Effect<void, BotPanelError>;
type RecordRow = BotFollowup & {
  seq: number;
  domain: string;
  ownerKey: string;
  policy: string;
  original: string;
  fingerprint: string | null;
  signals: number;
  notifyAt: number | null;
  channel: string | null;
  reminded: number;
};
type Control = Extract<BotTopicOrder, { kind: "tracking" }>;
const fail = () => new BotPanelError({ message: "Follow-up unavailable or changed." });
const kinds = {
  transfer: "transferencias",
  reply: "respuesta",
  delivery: "entrega",
  report: "informe",
};
export function makeFollowups(
  sql: SqlClient.SqlClient,
  watches: Bots["Service"]["watches"],
  principal: Principal,
  scope: string,
  authorize: Effect.Effect<void, BotPanelError>,
  policy?: Policy,
) {
  const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
  const domain = digest(policy?.domain ?? "");
  const tag = digest(encode([domain, policy?.grants]));
  const install = Effect.gen(function* () {
    yield* sql`CREATE TABLE IF NOT EXISTS bot_followups(
      seq INTEGER PRIMARY KEY REFERENCES bot_topic_requests(seq) ON DELETE CASCADE,
      scope TEXT NOT NULL,domain TEXT NOT NULL,policy TEXT NOT NULL,ownerKey TEXT NOT NULL,kind TEXT NOT NULL,
      state TEXT DEFAULT 'open',expected INTEGER NOT NULL,confirmed INTEGER DEFAULT 0,amount TEXT,dueAt INTEGER,
      revision INTEGER DEFAULT 1,signals INTEGER DEFAULT 0,fingerprint TEXT,notifyAt INTEGER,channel TEXT,reminded INTEGER DEFAULT 0)`;
    yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS followup_owner ON bot_followups(ownerKey) WHERE state!='closed'`;
    yield* sql`CREATE INDEX IF NOT EXISTS followup_due ON bot_followups(scope,state,dueAt,notifyAt)`;
    yield* sql`CREATE TABLE IF NOT EXISTS bot_followup_postings(domain TEXT,receipt TEXT,PRIMARY KEY(domain,receipt))`;
    yield* sql`CREATE TABLE IF NOT EXISTS bot_followup_notices(
      seq INTEGER PRIMARY KEY REFERENCES bot_topic_requests(seq) ON DELETE CASCADE,
      original INTEGER NOT NULL REFERENCES bot_followups(seq) ON DELETE CASCADE)`;
    yield* sql`CREATE TRIGGER IF NOT EXISTS followup_delete AFTER DELETE ON bot_followup_notices BEGIN
      DELETE FROM bot_topic_requests WHERE seq=OLD.seq;
    END`;
    yield* sql`CREATE TRIGGER IF NOT EXISTS followup_changed AFTER UPDATE ON bot_followups BEGIN
      UPDATE bot_topic_versions SET version=lower(hex(randomblob(16))) WHERE botId=(SELECT botId FROM bot_topic_requests WHERE seq=NEW.seq);
    END`;
    yield* sql`CREATE TRIGGER IF NOT EXISTS followup_cancel AFTER UPDATE OF status ON bot_topic_requests
      WHEN NEW.status IN ('superseded','cancelled') BEGIN
        UPDATE bot_followups SET state='closed',revision=revision+1,notifyAt=NULL WHERE seq=NEW.seq;
    END`;
  });
  const permitted = Effect.fn("Followups.permitted")(function* (grant: Grant) {
    if (
      !policy?.domain ||
      !grant.account ||
      !grant.binding ||
      !grant.resource ||
      !(yield* policy.allowed(grant))
    )
      return false;
    const [live] =
      yield* sql`SELECT 1 FROM bot_watches WHERE id=${grant.watchId} AND name=${principal.name}
      AND threadId=${principal.threadId} AND paused=0 AND binding=${grant.binding} AND account=${grant.account}
      AND (resource IS NULL OR resource=${grant.resource})`;
    return !!live;
  });
  // A financial topic can contain derived answers. Fence the whole topic if a linked
  // grant disappears, including indirect citations, history, and in-flight readers.
  const visibleTag = Effect.gen(function* () {
    if (!policy?.grants.length) return "";
    for (const grant of policy.grants) if (!(yield* permitted(grant))) return "";
    return tag;
  });
  const hiddenTopics = Effect.gen(function* () {
    const active = yield* visibleTag;
    return sql`SELECT r.topicId FROM bot_followups f JOIN bot_topic_requests r USING(seq)
      WHERE f.scope=${scope} AND f.kind='transfer' AND f.policy<>${active}`;
  });
  const memory = Effect.fn("Followups.memory")(function* (seq: number) {
    const [item] =
      yield* sql<BotFollowup>`SELECT f.kind,f.expected,f.amount,f.dueAt,f.state,f.confirmed,f.revision
      FROM bot_topic_requests r LEFT JOIN bot_topic_sources_v2 u ON u.scope=r.scope AND u.messageId=r.replyTo
      LEFT JOIN bot_followup_notices n ON n.seq=u.seq
      JOIN bot_followups f ON (f.seq=r.seq OR f.seq=coalesce(n.original,u.seq)) AND f.scope=r.scope AND f.policy=${tag}
      WHERE r.scope=${scope} AND r.seq=${seq} AND f.state='open' ORDER BY f.seq DESC LIMIT 1`;
    return item;
  });
  const remember = Effect.fn("Followups.remember")(function* (seq: number, message: string) {
    if (!policy?.domain) return;
    const intent = pendingIntent(message, yield* Clock.currentTimeMillis);
    if (!intent) return;
    const { kind, amount, dueAt, expected } = intent;
    if (kind === "transfer") {
      if (!(yield* visibleTag)) return;
      const [conflict] =
        yield* sql`SELECT 1 FROM bot_followups WHERE domain=${domain} AND kind='transfer' AND state!='closed'
       AND (amount IS NULL OR ${amount} IS NULL OR amount=${amount})`;
      if (conflict) return;
    }
    const ownerKey = digest(
      encode([domain, kind, kind === "transfer" ? amount : message.toLowerCase().trim()]),
    );
    yield* sql`INSERT OR IGNORE INTO bot_followups(seq,scope,domain,policy,ownerKey,kind,expected,amount,dueAt)
      VALUES(${seq},${scope},${domain},${tag},${ownerKey},${kind},${expected},${amount},${dueAt})`;
  });
  const control = Effect.fn("Followups.control")(
    function* (order: Control) {
      yield* authorize;
      const [item] =
        yield* sql<RecordRow>`SELECT f.* FROM bot_followups f JOIN bot_topic_requests r USING(seq)
      WHERE f.scope=${scope} AND f.policy=${tag} AND r.messageId=${order.messageId} AND f.revision=${order.revision} AND f.state!='closed'`;
      if (!policy || !item || (item.kind === "transfer" && !(yield* visibleTag)))
        return yield* fail();
      const op = order.operation;
      if ((op === "pause" && item.state !== "open") || (op === "resume" && item.state !== "paused"))
        return yield* fail();
      const next =
        op === "close"
          ? "closed"
          : op === "pause"
            ? "paused"
            : op === "resume"
              ? "open"
              : item.state;
      const count = op === "correct" ? (order.expected ?? item.expected) : item.expected;
      const due = op === "correct" && order.dueAt !== undefined ? order.dueAt : item.dueAt;
      if (
        count <= item.confirmed ||
        count > 99 ||
        (item.kind !== "transfer" && (count !== 1 || !due)) ||
        (due !== null && (!Number.isSafeInteger(due) || due <= 0 || due > 253402300799999))
      )
        return yield* fail();
      yield* sql`UPDATE bot_followups SET state=${next},expected=${count},dueAt=${due},
      reminded=CASE WHEN dueAt IS ${due} THEN reminded ELSE 0 END,revision=revision+1,
      notifyAt=CASE WHEN ${next}='closed' THEN NULL ELSE notifyAt END WHERE seq=${item.seq}`;
    },
    sql.withTransaction,
    Effect.mapError(fail),
  );
  // A notice is an assistant turn addressed to the original. Never enqueue it for execution.
  const notify = Effect.fn("Followups.notify")(function* (item: RecordRow, text: string) {
    const [row] = yield* sql<{
      seq: number;
    }>`INSERT INTO bot_topic_requests(botId,scope,topicId,messageId,replyTo,relation,message,position,status)
      SELECT botId,scope,topicId,'bot-notice:'||lower(hex(randomblob(16))),messageId,'followup',${text},0,'done'
      FROM bot_topic_requests WHERE scope=${scope} AND seq=${item.seq} AND status NOT IN ('superseded','cancelled') RETURNING seq`;
    if (!row) return yield* fail();
    yield* sql`INSERT INTO bot_followup_notices VALUES(${row.seq},${item.seq})`;
  });
  const transit = Effect.fn("Followups.transit")(function* (
    item: RecordRow,
    channel: string,
    signals: number,
  ) {
    const value = item.amount ? " de " + item.amount : "";
    const change =
      signals >= 2
        ? "Llegaron dos avisos iguales" +
          value +
          " en camino, sin referencias. Pueden ser dos operaciones o un aviso duplicado."
        : "Llegó un aviso" + value + " en camino, sin referencia.";
    yield* notify(
      item,
      channel +
        " · " +
        change +
        " Esto no confirma ningún abono. " +
        (item.expected - item.confirmed === 1 ? "Sigue pendiente " : "Siguen pendientes ") +
        (item.expected - item.confirmed) +
        " de " +
        item.expected +
        ". Esperaré una referencia o un abono verificable.",
    );
    yield* sql`UPDATE bot_followups SET notifyAt=NULL,revision=revision+1 WHERE seq=${item.seq}`;
  });
  const accept: Sink = Effect.fn("Followups.accept")(
    function* (batch: Batch) {
      yield* authorize;
      const grant = policy?.grants.find(
        (g) =>
          g.watchId === batch.watchId &&
          g.account === batch.account &&
          g.binding === batch.binding &&
          g.resource === batch.resource,
      );
      if (!grant || !(yield* visibleTag)) return;
      const now = yield* Clock.currentTimeMillis;
      for (const { id, evidence } of batch.events) {
        if (
          evidence.kind === "posted" &&
          (grant.authority !== "ledger" || grant.source !== "Banco")
        )
          continue;
        const [item] =
          yield* sql<RecordRow>`SELECT *, (SELECT messageId FROM bot_topic_requests r WHERE r.seq=bot_followups.seq) original FROM bot_followups WHERE scope=${scope} AND policy=${tag} AND state='open'
        AND kind='transfer' AND (amount IS NULL OR amount=${evidence.amount})`;
        if (!item || !(yield* watches.take(batch.feed, id))) continue;
        if (evidence.kind === "posted") {
          // Only the trusted adapter can reconcile a posting to this specific expectation.
          if (!policy?.matchesCredit || !(yield* policy.matchesCredit(item.original, evidence.key)))
            continue;
          const [fresh] =
            yield* sql`INSERT OR IGNORE INTO bot_followup_postings VALUES(${domain},${evidence.key}) RETURNING receipt`;
          if (!fresh) continue;
          const remaining = item.expected - item.confirmed - 1;
          yield* notify(
            item,
            "Banco · Se confirmó un abono de " +
              evidence.amount +
              " con referencia única. " +
              (remaining
                ? (remaining === 1 ? "Queda uno" : "Quedan " + remaining) +
                  " sin confirmar. Esperaré evidencia independiente."
                : item.expected === 1
                  ? "Se confirmó el abono previsto. Seguimiento cerrado."
                  : "Ya se confirmaron los " +
                    item.expected +
                    " abonos previstos. Seguimiento cerrado."),
          );
          yield* sql`UPDATE bot_followups SET confirmed=confirmed+1,revision=revision+1,notifyAt=NULL,
          state=${remaining ? "open" : "closed"} WHERE seq=${item.seq}`;
        } else if (item.signals < 2) {
          if (!item.signals) {
            yield* sql`UPDATE bot_followups SET signals=1,fingerprint=${evidence.key},channel=${grant.source},notifyAt=${now + 30000} WHERE seq=${item.seq}`;
          } else if (item.channel === grant.source && item.fingerprint === evidence.key) {
            yield* sql`UPDATE bot_followups SET signals=2 WHERE seq=${item.seq}`;
            yield* transit(item, grant.source, 2);
          }
        }
      }
    },
    sql.withTransaction,
    Effect.mapError(fail),
  );
  const tick = Effect.gen(function* () {
    if (!policy) return;
    yield* authorize;
    const now = yield* Clock.currentTimeMillis;
    const due =
      yield* sql<RecordRow>`SELECT * FROM bot_followups WHERE scope=${scope} AND policy=${tag} AND state='open'
      AND (notifyAt<=${now} OR (reminded=0 AND dueAt<=${now}))`;
    for (const item of due) {
      if (item.kind === "transfer" && !(yield* visibleTag)) continue;
      if (item.dueAt !== null && item.dueAt <= now && !item.reminded) {
        yield* notify(
          item,
          "Plazo de la conversación · Venció el plazo para " +
            kinds[item.kind] +
            ". No tengo confirmación suficiente. Comprueba el estado o ajusta el plazo.",
        );
        yield* sql`UPDATE bot_followups SET reminded=1,notifyAt=NULL,revision=revision+1 WHERE seq=${item.seq}`;
      } else if (item.notifyAt && item.channel) {
        const original = policy.grants.find((g) => g.source === item.channel);
        if (original && (yield* permitted(original)))
          yield* transit(item, item.channel, item.signals);
      }
    }
  }).pipe(sql.withTransaction, Effect.mapError(fail));
  return { install, remember, control, accept, tick, visibleTag, hiddenTopics, memory };
}
