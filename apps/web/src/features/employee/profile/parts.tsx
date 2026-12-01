import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { usePermissions } from '@/features/auth/permissions';
import type { Placement } from '../api/employees';

/** A titled card on a profile tab. */
export function Section({ title, action, children, className }: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Card className={className}>
      {/* The action sits beside the heading, not in it, or a screen reader hears it as part of the title. */}
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle className="text-base">{title}</CardTitle>
        {action}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

/** Label-and-value pairs, two to a row where there is room. */
export function Facts({ children, className }: { children: ReactNode; className?: string }) {
  return <dl className={cn('grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2', className)}>{children}</dl>;
}

/** One fact. A missing value reads as a dash, not as a blank that looks like a bug. */
export function Fact({ label, children, mono, hint }: {
  label: string;
  children: ReactNode;
  mono?: boolean;
  hint?: ReactNode;
}) {
  const empty = children === null || children === undefined || children === '';
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className={cn('mt-0.5 break-words', mono && 'tabular', empty && 'text-muted-foreground')}>
        {empty ? '—' : children}
      </dd>
      {hint && <dd className="mt-0.5 text-xs text-muted-foreground">{hint}</dd>}
    </div>
  );
}

/**
 * The manager's name, as a link only where it would open: for whoever sees the
 * whole company, or when it is your own profile. Everyone else would follow
 * it to a 404 — their manager's record is outside their scope.
 */
export function ManagerName({ manager }: { manager: Placement['manager'] }) {
  const { can, session } = usePermissions();
  if (!manager) return null;
  if (can('employee.view.all') || session?.employeeId === manager.id) {
    return <Link to={`/employees/${manager.id}`} className="text-primary hover:underline">{manager.name}</Link>;
  }
  return <>{manager.name}</>;
}
