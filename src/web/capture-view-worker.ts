import type { Capture, AcquisitionResult } from './capture.js';
import type { WorkspaceSettings } from './workspace.js';
import {
  SharedCaptureError,
  SharedChunkReader,
  SHARED_SUMMARY_GROUP_SAMPLES,
  normalizePackedSamples,
  type LogicSampleBytes,
  type SharedChunkView,
} from './shared-chunks.js';

type Scope = {
  onmessage: ((event: MessageEvent<ViewRequest>) => void) | null;
  postMessage(message: ViewResponse, transfer?: Transferable[]): void;
};
const scope = globalThis as unknown as Scope;
const PAGE_GROUPS = 65_536;
const RECORD_BYTES = 8;
const SUMMARY_FOLD_FACTORS = [32, 16, 32] as const;
const MAX_SAFE_SAMPLE = BigInt(Number.MAX_SAFE_INTEGER);

type ViewRequest =
  | {
      type: 'start';
      sessionId?: number;
      port: MessagePort;
      channelCount: number;
      bytesPerSample: LogicSampleBytes;
      sampleRate?: number;
      labels?: readonly string[];
    }
  | { type: 'query'; id: number; channel: number; startSample: bigint; endSample: bigint; bins: number }
  | {
      type: 'query-many';
      id: number;
      channels: readonly number[];
      startSample: bigint;
      endSample: bigint;
      bins: number;
    }
  | { type: 'edges'; id: number; channel: number; startSample: bigint; endSample: bigint }
  | { type: 'pack'; id: number; startSample: bigint; endSample: bigint; channels: number }
  | { type: 'reader'; port: MessagePort }
  | {
      type: 'export-sr';
      id: number;
      workspace?: WorkspaceSettings;
      triggerSample: bigint;
      acquisition?: AcquisitionResult;
    }
  | { type: 'cancel-export'; id: number }
  | { type: 'reset' }
  | { type: 'finish' };
