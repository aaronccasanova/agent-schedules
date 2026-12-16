import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as performanceHooks from "node:perf_hooks";

const captureLimit = 8_192;
const diagnosticLimit = 2_048;
const commandEnvelopeLimit = 131_072;
const boundaries = ["commandCompleted", "endpointAccepted", "durablePublication", "durableInput"];
const outcomes = ["accepted", "retryableFailure", "blocked", "permanentRejection", "uncertain"];
const transientSpawnCodes = new Set(["EAGAIN", "EMFILE", "ENFILE", "ENOMEM", "ETXTBSY"]);

export async function executeCommand(config, envelope, context = {}) {
  const clock = {
    now: context.now ?? Date.now,
    monotonicNow: context.monotonicNow ?? (() => performanceHooks.performance.now()),
  };

  const enteredAt = clock.now();
  const deadlineAt = Date.parse(envelope?.attemptDeadlineAt);
  const attemptTimeoutMs = context.attemptTimeoutMs ?? deadlineAt - enteredAt;
  const admittedMonotonicAt = context.admittedMonotonicAt ?? clock.monotonicNow();
  const execution = {
    clock,
    signal: context.signal,
    deadlineAt,
    replaySafetyDeadlineAt: context.replaySafetyDeadlineAt == null ? null : Date.parse(context.replaySafetyDeadlineAt),
    monotonicDeadlineAt: admittedMonotonicAt + attemptTimeoutMs,
    secrets: [],
    startedAt: null,
  };

  let commandConfig;
  let envelopeContent;
  let environment;

  try {
    commandConfig = validateCommandConfig(config);

    if (!Number.isFinite(deadlineAt) || !Number.isFinite(execution.monotonicDeadlineAt)
      || (execution.replaySafetyDeadlineAt !== null && !Number.isFinite(execution.replaySafetyDeadlineAt))) {
      throw new TypeError("Command attempt deadline is invalid.");
    }

    if (envelope.acceptanceBoundary !== commandConfig.acceptanceBoundary) {
      throw new TypeError("Command acceptance boundary does not match the delivery.");
    }

    envelopeContent = JSON.stringify(envelope);

    if (Buffer.byteLength(envelopeContent) > commandEnvelopeLimit) {
      throw new TypeError("Command envelope exceeds its byte limit.");
    }

    execution.secrets.push(...Object.values(commandConfig.environment));

    const interruption = getInterruption(execution);

    if (interruption) return buildInterruptedResult(execution, interruption);

    environment = await loadEnvironment(commandConfig, execution);
  } catch (error) {
    return buildResult(execution, {
      outcome: transientSpawnCodes.has(error.code) ? "retryableFailure" : "blocked",
      effect: "none",
      code: transientSpawnCodes.has(error.code) ? "COMMAND_RESOURCE_UNAVAILABLE" : "ACTION_BLOCKED",
      diagnostic: "Command configuration or credentials are unavailable or invalid.",
    });
  }

  const interruption = getInterruption(execution);

  if (interruption) return buildInterruptedResult(execution, interruption);

  return await invokeCommand(commandConfig, envelope, envelopeContent, environment, execution);
}

