import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";
import * as url from "node:url";

import { evaluateSchedule } from "../packages/core/src/evaluation.mjs";
import { createScheduler } from "../packages/core/src/index.mjs";
import { validateResult } from "../packages/core/src/validation.mjs";
import { openSqliteStore } from "../packages/storage-sqlite/src/index.mjs";

const startAt = "2026-12-23T08:00:00.000Z";
const firstDueAt = "2026-12-23T09:00:00.000Z";
const secondDueAt = "2026-12-23T10:00:00.000Z";
const hourly = { kind: "interval", everyMs: 3600000 };
const original = { actionId: "reminders", actionRevision: "1" };
const replacement = { actionId: "reminders", actionRevision: "2" };
const rebind = { kind: "rebind", scheduleId: "brief", expectedControlRevision: "1", action: replacement };
const rejection = { outcome: "permanentRejection", effect: "possible" };
const accepted = { outcome: "accepted", effect: "accepted" };

test.test("rebind keeps an occurrence that becomes due after validation and preserves its identity on clock rollback", async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.createSchedule(hourly);
  const entry = { ...rebind, destination: { agent: "next" } };

  fixture.now = "2026-12-23T08:59:59.000Z";

  const preview = await fixture.preview(entry);

  assert.deepEqual(preview.previousAction, created.action);
  assert.deepEqual(preview.previousDestination, created.definition.destination);
  assert.equal(preview.action.acceptanceBoundary, "durableInput");
  assert.equal(preview.action.targetResolution, "logical");
  assert.deepEqual(preview.action.replaySafety, { mode: "deduplicated", horizonMs: 604800000 });
  assert.deepEqual(preview.resolvedDefinition.destination, entry.destination);
  assert.equal(preview.overdueSince, null);
  assert.equal(preview.nextNominalAt, firstDueAt);
  assert.equal(preview.definitionGeneration, "2");

  fixture.now = "2026-12-23T09:00:01.000Z";

  const overdue = await fixture.preview(entry);
  const applied = await fixture.apply("switch", entry);

  assert.equal(overdue.overdueSince, firstDueAt);
  assert.equal(applied.nextNominalAt, firstDueAt);
  assert.equal(applied.controlRevision, "2");
  assert.equal(applied.definitionGeneration, "2");
  assert.equal(applied.effectiveAt, created.effectiveAt);
  assert.deepEqual(applied.evaluation, created.evaluation);
  assert.deepEqual(applied.metadata, created.metadata);
  assert.deepEqual(applied.definition, overdue.resolvedDefinition);

  await fixture.call("stepEngine", {});

  assert.equal(fixture.effects.length, 1);
  assert.equal(fixture.effects[0].scheduledAt, firstDueAt);
  assert.equal(fixture.effects[0].actionRevision, "2");
  assert.deepEqual(fixture.effects[0].destination, entry.destination);
  assert.equal(fixture.effects[0].occurrenceCoverage.firstOccurrenceId, preview.occurrences[0].occurrenceId);

  fixture.now = "2026-12-23T08:59:59.000Z";

  const rollback = { ...rebind, action: original, expectedControlRevision: "2" };
  const afterRollback = await fixture.preview(rollback);

  assert.equal(afterRollback.nextNominalAt, secondDueAt);
  assert.equal(afterRollback.completedThrough.occurrenceId, preview.occurrences[0].occurrenceId);
  assert.equal((await fixture.apply("switch-back", rollback)).nextNominalAt, secondDueAt);
  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});
  assert.equal(fixture.effects.length, 1);

  const inspection = await fixture.call("inspectSchedule", { scheduleId: "brief", nominalAt: firstDueAt });

  assert.deepEqual(inspection.queriedOccurrence.occurrenceIds, [preview.occurrences[0].occurrenceId]);
});

