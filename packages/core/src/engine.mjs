import { getMissingBinding, snapshotRegistrations } from "./actions.mjs";
import { addChange, addExpectation, addTime, addUncertainAttempts, buildResult, buildStoreCleanupFailure, createError, createId, createPlan, getNow, increment, nextPosition, unresolvedStates } from "./common.mjs";
import { evaluateSchedule, refreshCalendarSchedule } from "./evaluation.mjs";
import { canReplay, getReplaySafetyDeadline, getTerminalGate, settleDelivery, transitionDelivery } from "./lifecycle.mjs";
import { buildEngineStatus, observeEngine } from "./observations.mjs";
import { resourceSchemas } from "./schema.mjs";
import { validateResource } from "./validation.mjs";

// Keep a hard process bound even across successive bounded steps using a broken registration.
const pendingCalls = new Set();
const abandonedByFunction = new WeakMap();

export async function startEngineSession(store, runtime, { maximumAttempts = Infinity, deadlineAt = Infinity, step = false, onClose } = {}) {
  const ownerId = createId();
  const registrations = runtime.registrations ?? snapshotRegistrations();
  const capabilities = {
    handlers: new Set(Object.keys(registrations.handlers)),
    credentialProviders: new Set(Object.keys(registrations.credentialProviders)),
  };
  let owner;
  let heartbeatAt;

  try {
    heartbeatAt = runtime.clock.monotonicNow();
    owner = await store.acquireLease({ ownerId, now: getNow(runtime.clock), includeMetrics: !step, capabilities });
  } catch (error) {
    throw createEngineFailure(error, { ownerId, ownerEpoch: null }, "acquisition");
  }

  const { instanceId, lastHeartbeatAt, refreshUpperPosition, metrics } = owner;
  const started = step ? null : buildResult("getEngineStatus", {}, instanceId, lastHeartbeatAt, buildEngineStatus(owner, metrics, lastHeartbeatAt));
  const active = new Map();
  const uncertainAttemptIds = new Set();
  let bindingDigest = owner.bindingDigest;
  let released = false;
  let failure = null;
  let stopRequested = false;
  let attemptsStarted = 0;
  let attemptsSettled = 0;
  let stoppedReason = "stopped";
  let recoveryPosition = "0";
  let dispatchPosition = owner.lastDeliveryPosition ?? "0";
  let dispatchWrapped = dispatchPosition === "0";
  const dispatchStartingPosition = dispatchPosition;
  let dispatchWrapUpperPosition = dispatchPosition;
  let refreshPosition = owner.lastCalendarRefreshPosition ?? "0";
  const refreshStartingPosition = refreshPosition;
  let refreshWrapped = refreshPosition === "0";
  let refreshComplete = false;
  let stopDeadline = Infinity;

  const completion = completeEngine();

  return {
    started,
    completion,
    stop() {
      if (!stopRequested) {
        stopRequested = true;
        stopDeadline = runtime.clock.monotonicNow() + 5000;
      }

      return completion;
    },
  };

  async function completeEngine() {
    let result;

    try {
      result = await runLoop();
    } catch (error) {
      try { await onClose?.(); } catch {}

      throw failure ?? createEngineFailure(error, owner);
    }

    try {
      await onClose?.();
    } catch {
      if (result.ok) return buildStoreCleanupFailure(result);
    }

    return result;
  }

  async function runLoop() {
    try {
      while (!failure) {
        const now = getNow(runtime.clock);
        const monotonicNow = runtime.clock.monotonicNow();

        if (monotonicNow - heartbeatAt >= 2000) {
          await store.renewLease(owner, now);
          heartbeatAt = monotonicNow;
        }

        if (monotonicNow >= deadlineAt) {
          stopRequested = true;
          stopDeadline = monotonicNow;
          stoppedReason = "deadline";
        }

        if (stopRequested && (!active.size || monotonicNow >= stopDeadline)) break;

        const instance = await store.getInstance();

        await recoverAttempts(now);
        recoveryPosition = await reconcileDeliveries(store, instance, owner, runtime, now, recoveryPosition);

        let progressed = false;

        if (!stopRequested && attemptsStarted < maximumAttempts) {
          if (!refreshComplete) {
            let refreshSchedules = await store.getCalendarSchedules({ afterPosition: refreshPosition, upperPosition: refreshUpperPosition, limit: 1 });

            if (!refreshSchedules.length && !refreshWrapped) {
              refreshPosition = "0";
              refreshWrapped = true;
              refreshSchedules = await store.getCalendarSchedules({ afterPosition: refreshPosition, upperPosition: refreshUpperPosition, limit: 1 });
            }

            const schedule = refreshSchedules[0];

            if (!schedule || (refreshWrapped && refreshStartingPosition !== "0" && BigInt(schedule.position) > BigInt(refreshStartingPosition))) {
              refreshComplete = true;
            } else {
              const refresh = await refreshCalendarSchedule(store, schedule, instance, owner, runtime, now);

              if (refresh.committed) refreshPosition = schedule.position;
            }

            progressed = !refreshComplete;
          }

          const lease = await store.getLease();
          if (lease.bindingsDirty) await reportChanges(now);

          const schedules = await store.getDueSchedules({ now, afterPosition: lease.lastSchedulePosition, limit: 1 });

          if (schedules[0]) {
            const evaluation = await evaluateScheduleSafely(store, schedules[0], instance, owner, runtime, now);

            progressed ||= evaluation.committed && evaluation.progressed && !evaluation.capacityBlocked;

            if (evaluation.materializedQueuePosition && BigInt(evaluation.materializedQueuePosition) > BigInt(dispatchWrapUpperPosition)) {
              dispatchWrapUpperPosition = evaluation.materializedQueuePosition;
            }
          }

          let eligible = await store.getEligibleDeliveries({ now, afterQueuePosition: dispatchPosition, limit: instance.settings.admissionBatchSize });

          if (!eligible.length && !dispatchWrapped) {
            dispatchPosition = "0";
            dispatchWrapped = true;
            eligible = await store.getEligibleDeliveries({ now, afterQueuePosition: dispatchPosition, limit: instance.settings.admissionBatchSize });
          }

          let scanned = 0;

          for (const delivery of eligible) {
            if (failure || attemptsStarted >= maximumAttempts || active.size >= instance.settings.maxActiveAttempts) break;

            if (step && dispatchWrapped && dispatchStartingPosition !== "0" && BigInt(delivery.queuePosition) > BigInt(dispatchWrapUpperPosition)) break;

            dispatchPosition = delivery.queuePosition;
            scanned += 1;

            const admission = await prepareAdmission(store, delivery, instance, owner, registrations, getNow(runtime.clock));

            if (failure || stopRequested) break;
            if (!admission) continue;

            // Reserve before awaiting the claim so simultaneous instances cannot overrun the process bound.
            const reservation = reserveHostCall(admission.action.config, registrations);

            if (!reservation) continue;

            const admittedMonotonicAt = runtime.clock.monotonicNow();
            let admissionCommit;

            try {
              admissionCommit = await store.admitAttempt(admission.plan);
            } finally {
              if (!admissionCommit?.committed || failure) releaseHostCall(reservation);
            }

            if (!admissionCommit.committed) continue;

            // A concurrent settlement can lose ownership while this claim is committing.
            if (failure) {
              uncertainAttemptIds.add(admission.attempt.attemptId);
              break;
            }

            attemptsStarted += 1;
            progressed = true;

            const controller = new AbortController();
            const invocation = { controller, reservation, admittedMonotonicAt, promise: null };

            active.set(admission.attempt.attemptId, invocation);
            invocation.promise = invokeDelivery(admission, invocation).finally(() => {
              releaseHostCall(reservation);
              active.delete(admission.attempt.attemptId);
            });
          }

          if (failure) break;
          if (scanned) await store.advanceDispatchCursor(owner, now, dispatchPosition);
          if (scanned === instance.settings.admissionBatchSize || (step && !dispatchWrapped && scanned > 0)) progressed = true;

          if (!step && scanned < instance.settings.admissionBatchSize) {
            dispatchPosition = "0";
            dispatchWrapped = false;
          }
        }

        if (step && !active.size && (!progressed || attemptsStarted >= maximumAttempts)) {
          stoppedReason = attemptsStarted >= maximumAttempts ? "attemptLimit" : "noDueWork";
          break;
        }

        await runtime.wait(progressed ? 0 : 25);
      }
    } catch (error) {
      failure ??= createEngineFailure(error, owner);
    } finally {
      for (const [attemptId, invocation] of active) {
        uncertainAttemptIds.add(attemptId);
        abandonInvocation(invocation);
      }

      // Aborting a command normally resolves promptly. Unknown adapters cannot block shutdown forever.
      try {
        await Promise.race([Promise.allSettled([...active.values()].map((invocation) => invocation.promise)), runtime.wait(250)]);
      } catch (error) {
        failure ??= createEngineFailure(error, owner);
      }

      released = true;
      try { await store.releaseLease(owner); } catch {}
    }

    const now = getNow(runtime.clock);
    const operation = step ? "stepEngine" : "runEngine";

    if (failure) {
      if (failure.code === "ENGINE_BUSY" && uncertainAttemptIds.size) {
        addUncertainAttempts(failure.details, [...uncertainAttemptIds]);
      }

      return buildResult(operation, {}, instanceId, now, null, failure);
    }

    const instance = await store.getInstance();
    const engine = await observeEngine(store, now);
    const data = step ? {
      attemptsStarted, attemptsSettled, uncertainAttemptIds: [...uncertainAttemptIds],
      remainingDue: engine.unevaluatedScheduleCount > 0 || engine.unresolvedDeliveryCount > 0,
      nextEvaluationAt: engine.nextEvaluationAt, stoppedReason, engine,
    } : { engine, uncertainAttemptIds: [...uncertainAttemptIds] };

    return buildResult(operation, {}, instance.instanceId, now, data);
  }

  async function reportChanges(now) {
    const report = await store.refreshBindings(owner, now, capabilities);

    if (bindingDigest === report.bindingDigest) return;

    bindingDigest = report.bindingDigest;
    if (!runtime.onSkippedBindingsChange) return;

    const observation = {
      ownerId, ownerEpoch: owner.ownerEpoch, skippedBindings: report.skippedBindings,
      skippedBindingCount: report.skippedBindingCount,
    };

    // The observer may call stop(). Never await completion from the engine loop itself.
    try { Promise.resolve(runtime.onSkippedBindingsChange(observation)).catch(() => {}); } catch {}
  }

  async function recoverAttempts(now) {
    const attempts = await store.getActiveAttempts();

    for (const attempt of attempts) {
      const invocation = active.get(attempt.attemptId);
      const delivery = await store.getRecord("deliveries", attempt.deliveryId);
      const elapsed = invocation && runtime.clock.monotonicNow() - invocation.admittedMonotonicAt >= delivery.policies.retry.attemptTimeoutMs;

      if (attempt.ownerEpoch === owner.ownerEpoch && attempt.deadlineAt > now && !elapsed) continue;

      if (invocation) {
        abandonInvocation(invocation);
        active.delete(attempt.attemptId);
      }
      if (step) uncertainAttemptIds.add(attempt.attemptId);

      if (await settleEvidence(store, owner, attempt.attemptId, { outcome: "uncertain", effect: "possible", code: "RECOVERY_UNCERTAIN", diagnostic: "The invocation has no timely confirmed settlement.", receipt: null }, runtime, now)) attemptsSettled += 1;
    }
  }

  async function invokeDelivery(admission, invocation) {
    let invokingAdapter = false;

    try {
      const mayInvoke = await store.checkInvocation({ owner, attemptId: admission.attempt.attemptId, now: getNow(runtime.clock) });

      if (failure || invocation.controller.signal.aborted) {
        uncertainAttemptIds.add(admission.attempt.attemptId);
        return;
      }

      let evidence;

      if (!mayInvoke) {
        evidence = { outcome: "canceledBeforeInvocation", effect: "none", startedAt: null, code: "ADMISSION_INVALIDATED", diagnostic: "Invocation was prevented by a final state check." };
      } else {
        runtime.fault?.("invocation:beforeEffect");
        invokingAdapter = true;
        evidence = await runtime.adapter(admission.action.config, admission.envelope, {
          signal: invocation.controller.signal, now: runtime.clock.now, monotonicNow: runtime.clock.monotonicNow,
          attemptTimeoutMs: admission.delivery.policies.retry.attemptTimeoutMs, admittedMonotonicAt: invocation.admittedMonotonicAt,
          replaySafetyDeadlineAt: admission.attempt._replaySafetyDeadlineAt,
          async checkInvocation() {
            if (released || failure || invocation.controller.signal.aborted) return false;

            try {
              return await store.checkInvocation({ owner, attemptId: admission.attempt.attemptId, now: getNow(runtime.clock) });
            } catch (error) {
              recordOwnershipLoss(error, admission.attempt.attemptId);
              return false;
            }
          },
        });
        invokingAdapter = false;
        if (released || failure) return;
        if (!resourceSchemas.Attempt.properties.outcome.anyOf[0].enum.includes(evidence.outcome)) {
          evidence = { outcome: "uncertain", effect: "possible", code: "INVALID_ACTION_OUTCOME" };
        }
        runtime.fault?.("invocation:afterEffect");
      }

      const now = getNow(runtime.clock);
      const elapsed = runtime.clock.monotonicNow() - invocation.admittedMonotonicAt >= admission.delivery.policies.retry.attemptTimeoutMs;

      if ((now >= admission.attempt.deadlineAt || elapsed) && evidence.outcome !== "canceledBeforeInvocation") {
        evidence = { ...evidence, outcome: "uncertain", effect: "possible", code: "ATTEMPT_DEADLINE", diagnostic: "The invocation result was observed after its deadline." };
      }

      if (step && evidence.outcome === "uncertain") uncertainAttemptIds.add(admission.attempt.attemptId);
      if (await settleEvidence(store, owner, admission.attempt.attemptId, evidence, runtime, now)) attemptsSettled += 1;
    } catch (error) {
      if (released) return;
      if (step) uncertainAttemptIds.add(admission.attempt.attemptId);

      if (!invokingAdapter && recordOwnershipLoss(error, admission.attempt.attemptId)) return;

      try {
        const evidence = { outcome: "uncertain", effect: "possible", code: "ADAPTER_FAILURE", diagnostic: "Invocation did not produce a confirmed result." };

        if (await settleEvidence(store, owner, admission.attempt.attemptId, evidence, runtime, getNow(runtime.clock))) attemptsSettled += 1;
      } catch (settlementError) {
        recordOwnershipLoss(settlementError, admission.attempt.attemptId);
      }
    }
  }

  function recordOwnershipLoss(error, attemptId) {
    if (error?.code !== "ENGINE_BUSY") return false;

    uncertainAttemptIds.add(attemptId);
    failure ??= createEngineFailure(error, owner);

    return true;
  }
}

