import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as timers from "node:timers/promises";
import * as url from "node:url";

import { createSqliteStore, openSqliteStore, storageFormat } from "../../storage-sqlite/src/index.mjs";

import { executeAction, snapshotRegistrations } from "./actions.mjs";
import { addTime, assertDeadline, assertFits, buildResult, buildStoreCleanupFailure, createError, createId, createPlan, getNow, stripInternal } from "./common.mjs";
import { startEngineSession } from "./engine.mjs";
import { buildActionBinding, executeMutation, mutationOperations, prepareDefinitions, replayReceipt, requireRecord, resolveAction } from "./management.mjs";
import { inspectSchedule as inspectScheduleState, observeAction, observeDelivery, observeEngine, observeSchedule, readPage } from "./observations.mjs";
import { listSelections } from "./recurrence.mjs";
import { operationSchemas, resourceSchemas, schemaDialect } from "./schema.mjs";
import { fingerprint, normalizeDefinition, normalizeSettings, parseJson, validateInput } from "./validation.mjs";

export { validateActionResult, parseHttpAcknowledgment } from "./action-result.mjs";
export { parseJson, validateResource } from "./validation.mjs";
export { operationSchemas, resourceSchemas } from "./schema.mjs";
export { buildCommandEnvelope } from "./engine.mjs";

const packageDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const sourceDirPath = path.resolve(packageDirPath, "../..");
const defaultScheduler = createScheduler();

export const execute = defaultScheduler.execute;
export const startEngine = defaultScheduler.startEngine;

/** Inject clocks, command effects, and faults for deterministic tests. Register receivers per run. */
export function createScheduler(options = {}) {
  const runtime = {
    clock: options.clock ?? { now: () => Date.now(), monotonicNow: () => performance.now() },
    adapter: options.adapter, random: options.random ?? Math.random,
    resolveZonedSelections: options.resolveZonedSelections, fault: options.fault,
    yield: () => timers.setImmediate(), wait: options.wait ?? ((milliseconds, signal) => timers.setTimeout(milliseconds, undefined, { signal })),
  };

  return {
    async execute(operation, input = {}, context = {}, hostOptions) {
      let store = null;
      let ownsStore = false;
      let instanceId = null;
      let normalizedInput = input;
      const startedAt = runtime.clock.monotonicNow();

      let result;

      try {
        try {
          result = await executeOperation();
        } catch (error) {
          result = buildResult(operation, normalizedInput, instanceId, getNow(runtime.clock), null, error);
        }
      } finally {
        if (ownsStore) {
          try { await store.close(); }
          catch { if (result?.ok) result = buildStoreCleanupFailure(result); }
        }
      }

      return result;

      async function executeOperation() {
        normalizedInput = validateInput(operation, input);
        const stepRuntime = operation === "stepEngine" ? createHostRuntime(runtime, hostOptions) : null;

        const budgetMs = context.deadlineMs ?? (operation === "stepEngine" ? 60000 : 30000);

        if (!Number.isSafeInteger(budgetMs) || budgetMs < 100 || budgetMs > 600000) throw createError("INVALID_INPUT", "The call budget must be 100-600000 milliseconds.");
        if (operation === "runEngine") throw createError("INVALID_INPUT", "Use startEngine for an unbounded foreground run.");

        const deadlineAt = startedAt + budgetMs;

        assertDeadline(runtime, deadlineAt);
        const now = getNow(runtime.clock);

        if (operation === "getBuild") return buildResult(operation, normalizedInput, null, now, getBuildData());
        if (operation === "generateId") return buildResult(operation, normalizedInput, null, now, { id: createId() });
        if (operation === "getSchema") {
          const operations = Object.fromEntries((normalizedInput.operations ?? Object.keys(operationSchemas)).map((name) => [name, operationSchemas[name]]));
          const data = { dialect: schemaDialect, operations, resources: resourceSchemas, storageDrivers: ["sqlite"], adapters: ["command", "http", "handler"] };

          assertFits(data);

          return buildResult(operation, normalizedInput, null, now, data);
        }
        if (operation === "createInstance") return await createInstanceOperation(normalizedInput, runtime, deadlineAt);

        const opened = await openContext(context, runtime);

        store = opened.store;
        ownsStore = opened.ownsStore;

        const instance = await store.getInstance();

        instanceId = instance.instanceId;
        assertDeadline(runtime, deadlineAt);

        if (mutationOperations.has(operation)) return await executeMutation(operation, normalizedInput, store, runtime, deadlineAt);
        if (operation === "stepEngine") {
          const maximumAttempts = normalizedInput.maxAttempts ?? 1;

          if (maximumAttempts > instance.settings.maxActiveAttempts) throw createError("INVALID_INPUT", "Step attempts exceed current instance concurrency.");

          const engine = await startEngineSession(store, stepRuntime, { maximumAttempts, deadlineAt, step: true });

          return await engine.completion;
        }

        const data = await executeRead(operation, normalizedInput, store, instance, runtime);
        assertDeadline(runtime, deadlineAt);

        const result = buildResult(operation, normalizedInput, instanceId, now, data);

        assertFits(result);

        return result;
      }
    },
    async startEngine(context, input = {}, hostOptions) {
      validateInput("runEngine", input);

      const hostRuntime = createHostRuntime(runtime, hostOptions);
      const opened = await openContext(context, runtime);

      try {
        return await startEngineSession(opened.store, hostRuntime, { onClose: opened.ownsStore ? () => opened.store.close() : null });
      } catch (error) {
        if (opened.ownsStore) {
          // Cleanup cannot replace the startup invocation's acquisition evidence.
          try { await opened.store.close(); } catch {}
        }

        throw error;
      }
    },
  };
}

