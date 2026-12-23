import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource } from '../dist/engine.mjs';

const weekdays = (...days) => days.map(weekday => ({ weekday }));
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const instant = ns => Temporal.Instant.fromEpochNanoseconds(ns);
const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };

function yearly(start, options = {}) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'YEARLY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, count: 10, ...options };
}

// Traverse complete years independently of the COUNT index.
function reference(spec) {
  const dates = [];
  for (const date of new RuleSource({ ...spec, count: undefined }).iterate()) {
    dates.push(date);
    if (dates.length === spec.count) break;
  }
  return dates;
}

test('annual positions use the whole year before DTSTART clipping and preserve late-year nanoseconds', () => {
  const spec = yearly('1968-07-14T12:15:00.999999999[UTC]', {
    bymonth: [12, 1, 12], bymonthday: [1, -1, 31], byhour: [23, 8, 23], byminute: [59, 0],
    bysecond: [59, 0], bysetpos: [-1, 1, 2, -2, -1], interval: 3, count: 13,
  });
  const expected = stamps(reference(spec));
  assert.equal(instant(expected[1]).toString(), '1968-12-31T23:59:59.999999999Z');
  const source = new RuleSource(spec);
  assert.equal(source.allEpochNanoseconds(), undefined);
  const end = instant(expected.at(-1) + 1n);
  for (const cached of [false, true]) {
    if (cached) assert.deepEqual(stamps(source.all()), expected);
    for (const t of [stamp(spec.dtstart) - 1n, ...expected.flatMap(ns => [ns - 1n, ns, ns + 1n])]) {
      const bound = instant(t);
      assert.equal(source.occursAt(bound, one()), expected.includes(t));
      for (const inc of [false, true]) {
        const lower = expected.filter(ns => inc ? ns >= t : ns > t);
        assert.equal(stamp(source.after(bound, inc, one())), lower[0] ?? null);
        assert.equal(stamp(source.before(bound, inc, one())), expected.findLast(ns => inc ? ns <= t : ns < t) ?? null);
        assert.deepEqual(stamps(source.between(bound, end, inc)), lower);
        assert.deepEqual(stamps(source.iterateWindow({ after: bound, before: end, inc })), lower);
      }
    }
  }
  assert.deepEqual(stamps(source.iterate()), expected);
});

test('YEARLY COUNT jumps across leap centuries, BCE and small years without replaying matches', () => {
  for (const [start, options, perCycle] of [
    ['-000400-02-29', {}, 97],
    ['0000-02-29', { bymonth: [2], bymonthday: [29], interval: 4 }, 97],
    ['0000-12-31', { byyearday: [366] }, 97],
    ['0099-11-30', { interval: 5 }, 80],
    ['2000-12-31', { bymonth: [12], bymonthday: [-1] }, 400],
  ]) {
    const spec = yearly(start + 'T09:00:00.123456789[UTC]', { ...options, count: perCycle * 10 + 1 });
    const target = spec.dtstart.add({ years: 4000 }).toInstant();
    const later = target.add({ hours: 24 * 366 });
    const source = new RuleSource(spec);
    assert.equal(stamp(source.after(target, true, one())), stamp(target));
    assert.equal(source.after(target, false, one()), null);
    assert.equal(stamp(source.before(later, true, one())), stamp(target));
    assert.deepEqual(stamps(source.between(target, later, true, one())), [stamp(target)]);
    assert.deepEqual(stamps(source.iterateWindow({ after: target, inc: true }, one())), [stamp(target)]);
  }
});

test('annual ranking preserves ordinal scope, month intersections and year-day filters', () => {
  for (const selectors of [
    { byweekday: [{ weekday: 0, ordinal: 53 }] },
    { byweekday: [{ weekday: 1, ordinal: -2 }], interval: 7 },
    { bymonth: [2, 5, 6], byweekday: [{ weekday: 2, ordinal: -1 }], bysetpos: [2, -1] },
    { byweekday: weekdays(1, 3), bymonthday: [1, -1], bysetpos: [-2, 2], interval: 3 },
    { byyearday: [1, 60, -1, 366, -366], bymonth: [1, 2, 12], bysetpos: [-1, 2] },
    { byweekday: weekdays(0, 1, 2, 3, 4), bysetpos: [-1, 1], byhour: [8, 18] },
  ]) {
    const spec = yearly('2023-08-15T12:00[UTC]', { ...selectors, count: 16 });
    const dates = reference(spec);
    const source = new RuleSource(spec);
    for (const i of [15, 0, 7, 1, 14]) {
      const point = dates[i].toInstant();
      assert.equal(stamp(source.after(point, false, one())), stamp(dates[i + 1]));
      assert.equal(stamp(source.before(point, false, one())), stamp(dates[i - 1]));
    }
    assert.deepEqual(stamps(source.all()), stamps(dates));
  }
});

