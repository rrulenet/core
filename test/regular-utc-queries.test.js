import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource, SetEngine } from '../dist/engine.mjs';

const seconds = { WEEKLY: 604800, DAILY: 86400, HOURLY: 3600, MINUTELY: 60, SECONDLY: 1 };
const start = Temporal.ZonedDateTime.from('1969-12-31T23:59:59.123456789[UTC]');
const one = () => new CandidateBudget(1);
const limitError = { code: 'RECURRENCE_SEARCH_LIMIT' };
const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const instant = ns => Temporal.Instant.fromEpochNanoseconds(ns);

for (const [freq, unit] of Object.entries(seconds)) {
  const spec = { freq, interval: 3, wkst: 6, dtstart: start, tzid: 'UTC' };
  const at = i => start.add({ seconds: i * spec.interval * unit });

  test(`open UTC ${freq} seeks past the cached preview with one candidate per result`, () => {
    const source = new RuleSource(spec);
    const bound = at(1200).toInstant();
    const next = at(1201);
    const end = at(1202);
    for (const cached of [false, true]) {
      if (cached) {
        const preview = source.all(new CandidateBudget(513));
        assert.equal(preview.length, 513);
        assert.equal(stamp(preview.at(-1)), stamp(at(512)));
        assert.throws(() => source.all(new CandidateBudget(512)), limitError);
      }
      assert.equal(source.after(bound, false, one()).toString(), next.toString());
      assert.equal(stamp(source.before(bound, false, one())), stamp(at(1199)));
      assert.equal(stamp(source.before(bound, true, one())), stamp(bound));
      assert.equal(stamp(source.after(bound.subtract({ nanoseconds: 1 }), false, one())), stamp(bound));
      assert(source.occursAt(bound, one()));
      assert(!source.occursAt(bound.add({ nanoseconds: 1 }), one()));
      assert.deepEqual(stamps(source.between(bound, end.toInstant(), false, one())), [stamp(next)]);
      assert.throws(() => source.between(bound, end.toInstant(), true, new CandidateBudget(2)), limitError);
      assert.deepEqual(stamps(source.iterateWindow({ after: bound, before: end.toInstant(), inc: false }, one())), [stamp(next)]);
      const stream = new SetEngine({ kind: 'source', source }, 1).iterateWindow({ after: bound, inc: false });
      assert.equal(stamp(stream.next().value), stamp(next));
      assert.throws(() => stream.next(), limitError);
    }
    const iter = source.iterate(new CandidateBudget(514));
    for (let i = 0; i < 514; i++) assert.equal(stamp(iter.next().value), stamp(at(i)));
    assert.throws(() => iter.next(), limitError);
  });

  test(`UTC ${freq} clips inclusive UNTIL to the original grid at nanosecond precision`, () => {
    const dates = Array.from({ length: 6 }, (_, i) => at(i));
    const last = at(4).toInstant();
    for (const ns of [stamp(start) - 1n, stamp(start), stamp(last) - 1n, stamp(last), stamp(last) + 1n]) {
      // UNTIL is an instant even when presented in another zone.
      const source = new RuleSource({ ...spec, until: instant(ns).toZonedDateTimeISO('Asia/Kathmandu') });
      const expected = stamps(dates).filter(t => t <= ns);
      for (const bound of [stamp(start) - 1n, stamp(start), stamp(at(1)), ns - 1n, ns, ns + 1n, stamp(at(8))]) {
        const point = instant(bound);
        assert.equal(source.occursAt(point, one()), expected.includes(bound));
        for (const inc of [false, true]) {
          const selected = expected.filter(t => inc ? t >= bound : t > bound);
          assert.equal(stamp(source.after(point, inc, one())), selected[0] ?? null);
          assert.equal(stamp(source.before(point, inc, one())), expected.findLast(t => inc ? t <= bound : t < bound) ?? null);
          assert.deepEqual(stamps(source.iterateWindow({ after: point, inc })), selected);
          assert.deepEqual(stamps(source.between(point, last, inc)),
            selected.filter(t => inc ? t <= stamp(last) : t < stamp(last)));
        }
      }
      assert.deepEqual(stamps(source.iterate()), expected);
      assert.deepEqual(stamps(source.all(new CandidateBudget(Math.max(1, expected.length)))), expected);
      assert.equal(stamp(source.before(at(10).toInstant(), false, one())), expected.at(-1) ?? null);
      assert.equal(source.after(instant(ns), false, one()), null);
    }
  });
}

test('a disjoint UTC exclusion leaves the shared candidate budget for the included occurrence', () => {
  for (const until of [undefined, start.add({ days: 10 })]) {
    const daily = dtstart => ({ kind: 'source', source: new RuleSource({
      freq: 'DAILY', interval: 1, wkst: 0, dtstart, tzid: 'UTC', until,
    }) });
    const set = new SetEngine({ kind: 'difference', include: daily(start), exclude: daily(start.add({ hours: 1 })) }, 1);
    assert.equal(stamp(set.after(start.toInstant(), true)), stamp(start));
  }
});

test('a short query can seek even when the complete open preview would overflow', () => {
  const dtstart = Temporal.ZonedDateTime.from('+275760-01-01T00:00[UTC]');
  const source = new RuleSource({ freq: 'DAILY', interval: 1, wkst: 0, dtstart, tzid: 'UTC' });
  assert.throws(() => source.all(), RangeError);
  assert.equal(stamp(source.after(dtstart.toInstant(), false, one())), stamp(dtstart.add({ days: 1 })));
});

test('open and UNTIL queries retain the calendar cursor range checks', () => {
  const max = instant(8_640_000_000_000_000_000_000n);
  for (const [freq, unit] of Object.entries(seconds)) {
    const spec = { freq, interval: 1, wkst: 0, dtstart: start, tzid: 'UTC' };
    const open = new RuleSource(spec);
    assert.throws(() => open.after(max, true), RangeError);
    assert.throws(() => open.before(max, true), RangeError);
    const dtstart = max.subtract({ seconds: unit }).toZonedDateTimeISO('UTC');
    for (const until of [undefined, max.toZonedDateTimeISO('UTC')]) {
      const late = new RuleSource({ ...spec, dtstart, until });
      assert.throws(() => late.all(), RangeError);
    }
  }
});

test('UTC elapsed queries keep calendar filters, named zones and nonuniform months separate', () => {
  const dtstart = Temporal.ZonedDateTime.from('2025-01-31T09:00[UTC]');
  const spec = { freq: 'DAILY', interval: 1, wkst: 0, dtstart, tzid: 'UTC' };
  const next = options => new RuleSource({ ...spec, ...options }).after(dtstart.toInstant(), false).toInstant().toString();
  assert.equal(next({ byweekday: [{ weekday: 0 }] }), '2025-02-03T09:00:00Z');
  assert.equal(next({ freq: 'HOURLY', byminute: [15] }), '2025-01-31T09:15:00Z');
  assert.equal(next({ freq: 'MONTHLY' }), '2025-03-31T09:00:00Z');
  const local = Temporal.ZonedDateTime.from('2025-03-08T09:00[America/Chicago]');
  const source = new RuleSource({ ...spec, dtstart: local, tzid: local.timeZoneId });
  assert.equal(source.after(local.toInstant(), false).toInstant().toString(), '2025-03-09T14:00:00Z');
});
