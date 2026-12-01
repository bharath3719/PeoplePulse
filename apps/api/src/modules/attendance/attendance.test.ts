import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { eq, sql } from 'drizzle-orm';
import {
  getDb, closeDb, withTenant, withPurgeMode, assertRlsEnforced,
  tenant, user, location, punchEvent, regularizationRequest, rosterAssignment, shift,
  type Database, type Employee,
} from '@peoplepulse/db';
import {
  type Actor, type CreateEmployeeInput, type Permission,
} from '@peoplepulse/core';
import { AuditService } from '../../platform/audit/audit.service';
import { PiiService } from '../../platform/crypto/pii.service';
import { EmployeeService } from '../employee/employee.service';
import { TenantService } from '../tenant/tenant.service';
import { LeaveService } from '../leave/leave.service';
import { LeaveLedgerService } from '../leave/leave-ledger.service';
import { LeavePolicyService } from '../leave/leave-policy.service';
import { ShiftService } from './shift.service';
import { RosterService } from './roster.service';
import { PunchService } from './punch.service';
import { DailyService } from './daily.service';
import { RegularizationService } from './regularization.service';

/**
 * Attendance — shifts, rosters, punches — against a real database.
 *
 * Real, because what goes wrong here goes wrong between transactions or across
 * midnight: two clicks that each see "not punched in", a night shift's
 * punch-out filed under the wrong day, a punch someone tries to rewrite, a
 * roster that makes leave and attendance disagree about a day off. Each test
 * tries to get one of those through.
 *
 * Like every DB-backed suite here, this FAILS without a database rather than
 * skipping. SKIP_DB_TESTS=1 opts out, out loud.
 */
const TEST_DB_URL = process.env['TEST_DATABASE_URL'];
const OPTED_OUT = process.env['SKIP_DB_TESTS'] === '1';

if (!OPTED_OUT && !TEST_DB_URL) {
  throw new Error(
    'The attendance suite cannot reach a database. Set TEST_DATABASE_URL (see .env.example), '
      + 'or SKIP_DB_TESTS=1 if you mean to run without one.',
  );
}

const describeIfDb = OPTED_OUT ? describe.skip : describe;

const EMPLOYEE: Permission[] = [
  'attendance.punch', 'attendance.view.own', 'leave.apply', 'leave.view.own', 'employee.view',
];
const MANAGER: Permission[] = [...EMPLOYEE, 'attendance.view.team', 'attendance.approve'];
const HR: Permission[] = [
  ...MANAGER, 'attendance.view.all', 'attendance.manage', 'leave.view.all', 'leave.manage',
  'employee.view.all', 'employee.create', 'employee.edit', 'employee.delete',
];

const pii = new PiiService({ getOrThrow: () => 'test-only-pii-key' } as unknown as ConfigService);

let db: Database;
let shifts: ShiftService;
let rosters: RosterService;
let punches: PunchService;
let daily: DailyService;
let corrections: RegularizationService;
let employees: EmployeeService;
let leave: LeaveService;
let ledger: LeaveLedgerService;
let policy: LeavePolicyService;

/** What time the punch service thinks it is. Real time unless a test moves it. */
let now: Date | null = null;

let acme: string;
let globex: string;
let bengaluru: string;
let hrPerson: Employee;
let generalShift: string; // Acme's default
let nightShift: string;
let globexShift: string;

function actorIn(tenantId: string, permissions: Permission[], employeeId: string | null): Actor {
  return { userId: randomUUID(), tenantId, employeeId, permissions: new Set(permissions), mfaVerified: true };
}

const hr = () => actorIn(acme, HR, hrPerson.id);
const as = (person: Employee, permissions: Permission[] = EMPLOYEE) => actorIn(person.tenantId, permissions, person.id);

/** An instant, written as IST wall-clock time: '2026-07-13 22:00'. */
function ist(wallClock: string): Date {
  return new Date(`${wallClock.replace(' ', 'T')}:00+05:30`);
}

function hire(tenantId: string, input: Partial<CreateEmployeeInput> = {}): Promise<Employee> {
  return employees.create(actorIn(tenantId, HR, null), {
    empCode: `E-${randomUUID().slice(0, 8)}`,
    firstName: 'Ravi',
    joinDate: '2026-01-01',
    employmentType: 'FULL_TIME',
    hasPriorPfMembership: false,
    locationId: tenantId === acme ? bengaluru : undefined,
    ...input,
  });
}

/** The machine-readable code a 403/409 carried — what the UI keys its message on. */
async function refusal(attempt: Promise<unknown>): Promise<{ status: number; code?: string; fields?: string[] }> {
  const error = await attempt.then(() => null, (e: unknown) => e);
  if (!(error instanceof HttpException)) throw new Error(`expected a refusal, got ${String(error)}`);
  const body = error.getResponse() as { code?: string; errors?: { field: string }[] };
  return {
    status: error.getStatus(),
    ...(body.code && { code: body.code }),
    ...(body.errors && { fields: body.errors.map((e) => e.field) }),
  };
}

/** See leave.service.test.ts: without warm connections, a "race" runs one at a time and proves nothing. */
async function warmPool(connections: number) {
  await Promise.all(Array.from({ length: connections }, () => db.execute(sql`select pg_sleep(0.05)`)));
}

function punchRows(person: Employee) {
  return withTenant(db, person.tenantId, (tx) => tx.select().from(punchEvent).where(eq(punchEvent.employeeId, person.id)));
}

