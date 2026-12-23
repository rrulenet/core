import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const instant = ns => Temporal.Instant.fromEpochNanoseconds(ns);
const at = value => Temporal.ZonedDateTime.from(value);
const chicago = 'America/Chicago';
const minutely = (dtstart, options = {}) => ({
  freq: 'MINUTELY', tzid: dtstart.timeZoneId, dtstart, interval: 1, wkst: 0, ...options,
});

test('open zoned minutely queries seek in both directions beyond the preview with a shared budget', () => {
  for (const zone of [chicago, 'Europe/Paris', 'Asia/Kathmandu']) {
    const start = at('2025-01-01T09:15:00.123456789[' + zone + ']');
    const source = new RuleSource(minutely(start));
    assert.equal(source.allEpochNanoseconds(), undefined);
    for (const year of [2050, 2026, 2400, 2031]) {
      if (year === 2026) assert.equal(source.all().length, 513);
      const a = start.with({ year }).toInstant();
      const b = a.add({ minutes: 1 }), c = a.add({ minutes: 2 });
      assert.equal(source.after(a, false, one()).toString(), b.toZonedDateTimeISO(zone).toString());
      assert.equal(stamp(source.before(c, false, one())), stamp(b));
      assert.equal(source.occursAt(b, one()), true);
      assert.equal(source.occursAt(instant(stamp(b) - 1n), one()), false);
      assert.deepEqual(stamps(source.between(a, c, false, one())), [stamp(b)]);
      assert.throws(() => source.between(a, c, true, new CandidateBudget(2)), limitError);
      const stream = new SetEngine({ kind: 'source', source }, 1).iterateWindow({ after: a, inc: false });
      assert.equal(stamp(stream.next().value), stamp(b));
      assert.throws(() => stream.next(), limitError);
    }
  }
});

test('minutely spring gap duplicates consume one candidate per distinct instant', () => {
  const local = clock => at('2026-03-08T' + clock + '.123456789[America/Chicago]');
  const start = local('00:00:00');
  const expected = ['01:59:00', '01:59:30', '03:00:00', '03:00:30', '03:01:00'].map(local);
  const a = expected[0].toInstant(), b = expected.at(-1).toInstant();
  for (const until of [undefined, expected.at(-1)]) {
    const source = new RuleSource(minutely(start, { bysecond: [0, 30], until }));
    assert.deepEqual(stamps(source.between(a, b, true, new CandidateBudget(5))), stamps(expected));
    assert.deepEqual(stamps(source.iterateWindow({ after: a, before: b, inc: false }, new CandidateBudget(3))),
      stamps(expected.slice(1, -1)));
    assert.equal(stamp(source.after(expected[1].toInstant(), false, one())), stamp(expected[2]));
    assert.equal(stamp(source.before(expected[2].toInstant(), false, one())), stamp(expected[1]));
  }
});

test('minutely weekday and clock filters apply before a skipped hour is shifted', () => {
  const start = at('2025-01-01T00:00[America/Chicago]');
  const first = at('2026-03-08T03:00:15[America/Chicago]');
  const last = first.add({ minutes: 30 });
  for (const byhour of [[2], [2, 3]]) {
    for (const until of [undefined, last]) {
      const source = new RuleSource(minutely(start, {
        byweekday: [{ weekday: 6 }], byhour, byminute: [0, 30], bysecond: [15, 45], bysetpos: [1], until,
      }));
      const lower = first.subtract({ hours: 1 }).toInstant();
      const upper = last.add({ hours: 1 }).toInstant();
      assert.deepEqual(stamps(source.between(lower, upper, true, new CandidateBudget(2))), stamps([first, last]));
      assert.equal(stamp(source.after(lower, false, one())), stamp(first));
      assert.equal(stamp(source.before(upper, false, one())), stamp(last));
    }
  }
});

test('minutely UNTIL clips the shifted minute by instant without changing the interval', () => {
  const start = at('2026-03-08T01:58:00.123456789[America/Chicago]');
  // 02:05 shifts to 03:05, after the unshifted 03:01 on the same seven-minute grid.
  const plain = start.with({ hour: 3, minute: 1 });
  const shifted = plain.with({ minute: 5 }), next = plain.with({ minute: 8 });
  const spec = minutely(start, { interval: 7 });
  const open = new RuleSource(spec);
  assert.equal(stamp(open.after(start.toInstant(), false, one())), stamp(plain));
  assert.equal(stamp(open.after(plain.toInstant(), false, one())), stamp(shifted));
  assert.equal(stamp(open.after(shifted.toInstant(), false, one())), stamp(next));
  for (const delta of [-1n, 0n, 1n]) {
    const until = instant(stamp(shifted) + delta).toZonedDateTimeISO('Europe/Paris');
    const source = new RuleSource({ ...spec, until });
    const last = delta < 0n ? plain : shifted;
    assert.equal(stamp(source.before(next.toInstant(), false, one())), stamp(last));
    assert.equal(source.occursAt(shifted.toInstant(), one()), delta >= 0n);
    assert.equal(source.after(last.toInstant(), false, one()), null);
    assert.deepEqual(stamps(source.iterateWindow({ after: start.toInstant(), inc: true })),
      delta < 0n ? stamps([start, plain]) : stamps([start, plain, shifted]));
  }
  const empty = new RuleSource({ ...spec, until: start.subtract({ nanoseconds: 1 }) });
  assert.equal(empty.after(start.toInstant(), true, one()), null);
  assert.equal(empty.before(next.toInstant(), true, one()), null);
});

