import { addChange, addExpectation, addTime, assertDeadline, assertFits, assertRevision, buildResult, createError, createId, createPlan, getNow, increment, nextPosition, stripInternal, unresolvedStates } from "./common.mjs";
import { canReplay, getEffectiveMaxAttempts, getTerminalGate, transitionDelivery } from "./lifecycle.mjs";
import { observeAction, observeDelivery, observeSchedule, summarizeAction } from "./observations.mjs";
import { prepareRebind } from "./rebind.mjs";
import { getNextSelection } from "./recurrence.mjs";
import { canonicalize, fingerprint, normalizeActionConfig, normalizeDefinition, normalizeSettings } from "./validation.mjs";

export const mutationOperations = new Set(["updateInstanceSettings", "createAction", "updateAction", "createSchedule", "updateSchedule", "updateScheduleMetadata", "pauseSchedule", "resumeSchedule", "cancelSchedule", "retryDelivery", "signalDeliveryReady", "applyDefinitions", "pruneHistory"]);

export async function executeMutation(operation, input, store, runtime, deadlineAt) {
  const intentFingerprint = fingerprint({ operation, input, instanceId: (await store.getInstance()).instanceId });

  while (runtime.clock.monotonicNow() < deadlineAt) {
    const existingReceipt = await store.getReceipt(input.requestId);

    if (existingReceipt) return replayReceipt(existingReceipt, intentFingerprint, operation, input, getNow(runtime.clock));

    const instance = await store.getInstance();
    const counters = await store.getCounters();
    const now = getNow(runtime.clock);
    const plan = createPlan(instance, counters, now);
    let data;
    let rejection = null;

    try {
      data = await prepareMutation(operation, input, store, instance, plan, runtime);
      assertFits(buildResult(operation, input, instance.instanceId, now, data, null, now));
    } catch (error) {
      if (error.retryable || !error.code || error.code === "STORAGE_UNAVAILABLE" || error.code === "ENGINE_BUSY") throw error;

      rejection = error;
      plan.changes = {};
      plan.removals = [];
      plan.counters = { ...counters };
      delete plan.instance;
    }

    assertDeadline(runtime, deadlineAt);

    const result = buildResult(operation, input, instance.instanceId, now, data, rejection, now);

    plan.receipt = {
      requestId: input.requestId, position: nextPosition(plan, "receipts"), intentFingerprint, operation,
      resourceIds: getResourceIds(input, data), recordedAt: now,
      retainUntil: addTime(now, instance.settings.receiptRetentionMs), result, tombstone: null,
    };

    const commit = operation === "pruneHistory" ? await store.pruneHistory(plan) : await store.commitManagement(plan);

    if (commit.receipt && !commit.committed) return replayReceipt(commit.receipt, intentFingerprint, operation, input, now);
    if (commit.committed) return result;

    await runtime.yield();
  }

  assertDeadline(runtime, deadlineAt);
}

export function replayReceipt(receipt, intentFingerprint, operation, input, now) {
  if (receipt.intentFingerprint !== intentFingerprint) return buildResult(operation, input, receipt.result?.instanceId ?? null, now, null, createError("REQUEST_CONFLICT", "This request ID is already bound to different intent."));
  if (receipt.tombstone) return buildResult(operation, input, receipt.tombstone.instanceId, now, null, createError("REQUEST_RETIRED", "The original result has been retired. This request cannot execute again.", receipt.tombstone));

  return { ...receipt.result, replayed: true };
}

