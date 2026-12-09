import type { MemoryBudget } from './memory.js';

const PAGE_SAMPLES = 65536;
const GROUP_SAMPLES = 256;
const FANOUT = 16;

type Level = { step: number; count: number; offset: number };
type Page = { values: Float32Array; summary: Float64Array; levels: Level[] };

function summaryLevels(size: number): Level[] {
  const levels: Level[] = [];
  let step = GROUP_SAMPLES,
    count = Math.ceil(size / step),
    offset = 0;
  while (true) {
    levels.push({ step, count, offset });
    if (count === 1) return levels;
    offset += count * 3;
    step *= FANOUT;
    count = Math.ceil(count / FANOUT);
  }
}

export class SampleRing {
  readonly pageSamples = PAGE_SAMPLES;
  private readonly pages = new Map<number, Page>();
  private allocatedBytes = 0;
  private cursor = 0;
  length = 0;
  total = 0n;
  revision = 0;

  constructor(
    readonly capacity: number,
    _digital: boolean,
    private readonly budget?: MemoryBudget,
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid rolling window capacity');
  }

  get offset(): bigint {
    return this.total - BigInt(this.length);
  }

  append(values: ArrayLike<number>): void {
    const count = values.length;
    const pageSamples = this.pageSamples;
    let offset = Math.max(0, count - this.capacity);
    this.cursor = (this.cursor + offset) % this.capacity;
    while (offset < count) {
      const index = Math.floor(this.cursor / pageSamples),
        local = this.cursor % pageSamples;
      let page = this.pages.get(index);
      if (!page) {
        page = this.allocate(Math.min(pageSamples, this.capacity - index * pageSamples));
        this.pages.set(index, page);
      }
      const take = Math.min(count - offset, page.values.length - local);
      if (values instanceof Float32Array) page.values.set(values.subarray(offset, offset + take), local);
      else for (let i = 0; i < take; i++) page.values[local + i] = values[offset + i]!;

      const firstGroup = Math.floor(local / GROUP_SAMPLES),
        afterGroup = Math.ceil((local + take) / GROUP_SAMPLES);
      const pageVals = page.values;
      const summary = page.summary;
      for (let group = firstGroup; group < afterGroup; group++) {
        let low = Infinity,
          high = -Infinity,
          sum = 0;
        const end = Math.min(pageVals.length, (group + 1) * GROUP_SAMPLES);
        for (let i = group * GROUP_SAMPLES; i < end; i++) {
          const value = pageVals[i]!;
          if (value < low) low = value;
          if (value > high) high = value;
          sum += value;
        }
        const summaryOffset = group * 3;
        summary[summaryOffset] = low;
        summary[summaryOffset + 1] = high;
        summary[summaryOffset + 2] = sum;
      }

      let first = firstGroup,
        after = afterGroup;
      for (let level = 1; level < page.levels.length; level++) {
        first = Math.floor(first / FANOUT);
        after = Math.ceil(after / FANOUT);
        const previous = page.levels[level - 1]!,
          current = page.levels[level]!;
        for (let group = first; group < after; group++) {
          let low = Infinity,
            high = -Infinity,
            sum = 0;
          const childEnd = Math.min(previous.count, (group + 1) * FANOUT);
          for (let child = group * FANOUT; child < childEnd; child++) {
            const childOffset = previous.offset + child * 3;
            const cLow = summary[childOffset]!;
            const cHigh = summary[childOffset + 1]!;
            if (cLow < low) low = cLow;
            if (cHigh > high) high = cHigh;
            sum += summary[childOffset + 2]!;
          }
          const targetOffset = current.offset + group * 3;
          summary[targetOffset] = low;
          summary[targetOffset + 1] = high;
          summary[targetOffset + 2] = sum;
        }
      }

      this.cursor = (this.cursor + take) % this.capacity;
      offset += take;
    }
    this.total += BigInt(count);
    this.length = Math.min(this.capacity, this.length + count);
    this.revision++;
  }

  private position(index: number): number {
    const position = this.cursor - this.length + index;
    return position < 0 ? position + this.capacity : position;
  }

  at(index: number): number {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.length)
      throw new RangeError('Sample outside rolling window');
    const position = this.position(index);
    return this.pages.get(Math.floor(position / this.pageSamples))!.values[position % this.pageSamples]!;
  }

  aggregate(start: number, end: number): [number, number, number] {
    if (start < 0 || end > this.length || start >= end) throw new RangeError('Invalid rolling sample range');
    const pageSamples = this.pageSamples;
    let low = Infinity,
      high = -Infinity,
      sum = 0;
    for (let index = start; index < end;) {
      const position = this.position(index),
        page = this.pages.get(Math.floor(position / pageSamples))!,
        local = position % pageSamples;
      let a = Infinity,
        b = -Infinity,
        total = 0,
        take = 0;
      for (let level = page.levels.length - 1; level >= 0; level--) {
        const summary = page.levels[level]!,
          count = Math.min(summary.step, page.values.length - local);
        if (local % summary.step === 0 && end - index >= count) {
          const offset = summary.offset + Math.floor(local / summary.step) * 3;
          a = page.summary[offset]!;
          b = page.summary[offset + 1]!;
          total = page.summary[offset + 2]!;
          take = count;
          break;
        }
      }
      if (!take) {
        take = Math.min(end - index, page.values.length - local, GROUP_SAMPLES - (local % GROUP_SAMPLES));
        for (let i = 0; i < take; i++) {
          const value = page.values[local + i]!;
          if (value < a) a = value;
          if (value > b) b = value;
          total += value;
        }
      }
      if (a < low) low = a;
      if (b > high) high = b;
      sum += total;
      index += take;
    }
    return [low, high, sum];
  }

  copy(start = 0, end = this.length): Float32Array {
    const count = end - start;
    const output = new Float32Array(count);
    const pageSamples = this.pageSamples;
    for (let index = start; index < end;) {
      const position = this.position(index),
        page = this.pages.get(Math.floor(position / pageSamples))!,
        local = position % pageSamples,
        take = Math.min(end - index, page.values.length - local);
      output.set(page.values.subarray(local, local + take), index - start);
      index += take;
    }
    return output;
  }

  memory(): number {
    return this.allocatedBytes;
  }

  dispose(): void {
    for (const page of this.pages.values()) {
      this.budget?.release(page.values.buffer);
      this.budget?.release(page.summary.buffer);
    }
    this.pages.clear();
    this.allocatedBytes = 0;
    this.length = this.cursor = 0;
    this.total = 0n;
  }

  private allocate(size: number): Page {
    if (!this.budget) throw new Error('Read-only sample ring');
    const values = this.budget.allocate(size * 4, 'rolling samples'),
      levels = summaryLevels(size);
    try {
      const last = levels.at(-1)!;
      const summaryElements = last.offset + last.count * 3;
      const summary = new Float64Array(this.budget.allocate(summaryElements * 8, 'rolling summary'));
      const typedValues = new Float32Array(values);
      this.allocatedBytes += typedValues.byteLength + summary.byteLength;
      return { values: typedValues, summary, levels };
    } catch (error) {
      this.budget.release(values);
      throw error;
    }
  }
}
