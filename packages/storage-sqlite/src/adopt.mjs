import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as url from "node:url";

import { createLiveIndexes, createRebindIndexes, storageFormat } from "./index.mjs";

const previousFormat = "agent-schedules/sqlite-4";
const installationDirPath = path.resolve(import.meta.dirname, "../../..");
const previousOutcomes = new Set(["accepted", "retryableFailure", "blocked", "permanentRejection", "uncertain", "canceledBeforeInvocation"]);
const previousColumns = {
  metadata: ["key", "value"],
  instance: ["id", "body", "token"],
  counters: ["id", "body", "token"],
  lease: ["id", "body"],
  records: ["collection", "id", "position", "schedule_id", "delivery_id", "state", "due_at", "active", "body", "token"],
  dispatches: ["attempt_id", "admitted_at"],
};
const previousIndexes = [
  "records_position", "records_schedule_position", "schedules_due", "calendar_refresh", "deliveries_schedule",
  "attempts_delivery", "attempts_active", "coverage_bounds", "deliveries_retention", "receipts_retention", "schedules_retention",
];

// Only these fixed messages are safe for the CLI. System and parser errors can include paths or stored data.
class AdoptionError extends Error {}

/** Explicit offline copy. Never open the source for writing or publish an incomplete target. */
export async function adoptSqlite(sourceManifestFilePath, destinationDirPath) {
  if (!path.isAbsolute(sourceManifestFilePath) || !path.isAbsolute(destinationDirPath)) {
    throw new AdoptionError("Select an absolute source manifest and a new absolute destination directory.");
  }

  const parentDirPath = fs.realpathSync(path.dirname(destinationDirPath));
  const targetDirPath = path.join(parentDirPath, path.basename(destinationDirPath));

  if (targetDirPath === installationDirPath || targetDirPath.startsWith(installationDirPath + path.sep)) {
    throw new AdoptionError("Keep instance data outside the installation.");
  }

  const manifest = JSON.parse(fs.readFileSync(sourceManifestFilePath, "utf8"));
  const sourceFilePath = manifest.storage?.options?.databaseFilePath;

  if (manifest.format !== "agent-schedules/instance" || manifest.storageFormat !== previousFormat || manifest.initializing
    || manifest.storage?.driver !== "sqlite" || !path.isAbsolute(sourceFilePath ?? "") || !manifest.instanceId || !manifest.historyId) {
    throw new AdoptionError("Expected a completed sqlite-4 instance manifest.");
  }

  const databaseFilePath = path.join(targetDirPath, "instance.sqlite");
  const manifestFilePath = path.join(targetDirPath, "instance.json");
  const source = new sqlite.DatabaseSync(sourceFilePath, { readOnly: true, timeout: 100 });

  try {
    const version = source.prepare("PRAGMA data_version");
    const originalVersion = version.get().data_version;

    inspectSource(source, manifest);
    fs.mkdirSync(targetDirPath, { mode: 0o700 });
    fs.closeSync(fs.openSync(databaseFilePath, "wx", 0o600));

    // The SQLite backup API includes committed WAL frames.
    await sqlite.backup(source, databaseFilePath);
    const convertedAttempts = convertCopy(databaseFilePath, manifest);

    if (version.get().data_version !== originalVersion) throw new AdoptionError("The source changed. Stop all writers before copying.");

    const destination = {
      format: manifest.format, storageFormat, instanceId: manifest.instanceId, historyId: manifest.historyId,
      storage: { driver: "sqlite", options: { databaseFilePath } },
    };
    const stagingFilePath = path.join(targetDirPath, "manifest.pending");

    fs.writeFileSync(stagingFilePath, JSON.stringify(destination) + "\n", { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(stagingFilePath, manifestFilePath);

    for (const directory of [targetDirPath, parentDirPath]) {
      const descriptor = fs.openSync(directory, "r");

      try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    }

    return { manifestFilePath, storageFormat, convertedAttempts };
  } finally {
    source.close();
  }
}

function inspectSource(database, manifest) {
  inspectSchema(database);

  const format = database.prepare("SELECT value FROM metadata WHERE key='format'").get()?.value;
  const instance = readSingleton(database, "instance");

  if (format !== previousFormat || instance.storageFormat !== previousFormat || instance.storageDriver !== "sqlite"
    || instance.instanceId !== manifest.instanceId || instance.historyId !== manifest.historyId) {
    throw new AdoptionError("The sqlite-4 identity, history, or format does not match.");
  }

  const lease = readSingleton(database, "lease");
  const counters = readSingleton(database, "counters");

  if (!instance.settings || !instance._cursorSecret || !isDecimal(lease.ownerEpoch) || !isDecimal(counters.receipts)
    || !Object.values(counters).every(isDecimal)) throw new AdoptionError("Unsupported sqlite-4 instance, lease, or counters.");

  if (lease.ownerId && !(Date.parse(lease.leaseExpiresAt) <= Date.now())) throw new AdoptionError("Stop the source engine and wait for release or lease expiry.");
  if (database.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw new AdoptionError("The source database failed its integrity check.");
  if (database.prepare("SELECT 1 FROM records WHERE collection='actions' AND json_extract(body,'$.config.kind') IS NOT 'command' LIMIT 1").get()) {
    throw new AdoptionError("Unsupported sqlite-4 action.");
  }

  inspectAttempts(database);
}

// SQLite integrity checks do not detect a dropped table, index, or singleton.
function inspectSchema(database) {
  const tables = new Set(database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((table) => table.name));
  const readColumns = database.prepare("SELECT name,pk FROM pragma_table_info(?) ORDER BY cid");

  for (const [table, expectedColumns] of Object.entries(previousColumns)) {
    const columns = readColumns.all(table);
    const keyLength = table === "records" ? 2 : 1;

    if (!tables.has(table) || columns.length !== expectedColumns.length
      || columns.some((column, index) => column.name !== expectedColumns[index] || column.pk !== (index < keyLength ? index + 1 : 0))) {
      throw new AdoptionError("Unsupported sqlite-4 table.");
    }
  }

  const indexes = new Map(database.prepare("SELECT name,tbl_name FROM sqlite_schema WHERE type='index'").all().map((index) => [index.name, index.tbl_name]));

  if (previousIndexes.some((name) => indexes.get(name) !== "records") || indexes.get("dispatches_time") !== "dispatches"
    || database.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger'").get()) throw new AdoptionError("Unsupported sqlite-4 schema.");
}

function readSingleton(database, table) {
  const row = database.prepare(`SELECT body FROM ${table} WHERE id=1`).get();

  if (!row) throw new AdoptionError("Missing sqlite-4 singleton.");

  return JSON.parse(row.body);
}

function isDecimal(value) {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
}

function inspectAttempts(database) {
  const attempts = database.prepare("SELECT active,body FROM records WHERE collection='attempts'");

  for (const row of attempts.iterate()) {
    const attempt = JSON.parse(row.body);
    const lateEvidence = attempt._lateEvidence ?? [];
    const pending = attempt.settledAt === null && attempt.outcome === null;
    const settled = Boolean(attempt.settledAt) && previousOutcomes.has(attempt.outcome);

    if (!(row.active === 1 && pending || row.active === 0 && settled)
      || !Array.isArray(lateEvidence) || lateEvidence.length > 2 || lateEvidence.some((evidence) => !previousOutcomes.has(evidence?.outcome))) {
      throw new AdoptionError("Unsupported sqlite-4 attempt evidence.");
    }
  }
}

function convertCopy(databaseFilePath, manifest) {
  const database = new sqlite.DatabaseSync(databaseFilePath);

  try {
    inspectSource(database, manifest);
    database.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    createLiveIndexes(database);
    createRebindIndexes(database);

    // Change only the outcome fields of historical evidence. Receipt bodies, opaque payloads,
    // diagnostics, and the original mutation fingerprints must never be rewritten.
    const convertedAttempts = database.prepare(`
      UPDATE records SET body=json_set(body,'$.outcome','temporaryFailure')
      WHERE collection='attempts' AND json_extract(body,'$.outcome')='retryableFailure'
    `).run().changes;

    // The previous writer retained at most two late results per attempt.
    for (const index of [0, 1]) {
      const outcomePath = "$._lateEvidence[" + index + "].outcome";

      database.prepare(`UPDATE records SET body=json_set(body,?,'temporaryFailure')
        WHERE collection='attempts' AND json_extract(body,?)='retryableFailure'`).run(outcomePath, outcomePath);
    }

    database.prepare("UPDATE metadata SET value=? WHERE key='format'").run(storageFormat);
    database.prepare("UPDATE instance SET body=json_set(body,'$.storageFormat',?) WHERE id=1").run(storageFormat);
    database.exec("COMMIT");

    if (database.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw new AdoptionError("The converted copy failed its integrity check.");

    return convertedAttempts;
  } finally {
    database.close();
  }
}

function getAdoptionFailureReason(error) {
  if (error instanceof AdoptionError) return error.message;
  if (error instanceof SyntaxError) return "The source manifest or a stored record contains invalid JSON.";
  if (error.code === "EEXIST") return "The destination already exists. Choose an unused directory.";
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return "Check the source manifest path and the destination's parent directory.";
  if (error.code === "EACCES" || error.code === "EPERM") return "Check read access to the source and write access to the destination.";
  if (error.code === "ENOSPC") return "The destination has insufficient free space.";
  if (error.code === "ERR_SQLITE_ERROR") return "SQLite could not open, check, or copy the database.";

  return "Check the stopped sqlite-4 source, its identity, and the unused destination.";
}

if (process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) throw new AdoptionError("Provide the source manifest and an unused destination directory.");

    console.log(JSON.stringify(await adoptSqlite(process.argv[2], process.argv[3])));
  } catch (error) {
    console.error("Adoption failed. " + getAdoptionFailureReason(error));
    console.error("Keep the source stopped. Inspect any partial copy before retrying in a new directory.");
    process.exitCode = 1;
  }
}
