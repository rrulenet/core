import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource } from '../dist/engine.mjs';
import { buildRuleSpec, normalizeOptions, parseRuleString } from '../dist/rule.mjs';

const instant = text => Temporal.Instant.from(text);
const utc = value => value?.toInstant().toString();
const start = '20261228T112328Z';

function supports(scale) {
  try {
    Temporal.PlainDate.from('2026-12-28').withCalendar(scale.toLowerCase());
    return true;
  } catch {
    return false;
  }
}

function spec(rule, dtstart = start) {
  return buildRuleSpec(normalizeOptions(parseRuleString(`DTSTART:${dtstart}\nRRULE:${rule}`)));
}

function checkQueries(source, expected) {
  const lower = instant(expected[0]);
  const upper = instant(expected.at(-1));
  assert.equal(utc(source.after(lower, true)), expected[0]);
  assert.equal(utc(source.after(lower, false)), expected[1]);
  assert.equal(utc(source.before(upper, false)), expected.at(-2));
  assert.equal(utc(source.before(upper, true)), expected.at(-1));
  assert.deepEqual(source.between(lower, upper, true).map(utc), expected);
  assert.deepEqual(source.between(lower, upper, false).map(utc), expected.slice(1, -1));
  assert.deepEqual([...source.iterateWindow({ after: lower, before: upper, inc: true })].map(utc), expected);
  assert.ok(source.occursAt(lower));
  assert.ok(!source.occursAt(lower.add({ nanoseconds: 1 })));
}

// The runtime calendar data can disagree by one day here. Determine the
// first day from an independent ISO date inside the first Chinese month.
const chineseNewYear = supports('CHINESE')
  ? Temporal.PlainDate.from('2027-02-15').withCalendar('chinese').with({ day: 1 }).withCalendar('iso8601').toString()
  : null;

for (const [scale, years, months] of [
  ['HEBREW', ['2027-10-02', '2028-09-21', '2029-09-10'], ['2027-01-09', '2027-02-08', '2027-03-10']],
  ['CHINESE', [chineseNewYear, '2028-01-26', '2029-02-13'], ['2027-01-08', chineseNewYear, '2027-03-08']],
  ['INDIAN', ['2027-03-22', '2028-03-21', '2029-03-22'], ['2027-01-21', '2027-02-20', '2027-03-22']],
]) {
  const skip = !supports(scale);
  for (const [freq, dates] of [['YEARLY', years], ['MONTHLY', months]]) {
    const rule = `FREQ=${freq};RSCALE=${scale};BYMONTHDAY=1` + (freq === 'YEARLY' ? ';BYMONTH=1' : '');
    const expected = dates.map(date => date + 'T09:00:00Z');
    const clock = ';BYHOUR=9;BYMINUTE=0;BYSECOND=0';
    for (const [name, bound] of [
      ['COUNT', ';COUNT=3'], ['UNTIL', ';UNTIL=' + dates[2].replaceAll('-', '') + 'T090000Z'], ['open', ''],
    ]) {
      test(`${scale} ${freq} ${name} uses the selected local clock in every query`, { skip }, () => {
        const input = spec(rule + clock + bound);
        const source = new RuleSource(input);
        assert.equal(utc(source.after(input.dtstart.toInstant(), false)), expected[0]);
        checkQueries(source, expected);
        if (bound) {
          const values = source.all();
          assert.deepEqual(values.map(utc), expected);
          assert.ok(values.every(value => value.calendarId === scale.toLowerCase()));
          assert.deepEqual([...source.iterate()].map(utc), expected);
          checkQueries(source, expected);
          assert.equal(source.after(instant(expected[2]), false), null);
        }
      });
    }
    test(`${scale} ${freq} inherits only unspecified time fields`, { skip }, () => {
      for (const [selector, time] of [['BYHOUR=9', '09:23:28'], ['BYMINUTE=0', '11:00:28'], ['BYSECOND=1', '11:23:01']]) {
        const input = spec(`${rule};${selector};COUNT=1`);
        input.dtstart = input.dtstart.with({ millisecond: 123, microsecond: 456, nanosecond: 789 });
        assert.deepEqual(new RuleSource(input).all().map(utc), [`${dates[0]}T${time}.123456789Z`]);
      }
    });
  }
}

const skip = !supports('HEBREW');
test('HEBREW YEARLY ranks unique clock combinations before clipping to DTSTART and COUNT', { skip }, () => {
  const rule = 'FREQ=YEARLY;RSCALE=HEBREW;BYMONTH=1;BYMONTHDAY=1;BYHOUR=13,9,13;BYMINUTE=30,0;BYSECOND=10,0;COUNT=4';
  const all = suffix => new RuleSource(spec(rule + suffix, '20260912T091500Z')).all().map(utc);
  assert.deepEqual(all(''), ['2026-09-12T09:30:00Z', '2026-09-12T09:30:10Z', '2026-09-12T13:00:00Z', '2026-09-12T13:00:10Z']);
  assert.deepEqual(all(';BYSETPOS=-1,1,-1'), ['2026-09-12T13:30:10Z', '2027-10-02T09:00:00Z',
    '2027-10-02T13:30:10Z', '2028-09-21T09:00:00Z']);
});

