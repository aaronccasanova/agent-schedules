import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import { createScheduler } from "../packages/core/src/index.mjs";
import { validateResult } from "../packages/core/src/validation.mjs";
import { openSqliteStore } from "../packages/storage-sqlite/src/index.mjs";

const baseTime = Date.parse("2026-12-16T00:00:00.000Z");

for (const unrelatedCount of [0, 80, 1280]) {
  test.test(`exact schedule lists ignore ${unrelatedCount} earlier unrelated deliveries and attempts`, async (context) => {
    const fixture = await createFixture(context);

    await fixture.produceHistory("background", unrelatedCount);
    await fixture.produceHistory("target", 1);

    const canceled = await fixture.call("cancelSchedule", { requestId: "cancel-target", scheduleId: "target", expectedControlRevision: "2" });

    assert.equal(canceled.state, "canceled");
    assert.equal(canceled.pendingDeliveryCount, 0);
    assert.equal(fixture.getInvocationCount(), unrelatedCount + 1);

    for (const operation of ["listDeliveries", "listAttempts"]) {
      const page = await fixture.call(operation, { scheduleId: "target", limit: 80 });
      const absentPage = await fixture.call(operation, { scheduleId: "absent", limit: 80 });

      assert.equal(page.items.length, 1);
      assert.equal(page.nextCursor, null);
      assert.deepEqual(absentPage.items, []);
      assert.equal(absentPage.nextCursor, null);
      assert.equal(absentPage.upperPosition, "0");
    }
  });
}

test.test("full scoped delivery pages ignore later records and preserve cursors across restart and insertion", async (context) => {
  const fixture = await createFixture(context);

  await fixture.produceHistory("target", 4);
  await fixture.produceHistory("later", 8);

  const completePage = await fixture.call("listDeliveries", { scheduleId: "target", limit: 4 });
  const firstPage = await fixture.call("listDeliveries", { scheduleId: "target", limit: 2 });

  assert.equal(completePage.items.length, 4);
  assert.equal(completePage.nextCursor, null);
  assert.equal(firstPage.upperPosition, "4");
  assert.ok(firstPage.nextCursor);

  await fixture.restart();
  await fixture.call("resumeSchedule", { requestId: "resume-target", scheduleId: "target", expectedControlRevision: "2" });
  fixture.advance(1000);
  await fixture.call("stepEngine", { maxAttempts: 32 });
  await fixture.call("pauseSchedule", { requestId: "pause-target-again", scheduleId: "target", expectedControlRevision: "3" });

  const secondPage = await fixture.call("listDeliveries", { cursor: firstPage.nextCursor, limit: 1 });
  const thirdPage = await fixture.call("listDeliveries", { cursor: secondPage.nextCursor, limit: 80 });

  assert.deepEqual([...firstPage.items, ...secondPage.items, ...thirdPage.items].map((item) => item.position), ["1", "2", "3", "4"]);
  assert.equal(thirdPage.nextCursor, null);
  assert.equal(thirdPage.upperPosition, "4");
  assert.equal((await fixture.execute("listDeliveries", { cursor: firstPage.nextCursor, scheduleId: "later" })).error.code, "INVALID_INPUT");
  assert.equal((await fixture.execute("listAttempts", { cursor: firstPage.nextCursor })).error.code, "CURSOR_INVALID");
  assert.equal((await fixture.execute("listDeliveries", { cursor: `${firstPage.nextCursor}x` })).error.code, "CURSOR_INVALID");

  const otherFixture = await createFixture(context);

  assert.equal((await otherFixture.execute("listDeliveries", { cursor: firstPage.nextCursor })).error.code, "CURSOR_INVALID");
});

