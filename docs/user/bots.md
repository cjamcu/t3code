# Bots on this host

This fork adds `t3 bot` to the CLI. You can start with a name and goal. Linking a conversation and watching an event source are independent choices. Profiles and cases stay on this host under the selected T3 home. Commands print JSON.

## Use bots in T3 Code

In the web or desktop app, use **Bots** in the sidebar or find **Open bots** in the command palette. The sidebar filter counts bots and threads separately. **All** shows up to three bots above the normal thread list. Use the pin beside a bot to keep it at the top across clients on the same server. The most recently pinned bot comes first. Other chats follow in order of their last message or reply. Opening a chat keeps its place. **Bots** uses the entire thread list for the directory. Groups follow their most recent conversation. Pinned bots appear once above the groups and return to their group when unpinned. Its header switches to bot search, settings and creation. Search matches names and groups. **Threads** hides bots and their dedicated chats. Changing filters keeps the current chat open. Switching views clears the search. The plus button in the bot section or directory header creates a bot. The settings button opens the directory. Select the environment that owns the bot. You need permission to operate threads. The panel and CLI share profiles and cases when they use the same server home.

1. Choose **New bot** and enter a name and goal. Names are unique on this environment. **Group** is optional. **Memory** holds up to 8,000 characters of notes you edit yourself.
2. Keep the suggested model or choose a provider, model and available options, including reasoning effort when supported. **Create bot** starts one chat in **Auto** mode in its own folder under the environment’s internal Bots project. T3 creates that project on demand. Your ordinary projects, including any named Bots, stay separate. There is no model call until the first request. **Inbox only** lets you collect cases without starting a chat. It is the fallback if no model is available.
3. Click a bot’s name to open its conversation. Use the settings icon beside it to edit the profile, send a quick message, manage tools, pause events or resolve cases. For an inbox-only bot, choose a model and **Start chat** there. You can also retry there if setup failed. Removing the profile keeps the conversation.
4. Optionally enter an event source key, threshold and time window. An adapter still needs to supply events as described below. The sidebar watches the local database for case counts without calling the model. Click a count to open that bot’s cases. Refresh the panel to reload details if it was already open.

### One conversation per bot

Chat messages, requests from other threads and activations use the same conversation. A dedicated bot sends its goal and notes when needed. T3 skips repeating an unchanged profile when it can verify delivery to the current provider session. It resends the profile after an edit, a detected compaction, a session change or a server restart. Provider context limits still apply.

Open a dedicated chat by selecting the bot in the sidebar. Its header opens the bot profile. The calendar button shows routines for this conversation, the event rule and open cases. Ask the bot to schedule work in this chat. Use the routine controls to edit, pause or resume it, or run a scheduled task immediately. Running it does real work. Pausing event intake in the profile does not pause scheduled tasks.

Existing bots keep their permission mode, chat IDs, history and workspace locations. Dedicated bot chats hide the model and permission controls. Open the bot's name and choose **Edit** to change its model, or use `/model`. Saving keeps the same conversation. A manual link shares the model with the linked thread. An inbox-only bot keeps its choice until it starts a chat. Auto respects provider and environment restrictions and can still prompt for approval. Older dedicated chats still receive their profiles. For a manually linked CLI thread, only requests routed through the bot include its goal and notes. Unlinking stops automatic injection. Keep secrets out of profiles. Notes are saved in the local bot database and sent to the model. Clearing them cannot erase past messages or provider history.

Open **Tools** on a linked bot to enable or disable T3-managed MCP servers and skills, or reset an override to its default. Changes apply to the whole thread, including other bots that share it, and persist after unlinking. Review these choices before connecting an event source. Actual availability depends on the provider and environment. Groups and tool switches do not provide security isolation.

### Background work

When you authorize delegation, a bot can use T3’s built-in `delegate_task` to run a separate child task and request a short conclusion. The child receives the task and works under T3’s normal permissions. Its conversation is available through the parent’s subagent controls. It does not become a second bot chat. Child history follows T3’s retention rules. Folders organize files and do not enforce isolation between agents.

### Ask in either direction

In a T3 chat with the built-in MCP tools, ask “Ask Review what changed and bring its reply back here.” The agent can contact a bot even when its event processing is paused. A linked bot can use the same tools to ask a different bot. Each handoff can start another model turn.

From the bot chat, ask “Ask the project chat named Release about the build and bring back just its conclusion.” A bot can find the thread using `t3_thread_list` with `allProjects`, then use `t3_thread_send` with `mode: "queue"` and `t3_bot_reply` with the returned thread and run IDs. The destination must be accessible within the caller’s permissions and runtime mode. Send only the details needed for the question. Neither direction requires copying the other conversation.

- `t3_bot_create` creates a dedicated conversation from a T3 chat. Supply `name` and `goal`. Optional fields are `group`, `memory`, `source`, `threshold` and `windowMinutes`. Pass `inboxOnly: true` to start without a chat. Pass `modelSelection` to choose the provider and model. Otherwise a new chat inherits the caller’s model. Permissions are capped at the caller’s mode and Auto. The result includes the name, thread ID, model and mode. Creation starts no turn. Duplicate names are rejected. If setup stops after the profile is saved, open **Bots** and choose **Start chat** there.
- `t3_bot_list` returns linked names, groups, thread IDs and pause states on this environment. It omits the calling thread, inbox-only profiles, goals, memory and case history. Filter by exact `name`, `group` or both. Set `all: true` to include the caller and inbox-only profiles.
- `t3_bot_get` reads one profile by name, including its current or pending `modelSelection`, the event rule, open cases and thread tool overrides. Only `includeMemory: true` returns the saved notes. Use `includeTools: true` for the names and enabled states of the skills and MCP servers available to the chat.
- `t3_bot_start` gives an existing inbox-only bot a dedicated chat. It also retries a failed launch. An explicit `modelSelection` takes priority over the saved choice and the caller's model.
- `t3_bot_update` changes the model, goal, group, memory, event source, threshold, window or pause state. Omitted fields stay unchanged. Set `pinned` to true or false to pin or unpin the bot in the sidebar. Set `paused` to true or false to pause or resume events. Use `clear: ["memory", "group", "source", "thread"]` with only the fields to remove. Use `linkTo` to route requests to an existing thread. A manual link does not make that thread a dedicated bot chat.
- `t3_bot_tools` sets one `skills` or `mcpServers` entry by `tool` name. Pass `enabled` as true, false or null to restore the default. The change affects the entire linked thread.
- `t3_bot_case` uses an `episode` key and an `action`. Use `signal` with the source and stable event ID, `retry` for a failed delivery or `resolve` to close a case. Signals and retries can queue a model turn. Existing T3 scheduling tools manage routines for the bot's thread.
- `t3_bot_delete` permanently removes the profile, notes, cases and signals. It leaves the chat and scheduled tasks intact. Review those tasks separately.
- `t3_bot_send` takes the returned `name` and `threadId`, a `message` and an optional stable `clientRequestId`. It checks the link and the caller's thread permissions, then queues a turn with the bot's goal.
- `t3_bot_reply` takes the returned `threadId` and `runId`. It waits for that turn and returns the last assistant text for a completed request from the calling chat. Check `status`, `timedOut` and `next`. On a timeout without a next action, wait again with the same IDs. By default the reply is limited to 4,000 characters. If `truncated` is true, repeat the read with `maxChars` up to 20,000 or open the conversation for the full text.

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

## Connect a source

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
