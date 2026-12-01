import { Injectable, Inject, Optional, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull, type SQL } from 'drizzle-orm';
import {
  employee, punchEvent, regularizationRequest, withTenant,
  type Database, type Employee, type RegularizationRequest, type TenantDatabase,
} from '@peoplepulse/db';
import { addDays, istDate, parseClock, placeOnDay, type Actor } from '@peoplepulse/core';
import { DB } from '../../platform/database/database.module';
import { AuditService } from '../../platform/audit/audit.service';
import { validationFailed } from '../../platform/validation/zod.pipe';
import { mayDecideAttendance, ownEmployee, scheduleFor, shiftResolver, visibleEmployees } from './attendance-access';
import { CLOCK, type Clock } from './punch.service';
import type {
  ListRegularizationsInput, RegularizationDecisionInput, RegularizationView, RequestRegularizationInput,
} from './attendance.dto';

/**
 * Missed-punch requests (ATT-05): how a day with a forgotten punch is put right.
 *
 * The employee says when they came in or left, and why. Their manager, or
 * anyone with company-wide attendance and `attendance.approve`, accepts or
 * refuses. Accepting APPENDS punches, with source REGULARIZED and the request's
 * id. Nothing already punched is changed, since punches are evidence (ADR-009).
 * The day is derived from its punches each time it is read (ADR-010), so a
 * MISSED_PUNCH becomes PRESENT on its next read, with no recompute.
 */
