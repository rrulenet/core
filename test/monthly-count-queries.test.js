import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const stamp = value => value?.epochNanoseconds ?? null;
const stamps = values => Array.from(values, stamp);
const instant = ns => Temporal.Instant.fromEpochNanoseconds(ns);
const weekdays = (...values) => values.map(weekday => ({ weekday }));
const base = { freq: 'MONTHLY', wkst: 0, interval: 1, count: 15, tzid: 'UTC',
  dtstart: Temporal.ZonedDateTime.from('2024-01-31T12:15:00.123456789[UTC]') };

// The unbounded source uses ordinary period expansion. Stop it after the same
// number of results without calling all() on the counted source.
function reference(spec) {
  const values = [];
  if (!spec.count) return values;
  for (const date of new RuleSource({ ...spec, count: undefined }).iterate()) {
    values.push(stamp(date));
    if (values.length === spec.count) break;
  }
  return values;
}

function check(spec) {
  const expected = reference(spec);
  const source = new RuleSource(spec);
  const start = stamp(spec.dtstart);
  const end = (expected.at(-1) ?? start) + 60n * 86400_000_000_000n;
  const probes = [start - 1n, start, end, ...expected.flatMap(t => [t - 1n, t, t + 1n])];
  for (const cached of [false, true]) {
    if (cached) assert.deepEqual(stamps(source.all()), expected);
    for (const t of probes) {
      const bound = instant(t);
      assert.equal(source.occursAt(bound), expected.includes(t));
      for (const inc of [false, true]) {
        const lower = expected.filter(ns => inc ? ns >= t : ns > t);
        const upper = expected.filter(ns => inc ? ns <= t : ns < t);
        assert.equal(stamp(source.after(bound, inc)), lower[0] ?? null);
        assert.equal(stamp(source.before(bound, inc)), upper.at(-1) ?? null);
        assert.deepEqual(stamps(source.between(bound, instant(end), inc)), lower);
        assert.deepEqual(stamps(source.between(bound, bound, inc)), inc && expected.includes(t) ? [t] : []);
      }
    }
    assert.deepEqual(source.between(instant(end), instant(start), true), []);
    assert.deepEqual(stamps(source.iterate()), expected);
  }
}

test('monthly COUNT clips the first period after ranking and preserves nanosecond query bounds', () => {
  for (const selectors of [
    { count: 0 }, { count: 1 }, {}, { bymonthday: [-1] },
    { byweekday: weekdays(0, 1, 2, 3, 4), bysetpos: [-1] },
    { byweekday: weekdays(5, 6, 5), bysetpos: [-1, 1, -1], interval: 3 },
    { byweekday: [{ weekday: 0, ordinal: 5 }] },
    { byweekday: [{ weekday: 2, ordinal: -2 }], interval: 7 },
    { byweekday: [{ weekday: 1, ordinal: 1 }, { weekday: 4 }], bymonth: [2, 6, 9] },
    { bymonthday: [1, 28, 29, 30, 31, -1, -31], byweekday: weekdays(1, 3, 5) },
    { bymonthday: [1, 31, -1], bysetpos: [2, -2, 1, -1, 2], byhour: [8, 8, 14] },
    { byweekday: weekdays(4, 0), bysetpos: [-1, 1], byhour: [20, 6, 20], byminute: [15, 0], bysecond: [30, 0] },
  ]) check({ ...base, ...selectors });
});

test('month selection repeats across skipped months, small years and both sides of the epoch', () => {
  for (const start of ['-000001-12-31', '0000-01-01', '0099-11-30', '1899-12-31', '1969-12-31', '2099-12-31']) {
    const dtstart = Temporal.ZonedDateTime.from(start + 'T23:59:59.999999999[UTC]');
    check({ ...base, dtstart, interval: 2, bymonthday: [29, 31, -1], bysetpos: [-1] });
  }
});

test('monthly COUNT jumps over multiple Gregorian cycles and stops at the last rank', () => {
  const dtstart = Temporal.ZonedDateTime.from('2000-02-29T09:00:00.123456789[UTC]');
  // Each 400-year cycle contains 97 leap days and 2,800 months with a 31st.
  for (const [options, start, perCycle] of [
    [{ bymonth: [2], bymonthday: [29], interval: 12 }, dtstart, 97],
    [{ bymonthday: [31] }, dtstart.with({ month: 3, day: 31 }), 2800],
    [{ bymonthday: [-1], interval: 5 }, dtstart, 960],
  ]) {
    const source = new RuleSource({ ...base, ...options, dtstart: start, count: 5 * perCycle + 1 });
    const target = start.add({ years: 2000 }).toInstant();
    const later = target.add({ hours: 24 * 366 });
    assert.equal(stamp(source.after(target, true, new CandidateBudget(1))), stamp(target));
    assert.equal(source.after(target, false, new CandidateBudget(1)), null);
    assert.equal(stamp(source.before(later, true, new CandidateBudget(1))), stamp(target));
    assert.deepEqual(stamps(source.between(target, later, true, new CandidateBudget(1))), [stamp(target)]);
  }
});

