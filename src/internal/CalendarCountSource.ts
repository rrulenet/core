import { Temporal } from 'temporal-polyfill';
import { CalendarZoneIndex } from './CalendarZoneIndex.ts';
import type { CandidateBudget } from './SearchLimitError.ts';
import type { QueryWindow, RuleSpec, SourceQuery } from './spec.ts';

const CYCLE_MONTHS = 4_800;
const BASE_YEAR = 2000;
const CYCLE_DAYS = 146_097;
const DAY_MS = 86_400_000;
const SECOND = 1_000_000_000n;
const LAST_YEAR = 275760;
const LAST_MONTH = LAST_YEAR * 12 + 8;

type PeriodDates = (cursor: Temporal.ZonedDateTime, spec: RuleSpec) => Temporal.ZonedDateTime[];
type Layout = { days: number[]; positions?: number[]; size: number };
const EMPTY: Layout = { days: [], size: 0 };

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

// BYYEARDAY and BYSETPOS both use signed, one-based positions.
function ranks(values: number[], size: number): number[] {
  return [...new Set(values.map(pos => pos > 0 ? pos - 1 : size + pos))]
    .filter(rank => rank >= 0 && rank < size).sort((a, b) => a - b);
}

// Check both leap layouts. With a single clock slot, only consecutive
// dates can collide, including the last and first days of successive years.
function separatedYearDays(values: number[], interval: number): boolean {
  if (values.length === 1) return true;
  let first = false, last = false;
  for (const length of [365, 366]) {
    const days = ranks(values, length);
    if (days.some((day, i) => i > 0 && day === days[i - 1]! + 1)) return false;
    first ||= days[0] === 0;
    last ||= days.at(-1) === length - 1;
  }
  return interval > 1 || !first || !last;
}

// Only skip transition checks if nominal slots cannot collide or swap order.
function separated(spec: RuleSpec, slots: number): boolean {
  const position = spec.bysetpos?.length === 1 ? spec.bysetpos[0] : undefined;
  if (position && spec.interval > 1) return true;
  if (!position && slots !== 1) return false;
  const weekdays = spec.byweekday;
  if (weekdays?.length && weekdays.every(d => d.weekday === weekdays[0]!.weekday)) return true;
  if (spec.byyearday?.length) return separatedYearDays(spec.byyearday, spec.interval);
  // A standalone BYWEEKNO inherits DTSTART's weekday.
  if (spec.byweekno?.length) return !weekdays?.length && !spec.bymonthday?.length;
  if (spec.bymonthday?.length || !weekdays?.length) {
    return (spec.bymonthday?.length ?? 1) === 1;
  }
  // A fixed position among plain weekdays stays in the same seven-day
  // band. With several selected months, only rely on the two endpoints.
  return !!position && weekdays.every(d => !d.ordinal) &&
    (spec.freq === 'MONTHLY' || !spec.bymonth?.length || Math.abs(position) === 1);
}

// The number of selected slots is independent of the period in these cases.
// Plain weekdays occur at least four times, so their two endpoints are distinct.
function constantSize(spec: RuleSpec): boolean {
  const yearly = spec.freq === 'YEARLY';
  if (spec.byweekno?.length || spec.byyearday?.length || (!yearly && spec.bymonth?.length)) return false;
  const days = spec.bymonthday, weekdays = spec.byweekday;
  if (!weekdays?.length) {
    if (yearly && !days?.length && !spec.bymonth?.length) return spec.dtstart.month !== 2 || spec.dtstart.day !== 29;
    return days?.length ? days.length === 1 && Math.abs(days[0]!) <= 28 : spec.dtstart.day <= 28;
  }
  if (days?.length) return false;
  const guaranteed = yearly && !spec.bymonth?.length ? 52 : 4;
  if (weekdays.length === 1 && weekdays[0]!.ordinal && Math.abs(weekdays[0]!.ordinal) <= guaranteed) return true;
  return !!spec.bysetpos?.length && spec.bysetpos.every(pos => Math.abs(pos) === 1) &&
    weekdays.every(day => !day.ordinal);
}

