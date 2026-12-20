import {
  samplePosition,
  sampleFloor,
  sampleCeil,
  minSample,
  maxSample,
  absSample,
  compareSamples,
  scaleSamples,
  sampleRatio,
  rescaleSample,
  type SampleInput,
} from '../libhakei/sample-index.js';
import type { DecoderId } from './protocol.js';
import type { ProtocolSettings } from './workspace.js';
import { decoderDefinition, decoderDefinitions } from '../decoders/index.js';
import {
  contrastTextForHex,
  isDarkColor,
  normalizeHiddenRows,
  protocolTrackColor,
  visibleProtocolRows,
} from './protocol-tracks.js';
import type { Capture } from './capture.js';
import type { AnalogColumnView, AnalogStore } from './data/analogStore.js';
import type { ColumnView } from './data/types.js';
import { AnnotationIndex } from './event-index.js';
import { readPalette } from './theme.js';
import { hasMessage, t } from './i18n.js';
import { rowKey, reconcileRowOrder, moveTimelineRow, type TimelineRow } from './timeline.js';
import {
  analogAxis,
  analogHeight,
  defaultAnalogSettings,
  parseAnalogSettings,
  type AnalogSettings,
} from './analog-settings.js';
const timeUnits = [
  [1e-15, 'fs'],
  [1e-12, 'ps'],
  [1e-9, 'ns'],
  [1e-6, 'µs'],
  [1e-3, 'ms'],
  [1, 's'],
  [1e3, 'ks'],
  [1e6, 'Ms'],
  [1e9, 'Gs'],
  [1e12, 'Ts'],
  [1e15, 'Ps'],
  [1e18, 'Es'],
] as const;
const SAMPLE_POINT_GAP = 3,
  SAMPLE_POINT_RADIUS = 1.75,
  ANALOG_LINE_WIDTH = 1.5,
  ANALOG_LINE_MIN_PIXELS = 0.25,
  MIN_VIEW_SAMPLES = 2n;
