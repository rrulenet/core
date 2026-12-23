import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };
const weekdays = (...days) => days.map(weekday => ({ weekday }));

function secondly(start, options = {}) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'SECONDLY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, count: 10, ...options };
}

// Omit COUNT to force ordinary traversal for the reference set.
function reference(spec) {
  const dates = [];
  for (const date of new RuleSource({ ...spec, count: undefined }).iterate()) {
    dates.push(date);
    if (dates.length === spec.count) break;
  }
  return dates;
}

test('secondly COUNT seeks beyond 32-bit ranks on a dense weekday grid', () => {
  const spec = secondly('2025-01-06T00:00:00.123456789[Asia/Kathmandu]', {
    byweekday: weekdays(4, 0, 1, 2, 3, 0), count: 10_000 * 5 * 86_400 + 1,
  });
  const last = spec.dtstart.add({ weeks: 10_000 });
  const point = last.toInstant();
  const prior = last.subtract({ days: 2, seconds: 1 });
  const later = point.add({ hours: 24 });
  const source = new RuleSource(spec);
  assert.equal(source.after(point, true, one()).toString(), last.toString());
  assert.equal(source.after(point, false, one()), null);
  assert.equal(stamp(source.before(point, false, one())), stamp(prior));
  assert.equal(stamp(source.before(later, true, one())), stamp(last));
  assert.equal(source.occursAt(point, one()), true);
  assert.deepEqual(stamps(source.between(point, later, true, one())), [stamp(last)]);
  assert.deepEqual(stamps(source.iterateWindow({ after: point, inc: true }, one())), [stamp(last)]);
  assert.equal(source.allEpochNanoseconds(), undefined);
});

test('BYSECOND filters the interval without expanding seconds or resetting at midnight', () => {
  const spec = secondly('1969-12-31T23:59:54.123456789[Asia/Kathmandu]', {
    interval: 7, byhour: [23, 0, 0], byminute: [59, 0], bysecond: [54, 15, 8, 0, 1, 8],
    bysetpos: [-1, 1, 1, 2], count: 4,
  });
  const expected = [0, 7, 14, 21].map(seconds => stamp(spec.dtstart.add({ seconds })));
  const source = new RuleSource(spec);
  assert.deepEqual(stamps(source.iterate()), expected);
  const end = Temporal.Instant.fromEpochNanoseconds(expected.at(-1) + 1n);
  for (const cached of [false, true]) {
    if (cached) assert.deepEqual(stamps(source.all()), expected);
    for (const t of expected.flatMap(ns => [ns - 1n, ns, ns + 1n])) {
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
});

test('secondly positions and clock filters preserve phase across disjoint runs', () => {
  for (const interval of [1, 7, 15, 60, 61, 3600, 604800]) {
    const spec = secondly('2025-01-03T23:59:55[Europe/Paris]', {
      interval, byweekday: weekdays(0, 2, 4), byhour: [0, 12, 23], byminute: [0, 2, 59],
      bysecond: [0, 1, 5, 13, 30, 55, 59], count: 15,
    });
    const dates = reference(spec);
    const source = new RuleSource(spec);
    for (const i of [14, 1, 0, 9, 3]) {
      const bound = dates[i].toInstant();
      assert.equal(stamp(source.after(bound, true, one())), stamp(dates[i]));
      assert.equal(stamp(source.before(bound, false, one())), stamp(dates[i - 1]));
      assert.equal(stamp(source.after(bound, false, one())), stamp(dates[i + 1]));
    }
    assert.deepEqual(source.all().map(String), dates.map(String));
  }
});

test('secondly COUNT merges shifted seconds only when they coincide with another reachable slot', () => {
  for (const [start, interval] of [
    ['2026-03-08T01:59:51[America/Chicago]', 1],
    ['2026-03-08T01:59:51[America/Chicago]', 7],
    ['2026-10-04T01:59:51[Australia/Lord_Howe]', 7],
    ['2011-12-29T23:59:51[Pacific/Apia]', 90],
    ['2011-12-29T23:59:51[Pacific/Apia]', 91],
  ]) {
    const spec = secondly(start, { interval, count: 100 });
    const dates = reference(spec);
    const source = new RuleSource(spec);
    for (const i of [99, 0, 1, 2, 8, 9, 10, 52]) {
      const point = dates[i].toInstant();
      assert.equal(stamp(source.after(point, true, one())), stamp(dates[i]));
      assert.equal(stamp(source.before(point, false, one())), stamp(dates[i - 1]));
    }
    assert.deepEqual(source.all(new CandidateBudget(100)).map(String), dates.map(String));
    assert.throws(() => source.all(one()), limitError);
  }
});

test('secondly queries exclude the second passage through a fold even when DTSTART is in it', () => {
  const point = Temporal.Instant.from('2026-10-25T01:15Z');
  const spec = secondly('2026-10-25T02:59:57+02:00[Europe/Paris]', { count: 4 });
  const source = new RuleSource(spec);
  const last = Temporal.Instant.from('2026-10-25T02:00Z');
  assert.equal(stamp(source.after(point, true, one())), stamp(last));
  assert.equal(stamp(source.before(point, true, one())), stamp(Temporal.Instant.from('2026-10-25T00:59:59Z')));
  assert.equal(source.occursAt(point, one()), false);
  const late = new RuleSource(secondly('2026-10-25T02:15+01:00[Europe/Paris]', { count: 1 }));
  assert.deepEqual(stamps(late.all(one())), [stamp(last)]);
});

test('secondly month filters preserve the Gregorian repeat and signed month days', () => {
  const spec = secondly('2000-02-29T23:59:58[Asia/Kathmandu]', {
    bymonth: [2], bymonthday: [-1, 29], count: 400 * 86_400 + 3,
  });
  const source = new RuleSource(spec);
  const last = Temporal.Instant.from('2401-02-27T18:15:00Z');
  assert.equal(stamp(source.after(last, true, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  assert.equal(source.before(last, false, one()).toPlainDateTime().toString(), '2400-02-29T23:59:59');
});

test('secondly queries charge shared budgets only for returned instants after many transitions', () => {
  const source = new RuleSource(secondly('2025-01-01T00:00:00.123456789[America/Chicago]', { count: 1_000_000_000 }));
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

test('unreachable seconds, impossible positions and incomplete final periods keep general search behavior', () => {
  const start = '2025-01-06T09:00:01[Europe/Paris]';
  assert.deepEqual(new RuleSource(secondly(start, { interval: 2, bysecond: [0] })).all(), []);
  const empty = secondly(start, { bysetpos: [2] });
  const source = new RuleSource(empty);
  assert.deepEqual(source.between(empty.dtstart.toInstant(), empty.dtstart.add({ minutes: 1 }).toInstant(), true), []);
  assert.throws(() => source.all(one()), limitError);
  const spec = secondly('+275759-12-31T00:00[America/Chicago]', { interval: 11059200, count: 1, bymonth: [9] });
  const last = new RuleSource(spec);
  assert.equal(last.before(Temporal.Instant.from('+275760-09-11T00:00Z'), true), null);
  assert.throws(() => last.all(), RangeError);
});
