import {
  defaultDeviceConfiguration,
  numericChoices,
  type DeviceCapabilities,
  type DeviceConfiguration,
  type NumericCapability,
  type CaptureMode,
} from '../libhakei/device.js';
import type { DeviceControl } from './device-protocol.js';
import { formatDuration, formatRate, formatSampleCount } from '../libhakei/units.js';
import { numberFraction } from '../libhakei/sample-index.js';
import { errorLabel, hasMessage, numberLabel, t, translateDOM } from './i18n.js';

const SELECTED_DEVICE_KEY = 'hakei.device';
const DEFAULT_DEVICE_ID = 'demo';
export class DeviceControls {
  onChange: (() => void) | null = null;
  onConnectionChange: (() => void) | null = null;
  onModeChange: (() => void) | null = null;
  private busy = false;
  private timebaseOnly = false;
  private digitalRate = 0;
  private durationSeconds?: number;
  private legacySampleCount: number | bigint = 1n;
  private samplingCapabilities?: DeviceCapabilities;
  private logicSelection: number[] = [];
  private analogSelection: number[] = [];
  private connecting = false;
  private updatingTransport = false;
  private configuring = false;
  private configurationSequence = 0;
  private configurationKey = '';
  private optionsKey = '';
  private connectionSequence = 0;
  private configurationError: unknown = null;
  private connectionError: unknown = null;
  private pendingTransport?: { mode?: string; port?: number };
  private devicesList: DeviceControl[];
  private readonly transportTimer: ReturnType<typeof setInterval>;
  private readonly onLocaleChange: () => void;
  constructor(
    readonly form: HTMLFormElement,
    devices: readonly DeviceControl[],
  ) {
    this.devicesList = [...devices];
    const select = this.control<HTMLSelectElement>('device-select');
    const mode = this.control<HTMLSelectElement>('capture-mode');
    this.populateDeviceSelect();
    const remembered = this.rememberedDevice();
    const defaultDevice = this.devicesList.find((device) => device.descriptor.id === DEFAULT_DEVICE_ID);
    if (remembered) select.value = remembered;
    else if (defaultDevice) select.value = defaultDevice.descriptor.id;
    this.bindDevices();
    this.bindModeToggle();
    const connect = form.querySelector<HTMLButtonElement>('#connect-device');
    const disconnect = form.querySelector<HTMLButtonElement>('#disconnect-device');
    connect?.addEventListener('click', () => {
      if (this.busy || this.connecting) return;
      void this.updateConnection('connect');
    });
    disconnect?.addEventListener('click', () => {
      if (this.busy || this.connecting) return;
      void this.updateConnection('disconnect');
    });
    this.selectDevice();
    select.addEventListener('change', () => {
      ++this.connectionSequence;
      this.connecting = false;
      this.rememberDevice();
      this.selectDevice();
      void this.restoreAuthorizedDevices();
    });
    form.addEventListener('change', (event) => {
      if (event.target === mode) {
        this.syncModeToggle();
        this.rememberCaptureMode();
        this.onModeChange?.();
        return;
      }
      const targetId = (event.target as HTMLElement).id;
      if (
        event.target === select ||
        targetId === 'device-transport' ||
        targetId === 'device-transport-port' ||
        this.busy
      )
        return;
      if (targetId.startsWith('device-option-')) this.rememberOptions();
      if (targetId === 'capture-duration') this.durationSeconds = Number(this.control('capture-duration').value);
      void this.refreshCapabilities();
    });
    this.onLocaleChange = () => {
      if (this.samplingCapabilities) this.renderSampling(this.configuration(), this.samplingCapabilities);
      this.refreshConnection();
    };
    window.addEventListener('hakei:localechange', this.onLocaleChange);
    void this.restoreAuthorizedDevices();
    this.transportTimer = setInterval(() => {
      if (!this.busy && !this.connecting && !this.configuring && this.device.descriptor.transport)
        void this.updateTransport();
    }, 3000);
  }
  get devices(): readonly DeviceControl[] {
    return this.devicesList;
  }
  setDevices(devices: readonly DeviceControl[]): void {
    const previousId = this.form.querySelector<HTMLSelectElement>('#device-select')?.value;
    for (const old of this.devicesList) old.onConnectionChange = null;
    this.devicesList = [...devices];
    this.populateDeviceSelect();
    this.bindDevices();
    const select = this.control<HTMLSelectElement>('device-select');
    const stillPresent = this.devicesList.some((device) => device.descriptor.id === previousId);
    if (stillPresent && previousId) select.value = previousId;
    else {
      const remembered = this.rememberedDevice();
      const fallback =
        this.devicesList.find((device) => device.descriptor.id === DEFAULT_DEVICE_ID) ?? this.devicesList[0];
      if (remembered) select.value = remembered;
      else if (fallback) select.value = fallback.descriptor.id;
    }
    if (this.devicesList.length && (!stillPresent || select.value !== previousId)) {
      ++this.connectionSequence;
      this.connecting = false;
      this.selectDevice();
      void this.restoreAuthorizedDevices();
    } else if (this.devicesList.length) {
      this.refreshConnection();
      translateDOM(this.form);
    }
  }
  private bindModeToggle(): void {
    const toggle = this.form.querySelector<HTMLElement>('#capture-mode-toggle');
    if (!toggle) return;
    toggle.addEventListener('click', (event) => {
      if (this.busy || this.connecting) return;
      const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-mode]');
      if (!button) return;
      const next = button.dataset.mode === 'continuous' ? 'continuous' : 'single';
      const select = this.control<HTMLSelectElement>('capture-mode');
      if (select.value === next) return;
      select.value = next;
      this.syncModeToggle();
      this.rememberCaptureMode();
      this.onModeChange?.();
    });
  }
  private syncModeToggle(): void {
    const toggle = this.form.querySelector<HTMLElement>('#capture-mode-toggle');
    if (!toggle) return;
    const current = this.captureMode;
    const disabled = this.busy || this.connecting;
    for (const button of toggle.querySelectorAll<HTMLButtonElement>('button[data-mode]')) {
      const active = button.dataset.mode === current;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
      button.disabled = disabled;
    }
  }
  dispose(): void {
    clearInterval(this.transportTimer);
    window.removeEventListener('hakei:localechange', this.onLocaleChange);
    for (const device of this.devicesList) device.onConnectionChange = null;
  }
  private populateDeviceSelect(): void {
    const select = this.control<HTMLSelectElement>('device-select');
    select.replaceChildren();
    for (const device of this.devicesList) {
      const option = document.createElement('option');
      option.value = device.descriptor.id;
      this.caption(option, `driver.${device.descriptor.id}.name`, device.descriptor.name);
      select.append(option);
    }
  }
  private bindDevices(): void {
    for (const device of this.devicesList)
      device.onConnectionChange = () => {
        if (device === this.device) {
          if (!this.busy) this.renderOptions();
          this.reconcileChannelSelection();
          this.refreshConnection();
          this.onConnectionChange?.();
        }
      };
  }
  private control<T extends HTMLInputElement | HTMLSelectElement = HTMLInputElement>(id: string): T {
    const node = this.form.querySelector<T>(`#${id}`);
    if (!node) throw new Error(`Missing device control: ${id}`);
    return node;
  }
  get device(): DeviceControl {
    const device = this.devices.find((item) => item.descriptor.id === this.control('device-select').value);
    if (!device) throw new Error('Select an available device');
    return device;
  }
  get ready(): boolean {
    return (
      this.logicSelection.length + this.analogSelection.length > 0 &&
      !this.connecting &&
      !this.configuring &&
      !this.configurationError &&
      this.device.connected !== false
    );
  }
  get captureMode(): CaptureMode {
    return this.control('capture-mode').value === 'continuous' ? 'continuous' : 'single';
  }
  channelCapacity(kind: 'logic' | 'analog'): number {
    const inputs = kind === 'analog' ? this.device.descriptor.analogInputs : this.device.descriptor.logicInputs;
    if (inputs) return inputs.reduce((maximum, input) => Math.max(maximum, input.index + 1), 0);
    const capability = this.device.descriptor.capabilities[`${kind}Channels`];
    return capability.kind === 'list' ? Math.max(...capability.values) : capability.max;
  }
  channelIndices(kind: 'logic' | 'analog'): readonly number[] {
    const inputs = kind === 'analog' ? this.device.descriptor.analogInputs : this.device.descriptor.logicInputs;
    return (
      inputs?.map((input) => input.index) ?? Array.from({ length: this.channelCapacity(kind) }, (_, index) => index)
    );
  }
  selectedChannels(kind: 'logic' | 'analog'): readonly number[] {
    return kind === 'logic' ? this.logicSelection : this.analogSelection;
  }
  channelAvailable(kind: 'logic' | 'analog', index: number): boolean {
    const inputs = kind === 'analog' ? this.device.descriptor.analogInputs : this.device.descriptor.logicInputs;
    return !inputs || inputs.some((input) => input.index === index);
  }
  channelName(kind: 'logic' | 'analog', index: number): string {
    return (
      (kind === 'analog'
        ? this.device.descriptor.analogInputs?.find((input) => input.index === index)?.name
        : this.device.descriptor.logicInputs?.find((input) => input.index === index)?.name) ??
      `${kind === 'analog' ? 'A' : 'D'}${index}`
    );
  }
  selectChannel(kind: 'logic' | 'analog', channel: number, enabled: boolean): void {
    if (this.busy || !this.channelAvailable(kind, channel)) return;
    const selected = new Set(this.selectedChannels(kind));
    if (enabled) selected.add(channel);
    else selected.delete(channel);
    if (kind === 'logic') {
      const available = this.channelIndices('logic');
      const index = available.indexOf(channel);
      if (enabled && index >= 0) this.logicSelection = [...available.slice(0, index + 1)];
      else this.logicSelection = this.logicPrefix(available.filter((item) => selected.has(item)));
    } else this.analogSelection = [...selected].sort((a, b) => a - b);
    try {
      localStorage.setItem(
        `hakei.${this.device.descriptor.id}.channels`,
        JSON.stringify({ logic: this.logicSelection, analog: this.analogSelection }),
      );
    } catch {}
    void this.refreshCapabilities();
  }
  configuration(): DeviceConfiguration {
    const sampleRate =
      this.logicSelection.length && this.timebaseOnly ? this.digitalRate : Number(this.control('sample-rate').value);
    const analogSampleRate = this.samplingCapabilities?.analogSampleRate
      ? Number(this.control('analog-sample-rate').value)
      : undefined;
    const options = Object.fromEntries(
      this.device.descriptor.options.map((option) => {
        const value = this.control(`device-option-${option.id}`).value;
        return [option.id, option.kind === 'number' ? Number(value) : value];
      }),
    );
    return {
      sampleRate,
      ...(analogSampleRate === undefined ? {} : { analogSampleRate }),
      sampleCount:
        this.durationSeconds === undefined
          ? this.legacySampleCount
          : this.durationSamples(this.durationSeconds, sampleRate, this.samplingCapabilities!.sampleCount),
      logicChannels: this.logicSelection.length,
      analogChannels: this.analogSelection.length,
      logicChannelIndices: [...this.logicSelection],
      analogChannelIndices: [...this.analogSelection],
      options,
    };
  }
  private caption(node: HTMLElement, key: string, fallback: string): void {
    if (hasMessage(key)) {
      node.dataset.i18n = key;
      node.textContent = t(key);
    } else node.textContent = fallback;
  }
  private rememberedDevice(): string | undefined {
    try {
      const id = localStorage.getItem(SELECTED_DEVICE_KEY);
      return this.devices.some((device) => device.descriptor.id === id) ? id! : undefined;
    } catch {
      return undefined;
    }
  }
  private rememberDevice(): void {
    try {
      localStorage.setItem(SELECTED_DEVICE_KEY, this.control<HTMLSelectElement>('device-select').value);
    } catch {}
  }
  private restoreChannelSelection(): void {
    try {
      const saved = JSON.parse(localStorage.getItem(`hakei.${this.device.descriptor.id}.channels`) ?? 'null');
      for (const kind of ['logic', 'analog'] as const) {
        const indices: unknown = saved?.[kind];
        if (
          Array.isArray(indices) &&
          indices.every((id) => Number.isInteger(id) && id >= 0) &&
          new Set(indices).size === indices.length
        ) {
          const filtered = indices.filter((id) => this.channelAvailable(kind, id)).sort((a, b) => a - b);
          const next = filtered.length || !indices.length ? filtered : [...this.channelIndices(kind)];
          if (kind === 'logic') {
            const prefix = this.logicPrefix(next);
            this.logicSelection = prefix.length || !next.length ? prefix : [...this.channelIndices(kind)];
          } else this.analogSelection = next;
        } else if (indices === undefined && kind === 'logic' && this.device.descriptor.logicInputs) {
          this.logicSelection = [...this.channelIndices(kind)];
        }
      }
    } catch {}
  }
  private reconcileChannelSelection(): void {
    const logic = this.logicPrefix(this.logicSelection.filter((id) => this.channelAvailable('logic', id)));
    const analog = this.analogSelection.filter((id) => this.channelAvailable('analog', id));
    if (logic.length === this.logicSelection.length && analog.length === this.analogSelection.length) return;
    this.logicSelection = logic;
    this.analogSelection = analog;
    this.onChange?.();
  }
  private logicPrefix(selection: readonly number[]): number[] {
    const selected = new Set(selection),
      prefix: number[] = [];
    for (const channel of this.channelIndices('logic')) {
      if (!selected.has(channel)) break;
      prefix.push(channel);
    }
    return prefix;
  }
  private selectDevice(): void {
    const defaults = defaultDeviceConfiguration(this.device.descriptor);
    this.logicSelection =
      this.device.descriptor.logicInputs?.map((input) => input.index) ??
      Array.from({ length: defaults.logicChannels }, (_, i) => i);
    this.analogSelection = Array.from({ length: defaults.analogChannels }, (_, i) => i);
    this.restoreChannelSelection();
    this.restoreCaptureMode();
    const configuration = {
      ...defaults,
      sampleRate: Number(this.savedSampling('sampleRate') ?? defaults.sampleRate),
      ...(defaults.analogSampleRate === undefined
        ? {}
        : {
            analogSampleRate: Number(this.savedSampling('analogSampleRate') ?? defaults.analogSampleRate),
          }),
      sampleCount: this.savedSampling('sampleCount') ?? defaults.sampleCount,
    };
    this.legacySampleCount = configuration.sampleCount;
    try {
      const saved = Number(localStorage.getItem(`hakei.${this.device.descriptor.id}.durationSeconds`));
      this.durationSeconds = Number.isFinite(saved) && saved > 0 ? saved : undefined;
    } catch {
      this.durationSeconds = undefined;
    }
    this.renderSampling(configuration, this.device.descriptor.capabilities);
    this.renderOptions(true);
    this.connectionError = null;
    this.refreshConnection();
    void this.refreshCapabilities();
    translateDOM(this.form);
  }
  private renderOptions(reset = false): void {
    const key = JSON.stringify([this.device.descriptor.id, this.device.descriptor.options]);
    if (!reset && key === this.optionsKey) return;
    const remembered = this.savedOptions();
    const previous = new Map<string, string>();
    if (!reset)
      for (const input of this.form.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
        '#device-options input, #device-options select',
      ))
        previous.set(input.id, input.value);
    this.optionsKey = key;
    const container = this.form.querySelector<HTMLElement>('#device-options')!;
    container.replaceChildren();
    for (const option of this.device.descriptor.options) {
      if (option.hidden) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.id = `device-option-${option.id}`;
        input.value = String(previous.get(input.id) ?? remembered[option.id] ?? option.default);
        container.append(input);
        continue;
      }
      const label = document.createElement('label');
      label.className = 'field';
      const caption = document.createElement('span');
      this.caption(caption, `driver.${this.device.descriptor.id}.option.${option.id}`, option.name);
      label.append(caption);
      let input: HTMLInputElement | HTMLSelectElement;
      if (option.kind === 'choice') {
        input = document.createElement('select');
        for (const value of option.values) {
          const item = document.createElement('option');
          item.value = value;
          this.caption(item, `driver.${this.device.descriptor.id}.value.${value}`, option.labels?.[value] ?? value);
          input.append(item);
        }
      } else if (option.kind === 'number') {
        input = document.createElement('input');
        input.type = 'number';
        input.required = true;
        input.step = String(option.step ?? 'any');
        if (option.min !== undefined) input.min = String(option.min);
        if (option.max !== undefined) input.max = String(option.max);
      } else {
        input = document.createElement('input');
        input.type = 'text';
      }
      input.id = `device-option-${option.id}`;
      const saved = previous.get(input.id) ?? remembered[option.id];
      const valid =
        saved !== undefined &&
        (option.kind === 'choice'
          ? option.values.includes(saved)
          : option.kind === 'text'
            ? true
            : Number.isFinite(Number(saved)) &&
              (option.min === undefined || Number(saved) >= option.min) &&
              (option.max === undefined || Number(saved) <= option.max));
      input.value = valid ? saved! : String(option.default);
      label.append(input);
      if (option.description) {
        const hint = document.createElement('small');
        hint.className = 'hint';
        this.caption(hint, `driver.${this.device.descriptor.id}.hint.${option.id}`, option.description);
        label.append(hint);
      }
      container.append(label);
    }
    container.hidden = !this.device.descriptor.options.some((option) => !option.hidden);
  }
  setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    this.refreshConnection();
  }
  private refreshConnection(): void {
    const device = this.device,
      row = this.form.querySelector<HTMLElement>('#device-connection');
    if (!row) return;
    let transportField = row.querySelector<HTMLElement>('#device-transport-field');
    let transport = row.querySelector<HTMLSelectElement>('#device-transport');
    let transportStatus = row.querySelector<HTMLElement>('#device-transport-status');
    let portField = row.querySelector<HTMLElement>('#device-transport-port-field');
    let portInput = row.querySelector<HTMLInputElement>('#device-transport-port');
    if (device.descriptor.transport && (!transportField || transportField.dataset.driverId !== device.descriptor.id)) {
      transportField?.remove();
      portField?.remove();
      const label = document.createElement('label');
      label.className = 'field';
      label.id = 'device-transport-field';
      label.dataset.driverId = device.descriptor.id;
      const name = document.createElement('span');
      this.caption(name, `driver.${device.descriptor.id}.transport.label`, 'USB transport');
      transport = document.createElement('select');
      transport.id = 'device-transport';
      for (const mode of device.descriptor.transport.choices) {
        const option = document.createElement('option');
        option.value = mode;
        this.caption(option, `driver.${device.descriptor.id}.transport.${mode}`, mode);
        transport.append(option);
      }
      transport.addEventListener('change', () => {
        void this.updateTransport(transport!.value);
      });
      transportStatus = document.createElement('strong');
      transportStatus.id = 'device-transport-status';
      transportStatus.role = 'status';
      label.append(name, transport, transportStatus);
      row.prepend(label);
      transportField = label;
      portField = null;
      portInput = null;
    }
    if (device.descriptor.transport?.port !== undefined && !portField) {
      const label = document.createElement('label');
      label.className = 'field';
      label.id = 'device-transport-port-field';
      const name = document.createElement('span');
      this.caption(name, `driver.${device.descriptor.id}.transport.port`, 'Native relay port');
      portInput = document.createElement('input');
      portInput.type = 'number';
      portInput.id = 'device-transport-port';
      portInput.min = '1';
      portInput.max = '65535';
      portInput.step = '1';
      portInput.inputMode = 'numeric';
      let committedRaw = '';
      const commitPort = () => {
        const current = this.device.descriptor.transport;
        if (!current) return;
        const raw = portInput!.value.trim();
        if (raw === committedRaw) return;
        committedRaw = raw;
        const port = raw ? Number(raw) : (current.defaultPort ?? current.port ?? 17641);
        void this.updateTransport(transport?.value ?? current.selected, port);
      };
      portInput.addEventListener('focus', () => {
        committedRaw = portInput!.value.trim();
      });
      portInput.addEventListener('change', commitPort);
      portInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commitPort();
          portInput!.blur();
        }
      });
      label.append(name, portInput);
      transportField?.after(label);
      portField = label;
    }
    if (transportField) transportField.hidden = !device.descriptor.transport;
    if (portField) portField.hidden = device.descriptor.transport?.port === undefined;
    if (transport && device.descriptor.transport) {
      transport.value = device.descriptor.transport.selected;
      transport.disabled = this.busy || this.connecting || this.configuring;
      this.caption(
        transportStatus!,
        `driver.${device.descriptor.id}.transport.active.${device.descriptor.transport.active ?? 'none'}`,
        'Disconnected',
      );
      transportStatus!.dataset.transport = device.descriptor.transport.active ?? 'none';
      if (portInput && device.descriptor.transport.port !== undefined) {
        if (document.activeElement !== portInput) portInput.value = String(device.descriptor.transport.port);
        if (device.descriptor.transport.defaultPort !== undefined)
          portInput.placeholder = String(device.descriptor.transport.defaultPort);
        portInput.disabled =
          this.busy || this.connecting || this.configuring || device.descriptor.transport.selected === 'webusb';
      }
    }
    const disconnected = device.connected === false;
    this.form.querySelector<HTMLElement>('#device-sampling')!.hidden = disconnected;
    this.form.querySelector<HTMLElement>('#device-options')!.hidden =
      disconnected || !device.descriptor.options.some((option) => !option.hidden);
    row.hidden = device.connected === undefined && !this.configuring && !this.configurationError;
    this.control<HTMLSelectElement>('device-select').disabled = this.busy || this.connecting;
    this.control<HTMLSelectElement>('capture-mode').disabled = this.busy || this.connecting;
    this.syncModeToggle();
    const connect = row.querySelector<HTMLButtonElement>('#connect-device')!,
      disconnect = row.querySelector<HTMLButtonElement>('#disconnect-device')!;
    connect.hidden = disconnect.hidden = device.connected === undefined;
    connect.disabled = this.busy || this.connecting || device.connected === true;
    disconnect.disabled = this.busy || this.connecting || !device.connected;
    for (const input of this.form.querySelectorAll<HTMLInputElement | HTMLSelectElement>(
      '#device-options input, #device-options select, #device-sampling input, #device-sampling select',
    ))
      input.disabled = this.busy || this.connecting;
    const status = row.querySelector<HTMLElement>('#device-connection-status')!;
    const error = this.connectionError ?? this.configurationError;
    status.textContent = error
      ? errorLabel(error, 'error.capture')
      : t(
          this.connecting
            ? 'device.connecting'
            : this.configuring
              ? 'device.configuring'
              : device.connected
                ? 'device.connected'
                : 'device.disconnected',
        );
  }
  private async restoreAuthorizedDevices(): Promise<void> {
    if (this.device.connected !== false) return;
    await this.updateConnection('restore');
  }
  private async updateTransport(mode?: string, port?: number): Promise<void> {
    if (this.busy || this.configuring) return;
    const explicit = mode !== undefined || port !== undefined;
    if (this.connecting || this.updatingTransport) {
      if (explicit) this.pendingTransport = { mode, port };
      return;
    }
    const device = this.device;
    const settingsKey = () =>
      JSON.stringify(
        [
          device.descriptor.capabilities,
          device.descriptor.logicInputs,
          device.descriptor.analogInputs,
          device.descriptor.options,
        ],
        (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
      );
    const previousSettings = settingsKey();
    const connected = device.connected;
    this.updatingTransport = true;
    if (explicit) {
      this.connecting = true;
      this.refreshConnection();
      this.onConnectionChange?.();
    }
    try {
      await device.setTransport(mode, port);
      if (device !== this.device) return;
      this.connectionError = null;
      if (connected && device.connected && previousSettings === settingsKey()) return;
      if (device === this.device) {
        this.restoreChannelSelection();
        this.reconcileChannelSelection();
        await this.refreshCapabilities();
      }
    } catch (error) {
      if (device === this.device) this.connectionError = error;
    } finally {
      this.updatingTransport = false;
      if (explicit) this.connecting = false;
      this.refreshConnection();
      this.onConnectionChange?.();
      const pending = this.pendingTransport;
      this.pendingTransport = undefined;
      if (pending !== undefined) void this.updateTransport(pending.mode, pending.port);
    }
  }
  private async updateConnection(action: 'connect' | 'disconnect' | 'restore'): Promise<void> {
    const device = this.device,
      sequence = ++this.connectionSequence;
    this.connecting = true;
    this.connectionError = null;
    this.refreshConnection();
    this.onConnectionChange?.();
    try {
      await device[action]();
      if (device === this.device && sequence === this.connectionSequence) {
        if (action !== 'disconnect') this.restoreChannelSelection();
        this.reconcileChannelSelection();
        await this.refreshCapabilities();
      }
    } catch (error) {
      if (device === this.device && sequence === this.connectionSequence) this.connectionError = error;
    } finally {
      if (device === this.device && sequence === this.connectionSequence) {
        this.connecting = false;
        this.refreshConnection();
        this.onConnectionChange?.();
      }
    }
  }
  async refreshCapabilities(): Promise<void> {
    const device = this.device,
      sequence = ++this.configurationSequence;
    this.configuring = true;
    this.configurationError = null;
    this.renderOptions();
    this.refreshConnection();
    this.onConnectionChange?.();
    try {
      if (device.connected === false) return;
      if (!this.logicSelection.length && !this.analogSelection.length) {
        this.onChange?.();
        return;
      }
      let settings = await device.configure(this.configuration());
      if (device !== this.device || sequence !== this.configurationSequence) return;
      const rate = settings.configuration.sampleRate;
      const capability = settings.capabilities.sampleCount;
      const counts = capability.kind === 'list' ? capability.values : [capability.min, capability.max];
      const minimum = Math.min(...counts.map(Number)) / rate;
      const maximum = Math.max(...counts.map(Number)) / rate;
      this.durationSeconds = Math.min(
        maximum,
        Math.max(minimum, this.durationSeconds ?? Number(settings.configuration.sampleCount) / rate),
      );
      const count = this.durationSamples(this.durationSeconds, rate, capability);
      if (count !== BigInt(settings.configuration.sampleCount))
        settings = await device.configure({ ...settings.configuration, sampleCount: count });
      if (device !== this.device || sequence !== this.configurationSequence) return;
      this.renderSampling(settings.configuration, settings.capabilities);
      for (const option of device.descriptor.options)
        if (!option.hidden)
          this.control(`device-option-${option.id}`).value = String(settings.configuration.options[option.id]);
      this.rememberOptions();
      this.rememberSampling();
      translateDOM(this.form);
      const key = JSON.stringify([
        device.descriptor.id,
        String(settings.configuration.sampleRate),
        String(settings.configuration.analogSampleRate ?? ''),
        String(settings.configuration.sampleCount),
        settings.configuration.logicChannelIndices,
        settings.configuration.analogChannelIndices,
        settings.configuration.options,
      ]);
      if (key !== this.configurationKey) {
        this.configurationKey = key;
        this.onChange?.();
      }
    } catch (error) {
      if (device === this.device && sequence === this.configurationSequence)
        this.configurationError = device.connected === false ? null : error;
    } finally {
      if (device === this.device && sequence === this.configurationSequence) {
        this.configuring = false;
        this.refreshConnection();
        this.onConnectionChange?.();
      }
    }
  }
  private renderSampling(configuration: DeviceConfiguration, capabilities: DeviceCapabilities): void {
    this.samplingCapabilities = capabilities;
    this.timebaseOnly = !!capabilities.timebaseOnly;
    if (!this.timebaseOnly) this.digitalRate = configuration.sampleRate;
    const container = this.form.querySelector<HTMLElement>('#device-sampling')!;
    const existingRate = container.querySelector<HTMLSelectElement>('#sample-rate');
    const existingAnalog = container.querySelector<HTMLSelectElement>('#analog-sample-rate');
    const existingDuration = container.querySelector<HTMLSelectElement>('#capture-duration');
    const hasAnalog = !!capabilities.analogSampleRate;
    const reusable = !!existingRate && !!existingDuration && !!existingAnalog === hasAnalog;

    const seconds = Number(configuration.sampleCount) / configuration.sampleRate;
    const cap = capabilities.sampleCount;
    const counts = cap.kind === 'list' ? cap.values : [cap.min, cap.max];
    const minimum = Math.min(...counts.map(Number)) / configuration.sampleRate;
    const maximum = Math.max(...counts.map(Number)) / configuration.sampleRate;
    const selected = this.durationSeconds ?? seconds;
    const durationChoices = new Set<number>([minimum, selected]);
    if (cap.kind === 'list' || maximum <= 86400) durationChoices.add(maximum);
    for (let exponent = -9; exponent <= 1; exponent++)
      for (const multiplier of [1, 2, 5]) {
        const value = Number((multiplier * 10 ** exponent).toPrecision(12));
        if (value >= minimum && value <= maximum && value < 30) durationChoices.add(value);
      }
    for (const value of [30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400])
      if (value >= minimum && value <= maximum) durationChoices.add(value);
    const sortedDurations = [...durationChoices].sort((a, b) => a - b);

    const syncOptions = (
      select: HTMLSelectElement,
      entries: readonly { value: string; text: string }[],
      val: string,
    ) => {
      const same =
        select.options.length === entries.length &&
        entries.every(
          (entry, index) =>
            select.options[index]!.value === entry.value && select.options[index]!.textContent === entry.text,
        );
      if (!same) {
        select.replaceChildren();
        for (const entry of entries) {
          const item = document.createElement('option');
          item.value = entry.value;
          item.textContent = entry.text;
          select.append(item);
        }
      }
      if (select.value !== val) select.value = val;
    };

    const rateEntries = (capability: NumericCapability<number | bigint>, value: number | bigint) => {
      const choices = numericChoices(capability);
      const list = choices.map((choice) => ({ value: String(choice), text: formatRate(Number(choice)) }));
      if (!choices.some((choice) => String(choice) === String(value)))
        list.push({ value: String(value), text: formatRate(Number(value)) });
      return list;
    };

    if (reusable) {
      const rateField = existingRate.closest<HTMLElement>('label.field');
      if (rateField) rateField.hidden = this.timebaseOnly;
      syncOptions(
        existingRate,
        rateEntries(capabilities.sampleRate, configuration.sampleRate),
        String(configuration.sampleRate),
      );
      if (existingAnalog && capabilities.analogSampleRate) {
        const analogVal = configuration.analogSampleRate ?? capabilities.analogSampleRate.default;
        syncOptions(existingAnalog, rateEntries(capabilities.analogSampleRate, analogVal), String(analogVal));
      }
      syncOptions(
        existingDuration,
        sortedDurations.map((value) => ({ value: String(value), text: formatDuration(value) })),
        String(selected),
      );
      const preview = container.querySelector<HTMLElement>('#capture-duration-preview');
      const previewText = t('capture.durationPreview', { duration: formatDuration(seconds) });
      if (preview && preview.textContent !== previewText) preview.textContent = previewText;
    } else {
      container.replaceChildren();
      const label = document.createElement('label');
      label.className = 'field';
      label.hidden = this.timebaseOnly;
      const caption = document.createElement('span');
      this.caption(caption, 'capture.digitalSampleRate', t('capture.digitalSampleRate'));
      label.append(caption);
      this.numericControl(label, capabilities.sampleRate, configuration.sampleRate, 'sample-rate');
      container.append(label);

      if (capabilities.analogSampleRate) {
        const analogLabel = document.createElement('label');
        analogLabel.className = 'field';
        const analogCaption = document.createElement('span');
        this.caption(analogCaption, 'capture.analogSampleRate', t('capture.analogSampleRate'));
        analogLabel.append(analogCaption);
        this.numericControl(
          analogLabel,
          capabilities.analogSampleRate,
          configuration.analogSampleRate ?? capabilities.analogSampleRate.default,
          'analog-sample-rate',
        );
        container.append(analogLabel);
      }

      const duration = document.createElement('label');
      duration.className = 'field';
      const title = document.createElement('span');
      this.caption(title, 'capture.captureDuration', 'Capture duration');
      duration.append(title);
      const input = document.createElement('select');
      input.id = 'capture-duration';
      input.required = true;
      input.dataset.i18nAttrs = 'aria-label:capture.captureDuration';
      for (const value of sortedDurations) {
        const item = document.createElement('option');
        item.value = String(value);
        item.textContent = formatDuration(value);
        input.append(item);
      }
      input.value = String(selected);
      duration.append(input);
      container.append(duration);
      const preview = document.createElement('p');
      preview.id = 'capture-duration-preview';
      preview.className = 'hint';
      preview.textContent = t('capture.durationPreview', { duration: formatDuration(seconds) });
      container.append(preview);
    }

    const streams = [
      ...(configuration.logicChannels
        ? [
            {
              name: t('capture.digital'),
              sampleRate: configuration.sampleRate,
              count: BigInt(configuration.sampleCount),
              bits: undefined,
            },
          ]
        : []),
      ...(
        capabilities.analogTiming ??
        this.analogSelection.map((channel) => ({
          channel,
          sampleRate: capabilities.analogSampleRate
            ? (configuration.analogSampleRate ?? Number(capabilities.analogSampleRate.default))
            : configuration.sampleRate,
          outputBits: undefined,
        }))
      ).map((timing) => ({
        name: this.channelName('analog', timing.channel),
        sampleRate: timing.sampleRate,
        count: BigInt(Math.floor(seconds * timing.sampleRate)),
        bits: timing.outputBits,
      })),
    ];
    const existingStreams = [...container.querySelectorAll<HTMLElement>('p[data-stream-preview]')];
    const reuseStreams =
      existingStreams.length === streams.length &&
      streams.every((stream, index) => existingStreams[index]!.dataset.streamPreview === stream.name);
    if (reuseStreams) {
      streams.forEach((stream, index) => {
        const details = existingStreams[index]!;
        const text = `${stream.name} · ${formatRate(stream.sampleRate)}${stream.bits ? ` · ${stream.bits} bit` : ''} · ${t('capture.expectedSamples', { count: formatSampleCount(stream.count) })}`;
        if (details.textContent !== text) {
          details.textContent = text;
          details.title = numberLabel(stream.count);
        }
      });
    } else {
      for (const node of existingStreams) node.remove();
      for (const stream of streams) {
        const details = document.createElement('p');
        details.className = 'hint';
        details.dataset.streamPreview = stream.name;
        details.textContent = `${stream.name} · ${formatRate(stream.sampleRate)}${stream.bits ? ` · ${stream.bits} bit` : ''} · ${t('capture.expectedSamples', { count: formatSampleCount(stream.count) })}`;
        details.title = numberLabel(stream.count);
        container.append(details);
      }
    }
  }
  private durationSamples(seconds: number, rate: number, capability: DeviceCapabilities['sampleCount']): bigint {
    const [numerator, denominator] = numberFraction(seconds);
    let count = (numerator * BigInt(rate) + denominator / 2n) / denominator;
    if (capability.kind === 'list')
      return capability.values
        .map(BigInt)
        .reduce((best, value) =>
          (value > count ? value - count : count - value) < (best > count ? best - count : count - best) ? value : best,
        );
    const minimum = BigInt(capability.min),
      maximum = BigInt(capability.max),
      step = BigInt(capability.step);
    count = count < minimum ? minimum : count > maximum ? maximum : count;
    return minimum + ((count - minimum) / step) * step;
  }
  private captureModeKey(): string {
    return `hakei.${this.device.descriptor.id}.captureMode`;
  }
  private restoreCaptureMode(): void {
    const mode = this.control<HTMLSelectElement>('capture-mode');
    mode.value = 'single';
    try {
      if (localStorage.getItem(this.captureModeKey()) === 'continuous') mode.value = 'continuous';
    } catch {}
    this.syncModeToggle();
  }
  private rememberCaptureMode(): void {
    try {
      localStorage.setItem(this.captureModeKey(), this.captureMode);
    } catch {}
  }
  private samplingKey(key: 'sampleRate' | 'analogSampleRate' | 'sampleCount'): string {
    return `hakei.${this.device.descriptor.id}.${key}`;
  }
  private savedOptions(): Record<string, string> {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(`hakei.${this.device.descriptor.id}.options`) ?? 'null');
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      return Object.fromEntries(
        Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      );
    } catch {
      return {};
    }
  }
  private rememberOptions(): void {
    try {
      localStorage.setItem(
        `hakei.${this.device.descriptor.id}.options`,
        JSON.stringify(
          Object.fromEntries(
            this.device.descriptor.options.map((option) => [
              option.id,
              this.control(`device-option-${option.id}`).value,
            ]),
          ),
        ),
      );
    } catch {}
  }
  private savedSampling(key: 'sampleRate' | 'analogSampleRate' | 'sampleCount'): number | bigint | undefined {
    try {
      const raw = localStorage.getItem(this.samplingKey(key));
      if (!raw) return undefined;
      if (key === 'sampleCount') return BigInt(raw);
      const value = Number(raw);
      return Number.isSafeInteger(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }
  private rememberSampling(): void {
    try {
      if (!this.timebaseOnly) localStorage.setItem(this.samplingKey('sampleRate'), this.control('sample-rate').value);
      if (this.samplingCapabilities?.analogSampleRate)
        localStorage.setItem(this.samplingKey('analogSampleRate'), this.control('analog-sample-rate').value);
      localStorage.setItem(`hakei.${this.device.descriptor.id}.durationSeconds`, String(this.durationSeconds));
      localStorage.removeItem(this.samplingKey('sampleCount'));
    } catch {}
  }
  private numericControl(
    label: HTMLElement,
    capability: NumericCapability<number | bigint>,
    value: number | bigint,
    id: 'sample-rate' | 'analog-sample-rate',
  ): void {
    const input = document.createElement('select');
    input.required = true;
    const choices = numericChoices(capability);
    for (const choice of choices) {
      const option = document.createElement('option');
      option.value = String(choice);
      option.textContent = formatRate(Number(choice));
      input.append(option);
    }
    if (!choices.some((choice) => String(choice) === String(value))) {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = formatRate(Number(value));
      input.append(option);
    }
    input.id = id;
    input.value = String(value);
    input.dataset.i18nAttrs = 'aria-label:capture.rate';
    label.append(input);
  }
}