test.test("paused rebind preserves cadence and lets the normal latest and expiry policies reduce overdue selections", async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.createSchedule(hourly, { state: "paused", policies: { maximumLatenessMs: 7200000 } });

  fixture.now = "2026-12-23T15:05:00.000Z";
  await fixture.call("updateInstanceSettings", { requestId: "new-minimum", expectedControlRevision: "1", settings: { minimumIntervalMs: 7200000 } });

  const preview = await fixture.preview(rebind);
  const applied = await fixture.apply("switch", rebind);

  assert.equal(preview.state, "paused");
  assert.equal(preview.overdueSince, firstDueAt);
  assert.equal(preview.moreOverdue, true);
  assert.equal(preview.occurrences.length, 5);
  assert.equal(applied.state, "paused");
  assert.deepEqual(applied.definition.time, created.definition.time);
  assert.deepEqual(applied.definition.destination, created.definition.destination);
  assert.equal((await fixture.call("stepEngine", {})).attemptsStarted, 0);
  await fixture.call("resumeSchedule", { requestId: "resume", scheduleId: "brief", expectedControlRevision: "2" });
  await fixture.call("stepEngine", {});

  assert.equal(fixture.effects.length, 1);
  assert.equal(fixture.effects[0].representedCount, "2");
  assert.equal(fixture.effects[0].scheduledAt, "2026-12-23T15:00:00.000Z");
  assert.equal(fixture.effects[0].definitionGeneration, "2");
});

test.test("the completed earlier fold stays recorded and only the later branch follows the new binding", async (context) => {
  const fixture = await createFixture(context);
  fixture.now = "2026-11-01T04:00:00.000Z";

  await fixture.createSchedule({ kind: "calendar", timeZone: "America/New_York", hour: 1, minute: 30, fold: "both" });
  fixture.now = "2026-11-01T05:30:00.000Z";
  await fixture.call("stepEngine", {});
  fixture.now = "2026-11-01T06:30:01.000Z";

  const preview = await fixture.preview(rebind);
  const applied = await fixture.apply("switch", rebind);

  assert.equal(preview.completedThrough.source.branch, "earlier");
  assert.equal(preview.occurrences[0].source.branch, "later");
  assert.equal(preview.nextNominalAt, "2026-11-01T06:30:00.000Z");
  assert.deepEqual(applied.evaluation.completedThrough, preview.completedThrough);
  assert.equal(applied.nextNominalAt, preview.nextNominalAt);
  await fixture.call("stepEngine", {});

  assert.deepEqual(fixture.effects.map((effect) => effect.actionRevision), ["1", "2"]);
  assert.equal(fixture.effects[1].occurrenceCoverage.firstOccurrenceId, preview.occurrences[0].occurrenceId);
  assert.notEqual(fixture.effects[1].occurrenceCoverage.firstOccurrenceId, fixture.effects[0].occurrenceCoverage.firstOccurrenceId);
});

test.test("an unchanged binding is a no-op, explicit null replaces the destination, and a resolved one-time reminder stays finished", async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.createSchedule({ kind: "after", delayMs: 3600000 });
  const unchanged = { ...rebind, action: original, destination: { channel: "one", agent: "first" } };

  fixture.now = "2026-12-23T08:30:00.000Z";
  assert.equal((await fixture.preview(unchanged)).changed, false);
  assert.deepEqual(await fixture.apply("unchanged", unchanged), created);

  const redirected = { ...rebind, action: original, destination: null };
  const preview = await fixture.preview(redirected);

  assert.equal(preview.changed, true);
  assert.equal(preview.resolvedDefinition.destination, null);
  assert.equal(preview.nextNominalAt, firstDueAt);
  assert.deepEqual((await fixture.apply("redirect", redirected)).definition.time, created.definition.time);

  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});
  assert.equal(fixture.effects[0].destination, null);

  const finished = { ...rebind, expectedControlRevision: "2" };
  const finishedPreview = await fixture.preview(finished);

  assert.equal(finishedPreview.exhausted, true);
  assert.equal(finishedPreview.nextNominalAt, null);
  assert.deepEqual(finishedPreview.occurrences, []);
  assert.equal((await fixture.apply("finished", finished)).exhausted, true);
  assert.equal((await fixture.call("stepEngine", {})).attemptsStarted, 0);
});

