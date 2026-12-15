import type { MessageId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ReplyIcon } from "lucide-react";
import { use } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { TimelineRowCtx } from "./timelineRowContext";

/** The original a message answers, drawn from this thread's loaded rows only. */
export function BotReplyCard(props: { messageId: MessageId; className?: string }) {
  const replies = use(TimelineRowCtx).botReplies;
  const gt = useGT();
  if (!replies) return null;
  const quote = replies.index.quotes.get(props.messageId);
  if (!quote) {
    return (
      <div
        data-bot-reply-card="unavailable"
        className={cn(
          "max-w-full rounded-md border-l-2 border-muted-foreground/30 bg-muted/40 px-2 py-1 text-xs italic text-muted-foreground",
          props.className,
        )}
      >
        {gt`Original not available`}
      </div>
    );
  }
  return (
    <button
      type="button"
      data-bot-reply-card={quote.messageId}
      onClick={() => replies.jump(quote.messageId)}
      aria-label={gt`Go to the original message`}
      className={cn(
        "flex max-w-full cursor-pointer flex-col items-start rounded-md border-l-2 border-primary/60 bg-muted/50 px-2 py-1 text-start text-xs hover:bg-muted",
        props.className,
      )}
    >
      <span className="font-medium text-foreground">
        {quote.author === "user"
          ? gt({ context: "author of the user's own message" })`You`
          : gt({ context: "author of a bot's message" })`Bot`}
      </span>
      <span className="line-clamp-2 wrap-anywhere text-muted-foreground">{quote.text}</span>
    </button>
  );
}

export function BotReplyButton(props: {
  messageId: MessageId;
  author: "user" | "assistant";
  text: string;
}) {
  const replies = use(TimelineRowCtx).botReplies;
  const gt = useGT();
  if (!replies || !props.text.trim()) return null;
  return (
    <Button
      type="button"
      size="xs"
      variant="ghost-muted"
      aria-label={gt`Reply to this message`}
      onClick={() => replies.reply(props)}
    >
      <ReplyIcon className="size-3" />
    </Button>
  );
}

/** Rings the original after a jump so the eye finds it. */
export function useBotReplyHighlight(messageId: MessageId | undefined) {
  const replies = use(TimelineRowCtx).botReplies;
  return replies !== undefined && messageId !== undefined && replies.highlighted === messageId;
}
