import { Temporal } from 'temporal-polyfill';
import { CalendarZoneIndex } from './CalendarZoneIndex.ts';
import { DailyMonthIndex, type DailyMonthFilter } from './DailyMonthIndex.ts';
import { CandidateBudget } from './SearchLimitError.ts';
import type { QueryWindow, RuleSpec, SourceQuery } from './spec.ts';

const SECOND = 1_000_000_000n;
const DAY = 86_400n * SECOND;
const MAX_INSTANT = 8_640_000_000_000_000_000_000n;

/** Rank weekly and daily COUNT rules over a repeating grid of nominal slots. */
export class PeriodicCountSource implements SourceQuery {
  static from(spec: RuleSpec): PeriodicCountSource | null {
    const { dtstart, interval, count } = spec;
    const zoned = spec.tzid !== 'UTC';
    if (spec.freq !== 'WEEKLY' && spec.freq !== 'DAILY') return null;
    let filter: DailyMonthFilter | undefined;
    if (spec.bymonth?.length || spec.bymonthday?.length) {
      if (spec.freq !== 'DAILY') return null;
      filter = {};
      if (spec.bymonth?.length) {
        if (!spec.bymonth.every((m): m is number =>
          typeof m === 'number' && Number.isInteger(m) && m >= 1 && m <= 12)) return null;
        filter.months = [...new Set(spec.bymonth)].sort((a, b) => a - b);
      }
      if (spec.bymonthday?.length) {
        if (spec.bymonthday.some(d => !Number.isInteger(d) || !d || Math.abs(d) > 31)) return null;
        filter.monthDays = [...new Set(spec.bymonthday)];
      }
    }
    // Keep the calendar engine's range checks for incomplete boundary periods.
    if ((zoned || filter) && (dtstart.year <= -271821 || dtstart.year >= 275760 || spec.skip || !count)) return null;
    if (!zoned && !filter && spec.bysetpos?.length) return null;
    if (dtstart.timeZoneId !== spec.tzid || dtstart.calendarId !== 'iso8601' ||
        !Number.isSafeInteger(interval) || interval < 1 || !Number.isSafeInteger(count) || count! < 0 ||
        spec.until || spec.rscale || spec.byeaster !== undefined ||
        spec.byyearday?.length || spec.byweekno?.length) return null;

    const [hours, minutes, seconds] = [spec.byhour ?? [dtstart.hour], spec.byminute ?? [dtstart.minute], spec.bysecond ?? [dtstart.second]]
      .map(values => [...new Set(values)].sort((a, b) => a - b)) as [number[], number[], number[]];
    if ([hours, minutes, seconds].some((values, index) => !values.length ||
      values.some(value => !Number.isInteger(value) || value < 0 || value >= (index === 0 ? 24 : 60)))) return null;

    const startWeekday = dtstart.dayOfWeek - 1;
    const weekdays = spec.byweekday?.map(({ weekday }) => weekday);
    if (weekdays?.some(day => !Number.isInteger(day) || day < 0 || day > 6)) return null;
    const start = dtstart.epochNanoseconds;
    // Anchor the repeat pattern on the local calendar, including when
    // DTSTART lies in the second passage through an overlap.
    const wall = zoned ? start + BigInt(dtstart.offsetNanoseconds) : start;
    const startOfDay = wall - BigInt(dtstart.hour * 3600 + dtstart.minute * 60 + dtstart.second) * SECOND;
    const step = BigInt(interval) * DAY;

    const weekly = spec.freq === 'WEEKLY';
    let origin = startOfDay;
    let cycle: bigint;
    let days: bigint[];
    let nominalEnd = MAX_INSTANT;
    if (weekly) {
      if (!Number.isInteger(spec.wkst) || spec.wkst < 0 || spec.wkst > 6) return null;
      const offset = BigInt((startWeekday - spec.wkst + 7) % 7) * DAY;
      origin -= offset;
      cycle = 7n * step;
      days = [...new Set(weekdays?.length ? weekdays : [startWeekday])]
        .map(day => (day - spec.wkst + 7) % 7).sort((a, b) => a - b).map(day => BigInt(day) * DAY);
      if (zoned) {
        // Expansion checks every selected weekday before applying COUNT.
        const lastWeekday = wall - offset + days.at(-1)!;
        nominalEnd = origin + ((MAX_INSTANT - lastWeekday) / cycle + 1n) * cycle;
      }
    } else {
      // An interval divisible by seven always reaches the same weekday.
      // Every other interval visits all seven weekdays before repeating.
      const length = !weekdays?.length || interval % 7 === 0 ? 1 : 7;
      cycle = step * BigInt(length);
      days = Array.from({ length }, (_, index) => index)
        .filter(index => !weekdays?.length || weekdays.includes((startWeekday + index * (interval % 7)) % 7))
        .map(index => BigInt(index) * step);
      if (!days.length) return null;
      if (zoned || filter) {
        // General expansion advances the cursor at DTSTART's clock before
        // yielding the final slot of a day. Keep that lookahead in range.
        const lastPeriod = (MAX_INSTANT - wall) / step;
        if (!lastPeriod) return null;
        nominalEnd = startOfDay + lastPeriod * step;
      }
    }

    // BYSETPOS ranks a complete frequency period before DTSTART clipping
    // and zone resolution. A daily repeat cycle can contain several periods.
    let positions: number[] | undefined;
    if (spec.bysetpos?.length) {
      if (spec.bysetpos.some(pos => !Number.isSafeInteger(pos) || !pos)) return null;
      const slots = hours.length * minutes.length * seconds.length;
      const size = weekly ? days.length * slots : slots;
      const selected = [...new Set(spec.bysetpos.map(pos => pos > 0 ? pos - 1 : size + pos))]
        .filter(rank => rank >= 0 && rank < size).sort((a, b) => a - b);
      if (!selected.length) return null;
      positions = weekly ? selected : days.flatMap((_, day) => selected.map(rank => day * slots + rank));
    }
    const calendar = zoned || filter ? { tzid: spec.tzid, nominalEnd, weekly, filter } : undefined;
    const source = new PeriodicCountSource(origin, cycle, days, hours, minutes, seconds, start, BigInt(count!), positions, calendar);
    return source.months && !source.months.reachable ? null : source;
  }

