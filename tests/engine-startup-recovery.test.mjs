import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import { createScheduler } from "../packages/core/src/index.mjs";
import { openSqliteStore } from "../packages/storage-sqlite/src/index.mjs";

test.test("AS-023/024 a crash after acquisition but before startup output preserves the lease and unsettled work", { timeout: 15000 }, async (context) => {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-startup-recovery-"));
  const databaseFilePath = path.join(temporaryDirPath, "instance.sqlite");
  const effectsFilePath = path.join(temporaryDirPath, "effects.ndjson");
  const instance = { instanceManifestFilePath: path.join(temporaryDirPath, "instance.json") };
  let now = Date.parse("2026-12-21T12:00:00.000Z");
  const scheduler = createScheduler({ clock: { now: () => now, monotonicNow: () => performance.now() } });

  context.after(() => fs.rmSync(temporaryDirPath, { recursive: true, force: true }));

  await call("createInstance", {
    requestId: "create-instance", instanceId: "startup", manifestFilePath: instance.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath } },
  });
  await call("createAction", {
    requestId: "create-action", actionId: "record", config: {
      kind: "command", executableFilePath: process.execPath, workingDirPath: temporaryDirPath,
      arguments: ["-e", 'const fs = require("node:fs"); fs.appendFileSync("effects.ndjson", fs.readFileSync(0))'],
      acceptanceBoundary: "commandCompleted", replaySafety: { mode: "unproven" },
    },
  });
  await call("createSchedule", {
    requestId: "create-schedule", scheduleId: "once", definition: {
      time: { kind: "at", at: new Date(now).toISOString() }, action: { actionId: "record" }, destination: null, payload: null,
    },
  });

  // The command ran, but the first owner never committed its result.
  const firstStart = JSON.parse(crashEngineAt("settlement:beforeWrite"));
  const effects = fs.readFileSync(effectsFilePath, "utf8");
  const envelope = JSON.parse(effects);
  const pending = await call("getAttempt", { attemptId: envelope.attemptId });

  assert.equal(pending.ownerEpoch, "1");
  assert.equal(pending.outcome, null);

  now = Date.parse(firstStart.data.leaseExpiresAt);
  assert.equal(crashEngineAt("acquireLease:afterCommit"), "");

  const interrupted = await call("getEngineStatus");

  assert.equal(interrupted.status, "running");
  assert.equal(interrupted.ownerEpoch, "2");
  assert.equal(interrupted.lastReconciliationOwnerEpoch, "1");
  assert.equal(interrupted.activeAttemptCount, 1);
  assert.equal(interrupted.unresolvedDeliveryCount, 1);
  assert.deepEqual(await call("getAttempt", { attemptId: pending.attemptId }), pending);

  now = Date.parse(interrupted.leaseExpiresAt) - 1;
  const early = await scheduler.execute("stepEngine", {}, instance);

  assert.equal(early.error.code, "ENGINE_BUSY");
  assert.equal(early.error.outcome, "noEffect");

  now += 1;
  const contenders = await Promise.allSettled([scheduler.startEngine(instance), scheduler.startEngine(instance)]);
  const winners = contenders.filter((contender) => contender.status === "fulfilled");

  try {
    assert.equal(winners.length, 1);
    assert.equal(contenders.find((contender) => contender.status === "rejected").reason.code, "ENGINE_BUSY");

    const started = winners[0].value.started.data;

    assert.equal(started.ownerEpoch, "3");
    assert.equal(started.activeAttemptCount, 1);
    assert.equal(started.unresolvedDeliveryCount, 1);

    const store = await openSqliteStore({ databaseFilePath });

    try {
      await assert.rejects(store.renewLease(interrupted, started.observedAt), { code: "ENGINE_BUSY" });
      assert.equal(await store.releaseLease(interrupted), false);
      assert.equal((await store.getLease()).ownerId, started.ownerId);
    } finally {
      await store.close();
    }
  } finally {
    const completions = await Promise.all(winners.map((winner) => winner.value.stop()));

    for (const completion of completions) assert.equal(completion.ok, true, JSON.stringify(completion.error));
  }

  const attempt = await call("getAttempt", { attemptId: pending.attemptId });
  const delivery = await call("getDelivery", { deliveryId: envelope.deliveryId });

  assert.equal(attempt.outcome, "uncertain");
  assert.equal(attempt.effect, "possible");
  assert.equal(attempt.code, "RECOVERY_UNCERTAIN");
  assert.equal(delivery.state, "held");
  assert.equal(delivery.uncertainEffect, true);
  assert.equal(delivery.lastAttemptId, pending.attemptId);

  now += 60000;
  assert.equal((await call("stepEngine")).attemptsStarted, 0);
  assert.deepEqual((await call("listAttempts")).items, [attempt]);
  assert.equal(fs.readFileSync(effectsFilePath, "utf8"), effects);

  async function call(operation, input = {}) {
    const result = await scheduler.execute(operation, input, instance);

    assert.equal(result.ok, true, JSON.stringify(result.error));

    return result.data;
  }

  function crashEngineAt(point) {
    const coreUrl = new URL("../packages/core/src/index.mjs", import.meta.url);
    const child = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", `
      import * as fs from "node:fs";

      const { createScheduler } = await import(process.argv[1]);
      const scheduler = createScheduler({
        clock: { now: () => Number(process.argv[3]), monotonicNow: () => performance.now() },
        fault(point) {
          if (point === process.argv[4]) process.kill(process.pid, "SIGKILL");
        },
      });
      const engine = await scheduler.startEngine({ instanceManifestFilePath: process.argv[2] });

      fs.writeSync(1, JSON.stringify(engine.started));
      await engine.completion;
    `, coreUrl.href, instance.instanceManifestFilePath, String(now), point], { encoding: "utf8", timeout: 5000 });

    assert.ifError(child.error);
    assert.equal(child.signal, "SIGKILL", child.stderr);

    return child.stdout;
  }
});
