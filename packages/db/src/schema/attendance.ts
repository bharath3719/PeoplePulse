import {
  pgTable, uuid, text, boolean, date, smallint, timestamp, pgEnum, index, unique, uniqueIndex, check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { tenant } from './tenant';
import { employee } from './employee';

/**
 * Attendance (ATT). Three tables, all tenant-owned and under RLS.
 *
 * TIMES OF DAY ARE MINUTES PAST IST MIDNIGHT (0..1439), for the reason leave is
 * hundredths of a day: lateness and half days are arithmetic on them. See
 * packages/core/src/attendance/shift.ts. A PUNCH is an instant, stored in UTC
 * like every timestamp here, and given an attendance date only when it is read
 * — by the roster in force then — never stored with one that can go stale.
 */

/**
 * Where a punch came from (TR-10). WEB and REGULARIZED are written today; the
 * rest are named now so that a punch's provenance is never a guess when they
 * arrive.
 *
 *   WEB          the ESS portal, ATT-02 — time from the server's clock
 *   MOBILE       the app, ATT-01 — geo-fenced, maybe offline and synced later
 *   BIOMETRIC    a device push, ATT-03
 *   IMPORT       a CSV from a device that cannot push, ATT-03
 *   REGULARIZED  a missed punch supplied by an approved regularization
 *                request (ATT-05): its time was the employee's to state and an
 *                approver's to accept, and it names the request it came from
 */
export const punchSource = pgEnum('punch_source', ['WEB', 'MOBILE', 'BIOMETRIC', 'IMPORT', 'REGULARIZED']);
export const punchDirection = pgEnum('punch_direction', ['IN', 'OUT']);
export const regularizationStatus = pgEnum('regularization_status', ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);

/**
 * A shift (ATT-04): when someone is due at work. An end at or before the start
 * runs past midnight — that alone makes it a night shift.
 *
 * One shift per company may be the DEFAULT: it applies to anyone on a date no
 * roster entry covers. Signup seeds one (core attendance/defaults.ts).
 */
export const shift = pgTable('shift', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { onDelete: 'cascade' }),

  /** What rosters and reports show. Never edited once created. */
  code: text('code').notNull(),
  name: text('name').notNull(),
  startMinute: smallint('start_minute').notNull(),
  endMinute: smallint('end_minute').notNull(),
  /** How far an arrival or a departure may slip and still count as on time (ATT-06 builds on it). */
  graceMinutes: smallint('grace_minutes').notNull().default(15),
  /**
   * Day derivation (TR-11, core attendance/day.ts): worked minutes, first punch
   * to last, that make a full day, and a half. Per shift, because six hours is
   * most of a short shift and not much of a long one. Set from the shift's
   * length when it is created (core defaultDayThresholds) unless HR gives them.
   */
  fullDayMinutes: smallint('full_day_minutes').notNull(),
  halfDayMinutes: smallint('half_day_minutes').notNull(),

  isDefault: boolean('is_default').notNull().default(false),
  /** Inactive shifts take no new roster entries. Entries already made keep them. */
  isActive: boolean('is_active').notNull().default(true),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by'),
}, (t) => [
  unique('shift_tenant_code_uq').on(t.tenantId, t.code),
  index('shift_tenant_idx').on(t.tenantId),
  // At most one default per company, whatever the service does.
  uniqueIndex('shift_tenant_default_uq').on(t.tenantId).where(sql`is_default`),
  check('shift_minutes_ck', sql`${t.startMinute} between 0 and 1439 and ${t.endMinute} between 0 and 1439`),
  // Equal times leave no gap between one day's shift and the next, and the gap
  // is what decides which day a punch belongs to (attendanceDateOf).
  check('shift_not_empty_ck', sql`${t.startMinute} <> ${t.endMinute}`),
  check('shift_grace_ck', sql`${t.graceMinutes} between 0 and 120`),
  // A half day no longer than a full one, and a full day nobody could fail to
  // reach for want of hours in the shift.
  check('shift_day_thresholds_ck', sql`${t.halfDayMinutes} between 1 and ${t.fullDayMinutes} and ${t.fullDayMinutes} <= case
    when ${t.endMinute} > ${t.startMinute} then ${t.endMinute} - ${t.startMinute}
    else 1440 - ${t.startMinute} + ${t.endMinute} end`),
  check('shift_default_active_ck', sql`${t.isActive} or not ${t.isDefault}`),
]);

/**
 * A roster entry (ATT-04): from this date, this person works this shift with
 * these weekly offs — until their next entry starts. A timeline of changes with
 * no end dates, so entries can never overlap (core attendance/roster.ts).
 *
 * Not append-only: a roster is a plan, and a wrong one is corrected. Every
 * change is audited, and once a month is locked (ATT-09) the lock — not this
 * table — is what payroll reads.
 */
