import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as events from "node:events";
import * as path from "node:path";
import * as test from "node:test";
import * as url from "node:url";

import { validateResult } from "../packages/core/src/validation.mjs";

import { createDeliveryFixture } from "./create-delivery-fixture.mjs";
import { consumePublication, initializeReceiver, readReceiver, receiveDelivery, retirePublications } from "./fixtures/store-handoff.mjs";

const workerFilePath = url.fileURLToPath(new URL("./fixtures/run-handoff-worker.mjs", import.meta.url));
const now = Date.parse("2026-12-23T09:00:00Z");
const destination = { sessionId: "session-1" };
const replaySafety = { mode: "deduplicated", horizonMs: 60000 };
const crashPoints = ["receiver:beforeCommit", "receiver:afterCommit", "settlement:beforeCommit", "settlement:afterCommit"];

for (const kind of ["handler", "http"]) {
  for (const acceptanceBoundary of ["durablePublication", "durableInput"]) {
    for (const crashAt of crashPoints) {
      test.test(`${kind} ${acceptanceBoundary} survives SIGKILL at ${crashAt}`, async (context) => {
        const fixture = await createHandoffFixture(context);
        const receiver = kind === "http" ? await startReceiver(fixture, { crashAt }) : null;
        const transport = receiver
          ? { kind, url: `http://127.0.0.1:${receiver.port}/reminders`, allowInsecureLoopback: true }
          : { kind, name: "reminders" };
        const receiverKilled = receiver && crashAt.startsWith("receiver:");
        const settled = crashAt === "settlement:afterCommit";
        const persisted = crashAt !== "receiver:beforeCommit";

        try {
          await fixture.createAction("handoff", { ...transport, acceptanceBoundary, replaySafety });
          await fixture.createSchedule("reminder", "handoff", { destination });

          const first = runStep(fixture, now, crashAt);

          if (receiverKilled) {
            assert.equal(first.attemptsSettled, 1);
            assert.equal((await receiver.exited).signal, "SIGKILL");
          } else {
            assert.equal(first, null);
          }
        } finally {
          await receiver?.stop();
        }

        const firstDelivery = (await fixture.call("listDeliveries")).items[0];
        const firstAttempt = await fixture.call("getAttempt", { attemptId: firstDelivery.lastAttemptId });
        const beforeRecovery = readReceiver(fixture.receiverFilePath);

        assert.equal(firstDelivery.state, settled ? "accepted" : receiverKilled ? "retrying" : "inFlight");
        assert.equal(firstAttempt.outcome, settled ? "accepted" : receiverKilled ? "uncertain" : null);
        assert.deepEqual(beforeRecovery.calls, [firstAttempt.attemptId]);
        assert.equal(beforeRecovery.receipts.length, persisted ? 1 : 0);
        assert.equal(beforeRecovery.publications.length + beforeRecovery.inputs.length, persisted ? 1 : 0);

        // Restart both sides against committed files. An orphaned claim becomes
        // uncertain on takeover, then ordinary backoff permits a fresh attempt.
        const restartedReceiver = receiver ? await startReceiver(fixture, { port: receiver.port }) : null;

        try {
          const takeover = runStep(fixture, now + 11000);

          assert.equal(takeover.attemptsStarted, receiverKilled ? 1 : 0);
          if (!settled && !receiverKilled) {
            const recovered = await fixture.call("getDelivery", { deliveryId: firstDelivery.deliveryId });

            assert.equal(recovered.state, "retrying");
            assert.ok(Date.parse(recovered.nextAttemptAt) > now + 11000);
            assert.equal(runStep(fixture, now + 13000).attemptsStarted, 1);
          }

          assert.equal(runStep(fixture, now + 15000).attemptsStarted, 0);
        } finally {
          await restartedReceiver?.stop();
        }

        const delivery = await fixture.call("getDelivery", { deliveryId: firstDelivery.deliveryId });
        const attempts = (await fixture.call("listAttempts")).items;
        const receiverState = readReceiver(fixture.receiverFilePath);

        assert.equal(delivery.state, "accepted");
        assert.equal(delivery.acceptanceBoundary, acceptanceBoundary);
        assert.equal(attempts.length, settled ? 1 : 2);
        assert.equal(attempts.at(-1).outcome, "accepted");
        assert.deepEqual(attempts.at(-1).receipt, delivery.acceptanceReceipt);
        assert.deepEqual(receiverState.calls, attempts.map((attempt) => attempt.attemptId));
        assert.deepEqual(receiverState.receipts, [delivery.acceptanceReceipt]);
        if (persisted) assert.deepEqual(beforeRecovery.receipts, receiverState.receipts);

        if (!settled) {
          assert.equal(attempts[0].outcome, "uncertain");
          assert.equal(attempts[0].effect, "possible");
          assert.equal(delivery.uncertainEffect, true);
          assert.equal(attempts[0].deliveryId, attempts[1].deliveryId);
          assert.notEqual(attempts[0].attemptId, attempts[1].attemptId);
        }

        const message = {
          instanceId: "test", deliveryId: delivery.deliveryId, scheduleId: "reminder",
          sessionId: destination.sessionId, scheduledAt: delivery.scheduledAt, payload: delivery.payload,
        };

        if (acceptanceBoundary === "durablePublication") {
          assert.deepEqual(receiverState.publications, [{ position: 1, message }]);
          assert.deepEqual(receiverState.inputs, []);
        } else {
          assert.deepEqual(receiverState.inputs, [{ ...message, activationRequested: true }]);
          assert.deepEqual(receiverState.publications, []);
        }
      });
    }
  }
}

