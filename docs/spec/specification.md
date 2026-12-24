# Agent Schedules behavioral specification

Delivery actions, December 23, 2026. This document, [interface](interface.md), [architecture](architecture.md), and [acceptance](acceptance.md) form the contract at the Git commit containing them. MUST and MUST NOT identify requirements. Examples illustrate those requirements. An unresolved contradiction must be reported rather than silently resolved by weakening a guarantee.

There is no semantic versioning or backward-compatibility promise. Consumers pin Git commits. Any later commit may change behavior, APIs, CLI arguments, envelopes, or storage. Format identifiers detect incompatibility, not a promise to support old formats. Migration, compatibility shims, release automation, and deprecation periods are not required. An implementation MUST reject unsupported stored formats without modifying them.

## 1. Purpose and delivery boundary

Agent Schedules durably retains a time rule, action, and opaque payload, then pursues delivery obligations under explicit timing and failure policies. Agents, humans, and programs manage the same capabilities through tools, a CLI, and a library.

The core, SQLite driver, foreground engine, CLI, schemas, and self-contained snapshots support one-time, interval, and structured calendar rules. Commands and HTTP are built in. An embedding host can also register named handlers. A schedule cannot supply executable handler code. MCP Events is an optional integration outside the scheduling core.

The core is independent of Agent Inbox, agent harnesses, model providers, and hosted services. A command may wake an idle agent, enqueue input for a busy one, start a new agent, execute a script, or bridge another transport. A script can be the entire destination. Target interpretation, presentation, consumer checkpoints, relevance decisions, and assessment of task progress belong to integrations.

Acceptance means the selected action boundary was reached. Command completion, durable publication, durable harness input, and completed agent work are distinct facts. The scheduler does not infer task completion from prompt injection or a successful subprocess. Reliable agent activation may be claimed only after a real integration proves it, separately from core conformance.

## 2. Lifetimes and ownership

An instance is a durable scheduling scope serving many clients and agents. Its default deployment has one active engine, not one engine per agent. Separate instances support distinct trust or operational needs. The code checkout, instance storage, engine, client, agent session, and event subscription have independent lifetimes.

Closing a client or agent session MUST NOT delete schedules. One foreground engine may be supervised once by launchd or systemd. Neither individual schedules nor ordinary CLI operations install operating-system jobs. Embedded operation must meet the same ownership and recovery contract.

A foreground owner MUST wake for relevant local completions, committed changes from other processes, and stop. Bound sleep by renewal, due work, backoff, expiry, retry and attempt deadlines, pacing, safety horizons and a periodic reconciliation interval. Recover from missed notifications. Do not repeatedly poll skipped pages or scan retained terminal history to discover live work. A bounded step does not wait for future work. A notification alone grants no permission to retry.

All runners may be unavailable and hosts may sleep. The engine cannot dispatch then. It MUST reconcile on startup, after relevant changes, and periodically while running. Timers and filesystem notifications improve latency. Durable evaluation positions and obligations determine recovery.

Ownership uses a renewable instance lease and increasing epoch. The initial lease is 10 seconds, renewed every two seconds. Claims, renewal, and settlement are conditional transactions. A stale owner MUST NOT change current durable state. Losing ownership stops new admission. Bounded database waits and incremental work must permit renewal under ordinary supported load.

An attempt is durably admitted before external invocation. Immediately before invoking, recheck ownership, the matching claim, cancellation, pause, and deadlines. If a check fails, do not invoke. There remains a gap between the final check and an external effect. A stalled old process may resume in that gap after another owner takes over. Storage fencing does not make an arbitrary executable participate in the database transaction. Stronger effect fencing requires receiver cooperation.

## 3. Durable entities and invariants

| Entity | Meaning |
| --- | --- |
| Schedule | Stable instance-local ID, control revision, definition generation, control state, metadata, definition, and evaluation position |
| Nominal occurrence | A time selected by one definition generation before catch-up, expiry, or overlap policies |
| Delivery | An obligation representing one or more occurrences, with stable identity and retained disposition |
| Attempt | One bounded invocation of a delivery, with unique ID, owner epoch, deadline, and evidence |
| Mutation receipt | Request identity, canonical intent fingerprint, and the original committed result |

