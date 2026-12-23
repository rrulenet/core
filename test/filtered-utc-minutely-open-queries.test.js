import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const instant = ns => Temporal.Instant.fromEpochNanoseconds(ns);
const at = value => Temporal.ZonedDateTime.from(value + '[UTC]');
const start = at('2025-01-01T09:15:15.123456789');
const base = { freq: 'MINUTELY', tzid: 'UTC', dtstart: start, interval: 1, wkst: 0, bysecond: [0, 30] };
const first = start.with({ second: 30 });

test('filtered UTC minutely queries seek beyond the preview with one candidate per result', () => {
  const source = new RuleSource(base);
  const a = first.add({ years: 400 }).toInstant();
  const b = a.add({ seconds: 30 }), c = a.add({ minutes: 1 });
  assert.equal(source.allEpochNanoseconds(), undefined);
  for (const cached of [false, true]) {
    if (cached) assert.equal(source.all().length, 513);
    assert.equal(source.before(start.toInstant(), true, one()), null);
    assert.equal(source.after(start.toInstant(), true, one()).toString(), first.toString());
    assert.equal(stamp(source.after(a, false, one())), stamp(b));
    assert.equal(stamp(source.before(c, false, one())), stamp(b));
    assert.equal(source.occursAt(b, one()), true);
    assert.equal(source.occursAt(instant(stamp(b) - 1n), one()), false);
    assert.deepEqual(stamps(source.between(a, c, false, one())), [stamp(b)]);
    assert.throws(() => source.between(a, c, true, new CandidateBudget(2)), limitError);
    const stream = new SetEngine({ kind: 'source', source }, 1).iterateWindow({ after: a, inc: false });
    assert.equal(stamp(stream.next().value), stamp(b));
    assert.throws(() => stream.next(), limitError);
  }
});

test('filtered UTC minutely queries compare inclusive UNTIL by instant at nanosecond precision', () => {
  const end = first.add({ years: 25 }), prev = end.subtract({ seconds: 30 });
  for (const delta of [-1n, 0n, 1n]) {
    const until = instant(stamp(end) + delta).toZonedDateTimeISO('America/Chicago');
    const source = new RuleSource({ ...base, until });
    const last = delta < 0n ? prev : end;
    assert.equal(stamp(source.before(end.add({ years: 1 }).toInstant(), false, one())), stamp(last));
    assert.equal(source.occursAt(end.toInstant(), one()), delta >= 0n);
    assert.equal(source.after(last.toInstant(), false, one()), null);
    assert.equal(stamp(source.after(instant(stamp(last) - 1n), false, one())), stamp(last));
    assert.deepEqual(stamps(source.iterateWindow({ after: prev.toInstant(), inc: true })),
      delta < 0n ? stamps([prev]) : stamps([prev, end]));
  }
  const empty = new RuleSource({ ...base, until: start.subtract({ nanoseconds: 1 }) });
  assert.equal(empty.after(start.toInstant(), true, one()), null);
  assert.equal(empty.before(end.toInstant(), true, one()), null);
});

test('UTC minute positions rank distinct seconds before clipping across a week boundary', () => {
  const dtstart = at('2025-01-05T23:54:15.123456789');
  const spec = { ...base, dtstart, interval: 7, byweekday: [{ weekday: 6 }, { weekday: 0 }],
    byhour: [23, 0], byminute: [54, 1, 0, 15, 15], bysecond: [45, 5, 55, 15, 5], bysetpos: [-2, 1, 1] };
  const expected = ['2025-01-05T23:54:45', '2025-01-06T00:01:05', '2025-01-06T00:01:45',
    '2025-01-06T00:15:05'].map(value => at(value + '.123456789'));
  const upper = at('2025-01-06T00:15:15');
  for (const until of [undefined, upper]) {
    const source = new RuleSource({ ...spec, until });
    assert.equal(stamp(source.after(dtstart.toInstant(), true, one())), stamp(expected[0]));
    assert.equal(stamp(source.before(upper.toInstant(), false, one())), stamp(expected.at(-1)));
    assert.deepEqual(stamps(source.between(dtstart.toInstant(), upper.toInstant(), true,
      new CandidateBudget(expected.length))), stamps(expected));
    if (until) assert.deepEqual(stamps(source.all()), stamps(expected));
  }
});

test('a UTC weekday grid keeps inherited seconds and skips the weekend in either direction', () => {
  const spec = { ...base, bysecond: undefined, byweekday: [0, 1, 2, 3, 4].map(weekday => ({ weekday })) };
  const friday = at('2050-01-07T23:59:15.123456789');
  const monday = friday.add({ days: 2, minutes: 1 });
  for (const until of [undefined, monday]) {
    const source = new RuleSource({ ...spec, until });
    assert.equal(stamp(source.after(friday.toInstant(), false, one())), stamp(monday));
    assert.equal(stamp(source.before(monday.toInstant(), false, one())), stamp(friday));
    assert.equal(source.occursAt(friday.add({ minutes: 1 }).toInstant(), one()), false);
    assert.deepEqual(stamps(source.between(friday.toInstant(), monday.toInstant(), true,
      new CandidateBudget(2))), stamps([friday, monday]));
  }
});

