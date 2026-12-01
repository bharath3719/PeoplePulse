import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AssignRosterInput, CreateShiftInput, DayStatus, HalfOutcome, PunchDirection, PunchInput,
  RegularizationDecisionInput, RegularizationStatus, RequestRegularizationInput, UpdateShiftInput,
} from '@peoplepulse/core';
import { api } from '@/lib/api';

/**
 * Times of day arrive as "HH:MM" in IST; punches as ISO instants, shown in IST
 * (format.ts). Which day a punch belongs to, and what a day came to, are the
 * server's answers. The page never works either out, so it cannot disagree
 * with what payroll will read.
 */

export interface ShiftRef {
  id: string;
  code: string;
  name: string;
  startTime: string;
  endTime: string;
  graceMinutes: number;
  fullDayMinutes: number;
  halfDayMinutes: number;
}

export interface Shift extends ShiftRef {
  crossesMidnight: boolean;
  lengthMinutes: number;
  isDefault: boolean;
  isActive: boolean;
}

export interface RosterEntry {
  id: string;
  effectiveFrom: string;
  shift: ShiftRef;
  weeklyOffDays: number[];
}

export interface Roster {
  employeeId: string;
  today: string;
  current: { shift: ShiftRef | null; weeklyOffDays: number[]; from: 'ROSTER' | 'COMPANY' };
  entries: RosterEntry[];
  /** The server's answer. It checks again when you act on it. */
  canManage: boolean;
}

export interface Punch {
  id: string;
  at: string;
  direction: PunchDirection | null;
  source: 'WEB' | 'MOBILE' | 'BIOMETRIC' | 'IMPORT' | 'REGULARIZED';
}

export interface LeaveOnHalf {
  code: string;
  paid: boolean;
}

/** One attendance day: its facts, and what the server derived from them (TR-11). */
export interface AttendanceDay {
  date: string;
  shift: ShiftRef | null;
  weeklyOff: boolean;
  holiday: string | null;
  /** Approved leave on [morning, afternoon]. */
  leave: [LeaveOnHalf | null, LeaveOnHalf | null];
  punches: Punch[];

  status: DayStatus;
  halves: [HalfOutcome, HalfOutcome] | null;
  firstIn: string | null;
  lastOut: string | null;
  workMinutes: number;
  lateMinutes: number;
  earlyMinutes: number;
  /** Hundredths of a day. */
  payable: number;
  lop: number;
  /** A correction waiting for a decision; nothing is counted from it until it is approved. */
  pendingCorrection: { id: string; inAt: string | null; outAt: string | null } | null;
}

export interface PunchStatus {
  today: AttendanceDay;
  next: PunchDirection;
}

// --- Shifts ------------------------------------------------------------------

export function useShifts() {
  return useQuery({ queryKey: ['attendance', 'shifts'], queryFn: () => api.get<Shift[]>('/attendance/shifts') });
}

/**
 * A shift, a roster or a punch can each change what another card shows — a
 * shift's new hours, someone's weekly off — so every change refreshes
 * everything under 'attendance' rather than guessing which part. Leave too: a
 * roster's weekly offs are the days leave does not count.
 */
function useAttendanceMutation<TInput, TResult>(fn: (input: TInput) => Promise<TResult>, alsoLeave = false) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['attendance'] });
      if (alsoLeave) void qc.invalidateQueries({ queryKey: ['leave'] });
    },
  });
}

export const useCreateShift = () =>
  useAttendanceMutation((input: CreateShiftInput) => api.post<Shift>('/attendance/shifts', input));

export const useUpdateShift = (id: string) =>
  useAttendanceMutation((input: UpdateShiftInput) => api.patch<Shift>(`/attendance/shifts/${id}`, input));

export const useMakeDefaultShift = () =>
  useAttendanceMutation((id: string) => api.post<Shift>(`/attendance/shifts/${id}/default`));

// --- Rosters -----------------------------------------------------------------

