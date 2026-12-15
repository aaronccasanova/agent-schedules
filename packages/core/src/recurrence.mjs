import * as crypto from "node:crypto";

const instantPattern = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:[0-5]\d(?:\.\d{1,3})?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const decimalPattern = /^(0|[1-9][0-9]*)$/;
const branchRanks = { unique: 0, shifted: 1, earlier: 2, later: 3 };
const minimumEpochMilliseconds = -62167219200000n;
const maximumEpochMilliseconds = 253402300799999n;
const maximumCalendarCandidates = 10000;
const allMonths = Array.from({ length: 12 }, (unusedValue, index) => index + 1);
const allDays = Array.from({ length: 31 }, (unusedValue, index) => index + 1);

/** Resolve shorthand only after the mutation receipt and revision checks. */
export function resolveTimeRule(timeInput, context) {
  requireTemporal();
  validateObject(timeInput);

  const cutoffAt = normalizeInstant(context.cutoffAt);

  if (timeInput.kind === "at") {
    validateFields(timeInput, ["kind", "at"]);

    return { kind: "at", at: normalizeInstant(timeInput.at) };
  }

  if (timeInput.kind === "after") {
    validateFields(timeInput, ["kind", "delayMs"]);
    validateInteger(timeInput.delayMs, 1, Number.MAX_SAFE_INTEGER);

    const epochMilliseconds = getEpochMilliseconds(cutoffAt) + BigInt(timeInput.delayMs);

    return { kind: "at", at: formatEpochMilliseconds(epochMilliseconds) };
  }

  if (timeInput.kind === "interval") {
    validateFields(timeInput, ["kind", "everyMs", "anchorAt"]);
    validateInteger(timeInput.everyMs, context.minimumIntervalMs ?? 1000, Number.MAX_SAFE_INTEGER);

    const hasPreservedAnchor = timeInput.anchorAt === undefined
      && context.previousTime?.kind === "interval"
      && context.previousTime.everyMs === timeInput.everyMs;

    const anchorAt = hasPreservedAnchor
      ? normalizeInstant(context.previousTime.anchorAt)
      : normalizeInstant(timeInput.anchorAt ?? cutoffAt);

    return { kind: "interval", everyMs: timeInput.everyMs, anchorAt };
  }

  if (timeInput.kind !== "calendar") {
    throw createRecurrenceError("INVALID_INPUT", "Unsupported time rule kind.");
  }

  validateFields(timeInput, ["kind", "timeZone", "hour", "minute", "second", "months", "daysOfMonth", "weekdays", "gap", "fold"]);
  validateInteger(timeInput.hour, 0, 23);
  validateInteger(timeInput.minute, 0, 59);
  validateInteger(timeInput.second === undefined ? 0 : timeInput.second, 0, 59);

  const timeRule = {
    kind: "calendar",
    timeZone: validateTimeZone(timeInput.timeZone),
    hour: timeInput.hour,
    minute: timeInput.minute,
    second: timeInput.second === undefined ? 0 : timeInput.second,
  };

  for (const [field, maximum] of [["months", 12], ["daysOfMonth", 31], ["weekdays", 7]]) {
    if (timeInput[field] === undefined) continue;

    if (!Array.isArray(timeInput[field]) || timeInput[field].length === 0) {
      throw createRecurrenceError("INVALID_INPUT", "Calendar selectors must be nonempty arrays.");
    }

    for (const value of timeInput[field]) validateInteger(value, 1, maximum);

    timeRule[field] = [...new Set(timeInput[field])].sort((left, right) => left - right);
  }

  timeRule.gap = timeInput.gap === undefined ? "shiftForward" : timeInput.gap;
  timeRule.fold = timeInput.fold === undefined ? "earlier" : timeInput.fold;

  if (!["shiftForward", "skip"].includes(timeRule.gap)
    || !["earlier", "later", "both", "skip"].includes(timeRule.fold)) {
    throw createRecurrenceError("INVALID_INPUT", "Unsupported calendar ambiguity policy.");
  }

  return timeRule;
}

/** cutoffAt is the generation boundary, never the current reconciliation time. */
export function getNextSelection(definition, context) {
  requireTemporal();

  try {
    return selectNextSelection(definition, context);
  } catch (error) {
    if (error.code) throw error;

    throw createRecurrenceError("INVALID_INPUT", "The recurrence or evaluation cursor contains an invalid time value.");
  }
}