export function voltageLabel(value: number): string {
  const magnitude = Math.abs(value),
    units = [
      [1e9, 'GV'],
      [1e6, 'MV'],
      [1e3, 'kV'],
      [1, 'V'],
      [1e-3, 'mV'],
      [1e-6, 'µV'],
      [1e-9, 'nV'],
      [1e-12, 'pV'],
    ] as const;
  const [scale, unit] =
    magnitude === 0 ? units[3] : (units.find(([scale]) => magnitude >= scale) ?? units[units.length - 1]);
  return `${Number((value / scale).toPrecision(4))} ${unit}`;
}
export function timeLabel(seconds: number, resolutionSeconds?: number, digits = 3): string {
  const basis = Math.abs(resolutionSeconds ?? (seconds || 1e-9));
  let index = 0;
  while (index < timeUnits.length - 1 && basis >= timeUnits[index + 1][0]) index++;
  while (index < timeUnits.length - 1 && Number((Math.abs(seconds) / timeUnits[index][0]).toFixed(digits)) >= 1000)
    index++;
  const [scale, unit] = timeUnits[index],
    text = (seconds / scale).toFixed(digits);
  return (Number(text) === 0 ? (0).toFixed(digits) : text) + ' ' + unit;
}
export function frequencyLabel(hz: number, digits = 3): string {
  if (!Number.isFinite(hz)) return '∞ Hz';
  const units = ['Hz', 'kHz', 'MHz', 'GHz', 'THz', 'PHz', 'EHz'];
  let index = 0;
  while (index < units.length - 1 && Number((Math.abs(hz) / 1000 ** index).toFixed(digits)) >= 1000) index++;
  return (hz / 1000 ** index).toFixed(digits) + ' ' + units[index];
}
export interface TimelineLayoutRow {
  entry: TimelineRow;
  top: number;
  height: number;
}
export interface ProtocolTrace extends ProtocolSettings {
  annotations: AnnotationIndex;
  readonly frameCount?: number;
  readonly state?: string;
}
export class WaveformRenderer {
  decoder: DecoderId = decoderDefinitions[0]?.descriptor.id ?? '';
  capture: Capture | null = null;
  protocols: ProtocolTrace[] = [];
  selectedProtocolId: string | null = null;
  private readonly fallbackAnnotations = new AnnotationIndex();
  get annotations(): AnnotationIndex {
    return this.protocols.find((p) => p.id === this.selectedProtocolId)?.annotations ?? this.fallbackAnnotations;
  }
  channels: number[] = [];
  digitalHeights: number[] = [];
  analogChannels: number[] = [];
  analogSettings: AnalogSettings[] = [];
  rowOrder: TimelineRow[] = [];
  start = 0n;
  end = 1n;
  cursorA: bigint | null = null;
  cursorB: bigint | null = null;
  get cursor(): bigint | null {
    return this.cursorA;
  }
  set cursor(value: bigint | null) {
    this.cursorA = value;
  }
  cursorMode = false;
  onAnnotationClick: (id: string, ss: bigint, es: bigint) => void = () => {};
  onChange: () => void = () => {};
  onProtocolOrderChange: () => void = () => {};
  onAnalogSettings: (channel: number) => void = () => {};
  onDigitalSettings: (channel: number) => void = () => {};
  onProtocolSettings: (id: string) => void = () => {};
  onToggleProtocolCollapse: (id: string) => void = () => {};
  onToggleProtocolRow: (id: string, rowId: string, visible: boolean) => void = () => {};
  private readonly settingsLayer = document.createElement('div');
  private readonly tooltipEl = document.createElement('div');
  private readonly settingsButtons = new Map<string, HTMLButtonElement>();
  private readonly collapseButtons = new Map<string, HTMLButtonElement>();
  private readonly trackHideButtons = new Map<string, HTMLButtonElement>();
  private pending = false;
  private viewRefresh: Promise<void> | null = null;
  private viewRefreshDirty = false;
  private viewRefreshFailures = 0;
  private viewRefreshRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private viewReady = true;
  private viewGeneration = 0;
  private renderingEnabled = true;
  private frameRequest = 0;
  private previewFrame = 0;
  private liveStreamActive = false;
  private liveStreamFrame = 0;
  private followTail = false;
  private userAdjustedViewport = false;
  private readonly observer: ResizeObserver;
  private draggingCursor = false;
  private pointerStart: { x: number; y: number } | null = null;
  private drag: {
    x: number;
    y: number;
    start: bigint;
    end: bigint;
    scrollLeft: number;
    scrollTop: number;
    axis: 'none' | 'x' | 'y';
  } | null = null;
  private cursorDrag: 'a' | 'b' | null = null;
  private cursorRange: { startX: number; moved: boolean; placedSecond: boolean } | null = null;
  private rowDrag: {
    entry: TimelineRow;
    startY: number;
    clientY: number;
    y: number;
    offset: number;
    moved: boolean;
    orderChanged: boolean;
  } | null = null;
  private rowSnapshot: { canvas: HTMLCanvasElement; rects: Map<string, TimelineLayoutRow>; dpr: number } | null = null;
  private rowSnapshotCanvas: HTMLCanvasElement | null = null;
  private rowMotions = new Map<string, { from: number; to: number; started: number }>();
  private readonly motionDuration = 140;
  private pointerId: number | null = null;
  private overviewDrag: { pointerId: number; grabOffsetPx: number } | null = null;
  private timings: number[] = [];
  private queryTimings: number[] = [];
  private queryTotalMs = 0;
  private queryCalls = 0;
  private queryMaxMs = 0;
  private width = 1000;
  private cachedScrollWidth = 0;
  private cachedOverviewWidth = 0;
  private lastCanvasStyleHeight = '';
  private lastAxisStyleWidth = '';
  private lastAxisStyleHeight = '';
  private lastAxisStyleMarginBottom = '';
  private lastButtonsSignature = '';
  private palette = readPalette();
  private readonly canvasContext: CanvasRenderingContext2D;
  private readonly overviewContext: CanvasRenderingContext2D;
  private readonly axisContext: CanvasRenderingContext2D | null;
  private readonly frameCanvas = document.createElement('canvas');
  private readonly frameContext = this.frameCanvas.getContext('2d')!;
  private presentedViewport: readonly [bigint, bigint] | null = null;
  private presentedPlotWidth = 0;
  private hoverX: number | null = null;
  private hoverY: number | null = null;
  private hoverSample: bigint | null = null;
  private hoverSnap: { x: number; y: number } | null = null;
  private lastTooltipKey = '';
  private hoverResult: { capture: Capture; sample: bigint; length: bigint; values: readonly (number | null)[] } | null =
    null;
  private hoverPending = false;
  private hoverFrame = 0;
  private readonly themeChanged = (): void => {
    this.palette = readPalette();
    this.schedule();
  };
  private readonly localeChanged = (): void => {
    this.lastButtonsSignature = '';
    this.schedule();
  };
  private readonly onScroll = (): void => {
    if (this.cursorA !== null && this.cursorB !== null && this.capture) this.scheduleHover();
  };
  readonly gutter = 136;
  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly overview: HTMLCanvasElement,
    readonly axisCanvas?: HTMLCanvasElement,
  ) {
    this.canvasContext = canvas.getContext('2d')!;
    this.overviewContext = overview.getContext('2d')!;
    this.axisContext = axisCanvas?.getContext('2d') ?? null;
    window.addEventListener('hakei:themechange', this.themeChanged);
    window.addEventListener('hakei:localechange', this.localeChanged);
    const scroll = canvas.parentElement!;
    this.settingsLayer.className = 'wave-row-settings';
    this.tooltipEl.className = 'wave-tooltip';
    this.tooltipEl.hidden = true;
    scroll.append(this.settingsLayer, this.tooltipEl);
    scroll.addEventListener('scroll', this.onScroll, { passive: true });
    this.cachedScrollWidth = Math.floor(scroll.clientWidth);
    this.cachedOverviewWidth = Math.floor(overview.clientWidth);
    this.observer = new ResizeObserver(() => {
      this.cachedScrollWidth = Math.floor(scroll.clientWidth);
      this.cachedOverviewWidth = Math.floor(overview.clientWidth);
      this.invalidateView();
    });
    this.observer.observe(scroll);
    this.observer.observe(overview);
    scroll.addEventListener(
      'wheel',
      (event) => {
        if (!this.capture) return;
        const rect = scroll.getBoundingClientRect();
        const x = event.clientX - rect.left + scroll.scrollLeft;
        const y = event.clientY - rect.top + scroll.scrollTop;
        const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
        const dx = event.deltaX * scale;
        const dy = event.deltaY * scale;
        if (!event.ctrlKey && !event.metaKey && (x < this.gutter || event.altKey)) {
          return;
        }
        event.preventDefault();
        this.moveHover(x, y);
        const plotWidth = Math.max(1, this.width - this.gutter - 16);
        if (!event.ctrlKey && !event.metaKey && (event.shiftKey || Math.abs(dx) > Math.abs(dy) * 1.15)) {
          const deltaPx = Math.abs(dx) > Math.abs(dy) ? dx : dy;
          const samples = scaleSamples(this.end - this.start, deltaPx / plotWidth);
          if (samples !== 0n) this.pan(samples);
          return;
        }
        const anchor = (x - this.gutter) / plotWidth;
        const zoomRate = event.ctrlKey || event.metaKey ? 0.01 : 0.0055;
        this.zoom(Math.exp(-Math.max(-220, Math.min(220, dy)) * zoomRate), anchor);
      },
      { passive: false },
    );
    const target = canvas;
    target.addEventListener('pointerdown', (event) => {
      if (!this.capture || event.button !== 0 || this.pointerId !== null) return;
      this.pointerId = event.pointerId;
      const rect = target.getBoundingClientRect(),
        x = event.clientX - rect.left,
        y = event.clientY - rect.top,
        scrollEl = this.canvas.parentElement!;
      this.pointerStart = { x, y };
      target.setPointerCapture(event.pointerId);
      const row = this.rowAt(x, y);
      if (row) {
        this.hideTooltip();
        this.settleRows();
        this.rowDrag = {
          entry: row.entry,
          startY: event.clientY,
          clientY: event.clientY,
          y,
          offset: y - row.top,
          moved: false,
          orderChanged: false,
        };
        return;
      }
      if (x < this.gutter) return;
      if (this.cursorMode) {
        const snapped = this.cursorSampleAt(x, y, event.altKey);
        const placeSecond = this.cursorA !== null && this.cursorB === null;
        if (placeSecond) this.cursorB = snapped;
        else {
          this.cursorA = snapped;
          this.cursorB = null;
        }
        this.cursorRange = { startX: event.clientX, moved: false, placedSecond: placeSecond };
        this.draggingCursor = true;
        this.onChange();
        this.schedule();
      } else {
        const inAxis = y - scrollEl.scrollTop < this.axisHeight();
        this.cursorDrag = this.nearestCursor(x, inAxis);
        if (this.cursorDrag) {
          this.draggingCursor = true;
          this.setCursor(x, this.cursorDrag, y, event.altKey);
        } else {
          this.drag = {
            x: event.clientX,
            y: event.clientY,
            start: this.start,
            end: this.end,
            scrollLeft: scrollEl.scrollLeft,
            scrollTop: scrollEl.scrollTop,
            axis: 'none',
          };
          target.style.cursor = 'grabbing';
        }
      }
    });
    target.addEventListener('pointermove', (event) => {
      const rect = target.getBoundingClientRect(),
        x = event.clientX - rect.left,
        y = event.clientY - rect.top;
      if (this.pointerId === null) {
        this.moveHover(x, y);
        if (!this.capture) return;
        const scrollEl = this.canvas.parentElement!;
        if (this.rowAt(x, y)) target.style.cursor = 'grab';
        else if (this.cursorMode) target.style.cursor = 'crosshair';
        else if (this.nearestCursor(x, y - scrollEl.scrollTop < this.axisHeight())) target.style.cursor = 'ew-resize';
        else if (this.annotationAt(x, y)) target.style.cursor = 'pointer';
        else target.style.cursor = 'grab';
        return;
      }
      if (this.pointerId !== event.pointerId) return;
      if (this.rowDrag) {
        this.rowDrag.clientY = event.clientY;
        this.rowDrag.y = y;
        if (!this.rowDrag.moved && Math.abs(event.clientY - this.rowDrag.startY) >= 4) {
          this.snapshotRows();
          this.rowDrag.moved = true;
          this.hoverX = null;
          this.hoverY = null;
          this.hoverSample = null;
          this.hoverSnap = null;
          this.hideTooltip();
          this.settingsLayer.style.visibility = 'hidden';
        }
        if (this.rowDrag.moved) {
          target.style.cursor = 'grabbing';
          this.reorderRow();
          this.schedule();
        }
        return;
      }
      this.moveHover(x, y);
      if (this.cursorRange) {
        if (Math.abs(event.clientX - this.cursorRange.startX) >= 3) {
          if (!this.cursorRange.moved && this.cursorRange.placedSecond) {
            this.cursorA = this.cursorSampleAt(this.pointerStart?.x ?? x, this.pointerStart?.y ?? y, event.altKey);
          }
          this.cursorRange.moved = true;
        }
        if (this.cursorRange.moved) this.setCursor(x, 'b', y, event.altKey);
      } else if (this.draggingCursor && this.cursorDrag) this.setCursor(x, this.cursorDrag, y, event.altKey);
      else if (this.drag) {
        const dx = this.drag.x - event.clientX;
        const dy = this.drag.y - event.clientY;
        const scrollEl = this.canvas.parentElement!;
        const canScrollY = scrollEl.scrollHeight > scrollEl.clientHeight + 2;
        if (this.drag.axis === 'none' && (Math.abs(dx) >= 5 || Math.abs(dy) >= 5)) {
          this.drag.axis = canScrollY && Math.abs(dy) > Math.abs(dx) * 1.45 ? 'y' : 'x';
        }
        if (this.drag.axis !== 'y') {
          const amount = scaleSamples(this.drag.end - this.drag.start, dx / Math.max(1, this.width - this.gutter - 16));
          this.setViewport(this.drag.start + amount, this.drag.end + amount);
        }
        if (this.drag.axis === 'y') {
          scrollEl.scrollTop = Math.max(0, this.drag.scrollTop + dy);
        }
      }
    });
    target.addEventListener('pointerup', (event) => {
      if (this.pointerId !== event.pointerId) return;
      const begin = this.pointerStart;
      const rect = target.getBoundingClientRect(),
        x = event.clientX - rect.left,
        y = event.clientY - rect.top;
      if (this.cursorRange?.moved) this.setCursor(x, 'b', y, event.altKey);
      if (
        begin &&
        !this.draggingCursor &&
        !this.rowDrag?.moved &&
        Math.abs(x - begin.x) < 4 &&
        Math.abs(y - begin.y) < 4
      )
        this.selectAnnotation(x, y);
      this.finishPointer(target);
      if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
    });
    target.addEventListener('pointercancel', () => this.finishPointer(target));
    target.addEventListener('pointerleave', () => this.moveHover(null, null));
    target.addEventListener('lostpointercapture', () => {
      if (this.pointerId !== null) this.finishPointer(target);
    });
    overview.addEventListener('pointerdown', (event) => {
      if (!this.capture || event.button !== 0) return;
      overview.setPointerCapture(event.pointerId);
      const rect = overview.getBoundingClientRect();
      const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left));
      const length = this.viewLength(this.capture);
      const startX = sampleRatio(this.start, length) * rect.width;
      const endX = sampleRatio(this.end, length) * rect.width;
      const selectionWidth = Math.min(rect.width, Math.max(10, endX - startX));
      const left = Math.max(0, Math.min(rect.width - selectionWidth, (startX + endX - selectionWidth) / 2));
      const inside = x >= left && x <= left + selectionWidth;
      const grabOffsetPx = inside ? x - (left + selectionWidth / 2) : 0;
      this.overviewDrag = { pointerId: event.pointerId, grabOffsetPx };
      if (!inside) this.moveOverview(event);
    });
    overview.addEventListener('pointermove', (event) => {
      if (this.overviewDrag?.pointerId === event.pointerId) this.moveOverview(event);
    });
    overview.addEventListener('pointerup', (event) => {
      if (this.overviewDrag?.pointerId === event.pointerId) this.overviewDrag = null;
    });
    overview.addEventListener('pointercancel', () => {
      this.overviewDrag = null;
    });
    overview.addEventListener('lostpointercapture', () => {
      this.overviewDrag = null;
    });
    overview.addEventListener('dblclick', () => {
      if (this.capture) this.fit();
    });
  }
  setCapture(capture: Capture, viewport?: readonly [SampleInput, SampleInput]): void {
    this.clearHover();
    this.lastButtonsSignature = '';
    this.presentedViewport = null;
    this.presentedPlotWidth = 0;
    this.viewRefresh = null;
    this.viewRefreshDirty = false;
    this.viewRefreshFailures = 0;
    if (this.viewRefreshRetryTimer !== null) {
      clearTimeout(this.viewRefreshRetryTimer);
      this.viewRefreshRetryTimer = null;
    }
    this.capture = capture;
    this.channels = Array.from({ length: capture.logicChannelCount ?? capture.store.channelCount }, (_, i) => i);
    this.digitalHeights = this.channels.map((id) => capture.workspace?.digitalHeights?.[id] ?? 22);
    this.analogChannels = Array.from({ length: capture.analogChannels?.length ?? 0 }, (_, i) => i);
    this.analogSettings = this.analogChannels.map(
      (id) =>
        capture.workspace?.analogSettings?.[id] ??
        defaultAnalogSettings(
          this.palette.channels[(id + (capture.logicChannelCount ?? 0)) % this.palette.channels.length],
        ),
    );
    this.rowOrder = this.channels.map((id) => ({ kind: 'channel', id }));
    this.settleRows();
    this.annotations.clear();
    this.cursorA = null;
    this.cursorB = null;
    this.cursorMode = false;
    const limit = this.viewLength(capture);
    let start = 0n,
      end = limit;
    if (viewport) {
      try {
        const requestedStart = sampleFloor(viewport[0]),
          requestedEnd = sampleCeil(viewport[1]);
        if (requestedStart >= 0n && requestedEnd > requestedStart && requestedEnd <= limit) {
          start = requestedStart;
          end = requestedEnd;
        }
      } catch {}
    }
    this.followTail = false;
    this.userAdjustedViewport = start !== 0n || end !== limit;
    this.applyViewport(start, end, false);
  }
  get viewportModified(): boolean {
    return this.userAdjustedViewport;
  }
  get isFollowingTail(): boolean {
    return this.followTail;
  }
  setContinuousFollow(active: boolean, userZoomed = this.userAdjustedViewport): void {
    this.followTail = active;
    this.userAdjustedViewport = userZoomed;
    if (active && this.capture) this.syncLiveTail(this.capture);
  }
  finishCapture(capture: Capture): void {
    this.setLiveCapture(false);
    this.followTail = false;
    this.capture = capture;
    const actual = this.viewLength(capture);
    if (actual <= 0n) {
      this.schedule();
      return;
    }
    if (!this.userAdjustedViewport) {
      if (this.start !== 0n || this.end !== actual) {
        this.applyViewport(0n, actual, false);
        return;
      }
    } else if (this.end > actual) {
      const span = maxSample(minSample(MIN_VIEW_SAMPLES, actual), minSample(actual, this.end - this.start));
      const nextStart = maxSample(0n, actual - span);
      this.applyViewport(nextStart, nextStart + span, false);
      return;
    }
    this.schedule();
  }
  clearCapture(): void {
    this.clearHover();
    this.lastButtonsSignature = '';
    this.presentedViewport = null;
    this.presentedPlotWidth = 0;
    this.viewRefresh = null;
    this.viewRefreshDirty = false;
    this.viewRefreshFailures = 0;
    if (this.viewRefreshRetryTimer !== null) {
      clearTimeout(this.viewRefreshRetryTimer);
      this.viewRefreshRetryTimer = null;
    }
    this.capture = null;
    this.channels = [];
    this.digitalHeights = [];
    this.analogChannels = [];
    this.analogSettings = [];
    this.rowOrder = [];
    this.start = 0n;
    this.end = 1n;
    this.followTail = false;
    this.userAdjustedViewport = false;
    this.cursorA = null;
    this.cursorB = null;
    this.cursorMode = false;
    this.viewGeneration++;
    this.viewReady = true;
    this.schedule();
    this.onChange();
  }
  freezeForCapture(): void {
    this.clearHover();
    this.presentedViewport = null;
    this.presentedPlotWidth = 0;
    this.viewRefresh = null;
    this.viewRefreshDirty = false;
    this.viewRefreshFailures = 0;
    if (this.viewRefreshRetryTimer !== null) {
      clearTimeout(this.viewRefreshRetryTimer);
      this.viewRefreshRetryTimer = null;
    }
    if (this.frameRequest) {
      cancelAnimationFrame(this.frameRequest);
      this.frameRequest = 0;
    }
    if (this.previewFrame) {
      cancelAnimationFrame(this.previewFrame);
      this.previewFrame = 0;
    }
    this.pending = false;
    this.capture = null;
    this.viewGeneration++;
    this.viewReady = true;
  }

  updateCapture(capture: Capture): void {
    this.capture = capture;
    if (capture.acquisition?.mode === 'continuous') {
      this.hoverResult = null;
      this.syncLiveTail(capture);
    }
    if (this.end > this.viewLength(capture)) this.applyViewport(this.start, this.end, false);
    else this.schedule();
  }
  private syncLiveTail(capture: Capture): void {
    if (!this.followTail || capture.acquisition?.mode !== 'continuous') return;
    const target = this.viewLength(capture);
    if (target <= 0n) return;
    const span = maxSample(minSample(MIN_VIEW_SAMPLES, target), minSample(target, this.end - this.start));
    const liveLength = capture.store.length;
    let nextStart: bigint, nextEnd: bigint;
    if (liveLength <= span) {
      nextStart = 0n;
      nextEnd = span;
    } else {
      nextEnd = minSample(target, liveLength);
      nextStart = maxSample(0n, nextEnd - span);
    }
    if (nextStart !== this.start || nextEnd !== this.end) {
      this.start = nextStart;
      this.end = nextEnd;
      this.onChange();
    }
  }
  setAnalogSettings(channel: number, settings: AnalogSettings): void {
    if (!this.analogSettings[channel]) throw new RangeError('Analog channel out of range');
    this.analogSettings[channel] = parseAnalogSettings(settings);
    this.settleRows();
    this.invalidateView();
  }
  setDigitalHeight(channel: number, height: number): void {
    if (this.digitalHeights[channel] === undefined || !Number.isInteger(height) || height < 12 || height > 250)
      throw new RangeError('Invalid digital channel height');
    this.digitalHeights[channel] = height;
    this.settleRows();
    this.schedule();
  }
  setViewport(startInput: SampleInput, endInput: SampleInput): void {
    this.applyViewport(startInput, endInput, true);
  }
  setLiveCapture(active: boolean): void {
    this.liveStreamActive = active;
    if (!active) {
      if (this.liveStreamFrame) {
        cancelAnimationFrame(this.liveStreamFrame);
        this.liveStreamFrame = 0;
      }
      return;
    }
    if (this.liveStreamFrame) return;
    const tick = () => {
      this.liveStreamFrame = 0;
      if (!this.liveStreamActive) return;
      if (this.renderingEnabled && this.capture?.acquisition?.mode === 'continuous') {
        if (!this.viewRefresh) this.refreshView();
        else this.viewRefreshDirty = true;
      }
      this.liveStreamFrame = requestAnimationFrame(tick);
    };
    this.liveStreamFrame = requestAnimationFrame(tick);
  }
  hoverAnchor(): number {
    if (this.hoverX === null) return 0.5;
    const plotWidth = Math.max(1, this.width - this.gutter - 16);
    return Math.max(0, Math.min(1, (this.hoverX - this.gutter) / plotWidth));
  }
  private applyViewport(startInput: SampleInput, endInput: SampleInput, fromUser = false): void {
    if (!this.capture) return;
    let start: bigint, end: bigint;
    try {
      start = sampleFloor(startInput);
      end = sampleCeil(endInput);
    } catch {
      return;
    }
    const length = this.viewLength(this.capture),
      span = maxSample(minSample(MIN_VIEW_SAMPLES, length), minSample(length, end - start));
    const nextStart = maxSample(0n, minSample(length - span, start)),
      nextEnd = nextStart + span,
      changed = nextStart !== this.start || nextEnd !== this.end;
    if (fromUser) {
      this.userAdjustedViewport = nextStart !== 0n || nextEnd < length;
      if (this.liveStreamActive && this.capture.acquisition?.mode === 'continuous') {
        const liveEdge = maxSample(span, minSample(length, this.capture.store.length));
        const tolerance = maxSample(1n, span / 100n);
        this.followTail = nextEnd + tolerance >= liveEdge;
      }
    }
    this.start = nextStart;
    this.end = nextEnd;
    this.onChange();
    if (changed) {
      this.invalidateView();
      this.schedulePreview();
    } else this.schedule();
  }
  private schedulePreview(): void {
    if (
      this.previewFrame ||
      !this.renderingEnabled ||
      !this.capture ||
      !this.presentedViewport ||
      !this.presentedPlotWidth ||
      this.rowDrag?.moved
    )
      return;
    this.previewFrame = requestAnimationFrame(() => {
      this.previewFrame = 0;
      this.drawPreview();
    });
  }
  private drawPreview(): void {
    const capture = this.capture,
      prev = this.presentedViewport;
    if (
      !capture ||
      !prev ||
      !this.renderingEnabled ||
      this.viewReady ||
      !this.frameCanvas.width ||
      !this.frameCanvas.height
    )
      return;
    const oldSpan = Number(prev[1] - prev[0]);
    const newSpan = Number(this.end - this.start);
    if (!(oldSpan > 0) || !(newSpan > 0)) return;
    const dpr = window.devicePixelRatio || 1;
    const width = this.width;
    const height = this.canvas.height / dpr;
    const plotWidth = Math.max(1, width - this.gutter - 16);
    const dstX = this.gutter + (Number(prev[0] - this.start) / newSpan) * plotWidth;
    const dstW = (oldSpan / newSpan) * plotWidth;
    const overlapLeft = Math.max(this.gutter, dstX);
    const overlapRight = Math.min(this.gutter + plotWidth, dstX + dstW);
    if (overlapRight - overlapLeft < plotWidth * 0.15) return;
    const ctx = this.canvasContext;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = this.palette['bg'];
    ctx.fillRect(0, 0, width, height);
    // Keep gutter razor-sharp 1:1
    ctx.drawImage(
      this.frameCanvas,
      0,
      0,
      Math.round(this.gutter * dpr),
      this.frameCanvas.height,
      0,
      0,
      this.gutter,
      height,
    );
    // Re-project plot region instantly
    ctx.save();
    ctx.beginPath();
    ctx.rect(this.gutter, this.axisHeight(), plotWidth, height - this.axisHeight());
    ctx.clip();
    if (dstW > 0.5 && dstW < plotWidth * 1000) {
      ctx.drawImage(
        this.frameCanvas,
        Math.round(this.gutter * dpr),
        Math.round(this.axisHeight() * dpr),
        Math.round(this.presentedPlotWidth * dpr),
        Math.max(1, this.frameCanvas.height - Math.round(this.axisHeight() * dpr)),
        dstX,
        this.axisHeight(),
        dstW,
        height - this.axisHeight(),
      );
    }
    ctx.restore();
    this.drawCursor(ctx, height, !this.axisCanvas);
    ctx.restore();
    this.drawAxis(capture, dpr);
    this.drawOverview(capture, dpr);
    this.drawHover(ctx);
  }
  private invalidateView(): void {
    this.viewGeneration++;
    this.viewReady = false;
    this.schedule();
  }
  zoom(factor: number, anchor = 0.5): void {
    if (!(factor > 0) || !Number.isFinite(factor) || !this.capture) return;
    const span = this.end - this.start;
    const scaled = scaleSamples(span, 1 / factor);
    const next = factor < 1 ? maxSample(span + 1n, scaled) : maxSample(1n, scaled);
    if (this.liveStreamActive && this.followTail && this.capture.acquisition?.mode === 'continuous') {
      const target = this.viewLength(this.capture);
      const boundedSpan = maxSample(minSample(MIN_VIEW_SAMPLES, target), minSample(target, next));
      const liveLength = this.capture.store.length;
      const nextEnd = liveLength <= boundedSpan ? boundedSpan : minSample(target, liveLength);
      const nextStart = maxSample(0n, nextEnd - boundedSpan);
      this.userAdjustedViewport = boundedSpan < target;
      this.followTail = true;
      this.applyViewport(nextStart, nextEnd, false);
      return;
    }
    const bounded = Math.max(0, Math.min(1, anchor));
    const point = this.start + scaleSamples(span, bounded);
    const start = point - scaleSamples(next, bounded);
    this.setViewport(start, start + next);
  }
  pan(samples: SampleInput): void {
    const delta = samplePosition(samples);
    this.setViewport(this.start + delta, this.end + delta);
  }
  fit(): void {
    if (!this.capture) return;
    this.userAdjustedViewport = false;
    if (this.liveStreamActive && this.capture.acquisition?.mode === 'continuous') this.followTail = true;
    this.applyViewport(0n, this.viewLength(this.capture), false);
  }
  focus(ss: bigint, es: bigint): void {
    const pad = maxSample(32n, ((es - ss) * 3n) / 2n);
    this.setViewport(ss - pad, es + pad);
  }
  sampleAtX(x: number): bigint {
    return (
      this.start +
      scaleSamples(this.end - this.start, Math.max(0, Math.min(1, (x - this.gutter) / (this.width - this.gutter - 16))))
    );
  }
  xAtSample(sample: SampleInput): number {
    return (
      this.gutter +
      sampleRatio(samplePosition(sample) - this.start, this.end - this.start) *
        Math.max(1, this.width - this.gutter - 16)
    );
  }
  timeResolution(): number {
    if (!this.capture) return 1;
    const plotWidth = Math.max(1, this.width - this.gutter - 16),
      ticks = Math.max(2, Math.min(8, Math.floor(plotWidth / 115)));
    return Number(this.end - this.start) / ticks / this.capture.store.samplerate;
  }
  private viewLength(capture: Capture | null = this.capture): bigint {
    return capture?.acquisition?.stopReason === 'complete'
      ? capture.acquisition.targetSamples
      : (capture?.store.length ?? 0n);
  }
  private cursorSampleAt(x: number, y: number, bypassSnap = false): bigint {
    const capture = this.capture!;
    const raw = minSample(maxSample(0n, capture.store.length - 1n), this.sampleAtX(x));
    this.hoverSnap = null;
    if (bypassSnap || !capture.store.length) return raw;
    const plotWidth = Math.max(1, this.width - this.gutter - 16);
    if (this.end - this.start >= BigInt(plotWidth * 2)) return raw;
    const layout = this.rowLayout();
    const hoveredRow = layout.find((row) => row.entry.kind === 'channel' && y >= row.top && y < row.top + row.height);
    const candidateChannels = hoveredRow && hoveredRow.entry.kind === 'channel' ? [hoveredRow.entry.id] : this.channels;
    let bestSample: bigint | null = null;
    let bestDist = 9;
    let bestY = hoveredRow ? hoveredRow.top + hoveredRow.height / 2 : this.axisHeight() + 14;
    for (const channel of candidateChannels) {
      const edges = capture.store.edges(channel, this.start, this.end);
      for (let i = 0; i < edges.length; i++) {
        const edge = edges[i]!;
        const edgeX = this.xAtSample(edge);
        const dist = Math.abs(edgeX - x);
        if (dist <= bestDist) {
          bestDist = dist;
          bestSample = edge;
          const row = layout.find((item) => item.entry.kind === 'channel' && item.entry.id === channel);
          if (row) bestY = row.top + 13 + (this.digitalHeights[channel] ?? 22) / 2;
        }
      }
    }
    if (bestSample !== null) {
      this.hoverSnap = { x: this.xAtSample(bestSample), y: bestY };
      return bestSample;
    }
    return raw;
  }
  private setCursor(x: number, which: 'a' | 'b' = 'a', y = 0, bypassSnap = false): void {
    if (!this.capture) return;
    const sample = this.cursorSampleAt(x, y, bypassSnap);
    if (which === 'b') this.cursorB = sample;
    else this.cursorA = sample;
    this.onChange();
    this.schedule();
  }
  private axisHeight(): number {
    return 30;
  }
  private waveformTop(): number {
    return this.axisHeight() + 8;
  }
  private visibleRowsFor(protocol: ProtocolTrace) {
    return visibleProtocolRows(decoderDefinition(protocol.decoder), protocol);
  }
  private protocolRows(protocol: ProtocolTrace): number {
    return this.visibleRowsFor(protocol).length;
  }
  private annotationQueryBudget(bins: number, rows: number): number {
    return Math.min(4_000, Math.max(512, Math.floor(bins * Math.min(Math.max(1, rows), 3))));
  }
  private protocolHeight(protocol: ProtocolTrace): number {
    return 28 + this.protocolRows(protocol) * 28 + 4;
  }
  getRowOrder(): TimelineRow[] {
    const count = this.capture ? (this.capture.logicChannelCount ?? this.capture.store.channelCount) : 0;
    const channels = [
      ...this.channels,
      ...Array.from({ length: count }, (_, id) => id).filter((id) => !this.channels.includes(id)),
    ];
    this.rowOrder = reconcileRowOrder(
      this.rowOrder,
      channels,
      this.protocols.map((p) => p.id),
      Array.from({ length: this.capture?.analogChannels?.length ?? 0 }, (_, id) => id),
    );
    const visible = new Set(this.channels);
    this.channels = this.rowOrder.flatMap((row) => (row.kind === 'channel' && visible.has(row.id) ? [row.id] : []));
    const analogVisible = new Set(this.analogChannels);
    this.analogChannels = this.rowOrder.flatMap((row) =>
      row.kind === 'analog' && analogVisible.has(row.id) ? [row.id] : [],
    );
    return this.rowOrder.map((row) => ({ ...row }));
  }
  rowLayout(): TimelineLayoutRow[] {
    const visible = new Set(this.channels),
      analogVisible = new Set(this.analogChannels),
      protocols = new Map(this.protocols.map((p) => [p.id, p]));
    let top = this.waveformTop();
    const rows = this.getRowOrder().flatMap((entry) => {
      if (entry.kind === 'channel' && !visible.has(entry.id)) return [];
      if (entry.kind === 'analog' && !analogVisible.has(entry.id)) return [];
      const height =
        entry.kind === 'analog'
          ? analogHeight(this.analogSettings[entry.id]!)
          : entry.kind === 'channel'
            ? this.digitalHeights[entry.id]! + 32
            : this.protocolHeight(protocols.get(entry.id)!);
      const row = { entry, top, height };
      top += height;
      return [row];
    });
    return rows;
  }
  private rowAt(x: number, y: number): TimelineLayoutRow | null {
    if (x < 0 || x >= this.gutter - 12) return null;
    return this.rowLayout().find((row) => y >= row.top && y < row.top + row.height) ?? null;
  }
  private settleRows(): void {
    this.rowSnapshot = null;
    this.rowMotions.clear();
    if (this.settingsLayer.style.visibility) {
      this.settingsLayer.style.visibility = '';
      this.lastButtonsSignature = '';
    }
  }
  private snapshotRows(): void {
    this.settleRows();
    if (!this.presentedViewport || !this.frameCanvas.width || !this.frameCanvas.height) this.drawNow();
    const image = this.rowSnapshotCanvas ?? (this.rowSnapshotCanvas = document.createElement('canvas'));
    if (image.width !== this.frameCanvas.width) image.width = this.frameCanvas.width;
    if (image.height !== this.frameCanvas.height) image.height = this.frameCanvas.height;
    const snapCtx = image.getContext('2d')!;
    snapCtx.globalCompositeOperation = 'copy';
    snapCtx.drawImage(this.frameCanvas, 0, 0);
    snapCtx.globalCompositeOperation = 'source-over';
    this.rowSnapshot = {
      canvas: image,
      rects: new Map(this.rowLayout().map((row) => [rowKey(row.entry), row])),
      dpr: window.devicePixelRatio || 1,
    };
  }
  private motionTop(row: TimelineLayoutRow, now: number): number {
    const motion = this.rowMotions.get(rowKey(row.entry));
    if (!motion) return row.top;
    const progress = Math.max(0, Math.min(1, (now - motion.started) / this.motionDuration));
    return motion.from + (motion.to - motion.from) * (1 - (1 - progress) ** 3);
  }
  private reducedMotion(): boolean {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  private floatingTop(): number {
    const drag = this.rowDrag!;
    return Math.max(this.waveformTop(), drag.y - drag.offset);
  }
  private reorderRow(): void {
    const drag = this.rowDrag;
    if (!drag?.moved) return;
    const rows = this.rowLayout(),
      dragKey = rowKey(drag.entry),
      others = rows.filter((row) => rowKey(row.entry) !== dragKey);
    const dragTop = this.floatingTop();
    let packedTop = this.waveformTop();
    let before: TimelineRow | undefined;
    for (const row of others) {
      if (dragTop < packedTop + row.height / 2) {
        before = row.entry;
        break;
      }
      packedTop += row.height;
    }
    const next = moveTimelineRow(this.getRowOrder(), drag.entry, before);
    if (next.every((row, i) => rowKey(row) === rowKey(this.rowOrder[i]))) return;
    const now = performance.now(),
      previous = new Map(rows.map((row) => [rowKey(row.entry), this.motionTop(row, now)]));
    this.rowOrder = next;
    drag.orderChanged = true;
    const visible = new Set(this.channels);
    this.channels = next.flatMap((row) => (row.kind === 'channel' && visible.has(row.id) ? [row.id] : []));
    const analogVisible = new Set(this.analogChannels);
    this.analogChannels = next.flatMap((row) => (row.kind === 'analog' && analogVisible.has(row.id) ? [row.id] : []));
    const protocols = new Map(this.protocols.map((p) => [p.id, p]));
    this.protocols.splice(
      0,
      this.protocols.length,
      ...next.flatMap((row) => (row.kind === 'protocol' ? [protocols.get(row.id)!] : [])),
    );
    if (!this.reducedMotion())
      for (const row of this.rowLayout()) {
        const key = rowKey(row.entry),
          from = previous.get(key)!;
        if (key === dragKey) continue;
        if (Math.abs(from - row.top) > 0.1) this.rowMotions.set(key, { from, to: row.top, started: now });
        else this.rowMotions.delete(key);
      }
    this.schedule();
  }
  private scrollDraggedRow(): boolean {
    const drag = this.rowDrag;
    if (!drag?.moved) return false;
    const scroll = this.canvas.parentElement!,
      rect = scroll.getBoundingClientRect();
    const amount = drag.clientY < rect.top + this.axisHeight() + 20 ? -12 : drag.clientY > rect.bottom - 24 ? 12 : 0;
    if (!amount) return false;
    const previous = scroll.scrollTop;
    scroll.scrollTop += amount;
    if (scroll.scrollTop === previous) return false;
    drag.y = drag.clientY - this.canvas.getBoundingClientRect().top;
    this.reorderRow();
    return true;
  }
  private finishPointer(target: HTMLCanvasElement): void {
    const measuring = this.draggingCursor;
    const orderChanged = !!this.rowDrag?.orderChanged;
    if (this.rowDrag?.moved && !this.reducedMotion()) {
      const row = this.rowLayout().find((row) => rowKey(row.entry) === rowKey(this.rowDrag!.entry));
      if (row)
        this.rowMotions.set(rowKey(row.entry), { from: this.floatingTop(), to: row.top, started: performance.now() });
    } else if (this.rowSnapshot) {
      this.settleRows();
    }
    this.drag = null;
    this.cursorRange = null;
    this.draggingCursor = false;
    this.cursorDrag = null;
    this.pointerStart = null;
    this.rowDrag = null;
    this.pointerId = null;
    this.hoverSnap = null;
    if (orderChanged) this.onProtocolOrderChange();
    if (measuring) {
      this.onChange();
    }
    target.style.cursor = this.cursorMode ? 'crosshair' : 'grab';
    this.schedule();
  }
  private drawGrip(ctx: CanvasRenderingContext2D, top: number, height: number): void {
    ctx.fillStyle = this.palette['label'];
    for (const x of [4, 8]) for (const y of [-4, 0, 4]) ctx.fillRect(x, top + height / 2 + y, 1.5, 1.5);
  }
  private scrollWidth(): number {
    const live = Math.floor(this.canvas.parentElement?.clientWidth || 0);
    if (live) this.cachedScrollWidth = live;
    return Math.max(300, this.cachedScrollWidth || 1000);
  }
  private overviewWidth(): number {
    return Math.max(1, this.cachedOverviewWidth || Math.floor(this.overview.clientWidth || this.width));
  }
  private updateSettingsButtons(layout: readonly TimelineLayoutRow[], now: number): void {
    if (!this.rowMotions.size) {
      let signature = `${this.rowDrag ? 1 : 0}|${this.gutter}`;
      for (const row of layout) {
        const entry = row.entry;
        if (entry.kind === 'channel')
          signature += `|c:${entry.id}:${row.top}:${this.capture?.deviceChannels?.logic[entry.id] ?? entry.id}`;
        else if (entry.kind === 'analog')
          signature += `|a:${entry.id}:${row.top}:${this.capture?.deviceChannels?.analog[entry.id] ?? entry.id}`;
        else {
          const protocol = this.protocols.find((p) => p.id === entry.id);
          signature += `|p:${entry.id}:${row.top}:${protocol?.name ?? ''}:${protocol?.decoder ?? ''}:${protocol?.collapsed ? 1 : 0}:${protocol?.hiddenRows?.join(',') ?? ''}`;
        }
      }
      if (signature === this.lastButtonsSignature) return;
      this.lastButtonsSignature = signature;
    } else {
      this.lastButtonsSignature = '';
    }
    const visible = new Set<string>();
    const visibleCollapse = new Set<string>();
    const visibleTracks = new Set<string>();
    for (const row of layout) {
      const entry = row.entry;
      const key = rowKey(entry);
      const motionTop = this.motionTop(row, now);
      visible.add(key);
      let button = this.settingsButtons.get(key);
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.textContent = '⚙';
        button.style.left = `${this.gutter - 36}px`;
        button.addEventListener('click', () => {
          if (entry.kind === 'analog') this.onAnalogSettings(entry.id);
          else if (entry.kind === 'channel') this.onDigitalSettings(entry.id);
          else this.onProtocolSettings(entry.id);
        });
        this.settingsButtons.set(key, button);
        this.settingsLayer.append(button);
      }
      const protocol = entry.kind === 'protocol' ? this.protocols.find((p) => p.id === entry.id) : undefined;
      const label =
        entry.kind === 'analog'
          ? `${t('analog.settings')} · A${this.capture?.deviceChannels?.analog[entry.id] ?? entry.id}`
          : entry.kind === 'channel'
            ? `${t('channels.digitalSettings')} · D${this.capture?.deviceChannels?.logic[entry.id] ?? entry.id}`
            : `${t('decoder.settings')} · ${protocol?.name ?? entry.id}`;
      if (button.title !== label) {
        button.title = label;
        button.setAttribute('aria-label', label);
      }
      const top = `${motionTop + (entry.kind === 'protocol' ? 3 : 5)}px`;
      if (button.style.top !== top) button.style.top = top;
      if (button.hidden !== !!this.rowDrag) button.hidden = !!this.rowDrag;

      if (protocol) {
        visibleCollapse.add(protocol.id);
        let collapseBtn = this.collapseButtons.get(protocol.id);
        if (!collapseBtn) {
          collapseBtn = document.createElement('button');
          collapseBtn.type = 'button';
          collapseBtn.className = 'protocol-collapse-btn';
          collapseBtn.style.left = `${this.gutter - 59}px`;
          collapseBtn.addEventListener('click', () => {
            this.onToggleProtocolCollapse(protocol.id);
          });
          this.collapseButtons.set(protocol.id, collapseBtn);
          this.settingsLayer.append(collapseBtn);
        }
        const collapsed = !!protocol.collapsed;
        const glyph = collapsed ? '▸' : '▾';
        if (collapseBtn.textContent !== glyph) collapseBtn.textContent = glyph;
        const collapseLabel = collapsed ? t('decoder.expandTracks') : t('decoder.collapseTracks');
        if (collapseBtn.title !== collapseLabel) {
          collapseBtn.title = collapseLabel;
          collapseBtn.setAttribute('aria-label', collapseLabel);
        }
        const collapseTop = `${motionTop + 3}px`;
        if (collapseBtn.style.top !== collapseTop) collapseBtn.style.top = collapseTop;
        collapseBtn.hidden = !!this.rowDrag || !decoderDefinition(protocol.decoder).ui.rows.length;

        const tracks = this.visibleRowsFor(protocol);
        tracks.forEach((track, trackIndex) => {
          const trackKey = `${protocol.id}:${track.id}`;
          visibleTracks.add(trackKey);
          let hideBtn = this.trackHideButtons.get(trackKey);
          if (!hideBtn) {
            hideBtn = document.createElement('button');
            hideBtn.type = 'button';
            hideBtn.className = 'protocol-track-hide';
            hideBtn.textContent = '−';
            hideBtn.style.left = `${this.gutter - 34}px`;
            hideBtn.addEventListener('click', () => {
              this.onToggleProtocolRow(protocol.id, track.id, false);
            });
            this.trackHideButtons.set(trackKey, hideBtn);
            this.settingsLayer.append(hideBtn);
          }
          const rowName =
            track.row.labelKey && hasMessage(track.row.labelKey) ? t(track.row.labelKey) : track.row.label;
          const hideLabel = t('decoder.trackHide', { name: rowName });
          if (hideBtn.title !== hideLabel) {
            hideBtn.title = hideLabel;
            hideBtn.setAttribute('aria-label', hideLabel);
          }
          const trackTop = `${motionTop + 28 + trackIndex * 28 + 4}px`;
          if (hideBtn.style.top !== trackTop) hideBtn.style.top = trackTop;
          if (hideBtn.hidden !== !!this.rowDrag) hideBtn.hidden = !!this.rowDrag;
        });
      }
    }
    for (const [key, button] of this.settingsButtons) {
      if (visible.has(key)) continue;
      button.remove();
      this.settingsButtons.delete(key);
    }
    for (const [key, button] of this.collapseButtons) {
      if (visibleCollapse.has(key)) continue;
      button.remove();
      this.collapseButtons.delete(key);
    }
    for (const [key, button] of this.trackHideButtons) {
      if (visibleTracks.has(key)) continue;
      button.remove();
      this.trackHideButtons.delete(key);
    }
  }
  private nearestCursor(x: number, label: boolean): 'a' | 'b' | null {
    if (!this.capture) return null;
    const candidates = (
      [
        ['a', this.cursorA],
        ['b', this.cursorB],
      ] as const
    )
      .filter(([, sample]) => sample !== null)
      .map(([key, sample]) => ({ key, distance: Math.abs(x - this.xAtSample(sample!)) }));
    const nearest = candidates.sort((a, b) => a.distance - b.distance)[0];
    if (nearest && (nearest.distance <= 9 || (label && nearest.distance <= 80))) return nearest.key;
    return null;
  }
  private moveOverview(event: PointerEvent): void {
    if (!this.capture) return;
    const rect = this.overview.getBoundingClientRect(),
      offset = this.overviewDrag?.grabOffsetPx ?? 0,
      x = Math.max(0, Math.min(rect.width, event.clientX - rect.left - offset));
    const center = scaleSamples(this.viewLength(this.capture), x / Math.max(1, rect.width)),
      span = this.end - this.start,
      start = center - span / 2n;
    this.setViewport(start, start + span);
  }
  private annotationAt(
    x: number,
    y: number,
  ): {
    protocol: ProtocolTrace;
    rowName: string;
    annotation: { ss: bigint; es: bigint; classIndex: number; texts: readonly string[] };
  } | null {
    if (!this.capture || x < this.gutter || x > this.width - 16) return null;
    const row = this.rowLayout().find(
      (item) => item.entry.kind === 'protocol' && y >= item.top + 28 && y < item.top + item.height,
    );
    if (!row || row.entry.kind !== 'protocol') return null;
    const protocol = this.protocols.find((p) => p.id === row.entry.id);
    if (!protocol) return null;
    const visible = this.visibleRowsFor(protocol);
    const index = Math.floor((y - row.top - 28) / 28);
    if (index < 0 || index >= visible.length) return null;
    const track = visible[index]!;
    const classes = track.row.classes ?? [];
    const sample = this.sampleAtX(x);
    const annotation = protocol.annotations.query(sample, sample).find((a) => classes.includes(a.classIndex));
    if (!annotation) return null;
    const rowName = track.row.labelKey && hasMessage(track.row.labelKey) ? t(track.row.labelKey) : track.row.label;
    return { protocol, rowName, annotation };
  }
  private selectAnnotation(x: number, y: number): void {
    const row = this.rowLayout().find(
      (row) => row.entry.kind === 'protocol' && y >= row.top && y < row.top + row.height,
    );
    if (!row || row.entry.kind !== 'protocol') return;
    const protocol = this.protocols.find((p) => p.id === row.entry.id)!;
    const top = row.top;
    if (x < this.gutter || y - top < 28) {
      this.onAnnotationClick(protocol.id, this.start, this.end);
      return;
    }
    const visible = this.visibleRowsFor(protocol);
    const index = Math.floor((y - top - 28) / 28);
    if (index < 0 || index >= visible.length) return;
    const classes = visible[index]?.row.classes ?? [];
    const sample = this.sampleAtX(x),
      annotation = protocol.annotations.query(sample, sample).find((a) => classes.includes(a.classIndex));
    if (annotation) this.onAnnotationClick(protocol.id, annotation.ss, annotation.es);
  }
  setRenderingEnabled(enabled: boolean): void {
    this.renderingEnabled = enabled;
    if (!enabled) {
      cancelAnimationFrame(this.hoverFrame);
      this.hoverFrame = 0;
      if (this.pending) {
        cancelAnimationFrame(this.frameRequest);
        this.pending = false;
      }
    } else if (enabled) this.schedule();
  }
  resetMetrics(): void {
    this.timings = [];
    this.queryTimings = [];
    this.queryTotalMs = 0;
    this.queryCalls = 0;
    this.queryMaxMs = 0;
  }
  schedule(): void {
    if (!this.renderingEnabled) return;
    this.viewRefreshDirty = true;
    if (this.pending) return;
    this.pending = true;
    this.frameRequest = requestAnimationFrame(() => {
      this.pending = false;
      const capture = this.capture;
      if (!capture) {
        this.drawNow();
        return;
      }
      if (
        this.rowSnapshot &&
        this.presentedViewport &&
        this.presentedViewport[0] === this.start &&
        this.presentedViewport[1] === this.end
      ) {
        this.viewRefreshDirty = false;
        this.drawNow();
        return;
      }
      this.refreshView();
    });
  }
  private refreshView(): void {
    const capture = this.capture;
    if (!this.renderingEnabled || !capture) return;
    if (this.viewRefresh) {
      this.viewRefreshDirty = true;
      return;
    }
    if (this.liveStreamActive && this.followTail && capture.acquisition?.mode === 'continuous') {
      this.syncLiveTail(capture);
    }
    const store = capture.store as
      | (Capture['store'] & {
          prepareView?: (
            channels: readonly number[],
            start: bigint,
            end: bigint,
            bins: number,
            includeEdges?: boolean,
          ) => Promise<void>;
        })
      | undefined;
    const width = this.scrollWidth();
    const bins = Math.max(1, width - this.gutter - 16),
      start = this.start,
      end = this.end,
      generation = this.viewGeneration;
    const tasks: Promise<void>[] = [];
    if (store?.prepareView && end > start) tasks.push(store.prepareView(this.channels, start, end, bins));
    for (const channel of this.analogChannels) {
      const analog = capture.analogChannels?.[channel]?.store as
        | (AnalogStore & {
            prepareView?: (start: bigint, end: bigint, bins: number, settings?: AnalogSettings) => Promise<void>;
          })
        | undefined;
      if (!analog?.prepareView) continue;
      const samples = this.analogSampleRange(analog, bins, ANALOG_LINE_MIN_PIXELS);
      if (samples)
        tasks.push(analog.prepareView(samples.start, samples.end, samples.count, this.analogSettings[channel]));
      else {
        const analogStart = this.timelineToAnalogSample(analog, start),
          analogEnd = this.timelineToAnalogSample(analog, end, 'ceil'),
          availableEnd = minSample(analog.length, analogEnd);
        if (availableEnd > analogStart)
          tasks.push(
            analog.prepareView(
              analogStart,
              availableEnd,
              this.availableBins(availableEnd, bins, analogStart, analogEnd),
              this.analogSettings[channel],
            ),
          );
      }
    }
    const protocolTasks: Promise<void>[] = [];
    for (const protocol of this.protocols) {
      const rows = this.protocolRows(protocol);
      if (rows > 0)
        protocolTasks.push(protocol.annotations.prepareView(start, end, this.annotationQueryBudget(bins, rows)));
    }
    if (!tasks.length && !protocolTasks.length) {
      this.viewReady = true;
      this.drawNow();
      return;
    }
    const waitProtocols = (): Promise<void> => {
      if (!protocolTasks.length) return Promise.resolve();
      const decodingActive = this.protocols.some((protocol) => protocol.state === 'decoding');
      if (tasks.length && capture.store.length > 0n && decodingActive) {
        void Promise.allSettled(protocolTasks);
        return Promise.resolve();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        Promise.all(protocolTasks).then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 16);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
    };
    this.viewRefreshDirty = false;
    const task = Promise.all([...tasks, waitProtocols()])
      .then(
        () => ({ ready: true as const, error: null as unknown }),
        (error: unknown) => ({ ready: false as const, error }),
      )
      .then(({ ready, error }) => {
        if (this.viewRefresh === task) this.viewRefresh = null;
        if (!this.renderingEnabled) return;
        if (this.capture !== capture) {
          if (this.capture && (this.viewRefreshDirty || !this.viewReady)) this.schedule();
          return;
        }
        const current = generation === this.viewGeneration && start === this.start && end === this.end;
        if (!ready) {
          const message = error instanceof Error ? error.message : String(error ?? '');
          const transient =
            (error instanceof Error && error.name === 'AbortError') ||
            /Superseded|timed out|page budget/i.test(message);
          if (!current || this.viewRefreshDirty || transient) {
            if (!current) this.viewRefreshFailures = 0;
            this.viewRefreshFailures++;
            if (!current || this.viewRefreshFailures <= 3) this.schedule();
            else if (this.viewRefreshRetryTimer === null) {
              const delay = Math.min(200, 40 * Math.min(this.viewRefreshFailures - 2, 5));
              this.viewRefreshRetryTimer = setTimeout(() => {
                this.viewRefreshRetryTimer = null;
                if (this.renderingEnabled && this.capture === capture) this.schedule();
              }, delay);
            }
          }
          return;
        }
        this.viewRefreshFailures = 0;
        const currentWidth = this.scrollWidth();
        if (Math.max(1, currentWidth - this.gutter - 16) !== bins) {
          this.schedule();
          return;
        }
        const dirtyBeforeDraw = this.viewRefreshDirty;
        if (current) {
          this.viewReady = true;
          this.drawNow();
        }
        if (!current || dirtyBeforeDraw) this.refreshView();
      });
    this.viewRefresh = task;
  }
  drawNow(): number {
    if (!this.renderingEnabled) return 0;
    if (this.capture && !this.viewReady) return 0;
    if (this.pending) {
      cancelAnimationFrame(this.frameRequest);
      this.pending = false;
    }
    const started = performance.now();
    const capture = this.capture;
    const draggingSnapshot = !!this.rowSnapshot;
    if (!draggingSnapshot || !this.width) this.width = this.scrollWidth();
    const scrolling = this.scrollDraggedRow(),
      layout = this.rowLayout();
    const height = Math.max(270, this.waveformTop() + layout.reduce((sum, row) => sum + row.height, 0)),
      dpr = window.devicePixelRatio || 1;
    const styleHeight = height + 'px';
    if (this.lastCanvasStyleHeight !== styleHeight) {
      this.lastCanvasStyleHeight = styleHeight;
      this.canvas.style.height = styleHeight;
    }
    const pixelWidth = Math.round(this.width * dpr),
      pixelHeight = Math.round(height * dpr);
    if (this.canvas.width !== pixelWidth || this.canvas.height !== pixelHeight) {
      this.canvas.width = pixelWidth;
      this.canvas.height = pixelHeight;
    }
    if (this.frameCanvas.width !== pixelWidth || this.frameCanvas.height !== pixelHeight) {
      this.frameCanvas.width = pixelWidth;
      this.frameCanvas.height = pixelHeight;
    }
    const ctx = this.frameContext;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.setLineDash([]);
    ctx.lineCap = 'butt';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = this.palette['bg'];
    ctx.fillRect(0, 0, this.width, height);
    if (!capture) {
      this.updateSettingsButtons([], started);
      if (this.axisCanvas && this.axisContext) {
        this.axisContext.clearRect(0, 0, this.axisCanvas.width, this.axisCanvas.height);
      }
      this.overviewContext.setTransform(1, 0, 0, 1, 0, 0);
      this.overviewContext.clearRect(0, 0, this.overview.width, this.overview.height);
      this.presentFrame();
      return performance.now() - started;
    }
    const { store, triggerSample } = capture,
      plotWidth = Math.max(1, this.width - this.gutter - 16);
    const toX = (sample: bigint): number =>
      this.gutter + sampleRatio(sample - this.start, this.end - this.start) * plotWidth;
    ctx.font = '11px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';
    const ticks = Math.max(2, Math.min(8, Math.floor(plotWidth / 128)));
    const tickResolution = Number(this.end - this.start) / ticks / store.samplerate;
    const axisLabels: Array<{ x: number; text: string; width: number }> = [];
    for (let i = 0; i <= ticks; i++) {
      const x = this.gutter + (plotWidth * i) / ticks,
        sample = this.start + ((this.end - this.start) * BigInt(i)) / BigInt(ticks);
      ctx.strokeStyle = this.palette['grid'];
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, this.axisHeight());
      ctx.lineTo(x + 0.5, height);
      ctx.stroke();
      if (!this.axisCanvas) {
        const text = timeLabel(Number(sample - triggerSample) / store.samplerate, tickResolution);
        axisLabels.push({ x, text, width: ctx.measureText(text).width });
      }
    }
    if (!this.axisCanvas && axisLabels.length) this.drawTickLabels(ctx, axisLabels);
    ctx.textAlign = 'left';
    const now = performance.now(),
      floating = this.rowDrag?.moved ? rowKey(this.rowDrag.entry) : null;
    if (!draggingSnapshot) this.updateSettingsButtons(layout, now);
    for (const row of layout)
      if (rowKey(row.entry) !== floating) this.drawTimelineRow(ctx, row, this.motionTop(row, now), toX, plotWidth);
    if (floating) {
      const row = layout.find((row) => rowKey(row.entry) === floating)!;
      ctx.fillStyle = this.palette['cursor'];
      ctx.globalAlpha = 0.1;
      ctx.fillRect(0, row.top, this.width - 16, row.height);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = this.palette['cursor'];
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(4, row.top);
      ctx.lineTo(this.width - 16, row.top);
      ctx.stroke();
      const top = this.floatingTop();
      ctx.save();
      ctx.fillStyle = 'rgba(0, 0, 0, 0.22)';
      ctx.fillRect(6, top + row.height, this.width - 22, 4);
      ctx.fillStyle = this.palette['bg'];
      ctx.fillRect(4, top, this.width - 20, row.height);
      ctx.globalAlpha = 0.95;
      ctx.translate(4, 0);
      this.drawTimelineRow(ctx, row, top, toX, plotWidth);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = this.palette['cursor'];
      ctx.lineWidth = 1.5;
      ctx.strokeRect(0.5, top + 0.5, this.width - 20, row.height - 1);
      ctx.restore();
    }
    this.drawCursor(ctx, height, !this.axisCanvas);
    if (!draggingSnapshot) {
      this.drawAxis(capture, dpr);
      this.drawOverview(capture, dpr);
      this.presentedViewport = [this.start, this.end];
      this.presentedPlotWidth = plotWidth;
      this.refreshHover();
    }
    this.presentFrame();
    const animating = [...this.rowMotions.values()].some((motion) => now - motion.started < this.motionDuration);
    if (animating || scrolling) this.schedule();
    else if (!this.rowDrag?.moved && this.rowSnapshot) {
      this.settleRows();
      this.schedule();
    }
    const elapsed = performance.now() - started;
    this.timings.push(elapsed);
    if (this.timings.length > 240) this.timings.shift();
    return elapsed;
  }
  private presentFrame(): void {
    const ctx = this.canvasContext;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(this.frameCanvas, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    this.drawHover(ctx);
  }
  private clearHover(): void {
    cancelAnimationFrame(this.hoverFrame);
    this.hoverFrame = 0;
    cancelAnimationFrame(this.previewFrame);
    this.previewFrame = 0;
    this.hoverX = null;
    this.hoverY = null;
    this.hoverSample = null;
    this.hoverSnap = null;
    this.hoverResult = null;
    this.presentedViewport = null;
    this.presentedPlotWidth = 0;
    this.hideTooltip();
  }
  private hideTooltip(): void {
    if (!this.tooltipEl.hidden) this.tooltipEl.hidden = true;
    this.lastTooltipKey = '';
  }
  private updateTooltip(): void {
    const capture = this.capture;
    if (
      !capture ||
      this.hoverX === null ||
      this.hoverY === null ||
      this.drag ||
      this.rowDrag?.moved ||
      this.draggingCursor
    ) {
      this.hideTooltip();
      return;
    }
    const hit = this.annotationAt(this.hoverX, this.hoverY);
    if (!hit) {
      this.hideTooltip();
      return;
    }
    const { protocol, rowName, annotation } = hit;
    const key = `${protocol.id}:${annotation.ss}:${annotation.es}:${annotation.classIndex}`;
    const rate = capture.store.samplerate;
    const trigger = capture.triggerSample;
    if (key !== this.lastTooltipKey) {
      this.lastTooltipKey = key;
      const definition = decoderDefinition(protocol.decoder);
      const texts =
        definition.ui.annotationTexts?.(annotation, {
          sampleRate: rate,
          decimals: protocol.decimalPlaces ?? 3,
          text: (k, fallback) => (hasMessage(k) ? t(k) : fallback),
        }) ?? annotation.texts;
      const primaryText = texts[0] ?? '';
      const startSec = Number(annotation.ss - trigger) / rate;
      const durSec = Number(annotation.es - annotation.ss) / rate;
      const detail =
        annotation.ss === annotation.es
          ? `@ ${timeLabel(startSec, this.timeResolution())}`
          : `${timeLabel(startSec, this.timeResolution())} · Δ ${timeLabel(durSec)}`;
      const darkTheme = isDarkColor(this.palette['bg'] ?? '#ffffff');
      const customStyle = definition.ui.annotationStyle?.(annotation, { darkTheme });
      this.tooltipEl.replaceChildren();
      const head = document.createElement('strong');
      head.textContent = `${protocol.name} · ${rowName}`;
      const body = document.createElement('div');
      body.className = 'wave-tooltip-text';
      if (customStyle?.swatch) {
        const swatch = document.createElement('span');
        swatch.className = 'wave-tooltip-swatch';
        swatch.style.backgroundColor = customStyle.swatch;
        body.append(swatch);
      }
      body.append(document.createTextNode(primaryText));
      const meta = document.createElement('small');
      meta.textContent = detail;
      this.tooltipEl.append(head, body, meta);
    }
    this.tooltipEl.hidden = false;
    const scroll = this.canvas.parentElement!;
    const tipWidth = this.tooltipEl.offsetWidth || 180;
    const tipHeight = this.tooltipEl.offsetHeight || 56;
    const maxX = Math.max(this.gutter, this.width - tipWidth - 20);
    const tx = Math.min(maxX, Math.max(this.gutter, this.hoverX + 14));
    const minY = scroll.scrollTop + this.axisHeight() + 6;
    const ty = this.hoverY - tipHeight - 10 >= minY ? this.hoverY - tipHeight - 10 : Math.max(minY, this.hoverY + 14);
    this.tooltipEl.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`;
  }
  private moveHover(x: number | null, y: number | null = this.hoverY): void {
    this.hoverX = x !== null && x >= this.gutter && x <= this.width - 16 ? x : null;
    this.hoverY = this.hoverX !== null ? y : null;
    if (this.hoverX === null) {
      this.hoverSample = null;
      this.hideTooltip();
    }
    this.scheduleHover();
  }
  private scheduleHover(): void {
    if (this.hoverFrame || !this.renderingEnabled) return;
    this.hoverFrame = requestAnimationFrame(() => {
      this.hoverFrame = 0;
      if (!this.capture || !this.presentedViewport) return;
      this.refreshHover();
      this.updateTooltip();
      if (this.viewReady) {
        this.presentFrame();
        this.drawAxis(this.capture, window.devicePixelRatio || 1);
      }
    });
  }
  private refreshHover(): void {
    const capture = this.capture,
      viewport = this.presentedViewport;
    this.hoverSample =
      this.hoverX === null || !viewport
        ? null
        : minSample(
            viewport[1] - 1n,
            viewport[0] +
              scaleSamples(
                viewport[1] - viewport[0],
                (this.hoverX - this.gutter) / Math.max(1, this.width - this.gutter - 16),
              ),
          );
    const sample = this.hoverSample,
      store = capture?.store as
        | (Capture['store'] & {
            readAnalogProbe?: (sample: bigint) => Promise<readonly (number | null)[]>;
          })
        | undefined;
    if (
      !capture ||
      sample === null ||
      !store?.readAnalogProbe ||
      this.hoverPending ||
      (this.hoverResult?.capture === capture &&
        this.hoverResult.sample === sample &&
        this.hoverResult.length === store.length)
    )
      return;
    this.hoverPending = true;
    const length = store.length;
    void store
      .readAnalogProbe(sample)
      .then(
        (values) => {
          this.hoverResult = { capture, sample, length, values };
        },
        () => {
          this.hoverResult = { capture, sample, length, values: [] };
        },
      )
      .finally(() => {
        this.hoverPending = false;
        this.scheduleHover();
      });
  }
  private drawHover(ctx: CanvasRenderingContext2D): void {
    const capture = this.capture;
    if (!capture || !this.presentedViewport || this.rowSnapshot) return;
    if (this.hoverX === null && !this.analogChannels.length && (this.cursorA === null || this.cursorB === null)) return;
    ctx.save();
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.hoverX !== null) {
      ctx.strokeStyle = this.palette['hover'];
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(this.hoverX, this.axisHeight());
      ctx.lineTo(this.hoverX, this.canvas.height / dpr);
      ctx.stroke();
      ctx.setLineDash([]);
      if (this.hoverSnap) {
        ctx.fillStyle = this.palette['cursor'];
        ctx.beginPath();
        ctx.arc(this.hoverSnap.x, this.hoverSnap.y, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    if (this.cursorA !== null && this.cursorB !== null) {
      this.drawDeltaPill(ctx, capture);
    }
    if (!this.analogChannels.length) {
      ctx.restore();
      return;
    }
    ctx.font = '11px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const row of this.rowLayout()) {
      if (row.entry.kind !== 'analog') continue;
      const channel = row.entry.id,
        range = capture.analogChannels?.[channel]?.store.range;
      if (!range) continue;
      const value =
        this.hoverSample !== null &&
        this.hoverResult?.capture === capture &&
        this.hoverResult.sample === this.hoverSample
          ? this.hoverResult.values[channel]
          : null;
      const settings = this.analogSettings[channel]!;
      const text = `[ ${value == null ? '—' : voltageLabel(value)} ] ${voltageLabel(analogAxis(range, settings).perDivision)}/div`,
        padX = 8,
        boxRight = this.width - 24,
        maxBoxWidth = Math.max(40, boxRight - this.gutter - 4),
        textWidth = Math.min(maxBoxWidth - padX * 2, ctx.measureText(text).width),
        boxWidth = textWidth + padX * 2,
        top = row.top + 3;
      ctx.fillStyle = this.palette['bg'];
      ctx.globalAlpha = 0.94;
      ctx.fillRect(boxRight - boxWidth, top, boxWidth, 20);
      ctx.globalAlpha = 1;
      ctx.fillStyle = settings.color;
      ctx.fillText(text, boxRight - padX, top + 10, textWidth);
    }
    ctx.restore();
  }
  private drawTimelineRow(
    ctx: CanvasRenderingContext2D,
    row: TimelineLayoutRow,
    top: number,
    toX: (sample: bigint) => number,
    plotWidth: number,
  ): void {
    const snapshot = this.rowSnapshot,
      cached = snapshot?.rects.get(rowKey(row.entry));
    if (snapshot && cached) {
      ctx.drawImage(
        snapshot.canvas,
        0,
        cached.top * snapshot.dpr,
        snapshot.canvas.width,
        cached.height * snapshot.dpr,
        0,
        top,
        this.width,
        row.height,
      );
      return;
    }
    if (row.entry.kind === 'channel') this.drawChannel(ctx, row.entry.id, top, plotWidth);
    else if (row.entry.kind === 'analog') this.drawAnalog(ctx, row.entry.id, top, plotWidth);
    else
      this.drawProtocol(
        ctx,
        this.protocols.find((protocol) => protocol.id === row.entry.id)!,
        top,
        toX,
        plotWidth,
      );
  }
  private drawChannel(ctx: CanvasRenderingContext2D, channel: number, top: number, plotWidth: number): void {
    const capture = this.capture!,
      store = capture.store,
      y = top + 5,
      rowHeight = this.digitalHeights[channel]! + 32,
      highY = y + 8,
      lowY = highY + this.digitalHeights[channel]!,
      color = this.palette.channels[(capture.deviceChannels?.logic[channel] ?? channel) % this.palette.channels.length];
    ctx.fillStyle = this.palette['label-bg'];
    ctx.fillRect(0, top, this.gutter - 12, rowHeight - 8);
    this.drawGrip(ctx, top, rowHeight - 8);
    ctx.fillStyle = color;
    ctx.fillRect(14, y + 5, 3, 25);
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.fillText(`D${capture.deviceChannels?.logic[channel] ?? channel}`, 26, y + 12);
    ctx.fillStyle = this.palette['label'];
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText(capture.labels[channel].slice(0, 12), 26, y + 28);
    const queryStarted = performance.now();
    const availableEnd = minSample(store.length, this.end);
    if (availableEnd <= this.start) {
      ctx.strokeStyle = this.palette['divider'];
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, top + rowHeight - 3);
      ctx.lineTo(this.width, top + rowHeight - 3);
      ctx.stroke();
      return;
    }
    const view =
      typeof (store as typeof store & { prepareView?: unknown }).prepareView === 'function'
        ? store.query(channel, this.start, this.end, plotWidth)
        : store.query(channel, this.start, availableEnd, this.availableBins(availableEnd, plotWidth));
    const exactEdges = this.end - this.start < plotWidth ? store.edges(channel, this.start, this.end) : undefined;
    const samples = this.digitalSampleRange(store.length, plotWidth);
    this.recordQuery?.(performance.now() - queryStarted);
    this.drawDigital(ctx, view, highY, lowY, color, exactEdges);
    if (samples) this.drawDigitalPoints(ctx, view, highY, lowY, color);
    ctx.strokeStyle = this.palette['divider'];
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, top + rowHeight - 3);
    ctx.lineTo(this.width, top + rowHeight - 3);
    ctx.stroke();
  }
  private drawAnalog(ctx: CanvasRenderingContext2D, channel: number, top: number, plotWidth: number): void {
    const capture = this.capture!,
      item = capture.analogChannels![channel]!,
      settings = this.analogSettings[channel]!,
      height = (settings.positiveDivs + settings.negativeDivs) * settings.divHeight,
      rowHeight = analogHeight(settings),
      y = top + 5;
    const color = settings.color;
    ctx.fillStyle = this.palette['label-bg'];
    ctx.fillRect(0, top, this.gutter - 12, rowHeight - 8);
    this.drawGrip(ctx, top, rowHeight - 8);
    ctx.fillStyle = color;
    ctx.fillRect(14, y + 5, 3, Math.min(25, Math.max(4, rowHeight - 17)));
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.fillText(`A${capture.deviceChannels?.analog[channel] ?? channel}`, 26, y + 12);
    ctx.fillStyle = this.palette['label'];
    ctx.font = '11px system-ui, sans-serif';
    if (rowHeight >= 40) ctx.fillText(item.name.slice(0, 12), 26, y + 28);
    const range = item.store.range;
    if (!range) return;
    const { minimum, maximum, perDivision } = analogAxis(range, settings);
    ctx.strokeStyle = this.palette['grid'];
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let div = 0; div <= settings.positiveDivs + settings.negativeDivs; div++) {
      const gridY = y - 2 + div * settings.divHeight;
      ctx.moveTo(this.gutter, gridY);
      ctx.lineTo(this.width - 16, gridY);
    }
    ctx.stroke();
    const queryStarted = performance.now();
    const zeroY = y - 2 + settings.positiveDivs * settings.divHeight;
    const pointY = (value: number): number => zeroY - (value / perDivision) * settings.divHeight;
    if (minimum <= 0 && maximum >= 0) {
      ctx.strokeStyle = this.palette['axis'];
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(this.gutter - 8, pointY(0));
      ctx.lineTo(this.width - 16, pointY(0));
      ctx.stroke();
      ctx.setLineDash([]);
    }
    let prepared: AnalogColumnView | undefined;
    ctx.save();
    ctx.beginPath();
    ctx.rect(this.gutter, y - 2, plotWidth, height);
    ctx.clip();
    if (settings.conversion !== 'none' && settings.traces === 'converted') ctx.globalAlpha = 0;
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    const samples = this.analogSampleRange(item.store, plotWidth, ANALOG_LINE_MIN_PIXELS);
    if (samples) {
      const points: AnalogColumnView = item.store.query(samples.start, samples.end, samples.count);
      prepared = points;
      this.recordQuery?.(performance.now() - queryStarted);
      ctx.lineWidth = ANALOG_LINE_WIDTH;
      ctx.beginPath();
      let lastY = 0;
      for (let i = 0; i < points.bins; i++) {
        const x = this.xAtAnalogSample(item.store, points.startSample + BigInt(i)),
          sampleY = pointY(points.low[i]!);
        if (i) ctx.lineTo(x, sampleY);
        else {
          ctx.moveTo(this.gutter, sampleY);
          ctx.lineTo(x, sampleY);
        }
        lastY = sampleY;
      }
      if (points.endSample >= this.timelineToAnalogSample(item.store, this.end, 'ceil'))
        ctx.lineTo(this.width - 16, lastY);
      ctx.stroke();
      if (this.analogPointsVisible(samples, plotWidth)) {
        ctx.beginPath();
        for (let i = 0; i < points.bins; i++) {
          const x = this.xAtAnalogSample(item.store, points.startSample + BigInt(i)),
            sampleY = pointY(points.low[i]!);
          ctx.moveTo(x + SAMPLE_POINT_RADIUS, sampleY);
          ctx.arc(x, sampleY, SAMPLE_POINT_RADIUS, 0, Math.PI * 2);
        }
        ctx.fill();
      }
    } else {
      const analogStart = this.timelineToAnalogSample(item.store, this.start),
        analogEnd = this.timelineToAnalogSample(item.store, this.end, 'ceil'),
        availableEnd = minSample(item.store.length, analogEnd);
      if (availableEnd <= analogStart) {
        ctx.restore();
        return;
      }
      const view: AnalogColumnView = item.store.query(
        analogStart,
        availableEnd,
        this.availableBins(availableEnd, plotWidth, analogStart, analogEnd),
      );
      prepared = view;
      this.recordQuery?.(performance.now() - queryStarted);
      const viewSpan = view.endSample - view.startSample;
      const xAt = (index: number): number =>
        this.xAtAnalogSample(item.store, view.startSample + (viewSpan * BigInt(index)) / BigInt(view.bins));
      let first = 0,
        previousLow = 0,
        previousHigh = 0;
      for (let i = 0; i <= view.bins; i++) {
        const low = i < view.bins ? pointY(view.low[i]!) : 0;
        const high = i < view.bins ? pointY(view.high[i]!) : 0;
        if (i === 0) {
          previousLow = low;
          previousHigh = high;
        } else if (i === view.bins || low !== previousLow || high !== previousHigh) {
          const rawHeight = previousLow - previousHigh,
            height = Math.max(ANALOG_LINE_WIDTH, rawHeight);
          ctx.fillRect(xAt(first), previousHigh - (height - rawHeight) / 2, xAt(i) - xAt(first), height);
          first = i;
          previousLow = low;
          previousHigh = high;
        }
      }
    }
    ctx.restore();
    if (settings.conversion !== 'none' && settings.traces !== 'analog' && prepared?.logic) {
      const logic = prepared.logic,
        both = settings.traces === 'both',
        highY = both ? y - 2 + height + 4 : y + 3,
        lowY = both ? highY + 16 : y - 2 + height - 4;
      const toX = (sample: bigint): number => this.xAtAnalogSample(item.store, sample);
      this.drawDigital(ctx, logic, highY, lowY, color, logic.edges, toX);
      if (samples && this.analogPointsVisible(samples, plotWidth))
        this.drawDigitalPoints(ctx, logic, highY, lowY, color, toX);
    }
  }
  private drawDigital(
    ctx: CanvasRenderingContext2D,
    view: ColumnView,
    highY: number,
    lowY: number,
    color: string,
    exactEdges?: bigint[],
    toX?: (sample: bigint) => number,
  ): void {
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const bins = view.bins;
    const packed = view.packed,
      highArr = view.high,
      lowArr = view.low,
      edgeArr = view.edge;
    const viewSpan = view.endSample - view.startSample;
    const totalSpan = this.end - this.start;
    const useFast =
      !toX &&
      totalSpan > 0n &&
      totalSpan <= BigInt(Number.MAX_SAFE_INTEGER) &&
      viewSpan <= BigInt(Number.MAX_SAFE_INTEGER);
    let originX = 0,
      binStepX = 0,
      fastScale = 0;
    if (useFast) {
      const plotWidth = Math.max(1, this.width - this.gutter - 16);
      fastScale = plotWidth / Number(totalSpan);
      originX = this.gutter + Number(view.startSample - this.start) * fastScale;
      binStepX = (Number(viewSpan) / bins) * fastScale;
    }
    const resolveToX = toX ?? ((sample: bigint): number => this.xAtSample(sample));
    const xAt = useFast
      ? (index: number): number => originX + index * binStepX
      : (index: number): number => resolveToX(view.startSample + (viewSpan * BigInt(index)) / BigInt(bins));
    for (let pass = 0; pass < 2; pass++) {
      const high = pass === 0;
      const y = high ? highY : lowY;
      let first = -1;
      for (let i = 0; i <= bins; i++) {
        const active = i < bins && !(packed[i]! & 8) && (high ? highArr[i] === 1 : lowArr[i] === 0);
        if (active && first < 0) first = i;
        if (!active && first >= 0) {
          ctx.moveTo(xAt(first), y);
          ctx.lineTo(xAt(i), y);
          first = -1;
        }
      }
    }
    if (exactEdges) {
      const gutter = this.gutter,
        rightLimit = this.width - 16,
        start = this.start;
      for (let i = 0; i < exactEdges.length; i++) {
        const sample = exactEdges[i]!;
        const x = Math.round(useFast ? gutter + Number(sample - start) * fastScale : resolveToX(sample)) + 0.5;
        if (x >= gutter && x <= rightLimit) {
          ctx.moveTo(x, highY);
          ctx.lineTo(x, lowY);
        }
      }
    }
    ctx.stroke();
    if (!exactEdges) {
      const spanY = lowY - highY;
      let first = -1;
      for (let i = 0; i <= bins; i++) {
        const active = i < bins && !(packed[i]! & 8) && edgeArr[i] === 1;
        if (active && first < 0) first = i;
        if (!active && first >= 0) {
          const x0 = xAt(first);
          ctx.fillRect(x0, highY, xAt(i) - x0, spanY);
          first = -1;
        }
      }
    }
  }
  private drawDigitalPoints(
    ctx: CanvasRenderingContext2D,
    view: ColumnView,
    highY: number,
    lowY: number,
    color: string,
    toX?: (sample: bigint) => number,
  ): void {
    const points = view.points;
    if (!points?.length) return;
    ctx.fillStyle = color;
    ctx.beginPath();
    const totalSpan = this.end - this.start;
    const useFast = !toX && totalSpan > 0n && totalSpan <= BigInt(Number.MAX_SAFE_INTEGER);
    const gutter = this.gutter,
      rightLimit = this.width - 16;
    if (useFast) {
      const plotWidth = Math.max(1, this.width - gutter - 16);
      const scale = plotWidth / Number(totalSpan);
      const originX = gutter + Number(view.startSample - this.start) * scale;
      for (let i = 0; i < points.length; i++) {
        const x = originX + i * scale;
        if (x < gutter || x > rightLimit) continue;
        const y = points[i] ? highY : lowY;
        ctx.moveTo(x + SAMPLE_POINT_RADIUS, y);
        ctx.arc(x, y, SAMPLE_POINT_RADIUS, 0, Math.PI * 2);
      }
    } else {
      const resolveToX = toX ?? ((sample: bigint): number => this.xAtSample(sample));
      for (let i = 0; i < points.length; i++) {
        const x = resolveToX(view.startSample + BigInt(i));
        if (x < gutter || x > rightLimit) continue;
        const y = points[i] ? highY : lowY;
        ctx.moveTo(x + SAMPLE_POINT_RADIUS, y);
        ctx.arc(x, y, SAMPLE_POINT_RADIUS, 0, Math.PI * 2);
      }
    }
    ctx.fill();
  }
  private digitalSampleRange(
    length: bigint,
    plotWidth: number,
    gap = SAMPLE_POINT_GAP,
  ): { start: bigint; end: bigint; count: number } | null {
    const start = maxSample(0n, this.start),
      end = minSample(length, this.end),
      limit = BigInt(Math.floor(plotWidth / gap));
    if (end <= start || this.end - this.start > limit) return null;
    return { start, end, count: Number(end - start) };
  }
  private analogSampleRange(
    store: AnalogStore,
    plotWidth: number,
    gap = SAMPLE_POINT_GAP,
  ): { start: bigint; end: bigint; count: number } | null {
    const start = this.timelineToAnalogSample(store, this.start),
      end = minSample(store.length, this.timelineToAnalogSample(store, this.end, 'ceil')),
      limit = BigInt(Math.floor(plotWidth / gap));
    if (end <= start || end - start > limit) return null;
    return { start, end, count: Number(end - start) };
  }
  private analogPointsVisible(samples: { start: bigint; end: bigint }, plotWidth: number): boolean {
    return plotWidth / Number(maxSample(1n, samples.end - samples.start)) >= SAMPLE_POINT_GAP;
  }
  private timelineToAnalogSample(store: AnalogStore, sample: bigint, rounding: 'floor' | 'ceil' = 'floor') {
    return rescaleSample(sample, this.capture!.store.samplerate, store.samplerate, rounding);
  }
  private xAtAnalogSample(store: AnalogStore, sample: bigint): number {
    const timelineRate = BigInt(this.capture!.store.samplerate),
      analogRate = BigInt(store.samplerate);
    return (
      this.gutter +
      sampleRatio(sample * timelineRate - this.start * analogRate, (this.end - this.start) * analogRate) *
        Math.max(1, this.width - this.gutter - 16)
    );
  }
  private availableBins(availableEnd: bigint, plotWidth: number, start = this.start, end = this.end): number {
    const span = end - start;
    if (span <= 0n || availableEnd <= start) return 1;
    return Math.max(1, Number((BigInt(plotWidth) * (availableEnd - start)) / span));
  }
  private drawCursor(ctx: CanvasRenderingContext2D, height: number, label: boolean): void {
    if (!this.capture) return;
    const rate = this.capture.store.samplerate,
      trigger = this.capture.triggerSample;
    const samples = [this.cursorA, this.cursorB]
      .filter((sample): sample is bigint => sample !== null && sample >= this.start && sample < this.end)
      .sort(compareSamples);
    ctx.save();
    ctx.font = (samples.length > 1 ? '10px' : '11px') + ' ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const labels = samples.map((sample) => {
      const x = this.xAtSample(sample),
        text = timeLabel(Number(sample - trigger) / rate, this.timeResolution()),
        width = ctx.measureText(text).width + 14;
      return { x, text, width, left: Math.max(this.gutter, Math.min(this.width - 16 - width, x - width / 2)) };
    });
    if (labels.length === 2 && labels[0].left + labels[0].width + 6 > labels[1].left) {
      labels[0].left = Math.max(
        this.gutter,
        Math.min(labels[0].left, this.width - 22 - labels[1].width - labels[0].width),
      );
      labels[1].left = Math.min(
        this.width - 16 - labels[1].width,
        Math.max(labels[1].left, labels[0].left + labels[0].width + 6),
      );
    }
    for (const { x, text, width, left } of labels) {
      ctx.strokeStyle = this.palette['cursor'];
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(x, label ? 28 : 0);
      ctx.lineTo(x, height);
      ctx.stroke();
      ctx.setLineDash([]);
      if (label) {
        ctx.fillStyle = this.palette['cursor'];
        ctx.fillRect(left, 2, width, 22);
        ctx.beginPath();
        ctx.moveTo(x - 4, 24);
        ctx.lineTo(x, 28);
        ctx.lineTo(x + 4, 24);
        ctx.fill();
        ctx.fillStyle = this.palette['bg'];
        ctx.fillText(text, left + 7, 13);
      }
    }
    if (label && !this.axisCanvas && this.cursorA !== null && this.cursorB !== null) {
      this.drawDeltaPill(ctx, this.capture);
    }
    ctx.restore();
  }
  private drawDeltaPill(ctx: CanvasRenderingContext2D, capture: Capture): void {
    if (this.cursorA === null || this.cursorB === null) return;
    const rate = capture.store.samplerate;
    const delta = Number(absSample(this.cursorB - this.cursorA)) / rate;
    const text =
      t('wave.delta') +
      ': ' +
      timeLabel(delta) +
      ' · ' +
      t('wave.frequency') +
      ': ' +
      frequencyLabel(delta > 0 ? 1 / delta : Infinity);
    const left = Math.max(
      this.gutter,
      Math.min(this.width - 16, this.xAtSample(minSample(this.cursorA, this.cursorB))),
    );
    const right = Math.max(
      this.gutter,
      Math.min(this.width - 16, this.xAtSample(maxSample(this.cursorA, this.cursorB))),
    );
    const scrollTop = this.canvas.parentElement?.scrollTop ?? 0;
    const pillTop = scrollTop + this.axisHeight() + 4;
    const midY = pillTop + 10;
    ctx.save();
    ctx.strokeStyle = this.palette['cursor'];
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, midY - 4);
    ctx.lineTo(left, midY + 4);
    ctx.moveTo(left, midY);
    ctx.lineTo(right, midY);
    ctx.moveTo(right, midY - 4);
    ctx.lineTo(right, midY + 4);
    ctx.stroke();
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';
    const width = Math.min(this.width - this.gutter - 16, ctx.measureText(text).width + 14);
    const center = Math.max(this.gutter + width / 2, Math.min(this.width - 16 - width / 2, (left + right) / 2));
    ctx.fillStyle = this.palette['bg'];
    ctx.globalAlpha = 0.92;
    ctx.beginPath();
    ctx.roundRect(center - width / 2, pillTop, width, 20, 4);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = this.palette['cursor'];
    ctx.stroke();
    ctx.fillStyle = this.palette['cursor'];
    ctx.textAlign = 'center';
    ctx.fillText(text, center, midY, width - 8);
    ctx.restore();
  }
  private drawProtocol(
    ctx: CanvasRenderingContext2D,
    protocol: ProtocolTrace,
    annY: number,
    toX: (sample: bigint) => number,
    plotWidth: number,
  ): void {
    if (!this.capture || !this.capture.store.length) return;
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const definition = decoderDefinition(protocol.decoder),
      allRows = definition.ui.rows,
      hiddenCount = normalizeHiddenRows(definition, protocol.hiddenRows).length,
      visibleRows = visibleProtocolRows(definition, protocol),
      rows = visibleRows.length,
      mainHeight = 28,
      rowHeight = 28,
      totalHeight = this.protocolHeight(protocol),
      darkTheme = isDarkColor(this.palette['bg'] ?? '#ffffff');

    ctx.save();
    ctx.textAlign = 'left';

    // PulseView-style Main Header Row (主行)
    ctx.fillStyle = this.palette['label-bg'];
    ctx.fillRect(0, annY, this.gutter - 12, mainHeight - 2);
    this.drawGrip(ctx, annY, mainHeight - 2);

    const badgeLeft = 15,
      badgeRight = this.gutter - 62,
      badgeTop = annY + 4,
      badgeBottom = annY + mainHeight - 6,
      badgeMid = (badgeTop + badgeBottom) / 2,
      tip = 6;
    if (badgeRight > badgeLeft + tip + 6) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(badgeLeft, badgeTop);
      ctx.lineTo(badgeRight - tip, badgeTop);
      ctx.lineTo(badgeRight, badgeMid);
      ctx.lineTo(badgeRight - tip, badgeBottom);
      ctx.lineTo(badgeLeft, badgeBottom);
      ctx.closePath();
      ctx.fillStyle = protocol.color;
      ctx.fill();
      ctx.strokeStyle = darkTheme ? 'rgba(255,255,255,0.22)' : 'rgba(15,23,42,0.22)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.clip();
      ctx.fillStyle = contrastTextForHex(protocol.color);
      ctx.font = '600 10px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(protocol.name, badgeLeft + 6, badgeMid + 0.5);
      ctx.restore();
    }

    // Header band across timeline plot area
    ctx.save();
    ctx.fillStyle = protocol.color;
    ctx.globalAlpha = protocol.id === this.selectedProtocolId ? 0.1 : 0.05;
    ctx.fillRect(this.gutter, annY, plotWidth, mainHeight - 2);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = this.palette['grid'];
    ctx.beginPath();
    ctx.moveTo(this.gutter, annY + mainHeight - 2);
    ctx.lineTo(this.width - 16, annY + mainHeight - 2);
    ctx.stroke();

    const activeTrackCount = Math.max(0, allRows.length - hiddenCount);
    const kindKey = `decoder.${protocol.decoder}.name`;
    const kindName = hasMessage(kindKey) ? t(kindKey) : (definition.descriptor.name ?? protocol.decoder);
    const summaryText = protocol.collapsed
      ? `${kindName} · ${t('decoder.collapsedSummary', {
          visible: activeTrackCount,
          total: allRows.length,
          frames: protocol.frameCount ?? 0,
        })}`
      : `${kindName} · ${t('decoder.tracksCount', {
          visible: activeTrackCount,
          total: allRows.length,
        })}`;
    ctx.fillStyle = this.palette['label'];
    ctx.globalAlpha = 0.72;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(summaryText, this.gutter + 8, annY + (mainHeight - 2) / 2);
    ctx.restore();

    // Sub-tracks (轨道)
    for (let rowIdx = 0; rowIdx < rows; rowIdx++) {
      const visibleRow = visibleRows[rowIdx]!,
        y = annY + mainHeight + rowIdx * rowHeight;
      const trackStyle = protocolTrackColor(protocol.color, visibleRow.rowIndex, 0, darkTheme);
      ctx.fillStyle = this.palette['label-bg'];
      ctx.fillRect(0, y, this.gutter - 12, rowHeight - 2);

      // Tree connector from Main Row + colored track bar
      ctx.save();
      ctx.strokeStyle = protocol.color;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(10, y - 2);
      ctx.lineTo(10, y + (rowHeight - 2) / 2);
      ctx.lineTo(17, y + (rowHeight - 2) / 2);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = trackStyle.fill;
      ctx.strokeStyle = trackStyle.border;
      ctx.fillRect(18, y + 4, 4, rowHeight - 10);
      ctx.strokeRect(18, y + 4, 4, rowHeight - 10);

      // Disclosure chevron matching PulseView row header (`▶ MISO bits`)
      ctx.fillStyle = this.palette['label'];
      ctx.beginPath();
      ctx.moveTo(26, y + rowHeight / 2 - 4);
      ctx.lineTo(31, y + rowHeight / 2 - 1);
      ctx.lineTo(26, y + rowHeight / 2 + 2);
      ctx.closePath();
      ctx.fill();

      ctx.save();
      ctx.beginPath();
      ctx.rect(34, y, Math.max(8, this.gutter - 70), rowHeight - 2);
      ctx.clip();
      ctx.fillStyle = this.palette['label'];
      ctx.font = '10px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      const rowLabel =
        visibleRow.row.labelKey && hasMessage(visibleRow.row.labelKey)
          ? t(visibleRow.row.labelKey)
          : visibleRow.row.label;
      ctx.fillText(rowLabel, 34, y + (rowHeight - 2) / 2);
      ctx.restore();

      ctx.strokeStyle = this.palette['grid'];
      ctx.beginPath();
      ctx.moveTo(this.gutter, y + rowHeight - 2);
      ctx.lineTo(this.width - 16, y + rowHeight - 2);
      ctx.stroke();
    }

    if (!rows) {
      ctx.restore();
      return;
    }

    ctx.beginPath();
    ctx.rect(this.gutter, annY + mainHeight, plotWidth, totalHeight - mainHeight - 2);
    ctx.clip();
    const queryStarted = performance.now();
    const budget = this.annotationQueryBudget(plotWidth, rows);
    const visible = protocol.annotations.query(this.start, this.end, budget);
    this.recordQuery?.(performance.now() - queryStarted);
    const rowOfClass = new Map<number, { row: number; rowIndex: number; classOffset: number }>();
    visibleRows.forEach((visibleRow, index) => {
      visibleRow.row.classes.forEach((classIndex, classOffset) => {
        if (!rowOfClass.has(classIndex)) {
          rowOfClass.set(classIndex, { row: index, rowIndex: visibleRow.rowIndex, classOffset });
        }
      });
    });
    const viewStart = this.start,
      viewSpan = this.end - viewStart,
      fastScale = viewSpan > 0n && viewSpan <= BigInt(Number.MAX_SAFE_INTEGER) ? plotWidth / Number(viewSpan) : 0,
      gutter = this.gutter,
      maxX = this.width - 16;
    const fastToX = fastScale ? (sample: bigint): number => gutter + Number(sample - viewStart) * fastScale : toX;
    const dense = visible.length >= Math.min(budget, Math.floor(plotWidth * rows));
    const merged = new Map<
      string,
      {
        annotation: (typeof visible)[number];
        row: number;
        rowIndex: number;
        classOffset: number;
        x: number;
        right: number;
        error: boolean;
        customFill: string;
      }
    >();
    const blocks: Array<{
      annotation: (typeof visible)[number];
      row: number;
      rowIndex: number;
      classOffset: number;
      x: number;
      right: number;
      merged: boolean;
    }> = [];
    const mergeWidth = dense ? 12 : 5;
    const styleFn = definition.ui.annotationStyle;
    const styleContext = { darkTheme };
    for (let i = 0; i < visible.length; i++) {
      const annotation = visible[i]!;
      const mapping = rowOfClass.get(annotation.classIndex);
      if (mapping === undefined) continue;
      const rawX = fastToX(annotation.ss),
        rawRight = fastToX(annotation.es),
        instant = annotation.ss === annotation.es;
      const x = rawX < gutter ? gutter : rawX > maxX ? maxX : rawX,
        right = rawRight < x ? x : rawRight > maxX ? maxX : rawRight;
      const w = instant ? 18 : right - x;
      if (!instant && w < mergeWidth) {
        const error = definition.ui.isErrorClass?.(annotation.classIndex) ?? false;
        const customFill = error ? '' : (styleFn?.(annotation, styleContext)?.fill ?? '');
        const cell = Math.floor(x);
        const key = `${mapping.row}:${cell}:${error ? 1 : 0}:${customFill}`;
        const previous = merged.get(key);
        const effRight = right > x + 2 ? right : x + 2;
        if (previous) {
          if (x < previous.x) previous.x = x;
          if (effRight > previous.right) previous.right = effRight;
        } else {
          merged.set(key, {
            annotation,
            row: mapping.row,
            rowIndex: mapping.rowIndex,
            classOffset: mapping.classOffset,
            x,
            right: effRight,
            error,
            customFill,
          });
        }
      } else {
        blocks.push({
          annotation,
          row: mapping.row,
          rowIndex: mapping.rowIndex,
          classOffset: mapping.classOffset,
          x: instant ? rawX : x,
          right: instant ? rawX : right,
          merged: false,
        });
      }
    }
    const compact: Array<{
      annotation: (typeof visible)[number];
      row: number;
      rowIndex: number;
      classOffset: number;
      x: number;
      right: number;
      error: boolean;
      customFill: string;
    }> = [];
    if (merged.size) {
      const sortedMerged = [...merged.values()].sort((a, b) => a.row - b.row || a.x - b.x);
      for (let i = 0; i < sortedMerged.length; i++) {
        const block = sortedMerged[i]!;
        const previous = compact.at(-1);
        if (
          previous &&
          previous.row === block.row &&
          previous.error === block.error &&
          previous.customFill === block.customFill &&
          block.x <= previous.right + 1.5
        )
          previous.right = Math.max(previous.right, block.right);
        else compact.push(block);
      }
    }
    const sampleRate = this.capture!.store.samplerate,
      decimals = protocol.decimalPlaces ?? 3,
      blockHeight = Math.max(6, rowHeight - 6),
      alpha = protocol.id === this.selectedProtocolId ? 0.95 : 0.85;
    if (compact.length) {
      for (let i = 0; i < compact.length; i++) {
        const block = compact[i]!;
        const y = annY + mainHeight + block.row * rowHeight + 2;
        const style = block.error
          ? {
              fill: this.palette['annotation-error'] ?? '#ef4444',
              border: darkTheme ? '#fca5a5' : '#b91c1c',
              text: '#ffffff',
            }
          : block.customFill
            ? { fill: block.customFill, border: block.customFill, text: '#ffffff' }
            : protocolTrackColor(protocol.color, block.rowIndex, block.classOffset, darkTheme);
        ctx.globalAlpha = block.customFill ? 1 : alpha;
        ctx.fillStyle = style.fill;
        ctx.fillRect(block.x, y, Math.max(2, block.right - block.x), blockHeight);
      }
      ctx.globalAlpha = 1;
    }
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;
      const { annotation, row, rowIndex, classOffset, x, right } = block;
      const y = annY + mainHeight + row * rowHeight + 2,
        middle = y + blockHeight / 2,
        error = definition.ui.isErrorClass?.(annotation.classIndex) ?? false;
      const customStyle = error ? undefined : styleFn?.(annotation, styleContext);
      const baseStyle = error
        ? {
            fill: this.palette['annotation-error'] ?? '#ef4444',
            border: darkTheme ? '#fca5a5' : '#b91c1c',
            text: '#ffffff',
          }
        : protocolTrackColor(protocol.color, rowIndex, classOffset, darkTheme);
      const style = customStyle
        ? {
            fill: customStyle.fill,
            border: customStyle.border ?? baseStyle.border,
            text: customStyle.text ?? contrastTextForHex(customStyle.fill),
          }
        : baseStyle;
      const texts =
        definition.ui.annotationTexts?.(annotation, {
          sampleRate,
          decimals,
          text: (key, fallback) => (hasMessage(key) ? t(key) : fallback),
        }) ?? annotation.texts;

      ctx.globalAlpha = customStyle?.swatch ? 1 : alpha;
      if (annotation.ss === annotation.es) {
        // PulseView draw_instant: centered rounded pill (START, Repeated START, STOP)
        ctx.font = '11px system-ui, sans-serif';
        const label = texts.at(-1) ?? texts[0] ?? '';
        const textWidth = label ? ctx.measureText(label).width : 0;
        const pillW = Math.min(Math.max(blockHeight, textWidth + 10), Math.max(blockHeight, plotWidth));
        const pillX = Math.max(this.gutter, Math.min(this.width - 16 - pillW, x - pillW / 2));
        const radius = blockHeight / 2;
        ctx.fillStyle = style.fill;
        ctx.strokeStyle = style.border;
        ctx.beginPath();
        ctx.roundRect(pillX, y, pillW, blockHeight, radius);
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.globalAlpha = 1;
        if (label) {
          ctx.fillStyle = style.text;
          ctx.textAlign = 'center';
          ctx.fillText(label, pillX + pillW / 2, middle);
          ctx.textAlign = 'left';
        }
        continue;
      }

      const w = Math.max(2, right - x);
      const leftTab = Math.min(5, Math.max(1.5, w / 4)),
        rightTab = leftTab;
      ctx.fillStyle = style.fill;
      ctx.strokeStyle = style.border;
      ctx.beginPath();
      ctx.moveTo(x, middle);
      ctx.lineTo(x + leftTab, y);
      ctx.lineTo(Math.max(x + leftTab, x + w - rightTab), y);
      ctx.lineTo(x + w, middle);
      ctx.lineTo(Math.max(x + leftTab, x + w - rightTab), y + blockHeight);
      ctx.lineTo(x + leftTab, y + blockHeight);
      ctx.closePath();
      ctx.fill();
      if (customStyle?.accentStripe && w >= 6) {
        ctx.save();
        ctx.clip();
        ctx.fillStyle = customStyle.accentStripe;
        ctx.fillRect(x, y + blockHeight - 3, w, 3);
        ctx.restore();
      }
      if (w >= 4) {
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      if (w > 8) {
        ctx.fillStyle = style.text;
        ctx.font = '11px system-ui, sans-serif';
        const available = Math.max(8, w - 6),
          text = texts.find((value) => ctx.measureText(value).width <= available);
        if (text) {
          ctx.textAlign = 'center';
          ctx.fillText(text, x + w / 2, middle);
          ctx.textAlign = 'left';
        }
      }
    }
    ctx.restore();
  }
  private drawTickLabels(
    ctx: CanvasRenderingContext2D,
    labels: ReadonlyArray<{ x: number; text: string; width: number }>,
  ): void {
    const lastIndex = labels.length - 1;
    const last = labels[lastIndex]!;
    const lastLeft = last.x - 4 - last.width;
    let previousRight = -Infinity;
    ctx.fillStyle = this.palette['axis'];
    for (let i = 0; i <= lastIndex; i++) {
      const item = labels[i]!;
      if (i === lastIndex) {
        if (lastLeft >= previousRight + 10) {
          ctx.textAlign = 'right';
          ctx.fillText(item.text, item.x - 4, 16);
        }
      } else {
        const left = item.x + 4;
        const right = left + item.width;
        if (left >= previousRight + 10 && right + 12 <= lastLeft) {
          ctx.textAlign = 'left';
          ctx.fillText(item.text, left, 16);
          previousRight = right;
        }
      }
    }
  }
  private drawAxis(capture: Capture, dpr: number): void {
    const target = this.axisCanvas,
      ctx = this.axisContext;
    if (!target || !ctx) return;
    const height = this.axisHeight();
    const styleWidth = this.width + 'px';
    const styleHeight = height + 'px';
    const styleMarginBottom = -height + 'px';
    if (this.lastAxisStyleWidth !== styleWidth) {
      this.lastAxisStyleWidth = styleWidth;
      target.style.width = styleWidth;
    }
    if (this.lastAxisStyleHeight !== styleHeight) {
      this.lastAxisStyleHeight = styleHeight;
      target.style.height = styleHeight;
    }
    if (this.lastAxisStyleMarginBottom !== styleMarginBottom) {
      this.lastAxisStyleMarginBottom = styleMarginBottom;
      target.style.marginBottom = styleMarginBottom;
    }
    const pixelWidth = Math.round(this.width * dpr),
      pixelHeight = Math.round(height * dpr);
    if (target.width !== pixelWidth || target.height !== pixelHeight) {
      target.width = pixelWidth;
      target.height = pixelHeight;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = this.palette['bg'];
    ctx.fillRect(0, 0, this.width, height);
    const plotWidth = Math.max(1, this.width - this.gutter - 16),
      ticks = Math.max(2, Math.min(8, Math.floor(plotWidth / 128)));
    const tickResolution = Number(this.end - this.start) / ticks / capture.store.samplerate;
    ctx.font = '11px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';
    const labels: Array<{ x: number; text: string; width: number }> = [];
    for (let i = 0; i <= ticks; i++) {
      const x = this.gutter + (plotWidth * i) / ticks,
        sample = this.start + ((this.end - this.start) * BigInt(i)) / BigInt(ticks);
      ctx.strokeStyle = this.palette['grid'];
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, height);
      ctx.stroke();
      const text = timeLabel(Number(sample - capture.triggerSample) / capture.store.samplerate, tickResolution);
      labels.push({ x, text, width: ctx.measureText(text).width });
    }
    this.drawTickLabels(ctx, labels);
    this.drawCursor(ctx, height, true);
    if (this.hoverX !== null && this.hoverSample !== null && !this.rowDrag?.moved) {
      const text = timeLabel(
        Number(this.hoverSample - capture.triggerSample) / capture.store.samplerate,
        this.timeResolution(),
      );
      ctx.save();
      ctx.font = '10px ui-monospace, Consolas, monospace';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const pillW = ctx.measureText(text).width + 12;
      const left = Math.max(this.gutter, Math.min(this.width - 16 - pillW, this.hoverX - pillW / 2));
      ctx.fillStyle = this.palette['label-bg'];
      ctx.strokeStyle = this.palette['hover'];
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(left, 4, pillW, 20, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = this.palette['label'];
      ctx.fillText(text, left + 6, 14);
      ctx.restore();
    }
  }
  private drawOverview(capture: Capture, dpr: number): void {
    const width = this.overviewWidth(),
      height = 14;
    const pixelWidth = Math.round(width * dpr),
      pixelHeight = Math.round(height * dpr);
    if (this.overview.width !== pixelWidth || this.overview.height !== pixelHeight) {
      this.overview.width = pixelWidth;
      this.overview.height = pixelHeight;
    }
    const ctx = this.overviewContext;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = this.palette['overview-bg'];
    ctx.fillRect(0, 0, width, height);
    ctx.lineCap = 'round';
    ctx.strokeStyle = this.palette['overview-line'];
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(1, 7);
    ctx.lineTo(Math.max(1, width - 1), 7);
    ctx.stroke();
    const length = this.viewLength(capture),
      x = sampleRatio(this.start, length) * width,
      end = sampleRatio(this.end, length) * width;
    const selectionWidth = Math.min(width, Math.max(10, end - x));
    const left = Math.max(0, Math.min(width - selectionWidth, (x + end - selectionWidth) / 2));
    ctx.fillStyle = this.palette['overview-selection'];
    ctx.fillRect(left, 1, selectionWidth, height - 2);
    ctx.strokeStyle = this.palette['overview-border'];
    ctx.lineWidth = 2;
    ctx.strokeRect(left + 1, 2, selectionWidth - 2, height - 4);
    if (selectionWidth >= 28) {
      const center = left + selectionWidth / 2;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const offset of [-2, 2]) {
        ctx.moveTo(center + offset, 5);
        ctx.lineTo(center + offset, 9);
      }
      ctx.stroke();
    }
  }
  private recordQuery(elapsed: number): void {
    this.queryTimings.push(elapsed);
    if (this.queryTimings.length > 240) this.queryTimings.shift();
    this.queryCalls++;
    this.queryTotalMs += elapsed;
    this.queryMaxMs = Math.max(this.queryMaxMs, elapsed);
  }
  dispose(): void {
    this.setLiveCapture(false);
    this.canvas.parentElement?.removeEventListener('scroll', this.onScroll);
    this.settingsLayer.remove();
    this.tooltipEl.remove();
    this.settingsButtons.clear();
    this.collapseButtons.clear();
    this.trackHideButtons.clear();
    this.renderingEnabled = false;
    this.clearHover();
    window.removeEventListener('hakei:themechange', this.themeChanged);
    window.removeEventListener('hakei:localechange', this.localeChanged);
    this.observer.disconnect();
    this.settleRows();
    cancelAnimationFrame(this.frameRequest);
    this.pending = false;
  }
  metrics(): {
    frames: number;
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
    queryCalls: number;
    queryTotalMs: number;
    queryMaxMs: number;
    queryP95Ms: number;
    renderNonQueryJsMs: number;
  } {
    const values = [...this.timings].sort((a, b) => a - b),
      queries = [...this.queryTimings].sort((a, b) => a - b),
      total = this.timings.reduce((sum, value) => sum + value, 0),
      queryWindowTotal = this.queryTimings.reduce((sum, value) => sum + value, 0);
    return {
      frames: values.length,
      p50Ms: values[Math.floor(values.length * 0.5)] ?? 0,
      p95Ms: values[Math.min(values.length - 1, Math.floor(values.length * 0.95))] ?? 0,
      maxMs: Math.max(...values, 0),
      queryCalls: this.queryCalls,
      queryTotalMs: this.queryTotalMs,
      queryMaxMs: this.queryMaxMs,
      queryP95Ms: queries[Math.min(queries.length - 1, Math.floor(queries.length * 0.95))] ?? 0,
      renderNonQueryJsMs: Math.max(0, total - queryWindowTotal),
    };
  }
}