function reserveHostCall(config, registrations) {
  const callback = config.kind === "handler" ? registrations.handlers[config.name]
    : config.kind === "http" && config.credentialRef ? registrations.credentialProviders[config.credentialRef] : null;

  if (!callback) return {};
  if (pendingCalls.size >= 256 || abandonedByFunction.get(callback) >= 8) return null;

  const reservation = { callback, abandoned: false };

  pendingCalls.add(reservation);

  return reservation;
}

function abandonInvocation(invocation) {
  const reservation = invocation.reservation;

  if (reservation.callback && !reservation.abandoned) {
    reservation.abandoned = true;
    abandonedByFunction.set(reservation.callback, (abandonedByFunction.get(reservation.callback) ?? 0) + 1);
  }

  invocation.controller.abort();
}

function releaseHostCall(reservation) {
  if (!pendingCalls.delete(reservation) || !reservation.abandoned) return;

  abandonedByFunction.set(reservation.callback, abandonedByFunction.get(reservation.callback) - 1);
}

function createEngineFailure(error, owner, startupPhase) {
  const hasKnownErrorCode = resourceSchemas.Error.properties.code.enum.includes(error?.code);
  const acquisitionOutcome = owner.ownerEpoch !== null ? "committed"
    : hasKnownErrorCode && error.outcome === "noEffect" ? "notCommitted" : "unknown";
  const ownershipLost = !startupPhase && error?.code === "ENGINE_BUSY";
  const details = {
    ...(hasKnownErrorCode && !ownershipLost ? error.details : {}),
    ...(startupPhase ? { startupPhase } : {}),
    acquisitionOutcome, expectedOwnerId: owner.ownerId, expectedOwnerEpoch: owner.ownerEpoch,
    statusOperation: "getEngineStatus",
  };

  if (ownershipLost) details.ownershipLoss = getOwnershipLoss(error, owner);

  return createError(
    hasKnownErrorCode ? error.code : "INTERNAL_ERROR",
    hasKnownErrorCode ? String(error.message).slice(0, 1024) : "Engine operation failed.",
    details,
    hasKnownErrorCode ? error.retryable ?? false : false,
    acquisitionOutcome === "notCommitted" ? "noEffect" : "unknown",
  );
}

