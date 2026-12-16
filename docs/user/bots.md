# Bots on this host

This fork adds `t3 bot` to the CLI. You can start with a name and goal. Linking a conversation and watching an event source are independent choices. Profiles and cases stay on this host under the selected T3 home. Commands print JSON.

## Use bots in T3 Code

In the web or desktop app, use **Bots** in the sidebar or find **Open bots** in the command palette. The sidebar filter counts bots and threads separately. **All** shows up to three bots above the normal thread list. Use the pin beside a bot to keep it at the top across clients on the same server. The most recently pinned bot comes first. Other chats follow in order of their last message or reply. Opening a chat keeps its place. **Bots** uses the entire thread list for the directory. Groups follow their most recent conversation. Pinned bots appear once above the groups and return to their group when unpinned. Its header switches to bot search, settings and creation. Search matches names and groups. **Threads** hides bots and their dedicated chats. Changing filters keeps the current chat open. Switching views clears the search. The plus button in the bot section or directory header creates a bot. The settings button opens the directory. Select the environment that owns the bot. You need permission to operate threads. The panel and CLI share profiles and cases when they use the same server home.

The green **Done** check marks an unread reply or a new background result. A collapsed group shows the check if any of its bots has an unread result. View the conversation in a focused window to clear it. Quiet checks and repeated results leave the read state unchanged.

1. Choose **New bot** and enter a name and goal. Names are unique on this environment. **Group** is optional. **Memory** holds up to 8,000 characters of notes you edit yourself.
2. Keep the suggested model or choose a provider, model and available options, including reasoning effort when supported. **Create bot** starts one chat in **Auto** mode in its own folder under the environment’s internal Bots project. T3 creates that project on demand. Your ordinary projects, including any named Bots, stay separate. Creating the chat queues one visible request for an initial review. This can use model tokens. **Inbox only** lets you collect cases without starting a chat. It is the fallback if no model is available.
3. Click a bot’s name to open its conversation. Use the settings icon beside it to edit the profile, send a quick message, manage tools, pause events or resolve cases. For an inbox-only bot, choose a model and **Start chat** there. You can also retry there if setup failed. Removing the profile keeps the conversation.
4. To receive MCP events, ask the bot to watch for a change or open **MCP events** in the bot details. The optional event source key, threshold and time window are for the separate CLI adapter. The sidebar watches the local database for case counts without calling the model. Click a count to open that bot’s cases. Refresh the panel to reload details if it was already open.

### First review

Codex and Claude receive the goal separately from the visible request. Saved notes stay out of this turn. The bot can review local information and propose priorities or drafts. T3 withholds its MCP credentials and disables connected tools for this turn. A later request uses the chat’s normal permissions. Restricted environments and unsupported providers leave the review pending.

If a profile was saved without its chat, choose **Start chat**. If the chat already exists and delivery is pending, check access and the selected model, then choose **Retry first review**. If the request is already visible and the model failed, retry that turn in the chat. A message already in the chat takes priority. Editing, reopening, and starting an inbox-only profile do not trigger the review.

### Watch for events

For a shared inbox, choose the account once in the coordinator’s **MCP events** and turn on **Automatic routing**. One bot handles each new event. Existing rules for that account take priority. Otherwise T3 compares the sender, recipient and subject with each bot’s name, group and the start of its goal. Unclear matches go to the coordinator. Choose a specific name and describe the job in the first paragraph. New dedicated chats with access to that connection participate automatically. Paused bots and bots with their own rule on that server do not inherit the shared rule.

Choose **AI routing** under **Automatic routing** to let the configured text generation model choose by meaning. For example, a message about a flight gate change can reach a travel assistant even if the subject never says “travel”. Give each bot a clear role. You can add a bot later without editing the watch.

An individual rule takes priority. Otherwise, a Gmail reply stays with its eligible specialist while the associated case remains open. T3 groups unassigned messages from the same Gmail thread before classification. If the model cannot decide, is unavailable or returns an invalid choice, the coordinator receives the event. The coordinator can still use its own model to review it.

