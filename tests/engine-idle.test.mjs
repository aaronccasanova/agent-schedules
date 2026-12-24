import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";
import * as timers from "node:timers/promises";
import * as util from "node:util";

import { createScheduler } from "../packages/core/src/index.mjs";
import { openSqliteStore } from "../packages/storage-sqlite/src/index.mjs";

const accepted = { outcome: "accepted", effect: "accepted" };
const executeFile = util.promisify(childProcess.execFile);

test.test("idle renewal, prompt cross-process schedule pickup, and interruptible stop", { timeout: 8000 }, async (context) => {
  const fixture = await createFixture(context);
  const effects = [];
  const engine = await fixture.start({ adapter: () => { effects.push(Date.now()); return accepted; } });

  await waitUntil(async () => (await fixture.store.getLease()).lastHeartbeatAt !== engine.started.data.lastHeartbeatAt);

  const lease = await fixture.store.getLease();
  const renewalMs = Date.parse(lease.lastHeartbeatAt) - Date.parse(engine.started.data.lastHeartbeatAt);

  assert.equal(Date.parse(lease.leaseExpiresAt) - Date.parse(lease.lastHeartbeatAt), 10000);
  assert.ok(renewalMs >= 1990 && renewalMs < 2600, String(renewalMs));

  const pickupMs = [];

  for (let index = 0; index < 3; index += 1) {
    await timers.setTimeout(25);

    const schedule = fixture.buildSchedule(`remote-${index}`);
    const source = `
      import { execute } from ${JSON.stringify(new URL("../packages/core/src/index.mjs", import.meta.url).href)};
      const result = await execute("createSchedule", JSON.parse(process.argv[1]), { instanceManifestFilePath: process.argv[2] });
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      console.log(Date.parse(result.recordedAt));
    `;
    const execution = await executeFile(process.execPath, ["--input-type=module", "-e", source, JSON.stringify(schedule), fixture.manifestFilePath]);

    await waitUntil(() => effects.length > index);
    pickupMs.push(effects[index] - Number(execution.stdout));
  }

  await timers.setTimeout(30);

  const stoppingAt = performance.now();
  const completion = await engine.stop();
  const stopMs = performance.now() - stoppingAt;

  context.diagnostic(JSON.stringify({ renewalMs, pickupMs, stopMs }));

  assert.equal(completion.ok, true, JSON.stringify(completion.error));
  assert.ok(stopMs < 250);
  assert.ok(pickupMs.every((milliseconds) => milliseconds >= 0 && milliseconds < 500));
});

test.test("cross-process delivery ready interrupts long backoff while an ordinary wake preserves it", { timeout: 5000 }, async (context) => {
  const fixture = await createFixture(context);
  const invocations = [];
  const idleSignals = [];

  await fixture.createSchedule("reminder", { policies: { retry: { initialBackoffMs: 60000 } } });

  const engine = await fixture.start({
    random: () => 1,
    adapter(config, envelope) {
      invocations.push({ envelope, invokedAt: Date.now() });

      return invocations.length === 1 ? { outcome: "busy", effect: "none" } : accepted;
    },
    wait(milliseconds, signal) {
      if (milliseconds > 0 && signal) idleSignals.push(signal);

      return timers.setTimeout(milliseconds, undefined, { signal });
    },
  });

  await waitUntil(() => idleSignals.length > 0);

  const refused = (await fixture.call("listDeliveries", { states: ["retrying"] })).items[0];
  const query = { deliveryId: refused.deliveryId };

  assert.equal(refused.lastAttemptId, invocations[0].envelope.attemptId);
  assert.ok(Date.parse(refused.nextAttemptAt) - Date.now() > 50000);

  await runCli(["schedule", "metadata"], {
    requestId: "rename", scheduleId: "reminder", expectedControlRevision: "1", metadata: { label: "renamed" },
  });
  await waitUntil(() => idleSignals.length > 1);

  // The owner actually woke and rescanned the queue before returning to sleep.
  assert.equal(idleSignals[0].aborted, true);
  assert.equal(invocations.length, 1);
  assert.equal((await fixture.call("getDelivery", query)).nextAttemptAt, refused.nextAttemptAt);

  const waiting = idleSignals.at(-1);
  const readiness = await runCli(["delivery", "ready"], {
    requestId: "ready", ...query, attemptId: refused.lastAttemptId,
  });

  await waitUntil(() => invocations.length > 1);
  await engine.stop();

  const pickupMs = invocations[1].invokedAt - Date.parse(readiness.recordedAt);

  context.diagnostic(JSON.stringify({ readinessPickupMs: pickupMs }));
  assert.equal(waiting.aborted, true);
  assert.equal(readiness.data.nextAttemptAt, refused.nextAttemptAt);
  assert.ok(pickupMs >= 0 && pickupMs < 500);
  assert.equal(invocations.length, 2);
  assert.equal(invocations[1].envelope.deliveryId, refused.deliveryId);
  assert.notEqual(invocations[1].envelope.attemptId, refused.lastAttemptId);
  assert.equal((await fixture.call("getDelivery", query)).state, "accepted");

  async function runCli(command, input) {
    const execution = await executeFile(process.execPath, [
      path.resolve(import.meta.dirname, "../packages/cli/src/index.mjs"), ...command,
      "--instance", fixture.manifestFilePath, "--input", JSON.stringify(input),
    ]);
    const result = JSON.parse(execution.stdout);

    assert.equal(result.ok, true, JSON.stringify(result.error));

    return result;
  }
});

