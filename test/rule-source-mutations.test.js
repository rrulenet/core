import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource } from '../dist/engine.mjs';
import { buildRuleSpec, normalizeOptions, parseRuleString } from '../dist/rule.mjs';

function mutableSource(freq = 'YEARLY') {
  const text = `DTSTART:20240101T090000Z\nRRULE:FREQ=${freq};RSCALE=HEBREW;COUNT=3`;
  const spec = buildRuleSpec(normalizeOptions(parseRuleString(text)));
  return { spec, source: new RuleSource(spec) };
}

const instant = text => Temporal.Instant.from(text);
const utc = dates => dates.map(date => date.toInstant().toString());

test('a change from Hebrew YEARLY to open DAILY reaches beyond the finite preview', () => {
  const { spec, source } = mutableSource();
  Object.assign(spec, { freq: 'DAILY', rscale: undefined, count: undefined });
  const after = instant('2026-03-01T09:00Z');
  const before = after.add({ hours: 48 });
  const expected = ['2026-03-01T09:00:00Z', '2026-03-02T09:00:00Z', '2026-03-03T09:00:00Z'];
  assert.deepEqual(utc(source.between(after, before, true)), expected);
  assert.deepEqual(utc([...source.iterateWindow({ after, before, inc: false })]), [expected[1]]);
  assert.equal(source.after(after, true).toInstant().toString(), expected[0]);
  assert.equal(source.before(before, false).toInstant().toString(), expected[1]);
  assert.equal(source.occursAt(before), true);
  assert.equal(source.allEpochNanoseconds(), undefined);
});

for (const [freq, unit] of Object.entries({
  YEARLY: 'years', MONTHLY: 'months', WEEKLY: 'weeks', DAILY: 'days',
  HOURLY: 'hours', MINUTELY: 'minutes', SECONDLY: 'seconds',
})) {
  test(`open ${freq} uses the current interval even after all() populated the fallback cache`, () => {
    const { spec, source } = mutableSource('MONTHLY');
    Object.assign(spec, { rscale: undefined, freq: 'DAILY' });
    assert.equal(source.all().length, 3);
    Object.assign(spec, { freq, interval: 2, count: undefined });
    const dates = [1200, 1202, 1204].map(n => spec.dtstart.add({ [unit]: n }));
    const first = dates[0].toInstant();
    const last = dates[2].toInstant();
    const budget = new CandidateBudget(1);
    assert.deepEqual(utc(source.between(first, last, true, budget)), utc(dates));
    assert.deepEqual(utc(source.between(first, last, false, budget)), utc([dates[1]]));
    assert.ok(source.after(first, false, budget).equals(dates[1]));
    assert.ok(source.before(last, true, budget).equals(dates[2]));
    budget.spend();
  });
}

test('changing to a monthly cadence keeps the constrained day across short months', () => {
  const { spec, source } = mutableSource();
  Object.assign(spec, { freq: 'MONTHLY', rscale: undefined, count: undefined, dtstart: spec.dtstart.with({ day: 31 }) });
  assert.deepEqual(utc(source.between(spec.dtstart.toInstant(), instant('2024-04-01T00:00Z'), true)), [
    '2024-01-31T09:00:00Z', '2024-02-29T09:00:00Z', '2024-03-29T09:00:00Z',
  ]);
});

test('changing to a filtered subdaily rule respects selectors, inclusive UNTIL and query boundaries', () => {
  const { spec, source } = mutableSource();
  const after = instant('2026-03-01T09:00Z');
  const until = after.add({ minutes: 45 });
  Object.assign(spec, {
    freq: 'HOURLY', rscale: undefined, count: undefined, byminute: [45, 15],
    until: until.toZonedDateTimeISO('UTC'),
  });
  const expected = ['2026-03-01T09:15:00Z', '2026-03-01T09:45:00Z'];
  assert.equal(source.after(after, false).toInstant().toString(), expected[0]);
  assert.deepEqual(utc(source.between(after, until, true)), expected);
  assert.equal(source.after(until, false), null);
  Object.assign(spec, { freq: 'MINUTELY', byhour: [9], bysecond: [10], interval: 15 });
  assert.equal(source.after(after, false).toInstant().toString(), '2026-03-01T09:15:10Z');
  Object.assign(spec, { freq: 'SECONDLY', byhour: undefined, byminute: undefined, interval: 5 });
  assert.deepEqual(utc(source.between(after, after.add({ seconds: 20 }), false)), ['2026-03-01T09:00:10Z']);
});

