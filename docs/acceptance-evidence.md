# Acceptance evidence

This draft is **not accepted as conforming**. CLI and snapshot installation tests pass on the selected Node 26 runtime. Full AS conformance remains unverified. Component tests passing on Node 22 do not satisfy that requirement. Loopback HTTP and a pinned MCP Events trial exercise synthetic receivers. Real harness activation, production Events conformance and actual platform suspension remain unverified.

The current implementation targets Node >=26.15.0 with native Temporal and built-in SQLite. No Temporal polyfill or API compatibility shim has been used. Experimental Node 24 results below are provisional evidence, not a supported-runtime substitute.

## Delivery review follow-up

On December 23, 2026, clean commit `0b028526698a156559b03c6273987a381893d116` passed the build, all **331 tests with zero failures or skips**, and the offline adoption comparison against `8fcf133` using the Node 26.15.0 environment below.

- [CLI credential tests](../tests/host.test.mjs) verified exact bearer headers for raw, LF, CRLF, and maximum-length tokens. Malformed or oversized files sent no request. A host provider returning a newline still fails validation.
- [Adoption tests](../tests/adoption.test.mjs) distinguished a live lease, an occupied destination, and invalid JSON on stderr without exposing file paths or input.
- [Rebind tests](../tests/rebind.test.mjs) confirmed that a blocked attempt and its buffer prevent a binding change. Full replacement canceled both deliveries and selected the next recurring time after cutover.
- [HTTP](../packages/adapter-http/test/http.test.mjs), [handler](../packages/core/test/actions.test.mjs), and [command](../packages/adapter-command/test/command.test.mjs) checks verified the [documented attempt codes](delivery-actions.md#diagnose-an-attempt), including invalid acknowledgments and lost replies.

## Issues #14 and #15 delivery and idle recovery

On December 23, 2026, clean commit `ad919ac823eaf004e9f0899929f5f3048786e538` passed the build and **328 tests with zero failures or skips**. The host used macOS arm64, Apple M1 Max, Node 26.15.0, native Temporal, SQLite 3.54.1, time-zone data 2026e and `agent-schedules/sqlite-5`. The tests used disposable instances, synthetic input and loopback receivers. No model inference or live service was involved.

```sh
node scripts/build.mjs
node --test packages/*/test/*.test.mjs tests/*.test.mjs
node scripts/verify-adoption.mjs /absolute/clean/previous-checkout
node scripts/verify-events.mjs /absolute/trusted/sdk-project
```

The last two checks ran separately. The [adoption check](../scripts/verify-adoption.mjs) used the clean source at `8fcf133f730eba204719f9d2ce2e99371907bc00` to create historical and pending work. It compared the copy with the stopped source, including exact mutation replay, historical attempt effects, old pins, progress, outstanding work and refusal by each incompatible engine. The original files stayed intact. This does not test a live cutover.

The [Events trial](../scripts/verify-events.mjs) used already installed `@modelcontextprotocol/client` and `@modelcontextprotocol/server` 2.6.0, protocol `2026-07-28`, and a separate stdio server. It recovered an accepted publication missed before subscription, received live work, resumed with overlap after disconnect and deduplicated three distinct delivery IDs. Clearing old journal content produced an explicit unrecoverable gap. The trial uses a synthetic journal and subscriber. It does not ship an MCP dependency, guarantee a production subscription lifecycle, or establish client activation.

[Idle measurements](idle.md) include the before and after samples, hardware, procedure and SQL plans. During the clean suite the first renewal took 2,001 ms. Cross-process due work reached the adapter in 33, 19 and 10 ms. A separate CLI readiness grant triggered a new attempt in 23 ms during a 60-second backoff. A metadata change woke the owner without granting an attempt. Idle stop took 0.98 ms. With change hints disabled, reconciliation found the work in 1,011 ms. These are observations on this host.

## Issue #12 engine startup and checkpoint attribution

On December 21, 2026, clean commit `4a86f11aaa0bf3496407f3fb0cd21efca5f46864` passed `node scripts/build.mjs` and all **223 tests with zero failures or skips** via `node --test packages/*/test/*.test.mjs tests/*.test.mjs`. The environment was macOS arm64, Node `v26.15.0`, native Temporal, SQLite `3.54.1`, time-zone data `2026e`, and storage format `agent-schedules/sqlite-4`.

- A real-time probe stopped the CLI with `SIGSTOP` just after SQLite committed epoch 1, before any output. After 10.36 seconds a second process had acquired epoch 2. On resume, the CLI from `2384e97` emitted its successor's identity. The rebuilt CLI emitted its own epoch 1 and original owner ID. Both exited 5 with `ownerChanged` and left the successor in control.
- The [startup tests](../tests/engine-startup.test.mjs) and [cleanup tests](../tests/operation-cleanup.test.mjs) exercise rollback and immediate retry, loss of the commit response, the calendar scan limit, and a first loop failure with committed ownership. The [crash test](../tests/engine-startup-recovery.test.mjs) kills one process after a local command writes evidence but before settlement, then kills its successor after acquisition and before startup output. With a controlled clock, an early retry failed and one of two contenders won at expiry. The unsettled attempt became uncertain and its delivery stayed held. No second command ran.
- With the clock held fixed, an idle successor inherited the previous owner's timestamp and epoch. Its first evaluation changed the attributed epoch while the timestamp stayed the same. [Calendar refresh](../tests/calendar-refresh.test.mjs) also records the writer. A separate probe used the actual `2384e97` driver between two updated owners. With identical timestamps and owner IDs, attribution stayed null after the older writer until epoch 3 committed another checkpoint.

### Acquisition write-lock time

Two copies of the same synthetic SQLite store contained 10,000 due schedules, 10,000 unresolved deliveries, eight active attempts, 20,000 accepted deliveries, and 20,000 settled attempts. With WAL and full synchronization, the probe timed `acquireLease:beforeWrite` just after `BEGIN IMMEDIATE` through `acquireLease:afterCommit`. It alternated driver order, discarded 20 warmups per driver, and measured 200 foreground acquisitions per driver. The probe checked the returned counts and schedule limit on every updated acquisition.

| Driver | Median | 95th percentile |
| --- | ---: | ---: |
| `2384e97` | 0.079 ms | 0.108 ms |
| `4a86f11` | 0.990 ms | 1.025 ms |

This measures warm local lock time without competing writers. It excludes lock wait, release, and reads outside acquisition. Bounded steps skip the startup counts. These checks leave contention under sustained load, actual host sleep, and agent activation unverified.

## Issue #10 SQLite inspection under contention

On December 18, 2026, clean commit `398b0875d21fb19b8208e5c5d3a2e00643d8df3d` passed `node scripts/build.mjs` and all **217 tests with zero failures or skips** via `node --test packages/*/test/*.test.mjs tests/*.test.mjs`. The run used macOS 26.6.2 arm64, Node 26.15.0, SQLite 3.54.1, native Temporal, and time zone data 2026e. Both new regressions failed against the driver from `b57a1efd`.

- The [CLI test](../packages/cli/test/cli.test.mjs) reads the same instance before, during, and after an exclusive lock held by a separate process. With the lock held, the baseline reported `FORMAT_UNSUPPORTED` and exit 2. The fix reports `STORAGE_UNAVAILABLE`, `retryable: true`, `outcome: "noEffect"`, and exit 3. The successful reads returned identical instance data. A separate CLI probe also confirmed the change for `schedule get`.
- The [driver test](../packages/storage-sqlite/test/storage.test.mjs) injects `SQLITE_BUSY_RECOVERY` (261) during statement preparation to check the error mapping independently of timing. Existing tests still confirm that rejected formats and mismatched identities leave database and WAL bytes intact.
- An SDK probe blocked `updateInstanceSettings` with the same exclusive lock. After release, the request had no receipt and the instance was unchanged. Retrying the same request committed revision 2. Repeating it returned the saved result with `replayed: true`.
- A separate local experiment used a copy of a synthetic instance and its 67,584,512-byte WAL without the shared-memory index. While a second process rebuilt the index, the baseline driver's format query raised real SQLite code 261 and the driver reported `FORMAT_UNSUPPORTED`. In the same recovery window, the patched SDK's `getInstance` succeeded in 28 ms. A subsequent read matched the original instance. The 100 ms busy timeout applies per lock attempt. The observed duration depends on timing and host load.

## Issue #8 ownership loss verification

Implementation `f0aca72ca05bdbafd8d2a52b2092d4be146f5366` passed the build and all **215 tests with zero failures or skips** on December 16, 2026, using macOS arm64, Node `v26.15.0`, native Temporal, and SQLite `3.54.1`. The storage format remains `agent-schedules/sqlite-4`. Run `node scripts/build.mjs` followed by `node --test packages/*/test/*.test.mjs tests/*.test.mjs` with the installed runtime.

On baseline `a4074ceaf6e7e2e89dee44888c2031dfdc37498b`, pausing an idle foreground CLI process with `SIGSTOP` for 10.5 seconds left an expired lease at epoch 1. After `SIGCONT` the process exited 5 with `ENGINE_BUSY` and outcome `unknown`. The error gave only the expected ownership. After conditional release, status showed `stopped` with no owner at epoch 1.

The same experiment against the fix used a fresh SQLite instance for each run, default settings, a real clock, and no scheduled actions. Both runs retained exit 5 and the original error code and outcome.

| Before resuming the old engine | Terminal renewal observation | Subsequent status |
| --- | --- | --- |
| No competitor | `leaseExpired`, matching ID and epoch 1, check 540 ms after expiry | Stopped at epoch 1 |
| A second SDK engine acquired the lease | `ownerChanged`, successor ID and epoch 2 | Successor still running at epoch 2 |

The [19 regression cases](../tests/engine-ownership-loss.test.mjs) use isolated SQLite storage, a controlled clock, and injected adapters where applicable. Seventeen failed on the baseline. Acquisition refusal and opaque error details already passed. Coverage includes exact expiry, owner ID reuse, absent and oversized evidence, release and observation faults, rejected invocation checks, and settlement after an adapter failure. In two concurrent cases, the first settlement lost ownership while a second admission or final check was returning. Each case made one adapter call, retained both attempt IDs, and recovered both attempts with no additional invocation.

A synthetic driver also supplied a large decimal epoch near the 2,048-byte observation limit. The first implementation accepted the input before UTC normalization and classification expanded it. Final observations of exactly 2,048 bytes now pass. Those that would reach 2,049 or 2,054 bytes yield a bounded unknown cause.

These checks exercise process suspension and controlled engine races. They leave host sleep, real external effects during takeover, and renewal under growing load unverified.

## Issue #6 schedule history verification

Implementation commit `c76fb2abbd9e88e3c1de901dba5a339b53c09bd1` scopes delivery and attempt pagination to an exact schedule before the candidate limit. Its regression suite is [history-pagination.test.mjs](../tests/history-pagination.test.mjs). On December 16, the build and full authored suite passed **196 tests, 0 failures, 0 skips** on Node `v26.15.0`, macOS/arm64, SQLite `3.54.1`, and native Temporal. All ten added history tests pass. The commands use installed tooling and fetch no dependencies:

```sh
node scripts/build.mjs
node --test packages/*/test/*.test.mjs tests/*.test.mjs
node scripts/measure-history-index.mjs
```

The independent SDK reproduction on baseline `627239c` used a fresh SQLite instance, virtual clock, and an adapter accepting every invocation. It settled 1,280 background interval deliveries in forty batches of 32, then one one-time target delivery, canceled the target, and confirmed no pending target work. At limit 80, both history operations needed 17 calls for the target (16 empty pages then one item) and 17 empty calls for an absent ID. With the fix, each case needs one call. These are SDK call counts, not latency measurements or evidence of agent activation.

Regressions vary unrelated history through 0, 80, and 1,280 completed deliveries/attempts. They cover later unrelated records, full and partial scoped pages, extra filter budgets, changed page limits, restart, later matching inserts, live history removal, byte-limited continuation, numeric positions beyond safe integer range, selector/cursor validation, cross-history rejection, and unchanged unscoped behavior. The captured upper position belongs to the exact schedule, so later unrelated history cannot create a redundant empty final page.

SQLite plans for both history collections use `SEARCH records USING INDEX records_schedule_position (collection=? AND schedule_id=?)`. The scoped upper lookup uses the same covering index. Neither needs a temporary ordering B-tree. This proves indexed schedule scoping and order, not constant work at arbitrarily deep positions within one schedule. The index covers non-null schedule associations and leaves actions and mutation receipts out. Existing indexes serving state/retention queries remain.

The [repeatable local index microbenchmark](../scripts/measure-history-index.mjs) ran seven alternating pairs of fresh databases with and without only this index. Each pair stored 1,280 deliveries, 1,280 attempts, 20 schedules, 20 actions, and 200 receipts. History insertion and settlement used the production driver's upsert shape in transactions of 32 delivery/attempt pairs, with WAL and FULL synchronous commits. Synthetic bodies isolate index cost rather than full scheduler throughput. All database sizes were measured after a WAL checkpoint.

| Measurement | Without index | With index |
| --- | --- | --- |
| Database size | 1,445,888 bytes | 1,548,288 bytes |
| New index storage | 0 bytes | 102,400 bytes |
| History insert time, median (range) | 34.10 ms (33.95-35.86) | 39.87 ms (39.22-44.71) |
| Settlement upsert time, median (range) | 30.75 ms (30.07-32.29) | 31.45 ms (31.10-35.25) |

The index adds about 100 KiB and 5.77 ms of median insertion cost for this bounded fixture. These local measurements are not production performance guarantees. Body sizes, history distribution, filesystem, and concurrent activity affect results.

The required index changes the stored format to `agent-schedules/sqlite-4`. Earlier formats, including `sqlite-3`, are rejected without modifying their data. There is no automatic migration, conversion, or reset. Adopting this commit for an existing instance requires a separate deliberate data transition. No live instance or integration was changed, and the broader acceptance limitations above remain.

## PR #5 cleanup follow-up verification

The integration review identified a second failure boundary: closing an owned store could replace the bounded engine step's structured startup error. The follow-up build and full authored suite pass **186 tests, 0 failures, 0 skips** on Node `v26.15.0`, macOS/arm64, SQLite `3.54.1`, with native Temporal. The [fourteen cleanup regression cases](../tests/operation-cleanup.test.mjs) cover bounded and foreground primary-error preservation, successful engine/management/read operations followed by cleanup failure, caller-owned handles, guaranteed cleanup when error-envelope construction fails, finalized stop results, retained and bounded uncertain-attempt evidence, conservative raw-error handling, and a separate CLI process with both counter-read and close faults. Six of the original seven cleanup cases failed before this correction. The caller-owned-store control already passed.

The known failed envelope now survives cleanup unchanged. A successful operation followed by cleanup failure returns a bounded error with engine status or mutation-receipt recovery details. Unknown runtime failures no longer default to `noEffect`, while proven input rejection retains that outcome. No ownership, lease-expiry, or delivery policy changed.

## Issue #4 engine failure verification

On December 16, 2026, the build and full authored suite passed **172 tests, 0 failures, 0 skips** with this change. Environment: Node `v26.15.0`, macOS/arm64, native Temporal, SQLite `3.54.1`, time-zone data `2026e`, and storage format `agent-schedules/sqlite-3`. No dependencies were downloaded. This run supersedes the older entries below that describe authored Node 26 recurrence and engine tests as unrun. The remaining conformance scenarios and integration limitations still apply.

```sh
node scripts/build.mjs
node --test packages/*/test/*.test.mjs tests/*.test.mjs
```

The ten startup regression cases at the time covered proven precommit refusal, ambiguous acquisition response, post-acquisition counter/status read failures, safe classification of raw runtime errors, preservation of startup evidence when closing the owned store fails, bounded-step startup, first-loop failure before delivery, final-status failure, and the issue's CLI preload reproduction. The original eight cases failed before the correction and pass afterward.

These tests establish invocation-level error reporting against real isolated SQLite storage and a separate CLI process. A confirmed acquisition reports `unknown` with its expected owner and epoch. A known refusal remains `noEffect`. At that revision, failed startup left an acquired lease to expire. [Issue #12](#issue-12-engine-startup-and-checkpoint-attribution) moves the startup reads into acquisition. This reporting fix doesn't establish normal-load failure frequency or reliable agent activation.

## Issue #2 snapshot verification

Clean source commit `323019457342400b8581034db89845b3fa455fbf` passed **6 tests, 0 failures, 0 skips** on December 15, 2026. Environment: Node `v26.15.0`, macOS/arm64, native Temporal, SQLite `3.54.1`, time-zone data `2026e`, storage format `agent-schedules/sqlite-3`. This evidence update changes no tested source.

```sh
# Run with Node 26.15.0.
node --test packages/cli/test/cli.test.mjs
```

The suite builds and packages the local source, installs it into an unused directory, removes the original snapshot, and invokes the installed command from another working directory. The installed CLI's storage formats, source commit, dirty state, and contract digest match the snapshot manifest. Fixture tests also cover relative links, file modes, and refusal of existing files, directories, and symlinks without modifying them.

A separate minimal filesystem reproduction on the same runtime confirmed the original existing-root copy fails with `ERR_FS_CP_EEXIST`, while the fixed per-entry copy succeeds. The manifest now derives its format from the SQLite driver. These results address [issue #2](https://github.com/aaronccasanova/agent-schedules/issues/2). They do not establish full recurrence, engine, harness, or suspension conformance. No project dependencies were downloaded.

## PR feedback verification

All four [reported findings](https://github.com/aaronccasanova/agent-schedules/pull/1#issuecomment-7753170978) have regression coverage and fixes in source commit `4ca96416f84e8e15511a49c02baa3556ac3c7d26`. Both commands below ran on that clean commit on December 15, 2026. This evidence-only follow-up changes no tested source.

- Node `v22.23.2`: **111 pass, 0 fail, 27 skip**, 138 total. Environment: macOS/arm64, SQLite `3.51.3`, time-zone data `2026a`. The 27 skips are the prior 17, nine calendar-refresh cases, and one latest-dispatch regression requiring Temporal.
- Already-installed Node `v24.22.1` with `--harmony-temporal`: **34 pass, 0 fail, 0 skip** across the two focused regression files. Environment: macOS/arm64, SQLite `3.53.4`, time-zone data `2026e`. These tracked tests use canonical stored definitions and an injected zone resolver. They do not establish compatibility of public time-rule normalization with this unsupported runtime.

```sh
node --test packages/adapter-command/test/command.test.mjs packages/storage-sqlite/test/storage.test.mjs packages/core/test/lifecycle.test.mjs packages/core/test/coverage.test.mjs packages/core/test/validation.test.mjs packages/core/test/schema-integration.test.mjs packages/cli/test/cli.test.mjs tests/conformance.test.mjs tests/regressions.test.mjs tests/calendar-refresh.test.mjs
# Select the already-installed Node 24.22.1 binary explicitly for this provisional command.
node --harmony-temporal --test tests/regressions.test.mjs tests/calendar-refresh.test.mjs
```

| Finding | Regression evidence |
| --- | --- |
| Retry while an older attempt remains active | Engine rejects the manual extension even with explicit duplicate-risk acceptance. SQLite independently rejects a second same-delivery admission. Late results preserve failed disposition and evidence. Pure lifecycle cases cover known accepted effects without receipts, conclusively no-effect results, and older uncertainty. |
| Replay begins past its deduplication horizon | Engine tests cross the exact and just-past boundary after the admission commit. Negative controls cover before-boundary, explicit risk, always, no-effect, repeat-safe, and unlimited-horizon cases. Real command tests cross the horizon during credential loading and accept completion after a timely start. |
| Earlier calendar mapping missed after restart | A real SQLite reopen plus full engine test invokes at the new 07:00 mapping and accepts before 07:10 expiry. Eight additional cases cover later mapping, paused/exhausted/blocked caches, partial reductions, fixed historical coverage, conditional writes, and owner fencing. |
| Newly materialized work missed after queue wrap | A one-minute latest schedule with batch size one dispatches its four-occurrence recovery range during the second step, after an earlier successful step. The rotating calendar-refresh regression also verifies dispatch and durable refresh progress through three short sessions with 2,000 canceled records. |

All tracked ESM files passed syntax checks. Whitespace and private-path scans passed. Storage format is now `agent-schedules/sqlite-3`, intentionally rejecting earlier draft layouts. Node 26 validation, build/snapshot verification, genuine harness activation, and real suspension remain unperformed. No toolchain or dependency was downloaded for this feedback work.

## Earlier component checkpoint

Run date: December 15, 2026. Tested source commit: `fe7d225195f106776674b222c7e72edfc136fc58`, with a clean worktree before execution. The command below passed **87 tests, with 0 failures and 17 explicit skips** (104 total). Environment: Node `v22.23.2`, `darwin arm64`, SQLite `3.51.3`, time-zone data `2026a`, storage format `agent-schedules/sqlite-2`, command adapter plus explicitly synthetic adapters in fixtures. Native recurrence was excluded. All tracked ESM files also passed Node syntax checks. This report-only follow-up changes no tested source. These results remain provisional and do not represent a successful supported-runtime build or full test run.

```sh
node --test packages/adapter-command/test/command.test.mjs packages/storage-sqlite/test/storage.test.mjs packages/core/test/lifecycle.test.mjs packages/core/test/coverage.test.mjs packages/core/test/validation.test.mjs packages/core/test/schema-integration.test.mjs packages/cli/test/cli.test.mjs tests/conformance.test.mjs tests/regressions.test.mjs
```

The 17 skips comprise 14 native conformance cases, full emitted-schema integration, Temporal definition normalization, and snapshot relocation. The separate recurrence suite has 22 authored native Temporal cases and was not run. No successful `pnpm build`, full `pnpm test`, or snapshot installation result is claimed.

## Evidence types

- [Storage tests](../packages/storage-sqlite/test/storage.test.mjs) use real SQLite files and real child process exits at transaction fault hooks. They verify complete before/after states on reopen. They do not establish power-loss durability or engine crash recovery after an independent external effect.
- [Command tests](../packages/adapter-command/test/command.test.mjs) launch actual local commands. One detached descendant records an effect after its wrapper is killed. These are command behavior tests, not agent activation tests.
- [Lifecycle tests](../packages/core/test/lifecycle.test.mjs) exercise pure transitions. [Coverage tests](../packages/core/test/coverage.test.mjs) use synthetic original mappings without consulting Temporal. Neither category proves complete transactional engine behavior.
- [Calendar refresh tests](../tests/calendar-refresh.test.mjs) use real SQLite reopen, canonical seeded definitions, injected mappings, and a synthetic adapter. They pass in the December 16 Node 26 run. The earlier experimental Node 24 result is historical evidence.
- [Regression tests](../tests/regressions.test.mjs) combine real SQLite with synthetic stored records, in-process adapters, and injected clocks/failures. They isolate review findings without substituting for recurrence conformance.
- [Native conformance tests](../tests/conformance.test.mjs) use real isolated SQLite and an in-process adapter with a separate envelope log. Their restart helper creates a new scheduler object, not a new operating-system process. The authored cases pass in the December 16 Node 26 run.
- [Schema integration](../packages/core/test/schema-integration.test.mjs) executes real non-Temporal instance/action/receipt operations. Its native case also invokes a real local command and passes in the December 16 Node 26 run. It does not invoke a real agent harness.
- [CLI tests](../packages/cli/test/cli.test.mjs) pass on Node 26.15.0, including parsing/envelopes and snapshot build, installation, relocation, and manifest agreement. [Recurrence tests](../packages/core/test/recurrence.test.mjs) require native Temporal and pass in the December 16 Node 26 run.

## Scenario map

The [acceptance specification](spec/acceptance.md) remains authoritative. `P22` below means provisional evidence from Node 22. Every row remains **incomplete** for final acceptance unless its optional integration is explicitly outside the advertised capabilities. Test names containing AS identifiers cover only the behavior actually asserted.

| ID | Scenario | Existing evidence | Remaining acceptance work |
| --- | --- | --- | --- |
| AS-001 | Fixed cadence/latest | Native conformance varies batch sizes 1, 2, and 100. | Run native suite and add delayed completion at 10:18 without moving the 10:20 cadence. |
| AS-002 | Bounded latest reduction | Durable range cutoff and mapping prefix are implemented. Three-slot batch test is authored. | Large ranges, actual process crashes between batches, advancing cutoff clock, and no early dispatch. |
| AS-003 | Replay-all/backpressure | P22 storage capacity rollback. Native two-slot drain test authored. | Native run, identity comparison across process restart, parallel completion order, and dispatch bounds. |
| AS-004 | Skip tolerance | Native exact-tolerance and one-time exemption test authored. | 100 ms and just-beyond-boundary cases, skipped inspection, and retained retry aging. |
| AS-005 | One-time survival | Native overdue/held restart case authored. | Unavailable target across a stopped engine/process restart, plus exhausted-but-unaccepted inspection. |
| AS-006 | Lateness/coalescing | P22 lifecycle precedence and late evidence. Native late acceptance test authored. | Three-slot ten-minute grouping, exact boundary, receiver timestamp, and invocation/buffer concurrency. |
| AS-007 | Calendar boundaries | 22 native recurrence cases cover selectors, invalid dates, gaps, folds, and Apia. P22 coverage tests retain colliding identities. | Run native recurrence and carry collisions through durable evaluation/overlap. |
| AS-008 | Clock/zone changes | P22 pinned coverage preserves original mappings. Experimental Node 24 verifies future-cache refresh across reopen and preserves partial/historical mappings. Native historical interior/zone/generation/retirement case authored. | Run native integration, forward/backward engine clocks, and persisted prefix recovery across zone change. |
| AS-009 | Deadline guards | P22 real command timeout with independently injected UTC/elapsed guards, rollback, admission delay, and late receipt. | Integrated engine clock matrix and explicit sleep models. These tests do not establish actual suspension behavior. |
| AS-010 | Receipt-first replay | P22 actual SQLite reopen/replay and action receipt replay after revision changes. Native relative-time case authored. | Native relative-time run and complete caller-lost-response sequence. |
| AS-011 | Retired identities | Native receipt retirement and canceled-ID nonreuse case authored. | Changed intent after retirement, exact retention boundary, replacement ID isolation, and process restart. |
| AS-012 | Conditional controls | P22 two-connection CAS. Native pause/cancel race and sequential control schema cases authored. | Complete update/pause/resume/cancel race, generation invariants, retained work, and winning-control replay. |
| AS-013 | Definition replacement | Native nominal-cutoff/anchor/action-generation case authored. | Old admitted invocation completing after replacement and stale settlement against replacement state. |
| AS-014 | Cancel/dispatch races | P22 storage cancellation fences invocation, retains active capacity, and rejects stale tokens. Real adapter pre/post-invocation abort checks. | Integrated scheduler pause points before admission, after admission, and after actual effect with restart. |
| AS-015 | Manual retry | P22 capacity, active-attempt exclusion, hold behavior, accepted-effect risk, and safety horizon. Native unsafe held retry/identity case authored. | Failed/blocked/held variants, queue tail, frozen envelope, renewed hold, obsolete generation, and cumulative grants. |
| AS-016 | Retry budgets | P22 final-attempt acceptance, duration/expiry precedence, seeded capped jitter, and command timeout. | Durable total duration across pause/block/downtime/invocation and before/at/after settlement boundaries. |
| AS-017 | Uncertainty policy | P22 malformed/nonzero/timeout/signal command evidence and inherited uncertainty. [Issue #12](#issue-12-engine-startup-and-checkpoint-attribution) covers a real crash after an unproven command effect and recovery to held. | Full durable ifSafe/always/hold matrix and later no-effect failure. |
| AS-018 | Dedup horizon | P22 original first-attempt horizon, final invocation boundary, post-credential start guard, timely-start/late-completion, and explicit-risk controls. | A real local durable receiver/effect ledger, lost receipt, same-ID no-duplicate replay, horizon expiry, and restart. |
| AS-019 | Latest buffer | Native oldest blocked delivery plus one mutable buffer case authored. P22 compact coverage merge preserves omitted dates. | Frozen binding/envelope comparisons, held variant, terminal releases, and active-invocation interactions. |
| AS-020 | Terminal vs active | P22 active capacity survives cancellation and retry-duration expiry. Same-delivery admission is atomically excluded while its prior attempt is active. Current-owner late acceptance evidence survives prior timeout settlement without reviving disposition. | Integrated cancellation/expiry with outstanding invocation and ownership transfer, replacement attempt isolation. |
| AS-021 | Freshness recipe | Native short interval buffer analogue authored. | Full zoned weekday recipe with engine running versus stopped, then explicit ten-hour lateness. |
| AS-022 | Pinned revisions | P22 action revision lookup/replay and credential reread. Native explicit schedule rebind case authored. | A-buffer retention after B is registered, cross-binding coalescing rejection, and integrated credential rotation. |
| AS-023 | Transaction crashes | P22 real subprocess exits before/after management, evaluation, admission, and settlement commits. Initialization throws/recovery and bounded SQLITE_BUSY tested. [Issue #10](#issue-10-sqlite-inspection-under-contention) covers busy inspection and WAL recovery. [Issue #12](#issue-12-engine-startup-and-checkpoint-attribution) covers crashes after command execution and acquisition, plus a lost acquisition response. | Crash before invocation, other uncertain commits, and frozen delivery replay. |
| AS-024 | Ownership/fencing | P22 lease and contention tests. [Issue #8](#issue-8-ownership-loss-verification) adds two live idle engines, rejected ownership observations, and overlapping dispatch checks. [Issue #12](#issue-12-engine-startup-and-checkpoint-attribution) covers takeover before startup output and conditional release. | Real effect and stale settlement during takeover, renewal under growing history/load. |
| AS-025 | Saturation | P22 capacity rejection, retry capacity, paused-prefix dispatch, and durable calendar-refresh rotation through canceled history. Experimental Node 24 verifies materialization after queue wrap. Native A-only capacity case authored. | Healthy schedule B behind saturated A, backlog inspection, supported release/restart, and dispatch/per-schedule limits. |
| AS-026 | Cleanup | P22 1,205-attempt chunk retirement, public HISTORY_RETIRED, newly eligible schedule continuation, tombstone schema, and indexed bounded candidates. | Full unresolved/active/campaign/dedup evidence matrix, cursor invariants, and native retired-occurrence query. |
| AS-027 | Missed activation | P22 tombstone schema, pinned interior coverage, indexed historical queries, and retained/retired lookup despite a failing current rule. Native historical nominal query test authored. [Issue #12](#issue-12-engine-startup-and-checkpoint-attribution) verifies checkpoint attribution across idle ownership changes. | All unevaluated/capacity/skipped/expired/retrying/held/accepted explanations. Resolve the skipped-reason vocabulary. The delivery now exposes its replay deadline. |
| AS-028 | Command protocol | P22 all 19 command cases pass with actual local subprocesses, literal inputs, receipt validation, bounded capture, credentials, deadlines, and descendant effects. | The Node 26 suite above also covers busy and invalid outcomes. Synthetic receipts establish no real receiver guarantee. |
| AS-029 | Equivalent surfaces | P22 strict schemas and non-Temporal management. Node 26 CLI input modes, byte/UTF-8 guards, and installed snapshot provenance pass. Native authored batch and full schema cases authored. | Library/CLI/authored/thin-agent-tool equivalence for all required time rules, previews, and no-mutation rejection. |
| AS-030 | Events adapter | Optional pinned SDK trial above. Accepted history, live overlap, reconnect and retention gap exercised. | Production lifecycle and expired subscriptions remain unverified. |
| AS-031 | Idle-agent activation | No genuine harness exercised. | Attributable queued input, actual turn request/activation, periodic repeat, and cancellation in a real integration. |
| AS-032 | Busy/closed targets | No genuine busy/closed/restarted harness exercised. | Real queue/coalescing/defer/durability, accepted-input recovery, exact binding, and explicit launcher capability. |
| AS-033 | Fresh-run launch | No fresh-run integration advertised or exercised. | Required only for a claimed launcher: actual started run, lost receipt, dedup/repetition behavior, and separate completion evidence. |
| AS-034 | Platform suspension | P22 injected clocks on macOS only. No host suspension performed. | Real macOS and Linux outstanding-attempt/cadence suspension, UTC/live clock records, and documented Linux rollback limitation. |
| AS-035 | Bounded responses | P22 canonical byte limits, defaults expansion, bounded CLI reads. Native cursor filtering/upper-bound/cross-operation case authored. | Oversized valid mutation and atomic batch rejection receipts, byte-full page continuation, unfit item, cross-history, and actual restart. |
| AS-036 | Mixed host | [Host tests](../tests/host.test.mjs) pass in foreground and step modes with all three actions. [CLI tests](../packages/cli/test/cli.test.mjs) verify the relocated snapshot, schemas and adoption entry point. | Real supervisors must decide how to handle a skipped binding. |
| AS-037 | Evidence and deadlines | [HTTP](../packages/adapter-http/test/http.test.mjs), [commands](../packages/adapter-command/test/command.test.mjs), [handler validation](../packages/core/test/actions.test.mjs) and host tests pass, including clock stalls, abandonment limits, provider repair, lease loss and late evidence. | Loopback and local processes only. No independent receiver assurance. |
| AS-038 | Readiness | [Readiness](../tests/readiness.test.mjs), [ordered discovery](../tests/history-pagination.test.mjs) and [idle tests](../tests/engine-idle.test.mjs) pass, including restart, pending signals, concurrency, fallback and cross-process wakeups. | Live traversal permits state changes behind its cursor. |
| AS-039 | Binding changes | [Rebind tests](../tests/rebind.test.mjs) pass for progress, races, bounded failure review, exact authorization, atomic rejection and replay. | A full authorization must fit the documented bounds. |
| AS-040 | Adoption | [Source and damage checks](../tests/adoption.test.mjs) and the previous-engine comparison pass. | Offline only. Integrity checks cannot detect arbitrary application-level corruption. |
| AS-041 | Idle work | [Measurements](idle.md), [indexed due and readiness queries](../tests/history-pagination.test.mjs), and [deferred retry, renewal, and missed resume checks](../tests/engine-idle.test.mjs). | No cross-platform timing or suspension guarantee. |
| AS-042 | Durable handoffs | [Crash matrix](../tests/durable-handoffs.test.mjs) passes all 16 combinations of two actions, two boundaries and four kill points, plus reconnect and gap checks. The separate SDK trial passed. | No model inference or real harness activation. |

## Open alignment and next validation

The nested occurrence reason still needs an explicit skipped disposition code in the closed enum. See [implementation boundaries](implementation.md).

The newest run supersedes earlier counts and provisional runtime notes. The scenario map distinguishes historical component evidence from new integration checks. Full conformance still requires the remaining scenarios above, including separate real harness and suspension exercises.
