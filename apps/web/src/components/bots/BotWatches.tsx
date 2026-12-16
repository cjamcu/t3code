import { useState } from "react";
import { useGT, useMessages } from "gt-react";
import {
  BOT_POLL_INTERVALS,
  DEFAULT_BOT_POLL_SECONDS,
  type BotWatch,
  type BotPanelInput,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { RefreshCwIcon } from "lucide-react";

type Props = {
  name: string;
  threadId: ThreadId;
  environmentId: EnvironmentId;
  busy: boolean;
  watches: readonly BotWatch[];
  run: (input: BotPanelInput) => Promise<boolean>;
};

function ServerPicker({
  environmentId,
  threadId,
  watches,
  select,
}: Pick<Props, "environmentId" | "threadId" | "watches"> & { select: (name: string) => void }) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.toolsList({ environmentId, input: { threadId } }),
    useMessages(),
  );
  if (!query.data) return <p role="status">{query.error ?? gt`Loading…`}</p>;
  const options = query.data.mcpServers.filter(
    (s) => s.enabled && !watches.some((w) => w.server === s.name),
  );
  return options.length ? (
    <div className="flex flex-wrap gap-2">
      {options.map((s) => (
        <Button key={s.name} size="sm" variant="outline" onClick={() => select(s.name)}>
          {s.name}
        </Button>
      ))}
    </div>
  ) : (
    <p>{gt`No other enabled MCP servers`}</p>
  );
}

