import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const instant = ns => Temporal.Instant.fromEpochNanoseconds(ns);

function weekly(start, options) {
  const dtstart = Temporal.ZonedDateTime.from(start);
  return { freq: 'WEEKLY', dtstart, tzid: dtstart.timeZoneId, interval: 1, wkst: 0, ...options };
}

for (const zone of ['UTC', 'America/Chicago']) {
  const at = day => Temporal.ZonedDateTime.from(day + 'T09:00:00.123456789[' + zone + ']');
  const spec = weekly(at('2025-01-01'), { bymonthday: [-1, 31, -1] });

  test(`open weekly month days seek past the 513-item preview in ${zone}`, () => {
    const source = new RuleSource(spec);
    const jan = at('2400-01-31'), feb = at('2400-02-29'), mar = at('2400-03-31');
    for (const cached of [false, true]) {
      if (cached) assert.equal(source.all().length, 513);
      assert.equal(source.after(jan.toInstant(), false, one()).toString(), feb.toString());
      assert.equal(stamp(source.before(mar.toInstant(), false, one())), stamp(feb));
      assert.equal(source.occursAt(feb.toInstant(), one()), true);
      assert.equal(source.occursAt(instant(stamp(feb) + 1n), one()), false);
      assert.deepEqual(stamps(source.between(jan.toInstant(), mar.toInstant(), false, one())), [stamp(feb)]);
      assert.throws(() => source.between(jan.toInstant(), mar.toInstant(), true, new CandidateBudget(2)), limitError);
      assert.equal(source.before(spec.dtstart.toInstant(), true, one()), null);
      const stream = new SetEngine({ kind: 'source', source }, 1).iterateWindow({ after: jan.toInstant(), inc: false });
      assert.equal(stamp(stream.next().value), stamp(feb));
      assert.throws(() => stream.next(), limitError);
    }
  });

  test(`weekly BYMONTHDAY respects inclusive UNTIL to the nanosecond in ${zone}`, () => {
    const jan = at('2028-01-31'), feb = at('2028-02-29'), mar = at('2028-03-31');
    for (const delta of [-1n, 0n, 1n]) {
      const until = instant(stamp(feb) + delta).toZonedDateTimeISO('UTC');
      const source = new RuleSource({ ...spec, until });
      const last = delta < 0n ? jan : feb;
      assert.equal(stamp(source.before(mar.toInstant(), false, one())), stamp(last));
      assert.equal(stamp(source.after(jan.toInstant(), false, one())), delta < 0n ? null : stamp(feb));
      assert.equal(source.after(last.toInstant(), false, one()), null);
      assert.equal(source.occursAt(feb.toInstant(), one()), delta >= 0n);
      assert.deepEqual(stamps(source.iterateWindow({ after: jan.toInstant(), inc: true })),
        delta < 0n ? stamps([jan]) : stamps([jan, feb]));
      assert.equal(stamp(source.all().at(-1)), stamp(last));
      assert.equal(stamp(source.before(last.toInstant(), true, one())), stamp(last));
    }
    const empty = new RuleSource({ ...spec, until: spec.dtstart.subtract({ nanoseconds: 1 }) });
    assert.equal(empty.after(spec.dtstart.toInstant(), true, one()), null);
    assert.equal(empty.before(mar.toInstant(), false, one()), null);
  });

  test(`sparse weekly filters rebase in either direction across non-leap centuries in ${zone}`, () => {
    const source = new RuleSource({ ...spec, bymonth: [2], bymonthday: [29] });
    for (const [year, previous, next] of [[2500, 2496, 2504], [2100, 2096, 2104], [2400, 2400, 2404]]) {
      const point = at(year + '-03-01').toInstant();
      const last = at(previous + '-02-29');
      assert.equal(stamp(source.after(point, true, one())), stamp(at(next + '-02-29')));
      assert.equal(stamp(source.before(point, true, one())), stamp(last));
      assert.equal(stamp(source.before(last.toInstant(), true, one())), stamp(last));
    }
  });

  test(`weekly month days preserve WKST, INTERVAL and disjoint positions in ${zone}`, () => {
    // The active week starts Wednesday Dec 30. Its eligible dates are
    // Dec 30, Jan 1 and Jan 4, with two clock times per day.
    const options = weekly('2026-12-30T11:00[' + zone + ']', {
      wkst: 2, interval: 3, bymonth: [12, 1], bymonthday: [-2, 1, 4, 6, 7],
      byweekday: [0, 2, 4].map(weekday => ({ weekday })), byhour: [8, 17], bysetpos: [1, 3, -1],
    });
    const first = Temporal.ZonedDateTime.from('2027-01-01T08:00[' + zone + ']');
    const second = Temporal.ZonedDateTime.from('2027-01-04T17:00[' + zone + ']');
    for (const until of [undefined, second]) {
      const source = new RuleSource({ ...options, until });
      assert.equal(stamp(source.after(options.dtstart.toInstant(), true, one())), stamp(first));
      assert.equal(stamp(source.before(second.toInstant(), false, one())), stamp(first));
      assert.deepEqual(stamps(source.between(options.dtstart.toInstant(), at('2027-02-01').toInstant(),
        true, new CandidateBudget(2))), stamps([first, second]));
      assert.equal(source.occursAt(first.add({ days: 5 }).toInstant(), one()), false);
    }
  });
}

