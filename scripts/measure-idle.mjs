import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as timers from "node:timers/promises";

import { createScheduler } from "../packages/core/src/index.mjs";

const adapter = () => ({ outcome: "accepted", effect: "accepted" });

console.log(process.version, process.platform, process.arch, os.cpus()[0].model, process.versions.sqlite);

for (const retained of [0, 1000, 5000]) {
  const instanceDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "measure-idle-"));

  try {
    await measureIdle(instanceDirPath, retained);
  } finally {
    fs.rmSync(instanceDirPath, { recursive: true, force: true });
  }
}

async function measureIdle(instanceDirPath, retained) {
  const databaseFilePath = path.join(instanceDirPath, "data.sqlite");
  const context = { instanceManifestFilePath: path.join(instanceDirPath, "manifest.json") };
  let now = Date.now() - retained * 60000;
  const scheduler = createScheduler({ adapter, clock: { now: () => now, monotonicNow: () => performance.now() } });

  await call("createInstance", {
    requestId: "initialize", instanceId: "measure", manifestFilePath: context.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath } },
  });

  if (retained) {
    await call("createAction", {
      requestId: "action", actionId: "stub", config: {
        kind: "command", executableFilePath: process.execPath, workingDirPath: instanceDirPath,
        arguments: [], acceptanceBoundary: "commandCompleted", replaySafety: { mode: "repeatSafe" },
      },
    });
    await call("createSchedule", {
      requestId: "create", scheduleId: "interval",
      definition: { time: { kind: "interval", everyMs: 60000 }, action: { actionId: "stub" }, destination: null, payload: null },
    });

    for (let minute = 0; minute < retained; minute += 1) {
      now += 60000;
      const step = await call("stepEngine", {});

      assert.equal(step.attemptsSettled, 1);
    }

    await call("cancelSchedule", { requestId: "cancel", scheduleId: "interval", expectedControlRevision: "1" });
  }

  const database = new sqlite.DatabaseSync(databaseFilePath, { readOnly: true });

  try {
    assert.equal(database.prepare("SELECT count(*) AS count FROM records WHERE collection='deliveries' AND state='accepted'").get().count, retained);
    assert.equal(database.prepare("SELECT count(*) AS count FROM records WHERE collection='attempts' AND active=0").get().count, retained);
  } finally {
    database.close();
  }

  const engine = await createScheduler({ adapter }).startEngine(context);

  try {
    const status = engine.started.data;

    assert.equal(status.unresolvedDeliveryCount, 0);
    assert.equal(status.activeAttemptCount, 0);
    assert.equal(status.nextEvaluationAt, null);
    await timers.setTimeout(2000);

    const samples = [];

    for (let sample = 0; sample < 3; sample += 1) {
      const start = performance.now();
      const baseline = process.cpuUsage();

      await timers.setTimeout(10000);

      const usage = process.cpuUsage(baseline);
      const elapsedMs = performance.now() - start;

      samples.push(Number(((usage.user + usage.system) / (elapsedMs * 10)).toFixed(3)));
    }

    console.log({ retained, samples });
  } finally {
    const completion = await engine.stop();

    assert.equal(completion.ok, true, JSON.stringify(completion.error));
  }

  async function call(operation, input) {
    const result = await scheduler.execute(operation, input, context);

    assert.equal(result.ok, true, JSON.stringify(result.error));

    return result.data;
  }
}
