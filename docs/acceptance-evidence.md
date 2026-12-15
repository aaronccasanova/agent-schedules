# Acceptance evidence

This draft is **not accepted as conforming**. Every applicable AS scenario is currently **not exercised on the selected Node 26 runtime**. Component tests passing on Node 22 do not satisfy that requirement. HTTP/MCP Events, real harness activation, and actual platform suspension have no acceptance claim.

The current implementation targets Node >=26.15.0 with native Temporal and built-in SQLite. No Temporal polyfill or substitute runtime has been used.

## Provisional component run

Run date: December 15, 2026. Tested source commit: `fe7d225195f106776674b222c7e72edfc136fc58`, with a clean worktree before execution. The command below passed **87 tests, with 0 failures and 17 explicit skips** (104 total). Environment: Node `v22.23.2`, `darwin arm64`, SQLite `3.51.3`, time-zone data `2026a`, storage format `agent-schedules/sqlite-2`, command adapter plus explicitly synthetic adapters in fixtures. Native recurrence was excluded. All tracked ESM files also passed Node syntax checks. This report-only follow-up changes no tested source. These results remain provisional and do not represent a successful supported-runtime build or full test run.

```sh
node --test packages/adapter-command/test/command.test.mjs packages/storage-sqlite/test/storage.test.mjs packages/core/test/lifecycle.test.mjs packages/core/test/coverage.test.mjs packages/core/test/validation.test.mjs packages/core/test/schema-integration.test.mjs packages/cli/test/cli.test.mjs tests/conformance.test.mjs tests/regressions.test.mjs
```

The 17 skips comprise 14 native conformance cases, full emitted-schema integration, Temporal definition normalization, and snapshot relocation. The separate recurrence suite has 22 authored native Temporal cases and was not run. No successful `pnpm build`, full `pnpm test`, or snapshot installation result is claimed.

## Evidence types

- [Storage tests](../packages/storage-sqlite/test/storage.test.mjs) use real SQLite files and real child process exits at transaction fault hooks. They verify complete before/after states on reopen. They do not establish power-loss durability or engine crash recovery after an independent external effect.
- [Command tests](../packages/adapter-command/test/command.test.mjs) launch actual local commands. One detached descendant records an effect after its wrapper is killed. These are command behavior tests, not agent activation tests.
- [Lifecycle tests](../packages/core/test/lifecycle.test.mjs) exercise pure transitions. [Coverage tests](../packages/core/test/coverage.test.mjs) use synthetic original mappings without consulting Temporal. Neither category proves complete transactional engine behavior.
- [Regression tests](../tests/regressions.test.mjs) combine real SQLite with synthetic stored records, in-process adapters, and injected clocks/failures. They isolate review findings without substituting for recurrence conformance.
- [Native conformance tests](../tests/conformance.test.mjs) use real isolated SQLite and an in-process adapter with a separate envelope log. Their restart helper creates a new scheduler object, not a new operating-system process. All are currently skipped.
- [Schema integration](../packages/core/test/schema-integration.test.mjs) executes real non-Temporal instance/action/receipt operations. Its native case would also invoke a real local command, but not a real agent harness.
- [CLI tests](../packages/cli/test/cli.test.mjs) exercise parsing/envelopes. Snapshot relocation is authored but unrun. [Recurrence tests](../packages/core/test/recurrence.test.mjs) require native Temporal and remain unrun.

## Scenario map

The [acceptance specification](spec/acceptance.md) remains authoritative. `P22` below means provisional evidence from Node 22. Every row remains **not exercised** for final acceptance unless its optional integration is explicitly outside the advertised capabilities. Test names containing AS identifiers cover only the behavior actually asserted.

