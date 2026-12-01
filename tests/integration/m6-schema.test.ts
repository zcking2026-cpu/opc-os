import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CALIBRATION_ACTIONS,
  COGNITIVE_STRATEGY_STATUSES,
  COGNITIVE_TIERS,
  COMPUTE_LEASE_STATES,
  COMPUTE_NODE_STATUSES,
  COMPUTE_PLACEMENTS,
  COMPUTE_POOL_STATUSES,
  DISTILLATION_CHECKPOINT_STATUSES,
  DISTILLATION_JOB_STATUSES,
  TRAINING_DATASET_SPLITS,
  TRAINING_DATASET_STATUSES,
  WEIGHT_POLICY_MODES,
  computeConservativeLowerBoundBps,
} from '../../packages/domain/src/index.js';
import { runMigrations, withIsolatedTestDb } from '../../packages/kernel/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const EXPECTED_M6_TABLES = [
  'routing_weight_policy',
  'calibration_snapshot',
  'cognitive_strategy_profile',
  'speculative_execution_run',
  'compute_pool',
  'compute_node_registration',
  'compute_lease',
  'training_dataset',
  'distillation_job',
  'distillation_checkpoint',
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

interface SeededM6Core {
  companyId: string;
  otherCompanyId: string;
  rootOrgId: string;
  otherOrgId: string;
  ownerId: string;
  evaluatorId: string;
  approverId: string;
  serviceId: string;
  otherPrincipalId: string;
  otherEvaluatorId: string;
}

async function seedM6Core(pool: TestPool): Promise<SeededM6Core> {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const rootOrgId = randomUUID();
  const otherOrgId = randomUUID();
  const ownerId = randomUUID();
  const evaluatorId = randomUUID();
  const approverId = randomUUID();
  const serviceId = randomUUID();
  const otherPrincipalId = randomUUID();
  const otherEvaluatorId = randomUUID();

  await pool.query('INSERT INTO opc.company (id, name) VALUES ($1, $2), ($3, $4)', [
    companyId,
    'Acme M6 Corp',
    otherCompanyId,
    'Other M6 Corp',
  ]);
  await pool.query('INSERT INTO opc.company_guard (company_id) VALUES ($1), ($2)', [
    companyId,
    otherCompanyId,
  ]);
  await pool.query(
    `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
     VALUES
       ($1, $2, NULL, 'Executive'),
       ($3, $4, NULL, 'Other Root')`,
    [companyId, rootOrgId, otherCompanyId, otherOrgId],
  );
  await pool.query(
    `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle, active)
     VALUES
       ($1, $2, $3, 'human', 'Strategy Owner', NULL, true),
       ($1, $4, $3, 'human', 'Independent Evaluator', NULL, true),
       ($1, $5, $3, 'human', 'Founder Approver', NULL, true),
       ($1, $6, $3, 'service', 'GPU-Worker-Service', NULL, true),
       ($7, $8, $9, 'human', 'Other Founder', NULL, true),
       ($7, $10, $9, 'human', 'Other Evaluator', NULL, true)`,
    [
      companyId,
      ownerId,
      rootOrgId,
      evaluatorId,
      approverId,
      serviceId,
      otherCompanyId,
      otherPrincipalId,
      otherOrgId,
      otherEvaluatorId,
    ],
  );

  return {
    companyId,
    otherCompanyId,
    rootOrgId,
    otherOrgId,
    ownerId,
    evaluatorId,
    approverId,
    serviceId,
    otherPrincipalId,
    otherEvaluatorId,
  };
}

