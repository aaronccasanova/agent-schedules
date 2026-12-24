#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";

import { buildResult } from "../../core/src/common.mjs";
import { execute, parseJson, startEngine } from "../../core/src/index.mjs";

const commands = {
  build: "getBuild", schema: "getSchema", id: "generateId",
  "instance create": "createInstance", "instance get": "getInstance", "instance configure": "updateInstanceSettings",
  "action create": "createAction", "action update": "updateAction", "action get": "getAction", "action list": "listActions",
  "schedule create": "createSchedule", "schedule update": "updateSchedule", "schedule metadata": "updateScheduleMetadata",
  "schedule pause": "pauseSchedule", "schedule resume": "resumeSchedule", "schedule cancel": "cancelSchedule",
  "schedule get": "getSchedule", "schedule list": "listSchedules", "schedule preview": "previewSchedule", "schedule inspect": "inspectSchedule",
  "delivery get": "getDelivery", "delivery list": "listDeliveries", "delivery retry": "retryDelivery", "delivery ready": "signalDeliveryReady",
  "attempt get": "getAttempt", "attempt list": "listAttempts", "mutation status": "getMutationStatus",
  "engine status": "getEngineStatus", "engine step": "stepEngine", "engine run": "runEngine",
  "definitions validate": "validateDefinitions", "definitions apply": "applyDefinitions", "history prune": "pruneHistory",
};

export async function main(arguments_ = process.argv.slice(2)) {
  let operation = "unknown";

  try {
    if (arguments_.includes("--help") || !arguments_.length) {
      process.stdout.write(`${renderHelp()}\n`);
      return 0;
    }

    const parsed = parseArguments(arguments_);

    operation = commands[parsed.command];

    if (!operation) throw createInputError("Unknown command. Use --help for the complete operation list.");

    const input = parsed.input === undefined ? {} : parseJson(readInput(parsed.input));
    const context = { instanceManifestFilePath: parsed.instance ?? process.env.AGENT_SCHEDULES_INSTANCE };

    if (parsed.deadlineMs !== undefined) context.deadlineMs = Number(parsed.deadlineMs);

    if (parsed.credentialProviders && !["stepEngine", "runEngine"].includes(operation)) throw createInputError("Credential files require an engine run or step.");

    const hostOptions = {
      credentialProviders: parsed.credentialProviders,
      onSkippedBindingsChange: (report) => process.stderr.write(JSON.stringify(report) + "\n"),
    };

    if (operation !== "runEngine") {
      const result = await execute(operation, input, context, hostOptions);

      writeResult(result);

      return getExitCode(result);
    }

    const engine = await startEngine(context, input, hostOptions);
    let signalCode = null;
    const stopForInterrupt = () => { signalCode ??= 130; void engine.stop(); };
    const stopForTermination = () => { signalCode ??= 143; void engine.stop(); };

    process.on("SIGINT", stopForInterrupt);
    process.on("SIGTERM", stopForTermination);
    writeResult(engine.started);

    try {
      const result = await engine.completion;

      writeResult(result);

      return signalCode ?? getExitCode(result);
    } finally {
      process.off("SIGINT", stopForInterrupt);
      process.off("SIGTERM", stopForTermination);
    }
  } catch (error) {
    const result = buildResult(operation, {}, null, new Date().toISOString(), null, error);

    writeResult(result);

    return getExitCode(result);
  }
}

export function getExitCode(result) {
  if (result.ok) return 0;
  if (result.error.outcome === "unknown" || result.error.code === "INTERNAL_ERROR") return 5;
  if (result.error.retryable) return 3;
  if (["NOT_FOUND", "ALREADY_EXISTS", "SCHEDULE_CANCELED", "REVISION_CONFLICT", "REQUEST_CONFLICT", "REQUEST_RETIRED", "HISTORY_RETIRED", "DELIVERY_STATE_CONFLICT", "DELIVERY_EXPIRED", "RETRY_BUDGET_EXHAUSTED", "UNSAFE_RETRY", "CAPACITY_EXCEEDED"].includes(result.error.code)) return 4;

  return 2;
}

