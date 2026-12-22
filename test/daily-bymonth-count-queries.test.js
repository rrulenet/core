import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource } from '../dist/engine.mjs';

const one = () => new CandidateBudget(1);
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };

function daily(start, options = {}) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'DAILY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, count: 10, ...options };
}

// The open rule uses the calendar traversal, independent of the COUNT index.
function reference(spec) {
  const dates = [];
  for (const date of new RuleSource({ ...spec, count: undefined }).iterate()) {
    dates.push(date);
    if (dates.length === spec.count) break;
  }
  return dates;
}

test('daily BYMONTH seeks across excluded months and stops at COUNT in UTC and named zones', () => {
  for (const zone of ['UTC', 'America/Chicago', 'Asia/Kathmandu']) {
    const spec = daily('2025-01-01T09:00:00.123456789[' + zone + ']', { bymonth: [1], count: 312 });
    const source = new RuleSource(spec);
    const first = spec.dtstart.add({ years: 10 }).toInstant();
    const last = first.add({ hours: 24 });
    const gap = first.subtract({ hours: 24 * 50 });
    const previous = spec.dtstart.add({ years: 9, days: 30 }).toInstant();
    const later = Temporal.Instant.from('2750-01-01T00:00Z');
    assert.equal(stamp(source.before(later, true, one())), stamp(last));
    assert.equal(stamp(source.after(gap, false, one())), stamp(first));
    assert.equal(stamp(source.before(gap, false, one())), stamp(previous));
    assert.equal(source.occursAt(gap, one()), false);
    assert.equal(source.occursAt(first, one()), true);
    assert.equal(source.after(last, false, one()), null);
    assert.deepEqual(stamps(source.between(first, later, false, one())), [stamp(last)]);
    assert.throws(() => source.between(first, later, true, one()), limitError);
    const iterator = source.iterateWindow({ after: first, inc: true }, one());
    assert.equal(stamp(iterator.next().value), stamp(first));
    assert.throws(() => iterator.next(), limitError);
  }
});

test('February repeats through Gregorian century exceptions without replaying prior days', () => {
  // 400 Februaries have 97 leap days. Starting before year 100 also checks
  // that Date.UTC does not remap early years to the twentieth century.
  for (const zone of ['UTC', 'Europe/Paris']) {
    const spec = daily('0027-02-01T06:00[' + zone + ']', { bymonth: [2, 2], count: 2 * (400 * 28 + 97) + 1 });
    const source = new RuleSource(spec);
    const last = spec.dtstart.add({ years: 800 }).toInstant();
    assert.equal(stamp(source.after(last, true, one())), stamp(last));
    assert.equal(source.after(last, false, one()), null);
    assert.equal(stamp(source.before(last, false, one())), stamp(spec.dtstart.add({ years: 799, days: 27 })));
    assert.equal(source.occursAt(spec.dtstart.with({ year: 400, day: 29 }).toInstant(), one()), true);
  }
});

