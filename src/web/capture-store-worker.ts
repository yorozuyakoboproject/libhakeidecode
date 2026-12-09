import type { Capture } from './capture.js';
import {
  SharedCaptureError,
  SharedChunkReader,
  normalizePackedSamples,
  type LogicSampleBytes,
} from './shared-chunks.js';

type Scope = {
  onmessage: ((event: MessageEvent<StorageRequest>) => void) | null;
  postMessage(message: StorageResponse, transfer?: Transferable[]): void;
};
const scope = globalThis as unknown as Scope;

type StorageRequest =
  | {
      type: 'start';
      port: MessagePort;
      channelCount: number;
      sampleRate: number;
      bytesPerSample: LogicSampleBytes;
      labels?: readonly string[];
    }
  | { type: 'query'; id: number; channel: number; startSample: bigint; endSample: bigint; bins: number }
  | { type: 'edges'; id: number; channel: number; startSample: bigint; endSample: bigint }
  | { type: 'pack'; id: number; startSample: bigint; endSample: bigint; channels: number }
  | { type: 'reader'; port: MessagePort }
  | {
      type: 'export-sr';
      id: number;
      workspace?: import('./workspace.js').WorkspaceSettings;
      triggerSample: bigint;
      acquisition?: import('./capture.js').AcquisitionResult;
    }
  | { type: 'cancel-export'; id: number }
  | { type: 'finish' };
type StorageMetrics = {
  readerWaitMs: number;
  summaryMs: number;
  processCalls: number;
  queryMs: number;
  queryCalls: number;
  edgeMs: number;
  edgeCalls: number;
  packMs: number;
  packCalls: number;
  samples: bigint;
  groups: number;
};
type StorageResponse =
  | { type: 'progress'; length: bigint; groups: number; summaryBytes: number }
  | {
      type: 'query-result';
      id: number;
      channel: number;
      startSample: bigint;
      endSample: bigint;
      bins: number;
      low: Uint8Array;
      high: Uint8Array;
      edge: Uint8Array;
      packed: Uint8Array;
    }
  | { type: 'edges-result'; id: number; channel: number; startSample: bigint; endSample: bigint; edges: bigint[] }
  | { type: 'pack-result'; id: number; data: Uint8Array }
  | { type: 'export-sr-result'; id: number; blob: Blob }
  | { type: 'export-sr-progress'; id: number; fraction: number }
  | {
      type: 'done';
      state: 'complete' | 'stopped' | 'error';
      length: bigint;
      error?: string;
      summaryBytes: number;
      metrics: StorageMetrics;
    }
  | { type: 'error'; id?: number; message: string };

type StorageSession = {
  reader: SharedChunkReader;
  channelCount: number;
  bytesPerSample: LogicSampleBytes;
  sampleRate: number;
  labels: string[];
  length: bigint;
  lastProgressAt: number;
  reportedLength: bigint;
  consumeDone: Promise<void>;
  state: 'open' | 'complete' | 'stopped' | 'error';
  error?: string;
  readerWaitMs: number;
  queryMs: number;
  queryCalls: number;
  edgeMs: number;
  edgeCalls: number;
  packMs: number;
  packCalls: number;
};
let session: StorageSession | null = null;
let finishing: Promise<void> | null = null;
const exportControllers = new Map<number, AbortController>();