test('dense monthly queries charge returned slots without replaying earlier COUNT results', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  const source = new RuleSource({ ...base, count: 1_000_000_000, bymonthday: [1, -1],
    byhour: range(24), byminute: range(60), bysecond: range(60) });
  const point = Temporal.Instant.from('2224-03-01T11:00:00.123456789Z');
  const next = point.add({ seconds: 1 });
  assert.equal(stamp(source.after(point, false, new CandidateBudget(1))), stamp(next));
  assert.equal(stamp(source.before(point, true, new CandidateBudget(1))), stamp(point));
  assert.equal(source.occursAt(point, new CandidateBudget(1)), true);
  assert.deepEqual(stamps(source.between(point, next, true, new CandidateBudget(2))), stamps([point, next]));
  assert.throws(() => source.between(point, next, true, new CandidateBudget(1)), { code: 'RECURRENCE_SEARCH_LIMIT' });
  assert.throws(() => source.all(new CandidateBudget(2)), { code: 'RECURRENCE_SEARCH_LIMIT' });
  const engine = new SetEngine({ kind: 'source', source }, 1);
  const iter = engine.iterateWindow({ after: point, inc: false });
  assert.equal(stamp(iter.next().value), stamp(next));
  assert.throws(() => iter.next(), { code: 'RECURRENCE_SEARCH_LIMIT' });
});

test('unreachable monthly selectors retain bounded absence and open search exhaustion', () => {
  for (const filters of [{ bymonth: [2], interval: 12 }, { bymonthday: [1], bysetpos: [2] },
    { bymonth: [2], bymonthday: [30] }]) {
    const source = new RuleSource({ ...base, ...filters });
    const from = base.dtstart.toInstant();
    const to = from.add({ hours: 24 * 366 });
    assert.equal(source.before(to, true), null);
    assert.deepEqual(source.between(from, to, true), []);
    assert.throws(() => source.after(from, true), { code: 'RECURRENCE_SEARCH_LIMIT' });
    assert.throws(() => source.all(), { code: 'RECURRENCE_SEARCH_LIMIT' });
  }
});

test('monthly COUNT preserves range errors at the final partial Temporal month', () => {
  const dtstart = Temporal.ZonedDateTime.from('+275760-08-13T00:00[UTC]');
  const source = new RuleSource({ ...base, dtstart, bymonthday: [13, 14], count: 100 });
  assert.throws(() => source.all(), RangeError);
  const earlier = dtstart.subtract({ years: 1 });
  const sparse = new RuleSource({ ...base, dtstart: earlier, interval: 24 });
  assert.throws(() => sparse.all(), RangeError);
});

test('named zones and Gregorian SKIP agree with ordinary calendar expansion', () => {
  const dtstart = Temporal.ZonedDateTime.from('2025-01-09T02:30[America/Chicago]');
  check({ ...base, dtstart, tzid: 'America/Chicago', count: 4 });
  check({ ...base, rscale: 'GREGORIAN', skip: 'FORWARD', bymonthday: [1, 31], count: 7 });
});

function local(start, options) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { ...base, dtstart, tzid: dtstart.timeZoneId, ...options };
}

test('named monthly COUNT seeks distant ranks in either direction without replaying prior months', () => {
  for (const zone of ['America/Chicago', 'Europe/Paris', 'Asia/Kathmandu', 'Australia/Lord_Howe']) {
    const spec = local('2025-01-01T09:00:00.123456789[' + zone + ']', {
      byweekday: weekdays(0, 1, 2, 3, 4), bysetpos: [-1], count: 8701,
    });
    const source = new RuleSource(spec);
    let last = spec.dtstart.add({ years: 725 }).with({ day: 31 });
    while (last.dayOfWeek > 5) last = last.subtract({ days: 1 });
    const target = last.toInstant();
    const later = target.add({ hours: 24 * 50 });
    assert.equal(source.after(target, true, new CandidateBudget(1)).toString(), last.toString());
    assert.equal(source.after(target, false, new CandidateBudget(1)), null);
    assert.equal(source.before(later, true, new CandidateBudget(1)).toString(), last.toString());
    assert.equal(source.occursAt(target, new CandidateBudget(1)), true);
    assert.deepEqual(stamps(source.between(target, later, true, new CandidateBudget(1))), [stamp(last)]);
    assert.deepEqual(stamps(source.iterateWindow({ after: target, inc: true }, new CandidateBudget(1))), [stamp(last)]);
  }
});

