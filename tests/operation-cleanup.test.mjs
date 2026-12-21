import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";
import * as url from "node:url";

import { buildResult, buildStoreCleanupFailure, createError } from "../packages/core/src/common.mjs";
import { createScheduler } from "../packages/core/src/index.mjs";
import { validateResult } from "../packages/core/src/validation.mjs";
import { openSqliteStore } from "../packages/storage-sqlite/src/index.mjs";

const rootDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const cliFilePath = path.join(rootDirPath, "packages/cli/src/index.mjs");

// Real SQLite close succeeds first, then an injected cleanup error exercises the public boundary.
test.test("bounded step preserves its startup failure when owned-store cleanup also fails", async (context) => {
  const fixture = await createFixture(context);

  injectCleanupFailure(context, { failCounterRead: true });

  const result = await fixture.scheduler.execute("stepEngine", {}, fixture.context);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "DEADLINE_EXCEEDED");
  assert.equal(result.error.message, "Initial counter read expired.");
  assert.equal(result.error.retryable, true);
  assert.equal(result.error.outcome, "noEffect");
  assert.equal(result.error.details.startupPhase, "acquisition");
  assert.equal(result.error.details.acquisitionOutcome, "notCommitted");
  assert.equal(result.error.details.expectedOwnerEpoch, null);
  assert.equal(result.error.details.statusOperation, "getEngineStatus");
  assert.equal(result.error.details.marker, "primary");
  assert.equal(result.error.details.cleanupOperation, undefined);
  context.mock.restoreAll();

  const status = await fixture.scheduler.execute("getEngineStatus", {}, fixture.context);

  assert.equal(status.data.status, "stopped");
  assert.equal(status.data.ownerId, null);
  assert.equal(status.data.ownerEpoch, "0");
});

test.test("owned cleanup preserves a pre-existing failed bounded envelope exactly", async (context) => {
  const fixture = await createFixture(context);
  const original = await fixture.scheduler.execute("getSchedule", { scheduleId: "absent" }, fixture.context);

  injectCleanupFailure(context);

  const result = await fixture.scheduler.execute("getSchedule", { scheduleId: "absent" }, fixture.context);

  assert.deepEqual(result, original);
  assert.equal(result.error.code, "NOT_FOUND");
  assert.equal(result.error.outcome, "noEffect");
});

test.test("successful step followed by cleanup failure reports unknown and the stopped engine observation", async (context) => {
  const fixture = await createFixture(context);

  injectCleanupFailure(context);

  const result = await fixture.scheduler.execute("stepEngine", {}, fixture.context);

  assert.equal(result.ok, false);
  assert.equal(result.data, null);
  assert.equal(result.error.code, "INTERNAL_ERROR");
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.phase, "cleanup");
  assert.equal(result.error.details.cleanupOperation, "closeStore");
  assert.equal(result.error.details.statusOperation, "getEngineStatus");
  assert.equal(result.error.details.engine.status, "stopped");
  assert.equal(result.error.details.engine.ownerId, null);
  assert.equal(result.error.details.engine.ownerEpoch, "1");
  assert.equal(result.error.details.expectedOwnerId, undefined);
  assert.doesNotMatch(result.error.message, /private cleanup diagnostic/);
  context.mock.restoreAll();

  const status = await fixture.scheduler.execute("getEngineStatus", {}, fixture.context);

  assert.deepEqual(result.error.details.engine, status.data);
});

test.test("successful uncertain step retains its attempt identity through cleanup failure", async (context) => {
  const fixture = await createFixture(context, { adapter: async () => ({ outcome: "uncertain", effect: "possible" }) });
  const action = await fixture.scheduler.execute("createAction", {
    requestId: "create-action", actionId: "action", config: {
      kind: "command", executableFilePath: process.execPath, arguments: [], workingDirPath: os.tmpdir(),
      acceptanceBoundary: "commandCompleted", replaySafety: { mode: "unproven" },
    },
  }, fixture.context);
  const schedule = await fixture.scheduler.execute("createSchedule", {
    requestId: "create-schedule", scheduleId: "schedule", definition: {
      time: { kind: "at", at: "2026-12-16T12:00:00.000Z" }, action: { actionId: "action" }, destination: {}, payload: {},
    },
  }, fixture.context);

  assert.equal(action.ok, true, JSON.stringify(action.error));
  assert.equal(schedule.ok, true, JSON.stringify(schedule.error));
  injectCleanupFailure(context);

  const result = await fixture.scheduler.execute("stepEngine", {}, fixture.context);

  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.uncertainAttemptIds.length, 1);
  assert.equal(result.error.details.uncertainAttemptIdsTruncated, undefined);
  validateResult("stepEngine", result);
  context.mock.restoreAll();

  const attempt = await fixture.scheduler.execute("getAttempt", { attemptId: result.error.details.uncertainAttemptIds[0] }, fixture.context);

  assert.equal(attempt.ok, true);
  assert.equal(attempt.data.outcome, "uncertain");
  assert.equal(attempt.data.effect, "possible");
});

