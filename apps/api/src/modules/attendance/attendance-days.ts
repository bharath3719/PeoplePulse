import { and, asc, eq, gte, inArray, lte, lt } from 'drizzle-orm';
import {
  leaveRequest, leaveType, punchEvent, regularizationRequest,
  type Employee, type PunchEvent, type RegularizationRequest, type TenantDatabase,
} from '@peoplepulse/db';
import {
  addDays, attendanceDateOf, attendanceDayEnds, deriveDay, istMidnight, leaveOn, weekdayOf,
  type ApprovedLeave, type IstDate,
} from '@peoplepulse/core';
import { holidaysBetween, scheduleFor, shiftOn, shiftResolver, weeklyOffsOn, type Schedule } from './attendance-access';
import { toDayView, type AttendanceDayView } from './attendance.dto';

/**
 * Attendance days as they are read (TR-11, ADR-010): the facts about each day,
 * loaded once for a range, and what each day comes to, derived from them by
 * core `deriveDay` each time. Nothing here is stored: a roster corrected or a
 * leave approved after the day changes the answer the next time it is read,
 * until the month is locked (ATT-09).
 *
 * The punch card, a person's month and the daily dashboard all come through
 * here, so they cannot disagree about a day.
 */

/** Everything about one person needed to derive their days in a range. */
export interface PersonFacts {
  readonly employee: Pick<Employee, 'id' | 'joinDate' | 'exitDate'>;
  readonly schedule: Schedule;
  /** Holiday names by date, at their location and company-wide. */
  readonly holidays: ReadonlyMap<string, string>;
  readonly leave: readonly ApprovedLeave[];
  /** Punches from the range's first midnight to the second midnight after its last day. */
  readonly punches: readonly PunchEvent[];
  /** Corrections waiting for a decision (ATT-05), shown beside their day and counted for nothing. */
  readonly pendingCorrections?: readonly RegularizationRequest[];
}

/** Each day from..to, oldest first, keyed by date. */
export function deriveDays(facts: PersonFacts, from: IstDate, to: IstDate, now: Date): Map<string, AttendanceDayView> {
  const { schedule } = facts;
  const resolve = shiftResolver(schedule);

  const filed = new Map<string, PunchEvent[]>();
  for (const punch of facts.punches) {
    const date = attendanceDateOf(punch.punchedAt, resolve);
    filed.set(date, [...(filed.get(date) ?? []), punch]);
  }

  const days = new Map<string, AttendanceDayView>();
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const rostered = shiftOn(schedule, date);
    const holiday = facts.holidays.get(date) ?? null;
    const weeklyOff = weeklyOffsOn(schedule, date).includes(weekdayOf(date));
    const leave = leaveOn(facts.leave, date);
    const punches = filed.get(date) ?? [];

    const derived = deriveDay({
      date,
      shift: rostered,
      weeklyOff,
      holiday: holiday !== null,
      leave,
      punches: punches.map((p) => p.punchedAt),
      employment: { from: facts.employee.joinDate, to: facts.employee.exitDate },
      endsAt: attendanceDayEnds(date, resolve),
      now,
    });
    const pendingCorrection = facts.pendingCorrections?.find((c) => c.attendanceDate === date) ?? null;
    days.set(date, toDayView({ date, shift: rostered, weeklyOff, holiday, leave, punches, derived, pendingCorrection }));
  }
  return days;
}

/**
 * One person's facts for from..to. The schedule reaches a day past `to`,
 * because tomorrow's shift decides when today stops taking punches.
 */
export async function loadPersonFacts(
  tx: TenantDatabase, tenantId: string, person: Employee, from: IstDate, to: IstDate, known?: Schedule,
): Promise<PersonFacts> {
  // One after another: they share the transaction's single connection.
  const schedule = known ?? await scheduleFor(tx, tenantId, person.id, addDays(to, 1));
  const holidays = await holidaysBetween(tx, person.locationId, from, to);
  const leave = await approvedLeaveBetween(tx, [person.id], from, to);
  const punches = await punchesBetween(tx, [person.id], from, to);
  const pendingCorrections = await tx.select().from(regularizationRequest).where(and(
    eq(regularizationRequest.employeeId, person.id),
    eq(regularizationRequest.status, 'PENDING'),
    gte(regularizationRequest.attendanceDate, from),
    lte(regularizationRequest.attendanceDate, to),
  ));
  return {
    employee: person, schedule, holidays,
    leave: leave.get(person.id) ?? [], punches: punches.get(person.id) ?? [], pendingCorrections,
  };
}

/** Approved leave touching from..to, by employee. Pending requests are not leave yet; cancelled ones are not leave at all. */
export async function approvedLeaveBetween(
  tx: TenantDatabase, employeeIds: readonly string[], from: string, to: string,
): Promise<Map<string, ApprovedLeave[]>> {
  const out = new Map<string, ApprovedLeave[]>();
  if (employeeIds.length === 0) return out;
  const rows = await tx.select({
    employeeId: leaveRequest.employeeId,
    startDate: leaveRequest.startDate,
    startSession: leaveRequest.startSession,
    endDate: leaveRequest.endDate,
    endSession: leaveRequest.endSession,
    code: leaveType.code,
    paid: leaveType.isPaid,
  }).from(leaveRequest)
    .innerJoin(leaveType, eq(leaveType.id, leaveRequest.leaveTypeId))
    .where(and(
      inArray(leaveRequest.employeeId, [...employeeIds]),
      eq(leaveRequest.status, 'APPROVED'),
      lte(leaveRequest.startDate, to),
      gte(leaveRequest.endDate, from),
    ));
  for (const { employeeId, ...leave } of rows) out.set(employeeId, [...(out.get(employeeId) ?? []), leave]);
  return out;
}

/**
 * Punches that can be filed under from..to, by employee. A punch filed under a
 * date happens between that date's midnight and the second midnight after it
 * (the tail of a night shift), so that is the window read.
 */
export async function punchesBetween(
  tx: TenantDatabase, employeeIds: readonly string[], from: IstDate, to: IstDate,
): Promise<Map<string, PunchEvent[]>> {
  const out = new Map<string, PunchEvent[]>();
  if (employeeIds.length === 0) return out;
  const rows = await tx.select().from(punchEvent).where(and(
    inArray(punchEvent.employeeId, [...employeeIds]),
    gte(punchEvent.punchedAt, istMidnight(from)),
    lt(punchEvent.punchedAt, istMidnight(addDays(to, 2))),
  )).orderBy(asc(punchEvent.punchedAt), asc(punchEvent.createdAt));
  for (const row of rows) out.set(row.employeeId, [...(out.get(row.employeeId) ?? []), row]);
  return out;
}