export async function prepareDefinitions(document, store, instance, plan, runtime, { preview = false } = {}) {
  const schedules = [];
  const rebindings = [];
  const rebindPreviews = new Map();

  for (const entry of document.operations) {
    try {
      if (entry.kind === "rebind") {
        const schedule = await requireRecord(store, "schedules", entry.scheduleId, plan);

        if (schedule.state === "canceled") throw createError("SCHEDULE_CANCELED", "The schedule ID is permanently canceled.");

        assertRevision(entry.expectedControlRevision, schedule.controlRevision);

        const action = buildActionBinding(await resolveAction(entry.action, store, plan));
        const prepared = await prepareRebind({ entry, schedule, action, store, instance, plan, runtime, preview });

        if (preview) rebindPreviews.set(entry.scheduleId, prepared);
        else {
          schedules.push(prepared.schedule);
          rebindings.push(prepared.rebinding);
        }

        continue;
      }

      const operation = entry.kind === "create" ? "createSchedule" : "updateSchedule";
      const input = { ...entry };

      delete input.kind;

      schedules.push(await prepareMutation(operation, input, store, instance, plan, runtime));
    } catch (error) {
      if (error.outcome === "noEffect") error.details = { ...error.details, scheduleId: entry.scheduleId };

      throw error;
    }
  }

  if (preview) return { schedules, rebindPreviews };

  return rebindings.length ? { schedules, rebindings } : { schedules };
}

async function prepareMutation(operation, input, store, instance, plan, runtime) {
  if (operation === "updateInstanceSettings") {
    assertRevision(input.expectedControlRevision, instance.controlRevision);

    const settings = normalizeSettings(input.settings, instance.settings);

    addTime(plan.now, settings.receiptRetentionMs);
    addTime(plan.now, -settings.terminalHistoryRetentionMs);

    const changed = canonicalize(settings) !== canonicalize(instance.settings);

    plan.instance = { ...instance, settings, controlRevision: changed ? increment(instance.controlRevision) : instance.controlRevision };

    return stripInternal(plan.instance);
  }

  if (operation === "createAction" || operation === "updateAction") return prepareAction(operation, input, store, plan);
  if (operation === "createSchedule") return prepareCreateSchedule(input, store, instance, plan, runtime);
  if (operation === "applyDefinitions") return prepareDefinitions(input.document, store, instance, plan, runtime);
  if (operation === "signalDeliveryReady") return prepareReadiness(input, store, plan);
  if (operation === "retryDelivery") return prepareRetry(input, store, instance, plan);
  if (operation === "pruneHistory") return preparePrune(input, store, instance, plan);

  const schedule = await requireRecord(store, "schedules", input.scheduleId, plan);

  if (schedule.state === "canceled" && operation !== "cancelSchedule") throw createError("SCHEDULE_CANCELED", "The schedule ID is permanently canceled.");
  if (!input.unconditional) assertRevision(input.expectedControlRevision, schedule.controlRevision);

  let nextSchedule = { ...schedule };

  if (operation === "updateSchedule") {
    const action = await resolveAction(input.definition.action, store, plan);
    const definition = normalizeDefinition(input.definition, { cutoffAt: plan.now, previousDefinition: schedule.definition, action, settings: instance.settings });

    nextSchedule = buildSchedule({ ...schedule, definition, action: buildActionBinding(action), controlRevision: increment(schedule.controlRevision), definitionGeneration: increment(schedule.definitionGeneration), updatedAt: plan.now, effectiveAt: plan.now }, instance, runtime);
    await cancelUnresolvedDeliveries(store, schedule, plan);
  } else if (operation === "updateScheduleMetadata") {
    nextSchedule.metadata = normalizeMetadata(input.metadata);

    if (canonicalize(nextSchedule.metadata) !== canonicalize(schedule.metadata)) nextSchedule.controlRevision = increment(schedule.controlRevision);
  } else {
    const nextState = { pauseSchedule: "paused", resumeSchedule: "enabled", cancelSchedule: "canceled" }[operation];

    if (!nextState) throw createError("INVALID_INPUT", "Unsupported management operation.");
    if (schedule.retired) return stripInternal(schedule);

    nextSchedule.state = nextState;

    if (nextState !== schedule.state) {
      nextSchedule.controlRevision = increment(schedule.controlRevision);

      if (nextState === "canceled") {
        nextSchedule._canceledAt = plan.now;
        await cancelUnresolvedDeliveries(store, schedule, plan);
      }
    }
  }

  if (nextSchedule.controlRevision !== schedule.controlRevision) nextSchedule.updatedAt = plan.now;

  addChange(plan, "schedules", nextSchedule);

  return observeSchedule(store, nextSchedule, plan.changes);
}

