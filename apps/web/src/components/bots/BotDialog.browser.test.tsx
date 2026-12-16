import { BotTopicChat } from "./BotTopicChat";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  RunId,
  type BotPanelInput,
  type BotTopicOrder,
  type BotTopicReceipt,
  MessageId,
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
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { resetConfirmDialogForTests } from "~/confirmDialog";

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
    if (input.action === "create" && input.startChat)
      data = {
        ...data,
        bots: data.bots.map((bot) => ({ ...bot, dedicated: true, threadId, startPending: true })),
      };
    if (input.action === "retryStart")
      data = { ...data, bots: data.bots.map((bot) => ({ ...bot, startPending: false })) };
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
  await userEvent.click(button("Retry first review"));
  expect(calls.at(-1)).toEqual({ action: "retryStart", name: "Review", threadId });
  await expect.element(button("Retry first review")).not.toBeInTheDocument();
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
  expect(calls.filter((c) => c.action === "create")).toEqual([
    expect.objectContaining({
      startChat: true,
      language: "en",
      profile: expect.objectContaining({
        name: "Review",
        pendingModel: { ...model.selection, model: "writer" },
      }),
    }),
  ]);
  expect(calls.some((c) => c.action === "startThread")).toBe(false);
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

it("tracks native Done markers across groups, visits, late results and rehydration", async () => {
  const environmentId = EnvironmentId.make("local");
  const remote = EnvironmentId.make("other");
  const id = ThreadId.make("shared");
  const other = ThreadId.make("other");
  const bot = {
    name: "Compras",
    threadId: id,
    groupName: "Equipo",
    dedicated: true,
    paused: false,
    openCases: 0,
  };
  const directories = [
    { environmentId, bots: [bot, { ...bot, name: "Agenda", groupName: null, threadId: other }] },
    { environmentId: remote, bots: [{ ...bot, name: "Remoto", groupName: null }] },
  ];
  const before = "2026-01-01T10:00:00Z";
  const reply = "2026-01-01T10:01:00Z";
  const result = "2026-01-01T10:02:00Z";
  const latestRun = {
    runId: RunId.make("reply"),
    status: "completed" as const,
    requestedAt: before,
    startedAt: before,
    completedAt: reply,
    assistantMessageId: null,
  };
  const onOpen = vi.fn();
  const view = (lastVisitedAt: string, late: boolean, preview = false, topicUnread = false) => {
    const base = { environmentId, id, latestUserMessageAt: before, latestRun, lastVisitedAt };
    return (
      <div className="w-64 p-2">
        <BotSidebar
          directories={directories.map((dir) =>
            dir.environmentId === environmentId
              ? {
                  ...dir,
                  bots: dir.bots.map((item) =>
                    item.threadId === id ? { ...item, topicUnread } : item,
                  ),
                }
              : dir,
          )}
          chats={[
            base,
            {
              ...base,
              id: other,
              source: { latestRunQuiet: true },
              ...(late && { latestBotResultAt: result }),
            },
            { ...base, environmentId: remote, latestRun: { ...latestRun, status: "cancelled" } },
          ]}
          labels={new Map()}
          active={{ environmentId, threadId: id }}
          onOpen={onOpen}
          onShowAll={preview ? vi.fn() : undefined}
        />
      </div>
    );
  };
  await using screen = await render(view(before, false));
  const row = (name: string) => screen.getByRole("button", { name, exact: true });
  await expect.element(row("Compras")).toHaveAttribute("aria-description", "Done");
  await expect.element(row("Agenda")).not.toHaveAttribute("aria-description");
  await expect.element(row("Remoto")).not.toHaveAttribute("aria-description");
  const visibleMarker = screen.container.querySelector(
    'button[aria-label="Compras"] .text-success-foreground svg',
  )!;
  await expect.element(page.elementLocator(visibleMarker)).toBeVisible();
  const heading = screen.container.querySelector("summary")!;
  const marker = page.elementLocator(heading.querySelector("svg")!);
  await expect.element(marker).not.toBeVisible();
  await userEvent.click(page.elementLocator(heading));
  await expect.element(marker).toBeVisible();
  await userEvent.click(page.elementLocator(heading));
  await userEvent.click(row("Compras"));
  expect(onOpen).toHaveBeenCalledWith({ environmentId, threadId: id });
  await screen.rerender(view(reply, false));
  await expect.element(row("Compras")).not.toHaveAttribute("aria-description");
  await screen.rerender(view(reply, false, false, true));
  await expect.element(row("Compras")).toHaveAttribute("aria-description", "Done");
  await expect.element(row("Remoto")).not.toHaveAttribute("aria-description");
  await screen.rerender(view(reply, true, true));
  await expect.element(row("Agenda")).toHaveAttribute("aria-description", "Done");
  await expect.element(row("Compras")).not.toHaveAttribute("aria-description");
  await screen.rerender(<div />);
  await screen.rerender(view(reply, true));
  await expect.element(row("Agenda")).toHaveAttribute("aria-description", "Done");
  await screen.rerender(view(result, true));
  await expect.element(row("Agenda")).not.toHaveAttribute("aria-description");
  await screen.rerender(<div />);
  await screen.rerender(view(result, true));
  await expect.element(row("Agenda")).not.toHaveAttribute("aria-description");
});

