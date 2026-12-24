import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as events from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as test from "node:test";
import * as timers from "node:timers/promises";
import * as util from "node:util";

import { execute, startEngine, stepEngine } from "../packages/core/src/index.mjs";
import { validateResult } from "../packages/core/src/validation.mjs";
import { openSqliteStore } from "../packages/storage-sqlite/src/index.mjs";

import { createDeliveryFixture } from "./create-delivery-fixture.mjs";

const handler = { kind: "handler", name: "save", acceptanceBoundary: "durableInput", replaySafety: { mode: "unproven" } };

for (const mode of ["step", "foreground"]) {
  test.test("Mixed built-in and registered actions use one " + mode + " host snapshot", async (context) => {
    const fixture = await createDeliveryFixture(context);
    const requests = [];
    const seen = [];
    const endpoint = await createReceiver(context, requests);
    const options = {
      handlers: { save(envelope, budget) {
        seen.push({ envelope, budget });
        return accept(envelope);
      } },
      credentialProviders: { key: () => "fixture-token" },
    };

    for (const [name, config] of Object.entries({ script: fixture.command, endpoint, inbox: handler })) {
      await fixture.createAction(name, config);
      await fixture.call("getAction", { actionId: name });
      await fixture.createSchedule(name, name);
    }

    const run = mode === "step" ? stepEngine({ maxAttempts: 3 }, fixture.context, options) : startEngine(fixture.context, {}, options);

    options.handlers.save = () => { throw new Error("registration mutated"); };
    delete options.credentialProviders.key;
    if (mode === "step") {
      const result = await run;

      validateResult("stepEngine", result);
      assert.equal(result.data.attemptsSettled, 3);
    } else {
      const engine = await run;

      try {
        validateResult("getEngineStatus", engine.started);
        assert.equal(engine.started.data.skippedBindingCount, 0);
        await waitUntil(async () => (await fixture.call("listDeliveries", { states: ["accepted"] })).items.length === 3);
      } finally {
        assert.ok((await engine.stop()).ok);
      }
    }

    const deliveries = (await fixture.call("listDeliveries")).items;

    assert.deepEqual(deliveries.map((delivery) => delivery.state), ["accepted", "accepted", "accepted"]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].envelope.format, "agent-schedules/delivery");
    assert.ok(seen[0].budget.signal instanceof AbortSignal);
    assert.ok(seen[0].budget.deadlineMs > 0 && seen[0].budget.deadlineMs <= 30000);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].authorization, "Bearer fixture-token");
    assert.equal(JSON.stringify(requests[0].envelope).includes("fixture-token"), false);
    assert.deepEqual((await fixture.call("getBuild")).adapters, ["command", "http", "handler"]);
    assert.deepEqual((await fixture.call("getSchema")).adapters, ["command", "http", "handler"]);
  });
}