test.test("a missed notice is repaired by periodic reconciliation", { timeout: 4000 }, async (context) => {
  const fixture = await createFixture(context);
  const idle = Promise.withResolvers();
  const invoked = Promise.withResolvers();
  const unwatchedStore = Object.create(fixture.store);

  unwatchedStore.watchChanges = undefined;

  await fixture.start({
    adapter: () => { invoked.resolve(performance.now()); return accepted; },
    wait(milliseconds, signal) {
      if (milliseconds > 0) idle.resolve(performance.now());

      return timers.setTimeout(milliseconds, undefined, { signal });
    },
  }, unwatchedStore);

  const idleAt = await idle.promise;

  await fixture.createSchedule("missed");

  const fallbackMs = (await invoked.promise) - idleAt;

  context.diagnostic(JSON.stringify({ fallbackMs }));
  assert.ok(fallbackMs >= 900 && fallbackMs < 1800);
});

test.test("a management commit between the last read and the timer stays latched", { timeout: 3000 }, async (context) => {
  const fixture = await createFixture(context);
  const racingStore = Object.create(fixture.store);
  const invoked = Promise.withResolvers();
  let created = false;
  let slept = false;

  racingStore.getNextEvaluationAt = async (now) => {
    const nextEvaluationAt = await fixture.store.getNextEvaluationAt(now);

    if (created) return nextEvaluationAt;

    created = true;
    await fixture.createSchedule("racing");

    return nextEvaluationAt;
  };

  await fixture.start({
    adapter: () => { invoked.resolve(slept); return accepted; },
    wait(milliseconds, signal) {
      if (milliseconds > 0) slept = true;

      return timers.setTimeout(milliseconds, undefined, { signal });
    },
  }, racingStore);

  assert.equal(await invoked.promise, false);
});

test.test("local settlement wakes a waiting owner when its only slot opens", { timeout: 3000 }, async (context) => {
  const fixture = await createFixture(context, { maxActiveAttempts: 1 });
  const first = Promise.withResolvers();
  const idle = Promise.withResolvers();
  const second = Promise.withResolvers();

  await fixture.createSchedule("first");
  await fixture.createSchedule("second");
  await fixture.start({
    adapter(config, envelope) {
      if (envelope.scheduleId === "first") return first.promise;

      second.resolve(performance.now());

      return accepted;
    },
    wait(milliseconds, signal) {
      if (milliseconds > 0) idle.resolve();

      return timers.setTimeout(milliseconds, undefined, { signal });
    },
  });

  await idle.promise;

  const settledAt = performance.now();

  first.resolve(accepted);
  assert.ok((await second.promise) - settledAt < 250);
});

