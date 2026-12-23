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
const dtstart = Temporal.ZonedDateTime.from('2025-01-06T09:00:00.123456789[America/Chicago]');
const base = { dtstart, tzid: dtstart.timeZoneId, wkst: 6, interval: 1 };

for (const freq of ['DAILY', 'WEEKLY']) {
  // Both grids select Monday, Wednesday and Friday every other week.
  const spec = { ...base, freq, interval: 2, byweekday: weekdays(4, 0, 2, 0) };
  const monday = dtstart.add({ weeks: 40000 });
  const wednesday = monday.add({ days: 2 });
  const friday = monday.add({ days: 4 });

  test(`unfiltered zoned ${freq} keeps local time across DST and shares a set budget`, () => {
    const start = dtstart.with({ month: 3, day: 8 });
    const next = start.add({ days: freq === 'DAILY' ? 1 : 7 });
    assert.notEqual(start.offset, next.offset);
    for (const until of [undefined, next]) {
      const rule = dtstart => new RuleSource({ ...base, freq, dtstart, until });
      const source = rule(start);
      assert.equal(source.after(start.toInstant(), false, one()).toString(), next.toString());
      assert.equal(source.before(next.toInstant(), false, one()).toString(), start.toString());
      const set = new SetEngine({
        kind: 'difference', include: { kind: 'source', source },
        exclude: { kind: 'source', source: rule(start.subtract({ hours: 1 })) },
      }, 1);
      assert.equal(stamp(set.after(start.toInstant(), false)), stamp(next));
    }
  });

  test(`open zoned ${freq} seeks beyond the preview and charges only selected instants`, () => {
    const source = new RuleSource(spec);
    const a = monday.toInstant(), b = friday.toInstant();
    for (const cached of [false, true]) {
      if (cached) assert.equal(source.all().length, 513);
      assert.equal(source.after(a, false, one()).toString(), wednesday.toString());
      assert.equal(stamp(source.before(b, false, one())), stamp(wednesday));
      assert.equal(stamp(source.after(b, false, one())), stamp(monday.add({ weeks: 2 })));
      assert.equal(stamp(source.before(a, false, one())), stamp(friday.subtract({ weeks: 2 })));
      assert.deepEqual(stamps(source.between(a, b, false, one())), [stamp(wednesday)]);
      assert.deepEqual(stamps(source.iterateWindow({ after: a, before: b, inc: true }, new CandidateBudget(3))),
        stamps([monday, wednesday, friday]));
      assert.throws(() => source.between(a, b, true, new CandidateBudget(2)), limitError);
      assert.deepEqual(source.between(b, a, true, one()), []);
      const stream = new SetEngine({ kind: 'source', source }, 1).iterateWindow({ after: a, inc: false });
      assert.equal(stamp(stream.next().value), stamp(wednesday));
      assert.throws(() => stream.next(), limitError);
      assert.equal(source.before(dtstart.toInstant(), false, one()), null);
    }
  });

  test(`zoned ${freq} clips UNTIL by instant to the nanosecond`, () => {
    for (const delta of [-1n, 0n, 1n]) {
      const until = instant(stamp(friday) + delta).toZonedDateTimeISO('UTC');
      const source = new RuleSource({ ...spec, until });
      const last = delta < 0n ? wednesday : friday;
      assert.equal(stamp(source.before(friday.add({ years: 10 }).toInstant(), false, one())), stamp(last));
      assert.equal(source.occursAt(friday.toInstant(), one()), delta >= 0n);
      assert.equal(source.occursAt(instant(stamp(last) - 1n), one()), false);
      assert.equal(source.after(last.toInstant(), false, one()), null);
      assert.equal(stamp(source.after(instant(stamp(last) - 1n), false, one())), stamp(last));
      assert.deepEqual(stamps(source.iterateWindow({ after: wednesday.toInstant(), inc: true })),
        delta < 0n ? stamps([wednesday]) : stamps([wednesday, friday]));
    }
    const empty = new RuleSource({ ...spec, until: dtstart.subtract({ nanoseconds: 1 }) });
    assert.equal(empty.after(dtstart.toInstant(), true, one()), null);
    assert.equal(empty.before(friday.toInstant(), true, one()), null);
  });

  test(`zoned ${freq} merges shifted slots across spring gaps even with an inclusive UNTIL`, () => {
    const until = Temporal.ZonedDateTime.from('2026-03-08T03:30[America/Chicago]');
    const source = new RuleSource({ ...base, freq, until, byweekday: weekdays(6), byhour: [2, 3], byminute: [0, 30],
      dtstart: dtstart.with({ millisecond: 0, microsecond: 0, nanosecond: 0 }) });
    const first = until.subtract({ minutes: 30 });
    const lo = first.subtract({ hours: 1 }).toInstant();
    const hi = until.add({ hours: 1 }).toInstant();
    assert.deepEqual(stamps(source.between(lo, hi, true, new CandidateBudget(2))), stamps([first, until]));
    assert.equal(stamp(source.before(until.toInstant(), false, one())), stamp(first));
    assert.equal(stamp(source.after(first.toInstant(), false, one())), stamp(until));
    assert.equal(source.after(until.toInstant(), false, one()), null);
  });

  test(`zoned ${freq} resolves the Paris overlap once and clips a late DTSTART`, () => {
    const second = Temporal.ZonedDateTime.from('2026-10-25T02:15+01:00[Europe/Paris]');
    const options = { ...base, freq, tzid: second.timeZoneId, byweekday: weekdays(6), byhour: [2, 3] };
    const source = new RuleSource({ ...options, dtstart: second.subtract({ weeks: 4 }) });
    const point = second.toInstant();
    assert.equal(source.occursAt(point, one()), false);
    assert.equal(stamp(source.before(point, true, one())), stamp(second.subtract({ hours: 1 })));
    assert.equal(stamp(source.after(point, true, one())), stamp(second.add({ hours: 1 })));
    const late = new RuleSource({ ...options, dtstart: second });
    assert.equal(late.before(point, true, one()), null);
    assert.equal(stamp(late.after(point, true, one())), stamp(second.add({ hours: 1 })));
  });
}

