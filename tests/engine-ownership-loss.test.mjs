import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";
import * as timers from "node:timers/promises";

import { createError } from "../packages/core/src/common.mjs";
import { createScheduler } from "../packages/core/src/index.mjs";
import { defaultsSettings } from "../packages/core/src/schema.mjs";
import { validateResource, validateResult } from "../packages/core/src/validation.mjs";
import { createSqliteStore, openSqliteStore, storageFormat } from "../packages/storage-sqlite/src/index.mjs";

const startedAt = "2026-12-16T12:00:00.000Z";
const expiresAt = "2026-12-16T12:00:10.000Z";

test.test("a missed renewal identifies the matching expired lease even after release", async (context) => {
  const fixture = await createFixture(context);
  const engine = await fixture.scheduler.startEngine(fixture.store);
  const result = await engine.completion;
  const status = await fixture.scheduler.execute("getEngineStatus", {}, fixture.store);

  assertOwnershipLoss(result, engine.started.data);
  assert.deepEqual(result.error.details.ownershipLoss, {
    operation: "renewLease", reason: "leaseExpired", checkedAt: expiresAt,
    observedOwnerId: engine.started.data.ownerId, observedOwnerEpoch: "1", leaseExpiresAt: expiresAt,
  });
  assert.equal(status.data.status, "stopped");
  assert.equal(status.data.ownerId, null);
  assert.equal(status.data.ownerEpoch, "1");
});

for (const reuseOwnerId of [false, true]) {
  test.test(`a successor with ${reuseOwnerId ? "the same" : "a different"} owner ID is identified by its new epoch`, async (context) => {
    const fixture = await createFixture(context);
    const successor = await openSqliteStore({ databaseFilePath: fixture.databaseFilePath });
    const store = Object.create(fixture.store);

    context.after(() => successor.close());
    store.renewLease = async (owner, now) => {
      await successor.acquireLease({ ownerId: reuseOwnerId ? owner.ownerId : "successor", now });

      return fixture.store.renewLease(owner, now);
    };

    const engine = await fixture.scheduler.startEngine(store);
    const result = await engine.completion;
    const lease = await successor.getLease();

    assertOwnershipLoss(result, engine.started.data);
    assert.equal(lease.ownerEpoch, "2");
    assert.equal(lease.ownerId, reuseOwnerId ? engine.started.data.ownerId : "successor");
    assert.deepEqual(result.error.details.ownershipLoss, {
      operation: "renewLease", reason: "ownerChanged", checkedAt: expiresAt,
      observedOwnerId: lease.ownerId, observedOwnerEpoch: "2", leaseExpiresAt: lease.leaseExpiresAt,
    });
  });
}

test.test("an absent owner with the same epoch cannot prove expiry or takeover", async (context) => {
  const fixture = await createFixture(context);
  const store = Object.create(fixture.store);

  store.renewLease = async (owner, now) => {
    await fixture.store.releaseLease(owner);

    return fixture.store.renewLease(owner, now);
  };

  const engine = await fixture.scheduler.startEngine(store);
  const result = await engine.completion;

  assertOwnershipLoss(result, engine.started.data);
  assert.deepEqual(result.error.details.ownershipLoss, {
    operation: "renewLease", reason: "unknown", checkedAt: expiresAt,
    observedOwnerId: null, observedOwnerEpoch: "1", leaseExpiresAt: null,
  });
});

test.test("a takeover during cleanup cannot change a prior expiry observation", async (context) => {
  const fixture = await createFixture(context);
  const store = Object.create(fixture.store);

  store.releaseLease = async (owner) => {
    await fixture.store.acquireLease({ ownerId: "successor", now: expiresAt });
    await fixture.store.releaseLease(owner);
    throw new Error("Injected release fault.");
  };

  const engine = await fixture.scheduler.startEngine(store);
  const result = await engine.completion;

  assertOwnershipLoss(result, engine.started.data);
  assert.equal(result.error.details.ownershipLoss.reason, "leaseExpired");
  assert.equal(result.error.details.ownershipLoss.observedOwnerEpoch, "1");
  assert.equal((await fixture.store.getLease()).ownerEpoch, "2");
});

