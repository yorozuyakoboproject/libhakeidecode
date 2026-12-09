import { SampleRing } from './sample-ring.js';
import { SharedRingWriter, type SharedRingState } from './shared-ring.js';
import {
  deviceChannelIndices,
  packedLogicSampleBytes,
  type AcquisitionChunk,
  type AnalogTiming,
  type DeviceConfiguration,
  type PackedLogicChunk,
} from '../libhakei/device.js';
import { createSampleChunk } from '../libhakei/index.js';
import { minSample, maxSample, sampleIndex, type SampleInput } from '../libhakei/sample-index.js';
import { channelWidthForProbes } from './data/channel-count.js';
import { AnalogSampleStore, type AnalogStore, type AnalogColumnView } from './data/analogStore.js';
import { TimedAnalogStore } from './data/timed-analogStore.js';
import type { ColumnView, GapSpan, MemoryReport, SampleStore } from './data/types.js';
import type { MemoryBudget } from './memory.js';
import type { StoreCaptureSource } from './worker-store-server.js';

const ceilDiv = (value: bigint, divisor: bigint): bigint =>
  value < 0n ? value / divisor : (value + divisor - 1n) / divisor;

export class RollingSampleStore implements SampleStore {
  readonly channelCount: number;
  readonly sampleBytes: 1 | 2 | 4;
  private readonly ring: SharedRingWriter | null;
  private timeline = 0n;
  private scratch = new Uint8Array(0);
  constructor(
    readonly capacity: bigint,
    readonly logicChannelCount: number,
    readonly samplerate: number,
    private readonly budget: MemoryBudget,
  ) {
    this.channelCount = channelWidthForProbes(Math.max(1, logicChannelCount));
    this.sampleBytes = logicChannelCount <= 8 ? 1 : logicChannelCount <= 16 ? 2 : 4;
    this.ring =
      logicChannelCount > 0
        ? new SharedRingWriter(Number(capacity), samplerate, this.sampleBytes, logicChannelCount, budget)
        : null;
  }
  get length(): bigint {
    return minSample(this.capacity, this.timeline);
  }
  addRingConsumer(port: MessagePort): void {
    this.ring?.addConsumer(port);
  }
  finish(state: Exclude<SharedRingState, 'open'>): void {
    this.ring?.finish(state);
  }
  get sampleOffset(): bigint {
    return this.timeline - this.length;
  }
  get totalSamples(): bigint {
    return this.timeline;
  }
  advance(length: bigint): void {
    if (length < this.timeline) throw new Error('Rolling timeline moved backwards');
    this.timeline = length;
  }
  append(chunk: Uint8Array): void {
    const width = Math.ceil(this.channelCount / 8);
    if (chunk.byteLength % width) throw new Error('Incomplete rolling digital sample');
    this.appendPacked({
      format: 'packed-logic',
      startSample: this.timeline,
      sampleRate: this.samplerate,
      channelCount: this.logicChannelCount,
      length: chunk.byteLength / width,
      encoding: width === 4 ? 'raw32' : width === 2 ? 'raw16' : 'raw8',
      data: chunk,
    });
  }
  appendPacked(chunk: PackedLogicChunk): void {
    const ring = this.ring;
    if (!ring) {
      this.timeline += BigInt(chunk.length);
      return;
    }
    const width = packedLogicSampleBytes(chunk);
    if (width === this.sampleBytes) {
      ring.appendBytes(chunk.data, chunk.length);
    } else {
      const needed = chunk.length * this.sampleBytes;
      if (this.scratch.byteLength < needed) this.scratch = new Uint8Array(needed);
      const out = this.scratch;
      const src = chunk.data;
      if (width === 3 && this.sampleBytes === 4) {
        for (let i = 0, s = 0, d = 0; i < chunk.length; i++, s += 3, d += 4) {
          out[d] = src[s]!;
          out[d + 1] = src[s + 1]!;
          out[d + 2] = src[s + 2]!;
          out[d + 3] = 0;
        }
      } else {
        for (let i = 0; i < chunk.length; i++) {
          const s = i * width;
          const d = i * this.sampleBytes;
          for (let b = 0; b < this.sampleBytes; b++) out[d + b] = b < width ? src[s + b]! : 0;
        }
      }
      ring.appendBytes(out, chunk.length);
    }
    this.timeline = ring.total;
  }
  appendChannels(channels: readonly ArrayLike<number>[]): void {
    const count = channels[0]?.length ?? 0;
    const ring = this.ring;
    if (!ring) {
      this.timeline += BigInt(count);
      return;
    }
    const width = this.sampleBytes;
    const needed = count * width;
    if (this.scratch.byteLength < needed) this.scratch = new Uint8Array(needed);
    const out = this.scratch.subarray(0, needed);
    out.fill(0);
    for (let channel = 0; channel < channels.length; channel++) {
      const src = channels[channel]!;
      const byte = channel >>> 3;
      const mask = 1 << (channel & 7);
      for (let i = 0; i < count; i++) if (src[i]) out[i * width + byte] |= mask;
    }
    ring.appendBytes(out, count);
    this.timeline = ring.total;
  }
  sampleAt(channel: number, index: SampleInput): number {
    if (!this.ring) return 0;
    return (this.ring.sampleAt(Number(sampleIndex(index))) >>> channel) & 1;
  }
  channelRange(channel: number, start: bigint, end: bigint): Uint8Array {
    if (!this.ring) return new Uint8Array(Math.max(0, Number(end - start)));
    return this.ring.channelRange(channel, Number(start), Number(end));
  }
  packRange(start: bigint, end: bigint, channels: number): Uint8Array {
    const width = Math.ceil(channels / 8);
    if (!this.ring) return new Uint8Array(Math.max(0, Number(end - start)) * width);
    return this.ring.copyPacked(Number(start), Number(end), width);
  }
  copyPacked(start: bigint, end: bigint, sampleBytes = this.sampleBytes): Uint8Array {
    if (!this.ring) return new Uint8Array(Math.max(0, Number(end - start)) * sampleBytes);
    return this.ring.copyPacked(Number(start), Number(end), sampleBytes);
  }
  query(channel: number, startInput: SampleInput, endInput: SampleInput, bins: number): ColumnView {
    const start = maxSample(0n, sampleIndex(startInput)),
      end = minSample(this.length, sampleIndex(endInput));
    const low = new Uint8Array(bins).fill(1),
      high = new Uint8Array(bins),
      edge = new Uint8Array(bins),
      packed = new Uint8Array(bins).fill(8);
    if (this.ring && end > start) {
      const startNum = Number(start),
        span = Number(end - start);
      for (let i = 0; i < bins; i++) {
        const a = startNum + Math.floor((span * i) / bins);
        const b = Math.min(Number(end), Math.max(a + 1, startNum + Math.floor((span * (i + 1)) / bins)));
        let lo = 1,
          hi = 0,
          ed = 0;
        let prev = a > 0 ? this.sampleAt(channel, a - 1) : this.sampleAt(channel, a);
        for (let s = a; s < b; s++) {
          const level = this.sampleAt(channel, s);
          if (level) hi = 1;
          else lo = 0;
          if (level !== prev) ed = 1;
          prev = level;
        }
        low[i] = lo;
        high[i] = hi;
        edge[i] = ed;
        packed[i] = hi | (lo << 1) | (ed << 2);
      }
    }
    return { channel, startSample: start, endSample: end, bins, low, high, edge, packed };
  }
  edges(channel: number, start: SampleInput, end: SampleInput): bigint[] {
    const edges: bigint[] = [];
    if (!this.ring) return edges;
    const last = Number(minSample(this.length, sampleIndex(end)));
    const first = Number(maxSample(1n, sampleIndex(start)));
    if (first >= last) return edges;
    let prev = this.sampleAt(channel, first - 1);
    for (let i = first; i < last; i++) {
      const level = this.sampleAt(channel, i);
      if (level !== prev) {
        edges.push(BigInt(i));
        prev = level;
      }
    }
    return edges;
  }
  noteGap(_start: SampleInput, _end: SampleInput): void {
    throw new Error('Rolling samples must be contiguous');
  }
  gaps(): GapSpan[] {
    return [];
  }
  memory(): MemoryReport {
    const baseBytes = this.ring?.memory() ?? 0;
    return { baseBytes, pyramidBytes: 0, totalBytes: baseBytes, overhead: 0, slackBytes: 0 };
  }
  snapshot(): RollingSampleStore {
    const len = this.length;
    const store = new RollingSampleStore(maxSample(1n, len), this.logicChannelCount, this.samplerate, this.budget);
    try {
      if (this.ring && len > 0n) {
        const chunk = 1_048_576;
        const total = Number(len);
        for (let offset = 0; offset < total; offset += chunk) {
          const end = Math.min(total, offset + chunk);
          const packed = this.ring.copyPacked(offset, end, this.sampleBytes);
          store.ring!.appendBytes(packed, end - offset);
        }
      }
      store.timeline = len;
      return store;
    } catch (error) {
      store.dispose();
      throw error;
    }
  }
  dispose(): void {
    this.ring?.dispose();
    this.scratch = new Uint8Array(0);
  }
}

