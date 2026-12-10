import { componentFailure, type ComponentFailure } from '../components.js';
import {
  validateDeviceConfiguration,
  deviceChannelIndices,
  packedLogicSampleBytes,
  type AcquisitionChunk,
  type CaptureMode,
  type DeviceConfiguration,
  type DriverDiagnostics,
  type ManagedSampleSourceContext,
  type SampleDevice,
  type TransferProgress,
} from '../libhakei/device.js';
import { createDriverDevice } from '../drivers/workers.js';
import { ensureWorkerDriver } from '../kernel/worker-plugins.js';
import { createSampleChunk } from '../libhakei/index.js';
import type { SharedChunkProducer, SharedPublisherMetrics } from './shared-chunks.js';
import type { SharedChunkAllocator } from './shared-chunk-allocator.js';
import { PlanarSampleStore, type PlanarStoreTimings } from './data/planarStore.js';
import { AnalogSampleStore } from './data/analogStore.js';
import { channelWidthForProbes, widenPackedSamples } from './data/channel-count.js';
import { DEFAULT_CAPTURE_BUDGET_BYTES, MemoryBudget, type BudgetSnapshot } from './memory.js';
import { WorkerStoreServer, type StoreCaptureSource } from './worker-store-server.js';
import { yieldWorkerTask } from './worker-task.js';
import type { StoreMetadata } from './worker-store.js';
import { MultiRateCapture } from './multirate-capture.js';
import { RollingCapture } from './rolling-capture.js';

export type AcquisitionRequest =
  | { type: 'warmup'; driverId: string; initialization?: unknown }
  | { type: 'reset-driver' }
  | { type: 'release-store'; sessionId?: number }
  | {
      type: 'start';
      sessionId?: number;
      driverId: string;
      initialization?: unknown;
      configuration: DeviceConfiguration;
      mode?: CaptureMode;
      chunkSamples: number;
      buffers: ArrayBuffer[];
      sharedSampleCount?: bigint;
      sharedChunkBytes?: number;
      sharedSampleBytes?: 1 | 2 | 3 | 4;
      store?: { budgetBytes: number };
      storePort?: MessagePort;
      ringViewPort?: MessagePort;
    }
  | { type: 'subscribe'; sessionId?: number; port: MessagePort }
  | { type: 'subscribe-ring'; sessionId?: number; port: MessagePort }
  | { type: 'recycle'; sessionId?: number; buffer: ArrayBuffer }
  | { type: 'stop'; sessionId?: number };

export type AcquisitionResponse =
  | { type: 'transfer-progress'; sessionId?: number; progress: TransferProgress }
  | { type: 'chunk'; sessionId?: number; chunk: AcquisitionChunk; buffer: ArrayBuffer }
  | {
      type: 'local-progress';
      sessionId?: number;
      length: bigint;
      memory: BudgetSnapshot;
      driverDiagnostics?: DriverDiagnostics;
    }
  | {
      type: 'local-done';
      sessionId?: number;
      metadata: StoreMetadata;
      length: bigint;
      memory: BudgetSnapshot;
      stopReason: 'complete' | 'stopped' | 'error';
      error?: string;
      timings?: PlanarStoreTimings;
      driverDiagnostics?: DriverDiagnostics;
    }
  | {
      type: 'shared-progress';
      sessionId?: number;
      allocatedBytes: number;
      publishedSamples: bigint;
      publisher?: SharedPublisherMetrics;
      driverDiagnostics?: DriverDiagnostics;
    }
  | { type: 'done'; sessionId?: number }
  | ({ type: 'error'; sessionId?: number } & ComponentFailure)
  | { type: 'closed'; sessionId?: number };

type Scope = {
  onmessage: ((event: MessageEvent<AcquisitionRequest>) => void) | null;
  postMessage(message: AcquisitionResponse, transfer?: Transferable[]): void;
};

interface ActiveSession {
  readonly id: number;
  readonly controller: AbortController;
  readonly available: ArrayBuffer[];
  waiter: { resolve(buffer: ArrayBuffer): void; reject(error: unknown): void } | null;
  readonly pendingConsumers: MessagePort[];
  readonly pendingRingConsumers: MessagePort[];
  producer: SharedChunkProducer | null;
  rolling: RollingCapture | null;
  allocator: SharedChunkAllocator | null;
}