test.test("an offline target refuses before submission and accepts durable input after a matching readiness grant", async (context) => {
  const fixture = await createHandoffFixture(context);
  const config = { kind: "handler", name: "reminders", acceptanceBoundary: "durableInput", replaySafety };

  await fixture.createAction("handoff", config);
  await fixture.createSchedule("reminder", "handoff", { destination, policies: { retry: { initialBackoffMs: 30000 } } });
  await fixture.call("stepEngine", {}, {
    handlers: { reminders: (envelope) => receiveDelivery(fixture.receiverFilePath, envelope, { connected: false }) },
  });

  const pending = (await fixture.call("listDeliveries", { states: ["retrying"] })).items[0];
  const refusal = await fixture.call("getAttempt", { attemptId: pending.lastAttemptId });

  assert.equal(refusal.outcome, "busy");
  assert.equal(refusal.effect, "none");
  assert.deepEqual(readReceiver(fixture.receiverFilePath).calls, []);
  assert.equal(runStep(fixture, now + 500).attemptsStarted, 0);

  await fixture.call("signalDeliveryReady", { requestId: "connected", deliveryId: pending.deliveryId, attemptId: refusal.attemptId });

  assert.equal(runStep(fixture, now + 500).attemptsStarted, 1);

  const accepted = await fixture.call("getDelivery", { deliveryId: pending.deliveryId });
  const receiver = readReceiver(fixture.receiverFilePath);

  assert.equal(accepted.state, "accepted");
  assert.equal(accepted.acceptanceReceipt.acceptanceBoundary, "durableInput");
  assert.equal(receiver.inputs.length, 1);
  assert.equal(receiver.inputs[0].sessionId, destination.sessionId);
  assert.equal(receiver.inputs[0].deliveryId, accepted.deliveryId);
  assert.equal(receiver.inputs[0].activationRequested, true);
});

