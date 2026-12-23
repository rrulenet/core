import { positionRanks } from './positionRanks.ts';

const DAY = 86_400_000_000_000n;
const SECOND = 1_000_000_000n;
const DAY_MS = 86_400_000;
const GREGORIAN_DAYS = 146_097;
const GREGORIAN_SECONDS = GREGORIAN_DAYS * 86_400;

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

type Span = { start: number; end: number; total: number; positions?: number[] };
type DayRange = { from: number; to: number };
type WeeklyPositions = { values: number[]; slots: number };
export type DailyMonthFilter = { months?: number[]; monthDays?: number[]; weeklyPositions?: WeeklyPositions };

/** Filter a weekly, daily or subdaily grid without restarting its interval or weekday phase. */
export class DailyMonthIndex {
  private readonly spans: Span[] = [];
  private readonly ranges: DayRange[][] = [];
  private readonly period: number;
  private readonly originDay: number;
  private readonly dailySlots: number;
  private readonly weekSize: number;
  private readonly weekdayOffsets?: number[];
  private readonly selections?: Map<number, number[]>;
  private next = 0;
  private size = 0;

  // Match whole Gregorian cycles without expanding subdaily grids to
  // full days. The smallest possible grid period is one second.
  static cyclesPerRepeat(cycle: bigint): number {
    const seconds = Number(cycle / SECOND % BigInt(GREGORIAN_SECONDS));
    return GREGORIAN_SECONDS / gcd(seconds, GREGORIAN_SECONDS);
  }

  constructor(
    private readonly filter: DailyMonthFilter,
    private readonly origin: bigint,
    cycle: bigint,
    cycleSize: bigint,
    private readonly gridRank: (stamp: bigint) => bigint,
    private readonly gridStamp: (rank: bigint) => bigint,
    private readonly gridLimit: number,
  ) {
    this.period = Number(cycleSize) * DailyMonthIndex.cyclesPerRepeat(cycle);
    this.weekSize = filter.weeklyPositions ? Number(cycleSize) : 0;
    if (filter.weeklyPositions) {
      this.selections = new Map();
      if (filter.monthDays) {
        const { slots } = filter.weeklyPositions;
        const first = gridStamp(0n);
        this.weekdayOffsets = Array.from({ length: this.weekSize / slots }, (_, i) =>
          Number((gridStamp(BigInt(i * slots)) - first) / DAY));
      }
    }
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
    if (this.weekSize) {
      // Only the two edge weeks can be partial. Complete weeks share
      // one position list even for a grid with every second selected.
      if (start % this.weekSize) {
        const next = Math.min(end, start + this.weekSize - start % this.weekSize);
        this.appendWeeks(start, next, next - start);
        start = next;
      }
      const last = end - end % this.weekSize;
      if (start < last) this.appendWeeks(start, last, this.weekSize);
      if (start < end && last < end) this.appendWeeks(last, end, end - last);
      return;
    }
    this.size += end - start;
    this.spans.push({ start, end, total: this.size });
  }

  private appendWeeks(start: number, end: number, size: number): void {
    let positions = this.selections!.get(size);
    if (!positions) {
      positions = positionRanks(this.filter.weeklyPositions!.values, size);
      this.selections!.set(size, positions);
    }
    if (!positions.length) return;
    this.size += (end - start) / size * positions.length;
    this.spans.push({ start, end, total: this.size, positions });
  }

  // Month days can leave disjoint dates in the same week, even across a
  // year boundary. Rank them together, then map only the selected clock
  // slots back to the original grid. At most 127 nonempty masks occur.
  private appendFilteredWeek(date: Date, monthDays: number[], { values, slots }: WeeklyPositions): void {
    const { months } = this.filter;
    let month = date.getUTCMonth() + 1;
    let first = date.getUTCDate();
    const year = date.getUTCFullYear();
    let length = new Date(Date.UTC(year, month, 0)).getUTCDate();
    let mask = 0;
    for (const [i, offset] of this.weekdayOffsets!.entries()) {
      if (first + offset > length) {
        first -= length;
        length = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
        month = month % 12 + 1;
      }
      if (months && !months.includes(month)) continue;
      const day = first + offset;
      if (monthDays.includes(day) || monthDays.includes(day - length - 1)) mask |= 1 << i;
    }
    const start = this.next;
    this.next += this.weekSize;
    if (!mask) return;
    let positions = this.selections!.get(mask);
    if (!positions) {
      const days: number[] = [];
      for (let i = 0; i < this.weekdayOffsets!.length; i++) if (mask & (1 << i)) days.push(i);
      positions = positionRanks(values, days.length * slots)
        .map(rank => days[Math.floor(rank / slots)]! * slots + rank % slots);
      this.selections!.set(mask, positions);
    }
    if (!positions.length) return;
    this.size += positions.length;
    this.spans.push({ start, end: this.next, total: this.size, positions });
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
      if (this.weekdayOffsets) {
        this.appendFilteredWeek(date, monthDays!, this.filter.weeklyPositions!);
        continue;
      }
      const month = date.getUTCMonth() + 1;
      const keep = !months || months.includes(month);
      let nextMonth = keep ? month + 1 : months.find(m => m > month) ?? months[0]! + 12;
      // Adjacent selected months share a single weekly position set,
      // including December and January. At least one month is excluded.
      if (keep && this.weekSize && months) {
        while (nextMonth < month + 12 && months.includes((nextMonth - 1) % 12 + 1)) nextMonth++;
      }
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

  private find(key: 'end' | 'total', rank: number): number {
    let lo = 0, hi = this.spans.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.spans[mid]![key] <= rank) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  rank(stamp: bigint, limit = Infinity): number {
    const raw = Number(this.gridRank(stamp));
    this.extend(raw, limit);
    // Only the COUNT cap can stop extension short of both boundaries.
    if (this.next < raw && this.next < this.period) return limit;
    const cycles = Math.floor(raw / this.period);
    const within = raw % this.period;
    const index = this.find('end', within);
    const span = this.spans[index];
    if (span?.positions) {
      const offset = Math.max(0, within - span.start);
      const slot = offset % this.weekSize;
      let lo = 0, hi = span.positions.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (span.positions[mid]! < slot) lo = mid + 1;
        else hi = mid;
      }
      const prefix = (this.spans[index - 1]?.total ?? 0) + Math.floor(offset / this.weekSize) * span.positions.length + lo;
      return Math.min(cycles * this.size + prefix, limit);
    }
    const prefix = span ? span.total - (span.end - Math.max(span.start, within)) : this.size;
    return Math.min(cycles * this.size + prefix, limit);
  }

  stamp(rank: number): bigint {
    this.extend(this.period, rank + 1);
    // With a partial index the requested rank is already in the first cycle.
    const cycles = Math.floor(rank / this.size);
    const within = rank % this.size;
    const index = this.find('total', within);
    const span = this.spans[index]!;
    let raw = cycles * this.period;
    if (span.positions) {
      const offset = within - (this.spans[index - 1]?.total ?? 0);
      raw += span.start + Math.floor(offset / span.positions.length) * this.weekSize
        + span.positions[offset % span.positions.length]!;
    } else {
      raw += span.end - (span.total - within);
    }
    if (raw >= this.gridLimit) throw new RangeError('Calendar occurrence is outside the Temporal range');
    return this.gridStamp(BigInt(raw));
  }
}