class RollingAnalogStore implements AnalogStore {
  readonly ring: SampleRing;
  private statsCache: { revision: number; start: bigint; length: bigint; stats: [number, number, number] } | null =
    null;
  constructor(
    readonly samplerate: number,
    capacity: number,
    budget: MemoryBudget,
    private readonly bounds: () => [bigint, bigint],
  ) {
    this.ring = new SampleRing(capacity, false, budget);
  }
  get start(): bigint {
    return maxSample(this.ring.offset, minSample(this.ring.total, this.bounds()[0]));
  }
  get length(): bigint {
    return maxSample(0n, minSample(this.ring.total, this.bounds()[1]) - this.start);
  }
  private aggregate(start = 0n, end = this.length): [number, number, number] {
    const offset = this.start - this.ring.offset;
    return this.ring.aggregate(Number(offset + start), Number(offset + end));
  }
  private fullStats(): [number, number, number] {
    const start = this.start;
    const length = this.length;
    if (
      this.statsCache &&
      this.statsCache.revision === this.ring.revision &&
      this.statsCache.start === start &&
      this.statsCache.length === length
    )
      return this.statsCache.stats;
    const stats = this.aggregate(0n, length);
    this.statsCache = { revision: this.ring.revision, start, length, stats };
    return stats;
  }
  get range() {
    if (!this.length) return null;
    const [min, max] = this.fullStats();
    return { min: min!, max: max! };
  }
  get mean(): number | null {
    return this.length ? this.fullStats()[2] / Number(this.length) : null;
  }
  append(values: ArrayLike<number>): void {
    this.ring.append(values);
  }
  sampleAt(index: SampleInput): number {
    return this.ring.at(Number(this.start - this.ring.offset + sampleIndex(index)));
  }
  query(startInput: SampleInput, endInput: SampleInput, bins: number): AnalogColumnView {
    const start = sampleIndex(startInput),
      end = minSample(this.length, sampleIndex(endInput)),
      low = new Float32Array(bins),
      high = new Float32Array(bins);
    for (let i = 0; i < bins; i++) {
      const a = start + ((end - start) * BigInt(i)) / BigInt(bins),
        b = minSample(end, maxSample(a + 1n, start + ((end - start) * BigInt(i + 1)) / BigInt(bins)));
      const stats = this.aggregate(a, b);
      low[i] = stats[0];
      high[i] = stats[1];
    }
    return { startSample: start, endSample: end, bins, low, high };
  }
  copyRange(start = 0n, end = this.length): Float32Array {
    return this.ring.copy(
      Number(this.start - this.ring.offset + start),
      Number(this.start - this.ring.offset + end),
    ) as Float32Array;
  }
  memory(): { totalBytes: number } {
    return { totalBytes: this.ring.memory() };
  }
  dispose(): void {
    this.statsCache = null;
    this.ring.dispose();
  }
}

