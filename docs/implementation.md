# Implementation boundaries

The shared core owns validation, intent fingerprints, recurrence, lifecycle decisions, and envelopes. The SQLite driver exposes targeted reads and conditional transaction plans. It does not deserialize and rewrite the whole instance for each operation. Command execution is isolated behind an adapter. CLI parsing does not duplicate scheduling policy.

## Persistence and ownership

SQLite uses WAL and full synchronous commits. Management changes and their receipts commit atomically. Evaluation, attempt admission, and settlement use separate conditional transactions. Record tokens detect stale preparation. Engine writes check a persisted owner epoch and lease. Admission checks capacity, schedule state, deadlines, and a persisted dispatch-rate window before allocating the attempt. The final check immediately before invocation narrows the cancellation/ownership race without claiming external-effect fencing.

Initialization reserves a manifest and a request-specific staging database. It publishes the ready manifest only after the database receipt is durable. Repeating the exact create request resumes interrupted initialization. Conflicting requests cannot take over its paths. Unsupported database formats are inspected before writable configuration. SQLite may create WAL coordination sidecars during inspection, but rejected database and preexisting WAL data bytes are preserved. Tests cover an unsupported format committed only in WAL.

A lease lasts 10 seconds and is renewed every 2 seconds. UTC protects persisted deadlines and takeover. A live monotonic clock independently guards attempt duration. A stopped process can outlive a lease, and a detached command descendant can outlive its wrapper. Receiver cooperation is necessary for stronger effect fencing and deduplication.

## Bounds and cleanup

Input and output envelopes are limited to 1 MiB. List calls scan a bounded candidate page before filtering and bind continuation to operation, history identity, selection, and an upper creation position. Numeric decimal positions remain strings and use numeric ordering.

Retention queries use dedicated partial time indexes. Large terminal delivery histories retire in bounded chunks. Detail becomes unavailable before its evidence is removed, preventing manual retry against an incomplete history. Compact request and canceled-schedule identity tombstones persist. Cleanup reports possible additional work when removing a delivery can make its canceled schedule eligible.

Call budgets are checked before mutation commit and after bounded reads. SQLite waits are limited to 100 ms per lock attempt. Synchronous filesystem or SQLite calls aren't preemptible, so the call budget is an observed deadline rather than a hard real-time guarantee.

Calendar search has a 10,000-matching-date work budget per selection. It returns `LIMIT_EXCEEDED` rather than claiming exhaustion when that budget is exceeded. During engine evaluation, a time-rule domain/capability/limit error records `configurationBlocked` on that schedule and lets other work continue. An explicit definition update can unblock it. Native Temporal validation of this path remains required.

## Remaining contract alignment

The checked-in specification remains unchanged. Two observation details need explicit alignment before this draft can claim complete conformance:

- The prose requires exposing the finite replay-safety deadline in inspection, but the complete Delivery field list omits it. The command envelope already carries it. Adding a Delivery field is proposed.
- `queriedOccurrence.reason` needs an explicit skipped/expired disposition vocabulary. The current closed reason list has `expired` but no `skipped`.

Historical coverage retains the pinned time rule and compact spans of original nominal-to-UTC mappings. A new span begins when an offset/branch changes or a matching date is omitted. This preserves interval and calendar interiors across definition and zone-data changes without enumerating every old occurrence or loading old time-zone data. Pending latest reductions retain their mapping prefix across transactions. Compact retired coverage distinguishes retired detail from a never-selected instant. New zone data applies only beyond the persisted nominal cursor. Each coverage object has a 10,000-span bound. Exceeding it blocks that schedule without advancing past unrecorded work; changing its definition starts a new generation. Native Temporal integration validation remains pending.

Concrete HTTP and MCP Events adapters remain follow-on work. No harness activation, external delivery service, infrastructure configuration, or host-suspension acceptance has been performed by this implementation.
