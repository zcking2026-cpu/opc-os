import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMigrations, withIsolatedTestDb } from '../../packages/kernel/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const EXPECTED_M1_TABLES = [
  'company',
  'company_guard',
  'organization',
  'principal',
  'grant_record',
  'api_token',
  'command_receipt',
  'audit_log',
  'outbox_event',
  'inbox_receipt',
  'event_subscription',
  'budget_account',
  'envelope',
  'reservation',
  'usage_entry',
  'agent_quota_policy',
  'provider_account',
  'provider_limit_rule',
  'agent_request_ticket',
  'provider_ticket_binding',
  'task',
  'run',
  'step',
  'step_dependency',
  'lease',
  'wait_anchor',
  'wait_registration',
  'checkpoint',
  'step_result',
  'artifact_version',
  'action_intent',
  'approval',
  'dispatch_attempt',
  'external_effect',
  'reconciliation',
] as const;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

interface SeededCore {
  companyId: string;
  orgId: string;
  founderId: string;
  agentId: string;
  verifierId: string;
  budgetAccountId: string;
  envelopeId: string;
  taskId: string;
  stepId: string;
  runId: string;
  leaseId: string;
}

async function seedCoreEntities(pool: TestPool): Promise<SeededCore> {
  const companyId = randomUUID();
  const orgId = randomUUID();
  const founderId = randomUUID();
  const agentId = randomUUID();
  const verifierId = randomUUID();
  const budgetAccountId = randomUUID();
  const envelopeId = randomUUID();
  const taskId = randomUUID();
  const stepId = randomUUID();
  const runId = randomUUID();
  const leaseId = randomUUID();

  await pool.query('INSERT INTO opc.company (id, name) VALUES ($1, $2)', [
    companyId,
    'Acme Autonomous Corp',
  ]);
  await pool.query('INSERT INTO opc.company_guard (company_id) VALUES ($1)', [companyId]);
  await pool.query(
    'INSERT INTO opc.organization (company_id, id, parent_org_id, name) VALUES ($1, $2, NULL, $3)',
    [companyId, orgId, 'Root Org'],
  );
  await pool.query(
    `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle)
     VALUES
       ($1, $2, $3, 'human', 'Founder', NULL),
       ($1, $4, $3, 'agent', 'Worker-1', 'ACTIVE'),
       ($1, $5, $3, 'service', 'Verifier-Svc', NULL)`,
    [companyId, founderId, orgId, agentId, verifierId],
  );
  await pool.query(
    `INSERT INTO opc.budget_account (company_id, id, name, total_cap, allocated)
     VALUES ($1, $2, 'Primary Operating Account', 10000000, 1000000)`,
    [companyId, budgetAccountId],
  );
  await pool.query(
    `INSERT INTO opc.envelope (
       company_id, id, account_id, owner_principal_id, org_id,
       cap, free, delegated, held, risk, actual, net_overspend, frozen, closed
     ) VALUES ($1, $2, $3, $4, $5, 1000000, 1000000, 0, 0, 0, 0, 0, false, false)`,
    [companyId, envelopeId, budgetAccountId, founderId, orgId],
  );
  await pool.query(
    `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, envelope_id)
     VALUES ($1, $2, $3, $4, 'Test Task', $5)`,
    [companyId, taskId, orgId, founderId, envelopeId],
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
    orgId,
    founderId,
    agentId,
    verifierId,
    budgetAccountId,
    envelopeId,
    taskId,
    stepId,
    runId,
    leaseId,
  };
}

