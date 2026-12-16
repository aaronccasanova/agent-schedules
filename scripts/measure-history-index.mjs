import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";

import { createSqliteStore } from "../packages/storage-sqlite/src/index.mjs";

// This local microbenchmark isolates one index. It does not measure engine throughput.
const historyCount = 1280;
const sampleCount = 7;
const batchSize = 32;
const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-index-"));

try {
  const samples = [];

  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex += 1) {
    for (const indexed of sampleIndex % 2 ? [true, false] : [false, true]) {
      samples.push(await measureHistoryIndex({ sampleIndex, indexed }));
    }
  }

  console.log(JSON.stringify({
    node: process.version, sqlite: process.versions.sqlite, platform: `${process.platform}/${process.arch}`,
    historyCount, sampleCount, batchSize, journalMode: "WAL", synchronous: "FULL",
    records: { deliveries: historyCount, attempts: historyCount, schedules: 20, actions: 20, receipts: 200 },
    summaries: [false, true].map((indexed) => {
      const matchingSamples = samples.filter((sample) => sample.indexed === indexed);

      return {
        indexed,
        insertMilliseconds: summarizeMeasurements(matchingSamples.map((sample) => sample.insertMilliseconds)),
        updateMilliseconds: summarizeMeasurements(matchingSamples.map((sample) => sample.updateMilliseconds)),
        databaseBytes: matchingSamples.map((sample) => sample.databaseBytes),
        indexBytes: matchingSamples.map((sample) => sample.indexBytes),
      };
    }),
    queryPlans: samples.find((sample) => sample.indexed).queryPlans,
  }, null, 2));
} finally {
  fs.rmSync(temporaryDirPath, { recursive: true, force: true });
}

async function measureHistoryIndex({ sampleIndex, indexed }) {
  const databaseFilePath = path.join(temporaryDirPath, `${sampleIndex}-${indexed}.sqlite`);
  const store = await createSqliteStore({ databaseFilePath, instance: { instanceId: "benchmark" } });

  await store.close();

  const database = new sqlite.DatabaseSync(databaseFilePath);

  try {
    database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");

    if (!indexed) database.exec("DROP INDEX records_schedule_position");

    const recordStatement = database.prepare(`INSERT INTO records(collection,id,position,schedule_id,delivery_id,state,due_at,active,body,token) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(collection,id) DO UPDATE SET position=excluded.position,schedule_id=excluded.schedule_id,delivery_id=excluded.delivery_id,state=excluded.state,due_at=excluded.due_at,active=excluded.active,body=excluded.body,token=excluded.token`);
    const deliveryRecords = [];
    const attemptRecords = [];

    database.exec("BEGIN IMMEDIATE");

    for (const [collection, count] of [["schedules", 20], ["actions", 20], ["receipts", 200]]) {
      for (let recordIndex = 0; recordIndex < count; recordIndex += 1) {
        recordStatement.run(collection, `${collection}-${recordIndex}`, String(recordIndex + 1), collection === "schedules" ? `schedule-${recordIndex}` : null, null, "retained", null, 0, JSON.stringify({ value: "retained metadata" }), "created");
      }
    }

    database.exec("COMMIT");

    for (let recordIndex = 0; recordIndex < historyCount; recordIndex += 1) {
      deliveryRecords.push({ deliveryId: `delivery-${recordIndex}`, position: String(recordIndex + 1), scheduleId: `schedule-${recordIndex % 20}`, state: "inFlight", payload: { text: "A representative scheduled cue." } });
      attemptRecords.push({ attemptId: `attempt-${recordIndex}`, position: String(recordIndex + 1), deliveryId: `delivery-${recordIndex}`, _scheduleId: `schedule-${recordIndex % 20}`, settledAt: null, outcome: null, effect: "possible", diagnostic: null });
    }

    const insertStartedAt = performance.now();

    for (let batchOffset = 0; batchOffset < historyCount; batchOffset += batchSize) {
      database.exec("BEGIN IMMEDIATE");

      for (let recordIndex = batchOffset; recordIndex < Math.min(batchOffset + batchSize, historyCount); recordIndex += 1) {
        const delivery = deliveryRecords[recordIndex];
        const attempt = attemptRecords[recordIndex];

        recordStatement.run("deliveries", delivery.deliveryId, delivery.position, delivery.scheduleId, null, "inFlight", null, 0, JSON.stringify(delivery), "created");
        recordStatement.run("attempts", attempt.attemptId, attempt.position, attempt._scheduleId, attempt.deliveryId, null, null, 1, JSON.stringify(attempt), "created");
      }

      database.exec("COMMIT");
    }

    const insertMilliseconds = performance.now() - insertStartedAt;
    const updateStartedAt = performance.now();

    for (let batchOffset = 0; batchOffset < historyCount; batchOffset += batchSize) {
      database.exec("BEGIN IMMEDIATE");

      for (let recordIndex = batchOffset; recordIndex < Math.min(batchOffset + batchSize, historyCount); recordIndex += 1) {
        const delivery = { ...deliveryRecords[recordIndex], state: "accepted" };
        const attempt = { ...attemptRecords[recordIndex], settledAt: "2026-12-16T00:00:00.000Z", outcome: "accepted", effect: "accepted" };

        recordStatement.run("deliveries", delivery.deliveryId, delivery.position, delivery.scheduleId, null, "accepted", null, 0, JSON.stringify(delivery), "settled");
        recordStatement.run("attempts", attempt.attemptId, attempt.position, attempt._scheduleId, attempt.deliveryId, null, null, 0, JSON.stringify(attempt), "settled");
      }

      database.exec("COMMIT");
    }

    const updateMilliseconds = performance.now() - updateStartedAt;
    const queryPlans = {
      page: database.prepare(`EXPLAIN QUERY PLAN SELECT body,token FROM records WHERE collection=? AND schedule_id=?
        AND (length(position),position) > (length(?),?) AND (length(position),position) <= (length(?),?)
        ORDER BY length(position),position LIMIT ?`).all("attempts", "schedule-1", "0", "0", String(historyCount), String(historyCount), 80).map((entry) => entry.detail),
      upper: database.prepare("EXPLAIN QUERY PLAN SELECT position FROM records WHERE collection=? AND schedule_id=? ORDER BY length(position) DESC,position DESC LIMIT 1").all("attempts", "schedule-1").map((entry) => entry.detail),
    };
    const indexBytes = database.prepare("SELECT coalesce(sum(pgsize),0) AS bytes FROM dbstat WHERE name='records_schedule_position'").get().bytes;

    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");

    return { indexed, insertMilliseconds, updateMilliseconds, databaseBytes: fs.statSync(databaseFilePath).size, indexBytes, queryPlans };
  } finally {
    database.close();
  }
}

function summarizeMeasurements(measurements) {
  const orderedMeasurements = [...measurements].sort((left, right) => left - right);

  return { median: orderedMeasurements[Math.floor(orderedMeasurements.length / 2)], minimum: orderedMeasurements[0], maximum: orderedMeasurements.at(-1) };
}