test.test("Missing pins are reported at acquisition, on change, and across takeover without charging failed attempts", async (context) => {
  const fixture = await createDeliveryFixture(context, { settings: { admissionBatchSize: 2 } });
  const endpoint = await createReceiver(context, []);
  const reports = [];

  await fixture.createAction("old", handler);
  await fixture.createAction("other", endpoint);
  await fixture.createAction("healthy");
  for (let index = 0; index < 6; index += 1) await fixture.createSchedule("missing-" + index, "old");
  await fixture.call("updateAction", { requestId: "edit", actionId: "old", expectedActionRevision: "1", config: fixture.command });
  await fixture.createSchedule("healthy", "healthy");

  const engine = await startEngine(fixture.context, {}, { onSkippedBindingsChange: (report) => reports.push(report) });

  try {
    const ownerId = engine.started.data.ownerId;

    assert.deepEqual(engine.started.data.skippedBindings, [{
      ownerId, ownerEpoch: "1", actionId: "old", actionRevision: "1", reason: "missingHandler",
    }]);
    await waitUntil(async () => (await fixture.call("listDeliveries", { scheduleId: "healthy" })).items[0]?.state === "accepted");
    await fixture.createSchedule("new", "other");
    await waitUntil(() => reports.some((report) => report.skippedBindingCount === 2));
    const status = await fixture.call("getEngineStatus");

    assert.equal(status.skippedBindings[1].reason, "missingCredentialProvider");
    assert.equal(status.skippedBindings[1].ownerId, ownerId);
    await waitUntil(async () => (await fixture.call("getSchedule", { scheduleId: "new" })).exhausted);
    assert.equal((await fixture.call("listAttempts")).items.length, 1);
    assert.ok((await fixture.call("listDeliveries", { states: ["waiting"] })).items.every((delivery) => delivery.attemptCount === "0"));
    await fixture.call("pauseSchedule", { scheduleId: "new", expectedControlRevision: "1", requestId: "pause" });
    await waitUntil(() => reports.at(-1)?.skippedBindingCount === 1);
  } finally {
    await engine.stop();
  }

  const missing = await stepEngine({}, fixture.context);

  assert.equal(missing.data.attemptsStarted, 0);
  assert.equal(missing.data.engine.skippedBindings[0].actionRevision, "1");

  const result = await execute("stepEngine", { maxAttempts: 8 }, fixture.context, { handlers: { save: accept } });

  assert.equal(result.data.attemptsStarted, 6);
  const finished = await startEngine(fixture.context);

  assert.equal(finished.started.data.skippedBindingCount, 0);
  await finished.stop();
});

test.test("A hung handler relinquishes the only slot at its deadline. Late evidence cannot revive the hold", async (context) => {
  const fixture = await createDeliveryFixture(context, { settings: { maxActiveAttempts: 1 } });
  const pending = Promise.withResolvers();
  let saved;
  let signal;

  await fixture.createAction("slow", handler);
  await fixture.createAction("healthy", { ...handler, name: "other" });
  await fixture.createSchedule("slow", "slow", { policies: { retry: { attemptTimeoutMs: 70 } } });
  await fixture.createSchedule("healthy", "healthy");
  const engine = await startEngine(fixture.context, {}, { handlers: {
    save(envelope, budget) {
      saved = envelope;
      signal = budget.signal;
      return pending.promise;
    },
    other: accept,
  } });

  try {
    await waitUntil(async () => (await fixture.call("listDeliveries", { scheduleId: "healthy" })).items[0]?.state === "accepted");
    assert.ok(signal.aborted);
    pending.resolve(accept(saved));
    await waitUntil(async () => (await fixture.call("getAttempt", { attemptId: saved.attemptId })).staleResult);
    const delivery = await fixture.call("getDelivery", { deliveryId: saved.deliveryId });

    assert.equal(delivery.state, "held");
    assert.equal(delivery.acceptanceReceipt.receiptId, saved.deliveryId);
    assert.equal(delivery.uncertainEffect, true);
  } finally {
    await engine.stop();
  }
});

