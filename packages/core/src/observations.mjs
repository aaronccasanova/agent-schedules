import * as crypto from "node:crypto";

import { addTime, createError, deliveryStates, stripInternal, unresolvedStates } from "./common.mjs";
import { getCoverageSelections } from "./coverage.mjs";
import { getReplaySafetyDeadline } from "./lifecycle.mjs";
import { compareSelections, getNextSelection } from "./recurrence.mjs";

const scheduleSummaryFields = ["scheduleId", "position", "controlRevision", "definitionGeneration", "state", "exhausted", "metadata", "createdAt", "updatedAt", "effectiveAt", "action", "nextNominalAt", "pendingDeliveryCount", "retired"];
const deliverySummaryFields = ["deliveryId", "position", "queuePosition", "scheduleId", "definitionGeneration", "deliveryRevision", "state", "scheduledAt", "firstScheduledAt", "lastScheduledAt", "representedCount", "createdAt", "frozenAt", "firstAttemptAt", "attemptCount", "nextAttemptAt", "expiresAt", "retryDeadlineAt", "acceptanceBoundary", "acceptedAt", "uncertainEffect", "blockReason", "lastAttemptId"];
const actionSummaryFields = ["actionId", "actionRevision", "position", "createdAt", "updatedAt", "acceptanceBoundary", "replaySafety"];

export async function observeSchedule(store, schedule, changes = {}) {
  if (schedule.retired) return stripInternal(schedule);

  const deliveryCounts = Object.fromEntries(await Promise.all(deliveryStates.map(async (state) => [state, await store.countRecords("deliveries", { scheduleId: schedule.scheduleId, states: [state] })])));

  for (const change of changes.deliveries ?? []) {
    if (change.scheduleId !== schedule.scheduleId) continue;

    const previous = await store.getRecord("deliveries", change.deliveryId);

    if (previous) deliveryCounts[previous.state] -= 1;

    deliveryCounts[change.state] += 1;
  }

  return {
    ...stripInternal(schedule), nextNominalAt: schedule.evaluation.nextNominalAt,
    pendingDeliveryCount: unresolvedStates.reduce((count, state) => count + deliveryCounts[state], 0),
    deliveryCounts,
  };
}

export function summarizeSchedule(schedule) {
  if (schedule.retired) return stripInternal(schedule);

  return selectFields(schedule, scheduleSummaryFields);
}

export function summarizeDelivery(delivery) { return selectFields(delivery, deliverySummaryFields); }

export function observeDelivery(delivery) {
  const observation = stripInternal(delivery);

  // The pinned action observation contains semantics, never credential values.
  delete observation.action.config;
  observation.readyAttemptId ??= null;
  observation.replaySafetyDeadlineAt = getReplaySafetyDeadline(delivery);

  return observation;
}

export function summarizeAction(action) { return selectFields(action, actionSummaryFields); }

export function observeAction(action) {
  return {
    ...summarizeAction(action),
    config: action.config.kind !== "command" ? action.config : { ...action.config, environment: Object.fromEntries(Object.keys(action.config.environment).map((name) => [name, "[REDACTED]"])) },
    credentialsRedacted: true,
  };
}

export async function observeEngine(store, now) {
  return buildEngineStatus(await store.getLease(), await store.getEngineMetrics(now), now);
}

export function buildEngineStatus(lease, metrics, now) {
  return {
    status: !lease.ownerId ? "stopped" : lease.leaseExpiresAt <= now ? "leaseExpired" : "running",
    ownerId: lease.ownerId, ownerEpoch: lease.ownerEpoch, leaseExpiresAt: lease.leaseExpiresAt,
    lastHeartbeatAt: lease.lastHeartbeatAt, lastReconciliationAt: lease.lastReconciliationAt,
    lastReconciliationOwnerEpoch: lease.lastReconciliationOwnerEpoch,
    skippedBindings: lease.skippedBindings ?? [], skippedBindingCount: lease.skippedBindingCount ?? 0,
    activeAttemptCount: metrics.activeAttemptCount, unresolvedDeliveryCount: metrics.unresolvedDeliveryCount,
    unevaluatedScheduleCount: metrics.unevaluatedScheduleCount, oldestUnevaluatedAt: metrics.oldestUnevaluatedAt,
    nextEvaluationAt: metrics.nextEvaluationAt, observedAt: now,
  };
}

