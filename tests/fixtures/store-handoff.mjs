import * as crypto from "node:crypto";
import * as sqlite from "node:sqlite";

import { validateResource } from "../../packages/core/src/validation.mjs";

// This test receiver has its own database and no access to scheduler storage.
// Its deduplication receipts live longer than the replay log.
export function initializeReceiver(databaseFilePath) {
  const database = new sqlite.DatabaseSync(databaseFilePath);

  try {
    database.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE calls (attempt_id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL);
      CREATE TABLE receipts (instance_id TEXT, delivery_id TEXT, receipt TEXT NOT NULL, PRIMARY KEY (instance_id, delivery_id));
      CREATE TABLE publications (position INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL);
      CREATE TABLE inputs (instance_id TEXT, delivery_id TEXT, message TEXT NOT NULL, PRIMARY KEY (instance_id, delivery_id));
      CREATE TABLE progress (id INTEGER PRIMARY KEY, retired_through INTEGER NOT NULL, consumed_through INTEGER NOT NULL);
      INSERT INTO progress VALUES (1, 0, 0);
    `);
  } finally {
    database.close();
  }
}

export function receiveDelivery(databaseFilePath, envelope, { crashAt, connected = true, onPublished } = {}) {
  validateResource("DeliveryEnvelope", envelope);

  const identity = { format: "agent-schedules/action-result", deliveryId: envelope.deliveryId };

  if (envelope.destination.sessionId !== "session-1") return { ...identity, outcome: "permanentRejection", effect: "none" };
  if (envelope.acceptanceBoundary === "durableInput" && !connected) return { ...identity, outcome: "busy", effect: "none" };

  const database = new sqlite.DatabaseSync(databaseFilePath);

  try {
    database.exec("PRAGMA synchronous=FULL");
    database.prepare("INSERT INTO calls VALUES (?, ?)").run(envelope.attemptId, envelope.deliveryId);
    database.exec("BEGIN IMMEDIATE");

    const existing = database.prepare("SELECT receipt FROM receipts WHERE instance_id=? AND delivery_id=?").get(envelope.instanceId, envelope.deliveryId);
    const receipt = existing ? JSON.parse(existing.receipt) : {
      deliveryId: envelope.deliveryId, acceptanceBoundary: envelope.acceptanceBoundary,
      receiverId: "test-receiver", receiptId: crypto.randomUUID(), acceptedAt: new Date().toISOString(),
    };
    let publication;

    if (!existing) {
      const message = {
        instanceId: envelope.instanceId, deliveryId: envelope.deliveryId, scheduleId: envelope.scheduleId,
        sessionId: envelope.destination.sessionId, scheduledAt: envelope.scheduledAt, payload: envelope.payload,
      };

      database.prepare("INSERT INTO receipts VALUES (?, ?, ?)").run(envelope.instanceId, envelope.deliveryId, JSON.stringify(receipt));

      if (envelope.acceptanceBoundary === "durablePublication") {
        const insertion = database.prepare("INSERT INTO publications(event) VALUES (?)").run(JSON.stringify(message));

        publication = { position: insertion.lastInsertRowid, message };
      } else {
        saveInput(database, message);
      }
    }

    if (crashAt === "receiver:beforeCommit") process.kill(process.pid, "SIGKILL");
    database.exec("COMMIT");
    if (crashAt === "receiver:afterCommit") process.kill(process.pid, "SIGKILL");
    if (publication) onPublished?.(publication);

    return { ...identity, outcome: "accepted", effect: "accepted", receipt };
  } finally {
    database.close();
  }
}

export function readReceiver(databaseFilePath, afterPosition = 0) {
  const database = new sqlite.DatabaseSync(databaseFilePath, { readOnly: true });

  try {
    database.exec("BEGIN");
    const progress = database.prepare("SELECT * FROM progress").get();
    const publications = database.prepare("SELECT * FROM publications WHERE position>? ORDER BY position").all(afterPosition);

    return {
      calls: database.prepare("SELECT attempt_id FROM calls ORDER BY rowid").all().map((call) => call.attempt_id),
      receipts: database.prepare("SELECT receipt FROM receipts ORDER BY rowid").all().map((row) => JSON.parse(row.receipt)),
      inputs: database.prepare("SELECT message FROM inputs ORDER BY rowid").all().map((row) => JSON.parse(row.message)),
      publications: publications.map((row) => ({ position: row.position, message: JSON.parse(row.event) })),
      consumedThrough: progress.consumed_through,
      gap: afterPosition < progress.retired_through ? {
        from: afterPosition + 1, through: progress.retired_through, recoverableFromPublisher: false,
      } : null,
    };
  } finally {
    database.close();
  }
}

export function retirePublications(databaseFilePath, throughPosition) {
  const database = new sqlite.DatabaseSync(databaseFilePath);

  try {
    database.exec("BEGIN IMMEDIATE");
    database.prepare("DELETE FROM publications WHERE position<=?").run(throughPosition);
    database.prepare("UPDATE progress SET retired_through=max(retired_through, ?)").run(throughPosition);
    database.exec("COMMIT");
  } finally {
    database.close();
  }
}

export function consumePublication(databaseFilePath, publication) {
  const database = new sqlite.DatabaseSync(databaseFilePath);

  try {
    database.exec("BEGIN IMMEDIATE");
    saveInput(database, publication.message);
    database.prepare("UPDATE progress SET consumed_through=max(consumed_through, ?)").run(publication.position);
    database.exec("COMMIT");
  } finally {
    database.close();
  }
}

function saveInput(database, message) {
  database.prepare("INSERT INTO inputs VALUES (?, ?, ?) ON CONFLICT(instance_id, delivery_id) DO NOTHING")
    .run(message.instanceId, message.deliveryId, JSON.stringify({ ...message, activationRequested: true }));
}
