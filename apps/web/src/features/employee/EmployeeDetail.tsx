import { useState } from 'react';
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom';
import {
  ArrowLeft, CalendarDays, Clock, History, Landmark, MapPin, MoreHorizontal, Pencil, Trash2, Briefcase, UserRound,
} from 'lucide-react';
import { ApiError } from '@/lib/api';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Can, usePermissions } from '@/features/auth/permissions';
import { EmployeeLeave } from '@/features/leave/EmployeeLeave';
import { EmployeeAttendance } from '@/features/attendance/EmployeeAttendance';
import { EmployeeSignIn } from '@/features/users/EmployeeSignIn';
import { useDeleteEmployee, useEmployee, type EmployeeProfile } from './api/employees';
import { Overview } from './profile/Overview';
import { Job } from './profile/Job';
import { BankAndIds } from './profile/BankAndIds';
import { Activity } from './profile/Activity';
import { ManagerName } from './profile/parts';
import { STATUS, fullName } from './profile/format';

type TabKey = 'overview' | 'job' | 'leave' | 'attendance' | 'bank' | 'activity';

/**
 * One person: a header that says who they are and where they sit, and a tab
 * for each side of their record. Tabs are built from permissions, like the
 * People list's columns: one the reader may not see is never rendered, so an
 * empty "Bank" tab cannot advertise that bank details exist.
 *
 * The open tab lives in the URL (`?tab=leave`), so a link or Back lands on it.
 */
