import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import { createScheduler } from "../packages/core/src/index.mjs";
import { validateResult } from "../packages/core/src/validation.mjs";

const nativeRuntime = typeof Temporal !== "undefined" && Number(process.versions.node.split(".")[0]) >= 26;
const baseTime = "2026-12-15T10:00:00.000Z";

for (const batchSize of [1, 2, 100]) {
  test.test(`AS-001/002 fixed cadence and latest reduction with batch ${batchSize}`, { skip: !nativeRuntime }, async (context) => {
    const fixture = await createFixture(context, { settings: { admissionBatchSize: batchSize } });

    await fixture.createSchedule({ kind: "interval", everyMs: 300000 });
    fixture.setTime("2026-12-15T10:17:00.000Z");
    await fixture.call("stepEngine", {});

    const deliveries = (await fixture.call("listDeliveries", {})).items;

    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].representedCount, "3");
    assert.equal(deliveries[0].scheduledAt, "2026-12-15T10:15:00.000Z");
    assert.equal(deliveries[0].state, "accepted");
    assert.equal((await fixture.call("getSchedule", { scheduleId: "schedule" })).nextNominalAt, "2026-12-15T10:20:00.000Z");
    assert.equal(fixture.readEffects().length, 1);
  });
}

test.test("AS-003/025 replay-all capacity preserves due cursor through restart and drain", { skip: !nativeRuntime }, async (context) => {
  const fixture = await createFixture(context, { settings: { maxUnresolvedDeliveries: 2, maxUnresolvedDeliveriesPerSchedule: 2 }, outcomes: [{ outcome: "retryableFailure", effect: "none" }] });

  await fixture.createSchedule({ kind: "interval", everyMs: 300000 }, { catchUp: "all", overlap: "bufferAll" });
  fixture.setTime("2026-12-15T10:17:00.000Z");
  await fixture.call("stepEngine", {});

  const schedule = await fixture.call("getSchedule", { scheduleId: "schedule" });

  assert.equal(schedule.pendingDeliveryCount, 2);
  assert.equal(schedule.evaluation.blockReason, "instanceCapacity");
  fixture.restart();
  fixture.setTime("2026-12-15T10:17:01.000Z");

  for (let index = 0; index < 4; index += 1) await fixture.call("stepEngine", {});

  const deliveries = (await fixture.call("listDeliveries", {})).items;

  assert.deepEqual(deliveries.map((delivery) => delivery.scheduledAt), ["2026-12-15T10:05:00.000Z", "2026-12-15T10:10:00.000Z", "2026-12-15T10:15:00.000Z"]);
  assert.ok(deliveries.every((delivery) => delivery.state === "accepted"));
});

test.test("AS-004 skip tolerance is inclusive and never discards one-time work", { skip: !nativeRuntime }, async (context) => {
  const fixture = await createFixture(context);

  await fixture.createSchedule({ kind: "interval", everyMs: 60000 }, { catchUp: "skip", misfireToleranceMs: 30000 });
  fixture.setTime("2026-12-15T10:02:30.000Z");
  await fixture.call("stepEngine", {});

  assert.equal((await fixture.call("listDeliveries", {})).items[0].scheduledAt, "2026-12-15T10:02:00.000Z");

  const oneTime = await fixture.call("createSchedule", { requestId: "one-time", scheduleId: "one-time", definition: fixture.definition({ kind: "at", at: baseTime }, { catchUp: "skip" }) });

  assert.equal(oneTime.state, "enabled");
  await fixture.call("stepEngine", {});

  const reminder = await fixture.call("getSchedule", { scheduleId: "one-time" });

  assert.equal(reminder.exhausted, true);
  assert.equal(reminder.deliveryCounts.accepted, 1);
});

