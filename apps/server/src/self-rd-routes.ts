import {
  CANARY_GUARD_ACTIONS,
  CANARY_ROLLOUT_STATUSES,
  DIAGNOSIS_SEVERITIES,
  DIAGNOSIS_SIGNAL_SOURCES,
  EVALUATION_VERDICTS,
  RELEASE_DECISION_KINDS,
  SYSTEM_PROPOSAL_STATUSES,
} from '@opc/domain';
import {
  COST_MEASUREMENT_ROLES,
  COST_MEASUREMENT_SOURCE_KINDS,
  RESERVED_CI_INPUT_FILES,
  createSystemChangeProposal,
  executeManualSystemRollback,
  executeStagingPatchBuild,
  issueSystemReleaseDecision,
  listBuildAttestations,
  listCanaryRollouts,
  listCanaryTelemetry,
  listCostMeasurements,
  listDiagnosisFindings,
  listReleaseDecisions,
  listRollbackLogs,
  listSystemChangeProposals,
  listSystemScopeBaselines,
  recordCanaryTelemetryAndGuard,
  recordCostMeasurement,
  registerSystemScopeBaseline,
  resolveCanaryRuntimeTarget,
  runCombinedRegressionAttestation,
  runSelfDiagnosisScan,
  verifyStagingBuildAttestation,
  type CanaryRuntimeTargetResolution,
  type RunSelfDiagnosisScanInput,
  type StagingCiVerificationPort,
  type StagingCiVerificationTaskSpec,
  type StagingPatchBuildTaskSpec,
  type StagingPatchSandboxPort,
} from '@opc/evolution';
import type {
  LocalArtifactStore,
  SandboxRunnerPort,
  SandboxedCodingRuntimeAdapter,
} from '@opc/gateway';
import type { CommandBus } from '@opc/kernel';
import {
  OpcError,
  buildAttestationId,
  canaryRolloutId,
  diagnosisFindingId,
  principalId,
  systemChangeProposalId,
} from '@opc/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import {
  MICRO_USD_INPUT_SCHEMA,
  SHA256_HEX_SCHEMA,
  normalizeEmptyBody,
  parseWithZod,
  positiveIntQuerySchema,
  resolveIdempotencyKey,
  sendCommandResult,
  serializeJsonSafe,
} from './http-utils.js';

export interface RegisterSelfRdRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly codingRuntime?: SandboxedCodingRuntimeAdapter;
  readonly artifactStore?: LocalArtifactStore;
  readonly stagingPatchRunner?: StagingPatchSandboxPort;
  readonly stagingCiVerifier?: StagingCiVerificationPort;
}

const MAX_SIGNED_INT64 = (1n << 63n) - 1n;
const MAX_PG_INT32 = 2_147_483_647;
const FORBIDDEN_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_RD_INPUT_KEYS = new Set(['task.json', 'constructor', 'prototype', '__proto__']);
const FORBIDDEN_CI_INPUT_KEYS = new Set([
  ...RESERVED_CI_INPUT_FILES,
  'constructor',
  'prototype',
  '__proto__',
]);
const ALLOWED_RD_EXECUTABLES = new Set<string>(['python3', 'python', 'node', 'sh']);
const SANDBOX_IMAGE_REF_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
const SANDBOX_FORBIDDEN_SEGMENTS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const WINDOWS_RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const M7_UNSIGNED_MICRO_USD_SCHEMA = MICRO_USD_INPUT_SCHEMA.refine(
  (value) => value <= MAX_SIGNED_INT64,
  {
    message: 'Micro-USD amount exceeds signed 64-bit integer bounds',
  },
);

const M7_POSITIVE_MICRO_USD_SCHEMA = M7_UNSIGNED_MICRO_USD_SCHEMA.refine((value) => value > 0n, {
  message: 'Micro-USD amount must be positive',
});

const CASE_INSENSITIVE_SHA256_HEX_SCHEMA = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, 'Digest must be a 64-character hex SHA-256');

const SAFE_PLAIN_RECORD_SCHEMA = z.record(z.unknown()).superRefine((obj, ctx) => {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_MAP_KEYS.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Forbidden reserved key '${key}'`,
      });
    }
  }
});

const SAFE_STRING_RECORD_SCHEMA = z.record(z.string()).superRefine((obj, ctx) => {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_MAP_KEYS.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Forbidden reserved key '${key}'`,
      });
    }
  }
});

function getSandboxRelativePathIssue(relPath: string): string | null {
  if (relPath.length === 0) {
    return 'Empty sandbox path is not allowed';
  }
  if (relPath.includes('\0')) {
    return 'Null byte in sandbox path is not allowed';
  }
  if (relPath.includes('\\')) {
    return 'Backslashes are not allowed in sandbox path';
  }
  if (relPath.includes(':')) {
    return 'Colons are not allowed in sandbox path';
  }
  if (relPath.startsWith('/')) {
    return 'Absolute paths are not allowed in sandbox path';
  }
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || SANDBOX_FORBIDDEN_SEGMENTS.has(segment)) {
      return `Unsafe path segment '${segment}' in sandbox path`;
    }
    if (/[. ]$/.test(segment)) {
      return `Trailing dot or space in segment '${segment}' is not allowed`;
    }
    const dotIndex = segment.indexOf('.');
    const baseName = dotIndex === -1 ? segment : segment.slice(0, dotIndex);
    if (WINDOWS_RESERVED_DEVICE_NAMES.test(baseName)) {
      return `Reserved DOS device name '${segment}' is not allowed`;
    }
  }
  return null;
}

