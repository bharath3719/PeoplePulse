import {
  CalendarCheck, CalendarPlus, CalendarX, Eye, History, Landmark, PencilLine, UserPlus, UserX, type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDate, showDays } from '@/features/leave/format';
import { useEmployeeActivity, type ActivityEntry } from '../api/employees';
import { Section } from './parts';

/**
 * What happened to this person's record and their leave, newest first, from
 * the audit log (`audit.view`). It names what changed, never the values:
 * sensitive ones are redacted at write time anyway, and "PAN corrected by
 * whom, when" is the question this answers.
 */
export function Activity({ employeeId }: { employeeId: string }) {
  const activity = useEmployeeActivity(employeeId, true);

  if (activity.isLoading) {
    return (
      <Section title="Activity">
        <div className="space-y-4">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-10 w-full" />)}
        </div>
      </Section>
    );
  }
  if (activity.error) return <p className="text-sm text-destructive">{activity.error.message}</p>;
  if (!activity.data?.length) {
    return (
      <Section title="Activity">
        <EmptyState icon={History} compact title="Nothing recorded yet" description="Changes to this record and to their leave will be listed here." />
      </Section>
    );
  }

  return (
    <Section title="Activity">
      <ol className="relative space-y-5 before:absolute before:bottom-2 before:left-[15px] before:top-2 before:w-px before:bg-border">
        {activity.data.map((entry) => <Line key={entry.id} entry={entry} />)}
      </ol>
      {activity.data.length >= 100 && (
        <p className="mt-4 text-xs text-muted-foreground">The latest 100 entries. The full history is in the audit log.</p>
      )}
    </Section>
  );
}

function Line({ entry }: { entry: ActivityEntry }) {
  const { icon: Icon, title, detail, tone } = describe(entry);
  return (
    <li className="relative flex gap-3">
      <span className={cn('relative z-10 flex h-8 w-8 shrink-0 items-center justify-center rounded-full ring-4 ring-card', TONES[tone])}>
        <Icon className="h-4 w-4" />
      </span>
      <div className="min-w-0 pt-1 text-sm">
        <p className="font-medium">{title}</p>
        {detail && <p className="break-words text-muted-foreground">{detail}</p>}
        <p className="mt-0.5 text-xs text-muted-foreground">
          {entry.actorEmail ?? 'PeoplePulse'} · <time dateTime={entry.at}>{WHEN.format(new Date(entry.at))}</time>
        </p>
      </div>
    </li>
  );
}

const WHEN = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Kolkata',
});

type Tone = 'neutral' | 'brand' | 'success' | 'warning' | 'danger';

const TONES: Record<Tone, string> = {
  neutral: 'bg-muted text-muted-foreground',
  brand: 'bg-brand-soft text-brand-soft-foreground',
  success: 'bg-success/15 text-success',
  warning: 'bg-warning/15 text-warning',
  danger: 'bg-destructive/15 text-destructive',
};

/** Field names as people say them. Anything not here is shown from its own name. */
const FIELDS: Record<string, string> = {
  firstName: 'first name',
  lastName: 'last name',
  dateOfBirth: 'date of birth',
  gender: 'gender',
  personalEmail: 'personal email',
  workEmail: 'work email',
  phone: 'phone',
  employmentType: 'employment type',
  locationId: 'location',
  departmentId: 'department',
  designationId: 'designation',
  gradeId: 'grade',
  managerId: 'manager',
  uan: 'UAN',
  esicNumber: 'ESIC number',
  pan: 'PAN',
  bankAccount: 'bank account',
  joinDate: 'join date',
  hasPriorPfMembership: 'earlier PF membership',
  pfJoiningWagePaise: 'PF wage at joining',
  pfStatus: 'PF status',
};

const fieldName = (key: string) => FIELDS[key] ?? key.replace(/([A-Z])/g, ' $1').toLowerCase();

/** "phone, department and PAN". */
function listOf(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const text = (v: unknown) => (typeof v === 'string' && v !== '[redacted]' ? v : null);

function describe(e: ActivityEntry): { icon: LucideIcon; title: string; detail?: string | null; tone: Tone } {
  const after = e.after ?? {};
  const before = e.before ?? {};

  if (e.entity === 'leave_request') {
    const note = text(after['note']);
    switch (e.action) {
      case 'CREATE': {
        const start = text(after['startDate']);
        const end = text(after['endDate']);
        const days = typeof after['days'] === 'number' ? showDays(after['days']) : null;
        const span = start && end ? (start === end ? formatDate(start) : `${formatDate(start)} – ${formatDate(end)}`) : null;
        return {
          icon: CalendarPlus,
          tone: 'brand',
          title: `Applied for ${text(after['leaveType']) ?? ''} leave`.replace('  ', ' '),
          detail: [span, days].filter(Boolean).join(', '),
        };
      }
      case 'APPROVE':
        return { icon: CalendarCheck, tone: 'success', title: 'Leave approved', detail: note };
      case 'REJECT':
        return { icon: CalendarX, tone: 'danger', title: 'Leave declined', detail: note };
      case 'CANCEL':
        return { icon: CalendarX, tone: 'neutral', title: 'Leave cancelled' };
    }
  }

  if (e.entity === 'employee') {
    switch (e.action) {
      case 'CREATE':
        return { icon: UserPlus, tone: 'brand', title: 'Added to PeoplePulse', detail: text(after['empCode']) && `Employee code ${text(after['empCode'])}` };
      case 'UPDATE':
        return { icon: PencilLine, tone: 'neutral', title: 'Details corrected', detail: capitalise(listOf(Object.keys(after).map(fieldName))) };
      case 'UPDATE_BANK': {
        const from = text(before['bankIfsc']);
        const to = text(after['bankIfsc']);
        return {
          icon: Landmark,
          tone: 'warning',
          title: 'Salary account changed',
          detail: from && to && from !== to ? `IFSC ${from} → ${to}` : 'Account number changed',
        };
      }
      case 'DECRYPT_PII': {
        const fields = Array.isArray(after['fields']) ? (after['fields'] as unknown[]).filter((f): f is string => typeof f === 'string') : [];
        return { icon: Eye, tone: 'neutral', title: `${capitalise(listOf(fields.map(fieldName))) || 'Identifiers'} viewed in full` };
      }
      case 'ANONYMISE':
      case 'DELETE':
        return { icon: UserX, tone: 'danger', title: 'Deleted' };
    }
  }

  return { icon: History, tone: 'neutral', title: capitalise(`${e.entity.replace(/_/g, ' ')} ${e.action.toLowerCase().replace(/_/g, ' ')}`) };
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
