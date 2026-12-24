# Idle engine measurements and wakeups

An idle foreground engine sleeps for at most one second between reconciliation passes. It wakes sooner for the two-second lease renewal, the next nominal occurrence, retry backoff, pacing, expiration, retry duration, a finite replay horizon, either attempt clock, or a stop deadline. It yields between bounded pages. Reaching the end of a queue of skipped deliveries ends the scan. A bounded step can finish without waiting for future work.

Stop, local settlement, and management changes interrupt the wait. A change observed during a read stays pending until the next pass. The SQLite driver creates an empty `<database>.change` file on foreground startup and touches it after a management commit. This file is optional and contains no durable state. Watching the write-ahead log directly can deliver events before a commit is visible. A failed notification leaves the commit intact. Missed events, unavailable watchers, and sleep recover through durable reconciliation, subject to continuing ownership.

Every wake prompts another check of stored work. An unrelated write cannot authorize an early retry. Only a committed readiness grant for the matching busy attempt can waive backoff, and all other admission gates still apply.

## Deferred retries

When all retries are in backoff, SQLite checks the existing `schedules_due` index for waiting or retrying deliveries due now and for null due times, including readiness grants. An empty result skips the queue walk. When either range has a candidate, dispatch still follows queue order and rechecks admission.

The engine computes the earliest delivery deadline during a complete recovery sweep. It can reuse that result until the deadline, a backward clock change, or a change to stored work. SQLite pairs `PRAGMA data_version` for commits from other connections with a local revision for work writes on the same connection. Lease renewals leave the local revision alone. The engine reads the version before the first page so a write behind the cursor invalidates the sweep even if the notification is lost. A new owner always starts with a fresh sweep. Drivers without a recovery version continue to read each page.

### Paused work

The sweep also records whether any unpaused delivery is due or has a readiness grant. When none qualify, a foreground owner at the start of the queue can skip another dispatch scan until the recovery result changes. This includes a mix of paused work and future retries. The engine checks the work version again after schedule evaluation and before sleeping. A change during those reads prompts another check even if the filesystem hint is lost. A later missed hint still relies on periodic reconciliation.

The first pass, bounded steps, and scans already in progress keep their ordinary order. An unpaused due or signaled delivery still triggers ordinary checks for missing capabilities, pacing, capacity, and overlap. Active attempts, due schedules, binding changes, and lease renewal still get checked independently.

To isolate paused work, seed one-second intervals with `catchUp: all` and `overlap: bufferAll`. Advance a controlled clock by 500 seconds for one schedule or 1,000 seconds for five schedules. Materialize the backlog with an empty dispatch selection during setup, as in the [paused queue tests](../tests/engine-idle.test.mjs), then pause every schedule. Start a fresh foreground process with ordinary SQLite selection and the real clock. Verify all deliveries are due and waiting, every schedule is paused, and no attempts exist before and after measurement.

The two queue sizes ran concurrently in separate processes on an Apple M1 Max with macOS arm64, Node 26.15.0, and SQLite 3.54.1. Each process measured its own CPU time as a percentage of one core over two consecutive ten-second samples after a 2.5-second warmup.

| Due deliveries on paused schedules | Before, `56c9140` | With paused queue checks |
| ---: | --- | --- |
| 500 | 1.700%, 1.653% | 0.147%, 0.212% |
| 5,000 | 21.178%, 21.484% | 0.101%, 0.244% |

These measurements exclude startup and resume. They do not estimate CPU for a queue of unpaused deliveries that lack a handler or are waiting for capacity.

### Measuring a deferred queue

Run `node scripts/measure-deferred-retries.mjs`. For a comparison, copy [the same script](../scripts/measure-deferred-retries.mjs) into the baseline checkout's `scripts` directory. A child process creates 500 one-time schedules and returns `busy` once for each with a five-minute backoff. A fresh engine starts on the same database. The script verifies the future retry times and unchanged attempt count before and after sampling.

On an Apple M1 Max running macOS arm64, Node 26.15.0, and SQLite 3.54.1, the two consecutive ten-second samples after a 2.5-second warmup measured the following percentages of one CPU core.

| Source | First sample | Second sample |
| --- | ---: | ---: |
| `f5bc0ce` | 1.423% | 2.048% |
| `73f9d69` | 0.286% | 0.245% |

These samples cover waiting between attempts. They exclude startup, seeding, and dispatch throughput.