type ViewChannelResult = {
  channel: number;
  low: Uint8Array;
  high: Uint8Array;
  edge: Uint8Array;
  packed: Uint8Array;
  points?: Uint8Array;
};
type ViewMetrics = {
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
type ViewResponse =
  | { type: 'progress'; sessionId?: number; length: bigint; summaryBytes: number }
  | {
      type: 'query-result';
      sessionId?: number;
      id: number;
      channel: number;
      startSample: bigint;
      endSample: bigint;
      availableEnd: bigint;
      bins: number;
      low: Uint8Array;
      high: Uint8Array;
      edge: Uint8Array;
      packed: Uint8Array;
      points?: Uint8Array;
    }
  | {
      type: 'query-many-result';
      sessionId?: number;
      id: number;
      startSample: bigint;
      endSample: bigint;
      availableEnd: bigint;
      bins: number;
      results: readonly ViewChannelResult[];
    }
  | {
      type: 'edges-result';
      sessionId?: number;
      id: number;
      channel: number;
      startSample: bigint;
      endSample: bigint;
      edges: bigint[];
    }
  | { type: 'pack-result'; sessionId?: number; id: number; data: Uint8Array }
  | { type: 'export-sr-result'; sessionId?: number; id: number; blob: Blob }
  | { type: 'export-sr-progress'; sessionId?: number; id: number; fraction: number }
  | {
      type: 'done';
      sessionId?: number;
      state: 'complete' | 'stopped' | 'error';
      length: bigint;
      error?: string;
      summaryBytes: number;
      metrics: ViewMetrics;
    }
  | { type: 'error'; sessionId?: number; id?: number; message: string };

type SummaryPage = { buffer: ArrayBuffer; view: Uint32Array };
type SummaryLevel = { groupSamples: number; foldFactor: number; pages: Map<number, SummaryPage>; count: number };
type SummaryFold = { count: number; ones: number; zeros: number };
type MaskAcc = { ones: number; zeros: number };
type ChunkCursor = { view: SharedChunkView | null; start: number; end: number };
type ViewSession = {
  sessionId?: number;
  reader: SharedChunkReader;
  channelCount: number;
  bytesPerSample: LogicSampleBytes;
  sampleRate: number;
  labels: string[];
  length: bigint;
  groupCount: number;
  ones: number;
  zeros: number;
  levels: SummaryLevel[];
  folds: SummaryFold[];
  summaryBytes: number;
  lastProgressAt: number;
  reportedLength: bigint;
  consumeDone: Promise<void>;
  state: 'open' | 'complete' | 'stopped' | 'error';
  error?: string;
  closed: boolean;
  readerWaitMs: number;
  summaryMs: number;
  processCalls: number;
  queryMs: number;
  queryCalls: number;
  edgeMs: number;
  edgeCalls: number;
  packMs: number;
  packCalls: number;
};
let session: ViewSession | null = null;
let finishing: Promise<void> | null = null;
const exportControllers = new Map<number, AbortController>();
const readerPorts = new Set<MessagePort>();
const taskYieldChannel = new MessageChannel();
let taskYieldResolve: (() => void) | null = null;
taskYieldChannel.port1.onmessage = () => {
  const resolve = taskYieldResolve;
  taskYieldResolve = null;
  resolve?.();
};
function yieldWorkerTask(): Promise<void> {
  return new Promise((resolve) => {
    taskYieldResolve = resolve;
    taskYieldChannel.port2.postMessage(0);
  });
}

function maskFor(channel: number): number {
  return 1 << channel;
}
function pageFor(s: ViewSession, level: number, group: number): Uint32Array {
  const pages = s.levels[level]!.pages,
    pageIndex = group >>> 16,
    existing = pages.get(pageIndex);
  if (existing) return existing.view;
  const buffer = new ArrayBuffer(PAGE_GROUPS * RECORD_BYTES),
    view = new Uint32Array(buffer);
  pages.set(pageIndex, { buffer, view });
  s.summaryBytes += buffer.byteLength;
  return view;
}
function writeRecord(s: ViewSession, level: number, group: number, ones: number, zeros: number): void {
  const page = pageFor(s, level, group),
    offset = (group & 0xffff) << 1;
  page[offset] = ones >>> 0;
  page[offset + 1] = zeros >>> 0;
}
function foldRecord(s: ViewSession, level: number, ones: number, zeros: number): void {
  if (level >= s.levels.length) return;
  const fold = s.folds[level]!;
  if (!fold.count) {
    fold.ones = 0;
    fold.zeros = 0;
  }
  fold.ones = (fold.ones | ones) >>> 0;
  fold.zeros = (fold.zeros | zeros) >>> 0;
  fold.count++;
  if (fold.count !== s.levels[level]!.foldFactor) return;
  writeLevelRecord(s, level, fold.ones, fold.zeros);
  fold.count = 0;
}
function writeLevelRecord(s: ViewSession, level: number, ones: number, zeros: number): void {
  const target = s.levels[level]!;
  writeRecord(s, level, target.count, ones, zeros);
  target.count++;
  foldRecord(s, level + 1, ones, zeros);
}
function createLevels(): SummaryLevel[] {
  let groupSamples = SHARED_SUMMARY_GROUP_SAMPLES;
  const levels: SummaryLevel[] = [{ groupSamples, foldFactor: 0, pages: new Map(), count: 0 }];
  for (const foldFactor of SUMMARY_FOLD_FACTORS) {
    groupSamples *= foldFactor;
    levels.push({ groupSamples, foldFactor, pages: new Map(), count: 0 });
  }
  return levels;
}
function report(s: ViewSession, force = false): void {
  if (s.closed || session !== s) return;
  const now = performance.now();
  if (force || (s.length > 0n && s.reportedLength === 0n) || now - s.lastProgressAt >= 33) {
    s.lastProgressAt = now;
    s.reportedLength = s.length;
    scope.postMessage({
      type: 'progress',
      ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
      length: s.length,
      summaryBytes: s.summaryBytes,
    });
  }
}
function completeSummaryGroup(s: ViewSession): void {
  writeLevelRecord(s, 0, s.ones, s.zeros);
  s.groupCount = 0;
}
function processPart8(s: ViewSession, data: Uint8Array, count: number): void {
  const words = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2) : null;
  let index = 0;
  while (index < count) {
    const span = Math.min(count - index, SHARED_SUMMARY_GROUP_SAMPLES - s.groupCount),
      end = index + span;
    if (!s.groupCount) {
      s.ones = 0;
      s.zeros = 0;
    }
    let ones = s.ones,
      zeros = s.zeros,
      at = index;
    if (words) {
      while (at < end && (at & 3) !== 0) {
        const value = data[at++]!;
        ones |= value;
        zeros |= ~value & 0xff;
      }
      const wordEnd = end >>> 2;
      let word = at >>> 2;
      if (word < wordEnd) {
        let wOr = 0,
          wAnd = -1;
        const unrollEnd = wordEnd - 3;
        while (word < unrollEnd) {
          const w0 = words[word]!,
            w1 = words[word + 1]!,
            w2 = words[word + 2]!,
            w3 = words[word + 3]!;
          wOr |= w0 | w1 | w2 | w3;
          wAnd &= w0 & w1 & w2 & w3;
          word += 4;
        }
        while (word < wordEnd) {
          const w = words[word++]!;
          wOr |= w;
          wAnd &= w;
        }
        wOr |= wOr >>> 16;
        wOr |= wOr >>> 8;
        wAnd &= wAnd >>> 16;
        wAnd &= wAnd >>> 8;
        ones |= wOr & 0xff;
        zeros |= ~wAnd & 0xff;
        at = wordEnd << 2;
      }
    }
    while (at < end) {
      const value = data[at++]!;
      ones |= value;
      zeros |= ~value & 0xff;
    }
    s.ones = ones;
    s.zeros = zeros;
    s.groupCount += span;
    index = end;
    if (s.groupCount === SHARED_SUMMARY_GROUP_SAMPLES) completeSummaryGroup(s);
  }
}
function processPart16(s: ViewSession, data: Uint8Array, count: number): void {
  const words = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2) : null;
  const shorts = data.byteOffset % 2 === 0 ? new Uint16Array(data.buffer, data.byteOffset, count) : null;
  let index = 0;
  while (index < count) {
    const span = Math.min(count - index, SHARED_SUMMARY_GROUP_SAMPLES - s.groupCount),
      end = index + span;
    if (!s.groupCount) {
      s.ones = 0;
      s.zeros = 0;
    }
    let ones = s.ones,
      zeros = s.zeros,
      at = index;
    if (words && shorts) {
      if (at < end && (at & 1) !== 0) {
        const value = shorts[at++]!;
        ones |= value;
        zeros |= ~value & 0xffff;
      }
      const wordEnd = end >>> 1;
      let word = at >>> 1;
      if (word < wordEnd) {
        let wOr = 0,
          wAnd = -1;
        const unrollEnd = wordEnd - 3;
        while (word < unrollEnd) {
          const w0 = words[word]!,
            w1 = words[word + 1]!,
            w2 = words[word + 2]!,
            w3 = words[word + 3]!;
          wOr |= w0 | w1 | w2 | w3;
          wAnd &= w0 & w1 & w2 & w3;
          word += 4;
        }
        while (word < wordEnd) {
          const w = words[word++]!;
          wOr |= w;
          wAnd &= w;
        }
        ones |= (wOr | (wOr >>> 16)) & 0xffff;
        zeros |= ~(wAnd & (wAnd >>> 16)) & 0xffff;
        at = wordEnd << 1;
      }
      while (at < end) {
        const value = shorts[at++]!;
        ones |= value;
        zeros |= ~value & 0xffff;
      }
    } else if (shorts) {
      for (; at < end; at++) {
        const value = shorts[at]!;
        ones |= value;
        zeros |= ~value & 0xffff;
      }
    } else {
      for (; at < end; at++) {
        const value = data[at * 2]! | (data[at * 2 + 1]! << 8);
        ones |= value;
        zeros |= ~value & 0xffff;
      }
    }
    s.ones = ones;
    s.zeros = zeros;
    s.groupCount += span;
    index = end;
    if (s.groupCount === SHARED_SUMMARY_GROUP_SAMPLES) completeSummaryGroup(s);
  }
}
function processPart24(s: ViewSession, data: Uint8Array, count: number): void {
  let index = 0;
  while (index < count) {
    const span = Math.min(count - index, SHARED_SUMMARY_GROUP_SAMPLES - s.groupCount),
      end = index + span;
    if (!s.groupCount) {
      s.ones = 0;
      s.zeros = 0;
    }
    let ones = s.ones,
      zeros = s.zeros;
    for (let at = index, offset = index * 3; at < end; at++, offset += 3) {
      const value = data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16);
      ones |= value;
      zeros |= ~value & 0xffffff;
    }
    s.ones = ones;
    s.zeros = zeros;
    s.groupCount += span;
    index = end;
    if (s.groupCount === SHARED_SUMMARY_GROUP_SAMPLES) completeSummaryGroup(s);
  }
}
function processPart32(s: ViewSession, data: Uint8Array, count: number): void {
  const words = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, count) : null;
  let index = 0;
  while (index < count) {
    const span = Math.min(count - index, SHARED_SUMMARY_GROUP_SAMPLES - s.groupCount),
      end = index + span;
    if (!s.groupCount) {
      s.ones = 0;
      s.zeros = 0;
    }
    let ones = s.ones,
      zeros = s.zeros;
    if (words) {
      let wOr = 0,
        wAnd = -1,
        at = index;
      const unrollEnd = end - 3;
      while (at < unrollEnd) {
        const w0 = words[at]!,
          w1 = words[at + 1]!,
          w2 = words[at + 2]!,
          w3 = words[at + 3]!;
        wOr |= w0 | w1 | w2 | w3;
        wAnd &= w0 & w1 & w2 & w3;
        at += 4;
      }
      while (at < end) {
        const w = words[at++]!;
        wOr |= w;
        wAnd &= w;
      }
      ones = (ones | wOr) >>> 0;
      zeros = (zeros | ~wAnd) >>> 0;
    } else {
      for (let at = index, offset = index * 4; at < end; at++, offset += 4) {
        const value =
          (data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16) | (data[offset + 3]! << 24)) >>> 0;
        ones = (ones | value) >>> 0;
        zeros = (zeros | ~value) >>> 0;
      }
    }
    s.ones = ones;
    s.zeros = zeros;
    s.groupCount += span;
    index = end;
    if (s.groupCount === SHARED_SUMMARY_GROUP_SAMPLES) completeSummaryGroup(s);
  }
}
function processPart(s: ViewSession, data: Uint8Array): void {
  if (data.length % s.bytesPerSample) throw new Error('Shared block has a partial sample');
  const count = data.length / s.bytesPerSample;
  if (s.bytesPerSample === 1) processPart8(s, data, count);
  else if (s.bytesPerSample === 2) processPart16(s, data, count);
  else if (s.bytesPerSample === 3) processPart24(s, data, count);
  else processPart32(s, data, count);
  s.length += BigInt(count);
  if (s.groupCount) writeRecord(s, 0, s.levels[0]!.count, s.ones, s.zeros);
  report(s);
}

