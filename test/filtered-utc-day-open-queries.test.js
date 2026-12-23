import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const instant = ns => Temporal.Instant.fromEpochNanoseconds(ns);
const weekdays = (...days) => days.map(weekday => ({ weekday }));
const at = value => Temporal.ZonedDateTime.from(value + '[UTC]');
const start = at('2025-01-06T09:00:00.123456789');
const base = { tzid: 'UTC', dtstart: start, interval: 2, wkst: 6, byweekday: weekdays(4, 0, 2, 0) };

for (const freq of ['DAILY', 'WEEKLY']) {
  // For this Monday start, both intervals select Monday, Wednesday and
  // Friday every other week. The daily rule advances two days at a time.
  const spec = { ...base, freq };
  const mon = start.add({ weeks: 40000 }), wed = mon.add({ days: 2 }), fri = mon.add({ days: 4 });

  test(`filtered UTC ${freq} seeks both ways beyond the preview with one candidate per result`, () => {
    const source = new RuleSource(spec);
    assert.equal(source.allEpochNanoseconds(), undefined);
    for (const cached of [false, true]) {
      if (cached) assert.equal(source.all().length, 513);
      assert.equal(source.after(mon.toInstant(), false, one()).toString(), wed.toString());
      assert.equal(stamp(source.before(fri.toInstant(), false, one())), stamp(wed));
      assert.equal(stamp(source.after(fri.toInstant(), false, one())), stamp(mon.add({ weeks: 2 })));
      assert.equal(source.occursAt(wed.toInstant(), one()), true);
      assert.equal(source.occursAt(instant(stamp(wed) - 1n), one()), false);
      assert.deepEqual(stamps(source.between(mon.toInstant(), fri.toInstant(), false, one())), [stamp(wed)]);
      assert.throws(() => source.between(mon.toInstant(), fri.toInstant(), true, new CandidateBudget(2)), limitError);
      assert.equal(source.before(start.toInstant(), false, one()), null);
      assert.equal(stamp(source.after(start.toInstant(), true, one())), stamp(start));
      const stream = new SetEngine({ kind: 'source', source }, 1).iterateWindow({ after: mon.toInstant(), inc: false });
      assert.equal(stamp(stream.next().value), stamp(wed));
      assert.throws(() => stream.next(), limitError);
    }
  });

  test(`filtered UTC ${freq} applies UNTIL by instant at nanosecond precision`, () => {
    for (const delta of [-1n, 0n, 1n]) {
      const until = instant(stamp(fri) + delta).toZonedDateTimeISO('America/Chicago');
      const source = new RuleSource({ ...spec, until });
      const last = delta < 0n ? wed : fri;
      assert.equal(stamp(source.before(fri.add({ years: 10 }).toInstant(), false, one())), stamp(last));
      assert.equal(source.occursAt(fri.toInstant(), one()), delta >= 0n);
      assert.equal(source.after(last.toInstant(), false, one()), null);
      assert.equal(stamp(source.after(instant(stamp(last) - 1n), false, one())), stamp(last));
      assert.deepEqual(stamps(source.iterateWindow({ after: mon.toInstant(), inc: false })),
        delta < 0n ? stamps([wed]) : stamps([wed, fri]));
    }
    const empty = new RuleSource({ ...spec, until: start.subtract({ nanoseconds: 1 }) });
    assert.equal(empty.after(start.toInstant(), true, one()), null);
    assert.equal(empty.before(fri.toInstant(), true, one()), null);
  });

  test(`UTC ${freq} ranks distinct clock slots before DTSTART and UNTIL clipping`, () => {
    const first = start.with({ hour: 8, minute: 0, second: 5 });
    const last = start.with({ hour: 17, minute: 30, second: 55 });
    const options = { ...spec, byhour: [17, 8, 8], byminute: [30, 0], bysecond: [55, 5, 5], bysetpos: [-1, 1, -1] };
    const until = first.add({ weeks: 2 });
    const expected = freq === 'DAILY'
      ? [last, first.add({ days: 2 }), last.add({ days: 2 }), first.add({ days: 4 }), last.add({ days: 4 }), until]
      : [last.add({ days: 4 }), until];
    for (const end of [undefined, until]) {
      const source = new RuleSource({ ...options, until: end });
      assert.equal(stamp(source.after(start.toInstant(), true, one())), stamp(expected[0]));
      assert.equal(stamp(source.before(until.toInstant(), false, one())), stamp(expected.at(-2)));
      assert.deepEqual(stamps(source.between(start.toInstant(), until.toInstant(), true,
        new CandidateBudget(expected.length))), stamps(expected));
      if (end) assert.deepEqual(stamps(source.all()), stamps(expected));
    }
  });

  test(`dense UTC ${freq} clock expansion seeks beyond 32-bit ranks`, () => {
    const range = n => Array.from({ length: n }, (_, i) => i);
    const dtstart = at('1969-12-31T23:59:59.999999999');
    const options = { ...spec, dtstart, interval: 1, byweekday: weekdays(...range(7)),
      byhour: range(24), byminute: range(60), bysecond: range(60) };
    const point = dtstart.add({ years: 400 }).toInstant();
    const previous = point.subtract({ seconds: 1 });
    for (const until of [undefined, point.toZonedDateTimeISO('UTC')]) {
      const source = new RuleSource({ ...options, until });
      assert.equal(stamp(source.before(point, false, one())), stamp(previous));
      assert.equal(stamp(source.after(previous, false, one())), stamp(point));
      assert.equal(stamp(source.after(point, false, one())), until ? null : stamp(point) + 1_000_000_000n);
      assert.equal(stamp(source.after(dtstart.toInstant(), false, one())), stamp(dtstart) + 1_000_000_000n);
    }
  });

  test(`UTC ${freq} month filtering keeps the original interval across excluded months`, () => {
    const options = { ...spec, bymonth: [4, 1, 4] };
    // The active week starts in March. Its Wednesday is April 2.
    const first = start.add({ weeks: 12, days: 2 });
    const previous = start.add({ weeks: 2, days: 4 });
    for (const until of [undefined, first]) {
      const source = new RuleSource({ ...options, until });
      assert.equal(stamp(source.after(previous.toInstant(), false, one())), stamp(first));
      assert.equal(stamp(source.before(first.toInstant(), false, one())), stamp(previous));
      assert.deepEqual(source.between(previous.toInstant(), first.toInstant(), false, one()), []);
      assert.equal(source.occursAt(first.subtract({ weeks: 1 }).toInstant(), one()), false);
    }
  });

  test(`filtered UTC ${freq} preserves calendar range errors at the upper limit`, () => {
    const max = instant(8_640_000_000_000_000_000_000n);
    for (const until of [undefined, max.toZonedDateTimeISO('UTC')]) {
      const source = new RuleSource({ ...spec, until });
      assert.throws(() => source.after(max, true), RangeError);
      assert.throws(() => source.before(max, true), RangeError);
    }
  });
}