const SAFE_SANDBOX_RELATIVE_PATH_SCHEMA = z
  .string()
  .min(1)
  .max(256)
  .superRefine((relPath, ctx) => {
    const issue = getSandboxRelativePathIssue(relPath);
    if (issue !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: issue,
      });
    }
  });

function buildSafeInputFilesSchema(reservedKeys: ReadonlySet<string>) {
  return z.record(z.string()).superRefine((files, ctx) => {
    const keys = Object.getOwnPropertyNames(files);
    if (keys.length > 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'inputFiles must contain at most 32 entries',
      });
      return;
    }
    let totalBytes = 0;
    for (const key of keys) {
      const normalized = key.replaceAll('\\', '/').replace(/^(?:\.\/|\/)+/, '').toLowerCase();
      const segments = normalized.split('/');
      if (
        reservedKeys.has(normalized) ||
        segments.some((seg) => reservedKeys.has(seg) || FORBIDDEN_MAP_KEYS.has(seg))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `inputFiles contains reserved key '${key}'`,
        });
        return;
      }
      if (key.length === 0 || key.length > 256) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'inputFiles key must be between 1 and 256 characters',
        });
        return;
      }
      const pathIssue = getSandboxRelativePathIssue(key);
      if (pathIssue !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `inputFiles key '${key}' is invalid: ${pathIssue}`,
        });
        return;
      }
      totalBytes += Buffer.byteLength(files[key] ?? '', 'utf8');
      if (totalBytes > 524_288) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'inputFiles total byte size must not exceed 524288 bytes',
        });
        return;
      }
    }
  });
}

const RD_INPUT_FILES_SCHEMA = buildSafeInputFilesSchema(FORBIDDEN_RD_INPUT_KEYS);
const CI_INPUT_FILES_SCHEMA = buildSafeInputFilesSchema(FORBIDDEN_CI_INPUT_KEYS);

const PROPOSAL_ID_PARAM_SCHEMA = z.object({ proposalId: z.string().uuid() }).strict();
const ROLLOUT_ID_PARAM_SCHEMA = z.object({ rolloutId: z.string().uuid() }).strict();

// --- Self-Diagnosis & SystemChangeProposal Schemas ---