test.test("full skipped pages drain once, a step returns, and healthy work wakes the foreground owner", { timeout: 4000 }, async (context) => {
  const fixture = await createFixture(context, { admissionBatchSize: 2 });
  const materializer = Object.create(fixture.store);
  const idle = Promise.withResolvers();
  const healthy = Promise.withResolvers();
  let candidateReads = 0;

  materializer.getEligibleDeliveries = async () => [];

  for (let index = 0; index < 4; index += 1) await fixture.createSchedule(`paused-${index}`);

  const prepared = await createScheduler().execute("stepEngine", {}, materializer);

  assert.equal(prepared.data.engine.unresolvedDeliveryCount, 4);

  for (let index = 0; index < 4; index += 1) {
    await fixture.call("pauseSchedule", { scheduleId: `paused-${index}`, requestId: `pause-${index}`, expectedControlRevision: "1" });
  }

  const step = await createScheduler({
    wait(milliseconds) {
      assert.equal(milliseconds, 0);

      return timers.setImmediate();
    },
  }).execute("stepEngine", {}, fixture.store);

  assert.equal(step.ok, true, JSON.stringify(step.error));
  assert.equal(step.data.attemptsStarted, 0);
  assert.equal(step.data.stoppedReason, "noDueWork");

  const observedStore = Object.create(fixture.store);

  observedStore.getEligibleDeliveries = (selection) => {
    candidateReads += 1;

    return fixture.store.getEligibleDeliveries(selection);
  };

  await fixture.start({
    adapter(config, envelope) { healthy.resolve(envelope.scheduleId); return accepted; },
    wait(milliseconds, signal) {
      if (milliseconds > 0) idle.resolve(candidateReads);

      return timers.setTimeout(milliseconds, undefined, { signal });
    },
  }, observedStore);

  const initialReads = await idle.promise;

  assert.ok(initialReads >= 2 && initialReads <= 6);
  await timers.setTimeout(100);
  assert.equal(candidateReads, initialReads);

  await fixture.createSchedule("healthy");

  assert.equal(await healthy.promise, "healthy");
});

for (const connection of ["same", "separate"]) {
  test.test(`a cached paused queue notices an unsignaled resume during evaluation on the ${connection} connection`, { timeout: 3000 }, async (context) => {
    const fixture = await createFixture(context, { admissionBatchSize: 1 });
    const baseTime = Date.now();
    let elapsedMs = 0;
    const clock = { now: () => baseTime + elapsedMs, monotonicNow: () => elapsedMs };
    const scheduler = createScheduler({ clock, random: () => 1, adapter: () => ({ outcome: "busy", effect: "none" }) });
    const materializer = Object.create(fixture.store);
    const time = { kind: "at", at: new Date(baseTime).toISOString() };

    materializer.getEligibleDeliveries = async () => [];
    await fixture.createSchedule("first", { time });
    await fixture.createSchedule("target", { time, policies: { maximumLatenessMs: 2250 } });

    const prepared = await scheduler.execute("stepEngine", {}, materializer);

    assert.equal(prepared.data.engine.unresolvedDeliveryCount, 2);
    for (const scheduleId of ["first", "target"]) {
      await fixture.call("pauseSchedule", { requestId: `pause-${scheduleId}`, scheduleId, expectedControlRevision: "1" });
    }

    // A live sibling in backoff should not force repeated paused queue scans.
    await fixture.createSchedule("later", { time, policies: { retry: { initialBackoffMs: 60000 } } });
    const deferred = await scheduler.execute("stepEngine", {}, fixture.store);

    assert.equal(deferred.data.attemptsSettled, 1);

    const observedStore = Object.create(fixture.store);
    const client = connection === "same" ? fixture.store : { instanceManifestFilePath: fixture.manifestFilePath };
    const candidateReads = [];
    const effects = [];
    const done = Promise.withResolvers();
    let resumed = false;

    observedStore.watchChanges = undefined;
    observedStore.getEligibleDeliveries = (selection) => {
      candidateReads.push(elapsedMs);

      return fixture.store.getEligibleDeliveries(selection);
    };
    observedStore.getDueSchedules = async (selection) => {
      const dueSchedules = await fixture.store.getDueSchedules(selection);

      if (resumed || elapsedMs < 2000) return dueSchedules;

      resumed = true;
      const resume = await scheduler.execute("resumeSchedule", {
        requestId: "resume", scheduleId: "target", expectedControlRevision: "2",
      }, client);

      assert.ok(resume.ok, JSON.stringify(resume.error));

      return dueSchedules;
    };

    const engine = await fixture.start({
      clock,
      adapter(config, envelope) {
        effects.push({ scheduleId: envelope.scheduleId, elapsedMs });
        done.resolve();

        return accepted;
      },
      async wait(milliseconds) {
        if (elapsedMs >= 3000) done.resolve();
        else elapsedMs += milliseconds;

        await timers.setImmediate();
      },
    }, observedStore);

    await Promise.race([done.promise, engine.completion]);
    const completion = await engine.stop();

    assert.ok(completion.ok, JSON.stringify(completion.error));
    assert.ok(candidateReads.includes(0));
    assert.ok(!candidateReads.includes(1000));
    assert.deepEqual(effects, [{ scheduleId: "target", elapsedMs: 2000 }]);
  });
}

