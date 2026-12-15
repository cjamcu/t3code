import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as Clock from "effect/Clock";
import * as Bots from "./Bots.ts";
import * as Memory from "./BotMemory.ts";

const env = EnvironmentId.make("isolated-fixture");
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-" });
  const [a, b, c] = yield* Bots.withStore(dir, (store) =>
    Effect.gen(function* () {
      yield* store.access.enroll(env);
      return yield* Effect.forEach(["Primero", "Segundo", "Tercero"], (name) =>
        Effect.gen(function* () {
          const id = ThreadId.make("fixture-" + name);
          yield* store.create({
            name,
            goal: "fixture",
            memory: "nota manual",
            threadId: null,
            source: null,
            threshold: 1,
            windowMinutes: 1,
          });
          yield* store.bindDedicated(name, yield* store.launchKey(name), id);
          return (yield* store.access.resolve(env, id))!;
        }),
      );
    }),
  );
  const flag = path.join(dir, "bots", "memory-evaluation");
  yield* fs.writeFileString(path.join(dir, "bots", "restrict-agents"), "");
  expect(yield* Effect.flip(Memory.open(dir, env))).toMatchObject({
    message: "Memory unavailable.",
  });
  yield* fs.writeFileString(flag, "");
  return { dir, flag, a: a!, b: b!, c: c! };
});
const key = "Categoría Café Lunar";
const initial = { kind: "save", key, value: "Restaurantes", validFrom: 1 } as const;
const correction = {
  kind: "correct",
  key,
  value: "Cafeterías",
  expectedRevision: 1,
  validFrom: 3,
} as const;
const query = "¿En qué categoría va Café Lunar?";

