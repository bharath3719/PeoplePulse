import {
  crossesMidnight, formatClock, shiftLengthMinutes,
  type DayStatus, type DerivedDay, type HalfOutcome, type Halves, type LeaveOnHalf, type PunchDirection,
} from '@peoplepulse/core';
import type { PunchEvent, Shift } from '@peoplepulse/db';
import type { RosterRow } from './attendance-access';

/**
 * The request schemas live in @peoplepulse/core (validation/attendance.ts),
 * shared with the web forms; re-exported here because a DTO is where a reader
 * looks for them. What stays here is the response shape.
 *
 * Times of day leave as "HH:MM" in IST — `formatClock` at this boundary and
 * nowhere before it. Punches leave as ISO instants; the browser shows them in IST.
 */
export {
  createShiftSchema, updateShiftSchema, assignRosterSchema, punchSchema, punchRangeSchema, dailyAttendanceSchema,
  type CreateShiftInput, type UpdateShiftInput, type AssignRosterInput, type PunchInput, type PunchRangeInput,
  type DailyAttendanceInput,
} from '@peoplepulse/core';

/** A shift's hours and the rules a day on it is judged by, so a day can say why it came out as it did. */
export interface ShiftRef {
  id: string;
  code: string;
  name: string;
  startTime: string;
  endTime: string;
  graceMinutes: number;
  /** Worked minutes, first punch to last, that make a full day; and a half (TR-11). */
  fullDayMinutes: number;
  halfDayMinutes: number;
}

export interface ShiftView extends ShiftRef {
  /** Ends the morning after it starts. Derived from the times; never stored. */
  crossesMidnight: boolean;
  lengthMinutes: number;
  isDefault: boolean;
  isActive: boolean;
}

export function toShiftRef(row: Shift): ShiftRef {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    startTime: formatClock(row.startMinute),
    endTime: formatClock(row.endMinute),
    graceMinutes: row.graceMinutes,
    fullDayMinutes: row.fullDayMinutes,
    halfDayMinutes: row.halfDayMinutes,
  };
}

export function toShiftView(row: Shift): ShiftView {
  return {
    ...toShiftRef(row),
    crossesMidnight: crossesMidnight(row),
    lengthMinutes: shiftLengthMinutes(row),
    isDefault: row.isDefault,
    isActive: row.isActive,
  };
}

export interface RosterEntryView {
  id: string;
  effectiveFrom: string;
  shift: ShiftRef;
  weeklyOffDays: number[];
}

export function toRosterEntryView(row: RosterRow): RosterEntryView {
  return { id: row.id, effectiveFrom: row.effectiveFrom, shift: toShiftRef(row.shift), weeklyOffDays: row.weeklyOffDays };
}

/** One person's roster: what applies today, and every entry, newest first. */
export interface RosterView {
  employeeId: string;
  today: string;
  current: {
    shift: ShiftRef | null;
    weeklyOffDays: number[];
    /** ROSTER: an entry covers today. COMPANY: nothing does, so the company's default shift and weekly offs apply. */
    from: 'ROSTER' | 'COMPANY';
  };
  entries: RosterEntryView[];
  /** The server's answer to "may I change this roster?" — re-checked on the change itself. */
  canManage: boolean;
}

export interface PunchView {
  id: string;
  at: string;
  direction: PunchDirection | null;
  source: PunchEvent['source'];
}

export function toPunchView(row: PunchEvent): PunchView {
  return { id: row.id, at: row.punchedAt.toISOString(), direction: row.direction, source: row.source };
}

/**
 * One attendance day: the facts about it, and what it came to (TR-11, core
 * attendance/day.ts). Derived each time it is read, never stored while its
 * month is open (ADR-010).
 */
export interface AttendanceDayView {
  date: string;
  shift: ShiftRef | null;
  weeklyOff: boolean;
  /** The holiday's name, where one falls on this day at the person's location. */
  holiday: string | null;
  /** Approved leave on each half, [FIRST, SECOND]: the type's code, and whether it is paid. */
  leave: Halves<LeaveOnHalf | null>;
  punches: PunchView[];

  status: DayStatus;
  /** What each half came to; null while the day is OPEN or outside employment. */
  halves: Halves<HalfOutcome> | null;
  /** The earliest punch and, where there is more than one, the latest. By time, not direction. */
  firstIn: string | null;
  lastOut: string | null;
  workMinutes: number;
  lateMinutes: number;
  earlyMinutes: number;
  /** Hundredths of a day, as leave counts: 100, 50 or 0. */
  payable: number;
  lop: number;
}

export function toDayView(day: {
  date: string;
  shift: Shift | null;
  weeklyOff: boolean;
  holiday: string | null;
  leave: Halves<LeaveOnHalf | null>;
  punches: readonly PunchEvent[];
  derived: DerivedDay;
}): AttendanceDayView {
  const { derived } = day;
  return {
    date: day.date,
    shift: day.shift ? toShiftRef(day.shift) : null,
    weeklyOff: day.weeklyOff,
    holiday: day.holiday,
    leave: day.leave,
    punches: day.punches.map(toPunchView),
    status: derived.status,
    halves: derived.halves,
    firstIn: derived.firstIn?.toISOString() ?? null,
    lastOut: derived.lastOut?.toISOString() ?? null,
    workMinutes: derived.workMinutes,
    lateMinutes: derived.lateMinutes,
    earlyMinutes: derived.earlyMinutes,
    payable: derived.payable,
    lop: derived.lop,
  };
}

/** One person's row on the daily dashboard (ATT-08). */
export interface DailyRowView {
  employee: { id: string; empCode: string; name: string; department: string | null; designation: string | null };
  day: AttendanceDayView;
  /**
   * Due at work, past the shift's start and its grace, with no punch yet. Only
   * an OPEN day can be this: once the day is over, it is ABSENT instead.
   */
  notInYet: boolean;
}

export interface DailyAttendanceView {
  date: string;
  /** The server's clock when this was read, so the page can say "as of 10:05". */
  asOf: string;
  people: DailyRowView[];
}

/** The punch card: today's attendance day, and which button comes next. */
export interface PunchStatusView {
  today: AttendanceDayView;
  /** What the next punch would be: OUT after an IN, IN otherwise. */
  next: PunchDirection;
}
