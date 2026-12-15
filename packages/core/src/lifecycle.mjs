import { addTime, deliveryStates, increment } from "./common.mjs";

export function getReplaySafetyDeadline(delivery) {
  const replaySafety = delivery.action.replaySafety;

  if (!delivery.firstAttemptAt || replaySafety.mode !== "deduplicated" || replaySafety.horizonMs === null) return null;

  return addTime(delivery.firstAttemptAt, replaySafety.horizonMs);
}

export function canReplay(delivery, now) {
  if (!delivery.uncertainEffect) return true;
  if (delivery.policies.retry.uncertainRetry === "always" || delivery.retryCampaign?.allowPossibleDuplicate) return true;
  if (delivery.action.replaySafety.mode === "repeatSafe") return true;
  if (delivery.action.replaySafety.mode !== "deduplicated") return false;

  const replaySafetyDeadlineAt = getReplaySafetyDeadline(delivery);

  return replaySafetyDeadlineAt === null || now < replaySafetyDeadlineAt;
}

export function getEffectiveMaxAttempts(delivery) {
  return delivery.retryCampaign?.effectiveMaxAttempts ?? delivery.policies.retry.maxAttempts;
}

export function getTerminalGate(delivery, schedule, now, { admission = false } = {}) {
  if (delivery.state === "canceled" || schedule.state === "canceled" || schedule.definitionGeneration !== delivery.definitionGeneration) return { state: "canceled", reason: "canceled" };
  if (delivery.state === "expired" || (delivery.expiresAt && now >= delivery.expiresAt)) return { state: "expired", reason: "maximumLateness" };
  if (delivery.retryDeadlineAt && now >= delivery.retryDeadlineAt) return { state: "failed", reason: "retryDuration" };

  const maxAttempts = getEffectiveMaxAttempts(delivery);

  if (admission && maxAttempts !== null && BigInt(delivery.attemptCount) >= BigInt(maxAttempts)) return { state: "failed", reason: "maxAttempts" };

  return null;
}

export function transitionDelivery(delivery, state, now, blockReason = null) {
  return { ...delivery, state, blockReason, terminalAt: ["accepted", "expired", "failed", "canceled"].includes(state) ? now : null, deliveryRevision: increment(delivery.deliveryRevision) };
}

export function settleDelivery(delivery, schedule, attempt, evidence, now, random) {
  const settledAttempt = {
    ...attempt, startedAt: evidence.startedAt ?? attempt.startedAt, settledAt: now,
    outcome: evidence.outcome, effect: evidence.effect, code: evidence.code ?? null,
    diagnostic: evidence.diagnostic ?? "", diagnosticTruncated: evidence.diagnosticTruncated ?? false,
    receipt: evidence.receipt ?? null, staleResult: false,
  };
  const nextDelivery = {
    ...delivery, deliveryRevision: increment(delivery.deliveryRevision),
    uncertainEffect: delivery.uncertainEffect || evidence.effect === "possible",
    acceptanceReceipt: evidence.receipt ?? delivery.acceptanceReceipt,
    _manualReady: false,
  };
  const terminalGate = getTerminalGate(nextDelivery, schedule, now);

  if (terminalGate) return { delivery: { ...transitionDelivery(nextDelivery, terminalGate.state, now, terminalGate.reason), deliveryRevision: nextDelivery.deliveryRevision }, attempt: settledAttempt };
  if (["accepted", "failed"].includes(delivery.state)) return { delivery: nextDelivery, attempt: settledAttempt };

  if (evidence.outcome === "accepted") {
    nextDelivery.state = "accepted";
    nextDelivery.acceptedAt = now;
    nextDelivery.terminalAt = now;
    nextDelivery.blockReason = null;
  } else if (evidence.outcome === "blocked") {
    nextDelivery.state = "blocked";
    nextDelivery.blockReason = evidence.code ?? "configuration";
  } else if (evidence.outcome === "permanentRejection") {
    nextDelivery.state = "failed";
    nextDelivery.terminalAt = now;
    nextDelivery.blockReason = evidence.code ?? "permanentRejection";
  } else if (evidence.outcome === "canceledBeforeInvocation") {
    nextDelivery.state = "waiting";
    nextDelivery.nextAttemptAt = now;
  } else {
    const budgetGate = getTerminalGate(nextDelivery, schedule, now, { admission: true });
    const mustHold = nextDelivery.uncertainEffect && (nextDelivery.policies.retry.uncertainRetry === "hold" || !canReplay(nextDelivery, now));

    if (budgetGate) {
      nextDelivery.state = budgetGate.state;
      nextDelivery.blockReason = budgetGate.reason;
      nextDelivery.terminalAt = now;
    } else if (mustHold) {
      nextDelivery.state = "held";
      nextDelivery.blockReason = "uncertainEffect";
    } else {
      const exponent = Math.min(Number(BigInt(nextDelivery.attemptCount) - 1n), 52);
      const backoff = Math.min(nextDelivery.policies.retry.maxBackoffMs, nextDelivery.policies.retry.initialBackoffMs * 2 ** Math.max(0, exponent));

      nextDelivery.state = "retrying";
      nextDelivery.nextAttemptAt = addTime(now, Math.floor(backoff * (0.5 + random() * 0.5)));
      nextDelivery.blockReason = null;
    }
  }

  return { delivery: nextDelivery, attempt: settledAttempt };
}

export function buildDeliveryCounts(deliveries) {
  return Object.fromEntries(deliveryStates.map((state) => [state, deliveries.filter((delivery) => delivery.state === state).length]));
}
