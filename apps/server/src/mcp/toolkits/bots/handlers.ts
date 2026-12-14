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
import { changeModel, threadTools, startConversation } from "../../../bots/BotPanel.ts";
import * as Bots from "../../../bots/Bots.ts";
import * as ServerConfig from "../../../config.ts";
import { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import { BotToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const isBotError = Schema.is(Bots.BotError);
const botFailure = (error: unknown) =>
  new OrchestratorMcpFailure({
    code: isBotError(error) ? "invalid_request" : "orchestration_error",
    message: isBotError(error) ? error.message : "Could not access this environment's bots.",
  });
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const mapFailure = (error: unknown) => (isMcpFailure(error) ? error : botFailure(error));

const localCaller = Effect.gen(function* () {
  const caller = yield* readCaller();
  yield* McpInvocationContext.requireThreadScope(caller.scope, "Bot management");
  yield* assertLiveCaller(caller);
  yield* assertNotLinked(caller, "manage this environment's bots");
  return caller;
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
) {
  const { caller: parent } = yield* localCaller;
  if (!parent) return yield* invalid("Start a bot from an active chat.");
  const config = yield* ServerConfig.ServerConfig;
  if (
    create &&
    !create.source &&
    (create.threshold !== undefined || create.windowMinutes !== undefined)
  )
    return yield* invalid("A threshold or time window needs an event source.");
  const providers = yield* (yield* ProviderRegistry).getProviders;
  return yield* Bots.withStore(config.stateDir, (store) =>
    Effect.gen(function* () {
      const pick = requested ?? (create ? undefined : (yield* store.get(name)).pendingModel);
      const selection = pick
        ? yield* validatePick(providers, pick, modes.runtimeMode)
        : parent.modelSelection;
      if (create) {
        yield* store.create({
          name,
          goal: create.goal,
          pendingModel: pick || !create.inboxOnly ? selection : undefined,
          groupName: create.group ?? null,
          memory: create.memory ?? null,
          threadId: null,
          source: create.source ?? null,
          threshold: create.threshold ?? 1,
          windowMinutes: create.windowMinutes ?? 10,
        });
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
        store,
        { action: "startThread", name, modelSelection: selection },
        { runtimeMode, interactionMode: modes.interactionMode },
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
    ({ name, modelSelection }, modes) =>
      start(name, modes, modelSelection).pipe(
        Effect.filterOrFail(
          (result) => result.threadId !== null,
          () => invalid("Missing bot conversation."),
        ),
      ),
    refused,
  ),
  t3_bot_get: McpToolAccess.readsAsCaller(({ name, includeMemory, includeTools }) =>
    Effect.gen(function* () {
      const caller = yield* localCaller;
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
            modelSelection: shell?.modelSelection ?? bot.pendingModel ?? null,
            group: bot.groupName ?? null,
            ...(includeMemory ? { memory: bot.memory ?? null } : {}),
            paused: !!bot.paused,
            dedicated: !!bot.dedicated,
            pinned: bot.pinnedAt != null,
            source: bot.source,
            threshold: bot.threshold,
            windowMinutes: bot.windowMinutes,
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
        if (!change && paused === undefined && pinned === undefined && !input.modelSelection)
          return yield* invalid("Supply at least one change.");
        const config = yield* ServerConfig.ServerConfig;
        return yield* Bots.withStore(config.stateDir, (store) =>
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
      const waited = yield* service.waitForThread(scope, input);
      const response = {
        threadId,
        runId,
        status: waited.status,
        timedOut: waited.timedOut,
        ...(waited.next ? { next: waited.next } : {}),
        answer: null,
        truncated: false,
      };
      if (waited.timedOut || waited.status !== "completed") return response;
      const threads = yield* ThreadManagementService;
      const { messages } = yield* threads
        .getThreadRecords(threadId, ["messages"], { messageRunIds: [runId] })
        .pipe(Effect.mapError(botFailure));
      if (
        waited.runId !== runId ||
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