function selectNextSelection(definition, context) {
  const selectionBounds = getSelectionBounds(definition, context);

  if (selectionBounds.isEmpty) return null;

  if (definition.time.kind === "at") {
    if (context.completedThrough !== null && context.completedThrough !== undefined) return null;

    const scheduledAt = normalizeInstant(definition.time.at);

    if (!isWithinBounds(scheduledAt, selectionBounds, false)) return null;

    return buildSelection(scheduledAt, { kind: "at" }, context);
  }

  if (definition.time.kind === "interval") {
    return getNextIntervalSelection(definition, context, selectionBounds);
  }

  if (definition.time.kind === "calendar") {
    return getNextCalendarSelection(definition, context, selectionBounds);
  }

  throw createRecurrenceError("INVALID_INPUT", "The stored time rule must be resolved before enumeration.");
}

export function listSelections(definition, context) {
  const count = context.count ?? 5;

  validateInteger(count, 1, 10000);

  const selections = [];
  let completedThrough = context.completedThrough ?? null;

  while (selections.length < count) {
    const nextSelection = getNextSelection(definition, { ...context, completedThrough });

    if (nextSelection === null) break;

    selections.push(nextSelection);
    completedThrough = nextSelection;
  }

  return selections;
}

export function normalizeInstant(value) {
  requireTemporal();

  if (typeof value !== "string" || !instantPattern.test(value)) {
    throw createRecurrenceError("INVALID_INPUT", "An instant requires a four-digit RFC 3339 date, an offset, and millisecond precision or less.");
  }

  try {
    const instant = Temporal.Instant.from(value);

    return formatEpochMilliseconds(BigInt(instant.epochMilliseconds));
  } catch (error) {
    if (error.code) throw error;

    throw createRecurrenceError("INVALID_INPUT", "The instant is not a valid supported date and time.");
  }
}

/** Equal instants retain the specified nominal-source ordering. */
export function compareSelections(left, right) {
  const instantOrder = left.scheduledAt.localeCompare(right.scheduledAt);

  if (instantOrder !== 0) return instantOrder;

  return compareSelectionSources(left.source, right.source);
}

/** Injectable through context.resolveZonedSelections for controlled zone-data tests. */
export function resolveZonedSelections(timeRule, localDate) {
  requireTemporal();

  try {
    const plainDate = Temporal.PlainDate.from(localDate);
    const localDateTime = plainDate.toPlainDateTime({ hour: timeRule.hour, minute: timeRule.minute, second: timeRule.second });
    const earlier = localDateTime.toZonedDateTime(timeRule.timeZone, { disambiguation: "earlier" });
    const later = localDateTime.toZonedDateTime(timeRule.timeZone, { disambiguation: "later" });

    if (earlier.epochNanoseconds === later.epochNanoseconds) {
      return [getZonedSelection(earlier, "unique")].filter(Boolean);
    }

    const isFold = earlier.toPlainDateTime().equals(localDateTime)
      && later.toPlainDateTime().equals(localDateTime);

    if (!isFold) {
      if (timeRule.gap === "skip") return [];

      return [getZonedSelection(later, "shifted")].filter(Boolean);
    }

    if (timeRule.fold === "skip") return [];

    const selections = [];

    if (timeRule.fold === "earlier" || timeRule.fold === "both") {
      selections.push(getZonedSelection(earlier, "earlier"));
    }

    if (timeRule.fold === "later" || timeRule.fold === "both") {
      selections.push(getZonedSelection(later, "later"));
    }

    return selections.filter(Boolean);
  } catch (error) {
    if (error.code) throw error;

    throw createRecurrenceError("INVALID_INPUT", "The calendar selection could not be resolved with the configured time zone.");
  }
}

function getZonedSelection(zonedDateTime, branch) {
  const epochMilliseconds = BigInt(zonedDateTime.epochMilliseconds);

  if (epochMilliseconds < minimumEpochMilliseconds || epochMilliseconds > maximumEpochMilliseconds) return null;

  return { scheduledAt: formatEpochMilliseconds(epochMilliseconds), branch };
}

function requireTemporal() {
  if (globalThis.Temporal?.Instant && globalThis.Temporal?.PlainDate) return;

  throw createRecurrenceError("CAPABILITY_UNSUPPORTED", "This runtime must provide native Temporal.");
}

function validateObject(value) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) return;

  throw createRecurrenceError("INVALID_INPUT", "A time rule must be an object.");
}

function validateFields(value, fields) {
  if (Object.keys(value).every((field) => fields.includes(field))) return;

  throw createRecurrenceError("INVALID_INPUT", "The time rule contains an unsupported field.");
}

