import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
  createSystemChangeProposal,
  registerSystemScopeBaseline,
  runSelfDiagnosisScan,
} from '../../packages/evolution/src/index.js';
import { DockerSandboxRunner, LocalArtifactStore } from '../../packages/gateway/src/index.js';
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
  microUsd,
  nonNegativeMicroUsd,
  type CompanyId,
  type EnvelopeId,
  type PrincipalId,
  type SystemChangeProposalId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const CONSOLE_DIR = resolve(process.cwd(), 'apps/console');
const CONSOLE_VITE_BIN = resolve(CONSOLE_DIR, 'node_modules/vite/bin/vite.js');

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  options: {
    readonly method: 'GET' | 'POST';
    readonly token?: string;
    readonly extraHeaders?: Readonly<Record<string, string>>;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: T }> {
  const headers: Record<string, string> = {
    ...(options.extraHeaders ?? {}),
  };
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

async function seedTenantSignalAndProposal(
  pool: Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0],
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly founderPrincipalId: PrincipalId;
    readonly proposerPrincipalId: PrincipalId;
    readonly implementerPrincipalId: PrincipalId;
    readonly keyPrefix: string;
  },
): Promise<{
  readonly findingId: string;
  readonly proposalId: string;
  readonly baselineHash: string;
  readonly envelopeId: string;
  readonly usageEntryId: string;
}> {
  const env = await openEnvelope(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-env`,
    accountId: (
      await pool.query<{ readonly id: string }>(
        'SELECT id FROM opc.budget_account WHERE company_id = $1 LIMIT 1',
        [params.companyId],
      )
    ).rows[0]!.id as never,
    label: `${params.keyPrefix}-usage-env`,
    capMicroUsd: microUsd(2_000_000n),
  });
  const usageEntryId = randomUUID();
  await pool.query(
    `INSERT INTO opc.usage_entry (
       company_id, id, envelope_id, provider_account, bill_line, amount, model_name, principal_id
     ) VALUES ($1, $2, $3, 'openai:main', $4, 320000, 'gpt-4o-heavy', $5)`,
    [
      params.companyId,
      usageEntryId,
      env.result.envelopeId,
      `${params.keyPrefix}-bill`,
      params.proposerPrincipalId,
    ],
  );
  await registerTechDebtItem(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-debt`,
    assetRef: 'packages/runtime/src/context/legacy-norm.ts',
    assetKind: 'MODULE',
    criticality: 'STANDARD',
    ownerPrincipalId: params.founderPrincipalId,
    purpose: 'Repeated normalization overhead',
    maintenanceCommitment: 'Weekly check',
    exitCriteria: 'Replace with linear normalizer',
    upkeepCostMicroUsd: microUsd(120_000n),
  });

  const scanRes = await runSelfDiagnosisScan(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.proposerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-diag`,
    costAnomalyThresholdMicroUsd: microUsd(100_000n),
  });
  const finding = scanRes.result.findings[0]!;
  const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
  const scopeRef = 'packages/runtime/src/context/clean-norm.ts';

  await registerSystemScopeBaseline(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-baseline-reg`,
    scopeRef,
    baselineHash,
    activeReleaseRef: 'v1.3.0',
  });

  const prop = await createSystemChangeProposal(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.proposerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-prop`,
    findingId: finding.findingId,
    title: `Optimize ${params.keyPrefix}`,
    baseRelease: 'v1.3.0',
    baselineHash,
    scopeRef,
    mutexGroup: `${params.keyPrefix}-mutex`,
    riskLevel: 'MEDIUM',
    evidenceRefs: [...finding.evidenceRefs],
    targetMetrics: { targetLatencyP95Ms: 80 },
    costCapMicroUsd: microUsd(500_000n),
    trafficCapBps: 2_500,
    rollbackPlan: {
      previousReleaseRef: 'v1.2.9',
      dataMigrationCompatible: true,
      reconcileNotes: 'Safe instant revert',
    },
    proposerPrincipalId: params.proposerPrincipalId,
    implementerPrincipalId: params.implementerPrincipalId,
  });

  return {
    findingId: finding.findingId,
    proposalId: prop.result.proposalId,
    baselineHash,
    envelopeId: env.result.envelopeId,
    usageEntryId,
  };
}

describe('M7 Task 6: Control Plane M7 Self-R&D API, opc CLI & Founder Console v1.3', () => {
  let tempConsoleDistDir = '';

  beforeAll(async () => {
    tempConsoleDistDir = await mkdtemp(join(tmpdir(), 'opc-m7-console-dist-'));
    execFileSync(
      process.execPath,
      [CONSOLE_VITE_BIN, 'build', '--outDir', tempConsoleDistDir, '--emptyOutDir'],
      { cwd: CONSOLE_DIR, stdio: 'pipe' },
    );
  });

  afterAll(async () => {
    if (tempConsoleDistDir.length > 0) {
      await rm(tempConsoleDistDir, { recursive: true, force: true });
    }
  });

  it('enforces Bearer auth (401), strict .strict() Zod/query/params/int64/hex validation (400), agent RBAC (403), and cross-tenant isolation (404) across all 14 M7 routes', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'M7 Auth Tenant A',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm7-auth-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'M7 Auth Tenant B',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm7-auth-boot-b',
      });

      const proposerA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'm7-auth-prop-a',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'Tenant A Proposer Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'capability.publish', 'step.verify', 'view.query'],
        issueApiToken: true,
      });
      const implA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'm7-auth-impl-a',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'Tenant A Implementer Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'capability.publish', 'step.verify', 'view.query'],
        issueApiToken: true,
      });
      const verifierServiceA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'm7-auth-ver-a',
        orgId: companyA.rootOrgId,
        kind: 'service',
        name: 'Tenant A Verifier Service',
        permissions: ['step.verify', 'capability.publish', 'view.query'],
        issueApiToken: true,
      });
      const independentAgentA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'm7-auth-ind-agent-a',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'Tenant A Over-Granted Independent Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'capability.publish', 'step.verify', 'view.query'],
        issueApiToken: true,
      });

      const proposerB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm7-auth-prop-b',
        orgId: companyB.rootOrgId,
        kind: 'agent',
        name: 'Tenant B Proposer',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
      });
      const implB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm7-auth-impl-b',
        orgId: companyB.rootOrgId,
        kind: 'agent',
        name: 'Tenant B Implementer',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
      });

      const seededA = await seedTenantSignalAndProposal(pool, bus, {
        companyId: companyA.companyId,
        founderPrincipalId: companyA.founderPrincipalId,
        proposerPrincipalId: proposerA.result.principalId,
        implementerPrincipalId: implA.result.principalId,
        keyPrefix: 'm7-auth-a',
      });
      const seededB = await seedTenantSignalAndProposal(pool, bus, {
        companyId: companyB.companyId,
        founderPrincipalId: companyB.founderPrincipalId,
        proposerPrincipalId: proposerB.result.principalId,
        implementerPrincipalId: implB.result.principalId,
        keyPrefix: 'm7-auth-b',
      });

      // Boot server WITHOUT sandboxRunner first to verify clean 400 VALIDATION_ERROR for unconfigured staging/CI runtimes
      const unconfiguredApp = createOpcServer({ pool, bus });
      try {
        const unconfUrl = await unconfiguredApp.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = companyA.founderToken!;
        const implToken = implA.result.apiToken!;
        const verToken = verifierServiceA.result.apiToken!;
        const bogusUuid = 'not-a-uuid';
        const randUuid = randomUUID();

        // 1. All M7 endpoints (including Batch 4 baselines, combined-regressions, cost-measurements, runtime/route) return 401 UNAUTHORIZED when unauthenticated
        const unauthChecks: Array<{ method: 'GET' | 'POST'; path: string; body?: unknown }> = [
          { method: 'POST', path: '/api/self-rd/diagnose', body: { idempotencyKey: 'u1' } },
          { method: 'GET', path: '/api/self-rd/findings' },
          { method: 'POST', path: '/api/self-rd/baselines', body: {} },
          { method: 'GET', path: '/api/self-rd/baselines' },
          { method: 'POST', path: '/api/self-rd/proposals', body: {} },
          { method: 'GET', path: '/api/self-rd/proposals' },
          { method: 'POST', path: `/api/self-rd/proposals/${randUuid}/build`, body: {} },
          { method: 'POST', path: `/api/self-rd/proposals/${randUuid}/verify`, body: {} },
          { method: 'GET', path: '/api/self-rd/attestations' },
          { method: 'POST', path: '/api/self-rd/combined-regressions', body: {} },
          { method: 'POST', path: '/api/self-rd/cost-measurements', body: {} },
          { method: 'GET', path: '/api/self-rd/cost-measurements' },
          { method: 'POST', path: `/api/self-rd/proposals/${randUuid}/decisions`, body: {} },
          { method: 'GET', path: '/api/self-rd/decisions' },
          { method: 'GET', path: '/api/self-rd/rollouts' },
          { method: 'POST', path: `/api/self-rd/rollouts/${randUuid}/telemetry`, body: {} },
          { method: 'GET', path: '/api/self-rd/telemetry' },
          { method: 'POST', path: `/api/self-rd/rollouts/${randUuid}/rollback`, body: {} },
          { method: 'GET', path: '/api/self-rd/rollbacks' },
          { method: 'POST', path: '/api/self-rd/runtime/route', body: {} },
        ];
        for (const check of unauthChecks) {
          const res = await httpJson(unconfUrl + check.path, {
            method: check.method,
            ...(check.body !== undefined ? { body: check.body } : {}),
          });
          expect(res.status, `${check.method} ${check.path}`).toBe(401);
          expect((res.json['error'] as { code: string }).code).toBe('UNAUTHORIZED');
        }

        // 2. Unconfigured staging/CI dependencies return 400 VALIDATION_ERROR (after auth + Zod)
        const unconfBuild = await httpJson(
          `${unconfUrl}/api/self-rd/proposals/${seededA.proposalId}/build`,
          {
            method: 'POST',
            token: implToken,
            body: { clientRequestKey: 'unconf-ck', idempotencyKey: 'unconf-build' },
          },
        );
        expect(unconfBuild.status).toBe(400);
        expect((unconfBuild.json['error'] as { code: string }).code).toBe('VALIDATION_ERROR');

        const unconfVerify = await httpJson(
          `${unconfUrl}/api/self-rd/proposals/${seededA.proposalId}/verify`,
          {
            method: 'POST',
            token: verToken,
            body: {
              unifiedDiff: 'diff --git a/x b/x\n@@ -0,0 +1,1 @@\n+export const X = 1;\n',
              sourceDigest: sha256Hex('x'),
              dependenciesLockDigest: sha256Hex('lock'),
              sandboxImageDigest: 'python:3.11-alpine',
              rdCostMicroUsd: '1000',
              ciCostMicroUsd: '500',
              idempotencyKey: 'unconf-verify',
            },
          },
        );
        expect(unconfVerify.status).toBe(400);
        expect((unconfVerify.json['error'] as { code: string }).code).toBe('VALIDATION_ERROR');

        // 3. Strict .strict() Zod validation across params, queries, bodies, nested objects, int64, hex, idempotencyKey
        const badRequests: Array<{ method: 'GET' | 'POST'; path: string; body?: unknown }> = [
          // Malformed UUID params
          {
            method: 'POST',
            path: `/api/self-rd/proposals/${bogusUuid}/build`,
            body: { clientRequestKey: 'ck', idempotencyKey: 'k' },
          },
          {
            method: 'POST',
            path: `/api/self-rd/proposals/${bogusUuid}/verify`,
            body: {
              unifiedDiff: 'x',
              sourceDigest: sha256Hex('a'),
              dependenciesLockDigest: sha256Hex('b'),
              sandboxImageDigest: 'img',
              rdCostMicroUsd: '1',
              ciCostMicroUsd: '1',
              idempotencyKey: 'k',
            },
          },
          {
            method: 'POST',
            path: `/api/self-rd/proposals/${bogusUuid}/decisions`,
            body: { idempotencyKey: 'k' },
          },
          {
            method: 'POST',
            path: `/api/self-rd/rollouts/${bogusUuid}/telemetry`,
            body: { idempotencyKey: 'k' },
          },
          {
            method: 'POST',
            path: `/api/self-rd/rollouts/${bogusUuid}/rollback`,
            body: { reason: 'r', idempotencyKey: 'k' },
          },
          // Query .strict() + limit bounds
          { method: 'GET', path: '/api/self-rd/findings?unknownKey=1' },
          { method: 'GET', path: '/api/self-rd/findings?limit=0' },
          { method: 'GET', path: '/api/self-rd/findings?limit=501' },
          { method: 'GET', path: '/api/self-rd/proposals?unknownKey=1' },
          { method: 'GET', path: '/api/self-rd/proposals?limit=501' },
          { method: 'GET', path: '/api/self-rd/attestations?unknownKey=1' },
          { method: 'GET', path: '/api/self-rd/decisions?unknownKey=1' },
          { method: 'GET', path: '/api/self-rd/rollouts?unknownKey=1' },
          { method: 'GET', path: '/api/self-rd/telemetry?unknownKey=1' },
          { method: 'GET', path: '/api/self-rd/rollbacks?unknownKey=1' },
          // Extra unknown body keys + missing idempotencyKey + int64 overflow
          {
            method: 'POST',
            path: '/api/self-rd/diagnose',
            body: { costAnomalyThresholdMicroUsd: '100' }, // missing idempotencyKey
          },
          {
            method: 'POST',
            path: '/api/self-rd/diagnose',
            body: { costAnomalyThresholdMicroUsd: '9223372036854775808', idempotencyKey: 'k' },
          },
          {
            method: 'POST',
            path: '/api/self-rd/diagnose',
            body: { extraUnknownField: true, idempotencyKey: 'k' },
          },
          {
            method: 'POST',
            path: '/api/self-rd/proposals',
            body: {
              findingId: seededA.findingId,
              title: 'Bad cost',
              baseRelease: 'v1.3.0',
              baselineHash: seededA.baselineHash,
              scopeRef: 'packages/runtime/src/context/x.ts',
              riskLevel: 'LOW',
              evidenceRefs: ['ev:1'],
              targetMetrics: {},
              costCapMicroUsd: '0', // must be positive
              trafficCapBps: 500,
              rollbackPlan: { previousReleaseRef: 'v1.2.9', dataMigrationCompatible: true, bogusNested: 1 },
              proposerPrincipalId: proposerA.result.principalId,
              implementerPrincipalId: implA.result.principalId,
              idempotencyKey: 'k',
            },
          },
          {
            method: 'POST',
            path: `/api/self-rd/proposals/${seededA.proposalId}/build`,
            body: {
              clientRequestKey: 'ck-bad-hex',
              dependenciesLockDigest: 'NOT_HEX',
              stagingTask: { command: ['curl', 'https://evil.test'] },
              idempotencyKey: 'k',
            },
          },
          // Removed legacy fields rejected strictly with 400 VALIDATION_ERROR
          {
            method: 'POST',
            path: `/api/self-rd/proposals/${seededA.proposalId}/verify`,
            body: {
              unifiedDiff: 'x',
              sourceDigest: sha256Hex('a'),
              dependenciesLockDigest: sha256Hex('b'),
              sandboxImageDigest: 'img',
              rdCostMicroUsd: '1',
              ciCostMicroUsd: '1',
              ciVerification: { command: ['python3', '-c', 'print(1)'] },
              idempotencyKey: 'k-ci-cmd',
            },
          },
          {
            method: 'POST',
            path: `/api/self-rd/proposals/${seededA.proposalId}/decisions`,
            body: {
              attestationId: randUuid,
              decision: 'CANARY',
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 500 },
              fullCostComparison: { baselineFullCostMicroUsd: '100' },
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'k-removed-cost',
            },
          },
          {
            method: 'POST',
            path: `/api/self-rd/rollouts/${randUuid}/telemetry`,
            body: {
              requestedTrafficBps: 500,
              sampleSize: 10,
              observedPasses: 10,
              unknownCount: 0,
              errorBudgetRemainingBps: 900,
              sloBreached: false,
              securityAlert: false,
              qualityRegression: false,
              incrementalCostMicroUsd: '100',
              combinedRegressionPassed: true,
              idempotencyKey: 'k-removed-comb',
            },
          },
        ];

        for (const req of badRequests) {
          const res = await httpJson(unconfUrl + req.path, {
            method: req.method,
            token: founderToken,
            ...(req.body !== undefined ? { body: req.body } : {}),
          });
          expect(res.status, `${req.method} ${req.path} body=${JSON.stringify(req.body)}`).toBe(400);
          expect((res.json['error'] as { code: string }).code).toBe('VALIDATION_ERROR');
        }
      } finally {
        await unconfiguredApp.close();
      }

      // Boot live server WITH real DockerSandboxRunner + LocalArtifactStore for RBAC + cross-tenant tests
      const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-auth-store-'));
      const containerPrefix = `opc-sbx-m7auth-${randomUUID().slice(0, 6)}-`;
      const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
      const artifactStore = new LocalArtifactStore(tempStoreDir);
      const app = createOpcServer({ pool, bus, sandboxRunner: dockerRunner, artifactStore });

      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderTokenA = companyA.founderToken!;
        const implTokenA = implA.result.apiToken!;
        const verTokenA = verifierServiceA.result.apiToken!;
        const propTokenA = proposerA.result.apiToken!;
        const indAgentTokenA = independentAgentA.result.apiToken!;

        // 4. Cross-tenant isolation (404 NOT_FOUND_OR_FORBIDDEN) even with forged x-company-id/x-principal-id headers!
        // Plus M7 review hardening: invalid sandbox task bounds/paths and case-insensitive reserved inputFiles
        // must fail cleanly with 400 VALIDATION_ERROR WITHOUT transitioning the DRAFT proposal to REJECTED.
        const preBuildBadCases: Array<{ readonly label: string; readonly body: unknown }> = [
          {
            label: 'memoryMb > 16384',
            body: {
              clientRequestKey: 'ck-bad-mem',
              stagingTask: { memoryMb: 32_768 },
              idempotencyKey: 'm7-bad-mem',
            },
          },
          {
            label: 'cpus > 64',
            body: {
              clientRequestKey: 'ck-bad-cpus',
              stagingTask: { cpus: 128 },
              idempotencyKey: 'm7-bad-cpus',
            },
          },
          {
            label: 'pidsLimit > 4096',
            body: {
              clientRequestKey: 'ck-bad-pids',
              stagingTask: { pidsLimit: 4_097 },
              idempotencyKey: 'm7-bad-pids',
            },
          },
          {
            label: 'image starting with dash',
            body: {
              clientRequestKey: 'ck-bad-img',
              stagingTask: { image: '--bad' },
              idempotencyKey: 'm7-bad-img',
            },
          },
          {
            label: 'outputFilePaths parent traversal',
            body: {
              clientRequestKey: 'ck-bad-outpath',
              stagingTask: { outputFilePaths: ['../escape'] },
              idempotencyKey: 'm7-bad-outpath',
            },
          },
          {
            label: 'sourceOutputPath Windows DOS reserved name',
            body: {
              clientRequestKey: 'ck-bad-dos',
              stagingTask: { sourceOutputPath: 'CON.ts' },
              idempotencyKey: 'm7-bad-dos',
            },
          },
          {
            label: 'case-insensitive Task.json overwrite',
            body: {
              clientRequestKey: 'ck-bad-task-json',
              stagingTask: { inputFiles: { 'Task.json': '{}' } },
              idempotencyKey: 'm7-bad-task-json',
            },
          },
          {
            label: 'normalized ./Task.json overwrite',
            body: {
              clientRequestKey: 'ck-bad-dot-task-json',
              stagingTask: { inputFiles: { './Task.json': '{}' } },
              idempotencyKey: 'm7-bad-dot-task-json',
            },
          },
        ];
        for (const badCase of preBuildBadCases) {
          const badRes = await httpJson(
            `${baseUrl}/api/self-rd/proposals/${seededA.proposalId}/build`,
            {
              method: 'POST',
              token: implTokenA,
              body: badCase.body,
            },
          );
          expect(badRes.status, badCase.label).toBe(400);
          expect((badRes.json['error'] as { code: string }).code, badCase.label).toBe(
            'VALIDATION_ERROR',
          );
        }

        const propsBeforeCleanBuild = await httpJson<{
          proposals: Array<{ proposalId: string; status: string; rdRuntimeState: string }>;
        }>(`${baseUrl}/api/self-rd/proposals?findingId=${seededA.findingId}`, {
          method: 'GET',
          token: founderTokenA,
        });
        expect(propsBeforeCleanBuild.status).toBe(200);
        expect(
          propsBeforeCleanBuild.json.proposals.find((p) => p.proposalId === seededA.proposalId),
        ).toMatchObject({ status: 'DRAFT', rdRuntimeState: 'NOT_STARTED' });

        const forgedHeaders = {
          'x-company-id': companyB.companyId,
          'x-principal-id': companyB.founderPrincipalId,
        };
        const crossTenantGets = [
          `/api/self-rd/proposals?findingId=${seededB.findingId}`,
          `/api/self-rd/attestations?proposalId=${seededB.proposalId}`,
          `/api/self-rd/decisions?proposalId=${seededB.proposalId}`,
          `/api/self-rd/rollouts?proposalId=${seededB.proposalId}`,
          `/api/self-rd/rollbacks?proposalId=${seededB.proposalId}`,
        ];
        for (const path of crossTenantGets) {
          const res = await httpJson(baseUrl + path, {
            method: 'GET',
            token: founderTokenA,
            extraHeaders: forgedHeaders,
          });
          expect(res.status, path).toBe(404);
          expect((res.json['error'] as { code: string }).code).toBe('NOT_FOUND_OR_FORBIDDEN');
        }

        const crossCreate = await httpJson(`${baseUrl}/api/self-rd/proposals`, {
          method: 'POST',
          token: founderTokenA,
          extraHeaders: forgedHeaders,
          body: {
            findingId: seededB.findingId,
            title: 'Cross tenant finding hijack',
            baseRelease: 'v1.3.0',
            baselineHash: seededB.baselineHash,
            scopeRef: 'packages/runtime/src/context/x.ts',
            riskLevel: 'LOW',
            evidenceRefs: ['ev:1'],
            targetMetrics: {},
            costCapMicroUsd: '50000',
            trafficCapBps: 500,
            rollbackPlan: { previousReleaseRef: 'v1.2.9', dataMigrationCompatible: true },
            proposerPrincipalId: proposerA.result.principalId,
            implementerPrincipalId: implA.result.principalId,
            idempotencyKey: 'm7-cross-create',
          },
        });
        expect(crossCreate.status).toBe(404);
        expect((crossCreate.json['error'] as { code: string }).code).toBe('NOT_FOUND_OR_FORBIDDEN');

        const crossBuild = await httpJson(
          `${baseUrl}/api/self-rd/proposals/${seededB.proposalId}/build`,
          {
            method: 'POST',
            token: implTokenA,
            extraHeaders: forgedHeaders,
            body: { clientRequestKey: 'ck-cross', idempotencyKey: 'm7-cross-build' },
          },
        );
        expect(crossBuild.status).toBe(404);

        // 5. Real Docker build on Tenant A proposal (using built-in DEFAULT_STAGING_PATCH_SCRIPT against registered baseline),
        // then prove Agent RBAC (403) on verify / decisions / telemetry / rollback!
        const scopeRef = 'packages/runtime/src/context/clean-norm.ts';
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
        }>(`${baseUrl}/api/self-rd/proposals/${seededA.proposalId}/build`, {
          method: 'POST',
          token: implTokenA,
          body: {
            clientRequestKey: `ck-rbac-${randomUUID()}`,
            rdCostMicroUsd: '15000',
            idempotencyKey: 'm7-rbac-build',
          },
        });
        expect(buildRes.status).toBe(200);
        expect(buildRes.json.blocked).toBe(false);
        const rcpt = buildRes.json.buildReceipt;
        const candHashA = buildRes.json.proposal.candidateHash;

        // 5a. Independent over-granted agent blocked on VerifyStep (403 FORBIDDEN); proposer blocked on SoD (403 SEPARATION_OF_DUTIES_VIOLATION)
        const agentVerify = await httpJson(
          `${baseUrl}/api/self-rd/proposals/${seededA.proposalId}/verify`,
          {
            method: 'POST',
            token: indAgentTokenA,
            body: {
              unifiedDiff: rcpt.unifiedDiff,
              sourceDigest: rcpt.sourceDigest,
              dependenciesLockDigest: rcpt.dependenciesLockDigest,
              sandboxImageDigest: rcpt.sandboxImageDigest,
              rdCostMicroUsd: rcpt.rdCostMicroUsd,
              ciCostMicroUsd: '5000',
              idempotencyKey: 'm7-agent-verify',
            },
          },
        );
        expect(agentVerify.status).toBe(403);
        expect((agentVerify.json['error'] as { code: string }).code).toBe('FORBIDDEN');

        const proposerVerify = await httpJson(
          `${baseUrl}/api/self-rd/proposals/${seededA.proposalId}/verify`,
          {
            method: 'POST',
            token: propTokenA,
            body: {
              unifiedDiff: rcpt.unifiedDiff,
              sourceDigest: rcpt.sourceDigest,
              dependenciesLockDigest: rcpt.dependenciesLockDigest,
              sandboxImageDigest: rcpt.sandboxImageDigest,
              rdCostMicroUsd: rcpt.rdCostMicroUsd,
              ciCostMicroUsd: '5000',
              idempotencyKey: 'm7-proposer-verify-sod',
            },
          },
        );
        expect(proposerVerify.status).toBe(403);
        expect((proposerVerify.json['error'] as { code: string }).code).toBe(
          'SEPARATION_OF_DUTIES_VIOLATION',
        );

        // 5b. Case-insensitive reserved CI filenames & invalid CI sandbox specs return 400 VALIDATION_ERROR without bricking proposal
        const badVerifyCases: Array<{ readonly label: string; readonly ciVerification: unknown }> = [
          { label: 'Verify.py', ciVerification: { inputFiles: { 'Verify.py': 'fake' } } },
          { label: 'Regression_tests.py', ciVerification: { inputFiles: { 'Regression_tests.py': 'fake' } } },
          { label: 'Patch.diff', ciVerification: { inputFiles: { 'Patch.diff': 'fake' } } },
          { label: './Patch.diff', ciVerification: { inputFiles: { './Patch.diff': 'fake' } } },
          { label: 'Ci_spec.json', ciVerification: { inputFiles: { 'Ci_spec.json': '{}' } } },
          { label: 'Source.txt', ciVerification: { inputFiles: { 'Source.txt': 'fake' } } },
          { label: 'ci image --bad', ciVerification: { image: '--bad' } },
          { label: 'ci ../escape', ciVerification: { outputFilePaths: ['../escape'] } },
        ];
        for (const badVer of badVerifyCases) {
          const badVerRes = await httpJson(
            `${baseUrl}/api/self-rd/proposals/${seededA.proposalId}/verify`,
            {
              method: 'POST',
              token: verTokenA,
              body: {
                unifiedDiff: rcpt.unifiedDiff,
                sourceDigest: rcpt.sourceDigest,
                dependenciesLockDigest: rcpt.dependenciesLockDigest,
                sandboxImageDigest: rcpt.sandboxImageDigest,
                rdCostMicroUsd: rcpt.rdCostMicroUsd,
                ciCostMicroUsd: '5000',
                ciVerification: badVer.ciVerification,
                idempotencyKey: `m7-bad-ver-${badVer.label}`,
              },
            },
          );
          expect(badVerRes.status, badVer.label).toBe(400);
          expect((badVerRes.json['error'] as { code: string }).code, badVer.label).toBe(
            'VALIDATION_ERROR',
          );
        }

        // Clean service verify succeeds (runs real DEFAULT_CI_VERIFIER_SCRIPT + DEFAULT_BUILTIN_TS_REGRESSION_TESTS_PY)
        const svcVerify = await httpJson<{ attestation: { attestationId: string; verdict: string } }>(
          `${baseUrl}/api/self-rd/proposals/${seededA.proposalId}/verify`,
          {
            method: 'POST',
            token: verTokenA,
            body: {
              unifiedDiff: rcpt.unifiedDiff,
              sourceDigest: rcpt.sourceDigest,
              dependenciesLockDigest: rcpt.dependenciesLockDigest,
              sandboxImageDigest: rcpt.sandboxImageDigest,
              rdCostMicroUsd: rcpt.rdCostMicroUsd,
              ciCostMicroUsd: '5000',
              idempotencyKey: 'm7-svc-verify',
            },
          },
        );
        expect(svcVerify.status).toBe(201);
        expect(svcVerify.json.attestation.verdict).toBe('PASS');
        const attId = svcVerify.json.attestation.attestationId;

        // Record authoritative DB-derived cost measurements via POST /api/self-rd/cost-measurements
        const baseUsageIdsA = await seedCohortMeasuredUsage(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          envelopeId: seededA.envelopeId as EnvelopeId,
          scopeRef,
          targetHash: seededA.baselineHash,
          totalAmountMicroUsd: 320_000n,
          runCount: 20,
          keyPrefix: 'm7-auth-base-cohort',
          modelName: 'gpt-4o-heavy',
          workloadUnitKey: 'm7-auth-workload',
        });
        const candUsageIdsA = await seedCohortMeasuredUsage(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          envelopeId: seededA.envelopeId as EnvelopeId,
          scopeRef,
          targetHash: candHashA,
          canaryProposalId: seededA.proposalId as SystemChangeProposalId,
          totalAmountMicroUsd: 20_000n,
          runCount: 20,
          keyPrefix: 'm7-auth-cand-cohort',
          modelName: 'candidate-model',
          workloadUnitKey: 'm7-auth-workload',
        });
        const baseMeasA = await httpJson<{ measurementId: string }>(
          `${baseUrl}/api/self-rd/cost-measurements`,
          {
            method: 'POST',
            token: founderTokenA,
            body: {
              role: 'BASELINE',
              scopeRef,
              targetHash: seededA.baselineHash,
              workloadUnitKey: 'm7-auth-workload',
              sampleSize: 20,
              observationWindowSeconds: 1,
              sourceKind: 'MEASURED_LEDGER',
              maintenanceMicroUsd: '0',
              humanMinutes: 0,
              humanMinutesCostMicroUsd: '0',
              usageEntryIds: [...baseUsageIdsA],
              evidenceRefs: baseUsageIdsA.map((id) => `usage_entry:${id}`),
              idempotencyKey: 'm7-auth-cost-base',
            },
          },
        );
        expect(baseMeasA.status).toBe(201);
        const candMeasA = await httpJson<{ measurementId: string }>(
          `${baseUrl}/api/self-rd/cost-measurements`,
          {
            method: 'POST',
            token: founderTokenA,
            body: {
              role: 'CANDIDATE',
              scopeRef,
              targetHash: candHashA,
              proposalId: seededA.proposalId,
              workloadUnitKey: 'm7-auth-workload',
              sampleSize: 20,
              observationWindowSeconds: 1,
              sourceKind: 'MEASURED_LEDGER',
              maintenanceMicroUsd: '20000',
              humanMinutes: 0,
              humanMinutesCostMicroUsd: '0',
              usageEntryIds: [...candUsageIdsA],
              evidenceRefs: candUsageIdsA.map((id) => `usage_entry:${id}`),
              idempotencyKey: 'm7-auth-cost-cand',
            },
          },
        );
        expect(candMeasA.status).toBe(201);

        // 5b. Both Agent AND Service blocked on PublishCapability ReleaseDecision (403 FORBIDDEN, human-only!)
        for (const nonHumanToken of [propTokenA, verTokenA]) {
          const decDeny = await httpJson(
            `${baseUrl}/api/self-rd/proposals/${seededA.proposalId}/decisions`,
            {
              method: 'POST',
              token: nonHumanToken,
              body: {
                attestationId: attId,
                decision: 'CANARY',
                currentBaselineHash: seededA.baselineHash,
                expiresAtIso: '2099-01-01T00:00:00.000Z',
                rolloutPolicy: { initialTrafficBps: 500 },
                baselineMeasurementId: baseMeasA.json.measurementId,
                candidateMeasurementId: candMeasA.json.measurementId,
                qualityNonInferior: true,
                securityGatesPassed: true,
                idempotencyKey: `dec-deny-${randomUUID()}`,
              },
            },
          );
          expect(decDeny.status).toBe(403);
          expect((decDeny.json['error'] as { code: string }).code).toBe('FORBIDDEN');
        }

        // Human Founder approves CANARY
        const decOk = await httpJson<{ rollout: { rolloutId: string } }>(
          `${baseUrl}/api/self-rd/proposals/${seededA.proposalId}/decisions`,
          {
            method: 'POST',
            token: founderTokenA,
            body: {
              attestationId: attId,
              decision: 'CANARY',
              currentBaselineHash: seededA.baselineHash,
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 500 },
              baselineMeasurementId: baseMeasA.json.measurementId,
              candidateMeasurementId: candMeasA.json.measurementId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'm7-human-canary',
            },
          },
        );
        expect(decOk.status).toBe(201);
        const rolloutId = decOk.json.rollout.rolloutId;

        // 5c. Agent blocked on canary telemetry (403) & manual rollback (403)
        const agentTel = await httpJson(
          `${baseUrl}/api/self-rd/rollouts/${rolloutId}/telemetry`,
          {
            method: 'POST',
            token: propTokenA,
            body: {
              requestedTrafficBps: 800,
              sampleSize: 10,
              observedPasses: 10,
              unknownCount: 0,
              errorBudgetRemainingBps: 900,
              sloBreached: false,
              securityAlert: false,
              qualityRegression: false,
              incrementalCostMicroUsd: '1000',
              idempotencyKey: 'm7-agent-tel',
            },
          },
        );
        expect(agentTel.status).toBe(403);

        const agentRollback = await httpJson(
          `${baseUrl}/api/self-rd/rollouts/${rolloutId}/rollback`,
          {
            method: 'POST',
            token: propTokenA,
            body: { reason: 'Agent should not rollback', idempotencyKey: 'm7-agent-rb' },
          },
        );
        expect(agentRollback.status).toBe(403);
      } finally {
        await app.close();
        await rm(tempStoreDir, { recursive: true, force: true });
      }
      expect(listManagedContainersByPrefix(containerPrefix)).toBe('');
    });
  }, 60_000);

  it('exercises all 14 M7 HTTP routes (real Docker networkMode=none, BigInt > 2^53 & idempotency), all 9 opc self-rd CLI commands in HTTP + Direct-DB modes, and Console v1.3 build', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-http-cli-'));
    const containerPrefix = `opc-sbx-m7cli-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);

        const seeded = await bootstrapCompany(pool, {
          companyName: 'M7 Full Control Plane Corp',
          capMicroUsd: microUsd(9_007_199_254_740_999n),
          quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
          idempotencyKey: 'm7-cp-boot',
        });
        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm7-cp-prop',
          orgId: seeded.rootOrgId,
          kind: 'agent',
          name: 'CP Proposer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const implementer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm7-cp-impl',
          orgId: seeded.rootOrgId,
          kind: 'agent',
          name: 'CP Implementer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
        });
        const verifier = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm7-cp-ver',
          orgId: seeded.rootOrgId,
          kind: 'service',
          name: 'CP Verifier',
          permissions: ['step.verify', 'view.query'],
          issueApiToken: true,
        });
        const founderToken = seeded.founderToken!;

        // Seed usage + tech debt so /diagnose & opc self-rd diagnose discover real findings
        const envRes = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm7-cp-env',
          accountId: seeded.budgetAccountId,
          label: 'M7 CP Env',
          capMicroUsd: microUsd(9_000_000n),
        });
        await pool.query(
          `INSERT INTO opc.usage_entry (
             company_id, id, envelope_id, provider_account, bill_line, amount, model_name, principal_id
           ) VALUES ($1, $2, $3, 'openai:main', 'cp-bill-2', 420000, 'gpt-4o-heavy', $4)`,
          [seeded.companyId, randomUUID(), envRes.result.envelopeId, proposer.result.principalId],
        );
        await registerTechDebtItem(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm7-cp-debt',
          assetRef: 'packages/runtime/src/context/cp-norm.ts',
          assetKind: 'MODULE',
          criticality: 'STANDARD',
          ownerPrincipalId: seeded.founderPrincipalId,
          purpose: 'Legacy whitespace normalizer',
          maintenanceCommitment: 'Weekly audit',
          exitCriteria: 'Replace with single-pass normalizer',
          upkeepCostMicroUsd: microUsd(180_000n),
        });

        const app = createOpcServer({
          pool,
          bus,
          sandboxRunner: dockerRunner,
          artifactStore,
          consoleDistDir: tempConsoleDistDir,
        });

        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

          // 1. POST /api/self-rd/diagnose + replay
          const diagRes = await httpJson<{
            findings: Array<{ findingId: string; evidenceRefs: string[]; measuredCostMicroUsd: string }>;
            replayed: boolean;
          }>(`${baseUrl}/api/self-rd/diagnose`, {
            method: 'POST',
            token: founderToken,
            body: {
              lookbackHours: 24,
              sloErrorBudgetThresholdBps: -100,
              minRepetitionCount: 2,
              costAnomalyThresholdMicroUsd: '100000',
              idempotencyKey: 'http-diag-1',
            },
          });
          expect(diagRes.status).toBe(201);
          expect(diagRes.json.replayed).toBe(false);
          expect(diagRes.json.findings.length).toBeGreaterThanOrEqual(1);

          const diagReplay = await httpJson<{ replayed: boolean }>(`${baseUrl}/api/self-rd/diagnose`, {
            method: 'POST',
            token: founderToken,
            body: {
              lookbackHours: 24,
              sloErrorBudgetThresholdBps: -100,
              minRepetitionCount: 2,
              costAnomalyThresholdMicroUsd: '100000',
              idempotencyKey: 'http-diag-1',
            },
          });
          expect(diagReplay.status).toBe(200);
          expect(diagReplay.json.replayed).toBe(true);

          const finding = diagRes.json.findings[0]!;
          const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
          const scopeRef = 'packages/runtime/src/context/cp-norm.ts';
          const bigCostCap = '900719925474099311'; // > Number.MAX_SAFE_INTEGER!

          // 1b. POST /api/self-rd/baselines + GET /api/self-rd/baselines
          const baseRegRes = await httpJson<{ scopeRef: string; currentBaselineHash: string }>(
            `${baseUrl}/api/self-rd/baselines`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                scopeRef,
                baselineHash,
                activeReleaseRef: 'v1.3.0',
                idempotencyKey: 'http-baseline-1',
              },
            },
          );
          expect(baseRegRes.status).toBe(201);
          expect(baseRegRes.json.currentBaselineHash).toBe(baselineHash);

          const listBaseRes = await httpJson<{ baselines: Array<{ scopeRef: string }> }>(
            `${baseUrl}/api/self-rd/baselines?scopeRef=${encodeURIComponent(scopeRef)}`,
            { method: 'GET', token: founderToken },
          );
          expect(listBaseRes.status).toBe(200);
          expect(listBaseRes.json.baselines).toHaveLength(1);

          // 2. POST /api/self-rd/proposals with BigInt > 2^53 costCapMicroUsd
          const propRes = await httpJson<{
            proposalId: string;
            costCapMicroUsd: string;
            status: string;
          }>(`${baseUrl}/api/self-rd/proposals`, {
            method: 'POST',
            token: proposer.result.apiToken!,
            body: {
              findingId: finding.findingId,
              title: 'Linear context normalizer',
              baseRelease: 'v1.3.0',
              baselineHash,
              scopeRef,
              mutexGroup: 'cp-norm-mutex',
              riskLevel: 'LOW',
              evidenceRefs: finding.evidenceRefs,
              targetMetrics: { targetP95Ms: 40 },
              costCapMicroUsd: bigCostCap,
              trafficCapBps: 3_000,
              rollbackPlan: { previousReleaseRef: 'v1.2.9', dataMigrationCompatible: true },
              proposerPrincipalId: proposer.result.principalId,
              implementerPrincipalId: implementer.result.principalId,
              idempotencyKey: 'http-prop-1',
            },
          });
          expect(propRes.status).toBe(201);
          expect(propRes.json.costCapMicroUsd).toBe(bigCostCap);
          const proposalId = propRes.json.proposalId;

          // 3. POST /api/self-rd/proposals/:id/build (real Docker networkMode=none with DEFAULT_STAGING_PATCH_SCRIPT)
          const ck = `ck-http-cp-${randomUUID()}`;
          const buildRes = await httpJson<{
            blocked: boolean;
            code: string;
            proposal: { candidateHash: string };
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
          }>(`${baseUrl}/api/self-rd/proposals/${proposalId}/build`, {
            method: 'POST',
            token: implementer.result.apiToken!,
            body: {
              clientRequestKey: ck,
              rdCostMicroUsd: '25000',
              idempotencyKey: 'http-build-1',
            },
          });
          expect(buildRes.status).toBe(200);
          expect(buildRes.json.blocked).toBe(false);
          expect(buildRes.json.code).toBe('OK');
          expect(buildRes.json.buildReceipt.networkMode).toBe('none');
          expect(buildRes.json.buildReceipt.prodCredsPresent).toBe(false);
          const candidateHash = buildRes.json.proposal.candidateHash;

          // 4. POST /api/self-rd/proposals/:id/verify (real Docker networkMode=none with DEFAULT_CI_VERIFIER_SCRIPT)
          const rcpt = buildRes.json.buildReceipt;
          const verifyRes = await httpJson<{
            attestation: { attestationId: string; verdict: string; networkMode: string };
            proposal: { status: string };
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
              idempotencyKey: 'http-verify-1',
            },
          });
          expect(verifyRes.status).toBe(201);
          expect(verifyRes.json.attestation.verdict).toBe('PASS');
          expect(verifyRes.json.attestation.networkMode).toBe('none');
          expect(verifyRes.json.proposal.status).toBe('EXPERIMENT');

          // 4b. POST /api/self-rd/cost-measurements (BigInt > 2^53 baseline + DB-derived MEASURED_LEDGER candidate)
          const bigBaselineCost = '900719925474099999';
          const candUsageIdsCp = await seedCohortMeasuredUsage(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            envelopeId: envRes.result.envelopeId,
            scopeRef,
            targetHash: candidateHash,
            canaryProposalId: proposalId as SystemChangeProposalId,
            totalAmountMicroUsd: 10_000n,
            runCount: 20,
            keyPrefix: 'm7-cp-cand-cohort',
            modelName: 'candidate-model',
            workloadUnitKey: 'cp-norm-workload',
          });
          const baseMeasCp = await httpJson<{ measurementId: string }>(
            `${baseUrl}/api/self-rd/cost-measurements`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                role: 'BASELINE',
                scopeRef,
                targetHash: baselineHash,
                workloadUnitKey: 'cp-norm-workload',
                sampleSize: 20,
                observationWindowSeconds: 60,
                sourceKind: 'HUMAN_FROZEN_BASELINE',
                directExecutionMicroUsd: bigBaselineCost,
                maintenanceMicroUsd: '0',
                humanMinutes: 0,
                humanMinutesCostMicroUsd: '0',
                evidenceRefs: [`system_scope_baseline:${scopeRef}`],
                idempotencyKey: 'http-cost-base-cp',
              },
            },
          );
          expect(baseMeasCp.status).toBe(201);
          const candMeasCp = await httpJson<{ measurementId: string }>(
            `${baseUrl}/api/self-rd/cost-measurements`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                role: 'CANDIDATE',
                scopeRef,
                targetHash: candidateHash,
                proposalId,
                workloadUnitKey: 'cp-norm-workload',
                sampleSize: 20,
                observationWindowSeconds: 1,
                sourceKind: 'MEASURED_LEDGER',
                maintenanceMicroUsd: '15000',
                humanMinutes: 0,
                humanMinutesCostMicroUsd: '0',
                usageEntryIds: [...candUsageIdsCp],
                evidenceRefs: candUsageIdsCp.map((id) => `usage_entry:${id}`),
                idempotencyKey: 'http-cost-cand-cp',
              },
            },
          );
          expect(candMeasCp.status).toBe(201);

          // 5. POST /api/self-rd/proposals/:id/decisions (CANARY) with BigInt > 2^53 baseline measurement
          const decRes = await httpJson<{
            decision: { decisionId: string; netSavingsMicroUsd: string };
            rollout: { rolloutId: string; currentTrafficBps: number; fencedWorkerEpoch: string };
            netSavingsMicroUsd: string;
          }>(`${baseUrl}/api/self-rd/proposals/${proposalId}/decisions`, {
            method: 'POST',
            token: founderToken,
            body: {
              attestationId: verifyRes.json.attestation.attestationId,
              decision: 'CANARY',
              currentBaselineHash: baselineHash,
              expiresAtIso: '2099-01-01T00:00:00.000Z',
              rolloutPolicy: { initialTrafficBps: 500, maxStepBps: 500 },
              baselineMeasurementId: baseMeasCp.json.measurementId,
              candidateMeasurementId: candMeasCp.json.measurementId,
              qualityNonInferior: true,
              securityGatesPassed: true,
              idempotencyKey: 'http-dec-canary',
            },
          });
          expect(decRes.status).toBe(201);
          // 900719925474099999 - (25000 + 10000 + 15000 + 10000) = 900719925474039999
          expect(decRes.json.netSavingsMicroUsd).toBe('900719925474039999');
          const rolloutId = decRes.json.rollout.rolloutId;

          // 6. POST /api/self-rd/rollouts/:id/telemetry -> EXPAND, plus POST /api/self-rd/runtime/route
          const telRes = await httpJson<{
            observation: { actionTaken: string };
            rollout: { status: string; currentTrafficBps: number };
          }>(`${baseUrl}/api/self-rd/rollouts/${rolloutId}/telemetry`, {
            method: 'POST',
            token: founderToken,
            body: {
              requestedTrafficBps: 1_200,
              sampleSize: 20,
              observedPasses: 20,
              unknownCount: 0,
              errorBudgetRemainingBps: 900,
              sloBreached: false,
              securityAlert: false,
              qualityRegression: false,
              incrementalCostMicroUsd: '8000',
              idempotencyKey: 'http-tel-1',
            },
          });
          expect(telRes.status).toBe(201);
          expect(telRes.json.observation.actionTaken).toBe('EXPAND');
          expect(telRes.json.rollout.status).toBe('EXPANDING');
          expect(telRes.json.rollout.currentTrafficBps).toBe(1_200);

          const routeRes = await httpJson<{
            rolloutId: string;
            rolloutStatus: string;
            trafficBps: number;
            selectedTarget: string;
          }>(`${baseUrl}/api/self-rd/runtime/route`, {
            method: 'POST',
            token: founderToken,
            body: { scopeRef, routingKey: 'cp-route-key-1' },
          });
          expect(routeRes.status).toBe(200);
          expect(routeRes.json.rolloutId).toBe(rolloutId);
          expect(routeRes.json.rolloutStatus).toBe('EXPANDING');
          expect(routeRes.json.trafficBps).toBe(1_200);

          // 7. Execute ALL 9 opc self-rd CLI commands in HTTP mode & Direct-DB mode!
          const cliDiagHttp = await runCli(
            [
              'self-rd',
              'diagnose',
              '--lookback-hours',
              '24',
              '--slo-threshold-bps',
              '-50',
              '--min-repetition',
              '2',
              '--cost-threshold-micro-usd',
              '100000',
              '--idempotency-key',
              'cli-diag-http-1',
              '--json',
              '--server-url',
              baseUrl,
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliDiagHttp.exitCode, cliDiagHttp.stderr).toBe(0);
          expect(JSON.parse(cliDiagHttp.stdout)).toMatchObject({ findings: expect.any(Array) });

          const cliDiagDb = await runCli(
            [
              'self-rd',
              'diagnose',
              '--cost-threshold-micro-usd',
              '100000',
              '--idempotency-key',
              'cli-diag-db-1',
              '--json',
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliDiagDb.exitCode, cliDiagDb.stderr).toBe(0);
          expect(JSON.parse(cliDiagDb.stdout)).toMatchObject({ findings: expect.any(Array) });

          // Rollback via CLI HTTP mode
          const cliRollbackHttp = await runCli(
            [
              'self-rd',
              'rollback',
              rolloutId,
              '--reason',
              'Controlled rollback test via CLI HTTP',
              '--reconcile-refs',
              'effect://cli-test-1',
              '--idempotency-key',
              'cli-rb-http-1',
              '--json',
              '--server-url',
              baseUrl,
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliRollbackHttp.exitCode, cliRollbackHttp.stderr).toBe(0);
          expect(JSON.parse(cliRollbackHttp.stdout)).toMatchObject({
            rollout: { status: 'QUARANTINED', currentTrafficBps: 0 },
            proposal: { status: 'ROLLED_BACK' },
          });

          // Verify all 7 read-only list CLI commands in BOTH HTTP & Direct-DB modes + BigInt string fidelity!
          const listCmds: Array<{ args: string[]; expectKey: string }> = [
            { args: ['self-rd', 'findings', 'list', '--limit', '20'], expectKey: 'findings' },
            { args: ['self-rd', 'proposals', 'list', '--finding-id', finding.findingId], expectKey: 'proposals' },
            { args: ['self-rd', 'attestations', 'list', '--proposal-id', proposalId, '--verdict', 'PASS'], expectKey: 'attestations' },
            { args: ['self-rd', 'decisions', 'list', '--proposal-id', proposalId, '--decision', 'CANARY'], expectKey: 'decisions' },
            { args: ['self-rd', 'rollouts', 'list', '--proposal-id', proposalId], expectKey: 'rollouts' },
            { args: ['self-rd', 'telemetry', 'list', '--rollout-id', rolloutId, '--action', 'EXPAND'], expectKey: 'observations' },
            { args: ['self-rd', 'rollbacks', 'list', '--rollout-id', rolloutId], expectKey: 'rollbacks' },
          ];
          for (const { args, expectKey } of listCmds) {
            const hRes = await runCli([...args, '--json', '--server-url', baseUrl, '--token', founderToken], { pool });
            expect(hRes.exitCode, `HTTP CLI ${args.join(' ')}: ${hRes.stderr}`).toBe(0);
            const hJson = JSON.parse(hRes.stdout) as Record<string, unknown[]>;
            expect(Array.isArray(hJson[expectKey])).toBe(true);
            expect(hJson[expectKey]!.length).toBeGreaterThanOrEqual(1);

            const dRes = await runCli([...args, '--json', '--token', founderToken], { pool });
            expect(dRes.exitCode, `DB CLI ${args.join(' ')}: ${dRes.stderr}`).toBe(0);
            const dJson = JSON.parse(dRes.stdout) as Record<string, unknown[]>;
            expect(Array.isArray(dJson[expectKey])).toBe(true);
            expect(dJson[expectKey]!.length).toBeGreaterThanOrEqual(1);
          }

          // Check BigInt > 2^53 exact decimal string preserved in CLI output
          const propCliOut = await runCli(
            ['self-rd', 'proposals', 'list', '--server-url', baseUrl, '--token', founderToken],
            { pool },
          );
          expect(propCliOut.stdout).toContain(bigCostCap);

          // 8. Verify Founder Console v1.3 build & serving via HTTP
          expect(existsSync(resolve(tempConsoleDistDir, 'index.html'))).toBe(true);
          const indexHtml = await readFile(resolve(tempConsoleDistDir, 'index.html'), 'utf8');
          expect(indexHtml).toContain('<title>OPC OS — Founder Console v1.3</title>');

          const assetFiles = await readdir(resolve(tempConsoleDistDir, 'assets'));
          const jsAsset = assetFiles.find((f) => f.endsWith('.js'));
          expect(jsAsset).toBeDefined();
          const jsText = await readFile(resolve(tempConsoleDistDir, 'assets', jsAsset!), 'utf8');
          expect(jsText).toContain('Founder Console v1.3');
          expect(jsText).toContain('Self-R&D & Canary');
          expect(jsText).toContain('/api/self-rd/diagnose');
          expect(jsText).toContain('/api/self-rd/rollouts');
          expect(jsText).toContain('/api/self-rd/rollbacks');
          expect(jsText).not.toContain('Founder Console v1.2');
        } finally {
          await app.close();
        }
      });
      expect(listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 60_000);
});