beforeAll(async () => {
  if (!TEST_DB_URL) return;

  db = getDb(TEST_DB_URL);
  await assertRlsEnforced(db);

  const audit = new AuditService(db);
  shifts = new ShiftService(db, audit);
  rosters = new RosterService(db, audit);
  punches = new PunchService(db, () => now ?? new Date());
  daily = new DailyService(db, () => now ?? new Date());
  corrections = new RegularizationService(db, audit, () => now ?? new Date());
  employees = new EmployeeService(db, audit, pii);
  leave = new LeaveService(db, audit);
  ledger = new LeaveLedgerService(db, audit);
  policy = new LeavePolicyService(db, audit);

  const suffix = randomUUID().slice(0, 8);
  const [a] = await db.insert(tenant).values({ name: 'Acme Textiles', slug: `acme-att-${suffix}` }).returning();
  const [g] = await db.insert(tenant).values({ name: 'Globex Motors', slug: `globex-att-${suffix}` }).returning();
  acme = a!.id;
  globex = g!.id;

  await withTenant(db, acme, async (tx) => {
    const [b] = await tx.insert(location).values({ tenantId: acme, name: 'Bengaluru', state: 'KARNATAKA' }).returning();
    bengaluru = b!.id;
  });

  hrPerson = await hire(acme, { firstName: 'Meena' });
  generalShift = (await shifts.create(hr(), { code: 'GEN', name: 'General', startTime: '09:30', endTime: '18:30', graceMinutes: 15 })).id;
  nightShift = (await shifts.create(hr(), { code: 'NIGHT', name: 'Night', startTime: '22:00', endTime: '06:00', graceMinutes: 15 })).id;
  globexShift = (await shifts.create(actorIn(globex, HR, null), {
    code: 'GEN', name: 'General', startTime: '09:00', endTime: '18:00', graceMinutes: 10,
  })).id;
});

afterAll(async () => {
  for (const id of [acme, globex]) {
    if (id) {
      await withPurgeMode(db, id, 'attendance test teardown', (tx) => tx.delete(tenant).where(eq(tenant.id, id)));
    }
  }
  await closeDb();
});

describeIfDb('shifts', () => {
  it('makes a company\'s first shift its default, and keeps to one default', async () => {
    const list = await shifts.list(hr());
    expect(list.filter((s) => s.isDefault).map((s) => s.code)).toEqual(['GEN']);
    expect(list.find((s) => s.code === 'NIGHT')).toMatchObject({ crossesMidnight: true, lengthMinutes: 480, isDefault: false });

    await shifts.makeDefault(hr(), nightShift);
    expect((await shifts.list(hr())).filter((s) => s.isDefault).map((s) => s.code)).toEqual(['NIGHT']);
    await shifts.makeDefault(hr(), generalShift);
    expect((await shifts.list(hr())).filter((s) => s.isDefault).map((s) => s.code)).toEqual(['GEN']);
  });

  it('will not switch off the default shift, or make a switched-off one the default', async () => {
    expect(await refusal(shifts.update(hr(), generalShift, { isActive: false })))
      .toMatchObject({ status: 409, code: 'DEFAULT_SHIFT' });

    const spare = await shifts.create(hr(), { code: `S${randomUUID().slice(0, 4).toUpperCase()}`, name: 'Spare', startTime: '07:00', endTime: '15:00', graceMinutes: 0 });
    await shifts.update(hr(), spare.id, { isActive: false });
    expect(await refusal(shifts.makeDefault(hr(), spare.id))).toMatchObject({ status: 409, code: 'SHIFT_INACTIVE' });
  });

  it('refuses a duplicate code, and a change that would end a shift when it starts', async () => {
    expect(await refusal(shifts.create(hr(), { code: 'GEN', name: 'Again', startTime: '08:00', endTime: '17:00', graceMinutes: 15 })))
      .toMatchObject({ status: 400, fields: ['code'] });
    // Only one time sent: the check has to be against the shift as it will be.
    expect(await refusal(shifts.update(hr(), nightShift, { startTime: '06:00' })))
      .toMatchObject({ status: 400, fields: ['endTime'] });
  });

  it('keeps each company\'s shifts to itself', async () => {
    const globexCodes = (await shifts.list(actorIn(globex, HR, null))).map((s) => s.id);
    expect(globexCodes).toEqual([globexShift]);
    expect(await refusal(shifts.update(actorIn(globex, HR, null), generalShift, { name: 'Mine now' })))
      .toMatchObject({ status: 404 });
  });
});