for (const boundary of ["candidate page", "action lookup", "handler check", "command check", "HTTP check"]) {
  test.test("A bounded step reaches its deadline during the " + boundary, async (context) => {
    let elapsed = 0;
    let checks = 0;
    let calls = 0;
    const fixture = await createDeliveryFixture(context, { clock: { now: Date.now, monotonicNow: () => elapsed } });
    const requests = [];
    const action = boundary === "HTTP check" ? await createReceiver(context, requests) : boundary === "command check" ? fixture.command : handler;

    await fixture.createAction("receiver", action);
    await fixture.createSchedule("reminder", "receiver");

    const store = await openSqliteStore({ databaseFilePath: fixture.databaseFilePath });
    const delayed = Object.create(store);

    context.after(() => store.close());
    delayed.deadlineMs = 100;
    delayed.getEligibleDeliveries = async (query) => {
      const candidates = await store.getEligibleDeliveries(query);

      if (boundary === "candidate page" && candidates.length) elapsed = 100;
      return candidates;
    };
    delayed.getRecord = async (collection, id) => {
      const record = await store.getRecord(collection, id);

      if (boundary === "action lookup" && collection === "actions") elapsed = 100;
      return record;
    };
    delayed.checkInvocation = async (query) => {
      const authorized = await store.checkInvocation(query);

      checks += 1;
      if (checks === (boundary === "handler check" ? 1 : 2)) elapsed = 100;
      return authorized;
    };

    const result = await fixture.scheduler.execute("stepEngine", {}, delayed, {
      handlers: { save(envelope) { calls += 1; return accept(envelope); } },
      credentialProviders: { key: () => "fixture-token" },
    });
    const attempts = (await fixture.call("listAttempts")).items;

    assert.ok(result.ok, JSON.stringify(result.error));
    assert.equal(result.data.stoppedReason, "deadline");
    assert.equal(calls, 0);
    assert.equal(requests.length, 0);
    assert.deepEqual(result.data.uncertainAttemptIds, []);
    if (boundary === "candidate page" || boundary === "action lookup") {
      assert.equal(result.data.attemptsStarted, 0);
      assert.deepEqual(attempts, []);
      return;
    }

    assert.equal(checks, boundary === "handler check" ? 1 : 2);
    assert.equal(result.data.attemptsStarted, 1);
    assert.equal(attempts[0].effect, "none");
    assert.equal(attempts[0].startedAt, null);
    assert.equal(attempts[0].outcome, boundary === "HTTP check" ? "temporaryFailure" : "canceledBeforeInvocation");
  });
}

test.test("A step deadline during credential lookup preserves proof that no request was sent", async (context) => {
  let elapsed = 0;
  const fixture = await createDeliveryFixture(context, { clock: { now: Date.now, monotonicNow: () => elapsed } });
  const requests = [];
  const endpoint = await createReceiver(context, requests);
  const provider = Promise.withResolvers();

  await fixture.createAction("web", { ...endpoint, replaySafety: { mode: "unproven" } });
  await fixture.createSchedule("reminder", "web");
  const result = await fixture.scheduler.execute("stepEngine", {}, { ...fixture.context, deadlineMs: 100 }, {
    credentialProviders: { key({ deadlineMs }) {
      assert.equal(deadlineMs, 100);
      elapsed = 100;
      return provider.promise;
    } },
  });

  provider.resolve("fixture-token");
  await timers.setImmediate();
  const attempt = (await fixture.call("listAttempts")).items[0];

  assert.equal(result.data.stoppedReason, "deadline");
  assert.equal(result.data.attemptsSettled, 1);
  assert.deepEqual(result.data.uncertainAttemptIds, []);
  assert.equal(attempt.outcome, "temporaryFailure");
  assert.equal(attempt.effect, "none");
  assert.equal(requests.length, 0);
  await fixture.call("stepEngine");
  assert.equal((await fixture.call("listDeliveries")).items[0].state, "retrying");
});

test.test("A step deadline after HTTP transmission keeps a lost reply uncertain on recovery", { timeout: 3000 }, async (context) => {
  let elapsed = 0;
  const fixture = await createDeliveryFixture(context, { clock: { now: Date.now, monotonicNow: () => elapsed } });
  const receiver = http.createServer((request) => {
    request.resume();
    elapsed = 100;
  });

  receiver.listen(0, "127.0.0.1");
  await events.once(receiver, "listening");
  context.after(() => receiver.close());
  await fixture.createAction("web", {
    kind: "http", url: "http://127.0.0.1:" + receiver.address().port, allowInsecureLoopback: true,
    acceptanceBoundary: "endpointAccepted", replaySafety: { mode: "unproven" },
  });
  await fixture.createSchedule("reminder", "web");

  const result = await fixture.scheduler.execute("stepEngine", {}, { ...fixture.context, deadlineMs: 100 });

  await fixture.call("stepEngine");
  const attempt = (await fixture.call("listAttempts")).items[0];

  assert.equal(result.data.stoppedReason, "deadline");
  assert.deepEqual(result.data.uncertainAttemptIds, [attempt.attemptId]);
  assert.equal(attempt.outcome, "uncertain");
  assert.equal(attempt.effect, "possible");
  assert.equal((await fixture.call("listDeliveries")).items[0].state, "held");
});

