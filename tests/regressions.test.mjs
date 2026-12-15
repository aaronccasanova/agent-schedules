import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as test from 'node:test';

import {createCoverage} from '../packages/core/src/coverage.mjs';
import {buildSelection} from '../packages/core/src/recurrence.mjs';
import {createScheduler} from '../packages/core/src/index.mjs';
import {createSqliteStore, storageFormat} from '../packages/storage-sqlite/src/index.mjs';
import {executeMutation, requireRecord} from '../packages/core/src/management.mjs';
import {defaultPolicies, defaultsSettings} from '../packages/core/src/schema.mjs';
import {startEngineSession} from '../packages/core/src/engine.mjs';
import {validateResult} from '../packages/core/src/validation.mjs';

// Synthetic stored records isolate recovery and scheduling control flow without
// substituting for the native Temporal recurrence/conformance suites.
const now = '2027-02-01T00:00:00.000Z';
const old = '2026-12-01T00:00:00.000Z';

test.test('initialization afterCommit failure reports unknown and exact replay recovers', async (context) => {
  const temporaryDirPath = createTemporaryDirectory(context);
  const input = {
    requestId: 'initialize', instanceId: 'review',
    manifestFilePath: path.join(temporaryDirPath, 'instance.json'),
    storage: {driver: 'sqlite', options: {databaseFilePath: path.join(temporaryDirPath, 'instance.sqlite')}},
  };
  const scheduler = createScheduler({fault: (point) => {
    if (point === 'initialization:afterCommit') throw new Error('Injected post-commit interruption');
  }});
  const failure = await scheduler.execute('createInstance', input);

  assert.equal(failure.ok, false);
  assert.equal(failure.error.outcome, 'unknown');
  assert.deepEqual(failure.error.details.statusQuery, {operation: 'getMutationStatus', input: {requestId: input.requestId}});

  const replay = await createScheduler().execute('createInstance', input);

  assert.equal(replay.ok, true);
  assert.equal(replay.data.instanceId, 'review');
});

test.test('large attempt history retires in bounded chunks and advertises newly eligible work', async (context) => {
  const fixture = await createFixture(context);
  const attemptCount = 1205;
  const attempts = Array.from({length: attemptCount}, (unused, index) => ({
    attemptId: `attempt-${index + 1}`, position: String(index + 1), deliveryId: 'delivery',
    _scheduleId: 'schedule', settledAt: old,
  }));

  await fixture.store.commitManagement({
    counters: {schedules: '1', deliveries: '1', attempts: String(attemptCount)},
    changes: {
      schedules: [{scheduleId: 'schedule', position: '1', controlRevision: '2', definitionGeneration: '1', state: 'canceled', _canceledAt: old, retired: false}],
      deliveries: [{deliveryId: 'delivery', position: '1', queuePosition: '1', scheduleId: 'schedule', state: 'failed', terminalAt: old, uncertainEffect: true}],
      attempts,
    },
  });

  const first = await pruneFixture(fixture, 'first');

  assert.equal(first.data.removedAttempts, 1000);
  assert.equal(first.data.removedDeliveries, 0);
  assert.equal(first.data.hasMore, true);
  await assert.rejects(requireRecord(fixture.store, 'deliveries', 'delivery'), {code: 'HISTORY_RETIRED'});

  const second = await pruneFixture(fixture, 'second');

  assert.equal(second.data.removedAttempts, 205);
  assert.equal(second.data.removedDeliveries, 1);
  assert.equal(second.data.hasMore, true);

  const third = await pruneFixture(fixture, 'third');

  assert.equal(third.data.retiredSchedules, 1);
  assert.equal((await fixture.store.getRecord('schedules', 'schedule')).retired, true);
  assert.equal(await fixture.store.countRecords('attempts'), 0);
});

