import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { addDays, formatDuration, istDate } from '@peoplepulse/core';
import { ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Avatar } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDate, today } from '@/features/leave/format';
import { useDailyAttendance, type DailyRow } from './api/attendance';
import { DAILY_FILTERS, countBy, filterLabel, matches, type DailyFilter } from './daily';
import { STATUS_LABEL, STATUS_TONE, describeLeave } from './day-status';
import { describeShift, punchTime } from './format';

/**
 * The daily attendance dashboard (ATT-08): one date, everyone this user may
 * see (their team, or the company), and what each person's day came to. Today
 * by default, refreshed as people arrive.
 *
 * Every status is the server's, derived exactly as each person's own calendar
 * derives it (ADR-010). While today is still going, nobody is "absent": they
 * are in, not in yet (past their shift's start and grace), or not due yet.
 *
 * The date and the filter live in the URL, so a link or Back lands on the same
 * view.
 */
export function DailyAttendance() {
  const [params, setParams] = useSearchParams();
  const t = today();
  const date = params.get('date');
  const show = DAILY_FILTERS.find((f) => f === params.get('show')) ?? null;
  const [search, setSearch] = useState('');
  const board = useDailyAttendance(date && date !== t ? date : null);

  const shown = board.data?.date ?? date ?? t;
  const isToday = shown === t;

  function update(next: { date?: string | null; show?: DailyFilter | null }) {
    const p = new URLSearchParams(params);
    if (next.date !== undefined) {
      if (next.date && next.date !== t) p.set('date', next.date);
      else p.delete('date');
    }
    if (next.show !== undefined) {
      if (next.show) p.set('show', next.show);
      else p.delete('show');
    }
    setParams(p, { replace: true });
  }

  const rows = board.data?.people ?? [];
  const counts = useMemo(() => countBy(rows), [rows]);
  const needle = search.trim().toLowerCase();
  const visible = rows.filter((r) =>
    (!show || matches(show, r))
    && (!needle || r.employee.name.toLowerCase().includes(needle) || r.employee.empCode.toLowerCase().includes(needle)));

  // The tiles a day calls for: "not in yet" and "later shift" only mean
  // something while it is going, "absent" only once it is over.
  const tiles = DAILY_FILTERS.filter((f) => {
    if (f === 'present' || f === 'late' || f === 'leave') return true;
    if (f === 'notIn') return isToday;
    if (f === 'absent') return !isToday || counts.absent > 0;
    return counts[f] > 0;
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Daily attendance"
        description={
          isToday && board.data
            ? `Today, ${formatDate(shown)} · as of ${punchTime(board.data.asOf)}`
            : formatDate(shown)
        }
        actions={
          <div className="flex items-center gap-1">
            <Button variant="outline" size="icon-sm" aria-label="Previous day" onClick={() => update({ date: addDays(istDate(shown), -1) })}>
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Input
              type="date"
              aria-label="Date"
              className="h-8 w-[9.5rem]"
              value={shown}
              max={t}
              onChange={(e) => e.target.value && update({ date: e.target.value })}
            />
            <Button variant="outline" size="icon-sm" aria-label="Next day" disabled={shown >= t} onClick={() => update({ date: addDays(istDate(shown), 1) })}>
              <ChevronRight className="h-4 w-4" />
            </Button>
            {!isToday && <Button variant="link" size="sm" onClick={() => update({ date: null })}>Today</Button>}
          </div>
        }
      />

      {board.error ? (
        <p className="text-sm text-destructive">{board.error instanceof ApiError ? board.error.message : 'Could not load attendance.'}</p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {tiles.map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={show === f}
                onClick={() => update({ show: show === f ? null : f })}
                className={cn(
                  'rounded-lg border bg-card px-3 py-2.5 text-left transition-colors hover:bg-accent/50',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  show === f && 'border-primary/60 bg-accent ring-1 ring-primary/40',
                )}
              >
                <span className="block text-xs text-muted-foreground">{filterLabel(f, isToday)}</span>
                {board.isLoading
                  ? <Skeleton className="mt-1 h-6 w-10" />
                  : <span className={cn('figures block text-xl font-semibold', counts[f] > 0 ? TILE_TONE[f] : 'text-muted-foreground')}>{counts[f]}</span>}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-full max-w-sm">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by name or code…" className="pl-9" />
            </div>
            <p className="text-xs text-muted-foreground">
              {show ? `${filterLabel(show, isToday)}: ` : ''}{visible.length} of {rows.length} people
              {show && <Button variant="link" size="sm" className="h-auto px-1" onClick={() => update({ show: null })}>Show everyone</Button>}
            </p>
          </div>

          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead className="border-b bg-muted/50">
                <tr>
                  {['Person', 'Shift', 'In', 'Out', 'Worked', 'Status'].map((h) => (
                    <th key={h} className="whitespace-nowrap px-4 py-2.5 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {board.isLoading && (
                  <tr><td colSpan={6} className="px-4 py-12 text-center text-muted-foreground">Loading…</td></tr>
                )}
                {!board.isLoading && visible.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-4 py-12 text-center text-muted-foreground">
                      {rows.length === 0 ? 'Nobody to show for this day.' : 'Nobody matches.'}
                    </td>
                  </tr>
                )}
                {visible.map((row) => <Row key={row.employee.id} row={row} />)}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

const TILE_TONE: Record<DailyFilter, string> = {
  present: 'text-success',
  late: 'text-warning',
  notIn: 'text-destructive',
  later: 'text-foreground',
  half: 'text-warning',
  missed: 'text-warning',
  absent: 'text-destructive',
  leave: 'text-brand-soft-foreground',
  off: 'text-foreground',
};

/** The status chip for a row: the day's verdict, or for an open day, where the person is right now. */
function statusOf(row: DailyRow): { text: string; tone: string } {
  const { day } = row;
  if (day.status === 'OPEN') {
    if (day.punches.length > 0) return { text: 'In', tone: STATUS_TONE.PRESENT };
    if (row.notInYet) return { text: 'Not in yet', tone: STATUS_TONE.ABSENT };
    if (day.leave[0]) return { text: `Leave · ${describeLeave(day)}`, tone: STATUS_TONE.ON_LEAVE };
    return { text: 'Not due yet', tone: STATUS_TONE.OPEN };
  }
  if (day.status === 'ON_LEAVE') return { text: `Leave · ${describeLeave(day)}`, tone: STATUS_TONE.ON_LEAVE };
  if (day.status === 'HOLIDAY') return { text: day.holiday ?? STATUS_LABEL.HOLIDAY, tone: STATUS_TONE.HOLIDAY };
  return { text: STATUS_LABEL[day.status], tone: STATUS_TONE[day.status] };
}

function Row({ row }: { row: DailyRow }) {
  const { employee, day } = row;
  const status = statusOf(row);
  const halfLeave = day.status !== 'ON_LEAVE' && day.status !== 'OPEN' && (day.leave[0] || day.leave[1]) ? describeLeave(day) : null;
  const sub = [employee.designation, employee.department].filter(Boolean).join(' · ');

  return (
    <tr className="border-b align-top last:border-0 hover:bg-muted/40">
      <td className="px-4 py-3">
        <Link to={`/employees/${employee.id}?tab=attendance`} className="flex min-w-[12rem] items-center gap-3 hover:underline">
          <Avatar name={employee.name} />
          <span className="min-w-0">
            <span className="block truncate font-medium">{employee.name}</span>
            <span className="block truncate text-xs text-muted-foreground">
              <span className="tabular">{employee.empCode}</span>{sub && ` · ${sub}`}
            </span>
          </span>
        </Link>
      </td>
      <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{day.shift ? describeShift(day.shift) : '—'}</td>
      <td className="figures whitespace-nowrap px-4 py-3">{day.firstIn ? punchTime(day.firstIn) : '—'}</td>
      <td className="figures whitespace-nowrap px-4 py-3">{day.lastOut ? punchTime(day.lastOut) : '—'}</td>
      <td className="figures whitespace-nowrap px-4 py-3">{day.workMinutes > 0 ? formatDuration(day.workMinutes) : '—'}</td>
      <td className="px-4 py-3">
        <span className={cn('inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-medium', status.tone)}>{status.text}</span>
        {halfLeave && <span className="ml-2 whitespace-nowrap text-xs text-brand-soft-foreground">½ {halfLeave}</span>}
        {day.lateMinutes > 0 && <span className="figures block pt-0.5 text-xs text-warning">Late {formatDuration(day.lateMinutes)}</span>}
        {day.earlyMinutes > 0 && <span className="figures block pt-0.5 text-xs text-warning">Left {formatDuration(day.earlyMinutes)} early</span>}
      </td>
    </tr>
  );
}
