import * as assert from 'node:assert/strict';
import * as test from 'node:test';

import {defaultPolicies, defaultsSettings, getSchemaRegistry, limits, operationSchemas, resourceSchemas, schemaDialect} from '../src/schema.mjs';
import {canonicalize, fingerprint, normalizeActionConfig, normalizeDefinition, normalizePolicies, normalizeSettings, parseJson, validateInput, validateResource, validateResult} from '../src/validation.mjs';

const actionConfig = {kind: 'command', executableFilePath: '/bin/echo', arguments: [], workingDirPath: '/tmp', acceptanceBoundary: 'commandCompleted', replaySafety: {mode: 'repeatSafe'}};
const definition = {time: {kind: 'interval', everyMs: 1_000}, action: {actionId: 'action-1'}, destination: null, payload: null};
const scheduleControl = {requestId: 'request-1', scheduleId: 'schedule-1', expectedControlRevision: '1'};
const document = {format: 'agent-schedules/definitions', operations: [{kind: 'create', scheduleId: 'schedule-1', definition}]};
const operationExamples = {
  getBuild: {}, getSchema: {}, generateId: {},
  createInstance: {requestId: 'request-1', instanceId: 'instance-1', manifestFilePath: '/tmp/instance.json', storage: {driver: 'sqlite', options: {databaseFilePath: '/tmp/instance.sqlite'}}},
  getInstance: {}, updateInstanceSettings: {requestId: 'request-1', expectedControlRevision: '1', settings: {maxActiveAttempts: 2}},
  createAction: {requestId: 'request-1', actionId: 'action-1', config: actionConfig},
  updateAction: {requestId: 'request-1', actionId: 'action-1', expectedActionRevision: '1', config: actionConfig},
  getAction: {actionId: 'action-1'}, listActions: {},
  createSchedule: {requestId: 'request-1', definition}, updateSchedule: {...scheduleControl, definition},
  updateScheduleMetadata: {...scheduleControl, metadata: {label: 'Example'}},
  pauseSchedule: scheduleControl, resumeSchedule: scheduleControl, cancelSchedule: scheduleControl,
  getSchedule: {scheduleId: 'schedule-1'}, listSchedules: {}, previewSchedule: {definition}, inspectSchedule: {scheduleId: 'schedule-1'},
  getDelivery: {deliveryId: 'delivery-1'}, listDeliveries: {}, retryDelivery: {requestId: 'request-1', deliveryId: 'delivery-1', expectedDeliveryRevision: '1'},
  signalDeliveryReady: {requestId: 'request-1', deliveryId: 'delivery-1', attemptId: 'attempt-1'},
  getAttempt: {attemptId: 'attempt-1'}, listAttempts: {}, getMutationStatus: {requestId: 'request-1'}, getEngineStatus: {},
  stepEngine: {}, runEngine: {}, validateDefinitions: {document}, applyDefinitions: {requestId: 'request-1', document},
  pruneHistory: {requestId: 'request-1', before: '2026-12-15T00:00:00Z'},
};

test.test('Every public operation has a closed input schema and an envelope result schema', () => {
  assert.deepEqual(Object.keys(operationExamples).sort(), Object.keys(operationSchemas).sort());

  for (const [operation, input] of Object.entries(operationExamples)) {
    const normalizedInput = validateInput(operation, input);

    assert.equal(typeof normalizedInput, 'object');
    assert.equal(operationSchemas[operation].input.$schema, schemaDialect);
    assert.equal(operationSchemas[operation].result.$schema, schemaDialect);
    assert.throws(() => validateInput(operation, {...input, unknownField: true}), {code: 'INVALID_INPUT'});
    assert.deepEqual(validateInput(operation, normalizedInput), normalizedInput);
  }
});

