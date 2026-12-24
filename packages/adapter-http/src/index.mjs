import * as http from "node:http";
import * as https from "node:https";

import { parseHttpEndpoint } from "./endpoint.mjs";

const responseBytesMax = 8_192;
const certificateErrors = new Set([
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** Open one fresh connection. No request bytes are queued until authentication and the last admission check. */
export function postDelivery(config, body, token, context) {
  const endpoint = parseHttpEndpoint(config);
  const client = endpoint.protocol === "https:" ? https : http;
  const headers = { "content-type": "application/json", "content-length": body.length, connection: "close" };

  if (token !== undefined) headers.authorization = `Bearer ${token}`;

  return new Promise((resolve) => {
    let startedAt = null;
    let finished = false;
    let request;
    let timer;

    if (checkInterruption()) return;

    context.signal.addEventListener("abort", checkInterruption, { once: true });
    timer = setTimeout(checkInterruption, Math.min(Math.ceil(context.remainingMs()), 2_147_483_647));

    try {
      request = client.request(endpoint, {
        method: "POST", agent: false, rejectUnauthorized: true, headers, maxHeaderSize: responseBytesMax,
      });
    } catch {
      finish({ outcome: "blocked", effect: "none", code: "HTTP_CONFIG_INVALID" });
      return;
    }

    request.once("socket", (socket) => {
      socket.once(client === https ? "secureConnect" : "connect", send);
    });
    request.once("response", receiveResponse);
    request.on("error", handleError);
    request.once("close", () => {
      if (!finished) handleError();
    });

    async function send() {
      try {
        if (checkInterruption()) return;

        if (context.checkInvocation && !await context.checkInvocation()) {
          finish({ outcome: "canceledBeforeInvocation", effect: "none", code: "ADMISSION_INVALIDATED" });
          return;
        }

        if (checkInterruption()) return;

        startedAt = new Date(context.now()).toISOString();
        request.end(body);
      } catch (error) {
        handleError(error);
      }
    }

    function receiveResponse(response) {
      response.on("error", loseAcknowledgment);

      if (startedAt === null || response.statusCode !== 200 || Number(response.headers["content-length"]) > responseBytesMax
        || (response.headers["content-encoding"] ?? "identity") !== "identity"
        || (response.headers["content-type"] && !/^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i.test(response.headers["content-type"]))) {
        return loseAcknowledgment();
      }

      const chunks = [];
      let size = 0;

      response.on("data", (chunk) => {
        if (finished) return;

        size += chunk.length;

        if (size > responseBytesMax) return loseAcknowledgment();

        chunks.push(chunk);
      });
      response.once("end", () => {
        if (!response.complete) return loseAcknowledgment();

        finish({ response: Buffer.concat(chunks) });
      });
    }

    function handleError(error) {
      if (startedAt !== null) return loseAcknowledgment();

      if (request.socket?.authorizationError || certificateErrors.has(error?.code)) {
        return finish({ outcome: "blocked", effect: "none", code: "HTTP_TLS_UNTRUSTED" });
      }

      finish({ outcome: "temporaryFailure", effect: "none", code: "HTTP_CONNECTION_FAILED" });
    }

    function loseAcknowledgment() {
      finish({ outcome: "uncertain", effect: "possible", code: "HTTP_ACK_UNAVAILABLE" });
    }

    function checkInterruption() {
      if (finished) return true;

      const code = context.getInterruption(startedAt === null);

      if (!code) return false;

      if (startedAt !== null) finish({ outcome: "uncertain", effect: "possible", code });
      else finish({ outcome: "canceledBeforeInvocation", effect: "none", code });

      return true;
    }

    function finish(evidence) {
      if (finished) return;

      finished = true;
      clearTimeout(timer);
      context.signal.removeEventListener("abort", checkInterruption);
      request?.destroy();
      resolve({ ...evidence, startedAt });
    }
  });
}