function seekCursor(s: ViewSession, cur: ChunkCursor, pos: number): SharedChunkView {
  if (cur.view && pos >= cur.start && pos < cur.end) return cur.view;
  const loc = s.reader.getChunkAt(BigInt(pos));
  if (!loc) throw new Error(`Shared sample ${pos} is not committed`);
  cur.view = loc.view;
  cur.start = Number(loc.view.chunk.startSample);
  cur.end = cur.start + loc.committed;
  return loc.view;
}
function readSampleNum(s: ViewSession, cur: ChunkCursor, pos: number): number {
  const view = seekCursor(s, cur, pos);
  const off = pos - cur.start;
  const width = s.bytesPerSample;
  if (width === 1) return view.bytes[off]!;
  if (width === 2) return view.shorts16[off]!;
  if (width === 4) return view.words32[off]! >>> 0;
  const bOff = off * 3;
  return (view.bytes[bOff]! | (view.bytes[bOff + 1]! << 8) | (view.bytes[bOff + 2]! << 16)) >>> 0;
}
function readSampleBig(s: ViewSession, pos: bigint): number {
  const value = s.reader.readSample(pos);
  if (value === null) throw new Error(`Shared sample ${pos} is not committed`);
  return value;
}

function scanChunkSliceMask(
  view: SharedChunkView,
  width: LogicSampleBytes,
  off: number,
  offEnd: number,
  out: MaskAcc,
): void {
  if (width === 1) {
    const bytes = view.bytes,
      words = view.words32;
    let ones = out.ones,
      zeros = out.zeros,
      at = off;
    while (at < offEnd && (at & 3) !== 0) {
      const v = bytes[at++]!;
      ones |= v;
      zeros |= ~v & 0xff;
    }
    const wordEnd = offEnd >>> 2;
    let word = at >>> 2;
    if (word < wordEnd) {
      let wOr = 0,
        wAnd = -1;
      const unrollEnd = wordEnd - 3;
      while (word < unrollEnd) {
        const w0 = words[word]!,
          w1 = words[word + 1]!,
          w2 = words[word + 2]!,
          w3 = words[word + 3]!;
        wOr |= w0 | w1 | w2 | w3;
        wAnd &= w0 & w1 & w2 & w3;
        word += 4;
      }
      while (word < wordEnd) {
        const w = words[word++]!;
        wOr |= w;
        wAnd &= w;
      }
      wOr |= wOr >>> 16;
      wOr |= wOr >>> 8;
      wAnd &= wAnd >>> 16;
      wAnd &= wAnd >>> 8;
      ones |= wOr & 0xff;
      zeros |= ~wAnd & 0xff;
      at = wordEnd << 2;
    }
    while (at < offEnd) {
      const v = bytes[at++]!;
      ones |= v;
      zeros |= ~v & 0xff;
    }
    out.ones = ones;
    out.zeros = zeros;
  } else if (width === 2) {
    const shorts = view.shorts16,
      words = view.words32;
    let ones = out.ones,
      zeros = out.zeros,
      at = off;
    if (at < offEnd && (at & 1) !== 0) {
      const v = shorts[at++]!;
      ones |= v;
      zeros |= ~v & 0xffff;
    }
    const wordEnd = offEnd >>> 1;
    let word = at >>> 1;
    if (word < wordEnd) {
      let wOr = 0,
        wAnd = -1;
      const unrollEnd = wordEnd - 3;
      while (word < unrollEnd) {
        const w0 = words[word]!,
          w1 = words[word + 1]!,
          w2 = words[word + 2]!,
          w3 = words[word + 3]!;
        wOr |= w0 | w1 | w2 | w3;
        wAnd &= w0 & w1 & w2 & w3;
        word += 4;
      }
      while (word < wordEnd) {
        const w = words[word++]!;
        wOr |= w;
        wAnd &= w;
      }
      ones |= (wOr | (wOr >>> 16)) & 0xffff;
      zeros |= ~(wAnd & (wAnd >>> 16)) & 0xffff;
      at = wordEnd << 1;
    }
    while (at < offEnd) {
      const v = shorts[at++]!;
      ones |= v;
      zeros |= ~v & 0xffff;
    }
    out.ones = ones;
    out.zeros = zeros;
  } else if (width === 4) {
    const words = view.words32;
    let wOr = 0,
      wAnd = -1,
      at = off;
    const unrollEnd = offEnd - 3;
    while (at < unrollEnd) {
      const w0 = words[at]!,
        w1 = words[at + 1]!,
        w2 = words[at + 2]!,
        w3 = words[at + 3]!;
      wOr |= w0 | w1 | w2 | w3;
      wAnd &= w0 & w1 & w2 & w3;
      at += 4;
    }
    while (at < offEnd) {
      const w = words[at++]!;
      wOr |= w;
      wAnd &= w;
    }
    out.ones = (out.ones | wOr) >>> 0;
    out.zeros = (out.zeros | ~wAnd) >>> 0;
  } else {
    const bytes = view.bytes;
    let ones = out.ones,
      zeros = out.zeros;
    for (let i = off, bOff = off * 3; i < offEnd; i++, bOff += 3) {
      const v = bytes[bOff]! | (bytes[bOff + 1]! << 8) | (bytes[bOff + 2]! << 16);
      ones |= v;
      zeros |= ~v & 0xffffff;
    }
    out.ones = ones;
    out.zeros = zeros;
  }
}

