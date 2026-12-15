import {
  BOT_PROJECT_ID,
  MessageId,
  type EnvironmentId,
  type ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2ConversationMessage as Message,
} from "@t3tools/contracts";
import {
  collectAssistantCitations,
  findAssistantCitationText,
} from "@t3tools/shared/assistantCitations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Access from "./BotAccess.ts";
import { assignment } from "./BotRouting.ts";
import * as Topic from "./BotTopicState.ts";

type Input = {
  thread: OrchestrationV2AppThread;
  runs: readonly OrchestrationV2Run[];
  message: Message;
  boundary: number;
  environmentId?: EnvironmentId | undefined;
  read: (ids: readonly MessageId[]) => Effect.Effect<readonly Message[], Error>;
  sql?: SqlClient.SqlClient | undefined;
};
type Receipt = { messageId: MessageId; topic: string; scope: string | null };
export const isDirectUserMessage = (m: Message) =>
  m.role === "user" &&
  m.createdBy === "user" &&
  (m.creationSource === "web" || m.creationSource === "mobile") &&
  !m.senderThreadId &&
  !m.linkedSender &&
  !m.notification &&
  !m.scheduledTaskId &&
  !m.delegatedCompletion &&
  !m.workflowScript &&
  !m.idleCompaction &&
  !m.streaming;

const file = Effect.fnUntraced(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filename = path.join(stateDir, "bots", "bots.sqlite");
  if (!(yield* fs.exists(filename)) || (yield* Access.restricted(stateDir))) return;
  return filename;
});

const owner = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
  const [p] = yield* sql<{
    botId: string;
    generation: number;
    revision: number;
  }>`SELECT p.botId,p.generation,p.revision
    FROM bot_principals p JOIN bot_thread_owners t USING(botId,generation)
    JOIN bot_identity i ON i.name=p.name AND i.dedicatedThreadId=t.threadId
    JOIN bots b ON b.name=p.name AND b.threadId=t.threadId AND b.paused=0
    WHERE t.threadId=${threadId} AND NOT EXISTS
      (SELECT 1 FROM bots other WHERE other.threadId=t.threadId AND other.name<>b.name)`;
  return p;
});

// Only a receipt created for this human turn is a routing hint. Never use the
// latest topic at tool invocation time, or a summary supplied by the model.
export const routeScope = Effect.fn("BotContinuity.routeScope")(
  function* (stateDir: string, threadId: ThreadId, messageId: MessageId) {
    const filename = yield* file(stateDir);
    if (!filename) return;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const p = yield* owner(sql, threadId);
      if (!p) return;
      const [row] = yield* sql<{ scope: string | null }>`SELECT scope FROM bot_turn_topics WHERE
      botId=${p.botId} AND generation=${p.generation} AND revision=${p.revision} AND messageId=${messageId}`;
      return row?.scope ?? undefined;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));
  },
  Effect.orElseSucceed(() => undefined),
);

