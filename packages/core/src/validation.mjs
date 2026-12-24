import * as crypto from 'node:crypto';
import * as path from 'node:path';

import {parseHttpEndpoint} from '../../adapter-http/src/endpoint.mjs';

import {resolveTimeRule} from './recurrence.mjs';
import {defaultPolicies, defaultsSettings, getSchemaRegistry, limits, operationSchemas, resourceSchemas} from './schema.mjs';

export {defaultPolicies, defaultsSettings};

const schemaRegistry = getSchemaRegistry();
const jsonWhitespacePattern = /[\t\n\r ]/;
const instantPattern = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?([Zz]|([+-])(\d{2}):(\d{2}))$/;

export function validateInput(operation, input) {
  if (!Object.hasOwn(operationSchemas, operation)) throw createValidationError('INVALID_INPUT', 'Unknown operation.');

  assertJsonValue(input);
  assertByteLimit(canonicalize(input), limits.inputBytes);

  const normalizedInput = validateSchemaValue(operationSchemas[operation].input, input, true);

  if (operation.startsWith('list') && normalizedInput.cursor !== undefined) {
    if (Object.keys(input).some((key) => key !== 'cursor' && key !== 'limit')) {
      throw createValidationError('INVALID_INPUT', 'Continuation accepts only cursor and optional limit.');
    }
  }

  if (operation === 'listAttempts' && normalizedInput.deliveryId !== undefined && normalizedInput.scheduleId !== undefined) {
    throw createValidationError('INVALID_INPUT', 'Attempt listing accepts at most one selector.');
  }

  if (operation === 'listDeliveries' && normalizedInput.definitionGeneration !== undefined && normalizedInput.scheduleId === undefined) {
    throw createValidationError('INVALID_INPUT', 'A definition generation requires a schedule ID.');
  }

  if (operation === 'getSchema' && normalizedInput.operations?.some((name) => !Object.hasOwn(operationSchemas, name))) {
    throw createValidationError('INVALID_INPUT', 'Schema selection contains an unknown operation.');
  }

  if (normalizedInput.document) {
    const scheduleIds = normalizedInput.document.operations.map((entry) => entry.scheduleId);

    if (new Set(scheduleIds).size !== scheduleIds.length) throw createValidationError('INVALID_INPUT', 'Definition entries must have unique schedule IDs.');

    for (const entry of normalizedInput.document.operations) {
      if (entry.kind !== 'rebind') continue;

      const deliveryIds = entry.relinquishManualRetry.map((failure) => failure.deliveryId);

      if (new Set(deliveryIds).size !== deliveryIds.length) throw createValidationError('INVALID_INPUT', 'Manual retry authorization must name each delivery only once.');

      entry.relinquishManualRetry.sort((left, right) => left.deliveryId < right.deliveryId ? -1 : left.deliveryId > right.deliveryId ? 1 : 0);
    }
  }

  if ((operation === 'createAction' || operation === 'updateAction') && normalizedInput.config.kind === 'command' && normalizedInput.config.resultMode === undefined) {
    normalizedInput.config.resultMode = normalizedInput.config.acceptanceBoundary === 'commandCompleted' ? 'exit' : 'receipt';
  }

  return normalizedInput;
}

export function parseJson(text) {
  if (typeof text !== 'string') throw createValidationError('INVALID_INPUT', 'JSON input must be text.');

  let value;

  try {
    value = JSON.parse(text);
  } catch {
    throw createValidationError('INVALID_INPUT', 'Malformed JSON.');
  }

  rejectDuplicateKeys(text);
  assertJsonValue(value);
  assertByteLimit(canonicalize(value), limits.inputBytes);

  return value;
}

export function canonicalize(value) {
  assertJsonValue(value);

  const fragments = [];
  const pending = [{value}];

  while (pending.length > 0) {
    const entry = pending.pop();

    if (Object.hasOwn(entry, 'text')) {
      fragments.push(entry.text);
      continue;
    }

    if (entry.value === null || typeof entry.value !== 'object') {
      fragments.push(JSON.stringify(entry.value));
      continue;
    }

    if (Array.isArray(entry.value)) {
      fragments.push('[');
      pending.push({text: ']'});

      for (let index = entry.value.length - 1; index >= 0; index -= 1) {
        pending.push({value: entry.value[index]});

        if (index > 0) pending.push({text: ','});
      }

      continue;
    }

    const keys = Object.keys(entry.value).sort();

    fragments.push('{');
    pending.push({text: '}'});

    for (let index = keys.length - 1; index >= 0; index -= 1) {
      pending.push({value: entry.value[keys[index]]});
      pending.push({text: ':'});
      pending.push({text: JSON.stringify(keys[index])});

      if (index > 0) pending.push({text: ','});
    }
  }

  return fragments.join('');
}

