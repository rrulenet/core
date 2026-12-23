const DAY = 86_400_000_000_000n;
const SECOND = 1_000_000_000n;
const DAY_MS = 86_400_000;
const GREGORIAN_DAYS = 146_097;
const GREGORIAN_SECONDS = GREGORIAN_DAYS * 86_400;

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

type Span = { start: number; end: number; total: number };
type DayRange = { from: number; to: number };
export type DailyMonthFilter = { months?: number[]; monthDays?: number[] };

/** Filter a daily or subdaily grid without restarting its interval or weekday phase. */
export class DailyMonthIndex {
  private readonly spans: Span[] = [];
  private readonly ranges: DayRange[][] = [];
  private readonly period: number;
  private readonly originDay: number;
  private readonly dailySlots: number;
  private next = 0;
  private size = 0;

  constructor(
    private readonly filter: DailyMonthFilter,
    private readonly origin: bigint,
    cycle: bigint,
    cycleSize: bigint,
    private readonly gridRank: (stamp: bigint) => bigint,
    private readonly gridStamp: (rank: bigint) => bigint,
    private readonly gridLimit: number,
  ) {
    // Match whole Gregorian cycles without expanding subdaily grids to
    // full days. The smallest possible grid period is one second.
    const seconds = Number(cycle / SECOND % BigInt(GREGORIAN_SECONDS));
    this.period = Number(cycleSize) * (GREGORIAN_SECONDS / gcd(seconds, GREGORIAN_SECONDS));
    // A subdaily cycle starting mid-day can spill into the following date.
    // In that case even a 24-hour cycle needs a rank lookup at midnight.
    this.dailySlots = cycle === DAY && gridStamp(cycleSize - 1n) < origin + DAY ? Number(cycleSize) : 0;
    // The grid origin includes DTSTART's fractional second. Floor before 1970 too.
    this.originDay = Number(origin / DAY) - (origin % DAY < 0n ? 1 : 0);
  }

  get reachable(): boolean {
    this.extend(this.period, 1);
    return this.size > 0;
  }

  // Whole Gregorian repeats reuse the same filtered grid. Stop as soon
  // as their combined prefix guarantees enough slots for COUNT.
  hasAtLeast(stamp: bigint, required: number): boolean {
    const raw = Number(this.gridRank(stamp));
    const cycles = Math.floor(raw / this.period);
    if (cycles) {
      this.extend(this.period, Math.ceil(required / cycles));
      if (cycles * this.size >= required) return true;
    }
    return this.rank(stamp, required) >= required;
  }

  // Resolve negative days separately for each possible month length. Adjacent
  // dates share a half-open range, and overlapping selectors count only once.
  private dayRanges(length: number, monthDays: number[]): DayRange[] {
    const cached = this.ranges[length];
    if (cached) return cached;
    const days = new Set(monthDays.map(d => d > 0 ? d - 1 : length + d));
    const ranges: DayRange[] = [];
    for (let day = 0; day < length; day++) {
      if (!days.has(day)) continue;
      const last = ranges.at(-1);
      if (last?.to === day) last.to++;
      else ranges.push({ from: day, to: day + 1 });
    }
    return this.ranges[length] = ranges;
  }

  private append(start: number, end: number): void {
    if (start >= end) return;
    this.size += end - start;
    this.spans.push({ start, end, total: this.size });
  }

  // Intersect a calendar boundary with the original INTERVAL and BYDAY grid.
  private boundary(day: bigint, distance: number): number {
    if (this.dailySlots) return (Number(day) + distance) * this.dailySlots;
    return Number(this.gridRank(this.origin + (day + BigInt(distance)) * DAY));
  }

  // Jump over excluded months and store only nonempty ranges of grid ranks.
  private extend(raw: number, limit: number): void {
    const { months, monthDays } = this.filter;
    while (this.next < raw && this.next < this.period && this.size < limit) {
      const start = this.next;
      const day = (this.gridStamp(BigInt(start)) - this.origin) / DAY;
      // Use a recent equivalent year for Date.UTC, even for BCE and years 0..99.
      const phase = (this.originDay + Number(day % BigInt(GREGORIAN_DAYS))) % GREGORIAN_DAYS + GREGORIAN_DAYS;
      const date = new Date(phase * DAY_MS);
      const month = date.getUTCMonth() + 1;
      const keep = !months || months.includes(month);
      const nextMonth = keep ? month + 1 : months.find(m => m > month) ?? months[0]! + 12;
      const distance = Date.UTC(date.getUTCFullYear(), nextMonth - 1, 1) / DAY_MS - phase;
      this.next = Math.min(this.boundary(day, distance), this.period);
      if (!keep) continue;
      if (!monthDays) {
        this.append(start, this.next);
        continue;
      }
      const offset = date.getUTCDate() - 1;
      const length = offset + distance;
      // The first reachable date can be mid-month. The last month may
      // also straddle the grid's repeat boundary, so clip both ends.
      for (const { from, to } of this.dayRanges(length, monthDays)) {
        if (to <= offset) continue;
        const first = from <= offset ? start : this.boundary(day, from - offset);
        if (first >= this.next) break;
        const end = to === length ? this.next : Math.min(this.boundary(day, to - offset), this.next);
        this.append(first, end);
      }
    }
  }

  private find(key: 'end' | 'total', rank: number): Span | undefined {
    let lo = 0, hi = this.spans.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.spans[mid]![key] <= rank) lo = mid + 1;
      else hi = mid;
    }
    return this.spans[lo];
  }

  rank(stamp: bigint, limit = Infinity): number {
    const raw = Number(this.gridRank(stamp));
    this.extend(raw, limit);
    // Only the COUNT cap can stop extension short of both boundaries.
    if (this.next < raw && this.next < this.period) return limit;
    const cycles = Math.floor(raw / this.period);
    const within = raw % this.period;
    const span = this.find('end', within);
    const prefix = span ? span.total - (span.end - Math.max(span.start, within)) : this.size;
    return Math.min(cycles * this.size + prefix, limit);
  }

  stamp(rank: number): bigint {
    this.extend(this.period, rank + 1);
    // With a partial index the requested rank is already in the first cycle.
    const cycles = Math.floor(rank / this.size);
    const within = rank % this.size;
    const span = this.find('total', within)!;
    const raw = cycles * this.period + span.end - (span.total - within);
    if (raw >= this.gridLimit) throw new RangeError('Calendar occurrence is outside the Temporal range');
    return this.gridStamp(BigInt(raw));
  }
}
