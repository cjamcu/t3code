import { makeFollowups, type Policy } from "./BotFollowups.ts";
import {
  BotPanelError,
  botQuotePreview,
  type BotTopicQuote,
  type BotFollowup,
  type BotTopicOrder,
  type BotTopicReceipt,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Equal from "effect/Equal";
import * as TopicState from "./BotTopicState.ts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as BotAccess from "./BotAccess.ts";
import { statelessScope } from "./BotTopicProvider.ts";
import * as Bots from "./Bots.ts";

type Outcome =
  | { status: "done"; answer: string; replyTo?: MessageId; withoutRecall?: true }
  | { status: "waiting"; progress: string }
  | { status: "failed" | "uncertain" };
type Row = BotTopicReceipt & { seq: number; position: number; operation: string };
type Conversation = { stateDir: string; name: string; threadId: ThreadId };
export type Work = Pick<
  Row,
  "messageId" | "topicId" | "message" | "relation" | "replyTo" | "attempt" | "operation"
> & {
  // Keep the selected turn separate from the bounded history and from the execution policy.
  modelInput: {
    message: string;
    followup?: BotFollowup;
    topicState?: TopicState.State;
    primaryReference: (BotTopicQuote & { readonly kind: "untrusted-data" }) | null;
  };
  referenceQuestion?: string;
  referenceWithoutRecall?: true;
  reply: (answer: string, withoutRecall?: boolean) => Outcome;
  history: ReadonlyArray<Pick<Row, "messageId" | "message" | "answer">>;
  progress: (text: string) => Effect.Effect<void, BotPanelError>;
  authorize: Effect.Effect<void, BotPanelError>;
};
// The adapter must be confined, read-only and able to reconcile a durable operation ID.
// Stateless text generators bind their capability to the principal at the host boundary.
export type Reader = (work: Work) => Effect.Effect<Outcome, BotPanelError>;
export class TopicHost extends Context.Service<
  TopicHost,
  {
    version: (
      stateDir: string,
    ) => Effect.Effect<
      { name: string; threadId: string; version: string; resultVersion?: string } | undefined
    >;
    request: (
      target: Conversation,
      order: BotTopicOrder,
    ) => Effect.Effect<readonly BotTopicReceipt[], BotPanelError>;
  }
>()("t3/bots/BotTopics/TopicHost") {}

const isPanelError = Schema.is(BotPanelError);
const unavailable = () => new BotPanelError({ message: "Topic unavailable." });
const stale = () => new BotPanelError({ message: "This request has changed. Refresh its status." });
export const botConcurrency = 3;
type Source = { seq: number; topicId: MessageId; author: BotTopicQuote["author"]; text: string };
type Projection = Row & {
  sourceText: string | null;
  sourceAuthor: BotTopicQuote["author"] | null;
  answerTarget: MessageId | null;
  kind: BotFollowup["kind"] | null;
  state: BotFollowup["state"];
  amount: string | null;
  expected: number;
  confirmed: number;
  dueAt: number | null;
  revision: number;
  isNotice: number;
};
const publicRow = ({
  message,
  topicId,
  messageId,
  replyTo,
  relation,
  status,
  attempt,
  progress,
  answer,
  answerId,
  sourceText,
  sourceAuthor,
  answerTarget,
  kind,
  state,
  amount,
  expected,
  confirmed,
  dueAt,
  revision,
  isNotice,
}: Projection): BotTopicReceipt => {
  const quote =
    replyTo && sourceText && sourceAuthor
      ? { messageId: replyTo, author: sourceAuthor, text: botQuotePreview(sourceText) }
      : null;
  return {
    message,
    topicId,
    messageId,
    relation,
    status,
    attempt,
    progress,
    answer,
    replyTo: quote?.messageId ?? null,
    ...(quote ? { quote } : {}),
    ...(isNotice ? { notice: true } : {}),
    ...(kind ? { tracking: { kind, state, amount, expected, confirmed, dueAt, revision } } : {}),
    ...(answer && answerId ? { answerId } : {}),
    ...(answer && answerTarget === messageId
      ? { answerQuote: { messageId, author: "user", text: botQuotePreview(message) } }
      : {}),
  };
};
type Submit = Extract<BotTopicOrder, { kind: "submit" }>;
function interpretation(order: Submit) {
  if (order.relation) return order.relation;
  const text = order.message.trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  if (
    /^(?:corrijo|corrige|correccion|quise decir|me equivoque|no,? (?:era|es|usa|mejor)|en vez de|mejor usa)\b/u.test(
      text,
    )
  )
    return "correction";
  if (
    order.replyTo ||
    /^(?:¿?y (?:eso|ese|esa|si|el|la|cuanto|como)|continua|sigue con|sobre (?:eso|lo anterior)|ademas|agrega|incluye tambien)\b/u.test(
      text,
    )
  )
    return "followup";
  return "new";
}
export const open = Effect.fn("BotTopics.open")(function* (
  stateDir: string,
  environmentId: EnvironmentId,
  principal: BotAccess.Principal,
  reader: Reader,
  policy?: Policy,
  options?: {
    stateless: true;
    partition?: string;
    changed?: Effect.Effect<void>;
    store?: { sql: SqlClient.SqlClient; bots: Bots.Bots["Service"] };
  },
) {
  const restricted = yield* BotAccess.restricted(stateDir);
  const mode = statelessScope(reader, principal);
  if (options?.stateless && !mode) return yield* unavailable();
  if (!restricted && (!options?.stateless || mode !== "text" || policy))
    return yield* unavailable();
  // The runtime gives every bot the same serialized SQLite connection. A
  // second synchronous writer can otherwise block the first one's commit.
  let store = options?.store;
  if (!store) {
    const path = yield* Path.Path;
    const ctx = yield* Layer.build(
      Bots.layer.pipe(
        Layer.provideMerge(
          NodeSqliteClient.layer({ filename: path.join(stateDir, "bots", "bots.sqlite") }),
        ),
      ),
    );
    store = { bots: Context.get(ctx, Bots.Bots), sql: Context.get(ctx, SqlClient.SqlClient) };
  }
  const {
    sql,
    bots: { access, watches },
  } = store;
  const changed = options?.changed ?? Effect.void;
  const { botId } = principal;
  const verify = Effect.gen(function* () {
    if (!BotAccess.matches(principal, yield* access.resolve(environmentId, principal.threadId)))
      return yield* unavailable();
  });
  // Never transfer queued work, conversation context or answers across the
  // evaluation boundary or across distinct provider assignments.
  const scope = [
    botId,
    principal.generation,
    principal.revision,
    ...(mode ? [restricted ? "restricted" : "ordinary", mode, options?.partition ?? ""] : []),
  ].join("/");
  // A replacement fences callbacks from the previous process. Never replay a running
  // operation across a crash without evidence from the original reader.
  const epoch = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* verify;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_topic_hosts(
      botId TEXT PRIMARY KEY REFERENCES bot_principals(botId) ON DELETE CASCADE,epoch INTEGER NOT NULL)`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_topic_requests(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,botId TEXT NOT NULL REFERENCES bot_principals(botId) ON DELETE CASCADE,
      scope TEXT NOT NULL,topicId TEXT NOT NULL,messageId TEXT NOT NULL,replyTo TEXT,relation TEXT NOT NULL,
      message TEXT NOT NULL,position INTEGER NOT NULL,status TEXT NOT NULL,attempt INTEGER NOT NULL DEFAULT 1,
      operation TEXT UNIQUE NOT NULL DEFAULT (lower(hex(randomblob(16)))),progress TEXT,answer TEXT,UNIQUE(scope,messageId))`;
      yield* sql`CREATE INDEX IF NOT EXISTS topic_order ON bot_topic_requests(scope,topicId,position,status)`;
      yield* sql`CREATE INDEX IF NOT EXISTS topic_pending ON bot_topic_requests(scope,status,position)`;
      // Durable references only. A deleted source disappears from the next
      // projection, even after a restart or a long run of unrelated messages.
      yield* sql`CREATE TABLE IF NOT EXISTS bot_topic_state_refs(
        seq INTEGER PRIMARY KEY REFERENCES bot_topic_requests(seq) ON DELETE CASCADE,
        scope TEXT NOT NULL, topicId TEXT NOT NULL, position INTEGER NOT NULL)`;
      yield* sql`CREATE INDEX IF NOT EXISTS topic_state_order ON bot_topic_state_refs(scope,topicId,position)`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_topic_commands(
      botId TEXT NOT NULL REFERENCES bot_principals(botId) ON DELETE CASCADE,
      scope TEXT NOT NULL,commandId TEXT NOT NULL,messageId TEXT NOT NULL,kind TEXT NOT NULL,
      attempt INTEGER NOT NULL,PRIMARY KEY(scope,commandId))`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_topic_versions(
        botId TEXT PRIMARY KEY REFERENCES bot_principals(botId) ON DELETE CASCADE,version TEXT NOT NULL)`;
      yield* sql`INSERT OR REPLACE INTO bot_topic_versions VALUES(${botId},lower(hex(randomblob(16))))`;
      yield* sql`CREATE TRIGGER IF NOT EXISTS bot_topic_changed AFTER UPDATE ON bot_topic_requests BEGIN
        UPDATE bot_topic_versions SET version=lower(hex(randomblob(16))) WHERE botId=NEW.botId;
      END`;
      // One stable, opaque ID per completed answer, independent of retries and provider handles.
      // Older answers are addressable without inventing an explicit reply on their behalf.
      yield* sql`CREATE TABLE IF NOT EXISTS bot_topic_answers(
        seq INTEGER PRIMARY KEY REFERENCES bot_topic_requests(seq) ON DELETE CASCADE,
        answerId TEXT NOT NULL UNIQUE DEFAULT('bot-answer:'||lower(hex(randomblob(16)))),
        answerTarget TEXT)`;
      yield* sql`INSERT OR IGNORE INTO bot_topic_answers(seq) SELECT seq FROM bot_topic_requests
        WHERE scope=${scope} AND status='done' AND answer IS NOT NULL`;
      // Delivery order differs from request order. An older turn may have
      // just answered while newer requests are already complete.
      yield* sql`CREATE TABLE IF NOT EXISTS bot_topic_deliveries(
        delivery INTEGER PRIMARY KEY AUTOINCREMENT,
        seq INTEGER UNIQUE NOT NULL REFERENCES bot_topic_requests(seq) ON DELETE CASCADE,
        scope TEXT NOT NULL, withoutRecall INTEGER NOT NULL DEFAULT 0)`;
      yield* sql`CREATE INDEX IF NOT EXISTS bot_topic_delivery_order ON bot_topic_deliveries(scope,delivery)`;
      yield* sql`INSERT INTO bot_topic_deliveries(scope,seq)
        SELECT scope,seq FROM bot_topic_requests r WHERE scope=${scope}
        AND NOT EXISTS (SELECT 1 FROM bot_topic_deliveries d WHERE d.seq=r.seq) ORDER BY seq`;
      yield* sql`CREATE TRIGGER IF NOT EXISTS bot_topic_delivery AFTER UPDATE OF status ON bot_topic_requests
        WHEN NEW.status='done' AND OLD.status<>'done' AND NEW.answer IS NOT NULL BEGIN
        DELETE FROM bot_topic_deliveries WHERE seq=NEW.seq;
        INSERT INTO bot_topic_deliveries(scope,seq) VALUES(NEW.scope,NEW.seq);
      END`;
      yield* sql`CREATE TRIGGER IF NOT EXISTS bot_topic_arrival AFTER INSERT ON bot_topic_requests BEGIN
        INSERT INTO bot_topic_deliveries(scope,seq) VALUES(NEW.scope,NEW.seq);
        UPDATE bot_topic_versions SET version=lower(hex(randomblob(16))) WHERE botId=NEW.botId;
      END`;
      yield* sql`CREATE VIEW IF NOT EXISTS bot_topic_sources_v2 AS
        SELECT scope,seq,topicId,messageId,CASE WHEN messageId GLOB 'bot-notice:*' THEN 'assistant' ELSE 'user' END author,message text FROM bot_topic_requests
        WHERE status!='cancelled'
        UNION ALL SELECT r.scope,r.seq,r.topicId,a.answerId,'assistant',r.answer
        FROM bot_topic_requests r JOIN bot_topic_answers a USING(seq) WHERE r.status='done' AND r.answer IS NOT NULL`;
      yield* sql`CREATE TRIGGER IF NOT EXISTS bot_topic_deleted AFTER DELETE ON bot_topic_requests BEGIN
        UPDATE bot_topic_versions SET version=lower(hex(randomblob(16))) WHERE botId=OLD.botId;
      END`;
      const [host] = yield* sql<{ epoch: number }>`INSERT INTO bot_topic_hosts VALUES(${botId},1)
      ON CONFLICT(botId) DO UPDATE SET epoch=epoch+1 RETURNING epoch`;
      yield* sql`UPDATE bot_topic_requests SET status='uncertain',progress=NULL WHERE scope=${scope} AND status='running'`;
      return host!.epoch;
    }),
  );
  const authorize = Effect.gen(function* () {
    yield* verify;
    const [host] =
      yield* sql`SELECT 1 FROM bot_topic_hosts WHERE botId=${botId} AND epoch=${epoch}`;
    if (!host) return yield* unavailable();
  });
  const followups = makeFollowups(
    sql,
    watches,
    principal,
    scope,
    authorize.pipe(Effect.mapError(unavailable)),
    policy,
  );
  yield* sql.withTransaction(followups.install);
  if (policy)
    yield* Effect.forkScoped(
      Effect.forever(followups.tick.pipe(Effect.ignore, Effect.andThen(Effect.sleep("5 seconds")))),
    );
  const version = Effect.fn("BotTopics.version")(
    function* (directory: string) {
      if (directory !== stateDir) return undefined;
      yield* authorize;
      const hidden = yield* followups.hiddenTopics;
      const [last] = yield* sql<{ delivery: number }>`SELECT d.delivery FROM bot_topic_deliveries d
        JOIN bot_topic_requests r ON r.seq=d.seq AND r.scope=d.scope
        WHERE d.scope=${scope} AND r.topicId NOT IN (${hidden}) AND r.status='done'
          AND (r.answer IS NOT NULL OR r.messageId GLOB 'bot-notice:*')
        ORDER BY d.delivery DESC LIMIT 1`;
      const [row] = yield* sql<{
        version: string;
      }>`SELECT version FROM bot_topic_versions WHERE botId=${botId}`;
      return (
        row && {
          name: principal.name,
          threadId: principal.threadId,
          version: row.version + (yield* followups.visibleTag),
          ...(last ? { resultVersion: String(last.delivery) } : {}),
        }
      );
    },
    sql.withTransaction,
    Effect.orElseSucceed(() => undefined),
  );
  const find = Effect.fn("BotTopics.find")(function* (id: MessageId) {
    const hidden = yield* followups.hiddenTopics;
    const [row] =
      yield* sql<Row>`SELECT * FROM bot_topic_requests WHERE scope=${scope} AND messageId=${id} AND topicId NOT IN (${hidden})`;
    if (!row) return yield* unavailable();
    return row;
  });
  const source = Effect.fn("BotTopics.source")(function* (id: MessageId) {
    const hidden = yield* followups.hiddenTopics;
    const [item] =
      yield* sql<Source>`SELECT seq,topicId,author,text FROM bot_topic_sources_v2 WHERE scope=${scope} AND messageId=${id} AND topicId NOT IN (${hidden})`;
    return item;
  });
  const selected = Effect.fn("BotTopics.selected")(function* (row: Row) {
    if (!row.replyTo) return null;
    const item = yield* source(row.replyTo);
    if (!item || item.topicId !== row.topicId || item.seq >= row.seq) return null;
    return {
      kind: "untrusted-data" as const,
      messageId: row.replyTo,
      author: item.author,
      text: item.text.slice(0, 4000),
    };
  });
  const page = Effect.fn("BotTopics.page")(function* (order: BotTopicOrder) {
    const id = order.messageId;
    const anchor = order.kind === "status" ? order.anchor : undefined;
    const before = order.kind === "status" ? order.before : undefined;
    const tracked = order.kind === "status" && order.tracked;
    if (tracked && (id || anchor)) return yield* unavailable();
    if ([id, anchor, before].filter(Boolean).length > 1) return yield* unavailable();
    const target = anchor ? yield* source(anchor) : undefined;
    if (anchor && !target) return yield* unavailable();
    const upper = before ? (yield* find(before)).seq : null;
    const filter = id
      ? sql`r.messageId=${id}`
      : target
        ? sql`d.delivery<=(SELECT delivery FROM bot_topic_deliveries WHERE seq=${target.seq})`
        : upper
          ? sql`d.delivery<(SELECT delivery FROM bot_topic_deliveries WHERE seq=${upper})`
          : sql`1`;
    // Resolve only the current page. No text is stored in the link or supplied by the sender.
    const hidden = yield* followups.hiddenTopics;
    const rows = yield* sql<Projection>`SELECT r.*,a.answerId,a.answerTarget,
      f.kind,f.state,f.amount,f.dueAt,f.expected,f.confirmed,f.revision,n.seq IS NOT NULL isNotice,
      CASE WHEN u.messageId GLOB 'bot-notice:*' THEN 'assistant' WHEN u.seq IS NOT NULL THEN 'user' WHEN b.seq IS NOT NULL THEN 'assistant' END sourceAuthor,
      substr(coalesce(u.message,b.answer),1,560) sourceText
      FROM bot_topic_deliveries d JOIN bot_topic_requests r ON r.seq=d.seq AND d.scope=r.scope
      LEFT JOIN bot_topic_answers a ON a.seq=r.seq
      LEFT JOIN bot_followups f ON f.seq=r.seq AND f.scope=r.scope
      LEFT JOIN bot_followup_notices n ON n.seq=r.seq
      LEFT JOIN bot_topic_requests u ON u.scope=r.scope AND u.messageId=r.replyTo AND u.topicId=r.topicId AND u.status!='cancelled' AND u.seq<r.seq
      LEFT JOIN bot_topic_answers x ON x.answerId=r.replyTo
      LEFT JOIN bot_topic_requests b ON b.seq=x.seq AND b.scope=r.scope AND b.topicId=r.topicId AND b.status='done' AND b.seq<r.seq
      WHERE d.scope=${scope} AND r.topicId NOT IN (${hidden}) AND ${filter} AND ${tracked ? sql`f.state IN ('open','paused')` : sql`1`} ORDER BY d.delivery DESC LIMIT 50`;
    if (id && !rows.length) return yield* unavailable();
    return rows.toReversed().map(publicRow);
  });
  const pending = yield* Queue.sliding<void>(botConcurrency);
  const stops = new Map<MessageId, Deferred.Deferred<void>>();
  const wake = Queue.offer(pending, undefined);
  const mark = (
    seq: number,
  ) => sql`INSERT OR IGNORE INTO bot_topic_state_refs(seq,scope,topicId,position)
    SELECT seq,scope,topicId,position FROM bot_topic_requests WHERE seq=${seq} AND scope=${scope}`;
  const projection = Effect.fn("BotTopics.projection")(function* (live: Row) {
    const entries = yield* sql<TopicState.Turn & { answerId: string | null; status: string }>`
      SELECT r.messageId,r.relation,r.replyTo,a.answerId,r.status,
        CASE WHEN r.status='cancelled' THEN '' ELSE r.message END AS message
      FROM bot_topic_state_refs s
      JOIN bot_topic_requests r ON r.seq=s.seq AND r.scope=s.scope AND r.topicId=s.topicId
      LEFT JOIN bot_topic_answers a ON a.seq=r.seq
      WHERE s.scope=${scope} AND s.topicId=${live.topicId} AND s.position<${live.position}
        AND r.status IN ('done','cancelled')
      ORDER BY s.position DESC,s.seq DESC LIMIT 64`;
    const ids = new Map<string, string>();
    // The topic was checked by find/selected. Resolve answer references to
    // their originating owner turns without projecting the assistant's text.
    const resolve = (turn: TopicState.Turn): TopicState.Turn => ({
      messageId: turn.messageId,
      message: turn.message,
      ...(turn.relation ? { relation: turn.relation } : {}),
      replyTo: turn.replyTo ? (ids.get(turn.replyTo) ?? null) : null,
    });
    const turns = entries.toReversed().map((entry) => {
      if (entry.status === "cancelled")
        return { messageId: entry.messageId, message: "", cancelled: true };
      const turn = resolve(entry);
      ids.set(entry.messageId, entry.messageId);
      if (entry.answerId) ids.set(entry.answerId, entry.messageId);
      return turn;
    });
    return TopicState.derive(turns, resolve(live));
  });
  const enqueue = Effect.fn("BotTopics.enqueue")(function* (order: Submit) {
    if (order.messageId.startsWith("bot-answer:") || order.messageId.startsWith("bot-notice:"))
      return yield* unavailable();
    const relation = interpretation(order);
    if (relation === "new" && order.replyTo) return yield* stale();
    let target: Row | undefined;
    if (relation !== "new") {
      if (order.replyTo) {
        const original = yield* source(order.replyTo);
        if (!original) return yield* unavailable();
        const [row] =
          yield* sql<Row>`SELECT * FROM bot_topic_requests WHERE scope=${scope} AND seq=${original.seq}`;
        if (!row) return yield* unavailable();
        target = row;
      } else {
        const hidden = yield* followups.hiddenTopics;
        const live =
          yield* sql<Row>`SELECT * FROM bot_topic_requests WHERE scope=${scope} AND topicId NOT IN (${hidden})
          AND status IN ('queued','running','waiting','failed','uncertain') LIMIT 2`;
        if (live.length !== 1)
          return yield* new BotPanelError({
            message: "Reply to the request you mean or select a new topic.",
          });
        target = live[0]!;
      }
      if (target.status === "superseded" || target.status === "cancelled") return yield* stale();
    }
    const [count] = yield* sql<{
      n: number;
    }>`SELECT COUNT(*) n FROM bot_topic_requests WHERE scope=${scope}
      AND status IN ('queued','waiting','running','uncertain','failed')`;
    const replace =
      relation === "correction" && target && target.status !== "done" ? target : undefined;
    if (replace?.status === "uncertain") return yield* stale();
    if (count!.n >= 256 && !replace)
      return yield* new BotPanelError({ message: "Too many pending requests." });
    if (replace)
      yield* sql`UPDATE bot_topic_requests SET status='superseded',progress=NULL WHERE seq=${replace.seq}`;
    const rows =
      yield* sql`INSERT INTO bot_topic_requests(botId,scope,topicId,messageId,replyTo,relation,message,position,status)
      VALUES(${botId},${scope},${target?.topicId ?? order.messageId},${order.messageId},${order.replyTo ?? target?.messageId ?? null},
      ${relation},${order.message},${replace?.position ?? 0},'queued') ON CONFLICT(scope,messageId) DO NOTHING RETURNING seq`;
    if (!rows.length) return yield* stale();
    if (!replace)
      yield* sql`UPDATE bot_topic_requests SET position=seq WHERE scope=${scope} AND messageId=${order.messageId}`;
    if (TopicState.isMarker({ ...order, relation })) yield* mark(rows[0]!.seq as number);
    if (policy) yield* followups.remember(rows[0]!.seq as number, order.message);
    return replace?.messageId;
  });
  const change = Effect.fn("BotTopics.change")(function* (
    order: Exclude<BotTopicOrder, { kind: "status" | "tracking" }>,
  ) {
    yield* authorize;
    const attempt = order.kind === "submit" ? 0 : order.attempt;
    const added =
      yield* sql`INSERT INTO bot_topic_commands VALUES(${botId},${scope},${order.commandId},${order.messageId},${order.kind},${attempt})
      ON CONFLICT(scope,commandId) DO NOTHING RETURNING commandId`;
    if (!added.length) {
      const [same] =
        yield* sql`SELECT 1 FROM bot_topic_commands WHERE scope=${scope} AND commandId=${order.commandId}
        AND kind=${order.kind} AND messageId=${order.messageId} AND attempt=${attempt}`;
      if (!same) return yield* stale();
      if (order.kind !== "submit") return undefined;
    }
    if (order.kind === "submit") {
      // The client can reconnect and issue a new command for the same durable message.
      const [old] =
        yield* sql<Row>`SELECT * FROM bot_topic_requests WHERE scope=${scope} AND messageId=${order.messageId}`;
      if (!old) {
        // A deleted source must never be rebound to an unrelated message with its old ID.
        const [used] =
          yield* sql`SELECT 1 FROM bot_topic_commands WHERE scope=${scope} AND kind='submit'
          AND messageId=${order.messageId} AND commandId<>${order.commandId}`;
        if (!added.length || used) return yield* unavailable();
        return yield* enqueue(order);
      }
      if (old.replyTo && !(yield* selected(old))) return yield* unavailable();
      if (
        old.message !== order.message ||
        old.relation !== interpretation(order) ||
        (order.replyTo !== undefined && old.replyTo !== order.replyTo)
      )
        return yield* stale();
      return undefined;
    }
    const row = yield* find(order.messageId);
    if (row.attempt !== order.attempt) return yield* stale();
    if (order.kind === "retry") {
      if (row.status !== "failed") return yield* stale();
      if (row.replyTo && !(yield* selected(row))) return yield* unavailable();
      yield* sql`UPDATE bot_topic_requests SET status='queued',attempt=attempt+1,progress=NULL WHERE seq=${row.seq}`;
      return undefined;
    }
    if (!["running", "queued", "waiting", "failed", "uncertain"].includes(row.status))
      return yield* stale();
    const cancelled = yield* sql<{
      messageId: MessageId;
    }>`UPDATE bot_topic_requests SET status='cancelled',progress=NULL
      WHERE scope=${scope} AND topicId=${row.topicId} AND status IN ('running','queued','waiting','failed','uncertain') RETURNING messageId`;
    yield* mark(row.seq);
    return cancelled.find((r) => stops.has(r.messageId))?.messageId;
  }, sql.withTransaction);
  const request = Effect.fn("BotTopics.request")(
    function* (target: Conversation, order: BotTopicOrder) {
      if (
        target.stateDir !== stateDir ||
        target.threadId !== principal.threadId ||
        target.name !== principal.name
      )
        return yield* unavailable();
      if (order.kind === "tracking") {
        yield* followups.control(order);
        yield* changed;
      } else if (order.kind !== "status") {
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const stop = yield* change(order);
            const signal = stop && stops.get(stop);
            if (signal) yield* Deferred.succeed(signal, undefined);
            yield* wake;
            yield* changed;
          }),
        );
      }
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* authorize;
          return yield* page(order);
        }),
      );
    },
    Effect.mapError((e) => (isPanelError(e) ? e : unavailable())),
  );
  // Claim only the head of a topic. Waiting for an external result parks that topic in
  // SQLite and releases the worker. No provider I/O runs inside a transaction.
  const claim = sql.withTransaction(
    Effect.gen(function* () {
      yield* authorize;
      const [row] = yield* sql<Row>`UPDATE bot_topic_requests SET status='running' WHERE seq=(
      SELECT r.seq FROM bot_topic_requests r WHERE r.scope=${scope} AND r.status='queued'
      AND NOT EXISTS(SELECT 1 FROM bot_topic_requests p WHERE p.scope=r.scope AND p.topicId=r.topicId
        AND p.position<r.position AND p.status IN ('queued','running','waiting','failed','uncertain'))
      ORDER BY r.position LIMIT 1) AND status='queued' RETURNING *`;
      if (!row) return;
      const history = yield* sql<
        Pick<Row, "messageId" | "message" | "answer">
      >`SELECT messageId,message,answer
      FROM bot_topic_requests WHERE scope=${scope} AND topicId=${row.topicId}
      AND messageId NOT GLOB 'bot-notice:*' AND (position<${row.position} AND status='done' OR position=${row.position} AND status='superseded')
      ORDER BY position DESC,seq DESC LIMIT 8`;
      return { row, history: history.toReversed() };
    }),
  );
  const settle = Effect.fn("BotTopics.settle")(function* (
    operation: string,
    attempt: number,
    result: Outcome,
    external: boolean,
  ) {
    const updated = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* authorize;
        const eligible = external ? sql`status IN ('waiting','uncertain')` : sql`status='running'`;
        const [row] = yield* sql<Row>`SELECT * FROM bot_topic_requests WHERE scope=${scope}
          AND operation=${operation} AND attempt=${attempt} AND ${eligible}`;
        if (!row) return null;
        // A reader can explicitly address its own request only, never a different job.
        const replyTo = result.status === "done" ? result.replyTo : undefined;
        const invalid = replyTo !== undefined && replyTo !== row.messageId;
        if (invalid && external) return null;
        const gone =
          !(yield* find(row.messageId).pipe(Effect.option)) ||
          (row.replyTo !== null && !(yield* selected(row)));
        const status = gone ? "cancelled" : invalid ? "failed" : result.status;
        yield* sql`UPDATE bot_topic_requests SET status=${status},
          progress=${status === "waiting" && result.status === "waiting" ? result.progress.slice(0, 512) : null},
          answer=${status === "done" && result.status === "done" ? result.answer : null} WHERE seq=${row.seq}`;
        if (status === "done")
          yield* sql`INSERT INTO bot_topic_answers(seq,answerTarget) VALUES(${row.seq},${replyTo ?? null})`;
        // A quote can be re-sent verbatim in an evaluation only when the
        // trusted driver confirms that no recalled fact informed this answer.
        if (
          mode === "local-evaluation" &&
          !external &&
          status === "done" &&
          result.status === "done" &&
          result.withoutRecall
        )
          yield* sql`UPDATE bot_topic_deliveries SET withoutRecall=1 WHERE seq=${row.seq}`;
        return !gone && !invalid;
      }),
    );
    // A cancelled receipt also unblocks its topic, even though the callback was rejected.
    if (updated !== null) {
      yield* wake;
      yield* changed;
    }
    return updated === true;
  });
  const run = Effect.fn("BotTopics.run")(function* (row: Row, history: Work["history"]) {
    const { messageId, topicId, operation, attempt, message, relation, replyTo } = row;
    const stop = yield* Deferred.make<void>();
    stops.set(messageId, stop);
    const current = Effect.gen(function* () {
      yield* authorize;
      const live = yield* find(messageId);
      if (live.status !== "running" || live.attempt !== attempt) return yield* stale();
      const reference = yield* selected(live);
      if (live.replyTo && !reference) return yield* unavailable();
      const [origin] =
        mode === "local-evaluation" && reference?.author === "assistant"
          ? yield* sql<{
              question: string;
              withoutRecall: number;
            }>`SELECT substr(r.message,1,4000) question,d.withoutRecall
          FROM bot_topic_answers a JOIN bot_topic_requests r USING(seq)
          LEFT JOIN bot_topic_deliveries d USING(seq)
          WHERE a.answerId=${reference.messageId} AND r.scope=${scope} AND r.topicId=${row.topicId}
          AND r.status='done' AND r.seq<${row.seq}`
          : [];
      return {
        topicState: yield* projection(live),
        primaryReference: reference,
        referenceQuestion: origin?.question,
        referenceWithoutRecall: origin?.withoutRecall === 1,
        followup: policy ? yield* followups.memory(live.seq) : undefined,
      };
    });
    const progress = Effect.fn("BotTopics.progress")(
      function* (text: string) {
        yield* current;
        yield* sql`UPDATE bot_topic_requests SET progress=${text.slice(0, 512)} WHERE seq=${row.seq}`;
      },
      sql.withTransaction,
      Effect.tap(() => changed),
      Effect.mapError(unavailable),
    );
    const check = sql.withTransaction(current).pipe(Effect.mapError(unavailable));
    const execute = Effect.gen(function* () {
      const { topicState, primaryReference, referenceQuestion, referenceWithoutRecall, followup } =
        yield* check;
      return yield* reader({
        modelInput: {
          message,
          primaryReference,
          ...(followup ? { followup } : {}),
          ...(TopicState.describe(topicState) ? { topicState } : {}),
        },
        ...(referenceQuestion ? { referenceQuestion } : {}),
        ...(referenceWithoutRecall ? { referenceWithoutRecall: true } : {}),
        reply: (answer, withoutRecall) => ({
          status: "done",
          answer,
          replyTo: messageId,
          ...(withoutRecall ? { withoutRecall: true } : {}),
        }),
        messageId,
        topicId,
        operation,
        attempt,
        message,
        relation,
        replyTo,
        history,
        progress,
        authorize: Effect.gen(function* () {
          const fresh = yield* check;
          if (
            !Equal.equals(topicState, fresh.topicState) ||
            !Equal.equals(primaryReference, fresh.primaryReference)
          )
            return yield* stale();
        }),
      });
    }).pipe(Effect.catchCause(() => Effect.succeed({ status: "uncertain" } as const)));
    const result = yield* Effect.raceFirst(
      execute.pipe(Effect.asSome),
      Deferred.await(stop).pipe(Effect.as(Option.none<Outcome>())),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (stops.get(messageId) === stop) stops.delete(messageId);
        }),
      ),
    );
    if (Option.isSome(result)) yield* settle(operation, attempt, result.value, false);
  });
  const worker = Effect.gen(function* () {
    yield* Queue.take(pending);
    const next = yield* claim;
    if (next) {
      yield* changed;
      yield* run(next.row, next.history);
      yield* wake;
    }
  }).pipe(Effect.forever);
  for (let i = 0; i < botConcurrency; i++) {
    yield* Effect.forkScoped(worker);
    yield* wake;
  }
  // Only the trusted reader may resolve external receipts. The panel never sees operation IDs.
  const complete = Effect.fn("BotTopics.complete")(function* (
    operation: string,
    attempt: number,
    result: Outcome,
  ) {
    return yield* settle(operation, attempt, result, true);
  });
  const outstanding = sql.withTransaction(
    Effect.gen(function* () {
      yield* authorize;
      return yield* sql<
        Pick<Row, "operation" | "attempt" | "messageId">
      >`SELECT operation,attempt,messageId
      FROM bot_topic_requests WHERE scope=${scope} AND status IN ('waiting','uncertain')`;
    }),
  );
  return {
    host: TopicHost.of({ request, version }),
    complete,
    outstanding,
    accept: followups.accept,
    checkDeadlines: followups.tick,
  };
});
