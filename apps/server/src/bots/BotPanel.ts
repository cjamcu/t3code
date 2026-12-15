import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as Option from "effect/Option";
import { BotRuntime } from "./BotRuntime.ts";
import { TopicHost } from "./BotTopics.ts";
import { modelSelectionCommandType, modelSelectionsEqual } from "@t3tools/shared/model";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type ThreadToolOverrides,
  type RuntimeMode,
  type ProviderInteractionMode,
  isProviderNativeSubagentThread,
  BotPanelError,
  type BotWatchChange,
  type BotPanelInput,
  type BotPanelResult,
  type BotDirectory,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as BotAccess from "./BotAccess.ts";
import * as BotBasicMemory from "./BotBasicMemory.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Bots from "./Bots.ts";

const isBotError = Schema.is(Bots.BotError);
const isPanelError = Schema.is(BotPanelError);
// Persist only the visible assignment. The goal travels separately through makeThreadContext.
export function firstAssignment(language: "es" | "en" = "es", explicit?: string) {
  if (explicit)
    return (
      (language === "es"
        ? "Primer encargo en solo lectura. Prepara únicamente borradores y propuestas."
        : "First assignment, read only. Prepare drafts and proposals only.") +
      "\n\n" +
      explicit
    );
  return language === "es"
    ? "Comienza a trabajar según tu objetivo. Revisa en solo lectura las herramientas y fuentes disponibles, identifica los asuntos pendientes y establece tus prioridades. Prepara borradores y propuestas dentro de tus permisos. No envíes mensajes externos, no modifiques registros, no programes automatizaciones ni delegues tareas. Infórmame de tus hallazgos, bloqueos y próximos pasos."
    : "Start working toward your goal. Review the available tools and sources in read-only mode, identify outstanding work and set priorities. Prepare drafts and proposals within your permissions. Do not send external messages, change records, schedule automations or delegate. Report findings, blockers and next steps.";
}
export const deliverStartup = Effect.fn("BotPanel.deliverStartup")(
  function* (stateDir: string, bots: Bots.Bots["Service"], name: string, threadId: ThreadId) {
    const intent = yield* bots.startup(name, threadId);
    if (!intent) return (yield* bots.pendingStarts()).some((p) => p.name === name);
    if (yield* BotAccess.restricted(stateDir)) return true;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { thread, messages, runs } = yield* threads.getThreadRecords(threadId, [
      "messages",
      "runs",
    ]);
    if (!messages.length && !runs.length) {
      if (
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.linkOrigin ||
        thread.forkedFrom ||
        thread.lineage.parentThreadId
      )
        return true;
      const id = thread.modelSelection.instanceId;
      const registry = yield* Effect.serviceOption(ProviderRegistry);
      const provider = Option.isSome(registry)
        ? (yield* registry.value.getProviders).find((p) => p.instanceId === id)
        : undefined;
      if (!["codex", "claudeAgent"].includes(provider?.driver ?? id)) return true;
      const target = yield* bots.message(name, intent.text, threadId);
      if ((yield* bots.startup(name, threadId))?.key !== intent.key) return true;
      const stamp = "bot-start:" + intent.key;
      yield* threads.sendToThread({
        threadId,
        projectId: thread.projectId,
        commandId: CommandId.make(stamp),
        messageId: MessageId.make(stamp),
        text: target.message,
        attachments: [],
        mode: "queue",
        createdBy: "system",
        creationSource: "server",
      });
    }
    // A pre-existing assignment wins. An ambiguous acknowledgement replays the same command.
    yield* bots.finishStartup(intent.key);
    return false;
  },
  Effect.orElseSucceed(() => true),
);
export const startConversation = Effect.fn("BotPanel.startConversation")(function* (
  stateDir: string,
  bots: Bots.Bots["Service"],
  input: Extract<BotPanelInput, { action: "startThread" }>,
  caller?: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly environmentId: EnvironmentId;
  },
) {
  const key = yield* bots.launchKey(input.name);
  const launcher = yield* ThreadLaunchService;
  // Keep old clients' explicit project choices. New bots get their own
  // managed folder without inheriting the active development workspace.
  const projectId =
    input.projectId ??
    (yield* (yield* ManagedProjectFolders).ensureBotProject.pipe(
      Effect.mapError(
        (cause) => new BotPanelError({ cause, message: "Could not prepare the bot workspace." }),
      ),
    )).projectId;
  const launched = yield* launcher
    .launch({
      commandId: CommandId.make("bot-thread:" + key),
      projectId,
      title: input.name,
      titleRenamed: true,
      modelSelection: input.modelSelection,
      runtimeMode: caller?.runtimeMode ?? "auto",
      interactionMode: caller?.interactionMode ?? "default",
      workspaceStrategy: { type: "root" },
      createdBy: caller ? "agent" : "user",
      creationSource: caller ? "mcp" : "web",
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new BotPanelError({
            cause,
            message:
              "Could not start the bot conversation. Check the selected model and try again.",
          }),
      ),
    );
  if (launched.projection.thread.projectId !== projectId)
    return yield* new BotPanelError({
      message: "This bot already started in another project. Refresh the list.",
    });
  const environment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment),
  );
  const basicEnvironment = (yield* BotAccess.restricted(stateDir))
    ? undefined
    : (caller?.environmentId ?? (environment ? yield* environment.getEnvironmentId : undefined));
  yield* bots.bindDedicated(input.name, key, launched.threadId, basicEnvironment);
  const pending = yield* deliverStartup(stateDir, bots, input.name, launched.threadId);
  return {
    ...(pending ? { startPending: true } : {}),
    threadId: launched.threadId,
    runtimeMode: launched.projection.thread.runtimeMode,
    modelSelection: launched.projection.thread.modelSelection,
  };
});

