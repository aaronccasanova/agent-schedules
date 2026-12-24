import * as assert from "node:assert/strict";
import * as nativeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import {executeCommand, parseActionResult, validateCommandConfig} from "../src/index.mjs";

const temporaryDirPath = await fs.mkdtemp(path.join(os.tmpdir(), "agent-schedules-command-test-"));
const workingDirPath = await fs.realpath(temporaryDirPath);

const readEnvelopeSource = `
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const envelope = JSON.parse(input);
`;

const acceptReceiptSource = `
  const result = {
    format: "agent-schedules/action-result",
    deliveryId: envelope.deliveryId,
    outcome: "accepted",
    effect: "accepted",
    receipt: {
      deliveryId: envelope.deliveryId,
      acceptanceBoundary: envelope.acceptanceBoundary,
      receiverId: "test-receiver",
      receiptId: "test-receipt",
      acceptedAt: "2026-12-15T10:00:00.123-05:00"
    }
  };
`;

test.after(async () => {
  await fs.rm(workingDirPath, {recursive: true, force: true});
});

test.test("literal arguments, explicit working directory, inherited environment, and one stdin document", async () => {
  const marker = "literal; $(touch forbidden) * ' \"";
  const commandConfig = buildCommandConfig("", {
    arguments: ["-e", "", marker],
    environment: {EXPECTED_DIRECTORY: workingDirPath, EXPECTED_ARGUMENT: marker},
  });

  commandConfig.arguments[1] = `${readEnvelopeSource}
    if (!input.endsWith("\\n") || process.cwd() !== process.env.EXPECTED_DIRECTORY || process.argv[1] !== process.env.EXPECTED_ARGUMENT || envelope.payload.text !== "literal payload" || process.env.PATH === undefined) process.exit(41);
  `;

  const commandResult = await executeCommand(commandConfig, buildEnvelope());

  assert.equal(commandResult.outcome, "accepted");
  assert.equal(commandResult.effect, "accepted");
  assert.ok(commandResult.startedAt);
  await assert.rejects(fs.stat(path.join(workingDirPath, "forbidden")), {code: "ENOENT"});
});

test.test("exit mode accepts ordinary, JSON-looking, and truncated stdout without interpreting it", async () => {
  for (const output of ["ordinary script output", '{"outcome":"uncertain"}', "x".repeat(40_000)]) {
    const commandResult = await executeCommand(buildCommandConfig(output.length > 8_192 ? "process.stdout.write('x'.repeat(40000));" : `process.stdout.write(${JSON.stringify(output)});`), buildEnvelope());

    assert.equal(commandResult.outcome, "accepted");
    assert.equal(commandResult.receipt, null);
    assert.equal(commandResult.diagnostic, null);
    assert.equal(commandResult.diagnosticTruncated, output.length > 8_192);
  }
});

test.test("receipt mode requires a matching receipt for durable acceptance", async () => {
  const commandResult = await executeCommand(buildCommandConfig(`${readEnvelopeSource}${acceptReceiptSource}console.log(JSON.stringify(result));`, {acceptanceBoundary: "durableInput"}), buildEnvelope({acceptanceBoundary: "durableInput"}));

  assert.equal(commandResult.outcome, "accepted");
  assert.equal(commandResult.effect, "accepted");
  assert.equal(commandResult.receipt.acceptedAt, "2026-12-15T15:00:00.123Z");
});

test.test("receipt-mode command completion permits acceptance without a stronger receipt", async () => {
  const commandResult = await executeCommand(buildCommandConfig(`${readEnvelopeSource}console.log(JSON.stringify({format:"agent-schedules/action-result",deliveryId:envelope.deliveryId,outcome:"accepted",effect:"accepted"}));`, {resultMode: "receipt"}), buildEnvelope());

  assert.equal(commandResult.outcome, "accepted");
  assert.equal(commandResult.receipt, null);
});