test('named monthly ranks preserve clock gaps, overlaps, skipped dates and partial first months', () => {
  const clocks = { byhour: [2, 3], byminute: [0, 15, 30, 45], count: 12 };
  for (const spec of [
    local('2026-03-29T03:15:00.123456789[Europe/Paris]', { ...clocks, bymonthday: [29] }),
    local('2026-10-25T02:15:00.123456789+01:00[Europe/Paris]', { ...clocks, bymonthday: [25] }),
    local('2026-10-04T02:35:00.123456789[Australia/Lord_Howe]', { ...clocks, byminute: [0, 15, 30, 40] }),
    local('2011-12-01T09:00:00.000000001[Pacific/Apia]', { bymonthday: [29, 30, 31] }),
    local('1994-12-01T09:00[Pacific/Kiritimati]', { bymonthday: [1, -1], bysetpos: [1, -1] }),
    local('2026-02-01T03:00[America/Chicago]', { ...clocks, byweekday: weekdays(6), bysetpos: [9, 12, 14, -1] }),
    local('2025-01-31T23:59:59.999999999[Asia/Kathmandu]', { bymonthday: [31], interval: 5 }),
    local('2026-03-29T03:10[Europe/Paris]', { byweekday: weekdays(6), bysetpos: [-1], byhour: [1, 2], byminute: [30] }),
  ]) check(spec);
});

test('monthly COUNT merges shifted slots before clipping and counts each instant once', () => {
  // 02:00 and 02:30 shift to 03:00 and 03:30. Both coincide with regular slots.
  const source = new RuleSource(local('2026-03-08T03:15[America/Chicago]', {
    bymonthday: [8], byhour: [2, 3], byminute: [0, 30], count: 3,
  }));
  const expected = ['2026-03-08T08:30Z', '2026-04-08T07:00Z', '2026-04-08T07:30Z'].map(v => Temporal.Instant.from(v));
  assert.equal(stamp(source.before(expected[2], true, new CandidateBudget(1))), stamp(expected[2]));
  assert.equal(source.after(expected[2], false, new CandidateBudget(1)), null);
  assert.deepEqual(stamps(source.all(new CandidateBudget(3))), stamps(expected));
  assert.throws(() => source.all(new CandidateBudget(2)), { code: 'RECURRENCE_SEARCH_LIMIT' });
});

test('dense monthly queries account for successive DST changes and reuse earlier ranks out of order', () => {
  // Each year the second Sunday of March contributes just one instant.
  // The other eleven months each contribute two.
  const spec = local('2025-01-01T00:00[America/Chicago]', {
    byweekday: [{ weekday: 6, ordinal: 2 }], byhour: [2, 3], byminute: [30], count: 23 * 10,
  });
  const source = new RuleSource(spec);
  const expected = reference(spec);
  for (const i of [229, 4, 119, 27, 0, 228]) {
    const bound = instant(expected[i]);
    assert.equal(stamp(source.after(bound, true, new CandidateBudget(1))), expected[i]);
    assert.equal(stamp(source.before(bound, false, new CandidateBudget(1))), expected[i - 1] ?? null);
    assert.equal(stamp(source.after(bound, false, new CandidateBudget(1))), expected[i + 1] ?? null);
  }
  assert.deepEqual(stamps(source.iterate()), expected);
  assert.deepEqual(stamps(source.all()), expected);
});

test('second grids skip entire duplicate hours without exhausting a one-result budget', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  const source = new RuleSource(local('2025-01-01T00:00:00.123456789[America/Chicago]', {
    count: 1_000_000_000, byweekday: [{ weekday: 6, ordinal: 2 }],
    byhour: range(24), byminute: range(60), bysecond: range(60),
  }));
  const point = Temporal.Instant.from('2050-03-13T08:00:00.123456789Z');
  const previous = point.subtract({ seconds: 1 });
  const next = point.add({ seconds: 1 });
  assert.equal(stamp(source.after(point, true, new CandidateBudget(1))), stamp(point));
  assert.equal(stamp(source.after(point, false, new CandidateBudget(1))), stamp(next));
  assert.equal(stamp(source.before(point, false, new CandidateBudget(1))), stamp(previous));
  assert.deepEqual(stamps(source.between(previous, next, false, new CandidateBudget(1))), [stamp(point)]);
});