for (const interval of [61, 1437]) {
  test(`UTC minute queries preserve the ${interval}-minute phase across month boundaries`, () => {
    const dtstart = at('1968-12-31T23:59:15.123456789');
    const spec = { ...base, dtstart, interval, bymonth: [12, 1, 2, 4], bymonthday: [-1, 31, 1, -1],
      bysecond: [5, 35], bysetpos: [-1], byhour: [0, 1, 6, 12, 18, 23] };
    // Step independently through UTC minutes across the epoch and leap days.
    const expected = [];
    const end = dtstart.add({ years: 8 });
    for (let ms = dtstart.epochMilliseconds; ms < end.epochMilliseconds; ms += interval * 60000) {
      const d = new Date(ms);
      if (!spec.bymonth.includes(d.getUTCMonth() + 1) || !spec.byhour.includes(d.getUTCHours())) continue;
      if (d.getUTCDate() === 1 || new Date(ms + 86400000).getUTCDate() === 1) {
        expected.push(dtstart.add({ milliseconds: ms - dtstart.epochMilliseconds, seconds: 20 }).toInstant());
      }
    }
    assert.ok(expected.length > 10);
    for (const until of [undefined, expected.at(-1).toZonedDateTimeISO('UTC')]) {
      const source = new RuleSource({ ...spec, until });
      for (const i of [expected.length - 1, 1, Math.floor(expected.length / 2), 2]) {
        const a = expected[i - 1], b = expected[i];
        assert.equal(stamp(source.after(a, false, one())), stamp(b));
        assert.equal(stamp(source.before(b, false, one())), stamp(a));
      }
      assert.deepEqual(stamps(source.between(dtstart.toInstant(), end.toInstant(), true,
        new CandidateBudget(expected.length))), stamps(expected));
    }
  });
}

test('a UTC minute grid ranks one slot at the start of each reachable minute', () => {
  const dtstart = at('2024-01-31T23:54:00.123456789');
  const spec = { ...base, dtstart, interval: 7, byhour: [23, 0], byminute: [54, 1, 15, 22],
    bysecond: [0], bymonth: [2], bymonthday: [1] };
  const expected = [7, 21, 28].map(minutes => dtstart.add({ minutes }));
  const end = dtstart.add({ minutes: 30 });
  for (const until of [undefined, end]) {
    const source = new RuleSource({ ...spec, until });
    assert.deepEqual(stamps(source.between(dtstart.toInstant(), end.toInstant(), true)), stamps(expected));
    for (const value of expected) {
      assert.equal(source.occursAt(value.toInstant(), one()), true);
      assert.equal(stamp(source.before(instant(stamp(value) + 1n), false, one())), stamp(value));
    }
  }
});

test('UTC minute queries preserve results when the full month cycle exceeds the Temporal range', () => {
  const spec = { ...base, interval: 1441, bymonth: [1, 2], bysecond: [30] };
  const next = first.add({ minutes: 1441 });
  for (const until of [undefined, next]) {
    const source = new RuleSource({ ...spec, until });
    assert.equal(stamp(source.after(first.toInstant(), false)), stamp(next));
    assert.equal(stamp(source.before(next.toInstant(), false)), stamp(first));
    assert.deepEqual(stamps(source.between(start.toInstant(), next.toInstant(), true)), stamps([first, next]));
  }
});

test('minute filters on a whole-minute SECONDLY step retain the initial seconds and COUNT', () => {
  const spec = { ...base, freq: 'SECONDLY', interval: 420, count: 4, bysecond: undefined, byminute: [15, 22, 36, 57] };
  const expected = [0, 7, 21, 42].map(minutes => start.add({ minutes }));
  const source = new RuleSource(spec);
  assert.equal(stamp(source.after(expected[1].toInstant(), false, one())), stamp(expected[2]));
  assert.equal(source.after(expected[3].toInstant(), false, one()), null);
  assert.deepEqual(stamps(source.all()), stamps(expected));
});

test('dense UTC minutely second expansion seeks beyond 32-bit ranks', () => {
  const range = Array.from({ length: 60 }, (_, i) => i);
  const point = start.add({ years: 400 }).toInstant();
  const previous = point.subtract({ seconds: 1 });
  for (const until of [undefined, point.toZonedDateTimeISO('UTC')]) {
    const source = new RuleSource({ ...base, byhour: range.slice(9, 21), bysecond: range, until });
    assert.equal(stamp(source.before(point, false, one())), stamp(previous));
    assert.equal(stamp(source.after(previous, false, one())), stamp(point));
    assert.equal(stamp(source.after(point, false, one())), until ? null : stamp(point) + 1_000_000_000n);
  }
});

test('unreachable UTC minutely filters retain clock checks and search limits', () => {
  for (const options of [{ interval: 2, byminute: [8] }, { bysetpos: [3] }]) {
    const spec = { ...base, ...options };
    const seek = () => new RuleSource(spec).after(start.toInstant(), true, one());
    if (options.byminute) assert.equal(seek(), null);
    else assert.throws(seek, limitError);
    const finite = new RuleSource({ ...spec, until: start.add({ hours: 2 }) });
    assert.equal(finite.after(start.toInstant(), true), null);
    assert.deepEqual(finite.all(), []);
  }
});

test('filtered UTC minutely queries preserve calendar range errors at the upper limit', () => {
  const max = instant(8_640_000_000_000_000_000_000n);
  for (const until of [undefined, max.toZonedDateTimeISO('UTC')]) {
    const source = new RuleSource({ ...base, until });
    assert.throws(() => source.after(max, true), RangeError);
    assert.throws(() => source.before(max, true), RangeError);
  }
});
