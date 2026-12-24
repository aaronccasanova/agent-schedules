import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import { adoptSqlite } from "../packages/storage-sqlite/src/adopt.mjs";

import { createDeliveryFixture } from "./create-delivery-fixture.mjs";

test.test("Adoption rejects unknown formats and a live lease before reserving a directory", async (context) => {
  const fixture = await createDeliveryFixture(context);
  const filePath = fixture.context.instanceManifestFilePath;
  const manifest = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const destinationDirPath = path.join(path.dirname(filePath), "target");

  await assert.rejects(adoptSqlite(filePath, destinationDirPath), /sqlite-4/);
  manifest.storageFormat = "agent-schedules/sqlite-4";
  fs.writeFileSync(filePath, JSON.stringify(manifest));
  const original = fs.readFileSync(fixture.databaseFilePath);

  await assert.rejects(adoptSqlite(filePath, destinationDirPath), /does not match/);
  assert.deepEqual(fs.readFileSync(fixture.databaseFilePath), original);

  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  try {
    database.exec(`
      UPDATE metadata SET value='agent-schedules/sqlite-4' WHERE key='format';
      UPDATE instance SET body=json_set(body,'$.storageFormat','agent-schedules/sqlite-4');
      UPDATE lease SET body=json_set(body,'$.ownerId','running','$.leaseExpiresAt','9999-01-01T00:00:00Z');
    `);

    const walFilePath = fixture.databaseFilePath + "-wal";
    const wal = fs.readFileSync(walFilePath);

    await assert.rejects(adoptSqlite(filePath, destinationDirPath), /Stop the source/);
    assert.deepEqual(fs.readFileSync(walFilePath), wal);
    assert.equal(fs.existsSync(destinationDirPath), false);

    // Existing new-format indexes cause a failed conversion, never a ready manifest.
    database.exec("UPDATE lease SET body=json_set(body,'$.ownerId',NULL)");
    await assert.rejects(adoptSqlite(filePath, destinationDirPath), /already exists/);
    assert.equal(fs.existsSync(path.join(destinationDirPath, "instance.json")), false);
    assert.equal(database.prepare("SELECT value FROM metadata WHERE key='format'").get().value, manifest.storageFormat);
  } finally {
    database.close();
  }
});

for (const [problem, damage] of [
  ["missing dispatch ledger", "DROP TABLE dispatches"],
  ["missing record token", "ALTER TABLE records RENAME COLUMN token TO old_token"],
  ["missing recovery index", "DROP INDEX attempts_active"],
  ["missing counters", "DELETE FROM counters"],
  ["malformed counters", "UPDATE counters SET body=json_set(body,'$.deliveries','unknown')"],
  ["unknown outcome", "UPDATE records SET body=json_set(body,'$.outcome','unknown') WHERE collection='attempts'"],
  ["unknown late outcome", "UPDATE records SET body=json_set(body,'$._lateEvidence[1].outcome','unknown') WHERE collection='attempts'"],
  ["extra late outcome", "UPDATE records SET body=json_set(body,'$._lateEvidence[2]',json_object('outcome','retryableFailure')) WHERE collection='attempts'"],
  ["settled attempt marked active", "UPDATE records SET active=1 WHERE collection='attempts'"],
]) {
  test.test(`Adoption refuses a sqlite-4 copy with ${problem} before creating a destination`, async (context) => {
    const source = await createPreviousSource(context, damage);
    const original = fs.readFileSync(source.databaseFilePath);

    await assert.rejects(adoptSqlite(source.manifestFilePath, source.destinationDirPath), /sqlite-4/);
    assert.equal(fs.existsSync(source.destinationDirPath), false);
    assert.deepEqual(fs.readFileSync(source.databaseFilePath), original);
  });
}

test.test("Adoption CLI distinguishes refusals without exposing paths or source contents", async (context) => {
  const source = await createPreviousSource(context, `
    UPDATE lease SET body=json_set(body,'$.ownerId','running','$.leaseExpiresAt','9999-01-01T00:00:00Z')
  `);
  const destinationDirPath = source.destinationDirPath + "-private-path";
  const original = fs.readFileSync(source.databaseFilePath);

  checkRefusal(/Stop the source engine and wait for release or lease expiry/);
  assert.equal(fs.existsSync(destinationDirPath), false);
  assert.deepEqual(fs.readFileSync(source.databaseFilePath), original);

  const database = new sqlite.DatabaseSync(source.databaseFilePath);

  try {
    database.exec("UPDATE lease SET body=json_set(body,'$.ownerId',NULL,'$.leaseExpiresAt',NULL)");
  } finally {
    database.close();
  }

  fs.mkdirSync(destinationDirPath);
  checkRefusal(/destination already exists/i);
  assert.deepEqual(fs.readdirSync(destinationDirPath), []);

  fs.writeFileSync(source.manifestFilePath, "private-content is not JSON");
  checkRefusal(/invalid JSON/i);

  function checkRefusal(reason) {
    const result = childProcess.spawnSync(process.execPath, [
      path.resolve(import.meta.dirname, "../packages/storage-sqlite/src/adopt.mjs"), source.manifestFilePath, destinationDirPath,
    ], { encoding: "utf8" });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, reason);
    assert.match(result.stderr, /Inspect any partial copy/);
    assert.doesNotMatch(result.stderr, /private-path|private-content|at adoptSqlite/);
    assert.ok(!result.stderr.includes(path.dirname(source.manifestFilePath)));
  }
});

