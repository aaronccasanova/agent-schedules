# Agent Schedules interface contract

This document defines the required core library, CLI, and delivery action interface for the [behavioral specification](specification.md). The [acceptance contract](acceptance.md) supplies verification cases. The implementation must publish machine-readable schemas for these shapes. Tables use `?` for optional fields and `T | null` for explicitly nullable values. Request objects are closed unless a field is expressly opaque JSON.

Consumers pin Git commits or self-contained snapshots. There is no SemVer policy, compatibility window, or promise that the next commit preserves this interface or stored format. Builds identify their source commit and dirty state. Storage and wire-format identifiers detect incompatible data, not a release-support promise. Incompatible storage must be refused without modification. Adoption procedures belong to the behavioral contract.

## 1. Common conventions

- JSON is UTF-8. Duplicate object keys, non-finite numbers, unsupported enum values, unknown request fields, and invalid Unicode are rejected. Opaque payloads may be any JSON value, including null.
- IDs are 1-128 ASCII characters matching `[A-Za-z0-9][A-Za-z0-9._:-]*`. IDs are case-sensitive. Caller-supplied and generated IDs share this syntax. Generated IDs use UUIDs. IDs have no implicit owner or authorization meaning.
- Revisions, generations, positions, cumulative attempt numbers, and represented occurrence counts are canonical nonnegative decimal strings matching `0|[1-9][0-9]*`. Compare them numerically, never lexicographically. Implementations must not round them through floating-point numbers.
- Instants are RFC 3339 strings with a mandatory offset, four-digit years, and at most three fractional digits. Reject leap-second notation. Return UTC with exactly millisecond precision and `Z`. Durations are nonnegative safe-integer milliseconds, with positive values required where stated. Null means unbounded only where explicitly allowed.
- Normalize object-key order for intent fingerprints. Preserve array order except documented sets, which are sorted and deduplicated. Distinguish null from omission when omission has another meaning. Resolve relative times, generated IDs, current action revisions, and instance-dependent defaults only inside the first successful mutation, after saved-receipt lookup. Persist the resolved result. Replaying the original unresolved input does not recalculate it.
- Core context is `{instanceManifestFilePath, deadlineMs?}` or a verified open-store handle. Manifest paths are absolute. The default bounded-call budget is 30,000 ms. Valid caller budgets are 100-600,000 ms. `stepEngine` defaults to 60,000 ms. A foreground run has no overall call timeout.
- Core calls do not read ambient environment variables, infer a current session, or search parent directories. CLI context selection is `--instance`, then `AGENT_SCHEDULES_INSTANCE`. No selected instance produces `INSTANCE_REQUIRED`. Context-free operations and explicit instance creation need no selected instance.

### Result envelope

Every bounded operation returns exactly these top-level fields:

```json
{
  "format": "agent-schedules/result",
  "operation": "getSchedule",
  "instanceId": "local",
  "requestId": null,
  "ok": true,
  "data": {},
  "error": null,
  "replayed": false,
  "recordedAt": null,
  "observedAt": "2026-12-15T12:00:00.000Z"
}
```

`instanceId` is null when unresolved or context-free. `requestId` is null for reads. On success, `data` is the operation result and `error` is null. On failure, `data` is null and `error` is `{code,message,retryable,outcome,details}`. `outcome` is `noEffect` or `unknown`. It concerns this invocation, not another concurrently executing request. No bulk mutation has partial success in this interface.

`recordedAt` is the receipt commit's recorded effective time for a durably recorded mutation result, otherwise null. `observedAt` belongs to the original result. Replay preserves the original envelope except `replayed:true`. It can describe superseded state. Use a get operation to inspect current state. An uncertain commit supplies a `details.statusQuery` using the original request ID when available.

Error messages are bounded diagnostics, not instructions. They must not contain payload content, credential values, or uncontrolled action output. `retryable` recommends retrying the same request identity. It never authorizes changing its intent.

When the bounded dispatcher or foreground engine closes its owned store, cleanup cannot replace an already constructed failed result or an engine completion failure. If the operation succeeded but closing its owned store fails, return a bounded `INTERNAL_ERROR` with `details.phase: "cleanup"` and `cleanupOperation: "closeStore"`. Engine and management operations report `unknown`, while a completed read-only operation reports `noEffect`. Engine cleanup failures include `statusOperation: "getEngineStatus"`, the final safe `engine` observation, and `uncertainAttemptIds`. If the IDs would exceed the error-details limit, omit that list, set `uncertainAttemptIdsTruncated: true` and `uncertainAttemptCount`, and include `attemptsQuery: {operation: "listAttempts", input: {}}`. Inspect that query in the original instance context identified by the result's `instanceId`. Management cleanup failures include the existing `statusQuery` for their request ID, and the original committed receipt remains authoritative. Cleanup errors don't expose a complete successful result or raw storage diagnostics. Supplied store handles remain caller-owned.

Unclassified errors and structured errors without an explicit outcome default to `unknown`. Error codes outside the published vocabulary are normalized to `INTERNAL_ERROR` with a generic diagnostic. Proven pre-dispatch input, input-file, and validation failures explicitly report `noEffect`.

Every successful bounded result must fit the response limit. A mutation validates its complete candidate result before committing resource changes. If it cannot fit, record a bounded `LIMIT_EXCEEDED` rejection instead of committing a result the caller cannot retrieve. This applies to atomic definition batches as well as single-resource operations.

### SDK entry points

`execute(operation, input, context, options={})` and named wrappers with the same operation names return promises of the same envelopes. A named wrapper takes `(input, context)`. Core validation and behavior must not differ from the CLI. `getSchema` and `getBuild` also return envelopes.

`startEngine(context, input={}, options={})` returns a promise of `{started,stop,completion}`. `started` is a `getEngineStatus` envelope captured at lease acquisition and returned only after commit. Its owner, timestamps, and counts describe that acquisition even if another owner has taken over by the time it arrives. Failure to start rejects with a documented structured error that the CLI wraps in a failed `runEngine` envelope. `stop()` requests graceful stop and returns `completion`. `completion` resolves to a `runEngine` result containing final engine status and recoverably uncertain attempt IDs. Calling `stop()` again is harmless. The caller owns a supplied open-store handle. The engine closes only handles it opened.

`stepEngine(input, context, options={})` and the dispatcher form `execute("stepEngine", input, context, options)` accept the same host options as `startEngine`. Supply `handlers` and `credentialProviders` as maps from IDs to functions. Each run or step snapshots the maps before asynchronous startup. Keep them and `onSkippedBindingsChange` outside operation JSON, stored definitions and receipts. Command and HTTP dispatch remain built in.

The startup observation and `getEngineStatus` include `skippedBindings` (up to 16 distinct pins) and `skippedBindingCount` (full count). Each entry contains `{ownerId,ownerEpoch,actionId,actionRevision,reason}`, with reason `missingHandler` or `missingCredentialProvider`. Check enabled schedules' actual revisions, even old ones. Omit exhausted schedules without unresolved work. A required binding missing on this owner skips admission without charging an attempt. A capable successor reevaluates it. The recorded report describes the reporting epoch and can outlast its lease.

Changes to the set, including clearing it, notify `onSkippedBindingsChange({ownerId,ownerEpoch,skippedBindings,skippedBindingCount})` without awaiting the observer. A supervisor can call `stop()`. CLI engines write these changes as NDJSON to stderr. An embedded supervisor should read the initial report from `started.data`. Read the final report for a step from `data.engine`.