async function prepareAction(operation, input, store, plan) {
  const head = await store.getRecord("actionHeads", input.actionId);

  addExpectation(plan, "actionHeads", input.actionId, head);

  if (operation === "createAction" && head) throw createError("ALREADY_EXISTS", "The action ID already exists.");
  if (operation === "updateAction" && !head) throw createError("NOT_FOUND", "The action does not exist.");
  if (head) assertRevision(input.expectedActionRevision, head.actionRevision);

  const config = normalizeActionConfig(input.config);
  const action = {
    actionId: input.actionId, actionRevision: head ? increment(head.actionRevision) : "1",
    position: head?.position ?? nextPosition(plan, "actionHeads"), createdAt: head?.createdAt ?? plan.now, updatedAt: plan.now,
    acceptanceBoundary: config.acceptanceBoundary, replaySafety: config.replaySafety, config,
  };

  addChange(plan, "actions", action);
  addChange(plan, "actionHeads", summarizeAction(action));

  return summarizeAction(action);
}

async function prepareCreateSchedule(input, store, instance, plan, runtime) {
  const scheduleId = input.scheduleId ?? createId();
  const existing = await store.getRecord("schedules", scheduleId);

  addExpectation(plan, "schedules", scheduleId, existing);

  if (existing) throw createError(existing.state === "canceled" ? "SCHEDULE_CANCELED" : "ALREADY_EXISTS", "The schedule ID is already reserved.");

  const action = await resolveAction(input.definition.action, store, plan);
  const definition = normalizeDefinition(input.definition, { cutoffAt: plan.now, action, settings: instance.settings });
  const existingCount = await store.countRecords("schedules", { states: ["enabled", "paused"] });
  const newCount = (plan.changes.schedules ?? []).filter((schedule) => !schedule._token).length;

  if (existingCount + newCount >= instance.settings.maxSchedules) throw createError("CAPACITY_EXCEEDED", "The instance schedule capacity is full.");

  const schedule = buildSchedule({
    scheduleId, position: nextPosition(plan, "schedules"), controlRevision: "1", definitionGeneration: "1",
    state: input.state ?? "enabled", metadata: normalizeMetadata(input.metadata), definition,
    createdAt: plan.now, updatedAt: plan.now, effectiveAt: plan.now, action: buildActionBinding(action), retired: false,
  }, instance, runtime);

  addChange(plan, "schedules", schedule);

  return observeSchedule(store, schedule, plan.changes);
}

export function buildSchedule(schedule, instance, runtime) {
  addTime(schedule.effectiveAt, schedule.definition.policies.retry.attemptTimeoutMs);

  if (schedule.definition.policies.retry.retryDurationMs !== null) addTime(schedule.effectiveAt, schedule.definition.policies.retry.retryDurationMs);
  if (schedule.action.replaySafety.mode === "deduplicated" && schedule.action.replaySafety.horizonMs !== null) addTime(schedule.effectiveAt, schedule.action.replaySafety.horizonMs);

  const selection = getNextSelection(schedule.definition, {
    instanceId: instance.instanceId, scheduleId: schedule.scheduleId, definitionGeneration: schedule.definitionGeneration,
    cutoffAt: schedule.effectiveAt, completedThrough: null, resolveZonedSelections: runtime.resolveZonedSelections,
  });

  if (selection && schedule.definition.policies.maximumLatenessMs !== null) addTime(selection.scheduledAt, schedule.definition.policies.maximumLatenessMs);

  const nextSchedule = { ...schedule };

  delete nextSchedule._coverageInProgress;
  delete nextSchedule._evaluationFailure;

  return {
    ...nextSchedule, exhausted: !selection,
    evaluation: { cutoffAt: schedule.effectiveAt, completedThrough: null, rangeInProgress: null, nextNominalAt: selection?.scheduledAt ?? null, backlogSince: null, blockReason: null },
    nextNominalAt: selection?.scheduledAt ?? null, pendingDeliveryCount: 0,
  };
}

export async function resolveAction(binding, store, plan) {
  let revision = binding.actionRevision;

  if (revision === undefined) {
    const head = await requireRecord(store, "actionHeads", binding.actionId, plan);

    revision = head.actionRevision;
  }

  const action = await requireRecord(store, "actions", `${binding.actionId}@${revision}`, plan);

  if (!["command", "http", "handler"].includes(action.config.kind)) throw createError("CAPABILITY_UNSUPPORTED", "Unsupported action kind.");

  return action;
}

