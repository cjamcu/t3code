import { BotKnowledge, TopicSettings } from "./BotKnowledge";
import { BotWatches } from "./BotWatches";
import { useAtomValue } from "@effect/atom-react";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { useNavigate, useParams } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  ThreadId,
  type ModelSelection,
  type BotProfile,
  type BotPanelResult,
  type BotPanelInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";
import {
  ArrowLeftIcon,
  BotIcon,
  ChevronRightIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
  Trash2Icon,
} from "lucide-react";
import { BotThreadTools, useBotModel } from "./BotThreadSettings";
import { type ReactNode, Fragment, useEffect, useEffectEvent, useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { newMessageId, randomUUID } from "~/lib/utils";
import { useVisibleThreadShells } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "~/threadRoutes";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { useAccessEnvironment } from "../settings/useAccessEnvironment";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { closeBots, groupBots, type BotDestination } from "./botDialogStore";

export default function BotDialog({
  requested,
  destination,
}: {
  requested: EnvironmentId | null;
  destination: BotDestination;
}) {
  const gt = useGT();
  const target = resolveThreadRouteTarget(useParams({ strict: false }));
  const navigate = useNavigate();
  const [selected, setSelected] = useState(
    requested ?? (target?.kind === "server" ? target.threadRef.environmentId : null),
  );
  const { candidates, environment, label } = useAccessEnvironment(selected);
  const id = environment?.environmentId;
  const shells = useVisibleThreadShells();
  const allowed = useAtomValue(serverEnvironment.manageBots.permissionAtom(id ?? null));
  const manage = useAtomCommand(serverEnvironment.manageBots, { reportFailure: false });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeBots();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <BotIcon className="size-5" />
              {gt`Bots`}
            </span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {candidates.length > 1 ? (
            <Select
              value={id ?? null}
              onValueChange={(value) => {
                if (value) setSelected(value);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Environment`}>
                <SelectValue>{label}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {candidates.map((c) => (
                  <SelectItem key={c.environmentId} value={c.environmentId}>
                    {settingsScopeEnvironmentLabel(c, candidates)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {id && environment.connection.phase === "connected" ? (
            allowed ? (
              <ConnectedBotPanel
                initial={"name" in destination && requested !== id ? { kind: "list" } : destination}
                environmentId={id}
                key={id}
                manage={async (input, signal) => {
                  const result = await manage({ environmentId: id, input }, { signal });
                  return result._tag === "Failure"
                    ? String(squashAtomCommandFailure(result))
                    : result.value;
                }}
                threads={shells.filter(
                  (thread) =>
                    thread.environmentId === id && !thread.archivedAt && !thread.deletedAt,
                )}
                onOpenThread={(threadId) => {
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(scopeThreadRef(id, threadId)),
                  });
                  closeBots();
                }}
              />
            ) : (
              <p className="text-sm text-muted-foreground">{gt`You need permission to operate threads to use bots.`}</p>
            )
          ) : (
            <p className="text-sm text-muted-foreground">{gt`Connect to an environment first.`}</p>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

type Threads = ReadonlyArray<{ id: ThreadId; title: string; modelSelection?: ModelSelection }>;
type Bot = BotPanelResult["bots"][number];
type View = { kind: "list" | "create" } | { kind: "detail" | "edit" | "tools"; name: string };

type PanelProps = {
  initial?: BotDestination;
  environmentId: EnvironmentId;
  manage: (input: BotPanelInput, signal?: AbortSignal) => Promise<BotPanelResult | string>;
  threads: Threads;
  onOpenThread: (id: ThreadId) => void;
};

function ConnectedBotPanel(props: PanelProps) {
  const model = useBotModel(props.environmentId);
  return <BotPanel {...props} model={model} />;
}

export function BotPanel({
  initial,
  environmentId,
  manage,
  threads,
  onOpenThread,
  model,
}: PanelProps & {
  model: ReturnType<typeof useBotModel>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const timeFormat = useClientSettings((settings) => settings.timestampFormat);
  const [data, setData] = useState<BotPanelResult | null>(null);
  const [view, setView] = useState<View>(initial ?? { kind: "list" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const bot = "name" in view ? data?.bots.find((b) => b.name === view.name) : undefined;
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const current = bot?.threadId
    ? threads.find((t) => t.id === bot.threadId)?.modelSelection
    : bot?.pendingModel;
  const selection = picked ?? current ?? model.selection;
  const go = (next: View) => {
    setPicked(null);
    setError(null);
    setView(next);
  };
  async function request(input: BotPanelInput, signal?: AbortSignal) {
    const result = await manage(input, signal);
    if (signal?.aborted) return false;
    setBusy(false);
    if (typeof result === "string") {
      setError(result);
      return false;
    }
    setError(null);
    if (!result.topics) setData(result);
    if (input.action === "list" && "name" in view && !result.bots.some((b) => b.name === view.name))
      setView({ kind: "list" });
    return true;
  }
  function run(input: BotPanelInput) {
    setBusy(true);
    setError(null);
    return request(input);
  }
  const refresh = useEffectEvent((signal: AbortSignal) => request({ action: "list" }, signal));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load the host's bot inbox when the dialog mounts or permission is granted
  useEffect(() => {
    const controller = new AbortController();
    // oxlint-disable-next-line react/set-state-in-effect -- request only updates state after awaiting the bot list and checking cancellation.
    void refresh(controller.signal);
    return () => controller.abort();
  }, []);
  async function startChat(name: string) {
    if (!selection) return;
    await run({ action: "startThread", name, modelSelection: selection });
  }
  const editing = view.kind === "create" || (view.kind === "edit" && bot !== undefined);
  const grouped = groupBots(data?.bots ?? []);
  const groups = Array.from(grouped.keys()).sort((a, b) =>
    a && b ? a.localeCompare(b) : a ? -1 : b ? 1 : 0,
  );
  const cases = data?.cases.filter((c) => c.name === bot?.name) ?? [];
  return (
    <div className="space-y-4 text-sm">
      <div className="flex items-center gap-2">
        {view.kind === "list" ? (
          <>
            <p className="flex-1 text-sm text-muted-foreground">{gt`Open a bot here or ask your chat to message it by name.`}</p>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Refresh`}
              disabled={busy}
              onClick={() => run({ action: "list" })}
            >
              <RefreshCwIcon />
            </Button>
            <Button size="sm" disabled={busy || !data} onClick={() => go({ kind: "create" })}>
              <PlusIcon />
              {gt`New bot`}
            </Button>
          </>
        ) : (
          <>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Back`}
              disabled={busy}
              onClick={() =>
                go(
                  view.kind === "edit" || view.kind === "tools"
                    ? { kind: "detail", name: view.name }
                    : { kind: "list" },
                )
              }
            >
              <ArrowLeftIcon />
            </Button>
            <h3 className="flex-1 truncate font-medium">{bot?.name ?? gt`New bot`}</h3>
            {bot?.threadId && view.kind === "detail" ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={async () => {
                  if (
                    bot.threadId &&
                    (await run({ action: "tools", name: bot.name, threadId: bot.threadId }))
                  )
                    go({ kind: "tools", name: bot.name });
                }}
              >{gt`Tools`}</Button>
            ) : null}
            {bot && view.kind === "detail" ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => go({ kind: "edit", name: bot.name })}
              >
                <PencilIcon />
                {gt`Edit`}
              </Button>
            ) : null}
          </>
        )}
      </div>
      {error ? (
        <p role="alert" className="wrap-anywhere text-destructive-foreground">
          {error}
        </p>
      ) : null}
      {!data && busy ? <p role="status">{gt`Loading…`}</p> : null}
      {view.kind === "list" && data ? (
        <div className="divide-y">
          {data.bots.length === 0 ? (
            <div className="space-y-1 py-8 text-center">
              <h3 className="font-medium">{gt`Create your first bot`}</h3>
              <p className="mx-auto max-w-xs text-muted-foreground">{gt`Start with a name and a goal. Each bot has one conversation.`}</p>
            </div>
          ) : null}
          {groups.map((group) => (
            <Fragment key={group}>
              {group || groups.length > 1 ? (
                <h3 className="truncate py-2 text-xs font-semibold text-muted-foreground">
                  {group || gt`Ungrouped`}
                </h3>
              ) : null}
              {grouped.get(group)?.map((b) => {
                const count = data.cases.filter((c) => c.name === b.name).length;
                return (
                  <div key={b.name} className="flex items-center gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <Button
                        variant="link"
                        className="max-w-full"
                        disabled={busy}
                        size="sm"
                        onClick={() =>
                          b.threadId
                            ? onOpenThread(b.threadId)
                            : go({ kind: "detail", name: b.name })
                        }
                      >
                        <span className="truncate">{b.name}</span>
                      </Button>
                      <p className="truncate text-xs text-muted-foreground">
                        {b.threadId ? gt`Open chat` : gt`Inbox only`}
                        {b.source ? " · " + (b.paused ? gt`Events paused` : b.source) : null}
                      </p>
                    </div>
                    {count ? (
                      <span className="text-xs font-medium text-primary">{gt`Open cases: ${{ count }}`}</span>
                    ) : null}
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label={gt`Open ${{ name: b.name }}`}
                      onClick={() => go({ kind: "detail", name: b.name })}
                    >
                      <ChevronRightIcon />
                    </Button>
                  </div>
                );
              })}
            </Fragment>
          ))}
        </div>
      ) : null}
      {view.kind === "tools" && bot?.threadId ? (
        <BotThreadTools
          environmentId={environmentId}
          threadId={bot.threadId}
          overrides={data?.toolOverrides ?? {}}
          busy={busy}
          onChange={(change) => {
            if (bot.threadId)
              void run({ action: "tools", threadId: bot.threadId, name: bot.name, change });
          }}
        />
      ) : null}
      {editing ? (
        <BotEditor
          bot={bot}
          groups={groups.filter(Boolean)}
          busy={busy}
          modelPicker={model.picker(busy, selection, setPicked)}
          hasModel={!!selection}
          onSave={async (profile, start) => {
            if (bot?.threadId && picked && (!current || !modelSelectionsEqual(picked, current))) {
              if (
                !(await run({
                  action: "model",
                  name: bot.name,
                  threadId: bot.threadId,
                  modelSelection: picked,
                }))
              )
                return;
            }
            const pendingModel =
              !bot?.threadId && selection && (!bot || picked) ? selection : undefined;
            const changed =
              !bot ||
              !!pendingModel ||
              bot.goal !== profile.goal ||
              (bot.groupName ?? null) !== profile.groupName ||
              (bot.memory ?? null) !== profile.memory ||
              bot.source !== profile.source ||
              bot.threshold !== profile.threshold ||
              bot.windowMinutes !== profile.windowMinutes;
            if (
              changed &&
              !(await run({
                ...(bot
                  ? { action: "configure" as const }
                  : {
                      action: "create" as const,
                      ...(start
                        ? {
                            startChat: true,
                            language: locale.startsWith("es") ? ("es" as const) : ("en" as const),
                          }
                        : {}),
                    }),
                profile: pendingModel ? { ...profile, pendingModel } : profile,
              }))
            )
              return;
            go({ kind: "detail", name: profile.name });
          }}
          onDelete={async () => {
            if (!bot) return;
            const prompt = gt`Delete ${{ name: bot.name }} and its event history? The thread will be kept.`;
            if (
              (await requestConfirmDialog(prompt, { variant: "destructive" })) ??
              window.confirm(prompt)
            ) {
              if (await run({ action: "delete", name: bot.name })) go({ kind: "list" });
            }
          }}
        />
      ) : null}
      {view.kind === "detail" && bot ? (
        <>
          <p className="max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere text-muted-foreground">
            {bot.goal}
          </p>
          {bot.startPending && (
            <div role="alert" className="space-y-2 rounded-lg border p-3 text-sm">
              <p>{gt`The bot was saved. Its first review is pending. Check access and select Codex or Claude before retrying.`}</p>
              {bot.threadId && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || bot.paused}
                  onClick={() =>
                    void run({ action: "retryStart", name: bot.name, threadId: bot.threadId! })
                  }
                >{gt`Retry first review`}</Button>
              )}
            </div>
          )}
          {bot.threadId && bot.dedicated && data?.topicModels ? (
            <TopicSettings
              key={JSON.stringify([bot.threadId, bot.topicModel])}
              threadId={bot.threadId}
              bot={bot}
              choices={data.topicModels}
              busy={busy || bot.paused}
              run={run}
            />
          ) : null}
          {bot.threadId && bot.dedicated && data?.memoryEvaluation ? (
            <BotKnowledge
              key={"memory/" + bot.threadId}
              name={bot.name}
              threadId={bot.threadId}
              manage={manage}
            />
          ) : null}
          {bot.memory ? (
            <details>
              <summary className="cursor-pointer font-medium">{gt`Memory`}</summary>
              <p className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                {bot.memory}
              </p>
            </details>
          ) : null}

          {bot.threadId ? (
            <BotMessage
              key={bot.name}
              bot={bot}
              threadId={bot.threadId}
              title={
                bot.dedicated
                  ? gt`Open chat`
                  : (threads.find((t) => t.id === bot.threadId)?.title ?? gt`Open chat`)
              }
              busy={busy}
              onOpenThread={onOpenThread}
              run={run}
            />
          ) : (
            <div className="space-y-2">
              {model.picker(busy, selection, setPicked)}
              <Button size="sm" disabled={busy || !selection} onClick={() => startChat(bot.name)}>
                <MessageSquareIcon />
                {gt`Start chat`}
              </Button>
            </div>
          )}
          {bot.threadId ? (
            <BotWatches
              key={bot.threadId}
              name={bot.name}
              threadId={bot.threadId}
              environmentId={environmentId}
              busy={busy}
              run={run}
              watches={(data?.watches ?? []).filter((w) => w.name === bot.name)}
            />
          ) : null}
          {bot.dedicated && bot.threadId && bot.basicMemory ? (
            <BotBasicMemorySwitch
              name={bot.name}
              threadId={bot.threadId}
              state={bot.basicMemory}
              facts={bot.basicMemoryFacts ?? 0}
              busy={busy}
              run={run}
            />
          ) : null}
          {bot.source || bot.paused ? (
            <div className="flex items-center gap-3 border-t pt-3">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{bot.source}</p>
                <p className="text-xs text-muted-foreground">
                  {bot.paused
                    ? gt`Events paused`
                    : gt`Threshold: ${{ count: bot.threshold }} in ${{ minutes: bot.windowMinutes }} min`}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => run({ action: "pause", name: bot.name, paused: !bot.paused })}
              >
                {bot.paused ? gt`Resume` : gt`Pause`}
              </Button>
            </div>
          ) : null}
          {cases.length ? (
            <section className="space-y-2 border-t pt-3">
              <h4 className="font-medium">{gt`Open cases`}</h4>
              {cases.map((c) => (
                <div key={c.episode} className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="wrap-anywhere">{c.episode}</p>
                    <p className="text-xs text-muted-foreground">
                      {formatDateTimeTimestamp(new Date(c.openedAt).toISOString(), timeFormat)} ·{" "}
                      {gt`Events: ${{ count: c.count }}`} ·{" "}
                      {c.status === "failed"
                        ? gt`Failed`
                        : c.status === "sending"
                          ? gt`Sending…`
                          : c.status === "sent"
                            ? gt`Sent`
                            : gt`Inbox only`}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => run({ action: "resolve", name: c.name, episode: c.episode })}
                  >{gt`Resolve`}</Button>
                </div>
              ))}
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

// Only this human control changes basic memory. Turning it off pauses and keeps
// the facts; erasing them is a separate, confirmed action.
function BotBasicMemorySwitch({
  name,
  threadId,
  state,
  facts,
  busy,
  run,
}: {
  name: string;
  threadId: ThreadId;
  state: "on" | "paused" | "off";
  facts: number;
  busy: boolean;
  run: (input: BotPanelInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const labelId = `bot-basic-memory-${name}`;
  const status =
    state === "on"
      ? gt`On · Saved facts: ${{ count: facts }}`
      : state === "paused"
        ? gt`Paused · Saved facts kept: ${{ count: facts }}. The bot cannot read them.`
        : gt({ context: "basic memory state" })`Off`;
  async function erase() {
    const prompt = gt`Erase all ${{ count: facts }} saved facts of ${{ name }}? This cannot be undone. Basic memory will be turned off.`;
    if ((await requestConfirmDialog(prompt, { variant: "destructive" })) ?? window.confirm(prompt))
      await run({ action: "basicMemory", name, threadId, state: "erase" });
  }
  return (
    <section className="space-y-2 border-t pt-3">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p id={labelId} className="font-medium">{gt`Basic memory`}</p>
          <p className="text-xs text-muted-foreground" data-testid="bot-basic-memory-status">
            {status}
          </p>
        </div>
        <Switch
          aria-labelledby={labelId}
          checked={state === "on"}
          disabled={busy}
          onCheckedChange={(on) =>
            void run({ action: "basicMemory", name, threadId, state: on ? "on" : "paused" })
          }
        />
      </div>
      <p className="text-xs text-muted-foreground">{gt`Learns stable preferences, corrections and decisions from your own messages, and recalls them when relevant. It never stores whole chats, quotes, documents or sensitive data, and a memory grants no permissions. It is not private storage.`}</p>
      {facts > 0 ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void erase()}>
          {gt`Erase memories…`}
        </Button>
      ) : null}
    </section>
  );
}

function BotMessage({
  bot,
  threadId,
  title,
  busy,
  onOpenThread,
  run,
}: {
  bot: Bot;
  threadId: ThreadId;
  title: string;
  busy: boolean;
  onOpenThread: (id: ThreadId) => void;
  run: (input: BotPanelInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  return (
    <form
      className="space-y-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!text.trim() || busy) return;
        if (
          await run({
            action: "send",
            ...(bot.topicPartition ? { topicPartition: bot.topicPartition } : {}),
            name: bot.name,
            threadId,
            message: text.trim(),
            commandId: CommandId.make(randomUUID()),
            messageId: newMessageId(),
          })
        ) {
          setText("");
          setSent(true);
        }
      }}
    >
      <Textarea
        rows={3}
        aria-label={gt`Message`}
        placeholder={gt`Message ${{ name: bot.name }}`}
        value={text}
        maxLength={110000}
        disabled={busy}
        onChange={(e) => {
          setText(e.target.value);
          setSent(false);
        }}
      />
      <div className="flex items-center justify-between gap-3">
        <Button
          variant="outline"
          size="sm"
          type="button"
          className="min-w-0"
          onClick={() => onOpenThread(threadId)}
        >
          <MessageSquareIcon />
          <span className="truncate">{title}</span>
        </Button>
        <Button type="submit" disabled={busy || !text.trim()} size="sm">
          <SendIcon />
          {gt`Send`}
        </Button>
      </div>
      {sent ? (
        <p
          role="status"
          className="text-xs text-muted-foreground"
        >{gt`Message queued. Open the thread to see the reply.`}</p>
      ) : null}
    </form>
  );
}

function BotEditor({
  groups,
  bot,
  modelPicker,
  hasModel,
  busy,
  onSave,
  onDelete,
}: {
  bot: Bot | undefined;
  groups: string[];
  modelPicker: ReactNode;
  hasModel: boolean;
  busy: boolean;
  onSave: (profile: BotProfile, start: boolean) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const gt = useGT();
  const [inboxOnly, setInboxOnly] = useState(false);
  const [source, setSource] = useState(bot?.source ?? "");
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const name = bot?.name ?? String(form.get("name")).trim();
        const goal = String(form.get("goal")).trim();
        if (!name || !goal || busy) return;
        void onSave(
          {
            name,
            goal,
            groupName: String(form.get("groupName")).trim() || null,
            memory: String(form.get("memory")).trim() || null,
            threadId: bot?.threadId ?? null,
            source: source.trim() || null,
            threshold: Number(form.get("threshold") ?? bot?.threshold ?? 1),
            windowMinutes: Number(form.get("windowMinutes") ?? bot?.windowMinutes ?? 10),
          },
          !bot && hasModel && !inboxOnly,
        );
      }}
    >
      {!bot ? (
        <label className="grid gap-1.5">
          {gt`Name`}
          <Input required name="name" maxLength={100} pattern=".*\S.*" />
        </label>
      ) : null}
      <label className="grid gap-1.5">
        {gt`Group`}
        <Input
          name="groupName"
          list="bot-groups"
          defaultValue={bot?.groupName ?? ""}
          maxLength={100}
          placeholder={gt`Choose or create a group (optional)`}
        />
      </label>
      <datalist id="bot-groups">
        {groups.map((g) => (
          <option key={g} value={g} />
        ))}
      </datalist>
      <label className="grid gap-1.5">
        {gt`Goal`}
        <Textarea
          rows={3}
          required
          name="goal"
          onChange={(e) =>
            e.currentTarget.setCustomValidity(e.currentTarget.value.trim() ? "" : gt`Enter a goal.`)
          }
          maxLength={8000}
          defaultValue={bot?.goal}
          placeholder={gt`What should this bot do?`}
        />
      </label>
      <label className="grid gap-1.5">
        {gt`Memory`}
        <Textarea
          name="memory"
          rows={3}
          defaultValue={bot?.memory ?? ""}
          maxLength={8000}
          placeholder={gt`Notes for this bot. Leave out secrets.`}
        />
      </label>
      {modelPicker}
      {!bot ? (
        <div className="space-y-2">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={inboxOnly || !hasModel}
              disabled={!hasModel || busy}
              onChange={(e) => setInboxOnly(e.target.checked)}
            />
            {gt`Inbox only`}
          </label>
          {!inboxOnly && hasModel ? (
            <p className="text-xs text-muted-foreground">{gt`The chat starts with a read-only review. Messages and events may incur charges.`}</p>
          ) : null}
        </div>
      ) : null}
      <label className="grid gap-1.5">
        {gt`Event source`}
        <Input
          value={source}
          pattern="[a-zA-Z0-9][a-zA-Z0-9_.:\-]*"
          maxLength={128}
          onChange={(event) => setSource(event.target.value)}
          placeholder={gt`Optional source key from your adapter`}
        />
      </label>
      {source ? (
        <div className="grid grid-cols-2 gap-3">
          <label className="grid gap-1.5">
            {gt`Event threshold`}
            <Input
              name="threshold"
              required
              type="number"
              min={1}
              max={1000}
              defaultValue={bot?.threshold ?? 1}
            />
          </label>
          <label className="grid gap-1.5">
            {gt`Window (minutes)`}
            <Input
              name="windowMinutes"
              type="number"
              required
              min={1}
              max={10080}
              defaultValue={bot?.windowMinutes ?? 10}
            />
          </label>
        </div>
      ) : null}
      <div className="flex justify-end gap-2">
        {bot ? (
          <Button
            type="button"
            size="sm"
            variant="ghost-destructive"
            className="mr-auto"
            disabled={busy}
            onClick={onDelete}
          >
            <Trash2Icon />
            {gt`Delete`}
          </Button>
        ) : null}
        <Button type="submit" size="sm" disabled={busy}>
          {bot ? gt`Save changes` : gt`Create bot`}
        </Button>
      </div>
    </form>
  );
}