An acquisition failure includes `details.startupPhase: "acquisition"`, `acquisitionOutcome`, `expectedOwnerId`, `expectedOwnerEpoch: null`, and `statusOperation: "getEngineStatus"`. A proven refusal or classified rollback reports `notCommitted` and `noEffect`. An ambiguous commit reports `unknown` for both outcomes. Startup reads, including the calendar refresh limit and foreground observation, run inside acquisition.

After confirmed acquisition, even a failure on the first loop read carries `acquisitionOutcome: "committed"`, the acquired owner ID and epoch, and invocation outcome `unknown`. Loop and completion failures omit `startupPhase`. A successful conditional release cannot undo the epoch change.

After startup, a rejected ownership check fails `runEngine` or `stepEngine` with `ENGINE_BUSY` and outcome `unknown`. The original expected owner and epoch stay in `details`. The `details.ownershipLoss` observation follows the `OwnershipLoss` resource schema and contains `{operation,reason,checkedAt,observedOwnerId,observedOwnerEpoch,leaseExpiresAt}` and fits 2,048 JSON bytes. The operation identifies the rejected transaction (`renewLease`, `refreshBindings`, `dispatchCursor`, `checkInvocation`, `evaluation`, `admission`, `settlement`, or `reconciliation`). The check compares the stored expiry with the operation's UTC input `checkedAt`. Missing fields use null.

- `leaseExpired` requires the expected owner ID and epoch and an expiry at or before `checkedAt`.
- `ownerChanged` requires a greater epoch. A successor may already have released its lease or reused the same owner ID.
- `unknown` covers insufficient evidence. Missing, invalid, or oversized observations yield null fields and this reason.

This observation describes a past check. It cannot authorize a restart, diagnose why a renewal was missed, or establish an external effect. Query current status before recovery. When the failure interrupts attempts, the error includes their uncertain IDs or the same bounded recovery cue as a cleanup failure. An adapter's own error code cannot establish loss of engine ownership.

A failed acquisition returns no engine handle and does not start the dispatch loop. A rolled-back acquisition leaves the previous lease unchanged. After an ambiguous commit or a crash before output, inspect status before restarting. A still-active lease may cause an immediate retry to return `ENGINE_BUSY`. Startup errors preserve structured cause diagnostics and use a bounded generic message for unclassified failures.

The bounded dispatcher rejects `runEngine` with `INVALID_INPUT` and a cue to use `startEngine`. The CLI exposes foreground `engine run` and handles SIGINT/SIGTERM through `stop()`.

## 2. Definitions and policies

### Schedule definition

`ScheduleDefinitionInput` is:

```text
{
  time: TimeRuleInput,
  action: {actionId, actionRevision?: Decimal},
  destination: JSON,
  payload: JSON,
  startAt?: Instant | null,
  endAt?: Instant | null,
  policies?: PartialPolicies
}
```

Omitted `actionRevision` selects the current revision atomically at initial create/update. Stored definitions always contain the exact revision. It never follows later action edits. Destination, payload, action revision, acceptance boundary, and effective policies become part of the definition generation. New materialization can coalesce only work with that same binding.

`startAt` is inclusive and `endAt` is exclusive. Both default to null. When both exist, require `startAt < endAt`. Recurring evaluation additionally selects times strictly after the generation's effective creation/update cutoff. An already-past explicit one-time instant is allowed and is evaluated promptly under maximum-lateness policy. Boundaries may leave a schedule with no selected occurrences. Inspection reports exhausted evaluation rather than inventing a future time.

`ScheduleMetadata` is `{label?:string, description?:string, tags?:string[]}`. Omitted fields default to empty string, empty string, and empty array. Tags are a set. Metadata has no routing, authorization, uniqueness, or recurrence meaning.

### Time rules

| Input | Meaning and canonical stored form |
| --- | --- |
| `{kind:"at", at:Instant}` | One explicit instant. Stored as given after UTC normalization. |
| `{kind:"after", delayMs:Duration}` | One-time delay of at least 1 ms. Resolve once relative to the creation/update cutoff and store `{kind:"at",at}`. |
| `{kind:"interval", everyMs:Duration, anchorAt?:Instant\|null}` | At least the instance minimum interval. Anchor is the cadence origin. Select `anchorAt + n * everyMs` for integer `n >= 1`, subject to cutoff and boundaries. Creation with omitted/null anchor resolves it to the creation cutoff, so first due time is one interval later. |
| `{kind:"calendar", timeZone:string, hour:integer, minute:integer, second?:integer, months?:integer[], daysOfMonth?:integer[], weekdays?:integer[], gap?:"shiftForward"\|"skip", fold?:"earlier"\|"later"\|"both"\|"skip"}` | One local clock time on matching ISO calendar dates. `hour` is 0-23, minute/second 0-59. Second defaults to 0. Months are 1-12, days 1-31, and weekdays ISO 1-7. Omitted selectors mean all values. Present arrays are nonempty sets. All selectors constrain the date. Gap/fold defaults are `shiftForward`/`earlier`. |

Calendar zones are recognized IANA identifiers or `UTC`. No implicit host zone, locale parser, cron parser, or natural-language parser is part of the interface. Invalid calendar dates produce no selection. The behavioral contract defines collision identity, gap/fold resolution, and time-zone-data changes. `previewSchedule` exposes both the source local selection and its resolved instant.

An update replaces the entire definition. For an interval replacing another interval with the same `everyMs`, omitted `anchorAt` preserves the prior resolved anchor. Explicit null requests a new anchor at the update cutoff. For changed interval duration or a different prior rule, omission also resolves a new anchor at that cutoff. Stored anchors are always explicit instants. This documented timing shorthand resolves after receipt lookup and revision validation. To preserve policies, resubmit the desired effective policies. Their omission selects defaults rather than retaining fields from the previous definition.

### Effective policies

All stored and previewed definitions contain every field below. Input may omit individual fields and nested retry fields to select these defaults.

```json
{
  "catchUp": "latest",
  "misfireToleranceMs": 30000,
  "maximumLatenessMs": null,
  "overlap": "bufferLatest",
  "maxConcurrentDeliveries": 1,
  "retry": {
    "attemptTimeoutMs": 30000,
    "initialBackoffMs": 1000,
    "maxBackoffMs": 300000,
    "maxAttempts": null,
    "retryDurationMs": null,
    "uncertainRetry": "ifSafe"
  }
}
```

`catchUp` is `latest`, `all`, or `skip`. `overlap` is `bufferLatest`, `bufferAll`, `allow`, or `skip`. `maxConcurrentDeliveries` must be 1 unless overlap is `allow`, and cannot exceed the instance active-attempt limit. `all` requires `bufferAll` or `allow`. One-time schedules accept the same normalized policy object, but catch-up does not discard their only occurrence. `misfireToleranceMs` applies only to recurring skip mode.

Maximum lateness and retry duration are null or positive durations. Both are locally observed settlement deadlines, checked during reconciliation and before acceptance as well as before invocation. A late receipt remains effect evidence but cannot turn an expired, canceled, or budget-failed delivery into timely acceptance. Retry duration begins at `firstAttemptAt`, includes pause, downtime, blocked time, and invocation time, and is never restarted by manual retry. `maxAttempts` is null or an integer at least 1 and counts admitted attempts. It gates another admission without rejecting success from the final permitted attempt. Backoff bounds are positive and `initialBackoffMs <= maxBackoffMs`. The behavioral specification defines jitter and deadline precedence.