export const rosterAssignment = pgTable('roster_assignment', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { onDelete: 'cascade' }),
  employeeId: uuid('employee_id').notNull().references(() => employee.id, { onDelete: 'cascade' }),
  shiftId: uuid('shift_id').notNull().references(() => shift.id),

  effectiveFrom: date('effective_from').notNull(),
  /**
   * 0 = Sunday .. 6 = Saturday. Stated on every entry rather than inherited from
   * the company's setting, so that changing the office's weekly offs does not
   * quietly re-roster everyone who already has one.
   */
  weeklyOffDays: smallint('weekly_off_days').array().notNull(),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by'),
}, (t) => [
  unique('roster_assignment_employee_from_uq').on(t.employeeId, t.effectiveFrom),
  index('roster_assignment_tenant_idx').on(t.tenantId),
  index('roster_assignment_shift_idx').on(t.shiftId),
  check('roster_assignment_weekly_offs_ck', sql`cardinality(${t.weeklyOffDays}) <= 6`),
]);

/**
 * A request to put a missed punch right (ATT-05): "I came at 09:30 and forgot
 * to punch", or "I left at 18:30". The employee states the times; their manager,
 * or anyone with company-wide attendance and `attendance.approve`, accepts or
 * refuses. Approval APPENDS punches with source REGULARIZED that name this
 * request. Nothing already punched is changed, because punches are evidence.
 *
 * `attendance_date` is the day being corrected, and each time is placed so that
 * it is filed under that day (core placeOnDay): a night shift's 06:00 out lands
 * the morning after.
 */
export const regularizationRequest = pgTable('regularization_request', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { onDelete: 'cascade' }),
  employeeId: uuid('employee_id').notNull().references(() => employee.id, { onDelete: 'cascade' }),

  attendanceDate: date('attendance_date').notNull(),
  /** The missing arrival, the missing departure, or both. */
  inAt: timestamp('in_at', { withTimezone: true }),
  outAt: timestamp('out_at', { withTimezone: true }),
  reason: text('reason').notNull(),

  status: regularizationStatus('status').notNull().default('PENDING'),
  decidedByUserId: uuid('decided_by_user_id'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  decisionNote: text('decision_note'),

  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by'),
}, (t) => [
  index('regularization_request_tenant_idx').on(t.tenantId, t.status),
  index('regularization_request_employee_idx').on(t.employeeId, t.attendanceDate),
  // One open question per day: a second request waits for the first to be decided or withdrawn.
  uniqueIndex('regularization_request_pending_uq').on(t.employeeId, t.attendanceDate).where(sql`status = 'PENDING'`),
  check('regularization_request_times_ck', sql`${t.inAt} is not null or ${t.outAt} is not null`),
  check('regularization_request_order_ck', sql`${t.inAt} is null or ${t.outAt} is null or ${t.inAt} < ${t.outAt}`),
]);

/**
 * A punch (TR-10). APPEND-ONLY, like leave_txn: a punch is evidence of when
 * someone was at work, and evidence that can be edited is not evidence. A
 * missed or wrong punch is put right by a regularization request (ATT-05) on top
 * of it, never by changing it. The app role holds no UPDATE or DELETE grant, and
 * a trigger refuses both anyway (rls/policies.sql).
 *
 * No attendance date is stored: which day a punch belongs to depends on the
 * shifts either side of it (core attendanceDateOf), and a roster corrected
 * afterwards must move it.
 */
export const punchEvent = pgTable('punch_event', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenant.id, { onDelete: 'cascade' }),
  employeeId: uuid('employee_id').notNull().references(() => employee.id, { onDelete: 'cascade' }),

  /** When it happened. For WEB, the server's clock at the request; never the browser's. */
  punchedAt: timestamp('punched_at', { withTimezone: true }).notNull(),
  /**
   * What the person meant: in or out. Null where a source cannot say (some
   * biometric devices). Day derivation reads first in and last out by time, not
   * by this, so a device that guesses wrong cannot move anyone's hours.
   */
  direction: punchDirection('direction'),
  source: punchSource('source').notNull(),

  /** For a REGULARIZED punch: the approved request it came from. Its approver is `created_by`. */
  regularizationId: uuid('regularization_id').references(() => regularizationRequest.id, { onDelete: 'cascade' }),

  /** When the server received it — later than punched_at for a synced offline punch, or a regularized one. */
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: uuid('created_by'),
}, (t) => [
  index('punch_event_tenant_idx').on(t.tenantId),
  index('punch_event_employee_idx').on(t.employeeId, t.punchedAt),
  // An approval writes each of its punches once, whatever the service does.
  uniqueIndex('punch_event_regularization_uq').on(t.regularizationId, t.direction).where(sql`regularization_id is not null`),
  // As text: the enum value is added by the same migration, and Postgres will
  // not use a new enum value in the transaction that added it.
  check('punch_event_regularized_ck', sql`(${t.source}::text = 'REGULARIZED') = (${t.regularizationId} is not null)`),
]);

export type Shift = typeof shift.$inferSelect;
export type NewShift = typeof shift.$inferInsert;
export type RosterAssignment = typeof rosterAssignment.$inferSelect;
export type PunchEvent = typeof punchEvent.$inferSelect;
export type RegularizationRequest = typeof regularizationRequest.$inferSelect;
