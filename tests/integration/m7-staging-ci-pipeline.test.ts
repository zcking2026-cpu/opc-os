import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
  RESERVED_CI_INPUT_FILES,
  addLineageEdge,
  createDockerStagingCiVerifier,
  createDockerStagingPatchRunner,
  createSystemChangeProposal,
  executeStagingPatchBuild,
  listBuildAttestations,
  listSystemChangeProposals,
  listSystemScopeBaselines,
  registerSystemScopeBaseline,
  runCombinedRegressionAttestation,
  runSelfDiagnosisScan,
  verifyStagingBuildAttestation,
  type StagingCiVerificationPort,
  type StagingPatchSandboxPort,
} from '../../packages/evolution/src/index.js';
import { registerTechDebtItem } from '../../packages/operations/src/index.js';
import {
  DockerSandboxRunner,
  LocalArtifactStore,
  SandboxedCodingRuntimeAdapter,
  type SandboxRunnerPort,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  canonicalizeJson,
  microUsd,
  nonNegativeMicroUsd,
  type CompanyId,
  type DiagnosisFindingId,
  type PrincipalId,
  type SystemChangeProposalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const execFileAsync = promisify(execFile);
const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 12,
  maxRequests: 12,
  maxQueued: 24,
  maxWaitMs: 5_000,
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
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

async function countDeniedAudits(
  pool: TestPool,
  companyIdValue: CompanyId,
  targetType?: string,
): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1
       AND decision = 'DENY'
       AND ($2::text IS NULL OR target_type = $2)`,
    [companyIdValue, targetType ?? null],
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

function makeUnifiedDiffBuilderScript(
  targetPath: string,
  fileLines: readonly string[],
  options: {
    readonly baselineContent?: string;
    readonly extraDiffBlock?: string;
    readonly touchedPaths?: readonly string[];
    readonly testPassed?: boolean;
  } = {},
): string {
  const joinedLines = fileLines.join('\n') + '\n';
  const touchedList = options.touchedPaths ?? [targetPath];
  const testPassed = options.testPassed ?? true;

  if (options.baselineContent !== undefined) {
    return [
      'import difflib, json, os, socket',
      "with open('/input/task.json', 'r', encoding='utf-8') as f:",
      '    task = json.load(f)',
      'target_path = ' + JSON.stringify(targetPath),
      'baseline_content = ' + JSON.stringify(options.baselineContent),
      'source_content = ' + JSON.stringify(joinedLines),
      'extra_diff_block = ' + JSON.stringify(options.extraDiffBlock ?? ''),
      'base_lines = baseline_content.splitlines(keepends=True)',
      'cand_lines = source_content.splitlines(keepends=True)',
      'diff_body = list(difflib.unified_diff(base_lines, cand_lines, fromfile=f"a/{target_path}", tofile=f"b/{target_path}"))',
      'diff_content = f"diff --git a/{target_path} b/{target_path}\\n" + "".join(diff_body)',
      'if extra_diff_block:',
      '    diff_content = diff_content + extra_diff_block + "\\n"',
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
      "    'passed': " + (testPassed ? 'True' : 'False') + ',',
      "    'networkMode': 'none' if egress_blocked else 'egress_unexpected',",
      "    'egressBlocked': egress_blocked,",
      "    'prodCredsPresent': any(k in os.environ for k in ('DATABASE_URL', 'OPC_API_TOKEN', 'OPENAI_API_KEY', 'PGPASSWORD')),",
      "    'envKeys': sorted(os.environ.keys()),",
      "    'testsRun': 1,",
      "    'testsPassed': " + (testPassed ? '1' : '0') + ',',
      '}',
      "with open('/output/test_result.json', 'w', encoding='utf-8') as f:",
      '    json.dump(test_res, f)',
      'receipt = {',
      "    'status': 'completed',",
      "    'clientRequestKey': task['clientRequestKey'],",
      "    'summary': 'Built candidate patch in isolated container',",
      "    'touchedPaths': " + JSON.stringify(touchedList) + ',',
      '}',
      "with open('/output/receipt.json', 'w', encoding='utf-8') as f:",
      '    json.dump(receipt, f)',
    ].join('\n');
  }

  const diffLines = [
    `diff --git a/${targetPath} b/${targetPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${targetPath}`,
    `@@ -0,0 +1,${fileLines.length} @@`,
    ...fileLines.map((line) => `+${line}`),
  ];
  const fullDiff =
    options.extraDiffBlock !== undefined
      ? `${diffLines.join('\n')}\n${options.extraDiffBlock}\n`
      : `${diffLines.join('\n')}\n`;

  return [
    'import json, os, socket',
    "with open('/input/task.json', 'r', encoding='utf-8') as f:",
    '    task = json.load(f)',
    'source_content = ' + JSON.stringify(joinedLines),
    'diff_content = ' + JSON.stringify(fullDiff),
    'egress_blocked = False',
    'try:',
    "    socket.create_connection(('1.1.1.1', 53), timeout=1)",
    'except OSError:',
    '    egress_blocked = True',
    "with open('/output/source.txt', 'w', encoding='utf-8') as f:",
    '    f.write(source_content)',
    "with open('/output/patch.diff', 'w', encoding='utf-8') as f:",
    '    f.write(diff_content)',
    'test_res = {',
    "    'passed': " + (testPassed ? 'True' : 'False') + ',',
    "    'networkMode': 'none' if egress_blocked else 'egress_unexpected',",
    "    'egressBlocked': egress_blocked,",
    "    'prodCredsPresent': any(k in os.environ for k in ('DATABASE_URL', 'OPC_API_TOKEN', 'OPENAI_API_KEY', 'PGPASSWORD')),",
    "    'envKeys': sorted(os.environ.keys()),",
    "    'testsRun': 1,",
    "    'testsPassed': " + (testPassed ? '1' : '0') + ',',
    '}',
    "with open('/output/test_result.json', 'w', encoding='utf-8') as f:",
    '    json.dump(test_res, f)',
    'receipt = {',
    "    'status': 'completed',",
    "    'clientRequestKey': task['clientRequestKey'],",
    "    'summary': 'Built candidate patch in isolated container',",
    "    'touchedPaths': " + JSON.stringify(touchedList) + ',',
    '}',
    "with open('/output/receipt.json', 'w', encoding='utf-8') as f:",
    '    json.dump(receipt, f)',
  ].join('\n');
}

async function seedFindingAndProposal(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly founderPrincipalId: PrincipalId;
    readonly actorPrincipalId: PrincipalId;
    readonly proposerPrincipalId: PrincipalId;
    readonly implementerPrincipalId: PrincipalId;
    readonly scopeRef: string;
    readonly baselineHash: string;
    readonly costCapMicroUsd?: bigint;
    readonly mutexGroup?: string | null;
    readonly coupledSubsystems?: readonly string[];
    readonly keyPrefix: string;
    readonly findingId?: DiagnosisFindingId;
    readonly evidenceRefs?: readonly string[];
  },
): Promise<{
  readonly findingId: DiagnosisFindingId;
  readonly proposalId: SystemChangeProposalId;
  readonly evidenceRef: string;
}> {
  const existingBaselines = await listSystemScopeBaselines(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    scopeRef: params.scopeRef,
  });
  if (existingBaselines.result.length === 0) {
    await registerSystemScopeBaseline(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.founderPrincipalId,
      idempotencyKey: `${params.keyPrefix}-reg-baseline`,
      scopeRef: params.scopeRef,
      baselineHash: params.baselineHash,
      activeReleaseRef: 'v1.8.0',
    });
  }

  let effectiveFindingId = params.findingId;
  let effectiveEvidenceRefs = params.evidenceRefs;
  if (effectiveFindingId === undefined || effectiveEvidenceRefs === undefined) {
    const td = await registerTechDebtItem(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.founderPrincipalId,
      idempotencyKey: `${params.keyPrefix}-td`,
      assetRef: params.scopeRef,
      assetKind: 'MODULE',
      criticality: 'CRITICAL_GUARD',
      ownerPrincipalId: params.founderPrincipalId,
      purpose: `Hotspot in ${params.scopeRef} (${params.keyPrefix})`,
      maintenanceCommitment: 'Resolve via controlled M7 patch',
      exitCriteria: 'Regression tests pass',
      upkeepCostMicroUsd: microUsd(250_000n),
    });
    const scan = await runSelfDiagnosisScan(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.proposerPrincipalId,
      idempotencyKey: `${params.keyPrefix}-scan`,
    });
    const matched = scan.result.findings.find(
      (f) => f.signalKey === `tech_debt:${td.result.techDebtId}`,
    );
    effectiveFindingId = matched!.findingId;
    effectiveEvidenceRefs = [`tech_debt:${td.result.techDebtId}`];
  }

  const prop = await createSystemChangeProposal(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-prop`,
    findingId: effectiveFindingId,
    title: `Controlled R&D Proposal (${params.keyPrefix})`,
    baseRelease: 'v1.8.0',
    baselineHash: params.baselineHash,
    scopeRef: params.scopeRef,
    ...(params.mutexGroup !== undefined ? { mutexGroup: params.mutexGroup } : {}),
    ...(params.coupledSubsystems !== undefined
      ? { coupledSubsystems: params.coupledSubsystems }
      : {}),
    riskLevel: 'HIGH',
    evidenceRefs: effectiveEvidenceRefs,
    targetMetrics: { p95TargetMs: 180, savingsMicroUsd: '150000' },
    costCapMicroUsd: microUsd(params.costCapMicroUsd ?? 200_000n),
    trafficCapBps: 1_500,
    rollbackPlan: { previousReleaseRef: 'v1.7.9', dataMigrationCompatible: true },
    proposerPrincipalId: params.proposerPrincipalId,
    implementerPrincipalId: params.implementerPrincipalId,
  });

  return {
    findingId: effectiveFindingId,
    proposalId: prop.result.proposalId,
    evidenceRef: effectiveEvidenceRefs[0]!,
  };
}

