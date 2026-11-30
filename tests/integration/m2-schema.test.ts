import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TASK_PROTOCOL_MESSAGE_TYPES } from '../../packages/domain/src/index.js';
import { runMigrations, withIsolatedTestDb } from '../../packages/kernel/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const EXPECTED_M2_TABLES = [
  'project_membership',
  'service_contract',
  'direct_call_policy',
  'goal_version',
  'plan_version',
  'org_route_record',
  'agent_message',
  'mailbox_receipt',
  'handoff_record',
  'consumer_subscription',
  'agent_blueprint_version',
  'agent_manifest_version',
  'agent_instance_binding',
] as const;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

interface PgErrorShape {
  code?: string;
  constraint?: string;
  message?: string;
}

async function expectPgError(
  promise: Promise<unknown>,
  expected: { readonly code: string; readonly constraint?: string; readonly message?: RegExp },
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `Expected PostgreSQL error ${expected.code}`).toBeDefined();
  const pgErr = caught as PgErrorShape;
  expect(pgErr.code).toBe(expected.code);
  if (expected.constraint !== undefined) {
    expect(pgErr.constraint).toBe(expected.constraint);
  }
  if (expected.message !== undefined) {
    expect(pgErr.message ?? '').toMatch(expected.message);
  }
}

interface SeededM2Core {
  companyId: string;
  rootOrgId: string;
  mediaOrgId: string;
  engOrgId: string;
  founderId: string;
  authorId: string;
  compilerId: string;
  evaluatorId: string;
  approverId: string;
  agentId: string;
  envelopeId: string;
  taskId: string;
  secondTaskId: string;
  stepId: string;
  runId: string;
  leaseId: string;
}

async function seedM2Core(pool: TestPool): Promise<SeededM2Core> {
  const companyId = randomUUID();
  const rootOrgId = randomUUID();
  const mediaOrgId = randomUUID();
  const engOrgId = randomUUID();
  const founderId = randomUUID();
  const authorId = randomUUID();
  const compilerId = randomUUID();
  const evaluatorId = randomUUID();
  const approverId = randomUUID();
  const agentId = randomUUID();
  const budgetAccountId = randomUUID();
  const envelopeId = randomUUID();
  const taskId = randomUUID();
  const secondTaskId = randomUUID();
  const stepId = randomUUID();
  const runId = randomUUID();
  const leaseId = randomUUID();

  await pool.query('INSERT INTO opc.company (id, name) VALUES ($1, $2)', [
    companyId,
    'Acme M2 Corp',
  ]);
  await pool.query('INSERT INTO opc.company_guard (company_id) VALUES ($1)', [companyId]);
  await pool.query(
    `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
     VALUES
       ($1, $2, NULL, 'Executive'),
       ($1, $3, $2, 'Media'),
       ($1, $4, $2, 'Engineering')`,
    [companyId, rootOrgId, mediaOrgId, engOrgId],
  );
  await pool.query(
    `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle, active)
     VALUES
       ($1, $2, $3, 'human', 'Founder', NULL, true),
       ($1, $4, $3, 'human', 'Author', NULL, true),
       ($1, $5, $3, 'service', 'Compiler', NULL, true),
       ($1, $6, $3, 'human', 'Evaluator', NULL, true),
       ($1, $7, $3, 'human', 'ReleaseApprover', NULL, true),
       ($1, $8, $9, 'agent', 'Worker-Agent', 'ACTIVE', true)`,
    [
      companyId,
      founderId,
      rootOrgId,
      authorId,
      compilerId,
      evaluatorId,
      approverId,
      agentId,
      engOrgId,
    ],
  );
  await pool.query(
    `INSERT INTO opc.budget_account (company_id, id, name, total_cap, allocated)
     VALUES ($1, $2, 'Operating', 10000000, 1000000)`,
    [companyId, budgetAccountId],
  );
  await pool.query(
    `INSERT INTO opc.envelope (
       company_id, id, account_id, owner_principal_id, org_id,
       cap, free, delegated, held, risk, actual, net_overspend, frozen, closed
     ) VALUES ($1, $2, $3, $4, $5, 1000000, 1000000, 0, 0, 0, 0, 0, false, false)`,
    [companyId, envelopeId, budgetAccountId, founderId, rootOrgId],
  );
  await pool.query(
    `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, owner_principal_id, title, envelope_id)
     VALUES
       ($1, $2, $3, $4, $4, 'Primary Task', $5),
       ($1, $6, $3, $4, $7, 'Secondary Task', $5)`,
    [companyId, taskId, mediaOrgId, founderId, envelopeId, secondTaskId, agentId],
  );
  await pool.query(
    `INSERT INTO opc.step (company_id, id, task_id, step_key, title, assigned_principal_id, envelope_id)
     VALUES ($1, $2, $3, 'step-1', 'Step One', $4, $5)`,
    [companyId, stepId, taskId, agentId, envelopeId],
  );
  await pool.query(
    `INSERT INTO opc.run (company_id, id, task_id, step_id, worker_principal_id, status)
     VALUES ($1, $2, $3, $4, $5, 'RUNNING')`,
    [companyId, runId, taskId, stepId, agentId],
  );
  await pool.query(
    `INSERT INTO opc.lease (
       company_id, id, task_id, step_id, run_id, worker_principal_id,
       epoch, stop_epoch, recovery_epoch, active, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, 1, 0, 0, true, clock_timestamp() + interval '1 minute')`,
    [companyId, leaseId, taskId, stepId, runId, agentId],
  );

  return {
    companyId,
    rootOrgId,
    mediaOrgId,
    engOrgId,
    founderId,
    authorId,
    compilerId,
    evaluatorId,
    approverId,
    agentId,
    envelopeId,
    taskId,
    secondTaskId,
    stepId,
    runId,
    leaseId,
  };
}