  private readonly zone?: CalendarZoneIndex;
  private readonly months?: DailyMonthIndex;
  private readonly slots: number;
  private readonly cycleSize: bigint;
  private readonly first: bigint;
  private readonly end: bigint;
  private stampCache?: readonly bigint[];

  private constructor(
    private readonly origin: bigint,
    private readonly cycle: bigint,
    private readonly days: bigint[],
    private readonly hours: number[],
    private readonly minutes: number[],
    private readonly seconds: number[],
    start: bigint,
    count: bigint,
    private readonly positions?: number[],
    calendar?: { tzid: string; nominalEnd: bigint; weekly: boolean; filter?: DailyMonthFilter },
  ) {
    this.slots = hours.length * minutes.length * seconds.length;
    // With one clock time the per-day offsets are already the entire
    // pattern. Fold that time into each offset once for repeated lookups.
    if (this.slots === 1) {
      const time = BigInt(hours[0]! * 3600 + minutes[0]! * 60 + seconds[0]!) * SECOND;
      this.days = days.map(day => day + time);
    }
    this.cycleSize = BigInt(positions?.length ?? days.length * this.slots);
    if (calendar) {
      // Even at one slot per second all ranks in Temporal's range are safe integers.
      let limit = Number(this.nominalRank(calendar.nominalEnd));
      if (!calendar.weekly && calendar.nominalEnd < MAX_INSTANT) {
        // Earlier slots on the last reachable day have a same-day successor.
        // If BYDAY excludes that day, all preceding days remain eligible.
        limit = Math.max(limit, Number(this.nominalRank(calendar.nominalEnd + DAY)) - 1);
      }
      if (calendar.filter) {
        this.months = new DailyMonthIndex(calendar.filter, origin, cycle, this.cycleSize,
          stamp => this.nominalRank(stamp), rank => this.stampAt(rank), limit);
      }
      if (calendar.tzid !== 'UTC') {
        // A single month-day selector with one clock slot cannot collide
        // across months, even when a time zone skips a whole date.
        const oncePerMonth = calendar.filter?.monthDays?.length === 1 && this.cycleSize === BigInt(days.length);
        this.zone = new CalendarZoneIndex(calendar.tzid, oncePerMonth || this.separated(), origin,
          (stamp, cap) => this.months ? this.months.rank(stamp, cap) : Number(this.nominalRank(stamp)),
          rank => {
            if (this.months) return this.months.stamp(rank);
            if (rank >= limit) throw new RangeError('Calendar occurrence is outside the Temporal range');
            return this.stampAt(BigInt(rank));
          });
      }
      this.first = BigInt((this.zone ?? this.months!).rank(start, Infinity));
      this.end = this.first + count;
      return;
    }
    this.first = this.nominalRank(start);
    const countEnd = this.first + count;
    const timeEnd = this.nominalRank(MAX_INSTANT + 1n);
    this.end = countEnd < timeEnd ? countEnd : timeEnd;
  }

  // Offsets are strictly less than a day in magnitude. Two slots at least
  // 48 hours apart cannot swap order or collide, even across a skipped day.
  private separated(): boolean {
    if (!this.positions && this.slots > 1) return false;
    const size = Number(this.cycleSize);
    let previous = this.offsetAt(size - 1) - this.cycle;
    for (let i = 0; i < size; i++) {
      const current = this.offsetAt(i);
      if (current - previous < 2n * DAY) return false;
      previous = current;
    }
    return true;
  }