test.test("Adoption converts both late outcomes and preserves opaque evidence and exact receipts", async (context) => {
  const source = await createPreviousSource(context);

  await adoptSqlite(source.manifestFilePath, source.destinationDirPath);
  const database = new sqlite.DatabaseSync(path.join(source.destinationDirPath, "instance.sqlite"), { readOnly: true });

  try {
    const attempt = JSON.parse(database.prepare("SELECT body FROM records WHERE collection='attempts'").get().body);

    assert.equal(attempt.outcome, "temporaryFailure");
    assert.deepEqual(attempt._lateEvidence.map((evidence) => evidence.outcome), ["temporaryFailure", "temporaryFailure"]);
    assert.equal(attempt._lateEvidence[0].diagnostic, "retryableFailure");
    assert.deepEqual(readReceipts(database), source.receipts);
  } finally {
    database.close();
  }
});

test.test("Adoption preserves an unsettled attempt for recovery", async (context) => {
  const source = await createPreviousSource(context, `
    UPDATE records SET active=1,body=json_remove(json_set(body,'$.outcome',NULL,'$.settledAt',NULL),'$._lateEvidence') WHERE collection='attempts';
    UPDATE records SET state='inFlight',body=json_set(body,'$.state','inFlight') WHERE collection='deliveries';
  `);
  const adoption = await adoptSqlite(source.manifestFilePath, source.destinationDirPath);
  const database = new sqlite.DatabaseSync(path.join(source.destinationDirPath, "instance.sqlite"), { readOnly: true });

  try {
    const attempt = database.prepare("SELECT active,body FROM records WHERE collection='attempts'").get();

    assert.equal(adoption.convertedAttempts, 0);
    assert.equal(attempt.active, 1);
    assert.equal(JSON.parse(attempt.body).outcome, null);
    assert.deepEqual(readReceipts(database), source.receipts);
  } finally {
    database.close();
  }
});

// Model the previous schema locally. The cross-commit verification script also
// exercises the actual sqlite-4 writer against a separate clean checkout.
async function createPreviousSource(context, changes) {
  let now = Date.parse("2025-12-31T23:59:59Z");
  const fixture = await createDeliveryFixture(context, {
    clock: { now: () => now, monotonicNow: () => performance.now() },
    adapter: () => ({ outcome: "temporaryFailure", effect: "possible" }),
  });

  await fixture.createAction("script");
  await fixture.createSchedule("hourly", "script", { payload: "retryableFailure" });
  now += 1000;
  assert.equal((await fixture.call("stepEngine")).attemptsSettled, 1);

  const manifestFilePath = fixture.context.instanceManifestFilePath;
  const manifest = JSON.parse(fs.readFileSync(manifestFilePath, "utf8"));
  const destinationDirPath = path.join(path.dirname(manifestFilePath), "target");
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  try {
    manifest.storageFormat = "agent-schedules/sqlite-4";
    fs.writeFileSync(manifestFilePath, JSON.stringify(manifest));
    database.exec(`
      DROP INDEX attempts_active_position;
      DROP INDEX deliveries_live_position;
      DROP INDEX deliveries_live_state;
      DROP INDEX deliveries_schedule_queue;
      DROP INDEX deliveries_queue;
      DROP INDEX failed_delivery_retry;
      UPDATE metadata SET value='agent-schedules/sqlite-4' WHERE key='format';
      UPDATE instance SET body=json_set(body,'$.storageFormat','agent-schedules/sqlite-4');
      UPDATE records SET body=json_set(body,'$.outcome','retryableFailure','$._lateEvidence',
        json_array(json_object('outcome','retryableFailure','diagnostic','retryableFailure'),json_object('outcome','retryableFailure')))
        WHERE collection='attempts';
    `);
    const receipts = readReceipts(database);

    if (changes) database.exec(changes);

    assert.equal(database.prepare("PRAGMA quick_check").get().quick_check, "ok");

    return { manifestFilePath, databaseFilePath: fixture.databaseFilePath, destinationDirPath, receipts };
  } finally {
    database.close();
  }
}

function readReceipts(database) {
  return database.prepare("SELECT id,body,token FROM records WHERE collection='receipts' ORDER BY id").all();
}
