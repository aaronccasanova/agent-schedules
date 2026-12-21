import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import {createScheduler} from "../../core/src/index.mjs";

import {createSqliteStore, openSqliteStore, storageFormat} from "../src/index.mjs";

const temporaryDirPath = await fs.mkdtemp(path.join(os.tmpdir(), "agent-schedules-storage-test-"));
const openStores = new Set();
const driverUrl = new URL("../src/index.mjs", import.meta.url).href;
const now = "2026-12-15T12:00:00.000Z";
let fixtureCount = 0;

test.after(async () => {
  for (const store of openStores) await store.close();

  await fs.rm(temporaryDirPath, {recursive: true, force: true});
});

test.test("SQLite format and identity checks preserve rejected database and existing WAL bytes", async () => {
  const fixture = await createFixture();

  await fixture.store.close();

  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  database.prepare("UPDATE metadata SET value=? WHERE key='format'").run("unsupported-format");
  database.close();

  const before = await readDatabaseSnapshot(fixture.databaseFilePath);

  await assert.rejects(openSqliteStore(fixture), {code: "FORMAT_UNSUPPORTED"});
  assert.deepEqual(await readDatabaseSnapshot(fixture.databaseFilePath, before), before);

  const validFixture = await createFixture();

  await validFixture.store.close();

  const validBefore = await readDatabaseSnapshot(validFixture.databaseFilePath);

  await assert.rejects(openSqliteStore({...validFixture, instanceId: "different-instance"}), {code: "INSTANCE_MISMATCH"});
  await assert.rejects(openSqliteStore({...validFixture, historyId: "different-history"}), {code: "INSTANCE_MISMATCH"});
  assert.deepEqual(await readDatabaseSnapshot(validFixture.databaseFilePath, validBefore), validBefore);

  const unrelatedFilePath = path.join(temporaryDirPath, "unrelated.sqlite");
  const unrelated = new sqlite.DatabaseSync(unrelatedFilePath);

  unrelated.exec("CREATE TABLE unrelated (value TEXT); INSERT INTO unrelated VALUES ('preserve');");
  unrelated.close();

  const unrelatedBefore = await readDatabaseSnapshot(unrelatedFilePath);

  await assert.rejects(openSqliteStore({databaseFilePath: unrelatedFilePath}), {code: "FORMAT_UNSUPPORTED"});
  assert.deepEqual(await readDatabaseSnapshot(unrelatedFilePath, unrelatedBefore), unrelatedBefore);
});

test.test("SQLITE_BUSY_RECOVERY during read-only inspection is retryable without a format verdict", async (context) => {
  const fixture = await createFixture();

  await fixture.store.close();

  context.mock.method(sqlite.DatabaseSync.prototype, "prepare", () => {
    throw Object.assign(new Error("Injected WAL recovery"), { code: "ERR_SQLITE_ERROR", errcode: 261 });
  }, { times: 1 });

  await assert.rejects(openSqliteStore(fixture), { code: "STORAGE_UNAVAILABLE", retryable: true, outcome: "noEffect" });
});

test.test("exclusive initialization cannot overwrite existing storage", async () => {
  const fixture = await createFixture();

  await fixture.store.close();

  const before = await readDatabaseSnapshot(fixture.databaseFilePath);

  await assert.rejects(createSqliteStore(fixture), {code: "EEXIST"});
  assert.deepEqual(await readDatabaseSnapshot(fixture.databaseFilePath, before), before);
  await assert.rejects(openSqliteStore({databaseFilePath: path.join(temporaryDirPath, "missing.sqlite")}), {code: "INSTANCE_NOT_FOUND"});
});

test.test("injected transaction failures keep mutation and receipt atomic across reopen", async () => {
  for (const point of ["management:beforeWrite", "management:beforeCommit", "management:afterCommit"]) {
    const fixture = await createFixture();

    await fixture.store.close();

    const store = await openFixture(fixture, {fault: (observed) => {
      if (observed === point) throw new Error("Injected transaction interruption");
    }});
    const plan = buildManagementPlan();

    await assert.rejects(store.commitManagement(plan), /Injected transaction interruption/);
    await store.close();

    const reopened = await openFixture(fixture);
    const receipt = await reopened.getReceipt(plan.receipt.requestId);
    const schedule = await reopened.getRecord("schedules", "schedule-1");

    assert.equal(Boolean(receipt), point === "management:afterCommit");
    assert.equal(Boolean(schedule), point === "management:afterCommit");

    if (schedule) assert.equal(schedule.controlRevision, "1");

    await reopened.close();
  }
});

