import type { IstDate } from '../date/india';
import { HALF_DAY, dayHundredths, type DayHundredths } from '../leave/units';
import type { Session } from '../leave/span';
import { DEFAULT_SHIFT } from './defaults';
import { istMidnight, shiftLengthMinutes, type DayThresholds, type ShiftTimes } from './shift';

/**
 * Day derivation (TR-11): what one attendance day comes to, from the facts
 * about it: the shift it was rostered on, whether it was a weekly off or a
 * holiday, approved leave on each half, and the punches filed under it.
 *
 * It is a pure function of those facts and is worked out each time a day is
 * read, never stored while its month is open (ADR-010). Any input can change
 * after the day: a corrected roster, leave approved late, a holiday declared.
 * A stored answer would have to be found and recomputed after each of them,
 * and the one that was missed would be a wrong LOP. The month lock (ATT-09)
 * stores the answer once, for payroll.
 *
 * A DAY IS TWO HALVES, the same FIRST and SECOND sessions leave is taken in.
 * Each half comes to one outcome, and the day's pay follows from the halves:
 *
 *   WORKED        payable
 *   PAID_LEAVE    payable
 *   OFF           payable: a weekly off or a holiday
 *   UNPAID_LEAVE  loss of pay
 *   ABSENT        loss of pay
 *
 * so a morning's casual leave and an afternoon at work make a full payable
 * day, and the status shown is read from the halves, never the other way round.
 */

/** A shift as derivation needs it: its hours, its grace, and what counts as a full or half day. */
export interface DayShift extends ShiftTimes, DayThresholds {
  readonly graceMinutes: number;
}

/** Approved leave on one half of a day: which type, and whether it is paid. */
export interface LeaveOnHalf {
  readonly code: string;
  readonly paid: boolean;
}

/** [FIRST, SECOND]: the morning and the afternoon, as leave names them. */
export type Halves<T> = readonly [T, T];

export interface DayFacts {
  readonly date: IstDate;
  /** Null where nobody is rostered and the company has no default shift. */
  readonly shift: DayShift | null;
  readonly weeklyOff: boolean;
  readonly holiday: boolean;
  /** Approved leave on each half. Pending requests are not leave yet. */
  readonly leave: Halves<LeaveOnHalf | null>;
  /** The punches filed under this day (core attendanceDateOf), in any order. */
  readonly punches: readonly Date[];
  /** Join date and last working day, inclusive. Days outside are nobody's to judge. */
  readonly employment: { readonly from: string; readonly to: string | null };
  /** When the day stops taking punches (core attendanceDayEnds). Until then it is OPEN. */
  readonly endsAt: Date;
  readonly now: Date;
}

export const DAY_STATUSES = [
  'PRESENT', 'HALF_DAY', 'ABSENT', 'MISSED_PUNCH', 'ON_LEAVE', 'HOLIDAY', 'WEEKLY_OFF', 'OPEN', 'NOT_EMPLOYED',
] as const;

/**
 *   PRESENT       every half due at work was worked
 *   HALF_DAY      one half worked, the other absent
 *   ABSENT        a half due at work, and nothing worked
 *   MISSED_PUNCH  one punch only, so the hours cannot be known. Counted absent
 *                 until a regularization (ATT-05) supplies the other punch
 *   ON_LEAVE      approved leave on both halves, paid or not
 *   HOLIDAY       a holiday at their location
 *   WEEKLY_OFF    their roster's weekly off, or the company's
 *   OPEN          still taking punches, or still to come: not judged yet
 *   NOT_EMPLOYED  before they joined, or after their last working day
 */
export type DayStatus = (typeof DAY_STATUSES)[number];

export const HALF_OUTCOMES = ['WORKED', 'PAID_LEAVE', 'UNPAID_LEAVE', 'ABSENT', 'OFF'] as const;
export type HalfOutcome = (typeof HALF_OUTCOMES)[number];

export interface DerivedDay {
  readonly status: DayStatus;
  /** What each half came to. Null while the day is OPEN, and outside employment. */
  readonly halves: Halves<HalfOutcome> | null;
  /** The earliest punch, by time. Direction is not trusted: some devices guess it. */
  readonly firstIn: Date | null;
  /** The latest punch, where there is more than one. */
  readonly lastOut: Date | null;
  /**
   * First in to last out, in whole minutes. Breaks punched in between are not
   * taken off: the full-day threshold already allows for a meal break.
   */
  readonly workMinutes: number;
  /** Minutes after the shift's start, where that is beyond its grace. Zero otherwise. */
  readonly lateMinutes: number;
  /** Minutes before the shift's end, where that is beyond its grace. Zero otherwise. */
  readonly earlyMinutes: number;
  /** Hundredths of a day: 100, 50 or 0. Zero while OPEN. */
  readonly payable: DayHundredths;
  /** Hundredths of a day of loss of pay. Zero while OPEN. */
  readonly lop: DayHundredths;
}

