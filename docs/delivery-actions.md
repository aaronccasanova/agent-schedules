# Connect a delivery receiver

Choose where responsibility for the work passes to the receiver. A one-time reminder stops retrying once the engine accepts it. If the receiver still needs a live client to save it, choose a boundary that survives a disconnect.

| Boundary | What the receiver promises |
| --- | --- |
| `commandCompleted` | A command completed successfully under its configured result mode. Only commands can select this boundary. |
| `endpointAccepted` | The endpoint acknowledged intake. Further processing depends on its own contract. |
| `durablePublication` | The publisher committed a recoverable event and can serve it again during the stated retention period. |
| `durableInput` | The intended receiver durably saved attributable input and took responsibility for the supported activation behavior. |

The last three require a matching receipt. None proves task completion. Agent Inbox can submit another notice while mail remains unread. Agent Schedules ends automatic attempts for an accepted delivery.

## Register a handler

Use the [action and schedule commands](usage.md) or library. For example, pass this input to `createAction`.

```json
{
  "requestId": "create-reminders",
  "actionId": "reminders",
  "config": {
    "kind": "handler",
    "name": "saveReminder",
    "acceptanceBoundary": "durableInput",
    "targetResolution": "logical",
    "replaySafety": { "mode": "deduplicated", "horizonMs": 604800000 }
  }
}
```

Set the schedule's `action` to `{"actionId":"reminders","actionRevision":"1"}`. Use its `destination` and `payload` for routing and content. Pin a new revision and explicitly rebind if you change the recipient, acceptance promise, replay safety, or meaning of a name or endpoint.

The embedding application supplies the implementation. Here `reminderStore` and `credentials` belong to that application.

```js
const options = {
  handlers: {
    async saveReminder(envelope, { signal, deadlineMs }) {
      const receipt = await reminderStore.saveOnce(envelope, { signal, deadlineMs });

      return {
        format: "agent-schedules/action-result",
        deliveryId: envelope.deliveryId,
        outcome: "accepted",
        effect: "accepted",
        receipt,
      };
    },
  },
  credentialProviders: {
    publisher: ({ signal, deadlineMs }) => credentials.readToken("publisher", { signal, deadlineMs }),
  },
  onSkippedBindingsChange(report) {
    console.error(JSON.stringify(report));
  },
};

const engine = await startEngine(context, {}, options);
```

For a bounded step use `stepEngine(input, context, options)` or `execute("stepEngine", input, context, options)`. Each run or step snapshots the two function maps. Commands and HTTP stay available. The stock CLI never loads handler modules.

Check `engine.started.data.skippedBindings` and engine status. A `missingHandler` or `missingCredentialProvider` skips admission for that owner without spending an attempt. The change observer lets a supervisor decide whether to stop. Start a capable owner to continue. A durable `blocked` result requires repair and explicit retry instead.

`deadlineMs` is the remaining time in milliseconds when called. Honor the abort signal, avoid blocking the event loop, and return or reject promptly. A timed-out function can keep running and overlap a retry. Throwing after possible invocation is uncertain. Return a structured refusal when you know nothing was submitted.

## Send a POST

To use the built-in HTTP action, substitute this configuration when creating a separate action.

```json
{
  "kind": "http",
  "url": "https://receiver.example/publications",
  "credentialRef": "publisher",
  "acceptanceBoundary": "durablePublication",
  "targetResolution": "exact",
  "replaySafety": { "mode": "deduplicated", "horizonMs": 604800000 }
}
```

Only trusted operators should configure endpoints. HTTPS verifies the server certificate. Use an absolute URL up to 2,048 printable ASCII characters with no spaces, backslashes, user information, query, fragment, or port zero. Keep secrets out of the entire URL, including the path. For local testing, `allowInsecureLoopback: true` permits plain HTTP only at literal `127.0.0.1` or `[::1]`. Use test credentials there.

The engine opens a fresh connection per attempt and sends one JSON POST after the connection and any TLS authentication succeed. It follows no redirects and performs no transport retries. A single attempt budget covers token lookup, connection, transmission, and acknowledgment. The request body is at most 131,072 bytes. Return HTTP 200 with one complete, uncompressed UTF-8 JSON acknowledgment of at most 8,192 bytes. The header limit is also 8,192 bytes. Use `Content-Type: application/json`.

### Credentials and repair

Omit `credentialRef` for an unauthenticated request. Otherwise the matching provider runs on every attempt. Return a bearer token of 1-4,096 ASCII characters using letters, digits, `-`, `.`, `_`, `~`, `+`, or `/`, with optional trailing `=` padding. The action adds the `Bearer` prefix. Scope tokens to the intended receiver. Return `null` for a configuration error. Throw for a transient lookup failure.

For CLI engines, bind an absolute file path for each reference. Repeat the flag for multiple bindings. The file can end immediately after the token or with one LF or CRLF line ending. Spaces, tabs, a lone CR, and extra lines are invalid. This allowance applies only to CLI files. A host provider must return the token itself.

```sh
agent-schedules engine run --instance /absolute/state/instance.json --credential-file publisher=/absolute/credentials/publisher
```