test.test("partial evaluation with no pending work prevents a switch, including an earlier valid operation in the same batch", async (context) => {
  const fixture = await createFixture(context, { settings: { admissionBatchSize: 1 } });
  await fixture.createSchedule(hourly);
  await fixture.createSchedule(hourly, { scheduleId: "other", state: "paused" });
  fixture.now = secondDueAt;

  const owner = await fixture.store.acquireLease({ ownerId: "test-engine", now: fixture.now });
  const schedule = await fixture.store.getRecord("schedules", "brief");
  const instance = await fixture.store.getInstance();

  await evaluateSchedule(fixture.store, schedule, instance, owner, {}, fixture.now);
  await fixture.store.releaseLease(owner);

  const partial = await fixture.call("getSchedule", { scheduleId: "brief" });

  assert.ok(partial.evaluation.rangeInProgress);
  assert.equal(partial.pendingDeliveryCount, 0);

  const document = buildDocument({ ...rebind, scheduleId: "other" }, rebind);
  const validation = await fixture.call("validateDefinitions", { document });

  assert.equal(validation.valid, false);
  assert.deepEqual(validation.previews[1].conflicts, ["partialEvaluation"]);

  const input = { requestId: "batch", document };
  const failure = await fixture.execute("applyDefinitions", input);

  assert.equal(failure.error.code, "DELIVERY_STATE_CONFLICT");
  assert.equal(failure.error.details.scheduleId, "brief");
  assert.equal((await fixture.call("getSchedule", { scheduleId: "other" })).controlRevision, "1");
  assert.deepEqual(await fixture.call("getSchedule", { scheduleId: "brief" }), partial);

  await fixture.call("stepEngine", {});

  assert.deepEqual(await fixture.execute("applyDefinitions", input), { ...failure, replayed: true });
  assert.equal((await fixture.call("applyDefinitions", { ...input, requestId: "new-batch" })).rebindings.length, 2);
});

test.test("a held delivery and its unattempted buffer stay on their original binding", async (context) => {
  const fixture = await createFixture(context, { invoke: () => ({ outcome: "uncertain", effect: "possible" }) });
  await fixture.createSchedule(hourly);
  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});
  fixture.now = secondDueAt;
  await fixture.call("stepEngine", {});

  assert.deepEqual((await fixture.preview(rebind)).conflicts, ["unresolvedDelivery"]);
  const failed = await fixture.execute("applyDefinitions", { requestId: "switch", document: buildDocument(rebind) });

  assert.equal(failed.error.code, "DELIVERY_STATE_CONFLICT");
  assert.deepEqual((await fixture.call("listDeliveries", {})).items.map((delivery) => delivery.state), ["held", "waiting"]);
  assert.equal((await fixture.call("getSchedule", { scheduleId: "brief" })).action.actionRevision, "1");
});

test.test("full replacement cancels the blocked delivery and buffer that prevent rebind", async (context) => {
  const fixture = await createFixture(context, { invoke: () => ({ outcome: "blocked", effect: "none" }) });
  const schedule = await fixture.createSchedule(hourly);

  for (const dueAt of [firstDueAt, secondDueAt]) {
    fixture.now = dueAt;
    await fixture.call("stepEngine", {});
  }

  const prior = (await fixture.call("listDeliveries", {})).items;

  assert.deepEqual(prior.map((delivery) => delivery.state), ["blocked", "waiting"]);
  assert.deepEqual((await fixture.preview(rebind)).conflicts, ["unresolvedDelivery"]);

  const updated = await fixture.apply("replace", {
    kind: "update", scheduleId: schedule.scheduleId, expectedControlRevision: schedule.controlRevision,
    definition: { ...schedule.definition, action: replacement },
  });
  const history = (await fixture.call("listDeliveries", {})).items;

  assert.equal(updated.nextNominalAt, "2026-12-23T11:00:00.000Z");
  assert.equal(updated.action.actionRevision, replacement.actionRevision);
  assert.deepEqual(history.map((delivery) => delivery.deliveryId), prior.map((delivery) => delivery.deliveryId));
  assert.deepEqual(history.map((delivery) => delivery.state), ["canceled", "canceled"]);
  assert.equal((await fixture.call("stepEngine", {})).attemptsStarted, 0);
  assert.equal(fixture.effects.length, 1);
});

