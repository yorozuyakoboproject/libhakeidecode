export const DEFAULT_SHARED_CHUNK_BYTES = 64 * 1024 * 1024;
export const SHARED_SUMMARY_GROUP_SAMPLES = 1024;
export type LogicSampleBytes = 1 | 2 | 3 | 4;
const HEADER_BYTES = 64;
const COMMITTED_SAMPLES = 0;
const VALID_SAMPLES = 1;
const CHUNK_STATE = 2;
const COMMIT_NOTIFY_BYTES = 4 * 1024 * 1024;
const COMMIT_NOTIFY_MS = 12;

export type SharedCaptureState = 'open' | 'complete' | 'stopped' | 'error';
export interface SharedChunkDescriptor {
  readonly id: number;
  readonly startSample: bigint;
  readonly capacitySamples: number;
  readonly bytesPerSample: number;
  readonly buffer: SharedArrayBuffer;
}
export interface SharedSampleRead {
  readonly startSample: bigint;
  readonly sampleCount: number;
  readonly data: Uint8Array;
}
export interface SharedPublisherMetrics {
  readonly calls: number;
  readonly bytes: number;
  readonly totalMs: number;
  readonly maxMs: number;
}
export interface SharedChunkView {
  readonly chunk: SharedChunkDescriptor;
  readonly header: Int32Array;
  readonly bytes: Uint8Array;
  readonly words32: Uint32Array;
  readonly shorts16: Uint16Array;
}
export class SharedCaptureError extends Error {
  constructor(
    readonly captureState: 'stopped' | 'error',
    message: string,
  ) {
    super(message);
    this.name = 'SharedCaptureError';
  }
}
type SharedMessage =
  | {
      type: 'directory';
      sessionId: string;
      chunks: SharedChunkDescriptor[];
      publishedSamples: bigint;
      state: SharedCaptureState;
      error?: string;
    }
  | { type: 'chunk'; sessionId: string; chunk: SharedChunkDescriptor }
  | { type: 'commit'; sessionId: string; chunkId: number; committedSamples: number; publishedSamples: bigint }
  | { type: 'state'; sessionId: string; state: SharedCaptureState; publishedSamples: bigint; error?: string };
type ConsumerPort = MessagePort;

function checkChunkBytes(chunkBytes: number, bytesPerSample: number): void {
  if (
    !Number.isSafeInteger(chunkBytes) ||
    chunkBytes < bytesPerSample ||
    !Number.isSafeInteger(bytesPerSample) ||
    bytesPerSample < 1
  )
    throw new RangeError('Invalid shared chunk layout');
  if (Math.floor(chunkBytes / bytesPerSample) > 0x7fffffff)
    throw new RangeError('Shared chunk exceeds atomic sample count');
}
function sharedHeader(chunk: SharedChunkDescriptor): Int32Array {
  return new Int32Array(chunk.buffer, 0, HEADER_BYTES / 4);
}
function makeChunkView(chunk: SharedChunkDescriptor): SharedChunkView {
  const payloadBytes = chunk.capacitySamples * chunk.bytesPerSample;
  return {
    chunk,
    header: new Int32Array(chunk.buffer, 0, HEADER_BYTES / 4),
    bytes: new Uint8Array(chunk.buffer, HEADER_BYTES, payloadBytes),
    words32: new Uint32Array(chunk.buffer, HEADER_BYTES, payloadBytes >>> 2),
    shorts16: new Uint16Array(chunk.buffer, HEADER_BYTES, payloadBytes >>> 1),
  };
}
export function readPackedSample(data: Uint8Array, sample: number, bytesPerSample: LogicSampleBytes): number {
  const offset = sample * bytesPerSample;
  const value =
    bytesPerSample === 1
      ? data[offset]!
      : bytesPerSample === 2
        ? data[offset]! | (data[offset + 1]! << 8)
        : bytesPerSample === 3
          ? data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16)
          : (data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16) | (data[offset + 3]! << 24)) >>> 0;
  return value >>> 0;
}
export function normalizePackedSamples(data: Uint8Array, inputBytes: LogicSampleBytes, channels: number): Uint8Array {
  if (!Number.isInteger(channels) || channels < 1 || channels > 32 || data.length % inputBytes)
    throw new RangeError('Invalid packed sample normalization');
  const outputBytes = Math.ceil(channels / 8) as LogicSampleBytes;
  if (inputBytes === outputBytes) {
    if (channels === outputBytes * 8) return data;
    const last = outputBytes - 1;
    const keep = (1 << (channels & 7)) - 1;
    if (outputBytes === 1) {
      if (data.byteOffset % 4 === 0 && data.length >= 16) {
        const words = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
        const mask4 = (keep * 0x01010101) >>> 0;
        for (let i = 0; i < words.length; i++) words[i] = words[i]! & mask4;
        for (let i = words.length << 2; i < data.length; i++) data[i] = data[i]! & keep;
        return data;
      }
      for (let i = 0; i < data.length; i++) data[i] = data[i]! & keep;
      return data;
    }
    for (let offset = last; offset < data.length; offset += outputBytes) data[offset] = data[offset]! & keep;
    return data;
  }
  const count = data.length / inputBytes,
    output = new Uint8Array(count * outputBytes);
  for (let sample = 0; sample < count; sample++)
    for (let byte = 0; byte < outputBytes; byte++)
      output[sample * outputBytes + byte] = byte < inputBytes ? data[sample * inputBytes + byte]! : 0;
  if ((channels & 7) !== 0 && outputBytes) {
    const last = outputBytes - 1,
      keep = (1 << (channels & 7)) - 1;
    for (let sample = 0; sample < count; sample++) {
      const offset = sample * outputBytes + last;
      output[offset] = output[offset]! & keep;
    }
  }
  return output;
}

