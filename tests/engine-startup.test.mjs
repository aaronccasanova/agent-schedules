import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";
import * as url from "node:url";

import { createError } from "../packages/core/src/common.mjs";
import { createScheduler } from "../packages/core/src/index.mjs";
import { defaultsSettings } from "../packages/core/src/schema.mjs";
import { validateResult } from "../packages/core/src/validation.mjs";
import { createSqliteStore, openSqliteStore, storageFormat } from "../packages/storage-sqlite/src/index.mjs";

const rootDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const cliFilePath = path.join(rootDirPath, "packages/cli/src/index.mjs");
const now = "2026-12-16T12:00:00.000Z";

for (const faultCase of [
  { point: "beforeCommit", outcome: "noEffect", acquisitionOutcome: "notCommitted", ownerEpoch: "0" },
  { point: "afterCommit", outcome: "unknown", acquisitionOutcome: "unknown", ownerEpoch: "1" },
]) {
  test.test(`startup reports acquisition evidence after ${faultCase.point} failure`, async (context) => {
    let injectFailure = true;
    const fixture = await createFixture(context, {
      fault(point) {
        if (injectFailure && point === `acquireLease:${faultCase.point}`) {
          throw createError("STORAGE_UNAVAILABLE", "Injected acquisition failure.", { phase: "storage" }, true);
        }
      },
    });

    await assert.rejects(fixture.scheduler.startEngine(fixture.store), (error) => {
      assert.equal(error.code, "STORAGE_UNAVAILABLE");
      assert.equal(error.retryable, true);
      assert.equal(error.outcome, faultCase.outcome);
      assert.equal(error.details.phase, "storage");
      assert.equal(error.details.startupPhase, "acquisition");
      assert.equal(error.details.acquisitionOutcome, faultCase.acquisitionOutcome);
      assert.equal(error.details.expectedOwnerEpoch, null);
      assert.equal(error.details.statusOperation, "getEngineStatus");
      assert.match(error.details.expectedOwnerId, /^[0-9a-f-]{36}$/);

      return true;
    });

    injectFailure = false;

    const status = await fixture.scheduler.execute("getEngineStatus", {}, fixture.store);

    assert.equal(status.data.ownerEpoch, faultCase.ownerEpoch);
    assert.equal(status.data.status, faultCase.ownerEpoch === "0" ? "stopped" : "running");

    if (faultCase.ownerEpoch === "1") {
      await assert.rejects(fixture.scheduler.startEngine(fixture.store), { code: "ENGINE_BUSY", outcome: "noEffect" });
      return;
    }

    const engine = await fixture.scheduler.startEngine(fixture.store);

    assert.equal(engine.started.data.ownerEpoch, "1");
    assert.equal((await engine.stop()).ok, true);
  });
}

for (const failureCase of [
  { query: "SELECT body FROM counters", code: "DEADLINE_EXCEEDED" },
  { query: "min(due_at)", code: "ERR_SQLITE_ERROR" },
  { query: "SELECT body,token FROM instance", code: null },
]) {
  test.test(`startup rolls back a failed read of ${failureCase.query}`, async (context) => {
    const fixture = await createFixture(context);
    const prepare = sqlite.DatabaseSync.prototype.prepare;

    context.mock.method(sqlite.DatabaseSync.prototype, "prepare", function (statement, ...options) {
      if (!statement.includes(failureCase.query)) return prepare.call(this, statement, ...options);
      if (failureCase.code === "DEADLINE_EXCEEDED") throw createError(failureCase.code, "Initial read expired.", { phase: "read", marker: "retained" }, true);

      throw Object.assign(new Error("Uncontrolled private read diagnostic"), { code: failureCase.code });
    });

    await assert.rejects(fixture.scheduler.startEngine(fixture.store), (error) => {
      assert.equal(error.details.startupPhase, "acquisition");
      assert.equal(error.details.expectedOwnerEpoch, null);
      assert.equal(error.details.statusOperation, "getEngineStatus");
      assert.equal(error.details.acquisitionOutcome, failureCase.code ? "notCommitted" : "unknown");
      assert.equal(error.outcome, failureCase.code ? "noEffect" : "unknown");
      assert.equal(error.retryable, Boolean(failureCase.code));

      if (failureCase.code === "DEADLINE_EXCEEDED") {
        assert.equal(error.code, "DEADLINE_EXCEEDED");
        assert.equal(error.message, "Initial read expired.");
        assert.equal(error.details.phase, "read");
        assert.equal(error.details.marker, "retained");
      } else {
        assert.equal(error.code, failureCase.code ? "STORAGE_UNAVAILABLE" : "INTERNAL_ERROR");
        assert.doesNotMatch(error.message, /private read diagnostic/);
      }

      return true;
    });

    context.mock.restoreAll();

    const status = await fixture.scheduler.execute("getEngineStatus", {}, fixture.store);

    assert.equal(status.data.status, "stopped");
    assert.equal(status.data.ownerEpoch, "0");
    assert.equal(status.data.activeAttemptCount, 0);

    const engine = await fixture.scheduler.startEngine(fixture.store);

    assert.equal(engine.started.data.ownerEpoch, "1");
    assert.equal((await engine.stop()).ok, true);
  });
}

