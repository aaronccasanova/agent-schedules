import * as crypto from "node:crypto";

export const unresolvedStates = ["waiting", "inFlight", "retrying", "blocked", "held"];
export const deliveryStates = [...unresolvedStates, "accepted", "expired", "failed", "canceled"];
export const resultLimit = 1048576;

export function createError(code, message, details = {}, retryable = false, outcome = "noEffect") {
  return Object.assign(new Error(message), { code, details, retryable, outcome });
}

export function buildResult(operation, input, instanceId, now, data = null, error = null, recordedAt = null) {
  return {
    format: "agent-schedules/result", operation, instanceId, requestId: operation === "getMutationStatus" ? null : (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input?.requestId ?? "") ? input.requestId : null),
    ok: !error, data: error ? null : data,
    error: error ? { code: error.code ?? "INTERNAL_ERROR", message: error.code ? String(error.message).slice(0, 1024) : "Operation failed.", retryable: error.retryable ?? false, outcome: error.outcome ?? "noEffect", details: error.details ?? {} } : null,
    replayed: false, recordedAt, observedAt: now,
  };
}

export function stripInternal(value) {
  if (Array.isArray(value)) return value.map(stripInternal);
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith("_")));
}

export function addTime(instant, durationMs) {
  const milliseconds = Date.parse(instant) + durationMs;

  if (!Number.isSafeInteger(milliseconds) || milliseconds < -62167219200000 || milliseconds > 253402300799999) throw createError("INVALID_INPUT", "Computed instant exceeds the four-digit-year domain.");

  return new Date(milliseconds).toISOString();
}

export function increment(value) { return (BigInt(value) + 1n).toString(); }

export function getNow(clock) { return new Date(clock.now()).toISOString(); }

export function createPlan(instance, counters, now) {
  return {
    now,
    expectations: [{ collection: "instance", token: instance._token }, { collection: "counters", token: counters._token }],
    counters: { ...counters }, changes: {}, removals: [],
  };
}

export function addExpectation(plan, collection, id, record) {
  if (plan.expectations.some((expectation) => expectation.collection === collection && expectation.id === id)) return;

  plan.expectations.push({ collection, id, token: record?._token ?? null });
}

export function addChange(plan, collection, record) {
  (plan.changes[collection] ??= []).push(record);

  return record;
}

export function nextPosition(plan, collection) {
  const position = increment(plan.counters[collection] ?? "0");

  plan.counters[collection] = position;

  return position;
}

export function createId() { return crypto.randomUUID(); }

export function assertRevision(expected, current) {
  if (expected !== current) throw createError("REVISION_CONFLICT", "The resource revision has changed.", { expected, current });
}

export function assertFits(value) {
  if (Buffer.byteLength(JSON.stringify(value)) > resultLimit) throw createError("LIMIT_EXCEEDED", "The complete response exceeds the byte limit.");
}

export function assertDeadline(runtime, deadlineAt) {
  if (runtime.clock.monotonicNow() < deadlineAt) return;

  throw createError("DEADLINE_EXCEEDED", "Operation exceeded its bounded call budget before commit.", {}, true);
}
