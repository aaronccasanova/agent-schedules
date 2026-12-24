import { addChange, addExpectation, addTime, createId, createPlan, increment, nextPosition, unresolvedStates } from "./common.mjs";
import { appendCoverageSelection, createCoverage, mergeCoverage } from "./coverage.mjs";
import { getNextSelection } from "./recurrence.mjs";

export async function evaluateSchedule(store, schedule, instance, owner, runtime, now) {
  const counters = await store.getCounters();
  const plan = createPlan(instance, counters, now);

  plan.owner = owner;
  addExpectation(plan, "schedules", schedule.scheduleId, schedule);

  const nextSchedule = structuredClone(schedule);
  const range = nextSchedule.evaluation.rangeInProgress ?? {
    cutoffAt: now, lastVisited: schedule.evaluation.completedThrough, firstRepresented: null, lastRepresented: null,
    representedCount: "0", skippedCount: "0", expiredCount: "0",
  };
  const coverage = nextSchedule._coverageInProgress ?? createCoverage(schedule.definition.time);
  const latest = schedule.definition.time.kind === "at" || schedule.definition.policies.catchUp === "latest";
  const deliveries = await store.getScheduleDeliveries(schedule.scheduleId, { unresolvedOnly: true, limit: instance.settings.maxUnresolvedDeliveriesPerSchedule + 1 });
  const instanceUnresolved = await store.countRecords("deliveries", { states: unresolvedStates });
  let selected = getNext(schedule, instance, range.lastVisited, runtime);
  let visited = 0;
  let capacityBlocked = false;
  let additional = 0;

  while (selected && selected.scheduledAt <= range.cutoffAt && visited < instance.settings.admissionBatchSize) {
    const expired = schedule.definition.policies.maximumLatenessMs !== null && addTime(selected.scheduledAt, schedule.definition.policies.maximumLatenessMs) <= range.cutoffAt;
    const skipped = schedule.definition.time.kind !== "at" && schedule.definition.policies.catchUp === "skip" && Date.parse(range.cutoffAt) - Date.parse(selected.scheduledAt) > schedule.definition.policies.misfireToleranceMs;

    if (expired || skipped) {
      const disposition = expired ? "expired" : "skipped";

      range[expired ? "expiredCount" : "skippedCount"] = increment(range[expired ? "expiredCount" : "skippedCount"]);
      addDisposition(plan, schedule, selected, selected, "1", disposition);
    } else if (latest) {
      appendCoverageSelection(coverage, selected);
      range.firstRepresented ??= selected;
      range.lastRepresented = selected;
      range.representedCount = increment(range.representedCount);
    } else {
      const materialized = materialize(plan, schedule, deliveries, selected, selected, "1", instance, instanceUnresolved + additional);

      if (materialized.blockReason) {
        capacityBlocked = true;
        nextSchedule.evaluation.blockReason = materialized.blockReason;
        break;
      }

      additional += materialized.additional;
    }

    range.lastVisited = selected;
    visited += 1;
    selected = getNext(schedule, instance, range.lastVisited, runtime);
  }

  let completed = !selected || selected.scheduledAt > range.cutoffAt;

  if (latest && completed && range.firstRepresented) {
    const materialized = materialize(plan, schedule, deliveries, range.firstRepresented, range.lastRepresented, range.representedCount, instance, instanceUnresolved + additional, coverage);

    additional += materialized.additional;

    if (materialized.blockReason) {
      capacityBlocked = true;
      completed = false;
      nextSchedule.evaluation.blockReason = materialized.blockReason;
    }
  }

  if (completed) {
    nextSchedule.evaluation.completedThrough = range.lastVisited;
    nextSchedule.evaluation.rangeInProgress = null;
    nextSchedule.evaluation.cutoffAt = range.cutoffAt;
    delete nextSchedule._coverageInProgress;
  } else {
    nextSchedule.evaluation.rangeInProgress = range;
    nextSchedule._coverageInProgress = coverage;
  }

  nextSchedule.evaluation.nextNominalAt = completed ? selected?.scheduledAt ?? null : range.firstRepresented?.scheduledAt ?? selected?.scheduledAt ?? range.cutoffAt;
  nextSchedule.evaluation.backlogSince = nextSchedule.evaluation.nextNominalAt && nextSchedule.evaluation.nextNominalAt <= now ? schedule.evaluation.backlogSince ?? nextSchedule.evaluation.nextNominalAt : null;
  nextSchedule.exhausted = completed && !selected;
  nextSchedule.nextNominalAt = nextSchedule.evaluation.nextNominalAt;

  if (!capacityBlocked) nextSchedule.evaluation.blockReason = null;

  plan.exhaustionChanged = schedule.exhausted !== nextSchedule.exhausted;
  addChange(plan, "schedules", nextSchedule);
  plan.capacity = { scheduleId: schedule.scheduleId, additional };
  plan.reconciliation = { lastSchedulePosition: schedule.position };

  const commit = await store.commitEvaluation(plan);

  return {
    ...commit, progressed: visited > 0 || completed, capacityBlocked,
    materializedQueuePosition: commit.committed && additional > 0 ? plan.counters.queue : null,
  };
}