test.test("owned-store cleanup failure cannot replace a rolled-back acquisition error", async (context) => {
  const { scheduler, manifestFilePath } = await createManifestFixture(context);
  const prepare = sqlite.DatabaseSync.prototype.prepare;
  const close = sqlite.DatabaseSync.prototype.close;
  let closeAttempts = 0;
  let startupFailed = false;

  context.mock.method(sqlite.DatabaseSync.prototype, "prepare", function (statement, ...options) {
    if (statement === "SELECT body FROM counters WHERE id=1") {
      startupFailed = true;

      throw createError("DEADLINE_EXCEEDED", "Initial counter read expired.", {}, true);
    }

    return prepare.call(this, statement, ...options);
  });
  context.mock.method(sqlite.DatabaseSync.prototype, "close", function (...arguments_) {
    close.call(this, ...arguments_);

    if (!startupFailed) return;

    closeAttempts += 1;

    throw new Error("Injected close failure");
  });

  await assert.rejects(scheduler.startEngine({ instanceManifestFilePath: manifestFilePath }), (error) => {
    assert.equal(error.code, "DEADLINE_EXCEEDED");
    assert.equal(error.message, "Initial counter read expired.");
    assert.equal(error.outcome, "noEffect");
    assert.equal(error.details.startupPhase, "acquisition");
    assert.equal(error.details.acquisitionOutcome, "notCommitted");
    assert.equal(error.details.expectedOwnerEpoch, null);

    return true;
  });

  assert.equal(closeAttempts, 1);
});

test.test("a lost COMMIT response overrides a structured noEffect claim", async (context) => {
  const fixture = await createFixture(context);
  const executeSql = sqlite.DatabaseSync.prototype.exec;

  context.mock.method(sqlite.DatabaseSync.prototype, "exec", function (statement, ...options) {
    const result = executeSql.call(this, statement, ...options);

    if (statement === "COMMIT") throw createError("STORAGE_UNAVAILABLE", "Lost commit response.", {}, true);

    return result;
  });

  const result = await fixture.scheduler.execute("stepEngine", {}, fixture.store);

  assert.equal(result.ok, false);
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.startupPhase, "acquisition");
  assert.equal(result.error.details.acquisitionOutcome, "unknown");
  assert.equal(result.error.details.expectedOwnerEpoch, null);
  assert.equal((await fixture.store.getLease()).ownerId, result.error.details.expectedOwnerId);
});

test.test("a takeover before startup returns cannot replace the acquired observation", { timeout: 5000 }, async (context) => {
  const fixture = await createFixture(context);
  const successor = await openSqliteStore({ databaseFilePath: fixture.store.databaseFilePath });
  const store = Object.create(fixture.store);
  let elapsed = 0;
  let originalOwnerId;
  const scheduler = createScheduler({ clock: { now: () => Date.parse(now) + elapsed, monotonicNow: () => elapsed } });

  context.after(() => successor.close());
  store.acquireLease = async (input) => {
    const owner = await fixture.store.acquireLease(input);

    originalOwnerId = input.ownerId;
    elapsed = 10000;
    await successor.acquireLease({ ownerId: "successor", now: owner.leaseExpiresAt });

    return owner;
  };

  const engine = await scheduler.startEngine(store);
  const result = await engine.completion;

  validateResult("getEngineStatus", engine.started);
  assert.equal(engine.started.observedAt, now);
  assert.equal(engine.started.data.observedAt, now);
  assert.equal(engine.started.data.status, "running");
  assert.equal(engine.started.data.ownerId, originalOwnerId);
  assert.equal(engine.started.data.ownerEpoch, "1");
  assert.equal(result.error.code, "ENGINE_BUSY");
  assert.equal(result.error.details.expectedOwnerId, originalOwnerId);
  assert.equal(result.error.details.expectedOwnerEpoch, "1");
  assert.equal(result.error.details.ownershipLoss.reason, "ownerChanged");
  assert.equal(result.error.details.ownershipLoss.observedOwnerEpoch, "2");
  assert.equal((await successor.getLease()).ownerId, "successor");
});

