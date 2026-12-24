import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as test from "node:test";

import { createScheduler } from "../packages/core/src/index.mjs";

import { createDeliveryFixture } from "./create-delivery-fixture.mjs";

const busy = { outcome: "busy", effect: "none" };
const accepted = { outcome: "accepted", effect: "accepted" };
const policies = { retry: { initialBackoffMs: 60000 } };

test.test("A pending refusal reserves no request. A committed grant survives restart and an unrelated new revision", async (context) => {
  const pending = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const fixture = await createDeliveryFixture(context, {
    adapter: async (config, envelope) => {
      pending.resolve(envelope);
      return finish.promise;
    },
  });

  await fixture.createAction("receiver");
  await fixture.createSchedule("reminder", "receiver", { policies });

  const step = fixture.call("stepEngine");
  const envelope = await pending.promise;
  const input = { requestId: "ready", deliveryId: envelope.deliveryId, attemptId: envelope.attemptId };
  const early = await fixture.scheduler.execute("signalDeliveryReady", input, fixture.context);

  assert.equal(early.error.retryable, true);
  assert.equal(early.error.details.reason, "attemptPending");
  assert.equal((await fixture.call("getMutationStatus", { requestId: "ready" })).status, "absent");
  finish.resolve(busy);
  await step;
  await fixture.call("updateAction", { requestId: "new", actionId: "receiver", expectedActionRevision: "1", config: fixture.command });
  await fixture.call("pauseSchedule", { requestId: "pause", scheduleId: "reminder", expectedControlRevision: "1" });

  const fallback = (await fixture.call("getDelivery", { deliveryId: input.deliveryId })).nextAttemptAt;
  const signal = JSON.parse(childProcess.execFileSync(process.execPath, [
    "packages/cli/src/index.mjs", "delivery", "ready", "--instance", fixture.context.instanceManifestFilePath, "--input", JSON.stringify(input),
  ], { encoding: "utf8" }));

  assert.equal(signal.data.nextAttemptAt, fallback);
  assert.equal((await fixture.call("stepEngine")).attemptsStarted, 0);
  assert.equal((await fixture.call("getDelivery", { deliveryId: input.deliveryId })).readyAttemptId, input.attemptId);
  const duplicate = await fixture.scheduler.execute("signalDeliveryReady", { ...input, requestId: "duplicate" }, fixture.context);

  assert.equal(duplicate.error.code, "DELIVERY_STATE_CONFLICT");
  await fixture.call("resumeSchedule", { requestId: "resume", scheduleId: "reminder", expectedControlRevision: "2" });

  const invocations = [];
  const restarted = createScheduler({ adapter: async (config, attempt) => {
    invocations.push(attempt);
    return busy;
  } });

  await restarted.execute("stepEngine", {}, fixture.context);
  assert.equal(invocations[0].deliveryId, envelope.deliveryId);
  assert.equal(invocations[0].actionRevision, "1");
  assert.notEqual(invocations[0].attemptId, envelope.attemptId);
  assert.equal((await restarted.execute("stepEngine", {}, fixture.context)).data.attemptsStarted, 0);
  const replay = await restarted.execute("signalDeliveryReady", input, fixture.context);

  assert.deepEqual(replay, { ...signal, replayed: true });
  assert.equal((await restarted.execute("signalDeliveryReady", { ...input, requestId: "stale" }, fixture.context)).error.code, "DELIVERY_STATE_CONFLICT");
  assert.equal((await restarted.execute("signalDeliveryReady", { ...input, attemptId: invocations[0].attemptId }, fixture.context)).error.code, "REQUEST_CONFLICT");
});

