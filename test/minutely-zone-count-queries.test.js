import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };

function minutely(start, options = {}) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'MINUTELY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, count: 10, ...options };
}

// Traverse without COUNT so the expected results do not use the index.
function reference(spec) {
  const dates = [];
  for (const date of new RuleSource({ ...spec, count: undefined }).iterate()) {
    dates.push(date);
    if (dates.length === spec.count) break;
  }
  return dates;
}

test('minutely COUNT seeks across ten years of gaps and folds with a one-result budget', () => {
  for (const [zone, gap] of [['America/Chicago', 60], ['Europe/Paris', 60], ['Australia/Lord_Howe', 30],
    ['Asia/Kathmandu', 0]]) {
    // The local clock visits the repeated hour once. Each spring jump
    // removes one duplicate per minute skipped.
    const spec = minutely('2015-01-01T09:10:11.123456789[' + zone + ']', { count: 3653 * 1440 - 10 * gap + 1 });
    const target = spec.dtstart.add({ years: 10 });
    const bound = target.toInstant();
    const later = bound.add({ hours: 24 });
    const source = new RuleSource(spec);
    assert.equal(source.after(bound, true, one()).toString(), target.toString());
    assert.equal(source.after(bound, false, one()), null);
    assert.equal(source.before(later, true, one()).toString(), target.toString());
    assert.equal(source.occursAt(bound, one()), true);
    assert.deepEqual(stamps(source.between(bound, later, true, one())), [stamp(target)]);
    assert.deepEqual(stamps(source.iterateWindow({ after: bound, inc: true }, one())), [stamp(target)]);
    assert.equal(source.allEpochNanoseconds(), undefined);
  }
});

