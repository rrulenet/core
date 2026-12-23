import test from 'node:test';
import assert from 'node:assert/strict';
import { Temporal } from 'temporal-polyfill';
import { CandidateBudget, RuleSource } from '../dist/engine.mjs';

const stamp = date => date?.epochNanoseconds ?? null;
const stamps = dates => Array.from(dates, stamp);
const instant = ns => Temporal.Instant.fromEpochNanoseconds(ns);
const one = () => new CandidateBudget(1);
const tzid = 'America/Chicago';
const dtstart = Temporal.ZonedDateTime.from('2025-01-05T09:00:00.123456789[America/Chicago]');
const base = { freq: 'DAILY', dtstart, tzid, interval: 1, wkst: 0 };

for (const date of ['2026-03-08', '2026-11-01']) {
  test(`directional queries reuse the stable Chicago offset following ${date}`, t => {
    const day = Temporal.ZonedDateTime.from(date + 'T09:00:00.123456789[America/Chicago]');
    const early = day.subtract({ days: 1 }).toInstant();
    const first = day.add({ weeks: 1 });
    const last = day.add({ weeks: 2 });
    const queries = ['DAILY', 'WEEKLY'].map(freq => {
      const source = new RuleSource({ ...base, freq });
      source.after(early, false);
      source.after(day.toInstant(), true);
      return source;
    });

    // Count wall-clock resolutions instead of relying on a timing threshold.
    const resolve = t.mock.method(Temporal.PlainDateTime.prototype, 'toZonedDateTime');
    for (const source of queries) {
      for (const point of [last, first, last]) {
        const bound = point.toInstant();
        assert.equal(stamp(source.after(bound, true, one())), stamp(point));
        assert.equal(stamp(source.before(bound, true, one())), stamp(point));
        assert.deepEqual(stamps(source.between(bound, bound, true, one())), [stamp(point)]);
      }
    }
    assert.equal(resolve.mock.callCount(), 0);
  });
}

function checkBounds(source, sorted, ns) {
  const point = instant(ns);
  for (const inc of [false, true]) {
    const next = sorted.find(t => inc ? t >= ns : t > ns);
    const previous = sorted.findLast(t => inc ? t <= ns : t < ns);
    assert.equal(stamp(source.after(point, inc, one())), next ?? null);
    assert.equal(stamp(source.before(point, inc, one())), previous ?? null);
  }
  assert.equal(source.occursAt(point, one()), sorted.includes(ns));
}

for (const [zone, start] of [
  ['America/Chicago', '2026-03-06'],
  ['Europe/Paris', '2026-10-23'],
  ['Australia/Lord_Howe', '2026-04-03'],
  ['Australia/Lord_Howe', '2026-10-02'],
  ['Asia/Kathmandu', '1985-12-30'],
  ['Pacific/Apia', '2011-12-28'],
]) {
  test(`stable offset starts at the end of the clock change in ${zone} after ${start}`, () => {
    const local = Temporal.PlainDateTime.from(start + 'T00:00:00.000000001');
    const anchor = local.toZonedDateTime(zone);
    const change = anchor.getTimeZoneTransition('next');
    const width = BigInt(Math.abs(change.offsetNanoseconds - change.subtract({ nanoseconds: 1 }).offsetNanoseconds));
    // Resolve the nominal clock independently, including collisions across dates.
    const unique = new Set();
    for (let minutes = 0; minutes < 7 * 1440; minutes += 15) {
      unique.add(stamp(local.add({ minutes }).toZonedDateTime(zone)));
    }
    const sorted = [...unique].sort((a, b) => a < b ? -1 : 1);
    const source = new RuleSource({ ...base, tzid: zone, dtstart: anchor, freq: 'MINUTELY', interval: 15, count: sorted.length });
    const end = stamp(change) + width;
    for (const ns of [end, stamp(change), end + 1n, end - 1n, stamp(change) + 1n, stamp(change) - 1n, end + 2n]) {
      checkBounds(source, sorted, ns);
    }
    assert.deepEqual(stamps(source.all()), sorted);
  });
}

test('COUNT keeps cumulative duplicate removal across recent and older offset periods', () => {
  const start = Temporal.PlainDateTime.from('2020-01-05T01:00:00.123456789');
  const unique = new Set();
  for (let weeks = 0; weeks < 360; weeks++) {
    const sunday = start.add({ weeks });
    for (const minutes of [0, 30, 60, 90, 120, 150]) {
      unique.add(stamp(sunday.add({ minutes }).toZonedDateTime(tzid)));
    }
  }
  const sorted = [...unique].sort((a, b) => a < b ? -1 : 1);
  assert.equal(sorted.length, 360 * 6 - 7 * 2);
  const source = new RuleSource({ ...base, dtstart: start.toZonedDateTime(tzid), freq: 'WEEKLY',
    byweekday: [{ weekday: 6 }], byhour: [1, 2, 3], byminute: [0, 30], count: sorted.length });
  // Seek forward past several spring gaps, revisit older offsets, then stream
  // from the beginning with the same index and end exactly at COUNT.
  for (const index of [-1, -60, 10, 620, -350, -700, 1000, -2, 0, -1]) {
    const ns = sorted.at(index);
    for (const delta of [0n, 1n, -1n]) checkBounds(source, sorted, ns + delta);
  }
  assert.deepEqual(stamps(source.iterate(new CandidateBudget(sorted.length))), sorted);
});

test('dense SECONDLY ranks omit the second passage and resume at its exact end', () => {
  const start = Temporal.ZonedDateTime.from('2026-01-01T00:00[America/Chicago]');
  const source = new RuleSource({ ...base, dtstart: start, freq: 'SECONDLY', count: 32_000_000 });
  const overlap = Temporal.Instant.from('2026-11-01T07:00Z');
  const previous = overlap.subtract({ seconds: 1 });
  const resume = overlap.add({ hours: 1 });
  assert.equal(stamp(source.after(overlap, true, one())), stamp(resume));
  assert.equal(stamp(source.before(resume, false, one())), stamp(previous));
  assert.equal(stamp(source.after(resume, true, one())), stamp(resume));
  assert.equal(source.occursAt(overlap, one()), false);
  assert.deepEqual(stamps(source.between(previous, resume, true, new CandidateBudget(2))), stamps([previous, resume]));
});