function scanRawMaskNum(s: ViewSession, cur: ChunkCursor, start: number, end: number, out: MaskAcc): void {
  const width = s.bytesPerSample;
  let pos = start;
  while (pos < end) {
    const view = seekCursor(s, cur, pos);
    const sliceEnd = end < cur.end ? end : cur.end;
    scanChunkSliceMask(view, width, pos - cur.start, sliceEnd - cur.start, out);
    pos = sliceEnd;
  }
}
function scanRawMaskBig(s: ViewSession, start: bigint, end: bigint, out: MaskAcc): void {
  const width = s.bytesPerSample;
  let pos = start;
  while (pos < end) {
    const loc = s.reader.getChunkAt(pos);
    if (!loc) throw new Error(`Shared sample ${pos} is not committed`);
    const count = Math.min(loc.committed - loc.offset, Number(end - pos));
    scanChunkSliceMask(loc.view, width, loc.offset, loc.offset + count, out);
    pos += BigInt(count);
  }
}

function addSummaryRecord(s: ViewSession, level: number, group: number, out: MaskAcc): boolean {
  const target = s.levels[level]!;
  if (group < 0 || group >= target.count) return false;
  const page = target.pages.get(group >>> 16);
  if (!page) return false;
  const offset = (group & 0xffff) << 1;
  out.ones = (out.ones | page.view[offset]!) >>> 0;
  out.zeros = (out.zeros | page.view[offset + 1]!) >>> 0;
  return true;
}

function scanRangeMaskNum(
  s: ViewSession,
  cur: ChunkCursor,
  start: number,
  end: number,
  level: number,
  approximate: boolean,
  out: MaskAcc,
): void {
  if (start >= end) return;
  const step = s.levels[level]!.groupSamples;
  const aligned = Math.ceil(start / step) * step;
  if (level > 0) {
    if (aligned > start) {
      const edgeEnd = aligned < end ? aligned : end;
      scanRangeMaskNum(s, cur, start, edgeEnd, level - 1, approximate, out);
      start = edgeEnd;
    }
    while (start + step <= end) {
      if (!addSummaryRecord(s, level, Math.floor(start / step), out)) break;
      start += step;
    }
    if (start < end) scanRangeMaskNum(s, cur, start, end, level - 1, approximate, out);
    return;
  }
  if (aligned > start) {
    const edgeEnd = aligned < end ? aligned : end;
    if (!approximate || !addSummaryRecord(s, 0, Math.floor(start / step), out))
      scanRawMaskNum(s, cur, start, edgeEnd, out);
    start = edgeEnd;
  }
  while (start + step <= end) {
    if (!addSummaryRecord(s, 0, Math.floor(start / step), out)) break;
    start += step;
  }
  if (start < end) {
    if (!approximate || !addSummaryRecord(s, 0, Math.floor(start / step), out)) scanRawMaskNum(s, cur, start, end, out);
  }
}