test('weekly month days merge the spring gap at UNTIL and select only the first autumn passage', () => {
  const until = Temporal.ZonedDateTime.from('2026-03-08T03:30[America/Chicago]');
  const start = until.subtract({ minutes: 30 });
  const source = new RuleSource(weekly('2025-01-01T09:00[America/Chicago]', {
    bymonth: [3], bymonthday: [8], byhour: [2, 3], byminute: [0, 30], until,
  }));
  assert.deepEqual(stamps(source.between(start.toInstant(), until.toInstant(), true, new CandidateBudget(2))),
    stamps([start, until]));
  assert.equal(stamp(source.before(until.toInstant(), false, one())), stamp(start));
  assert.equal(source.after(until.toInstant(), false, one()), null);
  const late = Temporal.ZonedDateTime.from('2026-10-25T02:15+01:00[Europe/Paris]');
  const overlap = new RuleSource(weekly(late.subtract({ months: 2 }), { bymonthday: [-7], byhour: [2, 3] }));
  assert.equal(overlap.occursAt(late.toInstant(), one()), false);
  assert.equal(stamp(overlap.before(late.toInstant(), true, one())), stamp(late.subtract({ hours: 1 })));
  assert.equal(stamp(overlap.after(late.toInstant(), true, one())), stamp(late.add({ hours: 1 })));
});

test('a skipped date can move outside BYMONTH or coincide with another selected month day', () => {
  const start = Temporal.ZonedDateTime.from('1994-12-01T09:00[Pacific/Kiritimati]');
  const moved = start.add({ months: 1 });
  for (const bymonth of [[12], [12, 1]]) {
    const source = new RuleSource(weekly(start, { bymonth, bymonthday: [1, -1] }));
    assert.equal(stamp(source.after(start.toInstant(), false, one())), stamp(moved));
    assert.deepEqual(stamps(source.between(start.toInstant(), moved.toInstant(), true, new CandidateBudget(2))),
      stamps([start, moved]));
    assert.equal(stamp(source.before(moved.toInstant(), false, one())), stamp(start));
  }
});

test('a repeating 400-year interval seeks directly on a dense weekly grid', () => {
  const range = n => Array.from({ length: n }, (_, i) => i);
  const spec = weekly('2000-01-03T00:00[UTC]', {
    interval: 20_871, bymonthday: [3, 5], byhour: range(24), byminute: range(60), bysecond: range(60),
  });
  const source = new RuleSource(spec);
  const point = spec.dtstart.add({ years: 800, days: 2 }).toInstant();
  const previous = point.subtract({ hours: 24, seconds: 1 });
  assert.equal(stamp(source.before(point, false, one())), stamp(previous));
  assert.equal(stamp(source.after(previous, false, one())), stamp(point));
});

test('unreachable weekly positions preserve open search errors and finite empty windows', () => {
  const spec = weekly('2025-01-01T09:00[UTC]', { bymonthday: [1, 15], bysetpos: [2] });
  assert.throws(() => new RuleSource(spec).after(spec.dtstart.toInstant(), true), limitError);
  const finite = new RuleSource({ ...spec, until: spec.dtstart.add({ months: 1 }) });
  assert.equal(finite.after(spec.dtstart.toInstant(), true, one()), null);
});

test('weekly month day searches preserve Temporal range checks at both ends', () => {
  const max = 8_640_000_000_000_000_000_000n;
  const spec = weekly('2025-01-01T09:00[America/Chicago]', { bymonthday: [-1] });
  const early = new RuleSource({ ...spec, until: instant(-max).toZonedDateTimeISO('UTC') });
  assert.throws(() => early.after(spec.dtstart.toInstant(), true), RangeError);
  assert.throws(() => new RuleSource(spec).after(instant(max), false), RangeError);
});
