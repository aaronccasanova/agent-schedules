import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as module from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as timers from "node:timers/promises";

import { execute } from "../packages/core/src/index.mjs";

const sdkDirPath = process.argv[2];
const protocol = "2026-07-28";
const eventName = "reminder.published";

if (!sdkDirPath || !path.isAbsolute(sdkDirPath)) throw new Error("Supply a trusted project directory containing the installed client and server SDKs.");

const load = module.createRequire(path.join(sdkDirPath, "package.json"));

for (const name of ["client", "server"]) {
  const entryFilePath = load.resolve("@modelcontextprotocol/" + name);
  const packageFilePath = path.resolve(path.dirname(entryFilePath), "../package.json");

  assert.equal(JSON.parse(fs.readFileSync(packageFilePath, "utf8")).version, "2.6.0");
}

if (process.argv[3] === "--serve") {
  serveEvents(process.argv[4]);
} else {
  const instanceDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-events-"));

  try {
    await verifyEvents(instanceDirPath);
  } finally {
    fs.rmSync(instanceDirPath, { recursive: true, force: true });
  }
}

async function verifyEvents(instanceDirPath) {
  const context = { instanceManifestFilePath: path.join(instanceDirPath, "instance.json") };
  const journalFilePath = path.join(instanceDirPath, "publications.sqlite");
  const journal = new sqlite.DatabaseSync(journalFilePath);
  const received = new Set();

  journal.exec(`
    CREATE TABLE publications (
      position INTEGER PRIMARY KEY, instanceId TEXT, deliveryId TEXT, acceptedAt TEXT, body TEXT,
      UNIQUE(instanceId,deliveryId)
    );
  `);

  try {
    await call("createInstance", {
      instanceId: "trial", requestId: "create", manifestFilePath: context.instanceManifestFilePath,
      storage: { driver: "sqlite", options: { databaseFilePath: path.join(instanceDirPath, "engine.sqlite") } },
    });
    await call("createAction", {
      requestId: "action", actionId: "publisher",
      config: { kind: "handler", name: "publish", acceptanceBoundary: "durablePublication", replaySafety: { mode: "deduplicated", horizonMs: null } },
    });

    const offline = await schedule("offline");
    const first = await subscribe(journalFilePath, null);

    try {
      // The subscription starts now. Bootstrapping from pending work alone would lose offline.
      assert.equal((await call("listDeliveries", { states: ["retrying", "inFlight", "waiting", "held", "blocked"] })).items.length, 0);
      for (const row of journal.prepare("SELECT deliveryId FROM publications WHERE body IS NOT NULL").all()) received.add(row.deliveryId);
      assert.ok(received.has(offline));

      const live = await schedule("live");
      const event = await first.next();

      assert.equal(event.eventId, live);
      assert.equal(event.data.deliveryId, live);
      received.add(event.eventId);
    } finally {
      await first.close();
    }

    // A new client and server resume from a deliberately overlapping application checkpoint.
    const disconnected = await schedule("disconnected");
    const resumed = await subscribe(journalFilePath, "1");

    try {
      assert.ok(received.has((await resumed.next()).eventId));
      const replay = await resumed.next();

      assert.equal(replay.eventId, disconnected);
      received.add(replay.eventId);
      assert.equal(received.size, 3);
      assert.equal(resumed.gaps.length, 0);
    } finally {
      await resumed.close();
    }

    // Tombstones retain deduplication identity after replay content expires.
    journal.exec("UPDATE publications SET body=NULL WHERE position<=2");
    const gap = await subscribe(journalFilePath, "1");

    try {
      assert.equal((await gap.next()).eventId, disconnected);
      assert.equal(gap.gaps.length, 1);
      assert.equal(journal.prepare("SELECT count(*) AS retained FROM publications WHERE body IS NOT NULL").get().retained, 1);
    } finally {
      await gap.close();
    }

    console.log({ sdk: "2.6.0", protocol, deliveredOnce: received.size, unrecoverableGap: true });
  } finally {
    journal.close();
  }

  async function call(operation, input) {
    const result = await execute(operation, input, context, { handlers: { publish } });

    assert.ok(result.ok, JSON.stringify(result.error));
    return result.data;
  }

  async function schedule(scheduleId) {
    await call("createSchedule", {
      scheduleId, requestId: scheduleId, definition: {
        action: { actionId: "publisher" }, time: { kind: "at", at: "2000-01-01T00:00:00Z" }, payload: null, destination: "subscriber",
      },
    });
    await call("stepEngine", {});
    const delivery = (await call("listDeliveries", { scheduleId })).items[0];

    assert.equal(delivery.state, "accepted");
    return delivery.deliveryId;
  }

  function publish(envelope) {
    journal.prepare("INSERT OR IGNORE INTO publications(instanceId,deliveryId,acceptedAt,body) VALUES(?,?,?,?)")
      .run(envelope.instanceId, envelope.deliveryId, new Date().toISOString(), JSON.stringify(envelope));
    const publication = journal.prepare("SELECT position,acceptedAt FROM publications WHERE instanceId=? AND deliveryId=?")
      .get(envelope.instanceId, envelope.deliveryId);

    return {
      format: "agent-schedules/action-result", deliveryId: envelope.deliveryId, outcome: "accepted", effect: "accepted",
      receipt: {
        deliveryId: envelope.deliveryId, acceptanceBoundary: envelope.acceptanceBoundary,
        receiverId: "journal", receiptId: String(publication.position), acceptedAt: publication.acceptedAt,
      },
    };
  }
}

