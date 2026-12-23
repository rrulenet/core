import { Temporal } from 'temporal-polyfill';
import { positionRanks } from './positionRanks.ts';
import { CalendarZoneIndex } from './CalendarZoneIndex.ts';
import { DailyMonthIndex, type DailyMonthFilter } from './DailyMonthIndex.ts';
import { SecondGrid } from './SecondGrid.ts';
import { CandidateBudget } from './SearchLimitError.ts';
import type { QueryWindow, RuleSpec, SourceQuery } from './spec.ts';

const SECOND = 1_000_000_000n;
const MINUTE = 60n * SECOND;
const HOUR = 60n * MINUTE;
const DAY = 24n * HOUR;
const MAX_INSTANT = 8_640_000_000_000_000_000_000n;

/** Rank weekly through secondly COUNT rules over a repeating grid of nominal slots. */
export class PeriodicCountSource implements SourceQuery {
  static from(spec: RuleSpec): PeriodicCountSource | OpenPeriodicSource | null {
    const { dtstart, interval, count } = spec;
    const zoned = spec.tzid !== 'UTC';
    const weekly = spec.freq === 'WEEKLY';
    const minutely = spec.freq === 'MINUTELY';
    const secondly = spec.freq === 'SECONDLY';
    const subdaily = secondly || minutely || spec.freq === 'HOURLY';
    if (!weekly && !subdaily && spec.freq !== 'DAILY') return null;
    if (count === undefined && zoned && (minutely || secondly)) return null;
    if (subdaily && spec.byweekday?.some(day => day.ordinal)) return null;
    let filter: DailyMonthFilter | undefined;
    if (spec.bymonth?.length || spec.bymonthday?.length) {
      filter = {};
      if (spec.bymonth?.length) {
        if (!spec.bymonth.every((m): m is number =>
          typeof m === 'number' && Number.isInteger(m) && m >= 1 && m <= 12)) return null;
        filter.months = [...new Set(spec.bymonth)].sort((a, b) => a - b);
      }
      if (spec.bymonthday?.length) {
        if (spec.bymonthday.some(d => !Number.isInteger(d) || !d || Math.abs(d) > 31)) return null;
        filter.monthDays = [...new Set(spec.bymonthday)];
        // Reject impossible dates before exploring a long subdaily cycle.
        if (filter.months) {
          const longest = Math.max(...filter.months.map(month => new Date(Date.UTC(2000, month, 0)).getUTCDate()));
          if (filter.monthDays.every(day => Math.abs(day) > longest)) return null;
        }
      }
    }
    // Keep the calendar engine's range checks for incomplete boundary periods.
    if ((count === undefined || zoned || filter || subdaily || spec.bysetpos?.length) &&
        (dtstart.year <= -271821 || dtstart.year >= 275760 || spec.skip || count === 0)) return null;
    if (dtstart.timeZoneId !== spec.tzid || dtstart.calendarId !== 'iso8601' ||
        !Number.isSafeInteger(interval) || interval < 1 || (count !== undefined &&
          (!Number.isSafeInteger(count) || count < 0 || spec.until)) || spec.rscale || spec.byeaster !== undefined ||
        spec.byyearday?.length || spec.byweekno?.length) return null;

    const [selectedHours, selectedMinutes, selectedSeconds] = [spec.byhour ?? [dtstart.hour], spec.byminute ?? [dtstart.minute], spec.bysecond ?? [dtstart.second]]
      .map(values => [...new Set(values)].sort((a, b) => a - b)) as [number[], number[], number[]];
    if ([selectedHours, selectedMinutes, selectedSeconds].some((values, index) => !values.length ||
      values.some(value => !Number.isInteger(value) || value < 0 || value >= (index === 0 ? 24 : 60)))) return null;

    const startWeekday = dtstart.dayOfWeek - 1;
    const weekdays = spec.byweekday?.map(({ weekday }) => weekday);
    if (weekdays?.some(day => !Number.isInteger(day) || day < 0 || day > 6)) return null;
    const start = dtstart.epochNanoseconds;
    // Anchor the repeat pattern on the local calendar, including when
    // DTSTART lies in the second passage through an overlap.
    const wall = zoned ? start + BigInt(dtstart.offsetNanoseconds) : start;
    const startOfDay = wall - BigInt(dtstart.hour * 3600 + dtstart.minute * 60 + dtstart.second) * SECOND;
    const unit = secondly ? SECOND : minutely ? MINUTE : subdaily ? HOUR : DAY;
    const unitsPerHour = secondly ? 3600 : minutely ? 60 : 1;
    const unitsPerDay = subdaily ? 24 * unitsPerHour : 1;
    const startUnit = Number((wall - startOfDay) / unit);
    const step = BigInt(interval) * unit;
    let origin = startOfDay + BigInt(startUnit) * unit;
    let cycle: bigint;
    let offsets: bigint[] | SecondGrid;
    let nominalEnd = MAX_INSTANT;
    if (weekly) {
      if (!Number.isInteger(spec.wkst) || spec.wkst < 0 || spec.wkst > 6) return null;
      const offset = BigInt((startWeekday - spec.wkst + 7) % 7) * DAY;
      origin -= offset;
      cycle = 7n * step;
      // BYMONTHDAY supplies dates, so an omitted BYDAY allows every weekday.
      const days = weekdays?.length ? weekdays : filter?.monthDays ? [0, 1, 2, 3, 4, 5, 6] : [startWeekday];
      offsets = [...new Set(days)]
        .map(day => (day - spec.wkst + 7) % 7).sort((a, b) => a - b).map(day => BigInt(day) * DAY);
      if (zoned) {
        // Expansion checks every selected weekday before applying COUNT.
        const lastWeekday = wall - offset + offsets.at(-1)!;
        nominalEnd = origin + ((MAX_INSTANT - lastWeekday) / cycle + 1n) * cycle;
      }
    } else {
      // Clock fields at or above the frequency filter the cursor. Only
      // lower fields expand a period. Repeat at the smallest needed
      // boundary (week, day, hour or a single unfiltered step).
      const hourFilter = subdaily && spec.byhour?.length ? selectedHours : undefined;
      const minuteFilter = (minutely || secondly) && spec.byminute?.length ? selectedMinutes : undefined;
      const secondFilter = secondly && spec.bysecond?.length ? selectedSeconds : undefined;
      // Avoid materializing up to 10,080 minute offsets on the first
      // query. The compressed grid stores the start of each active minute.
      const compactMinutes = minutely && count === undefined && (weekdays?.length || hourFilter);
      if (compactMinutes || (secondly && (weekdays?.length || hourFilter || minuteFilter || secondFilter))) {
        const scale = minutely ? 60 : 1;
        if (!Number.isSafeInteger(interval * scale)) return null;
        offsets = new SecondGrid(interval * scale, (startWeekday * unitsPerDay + startUnit) * scale,
          weekdays?.length ? weekdays : undefined, hourFilter, minuteFilter, secondFilter);
        cycle = offsets.cycle;
      } else {
        const modulus = weekdays?.length ? 7 * unitsPerDay : hourFilter ? unitsPerDay : minuteFilter ? 60 : 1;
        const first = (startWeekday * unitsPerDay + startUnit) % modulus;
        const stride = interval % modulus;
        let phase = first;
        cycle = 0n;
        offsets = [];
        do {
          if ((!weekdays?.length || weekdays.includes(Math.floor(phase / unitsPerDay))) &&
              (!hourFilter || hourFilter.includes(Math.floor(phase / unitsPerHour) % 24)) &&
              (!minuteFilter || minuteFilter.includes(phase % 60))) offsets.push(cycle);
          cycle += step;
          phase = (phase + stride) % modulus;
        } while (phase !== first);
      }
      if (!offsets.length) return null;
      if (zoned || filter) {
        // General expansion advances the cursor at DTSTART's clock before
        // yielding the final slot of a period. Keep that lookahead in range.
        const lastPeriod = (MAX_INSTANT - wall) / step;
        if (!lastPeriod) return null;
        nominalEnd = origin + lastPeriod * step;
      }
    }

    const hours = subdaily ? [0] : selectedHours;
    const minutes = minutely || secondly ? [0] : selectedMinutes;
    const seconds = secondly ? [0] : selectedSeconds;
    // BYSETPOS ranks a complete frequency period before DTSTART clipping
    // and zone resolution. A repeat cycle can contain several periods.
    let positions: number[] | undefined;
    if (spec.bysetpos?.length) {
      if (spec.bysetpos.some(pos => !Number.isSafeInteger(pos) || !pos)) return null;
      const slots = hours.length * minutes.length * seconds.length;
      const size = weekly ? offsets.length * slots : slots;
      if (weekly && (filter?.monthDays || (filter?.months && filter.months.length < 12))) {
        // Date filters can leave a different set of slots in each week.
        // Keep the full grid until the month index knows the retained dates.
        if (spec.bysetpos.every(pos => Math.abs(pos) > size)) return null;
        filter.weeklyPositions = { values: [...spec.bysetpos], slots };
      } else {
        positions = positionRanks(spec.bysetpos, size);
        if (!positions.length) return null;
      }
    }
    // With every day reachable and no weekly positions, month boundaries
    // can use the daily grid's constant slot count instead of a rank lookup.
    const dailyGrid = weekly && filter?.monthDays && interval === 1 && offsets.length === 7 && !filter.weeklyPositions;
    const grid = new PeriodicGrid(origin, dailyGrid ? DAY : cycle, dailyGrid ? [0n] : offsets,
      hours, minutes, seconds, weekly, positions);
    if (count === undefined) return OpenPeriodicSource.from(spec, grid, filter);
    const calendar = zoned || filter ? { tzid: spec.tzid, nominalEnd, unit: weekly ? undefined : unit,
      startOfDay: weekly ? origin : startOfDay, filter } : undefined;
    const source = new PeriodicCountSource(grid, start, BigInt(count), calendar);
    if (!subdaily && source.months && !source.months.reachable) return null;
    if (!calendar && (subdaily || positions)) {
      // UTC slots are already instants. Check the requested last rank before
      // clipping it to Temporal's range, allowing for the next period cursor
      // at DTSTART's clock and every selected day of the final week.
      const last = grid.stampAt(source.first + BigInt(count) - 1n);
      if (last + (weekly ? cycle + 7n * DAY : step + unit) > MAX_INSTANT) return null;
    } else if (weekly && source.months) {
      // Traversal checks every selected weekday and advances the cursor
      // before emitting the final slot. Leave room for both and a zone shift.
      const safeEnd = MAX_INSTANT - cycle - 8n * DAY;
      if (!source.months.hasAtLeast(safeEnd, Number(source.end) * (zoned ? 2 : 1))) return null;
    } else if (subdaily) {
      // Preserve traversal's range errors if COUNT could reach a partial
      // period. Leave room for a shifted date and the cursor lookahead.
      // At most two nominal slots can merge into one instant.
      const safeEnd = nominalEnd - 2n * DAY;
      const required = 2 * Number(source.end);
      const fits = source.months ? source.months.hasAtLeast(safeEnd, required)
        : Number(grid.nominalRank(safeEnd)) >= required;
      if (!fits) return null;
    }
    return source;
  }