export async function refreshCalendarSchedule(store, schedule, instance, owner, runtime, now) {
  if (!schedule || schedule.retired || schedule.state === "canceled" || schedule.definition.time.kind !== "calendar") {
    return { committed: false, progressed: false, configurationBlocked: false, skipped: true };
  }

  const plan = {
    now, owner, expectations: [{ collection: "instance", token: instance._token }], changes: {},
    reconciliation: { lastCalendarRefreshPosition: schedule.position },
  };
  const nextSchedule = structuredClone(schedule);
  const range = schedule.evaluation.rangeInProgress;
  let configurationBlocked = false;

  addExpectation(plan, "schedules", schedule.scheduleId, schedule);

  try {
    const selected = getNext(schedule, instance, range?.lastVisited ?? schedule.evaluation.completedThrough, runtime);

    // A partial range's due time represents unfinished work at its pinned cutoff.
    // Refreshing future zone mappings must not replace that durable trigger.
    if (!range) {
      nextSchedule.evaluation.nextNominalAt = selected?.scheduledAt ?? null;
      nextSchedule.evaluation.backlogSince = selected && selected.scheduledAt <= now ? schedule.evaluation.backlogSince ?? selected.scheduledAt : null;
    }

    nextSchedule.nextNominalAt = nextSchedule.evaluation.nextNominalAt;
    nextSchedule.exhausted = !range && !selected;

    if (nextSchedule.evaluation.blockReason === "configurationBlocked") nextSchedule.evaluation.blockReason = null;

    delete nextSchedule._evaluationFailure;
  } catch (error) {
    if (!["INVALID_INPUT", "LIMIT_EXCEEDED", "CAPABILITY_UNSUPPORTED"].includes(error.code)) throw error;

    configurationBlocked = true;
    nextSchedule.evaluation.blockReason = "configurationBlocked";
    nextSchedule._evaluationFailure = { code: error.code, message: String(error.message).slice(0, 1024), observedAt: now };
  }

  plan.exhaustionChanged = schedule.exhausted !== nextSchedule.exhausted;
  addChange(plan, "schedules", nextSchedule);

  const commit = await store.commitEvaluation(plan);

  return { ...commit, progressed: commit.committed, configurationBlocked, skipped: false };
}

function getNext(schedule, instance, completedThrough, runtime) {
  return getNextSelection(schedule.definition, {
    instanceId: instance.instanceId, scheduleId: schedule.scheduleId, definitionGeneration: schedule.definitionGeneration,
    cutoffAt: schedule.effectiveAt, completedThrough, resolveZonedSelections: runtime.resolveZonedSelections,
  });
}

