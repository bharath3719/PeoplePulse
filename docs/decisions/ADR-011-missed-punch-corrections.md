# ADR-011: A Correction Is a Punch Added Beside the Real Ones

- **Status:** Accepted
- **Date:** 2 December 2026
- **Context:** Slice 3 — Attendance: ATT-05 (regularization requests for missed punches). Builds on
  [ADR-009](ADR-009-shifts-rosters-punches.md) and [ADR-010](ADR-010-day-derivation.md).

---

## The problem

Someone punches in at 09:24 and forgets to punch out. ADR-010 makes that day a MISSED_PUNCH, counted absent,
because one punch has no hours. That is the right reading of the evidence, but the person was at work, and they
need a way to say so that their manager can accept or refuse. ADR-009 already set the constraint: a punch is
append-only evidence, and "a missed or mistaken one is put right by a regularization request recorded beside it".

## Decision 1: approval appends punches, marked as corrections, and changes nothing else

A `regularization_request` holds the day, the stated arrival and/or departure, a reason, and a status (PENDING,
APPROVED, REJECTED, CANCELLED). Approving it **inserts** a punch for each stated time, with source `REGULARIZED` and
the request's id in `punch_event.regularization_id`. The approver is the punch's `created_by`. Nothing already
punched is edited or hidden.

This means derivation does not change at all. A day is derived from its punches every time it is read (ADR-010),
so on its next read the MISSED_PUNCH day has two punches and comes out PRESENT. There is no recompute and no special
case. Every corrected punch says where it came from, so the muster roll (RPT-01) can mark it, and an auditor can go
from the punch to the request, its reason and its approver.

The database holds the shape whatever the service does: a check constraint ties `source = 'REGULARIZED'` to having a
`regularization_id`, and a unique index on (request, direction) means an approval writes each punch once. Two
approvers pressing together get one approval and one "already approved", and the test sends both at once.

## Decision 2: the employee states clock times, and the server places them on the day

The form asks for "came in at" and "left at" as clock times. `placeOnDay` in core puts each one on the instant that
is filed under the day being corrected, trying the date itself and then the morning after, by the same
`attendanceDateOf` boundary punches are filed by. A night shift's "left at 06:00" becomes the next morning, and so
does a day worker's "left at 00:40". Nobody has to know which calendar date that is. Because placement uses the
filing rule, a correction cannot land on a day other than the one it was asked for.

A time that belongs to neither placement is refused, with the field named. That happens only around a change of
shift, such as 10:00 on the last night before a move to days. A time that hasn't happened yet is refused, because a
correction is of something that happened. Arrival must come before departure.

## Decision 3: decided like leave, by someone else, and one at a time

The rules are leave's (ADR-007), in attendance's scope. A manager decides for their direct reports
(`attendance.view.team`), anyone with `attendance.view.all` decides for anyone, and both need
`attendance.approve`. **Nobody decides their own**, whatever they hold, because approving your own correction is
choosing not to lose pay. Outside your scope a request is a 404, the same as an employee is.

A refusal must say why. There is at most one pending correction per day, enforced by a partial unique index. A
second waits for the first to be decided or withdrawn. The requester may withdraw while it is pending. Once approved,
its punches are evidence like any other and stay.

A pending correction counts for nothing. The day still comes out as its punches say, and the calendar shows the
correction waiting beside it.

## Consequences

- Approvals now holds leave and attendance corrections, each for whoever holds its permission. The sidebar count adds
  them up.
- The month lock (ATT-09) must decide what to do with a pending correction in the month it locks. It should list
  them before locking, as it will list MISSED_PUNCH days.
- How far back a correction may go is not limited yet, beyond the join date. A company may want "within three days"
  or a monthly cap. That is D-31.
- HR cannot yet correct a day on someone's behalf (for staff without a login, or a device outage affecting
  everyone). When it can, it should write the same REGULARIZED punches through the same request, recorded as made by
  HR, rather than a second path.
