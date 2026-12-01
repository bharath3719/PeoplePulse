import { describe, it, expect } from 'vitest';
import { istDate, type IstDate } from '../date/india';
import {
  attendanceDayEnds, defaultDayThresholds, parseClock, placeOnDay, type ShiftResolver, type ShiftTimes,
} from './shift';
import { deriveDay, leaveOn, tallyDays, type DayFacts, type DayShift, type LeaveOnHalf } from './day';
import { createShiftSchema, updateShiftSchema } from '../validation/attendance';

/** An instant, written as IST wall-clock time: '2026-07-13 22:00'. */
function ist(wallClock: string): Date {
  return new Date(`${wallClock.replace(' ', 'T')}:00+05:30`);
}

function shift(start: string, end: string, grace = 15): DayShift {
  const times = { startMinute: parseClock(start), endMinute: parseClock(end) };
  return { ...times, graceMinutes: grace, ...defaultDayThresholds(times) };
}

const DAY = shift('09:30', '18:30'); // full day 8h, half 4h
const NIGHT = shift('22:00', '06:00'); // full day 7h, half 3h30m
const CL: LeaveOnHalf = { code: 'CL', paid: true };
const LOP: LeaveOnHalf = { code: 'LOP', paid: false };

/** Mon 13 Jul 2026, a day shift, judged the next week: override what a test is about. */
function facts(overrides: Partial<DayFacts> & { at?: string[] } = {}): DayFacts {
  const { at, ...rest } = overrides;
  const date = rest.date ?? istDate('2026-07-13');
  return {
    date,
    shift: DAY,
    weeklyOff: false,
    holiday: false,
    leave: [null, null],
    punches: (at ?? []).map(ist),
    employment: { from: '2026-01-01', to: null },
    endsAt: ist('2026-07-14 02:00'),
    now: ist('2026-07-20 12:00'),
    ...rest,
  };
}

describe('what a day comes to (TR-11)', () => {
  it('is present for a full day, first punch to last', () => {
    const day = deriveDay(facts({ at: ['2026-07-13 09:25', '2026-07-13 13:00', '2026-07-13 13:40', '2026-07-13 18:35'] }));
    expect(day).toMatchObject({
      status: 'PRESENT', halves: ['WORKED', 'WORKED'], workMinutes: 550, lateMinutes: 0, earlyMinutes: 0,
      payable: 100, lop: 0,
    });
    expect(day.firstIn).toEqual(ist('2026-07-13 09:25'));
    expect(day.lastOut).toEqual(ist('2026-07-13 18:35'));
  });

  it('reads first and last by time, whatever order the punches arrive in', () => {
    const day = deriveDay(facts({ at: ['2026-07-13 18:35', '2026-07-13 09:25'] }));
    expect(day.firstIn).toEqual(ist('2026-07-13 09:25'));
    expect(day.workMinutes).toBe(550);
  });

  it('is a half day from the half-day threshold, and absent below it', () => {
    expect(deriveDay(facts({ at: ['2026-07-13 09:30', '2026-07-13 13:30'] }))).toMatchObject({
      status: 'HALF_DAY', halves: ['WORKED', 'ABSENT'], payable: 50, lop: 50,
    });
    expect(deriveDay(facts({ at: ['2026-07-13 09:30', '2026-07-13 13:29'] }))).toMatchObject({
      status: 'ABSENT', halves: ['ABSENT', 'ABSENT'], workMinutes: 239, payable: 0, lop: 100,
    });
  });

  it('puts a half day\'s work in the half it was done', () => {
    expect(deriveDay(facts({ at: ['2026-07-13 14:00', '2026-07-13 18:30'] }))).toMatchObject({
      status: 'HALF_DAY', halves: ['ABSENT', 'WORKED'],
    });
  });

  it('is absent on a working day without a punch', () => {
    expect(deriveDay(facts())).toMatchObject({ status: 'ABSENT', firstIn: null, workMinutes: 0, payable: 0, lop: 100 });
  });

  it('calls one punch a missed punch, counted absent until it is put right', () => {
    expect(deriveDay(facts({ at: ['2026-07-13 09:20'] }))).toMatchObject({
      status: 'MISSED_PUNCH', halves: ['ABSENT', 'ABSENT'], lastOut: null, workMinutes: 0, payable: 0, lop: 100,
    });
  });
});

