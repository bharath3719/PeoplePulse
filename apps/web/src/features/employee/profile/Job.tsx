import {
  PfStatusBadge, EsiStatusBadge, esiStatusMeaning, pfStatusMeaning,
} from '@/components/ui/pf-status-badge';
import { Badge } from '@/components/ui/badge';
import type { EmployeeProfile } from '../api/employees';
import { EMPLOYMENT_TYPE, STATUS, longDate, tenure } from './format';
import { Fact, Facts, ManagerName, Section } from './parts';

/**
 * Their role and where it sits, and the PF and ESI facts decided at hire.
 * PF status is spelled out, not just badged: "why does this person get no
 * PF?" is the question HR asks most, and the three answers differ (ADR-004).
 */
export function Job({ employee }: { employee: EmployeeProfile }) {
  const { placement } = employee;
  const status = STATUS[employee.status];

  return (
    <div className="space-y-6">
      <Section title="Role">
        <Facts className="lg:grid-cols-3">
          <Fact label="Designation">{placement.designation}</Fact>
          <Fact label="Department">{placement.department}</Fact>
          <Fact label="Grade">{placement.grade}</Fact>
          <Fact label="Reports to"><ManagerName manager={placement.manager} /></Fact>
          <Fact label="Location">{placement.location}</Fact>
          <Fact label="Employee code" mono>{employee.empCode}</Fact>
          <Fact label="Joined" hint={tenure(employee.joinDate)}>{longDate(employee.joinDate)}</Fact>
          <Fact label="Employment">{EMPLOYMENT_TYPE[employee.employmentType] ?? employee.employmentType}</Fact>
          <Fact label="Status">
            <Badge tone={status?.tone ?? 'neutral'}>{status?.label ?? employee.status}</Badge>
          </Fact>
        </Facts>
      </Section>

      <Section title="PF and ESI">
        <div className="space-y-5 text-sm">
          <div className="space-y-1.5">
            <PfStatusBadge status={employee.pfStatus} />
            <p className="text-muted-foreground">{pfStatusMeaning(employee.pfStatus)}</p>
          </div>
          <div className="space-y-1.5">
            <EsiStatusBadge status={employee.esiStatus} />
            <p className="text-muted-foreground">{esiStatusMeaning(employee.esiStatus)}</p>
          </div>
          <Facts>
            <Fact label="PF member at an earlier employer">{employee.hasPriorPfMembership ? 'Yes' : 'No'}</Fact>
            {'pfJoiningWageRupees' in employee && (
              <Fact label="PF wage at joining" mono>
                {employee.pfJoiningWageRupees != null && `₹${employee.pfJoiningWageRupees.toLocaleString('en-IN')}`}
              </Fact>
            )}
          </Facts>
        </div>
      </Section>
    </div>
  );
}
