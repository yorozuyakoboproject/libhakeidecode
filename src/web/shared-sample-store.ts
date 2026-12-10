import type { SampleInput } from '../libhakei/sample-index.js';
import type { ColumnView, GapSpan, MemoryReport, SampleStore } from './data/types.js';
import type { AcquisitionResult, SharedCaptureConsumerSource } from './capture.js';
import type { SharedCaptureState } from './shared-chunks.js';
import type { WorkspaceSettings } from './workspace.js';
import type { WorkerCaptureStore } from './worker-store.js';
import { acquireCaptureViewWorker, releaseCaptureViewWorker } from './worker-pool.js';

type ViewRequest =
  | {
      type: 'start';
      sessionId?: number;
      port: MessagePort;
      channelCount: number;
      bytesPerSample: 1 | 2 | 3 | 4;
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
  | { type: 'finish' };

type ViewChannelResult = {
  channel: number;
  low: Uint8Array;
  high: Uint8Array;
  edge: Uint8Array;
  packed: Uint8Array;
  points?: Uint8Array;
};

type DoneResponse = {
  type: 'done';
  sessionId?: number;
  state: SharedCaptureState;
  length: bigint;
  error?: string;
  summaryBytes: number;
  metrics: {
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
  | DoneResponse
  | { type: 'error'; sessionId?: number; id?: number; message: string };

type RemoteView = { view: ColumnView; edges: bigint[] | null; availableEnd: bigint };
type Pending = { resolve(value: ViewResponse): void; reject(error: Error): void; progress?(fraction: number): void };
const keyFor = (channel: number, start: bigint, end: bigint, bins: number): string =>
  `${channel}:${start}:${end}:${bins}`;
const MAX_SAFE_SAMPLE = BigInt(Number.MAX_SAFE_INTEGER);
let nextViewSessionId = 0;

export class SharedWorkerSampleStore implements SampleStore {
  readonly channelCount: number;
  readonly samplerate: number;
  private readonly sessionId: number;
  private nextId = 0;
  private latestLength = 0n;
  private latestSummaryBytes = 0;
  private sequence = 0;
  private views = new Map<string, RemoteView>();
  private pendingViews = new Map<string, Promise<void>>();
  private pending = new Map<number, Pending>();
  private readonly viewWorker: Worker;
  private workerHealthy = true;
  private doneResolve!: (value: DoneResponse) => void;
  private doneReject!: (error: Error) => void;
  readonly done: Promise<DoneResponse>;
  readonly viewDone: Promise<DoneResponse>;
  onProgress: (() => void) | null = null;
  private terminal: DoneResponse | null = null;
  private failure: Error | null = null;
  private disposed = false;
  readonly readAnalogProbe?: (sample: bigint) => Promise<readonly (number | null)[]>;

  constructor(
    source: SharedCaptureConsumerSource,
    channelCount: number,
    samplerate: number,
    labels: readonly string[] = Array.from({ length: channelCount }, (_, index) => 'D' + index),
    readonly bytesPerSample: 1 | 2 | 3 | 4 = 1,
    private readonly analogStore?: WorkerCaptureStore,
  ) {
    if (analogStore) this.readAnalogProbe = (sample) => analogStore.readAnalogProbe(sample);
    if (![1, 2, 3, 4].includes(bytesPerSample)) throw new Error('Invalid shared sample width');
    this.channelCount = channelCount;
    this.samplerate = samplerate;
    if (labels.length !== channelCount) throw new Error('Invalid shared channel labels');
    this.sessionId = ++nextViewSessionId;
    this.viewWorker = acquireCaptureViewWorker();
    this.done = new Promise((resolve, reject) => {
      this.doneResolve = resolve;
      this.doneReject = reject;
    });
    this.viewDone = this.done;
    void this.done.catch(() => {});
    this.viewWorker.onmessage = ({ data }: MessageEvent<ViewResponse>) => {
      if (data.sessionId !== undefined && data.sessionId !== this.sessionId) return;
      if (data.type === 'progress') {
        this.latestLength = data.length > this.latestLength ? data.length : this.latestLength;
        this.latestSummaryBytes = data.summaryBytes;
        this.sequence++;
        this.onProgress?.();
        return;
      }
      if (data.type === 'done') {
        this.terminal = data;
        this.latestLength = data.length > this.latestLength ? data.length : this.latestLength;
        this.latestSummaryBytes = data.summaryBytes;
        this.sequence++;
        this.doneResolve(data);
        this.onProgress?.();
        return;
      }
      if (data.type === 'error') {
        if (typeof data.id === 'number') {
          const pending = this.pending.get(data.id);
          if (!pending) return;
          this.pending.delete(data.id);
          pending.reject(new Error(data.message));
          return;
        }
        this.fail(new Error(data.message));
        return;
      }
      const pending = this.pending.get(data.id);
      if (!pending) return;
      if (data.type === 'export-sr-progress') {
        pending.progress?.(data.fraction);
        return;
      }
      this.pending.delete(data.id);
      pending.resolve(data);
    };
    this.viewWorker.onerror = (event) => {
      event.preventDefault();
      this.fail(new Error(event.message || 'Capture viewport Worker failed'));
    };
    const channel = new MessageChannel();
    try {
      this.viewWorker.postMessage(
        {
          type: 'start',
          sessionId: this.sessionId,
          port: channel.port1,
          channelCount,
          bytesPerSample: this.bytesPerSample,
          sampleRate: samplerate,
          labels: [...labels],
        } satisfies ViewRequest,
        [channel.port1],
      );
      source.connectConsumer(channel.port2);
    } catch (error) {
      channel.port2.close();
      this.workerHealthy = false;
      this.viewWorker.terminate();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  get length(): bigint {
    return this.latestLength;
  }
  get publishedLength(): bigint {
    return this.latestLength;
  }
  get processedLength(): bigint {
    return this.terminal?.length ?? this.latestLength;
  }
  get terminalState(): SharedCaptureState {
    return this.terminal?.state ?? 'open';
  }
  get errorMessage(): string | undefined {
    return this.terminal?.error ?? this.failure?.message;
  }
  get revision(): number {
    return this.sequence;
  }
  append(_chunk: Uint8Array): void {
    throw new Error('Shared worker store is read-only on the UI thread');
  }
  noteGap(_start: SampleInput, _end: SampleInput): void {
    throw new Error('Shared worker store does not accept UI-thread writes');
  }
  gaps(): GapSpan[] {
    return [];
  }

  async prepareView(
    channels: readonly number[],
    start: bigint,
    end: bigint,
    bins: number,
    includeEdges = end - start < BigInt(bins),
  ): Promise<void> {
    const unique = [...new Set(channels)].filter(
      (channel) => Number.isInteger(channel) && channel >= 0 && channel < this.channelCount,
    );
    if (!unique.length) return;
    const fresh = (channel: number): RemoteView | undefined => {
      const key = keyFor(channel, start, end, bins);
      const cached = this.views.get(key),
        requiredEnd = end < this.latestLength ? end : this.latestLength;
      return cached && cached.availableEnd >= requiredEnd && (!includeEdges || cached.edges !== null)
        ? cached
        : undefined;
    };
    const missing = unique.filter((channel) => !fresh(channel));
    if (!missing.length) return;
    const pendingKey = `batch:${start}:${end}:${bins}:${includeEdges ? 1 : 0}:${missing.join(',')}`;
    const pending = this.pendingViews.get(pendingKey);
    if (pending) {
      await pending;
      return;
    }
    const task = (async (): Promise<void> => {
      const loaded = new Map<number, { view: ColumnView; availableEnd: bigint }>();
      if (missing.length > 1 && end <= MAX_SAFE_SAMPLE && this.latestLength <= MAX_SAFE_SAMPLE) {
        const response = await this.request({
          type: 'query-many',
          id: this.nextId++,
          channels: missing,
          startSample: start,
          endSample: end,
          bins,
        });
        if (response.type !== 'query-many-result') throw new Error('Invalid shared viewport batch response');
        for (const result of response.results)
          loaded.set(result.channel, {
            availableEnd: response.availableEnd,
            view: {
              channel: result.channel,
              startSample: response.startSample,
              endSample: response.endSample,
              bins: response.bins,
              low: result.low,
              high: result.high,
              edge: result.edge,
              packed: result.packed,
              ...(result.points ? { points: result.points } : {}),
            },
          });
      } else {
        await Promise.all(
          missing.map(async (channel) => {
            const response = await this.request({
              type: 'query',
              id: this.nextId++,
              channel,
              startSample: start,
              endSample: end,
              bins,
            });
            if (response.type !== 'query-result') throw new Error('Invalid shared viewport response');
            loaded.set(channel, {
              availableEnd: response.availableEnd,
              view: {
                channel: response.channel,
                startSample: response.startSample,
                endSample: response.endSample,
                bins: response.bins,
                low: response.low,
                high: response.high,
                edge: response.edge,
                packed: response.packed,
                ...(response.points ? { points: response.points } : {}),
              },
            });
          }),
        );
      }
      await Promise.all(
        [...loaded.values()].map(async ({ view, availableEnd }) => {
          const key = keyFor(view.channel, start, end, bins);
          let edges: bigint[] | null = null;
          if (includeEdges && edges === null) {
            const edgeResponse = await this.request({
              type: 'edges',
              id: this.nextId++,
              channel: view.channel,
              startSample: start,
              endSample: end,
            });
            if (edgeResponse.type !== 'edges-result') throw new Error('Invalid shared viewport edge response');
            edges = edgeResponse.edges;
          }
          this.views.set(key, { view, edges, availableEnd });
          while (this.views.size > 96) this.views.delete(this.views.keys().next().value!);
        }),
      );
    })();
    this.pendingViews.set(pendingKey, task);
    try {
      await task;
    } finally {
      if (this.pendingViews.get(pendingKey) === task) this.pendingViews.delete(pendingKey);
    }
  }

  query(channel: number, startInput: SampleInput, endInput: SampleInput, bins: number): ColumnView {
    const start = BigInt(startInput),
      end = BigInt(endInput),
      key = keyFor(channel, start, end, bins),
      prepared = this.views.get(key);
    if (prepared) return prepared.view;
    return {
      channel,
      startSample: start,
      endSample: end,
      bins,
      low: new Uint8Array(bins).fill(1),
      high: new Uint8Array(bins),
      edge: new Uint8Array(bins),
      packed: new Uint8Array(bins).fill(8),
    };
  }
  edges(channel: number, startInput: SampleInput, endInput: SampleInput): bigint[] {
    const start = BigInt(startInput),
      end = BigInt(endInput),
      prepared = this.views.get(keyFor(channel, start, end, Math.max(1, Math.floor(Number(end - start)))));
    if (prepared?.edges) return prepared.edges;
    for (const [key, value] of this.views)
      if (key.startsWith(`${channel}:${start}:${end}:`) && value.edges) return value.edges;
    return [];
  }
  edgeCount(channel: number, start: SampleInput, end: SampleInput): number {
    return this.edges(channel, start, end).length;
  }
  sampleAt(_channel: number, _sample: SampleInput): number {
    throw new Error('Use the shared decoder or request a prepared viewport');
  }
  memory(): MemoryReport {
    return {
      baseBytes: 0,
      pyramidBytes: this.latestSummaryBytes,
      totalBytes: this.latestSummaryBytes,
      overhead: 0,
      slackBytes: 0,
    };
  }
  async readPackedRange(startSample: bigint, endSample: bigint, channels = this.channelCount): Promise<Uint8Array> {
    const response = await this.request({ type: 'pack', id: this.nextId++, startSample, endSample, channels });
    if (response.type !== 'pack-result') throw new Error('Invalid shared packed-data response');
    return response.data;
  }
  exportSR(
    workspace: WorkspaceSettings | undefined,
    triggerSample: bigint,
    acquisition: AcquisitionResult | undefined,
    signal?: AbortSignal,
    progress?: (fraction: number) => void,
  ): Promise<Blob> {
    if (this.analogStore) return this.analogStore.exportSR(workspace, triggerSample, acquisition, signal, progress);
    if (this.failure) return Promise.reject(this.failure);
    if (this.disposed) return Promise.reject(new DOMException('Shared capture store disposed', 'AbortError'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let settled = false,
        onAbort = (): void => {};
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        action();
      };
      onAbort = (): void => {
        this.viewWorker.postMessage({ type: 'cancel-export', id } satisfies ViewRequest);
        finish(() => reject(new DOMException('Export aborted', 'AbortError')));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        progress,
        resolve: (response) =>
          finish(() =>
            response.type === 'export-sr-result'
              ? resolve(response.blob)
              : reject(new Error('Invalid SR export response')),
          ),
        reject: (error) => finish(() => reject(error)),
      });
      try {
        this.viewWorker.postMessage({
          type: 'export-sr',
          id,
          ...(workspace ? { workspace } : {}),
          triggerSample,
          ...(acquisition ? { acquisition } : {}),
        } satisfies ViewRequest);
      } catch (error) {
        this.pending.delete(id);
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      }
    });
  }
  connectPackedReader(port: MessagePort): void {
    this.viewWorker.postMessage({ type: 'reader', port } satisfies ViewRequest, [port]);
  }
  async finishStorage(): Promise<DoneResponse> {
    this.viewWorker.postMessage({ type: 'finish' } satisfies ViewRequest);
    return this.done;
  }
  async finishViews(): Promise<DoneResponse> {
    return this.finishStorage();
  }
  async finish(): Promise<DoneResponse> {
    return this.finishStorage();
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.workerHealthy && this.terminal) releaseCaptureViewWorker(this.viewWorker);
    else this.viewWorker.terminate();
    this.analogStore?.dispose();
    const error = new DOMException('Shared capture store disposed', 'AbortError');
    for (const item of this.pending.values()) item.reject(error);
    this.pending.clear();
    this.views.clear();
    this.pendingViews.clear();
    this.doneReject(error);
  }
  private fail(error: Error): void {
    if (this.failure) return;
    this.workerHealthy = false;
    this.failure = error;
    for (const item of this.pending.values()) item.reject(error);
    this.pending.clear();
    this.doneReject(error);
    this.viewWorker.terminate();
  }
  private request(
    request: Extract<ViewRequest, { type: 'query' | 'query-many' | 'edges' | 'pack' }>,
  ): Promise<ViewResponse> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.disposed) return Promise.reject(new DOMException('Shared capture store disposed', 'AbortError'));
    return new Promise((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      try {
        this.viewWorker.postMessage(request);
      } catch (error) {
        this.pending.delete(request.id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