export async function readPage(store, operation, input, instance, now) {
  const collection = { listActions: "actionHeads", listSchedules: "schedules", listDeliveries: "deliveries", listAttempts: "attempts" }[operation];
  const limit = input.limit ?? 50;
  const selection = { ...input };

  delete selection.limit;
  delete selection.cursor;

  const cursor = input.cursor ? decodeCursor(input.cursor, instance, operation) : {
    historyId: instance.historyId, operation, selection, afterPosition: "0",
  };
  const scope = { scheduleId: cursor.selection.scheduleId };
  const states = cursor.selection.states;

  if (collection === "deliveries" && states?.length && states.every((state) => unresolvedStates.includes(state))) {
    scope.unresolvedStates = states;
  }

  cursor.upperPosition ??= await store.getUpperPosition(collection, scope);

  const candidates = await store.scanRecords(collection, {
    afterPosition: cursor.afterPosition, upperPosition: cursor.upperPosition, limit,
    ...scope,
  });
  const items = [];
  let afterPosition = cursor.afterPosition;
  let stoppedForBytes = false;

  for (const candidate of candidates) {
    let observation = candidate;

    if (collection === "actionHeads") observation = await store.getRecord("actions", `${candidate.actionId}@${candidate.actionRevision}`);
    if (collection === "schedules") observation = await observeSchedule(store, candidate);

    if (!matchesSelection(observation, cursor.selection, operation)) {
      afterPosition = candidate.position;
      continue;
    }

    const summary = collection === "schedules" ? summarizeSchedule(observation) : collection === "deliveries" ? summarizeDelivery(observation) : collection === "actionHeads" ? summarizeAction(observation) : stripInternal(observation);
    const candidateSize = Buffer.byteLength(JSON.stringify({ items: [...items, summary] }));

    // Reserve the envelope and the maximum signed continuation size.
    if (candidateSize > 1038000) {
      if (!items.length) throw createError("LIMIT_EXCEEDED", "An individual list item exceeds the response limit.");

      stoppedForBytes = true;
      break;
    }

    items.push(summary);
    afterPosition = candidate.position;
  }

  const hasMore = stoppedForBytes || (candidates.length === limit && BigInt(afterPosition) < BigInt(cursor.upperPosition));

  return { items, nextCursor: hasMore ? encodeCursor({ ...cursor, afterPosition }, instance) : null, upperPosition: cursor.upperPosition, evaluatedAt: now };
}

export async function inspectSchedule(store, input, schedule, now, runtime = {}) {
  const observation = await observeSchedule(store, schedule);
  const engine = await observeEngine(store, now);
  const deliveries = await store.getScheduleDeliveries(schedule.scheduleId, { unresolvedOnly: true, limit: 1 });
  const oldestUnresolvedDelivery = deliveries.find((delivery) => unresolvedStates.includes(delivery.state));
  const lastAttempt = await store.getLastAttempt(schedule.scheduleId);
  let reason = "ready";

  if (schedule.state !== "enabled") reason = schedule.state;
  else if (oldestUnresolvedDelivery?.state === "held") reason = "uncertainHeld";
  else if (oldestUnresolvedDelivery?.state === "blocked") reason = "configurationBlocked";
  else if (schedule.evaluation?.blockReason) reason = schedule.evaluation.blockReason;
  else if (engine.status !== "running") reason = "engineUnavailable";
  else if (oldestUnresolvedDelivery?.state === "retrying" && !oldestUnresolvedDelivery.readyAttemptId && oldestUnresolvedDelivery.nextAttemptAt > now) reason = "retryBackoff";
  else if (oldestUnresolvedDelivery?.state === "inFlight") reason = "overlap";
  else if (schedule.exhausted && !oldestUnresolvedDelivery) reason = observation.deliveryCounts.accepted ? "acceptedAtBoundary" : observation.deliveryCounts.expired ? "expired" : "exhausted";
  else if (schedule.evaluation?.nextNominalAt > now) reason = "waitingForTime";

  let queriedOccurrence = input.nominalAt && schedule.retired ? {
    nominalAt: input.nominalAt, status: "historyRetired", occurrenceIds: [], deliveryIds: [],
    reason: "canceled", more: false, listQuery: null,
  } : null;

  if (input.nominalAt && !schedule.retired) {
    const coverageDeliveries = await store.getCoverageDeliveries(schedule.scheduleId, input.nominalAt);
    const dispositions = await store.getDispositions(schedule.scheduleId, input.nominalAt);
    const instance = await store.getInstance();
    const getRecordSelections = (record) => getCoverageSelections(record._coverage, input.nominalAt, {
      instanceId: instance.instanceId, scheduleId: schedule.scheduleId, definitionGeneration: record.definitionGeneration,
    });
    const deliverySelections = coverageDeliveries.map((delivery) => ({ delivery, selections: getRecordSelections(delivery) }));
    const dispositionSelections = dispositions.map((disposition) => ({ disposition, selections: getRecordSelections(disposition) }));
    const durableSelections = [...deliverySelections.flatMap((entry) => entry.selections), ...dispositionSelections.flatMap((entry) => entry.selections)];
    let currentSelections = [];

    try { currentSelections = getSelectionsAt({ ...schedule, _instanceId: instance.instanceId }, input.nominalAt, runtime); }
    catch (error) {
      // A changed or unavailable current rule cannot erase already recorded history.
      if (!durableSelections.length || !["INVALID_INPUT", "LIMIT_EXCEEDED", "CAPABILITY_UNSUPPORTED"].includes(error.code)) throw error;
    }
    const pendingSelections = getCoverageSelections(schedule._coverageInProgress, input.nominalAt, {
      instanceId: instance.instanceId, scheduleId: schedule.scheduleId, definitionGeneration: schedule.definitionGeneration,
    });
    const selections = [...new Map([...durableSelections, ...pendingSelections, ...currentSelections].map((selection) => [selection.occurrenceId, selection])).values()];
    const matching = deliverySelections.filter((entry) => entry.selections.length).map((entry) => entry.delivery);
    const matchingLive = matching.filter((delivery) => !delivery._retired && !delivery._retiring);
    const recordedDisposition = dispositionSelections.find((entry) => entry.selections.length)?.disposition;

    queriedOccurrence = {
      nominalAt: input.nominalAt,
      status: matchingLive.length || recordedDisposition ? "recorded" : matching.length ? "historyRetired" : selections.length ? "notEvaluated" : "notSelected",
      occurrenceIds: selections.slice(0, 100).map((selection) => selection.occurrenceId),
      deliveryIds: [...new Set(matching.map((delivery) => delivery.deliveryId))].slice(0, 100),
      reason: recordedDisposition?.disposition === "expired" ? "expired" : reason,
      more: matching.length > 100 || selections.length > 100 || coverageDeliveries.length === 200 || dispositions.length === 200,
      listQuery: matching.length > 100 || selections.length > 100 || coverageDeliveries.length === 200 || dispositions.length === 200 ? { operation: "listDeliveries", input: { scheduleId: schedule.scheduleId } } : null,
    };
  }

  return {
    schedule: observation, engine, reason, evaluation: schedule.evaluation ?? null, deliveryCounts: observation.deliveryCounts ?? Object.fromEntries(deliveryStates.map((state) => [state, 0])),
    oldestUnresolvedDelivery: oldestUnresolvedDelivery ? summarizeDelivery(oldestUnresolvedDelivery) : null,
    nextAttemptAt: oldestUnresolvedDelivery?.nextAttemptAt ?? null, lastAttempt: stripInternal(lastAttempt), queriedOccurrence,
  };
}

