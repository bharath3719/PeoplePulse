# ADR-010: What a Day Comes To Is Derived When It Is Read

- **Status:** Accepted
- **Date:** 2 December 2026
- **Context:** Slice 3 — Attendance, second part: TR-11 (day derivation). Builds on [ADR-009](ADR-009-shifts-rosters-punches.md).

---

## The problem

ADR-009 gave each day a shift, a weekly off or holiday, and the punches filed under it. Payroll needs more than
that. It needs to know whether the day was present, half or absent, whether leave covered it, and so how much of it
is paid. TR-11 asks for a nightly job (and on-demand recompute) that writes this into an `attendance_day` table,
deterministically and re-runnably, with recompute blocked once a month is locked.

## Decision 1: no `attendance_day` table while the month is open. A day is derived each time it is read

The TRD's table would be a cache of a function of other rows: punches, roster, shift, holidays and approved leave.
Every one of those can change after the day it describes. A roster is corrected. Leave is applied for and approved
after the fact. A holiday is declared. A shift's hours change. A missed punch is regularized (ATT-05). A stored
answer would have to be found and recomputed after each of these, from five different services, and the
invalidation that got missed would be a wrong loss-of-pay figure that nobody sees until a payslip is wrong.

So nothing is stored. `deriveDay` in `packages/core/src/attendance/day.ts` is a pure function of one day's facts,
and the API calls it every time a day is read (`apps/api/.../attendance-days.ts`). This is how punches already get
their dates (ADR-009 Decision 3), and how a leave balance is the sum of its ledger instead of a stored number
(ADR-007). The punch card, a person's month and the daily dashboard (ATT-08) all read days through the same
derivation, so they cannot disagree. The dashboard loads a whole company's facts in a fixed handful of queries
(`schedulesFor`, one each for holidays, leave and punches) rather than a handful per person.

TR-11's requirements still hold, and are easier to meet. Derivation is deterministic because it is a pure function.
It is re-runnable because it runs on every read. The nightly job becomes unnecessary for correctness. **The month
lock (ATT-09, TR-12) is where the answer is stored**: once, as a snapshot payroll reads, at the point where it must
stop changing. "Recompute is blocked for locked months" becomes "reading a locked month reads the snapshot".

The cost is the work of deriving. One person's month is a handful of small queries and thirty-one function calls. If the
dashboard for a 200-person company gets slow, a cache can come later. It would never be the source of truth.

## Decision 2: a day is two halves, and pay follows from the halves

A day has the same two halves, FIRST and SECOND, that leave is taken in. Each half comes to one outcome:

| Outcome | Paid? |
|---|---|
| WORKED | yes |
| PAID_LEAVE | yes |
| OFF (weekly off or holiday) | yes |
| UNPAID_LEAVE | no: loss of pay |
| ABSENT | no: loss of pay |

`payable` and `lop` are hundredths of a day (100, 50 or 0), leave's unit, so a month's total is an integer sum. A
morning's casual leave beside an afternoon at work makes a full payable day, and nothing needs a special case for
it.

The status shown is read from the halves, never stored beside them:

| Status | When |
|---|---|
| PRESENT | every half due at work was worked |
| HALF_DAY | one half worked, the other absent |
| ABSENT | due at work and nothing worked, or less than the half-day threshold |
| MISSED_PUNCH | one punch only (Decision 4) |
| ON_LEAVE | approved leave on both halves, paid or not |
| HOLIDAY, WEEKLY_OFF | in that order, ahead of leave, as leave's own day count has them |
| OPEN | still taking punches, or still to come (Decision 5) |
| NOT_EMPLOYED | before the join date or after the last working day |

Holidays, weekly offs and approved leave are known in advance, so a future date shows them. Pending leave is not
leave yet, and cancelled leave is not leave at all.

## Decision 3: hours are first punch to last, against per-shift thresholds

Worked minutes run from the earliest punch to the latest, by time. Direction is not trusted, because some
biometric devices guess it (ADR-009). Breaks punched in between are not taken off. The full-day threshold is set to
allow for them instead.

The thresholds are two new columns on `shift`, `full_day_minutes` and `half_day_minutes`, because six hours is most
of a short shift and not much of a long one. TR-11 says "per-tenant". Per shift is per tenant, made fine enough to
be right. If HR leaves them out, they default to the shift less an hour (a meal break) and half of that. That gives
8h and 4h for the seeded 09:30–18:30 day, which is what most Indian offices already use. Migration 0009 gives
existing shifts the same defaults. A check constraint keeps half ≤ full ≤ the shift's length, and the form says so
before the database has to. Below the half-day threshold, a day is absent. With half a day's leave, only the
half-day threshold is needed for the other half.

**Late and early are recorded but do not change pay.** An arrival is late when it is more than the shift's grace
after the start, measured from the start. With 15 minutes' grace on 09:30, 09:45:59 is on time and 09:46 is late by
16. A departure is early on the same rule at the other end, so the grace now covers both ends. Each is counted only
for a half that was actually worked: a half day that ends at 14:00 is not also early by four and a half hours, or
ATT-06's penalties ("3 lates = ½ day LOP") would charge the same lost half twice. Someone on leave for the morning
is not late at 14:00. Penalties are ATT-06's to add on top of `lateMinutes`. Overtime is ATT-07's.

## Decision 4: one punch is a missed punch, counted absent, and named for what it is

With one punch there are no hours to measure. The day is MISSED_PUNCH, its due halves are ABSENT, and the screen
says why. This is not a guess dressed up as an answer. It is the conservative reading, labelled, and it is exactly
what a regularization request (ATT-05) exists to fix: it supplies the other punch, and the day re-derives on its next
read. When the month lock arrives, it will list missed punches before it locks, the way the leave year-end close
lists what it will not guess at (ADR-008).

## Decision 5: a day is not judged while it can still take a punch

A day is OPEN until `attendanceDayEnds`: the instant from which a punch would be filed under the next day. That is
the same midpoint ADR-009 files punches by, worked out by the same function. For a 09:30–18:30 day it is 02:00 the
next morning. For a 22:00–06:00 night it is 14:00 the next afternoon. So at 10:00, no punch yet is OPEN, not ABSENT.
At 19:00 someone who left at 18:35 is still OPEN, because a punch at 23:00 would still be theirs.

An open day still says what is already known. An arrival is late the moment it happens, so the punch card says so
at once. A departure is not called early until the day is over, because the last punch so far may be a lunch break.
On the daily dashboard, an open day with no punch is "not in yet" once the shift's start and grace have passed, and
"not due yet" before that. Nobody is "absent" until the day is over.

## Consequences

- `GET /attendance/employees/:id/days` and the punch card carry each day's status, halves, first in, last out,
  worked, late and early minutes, and payable and LOP hundredths, beside the facts they came from. The calendar shows
  the server's verdict and explains it. It never works one out itself.
- The calendar no longer rebuilds leave from the person's ledger in the browser. The day carries its approved leave
  on each half, from the same query derivation uses.
- `ShiftRef` carries grace and both thresholds, so a day can say "4h 30m worked; a full day is 8h".
- A change to a shift's hours or thresholds, a roster, leave or holidays changes past days' verdicts until the month
  is locked. That is deliberate, and it is ADR-009's rule extended: the lock is the boundary that protects what has
  been paid.
- The month lock (ATT-09) has its input: `tallyDays` over a month's derived days gives payable days, LOP days, and
  counts by status. The lock will store that, per person, and list MISSED_PUNCH days first.