describeIfDb('rosters', () => {
  it('applies the latest entry on or before a date, and the company default before the first', async () => {
    const ravi = await hire(acme);
    const fresh = await rosters.forEmployee(hr(), ravi.id);
    expect(fresh.current).toMatchObject({ from: 'COMPANY', shift: { code: 'GEN' } });
    expect(fresh.canManage).toBe(true);

    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: nightShift, effectiveFrom: '2026-02-02', weeklyOffDays: [0] });
    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: generalShift, effectiveFrom: '2099-01-05', weeklyOffDays: [0, 6] });

    const view = await rosters.forEmployee(hr(), ravi.id);
    expect(view.current).toMatchObject({ from: 'ROSTER', shift: { code: 'NIGHT' }, weeklyOffDays: [0] });
    expect(view.entries.map((e) => e.effectiveFrom)).toEqual(['2099-01-05', '2026-02-02']);
  });

  it('replaces an entry on the same date rather than stacking a second', async () => {
    const ravi = await hire(acme);
    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: nightShift, effectiveFrom: '2026-03-02', weeklyOffDays: [0] });
    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: generalShift, effectiveFrom: '2026-03-02', weeklyOffDays: [2, 3] });

    const { entries } = await rosters.forEmployee(hr(), ravi.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ shift: { code: 'GEN' }, weeklyOffDays: [2, 3] });

    await rosters.remove(hr(), entries[0]!.id);
    expect((await rosters.forEmployee(hr(), ravi.id)).entries).toHaveLength(0);
  });

  it('will not let anyone change their own roster — a weekly off moved onto a missed day is pay', async () => {
    expect(await refusal(rosters.assign(hr(), {
      employeeId: hrPerson.id, shiftId: generalShift, effectiveFrom: '2026-04-01', weeklyOffDays: [0, 1],
    }))).toMatchObject({ status: 403, code: 'OWN_ROSTER' });
    expect((await rosters.forEmployee(hr(), hrPerson.id)).canManage).toBe(false);
  });

  it('will not roster anyone onto another company\'s shift — the foreign key would let it', async () => {
    const ravi = await hire(acme);
    expect(await refusal(rosters.assign(hr(), {
      employeeId: ravi.id, shiftId: globexShift, effectiveFrom: '2026-04-01', weeklyOffDays: [0],
    }))).toMatchObject({ status: 400, fields: ['shiftId'] });
  });

  it('refuses a switched-off shift, and a start before they joined', async () => {
    const ravi = await hire(acme, { joinDate: '2026-05-01' });
    const old = await shifts.create(hr(), { code: `O${randomUUID().slice(0, 4).toUpperCase()}`, name: 'Old', startTime: '06:00', endTime: '14:00', graceMinutes: 0 });
    await shifts.update(hr(), old.id, { isActive: false });

    expect(await refusal(rosters.assign(hr(), { employeeId: ravi.id, shiftId: old.id, effectiveFrom: '2026-05-04', weeklyOffDays: [0] })))
      .toMatchObject({ status: 400, fields: ['shiftId'] });
    expect(await refusal(rosters.assign(hr(), { employeeId: ravi.id, shiftId: generalShift, effectiveFrom: '2026-04-27', weeklyOffDays: [0] })))
      .toMatchObject({ status: 400, fields: ['effectiveFrom'] });
  });

  it('is a 404 to another company, and to a colleague who is not your report', async () => {
    const ravi = await hire(acme);
    const colleague = await hire(acme);
    expect(await refusal(rosters.forEmployee(actorIn(globex, HR, null), ravi.id))).toMatchObject({ status: 404 });
    expect(await refusal(rosters.assign(actorIn(globex, HR, null), {
      employeeId: ravi.id, shiftId: globexShift, effectiveFrom: '2026-04-01', weeklyOffDays: [0],
    }))).toMatchObject({ status: 404 });
    expect(await refusal(rosters.forEmployee(as(colleague), ravi.id))).toMatchObject({ status: 404 });
    expect((await rosters.forEmployee(as(ravi), ravi.id)).canManage).toBe(false);
  });

  it('moves leave\'s weekly offs with it, so leave and attendance agree on a day off', async () => {
    const ravi = await hire(acme);
    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: generalShift, effectiveFrom: '2026-01-01', weeklyOffDays: [2, 3] });
    const [cl] = (await policy.addDefaultTypes(hr())).filter((t) => t.code === 'CL');
    const clId = cl?.id ?? (await policy.listTypes(hr())).find((t) => t.code === 'CL')!.id;
    await ledger.adjust(actorIn(acme, HR, null), {
      employeeId: ravi.id, leaveTypeId: clId, calendarYear: 2026, kind: 'OPENING', days: 10, reason: 'test balance',
    });

    // Mon 7 Dec to Sun 13 Dec 2026. The company is off on Sundays; Ravi is off
    // Tuesday and Wednesday instead, and works the Sunday.
    const preview = await leave.preview(as(ravi), {
      leaveTypeId: clId, startDate: '2026-12-07', startSession: 'FIRST', endDate: '2026-12-13', endSession: 'SECOND',
    });
    expect(preview.days).toBe(5);

    const days = await punches.days(as(ravi), ravi.id, { from: '2026-12-07', to: '2026-12-13' });
    expect(days.filter((d) => d.weeklyOff).map((d) => d.date).sort()).toEqual(['2026-12-08', '2026-12-09']);
  });
});