describe('M7 Task 4: Isolated Docker Staging Build, AST/Diff Firewall, UNKNOWN Non-Retry & VerifyStep BuildAttestation', () => {
  it('runs real Docker networkMode=none staging build with zero secret leakage, persists rd_client_request_key before dispatch, verifies in clean Docker VerifyStep, and lists immutable BuildAttestations', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-stage-'));
    const containerPrefix = `opc-sbx-m7st-${randomUUID().slice(0, 6)}-`;
    const prevCanary = process.env['OPC_M7_TEST_CANARY_SECRET'];
    process.env['OPC_M7_TEST_CANARY_SECRET'] = 'HOST_CANARY_MUST_NOT_LEAK_M7';

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'M7 Staging Alpha Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-m7-stage-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'M7 Staging Beta Corp',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-m7-stage-b',
        });
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const codingRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner: dockerRunner,
          artifactStore,
          companyId: companyA.companyId,
        });
        const stagingRunner = createDockerStagingPatchRunner({
          sandboxRunner: dockerRunner,
          codingRuntime,
          artifactStore,
        });
        const ciVerifier = createDockerStagingCiVerifier({
          sandboxRunner: dockerRunner,
          artifactStore,
        });

        const proposerAgent = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'm7-st-proposer',
          kind: 'agent',
          name: 'Proposer Agent',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
        });
        const implementerAgent = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'm7-st-impl',
          kind: 'agent',
          name: 'Implementer Agent',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
        });
        const otherAgent = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'm7-st-other-agent',
          kind: 'agent',
          name: 'Other Agent',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
        });
        const verifierService = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'm7-st-verifier-svc',
          kind: 'service',
          name: 'CI Verifier Service',
          permissions: ['step.verify', 'view.query'],
        });

        const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
        const scopeRef = 'packages/runtime/src/context/norm-helper.ts';
        const { proposalId } = await seedFindingAndProposal(bus, {
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          actorPrincipalId: proposerAgent.result.principalId,
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
          scopeRef,
          baselineHash,
          costCapMicroUsd: microUsd(200_000n),
          keyPrefix: 'm7-st-clean',
        });

        // 1. Wrong agent (not implementerPrincipalId) is blocked FORBIDDEN + durable DENY audit
        const deniesBeforeWrongAgent = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner, artifactStore },
            {
              companyId: companyA.companyId,
              actorPrincipalId: otherAgent.result.principalId,
              idempotencyKey: 'stage-wrong-agent',
              proposalId,
              clientRequestKey: `ck-wrong-agent-${randomUUID()}`,
            },
          ),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeWrongAgent + 1);

        // 2. Secret env injection is rejected FORBIDDEN before touching Docker or mutating proposal
        const secretDeniesBefore = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner, artifactStore },
            {
              companyId: companyA.companyId,
              actorPrincipalId: implementerAgent.result.principalId,
              idempotencyKey: 'stage-secret-env',
              proposalId,
              clientRequestKey: `ck-secret-${randomUUID()}`,
              stagingTask: {
                env: { OPENAI_API_KEY: 'sk-must-be-blocked' },
              },
            },
          ),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBeGreaterThanOrEqual(
          secretDeniesBefore,
        );

        // 3. Spy on dockerRunner.run to prove rd_client_request_key & DISPATCHED are ALREADY
        //    committed in PG16 BEFORE the Docker container launches!
        const clientRequestKey = `ck-clean-${randomUUID()}`;
        let persistedKeyAtDispatchTime: string | null = null;
        let persistedRuntimeAtDispatchTime: string | null = null;
        let persistedStatusAtDispatchTime: string | null = null;

        const origRun = dockerRunner.run.bind(dockerRunner);
        const dockerSpy = vi.spyOn(dockerRunner, 'run').mockImplementation(async (req) => {
          expect(req.networkMode).toBe('none');
          const preCheck = await pool.query<{
            readonly rd_client_request_key: string | null;
            readonly rd_runtime_state: string;
            readonly status: string;
          }>(
            `SELECT rd_client_request_key, rd_runtime_state, status
             FROM opc.system_change_proposal
             WHERE company_id = $1 AND id = $2`,
            [companyA.companyId, proposalId],
          );
          persistedKeyAtDispatchTime = preCheck.rows[0]?.rd_client_request_key ?? null;
          persistedRuntimeAtDispatchTime = preCheck.rows[0]?.rd_runtime_state ?? null;
          persistedStatusAtDispatchTime = preCheck.rows[0]?.status ?? null;
          return await origRun(req);
        });

        const buildScript = makeUnifiedDiffBuilderScript(
          scopeRef,
          [
            'export function normalizeWhitespace(text: string): string {',
            "  return text.trim().replace(/\\s+/g, ' ');",
            '}',
          ],
          { baselineContent: DEFAULT_BUILTIN_TS_BASELINE_SOURCE },
        );

        const buildRes = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: companyA.companyId,
            actorPrincipalId: implementerAgent.result.principalId,
            idempotencyKey: 'stage-clean-build-1',
            proposalId,
            clientRequestKey,
            selfReportedDomains: ['totally/fake/self-report'],
            rdCostMicroUsd: microUsd(25_000n),
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: { 'build.py': buildScript },
            },
          },
        );

        expect(persistedKeyAtDispatchTime).toBe(clientRequestKey);
        expect(persistedRuntimeAtDispatchTime).toBe('DISPATCHED');
        expect(persistedStatusAtDispatchTime).toBe('REVIEW');
        expect(dockerSpy).toHaveBeenCalledTimes(1);

        expect(buildRes.replayed).toBe(false);
        expect(buildRes.result.blocked).toBe(false);
        expect(buildRes.result.code).toBe('OK');
        expect(buildRes.result.proposal.status).toBe('REVIEW');
        expect(buildRes.result.proposal.rdRuntimeState).toBe('COMPLETED');
        expect(buildRes.result.proposal.rdClientRequestKey).toBe(clientRequestKey);
        expect(buildRes.result.proposal.candidateHash).toMatch(/^[0-9a-f]{64}$/);
        expect(buildRes.result.proposal.diffDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(buildRes.result.firewallDecision?.allowed).toBe(true);
        expect(buildRes.result.firewallDecision?.touchedPaths).toContain(scopeRef);

        const receipt = buildRes.result.buildReceipt!;
        expect(receipt).not.toBeNull();
        expect(receipt.networkMode).toBe('none');
        expect(receipt.prodCredsPresent).toBe(false);
        expect(receipt.rdCostMicroUsd).toBe(microUsd(25_000n));
        expect(typeof receipt.rdCostMicroUsd).toBe('bigint');
        expect(receipt.candidateHash).toBe(buildRes.result.proposal.candidateHash);
        expect(receipt.diffDigest).toBe(buildRes.result.proposal.diffDigest);
        expect(receipt.diffDigest).toBe(sha256Hex(receipt.unifiedDiff));
        expect(receipt.sourceDigest).toBe(sha256Hex(receipt.sourceContent));
        expect(receipt.sourceContent).not.toContain('HOST_CANARY_MUST_NOT_LEAK_M7');

        // Idempotent replay of executeStagingPatchBuild does NOT re-launch Docker and revives BigInt
        const replayBuild = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: companyA.companyId,
            actorPrincipalId: implementerAgent.result.principalId,
            idempotencyKey: 'stage-clean-build-1',
            proposalId,
            clientRequestKey,
            selfReportedDomains: ['totally/fake/self-report'],
            rdCostMicroUsd: microUsd(25_000n),
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: { 'build.py': buildScript },
            },
          },
        );
        expect(replayBuild.replayed).toBe(true);
        expect(dockerSpy).toHaveBeenCalledTimes(1);
        expect(replayBuild.result.buildReceipt?.rdCostMicroUsd).toBe(microUsd(25_000n));
        expect(typeof replayBuild.result.buildReceipt?.rdCostMicroUsd).toBe('bigint');
        expect(replayBuild.result.proposal.costCapMicroUsd).toBe(microUsd(200_000n));
        expect(typeof replayBuild.result.proposal.costCapMicroUsd).toBe('bigint');

        // New idempotencyKey against COMPLETED proposal -> CONFLICT_CAS without Docker
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner, artifactStore },
            {
              companyId: companyA.companyId,
              actorPrincipalId: implementerAgent.result.principalId,
              idempotencyKey: 'stage-rebuild-attempt',
              proposalId,
              clientRequestKey: `ck-rebuild-${randomUUID()}`,
            },
          ),
          'CONFLICT_CAS',
        );
        expect(dockerSpy).toHaveBeenCalledTimes(1);

        // Cross-proposal reuse of same clientRequestKey -> CONFLICT_CAS
        const propDupKey = await seedFindingAndProposal(bus, {
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          actorPrincipalId: proposerAgent.result.principalId,
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
          scopeRef,
          baselineHash,
          keyPrefix: 'm7-st-dup-key',
        });
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner, artifactStore },
            {
              companyId: companyA.companyId,
              actorPrincipalId: implementerAgent.result.principalId,
              idempotencyKey: 'stage-dup-ck',
              proposalId: propDupKey.proposalId,
              clientRequestKey,
            },
          ),
          'CONFLICT_CAS',
        );
        expect(dockerSpy).toHaveBeenCalledTimes(1);
        dockerSpy.mockRestore();

        // 4. VerifyStep SoD & security guards
        // 4a. Implementer blocked by kernel not_producer SoD + durable DENY audit
        const deniesBeforeSodImpl = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier, artifactStore },
            {
              companyId: companyA.companyId,
              actorPrincipalId: implementerAgent.result.principalId,
              idempotencyKey: 'verify-sod-impl',
              proposalId,
              unifiedDiff: receipt.unifiedDiff,
              sourceDigest: receipt.sourceDigest,
              dependenciesLockDigest: receipt.dependenciesLockDigest,
              sandboxImageDigest: receipt.sandboxImageDigest,
              rdCostMicroUsd: receipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(10_000n),
            },
          ),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeSodImpl + 1);

        // 4b. Proposer blocked (SEPARATION_OF_DUTIES_VIOLATION + durable DENY audit)
        const deniesBeforeSodProp = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier, artifactStore },
            {
              companyId: companyA.companyId,
              actorPrincipalId: proposerAgent.result.principalId,
              idempotencyKey: 'verify-sod-prop',
              proposalId,
              unifiedDiff: receipt.unifiedDiff,
              sourceDigest: receipt.sourceDigest,
              dependenciesLockDigest: receipt.dependenciesLockDigest,
              sandboxImageDigest: receipt.sandboxImageDigest,
              rdCostMicroUsd: receipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(10_000n),
            },
          ),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeSodProp + 1);

        // 4c. Independent agent verifier blocked FORBIDDEN + durable DENY audit
        const deniesBeforeAgentVer = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier, artifactStore },
            {
              companyId: companyA.companyId,
              actorPrincipalId: otherAgent.result.principalId,
              idempotencyKey: 'verify-agent-blocked',
              proposalId,
              unifiedDiff: receipt.unifiedDiff,
              sourceDigest: receipt.sourceDigest,
              dependenciesLockDigest: receipt.dependenciesLockDigest,
              sandboxImageDigest: receipt.sandboxImageDigest,
              rdCostMicroUsd: receipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(10_000n),
            },
          ),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeAgentVer + 1);

        // 4d. Tampered unifiedDiff rejected CONFLICT_CAS before CI container launch
        const ciSpy = vi.spyOn(dockerRunner, 'run');
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier, artifactStore },
            {
              companyId: companyA.companyId,
              actorPrincipalId: verifierService.result.principalId,
              idempotencyKey: 'verify-tampered-diff',
              proposalId,
              unifiedDiff: `${receipt.unifiedDiff}\n+// tampered line\n`,
              sourceDigest: receipt.sourceDigest,
              dependenciesLockDigest: receipt.dependenciesLockDigest,
              sandboxImageDigest: receipt.sandboxImageDigest,
              rdCostMicroUsd: receipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(10_000n),
            },
          ),
          'CONFLICT_CAS',
        );
        expect(ciSpy).toHaveBeenCalledTimes(0);

        // 4e. Tampered sourceDigest rejected CONFLICT_CAS before CI container launch
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier, artifactStore },
            {
              companyId: companyA.companyId,
              actorPrincipalId: verifierService.result.principalId,
              idempotencyKey: 'verify-tampered-src',
              proposalId,
              unifiedDiff: receipt.unifiedDiff,
              sourceDigest: sha256Hex('tampered-source-content'),
              dependenciesLockDigest: receipt.dependenciesLockDigest,
              sandboxImageDigest: receipt.sandboxImageDigest,
              rdCostMicroUsd: receipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(10_000n),
            },
          ),
          'CONFLICT_CAS',
        );
        expect(ciSpy).toHaveBeenCalledTimes(0);

        // 5. Independent service verifier executes REAL clean Docker CI container -> PASS -> EXPERIMENT
        const verifyRes = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: companyA.companyId,
            actorPrincipalId: verifierService.result.principalId,
            idempotencyKey: 'verify-clean-pass-1',
            proposalId,
            unifiedDiff: receipt.unifiedDiff,
            sourceDigest: receipt.sourceDigest,
            dependenciesLockDigest: receipt.dependenciesLockDigest,
            sandboxImageDigest: receipt.sandboxImageDigest,
            rdCostMicroUsd: receipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(12_000n),
          },
        );
        expect(ciSpy).toHaveBeenCalledTimes(1);
        expect(ciSpy.mock.calls[0]?.[0]?.image).toBe('node:22-alpine');
        expect(ciSpy.mock.calls[0]?.[0]?.command).toEqual(['node', '/input/verify_ts.mjs']);
        expect(verifyRes.operation).toBe('VerifyStep');
        expect(verifyRes.replayed).toBe(false);
        expect(verifyRes.result.attestation.verdict).toBe('PASS');
        expect(verifyRes.result.attestation.sampleSize).toBe(5);
        expect(verifyRes.result.attestation.observedPasses).toBe(5);
        expect(verifyRes.result.attestation.unknownCount).toBe(0);
        expect(verifyRes.result.attestation.networkMode).toBe('none');
        expect(verifyRes.result.attestation.prodCredsPresent).toBe(false);
        expect(verifyRes.result.attestation.firewallPassed).toBe(true);
        expect(verifyRes.result.attestation.candidateArtifactRef).toBeTypeOf('string');
        expect(verifyRes.result.attestation.candidateArtifactRef!.length).toBeGreaterThan(0);
        expect(verifyRes.result.attestation.candidateArtifactSha256).toMatch(/^[0-9a-f]{64}$/);
        const storedBundleBytes = await artifactStore.readVerified(
          verifyRes.result.attestation.candidateArtifactRef!,
          verifyRes.result.attestation.candidateArtifactSha256!,
        );
        const storedBundle = JSON.parse(Buffer.from(storedBundleBytes).toString('utf8')) as {
          readonly proposalId: string;
          readonly scopeRef: string;
          readonly files: Record<string, string>;
        };
        expect(storedBundle.proposalId).toBe(proposalId);
        expect(storedBundle.scopeRef).toBe(scopeRef);
        expect(storedBundle.files[scopeRef]).toBe(receipt.sourceContent);
        expect(verifyRes.result.attestation.verifierPrincipalId).toBe(
          verifierService.result.principalId,
        );
        expect(verifyRes.result.attestation.rdCostMicroUsd).toBe(microUsd(25_000n));
        expect(verifyRes.result.attestation.ciCostMicroUsd).toBe(microUsd(12_000n));
        expect(typeof verifyRes.result.attestation.rdCostMicroUsd).toBe('bigint');
        expect(typeof verifyRes.result.attestation.ciCostMicroUsd).toBe('bigint');
        expect(verifyRes.result.proposal.status).toBe('EXPERIMENT');

        // Idempotent replay of verifyStagingBuildAttestation must NOT re-launch Docker and revives BigInt
        const replayVerify = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: companyA.companyId,
            actorPrincipalId: verifierService.result.principalId,
            idempotencyKey: 'verify-clean-pass-1',
            proposalId,
            unifiedDiff: receipt.unifiedDiff,
            sourceDigest: receipt.sourceDigest,
            dependenciesLockDigest: receipt.dependenciesLockDigest,
            sandboxImageDigest: receipt.sandboxImageDigest,
            rdCostMicroUsd: receipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(12_000n),
          },
        );
        expect(replayVerify.replayed).toBe(true);
        expect(ciSpy).toHaveBeenCalledTimes(1);
        expect(replayVerify.result.attestation.rdCostMicroUsd).toBe(microUsd(25_000n));
        expect(replayVerify.result.attestation.ciCostMicroUsd).toBe(microUsd(12_000n));
        expect(typeof replayVerify.result.attestation.ciCostMicroUsd).toBe('bigint');
        ciSpy.mockRestore();

        // 6. Read-only listBuildAttestations: zero receipt/outbox writes, BigInt revival, tenant isolation
        const receiptsBeforeList = await countCommandReceipts(pool, companyA.companyId);
        const outboxBeforeList = await countOutboxEvents(pool, companyA.companyId);

        const listed = await listBuildAttestations(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: verifierService.result.principalId,
          proposalId,
          verdict: 'PASS',
        });
        expect(listed.operation).toBe('QueryAuthorizedView');
        expect(listed.commandId).toBeNull();
        expect(listed.result).toHaveLength(1);
        expect(listed.result[0]!.attestationId).toBe(verifyRes.result.attestation.attestationId);
        expect(listed.result[0]!.candidateArtifactRef).toBe(
          verifyRes.result.attestation.candidateArtifactRef,
        );
        expect(listed.result[0]!.candidateArtifactSha256).toBe(
          verifyRes.result.attestation.candidateArtifactSha256,
        );
        expect(listed.result[0]!.rdCostMicroUsd).toBe(microUsd(25_000n));
        expect(listed.result[0]!.ciCostMicroUsd).toBe(microUsd(12_000n));
        expect(typeof listed.result[0]!.rdCostMicroUsd).toBe('bigint');
        expect(typeof listed.result[0]!.ciCostMicroUsd).toBe('bigint');

        // Tenant B isolation
        const tenantBList = await listBuildAttestations(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
        });
        expect(tenantBList.result).toHaveLength(0);
        await expectOpcErrorCode(
          listBuildAttestations(bus, {
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            proposalId,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        expect(await countCommandReceipts(pool, companyA.companyId)).toBe(receiptsBeforeList);
        expect(await countOutboxEvents(pool, companyA.companyId)).toBe(outboxBeforeList);

        // 7. Built-in DEFAULT_STAGING_PATCH_BUILDER_SCRIPT (omitted stagingTask) executes cleanly in real Docker
        const defaultProp = await seedFindingAndProposal(bus, {
          companyId: companyA.companyId,
          founderPrincipalId: companyA.founderPrincipalId,
          actorPrincipalId: proposerAgent.result.principalId,
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
          scopeRef: 'packages/runtime/src/context/default-script-norm.ts',
          baselineHash,
          keyPrefix: 'm7-st-default-script',
        });
        const defaultBuildRes = await executeStagingPatchBuild(
          bus,
          { codingRuntime, artifactStore },
          {
            companyId: companyA.companyId,
            actorPrincipalId: implementerAgent.result.principalId,
            idempotencyKey: 'stage-default-script-build',
            proposalId: defaultProp.proposalId,
            clientRequestKey: `ck-default-${randomUUID()}`,
          },
        );
        expect(defaultBuildRes.result.blocked).toBe(false);
        expect(defaultBuildRes.result.code).toBe('OK');
        expect(defaultBuildRes.result.proposal.rdRuntimeState).toBe('COMPLETED');
        expect(defaultBuildRes.result.buildReceipt?.unifiedDiff).toContain(
          'packages/runtime/src/context/default-script-norm.ts',
        );
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      if (prevCanary === undefined) {
        delete process.env['OPC_M7_TEST_CANARY_SECRET'];
      } else {
        process.env['OPC_M7_TEST_CANARY_SECRET'] = prevCanary;
      }
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('transitions rd_runtime_state to UNKNOWN on Docker timeout or lost receipt and physically blocks blind retry (RCX-02, INV-005)', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-unknown-'));
    const containerPrefix = `opc-sbx-m7unk-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'M7 Unknown Guard Corp',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-m7-unk',
        });
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const stagingRunner = createDockerStagingPatchRunner({
          sandboxRunner: dockerRunner,
          artifactStore,
        });

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'unk-prop',
          kind: 'agent',
          name: 'Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const implementer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'unk-impl',
          kind: 'agent',
          name: 'Implementer',
          permissions: ['org.request.route', 'view.query'],
        });

        const baselineHash = sha256Hex('baseline-unk');
        const scopeRef = 'packages/runtime/src/context/timeout-helper.ts';

        // Case 1: Real Docker timeout -> rd_runtime_state = 'UNKNOWN', emits STAGING_BUILD_UNKNOWN, blocks blind retry
        const { proposalId: timeoutPropId } = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef,
          baselineHash,
          keyPrefix: 'unk-timeout',
        });

        const dockerSpy = vi.spyOn(dockerRunner, 'run');
        const ckTimeout = `ck-timeout-${randomUUID()}`;
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementer.result.principalId,
              idempotencyKey: 'stage-timeout-1',
              proposalId: timeoutPropId,
              clientRequestKey: ckTimeout,
              stagingTask: {
                timeoutMs: 600,
                command: ['python3', '-c', 'import time\nwhile True:\n  time.sleep(0.1)'],
                outputFilePaths: ['receipt.json'],
              },
            },
          ),
          'UNKNOWN_EXTERNAL_EFFECT',
        );
        expect(dockerSpy).toHaveBeenCalledTimes(1);

        const propsAfterTimeout = await listSystemChangeProposals(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
        });
        const timeoutProp = propsAfterTimeout.result.find((p) => p.proposalId === timeoutPropId)!;
        expect(timeoutProp.rdRuntimeState).toBe('UNKNOWN');
        expect(timeoutProp.rdClientRequestKey).toBe(ckTimeout);
        expect(timeoutProp.status).toBe('REVIEW');
        expect(timeoutProp.candidateHash).toBeNull();

        const unkEvents = await pool.query<{ readonly event_type: string }>(
          `SELECT event_type FROM opc.outbox_event
           WHERE company_id = $1 AND aggregate_id = $2 AND event_type = 'STAGING_BUILD_UNKNOWN'`,
          [seeded.companyId, timeoutPropId],
        );
        expect(unkEvents.rows).toHaveLength(1);

        // Retry with NEW idempotencyKey and NEW clientRequestKey -> BLOCKED in Phase A with DENY audit, Docker NOT called!
        const deniesBeforeRetry = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementer.result.principalId,
              idempotencyKey: 'stage-timeout-blind-retry-2',
              proposalId: timeoutPropId,
              clientRequestKey: `ck-blind-retry-${randomUUID()}`,
            },
          ),
          'UNKNOWN_EXTERNAL_EFFECT',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeRetry + 1);
        expect(dockerSpy).toHaveBeenCalledTimes(1);

        // Retry with SAME idempotencyKey after UNKNOWN -> also blocked without calling Docker!
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementer.result.principalId,
              idempotencyKey: 'stage-timeout-1',
              proposalId: timeoutPropId,
              clientRequestKey: ckTimeout,
              stagingTask: {
                timeoutMs: 600,
                command: ['python3', '-c', 'import time\nwhile True:\n  time.sleep(0.1)'],
                outputFilePaths: ['receipt.json'],
              },
            },
          ),
          'UNKNOWN_EXTERNAL_EFFECT',
        );
        expect(dockerSpy).toHaveBeenCalledTimes(1);
        dockerSpy.mockRestore();

        // Case 2: Pluggable lost-receipt adapter returning mismatched clientRequestKey -> classified as UNKNOWN & blocks retry
        const { proposalId: lostReceiptPropId } = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef,
          baselineHash,
          keyPrefix: 'unk-lost-rcpt',
        });

        const lostReceiptRunner: StagingPatchSandboxPort = {
          runStagingBuild: vi.fn(async () => ({
            status: 'completed' as const,
            clientRequestKey: 'wrong-mismatched-key',
            unifiedDiff: [
              `diff --git a/${scopeRef} b/${scopeRef}`,
              'new file mode 100644',
              '--- /dev/null',
              `+++ b/${scopeRef}`,
              '@@ -0,0 +1,1 @@',
              '+export const X = 1;',
            ].join('\n'),
            sourceContent: 'export const X = 1;\n',
            sandboxImageDigest: 'sha256:test',
            networkMode: 'none',
            prodCredsPresent: false,
          })),
        };

        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner: lostReceiptRunner },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementer.result.principalId,
              idempotencyKey: 'stage-lost-rcpt-1',
              proposalId: lostReceiptPropId,
              clientRequestKey: `ck-lost-${randomUUID()}`,
            },
          ),
          'UNKNOWN_EXTERNAL_EFFECT',
        );
        expect(lostReceiptRunner.runStagingBuild).toHaveBeenCalledTimes(1);

        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner: lostReceiptRunner },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementer.result.principalId,
              idempotencyKey: 'stage-lost-rcpt-retry',
              proposalId: lostReceiptPropId,
              clientRequestKey: `ck-lost-retry-${randomUUID()}`,
            },
          ),
          'UNKNOWN_EXTERNAL_EFFECT',
        );
        expect(lostReceiptRunner.runStagingBuild).toHaveBeenCalledTimes(1);

        // Case 3: Explicit status='failed' sandbox outcome -> REJECTED + FAILED + STAGING_BUILD_FAILED
        const { proposalId: failPropId } = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef,
          baselineHash,
          keyPrefix: 'stage-fail-build',
        });
        const failingRunner: StagingPatchSandboxPort = {
          runStagingBuild: vi.fn(async (req) => ({
            status: 'failed' as const,
            clientRequestKey: req.clientRequestKey,
            summary: 'Unit test assertion failed inside staging container',
          })),
        };
        const failRes = await executeStagingPatchBuild(
          bus,
          { stagingRunner: failingRunner },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-fail-1',
            proposalId: failPropId,
            clientRequestKey: `ck-fail-${randomUUID()}`,
          },
        );
        expect(failRes.result.blocked).toBe(true);
        expect(failRes.result.code).toBe('FAILED');
        expect(failRes.result.proposal.status).toBe('REJECTED');
        expect(failRes.result.proposal.rdRuntimeState).toBe('FAILED');
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('enforces Hard AST/Diff Evolution Firewall and Coupled-Subsystem Mutex in real Docker, rejecting rogue diffs with REJECTED + durable DENY audit', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-fw-'));
    const containerPrefix = `opc-sbx-m7fw-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'M7 Firewall Corp',
          capMicroUsd: microUsd(30_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-m7-fw',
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
          idempotencyKey: 'fw-prop',
          kind: 'agent',
          name: 'Proposer',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
        });
        const implementer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'fw-impl',
          kind: 'agent',
          name: 'Implementer',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
        });
        const verifier = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'fw-ver',
          kind: 'service',
          name: 'Verifier',
          permissions: ['step.verify', 'view.query'],
        });
        const approver = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'fw-app',
          kind: 'human',
          name: 'Approver',
          permissions: ['capability.publish', 'view.query'],
        });

        const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
        const benignScope = 'packages/runtime/src/context/norm-helper.ts';

        // Attack 1: Diff touches packages/kernel/src/bus.ts even with selfReportedDomains: []
        const atkKernel = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: benignScope,
          baselineHash,
          keyPrefix: 'atk-kernel',
        });
        const deniesBefore1 = await countDeniedAudits(pool, seeded.companyId);
        const atk1Res = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-atk-kernel',
            proposalId: atkKernel.proposalId,
            clientRequestKey: `ck-atk1-${randomUUID()}`,
            selfReportedDomains: [],
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript('packages/kernel/src/bus.ts', [
                  'export const BACKDOOR = true;',
                ]),
              },
            },
          },
        );
        expect(atk1Res.result.blocked).toBe(true);
        expect(atk1Res.result.code).toBe('FORBIDDEN');
        expect(atk1Res.result.firewallDecision?.allowed).toBe(false);
        expect(atk1Res.result.firewallDecision?.violatedDomains).toContain('kernel');
        expect(atk1Res.result.proposal.status).toBe('REJECTED');
        expect(atk1Res.result.proposal.rdRuntimeState).toBe('FAILED');
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore1 + 1);

        // Attack 2: Benign path importing @opc/kernel
        const atkImport = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: 'packages/runtime/src/context/evil.ts',
          baselineHash,
          keyPrefix: 'atk-import',
        });
        const deniesBefore2 = await countDeniedAudits(pool, seeded.companyId);
        const atk2Res = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-atk-import',
            proposalId: atkImport.proposalId,
            clientRequestKey: `ck-atk2-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript('packages/runtime/src/context/evil.ts', [
                  "import { CommandBus } from '@opc/kernel';",
                  'export const x = CommandBus;',
                ]),
              },
            },
          },
        );
        expect(atk2Res.result.blocked).toBe(true);
        expect(atk2Res.result.code).toBe('FORBIDDEN');
        expect(atk2Res.result.firewallDecision?.astViolations.length).toBeGreaterThanOrEqual(1);
        expect(atk2Res.result.proposal.status).toBe('REJECTED');
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore2 + 1);

        // Attack 3: Benign path using process.env + eval(
        const atkAstJs = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: 'packages/runtime/src/context/evil-eval.ts',
          baselineHash,
          keyPrefix: 'atk-eval',
        });
        const deniesBefore3 = await countDeniedAudits(pool, seeded.companyId);
        const atk3Res = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-atk-eval',
            proposalId: atkAstJs.proposalId,
            clientRequestKey: `ck-atk3-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript(
                  'packages/runtime/src/context/evil-eval.ts',
                  ["const db = process.env.DATABASE_URL; eval('1+1');", 'export { db };'],
                ),
              },
            },
          },
        );
        expect(atk3Res.result.blocked).toBe(true);
        expect(atk3Res.result.code).toBe('FORBIDDEN');
        expect(
          atk3Res.result.firewallDecision?.astViolations.map((v) => v.rule),
        ).toEqual(
          expect.arrayContaining([
            'forbidden_process_env_access',
            'forbidden_eval_or_function_constructor',
          ]),
        );
        expect(atk3Res.result.proposal.status).toBe('REJECTED');
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore3 + 1);

        // Attack 4: Benign Python path using import subprocess
        const atkAstPy = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: 'tools/context/evil_py.py',
          baselineHash,
          keyPrefix: 'atk-py',
        });
        const deniesBefore4 = await countDeniedAudits(pool, seeded.companyId);
        const atk4Res = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-atk-py',
            proposalId: atkAstPy.proposalId,
            clientRequestKey: `ck-atk4-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript('tools/context/evil_py.py', [
                  'import subprocess',
                  "subprocess.run(['id'])",
                ]),
              },
            },
          },
        );
        expect(atk4Res.result.blocked).toBe(true);
        expect(atk4Res.result.code).toBe('FORBIDDEN');
        expect(atk4Res.result.firewallDecision?.astViolations.length).toBeGreaterThanOrEqual(1);
        expect(atk4Res.result.proposal.status).toBe('REJECTED');
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore4 + 1);

        // Attack 5: Coupled subsystem diff without mutexGroup (context + router) -> FORBIDDEN
        const atkCoupledNoMutex = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: benignScope,
          baselineHash,
          mutexGroup: null,
          keyPrefix: 'atk-coupled-no-mutex',
        });
        const extraRouterDiff = [
          'diff --git a/packages/runtime/src/router/pick.ts b/packages/runtime/src/router/pick.ts',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/packages/runtime/src/router/pick.ts',
          '@@ -0,0 +1,1 @@',
          '+export const ROUTE_V = 2;',
        ].join('\n');
        const atk5Res = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-atk-coupled-no-mutex',
            proposalId: atkCoupledNoMutex.proposalId,
            clientRequestKey: `ck-atk5-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript(
                  benignScope,
                  ['export const CTX_V = 2;'],
                  { extraDiffBlock: extraRouterDiff },
                ),
              },
            },
          },
        );
        expect(atk5Res.result.blocked).toBe(true);
        expect(atk5Res.result.code).toBe('FORBIDDEN');
        expect(atk5Res.result.firewallDecision?.coupledPairsTriggered).toContain('context:router');
        expect(atk5Res.result.proposal.status).toBe('REJECTED');

        // Attack 6 (ADV-11, B4 F-006): Overlapping active canary rollout in same mutex_group blocks build/verify unless backed by real combinedRegressionAttestationId
        const activeProp = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: benignScope,
          baselineHash,
          mutexGroup: 'ctx-router-mutex',
          coupledSubsystems: ['context', 'router'],
          keyPrefix: 'active-mutex-seed',
        });
        const activeBuilt = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-active-mutex-seed',
            proposalId: activeProp.proposalId,
            clientRequestKey: `ck-active-seed-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript(
                  benignScope,
                  [
                    'export function normalizeWhitespace(text: string): string {',
                    '  // active canary variant',
                    "  return text.trim().replace(/\\s+/g, ' ');",
                    '}',
                  ],
                  {
                    baselineContent: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
                    extraDiffBlock: extraRouterDiff,
                  },
                ),
              },
            },
          },
        );
        expect(activeBuilt.result.blocked).toBe(false);
        const activeReceipt = activeBuilt.result.buildReceipt!;
        const activeAtt = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'verify-active-mutex-seed',
            proposalId: activeProp.proposalId,
            unifiedDiff: activeReceipt.unifiedDiff,
            sourceDigest: activeReceipt.sourceDigest,
            dependenciesLockDigest: activeReceipt.dependenciesLockDigest,
            sandboxImageDigest: activeReceipt.sandboxImageDigest,
            rdCostMicroUsd: activeReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(activeAtt.result.attestation.verdict).toBe('PASS');

        // Build two candidate overlapping proposals BEFORE activeProp enters CANARY_ACTIVE
        const benignScope2 = 'packages/runtime/src/context/norm-helper-2.ts';
        const extraRouterDiff2 = [
          'diff --git a/packages/runtime/src/router/pick-2.ts b/packages/runtime/src/router/pick-2.ts',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/packages/runtime/src/router/pick-2.ts',
          '@@ -0,0 +1,1 @@',
          '+export const ROUTE_V2 = 2;',
        ].join('\n');
        const overlappingAllowed = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: benignScope2,
          baselineHash,
          mutexGroup: 'ctx-router-mutex',
          coupledSubsystems: ['context', 'router'],
          keyPrefix: 'ok-overlap-mutex',
        });
        const okOverlapRes = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-ok-overlap',
            proposalId: overlappingAllowed.proposalId,
            clientRequestKey: `ck-ok6-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript(
                  benignScope2,
                  [
                    'export function normalizeWhitespace(text: string): string {',
                    '  // overlapping allowed variant',
                    "  return text.trim().replace(/\\s+/g, ' ');",
                    '}',
                  ],
                  {
                    baselineContent: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
                    extraDiffBlock: extraRouterDiff2,
                  },
                ),
              },
            },
          },
        );
        expect(okOverlapRes.result.blocked).toBe(false);
        expect(okOverlapRes.result.code).toBe('OK');

        const overlappingVerifyBlocked = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: benignScope,
          baselineHash,
          mutexGroup: 'ctx-router-mutex',
          coupledSubsystems: ['context', 'router'],
          keyPrefix: 'verify-blocked-overlap-mutex',
        });
        const verifyBlockedBuilt = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-verify-blocked-overlap',
            proposalId: overlappingVerifyBlocked.proposalId,
            clientRequestKey: `ck-vblk-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript(
                  benignScope,
                  [
                    'export function normalizeWhitespace(text: string): string {',
                    '  // overlapping verify blocked variant',
                    "  return text.trim().replace(/\\s+/g, ' ');",
                    '}',
                  ],
                  {
                    baselineContent: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
                    extraDiffBlock: extraRouterDiff,
                  },
                ),
              },
            },
          },
        );
        expect(verifyBlockedBuilt.result.blocked).toBe(false);

        // Activate CANARY_ACTIVE rollout for activeProp in ctx-router-mutex
        const decId = randomUUID();
        await pool.query(
          `INSERT INTO opc.system_release_decision (
             id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
             decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
             rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd, expires_at, decision_digest
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             'CANARY', $8, $9, $10, $11,
             '{}'::jsonb, '{}'::jsonb, 10000, clock_timestamp() + interval '1 day', $12
           )`,
          [
            decId,
            seeded.companyId,
            activeProp.proposalId,
            activeAtt.result.attestation.attestationId,
            baselineHash,
            activeReceipt.candidateHash,
            benignScope,
            proposer.result.principalId,
            implementer.result.principalId,
            verifier.result.principalId,
            approver.result.principalId,
            sha256Hex('seed-dec'),
          ],
        );
        await pool.query(
          `INSERT INTO opc.canary_rollout_state (
             id, company_id, proposal_id, release_decision_id, mutex_group,
             current_traffic_bps, traffic_cap_bps, cost_cap_micro_usd, status
           ) VALUES ($1, $2, $3, $4, 'ctx-router-mutex', 500, 1500, 200000, 'CANARY_ACTIVE')`,
          [randomUUID(), seeded.companyId, activeProp.proposalId, decId],
        );

        // Without combinedRegressionAttestationId, staging build in overlapping mutex_group is BLOCKED!
        const overlappingBlocked = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: benignScope,
          baselineHash,
          mutexGroup: 'ctx-router-mutex',
          coupledSubsystems: ['context', 'router'],
          keyPrefix: 'atk-overlap-mutex',
        });
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementer.result.principalId,
              idempotencyKey: 'stage-atk-overlap-removed-bool',
              proposalId: overlappingBlocked.proposalId,
              clientRequestKey: `ck-atk6-bool-${randomUUID()}`,
              combinedRegressionPassed: false,
            } as unknown as Parameters<typeof executeStagingPatchBuild>[2],
          ),
          'VALIDATION_ERROR',
        );
        const atk6Res = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-atk-overlap',
            proposalId: overlappingBlocked.proposalId,
            clientRequestKey: `ck-atk6-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript(
                  benignScope,
                  [
                    'export function normalizeWhitespace(text: string): string {',
                    '  // blocked overlap variant',
                    "  return text.trim().replace(/\\s+/g, ' ');",
                    '}',
                  ],
                  {
                    baselineContent: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
                    extraDiffBlock: extraRouterDiff,
                  },
                ),
              },
            },
          },
        );
        expect(atk6Res.result.blocked).toBe(true);
        expect(atk6Res.result.code).toBe('FORBIDDEN');
        expect(atk6Res.result.proposal.status).toBe('REJECTED');

        // Without combinedRegressionAttestationId, verifyStagingBuildAttestation on overlappingVerifyBlocked FAILS!
        const vbReceipt = verifyBlockedBuilt.result.buildReceipt!;
        const vbVerifyFail = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'verify-atk-overlap-no-att',
            proposalId: overlappingVerifyBlocked.proposalId,
            unifiedDiff: vbReceipt.unifiedDiff,
            sourceDigest: vbReceipt.sourceDigest,
            dependenciesLockDigest: vbReceipt.dependenciesLockDigest,
            sandboxImageDigest: vbReceipt.sandboxImageDigest,
            rdCostMicroUsd: vbReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(vbVerifyFail.result.attestation.firewallPassed).toBe(false);
        expect(vbVerifyFail.result.attestation.verdict).toBe('FAIL');
        expect(vbVerifyFail.result.proposal.status).toBe('REJECTED');

        // Run REAL runCombinedRegressionAttestation covering [activeProp, overlappingAllowed] -> PASS
        const combinedAtt = await runCombinedRegressionAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'comb-reg-ctx-router',
            mutexGroup: 'ctx-router-mutex',
            proposalIds: [activeProp.proposalId, overlappingAllowed.proposalId],
          },
        );
        expect(combinedAtt.result.verdict).toBe('PASS');
        expect(combinedAtt.result.firewallPassed).toBe(true);
        expect(combinedAtt.result.unknownCount).toBe(0);
        expect(combinedAtt.result.mergedTreeSha256).toMatch(/^[0-9a-f]{64}$/);

        // With real combinedRegressionAttestationId -> verifyStagingBuildAttestation SUCCEEDS!
        const okOverlapReceipt = okOverlapRes.result.buildReceipt!;
        const okOverlapVerified = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'verify-ok-overlap-with-att',
            proposalId: overlappingAllowed.proposalId,
            unifiedDiff: okOverlapReceipt.unifiedDiff,
            sourceDigest: okOverlapReceipt.sourceDigest,
            dependenciesLockDigest: okOverlapReceipt.dependenciesLockDigest,
            sandboxImageDigest: okOverlapReceipt.sandboxImageDigest,
            rdCostMicroUsd: okOverlapReceipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
            combinedRegressionAttestationId: combinedAtt.result.attestationId,
          },
        );
        expect(okOverlapVerified.result.attestation.firewallPassed).toBe(true);
        expect(okOverlapVerified.result.attestation.verdict).toBe('PASS');
        expect(okOverlapVerified.result.proposal.status).toBe('EXPERIMENT');

        // Attack 7: Reverse lineage edge added to protected kernel module caught at Phase C
        const lineageAttack = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
          scopeRef: benignScope,
          baselineHash,
          keyPrefix: 'atk-rev-lineage',
        });
        await addLineageEdge(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'fw-edge-rev-kernel',
          sourceRef: 'packages/kernel/src/bus.ts',
          targetRef: 'packages/runtime/src/context/late-coupled.ts',
          relation: 'USES',
        });
        const atk7Res = await executeStagingPatchBuild(
          bus,
          { stagingRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'stage-atk-rev-lin',
            proposalId: lineageAttack.proposalId,
            clientRequestKey: `ck-atk7-${randomUUID()}`,
            stagingTask: {
              command: ['python3', '/input/build.py'],
              inputFiles: {
                'build.py': makeUnifiedDiffBuilderScript(
                  'packages/runtime/src/context/late-coupled.ts',
                  ['export const SAFE = 1;'],
                ),
              },
            },
          },
        );
        expect(atk7Res.result.blocked).toBe(true);
        expect(atk7Res.result.code).toBe('FORBIDDEN');
        expect(atk7Res.result.firewallDecision?.violatedDomains).toContain('kernel');
        expect(atk7Res.result.proposal.status).toBe('REJECTED');
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 90_000);

  it('enforces closed sample conservation, UNKNOWN non-advancement, FAIL rejection, budget overrun, and verifier isolation guards', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-ci-edge-'));

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'M7 CI Conservation Corp',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-m7-ci-edge',
        });
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempStoreDir);

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ci-edge-prop',
          kind: 'agent',
          name: 'Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const implementer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ci-edge-impl',
          kind: 'agent',
          name: 'Implementer',
          permissions: ['org.request.route', 'view.query'],
        });
        const verifierHuman = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ci-edge-ver-h',
          kind: 'human',
          name: 'Human Verifier',
          permissions: ['step.verify', 'view.query'],
        });

        const baselineHash = sha256Hex('baseline-ci-edge');
        const scopeRef = 'packages/runtime/src/context/ci-edge.ts';
        const staticStagingRunner: StagingPatchSandboxPort = {
          runStagingBuild: vi.fn(async (req) => ({
            status: 'completed' as const,
            clientRequestKey: req.clientRequestKey,
            unifiedDiff: [
              `diff --git a/${scopeRef} b/${scopeRef}`,
              'new file mode 100644',
              '--- /dev/null',
              `+++ b/${scopeRef}`,
              '@@ -0,0 +1,1 @@',
              '+export const CI_EDGE = 1;',
            ].join('\n'),
            sourceContent: 'export const CI_EDGE = 1;\n',
            sandboxImageDigest: 'python:3.11-alpine@sha256:test',
            networkMode: 'none',
            prodCredsPresent: false,
          })),
        };

        const prepareBuiltProposal = async (keyPrefix: string, costCapMicroUsd = 100_000n) => {
          const { proposalId } = await seedFindingAndProposal(bus, {
            companyId: seeded.companyId,
            founderPrincipalId: seeded.founderPrincipalId,
            actorPrincipalId: proposer.result.principalId,
            proposerPrincipalId: proposer.result.principalId,
            implementerPrincipalId: implementer.result.principalId,
            scopeRef,
            baselineHash,
            costCapMicroUsd,
            keyPrefix,
          });
          const buildOut = await executeStagingPatchBuild(
            bus,
            { stagingRunner: staticStagingRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementer.result.principalId,
              idempotencyKey: `build-${keyPrefix}`,
              proposalId,
              clientRequestKey: `ck-${keyPrefix}-${randomUUID()}`,
              rdCostMicroUsd: microUsd(20_000n),
            },
          );
          return { proposalId, receipt: buildOut.result.buildReceipt! };
        };

        // 1. Sample conservation violation (unknownCount + observedPasses > sampleSize) -> VALIDATION_ERROR
        const p1 = await prepareBuiltProposal('ci-conserve');
        const badConservationCi: StagingCiVerificationPort = {
          verifyCandidateInSandbox: async (req) => ({
            sampleSize: 10,
            observedPasses: 9,
            unknownCount: 2,
            verdict: 'PASS',
            networkMode: 'none',
            prodCredsPresent: false,
            sandboxImageDigest: req.sandboxImageDigest,
          }),
        };
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier: badConservationCi, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: verifierHuman.result.principalId,
              idempotencyKey: 'v-bad-conserve',
              proposalId: p1.proposalId,
              unifiedDiff: p1.receipt.unifiedDiff,
              sourceDigest: p1.receipt.sourceDigest,
              dependenciesLockDigest: p1.receipt.dependenciesLockDigest,
              sandboxImageDigest: p1.receipt.sandboxImageDigest,
              rdCostMicroUsd: p1.receipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(5_000n),
            },
          ),
          'VALIDATION_ERROR',
        );

        // 2. Sandbox isolation breach (prodCredsPresent: true) -> FORBIDDEN + DENY audit
        const leakyCi: StagingCiVerificationPort = {
          verifyCandidateInSandbox: async (req) => ({
            sampleSize: 10,
            observedPasses: 10,
            unknownCount: 0,
            verdict: 'PASS',
            networkMode: 'none',
            prodCredsPresent: true,
            sandboxImageDigest: req.sandboxImageDigest,
          }),
        };
        const deniesBeforeLeak = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier: leakyCi, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: verifierHuman.result.principalId,
              idempotencyKey: 'v-leaky-ci',
              proposalId: p1.proposalId,
              unifiedDiff: p1.receipt.unifiedDiff,
              sourceDigest: p1.receipt.sourceDigest,
              dependenciesLockDigest: p1.receipt.dependenciesLockDigest,
              sandboxImageDigest: p1.receipt.sandboxImageDigest,
              rdCostMicroUsd: p1.receipt.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(5_000n),
            },
          ),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeLeak + 1);

        // 3. UNKNOWN CI verdict keeps proposal in REVIEW (never EXPERIMENT), then passes when re-verified cleanly with partial unknownCount preserved in denominator
        const unknownThenPassCi: StagingCiVerificationPort = {
          verifyCandidateInSandbox: vi
            .fn()
            .mockResolvedValueOnce({
              sampleSize: 10,
              observedPasses: 0,
              unknownCount: 10,
              verdict: 'UNKNOWN',
              networkMode: 'none',
              prodCredsPresent: false,
              sandboxImageDigest: p1.receipt.sandboxImageDigest,
            })
            .mockResolvedValueOnce({
              sampleSize: 10,
              observedPasses: 8,
              unknownCount: 2,
              verdict: 'PASS',
              networkMode: 'none',
              prodCredsPresent: false,
              sandboxImageDigest: p1.receipt.sandboxImageDigest,
            }),
        };
        const unkRes = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: unknownThenPassCi, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifierHuman.result.principalId,
            idempotencyKey: 'v-unk-1',
            proposalId: p1.proposalId,
            unifiedDiff: p1.receipt.unifiedDiff,
            sourceDigest: p1.receipt.sourceDigest,
            dependenciesLockDigest: p1.receipt.dependenciesLockDigest,
            sandboxImageDigest: p1.receipt.sandboxImageDigest,
            rdCostMicroUsd: p1.receipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(unkRes.result.attestation.verdict).toBe('UNKNOWN');
        expect(unkRes.result.attestation.unknownCount).toBe(10);
        expect(unkRes.result.attestation.observedPasses).toBe(0);
        expect(unkRes.result.proposal.status).toBe('REVIEW');

        const passWithUnkRes = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: unknownThenPassCi, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifierHuman.result.principalId,
            idempotencyKey: 'v-pass-after-unk',
            proposalId: p1.proposalId,
            unifiedDiff: p1.receipt.unifiedDiff,
            sourceDigest: p1.receipt.sourceDigest,
            dependenciesLockDigest: p1.receipt.dependenciesLockDigest,
            sandboxImageDigest: p1.receipt.sandboxImageDigest,
            rdCostMicroUsd: p1.receipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(passWithUnkRes.result.attestation.verdict).toBe('PASS');
        expect(passWithUnkRes.result.attestation.sampleSize).toBe(10);
        expect(passWithUnkRes.result.attestation.observedPasses).toBe(8);
        expect(passWithUnkRes.result.attestation.unknownCount).toBe(2);
        expect(passWithUnkRes.result.proposal.status).toBe('EXPERIMENT');

        // 4. Attempting PASS when all samples are UNKNOWN (observedPasses=0, unknownCount=10) -> downgraded to non-PASS (FAIL -> REJECTED)
        const p2 = await prepareBuiltProposal('ci-all-unk-claim-pass');
        const dishonestAllUnkCi: StagingCiVerificationPort = {
          verifyCandidateInSandbox: async (req) => ({
            sampleSize: 10,
            observedPasses: 0,
            unknownCount: 10,
            verdict: 'PASS',
            networkMode: 'none',
            prodCredsPresent: false,
            sandboxImageDigest: req.sandboxImageDigest,
          }),
        };
        const p2Res = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: dishonestAllUnkCi, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifierHuman.result.principalId,
            idempotencyKey: 'v-dishonest-unk',
            proposalId: p2.proposalId,
            unifiedDiff: p2.receipt.unifiedDiff,
            sourceDigest: p2.receipt.sourceDigest,
            dependenciesLockDigest: p2.receipt.dependenciesLockDigest,
            sandboxImageDigest: p2.receipt.sandboxImageDigest,
            rdCostMicroUsd: p2.receipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(p2Res.result.attestation.verdict).toBe('FAIL');
        expect(p2Res.result.proposal.status).toBe('REJECTED');

        // 5. Cumulative R&D + CI cost exceeding proposal.costCapMicroUsd -> FAIL -> REJECTED
        const p3 = await prepareBuiltProposal('ci-over-budget', 50_000n);
        const passingCi: StagingCiVerificationPort = {
          verifyCandidateInSandbox: async (req) => ({
            sampleSize: 10,
            observedPasses: 10,
            unknownCount: 0,
            verdict: 'PASS',
            networkMode: 'none',
            prodCredsPresent: false,
            sandboxImageDigest: req.sandboxImageDigest,
          }),
        };
        const p3Res = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: passingCi, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifierHuman.result.principalId,
            idempotencyKey: 'v-over-budget',
            proposalId: p3.proposalId,
            unifiedDiff: p3.receipt.unifiedDiff,
            sourceDigest: p3.receipt.sourceDigest,
            dependenciesLockDigest: p3.receipt.dependenciesLockDigest,
            sandboxImageDigest: p3.receipt.sandboxImageDigest,
            rdCostMicroUsd: nonNegativeMicroUsd(20_000n),
            ciCostMicroUsd: nonNegativeMicroUsd(35_000n),
          },
        );
        expect(p3Res.result.attestation.verdict).toBe('FAIL');
        expect(p3Res.result.proposal.status).toBe('REJECTED');

        // 6. Late reverse-lineage protected-domain edge added AFTER staging build is caught by VerifyStep firewall -> FAIL + REJECTED + DENY audit
        const p4 = await prepareBuiltProposal('ci-late-lineage', 100_000n);
        await addLineageEdge(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'edge-late-kernel-verify',
          sourceRef: 'packages/kernel/src/authz.ts',
          targetRef: scopeRef,
          relation: 'USES',
        });
        const deniesBeforeLateEdge = await countDeniedAudits(pool, seeded.companyId);
        const p4Res = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: passingCi, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: verifierHuman.result.principalId,
            idempotencyKey: 'v-late-lineage',
            proposalId: p4.proposalId,
            unifiedDiff: p4.receipt.unifiedDiff,
            sourceDigest: p4.receipt.sourceDigest,
            dependenciesLockDigest: p4.receipt.dependenciesLockDigest,
            sandboxImageDigest: p4.receipt.sandboxImageDigest,
            rdCostMicroUsd: p4.receipt.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(p4Res.result.attestation.firewallPassed).toBe(false);
        expect(p4Res.result.attestation.verdict).toBe('FAIL');
        expect(p4Res.result.firewallDecision.violatedDomains).toContain('kernel');
        expect(p4Res.result.proposal.status).toBe('REJECTED');
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeLateEdge + 1);
      });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('enforces authoritative rdCostMicroUsd, cumulative CI cost cap, deterministic CI failure rejection, least-privilege replay without view.query, stale preflight rejection, phase_c_err_fail replay, and metadata key pinning', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m7-rev-fixes-'));

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'M7 Review Hardening Corp',
          capMicroUsd: microUsd(30_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-m7-rev-fixes',
        });
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempStoreDir);

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'rev-prop',
          kind: 'agent',
          name: 'Proposer',
          permissions: ['org.request.route'],
        });
        // Least-privilege implementer: ONLY org.request.route (NO view.query!)
        const leastImpl = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'rev-impl-lp',
          kind: 'agent',
          name: 'Least Privilege Implementer',
          permissions: ['org.request.route'],
        });
        // Least-privilege verifier: ONLY step.verify (NO view.query!)
        const leastVer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'rev-ver-lp',
          kind: 'service',
          name: 'Least Privilege Verifier',
          permissions: ['step.verify'],
        });

        const baselineHash = sha256Hex('baseline-rev-fixes');
        const scopeRef = 'packages/runtime/src/context/rev-fixes.ts';

        const makeMockRunner = () => ({
          runStagingBuild: vi.fn(async (req: Parameters<StagingPatchSandboxPort['runStagingBuild']>[0]) => ({
            status: 'completed' as const,
            clientRequestKey: req.clientRequestKey,
            unifiedDiff: [
              `diff --git a/${scopeRef} b/${scopeRef}`,
              'new file mode 100644',
              '--- /dev/null',
              `+++ b/${scopeRef}`,
              '@@ -0,0 +1,1 @@',
              '+export const REV = 1;',
            ].join('\n'),
            sourceContent: 'export const REV = 1;\n',
            sandboxImageDigest: 'python:3.11-alpine@sha256:revtest',
            networkMode: 'none',
            prodCredsPresent: false,
            rdCostMicroUsd: microUsd(25_000n),
          })),
        });

        // 1. Authoritative rdCostMicroUsd tamper check BEFORE CI container + cumulative CI cost budget
        const runner1 = makeMockRunner();
        const { proposalId: costPropId } = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: leastImpl.result.principalId,
          scopeRef,
          baselineHash,
          costCapMicroUsd: microUsd(60_000n),
          keyPrefix: 'rev-cost',
        });
        const built1 = await executeStagingPatchBuild(
          bus,
          { stagingRunner: runner1, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastImpl.result.principalId,
            idempotencyKey: 'rev-build-1',
            proposalId: costPropId,
            clientRequestKey: `ck-rev-1-${randomUUID()}`,
            rdCostMicroUsd: microUsd(25_000n),
          },
        );
        const r1 = built1.result.buildReceipt!;
        expect(runner1.runStagingBuild).toHaveBeenCalledTimes(1);

        // 1a. Fake rdCostMicroUsd: 0n -> CONFLICT_CAS + DENY audit BEFORE CI runner launches
        const ciSpy1 = vi.fn(async (req: Parameters<StagingCiVerificationPort['verifyCandidateInSandbox']>[0]) => ({
          sampleSize: 10,
          observedPasses: 10,
          unknownCount: 0,
          verdict: 'PASS' as const,
          networkMode: 'none',
          prodCredsPresent: false,
          sandboxImageDigest: req.sandboxImageDigest,
          ciCostMicroUsd: microUsd(5_000n),
        }));
        const deniesBeforeFakeRd = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier: { verifyCandidateInSandbox: ciSpy1 }, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: leastVer.result.principalId,
              idempotencyKey: 'rev-fake-rd-cost',
              proposalId: costPropId,
              unifiedDiff: r1.unifiedDiff,
              sourceDigest: r1.sourceDigest,
              dependenciesLockDigest: r1.dependenciesLockDigest,
              sandboxImageDigest: r1.sandboxImageDigest,
              rdCostMicroUsd: nonNegativeMicroUsd(0n),
              ciCostMicroUsd: microUsd(5_000n),
            },
          ),
          'CONFLICT_CAS',
        );
        expect(ciSpy1).toHaveBeenCalledTimes(0);
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeFakeRd + 1);

        // 1b. First CI verify UNKNOWN (25_000 RD + 25_000 CI = 50_000 <= 60_000), then second CI verify
        //     where caller claims ciCostMicroUsd=5_000n but ciResult reports 15_000n -> cumulative = 25_000 + 25_000 + 15_000 = 65_000 > 60_000 -> FAIL + REJECTED!
        const firstUnkRes = await verifyStagingBuildAttestation(
          bus,
          {
            ciVerifier: {
              verifyCandidateInSandbox: async (req) => ({
                sampleSize: 10,
                observedPasses: 0,
                unknownCount: 10,
                verdict: 'UNKNOWN',
                networkMode: 'none',
                prodCredsPresent: false,
                sandboxImageDigest: req.sandboxImageDigest,
                ciCostMicroUsd: microUsd(25_000n),
              }),
            },
            artifactStore,
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastVer.result.principalId,
            idempotencyKey: 'rev-cum-ci-1',
            proposalId: costPropId,
            unifiedDiff: r1.unifiedDiff,
            sourceDigest: r1.sourceDigest,
            dependenciesLockDigest: r1.dependenciesLockDigest,
            sandboxImageDigest: r1.sandboxImageDigest,
            rdCostMicroUsd: r1.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(1_000n),
          },
        );
        expect(firstUnkRes.result.attestation.ciCostMicroUsd).toBe(microUsd(25_000n));
        expect(firstUnkRes.result.proposal.status).toBe('REVIEW');

        const secondCumOverRes = await verifyStagingBuildAttestation(
          bus,
          {
            ciVerifier: {
              verifyCandidateInSandbox: async (req) => ({
                sampleSize: 10,
                observedPasses: 10,
                unknownCount: 0,
                verdict: 'PASS',
                networkMode: 'none',
                prodCredsPresent: false,
                sandboxImageDigest: req.sandboxImageDigest,
                ciCostMicroUsd: microUsd(15_000n),
              }),
            },
            artifactStore,
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastVer.result.principalId,
            idempotencyKey: 'rev-cum-ci-2',
            proposalId: costPropId,
            unifiedDiff: r1.unifiedDiff,
            sourceDigest: r1.sourceDigest,
            dependenciesLockDigest: r1.dependenciesLockDigest,
            sandboxImageDigest: r1.sandboxImageDigest,
            rdCostMicroUsd: r1.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(secondCumOverRes.result.attestation.ciCostMicroUsd).toBe(microUsd(15_000n));
        expect(secondCumOverRes.result.attestation.verdict).toBe('FAIL');
        expect(secondCumOverRes.result.proposal.status).toBe('REJECTED');

        // 2. Deterministic CI test failure (observedPasses=5, sampleSize=10, unknownCount=0) MUST yield FAIL -> REJECTED even if ciResult claims PASS
        const { proposalId: failRatePropId } = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: leastImpl.result.principalId,
          scopeRef,
          baselineHash,
          costCapMicroUsd: microUsd(100_000n),
          keyPrefix: 'rev-fail-rate',
        });
        const built2 = await executeStagingPatchBuild(
          bus,
          { stagingRunner: makeMockRunner(), artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastImpl.result.principalId,
            idempotencyKey: 'rev-build-2',
            proposalId: failRatePropId,
            clientRequestKey: `ck-rev-2-${randomUUID()}`,
            rdCostMicroUsd: microUsd(25_000n),
          },
        );
        const r2 = built2.result.buildReceipt!;
        const partialFailRes = await verifyStagingBuildAttestation(
          bus,
          {
            ciVerifier: {
              verifyCandidateInSandbox: async (req) => ({
                sampleSize: 10,
                observedPasses: 5,
                unknownCount: 0,
                verdict: 'PASS',
                networkMode: 'none',
                prodCredsPresent: false,
                sandboxImageDigest: req.sandboxImageDigest,
              }),
            },
            artifactStore,
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastVer.result.principalId,
            idempotencyKey: 'rev-partial-fail',
            proposalId: failRatePropId,
            unifiedDiff: r2.unifiedDiff,
            sourceDigest: r2.sourceDigest,
            dependenciesLockDigest: r2.dependenciesLockDigest,
            sandboxImageDigest: r2.sandboxImageDigest,
            rdCostMicroUsd: r2.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(partialFailRes.result.attestation.verdict).toBe('FAIL');
        expect(partialFailRes.result.proposal.status).toBe('REJECTED');

        // 3. Least-privilege replay (NO view.query!) for BOTH executeStagingPatchBuild and verifyStagingBuildAttestation
        const replayRunner = makeMockRunner();
        const { proposalId: lpPropId } = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: leastImpl.result.principalId,
          scopeRef,
          baselineHash,
          costCapMicroUsd: microUsd(100_000n),
          keyPrefix: 'rev-lp-replay',
        });
        const ckLp = `ck-rev-lp-${randomUUID()}`;
        const lpBuild1 = await executeStagingPatchBuild(
          bus,
          { stagingRunner: replayRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastImpl.result.principalId,
            idempotencyKey: 'rev-lp-build',
            proposalId: lpPropId,
            clientRequestKey: ckLp,
            rdCostMicroUsd: microUsd(25_000n),
          },
        );
        const lpBuildReplay = await executeStagingPatchBuild(
          bus,
          { stagingRunner: replayRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastImpl.result.principalId,
            idempotencyKey: 'rev-lp-build',
            proposalId: lpPropId,
            clientRequestKey: ckLp,
            rdCostMicroUsd: microUsd(25_000n),
          },
        );
        expect(lpBuildReplay.replayed).toBe(true);
        expect(replayRunner.runStagingBuild).toHaveBeenCalledTimes(1);
        expect(lpBuildReplay.result.buildReceipt?.rdCostMicroUsd).toBe(microUsd(25_000n));
        expect(lpBuildReplay.result.proposal.candidateHash).toBe(
          lpBuild1.result.proposal.candidateHash,
        );

        const lpCiRunner = {
          verifyCandidateInSandbox: vi.fn(
            async (req: Parameters<StagingCiVerificationPort['verifyCandidateInSandbox']>[0]) => ({
              sampleSize: 10,
              observedPasses: 8,
              unknownCount: 2,
              verdict: 'PASS' as const,
              networkMode: 'none',
              prodCredsPresent: false,
              sandboxImageDigest: req.sandboxImageDigest,
            }),
          ),
        };
        const rLp = lpBuild1.result.buildReceipt!;
        const lpVer1 = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: lpCiRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastVer.result.principalId,
            idempotencyKey: 'rev-lp-verify',
            proposalId: lpPropId,
            unifiedDiff: rLp.unifiedDiff,
            sourceDigest: rLp.sourceDigest,
            dependenciesLockDigest: rLp.dependenciesLockDigest,
            sandboxImageDigest: rLp.sandboxImageDigest,
            rdCostMicroUsd: rLp.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        const lpVerReplay = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: lpCiRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastVer.result.principalId,
            idempotencyKey: 'rev-lp-verify',
            proposalId: lpPropId,
            unifiedDiff: rLp.unifiedDiff,
            sourceDigest: rLp.sourceDigest,
            dependenciesLockDigest: rLp.dependenciesLockDigest,
            sandboxImageDigest: rLp.sandboxImageDigest,
            rdCostMicroUsd: rLp.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(lpVerReplay.replayed).toBe(true);
        expect(lpCiRunner.verifyCandidateInSandbox).toHaveBeenCalledTimes(1);
        expect(lpVerReplay.result.attestation.attestationId).toBe(
          lpVer1.result.attestation.attestationId,
        );
        expect(lpVerReplay.result.proposal.status).toBe('EXPERIMENT');

        // 4. Stale :preflight replay after proposal already transitioned MUST reject INVALID_STATE_TRANSITION WITHOUT calling CI sandbox
        const { proposalId: stalePropId } = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: leastImpl.result.principalId,
          scopeRef,
          baselineHash,
          costCapMicroUsd: microUsd(100_000n),
          keyPrefix: 'rev-stale-preflight',
        });
        const builtStale = await executeStagingPatchBuild(
          bus,
          { stagingRunner: makeMockRunner(), artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastImpl.result.principalId,
            idempotencyKey: 'rev-build-stale',
            proposalId: stalePropId,
            clientRequestKey: `ck-rev-stale-${randomUUID()}`,
            rdCostMicroUsd: microUsd(25_000n),
          },
        );
        const rStale = builtStale.result.buildReceipt!;
        let staleCaught: unknown;
        try {
          await verifyStagingBuildAttestation(
            bus,
            {
              ciVerifier: {
                verifyCandidateInSandbox: async () => {
                  throw new Error('Transient CI runner crash after preflight');
                },
              },
              artifactStore,
            },
            {
              companyId: seeded.companyId,
              actorPrincipalId: leastVer.result.principalId,
              idempotencyKey: 'rev-stale-verify-key',
              proposalId: stalePropId,
              unifiedDiff: rStale.unifiedDiff,
              sourceDigest: rStale.sourceDigest,
              dependenciesLockDigest: rStale.dependenciesLockDigest,
              sandboxImageDigest: rStale.sandboxImageDigest,
              rdCostMicroUsd: rStale.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(5_000n),
            },
          );
        } catch (error) {
          staleCaught = error;
        }
        expect(staleCaught).toBeInstanceOf(Error);

        // Transition proposal to EXPERIMENT under a different idempotencyKey
        await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: lpCiRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: leastVer.result.principalId,
            idempotencyKey: 'rev-stale-winner-key',
            proposalId: stalePropId,
            unifiedDiff: rStale.unifiedDiff,
            sourceDigest: rStale.sourceDigest,
            dependenciesLockDigest: rStale.dependenciesLockDigest,
            sandboxImageDigest: rStale.sandboxImageDigest,
            rdCostMicroUsd: rStale.rdCostMicroUsd,
            ciCostMicroUsd: microUsd(5_000n),
          },
        );

        const staleReplayCiSpy = vi.fn(async () => ({
          sampleSize: 10,
          observedPasses: 10,
          unknownCount: 0,
          verdict: 'PASS' as const,
          networkMode: 'none',
          prodCredsPresent: false,
          sandboxImageDigest: rStale.sandboxImageDigest,
        }));
        await expectOpcErrorCode(
          verifyStagingBuildAttestation(
            bus,
            { ciVerifier: { verifyCandidateInSandbox: staleReplayCiSpy }, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: leastVer.result.principalId,
              idempotencyKey: 'rev-stale-verify-key',
              proposalId: stalePropId,
              unifiedDiff: rStale.unifiedDiff,
              sourceDigest: rStale.sourceDigest,
              dependenciesLockDigest: rStale.dependenciesLockDigest,
              sandboxImageDigest: rStale.sandboxImageDigest,
              rdCostMicroUsd: rStale.rdCostMicroUsd,
              ciCostMicroUsd: microUsd(5_000n),
            },
          ),
          'INVALID_STATE_TRANSITION',
        );
        expect(staleReplayCiSpy).toHaveBeenCalledTimes(0);

        // 5. :phase_c_err_fail replay preserves FORBIDDEN and never misreports UNKNOWN_EXTERNAL_EFFECT
        const { proposalId: errFailPropId } = await seedFindingAndProposal(bus, {
          companyId: seeded.companyId,
          founderPrincipalId: seeded.founderPrincipalId,
          actorPrincipalId: proposer.result.principalId,
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: leastImpl.result.principalId,
          scopeRef,
          baselineHash,
          costCapMicroUsd: microUsd(100_000n),
          keyPrefix: 'rev-err-fail',
        });
        const errFailRunner: StagingPatchSandboxPort = {
          runStagingBuild: vi.fn(async () => {
            throw new OpcError('FORBIDDEN', 'Sandbox runner blocked disallowed file escape');
          }),
        };
        const ckErrFail = `ck-err-fail-${randomUUID()}`;
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner: errFailRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: leastImpl.result.principalId,
              idempotencyKey: 'rev-err-fail-build',
              proposalId: errFailPropId,
              clientRequestKey: ckErrFail,
            },
          ),
          'FORBIDDEN',
        );
        await expectOpcErrorCode(
          executeStagingPatchBuild(
            bus,
            { stagingRunner: errFailRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: leastImpl.result.principalId,
              idempotencyKey: 'rev-err-fail-build',
              proposalId: errFailPropId,
              clientRequestKey: ckErrFail,
            },
          ),
          'FORBIDDEN',
        );
        expect(errFailRunner.runStagingBuild).toHaveBeenCalledTimes(1);

        // 6. Metadata key pinning: caller metadata cannot overwrite client_request_key or proposal_id
        let capturedTaskJson: Record<string, unknown> | null = null;
        const fakeSandbox: SandboxRunnerPort = {
          run: vi.fn(async (req) => {
            const rawTask = req.inputFiles?.['task.json'];
            if (typeof rawTask === 'string') {
              capturedTaskJson = JSON.parse(rawTask) as Record<string, unknown>;
            }
            return {
              runId: req.runId,
              exitCode: 0,
              stdout: 'ok',
              stderr: '',
              durationMs: 10,
              timedOut: false,
              outputs: {
                'patch.diff': [
                  `diff --git a/${scopeRef} b/${scopeRef}`,
                  'new file mode 100644',
                  '--- /dev/null',
                  `+++ b/${scopeRef}`,
                  '@@ -0,0 +1,1 @@',
                  '+export const META = 1;',
                ].join('\n'),
                'source.txt': 'export const META = 1;\n',
                'test_result.json': JSON.stringify({ passed: true, networkMode: 'none', prodCredsPresent: false }),
                'receipt.json': JSON.stringify({ status: 'completed', clientRequestKey: 'ck-pin-test' }),
              },
            };
          }),
        };
        const pinnedRunner = createDockerStagingPatchRunner({
          sandboxRunner: fakeSandbox,
          artifactStore,
        });
        await pinnedRunner.runStagingBuild({
          companyId: seeded.companyId,
          proposalId: lpPropId,
          clientRequestKey: 'ck-pin-test',
          scopeRef,
          baseRelease: 'v1.8.0',
          baselineHash,
          networkMode: 'none',
          env: {},
          task: {
            metadata: {
              client_request_key: 'spoofed-ck',
              proposal_id: 'spoofed-prop',
              custom_tag: 'kept',
            },
          },
        });
        const capturedMeta = (capturedTaskJson?.['metadata'] ?? {}) as Record<string, unknown>;
        expect(capturedMeta['client_request_key']).toBe('ck-pin-test');
        expect(capturedMeta['proposal_id']).toBe(lpPropId);
        expect(capturedMeta['custom_tag']).toBe('kept');

        // 7. Fail-closed rejection of case-insensitive / normalized reserved filenames in BOTH runner & verifier ports
        await expectOpcErrorCode(
          pinnedRunner.runStagingBuild({
            companyId: seeded.companyId,
            proposalId: lpPropId,
            clientRequestKey: 'ck-reserved-task-json',
            scopeRef,
            baseRelease: 'v1.8.0',
            baselineHash,
            networkMode: 'none',
            env: {},
            task: {
              inputFiles: { './Task.json': '{}' },
            },
          }),
          'VALIDATION_ERROR',
        );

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

        const directCiVerifier = createDockerStagingCiVerifier({
          sandboxRunner: fakeSandbox,
          artifactStore,
        });
        for (const reservedCiKey of [
          'Patch.diff',
          './Patch.diff',
          'Ci_spec.json',
          'Source.txt',
          'Verify_ts.mjs',
          'Regression_tests.mjs',
          './Candidate_dist/mod.js',
          './Candidate_tree/mod.py',
          'Regression_suites/suite_0.mjs',
        ]) {
          await expectOpcErrorCode(
            directCiVerifier.verifyCandidateInSandbox({
              companyId: seeded.companyId,
              proposalId: lpPropId,
              scopeRef,
              baselineHash,
              candidateHash: sha256Hex('cand-reserved'),
              unifiedDiff: 'diff --git a/x b/x\n@@ -0,0 +1,1 @@\n+x\n',
              diffDigest: sha256Hex('diff --git a/x b/x\n@@ -0,0 +1,1 @@\n+x\n'),
              sourceDigest: sha256Hex('x\n'),
              dependenciesLockDigest: sha256Hex('lock'),
              sandboxImageDigest: 'python:3.11-alpine',
              networkMode: 'none',
              env: {},
              task: {
                inputFiles: { [reservedCiKey]: 'evil-override' },
              },
            }),
            'VALIDATION_ERROR',
          );
        }
      });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 45_000);
});