Control revisions and definition generations are increasing decimal strings. Engine evaluation does not increment either. Metadata and actual pause/resume transitions increment only the control revision. Full definition replacement and an actual binding change each increment both. Cancel increments the control revision and makes the ID terminal. Repeating an already satisfied pause/resume/cancel operation with a new request ID is a no-op with its own receipt and unchanged revision, after its revision precondition succeeds.

Occurrence identities are deterministic within a definition generation. Interval identity includes its ordinal relative to the anchor. Calendar identity includes the selected local date/time and ambiguity branch. It MUST NOT rely only on the resolved instant: different nominal selections can resolve to the same instant. Equal resolved instants are ordered by nominal identity as defined in the interface. Coalescing can represent both without confusing them with duplicate evaluation.

A delivery records first and last represented nominal identities and times, a representative `scheduledAt`, and represented count. Counts describe the covered selections, not concatenated payloads. Coalescing does not require one database row per tick. Unrelated schedules never coalesce.

The following boundaries MUST be atomic:

- Mutation plus its receipt.
- Evaluation progress plus obligations or recorded non-delivery dispositions.
- Delivery claim plus attempt admission.
- Matching attempt settlement under the current ownership fence.

Success follows committed durable storage. Failures MUST NOT silently downgrade to memory-only success. Each evaluated occurrence must be accounted for as represented, skipped, expired, or canceled by a definition/control boundary. Compact ranges and counts are acceptable accounting. A stored cursor must never skip work merely because a batch or capacity limit was reached.

## 4. Management, receipts, and races

The exact operations and fields are in the interface. All state-changing management operations require request IDs. The canonical intent includes the operation, target, explicit options, and preconditions. Object-key ordering is immaterial. Resolved current time, generated IDs, and defaults are stored with the result rather than regenerated on replay.

For a recognized request, compare intent and return its saved result BEFORE checking current revisions or object state. Identical replay returns the original result even after later mutations. Different intent produces `REQUEST_CONFLICT`. A response lost after commit is recovered this way. A receipt cannot prove the caller received the original response.

Full receipts are retained for at least 30 days from commit. Explicit cleanup may thereafter replace them with permanent compact identity/fingerprint tombstones. Identical replay of a compacted receipt returns `REQUEST_RETIRED` without executing. Different intent still conflicts. IDs are never made reusable by cleanup. Request lookup exposes the retention deadline. This bounded full-response promise is distinct from indefinitely retained deduplication evidence.

Update, metadata edit, pause, resume, and ordinary cancel require an expected control revision. Explicit unconditional cancellation is available for callers intending to cancel regardless of concurrent edits. It still targets one schedule ID, never a logical replacement. A terminal canceled ID cannot be reused, including after detailed history cleanup.

Definition update replaces the complete definition. Its commit establishes a persisted cutover and cancels old unresolved deliveries. The new generation selects recurring times strictly after that cutover, further constrained by explicit bounds. An old occurrence at exactly the cutover remains old-generation work and is canceled if not already admitted. An already admitted external effect may finish and retain evidence, but cannot resurrect canceled work or settle the replacement. One-time creation/replacement explicitly permits a past instant and follows its own overdue policy.

Updating an interval with the same duration and an omitted anchor preserves its resolved anchor. Explicit `anchorAt: null` resets it to the update cutoff. A changed duration with an omitted anchor resolves a new cutoff anchor, while an explicit instant chooses that anchor. Relative one-time delays resolve once at successful commit. Metadata-only edits do not alter timing, generations, or pending work. Specifying a definition update is intentional replacement even if its values happen to equal the old definition.

Pause stops evaluation/materialization, claims, and retries while retaining cursor and work. Already admitted effects may finish. Resume uses the retained position and applies recovery policies to elapsed time. Cancel stops future claims, marks unresolved work canceled, and excludes further evaluation. Control operations cannot retract an already admitted external effect.

Hand-authored definitions pass through validate/apply and the same revision and receipt rules. Applying a file does not directly edit engine state or implicitly delete omitted schedules. A definition import creates scheduling intent, not a copy of delivery history. Natural-language parsing is outside the core.

### Change only the binding

A `rebind` in a definitions batch requires the expected control revision and an exact action revision. It can also replace the destination. An unchanged binding and destination preserve both revisions. A change preserves schedule ID, metadata, state, payload, policies, bounds, resolved time rule and `effectiveAt`. Keep the completed evaluation position, including the branch of a repeated local time, and exhaustion. Preview and apply MUST resume from that position. The new generation owns every unevaluated selection, including overdue ones under the original recovery policies. A finished one-time schedule stays finished even after a clock rollback.

