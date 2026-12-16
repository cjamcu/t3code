import { DEFAULT_BOT_POLL_SECONDS, BotWatch, type BotWatchChange } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

type Seconds = NonNullable<BotWatch["pollIntervalSeconds"]>;
export type WatchRow = {
  id: string;
  name: string;
  threadId: string;
  server: string;
  instruction: string;
  resource: string | null;
  autoRoute?: number;
  semanticRouting?: number;
  routedBy?: string;
  polling: number;
  pollIntervalSeconds: Seconds;
  effectivePollIntervalSeconds: Seconds | null;
  paused: number;
  disabled: number;
  goal: string;
  binding: string | null;
  account: string | null;
  status: string;
  updatedAt: number;
  version: string | null;
  feed: string | null;
  choices: string;
};
type State = Pick<
  BotWatch,
  "status" | "version" | "feed" | "choices" | "effectivePollIntervalSeconds"
>;
const choicesJson = Schema.fromJsonString(BotWatch.fields.choices);
const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decode = Schema.decodeUnknownSync(choicesJson);
const encode = Schema.encodeSync(choicesJson);

export const makeWatchStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_watches (
    id TEXT UNIQUE DEFAULT (lower(hex(randomblob(16)))),
    name TEXT REFERENCES bots(name) ON DELETE CASCADE, threadId TEXT NOT NULL,
    server TEXT NOT NULL, instruction TEXT NOT NULL, resource TEXT,
    polling INTEGER NOT NULL, paused INTEGER DEFAULT 0, binding TEXT, account TEXT,
    status TEXT DEFAULT 'pending', updatedAt INTEGER DEFAULT 0, version TEXT, feed TEXT,
    choices TEXT DEFAULT '[]', PRIMARY KEY(name,server))`;
  // One coordinator per selected resource. Its watch owns the grant, not the specialists.
  yield* sql`CREATE TABLE IF NOT EXISTS bot_auto_routes (
    name TEXT NOT NULL, server TEXT NOT NULL, resource TEXT NOT NULL,
    PRIMARY KEY(server,resource), UNIQUE(name,server),
    FOREIGN KEY(name,server) REFERENCES bot_watches(name,server) ON DELETE CASCADE)`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_semantic_routes (
    name TEXT NOT NULL, server TEXT NOT NULL, PRIMARY KEY(name,server),
    FOREIGN KEY(name,server) REFERENCES bot_auto_routes(name,server) ON DELETE CASCADE)`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_mail_threads (
    scope TEXT NOT NULL, conversation TEXT NOT NULL, name TEXT NOT NULL, episode TEXT NOT NULL, threadId TEXT NOT NULL,
    PRIMARY KEY(scope,conversation),
    FOREIGN KEY(name,episode) REFERENCES bot_cases(name,episode) ON DELETE CASCADE)`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_watch_intervals (
    name TEXT NOT NULL, server TEXT NOT NULL, seconds INTEGER NOT NULL, effective INTEGER,
    PRIMARY KEY(name,server), FOREIGN KEY(name,server) REFERENCES bot_watches(name,server) ON DELETE CASCADE)`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_poll_times(scope TEXT PRIMARY KEY, lastRead INTEGER NOT NULL)`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_event_receipts (
    scope TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY(scope,event))`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_feed_state (
    scope TEXT PRIMARY KEY, cursor TEXT)`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_event_context (
    name TEXT REFERENCES bots(name) ON DELETE CASCADE, episode TEXT, evidence TEXT NOT NULL,
    PRIMARY KEY(name,episode))`;

  // Watches already polling before intervals were configurable keep their one-minute cadence.
  const rows = (name?: string) => sql<WatchRow>`SELECT w.*,b.paused AS disabled,b.goal,
    EXISTS(SELECT 1 FROM bot_auto_routes r WHERE r.name=w.name AND r.server=w.server AND r.resource=w.resource) AS autoRoute,
    EXISTS(SELECT 1 FROM bot_semantic_routes s WHERE s.name=w.name AND s.server=w.server) AS semanticRouting,
    coalesce(i.seconds,CASE WHEN w.polling=1 THEN 60 ELSE ${DEFAULT_BOT_POLL_SECONDS} END) AS pollIntervalSeconds,
    i.effective AS effectivePollIntervalSeconds FROM bot_watches w
    LEFT JOIN bot_watch_intervals i ON i.name=w.name AND i.server=w.server
    JOIN bots b ON b.name=w.name AND b.threadId=w.threadId
    WHERE (${name ?? null} IS NULL OR w.name=${name ?? null}) ORDER BY w.name,w.server`;
  const list = Effect.fn("WatchStore.list")(function* (name?: string) {
    const now = yield* Clock.currentTimeMillis;
    return (yield* rows(name)).map((w): BotWatch => ({
      name: w.name,
      server: w.server,
      instruction: w.instruction,
      resource: w.resource,
      ...(w.autoRoute ? { autoRoute: true } : {}),
      ...(w.semanticRouting ? { semanticRouting: true } : {}),
      polling: !!w.polling,
      pollIntervalSeconds: w.pollIntervalSeconds,
      ...(w.status === "polling" &&
      !w.paused &&
      !w.disabled &&
      w.effectivePollIntervalSeconds &&
      now - w.updatedAt <= 90000
        ? { effectivePollIntervalSeconds: w.effectivePollIntervalSeconds }
        : {}),
      paused: !!w.paused,
      version: w.version,
      feed: w.feed,
      choices: decode(w.choices),
      updatedAt: w.updatedAt,
      status:
        w.paused || w.disabled
          ? "paused"
          : w.updatedAt && now - w.updatedAt > 90000
            ? "stale"
            : w.status,
    }));
  });
  const change = Effect.fn("WatchStore.change")(function* (c: BotWatchChange) {
    if (c.operation === "interval" || c.operation === "save") {
      const [existing] = yield* sql<{
        polling: number;
      }>`SELECT polling FROM bot_watches WHERE name=${c.name} AND server=${c.server}`;
      if (c.operation === "interval" && (!existing || c.pollIntervalSeconds === undefined))
        return false;
      if (c.operation === "save") {
        const instruction =
          c.instruction ??
          (c.autoRoute
            ? "Review unmatched events, alert only when relevant and ask if a decision is needed. Read only."
            : undefined);
        if (!instruction || (c.semanticRouting && !c.autoRoute)) return false;
        if (c.autoRoute) {
          if (!c.resource) return false;
          const [owner] =
            yield* sql`SELECT 1 FROM bot_profiles WHERE name=${c.name} AND threadId=${c.threadId} AND dedicated=1`;
          const [other] =
            yield* sql`SELECT 1 FROM bot_auto_routes WHERE server=${c.server} AND resource=${c.resource} AND name<>${c.name}`;
          if (!owner || other) return false;
        }
        yield* sql`INSERT INTO bot_watches(name,threadId,server,instruction,resource,polling)
        VALUES(${c.name},${c.threadId},${c.server},${instruction},${c.resource ?? null},${c.polling ? 1 : 0})
        ON CONFLICT(name,server) DO UPDATE SET instruction=excluded.instruction,
        resource=excluded.resource,polling=excluded.polling,id=lower(hex(randomblob(16))),
        status='pending',updatedAt=0,version=NULL,feed=NULL,choices='[]'`;
        yield* sql`DELETE FROM bot_auto_routes WHERE name=${c.name} AND server=${c.server}`;
        if (c.autoRoute && c.resource)
          yield* sql`INSERT INTO bot_auto_routes(name,server,resource) VALUES(${c.name},${c.server},${c.resource})`;
        if (c.semanticRouting)
          yield* sql`INSERT INTO bot_semantic_routes(name,server) VALUES(${c.name},${c.server})`;
      }
      const seconds = c.pollIntervalSeconds ?? (existing?.polling ? 60 : DEFAULT_BOT_POLL_SECONDS);
      yield* sql`INSERT INTO bot_watch_intervals(name,server,seconds) VALUES(${c.name},${c.server},${seconds})
        ON CONFLICT(name,server) DO UPDATE SET seconds=coalesce(${c.pollIntervalSeconds ?? null},seconds),effective=NULL`;
      return true;
    }
    const changed =
      c.operation === "remove"
        ? yield* sql`DELETE FROM bot_watches WHERE name=${c.name} AND server=${c.server} RETURNING id`
        : yield* sql`UPDATE bot_watches SET paused=${c.operation === "pause" ? 1 : 0},status='pending',updatedAt=0,
        id=lower(hex(randomblob(16))) WHERE name=${c.name} AND server=${c.server} RETURNING id`;
    return changed.length > 0;
  }, sql.withTransaction);
  const report = Effect.fn("WatchStore.report")(function* (
    w: WatchRow,
    state: State,
    binding?: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const choices = encode(state.choices);
    if (w.effectivePollIntervalSeconds !== (state.effectivePollIntervalSeconds ?? null)) {
      yield* sql`INSERT INTO bot_watch_intervals(name,server,seconds,effective)
        SELECT name,server,${w.pollIntervalSeconds},${state.effectivePollIntervalSeconds ?? null} FROM bot_watches WHERE id=${w.id}
        ON CONFLICT(name,server) DO UPDATE SET effective=excluded.effective`;
    }
    if (
      w.status === state.status &&
      w.feed === state.feed &&
      w.version === state.version &&
      w.choices === choices &&
      now - w.updatedAt < 30000 &&
      (!binding || w.binding === binding)
    )
      return;
    yield* sql`UPDATE bot_watches SET status=${state.status},updatedAt=${now},version=${state.version},
      feed=${state.feed},choices=${choices},binding=coalesce(binding,${binding ?? null}) WHERE id=${w.id}`;
  });
  const pin = Effect.fn("WatchStore.pin")(function* (
    watch: WatchRow,
    binding: string,
    account: string,
  ) {
    const found = yield* sql`UPDATE bot_watches SET binding=${binding},account=${account}
      WHERE id=${watch.id} AND paused=0 AND (binding IS NULL OR binding=${binding})
      AND (account IS NULL OR account=${account})
      AND EXISTS (SELECT 1 FROM bots WHERE name=${watch.name} AND threadId=${watch.threadId} AND paused=0)
      RETURNING id`;
    return found.length === 1;
  });
  const lastPoll = Effect.fn("WatchStore.lastPoll")(function* (scope: string) {
    const [row] = yield* sql<{
      lastRead: number;
    }>`SELECT lastRead FROM bot_poll_times WHERE scope=${scope}`;
    return row?.lastRead ?? -Infinity;
  });
  const markPoll = (
    scope: string,
    now: number,
  ) => sql`INSERT INTO bot_poll_times VALUES(${scope},${now})
    ON CONFLICT(scope) DO UPDATE SET lastRead=excluded.lastRead`;
  const checkpoint = (scope: string) =>
    sql<{ cursor: string | null }>`SELECT cursor FROM bot_feed_state WHERE scope=${scope}`;
  const advance = (
    scope: string,
    cursor: string | null,
  ) => sql`INSERT INTO bot_feed_state VALUES(${scope},${cursor})
    ON CONFLICT(scope) DO UPDATE SET cursor=excluded.cursor`;
  // Compare a snapshot in one read. Each recipient claims a matching
  // event, in the same transaction as its case, so a crash cannot drop it.
  const unseen = Effect.fn("WatchStore.unseen")(function* (scope: string, ids: readonly string[]) {
    const rows = yield* sql<{
      id: string;
    }>`SELECT value AS id FROM json_each(${encodeIds(ids)}) AS incoming
      WHERE NOT EXISTS (SELECT 1 FROM bot_event_receipts WHERE scope=${scope} AND event=incoming.value)`;
    return new Set(rows.map((row) => row.id));
  });
  const skip = (
    scope: string,
    ids: readonly string[],
  ) => sql`INSERT OR IGNORE INTO bot_event_receipts
    SELECT ${scope},value FROM json_each(${encodeIds(ids)})`;
  const take = Effect.fn("WatchStore.take")(function* (scope: string, event: string) {
    const added =
      yield* sql`INSERT OR IGNORE INTO bot_event_receipts VALUES(${scope},${event}) RETURNING event`;
    return added.length > 0;
  });
  // A bot with its own rule (including a paused rule or another account) never
  // inherits wider access. Only fetch the profile fields needed for routing.
  const specialists = (owner: WatchRow) => sql<{
    name: string;
    threadId: string;
    goal: string;
    groupName: string | null;
  }>`
    SELECT p.name,p.threadId,p.goal,p.groupName FROM bot_profiles p
    WHERE p.dedicated=1 AND p.paused=0 AND p.threadId IS NOT NULL AND p.name<>${owner.name}
    AND NOT EXISTS (SELECT 1 FROM bot_watches w WHERE w.name=p.name AND w.server=${owner.server})`;
  const rememberThread = (
    scope: string,
    conversation: string,
    watch: WatchRow,
    episode: string,
  ) => sql`
    INSERT INTO bot_mail_threads(scope,conversation,name,episode,threadId)
    VALUES(${scope},${conversation},${watch.name},${episode},${watch.threadId})
    ON CONFLICT(scope,conversation) DO UPDATE SET name=excluded.name,episode=excluded.episode,threadId=excluded.threadId`;
  const openThreads = (scope: string, conversations: readonly string[]) => sql<{
    conversation: string;
    threadId: string;
  }>`
    SELECT t.conversation,t.threadId FROM bot_mail_threads t JOIN bot_cases c USING(name,episode)
    JOIN bots b ON b.name=t.name AND b.threadId=t.threadId
    WHERE t.scope=${scope} AND t.conversation IN (SELECT value FROM json_each(${encodeIds(conversations)}))
    AND c.status='sent' AND b.paused=0`;
  const record = Effect.fn("WatchStore.record")(function* (
    watch: WatchRow,
    episode: string,
    evidence: string,
  ) {
    // Recheck the coordinator grant and destination in the receipt transaction.
    const written =
      yield* sql`INSERT INTO bot_event_context SELECT ${watch.name},${episode},${evidence}
      FROM bot_watches w JOIN bots b ON b.name=w.name AND b.threadId=w.threadId
      WHERE w.id=${watch.id} AND w.paused=0 AND b.paused=0 AND w.name=${watch.routedBy ?? watch.name}
      AND (w.name=${watch.name} OR (
        EXISTS (SELECT 1 FROM bot_auto_routes r WHERE r.name=w.name AND r.server=w.server AND r.resource=w.resource)
        AND EXISTS (SELECT 1 FROM bot_profiles p WHERE p.name=${watch.name} AND p.dedicated=1 AND p.threadId=${watch.threadId})
        AND NOT EXISTS (SELECT 1 FROM bot_watches own WHERE own.name=${watch.name} AND own.server=w.server)
      )) RETURNING name`;
    return written.length > 0;
  });
  return {
    rows,
    specialists,
    rememberThread,
    openThreads,
    list,
    change,
    pin,
    report,
    lastPoll,
    markPoll,
    checkpoint,
    advance,
    unseen,
    skip,
    take,
    record,
  };
});