test.test("process exits before and after commit recover only complete durable transactions", async () => {
  for (const point of ["management:beforeWrite", "management:beforeCommit", "management:afterCommit"]) {
    const fixture = await createFixture();

    await fixture.store.close();

    const plan = buildManagementPlan();
    const child = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", `
      const {openSqliteStore} = await import(process.argv[1]);
      const store = await openSqliteStore({databaseFilePath:process.argv[2],fault:(point)=>{if(point===process.argv[3]) process.exit(71);}});
      await store.commitManagement(JSON.parse(process.argv[4]));
      process.exit(72);
    `, driverUrl, fixture.databaseFilePath, point, JSON.stringify(plan)], {encoding: "utf8", timeout: 5_000});

    assert.equal(child.error, undefined);
    assert.equal(child.status, 71);

    const reopened = await openFixture(fixture);
    const schedule = await reopened.getRecord("schedules", "schedule-1");
    const receipt = await reopened.getReceipt(plan.receipt.requestId);

    assert.equal(Boolean(schedule), point === "management:afterCommit");
    assert.equal(Boolean(receipt), point === "management:afterCommit");
    assert.equal(await reopened.getUpperPosition("schedules"), point === "management:afterCommit" ? "1" : "0");
    await reopened.close();
  }
});

test.test("lost mutation responses replay saved receipts before stale expectations", async () => {
  const fixture = await createFixture();
  const plan = buildManagementPlan();
  const first = await fixture.store.commitManagement(plan);
  const originalSchedule = await fixture.store.getRecord("schedules", "schedule-1");

  assert.equal(first.committed, true);

  await fixture.store.commitManagement({
    expectations: [{collection: "schedules", id: "schedule-1", token: originalSchedule._token}],
    changes: {schedules: [{...originalSchedule, controlRevision: "2", metadata: {label: "later edit"}}]},
    receipt: {...buildReceipt("request-later"), result: {controlRevision: "2"}},
  });
  await fixture.store.close();

  const reopened = await openFixture(fixture);
  const replay = await reopened.commitManagement(plan);

  assert.equal(replay.committed, false);
  assert.equal(replay.receipt.requestId, "request-create");
  assert.deepEqual(replay.receipt.result, {scheduleId: "schedule-1", controlRevision: "1"});
  assert.equal((await reopened.getRecord("schedules", "schedule-1")).controlRevision, "2");
  assert.equal((await reopened.getRecord("schedules", "schedule-1")).metadata.label, "later edit");

  const changedIntent = await reopened.commitManagement({...plan, receipt: {...plan.receipt, fingerprint: "different"}});

  assert.equal(changedIntent.committed, false);
  assert.equal(changedIntent.receipt.fingerprint, plan.receipt.fingerprint);
});

test.test("two connections cannot both commit changes against one record token", async () => {
  const fixture = await createFixture();

  await fixture.store.commitManagement(buildManagementPlan());

  const second = await openFixture(fixture);
  const firstSchedule = await fixture.store.getRecord("schedules", "schedule-1");
  const secondSchedule = await second.getRecord("schedules", "schedule-1");

  assert.equal(firstSchedule._token, secondSchedule._token);

  const changes = await Promise.all([
    fixture.store.commitManagement({expectations: [{collection: "schedules", id: "schedule-1", token: firstSchedule._token}], changes: {schedules: [{...firstSchedule, state: "paused", controlRevision: "2"}]}, receipt: buildReceipt("request-pause")}),
    second.commitManagement({expectations: [{collection: "schedules", id: "schedule-1", token: secondSchedule._token}], changes: {schedules: [{...secondSchedule, state: "canceled", controlRevision: "2"}]}, receipt: buildReceipt("request-cancel")}),
  ]);

  assert.equal(changes.filter((change) => change.committed).length, 1);
  assert.equal(changes.filter((change) => change.conflict).length, 1);
  assert.equal((await fixture.store.getRecord("schedules", "schedule-1")).state, "paused");
  assert.equal(await fixture.store.getReceipt("request-cancel"), null);
});

test.test("lease renewal, exact expiry, takeover, and stale-owner writes are fenced", async () => {
  const fixture = await createFixture();
  const second = await openFixture(fixture);
  const firstOwner = await fixture.store.acquireLease({ownerId: "engine-a", now});

  assert.equal(firstOwner.ownerEpoch, "1");
  assert.equal(firstOwner.leaseExpiresAt, "2026-12-15T12:00:10.000Z");
  await assert.rejects(second.acquireLease({ownerId: "engine-b", now: "2026-12-15T12:00:09.999Z"}), {code: "ENGINE_BUSY"});

  const renewed = await fixture.store.renewLease(firstOwner, "2026-12-15T12:00:02.000Z");

  assert.equal(renewed.leaseExpiresAt, "2026-12-15T12:00:12.000Z");
  await assert.rejects(second.acquireLease({ownerId: "engine-b", now: "2026-12-15T12:00:11.999Z"}), {code: "ENGINE_BUSY"});

  const secondOwner = await second.acquireLease({ownerId: "engine-b", now: "2026-12-15T12:00:12.000Z"});

  assert.equal(secondOwner.ownerEpoch, "2");
  await assert.rejects(fixture.store.renewLease(firstOwner, "2026-12-15T12:00:12.001Z"), {code: "ENGINE_BUSY"});
  await assert.rejects(fixture.store.commitEvaluation({owner: firstOwner, now: "2026-12-15T12:00:12.001Z", changes: {schedules: [buildSchedule()]}}), {code: "ENGINE_BUSY"});
  assert.equal(await fixture.store.releaseLease(firstOwner), false);
  assert.equal((await second.getLease()).ownerId, "engine-b");
  assert.equal(await fixture.store.getRecord("schedules", "schedule-1"), null);
  assert.equal(await second.releaseLease(secondOwner), true);

  const thirdOwner = await fixture.store.acquireLease({ownerId: "engine-a", now: "2026-12-15T12:00:13.000Z"});

  assert.equal(thirdOwner.ownerEpoch, "3");
});

test.test("evaluation, admission, and settlement expose targeted committed recovery state", async () => {
  const fixture = await createFixture();
  const owner = await fixture.store.acquireLease({ownerId: "engine-a", now});

  await fixture.store.commitManagement(buildManagementPlan());

  const schedule = await fixture.store.getRecord("schedules", "schedule-1");
  const delivery = buildDelivery();

  await fixture.store.commitEvaluation({
    owner, now,
    expectations: [{collection: "schedules", id: schedule.scheduleId, token: schedule._token}, {collection: "deliveries", id: delivery.deliveryId, token: null}],
    capacity: {scheduleId: schedule.scheduleId, additional: 1},
    changes: {schedules: [{...schedule, evaluation: {nextNominalAt: null, completedThrough: "selected"}}], deliveries: [delivery]},
  });

  const selectedDelivery = await fixture.store.getRecord("deliveries", delivery.deliveryId);
  const attempt = buildAttempt(owner);
  const admitted = await fixture.store.admitAttempt({
    owner, now,
    expectations: [{collection: "deliveries", id: delivery.deliveryId, token: selectedDelivery._token}],
    changes: {deliveries: [{...selectedDelivery, state: "inFlight", lastAttemptId: attempt.attemptId}], attempts: [attempt]},
  });

  assert.equal(admitted.committed, true);
  assert.equal((await fixture.store.getActiveAttempts()).length, 1);
  assert.equal(await fixture.store.checkInvocation({owner, attemptId: attempt.attemptId, now}), true);
  assert.equal(await fixture.store.checkInvocation({owner, attemptId: attempt.attemptId, now: attempt.deadlineAt}), false);

  const admittedAttempt = await fixture.store.getRecord("attempts", attempt.attemptId);
  const admittedDelivery = await fixture.store.getRecord("deliveries", delivery.deliveryId);

  await fixture.store.settleAttempt({
    owner, now: "2026-12-15T12:00:01.000Z",
    expectations: [{collection: "attempts", id: attempt.attemptId, token: admittedAttempt._token}, {collection: "deliveries", id: delivery.deliveryId, token: admittedDelivery._token}],
    changes: {attempts: [{...admittedAttempt, settledAt: "2026-12-15T12:00:01.000Z", outcome: "accepted", effect: "accepted"}], deliveries: [{...admittedDelivery, state: "accepted"}]},
  });

  await fixture.store.close();

  const reopened = await openFixture(fixture);

  assert.equal((await reopened.getActiveAttempts()).length, 0);
  assert.equal((await reopened.getDeliveryAttempts(delivery.deliveryId))[0].outcome, "accepted");
  assert.equal((await reopened.getScheduleDeliveries(schedule.scheduleId))[0].state, "accepted");
  assert.equal((await reopened.getRecord("schedules", schedule.scheduleId)).evaluation.completedThrough, "selected");
});

test.test("capacity rejection does not advance evaluation or write a partial delivery", async () => {
  const fixture = await createFixture({settings: {maxUnresolvedDeliveries: 1, maxUnresolvedDeliveriesPerSchedule: 1}});
  const owner = await fixture.store.acquireLease({ownerId: "engine-a", now});

  await fixture.store.commitManagement({...buildManagementPlan(), changes: {schedules: [buildSchedule()], deliveries: [buildDelivery()]}});

  const schedule = await fixture.store.getRecord("schedules", "schedule-1");
  const attempted = await fixture.store.commitEvaluation({
    owner, now,
    expectations: [{collection: "schedules", id: "schedule-1", token: schedule._token}],
    capacity: {scheduleId: "schedule-1", additional: 1},
    changes: {schedules: [{...schedule, evaluation: {nextNominalAt: null}}], deliveries: [{...buildDelivery(), deliveryId: "delivery-2", position: "2", queuePosition: "2"}]},
  });

  assert.equal(attempted.committed, false);
  assert.equal(attempted.capacity, true);
  assert.equal((await fixture.store.getRecord("schedules", "schedule-1"))._token, schedule._token);
  assert.equal(await fixture.store.getRecord("deliveries", "delivery-2"), null);
  assert.equal(await fixture.store.countRecords("deliveries"), 1);
});

test.test("targeted scans preserve numeric decimal order beyond safe integers", async () => {
  const fixture = await createFixture();
  const positions = ["9007199254740993", "2", "10", "9007199254740992", "1"];

  await fixture.store.commitManagement({changes: {schedules: positions.map((position) => ({...buildSchedule(), scheduleId: `schedule-${position}`, position}))}});

  const firstPage = await fixture.store.scanRecords("schedules", {limit: 2});
  const secondPage = await fixture.store.scanRecords("schedules", {afterPosition: firstPage.at(-1).position, limit: 2});
  const thirdPage = await fixture.store.scanRecords("schedules", {afterPosition: secondPage.at(-1).position, limit: 2});

  assert.deepEqual([...firstPage, ...secondPage, ...thirdPage].map((schedule) => schedule.position), ["1", "2", "10", "9007199254740992", "9007199254740993"]);
  assert.equal((await fixture.store.getDueSchedules({now, limit: 2})).length, 2);
  assert.equal((await fixture.store.getEngineMetrics(now)).unevaluatedScheduleCount, 5);
});


test.test("evaluation, admission, and settlement survive real crashes at both commit boundaries", async () => {
  for (const family of ["evaluation", "admission", "settlement"]) {
    for (const boundary of ["beforeCommit", "afterCommit"]) {
      const fixture = await createFixture();
      const owner = await fixture.store.acquireLease({ownerId: "engine-a", now});
      const seed = buildManagementPlan();

      if (family !== "evaluation") seed.changes.deliveries = [buildDelivery()];

      await fixture.store.commitManagement(seed);

      const schedule = await fixture.store.getRecord("schedules", "schedule-1");
      let delivery = await fixture.store.getRecord("deliveries", "delivery-1");
      let attempt = buildAttempt(owner);

      if (family === "settlement") {
        await fixture.store.admitAttempt({owner, now, changes: {deliveries: [{...delivery, state: "inFlight", lastAttemptId: attempt.attemptId}], attempts: [attempt]}});
        delivery = await fixture.store.getRecord("deliveries", "delivery-1");
        attempt = await fixture.store.getRecord("attempts", "attempt-1");
      }

      const methods = {evaluation: "commitEvaluation", admission: "admitAttempt", settlement: "settleAttempt"};
      const plans = {
        evaluation: {owner, now, expectations: [{collection: "schedules", id: "schedule-1", token: schedule._token}], changes: {schedules: [{...schedule, evaluation: {nextNominalAt: null}}], deliveries: [buildDelivery()]}},
        admission: {owner, now, expectations: [{collection: "deliveries", id: "delivery-1", token: delivery?._token ?? null}], changes: {deliveries: [{...delivery, state: "inFlight", lastAttemptId: "attempt-1"}], attempts: [attempt]}},
        settlement: {owner, now, expectations: [{collection: "attempts", id: "attempt-1", token: attempt._token ?? null}, {collection: "deliveries", id: "delivery-1", token: delivery?._token ?? null}], changes: {deliveries: [{...delivery, state: "accepted"}], attempts: [{...attempt, settledAt: now, outcome: "accepted", effect: "accepted"}]}},
      };

      await fixture.store.close();

      const child = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", `
        const {openSqliteStore} = await import(process.argv[1]);
        const store = await openSqliteStore({databaseFilePath:process.argv[2],fault:(point)=>{if(point===process.argv[3]) process.exit(71);}});
        await store[process.argv[4]](JSON.parse(process.argv[5]));
        process.exit(72);
      `, driverUrl, fixture.databaseFilePath, `${family}:${boundary}`, methods[family], JSON.stringify(plans[family])], {encoding: "utf8", timeout: 5_000});

      assert.equal(child.error, undefined);
      assert.equal(child.status, 71);

      const reopened = await openFixture(fixture);
      const recoveredSchedule = await reopened.getRecord("schedules", "schedule-1");
      const recoveredDelivery = await reopened.getRecord("deliveries", "delivery-1");
      const recoveredAttempt = await reopened.getRecord("attempts", "attempt-1");
      const committed = boundary === "afterCommit";

      if (family === "evaluation") {
        assert.equal(recoveredSchedule.evaluation.nextNominalAt, committed ? null : now);
        assert.equal(Boolean(recoveredDelivery), committed);
      }

      if (family === "admission") {
        assert.equal(recoveredDelivery.state, committed ? "inFlight" : "waiting");
        assert.equal(Boolean(recoveredAttempt), committed);
      }

      if (family === "settlement") {
        assert.equal(recoveredDelivery.state, committed ? "accepted" : "inFlight");
        assert.equal(recoveredAttempt.settledAt, committed ? now : null);
      }

      await reopened.close();
    }
  }
});

test.test("cancellation fences invocation and stale settlement while retaining active concurrency", async () => {
  const fixture = await createFixture({settings: {maxActiveAttempts: 1}});
  const owner = await fixture.store.acquireLease({ownerId: "engine-a", now});

  await fixture.store.commitManagement({...buildManagementPlan(), changes: {schedules: [buildSchedule()], deliveries: [buildDelivery()]}});

  const waitingDelivery = await fixture.store.getRecord("deliveries", "delivery-1");

  await fixture.store.admitAttempt({owner, now, changes: {deliveries: [{...waitingDelivery, state: "inFlight", lastAttemptId: "attempt-1"}], attempts: [buildAttempt(owner)]}});

  const firstDelivery = await fixture.store.getRecord("deliveries", "delivery-1");
  const firstAttempt = await fixture.store.getRecord("attempts", "attempt-1");
  const schedule = await fixture.store.getRecord("schedules", "schedule-1");

  await fixture.store.commitManagement({changes: {schedules: [{...schedule, state: "canceled"}, {...buildSchedule(), scheduleId: "schedule-2", position: "2"}], deliveries: [{...firstDelivery, state: "canceled"}, {...buildDelivery(), deliveryId: "delivery-2", scheduleId: "schedule-2", position: "2", queuePosition: "2"}]}});

  assert.equal(await fixture.store.checkInvocation({owner, attemptId: "attempt-1", now}), false);
  assert.equal((await fixture.store.getActiveAttempts()).length, 1);

  const stale = await fixture.store.settleAttempt({
    owner, now,
    expectations: [{collection: "attempts", id: "attempt-1", token: firstAttempt._token}, {collection: "deliveries", id: "delivery-1", token: firstDelivery._token}],
    changes: {attempts: [{...firstAttempt, settledAt: now}], deliveries: [{...firstDelivery, state: "accepted"}]},
  });

  assert.equal(stale.conflict, true);
  assert.equal((await fixture.store.getRecord("deliveries", "delivery-1")).state, "canceled");

  const secondDelivery = await fixture.store.getRecord("deliveries", "delivery-2");
  const secondAdmission = {owner, now, changes: {deliveries: [{...secondDelivery, state: "inFlight", lastAttemptId: "attempt-2"}], attempts: [{...buildAttempt(owner), attemptId: "attempt-2", deliveryId: "delivery-2", scheduleId: "schedule-2", position: "2"}]}};
  const blocked = await fixture.store.admitAttempt(secondAdmission);

  assert.equal(blocked.capacity, true);
  assert.equal(await fixture.store.getRecord("attempts", "attempt-2"), null);

  const canceledDelivery = await fixture.store.getRecord("deliveries", "delivery-1");

  await fixture.store.settleAttempt({owner, now, expectations: [{collection: "attempts", id: "attempt-1", token: firstAttempt._token}, {collection: "deliveries", id: "delivery-1", token: canceledDelivery._token}], changes: {attempts: [{...firstAttempt, settledAt: now, outcome: "uncertain", effect: "possible"}], deliveries: [canceledDelivery]}});

  assert.equal((await fixture.store.admitAttempt(secondAdmission)).committed, true);
  assert.equal((await fixture.store.getRecord("deliveries", "delivery-1")).state, "canceled");
});


test.test("format rejection reads committed WAL metadata without changing DB or WAL data", async () => {
  const fixture = await createFixture();

  await fixture.store.close();

  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  try {
    database.prepare("UPDATE metadata SET value=? WHERE key='format'").run("unsupported-format-in-wal");

    const before = await readDatabaseSnapshot(fixture.databaseFilePath);

    assert.ok(Object.keys(before).some((fileName) => fileName.endsWith("-wal")));
    await assert.rejects(openSqliteStore(fixture), {code: "FORMAT_UNSUPPORTED"});
    assert.deepEqual(await readDatabaseSnapshot(fixture.databaseFilePath, before), before);
  } finally {
    database.close();
  }
});

test.test("SQLITE_BUSY before transaction admission is bounded and known no-effect", async () => {
  const fixture = await createFixture();
  const competing = new sqlite.DatabaseSync(fixture.databaseFilePath);

  competing.exec("BEGIN IMMEDIATE");

  const startedAt = performance.now();

  try {
    await assert.rejects(fixture.store.commitManagement(buildManagementPlan()), {code: "STORAGE_UNAVAILABLE", retryable: true, outcome: "noEffect"});
    assert.ok(performance.now() - startedAt < 2_000);
    assert.equal(await fixture.store.getReceipt("request-create"), null);
    assert.equal(await fixture.store.getRecord("schedules", "schedule-1"), null);
  } finally {
    competing.exec("ROLLBACK");
    competing.close();
  }

  assert.equal((await fixture.store.commitManagement(buildManagementPlan())).committed, true);
});


test.test("initialization faults close resources and recover the committed receipt after reopening", async () => {
  const scheduler = createScheduler({clock: {now: () => Date.parse(now), monotonicNow: () => performance.now()}});

  for (const boundary of ["beforeWrite", "beforeCommit", "afterCommit"]) {
    const initializationDirPath = await fs.mkdtemp(path.join(temporaryDirPath, "initialization-"));
    const databaseFilePath = path.join(initializationDirPath, "instance.sqlite");
    const instance = {instanceId: `initialization-${boundary}`, historyId: `history-${boundary}`, storageFormat, storageDriver: "sqlite", controlRevision: "1", createdAt: now, settings: {}};
    const initialReceipt = {
      requestId: `request-initialization-${boundary}`,
      position: "1",
      operation: "createInstance",
      intentFingerprint: `intent-${boundary}`,
      resourceIds: [instance.instanceId],
      recordedAt: now,
      retainUntil: "2027-01-14T12:00:00.000Z",
      result: {format: "agent-schedules/result", operation: "createInstance", instanceId: instance.instanceId, requestId: `request-initialization-${boundary}`, ok: true, data: instance, error: null, replayed: false, recordedAt: now, observedAt: now},
      tombstone: null,
    };
    const options = {databaseFilePath, instance, initialReceipt};
    let initializationError;

    await assert.rejects(createSqliteStore({...options, fault: (point) => {
      if (point === `initialization:${boundary}`) throw new Error("Injected initialization interruption");
    }}), (error) => {
      initializationError = error;
      return error.message === "Injected initialization interruption";
    });

    if (boundary === "afterCommit") {
      assert.equal(initializationError.code, "STORAGE_UNAVAILABLE");
      assert.equal(initializationError.outcome, "unknown");
      assert.equal(initializationError.retryable, true);
      assert.deepEqual(initializationError.details.statusQuery, {operation: "getMutationStatus", input: {requestId: initialReceipt.requestId}});
    } else {
      assert.equal(initializationError.outcome ?? "noEffect", "noEffect");
      await assert.rejects(openSqliteStore(options), {code: "FORMAT_UNSUPPORTED"});

      const inspection = new sqlite.DatabaseSync(databaseFilePath, {readOnly: true});

      try {
        assert.equal(inspection.prepare("SELECT count(*) AS count FROM sqlite_schema").get().count, 0);
      } finally {
        inspection.close();
      }

      const resumed = await createSqliteStore({...options, resumeEmpty: true});

      openStores.add(resumed);
      await resumed.close();
    }

    const reopened = await openFixture(options);
    const statusQuery = initializationError.details?.statusQuery ?? {operation: "getMutationStatus", input: {requestId: initialReceipt.requestId}};
    const mutationStatus = await scheduler.execute(statusQuery.operation, statusQuery.input, reopened);

    assert.equal(mutationStatus.ok, true);
    assert.equal(mutationStatus.data.status, "retained");
    assert.deepEqual(mutationStatus.data.result, initialReceipt.result);
    assert.equal(mutationStatus.data.retainUntil, initialReceipt.retainUntil);
    assert.equal(mutationStatus.data.tombstone, null);
    assert.equal(await reopened.getUpperPosition("receipts"), "1");
    assert.equal((await reopened.getInstance()).instanceId, instance.instanceId);
    await reopened.close();
  }
});

test.test("retention queries search partial time indexes with bounded due_at predicates", async (context) => {
  const fixture = await createFixture();
  const preparedQueries = [];
  const originalPrepare = sqlite.DatabaseSync.prototype.prepare;
  const before = "2026-11-15T12:00:00.000Z";

  context.mock.method(sqlite.DatabaseSync.prototype, "prepare", function (query) {
    if (/^SELECT body,token FROM records INDEXED BY \w+_retention/.test(query)) preparedQueries.push(query);

    return originalPrepare.call(this, query);
  });

  const inspection = new sqlite.DatabaseSync(fixture.databaseFilePath, {readOnly: true});

  try {
    const indexes = inspection.prepare("PRAGMA index_list('records')").all();

    for (const collection of ["deliveries", "receipts", "schedules"]) {
      const index = indexes.find((candidate) => candidate.name === `${collection}_retention`);

      assert.equal(index?.partial, 1);
      await fixture.store.getRetentionCandidates(collection, {before, now, limit: 2});

      const query = preparedQueries.at(-1);
      const parameters = collection === "receipts" ? [now, before, 2] : [before, 2];
      const queryPlan = inspection.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...parameters);
      const recordSearch = queryPlan.find((step) => step.detail.includes(`INDEX ${collection}_retention`));

      assert.ok(recordSearch, JSON.stringify(queryPlan));
      assert.match(recordSearch.detail, /^SEARCH records USING (?:COVERING )?INDEX \w+_retention \(due_at<\?\)$/);
      assert.equal(queryPlan.some((step) => /^SCAN records\b/.test(step.detail)), false);
    }

    assert.equal(preparedQueries.length, 3);
  } finally {
    inspection.close();
  }
});

test.test("retention candidates are bounded and exclude active, fresh, unresolved, and retained evidence", async () => {
  const fixture = await createFixture();
  const before = "2026-11-15T12:00:00.000Z";
  const old = "2026-11-01T12:00:00.000Z";
  const future = "2027-01-01T12:00:00.000Z";
  const terminalDeliveries = ["accepted", "expired", "failed", "canceled"].map((state, index) => ({...buildDelivery(), deliveryId: `eligible-delivery-${index}`, state, terminalAt: old, position: String(index + 1)}));
  const unresolvedDeliveries = Array.from({length: 1_000}, (_, index) => ({...buildDelivery(), deliveryId: `unresolved-delivery-${index}`, state: index % 2 ? "held" : "waiting", nextAttemptAt: old, position: String(index + 100)}));
  const schedules = [
    ...["a", "b", "c"].map((suffix, index) => ({...buildSchedule(), scheduleId: `eligible-schedule-${suffix}`, position: String(index + 1), state: "canceled", _canceledAt: old})),
    {...buildSchedule(), scheduleId: "schedule-with-delivery", position: "4", state: "canceled", _canceledAt: old},
    {...buildSchedule(), scheduleId: "schedule-at-cutoff", position: "5", state: "canceled", _canceledAt: before},
    {...buildSchedule(), scheduleId: "retired-schedule", position: "6", state: "canceled", _canceledAt: old, retired: true},
    {...buildSchedule(), scheduleId: "enabled-schedule", position: "7", _canceledAt: old},
  ];
  const receipts = [
    ...["a", "b"].map((suffix, index) => ({...buildReceipt(`eligible-receipt-${suffix}`), position: String(index + 1), recordedAt: old, retainUntil: "2026-12-01T12:00:00.000Z"})),
    {...buildReceipt("eligible-receipt-at-retention-deadline"), position: "3", recordedAt: old, retainUntil: now},
    {...buildReceipt("receipt-at-recorded-cutoff"), position: "4", recordedAt: before, retainUntil: now},
    {...buildReceipt("receipt-retained-until-future"), position: "5", recordedAt: old, retainUntil: future},
    {...buildReceipt("retired-receipt"), position: "6", recordedAt: old, retainUntil: old, tombstone: {requestId: "retired-receipt"}},
  ];

  await fixture.store.commitManagement({changes: {
    schedules,
    receipts,
    deliveries: [
      ...terminalDeliveries,
      ...unresolvedDeliveries,
      {...buildDelivery(), deliveryId: "delivery-at-cutoff", state: "accepted", terminalAt: before},
      {...buildDelivery(), deliveryId: "fresh-delivery", state: "accepted", terminalAt: future},
      {...buildDelivery(), deliveryId: "active-terminal-delivery", state: "canceled", terminalAt: old},
      {...buildDelivery(), deliveryId: "schedule-evidence", scheduleId: "schedule-with-delivery", state: "held", nextAttemptAt: old},
    ],
    attempts: [{...buildAttempt({ownerEpoch: "1"}), attemptId: "active-terminal-attempt", deliveryId: "active-terminal-delivery", settledAt: null}],
  }});

  const expectedIds = {
    deliveries: terminalDeliveries.map((delivery) => delivery.deliveryId),
    receipts: ["eligible-receipt-a", "eligible-receipt-b", "eligible-receipt-at-retention-deadline"],
    schedules: ["eligible-schedule-a", "eligible-schedule-b", "eligible-schedule-c"],
  };
  const idFields = {deliveries: "deliveryId", receipts: "requestId", schedules: "scheduleId"};

  for (const collection of ["deliveries", "receipts", "schedules"]) {
    const candidates = await fixture.store.getRetentionCandidates(collection, {before, now, limit: 10});

    assert.deepEqual(candidates.map((candidate) => candidate[idFields[collection]]), expectedIds[collection]);

    for (const limit of [1, 2]) {
      const boundedCandidates = await fixture.store.getRetentionCandidates(collection, {before, now, limit});

      assert.equal(boundedCandidates.length, limit);
      assert.deepEqual(boundedCandidates.map((candidate) => candidate[idFields[collection]]), expectedIds[collection].slice(0, limit));
    }
  }

  assert.equal((await fixture.store.getActiveAttempts()).length, 1);
  assert.equal(await fixture.store.countRecords("deliveries", {states: ["waiting", "held"]}), 1_001);
});

async function createFixture(overrides = {}) {
  fixtureCount += 1;

  const databaseFilePath = path.join(temporaryDirPath, `fixture-${fixtureCount}`, "instance.sqlite");
  const instance = {
    instanceId: `instance-${fixtureCount}`,
    storageFormat,
    storageDriver: "sqlite",
    historyId: `history-${fixtureCount}`,
    controlRevision: "1",
    createdAt: now,
    settings: {maxActiveAttempts: 8, maxUnresolvedDeliveries: 10_000, maxUnresolvedDeliveriesPerSchedule: 1_000, dispatchesPerSecond: 50, ...overrides.settings},
  };
  const store = await createSqliteStore({databaseFilePath, instance});

  openStores.add(store);

  return {store, databaseFilePath, instance, instanceId: instance.instanceId, historyId: instance.historyId};
}

async function openFixture(fixture, options = {}) {
  const store = await openSqliteStore({...fixture, ...options});

  openStores.add(store);

  return store;
}

async function readDatabaseSnapshot(databaseFilePath, originalSnapshot) {
  const databaseFileName = path.basename(databaseFilePath);
  const presentFileNames = await fs.readdir(path.dirname(databaseFilePath));
  const fileNames = originalSnapshot ? Object.keys(originalSnapshot) : presentFileNames.filter((fileName) => [databaseFileName, `${databaseFileName}-wal`].includes(fileName));
  const snapshot = {};

  for (const fileName of fileNames) {
    const fileContent = await fs.readFile(path.join(path.dirname(databaseFilePath), fileName));

    snapshot[fileName] = crypto.createHash("sha256").update(fileContent).digest("hex");
  }

  return snapshot;
}

function buildManagementPlan() {
  return {
    expectations: [{collection: "schedules", id: "schedule-1", token: null}],
    counters: {schedules: "1", receipts: "1"},
    changes: {schedules: [buildSchedule()]},
    receipt: buildReceipt("request-create"),
  };
}

function buildReceipt(requestId) {
  return {requestId, position: "1", fingerprint: "canonical-intent", recordedAt: now, result: {scheduleId: "schedule-1", controlRevision: "1"}};
}

function buildSchedule() {
  return {scheduleId: "schedule-1", position: "1", state: "enabled", controlRevision: "1", definitionGeneration: "1", metadata: {label: "original"}, evaluation: {nextNominalAt: now}};
}

function buildDelivery() {
  return {deliveryId: "delivery-1", position: "1", queuePosition: "1", scheduleId: "schedule-1", definitionGeneration: "1", state: "waiting", nextAttemptAt: now, expiresAt: null, retryDeadlineAt: null, policies: {maxConcurrentDeliveries: 1}};
}

function buildAttempt(owner) {
  return {attemptId: "attempt-1", position: "1", deliveryId: "delivery-1", scheduleId: "schedule-1", ownerEpoch: owner.ownerEpoch, admittedAt: now, deadlineAt: "2026-12-15T12:00:05.000Z", settledAt: null};
}

test.test("historical occurrence lookups use schedule and coverage time bounds without sorting history", async (context) => {
  const fixture = await createFixture();
  const queries = [];
  const originalPrepare = sqlite.DatabaseSync.prototype.prepare;

  context.mock.method(sqlite.DatabaseSync.prototype, "prepare", function (query) {
    if (query.startsWith("SELECT body,token FROM records INDEXED BY coverage_bounds")) queries.push(query);

    return originalPrepare.call(this, query);
  });

  await fixture.store.getCoverageDeliveries("schedule", now);
  await fixture.store.getDispositions("schedule", now);

  const database = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });

  try {
    assert.equal(queries.length, 2);

    for (const query of queries) {
      const queryPlan = database.prepare(`EXPLAIN QUERY PLAN ${query}`).all("schedule", now, now);

      assert.ok(queryPlan.some((step) => /SEARCH records USING INDEX coverage_bounds \(collection=\? AND schedule_id=\? AND <expr>>\?\)/.test(step.detail)), JSON.stringify(queryPlan));
      assert.equal(queryPlan.some((step) => /SCAN records|TEMP B-TREE/.test(step.detail)), false);
    }
  } finally {
    database.close();
  }
});
