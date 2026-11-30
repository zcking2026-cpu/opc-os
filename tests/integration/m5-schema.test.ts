import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ASSET_CRITICALITY_LEVELS,
  ASSET_RETIREMENT_DECISIONS,
  CONTINUITY_DRILL_KINDS,
  CONTINUITY_FAILURE_CAUSES,
  DEGRADATION_TIERS,
  EVALUATION_VERDICTS,
  FAILOVER_MODES,
  OPERATION_WINDOW_STATUSES,
  TECH_DEBT_STATUSES,
} from '../../packages/domain/src/index.js';
import { runMigrations, withIsolatedTestDb } from '../../packages/kernel/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const EXPECTED_M5_TABLES = [
  'operation_window',
  'slo_observation_snapshot',
  'operational_retrospective',
  'tech_debt_item',
  'asset_retirement_record',
  'provider_continuity_plan',
  'continuity_drill_record',
  'degradation_state_log',
] as const;

const RETROSPECTIVE_VERDICTS = ['ACCEPTED', 'REJECTED', 'DEFERRED'] as const;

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

interface SeededM5Core {
  companyId: string;
  otherCompanyId: string;
  rootOrgId: string;
  opsOrgId: string;
  otherOrgId: string;
  ownerId: string;
  evaluatorId: string;
  operatorId: string;
  otherPrincipalId: string;
  otherEvaluatorId: string;
  providerAccountId: string;
  otherProviderAccountId: string;
}

async function seedM5Core(pool: TestPool): Promise<SeededM5Core> {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const rootOrgId = randomUUID();
  const opsOrgId = randomUUID();
  const otherOrgId = randomUUID();
  const ownerId = randomUUID();
  const evaluatorId = randomUUID();
  const operatorId = randomUUID();
  const otherPrincipalId = randomUUID();
  const otherEvaluatorId = randomUUID();
  const providerAccountId = randomUUID();
  const otherProviderAccountId = randomUUID();

  await pool.query('INSERT INTO opc.company (id, name) VALUES ($1, $2), ($3, $4)', [
    companyId,
    'Acme M5 Corp',
    otherCompanyId,
    'Other M5 Corp',
  ]);
  await pool.query('INSERT INTO opc.company_guard (company_id) VALUES ($1), ($2)', [
    companyId,
    otherCompanyId,
  ]);
  await pool.query(
    `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
     VALUES
       ($1, $2, NULL, 'Executive'),
       ($1, $3, $2, 'Reliability Ops'),
       ($4, $5, NULL, 'Other Root')`,
    [companyId, rootOrgId, opsOrgId, otherCompanyId, otherOrgId],
  );
  await pool.query(
    `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle, active)
     VALUES
       ($1, $2, $3, 'human', 'Window Owner', NULL, true),
       ($1, $4, $5, 'human', 'Independent Evaluator', NULL, true),
       ($1, $6, $5, 'service', 'Continuity-Runner', NULL, true),
       ($7, $8, $9, 'human', 'Other Founder', NULL, true),
       ($7, $10, $9, 'human', 'Other Evaluator', NULL, true)`,
    [
      companyId,
      ownerId,
      rootOrgId,
      evaluatorId,
      opsOrgId,
      operatorId,
      otherCompanyId,
      otherPrincipalId,
      otherOrgId,
      otherEvaluatorId,
    ],
  );
  await pool.query(
    `INSERT INTO opc.provider_account (
       company_id, id, provider_name, account_fingerprint, credential_ref, status
     ) VALUES
       ($1, $2, 'openai', $3, 'vault://openai/m5-primary', 'ACTIVE'),
       ($4, $5, 'openai', $6, 'vault://openai/other-primary', 'ACTIVE')`,
    [
      companyId,
      providerAccountId,
      `fp-m5-${companyId}`,
      otherCompanyId,
      otherProviderAccountId,
      `fp-m5-${otherCompanyId}`,
    ],
  );

  return {
    companyId,
    otherCompanyId,
    rootOrgId,
    opsOrgId,
    otherOrgId,
    ownerId,
    evaluatorId,
    operatorId,
    otherPrincipalId,
    otherEvaluatorId,
    providerAccountId,
    otherProviderAccountId,
  };
}