  private readonly zone?: CalendarZoneIndex;
  private readonly months?: DailyMonthIndex;
  private readonly first: bigint;
  private readonly end: bigint;
  private stampCache?: readonly bigint[];

  private constructor(
    private readonly grid: PeriodicGrid,
    start: bigint,
    count: bigint,
    calendar?: { tzid: string; nominalEnd: bigint; unit?: bigint; startOfDay: bigint; filter?: DailyMonthFilter },
  ) {
    const { origin, cycle, cycleSize } = grid;
    if (calendar) {
      // Even at one slot per second all ranks in Temporal's range are safe integers.
      let limit = Number(grid.nominalRank(calendar.nominalEnd));
      if (calendar.unit && calendar.nominalEnd < MAX_INSTANT) {
        // Earlier slots on the last reachable period have a successor.
        // If filters exclude that period, all previous slots remain eligible.
        limit = Math.max(limit, Number(grid.nominalRank(calendar.nominalEnd + calendar.unit)) - 1);
      }
      if (calendar.filter) {
        this.months = new DailyMonthIndex(calendar.filter, calendar.startOfDay, cycle, cycleSize,
          stamp => grid.nominalRank(stamp), rank => grid.stampAt(rank), limit);
      }
      if (calendar.tzid !== 'UTC') {
        // A single month-day selector with one clock slot cannot collide
        // across months, even when a time zone skips a whole date.
        const oncePerMonth = (calendar.unit === DAY || calendar.unit === undefined) &&
          calendar.filter?.monthDays?.length === 1 && cycleSize === BigInt(grid.offsetCount);
        this.zone = new CalendarZoneIndex(calendar.tzid, oncePerMonth || grid.separated(), origin,
          (stamp, cap) => this.months ? this.months.rank(stamp, cap) : Number(grid.nominalRank(stamp)),
          rank => {
            if (this.months) return this.months.stamp(rank);
            if (rank >= limit) throw new RangeError('Calendar occurrence is outside the Temporal range');
            return grid.stampAt(BigInt(rank));
          }, this.months ? undefined : cycle);
      }
      this.first = BigInt((this.zone ?? this.months!).rank(start, Infinity));
      this.end = this.first + count;
      return;
    }
    this.first = grid.nominalRank(start);
    const countEnd = this.first + count;
    const timeEnd = grid.nominalRank(MAX_INSTANT + 1n);
    this.end = countEnd < timeEnd ? countEnd : timeEnd;
  }