function alignUpBig(position: bigint, step: bigint): bigint {
  const remainder = position % step;
  return remainder ? position + step - remainder : position;
}
function scanRangeMaskBig(s: ViewSession, start: bigint, end: bigint, level: number, out: MaskAcc): void {
  if (start >= end) return;
  const step = BigInt(s.levels[level]!.groupSamples),
    aligned = alignUpBig(start, step);
  if (level > 0) {
    if (aligned > start) {
      const edgeEnd = aligned < end ? aligned : end;
      scanRangeMaskBig(s, start, edgeEnd, level - 1, out);
      start = edgeEnd;
    }
    while (start + step <= end) {
      if (!addSummaryRecord(s, level, Number(start / step), out)) break;
      start += step;
    }
    if (start < end) scanRangeMaskBig(s, start, end, level - 1, out);
    return;
  }
  if (aligned > start) {
    const edgeEnd = aligned < end ? aligned : end;
    scanRawMaskBig(s, start, edgeEnd, out);
    start = edgeEnd;
  }
  while (start + step <= end) {
    if (!addSummaryRecord(s, 0, Number(start / step), out)) break;
    start += step;
  }
  if (start < end) scanRawMaskBig(s, start, end, out);
}

function extractPointsMany(
  s: ViewSession,
  cur: ChunkCursor,
  start: number,
  end: number,
  bits: readonly number[],
  results: readonly ViewChannelResult[],
): void {
  const count = end - start;
  const channelCount = results.length;
  const buffers = results.map((res) => {
    const buf = new Uint8Array(count);
    res.points = buf;
    return buf;
  });
  const width = s.bytesPerSample;
  let dst = 0,
    pos = start;
  while (pos < end) {
    const view = seekCursor(s, cur, pos);
    const sliceEnd = end < cur.end ? end : cur.end;
    const off = pos - cur.start;
    const offEnd = sliceEnd - cur.start;
    if (width === 1) {
      const bytes = view.bytes;
      for (let i = off; i < offEnd; i++, dst++) {
        const v = bytes[i]!;
        for (let c = 0; c < channelCount; c++) buffers[c]![dst] = (v & bits[c]!) !== 0 ? 1 : 0;
      }
    } else if (width === 2) {
      const shorts = view.shorts16;
      for (let i = off; i < offEnd; i++, dst++) {
        const v = shorts[i]!;
        for (let c = 0; c < channelCount; c++) buffers[c]![dst] = (v & bits[c]!) !== 0 ? 1 : 0;
      }
    } else if (width === 4) {
      const words = view.words32;
      for (let i = off; i < offEnd; i++, dst++) {
        const v = words[i]!;
        for (let c = 0; c < channelCount; c++) buffers[c]![dst] = (v & bits[c]!) !== 0 ? 1 : 0;
      }
    } else {
      const bytes = view.bytes;
      for (let i = off, bOff = off * 3; i < offEnd; i++, bOff += 3, dst++) {
        const v = bytes[bOff]! | (bytes[bOff + 1]! << 8) | (bytes[bOff + 2]! << 16);
        for (let c = 0; c < channelCount; c++) buffers[c]![dst] = (v & bits[c]!) !== 0 ? 1 : 0;
      }
    }
    pos = sliceEnd;
  }
}

function extractPointsBig(s: ViewSession, start: bigint, end: bigint, bit: number): Uint8Array | undefined {
  const count = Number(end - start);
  const points = new Uint8Array(count);
  const width = s.bytesPerSample;
  let dst = 0,
    pos = start;
  while (pos < end) {
    const loc = s.reader.getChunkAt(pos);
    if (!loc) return undefined;
    const take = Math.min(loc.committed - loc.offset, Number(end - pos));
    const off = loc.offset,
      offEnd = off + take;
    if (width === 1) {
      const bytes = loc.view.bytes;
      for (let i = off; i < offEnd; i++, dst++) points[dst] = (bytes[i]! & bit) !== 0 ? 1 : 0;
    } else if (width === 2) {
      const shorts = loc.view.shorts16;
      for (let i = off; i < offEnd; i++, dst++) points[dst] = (shorts[i]! & bit) !== 0 ? 1 : 0;
    } else if (width === 4) {
      const words = loc.view.words32;
      for (let i = off; i < offEnd; i++, dst++) points[dst] = (words[i]! & bit) !== 0 ? 1 : 0;
    } else {
      const bytes = loc.view.bytes;
      for (let i = off, bOff = off * 3; i < offEnd; i++, bOff += 3, dst++)
        points[dst] = ((bytes[bOff]! | (bytes[bOff + 1]! << 8) | (bytes[bOff + 2]! << 16)) & bit) !== 0 ? 1 : 0;
    }
    pos += BigInt(take);
  }
  return points;
}