test.test("admission blocks rebind even after a full update cancels the active delivery", async (context) => {
  const fixture = await createFixture(context, {
    async invoke() {
      const pending = await fixture.preview(rebind);
      const current = await fixture.call("getSchedule", { scheduleId: "brief" });

      await fixture.call("updateSchedule", { requestId: "replace", scheduleId: "brief", expectedControlRevision: "1", definition: current.definition });

      const live = { ...rebind, expectedControlRevision: "2" };
      const preview = await fixture.preview(live);
      const response = await fixture.execute("applyDefinitions", { requestId: "switch", document: buildDocument(live) });

      fixture.duringInvocation = { pending, preview, response };

      return accepted;
    },
  });

  await fixture.createSchedule(hourly);
  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});
  assert.deepEqual(fixture.duringInvocation.pending.conflicts, ["unresolvedDelivery", "activeAttempt"]);
  assert.deepEqual(fixture.duringInvocation.preview.conflicts, ["activeAttempt"]);
  assert.equal(fixture.duringInvocation.response.error.code, "DELIVERY_STATE_CONFLICT");
  assert.equal((await fixture.call("listDeliveries", {})).items[0].state, "canceled");
  assert.equal((await fixture.apply("drained", { ...rebind, expectedControlRevision: "2" })).definitionGeneration, "3");
});

test.test("a paused failure still needs exact consent after exhausting retry budgets and risking a duplicate", async (context) => {
  const fixture = await createFixture(context, { invoke: () => rejection });

  await fixture.createSchedule({ kind: "at", at: firstDueAt }, { policies: { retry: { maxAttempts: 1, retryDurationMs: 1000 } } });
  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});
  fixture.now = secondDueAt;
  await fixture.call("pauseSchedule", { requestId: "pause", scheduleId: "brief", expectedControlRevision: "1" });

  const paused = { ...rebind, expectedControlRevision: "2" };
  const preview = await fixture.preview(paused);
  const failure = (await fixture.call("listDeliveries", {})).items[0];
  const savedDelivery = await fixture.call("getDelivery", { deliveryId: failure.deliveryId });
  const savedAttempt = await fixture.call("getAttempt", { attemptId: failure.lastAttemptId });

  assert.deepEqual(preview.conflicts, ["manualRetryLoss"]);
  assert.deepEqual(preview.affectedFailures, [getFailureRevision(failure)]);
  assert.equal(failure.uncertainEffect, true);
  assert.equal(failure.state, "failed");
  assert.equal(preview.exhausted, true);
  assert.equal((await fixture.execute("applyDefinitions", { requestId: "refuse", document: buildDocument(paused) })).error.code, "DELIVERY_STATE_CONFLICT");

  const authorized = { ...paused, relinquishManualRetry: preview.affectedFailures };
  const request = { requestId: "approve", document: buildDocument(authorized) };

  assert.deepEqual((await fixture.preview(authorized)).conflicts, []);
  const result = await fixture.execute("applyDefinitions", request);

  assert.deepEqual(result.data.rebindings, [{ scheduleId: "brief", changed: true, relinquishedManualRetry: preview.affectedFailures }]);
  assert.equal(result.data.schedules[0].exhausted, true);
  await fixture.call("resumeSchedule", { requestId: "resume", scheduleId: "brief", expectedControlRevision: "3" });
  assert.equal((await fixture.call("stepEngine", {})).attemptsStarted, 0);

  const retry = await fixture.execute("retryDelivery", {
    requestId: "try-old", deliveryId: failure.deliveryId, expectedDeliveryRevision: failure.deliveryRevision,
    additionalAttempts: 1, additionalDurationMs: 7200000, allowPossibleDuplicate: true,
  });

  assert.equal(retry.error.code, "SCHEDULE_CANCELED");
  assert.deepEqual(await fixture.call("getDelivery", { deliveryId: failure.deliveryId }), savedDelivery);
  assert.deepEqual(await fixture.call("getAttempt", { attemptId: failure.lastAttemptId }), savedAttempt);
  assert.deepEqual(await fixture.execute("applyDefinitions", request), { ...result, replayed: true });
  assert.deepEqual((await fixture.call("getMutationStatus", { requestId: request.requestId })).result, result);
  assert.equal((await fixture.execute("applyDefinitions", { ...request, document: buildDocument(paused) })).error.code, "REQUEST_CONFLICT");
});