test.test("nonzero exits never establish acceptance even with a valid receipt", async () => {
  const commandResult = await executeCommand(buildCommandConfig(`${readEnvelopeSource}${acceptReceiptSource}console.log(JSON.stringify(result));process.exitCode=1;`, {acceptanceBoundary: "durableInput"}), buildEnvelope({acceptanceBoundary: "durableInput"}));

  assert.equal(commandResult.outcome, "uncertain");
  assert.equal(commandResult.effect, "possible");
  assert.equal(commandResult.receipt.receiptId, "test-receipt");

  const exitResult = await executeCommand(buildCommandConfig("process.exitCode=1;"), buildEnvelope());

  assert.equal(exitResult.outcome, "uncertain");
  assert.equal(exitResult.effect, "possible");
});

test.test("valid nonaccepted receipts classify both zero and nonzero exits", async () => {
  for (const exitCode of [0, 3]) {
    for (const outcome of ["temporaryFailure", "busy", "blocked", "permanentRejection", "uncertain"]) {
      const effect = outcome === "uncertain" ? "possible" : "none";
      const commandResult = await executeCommand(buildCommandConfig(`${readEnvelopeSource}
        console.log(JSON.stringify({format:"agent-schedules/action-result",deliveryId:envelope.deliveryId,outcome:${JSON.stringify(outcome)},effect:${JSON.stringify(effect)},code:"RECEIVER_STATUS",message:"receiver unavailable"}));
        process.exitCode=${exitCode};
      `, {resultMode: "receipt"}), buildEnvelope());

      assert.equal(commandResult.outcome, outcome);
      assert.equal(commandResult.effect, effect);
      assert.equal(commandResult.code, "RECEIVER_STATUS");
    }
  }
});

test.test("receipt mode rejects the former failure spelling and contradictory busy evidence", async () => {
  for (const [outcome, effect] of [["retryableFailure", "none"], ["busy", "possible"], ["canceledBeforeInvocation", "none"]]) {
    const source = `${readEnvelopeSource}
      console.log(JSON.stringify({format:"agent-schedules/action-result",deliveryId:envelope.deliveryId,outcome:"${outcome}",effect:"${effect}"}));
    `;
    const receiptResult = await executeCommand(buildCommandConfig(source, {resultMode: "receipt"}), buildEnvelope());

    assert.equal(receiptResult.outcome, "uncertain");
    assert.equal(receiptResult.effect, "possible");
    assert.equal(receiptResult.code, "COMMAND_INVALID_RESULT");

    const exitResult = await executeCommand(buildCommandConfig(source), buildEnvelope());

    assert.equal(exitResult.outcome, "accepted");
  }
});

test.test("temporary failure can carry a possible effect", async () => {
  const source = `${readEnvelopeSource}
    console.log(JSON.stringify({format:"agent-schedules/action-result",deliveryId:envelope.deliveryId,outcome:"temporaryFailure",effect:"possible"}));
  `;
  const commandResult = await executeCommand(buildCommandConfig(source, {resultMode: "receipt"}), buildEnvelope());

  assert.equal(commandResult.outcome, "temporaryFailure");
  assert.equal(commandResult.effect, "possible");
});

test.test("a failed final invocation check prevents command spawn", async () => {
  const commandResult = await executeCommand(buildCommandConfig("process.exit(41);"), buildEnvelope(), {checkInvocation: async () => false});

  assert.equal(commandResult.outcome, "canceledBeforeInvocation");
  assert.equal(commandResult.effect, "none");
  assert.equal(commandResult.startedAt, null);
});