const scope = globalThis as unknown as Scope;
const PROGRESS_INTERVAL_MS = 33;

let cachedDriver: { driverId: string; initKey: string; device: SampleDevice } | null = null;
let sharedChunksMod: Promise<typeof import('./shared-chunks.js')> | null = null;
let allocatorMod: Promise<typeof import('./shared-chunk-allocator.js')> | null = null;
let activeSession: ActiveSession | null = null;
let retainedProducer: { sessionId: number; producer: SharedChunkProducer } | null = null;
let retainedRolling: { sessionId: number; rolling: RollingCapture } | null = null;
let retainedStoreSessionId: number | null = null;
let retainedStoreCleanup: (() => void) | null = null;
let sessionTail: Promise<void> = Promise.resolve();

function serializeInit(initialization: unknown): string {
  if (initialization === undefined) return '';
  try {
    return JSON.stringify(initialization);
  } catch {
    return String(initialization);
  }
}

function loadSharedChunks(): Promise<typeof import('./shared-chunks.js')> {
  return (sharedChunksMod ??= import('./shared-chunks.js'));
}

function loadAllocatorMod(): Promise<typeof import('./shared-chunk-allocator.js')> {
  return (allocatorMod ??= import('./shared-chunk-allocator.js'));
}

function releaseRetainedStore(sessionId?: number): void {
  if (sessionId !== undefined) {
    if (retainedProducer?.sessionId === sessionId) retainedProducer = null;
    if (retainedRolling?.sessionId === sessionId) retainedRolling = null;
    if (retainedStoreSessionId !== sessionId) return;
  } else {
    retainedProducer = null;
    retainedRolling = null;
  }
  const cleanup = retainedStoreCleanup;
  retainedStoreCleanup = null;
  retainedStoreSessionId = null;
  try {
    cleanup?.();
  } catch {}
}

async function resolveDevice(driverId: string, initialization?: unknown): Promise<SampleDevice> {
  const initKey = serializeInit(initialization);
  if (cachedDriver && cachedDriver.driverId === driverId && cachedDriver.initKey === initKey) {
    return cachedDriver.device;
  }
  await ensureWorkerDriver(driverId);
  if (cachedDriver && cachedDriver.driverId === driverId && cachedDriver.initKey === initKey) {
    return cachedDriver.device;
  }
  const device = createDriverDevice(driverId, initialization);
  cachedDriver = { driverId, initKey, device };
  return device;
}

function matchesSession(session: ActiveSession | null, sessionId?: number): session is ActiveSession {
  return !!session && (sessionId === undefined || session.id === sessionId);
}

