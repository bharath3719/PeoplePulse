import { addDays, istMinutesOfDay, toIstDate, type IstDate } from '../date/india';

/**
 * Shifts (ATT-04): when someone is due at work, as minutes past IST midnight.
 *
 * Minutes, not "09:30" strings, for the reason leave is hundredths of a day:
 * lateness, half days and overtime are all comparisons and differences of these
 * numbers. "HH:MM" exists only at the edge — the form, the API body, the screen
 * — through `parseClock` and `formatClock`, and nowhere in between.
 *
 * A shift whose end is at or before its start runs past midnight: 22:00-06:00
 * ends at 06:00 the next morning. That is the whole definition of a night
 * shift here. There is no separate "is night" flag to disagree with the times.
 */
export interface ShiftTimes {
  /** 0..1439, IST. */
  readonly startMinute: number;
  /** 0..1439, IST. At or before startMinute means the next day. */
  readonly endMinute: number;
}

export const MINUTES_PER_DAY = 24 * 60;

export class ClockError extends Error {}

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** "09:30" -> 570. Twenty-four hour clock, always two digits each side. */
export function parseClock(value: string): number {
  const match = CLOCK.exec(value);
  if (!match) throw new ClockError(`not a time (HH:MM, 24-hour): "${value}"`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 570 -> "09:30". */
export function formatClock(minute: number): string {
  if (!Number.isInteger(minute) || minute < 0 || minute >= MINUTES_PER_DAY) {
    throw new ClockError(`not a minute of the day: ${minute}`);
  }
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

/** True for a shift that ends the morning after it starts. */
export function crossesMidnight(shift: ShiftTimes): boolean {
  return shift.endMinute <= shift.startMinute;
}

/** How long the shift is, start to end. 22:00-06:00 is 480. */
export function shiftLengthMinutes(shift: ShiftTimes): number {
  return crossesMidnight(shift)
    ? MINUTES_PER_DAY - shift.startMinute + shift.endMinute
    : shift.endMinute - shift.startMinute;
}

/**
 * How long a day's work has to be to count as a full day, and as half of one
 * (TR-11). Per shift, because six hours is most of a short shift and not much
 * of a long one.
 */
export interface DayThresholds {
  readonly fullDayMinutes: number;
  readonly halfDayMinutes: number;
}

/**
 * Thresholds for a shift nobody has set them for: the shift less an hour for a
 * meal break, and half of that. 09:30-18:30 gives 8h and 4h, the figures most
 * Indian offices already use. They are a default HR changes, not a rule of any
 * Act.
 */
export function defaultDayThresholds(shift: ShiftTimes): DayThresholds {
  const length = shiftLengthMinutes(shift);
  const fullDayMinutes = length > 120 ? length - 60 : length;
  return { fullDayMinutes, halfDayMinutes: Math.max(1, Math.floor(fullDayMinutes / 2)) };
}

/**
 * What is wrong with a shift's thresholds, given whatever of them is known: a
 * half day longer than a full one, or a full day longer than the shift (nobody
 * could ever work one). Shared by the form's schema and by a change to one
 * field of an existing shift, which has to be checked against the rest of it.
 */
export function thresholdProblems(
  times: ShiftTimes | null,
  thresholds: { fullDayMinutes?: number | undefined; halfDayMinutes?: number | undefined },
): { field: 'fullDayMinutes' | 'halfDayMinutes'; message: string }[] {
  const problems: { field: 'fullDayMinutes' | 'halfDayMinutes'; message: string }[] = [];
  const { fullDayMinutes: full, halfDayMinutes: half } = thresholds;
  if (times && full !== undefined && full > shiftLengthMinutes(times)) {
    problems.push({ field: 'fullDayMinutes', message: `Longer than the shift, which is ${formatDuration(shiftLengthMinutes(times))}` });
  }
  if (full !== undefined && half !== undefined && half > full) {
    problems.push({ field: 'halfDayMinutes', message: 'Longer than a full day' });
  }
  return problems;
}

/** 540 -> "9h", 510 -> "8h 30m", 22 -> "22m". */
export function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${String(m).padStart(2, '0')}m`;
}

/**
 * The shift someone was rostered on for an attendance date. Null when there is
 * none: no roster entry, and the company has no default shift.
 */
export type ShiftResolver = (date: IstDate) => ShiftTimes | null;

/**
 * Which attendance day a punch belongs to.
 *
 * THE RULE (OPEN.md D-17, generalised here): a punch belongs to the nearer of
 * two shifts — yesterday's, or today's. The boundary is the midpoint of the gap
 * between yesterday's shift ending and today's starting. Before it, the punch is
 * the tail of yesterday's shift; from it, the start of today's.
 *
 *   Night shift 22:00-06:00 every day: yesterday's ends 06:00 today, today's
 *   starts 22:00, so the boundary is 14:00. Out at 06:10 -> yesterday. In at
 *   21:50 -> today. One shift, one attendance day — the day it STARTED, which is
 *   what D-17 rules. Otherwise both days show a missing punch and LOP is wrong
 *   twice instead of right once.
 *
 *   Day shift 09:30-18:30: yesterday's ended 18:30, today's starts 09:30, so the
 *   boundary is 02:00. Out at 00:40 after a long evening -> yesterday, where the
 *   work was. In at 09:20 -> today.
 *
 *   Night shift on the 13th, day shift 09:30 on the 14th: the boundary is 07:45,
 *   so the 14th's early arrival at 08:45 is the 14th's, not the tail of the 13th.
 *
 * With no shift either day the punch belongs to the IST date it happened on.
 * A punch is never filed under TOMORROW: a shift is taken to start no earlier
 * than midnight of its own date.
 */
export function attendanceDateOf(instant: Date, shiftOn: ShiftResolver): IstDate {
  const date = toIstDate(instant);
  const yesterday = addDays(date, -1);
  return istMinutesOfDay(instant) < handoverMinute(shiftOn(yesterday), shiftOn(date)) ? yesterday : date;
}

/**
 * The instant an attendance day stops taking punches: from then on, a punch
 * belongs to the next day. It is the boundary `attendanceDateOf` files by, so a
 * day is never judged while a punch could still be filed under it.
 *
 *   Day shift 09:30-18:30, the same tomorrow: 02:00 tomorrow.
 *   Night shift 22:00-06:00, the same tomorrow: 14:00 tomorrow.
 *   No shift today: midnight. Punches go by the calendar.
 */
export function attendanceDayEnds(date: IstDate, shiftOn: ShiftResolver): Date {
  const next = addDays(date, 1);
  // A punch is never filed under tomorrow, so a boundary before midnight still
  // leaves the rest of today's calendar date with today.
  const minute = Math.max(0, handoverMinute(shiftOn(date), shiftOn(next)));
  return new Date(istMidnight(next).getTime() + minute * 60_000);
}

/**
 * A clock time stated for an attendance day, as the instant that is filed under
 * that day: on the date itself, or the morning after. A night shift's "out at
 * 06:00" is the next morning; a day worker's "out at 00:40" after a long
 * evening is too. Null when neither instant belongs to the day, such as 15:00
 * for a night shift, which falls in the gap between two nights.
 *
 * It uses the same boundary punches are filed by (attendanceDateOf), so a
 * correction can never land on a day other than the one it was asked for.
 */
export function placeOnDay(date: IstDate, minute: number, shiftOn: ShiftResolver): Date | null {
  for (const day of [date, addDays(date, 1)]) {
    const at = new Date(istMidnight(day).getTime() + minute * 60_000);
    if (attendanceDateOf(at, shiftOn) === date) return at;
  }
  return null;
}

/** The instant an IST date begins. */
export function istMidnight(date: IstDate): Date {
  return new Date(`${date}T00:00:00+05:30`);
}

/** The instant a shift starts on an attendance date. A shift never starts before its own date's midnight. */
export function shiftStartsAt(date: IstDate, shift: ShiftTimes): Date {
  return new Date(istMidnight(date).getTime() + shift.startMinute * 60_000);
}

/**
 * Minutes after a date's IST midnight before which a punch is the tail of the
 * previous day's shift: the midpoint of the gap between `previous` ending and
 * `today` starting. Zero or less means no punch on the date is. There is one
 * implementation, used both to file punches and to know when a day is over.
 */
function handoverMinute(previous: ShiftTimes | null, today: ShiftTimes | null): number {
  if (!previous) return 0;
  // Both measured in minutes from today's IST midnight; yesterday's end is
  // negative when it ended before midnight.
  const previousEnd = crossesMidnight(previous) ? previous.endMinute : previous.endMinute - MINUTES_PER_DAY;
  const nextStart = today ? today.startMinute : MINUTES_PER_DAY;
  return nextStart > previousEnd ? (previousEnd + nextStart) / 2 : previousEnd;
}
