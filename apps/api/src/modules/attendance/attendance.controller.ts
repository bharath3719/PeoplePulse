import { Controller, Get, Post, Delete, Param, Query, Req, HttpCode, ParseUUIDPipe } from '@nestjs/common';
import { RequirePermission } from '../../platform/rbac/require-permission.decorator';
import { actorOrThrow } from '../../platform/rbac/permission.guard';
import { ZodBody, ZodValidationPipe } from '../../platform/validation/zod.pipe';
import { PunchService } from './punch.service';
import { RosterService } from './roster.service';
import { DailyService } from './daily.service';
import { RegularizationService } from './regularization.service';
import {
  assignRosterSchema, dailyAttendanceSchema, listRegularizationsSchema, punchRangeSchema, punchSchema,
  regularizationDecisionSchema, requestRegularizationSchema,
  type AssignRosterInput, type DailyAttendanceInput, type ListRegularizationsInput, type PunchInput, type PunchRangeInput,
  type RegularizationDecisionInput, type RequestRegularizationInput,
} from './attendance.dto';
import type { AuthedRequest } from '../../platform/auth/authed-request';

/**
 * Punches and rosters (ATT-02, ATT-04).
 *
 * The per-employee reads carry no @RequirePermission, as leave's do not: whose
 * attendance a caller sees is a SCOPE — their own, their team's, everyone's —
 * resolved in the service from the three `attendance.view.*` permissions.
 * Outside it, an employee is a 404, the same as one in another company.
 */
@Controller('attendance')
export class AttendanceController {
  constructor(
    private readonly punches: PunchService,
    private readonly rosters: RosterService,
    private readonly dailyBoard: DailyService,
    private readonly corrections: RegularizationService,
  ) {}

  /** Your punch card: today's attendance day, and whether the next punch is in or out. */
  @Get('me')
  @RequirePermission('attendance.punch')
  status(@Req() req: AuthedRequest) {
    return this.punches.status(actorOrThrow(req));
  }

  /** Punch in or out, now, by the server's clock. Always for yourself. */
  @Post('punches')
  @RequirePermission('attendance.punch')
  punch(@Req() req: AuthedRequest, @ZodBody(punchSchema) input: PunchInput) {
    return this.punches.punch(actorOrThrow(req), input);
  }

  /**
   * One date across everyone the caller can see (ATT-08): today unless a date
   * is given. Scoped like every read here, so an employee sees only themselves.
   */
  @Get('daily')
  daily(@Req() req: AuthedRequest, @Query(new ZodValidationPipe(dailyAttendanceSchema)) input: DailyAttendanceInput) {
    return this.dailyBoard.board(actorOrThrow(req), input);
  }

  /** Corrections you may see: your own, and your scope's (ATT-05). */
  @Get('regularizations')
  regularizations(@Req() req: AuthedRequest, @Query(new ZodValidationPipe(listRegularizationsSchema)) filter: ListRegularizationsInput) {
    return this.corrections.list(actorOrThrow(req), filter);
  }

  /** Ask for a missed punch on your own day to be put right. */
  @Post('regularizations')
  @RequirePermission('attendance.regularize')
  requestCorrection(@Req() req: AuthedRequest, @ZodBody(requestRegularizationSchema) input: RequestRegularizationInput) {
    return this.corrections.request(actorOrThrow(req), input);
  }

  @Post('regularizations/:id/decision')
  @RequirePermission('attendance.approve')
  @HttpCode(200)
  decideCorrection(
    @Req() req: AuthedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @ZodBody(regularizationDecisionSchema) input: RegularizationDecisionInput,
  ) {
    return this.corrections.decide(actorOrThrow(req), id, input);
  }

  @Post('regularizations/:id/cancel')
  @RequirePermission('attendance.regularize')
  @HttpCode(200)
  cancelCorrection(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.corrections.cancel(actorOrThrow(req), id);
  }

  @Get('employees/:employeeId/days')
  days(
    @Req() req: AuthedRequest,
    @Param('employeeId', ParseUUIDPipe) employeeId: string,
    @Query(new ZodValidationPipe(punchRangeSchema)) range: PunchRangeInput,
  ) {
    return this.punches.days(actorOrThrow(req), employeeId, range);
  }

  @Get('employees/:employeeId/roster')
  roster(@Req() req: AuthedRequest, @Param('employeeId', ParseUUIDPipe) employeeId: string) {
    return this.rosters.forEmployee(actorOrThrow(req), employeeId);
  }

  @Post('roster')
  @RequirePermission('attendance.manage')
  assign(@Req() req: AuthedRequest, @ZodBody(assignRosterSchema) input: AssignRosterInput) {
    return this.rosters.assign(actorOrThrow(req), input);
  }

  @Delete('roster/:id')
  @RequirePermission('attendance.manage')
  @HttpCode(204)
  removeRosterEntry(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.rosters.remove(actorOrThrow(req), id);
  }
}