scope.onmessage = ({ data }) => {
  if (data.type === 'warmup') {
    void Promise.all([resolveDevice(data.driverId, data.initialization), loadSharedChunks(), loadAllocatorMod()]).catch(
      () => {},
    );
    return;
  }
  if (data.type === 'reset-driver') {
    cachedDriver = null;
    return;
  }
  if (data.type === 'release-store') {
    releaseRetainedStore(data.sessionId);
    return;
  }
  if (data.type === 'stop') {
    if (matchesSession(activeSession, data.sessionId)) {
      activeSession.controller.abort();
      activeSession.waiter?.reject(activeSession.controller.signal.reason);
      activeSession.waiter = null;
    }
    return;
  }
  if (data.type === 'subscribe') {
    if (matchesSession(activeSession, data.sessionId)) {
      if (activeSession.producer) activeSession.producer.addConsumer(data.port);
      else activeSession.pendingConsumers.push(data.port);
      return;
    }
    if (retainedProducer && (data.sessionId === undefined || retainedProducer.sessionId === data.sessionId)) {
      retainedProducer.producer.addConsumer(data.port);
      return;
    }
    data.port.close();
    return;
  }
  if (data.type === 'subscribe-ring') {
    if (matchesSession(activeSession, data.sessionId)) {
      if (activeSession.rolling) activeSession.rolling.store.addRingConsumer(data.port);
      else activeSession.pendingRingConsumers.push(data.port);
      return;
    }
    if (retainedRolling && (data.sessionId === undefined || retainedRolling.sessionId === data.sessionId)) {
      retainedRolling.rolling.store.addRingConsumer(data.port);
      return;
    }
    data.port.close();
    return;
  }
  if (data.type === 'recycle') {
    if (!matchesSession(activeSession, data.sessionId)) return;
    if (activeSession.waiter) {
      const { resolve } = activeSession.waiter;
      activeSession.waiter = null;
      resolve(data.buffer);
    } else activeSession.available.push(data.buffer);
    return;
  }

  const sessionId = data.sessionId ?? 0;
  const session: ActiveSession = {
    id: sessionId,
    controller: new AbortController(),
    available: [...data.buffers],
    waiter: null,
    pendingConsumers: [],
    pendingRingConsumers: [],
    producer: null,
    rolling: null,
    allocator: null,
  };
  if (activeSession) {
    activeSession.controller.abort();
    activeSession.waiter?.reject(activeSession.controller.signal.reason);
    activeSession.waiter = null;
  }
  activeSession = session;

  sessionTail = sessionTail
    .catch(() => {})
    .then(() => runSession(session, data))
    .finally(() => {
      if (activeSession === session) activeSession = null;
    });
};