`uncertainRetry` is `ifSafe`, `always`, or `hold`. `ifSafe` permits automatic repetition only under the action's applicable replay-safety declaration. `always` explicitly accepts possible duplicate effects. `hold` retains uncertainty for deliberate retry. A later no-effect attempt does not erase uncertainty from an earlier one.

## 3. Public resource observations

Resource shapes below are complete named observations. Null fields remain present. Definition, destination, and payload are omitted from list summaries, never silently truncated. Get operations return their full bounded values.

| Shape | Fields |
| --- | --- |
| `Instance` | `{instanceId,storageFormat,storageDriver,createdAt,controlRevision,settings,historyId}` |
| `ActionSummary` | `{actionId,actionRevision,position,createdAt,updatedAt,acceptanceBoundary,replaySafety}` |
| `Action` | `ActionSummary` plus `{config,credentialsRedacted:true}`. Every inline environment value is replaced by `"[REDACTED]"` in observations. |
| `ScheduleSummary` | `{scheduleId,position,controlRevision,definitionGeneration,state,exhausted,metadata,createdAt,updatedAt,effectiveAt,action,nextNominalAt,pendingDeliveryCount,retired:false}` |
| `Schedule` | `ScheduleSummary` plus `{definition,evaluation,deliveryCounts}` |
| `CanceledScheduleTombstone` | `{scheduleId,position,controlRevision,definitionGeneration,state:"canceled",canceledAt,retired:true}` |
| `DeliverySummary` | `{deliveryId,position,queuePosition,scheduleId,definitionGeneration,deliveryRevision,state,scheduledAt,firstScheduledAt,lastScheduledAt,representedCount,createdAt,frozenAt,firstAttemptAt,attemptCount,nextAttemptAt,expiresAt,retryDeadlineAt,acceptanceBoundary,acceptedAt,uncertainEffect,blockReason,lastAttemptId}` |
| `Delivery` | `DeliverySummary` plus `{action,destination,payload,policies,occurrenceCoverage,acceptanceReceipt,retryCampaign,terminalAt,readyAttemptId?,replaySafetyDeadlineAt?}` |
| `Attempt` | `{attemptId,position,deliveryId,attemptNumber,ownerEpoch,admittedAt,startedAt,deadlineAt,settledAt,outcome,effect,code,diagnostic,diagnosticTruncated,receipt,staleResult}` |

States are exactly `enabled|paused|canceled` for schedules and `waiting|inFlight|retrying|blocked|held|accepted|expired|failed|canceled` for deliveries. Evaluation exhaustion is independent of schedule state and pending delivery. No `superseded` state or replacement-on-newer policy ships in this contract.

`evaluation` is `{cutoffAt,completedThrough,rangeInProgress,nextNominalAt,backlogSince,blockReason}`. `completedThrough` is the last completed `NominalSelection` or null. `rangeInProgress` is null or `{cutoffAt,lastVisited,firstRepresented,lastRepresented,representedCount,skippedCount,expiredCount}`, with nullable selection fields and decimal counts. These observations expose durable logical progress without permitting callers to edit it. `deliveryCounts` reports an integer count for every delivery state. `occurrenceCoverage` is `{firstOccurrenceId,lastOccurrenceId,representedCount,coalescedCount}` with decimal counts. It describes represented selections, not an assertion that every instant between the endpoints matched.

`NominalSelection` is `{occurrenceId,scheduledAt,source}`. `source` is `{kind:"at"}`, `{kind:"interval",ordinal:Decimal}`, or `{kind:"calendar",localDate,localTime,branch}`. Dates use `YYYY-MM-DD`, local times `HH:mm:ss.SSS`, and calendar branch is `unique|shifted|earlier|later`. Equal resolved instants are ordered by source local date, local time, then branch rank unique, shifted, earlier, later. Interval ordinals compare numerically. Within one definition generation, rule kind cannot vary. The occurrence ID is `o-` plus lowercase SHA-256 of compact UTF-8 JSON for `[instanceId,scheduleId,definitionGeneration,source]`, with source keys in the order shown here. This is identity construction, not encryption.

Current `getDelivery` observations include `readyAttemptId` (the granted attempt or null) and `replaySafetyDeadlineAt` (the finite horizon anchored to `firstAttemptAt`, otherwise null). A retained mutation result from before adoption preserves its original fields. `queuePosition` controls dispatch order. Creation `position` controls list order.

`EngineStatus` is `{status,ownerId,ownerEpoch,leaseExpiresAt,lastHeartbeatAt,lastReconciliationAt,lastReconciliationOwnerEpoch,activeAttemptCount,unresolvedDeliveryCount,unevaluatedScheduleCount,oldestUnevaluatedAt,nextEvaluationAt,observedAt,skippedBindings,skippedBindingCount}`. Status is `running|stopped|leaseExpired`. Unknown or absent owner/times are null. Counts are bounded integers. The initial owner epoch is `"0"`. Each acquired ownership epoch is greater than its predecessor. A running observation records a valid lease at the observation time.

`lastReconciliationOwnerEpoch` is the decimal epoch that committed `lastReconciliationAt`, or null if no checkpoint exists or its writer is unknown. Schedule evaluation and calendar refresh write both fields together. Acquisition, renewal, idle scans, and release preserve the checkpoint. Equal timestamps can belong to different owners. A matching epoch confirms only a committed checkpoint. An idle engine can retain a previous owner's checkpoint indefinitely.

`getBuild.runtime` is `{nodeVersion,sqliteVersion,temporalAvailable}`, `adapters` lists `command`, `http` and `handler` independently of the active host's registrations, and unsupported time-zone-data provenance is null.

`retryCampaign` is `{campaignId,requestedAt,additionalAttempts,additionalDurationMs,allowPossibleDuplicate,effectiveMaxAttempts,effectiveRetryDeadlineAt}` or null before deliberate retry. Added attempt and duration grants accumulate against the original budget. `allowPossibleDuplicate` applies only to that campaign. Frozen envelope fields and delivery identity do not change. Delivery observations also expose `queuePosition`, a decimal ordering position separate from immutable creation `position`. Manual retry appends a new queue position behind currently queued work.

An attempt's `outcome` is null until settled, then `accepted|temporaryFailure|busy|blocked|permanentRejection|uncertain|canceledBeforeInvocation`. `effect` is `none|possible|accepted`. `startedAt` is null when invocation is known not to have begun. `uncertainEffect` on a delivery remains true when any unresolved historical evidence permits an effect, including after expiration or cancellation. Terminal disposition does not rewrite that evidence.

`getSchedule` may return the minimal canceled tombstone after explicit eligible cleanup. Other get operations return `HISTORY_RETIRED` for a known resource whose detail has been compacted, and `NOT_FOUND` when no retained identity is known. Neither answer authorizes reusing a canceled schedule ID or mutation request ID.

### Inspection

`inspectSchedule` returns `{schedule,engine,reason,evaluation,deliveryCounts,oldestUnresolvedDelivery,nextAttemptAt,lastAttempt,queriedOccurrence}`. The optional input `nominalAt` asks about a resolved expected instant. `queriedOccurrence` is null when not requested, otherwise `{nominalAt,status,occurrenceIds,deliveryIds,reason,more,listQuery}`. Status is `notSelected|notEvaluated|recorded|historyRetired`. Multiple source selections may resolve to the queried instant. Lists here contain at most 100 IDs and expose `more:true` when bounded, with `listQuery` containing an explicit list-deliveries operation/input cue. Otherwise `more:false` and `listQuery:null`.

