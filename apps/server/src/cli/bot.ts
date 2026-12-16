import {
  BotGroup,
  BotWatchChange,
  BotMemory,
  BotKey,
  BotName,
  BotMessage,
  BotProfile,
  OrchestratorMcpThreadSendResult,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Stdio from "effect/Stdio";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import * as BotAccess from "../bots/BotAccess.ts";
import * as Bots from "../bots/Bots.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";
import { printJson, reportThreadErrors, ThreadUsageError, withThreadTools } from "./thread.ts";

type Location = { readonly baseDir: Option.Option<string> };
const withBots = Effect.fn("cli.bot.withBots")(function* <A, E, R>(
  flags: Location,
  run: (bots: Bots.Bots["Service"]) => Effect.Effect<A, E, R>,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  if (yield* BotAccess.restricted(config.stateDir))
    return yield* new ThreadUsageError({
      detail: "Bot CLI access is disabled for this restricted profile.",
    });
  return yield* Bots.withStore(config.stateDir, run);
});

const isBotError = Schema.is(Bots.BotError);
const report = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((error) =>
      isBotError(error) ? new ThreadUsageError({ detail: error.message }) : error,
    ),
    reportThreadErrors,
  );

const location = { baseDir: baseDirFlag };
const named = {
  ...location,
  name: Argument.String("name").pipe(Argument.withSchema(BotName)),
};
const key = BotKey;
const episode = {
  ...named,
  episode: Argument.String("episode").pipe(
    Argument.withSchema(key),
    Argument.withDescription("Unique case key. Use a new key after closing a case."),
  ),
};
const profileFlags = {
  group: Flag.String("group").pipe(Flag.withSchema(BotGroup), Flag.optional),
  memory: Flag.String("memory").pipe(Flag.withSchema(BotMemory), Flag.optional),
  ...named,
  goal: Flag.String("goal").pipe(
    Flag.withSchema(BotProfile.fields.goal),
    Flag.withDescription("Task to request on activation."),
  ),
  source: Flag.String("source").pipe(
    Flag.withSchema(key),
    Flag.withDescription("Accepted event source key. Omit for a chat-only profile."),
    Flag.optional,
  ),
  thread: Flag.String("thread").pipe(
    Flag.withSchema(ThreadId),
    Flag.withDescription(
      "Opt in to queueing the goal in this T3 thread when a case opens. Defaults to inbox only.",
    ),
    Flag.optional,
  ),
  threshold: Flag.Int("threshold").pipe(
    Flag.withDescription("Distinct events per episode required to open a case."),
    Flag.withSchema(BotProfile.fields.threshold),
    Flag.optional,
  ),
  windowMinutes: Flag.Int("window-minutes").pipe(
    Flag.withDescription("Rolling window in minutes (1 to 10080)."),
    Flag.withSchema(BotProfile.fields.windowMinutes),
    Flag.optional,
  ),
};
const create = Command.make("create", profileFlags).pipe(
  Command.withDescription("Create a bot with an optional chat and event source."),
  Command.withHandler((flags) =>
    withBots(flags, (bots) =>
      bots
        .create({
          name: flags.name,
          groupName: Option.getOrNull(flags.group),
          memory: Option.getOrNull(flags.memory),
          source: Option.getOrNull(flags.source),
          goal: flags.goal,
          threshold: Option.getOrElse(flags.threshold, () => 1),
          windowMinutes: Option.getOrElse(flags.windowMinutes, () => 10),
          threadId: Option.getOrNull(flags.thread),
        })
        .pipe(Effect.andThen(printJson({ created: flags.name }))),
    ).pipe(report),
  ),
);

