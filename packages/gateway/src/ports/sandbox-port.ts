export type SandboxNetworkMode = 'none' | 'restricted';

/**
 * Isolated container/process execution request for `SandboxRunnerPort`.
 */
export interface SandboxRunRequest {
  readonly runId: string;
  readonly image?: string;
  readonly command: readonly string[];
  readonly inputFiles?: Readonly<Record<string, string | Uint8Array>>;
  readonly outputFilePaths?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly networkMode: SandboxNetworkMode;
  readonly timeoutMs: number;
  readonly memoryMb?: number;
  readonly cpus?: number;
  readonly pidsLimit?: number;
  readonly signal?: AbortSignal;
}

/**
 * Captured execution outcome from a sandbox run.
 */
export interface SandboxRunResult {
  readonly runId: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly outputs: Readonly<Record<string, string>>;
}

/**
 * Hexagonal port contract for isolated sandbox execution (e.g. Docker).
 */
export interface SandboxRunnerPort {
  run(req: SandboxRunRequest): Promise<SandboxRunResult>;
}
