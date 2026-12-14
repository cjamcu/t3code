import { ModelSelection, PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

export class BotError extends Schema.TaggedError<BotError>()("BotError", {
  reason: Schema.Literals([
    "too-long",
    "invalid-model",
    "dedicated",
    "unknown",
    "exists",
    "unavailable",
    "not-open",
    "changed",
    "no-thread",
    "pending",
  ]),
}) {
  override get message() {
    switch (this.reason) {
      case "invalid-model":
        return "The saved bot model selection is invalid.";
      case "too-long":
        return "Shorten the message, goal or memory to fit the thread input limit.";
      case "dedicated":
        return "That thread belongs to another bot.";
      case "unknown":
        return "Bot not found.";
      case "exists":
        return "That bot name is taken.";
      case "unavailable":
        return "No failed or expired delivery to retry for this active bot.";
      case "changed":
        return "Bot destination changed. Refresh the list before sending.";
      case "no-thread":
        return "Link a thread with bot configure --thread before sending a message.";
      case "pending":
        return "Resolve or retry outstanding deliveries before changing the profile.";
      case "not-open":
        return "No open case with that key.";
    }
  }
}

type Profile = {
  readonly pendingModel?: ModelSelection | undefined;
  readonly name: string;
  readonly groupName?: string | null | undefined;
  readonly memory?: string | null | undefined;
  readonly goal: string;
  readonly source: string | null;
  readonly threshold: number;
  readonly windowMinutes: number;
  readonly threadId: string | null;
};
type Update = { [K in keyof Omit<Profile, "name">]?: Profile[K] | undefined };
type Bot = Profile & {
  readonly pinnedAt: number | null;
  readonly paused: number;
  readonly dedicated: number;
};
type Signal = {
  readonly name: string;
  readonly source: string;
  readonly episode: string;
  readonly event: string;
};
type Delivery = {
  readonly status: "sending";
  readonly threadId: string;
  readonly key: string;
  readonly attempt: number;
  readonly message: string;
};
export type Outcome =
  | Delivery
  | { readonly status: "paused" | "ignored" | "duplicate" | "closed" | "open" }
  | { readonly status: "waiting" | "ready"; readonly count: number };
type Item = {
  readonly name: string;
  readonly episode: string;
  readonly status: string;
  readonly count: number;
  readonly openedAt: number;
};
type Result<T> = Effect.Effect<T, SqlError | BotError>;

export class Bots extends Context.Service<
  Bots,
  {
    readonly atDestination: <A, E>(
      name: string,
      threadId: string | null,
      run: (bot: Bot) => Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | SqlError | BotError>;
    readonly get: (name: string) => Result<Bot>;
    readonly launchKey: (name: string) => Result<string>;
    readonly bindDedicated: (name: string, key: string, threadId: string) => Result<void>;
    readonly create: (profile: Profile) => Result<void>;
    readonly configure: (name: string, patch: Update) => Result<void>;
    readonly message: (
      name: string,
      text: string,
      expectedThreadId?: string,
    ) => Result<{ threadId: string; message: string }>;
    readonly list: () => Result<readonly Bot[]>;
    readonly setPinned: (name: string, pinned: boolean) => Result<void>;
    readonly setPaused: (name: string, paused: boolean) => Result<void>;
    readonly remove: (name: string) => Result<void>;
    readonly signal: (signal: Signal) => Result<Outcome>;
    readonly inbox: (name?: string) => Result<readonly Item[]>;
    readonly resolve: (name: string, episode: string) => Result<void>;
    readonly retry: (name: string, episode: string) => Result<Delivery>;
    readonly finish: (delivery: Delivery, sent: boolean) => Result<void>;
  }
>()("t3/bots/Bots") {}

const encodeEvidence = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Provider-side context, never copied into the user's transcript or a delegated task.
export const botRouting =
  "For authorized background work, use delegate_task with just the task and ask for a short conclusion. Keep private notes here. To consult a project thread use t3_thread_send in queue mode, then t3_bot_reply for that run.";
function identityHeader(name: string) {
  return "Bot: " + name + "\n" + botRouting + "\n";
}
function context(bot: Profile) {
  return bot.memory ? bot.goal + "\n\nSaved notes for " + bot.name + ":\n" + bot.memory : bot.goal;
}
function request(bot: Bot, text: string) {
  // Dedicated threads get current context at turn start, including ordinary chat messages.
  return bot.dedicated ? text : context(bot) + "\n\n" + text;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Separate CLI processes can receive the same burst before the first writer commits.
  yield* sql`PRAGMA busy_timeout = 5000`;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`CREATE TABLE IF NOT EXISTS bots (
    name TEXT PRIMARY KEY, goal TEXT NOT NULL, source TEXT,
    threshold INTEGER NOT NULL, windowMinutes INTEGER NOT NULL, threadId TEXT,
    paused INTEGER NOT NULL DEFAULT 0)`;
  // A companion table keeps profiles created by the first CLI readable without rewriting them.
  yield* sql`CREATE TABLE IF NOT EXISTS bot_identity (
    name TEXT PRIMARY KEY REFERENCES bots(name) ON DELETE CASCADE,
    groupName TEXT, memory TEXT, dedicatedThreadId TEXT UNIQUE,
    launchKey TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))))`;
  yield* sql`CREATE VIEW IF NOT EXISTS bot_profiles AS
    SELECT b.*, i.groupName, i.memory, i.dedicatedThreadId IS NOT NULL AS dedicated
    FROM bots b LEFT JOIN bot_identity i ON b.name = i.name`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_pins (
    name TEXT PRIMARY KEY REFERENCES bots(name) ON DELETE CASCADE, pinnedAt INTEGER NOT NULL)`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_pending_models (
    name TEXT PRIMARY KEY REFERENCES bots(name) ON DELETE CASCADE, selection TEXT NOT NULL)`;
  const modelJson = Schema.fromJsonString(ModelSelection);
  const invalidModel = () => new BotError({ reason: "invalid-model" });
  const encodeModel = (model: ModelSelection) =>
    Schema.encodeEffect(modelJson)(model).pipe(Effect.mapError(invalidModel));
  const decodeModel = Schema.decodeUnknownEffect(modelJson);
  type StoredBot = Bot & { selection: string | null };
  const profile = ({ selection, ...bot }: StoredBot): Result<Bot> =>
    selection && !bot.threadId
      ? decodeModel(selection).pipe(
          Effect.map((pendingModel) => ({ ...bot, pendingModel })),
          Effect.mapError(invalidModel),
        )
      : Effect.succeed(bot);
  yield* sql`CREATE TABLE IF NOT EXISTS bot_cases (
    name TEXT REFERENCES bots(name) ON DELETE CASCADE, episode TEXT NOT NULL,
    key TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
    status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, claimedAt INTEGER, count INTEGER NOT NULL DEFAULT 0, openedAt INTEGER NOT NULL,
    PRIMARY KEY (name, episode))`;
  yield* sql`CREATE TABLE IF NOT EXISTS bot_signals (
    name TEXT REFERENCES bots(name) ON DELETE CASCADE, episode TEXT NOT NULL,
    event TEXT NOT NULL, receivedAt INTEGER NOT NULL, PRIMARY KEY (name, episode, event))`;
  yield* sql`CREATE INDEX IF NOT EXISTS signal_window ON bot_signals(name, episode, receivedAt)`;

  const checkLink = Effect.fn("Bots.checkLink")(function* (name: string, id: string | null) {
    if (!id) return;
    const [owner] =
      yield* sql`SELECT 1 FROM bot_identity WHERE dedicatedThreadId=${id} AND name<>${name}`;
    if (owner) return yield* new BotError({ reason: "dedicated" });
  });
  const create = Effect.fn("Bots.create")(function* (p: Profile) {
    yield* checkLink(p.name, p.threadId);
    const rows =
      yield* sql`INSERT INTO bots (name, goal, source, threshold, windowMinutes, threadId)
      VALUES (${p.name}, ${p.goal}, ${p.source}, ${p.threshold}, ${p.windowMinutes}, ${p.threadId})
      ON CONFLICT(name) DO NOTHING RETURNING name`;
    if (!rows.length) return yield* new BotError({ reason: "exists" });
    yield* sql`INSERT INTO bot_identity (name,groupName,memory) VALUES (${p.name},${p.groupName ?? null},${p.memory ?? null})`;
    if (!p.threadId && p.pendingModel)
      yield* sql`INSERT INTO bot_pending_models(name,selection) VALUES (${p.name},${yield* encodeModel(p.pendingModel)})`;
  }, sql.withTransaction);
  const get = Effect.fn("Bots.get")(function* (name: string) {
    const [bot] =
      yield* sql<StoredBot>`SELECT b.*,p.selection,pin.pinnedAt FROM bot_profiles b LEFT JOIN bot_pending_models p USING(name) LEFT JOIN bot_pins pin USING(name) WHERE b.name = ${name}`;
    if (!bot) return yield* new BotError({ reason: "unknown" });
    return yield* profile(bot);
  });
  // Keep the permission-checked destination and the mutation in one transaction.
  // Provider and orchestration calls must happen outside this transaction.
  const atDestination: Bots["Service"]["atDestination"] = (name, threadId, run) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const bot = yield* get(name);
        if (bot.threadId !== threadId) return yield* new BotError({ reason: "changed" });
        return yield* run(bot);
      }),
    );
  // A durable launch key lets a lost reply retry the same launch, while a later unlink
  // starts a new generation. A stale response cannot bind to a recreated profile.
  const launchKey = Effect.fn("Bots.launchKey")(function* (name: string) {
    const bot = yield* get(name);
    if (bot.threadId !== null) return yield* new BotError({ reason: "changed" });
    yield* sql`INSERT OR IGNORE INTO bot_identity(name) VALUES (${name})`;
    const [row] = yield* sql<{
      launchKey: string;
    }>`SELECT launchKey FROM bot_identity WHERE name=${name}`;
    if (!row) return yield* new BotError({ reason: "unknown" });
    return row.launchKey;
  }, sql.withTransaction);
  const bindDedicated = Effect.fn("Bots.bindDedicated")(function* (
    name: string,
    key: string,
    threadId: string,
  ) {
    const bot = yield* get(name);
    if (bot.dedicated && bot.threadId === threadId) return;
    const [existing] = yield* sql`SELECT 1 FROM bots WHERE threadId=${threadId} AND name<>${name}`;
    if (existing) return yield* new BotError({ reason: "dedicated" });
    const linked = yield* sql`UPDATE bot_identity SET dedicatedThreadId=${threadId}
      WHERE name=${name} AND launchKey=${key} AND (dedicatedThreadId IS NULL OR dedicatedThreadId=${threadId}) RETURNING name`;
    if (!linked.length) return yield* new BotError({ reason: "changed" });
    yield* sql`UPDATE bots SET threadId=${threadId} WHERE name=${name}`;
    yield* sql`DELETE FROM bot_pending_models WHERE name=${name}`;
    yield* sql`DELETE FROM bot_signals WHERE name=${name}`;
  }, sql.withTransaction);
  const configure = Effect.fn("Bots.configure")(function* (name: string, patch: Update) {
    const bot = yield* get(name);
    const source = patch.source === undefined ? bot.source : patch.source;
    const thread = patch.threadId === undefined ? bot.threadId : patch.threadId;
    yield* checkLink(name, thread);
    const threshold = patch.threshold ?? bot.threshold;
    const minutes = patch.windowMinutes ?? bot.windowMinutes;
    const pending = yield* sql`SELECT 1 FROM bot_cases
      WHERE name = ${name} AND status IN ('sending','failed') LIMIT 1`;
    if (pending.length) return yield* new BotError({ reason: "pending" });
    if (
      source !== bot.source ||
      threshold !== bot.threshold ||
      minutes !== bot.windowMinutes ||
      thread !== bot.threadId ||
      (patch.goal !== undefined && patch.goal !== bot.goal)
    ) {
      yield* sql`DELETE FROM bot_signals WHERE name = ${name}`;
    }
    const groupName = patch.groupName === undefined ? bot.groupName : patch.groupName;
    const memory = patch.memory === undefined ? bot.memory : patch.memory;
    yield* sql`INSERT INTO bot_identity(name,groupName,memory) VALUES (${name},${groupName ?? null},${memory ?? null})
       ON CONFLICT(name) DO UPDATE SET groupName=excluded.groupName,memory=excluded.memory`;
    if (thread && thread !== bot.threadId)
      yield* sql`DELETE FROM bot_pending_models WHERE name=${name}`;
    if (!thread && patch.pendingModel)
      yield* sql`INSERT INTO bot_pending_models(name,selection) VALUES (${name},${yield* encodeModel(patch.pendingModel)})
      ON CONFLICT(name) DO UPDATE SET selection=excluded.selection`;
    if (thread !== bot.threadId)
      yield* sql`UPDATE bot_identity SET dedicatedThreadId=NULL,launchKey=lower(hex(randomblob(16))) WHERE name=${name}`;
    yield* sql`UPDATE bots SET goal = ${patch.goal ?? bot.goal}, source = ${source},
      threshold = ${threshold}, windowMinutes = ${minutes}, threadId = ${thread} WHERE name = ${name}`;
  }, sql.withTransaction);
  const message = Effect.fn("Bots.message")(function* (
    name: string,
    text: string,
    expectedThreadId?: string,
  ) {
    const bot = yield* get(name);
    if (!bot.threadId) return yield* new BotError({ reason: "no-thread" });
    if (expectedThreadId !== undefined && bot.threadId !== expectedThreadId)
      return yield* new BotError({ reason: "changed" });
    const prefix = bot.dedicated ? identityHeader(bot.name) : "";
    if (prefix.length + context(bot).length + 2 + text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS)
      return yield* new BotError({ reason: "too-long" });
    return { threadId: bot.threadId, message: request(bot, text) };
  });
  const list = Effect.fn("Bots.list")(function* () {
    const rows =
      yield* sql<StoredBot>`SELECT b.*,p.selection,pin.pinnedAt FROM bot_profiles b LEFT JOIN bot_pending_models p USING(name) LEFT JOIN bot_pins pin USING(name) ORDER BY b.name`;
    return yield* Effect.forEach(rows, profile);
  });
  const setPinned = Effect.fn("Bots.setPinned")(function* (name: string, pinned: boolean) {
    const [bot] = yield* sql`SELECT 1 FROM bots WHERE name=${name}`;
    if (!bot) return yield* new BotError({ reason: "unknown" });
    if (pinned) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`INSERT INTO bot_pins(name,pinnedAt) VALUES (${name},${now}) ON CONFLICT(name) DO NOTHING`;
    } else {
      yield* sql`DELETE FROM bot_pins WHERE name=${name}`;
    }
  }, sql.withTransaction);
  const setPaused = Effect.fn("Bots.setPaused")(function* (name: string, paused: boolean) {
    const rows =
      yield* sql`UPDATE bots SET paused = ${paused ? 1 : 0} WHERE name = ${name} RETURNING name`;
    if (!rows.length) return yield* new BotError({ reason: "unknown" });
  });
  const remove = Effect.fn("Bots.remove")(function* (name: string) {
    const rows = yield* sql`DELETE FROM bots WHERE name = ${name} RETURNING name`;
    if (!rows.length) return yield* new BotError({ reason: "unknown" });
  });
  const inbox = Effect.fn("Bots.inbox")(function* (name?: string) {
    return yield* sql<Item>`SELECT name, episode, status, count, openedAt FROM bot_cases
      WHERE status <> 'closed' AND (${name ?? null} IS NULL OR name=${name ?? null}) ORDER BY openedAt DESC, name, episode`;
  });

  const claim = Effect.fn("Bots.claim")(function* (
    name: string,
    episode: string,
    status: "ready" | "failed",
  ): Effect.fn.Return<Delivery, BotError | SqlError> {
    const now = yield* Clock.currentTimeMillis;
    // A killed CLI cannot record its failure. Only an explicit retry may take over a stale attempt.
    const [row] = yield* sql<{ key: string; count: number; attempt: number }>`UPDATE bot_cases
      SET status = 'sending', claimedAt = ${now}, attempt = attempt + 1
      WHERE name = ${name} AND episode = ${episode}
        AND (status = ${status} OR (${status} = 'failed' AND status = 'sending' AND claimedAt <= ${now - 300_000}))
      RETURNING key, count, attempt`;
    const [bot] = yield* sql<Bot>`SELECT * FROM bot_profiles WHERE name = ${name} AND paused = 0`;
    if (!row || !bot?.threadId) return yield* new BotError({ reason: "unavailable" });
    const evidence = encodeEvidence({ source: bot.source, episode, count: row.count });
    return {
      status: "sending",
      threadId: bot.threadId,
      key: row.key,
      attempt: row.attempt,
      message: request(bot, evidence),
    };
  });

  const signal = Effect.fn("Bots.signal")(function* (
    input: Signal,
  ): Effect.fn.Return<Outcome, SqlError | BotError> {
    const { name, source, event, episode } = input;
    const bot = yield* get(name);
    if (bot.paused) return { status: "paused" };
    if (bot.source !== source) return { status: "ignored" };
    const [current] = yield* sql<{
      status: string;
    }>`SELECT status FROM bot_cases WHERE name = ${name} AND episode = ${episode}`;
    if (current) return { status: current.status === "closed" ? "closed" : "open" };
    const now = yield* Clock.currentTimeMillis;
    const added = yield* sql`INSERT INTO bot_signals VALUES (${name}, ${episode}, ${event}, ${now})
      ON CONFLICT DO NOTHING RETURNING event`;
    if (!added.length) return { status: "duplicate" };
    const [summary] = yield* sql<{ count: number }>`SELECT count(*) AS count FROM bot_signals
      WHERE name = ${name} AND episode = ${episode} AND receivedAt >= ${now - bot.windowMinutes * 60_000}`;
    const count = summary?.count ?? 0;
    if (count < bot.threshold) return { status: "waiting", count };
    yield* sql`INSERT INTO bot_cases (name, episode, status, count, openedAt)
      VALUES (${name}, ${episode}, 'ready', ${count}, ${now})`;
    yield* sql`DELETE FROM bot_signals WHERE name = ${name} AND episode = ${episode}`;
    if (bot.threadId === null) return { status: "ready", count };
    return yield* claim(name, episode, "ready");
  }, sql.withTransaction);

  const retry = Effect.fn("Bots.retry")(function* (name: string, episode: string) {
    return yield* claim(name, episode, "failed");
  }, sql.withTransaction);
  const finish = Effect.fn("Bots.finish")(function* (delivery: Delivery, sent: boolean) {
    yield* sql`UPDATE bot_cases SET status = ${sent ? "sent" : "failed"}
      WHERE key = ${delivery.key} AND attempt = ${delivery.attempt} AND status = 'sending'`;
  });
  const resolve = Effect.fn("Bots.resolve")(function* (name: string, episode: string) {
    const now = yield* Clock.currentTimeMillis;
    const pending =
      yield* sql`DELETE FROM bot_signals WHERE name = ${name} AND episode = ${episode} RETURNING event`;
    if (pending.length) {
      yield* sql`INSERT INTO bot_cases (name, episode, status, openedAt)
        VALUES (${name}, ${episode}, 'closed', ${now})`;
      return;
    }
    const rows = yield* sql`UPDATE bot_cases SET status = 'closed'
      WHERE name = ${name} AND episode = ${episode} AND status <> 'closed' RETURNING key`;
    if (!rows.length) return yield* new BotError({ reason: "not-open" });
  }, sql.withTransaction);
  return Bots.of({
    atDestination,
    get,
    launchKey,
    bindDedicated,
    create,
    configure,
    message,
    list,
    setPinned,
    setPaused,
    remove,
    signal,
    inbox,
    resolve,
    retry,
    finish,
  });
});
export const layer = Layer.effect(Bots, make);

