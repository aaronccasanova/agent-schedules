# Architecture and integration contract

Agent Schedules separates durable scheduling decisions from action execution. The core owns recurrence, admission, lifecycle, and recovery. A storage driver commits those decisions. An adapter performs a configured effect and reports evidence for its declared acceptance boundary. No adapter result establishes that an agent completed its work.

This document defines the implementation boundaries. The behavior specification owns policy semantics and defaults. The interface contract owns public operation names, envelopes, and errors. MUST identifies a conformance requirement.

## Initial implementation

Use a pnpm workspace with independently testable components:

| Component | Responsibility |
| --- | --- |
| `packages/core` | Domain types, validation, recurrence, management operations, reconciliation, dispatch, and adapter contracts |
| `packages/storage-sqlite` | SQLite schema, transactions, indexes, targeted queries, and ownership enforcement |
| `packages/adapter-command` | Literal executable invocation, stdin envelope, bounded output, deadlines, and result interpretation |
| `packages/adapter-http` | One authenticated or anonymous POST per invocation, TLS, transport limits and response framing |
| `packages/cli` | Complete management and inspection commands, authored-definition application, and the foreground runner |
| `scripts` | Local installation, verification, and snapshot management |
| `docs/spec` | Behavior, interface, architecture, and acceptance contracts |

These are responsibility boundaries, not a requirement to publish packages. Keep the CLI thin: library callers and command users MUST reach the same core validation and state transitions. Agent-facing schemas MUST describe the same public capabilities. A management client does not need to become the engine.

Required surfaces include the core, SQLite driver, command and HTTP adapters, named host handlers, foreground runner, CLI, schemas, and self-contained local installation. The optional Events trial and SDK stay outside the runtime and snapshots. Do not claim reliable agent wake-up until an actual integration demonstrates idle activation and recovery.

An instance is one durable scheduling scope. Many clients can manage it, while one engine owns admission at a time. Source installation, instance data, engine process, client connections, agent sessions, and event subscriptions have independent lifetimes. Instance data MUST live outside the replaceable installation snapshot.

## Storage driver

Expose awaited, transaction-scoped domain operations. A successful mutation resolves only after commit completes. Mutating an in-memory cache or appending to an unflushed buffer cannot constitute durable success.

The driver boundary MUST support these operation families:

| Family | Required capability |
| --- | --- |
| Management | Read mutation receipts, conditionally change schedules and action revisions, and record authoritative mutation results |
| Evaluation | Query due schedules, verify revision and ownership, advance evaluation positions, and record selected or skipped obligations |
| Delivery | Query eligible deliveries, freeze an envelope, claim work, record an attempt, and settle a matching attempt |
| Ownership | Acquire, renew, inspect, and conditionally release the instance lease with its epoch |
| Inspection | Page through schedules, deliveries, attempts, receipts, and recovery state using stable ordering |
| Retention | Remove only eligible terminal history while preserving required recovery and deduplication evidence |

Core code supplies semantic decisions. Drivers implement atomic storage operations, uniqueness, bounded queries, and conditional writes. Do not expose whole-store snapshots, arbitrary SQL, or a synchronous mutation callback as the portable contract. An SQLite implementation may use synchronous internals behind the awaited boundary, but must bound their effect on the engine's event loop and lease renewal.

Transactions cannot include command execution, network calls, model calls, or waiting for another process. Perform expensive recurrence calculations outside a write transaction, then conditionally commit against the revision, evaluation position, and owner epoch that were read. A conflict requires recalculation or a reported conflict, not an unconditional overwrite.

The driver MUST provide isolation sufficient for the following atomic boundaries:

1. A management mutation, its resolved action binding, request fingerprint, and authoritative receipt commit together. A retry after a lost response returns that result rather than applying the mutation again.
2. Evaluation advancement commits with every resulting delivery, skipped disposition, and resumable reduction checkpoint. A crash cannot advance past an obligation that was never stored.
3. Delivery admission commits with its frozen envelope and attempt record before external invocation. Admission checks current ownership, schedule state and revision, expiry, retry eligibility, and capacity.
4. Attempt settlement checks the attempt ID, delivery identity, owner epoch, and applicable state. A stale result cannot revive canceled work or change a replacement delivery.
5. Lease acquisition or takeover commits with an increased epoch. Capture the instance identity and upper schedule position in that transaction. Foreground runs also capture the initial status counts and evaluation times there. Only expose the observation after commit. Renewal and release condition on the current owner's identity and epoch.

