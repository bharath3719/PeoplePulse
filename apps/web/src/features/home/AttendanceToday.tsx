import { Link } from 'react-router-dom';
import { ClipboardList } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Avatar } from '@/components/ui/avatar';
import { useDailyAttendance } from '@/features/attendance/api/attendance';
import { countBy, filterLabel, matches, type DailyFilter } from '@/features/attendance/daily';
import { punchTime } from '@/features/attendance/format';
import { RowsSkeleton, Widget } from './Widget';

const SHOWN: { filter: DailyFilter; tone: string }[] = [
  { filter: 'present', tone: 'text-success' },
  { filter: 'late', tone: 'text-warning' },
  { filter: 'notIn', tone: 'text-destructive' },
  { filter: 'leave', tone: 'text-brand-soft-foreground' },
];

/**
 * Who is in today, for whoever can see a team's or the company's attendance:
 * the daily board (ATT-08) in four numbers, and the people not in yet by name.
 * Each number opens the board filtered to it.
 */
export function AttendanceToday() {
  const board = useDailyAttendance(null);
  const rows = board.data?.people ?? [];
  const counts = countBy(rows);
  const missing = rows.filter((r) => matches('notIn', r));

  return (
    <Widget title="Attendance today" icon={ClipboardList} link={{ to: '/attendance/daily', label: 'Board' }}>
      {board.isLoading ? (
        <RowsSkeleton rows={2} />
      ) : board.error ? (
        <p className="text-sm text-muted-foreground">Could not load today&apos;s attendance.</p>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-4 gap-2">
            {SHOWN.map(({ filter, tone }) => (
              <Link
                key={filter}
                to={`/attendance/daily?show=${filter}`}
                className="rounded-md px-1 py-1 text-center transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className={cn('figures block text-xl font-semibold', counts[filter] > 0 ? tone : 'text-muted-foreground')}>
                  {counts[filter]}
                </span>
                <span className="block text-[11px] leading-tight text-muted-foreground">{filterLabel(filter, true)}</span>
              </Link>
            ))}
          </div>
          {missing.length > 0 && (
            <div>
              <p className="mb-2 text-xs font-medium text-muted-foreground">Not in yet</p>
              <ul className="space-y-2">
                {missing.slice(0, 4).map((r) => (
                  <li key={r.employee.id} className="flex items-center gap-2">
                    <Avatar name={r.employee.name} size="xs" />
                    <Link to={`/employees/${r.employee.id}?tab=attendance`} className="min-w-0 flex-1 truncate text-sm hover:underline">
                      {r.employee.name}
                    </Link>
                    {r.day.shift && <span className="figures text-xs text-muted-foreground">due {r.day.shift.startTime}</span>}
                  </li>
                ))}
                {missing.length > 4 && <li className="text-xs text-muted-foreground">and {missing.length - 4} more</li>}
              </ul>
            </div>
          )}
          {board.data && <p className="text-[11px] text-muted-foreground">As of {punchTime(board.data.asOf)}</p>}
        </div>
      )}
    </Widget>
  );
}
