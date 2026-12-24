import * as assert from "node:assert/strict";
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
