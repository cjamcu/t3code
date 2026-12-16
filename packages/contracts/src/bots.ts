import * as Schema from "effect/Schema";
import { BotMemoryOrder, BotMemoryResult } from "./botMemory.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ThreadToolOverrides } from "./agentTools.ts";
import { ProjectId, ThreadId, TrimmedNonEmptyString, CommandId, MessageId } from "./baseSchemas.ts";

// Environment-scoped. A user project called "Bots" is unrelated.
export const BOT_PROJECT_ID = ProjectId.make("t3-internal-bots");

export const BotName = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
export const BotKey = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/));
export const BotMessage = TrimmedNonEmptyString.check(Schema.isMaxLength(110000));
export const BotGroup = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
export const BotMemory = TrimmedNonEmptyString.check(Schema.isMaxLength(8000));
export const BotProfile = Schema.Struct({
  // An inbox can choose its future chat's model. After linking, the thread owns it.
  pendingModel: Schema.optionalKey(ModelSelection),
  name: BotName,
  groupName: Schema.optionalKey(Schema.NullOr(BotGroup)),
  memory: Schema.optionalKey(Schema.NullOr(BotMemory)),
  goal: TrimmedNonEmptyString.check(Schema.isMaxLength(8000)),
  source: Schema.NullOr(BotKey),
  threshold: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  windowMinutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10080 })),
  threadId: Schema.NullOr(ThreadId),
});
export type BotProfile = typeof BotProfile.Type;
export const BOT_POLL_INTERVALS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600] as const;
export const DEFAULT_BOT_POLL_SECONDS = 300;
const BotPollSeconds = Schema.Literals(BOT_POLL_INTERVALS);
export const BotWatchChange = Schema.Struct({
  name: BotName,
  threadId: ThreadId,
  server: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  operation: Schema.Literals(["save", "interval", "pause", "resume", "remove"]),
  instruction: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  resource: Schema.optionalKey(BotKey),
  autoRoute: Schema.optionalKey(Schema.Boolean),
  semanticRouting: Schema.optionalKey(Schema.Boolean),
  polling: Schema.optionalKey(Schema.Boolean),
  pollIntervalSeconds: Schema.optionalKey(BotPollSeconds),
});
export type BotWatchChange = typeof BotWatchChange.Type;
export const BotWatch = Schema.Struct({
  name: BotName,
  server: Schema.String,
  instruction: Schema.String,
  resource: Schema.NullOr(Schema.String),
  autoRoute: Schema.optionalKey(Schema.Boolean),
  semanticRouting: Schema.optionalKey(Schema.Boolean),
  polling: Schema.Boolean,
  pollIntervalSeconds: Schema.optionalKey(BotPollSeconds),
  effectivePollIntervalSeconds: Schema.optionalKey(BotPollSeconds),
  paused: Schema.Boolean,
  status: Schema.String,
  version: Schema.NullOr(Schema.String),
  feed: Schema.NullOr(Schema.String),
  updatedAt: Schema.Int,
  choices: Schema.Array(Schema.Struct({ key: BotKey, label: Schema.String })),
});
export type BotWatch = typeof BotWatch.Type;
const FollowCount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 }));
const FollowDeadline = Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)));
export const BotFollowup = Schema.Struct({
  kind: Schema.Literals(["transfer", "delivery", "reply", "report"]),
  state: Schema.Literals(["open", "paused", "closed"]),
  expected: FollowCount,
  confirmed: Schema.Int,
  dueAt: FollowDeadline,
  revision: Schema.Int,
  amount: Schema.NullOr(Schema.String),
});
export type BotFollowup = typeof BotFollowup.Type;
export const BotTopicOrder = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("tracking"),
    operation: Schema.Literals(["pause", "resume", "close", "correct"]),
    messageId: MessageId,
    revision: Schema.Int,
    expected: Schema.optionalKey(FollowCount),
    dueAt: Schema.optionalKey(FollowDeadline),
  }),
  Schema.Struct({
    kind: Schema.Literal("submit"),
    commandId: CommandId,
    messageId: MessageId,
    message: BotMessage,
    relation: Schema.optionalKey(Schema.Literals(["new", "followup", "correction"])),
    replyTo: Schema.optionalKey(MessageId),
  }),
  Schema.Struct({
    kind: Schema.Literals(["cancel", "retry"]),
    commandId: CommandId,
    messageId: MessageId,
    attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({
    kind: Schema.Literal("status"),
    messageId: Schema.optionalKey(MessageId),
    before: Schema.optionalKey(MessageId),
    anchor: Schema.optionalKey(MessageId),
    tracked: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type BotTopicOrder = typeof BotTopicOrder.Type;
// Only the message ID travels on submit. Rebuild previews from the authorized source.
export const BotTopicQuote = Schema.Struct({
  messageId: MessageId,
  author: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
});
export type BotTopicQuote = typeof BotTopicQuote.Type;
export function botQuotePreview(text: string) {
  const chars = Array.from(text.trim().replace(/\s+/gu, " "));
  return chars.length <= 140 ? chars.join("") : chars.slice(0, 139).join("") + "…";
}
export const BotTopicReceipt = Schema.Struct({
  tracking: Schema.optionalKey(BotFollowup),
  notice: Schema.optionalKey(Schema.Boolean),
  quote: Schema.optionalKey(BotTopicQuote),
  answerId: Schema.optionalKey(MessageId),
  answerQuote: Schema.optionalKey(BotTopicQuote),
  message: BotMessage,
  topicId: MessageId,
  messageId: MessageId,
  replyTo: Schema.NullOr(MessageId),
  relation: Schema.Literals(["new", "followup", "correction"]),
  status: Schema.Literals([
    "queued",
    "running",
    "waiting",
    "done",
    "failed",
    "uncertain",
    "superseded",
    "cancelled",
  ]),
  attempt: Schema.Int,
  progress: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(Schema.String),
});
export type BotTopicReceipt = typeof BotTopicReceipt.Type;

const TopicModel = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
});
export const BotPanelInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("topicModel"),
    name: BotName,
    threadId: ThreadId,
    selection: Schema.NullOr(TopicModel),
  }),
  Schema.Struct({
    action: Schema.Literal("topicRead"),
    name: BotName,
    threadId: ThreadId,
    version: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  }),
  Schema.Struct({
    action: Schema.Literal("memory"),
    name: BotName,
    threadId: ThreadId,
    commandId: CommandId,
    order: BotMemoryOrder,
  }),
  Schema.Struct({
    action: Schema.Literal("topic"),
    topicPartition: Schema.optionalKey(Schema.String),
    name: BotName,
    threadId: ThreadId,
    order: BotTopicOrder,
  }),
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("watch"), ...BotWatchChange.fields }),
  Schema.Struct({
    action: Schema.Literal("create"),
    profile: BotProfile,
    startChat: Schema.optionalKey(Schema.Boolean),
    language: Schema.optionalKey(Schema.Literals(["es", "en"])),
    initialMessage: Schema.optionalKey(BotMessage),
  }),
  Schema.Struct({ action: Schema.Literal("configure"), profile: BotProfile }),
  Schema.Struct({ action: Schema.Literal("retryStart"), name: BotName, threadId: ThreadId }),
  Schema.Struct({
    action: Schema.Literal("startThread"),
    name: BotName,
    projectId: Schema.optionalKey(ProjectId),
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    action: Schema.Literal("model"),
    name: BotName,
    threadId: ThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    action: Schema.Literal("tools"),
    name: BotName,
    threadId: ThreadId,
    change: Schema.optionalKey(
      Schema.Struct({
        section: Schema.Literals(["mcpServers", "skills"]),
        name: TrimmedNonEmptyString,
        enabled: Schema.NullOr(Schema.Boolean),
      }),
    ),
  }),
  Schema.Struct({ action: Schema.Literal("pin"), name: BotName, pinned: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("pause"), name: BotName, paused: Schema.Boolean }),
  // Human panel only. "paused" keeps the facts; "erase" deletes them after the UI confirmed it.
  Schema.Struct({
    action: Schema.Literal("basicMemory"),
    name: BotName,
    threadId: ThreadId,
    state: Schema.Literals(["on", "paused", "erase"]),
  }),
  // Accepted for older panels. The server now applies these defaults at startup.
  Schema.Struct({ action: Schema.Literal("basicMemoryAll") }),
  Schema.Struct({ action: Schema.Literal("delete"), name: BotName }),
  Schema.Struct({ action: Schema.Literal("resolve"), name: BotName, episode: BotKey }),
  Schema.Struct({
    action: Schema.Literal("send"),
    topicPartition: Schema.optionalKey(Schema.String),
    name: BotName,
    threadId: ThreadId,
    message: BotMessage,
    commandId: CommandId,
    messageId: MessageId,
  }),
]);
export type BotPanelInput = typeof BotPanelInput.Type;
export const BotDirectory = Schema.Array(
  Schema.Struct({
    topicVersion: Schema.optionalKey(Schema.String),
    topicUnread: Schema.optionalKey(Schema.Boolean),
    topicPartition: Schema.optionalKey(Schema.String),
    name: BotName,
    groupName: Schema.NullOr(BotGroup),
    threadId: Schema.NullOr(ThreadId),
    dedicated: Schema.Boolean,
    paused: Schema.Boolean,
    pinnedAt: Schema.optionalKey(Schema.Int),
    openCases: Schema.Int,
    trigger: Schema.optionalKey(
      Schema.Struct({
        source: BotKey,
        threshold: BotProfile.fields.threshold,
        windowMinutes: BotProfile.fields.windowMinutes,
      }),
    ),
  }),
);
export type BotDirectory = typeof BotDirectory.Type;
export const BotPanelResult = Schema.Struct({
  topicModels: Schema.optionalKey(
    Schema.Array(Schema.Struct({ instanceId: ProviderInstanceId, label: Schema.String })),
  ),
  memoryEvaluation: Schema.optionalKey(Schema.Boolean),
  memoryResult: Schema.optionalKey(BotMemoryResult),
  topics: Schema.optionalKey(Schema.Array(BotTopicReceipt)),
  watches: Schema.optionalKey(Schema.Array(BotWatch)),
  bots: Schema.Array(
    Schema.Struct({
      ...BotProfile.fields,
      pinnedAt: Schema.optionalKey(Schema.Int),
      paused: Schema.Boolean,
      dedicated: Schema.optionalKey(Schema.Boolean),
      startPending: Schema.optionalKey(Schema.Boolean),
      topicModel: Schema.optionalKey(TopicModel),
      topicPartition: Schema.optionalKey(Schema.String),
      // Absent from older servers and restricted profiles.
      basicMemory: Schema.optionalKey(Schema.Literals(["on", "paused", "off"])),
      basicMemoryFacts: Schema.optionalKey(Schema.Int),
    }),
  ),
  toolOverrides: Schema.optionalKey(ThreadToolOverrides),
  cases: Schema.Array(
    Schema.Struct({
      name: BotName,
      episode: BotKey,
      count: Schema.Int,
      status: Schema.String,
      openedAt: Schema.Int,
    }),
  ),
});
export type BotPanelResult = typeof BotPanelResult.Type;
export class BotPanelError extends Schema.TaggedError<BotPanelError>()("BotPanelError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
