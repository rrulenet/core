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
const base = { freq: 'SECONDLY', tzid: 'UTC', dtstart: start, interval: 1, wkst: 0, bysecond: [0, 30] };
const first = start.with({ second: 30 });

test('filtered UTC secondly queries seek beyond the preview with one candidate per result', () => {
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

test('filtered UTC secondly queries compare inclusive UNTIL by instant at nanosecond precision', () => {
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

test('UTC secondly positions apply to one instant before crossing a week boundary', () => {
  const dtstart = at('2025-01-05T23:59:54.123456789');
  const spec = { ...base, dtstart, interval: 7, byweekday: [{ weekday: 6 }, { weekday: 0 }],
    byhour: [23, 0], byminute: [59, 0], bysecond: [54, 1, 0, 15, 15, 29], bysetpos: [-1, 1, 1, 2] };
  const expected = [0, 7, 21, 35].map(seconds => dtstart.add({ seconds }));
  const upper = expected.at(-1);
  for (const until of [undefined, upper]) {
    const source = new RuleSource({ ...spec, until });
    assert.equal(stamp(source.after(dtstart.toInstant(), false, one())), stamp(expected[1]));
    assert.equal(stamp(source.before(upper.toInstant(), false, one())), stamp(expected.at(-2)));
    assert.deepEqual(stamps(source.between(dtstart.toInstant(), upper.toInstant(), true,
      new CandidateBudget(expected.length))), stamps(expected));
    if (until) assert.deepEqual(stamps(source.all()), stamps(expected));
  }
});

test('secondly minute filters rank partial hours from a nonzero phase across midnight', () => {
  // A 16-second step repeats each hour but changes phase every minute.
  const dtstart = at('1969-12-31T23:59:54.123456789');
  const spec = { ...base, dtstart, interval: 16, byweekday: [{ weekday: 2 }, { weekday: 3 }],
    byhour: [23, 0, 2], byminute: [59, 0, 1], bysecond: [54, 10, 26, 58, 14, 30, 46] };
  const end = dtstart.add({ weeks: 2, minutes: 3 });
  const expected = [];
  for (let ms = dtstart.epochMilliseconds; ms <= end.epochMilliseconds; ms += 16000) {
    const date = new Date(ms);
    if ([3, 4].includes(date.getUTCDay()) && spec.byhour.includes(date.getUTCHours()) &&
        spec.byminute.includes(date.getUTCMinutes()) && spec.bysecond.includes(date.getUTCSeconds())) {
      expected.push(dtstart.add({ milliseconds: ms - dtstart.epochMilliseconds }));
    }
  }
  assert.ok(expected.length > 50);
  for (const until of [undefined, end]) {
    const source = new RuleSource({ ...spec, until });
    assert.deepEqual(stamps(source.between(dtstart.toInstant(), end.toInstant(), true,
      new CandidateBudget(expected.length))), stamps(expected));
    for (let i = 1; i < expected.length; i++) {
      const a = expected[i - 1], b = expected[i];
      assert.equal(stamp(source.after(a.toInstant(), false, one())), stamp(b));
      assert.equal(stamp(source.before(b.toInstant(), false, one())), stamp(a));
    }
  }
});

test('a UTC secondly grid skips the weekend with a minute filter and no BYSECOND', () => {
  const spec = { ...base, bysecond: undefined, byminute: [0, 59],
    byweekday: [0, 1, 2, 3, 4].map(weekday => ({ weekday })) };
  const friday = at('2050-01-07T23:59:59.123456789');
  const monday = friday.add({ days: 2, seconds: 1 });
  for (const until of [undefined, monday]) {
    const source = new RuleSource({ ...spec, until });
    assert.equal(stamp(source.after(friday.toInstant(), false, one())), stamp(monday));
    assert.equal(stamp(source.before(monday.toInstant(), false, one())), stamp(friday));
    assert.equal(source.occursAt(friday.add({ seconds: 1 }).toInstant(), one()), false);
    assert.deepEqual(stamps(source.between(friday.toInstant(), monday.toInstant(), true,
      new CandidateBudget(2))), stamps([friday, monday]));
  }
});

for (const interval of [61, 3612]) {
  test(`UTC secondly month filters preserve the ${interval}-second phase across midnight`, () => {
    const dtstart = at('1969-12-31T23:59:54.123456789');
    const spec = { ...base, dtstart, interval, bymonth: [12, 1, 2, 4], bymonthday: [-1, 31, 1, -1],
      bysecond: [6, 18, 30, 42, 54], byhour: [0, 1, 6, 12, 18, 23] };
    const expected = [];
    const end = dtstart.add({ months: 5 });
    const limit = end.epochMilliseconds;
    for (let ms = dtstart.epochMilliseconds; ms < limit; ms += interval * 1000) {
      const d = new Date(ms);
      if (!spec.bymonth.includes(d.getUTCMonth() + 1) || !spec.byhour.includes(d.getUTCHours()) ||
          !spec.bysecond.includes(d.getUTCSeconds())) continue;
      if (d.getUTCDate() === 1 || new Date(ms + 86400000).getUTCDate() === 1) {
        expected.push(dtstart.add({ milliseconds: ms - dtstart.epochMilliseconds }));
      }
    }
    assert.ok(expected.length > 10);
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

test('secondly queries retain traversal when the combined month cycle exceeds the Temporal range', () => {
  const spec = { ...base, interval: 3601, bymonth: [1, 2], bysecond: [15, 16] };
  const next = start.add({ seconds: 3601 });
  for (const until of [undefined, next]) {
    const source = new RuleSource({ ...spec, until });
    assert.equal(stamp(source.after(start.toInstant(), false)), stamp(next));
    assert.equal(stamp(source.before(next.toInstant(), false)), stamp(start));
    assert.deepEqual(stamps(source.between(start.toInstant(), next.toInstant(), true)), stamps([start, next]));
  }
});

test('counted secondly queries share the hourly pattern in a named time zone', () => {
  const tzid = 'America/Chicago';
  const dtstart = Temporal.ZonedDateTime.from('2025-03-09T01:59:55.123456789[America/Chicago]');
  const options = { ...base, tzid, dtstart, interval: 5, count: 10, byhour: [1, 2, 3, 4],
    byminute: [0, 59], bysecond: [0, 5, 55] };
  const expected = ['01:59:55', '03:00:00', '03:00:05', '03:00:55', '03:59:00', '03:59:05',
    '03:59:55', '04:00:00', '04:00:05', '04:00:55'].map(clock =>
    Temporal.ZonedDateTime.from('2025-03-09T' + clock + '.123456789[America/Chicago]'));
  const source = new RuleSource(options);
  assert.equal(stamp(source.after(expected[6].toInstant(), false, one())), stamp(expected[7]));
  assert.equal(source.after(expected.at(-1).toInstant(), false, one()), null);
  assert.deepEqual(stamps(source.all()), stamps(expected));
});

test('dense UTC secondly filters support seeks beyond 32-bit ranks', () => {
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

test('unreachable UTC secondly filters retain clock checks and search limits', () => {
  for (const options of [{ interval: 2, bysecond: [8] }, { bysetpos: [3] }]) {
    const spec = { ...base, ...options };
    const seek = () => new RuleSource(spec).after(start.toInstant(), true, one());
    if (options.bysecond) assert.equal(seek(), null);
    else assert.throws(seek, limitError);
    const finite = new RuleSource({ ...spec, until: start.add({ minutes: 2 }) });
    assert.equal(finite.after(start.toInstant(), true), null);
    assert.deepEqual(finite.all(), []);
  }
});

test('filtered UTC secondly queries preserve calendar range errors at the upper limit', () => {
  const max = instant(8_640_000_000_000_000_000_000n);
  for (const until of [undefined, max.toZonedDateTimeISO('UTC')]) {
    const source = new RuleSource({ ...base, until });
    assert.throws(() => source.after(max, true), RangeError);
    assert.throws(() => source.before(max, true), RangeError);
  }
});