function getOwnershipLoss(error, owner) {
  try {
    const ownershipLoss = validateResource("OwnershipLoss", { ...error.ownershipObservation, reason: "unknown" }, { normalize: true });

    if (ownershipLoss.observedOwnerEpoch !== null && BigInt(ownershipLoss.observedOwnerEpoch) > BigInt(owner.ownerEpoch)) {
      ownershipLoss.reason = "ownerChanged";
    } else if (ownershipLoss.observedOwnerId === owner.ownerId && ownershipLoss.observedOwnerEpoch === owner.ownerEpoch
      && ownershipLoss.leaseExpiresAt && ownershipLoss.checkedAt && ownershipLoss.leaseExpiresAt <= ownershipLoss.checkedAt) {
      ownershipLoss.reason = "leaseExpired";
    }

    // UTC normalization and the classified reason can increase the serialized size.
    return validateResource("OwnershipLoss", ownershipLoss);
  } catch {
    return {
      reason: "unknown", operation: null, checkedAt: null,
      observedOwnerId: null, observedOwnerEpoch: null, leaseExpiresAt: null,
    };
  }
}

async function reconcileDeliveries(store, instance, owner, runtime, now, afterPosition) {
  let deliveries = await store.getRecoveryDeliveries({ afterPosition, limit: instance.settings.admissionBatchSize });

  if (!deliveries.length && afterPosition !== "0") deliveries = await store.getRecoveryDeliveries({ limit: instance.settings.admissionBatchSize });

  for (const delivery of deliveries) {
    const schedule = await store.getRecord("schedules", delivery.scheduleId);

    if (schedule.state === "paused") continue;

    const terminalGate = getTerminalGate(delivery, schedule, now, { admission: delivery.state !== "inFlight" });
    const mustHold = delivery.state !== "inFlight" && (!canReplay(delivery, now)
      || (delivery.uncertainEffect && delivery.policies.retry.uncertainRetry === "hold" && !delivery._manualReady));

    if (!terminalGate && !mustHold) continue;
    if (!terminalGate && delivery.state === "held" && delivery.blockReason === "uncertainEffect") continue;

    const counters = await store.getCounters();
    const plan = createPlan(await store.getInstance(), counters, now);

    plan.owner = owner;
    addExpectation(plan, "deliveries", delivery.deliveryId, delivery);
    addExpectation(plan, "schedules", schedule.scheduleId, schedule);
    const nextDelivery = transitionDelivery(delivery, terminalGate?.state ?? "held", now, terminalGate?.reason ?? "uncertainEffect");

    if (terminalGate && delivery.state === "inFlight" && !delivery.uncertainEffect) {
      nextDelivery.uncertainEffect = true;
      nextDelivery._pendingEffectAttemptId = delivery.lastAttemptId;
    }

    addChange(plan, "deliveries", nextDelivery);
    await store.reconcileDeliveries(plan);
  }

  return deliveries.at(-1)?.position ?? "0";
}

