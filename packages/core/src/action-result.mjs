import { limits } from "./schema.mjs";
import { parseJson, validateResource } from "./validation.mjs";

export function parseActionResult(content, envelope) {
  const actionResult = parseJson(decodeResponse(content, limits.actionResultBytes));

  return validateActionResult(actionResult, envelope);
}

export function validateActionResult(value, envelope) {
  const schema = envelope.acceptanceBoundary === "commandCompleted" ? "ActionResult" : "ReceiverResult";
  const actionResult = validateResource(schema, value, { normalize: true });

  return checkIdentity(actionResult, envelope);
}

export function parseHttpAcknowledgment(content, envelope) {
  const acknowledgment = validateResource("HttpAcknowledgment", parseJson(decodeResponse(content, limits.httpAcknowledgmentBytes)), { normalize: true });

  if (acknowledgment.attemptId !== envelope.attemptId) throw new TypeError("Acknowledgment belongs to another attempt.");

  return checkIdentity(acknowledgment.result, envelope);
}

function decodeResponse(content, maximumBytes) {
  if (Buffer.byteLength(content) > maximumBytes) throw new TypeError("Response exceeds its byte limit.");

  if (typeof content === "string") return content;

  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
}

function checkIdentity(actionResult, envelope) {
  if (actionResult.deliveryId !== envelope.deliveryId) throw new TypeError("Result belongs to another delivery.");

  if (actionResult.receipt && (actionResult.receipt.deliveryId !== envelope.deliveryId
    || actionResult.receipt.acceptanceBoundary !== envelope.acceptanceBoundary)) {
    throw new TypeError("Receipt does not match the delivery and acceptance boundary.");
  }

  return actionResult;
}
