export function buildEnvelope(overrides = {}) {
  const now = new Date().toISOString();

  return {
    format: "agent-schedules/delivery",
    instanceId: "local",
    scheduleId: "brief",
    definitionGeneration: "2",
    deliveryId: "delivery-1",
    attemptId: "attempt-1",
    attemptNumber: "1",
    actionId: "publish",
    actionRevision: "4",
    scheduledAt: now,
    firstScheduledAt: now,
    lastScheduledAt: now,
    representedCount: "1",
    occurrenceCoverage: { firstOccurrenceId: "o-first", lastOccurrenceId: "o-first", representedCount: "1", coalescedCount: "0" },
    destination: { receiver: "briefs" },
    payload: { value: "test" },
    acceptanceBoundary: "durablePublication",
    firstAttemptAt: now,
    expiresAt: null,
    replaySafetyDeadlineAt: null,
    attemptDeadlineAt: new Date(Date.now() + 5_000).toISOString(),
    ...overrides,
  };
}

export function buildContext(overrides = {}) {
  return {
    signal: new AbortController().signal,
    now: Date.now,
    monotonicNow: () => performance.now(),
    admittedMonotonicAt: performance.now(),
    attemptTimeoutMs: 5_000,
    ...overrides,
  };
}

export function buildActionResult(envelope, overrides = {}) {
  return {
    format: "agent-schedules/action-result",
    deliveryId: envelope.deliveryId,
    outcome: "accepted",
    effect: "accepted",
    receipt: {
      deliveryId: envelope.deliveryId,
      acceptanceBoundary: envelope.acceptanceBoundary,
      receiverId: "briefs",
      receiptId: "published-1",
      acceptedAt: "2026-12-23T04:00:00-05:00",
    },
    ...overrides,
  };
}
