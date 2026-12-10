import type { DriverDefinition } from '../drivers/definition.js';
import { restoreComponentError } from '../components.js';
import {
  resolveDeviceConfiguration,
  validateDeviceConfiguration,
  type DeviceConfiguration,
  type DeviceConfigurationState,
  type DeviceDescriptor,
  type SampleDevice,
} from '../libhakei/device.js';
import type {
  DeviceCommand,
  DeviceControl,
  DeviceRequest,
  DeviceResponse,
  DeviceState,
  WorkerAcquisitionDescription,
} from './device-protocol.js';

import { resetDriverInPool } from './worker-pool.js';

function configurationKey(configuration: DeviceConfiguration): string {
  return JSON.stringify(configuration, (_key, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value));
}

type Result = Extract<DeviceResponse, { type: 'result' }>;
export class DeviceClient implements DeviceControl {
  onConnectionChange: (() => void) | null = null;
  private state: DeviceState;
  private worker: Worker | null = null;
  private sequence = 0;
  private preparedCache: { key: string; description: WorkerAcquisitionDescription } | null = null;
  private readonly pending = new Map<
    number,
    {
      type: DeviceCommand['type'];
      resolve(value: Result): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(readonly definition: DriverDefinition) {
    this.state = { descriptor: definition.descriptor, connected: definition.connection ? false : undefined };
  }
  get descriptor(): DeviceDescriptor {
    return this.state.descriptor;
  }
  get connected(): boolean | undefined {
    return this.state.connected;
  }
  get initialization(): unknown {
    return this.state.initialization;
  }
  private get preferenceKey(): string {
    return 'hakei.driver.' + this.descriptor.id;
  }
  async restore(): Promise<boolean> {
    if (!this.definition.connection?.autoRestore || this.connected) return this.connected !== false;
    let initialization: unknown;
    try {
      initialization = JSON.parse(localStorage.getItem(this.preferenceKey) ?? 'null');
    } catch {}
    const result = await this.request({ type: 'restore', initialization });
    return result.restored ?? false;
  }
  async connect(): Promise<void> {
    if (!this.definition.connection) return;
    const initialization = await this.definition.connection.authorize(this.state.initialization);
    await this.request({ type: 'connect', initialization });
  }
  async disconnect(): Promise<void> {
    this.preparedCache = null;
    resetDriverInPool(this.descriptor.id);
    await this.request({ type: 'disconnect' });
  }
  async setTransport(mode?: string, port?: number): Promise<void> {
    this.preparedCache = null;
    await this.request({ type: 'transport', mode, ...(port === undefined ? {} : { port }) });
  }
  private get isLocalDemo(): boolean {
    return this.descriptor.id === 'demo' && !this.definition.connection && !this.definition.descriptor.transport;
  }
  private localDemoDevice(): SampleDevice {
    const descriptor = this.descriptor;
    return {
      layout: 'multi-rate',
      descriptor,
      getCapabilities: () => descriptor.capabilities,
      getAcquisitionDescription: (configuration: DeviceConfiguration) => ({
        layout: configuration.analogChannels ? ('multi-rate' as const) : ('packed-logic' as const),
        logicSampleBytes: configuration.logicChannels
          ? (Math.ceil(configuration.logicChannels / 8) as 1 | 2 | 3 | 4)
          : (1 as const),
        analogSampleBytes: 4 as const,
        chunkSamples: 1_048_576,
      }),
    } as unknown as SampleDevice;
  }
  async configure(configuration: DeviceConfiguration): Promise<DeviceConfigurationState> {
    if (this.isLocalDemo) return resolveDeviceConfiguration(this.localDemoDevice(), configuration);
    const result = await this.request({ type: 'configure', configuration });
    if (!result.settings) throw new Error('Device Worker returned no configuration');
    this.preparedCache =
      result.description && !this.descriptor.transport && this.connected === true
        ? { key: configurationKey(result.settings.configuration), description: result.description }
        : null;
    return result.settings;
  }
  async prepare(configuration: DeviceConfiguration): Promise<WorkerAcquisitionDescription> {
    if (this.isLocalDemo) {
      const device = this.localDemoDevice();
      validateDeviceConfiguration(device, configuration);
      const acquisition = device.getAcquisitionDescription(configuration);
      return { ...acquisition, worker: { driverId: this.descriptor.id, initialization: undefined } };
    }
    if (
      this.preparedCache &&
      !this.descriptor.transport &&
      this.connected === true &&
      this.preparedCache.key === configurationKey(configuration)
    ) {
      return this.preparedCache.description;
    }
    const result = await this.request({ type: 'prepare', configuration });
    if (!result.description) throw new Error('Device Worker returned no acquisition description');
    return result.description;
  }
  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('Device client disposed'));
    }
    this.pending.clear();
  }
  private update(state: DeviceState, notify = true): void {
    if (state.connected !== this.state.connected) {
      this.preparedCache = null;
      if (state.connected === false) resetDriverInPool(this.descriptor.id);
    }
    this.state = state;
    try {
      if (state.initialization !== undefined)
        localStorage.setItem(this.preferenceKey, JSON.stringify(state.initialization));
    } catch {}
    if (notify) this.onConnectionChange?.();
  }
  private fail(error: Error): void {
    this.preparedCache = null;
    this.worker?.terminate();
    this.worker = null;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
    this.update({ descriptor: this.definition.descriptor, connected: this.definition.connection ? false : undefined });
  }
  private request(command: DeviceCommand): Promise<Result> {
    if (!this.worker) {
      this.worker = new Worker(new URL('./device-control-worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = ({ data }: MessageEvent<DeviceResponse>) => {
        if (data.type === 'state') {
          this.update(data.state);
          return;
        }
        const item = this.pending.get(data.requestId);
        if (!item) return;
        clearTimeout(item.timer);
        this.pending.delete(data.requestId);
        if (data.type === 'error') item.reject(restoreComponentError(data));
        else {
          this.update(data.state, item.type !== 'configure' && item.type !== 'prepare');
          item.resolve(data);
        }
      };
      this.worker.onerror = (event) => {
        event.preventDefault();
        this.fail(new Error(event.message));
      };
      this.worker.onmessageerror = () => this.fail(new Error('Device Worker message could not be read'));
    }
    const worker = this.worker,
      requestId = ++this.sequence;
    const timeoutMs = command.type === 'restore' || command.type === 'connect' ? 30_000 : 15_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('Device Worker did not respond')), timeoutMs);
      this.pending.set(requestId, { type: command.type, resolve, reject, timer });
      try {
        worker.postMessage({ ...command, requestId, driverId: this.descriptor.id } satisfies DeviceRequest);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