test.test("A handler sees the remaining step time without changing the durable attempt deadline", async (context) => {
  const clock = { now: Date.now, monotonicNow: () => 0 };
  const fixture = await createDeliveryFixture(context, { clock });
  let remaining;

  await fixture.createAction("slow", handler);
  await fixture.createSchedule("once", "slow");
  const step = await fixture.scheduler.execute("stepEngine", {}, { ...fixture.context, deadlineMs: 100 }, {
    handlers: { save(envelope, { deadlineMs }) {
      remaining = deadlineMs;
      return accept(envelope);
    } },
  });
  const [attempt] = (await fixture.call("listAttempts")).items;

  assert.equal(step.data.attemptsSettled, 1);
  assert.equal(remaining, 100);
  assert.equal(Date.parse(attempt.deadlineAt) - Date.parse(attempt.admittedAt), 30000);
  assert.equal(attempt.outcome, "accepted");
});

test.test("Abandoned calls stay bounded across steps and yield to a healthy registration", async (context) => {
  let elapsed = 0;
  const fixture = await createDeliveryFixture(context, {
    clock: { now: Date.now, monotonicNow: () => elapsed }, settings: { maxActiveAttempts: 1 },
  });
  const abandoned = [];
  const options = { handlers: {
    save(envelope, { signal }) {
      if (abandoned.length === 8) return accept(envelope);

      const pending = Promise.withResolvers();

      abandoned.push({ pending, signal, envelope });
      elapsed += 100;
      return pending.promise;
    },
    other: accept,
  } };

  await fixture.createAction("slow", handler);
  await fixture.createAction("healthy", { ...handler, name: "other" });

  for (let index = 0; index < 9; index += 1) {
    await fixture.createSchedule("slow-" + index, "slow", { policies: { retry: { attemptTimeoutMs: 100 } } });
  }

  await fixture.createSchedule("healthy", "healthy");
  for (let index = 0; index < 8; index += 1) {
    const step = await fixture.call("stepEngine", {}, options);

    assert.equal(step.attemptsSettled, 1);
    assert.equal(abandoned.length, index + 1);
    assert.ok(abandoned[index].signal.aborted);
  }

  await fixture.call("stepEngine", {}, options);
  const waiting = (await fixture.call("listDeliveries", { scheduleId: "slow-8" })).items[0];
  const healthy = (await fixture.call("listDeliveries", { scheduleId: "healthy" })).items[0];

  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.attemptCount, "0");
  assert.equal(healthy.state, "accepted");
  assert.equal((await fixture.call("stepEngine", {}, options)).attemptsStarted, 0);

  for (const { pending, envelope } of abandoned) pending.resolve(accept(envelope));
  await timers.setImmediate();
  assert.equal((await fixture.call("stepEngine", {}, options)).attemptsSettled, 1);
  assert.equal((await fixture.call("getDelivery", { deliveryId: waiting.deliveryId })).state, "accepted");
  assert.equal((await fixture.call("listDeliveries", { states: ["held"] })).items.length, 8);
});

test.test("A blocking handler cannot settle past the elapsed guard, even with a fixed wall clock", async (context) => {
  const now = Date.now();
  const fixture = await createDeliveryFixture(context, { clock: { now: () => now, monotonicNow: () => performance.now() } });

  await fixture.createAction("slow", handler);
  await fixture.createSchedule("slow", "slow", { policies: { retry: { attemptTimeoutMs: 40 } } });
  await fixture.call("stepEngine", {}, { handlers: { save(envelope) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    return accept(envelope);
  } } });
  const attempt = (await fixture.call("listAttempts")).items[0];

  assert.equal(attempt.outcome, "uncertain");
  assert.equal(attempt.effect, "possible");
  assert.equal(attempt.receipt.receiptId, attempt.deliveryId);
  assert.equal((await fixture.call("listDeliveries")).items[0].state, "held");
});

