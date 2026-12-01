import { useState } from 'react';
import { Wrench } from 'lucide-react';
import { requestRegularizationSchema } from '@peoplepulse/core';
import { ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Field } from '@/components/ui/field';
import { problem } from '@/features/leave/format';
import { useCancelCorrection, useRequestCorrection, type AttendanceDay } from './api/attendance';
import { punchTime } from './format';

/**
 * Put one of your own days right (ATT-05): say when you came in or left, and
 * why, and your manager decides. Nothing on the day changes until they approve;
 * then the punch is added beside the real ones, marked as a correction.
 *
 * Times are clock times. The server places them on the day (a night shift's
 * 06:00 is the morning after), so nobody has to work that out here.
 */
export function CorrectDay({ day, mine }: { day: AttendanceDay; mine: boolean }) {
  const request = useRequestCorrection();
  const cancel = useCancelCorrection();
  const [open, setOpen] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const pending = day.pendingCorrection;
  if (pending) {
    const asked = [pending.inAt && `in ${punchTime(pending.inAt)}`, pending.outAt && `out ${punchTime(pending.outAt)}`].filter(Boolean).join(', ');
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed px-3 py-2 text-sm">
        <span className="text-muted-foreground">Correction waiting for approval: {asked}</span>
        {/* Only the person who asked may withdraw; anyone else sees that it is waiting. */}
        {mine && (
          <Button size="sm" variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate(pending.id)}>
            Withdraw
          </Button>
        )}
        {cancel.isError && <p className="w-full text-sm text-destructive">{problem(cancel.error)}</p>}
      </div>
    );
  }

  if (!mine) return null;
  if (!open) {
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Wrench className="h-4 w-4" /> Put this day right
      </Button>
    );
  }

  // A day with an arrival and no departure is the usual case: ask for the departure.
  const missingOut = day.punches.length === 1;

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const text = (name: string) => String(f.get(name) ?? '').trim() || undefined;
    setErrors({});
    // The schema the API validates with, so the browser cannot accept what the server will refuse.
    const parsed = requestRegularizationSchema.safeParse({
      date: day.date, inTime: text('inTime'), outTime: text('outTime'), reason: String(f.get('reason') ?? ''),
    });
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.errors.map((err) => [err.path.join('.'), err.message])));
      return;
    }
    request.mutate(parsed.data, {
      onSuccess: () => setOpen(false),
      onError: (error) => {
        if (error instanceof ApiError) setErrors(Object.fromEntries(error.fieldErrors.map((x) => [x.field, x.message])));
      },
    });
  }

  const unattributed = request.error instanceof ApiError && request.error.fieldErrors.length === 0 ? request.error.message : null;

  return (
    <form onSubmit={submit} className="space-y-3 rounded-md border bg-background p-3" noValidate>
      <p className="text-sm font-medium">Put this day right</p>
      <p className="text-xs text-muted-foreground">
        Give the time you came in, the time you left, or both. Your manager approves it, and then the day counts it.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Came in at" error={errors['inTime']}>
          <Input name="inTime" type="time" autoFocus={!missingOut} />
        </Field>
        <Field label="Left at" error={errors['outTime']}>
          <Input name="outTime" type="time" autoFocus={missingOut} />
        </Field>
      </div>
      <Field label="What happened" required error={errors['reason']}>
        <Input name="reason" maxLength={500} placeholder="e.g. Forgot to punch out" />
      </Field>
      {unattributed && <p className="text-sm text-destructive">{unattributed}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={request.isPending}>{request.isPending ? 'Sending…' : 'Ask for approval'}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </form>
  );
}
