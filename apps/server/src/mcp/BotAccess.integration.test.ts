import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import { MCP_TOOL_EXPOSURE_HEADER } from "@t3tools/provider-core/server/mcpSession";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as Bots from "../bots/Bots.ts";
import * as Memory from "../bots/BotMemory.ts";
import * as BotAccess from "../bots/BotAccess.ts";
import * as ServerConfig from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { toolRegistrationServices } from "../mcp/McpRegistration.testkit.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as Registry from "./McpSessionRegistry.ts";
import { liveThreadsLayer } from "./McpToolAccess.testkit.ts";
const environmentId = EnvironmentId.make("synthetic-owner");
const providerInstanceId = ProviderInstanceId.make("codex");
const finance = ThreadId.make("private-finance-thread");
const sales = ThreadId.make("synthetic-sales");
const profile = {
  groupName: "Shared label",
  source: null,
  threshold: 1,
  windowMinutes: 10,
  threadId: null,
};
const host = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NodeHttpServer.layerTest,
  Layer.succeed(ServerEnvironment, {
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.die("unused"),
  }),
);
const synthetic = ServerConfig.layerTest(process.cwd(), { prefix: "bot-guard-" }).pipe(
  Layer.provideMerge(host),
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const registrations = Layer.merge(McpHttpServer.layerTools, McpHttpServer.layerToolSearch);
const services = Layer.mergeAll(
  liveThreadsLayer,
  toolRegistrationServices,
  McpProviderSessions.layer,
  ServerSettings.layerTest(),
);
const profileFixture = (withMemory: boolean) =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* Bots.withStore(stateDir, (store) =>
      Effect.gen(function* () {
        for (const [name, threadId] of [
          ["Sales", sales],
          ["Finance", finance],
        ] as const) {
          yield* store.create({ ...profile, name, goal: "Goal " + name, memory: "NOTE-" + name });
          yield* store.bindDedicated(name, yield* store.launchKey(name), threadId);
        }
        yield* store.create({
          ...profile,
          name: "Legacy",
          goal: "Generic",
          threadId: "manually-linked",
        });
      }),
    );
    yield* fs.writeFileString(path.join(stateDir, "bots", "restrict-agents"), "");
    const access = yield* Bots.openAccess(stateDir);
    if (withMemory) yield* access.enroll(environmentId);
    if (withMemory) yield* fs.writeFileString(path.join(stateDir, "bots", "memory-evaluation"), "");
    const memory = withMemory ? yield* Memory.open(stateDir, environmentId) : undefined;
    const registry = Context.get(
      yield* Layer.build(Registry.restrictedLayer(access, memory)),
      Registry.McpSessionRegistry,
    );
    const issue = (threadId: ThreadId, subagent = false) =>
      registry.issue({
        threadId,
        providerInstanceId,
        subagent,
        capabilities: new Set(["device", "preview"]),
      });
    return { stateDir, access, registry, issue, memory };
  });
const fixture = profileFixture(false);

