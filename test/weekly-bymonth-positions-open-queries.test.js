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

function weekly(start, options) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'WEEKLY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, ...options };
}

for (const zone of ['UTC', 'America/Chicago']) {
  const at = day => Temporal.ZonedDateTime.from(day + 'T09:00:00.123456789[' + zone + ']');
  const spec = weekly(at('2023-12-01'), {
    bymonth: [1], byweekday: weekdays(4, 0, 2, 0), bysetpos: [-1, -1],
  });

  test(`open weekly positions filter the last week of January before ranking in ${zone}`, () => {
    const source = new RuleSource(spec);
    // January 31 is a Wednesday. The Friday of that week is excluded.
    const fri = at('2424-01-26'), wed = at('2424-01-31'), next = at('2425-01-03');
    const a = fri.toInstant(), b = wed.toInstant(), c = next.toInstant();
    for (const cached of [false, true]) {
      if (cached) assert.equal(source.all().length, 513);
      assert.equal(source.after(a, false, one()).toString(), wed.toString());
      assert.equal(stamp(source.after(b, false, one())), stamp(next));
      assert.equal(stamp(source.before(c, false, one())), stamp(wed));
      assert.equal(stamp(source.before(b, false, one())), stamp(fri));
      assert.equal(source.occursAt(b, one()), true);
      assert.equal(source.occursAt(at('2424-02-02').toInstant(), one()), false);
      assert.deepEqual(stamps(source.between(a, c, false, one())), [stamp(wed)]);
      assert.throws(() => source.between(a, c, true, new CandidateBudget(2)), limitError);
      const stream = new SetEngine({ kind: 'source', source }, 1).iterateWindow({ after: a, inc: false });
      assert.equal(stamp(stream.next().value), stamp(wed));
      assert.throws(() => stream.next(), limitError);
      assert.equal(source.before(spec.dtstart.toInstant(), true, one()), null);
    }
  });

  test(`UNTIL clips the selected weekly position without promoting an earlier day in ${zone}`, () => {
    const previous = at('2024-01-26'), wed = at('2024-01-31'), fri = at('2024-02-02');
    for (const delta of [-1n, 0n, 1n]) {
      const until = instant(stamp(fri) + delta).toZonedDateTimeISO('UTC');
      const source = new RuleSource({ ...spec, bymonth: [2, 1, 2], until });
      const last = delta < 0n ? previous : fri;
      assert.equal(source.occursAt(wed.toInstant(), one()), false);
      assert.equal(stamp(source.before(at('2050-01-01').toInstant(), false, one())), stamp(last));
      assert.equal(source.after(last.toInstant(), false, one()), null);
      assert.deepEqual(stamps(source.iterateWindow({ after: previous.toInstant(), inc: true })),
        delta < 0n ? stamps([previous]) : stamps([previous, fri]));
      assert.equal(stamp(source.all().at(-1)), stamp(last));
    }
    const january = new RuleSource({ ...spec, until: wed });
    assert.equal(stamp(january.after(previous.toInstant(), false, one())), stamp(wed));
  });

  test(`weekly positions share December and January and preserve WKST and INTERVAL in ${zone}`, () => {
    const options = weekly('2026-12-30T11:00[' + zone + ']', {
      wkst: 2, interval: 2, bymonth: [12, 1], byweekday: weekdays(0, 2, 4, 6),
      byhour: [17, 8, 8], bysetpos: [1, -2, 1],
    });
    // The first position is Dec 30 at 08:00, before DTSTART.
    const expected = ['2027-01-04', '2027-01-13', '2027-01-18', '2027-01-27', '2027-01-31']
      .map(day => Temporal.ZonedDateTime.from(day + 'T08:00[' + zone + ']'));
    for (const until of [undefined, expected.at(-1)]) {
      const source = new RuleSource({ ...options, until });
      assert.equal(stamp(source.after(options.dtstart.toInstant(), true, one())), stamp(expected[0]));
      assert.equal(stamp(source.before(expected[1].toInstant(), false, one())), stamp(expected[0]));
      assert.deepEqual(stamps(source.between(options.dtstart.toInstant(), at('2027-02-01').toInstant(),
        true, new CandidateBudget(expected.length))), stamps(expected));
    }
  });

  test(`weekly BYMONTH positions inherit the DTSTART weekday and merge overlapping ranks in ${zone}`, () => {
    const source = new RuleSource(weekly(at('2025-01-01'), {
      bymonth: [2], bysetpos: [1, -1, 2], byhour: [8, 17], until: at('2025-02-12'),
    }));
    const first = at('2025-02-05').with({ hour: 8 });
    const second = first.with({ hour: 17 });
    const third = first.add({ weeks: 1 });
    assert.equal(stamp(source.after(first.toInstant(), false, one())), stamp(second));
    assert.deepEqual(stamps(source.iterateWindow({ after: first.toInstant(), inc: true }, new CandidateBudget(3))),
      stamps([first, second, third]));
  });
}

