import { executeCommand } from "../../adapter-command/src/index.mjs";
import { getPreflightFailure, postDelivery } from "../../adapter-http/src/index.mjs";

import { parseHttpAcknowledgment, validateActionResult } from "./action-result.mjs";
import { createValidationError, validateResource } from "./validation.mjs";

/**
 * @typedef {"endpointAccepted" | "durablePublication" | "durableInput"} ReceiverBoundary
 * @typedef {{deliveryId: string, acceptanceBoundary: ReceiverBoundary, receiverId: string, receiptId: string, acceptedAt: string}} AcceptanceReceipt
 * @typedef {{firstOccurrenceId: string, lastOccurrenceId: string, representedCount: string, coalescedCount: string}} OccurrenceCoverage
 * @typedef {{
 *   format: "agent-schedules/delivery", instanceId: string, scheduleId: string, definitionGeneration: string,
 *   deliveryId: string, attemptId: string, attemptNumber: string, actionId: string, actionRevision: string,
 *   scheduledAt: string, firstScheduledAt: string, lastScheduledAt: string, representedCount: string,
 *   occurrenceCoverage: OccurrenceCoverage, destination: unknown, payload: unknown, acceptanceBoundary: ReceiverBoundary,
 *   firstAttemptAt: string, expiresAt: string | null, replaySafetyDeadlineAt: string | null, attemptDeadlineAt: string
 * }} DeliveryEnvelope
 * @typedef {{format: "agent-schedules/action-result", deliveryId: string, code?: string, message?: string} & (
 *   {outcome: "accepted", effect: "accepted", receipt: AcceptanceReceipt} |
 *   {outcome: "busy", effect: "none", receipt?: never} |
 *   {outcome: "uncertain", effect: "possible", receipt?: AcceptanceReceipt} |
 *   {outcome: "temporaryFailure" | "blocked" | "permanentRejection", effect: "none" | "possible", receipt?: AcceptanceReceipt}
 * )} ReceiverResult
 * @typedef {{attemptId: string, result: ReceiverResult}} HttpAcknowledgment
 * @typedef {{signal: AbortSignal, deadlineMs: number}} ActionContext
 * @typedef {(envelope: DeliveryEnvelope, context: ActionContext) => ReceiverResult | Promise<ReceiverResult>} Handler
 * @typedef {(context: ActionContext) => string | null | Promise<string | null>} CredentialProvider
 * @typedef {{ownerId: string, ownerEpoch: string, actionId: string, actionRevision: string, reason: "missingHandler" | "missingCredentialProvider"}} SkippedBinding
 * @typedef {{ownerId: string, ownerEpoch: string, skippedBindings: SkippedBinding[], skippedBindingCount: number}} BindingReport
 * @typedef {{handlers?: Record<string, Handler>, credentialProviders?: Record<string, CredentialProvider>, onSkippedBindingsChange?: (report: BindingReport) => void}} HostRegistrations
 */

/** @param {HostRegistrations} options */
export function snapshotRegistrations(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw createValidationError("INVALID_INPUT", "Host options must be an object.");
  }

  return Object.freeze({
    handlers: snapshotFunctions(options.handlers),
    credentialProviders: snapshotFunctions(options.credentialProviders),
  });
}

export function getMissingBinding(config, registrations) {
  if (config.kind === "handler" && !Object.hasOwn(registrations.handlers, config.name)) return "missingHandler";

  if (config.kind === "http" && config.credentialRef !== undefined
    && !Object.hasOwn(registrations.credentialProviders, config.credentialRef)) return "missingCredentialProvider";

  return null;
}

/** Keep the host promise observable until it really settles, even after the engine aborts this invocation. */
export async function executeAction(config, envelope, context, registrations) {
  if (config.kind === "command") return executeCommand(config, envelope, context);

  const execution = createExecution(envelope, context);
  const delivery = validateResource("DeliveryEnvelope", envelope);

  if (config.acceptanceBoundary !== delivery.acceptanceBoundary || getMissingBinding(config, registrations)) {
    return { outcome: "canceledBeforeInvocation", effect: "none", code: "ADMISSION_INVALIDATED" };
  }

  if (config.kind === "handler") return invokeHandler(registrations.handlers[config.name], delivery, execution);
  if (config.kind === "http") return invokeHttp(config, delivery, execution, registrations);

  throw createValidationError("CAPABILITY_UNSUPPORTED", "Unsupported action kind.");
}