export const withStore = Effect.fn("Bots.withStore")(function* <A, E, R>(
  stateDir: string,
  run: (bots: Bots["Service"]) => Effect.Effect<A, E, R>,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const directory = path.join(stateDir, "bots");
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  return yield* Effect.flatMap(Bots, run).pipe(
    Effect.provide(
      layer.pipe(
        Layer.provide(NodeSqliteClient.layer({ filename: path.join(directory, "bots.sqlite") })),
      ),
    ),
  );
});

// Only a server-created dedicated thread opts into identity on ordinary turns.
// A normal installation must never create a bots database just by chatting.
export const makeThreadContext = Effect.fn("Bots.makeThreadContext")(function* (stateDir: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const filename = path.join(stateDir, "bots", "bots.sqlite");
  return Effect.fn("Bots.threadContext")(
    function* (threadId: string) {
      if (!(yield* fs.exists(filename))) return "";
      return yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [schema] = yield* sql`SELECT 1 FROM sqlite_master WHERE name='bot_identity'`;
        if (!schema) return "";
        const [bot] =
          yield* sql<Profile>`SELECT b.name,b.goal,i.memory FROM bot_identity i JOIN bots b ON b.name=i.name
      WHERE i.dedicatedThreadId=${threadId} AND b.threadId=${threadId}`;
        return bot ? identityHeader(bot.name) + context(bot) : "";
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));
    },
    Effect.catch(() =>
      Effect.logWarning("Could not load the bot profile for this turn").pipe(Effect.as("")),
    ),
  );
});