  private firstIndex(stamp: bigint): bigint {
    const index = this.zone ?? this.months;
    return index ? BigInt(index.rank(stamp, Number(this.end))) : this.grid.nominalRank(stamp);
  }

  private at(index: bigint): Temporal.ZonedDateTime {
    if (this.zone) return this.zone.at(Number(index));
    const stamp = this.months ? this.months.stamp(Number(index)) : this.grid.stampAt(index);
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
    for (let index = this.first; index < this.end; index++) stamps.push(this.grid.stampAt(index));
    return this.stampCache = Object.freeze(stamps);
  }

  *iterate(budget: CandidateBudget = new CandidateBudget()): Generator<Temporal.ZonedDateTime> {
    for (let index = this.first; index < this.end; index++) {
      budget.spend();
      yield this.at(index);
    }
  }
}

/** Nominal wall-clock positions shared by counted and uncounted rules. */
class PeriodicGrid {
  private readonly slots: number;
  private readonly selectedPerPeriod: number;
  readonly cycleSize: bigint;

  constructor(
    readonly origin: bigint,
    readonly cycle: bigint,
    private readonly offsets: bigint[] | SecondGrid,
    private readonly hours: number[],
    private readonly minutes: number[],
    private readonly seconds: number[],
    weekly: boolean,
    private readonly positions?: number[],
  ) {
    this.slots = hours.length * minutes.length * seconds.length;
    // With one clock time the period offsets are already the entire
    // pattern. Fold that time into each offset once for repeated lookups.
    if (this.slots === 1 && Array.isArray(offsets)) {
      const time = BigInt(hours[0]! * 3600 + minutes[0]! * 60 + seconds[0]!) * SECOND;
      this.offsets = offsets.map(offset => offset + time);
    }
    // Weekly positions span the whole cycle. Reuse one selection for
    // every other period, even on dense hourly grids.
    this.selectedPerPeriod = positions && !weekly ? positions.length : 0;
    this.cycleSize = BigInt(this.selectedPerPeriod ? offsets.length * this.selectedPerPeriod
      : positions?.length ?? offsets.length * this.slots);
  }