Refuse a switch during partial evaluation, with any buffered or unresolved work, or with any active attempt for the schedule, including attempts on terminal deliveries. Recheck these conditions and progress inside apply, since engine progress need not change the control revision. A conflict identifies the schedule and prevents the whole batch from committing.

A changed generation also ends manual retry for retained failures. Count all current-generation failures still within maximum lateness even when they would require resume, more budget or explicit duplicate-risk acceptance. Preview these separately from expired failures. Require an exact reviewed set of delivery IDs and revisions for the retry rights being relinquished. Reject missing, extra or changed pairs. Include the decision in the request fingerprint and receipt. Never retarget, resend or discard recorded work or its evidence during rebind.

## 5. Time rules and clocks

| Rule | Semantics |
| --- | --- |
| One-time | Absolute instant with offset, or relative delay resolved once when creation/replacement commits |
| Interval | Positive fixed duration and absolute anchor. By default, anchor is commit time and first due time is one interval later. |
| Calendar | ISO local time, explicit IANA zone, and optional month, day-of-month, and weekday selectors |

Instants have millisecond precision and canonical UTC representation. Durations are nonnegative safe integer milliseconds except that intervals and timeouts must be positive. Minimum interval is one second. Elapsed intervals do not accept calendar months or calendar days as duration units.

Calendar selectors are conjunctive. Omitted selectors accept every applicable date. Invalid dates such as February 30 contribute no occurrence. Daily, weekly, and monthly rules are required. Hours/minutes and optional seconds are supported. `startAt` is inclusive and `endAt` is exclusive, applied to resolved instants. Recurring generation cutovers additionally exclude times at or before creation/update. Bounds limit new occurrences, not the lifetime of already retained delivery obligations.

Nonexistent local times use `shiftForward` by default, or `skip`. Shift-forward adds the actual offset gap. Repeated local times use `earlier` by default, with `later`, `both`, and `skip` available. Each branch under `both` has a distinct identity. A shifted calendar selection may collide with another selection's instant. Preserve both nominal identities before coalescing. These defaults usually give one daily selection per local date, but do not promise one distinct resolved instant per date across every historical zone transition.

Materialized times and occurrence identities are immutable across time-zone-data updates. Unmaterialized future selections use available zone rules. Record runtime/time-zone-data provenance where available. Keep the local nominal evaluation position sufficient to avoid re-emitting previously evaluated selections after a rule update or backward wall-clock jump. Forward jumps enter ordinary lateness recovery.

Persisted due times and retry budgets use absolute instants. An attempt has both a persisted absolute deadline and a live elapsed-time guard. The precise suspension and clock-adjustment contract is in architecture. Expiry is reconciled on the first opportunity after suspension. No exact dispatch-time or hard real-time guarantee is made.

Cron and RFC 5545 parsing are outside the first implementation. Any later frontend must state its dialect and map into defined semantics rather than advertise broad compatibility implicitly.

## 6. Recovery and overlap

| Policy | Choices and default |
| --- | --- |
| Catch-up | `latest` by default, `all`, or `skip` for recurring rules |
| Misfire tolerance | 30,000 ms. In skip mode, older unevaluated occurrences are skipped. |
| Maximum lateness | `null` by default, otherwise a duration from representative scheduled time |
| Overlap | `bufferLatest` by default, `bufferAll`, `allow`, or `skip` |
| Uncertain retry | `ifSafe` by default, `always`, or `hold` |

At reconciliation, choose a fixed cutoff. For unevaluated due occurrences through that cutoff, apply bounds and expiry, then catch-up, then overlap. Expired and skipped counts are distinct from represented/coalesced counts. `latest` represents all remaining eligible selections in one delivery, with the latest representative time. `all` creates separate obligations in nominal order. `skip` selects only occurrences within misfire tolerance. Ordinary jitter is not itself a skipped occurrence.

For a large latest range, reduce the entire fixed range before dispatching its recovery delivery. Persist partial reduction and cursor together. Crash recovery continues the same cutoff. Internal batch size MUST NOT change represented count, disposition, or the number of recovery deliveries for that range. Newer times belong to a later range.

A one-time schedule retains its occurrence until accepted, explicitly expired, failed, or canceled. Catch-up does not discard it. Exhaustion means there are no future nominal times. It does not mean pending delivery finished.