describe('late and early', () => {
  it('is late past the grace, by minutes from the start, at minute resolution', () => {
    const onTime = deriveDay(facts({ at: ['2026-07-13 09:45', '2026-07-13 18:30'] }));
    expect(onTime.lateMinutes).toBe(0);
    const edge = deriveDay(facts({ punches: [new Date(ist('2026-07-13 09:45').getTime() + 59_000), ist('2026-07-13 18:30')] }));
    expect(edge.lateMinutes).toBe(0);
    expect(deriveDay(facts({ at: ['2026-07-13 09:46', '2026-07-13 18:30'] })).lateMinutes).toBe(16);
  });

  it('is early leaving before the end, past the same grace', () => {
    expect(deriveDay(facts({ at: ['2026-07-13 09:30', '2026-07-13 18:15'] })).earlyMinutes).toBe(0);
    expect(deriveDay(facts({ at: ['2026-07-13 09:30', '2026-07-13 18:00'] }))).toMatchObject({ earlyMinutes: 30, status: 'PRESENT' });
  });

  it('measures a night shift from 22:00 to 06:00 the next morning', () => {
    const night = deriveDay(facts({
      shift: NIGHT,
      at: ['2026-07-13 22:20', '2026-07-14 05:30'],
      endsAt: ist('2026-07-14 14:00'),
    }));
    expect(night).toMatchObject({ status: 'PRESENT', workMinutes: 430, lateMinutes: 20, earlyMinutes: 30 });
  });

  it('does not call someone on leave for the morning late at two', () => {
    expect(deriveDay(facts({ leave: [CL, null], at: ['2026-07-13 14:00', '2026-07-13 18:30'] }))).toMatchObject({
      status: 'PRESENT', halves: ['PAID_LEAVE', 'WORKED'], lateMinutes: 0, payable: 100, lop: 0,
    });
  });

  it('belongs to a half that was worked: a half day is not also early, nor a late half day also late', () => {
    expect(deriveDay(facts({ at: ['2026-07-13 10:30', '2026-07-13 14:30'] }))).toMatchObject({
      status: 'HALF_DAY', halves: ['WORKED', 'ABSENT'], lateMinutes: 60, earlyMinutes: 0,
    });
    expect(deriveDay(facts({ at: ['2026-07-13 14:00', '2026-07-13 18:00'] }))).toMatchObject({
      status: 'HALF_DAY', halves: ['ABSENT', 'WORKED'], lateMinutes: 0, earlyMinutes: 30,
    });
    expect(deriveDay(facts({ at: ['2026-07-13 11:00'] }))).toMatchObject({ status: 'MISSED_PUNCH', lateMinutes: 0 });
  });

  it('changes nothing about pay', () => {
    expect(deriveDay(facts({ at: ['2026-07-13 11:00', '2026-07-13 19:30'] }))).toMatchObject({
      status: 'PRESENT', lateMinutes: 90, payable: 100,
    });
  });
});

