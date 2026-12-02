import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOpcServer, getOpcServerBackgroundRuntime } from '../../apps/server/src/app.js';
import { createProductionServerDepsFromEnv } from '../../apps/server/src/index.js';
import {
  CanaryRuntimeRouter,
  DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
  assertCanaryWorkerEpochActiveInTx,
  createDockerStagingCiVerifier,
  createDockerStagingPatchRunner,
  createSystemChangeProposal,
  executeManualSystemRollback,
  executeStagingPatchBuild,
  issueSystemReleaseDecision,
  listReleaseDecisions,
  listSystemScopeBaselines,
  recordCanaryTelemetryAndGuard,
  recordCostMeasurement,
  registerSystemScopeBaseline,
  resolveCanaryRuntimeTarget,
  runCombinedRegressionAttestation,
  runSelfDiagnosisScan,
  verifyStagingBuildAttestation,
  type CanaryRuntimeTargetResolution,
  type StagingCiVerificationPort,
  type StagingPatchSandboxPort,
} from '../../packages/evolution/src/index.js';
import {
  DockerSandboxRunner,
  LocalArtifactStore,
  type ModelCapabilities,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPrincipal,
  createTask,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  settleUsage,
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  captureSloObservationSnapshot,
  registerOperationWindow,
  registerTechDebtItem,
  transitionOperationWindow,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  nonNegativeMicroUsd,
  systemChangeProposalId,
  type BuildAttestationId,
  type CanaryRolloutId,
  type CompanyId,
  type EnvelopeId,
  type PrincipalId,
  type SystemChangeProposalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 16,
  maxRequests: 16,
  maxQueued: 32,
  maxWaitMs: 5_000,
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function expectOpcErrorCode(
  promise: Promise<unknown>,
  expectedCode: OpcError['code'],
): Promise<OpcError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `Expected OpcError(${expectedCode}), got ${String(caught)}`).toBeInstanceOf(
    OpcError,
  );
  const opcError = caught as OpcError;
  expect(opcError.code).toBe(expectedCode);
  return opcError;
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  options: {
    readonly method: 'GET' | 'POST';
    readonly token?: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: T }> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) {
    headers['authorization'] = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(url, {
    method: options.method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await response.json()) as T;
  return { status: response.status, json };
}

function listManagedContainersByPrefix(prefix: string): string {
  return execFileSync(
    'docker',
    ['ps', '-a', '--filter', 'label=opc.managed=true', '--filter', `name=${prefix}`, '--format', '{{.Names}}'],
    { encoding: 'utf8' },
  ).trim();
}

function makeFastStagingRunner(
  scopeRef: string,
  baselineSource: string,
  baselineHash: string,
  rdCostMicroUsd: bigint,
  variantTag = 'v1',
  candidateSourceOverride?: string,
): StagingPatchSandboxPort {
  const sourceContent =
    candidateSourceOverride ??
    [
      `// Candidate patch (${variantTag}) for ${scopeRef}`,
      'export function normalizeWhitespace(text: string): string {',
      '  return text.trim().replace(/\\s+/g, " ");',
      '}',
      '',
    ].join('\n');
  const baseLines = baselineSource.trimEnd().split('\n');
  const candLines = sourceContent.trimEnd().split('\n');
  const matchesSourceHash = sha256Hex(baselineSource) === baselineHash;
  const unifiedDiff = matchesSourceHash
    ? [
        `diff --git a/${scopeRef} b/${scopeRef}`,
        `--- a/${scopeRef}`,
        `+++ b/${scopeRef}`,
        `@@ -1,${baseLines.length} +1,${candLines.length} @@`,
        ...baseLines.map((line) => `-${line}`),
        ...candLines.map((line) => `+${line}`),
        '',
      ].join('\n')
    : [
        `diff --git a/${scopeRef} b/${scopeRef}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${scopeRef}`,
        `@@ -0,0 +1,${candLines.length} @@`,
        ...candLines.map((line) => `+${line}`),
        '',
      ].join('\n');

  return {
    resolveBaselineSource: async () => (matchesSourceHash ? baselineSource : undefined),
    runStagingBuild: async (req) => ({
      status: 'completed',
      clientRequestKey: req.clientRequestKey,
      unifiedDiff,
      sourceContent,
      sandboxImageDigest: 'sha256:batch4-test-image-digest',
      networkMode: 'none',
      prodCredsPresent: false,
      touchedPaths: [scopeRef],
      rdCostMicroUsd: nonNegativeMicroUsd(rdCostMicroUsd),
      testResult: { passed: true, networkMode: 'none', prodCredsPresent: false },
    }),
  };
}

function makeFastCiVerifier(
  baselineSource: string,
  ciCostMicroUsd: bigint,
): StagingCiVerificationPort {
  return {
    resolveBaselineSource: async () => baselineSource,
    verifyCandidateInSandbox: async (req) => ({
      sampleSize: 10,
      observedPasses: 10,
      unknownCount: 0,
      verdict: 'PASS',
      networkMode: 'none',
      prodCredsPresent: false,
      sandboxImageDigest: req.sandboxImageDigest,
      ciCostMicroUsd: nonNegativeMicroUsd(ciCostMicroUsd),
      logs: 'batch4 ci pass',
    }),
  };
}

function createSpyModelGateway(tag: string): ModelGatewayPort & {
  readonly calls: ModelInvokeRequest[];
} {
  const calls: ModelInvokeRequest[] = [];
  const capabilities: ModelCapabilities = {
    providerId: `spy-${tag}`,
    modelId: `gpt-4o-mini-${tag}`,
    supportsStreaming: true,
    supportsToolCalls: false,
    supportsJsonMode: true,
    maxContextTokens: 64_000,
    maxOutputTokens: 4_096,
  };

  return {
    calls,
    describe: () => capabilities,
    async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
      calls.push(req);
      const delta = JSON.stringify({
        type: 'complete',
        outputText: `executed-by-${tag}`,
        summary: `Completed via ${tag}`,
      });
      yield { type: 'chunk', delta, index: 0 };
      yield {
        type: 'done',
        fullText: delta,
        finishReason: 'stop',
        usage: {
          inputTokens: 16,
          outputTokens: 8,
          costMicroUsd: nonNegativeMicroUsd(100n),
        },
      };
    },
  };
}