async function prepareAdmission(store, delivery, instance, owner, registrations, now) {
  const schedule = await store.getRecord("schedules", delivery.scheduleId);

  if (!schedule || schedule.state !== "enabled" || schedule.definitionGeneration !== delivery.definitionGeneration) return null;
  if (getTerminalGate(delivery, schedule, now, { admission: true })) return null;
  if (!canReplay(delivery, now) || (delivery.uncertainEffect && delivery.policies.retry.uncertainRetry === "hold" && !delivery._manualReady)) return null;

  const unresolved = await store.getScheduleDeliveries(schedule.scheduleId, { unresolvedOnly: true, limit: instance.settings.maxUnresolvedDeliveriesPerSchedule + 1 });

  if (delivery.policies.overlap !== "allow" && unresolved[0]?.deliveryId !== delivery.deliveryId) return null;

  const counters = await store.getCounters();
  const plan = createPlan(instance, counters, now);

  plan.owner = owner;
  addExpectation(plan, "schedules", schedule.scheduleId, schedule);
  addExpectation(plan, "deliveries", delivery.deliveryId, delivery);

  const action = await store.getRecord("actions", `${delivery.action.actionId}@${delivery.action.actionRevision}`);
  if (getMissingBinding(action.config, registrations)) return null;

  const firstAttemptAt = delivery.firstAttemptAt ?? now;
  const nextDelivery = {
    ...delivery, state: "inFlight", readyAttemptId: null, deliveryRevision: increment(delivery.deliveryRevision), frozenAt: delivery.frozenAt ?? now,
    firstAttemptAt, attemptCount: increment(delivery.attemptCount), lastAttemptId: createId(), blockReason: null,
    retryDeadlineAt: delivery.retryDeadlineAt ?? (delivery.policies.retry.retryDurationMs === null ? null : addTime(firstAttemptAt, delivery.policies.retry.retryDurationMs)),
    _manualReady: false,
  };
  const attempt = {
    attemptId: nextDelivery.lastAttemptId, position: nextPosition(plan, "attempts"), deliveryId: delivery.deliveryId,
    _scheduleId: delivery.scheduleId, attemptNumber: nextDelivery.attemptCount, ownerEpoch: owner.ownerEpoch,
    admittedAt: now, startedAt: null, deadlineAt: addTime(now, delivery.policies.retry.attemptTimeoutMs), settledAt: null,
    outcome: null, effect: "none", code: null, diagnostic: "", diagnosticTruncated: false, receipt: null, staleResult: false,
    _replaySafetyDeadlineAt: (delivery.uncertainEffect || delivery._effectAccepted)
      && delivery.policies.retry.uncertainRetry !== "always" && !delivery.retryCampaign?.allowPossibleDuplicate
      ? getReplaySafetyDeadline(nextDelivery) : null,
  };
  const envelope = buildCommandEnvelope(instance, nextDelivery, attempt);

  if (action.config.kind !== "command") envelope.format = "agent-schedules/delivery";

  addChange(plan, "deliveries", nextDelivery);
  addChange(plan, "attempts", attempt);

  return { plan, delivery: nextDelivery, attempt, action, envelope };
}