Maximum lateness is a locally observed acceptance deadline, not only a latest-start limit. Check it before grouping, before every attempt, during reconciliation, and when settling results. A deadline is reached when current time is at or after `scheduledAt + maximumLatenessMs`. After grouping, the representative time controls the delivery deadline. Retry never renews it. Once a delivery is grouped, its represented history remains meaningful even if earlier represented times would now be individually old. A successful external receipt observed after the deadline remains evidence of that effect, while the delivery becomes or remains expired. Do not trust a receiver timestamp to bypass local deadline enforcement. Expiry stops further attempts but does not erase uncertainty or retract an effect.

`bufferLatest` keeps the oldest unresolved delivery and at most one unattempted buffer for newer selected work. New selections join that compatible buffer. `bufferAll` preserves selected obligations in order. `allow` admits up to its configured per-schedule concurrency. `skip` records new occurrences as skipped while older work is unresolved. `catchUp: all` requires `bufferAll` or `allow`, so another default cannot silently undo the replay request.

Before a delivery's first attempt, freeze its represented range/count, payload, and envelope identity. Retries keep the same delivery ID and envelope. Each invocation has a new attempt ID. Action revision, destination, and acceptance boundary are pinned by the schedule definition and carried into every delivery. A buffer cannot mix different generations or action bindings.

Catch-up and overlap have intentionally different scopes. If only a daily brief's receiver is offline, Monday's attempted delivery may remain ahead of a Friday buffer. If the engine also never evaluated those mornings, latest catch-up may create Friday alone. A freshness-sensitive recipe should configure maximum lateness. There is no replacement-on-newer/supersession policy in this contract. Expiry can discard old work even when no replacement exists.

## 7. Delivery and attempt lifecycle

Schedule control state is `enabled`, `paused`, or `canceled`. `exhausted` is a separate derived fact. Delivery state and immutable attempt evidence are inspected separately.

| Delivery state | Occupies unresolved capacity | Blocks newer work under serialized overlap | Reconciliation/retry behavior |
| --- | --- | --- | --- |
| `waiting` | Yes | Yes when oldest | Eligible for admission after gates pass |
| `inFlight` | Yes | Yes | Await matching result, deadline, or ownership recovery |
| `retrying` | Yes | Yes | Await retry time and gates |
| `blocked` | Yes | Yes | Retain a repairable configuration fault until repair and explicit retry |
| `held` | Yes | Yes | Retain uncertain effect whose replay policy does not authorize repetition |
| `accepted` | No | No | Terminal acceptance at the configured boundary |
| `expired` | No | No | Terminal lateness, no further retries |
| `failed` | No | No | Terminal rejection or exhausted budget, manual retry if retained and eligible |
| `canceled` | No | No | Terminal cancellation/replacement, no retry |

An unattempted `bufferLatest` buffer also occupies unresolved capacity but does not precede the oldest delivery. No second attempt on the same delivery may be logically admitted while its prior attempt remains active. Across schedules and generations, still-active admitted invocations consume attempt concurrency until settlement, deadline, or recovery even if their delivery was canceled or expired. Terminating a local subprocess is best effort and does not undo remote effects.

While paused, time budgets continue to elapse but delivery expiry transitions may be deferred. On resume/reconciliation, first apply cancellation and maximum lateness, then exhausted retry budget, then replay safety, then admission. An in-flight result completing after an expiry boundary is retained as evidence but must not convert expired/canceled work into accepted. A newly observed successful result before terminalization follows the same deadline precedence.

Only explicit refusal before submission for capacity or an absent required target qualifies as `busy` with effect `none`. Count that attempt normally. A `temporaryFailure` may have effect `none` or `possible`. A known no-effect transient failure or busy refusal normally becomes `retrying`. Invalid configuration becomes `blocked`. Permanent rejection becomes `failed`. An exhausted configured budget becomes `failed`. An ambiguous effect becomes `held` or `retrying` according to policy. Every attempt retains its outcome, whether its external effect is known, and any receipt. A later known no-effect failure does not clear uncertainty from an earlier attempt.

