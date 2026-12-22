import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource } from '../dist/engine.mjs';

const weekdays = (...days) => days.map(weekday => ({ weekday }));
const workdays = weekdays(0, 1, 2, 3, 4);
const stamps = values => Array.from(values, date => date.epochNanoseconds);
function yearly(start, options = {}) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return new RuleSource({ freq: 'YEARLY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0,
    byweekday: workdays, bysetpos: [1, -1], ...options });
}

test('first and last workdays match independent day enumeration over a full Gregorian cycle', () => {
  const expected = [];
  for (let year = 2000; year < 2400; year++) {
    const matches = [];
    for (const date = new Date(Date.UTC(year, 0, 1, 9)); date.getUTCFullYear() === year; date.setUTCDate(date.getUTCDate() + 1)) {
      if (date.getUTCDay() >= 1 && date.getUTCDay() <= 5) matches.push(date.getTime());
    }
    expected.push(matches[0], matches.at(-1));
  }
  const rule = yearly('2000-01-01T09:00[UTC]', { count: expected.length });
  assert.deepEqual(rule.all().map(date => date.epochMilliseconds), expected);
});

test('YEARLY ranks complete local clock slots before DTSTART, UNTIL and query clipping', () => {
  const start = '2023-02-13T10:15:00.123456789[America/Chicago]';
  const local = value => Temporal.ZonedDateTime.from(value + ':00.123456789[America/Chicago]');
  const expected = ['2023-12-29T17:45', '2026-01-02T09:00', '2026-12-30T17:45'].map(local);
  const options = { byweekday: weekdays(4, 2, 4), bysetpos: [-1, 1, -1], interval: 3,
    byhour: [17, 9, 9], byminute: [45, 0] };
  const [first, middle, last] = expected.map(date => date.toInstant());
  for (const limit of [{ count: 3 }, { until: expected.at(-1) }]) {
    const source = yearly(start, { ...options, ...limit });
    assert.deepEqual(stamps(source.iterate()), stamps(expected));
    assert.deepEqual(stamps(source.between(first, last, false)), stamps([middle]));
    assert.equal(source.after(first, false).epochNanoseconds, middle.epochNanoseconds);
    assert.equal(source.before(last, false).epochNanoseconds, middle.epochNanoseconds);
    assert.equal(source.occursAt(last), true);
    assert.equal(source.after(last, false), null);
    assert.deepEqual(stamps(source.all()), stamps(expected));
    assert.deepEqual(stamps(source.between(first, last, true)), stamps(expected));
  }
});

test('open YEARLY rules seek past the preview and retain a shifted local date', () => {
  const source = yearly('2011-01-01T09:00[Pacific/Apia]', { byweekday: weekdays(4), bysetpos: [-1] });
  // The last nominal Friday, December 30, was skipped when Apia changed its offset.
  assert.equal(source.after(Temporal.Instant.from('2011-12-01T00:00Z'), false).toString(),
    '2011-12-31T09:00:00+14:00[Pacific/Apia]');

  const open = yearly('2020-03-01T09:00[UTC]', { bysetpos: [1], byweekday: weekdays(0) });
  const point = Temporal.Instant.from('2800-01-03T09:00Z');
  assert.equal(open.before(point, true).epochNanoseconds, point.epochNanoseconds);
  assert.equal(open.after(point, true).epochNanoseconds, point.epochNanoseconds);
  assert.deepEqual(stamps(open.between(point, point, true)), stamps([point]));
  assert.deepEqual(open.between(point, point, false), []);
});

test('dense annual endpoint selection charges only selected slots to the shared budget', () => {
  const range = length => Array.from({ length }, (_, i) => i);
  const dense = () => yearly('2024-01-01T00:00[UTC]', { count: 2,
    byhour: range(24), byminute: range(60), bysecond: range(60) });
  assert.deepEqual(dense().all(new CandidateBudget(2)).map(date => date.toInstant().toString()),
    ['2024-01-01T00:00:00Z', '2024-12-31T23:59:59Z']);
  assert.throws(() => dense().all(new CandidateBudget(1)), { code: 'RECURRENCE_SEARCH_LIMIT' });
});

test('annual selectors that change the matching dates or positions keep full expansion', () => {
  const start = '2024-01-01T09:00[UTC]';
  for (const [options, expected] of [
    [{ bymonth: [2, 3] }, ['2024-02-01', '2024-03-29']],
    [{ bymonthday: [15] }, ['2024-01-15', '2024-11-15']],
    [{ byyearday: [2, 365] }, ['2024-01-02', '2024-12-30']],
    [{ byweekno: [20] }, ['2024-05-13', '2024-05-17']],
    [{ byweekday: [{ weekday: 0, ordinal: 2 }], bysetpos: [-1] }, ['2024-01-08']],
    [{ bysetpos: [1, -2] }, ['2024-01-01', '2024-12-30']],
    [{ byeaster: 1, bysetpos: [1] }, ['2024-04-01']],
  ]) {
    const rule = yearly(start, { ...options, count: expected.length });
    assert.deepEqual(rule.all().map(date => date.toPlainDate().toString()), expected, JSON.stringify(options));
  }
});

test('first weekday of the final partial Temporal year retains the general range check', () => {
  const source = yearly('+275760-01-01T09:00[UTC]', { count: 1, bysetpos: [1] });
  assert.throws(() => source.all(), RangeError);
});