  private offsetAt(rank: number): bigint {
    rank = this.positions?.[rank] ?? rank;
    if (this.slots === 1) return this.days[rank]!;
    const clock = rank % this.slots;
    const hour = this.hours[Math.floor(clock / (this.minutes.length * this.seconds.length))]!;
    const minute = this.minutes[Math.floor(clock / this.seconds.length) % this.minutes.length]!;
    const second = this.seconds[clock % this.seconds.length]!;
    return this.days[Math.floor(rank / this.slots)]! + BigInt(hour * 3600 + minute * 60 + second) * SECOND;
  }

  private firstIndex(stamp: bigint): bigint {
    const index = this.zone ?? this.months;
    return index ? BigInt(index.rank(stamp, Number(this.end))) : this.nominalRank(stamp);
  }

  private nominalRank(stamp: bigint): bigint {
    const delta = stamp - this.origin;
    if (delta <= 0n) return 0n;
    const cycle = delta / this.cycle;
    const remainder = delta % this.cycle;
    let lo = 0, hi = Number(this.cycleSize);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.offsetAt(mid) < remainder) lo = mid + 1;
      else hi = mid;
    }
    return cycle * this.cycleSize + BigInt(lo);
  }

  private stampAt(index: bigint): bigint {
    return this.origin + index / this.cycleSize * this.cycle + this.offsetAt(Number(index % this.cycleSize));
  }

  private at(index: bigint): Temporal.ZonedDateTime {
    if (this.zone) return this.zone.at(Number(index));
    const stamp = this.months ? this.months.stamp(Number(index)) : this.stampAt(index);
    return Temporal.Instant.fromEpochNanoseconds(stamp).toZonedDateTimeISO('UTC');
  }

  after(bound: Temporal.Instant, inc: boolean, budget?: CandidateBudget): Temporal.ZonedDateTime | null {
    let index = this.firstIndex(bound.epochNanoseconds + (inc ? 0n : 1n));
    if (index < this.first) index = this.first;
    if (index >= this.end) return null;
    budget?.spend();
    return this.at(index);
  }

  before(bound: Temporal.Instant, inc: boolean, budget?: CandidateBudget): Temporal.ZonedDateTime | null {
    let index = this.firstIndex(bound.epochNanoseconds + (inc ? 1n : 0n)) - 1n;
    if (index >= this.end) index = this.end - 1n;
    if (index < this.first) return null;
    budget?.spend();
    return this.at(index);
  }

  private range(first: bigint, end: bigint, budget: CandidateBudget): Temporal.ZonedDateTime[] {
    if (first < this.first) first = this.first;
    if (end > this.end) end = this.end;
    if (first >= end) return [];
    budget.spend(Number(end - first));
    const out: Temporal.ZonedDateTime[] = [];
    for (let index = first; index < end; index++) out.push(this.at(index));
    return out;
  }

  between(after: Temporal.Instant, before: Temporal.Instant, inc: boolean, budget: CandidateBudget = new CandidateBudget()): Temporal.ZonedDateTime[] {
    return this.range(this.firstIndex(after.epochNanoseconds + (inc ? 0n : 1n)),
      this.firstIndex(before.epochNanoseconds + (inc ? 1n : 0n)), budget);
  }

  *iterateWindow({ after, before, inc }: QueryWindow, budget: CandidateBudget = new CandidateBudget()): Generator<Temporal.ZonedDateTime> {
    let index = this.firstIndex(after.epochNanoseconds + (inc ? 0n : 1n));
    if (index < this.first) index = this.first;
    const end = before ? this.firstIndex(before.epochNanoseconds + (inc ? 1n : 0n)) : this.end;
    for (; index < end && index < this.end; index++) {
      budget.spend();
      yield this.at(index);
    }
  }

  all(budget: CandidateBudget = new CandidateBudget()): Temporal.ZonedDateTime[] {
    return this.range(this.first, this.end, budget);
  }

  allEpochNanoseconds(budget: CandidateBudget = new CandidateBudget()): readonly bigint[] | undefined {
    if (this.zone || this.months) return undefined;
    budget.spend(Number(this.end - this.first));
    if (this.stampCache) return this.stampCache;
    const stamps: bigint[] = [];
    for (let index = this.first; index < this.end; index++) stamps.push(this.stampAt(index));
    return this.stampCache = Object.freeze(stamps);
  }

  *iterate(budget: CandidateBudget = new CandidateBudget()): Generator<Temporal.ZonedDateTime> {
    for (let index = this.first; index < this.end; index++) {
      budget.spend();
      yield this.at(index);
    }
  }
}
