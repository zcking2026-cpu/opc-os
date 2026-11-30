import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateOrgTreeSnapshot } from '../../packages/domain/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPgPool,
  createPrincipal,
  createTask,
  grantPermission,
  openEnvelope,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  addProjectMembership,
  createOrganization,
  getOrgTree,
  installInitialOrgBlueprint,
  listServiceContracts,
  registerServiceContract,
  reparentOrganization,
  setDirectCallPolicy,
  transitionOrganizationStatus,
} from '../../packages/org/src/index.js';
import {
  OpcError,
  microUsd,
  taskId,
  type OrgId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 5,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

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

describe('M2 Task 3: @opc/org Recursive Org Tree, Service Directory & Blueprint Installer', () => {
  it('installs the 6-department M2 blueprint, strips untrusted sourceSecrets/sourceGrants without leaking, and replays idempotently', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Blueprint Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-bp',
      });
      const bus = new CommandBus(pool);

      const grantCountBeforeRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      const grantCountBefore = Number(grantCountBeforeRes.rows[0]?.cnt ?? '0');

      const secretValueA = 'sk-super-secret-leak-sentinel-alpha-9991';
      const secretValueB = 'whsec-super-secret-leak-sentinel-beta-8882';
      const forbiddenGrantPerm = 'kernel.root.escalation';

      const installed = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'install-bp-1',
        sourceSecrets: {
          openaiApiKey: secretValueA,
          webhookSigningSecret: secretValueB,
        },
        sourceGrants: [
          { principalId: seeded.t0WorkerPrincipalId, permission: forbiddenGrantPerm },
          { principalId: seeded.founderPrincipalId, permission: 'company.stop' },
        ],
      });

      expect(installed.replayed).toBe(false);
      expect(installed.result.strippedSecretKeysCount).toBe(2);
      expect(installed.result.strippedSourceGrantsCount).toBe(2);

      const { executive, media, engineering, hr, finance, audit } = installed.result.orgs;
      expect(executive.id).toBe(seeded.rootOrgId);
      expect(executive.name).toBe('Executive');
      expect(executive.parentOrgId).toBeNull();
      expect(executive.depth).toBe(0);
      expect(executive.status).toBe('ACTIVE');

      for (const [dept, expectedName] of [
        [media, 'Media'],
        [engineering, 'Engineering'],
        [hr, 'HR'],
        [finance, 'Finance'],
        [audit, 'Audit'],
      ] as const) {
        expect(dept.name).toBe(expectedName);
        expect(dept.parentOrgId).toBe(executive.id);
        expect(dept.depth).toBe(1);
        expect(dept.status).toBe('ACTIVE');
        expect(dept.version).toBe(1);
      }

      // Verify getOrgTree returns canonical ordering (root first) and validates cleanly.
      const tree = await getOrgTree(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(tree.result.rootOrgId).toBe(executive.id);
      expect(tree.result.nodes).toHaveLength(6);
      expect(tree.result.nodes[0]?.id).toBe(executive.id);
      const snapshot = validateOrgTreeSnapshot(tree.result.nodes);
      expect(snapshot.rootOrgId).toBe(executive.id);

      // Zero secret leaks across all DB tables and returned result.
      const outboxRes = await pool.query('SELECT * FROM opc.outbox_event WHERE company_id = $1', [
        seeded.companyId,
      ]);
      const auditRes = await pool.query('SELECT * FROM opc.audit_log WHERE company_id = $1', [
        seeded.companyId,
      ]);
      const receiptRes = await pool.query(
        'SELECT * FROM opc.command_receipt WHERE company_id = $1',
        [seeded.companyId],
      );
      const orgRes = await pool.query('SELECT * FROM opc.organization WHERE company_id = $1', [
        seeded.companyId,
      ]);
      const combinedDump = JSON.stringify({
        result: installed.result,
        outbox: outboxRes.rows,
        audit: auditRes.rows,
        receipts: receiptRes.rows,
        orgs: orgRes.rows,
      });
      expect(combinedDump).not.toContain(secretValueA);
      expect(combinedDump).not.toContain(secretValueB);
      expect(combinedDump).not.toContain('openaiApiKey');
      expect(combinedDump).not.toContain('webhookSigningSecret');
      expect(combinedDump).not.toContain(forbiddenGrantPerm);

      // Zero unauthorized grant_record entries inserted from sourceGrants.
      const grantCountAfterRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(Number(grantCountAfterRes.rows[0]?.cnt ?? '0')).toBe(grantCountBefore);

      // Idempotent replay with same key.
      const replayed = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'install-bp-1',
        sourceSecrets: {
          openaiApiKey: secretValueA,
          webhookSigningSecret: secretValueB,
        },
        sourceGrants: [
          { principalId: seeded.t0WorkerPrincipalId, permission: forbiddenGrantPerm },
          { principalId: seeded.founderPrincipalId, permission: 'company.stop' },
        ],
      });
      expect(replayed.replayed).toBe(true);
      expect(replayed.result.orgs.media.id).toBe(media.id);

      // Reusing same key with mutated sourceSecrets -> IDEMPOTENCY_CONFLICT.
      await expectOpcErrorCode(
        installInitialOrgBlueprint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'install-bp-1',
          sourceSecrets: {
            openaiApiKey: 'different-secret',
          },
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // Structural idempotency with a fresh idempotencyKey does NOT duplicate any of the 6 orgs.
      const secondInstall = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'install-bp-2',
      });
      expect(secondInstall.replayed).toBe(false);
      expect(secondInstall.result.orgs.executive.id).toBe(executive.id);
      expect(secondInstall.result.orgs.media.id).toBe(media.id);
      expect(secondInstall.result.orgs.engineering.id).toBe(engineering.id);
      expect(secondInstall.result.orgs.hr.id).toBe(hr.id);
      expect(secondInstall.result.orgs.finance.id).toBe(finance.id);
      expect(secondInstall.result.orgs.audit.id).toBe(audit.id);

      const orgCountRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.organization WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(orgCountRes.rows[0]?.cnt).toBe('6');
    });
  });

  it('enforces single root, CAS versioning, cycle rejection, and dual-connection concurrent reparent race safety on PG16', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Org Race Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-race',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Foreign Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-foreign',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-race',
      });
      const { executive, media, engineering } = bp.result.orgs;

      const mediaEnvelope = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'open-env-media',
        accountId: seeded.budgetAccountId,
        orgId: media.id,
        ownerPrincipalId: seeded.founderPrincipalId,
        label: 'Media Env',
        capMicroUsd: microUsd(2_000_000n),
      });

      // Creating a second root (parentOrgId: null) is strictly rejected.
      await expectOpcErrorCode(
        createOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          parentOrgId: null as unknown as OrgId,
          name: 'Rogue Root',
          idempotencyKey: 'create-2nd-root',
        }),
        'VALIDATION_ERROR',
      );

      // Create 2nd-level sub-departments for 3+ level LCA hierarchy.
      const newsDesk = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: media.id,
        name: 'NewsDesk',
        mandate: 'Daily news drafting',
        policyRef: 'policy://media/newsdesk',
        ownerPrincipalId: seeded.founderPrincipalId,
        budgetEnvelopeId: mediaEnvelope.result.envelopeId,
        idempotencyKey: 'create-newsdesk',
      });
      expect(newsDesk.result.depth).toBe(2);
      expect(newsDesk.result.parentOrgId).toBe(media.id);
      expect(newsDesk.result.mandate).toBe('Daily news drafting');
      expect(newsDesk.result.policyRef).toBe('policy://media/newsdesk');
      expect(newsDesk.result.budgetEnvelopeId).toBe(mediaEnvelope.result.envelopeId);

      // Idempotent replay of createOrganization without explicit orgId returns exact same orgId.
      const newsDeskReplay = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: media.id,
        name: 'NewsDesk',
        mandate: 'Daily news drafting',
        policyRef: 'policy://media/newsdesk',
        ownerPrincipalId: seeded.founderPrincipalId,
        budgetEnvelopeId: mediaEnvelope.result.envelopeId,
        idempotencyKey: 'create-newsdesk',
      });
      expect(newsDeskReplay.replayed).toBe(true);
      expect(newsDeskReplay.result.id).toBe(newsDesk.result.id);

      // Cross-tenant parentOrgId -> NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        createOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          parentOrgId: otherCompany.rootOrgId,
          name: 'Cross Tenant Child',
          idempotencyKey: 'create-cross-tenant',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Cannot reparent root organization.
      await expectOpcErrorCode(
        reparentOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          targetOrgId: executive.id,
          newParentOrgId: media.id,
          expectedVersion: executive.version,
          idempotencyKey: 'reparent-root',
        }),
        'VALIDATION_ERROR',
      );

      // Cannot reparent to null or self.
      await expectOpcErrorCode(
        reparentOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          targetOrgId: media.id,
          newParentOrgId: null as unknown as OrgId,
          expectedVersion: media.version,
          idempotencyKey: 'reparent-to-null',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        reparentOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          targetOrgId: media.id,
          newParentOrgId: media.id,
          expectedVersion: media.version,
          idempotencyKey: 'reparent-to-self',
        }),
        'VALIDATION_ERROR',
      );

      // Cannot reparent Media under its own descendant NewsDesk (cycle).
      await expectOpcErrorCode(
        reparentOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          targetOrgId: media.id,
          newParentOrgId: newsDesk.result.id,
          expectedVersion: media.version,
          idempotencyKey: 'reparent-cycle-descendant',
        }),
        'VALIDATION_ERROR',
      );

      // Stale expectedVersion -> CONFLICT_CAS.
      await expectOpcErrorCode(
        reparentOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          targetOrgId: newsDesk.result.id,
          newParentOrgId: engineering.id,
          expectedVersion: 99,
          idempotencyKey: 'reparent-stale-cas',
        }),
        'CONFLICT_CAS',
      );

      // Review Focus #1: Dual-connection concurrent reparent race A -> B vs B -> A on real PG16!
      const orgA = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: executive.id,
        name: 'Branch-A',
        idempotencyKey: 'create-branch-a',
      });
      const orgB = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: executive.id,
        name: 'Branch-B',
        idempotencyKey: 'create-branch-b',
      });

      const poolOpts = pool.options;
      const connStr =
        poolOpts.connectionString ??
        `postgresql://${poolOpts.user ?? 'opc'}:${String(poolOpts.password ?? 'opc_dev_only')}@${poolOpts.host ?? '127.0.0.1'}:${String(poolOpts.port ?? 54329)}/${poolOpts.database ?? 'postgres'}`;
      const poolA = createPgPool(connStr);
      const poolB = createPgPool(connStr);

      try {
        const busA = new CommandBus(poolA);
        const busB = new CommandBus(poolB);

        const raceAB = await Promise.allSettled([
          reparentOrganization(busA, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            targetOrgId: orgA.result.id,
            newParentOrgId: orgB.result.id,
            expectedVersion: orgA.result.version,
            idempotencyKey: 'race-a-under-b',
          }),
          reparentOrganization(busB, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            targetOrgId: orgB.result.id,
            newParentOrgId: orgA.result.id,
            expectedVersion: orgB.result.version,
            idempotencyKey: 'race-b-under-a',
          }),
        ]);

        const fulfilled = raceAB.filter((r) => r.status === 'fulfilled');
        const rejected = raceAB.filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);

        const err = (rejected[0] as PromiseRejectedResult).reason;
        expect(err).toBeInstanceOf(OpcError);
        expect(['VALIDATION_ERROR', 'CONFLICT_CAS']).toContain((err as OpcError).code);

        // Concurrent CAS race on the SAME target org: 1 succeeds, 1 fails with CONFLICT_CAS.
        const orgC = await createOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          parentOrgId: executive.id,
          name: 'Branch-C',
          idempotencyKey: 'create-branch-c',
        });

        const sameTargetRace = await Promise.allSettled([
          reparentOrganization(busA, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            targetOrgId: orgC.result.id,
            newParentOrgId: media.id,
            expectedVersion: orgC.result.version,
            idempotencyKey: 'race-c-media',
          }),
          reparentOrganization(busB, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            targetOrgId: orgC.result.id,
            newParentOrgId: engineering.id,
            expectedVersion: orgC.result.version,
            idempotencyKey: 'race-c-eng',
          }),
        ]);

        expect(sameTargetRace.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const sameTargetRejected = sameTargetRace.filter((r) => r.status === 'rejected');
        expect(sameTargetRejected).toHaveLength(1);
        const casErr = (sameTargetRejected[0] as PromiseRejectedResult).reason;
        expect(casErr).toBeInstanceOf(OpcError);
        expect((casErr as OpcError).code).toBe('CONFLICT_CAS');
      } finally {
        await poolA.end();
        await poolB.end();
      }

      // Resulting tree must pass validateOrgTreeSnapshot with single root and zero cycles.
      const finalTree = await getOrgTree(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      const validated = validateOrgTreeSnapshot(finalTree.result.nodes);
      expect(validated.rootOrgId).toBe(executive.id);
    });
  });

  it('records matrix membership via addProjectMembership with ZERO grant_record rows and fails closed (FORBIDDEN) on unauthorized org commands', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Matrix Membership Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-matrix',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Matrix Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-matrix-other',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-matrix',
      });
      const { media, engineering } = bp.result.orgs;

      // Principal has ONLY view.query — no org.request.route or capability.publish.
      const memberRes = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-matrix-member',
        kind: 'human',
        name: 'Matrix-Contributor',
        orgId: media.id,
        permissions: ['view.query'],
      });
      const memberId = memberRes.result.principalId;

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-matrix-task',
        orgId: engineering.id,
        title: 'Cross-Org Matrix Project',
        steps: [{ stepKey: 's1', title: 'Step 1' }],
      });

      const grantsBeforeRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1 AND principal_id = $2',
        [seeded.companyId, memberId],
      );
      const grantsBefore = Number(grantsBeforeRes.rows[0]?.cnt ?? '0');
      expect(grantsBefore).toBe(1);

      const added = await addProjectMembership(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        principalId: memberId,
        role: 'cross_org_reviewer',
        idempotencyKey: 'add-pm-1',
      });

      expect(added.result.companyId).toBe(seeded.companyId);
      expect(added.result.taskId).toBe(taskRes.result.taskId);
      expect(added.result.principalId).toBe(memberId);
      expect(added.result.role).toBe('cross_org_reviewer');
      expect(added.result.active).toBe(true);

      // Idempotent replay of addProjectMembership without explicit membershipId.
      const addedReplay = await addProjectMembership(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        principalId: memberId,
        role: 'cross_org_reviewer',
        idempotencyKey: 'add-pm-1',
      });
      expect(addedReplay.replayed).toBe(true);
      expect(addedReplay.result.membershipId).toBe(added.result.membershipId);

      // Strictly ZERO grant_record rows added by addProjectMembership.
      const grantsAfterRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1 AND principal_id = $2',
        [seeded.companyId, memberId],
      );
      expect(Number(grantsAfterRes.rows[0]?.cnt ?? '0')).toBe(grantsBefore);

      // Duplicate active (taskId, principalId, role) with new key -> CONFLICT_CAS.
      await expectOpcErrorCode(
        addProjectMembership(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          principalId: memberId,
          role: 'cross_org_reviewer',
          idempotencyKey: 'add-pm-dup',
        }),
        'CONFLICT_CAS',
      );

      // Project member CANNOT execute unauthorized RouteOrgRequest or PublishCapability commands -> FORBIDDEN.
      await expectOpcErrorCode(
        createOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: memberId,
          parentOrgId: engineering.id,
          name: 'Unauthorized SubOrg',
          idempotencyKey: 'unauth-create-org',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        reparentOrganization(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: memberId,
          targetOrgId: media.id,
          newParentOrgId: engineering.id,
          expectedVersion: media.version,
          idempotencyKey: 'unauth-reparent',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        transitionOrganizationStatus(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: memberId,
          orgId: media.id,
          targetStatus: 'SUSPENDED',
          expectedVersion: media.version,
          idempotencyKey: 'unauth-suspend',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        setDirectCallPolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: memberId,
          sourceOrgId: media.id,
          targetOrgId: engineering.id,
          capabilityRef: 'code.review',
          policyVersion: 1,
          permitScope: 'read',
          maxCostMicroUsd: microUsd(100_000n),
          active: true,
          idempotencyKey: 'unauth-direct-policy',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        registerServiceContract(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: memberId,
          orgId: engineering.id,
          capabilityRef: 'unauth.cap',
          version: 1,
          inputSchema: {},
          outputSchema: {},
          requiredGrants: [],
          dataReturnScope: ['summary'],
          costModel: {},
          idempotencyKey: 'unauth-register-cap',
        }),
        'FORBIDDEN',
      );

      // Cross-tenant taskId/principalId rejected with NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        addProjectMembership(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          principalId: otherCompany.founderPrincipalId,
          role: 'intruder',
          idempotencyKey: 'add-pm-cross-tenant',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        addProjectMembership(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskId(randomUUID()),
          principalId: memberId,
          role: 'ghost_task',
          idempotencyKey: 'add-pm-missing-task',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('registers & lists service contracts and manages versioned direct call policies with strict tenant isolation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Directory A Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-dir-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Directory B Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-dir-b',
      });
      const bus = new CommandBus(pool);

      const bpA = await installInitialOrgBlueprint(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'bp-dir-a',
      });
      const bpB = await installInitialOrgBlueprint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'bp-dir-b',
      });
      const { media: mediaA, engineering: engA } = bpA.result.orgs;
      const { engineering: engB } = bpB.result.orgs;

      // Agent principal (even with capability.publish grant) cannot invoke PublishCapability -> FORBIDDEN.
      const agentRes = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'create-agent-cap',
        kind: 'agent',
        name: 'Publisher-Agent',
        orgId: engA.id,
        permissions: ['capability.publish'],
      });
      await expectOpcErrorCode(
        registerServiceContract(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentRes.result.principalId,
          orgId: engA.id,
          capabilityRef: 'agent.blocked.cap',
          version: 1,
          inputSchema: {},
          outputSchema: {},
          requiredGrants: [],
          dataReturnScope: ['summary'],
          costModel: {},
          idempotencyKey: 'agent-pub-1',
        }),
        'FORBIDDEN',
      );

      // Register v1 and v2 service contracts.
      const v1 = await registerServiceContract(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        orgId: engA.id,
        capabilityRef: 'repo.analyze',
        version: 1,
        inputSchema: { type: 'object', required: ['repoUrl'] },
        outputSchema: { type: 'object', required: ['summary'] },
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['summary', 'metrics'],
        costModel: { fixedMicroUsd: 5000 },
        acceptanceRef: 'rubric://eng/repo-analyze/v1',
        maintenanceOwnerId: companyA.t0WorkerPrincipalId,
        idempotencyKey: 'reg-cap-v1',
      });
      expect(v1.result.version).toBe(1);
      expect(v1.result.status).toBe('ACTIVE');
      expect(v1.result.requiredGrants).toEqual(['org.request.route']);
      expect(v1.result.dataReturnScope).toEqual(['summary', 'metrics']);
      expect(v1.result.maintenanceOwnerId).toBe(companyA.t0WorkerPrincipalId);

      // Idempotent replay of registerServiceContract without explicit serviceContractId.
      const v1Replay = await registerServiceContract(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        orgId: engA.id,
        capabilityRef: 'repo.analyze',
        version: 1,
        inputSchema: { type: 'object', required: ['repoUrl'] },
        outputSchema: { type: 'object', required: ['summary'] },
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['summary', 'metrics'],
        costModel: { fixedMicroUsd: 5000 },
        acceptanceRef: 'rubric://eng/repo-analyze/v1',
        maintenanceOwnerId: companyA.t0WorkerPrincipalId,
        idempotencyKey: 'reg-cap-v1',
      });
      expect(v1Replay.replayed).toBe(true);
      expect(v1Replay.result.serviceContractId).toBe(v1.result.serviceContractId);

      // Duplicate (capabilityRef, version) -> CONFLICT_CAS.
      await expectOpcErrorCode(
        registerServiceContract(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          orgId: engA.id,
          capabilityRef: 'repo.analyze',
          version: 1,
          inputSchema: {},
          outputSchema: {},
          requiredGrants: [],
          dataReturnScope: ['summary'],
          costModel: {},
          idempotencyKey: 'reg-cap-v1-dup',
        }),
        'CONFLICT_CAS',
      );

      const v2 = await registerServiceContract(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        orgId: engA.id,
        capabilityRef: 'repo.analyze',
        version: 2,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['summary', 'metrics', 'diff_stats'],
        costModel: { fixedMicroUsd: 8000 },
        idempotencyKey: 'reg-cap-v2',
      });
      expect(v2.result.version).toBe(2);

      // List contracts with filters & tenant isolation.
      const listed = await listServiceContracts(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        orgId: engA.id,
        capabilityRef: 'repo.analyze',
        status: 'ACTIVE',
      });
      expect(listed.result.map((c) => c.version)).toEqual([2, 1]);

      // Cross-tenant checks -> NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        registerServiceContract(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          orgId: engB.id,
          capabilityRef: 'cross.cap',
          version: 1,
          inputSchema: {},
          outputSchema: {},
          requiredGrants: [],
          dataReturnScope: ['summary'],
          costModel: {},
          idempotencyKey: 'reg-cap-cross-org',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        registerServiceContract(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          orgId: engA.id,
          capabilityRef: 'cross.owner',
          version: 1,
          inputSchema: {},
          outputSchema: {},
          requiredGrants: [],
          dataReturnScope: ['summary'],
          costModel: {},
          maintenanceOwnerId: companyB.founderPrincipalId,
          idempotencyKey: 'reg-cap-cross-owner',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        listServiceContracts(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          orgId: engB.id,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Direct call policies: validation, cross-tenant, version switch & single active policy enforcement.
      await expectOpcErrorCode(
        setDirectCallPolicy(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          sourceOrgId: mediaA.id,
          targetOrgId: mediaA.id,
          capabilityRef: 'repo.analyze',
          policyVersion: 1,
          permitScope: 'summary',
          maxCostMicroUsd: microUsd(100_000n),
          active: true,
          idempotencyKey: 'dcp-self',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        setDirectCallPolicy(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          sourceOrgId: mediaA.id,
          targetOrgId: engA.id,
          capabilityRef: 'repo.analyze',
          policyVersion: 1,
          permitScope: 'summary',
          maxCostMicroUsd: microUsd(-5n),
          active: true,
          idempotencyKey: 'dcp-neg-cost',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        setDirectCallPolicy(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          sourceOrgId: mediaA.id,
          targetOrgId: engB.id,
          capabilityRef: 'repo.analyze',
          policyVersion: 1,
          permitScope: 'summary',
          maxCostMicroUsd: microUsd(100_000n),
          active: true,
          idempotencyKey: 'dcp-cross-tenant',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      const dcp1 = await setDirectCallPolicy(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        sourceOrgId: mediaA.id,
        targetOrgId: engA.id,
        capabilityRef: 'repo.analyze',
        policyVersion: 1,
        permitScope: 'summary',
        maxCostMicroUsd: microUsd(100_000n),
        active: true,
        idempotencyKey: 'dcp-v1',
      });
      expect(dcp1.result.active).toBe(true);
      expect(dcp1.result.policyVersion).toBe(1);
      expect(dcp1.result.maxCostMicroUsd).toBe('100000');
      expect(dcp1.result.approvedByPrincipalId).toBe(companyA.founderPrincipalId);

      // Idempotent replay of setDirectCallPolicy without explicit policyId.
      const dcp1Replay = await setDirectCallPolicy(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        sourceOrgId: mediaA.id,
        targetOrgId: engA.id,
        capabilityRef: 'repo.analyze',
        policyVersion: 1,
        permitScope: 'summary',
        maxCostMicroUsd: microUsd(100_000n),
        active: true,
        idempotencyKey: 'dcp-v1',
      });
      expect(dcp1Replay.replayed).toBe(true);
      expect(dcp1Replay.result.policyId).toBe(dcp1.result.policyId);

      // Activating v2 atomically deactivates v1 so uq_direct_call_policy_active holds cleanly.
      const dcp2 = await setDirectCallPolicy(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        sourceOrgId: mediaA.id,
        targetOrgId: engA.id,
        capabilityRef: 'repo.analyze',
        policyVersion: 2,
        permitScope: 'summary,metrics',
        maxCostMicroUsd: microUsd(250_000n),
        active: true,
        idempotencyKey: 'dcp-v2',
      });
      expect(dcp2.result.active).toBe(true);
      expect(dcp2.result.policyVersion).toBe(2);

      const policyRows = await pool.query<{ readonly policy_version: number; readonly active: boolean }>(
        `SELECT policy_version, active FROM opc.direct_call_policy
         WHERE company_id = $1 AND source_org_id = $2 AND target_org_id = $3 AND capability_ref = 'repo.analyze'
         ORDER BY policy_version ASC`,
        [companyA.companyId, mediaA.id, engA.id],
      );
      expect(policyRows.rows).toEqual([
        { policy_version: 1, active: false },
        { policy_version: 2, active: true },
      ]);
    });
  });

  it('enforces organization status transitions and blocks RETIRED until child orgs, open tasks, contracts, agents, and direct call policies are drained', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Lifecycle Drain Corp',
        capMicroUsd: microUsd(15_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-drain',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-drain',
      });
      const { executive, media, engineering } = bp.result.orgs;

      // Root org cannot be suspended or retired.
      await expectOpcErrorCode(
        transitionOrganizationStatus(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: executive.id,
          targetStatus: 'SUSPENDED',
          expectedVersion: executive.version,
          idempotencyKey: 'suspend-root',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        transitionOrganizationStatus(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: executive.id,
          targetStatus: 'RETIRED',
          expectedVersion: executive.version,
          idempotencyKey: 'retire-root',
        }),
        'VALIDATION_ERROR',
      );

      // Create TargetLab under Media + all 5 obligation types!
      const targetLab = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: media.id,
        name: 'TargetLab',
        idempotencyKey: 'create-target-lab',
      });
      const childSubLab = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: targetLab.result.id,
        name: 'ChildSubLab',
        idempotencyKey: 'create-sub-lab',
      });
      const labTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-lab-task',
        orgId: targetLab.result.id,
        title: 'Open Lab Task',
        steps: [{ stepKey: 's1', title: 'Do lab work' }],
      });
      const labContract = await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: targetLab.result.id,
        capabilityRef: 'lab.experiment',
        version: 1,
        inputSchema: {},
        outputSchema: {},
        requiredGrants: [],
        dataReturnScope: ['summary'],
        costModel: {},
        idempotencyKey: 'create-lab-contract',
      });
      const labAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-lab-agent',
        kind: 'agent',
        name: 'Lab-Agent',
        orgId: targetLab.result.id,
        agentLifecycle: 'ACTIVE',
      });
      await setDirectCallPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: engineering.id,
        targetOrgId: targetLab.result.id,
        capabilityRef: 'lab.experiment',
        policyVersion: 1,
        permitScope: 'summary',
        maxCostMicroUsd: microUsd(50_000n),
        active: true,
        idempotencyKey: 'create-lab-dcp',
      });

      // Cannot skip SUSPENDED -> RETIRED directly from ACTIVE.
      await expectOpcErrorCode(
        transitionOrganizationStatus(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: targetLab.result.id,
          targetStatus: 'RETIRED',
          expectedVersion: targetLab.result.version,
          idempotencyKey: 'retire-direct-fail',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Suspend TargetLab first (ACTIVE -> SUSPENDED).
      const suspendedLab = await transitionOrganizationStatus(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: targetLab.result.id,
        targetStatus: 'SUSPENDED',
        expectedVersion: targetLab.result.version,
        idempotencyKey: 'suspend-target-lab',
        reason: 'Preparing decommission',
      });
      expect(suspendedLab.result.status).toBe('SUSPENDED');
      expect(suspendedLab.result.fromStatus).toBe('ACTIVE');
      expect(suspendedLab.result.version).toBe(2);

      // Cannot activate a new direct call policy targeting a SUSPENDED org -> INVALID_STATE_TRANSITION.
      await expectOpcErrorCode(
        setDirectCallPolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          sourceOrgId: engineering.id,
          targetOrgId: targetLab.result.id,
          capabilityRef: 'lab.experiment',
          policyVersion: 2,
          permitScope: 'summary',
          maxCostMicroUsd: microUsd(50_000n),
          active: true,
          idempotencyKey: 'dcp-activate-suspended-fail',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Attempt RETIRED with all 5 blockers present -> CONFLICT_CAS with blockers breakdown.
      const blockedErr = await expectOpcErrorCode(
        transitionOrganizationStatus(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: targetLab.result.id,
          targetStatus: 'RETIRED',
          expectedVersion: suspendedLab.result.version,
          idempotencyKey: 'retire-blocked-all-5',
        }),
        'CONFLICT_CAS',
      );
      expect(blockedErr.details?.['blockers']).toEqual({
        childOrgs: 1,
        openTasks: 1,
        activeContracts: 1,
        nonRetiredAgents: 1,
        activeDirectCallPolicies: 1,
      });

      // Drain blockers 1..4 leaving ONLY activeDirectCallPolicies = 1.
      const suspendedSub = await transitionOrganizationStatus(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: childSubLab.result.id,
        targetStatus: 'SUSPENDED',
        expectedVersion: childSubLab.result.version,
        idempotencyKey: 'suspend-sub-lab',
      });
      await transitionOrganizationStatus(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: childSubLab.result.id,
        targetStatus: 'RETIRED',
        expectedVersion: suspendedSub.result.version,
        idempotencyKey: 'retire-sub-lab',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: labTask.result.taskId,
        targetStatus: 'CANCELLED',
        expectedVersion: labTask.result.version,
        idempotencyKey: 'cancel-lab-task',
      });
      await pool.query(
        `UPDATE opc.service_contract SET status = 'RETIRED', updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, labContract.result.serviceContractId],
      );
      await pool.query(
        `UPDATE opc.principal SET agent_lifecycle = 'RETIRED', active = false
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, labAgent.result.principalId],
      );

      // Still blocked because activeDirectCallPolicies = 1!
      const dcpOnlyBlocked = await expectOpcErrorCode(
        transitionOrganizationStatus(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: targetLab.result.id,
          targetStatus: 'RETIRED',
          expectedVersion: suspendedLab.result.version,
          idempotencyKey: 'retire-blocked-dcp-only',
        }),
        'CONFLICT_CAS',
      );
      expect(dcpOnlyBlocked.details?.['blockers']).toEqual({
        childOrgs: 0,
        openTasks: 0,
        activeContracts: 0,
        nonRetiredAgents: 0,
        activeDirectCallPolicies: 1,
      });

      // Drain the final blocker by deactivating the direct call policy (active: false allowed during SUSPENDED drain).
      await setDirectCallPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: engineering.id,
        targetOrgId: targetLab.result.id,
        capabilityRef: 'lab.experiment',
        policyVersion: 1,
        permitScope: 'summary',
        maxCostMicroUsd: microUsd(50_000n),
        active: false,
        idempotencyKey: 'deactivate-lab-dcp',
      });

      // Now RETIRED succeeds cleanly!
      const retiredLab = await transitionOrganizationStatus(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: targetLab.result.id,
        targetStatus: 'RETIRED',
        expectedVersion: suspendedLab.result.version,
        idempotencyKey: 'retire-target-lab-ok',
        reason: 'All obligations drained',
      });
      expect(retiredLab.result.status).toBe('RETIRED');
      expect(retiredLab.result.fromStatus).toBe('SUSPENDED');
      expect(retiredLab.result.version).toBe(3);

      // Cannot leave RETIRED.
      await expectOpcErrorCode(
        transitionOrganizationStatus(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: targetLab.result.id,
          targetStatus: 'ACTIVE',
          expectedVersion: retiredLab.result.version,
          idempotencyKey: 'unretire-fail',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Can suspend & reactivate a normal org (ACTIVE -> SUSPENDED -> ACTIVE).
      const mediaSusp = await transitionOrganizationStatus(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: media.id,
        targetStatus: 'SUSPENDED',
        expectedVersion: media.version,
        idempotencyKey: 'suspend-media',
      });
      const mediaReactivated = await transitionOrganizationStatus(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: media.id,
        targetStatus: 'ACTIVE',
        expectedVersion: mediaSusp.result.version,
        idempotencyKey: 'reactivate-media',
      });
      expect(mediaReactivated.result.status).toBe('ACTIVE');
      expect(mediaReactivated.result.version).toBe(media.version + 2);

      // Granting org.request.route explicitly still works cleanly via governance.
      const helper = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'helper-1',
        kind: 'human',
        name: 'Org-Admin',
        orgId: media.id,
      });
      await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetPrincipalId: helper.result.principalId,
        permission: 'org.request.route',
        idempotencyKey: 'grant-org-admin',
      });
      const subByAdmin = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: helper.result.principalId,
        parentOrgId: media.id,
        name: 'Podcasts',
        idempotencyKey: 'admin-create-podcasts',
      });
      expect(subByAdmin.result.name).toBe('Podcasts');
    });
  });

  it('blocks retiring an org when non-terminal tasks have parent/NULL org_id but target-org human owner_principal_id or non-terminal step assigned_principal_id', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Principal Obligation Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-principal-obligation',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-principal-obligation',
      });
      const { executive, engineering } = bp.result.orgs;

      const targetOrg = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: engineering.id,
        name: 'PrincipalObligationLab',
        idempotencyKey: 'create-obligation-lab',
      });

      // Human principal (no agent_lifecycle -> nonRetiredAgents stays 0).
      const labHuman = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-lab-human',
        kind: 'human',
        name: 'Lab-Human-Owner',
        orgId: targetOrg.result.id,
      });

      // Case 1: task.org_id belongs to parent org (Executive), but task.owner_principal_id is labHuman.
      const parentOrgTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-parent-org-human-owner',
        orgId: executive.id,
        title: 'Task owned by target-org human under parent org',
        steps: [{ stepKey: 's1', title: 'Owned step' }],
      });
      await pool.query(
        'UPDATE opc.task SET owner_principal_id = $3 WHERE company_id = $1 AND id = $2',
        [seeded.companyId, parentOrgTask.result.taskId, labHuman.result.principalId],
      );

      // Case 2: task.org_id is NULL (and task owner is Founder in Executive), while a non-terminal step is assigned to labHuman.
      const nullOrgStepTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-null-org-human-step',
        orgId: null,
        title: 'Null-org task with step assigned to target-org human',
        steps: [
          {
            stepKey: 's1',
            title: 'Human assigned step',
            assignedPrincipalId: labHuman.result.principalId,
          },
        ],
      });

      const suspended = await transitionOrganizationStatus(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: targetOrg.result.id,
        targetStatus: 'SUSPENDED',
        expectedVersion: targetOrg.result.version,
        idempotencyKey: 'suspend-obligation-lab',
      });

      // Both obligations must block RETIRED with openTasks: 2, nonRetiredAgents: 0.
      const bothBlocked = await expectOpcErrorCode(
        transitionOrganizationStatus(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: targetOrg.result.id,
          targetStatus: 'RETIRED',
          expectedVersion: suspended.result.version,
          idempotencyKey: 'retire-blocked-both-principal-tasks',
        }),
        'CONFLICT_CAS',
      );
      expect(bothBlocked.details?.['blockers']).toEqual({
        childOrgs: 0,
        openTasks: 2,
        activeContracts: 0,
        nonRetiredAgents: 0,
        activeDirectCallPolicies: 0,
      });

      // Cancel parent-org human-owned task -> step-assigned NULL-org task STILL blocks retirement!
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: parentOrgTask.result.taskId,
        targetStatus: 'CANCELLED',
        expectedVersion: parentOrgTask.result.version,
        idempotencyKey: 'cancel-parent-org-task',
      });

      const stepOnlyBlocked = await expectOpcErrorCode(
        transitionOrganizationStatus(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: targetOrg.result.id,
          targetStatus: 'RETIRED',
          expectedVersion: suspended.result.version,
          idempotencyKey: 'retire-blocked-step-assignee-only',
        }),
        'CONFLICT_CAS',
      );
      expect(stepOnlyBlocked.details?.['blockers']).toEqual({
        childOrgs: 0,
        openTasks: 1,
        activeContracts: 0,
        nonRetiredAgents: 0,
        activeDirectCallPolicies: 0,
      });

      // Resolve final step/task obligation -> RETIRED succeeds cleanly.
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: nullOrgStepTask.result.taskId,
        targetStatus: 'CANCELLED',
        expectedVersion: nullOrgStepTask.result.version,
        idempotencyKey: 'cancel-null-org-step-task',
      });

      // Terminal step status 'LOST' assigned to a target-org principal on an active parent-org task MUST NOT block retirement.
      const activeParentWithLostStep = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-parent-lost-step',
        orgId: executive.id,
        title: 'Active parent task with LOST target-org step',
        steps: [
          {
            stepKey: 'lost-step',
            title: 'Lost step on target org',
            assignedPrincipalId: labHuman.result.principalId,
          },
          {
            stepKey: 'exec-step',
            title: 'Active step on executive org',
          },
        ],
      });
      await pool.query(
        `UPDATE opc.step
         SET status = 'LOST', updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, activeParentWithLostStep.result.steps[0]!.stepId],
      );

      const retired = await transitionOrganizationStatus(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: targetOrg.result.id,
        targetStatus: 'RETIRED',
        expectedVersion: suspended.result.version,
        idempotencyKey: 'retire-obligation-lab-ok',
      });
      expect(retired.result.status).toBe('RETIRED');
    });
  });
});