function answerQueryNumbers(
  s: ViewSession,
  request: Extract<ViewRequest, { type: 'query' }>,
  begin: bigint,
  finish: bigint,
): void {
  const start = Number(begin),
    end = Number(finish),
    availableEnd = Math.min(end, Number(s.length)),
    bins = request.bins;
  const low = new Uint8Array(bins).fill(1),
    high = new Uint8Array(bins),
    edge = new Uint8Array(bins),
    packed = new Uint8Array(bins).fill(8);
  let points: Uint8Array | undefined;
  if (start < availableEnd) {
    const width = end - start,
      bit = maskFor(request.channel),
      binSpan = width / bins,
      approximate = binSpan >= SHARED_SUMMARY_GROUP_SAMPLES;
    let level = s.levels.length - 1;
    while (level > 0 && (s.levels[level]!.groupSamples > binSpan || !s.levels[level]!.count)) level--;
    const cur: ChunkCursor = { view: null, start: 0, end: 0 };
    const acc: MaskAcc = { ones: 0, zeros: 0 };
    for (let index = 0; index < bins; index++) {
      const a = start + Math.floor(width * (index / bins));
      const b = index + 1 === bins ? end : start + Math.floor(width * ((index + 1) / bins));
      if (a >= availableEnd) break;
      const boundedB = b > availableEnd ? availableEnd : b,
        queryEnd = boundedB > a ? boundedB : a + 1;
      acc.ones = 0;
      acc.zeros = 0;
      scanRangeMaskNum(s, cur, a, queryEnd, level, approximate, acc);
      const firstVal = readSampleNum(s, cur, a);
      const prevVal = a > 0 ? readSampleNum(s, cur, a - 1) : firstVal;
      const edgeMask = (acc.ones & acc.zeros) | (firstVal ^ prevVal);
      const h = (acc.ones & bit) !== 0 ? 1 : 0;
      const l = (acc.zeros & bit) !== 0 ? 0 : 1;
      const e = (edgeMask & bit) !== 0 ? 1 : 0;
      low[index] = l;
      high[index] = h;
      edge[index] = e;
      packed[index] = h | (l << 1) | (e << 2);
    }
    if (availableEnd - start <= bins) {
      const single: ViewChannelResult = { channel: request.channel, low, high, edge, packed };
      extractPointsMany(s, cur, start, availableEnd, [bit], [single]);
      points = single.points;
    }
  }
  scope.postMessage(
    {
      type: 'query-result',
      ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
      id: request.id,
      channel: request.channel,
      startSample: begin,
      endSample: BigInt(end),
      availableEnd: BigInt(availableEnd),
      bins,
      low,
      high,
      edge,
      packed,
      ...(points ? { points } : {}),
    },
    [low.buffer, high.buffer, edge.buffer, packed.buffer, ...(points ? [points.buffer] : [])],
  );
}

function answerQueryManyNumbers(
  s: ViewSession,
  request: Extract<ViewRequest, { type: 'query-many' }>,
  begin: bigint,
  finish: bigint,
): void {
  const start = Number(begin),
    end = Number(finish),
    availableEnd = Math.min(end, Number(s.length)),
    bins = request.bins,
    bits = request.channels.map(maskFor),
    channelCount = bits.length;
  const results: ViewChannelResult[] = request.channels.map((channel) => ({
    channel,
    low: new Uint8Array(bins).fill(1),
    high: new Uint8Array(bins),
    edge: new Uint8Array(bins),
    packed: new Uint8Array(bins).fill(8),
  }));
  if (start < availableEnd) {
    const width = end - start,
      binSpan = width / bins,
      approximate = binSpan >= SHARED_SUMMARY_GROUP_SAMPLES;
    let level = s.levels.length - 1;
    while (level > 0 && (s.levels[level]!.groupSamples > binSpan || !s.levels[level]!.count)) level--;
    const cur: ChunkCursor = { view: null, start: 0, end: 0 };
    const acc: MaskAcc = { ones: 0, zeros: 0 };
    for (let index = 0; index < bins; index++) {
      const a = start + Math.floor(width * (index / bins));
      const b = index + 1 === bins ? end : start + Math.floor(width * ((index + 1) / bins));
      if (a >= availableEnd) break;
      const boundedB = b > availableEnd ? availableEnd : b,
        queryEnd = boundedB > a ? boundedB : a + 1;
      acc.ones = 0;
      acc.zeros = 0;
      scanRangeMaskNum(s, cur, a, queryEnd, level, approximate, acc);
      const firstVal = readSampleNum(s, cur, a);
      const prevVal = a > 0 ? readSampleNum(s, cur, a - 1) : firstVal;
      const ones = acc.ones,
        zeros = acc.zeros,
        edgeMask = (ones & zeros) | (firstVal ^ prevVal);
      for (let c = 0; c < channelCount; c++) {
        const bit = bits[c]!,
          res = results[c]!;
        const h = (ones & bit) !== 0 ? 1 : 0;
        const l = (zeros & bit) !== 0 ? 0 : 1;
        const e = (edgeMask & bit) !== 0 ? 1 : 0;
        res.low[index] = l;
        res.high[index] = h;
        res.edge[index] = e;
        res.packed[index] = h | (l << 1) | (e << 2);
      }
    }
    if (availableEnd - start <= bins) extractPointsMany(s, cur, start, availableEnd, bits, results);
  }
  const transfer: Transferable[] = [];
  for (const result of results)
    transfer.push(
      result.low.buffer,
      result.high.buffer,
      result.edge.buffer,
      result.packed.buffer,
      ...(result.points ? [result.points.buffer] : []),
    );
  scope.postMessage(
    {
      type: 'query-many-result',
      ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
      id: request.id,
      startSample: begin,
      endSample: BigInt(end),
      availableEnd: BigInt(availableEnd),
      bins,
      results,
    },
    transfer,
  );
}