describeIfDb('punching in and out', () => {
  it('goes in, then out, and refuses either twice in a row', async () => {
    const ravi = await hire(acme);
    expect((await punches.status(as(ravi))).next).toBe('IN');
    expect(await refusal(punches.punch(as(ravi), { direction: 'OUT' }))).toMatchObject({ status: 409, code: 'NOT_PUNCHED_IN' });

    const afterIn = await punches.punch(as(ravi), { direction: 'IN' });
    expect(afterIn.next).toBe('OUT');
    expect(afterIn.today.punches.map((p) => p.direction)).toEqual(['IN']);
    expect(await refusal(punches.punch(as(ravi), { direction: 'IN' }))).toMatchObject({ status: 409, code: 'ALREADY_PUNCHED_IN' });

    const afterOut = await punches.punch(as(ravi), { direction: 'OUT' });
    expect(afterOut.next).toBe('IN');
    expect((await punchRows(ravi)).map((p) => [p.direction, p.source])).toEqual([['IN', 'WEB'], ['OUT', 'WEB']]);
  });

  it('takes one punch from two clicks sent together', async () => {
    const ravi = await hire(acme);
    await warmPool(4);

    const results = await Promise.allSettled([
      punches.punch(as(ravi), { direction: 'IN' }),
      punches.punch(as(ravi), { direction: 'IN' }),
      punches.punch(as(ravi), { direction: 'IN' }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await punchRows(ravi)).toHaveLength(1);
  });

  it('files both ends of a night shift under the day it started, and knows to punch out after midnight', async () => {
    const ravi = await hire(acme);
    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: nightShift, effectiveFrom: '2026-07-01', weeklyOffDays: [0] });

    try {
      now = ist('2026-07-13 21:55');
      await punches.punch(as(ravi), { direction: 'IN' });

      // The next morning: a new calendar date, the same attendance day.
      now = ist('2026-07-14 06:10');
      const status = await punches.status(as(ravi));
      expect(status.today.date).toBe('2026-07-13');
      expect(status.next).toBe('OUT');
      await punches.punch(as(ravi), { direction: 'OUT' });

      // That evening, tonight's shift: a fresh day.
      now = ist('2026-07-14 21:50');
      expect(await punches.status(as(ravi))).toMatchObject({ today: { date: '2026-07-14', punches: [] }, next: 'IN' });
    } finally {
      now = null;
    }

    const days = await punches.days(hr(), ravi.id, { from: '2026-07-13', to: '2026-07-14' });
    expect(days.map((d) => [d.date, d.punches.map((p) => p.direction)])).toEqual([
      ['2026-07-14', []],
      ['2026-07-13', ['IN', 'OUT']],
    ]);
    expect(days[1]!.shift).toMatchObject({ code: 'NIGHT', startTime: '22:00', endTime: '06:00' });
    // 21:55 to 06:10 is 8h15m against a 7h full day: one present night, not two broken days.
    expect(days[1]).toMatchObject({ status: 'PRESENT', workMinutes: 495, lateMinutes: 0, payable: 100 });
  });

  it('records the server\'s time, not a time anyone chose', async () => {
    const ravi = await hire(acme);
    const before = Date.now();
    const { today } = await punches.punch(as(ravi), { direction: 'IN' });
    const at = Date.parse(today.punches[0]!.at);
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('refuses a punch before joining, and for a login with no employee behind it', async () => {
    const future = await hire(acme, { joinDate: '2099-01-01' });
    expect(await refusal(punches.punch(as(future), { direction: 'IN' }))).toMatchObject({ status: 400, fields: ['direction'] });
    expect(await refusal(punches.punch(actorIn(acme, EMPLOYEE, null), { direction: 'IN' })))
      .toMatchObject({ status: 403, code: 'NOT_AN_EMPLOYEE' });
  });

  it('shows the holiday and the weekly off on the days they fall', async () => {
    const ravi = await hire(acme);
    await policy.createHoliday(hr(), { date: '2026-08-14', name: 'Test holiday', locationId: bengaluru });
    const days = await punches.days(hr(), ravi.id, { from: '2026-08-14', to: '2026-08-16' });
    // Fri 14 Aug a holiday; Sun 16 Aug the company's weekly off.
    expect(days.map((d) => [d.date, d.holiday, d.weeklyOff])).toEqual([
      ['2026-08-16', null, true],
      ['2026-08-15', null, false],
      ['2026-08-14', 'Test holiday', false],
    ]);
  });
});

describeIfDb('what each day comes to (TR-11)', () => {
  /** Punch at an IST wall-clock time, by the server's (moved) clock. */
  async function punchAt(person: Employee, wallClock: string, direction: 'IN' | 'OUT') {
    now = ist(wallClock);
    try {
      await punches.punch(as(person), { direction });
    } finally {
      now = null;
    }
  }

  async function typeId(code: string): Promise<string> {
    const existing = (await policy.listTypes(hr())).find((t) => t.code === code);
    if (existing) return existing.id;
    return (await policy.addDefaultTypes(hr())).find((t) => t.code === code)!.id;
  }

  const approver = () => actorIn(acme, ['leave.view.all', 'leave.approve'], null);

  async function approvedLeave(person: Employee, code: string, startDate: string, endDate: string, sessions: ['FIRST' | 'SECOND', 'FIRST' | 'SECOND']) {
    const request = await leave.apply(as(person), {
      leaveTypeId: await typeId(code), startDate, startSession: sessions[0], endDate, endSession: sessions[1],
    });
    await leave.decide(approver(), request.id, { decision: 'APPROVE' });
    return request;
  }

  async function readDays(person: Employee, from: string, to: string, at = '2026-10-20 12:00') {
    now = ist(at);
    try {
      const days = await punches.days(hr(), person.id, { from, to });
      return new Map(days.map((d) => [d.date, d]));
    } finally {
      now = null;
    }
  }

  it('reads a week from punches, leave, the roster and a holiday', async () => {
    const ravi = await hire(acme);
    await ledger.adjust(actorIn(acme, HR, null), {
      employeeId: ravi.id, leaveTypeId: await typeId('CL'), calendarYear: 2026, kind: 'OPENING', days: 5, reason: 'test balance',
    });
    await policy.createHoliday(hr(), { date: '2026-10-12', name: 'Test holiday', locationId: bengaluru });

    await punchAt(ravi, '2026-10-05 09:25', 'IN');  // Mon: a full day
    await punchAt(ravi, '2026-10-05 18:40', 'OUT');
    await punchAt(ravi, '2026-10-06 09:52', 'IN');  // Tue: late, still a full day
    await punchAt(ravi, '2026-10-06 18:35', 'OUT');
    await punchAt(ravi, '2026-10-07 09:30', 'IN');  // Wed: gone at two
    await punchAt(ravi, '2026-10-07 14:00', 'OUT');
    await punchAt(ravi, '2026-10-08 09:28', 'IN');  // Thu: never punched out
    await approvedLeave(ravi, 'CL', '2026-10-09', '2026-10-09', ['FIRST', 'FIRST']); // Fri: morning off ...
    await punchAt(ravi, '2026-10-09 14:05', 'IN');  // ... in after lunch
    await punchAt(ravi, '2026-10-09 18:30', 'OUT');
    await approvedLeave(ravi, 'LOP', '2026-10-10', '2026-10-10', ['FIRST', 'SECOND']); // Sat: unpaid
    // Sun 11: the company's weekly off. Mon 12: the holiday.

    const days = await readDays(ravi, '2026-10-05', '2026-10-12');
    const summary = [...days.values()].reverse().map((d) => [d.date, d.status, d.halves, d.lateMinutes, d.payable, d.lop]);
    expect(summary).toEqual([
      ['2026-10-05', 'PRESENT', ['WORKED', 'WORKED'], 0, 100, 0],
      ['2026-10-06', 'PRESENT', ['WORKED', 'WORKED'], 22, 100, 0],
      ['2026-10-07', 'HALF_DAY', ['WORKED', 'ABSENT'], 0, 50, 50],
      ['2026-10-08', 'MISSED_PUNCH', ['ABSENT', 'ABSENT'], 0, 0, 100],
      ['2026-10-09', 'PRESENT', ['PAID_LEAVE', 'WORKED'], 0, 100, 0],
      ['2026-10-10', 'ON_LEAVE', ['UNPAID_LEAVE', 'UNPAID_LEAVE'], 0, 0, 100],
      ['2026-10-11', 'WEEKLY_OFF', ['OFF', 'OFF'], 0, 100, 0],
      ['2026-10-12', 'HOLIDAY', ['OFF', 'OFF'], 0, 100, 0],
    ]);
    expect(days.get('2026-10-05')).toMatchObject({ workMinutes: 555, firstIn: ist('2026-10-05 09:25').toISOString() });
    expect(days.get('2026-10-09')!.leave).toEqual([{ code: 'CL', paid: true }, null]);
  });

  it('changes a past day when leave for it is approved afterwards: nothing stored goes stale', async () => {
    const ravi = await hire(acme);
    await ledger.adjust(actorIn(acme, HR, null), {
      employeeId: ravi.id, leaveTypeId: await typeId('CL'), calendarYear: 2026, kind: 'OPENING', days: 5, reason: 'test balance',
    });
    const day = async () => (await readDays(ravi, '2026-10-14', '2026-10-14')).get('2026-10-14');
    expect(await day()).toMatchObject({ status: 'ABSENT', lop: 100 });

    // Applied for after the day: while it waits for a decision it is not leave yet.
    const request = await leave.apply(as(ravi), {
      leaveTypeId: await typeId('CL'), startDate: '2026-10-14', startSession: 'FIRST', endDate: '2026-10-14', endSession: 'SECOND',
    });
    expect(await day()).toMatchObject({ status: 'ABSENT', lop: 100 });

    await leave.decide(approver(), request.id, { decision: 'APPROVE' });
    expect(await day()).toMatchObject({ status: 'ON_LEAVE', payable: 100, lop: 0 });
  });

  it('keeps today open: no punch at ten is not absent, and a late arrival says so on the card at once', async () => {
    const ravi = await hire(acme);
    try {
      now = ist('2026-10-15 10:00');
      expect((await punches.status(as(ravi))).today).toMatchObject({ date: '2026-10-15', status: 'OPEN', payable: 0, lop: 0 });

      now = ist('2026-10-15 10:05');
      const card = await punches.punch(as(ravi), { direction: 'IN' });
      expect(card.today).toMatchObject({ status: 'OPEN', lateMinutes: 35, firstIn: ist('2026-10-15 10:05').toISOString() });
      expect(card.today.punches).toHaveLength(1);
    } finally {
      now = null;
    }
    // Once the day can take no more punches (02:00 the next morning), one punch is a missed punch.
    expect((await readDays(ravi, '2026-10-15', '2026-10-15', '2026-10-16 01:59')).get('2026-10-15')!.status).toBe('OPEN');
    expect((await readDays(ravi, '2026-10-15', '2026-10-15', '2026-10-16 02:00')).get('2026-10-15')!.status).toBe('MISSED_PUNCH');
  });

  it('judges nobody before they joined', async () => {
    const late = await hire(acme, { joinDate: '2026-10-07' });
    const days = await readDays(late, '2026-10-05', '2026-10-07');
    expect([...days.values()].reverse().map((d) => d.status)).toEqual(['NOT_EMPLOYED', 'NOT_EMPLOYED', 'ABSENT']);
  });

  it('measures each day against its own shift\'s thresholds', async () => {
    const code = `T${randomUUID().slice(0, 4).toUpperCase()}`;
    const short = await shifts.create(hr(), {
      code, name: 'Short', startTime: '09:00', endTime: '15:00', graceMinutes: 0, fullDayMinutes: 300, halfDayMinutes: 150,
    });
    const ravi = await hire(acme);
    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: short.id, effectiveFrom: '2026-10-01', weeklyOffDays: [0] });

    await punchAt(ravi, '2026-10-19 09:00', 'IN');  // five hours: a full day on a six-hour shift
    await punchAt(ravi, '2026-10-19 14:00', 'OUT');
    expect((await readDays(ravi, '2026-10-19', '2026-10-19', '2026-10-21 12:00')).get('2026-10-19'))
      .toMatchObject({ status: 'PRESENT', earlyMinutes: 60 });

    // HR raises the bar; the same punches now make half a day. The day is read, not stored.
    await shifts.update(hr(), short.id, { fullDayMinutes: 330 });
    expect((await readDays(ravi, '2026-10-19', '2026-10-19', '2026-10-21 12:00')).get('2026-10-19'))
      .toMatchObject({ status: 'HALF_DAY', payable: 50 });
  });
});

