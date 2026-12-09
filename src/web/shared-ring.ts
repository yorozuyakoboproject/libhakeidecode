import type { MemoryBudget } from './memory.js';

export const SHARED_RING_GROUP_SAMPLES = 1024;
const HEADER_BYTES = 64;
const HEADER_TOTAL = 0;
const HEADER_STATE = 1;

export type SharedRingState = 'open' | 'complete' | 'stopped' | 'error';

export interface SharedRingSlabEntry {
  readonly index: number;
  readonly buffer: SharedArrayBuffer;
}

export interface SharedRingInit {
  readonly header: SharedArrayBuffer;
  readonly windowCapacity: number;
  readonly ringCapacity: number;
  readonly slabSamples: number;
  readonly slabCount: number;
  readonly bytesPerSample: 1 | 2 | 4;
  readonly channelCount: number;
  readonly sampleRate: number;
  readonly slabs: readonly SharedRingSlabEntry[];
}

export type SharedRingMessage =
  | { readonly type: 'ring-init'; readonly init: SharedRingInit }
  | { readonly type: 'ring-slab'; readonly index: number; readonly buffer: SharedArrayBuffer }
  | { readonly type: 'ring-state'; readonly state: Exclude<SharedRingState, 'open'>; readonly total: bigint };

function stateToCode(state: SharedRingState): bigint {
  return state === 'complete' ? 1n : state === 'stopped' ? 2n : state === 'error' ? 3n : 0n;
}

function codeToState(code: bigint): SharedRingState {
  return code === 1n ? 'complete' : code === 2n ? 'stopped' : code === 3n ? 'error' : 'open';
}

function chooseSlabSamples(windowCapacity: number, sampleRate: number): number {
  if (windowCapacity <= 262_144 && sampleRate <= 2_000_000) return 262_144;
  if (windowCapacity <= 1_048_576 && sampleRate <= 8_000_000) return 1_048_576;
  return 4_194_304;
}

export class SharedRingWriter {
  readonly windowCapacity: number;
  readonly slabSamples: number;
  readonly slabCount: number;
  readonly ringCapacity: number;
  readonly bytesPerSample: 1 | 2 | 4;
  readonly channelCount: number;
  readonly sampleRate: number;
  private readonly header: SharedArrayBuffer;
  private readonly header64: BigInt64Array;
  private readonly slabs = new Map<number, SharedArrayBuffer>();
  private readonly views = new Map<number, Uint8Array>();
  private readonly consumers = new Set<MessagePort>();
  private allocatedBytes = 0;
  private cursor = 0;
  private written = 0n;
  private ringState: SharedRingState = 'open';
  private disposed = false;

  constructor(
    windowCapacity: number,
    sampleRate: number,
    bytesPerSample: 1 | 2 | 4,
    channelCount: number,
    private readonly budget: MemoryBudget,
  ) {
    if (!Number.isSafeInteger(windowCapacity) || windowCapacity < 1)
      throw new RangeError('Invalid rolling window capacity');
    this.windowCapacity = windowCapacity;
    this.sampleRate = sampleRate;
    this.bytesPerSample = bytesPerSample;
    this.channelCount = channelCount;
    this.slabSamples = chooseSlabSamples(windowCapacity, sampleRate);
    const rateGuard = Math.ceil(sampleRate * 0.15);
    const guardSamples = Math.min(33_554_432, Math.max(this.slabSamples, rateGuard));
    this.slabCount = Math.max(1, Math.ceil((windowCapacity + guardSamples) / this.slabSamples));
    this.ringCapacity = this.slabCount * this.slabSamples;
    this.header = budget.allocateShared(HEADER_BYTES, 'rolling ring header');
    this.allocatedBytes = HEADER_BYTES;
    this.header64 = new BigInt64Array(this.header, 0, HEADER_BYTES / 8);
    Atomics.store(this.header64, HEADER_TOTAL, 0n);
    Atomics.store(this.header64, HEADER_STATE, 0n);
    this.ensureSlab(0);
  }

  get total(): bigint {
    return this.written;
  }

  get length(): number {
    return this.written < BigInt(this.windowCapacity) ? Number(this.written) : this.windowCapacity;
  }

