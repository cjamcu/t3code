import { mcpServerVariableRecord, type McpStdioTransport } from "@t3tools/contracts";
import { McpClient, McpProtocol } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { decodeEvent, type Resource } from "./EventSources.ts";
import { digest, FeedFailure, fields } from "./McpEvents.ts";
import type { WatchRow } from "./WatchStore.ts";

// Only reuse an enabled, host-configured, version-pinned mcp-remote bridge.
// Do not run project commands or let npx download packages in the background.
export function executorCommand(transport: McpStdioTransport) {
  const [yes, pkg, url, flag, mode] = transport.args;
  if (
    !transport.command.endsWith("/npx") ||
    !transport.command.startsWith("/") ||
    transport.args.length !== 5 ||
    yes !== "-y" ||
    !/^mcp-remote@\d+\.\d+\.\d+$/.test(pkg ?? "") ||
    !url ||
    !/^https:\/\/[\w.-]+(:\d+)?\/mcp\/?$/.test(url) ||
    flag !== "--transport" ||
    mode !== "http-only" ||
    transport.env.some((v) => v.name !== "PATH" || v.valueRedacted)
  )
    return;
  return ChildProcess.make(transport.command, ["--offline", ...transport.args], {
    env: mcpServerVariableRecord(transport.env),
    extendEnv: true,
    stderr: "ignore",
  });
}

// Fixed Executor programs. Never interpolate bot instructions or messages into code.
const inventory = `
const saved = await tools.executor.coreTools.connections.list({});
if (!saved.ok) return { error: "permission" };
const accounts = saved.data.connections.filter(c => c.integration === "google_gmail");
`;
const gmailCatalog =
  inventory +
  `
const available = [];
for (const c of accounts.slice(0,50)) {
  const prefix = c.address.slice(6) + ".gmail.users.";
  let compatible = true;
  for (const [method, field] of [["getProfile","userId"],["history.list","startHistoryId"],["messages.get","metadataHeaders"]]) {
    const path = prefix + method;
    const tool = await tools.describe.tool({ path });
    if (tool?.path !== path || !tool.inputTypeScript?.includes(field)) compatible = false;
  }
  if (compatible) available.push({ address:c.address, email:c.identityLabel });
}
return { available };
`;

function gmailChanges(address: string, email: string, cursor: string | null, semantic: boolean) {
  const input = JSON.stringify({ address, email, cursor });
  return (
    inventory +
    `
const {address, email, cursor} = ${input};
if (!accounts.some(c => c.address === address && c.identityLabel === email)) return {error:"account"};
const api = ${address}.gmail.users;
const failed = r => ({ error: [401,403].includes(r.error.status) ? "permission" : "unavailable" });
if (cursor === null) {
  const profile = await api.getProfile({userId:email, fields:"emailAddress,historyId"});
  if (!profile.ok) return failed(profile);
  if (profile.data.emailAddress !== email) return {error:"account"};
  return {email, historyId: profile.data.historyId, events: []};
}
const {historyId, pageToken} = JSON.parse(cursor);
const delta = await api.history.list({
  userId:email, startHistoryId:historyId, historyTypes:["messageAdded"], maxResults:20,
  ...(pageToken ? {pageToken}:{}), fields:"historyId,nextPageToken,history(messagesAdded(message(id,labelIds)))"
});
if (!delta.ok) return delta.error.status === 404 ? {error:"history-expired"} : failed(delta);
const events = [];
const seen = new Set();
for (const change of delta.data.history ?? []) {
  for (const {message} of change.messagesAdded ?? []) {
    if (seen.has(message.id) || message.labelIds?.some(l=>["SPAM","TRASH","DRAFT","SENT"].includes(l))) continue;
    seen.add(message.id);
    const meta = await api.messages.get({
      userId:email, id:message.id, format:"metadata", metadataHeaders:["From","Subject","To"],
      fields:"id,labelIds,payload(headers)${semantic ? ",threadId,snippet" : ""}"
    });
    if (!meta.ok) {
      if (meta.error.status === 404) continue;
      return failed(meta);
    }
    if (meta.data.id !== message.id) return {error:"format"};
    if (meta.data.labelIds?.some(l=>["SPAM","TRASH","DRAFT","SENT"].includes(l))) continue;
    const get = name => meta.data.payload?.headers?.find(h=>h.name.toLowerCase()===name)?.value?.slice(0,512);
    events.push({id:message.id, from:get("from"), to:get("to"), subject:get("subject")${semantic ? ",threadId:meta.data.threadId,snippet:meta.data.snippet?.slice(0,240)" : ""}});
  }
}
const next = delta.data.nextPageToken;
return {email, events, historyId:next ? historyId : delta.data.historyId, pageToken:next};
`
  );
}

