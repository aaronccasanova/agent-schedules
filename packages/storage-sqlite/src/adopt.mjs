import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as url from "node:url";

import { createLiveIndexes, createRebindIndexes, storageFormat } from "./index.mjs";

const previousFormat = "agent-schedules/sqlite-4";
const installationDirPath = path.resolve(import.meta.dirname, "../../..");

/** Explicit offline copy. Never open the source for writing or publish an incomplete target. */
export async function adoptSqlite(sourceManifestFilePath, destinationDirPath) {
  if (!path.isAbsolute(sourceManifestFilePath) || !path.isAbsolute(destinationDirPath)) {
    throw new Error("Select an absolute source manifest and a new absolute destination directory.");
  }

  const parentDirPath = fs.realpathSync(path.dirname(destinationDirPath));
  const targetDirPath = path.join(parentDirPath, path.basename(destinationDirPath));

  if (targetDirPath === installationDirPath || targetDirPath.startsWith(installationDirPath + path.sep)) {
    throw new Error("Keep instance data outside the installation.");
  }

  const manifest = JSON.parse(fs.readFileSync(sourceManifestFilePath, "utf8"));
  const sourceFilePath = manifest.storage?.options?.databaseFilePath;

  if (manifest.format !== "agent-schedules/instance" || manifest.storageFormat !== previousFormat || manifest.initializing
    || manifest.storage?.driver !== "sqlite" || !path.isAbsolute(sourceFilePath ?? "") || !manifest.instanceId || !manifest.historyId) {
    throw new Error("Expected a completed sqlite-4 instance manifest.");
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

    if (version.get().data_version !== originalVersion) throw new Error("The source changed. Stop all writers before copying.");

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
  const format = database.prepare("SELECT value FROM metadata WHERE key='format'").get()?.value;
  const instance = JSON.parse(database.prepare("SELECT body FROM instance WHERE id=1").get().body);

  if (format !== previousFormat || instance.storageFormat !== previousFormat || instance.storageDriver !== "sqlite"
    || instance.instanceId !== manifest.instanceId || instance.historyId !== manifest.historyId) {
    throw new Error("The sqlite-4 identity, history, or format does not match.");
  }

  const lease = JSON.parse(database.prepare("SELECT body FROM lease WHERE id=1").get().body);

  if (lease.ownerId && !(Date.parse(lease.leaseExpiresAt) <= Date.now())) throw new Error("Stop the source engine and wait for release or lease expiry.");
  if (database.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw new Error("The source database failed its integrity check.");
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger'").get()
    || !database.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='records_schedule_position'").get()
    || database.prepare("SELECT 1 FROM records WHERE collection='actions' AND json_extract(body,'$.config.kind') IS NOT 'command' LIMIT 1").get()) {
    throw new Error("Unsupported sqlite-4 schema or action.");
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

    if (database.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw new Error("The converted copy failed its integrity check.");

    return convertedAttempts;
  } finally {
    database.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) throw new Error("Expected two arguments.");

    console.log(JSON.stringify(await adoptSqlite(process.argv[2], process.argv[3])));
  } catch {
    console.error("Adoption failed. Check the stopped sqlite-4 source, its identity, and the unused destination. Inspect any partial copy before retrying in a new directory.");
    process.exitCode = 1;
  }
}