function snapshotFunctions(functions = {}) {
  if (!functions || typeof functions !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(functions))) {
    throw createValidationError("INVALID_INPUT", "Host registrations must map IDs to functions.");
  }

  const snapshot = Object.create(null);

  for (const name of Reflect.ownKeys(functions)) {
    const descriptor = Object.getOwnPropertyDescriptor(functions, name);

    if (typeof name !== "string" || !descriptor.enumerable || typeof descriptor.value !== "function") {
      throw createValidationError("INVALID_INPUT", "Host registrations must map IDs to functions.");
    }

    validateResource("ID", name);
    snapshot[name] = descriptor.value;
  }

  return Object.freeze(snapshot);
}

function createExecution(envelope, context) {
  const deadlineAt = Date.parse(envelope.attemptDeadlineAt);
  const monotonicDeadlineAt = context.admittedMonotonicAt + context.attemptTimeoutMs;
  const replaySafetyDeadlineAt = context.replaySafetyDeadlineAt == null ? null : Date.parse(context.replaySafetyDeadlineAt);

  function remainingMs() {
    return Math.min(deadlineAt - context.now(), monotonicDeadlineAt - context.monotonicNow());
  }

  function getInterruption(beforeInvocation) {
    if (!(remainingMs() > 0)) return "ATTEMPT_DEADLINE";
    if (context.signal.aborted) return "ACTION_ABORTED";

    if (beforeInvocation && replaySafetyDeadlineAt !== null && context.now() >= replaySafetyDeadlineAt) {
      return "REPLAY_SAFETY_EXPIRED";
    }

    return null;
  }

  return {
    now: context.now, signal: context.signal, checkInvocation: context.checkInvocation,
    onTransmission: context.onTransmission, remainingMs, getInterruption,
  };
}

async function invokeHandler(handler, delivery, execution) {
  // The handler can mutate its copy without changing the identity checked on return.
  const envelope = structuredClone(delivery);
  const interruption = execution.getInterruption(true);

  if (interruption) return { outcome: "canceledBeforeInvocation", effect: "none", code: interruption };

  const startedAt = new Date(execution.now()).toISOString();

  try {
    const result = await handler(envelope, { signal: execution.signal, deadlineMs: execution.remainingMs() });
    const actionResult = validateActionResult(result, delivery);

    return buildEvidence(actionResult, startedAt, execution);
  } catch {
    return { outcome: "uncertain", effect: "possible", code: "HANDLER_RESULT_UNAVAILABLE", startedAt };
  }
}

async function invokeHttp(config, delivery, execution, registrations) {
  const body = Buffer.from(JSON.stringify(delivery));
  const interruption = execution.getInterruption(true);

  if (interruption) return getPreflightFailure(interruption);

  let token;

  if (config.credentialRef !== undefined) {
    const provider = registrations.credentialProviders[config.credentialRef];

    try {
      token = await provider({ signal: execution.signal, deadlineMs: execution.remainingMs() });
    } catch {
      return getPreflightFailure(execution.getInterruption(true) ?? "HTTP_CREDENTIAL_UNAVAILABLE");
    }

    const afterLookup = execution.getInterruption(true);

    if (afterLookup) return getPreflightFailure(afterLookup);

    if (typeof token !== "string" || token.length > 4_096 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
      return { outcome: "blocked", effect: "none", code: "HTTP_CREDENTIAL_INVALID" };
    }
  }

  const exchange = await postDelivery(config, body, token, execution);

  if (!exchange.response) return exchange;

  try {
    const actionResult = parseHttpAcknowledgment(exchange.response, delivery);

    // Never persist an echoed credential or replace an opaque receipt ID with invented evidence.
    if (token && actionResult.receipt && [actionResult.receipt.receiverId, actionResult.receipt.receiptId].some((value) => value.includes(token))) {
      throw new TypeError("A receipt must not contain credentials.");
    }

    return buildEvidence(actionResult, exchange.startedAt, execution);
  } catch {
    return { outcome: "uncertain", effect: "possible", code: "HTTP_INVALID_ACK", startedAt: exchange.startedAt };
  }
}

function buildEvidence(actionResult, startedAt, execution) {
  const interruption = execution.getInterruption(false);

  // Host exceptions and remote messages can contain credentials. Only keep locally generated diagnostics.
  return {
    outcome: interruption ? "uncertain" : actionResult.outcome,
    effect: interruption ? "possible" : actionResult.effect,
    code: interruption ?? (actionResult.outcome === "accepted" ? null : "RECEIVER_RESULT"),
    diagnostic: interruption ? "The invocation ended without a timely result." : null,
    receipt: actionResult.receipt ?? null,
    startedAt,
  };
}
