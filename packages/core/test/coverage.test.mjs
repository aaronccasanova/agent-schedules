import * as assert from "node:assert/strict";
import * as test from "node:test";

import { appendCoverageSelection, createCoverage, getCoverageSelections, mergeCoverage } from "../src/coverage.mjs";
import { buildSelection } from "../src/recurrence.mjs";

const identity = { instanceId: "instance", scheduleId: "schedule", definitionGeneration: "1" };
const calendarRule = { kind: "calendar", timeZone: "UTC", hour: 9, minute: 0, second: 0, gap: "shiftForward", fold: "both" };

// Original materialized selections are synthetic here. Native Temporal generation
// and persistence of these mappings is covered separately by conformance tests.
test.test("interval coverage reconstructs interior identities from its pinned cadence", () => {
  const coverage = createCoverage({ kind: "interval", everyMs: 300000, anchorAt: "2026-01-01T00:00:00.000Z" });

  for (let ordinal = 1; ordinal <= 100; ordinal += 1) {
    appendCoverageSelection(coverage, buildSelection(new Date(Date.parse("2026-01-01T00:00:00.000Z") + ordinal * 300000).toISOString(), { kind: "interval", ordinal: String(ordinal) }, identity));
  }

  assert.equal(coverage.spans.length, 1);
  assert.deepEqual(getCoverageSelections(coverage, "2026-01-01T00:15:00.000Z", identity), [buildSelection("2026-01-01T00:15:00.000Z", { kind: "interval", ordinal: "3" }, identity)]);
  assert.deepEqual(getCoverageSelections(coverage, "2026-01-01T00:15:00.001Z", identity), []);
});

test.test("calendar mapping preserves DST interiors without consulting zone data", () => {
  const coverage = createCoverage(calendarRule);

  for (const date of ["2026-03-06", "2026-03-07"]) appendCoverageSelection(coverage, calendarSelection(date, `${date}T14:00:00.000Z`));
  for (const date of ["2026-03-08", "2026-03-09", "2026-03-10"]) appendCoverageSelection(coverage, calendarSelection(date, `${date}T13:00:00.000Z`));

  assert.equal(coverage.spans.length, 2);
  assert.deepEqual(getCoverageSelections(coverage, "2026-03-09T13:00:00.000Z", identity), [calendarSelection("2026-03-09", "2026-03-09T13:00:00.000Z")]);
  assert.deepEqual(getCoverageSelections(coverage, "2026-03-09T14:00:00.000Z", identity), []);
});

test.test("shifted gaps retain nominal-to-UTC delta and colliding Apia identities", () => {
  const coverage = createCoverage(calendarRule);
  const shifted = calendarSelection("2011-12-30", "2011-12-30T19:00:00.000Z", "shifted");
  const following = calendarSelection("2011-12-31", "2011-12-30T19:00:00.000Z");

  appendCoverageSelection(coverage, shifted);
  appendCoverageSelection(coverage, following);

  assert.equal(coverage.spans[0].deltaMs, 36000000);
  assert.equal(coverage.spans[1].deltaMs, -50400000);
  assert.deepEqual(getCoverageSelections(coverage, following.scheduledAt, identity), [shifted, following]);
});

test.test("omitted matching dates split otherwise identical mappings", () => {
  const coverage = createCoverage(calendarRule);

  appendCoverageSelection(coverage, calendarSelection("2026-03-07", "2026-03-07T09:00:00.000Z"));
  appendCoverageSelection(coverage, calendarSelection("2026-03-09", "2026-03-09T09:00:00.000Z"));

  assert.equal(coverage.spans.length, 2);
  assert.deepEqual(getCoverageSelections(coverage, "2026-03-08T09:00:00.000Z", identity), []);
});

