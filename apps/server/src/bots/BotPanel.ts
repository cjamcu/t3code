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
  type ThreadToolOverrides,
  type RuntimeMode,
  type ProviderInteractionMode,
  isProviderNativeSubagentThread,
  BotPanelError,
  type BotPanelInput,
  type BotPanelResult,
  type BotDirectory,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Bots from "./Bots.ts";

const isBotError = Schema.is(Bots.BotError);
const isPanelError = Schema.is(BotPanelError);
export const startConversation = Effect.fn("BotPanel.startConversation")(function* (
  bots: Bots.Bots["Service"],
  input: Extract<BotPanelInput, { action: "startThread" }>,
  caller?: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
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
  yield* bots.bindDedicated(input.name, key, launched.threadId);
  return {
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

export const manage = Effect.fn("BotPanel.manage")(function* (
  stateDir: string,
  input: BotPanelInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  return yield* Bots.withStore(
    stateDir,
    Effect.fnUntraced(function* (bots) {
      let toolOverrides: ThreadToolOverrides | undefined;
      switch (input.action) {
        case "startThread": {
          yield* startConversation(bots, input);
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
        case "list":
          break;
        case "create":
        case "configure":
          if (input.profile.threadId) yield* checkThread(input.profile.threadId);
          if (input.action === "create") yield* bots.create(input.profile);
          else yield* bots.configure(input.profile.name, input.profile);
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
      return {
        ...(toolOverrides ? { toolOverrides } : {}),
        bots: profiles.map((bot) => ({
          name: bot.name,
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
        cases: yield* bots.inbox(),
      } satisfies BotPanelResult;
    }),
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
      const read = Effect.gen(function* () {
        if (!(yield* fs.exists(filename))) return [];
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
          return rows.map(({ source, threshold, windowMinutes, pinnedAt, ...row }) => ({
            ...(pinnedAt === null ? {} : { pinnedAt }),
            ...row,
            ...(source === null ? {} : { trigger: { source, threshold, windowMinutes } }),
            threadId: row.threadId === null ? null : ThreadId.make(row.threadId),
            dedicated: !!row.dedicated,
            paused: !!row.paused,
          })) satisfies BotDirectory;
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
      return Stream.merge(changes, Stream.fromEffect(Deferred.await(ready))).pipe(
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