function selectFields(value, fields) { return Object.fromEntries(fields.map((field) => [field, stripInternal(value[field])])); }

function matchesSelection(value, selection, operation) {
  if (selection.states && !selection.states.includes(value.state)) return false;
  if (selection.labelEquals !== undefined && value.metadata?.label !== selection.labelEquals) return false;
  if (selection.tag !== undefined && !value.metadata?.tags.includes(selection.tag)) return false;
  if (selection.actionId !== undefined && value.action?.actionId !== selection.actionId) return false;
  if (selection.scheduleId !== undefined && (value.scheduleId ?? value._scheduleId) !== selection.scheduleId) return false;
  if (selection.deliveryId !== undefined && value.deliveryId !== selection.deliveryId) return false;
  if (selection.definitionGeneration !== undefined && value.definitionGeneration !== selection.definitionGeneration) return false;
  if (selection.scheduledFrom && value.scheduledAt < selection.scheduledFrom) return false;
  if (selection.scheduledBefore && value.scheduledAt >= selection.scheduledBefore) return false;

  return true;
}

function encodeCursor(cursor, instance) {
  const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  const signature = crypto.createHmac("sha256", instance._cursorSecret).update(payload).digest("base64url");

  return `${payload}.${signature}`;
}

function decodeCursor(value, instance, operation) {
  try {
    const [payload, signature, extra] = value.split(".");
    const expectedSignature = crypto.createHmac("sha256", instance._cursorSecret).update(payload).digest("base64url");

    if (extra || signature?.length !== expectedSignature.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature))) throw new Error();

    const cursor = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));

    if (cursor.historyId !== instance.historyId || cursor.operation !== operation) throw new Error();

    return cursor;
  } catch {
    throw createError("CURSOR_INVALID", "The cursor is invalid for this operation and instance history.");
  }
}

function getSelectionsAt(schedule, nominalAt, runtime) {
  if (schedule.retired) return [];

  const beforeNominal = nominalAt === "0000-01-01T00:00:00.000Z" ? nominalAt : addTime(nominalAt, -1);
  const cutoffAt = schedule.effectiveAt > beforeNominal ? schedule.effectiveAt : beforeNominal;
  const selections = [];
  let completedThrough = schedule.evaluation?.rangeInProgress?.lastVisited ?? schedule.evaluation?.completedThrough ?? null;

  for (let index = 0; index < 100; index += 1) {
    const selection = getNextSelection(schedule.definition, {
      instanceId: schedule._instanceId, scheduleId: schedule.scheduleId,
      definitionGeneration: schedule.definitionGeneration, cutoffAt, completedThrough, resolveZonedSelections: runtime.resolveZonedSelections,
    });

    if (!selection || selection.scheduledAt > nominalAt) break;

    if (selection.scheduledAt === nominalAt) selections.push(selection);

    completedThrough = selection;
  }

  return selections;
}
