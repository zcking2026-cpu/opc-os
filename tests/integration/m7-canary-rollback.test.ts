import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
  acquireComputeLease,
  createSystemChangeProposal,
  executeManualSystemRollback,
  executeStagingPatchBuild,
  issueSystemReleaseDecision,
  listCanaryRollouts,
  listCanaryTelemetry,
  listReleaseDecisions,
  listRollbackLogs,
  recordCanaryTelemetryAndGuard,
  recordComputeTerminationEvidence,
  recordCostMeasurement,
  registerComputePool,
  registerSystemScopeBaseline,
  releaseComputeLease,
  runCombinedRegressionAttestation,
  runSelfDiagnosisScan,
  updateComputePoolObservation,
  verifyStagingBuildAttestation,
  type StagingCiVerificationPort,
  type StagingPatchSandboxPort,
} from '../../packages/evolution/src/index.js';
import { LocalArtifactStore } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
  openEnvelope,
  settleUsage,
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { registerTechDebtItem } from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  nonNegativeMicroUsd,
  type BuildAttestationId,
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

async function countDeniedAudits(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1 AND decision = 'DENY'`,
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function countCommandReceipts(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function countOutboxEvents(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.outbox_event WHERE company_id = $1',
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

function makeCleanStagingRunner(
  scopeRef: string,
  rdCostMicroUsd: bigint,
): StagingPatchSandboxPort {
  const sourceContent = [
    `// Candidate patch for ${scopeRef}`,
    'export function normalizeWhitespace(text: string): string {',
    '  return text.trim().replace(/\\s+/g, " ");',
    '}',
    '',
  ].join('\n');
  const baseLines = DEFAULT_BUILTIN_TS_BASELINE_SOURCE.trimEnd().split('\n');
  const candLines = sourceContent.trimEnd().split('\n');
  const unifiedDiff = [
    `diff --git a/${scopeRef} b/${scopeRef}`,
    `--- a/${scopeRef}`,
    `+++ b/${scopeRef}`,
    `@@ -1,${baseLines.length} +1,${candLines.length} @@`,
    ...baseLines.map((line) => `-${line}`),
    ...candLines.map((line) => `+${line}`),
    '',
  ].join('\n');

  return {
    resolveBaselineSource: async () => DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
    runStagingBuild: async (req) => ({
      status: 'completed',
      clientRequestKey: req.clientRequestKey,
      unifiedDiff,
      sourceContent,
      sandboxImageDigest: 'sha256:m7-canary-test-image-digest',
      networkMode: 'none',
      prodCredsPresent: false,
      touchedPaths: [scopeRef],
      rdCostMicroUsd: nonNegativeMicroUsd(rdCostMicroUsd),
      testResult: { passed: true, networkMode: 'none', prodCredsPresent: false },
    }),
  };
}

function makeCleanCiVerifier(ciCostMicroUsd: bigint): StagingCiVerificationPort {
  return {
    resolveBaselineSource: async () => DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
    verifyCandidateInSandbox: async (req) => ({
      sampleSize: 10,
      observedPasses: 10,
      unknownCount: 0,
      verdict: 'PASS',
      networkMode: 'none',
      prodCredsPresent: false,
      sandboxImageDigest: req.sandboxImageDigest,
      ciCostMicroUsd: nonNegativeMicroUsd(ciCostMicroUsd),
      logs: 'clean ci pass',
    }),
  };
}

