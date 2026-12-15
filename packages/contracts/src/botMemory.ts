import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

// A selector only narrows the host's grant. Identities, grants, and evidence are
// deliberately absent from an agent's input.
export const BotMemoryScope = Schema.String.check(
  Schema.isPattern(/^(?:private|global|team:[a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$/),
);
const key = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
const value = TrimmedNonEmptyString.check(Schema.isMaxLength(800));
const timestamp = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000000 }));
const revision = Schema.Int.check(Schema.isGreaterThan(0));
export const BotMemoryOrder = Schema.Struct({
  kind: Schema.Literals(["save", "correct", "get", "search", "history", "forget", "revert"]),
  scope: Schema.optionalKey(BotMemoryScope),
  key: Schema.optionalKey(key),
  value: Schema.optionalKey(value),
  query: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  expectedRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  revision: Schema.optionalKey(revision),
  validFrom: Schema.optionalKey(timestamp),
  validUntil: Schema.optionalKey(timestamp),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 25 }))),
  asOf: Schema.optionalKey(timestamp),
});
export type BotMemoryOrder = typeof BotMemoryOrder.Type;
export const BotMemoryEntry = Schema.Struct({
  id: Schema.String,
  scope: BotMemoryScope,
  key,
  value,
  revision,
  source: Schema.String,
  recordedAt: timestamp,
  validFrom: timestamp,
  validUntil: Schema.NullOr(timestamp),
});
export type BotMemoryEntry = typeof BotMemoryEntry.Type;
export const BotMemoryResult = Schema.Struct({
  entries: Schema.Array(BotMemoryEntry),
  forgotten: Schema.optionalKey(Schema.Boolean),
});
export type BotMemoryResult = typeof BotMemoryResult.Type;
