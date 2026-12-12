import { createHash, randomUUID } from 'node:crypto';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  assignExperimentSamples,
  completeExperiment,
  computeEmptyCapabilityBaselineHash,
  createExperiment,
  decideChangeProposal,
  evaluateExperimentReport,
  executeExperimentAssignment,
  promoteMemory,
  proposeChange,
  proposeMemory,
  queryHybridRag,
  recordCapabilityEvaluation,
  recordExperimentOutcome,
  registerCapabilityVersion,
  registerExperimentVariant,
  revokeMemoryOrSource,
  runSandboxedRdTask,
  verifyChangeCandidate,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  DockerSandboxRunner,
  HOLDOUT_NEWS_BATCH_V1,
  LocalArtifactStore,
  ManagedMcpGateway,
  SandboxedCodingRuntimeAdapter,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  createTask,
  openEnvelope,
  rearmCompany,
  registerArtifact,
  runMigrations,
  stopCompany,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  FileExternalEpochAnchor,
  createEphemeralPgRestoreTarget,
  createPostBackupReconciliationBundle,
  createVerifiedBackupSnapshot,
  executeDisasterRecoveryDrill,
  recordCommercialFact,
  resolveDefaultDrAnchorDir,
  restoreFromBackupBundle,
  runOfflineReplayDebug,
  type ExternalRecoveryEpochAnchorPort,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const DEFAULT_QUOTA = {
  maxAgents: 8,
  maxRequests: 8,
  maxQueued: 16,
  maxWaitMs: 5_000,
} as const;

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
  expect(caught).toBeInstanceOf(OpcError);
  const opcErr = caught as OpcError;
  expect(opcErr.code).toBe(expectedCode);
  return opcErr;
}

async function countDeniedAudits(
  pool: TestPool,
  cid: CompanyId,
  targetType?: string,
): Promise<number> {
  const res =
    targetType !== undefined
      ? await pool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.audit_log
           WHERE company_id = $1 AND decision = 'DENY' AND target_type = $2`,
          [cid, targetType],
        )
      : await pool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.audit_log
           WHERE company_id = $1 AND decision = 'DENY'`,
          [cid],
        );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