export function validateCommandConfig(config) {
  validateClosedObject(config, ["kind", "executableFilePath", "arguments", "workingDirPath", "environment", "credentialFiles", "acceptanceBoundary", "resultMode", "replaySafety", "targetResolution"]);

  if (config.kind !== "command" || !boundaries.includes(config.acceptanceBoundary)) {
    throw new TypeError("Unsupported command action configuration.");
  }

  validateAbsolutePath(config.executableFilePath);
  validateAbsolutePath(config.workingDirPath);

  if (!Array.isArray(config.arguments) || config.arguments.length > 256) {
    throw new TypeError("Command arguments are invalid.");
  }

  for (const argument of config.arguments) validateString(argument, 8_192, {allowNul: false});

  const resultMode = config.resultMode === undefined ? (config.acceptanceBoundary === "commandCompleted" ? "exit" : "receipt") : config.resultMode;
  const targetResolution = config.targetResolution === undefined ? "exact" : config.targetResolution;
  const environment = config.environment === undefined ? {} : config.environment;
  const credentialFiles = config.credentialFiles === undefined ? {} : config.credentialFiles;

  if (!["exit", "receipt"].includes(resultMode) || (resultMode === "exit" && config.acceptanceBoundary !== "commandCompleted")) {
    throw new TypeError("Unsupported command result mode.");
  }

  if (!["exact", "logical", "freshRun", "none"].includes(targetResolution)) {
    throw new TypeError("Unsupported target resolution.");
  }

  validateClosedObject(config.replaySafety, config.replaySafety?.mode === "deduplicated" ? ["mode", "horizonMs"] : ["mode"]);

  if (!["repeatSafe", "deduplicated", "unproven"].includes(config.replaySafety.mode)) {
    throw new TypeError("Unsupported replay safety.");
  }

  if (config.replaySafety.mode === "deduplicated" && config.replaySafety.horizonMs !== null && (!Number.isSafeInteger(config.replaySafety.horizonMs) || config.replaySafety.horizonMs < 1)) {
    throw new TypeError("Invalid deduplication horizon.");
  }

  validateClosedObject(environment, Object.keys(environment ?? {}));
  validateClosedObject(credentialFiles, Object.keys(credentialFiles ?? {}));

  if (Object.keys(environment).length + Object.keys(credentialFiles).length > 128) {
    throw new TypeError("Too many command environment mappings.");
  }

  for (const [name, value] of Object.entries(environment)) {
    validateEnvironmentName(name);
    validateString(value, 8_192, {allowNul: false});

    if (Object.hasOwn(credentialFiles, name)) throw new TypeError("Duplicate command environment mapping.");
  }

  for (const [name, credentialFilePath] of Object.entries(credentialFiles)) {
    validateEnvironmentName(name);
    validateAbsolutePath(credentialFilePath);
  }

  if (Buffer.byteLength(JSON.stringify(config)) > 262_144) throw new TypeError("Command configuration exceeds its byte limit.");

  return {...config, arguments: [...config.arguments], environment: {...environment}, credentialFiles: {...credentialFiles}, replaySafety: {...config.replaySafety}, resultMode, targetResolution};
}

export function parseActionResult(content, envelope) {
  const actionResult = parseStrictJson(content);

  validateClosedObject(actionResult, ["format", "deliveryId", "outcome", "effect", "code", "message", "receipt"]);

  if (actionResult.format !== "agent-schedules/action-result" || actionResult.deliveryId !== envelope.deliveryId || !outcomes.includes(actionResult.outcome)) {
    throw new TypeError("Invalid command action result.");
  }

  const effects = actionResult.outcome === "accepted" ? ["accepted"] : actionResult.outcome === "uncertain" ? ["possible"] : ["none", "possible"];

  if (!effects.includes(actionResult.effect)) throw new TypeError("Invalid action effect evidence.");

  if (Object.hasOwn(actionResult, "code")) validateString(actionResult.code, 1_024);
  if (Object.hasOwn(actionResult, "message")) validateString(actionResult.message, 2_048);

  if (Object.hasOwn(actionResult, "receipt")) {
    validateClosedObject(actionResult.receipt, ["deliveryId", "acceptanceBoundary", "receiverId", "receiptId", "acceptedAt"]);

    if (actionResult.receipt.deliveryId !== envelope.deliveryId || actionResult.receipt.acceptanceBoundary !== envelope.acceptanceBoundary) {
      throw new TypeError("Command receipt does not match the delivery.");
    }

    validateString(actionResult.receipt.receiverId, 1_024, {nonempty: true});
    validateString(actionResult.receipt.receiptId, 1_024, {nonempty: true});

    actionResult.receipt.acceptedAt = parseInstant(actionResult.receipt.acceptedAt);
  }

  if (actionResult.outcome === "accepted" && envelope.acceptanceBoundary !== "commandCompleted" && !actionResult.receipt) {
    throw new TypeError("Command acceptance requires a matching receipt.");
  }

  return actionResult;
}

async function loadEnvironment(config, execution) {
  const environment = {...process.env, ...config.environment};

  for (const [name, credentialFilePath] of Object.entries(config.credentialFiles)) {
    if (getInterruption(execution)) return environment;

    const credentialFileHandle = await fs.promises.open(credentialFilePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);

    try {
      const credentialFileStat = await credentialFileHandle.stat();

      if (!credentialFileStat.isFile() || credentialFileStat.size > 8_192) throw new TypeError("Invalid credential file.");

      const credentialContent = Buffer.alloc(8_193);
      let bytesRead = 0;

      while (bytesRead < credentialContent.length) {
        const readResult = await credentialFileHandle.read(credentialContent, bytesRead, credentialContent.length - bytesRead, bytesRead);

        if (readResult.bytesRead === 0) break;

        bytesRead += readResult.bytesRead;
      }

      const credential = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(credentialContent.subarray(0, bytesRead));

      validateString(credential, 8_192, {allowNul: false});
      execution.secrets.push(credential);
      Object.defineProperty(environment, name, {value: credential, enumerable: true, configurable: true, writable: true});
    } finally {
      await credentialFileHandle.close();
    }
  }

  return environment;
}