for (const boundary of ["cancel", "expiry", "budget", "takeover"]) {
  test.test("An outstanding handler receipt races " + boundary, async (context) => {
    let now = Date.now();
    const fixture = await createDeliveryFixture(context, { clock: { now: () => now, monotonicNow: () => performance.now() } });
    const submitted = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const policies = boundary === "budget" ? { retry: { retryDurationMs: 100 } } : boundary === "expiry" ? { maximumLatenessMs: 100 } : {};

    await fixture.createAction("receiver", handler);
    await fixture.createSchedule("reminder", "receiver", { time: { kind: "at", at: new Date(now).toISOString() }, policies });
    const step = fixture.scheduler.execute("stepEngine", {}, fixture.context, { handlers: { save(envelope) {
      submitted.resolve(envelope);
      return pending.promise;
    } } });
    const envelope = await submitted.promise;

    if (boundary === "cancel") await fixture.call("cancelSchedule", { scheduleId: "reminder", expectedControlRevision: "1", requestId: "cancel" });
    if (boundary === "takeover") {
      const successor = await openSqliteStore({ databaseFilePath: fixture.databaseFilePath });

      await successor.acquireLease({ ownerId: "successor", now: new Date(now + 10001).toISOString() });
      await successor.close();
    }

    now += 100;
    pending.resolve(accept(envelope));
    const result = await step;
    const delivery = await fixture.call("getDelivery", { deliveryId: envelope.deliveryId });

    if (boundary === "takeover") {
      assert.equal(result.error.code, "ENGINE_BUSY");
      assert.equal(result.error.details.ownershipLoss.reason, "ownerChanged");
      assert.equal(delivery.state, "inFlight");
      assert.equal(delivery.acceptanceReceipt, null);
      return;
    }

    assert.equal(delivery.state, { cancel: "canceled", expiry: "expired", budget: "failed" }[boundary]);
    assert.equal(delivery.acceptanceReceipt.receiptId, envelope.deliveryId);
  });
}

test.test("CLI credential files allow one LF or CRLF after a complete bearer token", async (context) => {
  const maximumToken = "x".repeat(4_096);
  const files = [
    ["raw", "fixture-token", "fixture-token"],
    ["lf", "fixture-token\n", "fixture-token"],
    ["crlf", "fixture-token\r\n", "fixture-token"],
    ["maximum", maximumToken + "\r\n", maximumToken],
    ["empty", "\n"],
    ["carriage", "fixture-token\r"],
    ["multiple", "fixture-token\n\n"],
    ["multiple-crlf", "fixture-token\r\n\r\n"],
    ["leading", " fixture-token\n"],
    ["trailing", "fixture-token \r\n"],
    ["tab", "fixture-token\t"],
    ["embedded", "fixture\ntoken"],
    ["oversize", maximumToken + "x\n"],
    ["extra-byte", maximumToken + "\r\nx"],
  ];
  const fixture = await createDeliveryFixture(context, { settings: { maxActiveAttempts: files.length } });
  const requests = [];
  const endpoint = await createReceiver(context, requests);
  const credentials = [];

  for (const [name, content] of files) {
    const credentialFilePath = path.join(path.dirname(fixture.databaseFilePath), name);

    fs.writeFileSync(credentialFilePath, content, { mode: 0o600 });
    credentials.push("--credential-file", name + "=" + credentialFilePath);
    await fixture.createAction(name, { ...endpoint, credentialRef: name });
    await fixture.createSchedule(name, name);
  }

  const output = await util.promisify(childProcess.execFile)(process.execPath, [
    "packages/cli/src/index.mjs", "engine", "step", "--instance", fixture.context.instanceManifestFilePath,
    "--input", JSON.stringify({ maxAttempts: files.length }), ...credentials,
  ]);

  assert.equal(JSON.parse(output.stdout).data.attemptsSettled, files.length);
  assert.equal(requests.length, files.filter(([, , token]) => token).length);

  for (const [name, , token] of files) {
    const [attempt] = (await fixture.call("listAttempts", { scheduleId: name })).items;
    const request = requests.find(({ envelope }) => envelope.scheduleId === name);

    if (token) {
      assert.equal(attempt.outcome, "accepted", name);
      assert.equal(request.authorization, "Bearer " + token, name);
    } else {
      assert.equal(attempt.code, "HTTP_CREDENTIAL_INVALID", name);
      assert.equal(attempt.effect, "none", name);
      assert.equal(request, undefined, name);
    }
  }
});