describe('leave, offs and holidays', () => {
  it('is on leave for approved leave on both halves, paid or not', () => {
    expect(deriveDay(facts({ leave: [CL, CL] }))).toMatchObject({ status: 'ON_LEAVE', halves: ['PAID_LEAVE', 'PAID_LEAVE'], payable: 100, lop: 0 });
    expect(deriveDay(facts({ leave: [LOP, LOP] }))).toMatchObject({ status: 'ON_LEAVE', halves: ['UNPAID_LEAVE', 'UNPAID_LEAVE'], payable: 0, lop: 100 });
  });

  it('needs only a half day\'s work beside a half day\'s leave, and is absent for the other half without it', () => {
    expect(deriveDay(facts({ leave: [null, CL], at: ['2026-07-13 09:30', '2026-07-13 13:30'] }))).toMatchObject({
      status: 'PRESENT', halves: ['WORKED', 'PAID_LEAVE'],
    });
    expect(deriveDay(facts({ leave: [CL, null] }))).toMatchObject({
      status: 'ABSENT', halves: ['PAID_LEAVE', 'ABSENT'], payable: 50, lop: 50,
    });
  });

  it('puts a holiday before a weekly off and before leave, and keeps the minutes worked on it', () => {
    expect(deriveDay(facts({ holiday: true, weeklyOff: true, leave: [CL, CL] }))).toMatchObject({
      status: 'HOLIDAY', halves: ['OFF', 'OFF'], payable: 100, lop: 0,
    });
    expect(deriveDay(facts({ weeklyOff: true, at: ['2026-07-13 10:00', '2026-07-13 16:00'] }))).toMatchObject({
      status: 'WEEKLY_OFF', workMinutes: 360, payable: 100,
    });
  });

  it('knows leave, offs and holidays before the day comes', () => {
    const future = { date: istDate('2026-07-27'), endsAt: ist('2026-07-28 02:00') };
    expect(deriveDay(facts({ ...future, leave: [CL, CL] })).status).toBe('ON_LEAVE');
    expect(deriveDay(facts({ ...future, holiday: true })).status).toBe('HOLIDAY');
    expect(deriveDay(facts(future))).toMatchObject({ status: 'OPEN', halves: null, payable: 0, lop: 0 });
  });

  it('reads which half a request covers from its sessions', () => {
    const requests = [
      { startDate: '2026-07-13', startSession: 'SECOND' as const, endDate: '2026-07-15', endSession: 'FIRST' as const, code: 'CL', paid: true },
      { startDate: '2026-07-15', startSession: 'SECOND' as const, endDate: '2026-07-15', endSession: 'SECOND' as const, code: 'LOP', paid: false },
    ];
    expect(leaveOn(requests, '2026-07-12')).toEqual([null, null]);
    expect(leaveOn(requests, '2026-07-13')).toEqual([null, CL]);
    expect(leaveOn(requests, '2026-07-14')).toEqual([CL, CL]);
    expect(leaveOn(requests, '2026-07-15')).toEqual([CL, LOP]);
  });
});

describe('when a day is judged', () => {
  it('stays open until it stops taking punches: today is not absent at ten', () => {
    const open = deriveDay(facts({ now: ist('2026-07-13 10:00') }));
    expect(open).toMatchObject({ status: 'OPEN', halves: null, payable: 0, lop: 0 });
    // After the day shift, but before 02:00: a late punch-out could still come.
    expect(deriveDay(facts({ now: ist('2026-07-14 01:59') })).status).toBe('OPEN');
    expect(deriveDay(facts({ now: ist('2026-07-14 02:00') })).status).toBe('ABSENT');
  });

  it('says an open day is late as soon as the arrival is, but not early until it is over', () => {
    const lunch = deriveDay(facts({ now: ist('2026-07-13 13:30'), at: ['2026-07-13 10:05', '2026-07-13 13:00'] }));
    expect(lunch).toMatchObject({ status: 'OPEN', lateMinutes: 35, earlyMinutes: 0 });
  });

  it('judges nobody before they joined or after they left', () => {
    expect(deriveDay(facts({ employment: { from: '2026-07-14', to: null } }))).toMatchObject({ status: 'NOT_EMPLOYED', payable: 0, lop: 0 });
    expect(deriveDay(facts({ employment: { from: '2026-01-01', to: '2026-07-12' } })).status).toBe('NOT_EMPLOYED');
    expect(deriveDay(facts({ employment: { from: '2026-07-13', to: '2026-07-13' } })).status).toBe('ABSENT');
  });

  it('ends a day where its punches stop being filed under it', () => {
    const always = (s: ShiftTimes | null): ShiftResolver => () => s;
    const d = istDate('2026-07-13');
    expect(attendanceDayEnds(d, always(DAY))).toEqual(ist('2026-07-14 02:00'));
    expect(attendanceDayEnds(d, always(NIGHT))).toEqual(ist('2026-07-14 14:00'));
    expect(attendanceDayEnds(d, always(null))).toEqual(ist('2026-07-14 00:00'));
    // Night on the 13th, day shift from the 14th: the 14th's 08:45 arrival is the 14th's.
    const change: ShiftResolver = (date: IstDate) => (date === '2026-07-13' ? NIGHT : DAY);
    expect(attendanceDayEnds(d, change)).toEqual(ist('2026-07-14 07:45'));
  });
});