function invokeCommand(config, envelope, envelopeContent, environment, execution) {
  return new Promise((resolve) => {
    const stdout = {content: Buffer.alloc(0), truncated: false};
    const stderr = {content: Buffer.alloc(0), truncated: false};
    let child;
    let timer;
    let settled = false;

    function finish(commandResult) {
      if (settled) return;

      const interruption = execution.startedAt ? getInterruption(execution) : null;
      const finalResult = interruption ? buildInterruptedResult(execution, interruption, {receipt: commandResult.receipt, stdout, stderr}) : commandResult;

      if (interruption) terminateChild(child);

      settled = true;
      clearTimeout(timer);
      execution.signal?.removeEventListener("abort", handleAbort);
      child?.stdin.destroy();
      child?.stdout.destroy();
      child?.stderr.destroy();
      child?.unref();
      resolve(finalResult);
    }

    function interrupt(reason) {
      if (settled) return;

      terminateChild(child);

      const actionResult = getActionResult(config, envelope, stdout);

      finish(buildInterruptedResult(execution, reason, {receipt: actionResult?.receipt, stderr, stdout}));
    }

    function handleAbort() {
      interrupt("COMMAND_ABORTED");
    }

    function checkDeadline() {
      const interruption = getInterruption(execution);

      if (interruption) {
        interrupt(interruption);
        return;
      }

      const delayMs = Math.max(1, Math.min(50, execution.deadlineAt - execution.clock.now(), execution.monotonicDeadlineAt - execution.clock.monotonicNow()));

      timer = setTimeout(checkDeadline, delayMs);
    }

    try {
      child = childProcess.spawn(config.executableFilePath, config.arguments, {
        cwd: config.workingDirPath,
        env: environment,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      if (child.pid) execution.startedAt = new Date(execution.clock.now()).toISOString();
    } catch (error) {
      finish(buildSpawnFailure(execution, error));
      return;
    }

    child.stdout.on("data", (content) => appendCapture(stdout, content));
    child.stderr.on("data", (content) => appendCapture(stderr, content));
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => interrupt("COMMAND_OUTPUT_ERROR"));
    child.stderr.on("error", () => interrupt("COMMAND_OUTPUT_ERROR"));

    child.on("error", (error) => {
      if (execution.startedAt) {
        interrupt("COMMAND_PROCESS_ERROR");
        return;
      }

      finish(buildSpawnFailure(execution, error));
    });

    child.on("exit", (exitCode, signal) => {
      if (settled || config.resultMode !== "exit") return;

      settleExit(exitCode, signal);
    });

    child.on("close", (exitCode, signal) => {
      if (settled) return;

      settleExit(exitCode, signal);
    });

    function settleExit(exitCode, signal) {
      const interruption = getInterruption(execution);

      if (interruption) {
        interrupt(interruption);
        return;
      }

      const actionResult = getActionResult(config, envelope, stdout);

      if (signal || exitCode === null) {
        finish(buildResult(execution, {outcome: "uncertain", effect: "possible", code: "COMMAND_SIGNAL", receipt: actionResult?.receipt, stderr, stdout}));
        return;
      }

      if (config.resultMode === "exit") {
        finish(buildResult(execution, {
          outcome: exitCode === 0 ? "accepted" : "uncertain",
          effect: exitCode === 0 ? "accepted" : "possible",
          code: exitCode === 0 ? "COMMAND_COMPLETED" : "COMMAND_NONZERO_EXIT",
          stderr,
          stdout,
        }));
        return;
      }

      if (!actionResult || (exitCode !== 0 && actionResult.outcome === "accepted")) {
        finish(buildResult(execution, {outcome: "uncertain", effect: "possible", code: exitCode !== 0 ? "COMMAND_NONZERO_EXIT" : "COMMAND_INVALID_RESULT", receipt: actionResult?.receipt, stderr, stdout}));
        return;
      }

      finish(buildResult(execution, {
        outcome: actionResult.outcome,
        effect: actionResult.effect,
        code: actionResult.code ?? null,
        diagnostic: actionResult.message,
        receipt: actionResult.receipt,
        stderr,
        stdout,
      }));
    }

    execution.signal?.addEventListener("abort", handleAbort, {once: true});
    checkDeadline();

    if (!settled) child.stdin.end(`${envelopeContent}\n`);
  });
}

function getInterruption(execution) {
  if (execution.signal?.aborted) return "COMMAND_ABORTED";

  if (execution.clock.now() >= execution.deadlineAt || execution.clock.monotonicNow() >= execution.monotonicDeadlineAt) return "COMMAND_TIMEOUT";
  if (execution.startedAt === null && execution.replaySafetyDeadlineAt !== null && execution.clock.now() >= execution.replaySafetyDeadlineAt) return "REPLAY_SAFETY_EXPIRED";

  return null;
}

function buildInterruptedResult(execution, code, evidence = {}) {
  return buildResult(execution, {
    outcome: execution.startedAt ? "uncertain" : "canceledBeforeInvocation",
    effect: execution.startedAt ? "possible" : "none",
    code,
    diagnostic: execution.startedAt ? "Command execution ended without a timely definitive result. Descendant or remote effects may continue." : "Command invocation did not begin.",
    ...evidence,
  });
}

function buildSpawnFailure(execution, error) {
  return buildResult(execution, {
    outcome: transientSpawnCodes.has(error.code) ? "retryableFailure" : "blocked",
    effect: "none",
    code: transientSpawnCodes.has(error.code) ? "COMMAND_RESOURCE_UNAVAILABLE" : "ACTION_BLOCKED",
    diagnostic: "Command could not be started.",
  });
}

function terminateChild(child) {
  if (!child?.pid) return;

  try {
    if (process.platform !== "win32") {
      process.kill(-child.pid, "SIGKILL");
      return;
    }

    child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch {}
  }
}

function appendCapture(capture, content) {
  const remainingBytes = captureLimit - capture.content.length;

  if (content.length > remainingBytes) capture.truncated = true;
  if (remainingBytes < 1) return;

  capture.content = Buffer.concat([capture.content, content.subarray(0, remainingBytes)]);
}

function getActionResult(config, envelope, stdout) {
  if (config.resultMode !== "receipt" || stdout.truncated) return null;

  try {
    return parseActionResult(stdout.content, envelope);
  } catch {
    return null;
  }
}

function buildResult(execution, evidence) {
  const stderrContent = evidence.stderr ? decodePrefix(evidence.stderr.content) : "";
  const stderrRedacted = redactContent(stderrContent, execution.secrets, evidence.stderr?.truncated);
  const diagnosticRedacted = redactContent(evidence.diagnostic ?? "", execution.secrets);
  const diagnosticNormalized = [diagnosticRedacted, stderrRedacted].filter(Boolean).join(" ").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  const diagnostic = truncateContent(diagnosticNormalized, diagnosticLimit);
  const receipt = evidence.receipt ? {
    ...evidence.receipt,
    receiverId: truncateContent(redactContent(evidence.receipt.receiverId, execution.secrets), 1_024),
    receiptId: truncateContent(redactContent(evidence.receipt.receiptId, execution.secrets), 1_024),
  } : null;

  return {
    outcome: evidence.outcome,
    effect: evidence.effect,
    code: evidence.code === null || evidence.code === undefined ? null : truncateContent(redactContent(evidence.code, execution.secrets).replace(/[\u0000-\u001f\u007f-\u009f]/g, " "), 1_024),
    diagnostic: diagnostic || null,
    diagnosticTruncated: Boolean(evidence.stdout?.truncated || evidence.stderr?.truncated || diagnostic !== diagnosticNormalized),
    receipt,
    startedAt: execution.startedAt,
  };
}

function redactContent(content, secrets, truncated = false) {
  let redactedContent = content;

  for (const secret of [...new Set(secrets)].filter(Boolean).sort((left, right) => right.length - left.length)) {
    if (truncated) {
      for (let length = Math.min(secret.length - 1, redactedContent.length); length > 0; length -= 1) {
        if (!redactedContent.endsWith(secret.slice(0, length))) continue;

        redactedContent = `${redactedContent.slice(0, -length)}[REDACTED]`;
        break;
      }
    }

    redactedContent = redactedContent.split(secret).join("[REDACTED]");
  }

  return redactedContent;
}

function truncateContent(content, limit) {
  if (Buffer.byteLength(content) <= limit) return content;

  return decodePrefix(Buffer.from(content).subarray(0, limit));
}

function decodePrefix(content) {
  let completeContent = content;

  for (let removedBytes = 0; removedBytes < 4; removedBytes += 1) {
    try {
      return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(completeContent);
    } catch {
      completeContent = completeContent.subarray(0, Math.max(0, completeContent.length - 1));
    }
  }

  return content.toString("utf8");
}

function validateClosedObject(value, fields) {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((field) => !fields.includes(field))) {
    throw new TypeError("Invalid or unknown object fields.");
  }
}