describe('M6 PostgreSQL Schema (0006_m6_resource_optimization.sql)', () => {
  it('applies 0000..0006 idempotently, creates all 10 M6 tables with company_id uuid NOT NULL, exact bigint/integer types, indexes, and zero RLS', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const rerun = await runMigrations(pool, REPO_MIGRATIONS_DIR);
      expect(rerun.applied).toEqual([]);
      expect(rerun.skipped).toContain('0000_phase0_meta.sql');
      expect(rerun.skipped).toContain('0001_m1_kernel.sql');
      expect(rerun.skipped).toContain('0002_m2_org_and_hr.sql');
      expect(rerun.skipped).toContain('0003_m3_memory_capability_evolution.sql');
      expect(rerun.skipped).toContain('0004_m4_business_ops_and_reliability.sql');
      expect(rerun.skipped).toContain('0005_m5_maturity_and_continuity.sql');
      expect(rerun.skipped).toContain('0006_m6_resource_optimization.sql');

      const migration0006Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0006_m6_resource_optimization.sql'),
        'utf8',
      );
      expect(migration0006Sql).not.toMatch(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
      await expect(pool.query(migration0006Sql)).resolves.toBeDefined();

      const tableResult = await pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'opc' AND table_type = 'BASE TABLE'`,
      );
      const presentTables = new Set(tableResult.rows.map((row) => row.table_name));
      for (const expectedTable of EXPECTED_M6_TABLES) {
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
        expect(row.relrowsecurity, `opc.${row.relname} must not enable RLS in Phase 6`).toBe(false);
      }

      const bigintCheck = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'opc'
           AND (
             (table_name = 'routing_weight_policy' AND column_name IN (
               'exploration_cap_micro_usd', 'exploration_spent_micro_usd', 'version'
             ))
             OR (table_name = 'cognitive_strategy_profile' AND column_name = 'version')
             OR (table_name = 'speculative_execution_run' AND column_name IN (
               'root_budget_cap_micro_usd', 'total_branches_cost_micro_usd'
             ))
             OR (table_name = 'compute_pool' AND column_name IN (
               'hw_amortization_micro_usd_per_hour', 'energy_micro_usd_per_hour', 'version'
             ))
             OR (table_name = 'compute_node_registration' AND column_name = 'version')
             OR (table_name = 'compute_lease' AND column_name IN (
               'lease_epoch', 'amortized_cost_micro_usd'
             ))
             OR (table_name = 'training_dataset' AND column_name = 'version')
             OR (table_name = 'distillation_job' AND column_name IN (
               'research_budget_cap_micro_usd', 'actual_cost_micro_usd', 'version'
             ))
             OR (table_name = 'distillation_checkpoint' AND column_name IN (
               'net_economic_gain_micro_usd', 'version'
             ))
           )`,
      );
      expect(bigintCheck.rows).toHaveLength(18);
      for (const row of bigintCheck.rows) {
        expect(row.data_type, `opc.${row.table_name}.${row.column_name}`).toBe('bigint');
      }

      const intCheck = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'opc'
           AND (
             (table_name = 'routing_weight_policy' AND column_name IN (
               'cooldown_seconds', 'min_sample_size', 'hysteresis_min_gain_bps', 'quality_floor_bps'
             ))
             OR (table_name = 'calibration_snapshot' AND column_name IN (
               'sample_size', 'observed_passes', 'unknown_count', 'quality_lower_bound_bps',
               'previous_weight_bps', 'next_weight_bps', 'delta_bps'
             ))
             OR (table_name = 'cognitive_strategy_profile' AND column_name IN (
               'quality_lower_bound_bps', 'fit_score_bps'
             ))
             OR (table_name = 'speculative_execution_run' AND column_name = 'branch_count')
             OR (table_name = 'compute_pool' AND column_name IN (
               'vram_capacity_mb', 'observed_vram_mb', 'vram_reserved_mb',
               'slot_capacity', 'observed_slots', 'slots_reserved', 'emergency_reserve_slots',
               'max_temp_celsius', 'observed_temp_celsius', 'max_observation_age_sec'
             ))
             OR (table_name = 'compute_lease' AND column_name IN (
               'vram_reserved_mb', 'slots_reserved'
             ))
           )`,
      );
      expect(intCheck.rows).toHaveLength(26);
      for (const row of intCheck.rows) {
        expect(row.data_type, `opc.${row.table_name}.${row.column_name}`).toBe('integer');
      }

      const indexRes = await pool.query<{ tablename: string; indexname: string }>(
        `SELECT tablename, indexname
         FROM pg_indexes
         WHERE schemaname = 'opc'
           AND tablename = ANY($1::text[])
           AND indexname LIKE 'idx_%'`,
        [EXPECTED_M6_TABLES],
      );
      const indexedTables = new Set(indexRes.rows.map((r) => r.tablename));
      for (const expectedTable of EXPECTED_M6_TABLES) {
        expect(indexedTables.has(expectedTable), `Missing query index on opc.${expectedTable}`).toBe(true);
      }
    });
  });

  it('enforces routing_weight_policy constraints and immutable calibration_snapshot closed-sample and Wilson lower-bound invariants', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM6Core(pool);

      const policyIds: Record<string, string> = {};
      for (const mode of WEIGHT_POLICY_MODES) {
        const policyId = randomUUID();
        policyIds[mode] = policyId;
        await expect(
          pool.query(
            `INSERT INTO opc.routing_weight_policy (
               id, company_id, scope, mode, bounds_json, fixed_weights_json, active_weights_json,
               exploration_cap_micro_usd, cooldown_seconds, min_sample_size, hysteresis_min_gain_bps,
               quality_floor_bps, approval_ref, policy_digest, approved_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, '{"minBps":1000,"maxBps":9000}'::jsonb, '{"modelA":5000}'::jsonb,
               '{"modelA":5000}'::jsonb, 1000000, 300, 30, 150, 8000, 'approval:wgt-1', $5, $6
             )`,
            [
              policyId,
              seed.companyId,
              `scope:${mode}`,
              mode,
              sha256Hex(`policy-${mode}`),
              seed.approverId,
            ],
          ),
        ).resolves.toBeDefined();
      }

      const autoPolicyId = policyIds['AUTO']!;

      // Duplicate (company_id, scope) fails (23505), same scope in otherCompanyId succeeds
      await expectPgError(
        pool.query(
          `INSERT INTO opc.routing_weight_policy (
             id, company_id, scope, mode, bounds_json, fixed_weights_json, active_weights_json,
             exploration_cap_micro_usd, cooldown_seconds, min_sample_size, hysteresis_min_gain_bps,
             quality_floor_bps, approval_ref, policy_digest, approved_by_principal_id
           ) VALUES (
             $1, $2, 'scope:AUTO', 'AUTO', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             0, 0, 1, 0, 0, 'approval:dup', $3, $4
           )`,
          [randomUUID(), seed.companyId, sha256Hex('dup-scope'), seed.approverId],
        ),
        { code: '23505' },
      );
      await expect(
        pool.query(
          `INSERT INTO opc.routing_weight_policy (
             id, company_id, scope, mode, bounds_json, fixed_weights_json, active_weights_json,
             exploration_cap_micro_usd, cooldown_seconds, min_sample_size, hysteresis_min_gain_bps,
             quality_floor_bps, approval_ref, policy_digest, approved_by_principal_id
           ) VALUES (
             $1, $2, 'scope:AUTO', 'AUTO', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             0, 0, 1, 0, 0, 'approval:other', $3, $4
           )`,
          [randomUUID(), seed.otherCompanyId, sha256Hex('other-scope'), seed.otherPrincipalId],
        ),
      ).resolves.toBeDefined();

      // Cross-tenant approved_by_principal_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.routing_weight_policy (
             id, company_id, scope, mode, bounds_json, fixed_weights_json, active_weights_json,
             exploration_cap_micro_usd, cooldown_seconds, min_sample_size, hysteresis_min_gain_bps,
             quality_floor_bps, approval_ref, policy_digest, approved_by_principal_id
           ) VALUES (
             $1, $2, 'scope:cross', 'HYBRID', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             0, 0, 1, 0, 0, 'approval:cross', $3, $4
           )`,
          [randomUUID(), seed.companyId, sha256Hex('cross-approver'), seed.otherPrincipalId],
        ),
        { code: '23503' },
      );

      // routing_weight_policy CHECK rejections (23514)
      for (const bad of [
        { scope: ' \t\r\n ', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '{}', cap: 0, spent: 0, cd: 0, minS: 1, hyst: 0, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's1', mode: 'INVALID', bounds: '{}', fixed: '{}', active: '{}', cap: 0, spent: 0, cd: 0, minS: 1, hyst: 0, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's2', mode: 'AUTO', bounds: '[]', fixed: '{}', active: '{}', cap: 0, spent: 0, cd: 0, minS: 1, hyst: 0, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's3', mode: 'AUTO', bounds: '{}', fixed: '[]', active: '{}', cap: 0, spent: 0, cd: 0, minS: 1, hyst: 0, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's4', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '[]', cap: 0, spent: 0, cd: 0, minS: 1, hyst: 0, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's5', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '{}', cap: -1, spent: 0, cd: 0, minS: 1, hyst: 0, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's6', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '{}', cap: 0, spent: -1, cd: 0, minS: 1, hyst: 0, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's7', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '{}', cap: 0, spent: 0, cd: -1, minS: 1, hyst: 0, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's8', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '{}', cap: 0, spent: 0, cd: 0, minS: 0, hyst: 0, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's9', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '{}', cap: 0, spent: 0, cd: 0, minS: 1, hyst: 10001, qf: 0, ref: 'a', dig: sha256Hex('x') },
        { scope: 's10', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '{}', cap: 0, spent: 0, cd: 0, minS: 1, hyst: 0, qf: -1, ref: 'a', dig: sha256Hex('x') },
        { scope: 's11', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '{}', cap: 0, spent: 0, cd: 0, minS: 1, hyst: 0, qf: 0, ref: ' \t ', dig: sha256Hex('x') },
        { scope: 's12', mode: 'AUTO', bounds: '{}', fixed: '{}', active: '{}', cap: 0, spent: 0, cd: 0, minS: 1, hyst: 0, qf: 0, ref: 'a', dig: 'bad-hex' },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.routing_weight_policy (
               id, company_id, scope, mode, bounds_json, fixed_weights_json, active_weights_json,
               exploration_cap_micro_usd, exploration_spent_micro_usd, cooldown_seconds, min_sample_size,
               hysteresis_min_gain_bps, quality_floor_bps, approval_ref, policy_digest, approved_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb,
               $8, $9, $10, $11, $12, $13, $14, $15, $16
             )`,
            [
              randomUUID(),
              seed.companyId,
              bad.scope,
              bad.mode,
              bad.bounds,
              bad.fixed,
              bad.active,
              bad.cap,
              bad.spent,
              bad.cd,
              bad.minS,
              bad.hyst,
              bad.qf,
              bad.ref,
              bad.dig,
              seed.approverId,
            ],
          ),
          { code: '23514' },
        );
      }

      // calibration_snapshot positive insertions for all CALIBRATION_ACTIONS + zero-sample + bigint overflow check
      const wilson80of100u10 = computeConservativeLowerBoundBps(80, 100, 10);
      const wilsonBig = computeConservativeLowerBoundBps(900_000, 1_000_000, 0);
      const snapIds: string[] = [];

      for (const action of CALIBRATION_ACTIONS) {
        const snapId = randomUUID();
        snapIds.push(snapId);
        const sampleSize = action === 'HOLD' ? 0 : action === 'ADJUST' ? 100 : 1_000_000;
        const observedPasses = action === 'HOLD' ? 0 : action === 'ADJUST' ? 80 : 900_000;
        const unknownCount = action === 'HOLD' ? 0 : action === 'ADJUST' ? 10 : 0;
        const lbBps = action === 'HOLD' ? 0 : action === 'ADJUST' ? wilson80of100u10 : wilsonBig;
        const prevW = 5000;
        const nextW = action === 'HOLD' ? 5000 : action === 'ADJUST' ? 5500 : 4000;
        const delta = nextW - prevW;

        await expect(
          pool.query(
            `INSERT INTO opc.calibration_snapshot (
               id, company_id, policy_id, profile_key, domain, provider_version_tag,
               sample_size, observed_passes, unknown_count, quality_lower_bound_bps,
               action, previous_weight_bps, next_weight_bps, delta_bps,
               reasons_json, snapshot_digest, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, 'modelA', 'coding', 'v2026.12',
               $4, $5, $6, $7,
               $8, $9, $10, $11,
               '["calibration_check"]'::jsonb, $12, $13
             )`,
            [
              snapId,
              seed.companyId,
              autoPolicyId,
              sampleSize,
              observedPasses,
              unknownCount,
              lbBps,
              action,
              prevW,
              nextW,
              delta,
              sha256Hex(`snap-${action}`),
              seed.evaluatorId,
            ],
          ),
        ).resolves.toBeDefined();
      }

      // Immutability on calibration_snapshot
      await expectPgError(
        pool.query("UPDATE opc.calibration_snapshot SET action = 'HOLD' WHERE id = $1", [snapIds[1]!]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.calibration_snapshot WHERE id = $1', [snapIds[1]!]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // calibration_snapshot negative CHECK rejections (23514)
      for (const badSnap of [
        // unknown_count > sample_size
        { n: 10, k: 0, u: 11, lb: 0, act: 'HOLD', pw: 5000, nw: 5000, d: 0, reasons: '[]', dig: sha256Hex('s1') },
        // observed_passes > sample_size - unknown_count (cannot count UNKNOWN as passed!)
        { n: 100, k: 91, u: 10, lb: 5000, act: 'HOLD', pw: 5000, nw: 5000, d: 0, reasons: '[]', dig: sha256Hex('s2') },
        // sample_size = 0 with non-zero lower bound
        { n: 0, k: 0, u: 0, lb: 1, act: 'HOLD', pw: 5000, nw: 5000, d: 0, reasons: '[]', dig: sha256Hex('s3') },
        // quality_lower_bound_bps * sample_size > observed_passes * 10000
        { n: 100, k: 50, u: 0, lb: 5001, act: 'HOLD', pw: 5000, nw: 5000, d: 0, reasons: '[]', dig: sha256Hex('s4') },
        // delta_bps mismatch
        { n: 100, k: 80, u: 0, lb: 7000, act: 'ADJUST', pw: 5000, nw: 5500, d: 400, reasons: '[]', dig: sha256Hex('s5') },
        // invalid action
        { n: 100, k: 80, u: 0, lb: 7000, act: 'FORCE', pw: 5000, nw: 5500, d: 500, reasons: '[]', dig: sha256Hex('s6') },
        // next_weight_bps > 10000
        { n: 100, k: 80, u: 0, lb: 7000, act: 'ADJUST', pw: 5000, nw: 10001, d: 5001, reasons: '[]', dig: sha256Hex('s7') },
        // non-array reasons_json
        { n: 100, k: 80, u: 0, lb: 7000, act: 'HOLD', pw: 5000, nw: 5000, d: 0, reasons: '{}', dig: sha256Hex('s8') },
        // invalid snapshot_digest
        { n: 100, k: 80, u: 0, lb: 7000, act: 'HOLD', pw: 5000, nw: 5000, d: 0, reasons: '[]', dig: 'not-hex' },
        // HOLD cannot change weight
        { n: 100, k: 80, u: 0, lb: 7000, act: 'HOLD', pw: 5000, nw: 5100, d: 100, reasons: '[]', dig: sha256Hex('s9') },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.calibration_snapshot (
               id, company_id, policy_id, profile_key, domain, provider_version_tag,
               sample_size, observed_passes, unknown_count, quality_lower_bound_bps,
               action, previous_weight_bps, next_weight_bps, delta_bps,
               reasons_json, snapshot_digest, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, 'modelA', 'coding', 'v2026.12',
               $4, $5, $6, $7,
               $8, $9, $10, $11,
               $12::jsonb, $13, $14
             )`,
            [
              randomUUID(),
              seed.companyId,
              autoPolicyId,
              badSnap.n,
              badSnap.k,
              badSnap.u,
              badSnap.lb,
              badSnap.act,
              badSnap.pw,
              badSnap.nw,
              badSnap.d,
              badSnap.reasons,
              badSnap.dig,
              seed.evaluatorId,
            ],
          ),
          { code: '23514' },
        );
      }

      // Cross-tenant policy_id and recorded_by_principal_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.calibration_snapshot (
             id, company_id, policy_id, profile_key, domain, provider_version_tag,
             sample_size, observed_passes, unknown_count, quality_lower_bound_bps,
             action, previous_weight_bps, next_weight_bps, delta_bps,
             reasons_json, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, 'modelA', 'coding', 'v1',
             10, 8, 0, 4900,
             'HOLD', 5000, 5000, 0,
             '[]'::jsonb, $4, $5
           )`,
          [randomUUID(), seed.otherCompanyId, autoPolicyId, sha256Hex('cross-pol'), seed.otherEvaluatorId],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.calibration_snapshot (
             id, company_id, policy_id, profile_key, domain, provider_version_tag,
             sample_size, observed_passes, unknown_count, quality_lower_bound_bps,
             action, previous_weight_bps, next_weight_bps, delta_bps,
             reasons_json, snapshot_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, 'modelA', 'coding', 'v1',
             10, 8, 0, 4900,
             'HOLD', 5000, 5000, 0,
             '[]'::jsonb, $4, $5
           )`,
          [randomUUID(), seed.companyId, autoPolicyId, sha256Hex('cross-rec'), seed.otherEvaluatorId],
        ),
        { code: '23503' },
      );
    });
  });

  it('enforces cognitive_strategy_profile T0/experiment/approver gates and immutable speculative_execution_run sandbox/budget invariants', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM6Core(pool);

      const expId = randomUUID();
      const runningExpId = randomUUID();
      const otherExpId = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment (
           company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash, created_by_principal_id
         ) VALUES
           ($1, $2, 'M6 Strategy Holdout', 'COMPLETED', $3, 'ds://holdout', $4, $5, $6),
           ($1, $7, 'M6 Strategy Running', 'RUNNING', $3, 'ds://running', $4, $5, $6),
           ($8, $9, 'Other Exp', 'COMPLETED', $3, 'ds://other', $4, $5, $10)`,
        [
          seed.companyId,
          expId,
          sha256Hex('proto'),
          sha256Hex('holdout'),
          sha256Hex('rubric'),
          seed.ownerId,
          runningExpId,
          seed.otherCompanyId,
          otherExpId,
          seed.otherPrincipalId,
        ],
      );

      // T0 strategy with deterministic_program_ref and ACTIVE strategy with experiment_id + approved_by_principal_id succeed
      for (const tier of COGNITIVE_TIERS) {
        const status = COGNITIVE_STRATEGY_STATUSES[COGNITIVE_TIERS.indexOf(tier) % COGNITIVE_STRATEGY_STATUSES.length]!;
        const isActive = status === 'ACTIVE';
        await expect(
          pool.query(
            `INSERT INTO opc.cognitive_strategy_profile (
               id, company_id, name, domain, tier, model_ref, deterministic_program_ref,
               rag_config_json, capabilities_json, cost_profile_json,
               verification_tier, reasoning_effort, data_residency,
               quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
             ) VALUES (
               $1, $2, $3, 'finance', $4, $5, $6,
               '{"topK":4}'::jsonb, '{"tools":true}'::jsonb, '{"inferenceMicroUsd":"1000"}'::jsonb,
               'deterministic', 'medium', 'LOCAL_ONLY',
               9200, 8800, $7, $8, $9
             )`,
            [
              randomUUID(),
              seed.companyId,
              `strat-${tier}-${status}`,
              tier,
              tier === 'T0' ? null : `model-${tier}`,
              tier === 'T0' ? 'prog://deterministic-v1' : null,
              status,
              isActive ? expId : null,
              isActive ? seed.approverId : null,
            ],
          ),
        ).resolves.toBeDefined();
      }

      // Unique (company_id, domain, name) rejects duplicate (23505), allows cross-tenant
      await expectPgError(
        pool.query(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, deterministic_program_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status
           ) VALUES (
             $1, $2, 'strat-T0-DRAFT', 'finance', 'T0', 'prog://dup',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             'deterministic', 'none', 'LOCAL_ONLY',
             9000, 9000, 'DRAFT'
           )`,
          [randomUUID(), seed.companyId],
        ),
        { code: '23505' },
      );

      // T0 without deterministic_program_ref rejected (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, model_ref, deterministic_program_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status
           ) VALUES (
             $1, $2, 'bad-t0', 'finance', 'T0', 'llm', NULL,
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             'deterministic', 'none', 'LOCAL_ONLY',
             9000, 9000, 'DRAFT'
           )`,
          [randomUUID(), seed.companyId],
        ),
        { code: '23514' },
      );

      // ACTIVE without experiment_id or approved_by_principal_id rejected (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, model_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
           ) VALUES (
             $1, $2, 'active-no-exp', 'finance', 'T2', 'm2',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             'eval', 'high', 'US',
             9000, 8000, 'ACTIVE', NULL, $3
           )`,
          [randomUUID(), seed.companyId, seed.approverId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, model_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
           ) VALUES (
             $1, $2, 'active-no-approver', 'finance', 'T2', 'm2',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             'eval', 'high', 'US',
             9000, 8000, 'ACTIVE', $3, NULL
           )`,
          [randomUUID(), seed.companyId, expId],
        ),
        { code: '23514' },
      );

      // Cross-tenant experiment_id & approved_by_principal_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, model_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
           ) VALUES (
             $1, $2, 'cross-exp', 'finance', 'T2', 'm2',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             'eval', 'high', 'US',
             9000, 8000, 'ACTIVE', $3, $4
           )`,
          [randomUUID(), seed.companyId, otherExpId, seed.approverId],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, model_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
           ) VALUES (
             $1, $2, 'cross-app', 'finance', 'T2', 'm2',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             'eval', 'high', 'US',
             9000, 8000, 'ACTIVE', $3, $4
           )`,
          [randomUUID(), seed.companyId, expId, seed.otherPrincipalId],
        ),
        { code: '23503' },
      );

      // Non-object JSONB rejected (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, model_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status
           ) VALUES (
             $1, $2, 'bad-json', 'finance', 'T1', 'm1',
             '[]'::jsonb, '{}'::jsonb, '{}'::jsonb,
             'eval', 'low', 'US',
             9000, 8000, 'DRAFT'
           )`,
          [randomUUID(), seed.companyId],
        ),
        { code: '23514' },
      );

      // ACTIVE with non-COMPLETED experiment rejected (P0001) on INSERT and UPDATE
      await expectPgError(
        pool.query(
          `INSERT INTO opc.cognitive_strategy_profile (
             id, company_id, name, domain, tier, model_ref,
             rag_config_json, capabilities_json, cost_profile_json,
             verification_tier, reasoning_effort, data_residency,
             quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
           ) VALUES (
             $1, $2, 'active-running-exp', 'finance', 'T2', 'm2',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             'eval', 'high', 'US',
             9000, 8000, 'ACTIVE', $3, $4
           )`,
          [randomUUID(), seed.companyId, runningExpId, seed.approverId],
        ),
        { code: 'P0001' },
      );

      // Lifecycle & guard_cognitive_strategy_profile_mutation tests
      const stratLifeId = randomUUID();
      await pool.query(
        `INSERT INTO opc.cognitive_strategy_profile (
           id, company_id, name, domain, tier, model_ref,
           rag_config_json, capabilities_json, cost_profile_json,
           verification_tier, reasoning_effort, data_residency,
           quality_lower_bound_bps, fit_score_bps, status
         ) VALUES (
           $1, $2, 'strat-lifecycle', 'finance', 'T2', 'm2',
           '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
           'eval', 'medium', 'US',
           8500, 8200, 'DRAFT'
         )`,
        [stratLifeId, seed.companyId],
      );

      await expectPgError(
        pool.query('DELETE FROM opc.cognitive_strategy_profile WHERE id = $1', [stratLifeId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('UPDATE opc.cognitive_strategy_profile SET company_id = $2 WHERE id = $1', [
          stratLifeId,
          seed.otherCompanyId,
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('UPDATE opc.cognitive_strategy_profile SET id = $2 WHERE id = $1', [
          stratLifeId,
          randomUUID(),
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          "UPDATE opc.cognitive_strategy_profile SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1",
          [stratLifeId],
        ),
        { code: 'P0001' },
      );
      // Forbidden DRAFT -> ACTIVE & DRAFT -> FROZEN transitions
      await expectPgError(
        pool.query(
          `UPDATE opc.cognitive_strategy_profile
           SET status = 'ACTIVE', experiment_id = $2, approved_by_principal_id = $3, version = 2
           WHERE id = $1`,
          [stratLifeId, expId, seed.approverId],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.cognitive_strategy_profile SET status = 'FROZEN', version = 2 WHERE id = $1", [
          stratLifeId,
        ]),
        { code: 'P0001' },
      );

      // DRAFT -> CANDIDATE -> ACTIVE (rejecting runningExpId first) -> FROZEN -> CANDIDATE -> RETIRED
      await expect(
        pool.query(
          "UPDATE opc.cognitive_strategy_profile SET status = 'CANDIDATE', version = 2 WHERE id = $1",
          [stratLifeId],
        ),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query('UPDATE opc.cognitive_strategy_profile SET version = 1 WHERE id = $1', [stratLifeId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.cognitive_strategy_profile
           SET status = 'ACTIVE', experiment_id = $2, approved_by_principal_id = $3, version = 3
           WHERE id = $1`,
          [stratLifeId, runningExpId, seed.approverId],
        ),
        { code: 'P0001' },
      );
      await expect(
        pool.query(
          `UPDATE opc.cognitive_strategy_profile
           SET status = 'ACTIVE', experiment_id = $2, approved_by_principal_id = $3, version = 3
           WHERE id = $1`,
          [stratLifeId, expId, seed.approverId],
        ),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query("UPDATE opc.cognitive_strategy_profile SET status = 'DRAFT', version = 4 WHERE id = $1", [
          stratLifeId,
        ]),
        { code: 'P0001' },
      );
      await expect(
        pool.query("UPDATE opc.cognitive_strategy_profile SET status = 'FROZEN', version = 4 WHERE id = $1", [
          stratLifeId,
        ]),
      ).resolves.toBeDefined();
      await expect(
        pool.query(
          "UPDATE opc.cognitive_strategy_profile SET status = 'CANDIDATE', version = 5 WHERE id = $1",
          [stratLifeId],
        ),
      ).resolves.toBeDefined();
      await expect(
        pool.query("UPDATE opc.cognitive_strategy_profile SET status = 'RETIRED', version = 6 WHERE id = $1", [
          stratLifeId,
        ]),
      ).resolves.toBeDefined();
      for (const badPostRetire of ['DRAFT', 'CANDIDATE', 'ACTIVE', 'FROZEN'] as const) {
        await expectPgError(
          pool.query('UPDATE opc.cognitive_strategy_profile SET status = $2, version = 7 WHERE id = $1', [
            stratLifeId,
            badPostRetire,
          ]),
          { code: 'P0001' },
        );
      }

      // Seed task + step for speculative_execution_run
      const taskId = randomUUID();
      const stepId = randomUUID();
      const otherTaskId = randomUUID();
      const otherStepId = randomUUID();
      await pool.query(
        `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title)
         VALUES
           ($1, $2, $3, $4, 'Speculative Task'),
           ($5, $6, $7, $8, 'Other Task')`,
        [
          seed.companyId,
          taskId,
          seed.rootOrgId,
          seed.ownerId,
          seed.otherCompanyId,
          otherTaskId,
          seed.otherOrgId,
          seed.otherPrincipalId,
        ],
      );
      await pool.query(
        `INSERT INTO opc.step (company_id, id, task_id, step_key, title)
         VALUES
           ($1, $2, $3, 's1', 'Speculative Step'),
           ($4, $5, $6, 's1', 'Other Step')`,
        [seed.companyId, stepId, taskId, seed.otherCompanyId, otherStepId, otherTaskId],
      );

      const specRunId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.speculative_execution_run (
             id, company_id, task_id, step_id, sandbox_isolated, external_side_effects_blocked,
             branch_count, winner_branch_ref, root_budget_cap_micro_usd, total_branches_cost_micro_usd,
             branches_json, recorded_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, true, true,
             2, 'branch-a', 500000, 450000,
             '[{"branchRef":"branch-a"},{"branchRef":"branch-b"}]'::jsonb, $5
           )`,
          [specRunId, seed.companyId, taskId, stepId, seed.serviceId],
        ),
      ).resolves.toBeDefined();

      // Immutability on speculative_execution_run
      await expectPgError(
        pool.query("UPDATE opc.speculative_execution_run SET winner_branch_ref = 'branch-b' WHERE id = $1", [
          specRunId,
        ]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.speculative_execution_run WHERE id = $1', [specRunId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // speculative_execution_run rejections (23514)
      const twoBranches = '[{"branchRef":"a"},{"branchRef":"b"}]';
      for (const badSpec of [
        { iso: false, blk: true, cnt: 2, win: 'b1', cap: 1000, cost: 500, br: twoBranches },
        { iso: true, blk: false, cnt: 2, win: 'b1', cap: 1000, cost: 500, br: twoBranches },
        { iso: true, blk: true, cnt: 1, win: 'b1', cap: 1000, cost: 500, br: '[{"branchRef":"a"}]' },
        { iso: true, blk: true, cnt: 2, win: 'b1', cap: 1000, cost: 1001, br: twoBranches },
        { iso: true, blk: true, cnt: 2, win: 'b1', cap: -1, cost: 0, br: twoBranches },
        { iso: true, blk: true, cnt: 2, win: ' \t ', cap: 1000, cost: 500, br: twoBranches },
        { iso: true, blk: true, cnt: 2, win: null, cap: 1000, cost: 500, br: '{}' },
        // jsonb_array_length(branches_json) <> branch_count parity rejections
        { iso: true, blk: true, cnt: 2, win: null, cap: 1000, cost: 500, br: '[]' },
        { iso: true, blk: true, cnt: 2, win: null, cap: 1000, cost: 500, br: '[{"branchRef":"a"}]' },
        {
          iso: true,
          blk: true,
          cnt: 2,
          win: null,
          cap: 1000,
          cost: 500,
          br: '[{"branchRef":"a"},{"branchRef":"b"},{"branchRef":"c"}]',
        },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.speculative_execution_run (
               id, company_id, task_id, step_id, sandbox_isolated, external_side_effects_blocked,
               branch_count, winner_branch_ref, root_budget_cap_micro_usd, total_branches_cost_micro_usd,
               branches_json, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11::jsonb, $12
             )`,
            [
              randomUUID(),
              seed.companyId,
              taskId,
              stepId,
              badSpec.iso,
              badSpec.blk,
              badSpec.cnt,
              badSpec.win,
              badSpec.cap,
              badSpec.cost,
              badSpec.br,
              seed.serviceId,
            ],
          ),
          { code: '23514' },
        );
      }

      // Cross-tenant task_id, step_id, recorded_by_principal_id rejected (23503)
      for (const [tId, sId, pId] of [
        [otherTaskId, stepId, seed.serviceId],
        [taskId, otherStepId, seed.serviceId],
        [taskId, stepId, seed.otherPrincipalId],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.speculative_execution_run (
               id, company_id, task_id, step_id, sandbox_isolated, external_side_effects_blocked,
               branch_count, winner_branch_ref, root_budget_cap_micro_usd, total_branches_cost_micro_usd,
               branches_json, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, true, true,
               2, NULL, 1000, 500,
               $5::jsonb, $6
             )`,
            [randomUUID(), seed.companyId, tId, sId, twoBranches, pId],
          ),
          { code: '23503' },
        );
      }
    });
  });

  it('enforces compute_pool observation vs capacity, compute_node_registration boot_nonce uniqueness, and compute_lease epoch/node-pool/terminal guards', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM6Core(pool);

      const poolIds: string[] = [];
      for (const placement of COMPUTE_PLACEMENTS) {
        const poolId = randomUUID();
        poolIds.push(poolId);
        const status = COMPUTE_POOL_STATUSES[COMPUTE_PLACEMENTS.indexOf(placement) % COMPUTE_POOL_STATUSES.length]!;
        await expect(
          pool.query(
            `INSERT INTO opc.compute_pool (
               id, company_id, pool_key, placement, region, data_residency_policy, isolation_level,
               vram_capacity_mb, observed_vram_mb, vram_reserved_mb,
               slot_capacity, observed_slots, slots_reserved, emergency_reserve_slots,
               max_temp_celsius, observed_temp_celsius, max_observation_age_sec, observed_at,
               capacity_evidence_ref, hw_amortization_micro_usd_per_hour, energy_micro_usd_per_hour, status
             ) VALUES (
               $1, $2, $3, $4, 'local-dc-1', 'LOCAL_ONLY', 'VM_SANDBOX',
               24576, 24576, 8192,
               8, 8, 2, 1,
               85, 62, 60, clock_timestamp(),
               'nvidia-smi://gpu0', 1200000, 150000, $5
             )`,
            [poolId, seed.companyId, `pool-${placement}`, placement, status],
          ),
        ).resolves.toBeDefined();
      }

      const poolAId = poolIds[0]!;
      const poolBId = poolIds[1]!;

      // Duplicate (company_id, pool_key) fails (23505), allowed cross-tenant
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_pool (
             id, company_id, pool_key, placement, region, data_residency_policy, isolation_level,
             vram_capacity_mb, slot_capacity, max_temp_celsius, status
           ) VALUES ($1, $2, 'pool-LOCAL_GPU', 'LOCAL_GPU', 'local', 'LOCAL_ONLY', 'CONTAINER', 1024, 1, 80, 'ONLINE')`,
          [randomUUID(), seed.companyId],
        ),
        { code: '23505' },
      );

      // observed_vram_mb & observed_slots CAN drop below reserved without truncating reserved,
      // while lowering vram_capacity_mb / slot_capacity below reserved is REJECTED (23514)
      await expect(
        pool.query(
          'UPDATE opc.compute_pool SET observed_vram_mb = 4096, observed_slots = 1 WHERE id = $1',
          [poolAId],
        ),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query('UPDATE opc.compute_pool SET vram_capacity_mb = 4096 WHERE id = $1', [poolAId]),
        { code: '23514' },
      );
      await expectPgError(
        pool.query('UPDATE opc.compute_pool SET slot_capacity = 1 WHERE id = $1', [poolAId]),
        { code: '23514' },
      );

      // compute_pool invalid bounds rejected (23514)
      for (const badPool of [
        { capV: 100, resV: 101, capS: 4, resS: 0, emS: 0, maxT: 85, obsT: 50, age: 60, hw: 0, en: 0 },
        { capV: 100, resV: 0, capS: 4, resS: 5, emS: 0, maxT: 85, obsT: 50, age: 60, hw: 0, en: 0 },
        { capV: 100, resV: 0, capS: 4, resS: 0, emS: 5, maxT: 85, obsT: 50, age: 60, hw: 0, en: 0 },
        { capV: 100, resV: 0, capS: 4, resS: 0, emS: 0, maxT: 0, obsT: 50, age: 60, hw: 0, en: 0 },
        { capV: 100, resV: 0, capS: 4, resS: 0, emS: 0, maxT: 151, obsT: 50, age: 60, hw: 0, en: 0 },
        { capV: 100, resV: 0, capS: 4, resS: 0, emS: 0, maxT: 85, obsT: -51, age: 60, hw: 0, en: 0 },
        { capV: 100, resV: 0, capS: 4, resS: 0, emS: 0, maxT: 85, obsT: 201, age: 60, hw: 0, en: 0 },
        { capV: 100, resV: 0, capS: 4, resS: 0, emS: 0, maxT: 85, obsT: 50, age: 0, hw: 0, en: 0 },
        { capV: 100, resV: 0, capS: 4, resS: 0, emS: 0, maxT: 85, obsT: 50, age: 60, hw: -1, en: 0 },
        { capV: 100, resV: 0, capS: 4, resS: 0, emS: 0, maxT: 85, obsT: 50, age: 60, hw: 0, en: -1 },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.compute_pool (
               id, company_id, pool_key, placement, region, data_residency_policy, isolation_level,
               vram_capacity_mb, vram_reserved_mb, slot_capacity, slots_reserved, emergency_reserve_slots,
               max_temp_celsius, observed_temp_celsius, max_observation_age_sec, observed_at,
               hw_amortization_micro_usd_per_hour, energy_micro_usd_per_hour, status
             ) VALUES (
               $1, $2, $3, 'LOCAL_GPU', 'local', 'LOCAL_ONLY', 'CONTAINER',
               $4, $5, $6, $7, $8,
               $9, $10, $11, clock_timestamp(),
               $12, $13, 'ONLINE'
             )`,
            [
              randomUUID(),
              seed.companyId,
              `bad-pool-${randomUUID()}`,
              badPool.capV,
              badPool.resV,
              badPool.capS,
              badPool.resS,
              badPool.emS,
              badPool.maxT,
              badPool.obsT,
              badPool.age,
              badPool.hw,
              badPool.en,
            ],
          ),
          { code: '23514' },
        );
      }

      // observed telemetry fields without observed_at rejected (23514)
      for (const [obsV, obsS, obsT] of [
        [1024, null, null],
        [null, 2, null],
        [null, null, 55],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.compute_pool (
               id, company_id, pool_key, placement, region, data_residency_policy, isolation_level,
               vram_capacity_mb, observed_vram_mb, slot_capacity, observed_slots, max_temp_celsius,
               observed_temp_celsius, observed_at, status
             ) VALUES (
               $1, $2, $3, 'LOCAL_GPU', 'local', 'LOCAL_ONLY', 'CONTAINER',
               4096, $4, 4, $5, 85,
               $6, NULL, 'ONLINE'
             )`,
            [randomUUID(), seed.companyId, `missing-obs-at-${randomUUID()}`, obsV, obsS, obsT],
          ),
          { code: '23514' },
        );
      }

      // compute_node_registration across statuses + boot_nonce uniqueness
      const nodePoolAId = randomUUID();
      const nodePoolBId = randomUUID();
      for (const status of COMPUTE_NODE_STATUSES) {
        const isFirst = status === 'ACTIVE';
        const isSecond = status === 'DRAINING';
        const nodeId = isFirst ? nodePoolAId : isSecond ? nodePoolBId : randomUUID();
        const targetPoolId = isSecond ? poolBId : poolAId;
        await expect(
          pool.query(
            `INSERT INTO opc.compute_node_registration (
               id, company_id, pool_id, service_principal_id, deployment_version,
               failure_domain, boot_nonce, active_session_ref, status
             ) VALUES (
               $1, $2, $3, $4, 'v1.2.0',
               'rack-a1', $5, $6, $7
             )`,
            [
              nodeId,
              seed.companyId,
              targetPoolId,
              seed.serviceId,
              `nonce-${status}`,
              `sess-${status}`,
              status,
            ],
          ),
        ).resolves.toBeDefined();
      }

      // Duplicate boot_nonce within company fails (23505)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_node_registration (
             id, company_id, pool_id, service_principal_id, deployment_version,
             failure_domain, boot_nonce, active_session_ref, status
           ) VALUES ($1, $2, $3, $4, 'v1.2.0', 'rack-a1', 'nonce-ACTIVE', 'sess-dup', 'ACTIVE')`,
          [randomUUID(), seed.companyId, poolAId, seed.serviceId],
        ),
        { code: '23505' },
      );

      // Cross-tenant pool_id & service_principal_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_node_registration (
             id, company_id, pool_id, service_principal_id, deployment_version,
             failure_domain, boot_nonce, active_session_ref, status
           ) VALUES ($1, $2, $3, $4, 'v1', 'rack', 'nonce-cross-1', 'sess', 'ACTIVE')`,
          [randomUUID(), seed.otherCompanyId, poolAId, seed.otherPrincipalId],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_node_registration (
             id, company_id, pool_id, service_principal_id, deployment_version,
             failure_domain, boot_nonce, active_session_ref, status
           ) VALUES ($1, $2, $3, $4, 'v1', 'rack', 'nonce-cross-2', 'sess', 'ACTIVE')`,
          [randomUUID(), seed.companyId, poolAId, seed.otherPrincipalId],
        ),
        { code: '23503' },
      );

      // guard_compute_node_registration_mutation: DELETE blocked, identity locked, FENCED -> ACTIVE blocked, version decrement blocked
      await expectPgError(
        pool.query('DELETE FROM opc.compute_node_registration WHERE id = $1', [nodePoolAId]),
        { code: 'P0001' },
      );
      for (const [sql, params] of [
        [
          'UPDATE opc.compute_node_registration SET company_id = $2 WHERE id = $1',
          [nodePoolAId, seed.otherCompanyId],
        ],
        [
          'UPDATE opc.compute_node_registration SET id = $2 WHERE id = $1',
          [nodePoolAId, randomUUID()],
        ],
        [
          'UPDATE opc.compute_node_registration SET pool_id = $2 WHERE id = $1',
          [nodePoolAId, poolBId],
        ],
        [
          'UPDATE opc.compute_node_registration SET service_principal_id = $2 WHERE id = $1',
          [nodePoolAId, seed.ownerId],
        ],
        [
          "UPDATE opc.compute_node_registration SET boot_nonce = 'tamper-nonce' WHERE id = $1",
          [nodePoolAId],
        ],
        [
          "UPDATE opc.compute_node_registration SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1",
          [nodePoolAId],
        ],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }
      await expect(
        pool.query("UPDATE opc.compute_node_registration SET status = 'FENCED', version = 2 WHERE id = $1", [
          nodePoolBId,
        ]),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query('UPDATE opc.compute_node_registration SET version = 1 WHERE id = $1', [nodePoolBId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.compute_node_registration SET status = 'ACTIVE', version = 3 WHERE id = $1", [
          nodePoolBId,
        ]),
        { code: 'P0001' },
      );

      // compute_lease: node belonging to poolB paired with poolA rejected by composite FK (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_lease (
             id, company_id, pool_id, node_id, holder_principal_id,
             vram_reserved_mb, slots_reserved, state, lease_epoch
           ) VALUES ($1, $2, $3, $4, $5, 1024, 1, 'ACTIVE', 1)`,
          [randomUUID(), seed.companyId, poolAId, nodePoolBId, seed.serviceId],
        ),
        { code: '23503' },
      );

      // Cross-tenant pool_id, holder_principal_id, task_id, step_id rejected on compute_lease (23503)
      const leaseTaskId = randomUUID();
      const leaseStepId = randomUUID();
      const otherLeaseTaskId = randomUUID();
      const otherLeaseStepId = randomUUID();
      await pool.query(
        `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title)
         VALUES
           ($1, $2, $3, $4, 'Lease Task'),
           ($5, $6, $7, $8, 'Other Lease Task')`,
        [
          seed.companyId,
          leaseTaskId,
          seed.rootOrgId,
          seed.ownerId,
          seed.otherCompanyId,
          otherLeaseTaskId,
          seed.otherOrgId,
          seed.otherPrincipalId,
        ],
      );
      await pool.query(
        `INSERT INTO opc.step (company_id, id, task_id, step_key, title)
         VALUES
           ($1, $2, $3, 'ls1', 'Lease Step'),
           ($4, $5, $6, 'ls1', 'Other Lease Step')`,
        [seed.companyId, leaseStepId, leaseTaskId, seed.otherCompanyId, otherLeaseStepId, otherLeaseTaskId],
      );

      for (const [cid, pid, hid, tid, sid] of [
        [seed.otherCompanyId, poolAId, seed.otherPrincipalId, null, null],
        [seed.companyId, poolAId, seed.otherPrincipalId, null, null],
        [seed.companyId, poolAId, seed.serviceId, otherLeaseTaskId, leaseStepId],
        [seed.companyId, poolAId, seed.serviceId, leaseTaskId, otherLeaseStepId],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.compute_lease (
               id, company_id, pool_id, node_id, holder_principal_id, task_id, step_id,
               vram_reserved_mb, slots_reserved, state, lease_epoch
             ) VALUES ($1, $2, $3, NULL, $4, $5, $6, 1024, 1, 'ACTIVE', 1)`,
            [randomUUID(), cid, pid, hid, tid, sid],
          ),
          { code: '23503' },
        );
      }

      // compute_lease CHECK rejections (23514)
      // 1. vram_reserved_mb = 0 AND slots_reserved = 0
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_lease (
             id, company_id, pool_id, node_id, holder_principal_id,
             vram_reserved_mb, slots_reserved, state, lease_epoch
           ) VALUES ($1, $2, $3, NULL, $4, 0, 0, 'ACTIVE', 1)`,
          [randomUUID(), seed.companyId, poolAId, seed.serviceId],
        ),
        { code: '23514' },
      );
      // 2. fallback_used = true without fallback_target_ref
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_lease (
             id, company_id, pool_id, node_id, holder_principal_id,
             vram_reserved_mb, slots_reserved, state, lease_epoch, fallback_used, fallback_target_ref
           ) VALUES ($1, $2, $3, NULL, $4, 0, 1, 'ACTIVE', 1, true, NULL)`,
          [randomUUID(), seed.companyId, poolAId, seed.serviceId],
        ),
        { code: '23514' },
      );
      // 3. RELEASED without released_at or release_evidence_ref
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_lease (
             id, company_id, pool_id, node_id, holder_principal_id,
             vram_reserved_mb, slots_reserved, state, lease_epoch, released_at, release_evidence_ref
           ) VALUES ($1, $2, $3, NULL, $4, 1024, 1, 'RELEASED', 1, NULL, 'ev://rel')`,
          [randomUUID(), seed.companyId, poolAId, seed.serviceId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_lease (
             id, company_id, pool_id, node_id, holder_principal_id,
             vram_reserved_mb, slots_reserved, state, lease_epoch, released_at, release_evidence_ref
           ) VALUES ($1, $2, $3, NULL, $4, 1024, 1, 'RELEASED', 1, clock_timestamp(), NULL)`,
          [randomUUID(), seed.companyId, poolAId, seed.serviceId],
        ),
        { code: '23514' },
      );
      // 4. lease_epoch < 1
      await expectPgError(
        pool.query(
          `INSERT INTO opc.compute_lease (
             id, company_id, pool_id, node_id, holder_principal_id,
             vram_reserved_mb, slots_reserved, state, lease_epoch
           ) VALUES ($1, $2, $3, NULL, $4, 1024, 1, 'ACTIVE', 0)`,
          [randomUUID(), seed.companyId, poolAId, seed.serviceId],
        ),
        { code: '23514' },
      );

      // Positive compute_lease lifecycle & guard_compute_lease_mutation tests
      const leaseReleaseId = randomUUID();
      const leaseFenceId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.compute_lease (
             id, company_id, pool_id, node_id, holder_principal_id, task_id, step_id,
             vram_reserved_mb, slots_reserved, state, lease_epoch, fallback_used, fallback_target_ref
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 4096, 1, 'ACTIVE', 2, true, 'gateway://eu-west')`,
          [leaseReleaseId, seed.companyId, poolAId, nodePoolAId, seed.serviceId, leaseTaskId, leaseStepId],
        ),
      ).resolves.toBeDefined();
      await expect(
        pool.query(
          `INSERT INTO opc.compute_lease (
             id, company_id, pool_id, node_id, holder_principal_id,
             vram_reserved_mb, slots_reserved, state, lease_epoch
           ) VALUES ($1, $2, $3, NULL, $4, 2048, 1, 'ACTIVE', 1)`,
          [leaseFenceId, seed.companyId, poolAId, seed.serviceId],
        ),
      ).resolves.toBeDefined();

      // DELETE blocked (P0001)
      await expectPgError(
        pool.query('DELETE FROM opc.compute_lease WHERE id = $1', [leaseReleaseId]),
        { code: 'P0001' },
      );

      // Locked fields cannot be modified (P0001)
      for (const [sql, params] of [
        ['UPDATE opc.compute_lease SET company_id = $2 WHERE id = $1', [leaseReleaseId, seed.otherCompanyId]],
        ['UPDATE opc.compute_lease SET id = $2 WHERE id = $1', [leaseReleaseId, randomUUID()]],
        ['UPDATE opc.compute_lease SET pool_id = $2 WHERE id = $1', [leaseReleaseId, poolBId]],
        ['UPDATE opc.compute_lease SET holder_principal_id = $2 WHERE id = $1', [leaseReleaseId, seed.ownerId]],
        ['UPDATE opc.compute_lease SET vram_reserved_mb = 2048 WHERE id = $1', [leaseReleaseId]],
        ['UPDATE opc.compute_lease SET slots_reserved = 2 WHERE id = $1', [leaseReleaseId]],
        ['UPDATE opc.compute_lease SET node_id = NULL WHERE id = $1', [leaseReleaseId]],
        ['UPDATE opc.compute_lease SET task_id = NULL WHERE id = $1', [leaseReleaseId]],
        ['UPDATE opc.compute_lease SET step_id = NULL WHERE id = $1', [leaseReleaseId]],
        ['UPDATE opc.compute_lease SET fallback_used = false WHERE id = $1', [leaseReleaseId]],
        [
          "UPDATE opc.compute_lease SET fallback_target_ref = 'gateway://tamper' WHERE id = $1",
          [leaseReleaseId],
        ],
        [
          "UPDATE opc.compute_lease SET acquired_at = '2026-01-01T00:00:00Z' WHERE id = $1",
          [leaseReleaseId],
        ],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }

      // Lowering lease_epoch blocked (P0001)
      await expectPgError(
        pool.query('UPDATE opc.compute_lease SET lease_epoch = 1 WHERE id = $1', [leaseReleaseId]),
        { code: 'P0001' },
      );

      // Valid ACTIVE -> UNKNOWN_DISCONNECTED -> RELEASED and ACTIVE -> FENCED
      await expect(
        pool.query(
          `UPDATE opc.compute_lease
           SET state = $2, lease_epoch = 3
           WHERE id = $1`,
          [leaseReleaseId, COMPUTE_LEASE_STATES[2]], // UNKNOWN_DISCONNECTED
        ),
      ).resolves.toBeDefined();
      await expect(
        pool.query(
          `UPDATE opc.compute_lease
           SET state = 'RELEASED', lease_epoch = 4, released_at = clock_timestamp(),
               release_evidence_ref = 'ev://gpu-freed', amortized_cost_micro_usd = 750000
           WHERE id = $1`,
          [leaseReleaseId],
        ),
      ).resolves.toBeDefined();
      await expect(
        pool.query("UPDATE opc.compute_lease SET state = 'FENCED', lease_epoch = 2 WHERE id = $1", [
          leaseFenceId,
        ]),
      ).resolves.toBeDefined();

      // Terminal RELEASED and FENCED leases CANNOT be resurrected or updated (P0001)
      await expectPgError(
        pool.query("UPDATE opc.compute_lease SET state = 'ACTIVE', lease_epoch = 5 WHERE id = $1", [
          leaseReleaseId,
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('UPDATE opc.compute_lease SET amortized_cost_micro_usd = 999 WHERE id = $1', [
          leaseReleaseId,
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.compute_lease SET state = 'ACTIVE', lease_epoch = 3 WHERE id = $1", [
          leaseFenceId,
        ]),
        { code: 'P0001' },
      );
    });
  });

  it('enforces training_dataset HOLDOUT prohibition, distillation_job & distillation_checkpoint SoD, composite FKs, promotion gates, and anti-fake-unlearning quarantine triggers', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM6Core(pool);

      // HOLDOUT split physically rejected at DB level (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.training_dataset (
             id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
             residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id
           ) VALUES (
             $1, $2, 'forbidden-holdout', 'HOLDOUT', 'rights:1', true, true,
             'LOCAL_ONLY', 'VERIFIED', '["mem://1"]'::jsonb, $3, now() + interval '30 days', $4
           )`,
          [randomUUID(), seed.companyId, sha256Hex('holdout-ds'), seed.ownerId],
        ),
        { code: '23514' },
      );

      // VERIFIED requires provider_tos_allows_distillation = true AND pii_cleared = true (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.training_dataset (
             id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
             residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id
           ) VALUES (
             $1, $2, 'bad-tos', 'TRAIN', 'rights:1', false, true,
             'LOCAL_ONLY', 'VERIFIED', '["mem://1"]'::jsonb, $3, now() + interval '30 days', $4
           )`,
          [randomUUID(), seed.companyId, sha256Hex('bad-tos'), seed.ownerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.training_dataset (
             id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
             residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id
           ) VALUES (
             $1, $2, 'bad-pii', 'TRAIN', 'rights:1', true, false,
             'LOCAL_ONLY', 'VERIFIED', '["mem://1"]'::jsonb, $3, now() + interval '30 days', $4
           )`,
          [randomUUID(), seed.companyId, sha256Hex('bad-pii'), seed.ownerId],
        ),
        { code: '23514' },
      );
      // Empty source_refs_json rejected (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.training_dataset (
             id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
             residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id
           ) VALUES (
             $1, $2, 'empty-sources', 'TRAIN', 'rights:1', true, true,
             'LOCAL_ONLY', 'DRAFT', '[]'::jsonb, $3, now() + interval '30 days', $4
           )`,
          [randomUUID(), seed.companyId, sha256Hex('empty-src'), seed.ownerId],
        ),
        { code: '23514' },
      );

      // Positive training_dataset insertions across TRAIN/VALIDATION & statuses
      const verifiedDatasetId = randomUUID();
      const validationDatasetId = randomUUID();
      const otherDatasetId = randomUUID();

      for (const split of TRAINING_DATASET_SPLITS) {
        const dsId = split === 'TRAIN' ? verifiedDatasetId : validationDatasetId;
        await expect(
          pool.query(
            `INSERT INTO opc.training_dataset (
               id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
               residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, 'rights:internal', true, true,
               'LOCAL_ONLY', 'VERIFIED', '["mem://trace-1"]'::jsonb, $5, now() + interval '90 days', $6
             )`,
            [dsId, seed.companyId, `ds-${split}`, split, sha256Hex(`ds-${split}`), seed.ownerId],
          ),
        ).resolves.toBeDefined();
      }
      await pool.query(
        `INSERT INTO opc.training_dataset (
           id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
           residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id
         ) VALUES (
           $1, $2, 'ds-other', 'TRAIN', 'rights:other', true, true,
           'US', 'VERIFIED', '["mem://other"]'::jsonb, $3, now() + interval '30 days', $4
         )`,
        [otherDatasetId, seed.otherCompanyId, sha256Hex('ds-other'), seed.otherPrincipalId],
      );

      // Test guard_training_dataset_mutation: DELETE blocked, immutable fields locked, DRAFT -> VERIFIED locks config, TAINTED_REVOKED cannot resurrect
      const draftDsId = randomUUID();
      await pool.query(
        `INSERT INTO opc.training_dataset (
           id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
           residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id
         ) VALUES (
           $1, $2, 'ds-draft-lifecycle', 'TRAIN', 'rights:draft', true, true,
           'LOCAL_ONLY', 'DRAFT', '["mem://draft"]'::jsonb, $3, now() + interval '30 days', $4
         )`,
        [draftDsId, seed.companyId, sha256Hex('ds-draft'), seed.ownerId],
      );
      for (const [sql, params] of [
        ['DELETE FROM opc.training_dataset WHERE id = $1', [draftDsId]],
        ['UPDATE opc.training_dataset SET company_id = $2 WHERE id = $1', [draftDsId, seed.otherCompanyId]],
        ['UPDATE opc.training_dataset SET id = $2 WHERE id = $1', [draftDsId, randomUUID()]],
        ['UPDATE opc.training_dataset SET created_by_principal_id = $2 WHERE id = $1', [draftDsId, seed.approverId]],
        ["UPDATE opc.training_dataset SET split = 'VALIDATION' WHERE id = $1", [draftDsId]],
        ['UPDATE opc.training_dataset SET source_refs_json = \'["mem://tamper"]\'::jsonb WHERE id = $1', [draftDsId]],
        ['UPDATE opc.training_dataset SET dataset_digest = $2 WHERE id = $1', [draftDsId, sha256Hex('tamper')]],
        ["UPDATE opc.training_dataset SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1", [draftDsId]],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }
      // Mutable while DRAFT, locked once leaving DRAFT
      await expect(
        pool.query("UPDATE opc.training_dataset SET name = 'ds-draft-v2', status = 'VERIFIED', version = 2 WHERE id = $1", [
          draftDsId,
        ]),
      ).resolves.toBeDefined();
      for (const [sql, params] of [
        ["UPDATE opc.training_dataset SET name = 'ds-tamper' WHERE id = $1", [draftDsId]],
        ["UPDATE opc.training_dataset SET rights_ref = 'rights:tamper' WHERE id = $1", [draftDsId]],
        ['UPDATE opc.training_dataset SET provider_tos_allows_distillation = false WHERE id = $1', [draftDsId]],
        ['UPDATE opc.training_dataset SET pii_cleared = false WHERE id = $1', [draftDsId]],
        ["UPDATE opc.training_dataset SET residency_region = 'US' WHERE id = $1", [draftDsId]],
        ["UPDATE opc.training_dataset SET expires_at = now() + interval '1 day' WHERE id = $1", [draftDsId]],
        ["UPDATE opc.training_dataset SET status = 'DRAFT', version = 3 WHERE id = $1", [draftDsId]],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }
      await expect(
        pool.query("UPDATE opc.training_dataset SET status = 'EXPIRED', version = 3 WHERE id = $1", [draftDsId]),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query("UPDATE opc.training_dataset SET status = 'VERIFIED', version = 4 WHERE id = $1", [draftDsId]),
        { code: 'P0001' },
      );

      const taintDsId = randomUUID();
      await pool.query(
        `INSERT INTO opc.training_dataset (
           id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
           residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id
         ) VALUES (
           $1, $2, 'ds-to-taint', 'TRAIN', 'rights:taint', true, true,
           'LOCAL_ONLY', $3, '["mem://taint"]'::jsonb, $4, now() + interval '30 days', $5
         )`,
        [taintDsId, seed.companyId, TRAINING_DATASET_STATUSES[1], sha256Hex('ds-taint'), seed.ownerId],
      );
      await expectPgError(
        pool.query('DELETE FROM opc.training_dataset WHERE id = $1', [taintDsId]),
        { code: 'P0001' },
      );
      await expect(
        pool.query("UPDATE opc.training_dataset SET status = 'TAINTED_REVOKED', version = 2 WHERE id = $1", [
          taintDsId,
        ]),
      ).resolves.toBeDefined();
      for (const badStatus of ['VERIFIED', 'DRAFT', 'EXPIRED'] as const) {
        await expectPgError(
          pool.query('UPDATE opc.training_dataset SET status = $2, version = 3 WHERE id = $1', [
            taintDsId,
            badStatus,
          ]),
          { code: 'P0001' },
        );
      }

      // distillation_job: DB-level SoD & positive statuses
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_job (
             id, company_id, dataset_id, teacher_model_ref, student_base_ref, baseline_comparison_ref,
             research_budget_cap_micro_usd, status, owner_principal_id, evaluator_principal_id
           ) VALUES (
             $1, $2, $3, 'teacher-v1', 'student-7b', 'skill:baseline-v1',
             5000000, 'PENDING', $4, $4
           )`,
          [randomUUID(), seed.companyId, verifiedDatasetId, seed.ownerId],
        ),
        { code: '23514' },
      );
      // research_budget_cap_micro_usd <= 0 rejected (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_job (
             id, company_id, dataset_id, teacher_model_ref, student_base_ref, baseline_comparison_ref,
             research_budget_cap_micro_usd, status, owner_principal_id, evaluator_principal_id
           ) VALUES (
             $1, $2, $3, 'teacher-v1', 'student-7b', 'skill:baseline-v1',
             0, 'PENDING', $4, $5
           )`,
          [randomUUID(), seed.companyId, verifiedDatasetId, seed.ownerId, seed.evaluatorId],
        ),
        { code: '23514' },
      );
      // Cross-tenant dataset_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_job (
             id, company_id, dataset_id, teacher_model_ref, student_base_ref, baseline_comparison_ref,
             research_budget_cap_micro_usd, status, owner_principal_id, evaluator_principal_id
           ) VALUES (
             $1, $2, $3, 'teacher-v1', 'student-7b', 'skill:baseline-v1',
             5000000, 'PENDING', $4, $5
           )`,
          [randomUUID(), seed.companyId, otherDatasetId, seed.ownerId, seed.evaluatorId],
        ),
        { code: '23503' },
      );

      const jobIds: string[] = [];
      for (const status of DISTILLATION_JOB_STATUSES) {
        const jId = randomUUID();
        jobIds.push(jId);
        await expect(
          pool.query(
            `INSERT INTO opc.distillation_job (
               id, company_id, dataset_id, teacher_model_ref, student_base_ref, baseline_comparison_ref,
               research_budget_cap_micro_usd, actual_cost_micro_usd, status, owner_principal_id, evaluator_principal_id
             ) VALUES (
               $1, $2, $3, 'teacher-v1', 'student-7b', 'skill:baseline-v1',
               10000000, 1200000, $4, $5, $6
             )`,
            [jId, seed.companyId, verifiedDatasetId, status, seed.ownerId, seed.evaluatorId],
          ),
        ).resolves.toBeDefined();
      }
      const mainJobId = jobIds[2]!; // COMPLETED
      const pendingJobId = jobIds[0]!; // PENDING
      const runningJobId = jobIds[1]!; // RUNNING
      const stoppedBudgetJobId = jobIds[3]!; // STOPPED_BUDGET
      const stoppedNoGainJobId = jobIds[4]!; // STOPPED_NO_GAIN
      const taintedAbortedJobId = jobIds[5]!; // TAINTED_ABORTED

      // guard_distillation_job_mutation tests
      await expectPgError(pool.query('DELETE FROM opc.distillation_job WHERE id = $1', [pendingJobId]), {
        code: 'P0001',
      });
      for (const [sql, params] of [
        ['UPDATE opc.distillation_job SET company_id = $2 WHERE id = $1', [pendingJobId, seed.otherCompanyId]],
        ['UPDATE opc.distillation_job SET id = $2 WHERE id = $1', [pendingJobId, randomUUID()]],
        ['UPDATE opc.distillation_job SET dataset_id = $2 WHERE id = $1', [pendingJobId, validationDatasetId]],
        ["UPDATE opc.distillation_job SET teacher_model_ref = 'tamper' WHERE id = $1", [pendingJobId]],
        ["UPDATE opc.distillation_job SET student_base_ref = 'tamper' WHERE id = $1", [pendingJobId]],
        ["UPDATE opc.distillation_job SET baseline_comparison_ref = 'tamper' WHERE id = $1", [pendingJobId]],
        ['UPDATE opc.distillation_job SET research_budget_cap_micro_usd = 1 WHERE id = $1', [pendingJobId]],
        ['UPDATE opc.distillation_job SET owner_principal_id = $2 WHERE id = $1', [pendingJobId, seed.approverId]],
        [
          'UPDATE opc.distillation_job SET evaluator_principal_id = $2 WHERE id = $1',
          [pendingJobId, seed.approverId],
        ],
        [
          "UPDATE opc.distillation_job SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1",
          [pendingJobId],
        ],
        ['UPDATE opc.distillation_job SET actual_cost_micro_usd = 1199999 WHERE id = $1', [pendingJobId]],
        ['UPDATE opc.distillation_job SET version = 0 WHERE id = $1', [pendingJobId]],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }
      // Valid transitions: PENDING -> RUNNING -> COMPLETED, and COMPLETED -> TAINTED_ABORTED
      const jobFlowId = randomUUID();
      await pool.query(
        `INSERT INTO opc.distillation_job (
           id, company_id, dataset_id, teacher_model_ref, student_base_ref, baseline_comparison_ref,
           research_budget_cap_micro_usd, actual_cost_micro_usd, status, owner_principal_id, evaluator_principal_id
         ) VALUES ($1, $2, $3, 't', 's', 'b', 5000000, 100, 'PENDING', $4, $5)`,
        [jobFlowId, seed.companyId, verifiedDatasetId, seed.ownerId, seed.evaluatorId],
      );
      await expect(
        pool.query(
          "UPDATE opc.distillation_job SET status = 'RUNNING', actual_cost_micro_usd = 500, version = 2 WHERE id = $1",
          [jobFlowId],
        ),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query("UPDATE opc.distillation_job SET status = 'PENDING', version = 3 WHERE id = $1", [jobFlowId]),
        { code: 'P0001' },
      );
      await expect(
        pool.query(
          "UPDATE opc.distillation_job SET status = 'COMPLETED', actual_cost_micro_usd = 1000, version = 3 WHERE id = $1",
          [jobFlowId],
        ),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query("UPDATE opc.distillation_job SET status = 'RUNNING', version = 4 WHERE id = $1", [jobFlowId]),
        { code: 'P0001' },
      );
      await expect(
        pool.query("UPDATE opc.distillation_job SET status = 'TAINTED_ABORTED', version = 4 WHERE id = $1", [
          jobFlowId,
        ]),
      ).resolves.toBeDefined();
      // Terminal job states cannot transition out
      for (const [termId, badNext] of [
        [runningJobId, 'PENDING'],
        [stoppedBudgetJobId, 'RUNNING'],
        [stoppedNoGainJobId, 'COMPLETED'],
        [taintedAbortedJobId, 'PENDING'],
        [jobFlowId, 'COMPLETED'],
      ] as const) {
        await expectPgError(
          pool.query('UPDATE opc.distillation_job SET status = $2, version = 10 WHERE id = $1', [
            termId,
            badNext,
          ]),
          { code: 'P0001' },
        );
      }

      // Seed capability_identity (Model + non-Model) + capability_version + evaluation_record (PASS, FAIL, owner-reviewer, service-reviewer)
      const capId = randomUUID();
      const capVerId = randomUUID();
      const skillCapId = randomUUID();
      const skillCapVerId = randomUUID();
      const evalId = randomUUID();
      const failEvalId = randomUUID();
      const ownerReviewerEvalId = randomUUID();
      const serviceReviewerEvalId = randomUUID();
      const otherCapId = randomUUID();
      const otherCapVerId = randomUUID();
      const otherEvalId = randomUUID();

      await pool.query(
        `INSERT INTO opc.capability_identity (company_id, id, slug, kind, owner_org_id, owner_principal_id)
         VALUES
           ($1, $2, 'distilled-finance-7b', 'Model', $3, $4),
           ($1, $5, 'non-model-skill', 'Skill', $3, $4),
           ($6, $7, 'other-distilled-7b', 'Model', $8, $9)`,
        [
          seed.companyId,
          capId,
          seed.rootOrgId,
          seed.ownerId,
          skillCapId,
          seed.otherCompanyId,
          otherCapId,
          seed.otherOrgId,
          seed.otherPrincipalId,
        ],
      );
      await pool.query(
        `INSERT INTO opc.capability_version (
           company_id, id, capability_id, version, kind, status, producer_principal_id, content_hash
         ) VALUES
           ($1, $2, $3, 1, 'Model', 'DRAFT', $4, $5),
           ($1, $6, $7, 1, 'Skill', 'DRAFT', $8, $9),
           ($10, $11, $12, 1, 'Model', 'DRAFT', $13, $14)`,
        [
          seed.companyId,
          capVerId,
          capId,
          seed.ownerId,
          sha256Hex('cap-v1'),
          skillCapVerId,
          skillCapId,
          seed.approverId,
          sha256Hex('skill-v1'),
          seed.otherCompanyId,
          otherCapVerId,
          otherCapId,
          seed.otherPrincipalId,
          sha256Hex('other-cap-v1'),
        ],
      );
      await pool.query(
        `INSERT INTO opc.evaluation_record (
           company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
           dataset_ref, dataset_hash, rubric_hash, verdict
         ) VALUES
           ($1, $2, $3, $4, $5, 'ds://holdout', $6, $7, 'PASS'),
           ($1, $8, $3, $4, $5, 'ds://holdout-fail', $6, $7, 'FAIL'),
           ($1, $9, $10, $11, $4, 'ds://holdout-owner-rev', $6, $7, 'PASS'),
           ($1, $12, $3, $4, $13, 'ds://holdout-svc-rev', $6, $7, 'PASS'),
           ($14, $15, $16, $17, $18, 'ds://other-holdout', $6, $7, 'PASS')`,
        [
          seed.companyId,
          evalId,
          capVerId,
          seed.ownerId,
          seed.evaluatorId,
          sha256Hex('holdout-eval'),
          sha256Hex('rubric-eval'),
          failEvalId,
          ownerReviewerEvalId,
          skillCapVerId,
          seed.approverId,
          serviceReviewerEvalId,
          seed.serviceId,
          seed.otherCompanyId,
          otherEvalId,
          otherCapVerId,
          seed.otherPrincipalId,
          seed.otherEvaluatorId,
        ],
      );

      // distillation_checkpoint SoD & anti-spoofing composite FK checks
      // 1. Self-evaluation SoD rejected (23514)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
             holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd, status
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $5, true, 500000, 'APPROVED_CANDIDATE'
           )`,
          [randomUUID(), seed.companyId, mainJobId, verifiedDatasetId, seed.ownerId, sha256Hex('ckpt-sod'), evalId],
        ),
        { code: '23514' },
      );

      // 1b. 3-domain SoD table CHECKs: approved_by_principal_id cannot equal owner_principal_id or evaluator_principal_id (23514)
      for (const badApproverId of [seed.ownerId, seed.evaluatorId]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.distillation_checkpoint (
               id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
               holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd,
               status, registered_capability_id, approved_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, true, 500000,
               'REGISTERED_MODEL', $9, $10
             )`,
            [
              randomUUID(),
              seed.companyId,
              mainJobId,
              verifiedDatasetId,
              seed.ownerId,
              sha256Hex(`ckpt-3sod-${badApproverId}`),
              evalId,
              seed.evaluatorId,
              capId,
              badApproverId,
            ],
          ),
          { code: '23514' },
        );
      }

      // 1c. Trigger cross-table verification: FAIL eval, eval reviewer = owner, eval reviewer = approver, non-Model capability (P0001)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
             holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd, status
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, true, 500000, 'APPROVED_CANDIDATE'
           )`,
          [
            randomUUID(),
            seed.companyId,
            mainJobId,
            verifiedDatasetId,
            seed.ownerId,
            sha256Hex('ckpt-fail-eval'),
            failEvalId,
            seed.evaluatorId,
          ],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
             holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd, status
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, true, 500000, 'APPROVED_CANDIDATE'
           )`,
          [
            randomUUID(),
            seed.companyId,
            mainJobId,
            verifiedDatasetId,
            seed.ownerId,
            sha256Hex('ckpt-owner-rev'),
            ownerReviewerEvalId,
            seed.evaluatorId,
          ],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
             holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd,
             status, registered_capability_id, approved_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, true, 500000,
             'REGISTERED_MODEL', $9, $10
           )`,
          [
            randomUUID(),
            seed.companyId,
            mainJobId,
            verifiedDatasetId,
            seed.ownerId,
            sha256Hex('ckpt-svc-rev'),
            serviceReviewerEvalId,
            seed.evaluatorId,
            capId,
            seed.serviceId,
          ],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
             holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd,
             status, registered_capability_id, approved_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, true, 500000,
             'REGISTERED_MODEL', $9, $10
           )`,
          [
            randomUUID(),
            seed.companyId,
            mainJobId,
            verifiedDatasetId,
            seed.ownerId,
            sha256Hex('ckpt-non-model-cap'),
            evalId,
            seed.evaluatorId,
            skillCapId,
            seed.approverId,
          ],
        ),
        { code: 'P0001' },
      );

      // 2. Spoofed dataset_id for job_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest, status
           ) VALUES (
             $1, $2, $3, $4, $5, $6, 'EVALUATING'
           )`,
          [randomUUID(), seed.companyId, mainJobId, validationDatasetId, seed.ownerId, sha256Hex('ckpt-spoof-ds')],
        ),
        { code: '23503' },
      );

      // 3. Spoofed owner_principal_id for job_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest, status
           ) VALUES (
             $1, $2, $3, $4, $5, $6, 'EVALUATING'
           )`,
          [randomUUID(), seed.companyId, mainJobId, verifiedDatasetId, seed.approverId, sha256Hex('ckpt-spoof-owner')],
        ),
        { code: '23503' },
      );

      // 4. Cross-tenant holdout_eval_id & registered_capability_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
             holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd, status
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, true, 500000, 'APPROVED_CANDIDATE'
           )`,
          [
            randomUUID(),
            seed.companyId,
            mainJobId,
            verifiedDatasetId,
            seed.ownerId,
            sha256Hex('ckpt-cross-eval'),
            otherEvalId,
            seed.evaluatorId,
          ],
        ),
        { code: '23503' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
             holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd,
             status, registered_capability_id, approved_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, true, 500000,
             'REGISTERED_MODEL', $9, $10
           )`,
          [
            randomUUID(),
            seed.companyId,
            mainJobId,
            verifiedDatasetId,
            seed.ownerId,
            sha256Hex('ckpt-cross-cap'),
            evalId,
            seed.evaluatorId,
            otherCapId,
            seed.approverId,
          ],
        ),
        { code: '23503' },
      );

      // 5. Promotion gate CHECK rejections (23514):
      //    - APPROVED_CANDIDATE missing holdout_eval_id / evaluator / holdout_non_inferior / positive gain
      //    - REGISTERED_MODEL missing registered_capability_id / approved_by_principal_id
      //    - QUARANTINED missing quarantine_reason
      for (const badCkpt of [
        { eval: null, evl: seed.evaluatorId, nonInf: true, gain: 100, st: 'APPROVED_CANDIDATE', cap: null, app: null, qr: null },
        { eval: evalId, evl: null, nonInf: true, gain: 100, st: 'APPROVED_CANDIDATE', cap: null, app: null, qr: null },
        { eval: evalId, evl: seed.evaluatorId, nonInf: false, gain: 100, st: 'APPROVED_CANDIDATE', cap: null, app: null, qr: null },
        { eval: evalId, evl: seed.evaluatorId, nonInf: true, gain: 0, st: 'APPROVED_CANDIDATE', cap: null, app: null, qr: null },
        { eval: evalId, evl: seed.evaluatorId, nonInf: true, gain: -500, st: 'APPROVED_CANDIDATE', cap: null, app: null, qr: null },
        { eval: evalId, evl: seed.evaluatorId, nonInf: true, gain: 500, st: 'REGISTERED_MODEL', cap: null, app: seed.approverId, qr: null },
        { eval: evalId, evl: seed.evaluatorId, nonInf: true, gain: 500, st: 'REGISTERED_MODEL', cap: capId, app: null, qr: null },
        { eval: null, evl: null, nonInf: false, gain: 0, st: 'QUARANTINED', cap: null, app: null, qr: null },
        { eval: null, evl: null, nonInf: false, gain: 0, st: 'QUARANTINED', cap: null, app: null, qr: ' \t ' },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.distillation_checkpoint (
               id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
               holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd,
               status, registered_capability_id, approved_by_principal_id, quarantine_reason
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12, $13, $14
             )`,
            [
              randomUUID(),
              seed.companyId,
              mainJobId,
              verifiedDatasetId,
              seed.ownerId,
              sha256Hex(`bad-ckpt-${badCkpt.st}-${badCkpt.gain}-${String(badCkpt.qr)}`),
              badCkpt.eval,
              badCkpt.evl,
              badCkpt.nonInf,
              badCkpt.gain,
              badCkpt.st,
              badCkpt.cap,
              badCkpt.app,
              badCkpt.qr,
            ],
          ),
          { code: '23514' },
        );
      }

      // Signed negative net_economic_gain_micro_usd works in EVALUATING
      const negGainCkptId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest,
             holdout_eval_id, evaluator_principal_id, holdout_non_inferior, net_economic_gain_micro_usd, status
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, true, -1250000, 'EVALUATING'
           )`,
          [
            negGainCkptId,
            seed.companyId,
            mainJobId,
            verifiedDatasetId,
            seed.ownerId,
            sha256Hex('ckpt-neg-gain'),
            evalId,
            seed.evaluatorId,
          ],
        ),
      ).resolves.toBeDefined();

      // Lifecycle: EVALUATING -> APPROVED_CANDIDATE -> REGISTERED_MODEL -> QUARANTINED -> RETIRED
      const ckptId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.distillation_checkpoint (
             id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest, status
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7
           )`,
          [
            ckptId,
            seed.companyId,
            mainJobId,
            verifiedDatasetId,
            seed.ownerId,
            sha256Hex('ckpt-main'),
            DISTILLATION_CHECKPOINT_STATUSES[0], // EVALUATING
          ],
        ),
      ).resolves.toBeDefined();

      // EVALUATING -> REGISTERED_MODEL directly without APPROVED_CANDIDATE forbidden (P0001)
      await expectPgError(
        pool.query(
          `UPDATE opc.distillation_checkpoint
           SET status = 'REGISTERED_MODEL', holdout_eval_id = $2, evaluator_principal_id = $3,
               holdout_non_inferior = true, net_economic_gain_micro_usd = 2500000,
               registered_capability_id = $4, approved_by_principal_id = $5, version = 2
           WHERE id = $1`,
          [ckptId, evalId, seed.evaluatorId, capId, seed.approverId],
        ),
        { code: 'P0001' },
      );

      await expect(
        pool.query(
          `UPDATE opc.distillation_checkpoint
           SET status = 'APPROVED_CANDIDATE', holdout_eval_id = $2, evaluator_principal_id = $3,
               holdout_non_inferior = true, net_economic_gain_micro_usd = 2500000, version = 2
           WHERE id = $1`,
          [ckptId, evalId, seed.evaluatorId],
        ),
      ).resolves.toBeDefined();

      // Once APPROVED_CANDIDATE, evaluation evidence & economics are locked, and rollback to EVALUATING is forbidden (P0001)
      for (const [sql, params] of [
        [
          'UPDATE opc.distillation_checkpoint SET holdout_eval_id = $2 WHERE id = $1',
          [ckptId, serviceReviewerEvalId],
        ],
        [
          'UPDATE opc.distillation_checkpoint SET evaluator_principal_id = $2 WHERE id = $1',
          [ckptId, seed.serviceId],
        ],
        ['UPDATE opc.distillation_checkpoint SET holdout_non_inferior = false WHERE id = $1', [ckptId]],
        ['UPDATE opc.distillation_checkpoint SET net_economic_gain_micro_usd = 9999999 WHERE id = $1', [ckptId]],
        ["UPDATE opc.distillation_checkpoint SET status = 'EVALUATING', version = 3 WHERE id = $1", [ckptId]],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }

      await expect(
        pool.query(
          `UPDATE opc.distillation_checkpoint
           SET status = 'REGISTERED_MODEL', registered_capability_id = $2,
               approved_by_principal_id = $3, version = 3
           WHERE id = $1`,
          [ckptId, capId, seed.approverId],
        ),
      ).resolves.toBeDefined();

      // Immutable artifact_digest, created_at, post-REGISTERED_MODEL capability/approver locks, and transition/version enforcement (P0001)
      for (const [sql, params] of [
        [
          'UPDATE opc.distillation_checkpoint SET artifact_digest = $2 WHERE id = $1',
          [ckptId, sha256Hex('tamper-digest')],
        ],
        [
          "UPDATE opc.distillation_checkpoint SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1",
          [ckptId],
        ],
        ['UPDATE opc.distillation_checkpoint SET registered_capability_id = $2 WHERE id = $1', [ckptId, skillCapId]],
        ['UPDATE opc.distillation_checkpoint SET approved_by_principal_id = $2 WHERE id = $1', [ckptId, seed.serviceId]],
        ["UPDATE opc.distillation_checkpoint SET status = 'APPROVED_CANDIDATE', version = 4 WHERE id = $1", [ckptId]],
        ['UPDATE opc.distillation_checkpoint SET version = 2 WHERE id = $1', [ckptId]],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }

      await expect(
        pool.query(
          `UPDATE opc.distillation_checkpoint
           SET status = 'QUARANTINED', quarantine_reason = 'upstream_source_revoked', version = 4
           WHERE id = $1`,
          [ckptId],
        ),
      ).resolves.toBeDefined();

      // Anti-fake-unlearning guard: DELETE blocked, QUARANTINED cannot resurrect to EVALUATING/APPROVED_CANDIDATE/REGISTERED_MODEL
      await expectPgError(
        pool.query('DELETE FROM opc.distillation_checkpoint WHERE id = $1', [ckptId]),
        { code: 'P0001' },
      );
      for (const resurrectStatus of ['EVALUATING', 'APPROVED_CANDIDATE', 'REGISTERED_MODEL'] as const) {
        await expectPgError(
          pool.query('UPDATE opc.distillation_checkpoint SET status = $2, version = 5 WHERE id = $1', [
            ckptId,
            resurrectStatus,
          ]),
          { code: 'P0001' },
        );
      }

      // Only QUARANTINED -> RETIRED is allowed; once RETIRED, cannot resurrect or even return to QUARANTINED
      await expect(
        pool.query("UPDATE opc.distillation_checkpoint SET status = 'RETIRED', version = 5 WHERE id = $1", [
          ckptId,
        ]),
      ).resolves.toBeDefined();

      for (const postRetireStatus of [
        'EVALUATING',
        'APPROVED_CANDIDATE',
        'REGISTERED_MODEL',
        'QUARANTINED',
      ] as const) {
        await expectPgError(
          pool.query('UPDATE opc.distillation_checkpoint SET status = $2, version = 6 WHERE id = $1', [
            ckptId,
            postRetireStatus,
          ]),
          { code: 'P0001' },
        );
      }

      // Re-running 0006 DDL against populated DB remains 100% idempotent
      const migration0006Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0006_m6_resource_optimization.sql'),
        'utf8',
      );
      await expect(pool.query(migration0006Sql)).resolves.toBeDefined();
    });
  });
});