export interface SharedChunkProducerOptions {
  readonly sampleCount: bigint;
  readonly bytesPerSample?: number;
  readonly chunkBytes?: number;
  readonly sessionId?: string;
  readonly allocate?: (byteLength: number) => SharedArrayBuffer | Promise<SharedArrayBuffer>;
  readonly onProgress?: (allocatedBytes: number, publishedSamples: bigint, publisher: SharedPublisherMetrics) => void;
}
interface PendingAllocation {
  capacitySamples: number;
  byteLength: number;
  buffer?: SharedArrayBuffer;
  promise: Promise<SharedArrayBuffer>;
}
export class SharedChunkProducer {
  readonly sessionId: string;
  readonly bytesPerSample: number;
  readonly chunkBytes: number;
  readonly sampleCount: bigint;
  private readonly allocate: (byteLength: number) => SharedArrayBuffer | Promise<SharedArrayBuffer>;
  private readonly onProgress?: SharedChunkProducerOptions['onProgress'];
  private readonly directory: SharedChunkDescriptor[] = [];
  private readonly consumers = new Set<ConsumerPort>();
  private active: SharedChunkDescriptor | null = null;
  private activeHeader: Int32Array | null = null;
  private activeBytes: Uint8Array | null = null;
  private activeCommitted = 0;
  private prepared: { capacitySamples: number; buffer: SharedArrayBuffer } | null = null;
  private allocation: PendingAllocation | null = null;
  private published = 0n;
  private notified = 0n;
  private pendingCommit: Extract<SharedMessage, { type: 'commit' }> | null = null;
  private commitTimer?: ReturnType<typeof setTimeout>;
  private terminalState: SharedCaptureState = 'open';
  private terminalError: string | undefined;
  private readonly publisher = { calls: 0, bytes: 0, totalMs: 0, maxMs: 0 };

