# Change a schedule's delivery binding

Use a `rebind` entry to change who receives the next unevaluated occurrence. A reminder due at 09:00 can still go to the new recipient if you switch at 09:05. The original catch-up, overlap, and expiry policies still apply. A completed one-time reminder stays finished, even if the clock moves backward.

Use `update` when you intend to replace the full definition, cancel unresolved work, and start a new evaluation. Updating a named action alone leaves every existing schedule pinned to its previous revision. Adopting a new storage format is a separate operation.

## Preview the switch

Read the schedule's current `controlRevision` and choose an exact, existing action revision. Pass this input to `validateDefinitions` or `agent-schedules definitions validate --input -` with your instance selected.

```json
{
  "document": {
    "format": "agent-schedules/definitions",
    "operations": [{
      "kind": "rebind",
      "scheduleId": "daily-brief",
      "expectedControlRevision": "4",
      "action": { "actionId": "reminders", "actionRevision": "2" },
      "destination": { "agent": "briefs" }
    }]
  }
}
```

Omit `destination` to keep the current value. An explicit `null` replaces it. Timing, policies, payload, metadata, and pause state stay in place.

Check `ok` and `data.valid`. A successful inspection can return `valid: false` with conflicts in `data.previews`. Each rebind preview shows the previous action and destination, the proposed `action` and `resolvedDefinition.destination`, and both generations. Compare acceptance, replay safety, and targeting before switching.

The first five nominal selections in `occurrences` start after the stored `completedThrough`, using the original `effectiveAt`. They include occurrence IDs for the proposed generation. `overdueSince` identifies the first due selection, and `moreOverdue` flags additional due selections beyond this preview. Some may expire, be skipped, or be combined when evaluation runs. During a partial evaluation, the preview keeps the pending trigger and omits speculative selections.

| Conflict | Next step |
| --- | --- |
| `partialEvaluation` | Let the engine finish the current range. Address capacity blockers first. |
| `unresolvedDelivery` | Let pending work drain. Repair and retry blocked work on its original binding if possible. If the action can never succeed, use a full `update` only if you intend to cancel all unresolved work and start a new evaluation. |
| `activeAttempt` | Wait for settlement, deadline, or recovery, even if the delivery is already terminal. |
| `manualRetryLoss` | Review all affected failures and decide whether to retry them on the old binding or relinquish that option. |

Before a full `update`, inspect outstanding deliveries and reconcile any possible effects with the receiver. Replacement cancels blocked and held deliveries and unattempted buffers without transferring them to the new action. It also ends manual retry for the old generation. An invocation already in progress can still take effect. Recurring schedules resume with occurrences strictly after the update. Replacing a one-time schedule with a past instant can send a new reminder.

## Review failures

`affectedFailures` includes retained failed deliveries in the current generation that would lose manual retry. Some might first require resuming the schedule, extending a budget, or deliberately accepting duplicate risk. `expiredFailures` lists failures already past their maximum-lateness deadline. Older generations and retired details are already ineligible.

Each list shows at most 100 pairs. If `moreFailures` is true, page through `listDeliveries` using `scheduleId`, `definitionGeneration` set to the preview's `previousDefinitionGeneration`, and `states: ["failed"]`. Continue with the returned cursor until it is null, even across empty pages. Check `getDelivery` for retained details. Include each still-failed delivery whose `expiresAt` is null or later than the preview's `asOf`. Revalidate after any concurrent changes.

To give up manual retry, add the complete reviewed set to that entry. For example, a single failure requires both its ID and current delivery revision.

```json
{
  "kind": "rebind",
  "scheduleId": "daily-brief",
  "expectedControlRevision": "4",
  "action": { "actionId": "reminders", "actionRevision": "2" },
  "destination": { "agent": "briefs" },
  "relinquishManualRetry": [
    { "deliveryId": "delivery-7", "deliveryRevision": "3" }
  ]
}
```

The order doesn't matter. Duplicate IDs are invalid. The switch fails if any pair is missing, extra, or stale. Even a second failure of the same delivery changes the revision. The switch leaves the original attempts, delivery, and evidence on their previous binding. It never resends a failed reminder.

## Apply and recover

Validate the final document. Pass it with a new outer `requestId` to `applyDefinitions` or `agent-schedules definitions apply --input -`. Validation reserves nothing. Apply checks the current schedule, evaluation, outstanding work, and exact authorization inside the commit. An entry conflict identifies the schedule and rejects the entire batch. Resolve the conflict, validate again, then use a new request ID.

Each changed binding increments the control revision and definition generation once. Repeating the same binding and destination leaves both unchanged. The receipt includes `schedules` and, for rebind entries, `rebindings` with `scheduleId`, `changed`, and the exact `relinquishedManualRetry` pairs. If the reply is lost, repeat the identical request or inspect `getMutationStatus` before taking further action.

Use at most 100 schedules per document. Both the input and the result must fit within 1 MiB each. Split large batches only if independent commits are acceptable. A single authorization must fit in full. A partial list cannot authorize a larger loss.