SQLite is the first driver. Use indexed due-time and eligibility queries, short write transactions, bounded busy handling, and documented journal/durability settings. A transaction receipt must mean the configured storage durability boundary was reached. Exact-schedule delivery and attempt history queries must apply the schedule scope before their candidate limit and use an index that also supplies creation-position ordering. The initial upper-position lookup uses that same scope. Increasing unrelated history must not require scanning it inside one call or across additional pages. Other filters retain their bounded candidate semantics. Another driver conforms only after passing the same crash and concurrency scenarios. Append-only storage alone does not establish conformance.

### Live work and adoption

SQLite uses partial ordered indexes for active attempts, unresolved deliveries, and the waiting/retrying queue. For discovery restricted to unresolved states, merge ordered ranges by creation position for the requested states and optional schedule. Use that same scope for the initial upper bound. Serialized admission can read just the head of a schedule's live queue. Keep terminal history off idle recovery paths.

The `agent-schedules/sqlite-5` format fences these changes. Reject incompatible stores before writable configuration. [Explicit adoption](../adoption.md) takes a stopped sqlite-4 source and an unused destination, backs up committed state, converts historical attempt outcome names and installs indexes on the copy. Preserve identity, pins, progress, outstanding work, evidence, cursors and exact request receipts. Verify the copy before publishing its manifest. Neither installation nor adoption rebinds a schedule.

## Ownership and recovery

The lease serializes engine admission, not all client activity. Management operations remain available through transactional revision checks. Lease acquisition, takeover, and renewal are storage-authoritative. A local monotonic timer helps schedule renewal but cannot grant ownership. Read-only status must distinguish a configured schedule from a live owner making progress.

Every engine mutation carries the owner epoch. An engine that loses or cannot confirm ownership MUST stop admitting new invocations. Storage rejects its later state changes. An action admitted before ownership loss may already be executing, and a suspended process may resume after takeover. Fencing protects durable state. It cannot undo an external effect or promise exactly-once execution. Recovery treats abandoned in-flight attempts according to the uncertain-effect policy.

When a transaction rejects an ownership check, preserve the compared lease fields and check time in that transaction's error. A later read may observe release or a new epoch. Report the first failure through engine completion, including failures during asynchronous invocation checks and settlement. Keep conditional release and recovery unchanged.

Immediately before invocation, recheck ownership, attempt identity, current schedule state, cancellation, and expiry. Abort invocation when this check fails. The check cannot be atomic with an external effect: cancellation or takeover can still race after it succeeds. Adapter contracts and diagnostics must preserve that limitation.

The foreground loop latches notifications across read-to-wait races. Wait until the earliest relevant deadline or one second, whichever comes first. The SQLite driver touches an optional empty change file after management commit. File notifications, local settlement and stop interrupt the wait. Reconcile on a missed hint or after host sleep. Durable state authorizes work. Neither a file event nor a wall-clock estimate grants a busy retry. Yield between pages and sleep after a full scan of ineligible work. See [idle measurements](../idle.md).

Commit the reconciliation timestamp and its writer's epoch with the evaluation or calendar refresh cursor. Preserve the timestamp and report unknown attribution if an intervening writer did not track epochs.

Reconcile on startup, after relevant committed changes, and periodically. Timers and file notifications reduce latency. Durable evaluation positions, delivery state, and retry times determine recovery. A process cannot execute while the machine sleeps. On return, it evaluates elapsed time under the schedule's explicit catch-up and expiry policies.

Bound enumeration, dispatch, and draining. A latest-catch-up reduction keeps a fixed cutoff and durable progress across batches, then admits its completed result. Internal batch size must not split one reduction into several deliveries. Capacity exhaustion leaves a visible backlog and an unchanged or resumably advanced evaluation position. Lease renewal must remain inexpensive as history grows.