test.test("selector-excluded dates allow compact spans without inventing occurrences", () => {
  const coverage = createCoverage({ ...calendarRule, weekdays: [1, 3, 5] });

  for (const date of ["2026-01-05", "2026-01-07", "2026-01-09"]) appendCoverageSelection(coverage, calendarSelection(date, `${date}T09:00:00.000Z`));

  assert.equal(coverage.spans.length, 1);
  assert.deepEqual(getCoverageSelections(coverage, "2026-01-06T09:00:00.000Z", identity), []);
  assert.equal(getCoverageSelections(coverage, "2026-01-07T09:00:00.000Z", identity).length, 1);
});

test.test("fold branches and historical millisecond deltas retain exact source identities", () => {
  const coverage = createCoverage(calendarRule);
  const earlier = calendarSelection("2026-11-01", "2026-11-01T13:59:42.123Z", "earlier");
  const later = calendarSelection("2026-11-01", "2026-11-01T14:59:42.123Z", "later");

  appendCoverageSelection(coverage, earlier);
  appendCoverageSelection(coverage, later);

  assert.deepEqual(getCoverageSelections(coverage, earlier.scheduledAt, identity), [earlier]);
  assert.deepEqual(getCoverageSelections(coverage, later.scheduledAt, identity), [later]);
});

test.test("buffer merging does not mutate frozen coverage or bridge omitted dates", () => {
  const original = createCoverage(calendarRule, calendarSelection("2026-01-01", "2026-01-01T09:00:00.000Z"));
  const addition = createCoverage(calendarRule, calendarSelection("2026-01-03", "2026-01-03T09:00:00.000Z"));
  const merged = mergeCoverage(original, addition);

  assert.equal(original.spans.length, 1);
  assert.equal(merged.spans.length, 2);
  assert.deepEqual(getCoverageSelections(merged, "2026-01-02T09:00:00.000Z", identity), []);
});

test.test("coverage bounds include a later source mapped backward across an earlier instant", () => {
  const coverage = createCoverage(calendarRule);

  appendCoverageSelection(coverage, calendarSelection("2026-01-01", "2026-01-02T09:00:00.000Z"));
  appendCoverageSelection(coverage, calendarSelection("2026-01-02", "2026-01-01T09:00:00.000Z"));

  assert.equal(coverage.minimumAt, "2026-01-01T09:00:00.000Z");
  assert.equal(coverage.maximumAt, "2026-01-02T09:00:00.000Z");
  assert.equal(getCoverageSelections(coverage, coverage.minimumAt, identity)[0].source.localDate, "2026-01-02");
});

test.test("span limit allows a same-tail extension but rejects a new mapping without modifying its input", () => {
  const coverage = createCoverage(calendarRule);

  for (let index = 0; index < 10000; index += 1) {
    const localDate = new Date(Date.parse("2000-01-01T00:00:00.000Z") + index * 86400000).toISOString().slice(0, 10);

    appendCoverageSelection(coverage, calendarSelection(localDate, `${localDate}T${index % 2 ? "10" : "09"}:00:00.000Z`));
  }

  const nextDate = new Date(Date.parse("2000-01-01T00:00:00.000Z") + 10000 * 86400000).toISOString().slice(0, 10);
  const extension = mergeCoverage(coverage, createCoverage(calendarRule, calendarSelection(nextDate, `${nextDate}T10:00:00.000Z`)));

  assert.equal(extension.spans.length, 10000);
  assert.notEqual(extension.spans.at(-1).lastSelection.scheduledAt, coverage.spans.at(-1).lastSelection.scheduledAt);
  assert.throws(() => mergeCoverage(coverage, createCoverage(calendarRule, calendarSelection(nextDate, `${nextDate}T09:00:00.000Z`))), { code: "LIMIT_EXCEEDED" });
  assert.equal(coverage.spans.length, 10000);
});

function calendarSelection(localDate, scheduledAt, branch = "unique") {
  return buildSelection(scheduledAt, { kind: "calendar", localDate, localTime: "09:00:00.000", branch }, identity);
}
