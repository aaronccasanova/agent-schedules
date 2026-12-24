import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "node:sqlite";

export const storageFormat = "agent-schedules/sqlite-5";

const sqliteBusy = 5;
const busyTimeoutMs = 100;
const collections = new Set([
  "schedules", "actions", "actionHeads", "deliveries", "attempts",
  "receipts", "retired", "dispositions",
]);
const liveDeliveryFilter = "collection='deliveries' AND state IN ('waiting','inFlight','retrying','blocked','held')";

/** Inspect through SQLite read-only mode before writable open. DB/WAL data stays unchanged; SQLite may create coordination sidecars. */
export async function openSqliteStore(options) {
  if (!fs.existsSync(options.databaseFilePath)) throw createError("INSTANCE_NOT_FOUND", "Instance database does not exist.");

  let inspection;

  try {
    inspection = new sqlite.DatabaseSync(options.databaseFilePath, { readOnly: true, timeout: busyTimeoutMs });

    const format = inspection.prepare("SELECT value FROM metadata WHERE key = 'format'").get();

    if (format?.value !== storageFormat) throw createError("FORMAT_UNSUPPORTED", "Unsupported stored format.");

    const instance = JSON.parse(inspection.prepare("SELECT body FROM instance WHERE id = 1").get().body);

    if (options.instanceId && instance.instanceId !== options.instanceId) throw createError("INSTANCE_MISMATCH", "Manifest and database identities differ.");
    if (options.historyId && instance.historyId !== options.historyId) throw createError("INSTANCE_MISMATCH", "Manifest and database histories differ.");
  } catch (error) {
    // The low byte identifies SQLITE_BUSY even for extended results such as SQLITE_BUSY_RECOVERY.
    if (error.code === "ERR_SQLITE_ERROR" && (error.errcode & 0xff) === sqliteBusy) {
      throw createError("STORAGE_UNAVAILABLE", "SQLite is busy during instance inspection.", true);
    }

    if (!inspection || error.code?.startsWith("INSTANCE_") || error.code === "FORMAT_UNSUPPORTED") throw error;

    throw createError("FORMAT_UNSUPPORTED", "Database is not a supported Agent Schedules instance.");
  } finally {
    inspection?.close();
  }

  const database = new sqlite.DatabaseSync(options.databaseFilePath);

  try {
    configureDatabase(database);

    return createStore(database, options);
  } catch (error) {
    database.close();
    throw error;
  }
}

