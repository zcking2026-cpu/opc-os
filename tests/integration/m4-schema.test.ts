import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS,
  ATTENTION_ITEM_STATUSES,
  ATTENTION_PRIORITIES,
  COMMITMENT_STATUSES,
  FULFILLMENT_VERDICTS,
  PROACTIVE_OUTCOMES,
  PRODUCT_STATUSES,
  PROJECT_STATUSES,
  RECONCILIATION_STATUSES,
  SUPPORT_CASE_STATUSES,
} from '../../packages/domain/src/index.js';
import { runMigrations, withIsolatedTestDb } from '../../packages/kernel/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const EXPECTED_M4_TABLES = [
  'project',
  'product',
  'product_version',
  'customer_ref',
  'order_ref',
  'customer_commitment',
  'fulfillment',
  'fulfillment_acceptance',
  'support_case',
  'commercial_fact',
  'commercial_reconciliation',
  'initiative_policy_revision',
  'initiative_head',
  'initiative_occurrence',
  'initiative_task_binding',
  'attention_item',
  'attention_preference',
  'backup_snapshot',
  'recovery_drill',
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

interface SeededM4Core {
  companyId: string;
  otherCompanyId: string;
  rootOrgId: string;
  opsOrgId: string;
  otherOrgId: string;
  founderId: string;
  operatorId: string;
  reviewerId: string;
  agentId: string;
  otherPrincipalId: string;
  taskId: string;
  taskId2: string;
  artifactVersionId: string;
  outboxEventId1: string;
  outboxEventId2: string;
}

async function seedM4Core(pool: TestPool): Promise<SeededM4Core> {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const rootOrgId = randomUUID();
  const opsOrgId = randomUUID();
  const otherOrgId = randomUUID();
  const founderId = randomUUID();
  const operatorId = randomUUID();
  const reviewerId = randomUUID();
  const agentId = randomUUID();
  const otherPrincipalId = randomUUID();
  const taskId = randomUUID();
  const taskId2 = randomUUID();
  const artifactVersionId = randomUUID();
  const outboxEventId1 = randomUUID();
  const outboxEventId2 = randomUUID();

  await pool.query('INSERT INTO opc.company (id, name) VALUES ($1, $2), ($3, $4)', [
    companyId,
    'Acme M4 Corp',
    otherCompanyId,
    'Other M4 Corp',
  ]);
  await pool.query('INSERT INTO opc.company_guard (company_id) VALUES ($1), ($2)', [
    companyId,
    otherCompanyId,
  ]);
  await pool.query(
    `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
     VALUES
       ($1, $2, NULL, 'Executive'),
       ($1, $3, $2, 'Commercial Ops'),
       ($4, $5, NULL, 'Other Root')`,
    [companyId, rootOrgId, opsOrgId, otherCompanyId, otherOrgId],
  );
  await pool.query(
    `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle, active)
     VALUES
       ($1, $2, $3, 'human', 'Founder', NULL, true),
       ($1, $4, $5, 'service', 'Billing-Sync', NULL, true),
       ($1, $6, $5, 'human', 'Auditor', NULL, true),
       ($1, $7, $5, 'agent', 'Delivery-Agent', 'ACTIVE', true),
       ($8, $9, $10, 'human', 'Other Founder', NULL, true)`,
    [
      companyId,
      founderId,
      rootOrgId,
      operatorId,
      opsOrgId,
      reviewerId,
      agentId,
      otherCompanyId,
      otherPrincipalId,
      otherOrgId,
    ],
  );
  await pool.query(
    `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, owner_principal_id, title)
     VALUES
       ($1, $2, $3, $4, $4, 'M4 Seed Task 1'),
       ($1, $5, $3, $4, $4, 'M4 Seed Task 2')`,
    [companyId, taskId, opsOrgId, founderId, taskId2],
  );
  await pool.query(
    `INSERT INTO opc.artifact_version (
       company_id, id, task_id, producer_principal_id, logical_id, version, content_hash, storage_ref, byte_length
     ) VALUES ($1, $2, $3, $4, 'deliverable-pack', 1, $5, 'artifacts/deliverable-pack-v1.tgz', 1024)`,
    [companyId, artifactVersionId, taskId, agentId, sha256Hex('deliverable-pack-v1')],
  );
  await pool.query(
    `INSERT INTO opc.outbox_event (
       company_id, id, stream_sequence, event_type, aggregate_type, aggregate_id, actor_principal_id
     ) VALUES
       ($1, $2, 1, 'order.settled', 'order', 'ord-1', $4),
       ($1, $3, 2, 'support.escalated', 'support_case', 'case-1', $4)`,
    [companyId, outboxEventId1, outboxEventId2, operatorId],
  );

  return {
    companyId,
    otherCompanyId,
    rootOrgId,
    opsOrgId,
    otherOrgId,
    founderId,
    operatorId,
    reviewerId,
    agentId,
    otherPrincipalId,
    taskId,
    taskId2,
    artifactVersionId,
    outboxEventId1,
    outboxEventId2,
  };
}