  get offsetCount(): number { return this.offsets.length; }

  // Offsets are strictly less than a day in magnitude. Two slots at least
  // 48 hours apart cannot swap order or collide, even across a skipped day.
  separated(): boolean {
    if ((!this.positions && this.slots > 1) || this.cycle < 2n * DAY * this.cycleSize) return false;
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
    if (this.positions) {
      const size = this.selectedPerPeriod;
      rank = size ? Math.floor(rank / size) * this.slots + this.positions[rank % size]! : this.positions[rank]!;
    }
    if (!Array.isArray(this.offsets)) {
      if (this.slots === 1 && this.seconds[0] === 0) return this.offsets.offsetAt(rank);
      return this.offsets.offsetAt(Math.floor(rank / this.slots)) + BigInt(this.seconds[rank % this.slots]!) * SECOND;
    }
    if (this.slots === 1) return this.offsets[rank]!;
    const clock = rank % this.slots;
    const hour = this.hours[Math.floor(clock / (this.minutes.length * this.seconds.length))]!;
    const minute = this.minutes[Math.floor(clock / this.seconds.length) % this.minutes.length]!;
    const second = this.seconds[clock % this.seconds.length]!;
    return this.offsets[Math.floor(rank / this.slots)]! + BigInt(hour * 3600 + minute * 60 + second) * SECOND;
  }