function validateInteger(value, minimum, maximum) {
  if (Number.isSafeInteger(value) && value >= minimum && value <= maximum) return;

  throw createRecurrenceError("INVALID_INPUT", "The time rule contains an out-of-range integer.");
}

function validateTimeZone(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 255
    || value.startsWith("+") || value.startsWith("-") || value.toUpperCase() === "Z") {
    throw createRecurrenceError("INVALID_INPUT", "A calendar time zone must be a recognized IANA identifier or UTC.");
  }

  try {
    const zonedDateTime = Temporal.ZonedDateTime.from({ year: 2000, month: 1, day: 1, timeZone: value });

    return zonedDateTime.timeZoneId;
  } catch {
    throw createRecurrenceError("INVALID_INPUT", "The calendar time zone is not recognized.");
  }
}

function getEpochMilliseconds(instant) {
  return BigInt(Temporal.Instant.from(instant).epochMilliseconds);
}

function formatEpochMilliseconds(epochMilliseconds) {
  if (epochMilliseconds < minimumEpochMilliseconds || epochMilliseconds > maximumEpochMilliseconds) {
    throw createRecurrenceError("INVALID_INPUT", "The resolved instant is outside the supported four-digit-year range.");
  }

  return Temporal.Instant.fromEpochMilliseconds(Number(epochMilliseconds)).toString({ fractionalSecondDigits: 3 });
}

function getSelectionBounds(definition, context) {
  const cutoffAt = normalizeInstant(context.cutoffAt);
  const startAt = definition.startAt == null ? null : normalizeInstant(definition.startAt);
  const endAt = definition.endAt == null ? null : normalizeInstant(definition.endAt);

  if (startAt !== null && endAt !== null && startAt >= endAt) {
    throw createRecurrenceError("INVALID_INPUT", "The inclusive start must precede the exclusive end.");
  }

  const cutoffMilliseconds = getEpochMilliseconds(cutoffAt);
  const startMilliseconds = startAt === null ? minimumEpochMilliseconds : getEpochMilliseconds(startAt);
  const endMilliseconds = endAt === null ? maximumEpochMilliseconds + 1n : getEpochMilliseconds(endAt);
  const minimumMilliseconds = definition.time.kind === "at"
    ? startMilliseconds
    : (startMilliseconds > cutoffMilliseconds ? startMilliseconds : cutoffMilliseconds + 1n);

  return { cutoffAt, startAt, endAt, minimumMilliseconds, endMilliseconds, isEmpty: minimumMilliseconds >= endMilliseconds };
}

function isWithinBounds(scheduledAt, selectionBounds, isRecurring) {
  if (isRecurring && scheduledAt <= selectionBounds.cutoffAt) return false;
  if (selectionBounds.startAt !== null && scheduledAt < selectionBounds.startAt) return false;
  if (selectionBounds.endAt !== null && scheduledAt >= selectionBounds.endAt) return false;

  return true;
}

export function buildSelection(scheduledAt, source, context) {
  const occurrenceId = `o-${crypto.createHash("sha256")
    .update(JSON.stringify([context.instanceId, context.scheduleId, context.definitionGeneration, source]))
    .digest("hex")}`;

  return { occurrenceId, scheduledAt, source };
}

function getNextIntervalSelection(definition, context, selectionBounds) {
  const anchorMilliseconds = getEpochMilliseconds(normalizeInstant(definition.time.anchorAt));
  const intervalMilliseconds = BigInt(definition.time.everyMs);
  const distanceMilliseconds = selectionBounds.minimumMilliseconds - anchorMilliseconds;
  let ordinal = distanceMilliseconds <= 0n ? 1n : (distanceMilliseconds + intervalMilliseconds - 1n) / intervalMilliseconds;

  if (ordinal < 1n) ordinal = 1n;

  if (context.completedThrough != null) {
    const source = context.completedThrough.source;

    if (source.kind !== "interval" || !decimalPattern.test(source.ordinal)) {
      throw createRecurrenceError("INVALID_INPUT", "The evaluation cursor does not match the interval rule.");
    }

    const nextOrdinal = BigInt(source.ordinal) + 1n;

    if (nextOrdinal > ordinal) ordinal = nextOrdinal;
  }

  const epochMilliseconds = anchorMilliseconds + ordinal * intervalMilliseconds;

  if (epochMilliseconds >= selectionBounds.endMilliseconds || epochMilliseconds > maximumEpochMilliseconds) return null;

  return buildSelection(formatEpochMilliseconds(epochMilliseconds), { kind: "interval", ordinal: ordinal.toString() }, context);
}