describeIfDb('the daily dashboard (ATT-08)', () => {
  async function punchAt(person: Employee, wallClock: string, direction: 'IN' | 'OUT') {
    now = ist(wallClock);
    try {
      await punches.punch(as(person), { direction });
    } finally {
      now = null;
    }
  }

  async function boardAt(actor: Actor, wallClock: string, date?: string) {
    now = ist(wallClock);
    try {
      return await daily.board(actor, date ? { date } : {});
    } finally {
      now = null;
    }
  }

  const rowOf = (board: Awaited<ReturnType<typeof boardAt>>, person: Employee) =>
    board.people.find((r) => r.employee.id === person.id);

  it('shows a past day for everyone, each with what their day came to, and nobody not yet employed', async () => {
    const early = await hire(acme, { firstName: 'Early' });
    const late = await hire(acme, { firstName: 'Late' });
    const away = await hire(acme, { firstName: 'Away' });
    const newcomer = await hire(acme, { firstName: 'New', joinDate: '2026-11-05' });
    await punchAt(early, '2026-11-04 09:20', 'IN');
    await punchAt(early, '2026-11-04 18:40', 'OUT');
    await punchAt(late, '2026-11-04 10:00', 'IN');
    await punchAt(late, '2026-11-04 18:30', 'OUT');

    const board = await boardAt(hr(), '2026-11-10 12:00', '2026-11-04');
    expect(board.date).toBe('2026-11-04');
    expect(rowOf(board, early)).toMatchObject({ day: { status: 'PRESENT', lateMinutes: 0 }, notInYet: false });
    expect(rowOf(board, late)).toMatchObject({ day: { status: 'PRESENT', lateMinutes: 30 } });
    expect(rowOf(board, away)).toMatchObject({ day: { status: 'ABSENT', lop: 100 }, notInYet: false });
    expect(rowOf(board, newcomer)).toBeUndefined();
    expect(rowOf(board, early)!.employee).toMatchObject({ name: 'Early', empCode: early.empCode });
  });

  it('says who is not in yet today: due, past the start and the grace, and no punch', async () => {
    const inEarly = await hire(acme, { firstName: 'In' });
    const missing = await hire(acme, { firstName: 'Missing' });
    const nights = await hire(acme, { firstName: 'Nights' });
    await rosters.assign(hr(), { employeeId: nights.id, shiftId: nightShift, effectiveFrom: '2026-11-01', weeklyOffDays: [0] });
    await punchAt(inEarly, '2026-11-11 09:20', 'IN');

    // 09:40: inside General's 15 minutes of grace. Nobody is late yet.
    const before = await boardAt(hr(), '2026-11-11 09:40');
    expect(before.date).toBe('2026-11-11');
    expect(rowOf(before, missing)).toMatchObject({ day: { status: 'OPEN' }, notInYet: false });

    // 09:50: past it.
    const after = await boardAt(hr(), '2026-11-11 09:50');
    expect(rowOf(after, inEarly)).toMatchObject({ day: { status: 'OPEN', punches: [{ direction: 'IN' }] }, notInYet: false });
    expect(rowOf(after, missing)).toMatchObject({ day: { status: 'OPEN', punches: [] }, notInYet: true });
    expect(rowOf(after, nights)).toMatchObject({ day: { status: 'OPEN', shift: { code: 'NIGHT' } }, notInYet: false });
  });

  it('gives each person the holidays at their own location', async () => {
    const local = await hire(acme, { firstName: 'Local' });
    const remote = await hire(acme, { firstName: 'Remote', locationId: undefined });
    await policy.createHoliday(hr(), { date: '2026-11-06', name: 'Bengaluru only', locationId: bengaluru });

    const board = await boardAt(hr(), '2026-11-10 12:00', '2026-11-06');
    expect(rowOf(board, local)).toMatchObject({ day: { status: 'HOLIDAY', holiday: 'Bengaluru only' } });
    expect(rowOf(board, remote)).toMatchObject({ day: { status: 'ABSENT', holiday: null } });
  });

  it('shows a manager their team, an employee themselves, and another company nobody', async () => {
    const lead = await hire(acme, { firstName: 'Lead' });
    const report = await hire(acme, { firstName: 'Report', managerId: lead.id });
    const stranger = await hire(acme, { firstName: 'Stranger' });

    const managers = await boardAt(as(lead, MANAGER), '2026-11-10 12:00', '2026-11-09');
    expect(managers.people.map((r) => r.employee.id).sort()).toEqual([lead.id, report.id].sort());

    const own = await boardAt(as(stranger), '2026-11-10 12:00', '2026-11-09');
    expect(own.people.map((r) => r.employee.id)).toEqual([stranger.id]);

    const globexBoard = await boardAt(actorIn(globex, HR, null), '2026-11-10 12:00', '2026-11-09');
    expect(globexBoard.people.some((r) => r.employee.id === report.id)).toBe(false);
  });
});