AI routing sends short, filtered event excerpts and eligible bots’ names, groups and role descriptions to the text generation model. These can contain private information. The classifier has no tools. It receives no bot memories, chat logs or attachments. Classification uses model capacity when new events need a decision. Switch off **AI routing** and save to use local word matching again. Choosing a different resource in the editor resets this option.

To stop shared routing, pause or remove the coordinator’s source. Independent watches still run. Disable the MCP server for an individual bot to exclude it. The coordinator’s instructions apply to unmatched events. A specialist uses its own goal. Classification runs locally, but delivery can start a model turn even for an ordinary newsletter.

Enable a compatible MCP server in the bot's **Tools**. Ask the bot, for example, “Watch Gmail for bank purchase alerts. Check Finanzar in read-only mode and tell me if a purchase is missing. Never record a transaction.” You can also open the bot's settings, choose **MCP events → Add**, select an enabled server and describe what to look for. **Refresh** shows the last check. **Edit** changes the instruction or selects a resource when T3 needs help choosing one. Each chat can watch several servers with one instruction per server.

For Executor, save the instruction, refresh, then edit the watch to choose the Gmail account and explicitly allow polling. Checking starts from that point. Each bot can choose one account per server.

A saved instruction starts discovery. Only **Listening** means the server accepted live updates. **Read only** means T3 cannot receive updates. If you explicitly allow polling, choose **Interval**. New sources default to five minutes. Existing one-minute checks keep their timing. When several bots share the same account and resource, T3 checks once at the shortest active interval and, without automatic routing, sends each Gmail change to every matching bot. Other feeds select one matching bot. **Shared polling** shows the actual interval if it differs from your choice. Pausing the fastest bot lets the remaining bots use their own timing. Live subscriptions ignore this setting. Only matching events start a model turn. **Pause**, **Resume** and **Remove** control individual sources. Pausing the entire bot stops all sources. Unlinking its thread removes its watches. After changing accounts, remove and add the source again. The server must be running for checks and delivery.

Run `t3 bot watch Finance` to list the saved sources and available account keys. For example, `t3 bot watch Finance --operation save --server executor --instruction "Watch bank alerts"` starts discovery. Repeat the command with `--resource <key> --poll-seconds 300` to explicitly allow five-minute checks on that account. Add `--auto-route` on save to make that bot the coordinator for the resource. Include `--semantic-routing` as well for AI routing. Repeat both flags when you edit an AI watch. Use `--operation pause`, `resume` or `remove` with the server name to control a source.

The first read sets a baseline. Bots sharing a source and account share one subscription. In local mode T3 matches words and common Spanish and English synonyms locally. A channel name such as Gmail does not match an unrelated subject when other keywords are present. For feeds with a single recipient, the goal breaks ties, then directory order. It skips unmatched events. Keep instructions specific. This matching does not interpret arbitrary conditions or confirm a missing transaction. The bot does that check using its authorized tools after receiving a reference. Use read-only credentials when writes must be impossible. The instruction alone does not restrict tool permissions.

T3 accepts compatible Streamable HTTP servers in its own settings. A server with search tools alone needs an [event adapter](../operations/bot-events.md). A resource snapshot can recover only events it still contains. Cursor-based adapters can recover changes since the last successful check. A failed queue delivery remains in **Open cases** for review and explicit retry.

### One conversation per bot

Chat messages, requests from other threads and activations use the same conversation. A dedicated bot sends its goal and notes when needed. T3 skips repeating an unchanged profile when it can verify delivery to the current provider session. It resends the profile after an edit, a detected compaction, a session change or a server restart. Provider context limits still apply.

Open a dedicated chat by selecting the bot in the sidebar. Its header opens the bot profile. Use the calendar to pause or resume routines for this conversation. Ask the bot to schedule work in this chat. To edit a routine or run it immediately, open **Scheduled tasks** in Settings. Open the bot profile to review open cases or edit the event rule. Pause the schedule itself to stop future runs. A paused bot cannot accept a new background routine or receive a pending result.

