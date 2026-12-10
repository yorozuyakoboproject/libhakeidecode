import type { DigitalViewRequest, DigitalViewResult } from './digital-view.js';
import type { PreparedChannelView } from './worker-store.js';
import { SHARED_RING_GROUP_SAMPLES, SharedRingReader, type SharedRingInit, type SlabView } from './shared-ring.js';

type RollingViewRequest =
  | { readonly type: 'init'; readonly sessionId?: number; readonly port: MessagePort }
  | { readonly type: 'reset' }
  | DigitalViewRequest;
type RollingViewResponse =
  | (DigitalViewResult & { readonly sessionId?: number })
  | { readonly type: 'error'; readonly sessionId?: number; readonly id?: number; readonly message: string };

type Scope = {
  onmessage: ((event: MessageEvent<RollingViewRequest>) => void) | null;
  postMessage(message: RollingViewResponse, transfer?: Transferable[]): void;
};

const scope = globalThis as unknown as Scope;
const GROUP = SHARED_RING_GROUP_SAMPLES;
const L1_FOLD = 32;
const L2_FOLD = 16;
const L1_STEP = GROUP * L1_FOLD; // 32,768
const L2_STEP = L1_STEP * L2_FOLD; // 524,288

interface SlabSummary {
  readonly l0: Uint32Array;
  readonly l1: Uint32Array;
  readonly l2: Uint32Array;
}

let reader: SharedRingReader | null = null;
let currentSessionId: number | undefined;
const summaries = new Map<number, SlabSummary>();
let summarizedTo = 0n;

function getSummary(slabIndex: number, slabSamples: number): SlabSummary {
  let entry = summaries.get(slabIndex);
  if (entry) return entry;
  const l0Count = Math.ceil(slabSamples / GROUP);
  const l1Count = Math.ceil(l0Count / L1_FOLD);
  const l2Count = Math.ceil(l1Count / L2_FOLD);
  entry = {
    l0: new Uint32Array(l0Count * 2),
    l1: new Uint32Array(l1Count * 2),
    l2: new Uint32Array(l2Count * 2),
  };
  summaries.set(slabIndex, entry);
  return entry;
}

function summarizeRawSlab(
  slab: SlabView,
  bytesPerSample: 1 | 2 | 4,
  start: number,
  end: number,
  out: [number, number],
): void {
  let ones = out[0],
    zeros = out[1];
  if (bytesPerSample === 1) {
    const bytes = slab.bytes;
    let at = start;
    while (at < end && (at & 3) !== 0) {
      const value = bytes[at++]!;
      ones |= value;
      zeros |= ~value;
    }
    const words = slab.words32;
    let w = at >>> 2;
    const wEnd = end >>> 2;
    let ones32 = 0,
      zeros32 = 0;
    const wEnd4 = w + ((wEnd - w) & ~3);
    while (w < wEnd4) {
      const a = words[w]!;
      const b = words[w + 1]!;
      const c = words[w + 2]!;
      const d = words[w + 3]!;
      ones32 |= a | b | c | d;
      zeros32 |= ~a | ~b | ~c | ~d;
      w += 4;
    }
    while (w < wEnd) {
      const v = words[w++]!;
      ones32 |= v;
      zeros32 |= ~v;
    }
    if (ones32 || zeros32) {
      ones |= (ones32 | (ones32 >>> 8) | (ones32 >>> 16) | (ones32 >>> 24)) & 0xff;
      zeros |= (zeros32 | (zeros32 >>> 8) | (zeros32 >>> 16) | (zeros32 >>> 24)) & 0xff;
    }
    at = wEnd << 2;
    while (at < end) {
      const value = bytes[at++]!;
      ones |= value;
      zeros |= ~value;
    }
    out[0] = ones & 0xff;
    out[1] = zeros & 0xff;
    return;
  }
  if (bytesPerSample === 2) {
    const shorts = slab.shorts16;
    let at = start;
    if ((at & 1) !== 0 && at < end) {
      const value = shorts[at++]!;
      ones |= value;
      zeros |= ~value;
    }
    const words = slab.words32;
    let w = at >>> 1;
    const wEnd = end >>> 1;
    let ones32 = 0,
      zeros32 = 0;
    while (w < wEnd) {
      const v = words[w++]!;
      ones32 |= v;
      zeros32 |= ~v;
    }
    if (ones32 || zeros32) {
      ones |= (ones32 | (ones32 >>> 16)) & 0xffff;
      zeros |= (zeros32 | (zeros32 >>> 16)) & 0xffff;
    }
    at = wEnd << 1;
    while (at < end) {
      const value = shorts[at++]!;
      ones |= value;
      zeros |= ~value;
    }
    out[0] = ones & 0xffff;
    out[1] = zeros & 0xffff;
    return;
  }
  const words = slab.words32;
  for (let at = start; at < end; at++) {
    const value = words[at]!;
    ones |= value;
    zeros |= ~value;
  }
  out[0] = ones >>> 0;
  out[1] = zeros >>> 0;
}

