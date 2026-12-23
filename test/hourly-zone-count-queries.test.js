import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };

function hourly(start, options = {}) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'HOURLY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, count: 10, ...options };
}

// Traverse the unbounded calendar rule without using a COUNT index.
function reference(spec) {
  const dates = [];
  for (const date of new RuleSource({ ...spec, count: undefined }).iterate()) {
    dates.push(date);
    if (dates.length === spec.count) break;
  }
  return dates;
}

test('hourly COUNT seeks the final local hour across multiple spring gaps and autumn folds', () => {
  for (const [zone, skipped] of [['America/Chicago', 10], ['Europe/Paris', 10], ['Asia/Kathmandu', 0]]) {
    // Every one-hour spring gap merges a pair of slots. A repeated hour
    // contributes only its earlier passage, just like an ordinary hour.
    const spec = hourly('2015-01-01T09:10:11.123456789[' + zone + ']', { count: 3653 * 24 - skipped + 1 });
    const last = spec.dtstart.add({ years: 10 });
    const point = last.toInstant();
    const later = point.add({ hours: 24 });
    const source = new RuleSource(spec);
    assert.equal(source.after(point, true, one()).toString(), last.toString());
    assert.equal(source.after(point, false, one()), null);
    assert.equal(source.before(later, true, one()).toString(), last.toString());
    assert.equal(source.occursAt(point, one()), true);
    assert.deepEqual(stamps(source.between(point, later, true, one())), [stamp(last)]);
    assert.deepEqual(stamps(source.iterateWindow({ after: point, inc: true }, one())), [stamp(last)]);
    assert.equal(source.allEpochNanoseconds(), undefined);
  }
});

