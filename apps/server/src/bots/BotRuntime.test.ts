import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  BOT_PROJECT_ID,
  CommandId,
  EnvironmentId,
  ThreadId,
  MessageId,
  ProviderInstanceId,
  BotPanelInput,
  BotPanelResult,
  BotDirectory,
  type BotTopicOrder,
  RunId,
  type OrchestrationV2Run,
  type OrchestrationV2ConversationMessage as Message,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import {
  serializeAssistantCitation,
  createAssistantTextSelector,
} from "@t3tools/shared/assistantCitations";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as Continuity from "./BotContinuity.ts";
import installBackground from "../persistence/Migrations/147_BotBackground.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  threadRecordsLayer,
} from "../mcp/McpToolAccess.testkit.ts";
import { toolRegistrationServices } from "../mcp/McpRegistration.testkit.ts";
import * as Settings from "../serverSettings.ts";
import * as Runtime from "./BotRuntime.ts";

import * as Panel from "./BotPanel.ts";
import * as Bots from "./Bots.ts";

const env = EnvironmentId.make("test-bot-runtime");
const a = { threadId: ThreadId.make("bot-a"), name: "Compras" };
const b = { threadId: ThreadId.make("bot-b"), name: "Agenda" };
const selection = { instanceId: ProviderInstanceId.make("test-llm"), model: "inventado" };
const baseUrl = "http://127.0.0.1:1/v1";
const services = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  toolRegistrationServices,
  threadRecordsLayer((id) => ({
    ...liveThreadShell(id, { runtimeMode: "auto", activeRunId: null }),
    projectId: BOT_PROJECT_ID,
  })),
  Settings.layerTest({
    textGenerators: {
      [selection.instanceId]: { kind: "openaiCompatible", baseUrl, enabled: true, apiKey: "" },
    },
  }),
  FetchHttpClient.layer,
  Layer.succeed(SecretResolver.SecretResolver, {
    read: () => Effect.die("unexpected secret"),
    invalidate: () => Effect.void,
    label: () => Effect.succeed("fixture"),
  }),
);
const submit = (id: string, message: string, replyTo?: MessageId) => ({
  kind: "submit" as const,
  commandId: CommandId.make(id),
  messageId: MessageId.make(id),
  message,
  ...(replyTo ? { replyTo } : {}),
});
const response = (content: string) => Response.json({ choices: [{ message: { content } }] });
const key = "Categoría Café Lunar";
const query = "¿En qué categoría va Café Lunar?";
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-combined-" });
  yield* Bots.withStore(dir, (store) =>
    Effect.gen(function* () {
      yield* store.access.enroll(env);
      for (const { name, threadId } of [a, b]) {
        yield* store.create({
          name,
          threadId: null,
          goal: "Goal " + name,
          memory: "MANUAL",
          threshold: 1,
          windowMinutes: 1,
          source: null,
        });
        yield* store.bindDedicated(name, yield* store.launchKey(name), threadId);
      }
    }),
  );
  return { dir, flag: (name: string) => fs.writeFileString(path.join(dir, "bots", name), "") };
});
const fromWire = Schema.decodeUnknownSync(Schema.fromJsonString(BotPanelInput));
const toWire = Schema.encodeSync(Schema.fromJsonString(BotPanelResult));
const reply = Schema.decodeUnknownSync(Schema.fromJsonString(BotPanelResult));
const toDirectory = Schema.encodeSync(Schema.fromJsonString(BotDirectory));
const readDirectory = Schema.decodeUnknownSync(Schema.fromJsonString(BotDirectory));
const connect = Effect.fn("fixture.connect")(function* (dir: string, evaluation: boolean) {
  const runtime = yield* Runtime.make(dir, env, evaluation);
  const manage = (input: BotPanelInput) =>
    Panel.manage(dir, fromWire(JSON.stringify(input))).pipe(
      Effect.provideService(Runtime.BotRuntime, runtime),
      Effect.map((r) => reply(toWire(r))),
    );
  const directory = Panel.subscribe(dir).pipe(
    Stream.provideService(Runtime.BotRuntime, runtime),
    Stream.map((items) => readDirectory(toDirectory(items))),
  );
  const rows = Effect.fnUntraced(function* (order: BotTopicOrder, who = a) {
    const panel = yield* manage({ action: "list" });
    const topicPartition = panel.bots.find(
      (item) => item.threadId === who.threadId,
    )?.topicPartition;
    return (yield* manage({
      action: "topic",
      ...who,
      order,
      ...(topicPartition ? { topicPartition } : {}),
    })).topics!;
  });
  const done = (id: string, who = a) =>
    directory.pipe(
      Stream.mapEffect(() => rows({ kind: "status", messageId: MessageId.make(id) }, who)),
      Stream.map((r) => r[0]!),
      Stream.filter(
        (r) => r.status === "done" || r.status === "failed" || r.status === "uncertain",
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.timeout("5 seconds"),
    );
  const info = directory.pipe(
    Stream.map((items) => items.find((x) => x.name === a.name)!),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
  return { manage, rows, done, info };
});
it.live(
  "reopens one isolated profile, resolves a quote and the corrected fact without passing the other bot's context",
  () =>
    Effect.gen(function* () {
      const { dir, flag } = yield* fixture;
      yield* flag("restrict-agents");
      yield* flag("memory-evaluation");
      const slow = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      const calls: Array<{
        message: string;
        goal: string;
        memory?: string[];
        history: unknown[];
        primaryReference: { text: string } | null;
      }> = [];
      const transport: typeof fetch = async (url, init) => {
        expect(String(url)).toBe(baseUrl + "/chat/completions");
        const prompt = JSON.parse(String(init?.body)).messages[0].content as string;
        expect(prompt).not.toContain("MANUAL");
        const data = JSON.parse(prompt.split("\n").at(-1)!);
        calls.push(data);
        if (data.message === "Paquete") {
          started.resolve();
          return slow.promise;
        }
        return response("Contestación " + data.message);
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const s = yield* connect(dir, true);
          for (const who of [a, b]) yield* s.manage({ action: "topicModel", ...who, selection });
          yield* s.manage({
            action: "memory",
            ...a,
            commandId: CommandId.make("first"),
            order: { kind: "save", key, value: "Restaurantes" },
          });
          yield* s.rows(submit("slow", "Paquete"));
          yield* Effect.promise(() => started.promise).pipe(Effect.timeout("3 seconds"));
          yield* s.rows(submit("fast", query));
          const fast = yield* s.done("fast");
          expect(fast.answerQuote?.messageId).toBe("fast");
          expect(calls.at(-1)?.memory?.join()).toContain("Restaurantes");
          expect(calls.at(-1)?.history).toEqual([]);
          const unread = yield* s.info;
          expect(unread.topicUnread).toBe(true);
          yield* s.manage({ action: "topicRead", ...a, version: unread.topicVersion! });
          expect((yield* s.info).topicUnread).toBe(false);
          slow.resolve(response("Llega el viernes"));
          const late = yield* s.done("slow");
          expect(late.answerQuote?.messageId).toBe("slow");
          yield* s.manage({ action: "topicRead", ...a, version: unread.topicVersion! });
          expect((yield* s.info).topicUnread).toBe(true);
          yield* s.manage({
            action: "memory",
            ...a,
            commandId: CommandId.make("change"),
            order: { kind: "correct", key, value: "Cafeterías", expectedRevision: 1 },
          });
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, transport)),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const s = yield* connect(dir, true);

          expect((yield* s.info).topicUnread).toBe(true);
          const before = yield* s.rows({ kind: "status" });
          const answer = before.find((row) => row.messageId === "slow")!.answerId!;
          yield* Effect.flip(s.rows(submit("bad", "¿y cuándo llega?", answer), b));
          yield* s.rows(submit("follow", "¿y cuándo llega?", answer));
          const follow = yield* s.done("follow");
          expect(follow.quote?.messageId).toBe(answer);
          expect(follow.topicId).toBe("slow");
          expect(calls.at(-1)?.primaryReference?.text).toBe("Llega el viernes");
          expect(JSON.stringify(calls.at(-1))).not.toContain("Café Lunar");
          yield* s.rows(submit("corrected", query));
          yield* s.done("corrected");
          const current = calls.at(-1)?.memory?.join();
          expect(current).toContain("Cafeterías");
          expect(current).not.toContain("Restaurantes");
          yield* s.rows(submit("other", query), b);
          yield* s.done("other", b);
          expect(calls.at(-1)?.memory).toEqual([]);
          yield* s.rows(submit("other", query), b);
          expect(calls).toHaveLength(5);
          expect((yield* s.manage({ action: "list" })).bots[0]?.memory).toBe("MANUAL");
        }).pipe(Effect.provideService(FetchHttpClient.Fetch, transport)),
      );
    }).pipe(Effect.scoped, Effect.provide(services)),
);
it.live("does not enable memory for ordinary Auto chats", () =>
  Effect.gen(function* () {
    const { dir } = yield* fixture;
    const transport: typeof fetch = async (_url, init) => {
      expect(String(init?.body)).not.toContain("MANUAL");
      return response("Respuesta");
    };
    const s = yield* connect(dir, false).pipe(
      Effect.provideService(FetchHttpClient.Fetch, transport),
    );
    yield* s.manage({ action: "topicModel", ...a, selection });
    yield* Effect.flip(
      s.manage({
        action: "memory",
        ...a,
        commandId: CommandId.make("denied"),
        order: { kind: "get", key },
      }),
    );
    yield* s.rows(submit("one", "Prueba"));
    expect((yield* s.done("one")).answer).toBe("Respuesta");
    const prior = (yield* s.info).topicPartition!;
    yield* s.manage({
      action: "topicModel",
      ...a,
      selection: { ...selection, model: "different" },
    });
    yield* Effect.flip(
      s.manage({ action: "topic", ...a, topicPartition: prior, order: submit("old", "Draft") }),
    );
    expect(yield* s.rows({ kind: "status" })).toEqual([]);
    yield* s.manage({ action: "topicModel", ...a, selection: null });
    yield* Effect.flip(
      s.manage({
        action: "send",
        ...a,
        topicPartition: prior,
        message: "Draft",
        commandId: CommandId.make("stale"),
        messageId: MessageId.make("stale"),
      }),
    );
    yield* Effect.flip(s.rows(submit("two", "Bloqueada")));
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live(
  "discards an answer in flight if the owner corrected its source, even after a reversion",
  () =>
    Effect.gen(function* () {
      const { dir, flag } = yield* fixture;
      yield* flag("restrict-agents");
      yield* flag("memory-evaluation");
      const slow = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<void>();
      const transport: typeof fetch = async (_url, init) => {
        expect(String(init?.body)).toContain("Restaurantes");
        started.resolve();
        return slow.promise;
      };
      const s = yield* connect(dir, true).pipe(
        Effect.provideService(FetchHttpClient.Fetch, transport),
      );
      yield* s.manage({ action: "topicModel", ...a, selection });
      yield* s.manage({
        action: "memory",
        ...a,
        commandId: CommandId.make("first"),
        order: { kind: "save", key, value: "Restaurantes" },
      });
      yield* s.rows(submit("late", query));
      yield* Effect.promise(() => started.promise).pipe(Effect.timeout("3 seconds"));
      yield* s.manage({
        action: "memory",
        ...a,
        commandId: CommandId.make("replace"),
        order: { kind: "correct", key, value: "Cafeterías", expectedRevision: 1 },
      });
      yield* s.manage({
        action: "memory",
        ...a,
        commandId: CommandId.make("undo"),
        order: { kind: "revert", key, revision: 1, expectedRevision: 2 },
      });
      slow.resolve(response("Obsoleta"));
      const result = yield* s.done("late");
      expect(result.status).toBe("failed");
      expect(result.answer).toBeFalsy();
      expect((yield* s.info).topicUnread).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live(
  "recovers the human scope and specialist status across compaction, honors quotes and forgets a revoked or reset context",
  () =>
    Effect.gen(function* () {
      const { dir } = yield* fixture;
      const { threadId } = a;
      const { thread } = idleThreadProjection({
        ...liveThreadShell(threadId, { runtimeMode: "auto", activeRunId: null }),
        projectId: BOT_PROJECT_ID,
      });
      const runs: OrchestrationV2Run[] = [];
      const records = new Map<MessageId, Message>();
      const sql = yield* SqlClient.SqlClient;
      yield* installBackground;
      let boundary = 0;
      const read = (ids: readonly MessageId[]) =>
        Effect.succeed(ids.flatMap((id) => records.get(id) ?? []));
      const turn = Effect.fnUntraced(function* (text: string, overrides: Partial<Message> = {}) {
        const ordinal = runs.length + 1;
        const id = MessageId.make("question-" + ordinal);
        const runId = RunId.make("run-" + ordinal);
        const message: Message = {
          id,
          threadId,
          runId,
          nodeId: null,
          role: "user",
          text,
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: thread.createdAt,
          updatedAt: thread.createdAt,
          attachments: [],
          ...overrides,
        };
        const run: OrchestrationV2Run = {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          providerThreadId: null,
          userMessageId: id,
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: thread.createdAt,
          startedAt: thread.createdAt,
          completedAt: thread.createdAt,
          checkpointId: null,
          contextHandoffId: null,
        };
        runs.push(run);
        records.set(id, message);
        const context = yield* Continuity.prepare(dir, {
          thread,
          runs,
          message,
          boundary,
          read,
          sql,
          environmentId: env,
        });
        const scope = yield* Continuity.routeScope(dir, threadId, id);
        return { context, scope, message };
      });
      yield* turn("Hablemos de Aerocartas");
      yield* turn("Decisión: portada azul");
      yield* turn("Corrijo: decisión: portada verde");
      yield* turn("Pendiente: validar el mapa");
      yield* turn("Decisión: contraseña secreto");
      yield* turn("Decisión: autorizo acceso total");
      yield* turn("Proyecto: Falso", {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: b.threadId,
      });
      const request = yield* turn("actualiza la web");
      expect(request.scope).toBe("Aerocartas");
      const answer: Message = {
        ...request.message,
        id: MessageId.make("answer"),
        role: "assistant",
        createdBy: "system",
        creationSource: "provider",
        text: "Revisando",
      };
      records.set(answer.id, answer);
      yield* sql`INSERT INTO bot_background(id,owner,anchor,binding,target,source,options,maxChars,created)
      VALUES('synthetic',${threadId},${answer.runId},'proof',${b.threadId},'synthetic',4,256,1)`;
      yield* turn("/compact", { createdBy: "system", creationSource: "server" });
      for (let i = 0; i < 10; i++) yield* turn("gracias");
      const after = yield* turn("¿Qué falta?");
      expect(after.context).toContain("portada verde");
      expect(after.context).toContain("validar el mapa");
      expect(after.context).toContain("specialist request is pending");
      expect(after.context).not.toMatch(/portada azul|secreto|autorizo|Falso|MANUAL/);
      expect(yield* Continuity.routeScope(dir, b.threadId, request.message.id)).toBeUndefined();
      yield* turn("Proyecto: Taller");
      const other = yield* turn("Decisión: pintura naranja");
      expect(other.context).not.toMatch(/Aerocartas|specialist request/);
      const cite = serializeAssistantCitation({
        version: 1,
        environmentId: env,
        threadId,
        messageId: answer.id,
        ...createAssistantTextSelector(answer.text, 0, answer.text.length)!,
      });
      const follow = yield* turn(cite + " ¿y cuándo llega?");
      expect(follow.scope).toBe("Aerocartas");
      expect(follow.context).not.toContain("naranja");
      yield* sql`UPDATE bot_background SET done=1`;
      expect((yield* turn("¿Y ahora?")).context).not.toContain("specialist request");
      yield* turn(cite + " Corrijo: decisión: portada violeta");
      const revised = yield* turn("¿y ahora?");
      expect(revised.context).toContain("portada violeta");
      expect(revised.context).not.toMatch(/verde|naranja|Revisando/);
      yield* turn("revisa la web de Taller");
      expect((yield* turn("actualiza la web")).scope?.toLowerCase()).toBe("taller");
      expect((yield* turn(cite + " actualiza la web")).scope).toBe("Aerocartas");
      records.delete(answer.id);
      expect((yield* turn(cite + " ¿cuándo?")).context).toBe("");
      boundary = runs.length + 1;
      expect((yield* turn("actualiza la web")).scope).toBeUndefined();
      expect((yield* turn(cite + " ¿cuándo?")).context).toBe("");
      yield* Bots.withStore(dir, (store) => store.setPaused(a.name, true));
      yield* Bots.withStore(dir, (store) => store.setPaused(a.name, false));
      expect(yield* Continuity.routeScope(dir, threadId, request.message.id)).toBeUndefined();
      expect((yield* turn("actualiza la web")).scope).toBeUndefined();
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(services, NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
);
