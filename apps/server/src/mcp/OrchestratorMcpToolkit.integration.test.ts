import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  isProviderNativeSubagentThread,
  MessageId,
  type ModelSelection,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { McpSchema, McpServer } from "effect/ai";

import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@t3tools/provider-testing/replayTranscript";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BotBasicMemory from "../bots/BotBasicMemory.ts";
import * as Bots from "../bots/Bots.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import * as BotPanel from "../bots/BotPanel.ts";
import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";

const layerOrchestratorToolkit = Layer.merge(
  McpHttpServer.layerOrchestratorToolkit,
  McpHttpServer.layerBotToolkit,
).pipe(Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})));

/** A task delegated here always has a local child thread. */
const localChild = (childThreadId: ThreadId | null): ThreadId => {
  if (childThreadId === null) throw new Error("expected a local delegated child");
  return childThreadId;
};

// Effect returns a declared tool failure as `isError` with its encoded payload
// as JSON text, never as `structuredContent`.

const parentThreadId = ThreadId.make("thread:mcp-orchestrator-parent");
const projectId = ProjectId.make("project:mcp-orchestrator");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexModel = "gpt-5.4";
const parentPrompt = "Keep this parent turn active while orchestration tools are tested.";
const delegatedPrompt = "Inspect the delegated API boundary and return the result.";
const delegatedResult = "Delegated API boundary inspected.";
const cancellationPrompt = "Remain active until the parent cancels this delegated task.";
const queuedFollowupPrompt = "Complete the queued follow-up and return the final result.";
const queuedFollowupResult = "Queued delegated follow-up completed.";
const decodeThreadRead = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);
const longFollowupResult = "Long delegated follow-up line. ".repeat(1_500);

const decodeDelegateTaskResult = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskResult);
const decodeThreadInterruptResult = Schema.decodeUnknownEffect(
  OrchestratorMcpThreadInterruptResult,
);
const decodeThreadSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);

const codexSelection = {
  instanceId: codexInstanceId,
  model: codexModel,
} satisfies ModelSelection;

const delegatedTaskStatusTranscriptFile = new URL(
  "../../testkit/fixtures/delegated_task_status/codex_transcript.ndjson",
  import.meta.url,
);

const readDelegatedTaskStatusTranscript = Effect.fn("readDelegatedTaskStatusTranscript")(
  function* (followupResult: string, viaBot: boolean) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(NodeURL.fileURLToPath(delegatedTaskStatusTranscriptFile));
    // The recording names the parent, then the child, after the fixture's titles; this test's differ.
    const threadNames = ["MCP replay parent", delegatedPrompt];
    const transcript = yield* decodeProviderReplayNdjson(
      text
        .replaceAll(queuedFollowupResult, followupResult)
        .replace(
          /\[T3 Code:[^\n]*?\\n\\nRemain active until the parent cancels this delegated task\./,
          (message) =>
            viaBot
              ? "Bot: Review\\n" +
                Bots.botRouting +
                "\\nReview only.\\n\\nSaved notes for Review:\\nKeep it brief.\\n\\n" +
                message
              : message,
        )
        .replace(
          /"name":"Replay fixture: delegated_task_status"/g,
          () => `"name":${JSON.stringify(threadNames.shift())}`,
        ),
    );
    // The recording ends when the recorder closes the app-server while the parent
    // turn is still open. This test keeps acting as that parent afterwards, and
    // replaying the exit would kill the shared process and fail the parent run.
    return {
      ...transcript,
      entries: transcript.entries.filter((entry) => entry.type !== "runtime_exit"),
    };
  },
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function makeProviderSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor>;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities:
          input.optionDescriptors === undefined
            ? null
            : { optionDescriptors: input.optionDescriptors },
      },
    ],
    slashCommands: [],
    skills: [{ name: "summary", path: "/skills/summary/SKILL.md", enabled: true }],
  };
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const layerMemorySecretStore = Layer.sync(ServerSecretStore.ServerSecretStore, () => {
  const stored = new Map<string, Uint8Array>();
  return ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
    set: (name, value) => Effect.sync(() => void stored.set(name, value)),
    create: (name, value) => Effect.sync(() => void stored.set(name, value)),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = stored.get(name);
        if (existing) return existing;
        const value = new Uint8Array(bytes).fill(7);
        stored.set(name, value);
        return value;
      }),
    remove: (name) => Effect.sync(() => void stored.delete(name)),
  });
});

