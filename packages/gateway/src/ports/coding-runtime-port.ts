import type { MicroUsd } from '@opc/shared';

/**
 * Explicit capability support level; runtimes must never assume unsupported operations.
 */
export type CapabilitySupport = 'supported' | 'unsupported' | 'unknown';

/**
 * Per-operation lifecycle support matrix for a coding agent runtime.
 */
export interface CodingRuntimeLifecycleCapabilities {
  readonly start: CapabilitySupport;
  readonly status: CapabilitySupport;
  readonly events: CapabilitySupport;
  readonly checkpoint: CapabilitySupport;
  readonly resume: CapabilitySupport;
  readonly cancel: CapabilitySupport;
  readonly artifacts: CapabilitySupport;
  readonly usage: CapabilitySupport;
  readonly health: CapabilitySupport;
  readonly cleanup: CapabilitySupport;
}

/**
 * Static capability declaration returned by `CodingRuntimePort.describe()`.
 */
export interface CodingRuntimeCapabilities {
  readonly runtimeId: string;
  readonly runtimeVersion?: string;
  readonly lifecycle: CodingRuntimeLifecycleCapabilities;
}

export type CodingTaskStatus = 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'unknown';

/**
 * File artifact produced or modified by a coding runtime task.
 */
export interface CodingTaskArtifact {
  readonly path: string;
  readonly sha256?: string;
  readonly sizeBytes?: number;
}

/**
 * Resource and token usage reported by a coding runtime task.
 */
export interface CodingTaskUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costMicroUsd?: MicroUsd;
  readonly durationMs: number;
}

/**
 * Serializable task request dispatched to an external coding runtime adapter.
 */
export interface CodingTaskRequest {
  readonly taskId: string;
  readonly workspacePath: string;
  readonly prompt: string;
  readonly timeoutMs?: number;
  readonly checkpointId?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly metadata?: Readonly<Record<string, string>>;
}

/**
 * Outcome envelope returned by `CodingRuntimePort.runTask`.
 */
export interface CodingTaskResult {
  readonly taskId: string;
  readonly status: CodingTaskStatus;
  readonly summary: string;
  readonly exitCode: number | null;
  readonly artifacts: readonly CodingTaskArtifact[];
  readonly usage: CodingTaskUsage;
  readonly checkpointId?: string;
}

/**
 * Hexagonal port contract for external coding agent runtimes.
 */
export interface CodingRuntimePort {
  describe(): CodingRuntimeCapabilities;
  runTask(req: CodingTaskRequest, signal?: AbortSignal): Promise<CodingTaskResult>;
}