function maskFor(channel: number): number {
  return 1 << channel;
}
function report(s: StorageSession, force = false): void {
  const now = performance.now();
  if (force || (s.length > 0n && s.reportedLength === 0n) || now - s.lastProgressAt >= 100) {
    s.lastProgressAt = now;
    s.reportedLength = s.length;
    scope.postMessage({ type: 'progress', length: s.length, groups: 0, summaryBytes: 0 });
  }
}
function sampleAt(s: StorageSession, position: bigint): number {
  const value = s.reader.readSample(position);
  if (value === null) throw new Error(`Shared sample ${position} is not committed`);
  return value;
}
function rangeStateDirect(
  s: StorageSession,
  bit: number,
  start: bigint,
  end: bigint,
): { low: number; high: number; edge: number } {
  let low = 1,
    high = 0,
    edge = 0;
  let previous = start > 0n ? (sampleAt(s, start - 1n) & bit ? 1 : 0) : sampleAt(s, start) & bit ? 1 : 0;
  const width = s.bytesPerSample;
  for (let pos = start; pos < end;) {
    const loc = s.reader.getChunkAt(pos);
    if (!loc) throw new Error(`Shared sample ${pos} is not committed`);
    const count = Math.min(loc.committed - loc.offset, Number(end - pos));
    const endOff = loc.offset + count;
    if (width === 1) {
      const bytes = loc.view.bytes;
      for (let i = loc.offset; i < endOff; i++) {
        const level = (bytes[i]! & bit) !== 0 ? 1 : 0;
        if (level) high = 1;
        else low = 0;
        if (level !== previous) edge = 1;
        previous = level;
      }
    } else if (width === 2) {
      const shorts = loc.view.shorts16;
      for (let i = loc.offset; i < endOff; i++) {
        const level = (shorts[i]! & bit) !== 0 ? 1 : 0;
        if (level) high = 1;
        else low = 0;
        if (level !== previous) edge = 1;
        previous = level;
      }
    } else if (width === 4) {
      const words = loc.view.words32;
      for (let i = loc.offset; i < endOff; i++) {
        const level = (words[i]! & bit) !== 0 ? 1 : 0;
        if (level) high = 1;
        else low = 0;
        if (level !== previous) edge = 1;
        previous = level;
      }
    } else {
      const bytes = loc.view.bytes;
      for (let i = loc.offset, off = i * 3; i < endOff; i++, off += 3) {
        const val = bytes[off]! | (bytes[off + 1]! << 8) | (bytes[off + 2]! << 16);
        const level = (val & bit) !== 0 ? 1 : 0;
        if (level) high = 1;
        else low = 0;
        if (level !== previous) edge = 1;
        previous = level;
      }
    }
    pos += BigInt(count);
  }
  return { low, high, edge };
}
function answerQuery(s: StorageSession, request: Extract<StorageRequest, { type: 'query' }>): void {
  const started = performance.now();
  s.queryCalls++;
  if (!Number.isInteger(request.channel) || request.channel < 0 || request.channel >= s.channelCount)
    throw new RangeError('channel out of range');
  if (!Number.isSafeInteger(request.bins) || request.bins < 1) throw new RangeError('bins must be positive');
  const start = request.startSample < 0n ? 0n : request.startSample;
  const end = request.endSample > s.length ? s.length : request.endSample;
  const low = new Uint8Array(request.bins),
    high = new Uint8Array(request.bins),
    edge = new Uint8Array(request.bins),
    packed = new Uint8Array(request.bins);
  if (start < end) {
    const bit = maskFor(request.channel),
      width = end - start,
      divisor = BigInt(request.bins);
    for (let index = 0; index < request.bins; index++) {
      const a = start + (width * BigInt(index)) / divisor;
      const b = index + 1 === request.bins ? end : start + (width * BigInt(index + 1)) / divisor;
      const queryEnd = b > a ? b : a < end ? a + 1n : end;
      if (a >= queryEnd) continue;
      const state = rangeStateDirect(s, bit, a, queryEnd);
      low[index] = state.low;
      high[index] = state.high;
      edge[index] = state.edge;
      packed[index] = state.high | (state.low << 1) | (state.edge << 2);
    }
  }
  scope.postMessage(
    {
      type: 'query-result',
      id: request.id,
      channel: request.channel,
      startSample: start,
      endSample: end,
      bins: request.bins,
      low,
      high,
      edge,
      packed,
    },
    [low.buffer, high.buffer, edge.buffer, packed.buffer],
  );
  s.queryMs += performance.now() - started;
}
function answerPack(s: StorageSession, request: Extract<StorageRequest, { type: 'pack' }>): void {
  const started = performance.now();
  s.packCalls++;
  if (!Number.isInteger(request.channels) || request.channels < 1 || request.channels > s.channelCount)
    throw new RangeError('channel count out of range');
  const raw = s.reader.readRange(request.startSample, request.endSample);
  if (!raw) throw new Error('Requested capture range is not committed');
  const data = normalizePackedSamples(raw, s.bytesPerSample, request.channels);
  scope.postMessage({ type: 'pack-result', id: request.id, data }, [data.buffer]);
  s.packMs += performance.now() - started;
}
function answerEdges(s: StorageSession, request: Extract<StorageRequest, { type: 'edges' }>): void {
  const started = performance.now();
  s.edgeCalls++;
  const start = request.startSample < 1n ? 1n : request.startSample,
    end = request.endSample > s.length ? s.length : request.endSample;
  const bit = maskFor(request.channel),
    output: bigint[] = [];
  if (start < end) {
    let previous = sampleAt(s, start - 1n) & bit;
    const width = s.bytesPerSample;
    for (let pos = start; pos < end;) {
      const loc = s.reader.getChunkAt(pos);
      if (!loc) throw new Error('Requested capture range is not committed');
      const count = Math.min(loc.committed - loc.offset, Number(end - pos));
      const endOff = loc.offset + count;
      if (width === 1) {
        const bytes = loc.view.bytes;
        for (let i = loc.offset; i < endOff; i++) {
          const val = bytes[i]! & bit;
          if (val !== previous) {
            output.push(pos + BigInt(i - loc.offset));
            previous = val;
          }
        }
      } else if (width === 2) {
        const shorts = loc.view.shorts16;
        for (let i = loc.offset; i < endOff; i++) {
          const val = shorts[i]! & bit;
          if (val !== previous) {
            output.push(pos + BigInt(i - loc.offset));
            previous = val;
          }
        }
      } else if (width === 4) {
        const words = loc.view.words32;
        for (let i = loc.offset; i < endOff; i++) {
          const val = words[i]! & bit;
          if (val !== previous) {
            output.push(pos + BigInt(i - loc.offset));
            previous = val;
          }
        }
      } else {
        const bytes = loc.view.bytes;
        for (let i = loc.offset, off = i * 3; i < endOff; i++, off += 3) {
          const val = (bytes[off]! | (bytes[off + 1]! << 8) | (bytes[off + 2]! << 16)) & bit;
          if (val !== previous) {
            output.push(pos + BigInt(i - loc.offset));
            previous = val;
          }
        }
      }
      pos += BigInt(count);
    }
  }
  scope.postMessage({
    type: 'edges-result',
    id: request.id,
    channel: request.channel,
    startSample: start,
    endSample: end,
    edges: output,
  });
  s.edgeMs += performance.now() - started;
}
async function consume(s: StorageSession): Promise<void> {
  const waitStarted = performance.now();
  try {
    s.length = await s.reader.waitForUpdate((published) => {
      if (published > s.length) {
        s.length = published;
        report(s);
      }
    });
    s.state = 'complete';
  } catch (error) {
    if (error instanceof SharedCaptureError) {
      s.state = error.captureState;
      s.error = error.message;
    } else {
      s.state = 'error';
      s.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    s.readerWaitMs = performance.now() - waitStarted;
    report(s, true);
    scope.postMessage({
      type: 'done',
      state: s.state === 'open' ? 'error' : s.state,
      length: s.length,
      ...(s.error ? { error: s.error } : {}),
      summaryBytes: 0,
      metrics: {
        readerWaitMs: s.readerWaitMs,
        summaryMs: 0,
        processCalls: 0,
        queryMs: s.queryMs,
        queryCalls: s.queryCalls,
        edgeMs: s.edgeMs,
        edgeCalls: s.edgeCalls,
        packMs: s.packMs,
        packCalls: s.packCalls,
        samples: s.length,
        groups: 0,
      },
    });
  }
}

function connectPackedReader(s: StorageSession, port: MessagePort): void {
  port.addEventListener(
    'message',
    ({
      data,
    }: MessageEvent<{ type: 'read'; id: number; startSample: bigint; endSample: bigint; channels: number }>) => {
      try {
        if (data?.type !== 'read' || !Number.isSafeInteger(data.id)) return;
        if (!Number.isInteger(data.channels) || data.channels < 1 || data.channels > s.channelCount)
          throw new RangeError('channel count out of range');
        const raw = s.reader.readRange(data.startSample, data.endSample);
        if (!raw) throw new Error('Requested capture range is not committed');
        const packed = normalizePackedSamples(raw, s.bytesPerSample, data.channels);
        port.postMessage({ type: 'read-result', id: data.id, data: packed }, [packed.buffer]);
      } catch (error) {
        port.postMessage({
          type: 'read-error',
          id: data?.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  );
  port.start();
}

async function handle(request: StorageRequest): Promise<void> {
  if (request.type === 'start') {
    if (session) throw new Error('Storage Worker already started');
    if (
      !Number.isInteger(request.channelCount) ||
      request.channelCount < 1 ||
      request.channelCount > 32 ||
      ![1, 2, 3, 4].includes(request.bytesPerSample) ||
      !Number.isSafeInteger(request.sampleRate) ||
      request.sampleRate < 1
    )
      throw new Error('Invalid shared storage configuration');
    const labels = request.labels
      ? [...request.labels]
      : Array.from({ length: request.channelCount }, (_, index) => 'D' + index);
    if (labels.length !== request.channelCount || labels.some((label) => typeof label !== 'string'))
      throw new Error('Invalid shared channel labels');
    const reader = new SharedChunkReader(request.port, request.bytesPerSample);
    const created: StorageSession = {
      reader,
      channelCount: request.channelCount,
      bytesPerSample: request.bytesPerSample,
      sampleRate: request.sampleRate,
      labels,
      length: 0n,
      lastProgressAt: -Infinity,
      consumeDone: Promise.resolve(),
      state: 'open',
      reportedLength: 0n,
      readerWaitMs: 0,
      queryMs: 0,
      queryCalls: 0,
      edgeMs: 0,
      edgeCalls: 0,
      packMs: 0,
      packCalls: 0,
    };
    session = created;
    created.consumeDone = consume(created);
    return;
  }
  if (request.type === 'cancel-export') {
    exportControllers.get(request.id)?.abort();
    return;
  }
  if (!session) throw new Error('Storage Worker is not started');
  if (request.type === 'reader') {
    connectPackedReader(session, request.port);
    return;
  }
  if (request.type === 'query') {
    answerQuery(session, request);
    return;
  }
  if (request.type === 'edges') {
    answerEdges(session, request);
    return;
  }
  if (request.type === 'pack') {
    answerPack(session, request);
    return;
  }
  if (request.type === 'export-sr') {
    await exportSR(session, request);
    return;
  }
  if (!finishing) finishing = session.consumeDone;
  await finishing;
}
async function exportSR(s: StorageSession, request: Extract<StorageRequest, { type: 'export-sr' }>): Promise<void> {
  const controller = new AbortController();
  exportControllers.set(request.id, controller);
  const length = s.length;
  const store = {
    channelCount: s.channelCount,
    samplerate: s.sampleRate,
    length,
    gaps: () => [],
    readPackedRange: async (startSample: bigint, endSample: bigint, channels = s.channelCount): Promise<Uint8Array> => {
      const raw = s.reader.readRange(startSample, endSample);
      if (!raw) throw new Error('Requested capture range is not committed');
      return normalizePackedSamples(raw, s.bytesPerSample, channels);
    },
  };
  const capture = {
    name: 'capture.sr',
    store: store as unknown as Capture['store'],
    labels: [...s.labels],
    triggerSample: request.triggerSample,
    loadedMs: 0,
    logicChannelCount: s.channelCount,
    analogChannels: [],
    ...(request.acquisition ? { acquisition: request.acquisition } : {}),
  } as Capture;
  try {
    const { serializeSR } = await import('./sr.js');
    controller.signal.throwIfAborted();
    const blob = await serializeSR(
      capture,
      request.workspace,
      (fraction) => {
        if (!controller.signal.aborted) scope.postMessage({ type: 'export-sr-progress', id: request.id, fraction });
      },
      controller.signal,
    );
    if (!controller.signal.aborted) scope.postMessage({ type: 'export-sr-result', id: request.id, blob });
  } finally {
    exportControllers.delete(request.id);
  }
}
scope.onmessage = (event) => {
  void handle(event.data).catch((error) =>
    scope.postMessage({
      type: 'error',
      ...(typeof (event.data as { id?: number }).id === 'number' ? { id: (event.data as { id: number }).id } : {}),
      message: error instanceof Error ? error.message : String(error),
    }),
  );
};