test.test('Required request identities and canonical decimal strings are enforced', () => {
  for (const [operation, input] of Object.entries(operationExamples)) {
    if (!Object.hasOwn(input, 'requestId')) continue;

    const withoutRequestId = {...input};

    delete withoutRequestId.requestId;
    assert.throws(() => validateInput(operation, withoutRequestId), {code: 'INVALID_INPUT'});
  }

  for (const requestId of ['', '-invalid', 'white space', 'a'.repeat(129), 'caf\u00e9', 'id\n']) {
    assert.throws(() => validateInput('createSchedule', {requestId, definition}), {code: 'INVALID_INPUT'});
  }

  for (const expectedControlRevision of ['01', '-1', '1.0', '1e3', '1\n', 1]) {
    assert.throws(() => validateInput('pauseSchedule', {...scheduleControl, expectedControlRevision}), {code: 'INVALID_INPUT'});
  }

  const expectedControlRevision = '900719925474099312345678901234567890';

  assert.equal(validateInput('pauseSchedule', {...scheduleControl, expectedControlRevision}).expectedControlRevision, expectedControlRevision);
});

test.test('Strict JSON rejects duplicate keys, nonfinite values, and unpaired Unicode', () => {
  for (const content of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"nested":{"key":1,"key":2}}', '[{"__proto__":1,"__proto__":2}]', '{"x":1e999}', '{"x":"\\ud800"}', '{"\\udfff":1}', '{"x":NaN}', '{"x":1,}']) {
    assert.throws(() => parseJson(content), {code: 'INVALID_INPUT'});
  }

  assert.deepEqual(parseJson('{"a":{"key":1},"b":{"key":2},"text":"\\\"key\\\""}'), {a: {key: 1}, b: {key: 2}, text: '"key"'});
  assert.equal(parseJson('"\\ud83d\\ude80"'), '\ud83d\ude80');
  assert.equal(Object.hasOwn(parseJson('{"__proto__":{"safe":true}}'), '__proto__'), true);
});

test.test('SDK values reject non-JSON shapes without invoking accessors', () => {
  const circular = {};

  circular.circular = circular;

  for (const payload of [undefined, NaN, Infinity, 1n, new Date(), new Map(), circular, [, 1], {value: undefined}, '\udfff']) {
    assert.throws(() => validateInput('createSchedule', {requestId: 'request-1', definition: {...definition, payload}}), {code: 'INVALID_INPUT'});
  }

  let getterCalled = false;
  const payload = Object.defineProperty({}, 'value', {enumerable: true, get() { getterCalled = true; return 'unsafe'; }});

  assert.throws(() => validateInput('createSchedule', {requestId: 'request-1', definition: {...definition, payload}}), {code: 'INVALID_INPUT'});
  assert.equal(getterCalled, false);

  const shared = {text: 'shared'};

  assert.equal(canonicalize([shared, shared]), '[{"text":"shared"},{"text":"shared"}]');
});

test.test('Canonicalization is stable, distinguishes omission and null, and preserves array order', () => {
  assert.equal(canonicalize({z: [3, 2, 1], a: {y: true, x: null}}), '{"a":{"x":null,"y":true},"z":[3,2,1]}');
  assert.equal(fingerprint({b: 2, a: 1}), fingerprint({a: 1, b: 2}));
  assert.notEqual(fingerprint({a: [1, 2]}), fingerprint({a: [2, 1]}));
  assert.notEqual(fingerprint({}), fingerprint({anchorAt: null}));

  const deepContent = '['.repeat(5_000) + '0' + ']'.repeat(5_000);

  assert.equal(canonicalize(parseJson(deepContent)), deepContent);
});

