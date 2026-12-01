import type { AttendanceDay } from './api/attendance';
import { punchTime } from './format';

/** A day's punches in order, each with its direction where the source gave one. */
export function Punches({ punches }: { punches: AttendanceDay['punches'] }) {
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-1">
      {punches.map((p) => (
        <span key={p.id} className="tabular whitespace-nowrap">
          <span className="text-xs text-muted-foreground">{p.direction === 'IN' ? 'In' : p.direction === 'OUT' ? 'Out' : 'Punch'}</span>{' '}
          {punchTime(p.at)}
        </span>
      ))}
    </span>
  );
}
