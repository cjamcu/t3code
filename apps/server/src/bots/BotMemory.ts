import {
  BotMemoryOrder,
  BotMemoryScope,
  BotPanelError,
  type BotMemoryEntry,
  type BotMemoryResult,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- keyed, scope-local suppression and replay tokens must be stable across restarts.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as BotAccess from "./BotAccess.ts";
import * as Search from "./BotMemorySearch.ts";

type Actor = BotAccess.Principal;
type Result<A> = Effect.Effect<A, BotPanelError>;
type Role = "read" | "write" | "none";
type Space = { slot: string; salt: string; epoch: number };
type Observation = {
  readonly sequence: number;
  readonly conversation: string;
  readonly source: string;
  readonly author: "owner" | "bot" | "external";
  readonly original: boolean;
  readonly text: string;
};
type Candidate = { key: string; value: string; count: number; expiresAt: number };
export class MemoryHost extends Context.Service<
  MemoryHost,
  {
    // A source is the verified owner action ID, never model-supplied evidence.
    readonly request: (
      who: Actor,
      order: BotMemoryOrder,
      source?: string,
    ) => Result<BotMemoryResult>;
    readonly recall: (who: Actor, query: string, scope?: string) => Result<string>;
    readonly snapshot: (
      who: Actor,
      query: string,
      scope?: string,
    ) => Result<{ context: string; validate: Result<void> }>;
    readonly turnSnapshot: (
      who: Actor,
      query: string,
    ) => Result<{ context: string; validate: Result<void> }>;
    // Only the trusted host has these capabilities. Neither is an agent operation.
    readonly grant: (who: Actor, scope: string, role: Role) => Result<void>;
    readonly evaluate: (who: Actor, event: Observation) => Result<Candidate | null>;
    // Basic mode only. The dedicated bot chat bound to a thread, on or off.
    readonly identify: (threadId: string) => Result<Actor | undefined>;
    // Only the profile can erase. MCP supplies its server-bound caller.
    readonly setBasic: (
      name: string,
      state: BasicState,
      caller?: Actor | ThreadId,
      expectedThreadId?: ThreadId | null,
    ) => Result<void>;
  }
>()("t3/bots/BotMemory/MemoryHost") {}

const unavailable = () => new BotPanelError({ message: "Memory unavailable." });
const changed = () => new BotPanelError({ message: "Memory changed. Refresh before editing." });
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isPanel = Schema.is(BotPanelError);
const toPanel = (error: unknown) => (isPanel(error) ? error : unavailable());
const fingerprint = (space: Space, purpose: string, data: unknown) =>
  NodeCrypto.createHmac("sha256", space.salt)
    .update(JSON.stringify([purpose, data]))
    .digest("hex");
const isScope = Schema.is(BotMemoryScope);
const isOrder = Schema.is(BotMemoryOrder);
const validSource = (s: string) => /^[a-zA-Z0-9_.:/-]{1,180}$/u.test(s);
const writable = (key: string, value: string) =>
  !/[\u0000-\u001f\u007f]/u.test(key + value) &&
  !/\b(?:contrasena|contraseña|clave privada|password|api[ _-]?key|bearer|token|cvv|pin|otorgar permisos|full access)\b|(?:\d[ -]?){13,19}/iu.test(
    Search.fold(key + " " + value),
  );

// "evaluation": the restricted evaluation profile (flags, grants, learning).
// "basic": per-bot facts in an ordinary installation. Its partitions
// never read evaluation data. A correction or forget erases the previous text.
export type Mode = "evaluation" | "basic";
// "default" turns memory on unless the user explicitly paused or erased it.
export type BasicState = "on" | "paused" | "erase" | "default";
export const basicOff = () =>
  new BotPanelError({
    message:
      "Basic memory is off for this bot. The user can enable it in the bot profile or ask here directly (e.g. “activa tu memoria” or “enable your memory”). Only on that direct request call t3_bot_update with basicMemory:true for this bot.",
  });

export const basicEnabled = (sql: SqlClient.SqlClient) =>
  sql`EXISTS (SELECT 1 FROM bot_basic_memory m WHERE m.name=b.name)
    AND NOT EXISTS (SELECT 1 FROM bot_basic_memory_paused x WHERE x.name=b.name)`;

// Use the current, unambiguous owner for configuration, profile display and access.
export const basicProfiles = (sql: SqlClient.SqlClient, environmentId: EnvironmentId) =>
  sql`FROM bot_thread_owners o JOIN bot_principals p ON p.botId=o.botId AND p.generation=o.generation
      JOIN bots b ON b.name=p.name AND b.threadId=o.threadId
      JOIN bot_identity i ON i.name=b.name AND i.dedicatedThreadId=o.threadId
      JOIN bot_realm r ON r.environmentId=${environmentId}
      WHERE NOT EXISTS (SELECT 1 FROM bots other WHERE other.threadId=o.threadId AND other.name<>b.name)`;

const basicSettings = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS bot_basic_memory(
    name TEXT PRIMARY KEY REFERENCES bots(name) ON DELETE CASCADE,enabledAt INTEGER NOT NULL)`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_basic_memory_paused(
    name TEXT PRIMARY KEY REFERENCES bots(name) ON DELETE CASCADE,pausedAt INTEGER NOT NULL,erased INTEGER NOT NULL DEFAULT 0)`;
  const [column] =
    yield* sql`SELECT 1 FROM pragma_table_info('bot_basic_memory_paused') WHERE name='erased'`;
  if (!column)
    yield* sql`ALTER TABLE bot_basic_memory_paused ADD COLUMN erased INTEGER NOT NULL DEFAULT 0`;
});

