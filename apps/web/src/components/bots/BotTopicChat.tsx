import { Input } from "../ui/input";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  CommandId,
  botQuotePreview,
  type BotTopicQuote,
  type BotFollowup,
  type BotTopicOrder,
  type BotTopicReceipt,
  type EnvironmentId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useGT } from "gt-react";
import { ReplyIcon, SendIcon, XIcon } from "lucide-react";
import { CitationCardTitle, citationCardClassName } from "../chat/AssistantCitationChip";
import { cn, newMessageId, randomUUID } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

type Props = {
  name: string;
  version: string;
  onRead?: ((version: string) => void) | undefined;
  request: (
    order: BotTopicOrder,
    signal?: AbortSignal,
  ) => Promise<readonly BotTopicReceipt[] | string>;
};
export function ConnectedBotTopics({
  partition,
  version,
  environmentId,
  threadId,
  name,
  onRead,
}: {
  version: string;
  partition: string | undefined;
  onRead?: Props["onRead"];
  environmentId: EnvironmentId;
  threadId: ThreadId;
  name: string;
}) {
  const manage = useAtomCommand(serverEnvironment.manageBots, { reportFailure: false });
  return (
    <BotTopicChat
      name={name}
      version={version}
      onRead={onRead}
      request={async (order, signal) => {
        const result = await manage(
          {
            environmentId,
            input: {
              action: "topic",
              name,
              threadId,
              order,
              ...(partition ? { topicPartition: partition } : {}),
            },
          },
          { signal },
        );
        return result._tag === "Failure"
          ? String(squashAtomCommandFailure(result))
          : (result.value.topics ?? []);
      }}
    />
  );
}

type Submit = Extract<BotTopicOrder, { kind: "submit" }>;
function focusOriginal(container: HTMLElement | null, id: MessageId) {
  const source = container?.querySelector<HTMLElement>(`[data-topic-message="${CSS.escape(id)}"]`);
  if (!source) return false;
  source.focus({ preventScroll: true });
  source.scrollIntoView({ block: "center" });
  return true;
}

function selectedQuote(rows: readonly BotTopicReceipt[], id: MessageId): BotTopicQuote | null {
  for (const row of rows) {
    if (row.status === "cancelled" || row.status === "superseded") continue;
    if (row.messageId === id)
      return {
        messageId: id,
        author: row.notice ? "assistant" : "user",
        text: botQuotePreview(row.message),
      };
    if (row.answerId === id && row.answer)
      return { messageId: id, author: "assistant", text: botQuotePreview(row.answer) };
  }
  return null;
}

