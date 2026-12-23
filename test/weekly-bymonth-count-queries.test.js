import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const weekdays = (...days) => days.map(weekday => ({ weekday }));
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };

function weekly(start, options) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'WEEKLY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, ...options };
}

for (const zone of ['UTC', 'America/Chicago']) {
  test(`WEEKLY BYMONTH COUNT seeks across excluded months and stops at the last rank in ${zone}`, () => {
    const at = day => Temporal.ZonedDateTime.from(day + 'T09:00:00.123456789[' + zone + ']');
    const spec = weekly(at('2025-01-01'), {
      byweekday: weekdays(4, 0, 2, 0), bymonth: [10, 1, 7, 3, 10], count: 1500,
    });
    const source = new RuleSource(spec);
    const bound = at('2050-01-01').toInstant();
    const previous = at('2049-10-29');
    const next = at('2050-01-03');
    const last = at('2053-01-27');
    assert.equal(source.allEpochNanoseconds(), undefined);
    for (const cached of [false, true]) {
      if (cached) {
        const dates = source.all(new CandidateBudget(1500));
        assert.equal(dates.length, 1500);
        assert.equal(stamp(dates.at(-1)), stamp(last));
      }
      assert.equal(source.after(bound, false, one()).toString(), next.toString());
      assert.equal(stamp(source.before(bound, true, one())), stamp(previous));
      assert.equal(source.after(last.toInstant(), false, one()), null);
      assert.equal(stamp(source.before(last.add({ years: 100 }).toInstant(), true, one())), stamp(last));
      assert.equal(source.occursAt(last.toInstant(), one()), true);
      assert.equal(source.occursAt(last.toInstant().subtract({ nanoseconds: 1 }), one()), false);
      assert.deepEqual(stamps(source.between(bound, next.toInstant(), true, one())), [stamp(next)]);
      assert.deepEqual(source.between(previous.toInstant(), next.toInstant(), false, one()), []);
      assert.throws(() => source.between(previous.toInstant(), next.toInstant(), true, one()), limitError);
      assert.throws(() => source.all(new CandidateBudget(1499)), limitError);
    }
  });

  test(`weekly positions filter dates before ranking and clip DTSTART afterwards in ${zone}`, () => {
    const source = new RuleSource(weekly('2025-01-01T11:00[' + zone + ']', {
      bymonth: [1], byweekday: weekdays(0, 2, 4, 6), byhour: [8, 17, 8], bysetpos: [1, -1, 1], count: 10,
    }));
    const expected = [
      '2025-01-05T17:00', '2025-01-06T08:00', '2025-01-12T17:00', '2025-01-13T08:00',
      '2025-01-19T17:00', '2025-01-20T08:00', '2025-01-26T17:00', '2025-01-27T08:00',
      '2025-01-31T17:00', '2026-01-02T08:00',
    ].map(date => Temporal.ZonedDateTime.from(date + '[' + zone + ']'));
    for (const date of expected) assert.equal(stamp(source.after(date.toInstant(), true, one())), stamp(date));
    assert.deepEqual(stamps(source.iterate()), stamps(expected));
    assert.deepEqual(stamps(source.all()), stamps(expected));
  });

  test(`adjacent selected months share a single weekly position across years in ${zone}`, () => {
    const spec = weekly('2024-12-30T09:00[' + zone + ']', {
      bymonth: [1, 12, 12], byweekday: weekdays(0, 2, 4), bysetpos: [-1], count: 6,
    });
    const source = new RuleSource(spec);
    const dates = ['2025-01-03', '2025-01-10', '2025-01-17', '2025-01-24', '2025-01-31', '2025-12-05'];
    assert.equal(source.occursAt(spec.dtstart.toInstant(), one()), false);
    assert.deepEqual(source.all().map(value => value.toPlainDate().toString()), dates);
  });
}

test('the first selected date keeps WKST, INTERVAL and the implicit DTSTART weekday', () => {
  const spec = weekly('2025-01-31T09:00[Europe/Paris]', { bymonth: [2, 4], interval: 3, wkst: 6, count: 5 });
  const implicit = new RuleSource(spec);
  assert.deepEqual(implicit.all().map(d => d.toPlainDate().toString()),
    ['2025-02-21', '2025-04-04', '2025-04-25', '2026-02-13', '2026-04-17']);
  const partial = new RuleSource({ ...spec, byweekday: weekdays(0, 4, 5, 6), bysetpos: [1, -1] });
  assert.deepEqual(partial.all().map(d => d.toPlainDate().toString()),
    ['2025-02-01', '2025-02-16', '2025-02-22', '2025-04-04', '2025-04-05']);
});

