import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import { createError } from "../packages/core/src/common.mjs";
import { createCoverage } from "../packages/core/src/coverage.mjs";
import { evaluateSchedule, refreshCalendarSchedule } from "../packages/core/src/evaluation.mjs";
import { createScheduler } from "../packages/core/src/index.mjs";
import { buildSchedule } from "../packages/core/src/management.mjs";
import { getNextSelection } from "../packages/core/src/recurrence.mjs";
import { defaultPolicies, defaultsSettings } from "../packages/core/src/schema.mjs";
import { createSqliteStore, openSqliteStore, storageFormat } from "../packages/storage-sqlite/src/index.mjs";

// Experimental Temporal runs provide provisional control-flow evidence only.
const hasTemporal = typeof Temporal !== "undefined";
const createdAt = "2027-01-01T00:00:00.000Z";
const seven = "2027-01-01T07:00:00.000Z";
const eight = "2027-01-01T08:00:00.000Z";

test.test("engine restart invokes the newly mapped 07:00 calendar occurrence before expiry", { skip: !hasTemporal }, async (context) => {
  const fixture = await createFixture(context);
  const originalSchedule = await fixture.store.getRecord("schedules", "daily");
  const invocations = [];

  assert.equal(originalSchedule.nextNominalAt, eight);
  await fixture.store.commitManagement({ changes: { actions: [{ ...originalSchedule.action, position: "1", config: { kind: "command" } }] } });
  await fixture.store.close();

  fixture.mappingDeltaMs = -3_600_000;
  fixture.store = await openSqliteStore(fixture);

  const scheduler = createScheduler({
    ...fixture.runtime,
    clock: { now: () => Date.parse(seven), monotonicNow: () => performance.now() },
    adapter: async (config, envelope) => {
      invocations.push({ invokedAt: seven, envelope });

      return { outcome: "accepted", effect: "accepted" };
    },
  });
  const step = await scheduler.execute("stepEngine", {}, fixture.store);
  const deliveries = await fixture.store.getScheduleDeliveries("daily");

  assert.equal(step.ok, true, JSON.stringify(step.error));
  assert.equal(step.data.attemptsStarted, 1);
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].invokedAt, seven);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].scheduledAt, seven);
  assert.equal(deliveries[0].acceptedAt, seven);
  assert.equal(deliveries[0].expiresAt, "2027-01-01T07:10:00.000Z");
  assert.equal(deliveries[0].state, "accepted");
  assert.equal(await fixture.store.countRecords("dispositions"), 0);
});

test.test("calendar cache refresh after reopen makes an earlier occurrence due before its lateness deadline", { skip: !hasTemporal }, async (context) => {
  const fixture = await createFixture(context);

  await fixture.store.close();
  fixture.store = await openSqliteStore(fixture);
  fixture.mappingDeltaMs = -3_600_000;

  const schedule = await fixture.store.getRecord("schedules", "daily");
  const counters = await fixture.store.getCounters();
  const owner = await fixture.store.acquireLease({ ownerId: "refresh", now: seven });

  assert.equal(schedule.nextNominalAt, eight);
  assert.deepEqual(await fixture.store.getDueSchedules({ now: seven }), []);

  const refresh = await refreshFixture(fixture, owner, seven);
  const refreshedSchedule = await fixture.store.getRecord("schedules", "daily");

  assert.equal(refresh.committed, true);
  assert.equal(refreshedSchedule.nextNominalAt, seven);
  assert.equal(refreshedSchedule.evaluation.nextNominalAt, seven);
  assert.equal(refreshedSchedule.evaluation.completedThrough, null);
  assert.equal(refreshedSchedule.evaluation.cutoffAt, schedule.evaluation.cutoffAt);
  assert.equal(refreshedSchedule.evaluation.backlogSince, seven);

  const lease = await fixture.store.getLease();

  assert.equal(lease.lastReconciliationAt, seven);
  assert.equal(lease.lastReconciliationOwnerEpoch, owner.ownerEpoch);
  assert.equal(refreshedSchedule.controlRevision, schedule.controlRevision);
  assert.equal(refreshedSchedule.definitionGeneration, schedule.definitionGeneration);
  assert.deepEqual(await fixture.store.getCounters(), counters);
  assert.equal((await fixture.store.getDueSchedules({ now: seven }))[0].scheduleId, "daily");
  assert.equal((await fixture.store.getEngineMetrics(seven)).nextEvaluationAt, seven);

  const evaluation = await evaluateSchedule(fixture.store, refreshedSchedule, await fixture.store.getInstance(), owner, fixture.runtime, seven);
  const deliveries = await fixture.store.getScheduleDeliveries("daily");

  assert.equal(evaluation.committed, true);
  assert.equal(evaluation.materializedQueuePosition, "1");
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].scheduledAt, seven);
  assert.equal(deliveries[0].state, "waiting");
});