  get offset(): bigint {
    return this.written - BigInt(this.length);
  }

  get state(): SharedRingState {
    return this.ringState;
  }

  memory(): number {
    return this.allocatedBytes;
  }

  addConsumer(port: MessagePort): void {
    if (this.disposed) {
      port.close();
      return;
    }
    const init: SharedRingInit = {
      header: this.header,
      windowCapacity: this.windowCapacity,
      ringCapacity: this.ringCapacity,
      slabSamples: this.slabSamples,
      slabCount: this.slabCount,
      bytesPerSample: this.bytesPerSample,
      channelCount: this.channelCount,
      sampleRate: this.sampleRate,
      slabs: [...this.slabs.entries()].map(([index, buffer]) => ({ index, buffer })),
    };
    port.start();
    port.postMessage({ type: 'ring-init', init } satisfies SharedRingMessage);
    if (this.ringState !== 'open') {
      port.postMessage({ type: 'ring-state', state: this.ringState, total: this.written } satisfies SharedRingMessage);
      return;
    }
    this.consumers.add(port);
    port.addEventListener('message', (event) => {
      if ((event.data as { type?: unknown })?.type === 'detach') this.consumers.delete(port);
    });
  }

  appendBytes(data: Uint8Array, sampleCount: number): void {
    if (this.disposed || sampleCount <= 0) return;
    const width = this.bytesPerSample;
    if (data.byteLength < sampleCount * width) throw new RangeError('Incomplete rolling sample chunk');
    const ringCapacity = this.ringCapacity;
    const slabSamples = this.slabSamples;
    let srcSample = 0;
    if (sampleCount > ringCapacity) {
      const skip = sampleCount - ringCapacity;
      srcSample = skip;
      this.cursor = (this.cursor + skip) % ringCapacity;
    }
    while (srcSample < sampleCount) {
      const slabIndex = Math.floor(this.cursor / slabSamples);
      const local = this.cursor - slabIndex * slabSamples;
      const target = this.ensureSlab(slabIndex);
      const take = Math.min(sampleCount - srcSample, slabSamples - local);
      const srcByte = srcSample * width;
      const byteCount = take * width;
      target.set(data.subarray(srcByte, srcByte + byteCount), local * width);
      if (this.slabCount > 1 && local + take >= slabSamples >>> 1) {
        const nextIndex = slabIndex + 1 === this.slabCount ? 0 : slabIndex + 1;
        if (!this.slabs.has(nextIndex)) this.ensureSlab(nextIndex);
      }
      this.cursor += take;
      if (this.cursor >= ringCapacity) this.cursor = 0;
      srcSample += take;
    }
    this.written += BigInt(sampleCount);
    Atomics.store(this.header64, HEADER_TOTAL, this.written);
  }

  finish(state: Exclude<SharedRingState, 'open'>): void {
    if (this.ringState !== 'open') return;
    this.ringState = state;
    Atomics.store(this.header64, HEADER_STATE, stateToCode(state));
    this.broadcast({ type: 'ring-state', state, total: this.written });
  }

  sampleAt(relativeIndex: number): number {
    const len = this.length;
    if (!Number.isSafeInteger(relativeIndex) || relativeIndex < 0 || relativeIndex >= len)
      throw new RangeError('Sample outside rolling window');
    const absPos = this.offset + BigInt(relativeIndex);
    const ringPos = Number(absPos % BigInt(this.ringCapacity));
    const slabIndex = Math.floor(ringPos / this.slabSamples);
    const local = ringPos - slabIndex * this.slabSamples;
    const bytes = this.views.get(slabIndex);
    if (!bytes) return 0;
    if (this.bytesPerSample === 1) return bytes[local]!;
    if (this.bytesPerSample === 2) {
      const off = local * 2;
      return bytes[off]! | (bytes[off + 1]! << 8);
    }
    const off = local * 4;
    return (bytes[off]! | (bytes[off + 1]! << 8) | (bytes[off + 2]! << 16) | (bytes[off + 3]! << 24)) >>> 0;
  }

