import {
  RunId,
  ModelSelection,
  OrchestratorMcpModelSelection,
  OrchestratorMcpThreadStatus,
  OrchestratorMcpThreadWaitResult,
  BotGroup,
  BotPanelResult,
  ThreadToolOverrides,
  TrimmedNonEmptyString,
  BotProfile,
  BotMemory,
  BotKey,
  RuntimeMode,
  BotName,
  BotMessage,
  ThreadId,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import { ThreadLaunchService } from "../../../orchestration-v2/ThreadLaunchService.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../../../config.ts";
import * as Schema from "effect/Schema";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
const botDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  OrchestratorMcpService.OrchestratorMcpService,
  ServerConfig.ServerConfig,
  FileSystem.FileSystem,
  Path.Path,
];
const launchDependencies = [
  ...botDependencies,
  ManagedProjectFolders,
  ThreadLaunchService,
  ProviderRegistry,
];
const BotCreateTool = Tool.make("t3_bot_create", {
  description:
    "Create a persistent bot with a unique name, goal and empty chat on this machine. Choose modelSelection from orchestrator_capabilities or inherit your model. At most Auto permissions. Optional source is an existing event adapter key. No message sent. inboxOnly skips the chat until t3_bot_start.",
  parameters: Schema.Struct({
    name: BotName,
    inboxOnly: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    goal: BotProfile.fields.goal,
    group: Schema.optional(BotGroup),
    memory: Schema.optional(BotMemory),
    source: Schema.optional(BotKey),
    threshold: Schema.optional(BotProfile.fields.threshold),
    windowMinutes: Schema.optional(BotProfile.fields.windowMinutes),
  }),
  success: Schema.Struct({
    name: BotName,
    group: Schema.optionalKey(BotGroup),
    threadId: Schema.NullOr(ThreadId),
    runtimeMode: Schema.NullOr(RuntimeMode),
    modelSelection: Schema.NullOr(ModelSelection),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: launchDependencies,
})
  .annotate(Tool.Title, "Create a bot")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotListTool = Tool.make("t3_bot_list", {
  description:
    "List other bots for messaging. all includes self and inbox-only profiles (threadId null). Use name and current threadId for changes.",
  parameters: Schema.Struct({
    name: Schema.optional(BotName),
    group: Schema.optional(BotGroup),
    all: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    bots: Schema.Array(
      Schema.Struct({
        name: BotName,
        group: Schema.optionalKey(BotGroup),
        threadId: Schema.NullOr(ThreadId),
        paused: Schema.Boolean,
        pinned: Schema.Boolean,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: botDependencies,
})
  .annotate(Tool.Title, "List bots")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotSendTool = Tool.make("t3_bot_send", {
  description:
    "Send a direct message to a bot. Use the name and threadId from t3_bot_list. Queue one turn with its goal. To relay its answer here, call t3_bot_reply with the returned threadId and runId. Never resend to retrieve a reply.",
  parameters: Schema.Struct({
    name: BotName,
    threadId: ThreadId,
    message: BotMessage,
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: OrchestratorMcpThreadSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: botDependencies,
})
  .annotate(Tool.Title, "Message a bot")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BotReplyTool = Tool.make("t3_bot_reply", {
  description:
    "Get only the final answer to this chat's t3_bot_send or queued t3_thread_send, including bot to project chat. On timeout without next, repeat with the same IDs. Never resend.",
  parameters: Schema.Struct({
    threadId: ThreadId,
    runId: RunId,
    timeoutMs: Schema.optional(Schema.Finite),
    maxChars: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20000 }))),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    runId: RunId,
    status: OrchestratorMcpThreadStatus,
    timedOut: Schema.Boolean,
    next: OrchestratorMcpThreadWaitResult.fields.next,
    answer: Schema.NullOr(Schema.String),
    truncated: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: botDependencies,
})
  .annotate(Tool.Title, "Read a bot reply")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const common = {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: botDependencies,
} as const;
const destination = { name: BotName, threadId: Schema.NullOr(ThreadId) };
const toolState = Schema.Array(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean }));
const catalogDependencies = [
  ...botDependencies,
  ProjectService,
  ServerSettingsService,
  ProviderRegistry,
];
const BotGetTool = Tool.make("t3_bot_get", {
  ...common,
  dependencies: catalogDependencies,
  description:
    "Read one bot's modelSelection, goal, group, event rule, open cases and thread tool overrides. includeTools lists available skills and MCP servers. Request private memory only when needed.",
  parameters: Schema.Struct({
    name: BotName,
    includeMemory: Schema.optional(Schema.Boolean),
    includeTools: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    ...destination,
    goal: BotProfile.fields.goal,
    group: Schema.NullOr(BotGroup),
    memory: Schema.optionalKey(Schema.NullOr(BotMemory)),
    dedicated: Schema.Boolean,
    pinned: Schema.Boolean,
    paused: Schema.Boolean,
    source: BotProfile.fields.source,
    threshold: BotProfile.fields.threshold,
    windowMinutes: BotProfile.fields.windowMinutes,
    cases: BotPanelResult.fields.cases,
    modelSelection: Schema.NullOr(ModelSelection),
    toolOverrides: Schema.optionalKey(ThreadToolOverrides),
    tools: Schema.optionalKey(Schema.Struct({ mcpServers: toolState, skills: toolState })),
  }),
})
  .annotate(Tool.Title, "Inspect a bot")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const BotStartTool = Tool.make("t3_bot_start", {
  ...common,
  dependencies: launchDependencies,
  description:
    "Start an inbox chat using modelSelection, the saved model, or your model in that order. At most Auto permissions.",
  parameters: Schema.Struct({
    name: BotName,
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
  }),
  success: Schema.Struct({
    name: BotName,
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    modelSelection: ModelSelection,
  }),
})
  .annotate(Tool.Title, "Start a bot chat")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const BotUpdateTool = Tool.make("t3_bot_update", {
  ...common,
  dependencies: [...botDependencies, ProviderRegistry, SecureRandom.SecureRandom],
  description:
    "Edit only supplied bot fields. Set modelSelection from orchestrator_capabilities for the current or future chat. threadId is the current destination (null for inbox). pinned fixes the bot at the top of the sidebar. paused affects events only. linkTo replaces the chat with an existing thread. clear removes fields.",
  parameters: Schema.Struct({
    ...destination,
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    goal: Schema.optional(BotProfile.fields.goal),
    group: Schema.optional(BotGroup),
    memory: Schema.optional(BotMemory),
    source: Schema.optional(BotKey),
    threshold: Schema.optional(BotProfile.fields.threshold),
    windowMinutes: Schema.optional(BotProfile.fields.windowMinutes),
    paused: Schema.optional(Schema.Boolean),
    pinned: Schema.optional(Schema.Boolean),
    linkTo: Schema.optional(ThreadId),
    clear: Schema.optional(Schema.Array(Schema.Literals(["group", "memory", "source", "thread"]))),
  }),
  success: Schema.Struct({
    ...destination,
    pinned: Schema.Boolean,
    paused: Schema.Boolean,
    modelSelection: Schema.optionalKey(ModelSelection),
  }),
})
  .annotate(Tool.Title, "Update a bot")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const BotDeleteTool = Tool.make("t3_bot_delete", {
  ...common,
  description:
    "Permanently delete the named bot, memory, events and cases only on explicit user request. Keeps the chat and schedules. Pass its current threadId or null for inbox.",
  parameters: Schema.Struct(destination),
  success: Schema.Struct({ deleted: BotName }),
})
  .annotate(Tool.Title, "Delete a bot")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const BotCaseTool = Tool.make("t3_bot_case", {
  ...common,
  description:
    "Resolve a bot episode, retry a failed delivery, or signal a real event (source and stable event ID required). Signal or retry can queue a turn. Use null threadId for inbox.",
  parameters: Schema.Struct({
    ...destination,
    episode: BotKey,
    action: Schema.Literals(["resolve", "retry", "signal"]),
    source: Schema.optional(BotKey),
    event: Schema.optional(BotKey),
  }),
  success: Schema.Struct({
    status: Schema.String,
    count: Schema.optionalKey(Schema.Int),
    threadId: Schema.optionalKey(ThreadId),
    runId: Schema.optionalKey(OrchestratorMcpThreadSendResult.fields.runId),
  }),
})
  .annotate(Tool.Title, "Manage a bot case")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const BotToolsTool = Tool.make("t3_bot_tools", {
  ...common,
  dependencies: [...catalogDependencies, SecureRandom.SecureRandom],
  description:
    "Set one configured MCP server or skill for the bot's entire thread. enabled null restores the default. Read overrides with t3_bot_get.",
  parameters: Schema.Struct({
    name: BotName,
    threadId: ThreadId,
    section: Schema.Literals(["skills", "mcpServers"]),
    tool: TrimmedNonEmptyString,
    enabled: Schema.NullOr(Schema.Boolean),
  }),
  success: Schema.Struct({ toolOverrides: ThreadToolOverrides }),
})
  .annotate(Tool.Title, "Change bot tools")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
export const BotToolkit = Toolkit.make(
  BotCreateTool,
  BotListTool,
  BotSendTool,
  BotReplyTool,
  BotGetTool,
  BotStartTool,
  BotUpdateTool,
  BotDeleteTool,
  BotCaseTool,
  BotToolsTool,
);