// Only skip a profile already accepted into the very same provider history.
// Never rely on session IDs alone: the provider can compact, rewind or drop a turn.
export function makeProfileDeliveryCache() {
  type Receipt = {
    nativeId: string;
    attemptId: string;
    profile: string;
    compactedAt: string;
  };
  const receipts = new Map<string, Receipt>();
  return {
    prepare(input: {
      threadId: string;
      profile: string;
      nativeId: string | null | undefined;
      compactedAt: string | undefined;
      accepted: (attemptId: string) => boolean;
    }) {
      const previous = receipts.get(input.threadId);
      return {
        prefixFor(nativeId: string | null | undefined) {
          return previous &&
            nativeId &&
            nativeId === previous.nativeId &&
            nativeId === input.nativeId &&
            previous.profile === input.profile &&
            previous.compactedAt === input.compactedAt &&
            input.accepted(previous.attemptId)
            ? ""
            : input.profile;
        },
        accepted(nativeId: string | null | undefined, attemptId: string) {
          const { threadId, profile, compactedAt } = input;
          if (!nativeId || compactedAt === undefined || !profile) return;
          receipts.delete(threadId);
          if (receipts.size >= 128) {
            const first = receipts.keys().next();
            if (!first.done) receipts.delete(first.value);
          }
          receipts.set(threadId, { nativeId, attemptId, profile, compactedAt });
        },
      };
    },
  };
}