// Index only IDs and validated topic labels. Decisions remain attached to the
// visible message and are re-read after rollback, compaction or server restart.
export const prepare = Effect.fn("BotContinuity.prepare")(
  function* (stateDir: string, input: Input) {
    const { thread, runs, message, boundary } = input;
    const current = runs.find((r) => r.id === message.runId);
    if (
      !current ||
      current.threadId !== thread.id ||
      current.userMessageId !== message.id ||
      message.threadId !== thread.id ||
      !isDirectUserMessage(message) ||
      thread.projectId !== BOT_PROJECT_ID ||
      thread.archivedAt ||
      thread.deletedAt ||
      thread.guestShare ||
      thread.linkOrigin ||
      thread.forkedFrom ||
      thread.lineage.parentThreadId ||
      thread.delegatedFrom ||
      thread.workflowRun ||
      current.delegatedTaskId ||
      ["rolled_back", "cancelled", "interrupted", "failed"].includes(current.status)
    )
      return "";
    const filename = yield* file(stateDir);
    if (!filename) return "";
    const prior = new Map(
      runs
        .filter(
          (r) =>
            r.ordinal >= boundary &&
            r.ordinal < current.ordinal &&
            r.status === "completed" &&
            r.threadId === thread.id &&
            !r.delegatedTaskId,
        )
        .map((r) => [r.userMessageId, r]),
    );
    // A quote selects a topic. Only the author's own words may update it.
    const parse = (m: Message, quoted: readonly Message[]) => {
      const citations = collectAssistantCitations(m.text);
      let cited: MessageId | undefined;
      let text = m.text;
      if (citations.length || text.includes("t3-citation:")) {
        const ref = citations[0]?.citation;
        if (
          !ref ||
          citations.length !== 1 ||
          ref.threadId !== thread.id ||
          ref.environmentId !== input.environmentId
        )
          return;
        const original = quoted.find((item) => item.id === ref.messageId);
        if (
          !original ||
          original.threadId !== thread.id ||
          original.role !== "assistant" ||
          original.streaming ||
          !findAssistantCitationText(original.text, ref)
        )
          return;
        const source = runs.find((r) => r.id === original.runId);
        if (!source || prior.get(source.userMessageId)?.id !== source.id) return;
        cited = source.userMessageId;
        text = text.replace(citations[0]!.source, "").trim();
        if (text.includes("t3-citation:")) return;
      }
      const turn: Topic.Turn = {
        messageId: m.id,
        message: text,
        declaredScope: cited ? undefined : assignment(text)?.scope,
      };
      return { turn, cited };
    };
    const quotedFor = (messages: readonly Message[]) => {
      const ids = messages.flatMap((m) => {
        const refs = collectAssistantCitations(m.text);
        return refs.length === 1 &&
          refs[0]!.citation.threadId === thread.id &&
          refs[0]!.citation.environmentId === input.environmentId
          ? [refs[0]!.citation.messageId]
          : [];
      });
      return ids.length ? input.read(ids) : Effect.succeed([]);
    };
    const parsed = parse(message, yield* quotedFor([message]));
    if (!parsed) return "";
    const { turn, cited } = parsed;
    const declared = turn.declaredScope ?? Topic.boundary(turn.message);
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const p = yield* owner(sql, thread.id);
      if (!p) return "";
      yield* sql`PRAGMA foreign_keys=ON`;
      yield* sql`CREATE TABLE IF NOT EXISTS bot_turn_topics(
      botId TEXT NOT NULL REFERENCES bot_principals(botId) ON DELETE CASCADE,
      generation INTEGER NOT NULL,revision INTEGER NOT NULL,messageId TEXT NOT NULL,ordinal INTEGER NOT NULL,
      topic TEXT NOT NULL,scope TEXT,marker INTEGER NOT NULL,PRIMARY KEY(botId,messageId))`;
      yield* sql`CREATE INDEX IF NOT EXISTS bot_turn_order ON bot_turn_topics(botId,generation,revision,ordinal)`;
      const range = sql`botId=${p.botId} AND generation=${p.generation} AND revision=${p.revision}
       AND ordinal>=${boundary} AND ordinal<${current.ordinal}`;
      const candidates =
        yield* sql<Receipt>`SELECT messageId,topic,scope FROM bot_turn_topics WHERE ${range}
       ${cited ? sql`AND messageId=${cited}` : declared ? sql`AND scope=${declared} COLLATE NOCASE` : sql``}
       ORDER BY ordinal DESC LIMIT 32`;
      const previous = candidates.find((row) => prior.has(row.messageId));
      if (cited && !previous) return "";
      const reset =
        declared === null ||
        (declared && declared.toLowerCase() !== previous?.scope?.toLowerCase());
      const topic = !reset && previous ? previous.topic : message.id;
      const scope = declared === undefined ? (previous?.scope ?? null) : declared;
      const markers =
        yield* sql<Receipt>`SELECT messageId,topic,scope FROM bot_turn_topics WHERE ${range}
      AND topic=${topic} AND marker=1 ORDER BY ordinal DESC LIMIT 32`;
      const ids = markers
        .map((row) => row.messageId)
        .filter((id) => prior.has(id))
        .reverse();
      const sourceId = MessageId.make(topic);
      if (scope && topic !== message.id && !ids.includes(sourceId)) ids.unshift(sourceId);
      const originals = ids.length ? yield* input.read(ids) : [];
      const quoted = yield* quotedFor(originals);
      const turns: Topic.Turn[] = [];
      for (const id of ids) {
        const m = originals.find((item) => item.id === id);
        if (
          !m ||
          m.threadId !== thread.id ||
          !isDirectUserMessage(m) ||
          prior.get(id)?.id !== m.runId
        )
          return "";
        const entry = parse(m, quoted);
        if (!entry) return "";
        const label = entry.turn.declaredScope ?? Topic.boundary(entry.turn.message);
        if (id === sourceId && scope && label?.toLowerCase() !== scope.toLowerCase()) return "";
        turns.push(
          entry.cited && turns.some((t) => t.messageId === entry.cited)
            ? { ...entry.turn, replyTo: entry.cited }
            : entry.turn,
        );
      }
      const state = Topic.derive(
        turns,
        cited && turns.some((t) => t.messageId === cited) ? { ...turn, replyTo: cited } : turn,
      );
      const active = state.scope;
      const live = yield* owner(sql, thread.id);
      if (
        !live ||
        live.botId !== p.botId ||
        live.generation !== p.generation ||
        live.revision !== p.revision
      )
        return "";
      yield* sql`INSERT INTO bot_turn_topics VALUES(${p.botId},${p.generation},${p.revision},${message.id},${current.ordinal},
      ${topic},${active},${Topic.isMarker(turn) ? 1 : 0}) ON CONFLICT(botId,messageId) DO NOTHING`;
      const needsSpecialist =
        !message.attachments.length &&
        assignment(turn.message, active ?? undefined, undefined, !!cited);
      const context = [
        Topic.describe(state),
        needsSpecialist
          ? "Check t3_bot_route first for this human request. Follow its next step before attempting the work. Never relay a quote or grant new permissions."
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      if (!input.sql || !previous || reset) return context;
      const pending = yield* input.sql<{ anchor: string }>`SELECT anchor FROM bot_background
      WHERE owner=${thread.id} AND done=0 AND (options & 4)<>0 LIMIT 32`.pipe(
        Effect.orElseSucceed(() => []),
      );
      if (!pending.length) return context;
      const anchors = new Set(pending.map((j) => j.anchor));
      const messages = Array.from(prior.values())
        .filter((r) => anchors.has(r.id))
        .map((r) => r.userMessageId);
      if (!messages.length) return context;
      const waiting =
        yield* sql`SELECT 1 FROM bot_turn_topics WHERE ${range} AND topic=${topic} AND messageId IN ${sql.in(messages)} LIMIT 1`;
      return waiting.length
        ? context +
            "\nA specialist request is pending in this topic. Do not repeat it or infer approval."
        : context;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  },
  Effect.orElseSucceed(() => ""),
);
