import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  RunId,
  type BotPanelInput,
  type ModelSelection,
  type BotPanelResult,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogPanel } from "../ui/dialog";
import { BotToolList } from "./BotThreadSettings";
import { BotSidebar, sidebarBots } from "./BotSidebar";
import { BotPanel } from "./BotDialog";

const model = {
  selection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
  picker: (
    busy: boolean,
    current: ModelSelection | null,
    onPick: (pick: ModelSelection) => void,
  ) => (
    <button
      type="button"
      disabled={busy}
      onClick={() =>
        onPick({
          instanceId: ProviderInstanceId.make("codex"),
          model: current?.model === "test" ? "writer" : "reviewer",
        })
      }
    >
      {current?.model}
    </button>
  ),
};
it("starts one conversation without a project and reopens it from the bot name", async () => {
  const calls: BotPanelInput[] = [];
  const threadId = ThreadId.make("thread-1");
  const open = vi.fn();
  let data: BotPanelResult = { bots: [], cases: [] };
  const manage = async (input: BotPanelInput) => {
    calls.push(input);
    if (input.action === "create")
      data = {
        bots: [{ ...input.profile, paused: false }],
        cases: [
          {
            name: input.profile.name,
            episode: "test-1",
            count: 2,
            status: "sent",
            openedAt: 1700000000000,
          },
        ],
      };
    if (input.action === "startThread")
      data = { ...data, bots: data.bots.map((bot) => ({ ...bot, dedicated: true, threadId })) };
    if (input.action === "resolve") data = { ...data, cases: [] };
    if (input.action === "pause")
      data = { ...data, bots: data.bots.map((b) => ({ ...b, paused: input.paused })) };
    return data;
  };
  await using _screen = await render(
    <Dialog open>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Bots</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <BotPanel
            model={model}
            environmentId={EnvironmentId.make("local")}
            manage={manage}
            threads={[
              {
                id: threadId,
                title: "Reports",
                modelSelection: { ...model.selection, model: "writer" },
              },
            ]}
            onOpenThread={open}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>,
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.viewport(414, 896);
  await userEvent.click(button("New bot"));
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Review");
  await userEvent.fill(page.getByRole("combobox", { name: "Group" }), "Research");
  await userEvent.fill(page.getByRole("textbox", { name: "Memory" }), "Keep results short");
  await userEvent.fill(page.getByRole("textbox", { name: "Goal" }), "Summarize reports");
  await userEvent.fill(page.getByRole("textbox", { name: "Event source" }), "support");
  await expect.element(page.getByRole("combobox", { name: "Thread" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("combobox", { name: "Project" })).not.toBeInTheDocument();
  await userEvent.click(button("test"));
  await userEvent.click(button("Create bot"));
  await expect.element(page.getByText("test-1")).toBeVisible();
  await userEvent.click(button("Edit"));
  await userEvent.click(button("writer"));
  await userEvent.click(button("Save changes"));
  await expect.element(button("Pause")).toBeVisible();
  expect(calls.at(-1)).toEqual({
    action: "model",
    name: "Review",
    threadId,
    modelSelection: { ...model.selection, model: "reviewer" },
  });
  await userEvent.click(button("Pause"));
  await expect.element(button("Resume")).toBeVisible();
  await userEvent.fill(page.getByRole("textbox", { name: "Message" }), "Any news?");
  await userEvent.click(button("Send"));
  await expect
    .element(page.getByText("Message queued. Open the thread to see the reply."))
    .toBeVisible();
  expect(calls.at(-1)).toMatchObject({
    action: "send",
    name: "Review",
    message: "Any news?",
    threadId,
  });
  await userEvent.click(button("Resolve"));
  await expect.element(page.getByText("test-1")).not.toBeInTheDocument();
  await userEvent.click(button("Open chat"));
  expect(open).toHaveBeenCalledWith(threadId);
  await userEvent.click(button("Back"));
  await expect.element(button("Open Review")).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Research" })).toBeVisible();
  await userEvent.click(button("Review"));
  expect(open).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenLastCalledWith(threadId);
  expect(calls.filter((c) => c.action === "startThread")).toEqual([
    {
      action: "startThread",
      name: "Review",
      modelSelection: { ...model.selection, model: "writer" },
    },
  ]);
  expect(data.bots[0]).toMatchObject({ memory: "Keep results short", groupName: "Research" });
});

it("keeps an inbox-only profile editable without a thread or event source in Spanish", async () => {
  let data: BotPanelResult = { bots: [], cases: [] };
  const threadId = ThreadId.make("support");
  const manage = async (input: BotPanelInput) => {
    if (input.action === "create" || input.action === "configure")
      data = { bots: [{ ...input.profile, paused: false }], cases: [] };
    return data;
  };
  await using _screen = await render(
    <BotPanel
      model={{ selection: null, picker: () => <></> }}
      environmentId={EnvironmentId.make("local")}
      manage={manage}
      threads={[{ id: threadId, title: "Soporte" }]}
      onOpenThread={vi.fn()}
    />,
    { locale: "es" },
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await userEvent.click(button("Nuevo bot"));
  await userEvent.fill(page.getByRole("textbox", { name: "Nombre" }), "Consultas");
  await userEvent.fill(page.getByRole("textbox", { name: "Objetivo" }), "Preparar borradores");
  await userEvent.click(button("Crear bot"));
  await expect.element(button("Iniciar chat")).toBeDisabled();
  expect(data.bots[0]).toMatchObject({ threadId: null, source: null });
  await userEvent.click(button("Editar"));
  await userEvent.fill(page.getByRole("textbox", { name: "Objetivo" }), "Revisar");
  await userEvent.click(button("Guardar cambios"));
  await expect.element(button("Iniciar chat")).toBeDisabled();
  expect(data.bots[0]).toMatchObject({ threadId: null, name: "Consultas", goal: "Revisar" });
});

it("switches servers and skills independently and can revert a thread override", async () => {
  const change = vi.fn();
  await using screen = await render(
    <BotToolList
      busy={false}
      onChange={change}
      overrides={{ skills: { summary: false } }}
      catalog={{
        mcpServers: [
          {
            name: "reports",
            summary: "",
            enabled: true,
            settingsEnabled: true,
            definedBy: "settings",
          },
        ],
        skills: [{ name: "summary", providers: [], enabled: false, settingsEnabled: true }],
      }}
    />,
  );
  await userEvent.click(screen.getByRole("switch", { name: "reports" }));
  expect(change).toHaveBeenCalledWith({ section: "mcpServers", name: "reports", enabled: false });
  await userEvent.click(screen.getByRole("button", { name: "Use default" }));
  expect(change).toHaveBeenLastCalledWith({ section: "skills", name: "summary", enabled: null });
});

it("keeps one bot chat per environment and shows live case counts under its group", async () => {
  const onOpen = vi.fn();
  const first = EnvironmentId.make("local"),
    second = EnvironmentId.make("remote");
  const bot = {
    name: "Support",
    threadId: ThreadId.make("one"),
    groupName: "Operations",
    dedicated: true,
    openCases: 2,
    paused: false,
  };
  await using screen = await render(
    <div className="w-64 p-2">
      <BotSidebar
        chats={[]}
        directories={[
          {
            environmentId: first,
            bots: [
              bot,
              {
                ...bot,
                name: "General",
                threadId: ThreadId.make("two"),
                groupName: null,
                openCases: 0,
              },
            ],
          },
          { environmentId: second, bots: [{ ...bot, openCases: 0 }] },
        ]}
        labels={
          new Map([
            [first, "Laptop"],
            [second, "Office"],
          ])
        }
        active={{ environmentId: second, threadId: bot.threadId }}
        onOpen={onOpen}
      />
    </div>,
  );
  const support = screen.getByRole("button", { name: "Support", exact: true });
  await expect.element(screen.getByRole("button", { name: "Open cases: 2" })).toBeVisible();
  await expect.element(support.nth(1)).toHaveAttribute("aria-current", "page");
  await userEvent.click(support.nth(1));
  expect(onOpen).toHaveBeenCalledWith({ environmentId: second, threadId: bot.threadId });
  await userEvent.click(screen.getByText("Operations").first());
  await expect.element(screen.getByText("2", { exact: true })).not.toBeVisible();
  await expect.element(screen.getByRole("button", { name: "General" })).toBeVisible();
});

it("orders pinned bots, then messages and replies by environment, regardless of selection or cases", async () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const id = ThreadId.make("shared");
  const other = ThreadId.make("other");
  const base = { threadId: id, dedicated: true, paused: false, groupName: null, openCases: 0 };
  const directories = [
    {
      environmentId: local,
      bots: [
        { ...base, name: "Older", openCases: 4 },
        { ...base, name: "Reply", threadId: other },
        { ...base, name: "Inbox", threadId: null, dedicated: false, pinnedAt: 10 },
        { ...base, name: "Pinned", threadId: ThreadId.make("fixed"), pinnedAt: 20 },
      ],
    },
    { environmentId: remote, bots: [{ ...base, name: "Recent" }] },
  ];
  const chats = [
    { environmentId: local, id, latestUserMessageAt: "2026-01-01T00:00:00Z", latestRun: null },
    { environmentId: remote, id, latestUserMessageAt: "2026-01-02T00:00:00Z", latestRun: null },
    {
      environmentId: local,
      id: other,
      latestUserMessageAt: null,
      latestRun: {
        runId: RunId.make("reply"),
        status: "completed" as const,
        requestedAt: "2026-01-01T00:00:00Z",
        startedAt: null,
        completedAt: "2026-01-03T00:00:00Z",
        assistantMessageId: null,
      },
    },
  ];
  expect(sidebarBots(directories, "", chats).map(({ bot }) => bot.name)).toEqual([
    "Pinned",
    "Inbox",
    "Reply",
    "Recent",
    "Older",
  ]);
  await using screen = await render(
    <BotSidebar
      directories={directories}
      chats={chats}
      labels={new Map()}
      active={{ environmentId: local, threadId: id }}
      onShowAll={vi.fn()}
      onOpen={vi.fn()}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Older", exact: true }))
    .not.toBeInTheDocument();
});