export function buildActionBinding(action) {
  return { actionId: action.actionId, actionRevision: action.actionRevision, acceptanceBoundary: action.acceptanceBoundary, replaySafety: action.replaySafety, targetResolution: action.config.targetResolution };
}

async function cancelUnresolvedDeliveries(store, schedule, plan) {
  // The active capacity maximum bounds this query. Active attempts remain intact.
  const deliveries = await store.getScheduleDeliveries(schedule.scheduleId, { unresolvedOnly: true, limit: 100000 });

  for (const delivery of deliveries) {
    addExpectation(plan, "deliveries", delivery.deliveryId, delivery);
    addChange(plan, "deliveries", transitionDelivery(delivery, "canceled", plan.now, "scheduleBoundary"));
  }
}

async function prepareReadiness(input, store, plan) {
  const delivery = await requireRecord(store, "deliveries", input.deliveryId, plan);
  const schedule = await requireRecord(store, "schedules", delivery.scheduleId, plan);

  if (schedule.state === "canceled" || schedule.definitionGeneration !== delivery.definitionGeneration
    || canonicalize(delivery.action) !== canonicalize(schedule.action)
    || canonicalize(delivery.destination) !== canonicalize(schedule.definition.destination)) {
    throw createError("DELIVERY_STATE_CONFLICT", "The frozen delivery binding is no longer current.");
  }

  if (delivery.lastAttemptId !== input.attemptId || delivery.readyAttemptId) {
    throw createError("DELIVERY_STATE_CONFLICT", "This attempt is superseded or already signaled.");
  }

  const attempt = await requireRecord(store, "attempts", input.attemptId, plan);

  if (attempt.deliveryId === input.deliveryId && !attempt.settledAt && delivery.state === "inFlight") {
    throw createError("DELIVERY_STATE_CONFLICT", "The matching attempt has not settled. Retry this request.", { reason: "attemptPending" }, true);
  }

  if (delivery.state !== "retrying" || attempt.deliveryId !== input.deliveryId || attempt.outcome !== "busy"
    || attempt.effect !== "none" || !attempt.settledAt || attempt.staleResult || delivery.nextAttemptAt <= plan.now
    || getTerminalGate(delivery, schedule, plan.now, { admission: true }) || !canReplay(delivery, plan.now)
    || (delivery.uncertainEffect && delivery.policies.retry.uncertainRetry === "hold")) {
    throw createError("DELIVERY_STATE_CONFLICT", "Only a current busy refusal in backoff can be signaled.");
  }

  // The receipt, exact attempt, binding, and unchanged fallback share one conditional commit.
  const nextDelivery = { ...delivery, readyAttemptId: input.attemptId, deliveryRevision: increment(delivery.deliveryRevision) };

  addChange(plan, "deliveries", nextDelivery);

  return { deliveryId: input.deliveryId, attemptId: input.attemptId, deliveryRevision: nextDelivery.deliveryRevision, nextAttemptAt: delivery.nextAttemptAt };
}