function getNextCalendarSelection(definition, context, selectionBounds) {
  const timeRule = definition.time;
  const months = timeRule.months ?? allMonths;
  const days = timeRule.daysOfMonth ?? allDays;

  if (!months.some((month) => days.some((day) => day <= getDaysInMonth(2000, month)))) return null;

  const minimumInstant = Temporal.Instant.fromEpochMilliseconds(Number(selectionBounds.minimumMilliseconds));
  const minimumDate = minimumInstant.toZonedDateTimeISO("UTC").toPlainDate().subtract({ days: 2 });
  let firstDate = minimumDate.year < 0 ? Temporal.PlainDate.from("0000-01-01") : minimumDate;
  let cursorSource = null;

  if (context.completedThrough != null) {
    cursorSource = context.completedThrough.source;

    if (cursorSource.kind !== "calendar" || !(cursorSource.branch in branchRanks)) {
      throw createRecurrenceError("INVALID_INPUT", "The evaluation cursor does not match the calendar rule.");
    }

    const cursorDate = Temporal.PlainDate.from(cursorSource.localDate);

    if (Temporal.PlainDate.compare(cursorDate, firstDate) > 0) firstDate = cursorDate;
  }

  const endInstant = Temporal.Instant.fromEpochMilliseconds(Number(selectionBounds.endMilliseconds - 1n));
  const lastDate = endInstant.toZonedDateTimeISO("UTC").toPlainDate().add({ days: 2 });
  const lastYear = Math.min(lastDate.year, 9999);
  const localTime = `${String(timeRule.hour).padStart(2, "0")}:${String(timeRule.minute).padStart(2, "0")}:${String(timeRule.second).padStart(2, "0")}.000`;
  let visitedCandidates = 0;

  for (let year = firstDate.year; year <= lastYear; year += 1) {
    for (const month of months) {
      if (year === firstDate.year && month < firstDate.month) continue;

      for (const day of days) {
        if (year === firstDate.year && month === firstDate.month && day < firstDate.day) continue;
        if (day > getDaysInMonth(year, month)) continue;

        const plainDate = Temporal.PlainDate.from({ year, month, day });

        if (Temporal.PlainDate.compare(plainDate, lastDate) > 0) return null;
        if (timeRule.weekdays && !timeRule.weekdays.includes(plainDate.dayOfWeek)) continue;

        visitedCandidates += 1;

        if (visitedCandidates > maximumCalendarCandidates) {
          throw createRecurrenceError("LIMIT_EXCEEDED", "Calendar enumeration exceeded its bounded candidate budget without advancing the evaluation cursor.");
        }

        const localDate = plainDate.toString();
        const zonedSelections = (context.resolveZonedSelections ?? resolveZonedSelections)(timeRule, localDate);
        const selections = zonedSelections.map((zonedSelection) => buildSelection(
          normalizeInstant(zonedSelection.scheduledAt),
          { kind: "calendar", localDate, localTime, branch: zonedSelection.branch },
          context,
        )).sort(compareSelections);

        for (const selection of selections) {
          if (cursorSource && selection.source.localDate < cursorSource.localDate) continue;

          // A unique or shifted selection completes its local date even if new zone
          // data turns that date into a fold. Only an unfinished both-fold has a tail.
          if (cursorSource && selection.source.localDate === cursorSource.localDate
            && !(cursorSource.branch === "earlier" && timeRule.fold === "both" && selection.source.branch === "later")) continue;
          if (!isWithinBounds(selection.scheduledAt, selectionBounds, true)) continue;

          return selection;
        }
      }
    }
  }

  return null;
}

function getDaysInMonth(year, month) {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;

  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function compareSelectionSources(left, right) {
  if (left.kind === "at") return 0;

  if (left.kind === "interval") {
    const leftOrdinal = BigInt(left.ordinal);
    const rightOrdinal = BigInt(right.ordinal);

    return leftOrdinal < rightOrdinal ? -1 : leftOrdinal > rightOrdinal ? 1 : 0;
  }

  return left.localDate.localeCompare(right.localDate)
    || left.localTime.localeCompare(right.localTime)
    || branchRanks[left.branch] - branchRanks[right.branch];
}

function createRecurrenceError(code, message) {
  const error = new Error(message);

  error.code = code;
  error.retryable = false;
  error.outcome = "noEffect";
  error.details = null;

  return error;
}