test.test("scoped attempts retain their selection and upper bound across reopen", async (context) => {
  const fixture = await createFixture(context);

  await fixture.produceHistory("target", 3);
  await fixture.produceHistory("later", 4);

  const completePage = await fixture.call("listAttempts", { scheduleId: "target", limit: 3 });
  const firstPage = await fixture.call("listAttempts", { scheduleId: "target", limit: 1 });

  assert.equal(completePage.items.length, 3);
  assert.equal(completePage.nextCursor, null);

  await fixture.restart();
  await fixture.produceHistory("newer", 2);
  await fixture.call("resumeSchedule", { requestId: "resume-target", scheduleId: "target", expectedControlRevision: "2" });
  fixture.advance(1000);
  await fixture.call("stepEngine", { maxAttempts: 32 });

  const secondPage = await fixture.call("listAttempts", { cursor: firstPage.nextCursor, limit: 2 });

  assert.deepEqual(secondPage.items.map((attempt) => attempt.position), ["2", "3"]);
  assert.equal(secondPage.upperPosition, "3");
  assert.equal(secondPage.nextCursor, null);
  assert.ok(secondPage.items.every((attempt) => attempt._scheduleId === undefined));
});

test.test("delivery state, generation, and time filters keep their scoped candidate budget", async (context) => {
  const fixture = await createFixture(context);

  await fixture.produceHistory("unrelated", 80);
  await fixture.produceHistory("target", 4);

  const originalPage = await fixture.call("listDeliveries", { scheduleId: "target" });
  const firstPage = await fixture.call("listDeliveries", {
    scheduleId: "target", definitionGeneration: "1", states: ["accepted"],
    scheduledFrom: originalPage.items[2].scheduledAt, scheduledBefore: originalPage.items[3].scheduledAt,
    limit: 2,
  });

  assert.deepEqual(firstPage.items, []);
  assert.ok(firstPage.nextCursor);

  const secondPage = await fixture.call("listDeliveries", { cursor: firstPage.nextCursor, limit: 2 });

  assert.deepEqual(secondPage.items.map((delivery) => delivery.deliveryId), [originalPage.items[2].deliveryId]);
  assert.equal(secondPage.nextCursor, null);

  const unscopedPage = await fixture.call("listDeliveries", { limit: 2 });
  const deliveryAttempts = await fixture.call("listAttempts", { deliveryId: originalPage.items[0].deliveryId, limit: 2 });

  assert.ok(unscopedPage.items.every((delivery) => delivery.scheduleId === "unrelated"));
  assert.deepEqual(deliveryAttempts.items, []);
  assert.ok(deliveryAttempts.nextCursor);
});

test.test("scoped storage preserves huge decimal positions and uses the schedule-order index", async (context) => {
  const fixture = await createFixture(context);
  const store = await fixture.openStore();
  const positions = ["9", "10", "99", "100", "9007199254740992", "9007199254740993"];

  await store.commitManagement({
    counters: { attempts: "9007199254740994" },
    changes: { attempts: positions.map((position) => ({ attemptId: `attempt-${position}`, position, deliveryId: `delivery-${position}`, _scheduleId: "target", settledAt: new Date(baseTime).toISOString() })).concat([
      { attemptId: "unrelated", position: "9007199254740994", deliveryId: "unrelated", _scheduleId: "other", settledAt: new Date(baseTime).toISOString() },
    ]) },
  });

  assert.equal(await store.getUpperPosition("attempts", { scheduleId: "target" }), positions.at(-1));
  assert.equal(await store.getUpperPosition("attempts", { scheduleId: "absent" }), "0");
  assert.deepEqual((await store.scanRecords("attempts", { scheduleId: "target", afterPosition: "9", upperPosition: positions.at(-1), limit: 3 })).map((attempt) => attempt.position), ["10", "99", "100"]);
  assert.deepEqual((await store.scanRecords("attempts", { scheduleId: "target", afterPosition: "100", upperPosition: "9007199254740992", limit: 3 })).map((attempt) => attempt.position), ["9007199254740992"]);

  const database = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });

  try {
    for (const collection of ["deliveries", "attempts"]) {
      const plan = database.prepare(`EXPLAIN QUERY PLAN SELECT body,token FROM records WHERE collection=? AND schedule_id=?
        AND (length(position),position) > (length(?),?) AND (length(position),position) <= (length(?),?)
        ORDER BY length(position),position LIMIT ?`).all(collection, "target", "9", "9", positions.at(-1), positions.at(-1), 80).map((entry) => entry.detail).join("\n");
      const upperPlan = database.prepare("EXPLAIN QUERY PLAN SELECT position FROM records WHERE collection=? AND schedule_id=? ORDER BY length(position) DESC,position DESC LIMIT 1").all(collection, "absent").map((entry) => entry.detail).join("\n");

      assert.match(plan, /SEARCH records USING INDEX records_schedule_position \(collection=\? AND schedule_id=\?/);
      assert.doesNotMatch(plan, /SCAN |TEMP B-TREE/);
      assert.match(upperPlan, /USING COVERING INDEX records_schedule_position/);
      assert.doesNotMatch(upperPlan, /SCAN |TEMP B-TREE/);
    }
  } finally { database.close(); }
});