test.test("empty, malformed, mismatched, and truncated receipt output remain uncertain", async () => {
  const accepted = buildActionResult();
  const invalidOutputs = [
    "",
    "not JSON",
    JSON.stringify({...accepted, deliveryId: "other-delivery"}),
    JSON.stringify({...accepted, receipt: {...accepted.receipt, acceptanceBoundary: "endpointAccepted"}}),
    JSON.stringify({...accepted, receipt: undefined}),
    `${JSON.stringify(accepted)}\n${JSON.stringify(accepted)}`,
    `${JSON.stringify(accepted)}${" ".repeat(8_192)}`,
  ];

  for (const output of invalidOutputs) {
    const commandResult = await executeCommand(buildCommandConfig(output.length > 8_192 ? `process.stdout.write(${JSON.stringify(JSON.stringify(accepted))} + " ".repeat(8192));` : `process.stdout.write(${JSON.stringify(output)});`, {acceptanceBoundary: "durableInput"}), buildEnvelope({acceptanceBoundary: "durableInput"}));

    assert.equal(commandResult.outcome, "uncertain");
    assert.equal(commandResult.effect, "possible");
    assert.equal(commandResult.receipt, null);
  }
});

test.test("receipt parsing rejects duplicate keys, unknown fields, invalid Unicode, and invalid numbers", () => {
  const envelope = buildEnvelope({acceptanceBoundary: "durableInput"});
  const accepted = buildActionResult();
  const serialized = JSON.stringify(accepted);
  const invalidOutputs = [
    serialized.replace('"effect":"accepted"', '"effect":"accepted","effect":"accepted"'),
    serialized.replace('"effect":"accepted"', '"effect":"accepted","effe\\u0063t":"accepted"'),
    serialized.replace('"receiptId":"test-receipt"', '"receiptId":"test-receipt","receiptId":"other"'),
    serialized.replace('"effect":"accepted"', '"effect":"none"'),
    serialized.replace('"test-receipt"', '"\\ud800"'),
    serialized.replace('"test-receipt"', '"\\udc00"'),
    serialized.replace('"test-receipt"', "1e9999"),
    serialized.replace('"test-receipt"', "NaN"),
    serialized.replace('"test-receipt"', "Infinity"),
    JSON.stringify({...accepted, extra: true}),
    JSON.stringify({...accepted, receipt: {...accepted.receipt, extra: true}}),
    JSON.stringify({...accepted, receipt: {...accepted.receipt, acceptedAt: "2026-02-30T12:00:00Z"}}),
    JSON.stringify({...accepted, receipt: {...accepted.receipt, acceptedAt: "2026-12-15T12:00:60Z"}}),
    JSON.stringify({...accepted, receipt: {...accepted.receipt, acceptedAt: "2026-12-15T12:00:00.1234Z"}}),
    JSON.stringify({...accepted, receipt: {...accepted.receipt, acceptedAt: "2026-12-15T12:00:00"}}),
    JSON.stringify({...accepted, receipt: {...accepted.receipt, receiverId: "x".repeat(1_025)}}),
    Buffer.concat([Buffer.from(serialized), Buffer.from([0xff])]),
    `\ufeff${serialized}`,
  ];

  for (const output of invalidOutputs) assert.throws(() => parseActionResult(output, envelope));

  assert.equal(parseActionResult(JSON.stringify({...accepted, receipt: {...accepted.receipt, receiptId: "pair-\u{1f680}"}}), envelope).receipt.receiptId, "pair-\u{1f680}");
});

test.test("invalid paths and unreadable or invalid credentials are blocked before execution", async () => {
  const invalidCredentialFilePath = path.join(workingDirPath, "invalid-credential");

  await fs.writeFile(invalidCredentialFilePath, Buffer.from([0xff]));

  const configs = [
    {executableFilePath: path.join(workingDirPath, "missing-command")},
    {executableFilePath: workingDirPath},
    {workingDirPath: path.join(workingDirPath, "missing-directory")},
    {credentialFiles: {SECRET: path.join(workingDirPath, "missing-credential")}},
    {credentialFiles: {SECRET: invalidCredentialFilePath}},
    {credentialFiles: {SECRET: workingDirPath}},
    {environment: {SECRET: "inline"}, credentialFiles: {SECRET: invalidCredentialFilePath}},
  ];

  for (const config of configs) {
    const commandResult = await executeCommand(buildCommandConfig("process.exitCode=0;", config), buildEnvelope());

    assert.equal(commandResult.outcome, "blocked");
    assert.equal(commandResult.effect, "none");
    assert.equal(commandResult.startedAt, null);
  }
});

