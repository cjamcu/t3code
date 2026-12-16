# MCP event sources on a T3 host

## Native resources

Use a T3-managed Streamable HTTP server over HTTPS or loopback HTTP. The target thread must have the server enabled. For an existing T3 OAuth sign-in, enable the MCP gateway. T3 follows refreshed tokens for the same grant. A new sign-in, a changed server configuration or a different advertised account requires a new watch. Use a separate server registration per account. Servers that switch accounts invisibly behind a single credential cannot guarantee isolation. The worker skips unresolved environment placeholders and unsupported stdio commands.

T3 discovers resources on demand when a bot saves an instruction. It negotiates [MCP subscriptions](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/patterns/subscriptions.mdx) for 2026-07-28 or a legacy session with resource subscription and a GET event stream for 2025-11-25, 2025-06-18 or 2025-03-26. Notifications invalidate only the selected URI. The worker rereads it, compares event IDs and persists receipts in the host's bot database. Without subscribe support, polling is off by default. Polling a snapshot reads the whole bounded resource and processes only previously unseen IDs.

Expose text in the matching resource URI. A plain string identifies an event by its digest. Prefer JSON objects with a stable, opaque `id`, `messageId` or `eventId` and short text in `subject`, `title`, `type`, `category`, `from`, `sender`, `summary`, `snippet`, `status` or `label`. Arrays and wrappers named `events`, `messages` and `items` work too. Use a new ID for a distinct revision. Use short ASCII reference IDs that the bot can look up. Other IDs are hashed. Keep each response below 1 MiB. Advertise the account as `_meta["t3.codes/account"]` on the resource when returning account-tagged events. Never put secrets in resource names, event identifiers or cursors.

## Executor Gmail over stdio

The host's enabled `executor` registration can use an absolute `npx` path with `-y mcp-remote@<pinned version> https://<host>/mcp --transport http-only` and an optional PATH. The worker uses the local npm cache offline for the bridge and requires an existing sign-in. Executor still needs network access and Gmail metadata or read permissions. A project override cannot replace the executable.

Discovery lists Executor connection identities and checks the schemas for profile, history and metadata access. It does not query a mailbox. Pick a Gmail account explicitly and opt in to polling. The first successful read sets the current history ID. Later polls check additions, fetch only From, To and Subject for local routing. Bots receive a connection reference and message ID. Automatic routing claims the shared receipt in the same transaction as the selected case. A tied match or an unavailable inherited destination falls back to the coordinator. Sources without automatic routing keep separate subscriber receipts. Subscriber receipts prevent a partial retry from waking the same conversation twice. Deleted messages are skipped. The worker saves each page and continues at the next worker tick, including after a restart. The polling interval starts on the final page. A denied account does not block others. If [Gmail history expires](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list), the worker reports `history-expired`. It cannot automatically reconstruct missing mail. This adapter does not configure push or write to Gmail or Finanzar.

## AI routing

For a dedicated coordinator, save the selected resource with both `autoRoute` and `semanticRouting`. On Executor Gmail the host also requests the thread ID and up to 240 characters of the snippet when available in metadata. The host uses a local digest of the thread ID, scoped to the feed, to find an open, successfully queued case. It checks that the linked specialist still has access. Closing that case releases the link for future messages. No scan of old mail is needed.

For unassigned events the host sends the configured text generation model short previews and eligible roles. The filter removes common identifiers, links and credential patterns but cannot guarantee anonymity. The output is a list of numeric choices. The model cannot add destinations or grant access. The worker checks the destination again before recording delivery. The classifier uses a tool-free provider path. Unsupported providers, timeouts and invalid results fall back to the coordinator. The recipient runs with its own normal permissions, so keep write access restricted where needed.

## Provider adapters

These conventions are specific to this fork. An ordinary MCP tool name or read-only hint cannot authorize a watch. A trusted operator can grant an adapter once per server and account in `bots/adapters.json` under the server state directory. Leave it absent for native resources. Only configure a provider that implements the exchange below. This example uses fictional names.

```json
[
  {
    "server": "mail",
    "url": "https://mail.example.invalid/mcp",
    "account": "personal",
    "uri": "mail://inbox",
    "changes": "delta",
    "lease": {
      "kind": "watch",
      "open": "begin",
      "close": "end",
      "destination": "existing-topic"
    }
  }
]
```

- Each named tool must list an object input schema and `_meta["t3.codes/events"]` with the exact account and `authorized: true`. The opening tool must also report `ready: true` after checking the destination and permissions. The changes and optional stream tools must declare `annotations.readOnlyHint: true`.
- All calls include the configured account. Results use `structuredContent` with the same account. The changes tool takes `cursor` and returns `events` and a string `cursor`. For a null cursor return the current high-water mark and no historical events. Set `more: true` if another page is available. Omit the lease for a read-only delta tool.
- A lease uses a matching native resource with account metadata, or an explicitly configured relay. The opening tool receives `key`, `kind` and `destination`. Repeating a key must renew idempotently. Return `active: true` and `expiresAt` in epoch milliseconds, more than a minute in the future. T3 renews before expiry. The closing tool accepts the same key. Make cleanup idempotent and expire abandoned leases even if the client disappears.
- For a provider-managed webhook, set `kind` to `webhook`. Without native subscriptions, specify `stream` inside the lease. This read-only tool holds an SSE tool call open for the account and key. Send MCP progress notifications carrying the request's progress token, first with message `ready:<key>`, then `changed:<key>` for updates. The provider authenticates and validates webhook deliveries. No public endpoint is opened by T3.
- For [Gmail push](https://developers.google.com/workspace/gmail/api/guides/push), the provider needs a permitted Gmail grant, an existing Cloud Pub/Sub topic in the calling project with Gmail publish permission, a delivery subscription and a bridge to mailbox history. The changes cursor represents a history ID. Handle history expiry on the provider. A search-only Gmail connector or Executor instance does not supply this bridge by default.

## Offline verification

From the fork root with dependencies installed, run the simulated transport, SQLite, delivery and management tests.

```sh
(cd apps/server && vp test run src/bots/WatchWorker.test.ts src/bots/Bots.test.ts src/mcp/McpClientOAuth.test.ts src/mcp/OrchestratorMcpToolkit.integration.test.ts src/orchestration-v2/ThreadLaunchService.test.ts)
(cd apps/web && vp test run src/components/bots/BotDialog.browser.test.tsx)
```

The Gmail fixture stops at the queued T3 message. It makes no calls to a model, Gmail or Finanzar.