/** For a day with no shift at all (a company that has not set one up): the standard day's thresholds. */
const FALLBACK_THRESHOLDS: DayThresholds = {
  fullDayMinutes: DEFAULT_SHIFT.fullDayMinutes,
  halfDayMinutes: DEFAULT_SHIFT.halfDayMinutes,
};

const MINUTE = 60_000;

export function deriveDay(facts: DayFacts): DerivedDay {
  const punches = [...facts.punches].sort((a, b) => a.getTime() - b.getTime());
  const firstIn = punches[0] ?? null;
  const lastOut = punches.length > 1 ? punches[punches.length - 1]! : null;
  const workMinutes = firstIn && lastOut ? Math.floor((lastOut.getTime() - firstIn.getTime()) / MINUTE) : 0;
  const observed = { firstIn, lastOut, workMinutes };

  const { from, to } = facts.employment;
  if (facts.date < from || (to !== null && facts.date > to)) {
    return { ...observed, status: 'NOT_EMPLOYED', halves: null, lateMinutes: 0, earlyMinutes: 0, ...pay(null) };
  }

  // Known in advance, so they hold for future days too. A holiday comes first,
  // as it does when leave is counted. Work done on one is recorded in the
  // minutes, and is comp-off's (LVE-06) or overtime's (ATT-07) to reward.
  if (facts.holiday) return settled('HOLIDAY', ['OFF', 'OFF']);
  if (facts.weeklyOff) return settled('WEEKLY_OFF', ['OFF', 'OFF']);

  const leave = facts.leave.map((l) => (l ? (l.paid ? 'PAID_LEAVE' : 'UNPAID_LEAVE') : null)) as unknown as
    Halves<HalfOutcome | null>;
  if (leave[0] && leave[1]) return settled('ON_LEAVE', [leave[0], leave[1]]);

  // Lateness is measured only against a half the person was due at work for:
  // someone on leave for the morning is not late at 14:00.
  const lateMinutes = facts.shift && firstIn && !leave[0] ? late(facts.date, facts.shift, firstIn) : 0;
  const earlyMinutes = facts.shift && lastOut && !leave[1] ? early(facts.date, facts.shift, lastOut) : 0;

  // An arrival is late the moment it happens. A departure is not early until
  // the day is over: the last punch so far may be a lunch break.
  if (facts.now < facts.endsAt) return { ...observed, lateMinutes, earlyMinutes: 0, status: 'OPEN', halves: null, ...pay(null) };

  const due = leave.filter((h) => h === null).length;
  const thresholds = facts.shift ?? FALLBACK_THRESHOLDS;
  // One punch has no hours to measure: counted absent, and named for what it is.
  const covered = punches.length < 2 ? 0
    : workMinutes >= thresholds.fullDayMinutes ? 2
      : workMinutes >= thresholds.halfDayMinutes ? 1
        : 0;
  const worked = Math.min(covered, due);

  // Which half a half-day's work covers: the morning if they came before the
  // middle of the shift, else the afternoon. It changes nothing about pay, only
  // which half the calendar shows.
  const order: Session[] = worked === 1 && due === 2 && facts.shift && firstIn
    && firstIn.getTime() >= shiftMiddle(facts.date, facts.shift) ? ['SECOND', 'FIRST'] : ['FIRST', 'SECOND'];
  const halves: [HalfOutcome, HalfOutcome] = [leave[0] ?? 'ABSENT', leave[1] ?? 'ABSENT'];
  let toCredit = worked;
  for (const session of order) {
    const i = session === 'FIRST' ? 0 : 1;
    if (leave[i] === null && toCredit > 0) {
      halves[i] = 'WORKED';
      toCredit -= 1;
    }
  }

  const status: DayStatus = punches.length === 1 ? 'MISSED_PUNCH'
    : worked === due ? 'PRESENT'
      : worked > 0 ? 'HALF_DAY'
        : 'ABSENT';
  // Late and early belong to a half that was worked. A half that was not is
  // already loss of pay, and leaving at two on a half day is not also "early
  // by four and a half hours", or ATT-06's penalties would charge it twice.
  return {
    ...observed,
    status,
    halves,
    lateMinutes: halves[0] === 'WORKED' ? lateMinutes : 0,
    earlyMinutes: halves[1] === 'WORKED' ? earlyMinutes : 0,
    ...pay(halves),
  };

  function settled(status: DayStatus, halves: Halves<HalfOutcome>): DerivedDay {
    return { ...observed, status, halves, lateMinutes: 0, earlyMinutes: 0, ...pay(halves) };
  }
}