async function prepareRetry(input, store, instance, plan) {
  const delivery = await requireRecord(store, "deliveries", input.deliveryId, plan);
  const schedule = await requireRecord(store, "schedules", delivery.scheduleId, plan);

  if (schedule.state === "canceled" || schedule.definitionGeneration !== delivery.definitionGeneration) throw createError("SCHEDULE_CANCELED", "The delivery belongs to an inactive definition generation.");

  assertRevision(input.expectedDeliveryRevision, delivery.deliveryRevision);

  if (schedule.state !== "enabled" || !["failed", "blocked", "held"].includes(delivery.state)) throw createError("DELIVERY_STATE_CONFLICT", "This delivery is not eligible for deliberate retry.");
  if (await store.countRecords("attempts", { deliveryId: delivery.deliveryId, active: true })) throw createError("DELIVERY_STATE_CONFLICT", "An earlier attempt for this delivery remains active.");
  if (delivery.expiresAt && delivery.expiresAt <= plan.now) throw createError("DELIVERY_EXPIRED", "The original delivery deadline has elapsed.");
  if (input.additionalAttempts !== undefined && delivery.policies.retry.maxAttempts === null) throw createError("INVALID_INPUT", "An unlimited attempt budget cannot be extended.");
  if (input.additionalDurationMs !== undefined && delivery.policies.retry.retryDurationMs === null) throw createError("INVALID_INPUT", "An unlimited retry deadline cannot be extended.");

  const previousAttempts = delivery.retryCampaign?.additionalAttempts ?? 0;
  const previousDuration = delivery.retryCampaign?.additionalDurationMs ?? 0;
  const additionalAttempts = previousAttempts + (input.additionalAttempts ?? 0);
  const additionalDurationMs = previousDuration + (input.additionalDurationMs ?? 0);
  const effectiveMaxAttempts = delivery.policies.retry.maxAttempts === null ? null : delivery.policies.retry.maxAttempts + additionalAttempts;
  const effectiveRetryDeadlineAt = delivery.policies.retry.retryDurationMs === null || !delivery.firstAttemptAt ? null : addTime(delivery.firstAttemptAt, delivery.policies.retry.retryDurationMs + additionalDurationMs);

  if (!Number.isSafeInteger(additionalAttempts) || !Number.isSafeInteger(additionalDurationMs) || (effectiveMaxAttempts !== null && !Number.isSafeInteger(effectiveMaxAttempts))) throw createError("INVALID_INPUT", "The accumulated retry grant exceeds the numeric bound.");

  const nextDelivery = {
    ...delivery, state: "retrying", readyAttemptId: null, terminalAt: null, blockReason: null, deliveryRevision: increment(delivery.deliveryRevision),
    queuePosition: nextPosition(plan, "queue"), nextAttemptAt: plan.now, retryDeadlineAt: effectiveRetryDeadlineAt, _manualReady: true,
    retryCampaign: { campaignId: createId(), requestedAt: plan.now, additionalAttempts, additionalDurationMs, allowPossibleDuplicate: input.allowPossibleDuplicate ?? false, effectiveMaxAttempts, effectiveRetryDeadlineAt },
  };

  if (getTerminalGate(nextDelivery, schedule, plan.now, { admission: true })) throw createError("RETRY_BUDGET_EXHAUSTED", "The effective retry budget cannot admit another attempt.");
  if (!canReplay(nextDelivery, plan.now)) throw createError("UNSAFE_RETRY", "The replay guarantee does not cover this uncertain delivery. Explicit duplicate-risk authorization is required.");

  if (delivery.state === "failed") {
    const instanceCount = await store.countRecords("deliveries", { states: unresolvedStates });
    const scheduleCount = await store.countRecords("deliveries", { scheduleId: schedule.scheduleId, states: unresolvedStates });

    if (instanceCount >= instance.settings.maxUnresolvedDeliveries || scheduleCount >= instance.settings.maxUnresolvedDeliveriesPerSchedule) throw createError("CAPACITY_EXCEEDED", "Unresolved delivery capacity is full.");

    plan.capacity = { scheduleId: schedule.scheduleId, additional: 1 };
  }

  addChange(plan, "deliveries", nextDelivery);

  return observeDelivery(nextDelivery);
}

