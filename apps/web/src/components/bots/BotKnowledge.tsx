import {
  CommandId,
  type BotMemoryEntry,
  type BotMemoryOrder,
  type BotPanelInput,
  type BotPanelResult,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectTrigger, SelectPopup, SelectValue, SelectItem } from "../ui/select";

export function TopicSettings({
  bot,
  threadId,
  choices,
  busy,
  run,
}: {
  bot: BotPanelResult["bots"][number];
  threadId: ThreadId;
  choices: NonNullable<BotPanelResult["topicModels"]>;
  busy: boolean;
  run: (input: BotPanelInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const [instanceId, pick] = useState(bot.topicModel?.instanceId ?? choices[0]?.instanceId);
  const [model, setModel] = useState(bot.topicModel?.model ?? "");
  const choice = choices.find((c) => c.instanceId === instanceId);
  const changed =
    bot.topicModel?.instanceId !== instanceId || bot.topicModel?.model !== model.trim();
  const change = async (enable: boolean) => {
    if (
      bot.topicModel &&
      !(
        (await requestConfirmDialog(
          gt`This stops pending topics. Previous topics stay on this host and will not be sent to another model. Continue?`,
        )) ?? false
      )
    )
      return;
    if (enable && !choice) return;
    await run({
      action: "topicModel",
      name: bot.name,
      threadId,
      selection: enable && choice ? { instanceId: choice.instanceId, model: model.trim() } : null,
    });
  };
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer font-medium">
        {gt`Simultaneous topics`}
        {bot.topicModel ? " · " + gt`Enabled` : null}
      </summary>
      <p className="text-xs text-muted-foreground">{gt`The selected text model receives the bot goal and messages from the same topic. It cannot use tools, files or your manual notes. Earlier chats and tool activity remain under Agent activity.`}</p>
      {choices.length ? (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={instanceId ?? null}
            onValueChange={(id) => {
              if (id) pick(id);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Text generator`}>
              <SelectValue>{choice?.label ?? gt`Unavailable`}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {choices.map((c) => (
                <SelectItem key={c.instanceId} value={c.instanceId}>
                  {c.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Input
            className="min-w-32 flex-1"
            placeholder={gt`Model ID`}
            aria-label={gt`Model ID`}
            maxLength={200}
            value={model}
            onChange={(e) => setModel(e.target.value)}
          />
          <Button
            size="sm"
            disabled={busy || !choice || !model.trim() || !changed}
            onClick={() => void change(true)}
          >
            {bot.topicModel ? gt`Save` : gt`Enable topics`}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{gt`Add an enabled text generator in settings to use topics.`}</p>
      )}
      {bot.topicModel && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void change(false)}
        >{gt`Disable topics`}</Button>
      )}
    </details>
  );
}

export function BotKnowledge({
  name,
  threadId,
  manage,
}: {
  name: string;
  threadId: ThreadId;
  manage: (input: BotPanelInput) => Promise<BotPanelResult | string>;
}) {
  const gt = useGT();
  const [scope, setScope] = useState("private");
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [selected, select] = useState<BotMemoryEntry>();
  const [entries, setEntries] = useState<readonly BotMemoryEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, report] = useState("");
  const request = async (order: BotMemoryOrder) => {
    setBusy(true);
    report("");
    const result = await manage({
      action: "memory",
      name,
      threadId,
      commandId: CommandId.make(randomUUID()),
      order: { ...order, scope },
    });
    setBusy(false);
    setEntries([]);
    select(undefined);
    setValue("");
    if (typeof result === "string" || !result.memoryResult) {
      report(gt`Memory unavailable or changed. Search again.`);
      return;
    }
    const { entries: rows, forgotten } = result.memoryResult;
    setEntries(rows);
    if (forgotten) {
      setKey("");
      report(gt`Forgotten`);
    } else if (!rows.length) report(gt`No matches`);
    else if (order.kind !== "search" && order.kind !== "history") report(gt`Saved`);
  };
  return (
    <details className="space-y-2">
      <summary className="cursor-pointer font-medium">{gt`What this bot remembers`}</summary>
      <fieldset disabled={busy} className="space-y-2">
        <Input
          aria-label={gt`Memory scope`}
          value={scope}
          onChange={(e) => {
            setScope(e.target.value);
            setEntries([]);
            select(undefined);
            setKey("");
            setValue("");
            report("");
          }}
        />
        <p className="text-xs text-muted-foreground">{gt`Evaluation only. Use private, global or team:ID with an existing grant.`}</p>
        <div className="flex gap-2">
          <Input
            aria-label={gt`Fact or search terms`}
            placeholder={gt`Fact or search terms`}
            maxLength={160}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              select(undefined);
              setValue("");
            }}
          />
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void request({ kind: "search", ...(key.trim() ? { query: key.trim() } : {}) })
            }
          >{gt`Search`}</Button>
        </div>
        <div className="flex gap-2">
          <Input
            aria-label={gt`Value`}
            placeholder={gt`Value`}
            maxLength={800}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <Button
            size="sm"
            disabled={!key.trim() || !value.trim()}
            onClick={() =>
              void request({
                kind: selected ? "correct" : "save",
                key,
                value,
                expectedRevision: selected?.revision ?? 0,
              })
            }
          >
            {selected ? gt`Correct` : gt`Save`}
          </Button>
        </div>
        {status && <p role="status">{status}</p>}
        {entries.map((entry) => {
          const current = entries.find((row) => row.id === entry.id)!;
          return (
            <div
              key={entry.id + "/" + entry.revision}
              className="space-y-1 rounded-md border p-2 text-sm wrap-anywhere"
            >
              <bdi className="font-medium">{entry.key}</bdi> · {entry.value}
              <p className="text-xs text-muted-foreground">
                {entry.scope} · v{entry.revision} · {entry.source} ·{" "}
                {new Date(entry.validFrom).toISOString()}{" "}
                {entry.validUntil ? "– " + new Date(entry.validUntil).toISOString() : null}
              </p>
              <div className="flex flex-wrap gap-1">
                {current.revision === entry.revision ? (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        select(entry);
                        setKey(entry.key);
                        setValue(entry.value);
                      }}
                    >{gt`Edit`}</Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void request({ kind: "history", key: entry.key })}
                    >{gt`History`}</Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={async () => {
                        if (
                          await requestConfirmDialog(
                            gt`Permanently forget this fact and all versions?`,
                            { variant: "destructive" },
                          )
                        )
                          await request({
                            kind: "forget",
                            key: entry.key,
                            expectedRevision: entry.revision,
                          });
                      }}
                    >{gt`Forget`}</Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void request({
                        kind: "revert",
                        key: entry.key,
                        revision: entry.revision,
                        expectedRevision: current.revision,
                      })
                    }
                  >{gt`Restore`}</Button>
                )}
              </div>
            </div>
          );
        })}
      </fieldset>
    </details>
  );
}
