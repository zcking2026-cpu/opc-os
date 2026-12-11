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
 * Per-sub-probe spend & request ledger captured by the host-side metered proxy.
 */
export interface LiveCodexSubProbeLedger {
  readonly subProbeId: string;
  readonly requestCount: number;
  readonly paidRequestCount: number;
  readonly settledPaidRequestCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly settledMicroUsd: string;
  readonly activeReservedMicroUsd: string;
  readonly worstCaseHeldMicroUsd: string;
  readonly observedOverrunMicroUsd?: string;
  readonly billingUnresolved: boolean;
  readonly abortedRequests: number;
  readonly paidReceiptConfirmedAborts: number;
  readonly cancelTriggeredPaidReceiptAborts: number;
  readonly rejectedRequests: number;
}

/**
 * Per-capability empirical evidence row from the authorized `BLK-E04` live Codex probe.
 */
export interface LiveCodexCapabilityEvidence {
  readonly capability: keyof CodingRuntimeCapabilities['lifecycle'];
  readonly classification: CapabilitySupport;
  readonly subProbeId: string;
  readonly detail: string;
}

/**
 * Full structured empirical evidence from an opt-in `OPC_PROBE_ALLOW_LIVE_CODEX=1` run.
 */
export interface LiveCodexProbeEvidence {
  readonly probeSessionId: string;
  readonly executedAt: string;
  readonly durationMs: number;
  readonly image: string;
  readonly imageDigest: string;
  readonly codexVersion: string;
  readonly model: string;
  readonly upstreamBaseUrl: string;
  readonly sessionBudgetMicroUsd: string;
  readonly subProbeBudgetMicroUsd: string;
  readonly maxRequests: number;
  readonly isolationVerified: boolean;
  readonly isolationDetail: string;
  readonly totalRequests: number;
  readonly paidRequests: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly settledMicroUsd: string;
  readonly worstCaseHeldMicroUsd: string;
  readonly observedOverrunMicroUsd?: string;
  readonly billingUnresolved: boolean;
  readonly billingUnresolvedReason?: string;
  readonly orphanContainersRemaining: number;
  readonly leakedTempDirs: number;
  readonly unresolvedCapabilities: readonly (keyof CodingRuntimeCapabilities['lifecycle'])[];
  readonly conclusiveZeroUnknown: boolean;
  readonly coreLaunchFailed?: boolean;
  readonly launchFailureDetail?: string;
  readonly subProbes: readonly LiveCodexSubProbeLedger[];
  readonly capabilitiesDetail: readonly LiveCodexCapabilityEvidence[];
}

/**
 * Empirically probed availability and capability matrix for a coding CLI runtime.
 */
export interface CodingCliProbeEntry {
  readonly cli: 'codex' | 'claude';
  readonly availability: CodingCliAvailability;
  readonly liveProbeFailed?: boolean;
  readonly version?: string;
  readonly executablePath?: string;
  readonly detail: string;
  readonly capabilities: CodingRuntimeCapabilities;
  readonly liveCodexProbe?: LiveCodexProbeEvidence;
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
  readonly allowLiveCodex?: boolean;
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