test.test("deferred retries reuse a complete recovery sweep across renewal until fallback", { timeout: 3000 }, async (context) => {
  const fixture = await createFixture(context, { admissionBatchSize: 2 });
  const baseTime = Date.now();
  const observedStore = Object.create(fixture.store);
  const recoveryPages = [];
  const invocations = [];
  const done = Promise.withResolvers();
  let elapsedMs = 0;
  const clock = { now: () => baseTime + elapsedMs, monotonicNow: () => elapsedMs };

  for (let index = 0; index < 4; index += 1) {
    await fixture.createSchedule(`later-${index}`, {
      time: { kind: "at", at: new Date(baseTime).toISOString() }, policies: { retry: { initialBackoffMs: 4500 } },
    });
  }

  const scheduler = createScheduler({ clock, random: () => 1, adapter: () => ({ outcome: "busy", effect: "none" }) });
  const prepared = await scheduler.execute("stepEngine", { maxAttempts: 4 }, fixture.store);

  assert.equal(prepared.data.attemptsSettled, 4);

  observedStore.getRecoveryDeliveries = (selection) => {
    recoveryPages.push({ elapsedMs, position: selection.afterPosition });

    return fixture.store.getRecoveryDeliveries(selection);
  };

  const engine = await fixture.start({
    clock,
    adapter() {
      invocations.push(elapsedMs);
      if (invocations.length === 4) done.resolve();

      return accepted;
    },
    async wait(milliseconds) {
      elapsedMs += milliseconds;
      await timers.setImmediate();
    },
  }, observedStore);

  await done.promise;
  const completion = await engine.stop();

  assert.ok(completion.ok, JSON.stringify(completion.error));
  assert.deepEqual(recoveryPages.slice(0, 4), [
    { elapsedMs: 0, position: "0" }, { elapsedMs: 0, position: "2" }, { elapsedMs: 0, position: "4" },
    { elapsedMs: 4500, position: "0" },
  ]);
  assert.deepEqual(invocations, [4500, 4500, 4500, 4500]);
});