test('zoned month filters preserve phase when seeks change direction', () => {
  for (const spec of [
    { ...base, freq: 'DAILY', bymonth: [2, 3, 10], bymonthday: [-1, 31] },
    { ...base, freq: 'WEEKLY', byweekday: weekdays(0, 2, 4), bymonth: [2, 3, 10] },
  ]) {
    const source = new RuleSource(spec);
    for (const year of [2800, 2025, 2100, 2400]) {
      const april = dtstart.with({ year, month: 4, day: 1 });
      const march = april.subtract({ days: 1 });
      const october = april.add({ months: 6 });
      const prior = spec.bymonthday ? march : march.subtract({ days: [0, 1, 0, 1, 0, 1, 2][march.dayOfWeek - 1] });
      const next = spec.bymonthday ? october.with({ day: 31 }) : october.add({ days: [0, 1, 0, 1, 0, 2, 1][october.dayOfWeek - 1] });
      assert.equal(stamp(source.before(april.toInstant(), true, one())), stamp(prior));
      assert.equal(stamp(source.after(april.toInstant(), true, one())), stamp(next));
      assert.equal(stamp(source.before(march.toInstant(), true, one())), stamp(prior));
      if (spec.bymonthday) assert.equal(stamp(source.before(march.toInstant(), false, one())), stamp(march.subtract({ months: 1 })));
    }
  }
});

test('weekly positions use WKST and the full week before clipping at DTSTART', () => {
  const spec = { ...base, freq: 'WEEKLY', byweekday: weekdays(6, 0, 4), byhour: [8, 17], bysetpos: [1, -1, 1] };
  const source = new RuleSource(spec);
  assert.equal(stamp(source.after(dtstart.toInstant(), true, one())), stamp(dtstart.add({ days: 4 }).with({ hour: 17 })));
  // A week crossing a month boundary must filter dates before selecting positions.
  const feb = new RuleSource({ ...spec, bymonth: [2], byweekday: weekdays(6, 0, 5), bysetpos: [1] });
  assert.equal(stamp(feb.after(dtstart.toInstant(), true)), stamp(dtstart.with({ month: 2, day: 1, hour: 8 })));
});

test('a skipped date in Apia merges with the next selected date', () => {
  const start = Temporal.ZonedDateTime.from('2011-12-29T09:00[Pacific/Apia]');
  const source = new RuleSource({ ...base, freq: 'DAILY', dtstart: start, tzid: start.timeZoneId });
  const end = start.with({ day: 31 });
  assert.deepEqual(stamps(source.between(start.toInstant(), end.toInstant(), true, new CandidateBudget(2))), stamps([start, end]));
  assert.equal(stamp(source.before(end.toInstant(), false, one())), stamp(start));
});

test('dense local days handle a half-hour jump without exhausting the query budget', () => {
  const start = Temporal.ZonedDateTime.from('2025-01-01T00:00[Australia/Lord_Howe]');
  const range = n => Array.from({ length: n }, (_, i) => i);
  const source = new RuleSource({ ...base, freq: 'DAILY', dtstart: start, tzid: start.timeZoneId,
    byhour: range(24), byminute: range(60), bysecond: range(60) });
  const t = Temporal.Instant.from('2026-10-03T15:30Z');
  assert.equal(stamp(source.before(t, false, one())), stamp(t.subtract({ seconds: 1 })));
  assert.equal(stamp(source.after(t, false, one())), stamp(t.add({ seconds: 1 })));
  assert.equal(source.occursAt(t, one()), true);
});

test('a zoned UNTIL at the Temporal limit retains calendar range errors', () => {
  const max = instant(8_640_000_000_000_000_000_000n);
  const until = max.toZonedDateTimeISO(base.tzid);
  const source = new RuleSource({ ...base, freq: 'WEEKLY', dtstart: until.subtract({ weeks: 514 }), until });
  assert.throws(() => source.after(max.subtract({ hours: 21 * 24 }), false), RangeError);
});