test('weekly BYMONTH positions merge skipped times at UNTIL and select the earlier autumn passage', () => {
  const until = Temporal.ZonedDateTime.from('2026-03-08T03:30[America/Chicago]');
  const source = new RuleSource(weekly('2025-01-01T09:00[America/Chicago]', {
    bymonth: [3], byweekday: weekdays(0, 2, 6), byhour: [2, 3], byminute: [0, 30],
    bysetpos: [-4, -3, -2, -1], until,
  }));
  const first = until.subtract({ minutes: 30 });
  assert.deepEqual(stamps(source.between(first.toInstant(), until.toInstant(), true, new CandidateBudget(2))),
    stamps([first, until]));
  assert.equal(stamp(source.before(until.toInstant(), false, one())), stamp(first));
  assert.equal(source.after(until.toInstant(), false, one()), null);

  const late = Temporal.ZonedDateTime.from('2026-10-25T02:15+01:00[Europe/Paris]');
  const overlap = new RuleSource(weekly(late.subtract({ months: 2 }), {
    bymonth: [10], byweekday: weekdays(6), byhour: [2, 3], bysetpos: [1, -1],
  }));
  assert.equal(overlap.occursAt(late.toInstant(), one()), false);
  assert.equal(stamp(overlap.before(late.toInstant(), true, one())), stamp(late.subtract({ hours: 1 })));
  assert.equal(stamp(overlap.after(late.toInstant(), true, one())), stamp(late.add({ hours: 1 })));
});

test('a skipped December date can resolve in January and merge with a second position', () => {
  const start = Temporal.ZonedDateTime.from('1994-12-26T09:00[Pacific/Kiritimati]');
  const moved = Temporal.ZonedDateTime.from('1995-01-01T09:00[Pacific/Kiritimati]');
  for (const bymonth of [[12], [12, 1]]) {
    const source = new RuleSource(weekly(start, { bymonth, byweekday: weekdays(5, 6), bysetpos: [1, -1] }));
    assert.equal(stamp(source.after(start.toInstant(), true, one())), stamp(moved));
    assert.deepEqual(stamps(source.between(start.toInstant(), moved.toInstant(), true, one())), [stamp(moved)]);
  }
});

test('all twelve months preserve positions on a dense weekly grid', () => {
  const range = n => Array.from({ length: n }, (_, i) => i);
  const spec = weekly('2025-01-01T00:00[UTC]', {
    bymonth: range(12).map(i => i + 1), byweekday: weekdays(...range(7)), bysetpos: [1, 2, -2, -1],
    byhour: range(24), byminute: range(60), bysecond: range(60),
  });
  const point = spec.dtstart.add({ years: 400, days: 5 }).toInstant();
  const source = new RuleSource(spec);
  assert.equal(stamp(source.before(point, false, one())), stamp(point.subtract({ seconds: 1 })));
  assert.equal(stamp(source.after(point, false, one())), stamp(point.add({ seconds: 1 })));
});

test('unreachable weekly positions keep open search errors and finite empty windows', () => {
  const spec = weekly('2025-01-01T09:00[UTC]', { bymonth: [2], bysetpos: [2] });
  assert.throws(() => new RuleSource(spec).after(spec.dtstart.toInstant(), true), limitError);
  const finite = new RuleSource({ ...spec, until: spec.dtstart.add({ months: 3 }) });
  assert.equal(finite.after(spec.dtstart.toInstant(), true, one()), null);
});

test('weekly month positions retain range errors at the Temporal boundaries', () => {
  const max = 8_640_000_000_000_000_000_000n;
  const spec = weekly('2025-01-01T09:00[America/Chicago]', { bymonth: [1, 10], bysetpos: [-1] });
  assert.throws(() => new RuleSource(spec).after(instant(-max), true), RangeError);
  assert.throws(() => new RuleSource(spec).after(instant(max), false), RangeError);
});