export function fingerprint(value) {
  return crypto.createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}

export function normalizeDefinition(input, options) {
  const definition = validateResource('ScheduleDefinitionInput', input, {normalize: true});
  const settings = normalizeSettings(options.settings ?? {});

  if (!options.action?.actionId || !options.action?.actionRevision || !options.action?.config) {
    throw createValidationError('INVALID_INPUT', 'A resolved action revision is required.');
  }

  if (options.action.actionId !== definition.action.actionId || (definition.action.actionRevision !== undefined && definition.action.actionRevision !== options.action.actionRevision)) {
    throw createValidationError('INVALID_INPUT', 'Resolved action does not match the requested binding.');
  }

  const actionConfig = normalizeActionConfig(options.action.config);
  const policies = normalizePolicies(definition.policies, settings);
  const time = resolveTimeRule(definition.time, {
    cutoffAt: options.cutoffAt,
    previousTime: options.previousDefinition?.time,
    minimumIntervalMs: settings.minimumIntervalMs,
  });

  if (definition.startAt !== null && definition.endAt !== null && Date.parse(definition.startAt) >= Date.parse(definition.endAt)) {
    throw createValidationError('INVALID_INPUT', 'The end boundary must follow the start boundary.');
  }

  const normalizedDefinition = {
    time,
    action: {actionId: options.action.actionId, actionRevision: options.action.actionRevision},
    destination: definition.destination,
    payload: definition.payload,
    startAt: definition.startAt,
    endAt: definition.endAt,
    policies,
  };

  // The envelope contains no action environment. Reserve fixed identity and
  // attempt metadata space before accepting an opaque payload and destination.
  const envelopeBodyBytes = Buffer.byteLength(canonicalize({payload: definition.payload, destination: definition.destination}), 'utf8');

  if (envelopeBodyBytes + 16_384 > limits.commandEnvelopeBytes) {
    throw createValidationError('LIMIT_EXCEEDED', 'Payload and destination exceed the command envelope budget.');
  }

  if (actionConfig.resultMode === 'exit' && actionConfig.acceptanceBoundary !== 'commandCompleted') {
    throw createValidationError('CAPABILITY_UNSUPPORTED', 'The action cannot establish the requested acceptance boundary.');
  }

  assertByteLimit(canonicalize(normalizedDefinition), limits.definitionBytes);

  return normalizedDefinition;
}

export function normalizeActionConfig(input) {
  const actionConfig = validateResource('ActionConfig', input, {normalize: true});

  if (actionConfig.kind !== 'command') return actionConfig;

  actionConfig.resultMode ??= actionConfig.acceptanceBoundary === 'commandCompleted' ? 'exit' : 'receipt';

  if (actionConfig.resultMode === 'exit' && actionConfig.acceptanceBoundary !== 'commandCompleted') {
    throw createValidationError('CAPABILITY_UNSUPPORTED', 'Exit mode supports only command completion.');
  }

  const environmentNames = Object.keys(actionConfig.environment);
  const credentialNames = Object.keys(actionConfig.credentialFiles);

  if (environmentNames.length + credentialNames.length > 128) {
    throw createValidationError('LIMIT_EXCEEDED', 'Too many environment and credential names.');
  }

  if (credentialNames.some((name) => Object.hasOwn(actionConfig.environment, name))) {
    throw createValidationError('INVALID_INPUT', 'Environment and credential names must not overlap.');
  }

  assertByteLimit(canonicalize(actionConfig), limits.definitionBytes);

  return actionConfig;
}

export function normalizeSettings(input, previousSettings = defaultsSettings) {
  const settingsPatch = validateResource('PartialSettings', input, {normalize: true});
  const settings = {...defaultsSettings, ...previousSettings, ...settingsPatch};

  return validateResource('Settings', settings, {normalize: true});
}

