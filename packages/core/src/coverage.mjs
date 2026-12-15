import { createError } from "./common.mjs";
import { buildSelection } from "./recurrence.mjs";

const maximumCoverageSpans = 10000;
const dayMilliseconds = 86400000;

/** Record original nominal-to-UTC mappings without consulting future zone data. */
export function createCoverage(time, selection) {
  const coverage = { time: structuredClone(time), spans: [], minimumAt: null, maximumAt: null };

  if (selection) appendCoverageSelection(coverage, selection);

  return coverage;
}

export function appendCoverageSelection(coverage, selection) {
  const deltaMs = selection.source.kind === "calendar"
    ? Date.parse(selection.scheduledAt) - Date.parse(`${selection.source.localDate}T${selection.source.localTime}Z`)
    : null;

  appendSpan(coverage, { firstSelection: selection, lastSelection: selection, deltaMs });
}

export function mergeCoverage(coverage, addition) {
  const mergedCoverage = structuredClone(coverage);

  for (const span of addition.spans) appendSpan(mergedCoverage, span);

  return mergedCoverage;
}

export function getCoverageSelections(coverage, nominalAt, context) {
  const selections = [];

  for (const span of coverage?.spans ?? []) {
    if (nominalAt < span.firstSelection.scheduledAt || nominalAt > span.lastSelection.scheduledAt) continue;

    const source = span.firstSelection.source;

    if (source.kind === "at") {
      if (nominalAt === span.firstSelection.scheduledAt) selections.push(span.firstSelection);
      continue;
    }

    if (source.kind === "interval") {
      const distance = BigInt(Date.parse(nominalAt)) - BigInt(Date.parse(span.firstSelection.scheduledAt));
      const interval = BigInt(coverage.time.everyMs);

      if (distance % interval !== 0n) continue;

      const ordinal = BigInt(source.ordinal) + distance / interval;

      if (ordinal > BigInt(span.lastSelection.source.ordinal)) continue;

      selections.push(buildSelection(nominalAt, { kind: "interval", ordinal: ordinal.toString() }, context));
      continue;
    }

    const nominalLocal = new Date(Date.parse(nominalAt) - span.deltaMs);
    const localDateTime = nominalLocal.toISOString();
    const localDate = localDateTime.slice(0, 10);
    const localTime = localDateTime.slice(11, -1);

    if (localDate < source.localDate || localDate > span.lastSelection.source.localDate) continue;
    if (localTime !== source.localTime || !matchesCalendarDate(coverage.time, nominalLocal)) continue;

    selections.push(buildSelection(nominalAt, { ...source, localDate }, context));
  }

  return selections;
}

function appendSpan(coverage, span) {
  const minimumAt = [span.firstSelection.scheduledAt, span.lastSelection.scheduledAt].sort()[0];
  const maximumAt = [span.firstSelection.scheduledAt, span.lastSelection.scheduledAt].sort()[1];

  const previous = coverage.spans.at(-1);
  const mergeable = previous && canMergeSpans(coverage.time, previous, span);

  if (!mergeable && coverage.spans.length >= maximumCoverageSpans) throw createError("LIMIT_EXCEEDED", "Occurrence coverage exceeded its bounded mapping-span limit.");

  coverage.minimumAt = coverage.minimumAt === null || minimumAt < coverage.minimumAt ? minimumAt : coverage.minimumAt;
  coverage.maximumAt = coverage.maximumAt === null || maximumAt > coverage.maximumAt ? maximumAt : coverage.maximumAt;

  if (mergeable) {
    previous.lastSelection = span.lastSelection;
    return;
  }

  coverage.spans.push(structuredClone(span));
}

function canMergeSpans(time, previous, next) {
  const previousSource = previous.lastSelection.source;
  const nextSource = next.firstSelection.source;

  if (previousSource.kind === "interval") return BigInt(nextSource.ordinal) === BigInt(previousSource.ordinal) + 1n;
  if (previousSource.kind !== "calendar" || previous.deltaMs !== next.deltaMs || previousSource.branch !== nextSource.branch) return false;
  if (previousSource.localTime !== nextSource.localTime || previousSource.localDate >= nextSource.localDate) return false;

  // A skipped matching date is a hole, even when the next emitted mapping has
  // the same offset. Only merge adjacent candidates under the pinned selectors.
  const nextMilliseconds = Date.parse(`${nextSource.localDate}T00:00:00.000Z`);

  for (let candidateMilliseconds = Date.parse(`${previousSource.localDate}T00:00:00.000Z`) + dayMilliseconds;
    candidateMilliseconds <= nextMilliseconds; candidateMilliseconds += dayMilliseconds) {
    if (matchesCalendarDate(time, new Date(candidateMilliseconds))) return candidateMilliseconds === nextMilliseconds;
  }

  return false;
}

function matchesCalendarDate(time, date) {
  return (!time.months || time.months.includes(date.getUTCMonth() + 1))
    && (!time.daysOfMonth || time.daysOfMonth.includes(date.getUTCDate()))
    && (!time.weekdays || time.weekdays.includes(date.getUTCDay() || 7));
}