test('signed BYYEARDAY values resolve before clock positions and day 366 is skipped in common years', () => {
  const spec = yearly('2096-07-01T10:00[UTC]', {
    byyearday: [366, -1, 60, 1, -366, 60], byhour: [8, 18], bysetpos: [1, 3, -1], count: 16,
  });
  const expected = reference(spec);
  const source = new RuleSource(spec);
  const point = Temporal.Instant.from('2100-03-01T08:00Z');
  assert.equal(stamp(source.after(point, true, one())), stamp(point));
  assert.equal(stamp(source.before(point, false, one())), stamp(Temporal.Instant.from('2100-01-01T08:00Z')));
  assert.deepEqual(stamps(source.all()), stamps(expected));
  assert.deepEqual(expected.slice(0, 3).map(date => date.toInstant().toString()), [
    '2096-12-31T18:00:00Z', '2097-01-01T08:00:00Z', '2097-03-01T08:00:00Z',
  ]);
});

test('numbered week layouts include neighboring week years before ranking the civil year', () => {
  for (const wkst of [0, 6]) {
    const spec = yearly('1997-01-01T09:00[UTC]', {
      wkst, byweekno: [1, 53, -53, -1], byweekday: weekdays(0, 4, 6), bysetpos: [1, -1], count: 240,
    });
    const dates = reference(spec);
    const source = new RuleSource(spec);
    assert.equal(stamp(source.after(dates.at(-1).toInstant(), true, one())), stamp(dates.at(-1)));
    assert.deepEqual(stamps(source.iterate()), stamps(dates));
  }
});