function updateSummary(ring: SharedRingReader, init: SharedRingInit, windowStart: bigint, total: bigint): void {
  const startAbs = summarizedTo < windowStart ? windowStart : summarizedTo;
  const firstGroupAbs = (startAbs / BigInt(GROUP)) * BigInt(GROUP);
  const lastCompleteAbs = (total / BigInt(GROUP)) * BigInt(GROUP);
  if (lastCompleteAbs <= firstGroupAbs) return;

  const ringCap = BigInt(init.ringCapacity);
  const slabSamples = init.slabSamples;
  const width = init.bytesPerSample;
  const acc: [number, number] = [0, 0];

  for (let pos = firstGroupAbs; pos < lastCompleteAbs;) {
    const ringPos = Number(pos % ringCap);
    const slabIndex = Math.floor(ringPos / slabSamples);
    const local = ringPos - slabIndex * slabSamples;
    const slab = ring.slab(slabIndex);
    const takeSamples = Math.min(Number(lastCompleteAbs - pos), slabSamples - local);
    if (!slab) break;

    const summary = getSummary(slabIndex, slabSamples);
    const firstG0 = local / GROUP;
    const afterG0 = (local + takeSamples) / GROUP;
    const l0 = summary.l0;

    for (let g = firstG0; g < afterG0; g++) {
      acc[0] = 0;
      acc[1] = 0;
      summarizeRawSlab(slab, width, g * GROUP, (g + 1) * GROUP, acc);
      l0[g * 2] = acc[0];
      l0[g * 2 + 1] = acc[1];
    }

    const firstG1 = Math.floor(firstG0 / L1_FOLD);
    const afterG1 = Math.ceil(afterG0 / L1_FOLD);
    const l1 = summary.l1;
    const l0Count = l0.length >>> 1;
    for (let g1 = firstG1; g1 < afterG1; g1++) {
      let ones = 0,
        zeros = 0;
      const childEnd = Math.min(l0Count, (g1 + 1) * L1_FOLD);
      for (let child = g1 * L1_FOLD; child < childEnd; child++) {
        ones |= l0[child * 2]!;
        zeros |= l0[child * 2 + 1]!;
      }
      l1[g1 * 2] = ones >>> 0;
      l1[g1 * 2 + 1] = zeros >>> 0;
    }

    const firstG2 = Math.floor(firstG1 / L2_FOLD);
    const afterG2 = Math.ceil(afterG1 / L2_FOLD);
    const l2 = summary.l2;
    const l1Count = l1.length >>> 1;
    for (let g2 = firstG2; g2 < afterG2; g2++) {
      let ones = 0,
        zeros = 0;
      const childEnd = Math.min(l1Count, (g2 + 1) * L2_FOLD);
      for (let child = g2 * L2_FOLD; child < childEnd; child++) {
        ones |= l1[child * 2]!;
        zeros |= l1[child * 2 + 1]!;
      }
      l2[g2 * 2] = ones >>> 0;
      l2[g2 * 2 + 1] = zeros >>> 0;
    }

    pos += BigInt(takeSamples);
    summarizedTo = pos;
  }
}