export function normalizePolicies(input = {}, settings = defaultsSettings) {
  const policies = validateResource('PartialPolicies', input, {normalize: true});

  if (policies.retry.initialBackoffMs > policies.retry.maxBackoffMs) {
    throw createValidationError('INVALID_INPUT', 'Initial retry backoff exceeds its maximum.');
  }

  if (policies.catchUp === 'all' && policies.overlap !== 'bufferAll' && policies.overlap !== 'allow') {
    throw createValidationError('INVALID_INPUT', 'Replay-all requires buffer-all or allow overlap.');
  }

  if (policies.overlap !== 'allow' && policies.maxConcurrentDeliveries !== 1) {
    throw createValidationError('INVALID_INPUT', 'Parallel delivery requires allow overlap.');
  }

  if (policies.maxConcurrentDeliveries > settings.maxActiveAttempts) {
    throw createValidationError('INVALID_INPUT', 'Schedule concurrency exceeds the instance limit.');
  }

  return policies;
}

export function validateResource(name, value, options = {}) {
  if (!Object.hasOwn(resourceSchemas, name)) throw createValidationError('INVALID_INPUT', 'Unknown resource schema.');

  assertJsonValue(value);

  return validateSchemaValue(resourceSchemas[name], value, options.normalize ?? false);
}

export function validateResult(operation, result) {
  if (!Object.hasOwn(operationSchemas, operation)) throw createValidationError('INVALID_INPUT', 'Unknown operation.');

  assertJsonValue(result);
  assertByteLimit(canonicalize(result), limits.resultBytes);

  return validateSchemaValue(operationSchemas[operation].result, result, false);
}

export function createValidationError(code, message) {
  return Object.assign(new Error(message), {code, retryable: false, outcome: 'noEffect'});
}

