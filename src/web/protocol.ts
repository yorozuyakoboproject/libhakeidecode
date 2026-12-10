import type { ComponentFailure } from '../components.js';
import type { OptionValue } from '../libhakeidecode/index.js';
import type {
  Annotation,
  DecodeGraphNode,
  DecodeFrame,
  DecodeRuntimeResult,
  DecodeResultSummary,
  DecodeResultMemory,
} from '../decoders/definition.js';
import type { GapSpan } from './data/types.js';

export type DecoderId = string;
export type Frame = DecodeFrame;
export type { Annotation, DecodeFrame, DecodeRuntimeResult };
export interface DecodeStats {
  elapsedMs: number;
  samples: bigint;
  frames: number;
  annotations: number;
  truncated: boolean;
  binaryTruncated: boolean;
  memory: DecodeResultMemory;
  processedSample?: bigint;
  availableEnd?: bigint;
  availableStart?: bigint;
  stages?: {
    sharedUnpackMs: number;
    decoderPushMs: number;
    runtimeBatchMs: number;
    outputPostMs: number;
    cooperativeYieldMs: number;
    cooperativeYieldCount: number;
  };
}
export type DecodeMessage =
  | { type: 'done'; decoder: DecoderId; stats: DecodeStats; result: DecodeResultSummary }
  | ({ type: 'error' } & ComponentFailure);
export interface DecodeGraphInstanceResult {
  id: string;
  decoder: DecoderId;
  stats: DecodeStats;
  result: DecodeResultSummary;
}
export type DecodeGraphDoneMessage = {
  type: 'graph-done';
  results: DecodeGraphInstanceResult[];
};
export interface DecodeProgressMessage {
  type: 'decode-progress';
  progress: number;
  frames: number;
  annotations: number;
  samples: bigint;
  memory: DecodeResultMemory;
  instances?: Record<
    string,
    {
      frames: number;
      annotations: number;
      resultBytes: number;
    }
  >;
  processedSample?: bigint;
  availableEnd?: bigint;
  availableStart?: bigint;
}
export interface DecodeQueryAnnotationsRequest {
  type: 'decode-query-annotations';
  requestId: number;
  instanceId?: string;
  start: bigint;
  end: bigint;
  maxResults: number;
}
export interface DecodeQueryAnnotationsResult {
  type: 'decode-query-annotations-result';
  requestId: number;
  annotations: Annotation[];
}
export interface DecodeReadFramesRequest {
  type: 'decode-read-frames';
  requestId: number;
  instanceId?: string;
  offset: number;
  count: number;
}
export interface DecodeReadFramesResult {
  type: 'decode-read-frames-result';
  requestId: number;
  frames: Frame[];
}
export interface DecodeReadCsvRequest {
  type: 'decode-read-csv';
  requestId: number;
  instanceId?: string;
  offset: number;
  count: number;
  sampleRate: number;
  triggerSample: bigint;
  includeHeader: boolean;
  sampleOffset?: bigint;
}
export interface DecodeReadCsvResult {
  type: 'decode-read-csv-result';
  requestId: number;
  csv: string;
}
export interface DecodeReadBinaryRequest {
  type: 'decode-read-binary';
  requestId: number;
  instanceId?: string;
  key: string;
}
export interface DecodeReadBinaryResult {
  type: 'decode-read-binary-result';
  requestId: number;
  blob: Blob | null;
}

export type PWMPosition = number | bigint;
export type WorkerDecodeMessage =
  | DecodeMessage
  | DecodeGraphDoneMessage
  | DecodeProgressMessage
  | DecodeQueryAnnotationsResult
  | DecodeReadFramesResult
  | DecodeReadCsvResult
  | DecodeReadBinaryResult
  | { type: 'decode-ack' };
export interface DecodeStartRequest {
  type: 'decode-start';
  decoder: DecoderId;
  sampleRate: number;
  length: bigint;
  channels: string[];
  gaps: GapSpan[];
  options: Record<string, OptionValue>;
  paged?: 'always' | 'auto' | 'never';
  rolling?: boolean;
  startSample?: bigint;
}
export interface DecodeGraphStartRequest {
  type: 'decode-graph-start';
  nodes: DecodeGraphNode[];
  sampleRate: number;
  length: bigint;
  channels: string[];
  gaps: GapSpan[];
  paged?: 'always' | 'auto' | 'never';
  rolling?: boolean;
  startSample?: bigint;
}
export interface DecodeSharedStartRequest {
  type: 'decode-shared-start';
  port: MessagePort;
  channelCount: number;
  bytesPerSample: 1 | 2 | 3 | 4;
  channels: Record<string, number>;
}
export interface DecodePackedReaderStartRequest {
  type: 'decode-packed-reader-start';
  port: MessagePort;
  channelCount: number;
  channels: Record<string, number>;
}
export interface DecodeWorkerReaderStartRequest {
  type: 'decode-worker-reader-start';
  port: MessagePort;
  channels: Record<string, number>;
  edgeInput?: string;
  edgeLimit: number;
}
export interface DecodeRingStartRequest {
  type: 'decode-ring-start';
  port: MessagePort;
  channels: Record<string, number>;
}
export interface DecodeChunkRequest {
  type: 'decode-chunk';
  startSample: bigint;
  sampleRate: number;
  channels: Record<string, Uint8Array>;
}
export interface DecodeGapRequest {
  type: 'decode-gap';
  startSample: bigint;
  endSample: bigint;
}
export interface DecodeEdgePart {
  startSample: bigint;
  endSample: bigint;
  initial: 0 | 1;
  edges: bigint[];
}
export interface DecodeEdgeChunkRequest {
  type: 'decode-edge-chunk';
  startSample: bigint;
  endSample: bigint;
  parts: DecodeEdgePart[];
}
export interface DecodeFinishRequest {
  type: 'decode-finish';
  length?: bigint;
}
export interface DecodeWarmupRequest {
  type: 'decode-warmup';
  decoders: readonly DecoderId[];
}
export interface DecodeResetRequest {
  type: 'decode-reset';
}
export type DecodeStreamRequest =
  | DecodeWarmupRequest
  | DecodeResetRequest
  | DecodeStartRequest
  | DecodeGraphStartRequest
  | DecodeSharedStartRequest
  | DecodePackedReaderStartRequest
  | DecodeWorkerReaderStartRequest
  | DecodeRingStartRequest
  | DecodeChunkRequest
  | DecodeGapRequest
  | DecodeEdgeChunkRequest
  | DecodeFinishRequest
  | DecodeQueryAnnotationsRequest
  | DecodeReadFramesRequest
  | DecodeReadCsvRequest
  | DecodeReadBinaryRequest;