test.test("a new failure and another failure of the same delivery invalidate prior consent", async (context) => {
  const fixture = await createFixture(context, { invoke: () => rejection });

  await fixture.createSchedule(hourly);
  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});

  const preview = await fixture.preview(rebind);
  const firstFailure = preview.affectedFailures[0];
  const authorized = { ...rebind, relinquishManualRetry: preview.affectedFailures };

  await fixture.call("retryDelivery", { requestId: "retry", deliveryId: firstFailure.deliveryId, expectedDeliveryRevision: firstFailure.deliveryRevision, allowPossibleDuplicate: true });
  await fixture.call("stepEngine", {});

  const repeated = await fixture.preview(authorized);

  assert.equal(repeated.affectedFailures[0].deliveryId, firstFailure.deliveryId);
  assert.notEqual(repeated.affectedFailures[0].deliveryRevision, firstFailure.deliveryRevision);
  assert.deepEqual(repeated.conflicts, ["manualRetryLoss"]);
  assert.equal((await fixture.execute("applyDefinitions", { requestId: "stale", document: buildDocument(authorized) })).error.code, "DELIVERY_STATE_CONFLICT");

  const updated = { ...rebind, relinquishManualRetry: repeated.affectedFailures };
  fixture.now = secondDueAt;
  await fixture.call("stepEngine", {});
  assert.equal((await fixture.execute("applyDefinitions", { requestId: "incomplete", document: buildDocument(updated) })).error.code, "DELIVERY_STATE_CONFLICT");

  const allFailures = (await fixture.preview(updated)).affectedFailures;

  assert.equal(allFailures.length, 2);
  const request = { requestId: "complete", document: buildDocument({ ...rebind, relinquishManualRetry: allFailures }) };
  const applied = await fixture.execute("applyDefinitions", request);

  assert.equal(applied.ok, true);
  request.document.operations[0].relinquishManualRetry.reverse();
  assert.deepEqual(await fixture.execute("applyDefinitions", request), { ...applied, replayed: true });

  const previousGeneration = await fixture.preview({ ...rebind, action: original, expectedControlRevision: "2" });

  assert.deepEqual(previousGeneration.affectedFailures, []);
  assert.deepEqual(previousGeneration.conflicts, []);
});

test.test("maximum lateness distinguishes expired failures and rejects obsolete consent at the cutoff", async (context) => {
  const fixture = await createFixture(context, { invoke: () => rejection });

  await fixture.createSchedule(hourly, { policies: { maximumLatenessMs: 1000 } });
  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});
  fixture.now = "2026-12-23T09:00:00.999Z";
  const before = await fixture.preview(rebind);

  fixture.now = "2026-12-23T09:00:01.000Z";
  const atDeadline = await fixture.preview(rebind);

  assert.equal(before.affectedFailures.length, 1);
  assert.deepEqual(atDeadline.expiredFailures, before.affectedFailures);
  assert.deepEqual(atDeadline.affectedFailures, []);
  assert.deepEqual(atDeadline.conflicts, []);

  const obsolete = { ...rebind, relinquishManualRetry: before.affectedFailures };

  assert.equal((await fixture.execute("applyDefinitions", { requestId: "obsolete", document: buildDocument(obsolete) })).error.code, "DELIVERY_STATE_CONFLICT");
  assert.equal((await fixture.apply("after-expiry", rebind)).definitionGeneration, "2");
});

test.test("a review larger than the preview can be completed through bounded discovery, never by authorizing the truncated set", async (context) => {
  const fixture = await createFixture(context, { invoke: () => rejection });

  await fixture.createSchedule(hourly);
  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});

  const failed = (await fixture.store.getScheduleDeliveries("brief"))[0];
  const deliveries = Array.from({ length: 100 }, (unused, index) => ({
    ...failed, position: String(index + 2), deliveryId: `failure-${index}`, queuePosition: String(index + 2),
  }));

  await fixture.store.commitManagement({ changes: { deliveries } });

  const preview = await fixture.preview(rebind);

  assert.equal(preview.affectedFailures.length, 100);
  assert.equal(preview.moreFailures, true);
  const truncated = { ...rebind, relinquishManualRetry: preview.affectedFailures };

  assert.equal((await fixture.execute("applyDefinitions", { requestId: "truncated", document: buildDocument(truncated) })).error.code, "DELIVERY_STATE_CONFLICT");

  const failures = [];
  let input = { scheduleId: "brief", states: ["failed"], definitionGeneration: preview.previousDefinitionGeneration };

  do {
    const page = await fixture.call("listDeliveries", input);

    failures.push(...page.items.map(getFailureRevision));
    input = page.nextCursor && { cursor: page.nextCursor };
  } while (input);

  assert.equal(failures.length, 101);
  assert.equal((await fixture.apply("all-reviewed", { ...rebind, relinquishManualRetry: failures })).definitionGeneration, "2");
});

