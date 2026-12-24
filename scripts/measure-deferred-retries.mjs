import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as timers from "node:timers/promises";

import { createScheduler } from "../packages/core/src/index.mjs";

const scheduleCount = 500;
const backoffMs = 300_000;
const warmupMs = 2_500;
const sampleMs = 10_000;
const sampleCount = 2;

await main();

async function main() {
  const seeding = process.argv[2] === "--seed";
  const temporaryDirPath = seeding ? process.argv[3] : fs.mkdtempSync(path.join(os.tmpdir(), "measure-retries-"));
  const instanceDirPath = path.join(temporaryDirPath, "instance");
  const databaseFilePath = path.join(instanceDirPath, "data.sqlite");
  const context = { instanceManifestFilePath: path.join(instanceDirPath, "manifest.json") };

  if (seeding) {
    fs.mkdirSync(instanceDirPath);
    await seedRetries({ instanceDirPath, databaseFilePath, context });
    return;
  }

  try {
    // Keep setup allocations and garbage collection out of the measured process.
    childProcess.execFileSync(process.execPath, [import.meta.filename, "--seed", temporaryDirPath], { stdio: "inherit" });

    verifyRetries(databaseFilePath, Date.now() + warmupMs + sampleCount * sampleMs);
    const cpuPercent = await measureRetries(context);
    verifyRetries(databaseFilePath, Date.now());

    console.log({
      node: process.version, sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch,
      cpu: os.cpus()[0].model, scheduleCount, backoffMs, warmupMs, sampleMs, cpuPercent,
    });
  } finally {
    fs.rmSync(temporaryDirPath, { recursive: true, force: true });
  }
}

async function seedRetries({ instanceDirPath, databaseFilePath, context }) {
  let attempts = 0;
  const scheduler = createScheduler({
    random: () => 1,
    adapter() {
      attempts += 1;
      return { outcome: "busy", effect: "none" };
    },
  });

  await call("createInstance", {
    requestId: "initialize", instanceId: "measure", manifestFilePath: context.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath } },
  });

  await call("createAction", {
    requestId: "action", actionId: "stub", config: {
      kind: "command", executableFilePath: process.execPath, workingDirPath: instanceDirPath,
      arguments: [], acceptanceBoundary: "commandCompleted", replaySafety: { mode: "repeatSafe" },
    },
  });

  for (let start = 0; start < scheduleCount; start += 100) {
    const operations = Array.from({ length: Math.min(100, scheduleCount - start) }, (_, offset) => ({
      kind: "create", scheduleId: `once-${start + offset}`,
      definition: {
        time: { kind: "after", delayMs: 1 }, action: { actionId: "stub" }, destination: null, payload: null,
        policies: { retry: { initialBackoffMs: backoffMs, maxBackoffMs: backoffMs } },
      },
    }));

    await call("applyDefinitions", { requestId: `batch-${start}`, document: { format: "agent-schedules/definitions", operations } });
  }

  const engine = await scheduler.startEngine(context);
  const deadline = performance.now() + 60_000;

  try {
    while (attempts < scheduleCount && performance.now() < deadline) await timers.setTimeout(50);
    assert.equal(attempts, scheduleCount);
  } finally {
    const completion = await engine.stop();

    assert.equal(completion.ok, true, JSON.stringify(completion.error));
  }

  async function call(operation, input) {
    const result = await scheduler.execute(operation, input, context);

    assert.equal(result.ok, true, JSON.stringify(result.error));
  }
}

function verifyRetries(databaseFilePath, cutoffMs) {
  const database = new sqlite.DatabaseSync(databaseFilePath, { readOnly: true });

  try {
    const deferred = database.prepare(`SELECT count(*) AS count FROM records
      WHERE collection='deliveries' AND state='retrying' AND due_at>?`).get(new Date(cutoffMs).toISOString());
    const attempts = database.prepare("SELECT count(*) AS count FROM records WHERE collection='attempts'").get();

    assert.equal(deferred.count, scheduleCount);
    assert.equal(attempts.count, scheduleCount);
  } finally {
    database.close();
  }
}

async function measureRetries(context) {
  const scheduler = createScheduler({ adapter: () => assert.fail("Unexpected retry") });
  const engine = await scheduler.startEngine(context);
  const cpuPercent = [];

  try {
    assert.equal(engine.started.data.activeAttemptCount, 0);
    assert.equal(engine.started.data.unresolvedDeliveryCount, scheduleCount);
    assert.equal(engine.started.data.nextEvaluationAt, null);

    await timers.setTimeout(warmupMs);

    for (let sample = 0; sample < sampleCount; sample += 1) {
      const startedAt = performance.now();
      const baseline = process.cpuUsage();

      await timers.setTimeout(sampleMs);

      const usage = process.cpuUsage(baseline);
      const elapsedMs = performance.now() - startedAt;

      cpuPercent.push(Number(((usage.user + usage.system) / (elapsedMs * 10)).toFixed(3)));
    }
  } finally {
    const completion = await engine.stop();

    assert.equal(completion.ok, true, JSON.stringify(completion.error));
  }

  return cpuPercent;
}