test.test("failure of a later status read cannot mask the rejected renewal", async (context) => {
  const fixture = await createFixture(context);
  const store = Object.create(fixture.store);
  let released = false;

  store.releaseLease = async (owner) => {
    released = await fixture.store.releaseLease(owner);

    return released;
  };
  store.getInstance = async () => {
    if (released) throw new Error("Injected final read failure.");

    return fixture.store.getInstance();
  };

  const engine = await fixture.scheduler.startEngine(store);
  const result = await engine.completion;

  assertOwnershipLoss(result, engine.started.data);
  assert.equal(result.error.details.ownershipLoss.reason, "leaseExpired");
  assert.equal(released, true);
});

for (const malformed of [false, true]) {
  test.test(`${malformed ? "oversized" : "missing"} observation leaves the cause explicitly unknown`, async (context) => {
    const fixture = await createFixture(context);
    const store = Object.create(fixture.store);

    store.renewLease = async () => {
      const error = createError("ENGINE_BUSY", "Ownership could not be confirmed.", {}, true);

      if (malformed) {
        error.ownershipObservation = {
          operation: "renewLease", checkedAt: expiresAt, leaseExpiresAt: expiresAt,
          observedOwnerId: "successor", observedOwnerEpoch: "9".repeat(8192),
        };
      }

      throw error;
    };

    const engine = await fixture.scheduler.startEngine(store);
    const result = await engine.completion;

    assertOwnershipLoss(result, engine.started.data);
    assert.deepEqual(result.error.details.ownershipLoss, {
      operation: null, reason: "unknown", checkedAt: null,
      observedOwnerId: null, observedOwnerEpoch: null, leaseExpiresAt: null,
    });
  });
}

for (const observationBytes of [2048, 2049, 2054]) {
  test.test(`the final classified renewal observation respects its bound at ${observationBytes} bytes`, async (context) => {
    const fixture = await createFixture(context);
    const store = Object.create(fixture.store);
    const observation = {
      operation: "renewLease", checkedAt: expiresAt, leaseExpiresAt: expiresAt,
      observedOwnerId: "successor", observedOwnerEpoch: "",
    };
    const fixedBytes = Buffer.byteLength(JSON.stringify({ ...observation, reason: "ownerChanged" }));

    observation.observedOwnerEpoch = "9".repeat(observationBytes - fixedBytes);

    // Normalizing the short timestamp adds four bytes. Classifying the reason adds five.
    if (observationBytes === 2054) observation.checkedAt = expiresAt.replace(".000Z", "Z");

    assert.ok(Buffer.byteLength(JSON.stringify({ ...observation, reason: "unknown" })) <= 2048);
    store.renewLease = async () => {
      const error = createError("ENGINE_BUSY", "Ownership could not be confirmed.", {}, true);

      error.ownershipObservation = observation;
      throw error;
    };

    const engine = await fixture.scheduler.startEngine(store);
    const result = await engine.completion;

    assertOwnershipLoss(result, engine.started.data);

    if (observationBytes === 2048) {
      assert.deepEqual(result.error.details.ownershipLoss, { ...observation, reason: "ownerChanged" });
      return;
    }

    assert.equal(result.error.details.ownershipLoss.reason, "unknown");
    assert.equal(result.error.details.ownershipLoss.observedOwnerEpoch, null);
  });
}

test.test("ownership diagnostics preserve opaque details for other failures", () => {
  for (const details of [null, ["evidence"], { statusOperation: "getEngineStatus" }]) {
    validateResource("Error", { code: "STORAGE_UNAVAILABLE", outcome: "unknown", retryable: true, message: "Unavailable.", details });
  }
});