@Injectable()
export class RegularizationService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditService,
    @Optional() @Inject(CLOCK) private readonly clock: Clock = () => new Date(),
  ) {}

  /**
   * Ask for your own day to be corrected. Each time is placed on the instant
   * filed under that day, by the same rule punches are filed by, so it can
   * never land somewhere else. A time that has not happened yet is refused: a
   * correction is of something that happened.
   */
  async request(actor: Actor, input: RequestRegularizationInput): Promise<RegularizationView> {
    return withTenant(this.db, actor.tenantId, async (tx) => {
      const me = await ownEmployee(tx, actor, { lock: true });
      const date = istDate(input.date);
      if (date < me.joinDate) throw validationFailed([{ field: 'date', message: `You joined on ${me.joinDate}` }]);
      if (me.exitDate && date > me.exitDate) throw validationFailed([{ field: 'date', message: `Your last working day was ${me.exitDate}` }]);

      const resolve = shiftResolver(await scheduleFor(tx, actor.tenantId, me.id, addDays(date, 1)));
      const now = this.clock();
      const problems: { field: string; message: string }[] = [];
      const place = (field: 'inTime' | 'outTime', time: string | undefined): Date | null => {
        if (!time) return null;
        const at = placeOnDay(date, parseClock(time), resolve);
        if (!at) problems.push({ field, message: 'That time belongs to another day’s shift' });
        else if (at > now) problems.push({ field, message: 'That time hasn’t come yet' });
        return at;
      };
      const inAt = place('inTime', input.inTime);
      const outAt = place('outTime', input.outTime);
      if (inAt && outAt && inAt >= outAt) problems.push({ field: 'outTime', message: 'Leaves before arriving' });
      if (problems.length > 0) throw validationFailed(problems);

      const [pending] = await tx.select({ id: regularizationRequest.id }).from(regularizationRequest).where(and(
        eq(regularizationRequest.employeeId, me.id),
        eq(regularizationRequest.attendanceDate, date),
        eq(regularizationRequest.status, 'PENDING'),
      ));
      if (pending) {
        throw new ConflictException({
          code: 'CORRECTION_PENDING',
          message: 'There is already a correction waiting for this day. Withdraw it first to ask again.',
        });
      }

      const [created] = await tx.insert(regularizationRequest).values({
        tenantId: actor.tenantId,
        employeeId: me.id,
        attendanceDate: date,
        inAt,
        outAt,
        reason: input.reason,
        createdBy: actor.userId,
      }).returning();

      await this.audit.record(tx, actor, {
        entity: 'regularization_request', entityId: created!.id, action: 'CREATE',
        after: { date, inAt: inAt?.toISOString() ?? null, outAt: outAt?.toISOString() ?? null, reason: input.reason },
      });
      return toView(actor, created!, me);
    });
  }

  /** Every correction the actor may see: their own, and their scope's. Each row says what they may do with it. */
  async list(actor: Actor, filter: ListRegularizationsInput): Promise<RegularizationView[]> {
    return withTenant(this.db, actor.tenantId, async (tx) => {
      const conditions: SQL[] = [isNull(employee.deletedAt)];
      const scoped = visibleEmployees(actor);
      if (scoped) conditions.push(scoped);
      if (filter.status) conditions.push(eq(regularizationRequest.status, filter.status));

      const rows = await tx.select({ request: regularizationRequest, employee })
        .from(regularizationRequest)
        .innerJoin(employee, eq(employee.id, regularizationRequest.employeeId))
        .where(and(...conditions))
        .orderBy(desc(regularizationRequest.attendanceDate), desc(regularizationRequest.createdAt))
        .limit(200);
      return rows.map((r) => toView(actor, r.request, r.employee));
    });
  }

  /**
   * Accept or refuse. Accepting writes the punches; the unique index means each
   * is written once even if two approvers press together, and the row lock on
   * the request means the second sees it decided.
   */
  async decide(actor: Actor, id: string, input: RegularizationDecisionInput): Promise<RegularizationView> {
    return withTenant(this.db, actor.tenantId, async (tx) => {
      const [found] = await tx.select({ employeeId: regularizationRequest.employeeId })
        .from(regularizationRequest).where(eq(regularizationRequest.id, id));
      if (!found) throw new NotFoundException('Correction not found');

      // The employee row first, as every change to one person's attendance or leave takes it.
      const [subject] = await tx.select().from(employee)
        .where(and(eq(employee.id, found.employeeId), isNull(employee.deletedAt))).for('no key update');
      if (!subject) throw new NotFoundException('Correction not found');
      if (subject.id === actor.employeeId) {
        throw new ForbiddenException({ code: 'OWN_CORRECTION', message: 'You cannot approve or reject a correction to your own attendance.' });
      }
      // Outside your team reads the same as not existing.
      if (!mayDecideAttendance(actor, subject)) throw new NotFoundException('Correction not found');

      const request = await lockRequest(tx, id);
      if (request.status !== 'PENDING') {
        throw new ConflictException({ code: 'ALREADY_DECIDED', message: `This correction has already been ${request.status.toLowerCase()}.` });
      }

      if (input.decision === 'APPROVE') {
        const punches = [
          ...(request.inAt ? [{ direction: 'IN' as const, punchedAt: request.inAt }] : []),
          ...(request.outAt ? [{ direction: 'OUT' as const, punchedAt: request.outAt }] : []),
        ];
        await tx.insert(punchEvent).values(punches.map((p) => ({
          tenantId: actor.tenantId,
          employeeId: subject.id,
          punchedAt: p.punchedAt,
          direction: p.direction,
          source: 'REGULARIZED' as const,
          regularizationId: request.id,
          createdBy: actor.userId,
        })));
      }

      const [updated] = await tx.update(regularizationRequest).set({
        status: input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
        decidedByUserId: actor.userId,
        decidedAt: new Date(),
        decisionNote: input.note || null,
        updatedAt: new Date(),
      }).where(eq(regularizationRequest.id, id)).returning();

      await this.audit.record(tx, actor, {
        entity: 'regularization_request', entityId: id, action: input.decision,
        before: { status: 'PENDING' }, after: { status: updated!.status, note: input.note },
      });
      return toView(actor, updated!, subject);
    });
  }

  /** Withdraw your own correction while it waits. Once accepted, its punches are evidence like any other. */
  async cancel(actor: Actor, id: string): Promise<RegularizationView> {
    return withTenant(this.db, actor.tenantId, async (tx) => {
      const me = await ownEmployee(tx, actor, { lock: true });
      const [found] = await tx.select({ id: regularizationRequest.id }).from(regularizationRequest)
        .where(and(eq(regularizationRequest.id, id), eq(regularizationRequest.employeeId, me.id)));
      if (!found) throw new NotFoundException('Correction not found');

      const request = await lockRequest(tx, id);
      if (request.status !== 'PENDING') {
        throw new ConflictException({ code: 'ALREADY_DECIDED', message: `This correction has already been ${request.status.toLowerCase()}.` });
      }
      const [updated] = await tx.update(regularizationRequest).set({ status: 'CANCELLED', updatedAt: new Date() })
        .where(eq(regularizationRequest.id, id)).returning();

      await this.audit.record(tx, actor, {
        entity: 'regularization_request', entityId: id, action: 'CANCEL',
        before: { status: 'PENDING' }, after: { status: 'CANCELLED' },
      });
      return toView(actor, updated!, me);
    });
  }
}

async function lockRequest(tx: TenantDatabase, id: string): Promise<RegularizationRequest> {
  const [request] = await tx.select().from(regularizationRequest).where(eq(regularizationRequest.id, id)).for('update');
  if (!request) throw new NotFoundException('Correction not found');
  return request;
}

function toView(actor: Actor, row: RegularizationRequest, person: Employee): RegularizationView {
  const pending = row.status === 'PENDING';
  return {
    id: row.id,
    employee: { id: person.id, empCode: person.empCode, name: [person.firstName, person.lastName].filter(Boolean).join(' ') },
    date: row.attendanceDate,
    inAt: row.inAt?.toISOString() ?? null,
    outAt: row.outAt?.toISOString() ?? null,
    reason: row.reason,
    status: row.status,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decisionNote: row.decisionNote,
    createdAt: row.createdAt.toISOString(),
    canDecide: pending && mayDecideAttendance(actor, person),
    canCancel: pending && person.id === actor.employeeId,
  };
}