function pay(halves: Halves<HalfOutcome> | null): { payable: DayHundredths; lop: DayHundredths } {
  let payable = 0;
  let lop = 0;
  for (const half of halves ?? []) {
    if (half === 'ABSENT' || half === 'UNPAID_LEAVE') lop += HALF_DAY;
    else payable += HALF_DAY;
  }
  return { payable: dayHundredths(payable), lop: dayHundredths(lop) };
}

function shiftStart(date: IstDate, shift: ShiftTimes): number {
  return istMidnight(date).getTime() + shift.startMinute * MINUTE;
}

function shiftMiddle(date: IstDate, shift: ShiftTimes): number {
  return shiftStart(date, shift) + (shiftLengthMinutes(shift) * MINUTE) / 2;
}

/**
 * Whole minutes after the start, if more than the grace. At minute resolution:
 * with 15 minutes' grace on 09:30, 09:45:59 is on time and 09:46:00 is late by 16.
 */
function late(date: IstDate, shift: DayShift, firstIn: Date): number {
  const minutes = Math.floor((firstIn.getTime() - shiftStart(date, shift)) / MINUTE);
  return minutes > shift.graceMinutes ? minutes : 0;
}

/** Whole minutes before the end, if more than the grace. A night shift ends the next morning. */
function early(date: IstDate, shift: DayShift, lastOut: Date): number {
  const end = shiftStart(date, shift) + shiftLengthMinutes(shift) * MINUTE;
  const minutes = Math.floor((end - lastOut.getTime()) / MINUTE);
  return minutes > shift.graceMinutes ? minutes : 0;
}

/** An approved leave request, as derivation reads it. */
export interface ApprovedLeave {
  readonly startDate: string;
  readonly startSession: Session;
  readonly endDate: string;
  readonly endSession: Session;
  readonly code: string;
  readonly paid: boolean;
}

/**
 * The approved leave on each half of a date. A request covers both halves of
 * every date in it except where it starts in the afternoon or ends in the
 * morning (core leave/span.ts).
 */
export function leaveOn(requests: readonly ApprovedLeave[], date: string): Halves<LeaveOnHalf | null> {
  let first: LeaveOnHalf | null = null;
  let second: LeaveOnHalf | null = null;
  for (const r of requests) {
    if (date < r.startDate || date > r.endDate) continue;
    const taken = { code: r.code, paid: r.paid };
    if (!(date === r.startDate && r.startSession === 'SECOND')) first ??= taken;
    if (!(date === r.endDate && r.endSession === 'FIRST')) second ??= taken;
  }
  return [first, second];
}

/** A run of days added up: what a month's header shows now, and what the lock (ATT-09) will store. */
export interface DayTally {
  readonly byStatus: Readonly<Record<DayStatus, number>>;
  /** Days with a late arrival. ATT-06's penalties ("3 lates = half a day") will count these. */
  readonly late: number;
  readonly early: number;
  readonly payable: DayHundredths;
  readonly lop: DayHundredths;
}

/** What a tally reads of a day: a DerivedDay, or the same day as the API sends it. */
export type TalliedDay = Pick<DerivedDay, 'status' | 'lateMinutes' | 'earlyMinutes'> & {
  readonly payable: number;
  readonly lop: number;
};

export function tallyDays(days: readonly TalliedDay[]): DayTally {
  const byStatus = Object.fromEntries(DAY_STATUSES.map((s) => [s, 0])) as Record<DayStatus, number>;
  let late = 0;
  let early = 0;
  let payable = 0;
  let lop = 0;
  for (const day of days) {
    byStatus[day.status] += 1;
    if (day.lateMinutes > 0) late += 1;
    if (day.earlyMinutes > 0) early += 1;
    payable += day.payable;
    lop += day.lop;
  }
  return { byStatus, late, early, payable: dayHundredths(payable), lop: dayHundredths(lop) };
}