test.test("AS-005/017/018 uncertain one-time work survives restart and held replay requires safety", { skip: !nativeRuntime }, async (context) => {
  const fixture = await createFixture(context, { replaySafety: { mode: "unproven" }, outcomes: [{ outcome: "uncertain", effect: "possible" }] });

  await fixture.createSchedule({ kind: "after", delayMs: 1 });
  fixture.setTime("2026-12-15T10:01:00.000Z");
  await fixture.call("stepEngine", {});
  fixture.restart();

  const schedule = await fixture.call("getSchedule", { scheduleId: "schedule" });
  const delivery = (await fixture.call("listDeliveries", {})).items[0];

  assert.equal(schedule.exhausted, true);
  assert.equal(delivery.state, "held");

  const unsafe = await fixture.execute("retryDelivery", { requestId: "unsafe", deliveryId: delivery.deliveryId, expectedDeliveryRevision: delivery.deliveryRevision });

  assert.equal(unsafe.error.code, "UNSAFE_RETRY");
  await fixture.call("retryDelivery", { requestId: "safe", deliveryId: delivery.deliveryId, expectedDeliveryRevision: delivery.deliveryRevision, allowPossibleDuplicate: true });
  await fixture.call("stepEngine", {});

  const attempts = (await fixture.call("listAttempts", { deliveryId: delivery.deliveryId })).items;

  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].deliveryId, attempts[1].deliveryId);
  assert.notEqual(attempts[0].attemptId, attempts[1].attemptId);
  assert.equal((await fixture.call("getDelivery", { deliveryId: delivery.deliveryId })).uncertainEffect, true);
});

test.test("AS-006/016 late accepted receipt preserves effect evidence under deadline precedence", { skip: !nativeRuntime }, async (context) => {
  let fixture;

  fixture = await createFixture(context, { onInvoke: () => fixture.setTime("2026-12-15T10:00:03.000Z") });
  await fixture.createSchedule({ kind: "after", delayMs: 1000 }, { maximumLatenessMs: 1000 });
  fixture.setTime("2026-12-15T10:00:01.000Z");
  await fixture.call("stepEngine", {});

  const delivery = (await fixture.call("listDeliveries", {})).items[0];
  const attempt = (await fixture.call("listAttempts", {})).items[0];

  assert.equal(delivery.state, "expired");
  assert.equal(attempt.effect, "accepted");
  assert.equal(attempt.outcome, "accepted");
});

test.test("AS-010/012 receipt-first relative-time recovery and conditional race", { skip: !nativeRuntime }, async (context) => {
  const fixture = await createFixture(context);
  const input = { requestId: "relative", scheduleId: "schedule", definition: fixture.definition({ kind: "after", delayMs: 1000 }) };
  const original = await fixture.execute("createSchedule", input);

  fixture.setTime("2026-12-15T11:00:00.000Z");

  const controls = await Promise.all([
    fixture.execute("pauseSchedule", { requestId: "pause", scheduleId: "schedule", expectedControlRevision: "1" }),
    fixture.execute("cancelSchedule", { requestId: "cancel", scheduleId: "schedule", expectedControlRevision: "1" }),
  ]);

  assert.equal(controls.filter((result) => result.ok).length, 1);

  const replay = await fixture.execute("createSchedule", input);

  assert.deepEqual(replay, { ...original, replayed: true });
  assert.equal(replay.data.definition.time.at, "2026-12-15T10:00:01.000Z");
  assert.equal((await fixture.execute("createSchedule", { ...input, metadata: { label: "different" } })).error.code, "REQUEST_CONFLICT");
});

test.test("AS-011/026 retired request and canceled IDs remain reserved after reopening", { skip: !nativeRuntime }, async (context) => {
  const fixture = await createFixture(context);
  const input = { requestId: "initial", scheduleId: "schedule", definition: fixture.definition({ kind: "after", delayMs: 1000 }) };

  await fixture.call("createSchedule", input);
  await fixture.call("cancelSchedule", { requestId: "cancel", scheduleId: "schedule", expectedControlRevision: "1" });
  fixture.setTime("2027-02-01T00:00:00.000Z");
  await fixture.call("pruneHistory", { requestId: "prune", before: "2027-01-31T00:00:00.000Z" });
  fixture.restart();

  assert.equal((await fixture.execute("createSchedule", input)).error.code, "REQUEST_RETIRED");
  assert.equal((await fixture.execute("createSchedule", { ...input, requestId: "new" })).error.code, "SCHEDULE_CANCELED");
  assert.equal((await fixture.call("getMutationStatus", { requestId: "initial" })).status, "retired");
});