test('month membership uses nominal dates and COUNT consumes distinct resolved instants', () => {
  for (const spec of [
    weekly('1994-12-30T09:00[Pacific/Kiritimati]', { bymonth: [12], byweekday: weekdays(5), count: 4 }),
    weekly('2011-12-28T09:00[Pacific/Apia]', { bymonth: [12, 1], byweekday: weekdays(4, 5), count: 9 }),
    weekly('2026-03-08T03:15[America/Chicago]', { bymonth: [3], byweekday: weekdays(6),
      byhour: [2, 3], byminute: [0, 15, 30], bysetpos: [1, 2, 3, -1, -2, -3], count: 28 }),
    weekly('2026-10-25T02:15+01:00[Europe/Paris]', { bymonth: [10, 11], byweekday: weekdays(6),
      byhour: [2, 3], byminute: [0, 15, 30], count: 28 }),
    weekly('2026-10-03T02:00[Australia/Lord_Howe]', { bymonth: [10], byweekday: weekdays(6),
      byhour: [2, 3], byminute: [0, 15, 30, 45], bysetpos: [-1, 1, 3], count: 29 }),
  ]) {
    // Without COUNT, iterate() uses ordinary calendar expansion.
    const expected = [];
    for (const value of new RuleSource({ ...spec, count: undefined }).iterate()) {
      expected.push(value);
      if (expected.length === spec.count) break;
    }
    const source = new RuleSource(spec);
    for (let i = expected.length - 1; i >= 0; i--) {
      const bound = expected[i].toInstant();
      assert.equal(stamp(source.after(bound, false, one())), stamp(expected[i + 1]));
      assert.equal(stamp(source.before(bound, false, one())), stamp(expected[i - 1]));
      assert.equal(source.occursAt(bound, one()), true);
    }
    assert.deepEqual(source.all().map(String), expected.map(String));
  }
});

test('weekly positions restart on whole weeks at the Gregorian cycle boundary', () => {
  // 400 Gregorian years contain exactly 20,871 weeks. The first week
  // begins on a Monday in December and ends in the next January.
  const spec = weekly('2024-12-30T09:00[UTC]', { bymonth: [1, 12], interval: 3,
    byweekday: weekdays(0, 2, 4), bysetpos: [-1, 1] });
  const day = 86_400_000;
  const cycle = [];
  for (let week = 0; week < 20_871; week += 3) {
    const dates = [0, 2, 4].map(offset => new Date(spec.dtstart.epochMilliseconds + (week * 7 + offset) * day))
      .filter(date => [0, 11].includes(date.getUTCMonth()));
    if (dates.length) cycle.push(dates[0]);
    if (dates.length > 1) cycle.push(dates.at(-1));
  }
  const count = 2 * cycle.length + 1;
  const repeated = new RuleSource({ ...spec, count });
  const last = spec.dtstart.add({ years: 800 }).toInstant();
  assert.equal(stamp(repeated.after(last, true, one())), stamp(last));
  assert.equal(repeated.after(last, false, one()), null);
  assert.equal(repeated.before(last, false, one()).epochMilliseconds, cycle.at(-1).getTime() + 146_097 * day);
});

test('dense weekly month filters preserve ranks beyond 32 bits and streaming budgets', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  const spec = weekly('2000-01-01T00:00:00.000000001[UTC]', {
    bymonth: [1], byweekday: weekdays(...range(7)), byhour: range(24), byminute: range(60),
    bysecond: range(60), count: 2000 * 31 * 86400 + 1,
  });
  const source = new RuleSource(spec);
  const last = spec.dtstart.add({ years: 2000 }).toInstant();
  const prior = Temporal.Instant.from('3999-01-31T23:59:59.000000001Z');
  assert.equal(stamp(source.before(last, false, one())), stamp(prior));
  assert.equal(stamp(source.after(prior, false, one())), stamp(last));
  assert.equal(source.after(last, false, one()), null);
  const stream = new SetEngine({ kind: 'source', source }, 1).iterateWindow({ after: prior, inc: true });
  assert.equal(stamp(stream.next().value), stamp(prior));
  assert.throws(() => stream.next(), limitError);
  assert.throws(() => source.all(one()), limitError);
});

test('unreachable weekly positions keep search errors and incomplete final weeks keep range errors', () => {
  const empty = weekly('2025-01-01T09:00[UTC]', { bymonth: [1], bysetpos: [2], count: 1 });
  assert.throws(() => new RuleSource(empty).all(), limitError);
  for (const zone of ['UTC', 'America/Chicago']) {
    const last = Temporal.ZonedDateTime.from('+275760-09-11T07:27:57[' + zone + ']');
    const spec = weekly(last.subtract({ weeks: 52 }), { interval: 52, bymonth: [9], byweekday: weekdays(4, 6), count: 3 });
    assert.equal(new RuleSource({ ...spec, count: 2 }).all().length, 2);
    assert.throws(() => new RuleSource(spec).all(), RangeError);
    assert.throws(() => new RuleSource(spec).after(last.toInstant(), true), RangeError);
  }
});

test('a query at the maximum instant retains the calendar range check after COUNT ends', () => {
  const spec = weekly('2025-01-01T09:00[UTC]', { bymonth: [1], count: 1 });
  const max = Temporal.Instant.fromEpochNanoseconds(8_640_000_000_000_000_000_000n);
  const source = new RuleSource(spec);
  assert.throws(() => source.after(max, false), RangeError);
  assert.throws(() => source.before(max, true), RangeError);
  assert.throws(() => source.occursAt(max), RangeError);
});
