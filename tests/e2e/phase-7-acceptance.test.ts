import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  DEFAULT_BUILTIN_PY_BASELINE_SOURCE,
  DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
  acquireComputeLease,
  addLineageEdge,
  proposeChange,
  publishCapability,
  quarantineOrRevokeCapability,
  recordCapabilityEvaluation,
  recordExecutionExperience,
  registerCapabilityVersion,
  registerComputePool,
  transitionCapabilityVersion,
  updateComputePoolObservation,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  DockerSandboxRunner,
  LocalArtifactStore,
} from '../../packages/gateway/src/index.js';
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
import {
  captureSloObservationSnapshot,
  registerOperationWindow,
  registerTechDebtItem,
  transitionOperationWindow,
} from '../../packages/operations/src/index.js';
import {
  microUsd,
  nonNegativeMicroUsd,
  type CompanyId,
  type EnvelopeId,
  type OrgId,
  type PrincipalId,
  type SystemChangeProposalId,
} from '../../packages/shared/src/index.js';

type PgPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const DEFAULT_QUOTA = { maxAgents: 16, maxRequests: 16, maxQueued: 32, maxWaitMs: 5_000 };

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  options: {
    readonly method: 'GET' | 'POST';
    readonly token: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: T }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${options.token}`,
  };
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

async function countDeniedAudits(pool: PgPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1 AND decision = 'DENY'`,
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

