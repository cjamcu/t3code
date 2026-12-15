import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

// One owner per local profile. The realm survives a restart, not a new profile.
// Names, visual groups and the shared project are never authorization keys.
export type Principal = {
  readonly owner: string;
  readonly botId: string;
  readonly generation: number;
  readonly revision: number;
  readonly name: string;
  readonly threadId: string;
};
export type Resolve = (threadId: ThreadId) => Effect.Effect<Principal | undefined>;

export const restricted = Effect.fn("BotAccess.restricted")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Host deployment decision. Neither bot tools nor thread settings can change it.
  return yield* fs.exists(path.join(stateDir, "bots", "restrict-agents"));
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [installed] =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='bot_principal_rotate'`;
  if (!installed)
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`CREATE TABLE IF NOT EXISTS bot_realm (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    owner TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))), environmentId TEXT)`;
        yield* sql`INSERT INTO bot_realm(singleton) SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM bot_realm)`;
        yield* sql`CREATE TABLE IF NOT EXISTS bot_principals (
    name TEXT PRIMARY KEY REFERENCES bots(name) ON DELETE CASCADE,
    botId TEXT UNIQUE NOT NULL DEFAULT (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||
    '-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',(random() & 3)+1,1)||
    substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
    generation INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1)`;
        // Keep only opaque ownership after removal. A recycled thread must not inherit a new bot's grants.
        yield* sql`CREATE TABLE IF NOT EXISTS bot_thread_owners (
    threadId TEXT PRIMARY KEY, botId TEXT NOT NULL, generation INTEGER NOT NULL)`;
        yield* sql`CREATE TRIGGER IF NOT EXISTS bot_principal_create AFTER INSERT ON bots BEGIN
    INSERT INTO bot_principals(name) VALUES(NEW.name);
  END`;
        yield* sql`CREATE TRIGGER IF NOT EXISTS bot_principal_rotate AFTER UPDATE OF threadId,paused ON bots
    WHEN OLD.threadId IS NOT NEW.threadId OR OLD.paused<>NEW.paused BEGIN
    UPDATE bot_principals SET generation=generation+(OLD.threadId IS NOT NEW.threadId),
      revision=revision+1 WHERE name=NEW.name;
    INSERT OR IGNORE INTO bot_thread_owners(threadId,botId,generation)
      SELECT NEW.threadId,p.botId,p.generation FROM bot_principals p JOIN bot_identity i USING(name)
      WHERE p.name=NEW.name AND i.dedicatedThreadId=NEW.threadId;
  END`;
        // Backfill only the first time this schema is installed, including older CLI profiles.
        yield* sql`INSERT OR IGNORE INTO bot_principals(name)
    SELECT name FROM bots WHERE name NOT IN (SELECT name FROM bot_principals)`;
        yield* sql`INSERT OR IGNORE INTO bot_thread_owners(threadId,botId,generation)
    SELECT i.dedicatedThreadId,p.botId,p.generation FROM bot_identity i JOIN bot_principals p USING(name)
    WHERE i.dedicatedThreadId IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM bot_thread_owners o WHERE o.threadId=i.dedicatedThreadId)`;
      }),
    );
  const enroll = Effect.fn("BotAccess.enroll")(function* (environmentId: EnvironmentId) {
    yield* sql`UPDATE bot_realm SET environmentId=${environmentId} WHERE environmentId IS NULL`;
    const [realm] = yield* sql`SELECT 1 FROM bot_realm WHERE environmentId=${environmentId}`;
    return !!realm;
  }, sql.withTransaction);
  const resolve = Effect.fn("BotAccess.resolve")(function* (
    environmentId: EnvironmentId,
    threadId: string,
  ) {
    const [principal] =
      yield* sql<Principal>`SELECT r.owner,p.botId,p.generation,p.revision,b.name,b.threadId
      FROM bot_thread_owners o JOIN bot_principals p ON p.botId=o.botId AND p.generation=o.generation
      JOIN bots b ON b.name=p.name AND b.threadId=o.threadId AND b.paused=0
      JOIN bot_identity i ON i.name=b.name AND i.dedicatedThreadId=o.threadId
      JOIN bot_realm r ON r.environmentId=${environmentId}
      WHERE o.threadId=${threadId} AND NOT EXISTS (
        SELECT 1 FROM bots other WHERE other.threadId=o.threadId AND other.name<>b.name)`;
    return principal;
  });
  return { enroll, resolve };
});

export function matches(issued: Principal, current: Principal | undefined) {
  return (
    !!current &&
    current.owner === issued.owner &&
    current.botId === issued.botId &&
    current.generation === issued.generation &&
    current.revision === issued.revision &&
    current.threadId === issued.threadId &&
    current.name === issued.name
  );
}

// This experimental profile has no grants for private memory or for another conversation.
// The same decision gates discovery and calls, before parsing targets or forwarding to peers.
export function permits(principal: Principal, method: string, target: string, payload: unknown) {
  if (target !== "t3_bot_get" && target !== "t3_bot_list") return false;
  if (method === "tools/list") return true;
  if (
    method !== "tools/call" ||
    !payload ||
    typeof payload !== "object" ||
    !("arguments" in payload)
  )
    return false;
  const args = payload.arguments;
  if (!args || typeof args !== "object") return false;
  if (target === "t3_bot_list") return Object.keys(args).every((k) => k === "all");
  return (
    "name" in args && args.name === principal.name && Object.keys(args).every((k) => k === "name")
  );
}
