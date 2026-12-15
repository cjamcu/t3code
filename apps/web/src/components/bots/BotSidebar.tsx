import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  hasUnseenCompletion,
  isUnseenSinceVisit,
  type ThreadUnseenCompletionInput,
} from "@t3tools/client-runtime/state/thread-status";
import { useUiStateStore } from "~/uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { TopStatusIcon, resolveThreadStatusPresentation } from "../sidebar/SidebarThreadRow";
import { useAtomCommand } from "~/state/use-atom-command";
import { BotAvatar } from "./BotAvatar";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { BotDirectory, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import {
  CirclePauseIcon,
  PinIcon,
  PinOffIcon,
  BotIcon,
  ChevronRightIcon,
  PlusIcon,
  Settings2Icon,
} from "lucide-react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { cn } from "~/lib/utils";
import { environmentSummaries } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { openBots } from "./botDialogStore";

type Directory = { environmentId: EnvironmentId; bots: BotDirectory };
export const botDirectoriesAtom = Atom.make((get) => {
  const directories: Directory[] = [];
  const dedicated = new Map<string, BotDirectory[number]>();
  for (const environmentId of get(environmentSummaries.connectedEnvironmentIdsAtom)) {
    if (!get(serverEnvironment.manageBots.permissionAtom(environmentId))) continue;
    const result = get(serverEnvironment.botsLive({ environmentId, input: {} }));
    const bots = AsyncResult.getOrElse(result, () => []);
    directories.push({ environmentId, bots });
    for (const bot of bots) {
      if (bot.dedicated && bot.threadId)
        dedicated.set(scopedThreadKey(scopeThreadRef(environmentId, bot.threadId)), bot);
    }
  }
  return { directories, dedicated };
}).pipe(Atom.withLabel("bots:sidebar"));

const actionClass =
  "rounded-md p-1 text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground";
export type SidebarView = "all" | "bots" | "threads";

export function SidebarViewFilter({
  view,
  botCount,
  threadCount,
  onChange,
}: {
  view: SidebarView;
  botCount: number;
  threadCount: number;
  onChange: (view: SidebarView) => void;
}) {
  const gt = useGT();
  const options = [
    ["all", gt({ context: "bots and threads" })`All`, botCount + threadCount],
    ["bots", gt`Bots`, botCount],
    ["threads", gt`Threads`, threadCount],
  ] as const;
  return (
    <ToggleGroup
      aria-label={gt`Filter`}
      variant="segmented"
      className="my-1 w-full not-pointer-fine:mt-3"
      value={[view]}
      onValueChange={([v]) => {
        if (v === "all" || v === "bots" || v === "threads") onChange(v);
      }}
    >
      {options.map(([value, label, count]) => (
        <Toggle
          key={value}
          value={value}
          className="min-w-0 flex-1 pointer-coarse:h-10"
          size="compact"
        >
          <span className="flex min-w-0 items-center gap-1 text-xs">
            <span className="truncate">{label}</span>
            <span className="shrink-0 text-2xs font-normal tabular-nums opacity-75">{count}</span>
          </span>
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

type BotRow = { environmentId: EnvironmentId; bot: BotDirectory[number]; unread: boolean };
type ChatActivity = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "latestUserMessageAt" | "latestBotResultAt"
> &
  ThreadUnseenCompletionInput;

// Use message activity, never the viewed thread or metadata edits. Empty chats
// retain their directory order until a message arrives.
export function sidebarBots(
  directories: readonly Directory[],
  query: string,
  chats: readonly ChatActivity[],
  localVisits: Readonly<Record<string, string>> = {},
) {
  const needle = query.trim().toLocaleLowerCase();
  // Avoid allocating an index of the entire sidebar for a handful of bots.
  const ids = new Set(directories.flatMap(({ bots }) => bots.map((bot) => bot.threadId)));
  const threads = new Map<string, ChatActivity>();
  for (const chat of chats) {
    if (ids.has(chat.id))
      threads.set(scopedThreadKey(scopeThreadRef(chat.environmentId, chat.id)), chat);
  }
  return directories
    .flatMap(({ environmentId, bots }) =>
      bots
        .filter(
          (b) =>
            !needle || [b.name, b.groupName].some((v) => v?.toLocaleLowerCase().includes(needle)),
        )
        .map((bot) => {
          const key = bot.threadId && scopedThreadKey(scopeThreadRef(environmentId, bot.threadId));
          const t = key ? threads.get(key) : undefined;
          const lastVisitedAt = resolveThreadLastVisitedAt(
            t?.lastVisitedAt,
            key ? localVisits[key] : undefined,
          );
          const unread =
            bot.topicUnread === true ||
            (!!t &&
              (hasUnseenCompletion({ latestRun: t.latestRun, source: t.source, lastVisitedAt }) ||
                (!!t.latestBotResultAt && isUnseenSinceVisit(t.latestBotResultAt, lastVisitedAt))));
          const lastMessage = Math.max(
            toSortableTimestamp(t?.latestBotResultAt) ?? 0,
            toSortableTimestamp(t?.latestUserMessageAt ?? undefined) ?? 0,
            toSortableTimestamp(t?.latestRun?.requestedAt ?? undefined) ?? 0,
            toSortableTimestamp(t?.latestRun?.completedAt ?? undefined) ?? 0,
          );
          return { environmentId, bot, lastMessage, unread };
        }),
    )
    .sort((a, b) => {
      if (a.bot.pinnedAt != null || b.bot.pinnedAt != null)
        return (b.bot.pinnedAt ?? -1) - (a.bot.pinnedAt ?? -1);
      return b.lastMessage - a.lastMessage;
    });
}

export function BotSidebar({
  directories,
  chats,
  labels,
  active,
  onOpen,
  onShowAll,
  query = "",
}: {
  directories: ReadonlyArray<Directory>;
  chats: readonly ChatActivity[];
  labels: ReadonlyMap<EnvironmentId, string>;
  active: ScopedThreadRef | null;
  onOpen: (ref: ScopedThreadRef) => void;
  onShowAll?: (() => void) | undefined;
  query?: string;
}) {
  const gt = useGT();
  const manage = useAtomCommand(serverEnvironment.manageBots);
  const localVisits = useUiStateStore((state) => state.threadLastVisitedAtById);
  if (!directories.length) return null;
  const all = sidebarBots(directories, query, chats, localVisits);
  const done = resolveThreadStatusPresentation(gt, {
    status: "ready",
    goal: false,
    woke: false,
    unread: true,
  });
  const indicator = done && (
    <SharedTooltipTrigger
      label={done.label}
      render={<span className={cn("inline-flex shrink-0 items-center", done.className)} />}
    >
      <TopStatusIcon icon={done.icon} className="size-3" />
      <span className="sr-only">{done.label}</span>
    </SharedTooltipTrigger>
  );
  const selected = ({ environmentId, bot }: BotRow) =>
    active?.environmentId === environmentId && active.threadId === bot.threadId;
  const preview = onShowAll !== undefined;
  const visible = preview ? all.slice(0, 3) : all;
  // Pinned rows stand alone. Each remaining group appears where its newest
  // conversation would be, with the same order inside the group.
  const groups = new Map<string, BotRow[]>();
  if (!preview && !query.trim()) {
    for (const entry of visible) {
      const { bot, environmentId } = entry;
      if (bot.pinnedAt != null || !bot.groupName) continue;
      const key = JSON.stringify([environmentId, bot.groupName]);
      const items = groups.get(key);
      if (items) items.push(entry);
      else groups.set(key, [entry]);
    }
  }
  const row = (entry: BotRow) => {
    const { bot, environmentId } = entry;
    const pinned = bot.pinnedAt != null;
    const pinLabel = pinned ? gt`Unpin ${{ name: bot.name }}` : gt`Pin ${{ name: bot.name }}`;
    const ref = bot.threadId ? scopeThreadRef(environmentId, bot.threadId) : null;
    const detail = () => openBots(environmentId, { kind: "detail", name: bot.name });
    const context = [
      preview || pinned || query.trim() ? bot.groupName : null,
      directories.length > 1 ? (labels.get(environmentId) ?? environmentId) : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <div
        key={JSON.stringify([environmentId, bot.name])}
        className={cn(
          "group/bot flex items-center rounded-md hover:bg-sidebar-row-hover",
          selected(entry) && "bg-sidebar-row-active",
        )}
      >
        <button
          type="button"
          aria-label={bot.name}
          aria-description={entry.unread ? done?.label : undefined}
          aria-current={selected(entry) ? "page" : undefined}
          className="flex min-w-0 flex-1 items-center gap-2 py-1.5 ps-2 text-start text-sm"
          onClick={() => (ref ? onOpen(ref) : detail())}
        >
          <BotAvatar name={bot.name} className="size-5 rounded-md" />
          <span className="flex min-w-0 flex-1 items-baseline gap-2">
            <bdi className={cn("max-w-full shrink-0 truncate", entry.unread && "font-medium")}>
              {bot.name}
            </bdi>
            {context ? (
              <SharedTooltipTrigger
                label={context}
                render={<span className="truncate text-2xs text-sidebar-muted-foreground" />}
              >
                {context}
              </SharedTooltipTrigger>
            ) : null}
          </span>
          {entry.unread ? indicator : null}
        </button>
        {bot.paused ? (
          <SharedTooltipTrigger
            label={gt`Events paused`}
            render={<span className="me-1 text-sidebar-muted-foreground" />}
          >
            <CirclePauseIcon aria-label={gt`Events paused`} className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
        {bot.openCases > 0 ? (
          <button
            type="button"
            onClick={detail}
            aria-label={gt`Open cases: ${{ count: bot.openCases }}`}
            className="rounded-md bg-primary/10 px-1.5 text-xs font-medium tabular-nums text-primary"
          >
            {bot.openCases}
          </button>
        ) : null}
        <SharedTooltipTrigger
          label={pinLabel}
          render={
            <button
              type="button"
              aria-label={pinLabel}
              className={cn(
                actionClass,
                "group/pin",
                !pinned &&
                  "pointer-fine:opacity-0 group-hover/bot:opacity-100 group-focus-within/bot:opacity-100",
              )}
              onClick={() =>
                void manage({
                  environmentId,
                  input: { action: "pin", name: bot.name, pinned: !pinned },
                })
              }
            />
          }
        >
          {pinned ? (
            <>
              <PinIcon className="size-3.5 fill-current group-hover/pin:hidden" />
              <PinOffIcon className="hidden size-3.5 group-hover/pin:block" />
            </>
          ) : (
            <PinIcon className="size-3.5" />
          )}
        </SharedTooltipTrigger>
        <button
          type="button"
          aria-label={gt`Open ${{ name: bot.name }}`}
          className={cn(
            actionClass,
            "mx-0.5 opacity-60 hover:opacity-100 focus-visible:opacity-100",
          )}
          onClick={detail}
        >
          <Settings2Icon className="size-3.5" />
        </button>
      </div>
    );
  };
  return (
    <section
      aria-label={gt`Bots`}
      className={preview ? "mb-2 border-b border-sidebar-border pb-2" : "flex-1"}
    >
      {preview ? (
        <div className="flex items-center gap-0.5 px-1">
          <button
            type="button"
            onClick={onShowAll}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-xs font-medium text-sidebar-muted-foreground hover:text-sidebar-foreground"
          >
            <BotIcon className="size-4" />
            {gt`Bots`}
            {all.length > visible.length ? (
              <span className="ms-auto flex items-center gap-0.5 text-2xs">
                {gt`Show all`} <ChevronRightIcon className="size-3" />
              </span>
            ) : null}
          </button>
          <button
            type="button"
            aria-label={gt`Open bots`}
            className={actionClass}
            onClick={() => openBots()}
          >
            <Settings2Icon className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={gt`New bot`}
            className={actionClass}
            onClick={() => openBots(null, { kind: "create" })}
          >
            <PlusIcon className="size-4" />
          </button>
        </div>
      ) : null}
      {visible.map((entry) => {
        const group = entry.bot.groupName;
        if (!group || entry.bot.pinnedAt != null || !groups.size) return row(entry);
        const key = JSON.stringify([entry.environmentId, group]);
        const items = groups.get(key);
        if (!items || items[0] !== entry) return null;
        return (
          <details key={"group:" + key} open className="group/bot-section ps-1">
            <summary className="cursor-pointer truncate px-1.5 py-1 text-xs font-medium text-sidebar-muted-foreground">
              {group}
              {items.some((item) => item.unread) ? (
                <span className="ms-1 inline-flex align-middle group-open/bot-section:hidden">
                  {indicator}
                </span>
              ) : null}
            </summary>
            <div className="ms-2 border-s border-sidebar-border">{items.map(row)}</div>
          </details>
        );
      })}
      {!preview && !all.length ? (
        <p role="status" className="px-2 py-4 text-center text-xs text-sidebar-muted-foreground">
          {query.trim() ? gt`No bots found` : gt`Create your first bot`}
        </p>
      ) : null}
    </section>
  );
}