async function seedCohortMeasuredUsage(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly envelopeId: EnvelopeId;
    readonly scopeRef: string;
    readonly targetHash: string;
    readonly canaryProposalId?: SystemChangeProposalId;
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
      executedReleaseHash: params.targetHash,
      ...(params.canaryProposalId !== undefined
        ? { canaryProposalId: params.canaryProposalId }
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
      executedReleaseHash: params.targetHash,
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

async function recordMeasuredCostPair(
  pool: TestPool,
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly scopeRef: string;
    readonly baselineHash: string;
    readonly candidateHash: string;
    readonly proposalId: SystemChangeProposalId;
    readonly keyPrefix: string;
    readonly baselineDirectMicroUsd: bigint;
    readonly candidateDirectMicroUsd: bigint;
    readonly candidateMaintenanceMicroUsd: bigint;
    readonly workloadUnitKey?: string;
  },
): Promise<{ readonly baselineMeasurementId: string; readonly candidateMeasurementId: string }> {
  const accountRes = await pool.query<{ readonly id: string }>(
    'SELECT id FROM opc.budget_account WHERE company_id = $1 LIMIT 1',
    [params.companyId],
  );
  const env = await openEnvelope(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-cost-env`,
    accountId: accountRes.rows[0]!.id as never,
    label: `${params.keyPrefix}-cost-env`,
    capMicroUsd: microUsd(2_000_000n),
  });
  const workloadUnitKey = params.workloadUnitKey ?? `${params.keyPrefix}-workload-1k`;
  const baseUsageIds = await seedCohortMeasuredUsage(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    envelopeId: env.result.envelopeId,
    scopeRef: params.scopeRef,
    targetHash: params.baselineHash,
    totalAmountMicroUsd: params.baselineDirectMicroUsd,
    runCount: 20,
    keyPrefix: `${params.keyPrefix}-base-cohort`,
    modelName: 'baseline-model',
    workloadUnitKey,
  });
  const candUsageIds = await seedCohortMeasuredUsage(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    envelopeId: env.result.envelopeId,
    scopeRef: params.scopeRef,
    targetHash: params.candidateHash,
    canaryProposalId: params.proposalId,
    totalAmountMicroUsd: params.candidateDirectMicroUsd,
    runCount: 20,
    keyPrefix: `${params.keyPrefix}-cand-cohort`,
    modelName: 'candidate-model',
    workloadUnitKey,
  });

  const baseRec = await recordCostMeasurement(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-cost-base`,
    role: 'BASELINE',
    scopeRef: params.scopeRef,
    targetHash: params.baselineHash,
    workloadUnitKey,
    sampleSize: 20,
    observationWindowSeconds: 1,
    sourceKind: 'MEASURED_LEDGER',
    maintenanceMicroUsd: nonNegativeMicroUsd(0n),
    humanMinutes: 0,
    humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
    usageEntryIds: baseUsageIds,
    evidenceRefs: baseUsageIds.map((id) => `usage_entry:${id}`),
  });
  const candRec = await recordCostMeasurement(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-cost-cand`,
    role: 'CANDIDATE',
    scopeRef: params.scopeRef,
    targetHash: params.candidateHash,
    proposalId: params.proposalId,
    workloadUnitKey,
    sampleSize: 20,
    observationWindowSeconds: 1,
    sourceKind: 'MEASURED_LEDGER',
    maintenanceMicroUsd: nonNegativeMicroUsd(params.candidateMaintenanceMicroUsd),
    humanMinutes: 0,
    humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
    usageEntryIds: candUsageIds,
    evidenceRefs: candUsageIds.map((id) => `usage_entry:${id}`),
  });
  return {
    baselineMeasurementId: baseRec.result.measurementId,
    candidateMeasurementId: candRec.result.measurementId,
  };
}

async function seedExperimentProposalAndAttestation(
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
    readonly keyPrefix: string;
    readonly costCapMicroUsd?: bigint;
    readonly trafficCapBps?: number;
    readonly mutexGroup?: string | null;
    readonly coupledSubsystems?: readonly string[];
    readonly dataMigrationCompatible?: boolean;
    readonly rdCostMicroUsd?: bigint;
    readonly ciCostMicroUsd?: bigint;
    readonly baselineDirectMicroUsd?: bigint;
    readonly candidateDirectMicroUsd?: bigint;
    readonly candidateMaintenanceMicroUsd?: bigint;
  },
): Promise<{
  readonly proposalId: SystemChangeProposalId;
  readonly attestationId: BuildAttestationId;
  readonly baselineHash: string;
  readonly candidateHash: string;
  readonly baselineMeasurementId: string;
  readonly candidateMeasurementId: string;
}> {
  const baseArt = await params.artifactStore.writeContent({
    companyId: params.companyId,
    logicalId: `baselines/${params.keyPrefix}/v1.9.0.ts`,
    bytes: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
  });
  await registerSystemScopeBaseline(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-baseline-reg`,
    scopeRef: params.scopeRef,
    baselineHash: params.baselineHash,
    activeReleaseRef: 'v1.9.0',
    artifactRef: baseArt.storageRef,
    artifactSha256: baseArt.contentHash,
  });

  await registerTechDebtItem(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-debt`,
    assetRef: params.scopeRef,
    assetKind: 'MODULE',
    criticality: 'CRITICAL_GUARD',
    ownerPrincipalId: params.founderPrincipalId,
    purpose: `High upkeep hotspot on ${params.scopeRef}`,
    maintenanceCommitment: 'Weekly check',
    exitCriteria: 'Automate normalization',
    upkeepCostMicroUsd: microUsd(400_000n),
  });

  const scan = await runSelfDiagnosisScan(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.proposerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-scan`,
    costAnomalyThresholdMicroUsd: microUsd(100_000n),
  });
  const matchingFinding =
    scan.result.findings.find((f) => f.evidenceRefs.includes(params.scopeRef)) ??
    scan.result.findings[0]!;

  const prop = await createSystemChangeProposal(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.proposerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-prop`,
    findingId: matchingFinding.findingId,
    title: `Proposal ${params.keyPrefix}`,
    baseRelease: 'v1.9.0',
    baselineHash: params.baselineHash,
    scopeRef: params.scopeRef,
    ...(params.mutexGroup !== undefined ? { mutexGroup: params.mutexGroup } : {}),
    ...(params.coupledSubsystems !== undefined
      ? { coupledSubsystems: params.coupledSubsystems }
      : {}),
    riskLevel: 'HIGH',
    evidenceRefs: [...matchingFinding.evidenceRefs],
    targetMetrics: { p95TargetMs: 150, expectedSavingsMicroUsd: '120000' },
    costCapMicroUsd: microUsd(params.costCapMicroUsd ?? 500_000n),
    trafficCapBps: params.trafficCapBps ?? 2_000,
    rollbackPlan: {
      previousReleaseRef: 'v1.8.9',
      dataMigrationCompatible: params.dataMigrationCompatible ?? true,
    },
    proposerPrincipalId: params.proposerPrincipalId,
    implementerPrincipalId: params.implementerPrincipalId,
  });

  const rdCost = params.rdCostMicroUsd ?? 60_000n;
  const ciCost = params.ciCostMicroUsd ?? 40_000n;

  const built = await executeStagingPatchBuild(
    bus,
    {
      stagingRunner: makeCleanStagingRunner(params.scopeRef, rdCost),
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
  const receipt = built.result.buildReceipt!;

  const verified = await verifyStagingBuildAttestation(
    bus,
    {
      ciVerifier: makeCleanCiVerifier(ciCost),
      artifactStore: params.artifactStore,
    },
    {
      companyId: params.companyId,
      actorPrincipalId: params.verifierPrincipalId,
      idempotencyKey: `${params.keyPrefix}-verify`,
      proposalId: prop.result.proposalId,
      unifiedDiff: receipt.unifiedDiff,
      sourceDigest: receipt.sourceDigest,
      dependenciesLockDigest: receipt.dependenciesLockDigest,
      sandboxImageDigest: receipt.sandboxImageDigest,
      rdCostMicroUsd: receipt.rdCostMicroUsd,
      ciCostMicroUsd: nonNegativeMicroUsd(ciCost),
    },
  );

  expect(verified.result.attestation.verdict).toBe('PASS');
  expect(verified.result.proposal.status).toBe('EXPERIMENT');

  const candidateHash = verified.result.attestation.candidateHash;
  const measurements = await recordMeasuredCostPair(pool, bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    scopeRef: params.scopeRef,
    baselineHash: params.baselineHash,
    candidateHash,
    proposalId: prop.result.proposalId,
    keyPrefix: params.keyPrefix,
    baselineDirectMicroUsd: params.baselineDirectMicroUsd ?? 300_000n,
    candidateDirectMicroUsd: params.candidateDirectMicroUsd ?? 50_000n,
    candidateMaintenanceMicroUsd: params.candidateMaintenanceMicroUsd ?? 60_000n,
  });

  return {
    proposalId: prop.result.proposalId,
    attestationId: verified.result.attestation.attestationId,
    baselineHash: params.baselineHash,
    candidateHash,
    baselineMeasurementId: measurements.baselineMeasurementId,
    candidateMeasurementId: measurements.candidateMeasurementId,
  };
}

describe('M7 Task 5: 3-Domain SoD Release Decisions, baselineHash Drift, R-05 Full-Cost Gate & Canary Auto-Rollback', () => {
  it('enforces human-only PublishCapability, 3-domain SoD, baselineHash drift, expiry/revocation/security/R-05 cost inclusion, and telemetry-gated promotion', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-cr-t1-'));
    const artifactStore = new LocalArtifactStore(tempStoreDir);
    try {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'M7 Canary Release Alpha',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-rel-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'M7 Canary Release Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-rel-b',
      });
      const bus = new CommandBus(pool);

      const proposerAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-prop-agent',
        kind: 'agent',
        name: 'Proposer Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const implementerAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-impl-agent',
        kind: 'agent',
        name: 'Implementer Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const rogueAgentApprover = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-rogue-agent',
        kind: 'agent',
        name: 'Rogue Agent Approver',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });
      const verifierService = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-verifier-svc',
        kind: 'service',
        name: 'Independent Verifier Service',
        permissions: ['step.verify', 'capability.publish', 'view.query'],
      });
      const humanProposer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-human-proposer',
        kind: 'human',
        name: 'Human Proposer',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });
      const humanImplementer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-human-impl',
        kind: 'human',
        name: 'Human Implementer',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });
      const humanVerifier = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-human-verifier',
        kind: 'human',
        name: 'Human Verifier',
        permissions: ['step.verify', 'capability.publish', 'view.query'],
      });
      const humanApprover = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-human-approver',
        kind: 'human',
        name: 'Human Release Approver',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
      const scopeRef = 'packages/runtime/src/context/window-trimmer.ts';
      const seededMain = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: companyA.companyId,
        founderPrincipalId: companyA.founderPrincipalId,
        proposerPrincipalId: proposerAgent.result.principalId,
        implementerPrincipalId: implementerAgent.result.principalId,
        verifierPrincipalId: verifierService.result.principalId,
        artifactStore,
        scopeRef,
        baselineHash,
        keyPrefix: 'rel-main',
        costCapMicroUsd: 500_000n,
        trafficCapBps: 2_000,
        rdCostMicroUsd: 60_000n,
        ciCostMicroUsd: 40_000n,
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 50_000n,
        candidateMaintenanceMicroUsd: 60_000n,
      });
      const { proposalId, attestationId, baselineMeasurementId, candidateMeasurementId } =
        seededMain;

      const futureIso = '2099-01-01T00:00:00.000Z';
      const pastIso = '2020-01-01T00:00:00.000Z';

      // 1. Agent actor blocked FORBIDDEN + DENY audit even with capability.publish grant
      const deniesBeforeAgent = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: rogueAgentApprover.result.principalId,
          idempotencyKey: 'dec-agent-blocked',
          proposalId,
          attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeAgent + 1);

      // 2. Service actor blocked FORBIDDEN + DENY audit even with capability.publish grant (strict human-only!)
      const deniesBeforeService = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: verifierService.result.principalId,
          idempotencyKey: 'dec-service-blocked',
          proposalId,
          attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeService + 1);

      // 3. Cross-tenant actor blocked NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'dec-cross-tenant',
          proposalId,
          attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 4. 3-Domain SoD collusion checks (approver === proposer, approver === implementer, approver === verifier)
      const sodSeed = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: companyA.companyId,
        founderPrincipalId: companyA.founderPrincipalId,
        proposerPrincipalId: humanProposer.result.principalId,
        implementerPrincipalId: humanImplementer.result.principalId,
        verifierPrincipalId: humanVerifier.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/context/sod-check.ts',
        baselineHash,
        keyPrefix: 'rel-sod',
      });
      for (const colludingApprover of [
        { label: 'proposer', id: humanProposer.result.principalId },
        { label: 'implementer', id: humanImplementer.result.principalId },
        { label: 'verifier', id: humanVerifier.result.principalId },
      ]) {
        const deniesBeforeSod = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          issueSystemReleaseDecision(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: colludingApprover.id,
            idempotencyKey: `dec-sod-${colludingApprover.label}`,
            proposalId: sodSeed.proposalId,
            attestationId: sodSeed.attestationId,
            decision: 'CANARY',
            currentBaselineHash: baselineHash,
            expiresAtIso: futureIso,
            rolloutPolicy: { initialTrafficBps: 500 },
            baselineMeasurementId: sodSeed.baselineMeasurementId,
            candidateMeasurementId: sodSeed.candidateMeasurementId,
            qualityNonInferior: true,
            securityGatesPassed: true,
          }, { artifactStore }),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeSod + 1);
      }

      // 5. baselineHash drift -> CONFLICT_CAS + DENY audit
      const deniesBeforeDrift = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'dec-baseline-drift',
          proposalId,
          attestationId,
          decision: 'CANARY',
          currentBaselineHash: sha256Hex('drifted-baseline-v1.9.1'),
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'CONFLICT_CAS',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeDrift + 1);

      // 6. Expired expiresAtIso -> FORBIDDEN + DENY audit
      const deniesBeforeExp = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'dec-expired',
          proposalId,
          attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: pastIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeExp + 1);

      // 7. Revoked attestation flag -> FORBIDDEN + DENY audit
      const deniesBeforeRevoked = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'dec-att-revoked',
          proposalId,
          attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          attestationRevoked: true,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeRevoked + 1);

      // 8. Security gate failure cannot be offset by cost savings -> FORBIDDEN + DENY audit
      const deniesBeforeSec = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'dec-sec-fail',
          proposalId,
          attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: false,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeSec + 1);

      // 9. R-05 authoritative R&D + CI inclusion check:
      //    baseline=200_000, candidate maintenance(60_000)+exec(50_000)=110_000 looks cheaper on paper,
      //    but authoritative rdCost(60_000) + ciCost(40_000) = 100_000 pushes candidate full cost to 210_000 (> 200_000)!
      const envForLowBase = await openEnvelope(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-main-lowbase-env',
        accountId: companyA.budgetAccountId,
        label: 'rel-main-lowbase-env',
        capMicroUsd: microUsd(1_000_000n),
      });
      const lowBaseUsageIds = await seedCohortMeasuredUsage(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        envelopeId: envForLowBase.result.envelopeId,
        scopeRef,
        targetHash: baselineHash,
        totalAmountMicroUsd: 200_000n,
        runCount: 20,
        keyPrefix: 'rel-main-lowbase-cohort',
        modelName: 'baseline-model',
        workloadUnitKey: 'rel-main-workload-1k',
      });
      const lowBaselineMeasurement = await recordCostMeasurement(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rel-main-lowbase-cost',
        role: 'BASELINE',
        scopeRef,
        targetHash: baselineHash,
        workloadUnitKey: 'rel-main-workload-1k',
        sampleSize: 20,
        observationWindowSeconds: 1,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(0n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: lowBaseUsageIds,
        evidenceRefs: lowBaseUsageIds.map((id) => `usage_entry:${id}`),
      });
      const deniesBeforeCost = await countDeniedAudits(pool, companyA.companyId);
      const costErr = await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'dec-r05-non-positive',
          proposalId,
          attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: lowBaselineMeasurement.result.measurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(costErr.message).toMatch(/no_positive_full_cost_net_savings_vs_baseline/);
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeCost + 1);

      // 10. Cannot skip CANARY directly to PROMOTE while proposal is EXPERIMENT
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'dec-skip-canary',
          proposalId,
          attestationId,
          decision: 'PROMOTE',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'INVALID_STATE_TRANSITION',
      );

      // 11. Valid human CANARY approval succeeds!
      //     baseline(300_000) - (rd(60_000) + ci(40_000) + maint(60_000) + exec(50_000)) = +90_000n net savings!
      const canaryDecision = await issueSystemReleaseDecision(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'dec-canary-ok',
        proposalId,
        attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: futureIso,
        initialTrafficBps: 500,
        rolloutPolicy: {
          initialTrafficBps: 500,
          maxStepBps: 500,
          minObservationSamples: 10,
          autoRollbackOnSloBreach: true,
        },
        baselineMeasurementId,
        candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });

      expect(canaryDecision.replayed).toBe(false);
      expect(canaryDecision.result.decision.decision).toBe('CANARY');
      expect(canaryDecision.result.netSavingsMicroUsd).toBe(microUsd(90_000n));
      expect(canaryDecision.result.decision.netSavingsMicroUsd).toBe(microUsd(90_000n));
      expect(canaryDecision.result.proposal.status).toBe('CANARY');
      expect(canaryDecision.result.rollout).not.toBeNull();
      expect(canaryDecision.result.rollout!.status).toBe('CANARY_ACTIVE');
      expect(canaryDecision.result.rollout!.currentTrafficBps).toBe(500);
      expect(canaryDecision.result.rollout!.cumulativeCostMicroUsd).toBe(microUsd(100_000n));
      expect(canaryDecision.result.rollout!.fencedWorkerEpoch).toBe(1n);

      // Idempotent replay revives exact BigInt fields
      const canaryReplay = await issueSystemReleaseDecision(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'dec-canary-ok',
        proposalId,
        attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: futureIso,
        initialTrafficBps: 500,
        rolloutPolicy: {
          initialTrafficBps: 500,
          maxStepBps: 500,
          minObservationSamples: 10,
          autoRollbackOnSloBreach: true,
        },
        baselineMeasurementId,
        candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      expect(canaryReplay.replayed).toBe(true);
      expect(typeof canaryReplay.result.netSavingsMicroUsd).toBe('bigint');
      expect(canaryReplay.result.netSavingsMicroUsd).toBe(microUsd(90_000n));
      expect(canaryReplay.result.rollout!.fencedWorkerEpoch).toBe(1n);

      // 12. Cannot PROMOTE before at least 1 healthy canary telemetry observation is recorded
      const deniesBeforeZeroTelemetry = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'dec-promote-no-telemetry',
          proposalId,
          attestationId,
          decision: 'PROMOTE',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeZeroTelemetry + 1);

      // Record healthy canary observation
      const obsRes = await recordCanaryTelemetryAndGuard(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'tel-before-promote',
        rolloutId: canaryDecision.result.rollout!.rolloutId,
        requestedTrafficBps: 500,
        sampleSize: 20,
        observedPasses: 20,
        unknownCount: 0,
        errorBudgetRemainingBps: 900,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(10_000n),
      });
      expect(obsRes.result.observation.actionTaken).toBe('CONTINUE');

      // 12b. qualityNonInferior: false blocks PROMOTE (FORBIDDEN + DENY audit)
      const deniesBeforeQualityPromote = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'dec-promote-quality-fail',
          proposalId,
          attestationId,
          decision: 'PROMOTE',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId,
          candidateMeasurementId,
          qualityNonInferior: false,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeQualityPromote + 1);

      // 13. Valid PROMOTE now succeeds and transitions rollout -> PROMOTED and proposal -> ACTIVE
      const promoteRes = await issueSystemReleaseDecision(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'dec-promote-ok',
        proposalId,
        attestationId,
        decision: 'PROMOTE',
        currentBaselineHash: baselineHash,
        expiresAtIso: futureIso,
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId,
        candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      expect(promoteRes.result.decision.decision).toBe('PROMOTE');
      expect(promoteRes.result.proposal.status).toBe('ACTIVE');
      expect(promoteRes.result.rollout!.status).toBe('PROMOTED');
      expect(promoteRes.result.rollout!.currentTrafficBps).toBe(2_000);

      // 14. REVOKE on an ACTIVE proposal with a PROMOTED rollout transitions ACTIVE -> QUARANTINED and PROMOTED -> QUARANTINED
      const revokeActiveRes = await issueSystemReleaseDecision(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'dec-revoke-active-promoted',
        proposalId,
        attestationId,
        decision: 'REVOKE',
        currentBaselineHash: baselineHash,
        expiresAtIso: futureIso,
        rolloutPolicy: { initialTrafficBps: 0 },
        qualityNonInferior: false,
        securityGatesPassed: true,
        reason: 'Post-promotion human revoke',
      });
      expect(revokeActiveRes.result.decision.decision).toBe('REVOKE');
      expect(revokeActiveRes.result.proposal.status).toBe('QUARANTINED');
      expect(revokeActiveRes.result.rollout!.status).toBe('QUARANTINED');
      expect(revokeActiveRes.result.rollout!.currentTrafficBps).toBe(0);
      expect(revokeActiveRes.result.rollout!.fencedWorkerEpoch).toBe(2n);
      expect(revokeActiveRes.result.rollbackLog).not.toBeNull();

      // 15. CANARY rejected with BUDGET_EXCEEDED + DENY audit when cumulative R&D + CI exceeds proposal.costCapMicroUsd
      const budgetSeed = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: companyA.companyId,
        founderPrincipalId: companyA.founderPrincipalId,
        proposerPrincipalId: proposerAgent.result.principalId,
        implementerPrincipalId: implementerAgent.result.principalId,
        verifierPrincipalId: verifierService.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/context/budget-overrun-canary.ts',
        baselineHash,
        keyPrefix: 'rel-budget-overrun',
        costCapMicroUsd: 100_000n,
        rdCostMicroUsd: 50_000n,
        ciCostMicroUsd: 40_000n,
        baselineDirectMicroUsd: 500_000n,
        candidateDirectMicroUsd: 20_000n,
        candidateMaintenanceMicroUsd: 20_000n,
      });
      const existingAttRow = await pool.query<{
        readonly candidate_hash: string;
        readonly source_digest: string;
        readonly diff_digest: string;
        readonly dependencies_lock_digest: string;
        readonly sandbox_image_digest: string;
      }>(
        `SELECT candidate_hash, source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest
         FROM opc.build_attestation WHERE id = $1`,
        [budgetSeed.attestationId],
      );
      const attMeta = existingAttRow.rows[0]!;
      await pool.query(
        `INSERT INTO opc.build_attestation (
           id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
           source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
           network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
           proposer_principal_id, implementer_principal_id, verifier_principal_id,
           sample_size, observed_passes, unknown_count, verdict,
           rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
         ) VALUES (
           $1, $2, $3, $4, $5, 'packages/runtime/src/context/budget-overrun-canary.ts',
           $6, $7, $8, $9,
           'none', false, true, '{}'::jsonb,
           $10, $11, $12,
           1, 0, 1, 'UNKNOWN',
           50000, 30000, $13
         )`,
        [
          randomUUID(),
          companyA.companyId,
          budgetSeed.proposalId,
          baselineHash,
          attMeta.candidate_hash,
          attMeta.source_digest,
          attMeta.diff_digest,
          attMeta.dependencies_lock_digest,
          attMeta.sandbox_image_digest,
          proposerAgent.result.principalId,
          implementerAgent.result.principalId,
          verifierService.result.principalId,
          sha256Hex('extra-unknown-ci-cost'),
        ],
      );
      const deniesBeforeBudgetCanary = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'dec-canary-budget-exceeded',
          proposalId: budgetSeed.proposalId,
          attestationId: budgetSeed.attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: budgetSeed.baselineMeasurementId,
          candidateMeasurementId: budgetSeed.candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'BUDGET_EXCEEDED',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeBudgetCanary + 1);
    });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('enforces mutex_group overlap exclusivity (ADV-11), human REJECT, and human REVOKE with worker fencing', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-cr-t2-'));
    const artifactStore = new LocalArtifactStore(tempStoreDir);
    try {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const company = await bootstrapCompany(pool, {
        companyName: 'M7 Mutex & Revoke Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-mutex',
      });
      const bus = new CommandBus(pool);

      const proposer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'mtx-prop',
        kind: 'agent',
        name: 'Proposer',
        permissions: ['org.request.route', 'view.query'],
      });
      const implementer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'mtx-impl',
        kind: 'agent',
        name: 'Implementer',
        permissions: ['org.request.route', 'view.query'],
      });
      const verifier = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'mtx-ver',
        kind: 'service',
        name: 'Verifier',
        permissions: ['step.verify', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'mtx-app',
        kind: 'human',
        name: 'Approver',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'mtx-worker',
        kind: 'agent',
        name: 'Canary Worker',
        permissions: ['task.create', 'task.transition', 'step.claim', 'step.result.submit'],
      });

      const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
      const p1 = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/routing/slot-a.ts',
        baselineHash,
        mutexGroup: 'routing-compute-mutex',
        coupledSubsystems: ['routing'],
        keyPrefix: 'mtx-p1',
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 40_000n,
        candidateMaintenanceMicroUsd: 50_000n,
      });
      const p2 = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/compute/slot-b.ts',
        baselineHash,
        mutexGroup: 'routing-compute-mutex',
        coupledSubsystems: ['compute'],
        keyPrefix: 'mtx-p2',
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 40_000n,
        candidateMaintenanceMicroUsd: 50_000n,
      });
      const p3 = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/context/reject-c.ts',
        baselineHash,
        keyPrefix: 'mtx-p3',
        baselineDirectMicroUsd: 120_000n,
        candidateDirectMicroUsd: 70_000n,
        candidateMaintenanceMicroUsd: 80_000n,
      });

      const futureIso = '2099-01-01T00:00:00.000Z';

      // Start CANARY on P1
      await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mtx-p1-canary',
        proposalId: p1.proposalId,
        attestationId: p1.attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: futureIso,
        rolloutPolicy: { initialTrafficBps: 400 },
        baselineMeasurementId: p1.baselineMeasurementId,
        candidateMeasurementId: p1.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });

      // Attempt CANARY on overlapping mutex P2 WITHOUT combinedRegressionAttestationId -> FORBIDDEN
      const deniesBeforeOverlap = await countDeniedAudits(pool, company.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'mtx-p2-overlap-deny',
          proposalId: p2.proposalId,
          attestationId: p2.attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 400 },
          baselineMeasurementId: p2.baselineMeasurementId,
          candidateMeasurementId: p2.candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, company.companyId)).toBe(deniesBeforeOverlap + 1);

      // Run real combined regression attestation covering [p1, p2] -> CANARY on overlapping P2 succeeds
      const combinedAtt = await runCombinedRegressionAttestation(bus, makeCleanCiVerifier(40_000n), {
        companyId: company.companyId,
        actorPrincipalId: verifier.result.principalId,
        idempotencyKey: 'mtx-comb-p1-p2',
        mutexGroup: 'routing-compute-mutex',
        proposalIds: [p1.proposalId, p2.proposalId],
      });
      const p2Canary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mtx-p2-overlap-allow',
        proposalId: p2.proposalId,
        attestationId: p2.attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: futureIso,
        combinedRegressionAttestationId: combinedAtt.result.attestationId,
        rolloutPolicy: { initialTrafficBps: 400 },
        baselineMeasurementId: p2.baselineMeasurementId,
        candidateMeasurementId: p2.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      expect(p2Canary.result.rollout!.status).toBe('CANARY_ACTIVE');

      // Record healthy canary telemetry on P2 (expanding 400 -> 800 with combinedRegressionAttestationId), then attempt PROMOTE without combinedRegressionAttestationId -> FORBIDDEN + DENY audit
      await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mtx-p2-tel-ok',
        rolloutId: p2Canary.result.rollout!.rolloutId,
        requestedTrafficBps: 800,
        sampleSize: 10,
        observedPasses: 10,
        unknownCount: 0,
        errorBudgetRemainingBps: 900,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(5_000n),
        combinedRegressionAttestationId: combinedAtt.result.attestationId,
      });
      const deniesBeforePromoteOverlap = await countDeniedAudits(pool, company.companyId);
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'mtx-p2-promote-overlap-deny',
          proposalId: p2.proposalId,
          attestationId: p2.attestationId,
          decision: 'PROMOTE',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 400 },
          baselineMeasurementId: p2.baselineMeasurementId,
          candidateMeasurementId: p2.candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, company.companyId)).toBe(deniesBeforePromoteOverlap + 1);

      // Seed active kernel lease so REVOKE proves lease fencing
      const task = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'mtx-lease-task',
        title: 'Active Canary Worker Task',
        steps: [
          {
            stepKey: 's1',
            title: 'Run canary step',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'mtx-lease-task-ready',
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const claimed = await claimStep(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'mtx-lease-claim',
        stepId: task.result.steps[0]!.stepId,
      });

      // REVOKE P2 -> quarantines proposal & rollout, zeroes traffic, fences active lease, logs RollbackExecutionLog
      const revokeRes = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mtx-p2-revoke',
        proposalId: p2.proposalId,
        attestationId: p2.attestationId,
        decision: 'REVOKE',
        currentBaselineHash: baselineHash,
        expiresAtIso: futureIso,
        rolloutPolicy: { initialTrafficBps: 0 },
        qualityNonInferior: false,
        securityGatesPassed: true,
        reason: 'Emergency human revoke',
      });
      expect(revokeRes.result.decision.decision).toBe('REVOKE');
      expect(revokeRes.result.proposal.status).toBe('QUARANTINED');
      expect(revokeRes.result.rollout!.status).toBe('QUARANTINED');
      expect(revokeRes.result.rollout!.currentTrafficBps).toBe(0);
      expect(revokeRes.result.rollout!.fencedWorkerEpoch).toBe(2n);
      expect(revokeRes.result.rollbackLog).not.toBeNull();
      expect(revokeRes.result.rollbackLog!.fencedWorkerCount).toBe(1);

      const leaseCheck = await pool.query<{ readonly active: boolean; readonly revoked: boolean }>(
        'SELECT active, revoked FROM opc.lease WHERE id = $1',
        [claimed.result.leaseId],
      );
      expect(leaseCheck.rows[0]).toEqual({ active: false, revoked: true });

      // Cannot reuse revoked proposal/attestation or re-revoke terminal proposal
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'mtx-p2-re-revoke',
          proposalId: p2.proposalId,
          attestationId: p2.attestationId,
          decision: 'REVOKE',
          currentBaselineHash: baselineHash,
          expiresAtIso: futureIso,
          rolloutPolicy: { initialTrafficBps: 0 },
          qualityNonInferior: false,
          securityGatesPassed: true,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Human REJECT on P3 (baseline 120k - (rd 60k + ci 40k + maint 80k + exec 70k) = -130k)
      const rejectRes = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mtx-p3-reject',
        proposalId: p3.proposalId,
        attestationId: p3.attestationId,
        decision: 'REJECT',
        currentBaselineHash: baselineHash,
        expiresAtIso: futureIso,
        rolloutPolicy: { initialTrafficBps: 0 },
        baselineMeasurementId: p3.baselineMeasurementId,
        candidateMeasurementId: p3.candidateMeasurementId,
        qualityNonInferior: false,
        securityGatesPassed: true,
        reason: 'Insufficient savings',
      });
      expect(rejectRes.result.decision.decision).toBe('REJECT');
      expect(rejectRes.result.proposal.status).toBe('REJECTED');
      expect(rejectRes.result.netSavingsMicroUsd).toBe(microUsd(-130_000n));
      expect(rejectRes.result.rollout).toBeNull();
    });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('auto-rolls back on SLO/error-budget/cost/security breach, fences kernel & compute leases, preserves XI-15 historical facts, blocks resurrection, and halts on incompatible migration (ADV-11)', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-cr-t3-'));
    const artifactStore = new LocalArtifactStore(tempStoreDir);
    try {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const company = await bootstrapCompany(pool, {
        companyName: 'M7 Canary Guard Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-guard',
      });
      const bus = new CommandBus(pool);

      const proposer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-prop',
        kind: 'agent',
        name: 'Proposer',
        permissions: ['org.request.route', 'view.query'],
      });
      const implementer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-impl',
        kind: 'agent',
        name: 'Implementer',
        permissions: ['org.request.route', 'view.query'],
      });
      const verifier = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-ver',
        kind: 'service',
        name: 'Verifier',
        permissions: ['step.verify', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-app',
        kind: 'human',
        name: 'Approver',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-worker',
        kind: 'agent',
        name: 'Worker',
        permissions: [
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'org.request.route',
        ],
      });

      const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
      const seeded = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/context/canary-target.ts',
        baselineHash,
        costCapMicroUsd: 200_000n,
        trafficCapBps: 2_000,
        rdCostMicroUsd: 30_000n,
        ciCostMicroUsd: 20_000n,
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 40_000n,
        candidateMaintenanceMicroUsd: 40_000n,
        keyPrefix: 'grd-main',
      });

      const canary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-canary-start',
        proposalId: seeded.proposalId,
        attestationId: seeded.attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        initialTrafficBps: 500,
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: seeded.baselineMeasurementId,
        candidateMeasurementId: seeded.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      const rolloutId = canary.result.rollout!.rolloutId;

      // Seed active opc.lease + opc.compute_lease + XI-15 historical rows + live UNKNOWN external effects
      const task = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-task',
        title: 'Worker Task During Canary',
        steps: [
          {
            stepKey: 's1',
            title: 'Active step',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-task-ready',
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const claim = await claimStep(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'grd-claim',
        stepId: task.result.steps[0]!.stepId,
      });

      const poolRes = await registerComputePool(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-pool',
        poolKey: 'canary-local-gpu',
        placement: 'LOCAL_GPU',
        region: 'us-east-1',
        dataResidencyPolicy: 'US_ONLY',
        isolationLevel: 'CONTAINER',
        vramCapacityMb: 16_384,
        slotCapacity: 8,
        emergencyReserveSlots: 1,
        maxTempCelsius: 85,
        maxObservationAgeSec: 120,
        hwAmortizationMicroUsdPerHour: microUsd(10_000n),
        energyMicroUsdPerHour: microUsd(2_000n),
      });
      await updateComputePoolObservation(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-pool-obs',
        poolId: poolRes.result.poolId,
        expectedVersion: 1,
        observedVramMb: 16_384,
        observedSlots: 8,
        observedTempCelsius: 55,
        capacityEvidenceRef: 'probe://gpu-0',
      });
      const computeLease = await acquireComputeLease(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'grd-compute-lease',
        poolId: poolRes.result.poolId,
        holderPrincipalId: worker.result.principalId,
        taskId: task.result.taskId,
        stepId: task.result.steps[0]!.stepId,
        requiredVramMb: 4_096,
        requiredSlots: 1,
        isEmergency: false,
        requiredResidency: 'US_ONLY',
        allowRemoteFallback: false,
      });

      // Historical XI-15 rows (usage_entry, commercial_fact, dispatch_attempt UNKNOWN, unlinked ticket UNKNOWN)
      const envId = randomUUID();
      await pool.query(
        `INSERT INTO opc.envelope (
           company_id, id, account_id, label, cap, free, delegated, held, risk, actual
         ) VALUES ($1, $2, $3, 'canary-test-env', 100000, 100000, 0, 0, 0, 0)`,
        [company.companyId, envId, company.budgetAccountId],
      );
      const usageId = randomUUID();
      await pool.query(
        `INSERT INTO opc.usage_entry (
           company_id, id, envelope_id, provider_account, bill_line, amount, task_id, step_id, principal_id
         ) VALUES ($1, $2, $3, 'openai:main', $4, 15000, $5, $6, $7)`,
        [
          company.companyId,
          usageId,
          envId,
          `line-${usageId}`,
          task.result.taskId,
          task.result.steps[0]!.stepId,
          worker.result.principalId,
        ],
      );
      const factId = randomUUID();
      await pool.query(
        `INSERT INTO opc.commercial_fact (
           company_id, id, provider, provider_account, event_key, payload_hash,
           kind, amount_minor, currency, currency_exponent, evidence_ref,
           recorded_by_principal_id, occurred_at
         ) VALUES ($1, $2, 'stripe', 'acct-1', $3, $4, 'REVENUE', 2500, 'USD', 2, 'stripe://evt-1', $5, clock_timestamp())`,
        [
          company.companyId,
          factId,
          `evt-${factId}`,
          sha256Hex('fact-1'),
          company.founderPrincipalId,
        ],
      );
      const intentId = randomUUID();
      await pool.query(
        `INSERT INTO opc.action_intent (
           company_id, id, task_id, step_id, run_id, requester_principal_id,
           capability_ref, business_key, params_hash, status
         ) VALUES ($1, $2, $3, $4, $5, $6, 'email.send', $7, $8, 'UNKNOWN')`,
        [
          company.companyId,
          intentId,
          task.result.taskId,
          task.result.steps[0]!.stepId,
          claim.result.runId,
          worker.result.principalId,
          `biz-${intentId}`,
          sha256Hex('params-1'),
        ],
      );
      const unknownAttemptId = randomUUID();
      await pool.query(
        `INSERT INTO opc.dispatch_attempt (
           company_id, id, action_intent_id, task_id, step_id, run_id, lease_id,
           producer_principal_id, attempt_no, status, stop_epoch
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 'UNKNOWN', 0)`,
        [
          company.companyId,
          unknownAttemptId,
          intentId,
          task.result.taskId,
          task.result.steps[0]!.stepId,
          claim.result.runId,
          claim.result.leaseId,
          worker.result.principalId,
        ],
      );
      const unlinkedTicketId = randomUUID();
      await pool.query(
        `INSERT INTO opc.agent_request_ticket (
           company_id, id, principal_id, request_kind, request_key, request_hash,
           state, queue_seq, expires_at, request_deadline
         ) VALUES ($1, $2, $3, 'LLM_CALL', $4, $5, 'UNKNOWN', 1, clock_timestamp() + interval '1 hour', clock_timestamp() + interval '1 hour')`,
        [
          company.companyId,
          unlinkedTicketId,
          worker.result.principalId,
          `req-${unlinkedTicketId}`,
          sha256Hex('ticket-1'),
        ],
      );

      // 0a. Agent principal (even with org.request.route) is blocked FORBIDDEN + DENY audit on recordCanaryTelemetryAndGuard
      const deniesBeforeAgentTelemetry = await countDeniedAudits(pool, company.companyId);
      await expectOpcErrorCode(
        recordCanaryTelemetryAndGuard(bus, {
          companyId: company.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'grd-agent-telemetry-deny',
          rolloutId,
          requestedTrafficBps: 1_200,
          sampleSize: 25,
          observedPasses: 25,
          unknownCount: 0,
          errorBudgetRemainingBps: 950,
          sloBreached: false,
          securityAlert: false,
          qualityRegression: false,
          incrementalCostMicroUsd: microUsd(1_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, company.companyId)).toBe(deniesBeforeAgentTelemetry + 1);

      // 0b. requestedTrafficBps === 0 is rejected with VALIDATION_ERROR
      await expectOpcErrorCode(
        recordCanaryTelemetryAndGuard(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'grd-zero-traffic-deny',
          rolloutId,
          requestedTrafficBps: 0,
          sampleSize: 10,
          observedPasses: 10,
          unknownCount: 0,
          errorBudgetRemainingBps: 900,
          sloBreached: false,
          securityAlert: false,
          qualityRegression: false,
          incrementalCostMicroUsd: microUsd(1_000n),
        }),
        'VALIDATION_ERROR',
      );

      // 1. Healthy expansion within trafficCapBps (500 -> 1200)
      const expandRes = await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-expand-1200',
        rolloutId,
        requestedTrafficBps: 1_200,
        sampleSize: 25,
        observedPasses: 25,
        unknownCount: 0,
        errorBudgetRemainingBps: 850,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(20_000n),
      });
      expect(expandRes.result.observation.actionTaken).toBe('EXPAND');
      expect(expandRes.result.rollout.status).toBe('EXPANDING');
      expect(expandRes.result.rollout.currentTrafficBps).toBe(1_200);
      expect(expandRes.result.rollout.cumulativeCostMicroUsd).toBe(microUsd(70_000n));
      expect(expandRes.result.rollbackLog).toBeNull();

      // 2. Requesting traffic above trafficCapBps (5000 > 2000) is blocked (CONTINUE at 1200)
      const capBlockRes = await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-cap-block',
        rolloutId,
        requestedTrafficBps: 5_000,
        sampleSize: 20,
        observedPasses: 20,
        unknownCount: 0,
        errorBudgetRemainingBps: 800,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(10_000n),
      });
      expect(capBlockRes.result.observation.actionTaken).toBe('CONTINUE');
      expect(capBlockRes.result.guardDecision.allowExpand).toBe(false);
      expect(capBlockRes.result.guardDecision.reasons).toContain(
        'requested_traffic_exceeds_traffic_cap_bps',
      );
      expect(capBlockRes.result.rollout.currentTrafficBps).toBe(1_200);
      expect(capBlockRes.result.rollout.cumulativeCostMicroUsd).toBe(microUsd(80_000n));

      const auditCountBeforeRollback = Number.parseInt(
        (
          await pool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.audit_log WHERE company_id = $1',
            [company.companyId],
          )
        ).rows[0]!.cnt,
        10,
      );

      // 3. Error-budget / SLO breach triggers immediate AUTO_ROLLBACK_QUARANTINE!
      const breachRes = await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-slo-breach',
        rolloutId,
        requestedTrafficBps: 1_500,
        sampleSize: 30,
        observedPasses: 18,
        unknownCount: 2,
        errorBudgetRemainingBps: -120,
        sloBreached: true,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(15_000n),
        reconcileRefs: ['effect://stripe-charge-99'],
        reason: 'P95 latency & error budget exhausted',
      });
      expect(breachRes.result.guardDecision.action).toBe('AUTO_ROLLBACK_QUARANTINE');
      expect(breachRes.result.observation.actionTaken).toBe('AUTO_ROLLBACK_QUARANTINE');
      expect(breachRes.result.rollout.status).toBe('AUTO_ROLLED_BACK');
      expect(breachRes.result.rollout.currentTrafficBps).toBe(0);
      expect(breachRes.result.rollout.fencedWorkerEpoch).toBe(2n);
      expect(breachRes.result.rollout.unresolvedExternalEffectsCount).toBe(3);
      expect(breachRes.result.proposal.status).toBe('QUARANTINED');

      const log = breachRes.result.rollbackLog!;
      expect(log).not.toBeNull();
      expect(log.previousReleaseRef).toBe('v1.8.9');
      expect(log.dataMigrationCompatible).toBe(true);
      expect(log.fencedWorkerCount).toBe(2);
      expect(log.fencedWorkerEpoch).toBe(2n);
      expect(log.historicalFactsPreserved).toBe(true);
      expect(log.irreversibleEffectsReconciled).toBe(false);
      expect(log.reconcileRefs).toEqual(
        expect.arrayContaining([
          `dispatch_attempt:${unknownAttemptId}`,
          `agent_request_ticket:${unlinkedTicketId}`,
          'effect://stripe-charge-99',
        ]),
      );

      // Verify both kernel lease and compute lease were fenced cleanly
      const leaseRow = await pool.query<{ readonly active: boolean; readonly revoked: boolean }>(
        'SELECT active, revoked FROM opc.lease WHERE id = $1',
        [claim.result.leaseId],
      );
      expect(leaseRow.rows[0]).toEqual({ active: false, revoked: true });

      const stepRow = await pool.query<{ readonly status: string; readonly epoch: string }>(
        'SELECT status, epoch::text AS epoch FROM opc.step WHERE id = $1',
        [task.result.steps[0]!.stepId],
      );
      expect(stepRow.rows[0]!.status).toBe('RETRY_READY');
      expect(Number(stepRow.rows[0]!.epoch)).toBeGreaterThanOrEqual(2);

      const computeLeaseRow = await pool.query<{ readonly state: string }>(
        'SELECT state FROM opc.compute_lease WHERE id = $1',
        [computeLease.result.lease.leaseId],
      );
      expect(computeLeaseRow.rows[0]!.state).toBe('UNKNOWN_DISCONNECTED');

      const poolAfterFence = await pool.query<{
        readonly vram_reserved_mb: number;
        readonly slots_reserved: number;
      }>('SELECT vram_reserved_mb, slots_reserved FROM opc.compute_pool WHERE id = $1', [
        poolRes.result.poolId,
      ]);
      expect(poolAfterFence.rows[0]).toEqual({ vram_reserved_mb: 4_096, slots_reserved: 1 });

      // Host records verified termination evidence for UNKNOWN_DISCONNECTED compute lease before releasing pool holds
      const termEvidence = await recordComputeTerminationEvidence(
        bus,
        {
          verifyWorkerTerminated: async (req) => ({
            terminated: true,
            verifierSource: 'test_terminal_exit_verifier',
            exitEvidenceHash: sha256Hex(`terminated:${req.leaseId}:${req.leaseEpoch}`),
          }),
        },
        {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'grd-compute-term-ev',
          leaseId: computeLease.result.lease.leaseId,
        },
      );
      const releasedCompute = await releaseComputeLease(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'grd-release-unknown-compute',
        leaseId: computeLease.result.lease.leaseId,
        releaseEvidenceRef: termEvidence.result.evidenceId,
      });
      expect(releasedCompute.result.lease.state).toBe('RELEASED');
      expect(releasedCompute.result.pool.vramReservedMb).toBe(0);
      expect(releasedCompute.result.pool.slotsReserved).toBe(0);

      // Verify XI-15: 100% of historical facts preserved untouched
      expect(
        (await pool.query('SELECT amount::text FROM opc.usage_entry WHERE id = $1', [usageId])).rows[0],
      ).toEqual({ amount: '15000' });
      expect(
        (await pool.query('SELECT amount_minor::text FROM opc.commercial_fact WHERE id = $1', [factId])).rows[0],
      ).toEqual({ amount_minor: '2500' });
      expect(
        (await pool.query('SELECT status FROM opc.dispatch_attempt WHERE id = $1', [unknownAttemptId])).rows[0],
      ).toEqual({ status: 'UNKNOWN' });
      expect(
        (await pool.query('SELECT state FROM opc.agent_request_ticket WHERE id = $1', [unlinkedTicketId])).rows[0],
      ).toEqual({ state: 'UNKNOWN' });
      expect(
        (await pool.query('SELECT id FROM opc.build_attestation WHERE id = $1', [seeded.attestationId])).rows,
      ).toHaveLength(1);
      const auditCountAfterRollback = Number.parseInt(
        (
          await pool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.audit_log WHERE company_id = $1',
            [company.companyId],
          )
        ).rows[0]!.cnt,
        10,
      );
      expect(auditCountAfterRollback).toBeGreaterThan(auditCountBeforeRollback);

      // Verify terminal non-resurrection across telemetry, manual rollback, and release decisions
      await expectOpcErrorCode(
        recordCanaryTelemetryAndGuard(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'grd-resurrect-tel',
          rolloutId,
          requestedTrafficBps: 500,
          sampleSize: 10,
          observedPasses: 10,
          unknownCount: 0,
          errorBudgetRemainingBps: 1000,
          sloBreached: false,
          securityAlert: false,
          qualityRegression: false,
          incrementalCostMicroUsd: microUsd(1_000n),
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        executeManualSystemRollback(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'grd-resurrect-manual',
          rolloutId,
          reason: 'Cannot resurrect',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'grd-resurrect-canary',
          proposalId: seeded.proposalId,
          attestationId: seeded.attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: seeded.baselineMeasurementId,
          candidateMeasurementId: seeded.candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 4. Cost-cap exceedance auto-rollback on a fresh canary
      const costSeed = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/context/cost-cap-target.ts',
        baselineHash,
        costCapMicroUsd: 100_000n,
        trafficCapBps: 2_000,
        rdCostMicroUsd: 30_000n,
        ciCostMicroUsd: 20_000n,
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 40_000n,
        candidateMaintenanceMicroUsd: 40_000n,
        keyPrefix: 'grd-cost-cap',
      });
      const costCanary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-cost-canary',
        proposalId: costSeed.proposalId,
        attestationId: costSeed.attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        initialTrafficBps: 500,
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: costSeed.baselineMeasurementId,
        candidateMeasurementId: costSeed.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      const costBreach = await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-cost-overrun',
        rolloutId: costCanary.result.rollout!.rolloutId,
        requestedTrafficBps: 1_000,
        sampleSize: 10,
        observedPasses: 10,
        unknownCount: 0,
        errorBudgetRemainingBps: 900,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(60_000n), // 50k + 60k = 110k > 100k cap
      });
      expect(costBreach.result.guardDecision.action).toBe('AUTO_ROLLBACK_QUARANTINE');
      expect(costBreach.result.guardDecision.reasons).toContain('canary_cost_cap_exceeded');
      expect(costBreach.result.rollout.status).toBe('AUTO_ROLLED_BACK');
      expect(costBreach.result.proposal.status).toBe('QUARANTINED');

      // 5. incompatibleDataMigration -> HALT_INCOMPATIBLE_MIGRATION (ADV-11) & blocks expansion
      const migSeed = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/context/mig-target.ts',
        baselineHash,
        costCapMicroUsd: 200_000n,
        trafficCapBps: 2_000,
        rdCostMicroUsd: 30_000n,
        ciCostMicroUsd: 20_000n,
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 40_000n,
        candidateMaintenanceMicroUsd: 40_000n,
        keyPrefix: 'grd-mig',
      });
      const migCanary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-mig-canary',
        proposalId: migSeed.proposalId,
        attestationId: migSeed.attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        initialTrafficBps: 500,
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: migSeed.baselineMeasurementId,
        candidateMeasurementId: migSeed.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      const haltRes = await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-mig-halt',
        rolloutId: migCanary.result.rollout!.rolloutId,
        requestedTrafficBps: 1_500,
        sampleSize: 10,
        observedPasses: 10,
        unknownCount: 0,
        errorBudgetRemainingBps: 900,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incompatibleDataMigration: true,
        incrementalCostMicroUsd: microUsd(5_000n),
      });
      expect(haltRes.result.guardDecision.action).toBe('HALT_INCOMPATIBLE_MIGRATION');
      expect(haltRes.result.rollout.status).toBe('HALTED_MIGRATION');
      expect(haltRes.result.rollout.currentTrafficBps).toBe(500); // never expands!
      expect(haltRes.result.rollout.fencedWorkerEpoch).toBe(2n);
      expect(haltRes.result.rollbackLog!.dataMigrationCompatible).toBe(false);
      expect(haltRes.result.rollbackLog!.irreversibleEffectsReconciled).toBe(false);

      // Subsequent healthy telemetry attempting expansion stays HALTED_MIGRATION and never increases traffic
      const postHaltExpand = await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-mig-post-halt',
        rolloutId: migCanary.result.rollout!.rolloutId,
        requestedTrafficBps: 1_800,
        sampleSize: 10,
        observedPasses: 10,
        unknownCount: 0,
        errorBudgetRemainingBps: 950,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incompatibleDataMigration: false,
        incrementalCostMicroUsd: microUsd(5_000n),
      });
      expect(postHaltExpand.result.guardDecision.action).toBe('HALT_INCOMPATIBLE_MIGRATION');
      expect(postHaltExpand.result.guardDecision.allowExpand).toBe(false);
      expect(postHaltExpand.result.rollout.status).toBe('HALTED_MIGRATION');
      expect(postHaltExpand.result.rollout.currentTrafficBps).toBe(500);

      // PROMOTE rejected on HALTED_MIGRATION rollout (INVALID_STATE_TRANSITION)
      await expectOpcErrorCode(
        issueSystemReleaseDecision(bus, {
          companyId: company.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'grd-mig-promote-halted',
          proposalId: migSeed.proposalId,
          attestationId: migSeed.attestationId,
          decision: 'PROMOTE',
          currentBaselineHash: baselineHash,
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          rolloutPolicy: { initialTrafficBps: 500 },
          baselineMeasurementId: migSeed.baselineMeasurementId,
          candidateMeasurementId: migSeed.candidateMeasurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        }, { artifactStore }),
        'INVALID_STATE_TRANSITION',
      );

      // Idempotent replay of recordCanaryTelemetryAndGuard revives BigInts cleanly
      const breachReplay = await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-slo-breach',
        rolloutId,
        requestedTrafficBps: 1_500,
        sampleSize: 30,
        observedPasses: 18,
        unknownCount: 2,
        errorBudgetRemainingBps: -120,
        sloBreached: true,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(15_000n),
        reconcileRefs: ['effect://stripe-charge-99'],
        reason: 'P95 latency & error budget exhausted',
      });
      expect(breachReplay.replayed).toBe(true);
      expect(typeof breachReplay.result.observation.incrementalCostMicroUsd).toBe('bigint');
      expect(typeof breachReplay.result.rollout.fencedWorkerEpoch).toBe('bigint');
      expect(typeof breachReplay.result.rollbackLog!.fencedWorkerEpoch).toBe('bigint');

      // 6. Security alert & quality regression trigger AUTO_ROLLBACK_QUARANTINE
      const secSeed = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/context/sec-alert-target.ts',
        baselineHash,
        costCapMicroUsd: 200_000n,
        trafficCapBps: 2_000,
        rdCostMicroUsd: 30_000n,
        ciCostMicroUsd: 20_000n,
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 40_000n,
        candidateMaintenanceMicroUsd: 40_000n,
        keyPrefix: 'grd-sec-alert',
      });
      const secCanary = await issueSystemReleaseDecision(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-sec-canary',
        proposalId: secSeed.proposalId,
        attestationId: secSeed.attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        initialTrafficBps: 500,
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: secSeed.baselineMeasurementId,
        candidateMeasurementId: secSeed.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });
      const secBreach = await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'grd-sec-breach',
        rolloutId: secCanary.result.rollout!.rolloutId,
        requestedTrafficBps: 500,
        sampleSize: 10,
        observedPasses: 10,
        unknownCount: 0,
        errorBudgetRemainingBps: 900,
        sloBreached: false,
        securityAlert: true,
        qualityRegression: true,
        incrementalCostMicroUsd: microUsd(5_000n),
      });
      expect(secBreach.result.guardDecision.action).toBe('AUTO_ROLLBACK_QUARANTINE');
      expect(secBreach.result.guardDecision.reasons).toEqual([
        'security_alert_triggered',
        'quality_regression_detected',
      ]);
      expect(secBreach.result.rollout.status).toBe('AUTO_ROLLED_BACK');
      expect(secBreach.result.proposal.status).toBe('QUARANTINED');
    });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('executes manual system rollback (PublishCapability human/service, incompatible migration halt ADV-11, XI-15) and enforces zero-receipt QueryAuthorizedView with BigInt revival and tenant isolation', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-cr-t4-'));
    const artifactStore = new LocalArtifactStore(tempStoreDir);
    try {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'M7 Manual & Query Alpha',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-mq-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'M7 Manual & Query Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-mq-b',
      });
      const bus = new CommandBus(pool);

      const proposer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'mq-prop',
        kind: 'agent',
        name: 'Proposer',
        permissions: ['org.request.route', 'view.query'],
      });
      const implementer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'mq-impl',
        kind: 'agent',
        name: 'Implementer',
        permissions: ['org.request.route', 'view.query'],
      });
      const rogueAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'mq-rogue',
        kind: 'agent',
        name: 'Rogue Agent',
        permissions: ['capability.publish', 'view.query'],
      });
      const opsService = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'mq-ops-svc',
        kind: 'service',
        name: 'Ops Service',
        permissions: ['step.verify', 'capability.publish', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'mq-app',
        kind: 'human',
        name: 'Approver',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);

      // 1. Incompatible migration manual rollback halts first (ADV-11)
      const incompatSeed = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: companyA.companyId,
        founderPrincipalId: companyA.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: opsService.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/context/incompat-manual.ts',
        baselineHash,
        dataMigrationCompatible: false,
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 40_000n,
        candidateMaintenanceMicroUsd: 40_000n,
        keyPrefix: 'mq-incompat',
      });
      const incompatCanary = await issueSystemReleaseDecision(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mq-incompat-canary',
        proposalId: incompatSeed.proposalId,
        attestationId: incompatSeed.attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        initialTrafficBps: 500,
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: incompatSeed.baselineMeasurementId,
        candidateMeasurementId: incompatSeed.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });

      // Agent blocked FORBIDDEN + DENY audit on executeManualSystemRollback
      const deniesBeforeAgentManual = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        executeManualSystemRollback(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: rogueAgent.result.principalId,
          idempotencyKey: 'mq-agent-manual',
          rolloutId: incompatCanary.result.rollout!.rolloutId,
          reason: 'Unauthorized agent rollback',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeAgentManual + 1);

      // Service principal first manual rollback hits HALTED_MIGRATION (ADV-11)
      const haltManual = await executeManualSystemRollback(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'mq-svc-halt',
        rolloutId: incompatCanary.result.rollout!.rolloutId,
        reason: 'Operator rollback triggered while schema is backward-incompatible',
      });
      expect(haltManual.result.haltedForIncompatibleMigration).toBe(true);
      expect(haltManual.result.rollout.status).toBe('HALTED_MIGRATION');
      expect(haltManual.result.rollout.currentTrafficBps).toBe(500);
      expect(haltManual.result.rollbackLog.dataMigrationCompatible).toBe(false);

      // Second manual rollback after HALTED_MIGRATION completes transition HALTED_MIGRATION -> QUARANTINED / ROLLED_BACK
      const secondManualAfterHalt = await executeManualSystemRollback(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'mq-svc-complete-after-halt',
        rolloutId: incompatCanary.result.rollout!.rolloutId,
        reason: 'Schema reconciled; completing manual quarantine rollback',
        markIrreversibleReconciled: true,
      });
      expect(secondManualAfterHalt.result.haltedForIncompatibleMigration).toBe(false);
      expect(secondManualAfterHalt.result.rollout.status).toBe('QUARANTINED');
      expect(secondManualAfterHalt.result.rollout.currentTrafficBps).toBe(0);
      expect(secondManualAfterHalt.result.proposal.status).toBe('ROLLED_BACK');
      expect(secondManualAfterHalt.result.rollbackLog.dataMigrationCompatible).toBe(false);

      // 2. Compatible manual rollback completes cleanly to QUARANTINED / ROLLED_BACK
      const compatSeed = await seedExperimentProposalAndAttestation(pool, bus, {
        companyId: companyA.companyId,
        founderPrincipalId: companyA.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: opsService.result.principalId,
        artifactStore,
        scopeRef: 'packages/runtime/src/context/compat-manual.ts',
        baselineHash,
        dataMigrationCompatible: true,
        baselineDirectMicroUsd: 300_000n,
        candidateDirectMicroUsd: 40_000n,
        candidateMaintenanceMicroUsd: 40_000n,
        keyPrefix: 'mq-compat',
      });
      const compatCanary = await issueSystemReleaseDecision(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mq-compat-canary',
        proposalId: compatSeed.proposalId,
        attestationId: compatSeed.attestationId,
        decision: 'CANARY',
        currentBaselineHash: baselineHash,
        expiresAtIso: '2099-01-01T00:00:00.000Z',
        initialTrafficBps: 500,
        rolloutPolicy: { initialTrafficBps: 500 },
        baselineMeasurementId: compatSeed.baselineMeasurementId,
        candidateMeasurementId: compatSeed.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      }, { artifactStore });

      await recordCanaryTelemetryAndGuard(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mq-compat-tel',
        rolloutId: compatCanary.result.rollout!.rolloutId,
        requestedTrafficBps: 800,
        sampleSize: 10,
        observedPasses: 10,
        unknownCount: 0,
        errorBudgetRemainingBps: 900,
        sloBreached: false,
        securityAlert: false,
        qualityRegression: false,
        incrementalCostMicroUsd: microUsd(12_000n),
      });

      const manualOk = await executeManualSystemRollback(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'mq-svc-complete',
        rolloutId: compatCanary.result.rollout!.rolloutId,
        reason: 'Operator confirmed safe manual rollback',
        reconcileRefs: ['effect://reconciled-ticket-7'],
        markIrreversibleReconciled: true,
      });
      expect(manualOk.result.haltedForIncompatibleMigration).toBe(false);
      expect(manualOk.result.rollout.status).toBe('QUARANTINED');
      expect(manualOk.result.rollout.currentTrafficBps).toBe(0);
      expect(manualOk.result.rollout.fencedWorkerEpoch).toBe(2n);
      expect(manualOk.result.proposal.status).toBe('ROLLED_BACK');
      expect(manualOk.result.rollbackLog.dataMigrationCompatible).toBe(true);
      expect(manualOk.result.rollbackLog.irreversibleEffectsReconciled).toBe(true);

      // Idempotent replay of executeManualSystemRollback revives BigInts
      const manualReplay = await executeManualSystemRollback(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'mq-svc-complete',
        rolloutId: compatCanary.result.rollout!.rolloutId,
        reason: 'Operator confirmed safe manual rollback',
        reconcileRefs: ['effect://reconciled-ticket-7'],
        markIrreversibleReconciled: true,
      });
      expect(manualReplay.replayed).toBe(true);
      expect(typeof manualReplay.result.rollout.fencedWorkerEpoch).toBe('bigint');
      expect(manualReplay.result.rollout.fencedWorkerEpoch).toBe(2n);
      expect(typeof manualReplay.result.rollout.cumulativeCostMicroUsd).toBe('bigint');
      expect(typeof manualReplay.result.rollbackLog.fencedWorkerEpoch).toBe('bigint');

      // 3. QueryAuthorizedView read-only list functions: ZERO receipts, ZERO outbox, BigInt revival, cross-tenant isolation
      const receiptsBefore = await countCommandReceipts(pool, companyA.companyId);
      const outboxBefore = await countOutboxEvents(pool, companyA.companyId);

      const decisions = await listReleaseDecisions(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposer.result.principalId,
        proposalId: compatSeed.proposalId,
      });
      expect(decisions.replayed).toBe(false);
      expect(decisions.commandId).toBeNull();
      expect(decisions.result.length).toBeGreaterThanOrEqual(1);
      expect(typeof decisions.result[0]!.netSavingsMicroUsd).toBe('bigint');

      const rollouts = await listCanaryRollouts(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposer.result.principalId,
        proposalId: compatSeed.proposalId,
      });
      expect(rollouts.commandId).toBeNull();
      expect(rollouts.result).toHaveLength(1);
      expect(typeof rollouts.result[0]!.cumulativeCostMicroUsd).toBe('bigint');
      expect(typeof rollouts.result[0]!.costCapMicroUsd).toBe('bigint');
      expect(typeof rollouts.result[0]!.fencedWorkerEpoch).toBe('bigint');

      const telemetry = await listCanaryTelemetry(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposer.result.principalId,
        rolloutId: compatCanary.result.rollout!.rolloutId,
      });
      expect(telemetry.commandId).toBeNull();
      expect(telemetry.result).toHaveLength(1);
      expect(typeof telemetry.result[0]!.incrementalCostMicroUsd).toBe('bigint');

      const rollbackLogs = await listRollbackLogs(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposer.result.principalId,
        rolloutId: compatCanary.result.rollout!.rolloutId,
      });
      expect(rollbackLogs.commandId).toBeNull();
      expect(rollbackLogs.result).toHaveLength(1);
      expect(typeof rollbackLogs.result[0]!.fencedWorkerEpoch).toBe('bigint');

      expect(await countCommandReceipts(pool, companyA.companyId)).toBe(receiptsBefore);
      expect(await countOutboxEvents(pool, companyA.companyId)).toBe(outboxBefore);

      // Cross-tenant isolation on all 4 list queries
      await expectOpcErrorCode(
        listReleaseDecisions(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          proposalId: compatSeed.proposalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        listCanaryRollouts(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          proposalId: compatSeed.proposalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        listCanaryTelemetry(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          rolloutId: compatCanary.result.rollout!.rolloutId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        listRollbackLogs(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          rolloutId: compatCanary.result.rollout!.rolloutId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      const betaRollouts = await listCanaryRollouts(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
      });
      expect(betaRollouts.result).toHaveLength(0);
    });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 45_000);
});