test.test("byte-limited scoped attempt pages return the unconsumed record on continuation", async (context) => {
  const fixture = await createFixture(context);

  await fixture.produceHistory("target", 1);

  const store = await fixture.openStore();
  const originalAttempt = (await store.scanRecords("attempts"))[0];
  const attempts = Array.from({ length: 200 }, (unused, index) => ({
    ...originalAttempt, attemptId: `attempt-${index}`, position: String(index + 1),
    code: "c".repeat(1024), diagnostic: "d".repeat(2048),
    receipt: { deliveryId: originalAttempt.deliveryId, acceptanceBoundary: "durableInput", receiverId: "r".repeat(1024), receiptId: "s".repeat(1024), acceptedAt: originalAttempt.settledAt },
  }));

  await store.commitManagement({ counters: { attempts: "200" }, changes: { attempts }, removals: [{ collection: "attempts", id: originalAttempt.attemptId }] });

  const firstPage = await fixture.call("listAttempts", { scheduleId: "target", limit: 200 });

  assert.ok(firstPage.items.length > 0 && firstPage.items.length < 200);
  assert.ok(firstPage.nextCursor);

  const secondPage = await fixture.call("listAttempts", { cursor: firstPage.nextCursor, limit: 200 });

  assert.deepEqual([...firstPage.items, ...secondPage.items].map((attempt) => attempt.attemptId), attempts.map((attempt) => attempt.attemptId));
  assert.equal(secondPage.nextCursor, null);
});

test.test("eligible history removal between scoped pages does not duplicate or skip retained records", async (context) => {
  const fixture = await createFixture(context);

  await fixture.produceHistory("target", 4);

  const deliveries = (await fixture.call("listDeliveries", { scheduleId: "target" })).items;
  const attempts = (await fixture.call("listAttempts", { scheduleId: "target" })).items;
  const deliveryPage = await fixture.call("listDeliveries", { scheduleId: "target", limit: 1 });
  const attemptPage = await fixture.call("listAttempts", { scheduleId: "target", limit: 1 });
  const store = await fixture.openStore();

  // Isolate pagination's live-deletion contract from retention eligibility policy.
  await store.commitManagement({ removals: [
    { collection: "deliveries", id: deliveries[1].deliveryId },
    { collection: "attempts", id: attempts[1].attemptId },
  ] });

  for (const [operation, page] of [["listDeliveries", deliveryPage], ["listAttempts", attemptPage]]) {
    const nextPage = await fixture.call(operation, { cursor: page.nextCursor, limit: 80 });

    assert.deepEqual(nextPage.items.map((item) => item.position), ["3", "4"]);
    assert.equal(nextPage.nextCursor, null);
    assert.equal(nextPage.upperPosition, "4");
  }
});

test.test("the previous storage format is refused without changing database contents", async (context) => {
  const fixture = await createFixture(context);
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  database.exec("DROP INDEX records_schedule_position; UPDATE metadata SET value='agent-schedules/sqlite-3' WHERE key='format'; PRAGMA wal_checkpoint(TRUNCATE);");
  database.close();

  const databaseBefore = fs.readFileSync(fixture.databaseFilePath);

  await assert.rejects(openSqliteStore({ databaseFilePath: fixture.databaseFilePath }), { code: "FORMAT_UNSUPPORTED" });
  assert.deepEqual(fs.readFileSync(fixture.databaseFilePath), databaseBefore);
});