it("edits polling only by opt-in and removes the watch from the linked bot", async () => {
  const threadId = ThreadId.make("finance");
  const calls: BotPanelInput[] = [];
  const watch = {
    name: "Finance",
    server: "Inbox",
    instruction: "Bank alerts",
    polling: false,
    paused: false,
    resource: null,
    version: "2026-07-28",
    feed: "Bank",
    status: "read-only",
    updatedAt: 1,
    choices: [
      { key: "abc", label: "Gmail · test@example.invalid" },
      { key: "def", label: "Gmail · other@example.invalid" },
    ],
  };
  let data: BotPanelResult = {
    bots: [
      {
        name: "Finance",
        goal: "Review",
        threadId,
        source: null,
        threshold: 1,
        windowMinutes: 1,
        paused: false,
      },
    ],
    cases: [],
    watches: [watch],
  };
  await using _screen = await render(
    <Dialog open>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Bots</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <BotPanel
            initial={{ kind: "detail", name: "Finance" }}
            model={model}
            environmentId={EnvironmentId.make("local")}
            threads={[]}
            onOpenThread={() => {}}
            manage={async (input) => {
              calls.push(input);
              if (input.action === "watch")
                data = {
                  ...data,
                  watches:
                    input.operation === "remove"
                      ? []
                      : [
                          {
                            ...watch,
                            resource: input.resource ?? null,
                            autoRoute: !!input.autoRoute,
                            semanticRouting: !!input.semanticRouting,
                            polling: !!input.polling,
                            ...(input.pollIntervalSeconds
                              ? { pollIntervalSeconds: input.pollIntervalSeconds }
                              : {}),
                          },
                        ],
                };
              return data;
            }}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>,
  );
  await page.viewport(390, 844);

  await expect.element(page.getByText("Bank alerts")).toBeVisible();
  const edit = page.getByRole("button", { name: "Edit", exact: true }).last();
  await userEvent.click(edit);
  await userEvent.click(page.getByRole("combobox", { name: "Choose a resource" }));
  await userEvent.click(page.getByRole("option", { name: "Gmail · test@example.invalid" }));
  const toggle = page.getByRole("switch", {
    name: "Allow polling if live updates are unavailable",
  });
  await expect.element(toggle).toHaveAttribute("aria-checked", "false");
  const interval = page.getByRole("combobox", { name: "Interval" });
  await expect.element(interval).not.toBeInTheDocument();
  const ai = page.getByRole("switch", { name: "AI routing" });
  await expect.element(ai).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("switch", { name: "Automatic routing" }));
  await expect.element(ai).toHaveAttribute("aria-checked", "false");
  await userEvent.click(ai);
  await userEvent.click(toggle);
  await expect.element(interval).toHaveTextContent("Every 5 min");
  await userEvent.click(interval);
  await userEvent.click(page.getByRole("option", { name: "Every 5 sec", exact: true }));
  await userEvent.click(page.getByRole("button", { name: "Save changes" }));
  expect(calls.at(-1)).toMatchObject({
    action: "watch",
    name: "Finance",
    threadId,
    operation: "save",
    polling: true,
    pollIntervalSeconds: 5,
    autoRoute: true,
    semanticRouting: true,
    resource: "abc",
    server: "Inbox",
  });
  await expect.element(page.getByText("AI routing", { exact: true })).toBeVisible();
  await userEvent.click(edit);
  await expect.element(interval).toHaveTextContent("Every 5 sec");
  await expect.element(ai).toHaveAttribute("aria-checked", "true");
  await userEvent.click(page.getByRole("combobox", { name: "Choose a resource" }));
  await userEvent.click(page.getByRole("option", { name: "Gmail · other@example.invalid" }));
  await expect.element(ai).toHaveAttribute("aria-checked", "false");
  await userEvent.click(page.getByRole("button", { name: "Remove", exact: true }));
  await expect.element(page.getByText("Bank alerts")).not.toBeInTheDocument();
  expect(calls.at(-1)).toMatchObject({
    action: "watch",
    threadId,
    operation: "remove",
    server: "Inbox",
  });
});