test.test('Fixed defaults and set normalization do not resolve mutable inputs', () => {
  const input = {requestId: 'request-1', definition: {...definition, time: {kind: 'after', delayMs: 123}}, metadata: {tags: ['z', 'a', 'z']}};
  const normalizedInput = validateInput('createSchedule', input);

  assert.deepEqual(normalizedInput.definition.time, {kind: 'after', delayMs: 123});
  assert.deepEqual(normalizedInput.definition.action, {actionId: 'action-1'});
  assert.equal(Object.hasOwn(normalizedInput, 'scheduleId'), false);
  assert.deepEqual(normalizedInput.metadata, {label: '', description: '', tags: ['a', 'z']});
  assert.deepEqual(normalizedInput.definition.policies, defaultPolicies);
  assert.equal(normalizedInput.state, 'enabled');
  assert.deepEqual(input.metadata.tags, ['z', 'a', 'z']);

  const explicitInput = {...input, state: 'enabled', metadata: {label: '', description: '', tags: ['a', 'z']}, definition: {...input.definition, startAt: null, endAt: null, policies: structuredClone(defaultPolicies)}};

  assert.equal(fingerprint(normalizedInput), fingerprint(validateInput('createSchedule', explicitInput)));
  assert.deepEqual(validateInput('updateInstanceSettings', operationExamples.updateInstanceSettings).settings, {maxActiveAttempts: 2});
});

test.test('Time shapes normalize offsets and enforce precise calendar and duration syntax', () => {
  for (const at of ['2026-12-15', '2026-12-15T00:00:00', '2026-02-30T00:00:00Z', '2026-12-15T24:00:00Z', '2026-12-15T00:00:60Z', '2026-12-15T00:00:00.1234Z', '2026-12-15T00:00:00+24:00']) {
    assert.throws(() => validateInput('previewSchedule', {definition: {...definition, time: {kind: 'at', at}}}), {code: 'INVALID_INPUT'});
  }

  assert.equal(validateInput('previewSchedule', {definition: {...definition, time: {kind: 'at', at: '2026-12-15t01:02:03.4+01:00'}}}).definition.time.at, '2026-12-15T00:02:03.400Z');

  for (const time of [{kind: 'after', delayMs: 0}, {kind: 'interval', everyMs: 999}, {kind: 'interval', everyMs: Number.MAX_SAFE_INTEGER + 1}, {kind: 'calendar', timeZone: 'UTC', hour: 8, minute: 0, months: []}, {kind: 'calendar', timeZone: '+01:00', hour: 8, minute: 0}, {kind: 'calendar', timeZone: 'Not/AZone', hour: 8, minute: 0}]) {
    assert.throws(() => validateInput('previewSchedule', {definition: {...definition, time}}), {code: 'INVALID_INPUT'});
  }

  const time = {kind: 'calendar', timeZone: 'UTC', hour: 8, minute: 0, weekdays: [5, 1, 5], months: [12, 1]};
  const normalizedTime = validateInput('previewSchedule', {definition: {...definition, time}}).definition.time;

  assert.deepEqual(normalizedTime, {...time, weekdays: [1, 5], months: [1, 12], second: 0, gap: 'shiftForward', fold: 'earlier'});
});

test.test('Closed shapes reject inherited property names at every structured boundary', () => {
  for (const property of ['__proto__', 'constructor', 'toString']) {
    const input = parseJson(`{"requestId":"request-1","${property}":true,"definition":${JSON.stringify(definition)}}`);

    assert.throws(() => validateInput('createSchedule', input), {code: 'INVALID_INPUT'});
  }

  assert.throws(() => validateInput('createSchedule', {requestId: 'request-1', definition: {...definition, time: {...definition.time, timezone: 'UTC'}}}), {code: 'INVALID_INPUT'});
  assert.throws(() => normalizeActionConfig({...actionConfig, replaySafety: {mode: 'repeatSafe', horizonMs: null}}), {code: 'INVALID_INPUT'});
});