describe('Batch 2 Hardening (M3-M4 CrossVerify Remediation: 0008, B2 F-001, F-002, F-004, F-005, F-006)', () => {
  it('Migration 0008: upgrades cleanly over populated dual-tenant 0000-0007 DB, is idempotent, backfills DR rearm flags, and introduces ZERO PostgreSQL RLS', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-m0008-upg-'));
    const pre0008Dir = join(tempBase, 'migrations-pre0008');
    await mkdir(pre0008Dir, { recursive: true });
    const allMigrationFiles = (await readdir(REPO_MIGRATIONS_DIR))
      .filter((f) => f.endsWith('.sql'))
      .sort();
    const pre0008Files = allMigrationFiles.filter((f) => f < '0008_');
    for (const file of pre0008Files) {
      await copyFile(join(REPO_MIGRATIONS_DIR, file), join(pre0008Dir, file));
    }

    // Verify 0008 SQL contains zero PostgreSQL RLS statements (reserved for Phase 8).
    const sql0008 = await readFile(
      join(REPO_MIGRATIONS_DIR, '0008_tier1_tier2_hardening.sql'),
      'utf8',
    );
    expect(sql0008).not.toMatch(/ROW\s+LEVEL\s+SECURITY/i);
    expect(sql0008).not.toMatch(/CREATE\s+POLICY/i);

    try {
      await withIsolatedTestDb(pre0008Dir, async (pool) => {
        const bus = new CommandBus(pool);
        const compA = await bootstrapCompany(pool, {
          companyName: 'Pre-0008 Tenant A',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'upg-boot-a',
        });
        const compB = await bootstrapCompany(pool, {
          companyName: 'Pre-0008 Tenant B',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'upg-boot-b',
        });

        // Seed a stopped tenant A with a KEEP_STOPPED drill directly in 0000-0007 schema
        await pool.query(
          `UPDATE opc.company_guard
           SET stopped = true, stop_epoch = 2, recovery_epoch = 3
           WHERE company_id = $1`,
          [compA.companyId],
        );
        const snapIdA = randomUUID();
        await pool.query(
          `INSERT INTO opc.backup_snapshot (
             company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
             manifest_storage_ref, manifest_sha256, artifact_count,
             feed_cuts_json, created_by_principal_id
           ) VALUES ($1, $2, 1, 0, 'blobs/aa/stub', $3, 0, '{}'::jsonb, $4)`,
          [compA.companyId, snapIdA, sha256Hex('stub-a'), compA.founderPrincipalId],
        );
        await pool.query(
          `INSERT INTO opc.recovery_drill (
             company_id, id, backup_snapshot_id, prior_recovery_epoch,
             external_anchor_epoch, new_recovery_epoch, rpo_ms, rto_ms,
             guards_json, feed_reconciliation_json, verdict,
             reconciliation_inventory_ref, executed_by_principal_id
           ) VALUES ($1, $2, $3, 0, 2, 3, 0, 10, '{}'::jsonb, '{}'::jsonb, 'KEEP_STOPPED', 'dr:pre0008-keep', $4)`,
          [compA.companyId, randomUUID(), snapIdA, compA.founderPrincipalId],
        );

        // Seed an active task directly in 0000-0007 schema before upgrade
        const preTaskId = randomUUID();
        await pool.query(
          `INSERT INTO opc.task (
             company_id, id, created_by_principal_id, title, goal, status
           ) VALUES ($1, $2, $3, 'Pre-0008 Task B', '', 'DRAFT')`,
          [compB.companyId, preTaskId, compB.founderPrincipalId],
        );

        // Apply 0008 via runMigrations (verifies 0000-0007 checksums preserved!)
        const migRes = await runMigrations(pool, REPO_MIGRATIONS_DIR);
        expect(migRes.applied[0]).toBe('0008_tier1_tier2_hardening.sql');

        // Re-execute raw 0008 SQL directly to prove 100% DDL idempotency
        await pool.query(sql0008);

        // Post-upgrade CommandBus operations work seamlessly on upgraded DB
        await createTask(bus, {
          companyId: compB.companyId,
          actorPrincipalId: compB.founderPrincipalId,
          idempotencyKey: 'upg-post-0008-task-b',
          title: 'Post-0008 Task B',
          steps: [{ stepKey: 's1', title: 'Step 1' }],
        });

        // Backfill verification: stopped Tenant A with KEEP_STOPPED drill has requires_dr_rearm = true
        const guardARes = await pool.query<{
          readonly requires_dr_rearm: boolean;
          readonly dr_required_recovery_epoch: string | null;
        }>(
          'SELECT requires_dr_rearm, dr_required_recovery_epoch FROM opc.company_guard WHERE company_id = $1',
          [compA.companyId],
        );
        expect(guardARes.rows[0]?.requires_dr_rearm).toBe(true);
        expect(guardARes.rows[0]?.dr_required_recovery_epoch).toBe('3');

        // Active Tenant B has requires_dr_rearm = false
        const guardBRes = await pool.query<{ readonly requires_dr_rearm: boolean }>(
          'SELECT requires_dr_rearm FROM opc.company_guard WHERE company_id = $1',
          [compB.companyId],
        );
        expect(guardBRes.rows[0]?.requires_dr_rearm).toBe(false);

        // Dual-tenant composite PK on opc.system_scope_baseline allows same scope_ref across two tenants
        const sharedScope = 'packages/runtime/src/context';
        await pool.query(
          `INSERT INTO opc.system_scope_baseline (
             company_id, scope_ref, current_baseline_hash, active_release_ref, registered_by_principal_id
           ) VALUES ($1, $2, $3, 'rel:a-v1', $4), ($5, $2, $6, 'rel:b-v1', $7)`,
          [
            compA.companyId,
            sharedScope,
            sha256Hex('base-a'),
            compA.founderPrincipalId,
            compB.companyId,
            sha256Hex('base-b'),
            compB.founderPrincipalId,
          ],
        );

        // Zero RLS across the entire opc schema
        const rlsRes = await pool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'opc' AND c.relrowsecurity = true`,
        );
        expect(Number.parseInt(rlsRes.rows[0]!.cnt, 10)).toBe(0);
      });
    } finally {
      await rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('B2 F-001 & F-002: enforces DR rearm verdict/inventory/cycle state, independent empty PG16 + artifact store restore, post-backup memory revocation replay, crash-retry anchor handover, and permanent source fencing', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-b2-dr-'));
    const sourceArtDir = join(tempBase, 'source-artifacts');
    const anchorDir = join(tempBase, 'external-epoch-anchor');
    await mkdir(sourceArtDir, { recursive: true });

    const cleanupFns: Array<() => Promise<void>> = [];
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const sourceStore = new LocalArtifactStore(sourceArtDir);
        const embedder = new DeterministicEmbeddingProvider();
        const epochAnchor = new FileExternalEpochAnchor(anchorDir);

        const seeded = await bootstrapCompany(pool, {
          companyName: 'DR Failover Hardening Corp',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-dr-boot',
        });
        const reviewer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-dr-reviewer',
          kind: 'human',
          name: 'Memory Reviewer',
          permissions: ['step.verify', 'view.query'],
        });

        // 1. Ordinary operational stop -> rearm works cleanly with expectedStopEpoch alone
        const ordStop1 = await stopCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-ord-stop-1',
          reason: 'Routine maintenance',
        });
        const ordRearm1 = await rearmCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-ord-rearm-1',
          expectedStopEpoch: ordStop1.result.stopEpoch,
          approvalRef: 'appr:ord-1',
        });
        expect(ordRearm1.result.stopped).toBe(false);

        // 2. Seed rich tenant state BEFORE backup: envelope, task, artifact, commercial fact, promoted memory M1
        const env = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-dr-env',
          accountId: seeded.budgetAccountId,
          label: 'DR Ops Envelope',
          capMicroUsd: microUsd(5_000_000n),
        });
        const task = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-dr-task',
          title: 'Pre-Backup Critical Task',
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 's1', title: 'Produce deliverable' }],
        });
        const artBytes = 'IMMUTABLE-PRE-BACKUP-DELIVERABLE-BYTES-2026';
        const storedArt = await sourceStore.writeContent({
          companyId: seeded.companyId,
          logicalId: 'deliverables/critical-v1.txt',
          bytes: artBytes,
        });
        await registerArtifact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-dr-art',
          taskId: task.result.taskId,
          logicalId: 'deliverables/critical-v1.txt',
          contentHash: storedArt.contentHash,
          storageRef: storedArt.storageRef,
          byteLength: BigInt(storedArt.byteLength),
        });
        await recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-dr-fact',
          provider: 'stripe',
          providerAccount: 'acct_dr',
          eventKey: 'evt_dr_pre_backup_1',
          kind: 'CASH_IN',
          amountMinor: 99_00n,
          currency: 'USD',
          currencyExponent: 2,
          evidenceRef: 'stripe:ch_dr_1',
        });
        const memProposed = await proposeMemory(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-dr-mem-prop',
          scopeRef: 'company:shared',
          purpose: 'dr-runbook',
          rightsRef: 'internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Sensitive Post-Backup Revoked Memory',
          contentText: 'topsecret999 dr post backup revocation verification payload',
          sourceRef: 'doc:post-backup-revoked-secret',
        });
        await verifyMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'b2-dr-mem-ver',
          memoryId: memProposed.result.memory.memoryId,
          verdict: 'PASS',
        });
        await promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-dr-mem-prom',
          memoryId: memProposed.result.memory.memoryId,
        });

        // Take verified backup snapshot B1 (while M1 is still PROMOTED!)
        const backup = await createVerifiedBackupSnapshot(bus, sourceStore, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-dr-backup-1',
        });
        expect(backup.result.artifactCount).toBe(1);

        // 3. POST-BACKUP: Revoke memory M1 so the revocation tombstone did NOT exist in B1!
        await revokeMemoryOrSource(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-dr-post-backup-revoke',
          memoryId: memProposed.result.memory.memoryId,
          reason: 'GDPR erasure issued after backup snapshot',
        });

        // 4. Fail-closed checks:
        // (a) Missing drDeps -> restoreVerified=false, objectsVerified=false, KEEP_STOPPED
        const noDepsDrill = await executeDisasterRecoveryDrill(bus, sourceStore, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-drill-no-deps',
          backupSnapshotId: backup.result.snapshotId,
          externalAnchorEpoch: 1,
          reconciliationInventoryRef: 'dr:inv-no-deps',
        });
        expect(noDepsDrill.result.verdict).toBe('KEEP_STOPPED');
        expect(noDepsDrill.result.restoreVerified).toBe(false);
        expect(noDepsDrill.result.guards.objectsVerified).toBe(false);
        expect(noDepsDrill.result.guards.externalAnchorCurrent).toBe(false);

        // B2 F-001: rearmCompany MUST reject after KEEP_STOPPED drill EVEN with matching epoch + inventory!
        await expectOpcErrorCode(
          rearmCompany(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-rearm-after-keep-stopped',
            expectedStopEpoch: noDepsDrill.result.stopEpochAfterDrill,
            expectedRecoveryEpoch: noDepsDrill.result.newRecoveryEpoch,
            reconciliationInventoryRef: 'dr:inv-no-deps',
            approvalRef: 'appr:should-fail',
          }),
          'FORBIDDEN',
        );

        // (b) Non-independent restore target (same source pool + same artifact store) -> KEEP_STOPPED
        const sameTargetDrill = await executeDisasterRecoveryDrill(
          bus,
          sourceStore,
          {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-drill-same-target',
            backupSnapshotId: backup.result.snapshotId,
            externalAnchorEpoch: noDepsDrill.result.newRecoveryEpoch,
            reconciliationInventoryRef: 'dr:inv-same-target',
          },
          {
            epochAnchor,
            restoreTarget: {
              pool,
              artifactStore: sourceStore,
              targetId: 'same-source-db',
            },
            permanentFailover: false,
          },
        );
        expect(sameTargetDrill.result.verdict).toBe('KEEP_STOPPED');
        expect(sameTargetDrill.result.restoreVerified).toBe(false);
        expect(sameTargetDrill.result.blockingReasons).toContain('restore_target_db_not_independent');
        expect(sameTargetDrill.result.blockingReasons).toContain(
          'restore_target_artifact_store_not_independent',
        );

        // (c) Crash-retry test: simulate crash AFTER Step 2 external anchor advance (before Step 3 restore)!
        const epochBeforeCrash = await epochAnchor.readAnchorEpoch(seeded.companyId);
        await expect(
          executeDisasterRecoveryDrill(
            bus,
            sourceStore,
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-drill-crash-after-anchor',
              backupSnapshotId: backup.result.snapshotId,
              externalAnchorEpoch: epochBeforeCrash + 2,
              reconciliationInventoryRef: 'dr:inv-crash',
            },
            {
              epochAnchor,
              createRestoreTarget: async () => {
                throw new Error('SIMULATED_CRASH_AFTER_ANCHOR_ADVANCE');
              },
            },
          ),
        ).rejects.toThrow(/SIMULATED_CRASH_AFTER_ANCHOR_ADVANCE/);

        const epochAfterCrash = await epochAnchor.readAnchorEpoch(seeded.companyId);
        expect(epochAfterCrash).toBeGreaterThan(epochBeforeCrash);

        // Stale retry below persisted external anchor MUST fail with CONFLICT_CAS!
        await expectOpcErrorCode(
          executeDisasterRecoveryDrill(
            bus,
            sourceStore,
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-drill-stale-after-crash',
              backupSnapshotId: backup.result.snapshotId,
              externalAnchorEpoch: epochBeforeCrash,
              reconciliationInventoryRef: 'dr:inv-stale-retry',
            },
            { epochAnchor },
          ),
          'CONFLICT_CAS',
        );

        // 5a. B2 F-008 Crash-after-target-restore test: Target A commits its local restore, then
        //     process crashes BEFORE Step 4 source finalization & Step 5 external authority handover!
        const liveApprovalSha =
          sameTargetDrill.result.feedReconciliation.approval_idempotency.liveSha256;
        const abortedTargetA = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_aborted_a',
        });
        if (abortedTargetA.cleanup !== undefined) {
          cleanupFns.push(abortedTargetA.cleanup);
        }

        await expect(
          executeDisasterRecoveryDrill(
            bus,
            sourceStore,
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-drill-crash-after-target-a',
              backupSnapshotId: backup.result.snapshotId,
              externalAnchorEpoch: epochAfterCrash,
              reconciliationInventoryRef: 'dr:inv-aborted-a',
              approvalRef: 'appr:aborted-a',
              reconciledFeedCuts: {
                approval_idempotency: {
                  reconciled: true,
                  sha256: liveApprovalSha,
                  note: 'Reconciled pre-crash',
                },
              },
            },
            {
              epochAnchor,
              restoreTarget: abortedTargetA,
              permanentFailover: true,
              onPhaseComplete: (phase) => {
                if (phase === 'target_restored') {
                  throw new Error('SIMULATED_CRASH_AFTER_TARGET_A_COMMIT');
                }
              },
            },
          ),
        ).rejects.toThrow(/SIMULATED_CRASH_AFTER_TARGET_A_COMMIT/);

        // Target A MUST remain INELIGIBLE to rearm even though it locally restored and committed!
        const abortedTargetABus = new CommandBus(abortedTargetA.pool);
        const abortedTargetAGuard = await abortedTargetA.pool.query<{
          readonly stop_epoch: string;
          readonly recovery_epoch: string;
          readonly dr_handover_completed: boolean;
        }>(
          'SELECT stop_epoch, recovery_epoch, dr_handover_completed FROM opc.company_guard WHERE company_id = $1',
          [seeded.companyId],
        );
        expect(abortedTargetAGuard.rows[0]?.dr_handover_completed).toBe(false);
        const abortedAStopEpoch = Number(abortedTargetAGuard.rows[0]!.stop_epoch);
        const abortedARecEpoch = Number(abortedTargetAGuard.rows[0]!.recovery_epoch);
        await expectOpcErrorCode(
          rearmCompany(
            abortedTargetABus,
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-aborted-a-rearm-blocked',
              expectedStopEpoch: abortedAStopEpoch,
              expectedRecoveryEpoch: abortedARecEpoch,
              reconciliationInventoryRef: 'dr:inv-aborted-a',
              approvalRef: 'appr:aborted-a-rearm',
            },
            { recoveryAuthority: epochAnchor },
          ),
          'CONFLICT_CAS',
        );

        // 5b. Execute REAL persistent independent PG16 + empty artifact store failover restore into Target B!
        const epochAfterAbortA = await epochAnchor.readAnchorEpoch(seeded.companyId);
        const persistentTarget = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_failover',
        });
        if (persistentTarget.cleanup !== undefined) {
          const cleanup = persistentTarget.cleanup;
          cleanupFns.push(cleanup);
        }
        const failoverDrill = await executeDisasterRecoveryDrill(
          bus,
          sourceStore,
          {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-drill-real-failover',
            backupSnapshotId: backup.result.snapshotId,
            externalAnchorEpoch: epochAfterAbortA,
            reconciliationInventoryRef: 'dr:inv-real-failover-2026',
            approvalRef: 'appr:dr-failover-exec',
            reconciledFeedCuts: {
              approval_idempotency: {
                reconciled: true,
                sha256: liveApprovalSha,
                note: 'Acknowledged post-backup memory revocation command receipt',
              },
            },
          },
          {
            epochAnchor,
            restoreTarget: persistentTarget,
            permanentFailover: true,
          },
        );

        expect(failoverDrill.result.verdict).toBe('REARM_CANDIDATE');
        expect(failoverDrill.result.restoreVerified).toBe(true);
        expect(failoverDrill.result.restoredTargetId).toBe(persistentTarget.targetId);
        expect(failoverDrill.result.restoredTargetDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(failoverDrill.result.replayedPostBackupRevocationCount).toBe(1);
        expect(failoverDrill.result.sourceFencedPermanently).toBe(true);
        expect(failoverDrill.result.newRecoveryEpoch).toBe(epochAfterAbortA + 1);
        const authorityAfterB = await epochAnchor.readAuthorityState(seeded.companyId);
        expect(authorityAfterB.recoveryEpoch).toBe(failoverDrill.result.newRecoveryEpoch);
        expect(authorityAfterB.activeOwnerTargetId).toBe(persistentTarget.targetId);
        expect(authorityAfterB.activeOwnerEpoch).toBe(failoverDrill.result.newRecoveryEpoch);

        // Even if someone manually forces dr_handover_completed = true on stale Target A, external
        // recovery authority owns Target B so Target A STILL CANNOT rearm (FORBIDDEN)!
        await abortedTargetA.pool.query(
          'UPDATE opc.company_guard SET dr_handover_completed = true WHERE company_id = $1',
          [seeded.companyId],
        );
        await expectOpcErrorCode(
          rearmCompany(
            abortedTargetABus,
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-aborted-a-rearm-superseded',
              expectedStopEpoch: abortedAStopEpoch,
              expectedRecoveryEpoch: abortedARecEpoch,
              reconciliationInventoryRef: 'dr:inv-aborted-a',
              approvalRef: 'appr:aborted-a-superseded',
            },
            { recoveryAuthority: epochAnchor },
          ),
          'FORBIDDEN',
        );

        // 6. Verify independent artifact store has the restored blob EVEN AFTER deleting source artifact dir!
        await rm(sourceArtDir, { recursive: true, force: true });
        const restoredArtBytes = await persistentTarget.artifactStore.readVerified(
          storedArt.storageRef,
          storedArt.contentHash,
        );
        expect(Buffer.from(restoredArtBytes).toString('utf8')).toBe(artBytes);

        // 7. Verify post-backup memory revocation replayed onto independent restored target DB -> 0 RAG hits!
        const targetBus = new CommandBus(persistentTarget.pool);
        const ragOnTarget = await queryHybridRag(targetBus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          queryText: 'topsecret999 dr post backup revocation verification payload',
        });
        expect(ragOnTarget.result.hits).toHaveLength(0);

        // 8. Old source site is PERMANENTLY FENCED and can NEVER be rearmed (prevents split-brain)!
        await expectOpcErrorCode(
          rearmCompany(
            bus,
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-old-source-rearm-blocked',
              expectedStopEpoch: failoverDrill.result.stopEpochAfterDrill,
              expectedRecoveryEpoch: failoverDrill.result.newRecoveryEpoch,
              reconciliationInventoryRef: 'dr:inv-real-failover-2026',
              approvalRef: 'appr:split-brain-attempt',
            },
            { recoveryAuthority: epochAnchor },
          ),
          'FORBIDDEN',
        );

        // 9. Restored target site enforces B2 F-001 DR rearm proof & external authority ownership!
        //    Missing recoveryAuthority on a persistent failover target MUST fail closed!
        await expectOpcErrorCode(
          rearmCompany(targetBus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-target-rearm-missing-authority',
            expectedStopEpoch: failoverDrill.result.stopEpochAfterDrill,
            expectedRecoveryEpoch: failoverDrill.result.newRecoveryEpoch,
            reconciliationInventoryRef: 'dr:inv-real-failover-2026',
            approvalRef: 'appr:missing-authority',
          }),
          'CONFLICT_CAS',
        );
        await expectOpcErrorCode(
          rearmCompany(
            targetBus,
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-target-rearm-missing-inv',
              expectedStopEpoch: failoverDrill.result.stopEpochAfterDrill,
              expectedRecoveryEpoch: failoverDrill.result.newRecoveryEpoch,
              approvalRef: 'appr:missing-inv',
            },
            { recoveryAuthority: epochAnchor },
          ),
          'CONFLICT_CAS',
        );
        await expectOpcErrorCode(
          rearmCompany(
            targetBus,
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-target-rearm-fake-inv',
              expectedStopEpoch: failoverDrill.result.stopEpochAfterDrill,
              expectedRecoveryEpoch: failoverDrill.result.newRecoveryEpoch,
              reconciliationInventoryRef: 'dr:inv-forged',
              approvalRef: 'appr:fake-inv',
            },
            { recoveryAuthority: epochAnchor },
          ),
          'CONFLICT_CAS',
        );

        const targetRearmed = await rearmCompany(
          targetBus,
          {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-target-rearm-ok',
            expectedStopEpoch: failoverDrill.result.stopEpochAfterDrill,
            expectedRecoveryEpoch: failoverDrill.result.newRecoveryEpoch,
            reconciliationInventoryRef: 'dr:inv-real-failover-2026',
            approvalRef: 'appr:target-rearm',
          },
          { recoveryAuthority: epochAnchor },
        );
        expect(targetRearmed.result.stopped).toBe(false);
        expect(targetRearmed.result.recoveryEpoch).toBe(failoverDrill.result.newRecoveryEpoch + 1);

        // Post-DR ordinary operational stop -> rearm succeeds WITHOUT needing a new DR drill (while preserving external authority check)!
        const targetBusWithAuthority = new CommandBus(persistentTarget.pool, {
          recoveryAuthority: epochAnchor,
        });
        const postDrStop = await stopCompany(targetBusWithAuthority, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-post-dr-ord-stop',
          reason: 'Ordinary maintenance after DR',
        });
        const postDrRearm = await rearmCompany(targetBusWithAuthority, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-post-dr-ord-rearm',
          expectedStopEpoch: postDrStop.result.stopEpoch,
          approvalRef: 'appr:post-dr-ord',
        });
        expect(postDrRearm.result.stopped).toBe(false);
      });
    } finally {
      for (const cleanup of cleanupFns) {
        await cleanup().catch(() => undefined);
      }
      await rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it('B2 F-002 CLI & F-008: enforces source-less opc dr restore reconciliation bundle gate, cross-process epoch lockfile, and continuous external authority split-brain fencing', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-b2-cli-fencing-'));
    const sourceArtDir = join(tempBase, 'source-artifacts');
    await mkdir(sourceArtDir, { recursive: true });

    const cleanupFns: Array<() => Promise<void>> = [];
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const sourceStore = new LocalArtifactStore(sourceArtDir);
        const embedder = new DeterministicEmbeddingProvider();

        const seeded = await bootstrapCompany(pool, {
          companyName: 'DR CLI & Authority Fencing Corp',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-cli-boot',
        });
        const reviewer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-cli-reviewer',
          kind: 'human',
          name: 'Memory Reviewer',
          permissions: ['step.verify', 'view.query'],
        });

        const memProposed = await proposeMemory(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-cli-mem-propose',
          scopeRef: 'company:shared',
          purpose: 'dr-runbook',
          rightsRef: 'internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Sensitive Post-Backup Revoked Memory',
          contentText: 'topsecret999 dr post backup revocation verification payload',
          sourceRef: 'doc:post-backup-revoked-secret',
        });
        await verifyMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'b2-cli-mem-verify',
          memoryId: memProposed.result.memory.memoryId,
          verdict: 'PASS',
        });
        await promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-cli-mem-promote',
          memoryId: memProposed.result.memory.memoryId,
        });

        const backup = await createVerifiedBackupSnapshot(bus, sourceStore, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-cli-backup-1',
        });

        const backupCopyDir = join(tempBase, 'backup-copy-artifacts');
        await mkdir(backupCopyDir, { recursive: true });
        const copyDirRecursive = async (src: string, dst: string): Promise<void> => {
          await mkdir(dst, { recursive: true });
          const entries = await readdir(src, { withFileTypes: true });
          for (const entry of entries) {
            const s = join(src, entry.name);
            const d = join(dst, entry.name);
            if (entry.isDirectory()) {
              await copyDirRecursive(s, d);
            } else {
              await copyFile(s, d);
            }
          }
        };
        await copyDirRecursive(sourceArtDir, backupCopyDir);
        const backupCopyStore = new LocalArtifactStore(backupCopyDir);

        // First: `opc dr restore` CLI WITHOUT `--reconciliation-bundle-file` MUST stay KEEP_STOPPED (cannot rearm)!
        const cliNoBundleTarget = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_cli_nobundle',
        });
        if (cliNoBundleTarget.cleanup !== undefined) {
          cleanupFns.push(cliNoBundleTarget.cleanup);
        }
        const cliNoBundleAnchorDir = join(tempBase, 'cli-nobundle-anchor');
        const cliNoBundleArtDir = join(tempBase, 'cli-nobundle-art');
        const cliNoBundleConnUrl = (
          cliNoBundleTarget.pool as unknown as { readonly options: { readonly connectionString: string } }
        ).options.connectionString;
        const cliNoBundleRes = await runCli(
          [
            'dr',
            'restore',
            '--backup-artifact-dir',
            backupCopyDir,
            '--manifest-ref',
            backup.result.manifestStorageRef,
            '--manifest-sha256',
            backup.result.manifestSha256,
            '--company-id',
            seeded.companyId,
            '--actor-principal-id',
            seeded.founderPrincipalId,
            '--external-anchor-epoch',
            '10',
            '--reconciliation-inventory-ref',
            'dr:inv-cli-nobundle',
            '--approval-ref',
            'appr:cli-nobundle',
            '--anchor-dir',
            cliNoBundleAnchorDir,
            '--target-db-url',
            cliNoBundleConnUrl,
            '--target-artifact-dir',
            cliNoBundleArtDir,
            '--target-id',
            'cli-nobundle-target',
            '--migrations-dir',
            REPO_MIGRATIONS_DIR,
          ],
          { pool },
        );
        expect(cliNoBundleRes.exitCode, cliNoBundleRes.stderr).toBe(0);
        const cliNoBundleData = JSON.parse(cliNoBundleRes.stdout) as {
          verdict: string;
          restoreVerified: boolean;
          stopEpochAfterDrill: number;
          newRecoveryEpoch: number;
          objectVerificationErrors: string[];
        };
        expect(cliNoBundleData.verdict).toBe('KEEP_STOPPED');
        expect(cliNoBundleData.restoreVerified).toBe(false);
        expect(cliNoBundleData.objectVerificationErrors).toContain(
          'missing_verified_post_backup_reconciliation_bundle',
        );
        // Target restored without verified reconciliation bundle MUST NOT rearm!
        await expectOpcErrorCode(
          rearmCompany(
            new CommandBus(cliNoBundleTarget.pool),
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-cli-nobundle-rearm-blocked',
              expectedStopEpoch: cliNoBundleData.stopEpochAfterDrill,
              expectedRecoveryEpoch: cliNoBundleData.newRecoveryEpoch,
              reconciliationInventoryRef: 'dr:inv-cli-nobundle',
              approvalRef: 'appr:cli-nobundle-rearm',
            },
            { recoveryAuthority: new FileExternalEpochAnchor(cliNoBundleAnchorDir) },
          ),
          'FORBIDDEN',
        );

        // Build a cryptographically verifiable post-backup reconciliation bundle carrying the archived revocation.
        const builtBundle = createPostBackupReconciliationBundle({
          companyId: seeded.companyId,
          backupSnapshotId: backup.result.snapshotId,
          capturedAtIso: new Date(Date.now() + 5_000).toISOString(),
          postBackupRevocations: [
            {
              revocationId: randomUUID(),
              targetRef: `memory:${memProposed.result.memory.memoryId}`,
              memoryId: memProposed.result.memory.memoryId,
              sourceRef: 'doc:post-backup-revoked-secret',
              revokedByPrincipalId: seeded.founderPrincipalId,
              reason: 'Archived revocation replayed after total source site loss',
              impactedRefs: [`memory:${memProposed.result.memory.memoryId}`],
            },
          ],
          reconciledFeedCuts: {},
        });
        const bundleFilePath = join(tempBase, 'reconciliation-bundle.json');
        await writeFile(bundleFilePath, builtBundle.canonicalJson, 'utf8');

        // `opc dr restore` CLI WITH tampered SHA-256 MUST fail closed!
        const cliTamperedRes = await runCli(
          [
            'dr',
            'restore',
            '--backup-artifact-dir',
            backupCopyDir,
            '--manifest-ref',
            backup.result.manifestStorageRef,
            '--manifest-sha256',
            backup.result.manifestSha256,
            '--company-id',
            seeded.companyId,
            '--actor-principal-id',
            seeded.founderPrincipalId,
            '--external-anchor-epoch',
            '10',
            '--reconciliation-inventory-ref',
            'dr:inv-cli-tampered',
            '--reconciliation-bundle-file',
            bundleFilePath,
            '--reconciliation-bundle-sha256',
            'f'.repeat(64),
            '--anchor-dir',
            join(tempBase, 'cli-tampered-anchor'),
            '--target-db-url',
            cliNoBundleConnUrl,
            '--target-artifact-dir',
            join(tempBase, 'cli-tampered-art'),
            '--migrations-dir',
            REPO_MIGRATIONS_DIR,
          ],
          { pool },
        );
        expect(cliTamperedRes.exitCode).toBe(1);

        // `opc dr restore` CLI WITH verified signed reconciliation bundle succeeds -> REARM_CANDIDATE + 0 RAG hits!
        const standaloneTarget = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_sourceless',
        });
        if (standaloneTarget.cleanup !== undefined) {
          cleanupFns.push(standaloneTarget.cleanup);
        }
        const standaloneAnchorDir = join(tempBase, 'standalone-anchor');
        const standaloneAnchor = new FileExternalEpochAnchor(standaloneAnchorDir);
        const agentAnchor = new FileExternalEpochAnchor(join(tempBase, 'agent-attempt-anchor'));
        // Principals lacking company.stop/company.rearm grants MUST be rejected with FORBIDDEN on source-less restore, leaving target DB rolled back cleanly.
        await expectOpcErrorCode(
          restoreFromBackupBundle({
            backupArtifactStore: backupCopyStore,
            manifestStorageRef: backup.result.manifestStorageRef,
            expectedManifestSha256: backup.result.manifestSha256,
            companyId: seeded.companyId,
            actorPrincipalId: reviewer.result.principalId,
            externalAnchorEpoch: 10,
            reconciliationInventoryRef: 'dr:inv-unauthorized-forbidden',
            approvalRef: 'appr:unauthorized-forbidden',
            reconciliationBundle: builtBundle.bundle,
            expectedReconciliationBundleSha256: builtBundle.bundleSha256,
            epochAnchor: agentAnchor,
            restoreTarget: standaloneTarget,
            migrationsDir: REPO_MIGRATIONS_DIR,
          }),
          'FORBIDDEN',
        );

        const standaloneArtDir = join(tempBase, 'standalone-cli-art');
        const standaloneConnUrl = (
          standaloneTarget.pool as unknown as { readonly options: { readonly connectionString: string } }
        ).options.connectionString;
        const standaloneCliRes = await runCli(
          [
            'dr',
            'restore',
            '--backup-artifact-dir',
            backupCopyDir,
            '--manifest-ref',
            backup.result.manifestStorageRef,
            '--manifest-sha256',
            backup.result.manifestSha256,
            '--company-id',
            seeded.companyId,
            '--actor-principal-id',
            seeded.founderPrincipalId,
            '--external-anchor-epoch',
            '10',
            '--reconciliation-inventory-ref',
            'dr:inv-sourceless-2026',
            '--reconciliation-bundle-file',
            bundleFilePath,
            '--reconciliation-bundle-sha256',
            builtBundle.bundleSha256,
            '--approval-ref',
            'appr:sourceless-restore',
            '--anchor-dir',
            standaloneAnchorDir,
            '--target-db-url',
            standaloneConnUrl,
            '--target-artifact-dir',
            standaloneArtDir,
            '--target-id',
            'standalone-target-a',
            '--migrations-dir',
            REPO_MIGRATIONS_DIR,
          ],
          { pool },
        );
        expect(standaloneCliRes.exitCode, standaloneCliRes.stderr).toBe(0);
        const standaloneRes = JSON.parse(standaloneCliRes.stdout) as {
          verdict: string;
          restoreVerified: boolean;
          replayedPostBackupRevocationCount: number;
          newRecoveryEpoch: number;
          stopEpochAfterDrill: number;
        };
        expect(standaloneRes.verdict).toBe('REARM_CANDIDATE');
        expect(standaloneRes.restoreVerified).toBe(true);
        expect(standaloneRes.replayedPostBackupRevocationCount).toBe(1);
        expect(standaloneRes.newRecoveryEpoch).toBe(11);

        const standaloneBus = new CommandBus(standaloneTarget.pool, {
          recoveryAuthority: standaloneAnchor,
        });
        const standaloneRag = await queryHybridRag(standaloneBus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          queryText: 'topsecret999 dr post backup revocation verification payload',
        });
        expect(standaloneRag.result.hits).toHaveLength(0);
        const standaloneRearm = await rearmCompany(standaloneBus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-sourceless-rearm-ok',
          expectedStopEpoch: standaloneRes.stopEpochAfterDrill,
          expectedRecoveryEpoch: standaloneRes.newRecoveryEpoch,
          reconciliationInventoryRef: 'dr:inv-sourceless-2026',
          approvalRef: 'appr:sourceless-rearm',
        });
        expect(standaloneRearm.result.stopped).toBe(false);
        // Active Site A can run protected mutations while it owns the external recovery authority!
        const siteATask = await createTask(standaloneBus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-site-a-active-task',
          title: 'Active Site A Task',
          goal: 'Verify Site A writes succeed while owning external authority',
          steps: [
  {
    stepKey: 's1',
    title: 'S1',
    executionTier: 'T0',
    capabilityRef: 'text.dedupe_lines',
    input: { text: 'sample\nsample' },
  },
],
        });
        expect(siteATask.result.status).toBe('DRAFT');

        // B2 F-008: Concurrent cross-instance anchor serialization via atomic lockfile!
        const anchorInst1 = new FileExternalEpochAnchor(standaloneAnchorDir);
        const anchorInst2 = new FileExternalEpochAnchor(standaloneAnchorDir);
        const authorityAfterSiteARearm = await anchorInst1.readAuthorityState(seeded.companyId);
        expect(authorityAfterSiteARearm.activeOwnerTargetId).toBe('standalone-target-a');
        expect(authorityAfterSiteARearm.activeOwnerEpoch).toBe(standaloneRearm.result.recoveryEpoch);

        // Standalone recovery into Site B while Site A is STILL RUNNING:
        // (1) Without priorActiveOwnerFencedConfirmationRef -> verdict MUST be KEEP_STOPPED (AND advancing
        //     the external authority IMMEDIATELY fences Site A's CommandBus against split-brain writes!)
        const siteBTarget = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_site_b_unfenced',
        });
        if (siteBTarget.cleanup !== undefined) {
          cleanupFns.push(siteBTarget.cleanup);
        }
        const siteBUnfencedRes = await restoreFromBackupBundle({
          backupArtifactStore: backupCopyStore,
          manifestStorageRef: backup.result.manifestStorageRef,
          expectedManifestSha256: backup.result.manifestSha256,
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          externalAnchorEpoch: authorityAfterSiteARearm.recoveryEpoch,
          reconciliationInventoryRef: 'dr:inv-site-b-unfenced',
          approvalRef: 'appr:site-b-unfenced',
          reconciliationBundle: builtBundle.bundle,
          expectedReconciliationBundleSha256: builtBundle.bundleSha256,
          epochAnchor: anchorInst2,
          restoreTarget: siteBTarget,
          migrationsDir: REPO_MIGRATIONS_DIR,
        });
        expect(siteBUnfencedRes.verdict).toBe('KEEP_STOPPED');
        expect(siteBUnfencedRes.guards.oldSiteFenced).toBe(false);

        // Site A (whose local company_guard.stopped === false!) is IMMEDIATELY fenced on protected mutations!
        await expectOpcErrorCode(
          createTask(standaloneBus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-site-a-split-brain-blocked',
            title: 'Split-Brain Task Attempt',
            goal: 'Must fail FENCING_EPOCH_STALE after external authority moved',
            steps: [
  {
    stepKey: 's1',
    title: 'S1',
    executionTier: 'T0',
    capabilityRef: 'text.dedupe_lines',
    input: { text: 'sample\nsample' },
  },
],
          }),
          'FENCING_EPOCH_STALE',
        );

        // (2) With explicit priorActiveOwnerFencedConfirmationRef + verified bundle -> Site C claims authority cleanly!
        const siteCTarget = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_site_c_fenced',
        });
        if (siteCTarget.cleanup !== undefined) {
          cleanupFns.push(siteCTarget.cleanup);
        }
        const [e1, e2] = await Promise.all([
          anchorInst1.advanceAnchorEpoch(seeded.companyId, siteBUnfencedRes.newRecoveryEpoch + 1),
          anchorInst2.advanceAnchorEpoch(seeded.companyId, siteBUnfencedRes.newRecoveryEpoch + 1),
        ]);
        expect(Math.max(e1, e2)).toBe(siteBUnfencedRes.newRecoveryEpoch + 1);
        const siteCRes = await restoreFromBackupBundle({
          backupArtifactStore: backupCopyStore,
          manifestStorageRef: backup.result.manifestStorageRef,
          expectedManifestSha256: backup.result.manifestSha256,
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          externalAnchorEpoch: Math.max(e1, e2),
          reconciliationInventoryRef: 'dr:inv-site-c-fenced',
          approvalRef: 'appr:site-c-fenced',
          priorActiveOwnerFencedConfirmationRef: 'ops:fence-confirmed-site-a',
          reconciliationBundle: builtBundle.bundle,
          expectedReconciliationBundleSha256: builtBundle.bundleSha256,
          epochAnchor: anchorInst1,
          restoreTarget: siteCTarget,
          migrationsDir: REPO_MIGRATIONS_DIR,
        });
        expect(siteCRes.verdict).toBe('REARM_CANDIDATE');
        const siteCBus = new CommandBus(siteCTarget.pool, { recoveryAuthority: anchorInst1 });
        const siteCRearm = await rearmCompany(siteCBus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-site-c-rearm-ok',
          expectedStopEpoch: siteCRes.stopEpochAfterDrill,
          expectedRecoveryEpoch: siteCRes.newRecoveryEpoch,
          reconciliationInventoryRef: 'dr:inv-site-c-fenced',
          approvalRef: 'appr:site-c-rearm',
        });
        expect(siteCRearm.result.stopped).toBe(false);
        const siteCTask = await createTask(siteCBus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-site-c-active-task',
          title: 'Active Site C Task',
          goal: 'Verify new authoritative owner runs cleanly',
          steps: [
  {
    stepKey: 's1',
    title: 'S1',
    executionTier: 'T0',
    capabilityRef: 'text.dedupe_lines',
    input: { text: 'sample\nsample' },
  },
],
        });
        expect(siteCTask.result.status).toBe('DRAFT');

        // B2 S2 F-002: Protected mutations on a recorded failover site WITHOUT recoveryAuthority MUST fail closed!
        const unanchoredFailoverBus = new CommandBus(siteCTarget.pool);
        await expectOpcErrorCode(
          createTask(unanchoredFailoverBus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-site-c-unanchored-blocked',
            title: 'Unanchored Failover Mutation',
            steps: [
  {
    stepKey: 's1',
    title: 'S1',
    executionTier: 'T0',
    capabilityRef: 'text.dedupe_lines',
    input: { text: 'sample\nsample' },
  },
],
          }),
          'FENCING_EPOCH_STALE',
        );

        // B2 S2 F-002: Direct-DB CLI mutation on fenced Site A WITH recoveryAuthority / OPC_DR_ANCHOR_DIR MUST fail closed!
        const prevAnchorEnv = process.env['OPC_DR_ANCHOR_DIR'];
        process.env['OPC_DR_ANCHOR_DIR'] = standaloneAnchorDir;
        try {
          const fencedCliTask = await runCli(
            [
              'task',
              'create',
              '--token',
              seeded.founderToken!,
              '--title',
              'Fenced CLI Task',
              '--idempotency-key',
              'b2-site-a-cli-fenced',
            ],
            { pool: standaloneTarget.pool },
          );
          expect(fencedCliTask.exitCode).toBe(1);
          expect(JSON.parse(fencedCliTask.stderr)).toMatchObject({
            error: { code: 'FENCING_EPOCH_STALE' },
          });
        } finally {
          if (prevAnchorEnv === undefined) {
            delete process.env['OPC_DR_ANCHOR_DIR'];
          } else {
            process.env['OPC_DR_ANCHOR_DIR'] = prevAnchorEnv;
          }
        }
      });
    } finally {
      for (const cleanup of cleanupFns) {
        await cleanup().catch(() => undefined);
      }
      await rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it('B2 S2 R2 (F-001, F-003, F-004, F-005, F-008): enforces REPEATABLE READ backups, in-flight commit fencing, resumable rearm crash recovery, persistent prior-owner confirmation across retries, and ownership-safe lockfile', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-b2-s2r2-'));
    const sourceArtDir = join(tempBase, 'source-art');
    const anchorDir = join(tempBase, 'anchor');
    await mkdir(sourceArtDir, { recursive: true });

    const cleanupFns: Array<() => Promise<void>> = [];
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const anchor = new FileExternalEpochAnchor(anchorDir);
        const bus = new CommandBus(pool, { recoveryAuthority: anchor });
        const sourceStore = new LocalArtifactStore(sourceArtDir);

        const seeded = await bootstrapCompany(pool, {
          companyName: 'DR S2R2 Edge Hardening Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-s2r2-boot',
        });

        // F-001: Verify REPEATABLE READ transaction isolation is honored by CommandBus & createVerifiedBackupSnapshot.
        const isoCheck = await bus.execute<{ readonly isolation: string }>({
          command: 'QueryAuthorizedView',
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          isolationLevel: 'REPEATABLE READ',
          payload: { action: 'check_isolation_level' },
          handler: async (tx) => {
            const res = await tx.client.query<{ readonly level: string }>(
              `SELECT current_setting('transaction_isolation') AS level`,
            );
            return { result: { isolation: res.rows[0]!.level } };
          },
        });
        expect(isoCheck.result.isolation).toBe('repeatable read');

        // Take REPEATABLE READ backup snapshot
        const backup = await createVerifiedBackupSnapshot(bus, sourceStore, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-s2r2-bkp',
        });

        const builtBundle = createPostBackupReconciliationBundle({
          companyId: seeded.companyId,
          backupSnapshotId: backup.result.snapshotId,
          capturedAtIso: new Date(Date.now() + 5_000).toISOString(),
          postBackupRevocations: [],
          reconciledFeedCuts: {},
        });

        // Restore Site A and rearm it so it becomes active owner at epoch 2.
        const siteATarget = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_s2r2_site_a',
        });
        if (siteATarget.cleanup !== undefined) {
          cleanupFns.push(siteATarget.cleanup);
        }
        const siteARestore = await restoreFromBackupBundle({
          backupArtifactStore: sourceStore,
          manifestStorageRef: backup.result.manifestStorageRef,
          expectedManifestSha256: backup.result.manifestSha256,
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          externalAnchorEpoch: 1,
          reconciliationInventoryRef: 'dr:inv-s2r2-a',
          approvalRef: 'appr:s2r2-a',
          reconciliationBundle: builtBundle.bundle,
          expectedReconciliationBundleSha256: builtBundle.bundleSha256,
          epochAnchor: anchor,
          restoreTarget: siteATarget,
          migrationsDir: REPO_MIGRATIONS_DIR,
        });
        expect(siteARestore.verdict).toBe('REARM_CANDIDATE');

        // F-004a: Read-only authority (missing advanceActiveOwnerEpoch) MUST be rejected on failover rearm!
        await expectOpcErrorCode(
          rearmCompany(
            new CommandBus(siteATarget.pool),
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-s2r2-no-writer',
              expectedStopEpoch: siteARestore.stopEpochAfterDrill,
              expectedRecoveryEpoch: siteARestore.newRecoveryEpoch,
              reconciliationInventoryRef: 'dr:inv-s2r2-a',
              approvalRef: 'appr:s2r2-no-writer',
            },
            {
              recoveryAuthority: {
                readAuthorityState: (cid) => anchor.readAuthorityState(cid),
              },
            },
          ),
          'CONFLICT_CAS',
        );

        // F-004b: Simulate crash/PG rollback AFTER advanceActiveOwnerEpoch advanced authority E -> E+1:
        // DB stays stopped at E while external authority already holds (Site A, E+1, previousActiveOwnerEpoch=E).
        // Retrying rearmCompany MUST resume cleanly and converge both sides to (Site A, E+1)!
        await anchor.advanceActiveOwnerEpoch(
          seeded.companyId,
          siteARestore.newRecoveryEpoch,
          siteATarget.targetId,
          siteARestore.newRecoveryEpoch + 1,
        );
        const stateAfterSimulatedCrash = await anchor.readAuthorityState(seeded.companyId);
        expect(stateAfterSimulatedCrash.recoveryEpoch).toBe(siteARestore.newRecoveryEpoch + 1);
        expect(stateAfterSimulatedCrash.previousActiveOwnerEpoch).toBe(siteARestore.newRecoveryEpoch);

        const siteABus = new CommandBus(siteATarget.pool, { recoveryAuthority: anchor });
        const resumedRearm = await rearmCompany(siteABus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-s2r2-resumed-rearm',
          expectedStopEpoch: siteARestore.stopEpochAfterDrill,
          expectedRecoveryEpoch: siteARestore.newRecoveryEpoch,
          reconciliationInventoryRef: 'dr:inv-s2r2-a',
          approvalRef: 'appr:s2r2-resumed',
        });
        expect(resumedRearm.result.stopped).toBe(false);
        expect(resumedRearm.result.recoveryEpoch).toBe(siteARestore.newRecoveryEpoch + 1);

        // F-003: Coordinate protected commit and authority advancement through the same per-company fence:
        // Start a slow protected mutation on Site A AND concurrently advance authority epoch; the authority
        // advancement MUST wait until the admitted commit finishes, and the NEXT mutation MUST fail FENCING_EPOCH_STALE!
        const eventsOrder: string[] = [];
        let markInHandler!: () => void;
        const enteredHandler = new Promise<void>((resolveReady) => {
          markInHandler = resolveReady;
        });
        const slowMutationPromise = siteABus.execute<{ readonly ok: boolean }>({
          command: 'CreateTask',
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-s2r2-inflight-fence',
          payload: { action: 'slow_protected_test' },
          handler: async () => {
            eventsOrder.push('mutation_entered');
            markInHandler();
            await new Promise((r) => setTimeout(r, 150));
            eventsOrder.push('mutation_finishing');
            return { result: { ok: true } };
          },
        });
        await enteredHandler;
        const advancePromise = anchor
          .advanceAnchorEpoch(seeded.companyId, resumedRearm.result.recoveryEpoch + 1)
          .then((epoch) => {
            eventsOrder.push('authority_advanced');
            return epoch;
          });
        const [mutRes, advancedEpoch] = await Promise.all([slowMutationPromise, advancePromise]);
        expect(mutRes.result.ok).toBe(true);
        expect(advancedEpoch).toBe(resumedRearm.result.recoveryEpoch + 1);
        expect(eventsOrder).toEqual(['mutation_entered', 'mutation_finishing', 'authority_advanced']);

        // Subsequent protected mutation on Site A is IMMEDIATELY fenced!
        await expectOpcErrorCode(
          createTask(siteABus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-s2r2-post-advance-blocked',
            title: 'Blocked after authority advance',
            steps: [
  {
    stepKey: 's1',
    title: 'S1',
    executionTier: 'T0',
    capabilityRef: 'text.dedupe_lines',
    input: { text: 'sample\nsample' },
  },
],
          }),
          'FENCING_EPOCH_STALE',
        );

        // F-005: Verify pendingPriorOwnerFencingTargetId persists across retries!
        // advanceAnchorEpoch displaced Site A and recorded pendingPriorOwnerFencingTargetId = siteATarget.targetId.
        const stateDisplaced = await anchor.readAuthorityState(seeded.companyId);
        expect(stateDisplaced.activeOwnerTargetId).toBeNull();
        expect(stateDisplaced.pendingPriorOwnerFencingTargetId).toBe(siteATarget.targetId);

        // Retry restore into fresh Site B WITHOUT priorActiveOwnerFencedConfirmationRef -> MUST STILL BE KEEP_STOPPED!
        const siteBRetryTarget = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_s2r2_retry_unconf',
        });
        if (siteBRetryTarget.cleanup !== undefined) {
          cleanupFns.push(siteBRetryTarget.cleanup);
        }
        const retryUnconfirmed = await restoreFromBackupBundle({
          backupArtifactStore: sourceStore,
          manifestStorageRef: backup.result.manifestStorageRef,
          expectedManifestSha256: backup.result.manifestSha256,
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          externalAnchorEpoch: advancedEpoch,
          reconciliationInventoryRef: 'dr:inv-s2r2-retry-unconfirmed',
          approvalRef: 'appr:s2r2-retry-unconfirmed',
          reconciliationBundle: builtBundle.bundle,
          expectedReconciliationBundleSha256: builtBundle.bundleSha256,
          epochAnchor: anchor,
          restoreTarget: siteBRetryTarget,
          migrationsDir: REPO_MIGRATIONS_DIR,
        });
        expect(retryUnconfirmed.verdict).toBe('KEEP_STOPPED');
        expect(retryUnconfirmed.guards.oldSiteFenced).toBe(false);
        expect(retryUnconfirmed.objectVerificationErrors).toContain(
          `prior_active_owner_not_confirmed_fenced:${siteATarget.targetId}`,
        );
        // Requirement STILL persists after the failed retry!
        const stateAfterRetry = await anchor.readAuthorityState(seeded.companyId);
        expect(stateAfterRetry.pendingPriorOwnerFencingTargetId).toBe(siteATarget.targetId);

        // Confirmed handover clears pendingPriorOwnerFencingTargetId and succeeds -> REARM_CANDIDATE!
        const siteCConfirmedTarget = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_s2r2_confirmed',
        });
        if (siteCConfirmedTarget.cleanup !== undefined) {
          cleanupFns.push(siteCConfirmedTarget.cleanup);
        }
        const confirmedRes = await restoreFromBackupBundle({
          backupArtifactStore: sourceStore,
          manifestStorageRef: backup.result.manifestStorageRef,
          expectedManifestSha256: backup.result.manifestSha256,
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          externalAnchorEpoch: retryUnconfirmed.newRecoveryEpoch,
          reconciliationInventoryRef: 'dr:inv-s2r2-confirmed',
          approvalRef: 'appr:s2r2-confirmed',
          priorActiveOwnerFencedConfirmationRef: 'ops:confirmed-site-a-powered-off',
          reconciliationBundle: builtBundle.bundle,
          expectedReconciliationBundleSha256: builtBundle.bundleSha256,
          epochAnchor: anchor,
          restoreTarget: siteCConfirmedTarget,
          migrationsDir: REPO_MIGRATIONS_DIR,
        });
        expect(confirmedRes.verdict).toBe('REARM_CANDIDATE');
        const stateAfterConfirm = await anchor.readAuthorityState(seeded.companyId);
        expect(stateAfterConfirm.activeOwnerTargetId).toBe(siteCConfirmedTarget.targetId);
        expect(stateAfterConfirm.pendingPriorOwnerFencingTargetId).toBeNull();
      });
    } finally {
      for (const cleanup of cleanupFns) {
        await cleanup().catch(() => undefined);
      }
      await rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it('B2 S2 R3 (F-002, F-003, F-008, F-011): shares default authority across entry points, renews live commit fence past leaseMs, reclaims dead stale locks race-free, and catches concurrent owner displacement during source-less restore', async () => {
    const tempBase = await mkdtemp(join(tmpdir(), 'opc-b2-s2r3-'));
    const anchorDir = join(tempBase, 'shared-anchors');
    const sourceArtDir = join(tempBase, 'source-art');
    await mkdir(sourceArtDir, { recursive: true });
    const cleanupFns: Array<() => Promise<void>> = [];

    try {
      // F-002: Canonical shared default authority path across CLI & server
      expect(resolveDefaultDrAnchorDir({}, tempBase)).toBe(resolve(tempBase, '.opc-dr-anchors'));
      expect(resolveDefaultDrAnchorDir({ OPC_DR_ANCHOR_DIR: anchorDir }, tempBase)).toBe(
        resolve(anchorDir),
      );

      // F-003: Live lock holder keeps fence exclusive well beyond lockLeaseMs via heartbeat + PID liveness
      const shortLeaseAnchorA = new FileExternalEpochAnchor(anchorDir, {
        lockLeaseMs: 300,
        lockAcquireTimeoutMs: 5_000,
      });
      const shortLeaseAnchorB = new FileExternalEpochAnchor(anchorDir, {
        lockLeaseMs: 300,
        lockAcquireTimeoutMs: 5_000,
      });
      const fakeCid = randomUUID() as CompanyId;
      const order: string[] = [];
      let holderEntered!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        holderEntered = r;
      });
      const longHolder = shortLeaseAnchorA.withCompanyFence(fakeCid, async () => {
        order.push('holder_start');
        holderEntered();
        // Hold well past lockLeaseMs (300ms -> 750ms) while contender tries to advance authority
        await new Promise((r) => setTimeout(r, 750));
        order.push('holder_end');
        return 'ok';
      });
      await enteredPromise;
      await new Promise((r) => setTimeout(r, 100));
      const contender = shortLeaseAnchorB.advanceAnchorEpoch(fakeCid, 5).then((ep) => {
        order.push('contender_advanced');
        return ep;
      });
      const [hRes, cEpoch] = await Promise.all([longHolder, contender]);
      expect(hRes).toBe('ok');
      expect(cEpoch).toBe(5);
      expect(order).toEqual(['holder_start', 'holder_end', 'contender_advanced']);

      // F-008: 4 concurrent contenders reclaiming a dead-PID expired lock serialize with maxConcurrentHolders === 1
      const deadLockCid = randomUUID() as CompanyId;
      const deadLockPath = join(anchorDir, `.${deadLockCid.toLowerCase()}.lock`);
      await writeFile(
        deadLockPath,
        JSON.stringify({
          token: 'dead-holder-token',
          pid: 999_999_999,
          host: hostname(),
          leaseMs: 300,
          acquiredAtIso: new Date(Date.now() - 60_000).toISOString(),
        }),
        'utf8',
      );
      const past = new Date(Date.now() - 60_000);
      await utimes(deadLockPath, past, past);

      let activeHolders = 0;
      let maxConcurrentHolders = 0;
      await Promise.all(
        Array.from({ length: 4 }, (_, idx) => {
          const inst = new FileExternalEpochAnchor(anchorDir, {
            lockLeaseMs: 300,
            lockAcquireTimeoutMs: 5_000,
          });
          return inst.withCompanyFence(deadLockCid, async () => {
            activeHolders += 1;
            maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
            await new Promise((r) => setTimeout(r, 40 + idx * 10));
            activeHolders -= 1;
          });
        }),
      );
      expect(maxConcurrentHolders).toBe(1);

      // F-002 CLI conflict check + F-011 concurrent owner displacement during source-less restore
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const sharedAnchor = new FileExternalEpochAnchor(anchorDir);
        const bus = new CommandBus(pool, { recoveryAuthority: sharedAnchor });
        const sourceStore = new LocalArtifactStore(sourceArtDir);
        const seeded = await bootstrapCompany(pool, {
          companyName: 'DR R3 Concurrent Owner Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-s2r3-boot',
        });
        const backup = await createVerifiedBackupSnapshot(bus, sourceStore, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-s2r3-bkp',
        });
        const builtBundle = createPostBackupReconciliationBundle({
          companyId: seeded.companyId,
          backupSnapshotId: backup.result.snapshotId,
          capturedAtIso: new Date(Date.now() + 5_000).toISOString(),
          postBackupRevocations: [],
          reconciledFeedCuts: {},
        });

        // F-002: CLI `opc dr restore` rejects conflicting --anchor-dir when recoveryAuthority / OPC_DR_ANCHOR_DIR is configured
        const conflictCli = await runCli(
          [
            'dr',
            'restore',
            '--backup-artifact-dir',
            sourceArtDir,
            '--manifest-ref',
            backup.result.manifestStorageRef,
            '--manifest-sha256',
            backup.result.manifestSha256,
            '--company-id',
            seeded.companyId,
            '--actor-principal-id',
            seeded.founderPrincipalId,
            '--external-anchor-epoch',
            '1',
            '--reconciliation-inventory-ref',
            'dr:inv-conflict',
            '--anchor-dir',
            join(tempBase, 'rogue-other-anchor'),
            '--target-db-url',
            'postgresql://opc:opc_dev_only@127.0.0.1:54329/postgres',
            '--target-artifact-dir',
            join(tempBase, 'unused-art'),
          ],
          { pool, recoveryAuthority: sharedAnchor },
        );
        expect(conflictCli.exitCode).toBe(1);
        expect(JSON.parse(conflictCli.stderr)).toMatchObject({
          error: { code: 'VALIDATION_ERROR' },
        });

        // F-011: Simulate Restore B claiming ownership at epoch 1 RIGHT BEFORE Restore A's write-ahead
        // advance executes (Restore A passed externalAnchorEpoch: 1 when epoch was initially 0/unowned).
        // Atomic fenced advanceAnchorEpochTransition MUST detect displaced owner 'concurrent-site-b'
        // and force Restore A to KEEP_STOPPED when priorActiveOwnerFencedConfirmationRef is absent!
        let injectedConcurrentOwner = false;
        const racingAnchor: ExternalRecoveryEpochAnchorPort = {
          readAnchorEpoch: (cid) => sharedAnchor.readAnchorEpoch(cid),
          readAuthorityState: (cid) => sharedAnchor.readAuthorityState(cid),
          advanceAnchorEpoch: (cid, minNext) => sharedAnchor.advanceAnchorEpoch(cid, minNext),
          advanceAnchorEpochTransition: async (cid, minNext) => {
            if (!injectedConcurrentOwner) {
              injectedConcurrentOwner = true;
              await sharedAnchor.advanceAnchorEpoch(cid, 1);
              await sharedAnchor.commitHandoverOwner(cid, 1, 'concurrent-site-b');
            }
            return await sharedAnchor.advanceAnchorEpochTransition(cid, minNext);
          },
          commitHandoverOwner: (cid, ep, tid) => sharedAnchor.commitHandoverOwner(cid, ep, tid),
          advanceActiveOwnerEpoch: (cid, exp, tid, next) =>
            sharedAnchor.advanceActiveOwnerEpoch(cid, exp, tid, next),
        };

        const restoreATarget = await createEphemeralPgRestoreTarget({
          sourcePool: pool,
          migrationsDir: REPO_MIGRATIONS_DIR,
          label: 'b2_s2r3_race_a',
        });
        if (restoreATarget.cleanup !== undefined) {
          cleanupFns.push(restoreATarget.cleanup);
        }
        const raceARes = await restoreFromBackupBundle({
          backupArtifactStore: sourceStore,
          manifestStorageRef: backup.result.manifestStorageRef,
          expectedManifestSha256: backup.result.manifestSha256,
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          externalAnchorEpoch: 1,
          reconciliationInventoryRef: 'dr:inv-race-a',
          approvalRef: 'appr:race-a',
          reconciliationBundle: builtBundle.bundle,
          expectedReconciliationBundleSha256: builtBundle.bundleSha256,
          epochAnchor: racingAnchor,
          restoreTarget: restoreATarget,
          migrationsDir: REPO_MIGRATIONS_DIR,
        });
        expect(raceARes.verdict).toBe('KEEP_STOPPED');
        expect(raceARes.guards.oldSiteFenced).toBe(false);
        expect(raceARes.objectVerificationErrors).toContain(
          'prior_active_owner_not_confirmed_fenced:concurrent-site-b',
        );
        const finalAuth = await sharedAnchor.readAuthorityState(seeded.companyId);
        expect(finalAuth.activeOwnerTargetId).toBeNull();
        expect(finalAuth.pendingPriorOwnerFencingTargetId).toBe('concurrent-site-b');
      });
    } finally {
      for (const cleanup of cleanupFns) {
        await cleanup().catch(() => undefined);
      }
      await rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it('B2 F-004: offline replay fails closed with MISSING_FIXTURE when expectedFixtureCalls omitted and rejects caller-supplied observedCalls via service & HTTP', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Replay Fail-Closed Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b2-rep-boot',
      });
      await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b2-rep-task',
        title: 'Recorded receipt task',
        steps: [{ stepKey: 's1', title: 'S1' }],
      });

      // 1. Omitting expectedFixtureCalls in OFFLINE_REPLAY MUST fail closed (MISSING_FIXTURE)
      const missingFixture = await runOfflineReplayDebug(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        mode: 'OFFLINE_REPLAY',
      });
      expect(missingFixture.result.valid).toBe(false);
      expect(missingFixture.result.allowed).toBe(false);
      expect(missingFixture.result.diverged).toBe(true);
      expect(missingFixture.result.divergenceIndex).toBe(0);
      expect(missingFixture.result.divergenceReason).toContain('MISSING_FIXTURE');
      expect(missingFixture.result.traceVerification).toEqual({
        matched: false,
        code: 'MISSING_FIXTURE',
        divergenceIndex: 0,
        reason: expect.stringContaining('expectedFixtureCalls'),
        verifiedCount: 0,
      });
      expect(missingFixture.result.blockingReasons).toContain('MISSING_FIXTURE');
      expect(missingFixture.result.verifiedCount).toBe(0);

      // 2. Supplying caller observedCalls MUST be rejected (VALIDATION_ERROR)
      await expectOpcErrorCode(
        runOfflineReplayDebug(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          mode: 'OFFLINE_REPLAY',
          observedCalls: [
            {
              tick: 1,
              key: 'spoofed',
              operation: 'CreateTask',
              target: seeded.companyId,
              requestHash: 'a'.repeat(64),
              outcome: 'OBSERVED',
            },
          ],
          expectedFixtureCalls: [
            {
              tick: 1,
              key: 'spoofed',
              operation: 'CreateTask',
              target: seeded.companyId,
              requestHash: 'a'.repeat(64),
              outcome: 'OBSERVED',
            },
          ],
        }),
        'VALIDATION_ERROR',
      );

      // 3. INSPECT mode returns DB trace cleanly (verifiedCount = 0), and matching expectedFixtureCalls passes OFFLINE_REPLAY
      const inspected = await runOfflineReplayDebug(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        mode: 'INSPECT',
      });
      expect(inspected.result.valid).toBe(true);
      expect(inspected.result.verifiedCount).toBe(0);
      expect(inspected.result.observedCalls.length).toBeGreaterThan(0);

      const matched = await runOfflineReplayDebug(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        mode: 'OFFLINE_REPLAY',
        expectedFixtureCalls: inspected.result.observedCalls,
      });
      expect(matched.result.valid).toBe(true);
      expect(matched.result.diverged).toBe(false);
      expect(matched.result.verifiedCount).toBe(inspected.result.observedCalls.length);

      // 4. HTTP POST /api/replay/run rejects caller-supplied observedCalls with 400 VALIDATION_ERROR
      const app = createOpcServer({ pool, bus });
      try {
        const spoofHttp = await app.inject({
          method: 'POST',
          url: '/api/replay/run',
          headers: { authorization: `Bearer ${seeded.founderToken!}` },
          payload: {
            mode: 'OFFLINE_REPLAY',
            observedCalls: inspected.result.observedCalls,
            expectedFixtureCalls: inspected.result.observedCalls,
          },
        });
        expect(spoofHttp.statusCode).toBe(400);
        expect(spoofHttp.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      } finally {
        await app.close();
      }
    });
  });

  it('B2 F-005: enforces authoritative PostgreSQL capability_head baseline CAS on M3 evolution proposals and release decisions', async () => {
    const tempArtDir = await mkdtemp(join(tmpdir(), 'opc-b2-evo-'));
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempArtDir);
        const sandboxRunner = new DockerSandboxRunner();
        const codingRuntime = new SandboxedCodingRuntimeAdapter({ sandboxRunner, artifactStore });
        const mcpGateway = new ManagedMcpGateway();

        const seeded = await bootstrapCompany(pool, {
          companyName: 'Evolution Head CAS Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b2-evo-boot',
        });
        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-evo-prop',
          kind: 'agent',
          name: 'Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const impl = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-evo-impl',
          kind: 'agent',
          name: 'Implementer',
          permissions: ['org.request.route', 'view.query'],
        });
        const qa = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-evo-qa',
          kind: 'agent',
          name: 'QA Verifier',
          permissions: ['step.verify', 'view.query'],
        });

        const slug = 'tools.drift_guard_demo';
        const h0 = computeEmptyCapabilityBaselineHash(slug);

        // Wrong initial baseline hash is rejected at proposeChange!
        await expectOpcErrorCode(
          proposeChange(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: proposer.result.principalId,
            idempotencyKey: 'b2-evo-bad-h0',
            title: 'Stale baseline proposal',
            targetCapabilitySlug: slug,
            baselineHash: sha256Hex('fake-baseline'),
            touchedPaths: ['tools/news_deduper/dedupe_news.py'],
            costCapMicroUsd: microUsd(100_000n),
          }),
          'CONFLICT_CAS',
        );

        // Create TWO competing proposals P1 and P2 against initial empty head H0
        const p1 = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b2-evo-p1',
          title: 'Proposal 1 at H0',
          targetCapabilitySlug: slug,
          baselineHash: h0,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(100_000n),
        });
        const p2 = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b2-evo-p2',
          title: 'Proposal 2 at H0',
          targetCapabilitySlug: slug,
          baselineHash: h0,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(100_000n),
        });

        for (const [tag, prop] of [
          ['p1', p1.result.proposalId],
          ['p2', p2.result.proposalId],
        ] as const) {
          await runSandboxedRdTask(
            bus,
            { codingRuntime, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: impl.result.principalId,
              idempotencyKey: `b2-evo-rd-${tag}`,
              proposalId: prop,
              rdClientRequestKey: `rd-${tag}-${randomUUID()}`,
              capabilityKind: 'Tool',
              toolName: slug,
            },
          );
          const qaRes = await verifyChangeCandidate(
            bus,
            { sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: qa.result.principalId,
              idempotencyKey: `b2-evo-qa-${tag}`,
              proposalId: prop,
            },
          );
          expect(qaRes.result.verdict).toBe('PASS');
        }

        // Transition P1 to CANARY first (advancing opc.capability_head live hash from H0 -> H1),
        // then prove CANARY -> PROMOTE rejects stale historical H0 and accepts live head H1 (B2 F-006)!
        const p1Canary = await decideChangeProposal(
          bus,
          { mcpGateway, sandboxRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-evo-canary-p1',
            proposalId: p1.result.proposalId,
            decision: 'CANARY',
            currentBaselineHash: h0,
            reason: 'Canary P1 against live H0',
          },
        );
        expect(p1Canary.result.proposal.status).toBe('CANARY');
        const h1 = p1Canary.result.capabilityPublishResult!.version.contentHash;
        expect(h1).not.toBe(h0);

        await expectOpcErrorCode(
          decideChangeProposal(
            bus,
            { mcpGateway, sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-evo-promote-p1-stale-h0',
              proposalId: p1.result.proposalId,
              decision: 'PROMOTE',
              currentBaselineHash: h0,
              reason: 'Stale historical baseline H0 must be rejected when live head is H1',
            },
          ),
          'CONFLICT_CAS',
        );

        const p1Promoted = await decideChangeProposal(
          bus,
          { mcpGateway, sandboxRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b2-evo-promote-p1',
            proposalId: p1.result.proposalId,
            decision: 'PROMOTE',
            currentBaselineHash: h1,
            reason: 'Promote P1 cleanly against live canary head H1',
          },
        );
        expect(p1Promoted.result.proposal.status).toBe('ACTIVE');
        expect(p1Promoted.result.capabilityPublishResult!.version.contentHash).toBe(h1);

        // Attempt to promote P2 while passing stale currentBaselineHash: H0 MUST FAIL CONFLICT_CAS + DENY audit!
        const deniesBefore = await countDeniedAudits(pool, seeded.companyId, 'change_proposal');
        await expectOpcErrorCode(
          decideChangeProposal(
            bus,
            { mcpGateway, sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-evo-promote-p2-stale-h0',
              proposalId: p2.result.proposalId,
              decision: 'PROMOTE',
              currentBaselineHash: h0,
              reason: 'Stale caller lying with H0',
            },
          ),
          'CONFLICT_CAS',
        );
        expect(await countDeniedAudits(pool, seeded.companyId, 'change_proposal')).toBe(
          deniesBefore + 1,
        );

        // Even passing H1 for P2 (whose proposal baseline_hash is H0) MUST FAIL CONFLICT_CAS!
        await expectOpcErrorCode(
          decideChangeProposal(
            bus,
            { mcpGateway, sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'b2-evo-promote-p2-with-h1',
              proposalId: p2.result.proposalId,
              decision: 'CANARY',
              currentBaselineHash: h1,
              reason: 'P2 was authored against H0, not H1',
            },
          ),
          'CONFLICT_CAS',
        );

        // New proposal P3 omitting baselineHash binds authoritatively to live head H1!
        const p3 = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'b2-evo-p3-at-h1',
          title: 'Proposal 3 against live H1',
          targetCapabilitySlug: slug,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(100_000n),
        });
        expect(p3.result.baselineHash).toBe(h1);
      });
    } finally {
      await rm(tempArtDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it('B2 F-006: binds experiment outcomes to immutable experiment_arm_execution receipts over HTTP, blocks cross-arm & tampered costs/hashes, and blocks legacy unprovenanced outcomes from promotion', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Experiment Provenance Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b2-exp-boot',
      });
      const runner = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b2-exp-runner',
        kind: 'agent',
        name: 'Experiment Arm Runner',
        permissions: ['org.request.route', 'view.query'],
        issueApiToken: true,
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b2-exp-reviewer',
        kind: 'human',
        name: 'Cap Reviewer',
        permissions: ['step.verify', 'view.query'],
      });

      // Register & evaluate a pinned capability version for Arm C
      const regCap = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: runner.result.principalId,
        idempotencyKey: 'b2-exp-cap-reg',
        slug: 'tools.exp_pinned_v1',
        kind: 'Tool',
        contentHash: sha256Hex('pinned-tool-v1'),
        worstCaseCostMicroUsd: microUsd(1_000n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'b2-exp-cap-eval',
        capabilityVersionId: regCap.result.version.versionId,
        datasetRef: 'ds:pinned',
        datasetHash: sha256Hex('ds:pinned'),
        rubricHash: sha256Hex('rubric:pinned'),
        verdict: 'PASS',
      });

      // First verify an unconfigured server (NO armRunner & NO sandbox script) FAILS CLOSED with 0 receipts!
      const unconfiguredApp = createOpcServer({ pool, bus });
      let armRunnerCalls = 0;
      const app = createOpcServer({
        pool,
        bus,
        experimentArmRunner: {
          executeArm: async (req) => {
            armRunnerCalls += 1;
            if (req.armCode === 'ARM_A') {
              return {
                outputBytes: `trusted-run:ARM_A:${req.sampleKey}`,
                directInferenceMicroUsd: microUsd(50_000n),
                durationMs: 900,
              };
            }
            if (req.armCode === 'ARM_FAIL') {
              return {
                outputBytes: 'wrong-regression-output',
                toolSandboxMicroUsd: microUsd(500n),
                durationMs: 20,
              };
            }
            return {
              outputBytes: `trusted-run:ARM_C:${req.sampleKey}`,
              toolSandboxMicroUsd: microUsd(2_000n),
              durationMs: 40,
            };
          },
        },
        experimentOutputEvaluator: {
          evaluateOutput: ({ outputBytes }) =>
            String(outputBytes) === 'wrong-regression-output' ? 'FAIL' : 'PASS',
        },
      });
      const founderHeaders = { authorization: `Bearer ${seeded.founderToken!}` };
      const runnerHeaders = { authorization: `Bearer ${runner.result.apiToken!}` };

      try {
        const expRes = await app.inject({
          method: 'POST',
          url: '/api/experiments',
          headers: founderHeaders,
          payload: {
            name: 'Provenance Bound Experiment',
            protocolHash: sha256Hex('proto-prov'),
            datasetRef: HOLDOUT_NEWS_BATCH_V1.datasetId,
            holdoutHash: HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
            rubricHash: sha256Hex('rubric-prov'),
            idempotencyKey: 'b2-exp-create',
          },
        });
        expect(expRes.statusCode).toBe(201);
        const expId = (expRes.json() as { experimentId: string }).experimentId;

        const varARes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/variants`,
          headers: founderHeaders,
          payload: {
            armCode: 'ARM_A',
            role: 'BASELINE',
            namespaceKey: 'ns:prov:a',
            idempotencyKey: 'b2-exp-var-a',
          },
        });
        const varCRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/variants`,
          headers: founderHeaders,
          payload: {
            armCode: 'ARM_C',
            role: 'VARIANT',
            namespaceKey: 'ns:prov:c',
            capabilityId: regCap.result.capability.capabilityId,
            capabilityVersionId: regCap.result.version.versionId,
            idempotencyKey: 'b2-exp-var-c',
          },
        });
        const varFailRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/variants`,
          headers: founderHeaders,
          payload: {
            armCode: 'ARM_FAIL',
            role: 'VARIANT',
            namespaceKey: 'ns:prov:fail',
            idempotencyKey: 'b2-exp-var-fail',
          },
        });
        const varAId = (varARes.json() as { variantId: string }).variantId;
        const varCId = (varCRes.json() as { variantId: string }).variantId;
        const varFailId = (varFailRes.json() as { variantId: string }).variantId;

        const assignRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assign`,
          headers: founderHeaders,
          payload: { sampleKeys: ['s-1'], idempotencyKey: 'b2-exp-assign' },
        });
        const assignments = (
          assignRes.json() as { assignments: Array<{ assignmentId: string; variantId: string }> }
        ).assignments;
        const assignA = assignments.find((a) => a.variantId === varAId)!;
        const assignC = assignments.find((a) => a.variantId === varCId)!;
        const assignFail = assignments.find((a) => a.variantId === varFailId)!;

        // 0a. Unconfigured server (no armRunner & no runnable sandbox) MUST refuse to mint any receipt!
        const noRunnerRes = await unconfiguredApp.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assignments/${assignA.assignmentId}/execute`,
          headers: runnerHeaders,
          payload: { idempotencyKey: 'b2-exec-no-runner' },
        });
        expect(noRunnerRes.statusCode).toBe(400);
        expect(noRunnerRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        const receiptCntRes = await pool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.experiment_arm_execution WHERE company_id = $1',
          [seeded.companyId],
        );
        expect(Number(receiptCntRes.rows[0]!.cnt)).toBe(0);

        // 0b. Caller-supplied cost/duration/samplePayload overrides on /execute MUST be rejected with 400 VALIDATION_ERROR!
        const spoofCostExecRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assignments/${assignA.assignmentId}/execute`,
          headers: runnerHeaders,
          payload: {
            directInferenceMicroUsd: '1',
            durationMs: 1,
            idempotencyKey: 'b2-exec-spoof-cost',
          },
        });
        expect(spoofCostExecRes.statusCode).toBe(400);

        const spoofPayloadExecRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assignments/${assignA.assignmentId}/execute`,
          headers: runnerHeaders,
          payload: {
            samplePayload: { injected: true },
            idempotencyKey: 'b2-exec-spoof-sample-payload',
          },
        });
        expect(spoofPayloadExecRes.statusCode).toBe(400);
        expect(armRunnerCalls).toBe(0);

        // 0c. B2 F-010: View-only principal MUST fail FORBIDDEN BEFORE dispatching armRunner!
        const viewOnly = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-exp-view-only',
          kind: 'human',
          name: 'View Only Auditor',
          permissions: ['view.query'],
          issueApiToken: true,
        });
        const viewOnlyExecRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assignments/${assignA.assignmentId}/execute`,
          headers: { authorization: `Bearer ${viewOnly.result.apiToken!}` },
          payload: { idempotencyKey: 'b2-exec-view-only-blocked' },
        });
        expect(viewOnlyExecRes.statusCode).toBe(403);
        expect(armRunnerCalls).toBe(0);

        // 0d. B2 F-010: Stopped company MUST fail COMPANY_STOPPED BEFORE dispatching armRunner!
        const tempStop = await stopCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-exp-temp-stop',
          reason: 'Verify preflight stop check before runner dispatch',
        });
        const stoppedExecRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assignments/${assignA.assignmentId}/execute`,
          headers: runnerHeaders,
          payload: { idempotencyKey: 'b2-exec-stopped-blocked' },
        });
        expect(stoppedExecRes.statusCode).toBe(409);
        expect(stoppedExecRes.json()).toMatchObject({ error: { code: 'COMPANY_STOPPED' } });
        expect(armRunnerCalls).toBe(0);
        await rearmCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-exp-temp-rearm',
          expectedStopEpoch: tempStop.result.stopEpoch,
          approvalRef: 'appr:b2-exp-temp-rearm',
        });

        // 1. Missing executionId over HTTP -> 400 VALIDATION_ERROR
        const missingExecRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/outcomes`,
          headers: runnerHeaders,
          payload: {
            variantId: varAId,
            assignmentId: assignA.assignmentId,
            namespaceKey: 'ns:prov:a',
            verdict: 'PASS',
            idempotencyKey: 'b2-out-missing-exec',
          },
        });
        expect(missingExecRes.statusCode).toBe(400);

        // 2. Execute ARM_A via wired HTTP /execute (trusted runtime measures cost=50000, duration=900, verdict=PASS)
        const execARes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assignments/${assignA.assignmentId}/execute`,
          headers: runnerHeaders,
          payload: {
            idempotencyKey: 'b2-exec-a-1',
          },
        });
        expect(execARes.statusCode).toBe(201);
        const execA = execARes.json() as {
          executionId: string;
          outputSha256: string;
          evaluatedVerdict: string;
          directInferenceMicroUsd: string;
          durationMs: number;
          executionDigest: string;
        };
        expect(execA.outputSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(execA.evaluatedVerdict).toBe('PASS');
        expect(execA.directInferenceMicroUsd).toBe('50000');
        expect(execA.durationMs).toBe(900);
        expect(execA.executionDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(armRunnerCalls).toBe(1);

        // 2a. B2 F-010: Replaying the exact same idempotencyKey MUST return cached receipt WITHOUT re-running armRunner!
        const execAReplayRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assignments/${assignA.assignmentId}/execute`,
          headers: runnerHeaders,
          payload: { idempotencyKey: 'b2-exec-a-1' },
        });
        expect(execAReplayRes.statusCode).toBe(200);
        expect((execAReplayRes.json() as { executionId: string; replayed: boolean })).toMatchObject({
          executionId: execA.executionId,
          replayed: true,
        });
        expect(armRunnerCalls).toBe(1);

        // 2b. Execute ARM_FAIL -> evaluator returns FAIL; attempting to submit PASS MUST be rejected (403 FORBIDDEN)!
        const execFailRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assignments/${assignFail.assignmentId}/execute`,
          headers: runnerHeaders,
          payload: { idempotencyKey: 'b2-exec-fail-1' },
        });
        expect(execFailRes.statusCode).toBe(201);
        const execFail = execFailRes.json() as { executionId: string; evaluatedVerdict: string };
        expect(execFail.evaluatedVerdict).toBe('FAIL');

        const forgedPassOnFailRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/outcomes`,
          headers: runnerHeaders,
          payload: {
            variantId: varFailId,
            assignmentId: assignFail.assignmentId,
            executionId: execFail.executionId,
            namespaceKey: 'ns:prov:fail',
            verdict: 'PASS',
            idempotencyKey: 'b2-out-forged-pass-on-fail',
          },
        });
        expect(forgedPassOnFailRes.statusCode).toBe(403);
        expect(forgedPassOnFailRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // Recording truthful FAIL verdict succeeds!
        const truthfulFailRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/outcomes`,
          headers: runnerHeaders,
          payload: {
            variantId: varFailId,
            assignmentId: assignFail.assignmentId,
            executionId: execFail.executionId,
            namespaceKey: 'ns:prov:fail',
            verdict: 'FAIL',
            idempotencyKey: 'b2-out-truthful-fail',
          },
        });
        expect(truthfulFailRes.statusCode).toBe(201);

        // 3. Cross-arm replay: using ARM_A's executionId for ARM_C's outcome -> 403 FORBIDDEN + DENY audit!
        const deniesBeforeCrossArm = await countDeniedAudits(
          pool,
          seeded.companyId,
          'experiment_outcome',
        );
        const crossArmRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/outcomes`,
          headers: runnerHeaders,
          payload: {
            variantId: varCId,
            assignmentId: assignC.assignmentId,
            executionId: execA.executionId,
            namespaceKey: 'ns:prov:c',
            verdict: 'PASS',
            idempotencyKey: 'b2-out-cross-arm',
          },
        });
        expect(crossArmRes.statusCode).toBe(403);
        expect(crossArmRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, seeded.companyId, 'experiment_outcome'),
        ).toBe(deniesBeforeCrossArm + 1);

        // 4. Cost tampering relative to execution receipt -> 403 FORBIDDEN + DENY audit!
        const tamperedCostRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/outcomes`,
          headers: runnerHeaders,
          payload: {
            variantId: varAId,
            assignmentId: assignA.assignmentId,
            executionId: execA.executionId,
            namespaceKey: 'ns:prov:a',
            verdict: 'PASS',
            directInferenceMicroUsd: '1', // Tampered down from authoritative 50000!
            idempotencyKey: 'b2-out-tampered-cost',
          },
        });
        expect(tamperedCostRes.statusCode).toBe(403);
        expect(tamperedCostRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // 5. Output hash tampering -> 403 FORBIDDEN!
        const tamperedHashRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/outcomes`,
          headers: runnerHeaders,
          payload: {
            variantId: varAId,
            assignmentId: assignA.assignmentId,
            executionId: execA.executionId,
            namespaceKey: 'ns:prov:a',
            verdict: 'PASS',
            outputSha256: '0'.repeat(64),
            idempotencyKey: 'b2-out-tampered-hash',
          },
        });
        expect(tamperedHashRes.statusCode).toBe(403);

        // 6. Execute ARM_C via HTTP /execute and record authoritative outcomes (inheriting exact values from execution receipts!)
        const execCRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/assignments/${assignC.assignmentId}/execute`,
          headers: runnerHeaders,
          payload: {
            idempotencyKey: 'b2-exec-c-1',
          },
        });
        expect(execCRes.statusCode).toBe(201);
        const execC = execCRes.json() as {
          executionId: string;
          pinnedCapabilityVersionId: string | null;
        };
        expect(execC.pinnedCapabilityVersionId).toBe(regCap.result.version.versionId);

        const okOutA = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/outcomes`,
          headers: runnerHeaders,
          payload: {
            variantId: varAId,
            assignmentId: assignA.assignmentId,
            executionId: execA.executionId,
            namespaceKey: 'ns:prov:a',
            verdict: 'PASS',
            idempotencyKey: 'b2-out-a-ok',
          },
        });
        expect(okOutA.statusCode).toBe(201);
        expect(okOutA.json()).toMatchObject({
          executionId: execA.executionId,
          directInferenceMicroUsd: '50000',
          durationMs: 900,
        });

        const okOutC = await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/outcomes`,
          headers: runnerHeaders,
          payload: {
            variantId: varCId,
            assignmentId: assignC.assignmentId,
            executionId: execC.executionId,
            namespaceKey: 'ns:prov:c',
            verdict: 'PASS',
            idempotencyKey: 'b2-out-c-ok',
          },
        });
        expect(okOutC.statusCode).toBe(201);

        await app.inject({
          method: 'POST',
          url: `/api/experiments/${expId}/complete`,
          headers: founderHeaders,
          payload: { targetStatus: 'COMPLETED', idempotencyKey: 'b2-exp-complete' },
        });
        const reportRes = await app.inject({
          method: 'GET',
          url: `/api/experiments/${expId}/report`,
          headers: founderHeaders,
        });
        expect(reportRes.statusCode).toBe(200);
        expect(reportRes.json()).toMatchObject({
          unverifiedLegacyCount: 0,
          comparisons: expect.arrayContaining([
            expect.objectContaining({ armCode: 'ARM_C', promoteEligible: true }),
            expect.objectContaining({ armCode: 'ARM_FAIL', promoteEligible: false }),
          ]),
        });

        // 7. Legacy pre-0008 experiment_outcome row (execution_id IS NULL) MUST be flagged and blocked from promotion!
        const legExp = await createExperiment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-leg-exp',
          name: 'Legacy Unprovenanced Outcome Check',
          protocolHash: sha256Hex('proto-leg'),
          datasetRef: 'ds:leg',
          holdoutHash: sha256Hex('hold-leg'),
          rubricHash: sha256Hex('rub-leg'),
        });
        const legA = await registerExperimentVariant(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-leg-a',
          experimentId: legExp.result.experimentId,
          armCode: 'A',
          role: 'BASELINE',
          namespaceKey: 'ns:leg:a',
        });
        const legC = await registerExperimentVariant(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-leg-c',
          experimentId: legExp.result.experimentId,
          armCode: 'C',
          role: 'VARIANT',
          namespaceKey: 'ns:leg:c',
        });
        const legAssign = await assignExperimentSamples(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-leg-assign',
          experimentId: legExp.result.experimentId,
          sampleKeys: ['s-leg-1'],
        });
        const legAssignA = legAssign.result.assignments.find((a) => a.variantId === legA.result.variantId)!;
        const legAssignC = legAssign.result.assignments.find((a) => a.variantId === legC.result.variantId)!;

        // 7a. B2 F-006: Without outputEvaluator or expectedOutputSha256BySampleKey, even exit-0 nonempty
        //     output (or runner-claimed evaluatedVerdict='PASS') MUST fail closed to UNKNOWN (never PASS)!
        const unverifiedExec = await executeExperimentAssignment(
          bus,
          {
            armRunner: {
              executeArm: async () => ({
                outputBytes: 'unverified-nonempty-output',
                evaluatedVerdict: 'PASS',
                directInferenceMicroUsd: microUsd(10_000n),
                durationMs: 100,
              }),
            },
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: runner.result.principalId,
            idempotencyKey: 'b2-leg-exec-unverified-unknown',
            experimentId: legExp.result.experimentId,
            assignmentId: legAssignA.assignmentId,
          },
        );
        expect(unverifiedExec.result.evaluatedVerdict).toBe('UNKNOWN');

        // Baseline has valid provenance with trusted expectedOutputSha256BySampleKey; Variant C has a legacy execution_id IS NULL row!
        const legExecA = await executeExperimentAssignment(
          bus,
          {
            armRunner: {
              executeArm: async () => ({
                outputBytes: 'leg-arm-a-out',
                directInferenceMicroUsd: microUsd(50_000n),
                durationMs: 500,
              }),
            },
            expectedOutputSha256BySampleKey: {
              's-leg-1': sha256Hex('leg-arm-a-out'),
            },
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: runner.result.principalId,
            idempotencyKey: 'b2-leg-exec-a',
            experimentId: legExp.result.experimentId,
            assignmentId: legAssignA.assignmentId,
          },
        );
        expect(legExecA.result.evaluatedVerdict).toBe('PASS');
        await recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: runner.result.principalId,
          idempotencyKey: 'b2-leg-out-a',
          experimentId: legExp.result.experimentId,
          variantId: legA.result.variantId,
          assignmentId: legAssignA.assignmentId,
          executionId: legExecA.result.executionId,
          namespaceKey: 'ns:leg:a',
          verdict: 'PASS',
        });
        await pool.query(
          `INSERT INTO opc.experiment_outcome (
             company_id, id, experiment_id, variant_id, assignment_id, execution_id, revision, verdict,
             direct_inference_micro_usd, embedding_micro_usd, tool_sandbox_micro_usd,
             retry_failure_micro_usd, verification_micro_usd, duration_ms, human_minutes,
             recorded_by_principal_id
           ) VALUES ($1, $2, $3, $4, $5, NULL, 1, 'PASS', 0, 0, 100, 0, 0, 10, 0, $6)`,
          [
            seeded.companyId,
            randomUUID(),
            legExp.result.experimentId,
            legC.result.variantId,
            legAssignC.assignmentId,
            runner.result.principalId,
          ],
        );
        await completeExperiment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b2-leg-complete',
          experimentId: legExp.result.experimentId,
          targetStatus: 'COMPLETED',
        });

        const legReport = await evaluateExperimentReport(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          experimentId: legExp.result.experimentId,
        });
        expect(legReport.result.unverifiedLegacyCount).toBe(1);
        expect(legReport.result.comparisons[0]!.promoteEligible).toBe(false);
      } finally {
        await unconfiguredApp.close();
        await app.close();
      }
    });
  });
});