`reason` is a closed code: `ready|paused|canceled|exhausted|waitingForTime|engineUnavailable|instanceCapacity|scheduleCapacity|overlap|retryBackoff|configurationBlocked|uncertainHeld|expired|acceptedAtBoundary`. The observation describes current state, not a promise of future execution. An accepted publication must not be described as agent completion.

## 4. Operations and CLI mapping

Every management mutation below requires `requestId`. Engine evaluation, claims, settlement, and `stepEngine` use their own durable work identities and do not require caller request IDs. `expectedControlRevision`, `expectedActionRevision`, and `expectedDeliveryRevision` are decimal strings. Preconditions and mutation commit atomically. A no-op preserves the resource revision but still records its request result. State-changing schedule controls increment `controlRevision`. Replacement or a changed binding additionally increments `definitionGeneration`. Engine progress does not change schedule control revision.

Instance and schedule control revisions, action revisions, schedule definition generations, and delivery revisions start at `"1"`. A changed resource increments its relevant revision by one. Delivery revision increments when an atomic transition changes its disposition, buffer coverage, frozen state, claim, attempt evidence, retry campaign, readiness grant, or next retry. An unchanged observation does not increment it. Positions start at `"1"` within each entity's ordered collection and never move or repeat. Attempt counts start at `"0"` and increment at admission.

| API operation | CLI command | Input and result |
| --- | --- | --- |
| `getBuild` | `build` | `{}` -> `{sourceCommit,dirty,contractDigest,storageFormats,adapters,runtime,timeZoneDataVersion}`. |
| `getSchema` | `schema` | `{operations?:string[]}` -> `{dialect,operations,resources,storageDrivers,adapters}` containing complete JSON Schema documents. Dialect is JSON Schema 2020-12. |
| `generateId` | `id` | `{}` -> `{id}`. No persistent reservation. |
| `createInstance` | `instance create` | `{requestId,instanceId,manifestFilePath,storage:{driver:"sqlite",options:{databaseFilePath}},settings?:PartialSettings}` -> `Instance`. Creates new paths or resumes only its exact interrupted initialization. |
| `getInstance` | `instance get` | `{}` -> `Instance`. |
| `updateInstanceSettings` | `instance configure` | `{requestId,expectedControlRevision,settings:PartialSettings}` -> `Instance`. A patch changes only supplied settings. Cannot evict existing work to meet reduced limits. |
| `createAction` | `action create` | `{requestId,actionId,config:ActionConfig}` -> `ActionSummary`. Existing action ID is a conflict except receipt replay. |
| `updateAction` | `action update` | `{requestId,actionId,expectedActionRevision,config:ActionConfig}` -> `ActionSummary`. Creates an immutable revision, leaving pinned schedules and deliveries unchanged. |
| `getAction` | `action get` | `{actionId,actionRevision?:Decimal}` -> `Action`. Omission reads the current revision. |
| `listActions` | `action list` | Pagination input -> `Page<ActionSummary>` for current revisions. |
| `createSchedule` | `schedule create` | `{requestId,scheduleId?:ID,definition:ScheduleDefinitionInput,metadata?:ScheduleMetadata,state?:"enabled"\|"paused"}` -> `Schedule`. State defaults to enabled. Generated ID is retained in the receipt. |
| `updateSchedule` | `schedule update` | `{requestId,scheduleId,expectedControlRevision,definition:ScheduleDefinitionInput}` -> `Schedule`. Replaces the full definition, preserves metadata and enabled/paused state, and cancels old unresolved deliveries. A canceled schedule cannot be updated. |
| `updateScheduleMetadata` | `schedule metadata` | `{requestId,scheduleId,expectedControlRevision,metadata:ScheduleMetadata}` -> `Schedule`. Replaces only metadata. Generation and retained delivery work are unchanged. |
| `pauseSchedule` | `schedule pause` | `{requestId,scheduleId,expectedControlRevision}` -> `Schedule`. Retains generation, cursor, and deliveries. |
| `resumeSchedule` | `schedule resume` | `{requestId,scheduleId,expectedControlRevision}` -> `Schedule`. Resumes evaluation and attempts under elapsed-time policies. |
| `cancelSchedule` | `schedule cancel` | `{requestId,scheduleId,expectedControlRevision}` or `{requestId,scheduleId,unconditional:true}` -> `Schedule` or canceled tombstone. The two precondition forms are mutually exclusive. |
| `getSchedule` | `schedule get` | `{scheduleId}` -> `Schedule` or canceled tombstone. |
| `listSchedules` | `schedule list` | Pagination plus optional `{states,labelEquals,tag,actionId}` -> `Page<ScheduleSummary\|CanceledScheduleTombstone>`. Filters are exact. Tags/labels are not unique aliases. |
| `previewSchedule` | `schedule preview` | `{definition:ScheduleDefinitionInput,asOf?:Instant,count?:integer}` -> `{asOf,resolvedDefinition,action,occurrences,exhausted,limits}`. Defaults: now and five occurrences. `occurrences` includes source local selection, nominal ID components, resolved instant, and local offset. No schedule is created or reserved. |
| `inspectSchedule` | `schedule inspect` | `{scheduleId,nominalAt?:Instant}` -> inspection observation. |
| `getDelivery` | `delivery get` | `{deliveryId}` -> `Delivery`. |
| `listDeliveries` | `delivery list` | Pagination plus optional `{scheduleId,definitionGeneration,states,scheduledFrom,scheduledBefore}` -> `Page<DeliverySummary>`. Time bounds are inclusive/exclusive. Generation requires schedule ID. |
| `signalDeliveryReady` | `delivery ready` | `{requestId,deliveryId,attemptId}` -> `{deliveryId,attemptId,deliveryRevision,nextAttemptAt}`. One early opportunity for this busy attempt. |
| `retryDelivery` | `delivery retry` | `{requestId,deliveryId,expectedDeliveryRevision,additionalAttempts?:integer,additionalDurationMs?:Duration,allowPossibleDuplicate?:boolean}` -> `Delivery`. See the retry rules below. |
| `getAttempt` | `attempt get` | `{attemptId}` -> `Attempt`. |
| `listAttempts` | `attempt list` | Pagination plus optional `{deliveryId,scheduleId}` -> `Page<Attempt>`. At most one selector. |
| `getMutationStatus` | `mutation status` | `{requestId}` -> `{status:"absent"\|"retained"\|"retired",result,tombstone,retainUntil}`. Exactly one of result/tombstone is present for a known request, otherwise both null. `retainUntil` is the full receipt's guaranteed minimum retention deadline, or null when absent/retired. |
| `getEngineStatus` | `engine status` | `{}` -> engine observation. |
| `stepEngine` | `engine step` | `{maxAttempts?:integer}` -> `{attemptsStarted,attemptsSettled,uncertainAttemptIds,remainingDue,nextEvaluationAt,stoppedReason,engine}`. Default one attempt, maximum current instance concurrency. Does not wait for future due times. |
| `validateDefinitions` | `definitions validate` | `{document:DefinitionsDocument}` -> `{valid:boolean,operations,previews}`. A rebind preview with conflicts sets `valid:false`. Invalid input produces a failed envelope. No commit or reservation. |
| `applyDefinitions` | `definitions apply` | `{requestId,document:DefinitionsDocument}` -> `{schedules,rebindings?}`. One bounded atomic mutation. See below. |
| `pruneHistory` | `history prune` | `{requestId,before:Instant,maxRecords?:integer}` -> `{removedAttempts,removedDeliveries,retiredSchedules,retiredReceipts,hasMore}`. One bounded batch, default 100 and maximum 1,000 records. Does not shorten promised retention. |

