import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CANARY_GUARD_ACTIONS,
  CANARY_ROLLOUT_STATUSES,
  DIAGNOSIS_SEVERITIES,
  DIAGNOSIS_SIGNAL_SOURCES,
  RD_RUNTIME_STATES,
  RELEASE_DECISION_KINDS,
  SYSTEM_PROPOSAL_STATUSES,
} from '../../packages/domain/src/index.js';
import { runMigrations, withIsolatedTestDb } from '../../packages/kernel/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const EXPECTED_M7_TABLES = [
  'self_diagnosis_finding',
  'system_change_proposal',
  'build_attestation',
  'system_release_decision',
  'canary_rollout_state',
  'canary_telemetry_observation',
  'rollback_execution_log',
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

interface SeededM7Core {
  companyId: string;
  otherCompanyId: string;
  rootOrgId: string;
  otherOrgId: string;
  proposerId: string;
  implementerId: string;
  verifierServiceId: string;
  verifierHumanId: string;
  approverHumanId: string;
  agentActorId: string;
  otherPrincipalId: string;
  otherVerifierId: string;
  otherApproverId: string;
}

async function seedM7Core(pool: TestPool): Promise<SeededM7Core> {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const rootOrgId = randomUUID();
  const otherOrgId = randomUUID();
  const proposerId = randomUUID();
  const implementerId = randomUUID();
  const verifierServiceId = randomUUID();
  const verifierHumanId = randomUUID();
  const approverHumanId = randomUUID();
  const agentActorId = randomUUID();
  const otherPrincipalId = randomUUID();
  const otherVerifierId = randomUUID();
  const otherApproverId = randomUUID();

  await pool.query('INSERT INTO opc.company (id, name) VALUES ($1, $2), ($3, $4)', [
    companyId,
    'Acme M7 Corp',
    otherCompanyId,
    'Other M7 Corp',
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
       ($1, $2, $3, 'agent', 'Diagnosis Proposer Agent', 'ACTIVE', true),
       ($1, $4, $3, 'agent', 'Patch Implementer Agent', 'ACTIVE', true),
       ($1, $5, $3, 'service', 'Independent CI Verifier Service', NULL, true),
       ($1, $6, $3, 'human', 'Independent Human Verifier', NULL, true),
       ($1, $7, $3, 'human', 'Founder Release Approver', NULL, true),
       ($1, $8, $3, 'agent', 'Rogue Approver Agent', 'ACTIVE', true),
       ($9, $10, $11, 'human', 'Other Founder', NULL, true),
       ($9, $12, $11, 'service', 'Other CI Verifier', NULL, true),
       ($9, $13, $11, 'human', 'Other Human Approver', NULL, true)`,
    [
      companyId,
      proposerId,
      rootOrgId,
      implementerId,
      verifierServiceId,
      verifierHumanId,
      approverHumanId,
      agentActorId,
      otherCompanyId,
      otherPrincipalId,
      otherOrgId,
      otherVerifierId,
      otherApproverId,
    ],
  );

  return {
    companyId,
    otherCompanyId,
    rootOrgId,
    otherOrgId,
    proposerId,
    implementerId,
    verifierServiceId,
    verifierHumanId,
    approverHumanId,
    agentActorId,
    otherPrincipalId,
    otherVerifierId,
    otherApproverId,
  };
}

describe('M7 PostgreSQL Schema (0007_m7_controlled_self_rd.sql)', () => {
  it('applies 0000..0007 idempotently, creates all 7 M7 tables with company_id uuid NOT NULL, exact bigint/integer types, indexes, and zero RLS', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const rerun = await runMigrations(pool, REPO_MIGRATIONS_DIR);
      expect(rerun.applied).toEqual([]);
      expect(rerun.skipped).toContain('0000_phase0_meta.sql');
      expect(rerun.skipped).toContain('0001_m1_kernel.sql');
      expect(rerun.skipped).toContain('0006_m6_resource_optimization.sql');
      expect(rerun.skipped).toContain('0007_m7_controlled_self_rd.sql');

      const migration0007Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0007_m7_controlled_self_rd.sql'),
        'utf8',
      );
      expect(migration0007Sql).not.toMatch(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
      await expect(pool.query(migration0007Sql)).resolves.toBeDefined();

      const tableResult = await pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'opc' AND table_type = 'BASE TABLE'`,
      );
      const presentTables = new Set(tableResult.rows.map((row) => row.table_name));
      for (const expectedTable of EXPECTED_M7_TABLES) {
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
        expect(row.relrowsecurity, `opc.${row.relname} must not enable RLS in Phase 7`).toBe(false);
      }

      const bigintCheck = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'opc'
           AND (
             (table_name = 'self_diagnosis_finding' AND column_name = 'measured_cost_micro_usd')
             OR (table_name = 'system_change_proposal' AND column_name IN ('cost_cap_micro_usd', 'version'))
             OR (table_name = 'build_attestation' AND column_name IN ('rd_cost_micro_usd', 'ci_cost_micro_usd'))
             OR (table_name = 'system_release_decision' AND column_name = 'net_savings_micro_usd')
             OR (table_name = 'canary_rollout_state' AND column_name IN (
               'cumulative_cost_micro_usd', 'cost_cap_micro_usd', 'fenced_worker_epoch', 'version'
             ))
             OR (table_name = 'canary_telemetry_observation' AND column_name = 'incremental_cost_micro_usd')
             OR (table_name = 'rollback_execution_log' AND column_name = 'fenced_worker_epoch')
           )`,
      );
      expect(bigintCheck.rows).toHaveLength(12);
      for (const row of bigintCheck.rows) {
        expect(row.data_type, `opc.${row.table_name}.${row.column_name}`).toBe('bigint');
      }

      const intCheck = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'opc'
           AND (
             (table_name = 'self_diagnosis_finding' AND column_name IN ('latency_p95_ms', 'occurrence_count'))
             OR (table_name = 'system_change_proposal' AND column_name = 'traffic_cap_bps')
             OR (table_name = 'build_attestation' AND column_name IN (
               'sample_size', 'observed_passes', 'unknown_count'
             ))
             OR (table_name = 'canary_rollout_state' AND column_name IN (
               'current_traffic_bps', 'traffic_cap_bps', 'unresolved_external_effects_count'
             ))
             OR (table_name = 'canary_telemetry_observation' AND column_name IN (
               'observed_traffic_bps', 'sample_size', 'observed_passes', 'unknown_count', 'error_budget_remaining_bps'
             ))
             OR (table_name = 'rollback_execution_log' AND column_name = 'fenced_worker_count')
           )`,
      );
      expect(intCheck.rows).toHaveLength(15);
      for (const row of intCheck.rows) {
        expect(row.data_type, `opc.${row.table_name}.${row.column_name}`).toBe('integer');
      }

      const indexRes = await pool.query<{ tablename: string; indexname: string }>(
        `SELECT tablename, indexname
         FROM pg_indexes
         WHERE schemaname = 'opc'
           AND tablename = ANY($1::text[])
           AND indexname LIKE 'idx_%'`,
        [EXPECTED_M7_TABLES],
      );
      const indexedTables = new Set(indexRes.rows.map((r) => r.tablename));
      for (const expectedTable of EXPECTED_M7_TABLES) {
        expect(indexedTables.has(expectedTable), `Missing query index on opc.${expectedTable}`).toBe(true);
      }

      const partialUniqueRes = await pool.query<{ indexdef: string }>(
        `SELECT indexdef
         FROM pg_indexes
         WHERE schemaname = 'opc'
           AND tablename = 'system_change_proposal'
           AND indexname = 'uq_system_change_proposal_company_client_request_key'`,
      );
      expect(partialUniqueRes.rows).toHaveLength(1);
      expect(partialUniqueRes.rows[0]?.indexdef).toMatch(/WHERE\s*\(?rd_client_request_key IS NOT NULL\)?/i);
    });
  });

  it('enforces immutable self_diagnosis_finding and system_change_proposal checks, partial unique client_request_key, and non-resurrection transitions', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM7Core(pool);

      const findingIds: string[] = [];
      for (const source of DIAGNOSIS_SIGNAL_SOURCES) {
        const severity =
          DIAGNOSIS_SEVERITIES[DIAGNOSIS_SIGNAL_SOURCES.indexOf(source) % DIAGNOSIS_SEVERITIES.length]!;
        const fId = randomUUID();
        findingIds.push(fId);
        await expect(
          pool.query(
            `INSERT INTO opc.self_diagnosis_finding (
               id, company_id, signal_key, signal_source, severity, summary,
               evidence_refs_json, reusable_capability_checked, reusable_capability_slugs_json,
               measured_cost_micro_usd, latency_p95_ms, occurrence_count, finding_digest, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, $5, 'Detected recurring friction in routing tier',
               '["slo://window-1","trace://t-1"]'::jsonb, true, '["cap-cache-v1"]'::jsonb,
               1500000, 420, 12, $6, $7
             )`,
            [fId, seed.companyId, `sig:${source}`, source, severity, sha256Hex(`finding-${source}`), seed.verifierServiceId],
          ),
        ).resolves.toBeDefined();
      }
      const primaryFindingId = findingIds[0]!;
      const otherFindingId = randomUUID();
      await pool.query(
        `INSERT INTO opc.self_diagnosis_finding (
           id, company_id, signal_key, signal_source, severity, summary,
           evidence_refs_json, reusable_capability_checked, reusable_capability_slugs_json,
           measured_cost_micro_usd, latency_p95_ms, occurrence_count, finding_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, 'sig:other', 'SLO_BURN', 'HIGH', 'Other tenant finding',
           '["slo://other"]'::jsonb, true, '[]'::jsonb,
           1000, 100, 1, $3, $4
         )`,
        [otherFindingId, seed.otherCompanyId, sha256Hex('other-finding'), seed.otherPrincipalId],
      );

      // Immutability on self_diagnosis_finding
      await expectPgError(
        pool.query("UPDATE opc.self_diagnosis_finding SET severity = 'LOW' WHERE id = $1", [primaryFindingId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.self_diagnosis_finding WHERE id = $1', [primaryFindingId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // Cross-tenant recorded_by_principal_id rejected (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.self_diagnosis_finding (
             id, company_id, signal_key, signal_source, severity, summary,
             evidence_refs_json, reusable_capability_checked, reusable_capability_slugs_json,
             measured_cost_micro_usd, latency_p95_ms, occurrence_count, finding_digest, recorded_by_principal_id
           ) VALUES (
             $1, $2, 'sig:cross', 'SLO_BURN', 'HIGH', 'Cross principal',
             '["ev://1"]'::jsonb, true, '[]'::jsonb, 0, 0, 1, $3, $4
           )`,
          [randomUUID(), seed.companyId, sha256Hex('cross-rec'), seed.otherPrincipalId],
        ),
        { code: '23503' },
      );

      // self_diagnosis_finding CHECK rejections (23514)
      for (const bad of [
        { key: ' \t ', src: 'SLO_BURN', sev: 'HIGH', sum: 'ok', ev: '["a"]', slugs: '[]', cost: 0, lat: 0, occ: 1, dig: sha256Hex('f1') },
        { key: 'k', src: 'BAD_SRC', sev: 'HIGH', sum: 'ok', ev: '["a"]', slugs: '[]', cost: 0, lat: 0, occ: 1, dig: sha256Hex('f1') },
        { key: 'k', src: 'SLO_BURN', sev: 'URGENT', sum: 'ok', ev: '["a"]', slugs: '[]', cost: 0, lat: 0, occ: 1, dig: sha256Hex('f1') },
        { key: 'k', src: 'SLO_BURN', sev: 'HIGH', sum: ' \n ', ev: '["a"]', slugs: '[]', cost: 0, lat: 0, occ: 1, dig: sha256Hex('f1') },
        { key: 'k', src: 'SLO_BURN', sev: 'HIGH', sum: 'ok', ev: '[]', slugs: '[]', cost: 0, lat: 0, occ: 1, dig: sha256Hex('f1') },
        { key: 'k', src: 'SLO_BURN', sev: 'HIGH', sum: 'ok', ev: '{}', slugs: '[]', cost: 0, lat: 0, occ: 1, dig: sha256Hex('f1') },
        { key: 'k', src: 'SLO_BURN', sev: 'HIGH', sum: 'ok', ev: '["a"]', slugs: '{}', cost: 0, lat: 0, occ: 1, dig: sha256Hex('f1') },
        { key: 'k', src: 'SLO_BURN', sev: 'HIGH', sum: 'ok', ev: '["a"]', slugs: '[]', cost: -1, lat: 0, occ: 1, dig: sha256Hex('f1') },
        { key: 'k', src: 'SLO_BURN', sev: 'HIGH', sum: 'ok', ev: '["a"]', slugs: '[]', cost: 0, lat: -1, occ: 1, dig: sha256Hex('f1') },
        { key: 'k', src: 'SLO_BURN', sev: 'HIGH', sum: 'ok', ev: '["a"]', slugs: '[]', cost: 0, lat: 0, occ: 0, dig: sha256Hex('f1') },
        { key: 'k', src: 'SLO_BURN', sev: 'HIGH', sum: 'ok', ev: '["a"]', slugs: '[]', cost: 0, lat: 0, occ: 1, dig: 'bad-hex' },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.self_diagnosis_finding (
               id, company_id, signal_key, signal_source, severity, summary,
               evidence_refs_json, reusable_capability_checked, reusable_capability_slugs_json,
               measured_cost_micro_usd, latency_p95_ms, occurrence_count, finding_digest, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7::jsonb, true, $8::jsonb, $9, $10, $11, $12, $13
             )`,
            [
              randomUUID(),
              seed.companyId,
              bad.key,
              bad.src,
              bad.sev,
              bad.sum,
              bad.ev,
              bad.slugs,
              bad.cost,
              bad.lat,
              bad.occ,
              bad.dig,
              seed.verifierServiceId,
            ],
          ),
          { code: '23514' },
        );
      }

      // system_change_proposal: multiple NULL rd_client_request_key rows allowed; duplicate non-null fails (23505) within company, allowed cross-tenant
      const proposalAId = randomUUID();
      const proposalBId = randomUUID();
      const baseHashA = sha256Hex('baseline-v1');
      const candHashA = sha256Hex('candidate-v1');
      const diffDigestA = sha256Hex('diff-v1');
      const depHashA = sha256Hex('dep-closure-v1');

      await expect(
        pool.query(
          `INSERT INTO opc.system_change_proposal (
             id, company_id, finding_id, title, base_release, baseline_hash,
             scope_ref, mutex_group, coupled_subsystems_json, risk_level,
             evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
             cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
             proposer_principal_id, implementer_principal_id, status
           ) VALUES (
             $1, $2, $3, 'Optimize Prompt Cache', 'v1.2.0', $4,
             'packages/runtime/src/cache.ts', 'context-router', '["context","router"]'::jsonb, 'HIGH',
             '["slo://window-1"]'::jsonb, '{"p95TargetMs":200}'::jsonb, $5, true,
             5000000, 2500, '{"strategy":"revert_ref","target":"v1.2.0"}'::jsonb,
             $6, $7, $8
           )`,
          [
            proposalAId,
            seed.companyId,
            primaryFindingId,
            baseHashA,
            depHashA,
            seed.proposerId,
            seed.implementerId,
            SYSTEM_PROPOSAL_STATUSES[0], // DRAFT
          ],
        ),
      ).resolves.toBeDefined();

      await expect(
        pool.query(
          `INSERT INTO opc.system_change_proposal (
             id, company_id, finding_id, title, base_release, baseline_hash,
             scope_ref, mutex_group, coupled_subsystems_json, risk_level,
             evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
             cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
             rd_client_request_key, rd_runtime_state,
             proposer_principal_id, implementer_principal_id, status
           ) VALUES (
             $1, $2, $3, 'Second Null Request Key Allowed', 'v1.2.0', $4,
             'packages/runtime/src/other.ts', NULL, '[]'::jsonb, 'LOW',
             '["slo://window-1"]'::jsonb, '{}'::jsonb, $5, true,
             1000000, 1000, '{"strategy":"revert"}'::jsonb,
             NULL, $6,
             $7, $7, 'DRAFT'
           )`,
          [
            proposalBId,
            seed.companyId,
            primaryFindingId,
            baseHashA,
            depHashA,
            RD_RUNTIME_STATES[0], // NOT_STARTED
            seed.proposerId, // proposer === implementer allowed (Domain 1)
          ],
        ),
      ).resolves.toBeDefined();

      // Persist rd_client_request_key and test uniqueness within company + cross-tenant allowance
      await expect(
        pool.query(
          `UPDATE opc.system_change_proposal
           SET rd_client_request_key = 'req-key-1', rd_runtime_state = 'DISPATCHED', version = 2
           WHERE id = $1`,
          [proposalBId],
        ),
      ).resolves.toBeDefined();

      await expectPgError(
        pool.query(
          `INSERT INTO opc.system_change_proposal (
             id, company_id, finding_id, title, base_release, baseline_hash,
             scope_ref, coupled_subsystems_json, risk_level,
             evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
             cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
             rd_client_request_key, rd_runtime_state,
             proposer_principal_id, implementer_principal_id, status
           ) VALUES (
             $1, $2, $3, 'Duplicate Client Key', 'v1.2.0', $4,
             'packages/runtime/src/dup.ts', '[]'::jsonb, 'LOW',
             '["slo://window-1"]'::jsonb, '{}'::jsonb, $5, true,
             1000000, 1000, '{"strategy":"revert"}'::jsonb,
             'req-key-1', 'DISPATCHED',
             $6, $7, 'DRAFT'
           )`,
          [randomUUID(), seed.companyId, primaryFindingId, baseHashA, depHashA, seed.proposerId, seed.implementerId],
        ),
        { code: '23505' },
      );

      await expect(
        pool.query(
          `INSERT INTO opc.system_change_proposal (
             id, company_id, finding_id, title, base_release, baseline_hash,
             scope_ref, coupled_subsystems_json, risk_level,
             evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
             cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
             rd_client_request_key, rd_runtime_state,
             proposer_principal_id, implementer_principal_id, status
           ) VALUES (
             $1, $2, $3, 'Other Company Same Request Key Allowed', 'v1.2.0', $4,
             'packages/runtime/src/other.ts', '[]'::jsonb, 'LOW',
             '["slo://other"]'::jsonb, '{}'::jsonb, $5, true,
             1000000, 1000, '{"strategy":"revert"}'::jsonb,
             'req-key-1', 'DISPATCHED',
             $6, $6, 'DRAFT'
           )`,
          [randomUUID(), seed.otherCompanyId, otherFindingId, baseHashA, depHashA, seed.otherPrincipalId],
        ),
      ).resolves.toBeDefined();

      // Cross-tenant FKs rejected on system_change_proposal (23503)
      for (const [fId, pId, iId] of [
        [otherFindingId, seed.proposerId, seed.implementerId],
        [primaryFindingId, seed.otherPrincipalId, seed.implementerId],
        [primaryFindingId, seed.proposerId, seed.otherPrincipalId],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.system_change_proposal (
               id, company_id, finding_id, title, base_release, baseline_hash,
               scope_ref, coupled_subsystems_json, risk_level,
               evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
               cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
               proposer_principal_id, implementer_principal_id, status
             ) VALUES (
               $1, $2, $3, 'Cross FK', 'v1.2.0', $4,
               'packages/runtime/src/x.ts', '[]'::jsonb, 'LOW',
               '["ev://1"]'::jsonb, '{}'::jsonb, $5, true,
               1000000, 1000, '{}'::jsonb, $6, $7, 'DRAFT'
             )`,
            [randomUUID(), seed.companyId, fId, baseHashA, depHashA, pId, iId],
          ),
          { code: '23503' },
        );
      }

      // system_change_proposal CHECK rejections (23514)
      for (const badProp of [
        // EXPERIMENT without lineage_complete = true, candidate_hash, or diff_digest
        { st: 'EXPERIMENT', lin: false, ch: candHashA, dd: diffDigestA, rk: 'k1', rs: 'COMPLETED', cap: 100, bps: 100, ev: '["e"]' },
        { st: 'EXPERIMENT', lin: true, ch: null, dd: diffDigestA, rk: 'k2', rs: 'COMPLETED', cap: 100, bps: 100, ev: '["e"]' },
        { st: 'CANARY', lin: true, ch: candHashA, dd: null, rk: 'k3', rs: 'COMPLETED', cap: 100, bps: 100, ev: '["e"]' },
        { st: 'ACTIVE', lin: true, ch: null, dd: null, rk: 'k4', rs: 'COMPLETED', cap: 100, bps: 100, ev: '["e"]' },
        // DISPATCHED/UNKNOWN without rd_client_request_key
        { st: 'DRAFT', lin: true, ch: null, dd: null, rk: null, rs: 'DISPATCHED', cap: 100, bps: 100, ev: '["e"]' },
        { st: 'DRAFT', lin: true, ch: null, dd: null, rk: null, rs: 'UNKNOWN', cap: 100, bps: 100, ev: '["e"]' },
        // cost_cap_micro_usd <= 0 or traffic_cap_bps out of 1..10000
        { st: 'DRAFT', lin: true, ch: null, dd: null, rk: null, rs: 'NOT_STARTED', cap: 0, bps: 100, ev: '["e"]' },
        { st: 'DRAFT', lin: true, ch: null, dd: null, rk: null, rs: 'NOT_STARTED', cap: 100, bps: 0, ev: '["e"]' },
        { st: 'DRAFT', lin: true, ch: null, dd: null, rk: null, rs: 'NOT_STARTED', cap: 100, bps: 10001, ev: '["e"]' },
        // empty evidence_refs_json
        { st: 'DRAFT', lin: true, ch: null, dd: null, rk: null, rs: 'NOT_STARTED', cap: 100, bps: 100, ev: '[]' },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.system_change_proposal (
               id, company_id, finding_id, title, base_release, baseline_hash,
               candidate_hash, diff_digest, scope_ref, coupled_subsystems_json, risk_level,
               evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
               cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
               rd_client_request_key, rd_runtime_state,
               proposer_principal_id, implementer_principal_id, status
             ) VALUES (
               $1, $2, $3, 'Bad Proposal', 'v1.2.0', $4,
               $5, $6, 'packages/runtime/src/bad.ts', '[]'::jsonb, 'MEDIUM',
               $7::jsonb, '{}'::jsonb, $8, $9,
               $10, $11, '{}'::jsonb,
               $12, $13,
               $14, $15, $16
             )`,
            [
              randomUUID(),
              seed.companyId,
              primaryFindingId,
              baseHashA,
              badProp.ch,
              badProp.dd,
              badProp.ev,
              depHashA,
              badProp.lin,
              badProp.cap,
              badProp.bps,
              badProp.rk,
              badProp.rs,
              seed.proposerId,
              seed.implementerId,
              badProp.st,
            ],
          ),
          { code: '23514' },
        );
      }

      // guard_system_change_proposal_mutation tests on proposalAId
      await expectPgError(
        pool.query('DELETE FROM opc.system_change_proposal WHERE id = $1', [proposalAId]),
        { code: 'P0001' },
      );

      // Cannot modify unconditionally immutable fields
      for (const [sql, params] of [
        ['UPDATE opc.system_change_proposal SET company_id = $2 WHERE id = $1', [proposalAId, seed.otherCompanyId]],
        ['UPDATE opc.system_change_proposal SET id = $2 WHERE id = $1', [proposalAId, randomUUID()]],
        ['UPDATE opc.system_change_proposal SET finding_id = $2 WHERE id = $1', [proposalAId, findingIds[1]!]],
        ["UPDATE opc.system_change_proposal SET base_release = 'v9.9.9' WHERE id = $1", [proposalAId]],
        ['UPDATE opc.system_change_proposal SET baseline_hash = $2 WHERE id = $1', [proposalAId, sha256Hex('tamper')]],
        ["UPDATE opc.system_change_proposal SET scope_ref = 'tamper.ts' WHERE id = $1", [proposalAId]],
        ["UPDATE opc.system_change_proposal SET mutex_group = 'other-mutex' WHERE id = $1", [proposalAId]],
        ['UPDATE opc.system_change_proposal SET mutex_group = NULL WHERE id = $1', [proposalAId]],
        ["UPDATE opc.system_change_proposal SET coupled_subsystems_json = '[]'::jsonb WHERE id = $1", [proposalAId]],
        ["UPDATE opc.system_change_proposal SET evidence_refs_json = '[\"tamper\"]'::jsonb WHERE id = $1", [proposalAId]],
        ["UPDATE opc.system_change_proposal SET target_metrics_json = '{\"tamper\":1}'::jsonb WHERE id = $1", [proposalAId]],
        ["UPDATE opc.system_change_proposal SET rollback_plan_json = '{\"strategy\":\"noop\"}'::jsonb WHERE id = $1", [proposalAId]],
        ['UPDATE opc.system_change_proposal SET dependency_closure_hash = $2 WHERE id = $1', [proposalAId, sha256Hex('tamper-dep')]],
        ['UPDATE opc.system_change_proposal SET lineage_complete = false WHERE id = $1', [proposalAId]],
        ['UPDATE opc.system_change_proposal SET proposer_principal_id = $2 WHERE id = $1', [proposalAId, seed.approverHumanId]],
        ['UPDATE opc.system_change_proposal SET implementer_principal_id = $2 WHERE id = $1', [proposalAId, seed.approverHumanId]],
        ['UPDATE opc.system_change_proposal SET cost_cap_micro_usd = 99999999 WHERE id = $1', [proposalAId]],
        ['UPDATE opc.system_change_proposal SET traffic_cap_bps = 9999 WHERE id = $1', [proposalAId]],
        ["UPDATE opc.system_change_proposal SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1", [proposalAId]],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }

      // title and risk_level CAN update in DRAFT, then lock once status leaves DRAFT
      await expect(
        pool.query(
          "UPDATE opc.system_change_proposal SET title = 'Optimize Prompt Cache v2', risk_level = 'CRITICAL' WHERE id = $1",
          [proposalAId],
        ),
      ).resolves.toBeDefined();

      // Forbidden DRAFT -> EXPERIMENT / CANARY / ACTIVE
      for (const badStatus of ['EXPERIMENT', 'CANARY', 'ACTIVE'] as const) {
        await expectPgError(
          pool.query(
            `UPDATE opc.system_change_proposal
             SET status = $2, candidate_hash = $3, diff_digest = $4,
                 rd_client_request_key = 'req-bad', rd_runtime_state = 'COMPLETED', version = 2
             WHERE id = $1`,
            [proposalAId, badStatus, candHashA, diffDigestA],
          ),
          { code: 'P0001' },
        );
      }

      // Valid lifecycle: DRAFT -> REVIEW -> EXPERIMENT -> CANARY -> ACTIVE -> ROLLED_BACK
      await expect(
        pool.query(
          `UPDATE opc.system_change_proposal
           SET status = 'REVIEW', rd_client_request_key = 'req-a-1', rd_runtime_state = 'DISPATCHED', version = 2
           WHERE id = $1`,
          [proposalAId],
        ),
      ).resolves.toBeDefined();

      // Once status leaves DRAFT, title and risk_level are locked
      await expectPgError(
        pool.query("UPDATE opc.system_change_proposal SET title = 'Tamper Title' WHERE id = $1", [proposalAId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.system_change_proposal SET risk_level = 'LOW' WHERE id = $1", [proposalAId]),
        { code: 'P0001' },
      );

      // Once rd_client_request_key is set, it cannot be changed or cleared even when transitioning to UNKNOWN
      await expectPgError(
        pool.query(
          "UPDATE opc.system_change_proposal SET rd_client_request_key = 'req-a-overwrite', version = 3 WHERE id = $1",
          [proposalAId],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          "UPDATE opc.system_change_proposal SET rd_client_request_key = NULL, rd_runtime_state = 'NOT_STARTED', version = 3 WHERE id = $1",
          [proposalAId],
        ),
        { code: 'P0001' },
      );

      // Version cannot decrease
      await expectPgError(
        pool.query('UPDATE opc.system_change_proposal SET version = 1 WHERE id = $1', [proposalAId]),
        { code: 'P0001' },
      );

      // REVIEW -> EXPERIMENT sets candidate_hash & diff_digest, locking them thereafter
      await expect(
        pool.query(
          `UPDATE opc.system_change_proposal
           SET status = 'EXPERIMENT', candidate_hash = $2, diff_digest = $3,
               rd_runtime_state = 'COMPLETED', version = 3
           WHERE id = $1`,
          [proposalAId, candHashA, diffDigestA],
        ),
      ).resolves.toBeDefined();

      // COMPLETED rd_runtime_state cannot reset to any other state
      for (const badState of ['NOT_STARTED', 'DISPATCHED', 'UNKNOWN', 'CANCEL_REQUESTED', 'FAILED'] as const) {
        await expectPgError(
          pool.query('UPDATE opc.system_change_proposal SET rd_runtime_state = $2, version = 4 WHERE id = $1', [
            proposalAId,
            badState,
          ]),
          { code: 'P0001' },
        );
      }

      // Independent candidate_hash & diff_digest locking + rd_runtime_state transition matrix (NOT_STARTED -> DISPATCHED -> CANCEL_REQUESTED -> UNKNOWN -> FAILED)
      const runtimeFlowId = randomUUID();
      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash,
           scope_ref, coupled_subsystems_json, risk_level,
           evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES (
           $1, $2, $3, 'Runtime State Machine Proposal', 'v1.2.0', $4,
           'packages/runtime/src/rt.ts', '[]'::jsonb, 'LOW',
           '["ev://1"]'::jsonb, '{}'::jsonb, $5, true,
           1000000, 1000, '{}'::jsonb, $6, $7, 'DRAFT'
         )`,
        [runtimeFlowId, seed.companyId, primaryFindingId, baseHashA, depHashA, seed.proposerId, seed.implementerId],
      );
      // Setting diff_digest alone locks diff_digest independently before candidate_hash is set
      await expect(
        pool.query('UPDATE opc.system_change_proposal SET diff_digest = $2 WHERE id = $1', [
          runtimeFlowId,
          diffDigestA,
        ]),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query('UPDATE opc.system_change_proposal SET diff_digest = $2 WHERE id = $1', [
          runtimeFlowId,
          sha256Hex('diff-overwrite'),
        ]),
        { code: 'P0001' },
      );
      // NOT_STARTED -> UNKNOWN directly forbidden
      await expectPgError(
        pool.query(
          "UPDATE opc.system_change_proposal SET rd_client_request_key = 'req-rt-1', rd_runtime_state = 'UNKNOWN' WHERE id = $1",
          [runtimeFlowId],
        ),
        { code: 'P0001' },
      );
      await expect(
        pool.query(
          "UPDATE opc.system_change_proposal SET rd_client_request_key = 'req-rt-1', rd_runtime_state = 'DISPATCHED' WHERE id = $1",
          [runtimeFlowId],
        ),
      ).resolves.toBeDefined();
      // DISPATCHED -> NOT_STARTED forbidden
      await expectPgError(
        pool.query("UPDATE opc.system_change_proposal SET rd_runtime_state = 'NOT_STARTED' WHERE id = $1", [
          runtimeFlowId,
        ]),
        { code: 'P0001' },
      );
      await expect(
        pool.query("UPDATE opc.system_change_proposal SET rd_runtime_state = 'CANCEL_REQUESTED' WHERE id = $1", [
          runtimeFlowId,
        ]),
      ).resolves.toBeDefined();
      for (const badFromCancel of ['NOT_STARTED', 'DISPATCHED'] as const) {
        await expectPgError(
          pool.query('UPDATE opc.system_change_proposal SET rd_runtime_state = $2 WHERE id = $1', [
            runtimeFlowId,
            badFromCancel,
          ]),
          { code: 'P0001' },
        );
      }
      await expect(
        pool.query("UPDATE opc.system_change_proposal SET rd_runtime_state = 'UNKNOWN' WHERE id = $1", [
          runtimeFlowId,
        ]),
      ).resolves.toBeDefined();
      // UNKNOWN can ONLY stay UNKNOWN or transition to FAILED (never reset!)
      for (const badFromUnknown of ['NOT_STARTED', 'DISPATCHED', 'COMPLETED', 'CANCEL_REQUESTED'] as const) {
        await expectPgError(
          pool.query('UPDATE opc.system_change_proposal SET rd_runtime_state = $2 WHERE id = $1', [
            runtimeFlowId,
            badFromUnknown,
          ]),
          { code: 'P0001' },
        );
      }
      await expect(
        pool.query("UPDATE opc.system_change_proposal SET rd_runtime_state = 'FAILED' WHERE id = $1", [
          runtimeFlowId,
        ]),
      ).resolves.toBeDefined();
      for (const badFromFailed of ['NOT_STARTED', 'DISPATCHED', 'COMPLETED', 'UNKNOWN', 'CANCEL_REQUESTED'] as const) {
        await expectPgError(
          pool.query('UPDATE opc.system_change_proposal SET rd_runtime_state = $2 WHERE id = $1', [
            runtimeFlowId,
            badFromFailed,
          ]),
          { code: 'P0001' },
        );
      }

      await expectPgError(
        pool.query('UPDATE opc.system_change_proposal SET candidate_hash = $2 WHERE id = $1', [
          proposalAId,
          sha256Hex('tamper-cand'),
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('UPDATE opc.system_change_proposal SET diff_digest = $2 WHERE id = $1', [
          proposalAId,
          sha256Hex('tamper-diff'),
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.system_change_proposal SET status = 'REVIEW', version = 4 WHERE id = $1", [
          proposalAId,
        ]),
        { code: 'P0001' },
      );

      await expect(
        pool.query("UPDATE opc.system_change_proposal SET status = 'CANARY', version = 4 WHERE id = $1", [
          proposalAId,
        ]),
      ).resolves.toBeDefined();
      await expect(
        pool.query("UPDATE opc.system_change_proposal SET status = 'ACTIVE', version = 5 WHERE id = $1", [
          proposalAId,
        ]),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query("UPDATE opc.system_change_proposal SET status = 'REJECTED', version = 6 WHERE id = $1", [
          proposalAId,
        ]),
        { code: 'P0001' },
      );
      await expect(
        pool.query("UPDATE opc.system_change_proposal SET status = 'ROLLED_BACK', version = 6 WHERE id = $1", [
          proposalAId,
        ]),
      ).resolves.toBeDefined();

      // Terminal states REJECTED, QUARANTINED, ROLLED_BACK reject ALL updates (strict non-resurrection!)
      await expectPgError(
        pool.query("UPDATE opc.system_change_proposal SET status = 'ROLLED_BACK', version = 7 WHERE id = $1", [
          proposalAId,
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.system_change_proposal SET status = 'ACTIVE', version = 7 WHERE id = $1", [
          proposalAId,
        ]),
        { code: 'P0001' },
      );

      // Also verify REJECTED and QUARANTINED terminal non-resurrection
      await expect(
        pool.query("UPDATE opc.system_change_proposal SET status = 'QUARANTINED', version = 3 WHERE id = $1", [
          proposalBId,
        ]),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query("UPDATE opc.system_change_proposal SET title = 'Resurrect Attempt', version = 4 WHERE id = $1", [
          proposalBId,
        ]),
        { code: 'P0001' },
      );

      const proposalRejectedId = randomUUID();
      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash,
           scope_ref, coupled_subsystems_json, risk_level,
           evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES (
           $1, $2, $3, 'Rejected Proposal', 'v1.2.0', $4,
           'packages/runtime/src/rej.ts', '[]'::jsonb, 'LOW',
           '["ev://1"]'::jsonb, '{}'::jsonb, $5, true,
           1000000, 1000, '{}'::jsonb, $6, $7, 'REJECTED'
         )`,
        [
          proposalRejectedId,
          seed.companyId,
          primaryFindingId,
          baseHashA,
          depHashA,
          seed.proposerId,
          seed.implementerId,
        ],
      );
      await expectPgError(
        pool.query("UPDATE opc.system_change_proposal SET status = 'DRAFT', version = 2 WHERE id = $1", [
          proposalRejectedId,
        ]),
        { code: 'P0001' },
      );
    });
  });

  it('enforces build_attestation sandbox/sample-conservation/SoD invariants and system_release_decision 3-domain SoD, human-approver, PASS-attestation, R-05, and non-masked 23503 FKs', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM7Core(pool);

      const findingId = randomUUID();
      const otherFindingId = randomUUID();
      await pool.query(
        `INSERT INTO opc.self_diagnosis_finding (
           id, company_id, signal_key, signal_source, severity, summary,
           evidence_refs_json, reusable_capability_checked, reusable_capability_slugs_json,
           measured_cost_micro_usd, latency_p95_ms, occurrence_count, finding_digest, recorded_by_principal_id
         ) VALUES
           ($1, $2, 'sig:main', 'SLO_BURN', 'CRITICAL', 'Main finding', '["ev://1"]'::jsonb, true, '[]'::jsonb, 100000, 300, 5, $3, $4),
           ($5, $6, 'sig:other', 'SLO_BURN', 'HIGH', 'Other finding', '["ev://2"]'::jsonb, true, '[]'::jsonb, 100000, 300, 5, $7, $8)`,
        [
          findingId,
          seed.companyId,
          sha256Hex('f-main'),
          seed.verifierServiceId,
          otherFindingId,
          seed.otherCompanyId,
          sha256Hex('f-other'),
          seed.otherPrincipalId,
        ],
      );

      const proposalId = randomUUID();
      const otherProposalId = randomUUID();
      const baselineHash = sha256Hex('base-release-1');
      const candidateHash = sha256Hex('cand-release-1');
      const scopeRef = 'packages/runtime/src/router.ts';
      const sourceDigest = sha256Hex('src-1');
      const diffDigest = sha256Hex('diff-1');
      const lockDigest = sha256Hex('lock-1');
      const depDigest = sha256Hex('dep-1');

      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash,
           candidate_hash, diff_digest, scope_ref, mutex_group, coupled_subsystems_json, risk_level,
           evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           rd_client_request_key, rd_runtime_state,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES
           ($1, $2, $3, 'Main Proposal', 'v1.0.0', $4, $5, $6, $7, 'routing-compute', '["routing","compute"]'::jsonb, 'HIGH',
            '["ev://1"]'::jsonb, '{"costReductionMicroUsd":"500000"}'::jsonb, $8, true,
            2000000, 2000, '{"strategy":"revert"}'::jsonb,
            'req-main-1', 'COMPLETED', $9, $10, 'EXPERIMENT'),
           ($11, $12, $13, 'Other Proposal', 'v1.0.0', $4, $5, $6, $7, NULL, '[]'::jsonb, 'LOW',
            '["ev://2"]'::jsonb, '{}'::jsonb, $8, true,
            2000000, 2000, '{"strategy":"revert"}'::jsonb,
            'req-other-1', 'COMPLETED', $14, $14, 'EXPERIMENT')`,
        [
          proposalId,
          seed.companyId,
          findingId,
          baselineHash,
          candidateHash,
          diffDigest,
          scopeRef,
          depDigest,
          seed.proposerId,
          seed.implementerId,
          otherProposalId,
          seed.otherCompanyId,
          otherFindingId,
          seed.otherPrincipalId,
        ],
      );

      // Positive build_attestation rows: PASS, FAIL, UNKNOWN
      const passAttestationId = randomUUID();
      const failAttestationId = randomUUID();
      const unknownAttestationId = randomUUID();
      const otherAttestationId = randomUUID();

      await expect(
        pool.query(
          `INSERT INTO opc.build_attestation (
             id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
             source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
             network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
             proposer_principal_id, implementer_principal_id, verifier_principal_id,
             sample_size, observed_passes, unknown_count, verdict,
             rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
           ) VALUES
             ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'sha256:img-1', 'none', false, true, '{"violations":0}'::jsonb, $10, $11, $12, 20, 19, 1, 'PASS', 120000, 30000, $13),
             ($14, $2, $3, $4, $5, $6, $7, $8, $9, 'sha256:img-1', 'none', false, true, '{"violations":0}'::jsonb, $10, $11, $12, 20, 10, 0, 'FAIL', 120000, 30000, $15),
             ($16, $2, $3, $4, $5, $6, $7, $8, $9, 'sha256:img-1', 'none', false, true, '{"violations":0}'::jsonb, $10, $11, $12, 20, 0, 20, 'UNKNOWN', 120000, 30000, $17),
             ($18, $19, $20, $4, $5, $6, $7, $8, $9, 'sha256:img-1', 'none', false, true, '{"violations":0}'::jsonb, $21, $21, $22, 10, 10, 0, 'PASS', 50000, 10000, $23)`,
          [
            passAttestationId,
            seed.companyId,
            proposalId,
            baselineHash,
            candidateHash,
            scopeRef,
            sourceDigest,
            diffDigest,
            lockDigest,
            seed.proposerId,
            seed.implementerId,
            seed.verifierServiceId,
            sha256Hex('att-pass'),
            failAttestationId,
            sha256Hex('att-fail'),
            unknownAttestationId,
            sha256Hex('att-unk'),
            otherAttestationId,
            seed.otherCompanyId,
            otherProposalId,
            seed.otherPrincipalId,
            seed.otherVerifierId,
            sha256Hex('att-other'),
          ],
        ),
      ).resolves.toBeDefined();

      // Immutability on build_attestation
      await expectPgError(
        pool.query("UPDATE opc.build_attestation SET verdict = 'FAIL' WHERE id = $1", [passAttestationId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.build_attestation WHERE id = $1', [passAttestationId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // build_attestation CHECK rejections (23514)
      const nonAgentSodPropId = randomUUID();
      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash,
           candidate_hash, diff_digest, scope_ref, coupled_subsystems_json, risk_level,
           evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           rd_client_request_key, rd_runtime_state,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES (
           $1, $2, $3, 'Non-Agent SoD Proposal', 'v1.0.0', $4, $5, $6, $7, '[]'::jsonb, 'LOW',
           '["ev://1"]'::jsonb, '{}'::jsonb, $8, true, 1000000, 1000, '{}'::jsonb,
           'req-non-agent-sod', 'COMPLETED', $9, $10, 'EXPERIMENT'
         )`,
        [
          nonAgentSodPropId,
          seed.companyId,
          findingId,
          baselineHash,
          candidateHash,
          diffDigest,
          scopeRef,
          depDigest,
          seed.verifierServiceId,
          seed.verifierHumanId,
        ],
      );

      for (const badAtt of [
        // network_mode must be 'none'
        { pid: proposalId, p: seed.proposerId, i: seed.implementerId, net: 'bridge', creds: false, fw: true, ast: '{}', ver: seed.verifierServiceId, n: 10, k: 10, u: 0, v: 'PASS' },
        // prod_creds_present must be false
        { pid: proposalId, p: seed.proposerId, i: seed.implementerId, net: 'none', creds: true, fw: true, ast: '{}', ver: seed.verifierServiceId, n: 10, k: 10, u: 0, v: 'PASS' },
        // VerifyStep SoD: verifier cannot be proposer or implementer (tested with non-agent principals so CHECK 23514 triggers directly)
        { pid: nonAgentSodPropId, p: seed.verifierServiceId, i: seed.verifierHumanId, net: 'none', creds: false, fw: true, ast: '{}', ver: seed.verifierServiceId, n: 10, k: 10, u: 0, v: 'PASS' },
        { pid: nonAgentSodPropId, p: seed.verifierServiceId, i: seed.verifierHumanId, net: 'none', creds: false, fw: true, ast: '{}', ver: seed.verifierHumanId, n: 10, k: 10, u: 0, v: 'PASS' },
        // Closed sample conservation: unknown_count <= sample_size AND observed_passes <= sample_size - unknown_count
        { pid: proposalId, p: seed.proposerId, i: seed.implementerId, net: 'none', creds: false, fw: true, ast: '{}', ver: seed.verifierServiceId, n: 10, k: 0, u: 11, v: 'FAIL' },
        { pid: proposalId, p: seed.proposerId, i: seed.implementerId, net: 'none', creds: false, fw: true, ast: '{}', ver: seed.verifierServiceId, n: 10, k: 9, u: 2, v: 'PASS' },
        // PASS requires firewall_passed = true AND sample_size > 0 AND observed_passes > 0
        { pid: proposalId, p: seed.proposerId, i: seed.implementerId, net: 'none', creds: false, fw: false, ast: '{}', ver: seed.verifierServiceId, n: 10, k: 10, u: 0, v: 'PASS' },
        { pid: proposalId, p: seed.proposerId, i: seed.implementerId, net: 'none', creds: false, fw: true, ast: '{}', ver: seed.verifierServiceId, n: 0, k: 0, u: 0, v: 'PASS' },
        { pid: proposalId, p: seed.proposerId, i: seed.implementerId, net: 'none', creds: false, fw: true, ast: '{}', ver: seed.verifierServiceId, n: 10, k: 0, u: 0, v: 'PASS' },
        // Non-object ast_blast_radius_json
        { pid: proposalId, p: seed.proposerId, i: seed.implementerId, net: 'none', creds: false, fw: true, ast: '[]', ver: seed.verifierServiceId, n: 10, k: 10, u: 0, v: 'PASS' },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.build_attestation (
               id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
               source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
               network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
               proposer_principal_id, implementer_principal_id, verifier_principal_id,
               sample_size, observed_passes, unknown_count, verdict,
               rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, 'sha256:img-1',
               $10, $11, $12, $13::jsonb,
               $14, $15, $16,
               $17, $18, $19, $20,
               1000, 1000, $21
             )`,
            [
              randomUUID(),
              seed.companyId,
              badAtt.pid,
              baselineHash,
              candidateHash,
              scopeRef,
              sourceDigest,
              diffDigest,
              lockDigest,
              badAtt.net,
              badAtt.creds,
              badAtt.fw,
              badAtt.ast,
              badAtt.p,
              badAtt.i,
              badAtt.ver,
              badAtt.n,
              badAtt.k,
              badAtt.u,
              badAtt.v,
              sha256Hex('bad-att'),
            ],
          ),
          { code: '23514' },
        );
      }

      // guard_build_attestation_insert trigger checks (P0001):
      // 1. agent verifier rejected (while cross-tenant verifier remains 23503)
      // 2. mismatched candidate_hash or diff_digest vs proposal rejected
      // 3. proposal with NULL candidate_hash / diff_digest rejected
      // 4. PASS verdict against terminal proposal rejected (FAIL allowed)
      const draftNullHashPropId = randomUUID();
      const rejectedPropId = randomUUID();
      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash,
           candidate_hash, diff_digest, scope_ref, coupled_subsystems_json, risk_level,
           evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           rd_client_request_key, rd_runtime_state,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES
           ($1, $2, $3, 'Null Cand Proposal', 'v1.0.0', $4, NULL, NULL, $5, '[]'::jsonb, 'LOW',
            '["ev://1"]'::jsonb, '{}'::jsonb, $6, true, 1000000, 1000, '{}'::jsonb,
            NULL, 'NOT_STARTED', $7, $8, 'DRAFT'),
           ($9, $2, $3, 'Terminal Proposal', 'v1.0.0', $4, $10, $11, $5, '[]'::jsonb, 'LOW',
            '["ev://1"]'::jsonb, '{}'::jsonb, $6, true, 1000000, 1000, '{}'::jsonb,
            'req-term-1', 'FAILED', $7, $8, 'REJECTED')`,
        [
          draftNullHashPropId,
          seed.companyId,
          findingId,
          baselineHash,
          scopeRef,
          depDigest,
          seed.proposerId,
          seed.implementerId,
          rejectedPropId,
          candidateHash,
          diffDigest,
        ],
      );

      for (const badTrigAtt of [
        { pid: proposalId, cHash: candidateHash, dDig: diffDigest, ver: seed.agentActorId, verdict: 'PASS' },
        { pid: proposalId, cHash: sha256Hex('mismatch-cand'), dDig: diffDigest, ver: seed.verifierServiceId, verdict: 'PASS' },
        { pid: proposalId, cHash: candidateHash, dDig: sha256Hex('mismatch-diff'), ver: seed.verifierServiceId, verdict: 'PASS' },
        { pid: draftNullHashPropId, cHash: candidateHash, dDig: diffDigest, ver: seed.verifierServiceId, verdict: 'FAIL' },
        { pid: rejectedPropId, cHash: candidateHash, dDig: diffDigest, ver: seed.verifierServiceId, verdict: 'PASS' },
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.build_attestation (
               id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
               source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
               network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
               proposer_principal_id, implementer_principal_id, verifier_principal_id,
               sample_size, observed_passes, unknown_count, verdict,
               rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, 'sha256:img-1',
               'none', false, true, '{}'::jsonb,
               $10, $11, $12,
               10, 10, 0, $13,
               1000, 1000, $14
             )`,
            [
              randomUUID(),
              seed.companyId,
              badTrigAtt.pid,
              baselineHash,
              badTrigAtt.cHash,
              scopeRef,
              sourceDigest,
              badTrigAtt.dDig,
              lockDigest,
              seed.proposerId,
              seed.implementerId,
              badTrigAtt.ver,
              badTrigAtt.verdict,
              sha256Hex('bad-trig-att'),
            ],
          ),
          { code: 'P0001' },
        );
      }

      // FAIL attestation against terminal proposal IS allowed
      const terminalFailAttId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.build_attestation (
             id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
             source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
             network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
             proposer_principal_id, implementer_principal_id, verifier_principal_id,
             sample_size, observed_passes, unknown_count, verdict,
             rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, 'sha256:img-1',
             'none', false, true, '{}'::jsonb,
             $10, $11, $12,
             10, 2, 0, 'FAIL',
             1000, 1000, $13
           )`,
          [
            terminalFailAttId,
            seed.companyId,
            rejectedPropId,
            baselineHash,
            candidateHash,
            scopeRef,
            sourceDigest,
            diffDigest,
            lockDigest,
            seed.proposerId,
            seed.implementerId,
            seed.verifierServiceId,
            sha256Hex('term-fail-att'),
          ],
        ),
      ).resolves.toBeDefined();

      // build_attestation anti-spoofing & cross-tenant composite FKs (23503)
      for (const [cid, pid, bHash, scRef, pId, iId, vId] of [
        [seed.companyId, proposalId, sha256Hex('wrong-base'), scopeRef, seed.proposerId, seed.implementerId, seed.verifierServiceId],
        [seed.companyId, proposalId, baselineHash, 'wrong/scope.ts', seed.proposerId, seed.implementerId, seed.verifierServiceId],
        [seed.companyId, proposalId, baselineHash, scopeRef, seed.approverHumanId, seed.implementerId, seed.verifierServiceId],
        [seed.companyId, proposalId, baselineHash, scopeRef, seed.proposerId, seed.approverHumanId, seed.verifierServiceId],
        [seed.companyId, otherProposalId, baselineHash, scopeRef, seed.proposerId, seed.implementerId, seed.verifierServiceId],
        [seed.companyId, proposalId, baselineHash, scopeRef, seed.proposerId, seed.implementerId, seed.otherVerifierId],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.build_attestation (
               id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
               source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
               network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
               proposer_principal_id, implementer_principal_id, verifier_principal_id,
               sample_size, observed_passes, unknown_count, verdict,
               rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, 'sha256:img-1',
               'none', false, true, '{}'::jsonb,
               $10, $11, $12,
               10, 10, 0, 'PASS',
               1000, 1000, $13
             )`,
            [
              randomUUID(),
              cid,
              pid,
              bHash,
              candidateHash,
              scRef,
              sourceDigest,
              diffDigest,
              lockDigest,
              pId,
              iId,
              vId,
              sha256Hex('spoof-att'),
            ],
          ),
          { code: '23503' },
        );
      }

      // Positive system_release_decision insertions across CANARY, PROMOTE, REJECT (negative savings), REVOKE
      const canaryDecisionId = randomUUID();
      const promoteDecisionId = randomUUID();
      const rejectDecisionId = randomUUID();
      const revokeDecisionId = randomUUID();

      await expect(
        pool.query(
          `INSERT INTO opc.system_release_decision (
             id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
             decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
             rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd, expires_at, decision_digest
           ) VALUES
             ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
              '{"initialTrafficBps":500}'::jsonb, '{"baselineMicroUsd":"2000000","candidateMicroUsd":"1400000"}'::jsonb, 600000,
              clock_timestamp() + interval '7 days', $13),
             ($14, $2, $3, $4, $5, $6, $7, $15, $9, $10, $11, $12,
              '{"targetTrafficBps":10000}'::jsonb, '{"baselineMicroUsd":"2000000","candidateMicroUsd":"1400000"}'::jsonb, 600000,
              clock_timestamp() + interval '7 days', $16),
             ($17, $2, $3, $18, $5, $6, $7, $19, $9, $10, $11, $12,
              '{}'::jsonb, '{"baselineMicroUsd":"1000000","candidateMicroUsd":"1500000"}'::jsonb, -500000,
              clock_timestamp() + interval '7 days', $20),
             ($21, $2, $3, $4, $5, $6, $7, $22, $9, $10, $11, $12,
              '{}'::jsonb, '{}'::jsonb, 0,
              clock_timestamp() + interval '7 days', $23)`,
          [
            canaryDecisionId,
            seed.companyId,
            proposalId,
            passAttestationId,
            baselineHash,
            candidateHash,
            scopeRef,
            RELEASE_DECISION_KINDS[1], // CANARY
            seed.proposerId,
            seed.implementerId,
            seed.verifierServiceId,
            seed.approverHumanId,
            sha256Hex('dec-canary'),
            promoteDecisionId,
            RELEASE_DECISION_KINDS[2], // PROMOTE
            sha256Hex('dec-promote'),
            rejectDecisionId,
            failAttestationId,
            RELEASE_DECISION_KINDS[0], // REJECT
            sha256Hex('dec-reject'),
            revokeDecisionId,
            RELEASE_DECISION_KINDS[3], // REVOKE
            sha256Hex('dec-revoke'),
          ],
        ),
      ).resolves.toBeDefined();

      // Immutability on system_release_decision
      await expectPgError(
        pool.query("UPDATE opc.system_release_decision SET decision = 'REJECT' WHERE id = $1", [canaryDecisionId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.system_release_decision WHERE id = $1', [canaryDecisionId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // system_release_decision 3-domain SoD, R-05 net_savings_micro_usd > 0, and expires_at CHECKs (23514)
      const humanProposerId = randomUUID();
      const humanImplementerId = randomUUID();
      await pool.query(
        `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle, active)
         VALUES
           ($1, $2, $3, 'human', 'Human Proposer', NULL, true),
           ($1, $4, $3, 'human', 'Human Implementer', NULL, true)`,
        [seed.companyId, humanProposerId, seed.rootOrgId, humanImplementerId],
      );

      const humanProposalId = randomUUID();
      const humanAttestationId = randomUUID();
      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash,
           candidate_hash, diff_digest, scope_ref, coupled_subsystems_json, risk_level,
           evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           rd_client_request_key, rd_runtime_state,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES (
           $1, $2, $3, 'Human SoD Proposal', 'v1.0.0', $4, $5, $6, $7, '[]'::jsonb, 'LOW',
           '["ev://1"]'::jsonb, '{}'::jsonb, $8, true,
           1000000, 1000, '{}'::jsonb,
           'req-human-sod', 'COMPLETED', $9, $10, 'EXPERIMENT'
         )`,
        [
          humanProposalId,
          seed.companyId,
          findingId,
          baselineHash,
          candidateHash,
          diffDigest,
          scopeRef,
          depDigest,
          humanProposerId,
          humanImplementerId,
        ],
      );
      await pool.query(
        `INSERT INTO opc.build_attestation (
           id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
           source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
           network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
           proposer_principal_id, implementer_principal_id, verifier_principal_id,
           sample_size, observed_passes, unknown_count, verdict,
           rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, 'sha256:img-1', 'none', false, true, '{}'::jsonb,
           $10, $11, $12, 10, 10, 0, 'PASS', 1000, 1000, $13
         )`,
        [
          humanAttestationId,
          seed.companyId,
          humanProposalId,
          baselineHash,
          candidateHash,
          scopeRef,
          sourceDigest,
          diffDigest,
          lockDigest,
          humanProposerId,
          humanImplementerId,
          seed.verifierHumanId,
          sha256Hex('att-human-sod'),
        ],
      );

      for (const badDec of [
        // 3-domain SoD CHECKs via human principals (passes human trigger, hits CHECK 23514)
        { propId: humanProposalId, attId: humanAttestationId, p: humanProposerId, i: humanImplementerId, v: seed.verifierHumanId, dec: 'CANARY', app: humanProposerId, sav: 100, expOffset: "interval '1 day'" },
        { propId: humanProposalId, attId: humanAttestationId, p: humanProposerId, i: humanImplementerId, v: seed.verifierHumanId, dec: 'CANARY', app: humanImplementerId, sav: 100, expOffset: "interval '1 day'" },
        { propId: humanProposalId, attId: humanAttestationId, p: humanProposerId, i: humanImplementerId, v: seed.verifierHumanId, dec: 'CANARY', app: seed.verifierHumanId, sav: 100, expOffset: "interval '1 day'" },
        { propId: humanProposalId, attId: humanAttestationId, p: humanProposerId, i: humanImplementerId, v: seed.verifierHumanId, dec: 'REVOKE', app: humanProposerId, sav: 100, expOffset: "interval '1 day'" },
        { propId: humanProposalId, attId: humanAttestationId, p: humanProposerId, i: humanImplementerId, v: seed.verifierHumanId, dec: 'REVOKE', app: seed.verifierHumanId, sav: 100, expOffset: "interval '1 day'" },
        // R-05: CANARY / PROMOTE require net_savings_micro_usd > 0
        { propId: proposalId, attId: passAttestationId, p: seed.proposerId, i: seed.implementerId, v: seed.verifierServiceId, dec: 'CANARY', app: seed.approverHumanId, sav: 0, expOffset: "interval '1 day'" },
        { propId: proposalId, attId: passAttestationId, p: seed.proposerId, i: seed.implementerId, v: seed.verifierServiceId, dec: 'PROMOTE', app: seed.approverHumanId, sav: -1, expOffset: "interval '1 day'" },
        // expires_at <= recorded_at
        { propId: proposalId, attId: passAttestationId, p: seed.proposerId, i: seed.implementerId, v: seed.verifierServiceId, dec: 'CANARY', app: seed.approverHumanId, sav: 100, expOffset: "interval '-1 minute'" },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.system_release_decision (
               id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
               decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
               rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd,
               recorded_at, expires_at, decision_digest
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8, $9, $10, $11, $12,
               '{}'::jsonb, '{}'::jsonb, $13,
               '2026-12-01T00:00:00Z'::timestamptz, '2026-12-01T00:00:00Z'::timestamptz + ${badDec.expOffset}, $14
             )`,
            [
              randomUUID(),
              seed.companyId,
              badDec.propId,
              badDec.attId,
              baselineHash,
              candidateHash,
              scopeRef,
              badDec.dec,
              badDec.p,
              badDec.i,
              badDec.v,
              badDec.app,
              badDec.sav,
              sha256Hex('bad-dec'),
            ],
          ),
          { code: '23514' },
        );
      }

      // guard_system_release_decision_insert trigger checks (P0001):
      // 1. CANARY / PROMOTE citing FAIL or UNKNOWN attestation rejected
      for (const attId of [failAttestationId, unknownAttestationId]) {
        for (const decKind of ['CANARY', 'PROMOTE'] as const) {
          await expectPgError(
            pool.query(
              `INSERT INTO opc.system_release_decision (
                 id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
                 decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
                 rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd, expires_at, decision_digest
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7,
                 $8, $9, $10, $11, $12,
                 '{}'::jsonb, '{}'::jsonb, 1000, clock_timestamp() + interval '1 day', $13
               )`,
              [
                randomUUID(),
                seed.companyId,
                proposalId,
                attId,
                baselineHash,
                candidateHash,
                scopeRef,
                decKind,
                seed.proposerId,
                seed.implementerId,
                seed.verifierServiceId,
                seed.approverHumanId,
                sha256Hex(`trig-att-${decKind}`),
              ],
            ),
            { code: 'P0001' },
          );
        }
      }

      // 2. Non-human (agent or service) approver rejected for ALL decisions (CANARY, PROMOTE, REJECT, REVOKE)
      for (const decKind of RELEASE_DECISION_KINDS) {
        for (const [verId, nonHumanAppId] of [
          [seed.verifierServiceId, seed.agentActorId],
          [seed.verifierHumanId, seed.verifierServiceId],
        ] as const) {
          await expectPgError(
            pool.query(
              `INSERT INTO opc.system_release_decision (
                 id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
                 decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
                 rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd, expires_at, decision_digest
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7,
                 $8, $9, $10, $11, $12,
                 '{}'::jsonb, '{}'::jsonb, 1000, clock_timestamp() + interval '1 day', $13
               )`,
              [
                randomUUID(),
                seed.companyId,
                proposalId,
                passAttestationId,
                baselineHash,
                candidateHash,
                scopeRef,
                decKind,
                seed.proposerId,
                seed.implementerId,
                verId,
                nonHumanAppId,
                sha256Hex(`non-human-${decKind}-${nonHumanAppId}`),
              ],
            ),
            { code: 'P0001' },
          );
        }
      }

      // 3. CANARY / PROMOTE against terminal proposal (REJECTED / QUARANTINED / ROLLED_BACK) rejected (P0001)
      const termDecPropId = randomUUID();
      const termDecAttId = randomUUID();
      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash,
           candidate_hash, diff_digest, scope_ref, coupled_subsystems_json, risk_level,
           evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           rd_client_request_key, rd_runtime_state,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES (
           $1, $2, $3, 'Before Terminal Proposal', 'v1.0.0', $4, $5, $6, $7, '[]'::jsonb, 'LOW',
           '["ev://1"]'::jsonb, '{}'::jsonb, $8, true,
           1000000, 1000, '{}'::jsonb,
           'req-term-dec', 'COMPLETED', $9, $10, 'EXPERIMENT'
         )`,
        [
          termDecPropId,
          seed.companyId,
          findingId,
          baselineHash,
          candidateHash,
          diffDigest,
          scopeRef,
          depDigest,
          seed.proposerId,
          seed.implementerId,
        ],
      );
      await pool.query(
        `INSERT INTO opc.build_attestation (
           id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
           source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
           network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
           proposer_principal_id, implementer_principal_id, verifier_principal_id,
           sample_size, observed_passes, unknown_count, verdict,
           rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, 'sha256:img-1', 'none', false, true, '{}'::jsonb,
           $10, $11, $12, 10, 10, 0, 'PASS', 1000, 1000, $13
         )`,
        [
          termDecAttId,
          seed.companyId,
          termDecPropId,
          baselineHash,
          candidateHash,
          scopeRef,
          sourceDigest,
          diffDigest,
          lockDigest,
          seed.proposerId,
          seed.implementerId,
          seed.verifierServiceId,
          sha256Hex('term-dec-att'),
        ],
      );
      await pool.query(
        "UPDATE opc.system_change_proposal SET status = 'QUARANTINED', version = 2 WHERE id = $1",
        [termDecPropId],
      );
      for (const decKind of ['CANARY', 'PROMOTE'] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.system_release_decision (
               id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
               decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
               rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd, expires_at, decision_digest
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8, $9, $10, $11, $12,
               '{}'::jsonb, '{}'::jsonb, 1000, clock_timestamp() + interval '1 day', $13
             )`,
            [
              randomUUID(),
              seed.companyId,
              termDecPropId,
              termDecAttId,
              baselineHash,
              candidateHash,
              scopeRef,
              decKind,
              seed.proposerId,
              seed.implementerId,
              seed.verifierServiceId,
              seed.approverHumanId,
              sha256Hex(`term-prop-dec-${decKind}`),
            ],
          ),
          { code: 'P0001' },
        );
      }

      // Cross-tenant & anti-spoofing composite FKs on system_release_decision MUST return 23503 (never masked by P0001!)
      for (const [attId, pId, bHash, cHash, scRef, verId, appId] of [
        // Cross-tenant attestation_id
        [otherAttestationId, proposalId, baselineHash, candidateHash, scopeRef, seed.verifierServiceId, seed.approverHumanId],
        // Cross-tenant approver_principal_id
        [passAttestationId, proposalId, baselineHash, candidateHash, scopeRef, seed.verifierServiceId, seed.otherPrincipalId],
        // Cross-tenant proposal_id
        [passAttestationId, otherProposalId, baselineHash, candidateHash, scopeRef, seed.verifierServiceId, seed.approverHumanId],
        // Spoofed candidate_hash vs attestation
        [passAttestationId, proposalId, baselineHash, sha256Hex('spoof-cand'), scopeRef, seed.verifierServiceId, seed.approverHumanId],
        // Spoofed baseline_hash vs proposal/attestation
        [passAttestationId, proposalId, sha256Hex('spoof-base'), candidateHash, scopeRef, seed.verifierServiceId, seed.approverHumanId],
        // Spoofed scope_ref
        [passAttestationId, proposalId, baselineHash, candidateHash, 'wrong/scope.ts', seed.verifierServiceId, seed.approverHumanId],
        // Spoofed verifier_principal_id vs attestation
        [passAttestationId, proposalId, baselineHash, candidateHash, scopeRef, seed.verifierHumanId, seed.approverHumanId],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.system_release_decision (
               id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
               decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
               rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd, expires_at, decision_digest
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               'CANARY', $8, $9, $10, $11,
               '{}'::jsonb, '{}'::jsonb, 1000, clock_timestamp() + interval '1 day', $12
             )`,
            [
              randomUUID(),
              seed.companyId,
              pId,
              attId,
              bHash,
              cHash,
              scRef,
              seed.proposerId,
              seed.implementerId,
              verId,
              appId,
              sha256Hex('cross-or-spoof-dec'),
            ],
          ),
          { code: '23503' },
        );
      }
    });
  });

  it('enforces canary_rollout_state transitions/non-resurrection/HALTED_MIGRATION, immutable canary_telemetry_observation breach guards, and XI-15 rollback_execution_log', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM7Core(pool);

      const findingId = randomUUID();
      const proposalId = randomUUID();
      const secondProposalId = randomUUID();
      const attestationId = randomUUID();
      const decisionId = randomUUID();
      const otherFindingId = randomUUID();
      const otherProposalId = randomUUID();
      const otherAttestationId = randomUUID();
      const otherDecisionId = randomUUID();

      const baselineHash = sha256Hex('base-c');
      const candidateHash = sha256Hex('cand-c');
      const scopeRef = 'packages/runtime/src/canary.ts';
      const depHash = sha256Hex('dep-c');

      await pool.query(
        `INSERT INTO opc.self_diagnosis_finding (
           id, company_id, signal_key, signal_source, severity, summary,
           evidence_refs_json, reusable_capability_checked, reusable_capability_slugs_json,
           measured_cost_micro_usd, latency_p95_ms, occurrence_count, finding_digest, recorded_by_principal_id
         ) VALUES
           ($1, $2, 'sig:c', 'COMPLEXITY_COST', 'HIGH', 'Canary finding', '["ev://c"]'::jsonb, true, '[]'::jsonb, 500000, 180, 4, $3, $4),
           ($5, $6, 'sig:oc', 'SLO_BURN', 'LOW', 'Other canary finding', '["ev://oc"]'::jsonb, true, '[]'::jsonb, 10000, 50, 1, $7, $8)`,
        [
          findingId,
          seed.companyId,
          sha256Hex('fc'),
          seed.verifierServiceId,
          otherFindingId,
          seed.otherCompanyId,
          sha256Hex('foc'),
          seed.otherPrincipalId,
        ],
      );

      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash,
           candidate_hash, diff_digest, scope_ref, mutex_group, coupled_subsystems_json, risk_level,
           evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           rd_client_request_key, rd_runtime_state,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES
           ($1, $2, $3, 'Canary Proposal 1', 'v1.0.0', $4, $5, $6, $7, 'ctx-router', '[]'::jsonb, 'MEDIUM',
            '["ev://c"]'::jsonb, '{}'::jsonb, $8, true, 1000000, 5000, '{"strategy":"revert"}'::jsonb,
            'req-c1', 'COMPLETED', $9, $10, 'CANARY'),
           ($11, $2, $3, 'Canary Proposal 2', 'v1.0.0', $4, $5, $6, 'packages/runtime/src/canary2.ts', 'ctx-router', '[]'::jsonb, 'MEDIUM',
            '["ev://c"]'::jsonb, '{}'::jsonb, $8, true, 1000000, 5000, '{"strategy":"revert"}'::jsonb,
            'req-c2', 'COMPLETED', $9, $10, 'CANARY'),
           ($12, $13, $14, 'Other Canary Proposal', 'v1.0.0', $4, $5, $6, $7, NULL, '[]'::jsonb, 'LOW',
            '["ev://oc"]'::jsonb, '{}'::jsonb, $8, true, 1000000, 5000, '{"strategy":"revert"}'::jsonb,
            'req-oc1', 'COMPLETED', $15, $15, 'CANARY')`,
        [
          proposalId,
          seed.companyId,
          findingId,
          baselineHash,
          candidateHash,
          sha256Hex('diff-c'),
          scopeRef,
          depHash,
          seed.proposerId,
          seed.implementerId,
          secondProposalId,
          otherProposalId,
          seed.otherCompanyId,
          otherFindingId,
          seed.otherPrincipalId,
        ],
      );

      await pool.query(
        `INSERT INTO opc.build_attestation (
           id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
           source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
           network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
           proposer_principal_id, implementer_principal_id, verifier_principal_id,
           sample_size, observed_passes, unknown_count, verdict,
           rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
         ) VALUES
           ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'sha256:img-c', 'none', false, true, '{}'::jsonb,
            $10, $11, $12, 10, 10, 0, 'PASS', 50000, 10000, $13),
           ($14, $15, $16, $4, $5, $6, $7, $8, $9, 'sha256:img-oc', 'none', false, true, '{}'::jsonb,
            $17, $17, $18, 10, 10, 0, 'PASS', 10000, 5000, $19)`,
        [
          attestationId,
          seed.companyId,
          proposalId,
          baselineHash,
          candidateHash,
          scopeRef,
          sha256Hex('src-c'),
          sha256Hex('diff-c'),
          sha256Hex('lock-c'),
          seed.proposerId,
          seed.implementerId,
          seed.verifierServiceId,
          sha256Hex('att-c'),
          otherAttestationId,
          seed.otherCompanyId,
          otherProposalId,
          seed.otherPrincipalId,
          seed.otherVerifierId,
          sha256Hex('att-oc'),
        ],
      );

      await pool.query(
        `INSERT INTO opc.system_release_decision (
           id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
           decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
           rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd, expires_at, decision_digest
         ) VALUES
           ($1, $2, $3, $4, $5, $6, $7, 'CANARY', $8, $9, $10, $11,
            '{}'::jsonb, '{}'::jsonb, 400000, clock_timestamp() + interval '7 days', $12),
           ($13, $14, $15, $16, $5, $6, $7, 'CANARY', $17, $17, $18, $19,
            '{}'::jsonb, '{}'::jsonb, 100000, clock_timestamp() + interval '7 days', $20)`,
        [
          decisionId,
          seed.companyId,
          proposalId,
          attestationId,
          baselineHash,
          candidateHash,
          scopeRef,
          seed.proposerId,
          seed.implementerId,
          seed.verifierServiceId,
          seed.approverHumanId,
          sha256Hex('dec-c'),
          otherDecisionId,
          seed.otherCompanyId,
          otherProposalId,
          otherAttestationId,
          seed.otherPrincipalId,
          seed.otherVerifierId,
          seed.otherApproverId,
          sha256Hex('dec-oc'),
        ],
      );

      // Negative CHECKs on canary_rollout_state (23514)
      for (const badRollout of [
        { curBps: 5001, capBps: 5000, cumCost: 0, capCost: 1000, st: 'CANARY_ACTIVE', ep: 1, unres: 0, hist: true, rr: null },
        { curBps: 0, capBps: 0, cumCost: 0, capCost: 1000, st: 'CANARY_ACTIVE', ep: 1, unres: 0, hist: true, rr: null },
        { curBps: 0, capBps: 5000, cumCost: 0, capCost: 0, st: 'CANARY_ACTIVE', ep: 1, unres: 0, hist: true, rr: null },
        { curBps: 0, capBps: 5000, cumCost: -1, capCost: 1000, st: 'CANARY_ACTIVE', ep: 1, unres: 0, hist: true, rr: null },
        // AUTO_ROLLED_BACK / QUARANTINED require current_traffic_bps = 0 and non-null rollback_reason
        { curBps: 100, capBps: 5000, cumCost: 0, capCost: 1000, st: 'AUTO_ROLLED_BACK', ep: 1, unres: 0, hist: true, rr: 'slo_breach' },
        { curBps: 0, capBps: 5000, cumCost: 0, capCost: 1000, st: 'AUTO_ROLLED_BACK', ep: 1, unres: 0, hist: true, rr: null },
        { curBps: 10, capBps: 5000, cumCost: 0, capCost: 1000, st: 'QUARANTINED', ep: 1, unres: 0, hist: true, rr: 'sec_alert' },
        { curBps: 0, capBps: 5000, cumCost: 0, capCost: 1000, st: 'HALTED_MIGRATION', ep: 1, unres: 0, hist: true, rr: null },
        // XI-15: historical_facts_preserved MUST be true
        { curBps: 100, capBps: 5000, cumCost: 0, capCost: 1000, st: 'CANARY_ACTIVE', ep: 1, unres: 0, hist: false, rr: null },
        { curBps: 100, capBps: 5000, cumCost: 0, capCost: 1000, st: 'CANARY_ACTIVE', ep: 0, unres: 0, hist: true, rr: null },
        { curBps: 100, capBps: 5000, cumCost: 0, capCost: 1000, st: 'CANARY_ACTIVE', ep: 1, unres: -1, hist: true, rr: null },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.canary_rollout_state (
               id, company_id, proposal_id, release_decision_id, mutex_group,
               current_traffic_bps, traffic_cap_bps, cumulative_cost_micro_usd, cost_cap_micro_usd,
               status, fenced_worker_epoch, unresolved_external_effects_count,
               historical_facts_preserved, rollback_reason
             ) VALUES (
               $1, $2, $3, $4, 'ctx-router',
               $5, $6, $7, $8,
               $9, $10, $11, $12, $13
             )`,
            [
              randomUUID(),
              seed.companyId,
              proposalId,
              decisionId,
              badRollout.curBps,
              badRollout.capBps,
              badRollout.cumCost,
              badRollout.capCost,
              badRollout.st,
              badRollout.ep,
              badRollout.unres,
              badRollout.hist,
              badRollout.rr,
            ],
          ),
          { code: '23514' },
        );
      }

      // Negative INSERT trigger guards on canary_rollout_state (P0001):
      // 1. Cannot insert rollout against REJECT or REVOKE decision
      // 2. Cannot exceed proposal traffic_cap_bps or cost_cap_micro_usd
      // 3. Cannot drop or alter proposal mutex_group
      // 4. Cannot start against terminal proposal
      const rejectDecisionId = randomUUID();
      const revokeDecisionId = randomUUID();
      await pool.query(
        `INSERT INTO opc.system_release_decision (
           id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
           decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
           rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd, expires_at, decision_digest
         ) VALUES
           ($1, $2, $3, $4, $5, $6, $7, 'REJECT', $8, $9, $10, $11, '{}'::jsonb, '{}'::jsonb, -100, clock_timestamp() + interval '7 days', $12),
           ($13, $2, $3, $4, $5, $6, $7, 'REVOKE', $8, $9, $10, $11, '{}'::jsonb, '{}'::jsonb, 0, clock_timestamp() + interval '7 days', $14)`,
        [
          rejectDecisionId,
          seed.companyId,
          proposalId,
          attestationId,
          baselineHash,
          candidateHash,
          scopeRef,
          seed.proposerId,
          seed.implementerId,
          seed.verifierServiceId,
          seed.approverHumanId,
          sha256Hex('dec-c-rej'),
          revokeDecisionId,
          sha256Hex('dec-c-rev'),
        ],
      );

      for (const badTrigRollout of [
        { pid: proposalId, did: rejectDecisionId, mg: 'ctx-router', capBps: 5000, capCost: 1000000 },
        { pid: proposalId, did: revokeDecisionId, mg: 'ctx-router', capBps: 5000, capCost: 1000000 },
        { pid: proposalId, did: decisionId, mg: 'ctx-router', capBps: 5001, capCost: 1000000 },
        { pid: proposalId, did: decisionId, mg: 'ctx-router', capBps: 5000, capCost: 1000001 },
        { pid: proposalId, did: decisionId, mg: null, capBps: 5000, capCost: 1000000 },
        { pid: proposalId, did: decisionId, mg: 'wrong-mutex', capBps: 5000, capCost: 1000000 },
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.canary_rollout_state (
               id, company_id, proposal_id, release_decision_id, mutex_group,
               current_traffic_bps, traffic_cap_bps, cumulative_cost_micro_usd, cost_cap_micro_usd,
               status
             ) VALUES ($1, $2, $3, $4, $5, 500, $6, 0, $7, 'CANARY_ACTIVE')`,
            [
              randomUUID(),
              seed.companyId,
              badTrigRollout.pid,
              badTrigRollout.did,
              badTrigRollout.mg,
              badTrigRollout.capBps,
              badTrigRollout.capCost,
            ],
          ),
          { code: 'P0001' },
        );
      }

      // Terminal proposal blocks canary_rollout_state INSERT (P0001)
      const termRollPropId = randomUUID();
      const termRollAttId = randomUUID();
      const termRollDecId = randomUUID();
      await pool.query(
        `INSERT INTO opc.system_change_proposal (
           id, company_id, finding_id, title, base_release, baseline_hash,
           candidate_hash, diff_digest, scope_ref, mutex_group, coupled_subsystems_json, risk_level,
           evidence_refs_json, target_metrics_json, dependency_closure_hash, lineage_complete,
           cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
           rd_client_request_key, rd_runtime_state,
           proposer_principal_id, implementer_principal_id, status
         ) VALUES (
           $1, $2, $3, 'Terminal Rollout Proposal', 'v1.0.0', $4, $5, $6, $7, NULL, '[]'::jsonb, 'LOW',
           '["ev://c"]'::jsonb, '{}'::jsonb, $8, true, 1000000, 5000, '{}'::jsonb,
           'req-term-roll', 'COMPLETED', $9, $10, 'CANARY'
         )`,
        [
          termRollPropId,
          seed.companyId,
          findingId,
          baselineHash,
          candidateHash,
          sha256Hex('diff-c'),
          scopeRef,
          depHash,
          seed.proposerId,
          seed.implementerId,
        ],
      );
      await pool.query(
        `INSERT INTO opc.build_attestation (
           id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
           source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
           network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
           proposer_principal_id, implementer_principal_id, verifier_principal_id,
           sample_size, observed_passes, unknown_count, verdict,
           rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, 'sha256:img-c', 'none', false, true, '{}'::jsonb,
           $10, $11, $12, 10, 10, 0, 'PASS', 1000, 1000, $13
         )`,
        [
          termRollAttId,
          seed.companyId,
          termRollPropId,
          baselineHash,
          candidateHash,
          scopeRef,
          sha256Hex('src-c'),
          sha256Hex('diff-c'),
          sha256Hex('lock-c'),
          seed.proposerId,
          seed.implementerId,
          seed.verifierServiceId,
          sha256Hex('att-term-roll'),
        ],
      );
      await pool.query(
        `INSERT INTO opc.system_release_decision (
           id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
           decision, proposer_principal_id, implementer_principal_id, verifier_principal_id, approver_principal_id,
           rollout_policy_json, full_cost_comparison_json, net_savings_micro_usd, expires_at, decision_digest
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, 'CANARY', $8, $9, $10, $11,
           '{}'::jsonb, '{}'::jsonb, 1000, clock_timestamp() + interval '7 days', $12
         )`,
        [
          termRollDecId,
          seed.companyId,
          termRollPropId,
          termRollAttId,
          baselineHash,
          candidateHash,
          scopeRef,
          seed.proposerId,
          seed.implementerId,
          seed.verifierServiceId,
          seed.approverHumanId,
          sha256Hex('dec-term-roll'),
        ],
      );
      await pool.query("UPDATE opc.system_change_proposal SET status = 'ROLLED_BACK', version = 2 WHERE id = $1", [
        termRollPropId,
      ]);
      await expectPgError(
        pool.query(
          `INSERT INTO opc.canary_rollout_state (
             id, company_id, proposal_id, release_decision_id,
             current_traffic_bps, traffic_cap_bps, cost_cap_micro_usd, status
           ) VALUES ($1, $2, $3, $4, 500, 5000, 1000000, 'CANARY_ACTIVE')`,
          [randomUUID(), seed.companyId, termRollPropId, termRollDecId],
        ),
        { code: 'P0001' },
      );

      // Spoofed proposal_id / cross-tenant release_decision_id rejected (23503)
      for (const [cid, pid, did] of [
        [seed.companyId, secondProposalId, decisionId],
        [seed.companyId, proposalId, otherDecisionId],
        [seed.otherCompanyId, proposalId, decisionId],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.canary_rollout_state (
               id, company_id, proposal_id, release_decision_id,
               current_traffic_bps, traffic_cap_bps, cost_cap_micro_usd, status
             ) VALUES ($1, $2, $3, $4, 500, 5000, 1000000, 'CANARY_ACTIVE')`,
            [randomUUID(), cid, pid, did],
          ),
          { code: '23503' },
        );
      }

      // Positive canary_rollout_state lifecycle:
      // Rollout 1: CANARY_ACTIVE -> EXPANDING -> CANARY_ACTIVE -> PROMOTED -> AUTO_ROLLED_BACK (exceeding cost_cap_micro_usd!)
      const rolloutId = randomUUID();
      const haltedRolloutId = randomUUID();
      const quarantinedRolloutId = randomUUID();

      await expect(
        pool.query(
          `INSERT INTO opc.canary_rollout_state (
             id, company_id, proposal_id, release_decision_id, mutex_group,
             current_traffic_bps, traffic_cap_bps, cumulative_cost_micro_usd, cost_cap_micro_usd,
             status, fenced_worker_epoch, unresolved_external_effects_count
           ) VALUES
             ($1, $2, $3, $4, 'ctx-router', 500, 5000, 100000, 1000000, $5, 1, 0),
             ($6, $2, $3, $4, 'ctx-router', 1000, 5000, 200000, 1000000, 'CANARY_ACTIVE', 1, 1),
             ($7, $2, $3, $4, 'ctx-router', 500, 5000, 100000, 1000000, 'CANARY_ACTIVE', 1, 0)`,
          [
            rolloutId,
            seed.companyId,
            proposalId,
            decisionId,
            CANARY_ROLLOUT_STATUSES[0], // CANARY_ACTIVE
            haltedRolloutId,
            quarantinedRolloutId,
          ],
        ),
      ).resolves.toBeDefined();

      // guard_canary_rollout_state_mutation: DELETE blocked, immutable columns locked (P0001)
      await expectPgError(pool.query('DELETE FROM opc.canary_rollout_state WHERE id = $1', [rolloutId]), {
        code: 'P0001',
      });
      for (const [sql, params] of [
        ['UPDATE opc.canary_rollout_state SET company_id = $2 WHERE id = $1', [rolloutId, seed.otherCompanyId]],
        ['UPDATE opc.canary_rollout_state SET id = $2 WHERE id = $1', [rolloutId, randomUUID()]],
        ['UPDATE opc.canary_rollout_state SET proposal_id = $2 WHERE id = $1', [rolloutId, secondProposalId]],
        ['UPDATE opc.canary_rollout_state SET release_decision_id = $2 WHERE id = $1', [rolloutId, otherDecisionId]],
        ["UPDATE opc.canary_rollout_state SET mutex_group = 'other-mutex' WHERE id = $1", [rolloutId]],
        ['UPDATE opc.canary_rollout_state SET mutex_group = NULL WHERE id = $1', [rolloutId]],
        ['UPDATE opc.canary_rollout_state SET traffic_cap_bps = 9000 WHERE id = $1', [rolloutId]],
        ['UPDATE opc.canary_rollout_state SET cost_cap_micro_usd = 9000000 WHERE id = $1', [rolloutId]],
        ["UPDATE opc.canary_rollout_state SET created_at = '2026-01-01T00:00:00Z' WHERE id = $1", [rolloutId]],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }

      // Valid transitions + monotonic counters check
      await expect(
        pool.query(
          `UPDATE opc.canary_rollout_state
           SET status = 'EXPANDING', current_traffic_bps = 2500, cumulative_cost_micro_usd = 350000, version = 2
           WHERE id = $1`,
          [rolloutId],
        ),
      ).resolves.toBeDefined();

      // Cannot decrease cumulative_cost_micro_usd, fenced_worker_epoch, or version (P0001)
      for (const [sql, params] of [
        ['UPDATE opc.canary_rollout_state SET cumulative_cost_micro_usd = 349999 WHERE id = $1', [rolloutId]],
        ['UPDATE opc.canary_rollout_state SET fenced_worker_epoch = 0 WHERE id = $1', [rolloutId]],
        ['UPDATE opc.canary_rollout_state SET version = 1 WHERE id = $1', [rolloutId]],
      ] as const) {
        await expectPgError(pool.query(sql, [...params]), { code: 'P0001' });
      }

      await expect(
        pool.query(
          "UPDATE opc.canary_rollout_state SET status = 'CANARY_ACTIVE', current_traffic_bps = 1500, version = 3 WHERE id = $1",
          [rolloutId],
        ),
      ).resolves.toBeDefined();
      await expect(
        pool.query(
          "UPDATE opc.canary_rollout_state SET status = 'PROMOTED', current_traffic_bps = 5000, version = 4 WHERE id = $1",
          [rolloutId],
        ),
      ).resolves.toBeDefined();

      // PROMOTED -> EXPANDING or CANARY_ACTIVE forbidden (P0001)
      for (const badFromPromoted of ['CANARY_ACTIVE', 'EXPANDING', 'HALTED_MIGRATION'] as const) {
        await expectPgError(
          pool.query('UPDATE opc.canary_rollout_state SET status = $2, version = 5 WHERE id = $1', [
            rolloutId,
            badFromPromoted,
          ]),
          { code: 'P0001' },
        );
      }

      // PROMOTED -> AUTO_ROLLED_BACK (including cumulative_cost > cost_cap_micro_usd to preserve actual spent cost!)
      await expect(
        pool.query(
          `UPDATE opc.canary_rollout_state
           SET status = 'AUTO_ROLLED_BACK', current_traffic_bps = 0,
               cumulative_cost_micro_usd = 1250000, fenced_worker_epoch = 2,
               rollback_reason = 'canary_cost_cap_exceeded', version = 5
           WHERE id = $1`,
          [rolloutId],
        ),
      ).resolves.toBeDefined();

      // Terminal AUTO_ROLLED_BACK rejects ALL updates (strict non-resurrection!)
      await expectPgError(
        pool.query("UPDATE opc.canary_rollout_state SET status = 'CANARY_ACTIVE', version = 6 WHERE id = $1", [
          rolloutId,
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('UPDATE opc.canary_rollout_state SET version = 6 WHERE id = $1', [rolloutId]),
        { code: 'P0001' },
      );

      // HALTED_MIGRATION: cannot increase traffic when entering or in HALTED_MIGRATION, and cannot return to CANARY_ACTIVE/EXPANDING/PROMOTED
      await expectPgError(
        pool.query(
          `UPDATE opc.canary_rollout_state
           SET status = 'HALTED_MIGRATION', current_traffic_bps = 1500, rollback_reason = 'incompatible_schema_v2', version = 2
           WHERE id = $1`,
          [haltedRolloutId],
        ),
        { code: 'P0001' },
      );

      await expect(
        pool.query(
          `UPDATE opc.canary_rollout_state
           SET status = 'HALTED_MIGRATION', rollback_reason = 'incompatible_schema_v2', fenced_worker_epoch = 2, version = 2
           WHERE id = $1`,
          [haltedRolloutId],
        ),
      ).resolves.toBeDefined();

      await expectPgError(
        pool.query('UPDATE opc.canary_rollout_state SET current_traffic_bps = 1500, version = 3 WHERE id = $1', [
          haltedRolloutId,
        ]),
        { code: 'P0001' },
      );
      for (const badFromHalted of ['CANARY_ACTIVE', 'EXPANDING', 'PROMOTED'] as const) {
        await expectPgError(
          pool.query('UPDATE opc.canary_rollout_state SET status = $2, version = 3 WHERE id = $1', [
            haltedRolloutId,
            badFromHalted,
          ]),
          { code: 'P0001' },
        );
      }

      await expect(
        pool.query(
          `UPDATE opc.canary_rollout_state
           SET status = 'QUARANTINED', current_traffic_bps = 0, rollback_reason = 'manual_quarantine_after_halt', version = 3
           WHERE id = $1`,
          [haltedRolloutId],
        ),
      ).resolves.toBeDefined();
      await expectPgError(
        pool.query("UPDATE opc.canary_rollout_state SET status = 'CANARY_ACTIVE', version = 4 WHERE id = $1", [
          haltedRolloutId,
        ]),
        { code: 'P0001' },
      );

      // canary_telemetry_observation positive insertions across all CANARY_GUARD_ACTIONS
      const obsIds: string[] = [];
      for (const action of CANARY_GUARD_ACTIONS) {
        const obsId = randomUUID();
        obsIds.push(obsId);
        const isRollback = action === 'AUTO_ROLLBACK_QUARANTINE';
        const isHalt = action === 'HALT_INCOMPATIBLE_MIGRATION';
        await expect(
          pool.query(
            `INSERT INTO opc.canary_telemetry_observation (
               id, company_id, rollout_id, observed_traffic_bps,
               sample_size, observed_passes, unknown_count, error_budget_remaining_bps,
               slo_breached, security_alert, quality_regression, incompatible_data_migration,
               incremental_cost_micro_usd, action_taken, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, 1500,
               100, 95, 2, $4,
               $5, false, false, $6,
               25000, $7, $8
             )`,
            [
              obsId,
              seed.companyId,
              quarantinedRolloutId,
              isRollback ? -150 : 9000,
              isRollback,
              isHalt,
              action,
              seed.verifierServiceId,
            ],
          ),
        ).resolves.toBeDefined();
      }

      // Immutability on canary_telemetry_observation
      await expectPgError(
        pool.query("UPDATE opc.canary_telemetry_observation SET action_taken = 'CONTINUE' WHERE id = $1", [obsIds[2]!]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.canary_telemetry_observation WHERE id = $1', [obsIds[2]!]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // canary_telemetry_observation CHECK rejections (23514): breach or incompatible_data_migration cannot CONTINUE/EXPAND, closed sample conservation, bounds
      for (const badObs of [
        { bps: 500, n: 100, k: 90, u: 11, err: 500, slo: false, sec: false, qual: false, inc: false, act: 'CONTINUE' },
        { bps: 500, n: 100, k: 0, u: 101, err: 500, slo: false, sec: false, qual: false, inc: false, act: 'CONTINUE' },
        { bps: 500, n: 100, k: 90, u: 0, err: 10001, slo: false, sec: false, qual: false, inc: false, act: 'CONTINUE' },
        { bps: 500, n: 100, k: 90, u: 0, err: -10001, slo: false, sec: false, qual: false, inc: false, act: 'AUTO_ROLLBACK_QUARANTINE' },
        // Breach -> CONTINUE / EXPAND forbidden!
        { bps: 500, n: 100, k: 90, u: 0, err: 500, slo: true, sec: false, qual: false, inc: false, act: 'CONTINUE' },
        { bps: 500, n: 100, k: 90, u: 0, err: 500, slo: false, sec: true, qual: false, inc: false, act: 'EXPAND' },
        { bps: 500, n: 100, k: 90, u: 0, err: 500, slo: false, sec: false, qual: true, inc: false, act: 'CONTINUE' },
        { bps: 500, n: 100, k: 90, u: 0, err: -1, slo: false, sec: false, qual: false, inc: false, act: 'EXPAND' },
        // incompatible_data_migration -> CONTINUE / EXPAND forbidden!
        { bps: 500, n: 100, k: 90, u: 0, err: 500, slo: false, sec: false, qual: false, inc: true, act: 'CONTINUE' },
        { bps: 500, n: 100, k: 90, u: 0, err: 500, slo: false, sec: false, qual: false, inc: true, act: 'EXPAND' },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.canary_telemetry_observation (
               id, company_id, rollout_id, observed_traffic_bps,
               sample_size, observed_passes, unknown_count, error_budget_remaining_bps,
               slo_breached, security_alert, quality_regression, incompatible_data_migration,
               incremental_cost_micro_usd, action_taken, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, $4,
               $5, $6, $7, $8,
               $9, $10, $11, $12,
               1000, $13, $14
             )`,
            [
              randomUUID(),
              seed.companyId,
              quarantinedRolloutId,
              badObs.bps,
              badObs.n,
              badObs.k,
              badObs.u,
              badObs.err,
              badObs.slo,
              badObs.sec,
              badObs.qual,
              badObs.inc,
              badObs.act,
              seed.verifierServiceId,
            ],
          ),
          { code: '23514' },
        );
      }

      // Cross-tenant rollout_id / recorded_by_principal_id rejected on canary_telemetry_observation (23503)
      await expectPgError(
        pool.query(
          `INSERT INTO opc.canary_telemetry_observation (
             id, company_id, rollout_id, observed_traffic_bps,
             sample_size, observed_passes, unknown_count, error_budget_remaining_bps,
             slo_breached, security_alert, quality_regression,
             incremental_cost_micro_usd, action_taken, recorded_by_principal_id
           ) VALUES ($1, $2, $3, 500, 10, 10, 0, 1000, false, false, false, 1000, 'CONTINUE', $4)`,
          [randomUUID(), seed.otherCompanyId, quarantinedRolloutId, seed.otherPrincipalId],
        ),
        { code: '23503' },
      );

      // rollback_execution_log: positive insertion, XI-15 historical_facts_preserved = true, composite FK, immutability
      const rollbackLogId = randomUUID();
      await expect(
        pool.query(
          `INSERT INTO opc.rollback_execution_log (
             id, company_id, proposal_id, rollout_id, previous_release_ref,
             data_migration_compatible, fenced_worker_count, fenced_worker_epoch,
             reconcile_refs_json, historical_facts_preserved, irreversible_effects_reconciled,
             executed_by_principal_id, reason
           ) VALUES (
             $1, $2, $3, $4, 'v1.0.0',
             true, 3, 2,
             '["effect://email-sent-1","effect://ledger-2"]'::jsonb, true, true,
             $5, 'canary_cost_cap_exceeded'
           )`,
          [rollbackLogId, seed.companyId, proposalId, rolloutId, seed.approverHumanId],
        ),
      ).resolves.toBeDefined();

      // Immutability on rollback_execution_log
      await expectPgError(
        pool.query("UPDATE opc.rollback_execution_log SET reason = 'tamper' WHERE id = $1", [rollbackLogId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.rollback_execution_log WHERE id = $1', [rollbackLogId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // rollback_execution_log CHECK rejections (23514)
      for (const badLog of [
        { prev: ' \t ', cnt: 1, ep: 1, rec: '[]', hist: true, rsn: 'ok' },
        { prev: 'v1.0.0', cnt: -1, ep: 1, rec: '[]', hist: true, rsn: 'ok' },
        { prev: 'v1.0.0', cnt: 0, ep: 0, rec: '[]', hist: true, rsn: 'ok' },
        { prev: 'v1.0.0', cnt: 0, ep: 1, rec: '{}', hist: true, rsn: 'ok' },
        { prev: 'v1.0.0', cnt: 0, ep: 1, rec: '[]', hist: false, rsn: 'ok' },
        { prev: 'v1.0.0', cnt: 0, ep: 1, rec: '[]', hist: true, rsn: ' \n ' },
      ]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.rollback_execution_log (
               id, company_id, proposal_id, rollout_id, previous_release_ref,
               data_migration_compatible, fenced_worker_count, fenced_worker_epoch,
               reconcile_refs_json, historical_facts_preserved, irreversible_effects_reconciled,
               executed_by_principal_id, reason
             ) VALUES (
               $1, $2, $3, $4, $5,
               true, $6, $7, $8::jsonb, $9, true,
               $10, $11
             )`,
            [
              randomUUID(),
              seed.companyId,
              proposalId,
              rolloutId,
              badLog.prev,
              badLog.cnt,
              badLog.ep,
              badLog.rec,
              badLog.hist,
              seed.approverHumanId,
              badLog.rsn,
            ],
          ),
          { code: '23514' },
        );
      }

      // Spoofed (rollout_id, proposal_id) & cross-tenant executor rejected (23503)
      for (const [cid, pid, rid, exId] of [
        [seed.companyId, secondProposalId, rolloutId, seed.approverHumanId],
        [seed.companyId, proposalId, rolloutId, seed.otherPrincipalId],
        [seed.otherCompanyId, proposalId, rolloutId, seed.otherPrincipalId],
      ] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.rollback_execution_log (
               id, company_id, proposal_id, rollout_id, previous_release_ref,
               data_migration_compatible, fenced_worker_count, fenced_worker_epoch,
               reconcile_refs_json, historical_facts_preserved, irreversible_effects_reconciled,
               executed_by_principal_id, reason
             ) VALUES (
               $1, $2, $3, $4, 'v1.0.0',
               true, 1, 1, '[]'::jsonb, true, true,
               $5, 'spoof'
             )`,
            [randomUUID(), cid, pid, rid, exId],
          ),
          { code: '23503' },
        );
      }

      // Re-running 0007 DDL against populated DB remains 100% idempotent
      const migration0007Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0007_m7_controlled_self_rd.sql'),
        'utf8',
      );
      await expect(pool.query(migration0007Sql)).resolves.toBeDefined();
    });
  });
});
