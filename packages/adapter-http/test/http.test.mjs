import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as events from "node:events";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";
import * as tls from "node:tls";

import { executeAction, snapshotRegistrations } from "../../core/src/actions.mjs";
import { validateResource } from "../../core/src/validation.mjs";
import { buildActionResult, buildContext, buildEnvelope } from "../../core/test/action-fixtures.mjs";

test.test("one fresh POST per attempt, rotating bearer tokens, and replay after a lost acknowledgment", async (context) => {
  const requests = [];
  const publications = new Map();
  const sockets = new Set();
  const config = await startReceiver(context, async (request, response) => {
    const envelope = await readEnvelope(request);
    const key = JSON.stringify([envelope.instanceId, envelope.deliveryId]);

    requests.push({ envelope, method: request.method, path: request.url, headers: request.headers });
    sockets.add(request.socket);

    if (!publications.has(key)) {
      publications.set(key, buildActionResult(envelope));
      request.socket.destroy();
      return;
    }

    const result = { ...publications.get(key), code: request.headers.authorization, message: "sensitive" };

    response.setHeader("content-type", "application/json; charset=utf-8");
    response.end(JSON.stringify({ attemptId: envelope.attemptId, result }));
  });
  const tokens = ["first-secret", "replacement-secret"];
  const credentials = [];
  const registrations = snapshotRegistrations({ credentialProviders: {
    receiver(options) {
      credentials.push(options);

      return tokens[credentials.length - 1];
    },
  } });
  const attempt = buildEnvelope();
  const retry = { ...attempt, attemptId: "attempt-2", attemptNumber: "2" };
  const first = await executeAction({ ...config, credentialRef: "receiver" }, attempt, buildContext(), registrations);
  const second = await executeAction({ ...config, credentialRef: "receiver" }, retry, buildContext(), registrations);

  assert.equal(first.outcome, "uncertain");
  assert.equal(first.effect, "possible");
  assert.equal(first.code, "HTTP_ACK_UNAVAILABLE");
  assert.equal(second.outcome, "accepted");
  assert.equal(second.receipt.receiptId, "published-1");
  assert.equal(publications.size, 1);
  assert.equal(sockets.size, 2);
  assert.equal(requests.length, 2);
  assert.equal(credentials.length, 2);

  for (const [index, request] of requests.entries()) {
    assert.equal(request.method, "POST");
    assert.equal(request.path, "/publish");
    assert.equal(request.headers.authorization, `Bearer ${tokens[index]}`);
    assert.equal(request.headers["content-type"], "application/json");
    assert.deepEqual(request.envelope, index ? retry : attempt);
    assert.ok(credentials[index].signal instanceof AbortSignal);
    assert.ok(credentials[index].deadlineMs > 0 && credentials[index].deadlineMs <= 5_000);
    assert.ok(!JSON.stringify([request.envelope, first, second]).includes(tokens[index]));
  }

  assert.ok(!JSON.stringify(second).includes("sensitive"));
});

test.test("complete matching JSON can report busy or either kind of transient failure", async (context) => {
  const config = await startReceiver(context, async (request, response) => {
    const envelope = await readEnvelope(request);
    const result = { format: "agent-schedules/action-result", deliveryId: envelope.deliveryId, ...envelope.payload };

    response.end(JSON.stringify({ attemptId: envelope.attemptId, result }));
  });

  for (const [outcome, effect] of [["busy", "none"], ["temporaryFailure", "none"], ["temporaryFailure", "possible"], ["permanentRejection", "none"]]) {
    const evidence = await executeAction(config, buildEnvelope({ payload: { outcome, effect } }), buildContext(), snapshotRegistrations());

    assert.equal(evidence.outcome, outcome);
    assert.equal(evidence.effect, effect);
  }
});

