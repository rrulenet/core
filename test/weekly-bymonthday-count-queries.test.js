import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource } from '../dist/engine.mjs';

const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };
const weekdays = (...days) => days.map(weekday => ({ weekday }));
const stamp = date => date?.epochNanoseconds ?? null;
const dates = values => Array.from(values, d => d.toPlainDate().toString());

function weekly(start, options) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'WEEKLY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, ...options };
}

for (const zone of ['UTC', 'America/Chicago']) {
  test(`WEEKLY BYMONTHDAY=-1 seeks without inheriting the DTSTART weekday in ${zone}`, () => {
    const at = day => Temporal.ZonedDateTime.from(day + 'T09:00:00.123456789[' + zone + ']');
    const source = new RuleSource(weekly(at('2025-01-01'), { bymonthday: [-1], count: 500 }));
    const previous = at('2049-12-31');
    const next = at('2050-01-31');
    const bound = next.toInstant();
    const last = at('2066-08-31');
    assert.equal(source.allEpochNanoseconds(), undefined);
    for (const cached of [false, true]) {
      if (cached) {
        const list = source.all(new CandidateBudget(500));
        assert.equal(list.length, 500);
        assert.equal(stamp(list.at(-1)), stamp(last));
      }
      assert.equal(source.after(bound, true, one()).toString(), next.toString());
      assert.equal(stamp(source.before(bound, false, one())), stamp(previous));
      assert.equal(stamp(source.after(bound, false, one())), stamp(at('2050-02-28')));
      assert.equal(source.occursAt(bound, one()), true);
      assert.equal(source.occursAt(bound.subtract({ nanoseconds: 1 }), one()), false);
      assert.equal(source.after(last.toInstant(), false, one()), null);
      assert.equal(stamp(source.before(last.add({ years: 10 }).toInstant(), false, one())), stamp(last));
      assert.deepEqual(dates(source.between(previous.toInstant(), bound, false, one())), []);
      assert.throws(() => source.between(previous.toInstant(), bound, true, one()), limitError);
      assert.throws(() => source.all(new CandidateBudget(499)), limitError);
    }
  });

  test(`weekly signed month days skip missing dates and deduplicate overlaps in ${zone}`, () => {
    const spec = weekly('2023-02-27T09:00[' + zone + ']', {
      bymonthday: [1, -31, 29, 30, 31, -1, -2, -1], bymonth: [12, 4, 2, 4], count: 12,
    });
    const source = new RuleSource(spec);
    const expected = [
      '2023-02-27', '2023-02-28', '2023-04-01', '2023-04-29', '2023-04-30',
      '2023-12-01', '2023-12-29', '2023-12-30', '2023-12-31', '2024-02-01', '2024-02-28', '2024-02-29',
    ];
    const leap = spec.dtstart.add({ years: 1, days: 2 }).toInstant();
    assert.equal(stamp(source.after(leap, true, one())), leap.epochNanoseconds);
    assert.deepEqual(dates(source.iterate()), expected);
    assert.deepEqual(dates(source.all()), expected);
  });

  test(`weekly positions rank disjoint month days together before DTSTART clipping in ${zone}`, () => {
    const spec = weekly('2024-12-30T11:00[' + zone + ']', {
      bymonthday: [-2, -1, 1, 3, 31], byhour: [17, 8, 8], bysetpos: [1, 3, -2, -1], count: 3,
    });
    for (const [bymonth, first] of [[[12, 1], '2024-12-31'], [[1], '2025-01-01']]) {
      const source = new RuleSource({ ...spec, bymonth });
      const expected = [first + 'T08:00:00', '2025-01-03T08:00:00', '2025-01-03T17:00:00'];
      assert.deepEqual(source.all().map(d => d.toPlainDateTime().toString()), expected);
    }
  });
}

test('weekly BYMONTHDAY intersects BYDAY without restarting INTERVAL at each month', () => {
  const spec = weekly('2025-01-01T10:00[Europe/Paris]', {
    wkst: 2, interval: 3, byweekday: weekdays(1, 4, 1), bymonth: [1, 3, 4],
    bymonthday: [1, 3, 7, 11, 14, 18, 21, -4, -1], count: 7,
  });
  const source = new RuleSource(spec);
  const last = spec.dtstart.with({ month: 4 }).toInstant();
  assert.equal(stamp(source.after(last, true, one())), last.epochNanoseconds);
  assert.deepEqual(dates(source.all()), [
    '2025-01-03', '2025-01-07', '2025-01-28', '2025-03-07', '2025-03-11', '2025-03-28', '2025-04-01',
  ]);
});