/** Initialize an exclusively created file. The caller owns manifest publication and crash recovery. */
export async function createSqliteStore(options) {
  fs.mkdirSync(path.dirname(options.databaseFilePath), { recursive: true, mode: 0o700 });

  if (options.resumeEmpty && fs.existsSync(options.databaseFilePath)) {
    const inspection = new sqlite.DatabaseSync(options.databaseFilePath, { readOnly: true });

    try {
      const tables = inspection.prepare("SELECT count(*) AS count FROM sqlite_schema").get().count;

      if (tables !== 0) throw createError("FORMAT_UNSUPPORTED", "Interrupted initialization contains unrecognized schema. It was preserved.");
    } finally { inspection.close(); }
  } else {
    const databaseFileHandle = fs.openSync(options.databaseFilePath, "wx", 0o600);

    fs.closeSync(databaseFileHandle);
  }

  const database = new sqlite.DatabaseSync(options.databaseFilePath);
  let committing = false;
  let committed = false;

  try {
    configureDatabase(database);
    options.fault?.("initialization:beforeWrite");

    database.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE instance (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, token TEXT NOT NULL);
      CREATE TABLE counters (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, token TEXT NOT NULL);
      CREATE TABLE lease (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
      CREATE TABLE records (
        collection TEXT NOT NULL, id TEXT NOT NULL, position TEXT NOT NULL,
        schedule_id TEXT, delivery_id TEXT, state TEXT, due_at TEXT, active INTEGER NOT NULL DEFAULT 0,
        body TEXT NOT NULL, token TEXT NOT NULL,
        PRIMARY KEY(collection,id)
      );
      CREATE INDEX records_position ON records(collection,length(position),position);
      CREATE INDEX records_schedule_position ON records(collection,schedule_id,length(position),position)
        WHERE schedule_id IS NOT NULL;
      CREATE INDEX schedules_due ON records(collection,state,due_at);
      CREATE INDEX calendar_refresh ON records(length(position),position)
        WHERE collection='schedules' AND state!='canceled' AND json_extract(body,'$.definition.time.kind')='calendar';
      CREATE INDEX deliveries_schedule ON records(collection,schedule_id,state,length(position),position);
      CREATE INDEX attempts_delivery ON records(collection,delivery_id,active);
      CREATE INDEX attempts_active ON records(collection,active,due_at);
      CREATE INDEX coverage_bounds ON records(collection,schedule_id,
        json_extract(body,'$._coverage.maximumAt'),json_extract(body,'$._coverage.minimumAt'));
      CREATE INDEX deliveries_retention ON records(due_at,id)
        WHERE collection='deliveries' AND state IN ('accepted','expired','failed','canceled');
      CREATE INDEX receipts_retention ON records(due_at,id)
        WHERE collection='receipts' AND state='retained';
      CREATE INDEX schedules_retention ON records(due_at,id)
        WHERE collection='schedules' AND state='canceled';
      CREATE TABLE dispatches (attempt_id TEXT PRIMARY KEY, admitted_at TEXT NOT NULL);
      CREATE INDEX dispatches_time ON dispatches(admitted_at);
    `);

    createLiveIndexes(database);
    createRebindIndexes(database);
    database.prepare("INSERT INTO metadata VALUES ('format', ?)").run(storageFormat);
    database.prepare("INSERT INTO instance VALUES (1, ?, ?)").run(JSON.stringify(options.instance), crypto.randomUUID());
    database.prepare("INSERT INTO counters VALUES (1, ?, ?)").run(JSON.stringify({ receipts: options.initialReceipt ? "1" : "0" }), crypto.randomUUID());
    database.prepare("INSERT INTO lease VALUES (1, ?)").run(JSON.stringify({ ownerId: null, ownerEpoch: "0", leaseExpiresAt: null, lastHeartbeatAt: null, lastReconciliationAt: null, lastReconciliationOwnerEpoch: null, lastSchedulePosition: "0" }));

    if (options.initialReceipt) writeRecord(database, "receipts", options.initialReceipt.requestId, options.initialReceipt);

    options.fault?.("initialization:beforeCommit");
    committing = true;
    database.exec("COMMIT");
    committed = true;
    options.fault?.("initialization:afterCommit");

    return createStore(database, options);
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    database.close();

    if (committing || committed) {
      error.code = "STORAGE_UNAVAILABLE";
      error.outcome = "unknown";
      error.retryable = true;
      error.details = { statusQuery: { operation: "getMutationStatus", input: { requestId: options.initialReceipt?.requestId } } };
    }

    throw error;
  }
}

export function createLiveIndexes(database) {
  database.exec(`
    CREATE INDEX attempts_active_position ON records(collection,length(position),position)
      WHERE collection='attempts' AND active=1;
    CREATE INDEX deliveries_live_position ON records(collection,length(position),position)
      WHERE ${liveDeliveryFilter};
    CREATE INDEX deliveries_live_state ON records(collection,state,length(position),position)
      WHERE ${liveDeliveryFilter};
    CREATE INDEX deliveries_schedule_queue ON records(schedule_id,length(json_extract(body,'$.queuePosition')),json_extract(body,'$.queuePosition'))
      WHERE ${liveDeliveryFilter};
    CREATE INDEX deliveries_queue ON records(collection,length(json_extract(body,'$.queuePosition')),json_extract(body,'$.queuePosition'))
      WHERE collection='deliveries' AND state IN ('waiting','retrying');
  `);
}

// Keep both inspection and the transaction guard independent of unrelated
// history. Nonexpiring failures sort after all supported UTC instants.
export function createRebindIndexes(database) {
  database.exec(`
    CREATE INDEX failed_delivery_retry ON records(
      schedule_id, json_extract(body,'$.definitionGeneration'),
      coalesce(json_extract(body,'$.expiresAt'),'~'), id, json_extract(body,'$.deliveryRevision')
    ) WHERE collection='deliveries' AND state='failed' AND coalesce(json_extract(body,'$._retiring'),0)=0;
  `);
}

function createStore(database, options) {
  let closed = false;
  let localWorkRevision = 0;
  const changeListeners = new Set();

  const store = {
    driver: "sqlite",
    storageFormat,
    databaseFilePath: options.databaseFilePath,
    async close() {
      if (closed) return;

      closed = true;
      database.close();
    },
    watchChanges(wake) {
      const notify = () => {
        try { wake(); } catch {}
      };

      changeListeners.add(notify);

      // A WAL write can be observed before COMMIT becomes visible. Watch a
      // distinct post-commit hint instead. No scheduler state lives in it.
      const changeFilePath = `${options.databaseFilePath}.change`;
      let watcher;

      try {
        if (!fs.existsSync(changeFilePath)) fs.closeSync(fs.openSync(changeFilePath, "wx", 0o600));
        const status = fs.lstatSync(changeFilePath);

        if (status.isFile() && status.nlink === 1 && status.size === 0) {
          watcher = fs.watch(changeFilePath, notify);
          watcher.on("error", () => watcher.close());
        }
      } catch {
        // A missing or unusable hint only costs latency until reconciliation.
      }

      return () => {
        changeListeners.delete(notify);
        watcher?.close();
      };
    },
    async getInstance() { return readSingleton(database, "instance"); },
    async getCounters() { return readSingleton(database, "counters"); },
    async getLease() { return readLease(database); },
    async getRecord(collection, id) {
      assertCollection(collection);

      return readRecord(database, collection, id);
    },
    async getReceipt(requestId) { return readRecord(database, "receipts", requestId); },
    async getUpperPosition(collection, { scheduleId, unresolvedStates } = {}) {
      assertCollection(collection);

      if (unresolvedStates) return readLiveDeliveries(database, { scheduleId, unresolvedStates })[0]?.position ?? "0";

      if (scheduleId !== undefined) {
        return database.prepare(`SELECT position FROM records WHERE collection=? AND schedule_id=?
          ORDER BY length(position) DESC,position DESC LIMIT 1`).get(collection, scheduleId)?.position ?? "0";
      }

      return readUpperPosition(database, collection);
    },
    async scanRecords(collection, { afterPosition = "0", upperPosition, limit = 100, scheduleId, unresolvedStates } = {}) {
      assertCollection(collection);

      if (unresolvedStates) {
        return readLiveDeliveries(database, { scheduleId, unresolvedStates, afterPosition, upperPosition, limit }).map(parseRecord);
      }

      const upper = upperPosition ?? "9".repeat(100);
      const scheduleClause = scheduleId === undefined ? "" : "AND schedule_id = ?";
      const parameters = scheduleId === undefined ? [collection] : [collection, scheduleId];

      return database.prepare(`SELECT body,token FROM records WHERE collection = ? ${scheduleClause}
        AND (length(position),position) > (length(?),?)
        AND (length(position),position) <= (length(?),?)
        ORDER BY length(position),position LIMIT ?`).all(...parameters, afterPosition, afterPosition, upper, upper, limit).map(parseRecord);
    },
    async getScheduleDeliveries(scheduleId, { unresolvedOnly = false, limit = 1000 } = {}) {
      const stateClause = unresolvedOnly ? `AND state IN ('waiting','inFlight','retrying','blocked','held')` : "";

      const queueIndex = unresolvedOnly ? "INDEXED BY deliveries_schedule_queue" : "";

      return database.prepare(`SELECT body,token FROM records ${queueIndex} WHERE collection='deliveries' AND schedule_id=? ${stateClause}
        ORDER BY length(json_extract(body,'$.queuePosition')),json_extract(body,'$.queuePosition') LIMIT ?`).all(scheduleId, limit).map(parseRecord);
    },
    async getCoverageDeliveries(scheduleId, nominalAt) {
      return database.prepare(`SELECT body,token FROM records INDEXED BY coverage_bounds WHERE collection IN ('deliveries','retired') AND schedule_id=?
        AND json_extract(body,'$._coverage.maximumAt')>=? AND json_extract(body,'$._coverage.minimumAt')<=?
        LIMIT 200`).all(scheduleId, nominalAt, nominalAt).map(parseRecord);
    },
    async getRebindState(scope) {
      return readRebindState(database, scope);
    },
    async getExpiredFailures(scope) {
      return readFailureRevisions(database, scope, true);
    },
    async getRetentionCandidates(collection, { before, now, limit }) {
      const predicates = {
        deliveries: "state IN ('accepted','expired','failed','canceled') AND due_at<? AND NOT EXISTS (SELECT 1 FROM records AS attempts WHERE attempts.collection='attempts' AND attempts.delivery_id=records.id AND attempts.active=1)",
        receipts: "state='retained' AND due_at<=? AND json_extract(body,'$.recordedAt')<?",
        schedules: "state='canceled' AND due_at<? AND COALESCE(json_extract(body,'$.retired'),0)=0 AND NOT EXISTS (SELECT 1 FROM records AS deliveries WHERE deliveries.collection='deliveries' AND deliveries.schedule_id=records.id)",
      };

      if (!predicates[collection]) throw createError("INTERNAL_ERROR", "Unsupported retention collection.");

      const parameters = collection === "receipts" ? [now, before, limit] : [before, limit];

      // Literal collection names let SQLite select the matching partial time index.
      return database.prepare(`SELECT body,token FROM records INDEXED BY ${collection}_retention
        WHERE collection='${collection}' AND ${predicates[collection]}
        ORDER BY due_at,id LIMIT ?`).all(...parameters).map(parseRecord);
    },
    async getLastAttempt(scheduleId) {
      return parseRecord(database.prepare(`SELECT body,token FROM records WHERE collection='attempts' AND schedule_id=?
        ORDER BY length(position) DESC,position DESC LIMIT 1`).get(scheduleId));
    },
    async getDispositions(scheduleId, nominalAt) {
      return database.prepare(`SELECT body,token FROM records INDEXED BY coverage_bounds WHERE collection='dispositions' AND schedule_id=?
        AND json_extract(body,'$._coverage.maximumAt')>=? AND json_extract(body,'$._coverage.minimumAt')<=?
        LIMIT 200`).all(scheduleId, nominalAt, nominalAt).map(parseRecord);
    },
    async advanceDispatchCursor(owner, now, queuePosition) {
      return transact(database, options, "dispatchCursor", () => {
        const lease = assertOwner(database, owner, now, "dispatchCursor");

        writeLease(database, { ...lease, lastDeliveryPosition: queuePosition });
      });
    },
    async getDeliveryAttempts(deliveryId, { limit = 1000 } = {}) {
      return database.prepare("SELECT body,token FROM records WHERE collection='attempts' AND delivery_id=? ORDER BY length(position),position LIMIT ?").all(deliveryId, limit).map(parseRecord);
    },
    async getActiveAttempts() {
      return database.prepare("SELECT body,token FROM records INDEXED BY attempts_active_position WHERE collection='attempts' AND active=1 ORDER BY length(position),position LIMIT 256").all().map(parseRecord);
    },
    async getCalendarSchedules({ afterPosition = "0", upperPosition, limit = 100 }) {
      return database.prepare(`SELECT body,token FROM records INDEXED BY calendar_refresh
        WHERE collection='schedules' AND state!='canceled' AND json_extract(body,'$.definition.time.kind')='calendar'
        AND (length(position)>length(?) OR (length(position)=length(?) AND position>?))
        AND (length(position)<length(?) OR (length(position)=length(?) AND position<=?))
        ORDER BY length(position),position LIMIT ?`).all(afterPosition, afterPosition, afterPosition, upperPosition, upperPosition, upperPosition, limit).map(parseRecord);
    },
    async getNextEvaluationAt(now) {
      return database.prepare(`SELECT min(due_at) AS dueAt FROM records
        WHERE collection='schedules' AND state='enabled' AND due_at>?`).get(now).dueAt;
    },
    async getDueSchedules({ now, afterPosition = "0", limit = 100 }) {
      const select = (position) => database.prepare(`SELECT body,token FROM records WHERE collection='schedules' AND state='enabled' AND due_at <= ?
        AND COALESCE(json_extract(body,'$.evaluation.blockReason'),'')!='configurationBlocked'
        AND (length(position)>length(?) OR (length(position)=length(?) AND position>?)) ORDER BY length(position),position LIMIT ?`).all(now, position, position, position, limit).map(parseRecord);

      const schedules = select(afterPosition);

      return schedules.length ? schedules : select("0");
    },
    async getEligibleDeliveries({ now, afterQueuePosition = "0", limit = 100 }) {
      // Queue order makes a negative search visit every deferred retry. Probe
      // both due-time ranges first, including grants stored with a null time.
      const due = database.prepare(`SELECT 1 FROM records INDEXED BY schedules_due
        WHERE collection='deliveries' AND state IN ('waiting','retrying') AND due_at IS NULL
        UNION ALL SELECT 1 FROM records INDEXED BY schedules_due
        WHERE collection='deliveries' AND state IN ('waiting','retrying') AND due_at<=? LIMIT 1`).get(now);

      if (!due) return [];

      return database.prepare(`SELECT body,token FROM records INDEXED BY deliveries_queue WHERE collection='deliveries' AND state IN ('waiting','retrying')
        AND (due_at IS NULL OR due_at<=?)
        AND (length(json_extract(body,'$.queuePosition'))>length(?) OR (length(json_extract(body,'$.queuePosition'))=length(?) AND json_extract(body,'$.queuePosition')>?))
        ORDER BY length(json_extract(body,'$.queuePosition')),json_extract(body,'$.queuePosition') LIMIT ?`).all(now, afterQueuePosition, afterQueuePosition, afterQueuePosition, limit).map(parseRecord);
    },
    async getRecoveryVersion() {
      // data_version observes other connections only. Local work writes also
      // invalidate a sweep, but lease renewal and cursor writes do not.
      return `${localWorkRevision}:${database.prepare("PRAGMA data_version").get().data_version}`;
    },
    async getRecoveryDeliveries({ afterPosition = "0", limit = 100 }) {
      return database.prepare(`SELECT body,token FROM records INDEXED BY deliveries_live_position WHERE ${liveDeliveryFilter}
        AND length(position)>=length(?) AND (length(position),position)>(length(?),?)
        ORDER BY length(position),position LIMIT ?`).all(afterPosition, afterPosition, afterPosition, limit).map(parseRecord);
    },
    async countRecords(collection, { scheduleId, deliveryId, states, active } = {}) {
      assertCollection(collection);

      const clauses = ["collection=?"];
      const parameters = [collection];

      if (scheduleId !== undefined) { clauses.push("schedule_id=?"); parameters.push(scheduleId); }
      if (deliveryId !== undefined) { clauses.push("delivery_id=?"); parameters.push(deliveryId); }
      if (states) { clauses.push(`state IN (${states.map(() => "?").join(",")})`); parameters.push(...states); }
      if (active !== undefined) { clauses.push("active=?"); parameters.push(active ? 1 : 0); }

      return database.prepare(`SELECT count(*) AS count FROM records WHERE ${clauses.join(" AND ")}`).get(...parameters).count;
    },
    async getEngineMetrics(now) { return readEngineMetrics(database, now); },
    async acquireLease({ ownerId, now, leaseMs = 10000, includeMetrics = true, capabilities }) {
      return transact(database, options, "acquireLease", () => {
        const lease = readLease(database);

        if (lease.ownerId && lease.leaseExpiresAt > now) throw createError("ENGINE_BUSY", "Another engine owns the instance.", true);

        const ownerEpoch = (BigInt(lease.ownerEpoch) + 1n).toString();
        const nextLease = {
          ...lease, ownerId, ownerEpoch, reconciliationTrackingEpoch: ownerEpoch,
          lastHeartbeatAt: now, leaseExpiresAt: addTime(now, leaseMs),
        };

        Object.assign(nextLease, readBindingReport(database, nextLease, capabilities));
        writeLease(database, nextLease);

        return {
          ...nextLease,
          instanceId: readSingleton(database, "instance").instanceId,
          refreshUpperPosition: readUpperPosition(database, "schedules"),
          metrics: includeMetrics ? readEngineMetrics(database, now) : null,
        };
      });
    },
    async refreshBindings(owner, now, capabilities) {
      return transact(database, options, "refreshBindings", () => {
        const lease = assertOwner(database, owner, now, "refreshBindings");
        const report = readBindingReport(database, owner, capabilities);

        writeLease(database, { ...lease, ...report });

        return report;
      });
    },
    async renewLease(owner, now) {
      return transact(database, options, "renewLease", () => {
        const lease = assertOwner(database, owner, now, "renewLease");

        lease.lastHeartbeatAt = now;
        lease.leaseExpiresAt = addTime(now, 10000);
        writeLease(database, lease);

        return lease;
      });
    },
    async releaseLease(owner) {
      return transact(database, options, "releaseLease", () => {
        const lease = readLease(database);

        if (lease.ownerId !== owner.ownerId || lease.ownerEpoch !== owner.ownerEpoch) return false;

        writeLease(database, { ...lease, ownerId: null, leaseExpiresAt: null });

        return true;
      });
    },
    async checkInvocation({ owner, attemptId, now }) {
      return transact(database, options, "checkInvocation", () => {
        assertOwner(database, owner, now, "checkInvocation");

        const attempt = readRecord(database, "attempts", attemptId);
        const delivery = attempt && readRecord(database, "deliveries", attempt.deliveryId);
        const schedule = delivery && readRecord(database, "schedules", delivery.scheduleId);

        if (!attempt || attempt.settledAt || attempt.ownerEpoch !== owner.ownerEpoch || attempt.deadlineAt <= now) return false;
        if (!delivery || delivery.lastAttemptId !== attemptId || delivery.state !== "inFlight") return false;
        if (!schedule || schedule.state !== "enabled" || schedule.definitionGeneration !== delivery.definitionGeneration) return false;
        if (delivery.expiresAt && delivery.expiresAt <= now) return false;
        if (delivery.retryDeadlineAt && delivery.retryDeadlineAt <= now) return false;
        if (attempt._replaySafetyDeadlineAt && attempt._replaySafetyDeadlineAt <= now) return false;

        return true;
      });
    },
    async commitManagement(plan) {
      const commit = commitWork("management", plan);

      if (commit.committed) {
        for (const notify of changeListeners) notify();

        signalChange(options.databaseFilePath);
      }

      return commit;
    },
    async commitEvaluation(plan) { return commitWork("evaluation", plan); },
    async admitAttempt(plan) { return commitWork("admission", plan); },
    async settleAttempt(plan) { return commitWork("settlement", plan); },
    async reconcileDeliveries(plan) { return commitWork("reconciliation", plan); },
    async pruneHistory(plan) { return commitWork("retention", plan); },
  };

  return store;

  function commitWork(family, plan) {
    // Invalidate even if COMMIT succeeds and reporting its result fails.
    localWorkRevision += 1;

    return commitPlan(database, options, family, plan);
  }
}

function signalChange(databaseFilePath) {
  let descriptor;

  try {
    descriptor = fs.openSync(`${databaseFilePath}.change`, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const status = fs.fstatSync(descriptor);

    if (!status.isFile() || status.nlink !== 1 || status.size !== 0) return;

    const now = new Date();

    fs.futimesSync(descriptor, now, now);
  } catch {
    // The hint may be absent. Notification cannot change a committed result.
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch {}
    }
  }
}

function commitPlan(database, options, family, plan) {
  return transact(database, options, family, () => {
    if (plan.receipt) {
      const receipt = readRecord(database, "receipts", plan.receipt.requestId);

      if (receipt) return { committed: false, receipt };
    }

    if (plan.owner) assertOwner(database, plan.owner, plan.now, family);

    for (const expectation of plan.expectations ?? []) {
      const current = expectation.collection === "instance" || expectation.collection === "counters"
        ? readSingleton(database, expectation.collection)
        : readRecord(database, expectation.collection, expectation.id);

      if ((current?._token ?? null) !== expectation.token) return { committed: false, conflict: true };
    }

    // The schedule token above fences evaluation progress, even when control
    // revision stays unchanged. Delivery and attempt changes need their own check.
    for (const guard of plan.rebindGuards ?? []) {
      const current = readRebindState(database, guard.scope);

      if (JSON.stringify(current) !== JSON.stringify(guard.observed)) return { committed: false, conflict: true };
    }

    if (family === "admission") {
      const instance = readSingleton(database, "instance");
      const attempt = plan.changes.attempts[0];
      const delivery = readRecord(database, "deliveries", attempt.deliveryId);
      const schedule = readRecord(database, "schedules", delivery.scheduleId);
      const activeCount = countActiveAttempts(database);
      const scheduleActiveCount = database.prepare("SELECT count(*) AS count FROM records WHERE collection='attempts' AND active=1 AND schedule_id=?").get(schedule.scheduleId).count;
      const deliveryActiveCount = database.prepare("SELECT count(*) AS count FROM records WHERE collection='attempts' AND active=1 AND delivery_id=?").get(delivery.deliveryId).count;
      const limitingDispatch = database.prepare(`SELECT admitted_at FROM dispatches WHERE admitted_at>?
        ORDER BY admitted_at DESC LIMIT 1 OFFSET ?`).get(addTime(plan.now, -1000), instance.settings.dispatchesPerSecond - 1);

      if (deliveryActiveCount) return { committed: false, conflict: true };
      if (limitingDispatch) return { committed: false, capacity: true, nextDispatchAt: addTime(limitingDispatch.admitted_at, 1000) };
      if (activeCount >= instance.settings.maxActiveAttempts || scheduleActiveCount >= delivery.policies.maxConcurrentDeliveries) return { committed: false, capacity: true };
      if (schedule.state !== "enabled" || schedule.definitionGeneration !== delivery.definitionGeneration || !["waiting", "retrying"].includes(delivery.state)) return { committed: false, conflict: true };
      if (delivery.nextAttemptAt && delivery.nextAttemptAt > plan.now) {
        if (!hasReadinessGrant(delivery)) return { committed: false, conflict: true };

        const refusal = readRecord(database, "attempts", delivery.readyAttemptId);

        if (!refusal?.settledAt || refusal.deliveryId !== delivery.deliveryId || refusal.outcome !== "busy"
          || refusal.effect !== "none" || refusal.staleResult) return { committed: false, conflict: true };
      }
      if (delivery.expiresAt && delivery.expiresAt <= plan.now) return { committed: false, conflict: true };
      if (delivery.retryDeadlineAt && delivery.retryDeadlineAt <= plan.now) return { committed: false, conflict: true };

      database.prepare("DELETE FROM dispatches WHERE admitted_at <= ?").run(addTime(plan.now, -1000));
      database.prepare("INSERT INTO dispatches VALUES (?,?)").run(attempt.attemptId, plan.now);
    }

    if (plan.capacity) {
      const instance = readSingleton(database, "instance");
      const unresolvedCount = countUnresolved(database);
      const scheduleUnresolvedCount = countUnresolved(database, plan.capacity.scheduleId);

      if (unresolvedCount + plan.capacity.additional > instance.settings.maxUnresolvedDeliveries || scheduleUnresolvedCount + plan.capacity.additional > instance.settings.maxUnresolvedDeliveriesPerSchedule) return { committed: false, capacity: true };
    }

    if (plan.instance) writeSingleton(database, "instance", plan.instance);
    if (plan.counters) writeSingleton(database, "counters", plan.counters);

    for (const [collection, records] of Object.entries(plan.changes ?? {})) {
      assertCollection(collection);

      for (const record of records) writeRecord(database, collection, getRecordId(collection, record), record);
    }

    for (const removal of plan.removals ?? []) {
      assertCollection(removal.collection);
      database.prepare("DELETE FROM records WHERE collection=? AND id=?").run(removal.collection, removal.id);
    }

    if (plan.receipt) writeRecord(database, "receipts", plan.receipt.requestId, plan.receipt);

    // Only changes to a pinned schedule or to outstanding work can change a host's requirements.
    if (plan.exhaustionChanged || (family === "management" && plan.changes?.schedules?.length)
      || plan.changes?.deliveries?.some((delivery) => {
        if (!delivery.terminalAt && !delivery._manualReady) return false;

        const exhausted = database.prepare("SELECT 1 FROM records WHERE collection='schedules' AND id=? AND state='enabled' AND due_at IS NULL").get(delivery.scheduleId);

        return exhausted && (delivery._manualReady || !countUnresolved(database, delivery.scheduleId));
      })) {
      const lease = readLease(database);

      if (lease.ownerId && !lease.bindingsDirty) writeLease(database, { ...lease, bindingsDirty: true });
    }

    if (plan.reconciliation) {
      const lease = readLease(database);

      writeLease(database, {
        ...lease, lastReconciliationAt: plan.now, lastReconciliationOwnerEpoch: lease.ownerEpoch,
        lastSchedulePosition: plan.reconciliation.lastSchedulePosition ?? lease.lastSchedulePosition,
        lastCalendarRefreshPosition: plan.reconciliation.lastCalendarRefreshPosition ?? lease.lastCalendarRefreshPosition ?? "0",
      });
    }

    return { committed: true, receipt: plan.receipt ?? null };
  });
}

function transact(database, options, name, callback) {
  let began = false;
  let committing = false;
  let committed = false;

  try {
    database.exec("BEGIN IMMEDIATE");
    began = true;
    options.fault?.(`${name}:beforeWrite`);

    const value = callback();

    options.fault?.(`${name}:beforeCommit`);
    committing = true;
    database.exec("COMMIT");
    committed = true;
    options.fault?.(`${name}:afterCommit`);

    return value;
  } catch (error) {
    let rolledBack = false;

    if (began && !committed) {
      try { database.exec("ROLLBACK"); rolledBack = true; } catch {}
    }

    const outcome = !began || (!committing && rolledBack) ? "noEffect" : "unknown";

    if (error.code?.startsWith("SQLITE") || error.code === "ERR_SQLITE_ERROR") {
      throw createError("STORAGE_UNAVAILABLE", "SQLite operation failed. Inspect mutation status before retrying.", true, outcome);
    }

    if (outcome === "unknown") error.outcome = "unknown";

    throw error;
  }
}

function configureDatabase(database) {
  database.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;`);
}

function readSingleton(database, collection) {
  return parseRecord(database.prepare(`SELECT body,token FROM ${collection} WHERE id=1`).get());
}

function writeSingleton(database, collection, value) {
  database.prepare(`UPDATE ${collection} SET body=?,token=? WHERE id=1`).run(serializeRecord(value), crypto.randomUUID());
}

function readRecord(database, collection, id) {
  return parseRecord(database.prepare("SELECT body,token FROM records WHERE collection=? AND id=?").get(collection, id));
}

function parseRecord(row) {
  return row ? { ...JSON.parse(row.body), _token: row.token } : null;
}

function serializeRecord(record) {
  const stored = { ...record };

  delete stored._token;

  return JSON.stringify(stored);
}

function hasReadinessGrant(delivery) {
  return delivery.state === "retrying" && delivery.readyAttemptId && delivery.readyAttemptId === delivery.lastAttemptId;
}

function writeRecord(database, collection, id, record) {
  const dueAt = collection === "schedules" ? record._canceledAt ?? record.evaluation?.nextNominalAt
    : collection === "attempts" ? record.deadlineAt
    : collection === "receipts" ? record.retainUntil
    : collection === "deliveries" && hasReadinessGrant(record) ? null
    : record.terminalAt ?? record.nextAttemptAt;

  database.prepare(`INSERT INTO records(collection,id,position,schedule_id,delivery_id,state,due_at,active,body,token) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(collection,id) DO UPDATE SET position=excluded.position,schedule_id=excluded.schedule_id,delivery_id=excluded.delivery_id,state=excluded.state,due_at=excluded.due_at,active=excluded.active,body=excluded.body,token=excluded.token`).run(
      collection, id, record.position ?? "0", record.scheduleId ?? record._scheduleId ?? null, record.deliveryId ?? null,
      (collection === "receipts" ? (record.tombstone ? "retired" : "retained") : record.state) ?? null, dueAt ?? null, collection === "attempts" && !record.settledAt ? 1 : 0, serializeRecord(record), crypto.randomUUID(),
    );
}

function getRecordId(collection, record) {
  if (collection === "deliveries") return record.deliveryId;
  if (collection === "actions") return `${record.actionId}@${record.actionRevision}`;
  if (collection === "actionHeads") return record.actionId;
  if (collection === "retired") return record.resourceId;
  if (collection === "dispositions") return record.dispositionId;

  return record[`${collection.slice(0, -1)}Id`] ?? record.requestId;
}

// Each state has its own ordered index range. UNION ALL lets SQLite merge the
// ranges in numeric creation order and stop at the shared limit without sorting.
function readLiveDeliveries(database, { scheduleId, unresolvedStates, afterPosition, upperPosition, limit }) {
  const scoped = scheduleId !== undefined;
  const index = scoped ? "deliveries_schedule" : "deliveries_live_state";
  const upperLookup = afterPosition === undefined;
  const columns = upperLookup ? "" : ",body,token";
  const direction = upperLookup ? "DESC" : "ASC";
  const parameters = [];
  const queries = [...new Set(unresolvedStates)].map((state) => {
    parameters.push(state);
    if (scoped) parameters.push(scheduleId);
    if (!upperLookup) parameters.push(afterPosition, afterPosition, afterPosition, upperPosition, upperPosition);

    return `SELECT length(position) AS digits,position${columns} FROM records INDEXED BY ${index}
      WHERE state=? AND ${liveDeliveryFilter} ${scoped ? "AND schedule_id=?" : ""}
      ${upperLookup ? "" : `AND length(position)>=length(?) AND (length(position),position)>(length(?),?)
        AND (length(position),position)<=(length(?),?)`}`;
  });

  return database.prepare(`${queries.join(" UNION ALL ")} ORDER BY digits ${direction},position ${direction} LIMIT ?`)
    .all(...parameters, upperLookup ? 1 : limit);
}

function readUpperPosition(database, collection) {
  return JSON.parse(database.prepare("SELECT body FROM counters WHERE id=1").get().body)[collection] ?? "0";
}

function readBindingReport(database, owner, capabilities) {
  const skippedBindings = [];
  const digest = crypto.createHash("sha256");
  let skippedBindingCount = 0;

  // Query immutable pinned revisions, never action heads. No payloads or credentials leave SQLite.
  const requirements = database.prepare(`
    SELECT DISTINCT json_extract(actions.body,'$.actionId') AS actionId,
      json_extract(actions.body,'$.actionRevision') AS actionRevision,
      json_extract(actions.body,'$.config.name') AS handler,
      json_extract(actions.body,'$.config.credentialRef') AS credentialRef
    FROM records AS schedules
    JOIN records AS actions ON actions.collection='actions'
      AND actions.id=json_extract(schedules.body,'$.action.actionId') || '@' || json_extract(schedules.body,'$.action.actionRevision')
    WHERE schedules.collection='schedules' AND schedules.state='enabled'
      AND (json_extract(schedules.body,'$.exhausted') IS NOT 1 OR EXISTS (
        SELECT 1 FROM records AS deliveries WHERE deliveries.collection='deliveries'
          AND deliveries.schedule_id=schedules.id AND deliveries.state IN ('waiting','inFlight','retrying','blocked','held')
      ))
      AND json_extract(actions.body,'$.config.kind') IN ('handler','http')
    ORDER BY actionId,actionRevision`);

  for (const requirement of requirements.iterate()) {
    const reason = requirement.handler && !capabilities?.handlers.has(requirement.handler) ? "missingHandler"
      : requirement.credentialRef && !capabilities?.credentialProviders.has(requirement.credentialRef) ? "missingCredentialProvider" : null;

    if (!reason) continue;

    const binding = {
      ownerId: owner.ownerId, ownerEpoch: owner.ownerEpoch,
      actionId: requirement.actionId, actionRevision: requirement.actionRevision, reason,
    };

    digest.update(JSON.stringify(binding));
    skippedBindingCount += 1;
    if (skippedBindings.length < 16) skippedBindings.push(binding);
  }

  return { skippedBindings, skippedBindingCount, bindingDigest: digest.digest("hex"), bindingsDirty: false };
}

function readEngineMetrics(database, now) {
  const backlog = database.prepare("SELECT count(*) AS count,min(due_at) AS oldest FROM records WHERE collection='schedules' AND state='enabled' AND due_at<=?").get(now);

  return {
    activeAttemptCount: countActiveAttempts(database),
    unresolvedDeliveryCount: countUnresolved(database),
    unevaluatedScheduleCount: backlog.count, oldestUnevaluatedAt: backlog.oldest,
    nextEvaluationAt: database.prepare("SELECT min(due_at) AS dueAt FROM records WHERE collection='schedules' AND state='enabled'").get().dueAt,
  };
}

function readLease(database) {
  const lease = JSON.parse(database.prepare("SELECT body FROM lease WHERE id=1").get().body);

  // Older writers can carry the previous epoch forward while replacing its timestamp.
  if (lease.reconciliationTrackingEpoch !== lease.ownerEpoch) lease.lastReconciliationOwnerEpoch = null;

  return lease;
}

function writeLease(database, lease) {
  database.prepare("UPDATE lease SET body=? WHERE id=1").run(JSON.stringify(lease));
}

function assertOwner(database, owner, now, operation) {
  const lease = readLease(database);

  if (lease.ownerId === owner.ownerId && lease.ownerEpoch === owner.ownerEpoch && lease.leaseExpiresAt > now) return lease;

  // Capture only what this transaction checked. Release or takeover can change the next read.
  const error = createError("ENGINE_BUSY", "Engine ownership is no longer valid.", true);

  error.ownershipObservation = {
    operation, checkedAt: now, observedOwnerId: lease.ownerId,
    observedOwnerEpoch: lease.ownerEpoch, leaseExpiresAt: lease.leaseExpiresAt,
  };

  throw error;
}

function readRebindState(database, scope) {
  const activeAttempt = database.prepare(`SELECT 1 FROM records INDEXED BY attempts_active
    WHERE collection='attempts' AND active=1 AND schedule_id=? LIMIT 1`).get(scope.scheduleId);

  return {
    hasActiveAttempt: Boolean(activeAttempt),
    hasUnresolvedDelivery: countUnresolved(database, scope.scheduleId) > 0,
    affectedFailures: readFailureRevisions(database, scope, false),
  };
}

function readFailureRevisions(database, scope, expired) {
  return database.prepare(`SELECT id AS deliveryId, json_extract(body,'$.deliveryRevision') AS deliveryRevision
    FROM records INDEXED BY failed_delivery_retry
    WHERE collection='deliveries' AND state='failed' AND coalesce(json_extract(body,'$._retiring'),0)=0
      AND schedule_id=? AND json_extract(body,'$.definitionGeneration')=?
      AND coalesce(json_extract(body,'$.expiresAt'),'~') ${expired ? "<=" : ">"} ?
    ORDER BY coalesce(json_extract(body,'$.expiresAt'),'~'),id LIMIT ?`)
    .all(scope.scheduleId, scope.definitionGeneration, scope.now, scope.limit).map((failure) => ({ ...failure }));
}

function countActiveAttempts(database) {
  return database.prepare("SELECT count(*) AS count FROM records WHERE collection='attempts' AND active=1").get().count;
}

function countUnresolved(database, scheduleId) {
  const scheduleClause = scheduleId ? "AND schedule_id=?" : "";
  const parameters = scheduleId ? [scheduleId] : [];

  return database.prepare(`SELECT count(*) AS count FROM records WHERE collection='deliveries' AND state IN ('waiting','inFlight','retrying','blocked','held') ${scheduleClause}`).get(...parameters).count;
}

function assertCollection(collection) {
  if (!collections.has(collection)) throw createError("INTERNAL_ERROR", "Unsupported storage collection.");
}

function addTime(instant, durationMs) {
  return new Date(Date.parse(instant) + durationMs).toISOString();
}

function createError(code, message, retryable = false, outcome = "noEffect") {
  return Object.assign(new Error(message), { code, retryable, outcome });
}
