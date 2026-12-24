import * as assert from "node:assert/strict";
import * as test from "node:test";

import { executeAction, getMissingBinding, snapshotRegistrations } from "../src/actions.mjs";
import { normalizeActionConfig, validateInput, validateResource } from "../src/validation.mjs";

import { buildActionResult, buildContext, buildEnvelope } from "./action-fixtures.mjs";

const handlerConfig = { kind: "handler", name: "briefs", acceptanceBoundary: "durablePublication", replaySafety: { mode: "unproven" } };
const httpConfig = { kind: "http", url: "https://example.invalid/briefs", acceptanceBoundary: "durablePublication", replaySafety: { mode: "unproven" } };

test.test("closed configuration schemas pin acceptance and targeting without requiring a running host", () => {
  for (const config of [handlerConfig, httpConfig]) {
    for (const acceptanceBoundary of ["endpointAccepted", "durablePublication", "durableInput"]) {
      const action = { ...config, acceptanceBoundary };
      const input = { requestId: "create", actionId: "publish", config: action };
      const normalizedAction = normalizeActionConfig(action);

      assert.deepEqual(validateInput("createAction", input).config, normalizedAction);
      assert.deepEqual(validateInput("updateAction", { ...input, expectedActionRevision: "1" }).config, normalizedAction);
      assert.equal(normalizedAction.targetResolution, "exact");
      assert.ok(!Object.hasOwn(normalizedAction, "resultMode"));
    }

    for (const invalidFields of [
      { acceptanceBoundary: "commandCompleted" }, { resultMode: "exit" }, { token: "forbidden" }, { environment: {} },
      { targetResolution: "auto" }, { replaySafety: { mode: "deduplicated" } },
    ]) {
      assert.throws(() => normalizeActionConfig({ ...config, ...invalidFields }), { code: "INVALID_INPUT" });
    }
  }

  assert.throws(() => normalizeActionConfig({ ...handlerConfig, name: "../module" }));
  assert.throws(() => normalizeActionConfig({ ...httpConfig, credentialRef: "" }));
  assert.throws(() => validateResource("DeliveryEnvelope", buildEnvelope({ acceptanceBoundary: "commandCompleted" })));
  assert.throws(() => validateResource("DeliveryEnvelope", buildEnvelope({ format: "agent-schedules/command" })));
  assert.throws(() => validateResource("DeliveryEnvelope", buildEnvelope({ payload: "x".repeat(65_536) })));

  const commandReceipt = buildActionResult(buildEnvelope({ acceptanceBoundary: "commandCompleted" }));

  assert.throws(() => validateResource("HttpAcknowledgment", { attemptId: "attempt-1", result: commandReceipt }));
  assert.doesNotThrow(() => validateResource("ActionResult", commandReceipt));
});

test.test("HTTP permits only verified HTTPS or an explicit literal loopback exception", () => {
  for (const url of ["https://example.invalid", "https://127.0.0.1:8443/relative", "https://[::1]/briefs"]) {
    assert.equal(normalizeActionConfig({ ...httpConfig, url }).allowInsecureLoopback, false);
  }

  for (const url of ["http://127.0.0.1:9988", "http://[::1]/briefs"]) {
    assert.throws(() => normalizeActionConfig({ ...httpConfig, url }), { code: "INVALID_INPUT" });
    assert.equal(normalizeActionConfig({ ...httpConfig, url, allowInsecureLoopback: true }).url, url);
  }

  for (const url of [
    "http://localhost/", "http://127.1/", "http://0177.0.0.1/", "http://0x7f000001/", "http://2130706433/",
    "http://127.0.0.2/", "http://[0:0:0:0:0:0:0:1]/", "http://[::ffff:127.0.0.1]/", "http://host.invalid/",
    "https://host.invalid:0/", "https://host.invalid:/", "https://host.invalid:65536/", "https://host.invalid/?key=secret",
    "https://host.invalid/#", "https://@host.invalid/", "https://user:password@host.invalid/", "https://host.invalid/a b",
    "https://host.invalid/\\path", "https://host.invalid/\n", "https://host.invalid/☃", "https:///host.invalid",
    "https://host.invalid/" + "x".repeat(2_048), "file:///tmp/forbidden", "invalid",
  ]) {
    assert.throws(() => normalizeActionConfig({ ...httpConfig, url, allowInsecureLoopback: true }), undefined, url);
  }
});

test.test("registration snapshots are isolated, immutable, and reject inherited capabilities or accessors", () => {
  const handlers = { briefs: () => "original" };
  const credentialProviders = { endpoint: () => "original" };
  const registrations = snapshotRegistrations({ handlers, credentialProviders });

  handlers.briefs = () => "changed";
  delete credentialProviders.endpoint;
  assert.equal(registrations.handlers.briefs(), "original");
  assert.equal(registrations.credentialProviders.endpoint(), "original");
  assert.throws(() => { registrations.handlers.briefs = () => "replacement"; });
  assert.equal(getMissingBinding(handlerConfig, registrations), null);
  assert.equal(getMissingBinding({ ...handlerConfig, name: "constructor" }, registrations), "missingHandler");
  assert.equal(getMissingBinding({ ...httpConfig, credentialRef: "other" }, registrations), "missingCredentialProvider");
  assert.equal(getMissingBinding({ ...httpConfig, credentialRef: "endpoint" }, registrations), null);
  assert.equal(getMissingBinding(httpConfig, registrations), null);
  assert.equal(getMissingBinding({ kind: "command" }, registrations), null);

  let read = false;

  for (const invalid of [
    null, [], "module", new Map(), Object.create({ inherited() {} }), { name: "module" }, { "a b": () => {} },
    { get invalid() { read = true; } },
  ]) {
    assert.throws(() => snapshotRegistrations({ handlers: invalid }), { code: "INVALID_INPUT" });
    assert.throws(() => snapshotRegistrations({ credentialProviders: invalid }), { code: "INVALID_INPUT" });
  }

  assert.equal(read, false);
});