test.test("calendar cache refresh moves an unmaterialized occurrence later without advancing its cursor", { skip: !hasTemporal }, async (context) => {
  const fixture = await createFixture(context);
  const owner = await fixture.store.acquireLease({ ownerId: "refresh", now: eight });

  fixture.mappingDeltaMs = 3_600_000;
  await refreshFixture(fixture, owner, eight);

  const schedule = await fixture.store.getRecord("schedules", "daily");

  assert.equal(schedule.nextNominalAt, "2027-01-01T09:00:00.000Z");
  assert.equal(schedule.evaluation.completedThrough, null);
  assert.equal(schedule.evaluation.backlogSince, null);
  assert.deepEqual(await fixture.store.getDueSchedules({ now: eight }), []);
  assert.equal(await fixture.store.countRecords("deliveries"), 0);
});

test.test("calendar refresh revisits paused, exhausted, and configuration-blocked records", { skip: !hasTemporal }, async (context) => {
  for (const condition of ["paused", "exhausted", "configurationBlocked"]) {
    const fixture = await createFixture(context);
    const schedule = await fixture.store.getRecord("schedules", "daily");

    if (condition === "paused") schedule.state = "paused";
    if (condition === "exhausted") {
      schedule.exhausted = true;
      schedule.nextNominalAt = null;
      schedule.evaluation.nextNominalAt = null;
    }
    if (condition === "configurationBlocked") {
      schedule.evaluation.blockReason = "configurationBlocked";
      schedule._evaluationFailure = { code: "LIMIT_EXCEEDED", message: "Prior failure", observedAt: createdAt };
    }

    await fixture.store.commitManagement({ changes: { schedules: [schedule] } });

    fixture.mappingDeltaMs = -3_600_000;

    const owner = await fixture.store.acquireLease({ ownerId: "refresh", now: seven });
    const refresh = await refreshFixture(fixture, owner, seven);
    const refreshedSchedule = await fixture.store.getRecord("schedules", "daily");

    assert.equal(refresh.committed, true, condition);
    assert.equal(refresh.configurationBlocked, false, condition);
    assert.equal(refreshedSchedule.state, schedule.state, condition);
    assert.equal(refreshedSchedule.exhausted, false, condition);
    assert.equal(refreshedSchedule.nextNominalAt, seven, condition);
    assert.equal(refreshedSchedule.evaluation.blockReason, null, condition);
    assert.equal(refreshedSchedule._evaluationFailure, undefined, condition);
    assert.equal(refreshedSchedule.evaluation.completedThrough, null, condition);
    assert.equal(await fixture.store.countRecords("deliveries"), 0, condition);
  }
});

test.test("refresh preserves a partial range and its pinned coverage even when no future selection remains", { skip: !hasTemporal }, async (context) => {
  const fixture = await createFixture(context);
  const schedule = await fixture.store.getRecord("schedules", "daily");
  const firstSelection = selectNext(fixture, schedule);
  const lastSelection = selectNext(fixture, schedule, firstSelection);
  const now = "2027-01-04T00:00:00.000Z";

  schedule.definition.endAt = "2027-01-03T00:00:00.000Z";
  schedule.evaluation.completedThrough = firstSelection;
  schedule.evaluation.rangeInProgress = {
    cutoffAt: "2027-01-03T00:00:00.000Z", lastVisited: lastSelection,
    firstRepresented: lastSelection, lastRepresented: lastSelection,
    representedCount: "1", skippedCount: "0", expiredCount: "0",
  };
  schedule.evaluation.nextNominalAt = lastSelection.scheduledAt;
  schedule.evaluation.backlogSince = lastSelection.scheduledAt;
  schedule.nextNominalAt = lastSelection.scheduledAt;
  schedule._coverageInProgress = createCoverage(schedule.definition.time, lastSelection);

  await fixture.store.commitManagement({ changes: { schedules: [schedule] } });

  fixture.mappingDeltaMs = -3_600_000;

  const owner = await fixture.store.acquireLease({ ownerId: "refresh", now });

  await refreshFixture(fixture, owner, now);

  const refreshedSchedule = await fixture.store.getRecord("schedules", "daily");

  assert.equal(refreshedSchedule.exhausted, false);
  assert.equal(refreshedSchedule.nextNominalAt, lastSelection.scheduledAt);
  assert.deepEqual(refreshedSchedule.evaluation, schedule.evaluation);
  assert.deepEqual(refreshedSchedule._coverageInProgress, schedule._coverageInProgress);
  assert.equal((await fixture.store.getDueSchedules({ now }))[0].scheduleId, "daily");
});

