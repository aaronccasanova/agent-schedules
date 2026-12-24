export const schemaDialect = 'https://json-schema.org/draft/2020-12/schema';

export const defaultsSettings = Object.freeze({
  minimumIntervalMs: 1_000,
  maxSchedules: 10_000,
  maxUnresolvedDeliveries: 10_000,
  maxUnresolvedDeliveriesPerSchedule: 1_000,
  maxActiveAttempts: 8,
  admissionBatchSize: 100,
  dispatchesPerSecond: 50,
  terminalHistoryRetentionMs: 2_592_000_000,
  receiptRetentionMs: 2_592_000_000,
});

export const defaultPolicies = Object.freeze({
  catchUp: 'latest',
  misfireToleranceMs: 30_000,
  maximumLatenessMs: null,
  overlap: 'bufferLatest',
  maxConcurrentDeliveries: 1,
  retry: Object.freeze({
    attemptTimeoutMs: 30_000,
    initialBackoffMs: 1_000,
    maxBackoffMs: 300_000,
    maxAttempts: null,
    retryDurationMs: null,
    uncertainRetry: 'ifSafe',
  }),
});

export const limits = Object.freeze({
  payloadBytes: 65_536,
  destinationBytes: 16_384,
  definitionBytes: 262_144,
  inputBytes: 1_048_576,
  resultBytes: 1_048_576,
  commandEnvelopeBytes: 131_072,
  commandOutputBytes: 8_192,
  deliveryEnvelopeBytes: 131_072,
  actionResultBytes: 8_192,
  httpAcknowledgmentBytes: 8_192,
  pathBytes: 4_096,
  diagnosticBytes: 2_048,
  errorMessageBytes: 1_024,
  errorDetailsBytes: 8_192,
});

