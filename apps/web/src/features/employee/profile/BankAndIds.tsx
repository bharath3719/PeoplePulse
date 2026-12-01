import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Eye, Landmark, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Can } from '@/features/auth/permissions';
import { useRevealIdentifiers, type EmployeeProfile } from '../api/employees';
import { Fact, Facts, Section } from './parts';

/**
 * PAN, UAN, ESIC and where salary is paid. The tab exists only for
 * `employee.identifiers.view`; the server has already stripped these fields for
 * anyone else, and the tab not rendering stops it advertising that they exist.
 *
 * The page shows masked values. Decrypting is a SEPARATE, AUDITED call (TR-52)
 * made only when someone presses Reveal — never as a side effect of opening the
 * tab, or the audit log would say everyone who glanced here read a bank account.
 */
export function BankAndIds({ employee }: { employee: EmployeeProfile }) {
  const navigate = useNavigate();
  const [revealed, setRevealed] = useState(false);
  const { data: identifiers, isFetching } = useRevealIdentifiers(employee.id, revealed);

  const reveal = !revealed && (
    <Button variant="outline" size="sm" onClick={() => setRevealed(true)}>
      <Eye className="h-4 w-4" /> Reveal PAN and account
    </Button>
  );

  return (
    <div className="space-y-6">
      <Section title="Statutory IDs" action={reveal}>
        <Facts className="lg:grid-cols-3">
          <Fact label="PAN" mono>{identifiers?.pan ?? employee.panMasked}</Fact>
          <Fact label="UAN" mono>{employee.uan}</Fact>
          <Fact label="ESIC number" mono>{employee.esicNumber}</Fact>
        </Facts>
      </Section>

      <Section
        title="Salary account"
        action={(
          <Can I="employee.bank.edit">
            <Button variant="outline" size="sm" onClick={() => navigate(`/employees/${employee.id}/bank`)}>
              <Landmark className="h-4 w-4" /> Change
            </Button>
          </Can>
        )}
      >
        <Facts className="lg:grid-cols-3">
          <Fact label="Account number" mono>{identifiers?.bankAccount ?? employee.bankAccountMasked}</Fact>
          <Fact label="IFSC" mono>{employee.bankIfsc}</Fact>
          <Fact label="Bank">{employee.bankName}</Fact>
        </Facts>
      </Section>

      {revealed && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <ShieldCheck className="h-3.5 w-3.5" />
          {isFetching ? 'Decrypting…' : 'Shown in full. This view was recorded in the audit log.'}
        </p>
      )}
    </div>
  );
}