Rotate credentials by writing a replacement file with restrictive permissions in the same protected directory, closing it, and atomically renaming it over the original. The next attempt reads the new value. Changing the authenticated recipient or the meaning of the endpoint requires a new binding.

A missing or invalid file, an invalid token from a provider, or a certificate verification failure blocks the delivery before transmission. After repair, inspect `getDelivery` and call `retryDelivery` with its ID, current `expectedDeliveryRevision`, and a fresh request ID. The normal deadline, replay, and budget gates still apply. A refused connection or transient lookup failure uses backoff. Once transmission may have started, even a non-200 status leaves the effect uncertain without a trustworthy result.

## Correlate results and preserve evidence

Commands receive the existing `CommandEnvelope` on stdin. HTTP and handlers receive `DeliveryEnvelope` with format `agent-schedules/delivery`. See [the interface](spec/interface.md) and `getSchema` for the closed shapes. Validate incoming JSON with `parseJson` and `validateResource("DeliveryEnvelope", value)`. Authenticate the sender separately and enforce the intended destination. IDs correlate evidence and convey no authorization.

Use `(instanceId, deliveryId)` as the receiver's deduplication key. Keep the original receipt with the committed work for the declared horizon measured from `firstAttemptAt`. For a retry after a lost response, return the original receipt inside a response for the **current** attempt. This example acknowledges the second attempt with the original receipt.

```json
{
  "attemptId": "attempt-2",
  "result": {
    "format": "agent-schedules/action-result",
    "deliveryId": "delivery-7",
    "outcome": "accepted",
    "effect": "accepted",
    "receipt": {
      "deliveryId": "delivery-7",
      "acceptanceBoundary": "durablePublication",
      "receiverId": "reminders",
      "receiptId": "publication-42",
      "acceptedAt": "2026-12-23T09:00:00.000Z"
    }
  }
}
```

A handler returns the inner `result` directly. Use `validateActionResult(value, envelope)` or `parseHttpAcknowledgment(content, envelope)` to check a result against an invocation. Keep identifiers opaque and secret-free. HTTP rejects receipts that echo the bearer token. Handler and HTTP diagnostics omit receiver-supplied codes and messages. Keep any sensitive reconciliation details in the receiver.

- Return `busy` with effect `none` only for an explicit refusal before submission. A returning receiver can request early retry with `signalDeliveryReady` for that delivery and attempt. A wake alone leaves backoff intact.
- Use `temporaryFailure` with effect `none` or `possible` for a transient failure. Replay policy and cumulative evidence decide whether to retry.
- Use `blocked` for a configuration fault and `permanentRejection` to end automatic attempts. Preserve the actual effect evidence.
- Use `uncertain` with effect `possible` after a possible submission with no trustworthy result. A later refusal cannot undo earlier uncertainty.

When changing commit pins, update receipt-mode scripts and result consumers to the new spelling `temporaryFailure`. The former spelling is invalid. Exit mode keeps ignoring stdout. A nonzero exit alone cannot prove that nothing happened.

## Diagnose an attempt

Pass the delivery's `lastAttemptId` as `attemptId` to `getAttempt` or `attempt get`. When `diagnostic` is empty, these common `code` values can help. Check `outcome`, `effect`, and the current delivery before deciding whether to retry. A no-effect result describes only that attempt.

| Code | What to check |
| --- | --- |
| `HTTP_CREDENTIAL_INVALID` | Check the configured file or provider and token format. Repair the credential, then explicitly retry the blocked delivery. |
| `HTTP_TLS_UNTRUSTED` | Verify the endpoint hostname, certificate chain, and trust settings. Repair TLS before retrying. |
| `HTTP_CREDENTIAL_UNAVAILABLE`, `HTTP_CONNECTION_FAILED` | Lookup or connection failed before transmission. Check provider or endpoint availability and let the engine handle backoff. |
| `HTTP_ACK_UNAVAILABLE` | The connection closed, the status wasn't 200, or the response couldn't be read within the protocol limits. Check the receiver's records even for a redirect or 503. |
| `HTTP_INVALID_ACK` | The response body failed validation. Check JSON, the current attempt ID, delivery ID, outcome spelling, and receipt boundary. |
| `HANDLER_RESULT_UNAVAILABLE` | The handler threw or returned no valid result. Check its logs and durable records for this delivery. |
| `COMMAND_INVALID_RESULT` | A receipt-mode command exited successfully without a valid result. Check stdout for one complete result using the current vocabulary. |
| `RECEIVER_RESULT` | HTTP or a handler returned a valid nonacceptance result. Read `outcome` and `effect` to decide whether the delivery needs repair, reconciliation, or normal backoff. Only `busy` can qualify for readiness. |

For an uncertain attempt, reconcile by `(instanceId, deliveryId)` before authorizing a possible duplicate. Fixing an acknowledgment doesn't undo a submission.

## Recover publications

For durable publication, recover accepted publications from the publisher's retained history on reconnect or cursor loss. Reconcile outstanding deliveries, deduplicate overlap with live events, and report gaps beyond retention. Querying pending deliveries alone misses already accepted work. An in-memory event or a live subscription cannot satisfy a durable handoff.