`signalDeliveryReady` atomically records one grant with the request receipt while the latest settled attempt is `busy` with effect `none` and the delivery is `retrying` before fallback. Check current generation, frozen action and destination, budgets, expiry, replay safety and holds. A matching unsettled attempt returns retryable `DELIVERY_STATE_CONFLICT` with `details.reason:"attemptPending"` and no receipt. Retry the identical request after settlement. A new request for an already signaled, stale or otherwise ineligible attempt conflicts. An identical committed request replays.

The returned `nextAttemptAt` remains the original fallback. The grant waives only that wait. Consume it on admission. Recheck every other gate including pause, queue order and pacing. To recover after restart, page `listDeliveries({states:["retrying"]})`, check `getAttempt({attemptId:lastAttemptId})` for a busy refusal and `getDelivery({deliveryId})` for the intended recipient. Signal each matching attempt separately. A live read never reserves work.

`retryDelivery` accepts retained failed, blocked, or held deliveries only. The schedule must be enabled, its generation current, its action binding unchanged, and its delivery expiry unelapsed. It rejects in-flight, accepted, canceled, or expired deliveries. A failed delivery retired by cleanup cannot be revived.

An explicit positive `additionalAttempts` extends a finite original attempt budget. `additionalDurationMs` extends a finite original retry deadline by that duration. Supplying either against an unlimited budget is invalid. Repeated grants accumulate without resetting `firstAttemptAt`. The effective limits must permit another attempt at the mutation cutoff or the operation fails `RETRY_BUDGET_EXHAUSTED`. With no added grant, retry succeeds only if the retained original budget still permits it. No manual retry changes maximum lateness, frozen payload, action binding, or deduplication horizon. `allowPossibleDuplicate:true` deliberately permits repetition beyond the declared safety guarantee for this campaign and is exposed in inspection. False/omitted does not override unsafe uncertainty.

A successful manual retry appends a queue position and sets `nextAttemptAt` to the mutation cutoff, replacing backoff but preserving all other gates. Under `uncertainRetry:hold`, deliberate retry authorizes one next invocation rather than immediately holding it again. That invocation must still be safe or expressly permit possible duplication. A subsequent uncertain result returns to held state even when duplicate risk was authorized for the one attempt. Under `ifSafe`, an explicit campaign risk authorization can permit automatic uncertain retries within that campaign's remaining budget. The operation records retry intent, not proof that an invocation occurred.

`DefinitionsDocument` is `{format:"agent-schedules/definitions",operations:[...]}` with at most 100 entries. Entries are `{kind:"create",scheduleId,definition,metadata?,state?}`, `{kind:"update",scheduleId,expectedControlRevision,definition}`, or the rebind form below. Duplicate schedule IDs in a document are invalid. There are no nested request IDs. Apply uses one outer request identity, validates every entry, and commits all or none. It never deletes schedules absent from the file. Relative times share the transaction cutoff. Definitions contain scheduling intent, not claims, cursors, or copied delivery history. Action setup is separate and must exist before apply.

### Guarded rebind

Use `{kind:"rebind",scheduleId,expectedControlRevision,action:{actionId,actionRevision},destination?,relinquishManualRetry?:FailureRevision[]}`. Omission preserves destination. Explicit null replaces it. One `FailureRevision` is `{deliveryId,deliveryRevision}`. Duplicate IDs are invalid. Order does not matter. The exact set participates in request identity.

`RebindPreview` identifies the schedule, state, `asOf`, `effectiveAt`, `changed`, `previousAction`, `previousDestination`, `previousDefinitionGeneration`, proposed `action`, `definitionGeneration` and `resolvedDefinition`. Compare target resolution, replay safety, acceptance and destination. From the stored `completedThrough` it reports `nextNominalAt`, `exhausted`, `overdueSince`, `moreOverdue` and up to five nominal `occurrences` under the proposed generation. These precede recovery policy. A partial reduction blocks the switch and suppresses speculative selections.

`conflicts` lists `partialEvaluation`, `unresolvedDelivery`, `activeAttempt` or `manualRetryLoss`. Review `affectedFailures` and `expiredFailures`, at most 100 pairs each. When `moreFailures` is true, page all `failed` deliveries for the exact schedule and previous generation. Include every retained failure whose `expiresAt` is null or later than the cutoff, even if resuming, extending a budget or accepting risk would be required. See [the review procedure](../rebind.md).

Apply rechecks progress, outstanding work, and the complete authorization in the transaction. On conflict, resolve the named schedule and submit a new request. Results include `rebindings` for rebind entries with `{scheduleId,changed,relinquishedManualRetry:FailureRevision[]}`. Neither a no-op nor receipt replay repeats a revision change. The 100-entry and 1 MiB request and response limits apply. An incomplete set cannot relinquish additional retries.

## 5. Mutation receipts and retention

Normalize syntactically valid input into an intent fingerprint including operation, selected instance, target IDs, expected revisions, explicit override choices, and fixed defaults. Do not fill omitted fields from current mutable state before fingerprinting. Receipt lookup precedes current existence, revision, capacity, and action-availability preconditions.

Validation order is: parse and closed-shape validation, instance identity/format resolution, saved receipt identity resolution, resource existence and terminal state, expected revision, requested action capability and policy constraints, current expiry/retry-safety constraints, capacity, bounded candidate result, then atomic commit. If more than one state-dependent failure applies, use that order. Replay bypasses those later current-state checks. Storage failure at any stage retains its actual known or unknown commit outcome rather than being rewritten as a domain rejection.

- An identical retained request returns the original recorded result with `replayed:true`.
- A request ID with different intent returns `REQUEST_CONFLICT`, including after compaction.
- A retired identical request returns `REQUEST_RETIRED`. It never executes again. The error supplies the retained operation, resource IDs, and original `recordedAt`, not a fabricated original result.
- Success and terminal domain failures such as revision conflict are recorded atomically as receipts. Pre-receipt syntax errors do not reserve the ID. Temporary storage failure before commit does not fabricate a terminal receipt. An uncertain commit stays uncertain until receipt/status resolution.
- `getMutationStatus` is read-only. Absence does not prove that a concurrent request cannot commit later.

Full receipt results must remain retrievable for at least 30 days from `recordedAt`. Explicit cleanup may then replace them with permanent compact tombstones containing request ID, intent fingerprint, operation, original recording time, and affected resource IDs. There is no request-ID reuse after compaction and no unconditional receipt-pruning operation. A canceled schedule ID likewise retains a permanent tombstone. This metadata grows with use and is distinct from bounded active queues.

Terminal attempt/delivery details are retained for at least the configured terminal-history period, initially 30 days. Cleanup is explicit and bounded. Pending, retrying, blocked, held, and active work cannot be pruned as terminal history. Records needed by live delivery recovery, active campaigns, pinned action revisions, publication recovery, or deduplication guarantees remain protected regardless of age. Cleanup cannot leave a retained delivery with missing attempt evidence required to interpret uncertainty. Settled terminal details may be removed together when eligible. An external publisher must retain its own accepted publications for its declared recovery period.

## 6. Pagination