test.test("refusal to acquire a live lease remains a startup error", async (context) => {
  const fixture = await createFixture(context);

  await fixture.store.acquireLease({ ownerId: "existing", now: startedAt });

  const result = await fixture.scheduler.execute("stepEngine", {}, fixture.store);

  assert.equal(result.error.code, "ENGINE_BUSY");
  assert.equal(result.error.outcome, "noEffect");
  assert.equal(result.error.details.startupPhase, "acquisition");
  assert.equal(result.error.details.ownershipLoss, undefined);
});

test.test("an adapter's own busy error supplies no evidence of engine ownership loss", async (context) => {
  const fixture = await createFixture(context, {
    wait: () => timers.setImmediate(),
    async adapter() {
      throw createError("ENGINE_BUSY", "Injected private adapter diagnostic.");
    },
  });

  await createDueSchedule(fixture);

  const result = await fixture.scheduler.execute("stepEngine", {}, fixture.store);

  assert.equal(result.ok, true);
  assert.equal(result.data.attemptsSettled, 1);
  assert.equal(result.data.uncertainAttemptIds.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /private adapter/);

  const attempt = await fixture.store.getRecord("attempts", result.data.uncertainAttemptIds[0]);

  assert.equal(attempt.code, "ADAPTER_FAILURE");
  assert.equal(attempt.effect, "possible");
});

for (const operation of ["checkInvocation", "settlement", "fallback settlement"]) {
  test.test(`a rejected ${operation} fails the step and preserves the pending attempt for recovery`, async (context) => {
    let invocationCount = 0;
    const fixture = await createFixture(context, {
      wait: () => timers.setImmediate(),
      async adapter() {
        invocationCount += 1;

        if (operation === "fallback settlement") throw new Error("Injected adapter fault.");

        return { outcome: "accepted", effect: "accepted" };
      },
    });
    const store = Object.create(fixture.store);

    await createDueSchedule(fixture);

    if (operation === "checkInvocation") {
      store.checkInvocation = (input) => fixture.store.checkInvocation({ ...input, now: expiresAt });
    } else {
      store.settleAttempt = (plan) => fixture.store.settleAttempt({ ...plan, now: expiresAt });
    }

    const result = await fixture.scheduler.execute("stepEngine", {}, store);
    const attempts = await fixture.store.getActiveAttempts();

    assert.equal(result.ok, false);
    validateResult("stepEngine", result);
    assert.equal(result.error.code, "ENGINE_BUSY");
    assert.equal(result.error.outcome, "unknown");
    assert.equal(result.error.details.ownershipLoss.operation, operation === "checkInvocation" ? operation : "settlement");
    assert.equal(result.error.details.ownershipLoss.reason, "leaseExpired");
    assert.equal(attempts.length, 1);
    assert.deepEqual(result.error.details.uncertainAttemptIds, [attempts[0].attemptId]);
    assert.equal(invocationCount, operation === "checkInvocation" ? 0 : 1);

    const recovered = await fixture.scheduler.execute("stepEngine", {}, fixture.store);

    assert.equal(recovered.ok, true);
    assert.equal(recovered.data.attemptsStarted, 0);
    assert.equal(recovered.data.attemptsSettled, 1);
    assert.equal((await fixture.store.getRecord("deliveries", attempts[0].deliveryId)).state, "held");
  });
}