test.test("credentials are read without trimming on every invocation and redacted from retained evidence", async () => {
  const credentialFilePath = path.join(workingDirPath, "rotating-credential");
  const commandConfig = buildCommandConfig(`${readEnvelopeSource}${acceptReceiptSource}
    if (process.env.SECRET !== process.env.EXPECTED) process.exit(42);
    result.receipt.receiverId = process.env.INLINE_SECRET;
    result.receipt.receiptId = process.env.SECRET;
    result.code = process.env.SECRET;
    result.message = process.env.INLINE_SECRET;
    process.stderr.write("credential=" + process.env.SECRET + "; inline=" + process.env.INLINE_SECRET);
    console.log(JSON.stringify(result));
  `, {acceptanceBoundary: "durableInput", credentialFiles: {SECRET: credentialFilePath}});

  for (const credential of ["first-secret\n", "rotated-secret\n"]) {
    await fs.writeFile(credentialFilePath, credential, {mode: 0o600});
    commandConfig.environment = {EXPECTED: credential, INLINE_SECRET: "inline-secret"};

    const commandResult = await executeCommand(commandConfig, buildEnvelope({acceptanceBoundary: "durableInput"}));
    const retained = JSON.stringify(commandResult);

    assert.equal(commandResult.outcome, "accepted");
    assert.equal(commandResult.receipt.receiptId, "[REDACTED]");
    assert.equal(commandResult.receipt.receiverId, "[REDACTED]");
    assert.ok(!retained.includes(credential.trim()));
    assert.ok(!retained.includes("inline-secret"));
  }
});

test.test("capture drains large output and bounds normalized diagnostics in UTF-8 bytes", async () => {
  const commandResult = await executeCommand(buildCommandConfig("process.stdout.write('x'.repeat(200000));process.stderr.write('界'.repeat(100000));"), buildEnvelope());

  assert.equal(commandResult.outcome, "accepted");
  assert.equal(commandResult.diagnosticTruncated, true);
  assert.ok(Buffer.byteLength(commandResult.diagnostic) <= 2_048);
  assert.equal(commandResult.diagnostic.includes("\ufffd"), false);
});

test.test("a credential prefix cut by the capture bound is redacted", async () => {
  const secret = "cut-off-sensitive-secret";
  const commandResult = await executeCommand(buildCommandConfig("process.stderr.write(' '.repeat(8185) + process.env.SECRET);", {environment: {SECRET: secret}}), buildEnvelope());

  assert.equal(commandResult.outcome, "accepted");
  assert.equal(commandResult.diagnosticTruncated, true);
  assert.equal(commandResult.diagnostic, "[REDACTED]");
});

test.test("real timeout is uncertain after invocation and does not wait for command completion", async () => {
  const startedAt = performance.now();
  const commandResult = await executeCommand(buildCommandConfig("setTimeout(()=>{},10000);"), buildEnvelope({attemptDeadlineAt: new Date(Date.now() + 100).toISOString()}));

  assert.equal(commandResult.outcome, "uncertain");
  assert.equal(commandResult.effect, "possible");
  assert.equal(commandResult.code, "COMMAND_TIMEOUT");
  assert.ok(commandResult.startedAt);
  assert.ok(performance.now() - startedAt < 2_000);
});