const checkThread = Effect.fn("BotPanel.checkThread")(function* (id: ThreadId) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(id);
  if (
    !shell ||
    shell.deletedAt !== null ||
    shell.archivedAt !== null ||
    isProviderNativeSubagentThread(shell)
  )
    return yield* new BotPanelError({
      message: "Pick an active thread that can accept messages.",
    });
  return shell;
});

// The thread owns the selection for ordinary messages, handoffs and event deliveries.
export const changeModel = Effect.fn("BotPanel.changeModel")(function* (
  bots: Bots.Bots["Service"],
  input: Extract<BotPanelInput, { action: "model" }>,
) {
  const bot = yield* bots.get(input.name);
  if (bot.threadId !== input.threadId) return yield* new Bots.BotError({ reason: "changed" });
  const shell = yield* checkThread(input.threadId);
  if (modelSelectionsEqual(shell.modelSelection, input.modelSelection)) return shell.modelSelection;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  yield* threads
    .dispatch({
      type: modelSelectionCommandType(shell.providerInstanceId, input.modelSelection),
      commandId: CommandId.make(yield* random.uuidV4()),
      threadId: input.threadId,
      modelSelection: input.modelSelection,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new BotPanelError({
            cause,
            message:
              cause._tag === "OrchestratorProviderSelectionBusyError" ||
              cause._tag === "ThreadManagementProviderInstanceDisabledError"
                ? cause.message
                : "The bot model could not be changed. Check the provider and try again.",
          }),
      ),
    );
  return input.modelSelection;
});

export const threadTools = Effect.fn("BotPanel.threadTools")(function* (
  bots: Bots.Bots["Service"],
  input: Extract<BotPanelInput, { action: "tools" }>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const bot = yield* bots.get(input.name);
  if (bot.threadId !== input.threadId) return yield* new Bots.BotError({ reason: "changed" });
  const shell = yield* checkThread(input.threadId);
  let toolOverrides = shell.toolOverrides ?? {};
  if (input.change) {
    const { section, name, enabled } = input.change;
    const updated = {
      ...toolOverrides[section],
      ...(enabled === null ? {} : { [name]: enabled }),
    };
    if (enabled === null) delete updated[name];
    toolOverrides = { ...toolOverrides, [section]: updated };
    const random = yield* SecureRandom.SecureRandom;
    yield* threads
      .dispatch({
        type: "thread.tool-overrides.set",
        commandId: CommandId.make(yield* random.uuidV4()),
        threadId: input.threadId,
        toolOverrides,
      })
      .pipe(
        Effect.mapError(
          (cause) => new BotPanelError({ cause, message: "Could not change thread tools." }),
        ),
      );
  }
  return toolOverrides;
});

