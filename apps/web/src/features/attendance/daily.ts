import type { DailyRow } from './api/attendance';

/**
 * Where each person sits on the daily board. Read from the server's verdict
 * (the day's status, and its `notInYet`), never worked out here: an open day
 * with a punch is "in", without one it is "not in yet" once the server says
 * the shift's grace has passed, and "not due yet" until then.
 */
export const DAILY_FILTERS = ['present', 'late', 'notIn', 'later', 'half', 'missed', 'absent', 'leave', 'off'] as const;
export type DailyFilter = (typeof DAILY_FILTERS)[number];

const MATCH: Record<DailyFilter, (row: DailyRow) => boolean> = {
  present: ({ day }) => day.status === 'PRESENT' || (day.status === 'OPEN' && day.punches.length > 0),
  late: ({ day }) => day.lateMinutes > 0,
  notIn: (row) => row.notInYet,
  later: (row) => row.day.status === 'OPEN' && row.day.punches.length === 0 && !row.notInYet && row.day.leave[0] === null,
  half: ({ day }) => day.status === 'HALF_DAY',
  missed: ({ day }) => day.status === 'MISSED_PUNCH',
  absent: ({ day }) => day.status === 'ABSENT',
  // Leave for the whole day, or for the morning of a day that is still open.
  leave: ({ day }) => day.status === 'ON_LEAVE' || (day.status === 'OPEN' && day.punches.length === 0 && day.leave[0] !== null),
  off: ({ day }) => day.status === 'HOLIDAY' || day.status === 'WEEKLY_OFF',
};

export function matches(filter: DailyFilter, row: DailyRow): boolean {
  return MATCH[filter](row);
}

export function countBy(rows: readonly DailyRow[]): Record<DailyFilter, number> {
  return Object.fromEntries(DAILY_FILTERS.map((f) => [f, rows.filter((r) => MATCH[f](r)).length])) as Record<DailyFilter, number>;
}

/** What each filter is called. "In" while the day is still going; "Present" once it is over. */
export function filterLabel(filter: DailyFilter, isToday: boolean): string {
  switch (filter) {
    case 'present': return isToday ? 'In' : 'Present';
    case 'late': return 'Late';
    case 'notIn': return 'Not in yet';
    case 'later': return 'Not due yet';
    case 'half': return 'Half day';
    case 'missed': return 'Missed punch';
    case 'absent': return 'Absent';
    case 'leave': return 'On leave';
    case 'off': return 'Off';
  }
}
