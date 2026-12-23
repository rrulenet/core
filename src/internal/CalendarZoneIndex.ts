import { Temporal } from 'temporal-polyfill';

const DAY = 86_400_000_000_000n;
const MAX = 8_640_000_000_000_000_000_000n;
// Cover a year of local queries plus lookahead across the next seasonal change.
const RECENT_PERIODS = 4;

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

type OffsetPeriod = {
  rankStart: bigint;
  start: bigint;
  end: bigint;
  offset: bigint;
  removed: number;
};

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
export class CalendarZoneIndex {
  private next: Temporal.ZonedDateTime | null = null;
  private readonly initialOffset: bigint = 0n;
  private readonly initialEnd: bigint = -MAX;
  private checkedRanks = 0;
  private readonly changes: Gap[] = [];
  private readonly periods: OffsetPeriod[] = [];
  private cached?: { gap: Gap; stamps: bigint[] };

  constructor(
    private readonly tzid: string,
    separated: boolean,
    origin: bigint,
    private readonly rankAt: (stamp: bigint, limit?: number) => number,
    private readonly stampAt: (rank: number) => bigint,
    private readonly cycle?: bigint,
  ) {
    if (!separated) {
      // A skipped local date can move slots from the preceding period.
      const start = Temporal.Instant.fromEpochNanoseconds(origin - 3n * DAY).toZonedDateTimeISO(tzid);
      this.initialOffset = BigInt(start.offsetNanoseconds);
      this.next = start.getTimeZoneTransition('next');
      // Every slot resolves after this probe. Until the first transition,
      // periodic ranks and instants differ only by a constant clock offset.
      if (cycle !== undefined) this.initialEnd = this.next?.epochNanoseconds ?? MAX;
    }
  }

  private resolve(rank: number): Temporal.ZonedDateTime {
    const stamp = this.stampAt(rank);
    const instant = stamp - this.initialOffset;
    if (instant < this.initialEnd) return Temporal.Instant.fromEpochNanoseconds(instant).toZonedDateTimeISO(this.tzid);
    for (let i = this.periods.length - 1; i >= 0; i--) {
      const { start, end, offset } = this.periods[i]!;
      const candidate = stamp - offset;
      if (candidate >= start && candidate < end) {
        return Temporal.Instant.fromEpochNanoseconds(candidate).toZonedDateTimeISO(this.tzid);
      }
    }
    const wall = Temporal.Instant.fromEpochNanoseconds(stamp).toZonedDateTimeISO('UTC');
    return wall.toPlainDateTime().toZonedDateTime(this.tzid, { disambiguation: 'compatible' });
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
      // We visit transitions in order, so the preceding offset is already known.
      const offset = this.periods.at(-1)?.offset ?? this.initialOffset;
      const nextOffset = BigInt(this.next.offsetNanoseconds);
      const width = nextOffset - offset;
      if (width > 0n) {
        const from = transition + offset;
        const removed = this.changes.at(-1)?.removed ?? 0;
        // A zone's first forward transition can be centuries away. Bound
        // calendar expansion, but check a batch of ranks so a stream does
        // not have to probe the same transition for every occurrence.
        const start = this.rankAt(from, limit + removed + 64);
        const first = start - removed;
        this.checkedRanks = first;
        if (first >= limit) return;
        const split = this.rankAt(from + width);
        const end = this.rankAt(from + 2n * width);
        if (start < split && split < end) {
          // A jump by whole grid cycles maps every skipped slot onto
          // another slot. A complete second grid also covers every shift.
          const full = (this.cycle !== undefined && width % this.cycle === 0n) ||
            BigInt(end - split) * 1_000_000_000n === width;
          const gap = { transition, offset, width, start, split, end, first, removed, full };
          gap.removed += full ? split - start : end - start - this.merge(gap).length;
          this.changes.push(gap);
        }
      }
      this.next = this.next.getTimeZoneTransition('next');
      // The second passage through an overlap adds no slots. We can
      // rank it immediately, but resolving a repeated wall time still
      // requires the earlier offset. Forward gaps use the merged runs.
      if (this.periods.length === RECENT_PERIODS) this.periods.shift();
      this.periods.push({
        rankStart: width < 0n ? transition : transition + width,
        start: transition + (width < 0n ? -width : width),
        end: this.next?.epochNanoseconds ?? MAX,
        offset: nextOffset,
        removed: this.changes.at(-1)?.removed ?? 0,
      });
    }
  }

  rank(stamp: bigint, limit: number): number {
    if (stamp < this.initialEnd) return Math.min(limit, this.rankAt(stamp + this.initialOffset, limit));
    this.advance(stamp, limit);
    for (let i = this.periods.length - 1; i >= 0; i--) {
      const { rankStart, start, end, offset, removed } = this.periods[i]!;
      if (stamp >= rankStart && stamp < end) {
        const wall = (stamp < start ? start : stamp) + offset;
        if (wall < -MAX || wall > MAX) break;
        return Math.min(limit, this.rankAt(wall, limit + removed) - removed);
      }
    }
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
    // The initial, uncapped DTSTART lookup usually clips nothing. Check
    // the first resolved instant before bisecting a dense local day.
    if (limit === Infinity && lo === 0 && hi > 1 && this.resolve(0).epochNanoseconds >= stamp) return 0;
    // On dense grids, project the instant onto the local clock first.
    // Check both neighbors because a gap or the later passage through
    // an overlap can put the true boundary on either side of that rank.
    if (hi - lo > 64 && stamp >= DAY - MAX && stamp <= MAX - DAY) {
      const local = Temporal.Instant.fromEpochNanoseconds(stamp).toZonedDateTimeISO(this.tzid);
      const guess = Math.min(hi, this.rankAt(stamp + BigInt(local.offsetNanoseconds), nominalLimit));
      if (guess > lo && this.resolve(guess - 1).epochNanoseconds >= stamp) hi = guess - 1;
      else if (guess < hi && this.resolve(guess).epochNanoseconds < stamp) lo = guess + 1;
      else return guess - removed;
    }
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
      return Temporal.Instant.fromEpochNanoseconds(this.merge(gap)[rank - gap.first]!).toZonedDateTimeISO(this.tzid);
    }
    return this.resolve(nominal);
  }
}