test.test("AS-013/022 definition cutover cancels old work and explicitly binds a new action revision", { skip: !nativeRuntime }, async (context) => {
  const fixture = await createFixture(context, { outcomes: [{ outcome: "retryableFailure", effect: "none" }] });

  await fixture.createSchedule({ kind: "interval", everyMs: 300000 });
  fixture.setTime("2026-12-15T10:05:00.000Z");
  await fixture.call("stepEngine", {});
  await fixture.call("updateAction", { requestId: "action-2", actionId: "command", expectedActionRevision: "1", config: fixture.actionConfig });

  const replaced = await fixture.call("updateSchedule", { requestId: "replace", scheduleId: "schedule", expectedControlRevision: "1", definition: fixture.definition({ kind: "interval", everyMs: 300000 }) });

  assert.equal(replaced.definitionGeneration, "2");
  assert.equal(replaced.definition.time.anchorAt, baseTime);
  assert.equal(replaced.definition.action.actionRevision, "2");
  assert.equal(replaced.nextNominalAt, "2026-12-15T10:10:00.000Z");
  assert.equal((await fixture.call("listDeliveries", {})).items[0].state, "canceled");
});

test.test("AS-019/021 active delivery and one latest buffer retain distinct frozen coverage", { skip: !nativeRuntime }, async (context) => {
  const fixture = await createFixture(context, { outcomes: [{ outcome: "blocked", effect: "none" }] });

  await fixture.createSchedule({ kind: "interval", everyMs: 300000 });
  fixture.setTime("2026-12-15T10:05:00.000Z");
  await fixture.call("stepEngine", {});
  fixture.setTime("2026-12-15T10:10:00.000Z");
  await fixture.call("stepEngine", {});
  fixture.setTime("2026-12-15T10:20:00.000Z");
  await fixture.call("stepEngine", {});

  const deliveries = (await fixture.call("listDeliveries", {})).items;

  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].representedCount, "1");
  assert.equal(deliveries[0].state, "blocked");
  assert.equal(deliveries[1].representedCount, "3");
  assert.equal(deliveries[1].scheduledAt, "2026-12-15T10:20:00.000Z");
  assert.equal(deliveries[1].frozenAt, null);
});

test.test("AS-029 atomic authored apply rejects the whole batch and preserves its receipt", { skip: !nativeRuntime }, async (context) => {
  const fixture = await createFixture(context);
  const input = { requestId: "batch", document: { format: "agent-schedules/definitions", operations: [
    { kind: "create", scheduleId: "first", definition: fixture.definition({ kind: "after", delayMs: 1 }) },
    { kind: "update", scheduleId: "missing", expectedControlRevision: "1", definition: fixture.definition({ kind: "after", delayMs: 1 }) },
  ] } };
  const rejection = await fixture.execute("applyDefinitions", input);

  assert.equal(rejection.error.code, "NOT_FOUND");
  assert.equal((await fixture.call("listSchedules", {})).items.length, 0);
  assert.deepEqual(await fixture.execute("applyDefinitions", input), { ...rejection, replayed: true });
});

test.test("AS-035 signed pagination survives restart, excludes newer positions, and allows empty filtered pages", { skip: !nativeRuntime }, async (context) => {
  const fixture = await createFixture(context);

  for (let index = 0; index < 3; index += 1) await fixture.call("createSchedule", { requestId: `create-${index}`, scheduleId: `schedule-${index}`, metadata: { label: index === 1 ? "match" : "other" }, definition: fixture.definition({ kind: "after", delayMs: 1 }) });

  const firstPage = await fixture.call("listSchedules", { limit: 1, labelEquals: "match" });

  assert.equal(firstPage.items.length, 0);
  assert.ok(firstPage.nextCursor);
  fixture.restart();
  await fixture.call("createSchedule", { requestId: "newer", scheduleId: "newer", metadata: { label: "match" }, definition: fixture.definition({ kind: "after", delayMs: 1 }) });

  const secondPage = await fixture.call("listSchedules", { cursor: firstPage.nextCursor, limit: 1 });

  assert.deepEqual(secondPage.items.map((schedule) => schedule.scheduleId), ["schedule-1"]);
  assert.equal(secondPage.upperPosition, "3");
  assert.equal((await fixture.execute("listDeliveries", { cursor: firstPage.nextCursor })).error.code, "CURSOR_INVALID");
});