function parseArguments(arguments_) {
  const parsed = {};
  const commandParts = [];
  const names = { "--input": "input", "--instance": "instance", "--deadline-ms": "deadlineMs" };

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];

    if (!argument.startsWith("--")) {
      commandParts.push(argument);
      continue;
    }

    if (argument === "--credential-file") {
      const mapping = arguments_[++index] ?? "";
      const separator = mapping.indexOf("=");
      const reference = mapping.slice(0, separator);
      const filePath = mapping.slice(separator + 1);

      parsed.credentialProviders ??= Object.create(null);

      if (separator <= 0 || !path.isAbsolute(filePath) || Object.hasOwn(parsed.credentialProviders, reference)) {
        throw createInputError("Use a unique credential reference and an absolute file path.");
      }

      parsed.credentialProviders[reference] = () => readCredential(filePath);
      continue;
    }

    const name = names[argument];

    if (!name || parsed[name] !== undefined || index + 1 >= arguments_.length) throw createInputError("Unknown, repeated, or incomplete flag.");

    parsed[name] = arguments_[++index];
  }

  parsed.command = commandParts.join(" ");

  return parsed;
}

async function readCredential(filePath) {
  let handle;

  try {
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);

    if (!(await handle.stat()).isFile()) return null;

    // Allow a full token and CRLF, then probe one more byte to reject a truncated prefix.
    const content = Buffer.alloc(4_096 + 2 + 1);
    let size = 0;

    while (size < content.length) {
      const read = await handle.read(content, size, content.length - size, null);

      if (!read.bytesRead) break;

      size += read.bytesRead;
    }

    if (size === content.length) return null;

    return content.subarray(0, size).toString("utf8").replace(/\r?\n$/, "");
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

function readInput(input) {
  if (input !== "-" && !input.startsWith("@")) return input;
  if (input !== "-" && !path.isAbsolute(input.slice(1))) throw createInputError("An input-file reference must use an absolute path.");

  let fileHandle = null;

  try {
    fileHandle = input === "-" ? 0 : fs.openSync(input.slice(1), "r");

    const content = Buffer.alloc(1048577);
    let bytesRead = 0;

    while (bytesRead < content.length) {
      const count = fs.readSync(fileHandle, content, bytesRead, content.length - bytesRead, null);

      if (count === 0) break;

      bytesRead += count;
    }

    if (bytesRead > 1048576) throw Object.assign(new Error("Input exceeds the 1 MiB byte limit."), { code: "LIMIT_EXCEEDED", outcome: "noEffect" });

    try { return new TextDecoder("utf-8", { fatal: true }).decode(content.subarray(0, bytesRead)); }
    catch { throw createInputError("Input must contain valid UTF-8."); }
  } catch (error) {
    if (["INVALID_INPUT", "LIMIT_EXCEEDED"].includes(error.code)) throw error;

    throw createInputError("The selected input could not be read.");
  } finally {
    if (fileHandle !== null && fileHandle !== 0) {
      try { fs.closeSync(fileHandle); }
      catch { throw createInputError("The input file could not be closed."); }
    }
  }
}

function writeResult(result) { process.stdout.write(`${JSON.stringify(result)}\n`); }

function renderHelp() {
  return [
    "Agent Schedules", "", "Usage: agent-schedules <command> [--instance /absolute/manifest.json] [--input JSON|@/absolute/input.json|-] [--deadline-ms N]", "",
    ...Object.entries(commands).map(([command, operation]) => `  ${command.padEnd(23)} ${operation}`), "",
    "Engine run and step accept repeatable --credential-file ref=/absolute/path for HTTP bearer tokens.",
    "Every command accepts its full typed input through --input. Use schema to inspect JSON Schema 2020-12 inputs and results.",
    "Instance selection: --instance, then AGENT_SCHEDULES_INSTANCE. Mutations require requestId. No shell profiles or services are installed.",
  ].join("\n");
}

function createInputError(message) { return Object.assign(new Error(message), { code: "INVALID_INPUT", outcome: "noEffect" }); }

if (process.argv[1] && fs.realpathSync(process.argv[1]) === url.fileURLToPath(import.meta.url)) process.exitCode = await main();
