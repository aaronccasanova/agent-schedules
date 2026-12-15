import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as test from "node:test";

import { compareSelections, getNextSelection, listSelections, normalizeInstant, resolveTimeRule, resolveZonedSelections } from "../src/recurrence.mjs";

const defaultContext = {
  instanceId: "test-instance",
  scheduleId: "test-schedule",
  definitionGeneration: "1",
  cutoffAt: "2026-12-15T10:00:00.000Z",
  completedThrough: null,
};

test.test("AS-001: interval ordinals preserve cadence independently of dispatch time", () => {
  const time = resolveTimeRule({ kind: "interval", everyMs: 300000 }, defaultContext);
  const definition = { time };
  const selections = listSelections(definition, { ...defaultContext, count: 4 });

  assert.deepEqual(selections.map((selection) => selection.scheduledAt), [
    "2026-12-15T10:05:00.000Z",
    "2026-12-15T10:10:00.000Z",
    "2026-12-15T10:15:00.000Z",
    "2026-12-15T10:20:00.000Z",
  ]);
  assert.deepEqual(selections.map((selection) => selection.source.ordinal), ["1", "2", "3", "4"]);
  assert.deepEqual(getNextSelection(definition, { ...defaultContext, completedThrough: selections[2] }), selections[3]);
});

test.test("AS-005: past one-time selection is retained once despite the generation cutoff", () => {
  const time = resolveTimeRule({ kind: "at", at: "2026-12-14T20:00:00-08:00" }, defaultContext);
  const selection = getNextSelection({ time }, defaultContext);

  assert.equal(selection.scheduledAt, "2026-12-15T04:00:00.000Z");
  assert.deepEqual(selection.source, { kind: "at" });
  assert.equal(getNextSelection({ time }, { ...defaultContext, completedThrough: selection }), null);
});

test.test("AS-010: relative delay resolves once from the supplied successful mutation cutoff", () => {
  const time = resolveTimeRule({ kind: "after", delayMs: 1250 }, defaultContext);

  assert.deepEqual(time, { kind: "at", at: "2026-12-15T10:00:01.250Z" });
  assert.equal(getNextSelection({ time }, { ...defaultContext, cutoffAt: "2026-12-16T00:00:00.000Z" }).scheduledAt, time.at);
});

test.test("AS-013: interval replacement preserves or explicitly resets its anchor", () => {
  const previousTime = { kind: "interval", everyMs: 300000, anchorAt: "2026-12-15T09:00:00.000Z" };
  const context = { ...defaultContext, previousTime };

  assert.equal(resolveTimeRule({ kind: "interval", everyMs: 300000 }, context).anchorAt, previousTime.anchorAt);
  assert.equal(resolveTimeRule({ kind: "interval", everyMs: 300000, anchorAt: null }, context).anchorAt, defaultContext.cutoffAt);
  assert.equal(resolveTimeRule({ kind: "interval", everyMs: 600000 }, context).anchorAt, defaultContext.cutoffAt);
  assert.equal(resolveTimeRule({ kind: "interval", everyMs: 300000, anchorAt: "2026-12-15T08:00:00Z" }, context).anchorAt, "2026-12-15T08:00:00.000Z");

  const selection = getNextSelection({ time: previousTime }, defaultContext);

  assert.equal(selection.scheduledAt, "2026-12-15T10:05:00.000Z");
  assert.equal(selection.source.ordinal, "13");
});

test.test("AS-007: inclusive start, exclusive end, and strict recurring cutover", () => {
  const time = resolveTimeRule({ kind: "interval", everyMs: 1000, anchorAt: "2026-12-15T09:59:59Z" }, defaultContext);
  const selections = listSelections({ time, startAt: "2026-12-15T10:00:02.000Z", endAt: "2026-12-15T10:00:04.000Z" }, { ...defaultContext, count: 10 });

  assert.deepEqual(selections.map((selection) => selection.scheduledAt), ["2026-12-15T10:00:02.000Z", "2026-12-15T10:00:03.000Z"]);
  assert.equal(getNextSelection({ time }, defaultContext).scheduledAt, "2026-12-15T10:00:01.000Z");
  assert.equal(getNextSelection({ time: { kind: "at", at: "2026-12-15T10:00:04.000Z" }, endAt: "2026-12-15T10:00:04.000Z" }, defaultContext), null);
});