async function createFixture(context) {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-history-"));
  const manifestFilePath = path.join(temporaryDirPath, "instance.json");
  const databaseFilePath = path.join(temporaryDirPath, "instance.sqlite");
  let now = baseTime;
  let invocationCount = 0;
  let store;
  const scheduler = createScheduler({
    clock: { now: () => now, monotonicNow: () => performance.now() },
    adapter: async () => {
      invocationCount += 1;
      return { outcome: "accepted", effect: "accepted", startedAt: new Date(now).toISOString() };
    },
  });
  const fixture = {
    databaseFilePath,
    advance(milliseconds) { now += milliseconds; },
    getInvocationCount() { return invocationCount; },
    async execute(operation, input) {
      const result = await scheduler.execute(operation, input, store ?? { instanceManifestFilePath: manifestFilePath });

      validateResult(operation, result);

      return result;
    },
    async call(operation, input) {
      const result = await fixture.execute(operation, input);

      assert.equal(result.ok, true, JSON.stringify(result.error));

      return result.data;
    },
    async openStore() { store ??= await openSqliteStore({ databaseFilePath }); return store; },
    async restart() { await store?.close(); store = await openSqliteStore({ databaseFilePath }); },
    async produceHistory(scheduleId, count) {
      if (!count) return;

      await fixture.call("createSchedule", { requestId: `create-${scheduleId}`, scheduleId, definition: {
        time: count === 1 ? { kind: "after", delayMs: 1000 } : { kind: "interval", everyMs: 1000 },
        action: { actionId: "accept" }, destination: null, payload: null,
        policies: { catchUp: "all", overlap: "allow", maxConcurrentDeliveries: 32 },
      } });

      for (let remaining = count; remaining > 0; remaining -= 32) {
        const batchCount = Math.min(remaining, 32);

        now += batchCount * 1000;

        const step = await fixture.call("stepEngine", { maxAttempts: batchCount });

        assert.equal(step.attemptsStarted, batchCount);
        assert.equal(step.attemptsSettled, batchCount);
      }

      await fixture.call("pauseSchedule", { requestId: `pause-${scheduleId}`, scheduleId, expectedControlRevision: "1" });
    },
  };

  context.after(async () => { await store?.close(); fs.rmSync(temporaryDirPath, { recursive: true, force: true }); });
  await fixture.call("createInstance", { requestId: "instance", instanceId: "test", manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath } }, settings: { maxActiveAttempts: 32 } });
  await fixture.call("createAction", { requestId: "action", actionId: "accept", config: {
    kind: "command", executableFilePath: process.execPath, arguments: [], workingDirPath: temporaryDirPath,
    acceptanceBoundary: "commandCompleted", replaySafety: { mode: "repeatSafe" },
  } });

  return fixture;
}