export function EmployeeDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { can, canAny } = usePermissions();
  const [params, setParams] = useSearchParams();
  const remove = useDeleteEmployee(id);
  const { data: employee, isLoading, error } = useEmployee(id, !remove.isSuccess);

  const tabs: { key: TabKey; label: string; icon: typeof UserRound }[] = [
    { key: 'overview', label: 'Overview', icon: UserRound },
    { key: 'job', label: 'Job', icon: Briefcase },
    ...(canAny(['leave.view.own', 'leave.view.team', 'leave.view.all'])
      ? [{ key: 'leave' as const, label: 'Leave', icon: CalendarDays }] : []),
    ...(canAny(['attendance.view.own', 'attendance.view.team', 'attendance.view.all'])
      ? [{ key: 'attendance' as const, label: 'Attendance', icon: Clock }] : []),
    ...(can('employee.identifiers.view') ? [{ key: 'bank' as const, label: 'Bank & IDs', icon: Landmark }] : []),
    ...(can('audit.view') ? [{ key: 'activity' as const, label: 'Activity', icon: History }] : []),
  ];
  const asked = params.get('tab');
  const tab: TabKey = tabs.find((t) => t.key === asked)?.key ?? 'overview';
  const open = (next: string) => setParams(next === 'overview' ? {} : { tab: next }, { replace: true });

  // Before the loading check: once deleted, the profile is gone from the cache.
  if (remove.data) return <Deleted tier={remove.data.deleted} />;
  if (error) {
    return (
      <div className="py-16 text-center">
        <p className="font-medium">
          {error instanceof ApiError && error.status === 404 ? 'No one here by that link.' : 'We couldn’t load this person.'}
        </p>
        <Link to="/employees" className="mt-2 inline-block text-sm text-primary hover:underline">Back to People</Link>
      </div>
    );
  }
  if (isLoading || !employee) return <ProfileSkeleton />;

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <Link
        to="/employees"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" /> People
      </Link>

      <Header employee={employee}>
        <Can I="user.invite">
          <EmployeeSignIn employeeId={employee.id} />
        </Can>
        <Can I="employee.edit">
          <Button variant="outline" size="sm" onClick={() => navigate(`/employees/${id}/edit`)}>
            <Pencil className="h-4 w-4" /> Edit
          </Button>
        </Can>
        <Can I="employee.delete">
          <DeleteEmployee employee={employee} remove={remove} />
        </Can>
      </Header>

      <Tabs value={tab} onValueChange={open}>
        <TabsList>
          {tabs.map(({ key, label, icon: Icon }) => (
            <TabsTrigger key={key} value={key}><Icon /> {label}</TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview"><Overview employee={employee} onOpenLeave={() => open('leave')} /></TabsContent>
        <TabsContent value="job"><Job employee={employee} /></TabsContent>
        <TabsContent value="leave"><EmployeeLeave employeeId={employee.id} /></TabsContent>
        <TabsContent value="attendance"><EmployeeAttendance employeeId={employee.id} /></TabsContent>
        <TabsContent value="bank"><BankAndIds employee={employee} /></TabsContent>
        <TabsContent value="activity"><Activity employeeId={employee.id} /></TabsContent>
      </Tabs>
    </div>
  );
}

function Header({ employee, children }: { employee: EmployeeProfile; children: React.ReactNode }) {
  const { placement } = employee;
  const name = fullName(employee);
  const status = STATUS[employee.status];
  const role = [placement.designation, placement.department].filter(Boolean).join(' · ');

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 items-center gap-4">
        <Avatar name={name} size="lg" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="truncate text-2xl font-semibold tracking-tight">{name}</h1>
            {status && employee.status !== 'ACTIVE' && <Badge tone={status.tone}>{status.label}</Badge>}
          </div>
          {role && <p className="text-sm">{role}</p>}
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="tabular">{employee.empCode}</span>
            {placement.location && (
              <span className="inline-flex items-center gap-1"><MapPin className="h-3 w-3" />{placement.location}</span>
            )}
            {placement.manager && <span>Reports to <ManagerName manager={placement.manager} /></span>}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

/**
 * Irreversible either way, so it asks first, in a dialog. What actually happens
 * depends on whether they have been paid, which the server knows and the page
 * does not — so the confirmation explains both outcomes.
 */
function DeleteEmployee({
  employee,
  remove,
}: {
  employee: EmployeeProfile;
  remove: ReturnType<typeof useDeleteEmployee>;
}) {
  const [confirming, setConfirming] = useState(false);
  const name = fullName(employee);

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon-sm" aria-label="More actions">
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem destructive onSelect={() => setConfirming(true)}>
            <Trash2 /> Delete employee
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={confirming} onOpenChange={(next) => !remove.isPending && setConfirming(next)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {name}?</DialogTitle>
            <DialogDescription>This can&apos;t be undone.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-sm">
            <p>
              If they&apos;ve never been paid, their record is deleted completely &mdash; the right choice for a
              typo or a duplicate import.
            </p>
            <p>
              If they have been paid, their name, contact and bank details are erased, but their payroll records
              stay for the eight years the law requires.
            </p>
          </div>
          {remove.isError && <p className="text-sm text-destructive">{remove.error.message}</p>}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirming(false)} disabled={remove.isPending}>Cancel</Button>
            <Button variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
              {remove.isPending ? 'Deleting…' : 'Yes, delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function Deleted({ tier }: { tier: 'HARD' | 'ANONYMISED' }) {
  return (
    <div className="mx-auto max-w-md space-y-3 py-16 text-center">
      <p className="font-medium">{tier === 'HARD' ? 'Deleted.' : 'Deleted, and payroll records kept.'}</p>
      <p className="text-sm text-muted-foreground">
        {tier === 'HARD'
          ? 'They had never been paid, so nothing of their record remains.'
          : 'Their personal details are erased. Their payroll and statutory records are retained, as the law requires.'}
      </p>
      <Link to="/employees" className="inline-block text-sm text-primary hover:underline">Back to People</Link>
    </div>
  );
}

function ProfileSkeleton() {
  return (
    <div className="mx-auto max-w-5xl space-y-6" aria-busy="true">
      <Skeleton className="h-4 w-20" />
      <div className="flex items-center gap-4">
        <Skeleton className="h-14 w-14 rounded-full" />
        <div className="space-y-2">
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-4 w-32" />
        </div>
      </div>
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-48 w-full" />
    </div>
  );
}
