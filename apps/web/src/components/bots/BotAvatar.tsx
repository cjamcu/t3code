import { BotIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { PROJECT_ICON_COLORS } from "~/projectIconColors";
export function BotAvatar({ name, className }: { name: string; className?: string }) {
  let hue = 0;
  for (const character of name)
    hue = (hue * 31 + character.charCodeAt(0)) % PROJECT_ICON_COLORS.length;
  return (
    <span
      aria-hidden
      className={cn(
        "inline-grid size-8 shrink-0 place-items-center rounded-xl bg-current/15",
        PROJECT_ICON_COLORS[hue]?.className,
        className,
      )}
    >
      <BotIcon className="size-3/5" />
    </span>
  );
}