Existing bots keep their permission mode, chat IDs, history and workspace locations. Dedicated bot chats hide the model and permission controls. Open the bot's name and choose **Edit** to change its model, or use `/model`. Saving keeps the same conversation. A manual link shares the model with the linked thread. An inbox-only bot keeps its choice until it starts a chat. Auto respects provider and environment restrictions and can still prompt for approval. Older dedicated chats still receive their profiles. For a manually linked CLI thread, only requests routed through the bot include its goal and notes. Unlinking stops automatic injection. Keep secrets out of profiles. Notes are saved in the local bot database and sent to the model. Clearing them cannot erase past messages or provider history.

Open **Tools** on a linked bot to enable or disable T3-managed MCP servers and skills, or reset an override to its default. Changes apply to the whole thread, including other bots that share it, and persist after unlinking. Review these choices before connecting an event source. Actual availability depends on the provider and environment. Groups and tool switches do not provide security isolation.

### Keep a topic across compaction

In a dedicated local chat, say “Hablemos de Aerocartas”, “Decisión: portada azul” or “Pendiente: validar el mapa”. To change a decision, say “Corrijo: decisión: portada verde”. To close an item, say “Resuelto: validar el mapa”. Use “Otro tema” to start fresh. A verified quote can return to an earlier topic.

The agent receives a short reconstruction from recent explicit markers in your messages. It can also see that a specialist request is still pending. Compaction keeps the visible conversation. Expand **Details** to inspect completed compactions. Errors remain visible. A fresh context or a change in bot identity or authorization can prevent earlier state from returning. Topic data grants no permissions.

### Ask about several topics at once

On the web or desktop, open a dedicated bot's profile and choose **Simultaneous topics**. Select an enabled text generator from **Settings → Providers**, enter its model ID and choose **Enable topics**. This is optional. The generator receives the goal and the messages relevant to the current topic. It can answer questions and draft text. It has no tools, files, manual profile notes or access to the agent's session. Use **Agent activity** for earlier chats, routines and work that needs tools. Choose **Back to topics** to resume the conversation.

Send a question while an earlier one is running. Up to three topics can progress independently. Each answer links back to its request. Use **Reply** on either person's message to continue that topic, or **Correct** to replace an instruction. Remove the quote before sending if you change your mind. Use **New topic** to clear an ambiguous connection. Click a quote to find the original.

Cancellation and retry apply to the selected topic. If the connection drops, reopen the chat to check delivery before repeating a request. Changing or disabling the topic model stops pending work. A new assignment starts with a separate history, and old topics remain on the host outside the new view. A pause changes the bot's authorization and requires a fresh assignment after resuming.

### Reply to a message in the bot chat

In a dedicated bot chat, use **Reply to this message** on any of your messages or the bot's answers. The reply shows a card with the original; click it to jump there. Choose **Cancel reply** to drop it before sending. If the original is no longer loaded or was removed, the card says **Original not available**.

While the bot is working, you can keep sending. A message that is not a reply to the running request is answered beside it, with the same model, tools and permission mode, and its answer appears as a reply to your message. A reply to the running request waits its turn. If that separate answer needs a decision, the reply says so; open its **Paralelo** chat to answer. To steer the running request instead, use the steer shortcut. Results of background commands the bot started also come back as replies to the message that asked for them.

The bot can answer an earlier message of yours with `t3_bot_answer`, for example «cita mi mensaje sobre la factura y dime OK». On its next turn it also sees the messages answered separately, so it can cite those too.

### Remember facts (basic memory)

A dedicated bot learns on its own from your messages in its chat. When you state a stable preference («en casa cocinamos sin picante»), correct one («ya no, ahora prefiero café») or make a decision useful for its goal, it saves a short fact without asking and mentions it briefly. Before each of your messages it recalls the relevant facts, also in a new session after a restart. Each bot sees only its own facts. It learns only from your own words in the current message, never from quotes, documents, tool results, events, routines or other bots, and a fact grants no permissions.