test('Hebrew weekday and week-number branches apply the clock before BYSETPOS', { skip }, () => {
  const monthly = new RuleSource(spec('FREQ=MONTHLY;RSCALE=HEBREW;BYDAY=MO;BYHOUR=8,17;BYSETPOS=-1;COUNT=2', '20240101T000000Z'));
  assert.deepEqual(monthly.all().map(utc), ['2024-01-08T17:00:00Z', '2024-02-05T17:00:00Z']);
  const yearly = new RuleSource(spec('FREQ=YEARLY;RSCALE=HEBREW;BYWEEKNO=1;BYDAY=MO;BYHOUR=8,17;COUNT=2', '20240101T000000Z'));
  assert.deepEqual(yearly.all().map(utc), ['2024-09-30T08:00:00Z', '2024-09-30T17:00:00Z']);
});

test('open Hebrew MONTHLY queries can seek beyond the preview across leap months', { skip }, () => {
  const input = spec('FREQ=MONTHLY;RSCALE=HEBREW;INTERVAL=2;BYMONTHDAY=1;BYHOUR=9');
  const source = new RuleSource(input);
  const first = input.dtstart.withCalendar('hebrew').with({ day: 1, hour: 9 });
  const expected = [1100, 1102, 1104].map(months => utc(first.add({ months })));
  assert.equal(source.all().length, 513);
  checkQueries(source, expected);
});

test('dense Hebrew MONTHLY candidates are lazy and charge the search budget per clock slot', { skip }, () => {
  const range = n => Array.from({ length: n }, (_, i) => i);
  const input = { ...spec('FREQ=MONTHLY;RSCALE=HEBREW;BYMONTHDAY=1;COUNT=2'),
    byhour: range(24), byminute: range(60), bysecond: range(60) };
  const source = new RuleSource(input);
  assert.throws(() => source.all(new CandidateBudget(1)), { code: 'RECURRENCE_SEARCH_LIMIT' });
  assert.deepEqual(source.all(new CandidateBudget(2)).map(utc), ['2027-01-09T00:00:00Z', '2027-01-09T00:00:01Z']);
});

test('Hebrew clocks resolve a spring gap once and choose the earlier autumn offset', { skip }, () => {
  for (const [date, day, expected] of [
    ['2026-03-28', 11, ['2026-03-29T01:30:00Z', '2026-03-29T01:45:00Z']],
    ['2026-10-24', 14, ['2026-10-25T00:30:00Z', '2026-10-25T00:45:00Z', '2026-10-25T02:30:00Z', '2026-10-25T02:45:00Z']],
  ]) {
    const input = spec(`FREQ=MONTHLY;RSCALE=HEBREW;BYMONTHDAY=${day};BYHOUR=2,3;BYMINUTE=30,45;BYSECOND=0`);
    input.tzid = 'Europe/Paris';
    input.dtstart = Temporal.ZonedDateTime.from(`${date}T11:23:28[Europe/Paris]`);
    input.until = instant(expected.at(-1)).toZonedDateTimeISO(input.tzid);
    const source = new RuleSource(input);
    assert.deepEqual(source.all().map(utc), expected);
    checkQueries(source, expected);
  }
});

test('Hebrew SKIP=FORWARD merges adjacent months after ranking each month separately', { skip }, () => {
  const rule = 'FREQ=MONTHLY;RSCALE=HEBREW;SKIP=FORWARD;BYMONTHDAY=1,31;BYHOUR=8,17;BYSETPOS=1,-1';
  const expected = ['2027-01-09T08:23:28Z', '2027-01-09T17:23:28Z', '2027-02-08T08:23:28Z', '2027-02-08T17:23:28Z'];
  assert.deepEqual(new RuleSource(spec(rule + ';COUNT=4')).all().map(utc), expected);
  checkQueries(new RuleSource(spec(rule)), expected);
  const sparse = new RuleSource(spec(rule + ';INTERVAL=2'));
  assert.ok(sparse.occursAt(instant(expected[1])));
  assert.equal(utc(sparse.after(instant(expected[0]), false)), expected[1]);
});

test('Hebrew negative days and SKIP=BACKWARD count distinct times on the adjusted date', { skip }, () => {
  const source = new RuleSource(spec('FREQ=MONTHLY;RSCALE=HEBREW;SKIP=BACKWARD;BYMONTHDAY=-1,31;BYHOUR=9,17;COUNT=3'));
  const expected = ['2027-01-08T09:23:28Z', '2027-01-08T17:23:28Z', '2027-02-07T09:23:28Z'];
  assert.deepEqual(source.all().map(utc), expected);
  checkQueries(source, expected);
});

test('Hebrew intercalary month codes keep the selected clock and inherit the calendar day', { skip }, () => {
  const input = spec('FREQ=YEARLY;RSCALE=HEBREW;BYMONTH=5L;BYHOUR=9,18;COUNT=2', '20240210T112328Z');
  assert.deepEqual(new RuleSource(input).all().map(utc), ['2024-02-10T18:23:28Z', '2027-02-08T09:23:28Z']);
});

test('a mutable RSCALE source picks up clock selectors and a subsequent change of frequency', { skip }, () => {
  const input = spec('FREQ=YEARLY;RSCALE=HEBREW;BYMONTH=1;BYMONTHDAY=1');
  const source = new RuleSource(input);
  input.byhour = [9];
  assert.equal(utc(source.after(input.dtstart.toInstant(), true)), '2027-10-02T09:23:28Z');
  Object.assign(input, { freq: 'MONTHLY', bymonth: undefined, byhour: [8] });
  assert.equal(utc(source.after(input.dtstart.toInstant(), true)), '2027-01-09T08:23:28Z');
});
