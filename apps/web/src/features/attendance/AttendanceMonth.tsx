import { useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { formatDays, formatDuration, tallyDays, type DayStatus } from '@peoplepulse/core';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import {
  WEEK_MONDAY_FIRST, datesIn, dayOfMonth, leadingBlanks, monthLabel, monthOf, shiftMonth, trailingBlanks,
  type Month,
} from '@/lib/calendar';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDate, today } from '@/features/leave/format';
import { useAttendanceDays, type AttendanceDay, type Punch } from './api/attendance';
import { describeShift, punchTime } from './format';
import { CorrectDay } from './CorrectDay';
import { STATUS_LABEL, STATUS_SHORT, STATUS_TONE, describeLeave, describeTiming, explainDay } from './day-status';

/**
 * A month of someone's attendance as a calendar: what each day came to
 * (present, half, absent, leave, off), its first punch in and last punch out,
 * and lateness. Picking a day says why, and lists every punch on it.
 *
 * Every verdict is the server's (TR-11, ADR-010), derived from the punches,
 * roster, leave and holidays as they stand now. The page only shows it. A day
 * that can still take punches is not judged: today without a punch reads
 * "No punches yet", never "Absent".
 */
export function AttendanceMonth({ employeeId, canCorrect = false }: {
  employeeId: string;
  /** Your own calendar, with `attendance.regularize`: a past day offers to be put right (ATT-05). */
  canCorrect?: boolean;
}) {
  const t = today();
  const [month, setMonth] = useState<Month>(monthOf(t));
  const [picked, setPicked] = useState<string | null>(null);
  const dates = datesIn(month);
  const days = useAttendanceDays(employeeId, dates[0]!, dates[dates.length - 1]!);

  if (days.error) {
    return (
      <p className="text-sm text-muted-foreground">
        {days.error instanceof ApiError && days.error.status === 404 ? 'You can’t see this person’s attendance.' : days.error.message}
      </p>
    );
  }

  function go(to: Month) {
    setMonth(to);
    setPicked(null);
  }

  const byDate = new Map((days.data ?? []).map((d) => [d.date, d]));
  // So far: leave and holidays later in the month are known, but not yet had.
  const tally = tallyDays((days.data ?? []).filter((d) => d.date <= t));

  const lead = leadingBlanks(month);
  const trail = trailingBlanks(month);
  const cells = lead + dates.length + trail;
  // The container draws the outer edge; cells draw only the lines between them.
  const edges = (index: number) => cn((index + 1) % 7 === 0 && 'border-r-0', index >= cells - 7 && 'border-b-0');

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <Button variant="outline" size="icon-sm" aria-label="Previous month" onClick={() => go(shiftMonth(month, -1))}>
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button variant="outline" size="icon-sm" aria-label="Next month" onClick={() => go(shiftMonth(month, 1))} disabled={month >= monthOf(t)}>
            <ChevronRight className="h-4 w-4" />
          </Button>
          <h3 className="ml-2 text-sm font-semibold">{monthLabel(month)}</h3>
          {month !== monthOf(t) && (
            <Button variant="link" size="sm" onClick={() => go(monthOf(t))}>This month</Button>
          )}
        </div>
        {days.data && (
          <p className="figures text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{formatDays(tally.payable)}</span> payable days
            {tally.lop > 0 && <> · <span className="font-medium text-destructive">{formatDays(tally.lop)}</span> loss of pay</>}
            {month === monthOf(t) && ' so far'}
          </p>
        )}
      </div>

      {days.data && <MonthCounts counts={tally.byStatus} late={tally.late} />}

      <div className="overflow-hidden rounded-lg border">
        <div className="grid grid-cols-7 border-b bg-muted/40">
          {WEEK_MONDAY_FIRST.map((d) => (
            <div key={d} className="px-1 py-1.5 text-center text-xs font-medium text-muted-foreground">{d}</div>
          ))}
        </div>
        <div className="grid grid-cols-7">
          {Array.from({ length: lead }, (_, i) => (
            <div key={`b${i}`} className={cn('min-h-[76px] border-b border-r bg-muted/20', edges(i))} />
          ))}
          {dates.map((date, i) => (
            <DayCell
              key={date}
              date={date}
              day={byDate.get(date)}
              isToday={date === t}
              future={date > t}
              loading={days.isLoading}
              selected={picked === date}
              onPick={() => setPicked(picked === date ? null : date)}
              className={edges(lead + i)}
            />
          ))}
          {Array.from({ length: trail }, (_, i) => (
            <div key={`a${i}`} className={cn('min-h-[76px] border-b border-r bg-muted/20', edges(lead + dates.length + i))} />
          ))}
        </div>
      </div>

      {picked ? (
        <DayDetail date={picked} day={byDate.get(picked)} isToday={picked === t} future={picked > t} canCorrect={canCorrect} />
      ) : (
        <p className="text-xs text-muted-foreground">Pick a day to see why it counts as it does, and each punch.</p>
      )}

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <Legend className="bg-success/15 ring-success/30">Present</Legend>
        <Legend className="bg-warning/15 ring-warning/30">Half day or missed punch</Legend>
        <Legend className="bg-destructive/10 ring-destructive/30">Absent</Legend>
        <Legend className="bg-primary/15 ring-primary/30">On leave</Legend>
        <Legend className="bg-info/15 ring-info/30">Holiday</Legend>
        <Legend className="bg-muted ring-border">Weekly off</Legend>
      </div>
    </div>
  );
}