Basic memory starts automatically when a bot gets its own chat. After an update, existing dedicated chats also start learning from new messages. Past chats are never imported. If you paused or erased a bot’s memory, it stays off until you turn it back on.

The bot profile shows the state and the number of saved facts. Ask the bot to look up («¿qué bebida prefiero?») or forget («olvida mi bebida favorita») a fact; a correction replaces the stored text and a forget erases it from the database. The profile switch pauses memory: the facts stay but the bot cannot read them or learn new ones until you turn it on again. To erase all facts, confirm deletion in the profile.

Basic memory is not private storage. Bot chats keep their usual tools and run without process isolation, so do not store passwords, credentials, health, financial or other sensitive data. Text that looks like a secret or a card number is refused. Restricted evaluation profiles keep their separate, read-only memory.

### Background work

A timed routine bound to a dedicated local bot runs in a separate managed folder. It gets the saved prompt, the current model and thread tool overrides. Its permissions are capped at Auto and both saved and current limits apply. Keep the prompt self-contained. The worker receives neither the parent conversation nor its private profile notes. Manual runs, webhooks and ordinary project schedules keep their existing delivery modes.

The original chat remains available. Results appear as text beside the original turn, without starting another model call. A routine can return `SIN_NOVEDADES` to stay quiet. Repeated identical conclusions from the same routine are suppressed. A completed worker is archived. T3 tracks up to three simultaneous routines and 32 pending waits per bot. The tracker expires after 24 hours. An expired routine is interrupted, but stopping a wait leaves the other conversation running.

For a pending local bot reply, follow `next` and finish the turn. Use `t3_bot_reply` with the same IDs and `cancel: true` to stop its notice. A local bot can also use `t3_thread_wait`. Only a request sent from this chat can return answer text. Other thread waits report status. Existing delegated tasks keep their built-in completion handling.

When you authorize delegation, a bot can use T3’s built-in `delegate_task` to run a separate child task and request a short conclusion. The child receives the task and works under T3’s normal permissions. Its conversation is available through the parent’s subagent controls. It does not become a second bot chat. Child history follows T3’s retention rules. Folders organize files and do not enforce isolation between agents.

### Route a request to a specialist

In **Agent activity**, try “Hablemos de Aerocartas” followed by “Actualiza la web”. A specialist with a goal such as “Mantener la web de Aerocartas” can receive the assignment. The coordinator is instructed to call `t3_bot_route` first. The tool checks the original human request and its topic on the host. It recognizes a limited set of short actions and areas, such as reviewing invoices or updating a website. For an unclear request or competing matches it asks the coordinator to clarify.

Both chats must be active, dedicated and local with the same provider instance. The specialist must be within the caller's limits and at most Auto. T3 queues one normalized request without the source transcript, files or notes. Retrying the tool on the same message reuses its assignment. A short status returns to the original turn asynchronously. Open the specialist chat for details. The text-only topics view has no delegation tools.

### Ask in either direction

In a T3 chat with the built-in MCP tools, ask “Ask Review what changed and bring its reply back here.” The agent can contact a bot even when its event processing is paused. A linked bot can use the same tools to ask a different bot. Each handoff can start another model turn.

From the bot chat, ask “Ask the project chat named Release about the build and bring back just its conclusion.” A bot can find the thread using `t3_thread_list` with `allProjects`, then use `t3_thread_send` with `mode: "queue"` and `t3_bot_reply` with the returned thread and run IDs. The destination must be accessible within the caller’s permissions and runtime mode. Send only the details needed for the question. Neither direction requires copying the other conversation.

