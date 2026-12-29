import test from 'node:test';
import assert from 'node:assert/strict';
import { RuleSource } from '../dist/engine.mjs';
import { buildRuleSpec, normalizeOptions, parseRuleString } from '../dist/rule.mjs';

const utc = value => value?.toInstant().toString();
const instant = text => Temporal.Instant.from(text);
const start = '20250101T091523Z';
const end = '20251231T235959Z';

function source(rule) {
  const options = parseRuleString(`DTSTART:${start}\nRRULE:${rule}`);
  return new RuleSource(buildRuleSpec(normalizeOptions(options)));
}

// Walk ISO dates independently of recurrence expansion and calendar arithmetic.
function* calendarDays(calendar) {
  for (let d = Temporal.PlainDate.from('2025-01-01'); d.year === 2025; d = d.add({ days: 1 })) {
    yield [d.withCalendar(calendar), d.toString() + 'T09:15:23Z'];
  }
}

function scan(calendar, accepts) {
  return [...calendarDays(calendar)].filter(([date]) => accepts(date)).map(([, value]) => value);
}

function checkQueries(rule, expected) {
  const lower = instant('2025-01-01T00:00Z');
  const upper = instant('2025-12-31T23:59:59Z');
  assert.deepEqual(rule.between(lower, upper, true).map(utc), expected);
  assert.deepEqual([...rule.iterateWindow({ after: lower, before: upper, inc: true })].map(utc), expected);
  assert.equal(utc(rule.after(lower, true)), expected[0]);
  assert.equal(utc(rule.before(upper, true)), expected.at(-1));
  for (const date of expected) assert.ok(rule.occursAt(instant(date)));
}