test.test('Byte limits count UTF-8 and canonical bodies rather than whitespace', () => {
  const label = '\u00e9'.repeat(128);

  assert.equal(validateInput('updateScheduleMetadata', {...scheduleControl, metadata: {label}}).metadata.label, label);
  assert.throws(() => validateInput('updateScheduleMetadata', {...scheduleControl, metadata: {label: label + 'a'}}), {code: 'LIMIT_EXCEEDED'});

  const maximumPayload = 'x'.repeat(limits.payloadBytes - 2);

  assert.equal(validateInput('createSchedule', {requestId: 'request-1', definition: {...definition, payload: maximumPayload}}).definition.payload.length, maximumPayload.length);
  assert.throws(() => validateInput('createSchedule', {requestId: 'request-1', definition: {...definition, payload: maximumPayload + 'x'}}), {code: 'LIMIT_EXCEEDED'});
  assert.deepEqual(parseJson(' '.repeat(limits.inputBytes + 1) + '{}'), {});
  assert.throws(() => parseJson(JSON.stringify('x'.repeat(limits.inputBytes))), {code: 'LIMIT_EXCEEDED'});
});

test.test('Defaults expansion does not turn a bounded authored request into a pre-receipt syntax rejection', () => {
  const input = {requestId: 'batch-bounds', document: {format: 'agent-schedules/definitions', operations: Array.from({length: 32}, (_, index) => ({kind: 'create', scheduleId: `schedule-${index}`, definition: {...definition, payload: ''}}))}};
  const emptyBytes = Buffer.byteLength(canonicalize(input));
  const payloadLength = Math.floor((limits.inputBytes - emptyBytes - 100) / 32);

  for (const entry of input.document.operations) entry.definition.payload = 'x'.repeat(payloadLength);

  assert.ok(Buffer.byteLength(canonicalize(input)) < limits.inputBytes);

  const normalizedInput = validateInput('applyDefinitions', input);

  assert.ok(Buffer.byteLength(canonicalize(normalizedInput)) > limits.inputBytes);
});

test.test('Pagination and mutually exclusive controls validate before resource work', () => {
  assert.deepEqual(validateInput('listSchedules', {cursor: 'opaque'}), {cursor: 'opaque', limit: 50});
  assert.throws(() => validateInput('listSchedules', {cursor: 'opaque', tag: 'changed'}), {code: 'INVALID_INPUT'});
  assert.throws(() => validateInput('listAttempts', {scheduleId: 'schedule-1', deliveryId: 'delivery-1'}), {code: 'INVALID_INPUT'});
  assert.throws(() => validateInput('listDeliveries', {definitionGeneration: '1'}), {code: 'INVALID_INPUT'});
  assert.throws(() => validateInput('cancelSchedule', {...scheduleControl, unconditional: true}), {code: 'INVALID_INPUT'});
  assert.deepEqual(validateInput('cancelSchedule', {requestId: 'request-1', scheduleId: 'schedule-1', unconditional: true}), {requestId: 'request-1', scheduleId: 'schedule-1', unconditional: true});
  assert.throws(() => validateInput('getSchema', {operations: ['notAnOperation']}), {code: 'INVALID_INPUT'});
});

test.test('Authored batches normalize each entry and reject duplicate scheduling identities', () => {
  const normalizedInput = validateInput('applyDefinitions', {requestId: 'request-1', document});

  assert.equal(normalizedInput.document.operations[0].state, 'enabled');
  assert.deepEqual(normalizedInput.document.operations[0].definition.policies, defaultPolicies);
  assert.throws(() => validateInput('applyDefinitions', {requestId: 'request-1', document: {...document, operations: [...document.operations, ...document.operations]}}), {code: 'INVALID_INPUT'});
  assert.throws(() => validateInput('applyDefinitions', {requestId: 'request-1', document: {...document, operations: [{...document.operations[0], requestId: 'nested'}]}}), {code: 'INVALID_INPUT'});
  assert.throws(() => validateInput('applyDefinitions', {requestId: 'request-1', document: {...document, operations: Array.from({length: 101}, (_, index) => ({...document.operations[0], scheduleId: `schedule-${index}`}))}}), {code: 'LIMIT_EXCEEDED'});
});

