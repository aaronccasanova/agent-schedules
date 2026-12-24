import { addChange, addTime, createError, increment } from "./common.mjs";
import { observeSchedule } from "./observations.mjs";
import { listSelections } from "./recurrence.mjs";
import { canonicalize, validateResource } from "./validation.mjs";

const failurePreviewLimit = 100;

export async function prepareRebind({ entry, schedule, action, store, instance, plan, runtime, preview }) {
  const destination = Object.hasOwn(entry, "destination") ? entry.destination : schedule.definition.destination;
  const changed = action.actionId !== schedule.action.actionId
    || action.actionRevision !== schedule.action.actionRevision
    || canonicalize(destination) !== canonicalize(schedule.definition.destination);
  const definition = { ...schedule.definition, action: entry.action, destination };
  const scope = {
    scheduleId: schedule.scheduleId, definitionGeneration: schedule.definitionGeneration, now: plan.now,
    // One more than the supplied set is enough to reject incomplete authorization.
    limit: Math.max(preview ? failurePreviewLimit : 0, entry.relinquishManualRetry.length) + 1,
  };
  const conflicts = [];
  let affectedFailures = [];
  let expiredFailures = [];

  if (changed) {
    // A binding change doesn't reinterpret an existing rule under new instance defaults.
    validateResource("ScheduleDefinitionInput", definition);
    if (action.replaySafety.mode === "deduplicated" && action.replaySafety.horizonMs !== null) addTime(plan.now, action.replaySafety.horizonMs);

    const observed = await store.getRebindState(scope);

    if (schedule.evaluation.rangeInProgress || schedule._coverageInProgress) conflicts.push("partialEvaluation");
    if (observed.hasUnresolvedDelivery) conflicts.push("unresolvedDelivery");
    if (observed.hasActiveAttempt) conflicts.push("activeAttempt");

    affectedFailures = observed.affectedFailures;

    if (preview) expiredFailures = await store.getExpiredFailures({ ...scope, limit: failurePreviewLimit + 1 });
    else (plan.rebindGuards ??= []).push({ scope, observed });
  }

  const authorizedRevisions = new Map(entry.relinquishManualRetry.map((failure) => [failure.deliveryId, failure.deliveryRevision]));

  if (authorizedRevisions.size !== affectedFailures.length
    || affectedFailures.some((failure) => authorizedRevisions.get(failure.deliveryId) !== failure.deliveryRevision)) {
    conflicts.push("manualRetryLoss");
  }

  const nextSchedule = changed ? {
    ...schedule, action, definition, updatedAt: plan.now,
    controlRevision: increment(schedule.controlRevision), definitionGeneration: increment(schedule.definitionGeneration),
  } : schedule;

  if (preview) {
    const selections = schedule.evaluation.rangeInProgress ? [] : listSelections(definition, {
      instanceId: instance.instanceId, scheduleId: schedule.scheduleId, definitionGeneration: nextSchedule.definitionGeneration,
      cutoffAt: schedule.effectiveAt, completedThrough: schedule.evaluation.completedThrough,
      count: 6, resolveZonedSelections: runtime.resolveZonedSelections,
    });
    const nextNominalAt = schedule.evaluation.rangeInProgress ? schedule.evaluation.nextNominalAt : selections[0]?.scheduledAt ?? null;

    return {
      kind: "rebind", asOf: plan.now, scheduleId: schedule.scheduleId, state: schedule.state, effectiveAt: schedule.effectiveAt, changed,
      previousAction: schedule.action, previousDestination: schedule.definition.destination, action, resolvedDefinition: definition,
      previousDefinitionGeneration: schedule.definitionGeneration, definitionGeneration: nextSchedule.definitionGeneration,
      completedThrough: schedule.evaluation.completedThrough, nextNominalAt,
      overdueSince: nextNominalAt && nextNominalAt <= plan.now ? nextNominalAt : null,
      moreOverdue: selections.length > 5 && selections[5].scheduledAt <= plan.now,
      occurrences: selections.slice(0, 5), exhausted: !nextNominalAt && !schedule.evaluation.rangeInProgress,
      affectedFailures: affectedFailures.slice(0, failurePreviewLimit), expiredFailures: expiredFailures.slice(0, failurePreviewLimit),
      moreFailures: affectedFailures.length > failurePreviewLimit || expiredFailures.length > failurePreviewLimit, conflicts,
    };
  }

  if (conflicts.length) throw createError("DELIVERY_STATE_CONFLICT", "Rebind requires review. Validate the document again before applying with a new request ID.", { conflicts });

  if (changed) addChange(plan, "schedules", nextSchedule);

  return {
    schedule: await observeSchedule(store, nextSchedule),
    rebinding: { scheduleId: schedule.scheduleId, changed, relinquishedManualRetry: entry.relinquishManualRetry },
  };
}