/** Rank whole calendar periods, then resolve local times in the rule's zone. */
export class CalendarCountSource implements SourceQuery {
  static from(spec: RuleSpec, dates: PeriodDates): CalendarCountSource | null {
    if (spec.freq === 'YEARLY') {
      if (!Number.isSafeInteger(spec.interval * 12) ||
          spec.bymonth?.some(m => typeof m !== 'number' || !Number.isInteger(m) || m < 1 || m > 12) ||
          spec.byyearday?.some(d => !Number.isInteger(d) || !d || Math.abs(d) > 366) ||
          spec.byweekno?.some(w => !Number.isInteger(w) || !w || Math.abs(w) > 53) ||
          (spec.byweekno?.length && (spec.dtstart.year <= -271820 ||
            !Number.isInteger(spec.wkst) || spec.wkst < 0 || spec.wkst > 6))) return null;
    } else if (spec.freq !== 'MONTHLY' || spec.byyearday?.length || spec.byweekno?.length) return null;
    if (spec.count === undefined || !Number.isSafeInteger(spec.count) || spec.count <= 0 ||
        spec.tzid !== spec.dtstart.timeZoneId || spec.dtstart.calendarId !== 'iso8601' ||
        spec.dtstart.year >= LAST_YEAR || (spec.tzid !== 'UTC' && spec.dtstart.year <= -271821) ||
        !Number.isSafeInteger(spec.interval) || spec.interval < 1 || spec.until || spec.rscale || spec.skip ||
        spec.byeaster !== undefined ||
        spec.byweekday?.some(d => !Number.isInteger(d.weekday) || d.weekday < 0 || d.weekday > 6 ||
          (d.ordinal !== undefined && !Number.isInteger(d.ordinal))) ||
        spec.bymonthday?.some(d => !Number.isInteger(d) || !d || Math.abs(d) > 31) ||
        spec.bysetpos?.some(p => !Number.isSafeInteger(p) || !p)) return null;

    const { dtstart } = spec;
    const clock = [spec.byhour ?? [dtstart.hour], spec.byminute ?? [dtstart.minute], spec.bysecond ?? [dtstart.second]]
      .map(values => [...new Set(values)].sort((a, b) => a - b));
    if (clock.some((list, i) => !list.length ||
      list.some(n => !Number.isInteger(n) || n < 0 || n >= (i === 0 ? 24 : 60)))) return null;
    const source = new CalendarCountSource(spec, dates, clock[0]!, clock[1]!, clock[2]!);
    // Keep the general search-limit contract for unreachable selectors.
    if (!source.locate(0)) return null;
    // The iterator advances one cursor before yielding the last slot of a
    // year. Numbered weeks can also inspect the following week year. Keep
    // traversal's range checks if COUNT could reach a partial period.
    if (source.yearly) {
      const lastCursor = LAST_YEAR - (spec.byweekno?.length ? 1 : 0);
      const safePeriods = Math.floor((lastCursor - dtstart.year) / spec.interval);
      // Each reachable cycle contributes at least one result. Only the
      // first cycle can lose slots to DTSTART clipping.
      if (safePeriods < (spec.count + 1) * source.cycle) {
        // A forward jump can merge two nominal slots into one instant.
        // Bound the loss without scanning transitions to the end of time.
        const required = source.zone && !separated(spec, source.slots) ? 2 * source.end : source.end;
        if (source.preceding(safePeriods, required) < required) return null;
      }
    }
    return source;
  }

  private readonly zone?: CalendarZoneIndex;
  private readonly yearly: boolean;
  private readonly yearDays?: number[];
  private readonly origin: number;
  private readonly step: number;
  private readonly cycle: number;
  private readonly slots: number;
  private readonly fraction: bigint;
  private readonly fixed?: number;
  private readonly first: number;
  private readonly end: number;
  private readonly layouts: Layout[] = [];
  private readonly prefix = [0];

  private constructor(
    private readonly spec: RuleSpec, private readonly dates: PeriodDates,
    private readonly hours: number[], private readonly minutes: number[], private readonly seconds: number[],
  ) {
    const start = spec.dtstart;
    // Both frequencies use absolute months. An annual period starts in January.
    this.yearly = spec.freq === 'YEARLY';
    if (spec.byyearday?.length && !spec.byweekno?.length && !spec.bymonth?.length &&
        !spec.bymonthday?.length && !spec.byweekday?.length) this.yearDays = spec.byyearday;
    this.origin = start.year * 12 + (this.yearly ? 0 : start.month - 1);
    this.step = this.yearly ? spec.interval * 12 : spec.interval;
    this.cycle = CYCLE_MONTHS / gcd(CYCLE_MONTHS, this.step);
    this.slots = hours.length * minutes.length * seconds.length;
    this.fraction = BigInt(start.millisecond * 1_000_000 + start.microsecond * 1000 + start.nanosecond);
    const layout = this.layout(0);
    if (constantSize(spec)) this.fixed = layout.size;
    // Rank BYSETPOS over the complete first period before excluding early slots.
    if (spec.tzid === 'UTC') {
      this.first = this.boundary(layout, this.origin, start.epochNanoseconds);
    } else {
      this.zone = new CalendarZoneIndex(spec.tzid, separated(spec, this.slots), this.monthStart(this.origin),
        (stamp, limit) => this.nominalRank(stamp, limit), rank => this.nominalStamp(rank));
      this.first = this.zone.rank(start.epochNanoseconds, Infinity);
    }
    this.end = this.first + spec.count!;
  }

