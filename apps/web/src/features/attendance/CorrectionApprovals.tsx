import { useState } from 'react';
import { Check, X } from 'lucide-react';
import { toIstDate } from '@peoplepulse/core';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatDate, problem } from '@/features/leave/format';
import { useCorrectionsToDecide, useDecideCorrection, type Correction } from './api/attendance';
import { punchTime } from './format';

/**
 * Missed-punch corrections waiting on you (ATT-05), on the Approvals page. What
 * is offered is what the server said you may decide; it checks again (scope,
 * that it is not your own, that nobody beat you to it) when you click.
 */
export function CorrectionApprovals() {
  const waiting = useCorrectionsToDecide(true);

  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium text-muted-foreground">Attendance corrections</h2>
      {waiting.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {waiting.data && waiting.data.length === 0 && (
        <p className="rounded-lg border bg-background px-4 py-6 text-center text-sm text-muted-foreground">
          No corrections waiting for you.
        </p>
      )}
      {waiting.data?.map((c) => <PendingCorrection key={c.id} correction={c} />)}
    </section>
  );
}

function PendingCorrection({ correction: c }: { correction: Correction }) {
  const decide = useDecideCorrection();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const asked = [c.inAt && `in at ${punchTime(c.inAt)}`, c.outAt && `out at ${punchTime(c.outAt)}`].filter(Boolean).join(', ');

  return (
    <div className="rounded-lg border bg-background p-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <p className="font-medium">
            {c.employee.name} <span className="tabular text-xs font-normal text-muted-foreground">{c.employee.empCode}</span>
          </p>
          <p className="text-sm">{formatDate(c.date)} · {asked}</p>
          <p className="text-sm text-muted-foreground">&ldquo;{c.reason}&rdquo;</p>
          <p className="text-xs text-muted-foreground">Asked on {formatDate(toIstDate(new Date(c.createdAt)))}</p>
        </div>
        {!rejecting && (
          <div className="flex gap-2">
            <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: c.id, decision: 'APPROVE' })}>
              <Check className="h-4 w-4" /> Approve
            </Button>
            <Button size="sm" variant="outline" disabled={decide.isPending} onClick={() => setRejecting(true)}>
              <X className="h-4 w-4" /> Reject
            </Button>
          </div>
        )}
      </div>

      {rejecting && (
        <form
          className="mt-3 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            decide.mutate({ id: c.id, decision: 'REJECT', note });
          }}
        >
          <Input
            autoFocus
            className="min-w-64 flex-1"
            placeholder="Why — they will see this"
            value={note}
            maxLength={500}
            onChange={(e) => setNote(e.target.value)}
          />
          <Button size="sm" variant="destructive" type="submit" disabled={decide.isPending || !note.trim()}>Reject</Button>
          <Button size="sm" variant="ghost" type="button" onClick={() => setRejecting(false)}>Back</Button>
        </form>
      )}
      {decide.isError && <p className="mt-2 text-sm text-destructive">{problem(decide.error)}</p>}
    </div>
  );
}