  constructor(options: SharedChunkProducerOptions) {
    if (typeof SharedArrayBuffer === 'undefined')
      throw new Error('SharedArrayBuffer is unavailable; serve the page in a cross-origin isolated context');
    if (options.sampleCount < 0n) throw new RangeError('Sample count must not be negative');
    this.sampleCount = options.sampleCount;
    this.bytesPerSample = options.bytesPerSample ?? 1;
    this.chunkBytes = options.chunkBytes ?? DEFAULT_SHARED_CHUNK_BYTES;
    checkChunkBytes(this.chunkBytes, this.bytesPerSample);
    this.sessionId = options.sessionId ?? `capture-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.allocate = options.allocate ?? ((size) => new SharedArrayBuffer(size));
    this.onProgress = options.onProgress;
  }
  get length(): bigint {
    return this.published;
  }
  get chunks(): readonly SharedChunkDescriptor[] {
    return this.directory;
  }
  get state(): SharedCaptureState {
    return this.terminalState;
  }
  get publisherMetrics(): SharedPublisherMetrics {
    return { ...this.publisher };
  }
  get allocatedBytes(): number {
    return (
      this.directory.reduce((sum, chunk) => sum + chunk.buffer.byteLength, 0) +
      (this.prepared?.buffer.byteLength ?? 0) +
      (this.allocation?.buffer?.byteLength ?? 0)
    );
  }

  async prepare(): Promise<void> {
    if (this.terminalState !== 'open') throw new Error('Shared capture is already terminal');
    if (this.sampleCount === 0n || this.active) return;
    const capacitySamples = this.capacityAt(this.published);
    try {
      const buffer = await this.takeBuffer(capacitySamples);
      this.publishChunk(capacitySamples, buffer);
    } catch (error) {
      this.finish('error', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  addConsumer(port: MessagePort): void {
    if (this.terminalState !== 'open') {
      port.start();
      port.postMessage(this.directoryMessage());
      return;
    }
    const consumer = port as ConsumerPort;
    this.consumers.add(consumer);
    consumer.addEventListener('message', (event) => {
      if ((event.data as { type?: unknown })?.type === 'detach') this.consumers.delete(consumer);
    });
    consumer.start();
    consumer.postMessage(this.directoryMessage());
  }

  async append(data: Uint8Array): Promise<void> {
    if (this.terminalState !== 'open') throw new Error('Shared capture is already terminal');
    if (data.byteLength % this.bytesPerSample) throw new RangeError('Append must contain whole samples');
    const totalSamples = data.byteLength / this.bytesPerSample;
    if (this.published + BigInt(totalSamples) > this.sampleCount)
      throw new RangeError('Append exceeds requested sample count');
    let sourceOffset = 0;
    const width = this.bytesPerSample;
    while (sourceOffset < data.byteLength) {
      const chunk = this.active ?? (await this.createChunk());
      const header = this.activeHeader!;
      const bytesView = this.activeBytes!;
      const committed = this.activeCommitted;
      const capacityBytes = chunk.capacitySamples * width;
      const availableBytes = capacityBytes - committed * width;
      const countBytes = Math.min(availableBytes, data.byteLength - sourceOffset);
      const countSamples = countBytes / width;
      const publishStarted = performance.now();
      bytesView.set(data.subarray(sourceOffset, sourceOffset + countBytes), committed * width);
      const nextCommitted = committed + countSamples;
      this.activeCommitted = nextCommitted;
      Atomics.store(header, VALID_SAMPLES, nextCommitted);
      Atomics.store(header, COMMITTED_SAMPLES, nextCommitted);
      this.published += BigInt(countSamples);
      sourceOffset += countBytes;
      this.pendingCommit = {
        type: 'commit',
        sessionId: this.sessionId,
        chunkId: chunk.id,
        committedSamples: nextCommitted,
        publishedSamples: this.published,
      };
      if (
        !this.notified ||
        nextCommitted === chunk.capacitySamples ||
        (this.published - this.notified) * BigInt(width) >= BigInt(COMMIT_NOTIFY_BYTES)
      )
        this.flushCommit();
      else if (!this.commitTimer) this.commitTimer = setTimeout(() => this.flushCommit(), COMMIT_NOTIFY_MS);
      const publishMs = performance.now() - publishStarted;
      this.publisher.calls++;
      this.publisher.bytes += countBytes;
      this.publisher.totalMs += publishMs;
      this.publisher.maxMs = Math.max(this.publisher.maxMs, publishMs);
      this.reportProgress();
      if (nextCommitted === chunk.capacitySamples) {
        this.active = null;
        this.activeHeader = null;
        this.activeBytes = null;
        this.activeCommitted = 0;
      } else if (nextCommitted * 2 >= chunk.capacitySamples) {
        this.preallocateNext();
      }
    }
  }

  finish(state: Exclude<SharedCaptureState, 'open'>, error?: string): void {
    if (this.terminalState !== 'open') return;
    if (state === 'complete' && this.published !== this.sampleCount)
      throw new Error('Cannot complete before the requested sample count is committed');
    this.flushCommit();
    this.terminalState = state;
    this.terminalError = error;
    for (const chunk of this.directory) Atomics.store(sharedHeader(chunk), CHUNK_STATE, stateCode(state));
    this.broadcast({
      type: 'state',
      sessionId: this.sessionId,
      state,
      publishedSamples: this.published,
      ...(error ? { error } : {}),
    });
    this.prepared = null;
    this.reportProgress();
  }

  private flushCommit(): void {
    clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
    if (!this.pendingCommit) return;
    this.broadcast(this.pendingCommit);
    this.notified = this.pendingCommit.publishedSamples;
    this.pendingCommit = null;
  }

  private capacityAt(startSample: bigint): number {
    const maxSamples = Math.floor(this.chunkBytes / this.bytesPerSample);
    const remaining = this.sampleCount - startSample;
    return remaining < BigInt(maxSamples) ? Number(remaining) : maxSamples;
  }
  private requestAllocation(capacitySamples: number): PendingAllocation {
    const byteLength = HEADER_BYTES + capacitySamples * this.bytesPerSample;
    const pending: PendingAllocation = {
      capacitySamples,
      byteLength,
      promise: Promise.resolve().then(() => this.allocate(byteLength)),
    };
    pending.promise = pending.promise.then((buffer) => {
      if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== byteLength)
        throw new Error('Shared chunk allocator returned an invalid buffer');
      pending.buffer = buffer;
      this.reportProgress();
      return buffer;
    });
    void pending.promise.catch(() => {});
    return pending;
  }
  private preallocateNext(): void {
    if (this.terminalState !== 'open' || this.prepared || this.allocation) return;
    const nextStart = this.active ? this.active.startSample + BigInt(this.active.capacitySamples) : this.published;
    if (nextStart >= this.sampleCount) return;
    this.allocation = this.requestAllocation(this.capacityAt(nextStart));
  }
  private async takeBuffer(capacitySamples: number): Promise<SharedArrayBuffer> {
    let pending = this.allocation;
    if (!pending || pending.capacitySamples !== capacitySamples) pending = this.requestAllocation(capacitySamples);
    try {
      return await pending.promise;
    } finally {
      if (this.allocation === pending) this.allocation = null;
    }
  }
  private publishChunk(capacitySamples: number, buffer: SharedArrayBuffer): SharedChunkDescriptor {
    const chunk: SharedChunkDescriptor = {
      id: this.directory.length,
      startSample: this.published,
      capacitySamples,
      bytesPerSample: this.bytesPerSample,
      buffer,
    };
    this.directory.push(chunk);
    this.active = chunk;
    this.activeHeader = new Int32Array(buffer, 0, HEADER_BYTES / 4);
    this.activeBytes = new Uint8Array(buffer, HEADER_BYTES, capacitySamples * this.bytesPerSample);
    this.activeCommitted = 0;
    this.broadcast({ type: 'chunk', sessionId: this.sessionId, chunk });
    this.reportProgress();
    return chunk;
  }
  private async createChunk(): Promise<SharedChunkDescriptor> {
    const capacitySamples = this.capacityAt(this.published);
    if (capacitySamples <= 0) throw new Error('No sample capacity remains');
    let buffer: SharedArrayBuffer;
    try {
      buffer =
        this.prepared?.capacitySamples === capacitySamples
          ? this.prepared.buffer
          : await this.takeBuffer(capacitySamples);
    } catch (error) {
      this.finish('error', error instanceof Error ? error.message : String(error));
      throw error;
    }
    this.prepared = null;
    return this.publishChunk(capacitySamples, buffer);
  }
  private directoryMessage(): SharedMessage {
    return {
      type: 'directory',
      sessionId: this.sessionId,
      chunks: [...this.directory],
      publishedSamples: this.published,
      state: this.terminalState,
      ...(this.terminalError ? { error: this.terminalError } : {}),
    };
  }
  private broadcast(message: SharedMessage): void {
    for (const port of this.consumers) {
      try {
        port.postMessage(message);
      } catch {
        this.consumers.delete(port);
      }
    }
  }
  private reportProgress(): void {
    try {
      this.onProgress?.(this.allocatedBytes, this.published, this.publisherMetrics);
    } catch {}
  }
}
function stateCode(state: SharedCaptureState): number {
  return state === 'complete' ? 1 : state === 'stopped' ? 2 : state === 'error' ? 3 : 0;
}

export class SharedChunkReader {
  private readonly chunks = new Map<number, SharedChunkView>();
  private readonly orderedChunks: SharedChunkView[] = [];
  private cursor = 0n;
  private state: SharedCaptureState = 'open';
  private failure: string | undefined;
  private published = 0n;
  private session: string | null = null;
  private waiters = new Set<() => void>();
  private closed = false;
  private readonly onMessage = (event: MessageEvent<SharedMessage>): void => {
    const message = event.data;
    if (this.session !== null && message.sessionId !== this.session) return;
    if (this.session === null) this.session = message.sessionId;
    if (message.type === 'directory') {
      for (const chunk of message.chunks) this.addChunk(chunk);
      this.published = message.publishedSamples;
      this.state = message.state;
      this.failure = message.error;
    } else if (message.type === 'chunk') this.addChunk(message.chunk);
    else if (message.type === 'commit') this.published = message.publishedSamples;
    else {
      this.state = message.state;
      this.published = message.publishedSamples;
      this.failure = message.error;
    }
    this.wake();
  };

  constructor(
    readonly port: MessagePort,
    readonly bytesPerSample: LogicSampleBytes = 1,
  ) {
    if (![1, 2, 3, 4].includes(bytesPerSample)) throw new RangeError('Invalid sample width');
    port.addEventListener('message', this.onMessage as EventListener);
    port.start();
  }
  get readPosition(): bigint {
    return this.cursor;
  }
  get publishedSamples(): bigint {
    return this.published;
  }
  get availableSamples(): bigint {
    return this.published - this.cursor;
  }
  get terminalState(): SharedCaptureState {
    return this.state;
  }
  get terminalError(): string | undefined {
    return this.failure;
  }
  get chunkCount(): number {
    return this.chunks.size;
  }

  getChunkAt(sample: bigint): { view: SharedChunkView; offset: number; committed: number } | undefined {
    if (sample < 0n) return undefined;
    const view = this.findChunk(sample);
    if (!view) return undefined;
    const committed = Atomics.load(view.header, COMMITTED_SAMPLES);
    const offset = Number(sample - view.chunk.startSample);
    if (offset >= committed) return undefined;
    return { view, offset, committed };
  }

  readRange(startSample: bigint, endSample: bigint): Uint8Array | null {
    if (startSample < 0n || endSample < startSample) return null;
    if (startSample === endSample && startSample > this.published) return null;
    const length = endSample - startSample;
    if (length > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Shared read range is too large');
    const width = this.bytesPerSample;
    const output = new Uint8Array(Number(length) * width);
    let destination = 0;
    for (let position = startSample; position < endSample;) {
      const view = this.findChunk(position);
      if (!view) return null;
      const committed = Atomics.load(view.header, COMMITTED_SAMPLES);
      const offset = Number(position - view.chunk.startSample);
      const available = committed - offset;
      if (available <= 0) return null;
      const count = Math.min(available, Number(endSample - position));
      const bytes = count * width;
      output.set(view.bytes.subarray(offset * width, offset * width + bytes), destination);
      destination += bytes;
      position += BigInt(count);
    }
    return output;
  }

  readSample(sample: bigint): number | null {
    if (sample < 0n) return null;
    const view = this.findChunk(sample);
    if (!view) return null;
    const committed = Atomics.load(view.header, COMMITTED_SAMPLES);
    const offset = Number(sample - view.chunk.startSample);
    if (offset >= committed) return null;
    const width = this.bytesPerSample;
    if (width === 1) return view.bytes[offset]!;
    if (width === 2) return view.shorts16[offset]!;
    if (width === 4) return view.words32[offset]! >>> 0;
    const byteOffset = offset * 3;
    return (view.bytes[byteOffset]! | (view.bytes[byteOffset + 1]! << 8) | (view.bytes[byteOffset + 2]! << 16)) >>> 0;
  }

  readByte(sample: bigint): number | null {
    return this.readSample(sample);
  }

  async waitForUpdate(onUpdate?: (published: bigint) => void): Promise<bigint> {
    while (!this.closed && this.state === 'open') {
      onUpdate?.(this.published);
      await this.waitForChange();
    }
    onUpdate?.(this.published);
    if (this.state === 'error' || this.state === 'stopped')
      throw new SharedCaptureError(this.state, this.failure ?? `Capture ${this.state}`);
    return this.published;
  }

  async next(maxSamples = 1_048_576): Promise<SharedSampleRead | null> {
    if (!Number.isSafeInteger(maxSamples) || maxSamples < 1)
      throw new RangeError('maxSamples must be a positive safe integer');
    while (!this.closed) {
      const view = this.findChunk(this.cursor);
      if (view) {
        const committed = Atomics.load(view.header, COMMITTED_SAMPLES);
        const offset = Number(this.cursor - view.chunk.startSample);
        if (committed > offset) {
          const sampleCount = Math.min(maxSamples, committed - offset);
          const width = view.chunk.bytesPerSample;
          const data = view.bytes.subarray(offset * width, (offset + sampleCount) * width);
          const startSample = this.cursor;
          this.cursor += BigInt(sampleCount);
          return { startSample, sampleCount, data };
        }
      }
      if (this.state !== 'open' && this.cursor >= this.published) {
        if (this.state === 'error' || this.state === 'stopped')
          throw new SharedCaptureError(this.state, this.failure ?? `Capture ${this.state}`);
        return null;
      }
      await this.waitForChange();
    }
    return null;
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
  private addChunk(chunk: SharedChunkDescriptor): void {
    if (
      chunk.bytesPerSample !== this.bytesPerSample ||
      chunk.id < 0 ||
      !Number.isSafeInteger(chunk.capacitySamples) ||
      chunk.capacitySamples < 1 ||
      chunk.startSample < 0n
    )
      throw new Error('Invalid shared chunk descriptor');
    const previous = this.chunks.get(chunk.id);
    if (previous && previous.chunk.buffer !== chunk.buffer) throw new Error('Shared chunk id was reused');
    if (previous) return;
    const view = makeChunkView(chunk);
    this.chunks.set(chunk.id, view);
    if (!this.orderedChunks.length || chunk.startSample >= this.orderedChunks.at(-1)!.chunk.startSample)
      this.orderedChunks.push(view);
    else {
      const at = this.orderedChunks.findIndex((item) => item.chunk.startSample > chunk.startSample);
      if (at < 0) this.orderedChunks.push(view);
      else this.orderedChunks.splice(at, 0, view);
    }
  }
  private findChunk(sample: bigint): SharedChunkView | undefined {
    const chunks = this.orderedChunks;
    const len = chunks.length;
    if (len === 1) {
      const only = chunks[0]!;
      return sample >= only.chunk.startSample && sample < only.chunk.startSample + BigInt(only.chunk.capacitySamples)
        ? only
        : undefined;
    }
    let low = 0,
      high = len;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (chunks[mid]!.chunk.startSample <= sample) low = mid + 1;
      else high = mid;
    }
    const view = chunks[low - 1];
    return view && sample < view.chunk.startSample + BigInt(view.chunk.capacitySamples) ? view : undefined;
  }
  private waitForChange(): Promise<void> {
    return new Promise((resolve) => this.waiters.add(resolve));
  }
  private wake(): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }
}
