import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as test from 'node:test';

import {validateResult} from '../src/validation.mjs';

const hasRequiredRuntime = Number(process.versions.node.split('.')[0]) >= 26 && typeof globalThis.Temporal !== 'undefined';

test.test('Real context-free, instance, action, and receipt results conform without time evaluation', async () => {
  const core = await import('../src/index.mjs');
  const instanceDirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-schedules-schema-basic-'));
  const manifestFilePath = path.join(instanceDirPath, 'instance.json');
  const context = {instanceManifestFilePath: manifestFilePath};

  async function executeChecked(operation, input = {}, options = {}) {
    const result = await core.execute(operation, input, options.context ?? context);

    assert.doesNotThrow(() => validateResult(operation, result), `${operation}: ${JSON.stringify(result)}`);
    if (!options.allowFailure) assert.equal(result.ok, true, `${operation}: ${JSON.stringify(result.error)}`);

    return result;
  }

  try {
    await executeChecked('getBuild', {}, {context: {}});
    await executeChecked('getSchema', {}, {context: {}});
    await executeChecked('generateId', {}, {context: {}});

    const instanceInput = {requestId: 'instance-create', instanceId: 'schema-basic', manifestFilePath, storage: {driver: 'sqlite', options: {databaseFilePath: path.join(instanceDirPath, 'instance.sqlite')}}};
    const instanceCreateResult = await executeChecked('createInstance', instanceInput, {context: {}});

    await executeChecked('getInstance');
    await executeChecked('updateInstanceSettings', {requestId: 'instance-configure', expectedControlRevision: instanceCreateResult.data.controlRevision, settings: {maxActiveAttempts: 2}});

    const config = {kind: 'command', executableFilePath: process.execPath, arguments: [], workingDirPath: instanceDirPath, environment: {TEST_CREDENTIAL: 'synthetic-value'}, acceptanceBoundary: 'commandCompleted', replaySafety: {mode: 'repeatSafe'}};
    const actionCreateResult = await executeChecked('createAction', {requestId: 'action-create', actionId: 'command', config});

    await executeChecked('updateAction', {requestId: 'action-update', actionId: 'command', expectedActionRevision: actionCreateResult.data.actionRevision, config});

    const actionGetResult = await executeChecked('getAction', {actionId: 'command'});

    assert.equal(actionGetResult.data.config.environment.TEST_CREDENTIAL, '[REDACTED]');
    await executeChecked('getAction', {actionId: 'command', actionRevision: '1'});
    await executeChecked('listActions');
    await executeChecked('listSchedules');
    await executeChecked('listDeliveries');
    await executeChecked('listAttempts');
    await executeChecked('getEngineStatus');
    await executeChecked('validateDefinitions', {document: {format: 'agent-schedules/definitions', operations: []}});
    await executeChecked('applyDefinitions', {requestId: 'empty-apply', document: {format: 'agent-schedules/definitions', operations: []}});
    await executeChecked('pruneHistory', {requestId: 'history-prune', before: '2000-01-01T00:00:00.000Z'});

    for (const requestId of ['instance-create', 'instance-configure', 'action-create', 'action-update', 'empty-apply', 'history-prune']) {
      const mutationStatusResult = await executeChecked('getMutationStatus', {requestId});

      assert.equal(mutationStatusResult.requestId, null);
      assert.equal(mutationStatusResult.data.status, 'retained');
    }

    const absentStatusResult = await executeChecked('getMutationStatus', {requestId: 'absent-request'});

    assert.equal(absentStatusResult.data.status, 'absent');

    const replayResult = await executeChecked('createAction', {requestId: 'action-create', actionId: 'command', config});

    assert.equal(replayResult.replayed, true);
    assert.equal(replayResult.data.actionRevision, '1');

    const conflictResult = await executeChecked('createAction', {requestId: 'action-create', actionId: 'different-command', config}, {allowFailure: true});

    assert.equal(conflictResult.error.code, 'REQUEST_CONFLICT');
    await executeChecked('getSchedule', {scheduleId: 'missing'}, {allowFailure: true});
    await executeChecked('pauseSchedule', {requestId: 'missing-pause', scheduleId: 'missing', expectedControlRevision: '1'}, {allowFailure: true});

    const rejectedStatusResult = await executeChecked('getMutationStatus', {requestId: 'missing-pause'});

    assert.equal(rejectedStatusResult.data.result.ok, false);
  } finally {
    await fs.rm(instanceDirPath, {recursive: true, force: true});
  }
});