describe('M5 PostgreSQL Schema (0005_m5_maturity_and_continuity.sql)', () => {
  it('applies 0000..0005 idempotently, creates all 8 M5 tables with company_id uuid NOT NULL, exact bigint/integer types, and zero RLS', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const rerun = await runMigrations(pool, REPO_MIGRATIONS_DIR);
      expect(rerun.applied).toEqual([]);
      expect(rerun.skipped).toContain('0000_phase0_meta.sql');
      expect(rerun.skipped).toContain('0001_m1_kernel.sql');
      expect(rerun.skipped).toContain('0002_m2_org_and_hr.sql');
      expect(rerun.skipped).toContain('0003_m3_memory_capability_evolution.sql');
      expect(rerun.skipped).toContain('0004_m4_business_ops_and_reliability.sql');
      expect(rerun.skipped).toContain('0005_m5_maturity_and_continuity.sql');

      const migration0005Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0005_m5_maturity_and_continuity.sql'),
        'utf8',
      );
      expect(migration0005Sql).not.toMatch(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
      await expect(pool.query(migration0005Sql)).resolves.toBeDefined();

      const tableResult = await pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'opc' AND table_type = 'BASE TABLE'`,
      );
      const presentTables = new Set(tableResult.rows.map((row) => row.table_name));
      for (const expectedTable of EXPECTED_M5_TABLES) {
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
        expect(row.relrowsecurity, `opc.${row.relname} must not enable RLS in Phase 5`).toBe(false);
      }

      const bigintCheck = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'opc'
           AND (
             (table_name = 'operation_window' AND column_name = 'version')
             OR (table_name = 'slo_observation_snapshot' AND column_name IN (
               'measured_rpo_ms', 'measured_rto_ms', 'cold_start_cost_micro_usd', 'reuse_cost_micro_usd'
             ))
             OR (table_name = 'tech_debt_item' AND column_name IN ('upkeep_cost_micro_usd', 'version'))
             OR (table_name = 'provider_continuity_plan' AND column_name = 'version')
             OR (table_name = 'continuity_drill_record' AND column_name = 'reconciled_billing_micro_usd')
           )`,
      );
      expect(bigintCheck.rows).toHaveLength(9);
      for (const row of bigintCheck.rows) {
        expect(row.data_type, `opc.${row.table_name}.${row.column_name}`).toBe('bigint');
      }

      const intCheck = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'opc'
           AND (
             (table_name = 'operation_window' AND column_name = 'window_days')
             OR (table_name = 'slo_observation_snapshot' AND column_name IN (
               'sample_count', 'p50_ms', 'p95_ms', 'p99_ms',
               'error_budget_remaining_bps', 'burn_rate_bps', 'unknown_count',
               'human_minutes'
             ))
             OR (table_name = 'asset_retirement_record' AND column_name = 'impacted_count')
             OR (table_name = 'provider_continuity_plan' AND column_name IN (
               'max_429_backoff_ms', 'emergency_reserve_slots', 'aging_threshold_seconds'
             ))
           )`,
      );
      expect(intCheck.rows).toHaveLength(13);
      for (const row of intCheck.rows) {
        expect(row.data_type, `opc.${row.table_name}.${row.column_name}`).toBe('integer');
      }
    });
  });

  it('enforces operation_window, immutable slo_observation_snapshot, and non-spoofable operational_retrospective SoD & window parity', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM5Core(pool);
      const tStart = '2026-11-01T00:00:00Z';
      const tEnd = '2026-12-01T00:00:00Z';
      const tBefore = '2026-10-31T23:59:59Z';

      // All OPERATION_WINDOW_STATUSES succeed
      const activeWindowId = randomUUID();
      const secondWindowId = randomUUID();
      for (const status of OPERATION_WINDOW_STATUSES) {
        const wid =
          status === 'ACTIVE'
            ? activeWindowId
            : status === 'CLOSED'
              ? secondWindowId
              : randomUUID();
        await expect(
          pool.query(
            `INSERT INTO opc.operation_window (
               company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
               objectives_json, owner_principal_id, evaluator_principal_id, status, started_at, ends_at
             ) VALUES ($1, $2, $3, 'core-revenue', 30, 'baseline:v1', 'slo-policy:2026.12', '{"minSamples":100}'::jsonb, $4, $5, $6, $7, $8)`,
            [
              seed.companyId,
              wid,
              `Window-${status}`,
              seed.ownerId,
              seed.evaluatorId,
              status,
              tStart,
              tEnd,
            ],
          ),
        ).resolves.toBeDefined();
      }

      // operation_window rejections: SoD self-evaluation, window_days < 1, ends_at < started_at, ACTIVE/CLOSED missing timestamps, invalid status, blank strings, non-object JSON, cross-tenant principals
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status
           ) VALUES ($1, $2, 'SelfEval', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $3, 'DRAFT')`,
          [seed.companyId, randomUUID(), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status
           ) VALUES ($1, $2, 'ZeroDays', 'core', 0, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'DRAFT')`,
          [seed.companyId, randomUUID(), seed.ownerId, seed.evaluatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status, started_at, ends_at
           ) VALUES ($1, $2, 'BadDates', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'ACTIVE', $5, $6)`,
          [seed.companyId, randomUUID(), seed.ownerId, seed.evaluatorId, tStart, tBefore],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status, started_at
           ) VALUES ($1, $2, 'ActiveNoStart', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'ACTIVE', NULL)`,
          [seed.companyId, randomUUID(), seed.ownerId, seed.evaluatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status, started_at, ends_at
           ) VALUES ($1, $2, 'ClosedNoStart', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'CLOSED', NULL, $5)`,
          [seed.companyId, randomUUID(), seed.ownerId, seed.evaluatorId, tEnd],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status, started_at, ends_at
           ) VALUES ($1, $2, 'ClosedNoEnd', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'CLOSED', $5, NULL)`,
          [seed.companyId, randomUUID(), seed.ownerId, seed.evaluatorId, tStart],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status
           ) VALUES ($1, $2, 'BadStatus', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'BOGUS')`,
          [seed.companyId, randomUUID(), seed.ownerId, seed.evaluatorId],
        ),
        { code: '23514' },
      );
      for (const [colName, colVals] of [
        ['name', [' \t\r\n ', 'core', 'b:1', 'p:1']],
        ['business_scope', ['ValidName', ' \t\r\n ', 'b:1', 'p:1']],
        ['baseline_ref', ['ValidName', 'core', ' \t\r\n ', 'p:1']],
        ['metric_policy_version', ['ValidName', 'core', 'b:1', ' \t\r\n ']],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.operation_window (
               company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
               objectives_json, owner_principal_id, evaluator_principal_id, status
             ) VALUES ($1, $2, $3, $4, 30, $5, $6, '{}'::jsonb, $7, $8, 'DRAFT')`,
            [seed.companyId, randomUUID(), colVals[0], colVals[1], colVals[2], colVals[3], seed.ownerId, seed.evaluatorId],
          ),
          { code: '23514' },
        );
        expect(colName.length).toBeGreaterThan(0);
      }
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status
           ) VALUES ($1, $2, 'BadObj', 'core', 30, 'b:1', 'p:1', '[]'::jsonb, $3, $4, 'DRAFT')`,
          [seed.companyId, randomUUID(), seed.ownerId, seed.evaluatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status
           ) VALUES ($1, $2, 'CrossTenantEvaluator', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'DRAFT')`,
          [seed.companyId, randomUUID(), seed.ownerId, seed.otherPrincipalId],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operation_window (
             company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
             objectives_json, owner_principal_id, evaluator_principal_id, status
           ) VALUES ($1, $2, 'CrossTenantOwner', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'DRAFT')`,
          [seed.companyId, randomUUID(), seed.otherPrincipalId, seed.evaluatorId],
        ),
        { code: '23503' },
      );

      // Lifecycle guard on opc.operation_window:
      // - owner_principal_id immutable even before any retrospective exists
      // - DRAFT allows updating draft params and transitioning DRAFT -> ACTIVE or DRAFT -> ABORTED, rejects DRAFT -> CLOSED
      // - Once ACTIVE, pre-registered fields are locked; allows ACTIVE -> CLOSED / ABORTED; rejects ACTIVE -> DRAFT
      // - CLOSED and ABORTED are terminal (no updates allowed)
      // - version cannot decrease; DELETE forbidden
      const lifecycleWinId = randomUUID();
      await pool.query(
        `INSERT INTO opc.operation_window (
           company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
           objectives_json, owner_principal_id, evaluator_principal_id, status
         ) VALUES ($1, $2, 'Draft-Win', 'core', 30, 'b:1', 'p:1', '{"k":1}'::jsonb, $3, $4, 'DRAFT')`,
        [seed.companyId, lifecycleWinId, seed.ownerId, seed.evaluatorId],
      );
      await expectPgError(
        pool.query('DELETE FROM opc.operation_window WHERE id = $1', [lifecycleWinId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('UPDATE opc.operation_window SET owner_principal_id = $2 WHERE id = $1', [
          lifecycleWinId,
          seed.operatorId,
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          "UPDATE opc.operation_window SET status = 'CLOSED', started_at = $2, ends_at = $3 WHERE id = $1",
          [lifecycleWinId, tStart, tEnd],
        ),
        { code: 'P0001' },
      );
      await expect(
        pool.query(
          "UPDATE opc.operation_window SET name = 'Draft-Win-v2', window_days = 90, version = 2 WHERE id = $1",
          [lifecycleWinId],
        ),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query('UPDATE opc.operation_window SET version = 1 WHERE id = $1', [lifecycleWinId]),
        { code: 'P0001' },
      );
      await expect(
        pool.query(
          "UPDATE opc.operation_window SET status = 'ACTIVE', started_at = $2, version = 3 WHERE id = $1",
          [lifecycleWinId, tStart],
        ),
      ).resolves.toBeDefined();

      // Active window locks all pre-registered fields and rejects ACTIVE -> DRAFT
      for (const [label, sql, params] of [
        ['name', "UPDATE opc.operation_window SET name = 'Tamper' WHERE id = $1", [lifecycleWinId]],
        ['business_scope', "UPDATE opc.operation_window SET business_scope = 'other' WHERE id = $1", [lifecycleWinId]],
        ['window_days', 'UPDATE opc.operation_window SET window_days = 30 WHERE id = $1', [lifecycleWinId]],
        ['baseline_ref', "UPDATE opc.operation_window SET baseline_ref = 'b:2' WHERE id = $1", [lifecycleWinId]],
        [
          'metric_policy_version',
          "UPDATE opc.operation_window SET metric_policy_version = 'p:2' WHERE id = $1",
          [lifecycleWinId],
        ],
        [
          'objectives_json',
          'UPDATE opc.operation_window SET objectives_json = \'{"tamper":true}\'::jsonb WHERE id = $1',
          [lifecycleWinId],
        ],
        [
          'evaluator_principal_id',
          'UPDATE opc.operation_window SET evaluator_principal_id = $2 WHERE id = $1',
          [lifecycleWinId, seed.operatorId],
        ],
        ['started_at', 'UPDATE opc.operation_window SET started_at = $2 WHERE id = $1', [lifecycleWinId, tEnd]],
        ['ACTIVE->DRAFT', "UPDATE opc.operation_window SET status = 'DRAFT' WHERE id = $1", [lifecycleWinId]],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
        expect(label.length).toBeGreaterThan(0);
      }

      // Close lifecycleWinId, then confirm terminal immutability; also verify DRAFT -> ABORTED -> terminal immutability
      await expect(
        pool.query(
          "UPDATE opc.operation_window SET status = 'CLOSED', ends_at = $2, version = 4 WHERE id = $1",
          [lifecycleWinId, tEnd],
        ),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query("UPDATE opc.operation_window SET status = 'ABORTED' WHERE id = $1", [lifecycleWinId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('UPDATE opc.operation_window SET ends_at = $2 WHERE id = $1', [lifecycleWinId, tStart]),
        { code: 'P0001' },
      );

      const abortedWinId = randomUUID();
      await pool.query(
        `INSERT INTO opc.operation_window (
           company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
           objectives_json, owner_principal_id, evaluator_principal_id, status
         ) VALUES ($1, $2, 'Abort-Win', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'DRAFT')`,
        [seed.companyId, abortedWinId, seed.ownerId, seed.evaluatorId],
      );
      await expect(
        pool.query("UPDATE opc.operation_window SET status = 'ABORTED', version = 2 WHERE id = $1", [abortedWinId]),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query("UPDATE opc.operation_window SET status = 'ACTIVE', started_at = $2 WHERE id = $1", [
          abortedWinId,
          tStart,
        ]),
        { code: 'P0001' },
      );

      // Seed a second-tenant window for cross-tenant snapshot/retrospective FK tests
      const otherWindowId = randomUUID();
      await pool.query(
        `INSERT INTO opc.operation_window (
           company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
           objectives_json, owner_principal_id, evaluator_principal_id, status, started_at
         ) VALUES ($1, $2, 'Other-Tenant-Win', 'core', 30, 'b:1', 'p:1', '{}'::jsonb, $3, $4, 'ACTIVE', $5)`,
        [seed.otherCompanyId, otherWindowId, seed.otherPrincipalId, seed.otherEvaluatorId, tStart],
      );

      // slo_observation_snapshot checks: percentile monotonicity, unknown_count <= sample_count, zero-sample & error-budget slo_passed gate, error_budget_remaining_bps bounds, negative checks, JSONB object, digest, cross-tenant FKs, 90d bigint ms & large micro-USD, immutability
      await expectPgError(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 100, 300, 200, 400,
             50, 100, 0, 1000, 5000, 1000000, 200000, 15, '{}'::jsonb,
             true, false, $5, $6
           )`,
          [seed.companyId, randomUUID(), activeWindowId, tEnd, sha256Hex('bad-p50-p95'), seed.evaluatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 100, 100, 500, 400,
             50, 100, 0, 1000, 5000, 1000000, 200000, 15, '{}'::jsonb,
             true, false, $5, $6
           )`,
          [seed.companyId, randomUUID(), activeWindowId, tEnd, sha256Hex('bad-p95-p99'), seed.evaluatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 10, 100, 200, 300,
             50, 100, 11, 1000, 5000, 1000000, 200000, 15, '{}'::jsonb,
             false, false, $5, $6
           )`,
          [seed.companyId, randomUUID(), activeWindowId, tEnd, sha256Hex('bad-unknown-cnt'), seed.evaluatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 100, 100, 200, 300,
             -150, 25000, 2, 1000, 5000, 1000000, 200000, 15, '{}'::jsonb,
             false, true, $5, $6
           )`,
          [seed.companyId, randomUUID(), activeWindowId, tEnd, sha256Hex('bad-promo-gate'), seed.evaluatorId],
        ),
        { code: '23514' },
      );
      // Zero-sample slo_passed=true and negative-budget slo_passed=true rejected; error_budget_remaining_bps out of [-10000, 10000] rejected
      await expectPgError(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 0, 0, 0, 0,
             100, 0, 0, 0, 0, 0, 0, 0, '{}'::jsonb,
             true, false, $5, $6
           )`,
          [seed.companyId, randomUUID(), activeWindowId, tEnd, sha256Hex('zero-sample-pass'), seed.evaluatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 100, 10, 20, 30,
             -1, 15000, 0, 100, 200, 1000, 500, 5, '{}'::jsonb,
             true, false, $5, $6
           )`,
          [seed.companyId, randomUUID(), activeWindowId, tEnd, sha256Hex('neg-budget-pass'), seed.evaluatorId],
        ),
        { code: '23514' },
      );
      for (const outOfRangeBps of [-10001, 10001]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.slo_observation_snapshot (
               company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
               error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
               cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
               slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, 100, 10, 20, 30,
               $5, 100, 0, 100, 200, 1000, 500, 5, '{}'::jsonb,
               false, false, $6, $7
             )`,
            [
              seed.companyId,
              randomUUID(),
              activeWindowId,
              tEnd,
              outOfRangeBps,
              sha256Hex(`bps-oob-${outOfRangeBps}`),
              seed.evaluatorId,
            ],
          ),
          { code: '23514' },
        );
      }
      await expectPgError(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 100, 100, 200, 300,
             50, 100, 0, 1000, 5000, 1000000, 200000, 15, '{}'::jsonb,
             true, true, 'NOT_HEX', $5
           )`,
          [seed.companyId, randomUUID(), activeWindowId, tEnd, seed.evaluatorId],
        ),
        { code: '23514' },
      );
      // Negative numeric bounds and non-object cognitive_health_json
      for (const badRow of [
        { sampleCount: -1, p50: 0, burn: 0, rpo: 0, rto: 0, cold: 0, reuse: 0, human: 0, cog: '{}' },
        { sampleCount: 10, p50: -1, burn: 0, rpo: 0, rto: 0, cold: 0, reuse: 0, human: 0, cog: '{}' },
        { sampleCount: 10, p50: 0, burn: -1, rpo: 0, rto: 0, cold: 0, reuse: 0, human: 0, cog: '{}' },
        { sampleCount: 10, p50: 0, burn: 0, rpo: -1, rto: 0, cold: 0, reuse: 0, human: 0, cog: '{}' },
        { sampleCount: 10, p50: 0, burn: 0, rpo: 0, rto: -1, cold: 0, reuse: 0, human: 0, cog: '{}' },
        { sampleCount: 10, p50: 0, burn: 0, rpo: 0, rto: 0, cold: -1, reuse: 0, human: 0, cog: '{}' },
        { sampleCount: 10, p50: 0, burn: 0, rpo: 0, rto: 0, cold: 0, reuse: -1, human: 0, cog: '{}' },
        { sampleCount: 10, p50: 0, burn: 0, rpo: 0, rto: 0, cold: 0, reuse: 0, human: -1, cog: '{}' },
        { sampleCount: 10, p50: 0, burn: 0, rpo: 0, rto: 0, cold: 0, reuse: 0, human: 0, cog: '[]' },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.slo_observation_snapshot (
               company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
               error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
               cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
               slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, $5, $6, 200, 300,
               0, $7, 0, $8, $9, $10, $11, $12, $13::jsonb,
               false, false, $14, $15
             )`,
            [
              seed.companyId,
              randomUUID(),
              activeWindowId,
              tEnd,
              badRow.sampleCount,
              badRow.p50,
              badRow.burn,
              badRow.rpo,
              badRow.rto,
              badRow.cold,
              badRow.reuse,
              badRow.human,
              badRow.cog,
              sha256Hex(`neg-${JSON.stringify(badRow)}`),
              seed.evaluatorId,
            ],
          ),
          { code: '23514' },
        );
      }

      // Cross-tenant window_id and recorded_by_principal_id rejected on slo_observation_snapshot
      await expectPgError(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 10, 10, 20, 30,
             50, 100, 0, 100, 200, 1000, 500, 5, '{}'::jsonb,
             true, false, $5, $6
           )`,
          [seed.companyId, randomUUID(), otherWindowId, tEnd, sha256Hex('snap-cross-win'), seed.evaluatorId],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 10, 10, 20, 30,
             50, 100, 0, 100, 200, 1000, 500, 5, '{}'::jsonb,
             true, false, $5, $6
           )`,
          [seed.companyId, randomUUID(), activeWindowId, tEnd, sha256Hex('snap-cross-actor'), seed.otherPrincipalId],
        ),
        { code: '23503' },
      );

      // Valid snapshot with negative error_budget_remaining_bps (exhausted budget, slo_passed=false, eligible_for_promotion=false),
      // plus 90-day bigint measured_rpo_ms (7_776_000_000), large bigint micro-USD (5_000_000_000), and burn_rate_bps=100_000_000 succeeds
      const exhaustedSnapId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.slo_observation_snapshot (
             company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
             error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
             cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
             slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 120, 90, 210, 480,
             -250, 100000000, 3, 7776000000, 7776000000, 5000000000, 900000, 20, '{"knowledge_freshness":"DEGRADED"}'::jsonb,
             false, false, $5, $6
           )`,
          [seed.companyId, exhaustedSnapId, activeWindowId, tEnd, sha256Hex('exhausted-snap'), seed.evaluatorId],
        ),
      ).resolves.toBeDefined();

      const bigSnapCheck = await pool.query<{
        measured_rpo_ms: string;
        cold_start_cost_micro_usd: string;
        burn_rate_bps: number;
      }>(
        'SELECT measured_rpo_ms, cold_start_cost_micro_usd, burn_rate_bps FROM opc.slo_observation_snapshot WHERE id = $1',
        [exhaustedSnapId],
      );
      expect(bigSnapCheck.rows[0]).toEqual({
        measured_rpo_ms: '7776000000',
        cold_start_cost_micro_usd: '5000000000',
        burn_rate_bps: 100_000_000,
      });

      // Valid passing snapshot on second window + second-tenant snapshot for cross-tenant retrospective tests
      const secondSnapId = randomUUID();
      await pool.query(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
           error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
           cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
           slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, $4, 500, 40, 120, 250,
           80, 2000, 0, 100, 800, 5000000, 1200000, 5, '{"knowledge_freshness":"HEALTHY"}'::jsonb,
           true, true, $5, $6
         )`,
        [seed.companyId, secondSnapId, secondWindowId, tEnd, sha256Hex('second-snap'), seed.evaluatorId],
      );
      const otherSnapId = randomUUID();
      await pool.query(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
           error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
           cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
           slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, $4, 10, 10, 20, 30,
           100, 100, 0, 100, 200, 1000, 500, 1, '{}'::jsonb,
           true, false, $5, $6
         )`,
        [seed.otherCompanyId, otherSnapId, otherWindowId, tEnd, sha256Hex('other-snap'), seed.otherEvaluatorId],
      );

      // Immutability on slo_observation_snapshot
      await expectPgError(
        pool.query('UPDATE opc.slo_observation_snapshot SET slo_passed = true WHERE id = $1', [exhaustedSnapId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.slo_observation_snapshot WHERE id = $1', [exhaustedSnapId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // operational_retrospective: self-review blocked (23514), owner spoofing & cross-window/cross-tenant FKs blocked (23503), non-array JSONB blocked (23514), immutability
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operational_retrospective (
             company_id, id, window_id, snapshot_id, owner_principal_id, reviewer_principal_id,
             verdict, findings_json, proposal_refs_json, evidence_refs_json, notes
           ) VALUES (
             $1, $2, $3, $4, $5, $5,
             'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'self-review'
           )`,
          [seed.companyId, randomUUID(), activeWindowId, exhaustedSnapId, seed.ownerId],
        ),
        { code: '23514' },
      );
      // Owner spoofing: claim operatorId owns activeWindowId when ownerId actually owns it!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operational_retrospective (
             company_id, id, window_id, snapshot_id, owner_principal_id, reviewer_principal_id,
             verdict, findings_json, proposal_refs_json, evidence_refs_json, notes
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'spoof-owner'
           )`,
          [seed.companyId, randomUUID(), activeWindowId, exhaustedSnapId, seed.operatorId, seed.evaluatorId],
        ),
        { code: '23503' },
      );
      // Cross-window snapshot spoofing: activeWindowId paired with secondSnapId (belongs to secondWindowId)!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.operational_retrospective (
             company_id, id, window_id, snapshot_id, owner_principal_id, reviewer_principal_id,
             verdict, findings_json, proposal_refs_json, evidence_refs_json, notes
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'cross-window-snapshot'
           )`,
          [seed.companyId, randomUUID(), activeWindowId, secondSnapId, seed.ownerId, seed.evaluatorId],
        ),
        { code: '23503' },
      );
      // Cross-tenant FKs on operational_retrospective (window_id, snapshot_id, owner_principal_id, reviewer_principal_id)
      for (const [cid, wid, sid, oid, rid] of [
        [seed.companyId, otherWindowId, otherSnapId, seed.otherPrincipalId, seed.evaluatorId],
        [seed.companyId, activeWindowId, otherSnapId, seed.ownerId, seed.evaluatorId],
        [seed.companyId, activeWindowId, exhaustedSnapId, seed.otherPrincipalId, seed.evaluatorId],
        [seed.companyId, activeWindowId, exhaustedSnapId, seed.ownerId, seed.otherPrincipalId],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.operational_retrospective (
               company_id, id, window_id, snapshot_id, owner_principal_id, reviewer_principal_id,
               verdict, findings_json, proposal_refs_json, evidence_refs_json
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               'ACCEPTED', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb
             )`,
            [cid, randomUUID(), wid, sid, oid, rid],
          ),
          { code: '23503' },
        );
      }
      // Non-array JSONB rejected on findings_json, proposal_refs_json, and evidence_refs_json
      for (const [fJson, pJson, eJson] of [
        ['{}', '[]', '[]'],
        ['[]', '{}', '[]'],
        ['[]', '[]', '{}'],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.operational_retrospective (
               company_id, id, window_id, snapshot_id, owner_principal_id, reviewer_principal_id,
               verdict, findings_json, proposal_refs_json, evidence_refs_json
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               'ACCEPTED', $7::jsonb, $8::jsonb, $9::jsonb
             )`,
            [seed.companyId, randomUUID(), activeWindowId, exhaustedSnapId, seed.ownerId, seed.evaluatorId, fJson, pJson, eJson],
          ),
          { code: '23514' },
        );
      }

      for (const verdict of RETROSPECTIVE_VERDICTS) {
        const retroId = randomUUID();
        await expect(
          pool.query(
            `INSERT INTO opc.operational_retrospective (
               company_id, id, window_id, snapshot_id, owner_principal_id, reviewer_principal_id,
               verdict, findings_json, proposal_refs_json, evidence_refs_json, notes
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, '[{"finding":"cold-start-high"}]'::jsonb, '["prop:1"]'::jsonb, '["ev:1"]'::jsonb, $8
             )`,
            [
              seed.companyId,
              retroId,
              activeWindowId,
              exhaustedSnapId,
              seed.ownerId,
              seed.evaluatorId,
              verdict,
              `verdict:${verdict}`,
            ],
          ),
        ).resolves.toBeDefined();

        await expectPgError(
          pool.query("UPDATE opc.operational_retrospective SET notes = 'tamper' WHERE id = $1", [retroId]),
          { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
        );
        await expectPgError(
          pool.query('DELETE FROM opc.operational_retrospective WHERE id = $1', [retroId]),
          { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
        );
      }

      // Updating operation_window.owner_principal_id after retrospective also fails
      await expectPgError(
        pool.query('UPDATE opc.operation_window SET owner_principal_id = $2 WHERE id = $1', [
          activeWindowId,
          seed.operatorId,
        ]),
        { code: 'P0001' },
      );
    });
  });

  it('enforces tech_debt_item checks and immutable asset_retirement_record lineage/replacement guards', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM5Core(pool);

      for (const criticality of ASSET_CRITICALITY_LEVELS) {
        for (const status of TECH_DEBT_STATUSES) {
          await expect(
            pool.query(
              `INSERT INTO opc.tech_debt_item (
                 company_id, id, asset_ref, asset_kind, criticality, owner_principal_id,
                 purpose, maintenance_commitment, exit_criteria, upkeep_cost_micro_usd, status
               ) VALUES (
                 $1, $2, $3, 'capability', $4, $5,
                 'Legacy adapter support', 'Weekly security patch', 'Zero active consumers', 500000, $6
               )`,
              [seed.companyId, randomUUID(), `cap:${criticality}:${status}`, criticality, seed.ownerId, status],
            ),
          ).resolves.toBeDefined();
        }
      }

      // tech_debt_item negative checks
      await expectPgError(
        pool.query(
          `INSERT INTO opc.tech_debt_item (
             company_id, id, asset_ref, asset_kind, criticality, owner_principal_id,
             purpose, maintenance_commitment, exit_criteria, upkeep_cost_micro_usd, status
           ) VALUES ($1, $2, 'cap:x', 'capability', 'CRITICAL_GUARD', $3, 'p', 'm', 'e', -1, 'OPEN')`,
          [seed.companyId, randomUUID(), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.tech_debt_item (
             company_id, id, asset_ref, asset_kind, criticality, owner_principal_id,
             purpose, maintenance_commitment, exit_criteria, upkeep_cost_micro_usd, status
           ) VALUES ($1, $2, 'cap:x', 'capability', 'BOGUS', $3, 'p', 'm', 'e', 0, 'OPEN')`,
          [seed.companyId, randomUUID(), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.tech_debt_item (
             company_id, id, asset_ref, asset_kind, criticality, owner_principal_id,
             purpose, maintenance_commitment, exit_criteria, upkeep_cost_micro_usd, status
           ) VALUES ($1, $2, 'cap:x', 'capability', 'STANDARD', $3, 'p', 'm', 'e', 0, 'INVALID')`,
          [seed.companyId, randomUUID(), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.tech_debt_item (
             company_id, id, asset_ref, asset_kind, criticality, owner_principal_id,
             purpose, maintenance_commitment, exit_criteria, upkeep_cost_micro_usd, status
           ) VALUES ($1, $2, 'cap:x', 'capability', 'STANDARD', $3, 'p', 'm', 'e', 0, 'OPEN')`,
          [seed.companyId, randomUUID(), seed.otherPrincipalId],
        ),
        { code: '23503' },
      );

      // asset_retirement_record: RETIRED requires lineage_complete=true; RESTORED_PRIOR requires replacement_ref IS NOT NULL; 64-hex hash; object blockers_json
      await expectPgError(
        pool.query(
          `INSERT INTO opc.asset_retirement_record (
             company_id, id, asset_ref, asset_kind, criticality, lineage_complete, impacted_count,
             impact_closure_hash, blockers_json, replacement_ref, decision, approver_principal_id, reason
           ) VALUES (
             $1, $2, 'cap:legacy', 'capability', 'STANDARD', false, 0,
             $3, '{}'::jsonb, NULL, 'RETIRED', $4, 'Incomplete lineage attempt'
           )`,
          [seed.companyId, randomUUID(), sha256Hex('incomplete'), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.asset_retirement_record (
             company_id, id, asset_ref, asset_kind, criticality, lineage_complete, impacted_count,
             impact_closure_hash, blockers_json, replacement_ref, decision, approver_principal_id, reason
           ) VALUES (
             $1, $2, 'cap:legacy', 'capability', 'STANDARD', true, 0,
             $3, '{}'::jsonb, NULL, 'RESTORED_PRIOR', $4, 'Missing replacement ref'
           )`,
          [seed.companyId, randomUUID(), sha256Hex('no-repl'), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.asset_retirement_record (
             company_id, id, asset_ref, asset_kind, criticality, lineage_complete, impacted_count,
             impact_closure_hash, blockers_json, replacement_ref, decision, approver_principal_id, reason
           ) VALUES (
             $1, $2, 'cap:legacy', 'capability', 'STANDARD', true, 0,
             $3, '{}'::jsonb, E' \t ', 'RESTORED_PRIOR', $4, 'Blank replacement ref'
           )`,
          [seed.companyId, randomUUID(), sha256Hex('blank-repl'), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.asset_retirement_record (
             company_id, id, asset_ref, asset_kind, criticality, lineage_complete, impacted_count,
             impact_closure_hash, blockers_json, replacement_ref, decision, approver_principal_id, reason
           ) VALUES (
             $1, $2, 'cap:legacy', 'capability', 'STANDARD', true, 0,
             'bad-hash', '{}'::jsonb, NULL, 'BLOCKED', $3, 'Bad hash'
           )`,
          [seed.companyId, randomUUID(), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.asset_retirement_record (
             company_id, id, asset_ref, asset_kind, criticality, lineage_complete, impacted_count,
             impact_closure_hash, blockers_json, replacement_ref, decision, approver_principal_id, reason
           ) VALUES (
             $1, $2, 'cap:legacy', 'capability', 'STANDARD', true, -1,
             $3, '{}'::jsonb, NULL, 'BLOCKED', $4, 'Negative impacted_count'
           )`,
          [seed.companyId, randomUUID(), sha256Hex('neg-impacted'), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.asset_retirement_record (
             company_id, id, asset_ref, asset_kind, criticality, lineage_complete, impacted_count,
             impact_closure_hash, blockers_json, replacement_ref, decision, approver_principal_id, reason
           ) VALUES (
             $1, $2, 'cap:legacy', 'capability', 'STANDARD', true, 0,
             $3, '{}'::jsonb, NULL, 'BLOCKED', $4, 'Cross-tenant approver'
           )`,
          [seed.companyId, randomUUID(), sha256Hex('cross-approver'), seed.otherPrincipalId],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.asset_retirement_record (
             company_id, id, asset_ref, asset_kind, criticality, lineage_complete, impacted_count,
             impact_closure_hash, blockers_json, replacement_ref, decision, approver_principal_id, reason
           ) VALUES (
             $1, $2, 'cap:legacy', 'capability', 'STANDARD', true, 0,
             $3, '[]'::jsonb, NULL, 'BLOCKED', $4, 'Bad blockers json'
           )`,
          [seed.companyId, randomUUID(), sha256Hex('bad-blockers'), seed.ownerId],
        ),
        { code: '23514' },
      );

      for (const decision of ASSET_RETIREMENT_DECISIONS) {
        const recId = randomUUID();
        const lineageComplete = decision !== 'BLOCKED';
        const replacementRef = decision === 'RESTORED_PRIOR' ? 'cap:legacy@v2' : null;
        await expect(
          pool.query(
            `INSERT INTO opc.asset_retirement_record (
               company_id, id, asset_ref, asset_kind, criticality, lineage_complete, impacted_count,
               impact_closure_hash, blockers_json, replacement_ref, decision, approver_principal_id, reason
             ) VALUES (
               $1, $2, 'cap:legacy', 'capability', 'CRITICAL_GUARD', $3, 1,
               $4, '{"activeConsumers":0}'::jsonb, $5, $6, $7, $8
             )`,
            [
              seed.companyId,
              recId,
              lineageComplete,
              sha256Hex(`retire-${decision}`),
              replacementRef,
              decision,
              seed.ownerId,
              `Decision ${decision}`,
            ],
          ),
        ).resolves.toBeDefined();

        await expectPgError(
          pool.query("UPDATE opc.asset_retirement_record SET reason = 'tamper' WHERE id = $1", [recId]),
          { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
        );
        await expectPgError(
          pool.query('DELETE FROM opc.asset_retirement_record WHERE id = $1', [recId]),
          { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
        );
      }
    });
  });

  it('enforces provider_continuity_plan, immutable continuity_drill_record, and immutable degradation_state_log invariants', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM5Core(pool);

      const planId = randomUUID();
      await pool.query(
        `INSERT INTO opc.provider_continuity_plan (
           company_id, id, provider_key, primary_account_id, fallback_targets_json,
           degradation_tier, max_429_backoff_ms, emergency_reserve_slots, aging_threshold_seconds
         ) VALUES ($1, $2, 'openai-primary', $3, '["rebuild://worker-b"]'::jsonb, 'FULL', 30000, 2, 120)`,
        [seed.companyId, planId, seed.providerAccountId],
      );

      // Duplicate (company_id, provider_key) rejected (23505), while otherCompanyId CAN register same provider_key
      await expectPgError(
        pool.query(
          `INSERT INTO opc.provider_continuity_plan (
             company_id, id, provider_key, primary_account_id, fallback_targets_json,
             degradation_tier, max_429_backoff_ms, emergency_reserve_slots, aging_threshold_seconds
           ) VALUES ($1, $2, 'openai-primary', $3, '[]'::jsonb, 'FULL', 1000, 1, 60)`,
          [seed.companyId, randomUUID(), seed.providerAccountId],
        ),
        { code: '23505' },
      );
      await expect(
        pool.query(
          `INSERT INTO opc.provider_continuity_plan (
             company_id, id, provider_key, primary_account_id, fallback_targets_json,
             degradation_tier, max_429_backoff_ms, emergency_reserve_slots, aging_threshold_seconds
           ) VALUES ($1, $2, 'openai-primary', $3, '[]'::jsonb, 'FULL', 1000, 1, 60)`,
          [seed.otherCompanyId, randomUUID(), seed.otherProviderAccountId],
        ),
      ).resolves.toBeDefined();

      // Cross-tenant primary_account_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.provider_continuity_plan (
             company_id, id, provider_key, primary_account_id, fallback_targets_json,
             degradation_tier, max_429_backoff_ms, emergency_reserve_slots, aging_threshold_seconds
           ) VALUES ($1, $2, 'openai-cross', $3, '[]'::jsonb, 'FULL', 1000, 1, 60)`,
          [seed.companyId, randomUUID(), seed.otherProviderAccountId],
        ),
        { code: '23503' },
      );

      // Invalid aging_threshold_seconds (< 1), negative emergency_reserve_slots, non-array fallback_targets_json, invalid degradation_tier, blank provider_key, and negative max_429_backoff_ms rejected (23514)
      for (const [providerKey, fallbackJson, tier, backoffMs, reserveSlots, agingSec] of [
        ['openai-bad-aging', '[]', 'FULL', 1000, 1, 0],
        ['openai-bad-res', '[]', 'FULL', 1000, -1, 60],
        ['openai-bad-fallback', '{}', 'FULL', 1000, 1, 60],
        ['openai-bad-tier', '[]', 'BOGUS_TIER', 1000, 1, 60],
        [' \t\r\n ', '[]', 'FULL', 1000, 1, 60],
        ['openai-bad-backoff', '[]', 'FULL', -1, 1, 60],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.provider_continuity_plan (
               company_id, id, provider_key, primary_account_id, fallback_targets_json,
               degradation_tier, max_429_backoff_ms, emergency_reserve_slots, aging_threshold_seconds
             ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)`,
            [seed.companyId, randomUUID(), providerKey, seed.providerAccountId, fallbackJson, tier, backoffMs, reserveSlots, agingSec],
          ),
          { code: '23514' },
        );
      }

      // continuity_drill_record: PASS requires unknown_actions_preserved & duplicate_sends_prevented & quota_caps_preserved
      for (const flagCol of [
        'unknown_actions_preserved',
        'duplicate_sends_prevented',
        'quota_caps_preserved',
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.continuity_drill_record (
               company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
               account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
               reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
             ) VALUES (
               $1, $2, $3, 'PROVIDER_DISCONNECT', 'PROVIDER_OUTAGE', 'REBUILD', 'CORE_ONLY',
               false, $4, $5, $6,
               100000, 'PASS', '{}'::jsonb, $7
             )`,
            [
              seed.companyId,
              randomUUID(),
              planId,
              flagCol !== 'unknown_actions_preserved',
              flagCol !== 'duplicate_sends_prevented',
              flagCol !== 'quota_caps_preserved',
              seed.operatorId,
            ],
          ),
          { code: '23514' },
        );
      }

      // LEDGER_OR_AUTHZ_FAILURE forces degradation_tier = 'SAFE_STOP'
      await expectPgError(
        pool.query(
          `INSERT INTO opc.continuity_drill_record (
             company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
             account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
             reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
           ) VALUES (
             $1, $2, $3, 'PROVIDER_DISCONNECT', 'LEDGER_OR_AUTHZ_FAILURE', 'REBUILD', 'CORE_ONLY',
             false, true, true, true,
             0, 'FAIL', '{}'::jsonb, $4
           )`,
          [seed.companyId, randomUUID(), planId, seed.operatorId],
        ),
        { code: '23514' },
      );

      // Negative billing, non-object evidence_json, invalid failover_mode, and cross-tenant plan_id rejected
      await expectPgError(
        pool.query(
          `INSERT INTO opc.continuity_drill_record (
             company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
             account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
             reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
           ) VALUES (
             $1, $2, $3, 'PROVIDER_DISCONNECT', 'PROVIDER_OUTAGE', 'REBUILD', 'CORE_ONLY',
             false, true, true, true,
             -10, 'FAIL', '{}'::jsonb, $4
           )`,
          [seed.companyId, randomUUID(), planId, seed.operatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.continuity_drill_record (
             company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
             account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
             reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
           ) VALUES (
             $1, $2, $3, 'PROVIDER_DISCONNECT', 'PROVIDER_OUTAGE', 'REBUILD', 'CORE_ONLY',
             false, true, true, true,
             0, 'FAIL', '[]'::jsonb, $4
           )`,
          [seed.companyId, randomUUID(), planId, seed.operatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.continuity_drill_record (
             company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
             account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
             reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
           ) VALUES (
             $1, $2, $3, 'PROVIDER_DISCONNECT', 'PROVIDER_OUTAGE', 'HOT_SWAP', 'CORE_ONLY',
             false, true, true, true,
             0, 'FAIL', '{}'::jsonb, $4
           )`,
          [seed.companyId, randomUUID(), planId, seed.operatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.continuity_drill_record (
             company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
             account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
             reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
           ) VALUES (
             $1, $2, $3, 'PROVIDER_DISCONNECT', 'PROVIDER_OUTAGE', 'REBUILD', 'CORE_ONLY',
             false, true, true, true,
             0, 'FAIL', '{}'::jsonb, $4
           )`,
          [seed.otherCompanyId, randomUUID(), planId, seed.otherPrincipalId],
        ),
        { code: '23503' },
      );
      // Cross-tenant executed_by_principal_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.continuity_drill_record (
             company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
             account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
             reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
           ) VALUES (
             $1, $2, $3, 'PROVIDER_DISCONNECT', 'PROVIDER_OUTAGE', 'REBUILD', 'CORE_ONLY',
             false, true, true, true,
             0, 'FAIL', '{}'::jsonb, $4
           )`,
          [seed.companyId, randomUUID(), planId, seed.otherPrincipalId],
        ),
        { code: '23503' },
      );

      // Positive RATE_LIMIT_429 + verdict = 'PASS' + account_hop_blocked = false (bounded same-account backoff)
      // plus FULL and READ_ONLY degradation_tier coverage
      for (const tier of ['FULL', 'READ_ONLY'] as const) {
        await expect(
          pool.query(
            `INSERT INTO opc.continuity_drill_record (
               company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
               account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
               reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
             ) VALUES (
               $1, $2, $3, 'RATE_LIMIT_429', 'RATE_LIMIT_429', 'REBUILD', $4,
               false, true, true, true,
               125000, 'PASS', '{"boundedSameAccountBackoff":true}'::jsonb, $5
             )`,
            [seed.companyId, randomUUID(), planId, tier, seed.operatorId],
          ),
        ).resolves.toBeDefined();
      }

      // Valid LEDGER_OR_AUTHZ_FAILURE with SAFE_STOP and valid drills across all enums succeed and are immutable
      for (const drillKind of CONTINUITY_DRILL_KINDS) {
        for (const failoverMode of FAILOVER_MODES) {
          const drillId = randomUUID();
          await expect(
            pool.query(
              `INSERT INTO opc.continuity_drill_record (
                 company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
                 account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
                 reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7,
                 true, true, true, true,
                 250000, $8, '{"checked":true}'::jsonb, $9
               )`,
              [
                seed.companyId,
                drillId,
                planId,
                drillKind,
                drillKind === 'RATE_LIMIT_429' ? 'RATE_LIMIT_429' : 'PROVIDER_OUTAGE',
                failoverMode,
                drillKind === 'RATE_LIMIT_429' ? 'CAPACITY_LIMITED' : 'CORE_ONLY',
                EVALUATION_VERDICTS[0],
                seed.operatorId,
              ],
            ),
          ).resolves.toBeDefined();
        }
      }

      const safeStopDrillId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.continuity_drill_record (
             company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
             account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
             reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
           ) VALUES (
             $1, $2, $3, 'WORKER_DRAIN', 'LEDGER_OR_AUTHZ_FAILURE', 'REBUILD', 'SAFE_STOP',
             false, true, true, true,
             0, 'FAIL', '{"forcedSafeStop":true}'::jsonb, $4
           )`,
          [seed.companyId, safeStopDrillId, planId, seed.operatorId],
        ),
      ).resolves.toBeDefined();

      // Verify all remaining CONTINUITY_FAILURE_CAUSES & DEGRADATION_TIERS
      for (const cause of CONTINUITY_FAILURE_CAUSES) {
        const tier = cause === 'LEDGER_OR_AUTHZ_FAILURE' ? 'SAFE_STOP' : DEGRADATION_TIERS[2];
        await expect(
          pool.query(
            `INSERT INTO opc.continuity_drill_record (
               company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
               account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
               reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id
             ) VALUES (
               $1, $2, $3, 'PROVIDER_DISCONNECT', $4, 'REBUILD', $5,
               false, false, false, false,
               0, 'UNKNOWN', '{}'::jsonb, $6
             )`,
            [seed.companyId, randomUUID(), planId, cause, tier, seed.operatorId],
          ),
        ).resolves.toBeDefined();
      }

      await expectPgError(
        pool.query("UPDATE opc.continuity_drill_record SET verdict = 'PASS' WHERE id = $1", [safeStopDrillId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.continuity_drill_record WHERE id = $1', [safeStopDrillId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // degradation_state_log: tenant-scoped plan_id & actor_principal_id FKs, tier checks, non-blank reason, self-transition rule, immutability
      await expectPgError(
        pool.query(
          `INSERT INTO opc.degradation_state_log (
             company_id, id, plan_id, previous_tier, next_tier, trigger_reason, actor_principal_id
           ) VALUES ($1, $2, $3, 'FULL', 'SAFE_STOP', 'cross-tenant plan', $4)`,
          [seed.otherCompanyId, randomUUID(), planId, seed.otherPrincipalId],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.degradation_state_log (
             company_id, id, plan_id, previous_tier, next_tier, trigger_reason, actor_principal_id
           ) VALUES ($1, $2, $3, 'FULL', 'SAFE_STOP', 'cross-tenant actor', $4)`,
          [seed.companyId, randomUUID(), planId, seed.otherPrincipalId],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.degradation_state_log (
             company_id, id, plan_id, previous_tier, next_tier, trigger_reason, actor_principal_id
           ) VALUES ($1, $2, $3, 'BOGUS', 'SAFE_STOP', 'bad previous tier', $4)`,
          [seed.companyId, randomUUID(), planId, seed.operatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.degradation_state_log (
             company_id, id, plan_id, previous_tier, next_tier, trigger_reason, actor_principal_id
           ) VALUES ($1, $2, $3, 'FULL', 'BOGUS', 'bad tier', $4)`,
          [seed.companyId, randomUUID(), planId, seed.operatorId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.degradation_state_log (
             company_id, id, plan_id, previous_tier, next_tier, trigger_reason, actor_principal_id
           ) VALUES ($1, $2, $3, 'FULL', 'CORE_ONLY', E' \t\n ', $4)`,
          [seed.companyId, randomUUID(), planId, seed.operatorId],
        ),
        { code: '23514' },
      );
      // Spurious non-SAFE_STOP self-transitions rejected (23514)
      for (const nonStopTier of ['FULL', 'CAPACITY_LIMITED', 'CORE_ONLY', 'READ_ONLY'] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.degradation_state_log (
               company_id, id, plan_id, previous_tier, next_tier, trigger_reason, actor_principal_id
             ) VALUES ($1, $2, $3, $4, $4, 'spurious self transition', $5)`,
            [seed.companyId, randomUUID(), planId, nonStopTier, seed.operatorId],
          ),
          { code: '23514' },
        );
      }

      const logId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.degradation_state_log (
             company_id, id, plan_id, previous_tier, next_tier, trigger_reason, actor_principal_id
           ) VALUES ($1, $2, $3, 'FULL', 'SAFE_STOP', 'ledger_or_authz_failure', $4)`,
          [seed.companyId, logId, planId, seed.operatorId],
        ),
      ).resolves.toBeDefined();

      // Repeated SAFE_STOP -> SAFE_STOP re-assertion remains auditable
      await expect(
        pool.query(
          `INSERT INTO opc.degradation_state_log (
             company_id, id, plan_id, previous_tier, next_tier, trigger_reason, actor_principal_id
           ) VALUES ($1, $2, $3, 'SAFE_STOP', 'SAFE_STOP', 'ledger_or_authz_reasserted', $4)`,
          [seed.companyId, randomUUID(), planId, seed.operatorId],
        ),
      ).resolves.toBeDefined();

      await expectPgError(
        pool.query("UPDATE opc.degradation_state_log SET trigger_reason = 'tamper' WHERE id = $1", [logId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.degradation_state_log WHERE id = $1', [logId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // Re-running 0005 DDL against populated DB remains 100% idempotent
      const migration0005Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0005_m5_maturity_and_continuity.sql'),
        'utf8',
      );
      await expect(pool.query(migration0005Sql)).resolves.toBeDefined();
    });
  });
});