const deliveryStates = ['waiting', 'inFlight', 'retrying', 'blocked', 'held', 'accepted', 'expired', 'failed', 'canceled'];
const scheduleStates = ['enabled', 'paused', 'canceled'];
const acceptanceBoundaries = ['commandCompleted', 'endpointAccepted', 'durablePublication', 'durableInput'];
const receiverBoundaries = acceptanceBoundaries.filter((boundary) => boundary !== 'commandCompleted');
const actionOutcomes = ['accepted', 'temporaryFailure', 'busy', 'blocked', 'permanentRejection', 'uncertain'];
export const attemptOutcomes = Object.freeze([...actionOutcomes, 'canceledBeforeInvocation']);
const errorCodes = ['INVALID_INPUT', 'LIMIT_EXCEEDED', 'INSTANCE_REQUIRED', 'INSTANCE_NOT_FOUND', 'INSTANCE_MISMATCH', 'FORMAT_UNSUPPORTED', 'STORAGE_UNSUPPORTED', 'CAPABILITY_UNSUPPORTED', 'NOT_FOUND', 'ALREADY_EXISTS', 'SCHEDULE_CANCELED', 'REVISION_CONFLICT', 'REQUEST_CONFLICT', 'REQUEST_RETIRED', 'HISTORY_RETIRED', 'CURSOR_INVALID', 'ACTION_BLOCKED', 'DELIVERY_STATE_CONFLICT', 'DELIVERY_EXPIRED', 'RETRY_BUDGET_EXHAUSTED', 'UNSAFE_RETRY', 'CAPACITY_EXCEEDED', 'STORAGE_UNAVAILABLE', 'ENGINE_BUSY', 'DEADLINE_EXCEEDED', 'INTERNAL_ERROR'];
const inspectionReasons = ['ready', 'paused', 'canceled', 'exhausted', 'waitingForTime', 'engineUnavailable', 'instanceCapacity', 'scheduleCapacity', 'overlap', 'retryBackoff', 'configurationBlocked', 'uncertainHeld', 'expired', 'acceptedAtBoundary'];
const integerSchema = {type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER};
const positiveIntegerSchema = {...integerSchema, minimum: 1};
const durationSchema = {...integerSchema};
const positiveDurationSchema = {...positiveIntegerSchema};
const booleanSchema = {type: 'boolean'};
const nullSchema = {type: 'null'};
const decimalSchema = {type: 'string', pattern: '^(0|[1-9][0-9]*)$(?![\\s\\S])'};
const idSchema = {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$(?![\\s\\S])'};
const instantSchema = {type: 'string', format: 'agent-schedules-instant', pattern: '^\\d{4}-\\d{2}-\\d{2}[Tt]\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?(?:[Zz]|[+-]\\d{2}:\\d{2})$(?![\\s\\S])'};
const absolutePathSchema = {...createStringSchema(limits.pathBytes), format: 'absolute-path'};
const jsonSchema = {'x-jsonValue': true};
const payloadSchema = {...jsonSchema, 'x-maxJsonBytes': limits.payloadBytes};
const destinationSchema = {...jsonSchema, 'x-maxJsonBytes': limits.destinationBytes};
const metadataSchema = createObjectSchema({label: {...createStringSchema(256), default: ''}, description: {...createStringSchema(4_096), default: ''}, tags: {...createSetSchema(createStringSchema(64), 16), default: []}}, []);
const retryProperties = {
  attemptTimeoutMs: {...positiveDurationSchema, default: 30_000},
  initialBackoffMs: {...positiveDurationSchema, default: 1_000},
  maxBackoffMs: {...positiveDurationSchema, default: 300_000},
  maxAttempts: {...createNullableSchema(positiveIntegerSchema), default: null},
  retryDurationMs: {...createNullableSchema(positiveDurationSchema), default: null},
  uncertainRetry: {enum: ['ifSafe', 'always', 'hold'], default: 'ifSafe'},
};
const policyProperties = {
  catchUp: {enum: ['latest', 'all', 'skip'], default: 'latest'},
  misfireToleranceMs: {...durationSchema, default: 30_000},
  maximumLatenessMs: {...createNullableSchema(positiveDurationSchema), default: null},
  overlap: {enum: ['bufferLatest', 'bufferAll', 'allow', 'skip'], default: 'bufferLatest'},
  maxConcurrentDeliveries: {...positiveIntegerSchema, maximum: 256, default: 1},
  retry: {...createObjectSchema(retryProperties, []), default: {}},
};
const settingsProperties = {
  minimumIntervalMs: {...integerSchema, minimum: 1_000},
  maxSchedules: {...positiveIntegerSchema, maximum: 10_000},
  maxUnresolvedDeliveries: {...positiveIntegerSchema, maximum: 10_000},
  maxUnresolvedDeliveriesPerSchedule: {...positiveIntegerSchema, maximum: 1_000},
  maxActiveAttempts: {...positiveIntegerSchema, maximum: 256},
  admissionBatchSize: {...positiveIntegerSchema, maximum: 100},
  dispatchesPerSecond: {...positiveIntegerSchema, maximum: 50},
  terminalHistoryRetentionMs: {...integerSchema, minimum: 2_592_000_000},
  receiptRetentionMs: {...integerSchema, minimum: 2_592_000_000},
};
const calendarProperties = {
  kind: {const: 'calendar'},
  timeZone: {...createStringSchema(256), minLength: 1, format: 'iana-time-zone'},
  hour: {type: 'integer', minimum: 0, maximum: 23},
  minute: {type: 'integer', minimum: 0, maximum: 59},
  second: {type: 'integer', minimum: 0, maximum: 59, default: 0},
  months: createSetSchema({type: 'integer', minimum: 1, maximum: 12}, 12, 1),
  daysOfMonth: createSetSchema({type: 'integer', minimum: 1, maximum: 31}, 31, 1),
  weekdays: createSetSchema({type: 'integer', minimum: 1, maximum: 7}, 7, 1),
  gap: {enum: ['shiftForward', 'skip'], default: 'shiftForward'},
  fold: {enum: ['earlier', 'later', 'both', 'skip'], default: 'earlier'},
};
const timeRuleVariants = [
  createObjectSchema({kind: {const: 'at'}, at: createReferenceSchema('Instant')}),
  createObjectSchema({kind: {const: 'after'}, delayMs: positiveDurationSchema}),
  createObjectSchema({kind: {const: 'interval'}, everyMs: {...positiveDurationSchema, minimum: 1_000}, anchorAt: createNullableSchema(createReferenceSchema('Instant'))}, ['kind', 'everyMs']),
  createObjectSchema(calendarProperties, ['kind', 'timeZone', 'hour', 'minute']),
];
const definitionProperties = {
  time: createReferenceSchema('TimeRuleInput'),
  action: createObjectSchema({actionId: createReferenceSchema('ID'), actionRevision: createReferenceSchema('Decimal')}, ['actionId']),
  destination: destinationSchema,
  payload: payloadSchema,
  startAt: {...createNullableSchema(createReferenceSchema('Instant')), default: null},
  endAt: {...createNullableSchema(createReferenceSchema('Instant')), default: null},
  policies: {...createReferenceSchema('PartialPolicies'), default: {}},
};
const replaySafetySchema = {oneOf: [
  createObjectSchema({mode: {const: 'repeatSafe'}}),
  createObjectSchema({mode: {const: 'deduplicated'}, horizonMs: createNullableSchema(positiveDurationSchema)}),
  createObjectSchema({mode: {const: 'unproven'}}),
]};
const environmentNameSchema = {...createStringSchema(128), pattern: '^[^=\\u0000]*$(?![\\s\\S])'};
const commandActionProperties = {
  kind: {const: 'command'},
  executableFilePath: absolutePathSchema,
  arguments: {type: 'array', maxItems: 256, items: {...createStringSchema(8_192), pattern: '^[^\\u0000]*$(?![\\s\\S])'}},
  workingDirPath: absolutePathSchema,
  environment: {...createMapSchema({...createStringSchema(8_192), pattern: '^[^\\u0000]*$(?![\\s\\S])'}, environmentNameSchema, 128), default: {}},
  credentialFiles: {...createMapSchema(absolutePathSchema, environmentNameSchema, 128), default: {}},
  acceptanceBoundary: {enum: acceptanceBoundaries},
  resultMode: {enum: ['exit', 'receipt']},
  replaySafety: replaySafetySchema,
  targetResolution: {enum: ['exact', 'logical', 'freshRun', 'none'], default: 'exact'},
};
const commandActionSchema = {...createObjectSchema(commandActionProperties, ['kind', 'executableFilePath', 'arguments', 'workingDirPath', 'acceptanceBoundary', 'replaySafety']), 'x-maxJsonBytes': limits.definitionBytes};
const receiverProperties = {
  acceptanceBoundary: {enum: receiverBoundaries},
  replaySafety: replaySafetySchema,
  targetResolution: commandActionProperties.targetResolution,
};
const handlerActionSchema = createObjectSchema({
  ...receiverProperties,
  kind: {const: 'handler'},
  name: createReferenceSchema('ID'),
}, ['kind', 'name', 'acceptanceBoundary', 'replaySafety']);
const httpActionSchema = {
  ...createObjectSchema({
    ...receiverProperties,
    kind: {const: 'http'},
    url: {...createStringSchema(2_048), format: 'agent-schedules-http-url'},
    credentialRef: createReferenceSchema('ID'),
    allowInsecureLoopback: {...booleanSchema, default: false},
  }, ['kind', 'url', 'acceptanceBoundary', 'replaySafety']),
  oneOf: [
    {properties: {url: {type: 'string', pattern: '^[Hh][Tt][Tt][Pp][Ss]://'}}},
    {
      properties: {
        url: {type: 'string', pattern: String.raw`^[Hh][Tt][Tt][Pp]://(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?:/|$)`},
        allowInsecureLoopback: {const: true},
      },
      required: ['allowInsecureLoopback'],
    },
  ],
  'x-httpEndpoint': true,
};
const nominalSourceSchema = {oneOf: [
  createObjectSchema({kind: {const: 'at'}}),
  createObjectSchema({kind: {const: 'interval'}, ordinal: createReferenceSchema('Decimal')}),
  createObjectSchema({kind: {const: 'calendar'}, localDate: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$(?![\\s\\S])'}, localTime: {type: 'string', pattern: '^\\d{2}:\\d{2}:\\d{2}\\.\\d{3}$(?![\\s\\S])'}, branch: {enum: ['unique', 'shifted', 'earlier', 'later']}}),
]};
const nullableInstantSchema = createNullableSchema(createReferenceSchema('Instant'));
const nullableIdSchema = createNullableSchema(createReferenceSchema('ID'));
const nullableSelectionSchema = createNullableSchema(createReferenceSchema('NominalSelection'));
const evaluationSchema = createObjectSchema({
  cutoffAt: nullableInstantSchema,
  completedThrough: nullableSelectionSchema,
  rangeInProgress: createNullableSchema(createObjectSchema({cutoffAt: createReferenceSchema('Instant'), lastVisited: nullableSelectionSchema, firstRepresented: nullableSelectionSchema, lastRepresented: nullableSelectionSchema, representedCount: createReferenceSchema('Decimal'), skippedCount: createReferenceSchema('Decimal'), expiredCount: createReferenceSchema('Decimal')})),
  nextNominalAt: nullableInstantSchema,
  backlogSince: nullableInstantSchema,
  blockReason: createNullableSchema(createStringSchema(2_048)),
});
const actionSummaryProperties = {actionId: createReferenceSchema('ID'), actionRevision: createReferenceSchema('Decimal'), position: createReferenceSchema('Decimal'), createdAt: createReferenceSchema('Instant'), updatedAt: createReferenceSchema('Instant'), acceptanceBoundary: {enum: acceptanceBoundaries}, replaySafety: createReferenceSchema('ReplaySafety')};
const scheduleSummaryProperties = {
  scheduleId: createReferenceSchema('ID'), position: createReferenceSchema('Decimal'), controlRevision: createReferenceSchema('Decimal'), definitionGeneration: createReferenceSchema('Decimal'),
  state: {enum: scheduleStates}, exhausted: booleanSchema, metadata: createReferenceSchema('ScheduleMetadata'), createdAt: createReferenceSchema('Instant'), updatedAt: createReferenceSchema('Instant'), effectiveAt: createReferenceSchema('Instant'),
  action: createObjectSchema({actionId: createReferenceSchema('ID'), actionRevision: createReferenceSchema('Decimal'), acceptanceBoundary: {enum: acceptanceBoundaries}, replaySafety: createReferenceSchema('ReplaySafety'), targetResolution: {enum: ['exact', 'logical', 'freshRun', 'none']}}),
  nextNominalAt: nullableInstantSchema, pendingDeliveryCount: integerSchema, retired: {const: false},
};
const deliverySummaryProperties = {
  deliveryId: createReferenceSchema('ID'), position: createReferenceSchema('Decimal'), queuePosition: createReferenceSchema('Decimal'), scheduleId: createReferenceSchema('ID'), definitionGeneration: createReferenceSchema('Decimal'), deliveryRevision: createReferenceSchema('Decimal'), state: {enum: deliveryStates},
  scheduledAt: createReferenceSchema('Instant'), firstScheduledAt: createReferenceSchema('Instant'), lastScheduledAt: createReferenceSchema('Instant'), representedCount: createReferenceSchema('Decimal'), createdAt: createReferenceSchema('Instant'), frozenAt: nullableInstantSchema,
  firstAttemptAt: nullableInstantSchema, attemptCount: createReferenceSchema('Decimal'), nextAttemptAt: nullableInstantSchema, expiresAt: nullableInstantSchema, retryDeadlineAt: nullableInstantSchema, acceptanceBoundary: {enum: acceptanceBoundaries}, acceptedAt: nullableInstantSchema,
  uncertainEffect: booleanSchema, blockReason: createNullableSchema(createStringSchema(2_048)), lastAttemptId: nullableIdSchema,
};
const occurrenceCoverageSchema = createObjectSchema({firstOccurrenceId: createReferenceSchema('ID'), lastOccurrenceId: createReferenceSchema('ID'), representedCount: createReferenceSchema('Decimal'), coalescedCount: createReferenceSchema('Decimal')});
const receiptSchema = createObjectSchema({deliveryId: createReferenceSchema('ID'), acceptanceBoundary: {enum: acceptanceBoundaries}, receiverId: {...createStringSchema(1_024), minLength: 1}, receiptId: {...createStringSchema(1_024), minLength: 1}, acceptedAt: createReferenceSchema('Instant')});
const envelopeProperties = {
  instanceId: createReferenceSchema('ID'),
  scheduleId: createReferenceSchema('ID'),
  definitionGeneration: createReferenceSchema('Decimal'),
  deliveryId: createReferenceSchema('ID'),
  attemptId: createReferenceSchema('ID'),
  attemptNumber: createReferenceSchema('Decimal'),
  actionId: createReferenceSchema('ID'),
  actionRevision: createReferenceSchema('Decimal'),
  scheduledAt: createReferenceSchema('Instant'),
  firstScheduledAt: createReferenceSchema('Instant'),
  lastScheduledAt: createReferenceSchema('Instant'),
  representedCount: createReferenceSchema('Decimal'),
  occurrenceCoverage: createReferenceSchema('OccurrenceCoverage'),
  destination: destinationSchema,
  payload: payloadSchema,
  firstAttemptAt: createReferenceSchema('Instant'),
  expiresAt: nullableInstantSchema,
  replaySafetyDeadlineAt: nullableInstantSchema,
  attemptDeadlineAt: createReferenceSchema('Instant'),
};
const attemptSchema = createObjectSchema({
  attemptId: createReferenceSchema('ID'), position: createReferenceSchema('Decimal'), deliveryId: createReferenceSchema('ID'), attemptNumber: createReferenceSchema('Decimal'), ownerEpoch: createReferenceSchema('Decimal'), admittedAt: createReferenceSchema('Instant'), startedAt: nullableInstantSchema, deadlineAt: createReferenceSchema('Instant'), settledAt: nullableInstantSchema,
  outcome: createNullableSchema({enum: attemptOutcomes}), effect: {enum: ['none', 'possible', 'accepted']}, code: createNullableSchema(createStringSchema(1_024)), diagnostic: createNullableSchema(createStringSchema(limits.diagnosticBytes)), diagnosticTruncated: booleanSchema, receipt: createNullableSchema(createReferenceSchema('AcceptanceReceipt')), staleResult: booleanSchema,
});
const engineStatusSchema = createObjectSchema({
  status: {enum: ['running', 'stopped', 'leaseExpired']}, ownerId: nullableIdSchema, ownerEpoch: createReferenceSchema('Decimal'),
  leaseExpiresAt: nullableInstantSchema, lastHeartbeatAt: nullableInstantSchema, lastReconciliationAt: nullableInstantSchema,
  lastReconciliationOwnerEpoch: createNullableSchema(createReferenceSchema('Decimal')),
  skippedBindings: {type: 'array', maxItems: 16, items: createObjectSchema({
    ownerId: createReferenceSchema('ID'), ownerEpoch: createReferenceSchema('Decimal'),
    actionId: createReferenceSchema('ID'), actionRevision: createReferenceSchema('Decimal'),
    reason: {enum: ['missingHandler', 'missingCredentialProvider']},
  })},
  skippedBindingCount: integerSchema,
  activeAttemptCount: integerSchema, unresolvedDeliveryCount: integerSchema, unevaluatedScheduleCount: integerSchema,
  oldestUnevaluatedAt: nullableInstantSchema, nextEvaluationAt: nullableInstantSchema, observedAt: createReferenceSchema('Instant'),
});
const canceledScheduleSchema = createObjectSchema({scheduleId: createReferenceSchema('ID'), position: createReferenceSchema('Decimal'), controlRevision: createReferenceSchema('Decimal'), definitionGeneration: createReferenceSchema('Decimal'), state: {const: 'canceled'}, canceledAt: createReferenceSchema('Instant'), retired: {const: true}});
const scheduleObservationSchema = {oneOf: [createReferenceSchema('Schedule'), createReferenceSchema('CanceledScheduleTombstone')]};
const scheduleSummaryObservationSchema = {oneOf: [createReferenceSchema('ScheduleSummary'), createReferenceSchema('CanceledScheduleTombstone')]};
const failureRevisionsSchema = {type: 'array', items: createReferenceSchema('FailureRevision'), uniqueItems: true};
const definitionsEntrySchema = {oneOf: [
  createObjectSchema({kind: {const: 'create'}, scheduleId: createReferenceSchema('ID'), definition: createReferenceSchema('ScheduleDefinitionInput'), metadata: {...createReferenceSchema('ScheduleMetadataInput'), default: {}}, state: {enum: ['enabled', 'paused'], default: 'enabled'}}, ['kind', 'scheduleId', 'definition']),
  createObjectSchema({kind: {const: 'update'}, scheduleId: createReferenceSchema('ID'), expectedControlRevision: createReferenceSchema('Decimal'), definition: createReferenceSchema('ScheduleDefinitionInput')}),
  createObjectSchema({
    kind: {const: 'rebind'}, scheduleId: createReferenceSchema('ID'), expectedControlRevision: createReferenceSchema('Decimal'),
    action: createObjectSchema(definitionProperties.action.properties), destination: destinationSchema,
    relinquishManualRetry: {...failureRevisionsSchema, default: []},
  }, ['kind', 'scheduleId', 'expectedControlRevision', 'action']),
]};
const requestProperties = {requestId: createReferenceSchema('ID')};
const scheduleControlProperties = {...requestProperties, scheduleId: createReferenceSchema('ID'), expectedControlRevision: createReferenceSchema('Decimal')};
const listProperties = {limit: {...positiveIntegerSchema, maximum: 200, default: 50}, cursor: {...createStringSchema(8_192), minLength: 1}};

export const resourceSchemas = Object.fromEntries(Object.entries({
  ID: idSchema,
  Decimal: decimalSchema,
  Instant: instantSchema,
  ScheduleMetadataInput: metadataSchema,
  ScheduleMetadata: createObjectSchema(metadataSchema.properties),
  PartialSettings: createObjectSchema(settingsProperties, []),
  Settings: createObjectSchema(settingsProperties),
  PartialPolicies: createObjectSchema(policyProperties, []),
  Policies: createObjectSchema({...policyProperties, retry: createObjectSchema(retryProperties)}),
  TimeRuleInput: {oneOf: timeRuleVariants},
  TimeRule: {oneOf: [timeRuleVariants[0], createObjectSchema({...timeRuleVariants[2].properties, anchorAt: createReferenceSchema('Instant')}), createObjectSchema(calendarProperties, ['kind', 'timeZone', 'hour', 'minute', 'second', 'gap', 'fold'])]},
  ScheduleDefinitionInput: {...createObjectSchema(definitionProperties, ['time', 'action', 'destination', 'payload']), 'x-maxJsonBytes': limits.definitionBytes},
  ScheduleDefinition: createObjectSchema({...definitionProperties, time: createReferenceSchema('TimeRule'), action: createObjectSchema(definitionProperties.action.properties), policies: createReferenceSchema('Policies')}),
  ReplaySafety: replaySafetySchema,
  ActionConfig: {oneOf: ['CommandActionConfig', 'HandlerActionConfig', 'HttpActionConfig'].map(createReferenceSchema)},
  CommandActionConfig: commandActionSchema,
  HandlerActionConfig: handlerActionSchema,
  HttpActionConfig: httpActionSchema,
  NominalSource: nominalSourceSchema,
  NominalSelection: createObjectSchema({occurrenceId: createReferenceSchema('ID'), scheduledAt: createReferenceSchema('Instant'), source: createReferenceSchema('NominalSource')}),
  PreviewOccurrence: createObjectSchema({scheduledAt: createReferenceSchema('Instant'), source: createReferenceSchema('NominalSource'), localOffset: createNullableSchema(createStringSchema(32))}),
  Evaluation: evaluationSchema,
  DeliveryCounts: createObjectSchema(Object.fromEntries(deliveryStates.map((state) => [state, integerSchema]))),
  OccurrenceCoverage: occurrenceCoverageSchema,
  AcceptanceReceipt: receiptSchema,
  ReceiverReceipt: createObjectSchema({...receiptSchema.properties, acceptanceBoundary: {enum: receiverBoundaries}}),
  Instance: createObjectSchema({instanceId: createReferenceSchema('ID'), storageFormat: createStringSchema(128), storageDriver: {const: 'sqlite'}, createdAt: createReferenceSchema('Instant'), controlRevision: createReferenceSchema('Decimal'), settings: createReferenceSchema('Settings'), historyId: createReferenceSchema('ID')}),
  ActionSummary: createObjectSchema(actionSummaryProperties),
  Action: createObjectSchema({...actionSummaryProperties, config: createReferenceSchema('ActionConfig'), credentialsRedacted: {const: true}}),
  ActionBinding: scheduleSummaryProperties.action,
  ScheduleSummary: createObjectSchema(scheduleSummaryProperties),
  Schedule: createObjectSchema({...scheduleSummaryProperties, definition: createReferenceSchema('ScheduleDefinition'), evaluation: createReferenceSchema('Evaluation'), deliveryCounts: createReferenceSchema('DeliveryCounts')}),
  CanceledScheduleTombstone: canceledScheduleSchema,
  DeliverySummary: createObjectSchema(deliverySummaryProperties),
  Delivery: createDeliverySchema({...deliverySummaryProperties, action: createReferenceSchema('ActionBinding'), destination: destinationSchema, payload: payloadSchema, policies: createReferenceSchema('Policies'), occurrenceCoverage: createReferenceSchema('OccurrenceCoverage'), acceptanceReceipt: createNullableSchema(createReferenceSchema('AcceptanceReceipt')), retryCampaign: createNullableSchema(createObjectSchema({campaignId: createReferenceSchema('ID'), requestedAt: createReferenceSchema('Instant'), additionalAttempts: integerSchema, additionalDurationMs: durationSchema, allowPossibleDuplicate: booleanSchema, effectiveMaxAttempts: createNullableSchema(positiveIntegerSchema), effectiveRetryDeadlineAt: nullableInstantSchema})), terminalAt: nullableInstantSchema}),
  Attempt: attemptSchema,
  EngineStatus: engineStatusSchema,
  OwnershipLoss: {
    ...createObjectSchema({
      reason: {enum: ['leaseExpired', 'ownerChanged', 'unknown']},
      operation: createNullableSchema({enum: ['renewLease', 'refreshBindings', 'dispatchCursor', 'checkInvocation', 'evaluation', 'admission', 'settlement', 'reconciliation']}),
      checkedAt: nullableInstantSchema, observedOwnerId: nullableIdSchema,
      observedOwnerEpoch: createNullableSchema(createReferenceSchema('Decimal')), leaseExpiresAt: nullableInstantSchema,
    }),
    'x-maxJsonBytes': 2_048,
  },
  FailureRevision: createObjectSchema({deliveryId: createReferenceSchema('ID'), deliveryRevision: createReferenceSchema('Decimal')}),
  RebindPreview: createObjectSchema({
    kind: {const: 'rebind'}, asOf: createReferenceSchema('Instant'), scheduleId: createReferenceSchema('ID'),
    state: {enum: ['enabled', 'paused']}, effectiveAt: createReferenceSchema('Instant'), changed: booleanSchema,
    previousAction: createReferenceSchema('ActionBinding'), previousDestination: destinationSchema,
    action: createReferenceSchema('ActionBinding'), resolvedDefinition: createReferenceSchema('ScheduleDefinition'),
    previousDefinitionGeneration: createReferenceSchema('Decimal'), definitionGeneration: createReferenceSchema('Decimal'),
    completedThrough: nullableSelectionSchema, nextNominalAt: nullableInstantSchema, overdueSince: nullableInstantSchema,
    moreOverdue: booleanSchema, occurrences: {type: 'array', maxItems: 5, items: createReferenceSchema('NominalSelection')},
    exhausted: booleanSchema, affectedFailures: {...failureRevisionsSchema, maxItems: 100},
    expiredFailures: {...failureRevisionsSchema, maxItems: 100}, moreFailures: booleanSchema,
    conflicts: {type: 'array', items: {enum: ['partialEvaluation', 'unresolvedDelivery', 'activeAttempt', 'manualRetryLoss']}},
  }),
  DefinitionsDocument: createObjectSchema({format: {const: 'agent-schedules/definitions'}, operations: {type: 'array', maxItems: 100, items: definitionsEntrySchema}}),
  MutationTombstone: createObjectSchema({requestId: createReferenceSchema('ID'), instanceId: createReferenceSchema('ID'), operation: createStringSchema(128), recordedAt: createReferenceSchema('Instant'), resourceIds: {type: 'array', items: createReferenceSchema('ID')}}),
  MutationResult: {oneOf: ['createInstance', 'updateInstanceSettings', 'createAction', 'updateAction', 'createSchedule', 'updateSchedule', 'updateScheduleMetadata', 'pauseSchedule', 'resumeSchedule', 'cancelSchedule', 'retryDelivery', 'signalDeliveryReady', 'applyDefinitions', 'pruneHistory'].map((operation) => createReferenceSchema(`${operation}:result`))},
  Preview: createObjectSchema({asOf: createReferenceSchema('Instant'), resolvedDefinition: createReferenceSchema('ScheduleDefinition'), action: createReferenceSchema('ActionBinding'), occurrences: {type: 'array', maxItems: 100, items: createReferenceSchema('PreviewOccurrence')}, exhausted: booleanSchema, limits: createReferenceSchema('Settings')}),
  Error: createObjectSchema({code: {enum: errorCodes}, message: createStringSchema(limits.errorMessageBytes), retryable: booleanSchema, outcome: {enum: ['noEffect', 'unknown']}, details: {...jsonSchema, 'x-maxJsonBytes': limits.errorDetailsBytes}}),
  CommandEnvelope: {
    ...createObjectSchema({...envelopeProperties, format: {const: 'agent-schedules/command'}, acceptanceBoundary: {enum: acceptanceBoundaries}}),
    'x-maxJsonBytes': limits.commandEnvelopeBytes,
  },
  DeliveryEnvelope: {
    ...createObjectSchema({...envelopeProperties, format: {const: 'agent-schedules/delivery'}, acceptanceBoundary: {enum: receiverBoundaries}}),
    'x-maxJsonBytes': limits.deliveryEnvelopeBytes,
  },
  ActionResult: createActionResultSchema(false),
  ReceiverResult: createActionResultSchema(true),
  HttpAcknowledgment: {
    ...createObjectSchema({attemptId: createReferenceSchema('ID'), result: createReferenceSchema('ReceiverResult')}),
    'x-maxJsonBytes': limits.httpAcknowledgmentBytes,
  },
}).map(([name, schema]) => [name, createSchemaDocument(name, schema)]));

const operationInputSchemas = {
  getBuild: createObjectSchema({}),
  getSchema: createObjectSchema({operations: createSetSchema(createStringSchema(128), 64)}, []),
  generateId: createObjectSchema({}),
  createInstance: createObjectSchema({...requestProperties, instanceId: createReferenceSchema('ID'), manifestFilePath: absolutePathSchema, storage: createObjectSchema({driver: {const: 'sqlite'}, options: createObjectSchema({databaseFilePath: absolutePathSchema})}), settings: createReferenceSchema('PartialSettings')}, ['requestId', 'instanceId', 'manifestFilePath', 'storage']),
  getInstance: createObjectSchema({}),
  updateInstanceSettings: createObjectSchema({...requestProperties, expectedControlRevision: createReferenceSchema('Decimal'), settings: createReferenceSchema('PartialSettings')}),
  createAction: createObjectSchema({...requestProperties, actionId: createReferenceSchema('ID'), config: createReferenceSchema('ActionConfig')}),
  updateAction: createObjectSchema({...requestProperties, actionId: createReferenceSchema('ID'), expectedActionRevision: createReferenceSchema('Decimal'), config: createReferenceSchema('ActionConfig')}),
  getAction: createObjectSchema({actionId: createReferenceSchema('ID'), actionRevision: createReferenceSchema('Decimal')}, ['actionId']),
  listActions: createObjectSchema(listProperties, []),
  createSchedule: createObjectSchema({...requestProperties, scheduleId: createReferenceSchema('ID'), definition: createReferenceSchema('ScheduleDefinitionInput'), metadata: {...createReferenceSchema('ScheduleMetadataInput'), default: {}}, state: {enum: ['enabled', 'paused'], default: 'enabled'}}, ['requestId', 'definition']),
  updateSchedule: createObjectSchema({...scheduleControlProperties, definition: createReferenceSchema('ScheduleDefinitionInput')}),
  updateScheduleMetadata: createObjectSchema({...scheduleControlProperties, metadata: createReferenceSchema('ScheduleMetadataInput')}),
  pauseSchedule: createObjectSchema(scheduleControlProperties),
  resumeSchedule: createObjectSchema(scheduleControlProperties),
  cancelSchedule: {oneOf: [createObjectSchema(scheduleControlProperties), createObjectSchema({...requestProperties, scheduleId: createReferenceSchema('ID'), unconditional: {const: true}})]},
  getSchedule: createObjectSchema({scheduleId: createReferenceSchema('ID')}),
  listSchedules: createObjectSchema({...listProperties, states: createSetSchema({enum: scheduleStates}, 3), labelEquals: createStringSchema(256), tag: createStringSchema(64), actionId: createReferenceSchema('ID')}, []),
  previewSchedule: createObjectSchema({definition: createReferenceSchema('ScheduleDefinitionInput'), asOf: createReferenceSchema('Instant'), count: {...positiveIntegerSchema, maximum: 100, default: 5}}, ['definition']),
  inspectSchedule: createObjectSchema({scheduleId: createReferenceSchema('ID'), nominalAt: createReferenceSchema('Instant')}, ['scheduleId']),
  getDelivery: createObjectSchema({deliveryId: createReferenceSchema('ID')}),
  listDeliveries: createObjectSchema({...listProperties, scheduleId: createReferenceSchema('ID'), definitionGeneration: createReferenceSchema('Decimal'), states: createSetSchema({enum: deliveryStates}, 9), scheduledFrom: createReferenceSchema('Instant'), scheduledBefore: createReferenceSchema('Instant')}, []),
  signalDeliveryReady: createObjectSchema({...requestProperties, deliveryId: createReferenceSchema('ID'), attemptId: createReferenceSchema('ID')}),
  retryDelivery: createObjectSchema({...requestProperties, deliveryId: createReferenceSchema('ID'), expectedDeliveryRevision: createReferenceSchema('Decimal'), additionalAttempts: positiveIntegerSchema, additionalDurationMs: positiveDurationSchema, allowPossibleDuplicate: {type: 'boolean', default: false}}, ['requestId', 'deliveryId', 'expectedDeliveryRevision']),
  getAttempt: createObjectSchema({attemptId: createReferenceSchema('ID')}),
  listAttempts: createObjectSchema({...listProperties, deliveryId: createReferenceSchema('ID'), scheduleId: createReferenceSchema('ID')}, []),
  getMutationStatus: createObjectSchema({requestId: createReferenceSchema('ID')}),
  getEngineStatus: createObjectSchema({}),
  stepEngine: createObjectSchema({maxAttempts: {...positiveIntegerSchema, maximum: 256, default: 1}}, []),
  runEngine: createObjectSchema({}),
  validateDefinitions: createObjectSchema({document: createReferenceSchema('DefinitionsDocument')}),
  applyDefinitions: createObjectSchema({...requestProperties, document: createReferenceSchema('DefinitionsDocument')}),
  pruneHistory: createObjectSchema({...requestProperties, before: createReferenceSchema('Instant'), maxRecords: {...positiveIntegerSchema, maximum: 1_000, default: 100}}, ['requestId', 'before']),
};

const operationDataSchemas = {
  getBuild: createObjectSchema({sourceCommit: createNullableSchema(createStringSchema(128)), dirty: booleanSchema, contractDigest: createStringSchema(128), storageFormats: {type: 'array', items: createStringSchema(128)}, adapters: {type: 'array', items: createStringSchema(128)}, runtime: createObjectSchema({nodeVersion: createStringSchema(128), sqliteVersion: createNullableSchema(createStringSchema(128)), temporalAvailable: booleanSchema}), timeZoneDataVersion: createNullableSchema(createStringSchema(128))}),
  getSchema: createObjectSchema({dialect: {const: schemaDialect}, operations: createMapSchema(createObjectSchema({input: {type: 'object'}, result: {type: 'object'}})), resources: createMapSchema({type: 'object'}), storageDrivers: {type: 'array', items: createStringSchema(128)}, adapters: {type: 'array', items: createStringSchema(128)}}),
  generateId: createObjectSchema({id: createReferenceSchema('ID')}),
  createInstance: createReferenceSchema('Instance'),
  getInstance: createReferenceSchema('Instance'),
  updateInstanceSettings: createReferenceSchema('Instance'),
  createAction: createReferenceSchema('ActionSummary'),
  updateAction: createReferenceSchema('ActionSummary'),
  getAction: createReferenceSchema('Action'),
  listActions: createPageSchema(createReferenceSchema('ActionSummary')),
  createSchedule: createReferenceSchema('Schedule'),
  updateSchedule: createReferenceSchema('Schedule'),
  updateScheduleMetadata: createReferenceSchema('Schedule'),
  pauseSchedule: createReferenceSchema('Schedule'),
  resumeSchedule: createReferenceSchema('Schedule'),
  cancelSchedule: scheduleObservationSchema,
  getSchedule: scheduleObservationSchema,
  listSchedules: createPageSchema(scheduleSummaryObservationSchema),
  previewSchedule: createReferenceSchema('Preview'),
  inspectSchedule: createObjectSchema({schedule: scheduleObservationSchema, engine: createReferenceSchema('EngineStatus'), reason: {enum: inspectionReasons}, evaluation: createNullableSchema(createReferenceSchema('Evaluation')), deliveryCounts: createReferenceSchema('DeliveryCounts'), oldestUnresolvedDelivery: createNullableSchema(createReferenceSchema('DeliverySummary')), nextAttemptAt: nullableInstantSchema, lastAttempt: createNullableSchema(createReferenceSchema('Attempt')), queriedOccurrence: createNullableSchema(createObjectSchema({nominalAt: createReferenceSchema('Instant'), status: {enum: ['notSelected', 'notEvaluated', 'recorded', 'historyRetired']}, occurrenceIds: {type: 'array', maxItems: 100, items: createReferenceSchema('ID')}, deliveryIds: {type: 'array', maxItems: 100, items: createReferenceSchema('ID')}, reason: {enum: inspectionReasons}, more: booleanSchema, listQuery: createNullableSchema(createObjectSchema({operation: {const: 'listDeliveries'}, input: operationInputSchemas.listDeliveries}))}))}),
  getDelivery: createReferenceSchema('Delivery'),
  listDeliveries: createPageSchema(createReferenceSchema('DeliverySummary')),
  signalDeliveryReady: createObjectSchema({deliveryId: createReferenceSchema('ID'), attemptId: createReferenceSchema('ID'), deliveryRevision: createReferenceSchema('Decimal'), nextAttemptAt: createReferenceSchema('Instant')}),
  retryDelivery: createReferenceSchema('Delivery'),
  getAttempt: createReferenceSchema('Attempt'),
  listAttempts: createPageSchema(createReferenceSchema('Attempt')),
  getMutationStatus: createObjectSchema({status: {enum: ['absent', 'retained', 'retired']}, result: createNullableSchema(createReferenceSchema('MutationResult')), tombstone: createNullableSchema(createReferenceSchema('MutationTombstone')), retainUntil: nullableInstantSchema}),
  getEngineStatus: createReferenceSchema('EngineStatus'),
  stepEngine: createObjectSchema({attemptsStarted: integerSchema, attemptsSettled: integerSchema, uncertainAttemptIds: {type: 'array', items: createReferenceSchema('ID')}, remainingDue: booleanSchema, nextEvaluationAt: nullableInstantSchema, stoppedReason: createStringSchema(128), engine: createReferenceSchema('EngineStatus')}),
  runEngine: createObjectSchema({engine: createReferenceSchema('EngineStatus'), uncertainAttemptIds: {type: 'array', items: createReferenceSchema('ID')}}),
  validateDefinitions: createObjectSchema({
    valid: booleanSchema,
    operations: {type: 'array', maxItems: 100, items: createObjectSchema({kind: {enum: ['create', 'update', 'rebind']}, scheduleId: createReferenceSchema('ID')})},
    previews: {type: 'array', maxItems: 100, items: {oneOf: [createReferenceSchema('Preview'), createReferenceSchema('RebindPreview')]}},
  }),
  applyDefinitions: createObjectSchema({
    schedules: {type: 'array', maxItems: 100, items: createReferenceSchema('Schedule')},
    rebindings: {type: 'array', maxItems: 100, items: createObjectSchema({
      scheduleId: createReferenceSchema('ID'), changed: booleanSchema, relinquishedManualRetry: failureRevisionsSchema,
    })},
  }, ['schedules']),
  pruneHistory: createObjectSchema({removedAttempts: integerSchema, removedDeliveries: integerSchema, retiredSchedules: integerSchema, retiredReceipts: integerSchema, hasMore: booleanSchema}),
};

export const operationSchemas = Object.fromEntries(Object.entries(operationInputSchemas).map(([operation, input]) => [operation, {
  input: createSchemaDocument(`${operation}:input`, {...input, 'x-maxJsonBytes': limits.inputBytes}),
  result: createSchemaDocument(`${operation}:result`, createResultSchema(operation, operationDataSchemas[operation])),
}]));

export function getSchemaRegistry() {
  return new Map([
    ...Object.values(resourceSchemas).map((schema) => [schema.$id, schema]),
    ...Object.values(operationSchemas).flatMap((schemas) => [[schemas.input.$id, schemas.input], [schemas.result.$id, schemas.result]]),
  ]);
}

function createDeliverySchema(properties) {
  // Retained manual retry receipts can predate the first readiness grant.
  return createObjectSchema({...properties, readyAttemptId: nullableIdSchema, replaySafetyDeadlineAt: nullableInstantSchema}, Object.keys(properties));
}

function createActionResultSchema(requireAcceptanceReceipt) {
  return {
    ...createObjectSchema({
      format: {const: 'agent-schedules/action-result'},
      deliveryId: createReferenceSchema('ID'),
      outcome: {enum: actionOutcomes},
      effect: {enum: ['none', 'possible', 'accepted']},
      code: createStringSchema(1_024),
      message: createStringSchema(limits.diagnosticBytes),
      receipt: createReferenceSchema(requireAcceptanceReceipt ? 'ReceiverReceipt' : 'AcceptanceReceipt'),
    }, ['format', 'deliveryId', 'outcome', 'effect']),
    oneOf: [
      {properties: {outcome: {const: 'accepted'}, effect: {const: 'accepted'}}, required: requireAcceptanceReceipt ? ['receipt'] : []},
      {properties: {outcome: {const: 'busy'}, effect: {const: 'none'}, receipt: false}},
      {properties: {outcome: {const: 'uncertain'}, effect: {const: 'possible'}}},
      {properties: {outcome: {enum: ['temporaryFailure', 'blocked', 'permanentRejection']}, effect: {enum: ['none', 'possible']}}},
    ],
    'x-maxJsonBytes': limits.actionResultBytes,
  };
}

function createObjectSchema(properties, required = Object.keys(properties)) {
  return {type: 'object', properties, required, additionalProperties: false};
}

function createStringSchema(maximumBytes) {
  return {type: 'string', maxLength: maximumBytes, 'x-maxUtf8Bytes': maximumBytes};
}

function createSetSchema(items, maximumItems, minimumItems = 0) {
  return {type: 'array', items, minItems: minimumItems, maxItems: maximumItems, 'x-set': true};
}

function createNullableSchema(schema) {
  return {anyOf: [schema, nullSchema]};
}

function createMapSchema(additionalProperties, propertyNames, maxProperties) {
  return {type: 'object', additionalProperties, ...(propertyNames ? {propertyNames} : {}), ...(maxProperties ? {maxProperties} : {})};
}

function createReferenceSchema(name) {
  return {$ref: `urn:agent-schedules:schema:${name}`};
}

function createSchemaDocument(name, schema) {
  return {$schema: schemaDialect, $id: `urn:agent-schedules:schema:${name}`, ...schema};
}

function createPageSchema(items) {
  return createObjectSchema({items: {type: 'array', maxItems: 200, items}, nextCursor: createNullableSchema(createStringSchema(8_192)), upperPosition: createReferenceSchema('Decimal'), evaluatedAt: createReferenceSchema('Instant')});
}

function createResultSchema(operation, data) {
  return {...createObjectSchema({format: {const: 'agent-schedules/result'}, operation: {const: operation}, instanceId: nullableIdSchema, requestId: nullableIdSchema, ok: booleanSchema, data: createNullableSchema(data), error: createNullableSchema(createReferenceSchema('Error')), replayed: booleanSchema, recordedAt: nullableInstantSchema, observedAt: createReferenceSchema('Instant')}), oneOf: [{properties: {ok: {const: true}, data, error: nullSchema}}, {properties: {ok: {const: false}, data: nullSchema, error: createReferenceSchema('Error')}}], 'x-maxJsonBytes': limits.resultBytes};
}
