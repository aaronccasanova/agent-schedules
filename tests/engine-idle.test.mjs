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
