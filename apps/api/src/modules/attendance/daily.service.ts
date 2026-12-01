import { Injectable, Inject, Optional } from '@nestjs/common';
import { and, asc, eq, gte, isNull, lte, or, type SQL } from 'drizzle-orm';
import { department, designation, employee, withTenant, type Database } from '@peoplepulse/db';
import { addDays, istDate, shiftStartsAt, toIstDate, type Actor, type IstDate } from '@peoplepulse/core';
import { DB } from '../../platform/database/database.module';
import { holidaysOn, schedulesFor, shiftOn, visibleEmployees } from './attendance-access';
import { approvedLeaveBetween, deriveDays, punchesBetween } from './attendance-days';
import { CLOCK, type Clock } from './punch.service';
import type { DailyAttendanceInput, DailyAttendanceView, DailyRowView } from './attendance.dto';

/**
 * The daily attendance dashboard (ATT-08): one date, everyone the caller may
 * see, and what each person's day came to.
 *
 * It answers "who is in?" with the same derivation the punch card and the
 * month use (attendance-days.ts, ADR-010), loaded in bulk: a fixed handful of
 * queries for the whole company, not a handful per person. So HR's board,
 * a manager's, and each person's own calendar cannot disagree about a day.
 *
 * Whose day is shown is the attendance scope, as everywhere: your own, plus
 * your direct reports with `attendance.view.team`, or everyone with
 * `attendance.view.all`. People are listed for the dates they were employed.
 */
@Injectable()
export class DailyService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Optional() @Inject(CLOCK) private readonly clock: Clock = () => new Date(),
  ) {}

  async board(actor: Actor, input: DailyAttendanceInput): Promise<DailyAttendanceView> {
    const now = this.clock();
    const date = istDate(input.date ?? toIstDate(now));

    return withTenant(this.db, actor.tenantId, async (tx) => {
      const conditions: SQL[] = [
        isNull(employee.deletedAt),
        lte(employee.joinDate, date),
        or(isNull(employee.exitDate), gte(employee.exitDate, date))!,
      ];
      const scoped = visibleEmployees(actor);
      if (scoped) conditions.push(scoped);

      const people = await tx.select({ employee, department: department.name, designation: designation.name })
        .from(employee)
        .leftJoin(department, eq(department.id, employee.departmentId))
        .leftJoin(designation, eq(designation.id, employee.designationId))
        .where(and(...conditions))
        .orderBy(asc(employee.firstName), asc(employee.lastName), asc(employee.empCode));

      const ids = people.map((p) => p.employee.id);
      // Tomorrow's shift decides when today stops taking punches.
      const schedules = await schedulesFor(tx, actor.tenantId, ids, addDays(date, 1));
      const holidays = await holidaysOn(tx, date);
      const leave = await approvedLeaveBetween(tx, ids, date, date);
      const punches = await punchesBetween(tx, ids, date, date);

      const rows: DailyRowView[] = people.map((p) => {
        const person = p.employee;
        const schedule = schedules.get(person.id)!;
        // A location's own holiday, else a company-wide one.
        const holiday = holidays.find((h) => h.locationId !== null && h.locationId === person.locationId)
          ?? holidays.find((h) => h.locationId === null);
        const day = deriveDays({
          employee: person,
          schedule,
          holidays: new Map(holiday ? [[date, holiday.name]] : []),
          leave: leave.get(person.id) ?? [],
          punches: punches.get(person.id) ?? [],
        }, date, date, now).get(date)!;

        return {
          employee: {
            id: person.id,
            empCode: person.empCode,
            name: [person.firstName, person.lastName].filter(Boolean).join(' '),
            department: p.department,
            designation: p.designation,
          },
          day,
          notInYet: day.status === 'OPEN' && day.punches.length === 0 && day.leave[0] === null
            && overdue(date, shiftOn(schedule, date), now),
        };
      });

      return { date, asOf: now.toISOString(), people: rows };
    });
  }
}

/** Past the shift's start and its grace: someone due in who hasn't punched is now late. */
function overdue(date: IstDate, shift: { startMinute: number; endMinute: number; graceMinutes: number } | null, now: Date): boolean {
  if (!shift) return false;
  return now.getTime() > shiftStartsAt(date, shift).getTime() + shift.graceMinutes * 60_000;
}