export function buildCommandEnvelope(instance, delivery, attempt) {
  return {
    format: "agent-schedules/command", instanceId: instance.instanceId, scheduleId: delivery.scheduleId,
    definitionGeneration: delivery.definitionGeneration, deliveryId: delivery.deliveryId, attemptId: attempt.attemptId,
    attemptNumber: attempt.attemptNumber, actionId: delivery.action.actionId, actionRevision: delivery.action.actionRevision,
    scheduledAt: delivery.scheduledAt, firstScheduledAt: delivery.firstScheduledAt, lastScheduledAt: delivery.lastScheduledAt,
    representedCount: delivery.representedCount, occurrenceCoverage: delivery.occurrenceCoverage,
    destination: delivery.destination, payload: delivery.payload, acceptanceBoundary: delivery.acceptanceBoundary,
    firstAttemptAt: delivery.firstAttemptAt, expiresAt: delivery.expiresAt, replaySafetyDeadlineAt: getReplaySafetyDeadline(delivery),
    attemptDeadlineAt: attempt.deadlineAt,
  };
}

async function settleEvidence(store, owner, attemptId, evidence, runtime, now) {
  for (let retry = 0; retry < 20; retry += 1) {
    const attempt = await store.getRecord("attempts", attemptId);

    if (!attempt) return false;
    if (attempt.settledAt) {
      if (!evidence.receipt && evidence.effect !== "accepted") return false;

      const delivery = await store.getRecord("deliveries", attempt.deliveryId);

      if (!delivery) return false;

      const instance = await store.getInstance();
      const plan = createPlan(instance, await store.getCounters(), now);

      plan.owner = owner;
      addExpectation(plan, "attempts", attemptId, attempt);
      addExpectation(plan, "deliveries", delivery.deliveryId, delivery);
      addChange(plan, "attempts", {
        ...attempt, staleResult: true, receipt: evidence.receipt ?? attempt.receipt,
        effect: evidence.effect === "accepted" ? "accepted" : attempt.effect,
        _lateEvidence: [...(attempt._lateEvidence ?? []), { ...evidence, observedAt: now }].slice(-2),
      });
      addChange(plan, "deliveries", {
        ...delivery, acceptanceReceipt: evidence.receipt ?? delivery.acceptanceReceipt,
        _effectAccepted: delivery._effectAccepted || evidence.effect === "accepted",
        deliveryRevision: increment(delivery.deliveryRevision),
      });

      const commit = await store.settleAttempt(plan);

      if (commit.committed) return false;

      continue;
    }

    const delivery = await store.getRecord("deliveries", attempt.deliveryId);
    const schedule = await store.getRecord("schedules", delivery.scheduleId);
    const instance = await store.getInstance();
    const counters = await store.getCounters();
    const plan = createPlan(instance, counters, now);

    plan.owner = owner;
    addExpectation(plan, "attempts", attemptId, attempt);
    addExpectation(plan, "deliveries", delivery.deliveryId, delivery);
    addExpectation(plan, "schedules", schedule.scheduleId, schedule);

    const settlement = settleDelivery(delivery, schedule, attempt, evidence, now, runtime.random);

    addChange(plan, "attempts", settlement.attempt);
    addChange(plan, "deliveries", settlement.delivery);

    const commit = await store.settleAttempt(plan);

    if (commit.committed) return true;

    await runtime.yield();
  }

  throw createError("STORAGE_UNAVAILABLE", "Attempt settlement remained contended.", {}, true, "unknown");
}

async function evaluateScheduleSafely(store, schedule, instance, owner, runtime, now) {
  try {
    return await evaluateSchedule(store, schedule, instance, owner, runtime, now);
  } catch (error) {
    if (!["INVALID_INPUT", "LIMIT_EXCEEDED", "CAPABILITY_UNSUPPORTED"].includes(error.code)) throw error;

    const plan = createPlan(instance, await store.getCounters(), now);

    plan.owner = owner;
    plan.reconciliation = { lastSchedulePosition: schedule.position };
    addExpectation(plan, "schedules", schedule.scheduleId, schedule);
    addChange(plan, "schedules", {
      ...schedule,
      evaluation: { ...schedule.evaluation, blockReason: "configurationBlocked" },
      _evaluationFailure: { code: error.code, message: error.message, observedAt: now },
    });

    return { ...await store.commitEvaluation(plan), progressed: false, capacityBlocked: true };
  }
}