  copyPacked(relativeStart: number, relativeEnd: number, sampleBytes: number): Uint8Array {
    const count = Math.max(0, relativeEnd - relativeStart);
    const output = new Uint8Array(count * sampleBytes);
    if (!count) return output;
    const base = this.offset + BigInt(relativeStart);
    let ringPos = Number(base % BigInt(this.ringCapacity));
    let copied = 0;
    while (copied < count) {
      const slabIndex = Math.floor(ringPos / this.slabSamples);
      const local = ringPos - slabIndex * this.slabSamples;
      const take = Math.min(count - copied, this.slabSamples - local);
      const bytes = this.views.get(slabIndex);
      if (bytes) {
        if (sampleBytes === this.bytesPerSample) {
          const byteCount = take * sampleBytes;
          output.set(bytes.subarray(local * sampleBytes, local * sampleBytes + byteCount), copied * sampleBytes);
        } else {
          let dst = copied * sampleBytes;
          const srcWidth = this.bytesPerSample;
          for (let i = 0; i < take; i++) {
            const srcOff = (local + i) * srcWidth;
            for (let b = 0; b < sampleBytes; b++) output[dst++] = b < srcWidth ? bytes[srcOff + b]! : 0;
          }
        }
      }
      copied += take;
      ringPos += take;
      if (ringPos >= this.ringCapacity) ringPos = 0;
    }
    return output;
  }

  channelRange(channel: number, relativeStart: number, relativeEnd: number): Uint8Array {
    const count = Math.max(0, relativeEnd - relativeStart);
    const output = new Uint8Array(count);
    if (!count) return output;
    const base = this.offset + BigInt(relativeStart);
    const width = this.bytesPerSample;
    const byteOffsetInSample = channel >>> 3;
    const bitShift = channel & 7;
    let ringPos = Number(base % BigInt(this.ringCapacity));
    let copied = 0;
    while (copied < count) {
      const slabIndex = Math.floor(ringPos / this.slabSamples);
      const local = ringPos - slabIndex * this.slabSamples;
      const take = Math.min(count - copied, this.slabSamples - local);
      const bytes = this.views.get(slabIndex);
      if (bytes) {
        if (width === 1) {
          for (let i = 0; i < take; i++) output[copied + i] = (bytes[local + i]! >>> bitShift) & 1;
        } else {
          let pos = local * width + byteOffsetInSample;
          for (let i = 0; i < take; i++, pos += width) output[copied + i] = (bytes[pos]! >>> bitShift) & 1;
        }
      }
      copied += take;
      ringPos += take;
      if (ringPos >= this.ringCapacity) ringPos = 0;
    }
    return output;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const port of this.consumers) port.close();
    this.consumers.clear();
    for (const slab of this.slabs.values()) this.budget.release(slab);
    this.slabs.clear();
    this.views.clear();
    this.budget.release(this.header);
    this.allocatedBytes = 0;
    this.cursor = 0;
    this.written = 0n;
  }

  private ensureSlab(index: number): Uint8Array {
    const existing = this.views.get(index);
    if (existing) return existing;
    const byteLength = this.slabSamples * this.bytesPerSample;
    const buffer = this.budget.allocateShared(byteLength, 'rolling samples');
    const view = new Uint8Array(buffer);
    this.slabs.set(index, buffer);
    this.views.set(index, view);
    this.allocatedBytes += byteLength;
    this.broadcast({ type: 'ring-slab', index, buffer });
    return view;
  }

  private broadcast(message: SharedRingMessage): void {
    for (const port of this.consumers) {
      try {
        port.postMessage(message);
      } catch {
        this.consumers.delete(port);
      }
    }
  }
}

export interface SlabView {
  readonly buffer: SharedArrayBuffer;
  readonly bytes: Uint8Array;
  readonly words32: Uint32Array;
  readonly shorts16: Uint16Array;
}