test.test('tombstone inspection remains valid against its published result schema', async (context) => {
  const fixture = await createFixture(context);

  await fixture.store.commitManagement({changes: {schedules: [{
    scheduleId: 'schedule', position: '1', controlRevision: '2', definitionGeneration: '1',
    state: 'canceled', canceledAt: old, retired: true,
  }]}});

  const result = await createScheduler().execute('inspectSchedule', {scheduleId: 'schedule'}, fixture.store);

  assert.equal(result.ok, true);
  assert.equal(result.data.schedule.retired, true);
  assert.doesNotThrow(() => validateResult('inspectSchedule', result));
  assert.ok(Object.values(result.data.deliveryCounts).every((count) => count === 0));
});

test.test('a read rejects when its bounded-call clock expires during storage lookup', async (context) => {
  const fixture = await createFixture(context);
  let elapsedMilliseconds = 0;
  const scheduler = createScheduler({clock: {now: () => Date.parse(now), monotonicNow: () => elapsedMilliseconds}});
  const storeContext = Object.create(fixture.store);

  storeContext.deadlineMs = 100;
  storeContext.getInstance = async () => {
    const instance = await fixture.store.getInstance();

    elapsedMilliseconds = 1000;

    return instance;
  };

  const result = await scheduler.execute('getInstance', {}, storeContext);

  assert.equal(result.error?.code, 'DEADLINE_EXCEEDED');
});

test.test('a mutation does not start commit after preparation exhausts its call budget', async (context) => {
  const fixture = await createFixture(context);
  let elapsedMilliseconds = 0;
  const scheduler = createScheduler({clock: {now: () => Date.parse(now), monotonicNow: () => elapsedMilliseconds}});
  const storeContext = Object.create(fixture.store);

  storeContext.deadlineMs = 100;
  storeContext.getCounters = async () => {
    const counters = await fixture.store.getCounters();

    elapsedMilliseconds = 1000;

    return counters;
  };

  const result = await scheduler.execute('updateInstanceSettings', {
    requestId: 'bounded-update', expectedControlRevision: '1', settings: {maxSchedules: 9000},
  }, storeContext);

  assert.equal(result.error?.code, 'DEADLINE_EXCEEDED');
  assert.equal((await fixture.store.getInstance()).controlRevision, '1');
});

test.test('delivery reads preserve underscore keys inside opaque payload and destination', async (context) => {
  const fixture = await createFixture(context);
  const delivery = buildDelivery('delivery', 'schedule', 1);

  await fixture.store.commitManagement({changes: {deliveries: [delivery]}});

  const result = await createScheduler().execute('getDelivery', {deliveryId: delivery.deliveryId}, fixture.store);

  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(result.data.payload, delivery.payload);
  assert.deepEqual(result.data.destination, delivery.destination);
  assert.equal(result.data._private, undefined);
});

test.test('attempt listing filters by the private persisted schedule association', async (context) => {
  const fixture = await createFixture(context);

  await fixture.store.commitManagement({counters: {attempts: '2'}, changes: {attempts: [
    {attemptId: 'attempt-1', position: '1', _scheduleId: 'schedule-1', deliveryId: 'delivery-1', settledAt: old},
    {attemptId: 'attempt-2', position: '2', _scheduleId: 'schedule-2', deliveryId: 'delivery-2', settledAt: old},
  ]}});

  const result = await createScheduler().execute('listAttempts', {scheduleId: 'schedule-2'}, fixture.store);

  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(result.data.items.map((attempt) => attempt.attemptId), ['attempt-2']);
  assert.equal(result.data.items[0]._scheduleId, undefined);
});

