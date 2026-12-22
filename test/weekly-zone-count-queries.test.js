import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const weekdays = (...days) => days.map(weekday => ({ weekday }));
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const instant = ns => Temporal.Instant.fromEpochNanoseconds(ns);
const one = () => new CandidateBudget(1);

function weekly(start, options = {}) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'WEEKLY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, count: 10, ...options };
}

// Omitting COUNT forces ordinary calendar expansion. Stop at the same
// number of distinct instants, independently of the direct query path.
function reference(spec) {
  const dates = [];
  for (const date of new RuleSource({ ...spec, count: undefined }).iterate()) {
    dates.push(date);
    if (dates.length === spec.count) break;
  }
  return dates;
}

function check(spec) {
  const dates = reference(spec);
  const expected = stamps(dates);
  const source = new RuleSource(spec);
  const last = expected.at(-1);
  const probes = [last + 1n, stamp(spec.dtstart) - 1n, stamp(spec.dtstart),
    ...expected.flatMap(t => [t, t - 1n, t + 1n])];
  for (const cached of [false, true]) {
    if (cached) assert.deepEqual(source.all().map(String), dates.map(String));
    for (const t of probes) {
      const bound = instant(t);
      assert.equal(source.occursAt(bound), expected.includes(t));
      for (const inc of [false, true]) {
        const lower = expected.filter(ns => inc ? ns >= t : ns > t);
        const upper = expected.filter(ns => inc ? ns <= t : ns < t);
        assert.equal(stamp(source.after(bound, inc)), lower[0] ?? null);
        assert.equal(stamp(source.before(bound, inc)), upper.at(-1) ?? null);
        const window = { after: bound, before: instant(last), inc };
        const range = lower.filter(ns => inc || ns < last);
        assert.deepEqual(stamps(source.between(bound, window.before, inc)), range);
        assert.deepEqual(stamps(source.iterateWindow(window)), range);
      }
    }
    assert.deepEqual(stamps(source.iterate()), expected);
  }
  assert.equal(source.allEpochNanoseconds(), undefined);
}

test('weekly COUNT ranks complete weeks before clipping DTSTART and exact nanosecond bounds', () => {
  for (const wkst of [0, 2, 6]) {
    check(weekly('1969-12-31T12:15:00.123456789[Asia/Kathmandu]', {
      wkst, interval: 3, byweekday: weekdays(6, 2, 0, 2), byhour: [19, 9, 19], byminute: [15, 0],
      bysecond: [30, 0], bysetpos: [-1, 1, -3, 5, 1, 24, 26],
    }));
  }
  check(weekly('2026-03-01T02:30:00.123456789[America/Chicago]'));
  check(weekly('2026-03-08T03:15:00.123456789[America/Chicago]', {
    wkst: 6, byhour: [2, 3], byminute: [0, 30], bysetpos: [2, 3, 4],
  }));
  check(weekly('2026-10-25T02:15:00.123456789+01:00[Europe/Paris]', { byhour: [2, 3], byminute: [30] }));
  check(weekly('2026-10-04T02:35:00.999999999[Australia/Lord_Howe]', {
    byhour: [2, 3], byminute: [0, 15, 30, 40], byweekday: weekdays(6, 0),
  }));
});

test('weekly COUNT seeks over 50,000 periods and stops at the last local slot', () => {
  for (const tzid of ['America/Chicago', 'Europe/Paris', 'Australia/Lord_Howe', 'Asia/Kathmandu']) {
    const spec = weekly('2025-01-06T09:00:00.123456789[' + tzid + ']', {
      interval: 2, wkst: 6, byweekday: weekdays(4, 0, 2, 4), count: 150_003,
    });
    const source = new RuleSource(spec);
    const last = spec.dtstart.add({ weeks: 100_000, days: 4 });
    const target = last.toInstant();
    const later = target.add({ hours: 24 * 50 });
    assert.equal(source.after(target, true, one()).toString(), last.toString());
    assert.equal(source.after(target, false, one()), null);
    assert.equal(source.before(later, true, one()).toString(), last.toString());
    assert.equal(source.occursAt(target, one()), true);
    assert.deepEqual(stamps(source.between(target, later, true, one())), [stamp(last)]);
    assert.deepEqual(stamps(source.iterateWindow({ after: target, inc: true }, one())), [stamp(last)]);
  }
});

test('weekly COUNT merges a skipped Friday with Saturday across the week boundary', () => {
  const spec = weekly('2011-12-23T09:00[Pacific/Apia]', { wkst: 5, byweekday: weekdays(4, 5), count: 5 });
  const expected = ['2011-12-23', '2011-12-24', '2011-12-31', '2012-01-06', '2012-01-07']
    .map(day => Temporal.ZonedDateTime.from(day + 'T09:00[Pacific/Apia]'));
  const source = new RuleSource(spec);
  const shifted = expected[2].toInstant();
  assert.equal(stamp(source.after(shifted, false, one())), stamp(expected[3]));
  assert.equal(stamp(source.before(shifted, false, one())), stamp(expected[1]));
  assert.deepEqual(stamps(source.all(new CandidateBudget(5))), stamps(expected));
  assert.throws(() => source.all(new CandidateBudget(4)), { code: 'RECURRENCE_SEARCH_LIMIT' });
  check(spec);
});

test('weekly COUNT charges only requested slots across repeated DST collisions in either direction', () => {
  const spec = weekly('2024-01-07T02:30[America/Chicago]', {
    wkst: 6, byweekday: weekdays(6), byhour: [2, 3], byminute: [30], count: 1050,
  });
  const expected = stamps(reference(spec));
  const source = new RuleSource(spec);
  for (const i of [1049, 19, 820, 18, 0, 1048]) {
    const bound = instant(expected[i]);
    assert.equal(stamp(source.after(bound, true, one())), expected[i]);
    assert.equal(stamp(source.after(bound, false, one())), expected[i + 1] ?? null);
    assert.equal(stamp(source.before(bound, false, one())), expected[i - 1] ?? null);
  }
  assert.deepEqual(stamps(source.all()), expected);
});

test('weekly second grids skip duplicate hours and enforce streaming and materialization budgets', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  const source = new RuleSource(weekly('2025-01-05T00:00:00.123456789[America/Chicago]', {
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

test('weekly calendar filters keep their expansion and unreachable positions retain search limits', () => {
  check(weekly('2025-01-01T09:00[Europe/Paris]', { bymonth: [3, 5], byweekday: weekdays(0, 2) }));
  const impossible = new RuleSource(weekly('2025-01-01T09:00[Europe/Paris]', { bysetpos: [2] }));
  assert.throws(() => impossible.all(), { code: 'RECURRENCE_SEARCH_LIMIT' });
});

test('a later interval reaching the final partial week checks every selected weekday before COUNT', () => {
  const last = Temporal.ZonedDateTime.from('+275760-09-11T07:27:57[America/Chicago]');
  const start = last.subtract({ weeks: 52 });
  const spec = weekly(start.toString(), { interval: 52, byweekday: weekdays(4, 6), byhour: [12], count: 3 });
  assert.equal(new RuleSource({ ...spec, count: 2 }).all().length, 2);
  assert.throws(() => new RuleSource(spec).all(), RangeError);
  assert.throws(() => new RuleSource(spec).after(last.toInstant(), true), RangeError);
});