export class SharedRingReader {
  private initData: SharedRingInit | null = null;
  private header64: BigInt64Array | null = null;
  private readonly slabs = new Map<number, SlabView>();
  private terminalState: SharedRingState = 'open';
  private closed = false;
  private readonly waiters = new Set<() => void>();
  private readonly onMessage = (event: MessageEvent<SharedRingMessage>): void => {
    const message = event.data;
    if (message.type === 'ring-init') {
      this.initData = message.init;
      this.header64 = new BigInt64Array(message.init.header, 0, HEADER_BYTES / 8);
      for (const entry of message.init.slabs) this.registerSlab(entry.index, entry.buffer);
      this.terminalState = codeToState(Atomics.load(this.header64, HEADER_STATE));
    } else if (message.type === 'ring-slab') {
      this.registerSlab(message.index, message.buffer);
    } else if (message.type === 'ring-state') {
      this.terminalState = message.state;
    }
    this.wake();
  };

  constructor(private readonly port: MessagePort) {
    port.addEventListener('message', this.onMessage as EventListener);
    port.start();
  }

  get ready(): boolean {
    return this.initData !== null;
  }

  get init(): SharedRingInit | null {
    return this.initData;
  }

  get totalWritten(): bigint {
    return this.header64 ? Atomics.load(this.header64, HEADER_TOTAL) : 0n;
  }

  get state(): SharedRingState {
    if (!this.header64) return this.terminalState;
    const live = codeToState(Atomics.load(this.header64, HEADER_STATE));
    return live !== 'open' ? live : this.terminalState;
  }

  get availableRange(): { start: bigint; end: bigint } {
    const init = this.initData;
    if (!init || !this.header64) return { start: 0n, end: 0n };
    const end = Atomics.load(this.header64, HEADER_TOTAL);
    const cap = BigInt(init.windowCapacity);
    return { start: end > cap ? end - cap : 0n, end };
  }

  slab(index: number): SlabView | undefined {
    return this.slabs.get(index);
  }

  async waitReady(): Promise<SharedRingInit | null> {
    while (!this.initData && !this.closed) await this.waitForMessage();
    return this.initData;
  }

  waitForMessage(): Promise<void> {
    return new Promise((resolve) => this.waiters.add(resolve));
  }

  isSafe(absStart: bigint): boolean {
    const init = this.initData;
    if (!init || !this.header64) return false;
    return Atomics.load(this.header64, HEADER_TOTAL) - absStart <= BigInt(init.ringCapacity);
  }

  readSampleAbs(absPos: bigint): number | null {
    const init = this.initData;
    if (!init) return null;
    const ringPos = Number(absPos % BigInt(init.ringCapacity));
    const slabIndex = Math.floor(ringPos / init.slabSamples);
    const local = ringPos - slabIndex * init.slabSamples;
    const slab = this.slabs.get(slabIndex);
    if (!slab) return null;
    if (init.bytesPerSample === 1) return slab.bytes[local]!;
    if (init.bytesPerSample === 2) return slab.shorts16[local]!;
    return slab.words32[local]! >>> 0;
  }

  copyRangeAbs(absStart: bigint, count: number, target: Uint8Array): 'ok' | 'missing-slab' | 'overwritten' {
    const init = this.initData;
    if (!init || !this.header64) return 'missing-slab';
    const width = init.bytesPerSample;
    const ringCapacity = init.ringCapacity;
    const slabSamples = init.slabSamples;
    let ringPos = Number(absStart % BigInt(ringCapacity));
    let copied = 0;
    while (copied < count) {
      const slabIndex = Math.floor(ringPos / slabSamples);
      const local = ringPos - slabIndex * slabSamples;
      const slab = this.slabs.get(slabIndex);
      if (!slab) return 'missing-slab';
      const take = Math.min(count - copied, slabSamples - local);
      const byteCount = take * width;
      target.set(slab.bytes.subarray(local * width, local * width + byteCount), copied * width);
      copied += take;
      ringPos += take;
      if (ringPos >= ringCapacity) ringPos = 0;
    }
    return this.isSafe(absStart) ? 'ok' : 'overwritten';
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.port.removeEventListener('message', this.onMessage as EventListener);
    try {
      this.port.postMessage({ type: 'detach' });
    } catch {}
    this.port.close();
    this.wake();
  }

  private registerSlab(index: number, buffer: SharedArrayBuffer): void {
    if (this.slabs.has(index)) return;
    this.slabs.set(index, {
      buffer,
      bytes: new Uint8Array(buffer),
      words32: new Uint32Array(buffer),
      shorts16: new Uint16Array(buffer),
    });
  }

  private wake(): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }
}