test.test('deliberate retry cannot revive a failed delivery above unresolved capacity', async (context) => {
  const fixture = await createFixture(context, {maxUnresolvedDeliveries: 1, maxUnresolvedDeliveriesPerSchedule: 1});
  const schedule = buildSchedule('schedule', 1);
  const failedDelivery = {...buildDelivery('failed', schedule.scheduleId, 1), state: 'failed', terminalAt: old};
  const waitingDelivery = buildDelivery('waiting', schedule.scheduleId, 2);

  await fixture.store.commitManagement({changes: {schedules: [schedule], deliveries: [failedDelivery, waitingDelivery]}});

  const result = await createScheduler({clock: {now: () => Date.parse(now), monotonicNow: () => performance.now()}}).execute('retryDelivery', {
    requestId: 'capacity-retry', deliveryId: failedDelivery.deliveryId, expectedDeliveryRevision: '1',
  }, fixture.store);

  assert.equal(result.error?.code, 'CAPACITY_EXCEEDED');
  assert.equal((await fixture.store.getRecord('deliveries', failedDelivery.deliveryId)).state, 'failed');
  assert.equal(await fixture.store.countRecords('deliveries', {states: ['waiting', 'retrying', 'inFlight', 'blocked', 'held']}), 1);
});

test.test('step skips a full paused prefix and persists dispatch progress', async (context) => {
  const fixture = await createFixture(context, {admissionBatchSize: 2});
  const schedules = [buildSchedule('paused', 1, 'paused'), buildSchedule('enabled', 2)];
  const deliveries = [buildDelivery('paused-1', 'paused', 1), buildDelivery('paused-2', 'paused', 2), buildDelivery('enabled-1', 'enabled', 3)];

  await seedEngine(fixture, schedules, deliveries);

  const engine = await startEngineSession(fixture.store, buildRuntime(), {step: true, maximumAttempts: 1});
  const result = await engine.completion;

  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal((await fixture.store.getRecord('deliveries', 'enabled-1')).state, 'accepted');
  assert.equal((await fixture.store.getLease()).lastDeliveryPosition, '3');
});

test.test('step wraps past a partial paused tail to earlier healthy work', async (context) => {
  const fixture = await createFixture(context, {admissionBatchSize: 2});
  const schedules = [buildSchedule('enabled', 1), buildSchedule('paused', 2, 'paused')];
  const deliveries = [buildDelivery('enabled-1', 'enabled', 1), buildDelivery('enabled-2', 'enabled', 2), buildDelivery('paused-1', 'paused', 3)];

  await seedEngine(fixture, schedules, deliveries);

  const owner = await fixture.store.acquireLease({ownerId: 'previous-owner', now});

  await fixture.store.advanceDispatchCursor(owner, now, '2');
  await fixture.store.releaseLease(owner);

  const engine = await startEngineSession(fixture.store, buildRuntime(), {step: true, maximumAttempts: 1});
  const result = await engine.completion;

  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal((await fixture.store.getRecord('deliveries', 'enabled-1')).state, 'accepted');
});

test.test('current-owner acceptance receipt survives a previously uncertain timeout settlement', async (context) => {
  const fixture = await createFixture(context);
  const delivery = buildDelivery('delivery', 'schedule', 1);

  delivery.policies.retry.attemptTimeoutMs = 50;
  await seedEngine(fixture, [buildSchedule('schedule', 1)], [delivery]);

  let elapsedMilliseconds = 0;
  let resolveEvidence;
  let invocationEnvelope;
  const runtime = buildRuntime({
    clock: {now: () => Date.parse(now) + elapsedMilliseconds, monotonicNow: () => elapsedMilliseconds},
    adapter: async (config, envelope) => {
      invocationEnvelope = envelope;

      return new Promise((resolve) => { resolveEvidence = resolve; });
    },
  });
  const engine = await startEngineSession(fixture.store, runtime);

  try {
    await waitUntil(() => invocationEnvelope);
    elapsedMilliseconds = 51;
    await waitUntil(async () => (await fixture.store.getRecord('attempts', invocationEnvelope.attemptId)).settledAt);

    const receipt = {
      deliveryId: delivery.deliveryId, acceptanceBoundary: 'commandCompleted', receiverId: 'receiver',
      receiptId: 'receipt', acceptedAt: new Date(Date.parse(now) + elapsedMilliseconds).toISOString(),
    };

    resolveEvidence({outcome: 'accepted', effect: 'accepted', receipt});
    await waitUntil(async () => (await fixture.store.getRecord('attempts', invocationEnvelope.attemptId)).receipt);

    const attempt = await fixture.store.getRecord('attempts', invocationEnvelope.attemptId);
    const settledDelivery = await fixture.store.getRecord('deliveries', delivery.deliveryId);

    assert.deepEqual(attempt.receipt, receipt);
    assert.equal(attempt.staleResult, true);
    assert.equal(attempt.outcome, 'uncertain');
    assert.deepEqual(settledDelivery.acceptanceReceipt, receipt);
    assert.equal(settledDelivery.state, 'retrying');
  } finally {
    resolveEvidence?.({outcome: 'uncertain', effect: 'possible'});
    await engine.stop();
  }
});

