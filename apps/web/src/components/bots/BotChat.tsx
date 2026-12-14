import { BotAvatar } from "./BotAvatar";
import type { BotDirectory, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ActivityIcon, ChevronRightIcon, InboxIcon, Settings2Icon } from "lucide-react";
import { cn } from "~/lib/utils";
import { ThreadAutomationsPanel } from "../chat/ThreadAutomationsPanel";
import { openBots } from "./botDialogStore";

type Bot = BotDirectory[number];
interface BotChatProps {
  bot: Bot;
  environmentId: EnvironmentId;
}

export function BotChatHeader({ bot, environmentId }: BotChatProps) {
  const gt = useGT();
  return (
    <button
      type="button"
      aria-label={gt`Open ${{ name: bot.name }}`}
      className="flex min-w-0 items-center gap-2.5 rounded-xl p-1 pe-2 text-start hover:bg-muted [-webkit-app-region:no-drag]"
      onClick={() => openBots(environmentId, { kind: "detail", name: bot.name })}
    >
      <BotAvatar name={bot.name} />
      <span className="min-w-0">
        <bdi className="block truncate text-sm leading-4 font-semibold">{bot.name}</bdi>
        {bot.groupName ? (
          <bdi className="mt-0.5 block truncate text-2xs leading-3 text-muted-foreground">
            {bot.groupName}
          </bdi>
        ) : null}
      </span>
      <Settings2Icon className="size-3.5 shrink-0 text-muted-foreground" />
    </button>
  );
}

export function BotChatDetails({
  bot,
  environmentId,
  threadId,
}: BotChatProps & { threadId: ThreadId }) {
  const gt = useGT();
  const detail = () => openBots(environmentId, { kind: "detail", name: bot.name });
  const row =
    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-start text-sm font-medium hover:bg-muted";
  return (
    <>
      <ThreadAutomationsPanel
        environmentId={environmentId}
        threadId={threadId}
        botName={bot.name}
      />
      <section className="border-t border-border/65 p-2">
        <button
          type="button"
          className={row}
          onClick={() => openBots(environmentId, { kind: "edit", name: bot.name })}
        >
          <ActivityIcon
            className={cn(
              "size-4 shrink-0",
              bot.trigger && !bot.paused ? "text-success" : "text-muted-foreground",
            )}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate">{gt`Event source`}</span>
            {bot.trigger ? (
              <>
                <bdi className="block wrap-anywhere text-xs font-normal text-muted-foreground">
                  {bot.trigger.source}
                </bdi>
                <span className="block text-xs font-normal text-muted-foreground">
                  {bot.paused
                    ? gt`Events paused`
                    : gt`Threshold: ${{ count: bot.trigger.threshold }} in ${{ minutes: bot.trigger.windowMinutes }} min`}
                </span>
              </>
            ) : (
              <span className="block text-xs font-normal text-muted-foreground">{gt`Not configured`}</span>
            )}
          </span>
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
        <button type="button" className={row} onClick={detail}>
          <InboxIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{gt`Open cases`}</span>
          <span
            className={cn("tabular-nums", bot.openCases ? "text-primary" : "text-muted-foreground")}
          >
            {bot.openCases}
          </span>
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </section>
    </>
  );
}