describe('M4 PostgreSQL Schema (0004_m4_business_ops_and_reliability.sql)', () => {
  it('applies 0000..0004 idempotently, creates all 19 M4 tables with company_id uuid NOT NULL, bigint financial/epoch fields, and zero RLS', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const rerun = await runMigrations(pool, REPO_MIGRATIONS_DIR);
      expect(rerun.applied).toEqual([]);
      expect(rerun.skipped).toContain('0000_phase0_meta.sql');
      expect(rerun.skipped).toContain('0001_m1_kernel.sql');
      expect(rerun.skipped).toContain('0002_m2_org_and_hr.sql');
      expect(rerun.skipped).toContain('0003_m3_memory_capability_evolution.sql');
      expect(rerun.skipped).toContain('0004_m4_business_ops_and_reliability.sql');

      const migration0004Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0004_m4_business_ops_and_reliability.sql'),
        'utf8',
      );
      expect(migration0004Sql).not.toMatch(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
      await expect(pool.query(migration0004Sql)).resolves.toBeDefined();

      const tableResult = await pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'opc' AND table_type = 'BASE TABLE'`,
      );
      const presentTables = new Set(tableResult.rows.map((row) => row.table_name));
      for (const expectedTable of EXPECTED_M4_TABLES) {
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
        expect(row.relrowsecurity, `opc.${row.relname} must not enable RLS in Phase 4`).toBe(false);
      }

      const bigintCheck = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'opc'
           AND (
             (table_name = 'commercial_fact' AND column_name = 'amount_minor')
             OR (table_name = 'backup_snapshot' AND column_name IN ('stop_epoch_at_backup', 'recovery_epoch_at_backup'))
             OR (table_name = 'recovery_drill' AND column_name IN ('prior_recovery_epoch', 'external_anchor_epoch', 'new_recovery_epoch'))
           )`,
      );
      expect(bigintCheck.rows).toHaveLength(6);
      for (const row of bigintCheck.rows) {
        expect(row.data_type, `opc.${row.table_name}.${row.column_name}`).toBe('bigint');
      }
    });
  });

  it('enforces commercial schema: project, product, immutable product_version, customer/order_ref, commitment successor & TRANSFERRED parity, fulfillment SoD, and support_case', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM4Core(pool);

      // Project states & invalid state/version check
      for (const st of PROJECT_STATUSES) {
        await expect(
          pool.query(
            `INSERT INTO opc.project (
               company_id, id, owner_principal_id, name, goal_ref, acceptance_ref, state
             ) VALUES ($1, $2, $3, $4, 'goal:launch', 'acc:launch', $5)`,
            [seed.companyId, randomUUID(), seed.founderId, `Proj-${st}`, st],
          ),
        ).resolves.toBeDefined();
      }
      await expectPgError(
        pool.query(
          `INSERT INTO opc.project (
             company_id, id, owner_principal_id, name, goal_ref, acceptance_ref, state
           ) VALUES ($1, $2, $3, 'Bad', 'goal:1', 'acc:1', 'BOGUS')`,
          [seed.companyId, randomUUID(), seed.founderId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.project (
             company_id, id, owner_principal_id, name, goal_ref, acceptance_ref
           ) VALUES ($1, $2, $3, 'CrossTenant', 'goal:1', 'acc:1')`,
          [seed.otherCompanyId, randomUUID(), seed.founderId],
        ),
        { code: '23503' },
      );

      // Product & immutable product_version
      const prodId = randomUUID();
      for (const st of PRODUCT_STATUSES) {
        const pid = st === 'OPERATING' ? prodId : randomUUID();
        await expect(
          pool.query(
            `INSERT INTO opc.product (
               company_id, id, owner_principal_id, name, maintenance_ref, state
             ) VALUES ($1, $2, $3, $4, 'runbook:prod', $5)`,
            [seed.companyId, pid, seed.founderId, `Prod-${st}`, st],
          ),
        ).resolves.toBeDefined();
      }

      await pool.query(
        `INSERT INTO opc.product_version (
           company_id, product_id, version, artifact_version_id, release_decision_ref, verification_ref
         ) VALUES ($1, $2, 1, $3, 'rel:v1', 'verif:v1')`,
        [seed.companyId, prodId, seed.artifactVersionId],
      );
      await expectPgError(
        pool.query(
          "UPDATE opc.product_version SET release_decision_ref = 'tamper' WHERE company_id = $1 AND product_id = $2 AND version = 1",
          [seed.companyId, prodId],
        ),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query(
          'DELETE FROM opc.product_version WHERE company_id = $1 AND product_id = $2 AND version = 1',
          [seed.companyId, prodId],
        ),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // Customers & immutable orders
      const custAId = randomUUID();
      const custBId = randomUUID();
      await pool.query(
        `INSERT INTO opc.customer_ref (
           company_id, id, provider, provider_account, external_key, display_name, rights_ref
         ) VALUES
           ($1, $2, 'stripe', 'acct_1', 'cus_A', 'Customer A', 'rights:gdpr-1'),
           ($1, $3, 'stripe', 'acct_1', 'cus_B', 'Customer B', 'rights:gdpr-2')`,
        [seed.companyId, custAId, custBId],
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.customer_ref (
             company_id, id, provider, provider_account, external_key, display_name, rights_ref
           ) VALUES ($1, $2, 'stripe', 'acct_1', 'cus_A', 'Dup Customer A', 'rights:gdpr-1')`,
          [seed.companyId, randomUUID()],
        ),
        { code: '23505' },
      );

      const orderAId = randomUUID();
      const orderBId = randomUUID();
      await pool.query(
        `INSERT INTO opc.order_ref (
           company_id, id, customer_id, provider, provider_account, external_key, currency, currency_exponent
         ) VALUES
           ($1, $2, $3, 'stripe', 'acct_1', 'ord_A', 'USD', 2),
           ($1, $4, $5, 'stripe', 'acct_1', 'ord_B', 'EUR', 2)`,
        [seed.companyId, orderAId, custAId, orderBId, custBId],
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.order_ref (
             company_id, id, customer_id, provider, provider_account, external_key, currency, currency_exponent
           ) VALUES ($1, $2, $3, 'stripe', 'acct_1', 'ord_bad_cur', 'usd', 2)`,
          [seed.companyId, randomUUID(), custAId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query("UPDATE opc.order_ref SET currency = 'JPY' WHERE id = $1", [orderAId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.order_ref WHERE id = $1', [orderAId]),
        { code: 'P0001' },
      );

      // Customer commitment: cross-customer order rejected, self-transfer rejected, TRANSFERRED evidence parity, same-customer successor enforced!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.customer_commitment (
             company_id, id, customer_id, order_id, product_id, product_version, owner_principal_id,
             scope_ref, acceptance_ref, authorization_ref
           ) VALUES ($1, $2, $3, $4, $5, 1, $6, 'scope:a', 'acc:a', 'auth:a')`,
          [seed.companyId, randomUUID(), custAId, orderBId, prodId, seed.founderId],
        ),
        { code: '23503' },
      );

      // Non-array required_scope_parts_json rejected (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.customer_commitment (
             company_id, id, customer_id, order_id, product_id, product_version, owner_principal_id,
             scope_ref, required_scope_parts_json, acceptance_ref, authorization_ref
           ) VALUES ($1, $2, $3, $4, $5, 1, $6, 'scope:bad-json', '{"part":1}'::jsonb, 'acc:a', 'auth:a')`,
          [seed.companyId, randomUUID(), custAId, orderAId, prodId, seed.founderId],
        ),
        { code: '23514' },
      );

      const commA1Id = randomUUID();
      const commA2Id = randomUUID();
      const commB1Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.customer_commitment (
           company_id, id, customer_id, order_id, product_id, product_version, owner_principal_id,
           scope_ref, required_scope_parts_json, acceptance_ref, authorization_ref, state
         ) VALUES
           ($1, $2, $3, $4, $5, 1, $6, 'scope:a1', '["deliverable","onboarding"]'::jsonb, 'acc:a1', 'auth:a1', 'OPEN'),
           ($1, $7, $3, $4, $5, 1, $6, 'scope:a2', '["deliverable"]'::jsonb, 'acc:a2', 'auth:a2', 'OPEN'),
           ($1, $8, $9, $10, $5, 1, $6, 'scope:b1', '["deliverable"]'::jsonb, 'acc:b1', 'auth:b1', 'OPEN')`,
        [
          seed.companyId,
          commA1Id,
          custAId,
          orderAId,
          prodId,
          seed.founderId,
          commA2Id,
          commB1Id,
          custBId,
          orderBId,
        ],
      );

      // Self-transfer, whitespace/tab/newline-only evidence, half-populated transfer on OPEN, & cross-customer transfer must fail!
      await expectPgError(
        pool.query(
          `UPDATE opc.customer_commitment
           SET state = 'TRANSFERRED', successor_commitment_id = $1, transfer_evidence_ref = 'xfer:self'
           WHERE id = $1`,
          [commA1Id],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.customer_commitment
           SET state = 'TRANSFERRED', successor_commitment_id = $2, transfer_evidence_ref = E' \t\r\n '
           WHERE id = $1`,
          [commA1Id, commA2Id],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.customer_commitment
           SET state = 'OPEN', successor_commitment_id = $2, transfer_evidence_ref = NULL
           WHERE id = $1`,
          [commA1Id, commA2Id],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.customer_commitment
           SET state = 'OPEN', successor_commitment_id = NULL, transfer_evidence_ref = 'xfer:half-populated'
           WHERE id = $1`,
          [commA1Id],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.customer_commitment
           SET state = 'OPEN', successor_commitment_id = $2, transfer_evidence_ref = 'xfer:not-transferred'
           WHERE id = $1`,
          [commA1Id, commA2Id],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.customer_commitment
           SET state = 'TRANSFERRED', successor_commitment_id = $2, transfer_evidence_ref = 'xfer:cross-cust'
           WHERE id = $1`,
          [commA1Id, commB1Id],
        ),
        { code: '23503' },
      );

      // Valid same-customer transfer succeeds!
      await expect(
        pool.query(
          `UPDATE opc.customer_commitment
           SET state = 'TRANSFERRED', successor_commitment_id = $2, transfer_evidence_ref = 'xfer:signed-addendum-1'
           WHERE id = $1`,
          [commA1Id, commA2Id],
        ),
      ).resolves.toBeDefined();
      expect(COMMITMENT_STATUSES).toHaveLength(6);

      // Fulfillment & non-spoofable acceptance SoD
      const fulfillmentId = randomUUID();
      await pool.query(
        `INSERT INTO opc.fulfillment (
           company_id, id, commitment_id, producer_principal_id, artifact_version_id, evidence_ref, scope_part_ref
         ) VALUES ($1, $2, $3, $4, $5, 'ev:delivery-1', 'deliverable')`,
        [seed.companyId, fulfillmentId, commA2Id, seed.agentId, seed.artifactVersionId],
      );
      await expectPgError(
        pool.query("UPDATE opc.fulfillment SET evidence_ref = 'tamper' WHERE id = $1", [fulfillmentId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.fulfillment WHERE id = $1', [fulfillmentId]),
        { code: 'P0001' },
      );

      // Self-acceptance (reviewer == producer) blocked by CHECK (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.fulfillment_acceptance (
             company_id, id, commitment_id, fulfillment_id, producer_principal_id, reviewer_principal_id, verdict, evidence_ref
           ) VALUES ($1, $2, $3, $4, $5, $5, 'ACCEPTED', 'ev:self')`,
          [seed.companyId, randomUUID(), commA2Id, fulfillmentId, seed.agentId],
        ),
        { code: '23514' },
      );
      // Producer spoofing (claiming founderId produced fulfillment when agentId produced it) blocked by composite FK (23503)!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.fulfillment_acceptance (
             company_id, id, commitment_id, fulfillment_id, producer_principal_id, reviewer_principal_id, verdict, evidence_ref
           ) VALUES ($1, $2, $3, $4, $5, $6, 'ACCEPTED', 'ev:spoof')`,
          [seed.companyId, randomUUID(), commA2Id, fulfillmentId, seed.founderId, seed.reviewerId],
        ),
        { code: '23503' },
      );
      // Wrong commitment_id blocked by composite FK (23503)!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.fulfillment_acceptance (
             company_id, id, commitment_id, fulfillment_id, producer_principal_id, reviewer_principal_id, verdict, evidence_ref
           ) VALUES ($1, $2, $3, $4, $5, $6, 'ACCEPTED', 'ev:wrong-comm')`,
          [seed.companyId, randomUUID(), commA1Id, fulfillmentId, seed.agentId, seed.reviewerId],
        ),
        { code: '23503' },
      );

      for (const verdict of FULFILLMENT_VERDICTS) {
        const accId = randomUUID();
        await pool.query(
          `INSERT INTO opc.fulfillment_acceptance (
             company_id, id, commitment_id, fulfillment_id, producer_principal_id, reviewer_principal_id, verdict, evidence_ref
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            seed.companyId,
            accId,
            commA2Id,
            fulfillmentId,
            seed.agentId,
            seed.reviewerId,
            verdict,
            `ev:${verdict}`,
          ],
        );
        await expectPgError(
          pool.query("UPDATE opc.fulfillment_acceptance SET verdict = 'REJECTED' WHERE id = $1", [accId]),
          { code: 'P0001' },
        );
        await expectPgError(
          pool.query('DELETE FROM opc.fulfillment_acceptance WHERE id = $1', [accId]),
          { code: 'P0001' },
        );
      }

      // Support cases enforce same-customer commitment FK & valid states
      await expectPgError(
        pool.query(
          `INSERT INTO opc.support_case (
             company_id, id, customer_id, commitment_id, owner_principal_id, summary
           ) VALUES ($1, $2, $3, $4, $5, 'Wrong customer commitment')`,
          [seed.companyId, randomUUID(), custBId, commA2Id, seed.founderId],
        ),
        { code: '23503' },
      );
      for (const st of SUPPORT_CASE_STATUSES) {
        await expect(
          pool.query(
            `INSERT INTO opc.support_case (
               company_id, id, customer_id, commitment_id, owner_principal_id, summary, state
             ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [seed.companyId, randomUUID(), custAId, commA2Id, seed.founderId, `Case ${st}`, st],
          ),
        ).resolves.toBeDefined();
      }
    });
  });

  it('enforces commercial_fact anti-agent trigger, simulation/replay block, correction currency/provider/stage parity, immutability, and commercial_reconciliation SoD', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM4Core(pool);
      const nowIso = '2026-12-01T00:00:00Z';

      // Agent CAN insert ESTIMATED commercial facts (but CANNOT insert CORRECTION targeting ESTIMATED!)
      const estId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'internal', 'pipeline', 'est-1', $3, 'ESTIMATED', 50000, 'USD', 2, 'pipeline:deal-1', $4, $5)`,
          [seed.companyId, estId, sha256Hex('est-1'), seed.agentId, nowIso],
        ),
      ).resolves.toBeDefined();

      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, corrects_id, target_kind,
             evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'internal', 'pipeline', 'agent-corr-est', $3, 'CORRECTION', -100, 'USD', 2, $4, 'ESTIMATED', 'pipeline:corr', $5, $6)`,
          [seed.companyId, randomUUID(), sha256Hex('agent-corr-est'), estId, seed.agentId, nowIso],
        ),
        { code: 'P0001', message: /agents cannot record authoritative commercial facts/ },
      );

      // Human CORRECTION stage switch ESTIMATED -> REVENUE rejected!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, corrects_id, target_kind,
             evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'internal', 'pipeline', 'human-corr-est-switch', $3, 'CORRECTION', 100, 'USD', 2, $4, 'REVENUE', 'pipeline:corr-switch', $5, $6)`,
          [seed.companyId, randomUUID(), sha256Hex('human-corr-est-switch'), estId, seed.operatorId, nowIso],
        ),
        { code: 'P0001', message: /does not match parent effective stage/ },
      );

      // Order-linked commercial_fact enforces (currency, currency_exponent) parity with order_ref, and CORRECTION preserves order_id!
      const custId = randomUUID();
      const orderUsdId = randomUUID();
      const orderUsd2Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.customer_ref (
           company_id, id, provider, provider_account, external_key, display_name, rights_ref
         ) VALUES ($1, $2, 'stripe', 'acct_live', 'cus_rev', 'Rev Customer', 'rights:rev')`,
        [seed.companyId, custId],
      );
      await pool.query(
        `INSERT INTO opc.order_ref (
           company_id, id, customer_id, provider, provider_account, external_key, currency, currency_exponent
         ) VALUES
           ($1, $2, $3, 'stripe', 'acct_live', 'ord_usd_1', 'USD', 2),
           ($1, $4, $3, 'stripe', 'acct_live', 'ord_usd_2', 'USD', 2)`,
        [seed.companyId, orderUsdId, custId, orderUsd2Id],
      );

      // order_id currency/exponent mismatch rejected by composite FK (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, order_id, evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_live', 'ord-bad-cur', $3, 'REVENUE', 1000, 'EUR', 2, $4, 'stripe:inv_bad_cur', $5, $6)`,
          [seed.companyId, randomUUID(), sha256Hex('ord-bad-cur'), orderUsdId, seed.operatorId, nowIso],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, order_id, evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_live', 'ord-bad-exp', $3, 'REVENUE', 1000, 'USD', 6, $4, 'stripe:inv_bad_exp', $5, $6)`,
          [seed.companyId, randomUUID(), sha256Hex('ord-bad-exp'), orderUsdId, seed.operatorId, nowIso],
        ),
        { code: '23503' },
      );

      // Agent CANNOT insert ANY authoritative fact kind (ORDER, REVENUE, CASH_IN, CASH_OUT, COST, REFUND, RECEIVABLE, PAYABLE, CORRECTION)
      const baseRevenueId = randomUUID();
      await pool.query(
        `INSERT INTO opc.commercial_fact (
           company_id, id, provider, provider_account, event_key, payload_hash, kind,
           amount_minor, currency, currency_exponent, order_id, evidence_ref, recorded_by_principal_id, occurred_at
         ) VALUES ($1, $2, 'stripe', 'acct_live', 'rev-1', $3, 'REVENUE', 100000, 'USD', 2, $4, 'stripe:inv_1', $5, $6)`,
        [seed.companyId, baseRevenueId, sha256Hex('rev-1'), orderUsdId, seed.operatorId, nowIso],
      );

      for (const forbiddenKind of AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.commercial_fact (
               company_id, id, provider, provider_account, event_key, payload_hash, kind,
               amount_minor, currency, currency_exponent, order_id, corrects_id, target_kind,
               evidence_ref, recorded_by_principal_id, occurred_at
             ) VALUES (
               $1, $2, 'stripe', 'acct_live', $3, $4, $5,
               1000, 'USD', 2, $6, $7, $8,
               'stripe:evt', $9, $10
             )`,
            [
              seed.companyId,
              randomUUID(),
              `agent-bad-${forbiddenKind}`,
              sha256Hex(`agent-bad-${forbiddenKind}`),
              forbiddenKind,
              forbiddenKind === 'CORRECTION' ? orderUsdId : null,
              forbiddenKind === 'CORRECTION' ? baseRevenueId : null,
              forbiddenKind === 'CORRECTION' ? 'REVENUE' : null,
              seed.agentId,
              nowIso,
            ],
          ),
          { code: 'P0001', message: /agents cannot record authoritative commercial facts/ },
        );
      }

      // Human/service CANNOT back non-ESTIMATED commercial facts with replay: or simulation: evidence (including tab/newline whitespace)!
      for (const badRef of [
        'replay:run-42',
        '  Simulation:sim-99 ',
        'REPLAY:abc',
        '\treplay:1',
        '\n\t simulation:2',
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.commercial_fact (
               company_id, id, provider, provider_account, event_key, payload_hash, kind,
               amount_minor, currency, currency_exponent, evidence_ref, recorded_by_principal_id, occurred_at
             ) VALUES ($1, $2, 'stripe', 'acct_live', $3, $4, 'REVENUE', 5000, 'USD', 2, $5, $6, $7)`,
            [
              seed.companyId,
              randomUUID(),
              `bad-ev-${badRef}`,
              sha256Hex(badRef),
              badRef,
              seed.operatorId,
              nowIso,
            ],
          ),
          { code: 'P0001', message: /simulation or replay evidence cannot back commercial facts/ },
        );
      }

      // Non-correction negative amount rejected (23514), duplicate event_key rejected (23505)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_live', 'neg-rev', $3, 'REVENUE', -1, 'USD', 2, 'stripe:neg', $4, $5)`,
          [seed.companyId, randomUUID(), sha256Hex('neg-rev'), seed.operatorId, nowIso],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_live', 'rev-1', $3, 'REVENUE', 100000, 'USD', 2, 'stripe:dup', $4, $5)`,
          [seed.companyId, randomUUID(), sha256Hex('dup'), seed.operatorId, nowIso],
        ),
        { code: '23505' },
      );

      // Correction currency/exponent/provider mismatch rejected (23503), stage-switching & order_id-switching rejected (P0001)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, order_id, corrects_id, target_kind,
             evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_live', 'corr-eur', $3, 'CORRECTION', -100, 'EUR', 2, $4, $5, 'REVENUE', 'stripe:c1', $6, $7)`,
          [seed.companyId, randomUUID(), sha256Hex('corr-eur'), orderUsdId, baseRevenueId, seed.operatorId, nowIso],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, order_id, corrects_id, target_kind,
             evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_other', 'corr-acct', $3, 'CORRECTION', -100, 'USD', 2, $4, $5, 'REVENUE', 'stripe:c2', $6, $7)`,
          [seed.companyId, randomUUID(), sha256Hex('corr-acct'), orderUsdId, baseRevenueId, seed.operatorId, nowIso],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, order_id, corrects_id, target_kind,
             evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_live', 'corr-stage', $3, 'CORRECTION', -100, 'USD', 2, $4, $5, 'CASH_IN', 'stripe:c3', $6, $7)`,
          [seed.companyId, randomUUID(), sha256Hex('corr-stage'), orderUsdId, baseRevenueId, seed.operatorId, nowIso],
        ),
        { code: 'P0001', message: /does not match parent effective stage/ },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, order_id, corrects_id, target_kind,
             evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_live', 'corr-ord-null', $3, 'CORRECTION', -100, 'USD', 2, NULL, $4, 'REVENUE', 'stripe:c4', $5, $6)`,
          [seed.companyId, randomUUID(), sha256Hex('corr-ord-null'), baseRevenueId, seed.operatorId, nowIso],
        ),
        { code: 'P0001', message: /does not match parent order_id/ },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, order_id, corrects_id, target_kind,
             evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_live', 'corr-ord-other', $3, 'CORRECTION', -100, 'USD', 2, $4, $5, 'REVENUE', 'stripe:c5', $6, $7)`,
          [seed.companyId, randomUUID(), sha256Hex('corr-ord-other'), orderUsd2Id, baseRevenueId, seed.operatorId, nowIso],
        ),
        { code: 'P0001', message: /does not match parent order_id/ },
      );

      // Valid negative CORRECTION matching parent currency/provider/order_id/stage succeeds, and chained stage-switch fails!
      const corr1Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.commercial_fact (
           company_id, id, provider, provider_account, event_key, payload_hash, kind,
           amount_minor, currency, currency_exponent, order_id, corrects_id, target_kind,
           evidence_ref, recorded_by_principal_id, occurred_at
         ) VALUES ($1, $2, 'stripe', 'acct_live', 'corr-ok', $3, 'CORRECTION', -2000, 'USD', 2, $4, $5, 'REVENUE', 'stripe:credit-memo-1', $6, $7)`,
        [seed.companyId, corr1Id, sha256Hex('corr-ok'), orderUsdId, baseRevenueId, seed.operatorId, nowIso],
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_fact (
             company_id, id, provider, provider_account, event_key, payload_hash, kind,
             amount_minor, currency, currency_exponent, order_id, corrects_id, target_kind,
             evidence_ref, recorded_by_principal_id, occurred_at
           ) VALUES ($1, $2, 'stripe', 'acct_live', 'corr-chain-bad', $3, 'CORRECTION', 500, 'USD', 2, $4, $5, 'ORDER', 'stripe:credit-memo-2', $6, $7)`,
          [seed.companyId, randomUUID(), sha256Hex('corr-chain-bad'), orderUsdId, corr1Id, seed.operatorId, nowIso],
        ),
        { code: 'P0001', message: /does not match parent effective stage/ },
      );

      // Immutability of commercial_fact
      await expectPgError(
        pool.query('UPDATE opc.commercial_fact SET amount_minor = 0 WHERE id = $1', [baseRevenueId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.commercial_fact WHERE id = $1', [baseRevenueId]),
        { code: 'P0001' },
      );

      // commercial_reconciliation: blocks self-reconciliation (23514), blocks recorder spoofing (23503), enforces immutable facts
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_reconciliation (
             company_id, id, fact_id, recorded_by_principal_id, reviewer_principal_id, version, status, evidence_ref
           ) VALUES ($1, $2, $3, $4, $4, 1, 'MATCHED', 'rec:self')`,
          [seed.companyId, randomUUID(), baseRevenueId, seed.operatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.commercial_reconciliation (
             company_id, id, fact_id, recorded_by_principal_id, reviewer_principal_id, version, status, evidence_ref
           ) VALUES ($1, $2, $3, $4, $5, 1, 'MATCHED', 'rec:spoof')`,
          [seed.companyId, randomUUID(), baseRevenueId, seed.founderId, seed.reviewerId],
        ),
        { code: '23503' },
      );
      for (let i = 0; i < RECONCILIATION_STATUSES.length; i += 1) {
        const recId = randomUUID();
        const status = RECONCILIATION_STATUSES[i]!;
        await pool.query(
          `INSERT INTO opc.commercial_reconciliation (
             company_id, id, fact_id, recorded_by_principal_id, reviewer_principal_id, version, status, evidence_ref
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            seed.companyId,
            recId,
            baseRevenueId,
            seed.operatorId,
            seed.reviewerId,
            i + 1,
            status,
            `rec:${status}`,
          ],
        );
        await expectPgError(
          pool.query("UPDATE opc.commercial_reconciliation SET status = 'DISPUTED' WHERE id = $1", [recId]),
          { code: 'P0001' },
        );
        await expectPgError(
          pool.query('DELETE FROM opc.commercial_reconciliation WHERE id = $1', [recId]),
          { code: 'P0001' },
        );
      }
    });
  });

  it('enforces bounded proactive schema: initiative_policy_revision, initiative_head monotonic version/revision/watermark & delete block, unique slot/event occurrence, and task binding SUPPRESSED_* block', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM4Core(pool);
      const missionId = randomUUID();
      const t0 = '2026-12-01T00:00:00Z';
      const t1 = '2026-12-01T01:00:00Z';
      const t2 = '2026-12-02T00:00:00Z';

      // Invalid policy windows/grace rejected
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_policy_revision (
             company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref, budget_ref, approval_ref,
             content_hash, valid_from, valid_until, anchor_at, interval_seconds, grace_seconds, misfire_policy,
             max_per_window, window_seconds, cooldown_seconds, max_depth
           ) VALUES ($1, $2, 1, $3, 'g:1', 't:1', 'b:1', 'a:1', $4, $5, $5, $5, 3600, 600, 'LATEST', 1, 3600, 1800, 3)`,
          [seed.companyId, missionId, seed.founderId, sha256Hex('pol-bad-win'), t0],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_policy_revision (
             company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref, budget_ref, approval_ref,
             content_hash, valid_from, valid_until, anchor_at, interval_seconds, grace_seconds, misfire_policy,
             max_per_window, window_seconds, cooldown_seconds, max_depth
           ) VALUES ($1, $2, 1, $3, 'g:1', 't:1', 'b:1', 'a:1', $4, $5, $6, $5, 3600, 3600, 'LATEST', 1, 3600, 1800, 3)`,
          [seed.companyId, missionId, seed.founderId, sha256Hex('pol-bad-grace'), t0, t2],
        ),
        { code: '23514' },
      );

      // initiative_head INSERT must start at revision=0, version=0, enabled=false
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_head (company_id, mission_id, revision, enabled, scan_watermark, version)
           VALUES ($1, $2, 1, true, $3, 1)`,
          [seed.companyId, missionId, t0],
        ),
        { code: 'P0001' },
      );
      await pool.query(
        `INSERT INTO opc.initiative_head (company_id, mission_id, scan_watermark)
         VALUES ($1, $2, $3)`,
        [seed.companyId, missionId, t1],
      );

      // DELETE forbidden on initiative_head
      await expectPgError(
        pool.query('DELETE FROM opc.initiative_head WHERE company_id = $1 AND mission_id = $2', [
          seed.companyId,
          missionId,
        ]),
        { code: 'P0001' },
      );

      // Enabling at revision 0, advancing to non-existent revision 1, or skipping version blocked!
      await expectPgError(
        pool.query(
          `UPDATE opc.initiative_head SET enabled = true, version = 1 WHERE company_id = $1 AND mission_id = $2`,
          [seed.companyId, missionId],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.initiative_head SET revision = 1, enabled = true, version = 1 WHERE company_id = $1 AND mission_id = $2`,
          [seed.companyId, missionId],
        ),
        { code: 'P0001' },
      );

      // Insert policy revision 1 & 2, verify immutability
      await pool.query(
        `INSERT INTO opc.initiative_policy_revision (
           company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref, budget_ref, approval_ref,
           content_hash, valid_from, valid_until, anchor_at, interval_seconds, grace_seconds, misfire_policy,
           max_per_window, window_seconds, cooldown_seconds, max_depth
         ) VALUES
           ($1, $2, 1, $3, 'g:1', 't:utc', 'b:1', 'a:1', $4, $5, $6, $5, 3600, 600, 'LATEST', 1, 3600, 1800, 3),
           ($1, $2, 2, $3, 'g:2', 't:utc', 'b:1', 'a:2', $7, $5, $6, $5, 3600, 600, 'SKIP', 1, 3600, 1800, 3)`,
        [seed.companyId, missionId, seed.founderId, sha256Hex('pol-1'), t0, t2, sha256Hex('pol-2')],
      );
      await expectPgError(
        pool.query(
          "UPDATE opc.initiative_policy_revision SET goal_ref = 'tamper' WHERE company_id = $1 AND mission_id = $2 AND revision = 1",
          [seed.companyId, missionId],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          'DELETE FROM opc.initiative_policy_revision WHERE company_id = $1 AND mission_id = $2 AND revision = 2',
          [seed.companyId, missionId],
        ),
        { code: 'P0001' },
      );

      // Skipping revision 0->2 or wrong version increment blocked!
      await expectPgError(
        pool.query(
          `UPDATE opc.initiative_head SET revision = 2, enabled = true, version = 1 WHERE company_id = $1 AND mission_id = $2`,
          [seed.companyId, missionId],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.initiative_head SET revision = 1, enabled = true, version = 2 WHERE company_id = $1 AND mission_id = $2`,
          [seed.companyId, missionId],
        ),
        { code: 'P0001' },
      );

      // Monotonic activation succeeds; mutating company_id/mission_id, revision rollback (1->0), and scan_watermark rollback are blocked!
      await pool.query(
        `UPDATE opc.initiative_head SET revision = 1, enabled = true, version = 1 WHERE company_id = $1 AND mission_id = $2`,
        [seed.companyId, missionId],
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.initiative_head SET company_id = $3, version = 2 WHERE company_id = $1 AND mission_id = $2`,
          [seed.companyId, missionId, seed.otherCompanyId],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.initiative_head SET mission_id = $3, version = 2 WHERE company_id = $1 AND mission_id = $2`,
          [seed.companyId, missionId, randomUUID()],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.initiative_head SET revision = 0, enabled = false, version = 2 WHERE company_id = $1 AND mission_id = $2`,
          [seed.companyId, missionId],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.initiative_head SET scan_watermark = $3, version = 2 WHERE company_id = $1 AND mission_id = $2`,
          [seed.companyId, missionId, t0],
        ),
        { code: 'P0001' },
      );

      // initiative_occurrence: TIME/EVENT exclusivity
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_occurrence (
             company_id, mission_id, occurrence_key, revision, payload_hash, source_kind, slot_at, event_id, outcome
           ) VALUES ($1, $2, 'bad-mix', 1, $3, 'TIME', $4, $5, 'PROPOSAL_CANDIDATE_ONLY')`,
          [seed.companyId, missionId, sha256Hex('bad'), t1, seed.outboxEventId1],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_occurrence (
             company_id, mission_id, occurrence_key, revision, payload_hash, source_kind, slot_at, event_id, outcome
           ) VALUES ($1, $2, 'bad-time-null', 1, $3, 'TIME', NULL, NULL, 'PROPOSAL_CANDIDATE_ONLY')`,
          [seed.companyId, missionId, sha256Hex('bad-time-null')],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_occurrence (
             company_id, mission_id, occurrence_key, revision, payload_hash, source_kind, slot_at, event_id, outcome
           ) VALUES ($1, $2, 'bad-evt-with-slot', 1, $3, 'EVENT', $4, $5, 'PROPOSAL_CANDIDATE_ONLY')`,
          [seed.companyId, missionId, sha256Hex('bad-evt-slot'), t1, seed.outboxEventId1],
        ),
        { code: '23514' },
      );
    });
  });

  it('enforces initiative_occurrence unique slot/event, task_binding rejection of SUPPRESSED_* outcomes, attention_preference P0 immunity, and DR backup/drill immutability & epochs', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM4Core(pool);
      const missionId = randomUUID();
      const t0 = '2026-12-01T00:00:00Z';
      const t1 = '2026-12-01T01:00:00Z';
      const t2 = '2026-12-02T00:00:00Z';

      await pool.query(
        `INSERT INTO opc.initiative_policy_revision (
           company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref, budget_ref, approval_ref,
           content_hash, valid_from, valid_until, anchor_at, interval_seconds, grace_seconds, misfire_policy,
           max_per_window, window_seconds, cooldown_seconds, max_depth
         ) VALUES ($1, $2, 1, $3, 'g:1', 't:utc', 'b:1', 'a:1', $4, $5, $6, $5, 3600, 600, 'LATEST', 1, 3600, 1800, 3)`,
        [seed.companyId, missionId, seed.founderId, sha256Hex('pol-1'), t0, t2],
      );

      // EVENT without event_id rejected
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_occurrence (
             company_id, mission_id, occurrence_key, revision, payload_hash, source_kind, event_id, outcome
           ) VALUES ($1, $2, 'evt:missing', 1, $3, 'EVENT', NULL, 'PROPOSAL_CANDIDATE_ONLY')`,
          [seed.companyId, missionId, sha256Hex('missing-evt')],
        ),
        { code: '23514' },
      );

      const outboxEventId3 = randomUUID();
      await pool.query(
        `INSERT INTO opc.outbox_event (
           company_id, id, stream_sequence, event_type, aggregate_type, aggregate_id, actor_principal_id
         ) VALUES ($1, $2, 3, 'task.skipped', 'task', 't-skip', $3)`,
        [seed.companyId, outboxEventId3, seed.operatorId],
      );

      // Insert valid TIME candidates + EVENT suppressed/skipped occurrences
      await pool.query(
        `INSERT INTO opc.initiative_occurrence (
           company_id, mission_id, occurrence_key, revision, payload_hash, source_kind, slot_at, event_id, evidence_ref, outcome, skipped_count
         ) VALUES
           ($1, $2, 'utc:slot-1', 1, $3, 'TIME', $4, NULL, 'scan:utc-1', 'PROPOSAL_CANDIDATE_ONLY', 4),
           ($1, $2, 'utc:slot-2', 1, $5, 'TIME', $6, NULL, 'scan:utc-2', 'PROPOSAL_CANDIDATE_ONLY', 0),
           ($1, $2, 'evt:supp-rate', 1, $7, 'EVENT', NULL, $8, 'evt:1', 'SUPPRESSED_RATE', 0),
           ($1, $2, 'evt:supp-lin', 1, $9, 'EVENT', NULL, $10, 'evt:2', 'SUPPRESSED_LINEAGE', 0),
           ($1, $2, 'evt:skipped', 1, $11, 'EVENT', NULL, $12, 'evt:3', 'SKIPPED', 1)`,
        [
          seed.companyId,
          missionId,
          sha256Hex('occ-time'),
          t1,
          sha256Hex('occ-time-2'),
          t2,
          sha256Hex('occ-rate'),
          seed.outboxEventId1,
          sha256Hex('occ-lin'),
          seed.outboxEventId2,
          sha256Hex('occ-skip'),
          outboxEventId3,
        ],
      );
      expect(PROACTIVE_OUTCOMES).toHaveLength(5);

      // Duplicate slot_at (uq_initiative_one_slot) and duplicate event_id (uq_initiative_one_event) rejected!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_occurrence (
             company_id, mission_id, occurrence_key, revision, payload_hash, source_kind, slot_at, outcome
           ) VALUES ($1, $2, 'utc:slot-1-dup-key', 1, $3, 'TIME', $4, 'PROPOSAL_CANDIDATE_ONLY')`,
          [seed.companyId, missionId, sha256Hex('dup-slot'), t1],
        ),
        { code: '23505', constraint: 'uq_initiative_one_slot' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_occurrence (
             company_id, mission_id, occurrence_key, revision, payload_hash, source_kind, event_id, outcome
           ) VALUES ($1, $2, 'evt:dup-key', 1, $3, 'EVENT', $4, 'PROPOSAL_CANDIDATE_ONLY')`,
          [seed.companyId, missionId, sha256Hex('dup-evt'), seed.outboxEventId1],
        ),
        { code: '23505', constraint: 'uq_initiative_one_event' },
      );
      await expectPgError(
        pool.query("UPDATE opc.initiative_occurrence SET outcome = 'SKIPPED' WHERE occurrence_key = 'utc:slot-1'"),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("DELETE FROM opc.initiative_occurrence WHERE occurrence_key = 'evt:skipped'"),
        { code: 'P0001' },
      );

      // initiative_task_binding rejects SUPPRESSED_*/SKIPPED occurrences, duplicate task_id, and cross-tenant task_id
      for (const [key, badOutcome] of [
        ['evt:supp-rate', 'SUPPRESSED_RATE'],
        ['evt:supp-lin', 'SUPPRESSED_LINEAGE'],
        ['evt:skipped', 'SKIPPED'],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.initiative_task_binding (
               company_id, mission_id, occurrence_key, outcome, task_id, approval_ref
             ) VALUES ($1, $2, $3, $4, $5, 'appr:1')`,
            [seed.companyId, missionId, key, badOutcome, seed.taskId],
          ),
          { code: '23514' },
        );
        await expectPgError(
          pool.query(
            `INSERT INTO opc.initiative_task_binding (
               company_id, mission_id, occurrence_key, task_id, approval_ref
             ) VALUES ($1, $2, $3, $4, 'appr:1')`,
            [seed.companyId, missionId, key, seed.taskId],
          ),
          { code: '23503' },
        );
      }

      const otherTaskId = randomUUID();
      await pool.query(
        `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, owner_principal_id, title)
         VALUES ($1, $2, $3, $4, $4, 'Other Tenant Task')`,
        [seed.otherCompanyId, otherTaskId, seed.otherOrgId, seed.otherPrincipalId],
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_task_binding (
             company_id, mission_id, occurrence_key, task_id, approval_ref
           ) VALUES ($1, $2, 'utc:slot-1', $3, 'appr:cross-tenant')`,
          [seed.companyId, missionId, otherTaskId],
        ),
        { code: '23503' },
      );

      await pool.query(
        `INSERT INTO opc.initiative_task_binding (
           company_id, mission_id, occurrence_key, task_id, approval_ref
         ) VALUES ($1, $2, 'utc:slot-1', $3, 'appr:proactive-1')`,
        [seed.companyId, missionId, seed.taskId],
      );
      // Duplicate task_id across two PROPOSAL_CANDIDATE_ONLY occurrences rejected (23505)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.initiative_task_binding (
             company_id, mission_id, occurrence_key, task_id, approval_ref
           ) VALUES ($1, $2, 'utc:slot-2', $3, 'appr:proactive-dup-task')`,
          [seed.companyId, missionId, seed.taskId],
        ),
        { code: '23505' },
      );
      await expectPgError(
        pool.query("UPDATE opc.initiative_task_binding SET approval_ref = 'tamper' WHERE occurrence_key = 'utc:slot-1'"),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("DELETE FROM opc.initiative_task_binding WHERE occurrence_key = 'utc:slot-1'"),
        { code: 'P0001' },
      );

      // Attention items & P0-immune strict attention_preference
      for (const prio of ATTENTION_PRIORITIES) {
        const st = ATTENTION_ITEM_STATUSES[ATTENTION_PRIORITIES.indexOf(prio)] ?? 'OPEN';
        await expect(
          pool.query(
            `INSERT INTO opc.attention_item (
               company_id, id, recipient_principal_id, source_org_id, category, priority, status,
               decision_ref, params_hash, dedup_key, title
             ) VALUES ($1, $2, $3, $4, 'governance', $5, $6, 'dec:1', $7, $8, $9)`,
            [
              seed.companyId,
              randomUUID(),
              seed.founderId,
              seed.rootOrgId,
              prio,
              st,
              sha256Hex(`att-${prio}`),
              `dedup-${prio}`,
              `Alert ${prio}`,
            ],
          ),
        ).resolves.toBeDefined();
      }
      await expectPgError(
        pool.query(
          `INSERT INTO opc.attention_item (
             company_id, id, recipient_principal_id, category, priority, params_hash, dedup_key, title
           ) VALUES ($1, $2, $3, 'governance', 'P1', $4, 'dedup-P0', 'Duplicate dedup_key')`,
          [seed.companyId, randomUUID(), seed.founderId, sha256Hex('dup-att')],
        ),
        { code: '23505' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.attention_item (
             company_id, id, recipient_principal_id, category, priority, params_hash, dedup_key, title, evidence_json
           ) VALUES ($1, $2, $3, 'governance', 'P1', $4, 'bad-ev-json', 'Bad evidence_json', '[]'::jsonb)`,
          [seed.companyId, randomUUID(), seed.founderId, sha256Hex('bad-ev-json')],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.attention_item (
             company_id, id, recipient_principal_id, category, priority, params_hash, dedup_key, title, options_json
           ) VALUES ($1, $2, $3, 'governance', 'P1', $4, 'bad-opt-json', 'Bad options_json', '{}'::jsonb)`,
          [seed.companyId, randomUUID(), seed.founderId, sha256Hex('bad-opt-json')],
        ),
        { code: '23514' },
      );

      // Silencing 'P0', non-array, or invalid/lowercase/numeric priorities MUST fail CHECK constraints!
      for (const badSilence of [
        '["P0", "P3"]',
        '{}',
        '["BOGUS"]',
        '["p0"]',
        '[123]',
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.attention_preference (company_id, principal_id, silenced_priorities_json)
             VALUES ($1, $2, $3::jsonb)`,
            [seed.companyId, seed.founderId, badSilence],
          ),
          { code: '23514' },
        );
      }
      await expect(
        pool.query(
          `INSERT INTO opc.attention_preference (company_id, principal_id, silenced_priorities_json)
           VALUES ($1, $2, '["P2", "P3"]'::jsonb)`,
          [seed.companyId, seed.founderId],
        ),
      ).resolves.toBeDefined();

      // Backup snapshot & recovery_drill immutability, JSONB shapes, and monotonic recovery_epoch bounds
      await expectPgError(
        pool.query(
          `INSERT INTO opc.backup_snapshot (
             company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
             manifest_storage_ref, manifest_sha256, artifact_count, feed_cuts_json, created_by_principal_id
           ) VALUES ($1, $2, 1, 10, 'backups/bad-cuts.json', $3, 1, '[]'::jsonb, $4)`,
          [seed.companyId, randomUUID(), sha256Hex('bad-cuts'), seed.founderId],
        ),
        { code: '23514' },
      );

      const backupLowEpochId = randomUUID();
      const backupId = randomUUID();
      const otherBackupId = randomUUID();
      await pool.query(
        `INSERT INTO opc.backup_snapshot (
           company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
           manifest_storage_ref, manifest_sha256, artifact_count, feed_cuts_json, created_by_principal_id
         ) VALUES
           ($1, $2, 1, 2, 'backups/snap-low.json', $3, 1, '{"actions": {"cut": 5}}'::jsonb, $4),
           ($1, $5, 1, 10, 'backups/snap-1.json', $6, 3, '{"actions": {"cut": 10}}'::jsonb, $4),
           ($7, $8, 1, 2, 'backups/other-snap.json', $9, 1, '{"actions": {"cut": 1}}'::jsonb, $10)`,
        [
          seed.companyId,
          backupLowEpochId,
          sha256Hex('snap-low'),
          seed.founderId,
          backupId,
          sha256Hex('snap-1'),
          seed.otherCompanyId,
          otherBackupId,
          sha256Hex('other-snap'),
          seed.otherPrincipalId,
        ],
      );
      await expectPgError(
        pool.query('UPDATE opc.backup_snapshot SET artifact_count = 99 WHERE id = $1', [backupId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.backup_snapshot WHERE id = $1', [backupId]),
        { code: 'P0001' },
      );

      // Reject new_recovery_epoch <= prior_recovery_epoch, < external_anchor_epoch, <= backup_snapshot.recovery_epoch_at_backup, bad JSONB, or cross-tenant backup_snapshot_id
      await expectPgError(
        pool.query(
          `INSERT INTO opc.recovery_drill (
             company_id, id, backup_snapshot_id, prior_recovery_epoch, external_anchor_epoch, new_recovery_epoch,
             rpo_ms, rto_ms, guards_json, feed_reconciliation_json, verdict, reconciliation_inventory_ref, executed_by_principal_id
           ) VALUES ($1, $2, $3, 5, 2, 5, 50, 120, '{}'::jsonb, '{}'::jsonb, 'KEEP_STOPPED', 'dr:inv-1', $4)`,
          [seed.companyId, randomUUID(), backupLowEpochId, seed.founderId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.recovery_drill (
             company_id, id, backup_snapshot_id, prior_recovery_epoch, external_anchor_epoch, new_recovery_epoch,
             rpo_ms, rto_ms, guards_json, feed_reconciliation_json, verdict, reconciliation_inventory_ref, executed_by_principal_id
           ) VALUES ($1, $2, $3, 3, 10, 5, 50, 120, '{}'::jsonb, '{}'::jsonb, 'KEEP_STOPPED', 'dr:inv-2', $4)`,
          [seed.companyId, randomUUID(), backupLowEpochId, seed.founderId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.recovery_drill (
             company_id, id, backup_snapshot_id, prior_recovery_epoch, external_anchor_epoch, new_recovery_epoch,
             rpo_ms, rto_ms, guards_json, feed_reconciliation_json, verdict, reconciliation_inventory_ref, executed_by_principal_id
           ) VALUES ($1, $2, $3, 2, 2, 10, 50, 120, '{}'::jsonb, '{}'::jsonb, 'KEEP_STOPPED', 'dr:inv-backup-eq', $4)`,
          [seed.companyId, randomUUID(), backupId, seed.founderId],
        ),
        { code: 'P0001', message: /must exceed backup_snapshot recovery_epoch_at_backup/ },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.recovery_drill (
             company_id, id, backup_snapshot_id, prior_recovery_epoch, external_anchor_epoch, new_recovery_epoch,
             rpo_ms, rto_ms, guards_json, feed_reconciliation_json, verdict, reconciliation_inventory_ref, executed_by_principal_id
           ) VALUES ($1, $2, $3, 2, 10, 11, 50, 120, '[]'::jsonb, '{}'::jsonb, 'KEEP_STOPPED', 'dr:inv-bad-guards', $4)`,
          [seed.companyId, randomUUID(), backupId, seed.founderId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.recovery_drill (
             company_id, id, backup_snapshot_id, prior_recovery_epoch, external_anchor_epoch, new_recovery_epoch,
             rpo_ms, rto_ms, guards_json, feed_reconciliation_json, verdict, reconciliation_inventory_ref, executed_by_principal_id
           ) VALUES ($1, $2, $3, 2, 10, 11, 50, 120, '{}'::jsonb, '[]'::jsonb, 'KEEP_STOPPED', 'dr:inv-bad-feeds', $4)`,
          [seed.companyId, randomUUID(), backupId, seed.founderId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.recovery_drill (
             company_id, id, backup_snapshot_id, prior_recovery_epoch, external_anchor_epoch, new_recovery_epoch,
             rpo_ms, rto_ms, guards_json, feed_reconciliation_json, verdict, reconciliation_inventory_ref, executed_by_principal_id
           ) VALUES ($1, $2, $3, 2, 10, 11, 50, 120, '{}'::jsonb, '{}'::jsonb, 'KEEP_STOPPED', 'dr:inv-cross-tenant', $4)`,
          [seed.companyId, randomUUID(), otherBackupId, seed.founderId],
        ),
        { code: '23503' },
      );

      const drillId = randomUUID();
      await pool.query(
        `INSERT INTO opc.recovery_drill (
           company_id, id, backup_snapshot_id, prior_recovery_epoch, external_anchor_epoch, new_recovery_epoch,
           rpo_ms, rto_ms, guards_json, feed_reconciliation_json, verdict, reconciliation_inventory_ref, executed_by_principal_id
         ) VALUES ($1, $2, $3, 2, 10, 11, 45, 250, '{"oldSiteFenced": true}'::jsonb, '{"actions": {"reconciled": true}}'::jsonb, 'REARM_CANDIDATE', 'dr:inv-3', $4)`,
        [seed.companyId, drillId, backupId, seed.founderId],
      );
      await expectPgError(
        pool.query("UPDATE opc.recovery_drill SET verdict = 'KEEP_STOPPED' WHERE id = $1", [drillId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.recovery_drill WHERE id = $1', [drillId]),
        { code: 'P0001' },
      );

      // Re-running 0004 DDL against a populated database remains 100% idempotent
      const migration0004Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0004_m4_business_ops_and_reliability.sql'),
        'utf8',
      );
      await expect(pool.query(migration0004Sql)).resolves.toBeDefined();
    });
  });
});
