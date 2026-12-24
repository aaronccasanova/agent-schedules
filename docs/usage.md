# Usage

This is an implementation draft. Read the [acceptance evidence](acceptance-evidence.md) for unverified behavior and the [interface contract](spec/interface.md) for complete inputs. The CLI's `schema` command returns the same JSON Schema 2020-12 definitions that core validates.

## Create an instance

After a local build, invoke `node packages/cli/dist/index.mjs` or a snapshot's `bin/agent-schedules`. Every bounded command emits one result envelope. Input may be inline JSON, `@/absolute/input.json`, or `-` for stdin.

```sh
agent-schedules instance create --input '{"requestId":"instance-create-1","instanceId":"local","manifestFilePath":"/absolute/state/instance.json","storage":{"driver":"sqlite","options":{"databaseFilePath":"/absolute/state/instance.sqlite"}}}'
agent-schedules instance get --instance /absolute/state/instance.json
agent-schedules schema --input '{"operations":["createAction","createSchedule"]}'
```

Use your own absolute state paths. The CLI selects `--instance` first, then `AGENT_SCHEDULES_INSTANCE`. The library requires explicit context and doesn't read that environment variable. No service is installed. Schedules advance only while a foreground engine or bounded engine step runs.

## Configure an action and schedule

Create an action with an absolute executable, literal argument array, working directory, acceptance boundary, and replay declaration. For a harmless command-completion probe, an action input file can contain:

```json
{
  "requestId": "action-create-1",
  "actionId": "probe",
  "config": {
    "kind": "command",
    "executableFilePath": "/absolute/node",
    "arguments": ["-e", "process.stdin.resume();"],
    "workingDirPath": "/absolute/workdir",
    "acceptanceBoundary": "commandCompleted",
    "replaySafety": {"mode": "repeatSafe"}
  }
}
```

Replace the executable and working directory with existing absolute paths. Then run:

```sh
agent-schedules action create --instance /absolute/state/instance.json --input @/absolute/action.json
agent-schedules schedule create --instance /absolute/state/instance.json --input '{"requestId":"schedule-create-1","scheduleId":"probe-once","definition":{"time":{"kind":"after","delayMs":1000},"action":{"actionId":"probe"},"destination":null,"payload":{"message":"synthetic probe"}}}'
agent-schedules engine run --instance /absolute/state/instance.json
```

Foreground run emits a start envelope and a completion envelope. SIGINT/SIGTERM requests bounded shutdown. `engine step` admits at most its `maxAttempts` input, with a bounded call budget. `engine status` and `schedule inspect` expose ownership, evaluation, pending work, and delivery evidence. A stored schedule alone doesn't prove the engine is running.

The start envelope identifies the lease that this run acquired. If output was delayed, check `engine status` for the current owner. A crash can leave an active lease even if no start envelope appeared.

Compare `lastReconciliationOwnerEpoch` with `ownerEpoch` to see whether that owner has committed a schedule evaluation or calendar refresh. A null value means the writer is unknown or no checkpoint exists. A healthy idle engine can retain an earlier owner's timestamp. Don't restart it based on that mismatch alone. Check delivery and attempt records for evidence of execution.

## Receipts and retries

Every mutation requires a request ID. Reuse that exact ID and input after a lost response. A saved receipt is resolved before current revisions or state, so replay returns the original result with `replayed:true`. Read current state separately. Reusing the same ID for different intent fails.

```sh
agent-schedules mutation status --instance /absolute/state/instance.json --input '{"requestId":"schedule-create-1"}'
agent-schedules schedule inspect --instance /absolute/state/instance.json --input '{"scheduleId":"probe-once"}'
agent-schedules delivery list --instance /absolute/state/instance.json --input '{"scheduleId":"probe-once"}'
```

Conditional edits require the current control or delivery revision. `delivery retry` can deliberately extend finite budgets or acknowledge possible duplication. It doesn't reset maximum lateness, first-attempt time, or a receiver's deduplication horizon. Accepted, canceled, expired, and retired work cannot be silently revived.

A bare successful command exit proves command completion only. Other acceptance boundaries require the action's structured receipt. A valid receipt parser cannot establish that a real receiver fulfills its declared durable handoff or activates an agent. Test the actual integration separately.

## Recover after a busy refusal

Use [a receiver](delivery-actions.md) that can explicitly refuse before submission. If it reports `busy` with effect `none`, backoff runs normally. When the intended recipient returns, find its deliveries even if your integration restarted without saving their IDs.

```sh
agent-schedules delivery list --instance /absolute/state/instance.json --input '{"states":["retrying"]}'
agent-schedules attempt get --instance /absolute/state/instance.json --input '{"attemptId":"attempt-1"}'
agent-schedules delivery get --instance /absolute/state/instance.json --input '{"deliveryId":"delivery-7"}'
agent-schedules delivery ready --instance /absolute/state/instance.json --input '{"requestId":"ready-1","deliveryId":"delivery-7","attemptId":"attempt-1"}'
```

Replace the sample IDs with each matching delivery's `deliveryId` and `lastAttemptId`. Follow `nextCursor` with `{"cursor":"..."}` until null. Verify the last refusal and the destination before signaling. A returning recipient may match several deliveries. Each needs its own request. The owner checks eligibility again and preserves the fallback even if the schedule is paused.

Retry a lost response or `attemptPending` with the same request and ID. A later attempt needs a fresh signal. For a routing change, [preview a rebind](rebind.md). To switch an existing command instance to this build, follow [offline adoption](adoption.md) first.

## Library

```js
import { execute, startEngine } from "/absolute/snapshot/packages/core/dist/index.mjs";

const context = { instanceManifestFilePath: "/absolute/state/instance.json" };
const status = await execute("getEngineStatus", {}, context);
const engine = await startEngine(context);

console.log(status);
await engine.stop();
```

Named operation exports use `(input, context)` and return the same envelopes. Supply host registrations through `startEngine(context, {}, options)`, `stepEngine(input, context, options)` or `execute("stepEngine", input, context, options)`. `createScheduler` supports injected clocks, random source, adapter, time-zone resolver, and fault hooks for controlled testing. A caller-supplied store remains caller-owned. The engine closes stores it opens.
