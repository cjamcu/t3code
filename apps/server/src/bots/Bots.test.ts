import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Bots from "./Bots.ts";

const layer = Bots.layer.pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
const profile = {
  name: "monitor",
  source: "support",
  goal: "Summarize the reports",
  threshold: 2,
  windowMinutes: 10,
  threadId: null,
};
const first = { name: profile.name, source: profile.source, episode: "outage-1", event: "a" };

it.effect("counts distinct reports in one rolling window without pooling bots or episodes", () =>
  Effect.gen(function* () {
    const bots = yield* Bots.Bots;
    yield* bots.create(profile);
    yield* bots.create({ ...profile, name: "other" });
    const add = (event: string) => bots.signal({ ...first, event });
    assert.deepEqual(yield* add("a"), { status: "waiting", count: 1 });
    yield* TestClock.adjust("11 minutes");
    assert.deepEqual(yield* add("b"), { status: "waiting", count: 1 });
    assert.equal((yield* add("a")).status, "duplicate");
    assert.equal((yield* bots.signal({ ...first, source: "other", event: "c" })).status, "ignored");
    assert.equal((yield* bots.signal({ ...first, name: "other" })).status, "waiting");
    assert.equal((yield* bots.signal({ ...first, episode: "outage-2" })).status, "waiting");
    yield* bots.setPaused(profile.name, true);
    assert.equal((yield* add("c")).status, "paused");
    yield* bots.setPaused(profile.name, false);
    assert.deepEqual(yield* add("c"), { status: "ready", count: 2 });
    assert.equal((yield* bots.inbox()).length, 1);
    yield* bots.resolve(profile.name, first.episode);
    assert.equal((yield* add("d")).status, "closed");
    assert.deepEqual(yield* bots.inbox(), []);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "closing a partial episode blocks late reports and deleting a bot removes its history",
  () =>
    Effect.gen(function* () {
      const bots = yield* Bots.Bots;
      yield* bots.create(profile);
      yield* bots.signal(first);
      yield* bots.resolve(first.name, first.episode);
      assert.equal((yield* bots.signal({ ...first, event: "b" })).status, "closed");
      yield* bots.signal({ ...first, episode: "next" });
      yield* bots.remove(first.name);
      yield* bots.create(profile);
      assert.equal((yield* bots.signal(first)).status, "waiting");
      assert.equal(
        (yield* bots.signal({ ...first, episode: "next", event: "b" })).status,
        "waiting",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "one delivery wins a burst and only an explicit retry can reclaim a failed delivery",
  () =>
    Effect.gen(function* () {
      const bots = yield* Bots.Bots;
      yield* bots.create({ ...profile, threadId: "chat", threshold: 1 });
      const results = yield* Effect.all(
        [bots.signal(first), bots.signal({ ...first, event: "b" })],
        { concurrency: "unbounded" },
      );
      const delivery = results.find((result) => result.status === "sending");
      assert.isDefined(delivery);
      assert.equal(results.filter((result) => result.status === "open").length, 1);
      yield* bots.finish(delivery, false);
      assert.equal((yield* bots.signal(first)).status, "open");
      yield* bots.setPaused(first.name, true);
      assert.equal((yield* Effect.flip(bots.retry(first.name, first.episode)))._tag, "BotError");
      yield* bots.setPaused(first.name, false);
      const retried = yield* bots.retry(first.name, first.episode);
      assert.equal(retried.key, delivery.key);
      assert.equal(retried.message, delivery.message);
      yield* TestClock.adjust("5 minutes");
      const recovered = yield* bots.retry(first.name, first.episode);
      yield* bots.finish(retried, false);
      assert.equal((yield* bots.inbox())[0]?.status, "sending");
      yield* bots.finish(recovered, true);
      assert.equal((yield* Effect.flip(bots.retry(first.name, first.episode)))._tag, "BotError");
      assert.equal((yield* bots.inbox())[0]?.status, "sent");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps an individual bot's memory across direct requests and activations without pooling profiles",
  () =>
    Effect.gen(function* () {
      const bots = yield* Bots.Bots;
      const linked = {
        ...profile,
        threadId: "one",
        groupName: "Ops",
        memory: "Check logs",
        threshold: 1,
      };
      yield* bots.create(linked);
      yield* bots.create({ ...linked, name: "other", threadId: "two", memory: "Check metrics" });
      assert.include((yield* bots.message("other", "question")).message, "Check metrics");
      const event = yield* bots.signal(first);
      assert.equal(event.status, "sending");
      if (event.status !== "sending") return;
      assert.include(event.message, "Check logs");
      assert.notInclude(event.message, "Check metrics");
      yield* bots.finish(event, true);
      yield* bots.configure(profile.name, { goal: "x".repeat(8000), memory: "y".repeat(8000) });
      assert.equal(
        (yield* Effect.flip(bots.message(profile.name, "z".repeat(110000))))._tag,
        "BotError",
      );
      yield* bots.configure(profile.name, { groupName: null, memory: null, goal: profile.goal });
      assert.equal(
        (yield* bots.message(profile.name, "question")).message,
        profile.goal + "\n\nquestion",
      );
      assert.isNull((yield* bots.get(profile.name)).groupName);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "ignores a stale launch after recreation and prevents linking another profile to a dedicated thread",
  () =>
    Effect.gen(function* () {
      const bots = yield* Bots.Bots;
      yield* bots.create(profile);
      const key = yield* bots.launchKey(profile.name);
      assert.equal(yield* bots.launchKey(profile.name), key);
      yield* bots.remove(profile.name);
      yield* bots.create(profile);
      assert.equal(
        (yield* Effect.flip(bots.bindDedicated(profile.name, key, "old")))._tag,
        "BotError",
      );
      yield* bots.bindDedicated(profile.name, yield* bots.launchKey(profile.name), "new");
      assert.equal(
        (yield* Effect.flip(bots.create({ ...profile, name: "other", threadId: "new" })))._tag,
        "BotError",
      );
      yield* bots.configure(profile.name, { threadId: null });
      yield* bots.create({ ...profile, name: "other", threadId: "new" });
    }).pipe(Effect.provide(layer)),
);

it("only reuses notes after confirmed delivery in the same uncompacted history", () => {
  const cache = Bots.makeProfileDeliveryCache();
  const input = {
    threadId: "one",
    nativeId: "session",
    profile: "Long notes",
    compactedAt: "",
    accepted: (id: string) => id === "sent",
  };
  const first = cache.prepare(input);
  assert.equal(first.prefixFor("session"), input.profile);
  assert.equal(cache.prepare(input).prefixFor("session"), input.profile);
  first.accepted("session", "sent");
  assert.equal(cache.prepare(input).prefixFor("session"), "");
  assert.equal(cache.prepare(input).prefixFor("recovered"), input.profile);
  for (const change of [
    { accepted: () => false },
    { threadId: "other" },
    { compactedAt: "summary" },
    { compactedAt: undefined },
    { nativeId: undefined },
  ]) {
    assert.equal(cache.prepare({ ...input, ...change }).prefixFor("session"), input.profile);
  }
  assert.equal(cache.prepare({ ...input, profile: "Edited" }).prefixFor("session"), "Edited");
});