function validateString(value, limit, options = {}) {
  if (typeof value !== "string" || !value.isWellFormed() || Buffer.byteLength(value) > limit || (options.nonempty && value.length === 0) || (options.allowNul === false && value.includes("\0"))) {
    throw new TypeError("Invalid or oversized string.");
  }
}

function validateAbsolutePath(filePath) {
  validateString(filePath, 4_096, {allowNul: false});

  if (!path.isAbsolute(filePath)) throw new TypeError("Command paths must be absolute.");
}

function validateEnvironmentName(name) {
  validateString(name, 128, {allowNul: false, nonempty: true});

  if (name.includes("=")) throw new TypeError("Invalid environment name.");
}

function parseInstant(value) {
  const match = typeof value === "string" && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);

  if (!match) throw new TypeError("Invalid receipt instant.");

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const daysInMonth = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const offset = match[8];

  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1] || Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59 || (offset !== "Z" && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4)) > 59))) {
    throw new TypeError("Invalid receipt instant.");
  }

  const instant = new Date(value);
  const normalizedInstant = instant.toISOString();

  if (normalizedInstant.length !== 24) throw new TypeError("Receipt instant is outside the supported range.");

  return normalizedInstant;
}

function parseStrictJson(content) {
  const source = typeof content === "string" ? content : new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(content);

  validateString(source, captureLimit);

  let position = 0;

  function skipWhitespace() {
    while (/^[\t\n\r ]$/.test(source[position] ?? "")) position += 1;
  }

  function parseString() {
    const start = position;

    position += 1;

    while (position < source.length) {
      const character = source[position++];

      if (character === "\\") {
        position += 1;
        continue;
      }

      if (character !== '"') continue;

      const value = JSON.parse(source.slice(start, position));

      validateString(value, captureLimit);
      return value;
    }

    throw new TypeError("Unterminated JSON string.");
  }

  function parseValue(depth = 0) {
    if (depth > 32) throw new TypeError("JSON nesting is too deep.");

    skipWhitespace();

    const character = source[position];

    if (character === '"') return parseString();

    if (character === "{" || character === "[") {
      const object = character === "{";
      const value = object ? {} : [];
      const keys = new Set();
      const closing = object ? "}" : "]";

      position += 1;
      skipWhitespace();

      if (source[position] === closing) {
        position += 1;
        return value;
      }

      while (position < source.length) {
        skipWhitespace();
        let key;

        if (object) {
          if (source[position] !== '"') throw new TypeError("Invalid JSON property.");

          key = parseString();
          skipWhitespace();

          if (keys.has(key) || source[position++] !== ":") throw new TypeError("Duplicate or invalid JSON property.");

          keys.add(key);
        }

        const member = parseValue(depth + 1);

        if (object) Object.defineProperty(value, key, {value: member, enumerable: true, configurable: true, writable: true});
        else value.push(member);

        skipWhitespace();

        const delimiter = source[position++];

        if (delimiter === closing) return value;
        if (delimiter !== ",") throw new TypeError("Invalid JSON delimiter.");
      }

      throw new TypeError("Unterminated JSON object.");
    }

    const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(source.slice(position));

    if (!token) throw new TypeError("Invalid JSON value.");

    position += token[0].length;

    const value = JSON.parse(token[0]);

    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("Non-finite JSON number.");

    return value;
  }

  const value = parseValue();

  skipWhitespace();

  if (position !== source.length) throw new TypeError("Extra JSON content.");

  return value;
}