  // Map to 2000..2399 before using Date.UTC, including for years 0..99 and BCE.
  private phase(month: number): number {
    return ((month % CYCLE_MONTHS) + CYCLE_MONTHS) % CYCLE_MONTHS;
  }

  private layout(period: number): Layout {
    const phase = this.phase(this.origin + period * (this.step % CYCLE_MONTHS));
    const month = phase % 12 + 1;
    if (!this.yearly && this.spec.bymonth?.length && !this.spec.bymonth.includes(month)) return EMPTY;
    const first = Date.UTC(BASE_YEAR, phase, 1) / DAY_MS;
    const next = Date.UTC(BASE_YEAR, phase + (this.yearly ? 12 : 1), 1) / DAY_MS;
    const length = next - first;
    let key = (length - (this.yearly ? 365 : 28)) * 7 + (this.yearDays ? 0 : first % 7);
    if (this.spec.byweekno?.length) {
      // January and December dates can belong to a neighboring week year.
      // Its length matters for week 53 and negative week numbers.
      if (first - Date.UTC(BASE_YEAR, phase - 12, 1) / DAY_MS === 366) key += 14;
      if (Date.UTC(BASE_YEAR, phase + 24, 1) / DAY_MS - next === 366) key += 28;
    }
    const cached = this.layouts[key];
    if (cached) return cached;

    // Standalone year days depend only on leap status. Other selectors
    // reuse the calendar engine once per distinct calendar shape.
    let days: number[];
    if (this.yearDays) {
      days = ranks(this.yearDays, length);
    } else {
      const cursor = Temporal.ZonedDateTime.from({
        year: BASE_YEAR + Math.floor(phase / 12), month, day: 1, timeZone: 'UTC',
      });
      days = this.dates(cursor, this.spec).map(date => (this.yearly ? date.dayOfYear : date.day) - 1);
    }
    const size = days.length * this.slots;
    const positions = this.spec.bysetpos?.length ? ranks(this.spec.bysetpos, size) : undefined;
    return this.layouts[key] = { days, positions, size: positions?.length ?? size };
  }

  private monthStart(month: number): bigint {
    const phase = this.phase(month);
    const cycles = Math.floor((month - BASE_YEAR * 12) / CYCLE_MONTHS);
    const epochDay = Date.UTC(BASE_YEAR, phase, 1) / DAY_MS + cycles * CYCLE_DAYS;
    return BigInt(epochDay * 86_400) * SECOND + this.fraction;
  }

  private offset(layout: Layout, index: number): number {
    const rank = layout.positions?.[index] ?? index;
    const day = layout.days[Math.floor(rank / this.slots)]!;
    const clock = rank % this.slots;
    const hour = this.hours[Math.floor(clock / (this.minutes.length * this.seconds.length))]!;
    const minute = this.minutes[Math.floor(clock / this.seconds.length) % this.minutes.length]!;
    return day * 86_400 + hour * 3600 + minute * 60 + this.seconds[clock % this.seconds.length]!;
  }

  private boundary(layout: Layout, month: number, stamp: bigint): number {
    // A year in nanoseconds exceeds Number.MAX_SAFE_INTEGER. All slots
    // share DTSTART's fraction, so round the boundary up to a whole second.
    const delta = stamp - this.monthStart(month);
    if (delta <= 0n) return 0;
    const threshold = Number((delta - 1n) / SECOND) + 1;
    let lo = 0, hi = layout.size;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.offset(layout, mid) < threshold) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // Grow only to the requested period or rank, never beyond one interval cycle.
  private extend(periods: number, rank: number): void {
    const stop = Math.min(periods, this.cycle);
    while (this.prefix.length - 1 < stop && this.prefix[this.prefix.length - 1]! <= rank) {
      const period = this.prefix.length - 1;
      this.prefix.push(this.prefix[period]! + this.layout(period).size);
    }
  }

  private preceding(period: number, limit: number): number {
    if (this.fixed !== undefined) return period * this.fixed;
    this.extend(period, limit - 1);
    if (period < this.prefix.length) return this.prefix[period]!;
    if (this.prefix.length <= this.cycle) return limit;
    return Math.floor(period / this.cycle) * this.prefix[this.cycle]! + this.prefix[period % this.cycle]!;
  }