test.test("refresh keeps materialized calendar history fixed while recomputing only its future", { skip: !hasTemporal }, async (context) => {
  const fixture = await createFixture(context);
  const owner = await fixture.store.acquireLease({ ownerId: "refresh", now: eight });
  const schedule = await fixture.store.getRecord("schedules", "daily");

  await evaluateSchedule(fixture.store, schedule, await fixture.store.getInstance(), owner, fixture.runtime, eight);

  const deliveries = await fixture.store.getScheduleDeliveries("daily");
  const evaluatedSchedule = await fixture.store.getRecord("schedules", "daily");

  fixture.mappingDeltaMs = -3_600_000;
  await refreshFixture(fixture, owner, eight);

  const refreshedSchedule = await fixture.store.getRecord("schedules", "daily");

  assert.deepEqual(await fixture.store.getScheduleDeliveries("daily"), deliveries);
  assert.deepEqual(refreshedSchedule.evaluation.completedThrough, evaluatedSchedule.evaluation.completedThrough);
  assert.equal(refreshedSchedule.nextNominalAt, "2027-01-02T07:00:00.000Z");
  assert.equal(deliveries[0]._firstSelection.scheduledAt, eight);
});

test.test("refresh conflict preserves concurrent edits and succeeds when retried with the current record", { skip: !hasTemporal }, async (context) => {
  const fixture = await createFixture(context);
  const owner = await fixture.store.acquireLease({ ownerId: "refresh", now: seven });
  const schedule = await fixture.store.getRecord("schedules", "daily");
  const instance = await fixture.store.getInstance();

  await fixture.store.commitManagement({ changes: { schedules: [{ ...schedule, controlRevision: "2", metadata: { ...schedule.metadata, label: "Concurrent edit" } }] } });

  fixture.mappingDeltaMs = -3_600_000;

  const conflict = await refreshCalendarSchedule(fixture.store, schedule, instance, owner, fixture.runtime, seven);
  const unchangedSchedule = await fixture.store.getRecord("schedules", "daily");

  assert.equal(conflict.committed, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.progressed, false);
  assert.equal(unchangedSchedule.nextNominalAt, eight);
  assert.equal(unchangedSchedule.metadata.label, "Concurrent edit");

  await refreshFixture(fixture, owner, seven);

  const refreshedSchedule = await fixture.store.getRecord("schedules", "daily");

  assert.equal(refreshedSchedule.controlRevision, "2");
  assert.equal(refreshedSchedule.metadata.label, "Concurrent edit");
  assert.equal(refreshedSchedule.nextNominalAt, seven);
});

test.test("refresh rejects stale owners and cannot overwrite a replaced interval definition", { skip: !hasTemporal }, async (context) => {
  const fixture = await createFixture(context);
  const owner = await fixture.store.acquireLease({ ownerId: "previous", now: seven });
  const schedule = await fixture.store.getRecord("schedules", "daily");
  const instance = await fixture.store.getInstance();

  await fixture.store.releaseLease(owner);

  const currentOwner = await fixture.store.acquireLease({ ownerId: "current", now: seven });

  await assert.rejects(refreshCalendarSchedule(fixture.store, schedule, instance, owner, fixture.runtime, seven), { code: "ENGINE_BUSY" });

  const replacement = {
    ...schedule, definitionGeneration: "2", controlRevision: "2",
    definition: { ...schedule.definition, time: { kind: "interval", everyMs: 3_600_000, anchorAt: createdAt } },
  };

  await fixture.store.commitManagement({ changes: { schedules: [replacement] } });

  const conflict = await refreshCalendarSchedule(fixture.store, schedule, instance, currentOwner, fixture.runtime, seven);
  const skipped = await refreshFixture(fixture, currentOwner, seven);

  assert.equal(conflict.conflict, true);
  assert.equal(skipped.skipped, true);
  assert.equal((await fixture.store.getLease()).lastReconciliationOwnerEpoch, null);
  assert.equal((await fixture.store.getRecord("schedules", "daily")).definitionGeneration, "2");
});

