import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { RuleSource } from '../dist/engine.mjs';
import { rrulestr } from './support/compat.js';

const dates = rule => rule.all().map(date => date.toISOString().slice(0, 10));
const rule = (start, fields) => rrulestr(`DTSTART:${start}T090000Z\nRRULE:${fields}`);

test('YEARLY selects numbered weeks by calendar year before applying positions and interval', () => {
  for (const [start, fields, expected] of [
    ['20270101', 'BYWEEKNO=53', ['2027-01-01']],
    ['20270101', 'BYWEEKNO=-1;BYDAY=SA', ['2027-01-02', '2028-01-01']],
    ['20270101', 'WKST=SU;BYWEEKNO=52;BYDAY=SA', ['2027-01-02']],
    ['20240102', 'BYWEEKNO=1;BYDAY=TU;INTERVAL=2', ['2024-01-02', '2024-12-31', '2028-01-04']],
    ['20240102', 'BYWEEKNO=1;BYDAY=TU;BYSETPOS=-1', ['2024-12-31', '2025-12-30']],
    ['20270101', 'BYWEEKNO=-1,53;BYDAY=FR,SA;BYSETPOS=2', ['2027-01-02']],
    ['20260101', 'BYWEEKNO=-1;BYYEARDAY=1;INTERVAL=2', ['2028-01-01', '2034-01-01']],
    ['20250101', 'BYWEEKNO=-53;BYMONTHDAY=31;BYMONTH=12', ['2025-12-31']],
  ]) {
    for (const prefix of ['', 'RSCALE=GREGORIAN;']) {
      const fieldsWithCount = `${prefix}FREQ=YEARLY;${fields};COUNT=${expected.length}`;
      assert.deepEqual(dates(rule(start, fieldsWithCount)), expected, fieldsWithCount);
    }
  }
});

test('YEARLY seeks in local calendar years and detects unreachable week positions', () => {
  const tzid = 'Pacific/Auckland';
  const dtstart = Temporal.ZonedDateTime.from('2010-01-01T09:00:00.123456789[Pacific/Auckland]');
  const source = new RuleSource({ freq: 'YEARLY', dtstart, tzid, interval: 1, wkst: 0, byweekno: [53] });
  const point = dtstart.with({ year: 2027 }).toInstant();
  assert.equal(source.after(point, true).epochNanoseconds, point.epochNanoseconds);
  assert.equal(source.before(point, true).epochNanoseconds, point.epochNanoseconds);
  assert.equal(source.occursAt(point), true);
  assert.equal(source.between(point, point, true).length, 1);
  assert.deepEqual(dates(rule('20260101', 'FREQ=YEARLY;INTERVAL=400;BYWEEKNO=1;BYDAY=MO;COUNT=1')), []);
});