test.test("apply rechecks changed progress, admission and controls after preparation on a separate connection", async (context) => {
  for (const race of ["evaluation", "admission", "control"]) {
    const fixture = await createFixture(context, { invoke: () => race === "admission" ? rejection : accepted });

    await fixture.createSchedule(hourly);
    fixture.now = firstDueAt;

    const preview = await fixture.preview(rebind);

    assert.deepEqual(preview.conflicts, []);

    const commitManagement = fixture.store.commitManagement;
    const competing = { instanceManifestFilePath: fixture.manifestFilePath };
    fixture.store.commitManagement = async (plan) => {
      fixture.store.commitManagement = commitManagement;

      if (race === "control") await fixture.call("pauseSchedule", { requestId: "pause", scheduleId: "brief", expectedControlRevision: "1" }, competing);
      else await fixture.call("stepEngine", {}, competing);

      return commitManagement(plan);
    };

    const result = await fixture.execute("applyDefinitions", { requestId: "switch", document: buildDocument(rebind) });

    if (race === "evaluation") {
      assert.equal(result.data.schedules[0].nextNominalAt, secondDueAt);
      assert.equal(fixture.effects.length, 1);
      assert.equal(fixture.effects[0].actionRevision, "1");
      assert.equal((await fixture.call("stepEngine", {})).attemptsStarted, 0);
      continue;
    }

    assert.equal(result.error.code, race === "control" ? "REVISION_CONFLICT" : "DELIVERY_STATE_CONFLICT");
    assert.equal(result.error.details.scheduleId, "brief");
    assert.equal((await fixture.call("getSchedule", { scheduleId: "brief" })).definitionGeneration, "1");
  }
});

test.test("the write transaction compares failed revisions even when schedule and counter tokens are unchanged", async (context) => {
  const fixture = await createFixture(context, { invoke: () => rejection });

  await fixture.createSchedule(hourly);
  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});
  const preview = await fixture.preview(rebind);
  const reviewed = { ...rebind, relinquishManualRetry: preview.affectedFailures };
  const commitManagement = fixture.store.commitManagement;

  fixture.store.commitManagement = async (plan) => {
    fixture.store.commitManagement = commitManagement;

    const failed = (await fixture.store.getScheduleDeliveries("brief"))[0];

    await commitManagement({ changes: { deliveries: [{ ...failed, deliveryRevision: "9007199254740993" }] } });

    return commitManagement(plan);
  };

  const result = await fixture.execute("applyDefinitions", { requestId: "switch", document: buildDocument(reviewed) });

  assert.deepEqual(result.error.details.conflicts, ["manualRetryLoss"]);
  assert.equal((await fixture.preview(rebind)).affectedFailures[0].deliveryRevision, "9007199254740993");
});

test.test("rebind snapshots the reviewed destination before a caller can edit it during storage reads", async (context) => {
  const fixture = await createFixture(context);
  const destination = { recipient: { session: "reviewed" } };
  const input = { requestId: "switch", document: buildDocument({ ...rebind, destination }) };
  const originalInput = structuredClone(input);

  await fixture.createSchedule(hourly);

  const pending = fixture.execute("applyDefinitions", input);

  destination.recipient.session = "changed";

  const result = await pending;

  assert.equal(result.ok, true);
  assert.equal(result.data.schedules[0].definition.destination.recipient.session, "reviewed");
  assert.deepEqual(await fixture.execute("applyDefinitions", originalInput), { ...result, replayed: true });
  assert.equal((await fixture.execute("applyDefinitions", input)).error.code, "REQUEST_CONFLICT");
});