test.test("Discovery after restart selects individual busy attempts. Unsignaled and serialized work keeps its fallback", async (context) => {
  let now = Date.parse("2026-12-21T00:00:00Z");
  const clock = { now: () => now, monotonicNow: () => performance.now() };
  const fixture = await createDeliveryFixture(context, { clock, random: () => 0, adapter: async () => busy });

  await fixture.createAction("shared");
  for (const scheduleId of ["parallel", "serial", "other"]) {
    const overlap = scheduleId === "parallel" ? "allow" : "bufferAll";

    await fixture.createSchedule(scheduleId, "shared", {
      time: { kind: "interval", everyMs: 1000 }, endAt: new Date(now + 3000).toISOString(),
      policies: { ...policies, catchUp: "all", overlap, maxConcurrentDeliveries: overlap === "allow" ? 2 : 1 },
    });
  }
  now += 2000;
  for (let step = 0; step < 6; step += 1) await fixture.call("stepEngine", { maxAttempts: 8 });

  const invocations = [];
  const restarted = createScheduler({ clock, adapter: async (config, envelope) => {
    invocations.push(envelope);
    return accepted;
  } });
  const call = async (operation, input = {}) => {
    const result = await restarted.execute(operation, input, fixture.context);

    assert.ok(result.ok, JSON.stringify(result.error));
    return result.data;
  };

  let cursor;
  let discovered = 0;

  do {
    const page = await call("listDeliveries", cursor ? { cursor, limit: 1 } : { states: ["retrying"], limit: 1 });

    for (const summary of page.items) {
      const attempt = await call("getAttempt", { attemptId: summary.lastAttemptId });
      const delivery = await call("getDelivery", { deliveryId: summary.deliveryId });

      assert.equal(attempt.outcome, "busy");
      discovered += 1;
      if (delivery.destination !== "parallel") continue;

      await call("signalDeliveryReady", { requestId: "ready-" + discovered, attemptId: attempt.attemptId, deliveryId: delivery.deliveryId });
    }
    cursor = page.nextCursor;
  } while (cursor);

  assert.equal(discovered, 4);
  await call("stepEngine", { maxAttempts: 8 });
  assert.deepEqual(invocations.map((envelope) => envelope.destination), ["parallel", "parallel"]);
  assert.equal(new Set(invocations.map((envelope) => envelope.deliveryId)).size, 2);

  const oldest = (await call("listDeliveries", { scheduleId: "serial" })).items[0];

  now += 30000;
  const late = await restarted.execute("signalDeliveryReady", { requestId: "late", deliveryId: oldest.deliveryId, attemptId: oldest.lastAttemptId }, fixture.context);

  assert.equal(late.error.code, "DELIVERY_STATE_CONFLICT");
  await call("stepEngine", { maxAttempts: 8 });
  assert.ok(invocations.some((envelope) => envelope.deliveryId === oldest.deliveryId));
});

test.test("A readiness grant never waives pacing, expiry, a hold, or a non-busy result", async (context) => {
  let now = Date.parse("2026-12-21T00:00:00Z");
  const clock = { now: () => now, monotonicNow: () => performance.now() };
  const outcomes = [busy, { outcome: "temporaryFailure", effect: "none" }, { outcome: "uncertain", effect: "possible" }];
  const fixture = await createDeliveryFixture(context, { settings: { dispatchesPerSecond: 1 }, clock, adapter: async () => outcomes.shift() });

  await fixture.createAction("receiver");
  await fixture.createSchedule("expire", "receiver", { time: { kind: "at", at: new Date(now).toISOString() }, policies: { ...policies, maximumLatenessMs: 1000 } });
  await fixture.call("stepEngine");

  const original = (await fixture.call("listDeliveries")).items[0];

  await fixture.call("signalDeliveryReady", { requestId: "ready", deliveryId: original.deliveryId, attemptId: original.lastAttemptId });
  assert.equal((await fixture.call("stepEngine")).attemptsStarted, 0);
  now += 1000;
  assert.equal((await fixture.call("stepEngine")).attemptsStarted, 0);
  assert.equal((await fixture.call("getDelivery", { deliveryId: original.deliveryId })).state, "expired");

  for (const scheduleId of ["transient", "held"]) {
    now += 1000;
    await fixture.createSchedule(scheduleId, "receiver", { policies: { retry: { ...policies.retry, uncertainRetry: "hold" } } });
    await fixture.call("stepEngine");
    const delivery = (await fixture.call("listDeliveries", { scheduleId })).items[0];
    const result = await fixture.scheduler.execute("signalDeliveryReady", { requestId: scheduleId, deliveryId: delivery.deliveryId, attemptId: delivery.lastAttemptId }, fixture.context);

    assert.equal(result.error.code, "DELIVERY_STATE_CONFLICT");
  }
});