function materialize(plan, schedule, deliveries, first, last, count, instance, instanceUnresolved, coverage = createCoverage(schedule.definition.time, first)) {
  const policies = schedule.definition.policies;
  const expiresAt = policies.maximumLatenessMs === null ? null : addTime(last.scheduledAt, policies.maximumLatenessMs);

  if (expiresAt && expiresAt <= plan.now) {
    addDisposition(plan, schedule, first, last, count, "expired", coverage);

    return { additional: 0 };
  }

  if (policies.overlap === "skip" && deliveries.length) {
    addDisposition(plan, schedule, first, last, count, "skipped", coverage);

    return { additional: 0 };
  }

  const buffer = policies.overlap === "bufferLatest" && deliveries.length > 1 ? deliveries.find((delivery, index) => index > 0 && !delivery.frozenAt && delivery.definitionGeneration === schedule.definitionGeneration) : null;

  if (buffer) {
    addExpectation(plan, "deliveries", buffer.deliveryId, buffer);

    const representedCount = (BigInt(buffer.representedCount) + BigInt(count)).toString();
    const bufferedDelivery = {
      ...buffer, scheduledAt: last.scheduledAt, lastScheduledAt: last.scheduledAt, representedCount, expiresAt,
      deliveryRevision: increment(buffer.deliveryRevision),
      occurrenceCoverage: { ...buffer.occurrenceCoverage, lastOccurrenceId: last.occurrenceId, representedCount, coalescedCount: (BigInt(representedCount) - 1n).toString() },
      _lastSelection: last, _coverage: mergeCoverage(buffer._coverage, coverage),
    };

    addChange(plan, "deliveries", bufferedDelivery);
    deliveries.splice(deliveries.indexOf(buffer), 1, bufferedDelivery);

    return { additional: 0 };
  }

  if (instanceUnresolved >= instance.settings.maxUnresolvedDeliveries) return { additional: 0, blockReason: "instanceCapacity" };
  if (deliveries.length >= instance.settings.maxUnresolvedDeliveriesPerSchedule) return { additional: 0, blockReason: "scheduleCapacity" };

  const delivery = {
    deliveryId: createId(), position: nextPosition(plan, "deliveries"), queuePosition: nextPosition(plan, "queue"),
    scheduleId: schedule.scheduleId, definitionGeneration: schedule.definitionGeneration, deliveryRevision: "1", state: "waiting",
    scheduledAt: last.scheduledAt, firstScheduledAt: first.scheduledAt, lastScheduledAt: last.scheduledAt, representedCount: count,
    createdAt: plan.now, frozenAt: null, firstAttemptAt: null, attemptCount: "0", nextAttemptAt: plan.now, expiresAt,
    retryDeadlineAt: null, acceptanceBoundary: schedule.action.acceptanceBoundary, acceptedAt: null, uncertainEffect: false,
    blockReason: null, lastAttemptId: null, readyAttemptId: null, action: schedule.action, destination: schedule.definition.destination,
    payload: schedule.definition.payload, policies, occurrenceCoverage: { firstOccurrenceId: first.occurrenceId, lastOccurrenceId: last.occurrenceId, representedCount: count, coalescedCount: (BigInt(count) - 1n).toString() },
    acceptanceReceipt: null, retryCampaign: null, terminalAt: null, _firstSelection: first, _lastSelection: last, _coverage: coverage,
  };

  addChange(plan, "deliveries", delivery);
  deliveries.push(delivery);

  return { additional: 1 };
}

function addDisposition(plan, schedule, first, last, count, disposition, coverage = createCoverage(schedule.definition.time, first)) {
  const previous = plan.changes.dispositions?.at(-1);

  if (previous?.disposition === disposition) {
    previous._coverage = mergeCoverage(previous._coverage, coverage);
    previous.lastSelection = last;
    previous.representedCount = (BigInt(previous.representedCount) + BigInt(count)).toString();
    return;
  }

  addChange(plan, "dispositions", {
    dispositionId: createId(), position: nextPosition(plan, "dispositions"), scheduleId: schedule.scheduleId,
    definitionGeneration: schedule.definitionGeneration, firstSelection: first, lastSelection: last,
    representedCount: count, disposition, recordedAt: plan.now, _coverage: coverage,
  });
}