it("routes corrections, independent messages and controls to their visible request", async () => {
  const first = MessageId.make("first");
  const second = MessageId.make("second");
  const base: BotTopicReceipt = {
    topicId: first,
    messageId: first,
    message: "January",
    relation: "new",
    replyTo: null,
    status: "running",
    attempt: 1,
    progress: "Checking",
    answer: null,
  };
  const calls: BotTopicOrder[] = [];
  await page.viewport(414, 896);
  await using _screen = await render(
    <BotTopicChat
      name="Support"
      version="fixture"
      request={async (order) => {
        if (order.kind !== "status") calls.push(order);
        return [
          base,
          {
            ...base,
            topicId: second,
            messageId: second,
            message: "Question",
            status: "failed",
            progress: null,
          },
        ];
      }}
    />,
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const input = page.getByRole("textbox", { name: "Message" });
  await expect.element(page.getByText("Working · Checking")).toBeVisible();
  await userEvent.click(button("Correct").first());
  await userEvent.fill(input, "February");
  await userEvent.click(button("Send"));
  expect(calls.at(-1)).toMatchObject({
    kind: "submit",
    relation: "correction",
    replyTo: first,
    message: "February",
  });
  await userEvent.click(button("New topic"));
  await userEvent.fill(input, "Anything else?");
  await userEvent.click(button("Send"));
  expect(calls.at(-1)).toMatchObject({ kind: "submit", relation: "new" });
  expect(calls.at(-1)).not.toHaveProperty("replyTo");
  await userEvent.click(button("Cancel topic").first());
  expect(calls.at(-1)).toMatchObject({ kind: "cancel", messageId: first, attempt: 1 });
  await userEvent.click(button("Retry"));
  expect(calls.at(-1)).toMatchObject({ kind: "retry", messageId: second, attempt: 1 });
});

it.each([390, 1250])(
  "quotes both authors, removes a citation and jumps through recovered history at %ipx",
  async (width) => {
    await page.viewport(width, 844);
    const id = MessageId.make("parcel");
    const replyId = MessageId.make("bot-answer:parcel");
    const otherId = MessageId.make("meeting");
    const first: BotTopicReceipt = {
      topicId: id,
      messageId: id,
      message: "Estado del paquete",
      status: "done",
      relation: "new",
      attempt: 1,
      progress: null,
      replyTo: null,
      answerId: replyId,
      answer: "Paquete en camino " + "x".repeat(200),
      answerQuote: { author: "user", text: "Estado del paquete", messageId: id },
    };
    const other: BotTopicReceipt = {
      topicId: otherId,
      messageId: otherId,
      message: "Reunión del viernes",
      status: "done",
      relation: "new",
      attempt: 1,
      progress: null,
      replyTo: null,
      answer: "A las diez",
      answerId: MessageId.make("bot-answer:meeting"),
    };
    let recent: readonly BotTopicReceipt[] = [first, other];
    const calls: BotTopicOrder[] = [];
    const request = async (order: BotTopicOrder) => {
      calls.push(order);
      if (order.kind === "status" && order.anchor === replyId) return [first];
      return recent;
    };
    const mount = (version: string) => (
      <div className="flex h-dvh w-full flex-col">
        <BotTopicChat name="Support" version={version} request={request} />
      </div>
    );
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const input = page.getByRole("textbox", { name: "Message" });
    const submit = async (text: string) => {
      await userEvent.fill(input, text);
      await userEvent.click(button("Send"));
      await expect.element(input).toHaveValue("");
      return calls.filter((x) => x.kind === "submit").at(-1)!;
    };
    {
      await using _screen = await render(mount("initial"));
      await userEvent.click(button("Reply").first());
      await expect.element(page.getByText("Reply · You")).toBeVisible();
      await userEvent.fill(input, "Unrelated draft");
      await userEvent.click(button("Clear selection"));
      await expect.element(input).toHaveValue("Unrelated draft");
      expect(await submit("Mensaje normal")).not.toHaveProperty("replyTo");
      await userEvent.click(button("Reply").first());
      expect(await submit("Es el azul")).toMatchObject({ replyTo: id, relation: "followup" });
      await userEvent.click(button("Reply").nth(1));
      await expect.element(page.getByText("Reply · Support")).toBeVisible();
      const preview = document.querySelector("form span[dir=auto]:last-child")?.textContent;
      expect(preview).toHaveLength(140);
      expect(preview).toMatch(/^Paquete en camino x+…$/u);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      const followup = await submit("¿y cuándo llega?");
      expect(followup).toMatchObject({ replyTo: replyId, relation: "followup" });
      expect(followup).not.toHaveProperty("quote");
      recent = [
        other,
        {
          messageId: followup.messageId,
          topicId: id,
          message: followup.message,
          replyTo: replyId,
          relation: "followup",
          quote: { messageId: replyId, author: "assistant", text: preview! },
          status: "running",
          progress: null,
          answer: null,
          attempt: 1,
        },
      ];
    }
    {
      await using screen = await render(mount("restored"));
      await userEvent.click(page.getByRole("button", { name: /Support Paquete en camino/ }));
      await expect.element(button("You Estado del paquete")).toBeVisible();
      expect(calls).toContainEqual({ kind: "status", anchor: replyId });
      await expect
        .poll(() => document.activeElement?.getAttribute("data-topic-message"))
        .toBe(replyId);
      await userEvent.click(button("You Estado del paquete"));
      expect(document.activeElement?.getAttribute("data-topic-message")).toBe(id);
      await userEvent.click(button("Latest messages"));
      await expect.element(page.getByText("¿y cuándo llega?")).toBeVisible();
      await userEvent.click(button("Reply").nth(1));
      await userEvent.fill(input, "Pendiente");
      recent = [];
      await screen.rerender(mount("revoked"));
      await expect.element(page.getByText("Message unavailable")).toBeVisible();
      await expect.element(button("Send")).toBeDisabled();
      expect(document.body.textContent).not.toContain("A las diez");
      await userEvent.click(button("Clear selection"));
      await expect.element(button("Send")).toBeEnabled();
    }
  },
);

it("keeps the quoted message and dispatch IDs when an acknowledgement is lost in Spanish", async () => {
  await page.viewport(390, 844);
  const id = MessageId.make("tracking");
  const answerId = MessageId.make("bot-answer:tracking");
  const sent: BotTopicOrder[] = [];
  const rows: BotTopicReceipt[] = [
    {
      messageId: id,
      topicId: id,
      relation: "new",
      message: "Mi envío",
      replyTo: null,
      status: "done",
      attempt: 1,
      answerId,
      answer: "Salió ayer",
      progress: null,
    },
  ];
  await using _screen = await render(
    <BotTopicChat
      name="Soporte"
      version="es"
      request={async (order) => {
        if (order.kind === "submit") {
          sent.push(order);
          if (sent.length === 1) return "Sin conexión";
        }
        return rows;
      }}
    />,
    { locale: "es" },
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await userEvent.click(button("Responder").first());
  await expect.element(page.getByText("Responder · Tú")).toBeVisible();
  await userEvent.click(button("Responder").nth(1));
  await expect.element(page.getByText("Responder · Soporte")).toBeVisible();
  const input = page.getByRole("textbox", { name: "Mensaje", exact: true });
  await userEvent.fill(input, "¿y cuándo llega?");
  await userEvent.click(button("Enviar"));
  await expect.element(page.getByRole("alert")).toHaveTextContent("Sin conexión");
  await expect.element(input).toHaveValue("¿y cuándo llega?");
  await userEvent.click(button("Enviar"));
  await expect.element(input).toHaveValue("");
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[1]).toMatchObject({ kind: "submit", replyTo: answerId, relation: "followup" });
});

it("reviews, edits, pauses, resumes and closes a follow-up and replies to the proactive notice", async () => {
  await page.viewport(390, 844);
  const messageId = MessageId.make("transfers");
  const alert = MessageId.make("bot-notice:a");
  const message = "Espero dos transferencias de 250 USD";
  const base: BotTopicReceipt = {
    messageId,
    topicId: messageId,
    relation: "new",
    message,
    replyTo: null,
    answer: "Entendido",
    status: "done",
    attempt: 1,
    progress: null,
  };
  let tracking: NonNullable<BotTopicReceipt["tracking"]> = {
    kind: "transfer",
    state: "open",
    revision: 1,
    expected: 2,
    confirmed: 0,
    dueAt: null,
    amount: "250 USD",
  };
  const notice: BotTopicReceipt = {
    ...base,
    notice: true,
    messageId: alert,
    relation: "followup",
    replyTo: messageId,
    answer: null,
    quote: { messageId, author: "user", text: message },
    message: "Gmail · Pueden ser dos operaciones o un aviso duplicado.",
  };
  const calls: BotTopicOrder[] = [];
  await using _screen = await render(
    <BotTopicChat
      name="Finanzas"
      version="test"
      request={async (order) => {
        calls.push(order);
        if (order.kind === "tracking") {
          tracking = {
            ...tracking,
            revision: tracking.revision + 1,
            expected: order.expected ?? tracking.expected,
            state:
              order.operation === "close"
                ? "closed"
                : order.operation === "pause"
                  ? "paused"
                  : "open",
          };
        }
        const row = { ...base, tracking };
        return order.kind === "status" && order.tracked
          ? tracking.state === "closed"
            ? []
            : [row]
          : [row, notice];
      }}
    />,
    { locale: "es" },
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await userEvent.click(button("Tú " + message));
  expect(document.activeElement?.getAttribute("data-topic-message")).toBe(messageId);
  await userEvent.click(button("Responder").last());
  await expect.element(page.getByText("Responder · Finanzas")).toBeVisible();
  await userEvent.fill(page.getByRole("textbox", { name: "Mensaje" }), "¿Y ahora?");
  await userEvent.click(button("Enviar"));
  expect(calls).toContainEqual(expect.objectContaining({ kind: "submit", replyTo: alert }));
  await userEvent.click(button("Seguimientos"));
  await expect.element(button("Tú " + message)).not.toBeInTheDocument();
  await userEvent.click(button("Editar"));
  await userEvent.fill(page.getByRole("spinbutton", { name: "Transferencias esperadas" }), "3");
  await userEvent.click(button("Guardar"));
  await expect.element(page.getByText(/Confirmados 0\/3/)).toBeVisible();
  await userEvent.click(button("Pausar"));
  await userEvent.click(button("Reanudar"));
  await userEvent.click(button("Cerrar seguimiento"));
  await expect.element(page.getByText("No hay seguimientos abiertos")).toBeVisible();
  expect(
    calls.filter((x) => x.kind === "tracking").map((x) => [x.messageId, x.operation, x.revision]),
  ).toEqual([
    [messageId, "correct", 1],
    [messageId, "pause", 2],
    [messageId, "resume", 3],
    [messageId, "close", 4],
  ]);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
});

it("opts into topics on a dedicated chat and edits a scoped evaluation fact from the bot panel", async () => {
  const threadId = ThreadId.make("dedicated");
  const instanceId = ProviderInstanceId.make("synthetic");
  const calls: BotPanelInput[] = [];
  const data: BotPanelResult = {
    bots: [
      {
        name: "Agenda",
        goal: "Review",
        threadId,
        dedicated: true,
        source: null,
        threshold: 1,
        windowMinutes: 1,
        paused: false,
      },
    ],
    cases: [],
    topicModels: [{ instanceId, label: "Test" }],
    memoryEvaluation: true,
  };
  await using screen = await render(
    <BotPanel
      initial={{ kind: "detail", name: "Agenda" }}
      model={model}
      environmentId={EnvironmentId.make("local")}
      threads={[]}
      onOpenThread={vi.fn()}
      manage={async (input) => {
        calls.push(input);
        if (input.action === "memory")
          return {
            ...data,
            memoryResult: {
              entries: [
                {
                  id: "entry",
                  scope: "private",
                  key: "Día",
                  value: input.order.value!,
                  source: "owner:1",
                  revision: (input.order.expectedRevision ?? 0) + 1,
                  recordedAt: 1000,
                  validFrom: 1000,
                  validUntil: null,
                },
              ],
            },
          };
        return data;
      }}
    />,
  );
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await userEvent.click(screen.getByText("Simultaneous topics"));
  await screen.getByLabelText("Model ID").fill("modelo-1");
  await userEvent.click(button("Enable topics"));
  expect(calls.at(-1)).toEqual({
    action: "topicModel",
    name: "Agenda",
    threadId,
    selection: { instanceId, model: "modelo-1" },
  });
  await userEvent.click(screen.getByText("What this bot remembers"));
  await screen.getByLabelText("Fact or search terms").fill("Día");
  await screen.getByLabelText("Value", { exact: true }).fill("Viernes");
  await userEvent.click(button("Save"));
  expect(calls.at(-1)).toMatchObject({
    action: "memory",
    name: "Agenda",
    threadId,
    order: { kind: "save", key: "Día", scope: "private", value: "Viernes" },
  });
  await userEvent.click(button("Edit").last());
  await screen.getByLabelText("Value", { exact: true }).fill("Lunes");
  await userEvent.click(button("Correct"));
  expect(calls.at(-1)).toMatchObject({
    action: "memory",
    order: { kind: "correct", expectedRevision: 1, value: "Lunes" },
  });
  await expect.element(screen.getByText(/private · v2/)).toBeVisible();
  await screen.getByLabelText("Memory scope").fill("team:fake");
  await expect.element(screen.getByText(/private · v2/)).not.toBeInTheDocument();
});

it("turns basic memory on and off per bot without losing facts unless erasing is confirmed", async () => {
  resetConfirmDialogForTests();
  using _confirm = { [Symbol.dispose]: resetConfirmDialogForTests };
  const calls: BotPanelInput[] = [];
  const bot = (name: string, basicMemory: "on" | "paused" | "off", facts: number) => ({
    name,
    goal: "Fictional test bot",
    groupName: null,
    memory: null,
    source: null,
    threshold: 1,
    windowMinutes: 10,
    paused: false,
    dedicated: true,
    threadId: ThreadId.make("thread-" + name),
    basicMemory,
    basicMemoryFacts: facts,
  });
  let data: BotPanelResult = { bots: [bot("Alfa", "on", 2), bot("Beta", "paused", 1)], cases: [] };
  const manage = async (input: BotPanelInput) => {
    calls.push(input);
    if (input.action === "basicMemory")
      data = {
        ...data,
        bots: data.bots.map((b) =>
          b.name !== input.name
            ? b
            : input.state === "erase"
              ? { ...b, basicMemory: "off" as const, basicMemoryFacts: 0 }
              : { ...b, basicMemory: input.state },
        ),
      };
    return data;
  };
  await using _screen = await render(
    <>
      <ConfirmDialogHost />
      <BotPanel
        model={model}
        environmentId={EnvironmentId.make("local")}
        manage={manage}
        threads={[]}
        onOpenThread={vi.fn()}
      />
    </>,
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const toggle = page.getByRole("switch", { name: "Basic memory" });
  const status = page.getByTestId("bot-basic-memory-status");
  // gt interpolation can use non-breaking spaces; compare normalized text.
  const statusText = () => status.element().textContent?.replace(/\s+/gu, " ").trim() ?? "";
  await userEvent.click(button("Open Alfa"));
  await expect.poll(statusText).toMatch("On · Saved facts: 2");
  await expect.element(toggle).toBeChecked();

  // Off pauses and keeps the facts.
  await userEvent.click(toggle);
  expect(calls.at(-1)).toEqual({
    action: "basicMemory",
    name: "Alfa",
    threadId: "thread-Alfa",
    state: "paused",
  });
  await expect.poll(statusText).toMatch(/Paused · Saved facts kept: 2\. The bot cannot read them/);
  await expect.element(toggle).not.toBeChecked();

  // Cancelling the erase changes nothing.
  const before = calls.length;
  await userEvent.click(button("Erase memories…"));
  await expect
    .element(page.getByText("Erase all 2 saved facts of Alfa?", { exact: false }))
    .toBeVisible();
  await userEvent.click(button("Cancel"));
  await expect.poll(statusText).toMatch(/Paused · Saved facts kept: 2\. The bot cannot read them/);
  expect(calls.length).toBe(before);

  // Only a confirmed erase deletes, and only this bot's facts.
  await userEvent.click(button("Erase memories…"));
  await userEvent.click(button("Confirm"));
  await expect.poll(statusText).toMatch("Off");
  expect(calls.at(-1)).toEqual({
    action: "basicMemory",
    name: "Alfa",
    threadId: "thread-Alfa",
    state: "erase",
  });
  await expect.element(button("Erase memories…")).not.toBeInTheDocument();
  expect(data.bots.find((b) => b.name === "Beta")).toMatchObject({
    basicMemory: "paused",
    basicMemoryFacts: 1,
  });
  expect(
    calls.filter((c) => c.action === "basicMemory").every((c) => "name" in c && c.name === "Alfa"),
  ).toBe(true);
});