test.test("CLI file-backed credentials block on invalid contents and use an atomic replacement on deliberate retry", async (context) => {
  const requests = [];
  const fixture = await createDeliveryFixture(context);
  const endpoint = await createReceiver(context, requests);
  const credentialFilePath = path.join(path.dirname(fixture.databaseFilePath), "credential");
  const step = async () => {
    const output = await util.promisify(childProcess.execFile)(process.execPath, [
      "packages/cli/src/index.mjs", "engine", "step", "--instance", fixture.context.instanceManifestFilePath, "--credential-file", "key=" + credentialFilePath,
    ]);

    return JSON.parse(output.stdout);
  };

  await fixture.createAction("web", endpoint);
  await fixture.createSchedule("web", "web");
  fs.writeFileSync(credentialFilePath, "invalid token\n", { mode: 0o600 });
  assert.equal((await step()).data.attemptsStarted, 1);
  const delivery = (await fixture.call("listDeliveries")).items[0];

  assert.equal(delivery.state, "blocked");
  fs.writeFileSync(credentialFilePath + ".next", "replacement", { mode: 0o600 });
  fs.renameSync(credentialFilePath + ".next", credentialFilePath);
  assert.equal((await step()).data.attemptsStarted, 0);
  await fixture.call("retryDelivery", { requestId: "repair", deliveryId: delivery.deliveryId, expectedDeliveryRevision: delivery.deliveryRevision });
  await step();
  assert.equal(requests[0].authorization, "Bearer replacement");
  assert.equal((await fixture.call("listDeliveries")).items[0].state, "accepted");
});

test.test("A late callback cannot replace the receipt of a newer accepted attempt", async (context) => {
  const fixture = await createDeliveryFixture(context);
  const pending = Promise.withResolvers();
  let original;

  await fixture.createAction("receiver", { ...handler, replaySafety: { mode: "repeatSafe" } });
  await fixture.createSchedule("reminder", "receiver", { policies: { retry: { attemptTimeoutMs: 100, initialBackoffMs: 10 } } });

  const engine = await startEngine(fixture.context, {}, { handlers: { save(envelope) {
    const response = accept(envelope);

    response.receipt.receiptId = envelope.attemptId;
    if (original) return response;

    original = response;
    return pending.promise;
  } } });

  try {
    await waitUntil(async () => (await fixture.call("listDeliveries")).items[0]?.state === "accepted");
    pending.resolve(original);
    const attemptId = original.receipt.receiptId;

    await waitUntil(async () => (await fixture.call("getAttempt", { attemptId })).staleResult);
    const delivery = await fixture.call("getDelivery", { deliveryId: original.deliveryId });

    assert.equal(delivery.state, "accepted");
    assert.notEqual(delivery.lastAttemptId, attemptId);
    assert.equal(delivery.acceptanceReceipt.receiptId, delivery.lastAttemptId);
    assert.equal((await fixture.call("getAttempt", { attemptId })).receipt.receiptId, attemptId);
  } finally {
    await engine.stop();
  }
});

test.test("A contested settlement samples both clocks again and preserves the late receipt", async (context) => {
  const now = Date.now();
  let elapsed = 0;
  const fixture = await createDeliveryFixture(context, { clock: { now: () => now, monotonicNow: () => elapsed } });

  await fixture.createAction("receiver", handler);
  await fixture.createSchedule("reminder", "receiver", { policies: { retry: { attemptTimeoutMs: 100 } } });
  const store = await openSqliteStore({ databaseFilePath: fixture.databaseFilePath });
  const contended = Object.create(store);

  context.after(() => store.close());
  contended.settleAttempt = async (plan) => {
    if (elapsed) return store.settleAttempt(plan);

    elapsed = 100;
    return { committed: false, conflict: true };
  };

  const step = await fixture.scheduler.execute("stepEngine", {}, contended, { handlers: { save: accept } });
  const attempt = (await fixture.call("listAttempts")).items[0];

  assert.ok(step.ok);
  assert.equal(attempt.outcome, "uncertain");
  assert.equal(attempt.receipt.receiptId, attempt.deliveryId);
  assert.deepEqual(step.data.uncertainAttemptIds, [attempt.attemptId]);
  assert.equal((await fixture.call("listDeliveries")).items[0].state, "held");
});

