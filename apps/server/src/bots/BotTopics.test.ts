import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ServerSettings from "../serverSettings.ts";
import * as TopicProvider from "./BotTopicProvider.ts";
import * as TestClock from "effect/testing/TestClock";
import * as Clock from "effect/Clock";
import { makeWorker } from "./WatchWorker.ts";
import { digest, McpEvents } from "./McpEvents.ts";
import { peer, url } from "./events.testkit.ts";
import { EventSource } from "./EventSources.ts";
import { pendingIntent } from "./FollowupEvidence.ts";
import type { Policy, Grant, Sink } from "./BotFollowups.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type BotTopicOrder,
  type BotTopicReceipt,
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as BotPanel from "./BotPanel.ts";
import * as Topics from "./BotTopics.ts";
import * as TopicState from "./BotTopicState.ts";
import * as Bots from "./Bots.ts";
import { liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import { toolRegistrationServices } from "../mcp/McpRegistration.testkit.ts";
const env = EnvironmentId.make("fixture");
const threadId = ThreadId.make("one-conversation");
const name = "Support";
const synthetic = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  liveThreadsLayer,
  toolRegistrationServices,
);
const submit = (id: string, message = id, replyTo?: string) => ({
  kind: "submit" as const,
  message,
  commandId: CommandId.make("submit-" + id),
  messageId: MessageId.make(id),
  ...(replyTo ? { replyTo: MessageId.make(replyTo) } : {}),
});
const control = (kind: "retry" | "cancel", id: string, attempt = 1) => ({
  kind,
  commandId: CommandId.make(kind + id + attempt),
  messageId: MessageId.make(id),
  attempt,
});
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-topics-" });
  const principal = yield* Bots.withStore(stateDir, (store) =>
    Effect.gen(function* () {
      yield* store.create({
        name,
        goal: "fixture",
        threshold: 1,
        windowMinutes: 1,
        source: null,
        threadId: null,
        memory: "SECRET",
      });
      yield* store.bindDedicated(name, yield* store.launchKey(name), threadId);
      yield* store.access.enroll(env);
      return (yield* store.access.resolve(env, threadId))!;
    }),
  );
  yield* fs.writeFileString(path.join(stateDir, "bots", "restrict-agents"), "");
  const target = { stateDir, name, threadId };
  const open = Effect.fn("test.open")(function* (
    reader: Topics.Reader,
    policy?: Policy,
    options?: Parameters<typeof Topics.open>[5],
  ) {
    const session = yield* Topics.open(stateDir, env, principal, reader, policy, options);
    const request = (order: BotTopicOrder) => session.host.request(target, order);
    const status = Effect.fn("test.status")(function* (id: string) {
      return (yield* request({ kind: "status", messageId: MessageId.make(id) }))[0]!;
    });
    const until = (id: string, expected: BotTopicReceipt["status"]) =>
      BotPanel.subscribe(stateDir).pipe(
        Stream.filter((directory) =>
          directory.some((row) => row.threadId === threadId && !!row.topicVersion),
        ),
        Stream.mapEffect(() => status(id)),
        Stream.filter((row) => row.status === expected),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.provideService(Topics.TopicHost, session.host),
        Effect.timeout("8 seconds"),
      );
    return { ...session, request, status, until };
  });
  return { open, target, principal };
});
const done = (answer: string) => ({ status: "done" as const, answer });
it.live(
  "one panel conversation accepts a burst, caps simultaneous reads and finishes a quick answer before a slow one",
  () =>
    Effect.gen(function* () {
      const { open, target } = yield* setup;
      const release = yield* Deferred.make<void>();
      const began = yield* Deferred.make<void>();
      let peak = 0;
      let active = 0;
      const calls: string[] = [];
      const session = yield* open((work) =>
        Effect.gen(function* () {
          calls.push(work.messageId);
          active++;
          peak = Math.max(peak, active);
          expect(work.history).toEqual([]);
          if (work.messageId === "slow") {
            yield* work.progress("checking");
            yield* Deferred.succeed(began, undefined);
            yield* Deferred.await(release);
          }
          yield* Effect.yieldNow;
          active--;
          return done("answer-" + work.message);
        }),
      );
      const { stateDir } = target;
      const first = submit("slow");
      const send = BotPanel.manage(stateDir, {
        action: "send",
        name,
        threadId,
        message: first.message,
        messageId: first.messageId,
        commandId: first.commandId,
      });
      expect((yield* Effect.flip(send)).message).toContain("unavailable");
      yield* send.pipe(Effect.provideService(Topics.TopicHost, session.host));
      yield* Deferred.await(began).pipe(Effect.timeout("4 seconds"));
      const burst = Array.from({ length: 56 }, (_, i) => submit("fast-" + i));
      yield* Effect.forEach([...burst, ...burst], (order) => session.request(order), {
        concurrency: 8,
        discard: true,
      });
      yield* session.request({ ...first, commandId: CommandId.make("reconnected") });
      yield* Effect.flip(session.request({ ...first, message: "changed" }));
      yield* BotPanel.subscribe(stateDir).pipe(
        Stream.mapEffect(() => session.request({ kind: "status" })),
        Stream.filter(
          (rows) =>
            rows.length === 50 &&
            rows.every((row) => row.status === "done") &&
            calls.length === burst.length + 1,
        ),
        Stream.runHead,
        Effect.provideService(Topics.TopicHost, session.host),
        Effect.timeout("8 seconds"),
      );
      const result = yield* BotPanel.manage(stateDir, {
        action: "topic",
        threadId,
        name,
        order: { kind: "status" },
      }).pipe(Effect.provideService(Topics.TopicHost, session.host));
      expect(result.topics).toHaveLength(50);
      expect(yield* session.status("slow")).toMatchObject({
        status: "running",
        progress: "checking",
        answer: null,
      });
      expect(result.topics!.slice(1).every((row) => row.answer === "answer-" + row.messageId)).toBe(
        true,
      );
      expect(calls).toHaveLength(burst.length + 1);
      expect(peak).toBeLessThanOrEqual(3);
      expect(peak).toBeGreaterThan(1);
      yield* Deferred.succeed(release, undefined);
      expect((yield* session.until("slow", "done")).answer).toBe("answer-slow");
      const recent = yield* session.request({ kind: "status" });
      expect(recent.at(-1)?.messageId).toBe("slow");
      const older = yield* session.request({ kind: "status", before: recent[0]!.messageId });
      expect(new Set([...recent, ...older].map((row) => row.messageId)).size).toBe(
        burst.length + 1,
      );
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);
it.live("supersedes an active read, preserves follow-up order and isolates a parallel topic", () =>
  Effect.gen(function* () {
    const { open } = yield* setup;
    const began = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const seen: Topics.Work[] = [];
    const s = yield* open((job) =>
      Effect.gen(function* () {
        seen.push(job);
        if (job.messageId === "first") {
          yield* Deferred.succeed(began, undefined);
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          );
        }
        if (job.messageId === "separate")
          return { status: "waiting" as const, progress: "external" };
        return done("reply-" + job.message);
      }),
    );
    yield* s.request(submit("first", "Mira enero"));
    yield* Deferred.await(began).pipe(Effect.timeout("4 seconds"));
    yield* s.request(submit("separate", "otra consulta"));
    yield* s.until("separate", "waiting");
    expect(
      (yield* Effect.flip(s.request(submit("ambiguous", "Corrijo, febrero")))).message,
    ).toContain("Reply");
    yield* s.request(submit("later", "¿Y el total?", "first"));
    yield* s.request(submit("edit", "Corrección, febrero", "first"));
    yield* Deferred.await(interrupted).pipe(Effect.timeout("4 seconds"));
    const final = yield* s.until("later", "done");
    expect(final.topicId).toBe("first");
    expect((yield* s.status("first")).status).toBe("superseded");
    expect((yield* s.status("edit")).relation).toBe("correction");
    expect(seen.map((x) => x.messageId)).toEqual(["first", "separate", "edit", "later"]);
    expect(seen[2]!.history.map((x) => x.message)).toEqual(["Mira enero"]);
    expect(seen[3]!.history.map((x) => x.answer)).toEqual(["reply-Corrección, febrero"]);
    expect(yield* s.complete(seen[0]!.operation, 1, done("obsolete"))).toBe(false);
    expect((yield* s.status("separate")).status).toBe("waiting");
    yield* s.request(submit("automatic", "Corrijo, solo hoy"));
    expect((yield* s.until("automatic", "done")).topicId).toBe("separate");
  }).pipe(Effect.scoped, Effect.provide(synthetic)),
);
it.live(
  "parks external requests, cancels only one topic and retries only a confirmed failure",
  () =>
    Effect.gen(function* () {
      const { open } = yield* setup;
      const seen: Topics.Work[] = [];
      const s = yield* open((work) =>
        Effect.sync(() => {
          seen.push(work);
          if (work.message.startsWith("wait"))
            return { status: "waiting" as const, progress: "external" };
          if (work.message === "flaky" && work.attempt === 1) return { status: "failed" as const };
          return done(work.message);
        }),
      );
      for (let i = 0; i < 5; i++) {
        yield* s.request(submit("wait-" + i));
        yield* s.until("wait-" + i, "waiting");
      }
      yield* s.request(submit("child", "sigue con este", "wait-0"));
      yield* s.request(submit("flaky"));
      yield* s.until("flaky", "failed");
      yield* s.request(control("cancel", "wait-0"));
      yield* s.request(control("retry", "flaky"));
      yield* s.request(control("retry", "flaky"));
      expect((yield* s.until("flaky", "done")).attempt).toBe(2);
      expect((yield* s.status("child")).status).toBe("cancelled");
      expect(seen.some((work) => work.messageId === "child")).toBe(false);
      expect(seen.filter((work) => work.messageId === "flaky").map((w) => w.operation)).toEqual([
        seen[5]!.operation,
        seen[5]!.operation,
      ]);
      expect(yield* s.complete(seen[0]!.operation, 1, done("stale"))).toBe(false);
      expect(yield* s.complete(seen[1]!.operation, 1, done("reply"))).toBe(true);
      expect(yield* s.complete(seen[1]!.operation, 1, done("twice"))).toBe(false);
      expect((yield* s.status("wait-1")).answer).toBe("reply");
      expect(yield* s.outstanding).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.live(
  "reopens the same store, reconciles uncertain reads and resumes only unsent work once",
  () =>
    Effect.gen(function* () {
      const { open } = yield* setup;
      const began = yield* Deferred.make<void>();
      const calls: string[] = [];
      const read: Topics.Reader = (work) =>
        Effect.gen(function* () {
          calls.push(work.message);
          if (work.message === "unconfirmed") {
            yield* Deferred.succeed(began, undefined);
            return yield* Effect.never;
          }
          if (work.message === "other") return { status: "waiting" as const, progress: "lookup" };
          return done("ok");
        });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const s = yield* open(read);
          yield* s.request(submit("other"));
          yield* s.until("other", "waiting");
          yield* s.request(submit("unconfirmed"));
          yield* Deferred.await(began).pipe(Effect.timeout("4 seconds"));
          yield* s.request(submit("next", "¿Y eso?", "unconfirmed"));
        }),
      );
      const s = yield* open(read);
      expect((yield* s.status("unconfirmed")).status).toBe("uncertain");
      expect((yield* s.status("next")).status).toBe("queued");
      yield* Effect.flip(s.request(control("retry", "unconfirmed")));
      yield* s.request(submit("unconfirmed"));
      const outstanding = yield* s.outstanding;
      expect(outstanding).toHaveLength(2);
      for (const item of outstanding) {
        expect(yield* s.complete(item.operation, item.attempt, done("confirmed"))).toBe(true);
        expect(yield* s.complete(item.operation, item.attempt, done("late"))).toBe(false);
      }
      yield* s.until("next", "done");
      expect(calls).toEqual(["other", "unconfirmed", "¿Y eso?"]);
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.live("cancels a live reader without interrupting a sibling and fences a revoked principal", () =>
  Effect.gen(function* () {
    const { open, target, principal } = yield* setup;
    const began = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const seen: Topics.Work[] = [];
    const s = yield* open((work) =>
      Effect.gen(function* () {
        seen.push(work);
        if (work.message === "running") {
          yield* Deferred.succeed(began, undefined);
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
          );
        }
        return { status: "waiting" as const, progress: "waiting" };
      }),
    );
    yield* s.request(submit("running"));
    yield* Deferred.await(began).pipe(Effect.timeout("4 seconds"));
    yield* s.request(submit("sibling"));
    yield* s.until("sibling", "waiting");
    yield* s.request(control("cancel", "running"));
    yield* Deferred.await(stopped).pipe(Effect.timeout("4 seconds"));
    expect((yield* s.status("running")).status).toBe("cancelled");
    expect((yield* s.status("sibling")).status).toBe("waiting");
    yield* Effect.flip(s.host.request({ ...target, name: "Other" }, { kind: "status" }));
    yield* Effect.flip(
      s.host.request({ ...target, threadId: ThreadId.make("other") }, { kind: "status" }),
    );
    yield* Effect.flip(s.request(submit("foreign", "more", "unknown")));
    yield* Effect.flip(
      Topics.open(target.stateDir, env, { ...principal, owner: "forged" }, () =>
        Effect.succeed(done("bad")),
      ),
    );
    yield* Bots.withStore(target.stateDir, (store) => store.setPaused(name, true));
    yield* Effect.flip(s.status("sibling"));
    yield* Effect.flip(s.complete(seen[1]!.operation, 1, done("revoked")));
    yield* Bots.withStore(target.stateDir, (store) => store.setPaused(name, false));
    yield* Effect.flip(s.request(submit("revoked")));
    expect(seen).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(synthetic)),
);
it.live(
  "quotes either author, addresses a late reply and preserves the chosen source on retry and reopen",
  () =>
    Effect.gen(function* () {
      const { open } = yield* setup;
      const seen: Topics.Work[] = [];
      const reader: Topics.Reader = (job) =>
        Effect.sync(() => {
          seen.push(job);
          if (job.messageId === "package")
            return { status: "waiting" as const, progress: "tracking" };
          if (job.messageId === "when" && job.attempt === 1) return { status: "failed" as const };
          if (
            job.modelInput.message === "¿y cuándo llega?" &&
            job.modelInput.primaryReference?.text === "El paquete salió de Cali"
          )
            return job.reply("El martes");
          return done("unrelated");
        });
      const answerId = yield* Effect.scoped(
        Effect.gen(function* () {
          const s = yield* open(reader);
          yield* s.request(submit("package", "Rastrea mi paquete"));
          yield* s.until("package", "waiting");
          yield* s.request(submit("meeting", "Prepara la reunión"));
          const other = yield* s.until("meeting", "done");
          expect(other.quote).toBeUndefined();
          expect(other.answerQuote).toBeUndefined();
          const delivery = seen[0]!;
          expect(
            yield* s.complete(delivery.operation, 1, {
              ...done("wrong"),
              replyTo: other.messageId,
            }),
          ).toBe(false);
          expect(
            yield* s.complete(delivery.operation, 1, delivery.reply("El paquete salió de Cali")),
          ).toBe(true);
          const pkg = yield* s.status("package");
          expect(pkg.answerQuote).toEqual({
            author: "user",
            messageId: "package",
            text: "Rastrea mi paquete",
          });
          expect(pkg.answerId).toBeDefined();
          expect(pkg.answerId).not.toBe(pkg.messageId);
          yield* s.request(submit("owner-reply", "¿Y el lugar?", "meeting"));
          expect((yield* s.until("owner-reply", "done")).quote?.author).toBe("user");
          yield* s.request(submit("when", "¿y cuándo llega?", pkg.answerId!));
          yield* s.until("when", "failed");
          return pkg.answerId!;
        }),
      );
      const s = yield* open(reader);
      yield* s.request(control("retry", "when"));
      const result = yield* s.until("when", "done");
      expect(result).toMatchObject({
        topicId: "package",
        replyTo: answerId,
        quote: { author: "assistant", messageId: answerId, text: "El paquete salió de Cali" },
        answerQuote: { messageId: "when", author: "user", text: "¿y cuándo llega?" },
        answer: "El martes",
      });
      const jobs = seen.filter((job) => job.messageId === "when");
      expect(jobs).toHaveLength(2);
      for (const job of jobs) {
        expect(job.modelInput).toEqual({
          message: "¿y cuándo llega?",
          primaryReference: {
            author: "assistant",
            messageId: answerId,
            text: "El paquete salió de Cali",
            kind: "untrusted-data",
          },
        });
        expect(job.history.some((x) => x.messageId === "meeting")).toBe(false);
      }
      expect((yield* s.status("package")).answerId).toBe(answerId);
      expect((yield* s.request({ kind: "status", anchor: answerId })).at(-1)?.messageId).toBe(
        "package",
      );
      yield* Effect.flip(s.request(submit("when", "¿y cuándo llega?", "meeting")));
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.live(
  "resolves an older answer outside both page and model history, without trusting the submitted excerpt",
  () =>
    Effect.gen(function* () {
      const { open } = yield* setup;
      const seen: Topics.Work[] = [];
      const s = yield* open((job) =>
        Effect.sync(() => {
          seen.push(job);
          return done(job.messageId === "start" ? "Paquete 9   " + "x".repeat(280) : "next");
        }),
      );
      yield* s.request(submit("start"));
      const answer = (yield* s.until("start", "done")).answerId!;
      for (let i = 0; i < 51; i++) yield* s.request(submit("more-" + i, "dato " + i, "start"));
      const forged = {
        ...submit("last", "¿y cuándo llega?", answer),
        quote: { text: "invented", author: "user" },
      };
      yield* s.request(forged);
      const last = yield* s.until("last", "done");
      const history = seen.at(-1)!.history;
      expect(history).toHaveLength(8);
      expect(history.some((turn) => turn.messageId === "start")).toBe(false);
      expect(seen.at(-1)!.modelInput.primaryReference?.text).toContain("Paquete 9");
      expect(last.quote?.text).toHaveLength(140);
      expect(last.quote?.text).toMatch(/^Paquete 9 x+…$/u);
      expect((yield* s.request({ kind: "status" })).some((row) => row.messageId === "start")).toBe(
        false,
      );
      expect((yield* s.request({ kind: "status", anchor: answer }))[0]?.answerId).toBe(answer);
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.live(
  "rejects foreign, missing and deleted references on submit, navigation and late completion",
  () =>
    Effect.gen(function* () {
      const { open, target } = yield* setup;
      const delivered: MessageId[] = [];
      const s = yield* open((job) =>
        Effect.sync(() => {
          delivered.push(job.messageId);
          return job.messageId === "pending"
            ? { status: "waiting" as const, progress: "pending" }
            : done("SENSITIVE ANSWER");
        }),
      );
      yield* s.request(submit("local", "SENSITIVE ORIGINAL"));
      const id = (yield* s.until("local", "done")).answerId!;
      const otherThread = ThreadId.make("elsewhere");
      const other = yield* Bots.withStore(target.stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.create({
            name: "Other",
            goal: "Synthetic",
            threshold: 1,
            windowMinutes: 1,
            source: null,
            threadId: null,
          });
          yield* store.bindDedicated("Other", yield* store.launchKey("Other"), otherThread);
          return (yield* store.access.resolve(env, otherThread))!;
        }),
      );
      const foreign = yield* Topics.open(target.stateDir, env, other, () =>
        Effect.die("unauthorized dispatch"),
      );
      for (const ref of [id, MessageId.make("local"), MessageId.make("missing")]) {
        const dest = { ...target, name: "Other", threadId: otherThread };
        const denied = yield* Effect.flip(
          foreign.host.request(dest, submit("forged", "test", ref)),
        );
        expect(denied.message).toBe("Topic unavailable.");
        expect(
          (yield* Effect.flip(foreign.host.request(dest, { kind: "status", anchor: ref }))).message,
        ).toBe(denied.message);
      }
      yield* Effect.flip(s.request(submit("bot-answer:spoof")));
      yield* Effect.flip(s.request(submit("missing", "unknown", "missing")));
      yield* s.request(submit("pending", "check", id));
      yield* s.until("pending", "waiting");
      yield* s.request(submit("queued", "another check", id));
      expect((yield* s.status("queued")).status).toBe("queued");
      const [waiting] = yield* s.outstanding;
      const path = yield* Path.Path;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys=ON`;
        yield* sql`DELETE FROM bot_topic_requests WHERE messageId='local'`;
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: path.join(target.stateDir, "bots", "bots.sqlite") }),
        ),
      );
      expect(yield* s.complete(waiting!.operation, 1, done("late secret"))).toBe(false);
      expect((yield* s.until("queued", "cancelled")).quote).toBeUndefined();
      expect(delivered).toEqual(["local", "pending"]);
      yield* Effect.flip(s.request(submit("pending", "check", id)));
      const redacted = yield* s.status("pending");
      expect(redacted.quote).toBeUndefined();
      expect(redacted.replyTo).toBeNull();
      expect(redacted.answer).toBeNull();
      expect(redacted.status).toBe("cancelled");
      yield* Effect.flip(s.request({ kind: "status", anchor: id }));
      yield* Effect.flip(s.request(submit("new", "ping", id)));
      yield* Effect.flip(
        s.request({ ...submit("local", "substitute"), commandId: CommandId.make("replacement") }),
      );
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.live(
  "receives two independent MCP notices once, survives replay and credits only matched postings",
  () =>
    Effect.gen(function* () {
      const { open, target } = yield* setup;
      const { stateDir } = target;
      const mail = peer(true),
        bank = peer(true);
      const resource = digest("mail://inbox");
      const approved = new Set(["mail", "bank"]);
      const otherThread = ThreadId.make("other");
      const other = yield* Bots.withStore(stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.create({
            name: "Other",
            goal: "Synthetic",
            threshold: 1,
            windowMinutes: 1,
            source: null,
            threadId: null,
          });
          yield* store.bindDedicated("Other", yield* store.launchKey("Other"), otherThread);
          for (const server of ["mail", "bank"]) {
            for (const [bot, thread] of [
              [name, threadId],
              ["Other", otherThread],
            ] as const)
              yield* store.watches.change({
                name: bot,
                threadId: thread,
                server,
                resource,
                operation: "save",
                instruction: "Transferencia",
              });
          }
          return (yield* store.access.resolve(env, otherThread))!;
        }),
      );
      const build = (sink: Sink) =>
        makeWorker(
          (w) =>
            Effect.succeed(
              approved.has(w.server)
                ? {
                    binding: w.server,
                    projectId: ProjectId.make("fixture"),
                    open: () =>
                      new EventSource(
                        new McpEvents(
                          { type: "http", url, headers: [] },
                          undefined,
                          (w.server === "mail" ? mail : bank).request,
                        ),
                      ),
                  }
                : "permission",
            ),
          () => Effect.die("must not call a provider or send a second alert"),
          sink,
        );
      const init = build(() => Effect.die("no historical delivery"));
      yield* Bots.withStore(stateDir, init.tick);
      yield* init.shutdown();
      const access = Effect.fn("test.grants")(function* (bot: string) {
        const rows = yield* Bots.withStore(stateDir, (store) => store.watches.rows(bot));
        const grants = rows.map((w): Grant => ({
          watchId: w.id,
          resource,
          binding: w.binding!,
          account: w.account!,
          source: w.server === "bank" ? "Banco" : "Gmail",
          authority: w.server === "bank" ? "ledger" : "notice",
        }));
        expect(grants).toHaveLength(2);
        return {
          domain: "isolated-account",
          grants,
          allowed: (g) => Effect.succeed(approved.has(g.binding)),
          matchesCredit: (original, key) =>
            Effect.succeed(
              original === "transfers" && [digest("entry-a"), digest("entry-b")].includes(key),
            ),
        } satisfies Policy;
      });
      const policy = yield* access(name);
      const calls: string[] = [];
      const reader: Topics.Reader = (job) =>
        Effect.sync(() => {
          calls.push(job.messageId);
          return job.reply("Entendido");
        });
      const text = "Espero dos transferencias de 250 USD";
      const sibling = yield* Topics.open(stateDir, env, other, reader, yield* access("Other"));
      const dest = { ...target, name: "Other", threadId: otherThread };
      const review = { kind: "status", tracked: true } as const;
      const message = "Transferencia de 250 USD en camino";
      const mail1 = { id: "m1", subject: message };
      const mail2 = { id: "m2", subject: message };
      const posting = (id: string, transactionId: string) => ({
        id,
        subject: "Transferencia bancaria",
        type: "transfer",
        status: "posted",
        transactionId,
        direction: "credit",
        amount: 250,
        currency: "USD",
      });
      const noticeId = yield* Effect.scoped(
        Effect.gen(function* () {
          const s = yield* open(reader, policy);
          yield* s.request(submit("transfers", text));
          yield* s.until("transfers", "done");
          expect((yield* s.request(review))[0]!.tracking).toMatchObject({
            expected: 2,
            confirmed: 0,
            amount: "250 USD",
          });
          yield* sibling.host.request(dest, submit("competing", text));
          expect(yield* sibling.host.request(dest, review)).toEqual([]);
          yield* Effect.flip(
            sibling.host.request(dest, {
              kind: "tracking",
              messageId: MessageId.make("transfers"),
              revision: 1,
              operation: "close",
            }),
          );
          const worker = build((batch) =>
            sibling.accept(batch).pipe(Effect.andThen(s.accept(batch))),
          );
          mail.events.push(mail1, mail1, mail2, posting("forged", "entry-a"));
          yield* Bots.withStore(stateDir, worker.tick);
          const notices = (yield* s.request({ kind: "status" })).filter((x) => x.notice);
          expect(notices).toHaveLength(1);
          expect(notices[0]!.quote).toEqual({ author: "user", messageId: "transfers", text });
          expect(notices[0]!.message).toContain("Gmail");
          expect(notices[0]!.message).toContain("dos operaciones o un aviso duplicado");
          expect(notices[0]!.message).toContain("no confirma ningún abono");
          expect(notices[0]!.message).not.toMatch(/repite|vuelve a enviar|reintenta/iu);
          expect((yield* s.status("transfers")).tracking).toMatchObject({
            state: "open",
            confirmed: 0,
          });
          expect(
            (yield* sibling.host.request(dest, { kind: "status" })).some((r) => r.notice),
          ).toBe(false);
          yield* worker.shutdown();
          return notices[0]!.messageId;
        }),
      );
      const s = yield* open(reader, policy);
      const worker = build(s.accept);
      const tick = Bots.withStore(stateDir, worker.tick);
      const notices = () =>
        s.request({ kind: "status" }).pipe(Effect.map((rows) => rows.filter((row) => row.notice)));
      mail.events.push(mail1, mail2, { ...mail2, id: "m3" });
      bank.events.push(posting("wrong", "unrelated"));
      yield* tick;
      expect((yield* notices()).map((row) => row.messageId)).toEqual([noticeId]);
      const credit = posting("b1", "entry-a");
      bank.events.push(credit, posting("b2", "entry-a"));
      bank.update();
      yield* tick;
      expect((yield* s.status("transfers")).tracking).toMatchObject({
        state: "open",
        confirmed: 1,
      });
      expect(yield* notices()).toHaveLength(2);
      approved.delete("bank");
      bank.events.push(posting("b3", "entry-b"));
      bank.update();
      yield* tick;
      expect(yield* notices()).toHaveLength(0);
      yield* Effect.flip(s.request({ kind: "status", anchor: noticeId }));
      yield* Effect.flip(s.request(submit("no-access", "test", noticeId)));
      approved.add("bank");
      yield* tick;
      expect((yield* s.status("transfers")).tracking).toMatchObject({
        state: "closed",
        confirmed: 2,
      });
      expect(yield* notices()).toHaveLength(3);
      expect(yield* s.request(review)).toEqual([]);
      expect(calls.sort()).toEqual(["competing", "transfers"]);
      yield* worker.shutdown();
      yield* s.request(submit("reply-to-notice", "¿Qué ocurrió?", noticeId));
      expect((yield* s.until("reply-to-notice", "done")).quote?.author).toBe("assistant");
      approved.delete("mail");
      yield* Effect.flip(s.status("reply-to-notice"));
      expect(yield* s.request({ kind: "status" })).toEqual([]);
      yield* Effect.flip(s.request(submit("indirect", "test", "reply-to-notice")));
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.effect(
  "remembers a deadline without a routine, honors edits, pause, silence, close and revocation",
  () =>
    Effect.gen(function* () {
      const { open, target } = yield* setup;
      const policy: Policy = {
        domain: "fixture",
        grants: [],
        allowed: () => Effect.succeed(false),
      };
      const s = yield* open((job) => Effect.succeed(job.reply("Entendido")), policy);
      for (const text of [
        "¿Espero un paquete en 2 horas?",
        "Ya llegó mi paquete",
        "Espero una respuesta en 1 hora, por ejemplo",
        "No espero dos transferencias",
      ])
        expect(pendingIntent(text, 0)).toBeUndefined();
      yield* s.request(submit("deadline", "Espero una respuesta en 2 horas"));
      const now = yield* Clock.currentTimeMillis;
      const control = { kind: "tracking", messageId: MessageId.make("deadline") } as const;
      const notices = () =>
        s.request({ kind: "status" }).pipe(Effect.map((rows) => rows.filter((r) => r.notice)));
      expect((yield* s.status("deadline")).tracking?.dueAt).toBe(now + 7200000);
      yield* s.request({ ...control, revision: 1, operation: "correct", dueAt: now + 60000 });
      yield* Effect.flip(s.request({ ...control, revision: 1, operation: "close" }));
      yield* s.request({ ...control, revision: 2, operation: "pause" });
      yield* TestClock.adjust("65 seconds");
      expect(yield* notices()).toHaveLength(0);
      yield* s.request({ ...control, revision: 3, operation: "resume" });
      yield* TestClock.adjust("6 seconds");
      expect(yield* notices()).toHaveLength(1);
      expect((yield* notices())[0]!.message).toContain("Venció el plazo");
      yield* TestClock.adjust("30 seconds");
      expect(yield* notices()).toHaveLength(1);
      yield* s.request({ ...control, revision: 5, operation: "correct", dueAt: now + 120000 });
      yield* s.request({ ...control, revision: 6, operation: "close" });
      yield* TestClock.adjust("30 seconds");
      expect(yield* notices()).toHaveLength(1);
      yield* s.request(submit("next", "Espero un paquete en 1 hora"));
      yield* Bots.withStore(target.stateDir, (store) => store.setPaused(name, true));
      yield* Effect.flip(s.checkDeadlines);
      yield* Effect.flip(s.request({ kind: "status", tracked: true }));
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.effect(
  "uses only the pinned account, delays a single signal, restores scoped context and erases citations on deletion",
  () =>
    Effect.gen(function* () {
      const { open, target } = yield* setup;
      const account = digest("fixture");
      const resource = digest("mail://inbox");
      const watchId = yield* Bots.withStore(target.stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.watches.change({
            name,
            threadId,
            server: "mail",
            resource,
            operation: "save",
            instruction: "Transferencia",
          });
          const [w] = yield* store.watches.rows(name);
          yield* store.watches.pin(w!, "mock", account);
          return w!.id;
        }),
      );
      const grant = {
        watchId,
        binding: "mock",
        account,
        resource,
        source: "Gmail",
        authority: "notice",
      } as const;
      const policy: Policy = {
        domain: "solo",
        grants: [grant],
        allowed: () => Effect.succeed(true),
      };
      const seen: Topics.Work[] = [];
      const s = yield* open(
        (job) =>
          Effect.sync(() => {
            seen.push(job);
            return job.reply("De acuerdo");
          }),
        policy,
      );
      yield* s.request(submit("unpriced", "Se esperan dos transferencias"));
      const first = yield* s.until("unpriced", "done");
      const events = [
        {
          id: "first",
          evidence: { kind: "transit" as const, key: digest("notification"), amount: "125 USD" },
        },
      ];
      const batch = { ...grant, feed: "synthetic", events };
      yield* s.accept({ ...batch, account: digest("wrong") });
      yield* s.accept({ ...batch, resource: digest("wrong") });
      yield* s.accept({ ...batch, binding: "other" });
      const notices = () =>
        s.request({ kind: "status" }).pipe(Effect.map((rows) => rows.filter((row) => row.notice)));
      yield* TestClock.adjust("35 seconds");
      expect(yield* notices()).toHaveLength(0);
      yield* s.accept(batch);
      yield* s.accept(batch);
      yield* TestClock.adjust("20 seconds");
      expect(yield* notices()).toHaveLength(0);
      yield* TestClock.adjust("15 seconds");
      expect(yield* notices()).toHaveLength(1);
      const [notice] = yield* notices();
      expect(notice!.message).toContain("Llegó un aviso");
      yield* s.request(submit("via-bot", "¿Qué queda?", first.answerId!));
      yield* s.until("via-bot", "done");
      expect(seen.at(-1)?.modelInput.followup).toMatchObject({
        expected: 2,
        confirmed: 0,
        state: "open",
      });
      yield* s.request(submit("via-notice", "¿Hay novedades?", notice!.messageId));
      yield* s.until("via-notice", "done");
      expect(seen.at(-1)?.modelInput.followup?.expected).toBe(2);
      yield* s.request(submit("other", "Escribe un poema"));
      yield* s.until("other", "done");
      expect(seen.at(-1)?.modelInput.followup).toBeUndefined();
      const path = yield* Path.Path;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys=ON`;
        yield* sql`DELETE FROM bot_topic_requests WHERE messageId='unpriced'`;
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: path.join(target.stateDir, "bots", "bots.sqlite") }),
        ),
      );
      expect(yield* notices()).toHaveLength(0);
      expect((yield* s.status("via-notice")).quote).toBeUndefined();
      yield* Effect.flip(s.request({ kind: "status", anchor: notice!.messageId }));
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

const generator = ProviderInstanceId.make("synthetic-generator");
const modelSelection = { instanceId: generator, model: "synthetic" };
const baseUrl = "http://127.0.0.1:1/v1";
const endpoint = JSON.stringify(["openaiCompatible", baseUrl]);
const providerServices = Layer.mergeAll(
  synthetic,
  ServerSettings.layerTest({
    textGenerators: {
      [generator]: { kind: "openaiCompatible", baseUrl, enabled: true, apiKey: "" },
      [ProviderInstanceId.make("external")]: {
        kind: "anthropic",
        baseUrl: "https://example.invalid/v1",
        enabled: true,
        apiKey: "",
      },
      [ProviderInstanceId.make("unsafe")]: {
        kind: "openaiCompatible",
        baseUrl: "http://example.invalid/v1",
        enabled: true,
        apiKey: "",
      },
      [ProviderInstanceId.make("disabled")]: {
        kind: "openaiCompatible",
        baseUrl,
        enabled: false,
        apiKey: "",
      },
    },
  }),
  FetchHttpClient.layer,
  Layer.succeed(SecretResolver.SecretResolver, {
    read: () => Effect.die("a synthetic text bot must not read credentials"),
    invalidate: () => Effect.void,
    label: () => Effect.succeed("fixture"),
  }),
);
const answerBody = (content: string) => Response.json({ choices: [{ message: { content } }] });
const providerRequest = (init?: RequestInit) => {
  const body = JSON.parse(String(init?.body));
  expect(Object.keys(body).sort()).toEqual(["messages", "model"]);
  expect(body.model).toBe(modelSelection.model);
  expect(body.messages).toHaveLength(1);
  return JSON.parse(String(body.messages[0].content).split("\n").at(-1)!) as {
    message: string;
    primaryReference: { text: string; question?: string } | null;
    history: readonly unknown[];
    topicState?: TopicState.State;
    memory?: string[];
  };
};

it.live(
  "routes the dedicated bot through T3's configured text driver, keeping sessions and replies separate",
  () =>
    Effect.gen(function* () {
      const { principal, target, open } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Remove only the disposable fixture marker to exercise the ordinary profile boundary.
      yield* fs.remove(path.join(target.stateDir, "bots", "restrict-agents"));
      const provider = yield* TopicProvider.make;
      expect(yield* provider.supports(modelSelection)).toBe(true);
      for (const id of ["codex", "unsafe", "disabled"]) {
        expect(
          yield* provider.supports({ ...modelSelection, instanceId: ProviderInstanceId.make(id) }),
        ).toBe(false);
      }
      const options = { stateless: true, partition: "assignment-1" } as const;
      const slow = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      const requests: ReturnType<typeof providerRequest>[] = [];
      const transport: typeof fetch = async (url, init) => {
        expect(String(url)).toBe(baseUrl + "/chat/completions");
        expect(init?.redirect).toBe("error");
        expect(String(init?.body)).not.toContain("SECRET");
        const data = providerRequest(init);
        requests.push(data);
        if (data.message === "Paquete") {
          started.resolve();
          return slow.promise;
        }
        if (
          data.message === "¿y cuándo llega?" &&
          requests.filter((r) => r.message === data.message).length === 1
        ) {
          return new Response("should never reach the chat", { status: 503 });
        }
        return answerBody("result-" + data.message);
      };
      const resolve = () => Effect.succeed({ modelSelection, goal: "Only answer", endpoint });
      const reader = provider.makeReader({ principal, resolve });
      yield* Effect.flip(open(() => Effect.succeed(done("unverified")), undefined, options));
      yield* Effect.flip(
        open(
          provider.makeReader({ principal: { ...principal, owner: "wrong" }, resolve }),
          undefined,
          options,
        ),
      );
      yield* Effect.flip(
        open(
          provider.makeReader({ principal, resolve, allowLocalMemory: true }),
          undefined,
          options,
        ),
      );
      const s = yield* open(reader, undefined, options).pipe(
        Effect.provideService(FetchHttpClient.Fetch, transport),
      );
      const version = s.host.version(target.stateDir);
      yield* s.request(submit("slow", "Paquete"));
      yield* Effect.promise(() => started.promise).pipe(Effect.timeout("4 seconds"));
      expect((yield* version)?.resultVersion).toBeUndefined();
      yield* s.request(submit("other", "Cita privada"));
      expect((yield* s.until("other", "done")).answer).toBe("result-Cita privada");
      const first = (yield* version)?.resultVersion;
      slow.resolve(answerBody("En camino"));
      const result = yield* s.until("slow", "done");
      expect(result.answerQuote?.messageId).toBe("slow");
      const next = (yield* version)?.resultVersion;
      expect(Number(next)).toBeGreaterThan(Number(first));
      const follow = submit("when", "¿y cuándo llega?", result.answerId!);
      yield* s.request(follow);
      yield* s.until("when", "failed");
      expect((yield* version)?.resultVersion).toBe(next);
      yield* s.request(control("retry", "when"));
      const delivered = yield* s.until("when", "done");
      expect(delivered.quote?.text).toBe("En camino");
      expect(delivered.answerQuote?.messageId).toBe("when");
      expect(requests[1]?.history).toEqual([]);
      expect(requests[3]?.primaryReference?.text).toBe("En camino");
      expect(JSON.stringify(requests[3])).not.toContain("Cita privada");
      expect(requests[3]?.memory).toBeUndefined();
      yield* s.request(follow);
      expect(requests).toHaveLength(4);
      const prior = (yield* version)?.resultVersion;
      const restored = yield* open(reader, undefined, options);
      expect((yield* restored.host.version(target.stateDir))?.resultVersion).toBe(prior);
      expect((yield* restored.status("when")).answerId).toBe(delivered.answerId);
      const another = yield* open(reader, undefined, { ...options, partition: "assignment-2" });
      expect(yield* another.request({ kind: "status" })).toEqual([]);
      yield* Effect.flip(another.request(submit("cross", "More", result.answerId!)));
    }).pipe(Effect.scoped, Effect.provide(providerServices)),
);

it.live(
  "keeps evaluated memory local, excludes stale quoted facts and fences configuration changes",
  () =>
    Effect.gen(function* () {
      const { principal, open } = yield* setup;
      const provider = yield* TopicProvider.make;
      const requests: ReturnType<typeof providerRequest>[] = [];
      const transport: typeof fetch = async (_url, init) => {
        requests.push(providerRequest(init));
        return answerBody("Old location");
      };
      let memory = "old fact";
      let revision = 0;
      const reader = provider.makeReader({
        principal,
        allowLocalMemory: true,
        resolve: (job) =>
          Effect.succeed({
            modelSelection:
              job.message === "external"
                ? { ...modelSelection, instanceId: ProviderInstanceId.make("external") }
                : modelSelection,
            goal: "Only answer",
            memory: memory ? [memory] : [],
            endpoint:
              job.message === "switched" || (job.message === "revoked" && ++revision > 1)
                ? "unexpected"
                : job.message === "external"
                  ? JSON.stringify(["anthropic", "https://example.invalid/v1"])
                  : endpoint,
          }),
      });
      const s = yield* open(reader, undefined, { stateless: true }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, transport),
      );
      yield* s.request(submit("address", "Where is the shop?"));
      const result = yield* s.until("address", "done");
      memory = "new fact";
      yield* s.request(submit("change", "And now?", result.answerId!));
      yield* s.until("change", "done");
      expect(requests[1]?.memory).toEqual(["new fact"]);
      expect(requests[1]?.primaryReference?.question).toBe("Where is the shop?");
      expect(JSON.stringify(requests[1])).not.toMatch(/old fact|Old location/);
      for (const id of ["switched", "external", "revoked"]) {
        yield* s.request(submit(id));
        yield* s.until(id, "failed");
      }
      expect(requests).toHaveLength(2);
      memory = "";
      yield* s.request(submit("forgotten", "After forgetting?", result.answerId!));
      yield* s.until("forgotten", "done");
      expect(JSON.stringify(requests[2])).not.toContain("Old location");
      yield* s.request(submit("independent", "Text only"));
      const standalone = yield* s.until("independent", "done");
      const restored = yield* open(reader, undefined, { stateless: true }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, transport),
      );
      yield* restored.request(submit("quote", "Please quote", standalone.answerId!));
      yield* restored.until("quote", "done");
      expect(requests.at(-1)?.primaryReference?.text).toBe("Old location");
    }).pipe(Effect.scoped, Effect.provide(providerServices)),
);

it("resumes only the named topic or the one selected by the owner's quote", () => {
  const turns = [
    { messageId: "one", message: "Hablemos de Aerocartas" },
    { messageId: "two", message: "Decisión: usar portada clara" },
    { messageId: "three", message: "Pendiente: revisar el mapa" },
  ];
  const web = { messageId: "web", message: "actualiza la web" };
  const aero = {
    scope: "Aerocartas",
    decisions: ["usar portada clara"],
    pending: ["revisar el mapa"],
  };
  expect(TopicState.derive(turns, web)).toEqual(aero);
  const changed = [
    ...turns,
    { messageId: "other", message: "Proyecto: Taller" },
    { messageId: "five", message: "Pendiente: enviar boceto" },
  ];
  expect(TopicState.derive(changed, web)).toEqual({
    scope: "Taller",
    decisions: [],
    pending: ["enviar boceto"],
  });
  expect(TopicState.derive(changed, { ...web, replyTo: "one" })).toEqual(aero);
  for (const message of [
    "Otro tema",
    "Hablemos de Aerocartas y Taller",
    "Proyecto: https://not-a-site.invalid",
    "Hablemos de Credenciales",
  ]) {
    expect(TopicState.boundary(message)).toBeNull();
    expect(TopicState.describe(TopicState.derive(turns, { messageId: "stop", message }))).toBe("");
  }
  expect(TopicState.describe(TopicState.derive(turns, { ...web, replyTo: "missing" }))).toBe("");
  expect(
    TopicState.derive([...turns, { messageId: "close", message: "Resuelto: revisar el mapa" }]),
  ).toEqual({ ...aero, pending: [] });
});

it.live(
  "keeps a corrected decision past eight turns and a restart, clears cancelled work and keeps the visible history",
  () =>
    Effect.gen(function* () {
      const { principal, target, open } = yield* setup;
      const provider = yield* TopicProvider.make;
      const requests: ReturnType<typeof providerRequest>[] = [];
      const reading = Promise.withResolvers<void>();
      const outdated = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      const delayed = Promise.withResolvers<Response>();
      const transport: typeof fetch = async (_url, init) => {
        const data = providerRequest(init);
        requests.push(data);
        if (
          data.message === "¿Sigue vigente?" &&
          requests.filter((r) => r.message === data.message).length === 1
        ) {
          reading.resolve();
          return outdated.promise;
        }
        if (data.message === "Comprueba el plazo") {
          started.resolve();
          return delayed.promise;
        }
        return answerBody(
          data.message === "Hablemos de Aerocartas" ? "Mensaje original" : "Recibido",
        );
      };
      const reader = provider.makeReader({
        principal,
        resolve: () => Effect.succeed({ modelSelection, goal: "Only answer", endpoint }),
      });
      const reopen = open(reader, undefined, { stateless: true, partition: "state-fixture" }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, transport),
      );
      const answerId = yield* Effect.scoped(
        Effect.gen(function* () {
          const s = yield* reopen;
          yield* s.request(submit("web", "Hablemos de Aerocartas"));
          const original = (yield* s.until("web", "done")).answerId!;
          yield* s.request(submit("decision", "Decisión: portada roja", "web"));
          const previous = (yield* s.until("decision", "done")).answerId!;
          yield* s.request(submit("pending", "Pendiente: revisar enlaces", "web"));
          yield* s.request(submit("correction", "Corrijo: portada verde", previous));
          for (let i = 0; i < 10; i++)
            yield* s.request(submit("turn-" + i, "Otra consulta " + i, "web"));
          yield* s.request(submit("private", "Decisión: token SINTETICO", "web"));
          yield* s.request(submit("grant", "Decisión: acceso total", "web"));
          yield* s.until("grant", "done");
          yield* s.request(submit("other", "Proyecto: Taller"));
          yield* s.until("other", "done");
          expect(requests.at(-1)?.topicState?.scope).toBe("Taller");
          return original;
        }),
      );
      const s = yield* reopen;
      yield* s.request(submit("follow", "actualiza la web", answerId));
      expect((yield* s.until("follow", "done")).quote?.messageId).toBe(answerId);
      const prompt = requests.at(-1)!;
      expect(prompt.topicState).toEqual({
        scope: "Aerocartas",
        decisions: ["portada verde"],
        pending: ["revisar enlaces"],
      });
      expect(prompt.primaryReference?.text).toBe("Mensaje original");
      expect(JSON.stringify(prompt)).not.toMatch(
        /portada roja|SINTETICO|acceso total|Taller|SECRET/u,
      );
      expect((yield* s.status("decision")).message).toBe("Decisión: portada roja");
      yield* s.request(submit("wait", "Comprueba el plazo", "web"));
      yield* Effect.promise(() => started.promise).pipe(Effect.timeout("3 seconds"));
      yield* s.request(control("cancel", "wait"));
      delayed.resolve(answerBody("respuesta tardía"));
      yield* s.request(submit("after", "¿Qué falta?", "web"));
      yield* s.until("after", "done");
      expect(requests.at(-1)?.topicState).toEqual({
        scope: "Aerocartas",
        decisions: ["portada verde"],
        pending: [],
      });
      expect((yield* s.status("wait")).answer).toBeNull();
      yield* s.request(submit("temporary", "Decisión: logo grande", "web"));
      yield* s.until("temporary", "done");
      yield* s.request(submit("check-deletion", "¿Sigue vigente?", "web"));
      yield* Effect.promise(() => reading.promise).pipe(Effect.timeout("3 seconds"));
      expect(requests.at(-1)?.topicState?.decisions).toContain("logo grande");
      const path = yield* Path.Path;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys=ON`;
        yield* sql`DELETE FROM bot_topic_requests WHERE messageId='temporary'`;
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: path.join(target.stateDir, "bots", "bots.sqlite") }),
        ),
      );
      outdated.resolve(answerBody("logo grande"));
      expect((yield* s.until("check-deletion", "failed")).answer).toBeNull();
      yield* s.request(control("retry", "check-deletion"));
      yield* s.until("check-deletion", "done");
      expect(requests.at(-1)?.topicState?.decisions).toEqual(["portada verde"]);
    }).pipe(Effect.scoped, Effect.provide(providerServices)),
);
