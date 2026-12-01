import { useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import {
  WEEK_MONDAY_FIRST, datesBetween, datesIn, dayOfMonth, leadingBlanks, monthLabel, monthOf, shiftMonth, trailingBlanks,
  type Month,
} from '@/lib/calendar';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { usePermissions } from '@/features/auth/permissions';
import { useLeaveLedger } from '@/features/leave/api/leave';
import { formatDate, today } from '@/features/leave/format';
import { useAttendanceDays, type AttendanceDay, type Punch } from './api/attendance';
import { describeShift, punchTime } from './format';

/**
 * A month of someone's attendance as a calendar: each day's first punch in and
 * last punch out, their weekly offs and holidays, and approved leave. Picking a
 * day lists every punch on it.
 *
 * It labels, it does not judge. Whether a day is present, late, half or absent
 * is day derivation's to decide (TR-11, still to come in Slice 3), so a working
 * day without punches reads "No punches", never "Absent".
 */
export function AttendanceMonth({ employeeId }: { employeeId: string }) {
  const { canAny } = usePermissions();
  const t = today();
  const [month, setMonth] = useState<Month>(monthOf(t));
  const [picked, setPicked] = useState<string | null>(null);
  const dates = datesIn(month);
  const days = useAttendanceDays(employeeId, dates[0]!, dates[dates.length - 1]!);
  const leaveOn = useLeaveDays(employeeId, Number(month.slice(0, 4)), canAny(['leave.view.own', 'leave.view.team', 'leave.view.all']));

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
  const counts = { punched: 0, leave: 0, off: 0 };
  for (const date of dates) {
    const d = byDate.get(date);
    if (!d || date > t) continue;
    if (d.punches.length > 0) counts.punched++;
    else if (leaveOn.has(date) && !d.weeklyOff && !d.holiday) counts.leave++;
    else if (d.weeklyOff || d.holiday) counts.off++;
  }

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
        <p className="figures text-xs text-muted-foreground">
          {counts.punched} days with punches · {counts.leave} on leave · {counts.off} off
        </p>
      </div>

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
              leave={leaveOn.get(date)}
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
        <DayDetail date={picked} day={byDate.get(picked)} leave={leaveOn.get(picked)} isToday={picked === t} future={picked > t} />
      ) : (
        <p className="text-xs text-muted-foreground">Pick a day to see each punch.</p>
      )}

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <Legend className="bg-success/15 ring-success/30">Punched</Legend>
        <Legend className="bg-primary/15 ring-primary/30">On leave</Legend>
        <Legend className="bg-info/15 ring-info/30">Holiday</Legend>
        <Legend className="bg-muted ring-border">Weekly off</Legend>
      </div>
    </div>
  );
}

interface DayFacts {
  first: Punch | undefined;
  last: Punch | undefined;
  off: boolean;
  onLeave: boolean;
  missing: boolean;
}

/** What a day shows. Leave and weekly offs give way to a holiday, as they do when leave is counted. */
function factsOf(day: AttendanceDay | undefined, leave: string | undefined, future: boolean): DayFacts {
  const first = day?.punches.find((p) => p.direction !== 'OUT') ?? day?.punches[0];
  const last = [...(day?.punches ?? [])].reverse().find((p) => p.direction === 'OUT');
  const off = Boolean(day?.weeklyOff && !day.holiday);
  const onLeave = Boolean(leave && !day?.weeklyOff && !day?.holiday);
  const missing = Boolean(day && !first && !future && !off && !day.holiday && !onLeave);
  return { first, last: last !== first ? last : undefined, off, onLeave, missing };
}

/** What the day says in words: a screen reader's label for the cell, and the picked day's line. */
function describeDay(day: AttendanceDay | undefined, leave: string | undefined, facts: DayFacts, isToday: boolean): string[] {
  const parts: string[] = [];
  if (day?.holiday) parts.push(`Holiday: ${day.holiday}`);
  if (facts.off) parts.push('Weekly off');
  if (facts.onLeave) parts.push(`On leave (${leave})`);
  if (facts.missing) parts.push(isToday ? 'No punches yet' : 'No punches');
  return parts;
}