async function seedCohortMeasuredUsage(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly envelopeId: EnvelopeId;
    readonly scopeRef: string;
    readonly targetHash: string | null;
    readonly canaryProposalId?: SystemChangeProposalId;
    readonly canaryRolloutId?: CanaryRolloutId;
    readonly canaryWorkerEpoch?: number;
    readonly totalAmountMicroUsd: bigint;
    readonly runCount: number;
    readonly keyPrefix: string;
    readonly modelName: string;
    readonly workloadUnitKey?: string;
  },
): Promise<readonly string[]> {
  const svcWorker = await createPrincipal(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-svc-worker`,
    kind: 'service',
    name: `Cohort Worker ${params.keyPrefix}`,
    permissions: ['task.create', 'task.transition', 'step.claim', 'step.result.submit', 'usage.settle'],
  });
  const workerId = svcWorker.result.principalId;
  const task = await createTask(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-task`,
    title: `Cohort ${params.keyPrefix}`,
    businessScope: params.scopeRef,
    envelopeId: params.envelopeId,
    ...(params.workloadUnitKey !== undefined
      ? { metadata: { workloadUnitKey: params.workloadUnitKey } }
      : {}),
    steps: Array.from({ length: params.runCount }, (_, i) => ({
      stepKey: `s-${i}`,
      title: `Cohort step ${i}`,
      capabilityRef: params.scopeRef,
      assignedPrincipalId: workerId,
    })),
  });
  await transitionTask(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-ready`,
    taskId: task.result.taskId,
    targetStatus: 'READY',
    expectedVersion: 1,
  });

  const perRun = params.totalAmountMicroUsd / BigInt(params.runCount);
  const remainder = params.totalAmountMicroUsd % BigInt(params.runCount);
  const usageIds: string[] = [];
  for (let i = 0; i < params.runCount; i += 1) {
    const step = task.result.steps[i]!;
    const amount = i === 0 ? perRun + remainder : perRun;
    const claimed = await claimStep(bus, {
      companyId: params.companyId,
      actorPrincipalId: workerId,
      idempotencyKey: `${params.keyPrefix}-claim-${i}`,
      stepId: step.stepId,
      ...(params.targetHash !== null ? { executedReleaseHash: params.targetHash } : {}),
      ...(params.canaryProposalId !== undefined
        ? { canaryProposalId: params.canaryProposalId }
        : {}),
      ...(params.canaryRolloutId !== undefined
        ? {
            canaryRolloutId: params.canaryRolloutId,
            canaryWorkerEpoch: params.canaryWorkerEpoch ?? 1,
          }
        : {}),
    });
    const settled = await settleUsage(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.actorPrincipalId,
      idempotencyKey: `${params.keyPrefix}-settle-${i}`,
      envelopeId: params.envelopeId,
      providerAccount: 'openai:main',
      billLine: `${params.keyPrefix}-bill-${i}`,
      amountMicroUsd: nonNegativeMicroUsd(amount),
      modelName: params.modelName,
      taskId: task.result.taskId,
      stepId: step.stepId,
      runId: claimed.result.runId,
      principalId: workerId,
      businessScope: params.scopeRef,
      ...(params.targetHash !== null ? { executedReleaseHash: params.targetHash } : {}),
      metadata: {
        runId: claimed.result.runId,
        ...(params.workloadUnitKey !== undefined
          ? { workloadUnitKey: params.workloadUnitKey }
          : {}),
      },
    });
    await submitStepOutcome(bus, {
      kind: 'submit_result',
      companyId: params.companyId,
      actorPrincipalId: workerId,
      taskId: task.result.taskId,
      stepId: step.stepId,
      runId: claimed.result.runId,
      leaseId: claimed.result.leaseId,
      fencingEpoch: claimed.result.fencingEpoch,
      idempotencyKey: `${params.keyPrefix}-submit-${i}`,
      output: { ok: true },
    });
    usageIds.push(settled.result.usageEntryId);
  }
  return usageIds;
}

async function seedFindingAndProposalBuildVerify(
  pool: TestPool,
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly founderPrincipalId: PrincipalId;
    readonly proposerPrincipalId: PrincipalId;
    readonly implementerPrincipalId: PrincipalId;
    readonly verifierPrincipalId: PrincipalId;
    readonly artifactStore: LocalArtifactStore;
    readonly scopeRef: string;
    readonly baselineHash: string;
    readonly baselineSource: string;
    readonly keyPrefix: string;
    readonly registerBaseline?: boolean;
    readonly mutexGroup?: string | null;
    readonly dataMigrationCompatible?: boolean;
    readonly trafficCapBps?: number;
    readonly rdCostMicroUsd?: bigint;
    readonly ciCostMicroUsd?: bigint;
    readonly variantTag?: string;
    readonly candidateSourceOverride?: string;
    readonly baselineDirectMicroUsd?: bigint;
    readonly candidateDirectMicroUsd?: bigint;
    readonly candidateMaintenanceMicroUsd?: bigint;
    readonly workloadUnitKey?: string;
    readonly sampleSize?: number;
  },
): Promise<{
  readonly proposalId: SystemChangeProposalId;
  readonly attestationId: BuildAttestationId;
  readonly candidateHash: string;
  readonly candidateArtifactRef: string;
  readonly candidateArtifactSha256: string;
  readonly baselineMeasurementId: string;
  readonly candidateMeasurementId: string;
  readonly sourceContent: string;
  readonly envelopeId: EnvelopeId;
}> {
  if (params.registerBaseline !== false) {
    const baseArt = await params.artifactStore.writeContent({
      companyId: params.companyId,
      logicalId: `baselines/${params.keyPrefix}/v1.0.0.ts`,
      bytes: params.baselineSource,
    });
    await registerSystemScopeBaseline(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.founderPrincipalId,
      idempotencyKey: `${params.keyPrefix}-baseline`,
      scopeRef: params.scopeRef,
      baselineHash: params.baselineHash,
      activeReleaseRef: 'v1.0.0',
      artifactRef: baseArt.storageRef,
      artifactSha256: baseArt.contentHash,
    });
  }

  await registerTechDebtItem(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-debt`,
    assetRef: params.scopeRef,
    assetKind: 'MODULE',
    criticality: 'CRITICAL_GUARD',
    ownerPrincipalId: params.founderPrincipalId,
    purpose: `Batch 4 upkeep hotspot on ${params.scopeRef}`,
    maintenanceCommitment: 'Weekly check',
    exitCriteria: 'Replace with bounded normalizer',
    upkeepCostMicroUsd: microUsd(350_000n),
  });

  const scan = await runSelfDiagnosisScan(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.proposerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-scan`,
    costAnomalyThresholdMicroUsd: microUsd(100_000n),
  });
  const finding =
    scan.result.findings.find((f) => f.evidenceRefs.includes(params.scopeRef)) ??
    scan.result.findings[0]!;

  const prop = await createSystemChangeProposal(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.proposerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-prop`,
    findingId: finding.findingId,
    title: `Proposal ${params.keyPrefix}`,
    baseRelease: 'v1.0.0',
    baselineHash: params.baselineHash,
    scopeRef: params.scopeRef,
    ...(params.mutexGroup !== undefined ? { mutexGroup: params.mutexGroup } : {}),
    riskLevel: 'MEDIUM',
    evidenceRefs: [...finding.evidenceRefs],
    targetMetrics: { targetP95Ms: 50 },
    costCapMicroUsd: microUsd(1_000_000n),
    trafficCapBps: params.trafficCapBps ?? 10_000,
    rollbackPlan: {
      previousReleaseRef: 'v0.9.9',
      dataMigrationCompatible: params.dataMigrationCompatible ?? true,
    },
    proposerPrincipalId: params.proposerPrincipalId,
    implementerPrincipalId: params.implementerPrincipalId,
  });

  const rdCost = params.rdCostMicroUsd ?? 25_000n;
  const ciCost = params.ciCostMicroUsd ?? 15_000n;
  const built = await executeStagingPatchBuild(
    bus,
    {
      stagingRunner: makeFastStagingRunner(
        params.scopeRef,
        params.baselineSource,
        params.baselineHash,
        rdCost,
        params.variantTag ?? params.keyPrefix,
        params.candidateSourceOverride,
      ),
      artifactStore: params.artifactStore,
    },
    {
      companyId: params.companyId,
      actorPrincipalId: params.implementerPrincipalId,
      idempotencyKey: `${params.keyPrefix}-build`,
      proposalId: prop.result.proposalId,
      clientRequestKey: `ck-${params.keyPrefix}-${randomUUID()}`,
      rdCostMicroUsd: nonNegativeMicroUsd(rdCost),
    },
  );
  const rcpt = built.result.buildReceipt!;

  const verified = await verifyStagingBuildAttestation(
    bus,
    {
      ciVerifier: makeFastCiVerifier(params.baselineSource, ciCost),
      artifactStore: params.artifactStore,
    },
    {
      companyId: params.companyId,
      actorPrincipalId: params.verifierPrincipalId,
      idempotencyKey: `${params.keyPrefix}-verify`,
      proposalId: prop.result.proposalId,
      unifiedDiff: rcpt.unifiedDiff,
      sourceDigest: rcpt.sourceDigest,
      dependenciesLockDigest: rcpt.dependenciesLockDigest,
      sandboxImageDigest: rcpt.sandboxImageDigest,
      rdCostMicroUsd: rcpt.rdCostMicroUsd,
      ciCostMicroUsd: nonNegativeMicroUsd(ciCost),
    },
  );
  expect(verified.result.attestation.verdict).toBe('PASS');
  expect(verified.result.attestation.candidateArtifactRef).not.toBeNull();
  expect(verified.result.attestation.candidateArtifactSha256).not.toBeNull();

  const candidateHash = verified.result.attestation.candidateHash;
  const accountRes = await pool.query<{ readonly id: string }>(
    'SELECT id FROM opc.budget_account WHERE company_id = $1 LIMIT 1',
    [params.companyId],
  );
  const env = await openEnvelope(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-cost-env`,
    accountId: accountRes.rows[0]!.id as never,
    label: `${params.keyPrefix}-cost-env`,
    capMicroUsd: microUsd(5_000_000n),
  });
  const sampleSize = params.sampleSize ?? 25;
  const workloadUnitKey = params.workloadUnitKey ?? `${params.keyPrefix}-workload`;
  const baseUsageIds = await seedCohortMeasuredUsage(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    envelopeId: env.result.envelopeId,
    scopeRef: params.scopeRef,
    targetHash: params.baselineHash,
    totalAmountMicroUsd: params.baselineDirectMicroUsd ?? 500_000n,
    runCount: sampleSize,
    keyPrefix: `${params.keyPrefix}-base-cohort`,
    modelName: 'baseline-model',
    workloadUnitKey,
  });
  const candUsageIds = await seedCohortMeasuredUsage(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    envelopeId: env.result.envelopeId,
    scopeRef: params.scopeRef,
    targetHash: candidateHash,
    canaryProposalId: prop.result.proposalId,
    totalAmountMicroUsd: params.candidateDirectMicroUsd ?? 40_000n,
    runCount: sampleSize,
    keyPrefix: `${params.keyPrefix}-cand-cohort`,
    modelName: 'candidate-model',
    workloadUnitKey,
  });

  const baseMeas = await recordCostMeasurement(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-meas-base`,
    role: 'BASELINE',
    scopeRef: params.scopeRef,
    targetHash: params.baselineHash,
    workloadUnitKey,
    sampleSize,
    observationWindowSeconds: 1,
    sourceKind: 'MEASURED_LEDGER',
    maintenanceMicroUsd: nonNegativeMicroUsd(0n),
    humanMinutes: 0,
    humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
    usageEntryIds: baseUsageIds,
    evidenceRefs: baseUsageIds.map((id) => `usage_entry:${id}`),
  });
  const candMeas = await recordCostMeasurement(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-meas-cand`,
    role: 'CANDIDATE',
    scopeRef: params.scopeRef,
    targetHash: candidateHash,
    proposalId: prop.result.proposalId,
    workloadUnitKey,
    sampleSize,
    observationWindowSeconds: 1,
    sourceKind: 'MEASURED_LEDGER',
    maintenanceMicroUsd: nonNegativeMicroUsd(params.candidateMaintenanceMicroUsd ?? 30_000n),
    humanMinutes: 0,
    humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
    usageEntryIds: candUsageIds,
    evidenceRefs: candUsageIds.map((id) => `usage_entry:${id}`),
  });

  return {
    proposalId: prop.result.proposalId,
    attestationId: verified.result.attestation.attestationId,
    candidateHash,
    candidateArtifactRef: verified.result.attestation.candidateArtifactRef!,
    candidateArtifactSha256: verified.result.attestation.candidateArtifactSha256!,
    baselineMeasurementId: baseMeas.result.measurementId,
    candidateMeasurementId: candMeas.result.measurementId,
    sourceContent: rcpt.sourceContent,
    envelopeId: env.result.envelopeId,
  };
}

describe('Batch 4 M7 Hardening (B4 F-003, B4 F-006, B4 F-007, B4 F-008, B4 F-010)', () => {
  it('B4 F-003 & B4 F-010: enforces registered scope baseline CAS, rejects unregistered scopes, invalidates concurrent proposals on promotion, prevents non-owner rollback clobber, skips quarantined predecessors on rollback, and halts scope when all predecessors are quarantined', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-b4-f003-store-'));
    const artifactStore = new LocalArtifactStore(tempStoreDir);
    try {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const company = await bootstrapCompany(pool, {
        companyName: 'B4 F-003 Baseline CAS Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b4-f003-boot',
      });
      const bus = new CommandBus(pool);

      const proposer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f003-prop',
        kind: 'agent',
        name: 'F003 Proposer',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });
      const implementer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f003-impl',
        kind: 'agent',
        name: 'F003 Implementer',
        permissions: ['org.request.route', 'view.query'],
      });
      const verifier = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f003-ver',
        kind: 'service',
        name: 'F003 Verifier',
        permissions: ['step.verify', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f003-app',
        kind: 'human',
        name: 'F003 Approver',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      const scopeRef = 'packages/runtime/src/context/f003-cas.ts';
      const h0Source = DEFAULT_BUILTIN_TS_BASELINE_SOURCE;
      const h0Hash = sha256Hex(h0Source);

      // Seed real finding for proposals
      await registerTechDebtItem(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f003-debt',
        assetRef: scopeRef,
        assetKind: 'MODULE',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: company.founderPrincipalId,
        purpose: 'CAS baseline test hotspot',
        maintenanceCommitment: 'Weekly check',
        exitCriteria: 'Linearize',
        upkeepCostMicroUsd: microUsd(300_000n),
      });
      const scan = await runSelfDiagnosisScan(bus, {
        companyId: company.companyId,
        actorPrincipalId: proposer.result.principalId,
        idempotencyKey: 'b4-f003-scan',
        costAnomalyThresholdMicroUsd: microUsd(100_000n),
      });
      const finding = scan.result.findings[0]!;

      // 1. Agent cannot register baseline (FORBIDDEN); unregistered scopeRef fails closed (NOT_FOUND_OR_FORBIDDEN) and NEVER auto-upserts
      await expectOpcErrorCode(
        registerSystemScopeBaseline(bus, {
          companyId: company.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f003-agent-reg',
          scopeRef,
          baselineHash: h0Hash,
          activeReleaseRef: 'v1.0.0',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: company.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f003-unreg-prop',
          findingId: finding.findingId,
          title: 'Unregistered Scope Proposal',
          baseRelease: 'v1.0.0',
          baselineHash: h0Hash,
          scopeRef,
          riskLevel: 'MEDIUM',
          evidenceRefs: [...finding.evidenceRefs],
          targetMetrics: { targetP95Ms: 50 },
          costCapMicroUsd: microUsd(500_000n),
          trafficCapBps: 5_000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      const baselinesBeforeReg = await listSystemScopeBaselines(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        scopeRef,
      });
      expect(baselinesBeforeReg.result).toHaveLength(0);

      // 2. Register H0, create two concurrent proposals P1 and P2 anchored to H0
      const h0BaseArt = await artifactStore.writeContent({
        companyId: company.companyId,
        logicalId: 'baselines/f003-cas/v1.0.0.ts',
        bytes: h0Source,
      });
      await registerSystemScopeBaseline(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f003-reg-h0',
        scopeRef,
        baselineHash: h0Hash,
        activeReleaseRef: 'v1.0.0',
        artifactRef: h0BaseArt.storageRef,
        artifactSha256: h0BaseArt.contentHash,
      });

      const p1 = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef,
        baselineHash: h0Hash,
        baselineSource: h0Source,
        registerBaseline: false,
        variantTag: 'p1-v1',
        keyPrefix: 'f003-p1',
      });
      const p2Stale = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef,
        baselineHash: h0Hash,
        baselineSource: h0Source,
        registerBaseline: false,
        variantTag: 'p2-stale',
        keyPrefix: 'f003-p2-stale',
      });

      // Promote P1: CANARY -> telemetry -> PROMOTE advances opc.system_scope_baseline to H1
      const p1Canary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p1-canary',
        proposalId: p1.proposalId,
        attestationId: p1.attestationId,
        decision: 'CANARY',
        currentBaselineHash: h0Hash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 1_000 },
        baselineMeasurementId: p1.baselineMeasurementId,
        candidateMeasurementId: p1.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p1-tel',
        rolloutId: p1Canary.result.rollout!.rolloutId,
        requestedTrafficBps: 2_000,
        sampleSize: 20,
        observedPasses: 20,
        unknownCount: 0,
        errorBudgetRemainingBps: 950,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(5_000n),
      });
      const p1Promote = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p1-promote',
        proposalId: p1.proposalId,
        attestationId: p1.attestationId,
        decision: 'PROMOTE',
        currentBaselineHash: h0Hash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 1_000 },
        baselineMeasurementId: p1.baselineMeasurementId,
        candidateMeasurementId: p1.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      expect(p1Promote.result.rollout!.status).toBe('PROMOTED');

      const h1Hash = p1.candidateHash;
      const baseAfterP1 = await listSystemScopeBaselines(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        scopeRef,
      });
      expect(baseAfterP1.result[0]).toMatchObject({
        currentBaselineHash: h1Hash,
        previousBaselineHash: h0Hash,
        activeProposalId: p1.proposalId,
        version: 2,
      });

      // 3. Stale proposal P2 (still anchored to H0) MUST fail with CONFLICT_CAS even when caller passes H0 or omits currentBaselineHash
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'f003-p2-stale-with-h0',
          proposalId: p2Stale.proposalId,
          attestationId: p2Stale.attestationId,
          decision: 'CANARY',
          currentBaselineHash: h0Hash,
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: p2Stale.baselineMeasurementId,
          candidateMeasurementId: p2Stale.candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'CONFLICT_CAS',
      );
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'f003-p2-stale-omit',
          proposalId: p2Stale.proposalId,
          attestationId: p2Stale.attestationId,
          decision: 'CANARY',
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: p2Stale.baselineMeasurementId,
          candidateMeasurementId: p2Stale.candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'CONFLICT_CAS',
      );

      // 4. Non-owner rollback guard & B4 F-010 quarantine-safe rollback: create & promote P3 anchored to H1 -> advances baseline to H2
      const p3 = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef,
        baselineHash: h1Hash,
        baselineSource: p1.sourceContent,
        registerBaseline: false,
        variantTag: 'p3-v2',
        keyPrefix: 'f003-p3',
      });
      const p3Canary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p3-canary',
        proposalId: p3.proposalId,
        attestationId: p3.attestationId,
        decision: 'CANARY',
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 1_000 },
        baselineMeasurementId: p3.baselineMeasurementId,
        candidateMeasurementId: p3.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p3-tel',
        rolloutId: p3Canary.result.rollout!.rolloutId,
        requestedTrafficBps: 2_000,
        sampleSize: 20,
        observedPasses: 20,
        unknownCount: 0,
        errorBudgetRemainingBps: 960,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(5_000n),
      });
      await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p3-promote',
        proposalId: p3.proposalId,
        attestationId: p3.attestationId,
        decision: 'PROMOTE',
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 1_000 },
        baselineMeasurementId: p3.baselineMeasurementId,
        candidateMeasurementId: p3.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });

      const h2Hash = p3.candidateHash;
      const baseAfterP3 = await listSystemScopeBaselines(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        scopeRef,
      });
      expect(baseAfterP3.result[0]).toMatchObject({
        currentBaselineHash: h2Hash,
        previousBaselineHash: h1Hash,
        activeProposalId: p3.proposalId,
        version: 3,
      });

      // Rolling back & quarantining older P1 MUST NOT clobber active H2 / P3!
      const p1Rollback = await executeManualSystemRollback(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p1-non-owner-rb',
        rolloutId: p1Canary.result.rollout!.rolloutId,
        reason: 'Delayed cleanup & quarantine of superseded P1',
      });
      expect(p1Rollback.result.rollout.status).toBe('QUARANTINED');

      const baseAfterOldRollback = await listSystemScopeBaselines(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        scopeRef,
      });
      expect(baseAfterOldRollback.result[0]).toMatchObject({
        currentBaselineHash: h2Hash,
        previousBaselineHash: h1Hash,
        activeProposalId: p3.proposalId,
        version: 3,
      });

      // B4 F-010: Rolling back current owner P3 MUST NEVER restore quarantined P1 (h1Hash);
      // instead it skips quarantined P1 and restores eligible root baseline H0!
      await executeManualSystemRollback(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p3-owner-rb',
        rolloutId: p3Canary.result.rollout!.rolloutId,
        reason: 'Rollback current active owner P3 with quarantined P1 predecessor',
      });
      const baseAfterOwnerRollback = await listSystemScopeBaselines(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        scopeRef,
      });
      expect(baseAfterOwnerRollback.result[0]).toMatchObject({
        currentBaselineHash: h0Hash,
        activeProposalId: null,
        scopeHalted: false,
        version: 4,
      });
      expect(baseAfterOwnerRollback.result[0]!.currentBaselineHash).not.toBe(h1Hash);

      const router = new CanaryRuntimeRouter(pool);
      const postP3Route = await router.resolveTarget(company.companyId, scopeRef, 'post-p3-rb');
      expect(postP3Route).toMatchObject({
        selectedTarget: 'BASELINE',
        targetHash: h0Hash,
        artifactRef: h0BaseArt.storageRef,
        artifactSha256: h0BaseArt.contentHash,
        scopeHalted: false,
        migrationHalted: false,
      });

      // 5. B4 F-010 All predecessors quarantined -> scope_halted = true, HALTED_MIGRATION,
      //    CanaryRuntimeRouter returns scopeHalted: true, targetHash: null, trafficBps: 0,
      //    and OpcServerBackgroundRuntime.tick() refuses to dispatch any step on that halted scope!
      const scopeHaltedRef = 'packages/runtime/src/context/f010-all-quarantined.ts';
      const haltRootArt = await artifactStore.writeContent({
        companyId: company.companyId,
        logicalId: 'baselines/f010-halted/root.ts',
        bytes: h0Source,
      });
      await registerSystemScopeBaseline(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f010-reg-root',
        scopeRef: scopeHaltedRef,
        baselineHash: h0Hash,
        activeReleaseRef: 'v1.0.0',
        artifactRef: haltRootArt.storageRef,
        artifactSha256: haltRootArt.contentHash,
      });

      // Promote P_root (H0 -> H_root)
      const pRoot = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: scopeHaltedRef,
        baselineHash: h0Hash,
        baselineSource: h0Source,
        registerBaseline: false,
        variantTag: 'f010-root',
        keyPrefix: 'f010-proot',
      });
      const pRootCanary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-proot-canary',
        proposalId: pRoot.proposalId,
        attestationId: pRoot.attestationId,
        decision: 'CANARY',
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 1_000 },
        baselineMeasurementId: pRoot.baselineMeasurementId,
        candidateMeasurementId: pRoot.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-proot-tel',
        rolloutId: pRootCanary.result.rollout!.rolloutId,
        requestedTrafficBps: 2_000,
        sampleSize: 20,
        observedPasses: 20,
        unknownCount: 0,
        errorBudgetRemainingBps: 950,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(2_000n),
      });
      await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-proot-promote',
        proposalId: pRoot.proposalId,
        attestationId: pRoot.attestationId,
        decision: 'PROMOTE',
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 1_000 },
        baselineMeasurementId: pRoot.baselineMeasurementId,
        candidateMeasurementId: pRoot.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });

      // Quarantine H0 on scopeHaltedRef via a failed/quarantined revert proposal P_revert whose candidateHash is bound to h0Hash
      const pRevert = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: scopeHaltedRef,
        baselineHash: pRoot.candidateHash,
        baselineSource: pRoot.sourceContent,
        candidateSourceOverride: h0Source,
        registerBaseline: false,
        variantTag: 'f010-revert',
        keyPrefix: 'f010-prevert',
      });
      const pRevertCanary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-prevert-canary',
        proposalId: pRevert.proposalId,
        attestationId: pRevert.attestationId,
        decision: 'CANARY',
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: pRevert.baselineMeasurementId,
        candidateMeasurementId: pRevert.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      const pRevertBreach = await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-prevert-breach',
        rolloutId: pRevertCanary.result.rollout!.rolloutId,
        requestedTrafficBps: 500,
        sampleSize: 10,
        observedPasses: 2,
        unknownCount: 1,
        errorBudgetRemainingBps: -100,
        sloBreached: true,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(1_000n),
      });
      expect(pRevertBreach.result.proposal.status).toBe('QUARANTINED');
      const rootFindingId = (
        await pool.query<{ readonly finding_id: string }>(
          'SELECT finding_id FROM opc.system_change_proposal WHERE company_id = $1 AND id = $2',
          [company.companyId, pRoot.proposalId],
        )
      ).rows[0]!.finding_id;
      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash, candidate_hash,
           scope_ref, coupled_subsystems_json, risk_level, evidence_refs_json,
           target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES (
           $1, $2, $3, 'Quarantined H0 root baseline', 'v0.9.0', $4, $5,
           $6, '[]'::jsonb, 'LOW', $7::jsonb,
           '{}'::jsonb, $8, true,
           1000000, 1000, '{}'::jsonb,
           $9, $10, 'QUARANTINED'
         )`,
        [
          randomUUID(),
          company.companyId,
          rootFindingId,
          sha256Hex('pre-h0'),
          h0Hash,
          scopeHaltedRef,
          JSON.stringify([`quarantine:${scopeHaltedRef}`]),
          sha256Hex('pre-h0-deps'),
          proposer.result.principalId,
          implementer.result.principalId,
        ],
      );

      // Promote P_active over H_root -> then quarantine P_root -> launch P_canary -> rollback P_active!
      const pActive = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: scopeHaltedRef,
        baselineHash: pRoot.candidateHash,
        baselineSource: pRoot.sourceContent,
        registerBaseline: false,
        variantTag: 'f010-active',
        keyPrefix: 'f010-pactive',
      });
      const pActiveCanary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-pactive-canary',
        proposalId: pActive.proposalId,
        attestationId: pActive.attestationId,
        decision: 'CANARY',
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 1_000 },
        baselineMeasurementId: pActive.baselineMeasurementId,
        candidateMeasurementId: pActive.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-pactive-tel',
        rolloutId: pActiveCanary.result.rollout!.rolloutId,
        requestedTrafficBps: 2_000,
        sampleSize: 20,
        observedPasses: 20,
        unknownCount: 0,
        errorBudgetRemainingBps: 950,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(2_000n),
      });
      await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-pactive-promote',
        proposalId: pActive.proposalId,
        attestationId: pActive.attestationId,
        decision: 'PROMOTE',
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 1_000 },
        baselineMeasurementId: pActive.baselineMeasurementId,
        candidateMeasurementId: pActive.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });

      // Quarantine older P_root (non-owner)
      await executeManualSystemRollback(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-proot-quarantine',
        rolloutId: pRootCanary.result.rollout!.rolloutId,
        reason: 'Quarantine P_root before rolling back P_active',
      });

      // Start an active canary P_live on scopeHaltedRef so we verify HALTED_MIGRATION transition on scope halt
      const pLive = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: scopeHaltedRef,
        baselineHash: pActive.candidateHash,
        baselineSource: pActive.sourceContent,
        registerBaseline: false,
        variantTag: 'f010-live',
        keyPrefix: 'f010-plive',
      });
      const pLiveCanary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-plive-canary',
        proposalId: pLive.proposalId,
        attestationId: pLive.attestationId,
        decision: 'CANARY',
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: pLive.baselineMeasurementId,
        candidateMeasurementId: pLive.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });

      // Now roll back active owner P_active -> ZERO eligible non-quarantined predecessors remain!
      await executeManualSystemRollback(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f010-pactive-owner-rb',
        rolloutId: pActiveCanary.result.rollout!.rolloutId,
        reason: 'All predecessors quarantined -> halt scope',
      });

      const haltedBaseline = await listSystemScopeBaselines(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        scopeRef: scopeHaltedRef,
      });
      expect(haltedBaseline.result[0]).toMatchObject({
        scopeHalted: true,
        activeProposalId: null,
      });

      const pLiveRolloutRow = await pool.query<{
        readonly status: string;
        readonly current_traffic_bps: number;
      }>(
        'SELECT status, current_traffic_bps FROM opc.canary_rollout_state WHERE company_id = $1 AND id = $2',
        [company.companyId, pLiveCanary.result.rollout!.rolloutId],
      );
      expect(pLiveRolloutRow.rows[0]).toEqual({
        status: 'HALTED_MIGRATION',
        current_traffic_bps: 0,
      });

      const haltedRoute = await router.resolveTarget(company.companyId, scopeHaltedRef, 'halted-k1');
      expect(haltedRoute).toMatchObject({
        scopeHalted: true,
        targetHash: null,
        artifactRef: null,
        artifactSha256: null,
        trafficBps: 0,
        migrationHalted: true,
      });

      // Verify OpcServerBackgroundRuntime.tick() refuses to dispatch any step on that halted scope
      const haltedWorker = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f010-halted-worker',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'F010 Halted Worker',
        agentLifecycle: 'ACTIVE',
        permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
      });
      const haltedGw = createSpyModelGateway('f010-halted');
      const haltedApp = createOpcServer({
        pool,
        bus,
        artifactStore,
        modelGateway: haltedGw,
        backgroundWorkers: { enabled: true, autoStart: false },
      });
      try {
        const haltedRuntime = getOpcServerBackgroundRuntime(haltedApp)!;
        const haltedEnv = await openEnvelope(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f010-halted-env',
          accountId: company.budgetAccountId,
          label: 'f010-halted-env',
          capMicroUsd: microUsd(1_000_000n),
        });
        const haltedTask = await createTask(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f010-halted-task',
          title: 'Halted Scope Step',
          businessScope: scopeHaltedRef,
          envelopeId: haltedEnv.result.envelopeId,
          steps: [
            {
              stepKey: 's1',
              title: 'Must not dispatch on halted scope',
              capabilityRef: scopeHaltedRef,
              executionTier: 'T1',
              assignedPrincipalId: haltedWorker.result.principalId,
            },
          ],
        });
        await transitionTask(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f010-halted-task-ready',
          taskId: haltedTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });

        const haltedTick = await haltedRuntime.tick();
        expect(haltedTick.executedSteps).toBe(0);
        expect(haltedGw.calls).toHaveLength(0);

        const stepAfterHaltedTick = await pool.query<{ readonly status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [company.companyId, haltedTask.result.steps[0]!.stepId],
        );
        expect(stepAfterHaltedTick.rows[0]!.status).toBe('READY');
      } finally {
        await haltedApp.close();
      }
    });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('B4 F-006: rejects raw combinedRegressionPassed booleans, enforces real Docker CI combined regression attestation across live overlapping mutex rollouts, and rejects partial/stale attestations', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-b4-f006-store-'));
    const containerPrefix = `opc-sbx-b4f006-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const stagingPatchRunner = createDockerStagingPatchRunner({
          sandboxRunner: dockerRunner,
          artifactStore,
        });
        const stagingCiVerifier = createDockerStagingCiVerifier({
          sandboxRunner: dockerRunner,
          artifactStore,
        });

        const company = await bootstrapCompany(pool, {
          companyName: 'B4 F-006 Combined Regression Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b4-f006-boot',
        });
        const proposer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f006-prop',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'F006 Proposer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
          issueApiToken: true,
        });
        const implementer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f006-impl',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'F006 Implementer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const verifier = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f006-ver',
          orgId: company.rootOrgId,
          kind: 'service',
          name: 'F006 Verifier',
          permissions: ['step.verify', 'view.query'],
          issueApiToken: true,
        });
        const approver = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f006-app',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'F006 Approver',
          permissions: ['capability.publish', 'org.request.route', 'view.query'],
          issueApiToken: true,
        });

        const app = createOpcServer({
          pool,
          bus,
          sandboxRunner: dockerRunner,
          artifactStore,
          stagingPatchRunner,
          stagingCiVerifier,
        });

        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
          const founderToken = company.founderToken!;
          const propToken = proposer.result.apiToken!;
          const implToken = implementer.result.apiToken!;
          const verToken = verifier.result.apiToken!;
          const appToken = approver.result.apiToken!;

          const mutexGroup = 'b4-f006-shared-mutex';
          const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);

          const envRes = await openEnvelope(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'b4-f006-env',
            accountId: company.budgetAccountId,
            label: 'b4-f006-env',
            capMicroUsd: microUsd(20_000_000n),
          });

          const buildViaHttp = async (idx: number) => {
            const scopeRef = `packages/runtime/src/context/f006-slot-${idx}.ts`;
            const regRes = await httpJson(`${baseUrl}/api/self-rd/baselines`, {
              method: 'POST',
              token: founderToken,
              body: {
                scopeRef,
                baselineHash,
                activeReleaseRef: 'v1.0.0',
                idempotencyKey: `f006-base-${idx}`,
              },
            });
            expect(regRes.status).toBe(201);

            await registerTechDebtItem(bus, {
              companyId: company.companyId,
              actorPrincipalId: company.founderPrincipalId,
              idempotencyKey: `f006-debt-${idx}`,
              assetRef: scopeRef,
              assetKind: 'MODULE',
              criticality: 'CRITICAL_GUARD',
              ownerPrincipalId: company.founderPrincipalId,
              purpose: `F006 slot ${idx} upkeep`,
              maintenanceCommitment: 'Weekly check',
              exitCriteria: 'Automate',
              upkeepCostMicroUsd: microUsd(300_000n),
            });

            const scanRes = await httpJson<{
              findings: Array<{ findingId: string; evidenceRefs: string[] }>;
            }>(`${baseUrl}/api/self-rd/diagnose`, {
              method: 'POST',
              token: founderToken,
              body: { costAnomalyThresholdMicroUsd: '100000', idempotencyKey: `f006-diag-${idx}` },
            });
            const finding = scanRes.json.findings.find((f) => f.evidenceRefs.includes(scopeRef))!;

            const propRes = await httpJson<{ proposalId: string }>(`${baseUrl}/api/self-rd/proposals`, {
              method: 'POST',
              token: propToken,
              body: {
                findingId: finding.findingId,
                title: `F006 Proposal ${idx}`,
                baseRelease: 'v1.0.0',
                baselineHash,
                scopeRef,
                mutexGroup,
                riskLevel: 'MEDIUM',
                evidenceRefs: finding.evidenceRefs,
                targetMetrics: { targetP95Ms: 40 },
                costCapMicroUsd: '500000',
                trafficCapBps: 5_000,
                rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
                proposerPrincipalId: proposer.result.principalId,
                implementerPrincipalId: implementer.result.principalId,
                idempotencyKey: `f006-prop-${idx}`,
              },
            });
            expect(propRes.status).toBe(201);
            const proposalId = propRes.json.proposalId;

            const buildRes = await httpJson<{
              proposal: { candidateHash: string };
              buildReceipt: {
                unifiedDiff: string;
                sourceDigest: string;
                dependenciesLockDigest: string;
                sandboxImageDigest: string;
                rdCostMicroUsd: string;
              };
            }>(`${baseUrl}/api/self-rd/proposals/${proposalId}/build`, {
              method: 'POST',
              token: implToken,
              body: {
                clientRequestKey: `ck-f006-${idx}-${randomUUID()}`,
                rdCostMicroUsd: '20000',
                idempotencyKey: `f006-build-${idx}`,
              },
            });
            expect(buildRes.status).toBe(200);
            const rcpt = buildRes.json.buildReceipt;
            const candidateHash = buildRes.json.proposal.candidateHash;

            const verRes = await httpJson<{ attestation: { attestationId: string; verdict: string } }>(
              `${baseUrl}/api/self-rd/proposals/${proposalId}/verify`,
              {
                method: 'POST',
                token: verToken,
                body: {
                  unifiedDiff: rcpt.unifiedDiff,
                  sourceDigest: rcpt.sourceDigest,
                  dependenciesLockDigest: rcpt.dependenciesLockDigest,
                  sandboxImageDigest: rcpt.sandboxImageDigest,
                  rdCostMicroUsd: rcpt.rdCostMicroUsd,
                  ciCostMicroUsd: '10000',
                  idempotencyKey: `f006-verify-${idx}`,
                },
              },
            );
            expect(verRes.status).toBe(201);
            expect(verRes.json.attestation.verdict).toBe('PASS');

            const workloadUnitKey = `f006-wl-${idx}`;
            const baseUsageIds = await seedCohortMeasuredUsage(bus, {
              companyId: company.companyId,
              actorPrincipalId: company.founderPrincipalId,
              envelopeId: envRes.result.envelopeId,
              scopeRef,
              targetHash: baselineHash,
              totalAmountMicroUsd: 400_000n,
              runCount: 20,
              keyPrefix: `f006-base-cohort-${idx}`,
              modelName: 'base',
              workloadUnitKey,
            });
            const candUsageIds = await seedCohortMeasuredUsage(bus, {
              companyId: company.companyId,
              actorPrincipalId: company.founderPrincipalId,
              envelopeId: envRes.result.envelopeId,
              scopeRef,
              targetHash: candidateHash,
              canaryProposalId: proposalId as SystemChangeProposalId,
              totalAmountMicroUsd: 30_000n,
              runCount: 20,
              keyPrefix: `f006-cand-cohort-${idx}`,
              modelName: 'cand',
              workloadUnitKey,
            });
            const bm = await httpJson<{ measurementId: string }>(
              `${baseUrl}/api/self-rd/cost-measurements`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  role: 'BASELINE',
                  scopeRef,
                  targetHash: baselineHash,
                  workloadUnitKey,
                  sampleSize: 20,
                  observationWindowSeconds: 1,
                  sourceKind: 'MEASURED_LEDGER',
                  maintenanceMicroUsd: '0',
                  humanMinutes: 0,
                  humanMinutesCostMicroUsd: '0',
                  usageEntryIds: [...baseUsageIds],
                  evidenceRefs: baseUsageIds.map((id) => `usage_entry:${id}`),
                  idempotencyKey: `f006-bm-${idx}`,
                },
              },
            );
            expect(bm.status, `bm ${idx}`).toBe(201);
            const cm = await httpJson<{ measurementId: string }>(
              `${baseUrl}/api/self-rd/cost-measurements`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  role: 'CANDIDATE',
                  scopeRef,
                  targetHash: candidateHash,
                  proposalId,
                  workloadUnitKey,
                  sampleSize: 20,
                  observationWindowSeconds: 1,
                  sourceKind: 'MEASURED_LEDGER',
                  maintenanceMicroUsd: '20000',
                  humanMinutes: 0,
                  humanMinutesCostMicroUsd: '0',
                  usageEntryIds: [...candUsageIds],
                  evidenceRefs: candUsageIds.map((id) => `usage_entry:${id}`),
                  idempotencyKey: `f006-cm-${idx}`,
                },
              },
            );
            expect(cm.status, `cm ${idx}`).toBe(201);

            return {
              proposalId,
              attestationId: verRes.json.attestation.attestationId,
              baselineMeasurementId: bm.json.measurementId,
              candidateMeasurementId: cm.json.measurementId,
              rcpt,
            };
          };

          const p1 = await buildViaHttp(1);
          const p2 = await buildViaHttp(2);
          const p3 = await buildViaHttp(3);

          // 1. Raw combinedRegressionPassed boolean is rejected by HTTP routes (400 VALIDATION_ERROR) AND service functions
          const rawBoolBuild = await httpJson(`${baseUrl}/api/self-rd/proposals/${p1.proposalId}/build`, {
            method: 'POST',
            token: implToken,
            body: {
              clientRequestKey: 'ck-raw-bool',
              combinedRegressionPassed: true,
              idempotencyKey: 'f006-raw-bool-build',
            },
          });
          expect(rawBoolBuild.status).toBe(400);

          const rawBoolVerify = await httpJson(`${baseUrl}/api/self-rd/proposals/${p1.proposalId}/verify`, {
            method: 'POST',
            token: verToken,
            body: {
              unifiedDiff: p1.rcpt.unifiedDiff,
              sourceDigest: p1.rcpt.sourceDigest,
              dependenciesLockDigest: p1.rcpt.dependenciesLockDigest,
              sandboxImageDigest: p1.rcpt.sandboxImageDigest,
              rdCostMicroUsd: p1.rcpt.rdCostMicroUsd,
              ciCostMicroUsd: '10000',
              combinedRegressionPassed: true,
              idempotencyKey: 'f006-raw-bool-verify',
            },
          });
          expect(rawBoolVerify.status).toBe(400);

          const rawBoolDecision = await httpJson(
            `${baseUrl}/api/self-rd/proposals/${p1.proposalId}/decisions`,
            {
              method: 'POST',
              token: appToken,
              body: {
                attestationId: p1.attestationId,
                decision: 'CANARY',
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: p1.baselineMeasurementId,
                candidateMeasurementId: p1.candidateMeasurementId,
                combinedRegressionPassed: true,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: 'f006-raw-bool-dec',
              },
            },
          );
          expect(rawBoolDecision.status).toBe(400);

          await expectOpcErrorCode(
            issueSystemReleaseDecision(bus, {
              companyId: company.companyId,
              actorPrincipalId: approver.result.principalId,
              idempotencyKey: 'f006-svc-raw-bool',
              proposalId: systemChangeProposalId(p1.proposalId),
              attestationId: p1.attestationId as never,
              decision: 'CANARY',
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 500 },
              baselineMeasurementId: p1.baselineMeasurementId,
              candidateMeasurementId: p1.candidateMeasurementId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              ...({ combinedRegressionPassed: true } as Record<string, unknown>),
            } as never),
            'VALIDATION_ERROR',
          );

          // 2. Launch P1 CANARY, then verify P2 CANARY fails without combinedRegressionAttestationId
          const p1Canary = await httpJson<{ rollout: { rolloutId: string } }>(
            `${baseUrl}/api/self-rd/proposals/${p1.proposalId}/decisions`,
            {
              method: 'POST',
              token: appToken,
              body: {
                attestationId: p1.attestationId,
                decision: 'CANARY',
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: p1.baselineMeasurementId,
                candidateMeasurementId: p1.candidateMeasurementId,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: 'f006-p1-canary',
              },
            },
          );
          expect(p1Canary.status).toBe(201);

          const p2NoComb = await httpJson(`${baseUrl}/api/self-rd/proposals/${p2.proposalId}/decisions`, {
            method: 'POST',
            token: appToken,
            body: {
              attestationId: p2.attestationId,
              decision: 'CANARY',
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 500 },
              baselineMeasurementId: p2.baselineMeasurementId,
              candidateMeasurementId: p2.candidateMeasurementId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'f006-p2-nocomb',
            },
          });
          expect(p2NoComb.status).toBe(403);

          // Agent cannot run combined regression attestation (403 FORBIDDEN)
          const agentComb = await httpJson(`${baseUrl}/api/self-rd/combined-regressions`, {
            method: 'POST',
            token: propToken,
            body: {
              mutexGroup,
              proposalIds: [p1.proposalId, p2.proposalId],
              idempotencyKey: 'f006-agent-comb',
            },
          });
          expect(agentComb.status).toBe(403);

          // Verifier runs real Docker CI combined regression for [P1, P2] -> P2 CANARY succeeds
          const comb12 = await httpJson<{
            attestationId: string;
            verdict: string;
            networkMode: string;
            prodCredsPresent: boolean;
            firewallPassed: boolean;
          }>(`${baseUrl}/api/self-rd/combined-regressions`, {
            method: 'POST',
            token: verToken,
            body: {
              mutexGroup,
              proposalIds: [p1.proposalId, p2.proposalId],
              idempotencyKey: 'f006-comb-12',
            },
          });
          expect(comb12.status).toBe(201);
          expect(comb12.json.verdict).toBe('PASS');
          expect(comb12.json.networkMode).toBe('none');
          expect(comb12.json.prodCredsPresent).toBe(false);
          expect(comb12.json.firewallPassed).toBe(true);

          const p2Canary = await httpJson<{ rollout: { rolloutId: string } }>(
            `${baseUrl}/api/self-rd/proposals/${p2.proposalId}/decisions`,
            {
              method: 'POST',
              token: appToken,
              body: {
                attestationId: p2.attestationId,
                decision: 'CANARY',
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: p2.baselineMeasurementId,
                candidateMeasurementId: p2.candidateMeasurementId,
                combinedRegressionAttestationId: comb12.json.attestationId,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: 'f006-p2-canary',
              },
            },
          );
          expect(p2Canary.status).toBe(201);
          const rollout2Id = p2Canary.json.rollout.rolloutId;

          // 3. Now P3 enters CANARY in the same mutexGroup (with full [P1, P2, P3] combined attestation)
          const comb123 = await httpJson<{ attestationId: string; verdict: string }>(
            `${baseUrl}/api/self-rd/combined-regressions`,
            {
              method: 'POST',
              token: verToken,
              body: {
                mutexGroup,
                proposalIds: [p1.proposalId, p2.proposalId, p3.proposalId],
                idempotencyKey: 'f006-comb-123',
              },
            },
          );
          expect(comb123.status).toBe(201);

          const p3Canary = await httpJson(`${baseUrl}/api/self-rd/proposals/${p3.proposalId}/decisions`, {
            method: 'POST',
            token: appToken,
            body: {
              attestationId: p3.attestationId,
              decision: 'CANARY',
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 500 },
              baselineMeasurementId: p3.baselineMeasurementId,
              candidateMeasurementId: p3.candidateMeasurementId,
              combinedRegressionAttestationId: comb123.json.attestationId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'f006-p3-canary',
            },
          });
          expect(p3Canary.status).toBe(201);

          // 4. Stale [P1, P2] attestation (missing P3) MUST fail closed (409 CONFLICT_CAS) on P2 expansion AND P2 promotion!
          const staleExpand = await httpJson(
            `${baseUrl}/api/self-rd/rollouts/${rollout2Id}/telemetry`,
            {
              method: 'POST',
              token: appToken,
              body: {
                requestedTrafficBps: 1_200,
                sampleSize: 20,
                observedPasses: 20,
                unknownCount: 0,
                errorBudgetRemainingBps: 950,
                sloBreached: false,
                securityAlert: false,
                qualityRegression: false,
                incrementalCostMicroUsd: '5000',
                combinedRegressionAttestationId: comb12.json.attestationId,
                idempotencyKey: 'f006-p2-stale-expand',
              },
            },
          );
          expect(staleExpand.status).toBe(409);
          expect((staleExpand.json['error'] as { code: string }).code).toBe('CONFLICT_CAS');

          // Fresh [P1, P2, P3] attestation succeeds for expansion and promotion!
          const freshExpand = await httpJson<{ rollout: { status: string; currentTrafficBps: number } }>(
            `${baseUrl}/api/self-rd/rollouts/${rollout2Id}/telemetry`,
            {
              method: 'POST',
              token: appToken,
              body: {
                requestedTrafficBps: 1_200,
                sampleSize: 20,
                observedPasses: 20,
                unknownCount: 0,
                errorBudgetRemainingBps: 950,
                sloBreached: false,
                securityAlert: false,
                qualityRegression: false,
                incrementalCostMicroUsd: '5000',
                combinedRegressionAttestationId: comb123.json.attestationId,
                idempotencyKey: 'f006-p2-fresh-expand',
              },
            },
          );
          expect(freshExpand.status).toBe(201);
          expect(freshExpand.json.rollout.status).toBe('EXPANDING');

          const stalePromote = await httpJson(
            `${baseUrl}/api/self-rd/proposals/${p2.proposalId}/decisions`,
            {
              method: 'POST',
              token: appToken,
              body: {
                attestationId: p2.attestationId,
                decision: 'PROMOTE',
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: p2.baselineMeasurementId,
                candidateMeasurementId: p2.candidateMeasurementId,
                combinedRegressionAttestationId: comb12.json.attestationId,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: 'f006-p2-stale-promote',
              },
            },
          );
          expect(stalePromote.status).toBe(409);
          expect((stalePromote.json['error'] as { code: string }).code).toBe('CONFLICT_CAS');

          const freshPromote = await httpJson<{ rollout: { status: string } }>(
            `${baseUrl}/api/self-rd/proposals/${p2.proposalId}/decisions`,
            {
              method: 'POST',
              token: appToken,
              body: {
                attestationId: p2.attestationId,
                decision: 'PROMOTE',
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: p2.baselineMeasurementId,
                candidateMeasurementId: p2.candidateMeasurementId,
                combinedRegressionAttestationId: comb123.json.attestationId,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: 'f006-p2-fresh-promote',
              },
            },
          );
          expect(freshPromote.status).toBe(201);
          expect(freshPromote.json.rollout.status).toBe('PROMOTED');
        } finally {
          await app.close();
        }
      });
      expect(listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('B4 F-007: deterministically splits traffic in CanaryRuntimeRouter & /runtime/route, dispatches background runtime to canaryModelGateway, fences in-flight worker epochs across submitStepOutcome/commitAction/markAttemptHandoff, and routes 0% candidate traffic on HALTED_MIGRATION', async () => {
    const tempArtifactDir = await mkdtemp(join(tmpdir(), 'opc-b4-f007-art-'));

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempArtifactDir);
        const baselineGateway = createSpyModelGateway('baseline');
        const canaryGateway = createSpyModelGateway('canary');
        const routeEvents: CanaryRuntimeTargetResolution[] = [];

        const company = await bootstrapCompany(pool, {
          companyName: 'B4 F-007 Runtime Router Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b4-f007-boot',
        });

        const proposer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-prop',
          kind: 'agent',
          name: 'F007 Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const implementer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-impl',
          kind: 'agent',
          name: 'F007 Implementer',
          permissions: ['org.request.route', 'view.query'],
        });
        const verifier = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-ver',
          kind: 'service',
          name: 'F007 Verifier',
          permissions: ['step.verify', 'view.query'],
        });
        const approver = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-app',
          kind: 'human',
          name: 'F007 Approver',
          permissions: ['capability.publish', 'org.request.route', 'view.query'],
        });
        const worker = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-worker',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'F007 Runtime Worker',
          agentLifecycle: 'ACTIVE',
          permissions: [
            'task.create',
            'task.transition',
            'step.claim',
            'step.result.submit',
            'action.prepare',
            'action.commit',
            'org.request.route',
            'view.query',
          ],
        });

        const app = createOpcServer({
          pool,
          bus,
          artifactStore,
          modelGateway: baselineGateway,
          backgroundWorkers: {
            enabled: true,
            autoStart: false,
            canaryModelGateway: canaryGateway,
            onCanaryRouteResolved: (res) => routeEvents.push(res),
          },
        });

        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
          const founderToken = company.founderToken!;
          const runtime = getOpcServerBackgroundRuntime(app)!;
          const router = new CanaryRuntimeRouter(pool);

          const scopeRef = 'packages/runtime/src/context/f007-canary.ts';
          const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);

          // 1. Before any rollout, router returns BASELINE 0 bps
          const initialRoute = await router.resolveTarget(company.companyId, scopeRef, 'req-0');
          expect(initialRoute.selectedTarget).toBe('BASELINE');
          expect(initialRoute.trafficBps).toBe(0);
          expect(initialRoute.migrationHalted).toBe(false);

          const seeded = await seedFindingAndProposalBuildVerify(pool, bus, {
            companyId: company.companyId,
            founderPrincipalId: company.founderPrincipalId,
            proposerPrincipalId: proposer.result.principalId,
            implementerPrincipalId: implementer.result.principalId,
            verifierPrincipalId: verifier.result.principalId,
            artifactStore,
            scopeRef,
            baselineHash,
            baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
            trafficCapBps: 10_000,
            keyPrefix: 'f007-main',
          });

          // 2. Launch CANARY at 50% (5000 bps) -> deterministic split across routing keys
          const canaryStart = await issueSystemReleaseDecision(bus, {
            companyId: company.companyId,
            actorPrincipalId: approver.result.principalId,
            idempotencyKey: 'f007-canary-50',
            proposalId: seeded.proposalId,
            attestationId: seeded.attestationId,
            decision: 'CANARY',
            currentBaselineHash: baselineHash,
            expiresAtIso: '2099-01-01T00:00:00.000Z',
            initialTrafficBps: 5_000,
            rolloutPolicy: { initialTrafficBps: 5_000, maxStepBps: 5_000 },
            baselineMeasurementId: seeded.baselineMeasurementId,
            candidateMeasurementId: seeded.candidateMeasurementId,
            qualityNonInferior: true,
            securityGatesPassed: true,
          }, { artifactStore });
          const rolloutId = canaryStart.result.rollout!.rolloutId;

          let candCount = 0;
          let baseCount = 0;
          for (let i = 0; i < 40; i += 1) {
            const r1 = await router.resolveTarget(company.companyId, scopeRef, `split-key-${i}`);
            const r2 = await resolveCanaryRuntimeTarget(pool, company.companyId, scopeRef, `split-key-${i}`);
            expect(r1).toEqual(r2);
            if (r1.selectedTarget === 'CANDIDATE') {
              candCount += 1;
              expect(r1.bucketBps).toBeLessThan(5_000);
              expect(r1.workerEpoch).toBe(1);
            } else {
              baseCount += 1;
              expect(r1.bucketBps).toBeGreaterThanOrEqual(5_000);
              expect(r1.workerEpoch).toBeNull();
            }
          }
          expect(candCount).toBeGreaterThan(5);
          expect(baseCount).toBeGreaterThan(5);

          // HTTP /api/self-rd/runtime/route matches router resolution
          const httpRouteRes = await httpJson<CanaryRuntimeTargetResolution>(
            `${baseUrl}/api/self-rd/runtime/route`,
            {
              method: 'POST',
              token: founderToken,
              body: { scopeRef, routingKey: 'split-key-0' },
            },
          );
          expect(httpRouteRes.status).toBe(200);
          expect(httpRouteRes.json.rolloutId).toBe(rolloutId);
          expect(httpRouteRes.json.trafficBps).toBe(5_000);

          // 3. Expand canary to 10_000 bps and execute a real READY step via OpcServerBackgroundRuntime -> routes to canaryModelGateway and stamps opc.run
          await recordCanaryTelemetryAndGuard(bus, {
            companyId: company.companyId,
            actorPrincipalId: approver.result.principalId,
            idempotencyKey: 'f007-expand-10000',
            rolloutId,
            requestedTrafficBps: 10_000,
            sampleSize: 20,
            observedPasses: 20,
            unknownCount: 0,
            errorBudgetRemainingBps: 950,
            sloBreached: false,
            securityAlert: false,
            qualityRegression: false,
            incrementalCostMicroUsd: microUsd(2_000n),
          });

          const taskEnv = await openEnvelope(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-task-env',
            accountId: company.budgetAccountId,
            label: 'f007-task-env',
            capMicroUsd: microUsd(5_000_000n),
          });

          const bgTask = await createTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-bg-task',
            title: 'Canary Background Step',
            businessScope: scopeRef,
            envelopeId: taskEnv.result.envelopeId,
            steps: [
              {
                stepKey: 's1',
                title: 'Run on canary gateway',
                capabilityRef: scopeRef,
                executionTier: 'T1',
                assignedPrincipalId: worker.result.principalId,
              },
            ],
          });
          await transitionTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-bg-task-ready',
            taskId: bgTask.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
          });

          const tick1 = await runtime.tick();
          expect(tick1.errors).toEqual([]);
          expect(tick1.executedSteps).toBe(1);
          expect(canaryGateway.calls).toHaveLength(1);
          expect(baselineGateway.calls).toHaveLength(0);
          expect(routeEvents[0]?.selectedTarget).toBe('CANDIDATE');

          const runCheck = await pool.query<{
            readonly canary_rollout_id: string | null;
            readonly canary_worker_epoch: string | null;
          }>(
            `SELECT canary_rollout_id, canary_worker_epoch::text
             FROM opc.run
             WHERE company_id = $1 AND step_id = $2`,
            [company.companyId, bgTask.result.steps[0]!.stepId],
          );
          expect(runCheck.rows[0]).toEqual({
            canary_rollout_id: rolloutId,
            canary_worker_epoch: '1',
          });

          // 4. In-flight worker fencing across submitStepOutcome, commitAction, AND markAttemptHandoff!
          const makeInflightStep = async (suffix: string) => {
            const t = await createTask(bus, {
              companyId: company.companyId,
              actorPrincipalId: company.founderPrincipalId,
              idempotencyKey: `f007-inf-task-${suffix}`,
              title: `In-flight ${suffix}`,
              businessScope: scopeRef,
              steps: [
                {
                  stepKey: 's1',
                  title: `Step ${suffix}`,
                  assignedPrincipalId: worker.result.principalId,
                },
              ],
            });
            await transitionTask(bus, {
              companyId: company.companyId,
              actorPrincipalId: company.founderPrincipalId,
              idempotencyKey: `f007-inf-rdy-${suffix}`,
              taskId: t.result.taskId,
              targetStatus: 'READY',
              expectedVersion: 1,
            });
            const cl = await claimStep(bus, {
              companyId: company.companyId,
              actorPrincipalId: worker.result.principalId,
              idempotencyKey: `f007-inf-claim-${suffix}`,
              stepId: t.result.steps[0]!.stepId,
              canaryRolloutId: rolloutId,
              canaryWorkerEpoch: 1,
            });
            return {
              taskId: t.result.taskId,
              stepId: t.result.steps[0]!.stepId,
              runId: cl.result.runId,
              leaseId: cl.result.leaseId,
              fencingEpoch: cl.result.fencingEpoch,
            };
          };

          const inflightSubmit = await makeInflightStep('submit');
          const inflightCommit = await makeInflightStep('commit');
          const inflightHandoff = await makeInflightStep('handoff');

          const prepCommit = await prepareAction(bus, {
            companyId: company.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'f007-prep-commit',
            taskId: inflightCommit.taskId,
            stepId: inflightCommit.stepId,
            runId: inflightCommit.runId,
            capabilityRef: 'email.send',
            businessKey: `f007-biz-commit-${randomUUID()}`,
            params: { to: 'ops@example.com' },
            requiresApproval: false,
          });
          const prepHandoff = await prepareAction(bus, {
            companyId: company.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'f007-prep-handoff',
            taskId: inflightHandoff.taskId,
            stepId: inflightHandoff.stepId,
            runId: inflightHandoff.runId,
            capabilityRef: 'email.send',
            businessKey: `f007-biz-handoff-${randomUUID()}`,
            params: { to: 'ops2@example.com' },
            requiresApproval: false,
          });
          const committedBeforeRollback = await commitAction(bus, {
            companyId: company.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'f007-commit-before-rb',
            actionIntentId: prepHandoff.result.actionIntentId,
            leaseId: inflightHandoff.leaseId,
            fencingEpoch: inflightHandoff.fencingEpoch,
          });

          // Trigger SLO breach auto-rollback -> increments fenced_worker_epoch (1 -> 2), status = AUTO_ROLLED_BACK
          const breachRes = await recordCanaryTelemetryAndGuard(bus, {
            companyId: company.companyId,
            actorPrincipalId: approver.result.principalId,
            idempotencyKey: 'f007-slo-breach',
            rolloutId,
            requestedTrafficBps: 10_000,
            sampleSize: 20,
            observedPasses: 10,
            unknownCount: 2,
            errorBudgetRemainingBps: -100,
            sloBreached: true,
            securityAlert: false,
            qualityRegression: false,
            incrementalCostMicroUsd: microUsd(1_000n),
          });
          expect(breachRes.result.rollout.status).toBe('AUTO_ROLLED_BACK');
          expect(breachRes.result.rollout.fencedWorkerEpoch).toBe(2n);

          // Direct tx-level fencing helper rejects epoch 1 with FENCING_EPOCH_STALE
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await expectOpcErrorCode(
              assertCanaryWorkerEpochActiveInTx(client, company.companyId, rolloutId, 1),
              'FENCING_EPOCH_STALE',
            );
            await client.query('ROLLBACK');
          } finally {
            client.release();
          }

          // In-flight workers calling submitStepOutcome, commitAction, and markAttemptHandoff are ALL rejected with FENCING_EPOCH_STALE!
          await expectOpcErrorCode(
            submitStepOutcome(bus, {
              kind: 'submit_result',
              companyId: company.companyId,
              actorPrincipalId: worker.result.principalId,
              idempotencyKey: 'f007-stale-submit',
              taskId: inflightSubmit.taskId,
              stepId: inflightSubmit.stepId,
              runId: inflightSubmit.runId,
              leaseId: inflightSubmit.leaseId,
              fencingEpoch: inflightSubmit.fencingEpoch,
              output: { late: true },
            }),
            'FENCING_EPOCH_STALE',
          );
          await expectOpcErrorCode(
            commitAction(bus, {
              companyId: company.companyId,
              actorPrincipalId: worker.result.principalId,
              idempotencyKey: 'f007-stale-commit',
              actionIntentId: prepCommit.result.actionIntentId,
              leaseId: inflightCommit.leaseId,
              fencingEpoch: inflightCommit.fencingEpoch,
            }),
            'FENCING_EPOCH_STALE',
          );
          await expectOpcErrorCode(
            markAttemptHandoff(bus, {
              companyId: company.companyId,
              actorPrincipalId: worker.result.principalId,
              idempotencyKey: 'f007-stale-handoff',
              dispatchAttemptId: committedBeforeRollback.result.dispatchAttemptId,
              leaseId: inflightHandoff.leaseId,
              fencingEpoch: inflightHandoff.fencingEpoch,
            }),
            'FENCING_EPOCH_STALE',
          );

          // Retire the 3 fenced in-flight tasks before running the next background tick
          for (const [idx, inf] of [inflightSubmit, inflightCommit, inflightHandoff].entries()) {
            const taskVerRes = await pool.query<{ readonly version: string | number }>(
              'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
              [company.companyId, inf.taskId],
            );
            await transitionTask(bus, {
              companyId: company.companyId,
              actorPrincipalId: company.founderPrincipalId,
              idempotencyKey: `f007-retire-inf-${idx}`,
              taskId: inf.taskId,
              targetStatus: 'CANCELLING',
              expectedVersion: Number(taskVerRes.rows[0]!.version),
            });
          }

          // 5. After rollback, new traffic routes 100% to baselineGateway
          const postRbRoute = await router.resolveTarget(company.companyId, scopeRef, 'post-rb-key');
          expect(postRbRoute.selectedTarget).toBe('BASELINE');
          expect(postRbRoute.trafficBps).toBe(0);

          const postRbTask = await createTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-post-rb-task',
            title: 'Post-Rollback Baseline Step',
            businessScope: scopeRef,
            envelopeId: taskEnv.result.envelopeId,
            steps: [
              {
                stepKey: 's1',
                title: 'Run on baseline gateway',
                capabilityRef: scopeRef,
                executionTier: 'T1',
                assignedPrincipalId: worker.result.principalId,
              },
            ],
          });
          await transitionTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-post-rb-ready',
            taskId: postRbTask.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
          });
          const tick2 = await runtime.tick();
          expect(tick2.errors).toEqual([]);
          expect(tick2.executedSteps).toBe(1);
          expect(baselineGateway.calls).toHaveLength(1);
          expect(canaryGateway.calls).toHaveLength(1);

          // 6. HALTED_MIGRATION routes 0% candidate traffic across all routing keys & background runtime!
          const migScopeRef = 'packages/runtime/src/context/f007-halted-mig.ts';
          const migSeed = await seedFindingAndProposalBuildVerify(pool, bus, {
            companyId: company.companyId,
            founderPrincipalId: company.founderPrincipalId,
            proposerPrincipalId: proposer.result.principalId,
            implementerPrincipalId: implementer.result.principalId,
            verifierPrincipalId: verifier.result.principalId,
            artifactStore,
            scopeRef: migScopeRef,
            baselineHash,
            baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
            dataMigrationCompatible: false,
            trafficCapBps: 10_000,
            keyPrefix: 'f007-mig',
          });
          const migCanary = await issueSystemReleaseDecision(bus, {
            companyId: company.companyId,
            actorPrincipalId: approver.result.principalId,
            idempotencyKey: 'f007-mig-canary',
            proposalId: migSeed.proposalId,
            attestationId: migSeed.attestationId,
            decision: 'CANARY',
            currentBaselineHash: baselineHash,
            expiresAtIso: '2099-01-01T00:00:00.000Z',
            initialTrafficBps: 10_000,
            rolloutPolicy: { initialTrafficBps: 10_000 },
            baselineMeasurementId: migSeed.baselineMeasurementId,
            candidateMeasurementId: migSeed.candidateMeasurementId,
            qualityNonInferior: true,
            securityGatesPassed: true,
          }, { artifactStore });
          const migHalt = await recordCanaryTelemetryAndGuard(bus, {
            companyId: company.companyId,
            actorPrincipalId: approver.result.principalId,
            idempotencyKey: 'f007-mig-halt',
            rolloutId: migCanary.result.rollout!.rolloutId,
            requestedTrafficBps: 10_000,
            sampleSize: 10,
            observedPasses: 10,
            unknownCount: 0,
            errorBudgetRemainingBps: 900,
            sloBreached: false,
            securityAlert: false,
            qualityRegression: false,
            incompatibleDataMigration: true,
            incrementalCostMicroUsd: microUsd(1_000n),
          });
          expect(migHalt.result.rollout.status).toBe('HALTED_MIGRATION');

          for (let i = 0; i < 20; i += 1) {
            const haltedRes = await router.resolveTarget(
              company.companyId,
              migScopeRef,
              `halted-key-${i}`,
            );
            expect(haltedRes.selectedTarget).toBe('BASELINE');
            expect(haltedRes.trafficBps).toBe(0);
            expect(haltedRes.migrationHalted).toBe(true);
            expect(haltedRes.rolloutStatus).toBe('HALTED_MIGRATION');
          }
          const haltedHttp = await httpJson<CanaryRuntimeTargetResolution>(
            `${baseUrl}/api/self-rd/runtime/route`,
            {
              method: 'POST',
              token: founderToken,
              body: { scopeRef: migScopeRef, routingKey: 'halted-http-check' },
            },
          );
          expect(haltedHttp.status).toBe(200);
          expect(haltedHttp.json.selectedTarget).toBe('BASELINE');
          expect(haltedHttp.json.trafficBps).toBe(0);
          expect(haltedHttp.json.migrationHalted).toBe(true);

          const haltedBgTask = await createTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-halted-bg-task',
            title: 'Halted Migration Background Step',
            businessScope: migScopeRef,
            envelopeId: taskEnv.result.envelopeId,
            steps: [
              {
                stepKey: 's1',
                title: 'Run on baseline while halted',
                capabilityRef: migScopeRef,
                executionTier: 'T1',
                assignedPrincipalId: worker.result.principalId,
              },
            ],
          });
          await transitionTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-halted-bg-ready',
            taskId: haltedBgTask.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
          });
          const tick3 = await runtime.tick();
          expect(tick3.errors).toEqual([]);
          expect(tick3.executedSteps).toBe(1);
          expect(baselineGateway.calls).toHaveLength(2);
          expect(canaryGateway.calls).toHaveLength(1);
        } finally {
          await app.close();
        }
      });
    } finally {
      await rm(tempArtifactDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('B4 F-007 (Round-3): fails closed on missing/tampered candidate artifact, boots via createProductionServerDepsFromEnv, verifies & stamps candidate/baseline artifacts across normal startup and SLO auto-rollback', async () => {
    const tempWorkDir = await mkdtemp(join(tmpdir(), 'opc-b4-f007-prod-work-'));
    const tempArtifactDir = await mkdtemp(join(tmpdir(), 'opc-b4-f007-prod-art-'));

    const recordedModelRequests: Array<{
      readonly url: string;
      readonly systemPrompt: string;
      readonly model: string;
    }> = [];

    const mockModelServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            model: string;
            messages: Array<{ role: string; content: string }>;
          };
          recordedModelRequests.push({
            url: req.url ?? '',
            systemPrompt: parsed.messages[0]?.content ?? '',
            model: parsed.model,
          });
          const payloadJson = JSON.stringify({
            type: 'complete',
            outputText: 'prod-startup-executed',
            summary: 'Completed via production startup model gateway',
          });
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: payloadJson } }] })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              choices: [{ finish_reason: 'stop', delta: {} }],
              usage: { prompt_tokens: 100, completion_tokens: 50 },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => {
      mockModelServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const mockAddr = mockModelServer.address();
    const mockPort = typeof mockAddr === 'object' && mockAddr !== null ? mockAddr.port : 0;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const deps = createProductionServerDepsFromEnv(
          {
            OPC_ARTIFACT_DIR: tempArtifactDir,
            OPC_MODEL_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
            OPC_MODEL_API_KEY: 'test-prod-model-key',
          },
          {
            pool,
            bus,
            cwd: tempWorkDir,
            autoStartWorkers: false,
          },
        );
        expect(deps.artifactStore).toBeDefined();
        expect(deps.stagingPatchRunner).toBeDefined();
        expect(deps.stagingCiVerifier).toBeDefined();
        expect(deps.modelGateway).toBeDefined();
        expect(deps.backgroundWorkers?.enabled).toBe(true);

        const artifactStore = deps.artifactStore!;
        const company = await bootstrapCompany(pool, {
          companyName: 'B4 F-007 Prod Startup Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b4-f007-prod-boot',
        });

        const proposer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-prod-prop',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'F007 Prod Proposer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const implementer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-prod-impl',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'F007 Prod Implementer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const verifier = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-prod-ver',
          orgId: company.rootOrgId,
          kind: 'service',
          name: 'F007 Prod Verifier',
          permissions: ['step.verify', 'view.query'],
          issueApiToken: true,
        });
        const approver = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-prod-app',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'F007 Prod Approver',
          permissions: ['capability.publish', 'org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const worker = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f007-prod-worker',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'F007 Prod Worker',
          agentLifecycle: 'ACTIVE',
          permissions: [
            'task.create',
            'task.transition',
            'step.claim',
            'step.result.submit',
            'org.request.route',
            'view.query',
          ],
        });

        const app = createOpcServer(deps);
        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
          const founderToken = company.founderToken!;
          const runtime = getOpcServerBackgroundRuntime(app)!;

          // 1. Missing candidateArtifactRef fails closed on issueSystemReleaseDecision
          const missingScope = 'packages/runtime/src/context/f007-missing-art.ts';
          const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
          await registerSystemScopeBaseline(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-missing-base-reg',
            scopeRef: missingScope,
            baselineHash,
            activeReleaseRef: 'v1.0.0',
          });
          await registerTechDebtItem(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-missing-debt',
            assetRef: missingScope,
            assetKind: 'MODULE',
            criticality: 'CRITICAL_GUARD',
            ownerPrincipalId: company.founderPrincipalId,
            purpose: 'Missing artifact test hotspot',
            maintenanceCommitment: 'Weekly check',
            exitCriteria: 'Automate',
            upkeepCostMicroUsd: microUsd(300_000n),
          });
          const missingScan = await runSelfDiagnosisScan(bus, {
            companyId: company.companyId,
            actorPrincipalId: proposer.result.principalId,
            idempotencyKey: 'f007-prod-missing-scan',
            costAnomalyThresholdMicroUsd: microUsd(100_000n),
          });
          const missingFinding = missingScan.result.findings.find((f) =>
            f.evidenceRefs.includes(missingScope),
          )!;
          const missingProp = await createSystemChangeProposal(bus, {
            companyId: company.companyId,
            actorPrincipalId: proposer.result.principalId,
            idempotencyKey: 'f007-prod-missing-prop',
            findingId: missingFinding.findingId,
            title: 'Proposal without artifact store',
            baseRelease: 'v1.0.0',
            baselineHash,
            scopeRef: missingScope,
            riskLevel: 'MEDIUM',
            evidenceRefs: [...missingFinding.evidenceRefs],
            targetMetrics: { targetP95Ms: 50 },
            costCapMicroUsd: microUsd(1_000_000n),
            trafficCapBps: 10_000,
            rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
            proposerPrincipalId: proposer.result.principalId,
            implementerPrincipalId: implementer.result.principalId,
          });
          const missingBuilt = await executeStagingPatchBuild(
            bus,
            {
              stagingRunner: makeFastStagingRunner(
                missingScope,
                DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
                baselineHash,
                15_000n,
                'no-art',
              ),
            },
            {
              companyId: company.companyId,
              actorPrincipalId: implementer.result.principalId,
              idempotencyKey: 'f007-prod-missing-build',
              proposalId: missingProp.result.proposalId,
              clientRequestKey: `ck-missing-art-${randomUUID()}`,
              rdCostMicroUsd: nonNegativeMicroUsd(15_000n),
            },
          );
          const missingVer = await verifyStagingBuildAttestation(
            bus,
            { ciVerifier: makeFastCiVerifier(DEFAULT_BUILTIN_TS_BASELINE_SOURCE, 10_000n) },
            {
              companyId: company.companyId,
              actorPrincipalId: verifier.result.principalId,
              idempotencyKey: 'f007-prod-missing-ver',
              proposalId: missingProp.result.proposalId,
              unifiedDiff: missingBuilt.result.buildReceipt!.unifiedDiff,
              sourceDigest: missingBuilt.result.buildReceipt!.sourceDigest,
              dependenciesLockDigest: missingBuilt.result.buildReceipt!.dependenciesLockDigest,
              sandboxImageDigest: missingBuilt.result.buildReceipt!.sandboxImageDigest,
              rdCostMicroUsd: missingBuilt.result.buildReceipt!.rdCostMicroUsd,
              ciCostMicroUsd: nonNegativeMicroUsd(10_000n),
            },
          );
          expect(missingVer.result.attestation.candidateArtifactRef).toBeNull();
          const missingEnv = await openEnvelope(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-missing-env',
            accountId: company.budgetAccountId,
            label: 'f007-prod-missing-env',
            capMicroUsd: microUsd(2_000_000n),
          });
          const missingBaseUsage = await seedCohortMeasuredUsage(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            envelopeId: missingEnv.result.envelopeId,
            scopeRef: missingScope,
            targetHash: baselineHash,
            totalAmountMicroUsd: 300_000n,
            runCount: 5,
            keyPrefix: 'f007-missing-base',
            modelName: 'base',
            workloadUnitKey: 'wl-missing-art',
          });
          const missingCandUsage = await seedCohortMeasuredUsage(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            envelopeId: missingEnv.result.envelopeId,
            scopeRef: missingScope,
            targetHash: missingVer.result.attestation.candidateHash,
            canaryProposalId: missingProp.result.proposalId,
            totalAmountMicroUsd: 20_000n,
            runCount: 5,
            keyPrefix: 'f007-missing-cand',
            modelName: 'cand',
            workloadUnitKey: 'wl-missing-art',
          });
          const missingBm = await recordCostMeasurement(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-missing-bm',
            role: 'BASELINE',
            scopeRef: missingScope,
            targetHash: baselineHash,
            workloadUnitKey: 'wl-missing-art',
            sampleSize: 5,
            observationWindowSeconds: 1,
            sourceKind: 'MEASURED_LEDGER',
            maintenanceMicroUsd: nonNegativeMicroUsd(0n),
            humanMinutes: 0,
            humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
            usageEntryIds: missingBaseUsage,
            evidenceRefs: missingBaseUsage.map((id) => `usage_entry:${id}`),
          });
          const missingCm = await recordCostMeasurement(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-missing-cm',
            role: 'CANDIDATE',
            scopeRef: missingScope,
            targetHash: missingVer.result.attestation.candidateHash,
            proposalId: missingProp.result.proposalId,
            workloadUnitKey: 'wl-missing-art',
            sampleSize: 5,
            observationWindowSeconds: 1,
            sourceKind: 'MEASURED_LEDGER',
            maintenanceMicroUsd: nonNegativeMicroUsd(10_000n),
            humanMinutes: 0,
            humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
            usageEntryIds: missingCandUsage,
            evidenceRefs: missingCandUsage.map((id) => `usage_entry:${id}`),
          });
          await expectOpcErrorCode(
            issueSystemReleaseDecision(
              bus,
              {
                companyId: company.companyId,
                actorPrincipalId: approver.result.principalId,
                idempotencyKey: 'f007-missing-art-canary-deny',
                proposalId: missingProp.result.proposalId,
                attestationId: missingVer.result.attestation.attestationId,
                decision: 'CANARY',
                currentBaselineHash: baselineHash,
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: missingBm.result.measurementId,
                candidateMeasurementId: missingCm.result.measurementId,
                qualityNonInferior: true,
                securityGatesPassed: true,
              },
              { artifactStore },
            ),
            'FORBIDDEN',
          );

          // 2. Register baseline artifact + build/verify candidate artifact via normal HTTP routes
          const scopeRef = 'packages/runtime/src/context/f007-prod-startup.ts';
          const baselineArtifact = await artifactStore.writeContent({
            companyId: company.companyId,
            logicalId: 'baselines/f007-prod/v1.0.0.ts',
            bytes: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
          });
          const regBaseRes = await httpJson(`${baseUrl}/api/self-rd/baselines`, {
            method: 'POST',
            token: founderToken,
            body: {
              scopeRef,
              baselineHash,
              activeReleaseRef: 'v1.0.0',
              artifactRef: baselineArtifact.storageRef,
              artifactSha256: baselineArtifact.contentHash,
              idempotencyKey: 'f007-prod-reg-base',
            },
          });
          expect(regBaseRes.status).toBe(201);

          await registerTechDebtItem(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-debt',
            assetRef: scopeRef,
            assetKind: 'MODULE',
            criticality: 'CRITICAL_GUARD',
            ownerPrincipalId: company.founderPrincipalId,
            purpose: 'Normal startup artifact dispatch hotspot',
            maintenanceCommitment: 'Weekly check',
            exitCriteria: 'Automate',
            upkeepCostMicroUsd: microUsd(350_000n),
          });
          const scanRes = await httpJson<{
            findings: Array<{ findingId: string; evidenceRefs: string[] }>;
          }>(`${baseUrl}/api/self-rd/diagnose`, {
            method: 'POST',
            token: founderToken,
            body: { costAnomalyThresholdMicroUsd: '100000', idempotencyKey: 'f007-prod-diag' },
          });
          const finding = scanRes.json.findings.find((f) => f.evidenceRefs.includes(scopeRef))!;

          const propRes = await httpJson<{ proposalId: string }>(`${baseUrl}/api/self-rd/proposals`, {
            method: 'POST',
            token: proposer.result.apiToken!,
            body: {
              findingId: finding.findingId,
              title: 'Normal Startup Verified Artifact Rollout',
              baseRelease: 'v1.0.0',
              baselineHash,
              scopeRef,
              riskLevel: 'MEDIUM',
              evidenceRefs: finding.evidenceRefs,
              targetMetrics: { targetP95Ms: 40 },
              costCapMicroUsd: '1000000',
              trafficCapBps: 10_000,
              rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
              proposerPrincipalId: proposer.result.principalId,
              implementerPrincipalId: implementer.result.principalId,
              idempotencyKey: 'f007-prod-prop',
            },
          });
          expect(propRes.status).toBe(201);
          const proposalId = propRes.json.proposalId as SystemChangeProposalId;

          const buildRes = await httpJson<{
            proposal: { candidateHash: string };
            buildReceipt: {
              unifiedDiff: string;
              sourceDigest: string;
              dependenciesLockDigest: string;
              sandboxImageDigest: string;
              rdCostMicroUsd: string;
              sourceContent: string;
            };
          }>(`${baseUrl}/api/self-rd/proposals/${proposalId}/build`, {
            method: 'POST',
            token: implementer.result.apiToken!,
            body: {
              clientRequestKey: `ck-f007-prod-${randomUUID()}`,
              rdCostMicroUsd: '20000',
              idempotencyKey: 'f007-prod-build',
            },
          });
          expect(buildRes.status).toBe(200);
          const rcpt = buildRes.json.buildReceipt;
          const candidateHash = buildRes.json.proposal.candidateHash;

          const verRes = await httpJson<{
            attestation: {
              attestationId: string;
              verdict: string;
              candidateArtifactRef: string | null;
              candidateArtifactSha256: string | null;
            };
          }>(`${baseUrl}/api/self-rd/proposals/${proposalId}/verify`, {
            method: 'POST',
            token: verifier.result.apiToken!,
            body: {
              unifiedDiff: rcpt.unifiedDiff,
              sourceDigest: rcpt.sourceDigest,
              dependenciesLockDigest: rcpt.dependenciesLockDigest,
              sandboxImageDigest: rcpt.sandboxImageDigest,
              rdCostMicroUsd: rcpt.rdCostMicroUsd,
              ciCostMicroUsd: '10000',
              idempotencyKey: 'f007-prod-verify',
            },
          });
          expect(verRes.status).toBe(201);
          expect(verRes.json.attestation.verdict).toBe('PASS');
          const candidateArtifactRef = verRes.json.attestation.candidateArtifactRef!;
          const candidateArtifactSha256 = verRes.json.attestation.candidateArtifactSha256!;
          expect(candidateArtifactRef).toBeTruthy();
          expect(candidateArtifactSha256).toMatch(/^[0-9a-f]{64}$/);

          const prodEnv = await openEnvelope(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-env',
            accountId: company.budgetAccountId,
            label: 'f007-prod-env',
            capMicroUsd: microUsd(5_000_000n),
          });
          const prodBaseUsage = await seedCohortMeasuredUsage(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            envelopeId: prodEnv.result.envelopeId,
            scopeRef,
            targetHash: baselineHash,
            totalAmountMicroUsd: 400_000n,
            runCount: 20,
            keyPrefix: 'f007-prod-base-cohort',
            modelName: 'base',
            workloadUnitKey: 'f007-prod-wl',
          });
          const prodCandUsage = await seedCohortMeasuredUsage(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            envelopeId: prodEnv.result.envelopeId,
            scopeRef,
            targetHash: candidateHash,
            canaryProposalId: proposalId,
            totalAmountMicroUsd: 30_000n,
            runCount: 20,
            keyPrefix: 'f007-prod-cand-cohort',
            modelName: 'cand',
            workloadUnitKey: 'f007-prod-wl',
          });
          const prodBm = await recordCostMeasurement(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-bm',
            role: 'BASELINE',
            scopeRef,
            targetHash: baselineHash,
            workloadUnitKey: 'f007-prod-wl',
            sampleSize: 20,
            observationWindowSeconds: 1,
            sourceKind: 'MEASURED_LEDGER',
            maintenanceMicroUsd: nonNegativeMicroUsd(0n),
            humanMinutes: 0,
            humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
            usageEntryIds: prodBaseUsage,
            evidenceRefs: prodBaseUsage.map((id) => `usage_entry:${id}`),
          });
          const prodCm = await recordCostMeasurement(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-cm',
            role: 'CANDIDATE',
            scopeRef,
            targetHash: candidateHash,
            proposalId,
            workloadUnitKey: 'f007-prod-wl',
            sampleSize: 20,
            observationWindowSeconds: 1,
            sourceKind: 'MEASURED_LEDGER',
            maintenanceMicroUsd: nonNegativeMicroUsd(20_000n),
            humanMinutes: 0,
            humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
            usageEntryIds: prodCandUsage,
            evidenceRefs: prodCandUsage.map((id) => `usage_entry:${id}`),
          });

          // 3. Tampered candidate bytes in LocalArtifactStore MUST fail closed on CANARY decision!
          const candidateBlobPath = join(artifactStore.rootDir, candidateArtifactRef);
          const originalCandidateBytes = await readFile(candidateBlobPath);
          await writeFile(candidateBlobPath, 'TAMPERED_BYTES_FOR_DECISION');
          try {
            const tamperedDecisionRes = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/self-rd/proposals/${proposalId}/decisions`,
              {
                method: 'POST',
                token: approver.result.apiToken!,
                body: {
                  attestationId: verRes.json.attestation.attestationId,
                  decision: 'CANARY',
                  currentBaselineHash: baselineHash,
                  expiresAtIso: '2099-01-01T00:00:00.000Z',
                  initialTrafficBps: 10_000,
                  rolloutPolicy: { initialTrafficBps: 10_000 },
                  baselineMeasurementId: prodBm.result.measurementId,
                  candidateMeasurementId: prodCm.result.measurementId,
                  qualityNonInferior: true,
                  securityGatesPassed: true,
                  idempotencyKey: 'f007-prod-tampered-dec',
                },
              },
            );
            expect(tamperedDecisionRes.status).toBe(400);
            expect(tamperedDecisionRes.json.error.code).toBe('VALIDATION_ERROR');
          } finally {
            await writeFile(candidateBlobPath, originalCandidateBytes);
          }

          // Launch valid CANARY at 10_000 bps
          const canaryRes = await httpJson<{
            rollout: { rolloutId: string; status: string };
          }>(`${baseUrl}/api/self-rd/proposals/${proposalId}/decisions`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              attestationId: verRes.json.attestation.attestationId,
              decision: 'CANARY',
              currentBaselineHash: baselineHash,
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              initialTrafficBps: 10_000,
              rolloutPolicy: { initialTrafficBps: 10_000 },
              baselineMeasurementId: prodBm.result.measurementId,
              candidateMeasurementId: prodCm.result.measurementId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'f007-prod-canary-ok',
            },
          });
          expect(canaryRes.status).toBe(201);
          const rolloutId = canaryRes.json.rollout.rolloutId as CanaryRolloutId;

          // 4. Tampered candidate artifact at runtime refuses fallback to baseline!
          const execEnv = await openEnvelope(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-exec-env',
            accountId: company.budgetAccountId,
            label: 'f007-prod-exec-env',
            capMicroUsd: microUsd(5_000_000n),
          });
          const candTask = await createTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-cand-task',
            title: 'Prod Startup Candidate Step',
            businessScope: scopeRef,
            envelopeId: execEnv.result.envelopeId,
            steps: [
              {
                stepKey: 's1',
                title: 'Execute verified candidate artifact',
                capabilityRef: scopeRef,
                executionTier: 'T1',
                assignedPrincipalId: worker.result.principalId,
              },
            ],
          });
          await transitionTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-cand-task-ready',
            taskId: candTask.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
          });

          await writeFile(candidateBlobPath, 'TAMPERED_RUNTIME_BYTES');
          try {
            const tamperedTick = await runtime.tick();
            expect(tamperedTick.executedSteps).toBe(0);
            expect(tamperedTick.errors.length).toBeGreaterThanOrEqual(1);
            expect(recordedModelRequests).toHaveLength(0);
          } finally {
            await writeFile(candidateBlobPath, originalCandidateBytes);
          }

          // 5. Restored candidate artifact executes cleanly through normal startup runtime & stamps opc.run + opc.usage_entry!
          const tickCand = await runtime.tick();
          expect(tickCand.errors).toEqual([]);
          expect(tickCand.executedSteps).toBe(1);
          expect(recordedModelRequests).toHaveLength(1);
          expect(recordedModelRequests[0]!.systemPrompt).toContain('target=CANDIDATE');
          expect(recordedModelRequests[0]!.systemPrompt).toContain(
            `executedReleaseHash=${candidateHash}`,
          );
          expect(recordedModelRequests[0]!.systemPrompt).toContain(
            `executedArtifactRef=${candidateArtifactRef}`,
          );
          expect(recordedModelRequests[0]!.systemPrompt).toContain(
            JSON.stringify(rcpt.sourceContent),
          );

          const candStepId = candTask.result.steps[0]!.stepId;
          const candRunRow = await pool.query<{
            readonly executed_release_hash: string | null;
            readonly executed_artifact_ref: string | null;
            readonly canary_rollout_id: string | null;
            readonly canary_worker_epoch: string | null;
          }>(
            `SELECT executed_release_hash, executed_artifact_ref, canary_rollout_id, canary_worker_epoch::text
             FROM opc.run
             WHERE company_id = $1 AND step_id = $2`,
            [company.companyId, candStepId],
          );
          expect(candRunRow.rows[0]).toEqual({
            executed_release_hash: candidateHash,
            executed_artifact_ref: candidateArtifactRef,
            canary_rollout_id: rolloutId,
            canary_worker_epoch: '1',
          });
          const candUsageRow = await pool.query<{
            readonly executed_release_hash: string | null;
          }>(
            `SELECT executed_release_hash
             FROM opc.usage_entry
             WHERE company_id = $1 AND step_id = $2`,
            [company.companyId, candStepId],
          );
          expect(candUsageRow.rows[0]).toEqual({
            executed_release_hash: candidateHash,
          });

          // 6. Claim in-flight worker at epoch 1, trigger SLO breach auto-rollback, prove stale epoch FENCING_EPOCH_STALE,
          //    then verify post-rollback tick executes restored baseline artifact & stamps opc.run + opc.usage_entry!
          const infTask = await createTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-inf-task',
            title: 'In-flight Epoch 1 Worker',
            businessScope: scopeRef,
            steps: [
              {
                stepKey: 's1',
                title: 'Stale after rollback',
                assignedPrincipalId: worker.result.principalId,
              },
            ],
          });
          await transitionTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-inf-ready',
            taskId: infTask.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
          });
          const infClaim = await claimStep(bus, {
            companyId: company.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'f007-prod-inf-claim',
            stepId: infTask.result.steps[0]!.stepId,
            canaryRolloutId: rolloutId,
            canaryWorkerEpoch: 1,
            executedReleaseHash: candidateHash,
            executedArtifactRef: candidateArtifactRef,
          });

          const breachRes = await httpJson<{
            rollout: { status: string; fencedWorkerEpoch: string };
          }>(`${baseUrl}/api/self-rd/rollouts/${rolloutId}/telemetry`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              requestedTrafficBps: 10_000,
              sampleSize: 20,
              observedPasses: 5,
              unknownCount: 3,
              errorBudgetRemainingBps: -200,
              sloBreached: true,
              securityAlert: false,
              qualityRegression: false,
              incrementalCostMicroUsd: '1000',
              idempotencyKey: 'f007-prod-slo-breach',
            },
          });
          expect(breachRes.status).toBe(201);
          expect(breachRes.json.rollout.status).toBe('AUTO_ROLLED_BACK');
          expect(breachRes.json.rollout.fencedWorkerEpoch).toBe('2');

          await expectOpcErrorCode(
            submitStepOutcome(bus, {
              kind: 'submit_result',
              companyId: company.companyId,
              actorPrincipalId: worker.result.principalId,
              idempotencyKey: 'f007-prod-inf-stale-submit',
              taskId: infTask.result.taskId,
              stepId: infTask.result.steps[0]!.stepId,
              runId: infClaim.result.runId,
              leaseId: infClaim.result.leaseId,
              fencingEpoch: infClaim.result.fencingEpoch,
              output: { late: true },
            }),
            'FENCING_EPOCH_STALE',
          );

          const infTaskVer = await pool.query<{ readonly version: string | number }>(
            'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
            [company.companyId, infTask.result.taskId],
          );
          await transitionTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-inf-cancel',
            taskId: infTask.result.taskId,
            targetStatus: 'CANCELLING',
            expectedVersion: Number(infTaskVer.rows[0]!.version),
          });

          const postRbTask = await createTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-post-rb-task',
            title: 'Post-Rollback Baseline Artifact Step',
            businessScope: scopeRef,
            envelopeId: execEnv.result.envelopeId,
            steps: [
              {
                stepKey: 's1',
                title: 'Execute verified baseline artifact',
                capabilityRef: scopeRef,
                executionTier: 'T1',
                assignedPrincipalId: worker.result.principalId,
              },
            ],
          });
          await transitionTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f007-prod-post-rb-ready',
            taskId: postRbTask.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
          });

          const tickBase = await runtime.tick();
          expect(tickBase.errors).toEqual([]);
          expect(tickBase.executedSteps).toBe(1);
          expect(recordedModelRequests).toHaveLength(2);
          expect(recordedModelRequests[1]!.systemPrompt).toContain('target=BASELINE');
          expect(recordedModelRequests[1]!.systemPrompt).toContain(
            `executedReleaseHash=${baselineHash}`,
          );
          expect(recordedModelRequests[1]!.systemPrompt).toContain(
            `executedArtifactRef=${baselineArtifact.storageRef}`,
          );
          expect(recordedModelRequests[1]!.systemPrompt).toContain(
            DEFAULT_BUILTIN_TS_BASELINE_SOURCE.trim(),
          );

          const baseStepId = postRbTask.result.steps[0]!.stepId;
          const baseRunRow = await pool.query<{
            readonly executed_release_hash: string | null;
            readonly executed_artifact_ref: string | null;
            readonly canary_rollout_id: string | null;
          }>(
            `SELECT executed_release_hash, executed_artifact_ref, canary_rollout_id
             FROM opc.run
             WHERE company_id = $1 AND step_id = $2`,
            [company.companyId, baseStepId],
          );
          expect(baseRunRow.rows[0]).toEqual({
            executed_release_hash: baselineHash,
            executed_artifact_ref: baselineArtifact.storageRef,
            canary_rollout_id: null,
          });
          const baseUsageRow = await pool.query<{
            readonly executed_release_hash: string | null;
          }>(
            `SELECT executed_release_hash
             FROM opc.usage_entry
             WHERE company_id = $1 AND step_id = $2`,
            [company.companyId, baseStepId],
          );
          expect(baseUsageRow.rows[0]).toEqual({
            executed_release_hash: baselineHash,
          });
        } finally {
          await app.close();
        }
      });
    } finally {
      await new Promise<void>((resolveClose) => mockModelServer.close(() => resolveClose()));
      await rm(tempWorkDir, { recursive: true, force: true });
      await rm(tempArtifactDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('B4 F-008: enforces release-cohort bound DB-derived cost measurement gates (rejects missing IDs, CANDIDATE HUMAN_FROZEN_BASELINE, unrelated/wrong-hash/wrong-proposal runs, inflated sampleSize, CANDIDATE sloSnapshotIds, workload mismatch, insufficient sampleSize, non-positive DB net savings; passes pre-canary + live canary runs to PROMOTE with exact DB-derived netSavingsMicroUsd)', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-b4-f008-store-'));
    const artifactStore = new LocalArtifactStore(tempStoreDir);
    try {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const company = await bootstrapCompany(pool, {
        companyName: 'B4 F-008 Cost Gate Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b4-f008-boot',
      });
      const bus = new CommandBus(pool);

      const proposer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f008-prop',
        kind: 'agent',
        name: 'F008 Proposer',
        permissions: ['org.request.route', 'view.query'],
      });
      const implementer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f008-impl',
        kind: 'agent',
        name: 'F008 Implementer',
        permissions: ['org.request.route', 'view.query'],
      });
      const verifier = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f008-ver',
        kind: 'service',
        name: 'F008 Verifier',
        permissions: ['step.verify', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f008-app',
        kind: 'human',
        name: 'F008 Approver',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      const scopeRef = 'packages/runtime/src/context/f008-cost-gate.ts';
      const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
      const seeded = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef,
        baselineHash,
        baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
        rdCostMicroUsd: 25_000n,
        ciCostMicroUsd: 15_000n,
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 40_000n,
        candidateMaintenanceMicroUsd: 20_000n,
        workloadUnitKey: 'wl-canonical-1k',
        keyPrefix: 'f008-main',
      });
      // Expected pre-canary net savings = 300_000 - (25_000 + 15_000 + 40_000 + 20_000) = 200_000n!

      // Create a second proposal on the same scope to test cross-proposal isolation
      const otherProp = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef,
        baselineHash,
        baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
        registerBaseline: false,
        variantTag: 'f008-other',
        workloadUnitKey: 'wl-canonical-1k',
        keyPrefix: 'f008-other',
      });

      // 1. Missing baselineMeasurementId or candidateMeasurementId fails closed (VALIDATION_ERROR)
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'f008-missing-base',
          proposalId: seeded.proposalId,
          attestationId: seeded.attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          rolloutPolicy: { initialTrafficBps: 500 },
          candidateMeasurementId: seeded.candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'f008-missing-cand',
          proposalId: seeded.proposalId,
          attestationId: seeded.attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: seeded.baselineMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'VALIDATION_ERROR',
      );

      // 2. CANDIDATE attempting HUMAN_FROZEN_BASELINE is rejected (VALIDATION_ERROR)
      await expectOpcErrorCode(
        recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f008-cand-frozen-deny',
          role: 'CANDIDATE',
          scopeRef,
          targetHash: seeded.candidateHash,
          proposalId: seeded.proposalId,
          workloadUnitKey: 'wl-canonical-1k',
          sampleSize: 25,
          observationWindowSeconds: 60,
          sourceKind: 'HUMAN_FROZEN_BASELINE',
          directExecutionMicroUsd: nonNegativeMicroUsd(10_000n),
          maintenanceMicroUsd: nonNegativeMicroUsd(0n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          evidenceRefs: [`system_scope_baseline:${scopeRef}`],
        }),
        'VALIDATION_ERROR',
      );

      // 2b. Unrelated usage entries (null or different executedReleaseHash) are REJECTED for BOTH BASELINE and CANDIDATE!
      const extraEnv = await openEnvelope(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f008-extra-env',
        accountId: company.budgetAccountId,
        label: 'f008-extra-env',
        capMicroUsd: microUsd(5_000_000n),
      });
      const nullHashUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        envelopeId: extraEnv.result.envelopeId,
        scopeRef,
        targetHash: null,
        canaryProposalId: seeded.proposalId,
        totalAmountMicroUsd: 20_000n,
        runCount: 2,
        keyPrefix: 'f008-null-hash',
        modelName: 'unattributed',
        workloadUnitKey: 'wl-canonical-1k',
      });
      const wrongHash = sha256Hex('unrelated-release-hash');
      const wrongHashBaseUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        envelopeId: extraEnv.result.envelopeId,
        scopeRef,
        targetHash: wrongHash,
        totalAmountMicroUsd: 20_000n,
        runCount: 2,
        keyPrefix: 'f008-wrong-hash-base',
        modelName: 'wrong-base',
        workloadUnitKey: 'wl-canonical-1k',
      });
      const wrongHashCandUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        envelopeId: extraEnv.result.envelopeId,
        scopeRef,
        targetHash: wrongHash,
        canaryProposalId: seeded.proposalId,
        totalAmountMicroUsd: 20_000n,
        runCount: 2,
        keyPrefix: 'f008-wrong-hash-cand',
        modelName: 'wrong-cand',
        workloadUnitKey: 'wl-canonical-1k',
      });

      await expectOpcErrorCode(
        recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f008-base-null-hash-deny',
          role: 'BASELINE',
          scopeRef,
          targetHash: baselineHash,
          workloadUnitKey: 'wl-canonical-1k',
          sampleSize: 2,
          observationWindowSeconds: 1,
          sourceKind: 'MEASURED_LEDGER',
          maintenanceMicroUsd: nonNegativeMicroUsd(0n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          usageEntryIds: nullHashUsageIds,
          evidenceRefs: nullHashUsageIds.map((id) => `usage_entry:${id}`),
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f008-base-wrong-hash-deny',
          role: 'BASELINE',
          scopeRef,
          targetHash: baselineHash,
          workloadUnitKey: 'wl-canonical-1k',
          sampleSize: 2,
          observationWindowSeconds: 1,
          sourceKind: 'MEASURED_LEDGER',
          maintenanceMicroUsd: nonNegativeMicroUsd(0n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          usageEntryIds: wrongHashBaseUsageIds,
          evidenceRefs: wrongHashBaseUsageIds.map((id) => `usage_entry:${id}`),
        }),
        'CONFLICT_CAS',
      );
      await expectOpcErrorCode(
        recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f008-cand-null-hash-deny',
          role: 'CANDIDATE',
          scopeRef,
          targetHash: seeded.candidateHash,
          proposalId: seeded.proposalId,
          workloadUnitKey: 'wl-canonical-1k',
          sampleSize: 2,
          observationWindowSeconds: 1,
          sourceKind: 'MEASURED_LEDGER',
          maintenanceMicroUsd: nonNegativeMicroUsd(0n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          usageEntryIds: nullHashUsageIds,
          evidenceRefs: nullHashUsageIds.map((id) => `usage_entry:${id}`),
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f008-cand-wrong-hash-deny',
          role: 'CANDIDATE',
          scopeRef,
          targetHash: seeded.candidateHash,
          proposalId: seeded.proposalId,
          workloadUnitKey: 'wl-canonical-1k',
          sampleSize: 2,
          observationWindowSeconds: 1,
          sourceKind: 'MEASURED_LEDGER',
          maintenanceMicroUsd: nonNegativeMicroUsd(0n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          usageEntryIds: wrongHashCandUsageIds,
          evidenceRefs: wrongHashCandUsageIds.map((id) => `usage_entry:${id}`),
        }),
        'CONFLICT_CAS',
      );

      // 2c. CANDIDATE measurement referencing runs from a DIFFERENT proposal (even with matching targetHash) is REJECTED!
      const otherPropRunsUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        envelopeId: extraEnv.result.envelopeId,
        scopeRef,
        targetHash: seeded.candidateHash,
        canaryProposalId: otherProp.proposalId,
        totalAmountMicroUsd: 20_000n,
        runCount: 2,
        keyPrefix: 'f008-cross-prop',
        modelName: 'cand',
        workloadUnitKey: 'wl-canonical-1k',
      });
      await expectOpcErrorCode(
        recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f008-cand-cross-prop-deny',
          role: 'CANDIDATE',
          scopeRef,
          targetHash: seeded.candidateHash,
          proposalId: seeded.proposalId,
          workloadUnitKey: 'wl-canonical-1k',
          sampleSize: 2,
          observationWindowSeconds: 1,
          sourceKind: 'MEASURED_LEDGER',
          maintenanceMicroUsd: nonNegativeMicroUsd(0n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          usageEntryIds: otherPropRunsUsageIds,
          evidenceRefs: otherPropRunsUsageIds.map((id) => `usage_entry:${id}`),
        }),
        'FORBIDDEN',
      );

      // 2d. Caller-inflated sampleSize (1 distinct run, declaring sampleSize: 25) is REJECTED!
      const singleRunUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        envelopeId: extraEnv.result.envelopeId,
        scopeRef,
        targetHash: seeded.candidateHash,
        canaryProposalId: seeded.proposalId,
        totalAmountMicroUsd: 10_000n,
        runCount: 1,
        keyPrefix: 'f008-single-run',
        modelName: 'cand',
        workloadUnitKey: 'wl-canonical-1k',
      });
      await expectOpcErrorCode(
        recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f008-inflated-sample-deny',
          role: 'CANDIDATE',
          scopeRef,
          targetHash: seeded.candidateHash,
          proposalId: seeded.proposalId,
          workloadUnitKey: 'wl-canonical-1k',
          sampleSize: 25,
          observationWindowSeconds: 1,
          sourceKind: 'MEASURED_LEDGER',
          maintenanceMicroUsd: nonNegativeMicroUsd(0n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          usageEntryIds: singleRunUsageIds,
          evidenceRefs: singleRunUsageIds.map((id) => `usage_entry:${id}`),
        }),
        'FORBIDDEN',
      );

      // 2e. CANDIDATE measurement with sloSnapshotIds is REJECTED!
      const opWin = await registerOperationWindow(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f008-slo-win',
        name: 'F008 SLO Window',
        businessScope: scopeRef,
        windowDays: 30,
        baselineRef: 'v1.0.0',
        metricPolicyVersion: 'slo-v1',
        objectives: {
          minRequiredSamples: 1,
          sloTargetSuccessBps: 9000,
          maxUnknownRateBps: 500,
          maxP95Ms: 500,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: proposer.result.principalId,
        evaluatorPrincipalId: verifier.result.principalId,
        startImmediately: false,
      });
      const activeWin = await transitionOperationWindow(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f008-slo-win-act',
        windowId: opWin.result.windowId,
        expectedVersion: 1,
        nextStatus: 'ACTIVE',
      });
      const sloSnap = await captureSloObservationSnapshot(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f008-slo-snap',
        windowId: opWin.result.windowId,
        cutoffAt: new Date(Date.parse(activeWin.result.startedAtIso!) + 5_000).toISOString(),
        allHardGatesPassed: true,
      });
      await expectOpcErrorCode(
        recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f008-cand-slo-deny',
          role: 'CANDIDATE',
          scopeRef,
          targetHash: seeded.candidateHash,
          proposalId: seeded.proposalId,
          workloadUnitKey: 'wl-canonical-1k',
          sampleSize: 1,
          observationWindowSeconds: 1,
          sourceKind: 'MEASURED_LEDGER',
          maintenanceMicroUsd: nonNegativeMicroUsd(0n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          usageEntryIds: singleRunUsageIds,
          sloSnapshotIds: [sloSnap.result.snapshotId],
          evidenceRefs: [
            ...singleRunUsageIds.map((id) => `usage_entry:${id}`),
            `slo_snapshot:${sloSnap.result.snapshotId}`,
          ],
        }),
        'FORBIDDEN',
      );

      // 3. Mismatched workloadUnitKey is rejected (FORBIDDEN)
      const mismatchUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        envelopeId: extraEnv.result.envelopeId,
        scopeRef,
        targetHash: seeded.candidateHash,
        canaryProposalId: seeded.proposalId,
        totalAmountMicroUsd: 20_000n,
        runCount: 25,
        keyPrefix: 'f008-mm-cohort',
        modelName: 'cand',
        workloadUnitKey: 'wl-other-incompatible',
      });
      const nonPosUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        envelopeId: extraEnv.result.envelopeId,
        scopeRef,
        targetHash: seeded.candidateHash,
        canaryProposalId: seeded.proposalId,
        totalAmountMicroUsd: 280_000n,
        runCount: 25,
        keyPrefix: 'f008-np-cohort',
        modelName: 'cand',
        workloadUnitKey: 'wl-canonical-1k',
      });
      const smallSampleUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        envelopeId: extraEnv.result.envelopeId,
        scopeRef,
        targetHash: seeded.candidateHash,
        canaryProposalId: seeded.proposalId,
        totalAmountMicroUsd: 20_000n,
        runCount: 2,
        keyPrefix: 'f008-ss-cohort',
        modelName: 'cand',
        workloadUnitKey: 'wl-canonical-1k',
      });

      const mismatchCand = await recordCostMeasurement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f008-mm-cand',
        role: 'CANDIDATE',
        scopeRef,
        targetHash: seeded.candidateHash,
        proposalId: seeded.proposalId,
        workloadUnitKey: 'wl-other-incompatible',
        sampleSize: 25,
        observationWindowSeconds: 1,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(10_000n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: mismatchUsageIds,
        evidenceRefs: mismatchUsageIds.map((id) => `usage_entry:${id}`),
      });
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'f008-mm-dec',
          proposalId: seeded.proposalId,
          attestationId: seeded.attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: seeded.baselineMeasurementId,
          candidateMeasurementId: mismatchCand.result.measurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );

      // 4. Insufficient sampleSize (< minRequiredSamples) is rejected (FORBIDDEN)
      const smallSampleCand = await recordCostMeasurement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f008-ss-cand',
        role: 'CANDIDATE',
        scopeRef,
        targetHash: seeded.candidateHash,
        proposalId: seeded.proposalId,
        workloadUnitKey: 'wl-canonical-1k',
        sampleSize: 2,
        observationWindowSeconds: 1,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(10_000n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: smallSampleUsageIds,
        evidenceRefs: smallSampleUsageIds.map((id) => `usage_entry:${id}`),
      });
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'f008-ss-dec',
          proposalId: seeded.proposalId,
          attestationId: seeded.attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: seeded.baselineMeasurementId,
          candidateMeasurementId: smallSampleCand.result.measurementId,
          minRequiredSamples: 10,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );

      // 5. DB-derived MEASURED_LEDGER where candidateTotal >= baselineTotal (25k + 15k + 280k = 320k >= 300k) is rejected
      const nonPosCand = await recordCostMeasurement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f008-np-cand',
        role: 'CANDIDATE',
        scopeRef,
        targetHash: seeded.candidateHash,
        proposalId: seeded.proposalId,
        workloadUnitKey: 'wl-canonical-1k',
        sampleSize: 25,
        observationWindowSeconds: 1,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(0n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: nonPosUsageIds,
        evidenceRefs: nonPosUsageIds.map((id) => `usage_entry:${id}`),
      });
      const nonPosErr = await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'f008-np-dec',
          proposalId: seeded.proposalId,
          attestationId: seeded.attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: seeded.baselineMeasurementId,
          candidateMeasurementId: nonPosCand.result.measurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(nonPosErr.message).toMatch(/no_positive_full_cost_net_savings_vs_baseline/);

      // 6. Valid cohort-bound pre-canary trial runs (canaryProposalId + executedReleaseHash, 25 runs >= minRequiredSamples: 10)
      //    pass CANARY -> live canary runs (canaryRolloutId + executedReleaseHash) pass PROMOTE with exact DB-derived netSavingsMicroUsd!
      const canaryOk = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f008-canary-ok',
        proposalId: seeded.proposalId,
        attestationId: seeded.attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: seeded.baselineMeasurementId,
        candidateMeasurementId: seeded.candidateMeasurementId,
        minRequiredSamples: 10,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      expect(canaryOk.result.netSavingsMicroUsd).toBe(microUsd(200_000n));
      const liveRolloutId = canaryOk.result.rollout!.rolloutId;

      await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f008-tel-ok',
        rolloutId: liveRolloutId,
        requestedTrafficBps: 1_000,
        sampleSize: 25,
        observedPasses: 25,
        unknownCount: 0,
        errorBudgetRemainingBps: 980,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(2_000n),
      });

      // Live canary cohort runs bound via canaryRolloutId + executedReleaseHash (25 distinct runs totaling 35_000n)
      const liveCanaryUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        envelopeId: extraEnv.result.envelopeId,
        scopeRef,
        targetHash: seeded.candidateHash,
        canaryRolloutId: liveRolloutId,
        canaryWorkerEpoch: 1,
        totalAmountMicroUsd: 35_000n,
        runCount: 25,
        keyPrefix: 'f008-live-canary-cohort',
        modelName: 'cand-live',
        workloadUnitKey: 'wl-canonical-1k',
      });
      const liveCanaryMeas = await recordCostMeasurement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f008-live-cand-meas',
        role: 'CANDIDATE',
        scopeRef,
        targetHash: seeded.candidateHash,
        proposalId: seeded.proposalId,
        workloadUnitKey: 'wl-canonical-1k',
        sampleSize: 25,
        observationWindowSeconds: 1,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(20_000n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: liveCanaryUsageIds,
        evidenceRefs: liveCanaryUsageIds.map((id) => `usage_entry:${id}`),
      });
      expect(liveCanaryMeas.result.sampleSize).toBe(25);
      expect(liveCanaryMeas.result.directExecutionMicroUsd).toBe(microUsd(35_000n));

      const promoteOk = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f008-promote-ok',
        proposalId: seeded.proposalId,
        attestationId: seeded.attestationId,
        decision: 'PROMOTE',
        currentBaselineHash: baselineHash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: seeded.baselineMeasurementId,
        candidateMeasurementId: liveCanaryMeas.result.measurementId,
        minRequiredSamples: 10,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      expect(promoteOk.result.rollout!.status).toBe('PROMOTED');
      // 300_000 - (25_000 + 15_000 + 35_000 + 20_000) = 205_000n
      expect(promoteOk.result.netSavingsMicroUsd).toBe(microUsd(205_000n));

      const decisions = await listReleaseDecisions(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        proposalId: seeded.proposalId,
        decision: 'PROMOTE',
      });
      expect(decisions.result).toHaveLength(1);
      expect(decisions.result[0]!.netSavingsMicroUsd).toBe(microUsd(205_000n));
      expect(decisions.result[0]!.fullCostComparison).toMatchObject({
        baselineMeasurementId: seeded.baselineMeasurementId,
        candidateMeasurementId: liveCanaryMeas.result.measurementId,
        workloadUnitKey: 'wl-canonical-1k',
        baselineFullCostMicroUsd: '300000',
        candidateTotalFullCostMicroUsd: '95000',
        netSavingsMicroUsd: '205000',
      });
    });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('B4 F-012: HALTED_MIGRATION after a prior promotion resolves baseline targetHash and artifactRef/artifactSha256 atomically as one binding without cross-release mismatch', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-b4-f012-art-'));

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const scopeRef = 'packages/runtime/src/context/f012-atomic-binding.ts';

        const company = await bootstrapCompany(pool, {
          companyName: 'B4 F-012 Atomic Binding Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b4-f012-boot',
        });

        const proposer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f012-prop',
          kind: 'agent',
          name: 'F012 Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const implementer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f012-impl',
          kind: 'agent',
          name: 'F012 Implementer',
          permissions: ['org.request.route', 'view.query'],
        });
        const verifier = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f012-ver',
          kind: 'service',
          name: 'F012 Verifier',
          permissions: ['step.verify', 'view.query'],
        });
        const approver = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'b4-f012-app',
          kind: 'human',
          name: 'F012 Approver',
          permissions: ['capability.publish', 'org.request.route', 'view.query'],
        });

        const h0Source = DEFAULT_BUILTIN_TS_BASELINE_SOURCE;
        const h0Hash = sha256Hex(h0Source);
        const h0Art = await artifactStore.writeContent({
          companyId: company.companyId,
          logicalId: 'baselines/f012/rel-h0.ts',
          bytes: h0Source,
        });

        await registerSystemScopeBaseline(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'b4-f012-base-h0',
          scopeRef,
          baselineHash: h0Hash,
          activeReleaseRef: 'rel-h0',
          artifactRef: h0Art.storageRef,
          artifactSha256: h0Art.contentHash,
        });

        // Promote P1 -> active baseline becomes (H1, art_H1, sha_H1) while previous_baseline_hash is H0.
        const p1 = await seedFindingAndProposalBuildVerify(pool, bus, {
          companyId: company.companyId,
          founderPrincipalId: company.founderPrincipalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          verifierPrincipalId: verifier.result.principalId,
          artifactStore,
          scopeRef,
          baselineHash: h0Hash,
          baselineSource: h0Source,
          registerBaseline: false,
          variantTag: 'f012-p1',
          keyPrefix: 'b4-f012-p1',
        });

        const p1Canary = await issueSystemReleaseDecision(
          bus,
          {
            companyId: company.companyId,
            actorPrincipalId: approver.result.principalId,
            idempotencyKey: 'b4-f012-p1-canary',
            proposalId: p1.proposalId,
            attestationId: p1.attestationId,
            decision: 'CANARY',
            expiresAtIso: '2099-01-01T00:00:00.000Z',
            rolloutPolicy: { initialTrafficBps: 500 },
            baselineMeasurementId: p1.baselineMeasurementId,
            candidateMeasurementId: p1.candidateMeasurementId,
            minRequiredSamples: 10,
            qualityNonInferior: true,
            securityGatesPassed: true,
          },
          { artifactStore },
        );
        await recordCanaryTelemetryAndGuard(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'b4-f012-p1-healthy-tel',
          rolloutId: p1Canary.result.rollout!.rolloutId,
          requestedTrafficBps: 1000,
          sampleSize: 20,
          observedPasses: 20,
          unknownCount: 0,
          errorBudgetRemainingBps: 950,
          sloBreached: false,
          securityAlert: false,
          qualityRegression: false,
          incompatibleDataMigration: false,
          incrementalCostMicroUsd: microUsd(1_000n),
        });
        const p1Prom = await issueSystemReleaseDecision(
          bus,
          {
            companyId: company.companyId,
            actorPrincipalId: approver.result.principalId,
            idempotencyKey: 'b4-f012-p1-promote',
            proposalId: p1.proposalId,
            attestationId: p1.attestationId,
            decision: 'PROMOTE',
            expiresAtIso: '2099-01-01T00:00:00.000Z',
            rolloutPolicy: { initialTrafficBps: 500 },
            baselineMeasurementId: p1.baselineMeasurementId,
            candidateMeasurementId: p1.candidateMeasurementId,
            minRequiredSamples: 10,
            qualityNonInferior: true,
            securityGatesPassed: true,
          },
          { artifactStore },
        );
        expect(p1Prom.result.rollout!.status).toBe('PROMOTED');

        const h1Hash = p1.candidateHash;
        const h1BaselineRow = await pool.query<{
          readonly current_baseline_hash: string;
          readonly previous_baseline_hash: string | null;
          readonly active_artifact_ref: string | null;
          readonly active_artifact_sha256: string | null;
        }>(
          `SELECT current_baseline_hash, previous_baseline_hash, active_artifact_ref, active_artifact_sha256
           FROM opc.system_scope_baseline
           WHERE company_id = $1 AND scope_ref = $2`,
          [company.companyId, scopeRef],
        );
        expect(h1BaselineRow.rows[0]?.current_baseline_hash).toBe(h1Hash);
        expect(h1BaselineRow.rows[0]?.previous_baseline_hash).toBe(h0Hash);
        const h1ArtRef = h1BaselineRow.rows[0]!.active_artifact_ref!;
        const h1ArtSha = h1BaselineRow.rows[0]!.active_artifact_sha256!;
        expect(h1ArtRef).not.toBe(h0Art.storageRef);

        // Start P2 on top of H1 with incompatible migration -> HALTED_MIGRATION.
        const p2 = await seedFindingAndProposalBuildVerify(pool, bus, {
          companyId: company.companyId,
          founderPrincipalId: company.founderPrincipalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          verifierPrincipalId: verifier.result.principalId,
          artifactStore,
          scopeRef,
          baselineHash: h1Hash,
          baselineSource: h0Source,
          registerBaseline: false,
          dataMigrationCompatible: false,
          variantTag: 'f012-p2',
          keyPrefix: 'b4-f012-p2',
        });

        const p2Canary = await issueSystemReleaseDecision(
          bus,
          {
            companyId: company.companyId,
            actorPrincipalId: approver.result.principalId,
            idempotencyKey: 'b4-f012-p2-canary',
            proposalId: p2.proposalId,
            attestationId: p2.attestationId,
            decision: 'CANARY',
            expiresAtIso: '2099-01-01T00:00:00.000Z',
            rolloutPolicy: { initialTrafficBps: 500 },
            baselineMeasurementId: p2.baselineMeasurementId,
            candidateMeasurementId: p2.candidateMeasurementId,
            minRequiredSamples: 10,
            qualityNonInferior: true,
            securityGatesPassed: true,
          },
          { artifactStore },
        );

        // Trigger HALTED_MIGRATION on P2 (incompatible data migration).
        const haltRes = await recordCanaryTelemetryAndGuard(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'b4-f012-p2-breach',
          rolloutId: p2Canary.result.rollout!.rolloutId,
          requestedTrafficBps: 500,
          sampleSize: 20,
          observedPasses: 20,
          unknownCount: 0,
          errorBudgetRemainingBps: 900,
          sloBreached: false,
          securityAlert: false,
          qualityRegression: false,
          incompatibleDataMigration: true,
          incrementalCostMicroUsd: microUsd(1_000n),
        });
        expect(haltRes.result.rollout.status).toBe('HALTED_MIGRATION');

        // Resolve runtime route: MUST pair H1 hash with H1 artifact atomically (NEVER H0 hash + H1 artifact!).
        const route = await resolveCanaryRuntimeTarget(
          pool,
          company.companyId,
          scopeRef,
          'f012-routing-key-1',
        );
        expect(route.selectedTarget).toBe('BASELINE');
        expect(route.migrationHalted).toBe(true);
        expect(route.scopeHalted).toBe(false);
        expect(route.trafficBps).toBe(0);
        expect(route.targetHash).toBe(h1Hash);
        expect(route.artifactRef).toBe(h1ArtRef);
        expect(route.artifactSha256).toBe(h1ArtSha);
      });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 60_000);
});