function createHostRuntime(runtime, options = {}) {
  const registrations = snapshotRegistrations(options);

  if (options.onSkippedBindingsChange !== undefined && typeof options.onSkippedBindingsChange !== "function") {
    throw createError("INVALID_INPUT", "The binding change observer must be a function.");
  }

  return {
    ...runtime, registrations, onSkippedBindingsChange: options.onSkippedBindingsChange,
    adapter(config, envelope, context) {
      if (config.kind === "command" && runtime.adapter) return runtime.adapter(config, envelope, context);

      return executeAction(config, envelope, context, registrations);
    },
  };
}

async function executeRead(operation, input, store, instance, runtime) {
  const now = getNow(runtime.clock);

  if (operation === "getInstance") return stripInternal(instance);
  if (operation === "getEngineStatus") return observeEngine(store, now);
  if (operation.startsWith("list")) return readPage(store, operation, input, instance, now);
  if (operation === "getSchedule") return observeSchedule(store, await requireRecord(store, "schedules", input.scheduleId));
  if (operation === "inspectSchedule") return inspectScheduleState(store, input, await requireRecord(store, "schedules", input.scheduleId), now, runtime);
  if (operation === "getDelivery") return observeDelivery(await requireRecord(store, "deliveries", input.deliveryId));
  if (operation === "getAttempt") return stripInternal(await requireRecord(store, "attempts", input.attemptId));
  if (operation === "getAction") return observeAction(await resolveAction(input, store));
  if (operation === "previewSchedule") return previewDefinition(input, store, instance, runtime);
  if (operation === "getMutationStatus") {
    const receipt = await store.getReceipt(input.requestId);

    return { status: !receipt ? "absent" : receipt.tombstone ? "retired" : "retained", result: receipt?.result ?? null, tombstone: receipt?.tombstone ?? null, retainUntil: !receipt || receipt.tombstone ? null : receipt.retainUntil };
  }
  if (operation === "validateDefinitions") {
    const plan = createPlan(instance, await store.getCounters(), now);
    const prepared = await prepareDefinitions(input.document, store, instance, plan, runtime, { preview: true });
    const schedules = new Map(prepared.schedules.map((schedule) => [schedule.scheduleId, schedule]));
    const previews = [];

    for (const entry of input.document.operations) {
      const rebindPreview = prepared.rebindPreviews.get(entry.scheduleId);

      previews.push(rebindPreview ?? await previewDefinition({ definition: schedules.get(entry.scheduleId).definition, asOf: now }, store, instance, runtime));
    }

    const valid = previews.every((preview) => !preview.conflicts?.length);

    return { valid, operations: input.document.operations.map((entry) => ({ kind: entry.kind, scheduleId: entry.scheduleId })), previews };
  }

  throw createError("INVALID_INPUT", "Unsupported operation.");
}