function answerQuery(s: ViewSession, request: Extract<ViewRequest, { type: 'query' }>): void {
  if (!Number.isInteger(request.channel) || request.channel < 0 || request.channel >= s.channelCount)
    throw new RangeError('channel out of range');
  if (!Number.isSafeInteger(request.bins) || request.bins < 1) throw new RangeError('bins must be positive');
  const start = request.startSample < 0n ? 0n : request.startSample;
  const end = request.endSample > start ? request.endSample : start;
  if (end <= MAX_SAFE_SAMPLE && s.length <= MAX_SAFE_SAMPLE) {
    answerQueryNumbers(s, request, start, end);
    return;
  }
  const availableEnd = end > s.length ? s.length : end,
    bins = request.bins;
  const low = new Uint8Array(bins).fill(1),
    high = new Uint8Array(bins),
    edge = new Uint8Array(bins),
    packed = new Uint8Array(bins).fill(8);
  let points: Uint8Array | undefined;
  if (start < availableEnd) {
    const width = end - start,
      divisor = BigInt(bins),
      bit = maskFor(request.channel);
    let level = s.levels.length - 1;
    while (level > 0 && !s.levels[level]!.count) level--;
    const acc: MaskAcc = { ones: 0, zeros: 0 };
    for (let index = 0; index < bins; index++) {
      const a = start + (width * BigInt(index)) / divisor;
      const b = index + 1 === bins ? end : start + (width * BigInt(index + 1)) / divisor;
      if (a >= availableEnd) continue;
      const boundedB = b > availableEnd ? availableEnd : b,
        queryEnd = boundedB > a ? boundedB : a + 1n;
      acc.ones = 0;
      acc.zeros = 0;
      scanRangeMaskBig(s, a, queryEnd, level, acc);
      const firstVal = readSampleBig(s, a);
      const prevVal = a > 0n ? readSampleBig(s, a - 1n) : firstVal;
      const edgeMask = (acc.ones & acc.zeros) | (firstVal ^ prevVal);
      const h = (acc.ones & bit) !== 0 ? 1 : 0;
      const l = (acc.zeros & bit) !== 0 ? 0 : 1;
      const e = (edgeMask & bit) !== 0 ? 1 : 0;
      low[index] = l;
      high[index] = h;
      edge[index] = e;
      packed[index] = h | (l << 1) | (e << 2);
    }
    if (availableEnd - start <= BigInt(bins)) points = extractPointsBig(s, start, availableEnd, bit);
  }
  scope.postMessage(
    {
      type: 'query-result',
      ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
      id: request.id,
      channel: request.channel,
      startSample: start,
      endSample: end,
      availableEnd,
      bins,
      low,
      high,
      edge,
      packed,
      ...(points ? { points } : {}),
    },
    [low.buffer, high.buffer, edge.buffer, packed.buffer, ...(points ? [points.buffer] : [])],
  );
}

function answerQueryMany(s: ViewSession, request: Extract<ViewRequest, { type: 'query-many' }>): void {
  if (
    !request.channels.length ||
    request.channels.some((channel) => !Number.isInteger(channel) || channel < 0 || channel >= s.channelCount) ||
    new Set(request.channels).size !== request.channels.length
  )
    throw new RangeError('channels out of range');
  if (!Number.isSafeInteger(request.bins) || request.bins < 1) throw new RangeError('bins must be positive');
  const start = request.startSample < 0n ? 0n : request.startSample,
    end = request.endSample > start ? request.endSample : start;
  if (end > MAX_SAFE_SAMPLE || s.length > MAX_SAFE_SAMPLE)
    throw new RangeError('batch query requires safe sample positions');
  answerQueryManyNumbers(s, request, start, end);
}

function answerEdges(s: ViewSession, request: Extract<ViewRequest, { type: 'edges' }>): void {
  const start = request.startSample < 1n ? 1n : request.startSample,
    end = request.endSample > s.length ? s.length : request.endSample;
  if (!Number.isInteger(request.channel) || request.channel < 0 || request.channel >= s.channelCount)
    throw new RangeError('channel out of range');
  const bit = maskFor(request.channel),
    output: bigint[] = [];
  if (start < end) {
    let previous = readSampleBig(s, start - 1n) & bit;
    const width = s.bytesPerSample;
    const mask4 = width === 1 ? (bit * 0x01010101) >>> 0 : 0;
    for (let pos = start; pos < end;) {
      const loc = s.reader.getChunkAt(pos);
      if (!loc) throw new Error(`Shared sample ${pos} is not committed`);
      const count = Math.min(loc.committed - loc.offset, Number(end - pos));
      const baseOff = loc.offset,
        endOff = baseOff + count;
      if (width === 1) {
        const bytes = loc.view.bytes,
          words = loc.view.words32;
        let i = baseOff;
        while (i < endOff) {
          if ((i & 3) === 0 && i + 4 <= endOff) {
            const target4 = previous ? mask4 : 0;
            let word = i >>> 2;
            const wordEnd = endOff >>> 2;
            while (word < wordEnd && (words[word]! & mask4) >>> 0 === target4) word++;
            i = word << 2;
            if (i >= endOff) break;
          }
          const val = bytes[i]! & bit;
          if (val !== previous) {
            output.push(pos + BigInt(i - baseOff));
            previous = val;
          }
          i++;
        }
      } else if (width === 2) {
        const shorts = loc.view.shorts16;
        for (let i = baseOff; i < endOff; i++) {
          const val = shorts[i]! & bit;
          if (val !== previous) {
            output.push(pos + BigInt(i - baseOff));
            previous = val;
          }
        }
      } else if (width === 4) {
        const words = loc.view.words32;
        for (let i = baseOff; i < endOff; i++) {
          const val = words[i]! & bit;
          if (val !== previous) {
            output.push(pos + BigInt(i - baseOff));
            previous = val;
          }
        }
      } else {
        const bytes = loc.view.bytes;
        for (let i = baseOff, bOff = baseOff * 3; i < endOff; i++, bOff += 3) {
          const val = (bytes[bOff]! | (bytes[bOff + 1]! << 8) | (bytes[bOff + 2]! << 16)) & bit;
          if (val !== previous) {
            output.push(pos + BigInt(i - baseOff));
            previous = val;
          }
        }
      }
      pos += BigInt(count);
    }
  }
  scope.postMessage({
    type: 'edges-result',
    ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
    id: request.id,
    channel: request.channel,
    startSample: start,
    endSample: end,
    edges: output,
  });
}

