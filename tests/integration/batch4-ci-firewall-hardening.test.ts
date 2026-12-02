import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createProductionServerDepsFromEnv } from '../../apps/server/src/index.js';
import {
  DEFAULT_BUILTIN_PY_BASELINE_SOURCE,
  DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
  RESERVED_CI_INPUT_FILES,
  analyzeCandidateTreeImportFirewall,
  createDockerStagingCiVerifier,
  createDockerStagingPatchRunner,
  createRepoBaselineAndSuiteResolver,
  createSystemChangeProposal,
  executeStagingPatchBuild,
  listBuildAttestations,
  registerSystemScopeBaseline,
  runCombinedRegressionAttestation,
  runSelfDiagnosisScan,
  verifyStagingBuildAttestation,
  type StagingPatchSandboxPort,
} from '../../packages/evolution/src/index.js';
import {
  DockerSandboxRunner,
  LocalArtifactStore,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  openEnvelope,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  captureSloObservationSnapshot,
  registerOperationWindow,
  registerTechDebtItem,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  type CompanyId,
  type DiagnosisFindingId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const execFileAsync = promisify(execFile);
const REPO_ROOT_DIR = process.cwd();
const REPO_MIGRATIONS_DIR = resolve(REPO_ROOT_DIR, 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 12,
  maxRequests: 12,
  maxQueued: 24,
  maxWaitMs: 5_000,
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function listManagedContainersByPrefix(prefix: string): Promise<string> {
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '-a',
    '--filter',
    'label=opc.managed=true',
    '--filter',
    `name=${prefix}`,
    '--format',
    '{{.ID}} {{.Names}} {{.Status}}',
  ]);
  return stdout.trim();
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

function makePatchBuilderFromBaselineScript(params: {
  readonly scopeRef: string;
  readonly baselineSource: string;
  readonly candidateSource: string;
}): string {
  return [
    'import difflib, json, os, socket',
    "with open('/input/task.json', 'r', encoding='utf-8') as f:",
    '    task = json.load(f)',
    `target_path = ${JSON.stringify(params.scopeRef)}`,
    `baseline_content = ${JSON.stringify(params.baselineSource)}`,
    `source_content = ${JSON.stringify(params.candidateSource)}`,
    'base_lines = baseline_content.splitlines(keepends=True)',
    'cand_lines = source_content.splitlines(keepends=True)',
    'diff_body = list(difflib.unified_diff(base_lines, cand_lines, fromfile=f"a/{target_path}", tofile=f"b/{target_path}"))',
    'diff_content = f"diff --git a/{target_path} b/{target_path}\\n" + "".join(diff_body)',
    'egress_blocked = False',
    'try:',
    "    socket.create_connection(('1.1.1.1', 53), timeout=1)",
    'except OSError:',
    '    egress_blocked = True',
    "with open('/output/source.txt', 'w', encoding='utf-8', newline='') as f:",
    '    f.write(source_content)',
    "with open('/output/patch.diff', 'w', encoding='utf-8', newline='') as f:",
    '    f.write(diff_content)',
    'test_res = {',
    "    'passed': egress_blocked,",
    "    'networkMode': 'none' if egress_blocked else 'egress_unexpected',",
    "    'egressBlocked': egress_blocked,",
    "    'prodCredsPresent': False,",
    "    'testsRun': 1,",
    "    'testsPassed': 1 if egress_blocked else 0,",
    '}',
    "with open('/output/test_result.json', 'w', encoding='utf-8') as f:",
    '    json.dump(test_res, f)',
    'receipt = {',
    "    'status': 'completed',",
    "    'clientRequestKey': task['clientRequestKey'],",
    "    'summary': 'Built candidate patch from verifier baseline',",
    "    'touchedPaths': [target_path],",
    '}',
    "with open('/output/receipt.json', 'w', encoding='utf-8') as f:",
    '    json.dump(receipt, f)',
  ].join('\n');
}

function makeNewFileDiff(path: string, lines: readonly string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
    '',
  ].join('\n');
}