test.test("UTC and monotonic deadline guards expire independently including admission delay", async () => {
  const base = Date.parse("2026-12-15T12:00:00Z");

  for (const guard of ["utc", "monotonic"]) {
    let wallTime = base;
    let elapsedTime = 0;
    const clockChange = setTimeout(() => {
      wallTime = guard === "utc" ? base + 500 : base - 60_000;
      elapsedTime = guard === "monotonic" ? 500 : 0;
    }, 50);

    const commandResult = await executeCommand(buildCommandConfig("setTimeout(()=>{},10000);"), buildEnvelope({attemptDeadlineAt: new Date(base + 500).toISOString()}), {
      now: () => wallTime,
      monotonicNow: () => elapsedTime,
      attemptTimeoutMs: 500,
      admittedMonotonicAt: 0,
    });

    clearTimeout(clockChange);
    assert.equal(commandResult.code, "COMMAND_TIMEOUT");
    assert.equal(commandResult.effect, "possible");
  }

  const notStarted = await executeCommand(buildCommandConfig("throw new Error('must not run');"), buildEnvelope({attemptDeadlineAt: new Date(base + 500).toISOString()}), {
    now: () => base,
    monotonicNow: () => 500,
    attemptTimeoutMs: 500,
    admittedMonotonicAt: 0,
  });

  assert.equal(notStarted.outcome, "canceledBeforeInvocation");
  assert.equal(notStarted.startedAt, null);
});

for (const elapsedAfterHorizonMs of [0, 1]) {
  test.test(`credential loading reaching replay horizon plus ${elapsedAfterHorizonMs} ms prevents command spawn`, async (context) => {
    const base = Date.parse("2026-12-15T12:00:00Z");
    const credentialFilePath = path.join(workingDirPath, `replay-credential-${elapsedAfterHorizonMs}`);
    const effectFilePath = path.join(workingDirPath, `forbidden-replay-effect-${elapsedAfterHorizonMs}`);
    const openFile = nativeFs.promises.open;
    let wallTime = base + 999;
    let credentialRead = false;

    await fs.writeFile(credentialFilePath, "synthetic-credential");
    context.mock.method(nativeFs.promises, "open", async (...arguments_) => {
      const fileHandle = await openFile(...arguments_);

      if (arguments_[0] !== credentialFilePath) return fileHandle;

      const readFileHandle = fileHandle.read;

      context.mock.method(fileHandle, "read", async (...readArguments) => {
        const readResult = await readFileHandle.apply(fileHandle, readArguments);

        credentialRead = true;
        wallTime = base + 1000 + elapsedAfterHorizonMs;

        return readResult;
      });

      return fileHandle;
    });

    const commandConfig = buildCommandConfig(`require("node:fs").writeFileSync(${JSON.stringify(effectFilePath)},"effect");`, {credentialFiles: {SECRET: credentialFilePath}});
    const commandResult = await executeCommand(commandConfig, buildEnvelope({attemptDeadlineAt: new Date(base + 5000).toISOString()}), {
      now: () => wallTime,
      replaySafetyDeadlineAt: new Date(base + 1000).toISOString(),
    });

    assert.equal(credentialRead, true);
    assert.equal(commandResult.outcome, "canceledBeforeInvocation");
    assert.equal(commandResult.effect, "none");
    assert.equal(commandResult.code, "REPLAY_SAFETY_EXPIRED");
    assert.equal(commandResult.startedAt, null);
    await assert.rejects(fs.stat(effectFilePath), {code: "ENOENT"});
  });
}

test.test("replay begun before its horizon may complete after that horizon", async () => {
  const base = Date.parse("2026-12-15T12:00:00Z");
  const startedFilePath = path.join(workingDirPath, "replay-started");
  const releaseFilePath = path.join(workingDirPath, "replay-release");
  const controller = new AbortController();
  let wallTime = base + 999;
  const commandConfig = buildCommandConfig(`
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(startedFilePath)},"started");
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(releaseFilePath)})) return;
      clearInterval(timer);
    },5);
  `);
  const command = executeCommand(commandConfig, buildEnvelope({attemptDeadlineAt: new Date(base + 5000).toISOString()}), {
    signal: controller.signal,
    now: () => wallTime,
    attemptTimeoutMs: 3000,
    replaySafetyDeadlineAt: new Date(base + 1000).toISOString(),
  });

  try {
    await waitForFile(startedFilePath);
    wallTime = base + 1001;
    await fs.writeFile(releaseFilePath, "release");

    const commandResult = await command;

    assert.equal(commandResult.outcome, "accepted");
    assert.equal(commandResult.effect, "accepted");
    assert.equal(commandResult.startedAt, new Date(base + 999).toISOString());
  } finally {
    controller.abort();
    await command;
  }
});