test.test("failed recurrence refresh blocks visibly without consuming the cursor and can recover", { skip: !hasTemporal }, async (context) => {
  const fixture = await createFixture(context);
  const owner = await fixture.store.acquireLease({ ownerId: "refresh", now: seven });
  const schedule = await fixture.store.getRecord("schedules", "daily");
  const resolveZonedSelections = fixture.runtime.resolveZonedSelections;

  fixture.runtime.resolveZonedSelections = () => { throw createError("LIMIT_EXCEEDED", "Injected recurrence bound"); };

  const blocked = await refreshFixture(fixture, owner, seven);
  const blockedSchedule = await fixture.store.getRecord("schedules", "daily");

  assert.equal(blocked.committed, true);
  assert.equal(blocked.configurationBlocked, true);
  assert.equal(blockedSchedule.evaluation.blockReason, "configurationBlocked");
  assert.equal(blockedSchedule._evaluationFailure.code, "LIMIT_EXCEEDED");
  assert.equal(blockedSchedule.nextNominalAt, schedule.nextNominalAt);
  assert.deepEqual(blockedSchedule.evaluation.completedThrough, schedule.evaluation.completedThrough);

  fixture.runtime.resolveZonedSelections = resolveZonedSelections;
  fixture.mappingDeltaMs = -3_600_000;
  await refreshFixture(fixture, owner, seven);

  const refreshedSchedule = await fixture.store.getRecord("schedules", "daily");

  assert.equal(refreshedSchedule.evaluation.blockReason, null);
  assert.equal(refreshedSchedule._evaluationFailure, undefined);
  assert.equal(refreshedSchedule.nextNominalAt, seven);
});

async function createFixture(context) {
  const temporaryDirPath = await fs.mkdtemp(path.join(os.tmpdir(), "agent-schedules-calendar-refresh-"));
  const fixture = { databaseFilePath: path.join(temporaryDirPath, "instance.sqlite"), instanceId: "calendar-refresh", historyId: "calendar-refresh-history", mappingDeltaMs: 0 };
  const instance = {
    instanceId: fixture.instanceId, historyId: fixture.historyId, storageFormat, storageDriver: "sqlite",
    createdAt, controlRevision: "1", _cursorSecret: "test-key", settings: { ...defaultsSettings },
  };
  const action = { actionId: "action", actionRevision: "1", acceptanceBoundary: "commandCompleted", replaySafety: { mode: "repeatSafe" }, targetResolution: "none" };

  fixture.runtime = {
    resolveZonedSelections: (timeRule, localDate) => [{ scheduledAt: new Date(Date.parse(`${localDate}T08:00:00.000Z`) + fixture.mappingDeltaMs).toISOString(), branch: "unique" }],
  };
  fixture.store = await createSqliteStore({ ...fixture, instance });

  context.after(async () => {
    await fixture.store.close();
    await fs.rm(temporaryDirPath, { recursive: true, force: true });
  });

  const schedule = buildSchedule({
    scheduleId: "daily", position: "1", controlRevision: "1", definitionGeneration: "1", state: "enabled",
    metadata: { label: "", description: "", tags: [] }, createdAt, updatedAt: createdAt, effectiveAt: createdAt, action, retired: false,
    definition: {
      time: { kind: "calendar", timeZone: "UTC", hour: 8, minute: 0, second: 0, gap: "shiftForward", fold: "earlier" },
      action: { actionId: action.actionId, actionRevision: action.actionRevision }, destination: null, payload: "test", startAt: null, endAt: null,
      policies: { ...defaultPolicies, maximumLatenessMs: 600_000, retry: { ...defaultPolicies.retry } },
    },
  }, instance, fixture.runtime);

  await fixture.store.commitManagement({
    counters: { schedules: "1", deliveries: "0", queue: "0", attempts: "0", dispositions: "0" }, changes: { schedules: [schedule] },
  });

  return fixture;
}

async function refreshFixture(fixture, owner, now) {
  const schedule = await fixture.store.getRecord("schedules", "daily");
  const instance = await fixture.store.getInstance();

  return refreshCalendarSchedule(fixture.store, schedule, instance, owner, fixture.runtime, now);
}

function selectNext(fixture, schedule, completedThrough = null) {
  return getNextSelection(schedule.definition, {
    instanceId: fixture.instanceId, scheduleId: schedule.scheduleId, definitionGeneration: schedule.definitionGeneration,
    cutoffAt: schedule.effectiveAt, completedThrough, resolveZonedSelections: fixture.runtime.resolveZonedSelections,
  });
}
