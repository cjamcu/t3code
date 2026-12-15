import { botQuotePreview, type MessageId } from "@t3tools/contracts";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

export interface BotReplyQuote {
  readonly messageId: MessageId;
  readonly author: "user" | "assistant";
  readonly text: string;
  readonly rowIndex: number;
}

export interface BotReplyIndex {
  readonly quotes: ReadonlyMap<MessageId, BotReplyQuote>;
  /** The message each row answers, keyed by row id, where a card should show. */
  readonly replyOf: ReadonlyMap<string, MessageId>;
}

/**
 * Indexes the loaded rows of a bot chat. A quote resolves only from these rows, so a
 * reply to a message outside them reads as unavailable instead of trusting other text.
 */
export function buildBotReplyIndex(rows: ReadonlyArray<MessagesTimelineRow>): BotReplyIndex {
  const quotes = new Map<MessageId, BotReplyQuote>();
  const replyOf = new Map<string, MessageId>();
  // Latest human message per run (a steer joins the running turn), and the request that opened it.
  const runQuestion = new Map<string, MessageId>();
  const runRequest = new Map<string, MessageId>();
  // A wake continues the request that launched its work; its answers follow until the next message.
  let wakeQuestion: MessageId | null = null;
  let lastQuestion: MessageId | null = null;
  rows.forEach((row, rowIndex) => {
    if (row.kind === "message") {
      const { message } = row;
      if (message.role === "system") return;
      quotes.set(message.id, {
        messageId: message.id,
        author: message.role,
        text: botQuotePreview(message.text),
        rowIndex,
      });
      if (message.role === "user") {
        const item = row.projectedItem?.item;
        if (item?.type === "user_message" && item.replyTo) replyOf.set(row.id, item.replyTo);
        // A message handed to a parallel worker only shows in this run; its answer comes back apart.
        if (message.runId && !(item?.type === "user_message" && item.inputIntent === "parallel")) {
          runQuestion.set(message.runId, message.id);
          if (!runRequest.has(message.runId)) runRequest.set(message.runId, message.id);
        }
        wakeQuestion = null;
        lastQuestion = message.id;
        return;
      }
      // An answer is linked to its run's question; show it only when another message came between.
      const question = wakeQuestion ?? (message.runId ? runQuestion.get(message.runId) : undefined);
      if (question && lastQuestion !== question) replyOf.set(row.id, question);
      return;
    }
    if (row.kind !== "work" && row.kind !== "work-live") return;
    for (const entry of row.groupedEntries) {
      const wake = entry.projectedItem?.item;
      if (wake?.type === "notification" && wake.sourceRunId) {
        wakeQuestion = runRequest.get(wake.sourceRunId) ?? null;
      }
      const notice = entry.structuredPayload;
      if (notice?.type !== "system_notice" || !notice.botResult || !notice.messageId) continue;
      quotes.set(notice.messageId, {
        messageId: notice.messageId,
        author: "assistant",
        text: botQuotePreview(notice.message),
        rowIndex,
      });
    }
  });
  return { quotes, replyOf };
}

/** What timeline rows need to show and start native replies in a bot chat. */
export interface TimelineBotReplies {
  readonly index: BotReplyIndex;
  readonly highlighted: MessageId | null;
  readonly jump: (messageId: MessageId) => void;
  readonly reply: (target: {
    readonly messageId: MessageId;
    readonly author: "user" | "assistant";
    readonly text: string;
  }) => void;
}