function validateSchemaValue(schema, value, normalize) {
  if (schema?.['x-maxJsonBytes']) {
    const json = canonicalize(value);

    assertByteLimit(json, schema['x-maxJsonBytes']);

    // Bind opaque input to the same JSON used by the receipt, even if the caller edits it during I/O.
    if (normalize && schema['x-jsonValue']) return JSON.parse(json);
  }

  if (schema === true) return value;
  if (schema === false) throw createValidationError('INVALID_INPUT', 'Value is not allowed.');

  if (schema.$ref) {
    const referencedSchema = schemaRegistry.get(schema.$ref);

    if (!referencedSchema) throw createValidationError('INTERNAL_ERROR', 'Unresolved schema reference.');

    return validateSchemaValue(referencedSchema, value, normalize);
  }

  if (schema.oneOf || schema.anyOf) {
    const alternatives = schema.oneOf ?? schema.anyOf;
    const validAlternatives = [];
    let limitError;

    for (const alternative of alternatives) {
      try {
        validAlternatives.push(validateSchemaValue(alternative, value, normalize));
      } catch (error) {
        if (error.code === 'INTERNAL_ERROR') throw error;
        if (error.code === 'LIMIT_EXCEEDED') limitError = error;
      }
    }

    if (validAlternatives.length === 0 || (schema.oneOf && validAlternatives.length !== 1)) {
      if (limitError) throw limitError;

      throw createValidationError('INVALID_INPUT', 'Value does not match an allowed shape.');
    }

    if (!schema.type && !schema.properties) return validAlternatives[0];
  }

  if (Object.hasOwn(schema, 'const') && canonicalize(value) !== canonicalize(schema.const)) {
    throw createValidationError('INVALID_INPUT', 'Value does not match the required constant.');
  }

  if (schema.enum && !schema.enum.some((candidate) => canonicalize(value) === canonicalize(candidate))) {
    throw createValidationError('INVALID_INPUT', 'Unsupported value.');
  }

  if (schema.type === 'null' && value !== null) throw createValidationError('INVALID_INPUT', 'Expected null.');
  if (schema.type === 'boolean' && typeof value !== 'boolean') throw createValidationError('INVALID_INPUT', 'Expected a boolean.');

  if (schema.type === 'integer' || schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) {
      throw createValidationError('INVALID_INPUT', 'Expected a finite numeric value.');
    }

    if ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum)) {
      throw createValidationError('INVALID_INPUT', 'Numeric value is outside its allowed range.');
    }
  }

  if (schema.type === 'string') {
    if (typeof value !== 'string') throw createValidationError('INVALID_INPUT', 'Expected a string.');
    if (schema.minLength !== undefined && [...value].length < schema.minLength) throw createValidationError('INVALID_INPUT', 'String is too short.');
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) throw createValidationError('LIMIT_EXCEEDED', 'String is too long.');
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) throw createValidationError('INVALID_INPUT', 'String has an invalid format.');
    if (schema['x-maxUtf8Bytes']) assertByteLimit(value, schema['x-maxUtf8Bytes']);

    if (schema.format === 'absolute-path' && (!path.isAbsolute(value) || value.includes('\0'))) {
      throw createValidationError('INVALID_INPUT', 'An absolute path without NUL is required.');
    }

    if (schema.format === 'agent-schedules-instant') {
      const instant = normalizeInstantSyntax(value);

      if (normalize) value = instant;
    }

    if (schema.format === 'iana-time-zone') validateTimeZone(value);
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw createValidationError('INVALID_INPUT', 'Expected an array.');

    let items = value.map((item) => validateSchemaValue(schema.items ?? true, item, normalize));

    if (schema['x-set'] && normalize) {
      items = [...new Map(items.map((item) => [canonicalize(item), item])).values()];
      items.sort((left, right) => typeof left === 'number' ? left - right : left < right ? -1 : left > right ? 1 : 0);
    }

    if (schema.minItems !== undefined && items.length < schema.minItems) throw createValidationError('INVALID_INPUT', 'Array contains too few items.');
    if (schema.maxItems !== undefined && items.length > schema.maxItems) throw createValidationError('LIMIT_EXCEEDED', 'Array contains too many items.');

    value = items;
  }

  if (schema['x-httpEndpoint']) {
    try {
      parseHttpEndpoint(value);
    } catch {
      throw createValidationError('INVALID_INPUT', 'Invalid HTTP destination or loopback permission.');
    }
  }

  if (schema.type === 'object' || schema.properties) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw createValidationError('INVALID_INPUT', 'Expected an object.');
    if (schema.maxProperties !== undefined && Object.keys(value).length > schema.maxProperties) throw createValidationError('LIMIT_EXCEEDED', 'Object contains too many properties.');

    const normalizedValue = {};

    for (const property of schema.required ?? []) {
      if (!Object.hasOwn(value, property)) throw createValidationError('INVALID_INPUT', 'A required field is missing.');
    }

    for (const [property, propertyValue] of Object.entries(value)) {
      if (schema.propertyNames) validateSchemaValue(schema.propertyNames, property, false);

      const propertySchema = schema.properties && Object.hasOwn(schema.properties, property) ? schema.properties[property] : undefined;

      if (!propertySchema && schema.additionalProperties === false) throw createValidationError('INVALID_INPUT', 'An unknown field is present.');

      const normalizedPropertyValue = validateSchemaValue(propertySchema ?? schema.additionalProperties ?? true, propertyValue, normalize);

      Object.defineProperty(normalizedValue, property, {value: normalizedPropertyValue, enumerable: true, configurable: true, writable: true});
    }

    if (normalize) {
      for (const [property, propertySchema] of Object.entries(schema.properties ?? {})) {
        if (Object.hasOwn(value, property) || !Object.hasOwn(propertySchema, 'default')) continue;

        const normalizedPropertyValue = validateSchemaValue(propertySchema, structuredClone(propertySchema.default), true);

        Object.defineProperty(normalizedValue, property, {value: normalizedPropertyValue, enumerable: true, configurable: true, writable: true});
      }
    }

    value = normalizedValue;
  }

  return value;
}

function assertJsonValue(value) {
  const ancestors = new Set();
  const pending = [{value}];

  while (pending.length > 0) {
    const entry = pending.pop();

    if (entry.finished) {
      ancestors.delete(entry.value);
      continue;
    }

    if (entry.value === null || typeof entry.value === 'boolean') continue;

    if (typeof entry.value === 'number') {
      if (!Number.isFinite(entry.value)) throw createValidationError('INVALID_INPUT', 'Non-finite numbers are not JSON values.');
      continue;
    }

    if (typeof entry.value === 'string') {
      assertUnicode(entry.value);
      continue;
    }

    if (typeof entry.value !== 'object') throw createValidationError('INVALID_INPUT', 'Unsupported JSON value.');
    if (ancestors.has(entry.value)) throw createValidationError('INVALID_INPUT', 'Circular objects are not JSON values.');

    const prototype = Object.getPrototypeOf(entry.value);

    if (!Array.isArray(entry.value) && prototype !== Object.prototype && prototype !== null) {
      throw createValidationError('INVALID_INPUT', 'JSON objects must be plain objects.');
    }

    ancestors.add(entry.value);
    pending.push({value: entry.value, finished: true});

    if (Object.getOwnPropertySymbols(entry.value).length > 0) throw createValidationError('INVALID_INPUT', 'JSON values cannot have symbol properties.');

    if (Array.isArray(entry.value)) {
      if (Object.keys(entry.value).length !== entry.value.length) throw createValidationError('INVALID_INPUT', 'JSON arrays cannot be sparse or have named properties.');

      for (let index = entry.value.length - 1; index >= 0; index -= 1) {
        const descriptor = Object.getOwnPropertyDescriptor(entry.value, String(index));

        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw createValidationError('INVALID_INPUT', 'JSON values cannot contain accessors.');

        pending.push({value: descriptor.value});
      }

      continue;
    }

    for (const key of Object.keys(entry.value)) {
      assertUnicode(key);

      const descriptor = Object.getOwnPropertyDescriptor(entry.value, key);

      if (!Object.hasOwn(descriptor, 'value')) throw createValidationError('INVALID_INPUT', 'JSON values cannot contain accessors.');

      pending.push({value: descriptor.value});
    }
  }
}

function assertUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);

    if (codeUnit < 0xd800 || codeUnit > 0xdfff) continue;

    if (codeUnit > 0xdbff || index + 1 === value.length) throw createValidationError('INVALID_INPUT', 'Unpaired Unicode surrogate.');

    const nextCodeUnit = value.charCodeAt(index + 1);

    if (nextCodeUnit < 0xdc00 || nextCodeUnit > 0xdfff) throw createValidationError('INVALID_INPUT', 'Unpaired Unicode surrogate.');

    index += 1;
  }
}

function rejectDuplicateKeys(text) {
  const containers = [];
  let index = 0;

  while (index < text.length) {
    const character = text[index];

    if (jsonWhitespacePattern.test(character)) {
      index += 1;
      continue;
    }

    if (character === '{') {
      containers.push({kind: 'object', expectingKey: true, keys: new Set()});
      index += 1;
      continue;
    }

    if (character === '[') {
      containers.push({kind: 'array'});
      index += 1;
      continue;
    }

    if (character === '}' || character === ']') {
      containers.pop();
      index += 1;
      continue;
    }

    const container = containers.at(-1);

    if (character === ',') {
      if (container?.kind === 'object') container.expectingKey = true;

      index += 1;
      continue;
    }

    if (character === ':') {
      if (container?.kind === 'object') container.expectingKey = false;

      index += 1;
      continue;
    }

    if (character === '"') {
      const start = index;

      index += 1;

      while (text[index] !== '"') {
        if (text[index] === '\\') index += 1;

        index += 1;
      }

      index += 1;

      if (container?.kind === 'object' && container.expectingKey) {
        const key = JSON.parse(text.slice(start, index));

        if (container.keys.has(key)) throw createValidationError('INVALID_INPUT', 'Duplicate JSON object key.');

        container.keys.add(key);
        container.expectingKey = false;
      }

      continue;
    }

    while (index < text.length && !jsonWhitespacePattern.test(text[index]) && !',]}'.includes(text[index])) index += 1;
  }
}

function normalizeInstantSyntax(value) {
  const match = instantPattern.exec(value);

  if (!match || match[0] !== value) throw createValidationError('INVALID_INPUT', 'Invalid instant.');

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = Number(match[10] ?? 0);
  const offsetMinute = Number(match[11] ?? 0);
  const daysInMonth = [31, (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1] || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) {
    throw createValidationError('INVALID_INPUT', 'Invalid instant components.');
  }

  const milliseconds = Date.parse(value);

  if (!Number.isFinite(milliseconds)) throw createValidationError('INVALID_INPUT', 'Invalid instant.');

  const instant = new Date(milliseconds).toISOString();

  if (!/^\d{4}-/.test(instant)) throw createValidationError('INVALID_INPUT', 'Instant is outside the four-digit year range.');

  return instant;
}

function validateTimeZone(value) {
  if (value.startsWith('+') || value.startsWith('-') || /^[Zz]$/.test(value)) {
    throw createValidationError('INVALID_INPUT', 'A named IANA time zone or UTC is required.');
  }

  try {
    new Intl.DateTimeFormat('en-US', {timeZone: value}).resolvedOptions();
  } catch {
    throw createValidationError('INVALID_INPUT', 'Unknown IANA time zone.');
  }
}

function assertByteLimit(value, maximumBytes) {
  if (Buffer.byteLength(value, 'utf8') > maximumBytes) throw createValidationError('LIMIT_EXCEEDED', 'Value exceeds its UTF-8 byte limit.');
}