test.test("oversized cleanup uncertainty evidence stays bounded and exposes instance-scoped recovery", async (context) => {
  const fixture = await createFixture(context);
  const status = await fixture.scheduler.execute("getEngineStatus", {}, fixture.context);
  const uncertainAttemptIds = Array.from({ length: 256 }, (unused, index) => `attempt-${String(index).padStart(3, "0")}-${"a".repeat(116)}`);
  const success = buildResult("runEngine", {}, status.instanceId, status.observedAt, { engine: status.data, uncertainAttemptIds });
  const failure = buildStoreCleanupFailure(success);

  assert.equal(failure.error.outcome, "unknown");
  assert.equal(failure.error.details.uncertainAttemptIds, undefined);
  assert.equal(failure.error.details.uncertainAttemptIdsTruncated, true);
  assert.equal(failure.error.details.uncertainAttemptCount, 256);
  assert.deepEqual(failure.error.details.attemptsQuery, { operation: "listAttempts", input: {} });
  assert.equal(failure.instanceId, status.instanceId);
  assert.ok(Buffer.byteLength(JSON.stringify(failure.error.details)) <= 8192);
  validateResult("runEngine", failure);
});

test.test("successful management followed by cleanup failure retains receipt recovery", async (context) => {
  const fixture = await createFixture(context);
  const input = { requestId: "configure-cleanup", expectedControlRevision: "1", settings: { maxSchedules: 20 } };

  injectCleanupFailure(context);

  const result = await fixture.scheduler.execute("updateInstanceSettings", input, fixture.context);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "INTERNAL_ERROR");
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.phase, "cleanup");
  assert.equal(result.error.details.cleanupOperation, "closeStore");
  assert.deepEqual(result.error.details.statusQuery, { operation: "getMutationStatus", input: { requestId: input.requestId } });
  context.mock.restoreAll();

  const status = await fixture.scheduler.execute("getMutationStatus", { requestId: input.requestId }, fixture.context);

  assert.equal(status.data.status, "retained");
  assert.equal(status.data.result.ok, true);
  assert.equal(status.data.result.data.settings.maxSchedules, 20);
});

test.test("successful read followed by cleanup failure reports a safe no-effect cleanup envelope", async (context) => {
  const fixture = await createFixture(context);

  injectCleanupFailure(context);

  const result = await fixture.scheduler.execute("getInstance", {}, fixture.context);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "INTERNAL_ERROR");
  assert.equal(result.error.outcome, "noEffect");
  assert.equal(result.error.details.phase, "cleanup");
  assert.equal(result.error.details.cleanupOperation, "closeStore");
  assert.doesNotMatch(result.error.message, /private cleanup diagnostic/);
});

test.test("bounded operations never close a caller-supplied store on success or failure", async (context) => {
  const fixture = await createFixture(context);
  const store = await openSqliteStore({ databaseFilePath: fixture.databaseFilePath });
  const storeContext = Object.create(store);
  let closeAttempts = 0;

  context.after(() => store.close());
  storeContext.close = async () => { closeAttempts += 1; throw new Error("Caller-owned close must not run"); };

  const success = await fixture.scheduler.execute("getInstance", {}, storeContext);

  assert.equal(success.ok, true);
  storeContext.acquireLease = async () => { throw new Error("Injected acquisition failure"); };

  const failure = await fixture.scheduler.execute("stepEngine", {}, storeContext);

  assert.equal(failure.error.outcome, "unknown");
  assert.equal(closeAttempts, 0);
  assert.equal((await store.getLease()).ownerEpoch, "0");
});

test.test("owned cleanup still runs if building the primary error envelope throws", async (context) => {
  const fixture = await createFixture(context);
  let clockFailed = false;
  const cleanupObservation = injectCleanupFailure(context, { failCounterRead: true, onReadFailure: () => { clockFailed = true; } });
  const scheduler = createScheduler({ clock: {
    now() {
      if (clockFailed) throw new Error("Injected clock failure");

      return Date.parse("2026-12-16T12:00:00.000Z");
    },
    monotonicNow: () => performance.now(),
  } });

  await assert.rejects(scheduler.execute("stepEngine", {}, fixture.context), /Injected clock failure/);
  assert.equal(cleanupObservation.closeAttempts, 1);
});

