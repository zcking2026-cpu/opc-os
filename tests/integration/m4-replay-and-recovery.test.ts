import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DR_RECONCILIATION_FEEDS,
  type ReplayTraceCall,
} from '../../packages/domain/src/index.js';
import {
  promoteMemory,
  proposeMemory,
  queryHybridRag,
  revokeMemoryOrSource,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  LocalArtifactStore,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPrincipal,
  createTask,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  rearmCompany,
  recordAttemptOutcome,
  registerArtifact,
  resolveBearerToken,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  authorizeCustomerCommitment,
  createProduct,
  createVerifiedBackupSnapshot,
  evaluateArtifactGcPlan,
  executeDisasterRecoveryDrill,
  listBackupSnapshots,
  listRecoveryDrills,
  observeOrderRef,
  publishProductVersion,
  recordCommercialFact,
  recordFulfillment,
  registerCustomerRef,
  runOfflineReplayDebug,
  transitionProduct,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  memoryId,
  microUsd,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 5,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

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

async function createTempArtifactStore(): Promise<{
  readonly dir: string;
  readonly store: LocalArtifactStore;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'opc-m4-dr-'));
  return {
    dir,
    store: new LocalArtifactStore(dir),
  };
}

async function writeAndRegisterArtifact(params: {
  readonly bus: CommandBus;
  readonly store: LocalArtifactStore;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId: Parameters<typeof registerArtifact>[1]['taskId'];
  readonly logicalId: string;
  readonly content: string;
  readonly idempotencyKey: string;
}): Promise<{
  readonly artifactId: string;
  readonly storageRef: string;
  readonly contentHash: string;
}> {
  const stored = await params.store.writeContent({
    companyId: params.companyId,
    logicalId: params.logicalId,
    bytes: params.content,
  });
  const reg = await registerArtifact(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: params.idempotencyKey,
    taskId: params.taskId,
    logicalId: params.logicalId,
    contentHash: stored.contentHash,
    storageRef: stored.storageRef,
    byteLength: stored.byteLength,
    mediaType: 'text/plain',
  });
  return {
    artifactId: reg.result.artifactId,
    storageRef: reg.result.storageRef,
    contentHash: reg.result.contentHash,
  };
}