async function previewDefinition(input, store, instance, runtime) {
  const asOf = input.asOf ?? getNow(runtime.clock);
  const action = await resolveAction(input.definition.action, store);
  const resolvedDefinition = normalizeDefinition(input.definition, { cutoffAt: asOf, action, settings: instance.settings });
  const selections = listSelections(resolvedDefinition, { instanceId: instance.instanceId, scheduleId: "preview", definitionGeneration: "1", cutoffAt: asOf, completedThrough: null, count: (input.count ?? 5) + 1, resolveZonedSelections: runtime.resolveZonedSelections });
  const occurrences = selections.slice(0, input.count ?? 5).map((selection) => ({
    scheduledAt: selection.scheduledAt, source: selection.source,
    localOffset: resolvedDefinition.time.kind === "calendar" ? Temporal.Instant.from(selection.scheduledAt).toZonedDateTimeISO(resolvedDefinition.time.timeZone).offset : "+00:00",
  }));

  return { asOf, resolvedDefinition, action: buildActionBinding(action), occurrences, exhausted: selections.length <= (input.count ?? 5), limits: instance.settings };
}

async function openContext(context, runtime) {
  if (context?.driver && typeof context.getInstance === "function") return { store: context, ownsStore: false };
  if (!context?.instanceManifestFilePath) throw createError("INSTANCE_REQUIRED", "Select an instance manifest explicitly.");
  if (!path.isAbsolute(context.instanceManifestFilePath)) throw createError("INVALID_INPUT", "The instance manifest path must be absolute.");

  let manifest;

  try { manifest = parseJson(fs.readFileSync(context.instanceManifestFilePath, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") throw createError("INSTANCE_NOT_FOUND", "The instance manifest does not exist.");

    throw error;
  }

  if (manifest.format !== "agent-schedules/instance" || manifest.storageFormat !== storageFormat) throw createError("FORMAT_UNSUPPORTED", "Unsupported instance manifest format.");
  if (manifest.initializing) throw createError("STORAGE_UNAVAILABLE", "Instance initialization is unfinished. Repeat its original create request.", {}, true);
  if (manifest.storage.driver !== "sqlite") throw createError("STORAGE_UNSUPPORTED", "This runtime supports SQLite storage only.");

  return { store: await openSqliteStore({ databaseFilePath: manifest.storage.options.databaseFilePath, instanceId: manifest.instanceId, historyId: manifest.historyId, fault: runtime.fault }), ownsStore: true };
}

async function createInstanceOperation(input, runtime, deadlineAt) {
  const now = getNow(runtime.clock);
  const intentFingerprint = fingerprint({ operation: "createInstance", input });
  const databaseFilePath = input.storage.options.databaseFilePath;

  if (input.manifestFilePath === databaseFilePath) throw createError("INVALID_INPUT", "Manifest and database paths must differ.");
  if ([input.manifestFilePath, databaseFilePath].some((filePath) => filePath.startsWith(`${sourceDirPath}${path.sep}`))) throw createError("INVALID_INPUT", "Instance state must be outside the installation directory.");

  fs.mkdirSync(path.dirname(input.manifestFilePath), { recursive: true, mode: 0o700 });

  let manifest;

  if (fs.existsSync(input.manifestFilePath)) {
    manifest = parseJson(fs.readFileSync(input.manifestFilePath, "utf8"));

    if (manifest.format !== "agent-schedules/instance" || manifest.storageFormat !== storageFormat) throw createError("FORMAT_UNSUPPORTED", "The existing manifest uses an unsupported format.");
    if (!manifest.initializing) {
      const store = await openSqliteStore({ databaseFilePath: manifest.storage.options.databaseFilePath, instanceId: manifest.instanceId });

      try {
        const receipt = await store.getReceipt(input.requestId);

        if (!receipt) throw createError("ALREADY_EXISTS", "The manifest already belongs to an initialized instance.");

        return replayReceipt(receipt, intentFingerprint, "createInstance", input, now);
      } finally { await store.close(); }
    }
    if (manifest.initializationFingerprint !== intentFingerprint) throw createError("ALREADY_EXISTS", "Another initialization owns the manifest path.");
  } else {
    if (fs.existsSync(databaseFilePath)) throw createError("ALREADY_EXISTS", "The database path already exists.");

    const candidateSettings = normalizeSettings(input.settings ?? {});

    addTime(now, candidateSettings.receiptRetentionMs);
    addTime(now, -candidateSettings.terminalHistoryRetentionMs);

    manifest = { format: "agent-schedules/instance", storageFormat, instanceId: input.instanceId, historyId: createId(), storage: input.storage, initializing: true, initializationFingerprint: intentFingerprint, initializedAt: now };
    assertDeadline(runtime, deadlineAt);
    writeExclusiveJson(input.manifestFilePath, manifest);
  }

  const settings = normalizeSettings(input.settings ?? {});

  addTime(manifest.initializedAt, settings.receiptRetentionMs);
  addTime(manifest.initializedAt, -settings.terminalHistoryRetentionMs);

  const instance = { instanceId: input.instanceId, storageFormat, storageDriver: "sqlite", createdAt: manifest.initializedAt, controlRevision: "1", settings, historyId: manifest.historyId, _cursorSecret: crypto.randomBytes(32).toString("hex") };
  const result = buildResult("createInstance", input, input.instanceId, manifest.initializedAt, stripInternal(instance), null, manifest.initializedAt);
  const initialReceipt = { requestId: input.requestId, position: "1", operation: "createInstance", intentFingerprint, resourceIds: [input.instanceId], recordedAt: manifest.initializedAt, retainUntil: addTime(manifest.initializedAt, settings.receiptRetentionMs), result, tombstone: null };
  const stagingFilePath = `${databaseFilePath}.initializing-${intentFingerprint.slice(0, 24)}`;

  let store;
  const initializationFault = (boundary) => {
    runtime.fault?.(boundary);

    if (boundary === "initialization:beforeWrite" || boundary === "initialization:beforeCommit") assertDeadline(runtime, deadlineAt);
  };

  assertDeadline(runtime, deadlineAt);

  if (fs.existsSync(databaseFilePath)) {
    store = await openSqliteStore({ databaseFilePath, instanceId: input.instanceId, historyId: manifest.historyId });
  } else {
    if (fs.existsSync(stagingFilePath)) {
      try {
        store = await openSqliteStore({ databaseFilePath: stagingFilePath, instanceId: input.instanceId, historyId: manifest.historyId });
      } catch (error) {
        if (error.code !== "FORMAT_UNSUPPORTED") throw error;

        // Only the exact manifest-owned initialization may reuse an empty staging schema.
        store = await createSqliteStore({ databaseFilePath: stagingFilePath, instance, initialReceipt, fault: initializationFault, resumeEmpty: true });
      }
    } else {
      store = await createSqliteStore({ databaseFilePath: stagingFilePath, instance, initialReceipt, fault: initializationFault });
    }
  }

  try {
    const receipt = await store.getReceipt(input.requestId);

    await store.close();

    if (!receipt || receipt.intentFingerprint !== intentFingerprint) throw createError("INSTANCE_MISMATCH", "Initialization receipt does not match this request.");
    if (!fs.existsSync(databaseFilePath)) {
      fs.linkSync(stagingFilePath, databaseFilePath);
      fs.unlinkSync(stagingFilePath);
    }

    const readyManifest = { format: manifest.format, storageFormat, instanceId: manifest.instanceId, historyId: manifest.historyId, storage: manifest.storage };
    const temporaryManifestFilePath = `${input.manifestFilePath}.${createId()}.tmp`;

    writeExclusiveJson(temporaryManifestFilePath, readyManifest);
    fs.renameSync(temporaryManifestFilePath, input.manifestFilePath);
    syncDirectory(path.dirname(input.manifestFilePath));
    syncDirectory(path.dirname(databaseFilePath));

    return receipt.result;
  } catch (error) {
    await store.close().catch(() => {});
    throw createError("STORAGE_UNAVAILABLE", "Initialization commit exists but publication did not finish. Repeat the exact create request.", { statusQuery: { operation: "getMutationStatus", input: { requestId: input.requestId } } }, true, "unknown");
  }
}

function writeExclusiveJson(filePath, value) {
  const fileHandle = fs.openSync(filePath, "wx", 0o600);

  try { fs.writeFileSync(fileHandle, `${JSON.stringify(value)}\n`); fs.fsyncSync(fileHandle); }
  finally { fs.closeSync(fileHandle); }

  syncDirectory(path.dirname(filePath));
}

function syncDirectory(dirPath) {
  const dirHandle = fs.openSync(dirPath, "r");

  try { fs.fsyncSync(dirHandle); }
  finally { fs.closeSync(dirHandle); }
}

function getBuildData() {
  let metadata = { sourceCommit: null, dirty: true, contractDigest: null };
  const metadataFilePath = path.join(path.dirname(url.fileURLToPath(import.meta.url)), "build-info.json");

  if (fs.existsSync(metadataFilePath)) metadata = JSON.parse(fs.readFileSync(metadataFilePath, "utf8"));
  else {
    try {
      metadata.sourceCommit = childProcess.execFileSync("git", ["rev-parse", "HEAD"], { cwd: sourceDirPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      metadata.dirty = Boolean(childProcess.execFileSync("git", ["status", "--porcelain"], { cwd: sourceDirPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
      metadata.contractDigest = crypto.createHash("sha256").update(["specification", "interface", "architecture", "acceptance"].map((name) => fs.readFileSync(path.join(sourceDirPath, "docs/spec", `${name}.md`))).reduce((content, next) => Buffer.concat([content, next]), Buffer.alloc(0))).digest("hex");
    } catch {}
  }

  const database = new sqlite.DatabaseSync(":memory:");
  const sqliteVersion = database.prepare("SELECT sqlite_version() AS version").get().version;

  database.close();

  return { sourceCommit: metadata.sourceCommit, dirty: metadata.dirty, contractDigest: metadata.contractDigest, storageFormats: [storageFormat], adapters: ["command", "http", "handler"], runtime: { nodeVersion: process.version, sqliteVersion, temporalAvailable: typeof Temporal !== "undefined" }, timeZoneDataVersion: process.versions.tz ?? null };
}

export const getBuild = (input, context) => execute("getBuild", input, context);
export const getSchema = (input, context) => execute("getSchema", input, context);
export const generateId = (input, context) => execute("generateId", input, context);
export const createInstance = (input, context) => execute("createInstance", input, context);
export const getInstance = (input, context) => execute("getInstance", input, context);
export const updateInstanceSettings = (input, context) => execute("updateInstanceSettings", input, context);
export const createAction = (input, context) => execute("createAction", input, context);
export const updateAction = (input, context) => execute("updateAction", input, context);
export const getAction = (input, context) => execute("getAction", input, context);
export const listActions = (input, context) => execute("listActions", input, context);
export const createSchedule = (input, context) => execute("createSchedule", input, context);
export const updateSchedule = (input, context) => execute("updateSchedule", input, context);
export const updateScheduleMetadata = (input, context) => execute("updateScheduleMetadata", input, context);
export const pauseSchedule = (input, context) => execute("pauseSchedule", input, context);
export const resumeSchedule = (input, context) => execute("resumeSchedule", input, context);
export const cancelSchedule = (input, context) => execute("cancelSchedule", input, context);
export const getSchedule = (input, context) => execute("getSchedule", input, context);
export const listSchedules = (input, context) => execute("listSchedules", input, context);
export const previewSchedule = (input, context) => execute("previewSchedule", input, context);
export const inspectSchedule = (input, context) => execute("inspectSchedule", input, context);
export const getDelivery = (input, context) => execute("getDelivery", input, context);
export const listDeliveries = (input, context) => execute("listDeliveries", input, context);
export const signalDeliveryReady = (input, context) => execute("signalDeliveryReady", input, context);
export const retryDelivery = (input, context) => execute("retryDelivery", input, context);
export const getAttempt = (input, context) => execute("getAttempt", input, context);
export const listAttempts = (input, context) => execute("listAttempts", input, context);
export const getMutationStatus = (input, context) => execute("getMutationStatus", input, context);
export const getEngineStatus = (input, context) => execute("getEngineStatus", input, context);
export const stepEngine = (input, context, options) => execute("stepEngine", input, context, options);
export const validateDefinitions = (input, context) => execute("validateDefinitions", input, context);
export const applyDefinitions = (input, context) => execute("applyDefinitions", input, context);
export const pruneHistory = (input, context) => execute("pruneHistory", input, context);
