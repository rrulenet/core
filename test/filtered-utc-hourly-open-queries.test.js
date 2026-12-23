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
const start = at('2025-01-01T09:15:00.123456789');
const base = { freq: 'HOURLY', tzid: 'UTC', dtstart: start, interval: 1, wkst: 0, byminute: [0, 30] };
const first = start.with({ minute: 30 });

test('filtered UTC hourly queries seek beyond the preview with one candidate per result', () => {
  const source = new RuleSource(base);
  const a = first.add({ years: 400 }).toInstant();
  const b = a.add({ minutes: 30 }), c = a.add({ hours: 1 });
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

test('filtered UTC hourly queries compare inclusive UNTIL by instant at nanosecond precision', () => {
  const end = first.add({ years: 25 }), prev = end.subtract({ minutes: 30 });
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

test('UTC hourly positions rank distinct slots in each active hour before clipping', () => {
  const spec = { ...base, interval: 7, byhour: [9, 16, 23, 0], byweekday: [{ weekday: 2 }, { weekday: 3 }],
    byminute: [45, 0, 15, 15], bysecond: [55, 5, 5], bysetpos: [-2, 1, 1] };
  const expected = ['2025-01-01T09:45', '2025-01-01T16:00', '2025-01-01T16:45',
    '2025-01-01T23:00', '2025-01-01T23:45'].map(value => at(value + ':05.123456789'));
  const upper = at('2025-01-02T00:50');
  for (const until of [undefined, upper]) {
    const source = new RuleSource({ ...spec, until });
    assert.equal(stamp(source.after(start.toInstant(), true, one())), stamp(expected[0]));
    assert.equal(stamp(source.before(upper.toInstant(), false, one())), stamp(expected.at(-1)));
    assert.deepEqual(stamps(source.between(start.toInstant(), upper.toInstant(), true,
      new CandidateBudget(expected.length))), stamps(expected));
    if (until) assert.deepEqual(stamps(source.all()), stamps(expected));
  }
});

for (const interval of [7, 25]) {
  test(`UTC hourly month boundaries stay at midnight when the ${interval}-hour phase moves`, () => {
    const dtstart = at('1968-12-31T23:15:00.123456789');
    const spec = { ...base, dtstart, interval, bymonth: [12, 1, 2, 4], bymonthday: [-1, 31, 1, -1],
      byminute: [5, 35], bysetpos: [-1] };
    // Walk elapsed hours independently across the epoch, leap days and excluded months.
    const expected = [];
    const end = dtstart.add({ years: 8 });
    for (let d = dtstart; stamp(d) < stamp(end); d = d.add({ hours: interval })) {
      if (spec.bymonth.includes(d.month) && (d.day === 1 || d.day === d.daysInMonth)) {
        expected.push(d.with({ minute: 35 }));
      }
    }
    for (const until of [undefined, expected.at(-1)]) {
      const source = new RuleSource({ ...spec, until });
      for (const i of [expected.length - 1, 1, Math.floor(expected.length / 2), 2]) {
        const a = expected[i - 1], b = expected[i];
        assert.equal(stamp(source.after(a.toInstant(), false, one())), stamp(b));
        assert.equal(stamp(source.before(b.toInstant(), false, one())), stamp(a));
      }
      assert.deepEqual(stamps(source.between(dtstart.toInstant(), end.toInstant(), true,
        new CandidateBudget(expected.length))), stamps(expected));
    }
  });
}

test('a repeating 24-hour UTC grid can straddle two different months', () => {
  const dtstart = at('2024-01-31T23:15');
  const spec = { ...base, dtstart, byhour: [0, 23], byminute: [30], bymonth: [2], bymonthday: [1, -1] };
  const expected = ['2024-02-01T00:30', '2024-02-01T23:30', '2024-02-29T00:30', '2024-02-29T23:30'].map(at);
  const end = at('2024-03-01T00:30');
  for (const until of [undefined, end]) {
    const source = new RuleSource({ ...spec, until });
    assert.deepEqual(stamps(source.between(dtstart.toInstant(), end.toInstant(), true)), stamps(expected));
    assert.equal(stamp(source.before(end.toInstant(), true, one())), stamp(expected.at(-1)));
    assert.equal(stamp(source.after(dtstart.toInstant(), true, one())), stamp(expected[0]));
  }
});

test('dense UTC hourly minute and second expansion seeks beyond 32-bit ranks', () => {
  const range = Array.from({ length: 60 }, (_, i) => i);
  const point = start.add({ years: 400 }).toInstant();
  const previous = point.subtract({ seconds: 1 });
  for (const until of [undefined, point.toZonedDateTimeISO('UTC')]) {
    const source = new RuleSource({ ...base, byminute: range, bysecond: range, until });
    assert.equal(stamp(source.before(point, false, one())), stamp(previous));
    assert.equal(stamp(source.after(previous, false, one())), stamp(point));
    assert.equal(stamp(source.after(point, false, one())), until ? null : stamp(point) + 1_000_000_000n);
  }
});

test('unreachable UTC hourly filters retain clock checks and search limits', () => {
  for (const options of [{ interval: 2, byhour: [8] }, { bysetpos: [3] }]) {
    const spec = { ...base, ...options };
    const seek = () => new RuleSource(spec).after(start.toInstant(), true, one());
    if (options.byhour) assert.equal(seek(), null);
    else assert.throws(seek, limitError);
    const finite = new RuleSource({ ...spec, until: start.add({ days: 2 }) });
    assert.equal(finite.after(start.toInstant(), true), null);
    assert.deepEqual(finite.all(), []);
  }
});

test('filtered UTC hourly queries preserve calendar range errors at the upper limit', () => {
  const max = instant(8_640_000_000_000_000_000_000n);
  for (const until of [undefined, max.toZonedDateTimeISO('UTC')]) {
    const source = new RuleSource({ ...base, until });
    assert.throws(() => source.after(max, true), RangeError);
    assert.throws(() => source.before(max, true), RangeError);
  }
});