function DayCell({
  date, day, leave, isToday, future, loading, selected, onPick, className,
}: {
  date: string;
  day: AttendanceDay | undefined;
  leave: string | undefined;
  isToday: boolean;
  future: boolean;
  loading: boolean;
  selected: boolean;
  onPick: () => void;
  className?: string;
}) {
  const facts = factsOf(day, leave, future);
  const { first, last, off, onLeave, missing } = facts;
  const said = describeDay(day, leave, facts, isToday);
  if (first) said.push(`In ${punchTime(first.at)}${last ? `, out ${punchTime(last.at)}` : ''}`);

  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={selected}
      aria-label={[formatDate(date), ...said].join(', ')}
      className={cn(
        'min-h-[76px] min-w-0 border-b border-r p-1 text-left align-top text-xs transition-colors sm:p-1.5',
        'hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        off && 'bg-muted/50',
        day?.holiday && 'bg-info/5',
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
            {day?.holiday && <Chip className="bg-info/15 text-info" title={day.holiday}>{day.holiday}</Chip>}
            {off && <span className="block text-muted-foreground">Off</span>}
            {onLeave && <Chip className="bg-primary/15 text-brand-soft-foreground">Leave · {leave}</Chip>}
            {first && (
              <Chip className="figures bg-success/15 text-success">
                {punchTime(first.at)}
                {last ? ` – ${punchTime(last.at)}` : ''}
              </Chip>
            )}
            {missing && <span className="block text-muted-foreground/70">{isToday ? 'No punches yet' : 'No punches'}</span>}
          </span>
          {/* A seventh of a phone: times stacked, a holiday as a dot. Picking the day says the rest. */}
          <span className="mt-0.5 block space-y-0.5 text-[10px] leading-tight sm:hidden">
            {day?.holiday && <span className="ml-1 block h-1.5 w-1.5 rounded-full bg-info" aria-hidden />}
            {off && <span className="block text-muted-foreground">Off</span>}
            {onLeave && <span className="block truncate font-medium text-brand-soft-foreground">{leave}</span>}
            {first && (
              <span className="figures block font-medium text-success">
                {punchTime(first.at)}
                {last && <span className="block">{punchTime(last.at)}</span>}
              </span>
            )}
            {missing && <span className="block text-muted-foreground/70">–</span>}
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
};

function DayDetail({
  date, day, leave, isToday, future,
}: {
  date: string;
  day: AttendanceDay | undefined;
  leave: string | undefined;
  isToday: boolean;
  future: boolean;
}) {
  const facts = factsOf(day, leave, future);
  const status = describeDay(day, leave, facts, isToday);
  if (future && status.length === 0) status.push('Still to come');

  return (
    <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm" aria-live="polite">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <p className="font-medium">{formatDate(date)}</p>
        {day?.shift && <p className="text-xs text-muted-foreground">{describeShift(day.shift)}</p>}
      </div>
      {status.length > 0 && <p className="text-muted-foreground">{status.join(' · ')}</p>}
      {day && day.punches.length > 0 && (
        <ul className="figures mt-1 flex flex-wrap gap-x-4 gap-y-1">
          {day.punches.map((p) => (
            <li key={p.id}>
              <span className="text-muted-foreground">{p.direction === 'OUT' ? 'Out' : p.direction === 'IN' ? 'In' : 'Punch'}</span>{' '}
              <span className="font-medium">{punchTime(p.at)}</span>{' '}
              <span className="text-xs text-muted-foreground">{SOURCE[p.source]}</span>
            </li>
          ))}
        </ul>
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

/**
 * Approved leave by date, from the person's own ledger: every DEBIT names the
 * request it took days for, and a REVERSAL gives them back. The ledger is per
 * person, so it is complete where a company-wide request list would be capped.
 */
function useLeaveDays(employeeId: string, year: number, enabled: boolean): Map<string, string> {
  const ledger = useLeaveLedger(employeeId, year, enabled);
  const out = new Map<string, string>();
  const entries = ledger.data ?? [];
  const reversed = new Set(entries.filter((e) => e.kind === 'REVERSAL' && e.request).map((e) => e.request!.id));
  for (const e of entries) {
    if (e.kind !== 'DEBIT' || !e.request || reversed.has(e.request.id)) continue;
    for (const d of datesBetween(e.request.startDate, e.request.endDate)) out.set(d, e.leaveType.code);
  }
  return out;
}