export function BotWatches({ name, threadId, environmentId, busy, watches, run }: Props) {
  const gt = useGT();
  const [server, setServer] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [resource, setResource] = useState("");
  const [autoRoute, setAutoRoute] = useState(false);
  const [semanticRouting, setSemanticRouting] = useState(false);
  const [polling, setPolling] = useState(false);
  const [seconds, setSeconds] =
    useState<(typeof BOT_POLL_INTERVALS)[number]>(DEFAULT_BOT_POLL_SECONDS);
  const intervalLabel = (seconds: number) =>
    seconds % 60 === 0 ? gt`Every ${{ minutes: seconds / 60 }} min` : gt`Every ${{ seconds }} sec`;
  const current = watches.find((w) => w.server === server);
  const base = { action: "watch", name, threadId } as const;
  function edit(value: string) {
    const row = watches.find((w) => w.server === value);
    setServer(value);
    setInstruction(row?.instruction ?? "");
    setResource(row?.resource ?? "");
    setAutoRoute(row?.autoRoute ?? false);
    setSemanticRouting(row?.semanticRouting ?? false);
    setPolling(row?.polling ?? false);
    setSeconds(row?.pollIntervalSeconds ?? DEFAULT_BOT_POLL_SECONDS);
  }
  function status(watch: BotWatch) {
    const value = watch.status;
    switch (value) {
      case "watch":
      case "webhook":
      case "listening":
        return gt`Listening`;
      case "polling":
        if (
          watch.effectivePollIntervalSeconds &&
          watch.effectivePollIntervalSeconds !== watch.pollIntervalSeconds
        )
          return gt`Shared polling` + " · " + intervalLabel(watch.effectivePollIntervalSeconds);
        return intervalLabel(watch.pollIntervalSeconds ?? 60);
      case "read-only":
        return gt`Read only. Enable polling to check for changes.`;
      case "paused":
        return gt`Events paused`;
      case "pending":
        return gt`Connecting…`;
      case "choose":
        return gt`Choose a resource`;
      case "permission":
        return gt`Check MCP access`;
      case "account":
        return gt`Connection changed. Remove and add this source again.`;
      case "adapter":
      case "no-resource":
      case "transport":
        return gt`No compatible event source`;
      default:
        return gt`Connection failed` + " · " + value;
    }
  }
  return (
    <section className="space-y-2 border-t pt-3">
      <div className="flex items-center gap-2">
        <h4 className="min-w-0 flex-1 font-medium">{gt`MCP events`}</h4>
        {watches.length > 0 ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={gt`Refresh`}
            disabled={busy}
            onClick={() => run({ action: "list" })}
          >
            <RefreshCwIcon />
          </Button>
        ) : null}
        {server === null ? (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => edit("")}
          >{gt`Add`}</Button>
        ) : null}
      </div>
      {watches.map((w) => (
        <div className="space-y-1 py-1" key={w.server}>
          <div className="flex flex-wrap items-center gap-1">
            <strong className="min-w-0 flex-1 truncate font-medium">
              {w.server}
              {w.feed ? " · " + w.feed : ""}
            </strong>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => edit(w.server)}
            >{gt`Edit`}</Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                run({ ...base, server: w.server, operation: w.paused ? "resume" : "pause" })
              }
            >
              {w.paused ? gt`Resume` : gt`Pause`}
            </Button>
          </div>
          {w.autoRoute ? (
            <p className="text-xs font-medium">
              {w.semanticRouting ? gt`AI routing` : gt`Automatic routing`}
            </p>
          ) : null}
          <p className="wrap-anywhere">{w.instruction}</p>
          <p role="status" className="text-xs text-muted-foreground">
            {status(w)}
            {w.version ? " · MCP " + w.version : ""}
          </p>
        </div>
      ))}
      {server === "" ? (
        <ServerPicker
          environmentId={environmentId}
          threadId={threadId}
          watches={watches}
          select={edit}
        />
      ) : null}
      {server ? (
        <div className="space-y-2">
          <label className="block space-y-1">
            <span>{server}</span>
            <Textarea
              maxLength={500}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder={gt`What should I watch for?`}
            />
          </label>
          {current?.choices.length ? (
            <Select
              value={resource}
              onValueChange={(v) => {
                if (v !== resource) {
                  setResource(v ?? "");
                  setSemanticRouting(false);
                  if (!v) setAutoRoute(false);
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Choose a resource`}>
                <SelectValue>
                  {current.choices.find((c) => c.key === resource)?.label ?? gt`Automatic`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="">{gt`Automatic`}</SelectItem>
                {current.choices.map((c) => (
                  <SelectItem key={c.key} value={c.key}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {resource || autoRoute ? (
            <div className="space-y-1">
              <label className="flex items-center gap-2">
                <Switch
                  size="sm"
                  checked={autoRoute}
                  onCheckedChange={(enabled) => {
                    setAutoRoute(enabled);
                    if (!enabled) setSemanticRouting(false);
                  }}
                />
                {gt`Automatic routing`}
              </label>
              <p className="text-xs text-muted-foreground">{gt`Send each event to one matching bot with access. This bot handles the rest.`}</p>
              {autoRoute && resource ? (
                <div className="mt-2 space-y-1 border-l pl-3">
                  <label className="flex items-center gap-2">
                    <Switch
                      size="sm"
                      checked={semanticRouting}
                      onCheckedChange={setSemanticRouting}
                    />
                    {gt`AI routing`}
                  </label>
                  <p className="text-xs text-muted-foreground">{gt`Sends short event excerpts and bot roles to your text generation model to choose a bot. This uses model credits.`}</p>
                </div>
              ) : null}
            </div>
          ) : null}
          <label className="flex items-center gap-2">
            <Switch size="sm" checked={polling} onCheckedChange={setPolling} />
            {gt`Allow polling if live updates are unavailable`}
          </label>
          {polling ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{gt`Interval`}</span>
              <Select
                value={seconds}
                onValueChange={(value) => {
                  if (value) setSeconds(value);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Interval`}>
                  <SelectValue>{intervalLabel(seconds)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {BOT_POLL_INTERVALS.map((value) => (
                    <SelectItem key={value} value={value}>
                      {intervalLabel(value)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy || (autoRoute ? !resource : !instruction.trim())}
              onClick={async () => {
                if (
                  await run({
                    ...base,
                    operation: "save",
                    server,
                    ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
                    autoRoute,
                    ...(autoRoute && semanticRouting ? { semanticRouting: true } : {}),
                    polling,
                    ...(polling ? { pollIntervalSeconds: seconds } : {}),
                    ...(resource ? { resource } : {}),
                  })
                )
                  setServer(null);
              }}
            >{gt`Save changes`}</Button>
            {current ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={async () => {
                  if (await run({ ...base, operation: "remove", server })) setServer(null);
                }}
              >{gt`Remove`}</Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {server !== null ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => setServer(null)}
        >{gt`Cancel`}</Button>
      ) : null}
    </section>
  );
}