describe('placing a stated time on a day (ATT-05)', () => {
  const d = istDate('2026-07-13');
  const always = (s: ShiftTimes | null): ShiftResolver => () => s;

  it('puts a day worker\'s times on the date, and a late-night departure on the morning after', () => {
    expect(placeOnDay(d, parseClock('09:30'), always(DAY))).toEqual(ist('2026-07-13 09:30'));
    expect(placeOnDay(d, parseClock('18:30'), always(DAY))).toEqual(ist('2026-07-13 18:30'));
    expect(placeOnDay(d, parseClock('00:40'), always(DAY))).toEqual(ist('2026-07-14 00:40'));
  });

  it('puts a night shift\'s departure on the morning after', () => {
    expect(placeOnDay(d, parseClock('22:05'), always(NIGHT))).toEqual(ist('2026-07-13 22:05'));
    expect(placeOnDay(d, parseClock('06:00'), always(NIGHT))).toEqual(ist('2026-07-14 06:00'));
  });

  it('finds no place for a time that belongs to the days either side', () => {
    // Night on the 13th, days from the 14th: the 13th runs 14:00 to 07:45 the next morning.
    const change: ShiftResolver = (date: IstDate) => (date <= '2026-07-13' ? NIGHT : DAY);
    expect(placeOnDay(d, parseClock('10:00'), change)).toBeNull();
    expect(placeOnDay(d, parseClock('07:30'), change)).toEqual(ist('2026-07-14 07:30'));
  });
});

describe('a run of days', () => {
  it('adds up statuses, lates, and pay in hundredths of a day', () => {
    const days = [
      deriveDay(facts({ at: ['2026-07-13 09:50', '2026-07-13 18:30'] })),
      deriveDay(facts({ at: ['2026-07-13 09:30', '2026-07-13 14:00'] })),
      deriveDay(facts({ leave: [CL, null] })),
      deriveDay(facts({ weeklyOff: true })),
      deriveDay(facts({ now: ist('2026-07-13 08:00') })),
    ];
    const tally = tallyDays(days);
    expect(tally.byStatus).toMatchObject({ PRESENT: 1, HALF_DAY: 1, ABSENT: 1, WEEKLY_OFF: 1, OPEN: 1, ON_LEAVE: 0 });
    expect(tally).toMatchObject({ late: 1, early: 0, payable: 100 + 50 + 50 + 100, lop: 50 + 50 });
  });
});

describe('full- and half-day thresholds', () => {
  it('default to the shift less an hour, and half of that', () => {
    expect(defaultDayThresholds(DAY)).toEqual({ fullDayMinutes: 480, halfDayMinutes: 240 });
    expect(defaultDayThresholds(NIGHT)).toEqual({ fullDayMinutes: 420, halfDayMinutes: 210 });
    expect(defaultDayThresholds({ startMinute: 600, endMinute: 690 })).toEqual({ fullDayMinutes: 90, halfDayMinutes: 45 });
  });

  it('refuse a half day longer than a full one, and a full day longer than the shift', () => {
    const base = { code: 'GEN', name: 'General', startTime: '09:30', endTime: '18:30' };
    expect(createShiftSchema.safeParse({ ...base, fullDayMinutes: 480, halfDayMinutes: 240 }).success).toBe(true);
    expect(createShiftSchema.safeParse(base).success).toBe(true);

    const halfTooLong = createShiftSchema.safeParse({ ...base, fullDayMinutes: 300, halfDayMinutes: 301 });
    expect(halfTooLong.success || halfTooLong.error.errors.map((e) => e.path[0])).toEqual(['halfDayMinutes']);
    const fullTooLong = updateShiftSchema.safeParse({ startTime: '09:30', endTime: '18:30', fullDayMinutes: 541 });
    expect(fullTooLong.success || fullTooLong.error.errors.map((e) => [e.path[0], e.message])).toEqual([
      ['fullDayMinutes', 'Longer than the shift, which is 9h'],
    ]);
  });
});