for (const pendingOperation of ["admitAttempt", "checkInvocation"]) {
  test.test(`ownership loss during a second ${pendingOperation} prevents the next external invocation`, { timeout: 3000 }, async (context) => {
    const secondOperation = Promise.withResolvers();
    const invocations = [];
    const fixture = await createFixture(context, {
      wait: () => timers.setImmediate(),
      async adapter(config, envelope) {
        invocations.push(envelope.attemptId);
        await secondOperation.promise;

        return { outcome: "accepted", effect: "accepted" };
      },
    });

    await createDueSchedule(fixture);

    const secondSchedule = await fixture.scheduler.execute("createSchedule", {
      requestId: "create-second", scheduleId: "second", definition: {
        time: { kind: "at", at: startedAt }, action: { actionId: "action" }, destination: {}, payload: {},
      },
    }, fixture.store);

    assert.equal(secondSchedule.ok, true);

    // Materialize both obligations before dispatch so they share one scan and check time.
    const materializer = Object.create(fixture.store);

    materializer.getEligibleDeliveries = async () => [];

    const prepared = await fixture.scheduler.execute("stepEngine", {}, materializer);

    assert.equal(prepared.data.engine.unresolvedDeliveryCount, 2);

    const store = Object.create(fixture.store);
    let callCount = 0;

    store.settleAttempt = (plan) => fixture.store.settleAttempt({ ...plan, now: expiresAt });
    store[pendingOperation] = async (input) => {
      const result = await fixture.store[pendingOperation](input);

      callCount += 1;

      if (callCount === 2) {
        secondOperation.resolve();
        await timers.setImmediate();
      }

      return result;
    };

    const result = await fixture.scheduler.execute("stepEngine", { maxAttempts: 2 }, store);
    const attempts = await fixture.store.getActiveAttempts();

    assert.equal(result.error.details.ownershipLoss.operation, "settlement");
    assert.equal(result.error.details.ownershipLoss.reason, "leaseExpired");
    assert.equal(invocations.length, 1);
    assert.equal(attempts.length, 2);
    assert.deepEqual(result.error.details.uncertainAttemptIds.toSorted(), attempts.map((attempt) => attempt.attemptId).toSorted());

    const recovered = await fixture.scheduler.execute("stepEngine", {}, fixture.store);

    assert.equal(recovered.data.attemptsSettled, 2);
    assert.equal(recovered.data.attemptsStarted, 0);
    assert.equal(invocations.length, 1);
  });
}

function assertOwnershipLoss(result, started) {
  assert.equal(result.ok, false);
  validateResult("runEngine", result);
  validateResource("OwnershipLoss", result.error.details.ownershipLoss);
  assert.equal(result.error.code, "ENGINE_BUSY");
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.acquisitionOutcome, "committed");
  assert.equal(result.error.details.expectedOwnerId, started.ownerId);
  assert.equal(result.error.details.expectedOwnerEpoch, started.ownerEpoch);
  assert.equal(result.error.details.statusOperation, "getEngineStatus");
  assert.equal(result.error.details.startupPhase, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(result.error.details)) <= 8192);
}

async function createFixture(context, options = {}) {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-ownership-"));
  const databaseFilePath = path.join(temporaryDirPath, "instance.sqlite");
  const instance = {
    instanceId: "ownership", storageFormat, storageDriver: "sqlite", createdAt: startedAt,
    controlRevision: "1", historyId: "ownership-history", settings: { ...defaultsSettings },
  };
  const store = await createSqliteStore({ databaseFilePath, instance });

  context.after(async () => {
    await store.close();
    fs.rmSync(temporaryDirPath, { recursive: true, force: true });
  });

  let elapsedMs = 0;
  const scheduler = createScheduler({
    clock: { now: () => Date.parse(startedAt) + elapsedMs, monotonicNow: () => elapsedMs },
    async wait(milliseconds) {
      if (milliseconds !== 250) elapsedMs += 10_000;
    },
    ...options,
  });

  return { databaseFilePath, store, scheduler };
}

async function createDueSchedule(fixture) {
  const action = await fixture.scheduler.execute("createAction", {
    requestId: "create-action", actionId: "action", config: {
      kind: "command", executableFilePath: process.execPath, arguments: [], workingDirPath: os.tmpdir(),
      acceptanceBoundary: "commandCompleted", replaySafety: { mode: "unproven" },
    },
  }, fixture.store);
  const schedule = await fixture.scheduler.execute("createSchedule", {
    requestId: "create-schedule", scheduleId: "schedule", definition: {
      time: { kind: "at", at: startedAt }, action: { actionId: "action" }, destination: {}, payload: {},
    },
  }, fixture.store);

  assert.equal(action.ok, true, JSON.stringify(action.error));
  assert.equal(schedule.ok, true, JSON.stringify(schedule.error));
}