for (const connection of ["same", "separate"]) {
  test.test(`a missed resume on the ${connection} connection invalidates a sweep already past that schedule`, { timeout: 3000 }, async (context) => {
    const fixture = await createFixture(context, { admissionBatchSize: 1 });
    const baseTime = Date.now();
    let elapsedMs = 0;
    const clock = { now: () => baseTime + elapsedMs, monotonicNow: () => elapsedMs };
    const scheduler = createScheduler({ clock, random: () => 1, adapter: () => ({ outcome: "busy", effect: "none" }) });

    await fixture.createSchedule("paused", {
      time: { kind: "at", at: new Date(baseTime).toISOString() },
      policies: { maximumLatenessMs: 50, retry: { initialBackoffMs: 60000 } },
    });
    const prepared = await scheduler.execute("stepEngine", {}, fixture.store);

    assert.equal(prepared.data.attemptsSettled, 1);
    await fixture.call("pauseSchedule", { requestId: "pause", scheduleId: "paused", expectedControlRevision: "1" });
    elapsedMs = 100;

    const racingStore = Object.create(fixture.store);
    const client = connection === "same" ? fixture.store : { instanceManifestFilePath: fixture.manifestFilePath };
    const done = Promise.withResolvers();
    let resumed = false;

    racingStore.watchChanges = undefined;
    racingStore.getRecoveryDeliveries = async (selection) => {
      if (!resumed && selection.afterPosition === "1") {
        resumed = true;

        const resume = await scheduler.execute("resumeSchedule", {
          requestId: "resume", scheduleId: "paused", expectedControlRevision: "2",
        }, client);

        assert.ok(resume.ok, JSON.stringify(resume.error));
      }

      return fixture.store.getRecoveryDeliveries(selection);
    };

    const engine = await fixture.start({
      clock,
      adapter: () => assert.fail("An expired delivery cannot be invoked"),
      async wait(milliseconds) {
        if (elapsedMs >= 1100 && milliseconds > 0) done.resolve();
        else elapsedMs += milliseconds;

        await timers.setImmediate();
      },
    }, racingStore);

    await done.promise;
    const completion = await engine.stop();

    assert.ok(completion.ok, JSON.stringify(completion.error));
    assert.ok(resumed);
    assert.equal((await fixture.call("listDeliveries", {})).items[0].state, "expired");
    assert.equal((await fixture.call("listAttempts", {})).items.length, 1);
  });
}

test.test("due time, retry backoff, and dispatch pacing remain separate deadlines", { timeout: 3000 }, async (context) => {
  const fixture = await createFixture(context, { dispatchesPerSecond: 1 });
  const baseTime = Date.now();
  const effects = [];
  const waits = [];
  const done = Promise.withResolvers();
  let elapsedMs = 0;
  let interrupted = false;

  await fixture.createSchedule("paced", {
    time: { kind: "at", at: new Date(baseTime + 40).toISOString() },
    policies: { retry: { initialBackoffMs: 300 } },
  });

  const engine = await fixture.start({
    clock: { now: () => baseTime + elapsedMs, monotonicNow: () => elapsedMs },
    random: () => 1,
    adapter() {
      effects.push(elapsedMs);
      if (effects.length === 1) return { outcome: "uncertain", effect: "possible" };

      done.resolve();

      return accepted;
    },
    async wait(milliseconds) {
      if (milliseconds > 0) waits.push(milliseconds);

      if (milliseconds === 300 && !interrupted) {
        interrupted = true;
        elapsedMs += 50;
        await fixture.call("updateScheduleMetadata", {
          requestId: "edit", scheduleId: "paced", expectedControlRevision: "1", metadata: { label: "changed" },
        });
      } else {
        elapsedMs += milliseconds;
      }

      await timers.setImmediate();
    },
  });

  await done.promise;
  await engine.stop();

  assert.deepEqual(effects, [40, 1040]);
  assert.deepEqual(waits.slice(0, 4), [40, 300, 250, 700]);
});

test.test("expiry and retry duration behind a full recovery page interrupt long backoff", { timeout: 3000 }, async (context) => {
  const fixture = await createFixture(context, { admissionBatchSize: 1 });
  const baseTime = Date.now();
  const done = Promise.withResolvers();
  const waits = [];
  let elapsedMs = 0;

  for (const [scheduleId, policies] of [
    ["backoff", {}],
    ["duration", { retry: { retryDurationMs: 120 } }],
    ["late", { maximumLatenessMs: 170 }],
  ]) {
    await fixture.createSchedule(scheduleId, {
      time: { kind: "at", at: new Date(baseTime).toISOString() }, policies,
    });
  }

  const engine = await fixture.start({
    clock: { now: () => baseTime + elapsedMs, monotonicNow: () => elapsedMs },
    random: () => 1,
    adapter: () => ({ outcome: "uncertain", effect: "possible" }),
    async wait(milliseconds) {
      if (milliseconds > 0) waits.push(milliseconds);

      if (elapsedMs >= 170 && milliseconds > 0) done.resolve();
      else elapsedMs += milliseconds;

      await timers.setImmediate();
    },
  });

  await done.promise;
  await engine.stop();

  const deliveries = await fixture.call("listDeliveries", {});

  assert.deepEqual(waits.slice(0, 2), [120, 50]);
  assert.deepEqual(deliveries.items.map((delivery) => delivery.state), ["retrying", "failed", "expired"]);
});