describeIfDb('putting a missed punch right (ATT-05)', () => {
  async function punchAt(person: Employee, wallClock: string, direction: 'IN' | 'OUT') {
    now = ist(wallClock);
    try {
      await punches.punch(as(person), { direction });
    } finally {
      now = null;
    }
  }

  async function dayOf(person: Employee, date: string) {
    now = ist('2026-11-30 12:00');
    try {
      return (await punches.days(hr(), person.id, { from: date, to: date }))[0]!;
    } finally {
      now = null;
    }
  }

  it('turns a missed punch into a full day once a correction is approved, by adding a punch beside the real one', async () => {
    const lead = await hire(acme, { firstName: 'Lead' });
    const ravi = await hire(acme, { managerId: lead.id });
    await punchAt(ravi, '2026-11-16 09:28', 'IN');
    expect(await dayOf(ravi, '2026-11-16')).toMatchObject({ status: 'MISSED_PUNCH', lop: 100 });

    const request = await corrections.request(as(ravi), { date: '2026-11-16', outTime: '18:30', reason: 'Forgot to punch out' });
    expect(request).toMatchObject({ status: 'PENDING', inAt: null, outAt: ist('2026-11-16 18:30').toISOString(), canCancel: true, canDecide: false });
    // Waiting is not the same as approved: the day still counts as it was.
    expect(await dayOf(ravi, '2026-11-16')).toMatchObject({ status: 'MISSED_PUNCH', pendingCorrection: { id: request.id } });

    const decided = await corrections.decide(as(lead, MANAGER), request.id, { decision: 'APPROVE' });
    expect(decided).toMatchObject({ status: 'APPROVED', canDecide: false, canCancel: false });

    const day = await dayOf(ravi, '2026-11-16');
    expect(day).toMatchObject({ status: 'PRESENT', workMinutes: 542, payable: 100, pendingCorrection: null });
    expect(day.punches.map((p) => [p.direction, p.source])).toEqual([['IN', 'WEB'], ['OUT', 'REGULARIZED']]);
    const rows = await punchRows(ravi);
    expect(rows.find((p) => p.source === 'REGULARIZED')).toMatchObject({ regularizationId: request.id });
  });

  it('places a night shift\'s departure on the morning after, and refuses times that belong to no part of the day', async () => {
    const ravi = await hire(acme);
    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: nightShift, effectiveFrom: '2026-11-01', weeklyOffDays: [0] });

    const night = await corrections.request(as(ravi), { date: '2026-11-17', inTime: '22:05', outTime: '06:00', reason: 'Device was down' });
    expect(night).toMatchObject({ inAt: ist('2026-11-17 22:05').toISOString(), outAt: ist('2026-11-18 06:00').toISOString() });
    await corrections.cancel(as(ravi), night.id);

    // From the 18th he is on days. The night of the 17th now ends at 07:45 the next
    // morning (midway to 09:30), so 10:00 is the 18th's either way, never the 17th's.
    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: generalShift, effectiveFrom: '2026-11-18', weeklyOffDays: [0] });
    expect(await refusal(corrections.request(as(ravi), { date: '2026-11-17', inTime: '10:00', reason: 'Odd hours' })))
      .toMatchObject({ status: 400, fields: ['inTime'] });
    // A correction is of something that happened.
    expect(await refusal(corrections.request(as(ravi), { date: '2099-01-05', inTime: '22:00', reason: 'Ahead of time' })))
      .toMatchObject({ status: 400, fields: ['inTime'] });
  });

  it('is never decided by the person it is for, and outside your team it does not exist', async () => {
    const lead = await hire(acme, { firstName: 'Lead' });
    const report = await hire(acme, { managerId: lead.id });
    const stranger = await hire(acme);

    const own = await corrections.request(as(lead, MANAGER), { date: '2026-11-18', inTime: '09:30', reason: 'Badge left at home' });
    expect(await refusal(corrections.decide(as(lead, [...MANAGER, 'attendance.view.all']), own.id, { decision: 'APPROVE' })))
      .toMatchObject({ status: 403, code: 'OWN_CORRECTION' });

    const theirs = await corrections.request(as(report), { date: '2026-11-18', inTime: '09:30', reason: 'Badge left at home' });
    expect(await refusal(corrections.decide(as(stranger, MANAGER), theirs.id, { decision: 'APPROVE' }))).toMatchObject({ status: 404 });
    expect(await refusal(corrections.decide(actorIn(globex, HR, null), theirs.id, { decision: 'APPROVE' }))).toMatchObject({ status: 404 });

    const leadSees = await corrections.list(as(lead, MANAGER), { status: 'PENDING' });
    expect(leadSees.find((r) => r.id === theirs.id)).toMatchObject({ canDecide: true });
    expect(leadSees.find((r) => r.id === own.id)).toMatchObject({ canDecide: false, canCancel: true });
    expect((await corrections.list(as(stranger), {})).some((r) => r.id === theirs.id)).toBe(false);

    // HR, company-wide, may decide the lead's.
    await expect(corrections.decide(hr(), own.id, { decision: 'APPROVE' })).resolves.toMatchObject({ status: 'APPROVED' });
  });

  it('takes one correction per day at a time, and two approvers pressing together write its punch once', async () => {
    const ravi = await hire(acme);
    const first = await corrections.request(as(ravi), { date: '2026-11-19', inTime: '09:30', outTime: '18:30', reason: 'Forgot both' });
    expect(await refusal(corrections.request(as(ravi), { date: '2026-11-19', outTime: '19:00', reason: 'Again' })))
      .toMatchObject({ status: 409, code: 'CORRECTION_PENDING' });

    await warmPool(3);
    const results = await Promise.allSettled([
      corrections.decide(hr(), first.id, { decision: 'APPROVE' }),
      corrections.decide(hr(), first.id, { decision: 'APPROVE' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await punchRows(ravi)).map((p) => p.direction).sort()).toEqual(['IN', 'OUT']);
    expect(await dayOf(ravi, '2026-11-19')).toMatchObject({ status: 'PRESENT' });
  });

  it('writes nothing when refused, and says why', async () => {
    const ravi = await hire(acme);
    const request = await corrections.request(as(ravi), { date: '2026-11-20', inTime: '09:15', reason: 'Was in early' });
    await expect(corrections.decide(hr(), request.id, { decision: 'REJECT', note: 'CCTV shows 11:00' }))
      .resolves.toMatchObject({ status: 'REJECTED', decisionNote: 'CCTV shows 11:00' });
    expect(await punchRows(ravi)).toHaveLength(0);
    expect(await refusal(corrections.cancel(as(ravi), request.id))).toMatchObject({ status: 409, code: 'ALREADY_DECIDED' });
  });

  it('cannot be read across companies, even by asking the table directly', async () => {
    const ravi = await hire(acme);
    await corrections.request(as(ravi), { date: '2026-11-23', inTime: '09:30', reason: 'Forgot' });
    const seenByGlobex = await withTenant(db, globex, (tx) =>
      tx.select().from(regularizationRequest).where(eq(regularizationRequest.employeeId, ravi.id)));
    expect(seenByGlobex).toHaveLength(0);
  });
});