Initial limits are 10,000 noncanceled schedules, 10,000 unresolved deliveries per instance, 1,000 per schedule, eight active attempts per instance, and one per schedule. Evaluation batches cover 100 selected occurrences or equivalent bounded work. Dispatch admits at most 50 attempts per second without a restart burst. Use a ten-second lease renewed every two seconds. Storage contention and dispatch must not starve ownership checks and renewal. Yield between bounded batches and bound transaction waits.

Persist an absolute UTC deadline for each attempt and capture a local monotonic baseline for its timeout duration. Expire the attempt when either deadline is first observed to have elapsed. Recheck deadlines after suspension and before accepting a result. Timers only prompt checks. Ordinary sleep counts through the UTC deadline on resume. The initial portable contract does not promise that Node's monotonic clock counts host suspension. On Linux, combined suspension and wall-clock rollback can extend elapsed time before either guard expires. A stronger platform-specific suspend-inclusive clock may be adopted after its built-in availability and behavior are verified. Publish lease clock assumptions and test clock changes. Graceful shutdown stops admission, bounds waiting, and leaves recoverable state without fabricating acceptance.

This distinction follows the [Node-bundled libuv Linux clock selection](https://github.com/nodejs/node/blob/v26.13.0/deps/uv/src/unix/linux.c) and the [kernel's clock definitions](https://www.kernel.org/doc/html/latest/core-api/timekeeping.html): `CLOCK_MONOTONIC` excludes suspend, while `CLOCK_BOOTTIME` includes it.

## Action adapters

An adapter declares supported acceptance boundaries, targeting behavior, execution limits, and receipt interpretation. Validate the requested profile before accepting a schedule. Unsupported settings or guarantees fail explicitly.

Schedule creation, rebind or definition replacement atomically pins the action revision, destination identity, target-resolution behavior, acceptance boundary, and replay safety. Materialization carries that binding into each delivery. Freeze the remaining delivery envelope before the first attempt. Retry preserves its meaning and delivery ID while assigning a new attempt ID. Named-action edits do not redirect existing schedules or buffered work. Credential rotation may preserve a binding only when destination, acceptance, and replay semantics remain unchanged.

The command adapter invokes a literal executable and argument array, supplies the interface envelope on stdin, and uses an explicit working directory, deadline, and output bounds. It performs no implicit shell interpolation. Exit zero establishes only completion of the command's documented operation. Stronger durable handoff requires a structured receipt from a receiver that actually provides it. Timeout or connection loss after invocation generally leaves an uncertain effect.

The engine snapshots host registrations per run or step and checks pinned revisions, including older revisions with work. Acquisition captures capability diagnostics in the lease transaction. Refresh them conditionally under the same ownership fence when relevant requirements change. Check capability again before admission. A handler name cannot shadow command or HTTP execution.

Perform receiver I/O outside transactions. Use one UTC and elapsed-time budget per attempt. Signal cancellation at timeout and release the logical slot even if host code ignores the signal. Cap outstanding host calls, keep unsettled functions observable and discard stale ownership writes. A late receipt may supplement evidence without changing a newer receipt or resurrecting terminal work. Recheck both clocks on contested settlement. A synchronous host stall can delay the loop and lose its lease.

The HTTP adapter rechecks invocation authority after connection and credential lookup, before transmitting the request. It follows no redirects and never retries internally. A successful response may establish endpoint acceptance, but HTTP alone does not establish durable input storage or agent activation. Retries need stable delivery identity and a documented receiver deduplication contract. Do not hide target replacement, agent launch, or broader execution authority inside a retry.

## MCP Events integration profile

The intended composition is:

```text
Schedule engine -> durable deliveries -> persistent event publication
                                              |
                                    Shared MCP Events server
                                              |
                                   Native harness Events client
                                              |
                                   Harness queue and activation
```

Use one server adapter across compatible native consumers. Schedule-management tools and event subscriptions are separate capabilities. The independently running engine owns execution. A client-launched stdio server may connect to that instance, but closing it must not remove schedules or become the only recovery mechanism. Product-specific harness extensions are not required by this architecture.

The [Events Beta specification](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) provides poll, push, and webhook delivery. Replay is optional. Stable event IDs support subscription-scoped deduplication. A null or absent cursor starts now, and truncation reports skipped history. Poll and push have no receipt proving durable client consumption. There is no `events/ack` method. Webhook success acknowledges endpoint acceptance rather than a model turn. The client owns durable subscription intent and replay position. Webhook registration may also require server persistence. Subscription lifetime does not determine schedule lifetime.

The default acceptance boundary is durable publication. Publication and scheduler settlement MUST commit together when they share storage. A separate publication store requires idempotent publication keyed by stable delivery identity: retries must return the same committed publication after uncertain settlement. Persist a replay log with explicit retention, and preserve publication identity across transport retries.

Bootstrap and gap reconciliation must query retained publication records, including deliveries already accepted at publication, together with outstanding deliveries. A pending-only query loses accepted publications that a client never saw. The adapter profile must define a race-safe transition from retained history to live delivery and deduplicate both paths. A gap beyond retention is explicitly unrecoverable from that history. Generic native Events support does not automatically perform this application-level reconciliation.

The [SEP's runtime boundary](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/3415-events-extension.md#delivering-events-to-the-model) leaves context insertion, queueing, and turn activation to the harness. Native support must own subscription-to-session binding, cursor persistence, deduplication, and activation policy. A stronger durable-harness-input profile requires evidence of the receiver's durable queue and handoff behavior. A webhook endpoint can supply that profile only if its implementation does so. Starting a stopped harness requires a launcher outside Events.

The optional stdio check uses MCP client and server SDK 2.6.0 and protocol `2026-07-28`. It exercises durable publication recovery with synthetic consumers. Before production integration, fix the supported external protocol revision, event descriptors, filtering, cursor representation, retention, bootstrap, and gap behavior. This is an external compatibility declaration, not a product semantic-versioning promise. Successful publication recovery alone makes no claim about harness activation.

## Runtime and local distribution

Target Node 26 LTS, native Temporal, and built-in SQLite. Temporal provides zoned-time conversion and ambiguity handling, not scheduling persistence. The [Node 26 release notes](https://nodejs.org/en/blog/release/v26.0.0) describe native Temporal, and the [SQLite documentation](https://nodejs.org/api/sqlite.html) defines the available database API. Verify the selected runtime and its database/event-loop behavior before implementation depends on them. If unavailable, report the mismatch and propose setup instead of silently substituting a different runtime or polyfill.

Keep dependencies narrow. Interval arithmetic, timers, and lifecycle transitions do not need a scheduler framework. A parser dependency requires a concrete grammar need and source/license review.

Install from a pinned source commit into a self-contained local snapshot. The installed command must run without a mutable checkout, workspace links into the source tree, or registry publication. Record the full source commit and runtime requirements in installation metadata. Select and activate a verified snapshot deliberately. Instance data remains separate, and service supervision points to the selected installed command.

There is no semantic-versioning or backward-compatibility contract. Every commit may change APIs, files, and command shapes. Pin commits to reproduce behavior. Storage or schema compatibility markers may reject incompatible data before mutation. They do not imply automatic migration support. Changing installation snapshots does not justify deleting instance data. Any conversion or reset must be an explicit operation with a defined scope.

## Design precedents

The December 2026 design review used [Temporal Schedules](https://docs.temporal.io/schedule#policies), [APScheduler](https://apscheduler.readthedocs.io/en/stable/userguide.html#missed-job-executions-and-coalescing), and [Kubernetes CronJobs](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/) as precedents for separating catch-up, lateness, and concurrency. Their execution models are not adopted wholesale.

[Agent Inbox at the reviewed commit](https://github.com/aaronccasanova/agent-inbox/tree/fd6143ec4372a21bbb9ca897dd65841443cd34a2) informed ownership fencing, command delivery, and installation/state separation. Its repeated unread-message notification boundary differs from schedule acceptance. Its storage contract at that commit is synchronous and snapshot-shaped. The awaited domain operations here are a deliberate separate design, not a claim that Inbox already implements them.