export function useRoster(employeeId: string) {
  return useQuery({
    queryKey: ['attendance', 'roster', employeeId],
    queryFn: () => api.get<Roster>(`/attendance/employees/${employeeId}/roster`),
    retry: false,
  });
}

export const useAssignRoster = () =>
  useAttendanceMutation((input: AssignRosterInput) => api.post<RosterEntry>('/attendance/roster', input), true);

export const useRemoveRosterEntry = () =>
  useAttendanceMutation((id: string) => api.delete<void>(`/attendance/roster/${id}`), true);

// --- Punches -----------------------------------------------------------------

export function usePunchStatus(enabled = true) {
  return useQuery({
    queryKey: ['attendance', 'me'],
    queryFn: () => api.get<PunchStatus>('/attendance/me'),
    enabled,
    // The button must not offer "Punch in" to someone who punched in from
    // another tab an hour ago.
    refetchOnWindowFocus: true,
  });
}

/**
 * Refreshes on failure too: a refusal ("already punched in") means the card was
 * stale — another tab, another device — and the fresh status flips the button.
 */
export function usePunch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PunchInput) => api.post<PunchStatus>('/attendance/punches', input),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['attendance'] }),
  });
}

// --- Missed-punch corrections (ATT-05) ---------------------------------------

export interface Correction {
  id: string;
  employee: { id: string; empCode: string; name: string };
  date: string;
  inAt: string | null;
  outAt: string | null;
  reason: string;
  status: RegularizationStatus;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string;
  canDecide: boolean;
  canCancel: boolean;
}

export function useCorrections(status?: RegularizationStatus, enabled = true) {
  return useQuery({
    queryKey: ['attendance', 'corrections', status ?? 'all'],
    queryFn: () => api.get<Correction[]>(`/attendance/regularizations${status ? `?status=${status}` : ''}`),
    enabled,
  });
}

/** Corrections this user may decide now: the sidebar's count and the Approvals page's list. */
export function useCorrectionsToDecide(enabled: boolean) {
  return useQuery({
    queryKey: ['attendance', 'corrections', 'PENDING'],
    queryFn: () => api.get<Correction[]>('/attendance/regularizations?status=PENDING'),
    enabled,
    select: (rows) => rows.filter((r) => r.canDecide),
  });
}

export const useRequestCorrection = () =>
  useAttendanceMutation((input: RequestRegularizationInput) => api.post<Correction>('/attendance/regularizations', input));

export const useDecideCorrection = () =>
  useAttendanceMutation(({ id, ...input }: { id: string } & RegularizationDecisionInput) =>
    api.post<Correction>(`/attendance/regularizations/${id}/decision`, input));

export const useCancelCorrection = () =>
  useAttendanceMutation((id: string) => api.post<Correction>(`/attendance/regularizations/${id}/cancel`));

// --- The daily dashboard (ATT-08) --------------------------------------------

export interface DailyRow {
  employee: { id: string; empCode: string; name: string; department: string | null; designation: string | null };
  day: AttendanceDay;
  /** Due, past the shift's start and grace, no punch yet. Only ever true on an open day. */
  notInYet: boolean;
}

export interface DailyAttendance {
  date: string;
  asOf: string;
  people: DailyRow[];
}

/** One date across everyone this user may see. Today, by the server's clock, without a date. */
export function useDailyAttendance(date: string | null, enabled = true) {
  return useQuery({
    queryKey: ['attendance', 'daily', date ?? 'today'],
    queryFn: () => api.get<DailyAttendance>(`/attendance/daily${date ? `?date=${date}` : ''}`),
    enabled,
    // Today changes as people arrive.
    refetchOnWindowFocus: true,
    refetchInterval: date ? false : 5 * 60_000,
  });
}

export function useAttendanceDays(employeeId: string, from: string, to: string) {
  return useQuery({
    queryKey: ['attendance', 'days', employeeId, from, to],
    queryFn: () => api.get<AttendanceDay[]>(`/attendance/employees/${employeeId}/days?from=${from}&to=${to}`),
    retry: false,
  });
}