test.test("AS-007: calendar defaults and selectors normalize deterministically", () => {
  const time = resolveTimeRule({ kind: "calendar", timeZone: "UTC", hour: 8, minute: 30, months: [12, 1, 12], daysOfMonth: [31, 1, 31], weekdays: [7, 1] }, defaultContext);

  assert.deepEqual(time, {
    kind: "calendar", timeZone: "UTC", hour: 8, minute: 30, second: 0,
    months: [1, 12], daysOfMonth: [1, 31], weekdays: [1, 7], gap: "shiftForward", fold: "earlier",
  });
});

test.test("AS-007: daily, weekly, monthly, and conjunctive date selectors", () => {
  const daily = buildCalendar({ hour: 11, minute: 30 });
  const weekly = buildCalendar({ hour: 17, minute: 0, weekdays: [5] });
  const monthly = buildCalendar({ hour: 0, minute: 0, daysOfMonth: [31] });
  const conjunctive = buildCalendar({ hour: 0, minute: 0, months: [2], daysOfMonth: [29], weekdays: [2] });

  assert.equal(getNextSelection({ time: daily }, defaultContext).scheduledAt, "2026-12-15T11:30:00.000Z");
  assert.equal(getNextSelection({ time: weekly }, defaultContext).scheduledAt, "2026-12-18T17:00:00.000Z");
  assert.deepEqual(listSelections({ time: monthly }, { ...defaultContext, count: 3 }).map((selection) => selection.source.localDate), ["2026-12-31", "2027-01-31", "2027-03-31"]);
  assert.equal(getNextSelection({ time: conjunctive }, defaultContext).source.localDate, "2028-02-29");
});

test.test("AS-007: impossible calendar dates exhaust without inventing dates", () => {
  const time = buildCalendar({ hour: 0, minute: 0, months: [2], daysOfMonth: [30, 31] });

  assert.equal(getNextSelection({ time }, defaultContext), null);
});

test.test("AS-007: calendar end boundary is exclusive even at an otherwise selected date", () => {
  const time = buildCalendar({ hour: 11, minute: 0 });

  assert.equal(getNextSelection({ time, endAt: "2026-12-15T11:00:00.000Z" }, defaultContext), null);
  assert.equal(getNextSelection({ time, startAt: "2026-12-15T11:00:00.000Z" }, defaultContext).scheduledAt, "2026-12-15T11:00:00.000Z");
});

test.test("AS-007: DST gap shifts by its actual one-hour offset or skips", () => {
  const context = { ...defaultContext, cutoffAt: "2026-03-08T00:00:00.000Z" };
  const shifted = buildCalendar({ timeZone: "America/New_York", hour: 2, minute: 30 }, context);
  const skipped = { ...shifted, gap: "skip" };
  const shiftedSelection = getNextSelection({ time: shifted }, context);

  assert.equal(shiftedSelection.scheduledAt, "2026-03-08T07:30:00.000Z");
  assert.equal(shiftedSelection.source.localTime, "02:30:00.000");
  assert.equal(shiftedSelection.source.branch, "shifted");
  assert.equal(getNextSelection({ time: skipped }, context).scheduledAt, "2026-03-09T06:30:00.000Z");
});

test.test("AS-007: non-hour DST gap uses the actual thirty-minute offset", () => {
  const context = { ...defaultContext, cutoffAt: "2026-10-03T14:00:00.000Z" };
  const time = buildCalendar({ timeZone: "Australia/Lord_Howe", hour: 2, minute: 15 }, context);
  const selection = getNextSelection({ time }, context);

  assert.equal(selection.scheduledAt, "2026-10-03T15:45:00.000Z");
  assert.equal(selection.source.branch, "shifted");
});

