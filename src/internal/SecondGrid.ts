const SECOND = 1_000_000_000n;
const DAY = 86_400;

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

/** Select cursor steps without storing a bigint for every second in a week. */
export class SecondGrid {
  readonly cycle: bigint;
  readonly length: number;
  private readonly step: bigint;
  private readonly period: number;
  private readonly hourly?: SecondGrid;
  private readonly residues: number[] = [];
  private readonly prefix = [0];
  private readonly ends: number[] = [];
  private readonly skipped: number[] = [];

  constructor(interval: number, start: number, weekdays?: number[], hours?: number[], minutes?: number[], seconds?: number[]) {
    this.step = BigInt(interval) * SECOND;
    // A whole-minute step can apply BYMINUTE in the same short residue
    // table as BYSECOND. Larger filters then only visit hour/day boundaries.
    const minuteResidues = minutes && !seconds && interval % 60 === 0;
    if (minutes && !minuteResidues && (weekdays || hours) && 3600 % interval === 0) {
      // The same minute/second pattern repeats every hour from DTSTART.
      // Rank partial hours too, since the first step can be mid-hour.
      this.hourly = new SecondGrid(interval, start, undefined, undefined, minutes, seconds);
      this.period = 3600 / interval;
    } else {
      const selected = minuteResidues ? minutes : seconds;
      const unitStep = minuteResidues ? interval / 60 : interval;
      const firstUnit = minuteResidues ? Math.floor(start / 60) : start;
      this.period = selected ? 60 / gcd(60, unitStep) : 1;
      for (let i = 0; i < this.period; i++) {
        if (!selected || selected.includes((firstUnit + i * (unitStep % 60)) % 60)) this.residues.push(i);
        this.prefix.push(this.residues.length);
      }
    }
    const modulus = weekdays ? 7 * DAY : hours ? DAY : minutes ? 3600 : 60;
    const minuteFilter = minuteResidues || this.hourly ? undefined : minutes;
    const steps = modulus / gcd(modulus, interval);
    this.cycle = BigInt(steps) * this.step;

    // Jump to the next boundary that can change the selection. Store
    // cumulative ranks at the ends of nonempty runs. With a weekday
    // filter alone and INTERVAL=1 we only visit day boundaries.
    const stride = interval % modulus;
    let phase = start % modulus;
    let size = 0;
    const matches = this.hourly?.length ?? this.residues.length;
    for (let i = 0; i < steps && matches;) {
      const day = !weekdays || weekdays.includes(Math.floor(phase / DAY));
      const hour = !hours || hours.includes(Math.floor(phase / 3600) % 24);
      const minute = !minuteFilter || minuteFilter.includes(Math.floor(phase / 60) % 60);
      const unit = !day ? DAY : !hour ? 3600 : minuteFilter ? 60 : hours ? 3600 : DAY;
      const next = stride ? Math.min(steps, i + Math.ceil((unit - phase % unit) / stride)) : steps;
      if (day && hour && minute) {
        const first = this.residueRank(i);
        const length = this.residueRank(next) - first;
        if (length) {
          const skip = first - size;
          size += length;
          if (this.skipped.at(-1) === skip) this.ends[this.ends.length - 1] = size;
          else {
            this.skipped.push(skip);
            this.ends.push(size);
          }
        }
      }
      phase = (phase + (next - i) * stride) % modulus;
      i = next;
    }
    this.length = size;
  }

  // Rank after the residue filter, before the larger clock filters.
  private residueRank(steps: number): number {
    if (this.hourly) {
      return Math.floor(steps / this.period) * this.hourly.length + this.hourly.rankSteps(steps % this.period);
    }
    return Math.floor(steps / this.period) * this.residues.length + this.prefix[steps % this.period]!;
  }

  rankBefore(offset: bigint): number {
    return this.rankSteps(Number((offset + this.step - 1n) / this.step));
  }

  private rankSteps(steps: number): number {
    const raw = this.residueRank(steps);
    let lo = 0, hi = this.ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ends[mid]! + this.skipped[mid]! < raw) lo = mid + 1;
      else hi = mid;
    }
    if (lo === this.ends.length) return this.length;
    // In a skipped range the previous run already accounts for all hits.
    return Math.max(this.ends[lo - 1] ?? 0, raw - this.skipped[lo]!);
  }

  offsetAt(rank: number): bigint {
    return BigInt(this.stepAt(rank)) * this.step;
  }

  private stepAt(rank: number): number {
    let lo = 0, hi = this.ends.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rank < this.ends[mid]!) hi = mid;
      else lo = mid + 1;
    }
    const raw = rank + this.skipped[lo]!;
    if (this.hourly) {
      return Math.floor(raw / this.hourly.length) * this.period + this.hourly.stepAt(raw % this.hourly.length);
    }
    return Math.floor(raw / this.residues.length) * this.period + this.residues[raw % this.residues.length]!;
  }
}