test('a two-day interval changes phase after 400 years and repeats after 800', () => {
  // The Gregorian cycle has an odd number of days. Each January Monday
  // matches exactly once across two successive copies of the cycle.
  let mondays = 0;
  for (let year = 2001; year < 2401; year++) {
    for (let day = 1; day <= 31; day++) {
      if (new Date(Date.UTC(year, 0, day)).getUTCDay() === 1) mondays++;
    }
  }
  const spec = daily('2001-01-01T09:00[UTC]', { bymonth: [1], interval: 2, byweekday: [{ weekday: 0 }], count: mondays + 1 });
  const source = new RuleSource(spec);
  const last = spec.dtstart.add({ years: 800 }).toInstant();
  assert.equal(stamp(source.after(last, true, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  assert.equal(source.occursAt(spec.dtstart.add({ years: 400 }).toInstant(), one()), false);
});

test('daily BYMONTH retains interval and weekday phase through leap days, positions and clipping', () => {
  for (const zone of ['UTC', 'Europe/Paris']) {
    for (const interval of [1, 2, 7, 11, 37]) {
      const spec = daily('1967-12-27T12:15:03.123456789[' + zone + ']', {
        interval, bymonth: [12, 2, 5, 2], byweekday: [4, 0, 2, 2].map(weekday => ({ weekday })),
        byhour: [19, 9, 19], byminute: [15, 0], bysetpos: [-1, 1, -3, 5, 1], count: 35,
      });
      const expected = stamps(reference(spec));
      const source = new RuleSource(spec);
      assert.equal(source.allEpochNanoseconds(), undefined);
      for (const cached of [false, true]) {
        if (cached) assert.deepEqual(stamps(source.all()), expected);
        for (const t of expected.flatMap(ns => [ns - 1n, ns, ns + 1n])) {
          const bound = Temporal.Instant.fromEpochNanoseconds(t);
          for (const inc of [false, true]) {
            assert.equal(stamp(source.after(bound, inc, one())), expected.find(ns => inc ? ns >= t : ns > t) ?? null);
            assert.equal(stamp(source.before(bound, inc, one())), expected.findLast(ns => inc ? ns <= t : ns < t) ?? null);
          }
        }
      }
      assert.deepEqual(stamps(source.iterate()), expected);
    }
  }
});

test('BYMONTH selects local days before resolving gaps, repeated hours and skipped dates', () => {
  // The dateline change moved the final December slot into January.
  const december = new RuleSource(daily('1994-12-30T09:00[Pacific/Kiritimati]', { bymonth: [12], count: 3 }));
  assert.deepEqual(december.all().map(date => date.toPlainDate().toString()), ['1994-12-30', '1995-01-01', '1995-12-01']);
  for (const [start, bymonth] of [
    ['2011-12-29T09:00[Pacific/Apia]', [12]],
    ['2025-03-09T03:15[America/Chicago]', [3, 11]],
    ['2025-10-26T02:15+01:00[Europe/Paris]', [3, 10]],
    ['2025-10-05T02:35[Australia/Lord_Howe]', [4, 10]],
  ]) {
    const spec = daily(start, { bymonth, byhour: [2, 3], byminute: [0, 15, 30, 45], count: 630 });
    const expected = reference(spec);
    const source = new RuleSource(spec);
    for (const i of [629, 1, 0, 495, 497, 10, 500]) {
      const bound = expected[i].toInstant();
      assert.equal(stamp(source.after(bound, false, one())), stamp(expected[i + 1]));
      assert.equal(stamp(source.before(bound, false, one())), stamp(expected[i - 1]));
    }
    assert.deepEqual(source.all(new CandidateBudget(spec.count)).map(String), expected.map(String));
    assert.throws(() => source.all(one()), limitError);
  }
});

test('dense BYMONTH grids count clock slots without expanding earlier months', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  const spec = daily('2025-01-01T00:00:00.000000001[UTC]', {
    bymonth: [1], byhour: range(24), byminute: range(60), bysecond: range(60), count: 2000 * 31 * 86400 + 1,
  });
  const last = spec.dtstart.add({ years: 2000 }).toInstant();
  const source = new RuleSource(spec);
  assert.equal(stamp(source.after(last, true, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  const previous = spec.dtstart.add({ years: 1999, days: 31 }).subtract({ seconds: 1 });
  assert.equal(stamp(source.before(last, false, one())), stamp(previous));
  assert.throws(() => source.all(one()), limitError);
});

test('unreachable month and month-day selectors retain calendar search limits', () => {
  const spec = daily('2025-01-01T09:00[UTC]', { interval: 146097, bymonth: [2] });
  const source = new RuleSource(spec);
  assert.deepEqual(source.between(spec.dtstart.toInstant(), spec.dtstart.add({ years: 1 }).toInstant(), true), []);
  assert.throws(() => source.all(), RangeError);
  const impossible = daily('2025-01-01T09:00[Europe/Paris]', { bymonth: [2], bymonthday: [-30, 31] });
  const empty = new RuleSource(impossible);
  assert.deepEqual(empty.between(impossible.dtstart.toInstant(), impossible.dtstart.add({ years: 5 }).toInstant(), true), []);
  assert.throws(() => empty.all(), limitError);
});

test('BYMONTHDAY 31 and -31 select opposite ends of only the 31-day months', () => {
  for (const selector of [31, -31]) {
    const spec = daily('2025-01-01T09:00[America/Chicago]', { bymonthday: [selector], count: 7 });
    const source = new RuleSource(spec);
    const expected = [1, 3, 5, 7, 8, 10, 12].map(month => spec.dtstart.with({ month, day: selector > 0 ? 31 : 1 }));
    const last = expected.at(-1).toInstant();
    assert.equal(stamp(source.after(last, true, one())), stamp(last));
    assert.equal(source.after(last, false, one()), null);
    assert.deepEqual(stamps(source.all()), stamps(expected));
  }
  const filtered = daily('2025-01-01T09:00[Europe/Paris]', { bymonth: [1, 3], bymonthday: [-1, 1] });
  assert.deepEqual(stamps(new RuleSource(filtered).all()), stamps(reference(filtered)));
});

test('BYMONTH preserves the final daily cursor lookahead at the Temporal limit', () => {
  for (const zone of ['UTC', 'Asia/Tokyo']) {
    const end = Temporal.ZonedDateTime.from('+275760-09-13T00:00[' + zone + ']');
    const spec = daily(end.subtract({ days: 400 }).toString(), { interval: 400, bymonth: [8, 9], count: 1 });
    assert.deepEqual(stamps(new RuleSource(spec).all()), [stamp(spec.dtstart)]);
    assert.throws(() => new RuleSource({ ...spec, count: 2 }).all(), RangeError);
  }
});

test('daily BYMONTHDAY skips invalid days and counts coincident selectors once per date', () => {
  for (const zone of ['UTC', 'Europe/Paris', 'Asia/Kathmandu']) {
    const spec = daily('2024-01-30T09:00:00.123456789[' + zone + ']', {
      bymonth: [4, 2, 1, 2], bymonthday: [-31, 31, -1, 1, 30, -2, 31, -1], count: 11,
    });
    const dates = ['2024-01-30', '2024-01-31', '2024-02-01', '2024-02-28', '2024-02-29',
      '2024-04-01', '2024-04-29', '2024-04-30', '2025-01-01', '2025-01-30', '2025-01-31']
      .map(day => Temporal.ZonedDateTime.from(day + 'T09:00:00.123456789[' + zone + ']'));
    const source = new RuleSource(spec);
    const last = dates.at(-1).toInstant();
    const later = last.add({ hours: 24 * 365 });
    assert.equal(stamp(source.before(later, true, one())), stamp(last));
    assert.equal(source.after(last, false, one()), null);
    assert.deepEqual(stamps(source.iterateWindow({ after: last, inc: true }, one())), [stamp(last)]);
    assert.throws(() => source.between(dates[0].toInstant(), later, true, one()), limitError);
    for (const cached of [false, true]) {
      if (cached) assert.deepEqual(source.all(new CandidateBudget(dates.length)).map(String), dates.map(String));
      for (const [i, date] of dates.entries()) {
        const point = date.toInstant();
        assert.equal(source.occursAt(point, one()), true);
        assert.equal(stamp(source.before(point, false, one())), stamp(dates[i - 1]));
        assert.equal(stamp(source.after(point, false, one())), stamp(dates[i + 1]));
        assert.deepEqual(stamps(source.between(point, point, true, one())), [stamp(point)]);
      }
    }
  }
});

test('positive and negative February selectors repeat across Gregorian century exceptions', () => {
  // February 29 and the 29th day from the end of February each occur 97
  // times per 400 years. They select different days in a leap year.
  for (const zone of ['UTC', 'America/Chicago']) {
    const spec = daily('2000-02-01T09:00[' + zone + ']', { bymonth: [2], bymonthday: [29, -29], count: 389 });
    const source = new RuleSource(spec);
    const last = spec.dtstart.add({ years: 800 }).toInstant();
    assert.equal(stamp(source.after(last, true, one())), stamp(last));
    assert.equal(source.after(last, false, one()), null);
    const century = spec.dtstart.add({ years: 100 }).toInstant();
    assert.equal(stamp(source.after(century, true, one())), stamp(spec.dtstart.add({ years: 104 })));
    assert.equal(stamp(source.before(century, true, one())), stamp(spec.dtstart.add({ years: 96, days: 28 })));
  }
});

test('month days keep the daily interval, weekdays and per-day clock positions', () => {
  for (const zone of ['UTC', 'Europe/Paris']) {
    for (const interval of [1, 2, 7, 37]) {
      const spec = daily('1969-12-31T12:15:03.123456789[' + zone + ']', {
        interval, bymonth: interval === 2 ? [2, 4, 12] : undefined, bymonthday: [1, -1, 15, -16, -2],
        byweekday: [0, 2, 4].map(weekday => ({ weekday })),
        byhour: [8, 12, 19], byminute: [15, 0], bysetpos: [-1, 1, 3, 3], count: 19,
      });
      const expected = stamps(reference(spec));
      const source = new RuleSource(spec);
      assert.equal(source.allEpochNanoseconds(), undefined);
      for (const t of expected.flatMap(ns => [ns - 1n, ns, ns + 1n])) {
        const bound = Temporal.Instant.fromEpochNanoseconds(t);
        for (const inc of [false, true]) {
          assert.equal(stamp(source.after(bound, inc, one())), expected.find(ns => inc ? ns >= t : ns > t) ?? null);
          assert.equal(stamp(source.before(bound, inc, one())), expected.findLast(ns => inc ? ns <= t : ns < t) ?? null);
        }
      }
      assert.deepEqual(stamps(source.iterate()), expected);
      assert.deepEqual(stamps(source.all()), expected);
    }
  }
});

test('BYMONTHDAY resolves skipped dates and DST collisions after nominal selection', () => {
  const dateline = new RuleSource(daily('1994-11-30T09:00[Pacific/Kiritimati]', { bymonthday: [-1], count: 3 }));
  assert.deepEqual(dateline.all().map(date => date.toPlainDate().toString()), ['1994-11-30', '1995-01-01', '1995-01-31']);
  for (const [start, bymonthday] of [
    ['2011-12-29T09:00[Pacific/Apia]', [-3, -2, -1]],
    ['2025-03-09T03:15[America/Chicago]', [9, 10, -1]],
    ['2025-10-26T02:15+01:00[Europe/Paris]', [-6, -1]],
    ['2025-10-05T02:35[Australia/Lord_Howe]', [5, -1]],
  ]) {
    const spec = daily(start, { bymonthday, byhour: [2, 3], byminute: [0, 15, 30, 45], count: 350 });
    const expected = reference(spec);
    const source = new RuleSource(spec);
    for (const i of [349, 0, 1, 2, 6, 10, 248]) {
      const bound = expected[i].toInstant();
      assert.equal(stamp(source.after(bound, false, one())), stamp(expected[i + 1]));
      assert.equal(stamp(source.before(bound, false, one())), stamp(expected[i - 1]));
    }
    assert.deepEqual(source.all().map(String), expected.map(String));
  }
});

test('dense last-day grids preserve COUNT and streaming budgets beyond 32-bit ranks', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  const spec = daily('2025-01-31T00:00:00.000000001[UTC]', {
    bymonthday: [-1, 31], byhour: range(24), byminute: range(60), bysecond: range(60),
    count: 5000 * 12 * 86400 + 1,
  });
  const source = new RuleSource(spec);
  const last = spec.dtstart.add({ years: 5000 }).toInstant();
  const previous = last.subtract({ hours: 30 * 24, seconds: 1 });
  assert.equal(stamp(source.before(last, false, one())), stamp(previous));
  assert.equal(stamp(source.after(previous, false, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  const iterator = source.iterateWindow({ after: previous, inc: true }, one());
  assert.equal(stamp(iterator.next().value), stamp(previous));
  assert.throws(() => iterator.next(), limitError);
  assert.throws(() => source.all(one()), limitError);
});
