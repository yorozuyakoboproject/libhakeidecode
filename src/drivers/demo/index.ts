import { encoderIds, loadSignalEncoder } from '../../generated/encoders.js';
import {
  deviceChannelIndices,
  validateDeviceConfiguration,
  validateNumericValue,
  type AnalogStreamChunk,
  type DeviceConfiguration,
  type ManagedSampleSourceContext,
  type MultiRateDevice,
  type PackedLogicChunk,
  type TimelineChunk,
} from '../../libhakei/device.js';
import { minSample, sampleIndex } from '../../libhakei/sample-index.js';
import { materializeLogicWindow } from '../../libhakeidecode/signal.js';
import type { RoundtripCase } from '../../build/roundtrip.js';
import type { SignalWindow } from '../../libhakeidecode/types.js';
import { DEMO_DEVICE_DESCRIPTOR } from './descriptor.js';
import {
  fillAnalogSamples,
  parseDemoSignals,
  type DemoAnalogSignal,
  type DemoEncoderSignal,
  type DemoSignal,
} from './signal.js';

export { DEMO_DEVICE_DESCRIPTOR } from './descriptor.js';
export {
  DEMO_ANALOG_PATTERNS,
  DEFAULT_DEMO_SIGNALS,
  defaultDemoSignals,
  parseDemoSignals,
  type DemoAnalogPattern,
  type DemoAnalogSignal,
  type DemoEncoderSignal,
  type DemoSignal,
} from './signal.js';

export interface DemoDriverOptions {
  readonly sampleRate: number;
  readonly analogSampleRate: number;
  readonly length: bigint;
  readonly chunkSamples?: number;
  readonly logicChannels: readonly number[];
  readonly analogChannels: readonly number[];
  readonly signals: readonly DemoSignal[];
}

type DemoAcquisitionChunk = PackedLogicChunk | AnalogStreamChunk | TimelineChunk;

const ANALOG_TIMING = {
  direct: true as const,
  clockHz: 1,
  periodTicks: 1n,
  firstTick: 0n,
  uncertaintyTicks: 0,
  bits: 12 as const,
  referenceMv: 4_095,
};

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

function logicSampleBytes(channelCount: number): 1 | 2 | 3 | 4 {
  if (!Number.isSafeInteger(channelCount) || channelCount < 1 || channelCount > 32)
    throw new RangeError('Demo logic channel count must be a positive integer up to 32');
  return Math.ceil(channelCount / 8) as 1 | 2 | 3 | 4;
}

function uniqueChannels(values: readonly number[], maximum: number, name: string): readonly number[] {
  if (
    values.some(
      (value, index) =>
        !Number.isInteger(value) || value < 0 || value >= maximum || (index && value <= values[index - 1]!),
    ) ||
    new Set(values).size !== values.length
  )
    throw new RangeError(`Invalid ${name} channel selection`);
  return values;
}

function checkedOptions(options: DemoDriverOptions): Required<DemoDriverOptions> {
  const sampleRate = validateNumericValue(
    DEMO_DEVICE_DESCRIPTOR.capabilities.sampleRate,
    options.sampleRate,
    'sampleRate',
  );
  const analogSampleRate = validateNumericValue(
    DEMO_DEVICE_DESCRIPTOR.capabilities.analogSampleRate,
    options.analogSampleRate,
    'analogSampleRate',
  );
  const length = sampleIndex(options.length, 'length');
  validateNumericValue(DEMO_DEVICE_DESCRIPTOR.capabilities.sampleCount, length, 'length');
  return {
    sampleRate,
    analogSampleRate,
    length,
    chunkSamples: positiveInteger(options.chunkSamples ?? 65_536, 'chunkSamples'),
    logicChannels: uniqueChannels(options.logicChannels, 32, 'logic'),
    analogChannels: uniqueChannels(options.analogChannels, 4, 'analog'),
    signals: options.signals,
  };
}

