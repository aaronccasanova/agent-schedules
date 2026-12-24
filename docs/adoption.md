# Adopt the delivery build

The new snapshot owns `agent-schedules/sqlite-5` data only. Ordinary opens reject other formats before writable configuration. Installing a snapshot never converts data or changes an action binding.

## Move a command-only sqlite-4 instance

1. Keep the old pin and an independent backup. Stop the engine, supervision, and all writers. Wait for lease release or expiry. Confirm no old invocation can still submit work without the receiver's deduplication protection. Keep writers stopped throughout verification and cutover.
2. Update receipt-mode command scripts and result consumers for `temporaryFailure`. An old `retryableFailure` response after possible invocation is uncertain. Exit mode ignores stdout. Review the [receiver contract](delivery-actions.md).
3. Choose an unused directory outside the snapshot, with a protected parent and room for the whole database, the new indexes, and SQLite temporary files. From the new build or snapshot run the following command with your own absolute paths.

```sh
node packages/storage-sqlite/dist/adopt.mjs /absolute/old/instance.json /absolute/new
```

4. Inspect `/absolute/new/instance.json` with the new CLI. Compare the instance and history IDs, settings, pinned revisions, evaluation progress, unresolved and terminal deliveries, attempts, and sample mutation receipts against the stopped source. A saved result describes its original commit, so the original creation receipt still names the previous format. Inspect that receipt by request ID. Don't issue a new creation request for an existing instance.
5. Select the new manifest for all clients and one engine. Leave the old copy stopped. Before any new writes the old pin and original source remain a rollback option. After new writes, switching back would fork history and can repeat effects. Reconcile those histories before attempting recovery. Use [rebind](rebind.md) separately for intentional routing changes.

The tool uses SQLite backup, including committed WAL frames. It checks source identity, lease, schema markers, and integrity, adds the new indexes on the copy, and converts only historical attempt outcome fields, including retained late results. It preserves action revisions, absolute deadlines, pending work, tokens, mutation receipts and tombstones, history, and cursor identity. A copied in-flight attempt follows normal uncertain recovery. A read-only SQLite inspection may create coordination sidecars.

If the command fails, read the reason on stderr. A live lease requires stopping the source engine and waiting for release or expiry. If the destination exists, choose a new directory and leave its contents intact. If identity or integrity checks fail, verify the source and backup before trying again.

Only a completed conversion publishes the new manifest. If interrupted, keep the source stopped, inspect the destination, and use a new directory for another attempt. Never point an engine at a partial copy. The tool refuses an occupied destination and never changes the old manifest or database. A quiet-source check cannot prevent a writer from starting later. The operator must keep the old instance offline.

## Reproduce the comparison

Run `node scripts/verify-adoption.mjs /absolute/clean/previous-checkout` from the new source checkout. The argument must be a trusted, clean checkout of `8fcf133`. The script builds disposable data with that commit's scheduler and synthetic command effects, exercises the conversion, compares observations and replay, tests refusal by both engines, and discards only its own temporary data.