test('hourly positions rank distinct minutes and seconds per eligible hour before clipping DTSTART', () => {
  for (const interval of [1, 5, 24, 25, 168]) {
    const spec = hourly('1969-12-31T12:15:00.123456789[Asia/Kathmandu]', {
      interval, byweekday: [6, 2, 0, 2].map(weekday => ({ weekday })), byhour: [20, 7, 12, 12],
      byminute: [30, 0, 15, 30], bysecond: [40, 0, 40], bysetpos: [-1, 1, -3, 1, 6, 7],
    });
    const dates = reference(spec);
    const expected = stamps(dates);
    const source = new RuleSource(spec);
    assert.deepEqual(stamps(source.iterate()), expected);
    const end = dates.at(-1).toInstant().add({ nanoseconds: 1 });
    for (const cached of [false, true]) {
      if (cached) assert.deepEqual(source.all().map(String), dates.map(String));
      for (const t of [stamp(spec.dtstart), ...expected.flatMap(ns => [ns - 1n, ns, ns + 1n])]) {
        const bound = Temporal.Instant.fromEpochNanoseconds(t);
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
  }
});

test('hourly COUNT preserves phase, merges gaps and clips an ambiguous DTSTART by instant', () => {
  for (const [start, interval] of [
    ['2026-03-08T00:15[America/Chicago]', 2],
    ['2026-10-25T02:15+01:00[Europe/Paris]', 1],
    ['2026-10-04T01:15[Australia/Lord_Howe]', 1],
    ['2026-10-04T02:35[Australia/Lord_Howe]', 1],
    ['2011-12-29T22:15[Pacific/Apia]', 1],
    ['2011-12-29T22:15[Pacific/Apia]', 5],
  ]) {
    const spec = hourly(start, { interval, byminute: [0, 5, 15, 30, 40], count: 150 });
    const dates = reference(spec);
    const expected = stamps(dates);
    const source = new RuleSource(spec);
    for (const i of [149, 0, 120, 1, 2, 5, 6, 7, 8, 9, 10, 78]) {
      const bound = dates[i].toInstant();
      assert.equal(stamp(source.after(bound, true, one())), expected[i]);
      assert.equal(stamp(source.before(bound, false, one())), expected[i - 1] ?? null);
      assert.equal(stamp(source.after(bound, false, one())), expected[i + 1] ?? null);
    }
    assert.deepEqual(stamps(source.all(new CandidateBudget(150))), expected);
    assert.throws(() => source.all(one()), limitError);
  }
});

test('hourly month filters use midnight boundaries without restarting the interval or weekday cycle', () => {
  for (const interval of [1, 5, 6, 25]) {
    const spec = hourly('2024-01-31T22:30[Europe/Paris]', {
      interval, bymonth: [1, 2, 3, 3], bymonthday: [1, -1, 31, -2], byminute: [0, 30],
      byweekday: interval === 25 ? [{ weekday: 2 }, { weekday: 4 }] : undefined, count: 60,
    });
    const dates = reference(spec);
    const source = new RuleSource(spec);
    const last = dates.at(-1).toInstant();
    assert.equal(stamp(source.after(last, true, one())), stamp(last));
    assert.equal(source.after(last, false, one()), null);
    assert.deepEqual(stamps(source.all()), stamps(dates));
  }
});

test('hourly month filters repeat across a Gregorian cycle starting mid-day', () => {
  const spec = hourly('2000-02-29T22:30[Asia/Kathmandu]', {
    bymonth: [2], bymonthday: [-1], count: 400 * 24 + 3,
  });
  const source = new RuleSource(spec);
  // Two slots in 2000, then 400 complete last days of February.
  const last = Temporal.Instant.from('2401-02-27T18:45Z');
  assert.equal(stamp(source.after(last, true, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  assert.equal(source.before(last, false, one()).toPlainDateTime().toString(), '2400-02-29T23:30:00');
});

test('dense hourly COUNT grids charge only distinct returned slots to shared budgets', () => {
  const range = Array.from({ length: 60 }, (_, i) => i);
  const source = new RuleSource(hourly('2025-01-01T00:00:00.123456789[America/Chicago]', {
    count: 1_000_000_000, byminute: range, bysecond: range,
  }));
  const point = Temporal.Instant.from('2050-03-13T08:00:00.123456789Z');
  const next = point.add({ seconds: 1 });
  assert.equal(stamp(source.before(point, false, one())), stamp(point) - 1_000_000_000n);
  assert.deepEqual(stamps(source.between(point, next, true, new CandidateBudget(2))), stamps([point, next]));
  assert.throws(() => source.between(point, next, true, one()), limitError);
  assert.throws(() => source.all(one()), limitError);
  const engine = new SetEngine({ kind: 'source', source }, 1);
  const iter = engine.iterateWindow({ after: point, inc: false });
  assert.equal(stamp(iter.next().value), stamp(next));
  assert.throws(() => iter.next(), limitError);
});

test('unreachable hourly clocks, empty positions and ordinal weekdays retain general traversal', () => {
  const start = '2025-01-06T09:00[Europe/Paris]';
  assert.deepEqual(new RuleSource(hourly(start, { interval: 2, byhour: [8] })).all(), []);
  const ordinal = hourly(start, { byweekday: [{ weekday: 0, ordinal: 2 }] });
  assert.deepEqual(stamps(new RuleSource(ordinal).all()), stamps(reference(ordinal)));
  const empty = hourly(start, { bysetpos: [2] });
  const source = new RuleSource(empty);
  assert.deepEqual(source.between(empty.dtstart.toInstant(), empty.dtstart.add({ hours: 24 }).toInstant(), true), []);
  assert.throws(() => source.all(one()), limitError);
});

test('hourly COUNT keeps the final cursor lookahead and bounded range checks', () => {
  const spec = hourly('+275759-12-31T00:00[America/Chicago]', { interval: 3072, count: 1, bymonth: [9] });
  const bound = Temporal.Instant.from('+275760-09-11T00:00Z');
  const source = new RuleSource(spec);
  assert.equal(source.before(bound, true), null);
  assert.deepEqual(source.between(spec.dtstart.toInstant(), bound, true), []);
  assert.throws(() => source.all(), RangeError);
});
