import {
  BOT_PROJECT_ID,
  BotPanelError,
  ProviderInstanceId,
  ThreadId,
  isProviderNativeSubagentThread,
  type BotPanelInput,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { textGeneratorForSelection } from "@t3tools/contracts/settings";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ServerConfig } from "../config.ts";
import * as Access from "./BotAccess.ts";
import * as Topics from "./BotTopics.ts";
import * as Provider from "./BotTopicProvider.ts";
import * as Memory from "./BotMemory.ts";
import * as Bots from "./Bots.ts";

const endpointKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
type Choice = Extract<BotPanelInput, { action: "topicModel" }>;
type Target = Pick<Choice, "threadId" | "name">;
type Binding = {
  threadId: string;
  botId: string;
  generation: number;
  revision: number;
  instanceId: string;
  model: string;
  endpoint: string;
  partition: string;
  seen: string | null;
};
type Session = { host: Topics.TopicHost["Service"]; scope: Scope.Closeable; binding: Binding };
const unavailable = () =>
  new BotPanelError({ message: "This bot or its selected text model is unavailable." });

// A single server scope owns workers. Socket reconnects only subscribe to receipts.
// Only an explicitly constructed, disposable test environment can supply memory.
export const make = Effect.fn("BotRuntime.make")(function* (
  stateDir: string,
  environmentId: EnvironmentId,
  evaluateMemory = false,
) {
  const scope = yield* Effect.scope;
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const file = path.join(stateDir, "bots", "bots.sqlite");
  const threads = yield* ThreadManagementService;
  const settings = yield* ServerSettingsService;
  const provider = yield* Provider.make;
  const sessions = new Map<string, Session>();
  const lock = yield* Semaphore.make(1);
  const updates = yield* PubSub.sliding<void>(1);
  const changed = Effect.asVoid(PubSub.publish(updates, undefined));
  const restricted = yield* Access.restricted(stateDir);
  if (evaluateMemory && !restricted) return yield* unavailable();
  const store = yield* Effect.cached(
    Effect.gen(function* () {
      const ctx = yield* Layer.build(
        Bots.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: file }))),
      );
      const sql = Context.get(ctx, SqlClient.SqlClient);
      const bots = Context.get(ctx, Bots.Bots);
      if (!(yield* bots.access.enroll(environmentId))) return yield* unavailable();
      yield* sql`CREATE TABLE IF NOT EXISTS bot_topic_bindings (
      threadId TEXT PRIMARY KEY, botId TEXT NOT NULL REFERENCES bot_principals(botId) ON DELETE CASCADE,
      generation INTEGER NOT NULL, revision INTEGER NOT NULL, instanceId TEXT NOT NULL, model TEXT NOT NULL,
      endpoint TEXT NOT NULL, partition TEXT NOT NULL, seen TEXT)`;
      return { sql, bots };
    }).pipe(Scope.provide(scope), Effect.provideContext(platform)),
  );
  const evaluation = evaluateMemory
    ? yield* Memory.open(stateDir, environmentId, (yield* store).sql)
    : undefined;
  const principalFor = Effect.fn("BotRuntime.principal")(function* (target: Target) {
    if (restricted && !evaluation) return yield* unavailable();
    const { thread: shell } = yield* threads.getThreadRecords(target.threadId, []);
    if (
      !shell ||
      shell.id !== target.threadId ||
      shell.projectId !== BOT_PROJECT_ID ||
      shell.deletedAt ||
      shell.archivedAt ||
      shell.linkOrigin ||
      shell.forkedFrom ||
      shell.lineage.parentThreadId ||
      shell.delegatedFrom ||
      shell.guestShare ||
      isProviderNativeSubagentThread(shell)
    )
      return yield* unavailable();
    const { bots } = yield* store;
    const p = yield* bots.access.resolve(environmentId, target.threadId);
    if (!p || target.name !== p.name) return yield* unavailable();
    return p;
  });
  const connection = Effect.fn("BotRuntime.connection")(function* (selection: ModelSelection) {
    const generator = textGeneratorForSelection(yield* settings.getSettings, selection.instanceId);
    if (!generator?.enabled || !(yield* provider.supports(selection))) return yield* unavailable();
    return endpointKey([generator.kind, generator.baseUrl]);
  });
  const choices =
    restricted && !evaluation
      ? Effect.succeed([])
      : settings.getSettings.pipe(
          Effect.map((s) =>
            Object.entries(s.textGenerators).flatMap(([id, g]) =>
              g.enabled ? [{ instanceId: ProviderInstanceId.make(id), label: g.label ?? id }] : [],
            ),
          ),
          Effect.orElseSucceed(() => []),
        );
  const bound = Effect.fn("BotRuntime.bound")(function* (p: Access.Principal) {
    const { sql } = yield* store;
    const [row] = yield* sql<Binding>`SELECT * FROM bot_topic_bindings WHERE threadId=${p.threadId}
      AND botId=${p.botId} AND generation=${p.generation} AND revision=${p.revision}`;
    return row;
  });
  const stop = Effect.fn("BotRuntime.stop")(function* (id: string) {
    const prior = sessions.get(id);
    if (prior) {
      sessions.delete(id);
      yield* Scope.close(prior.scope, Exit.void);
    }
  });
  const start = Effect.fn("BotRuntime.start")(
    function* (target: Target) {
      const principal = yield* principalFor(target);
      const binding = yield* bound(principal);
      if (!binding) return yield* unavailable();
      const previous = sessions.get(target.threadId);
      if (previous?.binding.partition === binding.partition) return previous;
      yield* stop(target.threadId);
      const modelSelection = {
        instanceId: ProviderInstanceId.make(binding.instanceId),
        model: binding.model,
      };
      const { bots } = yield* store;
      const recalls = new WeakMap<
        Topics.Work,
        { context: string; validate: Effect.Effect<void, BotPanelError> }
      >();
      const reader = provider.makeReader({
        principal,
        allowLocalMemory: !!evaluation,
        resolve: Effect.fn("BotRuntime.resolve")(function* (work: Topics.Work) {
          if (
            !Access.matches(principal, yield* principalFor(target)) ||
            (yield* bound(principal))?.partition !== binding.partition ||
            (yield* connection(modelSelection)) !== binding.endpoint
          )
            return yield* unavailable();
          const { goal } = yield* bots.get(principal.name);
          // The manual profile is never implicitly exported to a different generator.
          if (!evaluation) return { modelSelection, goal, endpoint: binding.endpoint };
          let snapshot = recalls.get(work);
          if (snapshot) yield* snapshot.validate;
          else {
            snapshot = yield* evaluation.turnSnapshot(principal, work.message);
            recalls.set(work, snapshot);
          }
          const memory = snapshot.context;
          return {
            modelSelection,
            goal,
            endpoint: binding.endpoint,
            memory: memory ? [memory] : [],
          };
        }, Effect.mapError(unavailable)),
      });
      const child = yield* Scope.fork(scope);
      const { host } = yield* Topics.open(stateDir, environmentId, principal, reader, undefined, {
        stateless: true,
        partition: binding.partition,
        store: yield* store,
        changed,
      }).pipe(
        Scope.provide(child),
        Effect.provideContext(platform),
        Effect.onError((cause) => Scope.close(child, Exit.failCause(cause))),
      );
      const session = { host, scope: child, binding };
      sessions.set(target.threadId, session);
      return session;
    },
    lock.withPermits(1),
    Effect.mapError(unavailable),
  );
  const configure = Effect.fn("BotRuntime.configure")(
    function* (input: Choice) {
      const p = yield* principalFor(input);
      const { sql } = yield* store;
      const pick = input.selection;
      if (!pick) {
        yield* sql`DELETE FROM bot_topic_bindings WHERE threadId=${p.threadId} AND botId=${p.botId}`;
        yield* stop(p.threadId);
        return;
      }
      const endpoint = yield* connection(pick);
      yield* sql`INSERT INTO bot_topic_bindings VALUES(${p.threadId},${p.botId},${p.generation},${p.revision},
      ${pick.instanceId},${pick.model},${endpoint},lower(hex(randomblob(16))),NULL)
      ON CONFLICT(threadId) DO UPDATE SET botId=excluded.botId,generation=excluded.generation,
      revision=excluded.revision,instanceId=excluded.instanceId,model=excluded.model,
      endpoint=excluded.endpoint,partition=excluded.partition,seen=NULL
      WHERE botId<>excluded.botId OR generation<>excluded.generation OR revision<>excluded.revision
      OR instanceId<>excluded.instanceId OR model<>excluded.model OR endpoint<>excluded.endpoint`;
    },
    lock.withPermits(1),
    Effect.mapError(unavailable),
  );
  const request = Effect.fn("BotRuntime.request")(function* (
    input: Extract<BotPanelInput, { action: "topic" | "send" }>,
  ) {
    const { host, binding } = yield* start(input);
    // A stale composer must not forward a draft to a newly selected provider.
    if (input.topicPartition !== binding.partition) return yield* unavailable();
    return yield* host.request(
      { stateDir, name: input.name, threadId: input.threadId },
      input.action === "topic"
        ? input.order
        : {
            kind: "submit",
            message: input.message,
            commandId: input.commandId,
            messageId: input.messageId,
          },
    );
  });
  const acknowledge = Effect.fn("BotRuntime.acknowledge")(function* (
    input: Extract<BotPanelInput, { action: "topicRead" }>,
  ) {
    const { host, binding } = yield* start(input);
    const current = yield* host.version(stateDir);
    if (
      !current?.resultVersion ||
      current.version !== input.version ||
      current.resultVersion === binding.seen
    )
      return;
    const { sql } = yield* store;
    yield* sql`UPDATE bot_topic_bindings SET seen=${current.resultVersion} WHERE partition=${binding.partition}
      AND threadId=${input.threadId} AND seen IS ${binding.seen}`;
    binding.seen = current.resultVersion;
    yield* changed;
  }, Effect.mapError(unavailable));
  const memory = Effect.fn("BotRuntime.memory")(function* (
    input: Extract<BotPanelInput, { action: "memory" }>,
  ) {
    if (!evaluation || !restricted) return yield* unavailable();
    const p = yield* principalFor(input);
    return yield* evaluation.request(p, input.order, "owner:" + input.commandId);
  }, Effect.mapError(unavailable));
  const versions = Effect.gen(function* () {
    const entries = new Map<
      string,
      {
        name: string;
        version: string;
        unread: boolean;
        selection: ModelSelection;
        partition: string;
      }
    >();
    for (const [id, { host, binding }] of sessions) {
      const current = yield* host.version(stateDir);
      if (!current) continue;
      entries.set(id, {
        name: current.name,
        partition: binding.partition,
        version: current.version,
        unread: !!current.resultVersion && current.resultVersion !== binding.seen,
        selection: {
          instanceId: ProviderInstanceId.make(binding.instanceId),
          model: binding.model,
        },
      });
    }
    return entries;
  });
  // No bots DB is created just by opening T3. Resume only previously opted-in chats.
  if ((!restricted || evaluation) && (yield* fs.exists(file))) {
    const installed = yield* SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql`SELECT 1 FROM sqlite_master WHERE name='bot_topic_bindings'`),
      Effect.provide(NodeSqliteClient.layer({ filename: file, readonly: true })),
    );
    if (installed.length) {
      const { sql } = yield* store;
      const rows = yield* sql<{
        threadId: string;
        name: string;
      }>`SELECT b.threadId,p.name FROM bot_topic_bindings b JOIN bot_principals p USING(botId)`;
      for (const row of rows)
        yield* start({ name: row.name, threadId: ThreadId.make(row.threadId) }).pipe(Effect.ignore);
    }
  }
  return {
    stateDir,
    choices,
    versions,
    active: (id: string) => sessions.has(id),
    changes: Stream.fromPubSub(updates),
    store,
    memoryEvaluation: !!evaluation,
    memory,
    acknowledge,
    request,
    configure: (input: Choice) =>
      configure(input).pipe(
        Effect.andThen(() => (input.selection ? Effect.asVoid(start(input)) : Effect.void)),
        Effect.andThen(changed),
      ),
  };
});

export class BotRuntime extends Context.Service<
  BotRuntime,
  Effect.Success<ReturnType<typeof make>>
>()("t3/bots/BotRuntime") {}
export const layer = Layer.effect(
  BotRuntime,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const environment = yield* ServerEnvironment;
    return yield* make(config.stateDir, yield* environment.getEnvironmentId);
  }),
);
