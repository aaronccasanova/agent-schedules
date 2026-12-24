import * as assert from "node:assert/strict";
import * as test from "node:test";
import * as timers from "node:timers/promises";

import { createScheduler } from "../packages/core/src/index.mjs";
import { openSqliteStore } from "../packages/storage-sqlite/src/index.mjs";

import { createDeliveryFixture } from "./create-delivery-fixture.mjs";

for (const [boundary, missingHandler] of [
  ["getDueSchedules", false],
  ["getNextEvaluationAt", false],
  ["getDueSchedules", true],
]) {
  const backlog = missingHandler ? "deferred retries and a missing handler" : "deferred retries";

  test.test(`a missed write after ${boundary} wakes a cached sweep with ${backlog}`, { timeout: 10_000 }, async (context) => {
    const baseTime = Date.parse("2026-01-01T00:00:00Z");
    let elapsedMs = 0;
    const clock = { now: () => baseTime + elapsedMs, monotonicNow: () => elapsedMs };
    const fixture = await createDeliveryFixture(context, {
      clock, random: () => 1, settings: { admissionBatchSize: 2 },
      adapter: () => ({ outcome: "busy", effect: "none" }),
    });

    await fixture.createAction("receiver");

    for (let index = 0; index < 4; index += 1) {
      await fixture.createSchedule(`deferred-${index}`, "receiver", { policies: { retry: { initialBackoffMs: 60_000 } } });
    }

    const prepared = await fixture.call("stepEngine", { maxAttempts: 4 });

    assert.equal(prepared.attemptsSettled, 4);
    assert.equal((await fixture.call("listDeliveries", { states: ["retrying"] })).items.length, 4);

    if (missingHandler) {
      await fixture.createAction("offline", {
        kind: "handler", name: "unregistered", acceptanceBoundary: "durableInput", replaySafety: { mode: "repeatSafe" },
      });
      await fixture.createSchedule("skipped", "offline");

      const skipped = await fixture.call("stepEngine");

      assert.equal(skipped.attemptsStarted, 0);
      assert.equal(skipped.engine.skippedBindingCount, 1);
    }

    const store = await openSqliteStore({ databaseFilePath: fixture.databaseFilePath });
    const observedStore = Object.create(store);
    const invocations = [];
    const done = Promise.withResolvers();
    let createdAt;

    observedStore.watchChanges = undefined;
    observedStore[boundary] = async (selection) => {
      const result = await store[boundary](selection);

      // Insert through a separate connection, after the first sweep but before sleep.
      if (createdAt === undefined && elapsedMs >= 1000) {
        createdAt = elapsedMs;
        await fixture.createSchedule("urgent", "receiver", {
          time: { kind: "at", at: new Date(clock.now()).toISOString() }, policies: { maximumLatenessMs: 500 },
        });
      }

      return result;
    };

    const scheduler = createScheduler({
      clock,
      adapter(config, envelope) {
        invocations.push({ scheduleId: envelope.scheduleId, elapsedMs });

        return { outcome: "accepted", effect: "accepted" };
      },
      async wait(milliseconds) {
        if (milliseconds > 0 && elapsedMs >= 2000) done.resolve();
        else elapsedMs += milliseconds;

        await timers.setImmediate();
      },
    });

    try {
      const engine = await scheduler.startEngine(observedStore);

      await Promise.race([done.promise, engine.completion]);
      const completion = await engine.stop();

      assert.ok(completion.ok, JSON.stringify(completion.error));
      assert.equal(createdAt, 1000);
      assert.deepEqual(invocations, [{ scheduleId: "urgent", elapsedMs: createdAt }]);
      assert.equal((await fixture.call("listDeliveries", { scheduleId: "urgent" })).items[0].state, "accepted");
    } finally {
      await store.close();
    }
  });
}