/** The month's days by what they came to, the ones that happened at all. */
function MonthCounts({ counts, late }: { counts: Readonly<Record<DayStatus, number>>; late: number }) {
  const shown: [string, number, string][] = [
    [STATUS_LABEL.PRESENT, counts.PRESENT, 'text-success'],
    [STATUS_LABEL.HALF_DAY, counts.HALF_DAY, 'text-warning'],
    [STATUS_LABEL.ABSENT, counts.ABSENT, 'text-destructive'],
    [STATUS_LABEL.MISSED_PUNCH, counts.MISSED_PUNCH, 'text-warning'],
    [STATUS_LABEL.ON_LEAVE, counts.ON_LEAVE, 'text-brand-soft-foreground'],
    ['Late', late, 'text-warning'],
  ];
  return (
    <dl className="figures flex flex-wrap gap-x-5 gap-y-1 text-xs">
      {shown.filter(([label, n]) => n > 0 || label === STATUS_LABEL.PRESENT).map(([label, n, tone]) => (
        <div key={label} className="flex items-baseline gap-1.5">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className={cn('font-semibold', n > 0 ? tone : 'text-muted-foreground')}>{n}</dd>
        </div>
      ))}
    </dl>
  );
}

/** First punch in and last out, from the server's derivation (by time, not direction). */
function times(day: AttendanceDay | undefined): string | null {
  if (!day?.firstIn) return null;
  return `${punchTime(day.firstIn)}${day.lastOut ? ` – ${punchTime(day.lastOut)}` : ''}`;
}

/** The chip a day shows. A holiday shows its name; an open day shows nothing to judge. */
function chipOf(day: AttendanceDay | undefined): { text: string; short: string; tone: string } | null {
  if (!day || day.status === 'OPEN' || day.status === 'NOT_EMPLOYED') return null;
  if (day.status === 'HOLIDAY') return { text: day.holiday ?? STATUS_LABEL.HOLIDAY, short: 'H', tone: STATUS_TONE.HOLIDAY };
  if (day.status === 'WEEKLY_OFF') return { text: 'Off', short: 'Off', tone: STATUS_TONE.WEEKLY_OFF };
  if (day.status === 'ON_LEAVE') {
    const leave = describeLeave(day) ?? '';
    return { text: `Leave · ${leave}`, short: day.leave[0]?.code ?? STATUS_SHORT.ON_LEAVE, tone: STATUS_TONE.ON_LEAVE };
  }
  return { text: STATUS_LABEL[day.status], short: STATUS_SHORT[day.status], tone: STATUS_TONE[day.status] };
}

/** What the day says in words: a screen reader's label for the cell. */
function describeCell(day: AttendanceDay | undefined, isToday: boolean): string[] {
  if (!day) return [];
  const parts: string[] = [];
  if (day.status === 'OPEN') {
    if (day.punches.length === 0 && !describeLeave(day)) parts.push(isToday ? 'No punches yet' : 'Still to come');
  } else {
    parts.push(day.status === 'HOLIDAY' && day.holiday ? `Holiday: ${day.holiday}` : STATUS_LABEL[day.status]);
  }
  const leave = describeLeave(day);
  if (leave && day.status !== 'ON_LEAVE') parts.push(`${leave} leave`);
  const span = times(day);
  if (span) parts.push(span);
  parts.push(...describeTiming(day));
  return parts;
}