const layerUnusedScheduledTaskStub = Layer.succeed(
  ScheduledTaskService.ScheduledTaskService,
  ScheduledTaskService.ScheduledTaskService.of({
    list: () => Effect.succeed({ tasks: [] }),
    find: () => Effect.succeed(null),
    findSettled: () => Effect.succeed(null),
    subscribeList: () => Stream.succeed({ tasks: [] }),
    upsert: () => Effect.die("ScheduledTaskService.upsert is unused in this test"),
    setEnabled: () => Effect.die("ScheduledTaskService.setEnabled is unused in this test"),
    delete: () => Effect.die("ScheduledTaskService.delete is unused in this test"),
    deleteForThread: () => Effect.die("unused in this test"),
    moveThreadTasks: () => Effect.die("unused in this test"),
    runNow: () => Effect.die("ScheduledTaskService.runNow is unused in this test"),
    rotateWebhookToken: () => Effect.die("unused in this test"),
    listWebhookDeliveries: () => Effect.die("unused in this test"),
    getWebhookDelivery: () => Effect.die("unused in this test"),
    triggerWebhook: () => Effect.die("unused in this test"),
  }),
);

describe("orchestrator MCP toolkit", () => {
  it.live.each([
    { label: "bot", result: queuedFollowupResult, latestSummary: queuedFollowupResult },
    { label: "distinct", result: queuedFollowupResult, latestSummary: queuedFollowupResult },
    { label: "long", result: longFollowupResult, latestSummary: longFollowupResult },
  ])("reports $label child results", ({ label, result, latestSummary }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("delegated-task-status");
      const rawTranscript = yield* readDelegatedTaskStatusTranscript(result, label === "bot");
      const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptWorkspace(rawTranscript, cwd),
      );
      const serverConfigLayer = Layer.effect(
        ServerConfig.ServerConfig,
        ProviderReplayHarness.makeReplayServerConfig("mcp-tools").pipe(Effect.orDie),
      ).pipe(Layer.provide(NodeServices.layer));
      const layerOrchestrator = ProviderReplayHarness.layerProviderReplay(
        {
          name: "delegated-task-status/codex",
          transcript,
          commands: [],
          runtimePolicyOverride: { cwd },
        },
        CodexOrchestratorReplayHarness,
        // The transcript ends before the parent's wake, so wakes are dropped.
        {
          serverConfigLayer,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            { offer: () => Effect.void, take: Effect.never },
          ),
        },
      );
      // SQL spans carry no bound parameters, so this records which thread each tool read.
      const threadRecordReads: Array<{
        readonly threadId: ThreadId;
        readonly fields: ReadonlyArray<string>;
      }> = [];
      // The parent replay has no frames for a new bot provider. Exercise the
      // undelivered path at the transport boundary. ThreadLaunchService tests real dispatch.
      const starts: ThreadManagementService.ThreadManagementSendInput[] = [];
      const layerOrchestration = Layer.merge(
        layerOrchestrator,
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.gen(function* () {
            const service = yield* ThreadManagementService.ThreadManagementService;
            return ThreadManagementService.ThreadManagementService.of({
              ...service,
              sendToThread: (input) => {
                if (!input.messageId.startsWith("bot-start:")) return service.sendToThread(input);
                starts.push(input);
                return Effect.fail(
                  new ThreadManagementService.ThreadManagementNoSteerableRunError({
                    threadId: input.threadId,
                    mode: "steer",
                  }),
                );
              },
              getThreadRecords: (threadId, fields, filter) =>
                Effect.sync(() => threadRecordReads.push({ threadId, fields })).pipe(
                  Effect.andThen(service.getThreadRecords(threadId, fields, filter)),
                ),
            });
          }),
        ).pipe(
          Layer.provide(
            ThreadManagementService.layer.pipe(
              Layer.provide(layerOrchestrator),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(
                CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
              ),
            ),
          ),
        ),
      );
      const provider = makeProviderSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: codexModel,
      });
      const reviewSelection = { instanceId: codexInstanceId, model: "review-model" };
      const layerProviderRegistry = ProviderRegistryMock.layer([
        {
          ...provider,
          models: [
            ...provider.models,
            { slug: reviewSelection.model, name: "Review", isCustom: false, capabilities: null },
          ],
        },
      ]);
      const launches: ThreadLaunchService.ThreadLaunchInput[] = [];
      const launchLayer = Layer.unwrap(
        Effect.gen(function* () {
          const host = yield* Orchestrator.OrchestratorV2;
          return Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.gen(function* () {
                launches.push(input);
                const threadId = ThreadId.make(input.commandId);
                yield* host.dispatch({
                  type: "thread.create",
                  threadId,
                  commandId: input.commandId,
                  projectId: input.projectId,
                  createdBy: input.createdBy,
                  creationSource: input.creationSource,
                  title: input.title,
                  modelSelection: input.modelSelection,
                  runtimeMode: input.runtimeMode,
                  interactionMode: input.interactionMode,
                  branch: null,
                  worktreePath: cwd,
                });
                return {
                  threadId,
                  projection: yield* host.getThreadProjection(threadId),
                  resumed: false,
                };
              }).pipe(Effect.orDie),
          });
        }),
      );
      const layerTest = layerOrchestratorToolkit.pipe(
        Layer.provideMerge(
          Layer.mock(ManagedProjectFolders)({
            namedProjectsRoot: cwd,
            ensureBotProject: Effect.succeed({ projectId }),
          }),
        ),
        Layer.provideMerge(launchLayer),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(layerOrchestration),
        Layer.provide(
          CodexOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(transcript).pipe(
            Layer.provide(McpProviderSessions.layer),
          ),
        ),
        Layer.provide(layerProviderRegistry),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(layerUnusedScheduledTaskStub),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({ workspaceScanDirectory: Effect.succeed }),
        ),
        Layer.provideMerge(
          SecretRequests.layer.pipe(
            Layer.provide(layerMemorySecretStore),
            Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
            Layer.provide(layerOrchestration),
          ),
        ),
        Layer.provide(
          Layer.merge(
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            HandoffTestkit.layerUnused,
          ),
        ),
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const parentCreate = yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:create"),
          threadId: parentThreadId,
          projectId,
          title: "MCP replay parent",
          modelSelection: codexSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:mcp-replay-parent:start"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:mcp-replay-parent:start"),
          text: parentPrompt,
          attachments: [],
          modelSelection: codexSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: parentCreate.sequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Parent provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-replay"),
          requestNamespace: "mcp-provider-session-replay-parent",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "mcp-provider-session-replay-parent",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const invoke = (name: string, args: Record<string, unknown>, scope = invocation) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

        if (label === "distinct") {
          // Reverse direction: the caller is a bot contacting an ordinary T3 thread.
          const config = yield* ServerConfig.ServerConfig;
          yield* Bots.withStore(config.stateDir, (store) =>
            Effect.gen(function* () {
              yield* store.create({
                name: "Manager",
                goal: "Coordinate",
                threshold: 1,
                windowMinutes: 10,
                source: null,
                threadId: null,
              });
              yield* store.bindDedicated(
                "Manager",
                yield* store.launchKey("Manager"),
                parentThreadId,
              );
            }),
          );
        }
        const delegationStartSequence = yield* orchestrator.getThreadEventSequence(parentThreadId);
        const delegatedCall = yield* invoke("delegate_task", {
          task: delegatedPrompt,
          target: {
            providerInstanceId: codexInstanceId,
            model: codexModel,
          },
          mode: "async",
          clientRequestId: "delegate-codex-replay-1",
        });
        const delegatedStart = yield* decodeDelegateTaskResult(
          delegatedCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegatedStart.childRunId).not.toBeNull();
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: delegationStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "context-transfer.created" &&
                stored.event.payload.type === "subagent_result" &&
                stored.event.payload.sourceThreadId === delegatedStart.childThreadId &&
                stored.event.payload.sourcePoint.runId === delegatedStart.childRunId,
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Delegated result transfer was not created."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const delegatedStatusCall = yield* invoke("task_status", {
          taskId: delegatedStart.taskId,
        });
        const delegated = yield* decodeDelegateTaskResult(
          delegatedStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(delegated).toMatchObject({
          status: "completed",
          summary: delegatedResult,
          providerInstanceId: codexInstanceId,
          hasPendingChildRuns: false,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });
        expect(delegated.resultContextTransferId).not.toBeNull();

        const delegatedChild = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(delegatedChild.thread.lineage.relationshipToParent).toBe("subagent");
        expect(isProviderNativeSubagentThread(delegatedChild.thread)).toBe(false);
        const followupStartSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        if (label === "bot") {
          const config = yield* ServerConfig.ServerConfig;
          const profile = {
            name: "Review",
            goal: "Review only.",
            groupName: "Research",
            memory: "Keep it brief.",
            threshold: 1,
            windowMinutes: 10,
            source: null,
            threadId: localChild(delegated.childThreadId),
          };
          yield* BotPanel.manage(config.stateDir, {
            action: "create",
            profile: { ...profile, threadId: null },
          });
          yield* Bots.withStore(config.stateDir, (store) =>
            Effect.gen(function* () {
              const key = yield* store.launchKey(profile.name);
              yield* store.bindDedicated(profile.name, key, profile.threadId);
            }),
          );
          yield* BotPanel.manage(config.stateDir, {
            action: "create",
            profile: { ...profile, name: "Private", threadId: null },
          });
          yield* BotPanel.manage(config.stateDir, {
            action: "create",
            profile: { ...profile, name: "Self", threadId: parentThreadId },
          });
          const create = {
            name: "Docs",
            modelSelection: reviewSelection,
            goal: "Review docs",
            group: "Writing",
            memory: "Be concise",
            source: "docs.changed",
            threshold: 2,
          };
          expect(
            (yield* invoke("t3_bot_create", { name: "Invalid", goal: "Review", threshold: 2 }))
              .isError,
          ).toBe(true);
          expect(
            (yield* invoke("t3_bot_create", {
              ...create,
              modelSelection: { ...reviewSelection, model: "unknown" },
            })).isError,
          ).toBe(true);
          const made = yield* invoke("t3_bot_create", create);
          const memory = () => BotBasicMemory.statuses(config.stateDir, invocation.environmentId);
          expect((yield* memory()).get("Docs")?.state).toBe("on");
          expect(made.structuredContent).toEqual({
            startPending: true,
            name: "Docs",
            group: "Writing",
            modelSelection: reviewSelection,
            runtimeMode: "auto",
            threadId: expect.any(String),
          });
          expect((yield* invoke("t3_bot_create", { ...create, goal: "Replace" })).isError).toBe(
            true,
          );
          expect(launches).toHaveLength(1);
          expect(launches[0]).toMatchObject({
            createdBy: "agent",
            creationSource: "mcp",
            modelSelection: reviewSelection,
            runtimeMode: "auto",
          });
          expect(launches[0]?.initialMessage).toBeUndefined();
          const created = yield* Bots.withStore(config.stateDir, (store) => store.get("Docs"));
          expect(starts).toHaveLength(1);
          expect(starts[0]!.text).toContain("solo lectura");
          expect(starts[0]!.text).not.toContain("Be concise");
          expect(starts[0]!.messageId).toMatch(/^bot-start:/);
          expect(
            (yield* invoke("t3_bot_start", { name: "Docs", threadId: created.threadId }))
              .structuredContent,
          ).toMatchObject({ threadId: created.threadId, startPending: true });
          expect(starts).toHaveLength(2);
          expect(starts[1]).toEqual(starts[0]);
          expect(launches).toHaveLength(1);
          expect(created).toMatchObject({
            goal: "Review docs",
            memory: "Be concise",
            threshold: 2,
            windowMinutes: 10,
          });
          expect((yield* invoke("t3_bot_list", { group: "Writing" })).structuredContent).toEqual({
            bots: [
              {
                name: "Docs",
                group: "Writing",
                threadId: created.threadId,
                pinned: false,
                paused: false,
              },
            ],
          });
          const docs = { name: "Docs", threadId: created.threadId };
          const watch = {
            ...docs,
            server: "mock-feed",
            operation: "save",
            instruction: "Watch for invoices",
          };
          expect((yield* invoke("t3_bot_watch", watch)).structuredContent).toMatchObject({
            watches: [{ status: "pending", polling: false, pollIntervalSeconds: 300 }],
          });
          const interval = { ...docs, server: watch.server, operation: "interval" };
          expect(
            (yield* invoke("t3_bot_watch", { ...interval, pollIntervalSeconds: 15 }))
              .structuredContent,
          ).toMatchObject({
            watches: [{ instruction: watch.instruction, polling: false, pollIntervalSeconds: 15 }],
          });
          expect(
            yield* Effect.flip(invoke("t3_bot_watch", { ...interval, pollIntervalSeconds: 0 })),
          ).toMatchObject({ code: -32602 });
          expect((yield* invoke("t3_bot_get", { name: "Docs" })).structuredContent).toMatchObject({
            watches: [{ pollIntervalSeconds: 15 }],
          });
          expect((yield* invoke("t3_bot_watch", { ...watch, threadId: "stale" })).isError).toBe(
            true,
          );
          expect(
            (yield* BotPanel.manage(config.stateDir, { action: "list" })).watches,
          ).toHaveLength(1);
          expect(
            (yield* invoke("t3_bot_watch", { ...watch, operation: "pause" })).structuredContent,
          ).toMatchObject({ watches: [{ status: "paused" }] });
          expect(
            (yield* invoke("t3_bot_watch", { ...watch, operation: "remove" })).structuredContent,
          ).toEqual({ watches: [] });
          expect((yield* invoke("t3_bot_get", { name: "Docs" })).structuredContent).toMatchObject({
            modelSelection: reviewSelection,
          });
          expect(
            (yield* invoke("t3_bot_update", {
              ...docs,
              modelSelection: { ...reviewSelection, model: "unknown" },
            })).isError,
          ).toBe(true);
          expect(
            (yield* invoke("t3_bot_update", { ...docs, modelSelection: codexSelection }))
              .structuredContent,
          ).toMatchObject({ ...docs, modelSelection: codexSelection });
          expect((yield* invoke("t3_bot_get", { name: "Docs" })).structuredContent).toMatchObject({
            modelSelection: codexSelection,
          });
          yield* BotPanel.manage(config.stateDir, {
            action: "model",
            name: "Docs",
            threadId: ThreadId.make(created.threadId!),
            modelSelection: reviewSelection,
          });
          expect((yield* invoke("t3_bot_get", { name: "Docs" })).structuredContent).toMatchObject({
            modelSelection: reviewSelection,
          });
          const edited = yield* invoke("t3_bot_update", {
            ...docs,
            group: "Editorial",
            goal: "Proofread",
            paused: true,
          });
          expect(edited.structuredContent).toEqual({ ...docs, paused: true, pinned: false });
          expect(
            (yield* invoke("t3_bot_update", { ...docs, pinned: true })).structuredContent,
          ).toEqual({ ...docs, pinned: true, paused: true });
          const pinned = yield* BotPanel.manage(config.stateDir, { action: "list" });
          expect(pinned.bots.find((b) => b.name === "Docs")?.pinnedAt).toEqual(expect.any(Number));
          yield* BotPanel.manage(config.stateDir, { action: "pin", name: "Docs", pinned: false });
          expect((yield* invoke("t3_bot_get", { name: "Docs" })).structuredContent).toMatchObject({
            pinned: false,
          });
          expect(
            (yield* invoke("t3_bot_get", { name: "Docs" })).structuredContent,
          ).not.toHaveProperty("memory");
          expect(
            (yield* invoke("t3_bot_get", { name: "Docs", includeMemory: true })).structuredContent,
          ).toMatchObject({
            ...docs,
            goal: "Proofread",
            group: "Editorial",
            memory: "Be concise",
            paused: true,
            source: "docs.changed",
            threshold: 2,
          });
          expect(
            (yield* invoke("t3_bot_update", {
              ...docs,
              paused: false,
              clear: ["memory", "group", "source"],
            })).structuredContent,
          ).toMatchObject({ paused: false });
          expect(
            (yield* invoke("t3_bot_get", { name: "Docs", includeMemory: true })).structuredContent,
          ).toMatchObject({ memory: null, group: null, source: null });
          const tool = { ...docs, section: "skills", tool: "summary" };
          expect(
            (yield* invoke("t3_bot_tools", { ...tool, tool: "missing", enabled: true })).isError,
          ).toBe(true);
          expect(
            (yield* invoke("t3_bot_get", { name: "Docs", includeTools: true })).structuredContent,
          ).toMatchObject({ tools: { skills: [{ name: "summary", enabled: true }] } });
          expect(
            (yield* invoke("t3_bot_tools", { ...tool, enabled: false })).structuredContent,
          ).toMatchObject({ toolOverrides: { skills: { summary: false } } });
          expect(
            (yield* invoke("t3_bot_tools", { ...tool, enabled: null })).structuredContent,
          ).toEqual({ toolOverrides: { skills: {} } });
          const inbox = { name: "Intake", threadId: null };
          expect(
            (yield* invoke("t3_bot_create", {
              name: "Intake",
              goal: "Collect",
              source: "issue",
              inboxOnly: true,
              modelSelection: codexSelection,
            })).structuredContent,
          ).toMatchObject(inbox);
          expect(
            (yield* invoke("t3_bot_list", { all: true, name: "Intake" })).structuredContent,
          ).toEqual({ bots: [{ ...inbox, pinned: false, paused: false }] });
          expect((yield* invoke("t3_bot_get", { name: "Intake" })).structuredContent).toMatchObject(
            { modelSelection: codexSelection },
          );
          expect(
            (yield* invoke("t3_bot_update", { ...inbox, modelSelection: reviewSelection }))
              .structuredContent,
          ).toMatchObject({ modelSelection: reviewSelection });
          const episode = { ...inbox, episode: "issue.1" };
          const signal = { ...episode, action: "signal", source: "issue", event: "event.1" };
          expect((yield* invoke("t3_bot_case", signal)).structuredContent).toEqual({
            status: "ready",
            count: 1,
          });
          expect((yield* invoke("t3_bot_case", signal)).structuredContent).toEqual({
            status: "open",
          });
          expect((yield* invoke("t3_bot_get", { name: "Intake" })).structuredContent).toMatchObject(
            { cases: [{ episode: "issue.1", status: "ready" }] },
          );
          expect(
            (yield* invoke("t3_bot_case", { ...episode, action: "resolve" })).structuredContent,
          ).toEqual({ status: "closed" });
          expect((yield* invoke("t3_bot_case", { ...episode, action: "retry" })).isError).toBe(
            true,
          );
          expect(
            (yield* invoke("t3_bot_start", { name: "Intake" })).structuredContent,
          ).toMatchObject({
            threadId: expect.any(String),
            runtimeMode: "auto",
            modelSelection: reviewSelection,
          });
          expect(starts).toHaveLength(2);
          expect((yield* memory()).get("Intake")?.state).toBe("on");
          expect((yield* invoke("t3_bot_delete", inbox)).isError).toBe(true);
          expect((yield* invoke("t3_bot_update", { ...inbox, paused: true })).isError).toBe(true);
          expect((yield* invoke("t3_bot_delete", docs)).structuredContent).toEqual({
            deleted: "Docs",
          });
          expect((yield* invoke("t3_bot_get", { name: "Docs" })).isError).toBe(true);
          expect(
            (yield* orchestrator.getThreadProjection(ThreadId.make(created.threadId!))).thread
              .title,
          ).toBe("Docs");
          const other = yield* invoke("t3_bot_list", { group: "Other" });
          expect(other.structuredContent).toEqual({ bots: [] });
          const listed = yield* invoke("t3_bot_list", { group: "Research" });
          expect(listed.structuredContent).toEqual({
            bots: [
              {
                name: profile.name,
                group: "Research",
                threadId: profile.threadId,
                pinned: false,
                paused: false,
              },
            ],
          });
          const self = yield* invoke("t3_bot_send", {
            name: "Self",
            threadId: parentThreadId,
            message: "Loop",
          });
          expect(self.isError).toBe(true);
          const mismatch = yield* invoke("t3_bot_send", {
            name: "Self",
            threadId: profile.threadId,
            message: "Wrong destination",
          });
          expect(mismatch.isError).toBe(true);
        }
        const runningFollowupCall = yield* invoke("t3_thread_send", {
          threadId: localChild(delegated.childThreadId),
          message: cancellationPrompt,
          clientRequestId: "delegated-child-replay-running-1",
        });
        const runningFollowup = yield* decodeThreadSendResult(
          runningFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: followupStartSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "provider-turn.updated" &&
                stored.event.payload.status === "running",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up provider turn did not start."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const queuedFollowupCall = yield* invoke(
          label === "bot" ? "t3_bot_send" : "t3_thread_send",
          {
            threadId: localChild(delegated.childThreadId),
            message: queuedFollowupPrompt,
            ...(label === "bot" ? { name: "Review" } : { mode: "queue" }),
            clientRequestId: "delegated-child-replay-queued-1",
          },
        );
        const queuedFollowup = yield* decodeThreadSendResult(
          queuedFollowupCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(queuedFollowup).toMatchObject({
          status: "queued",
          delivery: "queued",
        });

        const pendingProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        const followupTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter(
          (task) => task.childThreadId === delegated.childThreadId && task.id !== delegated.taskId,
        );
        expect(followupTasks).toHaveLength(2);
        expect(followupTasks.every((task) => task.result === null)).toBe(true);
        expect(followupTasks.map((task) => task.id)).toEqual([
          runningFollowup.taskId,
          queuedFollowup.taskId,
        ]);
        expect(pendingProjection.runs.find((run) => run.id === delegated.childRunId)?.status).toBe(
          "completed",
        );
        expect(pendingProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "running",
        );
        expect(pendingProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "queued",
        );
        expect(
          (yield* orchestrator.getThreadProjection(parentThreadId)).runs.some(
            (run) => run.status === "running",
          ),
        ).toBe(true);

        const recordReadCountBefore = threadRecordReads.length;
        const pendingStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const pendingStatus = yield* decodeDelegateTaskResult(
          pendingStatusCall.structuredContent,
        ).pipe(Effect.orDie);
        expect(
          threadRecordReads
            .slice(recordReadCountBefore)
            .some(({ fields }) => fields.includes("turnItems")),
        ).toBe(false);
        expect(pendingStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: true,
          latestTerminalRunId: delegated.childRunId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: null,
          latestTerminalResultContextTransferId: null,
        });

        const finalSequence = yield* orchestrator.getThreadEventSequence(
          localChild(delegated.childThreadId),
        );
        const interruptCall = yield* invoke("t3_thread_interrupt", {
          threadId: localChild(delegated.childThreadId),
          runId: runningFollowup.runId,
          reason: "Allow the queued replay follow-up to run.",
          clientRequestId: "interrupt-delegated-child-replay-1",
        });
        const interrupt = yield* decodeThreadInterruptResult(interruptCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(interrupt).toMatchObject({
          runId: runningFollowup.runId,
          status: "interrupt_requested",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: localChild(delegated.childThreadId),
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queuedFollowup.runId &&
                (stored.event.payload.status === "completed" ||
                  stored.event.payload.status === "failed"),
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Queued follow-up did not complete."),
                onSome: () => Effect.void,
              }),
            ),
          );

        const finalProjection = yield* orchestrator.getThreadProjection(
          localChild(delegated.childThreadId),
        );
        expect(finalProjection.runs.find((run) => run.id === runningFollowup.runId)?.status).toBe(
          "interrupted",
        );
        expect(finalProjection.runs.find((run) => run.id === queuedFollowup.runId)?.status).toBe(
          "completed",
        );
        expect(
          finalProjection.turnItems.find(
            (item) => item.runId === runningFollowup.runId && item.type === "run_interrupt_result",
          ),
        ).toMatchObject({
          message: "Stopped by an agent: Allow the queued replay follow-up to run.",
        });
        yield* orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: finalSequence,
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "subagent.updated" &&
                stored.event.payload.id === followupTasks[1]!.id &&
                stored.event.payload.status === "completed",
            ),
            Stream.runHead,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.die("Follow-up task did not settle."),
                onSome: () => Effect.void,
              }),
            ),
          );
        const finishedParent = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[0]!.id)?.status,
        ).toBe("interrupted");
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id),
        ).toMatchObject({
          status: "completed",
          result,
        });
        expect(
          finishedParent.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === delegated.childThreadId,
          ),
        ).toHaveLength(3);
        expect(
          finishedParent.subagents.find((task) => task.id === followupTasks[1]!.id)
            ?.completionDelivery?.state,
        ).toBe("claimed");
        const finalStatusCall = yield* invoke("task_status", {
          taskId: delegated.taskId,
        });
        const finalStatus = yield* decodeDelegateTaskResult(finalStatusCall.structuredContent).pipe(
          Effect.orDie,
        );
        expect(finalStatus).toMatchObject({
          childRunId: delegated.childRunId,
          status: "completed",
          summary: delegatedResult,
          resultContextTransferId: delegated.resultContextTransferId,
          hasPendingChildRuns: false,
          latestTerminalRunId: queuedFollowup.runId,
          latestTerminalStatus: "completed",
          latestTerminalSummary: latestSummary,
        });
        const followupTransfer = finishedParent.contextTransfers.find(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourcePoint.runId === queuedFollowup.runId,
        );
        expect(followupTransfer).toBeDefined();
        expect(finalStatus.latestTerminalResultContextTransferId).toBe(followupTransfer?.id);
        expect(finalStatus.latestTerminalResultContextTransferId).not.toBe(
          delegated.resultContextTransferId,
        );
        const transferReads: Array<string> = [];
        const messageReads: Array<string> = [];
        const runReads: Array<string> = [];
        const projectionTableReads: Array<string> = [];
        const acknowledgementReads: Array<string> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              const query = span.attributes.get("db.query.text");
              if (typeof query !== "string") return;
              let parent = Option.getOrUndefined(span.parent);
              while (parent?._tag === "Span") {
                if (
                  parent.name === "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution"
                ) {
                  acknowledgementReads.push(query);
                  break;
                }
                parent = Option.getOrUndefined(parent.parent);
              }
              for (const [, table] of query.matchAll(/FROM orchestration_v2_projection_(\w+)/gi)) {
                projectionTableReads.push(table!);
              }
              if (/SELECT[\s\S]*FROM orchestration_v2_projection_context_transfers/i.test(query)) {
                transferReads.push(query);
              }
              if (/SELECT\s+payload_json\s+FROM orchestration_v2_projection_runs/i.test(query)) {
                runReads.push(query);
              }
              if (
                /SELECT\s+payload_json\s+FROM orchestration_v2_projection_messages/i.test(query)
              ) {
                messageReads.push(query);
              }
            };
            return span;
          },
        });
        const wait = yield* invoke(
          "t3_thread_wait",
          { threadId: delegated.childThreadId, runId: queuedFollowup.runId },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(wait.isError).not.toBe(true);
        const expectedWait = {
          threadId: delegated.childThreadId,
          runId: queuedFollowup.runId,
          status: "completed",
          timedOut: false,
        };
        expect(wait.structuredContent).toEqual(expectedWait);
        expect(messageReads).toEqual([]);
        expect(transferReads).toHaveLength(0);
        const settledWait = yield* invoke(
          "t3_thread_wait",
          {
            threadId: delegated.childThreadId,
            runId: queuedFollowup.runId,
            untilDelegatedWorkSettled: true,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(settledWait.isError).not.toBe(true);
        expect(settledWait.structuredContent).toMatchObject({
          ...expectedWait,
          resultRun: { runId: queuedFollowup.runId, status: "completed" },
        });
        expect(messageReads.length).toBeGreaterThan(0);
        expect(
          messageReads.filter((query) => query.includes("$.notification.source.kind")),
        ).toHaveLength(1);
        // The earlier delegated run is not this run's work, so no thread-wide pending read runs.
        expect(
          messageReads.filter((query) => !query.includes("$.notification.source.kind")),
        ).toHaveLength(0);
        const parentlessRead = yield* invoke(
          "t3_thread_read",
          {
            threadId: delegated.childThreadId,
            limit: 100,
            maxCharsPerItem: result === "😀" ? 1 : 50_000,
          },
          { ...invocation, thread: undefined },
        ).pipe(Effect.withTracer(tracer));
        expect(parentlessRead.isError).not.toBe(true);
        expect(transferReads).toHaveLength(0);
        const afterParentlessRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterParentlessRead.subagents.find((task) => task.id === queuedFollowup.taskId)
            ?.completionDelivery?.state,
        ).toBe("claimed");

        const read = yield* invoke("t3_thread_read", {
          threadId: delegated.childThreadId,
          limit: 100,
          ...(result === "😀" ? { maxCharsPerItem: 1 } : {}),
        }).pipe(Effect.withTracer(tracer));
        expect(read.isError).not.toBe(true);
        expect(transferReads.length).toBeGreaterThan(0);
        const firstPage = yield* decodeThreadRead(read.structuredContent);
        const finalItem = firstPage.items.find((item) => item.text === result.slice(0, 500));
        expect(finalItem).toBeDefined();
        if (result.length > 500) {
          yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: result.length,
          });
        } else {
          expect(read.structuredContent).toEqual(parentlessRead.structuredContent);
        }
        let text = finalItem!.text ?? "";
        let nextTextOffset = finalItem?.nextTextOffset ?? null;
        while (nextTextOffset !== null) {
          const beforeContinuation = yield* orchestrator.getThreadProjection(parentThreadId);
          expect(
            beforeContinuation.subagents.find((task) => task.id === queuedFollowup.taskId)
              ?.completionDelivery?.state,
          ).toBe("claimed");
          const continuation = yield* invoke("t3_thread_read", {
            threadId: delegated.childThreadId,
            itemId: finalItem!.itemId,
            textOffset: nextTextOffset,
            maxCharsPerItem: 50_000,
          }).pipe(Effect.withTracer(tracer));
          const nextPage = yield* decodeThreadRead(continuation.structuredContent);
          text += nextPage.items[0]?.text ?? "";
          nextTextOffset = nextPage.items[0]?.nextTextOffset ?? null;
        }
        expect(text).toBe(result);
        if (label === "bot" || label === "distinct") {
          const reply = yield* invoke("t3_bot_reply", {
            threadId: delegated.childThreadId,
            runId: queuedFollowup.runId,
          });
          expect(reply.structuredContent).toEqual({
            ...expectedWait,
            answer: result,
            truncated: false,
          });
          const short = yield* invoke("t3_bot_reply", {
            threadId: delegated.childThreadId,
            runId: queuedFollowup.runId,
            maxChars: 6,
          });
          expect(short.structuredContent).toMatchObject({
            answer: result.slice(0, 6),
            truncated: true,
          });
          const earlier = yield* invoke("t3_bot_reply", {
            threadId: delegated.childThreadId,
            runId: delegated.childRunId,
          });
          expect(earlier.structuredContent).toMatchObject({ answer: delegatedResult });
          const unrelated = yield* invoke(
            "t3_bot_reply",
            { threadId: delegated.childThreadId, runId: queuedFollowup.runId },
            { ...invocation, thread: undefined },
          ).pipe(Effect.flip);
          expect(unrelated.message).toContain("not found");
        }
        // The acknowledgement reads the task and its spawning run by id, not the parent's history.
        expect(acknowledgementReads.length).toBeGreaterThan(0);
        expect(
          acknowledgementReads.filter(
            (query) =>
              /FROM orchestration_v2_projection_(nodes|run_attempts)\b/.test(query) ||
              (/FROM orchestration_v2_projection_runs\b/.test(query) &&
                !query.includes("AND run_id IN")) ||
              (/FROM orchestration_v2_projection_subagents\b/.test(query) &&
                !query.includes("AND subagent_id IN")),
          ),
        ).toEqual([]);
        const afterRead = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(
          afterRead.subagents.find((task) => task.id === queuedFollowup.taskId)?.completionDelivery
            ?.state,
        ).toBe("acknowledged");

        const messageReadsBeforeCapabilities = messageReads.length;
        const tableReadsBeforeCapabilities = projectionTableReads.length;
        const capabilities = yield* invoke("orchestrator_capabilities", {}).pipe(
          Effect.withTracer(tracer),
        );
        expect(capabilities.isError).not.toBe(true);
        expect(messageReads).toHaveLength(messageReadsBeforeCapabilities);
        // The caller check reads only the thread row, never its history.
        expect(new Set(projectionTableReads.slice(tableReadsBeforeCapabilities))).toEqual(
          new Set(["threads"]),
        );
        const runReadsBeforeStatus = runReads.length;
        const transferReadsBeforeStatus = transferReads.length;
        const threadRecordReadsBeforeStatus = threadRecordReads.length;
        const statusAgain = yield* invoke("task_status", { taskId: delegated.taskId }).pipe(
          Effect.withTracer(tracer),
        );
        expect(statusAgain.isError).not.toBe(true);
        // A task wait reads result transfers and runs from the child; the parent's stay unread.
        expect(runReads).toHaveLength(runReadsBeforeStatus + 1);
        expect(transferReads).toHaveLength(transferReadsBeforeStatus + 1);
        expect(
          threadRecordReads
            .slice(threadRecordReadsBeforeStatus)
            .filter(({ fields }) => fields.includes("runs") || fields.includes("contextTransfers"))
            .map(({ threadId }) => threadId),
        ).toEqual([delegated.childThreadId]);
      }).pipe(Effect.provide(layerTest));
    }),
  );
});