test.test('Action normalization makes mode explicit and checks capabilities and credentials', () => {
  assert.equal(normalizeActionConfig(actionConfig).resultMode, 'exit');
  assert.equal(normalizeActionConfig({...actionConfig, acceptanceBoundary: 'durableInput'}).resultMode, 'receipt');
  assert.deepEqual(normalizeActionConfig(actionConfig).environment, {});
  assert.equal(normalizeActionConfig(actionConfig).targetResolution, 'exact');
  assert.throws(() => normalizeActionConfig({...actionConfig, acceptanceBoundary: 'durableInput', resultMode: 'exit'}), {code: 'CAPABILITY_UNSUPPORTED'});
  assert.throws(() => normalizeActionConfig({...actionConfig, environment: {TOKEN: 'secret'}, credentialFiles: {TOKEN: '/tmp/token'}}), {code: 'INVALID_INPUT'});
  assert.throws(() => normalizeActionConfig({...actionConfig, environment: {'BAD=KEY': 'value'}}), {code: 'INVALID_INPUT'});
  assert.throws(() => normalizeActionConfig({...actionConfig, environment: {TOKEN: 'a\0b'}}), {code: 'INVALID_INPUT'});
  assert.throws(() => normalizeActionConfig({...actionConfig, executableFilePath: 'relative'}), {code: 'INVALID_INPUT'});
  assert.throws(() => normalizeActionConfig({...actionConfig, arguments: ['a\0b']}), {code: 'INVALID_INPUT'});

  const environment = Object.fromEntries(Array.from({length: 128}, (_, index) => [`VALUE_${index}`, 'value']));

  assert.throws(() => normalizeActionConfig({...actionConfig, environment, credentialFiles: {CREDENTIAL: '/tmp/token'}}), {code: 'LIMIT_EXCEEDED'});
  assert.equal(normalizeActionConfig({...actionConfig, arguments: ['$(printf unsafe)', ';', '*']}).arguments[0], '$(printf unsafe)');
});

test.test('Policy normalization rejects loss-making combinations and preserves deadline bounds', () => {
  assert.deepEqual(normalizePolicies(), defaultPolicies);

  for (const policies of [{catchUp: 'all'}, {overlap: 'bufferAll', maxConcurrentDeliveries: 2}, {overlap: 'allow', maxConcurrentDeliveries: 9}, {retry: {initialBackoffMs: 2_000, maxBackoffMs: 1_000}}, {maximumLatenessMs: 0}, {retry: {maxAttempts: 0}}, {retry: {retryDurationMs: 0}}]) {
    assert.throws(() => normalizePolicies(policies), {code: 'INVALID_INPUT'});
  }

  assert.equal(normalizePolicies({catchUp: 'all', overlap: 'allow', maxConcurrentDeliveries: 8}).maxConcurrentDeliveries, 8);
  assert.equal(normalizePolicies({retry: {uncertainRetry: 'hold'}}).retry.uncertainRetry, 'hold');

  // Policy compatibility follows receipt lookup. Syntax normalization alone
  // must not turn a replay into a current-state capability rejection.
  assert.equal(validateInput('createSchedule', {requestId: 'request-1', definition: {...definition, policies: {catchUp: 'all'}}}).definition.policies.catchUp, 'all');
});

test.test('Settings patch normalization is bounded and does not erase unrelated settings', () => {
  assert.deepEqual(normalizeSettings({}), defaultsSettings);
  assert.deepEqual(normalizeSettings({maxSchedules: 2}, {...defaultsSettings, maxActiveAttempts: 3}), {...defaultsSettings, maxSchedules: 2, maxActiveAttempts: 3});

  for (const settings of [{minimumIntervalMs: 999}, {maxActiveAttempts: 257}, {receiptRetentionMs: 1}, {terminalHistoryRetentionMs: 1}, {maxSchedules: 0}, {admissionBatchSize: 101}, {maxSchedules: 10_001}]) {
    assert.throws(() => normalizeSettings(settings), {code: 'INVALID_INPUT'});
  }
});

