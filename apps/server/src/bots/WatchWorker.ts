import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import { type Classifier, semanticRoutes } from "./EventRouting.ts";
import { independent } from "./BotRouting.ts";
import type { Sink } from "./BotFollowups.ts";
import {
  CommandId,
  DEFAULT_BOT_POLL_SECONDS,
  MessageId,
  ThreadId,
  isProviderNativeSubagentThread,
  type McpHttpTransport,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { ExecutorGmail, executorCommand } from "./ExecutorGmail.ts";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import { ServerConfig } from "../config.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { McpClientOAuth } from "../mcp/McpClientOAuth.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import { environmentReferenceNames } from "../mcp/mcpEnvironmentReferences.ts";
import { digest, FeedFailure, isFeedFailure, McpEvents } from "./McpEvents.ts";
import {
  type Adapter,
  Adapters,
  EventSource,
  route,
  autoRoute,
  forSpecialist,
  type Specialist,
} from "./EventSources.ts";
import type { WatchRow } from "./WatchStore.ts";
import * as Bots from "./Bots.ts";

type Source = EventSource | ExecutorGmail;
type Access = {
  binding: string;
  partition?: string;
  revision?: string;
  projectId: ProjectId;
  open: () => Source;
};
type Authorized = { watch: WatchRow; access: Access };
type Live = {
  revision: string | undefined;
  source: Source;
  scope: string;
  uri: string;
  created: number;
  lastRead: number;
};
const attempt = <A>(run: () => Promise<A> | Effect.Effect<A, FeedFailure>) =>
  Effect.suspend(() => {
    const op = run();
    if (Effect.isEffect(op)) return op;
    return Effect.tryPromise({
      try: () => op,
      catch: (error) => (isFeedFailure(error) ? error : FeedFailure.ofMessage("disconnected")),
    });
  });
const stop = (source: Source) => attempt(() => source.close()).pipe(Effect.ignore);
const decodeAdapters = Schema.decodeEffect(Adapters);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const idle = { choices: [], feed: null, version: null };

export function makeWorker(
  authorize: (watch: WatchRow) => Effect.Effect<Access | string>,
  deliver: (
    project: ProjectId,
    delivery: Extract<Bots.Outcome, { status: "sending" }>,
  ) => Effect.Effect<boolean>,
  isolated?: Sink,
  classifier?: Classifier,
) {
  const active = new Map<string, Live>();
  const retry = new Map<string, { at: number; delay: number; reason: string }>();
  const remove = Effect.fn("WatchWorker.remove")(function* (key: string) {
    const live = active.get(key);
    active.delete(key);
    if (live) yield* stop(live.source);
  });
  const shutdown = () =>
    Effect.forEach([...active.keys()], remove, { discard: true, concurrency: 4 });

  const tick = Effect.fn("WatchWorker.tick")(function* (store: Bots.Bots["Service"]) {
    const now = yield* Clock.currentTimeMillis;
    const groups = new Map<string, Authorized[]>();
    const watches = store.watches;
    for (const watch of yield* watches.rows()) {
      if (watch.paused || watch.disabled) continue;
      const access = yield* authorize(watch);
      if (typeof access === "string" || (watch.binding && watch.binding !== access.binding)) {
        yield* watches.report(watch, {
          ...idle,
          status: typeof access === "string" ? access : "account",
        });
        continue;
      }
      // A denied Gmail grant must not delay any other account on the same bridge.
      const groupKey = access.partition
        ? digest(encode([access.binding, access.partition]))
        : access.binding;
      const group = groups.get(groupKey) ?? [];
      group.push({ watch, access });
      groups.set(groupKey, group);
    }
    for (const key of retry.keys()) if (!groups.has(key)) retry.delete(key);
    for (const [key, live] of active) {
      const group = groups.get(key.split(":")[0]!);
      if (!group || group[0]?.access.revision !== live.revision || now - live.created > 900000)
        yield* remove(key);
    }
    yield* Effect.forEach(
      [...groups],
      ([groupKey, entries]) =>
        Effect.gen(function* () {
          const binding = entries[0]!.access.binding;
          const previous = retry.get(groupKey);
          if (
            previous?.reason === "choose" &&
            previous.at > now &&
            entries.every((e) => e.watch.status === "choose")
          )
            return;
          if (previous && previous.reason !== "choose" && previous.at > now) {
            for (const { watch } of entries)
              yield* watches.report(watch, { ...idle, status: previous.reason });
            return;
          }
          const known = [...active.entries()].find(([key]) => key.startsWith(groupKey + ":"))?.[1];
          const transient = new Set<Source>();
          const open = Effect.fn("WatchWorker.open")(function* () {
            const source = yield* Effect.try({
              try: entries[0]!.access.open,
              catch: () => FeedFailure.ofMessage("permission"),
            });
            transient.add(source);
            yield* attempt(() => source.discover());
            return source;
          });
          yield* Effect.gen(function* () {
            const catalog = known?.source ?? (yield* open());
            const choices = catalog.resources
              .slice(0, 50)
              .map(({ key, label }) => ({ key, label }));
            const version = catalog.client.version;
            const feeds = new Map<string, Authorized[]>();
            for (const entry of entries) {
              const resource = catalog.select(entry.watch);
              if (!resource) {
                yield* watches.report(
                  entry.watch,
                  { status: "choose", choices, feed: null, version },
                  binding,
                );
                continue;
              }
              const account = digest(resource.account ?? "default");
              if (entry.watch.account && entry.watch.account !== account) {
                yield* watches.report(entry.watch, { ...idle, status: "account" });
                continue;
              }
              if (!entry.watch.account && !(yield* watches.pin(entry.watch, binding, account)))
                continue;
              const key = groupKey + ":" + resource.key;
              const list = feeds.get(key) ?? [];
              list.push(entry);
              feeds.set(key, list);
            }
            for (const key of active.keys())
              if (key.startsWith(groupKey + ":") && !feeds.has(key)) yield* remove(key);
            for (const [key, members] of feeds) {
              let live = active.get(key);
              if (!live) {
                const source = transient.has(catalog) ? catalog : yield* open();
                const resource = source.select(members[0]!.watch);
                if (
                  !resource ||
                  key !== groupKey + ":" + resource.key ||
                  resource.account !== catalog.select(members[0]!.watch)?.account
                )
                  return yield* FeedFailure.ofMessage("account");
                const scope = digest(encode([binding, resource.uri, resource.account]));
                yield* attempt(() => source.start(resource, scope));
                live = {
                  revision: members[0]!.access.revision,
                  source,
                  scope,
                  uri: resource.uri,
                  created: now,
                  lastRead: source.subscribed ? -Infinity : yield* watches.lastPoll(scope),
                };
                active.set(key, live);
                transient.delete(source);
              }
              const { source, scope, uri } = live;
              const resource = source.resources.find((r) => r.uri === uri)!;
              if (source.client.failure) return yield* FeedFailure.ofMessage(source.client.failure);
              yield* attempt(() => source.renew(now));
              const allowed = members.filter(({ watch }) => source.subscribed || watch.polling);
              // All consenting bots see the same batch. Slower schedules must not miss
              // events when a faster bot advances the shared cursor.
              const interval = allowed.reduce<WatchRow["pollIntervalSeconds"]>(
                (seconds, m) =>
                  m.watch.pollIntervalSeconds < seconds ? m.watch.pollIntervalSeconds : seconds,
                allowed[0]?.watch.pollIntervalSeconds ?? DEFAULT_BOT_POLL_SECONDS,
              );
              if (
                allowed.length &&
                (source.subscribed ? source.client.dirty : now - live.lastRead >= interval * 1000)
              ) {
                source.client.dirty = false;
                const [checkpoint] = yield* watches.checkpoint(scope);
                const candidates = allowed.map((m) => m.watch);
                const owner = candidates.find((w) => w.autoRoute);
                const semantic = !!owner?.semanticRouting && !isolated && !!checkpoint;
                const batch = yield* attempt(() =>
                  source.read(resource, checkpoint?.cursor ?? null, semantic),
                );
                const unseen = yield* watches.unseen(
                  scope,
                  batch.events.map((event) => event.id),
                );
                // Confined sessions consume only typed evidence through their own capability.
                // Never forward a second copy to the ordinary agent or let a feed name grant access.
                if (isolated && checkpoint && resource.account) {
                  for (const { watch } of allowed) {
                    const current = yield* authorize(watch);
                    if (
                      typeof current === "string" ||
                      current.binding !== binding ||
                      current.revision !== live.revision
                    )
                      continue;
                    const events = batch.events.flatMap((event) =>
                      event.evidence && unseen.has(event.id) && route([watch], event)
                        ? [{ id: event.id, evidence: event.evidence }]
                        : [],
                    );
                    if (events.length)
                      yield* isolated({
                        watchId: watch.id,
                        binding,
                        account: digest(resource.account),
                        resource: resource.key,
                        feed: scope,
                        events,
                      }).pipe(Effect.mapError(() => FeedFailure.ofMessage("permission")));
                  }
                }
                const processed: string[] = [];
                const profiles =
                  owner && checkpoint && !isolated && unseen.size
                    ? yield* watches.specialists(owner)
                    : [];
                let classified: Map<string, WatchRow> | undefined;
                // Read the same page again for the surplus. Persisted receipts
                // skip the prefix even after a restart. One model call per tick.
                const deferred = semantic && unseen.size > 20;
                if (deferred) for (const id of [...unseen].slice(20)) unseen.delete(id);
                if (semantic && owner && unseen.size) {
                  const sameConnection = (access: Access | string) =>
                    typeof access !== "string" &&
                    access.binding === binding &&
                    access.revision === live.revision &&
                    access.partition === entries[0]!.access.partition;
                  const eligible: Specialist[] = [];
                  for (const p of profiles) {
                    if (sameConnection(yield* authorize(forSpecialist(owner, p)))) eligible.push(p);
                  }
                  const events = [
                    ...new Map(
                      batch.events
                        .filter((event) => unseen.has(event.id))
                        .map((event) => [event.id, event]),
                    ).values(),
                  ];
                  const conversations = events.flatMap((event) =>
                    event.conversation ? [event.conversation] : [],
                  );
                  const open = conversations.length
                    ? yield* watches.openThreads(scope, conversations)
                    : [];
                  const fresh = (yield* watches.rows(owner.name)).find(
                    (w) => w.id === owner.id && w.semanticRouting && !w.disabled && !w.paused,
                  );
                  const coordinator = fresh ? yield* authorize(fresh) : "permission";
                  if (typeof coordinator === "string" || !sameConnection(coordinator))
                    return yield* FeedFailure.ofMessage("permission");
                  classified = yield* semanticRoutes(
                    owner,
                    candidates,
                    eligible,
                    events,
                    open,
                    coordinator.projectId,
                    classifier,
                  );
                }
                for (const event of batch.events) {
                  if (!unseen.delete(event.id)) continue;
                  processed.push(event.id);
                  if (!checkpoint || isolated) continue;
                  // A Gmail account can serve several independent subscribers. Claim each
                  // delivery transactionally, then seal the feed receipt after all claims.
                  // Legacy receipts remain valid when upgrading an existing mailbox.
                  const gmail = source instanceof ExecutorGmail;
                  const recipients = owner
                    ? [
                        classified
                          ? (classified.get(event.id) ?? owner)
                          : autoRoute(owner, candidates, profiles, event),
                      ]
                    : gmail
                      ? candidates.filter((watch) => route([watch], event))
                      : [route(candidates, event)];
                  for (const proposed of recipients) {
                    if (!proposed) continue;
                    let recipient = proposed;
                    let current = yield* authorize(recipient);
                    // A profile match is not permission to read a different connection.
                    if (
                      owner &&
                      proposed.routedBy &&
                      (typeof current === "string" ||
                        current.binding !== binding ||
                        current.revision !== live.revision ||
                        current.partition !== entries[0]!.access.partition)
                    ) {
                      recipient = owner;
                      current = yield* authorize(owner);
                    }
                    if (
                      typeof current === "string" ||
                      current.binding !== binding ||
                      current.revision !== live.revision ||
                      current.partition !== entries[0]!.access.partition
                    )
                      return yield* FeedFailure.ofMessage("permission");
                    const receipt =
                      gmail && !owner ? digest(encode([scope, recipient.threadId])) : scope;
                    const outcome = yield* store.receive(
                      recipient,
                      receipt,
                      event.id,
                      event.reference,
                      semantic ? event.conversation : undefined,
                    );
                    if (outcome.status === "sending") {
                      const sent = yield* deliver(current.projectId, outcome);
                      yield* store.finish(outcome, sent);
                    }
                  }
                }
                if (processed.length) yield* watches.skip(scope, processed);
                if (deferred) source.client.dirty = true;
                else if (!checkpoint || checkpoint.cursor !== batch.cursor)
                  yield* watches.advance(scope, batch.cursor);
                if (source.client.failure)
                  return yield* FeedFailure.ofMessage(source.client.failure);
                // One page per worker tick bounds latency for other accounts. Persist
                // the cursor before continuing and start the interval only on the last page.
                const more = deferred || ("more" in batch && batch.more);
                if (!source.subscribed && !more) yield* watches.markPoll(scope, now);
                live.lastRead = more ? -Infinity : now;
              }
              for (const { watch } of members) {
                const status = source.subscribed
                  ? (source.adapter?.lease?.kind ?? "listening")
                  : watch.polling
                    ? "polling"
                    : "read-only";
                yield* watches.report(
                  watch,
                  {
                    status,
                    version,
                    choices,
                    feed: resource.label,
                    ...(status === "polling" ? { effectivePollIntervalSeconds: interval } : {}),
                  },
                  binding,
                );
              }
            }
            if (!feeds.size) {
              // Waiting for a human to disambiguate should not keep opening MCP sessions.
              retry.set(groupKey, { at: now + 60000, delay: 5000, reason: "choose" });
            } else retry.delete(groupKey);
          }).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                const reason = isFeedFailure(error) ? error.message : "unavailable";
                for (const key of active.keys())
                  if (key.startsWith(groupKey + ":")) yield* remove(key);
                const delay = Math.min(300000, (previous?.delay ?? 5000) * 2);
                retry.set(groupKey, { reason, delay, at: now + delay });
                for (const { watch } of entries)
                  yield* watches.report(watch, { ...idle, status: reason });
              }),
            ),
            Effect.ensuring(
              Effect.suspend(() => Effect.forEach(transient, stop, { discard: true })),
            ),
          );
        }),
      { discard: true, concurrency: 4 },
    );
  });
  return { tick, shutdown };
}

