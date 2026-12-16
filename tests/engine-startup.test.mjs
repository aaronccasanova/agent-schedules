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
import { createSqliteStore, storageFormat } from "../packages/storage-sqlite/src/index.mjs";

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
  { method: "getUpperPosition", phase: "initialization", structured: true },
  { method: "getBacklog", phase: "observation", structured: false },
  { method: "getUpperPosition", phase: "initialization", structured: false, rawCode: "ERR_SQLITE_ERROR" },
]) {
  test.test(`startup ${failureCase.phase} ${failureCase.rawCode ?? "read"} failure preserves committed ownership evidence`, async (context) => {
    const fixture = await createFixture(context);
    const storeContext = Object.create(fixture.store);
    let closed = false;

    storeContext.close = async () => { closed = true; };
    storeContext[failureCase.method] = async () => {
      if (failureCase.structured) throw createError("DEADLINE_EXCEEDED", "Initial read expired.", { phase: "read", marker: "retained" }, true);

      throw Object.assign(new Error("Uncontrolled private read diagnostic"), failureCase.rawCode ? { code: failureCase.rawCode } : {});
    };

    await assert.rejects(fixture.scheduler.startEngine(storeContext), (error) => {
      assert.equal(error.code, failureCase.structured ? "DEADLINE_EXCEEDED" : "INTERNAL_ERROR");
      assert.equal(error.retryable, failureCase.structured);
      assert.equal(error.outcome, "unknown");
      assert.equal(error.details.startupPhase, failureCase.phase);
      assert.equal(error.details.acquisitionOutcome, "committed");
      assert.equal(error.details.expectedOwnerEpoch, "1");
      assert.equal(error.details.statusOperation, "getEngineStatus");

      if (failureCase.structured) {
        assert.equal(error.message, "Initial read expired.");
        assert.equal(error.details.phase, "read");
        assert.equal(error.details.marker, "retained");
      } else {
        assert.doesNotMatch(error.message, /private read diagnostic/);
      }

      return true;
    });

    assert.equal(closed, false);

    const status = await fixture.scheduler.execute("getEngineStatus", {}, fixture.store);

    assert.equal(status.data.status, "running");
    assert.equal(status.data.ownerEpoch, "1");
    assert.equal(status.data.activeAttemptCount, 0);
    await assert.rejects(fixture.scheduler.startEngine(fixture.store), { code: "ENGINE_BUSY", outcome: "noEffect" });
  });
}

test.test("owned-store cleanup failure cannot replace committed startup evidence", async (context) => {
  const temporaryDirPath = createTemporaryDirectory(context);
  const manifestFilePath = path.join(temporaryDirPath, "instance.json");
  const scheduler = createScheduler();
  const created = await scheduler.execute("createInstance", {
    requestId: "create-cleanup-fixture", instanceId: "startup",
    manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath: path.join(temporaryDirPath, "instance.sqlite") } },
  });

  assert.equal(created.ok, true, JSON.stringify(created.error));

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
    assert.equal(error.outcome, "unknown");
    assert.equal(error.details.startupPhase, "initialization");
    assert.equal(error.details.acquisitionOutcome, "committed");
    assert.equal(error.details.expectedOwnerEpoch, "1");

    return true;
  });

  assert.equal(closeAttempts, 1);
});

test.test("step startup failure reports the same invocation-level acquisition evidence", async (context) => {
  const fixture = await createFixture(context);
  const storeContext = Object.create(fixture.store);

  storeContext.getUpperPosition = async () => { throw new Error("Injected counter read failure"); };

  const result = await fixture.scheduler.execute("stepEngine", {}, storeContext);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "INTERNAL_ERROR");
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.startupPhase, "initialization");
  assert.equal(result.error.details.acquisitionOutcome, "committed");
});

test.test("a loop failure before any delivery reports the acquired epoch despite lease release", async (context) => {
  const fixture = await createFixture(context);
  const storeContext = Object.create(fixture.store);
  let instanceReads = 0;

  storeContext.getInstance = async () => {
    instanceReads += 1;

    if (instanceReads === 2) throw createError("STORAGE_UNAVAILABLE", "Loop read unavailable.", {}, true);

    return fixture.store.getInstance();
  };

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
  let backlogReads = 0;

  storeContext.getBacklog = async (...arguments_) => {
    backlogReads += 1;

    if (backlogReads > 1) throw new Error("Injected final status failure");

    return fixture.store.getBacklog(...arguments_);
  };

  const engine = await fixture.scheduler.startEngine(storeContext);

  await assert.rejects(engine.stop(), (error) => {
    assert.equal(error.code, "INTERNAL_ERROR");
    assert.equal(error.outcome, "unknown");
    assert.equal(error.details.acquisitionOutcome, "committed");
    assert.equal(error.details.startupPhase, undefined);

    return true;
  });
});

test.test("CLI counter read failure emits one unknown startup result and preserves the committed lease", async (context) => {
  const temporaryDirPath = createTemporaryDirectory(context);
  const manifestFilePath = path.join(temporaryDirPath, "instance.json");
  const preloadFilePath = path.join(temporaryDirPath, "fail-read.mjs");
  const created = await createScheduler().execute("createInstance", {
    requestId: "create-startup-fixture", instanceId: "startup",
    manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath: path.join(temporaryDirPath, "instance.sqlite") } },
  });

  assert.equal(created.ok, true, JSON.stringify(created.error));
  fs.writeFileSync(preloadFilePath, `import * as sqlite from "node:sqlite";
const prepare = sqlite.DatabaseSync.prototype.prepare;
sqlite.DatabaseSync.prototype.prepare = function (statement, ...options) {
  if (statement === "SELECT body FROM counters WHERE id=1") throw new Error("Injected private counter read failure");
  return prepare.call(this, statement, ...options);
};
`);

  const failed = invokeCli(["engine", "run", "--instance", manifestFilePath], ["--import", preloadFilePath]);
  const result = JSON.parse(failed.stdout);

  assert.equal(failed.status, 5, failed.stderr);
  assert.equal(failed.stdout.trim().split("\n").length, 1);
  assert.equal(result.operation, "runEngine");
  assert.equal(result.error.code, "INTERNAL_ERROR");
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.startupPhase, "initialization");
  assert.equal(result.error.details.acquisitionOutcome, "committed");
  assert.doesNotMatch(result.error.message, /private counter/);

  const status = JSON.parse(invokeCli(["engine", "status", "--instance", manifestFilePath]).stdout);

  assert.equal(status.data.status, "running");
  assert.equal(status.data.ownerEpoch, "1");
  assert.equal(status.data.ownerId, result.error.details.expectedOwnerId);

  const restart = invokeCli(["engine", "run", "--instance", manifestFilePath]);
  const restartResult = JSON.parse(restart.stdout);

  assert.equal(restart.status, 3, restart.stderr);
  assert.equal(restartResult.error.code, "ENGINE_BUSY");
  assert.equal(restartResult.error.outcome, "noEffect");
  assert.equal(restartResult.error.details.startupPhase, "acquisition");
  assert.equal(restartResult.error.details.acquisitionOutcome, "notCommitted");
});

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