for (const calendar of ['hebrew', 'chinese', 'indian']) {
  const scale = calendar.toUpperCase();
  for (const freq of ['MONTHLY', 'YEARLY']) {
    test(`${scale} ${freq} intersects month days and weekdays with inherited and explicit clocks`, () => {
      const expected = scan(calendar, d => d.dayOfWeek === 2 && d.day <= 3 && (freq === 'MONTHLY' || d.monthCode === 'M01'));
      for (const clock of ['', ';BYHOUR=9']) {
        const rule = source(`FREQ=${freq};RSCALE=${scale};BYMONTHDAY=1,2,3;BYDAY=TU` +
          (freq === 'YEARLY' ? ';BYMONTH=1' : '') + clock + ';UNTIL=' + end);
        checkQueries(rule, expected);
        assert.deepEqual(rule.all().map(utc), expected);
        assert.deepEqual([...rule.iterate()].map(utc), expected);
        assert.ok(rule.all().every(date => date.calendarId === calendar));
        assert.equal(rule.occursAt(instant('2025-09-24T09:15:23Z')), false);
      }
    });
  }

  test(`${scale} YEARLY expands signed month days in every calendar month including leap months`, () => {
    const expected = scan(calendar, d => (d.day === 1 || d.day === d.daysInMonth) && d.dayOfWeek <= 5);
    const text = `FREQ=YEARLY;RSCALE=${scale};BYMONTHDAY=1,-1;BYDAY=MO,TU,WE,TH,FR`;
    for (const clock of ['', ';BYMINUTE=15']) {
      const rule = source(text + clock + ';COUNT=' + expected.length);
      checkQueries(rule, expected);
      assert.deepEqual(rule.all().map(utc), expected);
      assert.equal(rule.after(instant(expected.at(-1)), false), null);
      assert.equal(utc(rule.before(instant(expected.at(-1)), false)), expected.at(-2));
    }
  });

  test(`${scale} MONTHLY ranks matching dates before COUNT and window clipping`, () => {
    const dates = new Map();
    for (const [day, value] of calendarDays(calendar)) {
      if (day.day <= 10 && day.dayOfWeek <= 5) dates.set(day.year + '-' + day.monthCode, value);
    }
    const expected = [...dates.values()].slice(0, 6);
    const text = `FREQ=MONTHLY;RSCALE=${scale};BYMONTHDAY=1,2,3,4,5,6,7,8,9,10;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1`;
    const rule = source(text + ';COUNT=6');
    assert.deepEqual(rule.all().map(utc), expected);
    const open = source(text);
    assert.deepEqual(open.between(instant(expected[0]), instant(expected[5]), false).map(utc), expected.slice(1, 5));
    assert.equal(utc(open.after(instant(expected[2]), false)), expected[3]);
    assert.equal(utc(open.before(instant(expected[3]), false)), expected[2]);
  });

  test(`${scale} YEARLY intersects ordinal weekdays and month days before applying BYSETPOS`, () => {
    const expected = scan(calendar, d => d.monthCode === 'M01' && d.day <= 7 && d.dayOfWeek === 2);
    assert.equal(expected.length, 1);
    const rule = source(`FREQ=YEARLY;RSCALE=${scale};BYMONTH=1;BYMONTHDAY=1,2,3,4,5,6,7,8;BYDAY=1TU;BYSETPOS=-1;UNTIL=${end}`);
    checkQueries(rule, expected);
    assert.deepEqual(rule.all().map(utc), expected);
  });

  test(`${scale} YEARLY restricts the first week to days in the first month`, () => {
    // With Monday as WKST, the first Thursday always belongs to week one.
    const expected = scan(calendar, d => d.dayOfYear <= 7 && d.dayOfWeek === 4);
    assert.equal(expected.length, 1);
    const text = `FREQ=YEARLY;RSCALE=${scale};BYWEEKNO=1;WKST=MO;BYMONTH=1;BYMONTHDAY=1,2,3,4,5,6,7;BYDAY=TH`;
    for (const clock of ['', ';BYSECOND=23']) {
      assert.deepEqual(source(text + clock + ';UNTIL=' + end).all().map(utc), expected);
    }
  });

  test(`${scale} YEARLY intersects negative year days with calendar months and weekdays`, () => {
    const expected = scan(calendar, d => d.monthCode === 'M12' && d.dayOfYear > d.daysInYear - 3 && d.dayOfWeek <= 5);
    const rule = source(`FREQ=YEARLY;RSCALE=${scale};BYMONTH=12;BYYEARDAY=-1,-2,-3;BYDAY=MO,TU,WE,TH,FR;UNTIL=${end}`);
    assert.deepEqual(rule.all().map(utc), expected);
  });
}

test('Hebrew SKIP applies weekday filtering to the adjusted day before ranking', () => {
  const expected = scan('hebrew', d => d.day === d.daysInMonth && d.dayOfWeek <= 5);
  assert.ok(expected.length > 1);
  const text = 'FREQ=MONTHLY;RSCALE=HEBREW;SKIP=BACKWARD;BYMONTHDAY=31,-1;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1';
  const rule = source(text + ';COUNT=' + expected.length);
  checkQueries(rule, expected);
  assert.deepEqual(rule.all().map(utc), expected);
});

test('Hebrew weekday intersections preserve local time across offset changes', () => {
  const text = 'DTSTART;TZID=Europe/Paris:20250101T091523\nRRULE:FREQ=MONTHLY;RSCALE=HEBREW;BYMONTHDAY=1,2,3;BYDAY=TU;COUNT=5';
  const expected = [
    '2025-04-01T07:15:23Z', '2025-04-29T07:15:23Z', '2025-08-26T07:15:23Z',
    '2025-09-23T07:15:23Z', '2025-12-23T08:15:23Z',
  ];
  for (const clock of ['', ';BYHOUR=9']) {
    const rule = new RuleSource(buildRuleSpec(normalizeOptions(parseRuleString(text + clock))));
    checkQueries(rule, expected);
    assert.deepEqual(rule.all().map(utc), expected);
  }
});