test.test("a bounded step keeps its acquisition counter and reads metrics only for final status", async (context) => {
  const fixture = await createFixture(context);
  const store = Object.create(fixture.store);
  const upperPositions = [];

  await fixture.store.commitManagement({ counters: { schedules: "9007199254740993" } });
  store.acquireLease = async (input) => {
    const owner = await fixture.store.acquireLease(input);

    assert.equal(owner.metrics, null);
    await fixture.store.commitManagement({ counters: { schedules: "9007199254740994" } });

    return owner;
  };
  store.getCalendarSchedules = async (input) => {
    upperPositions.push(input.upperPosition);

    return fixture.store.getCalendarSchedules(input);
  };

  const result = await fixture.scheduler.execute("stepEngine", {}, store);

  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(upperPositions, ["9007199254740993"]);
  validateResult("stepEngine", result);
});

test.test("a loop failure before any delivery reports the acquired epoch despite lease release", async (context) => {
  const fixture = await createFixture(context);
  const storeContext = Object.create(fixture.store);

  storeContext.getInstance = async () => { throw createError("STORAGE_UNAVAILABLE", "Loop read unavailable.", {}, true); };

  const engine = await fixture.scheduler.startEngine(storeContext);
  const result = await engine.completion;
  const lease = await fixture.store.getLease();

  assert.equal(result.ok, false);
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.acquisitionOutcome, "committed");
  assert.equal(result.error.details.expectedOwnerEpoch, "1");
  assert.equal(result.error.details.startupPhase, undefined);
  assert.equal(lease.ownerId, null);
  assert.equal(lease.ownerEpoch, "1");
});

test.test("a final status read failure retains ownership evidence in its completion rejection", async (context) => {
  const fixture = await createFixture(context);
  const storeContext = Object.create(fixture.store);

  storeContext.getEngineMetrics = async () => { throw new Error("Injected final status failure"); };

  const engine = await fixture.scheduler.startEngine(storeContext);

  await assert.rejects(engine.stop(), (error) => {
    assert.equal(error.code, "INTERNAL_ERROR");
    assert.equal(error.outcome, "unknown");
    assert.equal(error.details.acquisitionOutcome, "committed");
    assert.equal(error.details.startupPhase, undefined);

    return true;
  });
});

test.test("an idle successor inherits the checkpoint until its first evaluation at the same instant", async (context) => {
  const clock = { now: () => Date.parse(now), monotonicNow: () => performance.now() };
  const fixture = await createEvaluationFixture(context, createScheduler({ clock }));

  await createExpiredSchedule(fixture, "first");

  const first = await fixture.scheduler.execute("stepEngine", {}, fixture.instanceContext);

  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(first.data.engine.lastReconciliationAt, now);
  assert.equal(first.data.engine.lastReconciliationOwnerEpoch, "1");

  let idleStatus;
  const scheduler = createScheduler({
    clock,
    async wait() {
      if (idleStatus) {
        engine.stop();
        return;
      }

      idleStatus = await scheduler.execute("getEngineStatus", {}, fixture.instanceContext);
      await createExpiredSchedule(fixture, "second");
    },
  });
  const engine = await scheduler.startEngine(fixture.instanceContext);
  const completion = await engine.completion;

  assert.equal(completion.ok, true, JSON.stringify(completion.error));

  for (const observation of [engine.started, idleStatus]) {
    validateResult("getEngineStatus", observation);
    assert.equal(observation.data.status, "running");
    assert.equal(observation.data.ownerEpoch, "2");
    assert.equal(observation.data.lastReconciliationAt, now);
    assert.equal(observation.data.lastReconciliationOwnerEpoch, "1");
  }

  validateResult("runEngine", completion);
  assert.equal(completion.data.engine.lastReconciliationAt, now);
  assert.equal(completion.data.engine.lastReconciliationOwnerEpoch, "2");
  assert.equal(completion.data.engine.unresolvedDeliveryCount, 0);
});