test('weekly month days use nominal dates and count distinct instants after clock changes', () => {
  for (const spec of [
    weekly('1994-12-01T09:00[Pacific/Kiritimati]', { bymonthday: [-1], count: 4 }),
    weekly('2011-12-28T09:00[Pacific/Apia]', { bymonthday: [-2, -1], count: 6 }),
    weekly('2026-03-08T03:15[America/Chicago]', { bymonthday: [8, 10], bymonth: [3],
      byhour: [2, 3], byminute: [0, 15, 30], bysetpos: [1, 2, 3, 4, 5, 6, -1], count: 16 }),
    weekly('2026-10-25T02:15+01:00[Europe/Paris]', { bymonthday: [-7, -1],
      byhour: [2, 3], byminute: [0, 15, 30], count: 15 }),
  ]) {
    // Open iteration still expands calendar periods.
    const expected = [];
    for (const date of new RuleSource({ ...spec, count: undefined }).iterate()) {
      expected.push(date);
      if (expected.length === spec.count) break;
    }
    const source = new RuleSource(spec);
    for (let i = expected.length - 1; i >= 0; i--) {
      const bound = expected[i].toInstant();
      assert.equal(stamp(source.after(bound, false, one())), stamp(expected[i + 1]));
      assert.equal(stamp(source.before(bound, false, one())), stamp(expected[i - 1]));
    }
    assert.deepEqual(source.all().map(String), expected.map(String));
  }
});

test('weekly positions with sparse weekdays repeat across Gregorian cycles', () => {
  const spec = weekly('2024-12-30T09:00[UTC]', {
    bymonth: [1, 2, 12], bymonthday: [-2, 1, 3], byweekday: weekdays(0, 2, 4), interval: 3, bysetpos: [2],
  });
  // Each 400-year cycle contains 20,871 weeks, divisible by the interval.
  const day = 86_400_000;
  const start = spec.dtstart.epochMilliseconds;
  const matches = [];
  for (let week = 0; week < 20_871; week += 3) {
    const kept = [0, 2, 4].map(offset => new Date(start + (7 * week + offset) * day))
      .filter(d => [0, 1, 11].includes(d.getUTCMonth()) &&
        ([1, 3].includes(d.getUTCDate()) || new Date(d.getTime() + 2 * day).getUTCDate() === 1));
    if (kept.length > 1) matches.push(kept[1].getTime());
  }
  const source = new RuleSource({ ...spec, count: 2 * matches.length + 1 });
  const last = Temporal.Instant.fromEpochMilliseconds(matches[0] + 2 * 146_097 * day);
  assert.equal(stamp(source.after(last, true, one())), last.epochNanoseconds);
  assert.equal(source.after(last, false, one()), null);
  assert.equal(source.before(last, false, one()).epochMilliseconds, matches.at(-1) + 146_097 * day);
});

test('dense weekly month-day ranks and streaming budgets work past 32 bits', () => {
  const range = n => Array.from({ length: n }, (_, i) => i);
  const spec = weekly('2000-01-01T00:00:00.000000001[UTC]', {
    bymonthday: [1, -1], byhour: range(24), byminute: range(60), bysecond: range(60), count: 2400 * 24 * 86400 + 1,
  });
  const source = new RuleSource(spec);
  const last = spec.dtstart.add({ years: 2400 }).toInstant();
  const prior = last.subtract({ seconds: 1 });
  assert.equal(stamp(source.after(prior, false, one())), last.epochNanoseconds);
  assert.equal(source.after(last, false, one()), null);
  const stream = source.iterateWindow({ after: prior, inc: true }, one());
  assert.equal(stamp(stream.next().value), prior.epochNanoseconds);
  assert.throws(() => stream.next(), limitError);
  assert.throws(() => source.all(one()), limitError);
});

test('unreachable weekly month days and positions retain search errors', () => {
  for (const options of [{ bymonth: [2], bymonthday: [-31] }, { bymonthday: [1, 15], bysetpos: [2] }]) {
    const spec = weekly('2025-01-01T09:00[UTC]', { ...options, count: 1 });
    assert.throws(() => new RuleSource(spec).all(), limitError);
  }
});

test('weekly month-day queries preserve range errors after COUNT ends', () => {
  const spec = weekly('2025-01-01T09:00[UTC]', { bymonthday: [1], count: 1 });
  const max = Temporal.Instant.fromEpochNanoseconds(8_640_000_000_000_000_000_000n);
  assert.throws(() => new RuleSource(spec).after(max, false), RangeError);
});