test('UTC daily signed month days merge overlaps and handle leap centuries in either direction', () => {
  const options = { ...base, freq: 'DAILY', interval: 1, byweekday: undefined,
    bymonth: [2, 4], bymonthday: [-1, 29, 30, 31, -1], byhour: [8, 17], bysetpos: [-1] };
  const source = new RuleSource(options);
  for (const [year, lastDay] of [[2400, 29], [2100, 28], [2028, 29]]) {
    const feb = start.with({ year, month: 2, day: lastDay, hour: 17 });
    const apr = feb.with({ month: 4, day: 29 });
    assert.equal(stamp(source.after(feb.toInstant(), false, one())), stamp(apr));
    assert.equal(stamp(source.before(apr.toInstant(), false, one())), stamp(feb));
    assert.equal(stamp(source.after(apr.toInstant(), false, one())), stamp(apr.add({ days: 1 })));
  }
});

test('UTC weekly clock filters inherit the weekday of DTSTART across a skipped month', () => {
  const spec = { ...base, freq: 'WEEKLY', interval: 3, byweekday: undefined, bymonth: [2, 4], byhour: [8, 17] };
  const source = new RuleSource(spec);
  const feb = start.add({ weeks: 6 }).with({ hour: 17 });
  const apr = start.add({ weeks: 15 }).with({ hour: 8 });
  assert.equal(stamp(source.after(feb.toInstant(), false, one())), stamp(apr));
  assert.equal(stamp(source.before(apr.toInstant(), false, one())), stamp(feb));
});

test('unreachable UTC weekdays and positions retain open search errors and finite empty results', () => {
  for (const options of [
    { freq: 'DAILY', interval: 7, byweekday: weekdays(1) },
    { freq: 'WEEKLY', bysetpos: [4] },
  ]) {
    const spec = { ...base, ...options };
    assert.throws(() => new RuleSource(spec).after(start.toInstant(), true), limitError);
    const finite = new RuleSource({ ...spec, until: start.add({ months: 3 }) });
    assert.equal(finite.after(start.toInstant(), true, one()), null);
    assert.deepEqual(finite.all(), []);
  }
});