test.test("a handler receives an isolated snapshot and the lesser remaining time budget", async () => {
  const envelope = buildEnvelope();
  const context = buildContext({ admittedMonotonicAt: 100, monotonicNow: () => 1_100, attemptTimeoutMs: 1_500 });
  const registrations = snapshotRegistrations({ handlers: {
    briefs(delivery, options) {
      assert.deepEqual(delivery, envelope);
      assert.equal(options.signal, context.signal);
      assert.equal(options.deadlineMs, 500);

      delivery.payload.value = "replaced";
      delivery.destination.receiver = "other";
      return buildActionResult(delivery);
    },
  } });

  const evidence = await executeAction(handlerConfig, envelope, context, registrations);

  assert.equal(envelope.payload.value, "test");
  assert.equal(envelope.destination.receiver, "briefs");
  assert.equal(evidence.outcome, "accepted");
  assert.equal(evidence.receipt.acceptedAt, "2026-12-23T09:00:00.000Z");
});

test.test("handler results cannot change identity, omit the promised receipt, or claim engine-only outcomes", async () => {
  const envelope = buildEnvelope();
  const accepted = buildActionResult(envelope);
  const base = { format: accepted.format, deliveryId: accepted.deliveryId };

  for (const handler of [
    () => { throw new Error("sensitive"); },
    () => Promise.reject(new Error("sensitive")),
    () => undefined,
    () => ({ ...base, outcome: "accepted", effect: "accepted" }),
    () => ({ ...base, outcome: "canceledBeforeInvocation", effect: "none" }),
    () => ({ ...base, outcome: "retryableFailure", effect: "none" }),
    () => ({ ...base, outcome: "busy", effect: "possible" }),
    () => ({ ...base, outcome: "busy", effect: "none", receipt: accepted.receipt }),
    () => ({ ...accepted, message: "sensitive".repeat(300) }),
    () => ({ ...accepted, message: "sensitive", unknownField: true }),
    () => ({ ...accepted, receipt: { ...accepted.receipt, acceptanceBoundary: "durableInput" } }),
    () => ({ ...accepted, receipt: { ...accepted.receipt, deliveryId: "other" } }),
    (delivery) => { delivery.deliveryId = "other"; return buildActionResult(delivery); },
  ]) {
    const evidence = await executeAction(handlerConfig, envelope, buildContext(), snapshotRegistrations({ handlers: { briefs: handler } }));

    assert.equal(evidence.outcome, "uncertain");
    assert.equal(evidence.effect, "possible");
    assert.equal(evidence.code, "HANDLER_RESULT_UNAVAILABLE");
    assert.ok(!JSON.stringify(evidence).includes("sensitive"));
  }

  for (const [outcome, effect] of [["temporaryFailure", "none"], ["temporaryFailure", "possible"], ["busy", "none"], ["blocked", "possible"], ["permanentRejection", "possible"]]) {
    const registrations = snapshotRegistrations({ handlers: { briefs: () => ({ ...base, outcome, effect, code: "sensitive", message: "sensitive" }) } });
    const evidence = await executeAction(handlerConfig, envelope, buildContext(), registrations);

    assert.equal(evidence.outcome, outcome);
    assert.equal(evidence.effect, effect);
    assert.equal(evidence.code, "RECEIVER_RESULT");
    assert.ok(!JSON.stringify(evidence).includes("sensitive"));
  }
});

test.test("deadline and abort checks prevent late starts and retain late receipts as evidence", async () => {
  const envelope = buildEnvelope();
  const controller = new AbortController();
  let elapsed = 10;
  let calls = 0;
  const context = buildContext({ signal: controller.signal, admittedMonotonicAt: 0, monotonicNow: () => elapsed, attemptTimeoutMs: 10 });
  const registrations = snapshotRegistrations({ handlers: {
    briefs(delivery) {
      calls += 1;
      elapsed = 10;

      return buildActionResult(delivery);
    },
  } });

  for (const overrides of [{}, { monotonicNow: () => 0, now: () => Date.parse(envelope.attemptDeadlineAt) },
    { monotonicNow: () => 0, replaySafetyDeadlineAt: new Date(0).toISOString() }]) {
    const evidence = await executeAction(handlerConfig, envelope, { ...context, ...overrides }, registrations);

    assert.equal(evidence.outcome, "canceledBeforeInvocation");
  }

  assert.equal(calls, 0);
  elapsed = 0;

  const late = await executeAction(handlerConfig, envelope, context, registrations);

  assert.equal(late.outcome, "uncertain");
  assert.equal(late.effect, "possible");
  assert.equal(late.receipt.receiptId, "published-1");

  controller.abort();
  elapsed = 0;

  const canceled = await executeAction(handlerConfig, envelope, context, registrations);

  assert.equal(canceled.outcome, "canceledBeforeInvocation");
  assert.equal(calls, 1);
});