test.test('Every emitted management and engine observation conforms to the published schemas', {skip: !hasRequiredRuntime}, async () => {
  const core = await import('../src/index.mjs');
  const instanceDirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-schedules-schema-'));
  const manifestFilePath = path.join(instanceDirPath, 'instance.json');
  const context = {instanceManifestFilePath: manifestFilePath};
  const requestIds = new Set();
  let engine;

  async function executeChecked(operation, input = {}, options = {}) {
    const result = await core.execute(operation, input, options.context ?? context);

    assert.doesNotThrow(() => validateResult(operation, result), `${operation}: ${JSON.stringify(result)}`);

    if (!options.allowFailure) assert.equal(result.ok, true, `${operation}: ${JSON.stringify(result.error)}`);
    if (input.requestId && operation !== 'getMutationStatus') requestIds.add(input.requestId);

    return result;
  }

  try {
    await executeChecked('getBuild', {}, {context: {}});
    await executeChecked('getSchema', {}, {context: {}});
    await executeChecked('generateId', {}, {context: {}});
    await executeChecked('createInstance', {requestId: 'instance-create', instanceId: 'schema-test', manifestFilePath, storage: {driver: 'sqlite', options: {databaseFilePath: path.join(instanceDirPath, 'instance.sqlite')}}}, {context: {}});
    await executeChecked('getInstance');
    await executeChecked('updateInstanceSettings', {requestId: 'instance-configure', expectedControlRevision: '1', settings: {maxActiveAttempts: 2}});

    const config = {kind: 'command', executableFilePath: process.execPath, arguments: ['-e', 'process.stdin.resume();'], workingDirPath: instanceDirPath, acceptanceBoundary: 'commandCompleted', replaySafety: {mode: 'repeatSafe'}};

    await executeChecked('createAction', {requestId: 'action-create', actionId: 'command', config});
    await executeChecked('updateAction', {requestId: 'action-update', actionId: 'command', expectedActionRevision: '1', config});
    await executeChecked('getAction', {actionId: 'command'});
    await executeChecked('listActions');

    const definition = {time: {kind: 'at', at: '2000-01-01T00:00:00.000Z'}, action: {actionId: 'command'}, destination: null, payload: {text: 'schema test'}};
    const created = await executeChecked('createSchedule', {requestId: 'schedule-create', scheduleId: 'one-time', definition});

    await executeChecked('getSchedule', {scheduleId: 'one-time'});
    await executeChecked('previewSchedule', {definition: {...definition, time: {kind: 'interval', everyMs: 1_000}}});
    await executeChecked('listSchedules');
    await executeChecked('inspectSchedule', {scheduleId: 'one-time'});
    await executeChecked('stepEngine', {maxAttempts: 1});
    await executeChecked('getEngineStatus');

    const deliveries = await executeChecked('listDeliveries', {scheduleId: 'one-time'});

    assert.equal(deliveries.data.items.length, 1);

    const deliveryId = deliveries.data.items[0].deliveryId;
    const delivery = await executeChecked('getDelivery', {deliveryId});
    const attempts = await executeChecked('listAttempts', {deliveryId});

    assert.equal(attempts.data.items.length, 1);
    await executeChecked('getAttempt', {attemptId: attempts.data.items[0].attemptId});
    await executeChecked('retryDelivery', {requestId: 'retry-terminal', deliveryId, expectedDeliveryRevision: delivery.data.deliveryRevision}, {allowFailure: true});

    const updated = await executeChecked('updateSchedule', {requestId: 'schedule-update', scheduleId: 'one-time', expectedControlRevision: created.data.controlRevision, definition: {...definition, time: {kind: 'interval', everyMs: 1_000}}});
    const metadata = await executeChecked('updateScheduleMetadata', {requestId: 'schedule-metadata', scheduleId: 'one-time', expectedControlRevision: updated.data.controlRevision, metadata: {label: 'Schema test'}});
    const paused = await executeChecked('pauseSchedule', {requestId: 'schedule-pause', scheduleId: 'one-time', expectedControlRevision: metadata.data.controlRevision});
    const resumed = await executeChecked('resumeSchedule', {requestId: 'schedule-resume', scheduleId: 'one-time', expectedControlRevision: paused.data.controlRevision});

    await executeChecked('cancelSchedule', {requestId: 'schedule-cancel', scheduleId: 'one-time', expectedControlRevision: resumed.data.controlRevision});

    const document = {format: 'agent-schedules/definitions', operations: [{kind: 'create', scheduleId: 'authored', definition: {...definition, time: {kind: 'calendar', timeZone: 'UTC', hour: 8, minute: 0, weekdays: [1]}}, state: 'paused'}]};

    await executeChecked('validateDefinitions', {document});
    await executeChecked('applyDefinitions', {requestId: 'definitions-apply', document});
    await executeChecked('pruneHistory', {requestId: 'history-prune', before: '2000-01-01T00:00:00.000Z'});

    for (const requestId of requestIds) {
      const status = await executeChecked('getMutationStatus', {requestId});

      assert.equal(status.requestId, null);
      assert.equal(status.data.status, 'retained');
    }

    engine = await core.startEngine(context);

    validateResult('getEngineStatus', engine.started);

    const completion = await engine.stop();

    validateResult('runEngine', completion);
    assert.equal(completion.ok, true);
  } finally {
    if (engine) await engine.stop();

    await fs.rm(instanceDirPath, {recursive: true, force: true});
  }
});