export const queueToBot =
  (threads: ThreadManagementService["Service"]): Parameters<typeof makeWorker>[1] =>
  (projectId, outcome) =>
    threads
      .sendToThread({
        projectId,
        threadId: ThreadId.make(outcome.threadId),
        commandId: CommandId.make("bot-event:" + outcome.key),
        messageId: MessageId.make("bot-event:" + outcome.key),
        text: outcome.message,
        attachments: [],
        mode: "queue",
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const threads = yield* ThreadManagementService;
    const settings = yield* ServerSettingsService;
    const oauth = yield* McpClientOAuth;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(stateDir, "bots");
    const file = path.join(dir, "adapters.json");
    let adapters: readonly Adapter[] = [];
    const authorize = Effect.fn("WatchWorker.authorize")(
      function* (watch: WatchRow): Effect.fn.Return<Access | string, unknown> {
        const id = ThreadId.make(watch.threadId);
        const routed = watch.autoRoute
          ? (yield* threads.getThreadRecords(id, [])).thread
          : undefined;
        if (routed && (!independent(routed) || routed.runtimeMode === "full-access"))
          return "permission";
        const shell = routed ?? (yield* threads.getThreadShell(id));
        if (!shell || shell.deletedAt || shell.archivedAt || isProviderNativeSubagentThread(shell))
          return "permission";
        const config = yield* settings.getSettings;
        const server = resolveAgentTools(config, shell.projectId, shell.toolOverrides).servers.find(
          (s) => s.name === watch.server,
        );
        if (!server) return "permission";
        if (environmentReferenceNames([server]).length) return "unresolved";
        if (server.transport.type === "stdio") {
          const host = config.mcpServers[server.name];
          if (
            server.name !== "executor" ||
            !host?.enabled ||
            encode(host.transport) !== encode(server.transport)
          )
            return "transport";
          const command = executorCommand(server.transport);
          if (!command) return "transport";
          return {
            binding: digest(encode([server.name, server.transport])),
            partition: watch.resource ?? "",
            projectId: shell.projectId,
            open: () => new ExecutorGmail(command, spawner),
          };
        }
        const signed = yield* oauth.holdsToken(server);
        if (signed && !config.mcpGatewayEnabled) return "permission";
        const grant = signed ? yield* oauth.eventGrant(server) : undefined;
        const token = grant?.token;
        const transport: McpHttpTransport = server.transport;
        if ((signed || transport.oauth) && !token) return "permission";
        const adapter = adapters.find((a) => a.server === server.name && a.url === transport.url);
        const binding = digest(encode([server.name, transport, grant?.id, adapter]));
        return {
          binding,
          revision: digest(token ?? ""),
          projectId: shell.projectId,
          open: () => new EventSource(new McpEvents(transport, token), adapter),
        };
      },
      Effect.orElseSucceed(() => "permission"),
    );
    const generation = yield* TextGeneration;
    const classify: Classifier = Effect.fn("WatchWorker.classify")(function* (prompt, projectId) {
      if (!generation.classifyBotEvents) return [];
      const { textGenerationModelSelection: modelSelection } = yield* settings.getSettings;
      const result = yield* generation.classifyBotEvents({
        cwd: dir,
        prompt,
        projectId,
        modelSelection,
      });
      return result.routes;
    });
    const worker = makeWorker(authorize, queueToBot(threads), undefined, classify);
    const reconcile = Effect.gen(function* () {
      if (!(yield* fs.exists(path.join(dir, "bots.sqlite")))) return yield* worker.shutdown();
      adapters = (yield* fs.exists(file))
        ? yield* decodeAdapters(yield* fs.readFileString(file))
        : [];
      yield* Bots.withStore(stateDir, worker.tick);
    }).pipe(Effect.catch(() => worker.shutdown()));
    yield* Effect.addFinalizer(() => worker.shutdown());
    yield* Effect.forkScoped(
      Effect.forever(reconcile.pipe(Effect.andThen(Effect.sleep("5 seconds")))),
    );
  }),
);