test.test("A never-resolving credential lookup times out without sending or consuming the only slot forever", async (context) => {
  const fixture = await createDeliveryFixture(context, { settings: { maxActiveAttempts: 1 } });
  const requests = [];
  const endpoint = await createReceiver(context, requests);
  const provider = Promise.withResolvers();

  await fixture.createAction("web", { ...endpoint, replaySafety: { mode: "unproven" } });
  await fixture.createSchedule("web", "web", { policies: { retry: { attemptTimeoutMs: 100 } } });

  const step = await fixture.call("stepEngine", {}, { credentialProviders: { key: () => provider.promise } });
  const attempt = (await fixture.call("listAttempts")).items[0];

  assert.deepEqual(step.uncertainAttemptIds, []);
  assert.equal(attempt.outcome, "temporaryFailure");
  assert.equal(attempt.effect, "none");
  assert.equal((await fixture.call("listDeliveries")).items[0].state, "retrying");
  provider.resolve("valid");
  await timers.setTimeout(50);
  assert.equal(requests.length, 0);
});

test.test("Graceful shutdown fences an ignored abort and returns bounded recovery evidence", { timeout: 10000 }, async (context) => {
  const fixture = await createDeliveryFixture(context);
  const started = Promise.withResolvers();
  const ignored = Promise.withResolvers();

  await fixture.createAction("receiver", handler);
  await fixture.createSchedule("reminder", "receiver");
  const engine = await startEngine(fixture.context, {}, { handlers: { save(envelope, budget) {
    started.resolve({ envelope, signal: budget.signal });
    return ignored.promise;
  } } });
  const invocation = await started.promise;
  const stoppingAt = performance.now();
  const result = await engine.stop();

  assert.ok(performance.now() - stoppingAt < 6500);
  assert.equal(invocation.signal.aborted, true);
  assert.deepEqual(result.data.uncertainAttemptIds, [invocation.envelope.attemptId]);
  ignored.resolve(accept(invocation.envelope));
  await timers.setImmediate();
  await fixture.call("stepEngine");
  const delivery = await fixture.call("getDelivery", { deliveryId: invocation.envelope.deliveryId });

  assert.equal(delivery.state, "held");
  assert.equal(delivery.acceptanceReceipt, null);
});

function accept(envelope) {
  return {
    format: "agent-schedules/action-result", deliveryId: envelope.deliveryId, outcome: "accepted", effect: "accepted",
    receipt: {
      deliveryId: envelope.deliveryId, acceptanceBoundary: envelope.acceptanceBoundary,
      receiverId: "test", receiptId: envelope.deliveryId, acceptedAt: new Date().toISOString(),
    },
  };
}

async function createReceiver(context, requests) {
  const receiver = http.createServer(async (request, response) => {
    const chunks = [];

    for await (const chunk of request) chunks.push(chunk);
    const envelope = JSON.parse(Buffer.concat(chunks));

    requests.push({ envelope, authorization: request.headers.authorization });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ attemptId: envelope.attemptId, result: accept(envelope) }));
  });

  receiver.listen(0, "127.0.0.1");
  await events.once(receiver, "listening");
  context.after(() => receiver.close());

  return {
    kind: "http", url: "http://127.0.0.1:" + receiver.address().port, allowInsecureLoopback: true, credentialRef: "key",
    acceptanceBoundary: "endpointAccepted", replaySafety: { mode: "repeatSafe" },
  };
}

async function waitUntil(predicate) {
  const deadline = performance.now() + 4000;

  while (!await predicate()) {
    if (performance.now() > deadline) assert.fail("Timed out waiting for host progress");
    await timers.setTimeout(10);
  }
}
