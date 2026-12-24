import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as url from "node:url";

import { createScheduler, execute, startEngine } from "../packages/core/src/index.mjs";
import { adoptSqlite } from "../packages/storage-sqlite/src/adopt.mjs";

const previousDirPath = process.argv[2];

if (!previousDirPath || !path.isAbsolute(previousDirPath)) throw new Error("Supply the absolute path of a trusted checkout at 8fcf133.");

const previous = await import(url.pathToFileURL(path.join(previousDirPath, "packages/core/src/index.mjs")));
const build = await previous.getBuild();

assert.equal(build.data.sourceCommit, "8fcf133f730eba204719f9d2ce2e99371907bc00");
assert.equal(build.data.dirty, false);

const instanceDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "verify-adoption-"));

try {
  await verifyAdoption();
  console.log("Verified sqlite-4 copy, attempt evidence, pending work, exact replay, and old/new format refusal.");
} finally {
  fs.rmSync(instanceDirPath, { recursive: true, force: true });
}

async function verifyAdoption() {
  const sourceFilePath = path.join(instanceDirPath, "source.sqlite");
  const sourceManifestFilePath = path.join(instanceDirPath, "source.json");
  const destinationDirPath = path.join(instanceDirPath, "adopted");
  const source = { instanceManifestFilePath: sourceManifestFilePath };
  let now = Date.now();
  const clock = { now: () => now, monotonicNow: () => performance.now() };
  const scheduler = previous.createScheduler({
    clock, random: () => 0,
    adapter(config, envelope) {
      return {
        outcome: "accepted", effect: "accepted", receipt: {
          acceptanceBoundary: "endpointAccepted", deliveryId: envelope.deliveryId, receiverId: "test",
          receiptId: "retryableFailure", acceptedAt: new Date(now).toISOString(),
        },
      };
    },
  });

  const call = async (operation, input = {}) => {
    const result = await scheduler.execute(operation, input, source);

    assert.ok(result.ok, JSON.stringify(result.error));
    return result;
  };

  const created = await call("createInstance", {
    instanceId: "legacy", requestId: "instance", manifestFilePath: sourceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath: sourceFilePath } },
  });
  const config = {
    kind: "command", executableFilePath: process.execPath, workingDirPath: instanceDirPath, arguments: [],
    acceptanceBoundary: "endpointAccepted", replaySafety: { mode: "repeatSafe" },
  };

  await call("createAction", { requestId: "action", actionId: "script", config });
  const input = {
    requestId: "create", scheduleId: "hourly", definition: {
      time: { kind: "interval", everyMs: 3600000 }, destination: "target", payload: "retryableFailure", action: { actionId: "script" },
    },
  };
  const original = await call("createSchedule", input);

  await call("updateAction", { requestId: "edit", actionId: "script", expectedActionRevision: "1", config });
  now += 3600000;
  await call("stepEngine");
  now += 3600000;
  // A controlled refusal on a different scheduler leaves the second occurrence outstanding.
  const retry = previous.createScheduler({ clock, adapter: async () => ({ outcome: "retryableFailure", effect: "possible", diagnostic: "retryableFailure" }) });

  assert.equal((await retry.execute("stepEngine", {}, source)).data.attemptsSettled, 1);
  const schedule = (await call("getSchedule", { scheduleId: "hourly" })).data;
  const deliveries = (await call("listDeliveries")).data.items;
  const attempts = (await call("listAttempts")).data.items;

  assert.deepEqual(deliveries.map((delivery) => delivery.state), ["accepted", "retrying"]);
  assert.equal(schedule.action.actionRevision, "1");
  const originalDigest = digestFile(sourceFilePath);
  const originalManifest = digestFile(sourceManifestFilePath);

  await assert.rejects(startEngine(source), { code: "FORMAT_UNSUPPORTED" });
  const adoption = await adoptSqlite(sourceManifestFilePath, destinationDirPath);
  const target = { instanceManifestFilePath: adoption.manifestFilePath };

  assert.equal(adoption.convertedAttempts, 1);
  assert.equal(digestFile(sourceFilePath), originalDigest);
  assert.equal(digestFile(sourceManifestFilePath), originalManifest);
  assert.equal((await execute("getInstance", {}, target)).data.historyId, created.data.historyId);
  assert.deepEqual((await execute("getSchedule", { scheduleId: "hourly" }, target)).data, schedule);
  assert.deepEqual((await execute("listDeliveries", {}, target)).data.items, deliveries);
  assert.deepEqual((await execute("listAttempts", {}, target)).data.items, [attempts[0], { ...attempts[1], outcome: "temporaryFailure" }]);
  assert.deepEqual(await execute("createSchedule", input, target), { ...original, replayed: true });
  assert.deepEqual((await execute("getMutationStatus", { requestId: "instance" }, target)).data.result, created);
  const targetFilePath = path.join(destinationDirPath, "instance.sqlite");
  const originalTarget = digestFile(targetFilePath);

  await assert.rejects(previous.startEngine(target), { code: "FORMAT_UNSUPPORTED" });
  // Point a previous-format manifest at the new database to verify independent driver refusal.
  const forged = JSON.parse(fs.readFileSync(sourceManifestFilePath, "utf8"));

  forged.storage.options.databaseFilePath = targetFilePath;
  const mismatchedFilePath = path.join(instanceDirPath, "mismatch.json");

  fs.writeFileSync(mismatchedFilePath, JSON.stringify(forged));
  await assert.rejects(previous.startEngine({ instanceManifestFilePath: mismatchedFilePath }), { code: "FORMAT_UNSUPPORTED" });
  await assert.rejects(adoptSqlite(mismatchedFilePath, path.join(instanceDirPath, "bad")));
  await assert.rejects(adoptSqlite(sourceManifestFilePath, destinationDirPath), { code: "EEXIST" });
  assert.equal(digestFile(targetFilePath), originalTarget);
  const database = new sqlite.DatabaseSync(targetFilePath, { readOnly: true });

  assert.equal(database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  database.close();
  const invoked = [];
  const successor = createScheduler({ clock, adapter: async (action, envelope) => {
    invoked.push(envelope);
    return { outcome: "permanentRejection", effect: "none" };
  } });

  now += 2000;
  assert.equal((await successor.execute("stepEngine", {}, target)).data.attemptsSettled, 1);
  assert.equal(invoked[0].deliveryId, deliveries[1].deliveryId);
  assert.equal(invoked[0].actionRevision, "1");
  assert.equal(invoked[0].payload, "retryableFailure");
  assert.equal((await execute("getDelivery", { deliveryId: invoked[0].deliveryId }, target)).data.uncertainEffect, true);
  assert.equal(digestFile(sourceFilePath), originalDigest);
}

function digestFile(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}