describe('M4 Task 6: Offline Replay Debugger, recovery_epoch DR Drill & Two-Phase Artifact GC', () => {
  it('runs offline Replay Debugger strictly read-only with zero DB writes, catches trace/fixture divergences (DBG-T01/T02), blocks unsafe breakpoints (DBG-T03), enforces live ACL & revocations on historical snapshots (DBG-T04), and denies production/promotion modes (DBG-T12)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Replay Debugger Alpha Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-dbg-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Replay Debugger Beta Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-dbg-b',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const workerAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-agent-1',
        kind: 'agent',
        name: 'Replay Worker Agent',
        permissions: [
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'org.request.route',
          'view.query',
        ],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-reviewer-1',
        kind: 'human',
        name: 'Replay Reviewer',
        permissions: ['step.verify', 'view.query'],
      });

      const rootEnv = await openEnvelope(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-env-1',
        accountId: companyA.budgetAccountId,
        label: 'Replay Env',
        capMicroUsd: microUsd(2_000_000n),
      });

      const taskCreated = await createTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-task-1',
        title: 'Deterministic Replay Task',
        envelopeId: rootEnv.result.envelopeId,
        steps: [{ stepKey: 'step-1', title: 'Execute deterministic work' }],
      });
      await transitionTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        taskId: taskCreated.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'dbg-task-ready',
      });

      // Record an authoritative commercial fact to check digest integrity
      await recordCommercialFact(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-fact-1',
        provider: 'stripe',
        providerAccount: 'acct_dbg',
        eventKey: 'evt_dbg_1',
        kind: 'REVENUE',
        amountMinor: 120_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'stripe:inv_dbg_1',
      });

      // Create an authorized promoted memory + a private memory + a revoked memory (with historical cutoff before revocation!)
      const promotedMem = await proposeMemory(bus, embedder, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-mem-pub-prop',
        scopeRef: 'company:shared',
        factKey: 'shared.policy',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Shared Safe Knowledge',
        contentText: 'Verified deterministic operational guideline',
        sourceRef: 'doc:safe-guideline',
      });
      await verifyMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'dbg-mem-pub-ver',
        memoryId: promotedMem.result.memory.memoryId,
        verdict: 'PASS',
        evidenceRefs: ['ev:safe'],
      });
      await promoteMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-mem-pub-prom',
        memoryId: promotedMem.result.memory.memoryId,
      });

      const privateMem = await proposeMemory(bus, embedder, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-mem-priv-prop',
        scopeRef: 'private:founder',
        factKey: 'founder.secret',
        purpose: 'governance',
        rightsRef: 'rights:restricted',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Founder Private Memory',
        contentText: 'Confidential board metrics',
        sourceRef: 'doc:founder-private',
      });

      const toBeRevokedMem = await proposeMemory(bus, embedder, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-mem-rev-prop',
        scopeRef: 'company:shared',
        factKey: 'stale.guideline',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Soon Revoked Memory',
        contentText: 'Superseded unsafe prompt knowledge',
        sourceRef: 'doc:unsafe-source',
      });
      await verifyMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'dbg-mem-rev-ver',
        memoryId: toBeRevokedMem.result.memory.memoryId,
        verdict: 'PASS',
        evidenceRefs: ['ev:rev'],
      });
      await promoteMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-mem-rev-prom',
        memoryId: toBeRevokedMem.result.memory.memoryId,
      });

      // Capture historical cutoff BEFORE revocation
      const cutoffBeforeRevocationRes = await pool.query<{ readonly ts: string }>(
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts`,
      );
      const historicalCutoffIso = cutoffBeforeRevocationRes.rows[0]!.ts;

      // Wait briefly then revoke the memory + sourceRef
      await revokeMemoryOrSource(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'dbg-revoke-mem',
        memoryId: toBeRevokedMem.result.memory.memoryId,
        sourceRef: 'doc:unsafe-source',
        reason: 'PII / unsafe guideline revoked',
      });

      // Foreign memory in Company B for cross-tenant test
      const foreignMem = await proposeMemory(bus, embedder, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'dbg-foreign-mem',
        scopeRef: 'company:shared',
        factKey: 'foreign.key',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Tenant B Memory',
        contentText: 'Belongs strictly to Tenant B',
        sourceRef: 'doc:tenant-b',
      });

      // Snapshot DB state BEFORE replay runs to assert ZERO production DB writes
      const beforeGuard = await pool.query<{ readonly event_seq: string }>(
        'SELECT event_seq::text FROM opc.company_guard WHERE company_id = $1',
        [companyA.companyId],
      );
      const beforeOutbox = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.outbox_event WHERE company_id = $1',
        [companyA.companyId],
      );
      const beforeReceipts = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
        [companyA.companyId],
      );
      const beforeEnvelope = await pool.query<{
        readonly cap: string;
        readonly free: string;
        readonly actual: string;
      }>('SELECT cap::text, free::text, actual::text FROM opc.envelope WHERE id = $1', [
        rootEnv.result.envelopeId,
      ]);

      // 1) Reject AUTHORIZED_PRODUCTION and ISOLATED_LIVE_EVAL modes with FORBIDDEN + DENY audit
      const denyBeforeMode = await countDeniedAudits(pool, companyA.companyId, 'replay_debug');
      await expectOpcErrorCode(
        runOfflineReplayDebug(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          mode: 'AUTHORIZED_PRODUCTION',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        runOfflineReplayDebug(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          mode: 'ISOLATED_LIVE_EVAL',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId, 'replay_debug')).toBeGreaterThanOrEqual(
        denyBeforeMode + 2,
      );

      // 2) INSPECT mode over historical receipts succeeds with promoted authorized memory & zero writes
      const inspectRes = await runOfflineReplayDebug(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        mode: 'INSPECT',
        eventCutoffIso: historicalCutoffIso,
        referencedMemoryIds: [promotedMem.result.memory.memoryId],
        referencedSourceRefs: ['doc:safe-guideline'],
      });
      expect(inspectRes.operation).toBe('QueryAuthorizedView');
      expect(inspectRes.result.mode).toBe('INSPECT');
      expect(inspectRes.result.valid).toBe(true);
      expect(inspectRes.result.diverged).toBe(false);
      expect(inspectRes.result.allowed).toBe(true);
      expect(inspectRes.result.breakpointBlocked).toBe(false);
      expect(inspectRes.result.zeroProductionWritesVerified).toBe(true);
      expect(inspectRes.result.commercialPromotionAllowed).toBe(false);
      expect(inspectRes.result.envelopeConservationOk).toBe(true);
      expect(inspectRes.result.commercialFactDigestsOk).toBe(true);
      expect(inspectRes.result.checkedEnvelopeCount).toBeGreaterThanOrEqual(1);
      expect(inspectRes.result.checkedCommercialFactCount).toBe(1);
      expect(inspectRes.result.checkedReceiptCount).toBeGreaterThan(0);
      expect(inspectRes.result.observedCalls.length).toBe(inspectRes.result.checkedReceiptCount);

      // 3) OFFLINE_REPLAY exact fixture match passes (DBG-T12)
      const baselineCalls = inspectRes.result.observedCalls;
      const exactReplay = await runOfflineReplayDebug(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        mode: 'OFFLINE_REPLAY',
        eventCutoffIso: historicalCutoffIso,
        expectedFixtureCalls: baselineCalls,
        breakpoint: { point: 'AFTER_CHECKPOINT', checkpointVerified: true },
      });
      expect(exactReplay.result.valid).toBe(true);
      expect(exactReplay.result.diverged).toBe(false);
      expect(exactReplay.result.allowed).toBe(true);
      expect(exactReplay.result.breakpointBlocked).toBe(false);
      expect(exactReplay.result.verifiedCount).toBe(baselineCalls.length);
      expect(exactReplay.result.commercialPromotionAllowed).toBe(false);
      expect(exactReplay.result.zeroProductionWritesVerified).toBe(true);

      // Verify ZERO production DB writes after INSPECT + OFFLINE_REPLAY
      const afterGuard = await pool.query<{ readonly event_seq: string }>(
        'SELECT event_seq::text FROM opc.company_guard WHERE company_id = $1',
        [companyA.companyId],
      );
      const afterOutbox = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.outbox_event WHERE company_id = $1',
        [companyA.companyId],
      );
      const afterReceipts = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
        [companyA.companyId],
      );
      const afterEnvelope = await pool.query<{
        readonly cap: string;
        readonly free: string;
        readonly actual: string;
      }>('SELECT cap::text, free::text, actual::text FROM opc.envelope WHERE id = $1', [
        rootEnv.result.envelopeId,
      ]);
      expect(afterGuard.rows[0]?.event_seq).toBe(beforeGuard.rows[0]?.event_seq);
      expect(afterOutbox.rows[0]?.cnt).toBe(beforeOutbox.rows[0]?.cnt);
      expect(afterReceipts.rows[0]?.cnt).toBe(beforeReceipts.rows[0]?.cnt);
      expect(afterEnvelope.rows[0]).toEqual(beforeEnvelope.rows[0]);

      // 4) DBG-T01: Tampered requestHash / resultHash / operation / outcome poisons replay (diverged: true)
      const tamperedRequestReplay = await runOfflineReplayDebug(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        mode: 'OFFLINE_REPLAY',
        eventCutoffIso: historicalCutoffIso,
        expectedFixtureCalls: baselineCalls.map((call, idx) =>
          idx === 1 ? { ...call, requestHash: 'f'.repeat(64) } : call,
        ),
      });
      expect(tamperedRequestReplay.result.valid).toBe(false);
      expect(tamperedRequestReplay.result.diverged).toBe(true);
      expect(tamperedRequestReplay.result.divergenceIndex).toBe(1);
      expect(tamperedRequestReplay.result.divergenceReason).toBe('request_hash_mismatch');

      const tamperedResultReplay = await runOfflineReplayDebug(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        mode: 'OFFLINE_REPLAY',
        eventCutoffIso: historicalCutoffIso,
        expectedFixtureCalls: baselineCalls.map((call, idx) =>
          idx === 0 ? { ...call, resultHash: '0'.repeat(64) } : call,
        ),
      });
      expect(tamperedResultReplay.result.valid).toBe(false);
      expect(tamperedResultReplay.result.diverged).toBe(true);
      expect(tamperedResultReplay.result.divergenceIndex).toBe(0);
      expect(tamperedResultReplay.result.divergenceReason).toBe('result_hash_mismatch');

      // 5) DBG-T02: Missing fixture & trailing unconsumed fixture fail closed
      const missingFixtureReplay = await runOfflineReplayDebug(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        mode: 'OFFLINE_REPLAY',
        eventCutoffIso: historicalCutoffIso,
        expectedFixtureCalls: baselineCalls.slice(0, baselineCalls.length - 1),
      });
      expect(missingFixtureReplay.result.valid).toBe(false);
      expect(missingFixtureReplay.result.diverged).toBe(true);
      expect(missingFixtureReplay.result.divergenceReason).toBe(
        'extra_observed_call_without_expected_fixture',
      );

      const trailingFixtureReplay = await runOfflineReplayDebug(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        mode: 'OFFLINE_REPLAY',
        eventCutoffIso: historicalCutoffIso,
        expectedFixtureCalls: [
          ...baselineCalls,
          {
            tick: baselineCalls.length + 1,
            key: 'trailing-missing-call',
            operation: 'CreateTask',
            target: companyA.companyId,
            requestHash: 'a'.repeat(64),
            outcome: 'OBSERVED',
          } satisfies ReplayTraceCall,
        ],
      });
      expect(trailingFixtureReplay.result.valid).toBe(false);
      expect(trailingFixtureReplay.result.diverged).toBe(true);
      expect(trailingFixtureReplay.result.divergenceReason).toBe(
        'unconsumed_trailing_expected_fixture',
      );

      // 6) DBG-T04: Live ACL & revocation enforcement EVEN when eventCutoffIso precedes revocation!
      await expectOpcErrorCode(
        runOfflineReplayDebug(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          mode: 'OFFLINE_REPLAY',
          eventCutoffIso: historicalCutoffIso,
          referencedMemoryIds: [toBeRevokedMem.result.memory.memoryId],
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        runOfflineReplayDebug(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          mode: 'OFFLINE_REPLAY',
          eventCutoffIso: historicalCutoffIso,
          referencedSourceRefs: ['doc:unsafe-source'],
        }),
        'FORBIDDEN',
      );
      // Trace entry referencing revoked memory also fails closed
      await expectOpcErrorCode(
        runOfflineReplayDebug(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          mode: 'OFFLINE_REPLAY',
          observedCalls: [
            {
              tick: 1,
              key: 'k-mem-trace',
              operation: 'QueryHybridRag',
              target: `memory:${toBeRevokedMem.result.memory.memoryId}`,
              requestHash: 'b'.repeat(64),
              outcome: 'OBSERVED',
            },
          ],
          expectedFixtureCalls: [
            {
              tick: 1,
              key: 'k-mem-trace',
              operation: 'QueryHybridRag',
              target: `memory:${toBeRevokedMem.result.memory.memoryId}`,
              requestHash: 'b'.repeat(64),
              outcome: 'OBSERVED',
            },
          ],
        }),
        'FORBIDDEN',
      );
      // Unprivileged agent lacks ACL to inspect founder private memory -> FORBIDDEN
      await expectOpcErrorCode(
        runOfflineReplayDebug(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          mode: 'INSPECT',
          referencedMemoryIds: [privateMem.result.memory.memoryId],
        }),
        'FORBIDDEN',
      );
      // Cross-tenant foreign memory ID -> opaque NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        runOfflineReplayDebug(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          mode: 'INSPECT',
          referencedMemoryIds: [foreignMem.result.memory.memoryId],
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      // Nonexistent memory UUID -> opaque NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        runOfflineReplayDebug(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          mode: 'INSPECT',
          referencedMemoryIds: [memoryId(randomUUID())],
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 7) DBG-T03: Unsafe breakpoint with live active lease MUST block!
      const stepId = taskCreated.result.steps[0]!.stepId;
      await claimStep(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        stepId,
        idempotencyKey: 'dbg-claim-live',
        leaseTtlMs: 30_000,
      });

      const unsafeLiveLeaseBp = await runOfflineReplayDebug(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        mode: 'OFFLINE_REPLAY',
        eventCutoffIso: historicalCutoffIso,
        expectedFixtureCalls: baselineCalls,
        breakpoint: {
          point: 'BEFORE_ADMISSION',
          checkpointVerified: true,
        },
      });
      expect(unsafeLiveLeaseBp.result.allowed).toBe(false);
      expect(unsafeLiveLeaseBp.result.breakpointBlocked).toBe(true);
      expect(unsafeLiveLeaseBp.result.valid).toBe(false);
      expect(unsafeLiveLeaseBp.result.blockingReasons).toContain('active_lease_still_live');
    });
  });

  it('creates verified backup snapshots, rejects tampered blobs, executes recovery_epoch DR drill with old-site lease + agent token fencing, preserves revoked memories & UNKNOWN actions, enforces 7-guard KEEP_STOPPED vs REARM_CANDIDATE, hardens rearmCompany CAS, and computes two-phase Artifact GC plan (G21, FT-18, H13, STR-01..02, DBG-T11)', async () => {
    const temp = await createTempArtifactStore();
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const companyA = await bootstrapCompany(pool, {
          companyName: 'DR & Recovery Alpha Corp',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-dr-a',
        });
        const companyB = await bootstrapCompany(pool, {
          companyName: 'DR & Recovery Beta Corp',
          capMicroUsd: microUsd(5_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-dr-b',
        });
        const bus = new CommandBus(pool);
        const embedder = new DeterministicEmbeddingProvider();

        // Create an agent WITH an issued API token + an independent reviewer
        const workerAgentRes = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-worker-agent',
          kind: 'agent',
          name: 'DR Worker Agent',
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
          issueApiToken: true,
          tokenLabel: 'dr-agent-tok',
        });
        const agentId = workerAgentRes.result.principalId;
        const agentRawToken = workerAgentRes.result.apiToken!;
        expect(await resolveBearerToken(pool, agentRawToken)).toEqual({
          companyId: companyA.companyId,
          principalId: agentId,
          kind: 'agent',
        });

        const reviewer = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-reviewer',
          kind: 'human',
          name: 'DR Reviewer',
          permissions: ['step.verify', 'capability.publish', 'view.query'],
        });

        // Create 2 tasks:
        // - Task 1 has an active worker lease + UNKNOWN external dispatch attempt + step_result artifact
        // - Task 2 holds artifacts for product_version, fulfillment, and an orphan post-backup staging artifact
        const rootEnv = await openEnvelope(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-env',
          accountId: companyA.budgetAccountId,
          label: 'DR Env',
          capMicroUsd: microUsd(5_000_000n),
        });

        const task1 = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-task-1',
          title: 'Active Worker & Unknown Action Task',
          envelopeId: rootEnv.result.envelopeId,
          steps: [
            { stepKey: 's1', title: 'Action Step' },
            { stepKey: 's2', title: 'Active Lease Step' },
          ],
        });
        await transitionTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: task1.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: 'dr-task-1-ready',
        });

        const step1 = task1.result.steps[0]!;
        const step2 = task1.result.steps[1]!;

        // Claim step1 -> register artifact -> prepare/approve/commit/handoff -> mark UNKNOWN
        const claim1 = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentId,
          stepId: step1.stepId,
          idempotencyKey: 'dr-claim-1',
          leaseTtlMs: 30_000,
        });

        const artStep = await writeAndRegisterArtifact({
          bus,
          store: temp.store,
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: task1.result.taskId,
          logicalId: 'step-output-1',
          content: 'verified-step-output-payload',
          idempotencyKey: 'dr-art-step',
        });

        const actionPrep = await prepareAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentId,
          idempotencyKey: 'dr-prep-act-1',
          taskId: task1.result.taskId,
          stepId: step1.stepId,
          runId: claim1.result.runId,
          capabilityRef: 'stripe.charge',
          businessKey: 'bk-dr-unknown-1',
          params: { amount: 100 },
          requiresApproval: true,
        });
        await approveAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-appr-act-1',
          approvalId: actionPrep.result.approvalId!,
          expectedParamsHash: actionPrep.result.paramsHash,
        });
        const committed = await commitAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentId,
          idempotencyKey: 'dr-commit-act-1',
          actionIntentId: actionPrep.result.actionIntentId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: claim1.result.fencingEpoch,
          approvalId: actionPrep.result.approvalId!,
        });
        await markAttemptHandoff(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentId,
          idempotencyKey: 'dr-handoff-act-1',
          dispatchAttemptId: committed.result.dispatchAttemptId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: claim1.result.fencingEpoch,
        });
        await recordAttemptOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentId,
          idempotencyKey: 'dr-outcome-unknown-1',
          dispatchAttemptId: committed.result.dispatchAttemptId,
          outcome: 'UNKNOWN',
          leaseId: claim1.result.leaseId,
          fencingEpoch: claim1.result.fencingEpoch,
          errorDetail: 'provider timeout during DR test',
        });

        // Submit step1 result referencing artStep and verify it
        await submitStepOutcome(bus, {
          kind: 'submit_result',
          companyId: companyA.companyId,
          actorPrincipalId: agentId,
          taskId: task1.result.taskId,
          stepId: step1.stepId,
          runId: claim1.result.runId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: claim1.result.fencingEpoch,
          output: { done: true },
          artifactId: artStep.artifactId,
          idempotencyKey: 'dr-submit-step1',
        });
        await verifyStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: reviewer.result.principalId,
          stepId: step1.stepId,
          verdict: 'PASS',
          evidenceRef: 'verify:step1-pass',
          idempotencyKey: 'dr-verify-step1',
        });

        // Claim step2 so we have a LIVE active worker lease right when backup + DR drill execute!
        const liveLeaseClaim = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentId,
          stepId: step2.stepId,
          idempotencyKey: 'dr-claim-2-live',
          leaseTtlMs: 30_000,
        });

        // Commercial artifacts: product_version + fulfillment
        const artProduct = await writeAndRegisterArtifact({
          bus,
          store: temp.store,
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: task1.result.taskId,
          logicalId: 'product-bundle-v1',
          content: 'product-release-v1-bundle',
          idempotencyKey: 'dr-art-product',
        });
        const artFulfillment = await writeAndRegisterArtifact({
          bus,
          store: temp.store,
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: task1.result.taskId,
          logicalId: 'fulfillment-bundle-1',
          content: 'customer-deliverable-bundle',
          idempotencyKey: 'dr-art-fulfill',
        });

        const prod = await createProduct(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-prod-1',
          name: 'DR SaaS Product',
          maintenanceRef: 'maint:dr-saas',
        });
        await publishProductVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-prod-v1',
          productId: prod.result.productId,
          artifactVersionId: artProduct.artifactId,
          releaseDecisionRef: 'rel:v1',
          verificationRef: 'ver:v1',
        });
        await transitionProduct(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-prod-op',
          productId: prod.result.productId,
          targetState: 'OPERATING',
          expectedVersion: 1,
        });
        const cust = await registerCustomerRef(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-cust-1',
          provider: 'stripe',
          providerAccount: 'acct_dr',
          externalKey: 'cus_dr_1',
          displayName: 'DR Customer',
          rightsRef: 'rights:dr',
        });
        const ord = await observeOrderRef(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-ord-1',
          customerId: cust.result.customerId,
          provider: 'stripe',
          providerAccount: 'acct_dr',
          externalKey: 'ord_dr_1',
          currency: 'USD',
          currencyExponent: 2,
        });
        const comm = await authorizeCustomerCommitment(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-comm-1',
          customerId: cust.result.customerId,
          orderId: ord.result.orderId,
          productId: prod.result.productId,
          productVersion: 1,
          scopeRef: 'scope:dr',
          requiredScopeParts: ['part-1'],
          acceptanceRef: 'acc:dr',
          authorizationRef: 'auth:dr-1',
        });
        await recordFulfillment(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentId,
          idempotencyKey: 'dr-fulfill-1',
          commitmentId: comm.result.commitmentId,
          artifactVersionId: artFulfillment.artifactId,
          evidenceRef: 'ev:fulfill-1',
          scopePartRef: 'part-1',
        });

        // Backup-only unreferenced artifact (exists at backup time, not linked to step_result/product/fulfillment)
        const artBackupOnly = await writeAndRegisterArtifact({
          bus,
          store: temp.store,
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: task1.result.taskId,
          logicalId: 'backup-retained-artifact',
          content: 'retained-only-because-of-backup',
          idempotencyKey: 'dr-art-backup-only',
        });

        // Create promoted memory + revoked memory
        const promotedMem = await proposeMemory(bus, embedder, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-mem-keep-prop',
          scopeRef: 'company:shared',
          factKey: 'dr.safe',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Safe DR Memory',
          contentText: 'Disaster recovery playbook verified runbook token',
          sourceRef: 'doc:dr-safe',
        });
        await verifyMemory(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'dr-mem-keep-ver',
          memoryId: promotedMem.result.memory.memoryId,
          verdict: 'PASS',
          evidenceRefs: ['ev:dr-safe'],
        });
        await promoteMemory(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-mem-keep-prom',
          memoryId: promotedMem.result.memory.memoryId,
        });

        const revokedMem = await proposeMemory(bus, embedder, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-mem-rev-prop',
          scopeRef: 'company:shared',
          factKey: 'dr.revoked',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Revoked DR Secret',
          contentText: 'Forbidden secret token zulu999 should stay revoked after DR',
          sourceRef: 'doc:dr-revoked',
        });
        await verifyMemory(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'dr-mem-rev-ver',
          memoryId: revokedMem.result.memory.memoryId,
          verdict: 'PASS',
          evidenceRefs: ['ev:dr-rev'],
        });
        await promoteMemory(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-mem-rev-prom',
          memoryId: revokedMem.result.memory.memoryId,
        });
        await revokeMemoryOrSource(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-mem-rev-exec',
          memoryId: revokedMem.result.memory.memoryId,
          sourceRef: 'doc:dr-revoked',
          reason: 'Revoked before backup',
        });

        // 1) Agent cannot create backup snapshot (PublishCapability -> FORBIDDEN)
        await expectOpcErrorCode(
          createVerifiedBackupSnapshot(bus, temp.store, {
            companyId: companyA.companyId,
            actorPrincipalId: agentId,
            idempotencyKey: 'dr-agent-backup-deny',
          }),
          'FORBIDDEN',
        );

        // 2) Tampering an artifact blob on disk causes createVerifiedBackupSnapshot to fail closed (VALIDATION_ERROR)!
        const originalBackupBytes = await readFile(join(temp.dir, artBackupOnly.storageRef));
        await writeFile(join(temp.dir, artBackupOnly.storageRef), 'CORRUPTED-DATA');
        await expectOpcErrorCode(
          createVerifiedBackupSnapshot(bus, temp.store, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'dr-backup-tampered',
          }),
          'VALIDATION_ERROR',
        );
        // Restore valid blob bytes
        await writeFile(join(temp.dir, artBackupOnly.storageRef), originalBackupBytes);

        // 3) Create verified backup snapshot cleanly
        const backup = await createVerifiedBackupSnapshot(bus, temp.store, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-backup-valid-1',
        });
        expect(backup.replayed).toBe(false);
        expect(backup.result.artifactCount).toBe(4);
        expect(backup.result.stopEpochAtBackup).toBe(0);
        expect(backup.result.recoveryEpochAtBackup).toBe(0);
        for (const feed of DR_RECONCILIATION_FEEDS) {
          expect(backup.result.feedCuts[feed]).toBeDefined();
          expect(backup.result.feedCuts[feed].sha256).toMatch(/^[0-9a-f]{64}$/);
        }
        // Verify manifest exists on disk & matches SHA-256
        const manifestBytes = await temp.store.readVerified(
          backup.result.manifestStorageRef,
          backup.result.manifestSha256,
        );
        expect(manifestBytes.byteLength).toBeGreaterThan(0);

        // 4) StopCompany before DR drill
        const stopped = await stopCompany(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-stop-1',
          reason: 'Simulated region failover',
        });
        expect(stopped.result.stopped).toBe(true);
        expect(stopped.result.stopEpoch).toBe(1);

        // 5) Agent cannot execute DR drill -> FORBIDDEN
        await expectOpcErrorCode(
          executeDisasterRecoveryDrill(bus, temp.store, {
            companyId: companyA.companyId,
            actorPrincipalId: agentId,
            idempotencyKey: 'dr-drill-agent-deny',
            backupSnapshotId: backup.result.snapshotId,
            externalAnchorEpoch: 5,
            reconciliationInventoryRef: 'dr:inv-agent-deny',
          }),
          'FORBIDDEN',
        );

        // Cross-tenant backupSnapshotId -> NOT_FOUND_OR_FORBIDDEN
        await expectOpcErrorCode(
          executeDisasterRecoveryDrill(bus, temp.store, {
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            idempotencyKey: 'dr-drill-cross-tenant',
            backupSnapshotId: backup.result.snapshotId,
            externalAnchorEpoch: 5,
            reconciliationInventoryRef: 'dr:inv-cross',
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // 6) Execute first DR drill with guard failure (unknownIsolated: false) -> KEEP_STOPPED!
        const keepStoppedDrill = await executeDisasterRecoveryDrill(bus, temp.store, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-drill-keep-stopped',
          backupSnapshotId: backup.result.snapshotId,
          externalAnchorEpoch: 5,
          reconciliationInventoryRef: 'dr:inv-keep-stopped',
          guards: { unknownIsolated: false },
        });
        expect(keepStoppedDrill.result.verdict).toBe('KEEP_STOPPED');
        expect(keepStoppedDrill.result.blockingReasons).toContain('guard_failed:unknownIsolated');
        expect(keepStoppedDrill.result.newRecoveryEpoch).toBe(6);

        // 7) Stale externalAnchorEpoch (< max(guard.recoveryEpoch=6, backup=0)) -> CONFLICT_CAS + DENY audit!
        const denyBeforeStaleAnchor = await countDeniedAudits(
          pool,
          companyA.companyId,
          'recovery_drill',
        );
        await expectOpcErrorCode(
          executeDisasterRecoveryDrill(bus, temp.store, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'dr-drill-stale-anchor',
            backupSnapshotId: backup.result.snapshotId,
            externalAnchorEpoch: 4,
            reconciliationInventoryRef: 'dr:inv-stale-anchor',
          }),
          'CONFLICT_CAS',
        );
        expect(await countDeniedAudits(pool, companyA.companyId, 'recovery_drill')).toBeGreaterThan(
          denyBeforeStaleAnchor,
        );

        // 8) Execute full DR drill WITH valid externalAnchorEpoch >= 6 and all guards passing -> REARM_CANDIDATE!
        const drill = await executeDisasterRecoveryDrill(bus, temp.store, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-drill-valid-1',
          backupSnapshotId: backup.result.snapshotId,
          externalAnchorEpoch: 10,
          reconciliationInventoryRef: 'dr:inv-2026-12-01',
          approvalRef: 'appr:dr-exec-1',
        });
        expect(drill.operation).toBe('ReconcileFact');
        expect(drill.result.verdict).toBe('REARM_CANDIDATE');
        expect(drill.result.blockingReasons).toEqual([]);
        expect(drill.result.priorRecoveryEpoch).toBe(6);
        expect(drill.result.externalAnchorEpoch).toBe(10);
        expect(drill.result.newRecoveryEpoch).toBe(11);
        expect(drill.result.rpoMs).toBeGreaterThanOrEqual(0);
        expect(drill.result.rtoMs).toBeGreaterThanOrEqual(0);
        expect(drill.result.revokedLeaseCount).toBeGreaterThanOrEqual(0);
        expect(drill.result.verifiedArtifactCount).toBe(4);
        expect(drill.result.unresolvedUnknownDispatchCount).toBe(1);
        for (const feed of DR_RECONCILIATION_FEEDS) {
          expect(drill.result.feedReconciliation[feed].reconciled).toBe(true);
        }

        // Verify UNKNOWN dispatch_attempt stayed UNKNOWN (never auto-retried!)
        const unknownCheck = await pool.query<{ readonly status: string }>(
          'SELECT status FROM opc.dispatch_attempt WHERE id = $1',
          [committed.result.dispatchAttemptId],
        );
        expect(unknownCheck.rows[0]?.status).toBe('UNKNOWN');

        // Verify pre-recovery agent Bearer token is IMMEDIATELY invalidated (401 UNAUTHORIZED)!
        expect(await resolveBearerToken(pool, agentRawToken)).toBeNull();
        expect(await resolveBearerToken(pool, companyA.founderToken!)).not.toBeNull();

        // Verify revoked memory stays completely invisible in Hybrid RAG after DR drill (DBG-T11)!
        const ragPostDr = await queryHybridRag(bus, embedder, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          queryText: 'zulu999 revoked DR secret runbook',
        });
        expect(
          ragPostDr.result.hits.some(
            (h) => h.memory.memoryId === revokedMem.result.memory.memoryId,
          ),
        ).toBe(false);
        expect(
          ragPostDr.result.hits.some(
            (h) => h.memory.memoryId === promotedMem.result.memory.memoryId,
          ),
        ).toBe(true);

        // 9) RearmCompany CAS checks: stale expectedRecoveryEpoch fails CONFLICT_CAS!
        await expectOpcErrorCode(
          rearmCompany(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'dr-rearm-stale-rec',
            expectedStopEpoch: drill.result.stopEpochAfterDrill,
            expectedRecoveryEpoch: 10,
            approvalRef: 'appr:founder-rearm-1',
            reconciliationInventoryRef: 'dr:inv-2026-12-01',
          }),
          'CONFLICT_CAS',
        );

        // Valid rearm with exact expectedStopEpoch + expectedRecoveryEpoch + reconciliationInventoryRef succeeds!
        const rearmed = await rearmCompany(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'dr-rearm-valid-1',
          expectedStopEpoch: drill.result.stopEpochAfterDrill,
          expectedRecoveryEpoch: drill.result.newRecoveryEpoch,
          approvalRef: 'appr:founder-rearm-1',
          reconciliationInventoryRef: 'dr:inv-2026-12-01',
          reason: 'DR drill verified REARM_CANDIDATE',
        });
        expect(rearmed.result.stopped).toBe(false);
        expect(rearmed.result.stopEpoch).toBe(drill.result.stopEpochAfterDrill + 1);
        expect(rearmed.result.recoveryEpoch).toBe(drill.result.newRecoveryEpoch + 1);
        expect(rearmed.result.reconciliationInventoryRef).toBe('dr:inv-2026-12-01');

        // Verify reconciliationInventoryRef recorded in audit & outbox
        const rearmAudit = await pool.query<{ readonly metadata_json: Record<string, unknown> }>(
          `SELECT metadata_json
           FROM opc.audit_log
           WHERE company_id = $1 AND operation = 'RearmCompany'
           ORDER BY created_at DESC
           LIMIT 1`,
          [companyA.companyId],
        );
        expect(rearmAudit.rows[0]?.metadata_json['reconciliationInventoryRef']).toBe(
          'dr:inv-2026-12-01',
        );

        // Pre-recovery worker lease MUST immediately fail FENCING_EPOCH_STALE even after rearm!
        await expectOpcErrorCode(
          submitStepOutcome(bus, {
            kind: 'heartbeat',
            companyId: companyA.companyId,
            actorPrincipalId: agentId,
            stepId: step2.stepId,
            runId: liveLeaseClaim.result.runId,
            leaseId: liveLeaseClaim.result.leaseId,
            fencingEpoch: liveLeaseClaim.result.fencingEpoch,
            idempotencyKey: 'dr-stale-worker-hb',
          }),
          'FENCING_EPOCH_STALE',
        );

        // 10) Two-Phase Artifact GC Plan (STR-01):
        // Register a post-recovery orphan artifact (no live refs, not in backup snapshot)
        const artOrphan = await writeAndRegisterArtifact({
          bus,
          store: temp.store,
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: task1.result.taskId,
          logicalId: 'orphan-post-backup-staging',
          content: 'safe-to-gc-orphan-staging',
          idempotencyKey: 'dr-art-orphan',
        });
        // - artStep (step_result + backup), artProduct (product_version + backup), artFulfillment (fulfillment + backup),
        //   artBackupOnly (backup dependency only) -> BLOCKED!
        // - artOrphan (no live refs, no backup dependency) -> DELETE_CANDIDATE!
        const gcPlan = await evaluateArtifactGcPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          artifactStore: temp.store,
        });
        expect(gcPlan.result.readOnly).toBe(true);
        const byId = new Map(
          gcPlan.result.candidates.map((c) => [c.artifactVersionId, c]),
        );
        expect(byId.get(artStep.artifactId)?.decision).toBe('BLOCKED');
        expect(byId.get(artStep.artifactId)?.blockingReasons).toContain('live_references_exist');
        expect(byId.get(artStep.artifactId)?.blockingReasons).toContain(
          'backup_snapshot_dependency',
        );
        expect(byId.get(artProduct.artifactId)?.decision).toBe('BLOCKED');
        expect(byId.get(artProduct.artifactId)?.blockingReasons).toContain('live_references_exist');
        expect(byId.get(artFulfillment.artifactId)?.decision).toBe('BLOCKED');
        expect(byId.get(artFulfillment.artifactId)?.blockingReasons).toContain(
          'live_references_exist',
        );
        expect(byId.get(artBackupOnly.artifactId)?.decision).toBe('BLOCKED');
        expect(byId.get(artBackupOnly.artifactId)?.backupDependency).toBe(true);
        expect(byId.get(artBackupOnly.artifactId)?.blockingReasons).toEqual([
          'backup_snapshot_dependency',
        ]);
        expect(byId.get(artOrphan.artifactId)?.decision).toBe('DELETE_CANDIDATE');
        expect(byId.get(artOrphan.artifactId)?.blockingReasons).toEqual([]);

        // Legal/operational hold blocks even unreferenced orphan artifact!
        const heldGcPlan = await evaluateArtifactGcPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          heldArtifactIds: [artOrphan.artifactId],
        });
        const heldOrphan = heldGcPlan.result.candidates.find(
          (c) => c.artifactVersionId === artOrphan.artifactId,
        );
        expect(heldOrphan?.decision).toBe('BLOCKED');
        expect(heldOrphan?.blockingReasons).toContain('legal_or_operational_hold_active');

        // Verify GC plan NEVER deleted any blob on disk!
        await expect(
          temp.store.readVerified(artOrphan.storageRef, artOrphan.contentHash),
        ).resolves.toBeInstanceOf(Uint8Array);

        // 11) listBackupSnapshots & listRecoveryDrills (QueryAuthorizedView + tenant isolation)
        const snapshotsList = await listBackupSnapshots(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
        });
        expect(snapshotsList.result).toHaveLength(1);
        expect(snapshotsList.result[0]?.snapshotId).toBe(backup.result.snapshotId);

        const drillsList = await listRecoveryDrills(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
        });
        expect(drillsList.result).toHaveLength(2);
        expect(drillsList.result.map((d) => d.verdict)).toEqual([
          'REARM_CANDIDATE',
          'KEEP_STOPPED',
        ]);

        // Cross-tenant listing returns zero records from Company A
        const tenantBDrills = await listRecoveryDrills(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
        });
        expect(tenantBDrills.result).toEqual([]);
      });
    } finally {
      await rm(temp.dir, { recursive: true, force: true });
    }
  });

  it('detects tampered blobs & post-backup feed drift inside executeDisasterRecoveryDrill as KEEP_STOPPED and reconciles acknowledged cuts cleanly', async () => {
    const temp = await createTempArtifactStore();
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'DR Drift & Integrity Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-dr-drift',
        });
        const bus = new CommandBus(pool);

        const t1 = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'drift-task-1',
          title: 'Artifact Task',
          steps: [{ stepKey: 's1', title: 'Step 1' }],
        });
        const art = await writeAndRegisterArtifact({
          bus,
          store: temp.store,
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: t1.result.taskId,
          logicalId: 'critical-blob',
          content: 'immutable-dr-content',
          idempotencyKey: 'drift-art-1',
        });

        const backup = await createVerifiedBackupSnapshot(bus, temp.store, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'drift-backup-1',
        });

        // Record a post-backup commercial fact (drifts 'usage' feed after backup)
        await recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'drift-post-backup-fact',
          provider: 'stripe',
          providerAccount: 'acct_drift',
          eventKey: 'evt_post_backup_1',
          kind: 'CASH_IN',
          amountMinor: 50_000n,
          currency: 'USD',
          currencyExponent: 2,
          evidenceRef: 'stripe:ch_post_backup',
        });

        await stopCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'drift-stop',
          reason: 'DR drift check',
        });

        // Tamper blob on disk after backup
        const savedBlob = await readFile(join(temp.dir, art.storageRef));
        await writeFile(join(temp.dir, art.storageRef), 'TAMPERED-POST-BACKUP');

        const failedDrill = await executeDisasterRecoveryDrill(bus, temp.store, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'drift-drill-1',
          backupSnapshotId: backup.result.snapshotId,
          externalAnchorEpoch: 2,
          reconciliationInventoryRef: 'dr:inv-drift-1',
        });
        expect(failedDrill.result.verdict).toBe('KEEP_STOPPED');
        expect(failedDrill.result.guards.objectsVerified).toBe(false);
        expect(failedDrill.result.objectVerificationErrors.length).toBeGreaterThan(0);
        expect(failedDrill.result.feedReconciliation.usage.reconciled).toBe(false);
        expect(failedDrill.result.feedReconciliation.approval_idempotency.reconciled).toBe(false);
        expect(failedDrill.result.blockingReasons).toContain('guard_failed:objectsVerified');
        expect(failedDrill.result.blockingReasons).toContain('unreconciled_feed:usage');
        expect(failedDrill.result.blockingReasons).toContain(
          'unreconciled_feed:approval_idempotency',
        );

        // Restore blob and pass acknowledged usage + approval_idempotency feed cuts -> REARM_CANDIDATE!
        await writeFile(join(temp.dir, art.storageRef), savedBlob);
        const liveUsageSha = failedDrill.result.feedReconciliation.usage.liveSha256;
        const liveApprovalIdempotencySha =
          failedDrill.result.feedReconciliation.approval_idempotency.liveSha256;
        const reconciledDrill = await executeDisasterRecoveryDrill(bus, temp.store, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'drift-drill-2',
          backupSnapshotId: backup.result.snapshotId,
          externalAnchorEpoch: 5,
          reconciliationInventoryRef: 'dr:inv-drift-2',
          reconciledFeedCuts: {
            usage: {
              reconciled: true,
              sha256: liveUsageSha,
              note: 'Reconciled post-backup Stripe CASH_IN evt_post_backup_1',
            },
            approval_idempotency: {
              reconciled: true,
              sha256: liveApprovalIdempotencySha,
              note: 'Reconciled post-backup ReconcileFact receipt for evt_post_backup_1',
            },
          },
        });
        expect(reconciledDrill.result.verdict).toBe('REARM_CANDIDATE');
        expect(reconciledDrill.result.guards.objectsVerified).toBe(true);
        expect(reconciledDrill.result.feedReconciliation.usage.reconciled).toBe(true);
        expect(reconciledDrill.result.feedReconciliation.approval_idempotency.reconciled).toBe(
          true,
        );
        expect(reconciledDrill.result.blockingReasons).toEqual([]);
      });
    } finally {
      await rm(temp.dir, { recursive: true, force: true });
    }
  });
});