function answerPack(s: ViewSession, request: Extract<ViewRequest, { type: 'pack' }>): void {
  const started = performance.now();
  s.packCalls++;
  if (!Number.isInteger(request.channels) || request.channels < 1 || request.channels > s.channelCount)
    throw new RangeError('channel count out of range');
  const raw = s.reader.readRange(request.startSample, request.endSample);
  if (!raw) throw new Error('Requested capture range is not committed');
  const data = normalizePackedSamples(raw, s.bytesPerSample, request.channels);
  scope.postMessage(
    { type: 'pack-result', ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}), id: request.id, data },
    [data.buffer],
  );
  s.packMs += performance.now() - started;
}

function connectPackedReader(s: ViewSession, port: MessagePort): void {
  readerPorts.add(port);
  port.addEventListener(
    'message',
    ({
      data,
    }: MessageEvent<{ type: 'read'; id: number; startSample: bigint; endSample: bigint; channels: number }>) => {
      try {
        if (s.closed || data?.type !== 'read' || !Number.isSafeInteger(data.id)) return;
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

async function exportSR(s: ViewSession, request: Extract<ViewRequest, { type: 'export-sr' }>): Promise<void> {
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
        if (!controller.signal.aborted && !s.closed)
          scope.postMessage({
            type: 'export-sr-progress',
            ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
            id: request.id,
            fraction,
          });
      },
      controller.signal,
    );
    if (!controller.signal.aborted && !s.closed)
      scope.postMessage({
        type: 'export-sr-result',
        ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
        id: request.id,
        blob,
      });
  } finally {
    exportControllers.delete(request.id);
  }
}

function resetSession(): void {
  for (const controller of exportControllers.values()) controller.abort();
  exportControllers.clear();
  for (const port of readerPorts) port.close();
  readerPorts.clear();
  if (session) {
    session.closed = true;
    session.reader.close();
    session = null;
  }
  finishing = null;
}

async function consume(s: ViewSession): Promise<void> {
  const started = performance.now();
  let lastYield = started;
  try {
    while (!s.closed) {
      const part = await s.reader.next(1_048_576);
      if (s.closed) return;
      if (!part) {
        s.state = 'complete';
        break;
      }
      const procStarted = performance.now();
      processPart(s, part.data);
      s.summaryMs += performance.now() - procStarted;
      s.processCalls++;
      const now = performance.now();
      if (now - lastYield >= 4) {
        await yieldWorkerTask();
        if (s.closed) return;
        lastYield = performance.now();
      }
    }
  } catch (error) {
    if (s.closed) return;
    if (error instanceof SharedCaptureError) {
      s.state = error.captureState;
      s.error = error.message;
    } else {
      s.state = 'error';
      s.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (!s.closed && session === s) {
      s.readerWaitMs = performance.now() - started;
      report(s, true);
      scope.postMessage({
        type: 'done',
        ...(s.sessionId !== undefined ? { sessionId: s.sessionId } : {}),
        state: s.state === 'open' ? 'error' : s.state,
        length: s.length,
        ...(s.error ? { error: s.error } : {}),
        summaryBytes: s.summaryBytes,
        metrics: {
          readerWaitMs: s.readerWaitMs,
          summaryMs: s.summaryMs,
          processCalls: s.processCalls,
          queryMs: s.queryMs,
          queryCalls: s.queryCalls,
          edgeMs: s.edgeMs,
          edgeCalls: s.edgeCalls,
          packMs: s.packMs,
          packCalls: s.packCalls,
          samples: s.length,
          groups: s.levels[0]?.count ?? 0,
        },
      });
    }
  }
}

async function handle(request: ViewRequest): Promise<void> {
  if (request.type === 'reset') {
    resetSession();
    return;
  }
  if (request.type === 'start') {
    resetSession();
    if (
      !Number.isInteger(request.channelCount) ||
      request.channelCount < 1 ||
      request.channelCount > 32 ||
      ![1, 2, 3, 4].includes(request.bytesPerSample)
    )
      throw new Error('Invalid viewport configuration');
    const sampleRate = request.sampleRate ?? 1;
    const labels = request.labels
      ? [...request.labels]
      : Array.from({ length: request.channelCount }, (_, index) => 'D' + index);
    const reader = new SharedChunkReader(request.port, request.bytesPerSample);
    const levels = createLevels();
    const created: ViewSession = {
      sessionId: request.sessionId,
      reader,
      channelCount: request.channelCount,
      bytesPerSample: request.bytesPerSample,
      sampleRate,
      labels,
      length: 0n,
      groupCount: 0,
      ones: 0,
      zeros: 0,
      levels,
      folds: levels.map(() => ({ count: 0, ones: 0, zeros: 0 })),
      summaryBytes: 0,
      lastProgressAt: -Infinity,
      reportedLength: 0n,
      consumeDone: Promise.resolve(),
      state: 'open',
      closed: false,
      readerWaitMs: 0,
      summaryMs: 0,
      processCalls: 0,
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
  if (!session) throw new Error('Viewport Worker is not started');
  if (request.type === 'reader') {
    connectPackedReader(session, request.port);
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
  if (request.type === 'query') {
    const started = performance.now();
    session.queryCalls++;
    answerQuery(session, request);
    session.queryMs += performance.now() - started;
    return;
  }
  if (request.type === 'query-many') {
    const started = performance.now();
    session.queryCalls++;
    answerQueryMany(session, request);
    session.queryMs += performance.now() - started;
    return;
  }
  if (request.type === 'edges') {
    const started = performance.now();
    session.edgeCalls++;
    answerEdges(session, request);
    session.edgeMs += performance.now() - started;
    return;
  }
  if (!finishing) finishing = session.consumeDone;
  await finishing;
}
scope.onmessage = (event) => {
  const sid = session?.sessionId;
  void handle(event.data).catch((error) =>
    scope.postMessage({
      type: 'error',
      ...(sid !== undefined ? { sessionId: sid } : {}),
      ...(typeof (event.data as { id?: number }).id === 'number' ? { id: (event.data as { id: number }).id } : {}),
      message: error instanceof Error ? error.message : String(error),
    }),
  );
};