const EXTRA_DIAGNOSIS_SIGNAL_SCHEMA = z
  .object({
    signalKey: z.string().trim().min(1),
    source: z.enum(DIAGNOSIS_SIGNAL_SOURCES),
    severity: z.enum(DIAGNOSIS_SEVERITIES),
    evidenceRefs: z.array(z.string().trim()),
    measuredCostMicroUsd: M7_UNSIGNED_MICRO_USD_SCHEMA,
    latencyP95Ms: z.number().int().min(0).max(MAX_PG_INT32),
    occurrenceCount: z.number().int().min(-MAX_PG_INT32).max(MAX_PG_INT32),
    summary: z.string().trim().min(1),
    reusableCapabilitySlugs: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();

const RUN_SELF_DIAGNOSIS_BODY_SCHEMA = z
  .object({
    lookbackHours: z.number().int().min(1).max(8760).optional(),
    sloErrorBudgetThresholdBps: z.number().int().min(-10_000).max(10_000).optional(),
    minRepetitionCount: z.number().int().min(1).max(MAX_PG_INT32).optional(),
    costAnomalyThresholdMicroUsd: M7_UNSIGNED_MICRO_USD_SCHEMA.optional(),
    extraSignals: z.array(EXTRA_DIAGNOSIS_SIGNAL_SCHEMA).max(100).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_FINDINGS_QUERY_SCHEMA = z
  .object({
    signalSource: z.enum(DIAGNOSIS_SIGNAL_SOURCES).optional(),
    severity: z.enum(DIAGNOSIS_SEVERITIES).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const ROLLBACK_PLAN_SCHEMA = z
  .object({
    previousReleaseRef: z.string().trim().min(1),
    dataMigrationCompatible: z.boolean(),
    reconcileNotes: z.string().optional(),
  })
  .strict();

const REGISTER_SYSTEM_SCOPE_BASELINE_BODY_SCHEMA = z
  .object({
    scopeRef: z.string().trim().min(1),
    baselineHash: SHA256_HEX_SCHEMA,
    activeReleaseRef: z.string().trim().min(1),
    artifactRef: z.string().trim().min(1).nullable().optional(),
    artifactSha256: SHA256_HEX_SCHEMA.nullable().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_SYSTEM_SCOPE_BASELINES_QUERY_SCHEMA = z
  .object({
    scopeRef: z.string().trim().min(1).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const CREATE_SYSTEM_PROPOSAL_BODY_SCHEMA = z
  .object({
    findingId: z.string().uuid(),
    title: z.string().trim().min(1),
    baseRelease: z.string().trim().min(1),
    baselineHash: SHA256_HEX_SCHEMA.optional(),
    scopeRef: z.string().trim().min(1),
    mutexGroup: z.string().trim().min(1).nullable().optional(),
    coupledSubsystems: z.array(z.string().trim().min(1)).optional(),
    riskLevel: z.enum(DIAGNOSIS_SEVERITIES),
    evidenceRefs: z.array(z.string()),
    targetMetrics: SAFE_PLAIN_RECORD_SCHEMA,
    costCapMicroUsd: M7_POSITIVE_MICRO_USD_SCHEMA,
    trafficCapBps: z.number().int().min(1).max(10_000),
    rollbackPlan: ROLLBACK_PLAN_SCHEMA,
    proposerPrincipalId: z.string().uuid(),
    implementerPrincipalId: z.string().uuid(),
    lineageTargetRefs: z.array(z.string().trim().min(1)).optional(),
    maxLineageNodes: z.number().int().positive().max(4096).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_SYSTEM_PROPOSALS_QUERY_SCHEMA = z
  .object({
    findingId: z.string().uuid().optional(),
    status: z.enum(SYSTEM_PROPOSAL_STATUSES).optional(),
    mutexGroup: z.string().trim().min(1).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

// --- Isolated Staging Build & Independent CI Verification Schemas ---

const SAFE_COMMAND_ARRAY_SCHEMA = z
  .array(z.string().min(1))
  .min(1)
  .max(32)
  .refine((cmd) => ALLOWED_RD_EXECUTABLES.has(cmd[0] ?? ''), {
    message: 'command executable must be one of python3, python, node, sh',
  });

const STAGING_TASK_SPEC_SCHEMA = z
  .object({
    taskId: z.string().trim().min(1).optional(),
    workspacePath: z.string().trim().min(1).optional(),
    prompt: z.string().optional(),
    image: z
      .string()
      .trim()
      .min(1)
      .regex(SANDBOX_IMAGE_REF_REGEX, 'Invalid sandbox image reference')
      .optional(),
    command: SAFE_COMMAND_ARRAY_SCHEMA.optional(),
    inputFiles: RD_INPUT_FILES_SCHEMA.optional(),
    outputFilePaths: z.array(SAFE_SANDBOX_RELATIVE_PATH_SCHEMA).max(32).optional(),
    env: SAFE_STRING_RECORD_SCHEMA.optional(),
    metadata: SAFE_STRING_RECORD_SCHEMA.optional(),
    timeoutMs: z.number().int().positive().max(300_000).optional(),
    memoryMb: z.number().int().min(16).max(16_384).optional(),
    cpus: z.number().finite().positive().max(64).optional(),
    pidsLimit: z.number().int().min(1).max(4_096).optional(),
    sourceOutputPath: SAFE_SANDBOX_RELATIVE_PATH_SCHEMA.optional(),
    dependenciesLockPath: SAFE_SANDBOX_RELATIVE_PATH_SCHEMA.optional(),
  })
  .strict();

const EXECUTE_STAGING_BUILD_BODY_SCHEMA = z
  .object({
    clientRequestKey: z.string().trim().min(1),
    stagingTask: STAGING_TASK_SPEC_SCHEMA.optional(),
    selfReportedDomains: z.array(z.string().trim().min(1)).optional(),
    extraTouchedPaths: z.array(z.string().trim().min(1)).optional(),
    lineageTargetRefs: z.array(z.string().trim().min(1)).optional(),
    dependenciesLockDigest: SHA256_HEX_SCHEMA.optional(),
    combinedRegressionAttestationId: z.string().uuid().optional(),
    rdCostMicroUsd: M7_UNSIGNED_MICRO_USD_SCHEMA.optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const CI_VERIFICATION_TASK_SPEC_SCHEMA = z
  .object({
    image: z
      .string()
      .trim()
      .min(1)
      .regex(SANDBOX_IMAGE_REF_REGEX, 'Invalid sandbox image reference')
      .optional(),
    inputFiles: CI_INPUT_FILES_SCHEMA.optional(),
    outputFilePaths: z.array(SAFE_SANDBOX_RELATIVE_PATH_SCHEMA).max(32).optional(),
    env: SAFE_STRING_RECORD_SCHEMA.optional(),
    timeoutMs: z.number().int().positive().max(300_000).optional(),
    sourceContent: z.string().optional(),
    minRequiredSamples: z.number().int().positive().max(100_000).optional(),
  })
  .strict();

const VERIFY_BUILD_ATTESTATION_BODY_SCHEMA = z
  .object({
    unifiedDiff: z.string().min(1),
    sourceDigest: SHA256_HEX_SCHEMA,
    dependenciesLockDigest: SHA256_HEX_SCHEMA,
    sandboxImageDigest: z.string().trim().min(1),
    rdCostMicroUsd: M7_UNSIGNED_MICRO_USD_SCHEMA,
    ciCostMicroUsd: M7_UNSIGNED_MICRO_USD_SCHEMA,
    ciVerification: CI_VERIFICATION_TASK_SPEC_SCHEMA.optional(),
    combinedRegressionAttestationId: z.string().uuid().optional(),
    minRequiredSamples: z.number().int().positive().max(100_000).optional(),
    extraTouchedPaths: z.array(z.string().trim().min(1)).optional(),
    lineageTargetRefs: z.array(z.string().trim().min(1)).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const RUN_COMBINED_REGRESSION_BODY_SCHEMA = z
  .object({
    mutexGroup: z.string().trim().min(1),
    proposalIds: z.array(z.string().uuid()).min(2),
    minRequiredSamples: z.number().int().positive().max(100_000).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_BUILD_ATTESTATIONS_QUERY_SCHEMA = z
  .object({
    proposalId: z.string().uuid().optional(),
    verdict: z.enum(EVALUATION_VERDICTS).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

// --- Authoritative Cost Measurements, Release Decisions, Canary Rollouts, Telemetry & Rollback Schemas ---

const RECORD_COST_MEASUREMENT_BODY_SCHEMA = z
  .object({
    role: z.enum(COST_MEASUREMENT_ROLES),
    scopeRef: z.string().trim().min(1),
    targetHash: CASE_INSENSITIVE_SHA256_HEX_SCHEMA,
    proposalId: z.string().uuid().optional(),
    workloadUnitKey: z.string().trim().min(1),
    sampleSize: z.number().int().min(1).max(MAX_PG_INT32),
    observationWindowSeconds: z.number().int().min(1).max(MAX_PG_INT32),
    sourceKind: z.enum(COST_MEASUREMENT_SOURCE_KINDS),
    directExecutionMicroUsd: M7_UNSIGNED_MICRO_USD_SCHEMA.optional(),
    maintenanceMicroUsd: M7_UNSIGNED_MICRO_USD_SCHEMA,
    humanMinutes: z.number().int().min(0).max(MAX_PG_INT32),
    humanMinutesCostMicroUsd: M7_UNSIGNED_MICRO_USD_SCHEMA,
    usageEntryIds: z.array(z.string().uuid()).optional(),
    sloSnapshotIds: z.array(z.string().uuid()).optional(),
    experimentOutcomeIds: z.array(z.string().uuid()).optional(),
    experimentId: z.string().uuid().optional(),
    variantId: z.string().uuid().optional(),
    evidenceRefs: z.array(z.string().trim().min(1)).min(1),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_COST_MEASUREMENTS_QUERY_SCHEMA = z
  .object({
    scopeRef: z.string().trim().min(1).optional(),
    role: z.enum(COST_MEASUREMENT_ROLES).optional(),
    targetHash: CASE_INSENSITIVE_SHA256_HEX_SCHEMA.optional(),
    proposalId: z.string().uuid().optional(),
    workloadUnitKey: z.string().trim().min(1).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const ROLLOUT_POLICY_INPUT_SCHEMA = z
  .object({
    initialTrafficBps: z.number().int().min(0).max(10_000).optional(),
    maxStepBps: z.number().int().min(1).max(10_000).optional(),
    minObservationSamples: z.number().int().positive().optional(),
    autoRollbackOnSloBreach: z.boolean().optional(),
  })
  .strict();

const ISSUE_RELEASE_DECISION_BODY_SCHEMA = z
  .object({
    attestationId: z.string().uuid(),
    decision: z.enum(RELEASE_DECISION_KINDS),
    currentBaselineHash: CASE_INSENSITIVE_SHA256_HEX_SCHEMA.optional(),
    expiresAtIso: z.string().trim().min(1),
    initialTrafficBps: z.number().int().min(0).max(10_000).optional(),
    rolloutPolicy: ROLLOUT_POLICY_INPUT_SCHEMA,
    baselineMeasurementId: z.string().uuid().optional(),
    candidateMeasurementId: z.string().uuid().optional(),
    qualityNonInferior: z.boolean(),
    securityGatesPassed: z.boolean(),
    minRequiredSamples: z.number().int().positive().optional(),
    combinedRegressionAttestationId: z.string().uuid().optional(),
    attestationRevoked: z.boolean().optional(),
    reason: z.string().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_RELEASE_DECISIONS_QUERY_SCHEMA = z
  .object({
    proposalId: z.string().uuid().optional(),
    decision: z.enum(RELEASE_DECISION_KINDS).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const LIST_CANARY_ROLLOUTS_QUERY_SCHEMA = z
  .object({
    proposalId: z.string().uuid().optional(),
    status: z.enum(CANARY_ROLLOUT_STATUSES).optional(),
    mutexGroup: z.string().trim().min(1).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const RECORD_CANARY_TELEMETRY_BODY_SCHEMA = z
  .object({
    requestedTrafficBps: z.number().int().min(1).max(10_000),
    sampleSize: z.number().int().min(1).max(MAX_PG_INT32),
    observedPasses: z.number().int().min(0).max(MAX_PG_INT32),
    unknownCount: z.number().int().min(0).max(MAX_PG_INT32),
    errorBudgetRemainingBps: z.number().int().min(-10_000).max(10_000),
    sloBreached: z.boolean(),
    securityAlert: z.boolean(),
    qualityRegression: z.boolean(),
    incompatibleDataMigration: z.boolean().optional(),
    incrementalCostMicroUsd: M7_UNSIGNED_MICRO_USD_SCHEMA,
    combinedRegressionAttestationId: z.string().uuid().optional(),
    reconcileRefs: z.array(z.string().trim().min(1)).optional(),
    reason: z.string().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_CANARY_TELEMETRY_QUERY_SCHEMA = z
  .object({
    rolloutId: z.string().uuid().optional(),
    actionTaken: z.enum(CANARY_GUARD_ACTIONS).optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const MANUAL_ROLLBACK_BODY_SCHEMA = z
  .object({
    reason: z.string().trim().min(1),
    reconcileRefs: z.array(z.string().trim().min(1)).optional(),
    markIrreversibleReconciled: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_ROLLBACK_LOGS_QUERY_SCHEMA = z
  .object({
    proposalId: z.string().uuid().optional(),
    rolloutId: z.string().uuid().optional(),
    limit: positiveIntQuerySchema(500).optional(),
  })
  .strict();

const CANARY_RUNTIME_ROUTE_BODY_SCHEMA = z
  .object({
    scopeRef: z.string().trim().min(1),
    routingKey: z.string().trim().min(1),
  })
  .strict();

function toStagingTaskSpec(
  raw: z.output<typeof STAGING_TASK_SPEC_SCHEMA>,
): StagingPatchBuildTaskSpec {
  return {
    ...(raw.taskId !== undefined ? { taskId: raw.taskId } : {}),
    ...(raw.workspacePath !== undefined ? { workspacePath: raw.workspacePath } : {}),
    ...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
    ...(raw.image !== undefined ? { image: raw.image } : {}),
    ...(raw.command !== undefined ? { command: raw.command } : {}),
    ...(raw.inputFiles !== undefined ? { inputFiles: raw.inputFiles } : {}),
    ...(raw.outputFilePaths !== undefined ? { outputFilePaths: raw.outputFilePaths } : {}),
    ...(raw.env !== undefined ? { env: raw.env } : {}),
    ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
    ...(raw.memoryMb !== undefined ? { memoryMb: raw.memoryMb } : {}),
    ...(raw.cpus !== undefined ? { cpus: raw.cpus } : {}),
    ...(raw.pidsLimit !== undefined ? { pidsLimit: raw.pidsLimit } : {}),
    ...(raw.sourceOutputPath !== undefined ? { sourceOutputPath: raw.sourceOutputPath } : {}),
    ...(raw.dependenciesLockPath !== undefined
      ? { dependenciesLockPath: raw.dependenciesLockPath }
      : {}),
  };
}

function toCiVerificationSpec(
  raw: z.output<typeof CI_VERIFICATION_TASK_SPEC_SCHEMA>,
): StagingCiVerificationTaskSpec {
  return {
    ...(raw.image !== undefined ? { image: raw.image } : {}),
    ...(raw.inputFiles !== undefined ? { inputFiles: raw.inputFiles } : {}),
    ...(raw.outputFilePaths !== undefined ? { outputFilePaths: raw.outputFilePaths } : {}),
    ...(raw.env !== undefined ? { env: raw.env } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
    ...(raw.sourceContent !== undefined ? { sourceContent: raw.sourceContent } : {}),
    ...(raw.minRequiredSamples !== undefined
      ? { minRequiredSamples: raw.minRequiredSamples }
      : {}),
  };
}

function toDiagnosisSignals(
  rawSignals: readonly z.output<typeof EXTRA_DIAGNOSIS_SIGNAL_SCHEMA>[],
): NonNullable<RunSelfDiagnosisScanInput['extraSignals']> {
  return rawSignals.map((sig) => ({
    signalKey: sig.signalKey,
    source: sig.source,
    severity: sig.severity,
    evidenceRefs: sig.evidenceRefs,
    measuredCostMicroUsd: sig.measuredCostMicroUsd,
    latencyP95Ms: sig.latencyP95Ms,
    occurrenceCount: sig.occurrenceCount,
    summary: sig.summary,
    ...(sig.reusableCapabilitySlugs !== undefined
      ? { reusableCapabilitySlugs: sig.reusableCapabilitySlugs }
      : {}),
  }));
}

/**
 * Registers Phase 7 M7 Controlled Self-Diagnosis, Isolated Staging/CI Build Attestation,
 * 3-Domain SoD Release Decisions, Canary Rollout Guard & Rollback endpoints (zero raw SQL).
 */
export function registerSelfRdRoutes(
  app: FastifyInstance,
  options: RegisterSelfRdRoutesOptions,
): void {
  const {
    pool,
    bus,
    sandboxRunner,
    codingRuntime,
    artifactStore,
    stagingPatchRunner,
    stagingCiVerifier,
  } = options;

  // --- Self-Diagnosis & Evidence-Backed Proposals ---

  app.post('/api/self-rd/diagnose', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      RUN_SELF_DIAGNOSIS_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'run self-diagnosis body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await runSelfDiagnosisScan(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.lookbackHours !== undefined ? { lookbackHours: body.lookbackHours } : {}),
      ...(body.sloErrorBudgetThresholdBps !== undefined
        ? { sloErrorBudgetThresholdBps: body.sloErrorBudgetThresholdBps }
        : {}),
      ...(body.minRepetitionCount !== undefined
        ? { minRepetitionCount: body.minRepetitionCount }
        : {}),
      ...(body.costAnomalyThresholdMicroUsd !== undefined
        ? { costAnomalyThresholdMicroUsd: body.costAnomalyThresholdMicroUsd }
        : {}),
      ...(body.extraSignals !== undefined
        ? { extraSignals: toDiagnosisSignals(body.extraSignals) }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/self-rd/findings', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_FINDINGS_QUERY_SCHEMA, request.query, 'list findings query');

    const execResult = await listDiagnosisFindings(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.signalSource !== undefined ? { signalSource: query.signalSource } : {}),
      ...(query.severity !== undefined ? { severity: query.severity } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ findings: execResult.result }));
  });

  // --- Authoritative Scope Baselines ---

  app.post('/api/self-rd/baselines', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_SYSTEM_SCOPE_BASELINE_BODY_SCHEMA,
      request.body,
      'register system scope baseline body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerSystemScopeBaseline(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      scopeRef: body.scopeRef,
      baselineHash: body.baselineHash,
      activeReleaseRef: body.activeReleaseRef,
      ...(body.artifactRef !== undefined ? { artifactRef: body.artifactRef } : {}),
      ...(body.artifactSha256 !== undefined ? { artifactSha256: body.artifactSha256 } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/self-rd/baselines', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_SYSTEM_SCOPE_BASELINES_QUERY_SCHEMA,
      request.query,
      'list system scope baselines query',
    );

    const execResult = await listSystemScopeBaselines(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.scopeRef !== undefined ? { scopeRef: query.scopeRef } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ baselines: execResult.result }));
  });

  app.post('/api/self-rd/proposals', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      CREATE_SYSTEM_PROPOSAL_BODY_SCHEMA,
      request.body,
      'create system change proposal body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await createSystemChangeProposal(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      findingId: diagnosisFindingId(body.findingId),
      title: body.title,
      baseRelease: body.baseRelease,
      ...(body.baselineHash !== undefined ? { baselineHash: body.baselineHash } : {}),
      scopeRef: body.scopeRef,
      ...(body.mutexGroup !== undefined ? { mutexGroup: body.mutexGroup } : {}),
      ...(body.coupledSubsystems !== undefined
        ? { coupledSubsystems: body.coupledSubsystems }
        : {}),
      riskLevel: body.riskLevel,
      evidenceRefs: body.evidenceRefs,
      targetMetrics: body.targetMetrics,
      costCapMicroUsd: body.costCapMicroUsd,
      trafficCapBps: body.trafficCapBps,
      rollbackPlan: {
        previousReleaseRef: body.rollbackPlan.previousReleaseRef,
        dataMigrationCompatible: body.rollbackPlan.dataMigrationCompatible,
        ...(body.rollbackPlan.reconcileNotes !== undefined
          ? { reconcileNotes: body.rollbackPlan.reconcileNotes }
          : {}),
      },
      proposerPrincipalId: principalId(body.proposerPrincipalId),
      implementerPrincipalId: principalId(body.implementerPrincipalId),
      ...(body.lineageTargetRefs !== undefined
        ? { lineageTargetRefs: body.lineageTargetRefs }
        : {}),
      ...(body.maxLineageNodes !== undefined ? { maxLineageNodes: body.maxLineageNodes } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/self-rd/proposals', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_SYSTEM_PROPOSALS_QUERY_SCHEMA,
      request.query,
      'list system change proposals query',
    );

    const execResult = await listSystemChangeProposals(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.findingId !== undefined
        ? { findingId: diagnosisFindingId(query.findingId) }
        : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.mutexGroup !== undefined ? { mutexGroup: query.mutexGroup } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ proposals: execResult.result }));
  });

  // --- Isolated Staging Build & Independent CI Verification ---

  app.post('/api/self-rd/proposals/:proposalId/build', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PROPOSAL_ID_PARAM_SCHEMA, request.params, 'proposalId param');
    const body = parseWithZod(
      EXECUTE_STAGING_BUILD_BODY_SCHEMA,
      request.body,
      'execute staging patch build body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    if (
      stagingPatchRunner === undefined &&
      sandboxRunner === undefined &&
      codingRuntime === undefined
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Isolated staging build runtime dependencies are not configured on this server',
      );
    }

    const execResult = await executeStagingPatchBuild(
      bus,
      {
        ...(stagingPatchRunner !== undefined ? { stagingRunner: stagingPatchRunner } : {}),
        ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
        ...(codingRuntime !== undefined ? { codingRuntime } : {}),
        ...(artifactStore !== undefined ? { artifactStore } : {}),
      },
      {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        proposalId: systemChangeProposalId(params.proposalId),
        clientRequestKey: body.clientRequestKey,
        ...(body.stagingTask !== undefined
          ? { stagingTask: toStagingTaskSpec(body.stagingTask) }
          : {}),
        ...(body.selfReportedDomains !== undefined
          ? { selfReportedDomains: body.selfReportedDomains }
          : {}),
        ...(body.extraTouchedPaths !== undefined
          ? { extraTouchedPaths: body.extraTouchedPaths }
          : {}),
        ...(body.lineageTargetRefs !== undefined
          ? { lineageTargetRefs: body.lineageTargetRefs }
          : {}),
        ...(body.dependenciesLockDigest !== undefined
          ? { dependenciesLockDigest: body.dependenciesLockDigest }
          : {}),
        ...(body.combinedRegressionAttestationId !== undefined
          ? { combinedRegressionAttestationId: body.combinedRegressionAttestationId }
          : {}),
        ...(body.rdCostMicroUsd !== undefined ? { rdCostMicroUsd: body.rdCostMicroUsd } : {}),
      },
    );

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/self-rd/proposals/:proposalId/verify', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PROPOSAL_ID_PARAM_SCHEMA, request.params, 'proposalId param');
    const body = parseWithZod(
      VERIFY_BUILD_ATTESTATION_BODY_SCHEMA,
      request.body,
      'verify staging build attestation body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    if (stagingCiVerifier === undefined && sandboxRunner === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Isolated CI verification runtime dependencies are not configured on this server',
      );
    }

    const execResult = await verifyStagingBuildAttestation(
      bus,
      {
        ...(stagingCiVerifier !== undefined ? { ciVerifier: stagingCiVerifier } : {}),
        ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
        ...(artifactStore !== undefined ? { artifactStore } : {}),
      },
      {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        proposalId: systemChangeProposalId(params.proposalId),
        unifiedDiff: body.unifiedDiff,
        sourceDigest: body.sourceDigest,
        dependenciesLockDigest: body.dependenciesLockDigest,
        sandboxImageDigest: body.sandboxImageDigest,
        rdCostMicroUsd: body.rdCostMicroUsd,
        ciCostMicroUsd: body.ciCostMicroUsd,
        ...(body.ciVerification !== undefined
          ? { ciVerification: toCiVerificationSpec(body.ciVerification) }
          : {}),
        ...(body.combinedRegressionAttestationId !== undefined
          ? { combinedRegressionAttestationId: body.combinedRegressionAttestationId }
          : {}),
        ...(body.minRequiredSamples !== undefined
          ? { minRequiredSamples: body.minRequiredSamples }
          : {}),
        ...(body.extraTouchedPaths !== undefined
          ? { extraTouchedPaths: body.extraTouchedPaths }
          : {}),
        ...(body.lineageTargetRefs !== undefined
          ? { lineageTargetRefs: body.lineageTargetRefs }
          : {}),
      },
    );

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/self-rd/attestations', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_BUILD_ATTESTATIONS_QUERY_SCHEMA,
      request.query,
      'list build attestations query',
    );

    const execResult = await listBuildAttestations(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.proposalId !== undefined
        ? { proposalId: systemChangeProposalId(query.proposalId) }
        : {}),
      ...(query.verdict !== undefined ? { verdict: query.verdict } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ attestations: execResult.result }));
  });

  app.post('/api/self-rd/combined-regressions', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      RUN_COMBINED_REGRESSION_BODY_SCHEMA,
      request.body,
      'run combined regression attestation body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    if (stagingCiVerifier === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Isolated CI verification runtime dependencies (stagingCiVerifier) are not configured on this server',
      );
    }

    const execResult = await runCombinedRegressionAttestation(bus, stagingCiVerifier, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      mutexGroup: body.mutexGroup,
      proposalIds: body.proposalIds.map((id) => systemChangeProposalId(id)),
      ...(body.minRequiredSamples !== undefined
        ? { minRequiredSamples: body.minRequiredSamples }
        : {}),
      ...(artifactStore !== undefined ? { artifactStore } : {}),
      ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  // --- Authoritative Cost Measurements, 3-Domain SoD Release Decisions, Canary Telemetry & Rollback ---

  app.post('/api/self-rd/cost-measurements', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      RECORD_COST_MEASUREMENT_BODY_SCHEMA,
      request.body,
      'record cost measurement body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordCostMeasurement(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      role: body.role,
      scopeRef: body.scopeRef,
      targetHash: body.targetHash,
      ...(body.proposalId !== undefined
        ? { proposalId: systemChangeProposalId(body.proposalId) }
        : {}),
      workloadUnitKey: body.workloadUnitKey,
      sampleSize: body.sampleSize,
      observationWindowSeconds: body.observationWindowSeconds,
      sourceKind: body.sourceKind,
      ...(body.directExecutionMicroUsd !== undefined
        ? { directExecutionMicroUsd: body.directExecutionMicroUsd }
        : {}),
      maintenanceMicroUsd: body.maintenanceMicroUsd,
      humanMinutes: body.humanMinutes,
      humanMinutesCostMicroUsd: body.humanMinutesCostMicroUsd,
      ...(body.usageEntryIds !== undefined ? { usageEntryIds: body.usageEntryIds } : {}),
      ...(body.sloSnapshotIds !== undefined ? { sloSnapshotIds: body.sloSnapshotIds } : {}),
      ...(body.experimentOutcomeIds !== undefined
        ? { experimentOutcomeIds: body.experimentOutcomeIds }
        : {}),
      ...(body.experimentId !== undefined ? { experimentId: body.experimentId } : {}),
      ...(body.variantId !== undefined ? { variantId: body.variantId } : {}),
      evidenceRefs: body.evidenceRefs,
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/self-rd/cost-measurements', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_COST_MEASUREMENTS_QUERY_SCHEMA,
      request.query,
      'list cost measurements query',
    );

    const execResult = await listCostMeasurements(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.scopeRef !== undefined ? { scopeRef: query.scopeRef } : {}),
      ...(query.role !== undefined ? { role: query.role } : {}),
      ...(query.targetHash !== undefined ? { targetHash: query.targetHash } : {}),
      ...(query.proposalId !== undefined
        ? { proposalId: systemChangeProposalId(query.proposalId) }
        : {}),
      ...(query.workloadUnitKey !== undefined ? { workloadUnitKey: query.workloadUnitKey } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ costMeasurements: execResult.result }));
  });

  app.post('/api/self-rd/proposals/:proposalId/decisions', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(PROPOSAL_ID_PARAM_SCHEMA, request.params, 'proposalId param');
    const body = parseWithZod(
      ISSUE_RELEASE_DECISION_BODY_SCHEMA,
      request.body,
      'issue system release decision body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await issueSystemReleaseDecision(
      bus,
      {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        proposalId: systemChangeProposalId(params.proposalId),
        attestationId: buildAttestationId(body.attestationId),
        decision: body.decision,
        ...(body.currentBaselineHash !== undefined
          ? { currentBaselineHash: body.currentBaselineHash }
          : {}),
        expiresAtIso: body.expiresAtIso,
        ...(body.initialTrafficBps !== undefined
          ? { initialTrafficBps: body.initialTrafficBps }
          : {}),
        rolloutPolicy: {
          ...(body.rolloutPolicy.initialTrafficBps !== undefined
            ? { initialTrafficBps: body.rolloutPolicy.initialTrafficBps }
            : {}),
          ...(body.rolloutPolicy.maxStepBps !== undefined
            ? { maxStepBps: body.rolloutPolicy.maxStepBps }
            : {}),
          ...(body.rolloutPolicy.minObservationSamples !== undefined
            ? { minObservationSamples: body.rolloutPolicy.minObservationSamples }
            : {}),
          ...(body.rolloutPolicy.autoRollbackOnSloBreach !== undefined
            ? { autoRollbackOnSloBreach: body.rolloutPolicy.autoRollbackOnSloBreach }
            : {}),
        },
        ...(body.baselineMeasurementId !== undefined
          ? { baselineMeasurementId: body.baselineMeasurementId }
          : {}),
        ...(body.candidateMeasurementId !== undefined
          ? { candidateMeasurementId: body.candidateMeasurementId }
          : {}),
        qualityNonInferior: body.qualityNonInferior,
        securityGatesPassed: body.securityGatesPassed,
        ...(body.minRequiredSamples !== undefined
          ? { minRequiredSamples: body.minRequiredSamples }
          : {}),
        ...(body.combinedRegressionAttestationId !== undefined
          ? { combinedRegressionAttestationId: body.combinedRegressionAttestationId }
          : {}),
        ...(body.attestationRevoked !== undefined
          ? { attestationRevoked: body.attestationRevoked }
          : {}),
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
      },
      artifactStore !== undefined ? { artifactStore } : undefined,
    );

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/self-rd/decisions', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_RELEASE_DECISIONS_QUERY_SCHEMA,
      request.query,
      'list release decisions query',
    );

    const execResult = await listReleaseDecisions(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.proposalId !== undefined
        ? { proposalId: systemChangeProposalId(query.proposalId) }
        : {}),
      ...(query.decision !== undefined ? { decision: query.decision } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ decisions: execResult.result }));
  });

  app.get('/api/self-rd/rollouts', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_CANARY_ROLLOUTS_QUERY_SCHEMA,
      request.query,
      'list canary rollouts query',
    );

    const execResult = await listCanaryRollouts(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.proposalId !== undefined
        ? { proposalId: systemChangeProposalId(query.proposalId) }
        : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.mutexGroup !== undefined ? { mutexGroup: query.mutexGroup } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ rollouts: execResult.result }));
  });

  app.post('/api/self-rd/rollouts/:rolloutId/telemetry', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(ROLLOUT_ID_PARAM_SCHEMA, request.params, 'rolloutId param');
    const body = parseWithZod(
      RECORD_CANARY_TELEMETRY_BODY_SCHEMA,
      request.body,
      'record canary telemetry body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recordCanaryTelemetryAndGuard(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      rolloutId: canaryRolloutId(params.rolloutId),
      requestedTrafficBps: body.requestedTrafficBps,
      sampleSize: body.sampleSize,
      observedPasses: body.observedPasses,
      unknownCount: body.unknownCount,
      errorBudgetRemainingBps: body.errorBudgetRemainingBps,
      sloBreached: body.sloBreached,
      securityAlert: body.securityAlert,
      qualityRegression: body.qualityRegression,
      ...(body.incompatibleDataMigration !== undefined
        ? { incompatibleDataMigration: body.incompatibleDataMigration }
        : {}),
      incrementalCostMicroUsd: body.incrementalCostMicroUsd,
      ...(body.combinedRegressionAttestationId !== undefined
        ? { combinedRegressionAttestationId: body.combinedRegressionAttestationId }
        : {}),
      ...(body.reconcileRefs !== undefined ? { reconcileRefs: body.reconcileRefs } : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/self-rd/telemetry', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_CANARY_TELEMETRY_QUERY_SCHEMA,
      request.query,
      'list canary telemetry query',
    );

    const execResult = await listCanaryTelemetry(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.rolloutId !== undefined
        ? { rolloutId: canaryRolloutId(query.rolloutId) }
        : {}),
      ...(query.actionTaken !== undefined ? { actionTaken: query.actionTaken } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ observations: execResult.result }));
  });

  app.post('/api/self-rd/rollouts/:rolloutId/rollback', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(ROLLOUT_ID_PARAM_SCHEMA, request.params, 'rolloutId param');
    const body = parseWithZod(
      MANUAL_ROLLBACK_BODY_SCHEMA,
      request.body,
      'execute manual system rollback body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await executeManualSystemRollback(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      rolloutId: canaryRolloutId(params.rolloutId),
      reason: body.reason,
      ...(body.reconcileRefs !== undefined ? { reconcileRefs: body.reconcileRefs } : {}),
      ...(body.markIrreversibleReconciled !== undefined
        ? { markIrreversibleReconciled: body.markIrreversibleReconciled }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.get('/api/self-rd/rollbacks', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_ROLLBACK_LOGS_QUERY_SCHEMA,
      request.query,
      'list rollback logs query',
    );

    const execResult = await listRollbackLogs(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.proposalId !== undefined
        ? { proposalId: systemChangeProposalId(query.proposalId) }
        : {}),
      ...(query.rolloutId !== undefined
        ? { rolloutId: canaryRolloutId(query.rolloutId) }
        : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    return await reply.code(200).send(serializeJsonSafe({ rollbacks: execResult.result }));
  });

  // --- Canary Runtime Routing Inspection / Dispatch ---

  app.post('/api/self-rd/runtime/route', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      CANARY_RUNTIME_ROUTE_BODY_SCHEMA,
      request.body,
      'canary runtime route body',
    );

    const execResult = await bus.execute<CanaryRuntimeTargetResolution>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: {
        view: 'CanaryRuntimeRoute',
        scopeRef: body.scopeRef,
        routingKey: body.routingKey,
      },
      handler: async (tx) => {
        const resolution = await resolveCanaryRuntimeTarget(
          tx.client,
          tx.companyId,
          body.scopeRef,
          body.routingKey,
        );
        return {
          result: resolution,
          targetType: 'canary_rollout_state',
          targetId: resolution.rolloutId ?? resolution.scopeRef,
          auditSummary: `Resolved canary runtime target '${resolution.selectedTarget}' for scope '${resolution.scopeRef}'`,
        };
      },
    });

    return await reply.code(200).send(serializeJsonSafe(execResult.result));
  });
}
