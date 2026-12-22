import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const weekdays = (...days) => days.map(weekday => ({ weekday }));
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const one = () => new CandidateBudget(1);

function daily(start, options = {}) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'DAILY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, count: 10, ...options };
}

// Compare against ordinary traversal without a COUNT index.
function reference(spec) {
  const dates = [];
  for (const date of new RuleSource({ ...spec, count: undefined }).iterate()) {
    dates.push(date);
    if (dates.length === spec.count) break;
  }
  return dates;
}

test('daily positions apply separately to every matching day before clipping DTSTART', () => {
  for (const interval of [1, 2, 3, 7, 8, 14]) {
    const spec = daily('1969-12-31T12:15:00.123456789[Asia/Kathmandu]', {
      interval, byweekday: weekdays(6, 2, 0, 2), byhour: [19, 9, 19], byminute: [15, 0],
      bysecond: [30, 0], bysetpos: [-1, 1, -3, 5, 1, 8, 9],
    });
    const dates = reference(spec);
    const expected = stamps(dates);
    const source = new RuleSource(spec);
    assert.deepEqual(stamps(source.iterate()), expected);
    assert.equal(source.allEpochNanoseconds(), undefined);
    const end = dates.at(-1).toInstant().add({ nanoseconds: 1 });
    for (const cached of [false, true]) {
      if (cached) assert.deepEqual(source.all().map(String), dates.map(String));
      for (const t of [stamp(spec.dtstart), ...expected.flatMap(ns => [ns - 1n, ns, ns + 1n])]) {
        const bound = Temporal.Instant.fromEpochNanoseconds(t);
        assert.equal(source.occursAt(bound), expected.includes(t));
        for (const inc of [false, true]) {
          const lower = expected.filter(ns => inc ? ns >= t : ns > t);
          assert.equal(stamp(source.after(bound, inc)), lower[0] ?? null);
          assert.equal(stamp(source.before(bound, inc)), expected.findLast(ns => inc ? ns <= t : ns < t) ?? null);
          assert.deepEqual(stamps(source.between(bound, end, inc)), lower);
          assert.deepEqual(stamps(source.iterateWindow({ after: bound, before: end, inc })), lower);
        }
      }
    }
  }
});

test('daily COUNT seeks by local day across skipped weekdays and stops at the last rank', () => {
  for (const zone of ['America/Chicago', 'Europe/Paris', 'Australia/Lord_Howe', 'Asia/Kathmandu']) {
    // Every two days from Monday visits Monday, Wednesday and Friday
    // exactly once each per fortnight.
    const spec = daily('2025-01-06T09:00:00.123456789[' + zone + ']', {
      interval: 2, byweekday: weekdays(4, 0, 2, 4), count: 60_003,
    });
    const last = spec.dtstart.add({ days: 20_000 * 14 + 4 });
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

test('daily COUNT counts a skipped Apia date once and keeps the original interval phase', () => {
  for (const [interval, calendarDays] of [
    [1, ['2011-12-28', '2011-12-29', '2011-12-31', '2012-01-01']],
    [2, ['2011-12-28', '2011-12-31', '2012-01-01', '2012-01-03']],
  ]) {
    const spec = daily('2011-12-28T09:00[Pacific/Apia]', { interval, count: 4 });
    const expected = calendarDays.map(day => Temporal.ZonedDateTime.from(day + 'T09:00[Pacific/Apia]'));
    const source = new RuleSource(spec);
    const shifted = Temporal.Instant.from('2011-12-30T19:00Z');
    assert.equal(stamp(source.after(shifted, false, one())), stamp(Temporal.ZonedDateTime.from('2012-01-01T09:00[Pacific/Apia]')));
    assert.deepEqual(stamps(source.all(new CandidateBudget(4))), stamps(expected));
    assert.throws(() => source.all(one()), { code: 'RECURRENCE_SEARCH_LIMIT' });
  }
});

test('daily COUNT preserves partial gaps, overlaps and repeated DST collisions in either direction', () => {
  for (const start of ['2026-03-08T03:15[America/Chicago]', '2026-10-25T02:15+01:00[Europe/Paris]',
    '2026-10-04T02:35[Australia/Lord_Howe]']) {
    const spec = daily(start, { byhour: [2, 3], byminute: [0, 15, 30, 40], bysetpos: [1, 2, 3, 4, 5, 6], count: 2500 });
    const expected = stamps(reference(spec));
    const source = new RuleSource(spec);
    for (const i of [2499, 0, 2190, 1, 2, 3, 4, 2489]) {
      const bound = Temporal.Instant.fromEpochNanoseconds(expected[i]);
      assert.equal(stamp(source.after(bound, true, one())), expected[i]);
      assert.equal(stamp(source.before(bound, false, one())), expected[i - 1] ?? null);
      assert.equal(stamp(source.after(bound, false, one())), expected[i + 1] ?? null);
    }
    assert.deepEqual(stamps(source.all()), expected);
  }
});

test('a dense daily second grid enforces materialization and streaming budgets after clock changes', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  const source = new RuleSource(daily('2025-01-01T00:00:00.123456789[America/Chicago]', {
    count: 1_000_000_000, byhour: range(24), byminute: range(60), bysecond: range(60),
  }));
  const point = Temporal.Instant.from('2050-03-13T08:00:00.123456789Z');
  const next = point.add({ seconds: 1 });
  assert.equal(stamp(source.before(point, false, one())), stamp(point) - 1_000_000_000n);
  assert.equal(stamp(source.after(point, false, one())), stamp(next));
  assert.deepEqual(stamps(source.between(point, next, true, new CandidateBudget(2))), stamps([point, next]));
  assert.throws(() => source.between(point, next, true, one()), { code: 'RECURRENCE_SEARCH_LIMIT' });
  assert.throws(() => source.all(one()), { code: 'RECURRENCE_SEARCH_LIMIT' });
  const engine = new SetEngine({ kind: 'source', source }, 1);
  const iter = engine.iterateWindow({ after: point, inc: false });
  assert.equal(stamp(iter.next().value), stamp(next));
  assert.throws(() => iter.next(), { code: 'RECURRENCE_SEARCH_LIMIT' });
});

test('daily date filters match traversal and unreachable weekdays or positions retain general search', () => {
  const start = '2025-01-06T09:00[Europe/Paris]';
  const filtered = daily(start, { bymonth: [3], bymonthday: [1, 2], count: 4 });
  assert.deepEqual(stamps(new RuleSource(filtered).all()), stamps(reference(filtered)));
  for (const options of [{ byweekday: weekdays(1), interval: 7 }, { bysetpos: [2] }]) {
    const spec = daily(start, options);
    const source = new RuleSource(spec);
    assert.deepEqual(source.between(spec.dtstart.toInstant(), spec.dtstart.add({ days: 30 }).toInstant(), true), []);
    assert.throws(() => source.all(), { code: 'RECURRENCE_SEARCH_LIMIT' });
  }
});

test('daily COUNT keeps the final cursor lookahead within the Temporal range', () => {
  const limit = Temporal.ZonedDateTime.from('+275760-09-13T00:00[Asia/Tokyo]');
  const start = limit.subtract({ days: 400 }).toString();
  const spec = daily(start, { interval: 400, count: 1 });
  assert.deepEqual(stamps(new RuleSource(spec).all()), [stamp(spec.dtstart)]);
  assert.throws(() => new RuleSource({ ...spec, count: 2 }).all(), RangeError);
});