function DayCell({
  date, day, isToday, future, loading, selected, onPick, className,
}: {
  date: string;
  day: AttendanceDay | undefined;
  isToday: boolean;
  future: boolean;
  loading: boolean;
  selected: boolean;
  onPick: () => void;
  className?: string;
}) {
  const chip = chipOf(day);
  const span = times(day);
  // Half a day's leave beside a working half. Both halves would be ON_LEAVE;
  // leave under a holiday or weekly off is not shown, as it is not counted.
  const halfLeave = day && day.status !== 'ON_LEAVE' && day.status !== 'HOLIDAY' && day.status !== 'WEEKLY_OFF'
    ? (day.leave[0] ?? day.leave[1])?.code ?? null
    : null;
  const waiting = day?.status === 'OPEN' && day.punches.length === 0 && !halfLeave;

  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={selected}
      aria-label={[formatDate(date), ...describeCell(day, isToday)].join(', ')}
      className={cn(
        'min-h-[76px] min-w-0 border-b border-r p-1 text-left align-top text-xs transition-colors sm:p-1.5',
        'hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        day?.status === 'WEEKLY_OFF' && 'bg-muted/50',
        day?.status === 'HOLIDAY' && 'bg-info/5',
        day?.status === 'NOT_EMPLOYED' && 'bg-muted/20',
        selected && 'bg-accent ring-2 ring-inset ring-primary/60',
        className,
      )}
    >
      <span
        className={cn(
          'figures inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1 font-medium',
          isToday ? 'bg-primary text-primary-foreground' : future ? 'text-muted-foreground/60' : 'text-muted-foreground',
        )}
      >
        {dayOfMonth(date)}
      </span>
      {loading ? (
        <Skeleton className="mt-1.5 h-4 w-full" />
      ) : (
        <>
          {/* Wide enough for words. */}
          <span className="mt-1 hidden space-y-0.5 sm:block">
            {chip && <Chip className={chip.tone} title={chip.text}>{chip.text}</Chip>}
            {halfLeave && <span className="block truncate text-brand-soft-foreground">½ {halfLeave}</span>}
            {span && <span className="figures block font-medium text-foreground/80">{span}</span>}
            {day && day.lateMinutes > 0 && <span className="figures block text-warning">Late {formatDuration(day.lateMinutes)}</span>}
            {day?.pendingCorrection && <span className="block truncate text-muted-foreground">Correction asked</span>}
            {waiting && isToday && <span className="block text-muted-foreground/70">No punches yet</span>}
          </span>
          {/* A seventh of a phone: a letter for the day, its first punch. Picking the day says the rest. */}
          <span className="mt-0.5 block space-y-0.5 text-[10px] leading-tight sm:hidden">
            {chip && <span className={cn('inline-block rounded px-1 font-semibold', chip.tone)}>{chip.short}</span>}
            {day?.firstIn && <span className="figures block font-medium">{punchTime(day.firstIn)}</span>}
            {day && day.lateMinutes > 0 && <span className="block h-1.5 w-1.5 rounded-full bg-warning" aria-hidden />}
          </span>
        </>
      )}
    </button>
  );
}

const SOURCE: Record<Punch['source'], string> = {
  WEB: 'web',
  MOBILE: 'mobile',
  BIOMETRIC: 'device',
  IMPORT: 'imported',
  REGULARIZED: 'corrected',
};

function DayDetail({
  date, day, isToday, future, canCorrect,
}: {
  date: string;
  day: AttendanceDay | undefined;
  isToday: boolean;
  future: boolean;
  canCorrect: boolean;
}) {
  const chip = chipOf(day);
  const why = day ? explainDay(day) : null;
  const timing = day ? describeTiming(day) : [];
  const waiting = day?.status === 'OPEN' && day.punches.length === 0;

  return (
    <div className="space-y-1 rounded-md border bg-muted/30 px-3 py-2 text-sm" aria-live="polite">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <p className="flex items-center gap-2 font-medium">
          {formatDate(date)}
          {chip && <span className={cn('rounded px-1.5 py-0.5 text-xs font-medium', chip.tone)}>{day!.status === 'HOLIDAY' ? 'Holiday' : chip.text}</span>}
          {day && day.payable > 0 && day.payable < 100 && <span className="figures text-xs text-muted-foreground">½ day paid</span>}
        </p>
        {day?.shift && <p className="text-xs text-muted-foreground">{describeShift(day.shift)}</p>}
      </div>
      {day?.status === 'HOLIDAY' && day.holiday && <p className="text-muted-foreground">{day.holiday}</p>}
      {why && <p className="text-muted-foreground">{why}</p>}
      {waiting && <p className="text-muted-foreground">{isToday ? 'No punches yet.' : future ? 'Still to come.' : 'Not over yet.'}</p>}
      {day?.status === 'NOT_EMPLOYED' && <p className="text-muted-foreground">Not employed on this day.</p>}
      {timing.length > 0 && <p className="figures text-warning">{timing.join(' · ')}</p>}
      {day && day.punches.length > 0 && (
        <ul className="figures flex flex-wrap gap-x-4 gap-y-1">
          {day.punches.map((p) => (
            <li key={p.id}>
              <span className="text-muted-foreground">{p.direction === 'OUT' ? 'Out' : p.direction === 'IN' ? 'In' : 'Punch'}</span>{' '}
              <span className="font-medium">{punchTime(p.at)}</span>{' '}
              <span className="text-xs text-muted-foreground">{SOURCE[p.source]}</span>
            </li>
          ))}
        </ul>
      )}
      {day && (day.pendingCorrection || (canCorrect && !future && day.status !== 'NOT_EMPLOYED')) && (
        <div className="pt-1">
          <CorrectDay key={date} day={day} mine={canCorrect} />
        </div>
      )}
    </div>
  );
}

function Chip({ className, title, children }: { className: string; title?: string; children: React.ReactNode }) {
  return <span title={title} className={cn('block truncate rounded px-1 py-0.5 font-medium', className)}>{children}</span>;
}

function Legend({ className, children }: { className: string; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={cn('h-2.5 w-2.5 rounded-sm ring-1', className)} />
      {children}
    </span>
  );
}