test('dense annual clock grids charge only returned slots beyond 32-bit ranks', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  const spec = yearly('2000-01-01T00:00:00.000000001[UTC]', {
    byweekday: weekdays(...range(7)), byhour: range(24), byminute: range(60), bysecond: range(60),
    count: 146097 * 86400 + 1,
  });
  const source = new RuleSource(spec);
  const last = spec.dtstart.add({ years: 400 }).toInstant();
  const previous = last.subtract({ seconds: 1 });
  assert.equal(stamp(source.before(last, false, one())), stamp(previous));
  assert.equal(stamp(source.after(previous, false, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  assert.deepEqual(stamps(source.between(previous, last, true, new CandidateBudget(2))), stamps([previous, last]));
  assert.throws(() => source.between(previous, last, true, one()), limitError);
  const iterator = source.iterateWindow({ after: previous, inc: true }, one());
  assert.equal(stamp(iterator.next().value), stamp(previous));
  assert.throws(() => iterator.next(), limitError);
  assert.throws(() => source.all(one()), limitError);
});

test('yearly COUNT preserves empty cycles and cursor range errors at the final partial year', () => {
  const empty = yearly('2025-01-01T00:00[UTC]', { interval: 400, bymonth: [2], bymonthday: [29] });
  assert.deepEqual(new RuleSource(empty).all(), []);
  const spec = yearly('+275757-01-01T09:00[UTC]', { interval: 2, count: 2 });
  const bound = Temporal.Instant.from('+275760-01-01T00:00Z');
  assert.throws(() => new RuleSource(spec).after(bound, true), RangeError);
  assert.throws(() => new RuleSource(spec).all(), RangeError);
  assert.throws(() => new RuleSource({ ...spec, interval: 1, count: 5 }).before(bound, true), RangeError);
  assert.deepEqual(stamps(new RuleSource({ ...spec, count: 1 }).all()), [stamp(spec.dtstart)]);
});

test('named zones, Gregorian SKIP and Easter agree with ordinary YEARLY expansion', () => {
  for (const spec of [
    yearly('2024-03-10T03:30[America/Chicago]', { bymonth: [3], bymonthday: [10], byhour: [2, 3] }),
    yearly('2024-02-29T09:00[UTC]', { rscale: 'GREGORIAN', skip: 'BACKWARD' }),
    yearly('2024-01-01T09:00[UTC]', { byeaster: -2 }),
  ]) {
    assert.deepEqual(stamps(new RuleSource(spec).all()), stamps(reference(spec)));
  }
});

test('named annual rules seek the final local weekday across centuries with a one-result budget', () => {
  for (const zone of ['America/Chicago', 'Europe/Paris', 'Australia/Lord_Howe', 'Asia/Kathmandu']) {
    const spec = yearly('2025-01-01T09:00:00.123456789[' + zone + ']', {
      byweekday: weekdays(0, 1, 2, 3, 4), bysetpos: [-1], count: 726,
    });
    let last = spec.dtstart.with({ year: 2750, month: 12, day: 31 });
    while (last.dayOfWeek > 5) last = last.subtract({ days: 1 });
    const target = last.toInstant();
    const later = target.add({ hours: 24 * 50 });
    const source = new RuleSource(spec);
    assert.equal(source.after(target, true, one()).toString(), last.toString());
    assert.equal(source.after(target, false, one()), null);
    assert.equal(source.before(later, true, one()).toString(), last.toString());
    assert.equal(source.occursAt(target, one()), true);
    assert.deepEqual(stamps(source.between(target, later, true, one())), [stamp(last)]);
    assert.deepEqual(stamps(source.iterateWindow({ after: target, inc: true }, one())), [stamp(last)]);
  }
});

test('annual ranks merge a skipped December 31 with January 1 before applying COUNT', () => {
  // Kiritimati skipped the final day of 1994. Both nominal slots
  // resolve to the same instant even though they belong to different years.
  const local = day => Temporal.ZonedDateTime.from(day + 'T09:00[Pacific/Kiritimati]');
  const expected = ['1995-01-01', '1995-12-31', '1996-01-01', '1996-12-31'].map(local);
  for (const options of [
    { byyearday: [1, -1] },
    { bymonth: [1, 12], bymonthday: [1, -1], bysetpos: [-1, 1] },
  ]) {
    const source = new RuleSource(yearly('1994-12-01T09:00[Pacific/Kiritimati]', { ...options, count: 4 }));
    assert.equal(stamp(source.after(expected[0].toInstant(), false, one())), stamp(expected[1]));
    assert.equal(stamp(source.before(expected[1].toInstant(), false, one())), stamp(expected[0]));
    assert.equal(source.after(expected[3].toInstant(), false, one()), null);
    assert.deepEqual(source.all(new CandidateBudget(4)).map(String), expected.map(String));
  }
  const weeks = yearly('1994-12-01T09:00[Pacific/Kiritimati]', { byweekno: [-1], byweekday: weekdays(5, 6) });
  const dates = reference(weeks);
  assert.equal(stamp(dates[0]), stamp(expected[0]));
  assert.deepEqual(stamps(new RuleSource(weeks).iterate()), stamps(dates));
});

test('a shifted annual endpoint keeps its original year and INTERVAL phase', () => {
  // A single selected slot shifts into January without a January slot to absorb it.
  const source = new RuleSource(yearly('1992-01-01T09:00[Pacific/Kiritimati]', {
    byyearday: [-1], interval: 2, count: 3,
  }));
  const shifted = Temporal.ZonedDateTime.from('1995-01-01T09:00[Pacific/Kiritimati]');
  assert.equal(stamp(source.after(shifted.toInstant(), true, one())), stamp(shifted));
  assert.deepEqual(source.all().map(date => date.toPlainDate().toString()), ['1992-12-31', '1995-01-01', '1996-12-31']);
});

test('signed year days handle adjacent slots within a year and distant leap cycles', () => {
  // December 30 and 31 of 2011 resolve to the same local date in Apia.
  const apia = new RuleSource(yearly('2011-01-01T09:00[Pacific/Apia]', { byyearday: [364, -1], count: 3 }));
  assert.deepEqual(apia.all(new CandidateBudget(3)).map(date => date.toPlainDate().toString()),
    ['2011-12-31', '2012-12-29', '2012-12-31']);
  const spec = yearly('2000-02-29T09:00:00.123456789[Europe/Paris]', {
    byyearday: [60, -1, 366], count: 1601,
  });
  const last = spec.dtstart.add({ years: 800 }).toInstant();
  const source = new RuleSource(spec);
  assert.equal(stamp(source.after(last, true, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  const previous = spec.dtstart.with({ year: 2799, month: 12, day: 31 });
  assert.equal(stamp(source.before(last, false, one())), stamp(previous));
});

test('annual clock positions resolve before clipping gaps, overlaps and nanosecond bounds', () => {
  for (const [start, month, day] of [
    ['2026-03-08T03:15:00.999999999[America/Chicago]', 3, 8],
    ['2026-10-25T02:15:00.999999999+01:00[Europe/Paris]', 10, 25],
    ['2026-10-04T02:35:00.999999999[Australia/Lord_Howe]', 10, 4],
  ]) {
    const spec = yearly(start, {
      bymonth: [month], bymonthday: [day], byhour: [2, 3], byminute: [0, 15, 30, 40],
      bysetpos: [1, 2, 3, 4, 5, 6, -1, 1], count: 18,
    });
    const expected = stamps(reference(spec));
    const source = new RuleSource(spec);
    for (const cached of [false, true]) {
      if (cached) assert.deepEqual(stamps(source.all()), expected);
      for (const t of expected.flatMap(ns => [ns - 1n, ns, ns + 1n])) {
        const bound = instant(t);
        assert.equal(source.occursAt(bound, one()), expected.includes(t));
        for (const inc of [false, true]) {
          const lower = expected.filter(ns => inc ? ns >= t : ns > t);
          assert.equal(stamp(source.after(bound, inc, one())), lower[0] ?? null);
          assert.equal(stamp(source.before(bound, inc, one())), expected.findLast(ns => inc ? ns <= t : ns < t) ?? null);
          assert.deepEqual(stamps(source.iterateWindow({ after: bound, inc })), lower);
        }
      }
    }
  }
});

test('annual COUNT tracks repeated spring collisions for queries in either order', () => {
  const spec = yearly('2025-01-01T09:00[America/Chicago]', {
    bymonth: [3], byweekday: [{ weekday: 6, ordinal: 2 }], byhour: [2, 3], byminute: [30], count: 100,
  });
  const expected = reference(spec);
  const source = new RuleSource(spec);
  for (const i of [99, 0, 68, 3, 98, 1]) {
    const bound = expected[i].toInstant();
    assert.equal(stamp(source.after(bound, true, one())), stamp(expected[i]));
    assert.equal(stamp(source.before(bound, false, one())), stamp(expected[i - 1]));
    assert.equal(stamp(source.after(bound, false, one())), stamp(expected[i + 1]));
  }
  assert.deepEqual(stamps(source.all(new CandidateBudget(100))), stamps(expected));
  assert.throws(() => source.all(new CandidateBudget(99)), limitError);
});

test('dense annual second grids count distinct instants and enforce streaming budgets', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  // Each selected March Sunday has 23 hours. The last slot is the first
  // second after the spring jump on the 26th selected day.
  const source = new RuleSource(yearly('2025-01-01T00:00:00.123456789[America/Chicago]', {
    bymonth: [3], byweekday: [{ weekday: 6, ordinal: 2 }],
    byhour: range(24), byminute: range(60), bysecond: range(60), count: 25 * 23 * 3600 + 7201,
  }));
  const last = Temporal.Instant.from('2050-03-13T08:00:00.123456789Z');
  const previous = last.subtract({ seconds: 1 });
  assert.equal(stamp(source.before(last, false, one())), stamp(previous));
  assert.equal(stamp(source.after(previous, false, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  assert.deepEqual(stamps(source.between(previous, last, true, new CandidateBudget(2))), stamps([previous, last]));
  const iterator = source.iterateWindow({ after: previous, inc: true }, one());
  assert.equal(stamp(iterator.next().value), stamp(previous));
  assert.throws(() => iterator.next(), limitError);
  assert.throws(() => source.all(one()), limitError);
});

test('annual zone collisions cannot extend COUNT into the last partial Temporal year', () => {
  const spec = yearly('+275759-01-01T09:00[America/Chicago]', {
    bymonth: [3], byweekday: [{ weekday: 6, ordinal: 2 }], byhour: [2, 3], count: 2,
  });
  assert.throws(() => new RuleSource(spec).all(), RangeError);
  assert.equal(new RuleSource({ ...spec, count: 1 }).all().length, 1);
});