test.test('a schedule-local limit failure leaves unrelated delivery dispatch available', async (context) => {
  const fixture = await createFixture(context);
  const brokenSchedule = buildSchedule('broken', 1);

  brokenSchedule.definition = {time: {kind: 'at'}, policies: structuredClone(defaultPolicies)};
  brokenSchedule.evaluation.nextNominalAt = now;
  await seedEngine(fixture, [brokenSchedule, buildSchedule('healthy', 2)], [buildDelivery('healthy-delivery', 'healthy', 1)]);

  const storeContext = Object.create(fixture.store);

  storeContext.getScheduleDeliveries = async (scheduleId, options) => {
    if (scheduleId === 'broken') throw Object.assign(new Error('Injected enumeration limit'), {code: 'LIMIT_EXCEEDED'});

    return fixture.store.getScheduleDeliveries(scheduleId, options);
  };

  const engine = await startEngineSession(storeContext, buildRuntime(), {step: true, maximumAttempts: 1});
  const result = await engine.completion;

  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal((await fixture.store.getRecord('schedules', 'broken')).evaluation.blockReason, 'configurationBlocked');
  assert.equal((await fixture.store.getRecord('deliveries', 'healthy-delivery')).state, 'accepted');
  assert.deepEqual(await fixture.store.getDueSchedules({now}), []);
});

test.test('historical inspection survives an unavailable current rule and preserves retired identities', async (context) => {
  const fixture = await createFixture(context);
  const schedule = buildSchedule('schedule', 1);
  const delivery = buildDelivery('historical', 'schedule', 1);
  const selection = buildSelection(old, {kind: 'at'}, {instanceId: 'review', scheduleId: 'schedule', definitionGeneration: '1'});

  schedule.definitionGeneration = '2';
  schedule.definition = {time: {kind: 'unsupported'}};
  delivery._coverage = createCoverage({kind: 'at', at: old}, selection);
  delivery.state = 'canceled';
  delivery.terminalAt = old;
  await fixture.store.commitManagement({changes: {schedules: [schedule], deliveries: [delivery]}});

  const scheduler = createScheduler({clock: {now: () => Date.parse(now), monotonicNow: () => performance.now()}});
  const query = {scheduleId: 'schedule', nominalAt: old};
  const retained = await scheduler.execute('inspectSchedule', query, fixture.store);

  assert.equal(retained.ok, true, JSON.stringify(retained.error));
  assert.equal(retained.data.queriedOccurrence.status, 'recorded');
  assert.deepEqual(retained.data.queriedOccurrence.occurrenceIds, [selection.occurrenceId]);
  await pruneFixture(fixture, 'retire-historical');

  const retired = await scheduler.execute('inspectSchedule', query, fixture.store);

  assert.equal(retired.ok, true, JSON.stringify(retired.error));
  assert.equal(retired.data.queriedOccurrence.status, 'historyRetired');
  assert.deepEqual(retired.data.queriedOccurrence.occurrenceIds, [selection.occurrenceId]);
});