async function runSession(session: ActiveSession, data: Extract<AcquisitionRequest, { type: 'start' }>): Promise<void> {
  releaseRetainedStore();
  const sessionId = session.id;
  const controller = session.controller;
  const post = (message: AcquisitionResponse, transfer?: Transferable[]): void => {
    scope.postMessage({ ...message, sessionId }, transfer);
  };

  let iterator: AsyncIterator<AcquisitionChunk> | undefined;
  let terminal: 'complete' | 'stopped' | 'error' = 'complete';
  let failure: ComponentFailure = { message: '' };
  let driverDiagnostics: DriverDiagnostics | undefined;
  let store: PlanarSampleStore | null = null,
    analogStores: AnalogSampleStore[] = [];
  let multiRate: MultiRateCapture | null = null;
  let rolling: RollingCapture | null = null;
  const continuous = data.mode === 'continuous';
  let logicIds: string[] = [],
    analogIds: string[] = [],
    padding: Uint8Array | null = null;
  const budget = data.store ? new MemoryBudget(data.store.budgetBytes ?? DEFAULT_CAPTURE_BUDGET_BYTES) : null;
  let lastProgressAt = -Infinity;
  let packedDigital: StoreCaptureSource['packedDigital'];
  const storeServer = data.store
    ? new WorkerStoreServer(() => {
        const source =
          rolling?.source() ??
          multiRate ??
          (store
            ? {
                store,
                labels: logicIds,
                logicChannelCount: logicIds.length,
                analogChannels: analogIds.map((id, index) => ({ name: id, store: analogStores[index]! })),
              }
            : null);
        return source && packedDigital ? { ...source, packedDigital } : source;
      })
    : null;

  const appendChunk = (input: AcquisitionChunk): number => {
    if (rolling) {
      rolling.append(input);
      return 0;
    }
    if (multiRate) {
      multiRate.append(input);
      return 0;
    }
    if ('format' in input) {
      const sampleBytes = input.format === 'packed-logic' ? packedLogicSampleBytes(input) : 0;
      if (
        input.format !== 'packed-logic' ||
        !['raw8', 'raw16', 'raw24', 'raw32'].includes(input.encoding) ||
        !(input.data instanceof Uint8Array) ||
        typeof input.startSample !== 'bigint' ||
        input.startSample < 0n ||
        !Number.isSafeInteger(input.sampleRate) ||
        input.sampleRate < 1 ||
        !Number.isInteger(input.channelCount) ||
        input.channelCount < 1 ||
        input.channelCount > 32 ||
        !Number.isSafeInteger(input.length) ||
        input.length < 1 ||
        input.length * sampleBytes > input.data.length
      )
        throw new Error('Invalid packed logic chunk');
      if (!store) {
        logicIds = deviceChannelIndices(data.configuration, 'logic').map((index) => `D${index}`);
        analogIds = [];
        store = new PlanarSampleStore({
          channelCount: channelWidthForProbes(input.channelCount),
          samplerate: input.sampleRate,
          transpose32: 'js',
          deferPyramid: true,
          stagePacked: input.channelCount <= 8,
          keepPacked: input.channelCount <= 8,
          ...(budget ? { budget } : {}),
        });
        storeServer?.connect(data.storePort!);
      }
      const config = data.configuration;
      if (
        input.sampleRate !== store.samplerate ||
        input.startSample !== store.length ||
        input.channelCount !== logicIds.length ||
        input.sampleRate !== config.sampleRate ||
        input.channelCount !== config.logicChannels ||
        config.analogChannels !== 0 ||
        input.startSample + BigInt(input.length) > config.sampleCount
      )
        throw new Error('Device sample rate, channel layout or sample continuity changed during capture');
      if (input.length > data.chunkSamples) throw new Error('Device exceeded its declared buffer capacity');
      store.append(
        widenPackedSamples(input.data.subarray(0, input.length * sampleBytes), sampleBytes, store.channelCount),
      );
      return input.length;
    }
    const chunk = createSampleChunk(input);
    if (!store) {
      logicIds = Object.keys(chunk.channels);
      analogIds = Object.keys(chunk.analogChannels);
      store = new PlanarSampleStore({
        channelCount: channelWidthForProbes(Math.max(1, logicIds.length)),
        samplerate: chunk.sampleRate,
        transpose32: 'js',
        ...(budget ? { budget } : {}),
      });
      analogStores = analogIds.map(() => new AnalogSampleStore(chunk.sampleRate, budget ?? undefined));
      storeServer?.connect(data.storePort!);
    }
    if (
      chunk.sampleRate !== store.samplerate ||
      chunk.startSample !== store.length ||
      Object.keys(chunk.channels).join('\0') !== logicIds.join('\0') ||
      Object.keys(chunk.analogChannels).join('\0') !== analogIds.join('\0')
    )
      throw new Error('Device sample rate, channel layout or sample continuity changed during capture');
    const config = data.configuration;
    if (
      chunk.sampleRate !== config.sampleRate ||
      logicIds.length !== config.logicChannels ||
      analogIds.length !== config.analogChannels ||
      logicIds.join('\0') !==
        deviceChannelIndices(config, 'logic')
          .map((index) => `D${index}`)
          .join('\0') ||
      analogIds.join('\0') !==
        deviceChannelIndices(config, 'analog')
          .map((index) => `A${index}`)
          .join('\0') ||
      chunk.endSample > config.sampleCount
    )
      throw new Error('Device capture does not match the requested configuration');
    if (chunk.length > data.chunkSamples) throw new Error('Device exceeded its declared buffer capacity');
    for (const id of analogIds) {
      const values = chunk.analogChannels[id]!;
      if (!(values instanceof Float32Array))
        for (let index = 0; index < values.length; index++)
          if (Math.abs(values[index]!) > 3.4028234663852886e38)
            throw new RangeError('Analog sample exceeds Float32 storage format');
    }
    const rollbacks: (() => void)[] = [];
    try {
      rollbacks.push(store.prepareAppend(chunk.length));
      for (const analog of analogStores) rollbacks.push(analog.prepareAppend(chunk.length));
    } catch (error) {
      for (const rollback of rollbacks.reverse()) rollback();
      throw error;
    }
    if (logicIds.length !== store.channelCount && (!padding || padding.length < chunk.length)) {
      if (padding) budget?.release(padding.buffer);
      padding = new Uint8Array(
        budget ? budget.allocate(chunk.length, 'padding channel') : new ArrayBuffer(chunk.length),
      );
    }
    const emptyChannel = padding?.subarray(0, chunk.length);
    store.appendChannels(
      Array.from({ length: store.channelCount }, (_, index) =>
        index < logicIds.length ? chunk.channels[logicIds[index]!]! : emptyChannel!,
      ),
    );
    analogIds.forEach((id, index) => analogStores[index]!.appendValidated(chunk.analogChannels[id]!));
    return chunk.length;
  };

  const reportLocal = (force = false): void => {
    if ((!store && !multiRate && !rolling) || !budget || !storeServer) return;
    const now = performance.now();
    if (!force && now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
    lastProgressAt = now;
    storeServer.publish();
    post({
      type: 'local-progress',
      length: (rolling?.store ?? multiRate?.store ?? store!).length,
      memory: budget.snapshot(),
      driverDiagnostics,
    });
  };

  try {
    const deviceReady = resolveDevice(data.driverId, data.initialization);
    if (data.sharedSampleCount !== undefined) {
      const { DEFAULT_SHARED_CHUNK_BYTES, SharedChunkProducer, SharedChunkReader, normalizePackedSamples } =
        await loadSharedChunks();
      let allocatedFirst = false;
      const ensureAllocator = async (): Promise<SharedChunkAllocator> => {
        if (session.allocator) return session.allocator;
        const { SharedChunkAllocator } = await loadAllocatorMod();
        return (session.allocator ??= new SharedChunkAllocator());
      };
      const allocateShared = async (byteLength: number): Promise<SharedArrayBuffer> => {
        if (!allocatedFirst) {
          allocatedFirst = true;
          return new SharedArrayBuffer(byteLength);
        }
        return (await ensureAllocator()).allocate(byteLength);
      };
      const totalExpectedBytes = data.sharedSampleCount * BigInt(data.sharedSampleBytes ?? 1);
      const chunkBytesLimit = BigInt(data.sharedChunkBytes ?? DEFAULT_SHARED_CHUNK_BYTES);
      if (totalExpectedBytes > chunkBytesLimit) void ensureAllocator().catch(() => {});
      let lastSharedAt = -Infinity,
        lastReportedSamples = 0n;
      const reportSharedProgress = (
        allocatedBytes: number,
        publishedSamples: bigint,
        publisher: SharedPublisherMetrics,
        force = false,
      ): void => {
        const now = performance.now();
        if (
          force ||
          (publishedSamples > 0n && lastReportedSamples === 0n) ||
          now - lastSharedAt >= PROGRESS_INTERVAL_MS ||
          publishedSamples === data.sharedSampleCount
        ) {
          lastSharedAt = now;
          lastReportedSamples = publishedSamples;
          post({
            type: 'shared-progress',
            allocatedBytes,
            publishedSamples,
            publisher,
            driverDiagnostics,
          });
        }
      };
      const producer = new SharedChunkProducer({
        sampleCount: data.sharedSampleCount,
        chunkBytes: data.sharedChunkBytes,
        bytesPerSample: data.sharedSampleBytes,
        allocate: allocateShared,
        onProgress: (bytes, samples, publisher) => reportSharedProgress(bytes, samples, publisher),
      });
      session.producer = producer;
      for (const port of session.pendingConsumers.splice(0)) producer.addConsumer(port);
      controller.signal.throwIfAborted();
      await Promise.all([producer.prepare(), deviceReady]);
      if (data.store) {
        const channel = new MessageChannel();
        producer.addConsumer(channel.port1);
        const reader = new SharedChunkReader(channel.port2, data.sharedSampleBytes ?? 1);
        packedDigital = {
          channelCount: data.configuration.logicChannels,
          samplerate: data.configuration.sampleRate,
          labels: deviceChannelIndices(data.configuration, 'logic').map((index) => `D${index}`),
          get length() {
            return producer.length;
          },
          async readPackedRange(start, end, channels = data.configuration.logicChannels) {
            const raw = reader.readRange(start, end);
            if (!raw) throw new Error('Requested capture range is not committed');
            return normalizePackedSamples(raw, data.sharedSampleBytes ?? 1, channels);
          },
        };
      }
      reportSharedProgress(producer.allocatedBytes, producer.length, producer.publisherMetrics, true);
    }
    const device = await deviceReady;
    controller.signal.throwIfAborted();
    validateDeviceConfiguration(device, data.configuration);
    let configuration = data.configuration;
    if (continuous) {
      const capability = device.getCapabilities(configuration).sampleCount;
      const maximum =
        capability.kind === 'list'
          ? capability.values.reduce((best, value) => (BigInt(value) > BigInt(best) ? value : best))
          : BigInt(capability.max) - ((BigInt(capability.max) - BigInt(capability.min)) % BigInt(capability.step));
      configuration = { ...configuration, sampleCount: maximum };
      validateDeviceConfiguration(device, configuration);
    }
    const description = device.getAcquisitionDescription(configuration);
    const sharedDigital =
      configuration.logicChannels > 0 && (description.layout === 'packed-logic' || description.layout === 'multi-rate');
    if (!continuous && !!session.producer !== sharedDigital)
      throw new Error('Driver acquisition layout does not match the capture pipeline');
    if (continuous) {
      if (!budget || !storeServer || !data.storePort) throw new Error('Continuous acquisition requires Worker storage');
      rolling = new RollingCapture(
        data.configuration,
        budget,
        BigInt(configuration.sampleCount),
        description.layout === 'channel-arrays',
      );
      session.rolling = rolling;
      if (data.ringViewPort) rolling.store.addRingConsumer(data.ringViewPort);
      for (const port of session.pendingRingConsumers.splice(0)) rolling.store.addRingConsumer(port);
      storeServer.connect(data.storePort);
    } else if (description.layout === 'multi-rate') {
      if (!budget || !storeServer || !data.storePort) throw new Error('Multi-rate acquisition requires Worker storage');
      multiRate = new MultiRateCapture(data.configuration, budget);
      storeServer.connect(data.storePort);
    }
    let borrowed: ArrayBuffer | null = null;
    const context: ManagedSampleSourceContext = {
      signal: controller.signal,
      mode: data.mode,
      chunkSamples: data.chunkSamples,
      reportDiagnostics: (snapshot) => {
        Object.assign((driverDiagnostics ??= {}), snapshot);
      },
      reportTransferProgress: (progress) => post({ type: 'transfer-progress', progress }),
      acquireBuffer: async () => {
        controller.signal.throwIfAborted();
        return (borrowed =
          session.available.shift() ??
          (await new Promise<ArrayBuffer>((resolve, reject) => {
            session.waiter = { resolve, reject };
          })));
      },
    };
    const createSource = () =>
      (description.layout === 'multi-rate' && device.layout === 'multi-rate'
        ? device.createMultiRateSource(configuration, context)
        : device.layout !== 'channel-arrays'
          ? device.createPackedSource(configuration, context)
          : device.createSource(configuration, context))[Symbol.asyncIterator]();
    iterator = createSource();
    let lastYield = performance.now();
    while (true) {
      controller.signal.throwIfAborted();
      const result = await iterator.next();
      if (result.done) {
        controller.signal.throwIfAborted();
        if (rolling) {
          await iterator.return?.();
          rolling.nextSource();
          iterator = createSource();
          await yieldWorkerTask();
          continue;
        }
        break;
      }
      const timeline = 'format' in result.value && result.value.format === 'timeline';
      if (!borrowed && !timeline) throw new Error('Worker driver must use the managed buffer contract');
      if (session.producer && 'format' in result.value && result.value.format === 'packed-logic') {
        const sampleBytes = packedLogicSampleBytes(result.value);
        if (
          session.producer.bytesPerSample !== sampleBytes ||
          result.value.startSample !== session.producer.length ||
          result.value.sampleRate !== configuration.sampleRate ||
          result.value.channelCount !== configuration.logicChannels
        )
          throw new Error('Device digital layout or sample continuity changed during capture');
        const bytes = result.value.length * sampleBytes;
        await session.producer.append(result.value.data.subarray(0, bytes));
      } else if (data.store) {
        appendChunk(result.value);
        const deferForAnalog =
          !!rolling &&
          rolling.logicChannelCount > 0 &&
          rolling.analogChannels.length > 0 &&
          'format' in result.value &&
          result.value.format === 'packed-logic' &&
          performance.now() - lastProgressAt < 80;
        if (!deferForAnalog) reportLocal();
      }
      const buffer = borrowed;
      borrowed = null;
      if (buffer) {
        if (session.producer || data.store) {
          session.available.push(buffer);
        } else {
          post({ type: 'chunk', chunk: result.value, buffer }, [buffer]);
        }
      }
      if (performance.now() - lastYield >= 12) {
        await yieldWorkerTask();
        controller.signal.throwIfAborted();
        lastYield = performance.now();
      }
    }
    if (session.producer && session.producer.length !== data.sharedSampleCount)
      throw new Error(`Shared capture ended at ${session.producer.length} of ${data.sharedSampleCount} samples`);
  } catch (error) {
    if (controller.signal.aborted) terminal = 'stopped';
    else {
      terminal = 'error';
      failure = componentFailure(error);
    }
  } finally {
    try {
      await iterator?.return?.();
    } catch (error) {
      if (terminal !== 'stopped') {
        terminal = 'error';
        failure = componentFailure(error);
      }
    }
    const producer = session.producer;
    if (producer?.state === 'open') producer.finish(terminal, failure.message || undefined);
    if (producer)
      post({
        type: 'shared-progress',
        allocatedBytes: producer.allocatedBytes,
        publishedSamples: producer.length,
        publisher: producer.publisherMetrics,
        driverDiagnostics,
      });
    session.allocator?.close();
    session.allocator = null;
    for (const port of session.pendingConsumers.splice(0)) port.close();
    for (const port of session.pendingRingConsumers.splice(0)) port.close();
    const finalStore = store as PlanarSampleStore | null,
      finalPadding = padding as Uint8Array | null;
    if (finalStore && budget) {
      try {
        finalStore.finalizePyramid();
      } catch (error) {
        if (terminal !== 'stopped') {
          terminal = 'error';
          failure = componentFailure(error);
        }
      }
      storeServer?.publish();
      post({
        type: 'local-done',
        metadata: storeServer!.metadata(),
        length: finalStore.length,
        memory: budget.snapshot(),
        stopReason: terminal,
        ...(failure.message ? { error: failure.message } : {}),
        timings: finalStore.timings,
        driverDiagnostics,
      });
    }
    if (finalPadding) budget?.release(finalPadding.buffer);
    const finalMultiRate = multiRate as MultiRateCapture | null;
    if (finalMultiRate && budget) {
      storeServer!.publish();
      post({
        type: 'local-done',
        metadata: storeServer!.metadata(),
        length: finalMultiRate.store.length,
        memory: budget.snapshot(),
        stopReason: terminal,
        ...(failure.message ? { error: failure.message } : {}),
        driverDiagnostics,
      });
    }
    const finalRolling = rolling as RollingCapture | null;
    if (finalRolling && budget) {
      finalRolling.store.finish(terminal);
      storeServer!.publish();
      post({
        type: 'local-done',
        metadata: storeServer!.metadata(),
        length: finalRolling.store.length,
        memory: budget.snapshot(),
        stopReason: terminal,
        ...(failure.message ? { error: failure.message } : {}),
        driverDiagnostics,
      });
    }
    if (producer) retainedProducer = { sessionId, producer };
    if (storeServer) {
      retainedRolling = finalRolling ? { sessionId, rolling: finalRolling } : null;
      retainedStoreSessionId = sessionId;
      retainedStoreCleanup = () => {
        storeServer.dispose();
        finalRolling?.store.dispose();
        for (const analog of finalRolling?.analogChannels ?? []) {
          if ('dispose' in analog.store && typeof analog.store.dispose === 'function') analog.store.dispose();
        }
        finalStore?.dispose();
        for (const analog of analogStores) analog.dispose();
        if (finalMultiRate) {
          if ('dispose' in finalMultiRate.store && typeof finalMultiRate.store.dispose === 'function')
            finalMultiRate.store.dispose();
          for (const analog of finalMultiRate.analogChannels) {
            if ('dispose' in analog.store && typeof analog.store.dispose === 'function') analog.store.dispose();
          }
        }
      };
    }
    if (terminal === 'error') post({ type: 'error', ...failure, message: failure.message || 'Acquisition failed' });
    else post({ type: 'done' });
    post({ type: 'closed' });
  }
}
