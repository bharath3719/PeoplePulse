import { Mail, Phone } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PfStatusBadge, EsiStatusBadge } from '@/components/ui/pf-status-badge';
import { Can } from '@/features/auth/permissions';
import { BalanceCards } from '@/features/leave/BalanceCards';
import { thisLeaveYear } from '@/features/leave/format';
import type { EmployeeProfile } from '../api/employees';
import { EMPLOYMENT_TYPE, longDate, tenure } from './format';
import { Fact, Facts, ManagerName, Section } from './parts';

/**
 * The first tab: how to reach them, the few facts people look up most, and
 * their leave balances. Personal details appear only when the server sent
 * them — it strips date of birth and personal email for anyone without
 * `employee.view.all` — so absence here is the policy, not a gap.
 */
export function Overview({ employee, onOpenLeave }: { employee: EmployeeProfile; onOpenLeave: () => void }) {
  const { placement } = employee;
  const personal = 'dateOfBirth' in employee || 'gender' in employee;

  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <Section title="Contact">
          <Facts className="sm:grid-cols-1">
            <Fact label="Work email">
              {employee.workEmail && (
                <a href={`mailto:${employee.workEmail}`} className="inline-flex items-center gap-1.5 text-primary hover:underline">
                  <Mail className="h-3.5 w-3.5" /> {employee.workEmail}
                </a>
              )}
            </Fact>
            <Fact label="Phone" mono>
              {employee.phone && (
                <a href={`tel:${employee.phone.replace(/\s/g, '')}`} className="inline-flex items-center gap-1.5 text-primary hover:underline">
                  <Phone className="h-3.5 w-3.5" /> {employee.phone}
                </a>
              )}
            </Fact>
            {'personalEmail' in employee && <Fact label="Personal email">{employee.personalEmail}</Fact>}
          </Facts>
        </Section>

        <Section title="At a glance">
          <Facts>
            <Fact label="Joined" hint={tenure(employee.joinDate)}>{longDate(employee.joinDate)}</Fact>
            <Fact label="Reports to"><ManagerName manager={placement.manager} /></Fact>
            <Fact label="Employment">{EMPLOYMENT_TYPE[employee.employmentType] ?? employee.employmentType}</Fact>
            <Fact label="Location">{placement.location}</Fact>
            <div className="flex flex-wrap gap-2 sm:col-span-2">
              <PfStatusBadge status={employee.pfStatus} />
              <EsiStatusBadge status={employee.esiStatus} />
            </div>
          </Facts>
        </Section>
      </div>

      {personal && (
        <Section title="Personal">
          <Facts>
            <Fact label="Date of birth">{employee.dateOfBirth && longDate(employee.dateOfBirth)}</Fact>
            <Fact label="Gender">{employee.gender && employee.gender.charAt(0) + employee.gender.slice(1).toLowerCase()}</Fact>
          </Facts>
        </Section>
      )}

      <Can any={['leave.view.own', 'leave.view.team', 'leave.view.all']}>
        <Section
          title={`Leave balance, ${thisLeaveYear()}`}
          action={<Button variant="ghost" size="sm" onClick={onOpenLeave}>Leave history</Button>}
        >
          <BalanceCards employeeId={employee.id} year={thisLeaveYear()} />
        </Section>
      </Can>
    </div>
  );
}
