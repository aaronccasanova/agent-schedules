import * as assert from "node:assert/strict";
import * as test from "node:test";

import { canReplay, getReplaySafetyDeadline, getTerminalGate, settleDelivery } from "../src/lifecycle.mjs";

const now = "2026-12-15T10:00:00.000Z";
const later = "2026-12-15T10:00:01.000Z";
const schedule = { state: "enabled", definitionGeneration: "1" };
const attempt = { attemptId: "attempt", startedAt: now };

for (const state of ["canceled", "expired"]) {
  test.test(`late acceptance keeps ${state} disposition and effect evidence`, () => {
    const delivery = createDelivery({ state });
    const settlement = settleDelivery(delivery, schedule, attempt, { outcome: "accepted", effect: "accepted", receipt: { receiptId: "receipt" } }, later, () => 0);

    assert.equal(settlement.delivery.state, state);
    assert.equal(settlement.attempt.effect, "accepted");
    assert.equal(settlement.delivery.acceptanceReceipt.receiptId, "receipt");
  });
}

test.test("final permitted attempt accepts before its duration deadline", () => {
  const delivery = createDelivery({ policies: { retry: { maxAttempts: 1 } }, attemptCount: "1", retryDeadlineAt: later });

  assert.equal(getTerminalGate(delivery, schedule, now, { admission: true }).state, "failed");
  assert.equal(settleDelivery(delivery, schedule, attempt, { outcome: "accepted", effect: "accepted" }, now, () => 0).delivery.state, "accepted");
  assert.equal(settleDelivery(delivery, schedule, attempt, { outcome: "accepted", effect: "accepted" }, later, () => 0).delivery.state, "failed");
});

test.test("expiry precedes retry duration and neither deadline is extended by a receipt", () => {
  const delivery = createDelivery({ expiresAt: later, retryDeadlineAt: later });
  const settlement = settleDelivery(delivery, schedule, attempt, { outcome: "accepted", effect: "accepted" }, later, () => 0);

  assert.equal(settlement.delivery.state, "expired");
  assert.equal(settlement.delivery.expiresAt, later);
});

test.test("no-effect failure cannot erase inherited uncertainty", () => {
  const delivery = createDelivery({ uncertainEffect: true, action: { replaySafety: { mode: "unproven" } } });
  const settlement = settleDelivery(delivery, schedule, attempt, { outcome: "retryableFailure", effect: "none" }, now, () => 0);

  assert.equal(settlement.delivery.uncertainEffect, true);
  assert.equal(settlement.delivery.state, "held");
});

test.test("hold policy retains repeat-safe uncertainty after a deliberate invocation", () => {
  const delivery = createDelivery({ policies: { retry: { uncertainRetry: "hold" } }, retryCampaign: { allowPossibleDuplicate: true }, _manualReady: true });
  const settlement = settleDelivery(delivery, schedule, attempt, { outcome: "uncertain", effect: "possible" }, now, () => 0);

  assert.equal(settlement.delivery.state, "held");
  assert.equal(settlement.delivery._manualReady, false);
});

test.test("finite deduplication uses the original first attempt and excludes exact horizon", () => {
  const delivery = createDelivery({ firstAttemptAt: now, uncertainEffect: true, action: { replaySafety: { mode: "deduplicated", horizonMs: 1000 } } });

  assert.equal(getReplaySafetyDeadline(delivery), later);
  assert.equal(canReplay(delivery, now), true);
  assert.equal(canReplay(delivery, later), false);
  assert.equal(canReplay({ ...delivery, retryCampaign: { allowPossibleDuplicate: true } }, later), true);
});

test.test("seeded exponential backoff applies jitter after the cap", () => {
  const delivery = createDelivery({ attemptCount: "12", policies: { retry: { initialBackoffMs: 1000, maxBackoffMs: 300000 } } });
  const settlement = settleDelivery(delivery, schedule, attempt, { outcome: "retryableFailure", effect: "none" }, now, () => 0);

  assert.equal(settlement.delivery.nextAttemptAt, "2026-12-15T10:02:30.000Z");
});

function createDelivery(overrides = {}) {
  const defaultRetry = { maxAttempts: null, uncertainRetry: "ifSafe", initialBackoffMs: 1000, maxBackoffMs: 300000 };

  return {
    state: "inFlight", definitionGeneration: "1", deliveryRevision: "1", attemptCount: "1",
    firstAttemptAt: now, expiresAt: null, retryDeadlineAt: null, uncertainEffect: false,
    acceptanceReceipt: null, action: { replaySafety: { mode: "repeatSafe" } }, retryCampaign: null,
    ...overrides, policies: { retry: { ...defaultRetry, ...overrides.policies?.retry } },
  };
}
