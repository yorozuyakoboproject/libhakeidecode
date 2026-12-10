interface PooledAcquisitionWorker {
  readonly worker: Worker;
  driverId: string;
  initKey: string;
}

const MAX_IDLE_DECODE_WORKERS = 2;

let idleAcquisition: PooledAcquisitionWorker | null = null;
let idleCaptureView: Worker | null = null;
let idleRollingView: Worker | null = null;
const idleDecode: Worker[] = [];

function serializeInit(initialization: unknown): string {
  if (initialization === undefined) return '';
  try {
    return JSON.stringify(initialization);
  } catch {
    return String(initialization);
  }
}

function clearHandlers(worker: Worker): void {
  worker.onmessage = null;
  worker.onerror = null;
  worker.onmessageerror = null;
}

function createAcquisitionWorker(): Worker {
  return new Worker(new URL('./acquisition-worker.js', import.meta.url), { type: 'module' });
}

function createCaptureViewWorker(): Worker {
  return new Worker(new URL('./capture-view-worker.js', import.meta.url), { type: 'module' });
}

function createRollingViewWorker(): Worker {
  return new Worker(new URL('./rolling-view-worker.js', import.meta.url), { type: 'module' });
}

function createDecodeWorker(): Worker {
  return new Worker(new URL('./decode-worker.js', import.meta.url), { type: 'module' });
}

export function warmupAcquisitionWorker(driverId: string, initialization?: unknown): void {
  if (typeof Worker === 'undefined' || !driverId) return;
  const initKey = serializeInit(initialization);
  if (idleAcquisition) {
    if (idleAcquisition.driverId === driverId && idleAcquisition.initKey === initKey) return;
    idleAcquisition.driverId = driverId;
    idleAcquisition.initKey = initKey;
    try {
      idleAcquisition.worker.postMessage({ type: 'warmup', driverId, initialization });
    } catch {
      idleAcquisition.worker.terminate();
      idleAcquisition = null;
    }
    return;
  }
  const worker = createAcquisitionWorker();
  idleAcquisition = { worker, driverId, initKey };
  worker.onerror = () => {
    if (idleAcquisition?.worker === worker) idleAcquisition = null;
    worker.terminate();
  };
  try {
    worker.postMessage({ type: 'warmup', driverId, initialization });
  } catch {
    if (idleAcquisition?.worker === worker) idleAcquisition = null;
    worker.terminate();
  }
}

export function acquireAcquisitionWorker(): Worker {
  if (idleAcquisition) {
    const { worker } = idleAcquisition;
    idleAcquisition = null;
    clearHandlers(worker);
    return worker;
  }
  return createAcquisitionWorker();
}

export function releaseAcquisitionWorker(worker: Worker, driverId: string, initialization?: unknown): void {
  clearHandlers(worker);
  if (idleAcquisition) {
    worker.terminate();
    return;
  }
  idleAcquisition = { worker, driverId, initKey: serializeInit(initialization) };
  worker.onerror = () => {
    if (idleAcquisition?.worker === worker) idleAcquisition = null;
    worker.terminate();
  };
}

export function resetDriverInPool(driverId?: string): void {
  if (!idleAcquisition) return;
  if (driverId && idleAcquisition.driverId !== driverId) return;
  try {
    idleAcquisition.worker.postMessage({ type: 'reset-driver' });
    idleAcquisition.driverId = '';
    idleAcquisition.initKey = '';
  } catch {
    idleAcquisition.worker.terminate();
    idleAcquisition = null;
  }
}

export function warmupCaptureViewWorker(): void {
  if (typeof Worker === 'undefined' || idleCaptureView) return;
  const worker = createCaptureViewWorker();
  idleCaptureView = worker;
  worker.onerror = () => {
    if (idleCaptureView === worker) idleCaptureView = null;
    worker.terminate();
  };
}

export function acquireCaptureViewWorker(): Worker {
  if (idleCaptureView) {
    const worker = idleCaptureView;
    idleCaptureView = null;
    clearHandlers(worker);
    return worker;
  }
  return createCaptureViewWorker();
}

export function releaseCaptureViewWorker(worker: Worker): void {
  clearHandlers(worker);
  if (idleCaptureView) {
    worker.terminate();
    return;
  }
  try {
    worker.postMessage({ type: 'reset' });
    idleCaptureView = worker;
    worker.onerror = () => {
      if (idleCaptureView === worker) idleCaptureView = null;
      worker.terminate();
    };
  } catch {
    worker.terminate();
  }
}

export function warmupRollingViewWorker(): void {
  if (typeof Worker === 'undefined' || idleRollingView) return;
  const worker = createRollingViewWorker();
  idleRollingView = worker;
  worker.onerror = () => {
    if (idleRollingView === worker) idleRollingView = null;
    worker.terminate();
  };
}

export function acquireRollingViewWorker(): Worker {
  if (idleRollingView) {
    const worker = idleRollingView;
    idleRollingView = null;
    clearHandlers(worker);
    return worker;
  }
  return createRollingViewWorker();
}

export function releaseRollingViewWorker(worker: Worker): void {
  clearHandlers(worker);
  if (idleRollingView) {
    worker.terminate();
    return;
  }
  try {
    worker.postMessage({ type: 'reset' });
    idleRollingView = worker;
    worker.onerror = () => {
      if (idleRollingView === worker) idleRollingView = null;
      worker.terminate();
    };
  } catch {
    worker.terminate();
  }
}

export function warmupDecodeWorker(decoders: readonly string[] = []): void {
  if (typeof Worker === 'undefined') return;
  let worker = idleDecode[0];
  if (!worker) {
    worker = createDecodeWorker();
    idleDecode.push(worker);
    worker.onerror = () => {
      const idx = idleDecode.indexOf(worker!);
      if (idx >= 0) idleDecode.splice(idx, 1);
      worker!.terminate();
    };
  }
  if (decoders.length) {
    try {
      worker.postMessage({ type: 'decode-warmup', decoders: [...decoders] });
    } catch {}
  }
}

export function acquireDecodeWorker(): Worker {
  const worker = idleDecode.pop();
  if (worker) {
    clearHandlers(worker);
    return worker;
  }
  return createDecodeWorker();
}

export function releaseDecodeWorker(worker: Worker): void {
  clearHandlers(worker);
  if (idleDecode.length >= MAX_IDLE_DECODE_WORKERS) {
    worker.terminate();
    return;
  }
  try {
    worker.postMessage({ type: 'decode-reset' });
    idleDecode.push(worker);
    worker.onerror = () => {
      const idx = idleDecode.indexOf(worker);
      if (idx >= 0) idleDecode.splice(idx, 1);
      worker.terminate();
    };
  } catch {
    worker.terminate();
  }
}

export function disposeWorkerPools(): void {
  if (idleAcquisition) {
    idleAcquisition.worker.terminate();
    idleAcquisition = null;
  }
  if (idleCaptureView) {
    idleCaptureView.terminate();
    idleCaptureView = null;
  }
  if (idleRollingView) {
    idleRollingView.terminate();
    idleRollingView = null;
  }
  for (const worker of idleDecode.splice(0)) worker.terminate();
}

if (typeof BroadcastChannel !== 'undefined') {
  try {
    const channel = new BroadcastChannel('hakei-plugins');
    channel.onmessage = () => {
      if (idleAcquisition) {
        idleAcquisition.worker.terminate();
        idleAcquisition = null;
      }
      for (const worker of idleDecode.splice(0)) worker.terminate();
    };
  } catch {}
}