test.test("a bare, incomplete, mismatched, malformed, oversized, or redirected acknowledgment is uncertain", async (context) => {
  const envelope = buildEnvelope();
  const result = buildActionResult(envelope);
  const acknowledgment = { attemptId: envelope.attemptId, result };
  const validBody = JSON.stringify(acknowledgment);
  const unavailableReplies = [
    (response) => response.writeHead(204).end(),
    (response) => response.writeHead(503).end(),
    (response) => response.writeHead(302, { location: "/other" }).end(validBody),
    (response) => response.writeHead(409).end(validBody),
    (response) => response.writeHead(200, { "content-type": "text/html" }).end(validBody),
    (response) => response.writeHead(200, { "content-encoding": "gzip" }).end(validBody),
    (response) => response.writeHead(200, { "x-large": "x".repeat(8_192) }).end(validBody),
    (response) => response.end(validBody + " ".repeat(8_192)),
    (response) => { response.write(validBody); response.end(" ".repeat(8_192)); },
    (response) => { response.writeHead(200, { "content-length": Buffer.byteLength(validBody) + 1 }); response.end(validBody); },
  ];
  const invalidReplies = [
    (response) => response.end(),
    (response) => response.end("{"),
    (response) => response.end(JSON.stringify({
      attemptId: envelope.attemptId,
      result: { format: result.format, deliveryId: envelope.deliveryId, outcome: "retryableFailure", effect: "none" },
    })),
    (response) => response.end(validBody.replace('"attemptId":', '"attemptId":"prior","attemptId":')),
    (response) => response.end(validBody + validBody),
    (response) => response.end(Buffer.concat([Buffer.from(validBody), Buffer.from([0xff])])),
    (response) => response.end(JSON.stringify({ ...acknowledgment, attemptId: "attempt-0" })),
    (response) => response.end(JSON.stringify({ ...acknowledgment, extra: true })),
    (response) => response.end(JSON.stringify({ ...acknowledgment, result: { ...result, extra: true } })),
    (response) => response.end(JSON.stringify({ ...acknowledgment, result: { ...result, deliveryId: "delivery-2" } })),
    (response) => response.end(JSON.stringify({ ...acknowledgment, result: { ...result, receipt: undefined } })),
    (response) => response.end(validBody.replace("durablePublication", "durableInput")),
    (response) => response.end(validBody.replace("published-1", "secret-token")),
    (response) => response.end(validBody.replace("published-1", "")),
  ];
  const replies = [...unavailableReplies, ...invalidReplies];
  let calls = 0;
  const config = await startReceiver(context, async (request, response) => {
    await readEnvelope(request);
    replies[calls++](response);
  });
  const registrations = snapshotRegistrations({ credentialProviders: { receiver: () => "secret-token" } });

  for (const [index, reply] of replies.entries()) {
    const evidence = await executeAction({ ...config, credentialRef: "receiver" }, envelope, buildContext(), registrations);

    assert.equal(evidence.outcome, "uncertain", reply.toString());
    assert.equal(evidence.code, unavailableReplies.includes(reply) ? "HTTP_ACK_UNAVAILABLE" : "HTTP_INVALID_ACK", reply.toString());
    assert.equal(evidence.effect, "possible");
    assert.ok(!evidence.receipt);
    assert.equal(calls, index + 1);
    assert.ok(!JSON.stringify(evidence).includes("secret-token"));
  }
});

test.test("invalid credentials, lookup failures, and connection refusals precede transmission", async (context) => {
  const server = http.createServer();
  const config = await startReceiver(context, () => assert.fail("unexpected transmission"), server);

  await new Promise((resolve) => server.close(resolve));

  for (const token of [null, undefined, {}, "", "token\n", "bad token", "a".repeat(4_097), "=onlyPadding"]) {
    const registrations = snapshotRegistrations({ credentialProviders: { receiver: () => token } });
    const evidence = await executeAction({ ...config, credentialRef: "receiver" }, buildEnvelope(), buildContext(), registrations);

    assert.equal(evidence.outcome, "blocked");
    assert.equal(evidence.effect, "none");
    assert.equal(evidence.code, "HTTP_CREDENTIAL_INVALID");
  }

  const registrations = snapshotRegistrations({ credentialProviders: { receiver() { throw new Error("secret-token"); } } });
  const transient = await executeAction({ ...config, credentialRef: "receiver" }, buildEnvelope(), buildContext(), registrations);
  const refused = await executeAction(config, buildEnvelope(), buildContext(), registrations);

  for (const evidence of [transient, refused]) {
    assert.equal(evidence.outcome, "temporaryFailure");
    assert.equal(evidence.effect, "none");
    assert.ok(!JSON.stringify(evidence).includes("secret-token"));
  }

  assert.equal(refused.code, "HTTP_CONNECTION_FAILED");
  assert.equal(transient.code, "HTTP_CREDENTIAL_UNAVAILABLE");
});

test.test("cancellation, elapsed replay safety, or failed fencing prevents a delayed POST", async (context) => {
  const config = await startReceiver(context, () => assert.fail("unexpected transmission"));
  const envelope = buildEnvelope();
  const controller = new AbortController();
  const lookup = Promise.withResolvers();
  const registrations = snapshotRegistrations({ credentialProviders: { receiver: () => lookup.promise } });
  const pending = executeAction({ ...config, credentialRef: "receiver" }, envelope, buildContext({ signal: controller.signal }), registrations);

  controller.abort();
  lookup.resolve("valid-token");

  const aborted = await pending;
  const rejected = await executeAction(config, envelope, buildContext({ checkInvocation: async () => false }), registrations);
  let now = Date.now();
  const replaySafetyDeadlineAt = new Date(now + 1).toISOString();
  const expiresDuringLookup = snapshotRegistrations({ credentialProviders: { receiver() { now += 1; return "valid-token"; } } });
  const expired = await executeAction({ ...config, credentialRef: "receiver" }, envelope,
    buildContext({ now: () => now, replaySafetyDeadlineAt }), expiresDuringLookup);

  for (const evidence of [aborted, rejected, expired]) {
    assert.equal(evidence.outcome, "canceledBeforeInvocation");
    assert.equal(evidence.effect, "none");
  }

  assert.equal(expired.code, "REPLAY_SAFETY_EXPIRED");
});