| ID | Scenario | Existing evidence | Remaining acceptance work |
| --- | --- | --- | --- |
| AS-001 | Fixed cadence/latest | Native conformance varies batch sizes 1, 2, and 100. | Run native suite and add delayed completion at 10:18 without moving the 10:20 cadence. |
| AS-002 | Bounded latest reduction | Durable range cutoff and mapping prefix are implemented. Three-slot batch test is authored. | Large ranges, actual process crashes between batches, advancing cutoff clock, and no early dispatch. |
| AS-003 | Replay-all/backpressure | P22 storage capacity rollback. Native two-slot drain test authored. | Native run, identity comparison across process restart, parallel completion order, and dispatch bounds. |
| AS-004 | Skip tolerance | Native exact-tolerance and one-time exemption test authored. | 100 ms and just-beyond-boundary cases, skipped inspection, and retained retry aging. |
| AS-005 | One-time survival | Native overdue/held restart case authored. | Unavailable target across a stopped engine/process restart, plus exhausted-but-unaccepted inspection. |
| AS-006 | Lateness/coalescing | P22 lifecycle precedence and late evidence. Native late acceptance test authored. | Three-slot ten-minute grouping, exact boundary, receiver timestamp, and invocation/buffer concurrency. |
| AS-007 | Calendar boundaries | 22 native recurrence cases cover selectors, invalid dates, gaps, folds, and Apia. P22 coverage tests retain colliding identities. | Run native recurrence and carry collisions through durable evaluation/overlap. |
| AS-008 | Clock/zone changes | P22 pinned-coverage tests preserve original mappings. Native historical interior/zone/generation/retirement case authored. | Run native integration, forward/backward engine clocks, and persisted prefix recovery across zone change. |
| AS-009 | Deadline guards | P22 real command timeout with independently injected UTC/elapsed guards, rollback, admission delay, and late receipt. | Integrated engine clock matrix and explicit sleep models. These tests do not establish actual suspension behavior. |
| AS-010 | Receipt-first replay | P22 actual SQLite reopen/replay and action receipt replay after revision changes. Native relative-time case authored. | Native relative-time run and complete caller-lost-response sequence. |
| AS-011 | Retired identities | Native receipt retirement and canceled-ID nonreuse case authored. | Changed intent after retirement, exact retention boundary, replacement ID isolation, and process restart. |
| AS-012 | Conditional controls | P22 two-connection CAS. Native pause/cancel race and sequential control schema cases authored. | Complete update/pause/resume/cancel race, generation invariants, retained work, and winning-control replay. |
| AS-013 | Definition replacement | Native nominal-cutoff/anchor/action-generation case authored. | Old admitted invocation completing after replacement and stale settlement against replacement state. |
| AS-014 | Cancel/dispatch races | P22 storage cancellation fences invocation, retains active capacity, and rejects stale tokens. Real adapter pre/post-invocation abort checks. | Integrated scheduler pause points before admission, after admission, and after actual effect with restart. |
| AS-015 | Manual retry | P22 capacity regression, hold behavior, and safety horizon. Native unsafe held retry/identity case authored. | Failed/blocked/held variants, queue tail, frozen envelope, renewed hold, obsolete generation, and cumulative grants. |
| AS-016 | Retry budgets | P22 final-attempt acceptance, duration/expiry precedence, seeded capped jitter, and command timeout. | Durable total duration across pause/block/downtime/invocation and before/at/after settlement boundaries. |
| AS-017 | Uncertainty policy | P22 malformed/nonzero/timeout/signal command evidence and inherited uncertainty. Native unproven held case authored. | Full durable ifSafe/always/hold matrix, actual crash after effect, and later no-effect failure. |
| AS-018 | Dedup horizon | P22 original first-attempt horizon and explicit risk checks. | A real local durable receiver/effect ledger, lost receipt, same-ID no-duplicate replay, horizon expiry, and restart. |
| AS-019 | Latest buffer | Native oldest blocked delivery plus one mutable buffer case authored. P22 compact coverage merge preserves omitted dates. | Frozen binding/envelope comparisons, held variant, terminal releases, and active-invocation interactions. |
| AS-020 | Terminal vs active | P22 active capacity survives cancellation. Current-owner late acceptance evidence survives prior timeout settlement without reviving disposition. | Integrated cancellation/expiry with outstanding invocation and ownership transfer, replacement attempt isolation. |
| AS-021 | Freshness recipe | Native short interval buffer analogue authored. | Full zoned weekday recipe with engine running versus stopped, then explicit ten-hour lateness. |
| AS-022 | Pinned revisions | P22 action revision lookup/replay and credential reread. Native explicit schedule rebind case authored. | A-buffer retention after B is registered, cross-binding coalescing rejection, and integrated credential rotation. |
| AS-023 | Transaction crashes | P22 real subprocess exits before/after management, evaluation, admission, and settlement commits. Initialization throws/recovery and bounded SQLITE_BUSY tested. | Engine process crashes before invocation and after independent external effect, uncertain storage commits, and frozen delivery recovery. |
| AS-024 | Ownership/fencing | P22 lease expiry, renewal, takeover, stale writes, two-connection contention. | Two live engines, controlled stall around effect boundary, stale settlement after takeover, and renewal under growing history/load. |
| AS-025 | Saturation | P22 capacity rejection, retry capacity, paused-prefix dispatch, and cursor wrapping. Native A-only capacity case authored. | Healthy schedule B behind saturated A, backlog inspection, supported release/restart, and dispatch/per-schedule limits. |
| AS-026 | Cleanup | P22 1,205-attempt chunk retirement, public HISTORY_RETIRED, newly eligible schedule continuation, tombstone schema, and indexed bounded candidates. | Full unresolved/active/campaign/dedup evidence matrix, cursor invariants, and native retired-occurrence query. |
| AS-027 | Missed activation | P22 tombstone schema, pinned interior coverage, indexed historical queries, and retained/retired lookup despite a failing current rule. Native historical nominal query test authored. | All unevaluated/capacity/skipped/expired/retrying/held/accepted explanations. Resolve the skipped-reason and replay-deadline field questions. |
| AS-028 | Command protocol | P22 all 19 command cases pass with actual local subprocesses, literal inputs, receipt validation, bounded capture, credentials, deadlines, and descendant effects. | Rerun on Node 26 and supported platforms. Synthetic receipts establish no real receiver guarantee. |
| AS-029 | Equivalent surfaces | P22 strict schemas, non-Temporal management, CLI input modes, and byte/UTF-8 guards. Native authored batch and full schema cases authored. | Library/CLI/authored/thin-agent-tool equivalence for all required time rules, previews, and no-mutation rejection. |
| AS-030 | Events adapter | Not implemented. Build advertises command only. | Optional follow-on. No Events conformance claim. |
| AS-031 | Idle-agent activation | No genuine harness exercised. | Attributable queued input, actual turn request/activation, periodic repeat, and cancellation in a real integration. |
| AS-032 | Busy/closed targets | No genuine busy/closed/restarted harness exercised. | Real queue/coalescing/defer/durability, accepted-input recovery, exact binding, and explicit launcher capability. |
| AS-033 | Fresh-run launch | No fresh-run integration advertised or exercised. | Required only for a claimed launcher: actual started run, lost receipt, dedup/repetition behavior, and separate completion evidence. |
| AS-034 | Platform suspension | P22 injected clocks on macOS only. No host suspension performed. | Real macOS and Linux outstanding-attempt/cadence suspension, UTC/live clock records, and documented Linux rollback limitation. |
| AS-035 | Bounded responses | P22 canonical byte limits, defaults expansion, bounded CLI reads. Native cursor filtering/upper-bound/cross-operation case authored. | Oversized valid mutation and atomic batch rejection receipts, byte-full page continuation, unfit item, cross-history, and actual restart. |

## Open alignment and next validation

Two interface questions remain explicit: Delivery inspection is required to expose the replay-safety deadline although its complete declared field list omits it, and the nested occurrence reason needs a skipped disposition code absent from the current closed enum. The specification has not been silently amended. See [implementation boundaries](implementation.md).

Next, run the authored native recurrence, emitted-schema, engine, build, and relocated-snapshot suites on the approved selected runtime. Fix failures before treating component evidence as product acceptance. Then complete the missing crash/effect, two-engine, durable dedup receiver, deadline/concurrency, bounded-response, and cross-surface scenarios. Real harness and real suspension exercises remain separate integration work with their own setup and evidence.