export const changeWatch = Effect.fn("BotPanel.changeWatch")(function* (
  bots: Bots.Bots["Service"],
  input: BotWatchChange,
) {
  if (input.operation === "save" || input.operation === "resume")
    yield* checkThread(input.threadId);
  return yield* bots.atDestination(input.name, input.threadId, () =>
    Effect.gen(function* () {
      if (!(yield* bots.watches.change(input)))
        return yield* new BotPanelError({
          message:
            input.operation === "interval"
              ? "Choose an existing watch and provide pollIntervalSeconds."
              : input.autoRoute
                ? "Choose a dedicated bot and a resource without another coordinator."
                : "Provide a listening instruction or choose an existing watch.",
        });
      return yield* bots.watches.list(input.name);
    }),
  );
});

const receipt = (result: BotPanelResult): BotPanelResult => result;
export const manage = Effect.fn("BotPanel.manage")(function* (
  stateDir: string,
  input: BotPanelInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const restricted = yield* BotAccess.restricted(stateDir).pipe(Effect.orElseSucceed(() => true));
  const service = Option.getOrUndefined(yield* Effect.serviceOption(BotRuntime));
  const runtime = service?.stateDir === stateDir ? service : undefined;
  if (input.action === "memory" || input.action === "topicRead" || input.action === "topicModel") {
    if (!runtime) return yield* new BotPanelError({ message: "Bot capability unavailable." });
    if (input.action === "memory")
      return receipt({ bots: [], cases: [], memoryResult: yield* runtime.memory(input) });
    if (input.action === "topicRead") {
      yield* runtime.acknowledge(input);
      return receipt({ bots: [], cases: [] });
    }
    yield* runtime.configure(input);
  }
  if (
    runtime &&
    (input.action === "topic" ||
      (input.action === "send" &&
        (restricted || input.topicPartition !== undefined || runtime.active(input.threadId))))
  ) {
    const topics = yield* runtime.request(input);
    return receipt({ bots: [], cases: [], topics });
  }
  // Restricted profiles require an explicit server capability. A missing capability
  // must never route topic submissions to the ordinary, shared provider session.
  if (
    input.action === "topic" ||
    (input.action === "send" && (restricted || input.topicPartition !== undefined))
  ) {
    const host = yield* Effect.serviceOption(TopicHost);
    if (!restricted || Option.isNone(host))
      return yield* new BotPanelError({ message: "Isolated topics are unavailable." });
    const shell = yield* checkThread(input.threadId).pipe(Effect.orElseSucceed(() => null));
    if (!shell || shell.linkOrigin || shell.lineage.parentThreadId || shell.forkedFrom)
      return yield* new BotPanelError({ message: "Topic unavailable." });
    const topics = yield* host.value.request(
      { stateDir, name: input.name, threadId: input.threadId },
      input.action === "topic"
        ? input.order
        : {
            kind: "submit",
            message: input.message,
            messageId: input.messageId,
            commandId: input.commandId,
          },
    );
    const receipt: BotPanelResult = { topics, bots: [], cases: [] };
    return receipt;
  }
  if (
    restricted &&
    (input.action === "watch" ||
      input.action === "tools" ||
      input.action === "basicMemory" ||
      input.action === "basicMemoryAll")
  )
    return yield* new BotPanelError({ message: "This operation is disabled for restricted bots." });
  const environment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment),
  );
  const environmentId =
    !restricted && environment ? yield* environment.getEnvironmentId : undefined;
  if (input.action === "basicMemory") {
    if (!environmentId)
      return yield* new BotPanelError({ message: "Basic memory is unavailable on this server." });
    yield* BotBasicMemory.setState(
      stateDir,
      environmentId,
      input.name,
      input.state,
      undefined,
      input.threadId,
    ).pipe(
      Effect.mapError((error) =>
        isPanelError(error)
          ? error
          : new BotPanelError({ message: "Could not change basic memory. Nothing was erased." }),
      ),
    );
  }
  const versions = runtime ? yield* runtime.versions : undefined;
  const run = Effect.fnUntraced(function* (bots: Bots.Bots["Service"]) {
    let toolOverrides: ThreadToolOverrides | undefined;
    switch (input.action) {
      case "watch":
        yield* changeWatch(bots, input);
        break;
      case "startThread": {
        yield* startConversation(stateDir, bots, input);
        break;
      }
      case "retryStart": {
        const bot = yield* bots.get(input.name);
        if (!bot.dedicated || bot.threadId !== input.threadId)
          return yield* new Bots.BotError({ reason: "changed" });
        yield* deliverStartup(stateDir, bots, input.name, input.threadId);
        break;
      }
      case "model": {
        yield* changeModel(bots, input);
        break;
      }
      case "tools": {
        toolOverrides = yield* threadTools(bots, input);
        break;
      }
      case "topicModel":
      case "list":
      case "basicMemory":
      case "basicMemoryAll": // Older clients may still request the defaults applied at startup.
        break;
      case "create":
      case "configure":
        if (input.profile.threadId) yield* checkThread(input.profile.threadId);
        if (input.action === "create") {
          const selection =
            input.startChat && !input.profile.threadId ? input.profile.pendingModel : undefined;
          if (input.startChat && !selection)
            return yield* new BotPanelError({
              message: "Choose a model for the new conversation.",
            });
          yield* bots.create(
            input.profile,
            selection ? firstAssignment(input.language, input.initialMessage) : undefined,
          );
          if (selection)
            yield* startConversation(stateDir, bots, {
              action: "startThread",
              name: input.profile.name,
              modelSelection: selection,
            }).pipe(Effect.ignore);
        } else yield* bots.configure(input.profile.name, input.profile);
        break;
      case "delete":
        yield* bots.remove(input.name);
        break;
      case "pin":
        yield* bots.setPinned(input.name, input.pinned);
        break;
      case "pause":
        yield* bots.setPaused(input.name, input.paused);
        break;
      case "resolve":
        yield* bots.resolve(input.name, input.episode);
        break;
      case "send": {
        const target = yield* bots.message(input.name, input.message, input.threadId);
        const shell = yield* checkThread(input.threadId);
        yield* threads
          .sendToThread({
            threadId: input.threadId,
            projectId: shell.projectId,
            commandId: input.commandId,
            messageId: input.messageId,
            text: target.message,
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new BotPanelError({
                  cause,
                  message: "Could not queue the message. Check the thread for pending questions.",
                }),
            ),
          );
        break;
      }
    }
    const profiles = yield* bots.list();
    const pending = new Set((yield* bots.pendingStarts()).map((row) => row.name));
    const memory = environmentId
      ? yield* BotBasicMemory.statuses(stateDir, environmentId).pipe(
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    const basicStatus = (bot: (typeof profiles)[number]) => {
      const status = memory?.get(bot.name);
      return status && status.threadId === bot.threadId
        ? { basicMemory: status.state, basicMemoryFacts: status.facts }
        : {};
    };
    const result: BotPanelResult = {
      ...(runtime
        ? { topicModels: yield* runtime.choices, memoryEvaluation: runtime.memoryEvaluation }
        : {}),
      ...(toolOverrides ? { toolOverrides } : {}),
      bots: profiles.map((bot) => ({
        name: bot.name,
        ...(bot.threadId && versions?.get(bot.threadId)?.name === bot.name
          ? {
              topicModel: versions.get(bot.threadId)!.selection,
              topicPartition: versions.get(bot.threadId)!.partition,
            }
          : {}),
        ...(pending.has(bot.name) ? { startPending: true } : {}),
        ...basicStatus(bot),
        ...(bot.pendingModel ? { pendingModel: bot.pendingModel } : {}),
        goal: bot.goal,
        memory: bot.memory ?? null,
        groupName: bot.groupName ?? null,
        source: bot.source,
        threshold: bot.threshold,
        windowMinutes: bot.windowMinutes,
        ...(bot.pinnedAt === null ? {} : { pinnedAt: bot.pinnedAt }),
        dedicated: !!bot.dedicated,
        paused: !!bot.paused,
        threadId: bot.threadId === null ? null : ThreadId.make(bot.threadId),
      })),
      watches: yield* bots.watches.list(),
      cases: yield* bots.inbox(),
    };
    return result;
  });
  return yield* (
    runtime && versions?.size
      ? runtime.store.pipe(Effect.flatMap(({ bots }) => run(bots)))
      : Bots.withStore(stateDir, run)
  ).pipe(
    Effect.mapError((error) =>
      isPanelError(error)
        ? error
        : new BotPanelError({
            message: isBotError(error)
              ? error.message
              : "Could not access bots on this environment.",
          }),
    ),
  );
});