test.test("rebind rejects ambiguous or unrelated edits before reserving a request", async (context) => {
  const fixture = await createFixture(context);

  await fixture.createSchedule(hourly);

  const failure = { deliveryId: "delivery", deliveryRevision: "1" };
  const invalidEntries = [
    { action: { actionId: "reminders" } }, { expectedControlRevision: 1 }, { payload: {} },
    { relinquishManualRetry: true }, { relinquishManualRetry: [failure, failure] },
    { relinquishManualRetry: [{ deliveryId: "delivery" }] }, { relinquishManualRetry: [{ ...failure, deliveryRevision: "01" }] },
  ];

  for (const invalid of invalidEntries) {
    const request = { requestId: "switch", document: buildDocument({ ...rebind, ...invalid }) };

    assert.equal((await fixture.execute("applyDefinitions", request)).error.code, "INVALID_INPUT");
  }

  assert.equal((await fixture.apply("switch", rebind)).definitionGeneration, "2");
});

test.test("a lost reply after commit recovers the exact retry decision after reopening", async (context) => {
  const fixture = await createFixture(context, { invoke: () => rejection });
  await fixture.createSchedule(hourly);
  fixture.now = firstDueAt;
  await fixture.call("stepEngine", {});

  const preview = await fixture.preview(rebind);
  const request = { requestId: "lost", document: buildDocument({ ...rebind, relinquishManualRetry: preview.affectedFailures }) };
  const databaseFilePath = fixture.store.databaseFilePath;

  await fixture.store.close();
  fixture.store = await openSqliteStore({
    databaseFilePath,
    fault(boundary) {
      if (boundary === "management:afterCommit") throw new Error("Lost reply");
    },
  });

  const lost = await fixture.execute("applyDefinitions", request);
  assert.equal(lost.error.outcome, "unknown");
  await fixture.store.close();
  fixture.store = await openSqliteStore({ databaseFilePath });

  const replay = await fixture.execute("applyDefinitions", request);
  const receipt = await fixture.call("getMutationStatus", { requestId: request.requestId });

  assert.deepEqual(replay, { ...receipt.result, replayed: true });
  assert.deepEqual(replay.data.rebindings[0].relinquishedManualRetry, preview.affectedFailures);
  assert.equal((await fixture.call("getSchedule", { scheduleId: "brief" })).controlRevision, "2");
});

test.test("failure review uses bounded index ranges for both sides of the deadline", async (context) => {
  const fixture = await createFixture(context);
  const queryPlans = [];
  const prepare = sqlite.DatabaseSync.prototype.prepare;

  context.mock.method(sqlite.DatabaseSync.prototype, "prepare", function (query) {
    if (query.includes("INDEXED BY failed_delivery_retry")) {
      queryPlans.push(prepare.call(this, `EXPLAIN QUERY PLAN ${query}`).all("brief", "1", firstDueAt, 101));
    }

    return prepare.call(this, query);
  });

  await fixture.createSchedule(hourly);
  await fixture.preview(rebind);

  assert.equal(queryPlans.length, 2);
  for (const queryPlan of queryPlans) {
    assert.match(queryPlan[0].detail, /SEARCH records USING (?:COVERING )?INDEX failed_delivery_retry/);
    assert.doesNotMatch(JSON.stringify(queryPlan), /TEMP B-TREE|SCAN records/);
  }
});

test.test("an oversized rebind result records a rejection and leaves every schedule on its former generation", async (context) => {
  const fixture = await createFixture(context);
  const entries = [];
  const definition = { time: hourly, action: original, destination: null, payload: "x".repeat(65534) };

  for (let index = 0; index < 16; index += 1) {
    const scheduleId = `large-${index}`;

    await fixture.call("createSchedule", { requestId: scheduleId, scheduleId, definition });
    entries.push({ ...rebind, scheduleId });
  }

  const request = { requestId: "too-large", document: buildDocument(...entries) };
  const result = await fixture.execute("applyDefinitions", request);

  assert.equal(result.error.code, "LIMIT_EXCEEDED");
  assert.deepEqual(await fixture.execute("applyDefinitions", request), { ...result, replayed: true });
  assert.ok((await fixture.call("listSchedules", {})).items.every((schedule) => schedule.definitionGeneration === "1"));
});