const configure = Command.make("configure", {
  ...profileFlags,
  goal: profileFlags.goal.pipe(Flag.optional),
  clearGroup: Flag.Boolean("clear-group").pipe(Flag.withDefault(false)),
  clearMemory: Flag.Boolean("clear-memory").pipe(Flag.withDefault(false)),
  unlink: Flag.Boolean("unlink").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Detach the thread and keep new cases in the local inbox."),
  ),
  stopListening: Flag.Boolean("clear-source").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Remove the event source."),
  ),
}).pipe(
  Command.withDescription(
    "Update a profile. Only group and memory edits preserve partial event counts.",
  ),
  Command.withHandler((flags) =>
    withBots(
      flags,
      Effect.fnUntraced(function* (bots) {
        if (
          (flags.clearGroup && Option.isSome(flags.group)) ||
          (flags.clearMemory && Option.isSome(flags.memory)) ||
          (flags.unlink && Option.isSome(flags.thread)) ||
          (flags.stopListening && Option.isSome(flags.source))
        ) {
          return yield* new ThreadUsageError({ detail: "Cannot set and clear the same field." });
        }
        return yield* bots
          .configure(flags.name, {
            groupName: flags.clearGroup ? null : Option.getOrUndefined(flags.group),
            memory: flags.clearMemory ? null : Option.getOrUndefined(flags.memory),
            goal: Option.getOrUndefined(flags.goal),
            threadId: flags.unlink ? null : Option.getOrUndefined(flags.thread),
            source: flags.stopListening ? null : Option.getOrUndefined(flags.source),
            threshold: Option.getOrUndefined(flags.threshold),
            windowMinutes: Option.getOrUndefined(flags.windowMinutes),
          })
          .pipe(Effect.andThen(printJson({ configured: flags.name })));
      }),
    ).pipe(report),
  ),
);
const queue = Effect.fn("cli.bot.queue")(function* (
  flags: Location,
  input: { threadId: string; message: string; key?: string },
) {
  const result = yield* withThreadTools(
    { baseDir: flags.baseDir, json: true, clientLabel: "t3 bot cli" },
    (tools) =>
      tools.call(
        "t3_thread_send",
        {
          threadId: input.threadId,
          message: input.message,
          mode: "queue",
          ...(input.key ? { clientRequestId: input.key } : {}),
        },
        OrchestratorMcpThreadSendResult,
      ),
  );
  return { status: "sent", delivery: result.delivery, runId: result.runId };
});
const send = Command.make("send", {
  ...named,
  text: Argument.String("message").pipe(Argument.withSchema(BotMessage)),
}).pipe(
  Command.withDescription("Queue a direct message in the linked thread with the bot's goal."),
  Command.withHandler((flags) =>
    withBots(flags, (bots) =>
      bots.message(flags.name, flags.text).pipe(
        Effect.flatMap((input) => queue(flags, input)),
        Effect.flatMap(printJson),
      ),
    ).pipe(report),
  ),
);
const deliver = Effect.fn("cli.bot.deliver")(function* (
  flags: Location,
  bots: Bots.Bots["Service"],
  outcome: Bots.Outcome,
) {
  if (outcome.status !== "sending") return yield* printJson(outcome);
  const result = yield* queue(flags, outcome).pipe(
    Effect.onExit((exit) => bots.finish(outcome, exit._tag === "Success").pipe(Effect.orDie)),
  );
  yield* printJson(result);
});
const signal = Command.make("signal", {
  ...episode,
  source: Flag.String("source").pipe(Flag.withSchema(key)),
  event: Flag.String("event").pipe(
    Flag.withSchema(key),
    Flag.withDescription("Stable event ID, reused on retries."),
  ),
}).pipe(
  Command.withDescription("Record a signal. Only the first threshold crossing opens a case."),
  Command.withHandler((flags) =>
    withBots(flags, (bots) =>
      bots.signal(flags).pipe(Effect.flatMap((outcome) => deliver(flags, bots, outcome))),
    ).pipe(report),
  ),
);
const decodeEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ episode: key, event: key })),
);
const listen = Command.make("listen", {
  ...named,
  source: Flag.String("source").pipe(Flag.withSchema(key)),
}).pipe(
  Command.withDescription(
    "Consume one JSON object per line from stdin with episode and event keys.",
  ),
  Command.withHandler((flags) =>
    withBots(flags, (bots) =>
      Effect.gen(function* () {
        const stdio = yield* Stdio.Stdio;
        yield* stdio.stdin.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => line.trim() !== ""),
          Stream.runForEach(
            Effect.fnUntraced(function* (line) {
              const { episode, event } = yield* decodeEvent(line).pipe(
                Effect.mapError(
                  (cause) =>
                    new ThreadUsageError({
                      detail: "Expected JSON with valid episode and event keys.",
                      cause,
                    }),
                ),
              );
              const outcome = yield* bots.signal({
                name: flags.name,
                source: flags.source,
                episode,
                event,
              });
              yield* deliver(flags, bots, outcome);
            }),
          ),
        );
      }),
    ).pipe(report),
  ),
);
const retry = Command.make("retry", episode).pipe(
  Command.withDescription("Retry a failed delivery after checking the thread."),
  Command.withHandler((flags) =>
    withBots(flags, (bots) =>
      bots
        .retry(flags.name, flags.episode)
        .pipe(Effect.flatMap((outcome) => deliver(flags, bots, outcome))),
    ).pipe(report),
  ),
);
const resolve = Command.make("resolve", episode).pipe(
  Command.withDescription("Close the case and ignore future events for the same episode."),
  Command.withHandler((flags) =>
    withBots(flags, (bots) =>
      bots
        .resolve(flags.name, flags.episode)
        .pipe(Effect.andThen(printJson({ closed: flags.episode }))),
    ).pipe(report),
  ),
);
const list = Command.make("list", location).pipe(
  Command.withDescription("List local bot profiles."),
  Command.withHandler((flags) =>
    withBots(flags, (bots) => bots.list().pipe(Effect.flatMap(printJson))).pipe(report),
  ),
);
const decodeWatchChange = Schema.decodeUnknownEffect(BotWatchChange);
const watch = Command.make("watch", {
  ...named,
  operation: Flag.Literals("operation", ["list", ...BotWatchChange.fields.operation.literals]).pipe(
    Flag.withDefault("list"),
  ),
  server: Flag.String("server").pipe(Flag.optional),
  instruction: Flag.String("instruction").pipe(Flag.optional),
  resource: Flag.String("resource").pipe(Flag.optional),
  semanticRouting: Flag.Boolean("semantic-routing").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Let the configured text provider select a specialist from redacted event previews. Requires --auto-route.",
    ),
  ),
  autoRoute: Flag.Boolean("auto-route").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Route each event to one eligible specialist, otherwise this bot. Requires --resource.",
    ),
  ),
  seconds: Flag.Int("poll-seconds").pipe(
    Flag.optional,
    Flag.withDescription("On save, explicitly allow polling at this interval. Omit for push only."),
  ),
}).pipe(
  Command.withDescription(
    "List or change a local bot's event sources. The server verifies thread access before reading events.",
  ),
  Command.withHandler((flags) =>
    withBots(flags, (bots) =>
      Effect.gen(function* () {
        const bot = yield* bots.get(flags.name);
        if (flags.operation !== "list") {
          const input = yield* decodeWatchChange({
            operation: flags.operation,
            autoRoute: flags.autoRoute,
            semanticRouting: flags.semanticRouting,
            name: flags.name,
            threadId: bot.threadId,
            server: Option.getOrUndefined(flags.server),
            ...(Option.isSome(flags.instruction) ? { instruction: flags.instruction.value } : {}),
            ...(Option.isSome(flags.resource) ? { resource: flags.resource.value } : {}),
            ...(Option.isSome(flags.seconds)
              ? { pollIntervalSeconds: flags.seconds.value, polling: true }
              : {}),
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ThreadUsageError({
                  cause,
                  detail: "Choose a bot with a chat, a server and valid watch settings.",
                }),
            ),
          );
          const changed = yield* bots.atDestination(input.name, input.threadId, () =>
            bots.watches.change(input),
          );
          if (!changed)
            return yield* new ThreadUsageError({
              detail:
                "Check the watch and operation. Automatic routing requires a dedicated chat and a resource without another coordinator.",
            });
        }
        yield* printJson(yield* bots.watches.list(flags.name));
      }),
    ).pipe(report),
  ),
);
const inbox = Command.make("inbox", location).pipe(
  Command.withDescription("List open cases and delivery status."),
  Command.withHandler((flags) =>
    withBots(flags, (bots) => bots.inbox().pipe(Effect.flatMap(printJson))).pipe(report),
  ),
);
const setPaused = (paused: boolean) =>
  Command.make(paused ? "pause" : "resume", named).pipe(
    Command.withDescription(
      paused ? "Ignore new signals for this bot." : "Accept new signals again.",
    ),
    Command.withHandler((flags) =>
      withBots(flags, (bots) =>
        bots
          .setPaused(flags.name, paused)
          .pipe(Effect.andThen(printJson({ name: flags.name, paused }))),
      ).pipe(report),
    ),
  );
const remove = Command.make("delete", named).pipe(
  Command.withDescription("Delete a bot and its local cases. Keep the T3 thread."),
  Command.withHandler((flags) =>
    withBots(flags, (bots) =>
      bots.remove(flags.name).pipe(Effect.andThen(printJson({ deleted: flags.name }))),
    ).pipe(report),
  ),
);
export const botCommand = Command.make("bot").pipe(
  Command.withDescription("Manage event-driven bots on this host. Output is JSON."),
  Command.withSubcommands([
    create,
    configure,
    send,
    list,
    signal,
    listen,
    watch,
    inbox,
    resolve,
    retry,
    setPaused(true),
    setPaused(false),
    remove,
  ]),
);
