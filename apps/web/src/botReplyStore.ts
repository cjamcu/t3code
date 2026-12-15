import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { create } from "zustand";

/** A pending native reply in a bot chat. Only `messageId` is sent; the rest is the shown preview. */
export interface PendingBotReply {
  readonly messageId: MessageId;
  readonly author: "user" | "assistant";
  readonly text: string;
}

export const botReplyKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}:${threadId}`;

interface BotReplyState {
  readonly pending: Readonly<Record<string, PendingBotReply>>;
  readonly setPending: (key: string, reply: PendingBotReply | null) => void;
}

export const useBotReplyStore = create<BotReplyState>((set) => ({
  pending: {},
  setPending: (key, reply) =>
    set((state) => {
      const { [key]: _previous, ...rest } = state.pending;
      return { pending: reply ? { ...rest, [key]: reply } : rest };
    }),
}));