test('Gregorian SKIP adjusts every explicit month day before weekday filtering and positional selection', () => {
  const expand = fields => dates(rule('20260101', 'RSCALE=GREGORIAN;FREQ=' + fields));
  assert.deepEqual(expand('MONTHLY;BYMONTHDAY=31;SKIP=BACKWARD;COUNT=4'),
    ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
  assert.deepEqual(expand('YEARLY;BYMONTH=4;BYMONTHDAY=31,15;SKIP=BACKWARD;COUNT=2'), ['2026-04-15', '2026-04-30']);
  assert.deepEqual(expand('YEARLY;BYMONTH=4;BYMONTHDAY=15,31;BYDAY=TH;SKIP=BACKWARD;COUNT=2'), ['2026-04-30', '2027-04-15']);
  assert.deepEqual(expand('YEARLY;BYMONTH=2,4;BYMONTHDAY=30,31,-1;SKIP=FORWARD;BYSETPOS=3;COUNT=2'),
    ['2026-04-30', '2027-04-30']);
  assert.deepEqual(expand('YEARLY;BYMONTHDAY=31;BYDAY=9SA;SKIP=BACKWARD;COUNT=1'), ['2026-02-28']);
  for (const freq of ['MONTHLY', 'YEARLY']) {
    const fields = freq + ';BYMONTH=4;BYMONTHDAY=-31;';
    assert.deepEqual(expand(fields + 'SKIP=BACKWARD;UNTIL=20260331T090000Z'), ['2026-03-31']);
    assert.deepEqual(expand(fields + 'SKIP=FORWARD;UNTIL=20260401T090000Z'), ['2026-04-01']);
    assert.deepEqual(expand(fields + 'SKIP=OMIT;UNTIL=20260401T090000Z'), []);
  }
});

test('SKIP merges overlapping monthly slots in time order before COUNT, in both query directions', () => {
  for (const [skip, days, month, shared] of [
    ['BACKWARD', [-31, -1], 1, '2026-01-31'],
    ['FORWARD', [1, 31], 2, '2026-03-01'],
  ]) {
    const dtstart = Temporal.ZonedDateTime.from(`2026-0${month}-01T09:00[UTC]`);
    const options = { freq: 'MONTHLY', interval: 1, wkst: 0, tzid: 'UTC', dtstart, rscale: 'GREGORIAN',
      skip, bymonthday: days, byhour: [9, 15], bysetpos: [1, -1] };
    const first = Temporal.Instant.from(shared + 'T09:00Z');
    const last = first.add({ hours: 6 });
    const stamps = values => Array.from(values, date => date.epochNanoseconds);
    const expected = stamps([dtstart, first, last]);
    const counted = new RuleSource({ ...options, count: 3 });
    assert.deepEqual(stamps(counted.iterate()), expected);
    assert.deepEqual(stamps(counted.all()), expected);
    const open = new RuleSource(options);
    assert.deepEqual(stamps(open.between(first, last, true)), expected.slice(1));
    assert.equal(open.after(dtstart.toInstant(), false).epochNanoseconds, first.epochNanoseconds);
    assert.equal(open.before(last, false).epochNanoseconds, first.epochNanoseconds);
    assert.equal(open.before(last, true).epochNanoseconds, last.epochNanoseconds);
  }
});

test('monthly SKIP seeks the source month across interval gaps, independently of the DTSTART clock', () => {
  for (const [day, skip, expected] of [
    [-31, 'FORWARD', '2026-04-01'],
    [-31, 'BACKWARD', '2026-03-31'],
    [31, 'FORWARD', '2026-05-01'],
  ]) {
    const source = new RuleSource({ freq: 'MONTHLY', interval: 3, wkst: 0, tzid: 'UTC',
      dtstart: Temporal.ZonedDateTime.from('2026-01-01T09:00[UTC]'), rscale: 'GREGORIAN',
      skip, bymonth: [4], bymonthday: [day], byhour: [8] });
    const point = Temporal.Instant.from(expected + 'T08:00Z');
    assert.equal(source.before(point, true).epochNanoseconds, point.epochNanoseconds);
    assert.equal(source.after(point, true).epochNanoseconds, point.epochNanoseconds);
    assert.equal(source.between(point, point, true).length, 1);
    assert.deepEqual(source.between(point, point, false), []);
  }
});

test('Gregorian SKIP keeps the nominal clock and exact precision when moving onto a spring gap', () => {
  const tzid = 'Europe/London';
  const dtstart = Temporal.ZonedDateTime.from('2024-01-01T01:30:00.123456789[Europe/London]');
  const source = new RuleSource({ freq: 'MONTHLY', interval: 1, wkst: 0, tzid, dtstart,
    rscale: 'GREGORIAN', skip: 'BACKWARD', bymonth: [4], bymonthday: [-31] });
  const point = Temporal.Instant.from('2024-03-31T01:30:00.123456789Z');
  assert.equal(source.after(point, true).toString(), '2024-03-31T02:30:00.123456789+01:00[Europe/London]');
  assert.equal(source.before(point, true).epochNanoseconds, point.epochNanoseconds);
  assert.equal(source.occursAt(point), true);
  assert.equal(source.after(point, false).toString(), '2025-03-31T01:30:00.123456789+01:00[Europe/London]');
});