test('the second passage through an autumn overlap has no additional minutely slots', () => {
  const early = at('2026-10-25T02:59+02:00[Europe/Paris]');
  const late = at('2026-10-25T02:30+01:00[Europe/Paris]');
  const next = late.with({ hour: 3, minute: 0 });
  for (const until of [undefined, late]) {
    const source = new RuleSource(minutely(early.subtract({ days: 8 }), { until }));
    for (const minute of [30, 0, 59, 1]) {
      const bound = late.with({ minute }).toInstant();
      assert.equal(source.occursAt(bound, one()), false);
      assert.equal(stamp(source.before(bound, true, one())), stamp(early));
      assert.equal(stamp(source.after(bound, true, one())), until ? null : stamp(next));
    }
    assert.equal(source.occursAt(early.toInstant(), one()), true);
    const secondStart = new RuleSource(minutely(late, { until }));
    assert.equal(secondStart.before(late.toInstant(), true, one()), null);
    assert.equal(stamp(secondStart.after(late.toInstant(), true, one())), until ? null : stamp(next));
  }
});

test('minutely slots in a half-hour gap merge in instant order on Lord Howe Island', () => {
  const local = clock => at('2026-10-04T' + clock + '[Australia/Lord_Howe]');
  const times = ['01:40', '02:30', '02:40', '02:50', '03:00'].map(local);
  for (const until of [undefined, times.at(-1)]) {
    const source = new RuleSource(minutely(local('01:00'), { interval: 20, until }));
    assert.deepEqual(stamps(source.between(times[0].toInstant(), times.at(-1).toInstant(), true,
      new CandidateBudget(times.length))), stamps(times));
    for (let i = 1; i < times.length; i++) {
      assert.equal(stamp(source.after(times[i - 1].toInstant(), false, one())), stamp(times[i]));
      assert.equal(stamp(source.before(times[i].toInstant(), false, one())), stamp(times[i - 1]));
    }
  }
});

test('minutely ranks stay constant throughout a half-hour overlap, including with COUNT', () => {
  const start = at('2026-04-05T00:00[Australia/Lord_Howe]');
  const first = at('2026-04-05T01:59+11:00[Australia/Lord_Howe]');
  const second = at('2026-04-05T01:45+10:30[Australia/Lord_Howe]');
  const next = at('2026-04-05T02:00[Australia/Lord_Howe]');
  for (const options of [{}, { until: next }, { count: 121 }]) {
    const source = new RuleSource(minutely(start, options));
    for (const minutes of [-15, 0, 14]) {
      const point = second.add({ minutes }).toInstant();
      assert.equal(stamp(source.after(point, true, one())), stamp(next));
      assert.equal(stamp(source.before(point, true, one())), stamp(first));
      assert.equal(source.occursAt(point, one()), false);
    }
    assert.equal(source.occursAt(next.toInstant(), one()), true);
    if (options.count) assert.equal(source.after(next.toInstant(), false, one()), null);
  }
});

test('a skipped date in Apia retains the nominal month day and deduplicates matching minutes', () => {
  const start = at('2011-12-29T22:15[Pacific/Apia]');
  const first = at('2011-12-31T00:15[Pacific/Apia]'), last = first.with({ hour: 23 });
  for (const bymonthday of [[30], [30, 31]]) {
    for (const until of [undefined, last]) {
      const source = new RuleSource(minutely(start, { bymonth: [12], bymonthday, byhour: [0, 23], byminute: [15], until }));
      assert.deepEqual(stamps(source.between(start.toInstant(), last.toInstant(), true,
        new CandidateBudget(2))), stamps([first, last]));
      assert.equal(stamp(source.before(last.toInstant(), false, one())), stamp(first));
    }
  }
});

for (const interval of [61, 1437]) {
  test(`zoned minutely queries preserve the ${interval}-minute phase and positions across local month boundaries`, () => {
    const start = at('1969-12-31T23:15:15.123456789[Europe/Paris]');
    const spec = minutely(start, { interval, bymonth: [1, 2, 4, 12], bymonthday: [1, -1, 31],
      byminute: [45, 0, 15], bysecond: [55, 5, 15, 15, 45], bysetpos: [-2, 1, 1] });
    const endYear = start.year + 3;
    const expected = [];
    // Walk the local clock independently, selecting positions before clipping.
    for (let d = start.toPlainDateTime(); d.year < endYear; d = d.add({ minutes: interval })) {
      if (!spec.bymonth.includes(d.month) || (d.day !== 1 && d.day !== d.daysInMonth)) continue;
      if (!spec.byminute.includes(d.minute)) continue;
      for (const second of [5, 45]) {
        const value = d.with({ second }).toZonedDateTime(spec.tzid);
        if (stamp(value) >= stamp(start)) expected.push(value);
      }
    }
    for (const until of [undefined, expected.at(-1)]) {
      const source = new RuleSource({ ...spec, until });
      for (const i of [expected.length - 1, 1, Math.floor(expected.length / 2), 2]) {
        const a = expected[i - 1], b = expected[i];
        assert.equal(stamp(source.after(a.toInstant(), false, one())), stamp(b));
        assert.equal(stamp(source.before(b.toInstant(), false, one())), stamp(a));
      }
      assert.deepEqual(stamps(source.between(start.toInstant(), expected.at(-1).toInstant(), true,
        new CandidateBudget(expected.length))), stamps(expected));
    }
  });
}

test('minutely queries preserve range errors when bounds cannot be projected into local time', () => {
  const max = 8_640_000_000_000_000_000_000n;
  const start = at('2025-01-01T09:00[America/Chicago]');
  for (const until of [undefined, start.add({ years: 1 })]) {
    const source = new RuleSource(minutely(start, { until }));
    assert.throws(() => source.after(instant(-max), true), RangeError);
    assert.throws(() => source.between(instant(-max), start.toInstant(), true), RangeError);
    assert.throws(() => source.after(instant(max), true), RangeError);
  }
});