  nominalRank(stamp: bigint): bigint {
    const delta = stamp - this.origin;
    if (delta <= 0n) return 0n;
    const cycle = delta / this.cycle;
    const remainder = delta % this.cycle;
    // The compressed cursor rank is also the occurrence rank only when
    // every selected period contributes a single slot at its start.
    if (!Array.isArray(this.offsets) && this.slots === 1 && this.seconds[0] === 0) {
      return cycle * this.cycleSize + BigInt(this.offsets.rankBefore(remainder));
    }
    let lo = 0, hi = Number(this.cycleSize);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.offsetAt(mid) < remainder) lo = mid + 1;
      else hi = mid;
    }
    return cycle * this.cycleSize + BigInt(lo);
  }

  stampAt(index: bigint): bigint {
    return this.origin + index / this.cycleSize * this.cycle + this.offsetAt(Number(index % this.cycleSize));
  }
}

type PeriodicIndex = Pick<CalendarZoneIndex, 'rank' | 'at'>;

/** Directional queries on a repeating grid without a COUNT prefix. */
export class OpenPeriodicSource {
  static from(spec: RuleSpec, grid: PeriodicGrid, filter?: DailyMonthFilter): OpenPeriodicSource | null {
    // Leave room for the next selected period and the calendar cursor's
    // lookahead. Month filters repeat after a whole Gregorian grid cycle.
    const repeat = filter ? grid.cycle * BigInt(DailyMonthIndex.cyclesPerRepeat(grid.cycle)) : grid.cycle;
    const limit = MAX_INSTANT - (filter ? 8n : 4n) * DAY - repeat - grid.cycle;
    if (spec.dtstart.epochNanoseconds > limit) return null;
    // Traversal also projects UNTIL into the rule's local calendar, even
    // when it precedes DTSTART. Near the minimum this can throw.
    if (spec.until && (spec.until.epochNanoseconds > limit || spec.until.epochNanoseconds < DAY - MAX_INSTANT)) return null;
    const source = new OpenPeriodicSource(spec.tzid, spec.dtstart.epochNanoseconds, spec.until?.epochNanoseconds, grid, filter, repeat, limit);
    if (filter && !source.monthIndex(0n).reachable) return null;
    return source;
  }

  private local?: { from: bigint; to: bigint; zone: PeriodicIndex };

  private constructor(
    private readonly tzid: string,
    private readonly start: bigint,
    private readonly until: bigint | undefined,
    private readonly grid: PeriodicGrid,
    private readonly filter: DailyMonthFilter | undefined,
    private readonly repeat: bigint,
    readonly limit: bigint,
  ) {}

  private monthIndex(shift: bigint): DailyMonthIndex {
    const grid = this.grid;
    // A subdaily cycle can start mid-day and a shift can change its time.
    // Resolve month boundaries from midnight, including before the epoch,
    // while keeping the original clock phase for rank and slot lookups.
    const origin = grid.origin + shift;
    const midnight = origin - (origin % DAY + DAY) % DAY;
    return new DailyMonthIndex(this.filter!, midnight, grid.cycle, grid.cycleSize,
      stamp => grid.nominalRank(stamp - shift), rank => grid.stampAt(rank) + shift, Infinity);
  }