test('a sparse subdaily mutation honors COUNT and charges the budget on cold and cached reads', () => {
  const { spec, source } = mutableSource();
  Object.assign(spec, { freq: 'HOURLY', rscale: undefined, bymonthday: [-1], interval: 6 });
  const limited = () => source.all(new CandidateBudget(2));
  assert.throws(limited, { code: 'RECURRENCE_SEARCH_LIMIT' });
  assert.deepEqual(utc(source.all(new CandidateBudget(3))), [
    '2024-01-31T00:00:00Z', '2024-01-31T06:00:00Z', '2024-01-31T12:00:00Z',
  ]);
  assert.throws(limited, { code: 'RECURRENCE_SEARCH_LIMIT' });
});

function supportsCalendar(id) {
  try {
    Temporal.PlainDate.from('2024-01-01').withCalendar(id);
    return true;
  } catch {
    return false;
  }
}

for (const [changes, calendar, dates] of [
  [{ freq: 'DAILY', bymonthday: [-1] }, 'hebrew', ['2024-01-10', '2024-02-09', '2024-03-10']],
  [{ freq: 'DAILY', rscale: 'INDIAN', byyearday: [1] }, 'indian', ['2024-03-21', '2025-03-22', '2026-03-22']],
  [{ freq: 'HOURLY', rscale: 'INDIAN', byyearday: [1], interval: 24 }, 'iso8601', ['2024-03-21', '2025-03-22', '2026-03-22']],
  [{ freq: 'MINUTELY', interval: 1440, byweekno: [1], byweekday: [{ weekday: 0 }] },
    'iso8601', ['2024-09-30', '2025-09-22', '2026-09-14']],
]) {
  const scale = changes.rscale ?? 'HEBREW';
  test(`switching to ${scale} ${changes.freq} preserves ${calendar} results`, {
    skip: !supportsCalendar(scale.toLowerCase()),
  }, () => {
    const { spec, source } = mutableSource();
    Object.assign(spec, changes);
    const values = source.all(new CandidateBudget(3));
    assert.deepEqual(utc(values), dates.map(date => date + 'T09:00:00Z'));
    assert.ok(values.every(value => value.calendarId === calendar));
  });
}

test('Hebrew monthly SKIP collisions consume COUNT and budget before deduplication', {
  skip: !supportsCalendar('hebrew'),
}, () => {
  const { spec, source } = mutableSource();
  Object.assign(spec, { freq: 'MONTHLY', bymonthday: [30, -1], skip: 'BACKWARD' });
  assert.throws(() => source.all(new CandidateBudget(2)), { code: 'RECURRENCE_SEARCH_LIMIT' });
  assert.deepEqual(utc(source.all(new CandidateBudget(3))), ['2024-01-10T09:00:00Z', '2024-02-09T09:00:00Z']);
});

test('mutated hourly windows keep both sides of an offset fold at nanosecond precision', () => {
  const { spec, source } = mutableSource('MONTHLY');
  const tzid = 'Europe/Paris';
  const dtstart = Temporal.ZonedDateTime.from('2026-10-25T01:30:00.000000001+02:00[Europe/Paris]');
  const first = instant('2026-10-25T00:30:00.000000001Z');
  const second = first.add({ hours: 1 });
  Object.assign(spec, {
    dtstart, tzid, freq: 'HOURLY', rscale: undefined, count: undefined,
    byhour: [2], until: second.toZonedDateTimeISO(tzid),
  });
  assert.deepEqual(utc(source.between(first, second, true)), [first.toString(), second.toString()]);
  assert.deepEqual(source.between(first, second, false), []);
  assert.ok(source.after(first, false).toInstant().equals(second));
  assert.equal(source.after(second, false), null);
});

test('a mutated secondly query treats epoch zero as a real upper bound', () => {
  const { spec, source } = mutableSource();
  const end = instant('1970-01-01T00:00Z');
  const start = end.subtract({ seconds: 2 });
  Object.assign(spec, { dtstart: start.toZonedDateTimeISO('UTC'), freq: 'SECONDLY', rscale: undefined, count: undefined });
  assert.deepEqual(utc(source.between(start, end, false)), ['1969-12-31T23:59:59Z']);
  Object.assign(spec, { bysecond: [59, 0, 1], until: end.toZonedDateTimeISO('UTC') });
  assert.deepEqual(utc(source.between(start, end.add({ seconds: 1 }), true)), ['1969-12-31T23:59:59Z', end.toString()]);
  assert.equal(source.after(end, false), null);
});