describe('M2 PostgreSQL Schema (0002_m2_org_and_hr.sql)', () => {
  it('applies 0000 + 0001 + 0002 cleanly, re-applies 0002 DDL idempotently, and enforces company_id, additive columns, and zero RLS', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const rerun = await runMigrations(pool, REPO_MIGRATIONS_DIR);
      expect(rerun.applied).toEqual([]);
      expect(rerun.skipped).toContain('0000_phase0_meta.sql');
      expect(rerun.skipped).toContain('0001_m1_kernel.sql');
      expect(rerun.skipped).toContain('0002_m2_org_and_hr.sql');

      const migration0002Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0002_m2_org_and_hr.sql'),
        'utf8',
      );
      await expect(pool.query(migration0002Sql)).resolves.toBeDefined();

      const tableResult = await pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'opc' AND table_type = 'BASE TABLE'`,
      );
      const presentTables = new Set(tableResult.rows.map((row) => row.table_name));
      for (const expectedTable of EXPECTED_M2_TABLES) {
        expect(presentTables.has(expectedTable), `Missing opc.${expectedTable}`).toBe(true);
      }

      const colResult = await pool.query<{
        table_name: string;
        data_type: string;
        is_nullable: string;
      }>(
        `SELECT t.table_name, c.data_type, c.is_nullable
         FROM information_schema.tables t
         LEFT JOIN information_schema.columns c
           ON c.table_schema = t.table_schema
          AND c.table_name = t.table_name
          AND c.column_name = 'company_id'
         WHERE t.table_schema = 'opc'
           AND t.table_type = 'BASE TABLE'
           AND t.table_name <> 'company'`,
      );

      for (const row of colResult.rows) {
        expect(row.data_type, `opc.${row.table_name}.company_id type`).toBe('uuid');
        expect(row.is_nullable, `opc.${row.table_name}.company_id NOT NULL`).toBe('NO');
      }

      const rlsResult = await pool.query<{ relname: string; relrowsecurity: boolean }>(
        `SELECT c.relname, c.relrowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'opc' AND c.relkind = 'r'`,
      );
      for (const row of rlsResult.rows) {
        expect(row.relrowsecurity, `opc.${row.relname} must not have RLS in Phase 2`).toBe(false);
      }

      // Verify additive columns on opc.organization and opc.task.
      const orgCols = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'opc' AND table_name = 'organization'`,
      );
      const orgColSet = new Set(orgCols.rows.map((r) => r.column_name));
      for (const col of [
        'owner_principal_id',
        'mandate',
        'policy_ref',
        'budget_envelope_id',
        'updated_at',
      ]) {
        expect(orgColSet.has(col), `Missing opc.organization.${col}`).toBe(true);
      }

      const taskCols = await pool.query<{ column_name: string; is_nullable: string }>(
        `SELECT column_name, is_nullable FROM information_schema.columns
         WHERE table_schema = 'opc' AND table_name = 'task' AND column_name = 'owner_principal_id'`,
      );
      expect(taskCols.rows).toHaveLength(1);
      expect(taskCols.rows[0]?.is_nullable).toBe('YES');

      // Re-running 0002 backfills owner_principal_id on tasks inserted without owner_principal_id,
      // and additive columns on opc.organization accept valid same-company refs.
      const seed = await seedM2Core(pool);
      await expect(
        pool.query(
          `UPDATE opc.organization
           SET owner_principal_id = $3, mandate = 'Run Engineering', policy_ref = 'pol:eng', budget_envelope_id = $4
           WHERE company_id = $1 AND id = $2`,
          [seed.companyId, seed.engOrgId, seed.founderId, seed.envelopeId],
        ),
      ).resolves.toBeDefined();

      const legacyTaskId = randomUUID();
      await pool.query(
        `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title)
         VALUES ($1, $2, $3, $4, 'Legacy Task')`,
        [seed.companyId, legacyTaskId, seed.rootOrgId, seed.founderId],
      );
      await pool.query(migration0002Sql);
      const backfilled = await pool.query<{ owner_principal_id: string | null }>(
        'SELECT owner_principal_id FROM opc.task WHERE id = $1',
        [legacyTaskId],
      );
      expect(backfilled.rows[0]?.owner_principal_id).toBe(seed.founderId);
    });
  });

  it('enforces Phase 1 hardening: protect_quota_principal() trigger and chk_step_result_non_pending_verifier', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM2Core(pool);

      // Block kind mutation on agent and human principals.
      await expectPgError(
        pool.query("UPDATE opc.principal SET kind = 'service', agent_lifecycle = NULL WHERE id = $1", [
          seed.agentId,
        ]),
        { code: 'P0001', message: /principal kind is immutable/ },
      );

      await expectPgError(
        pool.query("UPDATE opc.principal SET kind = 'service' WHERE id = $1", [seed.founderId]),
        { code: 'P0001', message: /principal kind is immutable/ },
      );

      // Block retiring an active agent without clearing active = false.
      await expectPgError(
        pool.query("UPDATE opc.principal SET agent_lifecycle = 'RETIRED' WHERE id = $1", [
          seed.agentId,
        ]),
        { code: 'P0001', message: /retired agent cannot remain active/ },
      );

      // Transition agent cleanly to SUSPENDED (active = true compatible with Phase 1),
      // still block RETIRED while active = true, then retire cleanly with active = false.
      await expect(
        pool.query("UPDATE opc.principal SET agent_lifecycle = 'SUSPENDED' WHERE id = $1", [
          seed.agentId,
        ]),
      ).resolves.toBeDefined();

      await expectPgError(
        pool.query("UPDATE opc.principal SET agent_lifecycle = 'RETIRED' WHERE id = $1", [
          seed.agentId,
        ]),
        { code: 'P0001', message: /retired agent cannot remain active/ },
      );

      await expect(
        pool.query("UPDATE opc.principal SET agent_lifecycle = 'RETIRED', active = false WHERE id = $1", [
          seed.agentId,
        ]),
      ).resolves.toBeDefined();

      // Block resurrecting RETIRED -> ACTIVE / SUSPENDED or reactivating active = true.
      await expectPgError(
        pool.query("UPDATE opc.principal SET agent_lifecycle = 'ACTIVE', active = true WHERE id = $1", [
          seed.agentId,
        ]),
        { code: 'P0001', message: /retired agent cannot leave RETIRED lifecycle/ },
      );

      await expectPgError(
        pool.query("UPDATE opc.principal SET agent_lifecycle = 'SUSPENDED' WHERE id = $1", [
          seed.agentId,
        ]),
        { code: 'P0001', message: /retired agent cannot leave RETIRED lifecycle/ },
      );

      await expectPgError(
        pool.query('UPDATE opc.principal SET active = true WHERE id = $1', [seed.agentId]),
        { code: 'P0001', message: /retired agent cannot be reactivated/ },
      );

      // step_result rejects PASS/RETRY/FAIL with NULL verifier_principal_id, while allowing PENDING.
      for (const nonPendingVerdict of ['PASS', 'RETRY', 'FAIL'] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.step_result (
               company_id, id, task_id, step_id, run_id, lease_id,
               producer_principal_id, verifier_principal_id, verdict
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8)`,
            [
              seed.companyId,
              randomUUID(),
              seed.taskId,
              seed.stepId,
              seed.runId,
              seed.leaseId,
              seed.agentId,
              nonPendingVerdict,
            ],
          ),
          { code: '23514', constraint: 'chk_step_result_non_pending_verifier' },
        );
      }

      await expect(
        pool.query(
          `INSERT INTO opc.step_result (
             company_id, id, task_id, step_id, run_id, lease_id,
             producer_principal_id, verifier_principal_id, verdict
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, 'PENDING')`,
          [
            seed.companyId,
            randomUUID(),
            seed.taskId,
            seed.stepId,
            seed.runId,
            seed.leaseId,
            seed.agentId,
          ],
        ),
      ).resolves.toBeDefined();
    });
  });

  it('enforces project_membership, service_contract, and direct_call_policy constraints', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM2Core(pool);

      // project_membership rejects blank role and enforces unique active per (company_id, task_id, principal_id, role).
      await expectPgError(
        pool.query(
          `INSERT INTO opc.project_membership (company_id, id, task_id, principal_id, role)
           VALUES ($1, $2, $3, $4, '   ')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.agentId],
        ),
        { code: '23514' },
      );

      const pmId1 = randomUUID();
      await pool.query(
        `INSERT INTO opc.project_membership (company_id, id, task_id, principal_id, role)
         VALUES ($1, $2, $3, $4, 'contributor')`,
        [seed.companyId, pmId1, seed.taskId, seed.agentId],
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.project_membership (company_id, id, task_id, principal_id, role)
           VALUES ($1, $2, $3, $4, 'contributor')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.agentId],
        ),
        { code: '23505', constraint: 'uq_project_membership_active' },
      );

      await pool.query('UPDATE opc.project_membership SET active = false WHERE id = $1', [pmId1]);
      await expect(
        pool.query(
          `INSERT INTO opc.project_membership (company_id, id, task_id, principal_id, role)
           VALUES ($1, $2, $3, $4, 'contributor')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.agentId],
        ),
      ).resolves.toBeDefined();

      // service_contract unique (company_id, capability_ref, version) & status CHECK.
      await pool.query(
        `INSERT INTO opc.service_contract (
           company_id, id, org_id, capability_ref, version, maintenance_owner_id, status
         ) VALUES ($1, $2, $3, 'eng.build', 1, $4, 'ACTIVE')`,
        [seed.companyId, randomUUID(), seed.engOrgId, seed.authorId],
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.service_contract (
             company_id, id, org_id, capability_ref, version, maintenance_owner_id, status
           ) VALUES ($1, $2, $3, 'eng.build', 1, $4, 'ACTIVE')`,
          [seed.companyId, randomUUID(), seed.engOrgId, seed.authorId],
        ),
        { code: '23505' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.service_contract (
             company_id, id, org_id, capability_ref, version, status
           ) VALUES ($1, $2, $3, 'eng.build', 2, 'INVALID')`,
          [seed.companyId, randomUUID(), seed.engOrgId],
        ),
        { code: '23514' },
      );

      // direct_call_policy: rejects self-org, negative cost, and duplicate active policy.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.direct_call_policy (
             company_id, id, source_org_id, target_org_id, capability_ref, max_cost_micro_usd, approved_by_principal_id
           ) VALUES ($1, $2, $3, $3, 'eng.build', 1000, $4)`,
          [seed.companyId, randomUUID(), seed.mediaOrgId, seed.founderId],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.direct_call_policy (
             company_id, id, source_org_id, target_org_id, capability_ref, max_cost_micro_usd, approved_by_principal_id
           ) VALUES ($1, $2, $3, $4, 'eng.build', -1, $5)`,
          [seed.companyId, randomUUID(), seed.mediaOrgId, seed.engOrgId, seed.founderId],
        ),
        { code: '23514' },
      );

      const policyId1 = randomUUID();
      await pool.query(
        `INSERT INTO opc.direct_call_policy (
           company_id, id, source_org_id, target_org_id, capability_ref, policy_version, max_cost_micro_usd, active, approved_by_principal_id
         ) VALUES ($1, $2, $3, $4, 'eng.build', 1, 500000, true, $5)`,
        [seed.companyId, policyId1, seed.mediaOrgId, seed.engOrgId, seed.founderId],
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.direct_call_policy (
             company_id, id, source_org_id, target_org_id, capability_ref, policy_version, max_cost_micro_usd, active, approved_by_principal_id
           ) VALUES ($1, $2, $3, $4, 'eng.build', 2, 700000, true, $5)`,
          [seed.companyId, randomUUID(), seed.mediaOrgId, seed.engOrgId, seed.founderId],
        ),
        { code: '23505', constraint: 'uq_direct_call_policy_active' },
      );

      await pool.query('UPDATE opc.direct_call_policy SET active = false WHERE id = $1', [policyId1]);
      await expect(
        pool.query(
          `INSERT INTO opc.direct_call_policy (
             company_id, id, source_org_id, target_org_id, capability_ref, policy_version, max_cost_micro_usd, active, approved_by_principal_id
           ) VALUES ($1, $2, $3, $4, 'eng.build', 2, 700000, true, $5)`,
          [seed.companyId, randomUUID(), seed.mediaOrgId, seed.engOrgId, seed.founderId],
        ),
      ).resolves.toBeDefined();
    });
  });

  it('enforces goal_version SoD, plan_version single-ACTIVE & SoD, and immutable org_route_record', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM2Core(pool);

      // goal_version rejects self-review and APPROVED without reviewer.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.goal_version (
             company_id, id, task_id, version_num, title, status, proposer_principal_id, reviewer_principal_id
           ) VALUES ($1, $2, $3, 1, 'Goal v1', 'APPROVED', $4, $4)`,
          [seed.companyId, randomUUID(), seed.taskId, seed.authorId],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.goal_version (
             company_id, id, task_id, version_num, title, status, proposer_principal_id, reviewer_principal_id
           ) VALUES ($1, $2, $3, 1, 'Goal v1', 'APPROVED', $4, NULL)`,
          [seed.companyId, randomUUID(), seed.taskId, seed.authorId],
        ),
        { code: '23514' },
      );

      const goalId = randomUUID();
      await pool.query(
        `INSERT INTO opc.goal_version (
           company_id, id, task_id, version_num, title, status, proposer_principal_id, reviewer_principal_id
         ) VALUES ($1, $2, $3, 1, 'Goal v1', 'APPROVED', $4, $5)`,
        [seed.companyId, goalId, seed.taskId, seed.authorId, seed.evaluatorId],
      );

      // plan_version rejects self-validation, ACTIVE without validator, and two concurrent ACTIVE plans.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.plan_version (
             company_id, id, task_id, goal_version_id, version_num, status, proposer_principal_id, validator_principal_id
           ) VALUES ($1, $2, $3, $4, 1, 'ACTIVE', $5, $5)`,
          [seed.companyId, randomUUID(), seed.taskId, goalId, seed.authorId],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.plan_version (
             company_id, id, task_id, goal_version_id, version_num, status, proposer_principal_id, validator_principal_id
           ) VALUES ($1, $2, $3, $4, 1, 'ACTIVE', $5, NULL)`,
          [seed.companyId, randomUUID(), seed.taskId, goalId, seed.authorId],
        ),
        { code: '23514' },
      );

      const plan1Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.plan_version (
           company_id, id, task_id, goal_version_id, version_num, status, proposer_principal_id, validator_principal_id
         ) VALUES ($1, $2, $3, $4, 1, 'ACTIVE', $5, $6)`,
        [seed.companyId, plan1Id, seed.taskId, goalId, seed.authorId, seed.evaluatorId],
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.plan_version (
             company_id, id, task_id, goal_version_id, version_num, status, proposer_principal_id, validator_principal_id
           ) VALUES ($1, $2, $3, $4, 2, 'ACTIVE', $5, $6)`,
          [seed.companyId, randomUUID(), seed.taskId, goalId, seed.authorId, seed.evaluatorId],
        ),
        { code: '23505', constraint: 'uq_plan_version_one_active' },
      );

      // Superseding plan1 allows activating plan2.
      await pool.query("UPDATE opc.plan_version SET status = 'SUPERSEDED' WHERE id = $1", [
        plan1Id,
      ]);
      await expect(
        pool.query(
          `INSERT INTO opc.plan_version (
             company_id, id, task_id, goal_version_id, version_num, status, proposer_principal_id, validator_principal_id
           ) VALUES ($1, $2, $3, $4, 2, 'ACTIVE', $5, $6)`,
          [seed.companyId, randomUUID(), seed.taskId, goalId, seed.authorId, seed.evaluatorId],
        ),
      ).resolves.toBeDefined();

      // org_route_record checks hop/depth bounds, target/lca non-null for non-BLOCKED, and immutability trigger.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.org_route_record (
             company_id, id, task_id, route_version, source_org_id, source_principal_id,
             target_org_id, lca_org_id, return_to_org_id, return_to_principal_id,
             purpose, hop_count, max_hops, depth, max_depth, status
           ) VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $4, $5, 'build', 5, 3, 1, 3, 'ROUTED')`,
          [
            seed.companyId,
            randomUUID(),
            seed.taskId,
            seed.mediaOrgId,
            seed.founderId,
            seed.engOrgId,
            seed.rootOrgId,
          ],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.org_route_record (
             company_id, id, task_id, route_version, source_org_id, source_principal_id,
             target_org_id, lca_org_id, return_to_org_id, return_to_principal_id,
             purpose, hop_count, max_hops, depth, max_depth, status
           ) VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $4, $5, 'build', 1, 8, 5, 3, 'ROUTED')`,
          [
            seed.companyId,
            randomUUID(),
            seed.taskId,
            seed.mediaOrgId,
            seed.founderId,
            seed.engOrgId,
            seed.rootOrgId,
          ],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.org_route_record (
             company_id, id, task_id, route_version, source_org_id, source_principal_id,
             target_org_id, lca_org_id, return_to_org_id, return_to_principal_id,
             purpose, hop_count, max_hops, depth, max_depth, status
           ) VALUES ($1, $2, $3, 1, $4, $5, NULL, NULL, $4, $5, 'build', 1, 8, 1, 3, 'ROUTED')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.mediaOrgId, seed.founderId],
        ),
        { code: '23514' },
      );

      // BLOCKED route record allows unknown target_org_id / lca_org_id.
      await expect(
        pool.query(
          `INSERT INTO opc.org_route_record (
             company_id, id, task_id, route_version, source_org_id, source_principal_id,
             target_org_id, lca_org_id, return_to_org_id, return_to_principal_id,
             purpose, hop_count, max_hops, depth, max_depth, status
           ) VALUES ($1, $2, $3, 1, $4, $5, NULL, NULL, $4, $5, 'unknown-service', 1, 8, 1, 3, 'BLOCKED')`,
          [seed.companyId, randomUUID(), seed.secondTaskId, seed.mediaOrgId, seed.founderId],
        ),
      ).resolves.toBeDefined();

      const routeId = randomUUID();
      await pool.query(
        `INSERT INTO opc.org_route_record (
           company_id, id, task_id, route_version, source_org_id, source_principal_id,
           target_org_id, lca_org_id, return_to_org_id, return_to_principal_id,
           purpose, hop_count, max_hops, depth, max_depth, status
         ) VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $4, $5, 'build', 2, 8, 1, 4, 'ROUTED')`,
        [
          seed.companyId,
          routeId,
          seed.taskId,
          seed.mediaOrgId,
          seed.founderId,
          seed.engOrgId,
          seed.rootOrgId,
        ],
      );

      await expectPgError(
        pool.query("UPDATE opc.org_route_record SET status = 'RELEASED' WHERE id = $1", [routeId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.org_route_record WHERE id = $1', [routeId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
    });
  });

  it('enforces immutable agent_message, mailbox_receipt composite FK & terminal result_ref, handoff_record, and consumer_subscription', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM2Core(pool);
      const payloadHash = sha256Hex('{"hello":"world"}');
      const requestHash = sha256Hex('req-1');

      // Invalid message_type rejected.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_message (
             company_id, id, sender_id, recipient_id, task_id, message_type,
             idempotency_key, payload_hash, request_hash, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'PING', 'k-bad', $6, $7, clock_timestamp() + interval '1 hour')`,
          [seed.companyId, randomUUID(), seed.founderId, seed.agentId, seed.taskId, payloadHash, requestHash],
        ),
        { code: '23514' },
      );

      // Invalid 64-hex hash rejected.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_message (
             company_id, id, sender_id, recipient_id, task_id, message_type,
             idempotency_key, payload_hash, request_hash, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'REQUEST', 'k-badhash', 'not-sha256', $6, clock_timestamp() + interval '1 hour')`,
          [seed.companyId, randomUUID(), seed.founderId, seed.agentId, seed.taskId, requestHash],
        ),
        { code: '23514' },
      );

      // Self-causation rejected.
      const selfMsgId = randomUUID();
      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_message (
             company_id, id, sender_id, recipient_id, task_id, message_type,
             idempotency_key, causation_id, payload_hash, request_hash, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'REQUEST', 'k-self', $2, $6, $7, clock_timestamp() + interval '1 hour')`,
          [seed.companyId, selfMsgId, seed.founderId, seed.agentId, seed.taskId, payloadHash, requestHash],
        ),
        { code: '23514' },
      );

      // Expired-on-arrival rejected.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_message (
             company_id, id, sender_id, recipient_id, task_id, message_type,
             idempotency_key, payload_hash, request_hash, created_at, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'REQUEST', 'k-exp', $6, $7, clock_timestamp(), clock_timestamp() - interval '1 second')`,
          [seed.companyId, randomUUID(), seed.founderId, seed.agentId, seed.taskId, payloadHash, requestHash],
        ),
        { code: '23514' },
      );

      // All 11 valid TASK_PROTOCOL_MESSAGE_TYPES insert cleanly.
      let firstMessageId = '';
      for (let i = 0; i < TASK_PROTOCOL_MESSAGE_TYPES.length; i++) {
        const msgId = randomUUID();
        if (i === 0) {
          firstMessageId = msgId;
        }
        await pool.query(
          `INSERT INTO opc.agent_message (
             company_id, id, sender_id, recipient_id, task_id, message_type,
             idempotency_key, payload_hash, request_hash, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp() + interval '1 hour')`,
          [
            seed.companyId,
            msgId,
            seed.founderId,
            seed.agentId,
            seed.taskId,
            TASK_PROTOCOL_MESSAGE_TYPES[i],
            `idem-${i}`,
            payloadHash,
            requestHash,
          ],
        );
      }

      // Duplicate (company_id, sender_id, idempotency_key) rejected.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_message (
             company_id, id, sender_id, recipient_id, task_id, message_type,
             idempotency_key, payload_hash, request_hash, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'REQUEST', 'idem-0', $6, $7, clock_timestamp() + interval '1 hour')`,
          [seed.companyId, randomUUID(), seed.founderId, seed.agentId, seed.taskId, payloadHash, requestHash],
        ),
        { code: '23505' },
      );

      // Immutability trigger rejects UPDATE and DELETE on agent_message.
      await expectPgError(
        pool.query("UPDATE opc.agent_message SET scope_ref = 'tamper' WHERE id = $1", [
          firstMessageId,
        ]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.agent_message WHERE id = $1', [firstMessageId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // mailbox_receipt enforces composite FK (company_id, message_id, recipient_id) and non-empty result_ref on terminal states.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.mailbox_receipt (company_id, id, message_id, recipient_id, state)
           VALUES ($1, $2, $3, $4, 'PENDING')`,
          [seed.companyId, randomUUID(), firstMessageId, seed.authorId],
        ),
        { code: '23503' },
      );

      for (const terminalState of ['PROCESSED', 'REJECTED', 'EXPIRED'] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.mailbox_receipt (company_id, id, message_id, recipient_id, state, result_ref)
             VALUES ($1, $2, $3, $4, $5, '   ')`,
            [seed.companyId, randomUUID(), firstMessageId, seed.agentId, terminalState],
          ),
          { code: '23514' },
        );
      }

      const receiptId = randomUUID();
      await pool.query(
        `INSERT INTO opc.mailbox_receipt (company_id, id, message_id, recipient_id, state)
         VALUES ($1, $2, $3, $4, 'PENDING')`,
        [seed.companyId, receiptId, firstMessageId, seed.agentId],
      );
      await expect(
        pool.query(
          `UPDATE opc.mailbox_receipt
           SET state = 'PROCESSED', result_ref = 'result:ok', completed_at = clock_timestamp()
           WHERE id = $1`,
          [receiptId],
        ),
      ).resolves.toBeDefined();

      // handoff_record rejects self-handoff, expired-on-arrival, missing acceptance_ref, and concurrent open handoff.
      const pkgHash = sha256Hex('package-v1');
      await expectPgError(
        pool.query(
          `INSERT INTO opc.handoff_record (
             company_id, id, task_id, old_owner_id, new_owner_id, task_version,
             package_ref, package_hash, expires_at
           ) VALUES ($1, $2, $3, $4, $4, 1, 'pkg/1', $5, clock_timestamp() + interval '1 hour')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.founderId, pkgHash],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.handoff_record (
             company_id, id, task_id, old_owner_id, new_owner_id, task_version,
             package_ref, package_hash, created_at, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 1, 'pkg/1', $6, clock_timestamp(), clock_timestamp() - interval '1 second')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.founderId, seed.agentId, pkgHash],
        ),
        { code: '23514' },
      );

      for (const acceptedState of ['ACCEPTED', 'TRANSFERRED'] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.handoff_record (
               company_id, id, task_id, old_owner_id, new_owner_id, task_version,
               package_ref, package_hash, state, acceptance_ref, expires_at
             ) VALUES ($1, $2, $3, $4, $5, 1, 'pkg/1', $6, $7, NULL, clock_timestamp() + interval '1 hour')`,
            [
              seed.companyId,
              randomUUID(),
              seed.taskId,
              seed.founderId,
              seed.agentId,
              pkgHash,
              acceptedState,
            ],
          ),
          { code: '23514' },
        );
      }

      const handoff1Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.handoff_record (
           company_id, id, task_id, old_owner_id, new_owner_id, task_version,
           package_ref, package_hash, state, expires_at
         ) VALUES ($1, $2, $3, $4, $5, 1, 'pkg/1', $6, 'PROPOSED', clock_timestamp() + interval '1 hour')`,
        [seed.companyId, handoff1Id, seed.taskId, seed.founderId, seed.agentId, pkgHash],
      );

      // Second concurrent open handoff on same (company_id, task_id) must fail.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.handoff_record (
             company_id, id, task_id, old_owner_id, new_owner_id, task_version,
             package_ref, package_hash, state, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 1, 'pkg/2', $6, 'PROPOSED', clock_timestamp() + interval '1 hour')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.founderId, seed.authorId, pkgHash],
        ),
        { code: '23505', constraint: 'uq_handoff_one_open' },
      );

      // Expiring first handoff allows creating a fresh open handoff.
      await pool.query("UPDATE opc.handoff_record SET state = 'EXPIRED' WHERE id = $1", [
        handoff1Id,
      ]);
      await expect(
        pool.query(
          `INSERT INTO opc.handoff_record (
             company_id, id, task_id, old_owner_id, new_owner_id, task_version,
             package_ref, package_hash, state, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 1, 'pkg/3', $6, 'PROPOSED', clock_timestamp() + interval '1 hour')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.founderId, seed.authorId, pkgHash],
        ),
      ).resolves.toBeDefined();

      // consumer_subscription rejects self-subscription and duplicate ACTIVE pair.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.consumer_subscription (
             company_id, id, producer_task_id, consumer_task_id, consumer_org_id, consumer_principal_id
           ) VALUES ($1, $2, $3, $3, $4, $5)`,
          [seed.companyId, randomUUID(), seed.taskId, seed.mediaOrgId, seed.founderId],
        ),
        { code: '23514' },
      );

      const sub1Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.consumer_subscription (
           company_id, id, producer_task_id, consumer_task_id, consumer_org_id, consumer_principal_id, state
         ) VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE')`,
        [seed.companyId, sub1Id, seed.taskId, seed.secondTaskId, seed.mediaOrgId, seed.founderId],
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.consumer_subscription (
             company_id, id, producer_task_id, consumer_task_id, consumer_org_id, consumer_principal_id, state
           ) VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.secondTaskId, seed.mediaOrgId, seed.founderId],
        ),
        { code: '23505', constraint: 'uq_consumer_subscription_active' },
      );

      await pool.query("UPDATE opc.consumer_subscription SET state = 'DETACHED' WHERE id = $1", [
        sub1Id,
      ]);
      await expect(
        pool.query(
          `INSERT INTO opc.consumer_subscription (
             company_id, id, producer_task_id, consumer_task_id, consumer_org_id, consumer_principal_id, state
           ) VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.secondTaskId, seed.mediaOrgId, seed.founderId],
        ),
      ).resolves.toBeDefined();
    });
  });

  it('enforces HR blueprint & manifest SQL SoD CHECKs, agent_instance_binding uniqueness, and cross-tenant FK isolation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM2Core(pool);
      const manifestHash = sha256Hex('manifest-spec-v1');

      // agent_blueprint_version rejects reviewer = author and APPROVED without reviewer.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_blueprint_version (
             company_id, id, blueprint_key, version_num, home_org_id, role_ref, mission_ref,
             state, author_principal_id, reviewer_principal_id
           ) VALUES ($1, $2, 'bp-media', 1, $3, 'role:writer', 'mission:draft', 'APPROVED', $4, $4)`,
          [seed.companyId, randomUUID(), seed.mediaOrgId, seed.authorId],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_blueprint_version (
             company_id, id, blueprint_key, version_num, home_org_id, role_ref, mission_ref,
             state, author_principal_id, reviewer_principal_id
           ) VALUES ($1, $2, 'bp-media', 1, $3, 'role:writer', 'mission:draft', 'APPROVED', $4, NULL)`,
          [seed.companyId, randomUUID(), seed.mediaOrgId, seed.authorId],
        ),
        { code: '23514' },
      );

      const blueprintId = randomUUID();
      await pool.query(
        `INSERT INTO opc.agent_blueprint_version (
           company_id, id, blueprint_key, version_num, home_org_id, role_ref, mission_ref,
           state, author_principal_id, reviewer_principal_id
         ) VALUES ($1, $2, 'bp-media', 1, $3, 'role:writer', 'mission:draft', 'APPROVED', $4, $5)`,
        [seed.companyId, blueprintId, seed.mediaOrgId, seed.authorId, seed.founderId],
      );

      // agent_manifest_version rejects invalid content_hash, negative trial budget,
      // evaluator == compiler/author, release_approver == evaluator/compiler/author,
      // and TRIAL/ACTIVE missing evaluator or release_approver.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             state, author_principal_id, compiler_principal_id
           ) VALUES ($1, $2, $3, 'mf-media', 1, 'bad-hash', 'COMPILED', $4, $5)`,
          [seed.companyId, randomUUID(), blueprintId, seed.authorId, seed.compilerId],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             trial_budget_cap_micro_usd, state, author_principal_id, compiler_principal_id
           ) VALUES ($1, $2, $3, 'mf-media', 1, $4, -100, 'COMPILED', $5, $6)`,
          [seed.companyId, randomUUID(), blueprintId, manifestHash, seed.authorId, seed.compilerId],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             state, author_principal_id, compiler_principal_id, evaluator_principal_id
           ) VALUES ($1, $2, $3, 'mf-media', 1, $4, 'TRIAL', $5, $6, $6)`,
          [seed.companyId, randomUUID(), blueprintId, manifestHash, seed.authorId, seed.compilerId],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             state, author_principal_id, compiler_principal_id, evaluator_principal_id
           ) VALUES ($1, $2, $3, 'mf-media', 1, $4, 'TRIAL', $5, $6, $5)`,
          [seed.companyId, randomUUID(), blueprintId, manifestHash, seed.authorId, seed.compilerId],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             state, author_principal_id, compiler_principal_id, evaluator_principal_id, release_approver_principal_id
           ) VALUES ($1, $2, $3, 'mf-media', 1, $4, 'ACTIVE', $5, $6, $7, $7)`,
          [
            seed.companyId,
            randomUUID(),
            blueprintId,
            manifestHash,
            seed.authorId,
            seed.compilerId,
            seed.evaluatorId,
          ],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             state, author_principal_id, compiler_principal_id, evaluator_principal_id, release_approver_principal_id
           ) VALUES ($1, $2, $3, 'mf-media', 1, $4, 'ACTIVE', $5, $6, $7, $6)`,
          [
            seed.companyId,
            randomUUID(),
            blueprintId,
            manifestHash,
            seed.authorId,
            seed.compilerId,
            seed.evaluatorId,
          ],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             state, author_principal_id, compiler_principal_id, evaluator_principal_id, release_approver_principal_id
           ) VALUES ($1, $2, $3, 'mf-media', 1, $4, 'ACTIVE', $5, $6, $7, $5)`,
          [
            seed.companyId,
            randomUUID(),
            blueprintId,
            manifestHash,
            seed.authorId,
            seed.compilerId,
            seed.evaluatorId,
          ],
        ),
        { code: '23514' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             state, author_principal_id, compiler_principal_id, evaluator_principal_id, release_approver_principal_id
           ) VALUES ($1, $2, $3, 'mf-media', 1, $4, 'ACTIVE', $5, $6, $7, NULL)`,
          [
            seed.companyId,
            randomUUID(),
            blueprintId,
            manifestHash,
            seed.authorId,
            seed.compilerId,
            seed.evaluatorId,
          ],
        ),
        { code: '23514' },
      );

      // Valid distinct author/compiler/evaluator/release_approver succeeds.
      const manifestId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             state, author_principal_id, compiler_principal_id, evaluator_principal_id,
             evaluation_rubric_ref, release_approver_principal_id
           ) VALUES ($1, $2, $3, 'mf-media', 1, $4, 'ACTIVE', $5, $6, $7, 'rubric:v1', $8)`,
          [
            seed.companyId,
            manifestId,
            blueprintId,
            manifestHash,
            seed.authorId,
            seed.compilerId,
            seed.evaluatorId,
            seed.approverId,
          ],
        ),
      ).resolves.toBeDefined();

      // agent_instance_binding partial unique active binding per (company_id, principal_id).
      const binding1Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.agent_instance_binding (
           company_id, id, principal_id, manifest_version_id, trial_envelope_id
         ) VALUES ($1, $2, $3, $4, $5)`,
        [seed.companyId, binding1Id, seed.agentId, manifestId, seed.envelopeId],
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.agent_instance_binding (
             company_id, id, principal_id, manifest_version_id
           ) VALUES ($1, $2, $3, $4)`,
          [seed.companyId, randomUUID(), seed.agentId, manifestId],
        ),
        { code: '23505', constraint: 'uq_agent_instance_binding_active' },
      );

      await pool.query('UPDATE opc.agent_instance_binding SET revoked_at = clock_timestamp() WHERE id = $1', [
        binding1Id,
      ]);
      await expect(
        pool.query(
          `INSERT INTO opc.agent_instance_binding (
             company_id, id, principal_id, manifest_version_id
           ) VALUES ($1, $2, $3, $4)`,
          [seed.companyId, randomUUID(), seed.agentId, manifestId],
        ),
      ).resolves.toBeDefined();

      // Cross-tenant composite FK isolation: Company B cannot reference Company A's org, principal, or task.
      const otherCompanyId = randomUUID();
      const otherOrgId = randomUUID();
      const otherFounderId = randomUUID();
      await pool.query('INSERT INTO opc.company (id, name) VALUES ($1, $2)', [
        otherCompanyId,
        'Other Co',
      ]);
      await pool.query(
        'INSERT INTO opc.organization (company_id, id, parent_org_id, name) VALUES ($1, $2, NULL, $3)',
        [otherCompanyId, otherOrgId, 'Other Root'],
      );
      await pool.query(
        `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle)
         VALUES ($1, $2, $3, 'human', 'Other Founder', NULL)`,
        [otherCompanyId, otherFounderId, otherOrgId],
      );

      await expectPgError(
        pool.query(
          `UPDATE opc.organization SET owner_principal_id = $3 WHERE company_id = $1 AND id = $2`,
          [otherCompanyId, otherOrgId, seed.founderId],
        ),
        { code: '23503', constraint: 'fk_organization_owner_principal' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, owner_principal_id, title)
           VALUES ($1, $2, $3, $4, $5, 'Cross Tenant Task Owner')`,
          [otherCompanyId, randomUUID(), otherOrgId, otherFounderId, seed.founderId],
        ),
        { code: '23503', constraint: 'fk_task_owner_principal' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.service_contract (
             company_id, id, org_id, capability_ref, version
           ) VALUES ($1, $2, $3, 'cross.tenant', 1)`,
          [otherCompanyId, randomUUID(), seed.engOrgId],
        ),
        { code: '23503' },
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.goal_version (
             company_id, id, task_id, version_num, title, proposer_principal_id
           ) VALUES ($1, $2, $3, 1, 'Cross Tenant Goal', $4)`,
          [otherCompanyId, randomUUID(), seed.taskId, otherFounderId],
        ),
        { code: '23503' },
      );
    });
  });
});
