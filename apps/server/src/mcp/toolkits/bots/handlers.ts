import { withoutWebhookUrlToken } from "../../../scheduledTasks/webhookUrlToken.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Schema from "effect/Schema";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import {
  resolveRuntimeMode,
  refuseAgentModePick,
  providerOptionDescriptors,
} from "../../delegatedTaskModes.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import {
  type Caller,
  assertLiveCaller,
  assertSendableThread,
  assertTargetWithinLimits,
  readCaller,
} from "../../threadAccess.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { loadAgentTools } from "../../resolveAgentTools.ts";
import { createModelSelection } from "@t3tools/shared/model";
import type {
  ModelSelection,
  RuntimeMode,
  ServerProvider,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import {
  changeWatch,
  changeModel,
  threadTools,
  startConversation,
  firstAssignment,
  deliverStartup,
} from "../../../bots/BotPanel.ts";
import * as BotAccess from "../../../bots/BotAccess.ts";
import * as BotBasicMemory from "../../../bots/BotBasicMemory.ts";
import { isDirectUserMessage } from "../../../bots/BotContinuity.ts";
import * as Bots from "../../../bots/Bots.ts";
import * as ServerConfig from "../../../config.ts";
import {
  BotPanelError,
  isDelegatedAppThread,
  type BotMemoryEntry,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import { BotToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
const encodeMemory = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const isPanelError = Schema.is(BotPanelError);
const isBotError = Schema.is(Bots.BotError);
const botFailure = (error: unknown) =>
  new OrchestratorMcpFailure({
    code: isBotError(error) ? "invalid_request" : "orchestration_error",
    message: isBotError(error) ? error.message : "Could not access this environment's bots.",
  });
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const mapFailure = (error: unknown) => (isMcpFailure(error) ? error : botFailure(error));

// Evaluation profile: read-only, behind the restricted bot grant. Basic memory:
// the server-bound dedicated chat may also save, correct and forget its own facts.
const useMemory = Effect.fn("bots.memory")(function* (order: BotMemoryToolOrder) {
  const local = yield* localCaller;
  const { scope } = local;
  const evaluation = scope.thread?.botPrincipal;
  const principal = evaluation ?? scope.thread?.memoryPrincipal;
  const memory = scope.thread?.botMemory;
  const denied = invalid("Memory unavailable.");
  if (
    !principal ||
    !memory ||
    scope.client ||
    scope.thread?.subagent ||
    principal.threadId !== scope.thread?.threadId
  )
    return yield* denied;
  if (evaluation) yield* selfProfile(principal.name);
  const write = order.kind === "save" || order.kind === "correct" || order.kind === "forget";
  if (evaluation && (write || (order.kind === "search" ? !order.query : !order.key)))
    return yield* denied;
  if (!evaluation && order.kind !== "search" && !order.key) return yield* denied;
  const keep = (entries: readonly BotMemoryEntry[]) => {
    let size = 0;
    return entries.filter((entry) => {
      size += Buffer.byteLength(encodeMemory(entry)) + 1;
      return size <= 1180;
    });
  };
  const known = (message: string) =>
    Effect.mapError((error: unknown) =>
      isPanelError(error) && error.message.startsWith("Basic memory")
        ? invalid(error.message)
        : invalid(message),
    );
  if (!write) {
    const { kind, key, query, scope: narrowed, limit, asOf } = order;
    const { entries } = yield* memory
      .request(principal, {
        kind,
        ...(key ? { key } : {}),
        ...(query ? { query } : {}),
        ...(narrowed ? { scope: narrowed } : {}),
        ...(limit ? { limit } : {}),
        ...(asOf !== undefined ? { asOf } : {}),
      })
      .pipe(known("Memory unavailable."));
    return { entries: keep(entries) };
  }
  // The current revision is read in this call, never taken from the model. Reading it
  // first also reports a paused or off memory before any provenance check.
  const [existing] = (yield* memory
    .request(principal, { kind: "get", key: order.key! })
    .pipe(known("Memory unavailable."))).entries;
  const current = order.kind === "save" ? undefined : existing;
  if (order.kind === "save" && existing)
    return yield* invalid("Not saved. The key already exists (use correct).");
  if (order.kind !== "save" && !current) return yield* invalid("No saved fact with that key.");
  if (order.kind === "save" && order.value === undefined) return yield* invalid("Supply value.");
  if (order.kind === "correct" && order.value === undefined)
    return yield* invalid("Supply the new value.");
  const turn = yield* humanTurn(local);
  if (order.kind !== "forget" && !BotBasicMemory.fromMessage(order.value!, turn.text))
    return yield* invalid(
      "Not saved. Keep the user's own words from this message; never store quoted text, tool output, documents or what other bots said.",
    );
  // Minimal provenance: the human message the fact came from. The nonce keeps each
  // operation's receipt distinct, so a second change in the same turn is not a replay.
  const nonce = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const source =
    "chat:" + turn.messageId.replace(/[^a-zA-Z0-9_.:/-]/gu, "_").slice(0, 120) + ":" + nonce;
  const result = yield* memory
    .request(
      principal,
      {
        kind: order.kind,
        key: order.key!,
        ...(order.kind === "forget" ? {} : { value: order.value! }),
        ...(current ? { expectedRevision: current.revision } : {}),
      },
      source,
    )
    .pipe(
      known(
        order.kind === "save"
          ? "Not saved. The key may already exist (use correct), or the text looks sensitive."
          : "Not changed. The text may look sensitive, or the fact changed; get it and retry.",
      ),
    );
  return { entries: keep(result.entries), ...(result.forgotten ? { forgotten: true } : {}) };
});
type BotMemoryToolOrder = {
  readonly kind: "get" | "search" | "history" | "save" | "correct" | "forget";
  readonly key?: string | undefined;
  readonly value?: string | undefined;
  readonly query?: string | undefined;
  readonly scope?: string | undefined;
  readonly limit?: number | undefined;
  readonly asOf?: number | undefined;
};

const localCaller = Effect.gen(function* () {
  const caller = yield* readCaller();
  yield* McpInvocationContext.requireThreadScope(caller.scope, "Bot management");
  yield* assertLiveCaller(caller);
  yield* assertNotLinked(caller, "manage this environment's bots");
  return caller;
});

// Automatic learning: a write must happen in a turn a person opened in this bot's own
// chat, never one started by an event, routine, parallel worker, another bot or a
// workflow. Returns the human text of that turn, the only source a fact may come from.
const humanTurn = Effect.fn("bots.humanTurn")(function* ({ scope, caller, threads }: Caller) {
  const denied = invalid(
    "Memory is learned only from the user's own messages in this chat. Nothing was saved.",
  );
  const credential = scope.thread;
  if (
    !credential ||
    credential.subagent ||
    scope.client ||
    !caller?.activeRunId ||
    caller.id !== credential.threadId ||
    caller.id.startsWith("thread:bot-parallel:") ||
    caller.id.startsWith("thread:bot-routine:") ||
    caller.workflowRun ||
    caller.lineage.parentThreadId ||
    caller.forkedFrom ||
    isDelegatedAppThread(caller)
  )
    return yield* denied;
  const runId = caller.activeRunId;
  const { runs, messages } = yield* threads
    .getThreadRecords(caller.id, ["runs", "messages"], {
      runIds: [runId],
      messageRunIds: [runId],
      messageRoles: ["user"],
    })
    .pipe(Effect.mapError(botFailure));
  const [run] = runs;
  if (
    !run ||
    run.id !== runId ||
    run.threadId !== caller.id ||
    run.status !== "running" ||
    run.delegatedTaskId ||
    run.delegatedCompletion ||
    run.restartContinuationOfRunId ||
    run.manualContinuationOfRunId ||
    run.usageLimitContinuationOfRunId ||
    run.userMessageId.startsWith("bot-start:") ||
    run.userMessageId.startsWith("bot-event:")
  )
    return yield* denied;
  // The opening message and any steers; each must be the person's own words.
  const human = messages.filter(
    (m) => m.threadId === caller.id && m.runId === runId && isDirectUserMessage(m),
  );
  if (!human.some((m) => m.id === run.userMessageId)) return yield* denied;
  return { messageId: run.userMessageId, text: human.map((m) => m.text).join("\n") };
});

const memoryCaller = Effect.fn("bots.memoryCaller")(function* ({ scope, caller, threads }: Caller) {
  const denied = invalid("Basic memory changes require a direct user request in the current turn.");
  const credential = scope.thread;
  if (
    !credential ||
    credential.subagent ||
    credential.botPrincipal ||
    scope.client ||
    !caller?.activeRunId ||
    caller.id !== credential.threadId ||
    caller.id.startsWith("thread:bot-parallel:") ||
    caller.id.startsWith("thread:bot-routine:") ||
    caller.workflowRun ||
    isDelegatedAppThread(caller)
  )
    return yield* denied;
  const runId = caller.activeRunId;
  const { runs, messages } = yield* threads
    .getThreadRecords(caller.id, ["runs", "messages"], {
      runIds: [runId],
      messageRunIds: [runId],
      messageRoles: ["user"],
    })
    .pipe(Effect.mapError(botFailure));
  const [run] = runs;
  const [message] = messages;
  if (
    !run ||
    run.id !== runId ||
    run.threadId !== caller.id ||
    run.status !== "running" ||
    run.delegatedTaskId ||
    run.delegatedCompletion ||
    run.restartContinuationOfRunId ||
    run.manualContinuationOfRunId ||
    run.usageLimitContinuationOfRunId ||
    messages.length !== 1 ||
    !message ||
    message.id !== run.userMessageId ||
    message.runId !== runId ||
    message.threadId !== caller.id ||
    !isDirectUserMessage(message) ||
    message.id.startsWith("bot-start:") ||
    message.id.startsWith("bot-event:")
  )
    return yield* denied;
  // Normal chats keep free-form bot management. A dedicated chat can only
  // enable its own memory in response to a standalone activation request.
  const issued = credential.memoryPrincipal;
  if (!issued) return caller.id;
  if (
    issued.threadId !== caller.id ||
    caller.lineage.parentThreadId ||
    caller.forkedFrom ||
    message.attachments.length ||
    !BotBasicMemory.asksToEnableMemory(message.text)
  )
    return yield* invalid(
      "Ask directly in this chat, e.g. “activa tu memoria” or “enable your memory”.",
    );
  return issued;
});

// The grant is rechecked under the same transaction as the projection. Never list
// other profiles, open private notes, resolve provider tools or follow a linked caller.
const selfProfile = Effect.fn("bots.selfProfile")(function* (name?: string) {
  const { scope, caller } = yield* localCaller;
  const issued = scope.thread?.botPrincipal;
  const denied = invalid("Bot not available.");
  if (
    !issued ||
    !caller ||
    scope.client ||
    scope.thread?.subagent ||
    caller.linkOrigin ||
    caller.forkedFrom ||
    caller.deletedAt !== null ||
    caller.lineage.parentThreadId ||
    caller.id !== issued.threadId ||
    (name !== undefined && name !== issued.name)
  )
    return yield* denied;
  const config = yield* ServerConfig.ServerConfig;
  return yield* Bots.withStore(config.stateDir, (store) =>
    store.atDestination(issued.name, issued.threadId, (bot) =>
      Effect.gen(function* () {
        if (
          !BotAccess.matches(
            issued,
            yield* store.access.resolve(scope.environmentId, issued.threadId),
          )
        )
          return yield* denied;
        return {
          name: issued.name,
          threadId: caller.id,
          goal: bot.goal,
          group: bot.groupName ?? null,
          dedicated: true,
          paused: !!bot.paused,
          pinned: bot.pinnedAt !== null,
          source: bot.source,
          threshold: bot.threshold,
          windowMinutes: bot.windowMinutes,
          modelSelection: caller.modelSelection,
          // The restricted view has no grants to event payloads or connector details.
          watches: [],
          cases: [],
        };
      }),
    ),
  ).pipe(Effect.mapError(() => denied));
});
const catalog = Effect.fn("bots.catalog")(function* (shell: OrchestrationV2ThreadShell) {
  const available = yield* loadAgentTools({
    projectService: yield* ProjectService,
    providerRegistry: yield* ProviderRegistry,
    serverSettings: yield* ServerSettingsService,
    projectId: shell.projectId,
    worktreePath: shell.worktreePath,
    overrides: shell.toolOverrides,
  });
  const state = ({ name, enabled }: { name: string; enabled: boolean }) => ({ name, enabled });
  return { skills: available.skills.map(state), mcpServers: available.mcpServers.map(state) };
});
const validatePick = Effect.fn("bots.validatePick")(function* (
  providers: readonly ServerProvider[],
  pick: ModelSelection,
  callerRuntimeMode: RuntimeMode,
  held?: ModelSelection,
) {
  const provider = providers.find((p) => p.instanceId === pick.instanceId);
  if (!provider?.enabled || !provider.installed || provider.auth.status === "unauthenticated")
    return yield* invalid("Choose an available provider from orchestrator_capabilities.");
  yield* OrchestratorMcpService.requireAdvertisedModel(provider, pick.model);
  const options = yield* OrchestratorMcpService.validateModelOptions(
    provider,
    pick.model,
    pick.options,
  );
  yield* refuseAgentModePick({
    callerRuntimeMode,
    picked: options,
    descriptors: providerOptionDescriptors(provider),
    held: held?.instanceId === pick.instanceId ? held.options : undefined,
  });
  return createModelSelection(pick.instanceId, pick.model, options);
});

const start = Effect.fn("bots.start")(function* (
  name: string,
  modes: McpToolAccess.StartedModes,
  requested: ModelSelection | undefined,
  create?: typeof BotToolkit.tools.t3_bot_create.parametersSchema.Type,
  retryThread?: ThreadId,
) {
  const caller = yield* localCaller;
  yield* (yield* OrchestratorMcpService.OrchestratorMcpService).refuseReroute(caller.scope);
  const parent = caller.caller;
  if (!parent) return yield* invalid("Start a bot from an active chat.");
  const config = yield* ServerConfig.ServerConfig;
  if (
    create &&
    !create.source &&
    (create.threshold !== undefined || create.windowMinutes !== undefined)
  )
    return yield* invalid("A threshold or time window needs an event source.");
  if (create?.inboxOnly && create.initialMessage)
    return yield* invalid("An inbox-only bot cannot receive an initial message.");
  const providers = yield* (yield* ProviderRegistry).getProviders;
  return yield* Bots.withStore(config.stateDir, (store) =>
    Effect.gen(function* () {
      if (retryThread) {
        const shell = yield* caller.threads
          .getThreadShell(retryThread)
          .pipe(Effect.mapError(botFailure));
        const bot = yield* store.get(name);
        if (!shell || !bot.dedicated || bot.threadId !== retryThread || requested)
          return yield* invalid(
            "Use the current bot name and threadId without changing the model.",
          );
        yield* assertTargetWithinLimits(caller.limits, shell, caller.scope.client);
        yield* assertSendableThread(shell, parent.id);
        const pending = yield* deliverStartup(config.stateDir, store, name, retryThread);
        return {
          name,
          threadId: retryThread,
          modelSelection: shell.modelSelection,
          runtimeMode: shell.runtimeMode,
          ...(pending ? { startPending: true } : {}),
        };
      }
      const pick = requested ?? (create ? undefined : (yield* store.get(name)).pendingModel);
      const selection = pick
        ? yield* validatePick(providers, pick, modes.runtimeMode)
        : parent.modelSelection;
      if (create) {
        yield* store.create(
          {
            name,
            goal: create.goal,
            pendingModel: pick || !create.inboxOnly ? selection : undefined,
            groupName: create.group ?? null,
            memory: create.memory ?? null,
            threadId: null,
            source: create.source ?? null,
            threshold: create.threshold ?? 1,
            windowMinutes: create.windowMinutes ?? 10,
          },
          create.inboxOnly ? undefined : firstAssignment(create.language, create.initialMessage),
        );
        if (create.inboxOnly)
          return {
            name,
            threadId: null,
            runtimeMode: null,
            modelSelection: pick ? selection : null,
          };
      }
      const runtimeMode = yield* resolveRuntimeMode(
        modes.runtimeMode === "full-access" ? "auto" : modes.runtimeMode,
        undefined,
        {
          modelSelection: selection,
          supportedRuntimeModes: providers.find((p) => p.instanceId === selection.instanceId)
            ?.supportedRuntimeModes,
        },
      );

      const result = yield* startConversation(
        config.stateDir,
        store,
        { action: "startThread", name, modelSelection: selection },
        {
          runtimeMode,
          interactionMode: modes.interactionMode,
          environmentId: caller.scope.environmentId,
        },
      ).pipe(
        Effect.mapError((error) =>
          isBotError(error)
            ? botFailure(error)
            : invalid(
                "The profile exists but the chat did not start. Check the model and retry with t3_bot_start.",
              ),
        ),
      );
      return { name, ...result };
    }),
  ).pipe(Effect.mapError(mapFailure));
});
const refused = { refused: "start bot chats on this environment" };
const handlers = {
  t3_bot_create: McpToolAccess.startsThreads(
    () => ({}),
    (input, modes) =>
      start(input.name, modes, input.modelSelection, input).pipe(
        Effect.map((result) => ({ ...result, ...(input.group ? { group: input.group } : {}) })),
      ),
    refused,
  ),
  t3_bot_start: McpToolAccess.startsThreads(
    () => ({}),
    ({ name, modelSelection, threadId }, modes) =>
      start(name, modes, modelSelection, undefined, threadId).pipe(
        Effect.filterOrFail(
          (result) => result.threadId !== null,
          () => invalid("Missing bot conversation."),
        ),
      ),
    refused,
  ),
  t3_bot_memory: McpToolAccess.either(
    (order) => order.kind === "get" || order.kind === "search" || order.kind === "history",
    McpToolAccess.readsAsCaller(useMemory),
    McpToolAccess.actsAsCaller(useMemory),
  ),
  t3_bot_get: McpToolAccess.readsAsCaller(({ name, includeMemory, includeTools }) =>
    Effect.gen(function* () {
      const caller = yield* localCaller;
      if (caller.scope.thread?.botPrincipal) {
        if (includeMemory || includeTools) return yield* invalid("Bot not available.");
        return yield* selfProfile(name);
      }
      const config = yield* ServerConfig.ServerConfig;
      return yield* Bots.withStore(config.stateDir, (store) =>
        Effect.gen(function* () {
          const bot = yield* store.get(name);
          const threadId = bot.threadId === null ? null : ThreadId.make(bot.threadId);
          const shell = threadId ? yield* caller.threads.getThreadShell(threadId) : null;
          if (shell) yield* assertTargetWithinLimits(caller.limits, shell, caller.scope.client);
          return {
            name,
            threadId,
            goal: bot.goal,
            ...((yield* store.pendingStarts()).some((p) => p.name === name)
              ? { startPending: true }
              : {}),
            modelSelection: shell?.modelSelection ?? bot.pendingModel ?? null,
            group: bot.groupName ?? null,
            ...(includeMemory ? { memory: bot.memory ?? null } : {}),
            paused: !!bot.paused,
            dedicated: !!bot.dedicated,
            pinned: bot.pinnedAt != null,
            source: bot.source,
            threshold: bot.threshold,
            windowMinutes: bot.windowMinutes,
            watches: yield* store.watches.list(name),
            cases: yield* store.inbox(name),
            ...(shell && includeTools ? { tools: yield* catalog(shell) } : {}),
            ...(shell ? { toolOverrides: shell.toolOverrides ?? {} } : {}),
          };
        }),
      ).pipe(Effect.mapError(mapFailure));
    }),
  ),
  t3_bot_update: McpToolAccess.writesThreads(
    (input) => [input.threadId ?? undefined, input.linkTo],
    (input) =>
      Effect.gen(function* () {
        const caller = yield* localCaller;
        const {
          name,
          threadId,
          linkTo,
          pinned,
          paused,
          clear = [],
          goal,
          group,
          memory,
          source,
          threshold,
          windowMinutes,
          basicMemory,
        } = input;
        if (linkTo) {
          const target = yield* caller.threads
            .getThreadShell(linkTo)
            .pipe(Effect.mapError(botFailure));
          if (!target || target.deletedAt !== null || target.archivedAt !== null)
            return yield* invalid("Choose an active conversation.");
          yield* assertSendableThread(target, caller.caller?.id);
        }
        if (
          (clear.includes("group") && group) ||
          (clear.includes("memory") && memory) ||
          (clear.includes("source") && source) ||
          (clear.includes("thread") && linkTo)
        )
          return yield* invalid("Cannot set and clear the same field.");
        const change =
          clear.length > 0 ||
          [goal, group, memory, source, threshold, windowMinutes, linkTo].some(
            (v) => v !== undefined,
          );
        const requester = basicMemory === undefined ? undefined : yield* memoryCaller(caller);
        if (
          requester &&
          typeof requester !== "string" &&
          (!basicMemory ||
            requester.name !== name ||
            requester.threadId !== threadId ||
            change ||
            paused !== undefined ||
            pinned !== undefined ||
            input.modelSelection)
        )
          return yield* invalid(
            "In a bot chat, only enable this bot's basic memory, separately. Pause it in a normal T3 chat or the bot profile.",
          );
        if (
          !change &&
          paused === undefined &&
          pinned === undefined &&
          basicMemory === undefined &&
          !input.modelSelection
        )
          return yield* invalid("Supply at least one change.");
        const config = yield* ServerConfig.ServerConfig;
        const updated = yield* Bots.withStore(config.stateDir, (store) =>
          Effect.gen(function* () {
            let selected: ModelSelection | undefined;
            const validateEventRule = (previous: string | null) =>
              (threshold !== undefined || windowMinutes !== undefined) &&
              (!(source ?? previous) || clear.includes("source"))
                ? Effect.fail(invalid("A threshold or time window needs an event source."))
                : Effect.void;
            if (input.modelSelection) {
              if (linkTo || clear.includes("thread"))
                return yield* invalid(
                  "Change the model separately from linking a different thread.",
                );
              const bot = yield* store.get(name);
              if (bot.threadId !== threadId) return yield* new Bots.BotError({ reason: "changed" });
              yield* validateEventRule(bot.source);
              const shell = threadId ? yield* caller.threads.getThreadShell(threadId) : null;
              const providers = yield* (yield* ProviderRegistry).getProviders;
              selected = yield* validatePick(
                providers,
                input.modelSelection,
                caller.limits.runtimeMode,
                shell?.modelSelection,
              );
              if (threadId) {
                if (
                  change &&
                  (yield* store.inbox(name)).some(
                    (item) => item.status === "sending" || item.status === "failed",
                  )
                )
                  return yield* new Bots.BotError({ reason: "pending" });
                yield* changeModel(store, {
                  action: "model",
                  name,
                  threadId,
                  modelSelection: selected,
                }).pipe(
                  Effect.mapError((error) =>
                    error._tag === "BotPanelError" ? invalid(error.message) : botFailure(error),
                  ),
                );
              }
            }
            return yield* store.atDestination(name, threadId, (bot) =>
              Effect.gen(function* () {
                yield* validateEventRule(bot.source);
                const next = clear.includes("thread") ? null : (linkTo ?? threadId);
                if (change || (!threadId && selected))
                  yield* store.configure(name, {
                    pendingModel: threadId ? undefined : selected,
                    goal,
                    groupName: clear.includes("group") ? null : group,
                    memory: clear.includes("memory") ? null : memory,
                    source: clear.includes("source") ? null : source,
                    threshold,
                    windowMinutes,
                    threadId: next,
                  });
                if (paused !== undefined) yield* store.setPaused(name, paused);
                if (pinned !== undefined) yield* store.setPinned(name, pinned);
                return {
                  name,
                  paused: paused ?? !!bot.paused,
                  pinned: pinned ?? bot.pinnedAt != null,
                  threadId: next,
                  ...(selected ? { modelSelection: selected } : {}),
                };
              }),
            );
          }),
        ).pipe(Effect.mapError(mapFailure));
        if (basicMemory === undefined || !requester) return updated;
        // Off only pauses: erasing facts needs the explicit confirmation in the bot profile.
        yield* BotBasicMemory.setState(
          config.stateDir,
          caller.scope.environmentId,
          name,
          basicMemory ? "on" : "paused",
          requester,
          threadId,
        ).pipe(Effect.mapError(() => invalid("Basic memory is unavailable on this server.")));
        return { ...updated, basicMemory };
      }),
  ),
  t3_bot_delete: McpToolAccess.writesThreads(
    (input) => [input.threadId ?? undefined],
    ({ name, threadId }) =>
      Effect.gen(function* () {
        yield* localCaller;
        const config = yield* ServerConfig.ServerConfig;
        yield* Bots.withStore(config.stateDir, (store) =>
          store.atDestination(name, threadId, () => store.remove(name)),
        ).pipe(Effect.mapError(botFailure));
        return { deleted: name };
      }),
  ),
  t3_bot_watch: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        yield* localCaller;
        const config = yield* ServerConfig.ServerConfig;
        const watches = yield* Bots.withStore(config.stateDir, (store) =>
          changeWatch(store, input),
        ).pipe(
          Effect.mapError((error) =>
            error._tag === "BotPanelError" ? invalid(error.message) : botFailure(error),
          ),
        );
        return { watches };
      }),
  ),
  t3_bot_tools: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    ({ name, threadId, section, tool, enabled }) =>
      Effect.gen(function* () {
        const caller = yield* localCaller;
        if (enabled !== null) {
          const shell = yield* caller.threads
            .getThreadShell(threadId)
            .pipe(Effect.mapError(botFailure));
          if (!shell) return yield* invalid("Choose an active bot chat.");
          const available = yield* catalog(shell).pipe(Effect.mapError(botFailure));
          if (!available[section].some((entry) => entry.name === tool))
            return yield* invalid(
              "Unknown tool. Use t3_bot_get with includeTools to list available names.",
            );
        }
        const config = yield* ServerConfig.ServerConfig;
        const toolOverrides = yield* Bots.withStore(config.stateDir, (store) =>
          threadTools(store, {
            action: "tools",
            name,
            threadId,
            change: { section, name: tool, enabled },
          }),
        ).pipe(
          Effect.mapError((error) =>
            error._tag === "BotPanelError" ? invalid(error.message) : botFailure(error),
          ),
        );
        return { toolOverrides };
      }),
  ),
  t3_bot_case: McpToolAccess.writesThreads(
    (input) => [input.threadId ?? undefined],
    (input) =>
      Effect.gen(function* () {
        const { scope, caller } = yield* localCaller;
        yield* (yield* OrchestratorMcpService.OrchestratorMcpService).refuseReroute(scope);
        const { name, threadId, episode, action, event, source } = input;
        if (action !== "signal" && (event || source))
          return yield* invalid("Only signal accepts event and source.");
        if (action !== "resolve" && threadId === caller?.id)
          return yield* invalid("A bot cannot trigger its own chat.");
        const config = yield* ServerConfig.ServerConfig;
        return yield* Bots.withStore(config.stateDir, (store) =>
          Effect.gen(function* () {
            const outcome = yield* store.atDestination(name, threadId, () =>
              Effect.gen(function* () {
                if (action === "resolve") {
                  yield* store.resolve(name, episode);
                  return { status: "closed" as const };
                }
                if (action === "retry") return yield* store.retry(name, episode);
                if (!event || !source)
                  return yield* invalid("A signal needs a source and stable event ID.");
                return yield* store.signal({ name, episode, source, event });
              }),
            );
            if (outcome.status !== "sending") return outcome;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const sent = yield* service
              .sendToThread(scope, {
                threadId: ThreadId.make(outcome.threadId),
                message: outcome.message,
                mode: "queue",
                clientRequestId: outcome.key,
              })
              .pipe(
                Effect.onExit((exit) =>
                  store.finish(outcome, exit._tag === "Success").pipe(Effect.orDie),
                ),
              );
            return { status: "sent", threadId: sent.threadId, runId: sent.runId };
          }),
        ).pipe(Effect.mapError(mapFailure));
      }),
  ),
  t3_bot_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const config = yield* ServerConfig.ServerConfig;
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_bot_list");
      if (caller.thread.botPrincipal) {
        const { name, threadId, paused, pinned } = yield* selfProfile();
        return { bots: input.all ? [{ name, threadId, paused, pinned }] : [] };
      }
      const bots = yield* Bots.withStore(config.stateDir, (store) => store.list()).pipe(
        Effect.mapError(botFailure),
      );
      return {
        bots: bots.flatMap((bot) =>
          (!input.group || input.group === bot.groupName) &&
          (!input.name || input.name === bot.name) &&
          (input.all || (bot.threadId && bot.threadId !== caller.thread.threadId))
            ? [
                {
                  name: bot.name,
                  ...(bot.groupName ? { group: bot.groupName } : {}),
                  threadId: bot.threadId ? ThreadId.make(bot.threadId) : null,
                  paused: !!bot.paused,
                  pinned: bot.pinnedAt != null,
                },
              ]
            : [],
        ),
      };
    }),
  ),
  t3_bot_reply: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_bot_reply");
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const { threadId, runId } = input;
      // First apply the same scope and target checks as t3_thread_wait. Never return
      // structured output or history belonging to other conversations in this thread.
      const waited = yield* service.waitForThread(scope, { ...input, reply: true });
      const response = {
        threadId,
        runId,
        status: waited.status,
        timedOut: waited.timedOut,
        ...(waited.next ? { next: waited.next } : {}),
        answer: null,
        truncated: false,
      };
      if (input.cancel || waited.timedOut || waited.status !== "completed") return response;
      const threads = yield* ThreadManagementService;
      const { messages } = yield* threads
        .getThreadRecords(threadId, ["messages"], { messageRunIds: [runId] })
        .pipe(Effect.mapError(botFailure));
      if (
        waited.runId !== runId ||
        messages.some((m) => m.role === "user" && m.id.startsWith("bot-route:")) ||
        !messages.some(
          (m) =>
            m.role === "user" && m.runId === runId && m.senderThreadId === caller.thread.threadId,
        )
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This chat did not send that request.",
        });
      }
      const last = messages.findLast(
        (m) => m.role === "assistant" && m.runId === runId && !m.streaming && m.text.trim(),
      );
      if (!last) return response;
      const text = withoutWebhookUrlToken(last.text);
      const limit = input.maxChars ?? 4000;
      return { ...response, answer: text.slice(0, limit), truncated: text.length > limit };
    }),
  ),
  t3_bot_answer: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope } = yield* localCaller;
      return yield* (yield* OrchestratorMcpService.OrchestratorMcpService).answerBot(scope, input);
    }),
  ),
  t3_bot_route: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope } = yield* localCaller;
      return yield* (yield* OrchestratorMcpService.OrchestratorMcpService).routeBot(scope, input);
    }),
  ),
  t3_bot_send: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_bot_send");
        if (caller.thread.threadId === input.threadId)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A bot cannot send a message to its own thread.",
          });
        const config = yield* ServerConfig.ServerConfig;
        const bot = yield* Bots.withStore(config.stateDir, (store) =>
          store.message(input.name, input.message, input.threadId),
        ).pipe(Effect.mapError(botFailure));
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.sendToThread(scope, {
          threadId: input.threadId,
          message: bot.message,
          mode: "queue",
          clientRequestId: input.clientRequestId,
        });
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof BotToolkit.tools>;
export const layer = McpToolAccess.toLayer(BotToolkit, handlers);