All list operations accept `{limit?:integer,cursor?:string}` plus their first-page filters. Default limit is 50, maximum 200. A continuation accepts only cursor and optional limit. Changing filters or selectors alongside a cursor is invalid. The cursor binds instance history identity, operation, normalized selection, the upper creation position captured on the first page, and the last scanned position. Persist its signing secret and history ID so ordinary restarts preserve continuation. A cursor from a different history ID is invalid. No backup-restoration operation or continuity guarantee is implied.

`Page<T>` is `{items:T[],nextCursor:string|null,upperPosition:Decimal,evaluatedAt:Instant}`. Order is ascending creation position, with each entity using its recorded immutable position. For `listDeliveries` and `listAttempts` with an exact `scheduleId`, scope both the first page's upper creation position and each page's candidates to that schedule before counting toward `limit`. An exact schedule scope with no retained records has upper position `"0"` and returns a terminal empty page. Unrelated schedules do not consume its candidate budget or extend its traversal. For `listDeliveries` with a nonempty `states` selector containing only `waiting`, `inFlight`, `retrying`, `blocked` or `held`, also scope both the upper bound and ordered candidates to those states before counting. Use indexed current work with or without exact schedule scope. Otherwise unscoped lists use the collection's upper position. Other filters, including mixed or terminal states, generation, time bounds and an attempt list's `deliveryId`, apply after the candidate limit. Each read scans at most `limit` candidates in its scope and must also stop before the bounded envelope would exceed its byte limit. When a matching candidate does not fit, leave the cursor before that candidate so the next page can return it. Do not count it as consumed. If one candidate cannot fit an otherwise empty valid page, return `LIMIT_EXCEEDED` rather than an endless empty continuation. Empty filtered pages may have continuation. Stop only at `nextCursor:null`. Newer entities above the captured upper bound are excluded. Edits, state changes, and eligible cleanup are observed live, so a traversal is not an immutable historical snapshot.

Malformed, forged, cross-instance, cross-operation, or cross-history cursors return `CURSOR_INVALID`. A client must not silently restart and call that successful continuation. List summaries are bounded to fit the result limit. No list returns inline payload bodies. Read-only pagination does not extend retention.

## 7. Delivery actions

`ActionConfig` is a closed union of `CommandActionConfig`, `HttpActionConfig` and `HandlerActionConfig`. Validate configuration without requiring an active owner or its registrations. Changing the target, interpretation, acceptance promise or replay guarantee requires a new binding. Use the [receiver guide](../delivery-actions.md) for examples.

### Command configuration

```json
{
  "kind": "command",
  "executableFilePath": "/absolute/path/to/adapter",
  "arguments": [],
  "workingDirPath": "/absolute/path/to/workdir",
  "environment": {},
  "credentialFiles": {},
  "acceptanceBoundary": "durableInput",
  "resultMode": "receipt",
  "replaySafety": {"mode": "deduplicated", "horizonMs": 604800000},
  "targetResolution": "exact"
}
```

`kind`, executable, arguments, working directory, acceptance boundary, and replay safety are required. Environment and credential-file maps default to empty. `resultMode` is `exit|receipt`. It defaults to `exit` for command completion and `receipt` for every other boundary. Exit mode is invalid with another boundary. `targetResolution` is `exact|logical|freshRun|none`, default `exact`, declaring the destination binding's interpretation. The adapter owns the opaque destination schema and must reject an unsupported binding instead of changing its interpretation. This declaration does not prove an executable honors its contract.

Executable and working-directory paths are absolute and contain no NUL. Arguments are literal strings. Environment names contain neither `=` nor NUL. Inline environment values are strings. `credentialFiles` maps an environment name to an absolute file path whose UTF-8 contents are read at invocation without trimming. Reject names present in both maps. The child inherits the engine environment, overridden by configured values and then credential values. Configurations and credential files require appropriate filesystem protection.

Replacing a credential file's contents is the explicit nonsemantic rotation mechanism. Read it anew per invocation, never log its contents, and never cache it into a frozen delivery. This exception permits changing authentication material only. A change to recipient identity, endpoint meaning, target resolution, executable configuration, or acceptance semantics requires a new action revision and an explicit schedule rebind. Missing/unreadable credentials block the delivery. The product does not manage external credentials or install services.

`acceptanceBoundary` is `commandCompleted|endpointAccepted|durablePublication|durableInput`. Command completion is the only boundary inferable from a successful bare process exit. All other boundaries require a valid structured acceptance receipt from the configured action. Durable input means durable acceptance of attributable input and responsibility for supported activation, not task completion. A command may implement an event bridge. The separate HTTP action is built in.

`replaySafety` is `{mode:"repeatSafe"}`, `{mode:"deduplicated",horizonMs:positiveDuration|null}`, or `{mode:"unproven"}`. Null deduplication horizon declares indefinite receiver retention. A finite horizon is conservatively measured from the delivery's persisted `firstAttemptAt`, not from its last retry or receipt. Repetition must begin within that horizon, and the action's guarantee must cover requests begun then. The command receives the absolute safety deadline. A stalled or timed-out request must not be described as safe beyond the receiver's actual guarantee. Inspection exposes the declared deadline and uncertainty. At or beyond it, `ifSafe` holds uncertainty unless another applicable repeat-safety guarantee exists. Explicit `always` or a deliberate retry campaign can accept duplicate risk without rewriting the safety declaration.

### Stdin envelope

The engine writes one JSON document followed by a newline, then closes stdin. There is no body interpolation into arguments or a shell. The envelope has exactly these fields:

```text
{
  format: "agent-schedules/command",
  instanceId, scheduleId, definitionGeneration,
  deliveryId, attemptId, attemptNumber,
  actionId, actionRevision,
  scheduledAt, firstScheduledAt, lastScheduledAt,
  representedCount, occurrenceCoverage,
  destination, payload, acceptanceBoundary,
  firstAttemptAt, expiresAt, replaySafetyDeadlineAt,
  attemptDeadlineAt
}
```

The delivery portion, including represented coverage and payload, freezes before its first attempt. `attemptId`, `attemptNumber`, and `attemptDeadlineAt` identify this invocation and may change on retry. `firstAttemptAt` is set at first admission and remains fixed. Attempt-local fields do not weaken the stable delivery identity. The adapter deduplicates by instance and delivery identity, not attempt ID. A source control revision may change during pause/resume, so it is deliberately excluded from the frozen meaning. Core inspection retains current control revision separately.

The adapter performs one bounded operation. It must not run its own unbounded retries. It may render a one-word cue, launch an agent, or perform a script's entire effect. Payload presentation and task progress are outside the protocol.

### Stdout receipt and result precedence

In exit mode, stdout may contain arbitrary bounded script output and is never interpreted as a protocol result. In receipt mode, stdout must contain exactly one JSON result. Stderr is diagnostic output only. A structured result is:

```text
{
  format: "agent-schedules/action-result",
  deliveryId,
  outcome: "accepted"|"temporaryFailure"|"busy"|"blocked"|"permanentRejection"|"uncertain",
  effect: "none"|"possible"|"accepted",
  code?: string,
  message?: string,
  receipt?: {
    deliveryId, acceptanceBoundary,
    receiverId, receiptId, acceptedAt
  }
}
```