function scanSlabRange(
  slab: SlabView,
  summary: SlabSummary | undefined,
  width: 1 | 2 | 4,
  start: number,
  end: number,
  summarizedEnd: number,
  approximate: boolean,
  out: [number, number],
): void {
  let at = start;
  const maxSummary = Math.min(end, summarizedEnd);
  if (summary && maxSummary > at) {
    // Prefix before first aligned L0 group
    const aligned0 = Math.ceil(at / GROUP) * GROUP;
    if (aligned0 > at) {
      const edgeEnd = aligned0 < end ? aligned0 : end;
      if (approximate && aligned0 <= maxSummary) {
        const g0 = Math.floor(at / GROUP);
        out[0] |= summary.l0[g0 * 2]!;
        out[1] |= summary.l0[g0 * 2 + 1]!;
      } else {
        summarizeRawSlab(slab, width, at, edgeEnd, out);
      }
      at = edgeEnd;
    }
    // L0 up to L1 alignment
    const aligned1 = Math.ceil(at / L1_STEP) * L1_STEP;
    const l0PreEnd = Math.min(maxSummary, aligned1);
    while (at + GROUP <= l0PreEnd) {
      const g0 = at / GROUP;
      out[0] |= summary.l0[g0 * 2]!;
      out[1] |= summary.l0[g0 * 2 + 1]!;
      at += GROUP;
    }
    // L1 up to L2 alignment
    const aligned2 = Math.ceil(at / L2_STEP) * L2_STEP;
    const l1PreEnd = Math.min(maxSummary, aligned2);
    while (at + L1_STEP <= l1PreEnd) {
      const g1 = at / L1_STEP;
      out[0] |= summary.l1[g1 * 2]!;
      out[1] |= summary.l1[g1 * 2 + 1]!;
      at += L1_STEP;
    }
    // L2 blocks
    while (at + L2_STEP <= maxSummary) {
      const g2 = at / L2_STEP;
      out[0] |= summary.l2[g2 * 2]!;
      out[1] |= summary.l2[g2 * 2 + 1]!;
      at += L2_STEP;
    }
    // L1 tail
    while (at + L1_STEP <= maxSummary) {
      const g1 = at / L1_STEP;
      out[0] |= summary.l1[g1 * 2]!;
      out[1] |= summary.l1[g1 * 2 + 1]!;
      at += L1_STEP;
    }
    // L0 tail
    while (at + GROUP <= maxSummary) {
      const g0 = at / GROUP;
      out[0] |= summary.l0[g0 * 2]!;
      out[1] |= summary.l0[g0 * 2 + 1]!;
      at += GROUP;
    }
  }
  if (at < end) {
    if (approximate && summary && at + GROUP <= summarizedEnd) {
      const g0 = Math.floor(at / GROUP);
      out[0] |= summary.l0[g0 * 2]!;
      out[1] |= summary.l0[g0 * 2 + 1]!;
    } else {
      summarizeRawSlab(slab, width, at, end, out);
    }
  }
}

function scanAbsRange(
  ring: SharedRingReader,
  init: SharedRingInit,
  absStart: bigint,
  absEnd: bigint,
  approximate: boolean,
  out: [number, number],
): boolean {
  out[0] = 0;
  out[1] = 0;
  const ringCap = BigInt(init.ringCapacity);
  const slabSamples = init.slabSamples;
  const width = init.bytesPerSample;
  let pos = absStart;
  while (pos < absEnd) {
    const ringPos = Number(pos % ringCap);
    const slabIndex = Math.floor(ringPos / slabSamples);
    const local = ringPos - slabIndex * slabSamples;
    const slab = ring.slab(slabIndex);
    if (!slab) return false;
    const take = Math.min(Number(absEnd - pos), slabSamples - local);
    const slabEndAbs = pos + BigInt(take);
    const summarizedHere =
      summarizedTo >= slabEndAbs ? local + take : summarizedTo > pos ? local + Number(summarizedTo - pos) : 0;
    scanSlabRange(slab, summaries.get(slabIndex), width, local, local + take, summarizedHere, approximate, out);
    pos = slabEndAbs;
  }
  return true;
}

function extractPoints(
  ring: SharedRingReader,
  init: SharedRingInit,
  absStart: bigint,
  count: number,
  channels: readonly number[],
): Uint8Array[] | null {
  const outputs = channels.map(() => new Uint8Array(count));
  const masks = channels.map((c) => 1 << c);
  const ringCap = BigInt(init.ringCapacity);
  const slabSamples = init.slabSamples;
  const width = init.bytesPerSample;
  let pos = absStart;
  let written = 0;
  while (written < count) {
    const ringPos = Number(pos % ringCap);
    const slabIndex = Math.floor(ringPos / slabSamples);
    const local = ringPos - slabIndex * slabSamples;
    const slab = ring.slab(slabIndex);
    if (!slab) return null;
    const take = Math.min(count - written, slabSamples - local);
    if (width === 1) {
      const bytes = slab.bytes;
      for (let i = 0; i < take; i++) {
        const value = bytes[local + i]!;
        for (let c = 0; c < channels.length; c++) outputs[c]![written + i] = (value & masks[c]!) !== 0 ? 1 : 0;
      }
    } else if (width === 2) {
      const shorts = slab.shorts16;
      for (let i = 0; i < take; i++) {
        const value = shorts[local + i]!;
        for (let c = 0; c < channels.length; c++) outputs[c]![written + i] = (value & masks[c]!) !== 0 ? 1 : 0;
      }
    } else {
      const words = slab.words32;
      for (let i = 0; i < take; i++) {
        const value = words[local + i]!;
        for (let c = 0; c < channels.length; c++) outputs[c]![written + i] = (value & masks[c]!) !== 0 ? 1 : 0;
      }
    }
    written += take;
    pos += BigInt(take);
  }
  return outputs;
}