test.test("an envelope replay deadline alone does not restrict a no-risk invocation", async () => {
  const base = Date.parse("2026-12-15T12:00:00Z");

  for (const replaySafetyDeadlineAt of [undefined, null]) {
    const commandResult = await executeCommand(buildCommandConfig("process.exitCode=0;"), buildEnvelope({
      replaySafetyDeadlineAt: new Date(base).toISOString(),
      attemptDeadlineAt: new Date(base + 5000).toISOString(),
    }), {now: () => base + 1000, replaySafetyDeadlineAt});

    assert.equal(commandResult.outcome, "accepted");
    assert.equal(commandResult.effect, "accepted");
  }
});

test.test("a successful receipt observed after either deadline remains uncertain evidence", async () => {
  const base = Date.parse("2026-12-15T12:00:00Z");
  let elapsedTime = 0;
  let wallTime = base;
  const commandConfig = buildCommandConfig(`${readEnvelopeSource}${acceptReceiptSource}
    console.log(JSON.stringify(result));
    setTimeout(()=>{},200);
  `, {acceptanceBoundary: "durableInput"});

  const clockChange = setTimeout(() => { wallTime = base + 500; elapsedTime = 500; }, 120);
  const commandResult = await executeCommand(commandConfig, buildEnvelope({acceptanceBoundary: "durableInput", attemptDeadlineAt: new Date(base + 500).toISOString()}), {
    now: () => wallTime,
    monotonicNow: () => elapsedTime,
    attemptTimeoutMs: 500,
    admittedMonotonicAt: 0,
  });

  clearTimeout(clockChange);
  assert.equal(commandResult.outcome, "uncertain");
  assert.equal(commandResult.effect, "possible");
  assert.equal(commandResult.receipt.receiptId, "test-receipt");
});

test.test("cancellation distinguishes no invocation from a possibly effective process", async () => {
  const beforeController = new AbortController();

  beforeController.abort();

  const beforeResult = await executeCommand(buildCommandConfig("throw new Error('must not run');"), buildEnvelope(), {signal: beforeController.signal});

  assert.equal(beforeResult.outcome, "canceledBeforeInvocation");
  assert.equal(beforeResult.effect, "none");
  assert.equal(beforeResult.startedAt, null);

  const duringController = new AbortController();
  const cancellation = setTimeout(() => duringController.abort(), 80);
  const duringResult = await executeCommand(buildCommandConfig("setTimeout(()=>{},10000);"), buildEnvelope(), {signal: duringController.signal});

  clearTimeout(cancellation);
  assert.equal(duringResult.outcome, "uncertain");
  assert.equal(duringResult.effect, "possible");
  assert.equal(duringResult.code, "COMMAND_ABORTED");
});

test.test("signal termination overrides a previously printed accepted receipt", async () => {
  const commandResult = await executeCommand(buildCommandConfig(`${readEnvelopeSource}${acceptReceiptSource}
    process.stdout.write(JSON.stringify(result),()=>process.kill(process.pid,"SIGTERM"));
  `, {acceptanceBoundary: "durableInput"}), buildEnvelope({acceptanceBoundary: "durableInput"}));

  assert.equal(commandResult.outcome, "uncertain");
  assert.equal(commandResult.effect, "possible");
  assert.equal(commandResult.receipt.receiptId, "test-receipt");
});