test.test("CLI validates and applies a mixed rebind batch using the same schemas", async (context) => {
  const fixture = await createFixture(context);
  const created = await fixture.createSchedule(hourly);
  const document = buildDocument(rebind, { kind: "create", scheduleId: "second", definition: created.definition });
  const cliFilePath = url.fileURLToPath(new URL("../packages/cli/src/index.mjs", import.meta.url));

  function runDefinitions(command, input) {
    return JSON.parse(childProcess.execFileSync(process.execPath, [cliFilePath, "definitions", command, "--instance", fixture.manifestFilePath, "--input", JSON.stringify(input)], { encoding: "utf8" }));
  }

  const validation = runDefinitions("validate", { document });
  const applied = runDefinitions("apply", { requestId: "cli", document });

  validateResult("validateDefinitions", validation);
  validateResult("applyDefinitions", applied);
  assert.equal(validation.data.valid, true);
  assert.equal(validation.data.previews[0].kind, "rebind");
  assert.equal(validation.data.previews[1].action.actionRevision, "1");
  assert.deepEqual(applied.data.schedules.map((schedule) => schedule.action.actionRevision), ["2", "1"]);
});

function buildDocument(...operations) {
  return { format: "agent-schedules/definitions", operations };
}

function getFailureRevision(delivery) {
  return { deliveryId: delivery.deliveryId, deliveryRevision: delivery.deliveryRevision };
}

async function createFixture(context, options = {}) {
  const instanceDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-schedules-rebind-"));
  const manifestFilePath = path.join(instanceDirPath, "instance.json");
  const databaseFilePath = path.join(instanceDirPath, "instance.sqlite");
  const fixture = { now: startAt, effects: [], manifestFilePath };
  const scheduler = createScheduler({
    clock: { now: () => Date.parse(fixture.now), monotonicNow: () => performance.now() },
    adapter: async (config, envelope) => {
      fixture.effects.push(envelope);

      if (options.invoke) return options.invoke(envelope);
      if (envelope.acceptanceBoundary === "commandCompleted") return accepted;

      return {
        ...accepted,
        receipt: {
          deliveryId: envelope.deliveryId, acceptanceBoundary: envelope.acceptanceBoundary, acceptedAt: fixture.now,
          receiverId: "test-receiver", receiptId: envelope.deliveryId,
        },
      };
    },
  });

  fixture.execute = async (operation, input, target = fixture.store) => {
    const result = await scheduler.execute(operation, input, target);

    validateResult(operation, result);

    return result;
  };
  fixture.call = async (operation, input, target) => {
    const result = await fixture.execute(operation, input, target);

    assert.equal(result.ok, true, JSON.stringify(result.error));

    return result.data;
  };
  fixture.createSchedule = (time, { scheduleId = "brief", policies = {}, state = "enabled" } = {}) => fixture.call("createSchedule", {
    requestId: `create-${scheduleId}`, scheduleId, state, metadata: { label: "Daily brief" },
    definition: { time, action: original, destination: { agent: "first", channel: "one" }, payload: { cue: "brief" }, policies },
  });
  fixture.preview = async (entry) => (await fixture.call("validateDefinitions", { document: buildDocument(entry) })).previews[0];
  fixture.apply = async (requestId, entry) => (await fixture.call("applyDefinitions", { requestId, document: buildDocument(entry) })).schedules[0];

  context.after(async () => {
    await fixture.store?.close();
    fs.rmSync(instanceDirPath, { recursive: true, force: true });
  });

  await fixture.call("createInstance", { requestId: "instance", instanceId: "test", manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath } }, settings: options.settings ?? {} });
  fixture.store = await openSqliteStore({ databaseFilePath });

  const config = {
    kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.exit(0)"], workingDirPath: instanceDirPath,
    acceptanceBoundary: "commandCompleted", replaySafety: { mode: "unproven" },
  };

  await fixture.call("createAction", { requestId: "original", actionId: original.actionId, config });
  await fixture.call("updateAction", {
    requestId: "replacement", actionId: original.actionId, expectedActionRevision: "1",
    config: { ...config, acceptanceBoundary: "durableInput", targetResolution: "logical", replaySafety: { mode: "deduplicated", horizonMs: 604800000 } },
  });

  return fixture;
}
