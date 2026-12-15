import { BotAvatar } from "./BotAvatar";
import type { BotDirectory, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Settings2Icon } from "lucide-react";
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