Manual retry is allowed for retained failed, blocked, or held deliveries in the current uncanceled definition generation. It uses the same frozen delivery ID and appends a new queue position behind already queued work. It does not promise original chronological ordering. It requests one eligible attempt with `nextAttemptAt` set to the mutation cutoff, overriding prior backoff but not pause, expiry, binding, or concurrency. This deliberate attempt can proceed under `uncertainRetry: hold` once safety or explicit duplicate-risk authorization permits it. A new uncertain result then follows the configured policy, and `hold` still prohibits automatic repetition. Explicit budget extensions are allowed as specified by the interface. They do not reset the original timing origin or receiver deduplication horizon. Repeating an unsafe effect requires explicit acceptance of that risk, not an inference from a larger budget.

### Readiness

The receiver can request one early admission for the latest settled `busy` attempt before its normal retry time. Commit the grant with a mutation receipt. Revalidate the delivery, generation, pinned binding, attempt and refusal. A matching unsettled attempt returns a retryable conflict without consuming the request ID. Reject duplicate, superseded, stale and late signals. Replaying an identical committed request returns its original response.

Waive only that backoff. Keep the fallback time while waiting and consume the grant on admission. Queue order, overlap, pause, capacity, pacing, expiry, budgets, cumulative uncertainty, holds and replay safety still apply. A notification for a recipient or another delivery cannot authorize any other retry. Live discovery can miss a state change behind a cursor. Fallback must work without any signal.

## 8. Retry safety and action contract

Default attempt timeout is 30 seconds. Backoff starts at one second, doubles after retryable failure, caps at five minutes, and multiplies the capped duration by a random factor in [0.5, 1]. Default maximum attempts and total retry duration are unset. Configured attempt limits count admitted invocations and gate additional admission. Reaching the count does not reject success from the final allowed attempt. Retry duration begins at the first admitted attempt, includes pause, blocked time, engine downtime, and invocation time, and is separate from maximum lateness. Its absolute deadline is also enforced during settlement. A successful effect reported after that deadline is retained as evidence while the delivery remains failed for budget exhaustion, unless a prior terminal cancellation or expiry takes precedence.

Every action declares an acceptance boundary and replay safety:

- `repeatSafe`: repeating the same delivery is semantically acceptable or inherently idempotent.
- `deduplicated`: the receiver durably deduplicates the delivery ID for a declared horizon covering retries and completion evidence.
- `unproven`: no safe-repeat guarantee is declared.

The engine trusts the declared contract. It does not prove arbitrary scripts correct. With `uncertainRetry: ifSafe`, known no-effect transient failures retry, while uncertain effects retry only under an applicable safety declaration. With `hold`, all uncertain effects are held. With `always`, callers explicitly accept possible duplication. Defaults and the effective choice must be visible in preview and inspection.

For finite deduplication, conservatively measure its horizon from the first admitted attempt, even if that attempt later proves to have had no effect. This fixed origin keeps the declared safety deadline stable. Once the horizon no longer covers a proposed invocation, the engine cannot call replay safe. Manual retry and budget extensions do not renew that horizon. An explicit unsafe replay can proceed only with that meaning recorded. Stable IDs alone do not create exactly-once external effects.

Each schedule pins an action revision at creation, replacement or explicit rebind. Changing a named action creates a revision for future binding. It does not retarget existing schedules or buffered work. Explicit schedule replacement binds a new revision. Operational credential rotation may preserve a revision only if destination and acceptance/replay semantics remain identical. Pinning configuration does not freeze bytes of an executable on disk or a remote service implementation.

Command actions invoke a literal executable, argument array, and explicit working directory with a JSON envelope on stdin and bounded output. There is no implicit shell. Deliberately configuring a shell is permitted. Exit-result mode accepts successful command completion regardless of ordinary stdout. Structured-result mode interprets the explicit receipt protocol and is required for stronger acceptance boundaries. Do not guess the mode by inspecting printed text. Nonzero exit cannot establish accepted delivery and alone does not prove no effect. Spawn failures known to precede execution can establish no effect. Timeout, crash, malformed required receipt, and lost settlement after invocation are ordinarily uncertain.

The `endpointAccepted` boundary acknowledges intake. At `durablePublication`, a publisher commits the event and supports recovery through its declared retention period. At `durableInput`, a receiver commits attributable input and assumes responsibility for the supported activation behavior. These three boundaries require a matching receipt. An accepted delivery ends automatic scheduling attempts. Agent Inbox may submit further notices while a message remains unread. Reuse of its registration terms does not give these products identical completion rules.

Before admission, skip work that requires a missing handler or credential provider on this owner. Report the affected pins at acquisition and on change. Preserve budgets, holds and expiry. A capable successor can proceed without repair. A configured but defective executable or invalid credential requires durable `blocked` state. Keep healthy work moving beyond entire pages of missing bindings.

