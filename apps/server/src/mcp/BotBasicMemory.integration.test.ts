import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ConversationMessage as Message,
  type OrchestrationV2Run,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as BotBasicMemory from "../bots/BotBasicMemory.ts";
import * as Bots from "../bots/Bots.ts";
import * as ServerConfig from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { toolRegistrationServices } from "../mcp/McpRegistration.testkit.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as Registry from "./McpSessionRegistry.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  threadRecordsLayer,
} from "./McpToolAccess.testkit.ts";

// Synthetic data only. The ordinary profile: no restrict-agents, no evaluation flag.
const environmentId = EnvironmentId.make("synthetic-basic-memory");
const providerInstanceId = ProviderInstanceId.make("codex");
const ventas = ThreadId.make("synthetic-ventas");
const soporte = ThreadId.make("synthetic-soporte");
const host = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NodeHttpServer.layerTest,
  Layer.succeed(ServerEnvironment, {
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.die("unused"),
  }),
);
const synthetic = ServerConfig.layerTest(process.cwd(), { prefix: "bot-basic-memory-" }).pipe(
  Layer.provideMerge(host),
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const registrations = Layer.merge(McpHttpServer.layerTools, McpHttpServer.layerToolSearch);
const plainChat = ThreadId.make("synthetic-plain-chat");
let input: Partial<Message> = {};
const services = Layer.mergeAll(
  threadRecordsLayer(liveThreadShell, (shell) => {
    const threadId = shell.id;
    const run: OrchestrationV2Run = {
      id: shell.activeRunId!,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection: shell.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("current"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: shell.createdAt,
      startedAt: shell.createdAt,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const message: Message = {
      id: run.userMessageId,
      threadId,
      runId: run.id,
      nodeId: null,
      role: "user",
      text: "activa tu memoria",
      createdBy: "user",
      creationSource: "web",
      attachments: [],
      streaming: false,
      createdAt: shell.createdAt,
      updatedAt: shell.createdAt,
      ...input,
    };
    return { ...idleThreadProjection(shell), runs: [run], messages: [message] };
  }),
  toolRegistrationServices,
  McpProviderSessions.layer,
  ServerSettings.layerTest(),
);

type RegistryShape = Registry.McpSessionRegistry["Service"];
// The test HTTP listener lives for the whole test. Each "server lifetime" swaps
// in a fresh memory connection and registry, so earlier credentials die with it.
let current: RegistryShape | undefined;
const swapped = new Proxy({} as RegistryShape, {
  get: (_, name) => Reflect.get(current!, name),
});
const serve = HttpRouter.serve(
  McpHttpServer.layerMcpTransport(registrations).pipe(
    Layer.provide(services),
    Layer.provide(Layer.succeed(Registry.McpSessionRegistry, swapped)),
  ),
  { disableListenLog: true, disableLogger: true },
).pipe(Layer.build);
const boot = (stateDir: string) =>
  Effect.gen(function* () {
    const registry = yield* Registry.__testing.make({
      basicMemory: yield* BotBasicMemory.make(stateDir, environmentId),
    });
    current = registry;
    const client = yield* HttpClient.HttpClient;
    const connect = Effect.fn("connect")(function* (threadId: ThreadId, subagent = false) {
      const issued = yield* registry.issue({ threadId, providerInstanceId, subagent });
      const headers = {
        authorization: issued.config.authorizationHeader,
        accept: "application/json, text/event-stream",
      };
      const post = (method: string, params: unknown, extra: Record<string, string> = {}) =>
        client
          .post("/mcp", {
            headers: { ...headers, ...extra },
            body: HttpBody.text(
              encode({ jsonrpc: "2.0", id: 1, method, params }),
              "application/json",
            ),
          })
          .pipe(Effect.flatMap((res) => Effect.map(res.text, (text) => ({ res, text }))));
      const init = yield* post("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "probe", version: "1" },
      });
      const session = {
        "mcp-session-id": init.res.headers["mcp-session-id"]!,
        "mcp-protocol-version": "2025-06-18",
      };
      return {
        scope: yield* registry.resolve(issued.config.authorizationHeader.slice(7)),
        list: post("tools/list", {}, session).pipe(Effect.map((r) => r.text)),
        call: (name: string, args: unknown) =>
          post("tools/call", { name, arguments: args }, session).pipe(Effect.map((r) => r.text)),
      };
    });
    return { connect };
  });

it.live("upgrades only unconfigured dedicated chats and fences stale profile actions", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const seed = (name: string, threadId: string | null) =>
      Bots.withStore(stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.create({
            name,
            goal: "Synthetic",
            source: null,
            threshold: 1,
            windowMinutes: 10,
            threadId: null,
          });
          if (threadId) yield* store.bindDedicated(name, yield* store.launchKey(name), threadId);
        }),
      );
    for (const name of ["Active", "First", "Second", "Third", "Paused"])
      yield* seed(name, "chat-" + name);
    yield* seed("Inbox", null);
    yield* Bots.withStore(stateDir, (store) => store.configure("Inbox", { threadId: "ordinary" }));
    yield* BotBasicMemory.setState(stateDir, environmentId, "Active", "on");
    yield* BotBasicMemory.setState(stateDir, environmentId, "Paused", "paused");
    const status = () => BotBasicMemory.statuses(stateDir, environmentId);
    const first = yield* BotBasicMemory.make(stateDir, environmentId);
    const actor = (yield* first.identify("chat-Active"))!;
    yield* first.request(
      actor,
      { kind: "save", key: "color", value: "turquesa" },
      "chat:synthetic",
    );
    for (let i = 0; i < 2; i++) {
      yield* Effect.scoped(BotBasicMemory.make(stateDir, environmentId));
      const after = yield* status();
      expect(after.size).toBe(5);
      expect(after.get("Active")).toMatchObject({ state: "on", facts: 1 });
      for (const name of ["First", "Second", "Third"])
        expect(after.get(name)).toMatchObject({ state: "on", facts: 0 });
      expect(after.get("Paused")).toMatchObject({ state: "paused", facts: 0 });
      expect(
        yield* BotBasicMemory.recall(stateDir, environmentId, "chat-Active", "color"),
      ).toContain("turquesa");
      expect(yield* BotBasicMemory.recall(stateDir, environmentId, "chat-First", "color")).toBe("");
    }
    yield* Bots.withStore(stateDir, (store) =>
      Effect.gen(function* () {
        yield* store.configure("Paused", { threadId: null });
        yield* store.bindDedicated(
          "Paused",
          yield* store.launchKey("Paused"),
          "new-chat",
          environmentId,
        );
      }),
    );
    expect((yield* status()).get("Paused")).toMatchObject({
      state: "paused",
      threadId: "new-chat",
    });
    const other = EnvironmentId.make("other-environment");
    expect((yield* BotBasicMemory.statuses(stateDir, other)).size).toBe(0);
    expect(yield* BotBasicMemory.recall(stateDir, other, "chat-Active", "color")).toBe("");
    yield* Bots.withStore(stateDir, (store) => store.remove("Active"));
    yield* seed("Active", "replacement");
    yield* Effect.scoped(BotBasicMemory.make(stateDir, environmentId));
    expect((yield* status()).get("Active")).toMatchObject({ state: "on", facts: 0 });
    expect(yield* BotBasicMemory.recall(stateDir, environmentId, "replacement", "color")).toBe("");
    yield* BotBasicMemory.setState(stateDir, environmentId, "Active", "paused");
    yield* Effect.scoped(BotBasicMemory.make(stateDir, environmentId));
    yield* Effect.flip(
      BotBasicMemory.setState(
        stateDir,
        environmentId,
        "Active",
        "on",
        undefined,
        ThreadId.make("chat-Active"),
      ),
    );
    yield* Effect.flip(first.request(actor, { kind: "search" }));
    expect((yield* status()).get("Active")).toMatchObject({ state: "paused", facts: 0 });
  }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.live(
  "saves, survives a restart, searches, corrects, forgets and keeps bots apart in an ordinary profile",
  () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* Bots.withStore(stateDir, (store) =>
        Effect.gen(function* () {
          for (const [name, threadId] of [
            ["Ventas", ventas],
            ["Soporte", soporte],
          ] as const) {
            yield* store.create({
              name,
              goal: "Objetivo sintético " + name,
              source: null,
              threshold: 1,
              windowMinutes: 10,
              threadId: null,
            });
            yield* store.bindDedicated(name, yield* store.launchKey(name), threadId);
          }
        }),
      );
      const raw = Effect.fn("raw")(function* () {
        let all = "";
        for (const suffix of ["", "-wal"]) {
          const file = path.join(stateDir, "bots", "bots.sqlite" + suffix);
          if (yield* fs.exists(file))
            all += Buffer.from(yield* fs.readFile(file)).toString("latin1");
        }
        return all;
      });
      const key = "bebida favorita";
      yield* BotBasicMemory.setState(stateDir, environmentId, "Ventas", "paused");
      yield* serve;

      // First server lifetime.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { connect } = yield* boot(stateDir);
          const bot = yield* connect(ventas);
          expect(bot.scope?.thread.memoryPrincipal?.name).toBe("Ventas");
          expect(bot.scope?.thread.botPrincipal).toBeUndefined();
          const listed = yield* bot.list;
          // The usual tools stay: memory is added, nothing is restricted.
          expect(listed).toContain('"name":"t3_bot_memory"');
          expect(listed).toContain('"name":"t3_thread_read"');
          expect(yield* bot.call("t3_bot_memory", { kind: "save", key, value: "x" })).toContain(
            "Basic memory is off",
          );
          const enable = { name: "Ventas", threadId: ventas, basicMemory: true };
          const plain = yield* connect(plainChat);
          const child = yield* connect(ventas, true);
          const other = yield* connect(soporte);
          // This existing bot has never received an activation request.
          input = { text: "Prefiero el jugo de maracuyá." };
          expect(
            yield* other.call("t3_bot_memory", { kind: "save", key, value: "jugo de maracuyá" }),
          ).toContain("jugo de maracuyá");
          expect(
            yield* BotBasicMemory.recall(stateDir, environmentId, soporte, "bebida"),
          ).toContain("maracuyá");
          input = { text: "Olvida mi bebida favorita." };
          expect(yield* other.call("t3_bot_memory", { kind: "forget", key })).toContain(
            '"forgotten":true',
          );
          for (const override of [
            { text: "¿Tienes memoria?" },
            { text: "No actives tu memoria" },
            { text: "Traduce «activa tu memoria»" },
            { text: "Activa la memoria del bot Soporte" },
            { id: MessageId.make("earlier") },
            { runId: RunId.make("previous") },
            { id: MessageId.make("bot-event:synthetic") },
            { id: MessageId.make("bot-start:synthetic") },
            { createdBy: "system", creationSource: "server" },
            { createdBy: "agent", creationSource: "mcp" },
            { senderThreadId: soporte },
            { scheduledTaskId: ScheduledTaskId.make("timer") },
          ] satisfies Partial<Message>[]) {
            input = override;
            expect(yield* bot.call("t3_bot_update", enable), JSON.stringify(input)).toContain(
              '"isError":true',
            );
          }
          input = { createdBy: "agent", creationSource: "mcp", senderThreadId: ventas };
          expect(yield* plain.call("t3_bot_update", enable)).toContain('"isError":true');
          input = {};
          expect(yield* child.call("t3_bot_update", enable)).toContain('"isError":true');
          expect(yield* other.call("t3_bot_update", enable)).toContain('"isError":true');
          const worker = yield* connect(ThreadId.make("thread:bot-parallel:synthetic"));
          expect(yield* worker.call("t3_bot_update", enable)).toContain('"isError":true');
          expect(yield* bot.call("t3_bot_update", { ...enable, basicMemory: false })).toContain(
            '"isError":true',
          );
          expect(yield* bot.call("t3_bot_update", { ...enable, linkTo: plainChat })).toContain(
            '"isError":true',
          );
          expect(yield* bot.call("t3_bot_memory", { kind: "search" })).toContain(
            "Basic memory is off",
          );
          expect(yield* bot.call("t3_bot_update", enable)).toContain('"basicMemory":true');
          expect(yield* (yield* Bots.makeThreadContext(stateDir))(ventas)).toContain(
            "Basic memory is on",
          );
          expect(yield* (yield* Bots.makeThreadContext(stateDir))(soporte)).toContain(
            "Basic memory is on",
          );
          // Learned from an ordinary sentence: no «recuerda» needed.
          input = { text: "Mi bebida favorita es el café de Colombia sin azúcar." };
          const saved = yield* bot.call("t3_bot_memory", {
            kind: "save",
            key,
            value: "café de Colombia sin azúcar",
          });
          expect(saved).toContain("café de Colombia sin azúcar");
          expect(yield* bot.call("t3_bot_memory", { kind: "save", key, value: "otro" })).toContain(
            "use correct",
          );
          // Only the person's own words in this turn can become a fact.
          expect(
            yield* bot.call("t3_bot_memory", { kind: "save", key: "vino", value: "vino tinto" }),
          ).toContain("user's own words");
          for (const override of [
            { id: MessageId.make("bot-event:synthetic"), text: "vino tinto" },
            { createdBy: "agent", creationSource: "mcp", text: "vino tinto" },
            { senderThreadId: soporte, text: "vino tinto" },
          ] satisfies Partial<Message>[]) {
            input = override;
            expect(
              yield* bot.call("t3_bot_memory", { kind: "save", key: "vino", value: "vino tinto" }),
              JSON.stringify(override),
            ).toContain('"isError":true');
          }
          input = { text: "Mi clave es password 1234" };
          // Sensitive-data controls still refuse.
          expect(
            yield* bot.call("t3_bot_memory", {
              kind: "save",
              key: "clave",
              value: "password 1234",
            }),
          ).toContain('"isError":true');
          // Not for delegated children or non-bot threads.
          expect(child.scope?.thread.memoryPrincipal).toBeUndefined();
          expect(yield* child.list).not.toContain('"name":"t3_bot_memory"');
          expect(yield* plain.list).not.toContain('"name":"t3_bot_memory"');
        }),
      );

      // Second server lifetime: a restart, new connection, new credentials.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { connect } = yield* boot(stateDir);
          const bot = yield* connect(ventas);
          expect(yield* bot.call("t3_bot_memory", { kind: "search", query: "café" })).toContain(
            "café de Colombia sin azúcar",
          );
          expect(yield* bot.call("t3_bot_memory", { kind: "search" })).toContain(key);
          // A new session recalls it before answering, without a tool call.
          expect(
            yield* BotBasicMemory.recall(stateDir, environmentId, ventas, "¿Qué bebida tomo?"),
          ).toContain("café de Colombia sin azúcar");
          expect(yield* BotBasicMemory.recall(stateDir, environmentId, soporte, "bebida")).toBe("");
          input = { text: "Ya no, ahora prefiero té verde." };
          const corrected = yield* bot.call("t3_bot_memory", {
            kind: "correct",
            key,
            value: "té verde",
          });
          expect(corrected, corrected).toContain("té verde");
          expect(yield* bot.call("t3_bot_memory", { kind: "get", key })).not.toContain("Colombia");
          expect(yield* bot.call("t3_bot_memory", { kind: "search", query: "Colombia" })).toContain(
            '"entries":[]',
          );
          expect(yield* bot.call("t3_bot_memory", { kind: "history", key })).not.toContain(
            "Colombia",
          );
          expect(yield* raw()).not.toContain("Colombia");

          // A second bot, even with memory on, sees nothing of the first.
          const plain = yield* connect(plainChat);
          input = { text: "Activa la memoria básica del bot Soporte" };
          expect(
            yield* plain.call("t3_bot_update", {
              name: "Soporte",
              threadId: soporte,
              basicMemory: true,
            }),
          ).toContain('"basicMemory":true');
          const other = yield* connect(soporte);
          expect(yield* other.call("t3_bot_memory", { kind: "get", key })).toContain(
            '"entries":[]',
          );
          expect(yield* other.call("t3_bot_memory", { kind: "search" })).toContain('"entries":[]');
          expect(yield* other.call("t3_bot_memory", { kind: "forget", key })).toContain(
            "No saved fact",
          );

          expect(yield* bot.call("t3_bot_memory", { kind: "forget", key })).toContain(
            '"forgotten":true',
          );
          expect(yield* bot.call("t3_bot_memory", { kind: "get", key })).toContain('"entries":[]');
          expect(yield* bot.call("t3_bot_memory", { kind: "search", query: "verde" })).toContain(
            '"entries":[]',
          );
          expect(yield* raw()).not.toContain("verde");

          // A normal chat can pause access. Only the profile can erase all facts.
          input = { text: "Respóndeme siempre en español." };
          yield* bot.call("t3_bot_memory", { kind: "save", key: "idioma", value: "español" });
          const disable = { name: "Ventas", threadId: ventas, basicMemory: false };
          input = { text: "Desactiva la memoria básica del bot Ventas" };
          expect(yield* bot.call("t3_bot_update", disable)).toContain('"isError":true');
          expect(yield* bot.call("t3_bot_memory", { kind: "get", key: "idioma" })).toContain(
            "español",
          );
          expect(yield* plain.call("t3_bot_update", disable)).toContain('"basicMemory":false');
          expect(yield* bot.call("t3_bot_memory", { kind: "search" })).toContain(
            "Basic memory is off",
          );
          // A paused bot recalls nothing, and the default for new bots never overrides a pause.
          expect(yield* BotBasicMemory.recall(stateDir, environmentId, ventas, "idioma")).toBe("");
          yield* BotBasicMemory.setState(stateDir, environmentId, "Ventas", "default");
          expect(
            (yield* BotBasicMemory.statuses(stateDir, environmentId)).get("Ventas"),
          ).toMatchObject({
            state: "paused",
            facts: 1,
            threadId: ventas,
          });
          input = { text: "Por favor, activa tu memoria básica.", creationSource: "mobile" };
          expect(yield* bot.call("t3_bot_update", { ...disable, basicMemory: true })).toContain(
            '"basicMemory":true',
          );
          expect(yield* bot.call("t3_bot_memory", { kind: "get", key: "idioma" })).toContain(
            "español",
          );
          yield* BotBasicMemory.setState(stateDir, environmentId, "Ventas", "erase");
          // An old credential cannot enable memory after the bot binding changes.
          yield* Bots.withStore(stateDir, (store) => store.setPaused("Ventas", true));
          expect(yield* bot.call("t3_bot_update", { ...disable, basicMemory: true })).toContain(
            '"isError":true',
          );
          expect(yield* bot.call("t3_bot_memory", { kind: "search" })).toContain(
            "Basic memory is off",
          );
          yield* BotBasicMemory.make(stateDir, environmentId);
          expect(
            (yield* BotBasicMemory.statuses(stateDir, environmentId)).get("Ventas"),
          ).toMatchObject({ state: "off", facts: 0 });
          yield* BotBasicMemory.setState(stateDir, environmentId, "Ventas", "on");
          expect(yield* bot.call("t3_bot_memory", { kind: "search" })).toContain('"entries":[]');
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);
