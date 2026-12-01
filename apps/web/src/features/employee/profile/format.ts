import { today } from '@/features/leave/format';
import type { BadgeProps } from '@/components/ui/badge';
import type { Employee } from '../api/employees';

export const fullName = (e: Pick<Employee, 'firstName' | 'lastName'>) => `${e.firstName} ${e.lastName ?? ''}`.trim();

export const STATUS: Record<string, { label: string; tone: NonNullable<BadgeProps['tone']> }> = {
  ONBOARDING: { label: 'Onboarding', tone: 'info' },
  ACTIVE: { label: 'Active', tone: 'success' },
  NOTICE: { label: 'On notice', tone: 'warning' },
  EXITED: { label: 'Exited', tone: 'neutral' },
};

export const EMPLOYMENT_TYPE: Record<string, string> = {
  FULL_TIME: 'Full time',
  PART_TIME: 'Part time',
  INTERN: 'Intern',
  CONTRACT: 'Contract',
};

const LONG_DATE = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** "1 Jul 2026". An IST calendar date, formatted at UTC midnight so it never shifts. */
export const longDate = (date: string) => LONG_DATE.format(new Date(`${date}T00:00:00Z`));

/** "2 years 3 months", "5 months", "Joins in 12 days", "Joined this month". Whole calendar months. */
export function tenure(joinDate: string, on = today()): string {
  if (joinDate > on) {
    const days = Math.round((Date.parse(`${joinDate}T00:00:00Z`) - Date.parse(`${on}T00:00:00Z`)) / 86_400_000);
    return days === 1 ? 'Joins tomorrow' : `Joins in ${days} days`;
  }
  const [jy, jm, jd] = joinDate.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = on.split('-').map(Number) as [number, number, number];
  const months = (ty - jy) * 12 + (tm - jm) - (td < jd ? 1 : 0);
  if (months < 1) return 'Joined this month';
  const years = Math.floor(months / 12);
  const rest = months % 12;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return [years > 0 && plural(years, 'year'), rest > 0 && plural(rest, 'month')].filter(Boolean).join(' ');
}