describeIfDb('full- and half-day thresholds', () => {
  it('default from the shift\'s length: nine hours make eight and four', async () => {
    expect((await shifts.list(hr())).find((s) => s.id === generalShift))
      .toMatchObject({ fullDayMinutes: 480, halfDayMinutes: 240 });
    expect((await shifts.list(hr())).find((s) => s.id === nightShift))
      .toMatchObject({ fullDayMinutes: 420, halfDayMinutes: 210 });
  });

  it('refuse a half day longer than the full day it is paired with, and hours that leave a full day out of reach', async () => {
    expect(await refusal(shifts.create(hr(), {
      code: `H${randomUUID().slice(0, 4).toUpperCase()}`, name: 'Half', startTime: '09:30', endTime: '18:30', graceMinutes: 15,
      halfDayMinutes: 500,
    }))).toMatchObject({ status: 400, fields: ['halfDayMinutes'] });

    const spare = await shifts.create(hr(), {
      code: `P${randomUUID().slice(0, 4).toUpperCase()}`, name: 'Spare', startTime: '09:30', endTime: '18:30', graceMinutes: 15,
    });
    // Seven hours of shift cannot hold an eight-hour full day.
    expect(await refusal(shifts.update(hr(), spare.id, { endTime: '16:30' })))
      .toMatchObject({ status: 400, fields: ['fullDayMinutes'] });
    await expect(shifts.update(hr(), spare.id, { endTime: '16:30', fullDayMinutes: 360, halfDayMinutes: 180 }))
      .resolves.toMatchObject({ endTime: '16:30', fullDayMinutes: 360 });
  });
});