describe('Batch 4 Hardening: Grounded Self-Diagnosis, Tamper-Proof Docker CI, and Multi-File AST Import Firewall', () => {
  it('B4 F-005: grounds self-diagnosis strictly in live PG16 telemetry, rejects unverified extraSignals, and binds proposal evidenceRefs semantically to finding/scope', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'B4 F-005 Alpha Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b4-f005-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'B4 F-005 Beta Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b4-f005-boot-b',
      });
      const bus = new CommandBus(pool);

      const proposer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b4-f005-prop',
        kind: 'agent',
        name: 'F005 Proposer',
        permissions: ['org.request.route', 'view.query'],
      });
      const impl = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b4-f005-impl',
        kind: 'agent',
        name: 'F005 Implementer',
        permissions: ['org.request.route', 'view.query'],
      });

      const targetScope = 'packages/runtime/src/context/f005-target.ts';
      const unrelatedScope = 'packages/runtime/src/context/unrelated-other.ts';
      const baselineHash = sha256Hex('b4-f005-baseline');

      await registerSystemScopeBaseline(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b4-f005-base-target',
        scopeRef: targetScope,
        baselineHash,
        activeReleaseRef: 'v1.0.0',
      });

      // Seed 3 real PG16 telemetry sources:
      // 1) SLO breach on targetScope
      const winTarget = await registerOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b4-f005-win-target',
        name: 'Target Scope SLO',
        businessScope: targetScope,
        windowDays: 30,
        baselineRef: 'v1.0.0',
        metricPolicyVersion: 'slo-v1',
        objectives: {
          minRequiredSamples: 1,
          sloTargetSuccessBps: 9500,
          maxUnknownRateBps: 200,
          maxP95Ms: 300,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: proposer.result.principalId,
        evaluatorPrincipalId: companyA.founderPrincipalId,
        startImmediately: true,
      });
      const targetSloSnapId = randomUUID();
      await pool.query(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count,
           p50_ms, p95_ms, p99_ms, error_budget_remaining_bps, burn_rate_bps, unknown_count,
           measured_rpo_ms, measured_rto_ms, cold_start_cost_micro_usd, reuse_cost_micro_usd,
           human_minutes, cognitive_health_json, slo_passed, eligible_for_promotion,
           snapshot_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, clock_timestamp(), 10,
           50, 480, 700, -100, 1100, 0,
           1000, 2000, 120000, 30000,
           5, '{}'::jsonb, false, false,
           $4, $5
         )`,
        [
          companyA.companyId,
          targetSloSnapId,
          winTarget.result.windowId,
          sha256Hex('b4-f005-target-slo'),
          companyA.founderPrincipalId,
        ],
      );

      // 2) Repeated failed run cluster + cost spike (usage_entry) on unrelatedScope (same tenant!)
      const unrelatedTaskId = randomUUID();
      await pool.query(
        `INSERT INTO opc.task (
           company_id, id, created_by_principal_id, owner_principal_id, title, business_scope, status
         ) VALUES ($1, $2, $3, $3, 'Unrelated Scope Task', $4, 'ACTIVE')`,
        [companyA.companyId, unrelatedTaskId, companyA.founderPrincipalId, unrelatedScope],
      );
      const unrelatedStepId = randomUUID();
      await pool.query(
        `INSERT INTO opc.step (
           company_id, id, task_id, step_key, title, capability_ref, status, assigned_principal_id
         ) VALUES ($1, $2, $3, 'unrel-step', 'Unrelated Failing Step', $4, 'FAILED', $5)`,
        [companyA.companyId, unrelatedStepId, unrelatedTaskId, unrelatedScope, impl.result.principalId],
      );
      const unrelatedRunId = randomUUID();
      await pool.query(
        `INSERT INTO opc.run (
           company_id, id, task_id, step_id, worker_principal_id, status, attempt_no
         ) VALUES ($1, $2, $3, $4, $5, 'FAILED', 1)`,
        [companyA.companyId, unrelatedRunId, unrelatedTaskId, unrelatedStepId, impl.result.principalId],
      );
      const unrelatedRunId2 = randomUUID();
      await pool.query(
        `INSERT INTO opc.run (
           company_id, id, task_id, step_id, worker_principal_id, status, attempt_no
         ) VALUES ($1, $2, $3, $4, $5, 'FAILED', 2)`,
        [companyA.companyId, unrelatedRunId2, unrelatedTaskId, unrelatedStepId, impl.result.principalId],
      );

      const env = await openEnvelope(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b4-f005-env',
        accountId: companyA.budgetAccountId,
        label: 'F005 Cost Envelope',
        capMicroUsd: microUsd(5_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.usage_entry (
           company_id, id, envelope_id, provider_account, bill_line, amount, model_name, task_id, principal_id
         ) VALUES ($1, $2, $3, 'openai', 'b4-f005-spike', 450000, 'gpt-4o-spike', $4, $5)`,
        [
          companyA.companyId,
          randomUUID(),
          env.result.envelopeId,
          unrelatedTaskId,
          impl.result.principalId,
        ],
      );

      // 3) Unrelated same-tenant SLO snapshot, tech_debt_item, and audit_log
      const winUnrelated = await registerOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b4-f005-win-unrel',
        name: 'Unrelated Scope SLO',
        businessScope: unrelatedScope,
        windowDays: 30,
        baselineRef: 'v1.0.0',
        metricPolicyVersion: 'slo-v1',
        objectives: {
          minRequiredSamples: 1,
          sloTargetSuccessBps: 9500,
          maxUnknownRateBps: 200,
          maxP95Ms: 300,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: proposer.result.principalId,
        evaluatorPrincipalId: companyA.founderPrincipalId,
        startImmediately: true,
      });
      const unrelatedSloSnapId = randomUUID();
      await pool.query(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count,
           p50_ms, p95_ms, p99_ms, error_budget_remaining_bps, burn_rate_bps, unknown_count,
           measured_rpo_ms, measured_rto_ms, cold_start_cost_micro_usd, reuse_cost_micro_usd,
           human_minutes, cognitive_health_json, slo_passed, eligible_for_promotion,
           snapshot_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, clock_timestamp(), 10,
           50, 480, 700, -100, 1100, 0,
           1000, 2000, 120000, 30000,
           5, '{}'::jsonb, false, false,
           $4, $5
         )`,
        [
          companyA.companyId,
          unrelatedSloSnapId,
          winUnrelated.result.windowId,
          sha256Hex('b4-f005-unrel-slo'),
          companyA.founderPrincipalId,
        ],
      );

      const unrelatedTd = await registerTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b4-f005-unrel-td',
        assetRef: unrelatedScope,
        assetKind: 'MODULE',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: companyA.founderPrincipalId,
        purpose: 'Unrelated same-tenant debt',
        maintenanceCommitment: 'Track separately',
        exitCriteria: 'Done',
        upkeepCostMicroUsd: microUsd(200_000n),
      });

      const unrelatedAuditRes = await pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.audit_log WHERE company_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [companyA.companyId],
      );
      const unrelatedAuditId = unrelatedAuditRes.rows[0]!.id;

      // Cross-tenant snapshot in Company B
      const ownerB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b4-f005-owner-b',
        kind: 'agent',
        name: 'F005 Owner B',
        permissions: ['org.request.route', 'view.query'],
      });
      const winB = await registerOperationWindow(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b4-f005-win-b',
        name: 'Company B SLO',
        businessScope: targetScope,
        windowDays: 30,
        baselineRef: 'v1.0.0',
        metricPolicyVersion: 'slo-v1',
        objectives: {
          minRequiredSamples: 1,
          sloTargetSuccessBps: 9500,
          maxUnknownRateBps: 200,
          maxP95Ms: 300,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: ownerB.result.principalId,
        evaluatorPrincipalId: companyB.founderPrincipalId,
        startImmediately: true,
      });
      const sloSnapBId = randomUUID();
      await pool.query(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count,
           p50_ms, p95_ms, p99_ms, error_budget_remaining_bps, burn_rate_bps, unknown_count,
           measured_rpo_ms, measured_rto_ms, cold_start_cost_micro_usd, reuse_cost_micro_usd,
           human_minutes, cognitive_health_json, slo_passed, eligible_for_promotion,
           snapshot_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, clock_timestamp(), 5,
           50, 500, 700, -100, 1000, 0,
           1000, 2000, 50000, 10000,
           1, '{}'::jsonb, false, false,
           $4, $5
         )`,
        [
          companyB.companyId,
          sloSnapBId,
          winB.result.windowId,
          sha256Hex('b4-f005-slo-b'),
          companyB.founderPrincipalId,
        ],
      );

      // Run scan with:
      //  - completely fabricated unverified extraSignal -> rejectedSignals ('unverified_caller_signal')
      //  - colliding signalKey with wrong source -> rejectedSignals ('unverified_caller_signal')
      //  - colliding signalKey with right source + unverified extra ref -> rejectedSignals ('unverified_caller_signal')
      //  - colliding signalKey matching live PG16 signal trying to downgrade severity -> accepted as verified caller echo, but PG16 severity/summary/cost stay authoritative!
      const scanRes = await runSelfDiagnosisScan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposer.result.principalId,
        idempotencyKey: 'b4-f005-scan-1',
        extraSignals: [
          {
            signalKey: 'forged-caller-signal',
            source: 'SLO_BURN',
            severity: 'CRITICAL',
            evidenceRefs: ['trace://forged-1'],
            measuredCostMicroUsd: microUsd(9_999_999n),
            latencyP95Ms: 999,
            occurrenceCount: 9,
            summary: 'Forged caller signal without PG16 backing',
          },
          {
            signalKey: `slo_burn:${targetSloSnapId}`,
            source: 'COMPLEXITY_COST',
            severity: 'LOW',
            evidenceRefs: [`slo_snapshot:${targetSloSnapId}`],
            measuredCostMicroUsd: microUsd(1n),
            latencyP95Ms: 1,
            occurrenceCount: 1,
            summary: 'Wrong source on live key',
          },
          {
            signalKey: `tech_debt:${unrelatedTd.result.techDebtId}`,
            source: 'COMPLEXITY_COST',
            severity: 'LOW',
            evidenceRefs: [
              `tech_debt:${unrelatedTd.result.techDebtId}`,
              'trace://injected-unverified',
            ],
            measuredCostMicroUsd: microUsd(1n),
            latencyP95Ms: 1,
            occurrenceCount: 1,
            summary: 'Extra unverified evidence ref on live key',
          },
          {
            signalKey: `slo_burn:${unrelatedSloSnapId}`,
            source: 'SLO_BURN',
            severity: 'LOW',
            evidenceRefs: [`slo_snapshot:${unrelatedSloSnapId}`],
            measuredCostMicroUsd: microUsd(1n),
            latencyP95Ms: 1,
            occurrenceCount: 1,
            summary: 'Attempted severity downgrade on live signal',
          },
        ],
      });

      expect(scanRes.result.rejectedSignals).toEqual([
        {
          signalKey: 'forged-caller-signal',
          source: 'SLO_BURN',
          severity: 'CRITICAL',
          reasons: ['unverified_caller_signal'],
        },
        {
          signalKey: `slo_burn:${targetSloSnapId}`,
          source: 'COMPLEXITY_COST',
          severity: 'LOW',
          reasons: ['unverified_caller_signal'],
        },
        {
          signalKey: `tech_debt:${unrelatedTd.result.techDebtId}`,
          source: 'COMPLEXITY_COST',
          severity: 'LOW',
          reasons: ['unverified_caller_signal'],
        },
      ]);

      // Verify forged signal is NOT in DB
      const forgedDb = await pool.query(
        `SELECT id FROM opc.self_diagnosis_finding WHERE company_id = $1 AND signal_key = 'forged-caller-signal'`,
        [companyA.companyId],
      );
      expect(forgedDb.rows).toHaveLength(0);

      // Verify live PG16 findings exist for SLO_BURN, EXECUTION_FRICTION, and COMPLEXITY_COST
      const targetSloFinding = scanRes.result.findings.find(
        (f) => f.signalKey === `slo_burn:${targetSloSnapId}`,
      );
      const unrelatedSloFinding = scanRes.result.findings.find(
        (f) => f.signalKey === `slo_burn:${unrelatedSloSnapId}`,
      );
      const runFrictionFinding = scanRes.result.findings.find(
        (f) => f.signalKey === `run_friction:${unrelatedScope}`,
      );
      const usageCostFinding = scanRes.result.findings.find(
        (f) => f.signalKey === 'usage_cost:gpt-4o-spike',
      );
      expect(targetSloFinding).toBeDefined();
      expect(unrelatedSloFinding?.severity).toBe('CRITICAL');
      expect(unrelatedSloFinding?.measuredCostMicroUsd).toBe(microUsd(150_000n));
      expect(runFrictionFinding?.signalSource).toBe('EXECUTION_FRICTION');
      expect(runFrictionFinding?.occurrenceCount).toBe(2);
      expect(usageCostFinding?.signalSource).toBe('COMPLEXITY_COST');
      expect(usageCostFinding?.measuredCostMicroUsd).toBe(microUsd(450_000n));

      // Proposal creation MUST reject fabricated strings, unrelated same-tenant DB UUIDs, and cross-tenant DB UUIDs!
      const badEvidenceCases: readonly { readonly key: string; readonly evidenceRefs: readonly string[] }[] = [
        { key: 'fabricated-uri', evidenceRefs: ['trace://fabricated-evidence'] },
        { key: 'fabricated-slo-uuid', evidenceRefs: [`slo_snapshot:${randomUUID()}`] },
        { key: 'unrelated-same-tenant-slo', evidenceRefs: [`slo_snapshot:${unrelatedSloSnapId}`] },
        { key: 'unrelated-same-tenant-run', evidenceRefs: [`run:${unrelatedRunId}`] },
        { key: 'unrelated-same-tenant-td', evidenceRefs: [`tech_debt:${unrelatedTd.result.techDebtId}`] },
        { key: 'unrelated-same-tenant-audit', evidenceRefs: [`audit_log:${unrelatedAuditId}`] },
        { key: 'cross-tenant-slo', evidenceRefs: [`slo_snapshot:${sloSnapBId}`] },
      ];

      for (const tc of badEvidenceCases) {
        const deniesBefore = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          createSystemChangeProposal(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: proposer.result.principalId,
            idempotencyKey: `b4-f005-bad-ev-${tc.key}`,
            findingId: targetSloFinding!.findingId,
            title: `Bad Evidence ${tc.key}`,
            baseRelease: 'v1.0.0',
            baselineHash,
            scopeRef: targetScope,
            riskLevel: 'HIGH',
            evidenceRefs: tc.evidenceRefs,
            targetMetrics: { p95Ms: 200 },
            costCapMicroUsd: microUsd(100_000n),
            trafficCapBps: 500,
            rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
            proposerPrincipalId: proposer.result.principalId,
            implementerPrincipalId: impl.result.principalId,
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBefore + 1);
      }

      // Proposal creation succeeds with finding-linked evidenceRef + scope-linked system_scope_baseline ref
      const validProp = await createSystemChangeProposal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposer.result.principalId,
        idempotencyKey: 'b4-f005-valid-prop',
        findingId: targetSloFinding!.findingId,
        title: 'Valid Finding-Linked Proposal',
        baseRelease: 'v1.0.0',
        baselineHash,
        scopeRef: targetScope,
        riskLevel: 'HIGH',
        evidenceRefs: [
          `slo_snapshot:${targetSloSnapId}`,
          `system_scope_baseline:${targetScope}`,
        ],
        targetMetrics: { p95Ms: 200 },
        costCapMicroUsd: microUsd(100_000n),
        trafficCapBps: 500,
        rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: impl.result.principalId,
      });
      expect(validProp.result.status).toBe('DRAFT');
      expect(validProp.result.evidenceRefs).toEqual(
        expect.arrayContaining([
          `slo_snapshot:${targetSloSnapId}`,
          `operation_window:${winTarget.result.windowId}`,
          `system_scope_baseline:${targetScope}`,
        ]),
      );
    });
  });

  it('B4 F-002: executes real verifier-owned Docker patch + regression suite, rejects semantic regressions, blocks reserved input overrides & command injection, and fails closed on baseline mismatch', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-b4-f002-'));
    const containerPrefix = `opc-sbx-b4f2-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'B4 F-002 Verifier Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b4-f002-boot',
        });
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const stagingRunner = createDockerStagingPatchRunner({
          sandboxRunner: dockerRunner,
          artifactStore,
        });
        const ciVerifier = createDockerStagingCiVerifier({
          sandboxRunner: dockerRunner,
          artifactStore,
        });

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-prop',
          kind: 'agent',
          name: 'F002 Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const impl = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-impl',
          kind: 'agent',
          name: 'F002 Implementer',
          permissions: ['org.request.route', 'view.query'],
        });
        const verifier = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-ver',
          kind: 'service',
          name: 'F002 Verifier',
          permissions: ['step.verify', 'view.query'],
        });

        const pyScope = 'tools/context/ws_normalizer.py';
        const pyBaselineHash = sha256Hex(DEFAULT_BUILTIN_PY_BASELINE_SOURCE);
        await registerSystemScopeBaseline(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-reg-py-base',
          scopeRef: pyScope,
          baselineHash: pyBaselineHash,
          activeReleaseRef: 'v1.0.0',
        });

        const td1 = await registerTechDebtItem(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-td-1',
          assetRef: pyScope,
          assetKind: 'TOOL',
          criticality: 'CRITICAL_GUARD',
          ownerPrincipalId: seeded.founderPrincipalId,
          purpose: 'Normalize internal whitespace in Python helper',
          maintenanceCommitment: 'Fix via M7',
          exitCriteria: 'All 5 Python regression tests pass',
          upkeepCostMicroUsd: microUsd(250_000n),
        });
        const scan = await runSelfDiagnosisScan(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f002-scan',
        });
        const findingId: DiagnosisFindingId = scan.result.findings.find(
          (f) => f.signalKey === `tech_debt:${td1.result.techDebtId}`,
        )!.findingId;
        const evidenceRef = `tech_debt:${td1.result.techDebtId}`;

        // 1. Valid candidate patch against verifier-owned Python baseline passes ALL 5 real Docker regression tests
        const passProp = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f002-prop-pass',
          findingId,
          title: 'Fix Python whitespace collapsing',
          baseRelease: 'v1.0.0',
          baselineHash: pyBaselineHash,
          scopeRef: pyScope,
          riskLevel: 'MEDIUM',
          evidenceRefs: [evidenceRef],
          targetMetrics: { passRate: 1 },
          costCapMicroUsd: microUsd(200_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const validPyCandidate = [
          'def normalize_whitespace(text: str) -> str:',
          '    return " ".join(str(text or "").split())',
          '',
        ].join('\n');
        const passBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f002-build-pass',
            proposalId: passProp.result.proposalId,
            clientRequestKey: `ck-f002-pass-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makePatchBuilderFromBaselineScript({
                  scopeRef: pyScope,
                  baselineSource: DEFAULT_BUILTIN_PY_BASELINE_SOURCE,
                  candidateSource: validPyCandidate,
                }),
              },
            },
          },
        );
        expect(passBuild.result.blocked).toBe(false);
        const passReceipt = passBuild.result.buildReceipt!;
        expect(passReceipt.diffDigest).toBe(sha256Hex(passReceipt.unifiedDiff));
        expect(passReceipt.sourceDigest).toBe(sha256Hex(validPyCandidate));

        // 1a. Reserved input filenames MUST be rejected (VALIDATION_ERROR) BEFORE launching Docker
        expect([...RESERVED_CI_INPUT_FILES]).toEqual(
          expect.arrayContaining([
            'verify.py',
            'regression_tests.py',
            'verify_ts.mjs',
            'regression_tests.mjs',
            'candidate_dist',
            'candidate_tree',
            'regression_suites',
            'baseline_source.txt',
            'patch.diff',
            'ci_spec.json',
            'source.txt',
            'candidate_source.txt',
          ]),
        );
        const ciDockerSpy = vi.spyOn(dockerRunner, 'run');
        for (const reservedFile of RESERVED_CI_INPUT_FILES) {
          await expectOpcErrorCode(
            verifyStagingBuildAttestation(
              bus,
              { ciVerifier, artifactStore },
              {
                companyId: seeded.companyId,
                actorPrincipalId: verifier.result.principalId,
                idempotencyKey: `b4-f002-reserved-${reservedFile}`,
                proposalId: passProp.result.proposalId,
                unifiedDiff: passReceipt.unifiedDiff,
                sourceDigest: passReceipt.sourceDigest,
                dependenciesLockDigest: passReceipt.dependenciesLockDigest,
                sandboxImageDigest: passReceipt.sandboxImageDigest,
                rdCostMicroUsd: passReceipt.rdCostMicroUsd,
                ciCostMicroUsd: microUsd(5_000n),
                ciVerification: {
                  inputFiles: { [reservedFile]: 'override-attempt' },
                },
              },
            ),
            'VALIDATION_ERROR',
          );
        }
        expect(ciDockerSpy).toHaveBeenCalledTimes(0);

        // 1b. Caller command override MUST be rejected (FORBIDDEN) BEFORE launching Docker
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: verifier.result.principalId,
              idempotencyKey: 'b4-f002-cmd-override',
              proposalId: passProp.result.proposalId,
              unifiedDiff: passReceipt.unifiedDiff,
              sourceDigest: passReceipt.sourceDigest,
              dependenciesLockDigest: passReceipt.dependenciesLockDigest,
              sandboxImageDigest: passReceipt.sandboxImageDigest,
              rdCostMicroUsd: passReceipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(5_000n),
              ciVerification: {
                command: ['python3', '-c', 'print("fake pass")'],
              },
            },
          ),
          'FORBIDDEN',
        );
        await expectOpcErrorCode(
          ciVerifier.verifyCandidateInSandbox({
            companyId: seeded.companyId,
            proposalId: passProp.result.proposalId,
            scopeRef: pyScope,
            baselineHash: pyBaselineHash,
            candidateHash: passReceipt.candidateHash,
            unifiedDiff: passReceipt.unifiedDiff,
            diffDigest: passReceipt.diffDigest,
            sourceDigest: passReceipt.sourceDigest,
            dependenciesLockDigest: passReceipt.dependenciesLockDigest,
            sandboxImageDigest: passReceipt.sandboxImageDigest,
            networkMode: 'none',
            env: {},
            task: { command: ['sh', '-c', 'exit 0'] },
          }),
          'FORBIDDEN',
        );
        expect(ciDockerSpy).toHaveBeenCalledTimes(0);

        // 1c. Real Docker CI verification + Python AST firewall both execute in Docker and pass ALL 5 regression tests
        const passVerify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f002-verify-pass',
            proposalId: passProp.result.proposalId,
            unifiedDiff: passReceipt.unifiedDiff,
            sourceDigest: passReceipt.sourceDigest,
            dependenciesLockDigest: passReceipt.dependenciesLockDigest,
            sandboxImageDigest: passReceipt.sandboxImageDigest,
            rdCostMicroUsd: passReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(ciDockerSpy).toHaveBeenCalledTimes(2);
        expect(ciDockerSpy.mock.calls.map((c) => c[0]?.command?.[1])).toEqual([
          '/input/verify.py',
          '/input/ast_extract.py',
        ]);
        expect(passVerify.result.attestation.verdict).toBe('PASS');
        expect(passVerify.result.attestation.sampleSize).toBe(5);
        expect(passVerify.result.attestation.observedPasses).toBe(5);
        expect(passVerify.result.attestation.unknownCount).toBe(0);
        expect(passVerify.result.attestation.candidateArtifactRef).toBeTypeOf('string');
        expect(passVerify.result.attestation.candidateArtifactSha256).toMatch(/^[0-9a-f]{64}$/);
        const pyBundleBytes = await artifactStore.readVerified(
          passVerify.result.attestation.candidateArtifactRef!,
          passVerify.result.attestation.candidateArtifactSha256!,
        );
        const pyBundle = JSON.parse(Buffer.from(pyBundleBytes).toString('utf8')) as {
          readonly files: Record<string, string>;
        };
        expect(pyBundle.files[pyScope]).toBe(validPyCandidate);
        expect(passVerify.result.proposal.status).toBe('EXPERIMENT');
        ciDockerSpy.mockRestore();

        // 2. Semantically broken candidate (syntactically valid Python, passes AST, applies cleanly,
        //    even passes 3 of 5 tests, but fails internal-whitespace collapsing!) MUST FAIL -> REJECTED!
        const brokenProp = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f002-prop-broken',
          findingId,
          title: 'Semantically broken whitespace candidate',
          baseRelease: 'v1.0.0',
          baselineHash: pyBaselineHash,
          scopeRef: pyScope,
          riskLevel: 'MEDIUM',
          evidenceRefs: [evidenceRef],
          targetMetrics: { passRate: 1 },
          costCapMicroUsd: microUsd(200_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const brokenPyCandidate = [
          'def normalize_whitespace(text: str) -> str:',
          '    # Syntactically valid & passes trim/empty/single-token tests, but breaks internal collapse!',
          '    return str(text or "").strip()',
          '',
        ].join('\n');
        const brokenBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f002-build-broken',
            proposalId: brokenProp.result.proposalId,
            clientRequestKey: `ck-f002-broken-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makePatchBuilderFromBaselineScript({
                  scopeRef: pyScope,
                  baselineSource: DEFAULT_BUILTIN_PY_BASELINE_SOURCE,
                  candidateSource: brokenPyCandidate,
                }),
              },
            },
          },
        );
        expect(brokenBuild.result.blocked).toBe(false);
        const brokenReceipt = brokenBuild.result.buildReceipt!;

        // Even if caller passes valid sourceContent in ciVerification, verifier ignores it and executes real patch.diff!
        const brokenVerify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f002-verify-broken',
            proposalId: brokenProp.result.proposalId,
            unifiedDiff: brokenReceipt.unifiedDiff,
            sourceDigest: brokenReceipt.sourceDigest,
            dependenciesLockDigest: brokenReceipt.dependenciesLockDigest,
            sandboxImageDigest: brokenReceipt.sandboxImageDigest,
            rdCostMicroUsd: brokenReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
            ciVerification: {
              sourceContent: validPyCandidate,
            },
          },
        );
        expect(brokenVerify.result.attestation.verdict).toBe('FAIL');
        expect(brokenVerify.result.attestation.sampleSize).toBe(5);
        expect(brokenVerify.result.attestation.observedPasses).toBe(3);
        expect(brokenVerify.result.attestation.unknownCount).toBe(0);
        expect(brokenVerify.result.attestation.candidateArtifactRef).toBeNull();
        expect(brokenVerify.result.attestation.candidateArtifactSha256).toBeNull();
        expect(brokenVerify.result.proposal.status).toBe('REJECTED');

        // 3. Baseline hash mismatch between proposal.baselineHash and verifier's sha256(baselineSource) fails closed (CONFLICT_CAS)
        const mismatchVerifier = createDockerStagingCiVerifier({
          sandboxRunner: dockerRunner,
          artifactStore,
          resolveBaselineAndSuite: () => ({
            baselineSource: 'def normalize_whitespace(text: str) -> str:\n    return "tampered"\n',
            regressionTestsPy: 'def test_always_true():\n    assert True\n',
          }),
        });
        const mismatchProp = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f002-prop-mismatch',
          findingId,
          title: 'Baseline mismatch probe',
          baseRelease: 'v1.0.0',
          baselineHash: pyBaselineHash,
          scopeRef: pyScope,
          riskLevel: 'LOW',
          evidenceRefs: [evidenceRef],
          targetMetrics: { passRate: 1 },
          costCapMicroUsd: microUsd(200_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const mismatchBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f002-build-mismatch',
            proposalId: mismatchProp.result.proposalId,
            clientRequestKey: `ck-f002-mismatch-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makePatchBuilderFromBaselineScript({
                  scopeRef: pyScope,
                  baselineSource: DEFAULT_BUILTIN_PY_BASELINE_SOURCE,
                  candidateSource: validPyCandidate,
                }),
              },
            },
          },
        );
        const mismatchReceipt = mismatchBuild.result.buildReceipt!;
        const mismatchSpy = vi.spyOn(dockerRunner, 'run');
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier: mismatchVerifier, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: verifier.result.principalId,
              idempotencyKey: 'b4-f002-verify-mismatch',
              proposalId: mismatchProp.result.proposalId,
              unifiedDiff: mismatchReceipt.unifiedDiff,
              sourceDigest: mismatchReceipt.sourceDigest,
              dependenciesLockDigest: mismatchReceipt.dependenciesLockDigest,
              sandboxImageDigest: mismatchReceipt.sandboxImageDigest,
              rdCostMicroUsd: mismatchReceipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(5_000n),
            },
          ),
          'CONFLICT_CAS',
        );
        expect(mismatchSpy).toHaveBeenCalledTimes(0);
        mismatchSpy.mockRestore();

        // Also test custom resolveBaselineAndSuite passing cleanly when baselineHash matches
        const customBaseline = 'def compute_score(x: int) -> int:\n    return x\n';
        const customCandidate = 'def compute_score(x: int) -> int:\n    return x * 2 + 1\n';
        const customScope = 'tools/context/score_calc.py';
        const customBaselineHash = sha256Hex(customBaseline);
        await registerSystemScopeBaseline(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-reg-custom',
          scopeRef: customScope,
          baselineHash: customBaselineHash,
          activeReleaseRef: 'v1.0.0',
        });
        const customProp = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f002-prop-custom',
          findingId,
          title: 'Custom verifier suite pass',
          baseRelease: 'v1.0.0',
          baselineHash: customBaselineHash,
          scopeRef: customScope,
          riskLevel: 'LOW',
          evidenceRefs: [evidenceRef],
          targetMetrics: { passRate: 1 },
          costCapMicroUsd: microUsd(200_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const customStagingRunner: StagingPatchSandboxPort = createDockerStagingPatchRunner({
          sandboxRunner: dockerRunner,
          artifactStore,
          resolveBaselineSource: () => customBaseline,
        });
        const customBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner: customStagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f002-build-custom',
            proposalId: customProp.result.proposalId,
            clientRequestKey: `ck-f002-custom-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makePatchBuilderFromBaselineScript({
                  scopeRef: customScope,
                  baselineSource: customBaseline,
                  candidateSource: customCandidate,
                }),
              },
            },
          },
        );
        const customReceipt = customBuild.result.buildReceipt!;
        const customVerifier = createDockerStagingCiVerifier({
          sandboxRunner: dockerRunner,
          artifactStore,
          resolveBaselineAndSuite: () => ({
            baselineSource: customBaseline,
            regressionTestsPy: [
              'def test_zero(mod): assert mod.compute_score(0) == 1',
              'def test_pos(mod): assert mod.compute_score(3) == 7',
              'def test_neg(mod): assert mod.compute_score(-2) == -3',
            ].join('\n'),
          }),
        });
        const customVerify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: customVerifier, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f002-verify-custom',
            proposalId: customProp.result.proposalId,
            unifiedDiff: customReceipt.unifiedDiff,
            sourceDigest: customReceipt.sourceDigest,
            dependenciesLockDigest: customReceipt.dependenciesLockDigest,
            sandboxImageDigest: customReceipt.sandboxImageDigest,
            rdCostMicroUsd: customReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(customVerify.result.attestation.verdict).toBe('PASS');
        expect(customVerify.result.attestation.sampleSize).toBe(3);
        expect(customVerify.result.attestation.observedPasses).toBe(3);
        expect(customVerify.result.proposal.status).toBe('EXPERIMENT');
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 90_000);

  it('B4 F-004: enforces fail-closed multi-file candidate-tree AST & transitive import firewall across TS and Python in real Docker', async () => {
    const containerPrefix = `opc-sbx-b4f4-${randomUUID().slice(0, 6)}-`;
    const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });

    try {
      // 1. Multi-file candidate overlay transitive protected import: a.ts -> ./b.ts -> ../../../kernel/src/bus.ts
      const transitiveDiff = [
        makeNewFileDiff('packages/runtime/src/helpers/a.ts', [
          "import { helperB } from './b.js';",
          'export const runA = () => helperB();',
        ]),
        makeNewFileDiff('packages/runtime/src/helpers/b.ts', [
          "import { CommandBus } from '../../../kernel/src/bus.js';",
          'export const helperB = () => Boolean(CommandBus);',
        ]),
      ].join('');
      const transitiveRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: transitiveDiff,
        touchedPaths: ['packages/runtime/src/helpers/a.ts'],
        sandboxRunner: dockerRunner,
      });
      expect(transitiveRes.firewallPassed).toBe(false);
      expect(transitiveRes.allowed).toBe(false);
      expect(transitiveRes.code).toBe('FORBIDDEN');
      expect(transitiveRes.violatedDomains).toContain('kernel');
      expect(transitiveRes.protectedDependencies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            fromPath: 'packages/runtime/src/helpers/b.ts',
            resolvedPath: 'packages/kernel/src/bus.ts',
          }),
        ]),
      );

      // 2. Overlay precedence over stale baseline: b.ts was safe in baselineFileOverrides,
      //    but unifiedDiff edits b.ts simultaneously to import @opc/kernel!
      const overlayOverrideDiff = [
        makeNewFileDiff('packages/runtime/src/helpers/entry.ts', [
          "import { safeFn } from './b.js';",
          'export const out = safeFn();',
        ]),
        'diff --git a/packages/runtime/src/helpers/b.ts b/packages/runtime/src/helpers/b.ts',
        '--- a/packages/runtime/src/helpers/b.ts',
        '+++ b/packages/runtime/src/helpers/b.ts',
        '@@ -1,1 +1,2 @@',
        '-export const safeFn = () => 1;',
        "+import { CommandBus } from '@opc/kernel';",
        '+export const safeFn = () => Boolean(CommandBus);',
        '',
      ].join('\n');
      const overlayOverrideRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: overlayOverrideDiff,
        touchedPaths: [],
        baselineFileOverrides: {
          'packages/runtime/src/helpers/b.ts': 'export const safeFn = () => 1;\n',
        },
        sandboxRunner: dockerRunner,
      });
      expect(overlayOverrideRes.firewallPassed).toBe(false);
      expect(overlayOverrideRes.violatedDomains).toContain('kernel');
      expect(overlayOverrideRes.astViolations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'packages/runtime/src/helpers/b.ts',
            rule: 'forbidden_import_specifier',
          }),
        ]),
      );

      // 3. Multiline TypeScript import across unchanged context lines (proves real TS AST, not line-regex)
      const multilineDiff = [
        'diff --git a/packages/runtime/src/helpers/multiline.ts b/packages/runtime/src/helpers/multiline.ts',
        '--- a/packages/runtime/src/helpers/multiline.ts',
        '+++ b/packages/runtime/src/helpers/multiline.ts',
        '@@ -1,4 +1,4 @@',
        ' import {',
        '-  trimText',
        '+  CommandBus',
        " } from '@opc/kernel';",
        ' export const v = 1;',
        '',
      ].join('\n');
      const multilineRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: multilineDiff,
        touchedPaths: [],
        baselineFileOverrides: {
          'packages/runtime/src/helpers/multiline.ts': [
            'import {',
            '  trimText',
            "} from '@opc/kernel';",
            'export const v = 1;',
            '',
          ].join('\n'),
        },
        sandboxRunner: dockerRunner,
      });
      expect(multilineRes.firewallPassed).toBe(false);
      expect(multilineRes.violatedDomains).toContain('kernel');
      expect(multilineRes.astViolations.some((v) => v.rule === 'forbidden_import_specifier')).toBe(
        true,
      );

      // 4. Dynamic import(expr), dynamic require(expr), eval, Function, and Python importlib.import_module
      const dynamicTsDiff = makeNewFileDiff('packages/runtime/src/helpers/dynamic_ts.ts', [
        'export async function loadMod(name: string) {',
        '  const m1 = await import(name);',
        '  const m2 = require(name);',
        "  const fn = new Function('return 1');",
        "  return [m1, m2, eval('2'), fn()];",
        '}',
      ]);
      const dynamicTsRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: dynamicTsDiff,
        touchedPaths: [],
        sandboxRunner: dockerRunner,
      });
      expect(dynamicTsRes.firewallPassed).toBe(false);
      expect(dynamicTsRes.astViolations.map((v) => v.rule)).toEqual(
        expect.arrayContaining([
          'forbidden_dynamic_import_or_require',
          'forbidden_eval_or_function_constructor',
        ]),
      );

      const dynamicPyDiff = makeNewFileDiff('tools/helpers/dynamic_py.py', [
        'import importlib',
        'def load_it(name: str):',
        '    return importlib.import_module(name)',
      ]);
      const dynamicPyRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: dynamicPyDiff,
        touchedPaths: [],
        sandboxRunner: dockerRunner,
      });
      expect(dynamicPyRes.firewallPassed).toBe(false);
      expect(dynamicPyRes.astViolations.map((v) => v.rule)).toEqual(
        expect.arrayContaining([
          'forbidden_import_specifier',
          'forbidden_dynamic_import_or_require',
        ]),
      );

      // 5. Unresolved relative import ('./mystery-module') -> fail-closed
      const unresolvedDiff = makeNewFileDiff('packages/runtime/src/helpers/unresolved.ts', [
        "import { secret } from './mystery-module';",
        'export const out = secret;',
      ]);
      const unresolvedRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: unresolvedDiff,
        touchedPaths: [],
        sandboxRunner: dockerRunner,
      });
      expect(unresolvedRes.firewallPassed).toBe(false);
      expect(unresolvedRes.unresolvedImports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            fromPath: 'packages/runtime/src/helpers/unresolved.ts',
            specifier: './mystery-module',
          }),
        ]),
      );

      // 6. Python SyntaxError -> fail-closed via real Docker Python ast.parse
      const pySyntaxDiff = makeNewFileDiff('tools/helpers/broken_syntax.py', [
        'def broken(:',
        '    return 1',
      ]);
      const pySyntaxRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: pySyntaxDiff,
        touchedPaths: [],
        sandboxRunner: dockerRunner,
      });
      expect(pySyntaxRes.firewallPassed).toBe(false);
      expect(pySyntaxRes.astViolations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'tools/helpers/broken_syntax.py',
            rule: 'syntax_error',
          }),
        ]),
      );
      expect(
        pySyntaxRes.reasons.some((r) => r.startsWith('python_syntax_error:tools/helpers/broken_syntax.py')),
      ).toBe(true);

      // Python without sandboxRunner -> fail-closed (no regex fallback!)
      const pyNoSandboxRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: makeNewFileDiff('tools/helpers/clean_no_sbx.py', ['def ok():', '    return 1']),
        touchedPaths: [],
      });
      expect(pyNoSandboxRes.firewallPassed).toBe(false);
      expect(pyNoSandboxRes.reasons).toContain(
        'python_ast_sandbox_runner_required:tools/helpers/clean_no_sbx.py',
      );

      // 7. Transitive graph node-cap overflow -> fail-closed
      const chainDiff = [
        makeNewFileDiff('packages/runtime/src/chain/n0.ts', [
          "import { n1 } from './n1.js';",
          'export const n0 = n1;',
        ]),
        makeNewFileDiff('packages/runtime/src/chain/n1.ts', [
          "import { n2 } from './n2.js';",
          'export const n1 = n2;',
        ]),
        makeNewFileDiff('packages/runtime/src/chain/n2.ts', [
          "import { n3 } from './n3.js';",
          'export const n2 = n3;',
        ]),
        makeNewFileDiff('packages/runtime/src/chain/n3.ts', ['export const n3 = 3;']),
      ].join('');
      const overflowRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: chainDiff,
        touchedPaths: ['packages/runtime/src/chain/n0.ts'],
        maxGraphNodes: 3,
        sandboxRunner: dockerRunner,
      });
      expect(overflowRes.firewallPassed).toBe(false);
      expect(overflowRes.graphOverflowed).toBe(true);
      expect(overflowRes.reasons).toContain('import_graph_max_nodes_exceeded:3');

      // 8. Positive clean multi-file safe graph (TS + Python in Docker) -> firewallPassed: true
      const cleanMultiDiff = [
        makeNewFileDiff('packages/runtime/src/helpers/clean_entry.ts', [
          "import { shaHelper } from './clean_util.js';",
          'export const digest = (s: string) => shaHelper(s);',
        ]),
        makeNewFileDiff('packages/runtime/src/helpers/clean_util.ts', [
          "import { createHash } from 'node:crypto';",
          "import { z } from 'zod';",
          'export const schema = z.string();',
          "export const shaHelper = (s: string) => createHash('sha256').update(s).digest('hex');",
        ]),
        makeNewFileDiff('tools/helpers/clean_entry.py', [
          'import json',
          'from . import clean_str',
          'def format_msg(x: str) -> str:',
          '    return json.dumps({"v": clean_str.collapse(x)})',
        ]),
        makeNewFileDiff('tools/helpers/clean_str.py', [
          'import re',
          'def collapse(s: str) -> str:',
          '    return re.sub(r"\\s+", " ", s.strip())',
        ]),
      ].join('');
      const cleanRes = await analyzeCandidateTreeImportFirewall({
        repoRootDir: REPO_ROOT_DIR,
        unifiedDiff: cleanMultiDiff,
        touchedPaths: [
          'packages/runtime/src/helpers/clean_entry.ts',
          'tools/helpers/clean_entry.py',
        ],
        sandboxRunner: dockerRunner,
      });
      expect(cleanRes.firewallPassed).toBe(true);
      expect(cleanRes.allowed).toBe(true);
      expect(cleanRes.code).toBe('OK');
      expect(cleanRes.graphOverflowed).toBe(false);
      expect(cleanRes.nodeCount).toBe(4);
      expect(cleanRes.astViolations).toEqual([]);
      expect(cleanRes.unresolvedImports).toEqual([]);
      expect(cleanRes.protectedDependencies).toEqual([]);

      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      // DockerSandboxRunner removes every container in finally; prefix check above confirms zero orphans
    }
  }, 90_000);

  it('B4 F-002 (TS): executes real behavioral TypeScript regression tests inside offline node:22-alpine Docker, persists candidateArtifactRef on PASS, and fails closed when markers exist but behavior is wrong', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-b4-f002-ts-'));
    const containerPrefix = `opc-sbx-b4f2ts-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'B4 F-002 TS Verifier Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b4-f002-ts-boot',
        });
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const stagingRunner = createDockerStagingPatchRunner({
          sandboxRunner: dockerRunner,
          artifactStore,
        });
        const ciVerifier = createDockerStagingCiVerifier({
          sandboxRunner: dockerRunner,
          artifactStore,
        });

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-ts-prop',
          kind: 'agent',
          name: 'F002 TS Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const impl = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-ts-impl',
          kind: 'agent',
          name: 'F002 TS Implementer',
          permissions: ['org.request.route', 'view.query'],
        });
        const verifier = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-ts-ver',
          kind: 'service',
          name: 'F002 TS Verifier',
          permissions: ['step.verify', 'view.query'],
        });

        const tsScope = 'packages/runtime/src/context/b4-f002-ts-norm.ts';
        const tsBaselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
        await registerSystemScopeBaseline(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-ts-reg-base',
          scopeRef: tsScope,
          baselineHash: tsBaselineHash,
          activeReleaseRef: 'v1.0.0',
        });

        const td = await registerTechDebtItem(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f002-ts-td',
          assetRef: tsScope,
          assetKind: 'MODULE',
          criticality: 'CRITICAL_GUARD',
          ownerPrincipalId: seeded.founderPrincipalId,
          purpose: 'Normalize internal whitespace in TypeScript helper',
          maintenanceCommitment: 'Fix via M7 node:22-alpine verifier',
          exitCriteria: 'All 5 TS behavioral regression cases pass',
          upkeepCostMicroUsd: microUsd(250_000n),
        });
        const scan = await runSelfDiagnosisScan(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f002-ts-scan',
        });
        const findingId = scan.result.findings.find(
          (f) => f.signalKey === `tech_debt:${td.result.techDebtId}`,
        )!.findingId;
        const evidenceRef = `tech_debt:${td.result.techDebtId}`;

        // 1. Positive TS behavioral test inside offline node:22-alpine Docker
        const passTsProp = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f002-ts-prop-pass',
          findingId,
          title: 'Fix TypeScript whitespace collapsing',
          baseRelease: 'v1.0.0',
          baselineHash: tsBaselineHash,
          scopeRef: tsScope,
          riskLevel: 'MEDIUM',
          evidenceRefs: [evidenceRef],
          targetMetrics: { passRate: 1 },
          costCapMicroUsd: microUsd(200_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const validTsCandidate = [
          'export function normalizeWhitespace(text: string): string {',
          '  return text.trim().replace(/\\s+/g, " ");',
          '}',
          '',
        ].join('\n');
        const passTsBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f002-ts-build-pass',
            proposalId: passTsProp.result.proposalId,
            clientRequestKey: `ck-f002-ts-pass-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makePatchBuilderFromBaselineScript({
                  scopeRef: tsScope,
                  baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
                  candidateSource: validTsCandidate,
                }),
              },
            },
          },
        );
        expect(passTsBuild.result.blocked).toBe(false);
        const passTsReceipt = passTsBuild.result.buildReceipt!;

        const tsPassSpy = vi.spyOn(dockerRunner, 'run');
        const passTsVerify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f002-ts-verify-pass',
            proposalId: passTsProp.result.proposalId,
            unifiedDiff: passTsReceipt.unifiedDiff,
            sourceDigest: passTsReceipt.sourceDigest,
            dependenciesLockDigest: passTsReceipt.dependenciesLockDigest,
            sandboxImageDigest: passTsReceipt.sandboxImageDigest,
            rdCostMicroUsd: passTsReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(tsPassSpy).toHaveBeenCalledTimes(1);
        expect(tsPassSpy.mock.calls[0]?.[0]?.image).toBe('node:22-alpine');
        expect(tsPassSpy.mock.calls[0]?.[0]?.command).toEqual(['node', '/input/verify_ts.mjs']);
        expect(tsPassSpy.mock.calls[0]?.[0]?.networkMode).toBe('none');
        tsPassSpy.mockRestore();

        expect(passTsVerify.result.attestation.verdict).toBe('PASS');
        expect(passTsVerify.result.attestation.sampleSize).toBe(5);
        expect(passTsVerify.result.attestation.observedPasses).toBe(5);
        expect(passTsVerify.result.attestation.unknownCount).toBe(0);
        expect(passTsVerify.result.attestation.networkMode).toBe('none');
        expect(passTsVerify.result.attestation.prodCredsPresent).toBe(false);
        expect(passTsVerify.result.attestation.firewallPassed).toBe(true);
        expect(passTsVerify.result.proposal.status).toBe('EXPERIMENT');
        expect(passTsVerify.result.attestation.candidateArtifactRef).toBeTypeOf('string');
        expect(passTsVerify.result.attestation.candidateArtifactSha256).toMatch(/^[0-9a-f]{64}$/);
        const verifiedTsBytes = await artifactStore.readVerified(
          passTsVerify.result.attestation.candidateArtifactRef!,
          passTsVerify.result.attestation.candidateArtifactSha256!,
        );
        const verifiedTsBundle = JSON.parse(Buffer.from(verifiedTsBytes).toString('utf8')) as {
          readonly files: Record<string, string>;
        };
        expect(verifiedTsBundle.files[tsScope]).toBe(validTsCandidate);

        // 2. Negative TS behavioral test: syntactically valid TypeScript preserving ALL source markers
        //    (`export function normalizeWhitespace`, `trim(`, `\s+`, balanced braces) yet returning wrong output
        const wrongTsProp = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f002-ts-prop-wrong',
          findingId,
          title: 'Marker-preserving semantically wrong TS candidate',
          baseRelease: 'v1.0.0',
          baselineHash: tsBaselineHash,
          scopeRef: tsScope,
          riskLevel: 'MEDIUM',
          evidenceRefs: [evidenceRef],
          targetMetrics: { passRate: 1 },
          costCapMicroUsd: microUsd(200_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const wrongTsCandidate = [
          'export function normalizeWhitespace(text: string): string {',
          '  return text.trim().replace(/\\s+/g, "-");',
          '}',
          '',
        ].join('\n');
        expect(wrongTsCandidate).toContain('export function normalizeWhitespace');
        expect(wrongTsCandidate).toContain('trim(');
        expect(wrongTsCandidate).toContain('\\s+');

        const wrongTsBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f002-ts-build-wrong',
            proposalId: wrongTsProp.result.proposalId,
            clientRequestKey: `ck-f002-ts-wrong-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makePatchBuilderFromBaselineScript({
                  scopeRef: tsScope,
                  baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
                  candidateSource: wrongTsCandidate,
                }),
              },
            },
          },
        );
        expect(wrongTsBuild.result.blocked).toBe(false);
        const wrongTsReceipt = wrongTsBuild.result.buildReceipt!;

        const tsFailSpy = vi.spyOn(dockerRunner, 'run');
        const wrongTsVerify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f002-ts-verify-wrong',
            proposalId: wrongTsProp.result.proposalId,
            unifiedDiff: wrongTsReceipt.unifiedDiff,
            sourceDigest: wrongTsReceipt.sourceDigest,
            dependenciesLockDigest: wrongTsReceipt.dependenciesLockDigest,
            sandboxImageDigest: wrongTsReceipt.sandboxImageDigest,
            rdCostMicroUsd: wrongTsReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(tsFailSpy).toHaveBeenCalledTimes(1);
        expect(tsFailSpy.mock.calls[0]?.[0]?.image).toBe('node:22-alpine');
        expect(tsFailSpy.mock.calls[0]?.[0]?.command).toEqual(['node', '/input/verify_ts.mjs']);
        expect(tsFailSpy.mock.calls[0]?.[0]?.networkMode).toBe('none');
        tsFailSpy.mockRestore();

        expect(wrongTsVerify.result.attestation.verdict).toBe('FAIL');
        expect(wrongTsVerify.result.attestation.sampleSize).toBe(5);
        expect(wrongTsVerify.result.attestation.observedPasses).toBeLessThan(
          wrongTsVerify.result.attestation.sampleSize,
        );
        expect(wrongTsVerify.result.attestation.observedPasses).toBe(2);
        expect(wrongTsVerify.result.attestation.unknownCount).toBe(0);
        expect(wrongTsVerify.result.attestation.candidateArtifactRef).toBeNull();
        expect(wrongTsVerify.result.attestation.candidateArtifactSha256).toBeNull();
        expect(wrongTsVerify.result.proposal.status).toBe('REJECTED');
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 90_000);

  it('B4 F-006: executes runCombinedRegressionAttestation against ONE single merged candidate tree in node:22-alpine, fails closed on cross-file contract incompatibility despite individual PASSes, and persists mergedTreeSha256 on compatible pair', async () => {
    const tempRepoDir = await mkdtemp(join(tmpdir(), 'opc-b4-f006-repo-'));
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-b4-f006-store-'));
    const containerPrefix = `opc-sbx-b4f6-${randomUUID().slice(0, 6)}-`;

    try {
      const providerScope = 'packages/runtime/src/context/contract_provider.ts';
      const consumerScope = 'packages/runtime/src/context/contract_consumer.ts';
      const providerBaseline = [
        'export function formatRouteKey(ns: string, key: string): string {',
        '  return `${ns}:${key}`;',
        '}',
        '',
      ].join('\n');
      const consumerBaseline = [
        "import { formatRouteKey } from './contract_provider.js';",
        '',
        'export function routeLabel(ns: string, key: string): string {',
        '  const raw = formatRouteKey(ns, key);',
        "  const idx = raw.indexOf(':');",
        '  return idx >= 0 ? raw.slice(idx + 1) : raw;',
        '}',
        '',
      ].join('\n');

      await mkdir(dirname(join(tempRepoDir, providerScope)), { recursive: true });
      await writeFile(join(tempRepoDir, providerScope), providerBaseline, 'utf8');
      await writeFile(join(tempRepoDir, consumerScope), consumerBaseline, 'utf8');

      const providerBaselineHash = sha256Hex(providerBaseline);
      const consumerBaselineHash = sha256Hex(consumerBaseline);
      const mutexGroup = 'ctx-router-contract-mutex';

      const resolver = createRepoBaselineAndSuiteResolver({
        repoRoot: tempRepoDir,
        customSuites: {
          [providerScope]: {
            language: 'ts',
            suiteCode: [
              'import assert from "node:assert/strict";',
              'import { createRequire } from "node:module";',
              'const require = createRequire(import.meta.url);',
              'export const REGRESSION_TESTS = [',
              '  ["provider_formats_slash_route_key", () => {',
              '    const mod = require(process.env.OPC_CANDIDATE_PATH);',
              '    assert.equal(mod.formatRouteKey("alpha", "beta"), "alpha/beta");',
              '  }],',
              '];',
              '',
            ].join('\n'),
          },
          [consumerScope]: {
            language: 'ts',
            suiteCode: [
              'import assert from "node:assert/strict";',
              'import { createRequire } from "node:module";',
              'const require = createRequire(import.meta.url);',
              'export const REGRESSION_TESTS = [',
              '  ["consumer_extracts_upper_label", () => {',
              '    const mod = require(process.env.OPC_CANDIDATE_PATH);',
              '    assert.equal(mod.routeLabel("alpha", "beta"), "BETA");',
              '  }],',
              '];',
              '',
            ].join('\n'),
          },
          [`combined:${mutexGroup}`]: {
            language: 'ts',
            suiteCode: [
              'import assert from "node:assert/strict";',
              'import { createRequire } from "node:module";',
              'const require = createRequire(import.meta.url);',
              'export const REGRESSION_TESTS = [',
              '  ["combined_provider_and_consumer_contract", () => {',
              '    const paths = JSON.parse(process.env.OPC_CANDIDATE_PATHS_JSON || "{}");',
              `    const provider = require(paths[${JSON.stringify(providerScope)}]);`,
              `    const consumer = require(paths[${JSON.stringify(consumerScope)}]);`,
              '    assert.equal(provider.formatRouteKey("alpha", "beta"), "alpha/beta");',
              '    assert.equal(consumer.routeLabel("alpha", "beta"), "BETA");',
              '  }],',
              '];',
              '',
            ].join('\n'),
          },
        },
      });

      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'B4 F-006 Merged Tree Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b4-f006-boot',
        });
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const stagingRunner = createDockerStagingPatchRunner({
          sandboxRunner: dockerRunner,
          artifactStore,
          resolveBaselineSource: resolver.resolveBaselineSource,
        });
        const ciVerifier = createDockerStagingCiVerifier({
          sandboxRunner: dockerRunner,
          artifactStore,
          repoRootDir: tempRepoDir,
          resolveBaselineAndSuite: resolver.resolveBaselineAndSuite,
          resolveCombinedSuite: resolver.resolveCombinedSuite,
        });

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f006-prop',
          kind: 'agent',
          name: 'F006 Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const impl = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f006-impl',
          kind: 'agent',
          name: 'F006 Implementer',
          permissions: ['org.request.route', 'view.query'],
        });
        const verifier = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f006-ver',
          kind: 'service',
          name: 'F006 Verifier',
          permissions: ['step.verify', 'view.query'],
        });

        await registerSystemScopeBaseline(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f006-base-provider',
          scopeRef: providerScope,
          baselineHash: providerBaselineHash,
          activeReleaseRef: 'v1.0.0',
        });
        await registerSystemScopeBaseline(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f006-base-consumer',
          scopeRef: consumerScope,
          baselineHash: consumerBaselineHash,
          activeReleaseRef: 'v1.0.0',
        });

        const td = await registerTechDebtItem(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f006-td',
          assetRef: providerScope,
          assetKind: 'MODULE',
          criticality: 'CRITICAL_GUARD',
          ownerPrincipalId: seeded.founderPrincipalId,
          purpose: 'Coordinated route key formatting update',
          maintenanceCommitment: 'Verify merged tree contract',
          exitCriteria: 'Combined merged-tree regression passes',
          upkeepCostMicroUsd: microUsd(250_000n),
        });
        const scan = await runSelfDiagnosisScan(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f006-scan',
        });
        const findingId = scan.result.findings.find(
          (f) => f.signalKey === `tech_debt:${td.result.techDebtId}`,
        )!.findingId;
        const evidenceRef = `tech_debt:${td.result.techDebtId}`;

        // P1: changes contract_provider delimiter from ":" to "/" -> passes P1's own verifier suite
        const p1 = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f006-p1',
          findingId,
          title: 'Switch provider route key delimiter to slash',
          baseRelease: 'v1.0.0',
          baselineHash: providerBaselineHash,
          scopeRef: providerScope,
          mutexGroup,
          coupledSubsystems: ['context', 'router'],
          riskLevel: 'HIGH',
          evidenceRefs: [evidenceRef],
          targetMetrics: { passRate: 1 },
          costCapMicroUsd: microUsd(200_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const p1Candidate = [
          'export function formatRouteKey(ns: string, key: string): string {',
          '  return `${ns}/${key}`;',
          '}',
          '',
        ].join('\n');
        const p1Build = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore, repoRootDir: tempRepoDir },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f006-p1-build',
            proposalId: p1.result.proposalId,
            clientRequestKey: `ck-f006-p1-${randomUUID()}`,
            repoRootDir: tempRepoDir,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makePatchBuilderFromBaselineScript({
                  scopeRef: providerScope,
                  baselineSource: providerBaseline,
                  candidateSource: p1Candidate,
                }),
              },
            },
          },
        );
        expect(p1Build.result.blocked).toBe(false);
        const p1Receipt = p1Build.result.buildReceipt!;
        const p1Verify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore, repoRootDir: tempRepoDir },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f006-p1-verify',
            proposalId: p1.result.proposalId,
            unifiedDiff: p1Receipt.unifiedDiff,
            sourceDigest: p1Receipt.sourceDigest,
            dependenciesLockDigest: p1Receipt.dependenciesLockDigest,
            sandboxImageDigest: p1Receipt.sandboxImageDigest,
            rdCostMicroUsd: p1Receipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
            repoRootDir: tempRepoDir,
          },
        );
        expect(p1Verify.result.attestation.verdict).toBe('PASS');
        expect(p1Verify.result.proposal.status).toBe('EXPERIMENT');

        // P2 (incompatible): strictly splits on ":" -> passes ALONE against baseline provider,
        // YET breaks when combined with P1 onto ONE merged candidate tree!
        const p2Broken = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f006-p2-broken',
          findingId,
          title: 'Consumer expecting strict colon delimiter',
          baseRelease: 'v1.0.0',
          baselineHash: consumerBaselineHash,
          scopeRef: consumerScope,
          mutexGroup,
          coupledSubsystems: ['context', 'router'],
          riskLevel: 'HIGH',
          evidenceRefs: [evidenceRef],
          targetMetrics: { passRate: 1 },
          costCapMicroUsd: microUsd(200_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const p2BrokenCandidate = [
          "import { formatRouteKey } from './contract_provider.js';",
          '',
          'export function routeLabel(ns: string, key: string): string {',
          '  const raw = formatRouteKey(ns, key);',
          "  const parts = raw.split(':');",
          '  if (parts.length !== 2) {',
          '    throw new Error(`Expected colon delimiter in ${raw}`);',
          '  }',
          '  return parts[1]!.toUpperCase();',
          '}',
          '',
        ].join('\n');
        const p2BrokenBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore, repoRootDir: tempRepoDir },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f006-p2-broken-build',
            proposalId: p2Broken.result.proposalId,
            clientRequestKey: `ck-f006-p2b-${randomUUID()}`,
            repoRootDir: tempRepoDir,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makePatchBuilderFromBaselineScript({
                  scopeRef: consumerScope,
                  baselineSource: consumerBaseline,
                  candidateSource: p2BrokenCandidate,
                }),
              },
            },
          },
        );
        expect(p2BrokenBuild.result.blocked).toBe(false);
        const p2BrokenReceipt = p2BrokenBuild.result.buildReceipt!;
        const p2BrokenVerify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore, repoRootDir: tempRepoDir },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f006-p2-broken-verify',
            proposalId: p2Broken.result.proposalId,
            unifiedDiff: p2BrokenReceipt.unifiedDiff,
            sourceDigest: p2BrokenReceipt.sourceDigest,
            dependenciesLockDigest: p2BrokenReceipt.dependenciesLockDigest,
            sandboxImageDigest: p2BrokenReceipt.sandboxImageDigest,
            rdCostMicroUsd: p2BrokenReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
            repoRootDir: tempRepoDir,
          },
        );
        expect(p2BrokenVerify.result.attestation.verdict).toBe('PASS');
        expect(p2BrokenVerify.result.proposal.status).toBe('EXPERIMENT');

        // Combine [P1, P2_broken] -> single merged tree inside ONE node:22-alpine container MUST FAIL CLOSED!
        const deniesBeforeCombinedFail = await countDeniedAudits(pool, seeded.companyId);
        const combinedFailSpy = vi.spyOn(dockerRunner, 'run');
        await expectOpcErrorCode(
          runCombinedRegressionAttestation(
            bus,
            { ciVerifier, artifactStore, repoRootDir: tempRepoDir },
            {
              companyId: seeded.companyId,
              actorPrincipalId: verifier.result.principalId,
              idempotencyKey: 'b4-f006-combined-fail',
              mutexGroup,
              proposalIds: [p1.result.proposalId, p2Broken.result.proposalId],
              repoRootDir: tempRepoDir,
            },
          ),
          'FORBIDDEN',
        );
        expect(combinedFailSpy).toHaveBeenCalledTimes(1);
        expect(combinedFailSpy.mock.calls[0]?.[0]?.image).toBe('node:22-alpine');
        expect(combinedFailSpy.mock.calls[0]?.[0]?.command).toEqual(['node', '/input/verify_ts.mjs']);
        const failCiSpec = JSON.parse(
          String(combinedFailSpy.mock.calls[0]?.[0]?.inputFiles?.['ci_spec.json'] ?? '{}'),
        ) as { readonly mode?: string; readonly mergedTreeSha256?: string };
        expect(failCiSpec.mode).toBe('combined');
        expect(failCiSpec.mergedTreeSha256).toMatch(/^[0-9a-f]{64}$/);
        combinedFailSpy.mockRestore();

        expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThanOrEqual(
          deniesBeforeCombinedFail + 1,
        );
        const failedCombRows = await pool.query<{ readonly id: string }>(
          `SELECT id FROM opc.combined_regression_attestation
           WHERE company_id = $1 AND mutex_group = $2`,
          [seeded.companyId, mutexGroup],
        );
        expect(failedCombRows.rows).toHaveLength(0);

        // P2_compat: supports both "/" and ":" -> passes alone AND passes when merged with P1!
        const p2Compat = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f006-p2-compat',
          findingId,
          title: 'Consumer handling slash and colon delimiters',
          baseRelease: 'v1.0.0',
          baselineHash: consumerBaselineHash,
          scopeRef: consumerScope,
          mutexGroup,
          coupledSubsystems: ['context', 'router'],
          riskLevel: 'HIGH',
          evidenceRefs: [evidenceRef],
          targetMetrics: { passRate: 1 },
          costCapMicroUsd: microUsd(200_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const p2CompatCandidate = [
          "import { formatRouteKey } from './contract_provider.js';",
          '',
          'export function routeLabel(ns: string, key: string): string {',
          '  const raw = formatRouteKey(ns, key);',
          "  const parts = raw.includes('/') ? raw.split('/') : raw.split(':');",
          '  if (parts.length !== 2) {',
          '    throw new Error(`Invalid route key ${raw}`);',
          '  }',
          '  return parts[1]!.toUpperCase();',
          '}',
          '',
        ].join('\n');
        const p2CompatBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore, repoRootDir: tempRepoDir },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f006-p2-compat-build',
            proposalId: p2Compat.result.proposalId,
            clientRequestKey: `ck-f006-p2c-${randomUUID()}`,
            repoRootDir: tempRepoDir,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makePatchBuilderFromBaselineScript({
                  scopeRef: consumerScope,
                  baselineSource: consumerBaseline,
                  candidateSource: p2CompatCandidate,
                }),
              },
            },
          },
        );
        expect(p2CompatBuild.result.blocked).toBe(false);
        const p2CompatReceipt = p2CompatBuild.result.buildReceipt!;
        const p2CompatVerify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore, repoRootDir: tempRepoDir },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f006-p2-compat-verify',
            proposalId: p2Compat.result.proposalId,
            unifiedDiff: p2CompatReceipt.unifiedDiff,
            sourceDigest: p2CompatReceipt.sourceDigest,
            dependenciesLockDigest: p2CompatReceipt.dependenciesLockDigest,
            sandboxImageDigest: p2CompatReceipt.sandboxImageDigest,
            rdCostMicroUsd: p2CompatReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
            repoRootDir: tempRepoDir,
          },
        );
        expect(p2CompatVerify.result.attestation.verdict).toBe('PASS');

        const combinedPassSpy = vi.spyOn(dockerRunner, 'run');
        const combinedPass = await runCombinedRegressionAttestation(
          bus,
          { ciVerifier, artifactStore, repoRootDir: tempRepoDir },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f006-combined-pass',
            mutexGroup,
            proposalIds: [p1.result.proposalId, p2Compat.result.proposalId],
            repoRootDir: tempRepoDir,
          },
        );
        expect(combinedPassSpy).toHaveBeenCalledTimes(1);
        expect(combinedPassSpy.mock.calls[0]?.[0]?.image).toBe('node:22-alpine');
        combinedPassSpy.mockRestore();

        expect(combinedPass.result.verdict).toBe('PASS');
        expect(combinedPass.result.firewallPassed).toBe(true);
        expect(combinedPass.result.unknownCount).toBe(0);
        expect(combinedPass.result.sampleSize).toBe(3);
        expect(combinedPass.result.observedPasses).toBe(3);
        expect(combinedPass.result.mergedTreeSha256).toMatch(/^[0-9a-f]{64}$/);

        const persistedComb = await pool.query<{
          readonly verdict: string;
          readonly merged_tree_sha256: string | null;
        }>(
          `SELECT verdict, merged_tree_sha256
           FROM opc.combined_regression_attestation
           WHERE company_id = $1 AND id = $2`,
          [seeded.companyId, combinedPass.result.attestationId],
        );
        expect(persistedComb.rows).toEqual([
          {
            verdict: 'PASS',
            merged_tree_sha256: combinedPass.result.mergedTreeSha256,
          },
        ]);
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempRepoDir, { recursive: true, force: true });
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 90_000);

  it('B4 F-011: boots createProductionServerDepsFromEnv without custom verifier injection, verifies real committed HEAD source file via selfRdSuitesDir in offline node:22-alpine Docker, and fails closed when suite is missing', async () => {
    const tempWorkDir = await mkdtemp(join(tmpdir(), 'opc-b4-f011-work-'));
    const selfRdSuitesDir = await mkdtemp(join(tmpdir(), 'opc-b4-f011-suites-'));
    const beforeContainers = await listManagedContainersByPrefix('opc-sbx-');

    try {
      const realScope = 'apps/console/src/form-utils.ts';
      const missingSuiteScope = 'packages/gateway/src/testing/abort.ts';

      const { stdout: realHeadSource } = await execFileAsync(
        'git',
        ['show', `HEAD:${realScope}`],
        { cwd: REPO_ROOT_DIR, maxBuffer: 4 * 1024 * 1024 },
      );
      const realBaselineHash = sha256Hex(realHeadSource);

      const { stdout: missingHeadSource } = await execFileAsync(
        'git',
        ['show', `HEAD:${missingSuiteScope}`],
        { cwd: REPO_ROOT_DIR, maxBuffer: 4 * 1024 * 1024 },
      );
      const missingBaselineHash = sha256Hex(missingHeadSource);

      // Write verifier-owned suite strictly outside candidate tree inside selfRdSuitesDir
      await writeFile(
        join(selfRdSuitesDir, 'apps__console__src__form-utils.test.mjs'),
        [
          'import assert from "node:assert/strict";',
          'import { createRequire } from "node:module";',
          'const require = createRequire(import.meta.url);',
          'function loadCandidate() { return require(process.env.OPC_CANDIDATE_PATH); }',
          'export const REGRESSION_TESTS = [',
          '  ["baseline_parseOptionalMicroUsdInput_preserved", () => {',
          '    const mod = loadCandidate();',
          '    assert.deepEqual(mod.parseOptionalMicroUsdInput("250000"), { ok: true, value: "250000" });',
          '    assert.equal(mod.parseOptionalMicroUsdInput("-1").ok, false);',
          '  }],',
          '  ["baseline_formatBpsPercent_preserved", () => {',
          '    const mod = loadCandidate();',
          '    assert.equal(mod.formatBpsPercent("1250"), "12.50%");',
          '  }],',
          '  ["finding_informed_remediation_applied_and_functional", () => {',
          '    const mod = loadCandidate();',
          '    const profileKey = Object.keys(mod).find((k) => k.startsWith("OPC_SELF_RD_PROFILE_"));',
          '    const fnKey = Object.keys(mod).find((k) => k.startsWith("applySelfRdRemediation_"));',
          '    assert.ok(profileKey, "Expected OPC_SELF_RD_PROFILE_* export");',
          '    assert.ok(fnKey, "Expected applySelfRdRemediation_* export");',
          '    assert.equal(mod[profileKey].signalSource, "COMPLEXITY_COST");',
          '    assert.equal(mod[fnKey]("  hello   world  "), "hello world");',
          '  }],',
          '];',
          '',
        ].join('\n'),
        'utf8',
      );

      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'B4 F-011 Prod Startup Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b4-f011-boot',
        });
        const bus = new CommandBus(pool);

        // Normal shipped startup wiring (ZERO custom verifier injection!)
        const deps = createProductionServerDepsFromEnv(
          { OPC_DISABLE_BACKGROUND_WORKERS: '1' },
          { pool, bus, cwd: tempWorkDir, selfRdSuitesDir },
        );
        expect(deps.stagingPatchRunner).toBeDefined();
        expect(deps.stagingCiVerifier).toBeDefined();
        expect(deps.artifactStore).toBeDefined();

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f011-prop',
          kind: 'agent',
          name: 'F011 Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const impl = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f011-impl',
          kind: 'agent',
          name: 'F011 Implementer',
          permissions: ['org.request.route', 'view.query'],
        });
        const verifier = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f011-ver',
          kind: 'service',
          name: 'F011 Verifier',
          permissions: ['step.verify', 'view.query'],
        });

        await registerSystemScopeBaseline(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f011-base-real',
          scopeRef: realScope,
          baselineHash: realBaselineHash,
          activeReleaseRef: 'head-commit',
        });
        await registerSystemScopeBaseline(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f011-base-missing',
          scopeRef: missingSuiteScope,
          baselineHash: missingBaselineHash,
          activeReleaseRef: 'head-commit',
        });

        const tdReal = await registerTechDebtItem(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f011-td-real',
          assetRef: realScope,
          assetKind: 'MODULE',
          criticality: 'CRITICAL_GUARD',
          ownerPrincipalId: seeded.founderPrincipalId,
          purpose: 'Add bounded memoization helper to form-utils',
          maintenanceCommitment: 'Verify against external selfRdSuitesDir',
          exitCriteria: 'All form-utils behavioral cases pass',
          upkeepCostMicroUsd: microUsd(300_000n),
        });
        const tdMissing = await registerTechDebtItem(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b4-f011-td-missing',
          assetRef: missingSuiteScope,
          assetKind: 'MODULE',
          criticality: 'CRITICAL_GUARD',
          ownerPrincipalId: seeded.founderPrincipalId,
          purpose: 'Abort helper without verifier suite',
          maintenanceCommitment: 'Must fail closed without suite',
          exitCriteria: 'Rejected fail-closed',
          upkeepCostMicroUsd: microUsd(250_000n),
        });

        const scan = await runSelfDiagnosisScan(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f011-scan',
        });
        const realFinding = scan.result.findings.find(
          (f) => f.signalKey === `tech_debt:${tdReal.result.techDebtId}`,
        )!;
        const missingFinding = scan.result.findings.find(
          (f) => f.signalKey === `tech_debt:${tdMissing.result.techDebtId}`,
        )!;

        // 1. Real deployed non-fixture HEAD file with verifier-owned suite -> stage finding-informed patch -> verify in offline node:22-alpine Docker -> PASS!
        const realProp = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f011-prop-real',
          findingId: realFinding.findingId,
          title: 'Optimize form-utils with bounded memoization',
          baseRelease: 'head-commit',
          baselineHash: realBaselineHash,
          scopeRef: realScope,
          riskLevel: 'MEDIUM',
          evidenceRefs: [`tech_debt:${tdReal.result.techDebtId}`],
          targetMetrics: { targetP95Ms: 120, targetCostMicroUsd: '100000' },
          costCapMicroUsd: microUsd(250_000n),
          trafficCapBps: 1000,
          rollbackPlan: { previousReleaseRef: 'head-prev', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });

        // Omit stagingTask so production stagingPatchRunner runs finding-informed DEFAULT_STAGING_PATCH_SCRIPT
        const realBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner: deps.stagingPatchRunner!, artifactStore: deps.artifactStore! },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f011-build-real',
            proposalId: realProp.result.proposalId,
            clientRequestKey: `ck-f011-real-${randomUUID()}`,
          },
        );
        expect(realBuild.result.blocked).toBe(false);
        expect(realBuild.result.code).toBe('OK');
        const realReceipt = realBuild.result.buildReceipt!;
        expect(realReceipt.sourceContent).toContain('OPC_SELF_RD_PROFILE_');
        expect(realReceipt.sourceContent).toContain('applySelfRdRemediation_');

        const realVerify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: deps.stagingCiVerifier!, artifactStore: deps.artifactStore! },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'b4-f011-verify-real',
            proposalId: realProp.result.proposalId,
            unifiedDiff: realReceipt.unifiedDiff,
            sourceDigest: realReceipt.sourceDigest,
            dependenciesLockDigest: realReceipt.dependenciesLockDigest,
            sandboxImageDigest: realReceipt.sandboxImageDigest,
            rdCostMicroUsd: realReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(realVerify.result.attestation.verdict).toBe('PASS');
        expect(realVerify.result.attestation.sampleSize).toBe(3);
        expect(realVerify.result.attestation.observedPasses).toBe(3);
        expect(realVerify.result.attestation.unknownCount).toBe(0);
        expect(realVerify.result.attestation.networkMode).toBe('none');
        expect(realVerify.result.attestation.prodCredsPresent).toBe(false);
        expect(realVerify.result.proposal.status).toBe('EXPERIMENT');
        expect(realVerify.result.attestation.candidateArtifactRef).toBeTypeOf('string');
        expect(realVerify.result.attestation.candidateArtifactSha256).toMatch(/^[0-9a-f]{64}$/);
        const realStoredBytes = await deps.artifactStore!.readVerified(
          realVerify.result.attestation.candidateArtifactRef!,
          realVerify.result.attestation.candidateArtifactSha256!,
        );
        const realStoredBundle = JSON.parse(Buffer.from(realStoredBytes).toString('utf8')) as {
          readonly files: Record<string, string>;
        };
        expect(realStoredBundle.files[realScope]).toBe(realReceipt.sourceContent);

        // 2. Non-fixture scope with NO verifier-owned suite in selfRdSuitesDir -> MUST FAIL CLOSED (never synthesizes passes!)
        const missingProp = await createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b4-f011-prop-missing',
          findingId: missingFinding.findingId,
          title: 'Unverified scope missing external suite',
          baseRelease: 'head-commit',
          baselineHash: missingBaselineHash,
          scopeRef: missingSuiteScope,
          riskLevel: 'LOW',
          evidenceRefs: [`tech_debt:${tdMissing.result.techDebtId}`],
          targetMetrics: { targetP95Ms: 100 },
          costCapMicroUsd: microUsd(250_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'head-prev', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: impl.result.principalId,
        });
        const missingBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner: deps.stagingPatchRunner!, artifactStore: deps.artifactStore! },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'b4-f011-build-missing',
            proposalId: missingProp.result.proposalId,
            clientRequestKey: `ck-f011-missing-${randomUUID()}`,
          },
        );
        expect(missingBuild.result.blocked).toBe(false);
        const missingReceipt = missingBuild.result.buildReceipt!;

        const missingErr = await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier: deps.stagingCiVerifier!, artifactStore: deps.artifactStore! },
            {
              companyId: seeded.companyId,
              actorPrincipalId: verifier.result.principalId,
              idempotencyKey: 'b4-f011-verify-missing',
              proposalId: missingProp.result.proposalId,
              unifiedDiff: missingReceipt.unifiedDiff,
              sourceDigest: missingReceipt.sourceDigest,
              dependenciesLockDigest: missingReceipt.dependenciesLockDigest,
              sandboxImageDigest: missingReceipt.sandboxImageDigest,
              rdCostMicroUsd: missingReceipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(5_000n),
            },
          ),
          'VALIDATION_ERROR',
        );
        expect(missingErr.message).toMatch(/No authoritative baseline or verifier-owned regression suite/);

        const missingAtts = await listBuildAttestations(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifier.result.principalId,
          proposalId: missingProp.result.proposalId,
        });
        expect(missingAtts.result).toHaveLength(0);
      });

      expect(await listManagedContainersByPrefix('opc-sbx-')).toBe(beforeContainers);
    } finally {
      await rm(tempWorkDir, { recursive: true, force: true });
      await rm(selfRdSuitesDir, { recursive: true, force: true });
    }
  }, 90_000);
});