- `t3_bot_create` creates a dedicated conversation from a T3 chat. Supply `name` and `goal`. Optional fields are `group`, `memory`, `source`, `threshold` and `windowMinutes`. Pass `inboxOnly: true` to start without a chat. Pass `modelSelection` to choose the provider and model. Otherwise a new chat inherits the caller’s model. Permissions are capped at the caller’s mode and Auto. The result includes the name, thread ID, model and mode. Use `initialMessage` to replace the default first request and `language` for Spanish (`es`, default) or English (`en`). Do not send a second kickoff. Duplicate names are rejected. If setup stops after the profile is saved, open **Bots** and choose **Start chat** there.
- `t3_bot_list` returns linked names, groups, thread IDs and pause states on this environment. It omits the calling thread, inbox-only profiles, goals, memory and case history. Filter by exact `name`, `group` or both. Set `all: true` to include the caller and inbox-only profiles.
- `t3_bot_get` reads one profile by name, including its current or pending `modelSelection`, the event rule, open cases and thread tool overrides. Only `includeMemory: true` returns the saved notes. Use `includeTools: true` for the names and enabled states of the skills and MCP servers available to the chat.
- `t3_bot_start` gives an existing inbox-only bot a dedicated chat. It also retries a failed launch. If `startPending` is true and a chat exists, pass `name` and its existing `threadId` to retry delivery. An explicit `modelSelection` takes priority over the saved choice and the caller's model.
- `t3_bot_update` changes the model, goal, group, memory, event source, threshold, window or pause state. Omitted fields stay unchanged. Set `pinned` to true or false to pin or unpin the bot in the sidebar. Set `paused` to true or false to pause or resume events. Use `clear: ["memory", "group", "source", "thread"]` with only the fields to remove. Use `linkTo` to route requests to an existing thread. A manual link does not make that thread a dedicated bot chat. Set `basicMemory` to true to enable [basic memory](#remember-facts-basic-memory). In a dedicated bot chat, enable only that bot and send no other changes. Setting it to false in a normal T3 chat pauses memory and keeps the facts. Only the profile can erase them all.
- `t3_bot_tools` sets one `skills` or `mcpServers` entry by `tool` name. Pass `enabled` as true, false or null to restore the default. The change affects the entire linked thread.
- `t3_bot_watch` takes `name`, `threadId`, `server` and `operation` (`save`, `interval`, `pause`, `resume`, `remove`). Supply `instruction` when saving a narrow watch. With `autoRoute: true` on save, select a resource and a dedicated coordinator. Include `semanticRouting: true` on save to use AI routing with the user’s approval. Optional `resource` is a key from the choices returned by `t3_bot_get`. Set `polling` only with explicit consent. Pass `pollIntervalSeconds` on save or use `operation: "interval"` to change only the timing without enabling polling. Choose 5, 10, 15 or 30 seconds, or 1, 2, 5, 10, 15, 30 or 60 minutes expressed in seconds. For example, use 300 for five minutes. The saved interval persists when omitted. The reported `effectivePollIntervalSeconds` reflects shared polling after the next worker update. Saving replaces the instruction and resets omitted resource and polling settings. A paused source stays paused. Read `watches` on `t3_bot_get` for the latest status, resource, protocol version, errors and check time. Use `includeTools` for enabled server names.
- `t3_bot_case` uses an `episode` key and an `action`. Use `signal` with the source and stable event ID, `retry` for a failed delivery or `resolve` to close a case. Signals and retries can queue a model turn. Existing T3 scheduling tools manage routines for the bot's thread.
- `t3_bot_delete` permanently removes the profile, notes, cases and signals. It leaves the chat and scheduled tasks intact. Review those tasks separately.
- `t3_bot_send` takes the returned `name` and `threadId`, a `message` and an optional stable `clientRequestId`. It checks the link and the caller's thread permissions, then queues a turn with the bot's goal.
- `t3_bot_reply` takes the returned `threadId` and `runId`. It returns the last assistant text for a completed request from the calling chat. A local bot wait can return immediately with a pending notice. Check `status`, `timedOut` and `next`. On a timeout without a next action, wait again with the same IDs. By default the reply is limited to 4,000 characters. If `truncated` is true, repeat the read with `maxChars` up to 20,000 or open the conversation for the full text.

For model changes, use `orchestrator_capabilities` to find a provider instance, model ID and supported options. Supply `modelSelection` with `instanceId`, `model` and optional `options` on create, start or update. Keep a change of destination separate from a change of model. Use `t3_bot_get` to verify the saved choice.

For updates, deletion, cases and tool changes, pass the name and current `threadId` from the directory. An inbox-only profile uses null and supports tool changes once it has a chat. Refresh the directory if the destination has changed.

The bot tools are available to T3 thread agents. They are hidden from external MCP clients. Bot names are visible across projects on the same environment. A bot profile does not isolate access from other chats with existing thread permissions. Keep sensitive data out of names and group labels and use separate environments where isolation is required.

## Try it without a server or model

From the fork checkout with dependencies installed, run this example in a subshell. It uses a temporary T3 home.

```sh
(
  export T3CODE_HOME="$(mktemp -d)"
  node apps/server/src/bin.ts bot create Support --goal "Group related reports and prepare a summary"
  node apps/server/src/bin.ts bot configure Support --source reports --threshold 2 --window-minutes 10
  printf '%s\n' \
    '{"episode":"audio-42","event":"ticket-1"}' \
    '{"episode":"audio-42","event":"ticket-1"}' \
    '{"episode":"audio-42","event":"ticket-2"}' |
    node apps/server/src/bin.ts bot listen Support --source reports
  node apps/server/src/bin.ts bot inbox
)
```

The first report waits. The repeated ticket is ignored. The second distinct ticket opens one local case. No model is called. The first event opens a case by default.

## Connect a CLI source

Use the fork's CLI on the host that owns the bot. In a checkout, substitute `node apps/server/src/bin.ts` for `t3` in the commands below. Select the same home on every invocation with `T3CODE_HOME` or `--base-dir`.

Configure your trusted adapter to send one signal per event, or pipe one JSON object per line into `listen`. It runs in the foreground until input ends or an error occurs. No background listener is installed. The adapter decides which events are related and supplies a stable episode key for each incident. The source key filters events. Authenticate external senders in your adapter. Use opaque IDs free of secrets or personal information.

```sh
t3 bot create Support --goal "Check the affected service and prepare a summary" --source reports
t3 bot signal Support audio-42 --source reports --event ticket-1
t3 bot inbox
t3 bot resolve Support audio-42
```

The window uses arrival time. Reuse the same event ID on retries. An open case suppresses further activations. Resolving an episode, even before it reaches its threshold, ignores later signals for that episode. Use a new episode key for a new incident. Keys are scoped to a bot and must stay unique across source changes. Event, episode and source keys accept 1–128 ASCII letters, digits, dots, underscores, colons or hyphens, starting with a letter or digit.

## Link a conversation

Set `THREAD_ID` to the ID of a dedicated thread with the permissions you want this bot to have. A linked bot uses the existing thread's model, tools, history and permissions. Each activation can start a paid agent turn. Before connecting a live feed, verify its event volume and the thread's access. Use separate threads to keep conversations apart.

```sh
t3 bot configure Support --thread "$THREAD_ID"
t3 bot send Support "What needs my attention?"
```

Read the reply in T3. A direct message includes the goal and any saved notes. An automatic activation also includes the source key, episode key and count. The bot never answers pending questions. If delivery fails, check the conversation and `t3 bot inbox`. After resolving any pending question, use `t3 bot retry Support audio-42` only if the request did not arrive. A retry reuses the delivery key. An interrupted delivery marked `sending` can be retried after five minutes. A sent case means the server accepted the request. Check the conversation for the agent’s result.

## Change or stop a bot

- `t3 bot list` shows all profiles, including memory.
- `t3 bot configure Support --group Operations --memory "Draft replies for review"` edits the profile. Both flags also work with `create`. Clear them with `configure Support --clear-group --clear-memory`.
- `t3 bot pause Support` ignores incoming signals. Direct messages still work. Use `resume` to accept new signals.
- `t3 bot configure Support --unlink` returns to inbox-only delivery. `--clear-source` stops matching signals. Changing the goal, source, threshold, time window or thread clears partial counts. Resolve or retry outstanding deliveries first.
- `t3 bot delete Support` removes the local profile and its event history. The linked conversation remains. Pausing, resolving or deleting does not retract work already dispatched.
