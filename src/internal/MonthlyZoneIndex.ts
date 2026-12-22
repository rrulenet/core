import { Temporal } from 'temporal-polyfill';
import type { RuleSpec } from './spec.ts';

const DAY = 86_400_000_000_000n;
const MAX = 8_640_000_000_000_000_000_000n;

type Gap = {
  transition: bigint;
  offset: bigint;
  width: bigint;
  start: number;
  split: number;
  end: number;
  first: number;
  removed: number;
  full: boolean;
};

// A single selected month day or weekday stays well separated across months.
// A fixed position in a repeating weekly pattern stays in the same seven-day
// band relative to the chosen end of the month. No offset change can merge it.
function separated(spec: RuleSpec, slots: number): boolean {
  const singlePosition = spec.bysetpos?.length === 1;
  if (singlePosition && spec.interval > 1) return true;
  const weekdays = spec.byweekday;
  if (spec.bymonthday?.length || !weekdays?.length) {
    return (spec.bymonthday?.length ?? 1) === 1 && (slots === 1 || singlePosition);
  }
  if (weekdays.every(d => d.weekday === weekdays[0]!.weekday)) return slots === 1 || singlePosition;
  return !!singlePosition && weekdays.every(d => !d.ordinal);
}

function lastIndex<T>(items: T[], include: (item: T) => boolean): number {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (include(items[mid]!)) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Convert between nominal calendar ranks and distinct instants in a named zone. */
export class MonthlyZoneIndex {
  private next: Temporal.ZonedDateTime | null = null;
  private checkedRanks = 0;
  private readonly changes: Gap[] = [];
  private cached?: { gap: Gap; stamps: bigint[] };

  constructor(
    private readonly spec: RuleSpec,
    slots: number,
    origin: bigint,
    private readonly rankAt: (stamp: bigint, limit?: number) => number,
    private readonly stampAt: (rank: number) => bigint,
  ) {
    if (!separated(spec, slots)) {
      // A skipped local date can move slots from the preceding month.
      const start = Temporal.Instant.fromEpochNanoseconds(origin - 3n * DAY);
      this.next = start.toZonedDateTimeISO(spec.tzid).getTimeZoneTransition('next');
    }
  }

  private resolve(rank: number): Temporal.ZonedDateTime {
    const wall = Temporal.Instant.fromEpochNanoseconds(this.stampAt(rank)).toZonedDateTimeISO('UTC');
    return wall.toPlainDateTime().toZonedDateTime(this.spec.tzid, { disambiguation: 'compatible' });
  }

  // Forward jumps map the skipped wall times and the following times onto
  // the same instant interval. Merge those two sorted runs before COUNT.
  // Keep the materialized instants of only the most recently accessed gap.
  private merge(gap: Gap): bigint[] {
    if (this.cached?.gap === gap) return this.cached.stamps;
    const stamps: bigint[] = [];
    let left = gap.start, right = gap.split;
    while (left < gap.split || right < gap.end) {
      const a = left < gap.split ? this.stampAt(left) - gap.offset : MAX + 1n;
      const b = right < gap.end ? this.stampAt(right) - gap.offset - gap.width : MAX + 1n;
      stamps.push(a < b ? a : b);
      if (a <= b) left++;
      if (b <= a) right++;
    }
    this.cached = { gap, stamps };
    return stamps;
  }

  private advance(bound: bigint, limit: number): void {
    if (limit <= this.checkedRanks) return;
    while (this.next && this.next.epochNanoseconds < bound) {
      const transition = this.next.epochNanoseconds;
      const offset = BigInt(this.next.subtract({ nanoseconds: 1 }).offsetNanoseconds);
      const width = BigInt(this.next.offsetNanoseconds) - offset;
      if (width > 0n) {
        const from = transition + offset;
        const start = this.rankAt(from);
        const removed = this.changes.at(-1)?.removed ?? 0;
        const first = start - removed;
        this.checkedRanks = first;
        if (first >= limit) return;
        const split = this.rankAt(from + width);
        const end = this.rankAt(from + 2n * width);
        if (start < split && split < end) {
          // A complete second grid after the jump already contains every
          // shifted slot. Drop the entire skipped half without expanding it.
          const full = BigInt(end - split) * 1_000_000_000n === width;
          const gap = { transition, offset, width, start, split, end, first, removed, full };
          gap.removed += full ? split - start : end - start - this.merge(gap).length;
          this.changes.push(gap);
        }
      }
      this.next = this.next.getTimeZoneTransition('next');
    }
  }

  rank(stamp: bigint, limit: number): number {
    this.advance(stamp, limit);
    const gap = this.changes[lastIndex(this.changes, g => g.transition < stamp)];
    if (gap && stamp < gap.transition + gap.width) {
      if (gap.full) return this.rankAt(stamp + gap.offset + gap.width) - gap.removed;
      return gap.first + lastIndex(this.merge(gap), value => value < stamp) + 1;
    }

    // Every offset is strictly less than a day in magnitude. Outside a
    // merged interval the nominal slots below this instant form a prefix,
    // including during the second passage through an autumn overlap.
    const removed = gap?.removed ?? 0;
    // Stop the calendar index at COUNT plus any slots merged so far, even
    // for a lookup centuries beyond the end of a short irregular rule.
    const nominalLimit = limit + removed;
    let lo = this.rankAt(stamp - DAY, nominalLimit);
    if (lo >= nominalLimit) return limit;
    const upper = stamp > MAX - DAY ? MAX : stamp + DAY;
    let hi = this.rankAt(upper, nominalLimit);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.resolve(mid).epochNanoseconds < stamp) lo = mid + 1;
      else hi = mid;
    }
    return lo - removed;
  }

  at(rank: number): Temporal.ZonedDateTime {
    if (this.next && rank >= this.checkedRanks) this.advance(MAX, rank + 1);
    const gap = this.changes[lastIndex(this.changes, g => g.first <= rank)];
    const nominal = rank + (gap?.removed ?? 0);
    if (gap && !gap.full && nominal < gap.end) {
      return Temporal.Instant.fromEpochNanoseconds(this.merge(gap)[rank - gap.first]!).toZonedDateTimeISO(this.spec.tzid);
    }
    return this.resolve(nominal);
  }
}