All fields are closed. Receipt identifiers and receiver identity are opaque bounded strings. `deliveryId` and boundary must match this invocation. A receipt is adapter-reported evidence, not cryptographic verification. `accepted` requires effect `accepted`. `uncertain` requires effect `possible`. `busy` requires effect `none` and forbids a receipt. It means explicit refusal before submission. `temporaryFailure`, `blocked` and `permanentRejection` allow only `none` or `possible`. The former spelling `retryableFailure` is invalid, including in receipt-mode commands. Only the engine can report `canceledBeforeInvocation`. A permanent rejection can end further attempts while retaining possible-effect evidence. `blocked` reports repairable configuration, not a transient unavailable recipient. No result issues a new schedule command.

Apply these rules in order:

1. Proven failure before spawn yields effect `none`. Invalid paths, permission denial, or unusable configuration are blocked. A transient pre-spawn resource failure is retryable.
2. Once invocation may have begun, signal termination, timeout, lost exit status, canceled execution, or lost structured result yields uncertain effect. Killing a process does not prove that descendants or remote work stopped.
3. In exit mode, a normal zero exit establishes `commandCompleted` regardless of stdout text or capture truncation. A nonzero exit after invocation yields uncertainty. Do not guess that printed JSON changes this mode.
4. In receipt mode, a nonzero exit cannot establish acceptance, even with an accepted receipt. A valid nonaccepted structured result may classify the failure and effect. Without it, a nonzero exit yields uncertainty, not proof of no effect.
5. In receipt mode, exit zero with valid structured nonaccepted output follows that result. Accepted output must satisfy the selected boundary, including a receipt for every boundary except command completion. Empty, malformed, mismatched, or truncated protocol output yields uncertainty. Do not silently turn a malformed promised receipt into acceptance.

Captured stdout and stderr are bounded separately. Parse receipt-mode stdout only when complete within its bound. Drain/discard excess without unbounded buffering. Store bounded normalized diagnostics and truncation indicators, with credential redaction. Do not store arbitrary stdout as trusted structured evidence. Process results cannot weaken earlier evidence of uncertainty. The dispatcher preserves effect evidence separately from the delivery's current disposition.

### HTTP and registered handlers

Both configurations require `acceptanceBoundary` (`endpointAccepted`, `durablePublication` or `durableInput`) and `replaySafety`. They accept the same optional `targetResolution` as commands. In addition to those fields, `HandlerActionConfig` has `{kind:"handler",name:ID}` and `HttpActionConfig` has `{kind:"http",url,credentialRef?:ID,allowInsecureLoopback?:boolean}`. No handler module path or inline bearer token is accepted.

`DeliveryEnvelope` uses the same fields as `CommandEnvelope` with format `agent-schedules/delivery` and a receiver boundary. `ReceiverResult` applies the structured result rules above and requires a matching receiver receipt on acceptance. A handler is called as `handlers[name](envelope,{signal,deadlineMs})` and returns the result directly or by promise. Its invocation correlates the attempt. `signal` is an AbortSignal. `deadlineMs` is the remaining attempt budget capped by remaining step time. Throwing or returning an invalid result after invocation yields uncertain effect. A host must keep the event loop free and handle cancellation. Late calls may overlap subsequent attempts.

Use an operator-controlled absolute HTTPS URL up to 2,048 printable ASCII characters. No spaces, backslashes, user information, query, fragment, port zero or secrets. Require certificate verification. Plain HTTP is allowed only with explicit `allowInsecureLoopback:true` at literal `127.0.0.1` or `[::1]`. Use a fresh connection for one JSON POST per attempt, with no redirects or transport retries. Budget credential lookup, connection, send and acknowledgment together. Request bodies are limited to 131,072 bytes. Require HTTP 200 with a complete uncompressed UTF-8 JSON `HttpAcknowledgment` of `{attemptId,result:ReceiverResult}` for this invocation. Header and response body limits are 8,192 bytes each. A bare status, invalid receipt, stale attempt ID or lost response after possible transmission is uncertain. A refused connection before transmission is a no-effect `temporaryFailure`.

Resolve `credentialProviders[credentialRef]({signal,deadlineMs})` on each attempt. A provider returns a scoped bearer token or null for invalid configuration, synchronously or by promise. A thrown lookup is transient. An invalid credential or failed TLS verification blocks before transmission. Protect and atomically replace credential files, then explicitly retry blocked work after repair. Identity fields correlate results and grant no authority. Exclude secrets from envelopes, receipts, stored diagnostics and URLs. Return the original receipt on a deduplicated submission, wrapped with the current attempt ID for HTTP.

The core exposes `validateActionResult(value,envelope)`, `parseHttpAcknowledgment(content,envelope)` and the resources in `getSchema`. Check identity against the invocation in addition to validating shape. Keep the receiver's journal and retention policy separate from the scheduler's attempt history.

## 8. Errors and CLI behavior

| Error code | Required meaning |
| --- | --- |
| `INVALID_INPUT`, `LIMIT_EXCEEDED` | Closed schema, field value, or bounded request/result requirement violated. |
| `INSTANCE_REQUIRED`, `INSTANCE_NOT_FOUND`, `INSTANCE_MISMATCH` | Context missing, absent, or pointing to a different stored identity. |
| `FORMAT_UNSUPPORTED`, `STORAGE_UNSUPPORTED`, `CAPABILITY_UNSUPPORTED` | Selected snapshot, storage driver, or action guarantee cannot satisfy the request. No silent downgrade. |
| `NOT_FOUND`, `ALREADY_EXISTS`, `SCHEDULE_CANCELED` | Resource identity absent, already reserved, or permanently canceled. |
| `REVISION_CONFLICT` | Expected resource revision differs. Include expected/current revisions without payloads. |
| `REQUEST_CONFLICT`, `REQUEST_RETIRED` | Request identity bound to other intent or its original full receipt compacted. |
| `HISTORY_RETIRED`, `CURSOR_INVALID` | Detailed history unavailable or continuation unusable. |
| `ACTION_BLOCKED`, `DELIVERY_STATE_CONFLICT`, `DELIVERY_EXPIRED` | Action needs repair, delivery is not retryable in its current state, or its original expiry has passed. |
| `RETRY_BUDGET_EXHAUSTED`, `UNSAFE_RETRY` | No effective attempt/duration budget or required duplicate-risk choice absent. |
| `CAPACITY_EXCEEDED`, `STORAGE_UNAVAILABLE` | Cannot durably accept new work, or storage is unavailable. Existing work is preserved. |
| `ENGINE_BUSY` | A valid competing owner exists or ownership was lost. |
| `DEADLINE_EXCEEDED`, `INTERNAL_ERROR` | Bounded operation expired or an unclassified failure occurred. Mark unknown effect when commit status is not established. |

Only known transient failures return `retryable:true`. Busy engine/storage failures with established no-effect outcomes are retryable. Domain conflicts and retired identities are not fixed by repeating the same request with new intent. Unknown outcome directs status inspection and same-identity recovery rather than a fabricated success or a new request ID.

The CLI executable is `agent-schedules`. Every operation supports `--input @/absolute/path/input.json`, `--input -` for stdin, or `--input '<JSON>'`. No implicit JSON file discovery. `--instance` and `--deadline-ms` are context flags, not operation input. Input plus conflicting field flags is invalid. The implementation may provide field aliases, but must expose the entire documented shape through JSON input and print effective help/schema. The examples below use this canonical path.

`engine run` and `engine step` accept repeatable `--credential-file reference=/absolute/path` bindings. Each file holds a bearer token of 1-4,096 ASCII characters, optionally followed by one LF or CRLF. The CLI removes only that line ending before token validation. All other whitespace is invalid. Host credential providers return the token without a line ending. The stock CLI does not load handler code.