test.test("publication recovery includes accepted and unsettled work, deduplicates live overlap, and reports a retention gap", async (context) => {
  const fixture = await createHandoffFixture(context);
  const subscriberFilePath = path.join(path.dirname(fixture.databaseFilePath), "subscriber.sqlite");
  const config = { kind: "handler", name: "reminders", acceptanceBoundary: "durablePublication", replaySafety };

  initializeReceiver(subscriberFilePath);
  await fixture.createAction("handoff", config);
  await fixture.createSchedule("offline", "handoff", { destination });
  assert.equal(runStep(fixture, now).attemptsStarted, 1);
  assert.equal((await fixture.call("listDeliveries", { states: ["retrying", "waiting", "inFlight"] })).items.length, 0);
  assert.equal(readReceiver(subscriberFilePath).inputs.length, 0);

  // A fresh subscription has no saved delivery IDs. Start buffering live
  // events before reading history so a racing publication can appear in both.
  const live = [];
  const handlers = { reminders: (envelope) => receiveDelivery(fixture.receiverFilePath, envelope, {
    onPublished: (publication) => live.push(publication),
  }) };

  await fixture.createSchedule("overlap", "handoff", { destination });
  await fixture.call("stepEngine", {}, { handlers });

  const history = readReceiver(fixture.receiverFilePath, readReceiver(subscriberFilePath).consumedThrough);

  await fixture.createSchedule("live", "handoff", { destination });
  await fixture.call("stepEngine", {}, { handlers });
  assert.equal(history.gap, null);
  assert.deepEqual(history.publications.map((publication) => publication.position), [1, 2]);
  assert.deepEqual(live.map((publication) => publication.position), [2, 3]);

  for (const publication of [...history.publications, ...live]) consumePublication(subscriberFilePath, publication);

  const reconnected = readReceiver(subscriberFilePath);

  assert.deepEqual(reconnected.inputs.map((input) => input.scheduleId), ["offline", "overlap", "live"]);
  assert.equal(reconnected.consumedThrough, 3);

  await fixture.createSchedule("unsettled", "handoff", { destination });
  assert.equal(runStep(fixture, now, "settlement:beforeCommit"), null);

  const outstanding = (await fixture.call("listDeliveries", { states: ["waiting", "inFlight", "retrying", "held", "blocked"] })).items;
  const replay = readReceiver(fixture.receiverFilePath, reconnected.consumedThrough);

  assert.equal(outstanding.length, 1);
  assert.equal(replay.publications.length, 1);
  assert.equal(replay.publications[0].message.deliveryId, outstanding[0].deliveryId);
  retirePublications(fixture.receiverFilePath, 2);

  // A stale cursor loses position 2. The remaining history contains one
  // accepted publication and one still awaiting scheduler settlement.
  const cursorGap = readReceiver(fixture.receiverFilePath, 1);
  const outstandingIds = new Set(outstanding.map((delivery) => delivery.deliveryId));

  assert.deepEqual(cursorGap.gap, { from: 2, through: 2, recoverableFromPublisher: false });
  assert.deepEqual(cursorGap.publications.map((publication) => publication.message.scheduleId), ["live", "unsettled"]);
  assert.deepEqual(cursorGap.publications.map((publication) => outstandingIds.has(publication.message.deliveryId)), [false, true]);
  assert.equal(readReceiver(fixture.receiverFilePath, 2).gap, null);

  for (const publication of cursorGap.publications) consumePublication(subscriberFilePath, publication);

  assert.equal(readReceiver(subscriberFilePath).inputs.length, 4);
  assert.equal(runStep(fixture, now + 11000).attemptsStarted, 0);
  assert.equal(runStep(fixture, now + 13000).attemptsStarted, 1);
  assert.equal((await fixture.call("listDeliveries", { states: ["accepted"] })).items.length, 4);
  assert.deepEqual(readReceiver(fixture.receiverFilePath, readReceiver(subscriberFilePath).consumedThrough).publications, []);
  assert.equal(readReceiver(fixture.receiverFilePath).receipts.length, 4);
});

async function createHandoffFixture(context) {
  const fixture = await createDeliveryFixture(context, { clock: { now: () => now, monotonicNow: () => performance.now() } });
  const receiverFilePath = path.join(path.dirname(fixture.databaseFilePath), "receiver.sqlite");

  initializeReceiver(receiverFilePath);

  return { ...fixture, receiverFilePath };
}

function runStep(fixture, timestamp, crashAt) {
  const options = { mode: "step", context: fixture.context, receiverFilePath: fixture.receiverFilePath, now: timestamp, crashAt };
  const processResult = childProcess.spawnSync(process.execPath, [workerFilePath, JSON.stringify(options)], {
    encoding: "utf8", timeout: 10000, killSignal: "SIGKILL",
  });

  assert.ifError(processResult.error);
  if (processResult.signal === "SIGKILL") {
    assert.ok(crashAt, "Unexpected scheduler crash");
    return null;
  }

  assert.equal(processResult.status, 0, processResult.stderr);
  const result = JSON.parse(processResult.stdout);

  validateResult("stepEngine", result);
  assert.ok(result.ok, JSON.stringify(result.error));

  return result.data;
}

async function startReceiver(fixture, { port, crashAt }) {
  const options = { mode: "http", receiverFilePath: fixture.receiverFilePath, port, crashAt };
  const child = childProcess.fork(workerFilePath, [JSON.stringify(options)], { execArgv: [], silent: true });
  // A failed request must not leave a test waiting forever for the crash hook.
  const shutdown = setTimeout(() => child.kill(), 15000);
  const exited = events.once(child, "exit")
    .then(([code, signal]) => ({ code, signal }))
    .finally(() => clearTimeout(shutdown));
  let diagnostic = "";

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { diagnostic += chunk; });

  try {
    const address = await Promise.race([
      events.once(child, "message", { signal: AbortSignal.timeout(5000) }).then(([message]) => message),
      exited.then(() => { throw new Error("Receiver failed to start. " + diagnostic); }),
    ]);

    return { port: address.port, exited, stop };
  } catch (error) {
    await stop();
    throw error;
  }

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();

    await exited;
  }
}