test.test("an untracked writer invalidates attribution even when it carries the same timestamp", async (context) => {
  const { scheduler, store } = await createFixture(context);
  const database = new sqlite.DatabaseSync(store.databaseFilePath);

  context.after(() => database.close());

  // A pre-attribution lease has only the historical time.
  database.prepare("UPDATE lease SET body=json_set(json_remove(body,'$.lastReconciliationOwnerEpoch'),'$.lastReconciliationAt',?)").run(now);

  const original = await scheduler.execute("getEngineStatus", {}, store);

  assert.equal(original.data.lastReconciliationAt, now);
  assert.equal(original.data.lastReconciliationOwnerEpoch, null);

  const owner = await store.acquireLease({ ownerId: "tracked", now });

  await store.commitEvaluation({ owner, now, reconciliation: { lastSchedulePosition: "1" } });
  await store.releaseLease(owner);
  assert.equal((await store.getLease()).lastReconciliationOwnerEpoch, "1");

  // An older owner advances the epoch and writes the same time, preserving unknown JSON fields.
  database.prepare("UPDATE lease SET body=json_set(body,'$.ownerEpoch','2','$.lastReconciliationAt',?)").run(now);

  const mixed = await scheduler.execute("getEngineStatus", {}, store);
  const engine = await scheduler.startEngine(store);
  const completion = await engine.stop();

  assert.equal(mixed.data.ownerEpoch, "2");
  assert.equal(engine.started.data.ownerEpoch, "3");

  for (const status of [mixed.data, engine.started.data, completion.data.engine]) {
    assert.equal(status.lastReconciliationAt, now);
    assert.equal(status.lastReconciliationOwnerEpoch, null);
  }
});

test.test("CLI rolls back a failed startup observation and permits immediate acquisition", async (context) => {
  const fixture = await createManifestFixture(context);
  const preloadFilePath = path.join(fixture.temporaryDirPath, "fail-observation.mjs");

  fs.writeFileSync(preloadFilePath, `import * as sqlite from "node:sqlite";

const prepare = sqlite.DatabaseSync.prototype.prepare;

sqlite.DatabaseSync.prototype.prepare = function (statement, ...options) {
  if (statement.includes("min(due_at)")) {
    throw Object.assign(new Error("Injected private observation failure"), { code: "ERR_SQLITE_ERROR" });
  }

  return prepare.call(this, statement, ...options);
};
`);

  const failed = invokeCli(["engine", "run", "--instance", fixture.manifestFilePath], ["--import", preloadFilePath]);

  assert.equal(failed.status, 3, failed.stderr);
  assert.equal(failed.stdout.trim().split("\n").length, 1);

  const result = JSON.parse(failed.stdout);

  assert.equal(result.operation, "runEngine");
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "STORAGE_UNAVAILABLE");
  assert.equal(result.error.outcome, "noEffect");
  assert.equal(result.error.retryable, true);
  assert.equal(result.error.details.startupPhase, "acquisition");
  assert.equal(result.error.details.acquisitionOutcome, "notCommitted");
  assert.equal(result.error.details.expectedOwnerEpoch, null);
  assert.equal(result.error.details.statusOperation, "getEngineStatus");
  assert.doesNotMatch(failed.stdout, /private observation/);

  const status = JSON.parse(invokeCli(["engine", "status", "--instance", fixture.manifestFilePath]).stdout);

  assert.equal(status.data.status, "stopped");
  assert.equal(status.data.ownerId, null);
  assert.equal(status.data.ownerEpoch, "0");

  const retry = invokeCli(["engine", "step", "--instance", fixture.manifestFilePath]);

  assert.equal(retry.status, 0, retry.stderr);

  const idle = JSON.parse(retry.stdout);

  assert.equal(idle.data.engine.ownerEpoch, "1");
  assert.equal(idle.data.engine.lastReconciliationAt, null);
  assert.equal(idle.data.engine.lastReconciliationOwnerEpoch, null);
});

