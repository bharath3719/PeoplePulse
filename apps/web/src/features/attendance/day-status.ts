import { formatDuration, type DayStatus } from '@peoplepulse/core';
import type { AttendanceDay } from './api/attendance';

/**
 * How a day's status reads and looks. Every status has a word, and the colour
 * only repeats it, so the calendar reads the same to someone who cannot tell
 * green from orange.
 */
export const STATUS_LABEL: Record<DayStatus, string> = {
  PRESENT: 'Present',
  HALF_DAY: 'Half day',
  ABSENT: 'Absent',
  MISSED_PUNCH: 'Missed punch',
  ON_LEAVE: 'On leave',
  HOLIDAY: 'Holiday',
  WEEKLY_OFF: 'Weekly off',
  OPEN: 'Not over yet',
  NOT_EMPLOYED: 'Not employed',
};

/** A seventh of a phone's width: one or two letters. */
export const STATUS_SHORT: Record<DayStatus, string> = {
  PRESENT: 'P',
  HALF_DAY: '½',
  ABSENT: 'A',
  MISSED_PUNCH: 'MP',
  ON_LEAVE: 'L',
  HOLIDAY: 'H',
  WEEKLY_OFF: 'Off',
  OPEN: '',
  NOT_EMPLOYED: '',
};

/** Text and tint for a status chip. */
export const STATUS_TONE: Record<DayStatus, string> = {
  PRESENT: 'bg-success/15 text-success',
  HALF_DAY: 'bg-warning/15 text-warning',
  ABSENT: 'bg-destructive/10 text-destructive',
  MISSED_PUNCH: 'bg-warning/15 text-warning',
  ON_LEAVE: 'bg-primary/15 text-brand-soft-foreground',
  HOLIDAY: 'bg-info/15 text-info',
  WEEKLY_OFF: 'bg-muted text-muted-foreground',
  OPEN: 'bg-muted text-muted-foreground',
  NOT_EMPLOYED: 'bg-muted text-muted-foreground',
};

/** "CL", or "CL (morning)" for half a day of it, or "CL, SL" for one of each. */
export function describeLeave(day: Pick<AttendanceDay, 'leave'>): string | null {
  const [first, second] = day.leave;
  if (!first && !second) return null;
  if (first && second) return first.code === second.code ? first.code : `${first.code}, ${second.code}`;
  return first ? `${first.code} (morning)` : `${second!.code} (afternoon)`;
}

/**
 * Why the day came out as it did, in a sentence: the hours against the shift's
 * thresholds, the leave beside them. The page explains the server's answer; it
 * never makes its own.
 */
export function explainDay(day: AttendanceDay): string | null {
  const worked = day.workMinutes > 0 ? `${formatDuration(day.workMinutes)} worked` : null;
  const leave = describeLeave(day);
  const full = day.shift ? formatDuration(day.shift.fullDayMinutes) : null;
  const half = day.shift ? formatDuration(day.shift.halfDayMinutes) : null;

  switch (day.status) {
    case 'PRESENT':
      return [worked, leave && `${leave} leave`].filter(Boolean).join(' · ') || null;
    case 'HALF_DAY':
      return `${worked ?? 'Nothing worked'}${full ? `; a full day is ${full}` : ''}`;
    case 'ABSENT':
      if (day.punches.length > 1) return `Only ${formatDuration(day.workMinutes)} worked${half ? `; half a day is ${half}` : ''}`;
      return leave ? `${leave} leave, and no punches for the rest of the day` : 'No punches on a working day';
    case 'MISSED_PUNCH':
      return 'One punch only, so the hours can’t be known. Counted as absent until the missing punch is put right.';
    case 'ON_LEAVE':
      return day.leave.some((l) => l && !l.paid) ? `${leave}: unpaid` : leave;
    case 'HOLIDAY':
    case 'WEEKLY_OFF':
      return worked ? `${worked} on a day off` : null;
    case 'OPEN':
      return worked ?? (leave ? `${leave} leave` : null);
    case 'NOT_EMPLOYED':
      return null;
  }
}

/** "Late 22m", "Left 30m early" — the day's timing, where there is anything to say. */
export function describeTiming(day: Pick<AttendanceDay, 'lateMinutes' | 'earlyMinutes'>): string[] {
  const out: string[] = [];
  if (day.lateMinutes > 0) out.push(`Late ${formatDuration(day.lateMinutes)}`);
  if (day.earlyMinutes > 0) out.push(`Left ${formatDuration(day.earlyMinutes)} early`);
  return out;
}