test('BYMINUTE filters reachable minutes and BYSETPOS selects distinct seconds before DTSTART clipping', () => {
  const spec = minutely('1969-12-31T23:54:20.123456789[Asia/Kathmandu]', {
    interval: 7, byhour: [0, 23, 23], byminute: [54, 1, 0, 1, 8], bysecond: [40, 0, 15, 40],
    bysetpos: [-1, 1, -3, 4], count: 5,
  });
  const expected = [20, 400, 440, 820, 860].map(seconds => stamp(spec.dtstart.add({ seconds })));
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

test('minutely COUNT merges only coincident slots and preserves phase across partial and skipped dates', () => {
  for (const [start, interval] of [
    ['2026-03-08T01:51[America/Chicago]', 5],
    ['2026-03-08T01:51[America/Chicago]', 7],
    ['2026-10-04T01:51[Australia/Lord_Howe]', 7],
    ['2011-12-29T23:45[Pacific/Apia]', 15],
    ['2011-12-29T23:45[Pacific/Apia]', 17],
  ]) {
    const spec = minutely(start, { interval, bysecond: [3, 57], count: 240 });
    const dates = reference(spec);
    const source = new RuleSource(spec);
    for (const i of [239, 0, 199, 1, 5, 6, 9, 15, 30, 110]) {
      const point = dates[i].toInstant();
      assert.equal(stamp(source.after(point, true, one())), stamp(dates[i]));
      assert.equal(stamp(source.before(point, false, one())), stamp(dates[i - 1]));
      assert.equal(stamp(source.after(point, false, one())), stamp(dates[i + 1]));
    }
    assert.deepEqual(source.all(new CandidateBudget(240)).map(String), dates.map(String));
    assert.throws(() => source.all(one()), limitError);
  }
});

test('a clock filter can select only the shifted side of a gap', () => {
  const source = new RuleSource(minutely('2026-03-08T01:00[America/Chicago]', {
    byhour: [2], bysecond: [0, 30], count: 121,
  }));
  const middle = Temporal.Instant.from('2026-03-08T08:30Z');
  assert.equal(stamp(source.after(middle, true, one())), stamp(middle));
  assert.equal(stamp(source.before(middle, false, one())), stamp(middle.subtract({ seconds: 30 })));
  const last = Temporal.Instant.from('2026-03-09T07:00Z');
  assert.equal(stamp(source.after(last, true, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
});

test('minutely seeks on either passage of an overlap and clips a late DTSTART by instant', () => {
  const second = Temporal.Instant.from('2026-10-25T01:15Z');
  const spec = minutely('2026-10-25T01:00[Europe/Paris]', { count: 180 });
  const source = new RuleSource(spec);
  assert.equal(stamp(source.after(second, true, one())), stamp(Temporal.Instant.from('2026-10-25T02:00Z')));
  assert.equal(stamp(source.before(second, true, one())), stamp(Temporal.Instant.from('2026-10-25T00:59Z')));
  assert.equal(source.occursAt(second, one()), false);
  assert.equal(source.occursAt(second.subtract({ hours: 1 }), one()), true);
  const late = new RuleSource(minutely('2026-10-25T02:15+01:00[Europe/Paris]', { count: 1 }));
  assert.deepEqual(stamps(late.all(one())), [stamp(Temporal.Instant.from('2026-10-25T02:00Z'))]);
});

test('minutely filters preserve interval and weekday phase across midnight, leap day and month boundaries', () => {
  for (const interval of [7, 17, 61, 1441]) {
    const spec = minutely('2024-01-31T23:53:40[Europe/Paris]', {
      interval, bymonth: [1, 2, 3], bymonthday: [1, -1, 31, -2], bysecond: [0, 30, 40],
      byweekday: [2, 3, 4, 6].map(weekday => ({ weekday })), count: 24,
    });
    const dates = reference(spec);
    const source = new RuleSource(spec);
    const last = dates.at(-1).toInstant();
    assert.equal(stamp(source.after(last, true, one())), stamp(last));
    assert.equal(source.after(last, false, one()), null);
    assert.deepEqual(stamps(source.all()), stamps(dates));
  }
});

test('a minute grid repeats on the same local date after a full Gregorian cycle', () => {
  const spec = minutely('2000-02-29T23:58:10[Asia/Kathmandu]', {
    bymonth: [2], bymonthday: [-1], count: 400 * 1440 + 3,
  });
  const source = new RuleSource(spec);
  const last = Temporal.Instant.from('2401-02-27T18:15:10Z');
  assert.equal(stamp(source.after(last, true, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  assert.equal(source.before(last, false, one()).toPlainDateTime().toString(), '2400-02-29T23:59:10');
});

test('minutely second grids enforce materialization and shared streaming budgets across a spring jump', () => {
  const source = new RuleSource(minutely('2025-01-01T00:00:00.123456789[America/Chicago]', {
    count: 1_000_000_000, bysecond: Array.from({ length: 60 }, (_, i) => i),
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

test('unreachable minute phases, empty positions and incomplete final periods keep general search behavior', () => {
  const start = '2025-01-06T09:01[Europe/Paris]';
  assert.deepEqual(new RuleSource(minutely(start, { interval: 2, byminute: [0] })).all(), []);
  const impossible = minutely(start, { interval: 1441, bymonth: [2], bymonthday: [-30, 31] });
  const end = impossible.dtstart.add({ months: 2 }).toInstant();
  assert.deepEqual(new RuleSource(impossible).between(impossible.dtstart.toInstant(), end, true), []);
  const empty = minutely(start, { bysetpos: [2] });
  const source = new RuleSource(empty);
  assert.deepEqual(source.between(empty.dtstart.toInstant(), empty.dtstart.add({ hours: 1 }).toInstant(), true), []);
  assert.throws(() => source.all(one()), limitError);
  const spec = minutely('+275759-12-31T00:00[America/Chicago]', { interval: 184320, count: 1, bymonth: [9] });
  const last = new RuleSource(spec);
  assert.equal(last.before(Temporal.Instant.from('+275760-09-11T00:00Z'), true), null);
  assert.throws(() => last.all(), RangeError);
});