function FollowupControls({
  item,
  messageId,
  busy,
  run,
}: {
  item: BotFollowup;
  messageId: MessageId;
  busy: boolean;
  run: (order: BotTopicOrder) => Promise<void>;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const base = { kind: "tracking", messageId, revision: item.revision } as const;
  const due = item.dueAt ? new Date(item.dueAt) : null;
  const local = due
    ? new Date(due.getTime() - due.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
    : "";
  const paused = item.state === "paused";
  return (
    <div className="rounded-lg border px-3 py-2 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">
          {item.state === "closed" ? gt`Closed` : paused ? gt`Paused` : gt`Following up`}
        </span>
        {item.kind === "transfer" && (
          <span>
            {item.amount && item.amount + " · "}
            {gt`Confirmed`} {item.confirmed}/{item.expected}
          </span>
        )}
        {due && <time dateTime={due.toISOString()}>{due.toLocaleString()}</time>}
      </div>
      {item.state !== "closed" &&
        (editing ? (
          <form
            className="mt-2 flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              const stamp = String(form.get("due") ?? "");
              void run({
                ...base,
                operation: "correct",
                expected: Number(form.get("expected") ?? 1),
                dueAt: stamp === local ? item.dueAt : stamp ? new Date(stamp).getTime() : null,
              });
            }}
          >
            {item.kind === "transfer" && (
              <label className="w-24">
                {gt`Expected transfers`}
                <Input
                  nativeInput
                  type="number"
                  name="expected"
                  min={item.confirmed + 1}
                  max={99}
                  required
                  defaultValue={item.expected}
                />
              </label>
            )}
            <label className="min-w-0">
              {gt`Deadline`}
              <Input
                nativeInput
                type="datetime-local"
                name="due"
                required={item.kind !== "transfer"}
                defaultValue={local}
              />
            </label>
            <Button size="sm" type="submit" disabled={busy}>{gt`Save`}</Button>
            <Button
              size="sm"
              variant="ghost"
              type="button"
              onClick={() => setEditing(false)}
            >{gt`Cancel`}</Button>
          </form>
        ) : (
          <div className="mt-1 flex flex-wrap gap-1">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setEditing(true)}
            >{gt`Edit`}</Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void run({ ...base, operation: paused ? "resume" : "pause" })}
            >
              {paused ? gt`Resume` : gt`Pause`}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void run({ ...base, operation: "close" })}
            >{gt`Close follow-up`}</Button>
          </div>
        ))}
    </div>
  );
}
const emptyRows: readonly BotTopicReceipt[] = [];
export function BotTopicChat({ version, request, name, onRead }: Props) {
  const gt = useGT();
  const view = useOwnerWindow();
  const [page, setPage] = useState<{
    version: string;
    refresh: number;
    rows: readonly BotTopicReceipt[];
  } | null>(null);
  const rows = page?.rows ?? emptyRows;
  const [cursor, setCursor] = useState<
    { tracked?: boolean; before?: MessageId } | { anchor: MessageId }
  >();
  const tracked = !!(cursor && "tracked" in cursor && cursor.tracked);
  const conversation = useRef<HTMLDivElement>(null);
  const jumpTarget = useRef<MessageId | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [draft, setDraft] = useState("");
  const [selection, setSelection] = useState<{
    relation: "followup" | "correction";
    messageId: MessageId;
  } | null>(null);
  const [forceNew, setForceNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<Submit | null>(null);
  const edit = useRef(0);
  const [outbox, setOutbox] = useState<readonly { order: Submit; failure?: string }[]>([]);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const read = useEffectEvent(
    async (signal: AbortSignal, requestedVersion: string, requestedRefresh: number) => {
      const result = await request({ kind: "status", ...cursor }, signal);
      if (signal.aborted || requestedVersion !== version || requestedRefresh !== refresh) return;
      if (typeof result === "string") {
        jumpTarget.current = null;
        setPage(null);
        setError(result);
      } else setPage({ version: requestedVersion, refresh: requestedRefresh, rows: result });
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each directory revision invalidates an in-flight page fetch, cancelled on unmount or navigation
  useEffect(() => {
    const controller = new AbortController();
    // oxlint-disable-next-line react/set-state-in-effect -- the request only updates rows after awaiting the host response
    void read(controller.signal, version, refresh);
    return () => controller.abort();
  }, [version, refresh]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the DOM scroll position at the latest response while the reader is at the end
  useEffect(() => {
    if (jumpTarget.current && focusOriginal(conversation.current, jumpTarget.current)) {
      jumpTarget.current = null;
      return;
    }
    if (rows.length && follow.current) end.current?.scrollIntoView({ block: "end" });
  }, [rows]);
  // Only acknowledge a committed, current page. Loading, inspecting an
  // older quote, or keeping a background window open is not a visit.
  const lastRead = useRef<string | null>(null);
  const acknowledge = useEffectEvent(() => {
    if (
      !onRead ||
      cursor ||
      !page ||
      page.refresh !== refresh ||
      page.version !== version ||
      lastRead.current === version ||
      !rows.some((item) => item.answer || item.notice)
    )
      return;
    const activity = getDocumentActivity(view);
    if (!activity.focused || !activity.visible) return;
    lastRead.current = version;
    onRead(version);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronize the server visit with a loaded page and its owning window's focus.
  useEffect(() => {
    if (!page) return;
    acknowledge();
    return subscribeDocumentActivity(() => acknowledge(), view);
  }, [page, view]);
  const selected = selection ? selectedQuote(rows, selection.messageId) : null;
  const select = (messageId: MessageId, relation: "followup" | "correction") => {
    edit.current++;
    setSelection({ messageId, relation });
    setForceNew(false);
    input.current?.focus();
  };
  const navigate = (next?: typeof cursor) => {
    follow.current = !next;
    jumpTarget.current = next && "anchor" in next ? next.anchor : null;
    setCursor(next);
    setError(null);
    setRefresh((n) => n + 1);
  };
  const author = (quote: BotTopicQuote) => (quote.author === "user" ? gt`You` : name);
  const citation = (quote: BotTopicQuote, correction = false) => (
    <button
      type="button"
      aria-label={[correction ? gt`Correction` : null, author(quote), quote.text]
        .filter(Boolean)
        .join(" ")}
      className={cn(citationCardClassName, "mb-1 w-full cursor-pointer")}
      onClick={() => {
        if (!focusOriginal(conversation.current, quote.messageId))
          navigate({ anchor: quote.messageId });
      }}
    >
      <CitationCardTitle>
        {correction && <>{gt`Correction`} · </>}
        {author(quote)}
      </CitationCardTitle>
      <span className="line-clamp-2 wrap-anywhere" dir="auto">
        {quote.text}
      </span>
    </button>
  );
  const run = async (order: BotTopicOrder) => {
    if (busy) return;
    setBusy(true);
    // React Compiler cannot compile try/finally, so release busy on both paths.
    let res: Awaited<ReturnType<typeof request>>;
    try {
      res = await request(order);
    } catch (error) {
      setBusy(false);
      throw error;
    }
    setBusy(false);
    if (typeof res === "string") {
      setError(res);
      return;
    }
    setError(null);
    setRefresh((n) => n + 1);
  };
  // The server serializes each topic and owns retries. Keep its stable
  // dispatch IDs when a slow or lost acknowledgement overlaps a later draft.
  const post = async (order: Submit, generation?: number) => {
    const others = (items: typeof outbox) =>
      items.filter((item) => item.order.messageId !== order.messageId);
    setOutbox((items) => [...others(items), { order }]);
    const result = await request(order).catch(() => gt`Failed`);
    if (typeof result === "string") {
      if (generation !== edit.current) {
        setOutbox((items) => [...others(items), { order, failure: result }]);
        return;
      }
      pending.current = order;
      setError(result);
      setDraft(order.message);
      setSelection(selection);
      setForceNew(forceNew);
    } else {
      if (generation === edit.current && cursor) navigate();
      else setRefresh((n) => n + 1);
    }
    setOutbox(others);
  };
  const send = () => {
    const message = draft.trim();
    if (!message || (selection && !selected) || outbox.length >= 256) return;
    const relation = selection?.relation ?? (forceNew ? "new" : undefined);
    const replyTo = selection?.messageId;
    const last = pending.current;
    // A lost acknowledgement must not turn a second click into another dispatch.
    const order: Submit =
      last && last.message === message && last.replyTo === replyTo && last.relation === relation
        ? last
        : {
            kind: "submit",
            message,
            commandId: CommandId.make(randomUUID()),
            messageId: newMessageId(),
            ...(relation ? { relation } : {}),
            ...(replyTo ? { replyTo } : {}),
          };
    pending.current = null;
    setDraft("");
    setSelection(null);
    setForceNew(false);
    setError(null);
    void post(order, ++edit.current);
  };
  const labels = {
    queued: gt`Queued`,
    running: gt`Working`,
    waiting: gt`Waiting for a reply`,
    done: gt`Completed`,
    failed: gt`Failed`,
    uncertain: gt`Awaiting confirmation`,
    superseded: gt`Corrected`,
    cancelled: gt`Cancelled`,
  };
  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="mx-auto flex w-full max-w-3xl justify-end px-4 pt-1">
        <Button
          variant={tracked ? "secondary" : "ghost"}
          size="sm"
          aria-pressed={tracked}
          onClick={() => navigate(tracked ? undefined : { tracked: true })}
        >{gt`Follow-ups`}</Button>
      </div>
      <div
        ref={conversation}
        className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-4"
        onScroll={(event) => {
          const el = event.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 py-5">
          {tracked && !rows.length && (
            <span className="text-center text-sm text-muted-foreground">{gt`No open follow-ups`}</span>
          )}
          {rows.length === 50 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                navigate({ before: rows[0]!.messageId, ...(tracked ? { tracked: true } : {}) });
              }}
            >{gt`Older messages`}</Button>
          )}
          {rows.map((row) => {
            const active = ["running", "waiting", "queued", "uncertain", "failed"].includes(
              row.status,
            );
            if (row.notice)
              return (
                <article key={row.messageId} className="flex flex-col items-start gap-1 text-sm">
                  <div
                    data-topic-message={row.messageId}
                    tabIndex={-1}
                    className="max-w-[90%] rounded-lg focus:ring-2 focus:ring-inset focus:ring-ring"
                  >
                    <strong className="text-xs">{name}</strong>
                    {row.quote && citation(row.quote)}
                    <p dir="auto" className="whitespace-pre-wrap wrap-anywhere leading-relaxed">
                      {row.message}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => select(row.messageId, "followup")}
                  >
                    <ReplyIcon className="size-3" />
                    {gt`Reply`}
                  </Button>
                </article>
              );
            const canReply = (active || row.status === "done") && row.status !== "uncertain";
            return (
              <article key={row.messageId} className="flex flex-col gap-2 text-sm">
                <div
                  data-topic-message={row.messageId}
                  tabIndex={-1}
                  className="max-w-[90%] self-end rounded-2xl bg-muted px-4 py-2 focus:ring-2 focus:ring-inset focus:ring-ring"
                >
                  {row.quote && citation(row.quote, row.relation === "correction")}
                  <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">
                    {row.message}
                  </p>
                </div>
                {row.tracking && (
                  <FollowupControls
                    key={row.tracking.revision}
                    item={row.tracking}
                    messageId={row.messageId}
                    busy={busy}
                    run={run}
                  />
                )}
                {canReply && (
                  <div className="flex self-end text-muted-foreground">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => select(row.messageId, "followup")}
                    >
                      <ReplyIcon className="size-3" />
                      {gt`Reply`}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => select(row.messageId, "correction")}
                    >
                      {gt`Correct`}
                    </Button>
                  </div>
                )}
                {row.answer && (
                  <div
                    data-topic-message={row.answerId}
                    tabIndex={-1}
                    className="max-w-[90%] self-start rounded-lg focus:ring-2 focus:ring-inset focus:ring-ring"
                  >
                    {row.answerQuote && citation(row.answerQuote)}
                    <p dir="auto" className="whitespace-pre-wrap wrap-anywhere leading-relaxed">
                      {row.answer}
                    </p>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                  {canReply && row.answerId && row.answer && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => select(row.answerId!, "followup")}
                    >
                      <ReplyIcon className="size-3" />
                      {gt`Reply`}
                    </Button>
                  )}
                  <span role="status" className="me-auto wrap-anywhere">
                    {!row.tracking || row.status !== "done" ? labels[row.status] : null}
                    {row.progress ? " · " + row.progress : ""}
                  </span>
                  {active &&
                    (["retry", "cancel"] as const).map((kind) =>
                      kind === "retry" && row.status !== "failed" ? null : (
                        <Button
                          key={kind}
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void run({
                              kind,
                              messageId: row.messageId,
                              commandId: CommandId.make(randomUUID()),
                              attempt: row.attempt,
                            })
                          }
                        >
                          {kind === "retry" ? gt`Retry` : gt`Cancel topic`}
                        </Button>
                      ),
                    )}
                </div>
              </article>
            );
          })}
          {outbox.map(({ order, failure }) =>
            rows.some((row) => row.messageId === order.messageId) ? null : (
              <article
                key={order.messageId}
                className="max-w-[90%] self-end rounded-2xl bg-muted px-4 py-2 text-sm"
              >
                <p className="whitespace-pre-wrap wrap-anywhere" dir="auto">
                  {order.message}
                </p>
                {failure ? (
                  <div className="flex flex-wrap items-center gap-1 text-xs">
                    <span role="alert" className="text-destructive">
                      {failure}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void post(order)}
                    >{gt`Retry`}</Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={gt`Dismiss`}
                      onClick={() =>
                        setOutbox((items) => items.filter((item) => item.order !== order))
                      }
                    >
                      <XIcon className="size-3" />
                    </Button>
                  </div>
                ) : (
                  <span
                    role="status"
                    className="text-xs text-muted-foreground"
                  >{gt`Sending…`}</span>
                )}
              </article>
            ),
          )}
          <div ref={end} />
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl px-4 pb-5">
        {cursor && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              navigate();
            }}
          >{gt`Latest messages`}</Button>
        )}
        {error && (
          <p role="alert" className="pb-2 text-sm text-destructive">
            {error}
          </p>
        )}
        <form
          className="rounded-2xl border bg-card p-2"
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
        >
          {selection && (
            <div className="flex items-center gap-2 px-2 text-xs text-muted-foreground">
              <div className="min-w-0 flex-1 border-s-2 border-primary ps-2">
                <CitationCardTitle>
                  {selection.relation === "followup" ? gt`Reply` : gt`Correct`}
                  {selected && <> · {author(selected)}</>}
                </CitationCardTitle>
                <span className="block truncate" dir="auto">
                  {selected?.text ?? gt`Message unavailable`}
                </span>
              </div>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-label={gt`Clear selection`}
                onClick={() => {
                  edit.current++;
                  setSelection(null);
                }}
                type="button"
              >
                <XIcon className="size-3" />
              </Button>
            </div>
          )}
          <Textarea
            ref={input}
            value={draft}
            aria-label={gt`Message`}
            placeholder={gt`Message`}
            className="min-h-14 resize-none"
            onChange={(event) => {
              edit.current++;
              setDraft(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send();
              }
            }}
          />
          <div className="flex items-center justify-between">
            <Button
              type="button"
              size="sm"
              variant={forceNew ? "secondary" : "ghost"}
              aria-pressed={forceNew}
              disabled={busy}
              onClick={() => {
                edit.current++;
                setSelection(null);
                setForceNew(!forceNew);
              }}
            >{gt`New topic`}</Button>
            <Button
              size="sm"
              type="submit"
              disabled={!draft.trim() || outbox.length >= 256 || (!!selection && !selected)}
            >
              <SendIcon className="size-3" />
              {gt`Send`}
            </Button>
          </div>
        </form>
      </div>
    </section>
  );
}