async function preparePrune(input, store, instance, plan) {
  const maximum = input.maxRecords ?? 100;
  const historyBefore = [input.before, addTime(plan.now, -instance.settings.terminalHistoryRetentionMs)].sort()[0];
  const counts = { removedAttempts: 0, removedDeliveries: 0, retiredSchedules: 0, retiredReceipts: 0, hasMore: false };
  const collectionNames = ["deliveries", "receipts", "schedules"];
  const collectionStart = instance._pruneCollection ?? 0;
  let remaining = maximum;
  let inspected = 0;

  // Indexed eligibility queries bound reads independently of unresolved history size.
  for (let collectionIndex = 0; collectionIndex < collectionNames.length; collectionIndex += 1) {
    const collection = collectionNames[(collectionStart + collectionIndex) % collectionNames.length];
    if (remaining === 0 || inspected >= maximum) { counts.hasMore = true; break; }

    const scanLimit = Math.min(remaining, maximum - inspected);
    const records = await store.getRetentionCandidates(collection, { before: collection === "receipts" ? input.before : historyBefore, now: plan.now, limit: scanLimit });

    if (records.length === scanLimit) counts.hasMore = true;

    for (const record of records) {
      inspected += 1;

      if (collection === "receipts") {
        if (record.tombstone || record.retainUntil > plan.now || record.recordedAt >= input.before || record.requestId === input.requestId) continue;

        addExpectation(plan, collection, record.requestId, record);
        addChange(plan, collection, { ...record, result: null, tombstone: { requestId: record.requestId, operation: record.operation, recordedAt: record.recordedAt, resourceIds: record.resourceIds, instanceId: instance.instanceId } });
        counts.retiredReceipts += 1;
        remaining -= 1;
      } else if (collection === "deliveries") {
        if (unresolvedStates.includes(record.state) || !record.terminalAt || record.terminalAt >= historyBefore) continue;
        if (await store.countRecords("attempts", { deliveryId: record.deliveryId, active: true })) continue;

        const attempts = await store.getDeliveryAttempts(record.deliveryId, { limit: remaining });
        const canRemoveDelivery = attempts.length < remaining;

        addExpectation(plan, collection, record.deliveryId, record);
        addChange(plan, "retired", { resourceId: `deliveries:${record.deliveryId}`, deliveryId: record.deliveryId, definitionGeneration: record.definitionGeneration, position: record.position, retiredAt: plan.now, _scheduleId: record.scheduleId, _coverage: record._coverage, _retired: true });

        // Detail becomes unavailable atomically before removing its evidence in chunks.
        // The terminal stub is never eligible for retry and retains aggregate uncertainty.
        if (canRemoveDelivery) {
          plan.removals.push({ collection, id: record.deliveryId });
          counts.removedDeliveries += 1;
          // This removal may make a canceled schedule eligible after the commit.
          counts.hasMore = true;
          remaining -= 1;
        } else {
          addChange(plan, collection, { ...record, _retiring: true });
          counts.hasMore = true;
        }

        for (const attempt of attempts) {
          addExpectation(plan, "attempts", attempt.attemptId, attempt);
          plan.removals.push({ collection: "attempts", id: attempt.attemptId });
          addChange(plan, "retired", { resourceId: `attempts:${attempt.attemptId}`, position: attempt.position, retiredAt: plan.now });
          counts.removedAttempts += 1;
          remaining -= 1;
        }
      } else {
        if (record.retired || record.state !== "canceled" || record._canceledAt >= historyBefore) continue;
        if ((await store.getScheduleDeliveries(record.scheduleId, { limit: 1 })).length) continue;

        addExpectation(plan, collection, record.scheduleId, record);
        addChange(plan, collection, { scheduleId: record.scheduleId, position: record.position, controlRevision: record.controlRevision, definitionGeneration: record.definitionGeneration, state: "canceled", canceledAt: record._canceledAt, retired: true });
        counts.retiredSchedules += 1;
        remaining -= 1;
      }

      if (remaining <= 0) { counts.hasMore = true; break; }
    }

  }

  plan.instance = { ...instance, _pruneCollection: (collectionStart + 1) % collectionNames.length };

  return counts;
}

export async function requireRecord(store, collection, id, plan) {
  const record = await store.getRecord(collection, id);

  if (plan) addExpectation(plan, collection, id, record);
  if (record && !record._retiring) return record;
  if (await store.getRecord("retired", `${collection}:${id}`)) throw createError("HISTORY_RETIRED", "The resource detail has been retired.");

  throw createError("NOT_FOUND", "The requested resource does not exist.");
}

function normalizeMetadata(metadata = {}) {
  return { label: metadata.label ?? "", description: metadata.description ?? "", tags: [...new Set(metadata.tags ?? [])].sort() };
}

function getResourceIds(input, data) {
  return [...new Set([input.scheduleId, input.actionId, input.deliveryId, data?.scheduleId, ...(data?.schedules ?? []).map((schedule) => schedule.scheduleId)].filter(Boolean))];
}
