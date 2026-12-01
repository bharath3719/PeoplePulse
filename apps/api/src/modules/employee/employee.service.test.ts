import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import {
  BadRequestException, ConflictException, ForbiddenException, NotFoundException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { and, asc, eq, sql } from 'drizzle-orm';
import {
  getDb, closeDb, withTenant, withPurgeMode, assertRlsEnforced,
  tenant, employee, employeeEvent, auditLog, department, user, userTenant,
  type Database, type Employee,
} from '@peoplepulse/db';
import type { Actor, CreateEmployeeInput, Permission } from '@peoplepulse/core';
import { AuditService } from '../../platform/audit/audit.service';
import { PiiService } from '../../platform/crypto/pii.service';
import { EmployeeService } from './employee.service';

/**
 * Correcting an employee (PATCH /employees/:id), against a real database.
 *
 * Real, because the failures worth fearing here live in Postgres, not in the
 * service's branching: a foreign key that ignores row-level security, a
 * reporting chain that loops, an audit row that quietly holds a PAN. Each test
 * tries to get one of those past the service.
 *
 * Like the isolation suite, this FAILS without a database rather than skipping.
 * SKIP_DB_TESTS=1 opts out, out loud.
 */
const TEST_DB_URL = process.env['TEST_DATABASE_URL'];
const OPTED_OUT = process.env['SKIP_DB_TESTS'] === '1';

if (!OPTED_OUT && !TEST_DB_URL) {
  throw new Error(
    'The employee-edit suite cannot reach a database. Set TEST_DATABASE_URL ' +
      '(see .env.example), or SKIP_DB_TESTS=1 if you mean to run without one.',
  );
}

const describeIfDb = OPTED_OUT ? describe.skip : describe;

const HR: Permission[] = [
  'employee.view', 'employee.view.all', 'employee.create', 'employee.edit',
  'employee.identifiers.view',
];
const HR_WITH_SALARY: Permission[] = [...HR, 'employee.salary.view'];

const pii = new PiiService({ getOrThrow: () => 'test-only-pii-key' } as unknown as ConfigService);

let db: Database;
let service: EmployeeService;
let acme: string;   // EPF-registered
let globex: string; // the other company, whose ids must never stick to Acme's rows

function actorIn(tenantId: string, permissions: Permission[], employeeId: string | null = null): Actor {
  return {
    userId: randomUUID(), tenantId, employeeId, permissions: new Set(permissions), mfaVerified: true,
  };
}

/** Hired through the real create path, so PF status is derived the way production derives it. */
function hire(tenantId: string, input: Partial<CreateEmployeeInput> = {}): Promise<Employee> {
  return service.create(actorIn(tenantId, HR_WITH_SALARY), {
    empCode: `E-${randomUUID().slice(0, 8)}`,
    firstName: 'Priya',
    lastName: 'Sharma',
    joinDate: '2026-07-01',
    employmentType: 'FULL_TIME',
    hasPriorPfMembership: false,
    pfWageAtJoiningRupees: 18_000, // above Rs 15,000: EXCLUDED at a registered company
    ...input,
  });
}

function reload(row: Employee): Promise<Employee> {
  return withTenant(db, row.tenantId, async (tx) => {
    const [found] = await tx.select().from(employee).where(eq(employee.id, row.id));
    return found!;
  });
}

function auditFor(row: Employee, action: string) {
  return withTenant(db, row.tenantId, (tx) => tx.select().from(auditLog)
    .where(and(eq(auditLog.entityId, row.id), eq(auditLog.action, action)))
    .orderBy(asc(auditLog.at)));
}

function eventsFor(row: Employee) {
  return withTenant(db, row.tenantId, (tx) => tx.select().from(employeeEvent)
    .where(eq(employeeEvent.employeeId, row.id))
    .orderBy(asc(employeeEvent.createdAt)));
}

/** The fields a 400/409 blamed — what the edit form attaches its messages to. */
async function blamedFields(attempt: Promise<unknown>): Promise<string[]> {
  const error = await attempt.then(() => null, (e: unknown) => e);
  if (!(error instanceof BadRequestException || error instanceof ConflictException)) {
    throw new Error(`expected a field-level rejection, got ${String(error)}`);
  }
  const body = error.getResponse() as { errors: { field: string }[] };
  return body.errors.map((e) => e.field);
}

beforeAll(async () => {
  if (!TEST_DB_URL) return;

  db = getDb(TEST_DB_URL);
  // Connected as the app role, or every "cannot reach across tenants" below
  // would pass for the wrong reason (ADR-006).
  await assertRlsEnforced(db);

  service = new EmployeeService(db, new AuditService(db), pii);

  const suffix = randomUUID().slice(0, 8);
  const [a] = await db.insert(tenant)
    .values({ name: 'Acme Textiles', slug: `acme-edit-${suffix}`, epfRegistered: true })
    .returning({ id: tenant.id });
  const [g] = await db.insert(tenant)
    .values({ name: 'Globex Motors', slug: `globex-edit-${suffix}`, epfRegistered: true })
    .returning({ id: tenant.id });
  acme = a!.id;
  globex = g!.id;
});

afterAll(async () => {
  // Deleting a tenant cascades into employee_event and audit_log, which are
  // append-only — exactly the case purge mode exists for.
  for (const id of [acme, globex]) {
    if (id) {
      await withPurgeMode(db, id, 'employee-edit test teardown', (tx) =>
        tx.delete(tenant).where(eq(tenant.id, id)));
    }
  }
  await closeDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describeIfDb('correcting an employee', () => {
  it('changes what was sent and audits only that', async () => {
    const priya = await hire(acme, { phone: '+91 98450 12345' });

    await service.update(actorIn(acme, HR), priya.id, { firstName: 'Pria' });

    expect((await reload(priya)).firstName).toBe('Pria');
    expect((await reload(priya)).phone).toBe('+91 98450 12345');

    const [entry] = await auditFor(priya, 'UPDATE');
    expect(entry!.before).toEqual({ firstName: 'Priya' });
    expect(entry!.after).toEqual({ firstName: 'Pria' });
  });

  it('clears a field sent as null, and leaves absent fields alone', async () => {
    const priya = await hire(acme, { workEmail: 'priya@acme.in', phone: '+91 98450 12345' });

    await service.update(actorIn(acme, HR), priya.id, { workEmail: null });

    const after = await reload(priya);
    expect(after.workEmail).toBeNull();
    expect(after.phone).toBe('+91 98450 12345');
  });

  it('writes nothing — not even an audit entry — when nothing changed', async () => {
    const priya = await hire(acme);

    await service.update(actorIn(acme, HR), priya.id, { firstName: 'Priya', lastName: 'Sharma' });

    expect(await auditFor(priya, 'UPDATE')).toHaveLength(0);
    expect((await reload(priya)).updatedAt).toEqual(priya.updatedAt);
  });

  it('stores a corrected PAN encrypted, and never lets it into the audit log', async () => {
    const priya = await hire(acme);

    await service.update(actorIn(acme, HR), priya.id, { pan: 'ABCDE1234F' });

    const after = await reload(priya);
    expect(after.panLast4).toBe('234F');
    expect(after.panEncrypted).not.toContain('ABCDE1234F');
    expect(pii.decrypt(after.panEncrypted!)).toBe('ABCDE1234F');

    const [entry] = await auditFor(priya, 'UPDATE');
    expect(JSON.stringify(entry)).not.toContain('ABCDE1234F');
    expect(entry!.after).toEqual({ pan: '[redacted]' });
  });
});

describeIfDb('who may correct whom', () => {
  it('refuses a sensitive field the editor cannot read — and changes nothing else', async () => {
    const priya = await hire(acme);

    // HR without salary visibility, "correcting" a wage they cannot see.
    const attempt = service.update(actorIn(acme, HR), priya.id, {
      firstName: 'Pria', pfWageAtJoiningRupees: 12_000,
    });

    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    expect((await reload(priya)).firstName).toBe('Priya');
  });

  it('cannot correct another company\'s employee, even by exact id', async () => {
    const priya = await hire(acme);

    const attempt = service.update(actorIn(globex, HR), priya.id, { firstName: 'HACKED' });

    await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
    expect((await reload(priya)).firstName).toBe('Priya');
  });

  it('limits a team-scoped editor to their own reports', async () => {
    const manager = await hire(acme, { firstName: 'Meera' });
    const report = await hire(acme, { firstName: 'Ravi', managerId: manager.id });
    const stranger = await hire(acme, { firstName: 'Anil' });

    const teamEditor = actorIn(acme, ['employee.view', 'employee.edit'], manager.id);

    await service.update(teamEditor, report.id, { phone: '+91 90000 00001' });
    expect((await reload(report)).phone).toBe('+91 90000 00001');

    await expect(service.update(teamEditor, stranger.id, { phone: '+91 90000 00002' }))
      .rejects.toBeInstanceOf(NotFoundException);
  });
});

/**
 * Opening one profile is scoped like the list. It once checked only the
 * company, so every employee — all of whom hold `employee.view` — could read
 * any colleague's profile by id.
 */
describeIfDb('who may open whose profile', () => {
  it('shows an employee their own profile and their reports\', and no one else\'s', async () => {
    const manager = await hire(acme, { firstName: 'Meera' });
    const report = await hire(acme, { firstName: 'Ravi', managerId: manager.id });
    const colleague = await hire(acme, { firstName: 'Anil' });
    const asManager = actorIn(acme, ['employee.view'], manager.id);

    expect((await service.findOne(asManager, manager.id)).id).toBe(manager.id);
    expect((await service.findOne(asManager, report.id)).id).toBe(report.id);
    await expect(service.findOne(asManager, colleague.id)).rejects.toThrow(NotFoundException);
  });

  it('shows nothing to a login with no employee record and no company-wide view', async () => {
    const someone = await hire(acme);
    await expect(service.findOne(actorIn(acme, ['employee.view']), someone.id)).rejects.toThrow(NotFoundException);
    expect((await service.findOne(actorIn(acme, HR), someone.id)).id).toBe(someone.id);
  });
});

describeIfDb('where someone sits', () => {
  it('names their department and manager, even to a reader who may not open the manager\'s profile', async () => {
    const [weaving] = await withTenant(db, acme, (tx) => tx.insert(department)
      .values({ tenantId: acme, name: `Weaving ${randomUUID().slice(0, 8)}` })
      .returning());
    const meera = await hire(acme, { firstName: 'Meera', lastName: 'Iyer' });
    const ravi = await hire(acme, { firstName: 'Ravi', managerId: meera.id, departmentId: weaving!.id });
    const asRavi = actorIn(acme, ['employee.view'], ravi.id);

    await expect(service.findOne(asRavi, meera.id)).rejects.toThrow(NotFoundException);
    expect(await service.placement(asRavi, await service.findOne(asRavi, ravi.id))).toEqual({
      department: weaving!.name,
      designation: null,
      location: null,
      grade: null,
      manager: { id: meera.id, name: 'Meera Iyer' },
    });
  });

  it('names no manager once the manager is deleted', async () => {
    const lead = await hire(acme, { firstName: 'Suresh' });
    const report = await hire(acme, { firstName: 'Lata', managerId: lead.id });
    const hr = actorIn(acme, [...HR, 'employee.delete']);
    await service.remove(hr, lead.id);

    expect((await service.placement(hr, await reload(report))).manager).toBeNull();
  });
});

describeIfDb('a profile\'s activity', () => {
  it('lists what happened to the record, newest first, with nothing redacted leaking', async () => {
    const someone = await hire(acme, { firstName: 'Kavya' });
    const hr = actorIn(acme, HR);
    await service.update(hr, someone.id, { phone: '+91 90000 00003' });
    await service.update(hr, someone.id, { pan: 'ABCPK1234Z' });

    const lines = await service.activity(hr, someone.id);
    expect(lines.map((l) => l.action)).toEqual(['UPDATE', 'UPDATE', 'CREATE']);
    expect(lines[1]!.after).toMatchObject({ phone: '+91 90000 00003' });
    expect(JSON.stringify(lines)).not.toContain('ABCPK1234Z');
  });

  it('names who did it by their login\'s email', async () => {
    const someone = await hire(acme);
    const email = `hr-${randomUUID().slice(0, 8)}@example.test`;
    const [login] = await db.insert(user).values({ email, passwordHash: 'never-used' }).returning({ id: user.id });
    const hr = { ...actorIn(acme, HR), userId: login!.id };
    await service.update(hr, someone.id, { phone: '+91 90000 00004' });

    const [latest] = await service.activity(hr, someone.id);
    expect(latest).toMatchObject({ action: 'UPDATE', actorEmail: email });
  });

  it('is a 404 for someone outside the reader\'s scope, as the profile is', async () => {
    const someone = await hire(acme);
    const elsewhere = await hire(globex);
    await expect(service.activity(actorIn(acme, ['employee.view'], randomUUID()), someone.id)).rejects.toThrow(NotFoundException);
    await expect(service.activity(actorIn(acme, HR), elsewhere.id)).rejects.toThrow(NotFoundException);
  });
});

describeIfDb('every reference must belong to this company', () => {
  it('rejects a department from another company', async () => {
    const priya = await hire(acme);
    const [foreign] = await withTenant(db, globex, (tx) => tx.insert(department)
      .values({ tenantId: globex, name: `Paint Shop ${randomUUID()}` })
      .returning());

    expect(await blamedFields(
      service.update(actorIn(acme, HR), priya.id, { departmentId: foreign!.id }),
    )).toEqual(['departmentId']);

    // Why the service has to ask: the foreign key alone takes it, because
    // Postgres checks foreign keys WITHOUT row-level security.
    const other = await hire(acme);
    await withTenant(db, acme, (tx) => tx.update(employee)
      .set({ departmentId: foreign!.id }).where(eq(employee.id, other.id)));
    expect((await reload(other)).departmentId).toBe(foreign!.id);
  });

  it('rejects a manager from another company', async () => {
    const priya = await hire(acme);
    const outsider = await hire(globex);

    expect(await blamedFields(
      service.update(actorIn(acme, HR), priya.id, { managerId: outsider.id }),
    )).toEqual(['managerId']);
  });

  it('refuses to make someone their own manager', async () => {
    const priya = await hire(acme);

    expect(await blamedFields(
      service.update(actorIn(acme, HR), priya.id, { managerId: priya.id }),
    )).toEqual(['managerId']);
  });

  it('refuses a reporting loop, however long the chain', async () => {
    const ceo = await hire(acme, { firstName: 'Asha' });
    const vp = await hire(acme, { firstName: 'Vikram', managerId: ceo.id });
    const lead = await hire(acme, { firstName: 'Lata', managerId: vp.id });

    // lead -> vp -> ceo. Making the CEO report to the lead closes the circle.
    expect(await blamedFields(
      service.update(actorIn(acme, HR), ceo.id, { managerId: lead.id }),
    )).toEqual(['managerId']);
    expect((await reload(ceo)).managerId).toBeNull();
  });
});

describeIfDb('hire-time PF facts (ADR-004)', () => {
  it('a UAN added to an EXCLUDED employee makes them a MEMBER, on the record', async () => {
    const priya = await hire(acme);
    expect(priya.pfStatus).toBe('EXCLUDED');

    await service.update(actorIn(acme, HR), priya.id, { uan: '100200300400' });

    const after = await reload(priya);
    expect(after.pfStatus).toBe('MEMBER');
    expect(after.hasPriorPfMembership).toBe(true);

    const change = (await eventsFor(priya)).find((e) => e.type === 'PF_STATUS_CHANGE');
    expect(change!.payload).toMatchObject({ from: 'EXCLUDED', to: 'MEMBER' });
    expect(change!.effectiveDate).toBe('2026-07-01'); // what it should have been from joining
  });

  it('a corrected PF wage below the ceiling re-derives the status', async () => {
    const priya = await hire(acme);

    await service.update(actorIn(acme, HR_WITH_SALARY), priya.id, { pfWageAtJoiningRupees: 12_000 });

    const after = await reload(priya);
    expect(after.pfStatus).toBe('MEMBER');
    expect(after.pfJoiningWagePaise).toBe(1_200_000);

    // The wage is salary information: the log says THAT it changed, not to what.
    const [entry] = await auditFor(priya, 'UPDATE');
    expect(entry!.after).toMatchObject({ pfJoiningWagePaise: '[redacted]', pfStatus: 'MEMBER' });
  });

  it('THE TRAP: an unrelated edit never recomputes PF status', async () => {
    // A MEMBER whose stored facts would derive EXCLUDED today — as after an
    // opt-in (ADR-004 case 3). Recomputing on every save would silently
    // un-enrol them the next time someone fixed their phone number.
    const priya = await hire(acme);
    await withTenant(db, acme, (tx) => tx.update(employee)
      .set({ pfStatus: 'MEMBER' }).where(eq(employee.id, priya.id)));

    await service.update(actorIn(acme, HR), priya.id, { phone: '+91 90000 00003' });

    expect((await reload(priya)).pfStatus).toBe('MEMBER');
    expect((await eventsFor(priya)).map((e) => e.type)).toEqual(['JOIN']);
  });

  it('a join-date correction appends a new JOIN; the original stays', async () => {
    const priya = await hire(acme);

    await service.update(actorIn(acme, HR), priya.id, { joinDate: '2026-07-10' });

    expect((await reload(priya)).joinDate).toBe('2026-07-10');
    const joins = (await eventsFor(priya)).filter((e) => e.type === 'JOIN');
    expect(joins.map((e) => e.effectiveDate)).toEqual(['2026-07-01', '2026-07-10']);
  });

  it('locks them once the employee has been through a finalised payroll run', async () => {
    const priya = await hire(acme);
    vi.spyOn(
      EmployeeService.prototype as unknown as { hasFinalisedPayroll(): Promise<boolean> },
      'hasFinalisedPayroll',
    ).mockResolvedValue(true);

    expect(await blamedFields(
      service.update(actorIn(acme, HR), priya.id, { joinDate: '2026-07-10' }),
    )).toEqual(['joinDate']);
    expect(await blamedFields(
      service.update(actorIn(acme, HR), priya.id, { uan: '100200300400' }),
    )).toEqual(['uan']);

    const after = await reload(priya);
    expect(after.pfStatus).toBe('EXCLUDED');
    expect(after.uan).toBeNull();

    // Everything that is not a hire fact is still correctable.
    await service.update(actorIn(acme, HR), priya.id, { firstName: 'Pria' });
    expect((await reload(priya)).firstName).toBe('Pria');
  });
});

describeIfDb('changing bank details', () => {
  it('stores the account encrypted and keeps the number out of the audit log', async () => {
    const priya = await hire(acme);
    const payroll = actorIn(acme, ['employee.view', 'employee.view.all', 'employee.bank.edit']);

    await service.updateBank(payroll, priya.id, {
      bankAccount: '501002003004', bankIfsc: 'HDFC0001234',
    });

    const after = await reload(priya);
    expect(after.bankAccountLast4).toBe('3004');
    expect(pii.decrypt(after.bankAccountEncrypted!)).toBe('501002003004');
    expect(after.bankIfsc).toBe('HDFC0001234');

    const [entry] = await auditFor(priya, 'UPDATE_BANK');
    expect(JSON.stringify(entry)).not.toContain('501002003004');
    expect(entry!.after).toMatchObject({ bankAccount: '[redacted]', bankIfsc: 'HDFC0001234' });
  });
});

/**
 * Two-tier deletion (D-19). Never paid: the row and its history go — the typo,
 * the duplicate import. Paid: the person is anonymised and the record stays,
 * because statutory retention (NFR-08) outlasts the erasure right.
 */
describeIfDb('deleting an employee', () => {
  const DELETER: Permission[] = [...HR, 'employee.delete'];

  it('hard-deletes someone never paid, history and all, and keeps only the code in the audit log', async () => {
    const typo = await hire(acme, { firstName: 'Pirya' });

    expect(await service.remove(actorIn(acme, DELETER), typo.id)).toEqual({ deleted: 'HARD' });

    const gone = await withTenant(db, acme, (tx) => tx.select().from(employee).where(eq(employee.id, typo.id)));
    expect(gone).toEqual([]);
    expect(await eventsFor(typo)).toEqual([]);

    // The audit log outlives the row by years. A name in it would undo the erasure.
    const [entry] = await auditFor(typo, 'DELETE');
    expect(entry!.before).toEqual({ empCode: typo.empCode });
    expect(JSON.stringify(entry)).not.toContain('Pirya');
  });

  it('anonymises someone who has been paid, keeping what the statutory records reconcile on', async () => {
    const paid = await hire(acme, { uan: '100200300401', phone: '9876543210', pan: 'ABCDE1234F' });
    await service.updateBank(actorIn(acme, ['employee.view', 'employee.view.all', 'employee.bank.edit']), paid.id, {
      bankAccount: '501002003004', bankIfsc: 'HDFC0001234',
    });
    vi.spyOn(
      EmployeeService.prototype as unknown as { hasFinalisedPayroll(): Promise<boolean> },
      'hasFinalisedPayroll',
    ).mockResolvedValue(true);

    expect(await service.remove(actorIn(acme, DELETER), paid.id)).toEqual({ deleted: 'ANONYMISED' });

    const after = await reload(paid);
    expect(after).toMatchObject({
      firstName: 'Deleted', lastName: 'Employee', phone: null, dateOfBirth: null,
      panEncrypted: null, panLast4: null, bankAccountEncrypted: null, bankAccountLast4: null,
      bankIfsc: null, bankName: null, customFields: {},
      // Kept: PF and ESI filings are reconciled on these.
      empCode: paid.empCode, uan: '100200300401', joinDate: paid.joinDate, pfStatus: paid.pfStatus,
    });
    expect(after.deletedAt).not.toBeNull();
    expect(after.anonymisedAt).not.toBeNull();
    expect(await eventsFor(paid)).toHaveLength(1);

    // Gone from every read, and cannot be deleted twice.
    await expect(service.findOne(actorIn(acme, HR), paid.id)).rejects.toThrow(NotFoundException);
    await expect(service.remove(actorIn(acme, DELETER), paid.id)).rejects.toThrow(NotFoundException);
  });

  it('lets go of their reports and of any login linked to them', async () => {
    const manager = await hire(acme);
    const report = await hire(acme);
    await service.update(actorIn(acme, HR), report.id, { managerId: manager.id });

    const [login] = await db.insert(user)
      .values({ email: `linked-${randomUUID().slice(0, 8)}@example.test`, passwordHash: 'never-used' })
      .returning({ id: user.id });
    await db.insert(userTenant).values({ userId: login!.id, tenantId: acme, employeeId: manager.id });

    try {
      await service.remove(actorIn(acme, DELETER), manager.id);

      // manager_id has no foreign key: left alone, it would point at nobody.
      expect((await reload(report)).managerId).toBeNull();
      const [membership] = await db.select().from(userTenant).where(eq(userTenant.userId, login!.id));
      expect(membership!.employeeId).toBeNull();
    } finally {
      await db.delete(user).where(eq(user.id, login!.id));
    }
  });

  it('cannot delete another company\'s employee, or one outside the deleter\'s scope', async () => {
    const theirs = await hire(globex);
    await expect(service.remove(actorIn(acme, DELETER), theirs.id)).rejects.toThrow(NotFoundException);

    const someone = await hire(acme);
    const teamOnly = actorIn(acme, ['employee.view', 'employee.delete'], randomUUID());
    await expect(service.remove(teamOnly, someone.id)).rejects.toThrow(NotFoundException);
    expect((await reload(someone)).deletedAt).toBeNull();
  });

  it('still refuses to delete an event directly: only a never-paid employee\'s own erasure may', async () => {
    const someone = await hire(acme);
    const [event] = await eventsFor(someone);

    await expect(withTenant(db, acme, async (tx) => {
      await tx.execute(sql`select set_config('app.erasing_employee', ${randomUUID()}, true)`);
      await tx.delete(employeeEvent).where(eq(employeeEvent.id, event!.id));
    })).rejects.toThrow();
    expect(await eventsFor(someone)).toHaveLength(1);
  });
});