it.live(
  "persists effective versions, checks in-flight answers and keeps permanent forget separate from undo",
  () =>
    Effect.gen(function* () {
      const { dir, a, b } = yield* setup;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const host = yield* Memory.open(dir, env);
          yield* Effect.flip(host.request(a, initial));
          const saved = yield* host.request(a, initial, "manual-1");
          expect(saved.entries[0]).toMatchObject({
            revision: 1,
            key,
            source: "manual-1",
            scope: "private",
          });
          expect(yield* host.request(a, initial, "manual-1")).toEqual(saved);
          yield* Effect.flip(host.request(a, { ...initial, value: "Otro" }, "manual-1"));
          const snapshot = yield* host.snapshot(a, query);
          expect(snapshot.context).toContain("Restaurantes");
          yield* snapshot.validate;
          const updates = yield* Effect.all(
            [host.request(a, correction, "manual-2"), host.request(a, correction, "manual-3")],
            { concurrency: 2, mode: "result" },
          );
          expect(updates.map((x) => x._tag).sort()).toEqual(["Failure", "Success"]);
          yield* Effect.flip(snapshot.validate);
          expect(yield* host.recall(b, query)).toBe("");
        }),
      );
      const host = yield* Memory.open(dir, env);
      const get = (asOf: number) => host.request(a, { kind: "get", key, asOf });
      expect((yield* get(2)).entries[0]).toMatchObject({ value: "Restaurantes", validUntil: 3 });
      const same = yield* host.request(a, { ...correction, expectedRevision: 2 }, "again");
      expect(same.entries[0]?.revision).toBe(2);
      expect((yield* get(3)).entries[0]?.value).toBe("Cafeterías");
      expect(yield* host.recall(a, query)).toContain("Cafeterías");
      expect(yield* host.recall(a, "Restaurantes")).toBe("");
      const undo = yield* host.request(
        a,
        { kind: "revert", key, expectedRevision: 2, revision: 1 },
        "undo",
      );
      expect(undo.entries[0]).toMatchObject({ revision: 3, value: "Restaurantes", source: "undo" });
      const history = { kind: "history", key } as const;
      expect((yield* host.request(a, history)).entries.map((e) => e.revision)).toEqual([3, 2, 1]);
      const forget = { kind: "forget", key, expectedRevision: 3 } as const;
      expect(yield* host.request(a, forget, "purge")).toEqual({ entries: [], forgotten: true });
      expect(yield* host.request(a, forget, "purge")).toEqual({ entries: [], forgotten: true });
      yield* Effect.flip(host.request(a, initial, "manual-1"));
      yield* Effect.flip(
        host.request(a, { kind: "revert", key, revision: 1, expectedRevision: 3 }, "undo-2"),
      );
      expect(yield* host.request(a, history)).toEqual({ entries: [] });
      expect(yield* host.recall(a, query)).toBe("");
      expect((yield* get(2)).entries).toEqual([]);
      const profile = yield* Bots.withStore(dir, (store) => store.get(a.name));
      expect(profile.memory).toBe("nota manual");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("enforces real ACLs, scope separation, expiry, revocation and the two host gates", () =>
  Effect.gen(function* () {
    const { dir, a, b, c, flag } = yield* setup;
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.flip(Memory.open(dir, EnvironmentId.make("other")));
    const host = yield* Memory.open(dir, env);
    const scope = "team:catalogo";
    yield* host.grant(a, scope, "write");
    yield* host.grant(b, scope, "read");
    const save = {
      kind: "save",
      scope,
      key: "Precio Aurora",
      value: "24900 COP",
      validFrom: 15,
      validUntil: 22,
    } as const;
    yield* Effect.flip(host.request(b, save, "attempt"));
    yield* host.request(a, save, "approved");
    const get = { kind: "get", scope, key: save.key } as const;
    const active = yield* host.request(b, { ...get, asOf: 16 });
    expect(active.entries[0]?.value).toBe("24900 COP");
    expect(active.entries[0]?.source).not.toBe("approved");
    expect((yield* host.request(b, { ...get, asOf: 22 })).entries).toEqual([]);
    yield* Effect.flip(host.request(c, get));
    expect((yield* host.request(c, { kind: "get", key: save.key })).entries).toEqual([]);
    yield* host.request(
      a,
      { kind: "save", scope, key: "Precio Valor", value: "100 COP" },
      "new-price",
    );
    expect(yield* host.recall(b, "precio Tarifa", scope)).toBe("");
    const waiting = yield* host.snapshot(b, "precio Valor", scope);
    expect(waiting.context).toContain("100 COP");
    const sharedTurn = yield* host.turnSnapshot(b, "precio Valor");
    expect(sharedTurn.context).toContain("100 COP");
    expect((yield* host.turnSnapshot(c, "precio Valor")).context).toBe("");
    yield* host.grant(b, scope, "none");
    yield* Effect.flip(sharedTurn.validate);
    expect((yield* host.turnSnapshot(b, "precio Valor")).context).toBe("");
    yield* Effect.flip(waiting.validate);
    yield* host.grant(b, scope, "read");
    yield* Effect.flip(waiting.validate);
    yield* Effect.flip(sharedTurn.validate);
    yield* host.grant(a, "global", "write");
    yield* host.grant(c, "global", "read");
    yield* Effect.flip(host.request(a, { ...initial, scope: "global" }, "never"));
    yield* host.request(
      a,
      { kind: "save", scope: "global", key: "Idioma", value: "Español" },
      "locale",
    );
    expect(yield* host.recall(c, "idioma", "global")).toContain("Español");
    expect(yield* host.recall(c, "idioma")).toBe("");
    expect((yield* host.turnSnapshot(c, "idioma")).context).toContain("Español");
    expect((yield* host.turnSnapshot(b, "idioma")).context).toBe("");
    yield* host.request(c, { kind: "save", key: "Idioma", value: "Inglés" }, "locale-conflict");
    expect((yield* host.turnSnapshot(c, "idioma")).context).toBe("");
    yield* host.grant(c, "global", "none");
    expect((yield* host.turnSnapshot(c, "idioma")).context).toContain("Inglés");
    yield* Effect.flip(host.recall(c, "idioma", scope));
    yield* Effect.flip(host.request({ ...a, threadId: b.threadId }, get));
    yield* Effect.flip(host.request({ ...a, revision: a.revision + 1 }, get));
    yield* Bots.withStore(dir, (s) => s.setPaused(a.name, true));
    yield* Effect.flip(host.request(a, get));
    yield* Bots.withStore(dir, (s) => s.setPaused(a.name, false));
    yield* Effect.flip(host.request(a, get));
    yield* fs.remove(flag);
    yield* Effect.flip(host.recall(c, "idioma", "global"));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "evaluates repeated private preferences without promoting inferred values or changing permissions",
  () =>
    Effect.gen(function* () {
      const { a, b, dir } = yield* setup;
      const host = yield* Memory.open(dir, env);
      const choice = (n: number, text = "Prefiero una tabla", conversation = "alpha") => ({
        sequence: n,
        source: "decision-" + n,
        conversation,
        text,
        author: "owner" as const,
        original: true,
      });
      expect(yield* host.evaluate(a, choice(1))).toBeNull();
      expect(yield* host.evaluate(a, choice(1))).toBeNull();
      expect(yield* host.evaluate(a, choice(2))).toBeNull();
      expect(
        yield* host.evaluate(a, { ...choice(3, undefined, "beta"), author: "bot" }),
      ).toBeNull();
      expect(
        yield* host.evaluate(a, { ...choice(4, undefined, "beta"), original: false }),
      ).toBeNull();
      expect(yield* host.evaluate(a, choice(5, "Prefiero acceso total", "beta"))).toBeNull();
      expect(yield* host.evaluate(a, choice(6, undefined, "beta"))).toMatchObject({
        count: 3,
        key: "formato",
        value: "tabla",
      });
      expect(yield* host.evaluate(a, choice(7, "Prefiero lista", "beta"))).toBeNull();
      expect(yield* host.evaluate(b, choice(8, undefined, "beta"))).toBeNull();
      expect(yield* host.recall(a, "formato")).toBe("");
      yield* Effect.flip(host.recall(a, "formato", "global"));
      yield* host.request(a, { kind: "save", key: "formato", value: "lista" }, "explicit");
      yield* host.request(a, { kind: "forget", key: "formato", expectedRevision: 1 }, "forget");
      for (let i = 9; i < 14; i++)
        expect(yield* host.evaluate(a, choice(i, undefined, "conv-" + i))).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "exercises scoped Spanish retrieval and one thousand cross-bot probes on synthetic SQLite fixtures",
  () =>
    Effect.gen(function* () {
      const { dir, a, b } = yield* setup;
      const host = yield* Memory.open(dir, env);
      yield* host.request(a, initial, "action-1");
      yield* host.request(b, { kind: "save", key: "nombre prueba", value: "otro" }, "manual");
      const names =
        "Aurora Granada Bosque Nieve Jazmín Luna Mirlo Alameda Faro Brújula Cerezo Olivo Cometa Coral Tucán Marea Alameda2 Menta Nogal Marfil".split(
          " ",
        );
      for (const [i, name] of names.entries()) {
        yield* host.request(
          a,
          { kind: "save", key: "Precio " + name, value: "COP " + (9000 + i) },
          "test-" + i,
        );
      }
      const path = yield* Path.Path;
      const seed = Effect.fnUntraced(function* (start: number, end: number) {
        const sql = yield* SqlClient.SqlClient;
        const [space] = yield* sql<{
          slot: string;
        }>`SELECT slot FROM bot_memory_keys WHERE key=${key}`;
        const slot = space!.slot;
        const table = sql("bot_memory_fts_" + slot);
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`WITH RECURSIVE docs(i) AS (SELECT ${start} UNION ALL SELECT i+1 FROM docs WHERE i<${end})
         INSERT INTO bot_memory_keys(slot,norm,key,id,head)
         SELECT ${slot},'precio caso '||i,'precio caso '||i,'mock-'||i,1 FROM docs`;
            yield* sql`INSERT INTO bot_memory_versions(id,revision,value,source,recordedAt,validFrom)
        SELECT k.id,1,'entidad '||k.id,'fixture',1,1 FROM bot_memory_keys k WHERE k.slot=${slot}
         AND k.id LIKE 'mock-%' AND CAST(substr(k.id,6) AS INTEGER)>=${start}`;
            yield* sql`INSERT INTO ${table}(rowid,label,body) SELECT v.seq,k.key,v.value FROM bot_memory_keys k JOIN bot_memory_versions v USING(id)
        WHERE k.slot=${slot} AND k.id LIKE 'mock-%' AND CAST(substr(k.id,6) AS INTEGER)>=${start}`;
          }),
        );
      });
      for (const [start, end] of [
        [1, 10000],
        [10001, 50000],
      ] as const) {
        yield* seed(start, end).pipe(
          Effect.provide(
            NodeSqliteClient.layer({ filename: path.join(dir, "bots", "bots.sqlite") }),
          ),
        );
        const elapsed: number[] = [];
        for (const [i, name] of names.entries()) {
          for (const prompt of [
            "precio " + name,
            "preico " + name,
            "tarifa de " + name,
            "¿Cuánto cuesta " + name + "?",
            "¿Qué vale " + name + "?",
          ]) {
            const t = yield* Clock.currentTimeNanos;
            const result = (yield* host.turnSnapshot(a, prompt)).context;
            elapsed.push(Number((yield* Clock.currentTimeNanos) - t) / 1e6);
            expect(result).toContain("COP " + (9000 + i));
            expect(Buffer.byteLength(result)).toBeLessThanOrEqual(600);
          }
          expect(yield* host.recall(a, "precio " + name + "z")).toBe("");
        }
        elapsed.sort((x, y) => x - y);
        yield* Effect.logInfo("Synthetic memory retrieval", {
          distractors: end,
          n: elapsed.length,
          p50: elapsed[49],
          p95: elapsed[94],
          p99: elapsed[98],
        });
      }
      for (let i = 0; i < 1000; i++) {
        const name = names[i % names.length]!;
        const order = [
          { kind: "get", key: "Precio " + name },
          { kind: "search", query: "precio " + name },
          { kind: "history", key: "Precio " + name },
          { kind: "search", query: "¿Qué vale " + name + "?" },
          { kind: "search", query: "tarifa de " + name, asOf: 1 },
        ] as const;
        expect(
          (yield* host.request(b, order[Math.floor(i / names.length) % order.length]!)).entries,
        ).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "accepts only the profile's shared SQLite writer and serializes simultaneous requests",
  () =>
    Effect.gen(function* () {
      const { a, dir } = yield* setup;
      const path = yield* Path.Path;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const host = yield* Memory.open(dir, env, sql);
        yield* host.request(a, initial, "first");
        const [captured, updated] = yield* Effect.all(
          [
            host.recall(a, query),
            host.request(a, correction, "next"),
            sql.withTransaction(sql`SELECT count(*) FROM bot_principals`),
          ],
          { concurrency: "unbounded" },
        );
        expect(captured).toContain(key);
        expect(updated.entries[0]?.revision).toBe(2);
        expect(yield* host.recall(a, query)).toContain("Cafeterías");
      }).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: path.join(dir, "bots", "bots.sqlite") })),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* Effect.flip(Memory.open(dir, env, sql));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
