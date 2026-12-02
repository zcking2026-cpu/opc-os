import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOpcServer, getOpcServerBackgroundRuntime } from '../../apps/server/src/app.js';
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
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { registerTechDebtItem } from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  nonNegativeMicroUsd,
  systemChangeProposalId,
  type BuildAttestationId,
  type CompanyId,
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
): StagingPatchSandboxPort {
  const sourceContent = [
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

async function seedFindingAndProposalBuildVerify(
  pool: TestPool,
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly founderPrincipalId: PrincipalId;
    readonly proposerPrincipalId: PrincipalId;
    readonly implementerPrincipalId: PrincipalId;
    readonly verifierPrincipalId: PrincipalId;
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
    readonly baselineDirectMicroUsd?: bigint;
    readonly candidateDirectMicroUsd?: bigint;
    readonly candidateMaintenanceMicroUsd?: bigint;
    readonly workloadUnitKey?: string;
  },
): Promise<{
  readonly proposalId: SystemChangeProposalId;
  readonly attestationId: BuildAttestationId;
  readonly candidateHash: string;
  readonly baselineMeasurementId: string;
  readonly candidateMeasurementId: string;
  readonly sourceContent: string;
}> {
  if (params.registerBaseline !== false) {
    await registerSystemScopeBaseline(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.founderPrincipalId,
      idempotencyKey: `${params.keyPrefix}-baseline`,
      scopeRef: params.scopeRef,
      baselineHash: params.baselineHash,
      activeReleaseRef: 'v1.0.0',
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
      ),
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
    { ciVerifier: makeFastCiVerifier(params.baselineSource, ciCost) },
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
    capMicroUsd: microUsd(1_000_000n),
  });
  const baseUsageId = randomUUID();
  const candUsageId = randomUUID();
  await pool.query(
    `INSERT INTO opc.usage_entry (
       company_id, id, envelope_id, provider_account, bill_line, amount, model_name, principal_id
     ) VALUES
       ($1, $2, $3, 'openai:main', $4, $5, 'baseline-model', $6),
       ($1, $7, $3, 'openai:main', $8, $9, 'candidate-model', $6)`,
    [
      params.companyId,
      baseUsageId,
      env.result.envelopeId,
      `${params.keyPrefix}-base-bill`,
      (params.baselineDirectMicroUsd ?? 500_000n).toString(),
      params.founderPrincipalId,
      candUsageId,
      `${params.keyPrefix}-cand-bill`,
      (params.candidateDirectMicroUsd ?? 40_000n).toString(),
    ],
  );

  const workloadUnitKey = params.workloadUnitKey ?? `${params.keyPrefix}-workload`;
  const baseMeas = await recordCostMeasurement(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-meas-base`,
    role: 'BASELINE',
    scopeRef: params.scopeRef,
    targetHash: params.baselineHash,
    workloadUnitKey,
    sampleSize: 25,
    observationWindowSeconds: 60,
    sourceKind: 'MEASURED_LEDGER',
    maintenanceMicroUsd: nonNegativeMicroUsd(0n),
    humanMinutes: 0,
    humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
    usageEntryIds: [baseUsageId],
    evidenceRefs: [`usage_entry:${baseUsageId}`],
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
    sampleSize: 25,
    observationWindowSeconds: 60,
    sourceKind: 'MEASURED_LEDGER',
    maintenanceMicroUsd: nonNegativeMicroUsd(params.candidateMaintenanceMicroUsd ?? 30_000n),
    humanMinutes: 0,
    humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
    usageEntryIds: [candUsageId],
    evidenceRefs: [`usage_entry:${candUsageId}`],
  });

  return {
    proposalId: prop.result.proposalId,
    attestationId: verified.result.attestation.attestationId,
    candidateHash,
    baselineMeasurementId: baseMeas.result.measurementId,
    candidateMeasurementId: candMeas.result.measurementId,
    sourceContent: rcpt.sourceContent,
  };
}

describe('Batch 4 M7 Hardening (B4 F-003, B4 F-006, B4 F-007, B4 F-008)', () => {
  it('B4 F-003: enforces registered scope baseline CAS, rejects unregistered scopes, invalidates concurrent proposals on promotion, and prevents non-owner rollback clobber', async () => {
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
      await registerSystemScopeBaseline(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-f003-reg-h0',
        scopeRef,
        baselineHash: h0Hash,
        activeReleaseRef: 'v1.0.0',
      });

      const p1 = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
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
      });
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
      });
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
        }),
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
        }),
        'CONFLICT_CAS',
      );

      // 4. Non-owner rollback guard: create & promote P3 anchored to H1 -> advances baseline to H2
      const p3 = await seedFindingAndProposalBuildVerify(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
        verifierPrincipalId: verifier.result.principalId,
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
      });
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
      });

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

      // Rolling back older P1 MUST NOT clobber active H2 / P3!
      const p1Rollback = await executeManualSystemRollback(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p1-non-owner-rb',
        rolloutId: p1Canary.result.rollout!.rolloutId,
        reason: 'Delayed cleanup of superseded P1',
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

      // Rolling back current owner P3 DOES restore H1
      await executeManualSystemRollback(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f003-p3-owner-rb',
        rolloutId: p3Canary.result.rollout!.rolloutId,
        reason: 'Rollback current active owner P3',
      });
      const baseAfterOwnerRollback = await listSystemScopeBaselines(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        scopeRef,
      });
      expect(baseAfterOwnerRollback.result[0]).toMatchObject({
        currentBaselineHash: h1Hash,
        activeProposalId: null,
        version: 4,
      });
    });
  }, 45_000);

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
        const stagingCiVerifier = createDockerStagingCiVerifier({ sandboxRunner: dockerRunner });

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

            const baseUid = randomUUID();
            const candUid = randomUUID();
            await pool.query(
              `INSERT INTO opc.usage_entry (
                 company_id, id, envelope_id, provider_account, bill_line, amount, model_name, principal_id
               ) VALUES
                 ($1, $2, $3, 'openai:main', $4, 400000, 'base', $5),
                 ($1, $6, $3, 'openai:main', $7, 30000, 'cand', $5)`,
              [
                company.companyId,
                baseUid,
                envRes.result.envelopeId,
                `f006-b-${idx}`,
                company.founderPrincipalId,
                candUid,
                `f006-c-${idx}`,
              ],
            );
            const bm = await httpJson<{ measurementId: string }>(
              `${baseUrl}/api/self-rd/cost-measurements`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  role: 'BASELINE',
                  scopeRef,
                  targetHash: baselineHash,
                  workloadUnitKey: `f006-wl-${idx}`,
                  sampleSize: 20,
                  observationWindowSeconds: 60,
                  sourceKind: 'MEASURED_LEDGER',
                  maintenanceMicroUsd: '0',
                  humanMinutes: 0,
                  humanMinutesCostMicroUsd: '0',
                  usageEntryIds: [baseUid],
                  evidenceRefs: [`usage_entry:${baseUid}`],
                  idempotencyKey: `f006-bm-${idx}`,
                },
              },
            );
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
                  workloadUnitKey: `f006-wl-${idx}`,
                  sampleSize: 20,
                  observationWindowSeconds: 60,
                  sourceKind: 'MEASURED_LEDGER',
                  maintenanceMicroUsd: '20000',
                  humanMinutes: 0,
                  humanMinutesCostMicroUsd: '0',
                  usageEntryIds: [candUid],
                  evidenceRefs: [`usage_entry:${candUid}`],
                  idempotencyKey: `f006-cm-${idx}`,
                },
              },
            );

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
          });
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
          });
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

  it('B4 F-008: enforces authoritative DB-derived cost measurement gates (rejects missing IDs, CANDIDATE HUMAN_FROZEN_BASELINE, workload mismatch, insufficient sampleSize, non-positive DB net savings; persists exact DB-derived netSavingsMicroUsd on PROMOTE)', async () => {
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
      // Expected net savings = 300_000 - (25_000 + 15_000 + 40_000 + 20_000) = 200_000n!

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
        }),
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
        }),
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

      // 3. Mismatched workloadUnitKey is rejected (FORBIDDEN)
      const env = await openEnvelope(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'f008-extra-env',
        accountId: company.budgetAccountId,
        label: 'f008-extra-env',
        capMicroUsd: microUsd(5_000_000n),
      });
      const mismatchUsageId = randomUUID();
      const nonPosUsageId = randomUUID();
      const smallSampleUsageId = randomUUID();
      await pool.query(
        `INSERT INTO opc.usage_entry (
           company_id, id, envelope_id, provider_account, bill_line, amount, model_name, principal_id
         ) VALUES
           ($1, $2, $3, 'openai:main', 'f008-mm', 20000, 'cand', $4),
           ($1, $5, $3, 'openai:main', 'f008-np', 280000, 'cand', $4),
           ($1, $6, $3, 'openai:main', 'f008-ss', 20000, 'cand', $4)`,
        [
          company.companyId,
          mismatchUsageId,
          env.result.envelopeId,
          company.founderPrincipalId,
          nonPosUsageId,
          smallSampleUsageId,
        ],
      );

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
        observationWindowSeconds: 60,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(10_000n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: [mismatchUsageId],
        evidenceRefs: [`usage_entry:${mismatchUsageId}`],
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
        }),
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
        observationWindowSeconds: 60,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(10_000n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: [smallSampleUsageId],
        evidenceRefs: [`usage_entry:${smallSampleUsageId}`],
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
        }),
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
        observationWindowSeconds: 60,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(0n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: [nonPosUsageId],
        evidenceRefs: [`usage_entry:${nonPosUsageId}`],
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
        }),
        'FORBIDDEN',
      );
      expect(nonPosErr.message).toMatch(/no_positive_full_cost_net_savings_vs_baseline/);

      // 6. Comparable DB-derived MEASURED_LEDGER pair with positive net savings passes CANARY -> telemetry -> PROMOTE and persists exact netSavingsMicroUsd!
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
        qualityNonInferior: true,
        securityGatesPassed: true,
      });
      expect(canaryOk.result.netSavingsMicroUsd).toBe(microUsd(200_000n));

      await recordCanaryTelemetryAndGuard(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f008-tel-ok',
        rolloutId: canaryOk.result.rollout!.rolloutId,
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
        candidateMeasurementId: seeded.candidateMeasurementId,
        qualityNonInferior: true,
        securityGatesPassed: true,
      });
      expect(promoteOk.result.rollout!.status).toBe('PROMOTED');
      expect(promoteOk.result.netSavingsMicroUsd).toBe(microUsd(200_000n));

      const decisions = await listReleaseDecisions(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        proposalId: seeded.proposalId,
        decision: 'PROMOTE',
      });
      expect(decisions.result).toHaveLength(1);
      expect(decisions.result[0]!.netSavingsMicroUsd).toBe(microUsd(200_000n));
      expect(decisions.result[0]!.fullCostComparison).toMatchObject({
        baselineMeasurementId: seeded.baselineMeasurementId,
        candidateMeasurementId: seeded.candidateMeasurementId,
        workloadUnitKey: 'wl-canonical-1k',
        baselineFullCostMicroUsd: '300000',
        candidateTotalFullCostMicroUsd: '100000',
        netSavingsMicroUsd: '200000',
      });
    });
  }, 45_000);
});