function encoderConfig(
  source: RoundtripCase<unknown>,
  signal: DemoEncoderSignal,
  sampleRate: number,
): RoundtripCase<unknown> {
  const channels = Object.fromEntries(Object.keys(source.channels).map((key, index) => [key, index]));
  return {
    ...source,
    sampleRate,
    startSample: 0n,
    channels,
    options: { ...source.options, ...signal.options },
    chunkSamples: [1_048_576],
    minimumPayloadBits: 0,
  };
}

function collectWindows(windows: readonly SignalWindow[], sampleRate: number): number {
  let end = 0;
  for (const window of windows) {
    if (window.sampleRate !== sampleRate) throw new Error('Signal encoder changed the requested sample rate');
    if (window.startSample < 0n || window.endSample < window.startSample)
      throw new Error('Signal encoder returned an invalid sample range');
    end = Math.max(end, Number(window.endSample));
  }
  return end;
}

const MAX_PREPACK_BYTES = 4_194_304;
const MIN_TILED_BYTES = 65_536;
const patternCache = new Map<string, Map<number, Uint8Array>>();
const packedPatternCache = new Map<string, { data: Uint8Array; samples: number } | null>();

function gcd(a: number, b: number): number {
  let x = a,
    y = b;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcmBounded(lengths: readonly number[], limit: number): number | null {
  let acc = 1;
  for (const len of lengths) {
    if (len <= 0) return null;
    const next = (acc / gcd(acc, len)) * len;
    if (!Number.isSafeInteger(next) || next > limit) return null;
    acc = next;
  }
  return acc;
}

function buildPackedPattern(
  logicChannels: readonly number[],
  patterns: Map<number, Uint8Array>,
  sampleBytes: 1 | 2 | 3 | 4,
  cacheKey: string,
  maxSamplesLimit?: number,
): { data: Uint8Array; samples: number } | null {
  const cached = packedPatternCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const active: Array<{ index: number; pattern: Uint8Array }> = [];
  for (const [index, physical] of logicChannels.entries()) {
    const pattern = patterns.get(physical);
    if (pattern && pattern.length > 0) active.push({ index, pattern });
  }
  const storeCache = (value: { data: Uint8Array; samples: number } | null) => {
    packedPatternCache.set(cacheKey, value);
    if (packedPatternCache.size > 16) packedPatternCache.delete(packedPatternCache.keys().next().value!);
    return value;
  };
  if (!active.length) {
    const samples = Math.floor(MIN_TILED_BYTES / sampleBytes);
    return storeCache({ data: new Uint8Array(samples * sampleBytes), samples });
  }
  const budgetSamples = Math.floor(MAX_PREPACK_BYTES / sampleBytes);
  const sampleLimit =
    maxSamplesLimit !== undefined && maxSamplesLimit > 0 ? Math.min(budgetSamples, maxSamplesLimit) : budgetSamples;
  const baseSamples = lcmBounded(
    active.map((entry) => entry.pattern.length),
    sampleLimit,
  );
  if (baseSamples === null) return storeCache(null);
  const baseBytes = baseSamples * sampleBytes;
  const repeats = baseBytes < MIN_TILED_BYTES ? Math.ceil(MIN_TILED_BYTES / baseBytes) : 1;
  const totalSamples = baseSamples * repeats;
  const packed = new Uint8Array(totalSamples * sampleBytes);
  for (const { index, pattern } of active) {
    const byte = index >>> 3,
      mask = 1 << (index & 7),
      plen = pattern.length;
    if (sampleBytes === 1) {
      for (let off = 0; off < baseSamples; off += plen) {
        for (let i = 0; i < plen; i++) if (pattern[i]) packed[off + i]! |= mask;
      }
    } else {
      for (let off = 0; off < baseSamples; off += plen) {
        for (let i = 0; i < plen; i++) if (pattern[i]) packed[(off + i) * sampleBytes + byte]! |= mask;
      }
    }
  }
  if (repeats > 1) {
    const firstTile = packed.subarray(0, baseBytes);
    for (let r = 1; r < repeats; r++) packed.set(firstTile, r * baseBytes);
  }
  return storeCache({ data: packed, samples: totalSamples });
}

function copyPackedPattern(
  target: Uint8Array,
  packed: Uint8Array,
  patternSamples: number,
  startSample: bigint,
  sampleBytes: number,
): void {
  const startOffsetSamples = Number(startSample % BigInt(patternSamples));
  const startByte = startOffsetSamples * sampleBytes;
  const totalBytes = target.length;
  const packedBytes = packed.length;
  const first = Math.min(totalBytes, packedBytes - startByte);
  target.set(packed.subarray(startByte, startByte + first), 0);
  let copied = first;
  while (copied < totalBytes) {
    const count = Math.min(packedBytes, totalBytes - copied);
    target.set(packed.subarray(0, count), copied);
    copied += count;
  }
}

function waitForPace(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function encoderPatterns(signal: DemoEncoderSignal, sampleRate: number): Promise<Map<number, Uint8Array>> {
  const cacheKey = `${signal.decoder}|${signal.caseName}|${sampleRate}|${JSON.stringify(signal.options)}|${JSON.stringify(signal.mapping)}`;
  const cached = patternCache.get(cacheKey);
  if (cached) return cached;
  const module = await loadSignalEncoder(signal.decoder);
  const source = [...module.cases({ minimumPayloadBits: 0 })].find(
    (item) => item.kind === 'boundary' && item.name === signal.caseName,
  );
  if (!source) throw new Error(`Unknown encoder case: ${signal.decoder}/${signal.caseName}`);
  const config = encoderConfig(source, signal, sampleRate);
  const windows: SignalWindow[] = [];
  const encoder = module.createEncoder(config);
  for (const block of source.generate()) windows.push(...encoder.push(block.data));
  windows.push(...encoder.finish());
  const length = collectWindows(windows, sampleRate);
  if (!length) throw new Error(`Encoder case produced no samples: ${signal.decoder}/${signal.caseName}`);
  const patterns = new Map<number, Uint8Array>();
  const singleFull = windows.length === 1 && windows[0]!.startSample === 0n && Number(windows[0]!.endSample) === length;
  for (const local of Object.keys(source.channels)) {
    const physical = signal.mapping[local];
    if (physical === undefined) continue;
    if (singleFull) {
      const channel = windows[0]!.channel(local);
      if (!channel) continue;
      const mat = materializeLogicWindow(channel);
      patterns.set(physical, mat instanceof Uint8Array ? mat : Uint8Array.from(mat));
      continue;
    }
    const output = new Uint8Array(length);
    for (const window of windows) {
      const channel = window.channel(local);
      if (!channel) continue;
      output.set(materializeLogicWindow(channel), Number(window.startSample));
    }
    patterns.set(physical, output);
  }
  if (!patterns.size) throw new Error(`Encoder case does not drive its mapped channels: ${signal.decoder}`);
  patternCache.set(cacheKey, patterns);
  if (patternCache.size > 16) patternCache.delete(patternCache.keys().next().value!);
  return patterns;
}

function analogSampleCount(length: bigint, analogSampleRate: number, sampleRate: number): bigint {
  return (length * BigInt(analogSampleRate)) / BigInt(sampleRate);
}

export class DemoDevice implements MultiRateDevice {
  readonly layout = 'multi-rate';
  readonly descriptor = DEMO_DEVICE_DESCRIPTOR;
  getCapabilities(_configuration: DeviceConfiguration) {
    return this.descriptor.capabilities;
  }
  getAcquisitionDescription(configuration: DeviceConfiguration) {
    return {
      layout: configuration.analogChannels ? ('multi-rate' as const) : ('packed-logic' as const),
      logicSampleBytes: configuration.logicChannels ? logicSampleBytes(configuration.logicChannels) : (1 as const),
      analogSampleBytes: 4 as const,
      chunkSamples: 1_048_576,
    };
  }
  createMultiRateSource(
    configuration: DeviceConfiguration,
    context: ManagedSampleSourceContext,
  ): AsyncIterable<DemoAcquisitionChunk> {
    validateDeviceConfiguration(this, configuration);
    return new DemoDriver(
      {
        sampleRate: configuration.sampleRate,
        analogSampleRate: configuration.analogSampleRate ?? configuration.sampleRate,
        length: sampleIndex(configuration.sampleCount),
        chunkSamples: context.chunkSamples,
        logicChannels: deviceChannelIndices(configuration, 'logic'),
        analogChannels: deviceChannelIndices(configuration, 'analog'),
        signals: parseDemoSignals(
          String(configuration.options.signals ?? '[]'),
          deviceChannelIndices(configuration, 'logic'),
          deviceChannelIndices(configuration, 'analog'),
          encoderIds,
        ),
      },
      context,
    );
  }
  async *createPackedSource(
    configuration: DeviceConfiguration,
    context: ManagedSampleSourceContext,
  ): AsyncGenerator<PackedLogicChunk> {
    const channels = deviceChannelIndices(configuration, 'logic');
    for await (const chunk of this.createMultiRateSource(configuration, context)) {
      if (chunk.format === 'packed-logic' && chunk.channelCount === channels.length) yield chunk;
    }
  }
}

export class DemoDriver implements AsyncIterable<DemoAcquisitionChunk> {
  static readonly descriptor = DEMO_DEVICE_DESCRIPTOR;
  readonly options: Required<DemoDriverOptions>;
  constructor(
    options: DemoDriverOptions,
    private readonly context: ManagedSampleSourceContext,
  ) {
    this.options = checkedOptions(options);
  }
  private async digitalPatterns(): Promise<Map<number, Uint8Array>> {
    const patterns = new Map<number, Uint8Array>();
    for (const signal of this.options.signals) {
      if (signal.kind !== 'encoder') continue;
      for (const [channel, values] of await encoderPatterns(signal, this.options.sampleRate))
        patterns.set(channel, values);
    }
    return patterns;
  }
  private analogSignals(): Map<number, DemoAnalogSignal> {
    return new Map(
      this.options.signals.flatMap((signal) => (signal.kind === 'analog' ? [[signal.channel, signal]] : [])),
    );
  }
  private async *analogChunks(
    startSample: bigint,
    endSample: bigint,
    signals: Map<number, DemoAnalogSignal>,
    pace = false,
  ): AsyncGenerator<AnalogStreamChunk> {
    const { analogSampleRate, analogChannels, chunkSamples } = this.options;
    const stepSamples = pace ? Math.max(1, Math.min(chunkSamples, Math.round(analogSampleRate * 0.02))) : chunkSamples;
    let paceOrigin = performance.now();
    let pacedSamples = 0;
    for (let start = startSample; start < endSample; start += BigInt(stepSamples)) {
      this.context.signal?.throwIfAborted();
      const count = Number(minSample(BigInt(stepSamples), endSample - start));
      for (const physical of analogChannels) {
        const buffer = await this.context.acquireBuffer();
        const data = new Float32Array(buffer, 0, count);
        const signal = signals.get(physical);
        if (signal) fillAnalogSamples(data, signal, Number(start), analogSampleRate);
        else data.fill(0);
        yield {
          format: 'analog',
          channel: physical,
          startSample: start,
          timing: { ...ANALOG_TIMING, clockHz: analogSampleRate },
          data,
        };
      }
      if (pace) {
        pacedSamples += count;
        const targetMs = (pacedSamples * 1000) / analogSampleRate;
        const elapsed = performance.now() - paceOrigin;
        if (elapsed - targetMs > 200) {
          paceOrigin = performance.now();
          pacedSamples = 0;
        } else if (targetMs - elapsed >= 4) {
          await waitForPace(targetMs - elapsed, this.context.signal);
        }
      }
    }
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<DemoAcquisitionChunk> {
    const { sampleRate, analogSampleRate, length, chunkSamples, logicChannels, analogChannels } = this.options;
    const patterns = await this.digitalPatterns();
    const analogSignals = this.analogSignals();
    const analogLength = analogSampleCount(length, analogSampleRate, sampleRate);
    const continuous = this.context.mode === 'continuous';
    const stepSamples = continuous ? Math.max(1, Math.min(chunkSamples, Math.round(sampleRate * 0.016))) : chunkSamples;
    if (logicChannels.length) {
      const sampleBytes = logicSampleBytes(logicChannels.length),
        encoding =
          sampleBytes === 1
            ? ('raw8' as const)
            : sampleBytes === 2
              ? ('raw16' as const)
              : sampleBytes === 3
                ? ('raw24' as const)
                : ('raw32' as const);
      const maxSamplesLimit = continuous || length > BigInt(MAX_PREPACK_BYTES) ? undefined : Number(length);
      const packedKey = `${logicChannels.join(',')}|${sampleBytes}|${sampleRate}|${maxSamplesLimit ?? 'inf'}|${JSON.stringify(
        this.options.signals.filter((s) => s.kind === 'encoder'),
      )}`;
      const prepacked = buildPackedPattern(logicChannels, patterns, sampleBytes, packedKey, maxSamplesLimit);
      let paceOrigin = performance.now();
      let pacedSamples = 0;
      let firstChunk = true;
      for (let start = 0n; start < length;) {
        this.context.signal?.throwIfAborted();
        const chunkCap = firstChunk && continuous ? Math.min(stepSamples, 16_384) : stepSamples;
        firstChunk = false;
        const count = Number(minSample(BigInt(chunkCap), length - start));
        const buffer = await this.context.acquireBuffer();
        const data = new Uint8Array(buffer, 0, count * sampleBytes);
        if (prepacked) {
          copyPackedPattern(data, prepacked.data, prepacked.samples, start, sampleBytes);
        } else {
          data.fill(0);
          for (const [index, physical] of logicChannels.entries()) {
            const pattern = patterns.get(physical);
            if (!pattern || !pattern.length) continue;
            const byte = index >>> 3,
              mask = 1 << (index & 7),
              plen = pattern.length;
            let pOff = Number(start % BigInt(plen));
            let written = 0;
            while (written < count) {
              const span = Math.min(count - written, plen - pOff);
              if (sampleBytes === 1) {
                for (let i = 0; i < span; i++) if (pattern[pOff + i]) data[written + i]! |= mask;
              } else {
                for (let i = 0; i < span; i++) if (pattern[pOff + i]) data[(written + i) * sampleBytes + byte]! |= mask;
              }
              written += span;
              pOff = 0;
            }
          }
        }
        yield {
          format: 'packed-logic',
          startSample: start,
          sampleRate,
          channelCount: logicChannels.length,
          length: count,
          encoding,
          data,
        };
        if (analogChannels.length && analogLength > 0n) {
          const end = start + BigInt(count),
            analogStart = analogSampleCount(start, analogSampleRate, sampleRate),
            analogEnd = analogSampleCount(end, analogSampleRate, sampleRate);
          yield* this.analogChunks(analogStart, analogEnd, analogSignals, false);
        }
        if (continuous) {
          pacedSamples += count;
          const targetMs = (pacedSamples * 1000) / sampleRate;
          const elapsed = performance.now() - paceOrigin;
          if (elapsed - targetMs > 200) {
            paceOrigin = performance.now();
            pacedSamples = 0;
          } else if (targetMs - elapsed >= 4) {
            await waitForPace(targetMs - elapsed, this.context.signal);
          }
        }
        start += BigInt(count);
      }
    } else if (analogChannels.length && analogLength > 0n)
      yield* this.analogChunks(0n, analogLength, analogSignals, continuous);
    if (!logicChannels.length) yield { format: 'timeline', length };
  }
}

export function createDemoSource(
  options: DemoDriverOptions,
  context: ManagedSampleSourceContext,
): AsyncIterable<DemoAcquisitionChunk> {
  return new DemoDriver(options, context);
}