function extractEdges(
  ring: SharedRingReader,
  init: SharedRingInit,
  windowStart: bigint,
  relStart: bigint,
  relEnd: bigint,
  channels: readonly number[],
): bigint[][] | null {
  const result = channels.map((): bigint[] => []);
  const start = relStart < 1n ? 1n : relStart;
  if (start >= relEnd) return result;
  const prevSample = ring.readSampleAbs(windowStart + start - 1n);
  if (prevSample === null) return null;
  const masks = channels.map((c) => 1 << c);
  const prevLevels = masks.map((m) => prevSample & m);
  const ringCap = BigInt(init.ringCapacity);
  const slabSamples = init.slabSamples;
  const width = init.bytesPerSample;
  let rel = start;
  while (rel < relEnd) {
    const absPos = windowStart + rel;
    const ringPos = Number(absPos % ringCap);
    const slabIndex = Math.floor(ringPos / slabSamples);
    const local = ringPos - slabIndex * slabSamples;
    const slab = ring.slab(slabIndex);
    if (!slab) return null;
    const take = Math.min(Number(relEnd - rel), slabSamples - local);
    if (width === 1) {
      const bytes = slab.bytes;
      for (let i = 0; i < take; i++) {
        const value = bytes[local + i]!;
        for (let c = 0; c < channels.length; c++) {
          const level = value & masks[c]!;
          if (level !== prevLevels[c]) {
            result[c]!.push(rel + BigInt(i));
            prevLevels[c] = level;
          }
        }
      }
    } else if (width === 2) {
      const shorts = slab.shorts16;
      for (let i = 0; i < take; i++) {
        const value = shorts[local + i]!;
        for (let c = 0; c < channels.length; c++) {
          const level = value & masks[c]!;
          if (level !== prevLevels[c]) {
            result[c]!.push(rel + BigInt(i));
            prevLevels[c] = level;
          }
        }
      }
    } else {
      const words = slab.words32;
      for (let i = 0; i < take; i++) {
        const value = words[local + i]!;
        for (let c = 0; c < channels.length; c++) {
          const level = value & masks[c]!;
          if (level !== prevLevels[c]) {
            result[c]!.push(rel + BigInt(i));
            prevLevels[c] = level;
          }
        }
      }
    }
    rel += BigInt(take);
  }
  return result;
}

