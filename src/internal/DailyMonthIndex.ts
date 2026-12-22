const DAY = 86_400_000_000_000n;
const DAY_MS = 86_400_000;
const GREGORIAN_DAYS = 146_097;

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

type Span = { start: number; end: number; total: number };

/** Select whole months from a daily grid without restarting its interval or weekday phase. */
export class DailyMonthIndex {
  private readonly spans: Span[] = [];
  private readonly period: number;
  private readonly originDay: number;
  private next = 0;
  private size = 0;

  constructor(
    private readonly months: number[],
    private readonly origin: bigint,
    cycle: bigint,
    cycleSize: bigint,
    private readonly gridRank: (stamp: bigint) => bigint,
    private readonly gridStamp: (rank: bigint) => bigint,
    private readonly gridLimit: number,
  ) {
    // A whole number of grid cycles must also span whole Gregorian cycles.
    // Even a per-second grid needs at most 146097 * 86400 slots per period.
    const days = Number(cycle / DAY % BigInt(GREGORIAN_DAYS));
    this.period = Number(cycleSize) * (GREGORIAN_DAYS / gcd(days, GREGORIAN_DAYS));
    // The grid origin includes DTSTART's fractional second. Floor before 1970 too.
    this.originDay = Number(origin / DAY) - (origin % DAY < 0n ? 1 : 0);
  }

  get reachable(): boolean {
    this.extend(this.period, 1);
    return this.size > 0;
  }

  // Store one range of raw slot ranks per nonempty selected month. Jump over
  // excluded months and stop as soon as either requested boundary is known.
  private extend(raw: number, limit: number): void {
    while (this.next < raw && this.next < this.period && this.size < limit) {
      const start = this.next;
      const day = (this.gridStamp(BigInt(start)) - this.origin) / DAY;
      // Use a recent equivalent year for Date.UTC, even for BCE and years 0..99.
      const phase = (this.originDay + Number(day % BigInt(GREGORIAN_DAYS))) % GREGORIAN_DAYS + GREGORIAN_DAYS;
      const date = new Date(phase * DAY_MS);
      const month = date.getUTCMonth() + 1;
      const keep = this.months.includes(month);
      const nextMonth = keep ? month + 1 : this.months.find(m => m > month) ?? this.months[0]! + 12;
      const distance = Date.UTC(date.getUTCFullYear(), nextMonth - 1, 1) / DAY_MS - phase;
      const end = this.gridRank(this.origin + (day + BigInt(distance)) * DAY);
      this.next = Math.min(Number(end), this.period);
      if (keep) {
        this.size += this.next - start;
        this.spans.push({ start, end: this.next, total: this.size });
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