## CPU use

Run `node scripts/measure-idle.mjs` in an isolated checkout. For the baseline, copy the same script into the baseline checkout's `scripts` directory. It creates and removes temporary SQLite instances and injects a successful command stub. A controlled clock advances a one-minute interval by one minute per bounded step, then cancels the schedule. The empty case skips scheduling. The script checks the actual accepted delivery and settled attempt counts, starts a second scheduler on the real clock, and verifies no unresolved deliveries, active attempts, or next evaluation.

Each sample reports process CPU time divided by elapsed time as a percentage of one core. The three consecutive ten-second samples follow a two-second warmup. Setup and history creation occur before sampling. The comparison uses Node 26.15.0 and SQLite 3.54.1 on macOS arm64 (Apple M1 Max).

| Retained deliveries and attempts, each | Before, `8fcf133` | Integrated, `5316e71` | Final source, `ad919ac` |
| ---: | --- | --- | --- |
| 0 | 5.946%, 6.053%, 5.593% | 0.088%, 0.056%, 0.706% | 0.234%, 0.331%, 0.749% |
| 1,000 | 22.316%, 22.333%, 19.974% | 0.142%, 0.273%, 0.262% | 0.293%, 0.222%, 0.210% |
| 5,000 | 26.299%, 27.066%, 26.960% | 0.393%, 0.376%, 0.265% | 0.886%, 0.336%, 0.336% |

The issue reported an M3 Pro. All samples here use the same M1 Max. The median at 5,000 pairs fell from 26.960% to 0.336% of one core on the final source. The final run overlapped other local testing. This measures idle process cost. Current unresolved work, dispatch throughput, and host load can change the result. The command stub exercises scheduling without starting child processes during history creation.

## SQLite plans

[History pagination tests](../tests/history-pagination.test.mjs) capture the driver's prepared statements and check `EXPLAIN QUERY PLAN`. At `8fcf133`, both recovery statements searched `records_position` by collection alone. Each could traverse every retained record. The new plans use the following indexes.

| Read | Ordered index |
| --- | --- |
| Active attempts | `attempts_active_position`, restricted to active attempts |
| Recovery deliveries | `deliveries_live_position`, restricted to unresolved deliveries |
| Dispatch candidates | `deliveries_queue`, restricted to waiting and retrying deliveries |
| Unresolved delivery upper bound and page | `deliveries_live_state`, by collection and state |
| Same reads with an exact schedule | `deliveries_schedule`, by collection, schedule, and state |

The tests cover `retrying` alone and a set of `retrying`, `waiting`, and `blocked` with and without an exact schedule. SQLite merges one ordered range per requested state with `UNION ALL`. The upper bound uses a covering index. None of these plans requires a table scan or temporary sort. Other filters retain their existing candidate limits.

## Latency and timing checks

At `5316e71`, [the idle tests](../tests/engine-idle.test.mjs) measured a 2,001 ms first renewal with a 10,000 ms lease. Three independent child processes created due schedules. The delay from each recorded mutation cutoff to stub invocation was 9, 6, and 6 ms. Idle stop completed in 0.48 ms. Disabling the watcher and same-store notifications forced periodic pickup in 1,022 ms. These are local observations, with no real-time guarantee.

On `ad919ac`, renewal took 2,001 ms, the three pickup times were 33, 19 and 10 ms, stop took 0.98 ms and disabled notifications led to pickup in 1,011 ms. With 60 seconds of backoff configured, a child process edited schedule metadata. The owner woke and went back to sleep without retrying. A second process signaled the exact busy attempt. Dispatch followed in 23 ms with a fresh attempt ID.

The [overlap tests](../tests/engine-overlap.test.mjs) disable change hints and create a one-shot schedule on another connection during a reused sweep. Its 500 ms lateness limit is shorter than the one-second fallback. With four deferred retries, a write immediately after the due query or the last evaluation read expired on `56c9140`. The same happened with a missing handler elsewhere in the queue. Rechecking the version before sleep lets all three cases dispatch at the simulated time of creation. A write after that check can still wait for the normal fallback.

The tests also interrupt the final read before sleep, release a single occupied slot through settlement, drain full pages of paused deliveries, and exercise an unrelated wake during backoff. Controlled clocks check pacing, expiration, retry duration, and each attempt deadline with the other clock frozen. These checks do not simulate every filesystem or establish actual machine suspend behavior.