Handlers receive the remaining time and an abort signal. HTTP includes credential resolution, connection and acknowledgment in the same attempt budget. A result after either deadline cannot establish timely acceptance. A thrown handler, malformed acknowledgment or missing response after possible submission is `uncertain` with effect `possible`. Only engine checks may establish `canceledBeforeInvocation`. Bound outstanding calls even if they ignore abort, reclaim scheduling capacity at deadline and preserve valid late evidence without allowing an older result to settle a newer attempt. A receiver can still be running during a subsequent invocation.

Agent integrations explicitly bind an exact session, logical agent, or fresh-run launcher. A closed target may remain pending or be launched only according to that binding. Never silently substitute a different session because a path or terminal was reused. An agent-wake adapter must request turn activation as well as queue input. Its busy-session queue and restart guarantees must be documented. The core controls overlap through action acceptance, not through unknown downstream task lifetime.

## 9. Capacity, retention, and inspection

Initial defaults are 10,000 noncanceled schedules, 10,000 unresolved deliveries per instance, 1,000 per schedule, eight active attempts per instance, and one per schedule. `allow` can raise its per-schedule bound up to the instance bound. Evaluation batches cover at most 100 selected occurrences or equivalent bounded reduction work. Dispatch admits at most 50 attempts per second, without a restart burst. Implementations may expose lower or higher explicit deployment limits within documented tested support. Limits are returned by instance inspection.

Capacity overflow preserves the accepted schedule and its unevaluated cursor. It does not silently drop the occurrence or report delivery. Reconciliation and dispatch are fairly interleaved across eligible schedules. Saturation can nevertheless indefinitely delay a healthy destination when unavailable work occupies capacity. Independent progress under permanent saturation is not promised. Expose oldest unevaluated due time, backlog age, blocking capacity, and a recoverable path through settlement, cancellation, expiry, or explicit limit adjustment. Lowering a limit never deletes existing work.

Ordinary cleanup is explicit, defaults to terminal history older than 30 days, and cannot delete unresolved work, active invocation state, receipt tombstones, canceled-ID tombstones, or required deduplication evidence. Retained failed deliveries can be retried until their eligible detailed history is cleaned. Cleanup must report what it removed and the resulting recovery limits. A configured history cap blocks or compacts eligible history under documented policy rather than silently erasing recovery state.

Inspection must distinguish expected nominal time, evaluation progress, occurrence disposition, blocking/held reason, last attempt, next retry, action boundary, and engine health. A configured schedule is not proof of a running engine. An accepted command or publication is not proof of consumer action. A one-time rule may be exhausted with a pending delivery. IDs, counts, and evidence remain machine-readable even when the model-visible cue is one word.

Local filesystem authority is the base trust model. Integrations can restrict instances, schedules, and configured actions. Descriptive owner labels do not authenticate callers. The product does not require a human approval for each schedule. Deployment capabilities govern script execution, launch authority, and management access.

## 10. Recipes and implementation completion

| Recipe | Explicit configuration |
| --- | --- |
| Five-minute watchdog | Fixed cadence, latest catch-up, buffer latest, repeat-safe wake action, explicit cancel when done |
| One-time reminder | Retain overdue occurrence, no automatic expiry, selected durable receiver boundary |
| Current daily brief | Zoned daily time, latest catch-up, buffer latest, caller-selected lateness bound |
| Every period matters | Catch-up all, buffer all or bounded allow, paced recovery |
| Arbitrary script | Command-completion boundary with declared retry safety and an intentional uncertain-replay choice |

A reusable reminder can keep one caller-chosen ID while active, with pause/resume as reversible controls. Resume preserves cadence and recovers elapsed time. A definition update establishes an intentional replacement and can change cadence. After terminal cancel, use a new ID. Old-ID controls cannot touch the replacement. List/lookup aids rediscovery but list-then-create does not guarantee one logical intention under concurrent clients. Atomic aliases and ensure-one operations are outside this contract.

The first implementation must deliver the complete required core and CLI surface, meaningful conformance evidence, and documented local build/snapshot flow. Build a thin end-to-end path first, then complete required policy and authoring combinations. Do not substitute a timer demo for the durable contract. Track acceptance coverage and actual limitations openly. Future adapter designs can evolve without changing these first-delivery completion criteria.