test.test("foreground completion preserves the loop failure when owned cleanup also fails", async (context) => {
  const fixture = await createFixture(context);
  const cleanupObservation = injectCleanupFailure(context, { failLoopRead: true });
  const engine = await fixture.scheduler.startEngine(fixture.context);
  const result = await engine.completion;

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "STORAGE_UNAVAILABLE");
  assert.equal(result.error.message, "Loop read unavailable.");
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.acquisitionOutcome, "committed");
  assert.equal(result.error.details.marker, "primary");
  assert.equal(result.error.details.cleanupOperation, undefined);
  assert.equal(cleanupObservation.closeAttempts, 1);
});

test.test("foreground stop returns finalized completion when successful work encounters cleanup failure", async (context) => {
  const fixture = await createFixture(context);
  const cleanupObservation = injectCleanupFailure(context);
  const engine = await fixture.scheduler.startEngine(fixture.context);
  const stopped = engine.stop();

  assert.equal(stopped, engine.completion);

  const result = await stopped;

  assert.equal(result.ok, false);
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.phase, "cleanup");
  assert.equal(result.error.details.cleanupOperation, "closeStore");
  assert.equal(result.error.details.statusOperation, "getEngineStatus");
  assert.equal(result.error.details.engine.status, "stopped");
  assert.equal(result.error.details.engine.ownerEpoch, "1");
  assert.equal(cleanupObservation.closeAttempts, 1);
});

test.test("public result fallback treats raw or missing-outcome errors conservatively", () => {
  for (const error of [new Error("Private raw diagnostic"), Object.assign(new Error("Private raw diagnostic"), { code: "EIO", outcome: "noEffect", details: { private: "diagnostic" } })]) {
    const result = buildResult("stepEngine", {}, "fixture", "2026-12-16T12:00:00.000Z", null, error);

    assert.equal(result.error.code, "INTERNAL_ERROR");
    assert.equal(result.error.outcome, "unknown");
    assert.equal(result.error.retryable, false);
    assert.deepEqual(result.error.details, {});
    assert.doesNotMatch(result.error.message, /Private/);
  }

  const structuredError = createError("STORAGE_UNAVAILABLE", "Storage unavailable.", {}, true);

  delete structuredError.outcome;

  assert.equal(buildResult("stepEngine", {}, "fixture", "2026-12-16T12:00:00.000Z", null, structuredError).error.outcome, "unknown");
  assert.equal(buildResult("stepEngine", {}, "fixture", "2026-12-16T12:00:00.000Z", null, createError("INVALID_INPUT", "Invalid input.")).error.outcome, "noEffect");
});

test.test("CLI unexpected post-dispatch failure is unknown while unreadable input is no-effect", async (context) => {
  const fixture = await createFixture(context);
  const preloadFilePath = path.join(fixture.temporaryDirPath, "fail-result-write.mjs");

  fs.writeFileSync(preloadFilePath, `const write = process.stdout.write;
let failed = false;
process.stdout.write = function (...arguments_) {
  if (!failed) {
    failed = true;
    throw Object.assign(new Error("Private output diagnostic"), { code: "EIO" });
  }
  return write.call(this, ...arguments_);
};
`);

  const failed = childProcess.spawnSync(process.execPath, ["--import", preloadFilePath, cliFilePath, "id"], { encoding: "utf8", timeout: 3000 });
  const result = JSON.parse(failed.stdout);

  assert.equal(failed.status, 5, failed.stderr);
  assert.equal(result.error.code, "INTERNAL_ERROR");
  assert.equal(result.error.outcome, "unknown");
  assert.doesNotMatch(result.error.message, /Private/);

  const missingInputFilePath = path.join(fixture.temporaryDirPath, "missing.json");
  const missing = childProcess.spawnSync(process.execPath, [cliFilePath, "id", "--input", `@${missingInputFilePath}`], { encoding: "utf8", timeout: 3000 });
  const missingResult = JSON.parse(missing.stdout);

  assert.equal(missing.status, 2, missing.stderr);
  assert.equal(missingResult.error.code, "INVALID_INPUT");
  assert.equal(missingResult.error.outcome, "noEffect");
});