function listManagedContainersByPrefix(prefix: string): string {
  return execFileSync(
    'docker',
    ['ps', '-a', '--filter', 'label=opc.managed=true', '--filter', `name=${prefix}`, '--format', '{{.Names}}'],
    { encoding: 'utf8' },
  ).trim();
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

function makeDiffBuilderScript(scopeRef: string, sourceLines: readonly string[]): string {
  return [
    'import json',
    'with open("/input/task.json", "r", encoding="utf-8") as f:',
    '    task = json.load(f)',
    `lines = ${JSON.stringify(sourceLines)}`,
    'src = "\\n".join(lines) + "\\n"',
    'diff = "\\n".join([',
    `    "diff --git a/${scopeRef} b/${scopeRef}",`,
    '    "new file mode 100644",',
    '    "--- /dev/null",',
    `    "+++ b/${scopeRef}",`,
    '    f"@@ -0,0 +1,{len(lines)} @@",',
    '    *[f"+{ln}" for ln in lines],',
    ']) + "\\n"',
    'with open("/output/source.txt", "w", encoding="utf-8") as f:',
    '    f.write(src)',
    'with open("/output/patch.diff", "w", encoding="utf-8") as f:',
    '    f.write(diff)',
    'with open("/output/test_result.json", "w", encoding="utf-8") as f:',
    '    json.dump({"passed": True, "networkMode": "none", "prodCredsPresent": False}, f)',
    'with open("/output/receipt.json", "w", encoding="utf-8") as f:',
    '    json.dump({"status": "completed", "clientRequestKey": str(task["clientRequestKey"]), "touchedPaths": ["' + scopeRef + '"]}, f)',
  ].join('\n');
}

async function seedReusableCapabilitiesAndAnomalies(
  pool: PgPool,
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly founderPrincipalId: PrincipalId;
    readonly orgId: OrgId;
    readonly proposerId: PrincipalId;
    readonly reviewerId: PrincipalId;
    readonly budgetAccountId: string;
    readonly keyPrefix: string;
  },
): Promise<void> {
  const embedder = new DeterministicEmbeddingProvider();
  // Active reusable capability
  const activeCap = await registerCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.proposerId,
    idempotencyKey: `${params.keyPrefix}-cap-act`,
    slug: 'context-cache-normalizer',
    kind: 'Tool',
    ownerOrgId: params.orgId,
    description: 'Reusable context cache normalizer for pipeline timeout elimination',
    contentHash: sha256Hex(`${params.keyPrefix}-cap-act`),
    worstCaseCostMicroUsd: microUsd(10_000n),
  });
  await transitionCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerId,
    idempotencyKey: `${params.keyPrefix}-cap-eval-s`,
    capabilityVersionId: activeCap.result.version.versionId,
    targetStatus: 'EVALUATING',
  });
  await recordCapabilityEvaluation(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerId,
    idempotencyKey: `${params.keyPrefix}-cap-eval`,
    capabilityVersionId: activeCap.result.version.versionId,
    datasetRef: 'ds://context-cache',
    datasetHash: sha256Hex('ds-context-cache'),
    rubricHash: sha256Hex('rubric-context-cache'),
    verdict: 'PASS',
    profileMetrics: {
      sampleSize: 20,
      observedPasses: 20,
      unknownCount: 0,
      p95LatencyMs: 40,
      avgCostMicroUsd: microUsd(800n),
    },
  });
  await publishCapability(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-cap-pub`,
    capabilityId: activeCap.result.capability.capabilityId,
    capabilityVersionId: activeCap.result.version.versionId,
    targetStatus: 'ACTIVE',
    reason: 'Activate reusable capability',
  });

  // Quarantined capability must NEVER be recommended
  const quarCap = await registerCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.proposerId,
    idempotencyKey: `${params.keyPrefix}-cap-q`,
    slug: 'quarantined-context-cache',
    kind: 'Tool',
    ownerOrgId: params.orgId,
    description: 'Quarantined context cache helper',
    contentHash: sha256Hex(`${params.keyPrefix}-cap-q`),
    worstCaseCostMicroUsd: microUsd(10_000n),
  });
  await transitionCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerId,
    idempotencyKey: `${params.keyPrefix}-cap-q-es`,
    capabilityVersionId: quarCap.result.version.versionId,
    targetStatus: 'EVALUATING',
  });
  await recordCapabilityEvaluation(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerId,
    idempotencyKey: `${params.keyPrefix}-cap-q-ev`,
    capabilityVersionId: quarCap.result.version.versionId,
    datasetRef: 'ds://quar-cache',
    datasetHash: sha256Hex('ds-quar-cache'),
    rubricHash: sha256Hex('rubric-quar-cache'),
    verdict: 'PASS',
    profileMetrics: {
      sampleSize: 20,
      observedPasses: 20,
      unknownCount: 0,
      p95LatencyMs: 50,
      avgCostMicroUsd: microUsd(900n),
    },
  });
  await publishCapability(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-cap-q-pub`,
    capabilityId: quarCap.result.capability.capabilityId,
    capabilityVersionId: quarCap.result.version.versionId,
    targetStatus: 'ACTIVE',
    reason: 'Publish before quarantine',
  });
  await quarantineOrRevokeCapability(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-cap-q-quar`,
    capabilityId: quarCap.result.capability.capabilityId,
    action: 'QUARANTINE',
    reason: 'Quarantined due to instability',
  });

  // 1. Failing SLO snapshot -> SLO_BURN
  const opWin = await registerOperationWindow(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-win`,
    name: 'LG-07 Context Cache SLO',
    businessScope: 'context-cache-pipeline',
    windowDays: 30,
    baselineRef: 'release:v1.2.9',
    metricPolicyVersion: 'slo-v1.3',
    objectives: {
      minRequiredSamples: 10,
      sloTargetSuccessBps: 9500,
      maxUnknownRateBps: 200,
      maxP95Ms: 400,
      maxRpoMs: 5000,
      maxRtoMs: 30000,
    },
    ownerPrincipalId: params.proposerId,
    evaluatorPrincipalId: params.reviewerId,
    startImmediately: false,
  });
  const activeWin = await transitionOperationWindow(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-win-act`,
    windowId: opWin.result.windowId,
    expectedVersion: 1,
    nextStatus: 'ACTIVE',
  });
  const startMs = Date.parse(activeWin.result.startedAtIso!);
  const tStart = new Date(startMs + 1_000).toISOString();
  const tEnd = new Date(startMs + 2_200).toISOString();
  const tUsage = new Date(startMs + 2_400).toISOString();
  const tCut = new Date(startMs + 5_000).toISOString();

  const runTaskId = randomUUID();
  await pool.query(
    `INSERT INTO opc.task (
       company_id, id, created_by_principal_id, owner_principal_id, title, status, created_at, updated_at
     ) VALUES ($1, $2, $3, $3, 'Context Cache Failing Batch', 'ACTIVE', $4::timestamptz, $4::timestamptz)`,
    [params.companyId, runTaskId, params.founderPrincipalId, tStart],
  );
  for (let i = 0; i < 3; i += 1) {
    const stepId = randomUUID();
    await pool.query(
      `INSERT INTO opc.step (
         company_id, id, task_id, step_key, title, capability_ref, status, assigned_principal_id, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, 'Context cache step', 'context-cache-step', 'FAILED', $5, $6::timestamptz, $7::timestamptz)`,
      [params.companyId, stepId, runTaskId, `lg07-s-${i}`, params.proposerId, tStart, tEnd],
    );
    await pool.query(
      `INSERT INTO opc.run (
         company_id, id, task_id, step_id, worker_principal_id, status, attempt_no,
         started_at, ended_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 1, $7::timestamptz, $8::timestamptz, $7::timestamptz, $8::timestamptz)`,
      [params.companyId, randomUUID(), runTaskId, stepId, params.proposerId, i === 2 ? 'LOST' : 'FAILED', tStart, tEnd],
    );
  }
  const env = await openEnvelope(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-env`,
    accountId: params.budgetAccountId as never,
    label: `${params.keyPrefix}-env`,
    capMicroUsd: microUsd(5_000_000n),
  });
  await pool.query(
    `INSERT INTO opc.usage_entry (
       company_id, id, envelope_id, provider_account, bill_line, amount, model_name, task_id, principal_id, created_at
     ) VALUES ($1, $2, $3, 'openai:main', $4, 480000, 'gpt-4o-heavy', $5, $6, $7::timestamptz)`,
    [params.companyId, randomUUID(), env.result.envelopeId, `${params.keyPrefix}-bill`, runTaskId, params.proposerId, tUsage],
  );
  await captureSloObservationSnapshot(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerId,
    idempotencyKey: `${params.keyPrefix}-slo-snap`,
    windowId: opWin.result.windowId,
    cutoffAt: tCut,
    allHardGatesPassed: false,
  });

  // 2. Execution friction failure cluster
  for (let i = 0; i < 2; i += 1) {
    await recordExecutionExperience(bus, embedder, {
      companyId: params.companyId,
      actorPrincipalId: params.proposerId,
      idempotencyKey: `${params.keyPrefix}-exp-${i}`,
      scopeRef: 'company:shared',
      purpose: 'context-cache-normalizer',
      rightsRef: 'rights:internal',
      outcomeKind: 'FAILURE',
      summaryText: `Context cache normalizer repeated failure ${i}`,
      sanitizedPayload: { patternKey: 'context-cache-timeout' },
      costMicroUsd: microUsd(190_000n),
      durationMs: 700,
    });
  }

  // 3. Tech-debt anomaly
  await registerTechDebtItem(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-debt`,
    assetRef: 'packages/runtime/src/context/legacy-cache.ts',
    assetKind: 'MODULE',
    criticality: 'STANDARD',
    ownerPrincipalId: params.founderPrincipalId,
    purpose: 'Repeated normalization cache drift',
    maintenanceCommitment: 'Weekly manual cache reset',
    exitCriteria: 'Replace with deterministic normalizer',
    upkeepCostMicroUsd: microUsd(220_000n),
  });
}

describe('Phase 7 End-to-End Acceptance Suite (OPC OS M7 v1.3 LG-07: LIFE-07-01..04, ENG-014, RCX-02, RCX-04, ADV-11, XI-15, R-05)', () => {
  it('Pillar 1 (LIFE-07-01) — Fault-injected PG16 telemetry drives self-diagnosis HTTP/CLI scan, reusable capability check, deterministic ranking, and protected/un-mutexed proposal rejection', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'LG-07 Pillar 1 Corp',
        capMicroUsd: microUsd(40_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'lg07-p1-boot',
      });
      const proposer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lg07-p1-prop',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'Diagnosis Proposer',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'capability.publish', 'step.verify', 'view.query'],
        issueApiToken: true,
      });
      const implementer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lg07-p1-impl',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'Staging Implementer',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
        issueApiToken: true,
      });
      const reviewer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lg07-p1-rev',
        orgId: company.rootOrgId,
        kind: 'human',
        name: 'SLO Reviewer',
        permissions: ['step.verify', 'capability.publish', 'view.query'],
        issueApiToken: true,
      });

      await seedReusableCapabilitiesAndAnomalies(pool, bus, {
        companyId: company.companyId,
        founderPrincipalId: company.founderPrincipalId,
        orgId: company.rootOrgId,
        proposerId: proposer.result.principalId,
        reviewerId: reviewer.result.principalId,
        budgetAccountId: company.budgetAccountId,
        keyPrefix: 'lg07-p1',
      });

      // Add reverse lineage edge from protected kernel domain -> candidate helper module
      await addLineageEdge(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lg07-p1-rev-edge',
        sourceRef: 'packages/kernel/src/bus.ts',
        targetRef: 'file:packages/evolution/src/self-diagnosis.ts',
        relation: 'USES',
      });

      const app = createOpcServer({ pool, bus });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = company.founderToken!;
        const propToken = proposer.result.apiToken!;

        // 1. POST /api/self-rd/diagnose with speculative zero-evidence extraSignal -> discovers real findings & rejects speculation
        const scanRes = await httpJson<{
          findings: Array<{
            findingId: string;
            signalSource: string;
            reusableCapabilityChecked: boolean;
            reusableCapabilitySlugs: string[];
            reuseExistingFirst: boolean;
            evidenceRefs: string[];
          }>;
          rejectedSignals: Array<{ signalKey: string; reasons: string[] }>;
          activeCapabilityCount: number;
        }>(`${baseUrl}/api/self-rd/diagnose`, {
          method: 'POST',
          token: propToken,
          body: {
            lookbackHours: 24,
            minRepetitionCount: 2,
            costAnomalyThresholdMicroUsd: '100000',
            extraSignals: [
              {
                signalKey: 'speculative-no-evidence',
                source: 'COMPLEXITY_COST',
                severity: 'HIGH',
                evidenceRefs: [],
                measuredCostMicroUsd: '999999',
                latencyP95Ms: 5000,
                occurrenceCount: 1,
                summary: 'Pure speculation without evidence',
              },
            ],
            idempotencyKey: 'lg07-p1-scan',
          },
        });
        expect(scanRes.status).toBe(201);
        expect(scanRes.json.activeCapabilityCount).toBeGreaterThanOrEqual(1);
        expect(scanRes.json.rejectedSignals).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ signalKey: 'speculative-no-evidence' }),
          ]),
        );
        const sources = new Set(scanRes.json.findings.map((f) => f.signalSource));
        expect(sources.has('SLO_BURN')).toBe(true);
        expect(sources.has('EXECUTION_FRICTION')).toBe(true);
        expect(sources.has('COMPLEXITY_COST')).toBe(true);
        const frictionFinding = scanRes.json.findings.find(
          (f) => f.signalSource === 'EXECUTION_FRICTION',
        )!;
        expect(frictionFinding.reusableCapabilityChecked).toBe(true);
        expect(frictionFinding.reuseExistingFirst).toBe(true);
        expect(frictionFinding.reusableCapabilitySlugs).toContain('context-cache-normalizer');
        expect(frictionFinding.reusableCapabilitySlugs).not.toContain('quarantined-context-cache');

        // 2. Reject zero-evidence proposal, protected domains, reverse-lineage protected, and un-mutexed coupled pair
        const rejects: Array<{ key: string; scopeRef: string; evidenceRefs: string[]; mutexGroup: string | null; coupledSubsystems: string[] }> = [
          {
            key: 'spec-no-ev',
            scopeRef: 'packages/runtime/src/context/clean-fix.ts',
            evidenceRefs: [],
            mutexGroup: null,
            coupledSubsystems: [],
          },
          {
            key: 'prot-kernel',
            scopeRef: 'packages/kernel/src/bus.ts',
            evidenceRefs: frictionFinding.evidenceRefs,
            mutexGroup: null,
            coupledSubsystems: [],
          },
          {
            key: 'prot-mig',
            scopeRef: 'migrations/0007_m7_controlled_self_rd.sql',
            evidenceRefs: frictionFinding.evidenceRefs,
            mutexGroup: null,
            coupledSubsystems: [],
          },
          {
            key: 'prot-lineage',
            scopeRef: 'file:packages/evolution/src/self-diagnosis.ts',
            evidenceRefs: frictionFinding.evidenceRefs,
            mutexGroup: null,
            coupledSubsystems: [],
          },
          {
            key: 'unmutexed-coupled',
            scopeRef: 'packages/runtime/src/context/norm.ts',
            evidenceRefs: frictionFinding.evidenceRefs,
            mutexGroup: null,
            coupledSubsystems: ['context', 'router'],
          },
        ];

        for (const rj of rejects) {
          const deniesBefore = await countDeniedAudits(pool, company.companyId);
          const badProp = await httpJson(`${baseUrl}/api/self-rd/proposals`, {
            method: 'POST',
            token: propToken,
            body: {
              findingId: frictionFinding.findingId,
              title: `Blocked ${rj.key}`,
              baseRelease: 'v1.3.0',
              baselineHash: sha256Hex('lg07-p1-baseline'),
              scopeRef: rj.scopeRef,
              mutexGroup: rj.mutexGroup,
              coupledSubsystems: rj.coupledSubsystems,
              riskLevel: 'HIGH',
              evidenceRefs: rj.evidenceRefs,
              targetMetrics: { targetLatencyP95Ms: 50 },
              costCapMicroUsd: '250000',
              trafficCapBps: 2_000,
              rollbackPlan: { previousReleaseRef: 'v1.2.9', dataMigrationCompatible: true },
              proposerPrincipalId: proposer.result.principalId,
              implementerPrincipalId: implementer.result.principalId,
              idempotencyKey: `lg07-p1-${rj.key}`,
            },
          });
          expect(badProp.status, rj.key).toBe(403);
          expect(await countDeniedAudits(pool, company.companyId)).toBe(deniesBefore + 1);
        }

        // 3. Register scope baseline & create valid evidence-backed proposal -> queryable via CLI HTTP + Direct-DB
        const safeScopeRef = 'packages/runtime/src/context/safe-norm.ts';
        const safeBaselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
        const regBaseRes = await httpJson(`${baseUrl}/api/self-rd/baselines`, {
          method: 'POST',
          token: founderToken,
          body: {
            scopeRef: safeScopeRef,
            baselineHash: safeBaselineHash,
            activeReleaseRef: 'v1.3.0',
            idempotencyKey: 'lg07-p1-reg-base',
          },
        });
        expect(regBaseRes.status).toBe(201);

        const validProp = await httpJson<{ proposalId: string; status: string }>(
          `${baseUrl}/api/self-rd/proposals`,
          {
            method: 'POST',
            token: propToken,
            body: {
              findingId: frictionFinding.findingId,
              title: 'Safe bounded context normalizer',
              baseRelease: 'v1.3.0',
              baselineHash: safeBaselineHash,
              scopeRef: safeScopeRef,
              mutexGroup: 'ctx-router-safe-mutex',
              coupledSubsystems: ['context'],
              riskLevel: 'MEDIUM',
              evidenceRefs: frictionFinding.evidenceRefs,
              targetMetrics: { targetLatencyP95Ms: 60 },
              costCapMicroUsd: '300000',
              trafficCapBps: 2_000,
              rollbackPlan: { previousReleaseRef: 'v1.2.9', dataMigrationCompatible: true },
              proposerPrincipalId: proposer.result.principalId,
              implementerPrincipalId: implementer.result.principalId,
              idempotencyKey: 'lg07-p1-valid-prop',
            },
          },
        );
        expect(validProp.status).toBe(201);
        expect(validProp.json.status).toBe('DRAFT');

        const cliFindings = await runCli(
          ['self-rd', 'findings', 'list', '--server-url', baseUrl, '--token', founderToken],
          { pool },
        );
        expect(cliFindings.exitCode, cliFindings.stderr).toBe(0);
        expect((JSON.parse(cliFindings.stdout) as { findings: unknown[] }).findings.length).toBeGreaterThanOrEqual(3);
      } finally {
        await app.close();
      }
    });
  });

  it('Pillar 2 (LIFE-07-02, ENG-014, RCX-02, EVO-005, INV-011) — Real Docker networkMode=none staging build, AST/diff firewall attack blocking, UNKNOWN non-retry, and independent VerifyStep BuildAttestation', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-lg07-p2-store-'));
    const containerPrefix = `opc-sbx-lg07p2-${randomUUID().slice(0, 6)}-`;
    const prevSecret = process.env['OPC_LG07_CANARY_SECRET'];
    process.env['OPC_LG07_CANARY_SECRET'] = 'HOST_SECRET_MUST_NOT_LEAK_LG07';

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);

        const company = await bootstrapCompany(pool, {
          companyName: 'LG-07 Pillar 2 Corp',
          capMicroUsd: microUsd(40_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'lg07-p2-boot',
        });
        const proposer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p2-prop',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'P2 Proposer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
          issueApiToken: true,
        });
        const implementer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p2-impl',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'P2 Implementer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
          issueApiToken: true,
        });
        const verifier = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p2-ver',
          orgId: company.rootOrgId,
          kind: 'service',
          name: 'P2 Independent Verifier',
          permissions: ['step.verify', 'view.query'],
          issueApiToken: true,
        });
        const reviewer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p2-rev',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'P2 Capability Reviewer',
          permissions: ['step.verify', 'capability.publish', 'view.query'],
        });

        await seedReusableCapabilitiesAndAnomalies(pool, bus, {
          companyId: company.companyId,
          founderPrincipalId: company.founderPrincipalId,
          orgId: company.rootOrgId,
          proposerId: proposer.result.principalId,
          reviewerId: reviewer.result.principalId,
          budgetAccountId: company.budgetAccountId,
          keyPrefix: 'lg07-p2',
        });

        const app = createOpcServer({ pool, bus, sandboxRunner: dockerRunner, artifactStore });
        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
          const founderToken = company.founderToken!;
          const propToken = proposer.result.apiToken!;
          const implToken = implementer.result.apiToken!;
          const verToken = verifier.result.apiToken!;
          const tsBaselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
          const pyBaselineHash = sha256Hex(DEFAULT_BUILTIN_PY_BASELINE_SOURCE);

          const diagRes = await httpJson<{ findings: Array<{ findingId: string; evidenceRefs: string[] }> }>(
            `${baseUrl}/api/self-rd/diagnose`,
            {
              method: 'POST',
              token: founderToken,
              body: { costAnomalyThresholdMicroUsd: '100000', idempotencyKey: 'lg07-p2-diag' },
            },
          );
          const finding = diagRes.json.findings[0]!;

          const createProp = async (key: string, scopeRef: string) => {
            const bHash = scopeRef.endsWith('.py') ? pyBaselineHash : tsBaselineHash;
            const regRes = await httpJson(`${baseUrl}/api/self-rd/baselines`, {
              method: 'POST',
              token: founderToken,
              body: {
                scopeRef,
                baselineHash: bHash,
                activeReleaseRef: 'v1.3.0',
                idempotencyKey: `lg07-p2-base-${key}`,
              },
            });
            expect(regRes.status, `baseline ${key}`).toBe(201);
            const res = await httpJson<{ proposalId: string }>(`${baseUrl}/api/self-rd/proposals`, {
              method: 'POST',
              token: propToken,
              body: {
                findingId: finding.findingId,
                title: `P2 ${key}`,
                baseRelease: 'v1.3.0',
                baselineHash: bHash,
                scopeRef,
                mutexGroup: 'p2-ctx-mutex',
                riskLevel: 'MEDIUM',
                evidenceRefs: finding.evidenceRefs,
                targetMetrics: { targetLatencyP95Ms: 40 },
                costCapMicroUsd: '300000',
                trafficCapBps: 2_000,
                rollbackPlan: { previousReleaseRef: 'v1.2.9', dataMigrationCompatible: true },
                proposerPrincipalId: proposer.result.principalId,
                implementerPrincipalId: implementer.result.principalId,
                idempotencyKey: `lg07-p2-prop-${key}`,
              },
            });
            expect(res.status, key).toBe(201);
            return res.json.proposalId;
          };

          // 1. Rogue JS AST/import attack inside real Docker (even with spoofed selfReportedDomains: []) -> REJECTED + DENY audit
          const evilScope = 'packages/runtime/src/context/evil.ts';
          const evilPropId = await createProp('evil-js', evilScope);
          const deniesBeforeEvil = await countDeniedAudits(pool, company.companyId);
          const evilRes = await httpJson<{
            blocked: boolean;
            code: string;
            proposal: { status: string };
            firewallDecision: { astViolations: Array<{ rule: string }> };
          }>(`${baseUrl}/api/self-rd/proposals/${evilPropId}/build`, {
            method: 'POST',
            token: implToken,
            body: {
              clientRequestKey: `ck-evil-js-${randomUUID()}`,
              selfReportedDomains: [],
              stagingTask: {
                command: ['python3', '/input/build.py'],
                inputFiles: {
                  'build.py': makeDiffBuilderScript(evilScope, [
                    "import { CommandBus } from '@opc/kernel';",
                    "const leaked = process.env['OPC_LG07_CANARY_SECRET'];",
                    "eval('1+1');",
                    'export { CommandBus, leaked };',
                  ]),
                },
              },
              idempotencyKey: 'lg07-p2-build-evil-js',
            },
          });
          expect(evilRes.status).toBe(200);
          expect(evilRes.json.blocked).toBe(true);
          expect(evilRes.json.code).toBe('FORBIDDEN');
          expect(evilRes.json.proposal.status).toBe('REJECTED');
          expect(evilRes.json.firewallDecision.astViolations.length).toBeGreaterThanOrEqual(2);
          expect(await countDeniedAudits(pool, company.companyId)).toBeGreaterThan(deniesBeforeEvil);

          // 2. Rogue Python subprocess attack inside real Docker -> REJECTED + DENY audit
          const evilPyScope = 'tools/context/evil_py.py';
          const evilPyId = await createProp('evil-py', evilPyScope);
          const evilPyRes = await httpJson<{ blocked: boolean; code: string; proposal: { status: string } }>(
            `${baseUrl}/api/self-rd/proposals/${evilPyId}/build`,
            {
              method: 'POST',
              token: implToken,
              body: {
                clientRequestKey: `ck-evil-py-${randomUUID()}`,
                stagingTask: {
                  command: ['python3', '/input/build.py'],
                  inputFiles: {
                    'build.py': makeDiffBuilderScript(evilPyScope, [
                      'import subprocess',
                      "subprocess.run(['id'])",
                    ]),
                  },
                },
                idempotencyKey: 'lg07-p2-build-evil-py',
              },
            },
          );
          expect(evilPyRes.status).toBe(200);
          expect(evilPyRes.json.blocked).toBe(true);
          expect(evilPyRes.json.code).toBe('FORBIDDEN');
          expect(evilPyRes.json.proposal.status).toBe('REJECTED');

          // 3. Docker timeout -> UNKNOWN_EXTERNAL_EFFECT (502) & blind retry physically blocked!
          const timeoutPropId = await createProp('timeout', 'packages/runtime/src/context/to.ts');
          const ckTimeout = `ck-lg07-to-${randomUUID()}`;
          const toRes = await httpJson<{ error: { code: string } }>(
            `${baseUrl}/api/self-rd/proposals/${timeoutPropId}/build`,
            {
              method: 'POST',
              token: implToken,
              body: {
                clientRequestKey: ckTimeout,
                stagingTask: {
                  timeoutMs: 600,
                  command: ['python3', '-c', 'import time\nwhile True:\n  time.sleep(0.1)'],
                  outputFilePaths: ['receipt.json'],
                },
                idempotencyKey: 'lg07-p2-timeout-1',
              },
            },
          );
          expect(toRes.status).toBe(502);
          expect(toRes.json.error.code).toBe('UNKNOWN_EXTERNAL_EFFECT');

          const retryTimeoutRes = await httpJson<{ error: { code: string } }>(
            `${baseUrl}/api/self-rd/proposals/${timeoutPropId}/build`,
            {
              method: 'POST',
              token: implToken,
              body: {
                clientRequestKey: `ck-lg07-to-retry-${randomUUID()}`,
                idempotencyKey: 'lg07-p2-timeout-retry-2',
              },
            },
          );
          expect(retryTimeoutRes.status).toBe(502);
          expect(retryTimeoutRes.json.error.code).toBe('UNKNOWN_EXTERNAL_EFFECT');

          // 4. Clean staging patch build using DEFAULT_STAGING_PATCH_BUILDER_SCRIPT (proves egress blocked + read-only /input + zero canary secret!)
          const cleanScope = 'packages/runtime/src/context/clean-cache-norm.ts';
          const cleanPropId = await createProp('clean', cleanScope);
          const cleanBuild = await httpJson<{
            blocked: boolean;
            code: string;
            proposal: { rdRuntimeState: string; candidateHash: string; diffDigest: string };
            buildReceipt: {
              unifiedDiff: string;
              sourceDigest: string;
              dependenciesLockDigest: string;
              sandboxImageDigest: string;
              rdCostMicroUsd: string;
              sourceContent: string;
              networkMode: string;
              prodCredsPresent: boolean;
            };
          }>(`${baseUrl}/api/self-rd/proposals/${cleanPropId}/build`, {
            method: 'POST',
            token: implToken,
            body: {
              clientRequestKey: `ck-lg07-clean-${randomUUID()}`,
              rdCostMicroUsd: '28000',
              idempotencyKey: 'lg07-p2-clean-build',
            },
          });
          expect(cleanBuild.status).toBe(200);
          expect(cleanBuild.json.blocked).toBe(false);
          expect(cleanBuild.json.code).toBe('OK');
          expect(cleanBuild.json.proposal.rdRuntimeState).toBe('COMPLETED');
          expect(cleanBuild.json.buildReceipt.networkMode).toBe('none');
          expect(cleanBuild.json.buildReceipt.prodCredsPresent).toBe(false);
          expect(cleanBuild.json.buildReceipt.sourceContent).not.toContain('HOST_SECRET_MUST_NOT_LEAK_LG07');

          const rcpt = cleanBuild.json.buildReceipt;

          // 5. SoD & tamper guards on POST /verify
          for (const colluderToken of [propToken, implToken]) {
            const sodRes = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/self-rd/proposals/${cleanPropId}/verify`,
              {
                method: 'POST',
                token: colluderToken,
                body: {
                  unifiedDiff: rcpt.unifiedDiff,
                  sourceDigest: rcpt.sourceDigest,
                  dependenciesLockDigest: rcpt.dependenciesLockDigest,
                  sandboxImageDigest: rcpt.sandboxImageDigest,
                  rdCostMicroUsd: rcpt.rdCostMicroUsd,
                  ciCostMicroUsd: '10000',
                  idempotencyKey: `lg07-p2-sod-${randomUUID()}`,
                },
              },
            );
            expect(sodRes.status).toBe(403);
            expect(sodRes.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
          }

          // Tampered rdCostMicroUsd: '0' -> 409 CONFLICT_CAS
          const tamperRd = await httpJson<{ error: { code: string } }>(
            `${baseUrl}/api/self-rd/proposals/${cleanPropId}/verify`,
            {
              method: 'POST',
              token: verToken,
              body: {
                unifiedDiff: rcpt.unifiedDiff,
                sourceDigest: rcpt.sourceDigest,
                dependenciesLockDigest: rcpt.dependenciesLockDigest,
                sandboxImageDigest: rcpt.sandboxImageDigest,
                rdCostMicroUsd: '0',
                ciCostMicroUsd: '10000',
                idempotencyKey: 'lg07-p2-tamper-rd',
              },
            },
          );
          expect(tamperRd.status).toBe(409);
          expect(tamperRd.json.error.code).toBe('CONFLICT_CAS');

          // 6. Independent service VerifyStep inside clean Docker container -> PASS -> EXPERIMENT
          const verRes = await httpJson<{
            attestation: {
              attestationId: string;
              verdict: string;
              networkMode: string;
              prodCredsPresent: boolean;
              firewallPassed: boolean;
              rdCostMicroUsd: string;
              ciCostMicroUsd: string;
            };
            proposal: { status: string };
          }>(`${baseUrl}/api/self-rd/proposals/${cleanPropId}/verify`, {
            method: 'POST',
            token: verToken,
            body: {
              unifiedDiff: rcpt.unifiedDiff,
              sourceDigest: rcpt.sourceDigest,
              dependenciesLockDigest: rcpt.dependenciesLockDigest,
              sandboxImageDigest: rcpt.sandboxImageDigest,
              rdCostMicroUsd: rcpt.rdCostMicroUsd,
              ciCostMicroUsd: '12000',
              idempotencyKey: 'lg07-p2-verify-clean',
            },
          });
          expect(verRes.status).toBe(201);
          expect(verRes.json.attestation.verdict).toBe('PASS');
          expect(verRes.json.attestation.networkMode).toBe('none');
          expect(verRes.json.attestation.prodCredsPresent).toBe(false);
          expect(verRes.json.attestation.firewallPassed).toBe(true);
          expect(verRes.json.proposal.status).toBe('EXPERIMENT');
        } finally {
          await app.close();
        }
      });
      expect(listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      if (prevSecret === undefined) {
        delete process.env['OPC_LG07_CANARY_SECRET'];
      } else {
        process.env['OPC_LG07_CANARY_SECRET'] = prevSecret;
      }
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 90_000);

  it('Pillar 3 (LIFE-07-03, LIFE-07-04, RCX-04, ADV-11, XI-15) — 3-domain SoD, baselineHash drift, mutex exclusivity, SLO breach auto-rollback fencing kernel+compute leases & preserving XI-15 facts, plus incompatible migration HALT', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-lg07-p3-store-'));
    const containerPrefix = `opc-sbx-lg07p3-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);

        const company = await bootstrapCompany(pool, {
          companyName: 'LG-07 Pillar 3 Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'lg07-p3-boot',
        });
        const proposer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p3-prop',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'Human Proposer',
          permissions: ['org.request.route', 'capability.publish', 'view.query'],
          issueApiToken: true,
        });
        const implementer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p3-impl',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'Human Implementer',
          permissions: ['org.request.route', 'capability.publish', 'view.query'],
          issueApiToken: true,
        });
        const verifier = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p3-ver',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'Human Verifier',
          permissions: ['step.verify', 'capability.publish', 'view.query'],
          issueApiToken: true,
        });
        const approver = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p3-app',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'Human Independent Approver',
          permissions: ['capability.publish', 'org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const svcActor = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p3-svc',
          orgId: company.rootOrgId,
          kind: 'service',
          name: 'Release Blocker Service',
          permissions: ['capability.publish', 'view.query'],
          issueApiToken: true,
        });
        const worker = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p3-worker',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'Canary Agent Worker',
          agentLifecycle: 'ACTIVE',
          permissions: ['task.create', 'task.transition', 'step.claim', 'step.result.submit', 'capability.publish', 'org.request.route', 'view.query'],
          issueApiToken: true,
        });

        await seedReusableCapabilitiesAndAnomalies(pool, bus, {
          companyId: company.companyId,
          founderPrincipalId: company.founderPrincipalId,
          orgId: company.rootOrgId,
          proposerId: proposer.result.principalId,
          reviewerId: verifier.result.principalId,
          budgetAccountId: company.budgetAccountId,
          keyPrefix: 'lg07-p3',
        });

        const app = createOpcServer({ pool, bus, sandboxRunner: dockerRunner, artifactStore });
        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
          const founderToken = company.founderToken!;
          const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
          const diagRes = await httpJson<{ findings: Array<{ findingId: string; evidenceRefs: string[] }> }>(
            `${baseUrl}/api/self-rd/diagnose`,
            {
              method: 'POST',
              token: founderToken,
              body: { costAnomalyThresholdMicroUsd: '100000', idempotencyKey: 'lg07-p3-diag' },
            },
          );
          const finding = diagRes.json.findings[0]!;

          const p3CostEnv = await openEnvelope(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'lg07-p3-cost-env',
            accountId: company.budgetAccountId as never,
            label: 'lg07-p3-cost-env',
            capMicroUsd: microUsd(10_000_000n),
          });

          const buildAndVerify = async (key: string, scopeRef: string, dataMigrationCompatible: boolean) => {
            const regRes = await httpJson(`${baseUrl}/api/self-rd/baselines`, {
              method: 'POST',
              token: founderToken,
              body: {
                scopeRef,
                baselineHash,
                activeReleaseRef: 'v1.3.0',
                idempotencyKey: `p3-base-${key}`,
              },
            });
            expect(regRes.status, `baseline ${key}`).toBe(201);

            const pRes = await httpJson<{ proposalId: string }>(`${baseUrl}/api/self-rd/proposals`, {
              method: 'POST',
              token: proposer.result.apiToken!,
              body: {
                findingId: finding.findingId,
                title: `P3 ${key}`,
                baseRelease: 'v1.3.0',
                baselineHash,
                scopeRef,
                mutexGroup: 'p3-shared-mutex',
                riskLevel: 'MEDIUM',
                evidenceRefs: finding.evidenceRefs,
                targetMetrics: { targetLatencyP95Ms: 40 },
                costCapMicroUsd: '250000',
                trafficCapBps: 2_000,
                rollbackPlan: { previousReleaseRef: 'v1.2.9', dataMigrationCompatible },
                proposerPrincipalId: proposer.result.principalId,
                implementerPrincipalId: implementer.result.principalId,
                idempotencyKey: `p3-create-${key}`,
              },
            });
            expect(pRes.status, key).toBe(201);
            const proposalId = pRes.json.proposalId;

            const bRes = await httpJson<{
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
                clientRequestKey: `ck-p3-${key}-${randomUUID()}`,
                rdCostMicroUsd: '40000',
                idempotencyKey: `p3-build-${key}`,
              },
            });
            expect(bRes.status).toBe(200);
            const rcpt = bRes.json.buildReceipt;
            const candidateHash = bRes.json.proposal.candidateHash;

            const vRes = await httpJson<{ attestation: { attestationId: string } }>(
              `${baseUrl}/api/self-rd/proposals/${proposalId}/verify`,
              {
                method: 'POST',
                token: verifier.result.apiToken!,
                body: {
                  unifiedDiff: rcpt.unifiedDiff,
                  sourceDigest: rcpt.sourceDigest,
                  dependenciesLockDigest: rcpt.dependenciesLockDigest,
                  sandboxImageDigest: rcpt.sandboxImageDigest,
                  rdCostMicroUsd: rcpt.rdCostMicroUsd,
                  ciCostMicroUsd: '20000',
                  idempotencyKey: `p3-verify-${key}`,
                },
              },
            );
            expect(vRes.status).toBe(201);

            const workloadUnitKey = `p3-workload-${key}`;
            const baseUsageIds = await seedCohortMeasuredUsage(bus, {
              companyId: company.companyId,
              actorPrincipalId: company.founderPrincipalId,
              envelopeId: p3CostEnv.result.envelopeId,
              scopeRef,
              targetHash: baselineHash,
              totalAmountMicroUsd: 350_000n,
              runCount: 20,
              keyPrefix: `p3-base-cohort-${key}`,
              modelName: 'baseline-model',
              workloadUnitKey,
            });
            const candUsageIds = await seedCohortMeasuredUsage(bus, {
              companyId: company.companyId,
              actorPrincipalId: company.founderPrincipalId,
              envelopeId: p3CostEnv.result.envelopeId,
              scopeRef,
              targetHash: candidateHash,
              canaryProposalId: proposalId as SystemChangeProposalId,
              totalAmountMicroUsd: 40_000n,
              runCount: 20,
              keyPrefix: `p3-cand-cohort-${key}`,
              modelName: 'candidate-model',
              workloadUnitKey,
            });
            const baseMeas = await httpJson<{ measurementId: string }>(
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
                  idempotencyKey: `p3-cost-base-${key}`,
                },
              },
            );
            expect(baseMeas.status, `baseMeas ${key}`).toBe(201);
            const candMeas = await httpJson<{ measurementId: string }>(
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
                  maintenanceMicroUsd: '40000',
                  humanMinutes: 0,
                  humanMinutesCostMicroUsd: '0',
                  usageEntryIds: [...candUsageIds],
                  evidenceRefs: candUsageIds.map((id) => `usage_entry:${id}`),
                  idempotencyKey: `p3-cost-cand-${key}`,
                },
              },
            );
            expect(candMeas.status, `candMeas ${key}`).toBe(201);

            return {
              proposalId,
              attestationId: vRes.json.attestation.attestationId,
              baselineMeasurementId: baseMeas.json.measurementId,
              candidateMeasurementId: candMeas.json.measurementId,
              workloadUnitKey,
              scopeRef,
            };
          };

          const pA = await buildAndVerify('canary-a', 'packages/runtime/src/context/p3-a.ts', true);
          const pB = await buildAndVerify('overlap-b', 'packages/runtime/src/context/p3-b.ts', true);
          const pMig = await buildAndVerify('mig-c', 'packages/runtime/src/context/p3-mig.ts', false);

          // 1. Agent & service blocked on decision; 3-domain SoD colluders blocked; baselineHash drift 409; R-05 non-positive net savings 403
          for (const nonHuman of [worker.result.apiToken!, svcActor.result.apiToken!]) {
            const denyNonHuman = await httpJson(`${baseUrl}/api/self-rd/proposals/${pA.proposalId}/decisions`, {
              method: 'POST',
              token: nonHuman,
              body: {
                attestationId: pA.attestationId,
                decision: 'CANARY',
                currentBaselineHash: baselineHash,
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: pA.baselineMeasurementId,
                candidateMeasurementId: pA.candidateMeasurementId,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: `p3-nh-${randomUUID()}`,
              },
            });
            expect(denyNonHuman.status).toBe(403);
          }

          for (const colluderToken of [
            proposer.result.apiToken!,
            implementer.result.apiToken!,
            verifier.result.apiToken!,
          ]) {
            const denySod = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/self-rd/proposals/${pA.proposalId}/decisions`,
              {
                method: 'POST',
                token: colluderToken,
                body: {
                  attestationId: pA.attestationId,
                  decision: 'CANARY',
                  currentBaselineHash: baselineHash,
                  expiresAtIso: '2099-01-01T00:00:00.000Z',
                  rolloutPolicy: { initialTrafficBps: 500 },
                  baselineMeasurementId: pA.baselineMeasurementId,
                  candidateMeasurementId: pA.candidateMeasurementId,
                  qualityNonInferior: true,
                  securityGatesPassed: true,
                  idempotencyKey: `p3-sod-${randomUUID()}`,
                },
              },
            );
            expect(denySod.status).toBe(403);
            expect(denySod.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
          }

          // baselineHash drift -> 409 CONFLICT_CAS
          const driftRes = await httpJson<{ error: { code: string } }>(
            `${baseUrl}/api/self-rd/proposals/${pA.proposalId}/decisions`,
            {
              method: 'POST',
              token: approver.result.apiToken!,
              body: {
                attestationId: pA.attestationId,
                decision: 'CANARY',
                currentBaselineHash: sha256Hex('drifted-hash'),
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: pA.baselineMeasurementId,
                candidateMeasurementId: pA.candidateMeasurementId,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: 'p3-drift',
              },
            },
          );
          expect(driftRes.status).toBe(409);
          expect(driftRes.json.error.code).toBe('CONFLICT_CAS');

          // R-05 negative net savings (authoritative rd 40k + ci 20k + maint 40k + exec 40k = 140k >= 100k baseline) -> 403
          const lowBaseUsageIds = await seedCohortMeasuredUsage(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            envelopeId: p3CostEnv.result.envelopeId,
            scopeRef: pA.scopeRef,
            targetHash: baselineHash,
            totalAmountMicroUsd: 100_000n,
            runCount: 20,
            keyPrefix: 'p3-lowbase-cohort',
            modelName: 'baseline-model',
            workloadUnitKey: pA.workloadUnitKey,
          });
          const lowBaseMeas = await httpJson<{ measurementId: string }>(
            `${baseUrl}/api/self-rd/cost-measurements`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                role: 'BASELINE',
                scopeRef: pA.scopeRef,
                targetHash: baselineHash,
                workloadUnitKey: pA.workloadUnitKey,
                sampleSize: 20,
                observationWindowSeconds: 1,
                sourceKind: 'MEASURED_LEDGER',
                maintenanceMicroUsd: '0',
                humanMinutes: 0,
                humanMinutesCostMicroUsd: '0',
                usageEntryIds: [...lowBaseUsageIds],
                evidenceRefs: lowBaseUsageIds.map((id) => `usage_entry:${id}`),
                idempotencyKey: 'p3-r05-low-base',
              },
            },
          );
          expect(lowBaseMeas.status).toBe(201);

          const r05Res = await httpJson<{ error: { code: string; message: string } }>(
            `${baseUrl}/api/self-rd/proposals/${pA.proposalId}/decisions`,
            {
              method: 'POST',
              token: approver.result.apiToken!,
              body: {
                attestationId: pA.attestationId,
                decision: 'CANARY',
                currentBaselineHash: baselineHash,
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: lowBaseMeas.json.measurementId,
                candidateMeasurementId: pA.candidateMeasurementId,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: 'p3-r05-fail',
              },
            },
          );
          expect(r05Res.status).toBe(403);
          expect(r05Res.json.error.message).toMatch(/no_positive_full_cost_net_savings_vs_baseline/);

          // 2. Independent human approver launches CANARY for pA
          const canaryA = await httpJson<{
            rollout: { rolloutId: string; status: string; currentTrafficBps: number };
          }>(`${baseUrl}/api/self-rd/proposals/${pA.proposalId}/decisions`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              attestationId: pA.attestationId,
              decision: 'CANARY',
              currentBaselineHash: baselineHash,
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 500, maxStepBps: 500 },
              baselineMeasurementId: pA.baselineMeasurementId,
              candidateMeasurementId: pA.candidateMeasurementId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'p3-canary-a',
            },
          });
          expect(canaryA.status).toBe(201);
          const rolloutIdA = canaryA.json.rollout.rolloutId;

          // ADV-11 overlapping same mutex_group blocked without combinedRegressionAttestationId
          const overlapDeny = await httpJson(`${baseUrl}/api/self-rd/proposals/${pB.proposalId}/decisions`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              attestationId: pB.attestationId,
              decision: 'CANARY',
              currentBaselineHash: baselineHash,
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 400 },
              baselineMeasurementId: pB.baselineMeasurementId,
              candidateMeasurementId: pB.candidateMeasurementId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'p3-overlap-deny',
            },
          });
          expect(overlapDeny.status).toBe(403);

          // 3. Seed live opc.lease + M6 opc.compute_lease + XI-15 facts (usage_entry, commercial_fact, dispatch_attempt UNKNOWN)
          const workerTask = await createTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'p3-wtask',
            title: 'Active Canary Lease Task',
            steps: [{ stepKey: 's1', title: 'Step 1', assignedPrincipalId: worker.result.principalId }],
          });
          await transitionTask(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'p3-wtask-rdy',
            taskId: workerTask.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
          });
          const claim = await claimStep(bus, {
            companyId: company.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'p3-claim',
            stepId: workerTask.result.steps[0]!.stepId,
          });
          const poolRes = await registerComputePool(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'p3-cpool',
            poolKey: 'p3-local-gpu',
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
            idempotencyKey: 'p3-cpool-obs',
            poolId: poolRes.result.poolId,
            expectedVersion: 1,
            observedVramMb: 16_384,
            observedSlots: 8,
            observedTempCelsius: 55,
            capacityEvidenceRef: 'probe://gpu-p3',
          });
          const computeLease = await acquireComputeLease(bus, {
            companyId: company.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'p3-clease',
            poolId: poolRes.result.poolId,
            holderPrincipalId: worker.result.principalId,
            taskId: workerTask.result.taskId,
            stepId: workerTask.result.steps[0]!.stepId,
            requiredVramMb: 4_096,
            requiredSlots: 1,
            isEmergency: false,
            requiredResidency: 'US_ONLY',
            allowRemoteFallback: false,
          });

          const xiEnvId = randomUUID();
          await pool.query(
            `INSERT INTO opc.envelope (company_id, id, account_id, label, cap, free, delegated, held, risk, actual)
             VALUES ($1, $2, $3, 'p3-xi15-env', 100000, 100000, 0, 0, 0, 0)`,
            [company.companyId, xiEnvId, company.budgetAccountId],
          );
          const xiUsageId = randomUUID();
          await pool.query(
            `INSERT INTO opc.usage_entry (company_id, id, envelope_id, provider_account, bill_line, amount, task_id, step_id, principal_id)
             VALUES ($1, $2, $3, 'openai:main', $4, 22000, $5, $6, $7)`,
            [company.companyId, xiUsageId, xiEnvId, `p3-u-${xiUsageId}`, workerTask.result.taskId, workerTask.result.steps[0]!.stepId, worker.result.principalId],
          );
          const intentId = randomUUID();
          await pool.query(
            `INSERT INTO opc.action_intent (company_id, id, task_id, step_id, run_id, requester_principal_id, capability_ref, business_key, params_hash, status)
             VALUES ($1, $2, $3, $4, $5, $6, 'email.send', $7, $8, 'UNKNOWN')`,
            [company.companyId, intentId, workerTask.result.taskId, workerTask.result.steps[0]!.stepId, claim.result.runId, worker.result.principalId, `biz-${intentId}`, sha256Hex('p3-intent')],
          );
          const unknownAttemptId = randomUUID();
          await pool.query(
            `INSERT INTO opc.dispatch_attempt (company_id, id, action_intent_id, task_id, step_id, run_id, lease_id, producer_principal_id, attempt_no, status, stop_epoch)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 'UNKNOWN', 0)`,
            [company.companyId, unknownAttemptId, intentId, workerTask.result.taskId, workerTask.result.steps[0]!.stepId, claim.result.runId, claim.result.leaseId, worker.result.principalId],
          );

          // Healthy expansion -> EXPANDING
          const expandRes = await httpJson<{ rollout: { status: string; currentTrafficBps: number } }>(
            `${baseUrl}/api/self-rd/rollouts/${rolloutIdA}/telemetry`,
            {
              method: 'POST',
              token: approver.result.apiToken!,
              body: {
                requestedTrafficBps: 1_000,
                sampleSize: 20,
                observedPasses: 20,
                unknownCount: 0,
                errorBudgetRemainingBps: 900,
                sloBreached: false,
                securityAlert: false,
                qualityRegression: false,
                incrementalCostMicroUsd: '10000',
                idempotencyKey: 'p3-tel-expand',
              },
            },
          );
          expect(expandRes.status).toBe(201);
          expect(expandRes.json.rollout.status).toBe('EXPANDING');
          expect(expandRes.json.rollout.currentTrafficBps).toBe(1_000);

          // SLO/error-budget breach -> AUTO_ROLLBACK_QUARANTINE!
          const breachRes = await httpJson<{
            observation: { actionTaken: string };
            rollout: { status: string; currentTrafficBps: number; fencedWorkerEpoch: string };
            proposal: { status: string };
            rollbackLog: {
              historicalFactsPreserved: boolean;
              reconcileRefs: string[];
              fencedWorkerCount: number;
            };
          }>(`${baseUrl}/api/self-rd/rollouts/${rolloutIdA}/telemetry`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              requestedTrafficBps: 1_200,
              sampleSize: 20,
              observedPasses: 10,
              unknownCount: 2,
              errorBudgetRemainingBps: -150,
              sloBreached: true,
              securityAlert: false,
              qualityRegression: false,
              incrementalCostMicroUsd: '10000',
              reconcileRefs: ['effect://lg07-charge-1'],
              reason: 'SLO error budget breach',
              idempotencyKey: 'p3-tel-breach',
            },
          });
          expect(breachRes.status).toBe(201);
          expect(breachRes.json.observation.actionTaken).toBe('AUTO_ROLLBACK_QUARANTINE');
          expect(breachRes.json.rollout.status).toBe('AUTO_ROLLED_BACK');
          expect(breachRes.json.rollout.currentTrafficBps).toBe(0);
          expect(breachRes.json.proposal.status).toBe('QUARANTINED');
          expect(breachRes.json.rollbackLog.historicalFactsPreserved).toBe(true);
          expect(breachRes.json.rollbackLog.fencedWorkerCount).toBe(2);
          expect(breachRes.json.rollbackLog.reconcileRefs).toEqual(
            expect.arrayContaining([`dispatch_attempt:${unknownAttemptId}`, 'effect://lg07-charge-1']),
          );

          // Verify kernel lease fenced, compute lease UNKNOWN_DISCONNECTED with pool hold preserved, XI-15 rows preserved, non-resurrectable!
          expect(
            (await pool.query('SELECT active, revoked FROM opc.lease WHERE id = $1', [claim.result.leaseId])).rows[0],
          ).toEqual({ active: false, revoked: true });
          expect(
            (await pool.query('SELECT state FROM opc.compute_lease WHERE id = $1', [computeLease.result.lease.leaseId])).rows[0],
          ).toEqual({ state: 'UNKNOWN_DISCONNECTED' });
          expect(
            (await pool.query('SELECT vram_reserved_mb, slots_reserved FROM opc.compute_pool WHERE id = $1', [poolRes.result.poolId])).rows[0],
          ).toEqual({ vram_reserved_mb: 4_096, slots_reserved: 1 });
          expect(
            (await pool.query('SELECT amount::text FROM opc.usage_entry WHERE id = $1', [xiUsageId])).rows[0],
          ).toEqual({ amount: '22000' });
          expect(
            (await pool.query('SELECT status FROM opc.dispatch_attempt WHERE id = $1', [unknownAttemptId])).rows[0],
          ).toEqual({ status: 'UNKNOWN' });

          const resResurrect = await httpJson(`${baseUrl}/api/self-rd/rollouts/${rolloutIdA}/telemetry`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              requestedTrafficBps: 500,
              sampleSize: 10,
              observedPasses: 10,
              unknownCount: 0,
              errorBudgetRemainingBps: 1000,
              sloBreached: false,
              securityAlert: false,
              qualityRegression: false,
              incrementalCostMicroUsd: '1000',
              idempotencyKey: 'p3-resurrect-block',
            },
          });
          expect(resResurrect.status).toBe(409);

          // 4. ADV-11 incompatibleDataMigration halts cleanly as HALTED_MIGRATION without expanding traffic!
          const migCanary = await httpJson<{ rollout: { rolloutId: string } }>(
            `${baseUrl}/api/self-rd/proposals/${pMig.proposalId}/decisions`,
            {
              method: 'POST',
              token: approver.result.apiToken!,
              body: {
                attestationId: pMig.attestationId,
                decision: 'CANARY',
                currentBaselineHash: baselineHash,
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: pMig.baselineMeasurementId,
                candidateMeasurementId: pMig.candidateMeasurementId,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: 'p3-mig-canary',
              },
            },
          );
          expect(migCanary.status).toBe(201);

          const haltRes = await httpJson<{
            observation: { actionTaken: string };
            rollout: { status: string; currentTrafficBps: number };
            rollbackLog: { dataMigrationCompatible: boolean };
          }>(`${baseUrl}/api/self-rd/rollouts/${migCanary.json.rollout.rolloutId}/telemetry`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              requestedTrafficBps: 1_500,
              sampleSize: 10,
              observedPasses: 10,
              unknownCount: 0,
              errorBudgetRemainingBps: 900,
              sloBreached: false,
              securityAlert: false,
              qualityRegression: false,
              incompatibleDataMigration: true,
              incrementalCostMicroUsd: '5000',
              idempotencyKey: 'p3-mig-halt',
            },
          });
          expect(haltRes.status).toBe(201);
          expect(haltRes.json.observation.actionTaken).toBe('HALT_INCOMPATIBLE_MIGRATION');
          expect(haltRes.json.rollout.status).toBe('HALTED_MIGRATION');
          expect(haltRes.json.rollout.currentTrafficBps).toBe(500);
          expect(haltRes.json.rollbackLog.dataMigrationCompatible).toBe(false);
        } finally {
          await app.close();
        }
      });
      expect(listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 90_000);

  it('Pillar 4 (R-05 Full-Cost Promotion & Dual-Mode CLI Proof) — Clean replacement passes real Docker build/CI, CANARY -> telemetry -> human PROMOTE (ACTIVE/PROMOTED, exact BigInt netSavings), verified by opc self-rd CLI with zero orphan Docker containers', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-lg07-p4-store-'));
    const containerPrefix = `opc-sbx-lg07p4-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);

        const company = await bootstrapCompany(pool, {
          companyName: 'LG-07 Pillar 4 Promotion Corp',
          capMicroUsd: microUsd(9_007_199_254_740_999n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'lg07-p4-boot',
        });
        const proposer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p4-prop',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'P4 Proposer',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const implementer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p4-impl',
          orgId: company.rootOrgId,
          kind: 'agent',
          name: 'P4 Implementer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const verifier = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p4-ver',
          orgId: company.rootOrgId,
          kind: 'service',
          name: 'P4 Verifier',
          permissions: ['step.verify', 'view.query'],
          issueApiToken: true,
        });
        const approver = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p4-app',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'P4 Independent Founder',
          permissions: ['capability.publish', 'org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const reviewer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'lg07-p4-rev',
          orgId: company.rootOrgId,
          kind: 'human',
          name: 'P4 Capability Reviewer',
          permissions: ['step.verify', 'capability.publish', 'view.query'],
        });

        await seedReusableCapabilitiesAndAnomalies(pool, bus, {
          companyId: company.companyId,
          founderPrincipalId: company.founderPrincipalId,
          orgId: company.rootOrgId,
          proposerId: proposer.result.principalId,
          reviewerId: reviewer.result.principalId,
          budgetAccountId: company.budgetAccountId,
          keyPrefix: 'lg07-p4',
        });

        const app = createOpcServer({ pool, bus, sandboxRunner: dockerRunner, artifactStore });
        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
          const founderToken = company.founderToken!;

          const diagRes = await httpJson<{ findings: Array<{ findingId: string; evidenceRefs: string[] }> }>(
            `${baseUrl}/api/self-rd/diagnose`,
            {
              method: 'POST',
              token: founderToken,
              body: { costAnomalyThresholdMicroUsd: '100000', idempotencyKey: 'lg07-p4-diag' },
            },
          );
          const finding = diagRes.json.findings[0]!;
          const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
          const scopeRef = 'packages/runtime/src/context/clean-replacement.ts';

          const regBaseRes = await httpJson(`${baseUrl}/api/self-rd/baselines`, {
            method: 'POST',
            token: founderToken,
            body: {
              scopeRef,
              baselineHash,
              activeReleaseRef: 'v1.3.0',
              idempotencyKey: 'lg07-p4-reg-base',
            },
          });
          expect(regBaseRes.status).toBe(201);

          const propRes = await httpJson<{ proposalId: string }>(`${baseUrl}/api/self-rd/proposals`, {
            method: 'POST',
            token: proposer.result.apiToken!,
            body: {
              findingId: finding.findingId,
              title: 'Clean replacement full-cost win',
              baseRelease: 'v1.3.0',
              baselineHash,
              scopeRef,
              mutexGroup: 'p4-clean-mutex',
              riskLevel: 'LOW',
              evidenceRefs: finding.evidenceRefs,
              targetMetrics: { targetLatencyP95Ms: 35 },
              costCapMicroUsd: '900719925474099500',
              trafficCapBps: 5_000,
              rollbackPlan: { previousReleaseRef: 'v1.2.9', dataMigrationCompatible: true },
              proposerPrincipalId: proposer.result.principalId,
              implementerPrincipalId: implementer.result.principalId,
              idempotencyKey: 'lg07-p4-prop',
            },
          });
          expect(propRes.status).toBe(201);
          const proposalId = propRes.json.proposalId;

          const buildRes = await httpJson<{
            blocked: boolean;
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
              clientRequestKey: `ck-p4-${randomUUID()}`,
              rdCostMicroUsd: '30000',
              idempotencyKey: 'lg07-p4-build',
            },
          });
          expect(buildRes.status).toBe(200);
          expect(buildRes.json.blocked).toBe(false);
          const rcpt = buildRes.json.buildReceipt;
          const candidateHash = buildRes.json.proposal.candidateHash;

          const verRes = await httpJson<{ attestation: { attestationId: string; verdict: string } }>(
            `${baseUrl}/api/self-rd/proposals/${proposalId}/verify`,
            {
              method: 'POST',
              token: verifier.result.apiToken!,
              body: {
                unifiedDiff: rcpt.unifiedDiff,
                sourceDigest: rcpt.sourceDigest,
                dependenciesLockDigest: rcpt.dependenciesLockDigest,
                sandboxImageDigest: rcpt.sandboxImageDigest,
                rdCostMicroUsd: rcpt.rdCostMicroUsd,
                ciCostMicroUsd: '15000',
                idempotencyKey: 'lg07-p4-verify',
              },
            },
          );
          expect(verRes.status).toBe(201);
          expect(verRes.json.attestation.verdict).toBe('PASS');

          const p4Env = await openEnvelope(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'lg07-p4-cost-env',
            accountId: company.budgetAccountId as never,
            label: 'lg07-p4-cost-env',
            capMicroUsd: microUsd(1_000_000n),
          });
          const p4CandUsageIds = await seedCohortMeasuredUsage(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            envelopeId: p4Env.result.envelopeId,
            scopeRef,
            targetHash: candidateHash,
            canaryProposalId: proposalId as SystemChangeProposalId,
            totalAmountMicroUsd: 25_000n,
            runCount: 25,
            keyPrefix: 'lg07-p4-cand-cohort',
            modelName: 'candidate-model',
            workloadUnitKey: 'lg07-p4-workload',
          });

          const baseMeasP4 = await httpJson<{ measurementId: string }>(
            `${baseUrl}/api/self-rd/cost-measurements`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                role: 'BASELINE',
                scopeRef,
                targetHash: baselineHash,
                workloadUnitKey: 'lg07-p4-workload',
                sampleSize: 25,
                observationWindowSeconds: 60,
                sourceKind: 'HUMAN_FROZEN_BASELINE',
                directExecutionMicroUsd: '900719925474099900',
                maintenanceMicroUsd: '0',
                humanMinutes: 0,
                humanMinutesCostMicroUsd: '0',
                evidenceRefs: [`system_scope_baseline:${scopeRef}`],
                idempotencyKey: 'lg07-p4-cost-base',
              },
            },
          );
          expect(baseMeasP4.status).toBe(201);

          const candMeasP4 = await httpJson<{ measurementId: string }>(
            `${baseUrl}/api/self-rd/cost-measurements`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                role: 'CANDIDATE',
                scopeRef,
                targetHash: candidateHash,
                proposalId,
                workloadUnitKey: 'lg07-p4-workload',
                sampleSize: 25,
                observationWindowSeconds: 1,
                sourceKind: 'MEASURED_LEDGER',
                maintenanceMicroUsd: '20000',
                humanMinutes: 0,
                humanMinutesCostMicroUsd: '0',
                usageEntryIds: [...p4CandUsageIds],
                evidenceRefs: p4CandUsageIds.map((id) => `usage_entry:${id}`),
                idempotencyKey: 'lg07-p4-cost-cand',
              },
            },
          );
          expect(candMeasP4.status).toBe(201);

          // netSavings = 900719925474099900 - (30000 + 15000 + 20000 + 25000) = 900719925474009900
          const expectedNetSavings = '900719925474009900';

          const canaryRes = await httpJson<{
            rollout: { rolloutId: string; status: string };
            netSavingsMicroUsd: string;
          }>(`${baseUrl}/api/self-rd/proposals/${proposalId}/decisions`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              attestationId: verRes.json.attestation.attestationId,
              decision: 'CANARY',
              currentBaselineHash: baselineHash,
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 1_000, maxStepBps: 1_000 },
              baselineMeasurementId: baseMeasP4.json.measurementId,
              candidateMeasurementId: candMeasP4.json.measurementId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'lg07-p4-canary',
            },
          });
          expect(canaryRes.status).toBe(201);
          expect(canaryRes.json.rollout.status).toBe('CANARY_ACTIVE');
          expect(canaryRes.json.netSavingsMicroUsd).toBe(expectedNetSavings);
          const rolloutId = canaryRes.json.rollout.rolloutId;

          const telRes = await httpJson<{
            observation: { actionTaken: string };
            rollout: { status: string; currentTrafficBps: number };
          }>(`${baseUrl}/api/self-rd/rollouts/${rolloutId}/telemetry`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              requestedTrafficBps: 2_000,
              sampleSize: 25,
              observedPasses: 25,
              unknownCount: 0,
              errorBudgetRemainingBps: 980,
              sloBreached: false,
              securityAlert: false,
              qualityRegression: false,
              incrementalCostMicroUsd: '10000',
              idempotencyKey: 'lg07-p4-tel',
            },
          });
          expect(telRes.status).toBe(201);
          expect(telRes.json.observation.actionTaken).toBe('EXPAND');

          const promoteRes = await httpJson<{
            decision: { decision: string; netSavingsMicroUsd: string };
            proposal: { status: string };
            rollout: { status: string };
            netSavingsMicroUsd: string;
          }>(`${baseUrl}/api/self-rd/proposals/${proposalId}/decisions`, {
            method: 'POST',
            token: approver.result.apiToken!,
            body: {
              attestationId: verRes.json.attestation.attestationId,
              decision: 'PROMOTE',
              currentBaselineHash: baselineHash,
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 1_000, maxStepBps: 1_000 },
              baselineMeasurementId: baseMeasP4.json.measurementId,
              candidateMeasurementId: candMeasP4.json.measurementId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'lg07-p4-promote',
            },
          });
          expect(promoteRes.status).toBe(201);
          expect(promoteRes.json.decision.decision).toBe('PROMOTE');
          expect(promoteRes.json.proposal.status).toBe('ACTIVE');
          expect(promoteRes.json.rollout.status).toBe('PROMOTED');
          expect(promoteRes.json.netSavingsMicroUsd).toBe(expectedNetSavings);

          // Runtime router now routes 100% traffic to PROMOTED candidate!
          const promotedRouteRes = await httpJson<{
            selectedTarget: string;
            rolloutStatus: string;
            targetHash: string;
          }>(`${baseUrl}/api/self-rd/runtime/route`, {
            method: 'POST',
            token: founderToken,
            body: { scopeRef, routingKey: 'p4-promoted-check' },
          });
          expect(promotedRouteRes.status).toBe(200);
          expect(promotedRouteRes.json.selectedTarget).toBe('CANDIDATE');
          expect(promotedRouteRes.json.rolloutStatus).toBe('PROMOTED');
          expect(promotedRouteRes.json.targetHash).toBe(candidateHash);

          // Verify promoted state & exact BigInt savings via CLI in BOTH HTTP and Direct-DB modes!
          const cliDecisionsHttp = await runCli(
            ['self-rd', 'decisions', 'list', '--proposal-id', proposalId, '--decision', 'PROMOTE', '--server-url', baseUrl, '--token', founderToken],
            { pool },
          );
          expect(cliDecisionsHttp.exitCode, cliDecisionsHttp.stderr).toBe(0);
          expect(cliDecisionsHttp.stdout).toContain(expectedNetSavings);

          const cliRolloutsDb = await runCli(
            ['self-rd', 'rollouts', 'list', '--proposal-id', proposalId, '--status', 'PROMOTED', '--token', founderToken],
            { pool },
          );
          expect(cliRolloutsDb.exitCode, cliRolloutsDb.stderr).toBe(0);
          expect(JSON.parse(cliRolloutsDb.stdout)).toMatchObject({
            rollouts: [expect.objectContaining({ status: 'PROMOTED', rolloutId })],
          });

          const cliTelemetryHttp = await runCli(
            ['self-rd', 'telemetry', 'list', '--rollout-id', rolloutId, '--server-url', baseUrl, '--token', founderToken],
            { pool },
          );
          expect(cliTelemetryHttp.exitCode, cliTelemetryHttp.stderr).toBe(0);
          expect(JSON.parse(cliTelemetryHttp.stdout)).toMatchObject({
            observations: [expect.objectContaining({ actionTaken: 'EXPAND' })],
          });
        } finally {
          await app.close();
        }
      });
      expect(listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 90_000);
});