test.test("CLI reports the acquired owner and prior checkpoint before a failed first loop read", async (context) => {
  const fixture = await createEvaluationFixture(context);
  const preloadFilePath = path.join(fixture.temporaryDirPath, "fail-loop-read.mjs");

  await createExpiredSchedule(fixture, "expired");

  const step = JSON.parse(invokeCli(["engine", "step", "--instance", fixture.manifestFilePath]).stdout);

  assert.equal(step.ok, true, JSON.stringify(step.error));
  assert.equal(step.data.attemptsStarted, 0);
  assert.equal(step.data.engine.lastReconciliationOwnerEpoch, "1");
  assert.ok(step.data.engine.lastReconciliationAt);

  fs.writeFileSync(preloadFilePath, `import * as sqlite from "node:sqlite";

const executeSql = sqlite.DatabaseSync.prototype.exec;
const prepare = sqlite.DatabaseSync.prototype.prepare;
let committed = false;

sqlite.DatabaseSync.prototype.exec = function (statement, ...options) {
  const result = executeSql.call(this, statement, ...options);

  if (statement === "COMMIT") committed = true;

  return result;
};

sqlite.DatabaseSync.prototype.prepare = function (statement, ...options) {
  if (committed && statement === "SELECT body,token FROM instance WHERE id=1") {
    throw new Error("Injected private loop read failure");
  }

  return prepare.call(this, statement, ...options);
};
`);

  const failed = invokeCli(["engine", "run", "--instance", fixture.manifestFilePath], ["--import", preloadFilePath]);

  assert.equal(failed.status, 5, failed.stderr);
  assert.doesNotMatch(failed.stdout, /private loop/);

  const results = failed.stdout.trim().split("\n").map((line) => JSON.parse(line));

  assert.equal(results.length, 2);

  const [started, completion] = results;

  assert.equal(started.operation, "getEngineStatus");
  assert.equal(started.ok, true);
  assert.equal(started.data.status, "running");
  assert.equal(started.data.ownerEpoch, "2");
  assert.equal(started.data.lastReconciliationAt, step.data.engine.lastReconciliationAt);
  assert.equal(started.data.lastReconciliationOwnerEpoch, "1");
  assert.equal(completion.operation, "runEngine");
  assert.equal(completion.ok, false);
  assert.equal(completion.error.code, "INTERNAL_ERROR");
  assert.equal(completion.error.outcome, "unknown");
  assert.equal(completion.error.details.startupPhase, undefined);
  assert.equal(completion.error.details.acquisitionOutcome, "committed");
  assert.equal(completion.error.details.expectedOwnerId, started.data.ownerId);
  assert.equal(completion.error.details.expectedOwnerEpoch, started.data.ownerEpoch);
  assert.equal(completion.error.details.statusOperation, "getEngineStatus");

  const status = JSON.parse(invokeCli(["engine", "status", "--instance", fixture.manifestFilePath]).stdout);

  assert.equal(status.data.status, "stopped");
  assert.equal(status.data.ownerId, null);
  assert.equal(status.data.ownerEpoch, "2");
  assert.equal(status.data.lastReconciliationOwnerEpoch, "1");
});

async function createExpiredSchedule(fixture, scheduleId) {
  // An expired occurrence produces a checkpoint without invoking the command.
  const schedule = await fixture.scheduler.execute("createSchedule", {
    requestId: `create-${scheduleId}`, scheduleId, definition: {
      time: { kind: "at", at: "2000-01-01T00:00:00.000Z" }, action: { actionId: "action" },
      destination: {}, payload: {}, policies: { maximumLatenessMs: 1 },
    },
  }, fixture.instanceContext);

  assert.equal(schedule.ok, true, JSON.stringify(schedule.error));
}

async function createEvaluationFixture(context, scheduler = createScheduler()) {
  const fixture = await createManifestFixture(context, scheduler);
  const instanceContext = { instanceManifestFilePath: fixture.manifestFilePath };
  const action = await scheduler.execute("createAction", {
    requestId: "create-action", actionId: "action", config: {
      kind: "command", executableFilePath: process.execPath, arguments: [], workingDirPath: fixture.temporaryDirPath,
      acceptanceBoundary: "commandCompleted", replaySafety: { mode: "unproven" },
    },
  }, instanceContext);

  assert.equal(action.ok, true, JSON.stringify(action.error));

  return { ...fixture, instanceContext };
}

async function createManifestFixture(context, scheduler = createScheduler()) {
  const temporaryDirPath = createTemporaryDirectory(context);
  const manifestFilePath = path.join(temporaryDirPath, "instance.json");
  const created = await scheduler.execute("createInstance", {
    requestId: "create-startup-fixture", instanceId: "startup",
    manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath: path.join(temporaryDirPath, "instance.sqlite") } },
  });

  assert.equal(created.ok, true, JSON.stringify(created.error));

  return { temporaryDirPath, manifestFilePath, scheduler };
}

async function createFixture(context, storeOptions = {}) {
  const temporaryDirPath = createTemporaryDirectory(context);
  const instance = {
    instanceId: "startup", storageFormat, storageDriver: "sqlite", createdAt: now,
    controlRevision: "1", historyId: "startup-history", settings: { ...defaultsSettings },
  };
  const store = await createSqliteStore({ databaseFilePath: path.join(temporaryDirPath, "instance.sqlite"), instance, ...storeOptions });

  context.after(() => store.close());

  return { store, scheduler: createScheduler({ clock: { now: () => Date.parse(now), monotonicNow: () => performance.now() } }) };
}

function createTemporaryDirectory(context) {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-startup-"));

  context.after(() => fs.rmSync(temporaryDirPath, { recursive: true, force: true }));

  return temporaryDirPath;
}

function invokeCli(arguments_, runtimeArguments = []) {
  return childProcess.spawnSync(process.execPath, [...runtimeArguments, cliFilePath, ...arguments_], { encoding: "utf8", timeout: 3000 });
}