type AnalogStream = {
  native: RollingAnalogStore;
  timing: AnalogTiming;
  adjusted: { firstTick: bigint };
  firstTick: bigint;
  store: AnalogStore;
};

export class RollingCapture {
  readonly store: RollingSampleStore;
  readonly labels: readonly string[];
  readonly logicChannelCount: number;
  readonly analogChannels: { name: string; store: AnalogStore }[];
  private readonly streams = new Map<number, AnalogStream>();
  private sourceOffset = 0n;
  constructor(
    private readonly config: DeviceConfiguration,
    private readonly budget: MemoryBudget,
    private readonly sourceLimit: bigint,
    private readonly channelArrays: boolean,
  ) {
    this.logicChannelCount = config.logicChannels;
    this.labels = deviceChannelIndices(config, 'logic').map((index) => `D${index}`);
    this.store = new RollingSampleStore(BigInt(config.sampleCount), config.logicChannels, config.sampleRate, budget);
    this.analogChannels = deviceChannelIndices(config, 'analog').map((index) => ({
      name: `A${index}`,
      store: new AnalogSampleStore(config.sampleRate, budget),
    }));
  }
  nextSource(): void {
    if (this.store.totalSamples === this.sourceOffset) throw new Error('Device returned no samples');
    this.sourceOffset = this.store.totalSamples;
    for (const stream of this.streams.values()) stream.native.dispose();
    this.streams.clear();
    for (const channel of this.analogChannels)
      channel.store = new AnalogSampleStore(this.config.sampleRate, this.budget);
  }
  append(input: AcquisitionChunk): void {
    if (!('format' in input)) {
      const sample = createSampleChunk(input);
      if (
        sample.sampleRate !== this.config.sampleRate ||
        sample.startSample + this.sourceOffset !== this.store.totalSamples ||
        Object.keys(sample.channels).join('\0') !== this.labels.join('\0')
      )
        throw new Error('Rolling digital stream changed');
      if (this.logicChannelCount) this.store.appendChannels(this.labels.map((id) => sample.channels[id]!));
      else this.store.advance(this.sourceOffset + sample.endSample);
      const analogIds = deviceChannelIndices(this.config, 'analog');
      const analogIdsInChunk = Object.keys(sample.analogChannels);
      if (
        (this.channelArrays || analogIdsInChunk.length) &&
        analogIdsInChunk.join('\0') !== analogIds.map((index) => `A${index}`).join('\0')
      )
        throw new Error('Rolling analog layout changed');
      for (const channel of analogIdsInChunk.length ? analogIds : [])
        this.appendAnalog(channel, sample.startSample, sample.analogChannels[`A${channel}`]!, {
          direct: true,
          clockHz: sample.sampleRate,
          periodTicks: 1n,
          firstTick: 0n,
          uncertaintyTicks: 0,
          bits: 12,
          referenceMv: 0,
        });
      return;
    }
    if (input.format === 'packed-logic') {
      if (
        input.channelCount !== this.logicChannelCount ||
        input.sampleRate !== this.config.sampleRate ||
        input.startSample + this.sourceOffset !== this.store.totalSamples ||
        input.data.length < input.length * packedLogicSampleBytes(input)
      )
        throw new Error('Rolling digital stream changed');
      this.store.appendPacked(input);
      return;
    }
    if (input.format === 'timeline') {
      if (this.logicChannelCount && input.length + this.sourceOffset !== this.store.totalSamples)
        throw new Error('Incomplete rolling digital stream');
      this.store.advance(maxSample(this.store.totalSamples, this.sourceOffset + input.length));
      return;
    }
    this.appendAnalog(input.channel, input.startSample, input.data, input.timing);
  }
  private appendAnalog(channel: number, start: bigint, values: ArrayLike<number>, timing: AnalogTiming): void {
    const index = deviceChannelIndices(this.config, 'analog').indexOf(channel);
    if (index < 0) throw new Error('Unexpected rolling analog channel');
    let stream = this.streams.get(channel);
    if (!stream) {
      const clock = BigInt(timing.clockHz),
        rate = BigInt(this.config.sampleRate),
        period = timing.periodTicks,
        firstTick = timing.firstTick + (this.sourceOffset * clock) / rate,
        adjusted = { ...timing },
        capacity = Number(ceilDiv(BigInt(this.config.sampleCount) * clock, rate * period) + 2n);
      const native = new RollingAnalogStore(timing.clockHz / Number(period), capacity, this.budget, () => {
        const begin = (this.store.sampleOffset * clock) / rate - firstTick,
          end = ((this.store.sampleOffset + this.store.length) * clock) / rate - firstTick;
        return [maxSample(0n, ceilDiv(begin, period)), maxSample(0n, ceilDiv(end, period))];
      });
      const store = timing.direct
        ? native
        : new TimedAnalogStore(native, adjusted, this.config.sampleRate, BigInt(this.config.sampleCount));
      stream = { native, timing: { ...timing }, adjusted, firstTick, store };
      this.streams.set(channel, stream);
      this.analogChannels[index]!.store = store;
    }
    if (
      start !== stream.native.ring.total ||
      Object.entries(timing).some(([key, value]) => stream!.timing[key as keyof AnalogTiming] !== value)
    )
      throw new Error('Rolling analog timing or continuity changed');
    stream.native.append(values);
    if (!this.logicChannelCount) {
      const end = stream.firstTick + stream.native.ring.total * timing.periodTicks;
      this.store.advance(
        maxSample(
          this.store.totalSamples,
          minSample(
            this.sourceOffset + this.sourceLimit,
            ceilDiv(end * BigInt(this.config.sampleRate), BigInt(timing.clockHz)),
          ),
        ),
      );
    }
  }
  source(): StoreCaptureSource {
    for (const stream of this.streams.values())
      stream.adjusted.firstTick =
        stream.firstTick +
        stream.native.start * stream.timing.periodTicks -
        (this.store.sampleOffset * BigInt(stream.timing.clockHz)) / BigInt(this.config.sampleRate);
    return {
      store: this.store,
      labels: this.labels,
      logicChannelCount: this.logicChannelCount,
      analogChannels: this.analogChannels,
      sampleOffset: this.store.sampleOffset,
      snapshot: (analog) => this.snapshot(analog),
    };
  }
  private snapshot(analog = false): StoreCaptureSource {
    const store = this.store.snapshot(),
      channels: { name: string; store: AnalogStore }[] = [],
      releases: (() => void)[] = [() => store.dispose()];
    try {
      if (analog)
        for (const [index, channel] of deviceChannelIndices(this.config, 'analog').entries()) {
          const stream = this.streams.get(channel);
          if (!stream) continue;
          const native = new AnalogSampleStore(stream.native.samplerate, this.budget);
          releases.push(() => native.dispose());
          native.append(stream.native.copyRange());
          channels.push({
            name: this.analogChannels[index]!.name,
            store: stream.timing.direct
              ? native
              : new TimedAnalogStore(
                  native,
                  { ...stream.timing, firstTick: stream.adjusted.firstTick },
                  this.config.sampleRate,
                  store.length,
                ),
          });
        }
      return {
        store,
        labels: this.labels,
        logicChannelCount: this.logicChannelCount,
        analogChannels: channels,
        dispose: () => {
          for (const release of releases) release();
        },
      };
    } catch (error) {
      for (const release of releases) release();
      throw error;
    }
  }
}