function buildView(ring: SharedRingReader, init: SharedRingInit, request: DigitalViewRequest): DigitalViewResult {
  const bins = request.bins;
  const start = request.startSample < 0n ? 0n : request.startSample;
  const requestedEnd = request.endSample > start ? request.endSample : start;
  const bits = request.channels.map((channel) => 1 << channel);

  for (let attempt = 0; attempt < 2; attempt++) {
    const { start: windowStart, end: total } = ring.availableRange;
    const windowLength = total - windowStart;
    const availableEnd = requestedEnd < windowLength ? requestedEnd : windowLength;
    const availableSpan = availableEnd > start ? availableEnd - start : 0n;

    if (total > 0n) updateSummary(ring, init, windowStart, total);

    const views: PreparedChannelView[] = request.channels.map((channel) => ({
      channel,
      low: new Uint8Array(bins).fill(1),
      high: new Uint8Array(bins),
      edge: new Uint8Array(bins),
      packed: new Uint8Array(bins).fill(8),
    }));

    let torn = false;
    if (availableSpan > 0n) {
      const span = Number(requestedEnd - start);
      const startNum = Number(start);
      const availEndNum = Number(availableEnd);
      const approximate = span / bins >= GROUP;
      const acc: [number, number] = [0, 0];

      for (let i = 0; i < bins; i++) {
        const a = startNum + Math.floor((span * i) / bins);
        if (a >= availEndNum) break;
        const rawB = i + 1 === bins ? Number(requestedEnd) : startNum + Math.floor((span * (i + 1)) / bins);
        const clampedB = rawB > availEndNum ? availEndNum : rawB;
        const b = clampedB > a ? clampedB : a + 1;
        const absA = windowStart + BigInt(a);
        const absB = windowStart + BigInt(b);
        if (!scanAbsRange(ring, init, absA, absB, approximate, acc)) {
          torn = true;
          break;
        }
        const firstVal = ring.readSampleAbs(absA);
        const prevVal = a > 0 ? ring.readSampleAbs(absA - 1n) : firstVal;
        if (firstVal === null || prevVal === null) {
          torn = true;
          break;
        }
        const ones = acc[0];
        const zeros = acc[1];
        const edgeMask = (ones & zeros) | (firstVal ^ prevVal);
        for (let c = 0; c < views.length; c++) {
          const bit = bits[c]!;
          const lo = (zeros & bit) === 0 ? 1 : 0;
          const hi = (ones & bit) !== 0 ? 1 : 0;
          const ed = (edgeMask & bit) !== 0 ? 1 : 0;
          const view = views[c]!;
          view.low[i] = lo;
          view.high[i] = hi;
          view.edge[i] = ed;
          view.packed[i] = hi | (lo << 1) | (ed << 2);
        }
      }

      let points: Uint8Array[] | null = null;
      if (!torn && availableSpan <= BigInt(bins)) {
        points = extractPoints(ring, init, windowStart + start, Number(availableSpan), request.channels);
        if (!points) torn = true;
      }
      let edges: bigint[][] | null = null;
      if (!torn && request.includeEdges) {
        edges = extractEdges(ring, init, windowStart, start, availableEnd, request.channels);
        if (!edges) torn = true;
      }

      if (!torn && ring.isSafe(start > 0n ? windowStart + start - 1n : windowStart)) {
        const finalViews: PreparedChannelView[] = views.map((view, index) => ({
          ...view,
          ...(points ? { points: points[index]! } : {}),
          ...(edges ? { edges: edges[index]! } : {}),
        }));
        return {
          type: 'prepared-digital',
          id: request.id,
          startSample: start,
          endSample: requestedEnd,
          availableEnd,
          bins,
          views: finalViews,
          ringLength: windowLength,
          sampleOffset: windowStart,
        };
      }
      if (attempt === 0) continue;
    }

    return {
      type: 'prepared-digital',
      id: request.id,
      startSample: start,
      endSample: requestedEnd,
      availableEnd,
      bins,
      views,
      ringLength: windowLength,
      sampleOffset: windowStart,
    };
  }

  return {
    type: 'prepared-digital',
    id: request.id,
    startSample: start,
    endSample: requestedEnd,
    availableEnd: start,
    bins,
    views: request.channels.map((channel) => ({
      channel,
      low: new Uint8Array(bins).fill(1),
      high: new Uint8Array(bins),
      edge: new Uint8Array(bins),
      packed: new Uint8Array(bins).fill(8),
    })),
  };
}

async function answer(request: DigitalViewRequest): Promise<void> {
  const ring = reader;
  if (ring && !ring.init) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      ring.waitReady(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 16);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }
  const sid = currentSessionId;
  const init = ring?.init;
  if (!ring || !init) {
    const start = request.startSample < 0n ? 0n : request.startSample;
    const end = request.endSample > start ? request.endSample : start;
    const views: PreparedChannelView[] = request.channels.map((channel) => ({
      channel,
      low: new Uint8Array(request.bins).fill(1),
      high: new Uint8Array(request.bins),
      edge: new Uint8Array(request.bins),
      packed: new Uint8Array(request.bins).fill(8),
    }));
    const transfer: Transferable[] = [];
    for (const view of views) transfer.push(view.low.buffer, view.high.buffer, view.edge.buffer, view.packed.buffer);
    scope.postMessage(
      {
        type: 'prepared-digital',
        ...(sid !== undefined ? { sessionId: sid } : {}),
        id: request.id,
        startSample: start,
        endSample: end,
        availableEnd: start,
        bins: request.bins,
        views,
      },
      transfer,
    );
    return;
  }
  const result = buildView(ring, init, request);
  const transfer: Transferable[] = [];
  for (const view of result.views) {
    transfer.push(
      view.low.buffer,
      view.high.buffer,
      view.edge.buffer,
      view.packed.buffer,
      ...(view.points ? [view.points.buffer] : []),
    );
  }
  scope.postMessage({ ...result, ...(sid !== undefined ? { sessionId: sid } : {}) }, transfer);
}

scope.onmessage = ({ data }) => {
  if (data.type === 'reset') {
    reader?.close();
    reader = null;
    currentSessionId = undefined;
    summaries.clear();
    summarizedTo = 0n;
    return;
  }
  if (data.type === 'init') {
    reader?.close();
    currentSessionId = data.sessionId;
    summaries.clear();
    summarizedTo = 0n;
    reader = new SharedRingReader(data.port);
    return;
  }
  const sid = currentSessionId;
  void answer(data).catch((error) => {
    scope.postMessage({
      type: 'error',
      ...(sid !== undefined ? { sessionId: sid } : {}),
      ...(data.type === 'prepare-digital' ? { id: data.id } : {}),
      message: error instanceof Error ? error.message : String(error),
    });
  });
};
