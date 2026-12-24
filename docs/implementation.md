# Implementation boundaries

The shared core owns validation, intent fingerprints, recurrence, lifecycle decisions, and envelopes. The SQLite driver exposes targeted reads and conditional transaction plans. It does not deserialize and rewrite the whole instance for each operation. The engine dispatches by the pinned action kind. Command execution and HTTP transport use built-in adapters. Handler implementations and bearer providers come from a per-run host snapshot. CLI parsing does not duplicate scheduling policy.

## Persistence and ownership

SQLite uses WAL and full synchronous commits. Management changes and their receipts commit atomically. Evaluation, attempt admission, and settlement use separate conditional transactions. Record tokens detect stale preparation. Engine writes check a persisted owner epoch and lease. Admission checks capacity, schedule state, deadlines, and a persisted dispatch-rate window before allocating the attempt. The final check immediately before invocation narrows the cancellation/ownership race without claiming external-effect fencing. Admission also excludes any active attempt for the same delivery, independently of schedule concurrency.

Initialization reserves a manifest and a request-specific staging database. It publishes the ready manifest only after the database receipt is durable. Repeating the exact create request resumes interrupted initialization. Conflicting requests cannot take over its paths. Unsupported database formats are inspected before writable configuration. SQLite may create WAL coordination sidecars during inspection, but rejected database and preexisting WAL data bytes are preserved. Tests cover an unsupported format committed only in WAL.

Acquisition reads the schedule counter for the session's calendar refresh pass. Foreground startup also reads indexed counts and evaluation times in the same transaction. The first loop pass recovers abandoned attempts after acquisition. A bounded step skips the startup counts and reports its final status.

The lease JSON records `lastReconciliationOwnerEpoch` with each evaluation or calendar refresh checkpoint. Each acquisition also stamps `reconciliationTrackingEpoch` with the new epoch. An older writer can preserve unknown fields when it acquires a lease. A mismatch with the stored owner epoch invalidates attribution on read and before the next acquisition, even if the timestamp is unchanged.

A lease lasts 10 seconds and is renewed every 2 seconds. UTC protects persisted deadlines and takeover. A live monotonic clock independently guards attempt duration. A stopped process can outlive a lease, and a detached command descendant can outlive its wrapper. Receiver cooperation is necessary for stronger effect fencing and deduplication.

Manual retry rejects a delivery whose prior attempt remains active, even when duplicate-risk acceptance is explicit. Terminalization records pending ambiguity without releasing that attempt's concurrency slot. Its later no-effect result can resolve that pending ambiguity, while older uncertainty remains sticky. Known accepted effects also require replay safety, including late acceptance without a receipt. An older attempt can contribute evidence but cannot change the current attempt's delivery disposition.

A risky finite-deduplication replay persists a private invocation-start deadline on its attempt. Storage rechecks it immediately before invocation. The command adapter also checks it after credential loading and before spawning. Explicit unsafe replay, repeat-safe actions, unbounded deduplication, and known-no-effect retries have no such guard. The deadline limits when an invocation may begin. It does not invalidate a timely invocation's later acceptance.

Storage format `agent-schedules/sqlite-5` adds the live recovery, queue and failure-review indexes and protects the new action and attempt vocabulary against older writers. Ordinary opens refuse other formats. [Adoption](adoption.md) creates a new copy from a stopped sqlite-4 instance. [Rebinding](rebind.md) is a separate management operation.

The foreground loop watches a best-effort management change file and waits for the next relevant deadline, with at most one second between reconciliation passes. Only a durable signal for the latest busy attempt can waive backoff. See [query plans and measured idle behavior](idle.md).

The host tracks at most 256 outstanding handler or credential-bound invocations per loaded engine module across runs and steps. Eight abandoned calls to the same function suspend further admissions for it until one settles. Timed-out code can continue running. Releasing an engine slot does not terminate a function. Use a supervisor and a separate process for untrusted or blocking work. See [receiver requirements](delivery-actions.md).

## Bounds and cleanup

Input and output envelopes are limited to 1 MiB. Exact-schedule delivery and attempt lists capture the last retained position for that schedule and scan its indexed records before counting toward the page limit. The partial `records_schedule_position` index covers records with a non-null schedule association and orders by collection, schedule ID, decimal position length, and position. Actions and mutation receipts do not enter this index. A nonempty selector of unresolved delivery states further narrows the upper bound and the page before counting, with or without a schedule. Other filters apply after the candidate budget and can still produce empty continuation pages. Continuation binds operation, history identity, selection, and the captured upper creation position. Numeric decimal positions remain strings and use numeric ordering.

Retention queries use dedicated partial time indexes. Large terminal delivery histories retire in bounded chunks. Detail becomes unavailable before its evidence is removed, preventing manual retry against an incomplete history. Compact request and canceled-schedule identity tombstones persist. Cleanup reports possible additional work when removing a delivery can make its canceled schedule eligible.

Call budgets are checked before mutation commit and after bounded reads. SQLite waits are limited to 100 ms per lock attempt. Synchronous filesystem or SQLite calls aren't preemptible, so the call budget is an observed deadline rather than a hard real-time guarantee.

Calendar search has a 10,000-matching-date work budget per selection. It returns `LIMIT_EXCEEDED` rather than claiming exhaustion when that budget is exceeded. During engine evaluation, a time-rule domain/capability/limit error records `configurationBlocked` on that schedule and lets other work continue. An explicit definition update can unblock it. Each engine session also refreshes noncanceled calendar caches from current zone rules in a bounded rotating pass, including paused, exhausted, and configuration-blocked calendars. A partial index excludes unrelated schedules and canceled history. Refresh commits its cursor with the schedule update, so bounded calls resume fairly across sessions. Refresh interleaves with dispatch and must finish its pass before reporting no due work. It preserves nominal cursors, fixed reduction cutoffs, and recorded coverage. Successful refresh can clear an old configuration block. Native Temporal validation of this path remains required.

A bounded dispatch step retains its one-wrap traversal but extends its wrap boundary when evaluation commits a newly queued delivery. A latest reduction completed after the scan wraps can therefore dispatch in the same step without repeatedly restarting the scan.

## Remaining contract alignment

Delivery inspection now exposes the finite replay-safety deadline. One observation detail remains open. `queriedOccurrence.reason` needs an explicit skipped/expired disposition vocabulary. The current closed reason list has `expired` but no `skipped`.

Historical coverage retains the pinned time rule and compact spans of original nominal-to-UTC mappings. A new span begins when an offset/branch changes or a matching date is omitted. This preserves interval and calendar interiors across definition and zone-data changes without enumerating every old occurrence or loading old time-zone data. Pending latest reductions retain their mapping prefix across transactions. Compact retired coverage distinguishes retired detail from a never-selected instant. New zone data applies only beyond the persisted nominal cursor. Each coverage object has a 10,000-span bound. Exceeding it blocks that schedule without advancing past unrecorded work; changing its definition starts a new generation. Native Temporal integration validation remains pending.

Loopback HTTP and the optional MCP Events check use synthetic receivers. They do not establish real harness activation or actual host suspension behavior.