// The sidebar gets routing and activity metadata without private notes. A CLI adapter can update the
// same database in a separate process. Watch commits instead of waking models.
export function subscribe(stateDir: string) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.join(stateDir, "bots");
      const filename = path.join(directory, "bots.sqlite");
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      const host = yield* Effect.serviceOption(TopicHost);
      const runtime = Option.getOrUndefined(yield* Effect.serviceOption(BotRuntime));
      const read = Effect.gen(function* () {
        if (!(yield* fs.exists(filename))) return [];
        const versions = runtime?.stateDir === stateDir ? yield* runtime.versions : undefined;
        const topics = Option.isSome(host) ? yield* host.value.version(stateDir) : undefined;
        return yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const schema = yield* sql<{
            name: string;
          }>`SELECT name FROM sqlite_master WHERE name IN ('bot_profiles','bot_pins')`;
          if (!schema.some((row) => row.name === "bot_profiles")) return [];
          // The sidebar can open an older database read-only before the first write upgrades it.
          const pin = schema.some((row) => row.name === "bot_pins")
            ? sql`(SELECT pinnedAt FROM bot_pins WHERE name=b.name)`
            : sql`NULL`;
          const rows = yield* sql<{
            name: string;
            groupName: string | null;
            threadId: string | null;
            dedicated: number;
            paused: number;
            source: string | null;
            threshold: number;
            windowMinutes: number;
            openCases: number;
            pinnedAt: number | null;
          }>`
          SELECT name,groupName,threadId,dedicated,paused,source,threshold,windowMinutes,
          ${pin} AS pinnedAt,
          (SELECT count(*) FROM bot_cases c WHERE c.name=b.name AND c.status<>'closed') AS openCases
          FROM bot_profiles b ORDER BY name`;
          return rows.map(({ source, threshold, windowMinutes, pinnedAt, ...row }) => {
            const live = row.threadId ? versions?.get(row.threadId) : undefined;
            return {
              ...(live?.name === row.name
                ? {
                    topicVersion: live.version,
                    topicUnread: live.unread,
                    topicPartition: live.partition,
                  }
                : {}),
              ...(topics && topics.name === row.name && topics.threadId === row.threadId
                ? { topicVersion: topics.version }
                : {}),
              ...(pinnedAt === null ? {} : { pinnedAt }),
              ...row,
              ...(source === null ? {} : { trigger: { source, threshold, windowMinutes } }),
              threadId: row.threadId === null ? null : ThreadId.make(row.threadId),
              dedicated: !!row.dedicated,
              paused: !!row.paused,
            };
          }) satisfies BotDirectory;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));
      });
      const ready = yield* Deferred.make<void>();
      const changes = fs
        .watch(directory, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
        .pipe(
          Stream.filter((event) =>
            ["bots.sqlite", "bots.sqlite-wal", "bots.sqlite-journal"].includes(
              path.basename(event.path),
            ),
          ),
          Stream.debounce("120 millis"),
          Stream.as(undefined),
        );
      // Directory-level file watches can coalesce several WAL commits. In-process
      // workers publish after committing, including a reply to an older request.
      const events =
        runtime?.stateDir === stateDir ? Stream.merge(changes, runtime.changes) : changes;
      return Stream.merge(events, Stream.fromEffect(Deferred.await(ready))).pipe(
        Stream.mapEffect(() => read),
        Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      );
    }),
  ).pipe(
    Stream.mapError(
      (cause) => new BotPanelError({ cause, message: "Unable to watch bots on this environment." }),
    ),
  );
}