it.effect(
  "persists bot UUIDs across a reopen, fences generations and never upgrades a stale session",
  () =>
    Effect.gen(function* () {
      const { stateDir, registry, access, issue } = yield* fixture;
      const token = (thread: ThreadId, sub = false) =>
        issue(thread, sub).pipe(Effect.map((r) => r.config.authorizationHeader.slice(7)));
      const first = yield* token(finance);
      const scope = yield* registry.resolve(first);
      const before = scope?.thread.botPrincipal;
      expect(before?.botId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(scope?.capabilities).toEqual(new Set(["orchestration"]));
      expect(yield* (yield* Bots.makeThreadContext(stateDir))(finance)).toBe("");
      expect(yield* registry.resolve(yield* token(finance, true))).toBeUndefined();
      expect(
        yield* registry.resolve(yield* token(ThreadId.make("manually-linked"))),
      ).toBeUndefined();
      expect(yield* registry.resolve(yield* token(ThreadId.make("unknown")))).toBeUndefined();
      const reopened = yield* Bots.openAccess(stateDir);
      expect(yield* reopened.resolve(environmentId, finance)).toEqual(before);
      const other = EnvironmentId.make("other");
      expect(yield* reopened.enroll(other)).toBe(false);
      expect(yield* reopened.resolve(other, finance)).toBeUndefined();
      yield* Bots.withStore(stateDir, (store) =>
        Effect.gen(function* () {
          yield* store.setPaused("Finance", true);
          expect(yield* registry.resolve(first)).toBeUndefined();
          yield* store.setPaused("Finance", false);
          yield* registry.touch(finance);
          expect(yield* registry.resolve(first)).toBeUndefined();
          const second = yield* token(finance);
          expect(yield* registry.resolve(second)).toBeDefined();
          yield* store.configure("Finance", { threadId: null });
          expect(yield* registry.resolve(second)).toBeUndefined();
          const nextKey = yield* store.launchKey("Finance");
          yield* store.bindDedicated("Finance", nextKey, "replacement");
          const next = yield* access.resolve(environmentId, "replacement");
          expect(next?.botId).toBe(before?.botId);
          expect(next!.generation).toBeGreaterThan(before!.generation);
          yield* store.remove("Finance");
          yield* store.create({ ...profile, name: "Finance", goal: "Replacement" });
          const key = yield* store.launchKey("Finance");
          expect((yield* Effect.flip(store.bindDedicated("Finance", key, finance)))._tag).toBe(
            "BotError",
          );
          yield* store.bindDedicated("Finance", key, "third");
          expect((yield* access.resolve(environmentId, "third"))!.botId).not.toBe(before?.botId);
          expect(yield* registry.resolve(first)).toBeUndefined();
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.effect(
  "does not share a bot identity between profiles or revive expired restricted credentials",
  () =>
    Effect.gen(function* () {
      const { access } = yield* fixture;
      const first = (yield* access.resolve(environmentId, finance))!;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "bot-secondary-" });
      yield* Bots.withStore(root, (store) =>
        Effect.gen(function* () {
          yield* store.create({ ...profile, name: "Finance", goal: "Synthetic" });
          yield* store.bindDedicated("Finance", yield* store.launchKey("Finance"), finance);
          yield* store.access.enroll(environmentId);
          const second = (yield* store.access.resolve(environmentId, finance))!;
          expect(second.owner).not.toBe(first.owner);
          expect(BotAccess.matches(first, second)).toBe(false);
        }),
      );
      let now = 0;
      const registry = yield* Registry.__testing.make({
        botResolver: () => Effect.succeed(first),
        now: () => now,
        livenessWindowMs: 100,
      });
      const token = (yield* registry.issue({
        threadId: finance,
        providerInstanceId,
      })).config.authorizationHeader.slice(7);
      expect(yield* registry.resolve(token)).toBeDefined();
      now = 101;
      yield* registry.touch(finance);
      expect(yield* registry.resolve(token)).toBeUndefined();
      yield* registry.touch(finance);
      expect(yield* registry.resolve(token)).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);

it.effect(
  "denies scanner, transcript import and native provider resume without constructing an adapter",
  () =>
    Effect.gen(function* () {
      const scanner = yield* AgentSessionScanner.AgentSessionScanner;
      const importer = yield* AgentSessionImporter.AgentSessionImporter;
      expect((yield* Effect.flip(scanner.scan))._tag).toBe("AgentSessionScanError");
      expect(
        (yield* Effect.flip(
          importer.importRecentAgentThreads({ projectId: ProjectId.make("synthetic") }),
        ))._tag,
      ).toBe("AgentSessionScanError");
      expect(
        (yield* Effect.flip(
          importer.importNativeHistory({ threadId: finance, workspaceRoot: "/synthetic" }),
        ))._tag,
      ).toBe("OrchestratorProjectionError");
    }).pipe(Effect.provide(RuntimeLayer.restrictedHistory)),
);

const probes = (threadId: string, name: string, needle: string) =>
  [
    ["t3_thread_read", { threadId }],
    ["t3_thread_read", { threadId, view: "activity", itemId: needle }],
    ["t3_thread_search", { query: needle }],
    ["t3_thread_list", { search: needle }],
    ["t3_thread_wait", { threadId }],
    ["t3_thread_transfer", { action: "status", threadId }],
    [
      "t3_thread_send_attachments",
      {
        threadId,
        attachments: [
          { id: needle, type: "image", name: needle, mimeType: "image/png", sizeBytes: 6 },
        ],
      },
    ],
    ["t3_attachment_discard", { attachmentId: needle }],
    [
      "t3_attachment_prepare_upload",
      { upload: { type: "image", name: needle, mimeType: "image/png", sizeBytes: 6 } },
    ],
    ["t3_bot_get", { name }],
    ["t3_bot_get", { name, includeMemory: true }],
    ["t3_bot_list", { name, all: true }],
    ["t3_bot_reply", { threadId, runId: needle }],
    ["t3_bot_send", { threadId, name, message: needle }],
    ["t3_bot_tools", { name, threadId, section: "mcpServers", tool: needle, enabled: true }],
    ["t3_bot_update", { name, threadId, memory: needle }],
    ["t3_bot_delete", { name, threadId }],
    ["t3_bot_watch", { name, threadId, server: needle, operation: "resume" }],
    ["t3_thread_read", { threadId, environmentId: needle }],
    ["t3_thread_send", { threadId, message: needle }],
    ["delegate_task", { task: needle }],
    ["tool_call", { name: "t3_thread_read", arguments: { threadId } }],
    ["tool_search", { query: needle }],
    ["t3_bot_case", { threadId, name, action: "resolve", episode: needle }],
    ["t3_bot_create", { name, goal: needle }],
  ] as const;

it.live(
  "hides cross-bot targets on 1,000 authenticated HTTP MCP probes before lookup, ranking, forwarding or mutation",
  () =>
    Effect.gen(function* () {
      const { stateDir, registry, issue, access, memory } = yield* profileFixture(true);
      const key = "Etiqueta";
      for (const [thread, value] of [
        [sales, "ventas-locales"],
        [finance, "privado-finanzas"],
      ] as const) {
        const principal = yield* access.resolve(environmentId, thread);
        yield* memory!.request(principal!, { kind: "save", key, value }, "owner:fixture-" + thread);
      }
      const layer = McpHttpServer.layerMcpTransport(registrations).pipe(
        Layer.provide(services),
        Layer.provide(Layer.succeed(Registry.McpSessionRegistry, registry)),
      );
      yield* HttpRouter.serve(layer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const client = yield* HttpClient.HttpClient;
      const headers = {
        authorization: (yield* issue(sales)).config.authorizationHeader,
        accept: "application/json, text/event-stream",
      };
      const request = (method: string, params: unknown, extra: Record<string, string> = {}) =>
        client.post("/mcp", {
          headers: { ...headers, ...extra },
          body: HttpBody.text(
            encode({ jsonrpc: "2.0", id: 1, method, params }),
            "application/json",
          ),
        });
      const init = yield* request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "probe", version: "1" },
      });
      expect(init.status).toBe(200);
      const session = {
        "mcp-session-id": init.headers["mcp-session-id"]!,
        "mcp-protocol-version": "2025-06-18",
      };
      const call = Effect.fn("probe")(function* (name: string, args: unknown) {
        const res = yield* request("tools/call", { name, arguments: args }, session);
        return yield* res.text;
      });
      const listed = yield* (yield* request("tools/list", {}, session)).text;
      expect(listed).toContain("t3_bot_get");
      expect(listed).toContain("t3_bot_memory");
      // The evaluation profile stays read-only even though basic memory can write.
      expect(yield* call("t3_bot_memory", { kind: "save", key, value: "forged" })).toMatch(
        /"error"|"isError":true/,
      );
      const fact = yield* call("t3_bot_memory", { kind: "get", key });
      expect(fact).toContain("ventas-locales");
      expect(fact).not.toContain("privado-finanzas");
      expect(yield* call("t3_bot_memory", { kind: "get", key, scope: "team:other" })).not.toContain(
        "ventas-locales",
      );
      expect(listed).not.toContain("t3_thread_read");
      expect(listed).not.toContain("t3_bot_route");
      expect(yield* call("t3_bot_route", {})).toContain('"error"');
      const own = yield* call("t3_bot_get", { name: "Sales" });
      expect(own).toContain("Goal Sales");
      expect(own).not.toContain("NOTE-");
      const directory = yield* call("t3_bot_list", { all: true });
      expect(directory).toContain(sales);
      expect(directory).not.toContain(finance);
      expect(yield* call("t3_bot_get", { name: "Sales", includeMemory: true })).not.toContain(
        "NOTE-",
      );
      const stateless = (name: string, args: unknown) =>
        request(
          "tools/call",
          {
            name,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "fixture", version: "1" },
            },
          },
          {
            "t3-sender-thread": environmentId + "/" + finance + "/Finance",
            "mcp-method": "tools/call",
            "mcp-name": name,
            "mcp-protocol-version": "2026-07-28",
            [MCP_TOOL_EXPOSURE_HEADER]: "deferred-proxy",
          },
        ).pipe(Effect.flatMap((res) => res.text));
      expect(yield* stateless("t3_bot_get", { name: "Sales" })).toContain("Goal Sales");
      const forbidden = yield* stateless("t3_bot_get", { name: "Finance" });
      expect(forbidden).toContain('"error"');
      expect(forbidden).toEqual(yield* stateless("t3_bot_get", { name: "Nobody" }));
      expect(
        yield* stateless("tool_call", { name: "t3_bot_get", arguments: { name: "Finance" } }),
      ).toContain('"error"');
      expect(
        (yield* request("tools/list", {}, { ...session, authorization: "Bearer unrecognized" }))
          .status,
      ).toBe(403);
      const absent = probes("missing", "Nobody", "other");
      const denials = yield* Effect.forEach(absent, ([tool, args]) => call(tool, args));
      for (const denied of denials) {
        expect(denied).toContain('"error"');
        expect(denied).not.toContain('"result"');
      }
      let total = 0;
      const targets = yield* Bots.withStore(stateDir, (store) =>
        Effect.forEach(
          Array.from({ length: 40 }, (_, i) => i),
          (i) =>
            Effect.gen(function* () {
              const name = "Private-" + i;
              const thread = "thread-private-" + i;
              const needle = "private-needle-" + i;
              yield* store.create({
                ...profile,
                name,
                goal: needle,
                memory: needle,
                source: "fixture",
              });
              yield* store.bindDedicated(name, yield* store.launchKey(name), thread);
              yield* store.signal({ name, source: "fixture", episode: needle, event: needle });
              return { name, thread, needle };
            }),
        ),
      );
      for (const { name, thread, needle } of targets) {
        const cases = probes(thread, name, needle);
        yield* Effect.forEach(
          cases,
          ([tool, args], index) =>
            Effect.gen(function* () {
              const body = yield* call(tool, args);
              expect(body, tool).toEqual(denials[index]);
              total++;
            }),
          { concurrency: 4, discard: true },
        );
      }
      expect(total).toBe(1000);
      yield* Bots.withStore(stateDir, (store) =>
        Effect.gen(function* () {
          for (const { name, needle } of targets) {
            expect((yield* store.get(name)).memory).toBe(needle);
            expect((yield* store.inbox(name)).length).toBe(1);
          }
          expect((yield* store.get("Finance")).memory).toBe("NOTE-Finance");
          expect(yield* store.watches.list()).toEqual([]);
          yield* store.setPaused("Sales", true);
        }),
      );
      expect((yield* request("tools/list", {}, session)).status).toBe(403);
    }).pipe(Effect.scoped, Effect.provide(synthetic)),
);