test.test("unsupported action shapes fail explicitly", () => {
  for (const overrides of [
    {executableFilePath: "relative"},
    {workingDirPath: "relative"},
    {arguments: ["nul\0argument"]},
    {kind: "http"},
    {acceptanceBoundary: "durableInput", resultMode: "exit"},
    {targetResolution: "anySession"},
    {replaySafety: {mode: "deduplicated"}},
    {replaySafety: {mode: "repeatSafe", horizonMs: 12}},
    {environment: {"bad=name": "value"}},
    {unknown: true},
    {environment: null},
    {credentialFiles: null},
    {resultMode: null},
    {targetResolution: null},
  ]) {
    assert.throws(() => validateCommandConfig(buildCommandConfig("", overrides)));
  }
});


test.test("terminating the wrapper cannot prove a detached descendant stopped", {skip: process.platform === "win32"}, async () => {
  const descendantFilePath = path.join(workingDirPath, "descendant-effect");
  const startedFilePath = path.join(workingDirPath, "descendant-started");
  const controller = new AbortController();
  const descendantSource = "require('node:fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>require('node:fs').writeFileSync(process.argv[2],'effect'),150);";
  const commandConfig = buildCommandConfig(`
    const child = require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendantSource)},${JSON.stringify(startedFilePath)},${JSON.stringify(descendantFilePath)}],{detached:true,stdio:'ignore'});
    child.unref();
    setTimeout(()=>{},10000);
  `);
  const command = executeCommand(commandConfig, buildEnvelope(), {signal: controller.signal});

  try {
    await waitForFile(startedFilePath);
    controller.abort();

    const commandResult = await command;

    assert.equal(commandResult.outcome, "uncertain");
    assert.equal(commandResult.effect, "possible");
    await waitForFile(descendantFilePath);
    assert.equal(await fs.readFile(descendantFilePath, "utf8"), "effect");
  } finally {
    controller.abort();
    await command;

    try {
      const descendantProcessId = Number(await fs.readFile(startedFilePath, "utf8"));

      process.kill(descendantProcessId, "SIGKILL");
    } catch (error) {
      if (!["ESRCH", "ENOENT"].includes(error.code)) throw error;
    }
  }
});

async function waitForFile(filePath) {
  const deadline = performance.now() + 2_000;

  while (performance.now() < deadline) {
    try {
      await fs.stat(filePath);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  throw new Error("Expected subprocess evidence was not written.");
}

function buildCommandConfig(source, overrides = {}) {
  return {
    kind: "command",
    executableFilePath: process.execPath,
    arguments: ["-e", source],
    workingDirPath,
    environment: {},
    credentialFiles: {},
    acceptanceBoundary: "commandCompleted",
    replaySafety: {mode: "unproven"},
    ...overrides,
  };
}

function buildEnvelope(overrides = {}) {
  const now = new Date().toISOString();

  return {
    format: "agent-schedules/command",
    instanceId: "test-instance",
    scheduleId: "test-schedule",
    definitionGeneration: "1",
    deliveryId: "test-delivery",
    attemptId: "test-attempt",
    attemptNumber: "1",
    actionId: "test-action",
    actionRevision: "1",
    scheduledAt: now,
    firstScheduledAt: now,
    lastScheduledAt: now,
    representedCount: "1",
    occurrenceCoverage: {firstOccurrenceId: "o-first", lastOccurrenceId: "o-first", representedCount: "1", coalescedCount: "0"},
    destination: {receiver: "test-receiver"},
    payload: {text: "literal payload"},
    acceptanceBoundary: "commandCompleted",
    firstAttemptAt: now,
    expiresAt: null,
    replaySafetyDeadlineAt: null,
    attemptDeadlineAt: new Date(Date.now() + 5_000).toISOString(),
    ...overrides,
  };
}

function buildActionResult() {
  return {
    format: "agent-schedules/action-result",
    deliveryId: "test-delivery",
    outcome: "accepted",
    effect: "accepted",
    receipt: {
      deliveryId: "test-delivery",
      acceptanceBoundary: "durableInput",
      receiverId: "test-receiver",
      receiptId: "test-receipt",
      acceptedAt: "2026-12-15T12:00:00.000Z",
    },
  };
}
