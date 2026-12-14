import * as Schema from "effect/Schema";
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
export const BotPanelInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literals(["create", "configure"]), profile: BotProfile }),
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
  Schema.Struct({ action: Schema.Literal("delete"), name: BotName }),
  Schema.Struct({ action: Schema.Literal("resolve"), name: BotName, episode: BotKey }),
  Schema.Struct({
    action: Schema.Literal("send"),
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
  bots: Schema.Array(
    Schema.Struct({
      ...BotProfile.fields,
      pinnedAt: Schema.optionalKey(Schema.Int),
      paused: Schema.Boolean,
      dedicated: Schema.optionalKey(Schema.Boolean),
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