test.test("AS-007: all four fold policies retain the requested ambiguity branch", () => {
  const context = { ...defaultContext, cutoffAt: "2026-11-01T00:00:00.000Z" };
  const time = buildCalendar({ timeZone: "America/New_York", hour: 1, minute: 30, fold: "both" }, context);
  const selections = listSelections({ time }, { ...context, count: 3 });

  assert.deepEqual(selections.map((selection) => selection.scheduledAt), ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z", "2026-11-02T06:30:00.000Z"]);
  assert.deepEqual(selections.map((selection) => selection.source.branch), ["earlier", "later", "unique"]);
  assert.notEqual(selections[0].occurrenceId, selections[1].occurrenceId);
  assert.equal(getNextSelection({ time: { ...time, fold: "earlier" } }, context).scheduledAt, selections[0].scheduledAt);
  assert.equal(getNextSelection({ time: { ...time, fold: "later" } }, context).scheduledAt, selections[1].scheduledAt);
  assert.equal(getNextSelection({ time: { ...time, fold: "skip" } }, context).scheduledAt, selections[2].scheduledAt);
});

test.test("AS-007: Apia skipped-day collision preserves both nominal identities", () => {
  const context = { ...defaultContext, cutoffAt: "2011-12-29T20:00:00.000Z" };
  const time = buildCalendar({ timeZone: "Pacific/Apia", hour: 9, minute: 0 }, context);
  const selections = listSelections({ time }, { ...context, count: 3 });

  assert.equal(selections[0].scheduledAt, "2011-12-30T19:00:00.000Z");
  assert.equal(selections[1].scheduledAt, selections[0].scheduledAt);
  assert.deepEqual(selections.slice(0, 2).map((selection) => selection.source.localDate), ["2011-12-30", "2011-12-31"]);
  assert.deepEqual(selections.slice(0, 2).map((selection) => selection.source.branch), ["shifted", "unique"]);
  assert.notEqual(selections[0].occurrenceId, selections[1].occurrenceId);
  assert.ok(compareSelections(selections[0], selections[1]) < 0);
  assert.equal(selections[2].source.localDate, "2012-01-01");
});

test.test("AS-007: generation cutoff inside Apia's skipped day still finds shifted nominal source", () => {
  const context = { ...defaultContext, cutoffAt: "2011-12-30T18:00:00.000Z" };
  const time = buildCalendar({ timeZone: "Pacific/Apia", hour: 9, minute: 0 }, context);
  const selections = listSelections({ time }, { ...context, count: 2 });

  assert.deepEqual(selections.map((selection) => selection.source.localDate), ["2011-12-30", "2011-12-31"]);
});

test.test("occurrence identity is the exact specified compact JSON hash", () => {
  const time = buildCalendar({ hour: 11, minute: 0 });
  const selection = getNextSelection({ time }, defaultContext);
  const occurrenceId = `o-${crypto.createHash("sha256").update('["test-instance","test-schedule","1",{"kind":"calendar","localDate":"2026-12-15","localTime":"11:00:00.000","branch":"unique"}]').digest("hex")}`;

  assert.equal(selection.occurrenceId, occurrenceId);
  assert.notEqual(getNextSelection({ time }, { ...defaultContext, definitionGeneration: "2" }).occurrenceId, occurrenceId);
});

test.test("AS-008: persisted cursor prevents replay despite backward observation or altered resolved instants", () => {
  const time = buildCalendar({ hour: 11, minute: 0 });
  const definition = { time };
  const selections = listSelections(definition, { ...defaultContext, count: 2 });
  const materializedSelection = structuredClone(selections[1]);
  const nextSelection = getNextSelection(definition, {
    ...defaultContext,
    completedThrough: selections[1],
    resolveZonedSelections: (timeRule, localDate) => [{ scheduledAt: `${localDate}T10:00:00.000Z`, branch: "unique" }],
  });

  assert.equal(nextSelection.source.localDate, "2026-12-17");
  assert.equal(nextSelection.scheduledAt, "2026-12-17T10:00:00.000Z");
  assert.deepEqual(selections[1], materializedSelection);
});

test.test("AS-008: a completed unique date is not re-emitted when zone data adds a fold", () => {
  const time = buildCalendar({ hour: 11, minute: 0, fold: "both" });
  const selection = getNextSelection({ time }, defaultContext);
  const nextSelection = getNextSelection({ time }, {
    ...defaultContext,
    completedThrough: selection,
    resolveZonedSelections: (timeRule, localDate) => [
      { scheduledAt: `${localDate}T11:00:00.000Z`, branch: "earlier" },
      { scheduledAt: `${localDate}T12:00:00.000Z`, branch: "later" },
    ],
  });

  assert.equal(nextSelection.source.localDate, "2026-12-16");
  assert.equal(nextSelection.source.branch, "earlier");
});

test.test("AS-008: a completed earlier branch retains the later branch after a zone-data change", () => {
  const time = buildCalendar({ hour: 11, minute: 0, fold: "both" });
  const context = {
    ...defaultContext,
    resolveZonedSelections: (timeRule, localDate) => [
      { scheduledAt: `${localDate}T11:00:00.000Z`, branch: "earlier" },
      { scheduledAt: `${localDate}T12:00:00.000Z`, branch: "later" },
    ],
  };
  const selection = getNextSelection({ time }, context);
  const nextSelection = getNextSelection({ time }, { ...context, completedThrough: selection });

  assert.equal(nextSelection.source.localDate, selection.source.localDate);
  assert.equal(nextSelection.source.branch, "later");
});

test.test("bounded calendar search reports its limit without advancing or falsely exhausting", () => {
  const time = buildCalendar({ hour: 11, minute: 0 });
  const context = { ...defaultContext, resolveZonedSelections: () => [] };

  assert.throws(() => getNextSelection({ time }, context), { code: "LIMIT_EXCEEDED" });
  assert.equal(context.completedThrough, null);
});

test.test("instant and rule validation rejects ambiguous syntax, invalid ranges, and unknown fields", () => {
  for (const instant of ["2026-12-15T10:00:00", "2026-12-15T10:00:60Z", "2026-12-15T10:00:00.0001Z", "2026-02-30T10:00:00Z", "2026-12-15T24:00:00Z", "2026-12-15T10:00:00+25:00"]) {
    assert.throws(() => normalizeInstant(instant), { code: "INVALID_INPUT" });
  }

  for (const time of [
    { kind: "after", delayMs: 0 },
    { kind: "interval", everyMs: 999 },
    { kind: "interval", everyMs: 1000.5 },
    { kind: "at", at: "2026-12-15T10:00:00Z", unexpected: true },
    { kind: "calendar", timeZone: "+01:00", hour: 0, minute: 0 },
    { kind: "calendar", timeZone: "Invalid/Zone", hour: 0, minute: 0 },
    { kind: "calendar", timeZone: "UTC", hour: 24, minute: 0 },
    { kind: "calendar", timeZone: "UTC", hour: 0, minute: 0, months: [] },
    { kind: "calendar", timeZone: "UTC", hour: 0, minute: 0, weekdays: [0] },
    { kind: "calendar", timeZone: "UTC", hour: 0, minute: 0, gap: "earlier" },
    { kind: "calendar", timeZone: "UTC", hour: 0, minute: 0, second: null },
    { kind: "calendar", timeZone: "UTC", hour: 0, minute: 0, gap: null },
    { kind: "calendar", timeZone: "UTC", hour: 0, minute: 0, fold: null },
  ]) {
    assert.throws(() => resolveTimeRule(time, defaultContext), { code: "INVALID_INPUT" });
  }

  assert.equal(normalizeInstant("2026-12-15t12:30:01.2+02:30"), "2026-12-15T10:00:01.200Z");
  assert.throws(() => resolveTimeRule({ kind: "interval", everyMs: 1000 }, { ...defaultContext, minimumIntervalMs: 2000 }), { code: "INVALID_INPUT" });
});

test.test("four-digit date exhaustion and exact large interval arithmetic", () => {
  const context = { ...defaultContext, cutoffAt: "9999-12-31T23:59:59.000Z" };
  const time = resolveTimeRule({ kind: "interval", everyMs: 1000 }, context);

  assert.equal(getNextSelection({ time }, context), null);
  assert.throws(() => resolveTimeRule({ kind: "after", delayMs: 1000 }, context), { code: "INVALID_INPUT" });

  const hugeInterval = resolveTimeRule({ kind: "interval", everyMs: Number.MAX_SAFE_INTEGER }, defaultContext);

  assert.equal(getNextSelection({ time: hugeInterval }, defaultContext), null);

  const calendarTime = buildCalendar({ timeZone: "America/New_York", hour: 23, minute: 59 }, context);

  assert.equal(getNextSelection({ time: calendarTime }, context), null);
});

test.test("native zone resolver remains independently inspectable", () => {
  const time = buildCalendar({ hour: 11, minute: 22, second: 33 });

  assert.deepEqual(resolveZonedSelections(time, "2026-12-16"), [{ scheduledAt: "2026-12-16T11:22:33.000Z", branch: "unique" }]);
});

function buildCalendar(fields, context = defaultContext) {
  return resolveTimeRule({ kind: "calendar", timeZone: "UTC", ...fields }, context);
}