function createTemporaryDirectory(context) {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-schedules-review-case-'));

  context.after(() => fs.rmSync(temporaryDirPath, {recursive: true, force: true}));

  return temporaryDirPath;
}

async function createFixture(context, settings = {}) {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-schedules-review-case-'));
  const databaseFilePath = path.join(temporaryDirPath, 'instance.sqlite');
  const instance = {
    instanceId: 'review', storageFormat, storageDriver: 'sqlite', createdAt: old,
    controlRevision: '1', historyId: 'review-history', _cursorSecret: 'review-secret', settings: {...defaultsSettings, ...settings},
  };
  const store = await createSqliteStore({databaseFilePath, instance});

  context.after(async () => {
    await store.close();
    fs.rmSync(temporaryDirPath, {recursive: true, force: true});
  });

  return {store, databaseFilePath};
}

function buildSchedule(scheduleId, position, state = 'enabled') {
  return {
    scheduleId, position: String(position), state, controlRevision: '1', definitionGeneration: '1',
    effectiveAt: old, exhausted: true, evaluation: {nextNominalAt: null}, action: buildAction(),
  };
}

function buildAction() {
  return {
    actionId: 'action', actionRevision: '1', acceptanceBoundary: 'commandCompleted',
    replaySafety: {mode: 'repeatSafe'}, targetResolution: 'none',
  };
}

function buildDelivery(deliveryId, scheduleId, position) {
  return {
    deliveryId, scheduleId, position: String(position), queuePosition: String(position), definitionGeneration: '1',
    deliveryRevision: '1', state: 'waiting', scheduledAt: now, firstScheduledAt: now, lastScheduledAt: now,
    representedCount: '1', createdAt: now, frozenAt: null, firstAttemptAt: null, attemptCount: '0',
    nextAttemptAt: now, expiresAt: null, retryDeadlineAt: null, uncertainEffect: false, action: buildAction(),
    acceptanceBoundary: 'commandCompleted', policies: structuredClone(defaultPolicies),
    occurrenceCoverage: {firstOccurrenceId: 'occurrence', lastOccurrenceId: 'occurrence', representedCount: '1', coalescedCount: '0'},
    payload: {_type: 'event', nested: {_id: 'payload'}, rows: [{_index: 1}]},
    destination: {_id: 'destination', nested: {_private: 'opaque'}}, _private: 'internal',
  };
}

async function seedEngine(fixture, schedules, deliveries) {
  await fixture.store.commitManagement({
    counters: {schedules: String(schedules.length), deliveries: String(deliveries.length), queue: String(deliveries.length), attempts: '0'},
    changes: {schedules, deliveries, actions: [{...buildAction(), config: {kind: 'command'}}]},
  });
}

function buildRuntime(overrides = {}) {
  return {
    clock: {now: () => Date.parse(now), monotonicNow: () => performance.now()},
    adapter: async () => ({outcome: 'accepted', effect: 'accepted'}), random: () => 0,
    yield: () => new Promise((resolve) => setImmediate(resolve)),
    wait: () => new Promise((resolve) => setTimeout(resolve, 5)), ...overrides,
  };
}

async function waitUntil(readValue) {
  const timeoutAt = performance.now() + 2000;

  while (performance.now() < timeoutAt) {
    const value = await readValue();

    if (value) return value;

    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  throw new Error('Timed out waiting for fixture condition');
}

async function pruneFixture(fixture, requestId) {
  const runtime = {
    clock: {now: () => Date.parse(now), monotonicNow: () => performance.now()},
    yield: () => new Promise((resolve) => setImmediate(resolve)),
  };
  const result = await executeMutation('pruneHistory', {requestId, before: now, maxRecords: 1000}, fixture.store, runtime, performance.now() + 2000);

  assert.equal(result.ok, true, JSON.stringify(result.error));

  return result;
}