  // Return the first rank at the boundary, or strictly after it when requested.
  private rank(bound: Temporal.Instant, strict: boolean): number {
    const stamp = bound.epochNanoseconds + (strict ? 1n : 0n);
    if (stamp <= this.spec.dtstart.epochNanoseconds) return this.first;
    if (this.zone) return Math.min(this.zone.rank(stamp, this.end), this.end);
    return this.nominalRank(stamp, this.end, bound.epochMilliseconds);
  }

  private nominalRank(stamp: bigint, limit = Infinity, ms = Temporal.Instant.fromEpochNanoseconds(stamp).epochMilliseconds): number {
    const date = new Date(ms);
    const month = date.getUTCFullYear() * 12 + (this.yearly ? 0 : date.getUTCMonth());
    const delta = month - this.origin;
    if (delta < 0) return 0;
    const period = Math.ceil(delta / this.step);
    let rank = this.preceding(period, limit);
    if (rank < limit && delta % this.step === 0) {
      rank += this.boundary(this.layout(period), month, stamp);
    }
    return Math.min(rank, limit);
  }

  private locate(rank: number): { period: number; index: number } | null {
    if (this.fixed !== undefined) {
      return this.fixed ? { period: Math.floor(rank / this.fixed), index: rank % this.fixed } : null;
    }
    this.extend(this.cycle, rank);
    const size = this.prefix[this.prefix.length - 1]!;
    if (!size) return null;
    // With a partial prefix we already found the rank, so cycles is zero.
    const cycles = Math.floor(rank / size);
    const within = rank % size;
    let lo = 0, hi = this.prefix.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.prefix[mid + 1]! <= within) lo = mid + 1;
      else hi = mid;
    }
    return { period: cycles * this.cycle + lo, index: within - this.prefix[lo]! };
  }

  private nominalStamp(rank: number): bigint {
    const { period, index } = this.locate(rank)!;
    const month = this.origin + period * this.step;
    if (month > LAST_MONTH) throw new RangeError('Calendar occurrence is outside the Temporal range');
    return this.monthStart(month) + BigInt(this.offset(this.layout(period), index)) * SECOND;
  }

  private *range(start: number, end: number, budget?: CandidateBudget): Generator<Temporal.ZonedDateTime> {
    if (this.zone) {
      for (let rank = start; rank < end; rank++) {
        budget?.spend();
        yield this.zone.at(rank);
      }
      return;
    }
    for (let rank = start; rank < end;) {
      const location = this.locate(rank);
      if (!location) return;
      const month = this.origin + location.period * this.step;
      if (month > LAST_MONTH) throw new RangeError('Calendar occurrence is outside the Temporal range');
      const layout = this.layout(location.period);
      const base = this.monthStart(month);
      for (let i = location.index; i < layout.size && rank < end; i++, rank++) {
        const stamp = base + BigInt(this.offset(layout, i)) * SECOND;
        budget?.spend();
        yield Temporal.Instant.fromEpochNanoseconds(stamp).toZonedDateTimeISO('UTC');
      }
    }
  }

  after(bound: Temporal.Instant, inc: boolean, budget: CandidateBudget): Temporal.ZonedDateTime | null {
    const rank = this.rank(bound, !inc);
    return this.range(rank, Math.min(this.end, rank + 1), budget).next().value ?? null;
  }

  before(bound: Temporal.Instant, inc: boolean, budget: CandidateBudget): Temporal.ZonedDateTime | null {
    const end = this.rank(bound, inc);
    return end > this.first ? this.range(end - 1, end, budget).next().value ?? null : null;
  }

  iterateWindow({ after, before, inc }: QueryWindow, budget: CandidateBudget): Generator<Temporal.ZonedDateTime> {
    return this.range(this.rank(after, !inc), before ? this.rank(before, inc) : this.end, budget);
  }

  between(after: Temporal.Instant, before: Temporal.Instant, inc: boolean, budget: CandidateBudget): Temporal.ZonedDateTime[] {
    return this.collect(this.rank(after, !inc), this.rank(before, inc), budget);
  }

  iterate(budget: CandidateBudget): Generator<Temporal.ZonedDateTime> {
    return this.range(this.first, this.end, budget);
  }

  all(budget: CandidateBudget): Temporal.ZonedDateTime[] {
    return this.collect(this.first, this.end, budget);
  }

  private collect(start: number, end: number, budget: CandidateBudget): Temporal.ZonedDateTime[] {
    if (start >= end) return [];
    // Check the entire allocation up front. Streaming queries spend as they yield.
    budget.spend(end - start);
    return [...this.range(start, end)];
  }
}
