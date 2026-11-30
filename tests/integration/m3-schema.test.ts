import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_KINDS,
  CAPABILITY_VERSION_STATUSES,
  CHANGE_DECISIONS,
  CHANGE_PROPOSAL_STATUSES,
  EPISTEMIC_TYPES,
  EVALUATION_VERDICTS,
  EXPERIMENT_STATUSES,
  LINEAGE_RELATIONS,
  MEMORY_KINDS,
  MEMORY_STATUSES,
} from '../../packages/domain/src/index.js';
import { runMigrations, withIsolatedTestDb } from '../../packages/kernel/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const EXPECTED_M3_TABLES = [
  'memory_identity',
  'memory_revision',
  'memory_verification',
  'memory_head',
  'memory_revocation',
  'memory_conflict',
  'asset_lineage_edge',
  'capability_identity',
  'capability_version',
  'evaluation_record',
  'capability_profile_metric',
  'capability_release',
  'capability_head',
  'execution_experience',
  'change_proposal',
  'change_decision',
  'experiment',
  'experiment_variant',
  'experiment_assignment',
  'experiment_outcome',
] as const;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function unitVec64(primaryIdx: number, secondaryIdx?: number): string {
  const values = new Array<number>(64).fill(0);
  if (secondaryIdx === undefined || secondaryIdx === primaryIdx) {
    values[primaryIdx] = 1;
  } else {
    const val = Math.SQRT1_2;
    values[primaryIdx] = val;
    values[secondaryIdx] = val;
  }
  return `[${values.join(',')}]`;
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

interface SeededM3Core {
  companyId: string;
  otherCompanyId: string;
  rootOrgId: string;
  engOrgId: string;
  otherOrgId: string;
  founderId: string;
  proposerId: string;
  reviewerId: string;
  approverId: string;
  agentId: string;
  otherPrincipalId: string;
  taskId: string;
  blueprintId: string;
  manifestId: string;
}

async function seedM3Core(pool: TestPool): Promise<SeededM3Core> {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const rootOrgId = randomUUID();
  const engOrgId = randomUUID();
  const otherOrgId = randomUUID();
  const founderId = randomUUID();
  const proposerId = randomUUID();
  const reviewerId = randomUUID();
  const approverId = randomUUID();
  const agentId = randomUUID();
  const otherPrincipalId = randomUUID();
  const taskId = randomUUID();
  const blueprintId = randomUUID();
  const manifestId = randomUUID();

  await pool.query('INSERT INTO opc.company (id, name) VALUES ($1, $2), ($3, $4)', [
    companyId,
    'Acme M3 Corp',
    otherCompanyId,
    'Other Tenant Corp',
  ]);
  await pool.query('INSERT INTO opc.company_guard (company_id) VALUES ($1), ($2)', [
    companyId,
    otherCompanyId,
  ]);
  await pool.query(
    `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
     VALUES
       ($1, $2, NULL, 'Executive'),
       ($1, $3, $2, 'Engineering'),
       ($4, $5, NULL, 'Other Root')`,
    [companyId, rootOrgId, engOrgId, otherCompanyId, otherOrgId],
  );
  await pool.query(
    `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle, active)
     VALUES
       ($1, $2, $3, 'human', 'Founder', NULL, true),
       ($1, $4, $5, 'human', 'Proposer', NULL, true),
       ($1, $6, $5, 'human', 'Reviewer', NULL, true),
       ($1, $7, $3, 'human', 'Approver', NULL, true),
       ($1, $8, $5, 'agent', 'Worker-M3', 'ACTIVE', true),
       ($9, $10, $11, 'human', 'Other Founder', NULL, true)`,
    [
      companyId,
      founderId,
      rootOrgId,
      proposerId,
      engOrgId,
      reviewerId,
      approverId,
      agentId,
      otherCompanyId,
      otherPrincipalId,
      otherOrgId,
    ],
  );
  await pool.query(
    `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, owner_principal_id, title)
     VALUES ($1, $2, $3, $4, $4, 'M3 Seed Task')`,
    [companyId, taskId, engOrgId, founderId],
  );
  await pool.query(
    `INSERT INTO opc.agent_blueprint_version (
       company_id, id, blueprint_key, version_num, home_org_id, role_ref, mission_ref,
       state, author_principal_id, reviewer_principal_id
     ) VALUES ($1, $2, 'bp-m3', 1, $3, 'role:builder', 'mission:rd', 'APPROVED', $4, $5)`,
    [companyId, blueprintId, engOrgId, proposerId, reviewerId],
  );
  await pool.query(
    `INSERT INTO opc.agent_manifest_version (
       company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
       state, author_principal_id, compiler_principal_id, evaluator_principal_id, release_approver_principal_id
     ) VALUES ($1, $2, $3, 'mf-m3', 1, $4, 'ACTIVE', $5, $6, $7, $8)`,
    [
      companyId,
      manifestId,
      blueprintId,
      sha256Hex('manifest-m3-v1'),
      proposerId,
      founderId,
      reviewerId,
      approverId,
    ],
  );

  return {
    companyId,
    otherCompanyId,
    rootOrgId,
    engOrgId,
    otherOrgId,
    founderId,
    proposerId,
    reviewerId,
    approverId,
    agentId,
    otherPrincipalId,
    taskId,
    blueprintId,
    manifestId,
  };
}

describe('M3 PostgreSQL Schema (0003_m3_memory_capability_evolution.sql)', () => {
  it('applies 0000..0003 cleanly, re-runs 0003 DDL idempotently, and enforces company_id uuid NOT NULL and zero RLS across all M3 tables', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const rerun = await runMigrations(pool, REPO_MIGRATIONS_DIR);
      expect(rerun.applied).toEqual([]);
      expect(rerun.skipped).toContain('0000_phase0_meta.sql');
      expect(rerun.skipped).toContain('0001_m1_kernel.sql');
      expect(rerun.skipped).toContain('0002_m2_org_and_hr.sql');
      expect(rerun.skipped).toContain('0003_m3_memory_capability_evolution.sql');

      const migration0003Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0003_m3_memory_capability_evolution.sql'),
        'utf8',
      );
      expect(migration0003Sql).not.toMatch(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
      await expect(pool.query(migration0003Sql)).resolves.toBeDefined();

      const tableResult = await pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'opc' AND table_type = 'BASE TABLE'`,
      );
      const presentTables = new Set(tableResult.rows.map((row) => row.table_name));
      for (const expectedTable of EXPECTED_M3_TABLES) {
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
        expect(row.relrowsecurity, `opc.${row.relname} must not have RLS in Phase 3`).toBe(false);
      }

      const hnswIdx = await pool.query<{ indexdef: string }>(
        `SELECT indexdef
         FROM pg_indexes
         WHERE schemaname = 'opc'
           AND tablename = 'memory_revision'
           AND indexname = 'idx_memory_revision_embedding_hnsw'`,
      );
      expect(hnswIdx.rows).toHaveLength(1);
      expect(hnswIdx.rows[0]?.indexdef).toMatch(/USING hnsw/i);
      expect(hnswIdx.rows[0]?.indexdef).toMatch(/WHERE \(status = 'PROMOTED'::text\)/i);
    });
  });

  it('enforces memory_revision immutability, Policy promotion ban, PROMOTED verification requirement, SoD, memory_conflict, memory_revocation, and lineage immutability', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM3Core(pool);
      const memIdA = randomUUID();
      const memIdB = randomUUID();
      const policyMemId = randomUUID();
      const validFrom = '2026-11-30T00:00:00Z';
      const validUntil = '2026-12-31T00:00:00Z';

      await pool.query(
        `INSERT INTO opc.memory_identity (
           company_id, id, owner_principal_id, org_id, scope_ref, fact_key, purpose, rights_ref
         ) VALUES
           ($1, $2, $3, $4, 'org:eng', 'dedup.rule', 'ops', 'rights:internal'),
           ($1, $5, $3, $4, 'org:eng', 'dedup.rule', 'ops', 'rights:internal'),
           ($1, $6, $3, $4, 'org:eng', 'policy.key', 'governance', 'rights:internal')`,
        [seed.companyId, memIdA, seed.proposerId, seed.engOrgId, memIdB, policyMemId],
      );

      // Verify all 10 MEMORY_KINDS & 7 EPISTEMIC_TYPES can be inserted cleanly as CANDIDATE,
      // while rejecting invalid kind/epistemic_type/status/version gap/valid_until<=valid_from/bad hash.
      const rev1Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.memory_revision (
           company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
           title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
           valid_from, valid_until, embedding, embedding_index_version, search_tsv
         ) VALUES (
           $1, $2, $3, 1, NULL, 'semantic', 'Fact', 'CANDIDATE',
           'Dedup Policy v1', 'RISC-V vector compiler optimization', $4, 'doc:riscv-1', 'rights:internal', $5,
           $6, $7, $8::vector, 'det-v1-64d', to_tsvector('simple', 'riscv vector compiler optimization')
         )`,
        [
          seed.companyId,
          rev1Id,
          memIdA,
          sha256Hex('RISC-V vector compiler optimization'),
          seed.proposerId,
          validFrom,
          validUntil,
          unitVec64(0, 1),
        ],
      );

      // Reject version chain gaps and invalid previous_version values.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 2, NULL, 'semantic', 'Fact', 'CANDIDATE',
             'Gap', 'text', $4, 'doc:1', 'rights:internal', $5,
             $6, $7::vector, 'det-v1-64d', to_tsvector('simple', 'gap')
           )`,
          [seed.companyId, randomUUID(), memIdA, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(0)],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, 1, 'semantic', 'Fact', 'CANDIDATE',
             'Self prev', 'text', $4, 'doc:1', 'rights:internal', $5,
             $6, $7::vector, 'det-v1-64d', to_tsvector('simple', 'gap')
           )`,
          [seed.companyId, randomUUID(), memIdB, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(0)],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 2, 99, 'semantic', 'Fact', 'CANDIDATE',
             'Wrong prev', 'text', $4, 'doc:1', 'rights:internal', $5,
             $6, $7::vector, 'det-v1-64d', to_tsvector('simple', 'gap')
           )`,
          [seed.companyId, randomUUID(), memIdA, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(0)],
        ),
        { code: '23514' },
      );

      // Reject valid_until <= valid_from.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, valid_until, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, NULL, 'semantic', 'Fact', 'CANDIDATE',
             'Bad window', 'text', $4, 'doc:1', 'rights:internal', $5,
             $6, $6, $7::vector, 'det-v1-64d', to_tsvector('simple', 'bad')
           )`,
          [seed.companyId, randomUUID(), memIdB, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(1)],
        ),
        { code: '23514' },
      );

      // Reject invalid kind, epistemic_type, status, and non-64-hex content_hash.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, NULL, 'invalid_kind', 'Fact', 'CANDIDATE',
             'Bad kind', 'text', $4, 'doc:1', 'rights:internal', $5,
             $6, $7::vector, 'det-v1-64d', to_tsvector('simple', 'bad')
           )`,
          [seed.companyId, randomUUID(), memIdB, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(1)],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, NULL, 'semantic', 'Rumor', 'CANDIDATE',
             'Bad ep', 'text', $4, 'doc:1', 'rights:internal', $5,
             $6, $7::vector, 'det-v1-64d', to_tsvector('simple', 'bad')
           )`,
          [seed.companyId, randomUUID(), memIdB, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(1)],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, NULL, 'semantic', 'Fact', 'BOGUS_STATUS',
             'Bad status', 'text', $4, 'doc:1', 'rights:internal', $5,
             $6, $7::vector, 'det-v1-64d', to_tsvector('simple', 'bad')
           )`,
          [seed.companyId, randomUUID(), memIdB, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(1)],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, NULL, 'semantic', 'Fact', 'CANDIDATE',
             'Bad hash', 'text', 'not-sha256', 'doc:1', 'rights:internal', $4,
             $5, $6::vector, 'det-v1-64d', to_tsvector('simple', 'bad')
           )`,
          [seed.companyId, randomUUID(), memIdB, seed.proposerId, validFrom, unitVec64(1)],
        ),
        { code: '23514' },
      );

      // Reject memory_verification self-review SoD (reviewer == proposer) AND proposer spoofing.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_verification (
             company_id, id, memory_id, verified_version, proposer_principal_id, reviewer_principal_id, verdict
           ) VALUES ($1, $2, $3, 1, $4, $4, 'PASS')`,
          [seed.companyId, randomUUID(), memIdA, seed.proposerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_verification (
             company_id, id, memory_id, verified_version, proposer_principal_id, reviewer_principal_id, verdict
           ) VALUES ($1, $2, $3, 1, $4, $5, 'PASS')`,
          [seed.companyId, randomUUID(), memIdA, seed.founderId, seed.reviewerId],
        ),
        { code: '23503' },
      );

      // Insert valid independent verification for memIdA v1 plus FAIL and UNKNOWN verifications.
      const verifAId = randomUUID();
      const verifFailId = randomUUID();
      const verifUnknownId = randomUUID();
      await pool.query(
        `INSERT INTO opc.memory_verification (
           company_id, id, memory_id, verified_version, proposer_principal_id, reviewer_principal_id, verdict, notes
         ) VALUES
           ($1, $2, $3, 1, $4, $5, 'PASS', 'Verified independently'),
           ($1, $6, $3, 1, $4, $5, 'FAIL', 'Failed verification'),
           ($1, $7, $3, 1, $4, $5, 'UNKNOWN', 'Ambiguous verification')`,
        [seed.companyId, verifAId, memIdA, seed.proposerId, seed.reviewerId, verifFailId, verifUnknownId],
      );

      // Reject UPDATE/DELETE on memory_verification.
      await expectPgError(
        pool.query("UPDATE opc.memory_verification SET verdict = 'FAIL' WHERE id = $1", [verifAId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.memory_verification WHERE id = $1', [verifAId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // Reject VERIFIED/PROMOTED without verification_id & verified_version, mismatched verification null-pair,
      // and FAIL/UNKNOWN verification linked to VERIFIED or PROMOTED!
      for (const gatedStatus of ['VERIFIED', 'PROMOTED'] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.memory_revision (
               company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
               title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
               valid_from, verification_id, verified_version, embedding, embedding_index_version, search_tsv
             ) VALUES (
               $1, $2, $3, 2, 1, 'semantic', 'Fact', $4,
               'Unverified', 'text', $5, 'doc:riscv-1', 'rights:internal', $6,
               $7, NULL, NULL, $8::vector, 'det-v1-64d', to_tsvector('simple', 'text')
             )`,
            [seed.companyId, randomUUID(), memIdA, gatedStatus, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(0)],
          ),
          { code: '23514' },
        );

        for (const badVerifId of [verifFailId, verifUnknownId]) {
          await expectPgError(
            pool.query(
              `INSERT INTO opc.memory_revision (
                 company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
                 title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
                 valid_from, verification_id, verified_version, embedding, embedding_index_version, search_tsv
               ) VALUES (
                 $1, $2, $3, 2, 1, 'semantic', 'Fact', $4,
                 'Non-PASS verification', 'text', $5, 'doc:riscv-1', 'rights:internal', $6,
                 $7, $8, 1, $9::vector, 'det-v1-64d', to_tsvector('simple', 'text')
               )`,
              [
                seed.companyId,
                randomUUID(),
                memIdA,
                gatedStatus,
                sha256Hex('text'),
                seed.proposerId,
                validFrom,
                badVerifId,
                unitVec64(0),
              ],
            ),
            { code: '23503', constraint: 'fk_memory_revision_verification_scope' },
          );
        }
      }

      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, verification_id, verified_version, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 2, 1, 'semantic', 'Fact', 'VERIFIED',
             'Missing verified_version', 'text', $4, 'doc:riscv-1', 'rights:internal', $5,
             $6, $7, NULL, $8::vector, 'det-v1-64d', to_tsvector('simple', 'text')
           )`,
          [
            seed.companyId,
            randomUUID(),
            memIdA,
            sha256Hex('text'),
            seed.proposerId,
            validFrom,
            verifAId,
            unitVec64(0),
          ],
        ),
        { code: '23514' },
      );

      // Insert Policy candidate v1 + verification, then verify PROMOTED is STILL BANNED for Policy epistemic_type!
      await pool.query(
        `INSERT INTO opc.memory_revision (
           company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
           title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
           valid_from, embedding, embedding_index_version, search_tsv
         ) VALUES (
           $1, $2, $3, 1, NULL, 'decision', 'Policy', 'CANDIDATE',
           'Policy Draft', 'Only humans govern policy', $4, 'doc:pol-1', 'rights:internal', $5,
           $6, $7::vector, 'det-v1-64d', to_tsvector('simple', 'policy')
         )`,
        [seed.companyId, randomUUID(), policyMemId, sha256Hex('policy'), seed.proposerId, validFrom, unitVec64(2)],
      );
      const policyVerifId = randomUUID();
      await pool.query(
        `INSERT INTO opc.memory_verification (
           company_id, id, memory_id, verified_version, proposer_principal_id, reviewer_principal_id, verdict
         ) VALUES ($1, $2, $3, 1, $4, $5, 'PASS')`,
        [seed.companyId, policyVerifId, policyMemId, seed.proposerId, seed.reviewerId],
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, verification_id, verified_version, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 2, 1, 'decision', 'Policy', 'PROMOTED',
             'Policy Promoted Forbidden', 'Only humans govern policy', $4, 'doc:pol-1', 'rights:internal', $5,
             $6, $7, 1, $8::vector, 'det-v1-64d', to_tsvector('simple', 'policy')
           )`,
          [
            seed.companyId,
            randomUUID(),
            policyMemId,
            sha256Hex('policy'),
            seed.proposerId,
            validFrom,
            policyVerifId,
            unitVec64(2),
          ],
        ),
        { code: '23514' },
      );

      // Promote memIdA v2 cleanly and update memory_head.
      const rev2Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.memory_revision (
           company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
           title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
           valid_from, valid_until, verification_id, verified_version, embedding, embedding_index_version, search_tsv
         ) VALUES (
           $1, $2, $3, 2, 1, 'semantic', 'Fact', 'PROMOTED',
           'Dedup Policy v1', 'RISC-V vector compiler optimization', $4, 'doc:riscv-1', 'rights:internal', $5,
           $6, $7, $8, 1, $9::vector, 'det-v1-64d', to_tsvector('simple', 'riscv vector compiler optimization')
         )`,
        [
          seed.companyId,
          rev2Id,
          memIdA,
          sha256Hex('RISC-V vector compiler optimization'),
          seed.proposerId,
          validFrom,
          validUntil,
          verifAId,
          unitVec64(0, 1),
        ],
      );
      // memory_head rejects latest_status mismatched from revision at current_version!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_head (company_id, memory_id, current_version, latest_status)
           VALUES ($1, $2, 2, 'CANDIDATE')`,
          [seed.companyId, memIdA],
        ),
        { code: '23503' },
      );
      await pool.query(
        `INSERT INTO opc.memory_head (company_id, memory_id, current_version, latest_status)
         VALUES ($1, $2, 2, 'PROMOTED')`,
        [seed.companyId, memIdA],
      );

      // Reject UPDATE/DELETE on memory_revision.
      await expectPgError(
        pool.query("UPDATE opc.memory_revision SET status = 'DELETED' WHERE id = $1", [rev2Id]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.memory_revision WHERE id = $1', [rev2Id]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // Verify pgvector cosine distance <=> and tsvector @@ queries work on memory_revision.
      await pool.query(
        `INSERT INTO opc.memory_revision (
           company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
           title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
           valid_from, embedding, embedding_index_version, search_tsv
         ) VALUES (
           $1, $2, $3, 1, NULL, 'semantic', 'Fact', 'CANDIDATE',
           'Bilingual ZH', '新闻去重与预算审计策略', $4, 'doc:zh-1', 'rights:internal', $5,
           $6, $7::vector, 'det-v1-64d', to_tsvector('simple', '新闻 去重 预算 审计')
         )`,
        [seed.companyId, randomUUID(), memIdB, sha256Hex('新闻去重与预算审计策略'), seed.proposerId, validFrom, unitVec64(10)],
      );

      const vecRes = await pool.query<{ memory_id: string; dist: number }>(
        `SELECT memory_id, (embedding <=> $2::vector) AS dist
         FROM opc.memory_revision
         WHERE company_id = $1 AND embedding_index_version = 'det-v1-64d'
         ORDER BY embedding <=> $2::vector ASC
         LIMIT 1`,
        [seed.companyId, unitVec64(0, 1)],
      );
      expect(vecRes.rows[0]?.memory_id).toBe(memIdA);
      expect(vecRes.rows[0]?.dist).toBeLessThan(0.01);

      const ftsRes = await pool.query<{ memory_id: string }>(
        `SELECT DISTINCT memory_id
         FROM opc.memory_revision
         WHERE company_id = $1
           AND status = 'PROMOTED'
           AND search_tsv @@ to_tsquery('simple', 'riscv & compiler')`,
        [seed.companyId],
      );
      expect(ftsRes.rows.map((r) => r.memory_id)).toEqual([memIdA]);

      // Reject cross-memory verification spoofing on PROMOTED revision.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, verification_id, verified_version, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 2, 1, 'semantic', 'Fact', 'PROMOTED',
             'Spoofed verif', '新闻去重与预算审计策略', $4, 'doc:zh-1', 'rights:internal', $5,
             $6, $7, 1, $8::vector, 'det-v1-64d', to_tsvector('simple', '新闻 去重')
           )`,
          [
            seed.companyId,
            randomUUID(),
            memIdB,
            sha256Hex('新闻去重与预算审计策略'),
            seed.proposerId,
            validFrom,
            verifAId,
            unitVec64(10),
          ],
        ),
        { code: '23503', constraint: 'fk_memory_revision_verification_scope' },
      );

      // Re-running 0003 DDL against a populated database remains 100% idempotent.
      const migration0003Sql = await readFile(
        join(REPO_MIGRATIONS_DIR, '0003_m3_memory_capability_evolution.sql'),
        'utf8',
      );
      await expect(pool.query(migration0003Sql)).resolves.toBeDefined();

      // memory_revocation: CHECK (memory_id IS NOT NULL OR source_ref IS NOT NULL) and immutability trigger.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_revocation (
             company_id, id, target_ref, memory_id, source_ref, revoked_by_principal_id,
             reason, revocation_epoch, impact_complete, impacted_count
           ) VALUES ($1, $2, 'empty', NULL, NULL, $3, 'none', 1, true, 0)`,
          [seed.companyId, randomUUID(), seed.approverId],
        ),
        { code: '23514' },
      );

      const revocId = randomUUID();
      await pool.query(
        `INSERT INTO opc.memory_revocation (
           company_id, id, target_ref, memory_id, source_ref, revoked_by_principal_id,
           reason, revocation_epoch, impact_complete, impacted_count, impacted_refs_json
         ) VALUES ($1, $2, 'doc:riscv-1', NULL, 'doc:riscv-1', $3, 'Source retracted', 1, true, 1, '["mem:1"]'::jsonb)`,
        [seed.companyId, revocId, seed.approverId],
      );
      await expectPgError(
        pool.query("UPDATE opc.memory_revocation SET reason = 'tamper' WHERE id = $1", [revocId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.memory_revocation WHERE id = $1', [revocId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // memory_conflict: rejects self-conflict, symmetric OPEN duplicate pair, RESOLVED without resolver, and allows post-RESOLVED reopen.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_conflict (
             company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b
           ) VALUES ($1, $2, 'org:eng', 'dedup.rule', $3, $3)`,
          [seed.companyId, randomUUID(), memIdA],
        ),
        { code: '23514' },
      );

      const conflictId = randomUUID();
      await pool.query(
        `INSERT INTO opc.memory_conflict (
           company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b, status
         ) VALUES ($1, $2, 'org:eng', 'dedup.rule', $3, $4, 'OPEN')`,
        [seed.companyId, conflictId, memIdA, memIdB],
      );

      // Reversed order (B, A) while OPEN must collide on symmetric partial unique index!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_conflict (
             company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b, status
           ) VALUES ($1, $2, 'org:eng', 'dedup.rule', $3, $4, 'OPEN')`,
          [seed.companyId, randomUUID(), memIdB, memIdA],
        ),
        { code: '23505' },
      );

      // Resolving without resolved_by_principal_id / resolved_at fails CHECK.
      await expectPgError(
        pool.query("UPDATE opc.memory_conflict SET status = 'RESOLVED' WHERE id = $1", [conflictId]),
        { code: '23514' },
      );

      await expect(
        pool.query(
          `UPDATE opc.memory_conflict
           SET status = 'RESOLVED', winning_memory_id = $2, resolution_note = 'A wins',
               resolved_by_principal_id = $3, resolved_at = clock_timestamp()
           WHERE id = $1`,
          [conflictId, memIdA, seed.approverId],
        ),
      ).resolves.toBeDefined();

      // After RESOLVED, opening a fresh conflict for the same pair is allowed!
      await expect(
        pool.query(
          `INSERT INTO opc.memory_conflict (
             company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b, status
           ) VALUES ($1, $2, 'org:eng', 'dedup.rule', $3, $4, 'OPEN')`,
          [seed.companyId, randomUUID(), memIdB, memIdA],
        ),
      ).resolves.toBeDefined();

      // asset_lineage_edge: rejects self-edge, duplicate edge, and UPDATE/DELETE.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.asset_lineage_edge (
             company_id, id, source_ref, target_ref, relation, created_by_principal_id
           ) VALUES ($1, $2, 'mem:a', 'mem:a', 'DERIVED_FROM', $3)`,
          [seed.companyId, randomUUID(), seed.proposerId],
        ),
        { code: '23514' },
      );

      const edgeId = randomUUID();
      await pool.query(
        `INSERT INTO opc.asset_lineage_edge (
           company_id, id, source_ref, target_ref, relation, created_by_principal_id
         ) VALUES ($1, $2, 'skill:dedup', 'doc:riscv-1', 'DERIVED_FROM', $3)`,
        [seed.companyId, edgeId, seed.proposerId],
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.asset_lineage_edge (
             company_id, id, source_ref, target_ref, relation, created_by_principal_id
           ) VALUES ($1, $2, 'skill:dedup', 'doc:riscv-1', 'DERIVED_FROM', $3)`,
          [seed.companyId, randomUUID(), seed.proposerId],
        ),
        { code: '23505' },
      );
      await expectPgError(
        pool.query("UPDATE opc.asset_lineage_edge SET relation = 'USES' WHERE id = $1", [edgeId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.asset_lineage_edge WHERE id = $1', [edgeId]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // Verify all 10 MEMORY_KINDS, 7 EPISTEMIC_TYPES, 6 MEMORY_STATUSES, and 6 LINEAGE_RELATIONS insert cleanly.
      const statusMemId = randomUUID();
      await pool.query(
        `INSERT INTO opc.memory_identity (
           company_id, id, owner_principal_id, org_id, scope_ref, purpose, rights_ref
         ) VALUES ($1, $2, $3, $4, 'org:eng', 'ops', 'rights:internal')`,
        [seed.companyId, statusMemId, seed.proposerId, seed.engOrgId],
      );
      await pool.query(
        `INSERT INTO opc.memory_revision (
           company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
           title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
           valid_from, embedding, embedding_index_version, search_tsv
         ) VALUES (
           $1, $2, $3, 1, NULL, 'semantic', 'Fact', 'CANDIDATE',
           'Status chain', 'text', $4, 'doc:st', 'rights:internal', $5,
           $6, $7::vector, 'det-v1-64d', to_tsvector('simple', 'text')
         )`,
        [seed.companyId, randomUUID(), statusMemId, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(0)],
      );
      const statusVerifId = randomUUID();
      await pool.query(
        `INSERT INTO opc.memory_verification (
           company_id, id, memory_id, verified_version, proposer_principal_id, reviewer_principal_id, verdict
         ) VALUES ($1, $2, $3, 1, $4, $5, 'PASS')`,
        [seed.companyId, statusVerifId, statusMemId, seed.proposerId, seed.reviewerId],
      );
      const remainingStatuses = ['VERIFIED', 'PROMOTED', 'INVALIDATED', 'ARCHIVED', 'DELETED'] as const;
      for (let idx = 0; idx < remainingStatuses.length; idx += 1) {
        const st = remainingStatuses[idx]!;
        const ver = idx + 2;
        const needsVerif = st === 'VERIFIED' || st === 'PROMOTED';
        await pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, verification_id, verified_version, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, $4, $5, 'semantic', 'Fact', $6,
             'Status chain', 'text', $7, 'doc:st', 'rights:internal', $8,
             $9, $10, $11, $12::vector, 'det-v1-64d', to_tsvector('simple', 'text')
           )`,
          [
            seed.companyId,
            randomUUID(),
            statusMemId,
            ver,
            ver - 1,
            st,
            sha256Hex('text'),
            seed.proposerId,
            validFrom,
            needsVerif ? statusVerifId : null,
            needsVerif ? 1 : null,
            unitVec64(0),
          ],
        );
      }
      for (const kind of MEMORY_KINDS) {
        const kMemId = randomUUID();
        await pool.query(
          `INSERT INTO opc.memory_identity (
             company_id, id, owner_principal_id, org_id, scope_ref, purpose, rights_ref
           ) VALUES ($1, $2, $3, $4, 'org:eng', 'ops', 'rights:internal')`,
          [seed.companyId, kMemId, seed.proposerId, seed.engOrgId],
        );
        await pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, NULL, $4, 'Fact', 'CANDIDATE',
             'Kind', 'text', $5, 'doc:kind', 'rights:internal', $6,
             $7, $8::vector, 'det-v1-64d', to_tsvector('simple', 'text')
           )`,
          [seed.companyId, randomUUID(), kMemId, kind, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(0)],
        );
      }
      for (const ep of EPISTEMIC_TYPES) {
        const epMemId = randomUUID();
        await pool.query(
          `INSERT INTO opc.memory_identity (
             company_id, id, owner_principal_id, org_id, scope_ref, purpose, rights_ref
           ) VALUES ($1, $2, $3, $4, 'org:eng', 'ops', 'rights:internal')`,
          [seed.companyId, epMemId, seed.proposerId, seed.engOrgId],
        );
        await pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, NULL, 'semantic', $4, 'CANDIDATE',
             'Epistemic', 'text', $5, 'doc:ep', 'rights:internal', $6,
             $7, $8::vector, 'det-v1-64d', to_tsvector('simple', 'text')
           )`,
          [seed.companyId, randomUUID(), epMemId, ep, sha256Hex('text'), seed.proposerId, validFrom, unitVec64(0)],
        );
      }
      for (const rel of LINEAGE_RELATIONS) {
        await pool.query(
          `INSERT INTO opc.asset_lineage_edge (
             company_id, id, source_ref, target_ref, relation, created_by_principal_id
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [seed.companyId, randomUUID(), `src:${rel}`, `dst:${rel}`, rel, seed.proposerId],
        );
      }

      // Verify all enum constants compile & align (runtime sanity check over all arrays).
      expect(MEMORY_KINDS).toHaveLength(10);
      expect(EPISTEMIC_TYPES).toHaveLength(7);
      expect(MEMORY_STATUSES).toHaveLength(6);
      expect(LINEAGE_RELATIONS).toHaveLength(6);
    });
  });

  it('enforces capability_identity/version 8 kinds, Knowledge non-executability, evaluation SoD, profile metric sample conservation, capability_head invariants, and guarded mutation & quarantine non-resurrection', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM3Core(pool);
      const specHash = sha256Hex('cap-spec-v1');
      const datasetHash = sha256Hex('dataset-v1');
      const rubricHash = sha256Hex('rubric-v1');

      // All 8 CAPABILITY_KINDS register cleanly.
      for (const kind of CAPABILITY_KINDS) {
        await expect(
          pool.query(
            `INSERT INTO opc.capability_identity (
               company_id, id, slug, kind, owner_org_id, owner_principal_id, description
             ) VALUES ($1, $2, $3, $4, $5, $6, 'kind test')`,
            [
              seed.companyId,
              randomUUID(),
              `slug-${kind.toLowerCase()}`,
              kind,
              seed.engOrgId,
              seed.proposerId,
            ],
          ),
        ).resolves.toBeDefined();
      }

      // Knowledge capability_version MUST NOT have executable=true.
      const knowledgeCapId = randomUUID();
      await pool.query(
        `INSERT INTO opc.capability_identity (
           company_id, id, slug, kind, owner_org_id, owner_principal_id
         ) VALUES ($1, $2, 'knowledge-pack', 'Knowledge', $3, $4)`,
        [seed.companyId, knowledgeCapId, seed.engOrgId, seed.proposerId],
      );
      await expect(
        pool.query(
          `INSERT INTO opc.capability_version (
             company_id, id, capability_id, version, kind, producer_principal_id,
             content_hash, spec_json
           ) VALUES ($1, $2, $3, 1, 'Knowledge', $4, $5, '{"executable": false}'::jsonb)`,
          [seed.companyId, randomUUID(), knowledgeCapId, seed.proposerId, specHash],
        ),
      ).resolves.toBeDefined();

      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_version (
             company_id, id, capability_id, version, kind, producer_principal_id,
             content_hash, spec_json
           ) VALUES ($1, $2, $3, 2, 'Knowledge', $4, $5, '{"executable": true}'::jsonb)`,
          [seed.companyId, randomUUID(), knowledgeCapId, seed.proposerId, specHash],
        ),
        { code: '23514' },
      );

      // Register Tool capability + reject direct INSERT of non-DRAFT or pre-evaluated/quarantined capability_version!
      const toolCapId = randomUUID();
      const toolVerId = randomUUID();
      const toolVer2Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.capability_identity (
           company_id, id, slug, kind, owner_org_id, owner_principal_id
         ) VALUES ($1, $2, 'news-deduper', 'Tool', $3, $4)`,
        [seed.companyId, toolCapId, seed.engOrgId, seed.proposerId],
      );

      for (const badStatus of ['ACTIVE', 'CANARY', 'EVALUATING'] as const) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.capability_version (
               company_id, id, capability_id, version, kind, status, producer_principal_id,
               content_hash, spec_json
             ) VALUES ($1, $2, $3, 1, 'Tool', $4, $5, $6, '{"executable": true}'::jsonb)`,
            [seed.companyId, randomUUID(), toolCapId, badStatus, seed.proposerId, specHash],
          ),
          { code: 'P0001' },
        );
      }
      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_version (
             company_id, id, capability_id, version, kind, status, producer_principal_id,
             content_hash, spec_json, quarantined_at, quarantined_at_seq
           ) VALUES ($1, $2, $3, 1, 'Tool', 'DRAFT', $4, $5, '{"executable": true}'::jsonb, clock_timestamp(), 1)`,
          [seed.companyId, randomUUID(), toolCapId, seed.proposerId, specHash],
        ),
        { code: 'P0001' },
      );

      await pool.query(
        `INSERT INTO opc.capability_version (
           company_id, id, capability_id, version, kind, status, producer_principal_id,
           content_hash, spec_json, worst_case_cost_micro_usd
         ) VALUES
           ($1, $2, $3, 1, 'Tool', 'DRAFT', $4, $5, '{"executable": true}'::jsonb, 1500),
           ($1, $6, $3, 2, 'Tool', 'DRAFT', $4, $5, '{"executable": true}'::jsonb, 1200)`,
        [seed.companyId, toolVerId, toolCapId, seed.proposerId, specHash, toolVer2Id],
      );

      // Guarded trigger rejects DELETE and immutable column mutations.
      await expectPgError(
        pool.query('DELETE FROM opc.capability_version WHERE id = $1', [toolVerId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.capability_version SET content_hash = $2 WHERE id = $1`,
          [toolVerId, sha256Hex('tamper')],
        ),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query(
          `UPDATE opc.capability_version SET worst_case_cost_micro_usd = 0 WHERE id = $1`,
          [toolVerId],
        ),
        { code: 'P0001' },
      );

      // Guarded trigger rejects illegal status transition DRAFT -> ACTIVE or DRAFT -> CANARY.
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'ACTIVE' WHERE id = $1", [toolVerId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [toolVerId]),
        { code: 'P0001' },
      );

      // Transition DRAFT -> EVALUATING.
      await pool.query("UPDATE opc.capability_version SET status = 'EVALUATING' WHERE id = $1", [
        toolVerId,
      ]);

      // evaluation_record rejects reviewer == producer (SoD), producer spoofing, invalid verdict, and UPDATE/DELETE,
      // and stamp_evaluation_record() overwrites caller-supplied backdated created_at / fake eval_seq.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.evaluation_record (
             company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
             dataset_ref, dataset_hash, rubric_hash, verdict
           ) VALUES ($1, $2, $3, $4, $4, 'holdout:v1', $5, $6, 'PASS')`,
          [seed.companyId, randomUUID(), toolVerId, seed.proposerId, datasetHash, rubricHash],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.evaluation_record (
             company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
             dataset_ref, dataset_hash, rubric_hash, verdict
           ) VALUES ($1, $2, $3, $4, $5, 'holdout:v1', $6, $7, 'PASS')`,
          [seed.companyId, randomUUID(), toolVerId, seed.founderId, seed.reviewerId, datasetHash, rubricHash],
        ),
        { code: '23503' },
      );

      const eval1Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.evaluation_record (
           company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
           dataset_ref, dataset_hash, rubric_hash, verdict, eval_seq, created_at
         ) VALUES ($1, $2, $3, $4, $5, 'holdout:v1', $6, $7, 'PASS', 999999999, '2000-01-01T00:00:00Z')`,
        [seed.companyId, eval1Id, toolVerId, seed.proposerId, seed.reviewerId, datasetHash, rubricHash],
      );
      const stampedEval1 = await pool.query<{ eval_seq: string; year: number }>(
        'SELECT eval_seq::text, EXTRACT(YEAR FROM created_at)::int AS year FROM opc.evaluation_record WHERE id = $1',
        [eval1Id],
      );
      expect(BigInt(stampedEval1.rows[0]!.eval_seq)).toBeLessThan(999999999n);
      expect(stampedEval1.rows[0]!.year).toBeGreaterThanOrEqual(2025);

      const evalVer2Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.evaluation_record (
           company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
           dataset_ref, dataset_hash, rubric_hash, verdict
         ) VALUES ($1, $2, $3, $4, $5, 'holdout:v1', $6, $7, 'PASS')`,
        [seed.companyId, evalVer2Id, toolVer2Id, seed.proposerId, seed.reviewerId, datasetHash, rubricHash],
      );
      await expectPgError(
        pool.query("UPDATE opc.evaluation_record SET verdict = 'FAIL' WHERE id = $1", [eval1Id]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.evaluation_record WHERE id = $1', [eval1Id]),
        { code: 'P0001', message: /immutable fact cannot be modified or deleted/ },
      );

      // capability_profile_metric enforces sample conservation and cross-version evaluation_id FK anchoring.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_profile_metric (
             company_id, id, capability_version_id, evaluation_id, sample_size, observed_passes, unknown_count
           ) VALUES ($1, $2, $3, $4, 10, 8, 3)`,
          [seed.companyId, randomUUID(), toolVerId, eval1Id],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_profile_metric (
             company_id, id, capability_version_id, evaluation_id, sample_size, observed_passes, unknown_count
           ) VALUES ($1, $2, $3, $4, 10, 0, 11)`,
          [seed.companyId, randomUUID(), toolVerId, eval1Id],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_profile_metric (
             company_id, id, capability_version_id, evaluation_id, sample_size, observed_passes, unknown_count
           ) VALUES ($1, $2, $3, $4, 10, 10, 0)`,
          [seed.companyId, randomUUID(), toolVerId, evalVer2Id],
        ),
        { code: '23503' },
      );
      const metricId = randomUUID();
      await pool.query(
        `INSERT INTO opc.capability_profile_metric (
           company_id, id, capability_version_id, evaluation_id, sample_size, observed_passes, unknown_count, p95_latency_ms, avg_cost_micro_usd
         ) VALUES ($1, $2, $3, $4, 10, 8, 2, 120, 450)`,
        [seed.companyId, metricId, toolVerId, eval1Id],
      );
      await expectPgError(
        pool.query('UPDATE opc.capability_profile_metric SET observed_passes = 10 WHERE id = $1', [metricId]),
        { code: 'P0001' },
      );

      // Cannot enter CANARY without last_evaluation_id.
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [toolVerId]),
        { code: 'P0001' },
      );

      // Same-status update during EVALUATING sets last_evaluation_id, then CANARY -> ACTIVE succeeds.
      await pool.query(
        'UPDATE opc.capability_version SET last_evaluation_id = $2 WHERE id = $1',
        [toolVerId, eval1Id],
      );
      await pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [
        toolVerId,
      ]);
      await pool.query("UPDATE opc.capability_version SET status = 'ACTIVE' WHERE id = $1", [
        toolVerId,
      ]);

      // capability_release is immutable and anchors evaluation_id to capability_version_id.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_release (
             company_id, id, capability_id, capability_version_id, version, evaluation_id, approver_principal_id, action, reason
           ) VALUES ($1, $2, $3, $4, 1, $5, $6, 'PROMOTE', 'Mismatched eval')`,
          [seed.companyId, randomUUID(), toolCapId, toolVerId, evalVer2Id, seed.approverId],
        ),
        { code: '23503' },
      );
      const releaseId = randomUUID();
      await pool.query(
        `INSERT INTO opc.capability_release (
           company_id, id, capability_id, capability_version_id, version, evaluation_id, approver_principal_id, action, reason
         ) VALUES ($1, $2, $3, $4, 1, $5, $6, 'PROMOTE', 'Initial promotion')`,
        [seed.companyId, releaseId, toolCapId, toolVerId, eval1Id, seed.approverId],
      );
      await expectPgError(
        pool.query("UPDATE opc.capability_release SET action = 'REVOKE' WHERE id = $1", [releaseId]),
        { code: 'P0001' },
      );

      // capability_head enforces (enabled = true AND quarantined = true) ban, active_version_id parity, and 4-column version match.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_head (
             company_id, capability_id, active_version_id, active_version, enabled, quarantined
           ) VALUES ($1, $2, $3, 1, true, true)`,
          [seed.companyId, toolCapId, toolVerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_head (
             company_id, capability_id, active_version_id, active_version, enabled, quarantined
           ) VALUES ($1, $2, NULL, NULL, true, false)`,
          [seed.companyId, toolCapId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_head (
             company_id, capability_id, active_version_id, active_version, enabled, quarantined
           ) VALUES ($1, $2, $3, NULL, false, false)`,
          [seed.companyId, toolCapId, toolVerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.capability_head (
             company_id, capability_id, active_version_id, active_version, enabled, quarantined
           ) VALUES ($1, $2, $3, 2, true, false)`,
          [seed.companyId, toolCapId, toolVerId],
        ),
        { code: '23503' },
      );
      await pool.query(
        `INSERT INTO opc.capability_head (
           company_id, capability_id, active_version_id, active_version, enabled, quarantined
         ) VALUES ($1, $2, NULL, NULL, false, false)`,
        [seed.companyId, toolCapId],
      );
      await expect(
        pool.query(
          `UPDATE opc.capability_head
           SET active_version_id = $3, active_version = 1, enabled = true, quarantined = false
           WHERE company_id = $1 AND capability_id = $2`,
          [seed.companyId, toolCapId, toolVerId],
        ),
      ).resolves.toBeDefined();
      await expect(
        pool.query(
          `UPDATE opc.capability_head
           SET enabled = false, quarantined = true
           WHERE company_id = $1 AND capability_id = $2`,
          [seed.companyId, toolCapId],
        ),
      ).resolves.toBeDefined();

      // Quarantine ACTIVE -> QUARANTINED: trigger automatically records last_quarantined_eval_id = eval1Id!
      await pool.query("UPDATE opc.capability_version SET status = 'QUARANTINED' WHERE id = $1", [
        toolVerId,
      ]);
      const qRow = await pool.query<{ last_quarantined_eval_id: string | null }>(
        'SELECT last_quarantined_eval_id FROM opc.capability_version WHERE id = $1',
        [toolVerId],
      );
      expect(qRow.rows[0]?.last_quarantined_eval_id).toBe(eval1Id);

      // Cannot bypass EVALUATING from QUARANTINED -> ACTIVE/CANARY, and cannot clear last_quarantined_eval_id.
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'ACTIVE' WHERE id = $1", [toolVerId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [toolVerId]),
        { code: 'P0001' },
      );

      // Re-enter EVALUATING, verify resurrection with old eval1Id AND manual quarantine metadata edits fail!
      await pool.query("UPDATE opc.capability_version SET status = 'EVALUATING' WHERE id = $1", [
        toolVerId,
      ]);
      await expectPgError(
        pool.query('UPDATE opc.capability_version SET last_quarantined_eval_id = NULL WHERE id = $1', [
          toolVerId,
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('UPDATE opc.capability_version SET quarantined_at_seq = NULL WHERE id = $1', [
          toolVerId,
        ]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [toolVerId]),
        { code: 'P0001', message: /post-quarantine evaluation/ },
      );

      // Record brand-new post-quarantine FAIL and UNKNOWN evaluations and ensure CANARY is blocked for both.
      const evalFailId = randomUUID();
      const evalUnknownId = randomUUID();
      await pool.query(
        `INSERT INTO opc.evaluation_record (
           company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
           dataset_ref, dataset_hash, rubric_hash, verdict
         ) VALUES
           ($1, $2, $3, $4, $5, 'holdout:v2', $6, $7, 'FAIL'),
           ($1, $8, $3, $4, $5, 'holdout:v2', $6, $7, 'UNKNOWN')`,
        [seed.companyId, evalFailId, toolVerId, seed.proposerId, seed.reviewerId, datasetHash, rubricHash, evalUnknownId],
      );
      await pool.query('UPDATE opc.capability_version SET last_evaluation_id = $2 WHERE id = $1', [
        toolVerId,
        evalFailId,
      ]);
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [toolVerId]),
        { code: 'P0001', message: /verdict FAIL/ },
      );
      await pool.query('UPDATE opc.capability_version SET last_evaluation_id = $2 WHERE id = $1', [
        toolVerId,
        evalUnknownId,
      ]);
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [toolVerId]),
        { code: 'P0001', message: /verdict UNKNOWN/ },
      );

      // NULL-eval quarantine + spare pre-quarantine PASS eval resurrection MUST fail via monotonic eval_seq!
      await pool.query("UPDATE opc.capability_version SET status = 'EVALUATING' WHERE id = $1", [
        toolVer2Id,
      ]);
      await pool.query("UPDATE opc.capability_version SET status = 'QUARANTINED' WHERE id = $1", [
        toolVer2Id,
      ]);
      await pool.query("UPDATE opc.capability_version SET status = 'EVALUATING' WHERE id = $1", [
        toolVer2Id,
      ]);
      await pool.query('UPDATE opc.capability_version SET last_evaluation_id = $2 WHERE id = $1', [
        toolVer2Id,
        evalVer2Id,
      ]);
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [toolVer2Id]),
        { code: 'P0001', message: /pre-quarantine evaluation/ },
      );

      const postQuarantineVer2EvalId = randomUUID();
      await pool.query(
        `INSERT INTO opc.evaluation_record (
           company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
           dataset_ref, dataset_hash, rubric_hash, verdict
         ) VALUES ($1, $2, $3, $4, $5, 'holdout:v2', $6, $7, 'PASS')`,
        [seed.companyId, postQuarantineVer2EvalId, toolVer2Id, seed.proposerId, seed.reviewerId, datasetHash, rubricHash],
      );
      await pool.query('UPDATE opc.capability_version SET last_evaluation_id = $2 WHERE id = $1', [
        toolVer2Id,
        postQuarantineVer2EvalId,
      ]);
      await expect(
        pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [toolVer2Id]),
      ).resolves.toBeDefined();

      // Record a brand-new post-quarantine PASS evaluation -> CANARY -> ACTIVE succeeds!
      const eval2Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.evaluation_record (
           company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
           dataset_ref, dataset_hash, rubric_hash, verdict
         ) VALUES ($1, $2, $3, $4, $5, 'holdout:v2', $6, $7, 'PASS')`,
        [seed.companyId, eval2Id, toolVerId, seed.proposerId, seed.reviewerId, datasetHash, rubricHash],
      );
      await pool.query('UPDATE opc.capability_version SET last_evaluation_id = $2 WHERE id = $1', [
        toolVerId,
        eval2Id,
      ]);
      await expect(
        pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [toolVerId]),
      ).resolves.toBeDefined();
      await expect(
        pool.query("UPDATE opc.capability_version SET status = 'ACTIVE' WHERE id = $1", [toolVerId]),
      ).resolves.toBeDefined();

      // Cannot swap last_evaluation_id while ACTIVE, and DEPRECATED -> RETIRED is terminal.
      await expectPgError(
        pool.query('UPDATE opc.capability_version SET last_evaluation_id = $2 WHERE id = $1', [
          toolVerId,
          eval1Id,
        ]),
        { code: 'P0001' },
      );
      await pool.query("UPDATE opc.capability_version SET status = 'DEPRECATED' WHERE id = $1", [
        toolVerId,
      ]);
      await pool.query("UPDATE opc.capability_version SET status = 'RETIRED' WHERE id = $1", [
        toolVerId,
      ]);
      await expectPgError(
        pool.query("UPDATE opc.capability_version SET status = 'ACTIVE' WHERE id = $1", [toolVerId]),
        { code: 'P0001' },
      );

      expect(CAPABILITY_VERSION_STATUSES).toHaveLength(8);
      expect(EVALUATION_VERDICTS).toHaveLength(3);
    });
  });

  it('enforces execution_experience, change_proposal/decision SoD, experiment single-BASELINE, unique namespace, immutable assignments/outcomes, and cross-experiment/cross-tenant FK isolation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seed = await seedM3Core(pool);
      const baseHash = sha256Hex('baseline-v1');
      const candHash = sha256Hex('candidate-v1');
      const protoHash = sha256Hex('protocol-v1');
      const holdoutHash = sha256Hex('holdout-v1');
      const rubricHash = sha256Hex('rubric-v1');

      // execution_experience supports SUCCESS & FAILURE, rejects capability_version_id without capability_id, and blocks UPDATE/DELETE.
      const capAId = randomUUID();
      const capAVerId = randomUUID();
      const capBId = randomUUID();
      const capBVerId = randomUUID();
      await pool.query(
        `INSERT INTO opc.capability_identity (
           company_id, id, slug, kind, owner_org_id, owner_principal_id
         ) VALUES
           ($1, $2, 'exp-cap-a', 'Tool', $3, $4),
           ($1, $5, 'exp-cap-b', 'Tool', $3, $4)`,
        [seed.companyId, capAId, seed.engOrgId, seed.proposerId, capBId],
      );
      await pool.query(
        `INSERT INTO opc.capability_version (
           company_id, id, capability_id, version, kind, status, producer_principal_id, content_hash
         ) VALUES
           ($1, $2, $3, 1, 'Tool', 'DRAFT', $4, $5),
           ($1, $6, $7, 1, 'Tool', 'DRAFT', $4, $5)`,
        [seed.companyId, capAVerId, capAId, seed.proposerId, baseHash, capBVerId, capBId],
      );

      await expectPgError(
        pool.query(
          `INSERT INTO opc.execution_experience (
             company_id, id, capability_id, capability_version_id, scope_ref, purpose, rights_ref,
             outcome_kind, summary_text, embedding, embedding_index_version, search_tsv, created_by_principal_id
           ) VALUES (
             $1, $2, NULL, $3, 'org:eng', 'news', 'rights:internal',
             'SUCCESS', 'Missing cap id', $4::vector, 'det-v1-64d', to_tsvector('simple', 'missing'), $5
           )`,
          [seed.companyId, randomUUID(), capAVerId, unitVec64(5), seed.agentId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.execution_experience (
             company_id, id, capability_id, capability_version_id, scope_ref, purpose, rights_ref,
             outcome_kind, summary_text, embedding, embedding_index_version, search_tsv, created_by_principal_id
           ) VALUES (
             $1, $2, $3, $4, 'org:eng', 'news', 'rights:internal',
             'SUCCESS', 'Mismatched cap/ver', $5::vector, 'det-v1-64d', to_tsvector('simple', 'mismatch'), $6
           )`,
          [seed.companyId, randomUUID(), capAId, capBVerId, unitVec64(5), seed.agentId],
        ),
        { code: '23503' },
      );

      const expId = randomUUID();
      await pool.query(
        `INSERT INTO opc.execution_experience (
           company_id, id, org_id, task_id, capability_id, capability_version_id, manifest_id, scope_ref, purpose, rights_ref,
           outcome_kind, summary_text, cost_micro_usd, duration_ms, embedding, embedding_index_version,
           search_tsv, created_by_principal_id
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, 'org:eng', 'news', 'rights:internal',
           'FAILURE', 'Sanitized timeout failure', 25000, 1200, $8::vector, 'det-v1-64d',
           to_tsvector('simple', 'timeout failure'), $9
         )`,
        [
          seed.companyId,
          expId,
          seed.engOrgId,
          seed.taskId,
          capAId,
          capAVerId,
          seed.manifestId,
          unitVec64(5),
          seed.agentId,
        ],
      );
      await expectPgError(
        pool.query("UPDATE opc.execution_experience SET outcome_kind = 'SUCCESS' WHERE id = $1", [expId]),
        { code: 'P0001' },
      );

      // change_proposal rejects evaluator == proposer/implementer and negative cost_cap.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.change_proposal (
             company_id, id, proposer_principal_id, implementer_principal_id, evaluator_principal_id,
             title, target_capability_slug, baseline_hash, cost_cap_micro_usd
           ) VALUES ($1, $2, $3, $4, $3, 'Bad SoD', 'news-deduper', $5, 100000)`,
          [seed.companyId, randomUUID(), seed.proposerId, seed.agentId, baseHash],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.change_proposal (
             company_id, id, proposer_principal_id, implementer_principal_id, evaluator_principal_id,
             title, target_capability_slug, baseline_hash, cost_cap_micro_usd
           ) VALUES ($1, $2, $3, $4, $4, 'Bad SoD 2', 'news-deduper', $5, 100000)`,
          [seed.companyId, randomUUID(), seed.proposerId, seed.agentId, baseHash],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.change_proposal (
             company_id, id, proposer_principal_id, title, target_capability_slug, baseline_hash, cost_cap_micro_usd
           ) VALUES ($1, $2, $3, 'Neg Cap', 'news-deduper', $4, -1)`,
          [seed.companyId, randomUUID(), seed.proposerId, baseHash],
        ),
        { code: '23514' },
      );

      const capAPassEvalId = randomUUID();
      const capAFailEvalId = randomUUID();
      const capBPassEvalId = randomUUID();
      await pool.query(
        `INSERT INTO opc.evaluation_record (
           company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
           dataset_ref, dataset_hash, rubric_hash, verdict
         ) VALUES
           ($1, $2, $3, $4, $5, 'holdout:v1', $6, $7, 'PASS'),
           ($1, $8, $3, $4, $5, 'holdout:v1', $6, $7, 'FAIL'),
           ($1, $9, $10, $4, $5, 'holdout:v1', $6, $7, 'PASS')`,
        [
          seed.companyId,
          capAPassEvalId,
          capAVerId,
          seed.proposerId,
          seed.reviewerId,
          holdoutHash,
          rubricHash,
          capAFailEvalId,
          capBPassEvalId,
          capBVerId,
        ],
      );

      const proposalId = randomUUID();
      await pool.query(
        `INSERT INTO opc.change_proposal (
           company_id, id, proposer_principal_id, implementer_principal_id, evaluator_principal_id,
           title, target_capability_slug, status, baseline_hash, candidate_hash, cost_cap_micro_usd, target_capability_version_id
         ) VALUES ($1, $2, $3, $4, $5, 'News Deduper Skill', 'news-deduper', 'EXPERIMENT', $6, $7, 500000, $8)`,
        [seed.companyId, proposalId, seed.proposerId, seed.agentId, seed.reviewerId, baseHash, candHash, capAVerId],
      );

      // change_decision SQL-level 3-domain SoD trigger rejects proposer/implementer/evaluator collusion,
      // wrong-version evaluation_id, and FAIL evaluation_id on CANARY/PROMOTE!
      for (const colludingDecider of [seed.proposerId, seed.agentId, seed.reviewerId]) {
        await expectPgError(
          pool.query(
            `INSERT INTO opc.change_decision (
               company_id, id, proposal_id, decision, decider_principal_id, baseline_hash_at_decision, evaluation_id, reason
             ) VALUES ($1, $2, $3, 'PROMOTE', $4, $5, $6, 'Collusion')`,
            [seed.companyId, randomUUID(), proposalId, colludingDecider, baseHash, capAPassEvalId],
          ),
          { code: 'P0001', message: /3-domain SoD/ },
        );
      }
      await expectPgError(
        pool.query(
          `INSERT INTO opc.change_decision (
             company_id, id, proposal_id, decision, decider_principal_id, baseline_hash_at_decision, evaluation_id, reason
           ) VALUES ($1, $2, $3, 'CANARY', $4, $5, $6, 'Wrong cap version eval')`,
          [seed.companyId, randomUUID(), proposalId, seed.approverId, baseHash, capBPassEvalId],
        ),
        { code: 'P0001', message: /target_capability_version_id/ },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.change_decision (
             company_id, id, proposal_id, decision, decider_principal_id, baseline_hash_at_decision, evaluation_id, reason
           ) VALUES ($1, $2, $3, 'PROMOTE', $4, $5, $6, 'Failed eval')`,
          [seed.companyId, randomUUID(), proposalId, seed.approverId, baseHash, capAFailEvalId],
        ),
        { code: 'P0001', message: /verdict FAIL/ },
      );

      const decisionId = randomUUID();
      await pool.query(
        `INSERT INTO opc.change_decision (
           company_id, id, proposal_id, decision, decider_principal_id, baseline_hash_at_decision, evaluation_id, reason
         ) VALUES ($1, $2, $3, 'PROMOTE', $4, $5, $6, 'Passed holdout')`,
        [seed.companyId, decisionId, proposalId, seed.approverId, baseHash, capAPassEvalId],
      );
      await expectPgError(
        pool.query("UPDATE opc.change_decision SET decision = 'REJECT' WHERE id = $1", [decisionId]),
        { code: 'P0001' },
      );

      // Even when proposal.evaluator_principal_id is NULL, citing an evaluation_record whose reviewer == decider fails 3-domain SoD!
      const proposalNoEvalId = randomUUID();
      await pool.query(
        `INSERT INTO opc.change_proposal (
           company_id, id, proposer_principal_id, implementer_principal_id, evaluator_principal_id,
           title, target_capability_slug, status, baseline_hash, candidate_hash, cost_cap_micro_usd, target_capability_version_id
         ) VALUES ($1, $2, $3, $4, NULL, 'Unlinked Eval Proposal', 'news-deduper-2', 'EXPERIMENT', $5, $6, 500000, $7)`,
        [seed.companyId, proposalNoEvalId, seed.proposerId, seed.agentId, baseHash, candHash, capAVerId],
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.change_decision (
             company_id, id, proposal_id, decision, decider_principal_id, baseline_hash_at_decision, evaluation_id, reason
           ) VALUES ($1, $2, $3, 'PROMOTE', $4, $5, $6, 'Reviewer self-approval')`,
          [seed.companyId, randomUUID(), proposalNoEvalId, seed.reviewerId, baseHash, capAPassEvalId],
        ),
        { code: 'P0001', message: /evaluation reviewer/ },
      );

      // Experiments 1 & 2 to test single-BASELINE, unique namespace, and cross-experiment FK isolation.
      const experiment1Id = randomUUID();
      const experiment2Id = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment (
           company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash, created_by_principal_id
         ) VALUES
           ($1, $2, 'Exp A/B/C', 'FROZEN', $3, 'holdout:news', $4, $5, $6),
           ($1, $7, 'Exp Second', 'FROZEN', $3, 'holdout:news', $4, $5, $6)`,
        [seed.companyId, experiment1Id, protoHash, holdoutHash, rubricHash, seed.founderId, experiment2Id],
      );

      const armAId = randomUUID();
      const armCId = randomUUID();
      const exp2ArmId = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment_variant (
           company_id, id, experiment_id, arm_code, role, namespace_key, rd_cost_micro_usd, maintenance_cost_micro_usd
         ) VALUES
           ($1, $2, $3, 'A', 'BASELINE', 'ns:exp1:a', 0, 0),
           ($1, $4, $3, 'C', 'VARIANT', 'ns:exp1:c', 120000, 5000),
           ($1, $5, $6, 'A2', 'BASELINE', 'ns:exp2:a', 0, 0)`,
        [seed.companyId, armAId, experiment1Id, armCId, exp2ArmId, experiment2Id],
      );

      // experiment_variant rejects capability_version_id without capability_id and mismatched capability_id/version_id.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.experiment_variant (
             company_id, id, experiment_id, arm_code, role, namespace_key, capability_id, capability_version_id
           ) VALUES ($1, $2, $3, 'BAD_NULL_CAP', 'VARIANT', 'ns:exp1:badnull', NULL, $4)`,
          [seed.companyId, randomUUID(), experiment1Id, capAVerId],
        ),
        { code: '23514' },
      );
      await expectPgError(
        pool.query(
          `INSERT INTO opc.experiment_variant (
             company_id, id, experiment_id, arm_code, role, namespace_key, capability_id, capability_version_id
           ) VALUES ($1, $2, $3, 'BAD_MISMATCH', 'VARIANT', 'ns:exp1:badmis', $4, $5)`,
          [seed.companyId, randomUUID(), experiment1Id, capAId, capBVerId],
        ),
        { code: '23503' },
      );

      // Second BASELINE in experiment1Id must fail partial unique index uq_experiment_single_baseline!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.experiment_variant (
             company_id, id, experiment_id, arm_code, role, namespace_key
           ) VALUES ($1, $2, $3, 'A_DUP', 'BASELINE', 'ns:exp1:adup')`,
          [seed.companyId, randomUUID(), experiment1Id],
        ),
        { code: '23505', constraint: 'uq_experiment_single_baseline' },
      );

      // Duplicate namespace_key in same experiment must fail.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.experiment_variant (
             company_id, id, experiment_id, arm_code, role, namespace_key
           ) VALUES ($1, $2, $3, 'B', 'VARIANT', 'ns:exp1:c')`,
          [seed.companyId, randomUUID(), experiment1Id],
        ),
        { code: '23505' },
      );

      // Cross-experiment variant assignment MUST be rejected by composite FK!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.experiment_assignment (
             company_id, id, experiment_id, variant_id, sample_key
           ) VALUES ($1, $2, $3, $4, 'sample-1')`,
          [seed.companyId, randomUUID(), experiment1Id, exp2ArmId],
        ),
        { code: '23503' },
      );

      const assignAId = randomUUID();
      const assignCId = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment_assignment (
           company_id, id, experiment_id, variant_id, sample_key
         ) VALUES
           ($1, $2, $3, $4, 'sample-1'),
           ($1, $5, $3, $6, 'sample-1')`,
        [seed.companyId, assignAId, experiment1Id, armAId, assignCId, armCId],
      );

      // Immutable assignment cannot be deleted or modified.
      await expectPgError(
        pool.query('DELETE FROM opc.experiment_assignment WHERE id = $1', [assignAId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query("UPDATE opc.experiment_assignment SET sample_key = 'dropped' WHERE id = $1", [assignAId]),
        { code: 'P0001' },
      );

      // Cross-variant outcome tampering (logging armAId's assignment under armCId!) MUST fail composite FK!
      await expectPgError(
        pool.query(
          `INSERT INTO opc.experiment_outcome (
             company_id, id, experiment_id, variant_id, assignment_id, revision, verdict, recorded_by_principal_id
           ) VALUES ($1, $2, $3, $4, $5, 1, 'PASS', $6)`,
          [seed.companyId, randomUUID(), experiment1Id, armCId, assignAId, seed.agentId],
        ),
        { code: '23503' },
      );

      const outcomeId = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment_outcome (
           company_id, id, experiment_id, variant_id, assignment_id, revision, verdict,
           output_sha256, direct_inference_micro_usd, embedding_micro_usd, tool_sandbox_micro_usd,
           retry_failure_micro_usd, verification_micro_usd, duration_ms, human_minutes, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, $4, $5, 1, 'PASS',
           $6, 0, 100, 450, 0, 200, 45, 0, $7
         )`,
        [
          seed.companyId,
          outcomeId,
          experiment1Id,
          armCId,
          assignCId,
          sha256Hex('dedup-out'),
          seed.agentId,
        ],
      );
      await expectPgError(
        pool.query("UPDATE opc.experiment_outcome SET verdict = 'FAIL' WHERE id = $1", [outcomeId]),
        { code: 'P0001' },
      );
      await expectPgError(
        pool.query('DELETE FROM opc.experiment_outcome WHERE id = $1', [outcomeId]),
        { code: 'P0001' },
      );

      // Cross-tenant isolation check: Other Tenant cannot reference Tenant A's principal or capability.
      await expectPgError(
        pool.query(
          `INSERT INTO opc.memory_identity (
             company_id, id, owner_principal_id, scope_ref, purpose, rights_ref
           ) VALUES ($1, $2, $3, 'org:other', 'ops', 'rights:internal')`,
          [seed.otherCompanyId, randomUUID(), seed.proposerId],
        ),
        { code: '23503' },
      );

      expect(CHANGE_PROPOSAL_STATUSES).toHaveLength(7);
      expect(CHANGE_DECISIONS).toHaveLength(4);
      expect(EXPERIMENT_STATUSES).toHaveLength(5);
    });
  });
});