  private zoneAt(bound: bigint): PeriodicIndex {
    // Removed duplicates before this neighborhood shift both ranks by
    // the same amount. Only transitions near the query affect selection.
    if (this.local && bound >= this.local.from && bound < this.local.to) return this.local.zone;
    const { grid } = this;
    const lower = bound - DAY;
    let months: DailyMonthIndex | undefined;
    if (this.filter) {
      // Rebase by whole cycles to preserve INTERVAL and weekday phase.
      // Extend backwards only until we have a predecessor for before().
      const cycles = (lower - grid.origin) / grid.cycle;
      // Start with a month for sparse day selectors and short subdaily
      // cycles, so an excluded month doesn't take many retries to cross.
      const initialWidth = this.filter.monthDays || grid.cycle < DAY
        ? (31n * DAY + grid.cycle - 1n) / grid.cycle : 1n;
      for (let width = initialWidth; ; width *= 2n) {
        const shift = cycles > width ? (cycles - width) * grid.cycle : 0n;
        months = this.monthIndex(shift);
        if (!shift || months.rank(lower) > 0) break;
      }
    }
    const rankAt = (stamp: bigint, cap?: number) => months ? months.rank(stamp, cap) : Number(grid.nominalRank(stamp));
    const stampAt = (rank: number) => months ? months.stamp(rank) : grid.stampAt(BigInt(rank));
    if (this.tzid === 'UTC') {
      const zone = {
        rank: rankAt,
        at: (rank: number) => Temporal.Instant.fromEpochNanoseconds(stampAt(rank)).toZonedDateTimeISO('UTC'),
      };
      // Without a month filter the UTC grid stays anchored at DTSTART.
      // Its ranks remain valid across changes of direction and distant seeks.
      this.local = months ? { from: bound, to: bound + 366n * DAY, zone }
        : { from: this.start, to: MAX_INSTANT, zone };
      return zone;
    }
    // Include the predecessor even when the most recent slot is weeks
    // away. Local offsets are strictly smaller than one day.
    const previous = rankAt(lower) - 1;
    const anchor = previous < 0 ? grid.origin : stampAt(previous);
    // The initial offset is usable until the next transition. A whole-day
    // gap only repeats the same slots if it preserves the date filter too.
    const zone = new CalendarZoneIndex(this.tzid, false, anchor, rankAt, stampAt, this.repeat);
    this.local = { from: bound, to: bound + 366n * DAY, zone };
    return zone;
  }

  after(bound: Temporal.Instant, inc: boolean, budget: CandidateBudget): Temporal.ZonedDateTime | null {
    let lower = bound.epochNanoseconds + (inc ? 0n : 1n);
    if (lower < this.start) lower = this.start;
    if (this.until !== undefined && lower > this.until) return null;
    const zone = this.zoneAt(lower);
    const value = zone.at(zone.rank(lower, Infinity));
    if (this.until !== undefined && value.epochNanoseconds > this.until) return null;
    budget.spend();
    return value;
  }

  before(bound: Temporal.Instant, inc: boolean, budget: CandidateBudget): Temporal.ZonedDateTime | null {
    let upper = bound.epochNanoseconds - (inc ? 0n : 1n);
    if (this.until !== undefined && upper > this.until) upper = this.until;
    if (upper < this.start) return null;
    const zone = this.zoneAt(upper);
    const index = zone.rank(upper + 1n, Infinity) - 1;
    if (index < 0) return null;
    const value = zone.at(index);
    if (value.epochNanoseconds < this.start) return null;
    budget.spend();
    return value;
  }

  *iterateWindow({ after, before, inc }: QueryWindow, budget: CandidateBudget): Generator<Temporal.ZonedDateTime> {
    let lower = after.epochNanoseconds + (inc ? 0n : 1n);
    if (lower < this.start) lower = this.start;
    let upper = before ? before.epochNanoseconds - (inc ? 0n : 1n) : MAX_INSTANT;
    if (this.until !== undefined && upper > this.until) upper = this.until;
    if (lower > upper) return;
    const zone = this.zoneAt(lower);
    for (let index = zone.rank(lower, Infinity); ; index++) {
      const value = zone.at(index);
      if (value.epochNanoseconds > upper) return;
      budget.spend();
      yield value;
    }
  }

  between(after: Temporal.Instant, before: Temporal.Instant, inc: boolean, budget: CandidateBudget): Temporal.ZonedDateTime[] {
    return [...this.iterateWindow({ after, before, inc }, budget)];
  }
}