test.test("unresolved discovery scopes the upper bound and candidates before applying other filters", async (context) => {
  const fixture = await createFixture(context);

  await fixture.produceHistory("background", 100);
  await fixture.produceHistory("target", 4);
  await fixture.produceHistory("other", 3);

  const store = await fixture.openStore();
  const recent = await store.scanRecords("deliveries", { afterPosition: "100" });
  const deliveries = recent.map((delivery, index) => ({
    ...delivery,
    state: ["waiting", "retrying", "held", "accepted", "retrying", "blocked", "accepted"][index],
  }));

  await store.commitManagement({ changes: { deliveries } });

  const retrying = await fixture.call("listDeliveries", { states: ["retrying"], limit: 1 });
  const scoped = await fixture.call("listDeliveries", { states: ["retrying"], scheduleId: "target", limit: 1 });
  const absent = await fixture.call("listDeliveries", { states: ["retrying"], scheduleId: "background", limit: 1 });
  const multiple = await fixture.call("listDeliveries", { states: ["held", "retrying", "waiting"], limit: 3 });
  const filtered = await fixture.call("listDeliveries", { states: ["held", "retrying"], scheduleId: "target", limit: 1, scheduledFrom: deliveries[2].scheduledAt });
  const mixed = await fixture.call("listDeliveries", { states: ["retrying", "expired"], limit: 1 });

  assert.equal(retrying.upperPosition, "105");
  assert.deepEqual(retrying.items.map((delivery) => delivery.position), ["102"]);
  assert.ok(retrying.nextCursor);
  assert.equal(scoped.upperPosition, "102");
  assert.equal(scoped.nextCursor, null);
  assert.equal(absent.upperPosition, "0");
  assert.equal(absent.nextCursor, null);
  assert.equal(multiple.upperPosition, "105");
  assert.deepEqual(multiple.items.map((delivery) => delivery.position), ["101", "102", "103"]);
  assert.deepEqual(filtered.items, []);
  assert.ok(filtered.nextCursor);
  assert.equal(filtered.upperPosition, "103");
  assert.deepEqual(mixed.items, []);
  assert.equal(mixed.upperPosition, "107");

  await store.commitManagement({ changes: { deliveries: [
    { ...deliveries[0], state: "retrying" },
    { ...deliveries[2], state: "retrying" },
    { ...deliveries[5], state: "retrying" },
  ] } });
  await fixture.restart();

  const continued = await fixture.call("listDeliveries", { cursor: retrying.nextCursor });

  assert.deepEqual(continued.items.map((delivery) => delivery.position), ["103", "105"]);
  assert.equal(continued.nextCursor, null);
  assert.equal(continued.upperPosition, "105");
});

test.test("recovery and live pages use ordered index searches for the actual driver statements", async (context) => {
  const fixture = await createFixture(context);
  const store = await fixture.openStore();
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });
  const prepare = sqlite.DatabaseSync.prototype.prepare;
  const queries = [];

  context.after(() => database.close());
  context.mock.method(sqlite.DatabaseSync.prototype, "prepare", function (query) {
    queries.push(query);

    return prepare.call(this, query);
  });

  await store.getActiveAttempts();
  assertOrderedSearch("attempts_active_position");
  await store.getRecoveryDeliveries({ afterPosition: "10" });
  assertOrderedSearch("deliveries_live_position");

  const candidate = {
    deliveryId: "retry", scheduleId: "reminder", position: "1", queuePosition: "1",
    state: "retrying", nextAttemptAt: new Date(baseTime + 1000).toISOString(), lastAttemptId: "busy",
  };

  await store.commitManagement({ changes: { deliveries: [candidate] } });
  assert.deepEqual(await store.getEligibleDeliveries({ now: new Date(baseTime).toISOString() }), []);
  assertOrderedSearch("schedules_due", 2);

  await store.commitManagement({ changes: { deliveries: [{ ...candidate, readyAttemptId: "busy" }] } });
  const ready = await store.getEligibleDeliveries({ now: new Date(baseTime).toISOString() });

  assert.deepEqual(ready.map((delivery) => delivery.deliveryId), ["retry"]);
  assertOrderedSearch("deliveries_queue");

  for (const scheduleId of [undefined, "target"]) {
    for (const unresolvedStates of [["retrying"], ["retrying", "waiting", "blocked"]]) {
      const index = scheduleId ? "deliveries_schedule" : "deliveries_live_state";

      await store.getUpperPosition("deliveries", { scheduleId, unresolvedStates });
      assertOrderedSearch(index, unresolvedStates.length);
      await store.scanRecords("deliveries", { scheduleId, unresolvedStates, afterPosition: "1", upperPosition: "100" });
      assertOrderedSearch(index, unresolvedStates.length);
    }
  }

  function assertOrderedSearch(index, searches = 1) {
    const query = queries.pop();
    const plan = prepare.call(database, `EXPLAIN QUERY PLAN ${query}`).all().map((entry) => entry.detail);

    assert.equal(plan.filter((detail) => detail.startsWith("SEARCH records") && detail.includes(index)).length, searches, plan.join("\n"));
    assert.doesNotMatch(plan.join("\n"), /SCAN |TEMP B-TREE/);
  }
});