for (const clockSource of ["utc", "monotonic"]) {
  test.test(`an active attempt wakes for its ${clockSource} deadline when the other clock stands still`, { timeout: 3000 }, async (context) => {
    const fixture = await createFixture(context);
    const baseTime = Date.now();
    const waits = [];
    let elapsedMs = 0;

    await fixture.createSchedule("slow", { policies: { retry: { attemptTimeoutMs: 90 } } });

    const scheduler = createScheduler({
      clock: {
        now: () => baseTime + (clockSource === "utc" ? elapsedMs : 0),
        monotonicNow: () => clockSource === "monotonic" ? elapsedMs : 0,
      },
      adapter(config, envelope, { signal }) {
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ outcome: "uncertain", effect: "possible" }), { once: true });
        });
      },
      async wait(milliseconds) {
        if (milliseconds > 0) waits.push(milliseconds);

        elapsedMs += milliseconds;
        await timers.setImmediate();
      },
    });
    const step = await scheduler.execute("stepEngine", {}, fixture.store);

    assert.equal(step.ok, true, JSON.stringify(step.error));
    assert.equal(waits[0], 90);
    assert.equal(step.data.attemptsSettled, 1);
    assert.equal((await fixture.call("listAttempts", {})).items[0].outcome, "uncertain");
  });
}

test.test("a conflicting change file and a broken listener cannot alter the committed result", async (context) => {
  const fixture = await createFixture(context);
  const changeFilePath = `${fixture.store.databaseFilePath}.change`;
  const existingTime = new Date("2000-01-01T00:00:00Z");

  fs.writeFileSync(changeFilePath, "unrelated");
  fs.utimesSync(changeFilePath, existingTime, existingTime);

  const stopWatching = fixture.store.watchChanges(() => { throw new Error("Test notification failure"); });

  try {
    const schedule = await fixture.createSchedule("saved");

    assert.equal(schedule.scheduleId, "saved");
    assert.equal(fs.statSync(changeFilePath).mtimeMs, existingTime.getTime());
    assert.equal(fs.readFileSync(changeFilePath, "utf8"), "unrelated");
  } finally {
    stopWatching();
  }
});

async function createFixture(context, settings = {}) {
  const instanceDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "schedules-idle-"));
  const manifestFilePath = path.join(instanceDirPath, "manifest.json");
  const databaseFilePath = path.join(instanceDirPath, "data.sqlite");
  const client = createScheduler();
  const initialization = await client.execute("createInstance", {
    requestId: "initialize", instanceId: "idle", manifestFilePath, settings,
    storage: { driver: "sqlite", options: { databaseFilePath } },
  });

  assert.equal(initialization.ok, true, JSON.stringify(initialization.error));

  const store = await openSqliteStore({ databaseFilePath });
  let engine;

  context.after(async () => {
    await engine?.stop();
    await store.close();
    fs.rmSync(instanceDirPath, { recursive: true, force: true });
  });

  await call("createAction", {
    requestId: "action", actionId: "stub", config: {
      kind: "command", executableFilePath: process.execPath, workingDirPath: instanceDirPath,
      arguments: [], acceptanceBoundary: "commandCompleted", replaySafety: { mode: "repeatSafe" },
    },
  });

  return {
    store, manifestFilePath, buildSchedule, call,
    createSchedule(scheduleId, overrides) { return call("createSchedule", buildSchedule(scheduleId, overrides)); },
    async start(options, contextStore = store) {
      engine = await createScheduler(options).startEngine(contextStore);

      return engine;
    },
  };

  async function call(operation, input) {
    const result = await client.execute(operation, input, store);

    assert.equal(result.ok, true, JSON.stringify(result.error));

    return result.data;
  }

  function buildSchedule(scheduleId, overrides) {
    return {
      requestId: `create-${scheduleId}`, scheduleId,
      definition: {
        time: { kind: "at", at: new Date(Date.now() - 1000).toISOString() },
        action: { actionId: "stub" }, destination: null, payload: null, ...overrides,
      },
    };
  }
}

async function waitUntil(check) {
  while (!await check()) await timers.setTimeout(5);
}