describeIfDb('whose punches you can read', () => {
  it('is your own, your reports\', or everyone\'s — and nobody else\'s, in any company', async () => {
    const lead = await hire(acme, { firstName: 'Lead' });
    const report = await hire(acme, { managerId: lead.id });
    const stranger = await hire(acme);
    const range = { from: '2026-09-01', to: '2026-09-02' };

    await expect(punches.days(as(report), report.id, range)).resolves.toHaveLength(2);
    await expect(punches.days(as(lead, MANAGER), report.id, range)).resolves.toHaveLength(2);
    await expect(punches.days(hr(), report.id, range)).resolves.toHaveLength(2);

    expect(await refusal(punches.days(as(stranger), report.id, range))).toMatchObject({ status: 404 });
    expect(await refusal(punches.days(as(report), lead.id, range))).toMatchObject({ status: 404 });
    expect(await refusal(punches.days(actorIn(globex, HR, null), report.id, range))).toMatchObject({ status: 404 });
  });

  it('cannot see another company\'s punches even by asking the table directly', async () => {
    const ravi = await hire(acme);
    await punches.punch(as(ravi), { direction: 'IN' });
    const seenByGlobex = await withTenant(db, globex, (tx) =>
      tx.select().from(punchEvent).where(eq(punchEvent.employeeId, ravi.id)));
    expect(seenByGlobex).toHaveLength(0);
    const rosterSeenByGlobex = await withTenant(db, globex, (tx) => tx.select().from(rosterAssignment));
    expect(rosterSeenByGlobex).toHaveLength(0);
  });
});

describeIfDb('a punch is evidence', () => {
  it('cannot be rewritten or deleted, even by a query that skips the service', async () => {
    const ravi = await hire(acme);
    await punches.punch(as(ravi), { direction: 'IN' });

    await expect(withTenant(db, acme, (tx) =>
      tx.update(punchEvent).set({ punchedAt: ist('2026-01-01 09:00') }).where(eq(punchEvent.employeeId, ravi.id))))
      .rejects.toThrow();
    await expect(withTenant(db, acme, (tx) => tx.delete(punchEvent).where(eq(punchEvent.employeeId, ravi.id))))
      .rejects.toThrow();
    expect(await punchRows(ravi)).toHaveLength(1);
  });

  it('goes with an employee who was never paid, when they are erased', async () => {
    const ravi = await hire(acme);
    await punches.punch(as(ravi), { direction: 'IN' });
    await rosters.assign(hr(), { employeeId: ravi.id, shiftId: nightShift, effectiveFrom: '2026-06-01', weeklyOffDays: [0] });

    expect(await employees.remove(hr(), ravi.id)).toEqual({ deleted: 'HARD' });

    expect(await punchRows(ravi)).toHaveLength(0);
    const roster = await withTenant(db, acme, (tx) =>
      tx.select().from(rosterAssignment).where(eq(rosterAssignment.employeeId, ravi.id)));
    expect(roster).toHaveLength(0);
  });
});

describeIfDb('signup', () => {
  it('gives a new company the General shift as its default', async () => {
    const tenants = new TenantService(db, new AuditService(db));
    const { tenantId, userId } = await tenants.signup({
      companyName: `Attendance Signup ${randomUUID().slice(0, 6)}`,
      adminEmail: `founder-${randomUUID().slice(0, 8)}@example.test`,
      adminPassword: 'correct horse battery staple',
      adminFirstName: 'Asha',
    });

    try {
      const seeded = await withTenant(db, tenantId, (tx) => tx.select().from(shift));
      expect(seeded.map((s) => [s.code, s.startMinute, s.endMinute, s.fullDayMinutes, s.halfDayMinutes, s.isDefault]))
        .toEqual([['GEN', 570, 1110, 480, 240, true]]);
    } finally {
      await withPurgeMode(db, tenantId, 'attendance signup test teardown', (tx) =>
        tx.delete(tenant).where(eq(tenant.id, tenantId)));
      await db.delete(user).where(eq(user.id, userId));
    }
  });
});
