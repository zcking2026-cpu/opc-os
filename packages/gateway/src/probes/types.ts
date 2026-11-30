import type { CapabilitySupport, CodingRuntimeCapabilities } from '../ports/coding-runtime-port.js';

export type ProbeStatus = 'PASSED' | 'FAILED' | 'SKIPPED_NO_LIVE_AUTH';

/**
 * Empirically measured host toolchain and database versions.
 */
export interface HostEnvironmentInfo {
  readonly osPlatform: string;
  readonly osRelease: string;
  readonly osArch: string;
  readonly nodeVersion: string;
  readonly pnpmVersion: string;
  readonly dockerVersion: string;
  readonly postgresVersion: string;
  readonly pgvectorVersion: string;
  readonly sandboxImage: string;
}

/**
 * Outcome of a single sandbox security control check.
 */
export interface SandboxCheckResult {
  readonly id: string;
  readonly name: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly detail: string;
}

/**
 * Aggregated result from live Docker sandbox probe checks.
 */
export interface SandboxProbeResult {
  readonly status: 'PASSED' | 'FAILED';
  readonly image: string;
  readonly totalDurationMs: number;
  readonly checks: readonly SandboxCheckResult[];
  readonly orphanContainersRemaining: number;
}

/**
 * Outcome of the model gateway probe (offline-safe by default).
 */
export interface ModelProbeResult {
  readonly status: ProbeStatus;
  readonly provider: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly allowLiveFlagSet: boolean;
  readonly credentialsPresent: boolean;
  readonly reason: string;
  readonly durationMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly responsePreview?: string;
}

export type CodingCliAvailability = 'supported' | 'unsupported' | 'not_installed';

/**
 * Empirically probed availability and capability matrix for a coding CLI runtime.
 */
export interface CodingCliProbeEntry {
  readonly cli: 'codex' | 'claude';
  readonly availability: CodingCliAvailability;
  readonly version?: string;
  readonly executablePath?: string;
  readonly detail: string;
  readonly capabilities: CodingRuntimeCapabilities;
}

/**
 * Aggregated result from probing coding CLIs and `git worktree` support.
 */
export interface CodingCliProbeResult {
  readonly status: 'PASSED' | 'FAILED';
  readonly gitVersion: string;
  readonly gitWorktreeSupported: CapabilitySupport;
  readonly runtimes: readonly CodingCliProbeEntry[];
  readonly durationMs: number;
}

/**
 * Options controlling Phase 0 probe execution.
 */
export interface Phase0ProbeOptions {
  readonly allowLivePaidModel?: boolean;
  readonly reportPath?: string;
  readonly writeReport?: boolean;
}

/**
 * Complete empirical Phase 0 probe report bundle.
 */
export interface Phase0ProbeReport {
  readonly generatedAt: string;
  readonly host: HostEnvironmentInfo;
  readonly sandbox: SandboxProbeResult;
  readonly model: ModelProbeResult;
  readonly codingCli: CodingCliProbeResult;
  readonly reportMarkdownPath: string;
}