describe('M1 Core PostgreSQL Schema (0001_m1_kernel.sql)', () => {
  it('applies 0000 + 0001 cleanly, re-applies 0001 SQL idempotently, enforces company_id and zero RLS', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const rerun = await runMigrations(pool, REPO_MIGRATIONS_DIR);
      expect(rerun.applied).toEqual([]);
      expect(rerun.skipped).toContain('0000_phase0_meta.sql');
      expect(rerun.skipped).toContain('0001_m1_kernel.sql');

      // Re-execute 0001 DDL directly to confirm every CREATE/INDEX/TRIGGER statement is idempotent.
      const migrationSql = await readFile(join(REPO_MIGRATIONS_DIR, '0001_m1_kernel.sql'), 'utf8');
      await expect(pool.query(migrationSql)).resolves.toBeDefined();

      // Verify all expected M1 tables exist in opc schema.
      const tableResult = await pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'opc' AND table_type = 'BASE TABLE'`,
      );
      const presentTables = new Set(tableResult.rows.map((row) => row.table_name));
      for (const expectedTable of EXPECTED_M1_TABLES) {
        expect(presentTables.has(expectedTable), `Missing opc.${expectedTable}`).toBe(true);
      }

      // Verify every persisted domain table (except opc.company whose id IS the company ID) carries company_id UUID NOT NULL.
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

      // Verify Phase 1 has zero PostgreSQL RLS enabled.
      const rlsResult = await pool.query<{ relname: string; relrowsecurity: boolean }>(
        `SELECT c.relname, c.relrowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'opc' AND c.relkind = 'r'`,
      );
      for (const row of rlsResult.rows) {
        expect(row.relrowsecurity, `opc.${row.relname} must not have RLS in Phase 1`).toBe(false);
      }
    });
  });

  it('enforces organization single root, principal agent_lifecycle, and api_token hash-only checks', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedCoreEntities(pool);

      // Second root organization in same company must fail.
      await expect(
        pool.query(
          'INSERT INTO opc.organization (company_id, id, parent_org_id, name) VALUES ($1, $2, NULL, $3)',
          [seed.companyId, randomUUID(), 'Second Root'],
        ),
      ).rejects.toThrow();

      // Child organization under root succeeds.
      await expect(
        pool.query(
          'INSERT INTO opc.organization (company_id, id, parent_org_id, name) VALUES ($1, $2, $3, $4)',
          [seed.companyId, randomUUID(), seed.orgId, 'Engineering Dept'],
        ),
      ).resolves.toBeDefined();

      // Principal kind/lifecycle constraints.
      await expect(
        pool.query(
          `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle)
           VALUES ($1, $2, $3, 'human', 'Bad Human', 'ACTIVE')`,
          [seed.companyId, randomUUID(), seed.orgId],
        ),
      ).rejects.toThrow();

      await expect(
        pool.query(
          `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle)
           VALUES ($1, $2, $3, 'agent', 'Agent Without Lifecycle', NULL)`,
          [seed.companyId, randomUUID(), seed.orgId],
        ),
      ).rejects.toThrow();

      await expect(
        pool.query(
          `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle)
           VALUES ($1, $2, $3, 'agent', 'Agent Bad Lifecycle', 'DELETED')`,
          [seed.companyId, randomUUID(), seed.orgId],
        ),
      ).rejects.toThrow();

      // api_token rejects plaintext / malformed token_hash and accepts 64-char lowercase hex SHA-256.
      await expect(
        pool.query(
          `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label)
           VALUES ($1, $2, $3, 'opc_plaintext_secret_token', 'bad')`,
          [seed.companyId, randomUUID(), seed.founderId],
        ),
      ).rejects.toThrow();

      await expect(
        pool.query(
          `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label)
           VALUES ($1, $2, $3, $4, 'founder-cli')`,
          [seed.companyId, randomUUID(), seed.founderId, sha256Hex('raw-secret-token')],
        ),
      ).resolves.toBeDefined();
    });
  });

  it('enforces envelope conservation, reservation bounds, and usage_entry correction constraints', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedCoreEntities(pool);

      // Envelope violating cap = free + delegated + held + risk + actual must fail.
      await expect(
        pool.query(
          `INSERT INTO opc.envelope (
             company_id, id, account_id, cap, free, delegated, held, risk, actual
           ) VALUES ($1, $2, $3, 1000000, 900000, 200000, 0, 0, 0)`,
          [seed.companyId, randomUUID(), seed.budgetAccountId],
        ),
      ).rejects.toThrow();

      // Negative net_overspend must fail.
      await expect(
        pool.query(
          `INSERT INTO opc.envelope (
             company_id, id, account_id, cap, free, delegated, held, risk, actual, net_overspend
           ) VALUES ($1, $2, $3, 1000000, 1000000, 0, 0, 0, 0, -1)`,
          [seed.companyId, randomUUID(), seed.budgetAccountId],
        ),
      ).rejects.toThrow();

      // Reservation violating held + risk <= original_amount must fail.
      await expect(
        pool.query(
          `INSERT INTO opc.reservation (
             company_id, id, envelope_id, original_amount, held, risk
           ) VALUES ($1, $2, $3, 500000, 300000, 250000)`,
          [seed.companyId, randomUUID(), seed.envelopeId],
        ),
      ).rejects.toThrow();

      // Valid reservation succeeds.
      const reservationId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.reservation (
             company_id, id, envelope_id, original_amount, held, risk
           ) VALUES ($1, $2, $3, 500000, 500000, 0)`,
          [seed.companyId, reservationId, seed.envelopeId],
        ),
      ).resolves.toBeDefined();

      // usage_entry rejects negative amount without correction_of.
      await expect(
        pool.query(
          `INSERT INTO opc.usage_entry (
             company_id, id, envelope_id, reservation_id, provider_account, bill_line, amount, correction_of
           ) VALUES ($1, $2, $3, $4, 'openai:acct-1', 'line-neg', -100, NULL)`,
          [seed.companyId, randomUUID(), seed.envelopeId, reservationId],
        ),
      ).rejects.toThrow();

      // usage_entry rejects self-referential correction_of = id.
      const selfId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.usage_entry (
             company_id, id, envelope_id, reservation_id, provider_account, bill_line, amount, correction_of
           ) VALUES ($1, $2, $3, $4, 'openai:acct-1', 'line-self', -100, $2)`,
          [seed.companyId, selfId, seed.envelopeId, reservationId],
        ),
      ).rejects.toThrow();

      // Valid positive usage_entry + duplicate (company_id, provider_account, bill_line) rejected + negative correction succeeds.
      const originalUsageId = randomUUID();
      await pool.query(
        `INSERT INTO opc.usage_entry (
           company_id, id, envelope_id, reservation_id, provider_account, bill_line, amount
         ) VALUES ($1, $2, $3, $4, 'openai:acct-1', 'bill-001', 250000)`,
        [seed.companyId, originalUsageId, seed.envelopeId, reservationId],
      );

      await expect(
        pool.query(
          `INSERT INTO opc.usage_entry (
             company_id, id, envelope_id, reservation_id, provider_account, bill_line, amount
           ) VALUES ($1, $2, $3, $4, 'openai:acct-1', 'bill-001', 250000)`,
          [seed.companyId, randomUUID(), seed.envelopeId, reservationId],
        ),
      ).rejects.toThrow();

      await expect(
        pool.query(
          `INSERT INTO opc.usage_entry (
             company_id, id, envelope_id, reservation_id, provider_account, bill_line, amount, correction_of
           ) VALUES ($1, $2, $3, $4, 'openai:acct-1', 'bill-001-corr', -50000, $5)`,
          [seed.companyId, randomUUID(), seed.envelopeId, reservationId, originalUsageId],
        ),
      ).resolves.toBeDefined();
    });
  });

  it('enforces lease single-active partial unique indexes and state machine enums', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedCoreEntities(pool);

      const secondRunId = randomUUID();
      await pool.query(
        `INSERT INTO opc.run (company_id, id, task_id, step_id, worker_principal_id, status, attempt_no)
         VALUES ($1, $2, $3, $4, $5, 'RUNNING', 2)`,
        [seed.companyId, secondRunId, seed.taskId, seed.stepId, seed.agentId],
      );

      // Second active lease on same (company_id, step_id) must fail.
      await expect(
        pool.query(
          `INSERT INTO opc.lease (
             company_id, id, task_id, step_id, run_id, worker_principal_id,
             epoch, stop_epoch, recovery_epoch, active, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 2, 0, 0, true, clock_timestamp() + interval '1 minute')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.stepId, secondRunId, seed.agentId],
        ),
      ).rejects.toThrow();

      // Second active lease on same (company_id, run_id) for another step must also fail.
      const secondStepId = randomUUID();
      await pool.query(
        `INSERT INTO opc.step (company_id, id, task_id, step_key, title)
         VALUES ($1, $2, $3, 'step-2', 'Step Two')`,
        [seed.companyId, secondStepId, seed.taskId],
      );
      await expect(
        pool.query(
          `INSERT INTO opc.lease (
             company_id, id, task_id, step_id, run_id, worker_principal_id,
             epoch, stop_epoch, recovery_epoch, active, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 1, 0, 0, true, clock_timestamp() + interval '1 minute')`,
          [seed.companyId, randomUUID(), seed.taskId, secondStepId, seed.runId, seed.agentId],
        ),
      ).rejects.toThrow();

      // After deactivating first lease, epoch=2 active lease on secondRunId succeeds, while duplicate epoch=1 fails.
      await pool.query('UPDATE opc.lease SET active = false WHERE id = $1', [seed.leaseId]);
      await expect(
        pool.query(
          `INSERT INTO opc.lease (
             company_id, id, task_id, step_id, run_id, worker_principal_id,
             epoch, stop_epoch, recovery_epoch, active, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 1, 0, 0, true, clock_timestamp() + interval '1 minute')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.stepId, secondRunId, seed.agentId],
        ),
      ).rejects.toThrow();

      await expect(
        pool.query(
          `INSERT INTO opc.lease (
             company_id, id, task_id, step_id, run_id, worker_principal_id,
             epoch, stop_epoch, recovery_epoch, active, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 2, 0, 0, true, clock_timestamp() + interval '1 minute')`,
          [seed.companyId, randomUUID(), seed.taskId, seed.stepId, secondRunId, seed.agentId],
        ),
      ).resolves.toBeDefined();

      // Invalid status enum rejected on task.
      await expect(
        pool.query(
          `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
           VALUES ($1, $2, $3, $4, 'Bad Status Task', 'BOGUS_STATUS')`,
          [seed.companyId, randomUUID(), seed.orgId, seed.founderId],
        ),
      ).rejects.toThrow();
    });
  });

  it('enforces Separation of Duties CHECK constraints on approval, step_result, and reconciliation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedCoreEntities(pool);
      const paramsHash = sha256Hex('{"url":"https://example.com"}');
      const actionIntentId = randomUUID();

      await pool.query(
        `INSERT INTO opc.action_intent (
           company_id, id, task_id, step_id, run_id, requester_principal_id,
           capability_ref, business_key, params_json, params_hash
         ) VALUES ($1, $2, $3, $4, $5, $6, 'webhook.send', 'biz-1', '{"url":"https://example.com"}'::jsonb, $7)`,
        [
          seed.companyId,
          actionIntentId,
          seed.taskId,
          seed.stepId,
          seed.runId,
          seed.agentId,
          paramsHash,
        ],
      );

      // approval rejects issuer_id = requester_principal_id.
      await expect(
        pool.query(
          `INSERT INTO opc.approval (
             company_id, id, action_intent_id, requester_principal_id, issuer_id,
             capability_ref, params_hash, remaining, expires_at
           ) VALUES ($1, $2, $3, $4, $4, 'webhook.send', $5, 1, clock_timestamp() + interval '1 hour')`,
          [seed.companyId, randomUUID(), actionIntentId, seed.agentId, paramsHash],
        ),
      ).rejects.toThrow();

      // approval rejects negative remaining.
      await expect(
        pool.query(
          `INSERT INTO opc.approval (
             company_id, id, action_intent_id, requester_principal_id, issuer_id,
             capability_ref, params_hash, remaining, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'webhook.send', $6, -1, clock_timestamp() + interval '1 hour')`,
          [seed.companyId, randomUUID(), actionIntentId, seed.agentId, seed.founderId, paramsHash],
        ),
      ).rejects.toThrow();

      // approval rejects non-hex params_hash.
      await expect(
        pool.query(
          `INSERT INTO opc.approval (
             company_id, id, action_intent_id, requester_principal_id, issuer_id,
             capability_ref, params_hash, remaining, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'webhook.send', 'not-a-sha256', 1, clock_timestamp() + interval '1 hour')`,
          [seed.companyId, randomUUID(), actionIntentId, seed.agentId, seed.founderId],
        ),
      ).rejects.toThrow();

      // Distinct approver succeeds.
      const approvalId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.approval (
             company_id, id, action_intent_id, requester_principal_id, issuer_id,
             capability_ref, params_hash, remaining, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'webhook.send', $6, 1, clock_timestamp() + interval '1 hour')`,
          [
            seed.companyId,
            approvalId,
            actionIntentId,
            seed.agentId,
            seed.founderId,
            paramsHash,
          ],
        ),
      ).resolves.toBeDefined();

      // step_result rejects verifier_principal_id = producer_principal_id.
      await expect(
        pool.query(
          `INSERT INTO opc.step_result (
             company_id, id, task_id, step_id, run_id, lease_id,
             producer_principal_id, verifier_principal_id, verdict
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'PASS')`,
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
      ).rejects.toThrow();

      // step_result rejects invalid verdict.
      await expect(
        pool.query(
          `INSERT INTO opc.step_result (
             company_id, id, task_id, step_id, run_id, lease_id,
             producer_principal_id, verifier_principal_id, verdict
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'APPROVED')`,
          [
            seed.companyId,
            randomUUID(),
            seed.taskId,
            seed.stepId,
            seed.runId,
            seed.leaseId,
            seed.agentId,
            seed.verifierId,
          ],
        ),
      ).rejects.toThrow();

      // Distinct verifier with PASS succeeds.
      await expect(
        pool.query(
          `INSERT INTO opc.step_result (
             company_id, id, task_id, step_id, run_id, lease_id,
             producer_principal_id, verifier_principal_id, verdict
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PASS')`,
          [
            seed.companyId,
            randomUUID(),
            seed.taskId,
            seed.stepId,
            seed.runId,
            seed.leaseId,
            seed.agentId,
            seed.verifierId,
          ],
        ),
      ).resolves.toBeDefined();

      // reconciliation rejects reconciler_principal_id = producer_principal_id.
      const attemptId = randomUUID();
      await pool.query(
        `INSERT INTO opc.dispatch_attempt (
           company_id, id, action_intent_id, approval_id, task_id, step_id, run_id, lease_id,
           producer_principal_id, attempt_no, status, stop_epoch
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 'UNKNOWN', 0)`,
        [
          seed.companyId,
          attemptId,
          actionIntentId,
          approvalId,
          seed.taskId,
          seed.stepId,
          seed.runId,
          seed.leaseId,
          seed.agentId,
        ],
      );

      await expect(
        pool.query(
          `INSERT INTO opc.reconciliation (
             company_id, id, action_intent_id, dispatch_attempt_id,
             producer_principal_id, reconciler_principal_id,
             resolved_intent_status, resolved_attempt_status, evidence_ref
           ) VALUES ($1, $2, $3, $4, $5, $5, 'SUCCEEDED', 'EFFECT_CONFIRMED', 'ev-1')`,
          [seed.companyId, randomUUID(), actionIntentId, attemptId, seed.agentId],
        ),
      ).rejects.toThrow();
    });
  });

  it('protects immutable fact tables and artifact_version content binding with triggers', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedCoreEntities(pool);

      const usageId = randomUUID();
      await pool.query(
        `INSERT INTO opc.usage_entry (
           company_id, id, envelope_id, provider_account, bill_line, amount
         ) VALUES ($1, $2, $3, 'openai:main', 'line-1', 12000)`,
        [seed.companyId, usageId, seed.envelopeId],
      );

      const outboxId = randomUUID();
      await pool.query(
        `INSERT INTO opc.outbox_event (
           company_id, id, stream_sequence, event_type, aggregate_type, aggregate_id, actor_principal_id
         ) VALUES ($1, $2, 1, 'task.created', 'task', $3, $4)`,
        [seed.companyId, outboxId, seed.taskId, seed.founderId],
      );

      const receiptId = randomUUID();
      await pool.query(
        `INSERT INTO opc.command_receipt (
           company_id, id, principal_id, operation, idempotency_key, request_hash, status
         ) VALUES ($1, $2, $3, 'CreateTask', 'idem-1', $4, 'SUCCEEDED')`,
        [seed.companyId, receiptId, seed.founderId, sha256Hex('cmd-1')],
      );

      const auditId = randomUUID();
      await pool.query(
        `INSERT INTO opc.audit_log (
           company_id, id, principal_id, operation, target_type, target_id, command_receipt_id
         ) VALUES ($1, $2, $3, 'CreateTask', 'task', $4, $5)`,
        [seed.companyId, auditId, seed.founderId, seed.taskId, receiptId],
      );

      const inboxId = randomUUID();
      await pool.query(
        `INSERT INTO opc.inbox_receipt (
           company_id, id, source, external_event_id, event_type, payload_hash
         ) VALUES ($1, $2, 'webhook', 'ext-1', 'payment.settled', $3)`,
        [seed.companyId, inboxId, sha256Hex('{"ok":true}')],
      );

      // All 5 required immutable fact tables reject UPDATE and DELETE with immutable fact error.
      const immutableAssertions: Array<{
        table: string;
        id: string;
        updateSql: string;
      }> = [
        {
          table: 'opc.usage_entry',
          id: usageId,
          updateSql: 'UPDATE opc.usage_entry SET amount = 0 WHERE id = $1',
        },
        {
          table: 'opc.outbox_event',
          id: outboxId,
          updateSql: "UPDATE opc.outbox_event SET event_type = 'tampered' WHERE id = $1",
        },
        {
          table: 'opc.command_receipt',
          id: receiptId,
          updateSql: "UPDATE opc.command_receipt SET operation = 'Tamper' WHERE id = $1",
        },
        {
          table: 'opc.audit_log',
          id: auditId,
          updateSql: "UPDATE opc.audit_log SET operation = 'Tamper' WHERE id = $1",
        },
        {
          table: 'opc.inbox_receipt',
          id: inboxId,
          updateSql: "UPDATE opc.inbox_receipt SET event_type = 'tampered' WHERE id = $1",
        },
      ];

      for (const item of immutableAssertions) {
        await expect(pool.query(item.updateSql, [item.id])).rejects.toThrow(
          /immutable fact cannot be modified or deleted/,
        );
        await expect(
          pool.query(`DELETE FROM ${item.table} WHERE id = $1`, [item.id]),
        ).rejects.toThrow(/immutable fact cannot be modified or deleted/);
      }

      // artifact_version protects content binding while allowing one-time NULL -> non-NULL verification_ref.
      const artifactId = randomUUID();
      const contentHash = sha256Hex('alpha\nbeta\n');
      await pool.query(
        `INSERT INTO opc.artifact_version (
           company_id, id, task_id, step_id, producer_principal_id,
           logical_id, version, content_hash, storage_ref, byte_length
         ) VALUES ($1, $2, $3, $4, $5, 'dedupe-output', 1, $6, 'blobs/ab/cd/hash', 11)`,
        [seed.companyId, artifactId, seed.taskId, seed.stepId, seed.agentId, contentHash],
      );

      await expect(
        pool.query('DELETE FROM opc.artifact_version WHERE id = $1', [artifactId]),
      ).rejects.toThrow(/immutable/);

      await expect(
        pool.query('UPDATE opc.artifact_version SET content_hash = $1 WHERE id = $2', [
          sha256Hex('tampered'),
          artifactId,
        ]),
      ).rejects.toThrow(/immutable/);

      await expect(
        pool.query('UPDATE opc.artifact_version SET storage_ref = $1 WHERE id = $2', [
          'blobs/other',
          artifactId,
        ]),
      ).rejects.toThrow(/immutable/);

      await expect(
        pool.query('UPDATE opc.artifact_version SET version = 2 WHERE id = $1', [artifactId]),
      ).rejects.toThrow(/immutable/);

      // One-time NULL -> non-NULL verification_ref update succeeds.
      await expect(
        pool.query('UPDATE opc.artifact_version SET verification_ref = $1 WHERE id = $2', [
          'verify-receipt-001',
          artifactId,
        ]),
      ).resolves.toBeDefined();

      // Second verification_ref update must fail.
      await expect(
        pool.query('UPDATE opc.artifact_version SET verification_ref = $1 WHERE id = $2', [
          'verify-receipt-002',
          artifactId,
        ]),
      ).rejects.toThrow(/immutable/);
    });
  });

  it('enforces global provider_account fingerprint uniqueness, quota/wait/action constraints, and external_effect/reconciliation immutability', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedCoreEntities(pool);

      const otherCompanyId = randomUUID();
      await pool.query('INSERT INTO opc.company (id, name) VALUES ($1, $2)', [
        otherCompanyId,
        'Second Co',
      ]);

      const providerAccountId = randomUUID();
      await pool.query(
        `INSERT INTO opc.provider_account (
           company_id, id, provider_name, account_fingerprint, credential_ref
         ) VALUES ($1, $2, 'openai', 'fp-openai-shared-secret', 'env:OPENAI_KEY')`,
        [seed.companyId, providerAccountId],
      );

      // Same account_fingerprint in another company must fail (global uniqueness).
      await expect(
        pool.query(
          `INSERT INTO opc.provider_account (
             company_id, id, provider_name, account_fingerprint, credential_ref
           ) VALUES ($1, $2, 'openai', 'fp-openai-shared-secret', 'env:OPENAI_KEY_2')`,
          [otherCompanyId, randomUUID()],
        ),
      ).rejects.toThrow();

      // RPM rule with window_ms = 0 must fail.
      await expect(
        pool.query(
          `INSERT INTO opc.provider_limit_rule (
             company_id, id, provider_account_id, dimension, limit_value, window_ms
           ) VALUES ($1, $2, $3, 'RPM', 60, 0)`,
          [seed.companyId, randomUUID(), providerAccountId],
        ),
      ).rejects.toThrow();

      // Invalid agent_request_ticket state must fail.
      await expect(
        pool.query(
          `INSERT INTO opc.agent_request_ticket (
             company_id, id, principal_id, provider_account_id, request_kind, request_key,
             request_hash, state, queue_seq, expires_at, request_deadline
           ) VALUES (
             $1, $2, $3, $4, 'MODEL_CALL', 'req-1', $5, 'RUNNING', 1,
             clock_timestamp() + interval '5 seconds', clock_timestamp() + interval '10 seconds'
           )`,
          [seed.companyId, randomUUID(), seed.agentId, providerAccountId, sha256Hex('req-1')],
        ),
      ).rejects.toThrow();

      // Invalid wait_registration (TIMER without deadline_at) must fail.
      const anchorId = randomUUID();
      await pool.query(
        `INSERT INTO opc.wait_anchor (
           company_id, id, task_id, run_id, step_id, lease_id, anchor_sequence
         ) VALUES ($1, $2, $3, $4, $5, $6, 10)`,
        [seed.companyId, anchorId, seed.taskId, seed.runId, seed.stepId, seed.leaseId],
      );
      await expect(
        pool.query(
          `INSERT INTO opc.wait_registration (
             company_id, id, anchor_id, task_id, step_id, run_id,
             wait_kind, anchor_sequence, deadline_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 'TIMER', 10, NULL)`,
          [seed.companyId, randomUUID(), anchorId, seed.taskId, seed.stepId, seed.runId],
        ),
      ).rejects.toThrow();

      // dispatch_attempt rejects second in-flight attempt for same action_intent; external_effect & reconciliation are immutable.
      const paramsHash = sha256Hex('{"msg":"hi"}');
      const intentId = randomUUID();
      await pool.query(
        `INSERT INTO opc.action_intent (
           company_id, id, task_id, step_id, run_id, requester_principal_id,
           capability_ref, business_key, params_hash
         ) VALUES ($1, $2, $3, $4, $5, $6, 'slack.post', 'biz-2', $7)`,
        [seed.companyId, intentId, seed.taskId, seed.stepId, seed.runId, seed.agentId, paramsHash],
      );

      const attempt1 = randomUUID();
      await pool.query(
        `INSERT INTO opc.dispatch_attempt (
           company_id, id, action_intent_id, task_id, step_id, run_id, lease_id,
           producer_principal_id, attempt_no, status, stop_epoch
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 'UNKNOWN', 0)`,
        [
          seed.companyId,
          attempt1,
          intentId,
          seed.taskId,
          seed.stepId,
          seed.runId,
          seed.leaseId,
          seed.agentId,
        ],
      );

      await expect(
        pool.query(
          `INSERT INTO opc.dispatch_attempt (
             company_id, id, action_intent_id, task_id, step_id, run_id, lease_id,
             producer_principal_id, attempt_no, status, stop_epoch
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 2, 'AUTHORIZED', 0)`,
          [
            seed.companyId,
            randomUUID(),
            intentId,
            seed.taskId,
            seed.stepId,
            seed.runId,
            seed.leaseId,
            seed.agentId,
          ],
        ),
      ).rejects.toThrow();

      const effectId = randomUUID();
      await pool.query(
        `INSERT INTO opc.external_effect (
           company_id, id, action_intent_id, dispatch_attempt_id, provider_account,
           receipt_key, effect_status, recorded_by_principal_id
         ) VALUES ($1, $2, $3, $4, 'slack:ws1', 'msg-123', 'EFFECT_CONFIRMED', $5)`,
        [seed.companyId, effectId, intentId, attempt1, seed.verifierId],
      );

      const reconciliationId = randomUUID();
      await pool.query(
        `INSERT INTO opc.reconciliation (
           company_id, id, action_intent_id, dispatch_attempt_id, external_effect_id,
           producer_principal_id, reconciler_principal_id,
           resolved_intent_status, resolved_attempt_status, evidence_ref
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'SUCCEEDED', 'EFFECT_CONFIRMED', 'ev-ok')`,
        [
          seed.companyId,
          reconciliationId,
          intentId,
          attempt1,
          effectId,
          seed.agentId,
          seed.verifierId,
        ],
      );

      await expect(
        pool.query("UPDATE opc.external_effect SET receipt_key = 'tamper' WHERE id = $1", [
          effectId,
        ]),
      ).rejects.toThrow(/immutable fact cannot be modified or deleted/);
      await expect(
        pool.query('DELETE FROM opc.external_effect WHERE id = $1', [effectId]),
      ).rejects.toThrow(/immutable fact cannot be modified or deleted/);

      await expect(
        pool.query("UPDATE opc.reconciliation SET evidence_ref = 'tamper' WHERE id = $1", [
          reconciliationId,
        ]),
      ).rejects.toThrow(/immutable fact cannot be modified or deleted/);
      await expect(
        pool.query('DELETE FROM opc.reconciliation WHERE id = $1', [reconciliationId]),
      ).rejects.toThrow(/immutable fact cannot be modified or deleted/);
    });
  });
});