async function subscribe(journalFilePath, cursor) {
  const clientSdk = load("@modelcontextprotocol/client");
  const transportSdk = load("@modelcontextprotocol/client/stdio");
  const eventsSdk = load("@modelcontextprotocol/client/ext/events");
  const events = new eventsSdk.EventsClientExtension();
  const client = new clientSdk.Client({ name: "trial", version: "1" }, {
    extensions: [events], versionNegotiation: { mode: { pin: protocol } },
  });
  const transport = new transportSdk.StdioClientTransport({
    command: process.execPath, args: [import.meta.filename, sdkDirPath, "--serve", journalFilePath],
  });
  const gaps = [];

  try {
    await client.connect(transport);
    assert.equal((await events.list()).events[0].name, eventName);

    const subscription = await events.subscribe({ name: eventName, delivery: "push", cursor, onGap: (position) => gaps.push(position) });
    const iterator = subscription[Symbol.asyncIterator]();

    return {
      gaps,
      async next() {
        const timeout = timers.setTimeout(5000, null, { ref: false });
        const item = await Promise.race([iterator.next(), timeout]);

        assert.ok(item && !item.done, "No publication arrived");
        return item.value;
      },
      async close() {
        try { await subscription.cancel(); } finally { await client.close(); }
      },
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}

function serveEvents(journalFilePath) {
  const serverSdk = load("@modelcontextprotocol/server");
  const transportSdk = load("@modelcontextprotocol/server/stdio");
  const eventsSdk = load("@modelcontextprotocol/server/ext/events");
  const events = new eventsSdk.EventsExtension({ checkIntervalMs: 40 });
  const journal = new sqlite.DatabaseSync(journalFilePath, { readOnly: true });

  events.registerEvent(eventName, {
    payloadSchema: serverSdk.fromJsonSchema({ type: "object", properties: { deliveryId: { type: "string" } }, required: ["deliveryId"] }),
    check(context, parameters, cursor) {
      const latest = journal.prepare("SELECT max(position) AS position FROM publications").get().position ?? 0;

      if (cursor === null) return { events: [], cursor: String(latest) };

      const limit = context.maxEvents ?? 100;
      const rows = journal.prepare("SELECT position,deliveryId,acceptedAt FROM publications WHERE position>? AND body IS NOT NULL ORDER BY position LIMIT ?")
        .all(Number(cursor), limit);
      const nextPosition = rows.at(-1)?.position ?? latest;

      return {
        events: rows.map((row) => ({ eventId: row.deliveryId, timestamp: row.acceptedAt, data: { deliveryId: row.deliveryId } })),
        cursor: String(nextPosition), hasMore: rows.length === limit, truncated: nextPosition - Number(cursor) > rows.length,
      };
    },
  });

  transportSdk.serveStdio(() => new serverSdk.McpServer({ name: "journal", version: "1" }, { extensions: [events] }));
}
