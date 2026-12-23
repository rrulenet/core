import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const weekdays = (...days) => days.map(weekday => ({ weekday }));

function utc(freq, start, options) {
  return { freq, dtstart: Temporal.ZonedDateTime.from(start + '[UTC]'), tzid: 'UTC', wkst: 0, interval: 1, ...options };
}

// Check unprimed queries before all() can populate a complete result cache.
function check(spec, dates) {
  const count = dates.length;
  const source = new RuleSource({ ...spec, count });
  const expected = stamps(dates);
  const end = dates.at(-1).toInstant();
  for (const cached of [false, true]) {
    if (cached) assert.deepEqual(source.all(new CandidateBudget(count)).map(String), dates.map(String));
    for (const t of expected.flatMap(ns => [ns - 1n, ns, ns + 1n])) {
      const bound = Temporal.Instant.fromEpochNanoseconds(t);
      assert.equal(source.occursAt(bound, one()), expected.includes(t));
      for (const inc of [false, true]) {
        const first = expected.find(ns => inc ? ns >= t : ns > t);
        const last = expected.findLast(ns => inc ? ns <= t : ns < t);
        assert.equal(stamp(source.after(bound, inc, one())), first ?? null);
        assert.equal(stamp(source.before(bound, inc, one())), last ?? null);
        const window = expected.filter(ns => inc ? ns >= t : ns > t && ns < stamp(end));
        const budget = () => new CandidateBudget(Math.max(1, window.length));
        assert.deepEqual(stamps(source.between(bound, end, inc, budget())), window);
        assert.deepEqual(stamps(source.iterateWindow({ after: bound, before: end, inc }, budget())), window);
      }
    }
  }
  assert.deepEqual(stamps(source.iterate(new CandidateBudget(count))), expected);
  assert.throws(() => source.all(one()), limitError);
  const epochs = source.allEpochNanoseconds(new CandidateBudget(count));
  assert.deepEqual(epochs, expected);
  assert(Object.isFrozen(epochs));
  assert.throws(() => source.allEpochNanoseconds(one()), limitError);
}

test('UTC hourly positions rank distinct minute and second pairs before clipping the first hour', () => {
  const spec = utc('HOURLY', '1969-12-31T23:40:00.123456789', {
    interval: 3, byhour: [2, 5, 23], byminute: [45, 0, 45], bysecond: [30, 0, 30], bysetpos: [-1, 1, 4, 9],
  });
  const hour = spec.dtstart.with({ minute: 0 });
  check(spec, [2730, 10800, 13530, 21600, 24330, 86400].map(seconds => hour.add({ seconds })));
});

test('UTC minutely filters and positions preserve the seven-minute phase across midnight', () => {
  const spec = utc('MINUTELY', '2025-01-01T23:54:31.123456789', {
    interval: 7, byminute: [54, 1, 8, 22], bysecond: [5, 55, 30, 5], bysetpos: [2, -1, -2],
  });
  const minute = spec.dtstart.with({ second: 0 });
  check(spec, [55, 450, 475, 870, 895, 1710, 1735].map(seconds => minute.add({ seconds })));
});

test('UTC secondly filters select each reachable second only once', () => {
  const spec = utc('SECONDLY', '1969-12-31T23:59:54.999999999', {
    interval: 7, bysecond: [54, 1, 0, 8, 8, 22], bysetpos: [-1, 1, 2],
  });
  check(spec, [0, 7, 14, 28].map(seconds => spec.dtstart.add({ seconds })));
});

test('UTC daily positions restart on each reachable weekday within a multi-day cycle', () => {
  const spec = utc('DAILY', '2025-01-01T09:00:00.123456789', {
    interval: 2, byweekday: weekdays(0, 2, 4), byhour: [8, 12, 17], bysetpos: [1, -1, 3],
  });
  check(spec, [8, 47, 56, 287, 296].map(hours => spec.dtstart.add({ hours })));
});

test('UTC weekly positions span the whole WKST week before clipping at DTSTART', () => {
  const spec = utc('WEEKLY', '2025-01-01T09:00:00.123456789', {
    interval: 2, wkst: 6, byweekday: weekdays(0, 4, 6, 4), byhour: [8, 17], bysetpos: [1, -1, -6],
  });
  check(spec, [56, 263, 392, 599].map(hours => spec.dtstart.add({ hours })));
});

test('UTC filtered seconds seek past 32-bit ranks and share a window budget', () => {
  const spec = utc('SECONDLY', '2000-01-01T00:00:00.123456789', {
    bysecond: [0, 15, 30, 45], count: 4_320_000_001,
  });
  const source = new RuleSource(spec);
  const end = spec.dtstart.add({ days: 750_000 }).toInstant();
  const prior = end.subtract({ seconds: 15 });
  assert.equal(stamp(source.after(prior, false, one())), stamp(end));
  assert.equal(source.after(end, false, one()), null);
  assert.equal(stamp(source.before(end, false, one())), stamp(prior));
  assert.throws(() => source.between(prior, end, true, one()), limitError);
  const engine = new SetEngine({ kind: 'source', source }, 1);
  const iterator = engine.iterateWindow({ after: prior, inc: true });
  assert.equal(stamp(iterator.next().value), stamp(prior));
  assert.throws(() => iterator.next(), limitError);
});

test('UTC subdaily month filters count overlapping signed days once across a Gregorian cycle', () => {
  for (const [freq, slots, clock] of [
    ['HOURLY', 48, { byminute: [0, 30] }],
    ['MINUTELY', 2880, { bysecond: [0, 30] }],
    ['SECONDLY', 5760, { bysecond: [0, 15, 30, 45] }],
  ]) {
    const source = new RuleSource(utc(freq, '2000-02-29T00:00', {
      ...clock, bymonth: [2], bymonthday: [29, -1], count: 400 * slots + 1,
    }));
    const last = Temporal.Instant.from('2400-02-29T00:00Z');
    assert.equal(stamp(source.after(last, true, one())), stamp(last));
    assert.equal(source.after(last, false, one()), null);
    assert.equal(source.before(last, false, one()).toPlainDate().toString(), '2399-02-28');
    assert.equal(source.allEpochNanoseconds(), undefined);
  }
});

test('unreachable UTC clocks, invalid positions and incomplete periods retain general traversal', () => {
  const spec = utc('SECONDLY', '2025-01-01T09:00:01', { count: 3, interval: 2 });
  assert.deepEqual(new RuleSource({ ...spec, bysecond: [0] }).all(), []);
  const empty = new RuleSource({ ...spec, bysetpos: [2] });
  assert.deepEqual(empty.between(spec.dtstart.toInstant(), spec.dtstart.add({ minutes: 1 }).toInstant(), true), []);
  assert.throws(() => empty.all(one()), limitError);
  for (const [freq, interval] of [['WEEKLY', 40], ['DAILY', 260], ['HOURLY', 6240], ['MINUTELY', 374400], ['SECONDLY', 22464000]]) {
    const source = new RuleSource(utc(freq, '+275759-12-31T00:00', { interval, count: 1, bysetpos: [1] }));
    assert.throws(() => source.all(), RangeError);
  }
});