test.test("AS-008/027 historical interiors survive zone changes, generation replacement, and retirement", { skip: !nativeRuntime }, async (context) => {
  let mappingDeltaMs = 0;
  const fixture = await createFixture(context, {
    resolveZonedSelections: (time, localDate) => [{
      scheduledAt: new Date(Date.parse(`${localDate}T08:00:00.000Z`) + mappingDeltaMs).toISOString(), branch: "unique",
    }],
    outcomes: [{ outcome: "blocked", effect: "none" }],
  });

  fixture.setTime("2027-01-01T00:00:00.000Z");
  await fixture.createSchedule({ kind: "calendar", timeZone: "UTC", hour: 8, minute: 0 });
  fixture.setTime("2027-01-05T09:00:00.000Z");
  await fixture.call("stepEngine", {});

  const query = { scheduleId: "schedule", nominalAt: "2027-01-03T08:00:00.000Z" };
  const original = (await fixture.call("inspectSchedule", query)).queriedOccurrence;

  assert.equal(original.status, "recorded");
  assert.equal(original.occurrenceIds.length, 1);
  mappingDeltaMs = 3600000;
  fixture.restart();

  assert.deepEqual((await fixture.call("inspectSchedule", query)).queriedOccurrence.occurrenceIds, original.occurrenceIds);
  assert.equal((await fixture.call("inspectSchedule", { ...query, nominalAt: "2027-01-03T09:00:00.000Z" })).queriedOccurrence.status, "notSelected");

  await fixture.call("updateSchedule", { requestId: "replace-time", scheduleId: "schedule", expectedControlRevision: "1", definition: fixture.definition({ kind: "interval", everyMs: 60000 }) });

  assert.deepEqual((await fixture.call("inspectSchedule", query)).queriedOccurrence.occurrenceIds, original.occurrenceIds);
  fixture.setTime("2027-02-10T00:00:00.000Z");
  await fixture.call("pruneHistory", { requestId: "retire-history", before: "2027-02-10T00:00:00.000Z", maxRecords: 1000 });

  const retired = (await fixture.call("inspectSchedule", query)).queriedOccurrence;

  assert.equal(retired.status, "historyRetired");
  assert.deepEqual(retired.occurrenceIds, original.occurrenceIds);
});

async function createFixture(context, options = {}) {
  const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-conformance-"));
  const manifestFilePath = path.join(dirPath, "instance.json");
  const effectsFilePath = path.join(dirPath, "effects.ndjson");
  const actionConfig = { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.exit(0)"], workingDirPath: dirPath, acceptanceBoundary: "commandCompleted", replaySafety: options.replaySafety ?? { mode: "repeatSafe" } };
  const outcomes = [...(options.outcomes ?? [])];
  let now = Date.parse(baseTime);
  const schedulerOptions = {
    clock: { now: () => now, monotonicNow: () => performance.now() }, random: () => 0,
    resolveZonedSelections: options.resolveZonedSelections,
    adapter: async (config, envelope) => {
      fs.appendFileSync(effectsFilePath, `${JSON.stringify(envelope)}\n`);
      options.onInvoke?.(envelope);
      return { outcome: "accepted", effect: "accepted", startedAt: new Date(now).toISOString(), ...outcomes.shift() };
    },
  };
  let scheduler = createScheduler(schedulerOptions);
  const fixture = {
    actionConfig,
    setTime(instant) { now = Date.parse(instant); },
    restart() { scheduler = createScheduler(schedulerOptions); },
    readEffects() { return fs.existsSync(effectsFilePath) ? fs.readFileSync(effectsFilePath, "utf8").trim().split("\n").map(JSON.parse) : []; },
    definition(time, policies = {}) { return { time, action: { actionId: "command" }, destination: null, payload: { cue: "test" }, policies }; },
    async execute(operation, input) {
      const result = await scheduler.execute(operation, input, { instanceManifestFilePath: manifestFilePath });

      validateResult(operation, result);

      return result;
    },
    async call(operation, input) {
      const result = await fixture.execute(operation, input);

      assert.equal(result.ok, true, JSON.stringify(result.error));

      return result.data;
    },
    async createSchedule(time, policies) { return fixture.call("createSchedule", { requestId: "schedule-create", scheduleId: "schedule", definition: fixture.definition(time, policies) }); },
  };

  context.after(() => fs.rmSync(dirPath, { recursive: true, force: true }));
  await fixture.call("createInstance", { requestId: "instance-create", instanceId: "test", manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath: path.join(dirPath, "instance.sqlite") } }, settings: options.settings ?? {} });
  await fixture.call("createAction", { requestId: "action-create", actionId: "command", config: actionConfig });

  return fixture;
}