// Run inside the transaction that binds the chat, or once when the server opens the profile.
export const applyBasicDefaults = Effect.fn("BotMemory.applyBasicDefaults")(function* (
  sql: SqlClient.SqlClient,
  environmentId: EnvironmentId,
  threadId?: string,
) {
  yield* basicSettings(sql);
  const [spaces] = yield* sql`SELECT 1 FROM sqlite_master WHERE name='bot_memory_spaces'`;
  // Older versions could pause by removing the enabled row alone. A retained
  // partition without that row is not evidence of an unconfigured bot.
  yield* sql`INSERT OR IGNORE INTO bot_basic_memory(name,enabledAt)
    SELECT b.name,${yield* Clock.currentTimeMillis} ${basicProfiles(sql, environmentId)}
    ${threadId === undefined ? sql`` : sql`AND o.threadId=${threadId}`}
    AND NOT EXISTS (SELECT 1 FROM bot_basic_memory_paused x WHERE x.name=b.name)
    ${
      spaces
        ? sql`AND NOT EXISTS (SELECT 1 FROM bot_memory_spaces s
      WHERE s.boundary=json_array(r.environmentId,r.owner,'basic',p.botId))`
        : sql``
    }`;
});

export const open = Effect.fn("BotMemory.open")(function* (
  stateDir: string,
  environmentId: EnvironmentId,
  sharedSql?: SqlClient.SqlClient,
  mode: Mode = "evaluation",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(stateDir, "bots");
  const basic = mode === "basic";
  const enabled = Effect.gen(function* () {
    const restricted = yield* fs.exists(path.join(dir, "restrict-agents"));
    if (
      basic ? restricted : !restricted || !(yield* fs.exists(path.join(dir, "memory-evaluation")))
    )
      return yield* unavailable();
  });
  yield* enabled;
  const filename = path.join(dir, "bots.sqlite");
  if (!(yield* fs.exists(filename))) return yield* unavailable();
  // Reuse the host writer so memory and topic jobs queue through one Effect
  // semaphore instead of synchronously waiting on another SQLite transaction.
  const sql =
    sharedSql ??
    Context.get(yield* Layer.build(NodeSqliteClient.layer({ filename })), SqlClient.SqlClient);
  if (sharedSql) {
    const db = (yield* sql<{ name: string; file: string }>`PRAGMA database_list`).find(
      (row) => row.name === "main",
    );
    if (!db?.file || (yield* fs.realPath(db.file)) !== (yield* fs.realPath(filename)))
      return yield* unavailable();
  }
  const access = yield* BotAccess.make.pipe(Effect.provideService(SqlClient.SqlClient, sql));
  if (basic && !(yield* access.enroll(environmentId))) return yield* unavailable();
  const [realm] = yield* sql`SELECT 1 FROM bot_realm WHERE environmentId=${environmentId}`;
  if (!realm) return yield* unavailable();
  if (!sharedSql) yield* sql`PRAGMA busy_timeout=250`;
  yield* sql`PRAGMA foreign_keys=ON`;
  yield* sql`PRAGMA journal_mode=WAL`;
  yield* sql`PRAGMA secure_delete=ON`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`CREATE TABLE IF NOT EXISTS bot_memory_spaces(
      boundary TEXT PRIMARY KEY, slot TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
      salt TEXT NOT NULL DEFAULT (lower(hex(randomblob(32)))),epoch INTEGER NOT NULL DEFAULT 1)`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_memory_grants(
      slot TEXT NOT NULL REFERENCES bot_memory_spaces(slot), botId TEXT NOT NULL REFERENCES bot_principals(botId) ON DELETE CASCADE,
      generation INTEGER NOT NULL, revision INTEGER NOT NULL, role TEXT NOT NULL CHECK(role IN ('read','write')),
      PRIMARY KEY(slot,botId))`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_memory_keys(
      slot TEXT NOT NULL REFERENCES bot_memory_spaces(slot), norm TEXT NOT NULL, key TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))), head INTEGER NOT NULL,
      PRIMARY KEY(slot,norm))`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_memory_versions(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL REFERENCES bot_memory_keys(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,source TEXT NOT NULL,value TEXT NOT NULL,recordedAt INTEGER NOT NULL,
      validFrom INTEGER NOT NULL,validUntil INTEGER,UNIQUE(id,revision))`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_memory_receipts(
      slot TEXT NOT NULL,event TEXT NOT NULL,operation TEXT,id TEXT,revision INTEGER,PRIMARY KEY(slot,event))`;
      yield* sql`CREATE INDEX IF NOT EXISTS bot_memory_receipt_id ON bot_memory_receipts(id)`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_memory_suppressions(
      slot TEXT NOT NULL,token TEXT NOT NULL,PRIMARY KEY(slot,token))`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_memory_cursors(
      slot TEXT NOT NULL,stream TEXT NOT NULL,position INTEGER NOT NULL,PRIMARY KEY(slot,stream))`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_memory_votes(
      slot TEXT NOT NULL,event TEXT NOT NULL,stream TEXT NOT NULL,observedAt INTEGER NOT NULL,
      key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(slot,event))`;
      if (basic) yield* basicSettings(sql);
    }),
  );

  // Basic mode: the server-bound dedicated chat of a bot, paused or not. It is
  // checked again on every call, so a moved, deleted or disabled bot loses it.
  const dedicated = (threadId: string, on: boolean) =>
    sql<Actor>`SELECT r.owner,p.botId,p.generation,p.revision,b.name,b.threadId
      ${basicProfiles(sql, environmentId)} AND o.threadId=${threadId}
      ${on ? sql`AND ${basicEnabled(sql)}` : sql``}`.pipe(Effect.map((rows) => rows[0]));

  // Each access decision and its data run on the same transaction/snapshot.
  // A name, group, project, agent-provided scope or previous provider session
  // cannot grant membership. The realm and binding are checked even on replay.
  const verify = Effect.fnUntraced(function* (who: Actor) {
    yield* enabled;
    if (basic) {
      const current = yield* dedicated(who.threadId, true);
      if (
        !current ||
        current.owner !== who.owner ||
        current.botId !== who.botId ||
        current.name !== who.name
      )
        return yield* (yield* dedicated(who.threadId, false)) ? basicOff() : unavailable();
      return;
    }
    if (!BotAccess.matches(who, yield* access.resolve(environmentId, who.threadId)))
      return yield* unavailable();
  });
  const index = (space: Space) => sql("bot_memory_fts_" + space.slot);
  const partition = Effect.fnUntraced(function* (who: Actor, scope: string, create: boolean) {
    if (!isScope(scope) || (basic && scope !== "private")) return yield* unavailable();
    // A basic partition survives a new conversation of the same bot, never a new bot.
    const boundary = encode(
      basic
        ? [environmentId, who.owner, "basic", who.botId]
        : [
            environmentId,
            who.owner,
            scope,
            ...(scope === "private" ? [who.botId, who.generation] : []),
          ],
    );
    const [found] =
      yield* sql<Space>`SELECT slot,salt,epoch FROM bot_memory_spaces WHERE boundary=${boundary}`;
    if (found) return found;
    if (!create) return undefined;
    const [space] =
      yield* sql<Space>`INSERT INTO bot_memory_spaces(boundary) VALUES(${boundary}) RETURNING slot,salt,epoch`;
    if (!space) return yield* unavailable();
    // Independent BM25 vocabularies prevent another scope changing ranks or IDF.
    yield* sql`CREATE VIRTUAL TABLE ${index(space)} USING fts5(label,body,tokenize='unicode61 remove_diacritics 0')`;
    yield* sql`INSERT INTO ${index(space)}(${index(space)},rank) VALUES('secure-delete',1)`;
    return space;
  });
  const authorize = Effect.fnUntraced(function* (who: Actor, scope: string, write: boolean) {
    yield* verify(who);
    const space = yield* partition(who, scope, scope === "private" && write);
    if (scope === "private") return space;
    if (!space) return yield* unavailable();
    const [grant] = yield* sql<{
      role: Role;
    }>`SELECT role FROM bot_memory_grants WHERE slot=${space.slot}
      AND botId=${who.botId} AND generation=${who.generation} AND revision=${who.revision}`;
    if (!grant || (write && grant.role !== "write")) return yield* unavailable();
    return space;
  });
  const invalidate = (space: Space) =>
    sql`UPDATE bot_memory_spaces SET epoch=epoch+1 WHERE slot=${space.slot}`;
  const grant = Effect.fn("BotMemory.grant")(
    function* (who: Actor, scope: string, role: Role) {
      if (basic) return yield* unavailable();
      yield* verify(who);
      if (scope === "private") return yield* unavailable();
      const space = yield* partition(who, scope, role !== "none");
      if (!space) return;
      yield* sql`DELETE FROM bot_memory_grants WHERE slot=${space.slot} AND botId=${who.botId}`;
      if (role !== "none")
        yield* sql`INSERT INTO bot_memory_grants(slot,botId,generation,revision,role)
      VALUES(${space.slot},${who.botId},${who.generation},${who.revision},${role})`;
      yield* invalidate(space);
    },
    sql.withTransaction,
    Effect.mapError(toPanel),
  );

  // A correction supersedes the previous value at its effective start. An
  // expired replacement never silently reactivates an obsolete revision.
  const read = Effect.fnUntraced(function* (space: Space, scope: string, order: BotMemoryOrder) {
    const at = order.asOf ?? (yield* Clock.currentTimeMillis);
    const norm = order.key && Search.canonicalKey(order.key);
    const search = order.kind === "search";
    const history =
      order.kind === "history" || (order.kind === "get" && order.revision !== undefined);
    if (!search && !norm) return [];
    const terms = search && order.query ? Search.matchTerms(order.query) : null;
    if (search && order.query && !terms) return [];
    const table = index(space);
    const exact = Search.canonicalKey(order.query ?? "");
    const limit = search || history ? (order.limit ?? 10) : 1;
    return yield* sql<BotMemoryEntry>`SELECT k.id,${scope} AS scope,k.key,v.value,v.revision,
      v.source,v.recordedAt,v.validFrom,
      (SELECT min(untilAt) FROM (
        SELECT v.validUntil AS untilAt
        UNION ALL SELECT max(v.validFrom, later.validFrom) FROM bot_memory_versions later
          WHERE later.id=v.id AND later.revision>v.revision
      )) AS validUntil
      FROM bot_memory_keys k JOIN bot_memory_versions v ON k.id=v.id
      ${terms ? sql`JOIN ${table} ON ${table}.rowid=v.seq` : sql``}
      WHERE k.slot=${space.slot}
      ${norm ? sql`AND k.norm=${norm}` : sql``}
      ${terms ? sql`AND ${table} MATCH ${terms}` : sql``}
      ${
        history
          ? order.revision === undefined
            ? sql``
            : sql`AND v.revision=${order.revision}`
          : sql`AND v.revision=(SELECT x.revision FROM bot_memory_versions x WHERE x.id=k.id AND x.validFrom<=${at}
          ORDER BY x.revision DESC LIMIT 1) AND (v.validUntil IS NULL OR v.validUntil>${at})`
      }
      ORDER BY ${terms ? sql`(k.norm=${exact}) DESC,bm25(${table},5,1),` : sql``}
        v.recordedAt DESC,v.revision DESC,k.id LIMIT ${limit}`;
  });

  const write = Effect.fn("BotMemory.write")(
    function* (
      who: Actor,
      order: BotMemoryOrder,
      source?: string,
    ): Effect.fn.Return<BotMemoryResult, unknown> {
      if (!isOrder(order)) return yield* unavailable();
      if (
        basic &&
        (order.kind === "history" ||
          order.kind === "revert" ||
          order.revision !== undefined ||
          order.asOf !== undefined ||
          order.validFrom !== undefined ||
          order.validUntil !== undefined)
      )
        return yield* unavailable();
      const scope = order.scope ?? "private";
      const write = order.kind !== "get" && order.kind !== "history" && order.kind !== "search";
      if (write && (!source || !validSource(source))) return yield* unavailable();
      const space = yield* authorize(who, scope, write);
      if (!space) return { entries: [] };
      if (!write) return { entries: yield* read(space, scope, order) };
      if (!source || !order.key) return yield* unavailable();
      const norm = Search.canonicalKey(order.key);
      const event = fingerprint(space, "event", [who.botId, source]);
      const operation = fingerprint(space, "order", [
        order.kind,
        norm,
        order.value,
        order.expectedRevision,
        order.revision,
        order.validFrom,
        order.validUntil,
      ]);
      const [prior] = yield* sql<{
        operation: string | null;
        revision: number | null;
        id: string | null;
      }>`SELECT operation,revision,id
      FROM bot_memory_receipts WHERE slot=${space.slot} AND event=${event}`;
      if (prior) {
        if (prior.operation !== operation) return yield* changed();
        if (prior.revision === null) return { entries: [], forgotten: true };
        // A replay cannot restore or re-emit an obsolete value.
        return { entries: yield* read(space, scope, { kind: "get", key: order.key }) };
      }
      const [previous] = yield* sql<{
        id: string;
        head: number;
      }>`SELECT id,head FROM bot_memory_keys WHERE slot=${space.slot} AND norm=${norm}`;
      if (
        order.kind === "save"
          ? !!previous || (order.expectedRevision ?? 0) !== 0
          : !previous || previous.head !== order.expectedRevision
      )
        return yield* changed();
      const receipt = (
        id: string | null,
        revision: number | null,
      ) => sql`INSERT INTO bot_memory_receipts(slot,event,operation,id,revision)
        VALUES(${space.slot},${event},${operation},${id},${revision})`;
      if (order.kind === "forget" && previous) {
        yield* sql`DELETE FROM ${index(space)} WHERE rowid IN (SELECT seq FROM bot_memory_versions WHERE id=${previous.id})`;
        yield* sql`UPDATE bot_memory_receipts SET operation=NULL,id=NULL,revision=NULL WHERE id=${previous.id}`;
        yield* sql`DELETE FROM bot_memory_keys WHERE id=${previous.id}`;
        yield* sql`DELETE FROM bot_memory_votes WHERE slot=${space.slot} AND key=${norm}`;
        yield* sql`INSERT OR IGNORE INTO bot_memory_suppressions(slot,token) VALUES(${space.slot},${fingerprint(space, "exclude", norm)})`;
        yield* receipt(null, null);
        yield* invalidate(space);
        return { entries: [], forgotten: true };
      }
      const now = yield* Clock.currentTimeMillis;
      const start = order.validFrom ?? now;
      if (order.validUntil !== undefined && order.validUntil <= start) return yield* unavailable();
      let value = order.value;
      if (order.kind === "revert") {
        if (!previous || !order.revision || order.revision >= previous.head || value)
          return yield* unavailable();
        const [target] = yield* sql<{
          value: string;
        }>`SELECT value FROM bot_memory_versions WHERE id=${previous.id} AND revision=${order.revision}`;
        value = target?.value;
      }
      if (
        !value ||
        !writable(order.key, value) ||
        (scope === "global" && !Search.allowedPreference(norm, value))
      )
        return yield* unavailable();
      if (previous && order.kind === "correct") {
        const [current] = yield* read(space, scope, {
          kind: "get",
          key: order.key,
          revision: previous.head,
        });
        if (
          current &&
          current.value === value &&
          current.validUntil === (order.validUntil ?? null) &&
          (current.validFrom === start ||
            (order.validFrom === undefined &&
              current.validFrom <= now &&
              current.validUntil === null))
        ) {
          // Additional evidence is idempotent, not a new effective version.
          yield* receipt(previous.id, current.revision);
          return { entries: [current] };
        }
      }
      const revision = (previous?.head ?? 0) + 1;
      const [row] = yield* sql<{ id: string }>`INSERT INTO bot_memory_keys(slot,norm,key,head)
        VALUES(${space.slot},${norm},${order.key},${revision}) ON CONFLICT(slot,norm)
        DO UPDATE SET head=excluded.head WHERE head=excluded.head-1 RETURNING id`;
      if (!row) return yield* changed();
      const [version] = yield* sql<{
        seq: number;
      }>`INSERT INTO bot_memory_versions(id,revision,value,source,recordedAt,validFrom,validUntil)
      VALUES(${row.id},${revision},${value},${scope === "private" ? source : event.slice(0, 32)},${now},${start},${order.validUntil ?? null}) RETURNING seq`;
      if (!version) return yield* unavailable();
      yield* sql`INSERT INTO ${index(space)}(rowid,label,body)
      VALUES(${version.seq},${Search.indexText(order.key)},${Search.indexText(value)})`;
      if (basic) {
        // A correction replaces the fact. The previous text is erased, not hidden.
        yield* sql`DELETE FROM ${index(space)} WHERE rowid IN (SELECT seq FROM bot_memory_versions
          WHERE id=${row.id} AND revision<${revision})`;
        yield* sql`DELETE FROM bot_memory_versions WHERE id=${row.id} AND revision<${revision}`;
      }
      yield* receipt(row.id, revision);
      yield* invalidate(space);
      return { entries: yield* read(space, scope, { kind: "get", key: order.key, revision }) };
    },
    sql.withTransaction,
    Effect.mapError(toPanel),
  );
  // Zeroed pages reach the main file only at a checkpoint. Best effort: a
  // long reader elsewhere can delay it until the next automatic checkpoint.
  const checkpoint = sql`PRAGMA wal_checkpoint(TRUNCATE)`.pipe(Effect.ignore);
  const request = (who: Actor, order: BotMemoryOrder, source?: string) =>
    basic && (order.kind === "correct" || order.kind === "forget")
      ? write(who, order, source).pipe(Effect.tap(() => checkpoint))
      : write(who, order, source);

  // The host alone can request a combined turn. Enumerate authorized partitions
  // before matching terms, with one budget and one set of revocation fences.
  const capture = Effect.fnUntraced(
    function* (who: Actor, query: string, scope: string | null) {
      if (basic && scope === null) return yield* unavailable();
      const scopes: string[] = [scope ?? "private"];
      if (scope === null) {
        yield* verify(who);
        const shared = yield* sql<{ scope: string }>`SELECT json_extract(s.boundary,'$[2]') AS scope
          FROM bot_memory_grants g JOIN bot_memory_spaces s ON g.slot=s.slot
          WHERE g.botId=${who.botId} AND g.generation=${who.generation} AND g.revision=${who.revision}
          AND json_extract(s.boundary,'$[0]')=${environmentId} AND json_extract(s.boundary,'$[1]')=${who.owner}
          ORDER BY scope='global',scope`;
        for (const row of shared) scopes.push(row.scope);
      }
      const epochs: Array<[string, number | undefined]> = [];
      const facts = new Map<string, BotMemoryEntry | null>();
      for (const current of scopes) {
        const space = yield* authorize(who, current, false);
        epochs.push([current, space?.epoch]);
        if (!space || query.length > 500 || !query.trim()) continue;
        const entries = yield* read(space, current, { kind: "search", query, limit: 6 });
        for (const entry of entries) {
          const key = Search.canonicalKey(entry.key);
          const previous = facts.get(key);
          if (previous === undefined) facts.set(key, entry);
          // No implicit authority between unrelated scopes.
          else if (previous?.value !== entry.value) facts.set(key, null);
        }
      }
      return {
        context: Search.context([...facts.values()].filter((e) => e !== null)),
        epoch: encode(epochs),
      };
    },
    sql.withTransaction,
    Effect.mapError(toPanel),
  );
  const snapshot = Effect.fn("BotMemory.snapshot")(function* (
    who: Actor,
    query: string,
    scope: string | null = "private",
  ) {
    const before = yield* capture(who, query, scope);
    const validate = Effect.gen(function* () {
      const current = yield* capture(who, query, scope);
      if (before.epoch !== current.epoch || before.context !== current.context)
        return yield* changed();
    });
    return { context: before.context, validate };
  });
  const recall = Effect.fn("BotMemory.recall")(function* (
    who: Actor,
    query: string,
    scope = "private",
  ) {
    return (yield* capture(who, query, scope)).context;
  });

  // Evaluation only: consume an ordered stream of verified final messages.
  // Store neither the transcript nor the inference as an effective preference.
  const evaluate = Effect.fn("BotMemory.evaluate")(
    function* (who: Actor, event: Observation) {
      if (
        basic ||
        !Number.isSafeInteger(event.sequence) ||
        event.sequence < 1 ||
        !validSource(event.source) ||
        !validSource(event.conversation)
      )
        return yield* unavailable();
      const space = yield* authorize(who, "private", true);
      if (!space) return yield* unavailable();
      const stream = fingerprint(space, "stream", event.conversation);
      const source = fingerprint(space, "decision", event.source);
      const updated = yield* sql`INSERT INTO bot_memory_cursors(slot,stream,position)
      VALUES(${space.slot},${stream},${event.sequence}) ON CONFLICT(slot,stream)
      DO UPDATE SET position=excluded.position WHERE position<excluded.position RETURNING position`;
      if (!updated.length || event.author !== "owner" || !event.original || event.text.length > 120)
        return null;
      const choice =
        /^(?:prefiero|responde(?:me)? en|mejor en) (?:una? )?(lista|tabla|parrafos|vi[nñ]etas|espa[nñ]ol|ingles|portugues|frances)[.!]?$/u.exec(
          Search.fold(event.text),
        );
      const value = choice?.[1];
      if (!value) return null;
      const key = Search.allowedPreference("idioma", value) ? "idioma" : "formato";
      const blocked =
        yield* sql`SELECT 1 FROM bot_memory_suppressions WHERE slot=${space.slot} AND token=${fingerprint(space, "exclude", key)}
      UNION ALL SELECT 1 FROM bot_memory_keys WHERE slot=${space.slot} AND norm=${key}`;
      if (blocked.length) return null;
      const now = yield* Clock.currentTimeMillis;
      const day = 86_400_000;
      const windowMs = 30 * day;
      yield* sql`DELETE FROM bot_memory_votes WHERE slot=${space.slot} AND observedAt<=${now - windowMs}`;
      const inserted =
        yield* sql`INSERT OR IGNORE INTO bot_memory_votes(slot,event,stream,observedAt,key,value)
      VALUES(${space.slot},${source},${stream},${now},${key},${value}) RETURNING 1`;
      if (!inserted.length) return null;
      const [candidate] = yield* sql<{
        count: number;
        oldest: number;
      }>`SELECT count(*) AS count,min(observedAt) AS oldest FROM bot_memory_votes
      WHERE slot=${space.slot} AND key=${key} HAVING count(*)>=3 AND count(DISTINCT value)=1
      AND (count(DISTINCT stream)>=2 OR count(DISTINCT ((observedAt-18000000)/86400000))>=2)`;
      return candidate
        ? { key, value, count: candidate.count, expiresAt: candidate.oldest + windowMs }
        : null;
    },
    sql.withTransaction,
    Effect.mapError(toPanel),
  );
  // Erase whole basic partitions: one bot's, or those of bots that no longer exist.
  const purge = Effect.fn("BotMemory.purge")(function* (botId: string | null) {
    const spaces = yield* sql<Space>`SELECT slot,salt,epoch FROM bot_memory_spaces
        WHERE json_extract(boundary,'$[0]')=${environmentId} AND json_extract(boundary,'$[2]')='basic'
        AND ${
          botId === null
            ? sql`json_extract(boundary,'$[3]') NOT IN (SELECT botId FROM bot_principals)`
            : sql`json_extract(boundary,'$[3]')=${botId}`
        }`;
    for (const space of spaces) {
      yield* sql`DELETE FROM bot_memory_keys WHERE slot=${space.slot}`;
      for (const table of [
        "bot_memory_receipts",
        "bot_memory_suppressions",
        "bot_memory_cursors",
        "bot_memory_votes",
        "bot_memory_grants",
      ])
        yield* sql`DELETE FROM ${sql(table)} WHERE slot=${space.slot}`;
      yield* sql`DROP TABLE IF EXISTS ${index(space)}`;
      yield* sql`DELETE FROM bot_memory_spaces WHERE slot=${space.slot}`;
    }
  });
  if (basic) yield* sql.withTransaction(purge(null));
  const identify = Effect.fn("BotMemory.identify")(function* (threadId: string) {
    if (!basic) return yield* unavailable();
    yield* enabled;
    return yield* dedicated(threadId, false);
  }, Effect.mapError(toPanel));
  const setBasic = Effect.fn("BotMemory.setBasic")(
    function* (
      name: string,
      state: BasicState,
      caller?: Actor | ThreadId,
      expectedThreadId?: ThreadId | null,
    ) {
      if (!basic) return yield* unavailable();
      yield* enabled;
      // A stale or missing bot credential must not turn a dedicated thread into
      // a normal chat. Check ownership in the transaction that writes the flag.
      if (caller && state === "erase") return yield* unavailable();
      if (typeof caller === "string") {
        const [owned] = yield* sql`SELECT 1 FROM bot_thread_owners WHERE threadId=${caller}`;
        if (owned) return yield* unavailable();
      } else if (
        caller &&
        (state !== "on" ||
          caller.name !== name ||
          !BotAccess.matches(caller, yield* dedicated(caller.threadId, false)))
      ) {
        return yield* unavailable();
      }
      const [principal] = yield* sql<{ botId: string; threadId: string }>`SELECT p.botId,b.threadId
        ${basicProfiles(sql, environmentId)} AND b.name=${name}`;
      if (!principal || (expectedThreadId !== undefined && principal.threadId !== expectedThreadId))
        return yield* unavailable();
      const now = yield* Clock.currentTimeMillis;
      if (state === "default") {
        yield* applyBasicDefaults(sql, environmentId, principal.threadId);
      } else if (state === "on") {
        yield* sql`DELETE FROM bot_basic_memory_paused WHERE name=${name}`;
        yield* sql`INSERT OR IGNORE INTO bot_basic_memory(name,enabledAt) VALUES(${name},${now})`;
      } else {
        yield* sql`DELETE FROM bot_basic_memory WHERE name=${name}`;
        yield* sql`INSERT OR REPLACE INTO bot_basic_memory_paused(name,pausedAt,erased) VALUES(${name},${now},${state === "erase" ? 1 : 0})`;
        if (state === "erase") yield* purge(principal.botId);
      }
    },
    sql.withTransaction,
    Effect.tap(() => checkpoint),
    Effect.mapError(toPanel),
  );
  return MemoryHost.of({
    identify,
    setBasic,
    request,
    recall,
    snapshot,
    turnSnapshot: Effect.fn("MemoryHost.turnSnapshot")((who: Actor, query: string) =>
      snapshot(who, query, null),
    ),
    grant,
    evaluate,
  });
}, Effect.mapError(toPanel));