Stdout contains one result envelope and newline for bounded calls. Diagnostics go to stderr. Engine run writes a start envelope and one completion envelope as NDJSON. No spinner or human prose contaminates machine output. Exit codes are 0 for successful operation results, 2 for input/context/configuration rejection, 3 for retryable operational failure, 4 for permanent domain conflict or unavailable retired history, and 5 for unknown outcome or internal failure. Exit 5 takes precedence over the other error classes. Graceful signal stop reports its completion and exits 130 for SIGINT or 143 for SIGTERM. A successful create does not claim successful later delivery.

Help, schemas, SDK behavior, and CLI JSON must agree. Neither build nor instance creation installs launchd/systemd entries, modifies PATH or shell profiles, contacts a model provider, or publishes packages. Source builds and snapshots keep durable instance data outside the installation directory. A snapshot records source commit and dirty state and remains usable without symlinks back to its checkout.

## 9. Bounds and inspectable settings

Byte limits count UTF-8 bytes. JSON body limits count canonical compact JSON bytes. These are first-implementation bounds, not throughput claims.

| Limit | Default / maximum |
| --- | --- |
| Payload | 65,536 bytes |
| Destination | 16,384 bytes |
| One definition or action configuration | 262,144 bytes |
| Operation input and bounded result | 1,048,576 bytes each |
| Command stdin envelope | 131,072 bytes |
| Command stdout / stderr capture | 8,192 bytes each |
| Receipt identifier / receiver identifier | 1,024 bytes each |
| Normalized diagnostic / error message | 2,048 / 1,024 bytes |
| Error details | 8,192 bytes |
| Action arguments | 256 strings, 8,192 bytes per argument |
| Action environment / credential mappings | 128 total names, 128 bytes per name, 8,192 bytes per inline value or credential content |
| Absolute paths | 4,096 bytes |
| Label / description | 256 / 4,096 bytes |
| Tags | 16 tags, each 64 bytes |
| Page / preview size | 50 / 5 by default, 200 / 100 maximum |
| Cursor | 8,192 bytes |
| Definition-apply entries | 100, also subject to whole-request bound |
| Minimum interval | 1,000 ms, configurable upward |
| Noncanceled schedules | 10,000 by default |
| Unresolved delivery capacity | 10,000 per instance, 1,000 per schedule by default |
| Active attempts | 8 per instance by default |
| Admission batch / dispatch rate | 100 / 50 per second by default |
| Terminal detail / full receipt retention | 30 days by default, minimum 30 days |

`Settings` is `{minimumIntervalMs,maxSchedules,maxUnresolvedDeliveries,maxUnresolvedDeliveriesPerSchedule,maxActiveAttempts,admissionBatchSize,dispatchesPerSecond,terminalHistoryRetentionMs,receiptRetentionMs}`. The defaults above are normative initial values. Implementation schema must publish validated maxima before accepting settings above defaults. Maximums cannot be below defaults. Instance max active attempts is at most 256. Durations remain safe integers, retention cannot fall below 30 days, and all capacities/rates are positive integers. Lowering a capacity below current usage preserves accepted work and blocks new admission until usage falls.

The command payload limit is checked before a delivery can be accepted into an action contract. Reserve enough envelope overhead so valid maximum-sized IDs and attempt metadata do not make a previously accepted delivery impossible to invoke. Input/schema validation can reject an oversized combination even when each constituent field individually fits. Do not truncate payloads to fit.

## 10. Typed authoring and recovery examples

These are JSON tool/core inputs. The CLI accepts the same objects via `--input`. Assume action `wake-agent` has a reviewed `durableInput` configuration and current revision `1`, and `nightly-run` explicitly permits a fresh agent run. They are configured separately.

### One-time delay

```json
{
  "requestId": "reminder-create-20261215",
  "scheduleId": "review-notes-20261215",
  "definition": {
    "time": {"kind": "after", "delayMs": 600000},
    "action": {"actionId": "wake-agent", "actionRevision": "1"},
    "destination": {"sessionId": "session-42"},
    "payload": {"text": "Review the notes."}
  },
  "metadata": {"label": "Review notes", "tags": ["personal"]}
}
```

Pass it to `createSchedule`. Repeat the identical request after a lost response. The same absolute due time and schedule identity return. To inspect a computed time without committing, pass just the definition to `previewSchedule`.

### Fixed interval watchdog

```json
{
  "requestId": "migration-watchdog-create-1",
  "scheduleId": "migration-watchdog-1",
  "definition": {
    "time": {"kind": "interval", "everyMs": 300000},
    "action": {"actionId": "wake-agent", "actionRevision": "1"},
    "destination": {"sessionId": "migration-lead"},
    "payload": "watchdog"
  },
  "metadata": {"label": "Migration watchdog", "tags": ["migration"]}
}
```

Get the schedule by ID or list using `labelEquals`/`tag`. Conditional pause and resume implement reversible disarm/rearm while preserving cadence. For a fresh cadence, update its full definition with `anchorAt:null`, then resume using the returned control revision if paused. Terminal cancel permanently reserves this ID. A later incarnation uses `migration-watchdog-2`. A delayed cancellation of the first ID cannot cancel the second. Labels may repeat. List-then-create is not atomic ensure-one-active and must not be presented as such.

### Zoned daily routine

```json
{
  "requestId": "daily-brief-create-1",
  "scheduleId": "daily-brief-1",
  "definition": {
    "time": {"kind": "calendar", "timeZone": "America/Los_Angeles", "hour": 8, "minute": 0},
    "action": {"actionId": "nightly-run", "actionRevision": "1"},
    "destination": {"agent": "daily-brief"},
    "payload": {"task": "Prepare the morning brief."},
    "policies": {"maximumLatenessMs": 7200000}
  }
}
```

The two-hour freshness bound is deliberate. If only the receiver was offline, previously attempted older deliveries can expire separately from the latest buffer. If the engine was also offline, latest catch-up reduces unevaluated times before materialization. These are distinct paths, and expiry is not replacement-on-newer.

### Weekly recurrence with an explicit end

```json
{
  "requestId": "weekly-summary-create-1",
  "scheduleId": "weekly-summary-1",
  "definition": {
    "time": {"kind": "calendar", "timeZone": "UTC", "hour": 17, "minute": 0, "weekdays": [5]},
    "action": {"actionId": "wake-agent", "actionRevision": "1"},
    "destination": {"sessionId": "review-session"},
    "payload": {"text": "Prepare the weekly summary."},
    "endAt": "2027-01-01T00:00:00.000Z"
  }
}
```

No nominal time at or after the exclusive end is selected. A delivery already selected before the end can remain pending according to its own expiry and retry budgets. Recurrence exhaustion does not erase it.

### Explain why a schedule did not fire

Call `inspectSchedule` with `{scheduleId:"daily-brief-1",nominalAt:"2026-12-18T16:00:00.000Z"}`. If the engine has not evaluated that time, the answer reports `queriedOccurrence.status:"notEvaluated"`, the evaluation position, backlog reason, and engine observation. If materialized but waiting on an unavailable receiver, it reports the delivery, last attempt evidence, and next retry. If accepted at durable input or publication, it reports that exact boundary and receipt. It does not conclude that the agent performed the task.

For management recovery, `getMutationStatus` distinguishes a retained original result from a compacted identity. `REQUEST_RETIRED` requires inspecting the identified resource and issuing a new, deliberate operation if needed. It never permits resubmitting the old request ID as new intent.