test.test("CLI step preserves an ambiguous acquisition through a second cleanup failure", async (context) => {
  const fixture = await createFixture(context);
  const preloadFilePath = path.join(fixture.temporaryDirPath, "fail-commit-and-close.mjs");
  const markerFilePath = path.join(fixture.temporaryDirPath, "cleanup-failed");
  const clockFilePath = path.join(fixture.temporaryDirPath, "clock.mjs");
  const instance = await fixture.scheduler.execute("getInstance", {}, fixture.context);

  // Both processes use the fixture clock so the competing start cannot outlive the lease.
  fs.writeFileSync(clockFilePath, `Date.now = () => ${Date.parse(instance.observedAt)};\n`);

  fs.writeFileSync(preloadFilePath, `import * as fs from "node:fs";
import * as sqlite from "node:sqlite";

const executeSql = sqlite.DatabaseSync.prototype.exec;
const close = sqlite.DatabaseSync.prototype.close;
let committedDatabase;

sqlite.DatabaseSync.prototype.exec = function (statement, ...options) {
  const result = executeSql.call(this, statement, ...options);

  if (statement !== "COMMIT") return result;

  committedDatabase = this;
  throw Object.assign(new Error("Injected private commit failure"), { code: "ERR_SQLITE_ERROR" });
};

sqlite.DatabaseSync.prototype.close = function (...arguments_) {
  close.call(this, ...arguments_);

  if (this !== committedDatabase) return;

  fs.writeFileSync(${JSON.stringify(markerFilePath)}, "closed");
  throw new Error("Injected private cleanup failure");
};
`);

  const stepArguments = ["--import", clockFilePath, cliFilePath, "engine", "step", "--instance", fixture.context.instanceManifestFilePath];
  const invocation = childProcess.spawnSync(process.execPath, ["--import", preloadFilePath, ...stepArguments], { encoding: "utf8", timeout: 3000 });
  const result = JSON.parse(invocation.stdout);

  assert.equal(invocation.status, 5, invocation.stderr);
  assert.equal(fs.readFileSync(markerFilePath, "utf8"), "closed");
  assert.equal(result.operation, "stepEngine");
  assert.equal(result.error.code, "STORAGE_UNAVAILABLE");
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.startupPhase, "acquisition");
  assert.equal(result.error.details.acquisitionOutcome, "unknown");
  assert.equal(result.error.details.expectedOwnerEpoch, null);
  assert.equal(result.error.details.statusOperation, "getEngineStatus");
  assert.equal(result.error.details.cleanupOperation, undefined);
  assert.doesNotMatch(invocation.stdout, /private/);

  const status = await fixture.scheduler.execute("getEngineStatus", {}, fixture.context);

  assert.equal(status.data.status, "running");
  assert.equal(status.data.ownerId, result.error.details.expectedOwnerId);
  assert.equal(status.data.ownerEpoch, "1");

  const restart = childProcess.spawnSync(process.execPath, stepArguments, { encoding: "utf8", timeout: 3000 });
  const restartResult = JSON.parse(restart.stdout);

  assert.equal(restart.status, 3, restart.stderr);
  assert.equal(restartResult.error.code, "ENGINE_BUSY");
  assert.equal(restartResult.error.outcome, "noEffect");
  assert.equal(restartResult.error.details.startupPhase, "acquisition");
  assert.equal(restartResult.error.details.acquisitionOutcome, "notCommitted");
});

async function createFixture(context, schedulerOptions = {}) {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-cleanup-"));
  const instanceContext = { instanceManifestFilePath: path.join(temporaryDirPath, "instance.json") };
  const databaseFilePath = path.join(temporaryDirPath, "instance.sqlite");
  const scheduler = createScheduler({ clock: { now: () => Date.parse("2026-12-16T12:00:00.000Z"), monotonicNow: () => performance.now() }, ...schedulerOptions });

  context.after(() => fs.rmSync(temporaryDirPath, { recursive: true, force: true }));

  const created = await scheduler.execute("createInstance", {
    requestId: "create-cleanup-fixture", instanceId: "cleanup",
    manifestFilePath: instanceContext.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath } },
  });

  assert.equal(created.ok, true, JSON.stringify(created.error));

  return { scheduler, context: instanceContext, databaseFilePath, temporaryDirPath };
}

function injectCleanupFailure(context, { failCounterRead = false, failLoopRead = false, onReadFailure } = {}) {
  const prepare = sqlite.DatabaseSync.prototype.prepare;
  const close = sqlite.DatabaseSync.prototype.close;
  const writableConnections = new WeakSet();
  const cleanupObservation = { closeAttempts: 0 };
  let instanceReads = 0;

  context.mock.method(sqlite.DatabaseSync.prototype, "prepare", function (statement, ...options) {
    if (statement === "SELECT body,token FROM instance WHERE id=1") {
      writableConnections.add(this);
      instanceReads += 1;

      if (failLoopRead && instanceReads === 2) throw createError("STORAGE_UNAVAILABLE", "Loop read unavailable.", { marker: "primary" }, true);
    }
    if (failCounterRead && statement === "SELECT body FROM counters WHERE id=1") {
      onReadFailure?.();

      throw createError("DEADLINE_EXCEEDED", "Initial counter read expired.", { marker: "primary" }, true);
    }

    return prepare.call(this, statement, ...options);
  });
  context.mock.method(sqlite.DatabaseSync.prototype, "close", function (...arguments_) {
    close.call(this, ...arguments_);

    if (!writableConnections.has(this)) return;

    cleanupObservation.closeAttempts += 1;

    throw new Error("Injected private cleanup diagnostic");
  });

  return cleanupObservation;
}
