import { useAtomValue } from "@effect/atom-react";
import type {
  AgentToolsList,
  BotPanelInput,
  EnvironmentId,
  ModelSelection,
  ThreadId,
  ThreadToolOverrides,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { TraitsPicker } from "../chat/TraitsPicker";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { scheduledTaskDefaultModel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";

type ToolChange = NonNullable<Extract<BotPanelInput, { action: "tools" }>["change"]>;

export function useBotModel(environmentId: EnvironmentId) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const entries = providerInstanceEntriesFor(providers, settings, null);
  return {
    selection: scheduledTaskDefaultModel(settings, null, entries),
    picker: (
      busy: boolean,
      selection: ModelSelection | null,
      setModel: (next: ModelSelection) => void,
    ) => {
      const entry = entries.find((e) => e.instanceId === selection?.instanceId);
      return selection ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{gt`Model`}</span>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              disabled={busy}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={getCustomModelOptionsByInstance(
                settings,
                providers,
                selection.instanceId,
                selection.model,
              )}
              isComposerOwned={false}
              onInstanceModelChange={(id, value) => {
                if (id !== selection.instanceId || value !== selection.model)
                  setModel(createModelSelection(id, value));
              }}
            />
            {entry ? (
              <TraitsPicker
                provider={entry.driverKind}
                models={entry.models}
                model={selection.model}
                modelOptions={selection.options ?? []}
                allowPromptInjectedEffort={false}
                includePlanAgent={selectsPlanAgent(selection.options)}
                disabled={busy}
                onModelOptionsChange={(options) =>
                  setModel(createModelSelection(selection.instanceId, selection.model, options))
                }
              />
            ) : null}
          </div>
        </div>
      ) : (
        <p className="text-muted-foreground">{gt`No model available`}</p>
      );
    },
  };
}

export function BotThreadTools({
  environmentId,
  threadId,
  ...props
}: { environmentId: EnvironmentId; threadId: ThreadId } & ToolListProps) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.toolsList({ environmentId, input: { threadId } }),
    useMessages(),
  );
  if (!query.data) return <p role="status">{query.error ?? gt`Loading…`}</p>;
  return <BotToolList {...props} catalog={query.data} />;
}
type ToolListProps = {
  overrides: ThreadToolOverrides;
  busy: boolean;
  onChange: (change: ToolChange) => void;
};
export function BotToolList({
  catalog,
  overrides,
  busy,
  onChange,
}: ToolListProps & { catalog: AgentToolsList }) {
  const gt = useGT();
  const [filter, setFilter] = useState("");
  const sections = ["mcpServers", "skills"] as const;
  const rows = sections.map((section) => {
    const tools = catalog[section].filter((tool) =>
      tool.name.toLowerCase().includes(filter.trim().toLowerCase()),
    );
    if (!tools.length) return null;
    const switches = overrides[section] ?? {};
    return (
      <section key={section}>
        <h4 className="mb-1 font-medium">{section === "skills" ? gt`Skills` : gt`MCP servers`}</h4>
        <div className="divide-y">
          {tools.map((tool) => {
            const name = tool.name;
            const custom = Object.hasOwn(switches, name);
            return (
              <div key={name} className="flex items-center gap-3 py-2">
                <span className="min-w-0 flex-1 wrap-anywhere">{name}</span>
                {custom ? (
                  <Button
                    variant="ghost-muted"
                    size="sm"
                    disabled={busy}
                    onClick={() => onChange({ section, name, enabled: null })}
                  >{gt`Use default`}</Button>
                ) : null}
                <Switch
                  size="sm"
                  aria-label={name}
                  disabled={busy}
                  checked={custom ? switches[name] : tool.settingsEnabled}
                  onCheckedChange={(enabled) => onChange({ section, name, enabled })}
                />
              </div>
            );
          })}
        </div>
      </section>
    );
  });
  return (
    <div className="space-y-4">
      <p className="text-muted-foreground">{gt`Changes apply to the entire linked thread on its next turn. Other threads keep their settings.`}</p>
      <Input
        aria-label={gt`Filter tools`}
        placeholder={gt`Filter tools`}
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      {rows.some(Boolean) ? rows : <p className="text-muted-foreground">{gt`No tools found`}</p>}
    </div>
  );
}