const fail = FeedFailure.ofMessage;
const json = Schema.fromJsonString(Schema.Unknown);
const decode = Schema.decodeEffect(json);
const encode = Schema.encodeSync(json);
export class ExecutorGmail {
  readonly client = { version: "2025-11-25", failure: undefined, dirty: false };
  readonly subscribed = false;
  readonly adapter = undefined;
  readonly resources: Resource[] = [];
  private readonly scope = Scope.makeUnsafe();
  private readonly addresses = new Map<string, string>();
  private execute?: (code: string) => Effect.Effect<Record<string, unknown>, FeedFailure>;
  private readonly command: ChildProcess.Command;
  private readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  constructor(
    command: ChildProcess.Command,
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  ) {
    this.command = command;
    this.spawner = spawner;
  }

  readonly discover = Effect.fn("ExecutorGmail.discover")({ self: this }, function* () {
    const client = yield* McpClient.make({
      name: "t3-bots",
      version: "1.0.0",
      timeout: "25 seconds",
    }).pipe(
      Effect.provideServiceEffect(
        McpClient.Transport,
        McpClient.stdio({
          command: this.command,
          protocol: McpProtocol.v2025_11_25,
          maxMessageBytes: 1048576,
        }),
      ),
      Scope.provide(this.scope),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, this.spawner),
      Effect.mapError(() => fail("disconnected")),
    );
    const tools = yield* client.listTools().pipe(Effect.mapError(() => fail("adapter")));
    const tool = tools.find((t) => t.name === "execute");
    if (
      !tool ||
      fields(fields(tool.inputSchema.properties).code).type !== "string" ||
      !tools.some((t) => t.name === "skills")
    )
      return yield* fail("adapter");
    this.execute = Effect.fn("ExecutorGmail.execute")(function* (code: string) {
      const result = yield* client
        .callTool({ tool, arguments: { code } })
        .pipe(Effect.mapError(() => fail("disconnected")));
      const block = result.content[0];
      if (result.isError || block?.type !== "text") return yield* fail("adapter");
      const data = fields(yield* decode(block.text).pipe(Effect.mapError(() => fail("format"))));
      if (typeof data.error === "string")
        return yield* fail(
          ["account", "permission", "history-expired", "format"].includes(data.error)
            ? data.error
            : "unavailable",
        );
      return data;
    });
    const { available } = yield* this.execute(gmailCatalog);
    if (!Array.isArray(available)) return yield* fail("adapter");
    for (const item of available) {
      const { address, email } = fields(item);
      if (
        typeof address !== "string" ||
        !/^tools\.google_gmail\.user\.[a-zA-Z0-9_]+$/.test(address) ||
        typeof email !== "string" ||
        !/^[\w.+-]+@[\w.-]+$/.test(email)
      )
        continue;
      const key = digest(address + "|" + email);
      this.addresses.set(key, address);
      this.resources.push({
        key,
        label: "Gmail · " + email,
        uri: "gmail://" + key,
        account: email,
      });
    }
    if (!this.resources.length) return yield* fail("no-resource");
  });
  select(watch: WatchRow) {
    // Require an explicit account even if only one remains after a disconnect.
    return this.resources.find((r) => r.key === watch.resource);
  }
  start() {
    return Effect.void;
  }
  renew() {
    return Effect.void;
  }
  close() {
    return Scope.close(this.scope, Exit.void);
  }
  readonly read = Effect.fn("ExecutorGmail.read")(
    { self: this },
    function* (resource: Resource, cursor: string | null, semantic = false) {
      const address = this.addresses.get(resource.key);
      if (!address || !resource.account || !this.execute) return yield* fail("account");
      const result = yield* this.execute(gmailChanges(address, resource.account, cursor, semantic));
      const { historyId, pageToken, events, email } = result;
      if (email !== resource.account) return yield* fail("account");
      if (
        typeof historyId !== "string" ||
        !/^\d{1,32}$/.test(historyId) ||
        (pageToken !== undefined &&
          (typeof pageToken !== "string" || !pageToken || pageToken.length > 2048)) ||
        !Array.isArray(events) ||
        (!cursor && events.length)
      )
        return yield* fail("format");
      const batch = yield* Effect.try({
        try: () =>
          events.map((raw) => {
            const { id, subject, from, to, threadId, snippet } = fields(raw);
            if (typeof id !== "string" || !/^[a-f0-9]{1,40}$/i.test(id)) throw fail("format");
            const event = decodeEvent({ id, subject, from, to, type: "gmail" }, resource.account);
            return {
              ...event,
              reference: address + ":" + id,
              ...(semantic && typeof threadId === "string" && /^[a-f0-9]{1,40}$/i.test(threadId)
                ? { conversation: digest(threadId) }
                : {}),
              ...(semantic && typeof snippet === "string"
                ? { preview: event.preview + " " + snippet.slice(0, 240) }
                : {}),
            };
          }),
        catch: () => fail("format"),
      });
      const next = encode({ historyId, pageToken });
      if (pageToken && next === cursor) return yield* fail("format");
      return { events: batch, cursor: next, more: Boolean(pageToken) };
    },
  );
}