test.test("late credential resolution and failure are transient with no transmission", async (context) => {
  const config = await startReceiver(context, () => assert.fail("unexpected transmission"));

  for (const reject of [false, true]) {
    let elapsed = 0;
    const registrations = snapshotRegistrations({ credentialProviders: {
      receiver() {
        elapsed = 10;

        if (reject) throw new Error("secret");

        return "valid-token";
      },
    } });
    const invocation = buildContext({
      admittedMonotonicAt: 0, monotonicNow: () => elapsed, attemptTimeoutMs: 10,
      onTransmission: () => assert.fail("unexpected transmission"),
    });
    const evidence = await executeAction({ ...config, credentialRef: "receiver" }, buildEnvelope(), invocation, registrations);

    assert.equal(evidence.outcome, "temporaryFailure");
    assert.equal(evidence.effect, "none");
    assert.equal(evidence.code, "ATTEMPT_DEADLINE");
  }
});

test.test("a connected receiver that never replies consumes at most the remaining budget", { timeout: 3_000 }, async (context) => {
  const config = await startReceiver(context, async (request) => { await readEnvelope(request); });
  let transmissions = 0;
  const invocation = buildContext({ attemptTimeoutMs: 200, onTransmission() { transmissions += 1; } });
  const evidence = await executeAction(config, buildEnvelope(), invocation, snapshotRegistrations());

  assert.equal(transmissions, 1);

  assert.equal(evidence.outcome, "uncertain");
  assert.equal(evidence.effect, "possible");
  assert.equal(evidence.code, "ATTEMPT_DEADLINE");
});

test.test("HTTPS verifies the certificate before sending a body", async (context) => {
  const temporaryDirPath = await fs.mkdtemp(path.join(os.tmpdir(), "agent-schedules-tls-"));

  context.after(() => fs.rm(temporaryDirPath, { recursive: true, force: true }));

  const generation = childProcess.spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "temporary.key", "-out", "temporary.pem",
  ], { cwd: temporaryDirPath });

  if (generation.error?.code === "ENOENT") return context.skip("OpenSSL is unavailable.");

  assert.equal(generation.status, 0);

  const cert = await fs.readFile(path.join(temporaryDirPath, "temporary.pem"), "utf8");
  const key = await fs.readFile(path.join(temporaryDirPath, "temporary.key"));
  let requests = 0;
  const config = await startReceiver(context, async (request, response) => {
    const envelope = await readEnvelope(request);

    requests += 1;
    response.end(JSON.stringify({ attemptId: envelope.attemptId, result: buildActionResult(envelope) }));
  }, https.createServer({ key, cert }));

  const untrusted = await executeAction(config, buildEnvelope(), buildContext(), snapshotRegistrations());

  assert.equal(untrusted.outcome, "blocked");
  assert.equal(untrusted.effect, "none");
  assert.equal(untrusted.code, "HTTP_TLS_UNTRUSTED");
  assert.equal(requests, 0);

  const trustedCertificates = tls.getCACertificates();

  try {
    tls.setDefaultCACertificates([cert]);

    const trusted = await executeAction(config, buildEnvelope(), buildContext(), snapshotRegistrations());

    assert.equal(trusted.outcome, "accepted");
    assert.equal(requests, 1);
  } finally {
    tls.setDefaultCACertificates(trustedCertificates);
  }
});

async function startReceiver(context, handleRequest, server = http.createServer()) {
  server.on("request", handleRequest);
  server.listen(0, "127.0.0.1");
  await events.once(server, "listening");
  context.after(async () => {
    if (!server.listening) return;

    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const secure = server instanceof https.Server;

  return {
    kind: "http",
    url: `${secure ? "https" : "http"}://127.0.0.1:${server.address().port}/publish`,
    allowInsecureLoopback: !secure,
    acceptanceBoundary: "durablePublication",
    replaySafety: { mode: "deduplicated", horizonMs: 60_000 },
  };
}

async function readEnvelope(request) {
  const chunks = [];

  for await (const chunk of request) chunks.push(chunk);

  return validateResource("DeliveryEnvelope", JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