test.test('Schema discovery is complete, resolves every reference, and fits the result bound', () => {
  const schemaRegistry = getSchemaRegistry();
  const pending = [...Object.values(resourceSchemas), ...Object.values(operationSchemas)];

  while (pending.length > 0) {
    const value = pending.pop();

    if (!value || typeof value !== 'object') continue;
    if (value.$ref) assert.equal(schemaRegistry.has(value.$ref), true, value.$ref);

    pending.push(...Object.values(value));
  }

  assert.ok(Buffer.byteLength(JSON.stringify({operations: operationSchemas, resources: resourceSchemas})) < limits.resultBytes);
  assert.throws(() => validateResource('ActionResult', {format: 'agent-schedules/action-result', deliveryId: 'delivery-1', outcome: 'accepted', effect: 'none'}), {code: 'INVALID_INPUT'});
  assert.throws(() => validateResource('ActionResult', {format: 'agent-schedules/action-result', deliveryId: 'delivery-1', outcome: 'uncertain', effect: 'accepted'}), {code: 'INVALID_INPUT'});
  assert.deepEqual(validateResource('ActionResult', {format: 'agent-schedules/action-result', deliveryId: 'delivery-1', outcome: 'permanentRejection', effect: 'possible'}).effect, 'possible');
  assert.throws(() => validateResource('TimeRule', {kind: 'interval', everyMs: 1_000, anchorAt: null}), {code: 'INVALID_INPUT'});

  const result = {format: 'agent-schedules/result', operation: 'generateId', instanceId: null, requestId: null, ok: true, data: {id: 'id-1'}, error: null, replayed: false, recordedAt: null, observedAt: '2026-12-15T00:00:00.000Z'};

  assert.deepEqual(validateResult('generateId', result), result);
  assert.throws(() => validateResult('generateId', {...result, data: {id: 'id-1', private: true}}), {code: 'INVALID_INPUT'});
  assert.throws(() => validateResult('generateId', {...result, ok: false}), {code: 'INVALID_INPUT'});
  assert.throws(() => validateResult('generateId', {...result, observedAt: 'not-a-time'}), {code: 'INVALID_INPUT'});
});

test.test('Definition normalization resolves one-time and preserved interval rules once', {skip: typeof globalThis.Temporal === 'undefined'}, () => {
  const action = {actionId: 'action-1', actionRevision: '7', config: actionConfig};
  const cutoffAt = '2026-12-15T00:00:00.000Z';
  const previousDefinition = {...definition, time: {kind: 'interval', everyMs: 1_000, anchorAt: '2026-12-14T00:00:00.000Z'}};
  const normalizedDefinition = normalizeDefinition(definition, {cutoffAt, previousDefinition, action, settings: defaultsSettings});

  assert.equal(normalizedDefinition.time.anchorAt, previousDefinition.time.anchorAt);
  assert.deepEqual(normalizedDefinition.action, {actionId: 'action-1', actionRevision: '7'});
  assert.deepEqual(normalizedDefinition.policies, defaultPolicies);
  assert.equal(normalizeDefinition({...definition, time: {kind: 'interval', everyMs: 1_000, anchorAt: null}}, {cutoffAt, previousDefinition, action}).time.anchorAt, cutoffAt);
  assert.equal(normalizeDefinition({...definition, time: {kind: 'after', delayMs: 1_000}}, {cutoffAt, action}).time.at, '2026-12-15T00:00:01.000Z');
  assert.throws(() => normalizeDefinition({...definition, startAt: cutoffAt, endAt: cutoffAt}, {cutoffAt, action}), {code: 'INVALID_INPUT'});
  assert.throws(() => normalizeDefinition(definition, {cutoffAt, action, settings: {...defaultsSettings, minimumIntervalMs: 2_000}}), {code: 'INVALID_INPUT'});
});
