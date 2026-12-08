import { createHash, randomBytes } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const MIGRATIONS_DIR = resolve(REPO_ROOT, 'migrations');

const DEFAULT_DATABASE_URL = 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev';
const MIGRATION_ADVISORY_LOCK_KEY = '749201843';
const SAFE_DB_IDENTIFIER_REGEX = /^[a-z0-9_]+$/;
const MAX_PG_IDENTIFIER_LENGTH = 63;

const EXPECTED_BASELINE_MIGRATIONS = [
  '0000_phase0_meta.sql',
  '0001_m1_kernel.sql',
  '0002_m2_org_and_hr.sql',
  '0003_m3_memory_capability_evolution.sql',
  '0004_m4_business_ops_and_reliability.sql',
  '0005_m5_maturity_and_continuity.sql',
  '0006_m6_resource_optimization.sql',
  '0007_m7_controlled_self_rd.sql',
  '0008_tier1_tier2_hardening.sql',
  '0009_founder_threads_and_media.sql',
  '0010_orchestration_clarification_replan.sql',
];

const EXPECTED_BASE_TABLE_COUNT = 129;
const EXPECTED_TENANT_SCOPED_TABLE_COUNT = 128;
const EXPECTED_FOREIGN_KEY_COUNT = 499;

function loadPgModule() {
  const kernelPkgUrl = new URL('../packages/kernel/package.json', import.meta.url);
  try {
    return createRequire(kernelPkgUrl)('pg');
  } catch {
    return createRequire(import.meta.url)('pg');
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Migration verification failed: ${message}`);
  }
}

function assertValidDbIdentifier(dbName) {
  assert(
    SAFE_DB_IDENTIFIER_REGEX.test(dbName) && dbName.length <= MAX_PG_IDENTIFIER_LENGTH,
    `Invalid ephemeral PostgreSQL database identifier: "${dbName}"`,
  );
  return dbName;
}

function resolveBaseDatabaseUrl() {
  const candidates = [
    process.env.OPC_TEST_DATABASE_URL,
    process.env.OPC_ADMIN_DATABASE_URL,
    process.env.OPC_DATABASE_URL,
    DEFAULT_DATABASE_URL,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return DEFAULT_DATABASE_URL;
}

function buildUrlForDatabase(baseUrl, dbName) {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function redactDatabaseUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.password) {
    parsed.password = '***';
  }
  return parsed.toString();
}

async function readMigrationFiles(migrationsDir) {
  const dirStats = await stat(migrationsDir);
  assert(dirStats.isDirectory(), `migrationsDir is not a directory: ${migrationsDir}`);

  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const filenames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const unapproved0011 = filenames.filter((name) => /^0011_/i.test(name));
  assert(
    unapproved0011.length === 0,
    `Unapproved 0011 migration(s) detected in migrations/: ${unapproved0011.join(', ')}. ` +
      'Per docs/governance/FOUNDER_DECISIONS.md §6, staged 0011 RLS candidates must remain under docs/migrations/0011_rls_candidate/ until Founder approval.',
  );

  assert(
    filenames.length === EXPECTED_BASELINE_MIGRATIONS.length &&
      filenames.every((name, idx) => name === EXPECTED_BASELINE_MIGRATIONS[idx]),
    `Expected exact baseline migrations [${EXPECTED_BASELINE_MIGRATIONS.join(', ')}], got [${filenames.join(', ')}]`,
  );

  const files = [];
  for (const filename of filenames) {
    const content = await readFile(join(migrationsDir, filename));
    const sha256 = createHash('sha256').update(content).digest('hex');
    files.push({
      filename,
      sha256,
      sql: content.toString('utf8'),
    });
  }
  return files;
}

async function applyMigrationsLikeKernel(pool, files) {
  const client = await pool.connect();
  let destroyClient = false;

  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.opc_schema_migrations (
        filename text PRIMARY KEY,
        sha256 text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    const existingResult = await client.query(
      'SELECT filename, sha256 FROM public.opc_schema_migrations ORDER BY filename ASC',
    );
    const appliedChecksums = new Map(existingResult.rows.map((row) => [row.filename, row.sha256]));

    const skipped = [];
    const pending = [];

    for (const file of files) {
      const recordedSha256 = appliedChecksums.get(file.filename);
      if (recordedSha256 !== undefined) {
        assert(
          recordedSha256 === file.sha256,
          `Migration checksum mismatch for ${file.filename}: recorded=${recordedSha256}, actual=${file.sha256}`,
        );
        skipped.push(file.filename);
      } else {
        pending.push(file);
      }
    }

    const applied = [];
    for (const migration of pending) {
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO public.opc_schema_migrations (filename, sha256) VALUES ($1, $2)',
          [migration.filename, migration.sha256],
        );
        await client.query('COMMIT');
        applied.push(migration.filename);
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroyClient = true;
        }
        throw error;
      }
    }

    return { applied, skipped };
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);
    } catch {
      destroyClient = true;
    }
    client.release(destroyClient);
  }
}

async function verifySchemaInvariants(pool, files) {
  // 1. Check recorded migration ledger matches disk files & SHA-256 exactly.
  const ledgerResult = await pool.query(
    'SELECT filename, sha256 FROM public.opc_schema_migrations ORDER BY filename ASC',
  );
  assert(
    ledgerResult.rows.length === files.length,
    `Expected ${files.length} rows in public.opc_schema_migrations, found ${ledgerResult.rows.length}`,
  );
  for (let i = 0; i < files.length; i += 1) {
    const expected = files[i];
    const actual = ledgerResult.rows[i];
    assert(
      actual.filename === expected.filename && actual.sha256 === expected.sha256,
      `Migration ledger mismatch at index ${i}: expected (${expected.filename}, ${expected.sha256}), got (${actual.filename}, ${actual.sha256})`,
    );
  }

  // 2. Check pgcrypto and vector extensions are installed and functional.
  const extResult = await pool.query(
    `SELECT extname, extversion FROM pg_extension WHERE extname IN ('pgcrypto', 'vector') ORDER BY extname ASC`,
  );
  const installedExts = new Map(extResult.rows.map((row) => [row.extname, row.extversion]));
  assert(installedExts.has('pgcrypto'), 'Required extension "pgcrypto" is not installed');
  assert(installedExts.has('vector'), 'Required extension "vector" is not installed');

  const pgcryptoProbe = await pool.query(
    `SELECT gen_random_uuid()::text AS uuid, encode(digest('opc-migration-verify', 'sha256'), 'hex') AS sha`,
  );
  assert(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      pgcryptoProbe.rows[0].uuid,
    ),
    `pgcrypto gen_random_uuid() returned unexpected value: ${pgcryptoProbe.rows[0].uuid}`,
  );
  assert(
    /^[0-9a-f]{64}$/.test(pgcryptoProbe.rows[0].sha),
    `pgcrypto digest() returned unexpected value: ${pgcryptoProbe.rows[0].sha}`,
  );

  const vectorProbe = await pool.query(
    `SELECT ('[1,0,0]'::vector(3) <=> '[0,1,0]'::vector(3))::float8 AS cosine_dist`,
  );
  const cosineDist = Number(vectorProbe.rows[0].cosine_dist);
  assert(
    Number.isFinite(cosineDist) && Math.abs(cosineDist - 1) < 1e-9,
    `pgvector cosine distance probe returned unexpected value: ${vectorProbe.rows[0].cosine_dist}`,
  );

  // 3. Check exact base table count (129) and company_id uuid NOT NULL invariant (128/129; only opc.company exempt).
  const tableResult = await pool.query(`
    SELECT
      c.relname AS table_name,
      c.relrowsecurity AS rls_enabled,
      EXISTS (
        SELECT 1
        FROM pg_attribute a
        WHERE a.attrelid = c.oid
          AND a.attname = 'company_id'
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND a.attnotnull = true
          AND format_type(a.atttypid, a.atttypmod) = 'uuid'
      ) AS has_company_id_not_null
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'opc'
      AND c.relkind = 'r'
    ORDER BY c.relname ASC
  `);

  assert(
    tableResult.rows.length === EXPECTED_BASE_TABLE_COUNT,
    `Expected ${EXPECTED_BASE_TABLE_COUNT} base tables in opc.*, found ${tableResult.rows.length}`,
  );

  const tablesWithCompanyId = tableResult.rows
    .filter((row) => row.has_company_id_not_null === true)
    .map((row) => row.table_name);
  const tablesWithoutCompanyId = tableResult.rows
    .filter((row) => row.has_company_id_not_null !== true)
    .map((row) => row.table_name);

  assert(
    tablesWithCompanyId.length === EXPECTED_TENANT_SCOPED_TABLE_COUNT,
    `Expected ${EXPECTED_TENANT_SCOPED_TABLE_COUNT} opc.* tables with company_id uuid NOT NULL, found ${tablesWithCompanyId.length}`,
  );
  assert(
    tablesWithoutCompanyId.length === 1 && tablesWithoutCompanyId[0] === 'company',
    `Expected only opc.company to omit company_id uuid NOT NULL, got [${tablesWithoutCompanyId.join(', ')}]`,
  );

  const rlsEnabledTables = tableResult.rows
    .filter((row) => row.rls_enabled === true)
    .map((row) => row.table_name);
  assert(
    rlsEnabledTables.length === 0,
    `Baseline 0000..0010 must not enable RLS prior to Founder §6 approval; found RLS enabled on [${rlsEnabledTables.join(', ')}]`,
  );

  const policiesResult = await pool.query(
    `SELECT count(*)::int AS policy_count FROM pg_policies WHERE schemaname = 'opc'`,
  );
  assert(
    policiesResult.rows[0].policy_count === 0,
    `Baseline 0000..0010 must have 0 pg_policies in opc.*, found ${policiesResult.rows[0].policy_count}`,
  );

  // 4. Check ALL foreign keys in opc.* (499) are tenant-anchored by company_id.
  const fkResult = await pool.query(`
    SELECT
      con.conname AS constraint_name,
      rel.relname AS source_table,
      frel.relname AS target_table,
      fnsp.nspname AS target_schema,
      ARRAY(
        SELECT a.attname::text
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
        ORDER BY k.ord
      ) AS source_columns,
      ARRAY(
        SELECT a.attname::text
        FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
        ORDER BY k.ord
      ) AS target_columns
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    JOIN pg_class frel ON frel.oid = con.confrelid
    JOIN pg_namespace fnsp ON fnsp.oid = frel.relnamespace
    WHERE con.contype = 'f'
      AND nsp.nspname = 'opc'
    ORDER BY rel.relname ASC, con.conname ASC
  `);

  assert(
    fkResult.rows.length === EXPECTED_FOREIGN_KEY_COUNT,
    `Expected ${EXPECTED_FOREIGN_KEY_COUNT} foreign keys in opc.*, found ${fkResult.rows.length}`,
  );

  const unanchoredFks = [];
  for (const fk of fkResult.rows) {
    const sourceHasCompanyId = fk.source_columns.includes('company_id');
    const referencesCompanyPk =
      fk.target_schema === 'opc' &&
      fk.target_table === 'company' &&
      fk.target_columns.length === 1 &&
      fk.target_columns[0] === 'id';
    const targetHasCompanyId = fk.target_columns.includes('company_id');

    if (!sourceHasCompanyId || (!referencesCompanyPk && !targetHasCompanyId)) {
      unanchoredFks.push(
        `${fk.source_table}.${fk.constraint_name}(${fk.source_columns.join(',')}) -> ${fk.target_schema}.${fk.target_table}(${fk.target_columns.join(',')})`,
      );
    }
  }
  assert(
    unanchoredFks.length === 0,
    `Found ${unanchoredFks.length} cross-tenant un-anchored FK(s) in opc.*: ${unanchoredFks.join('; ')}`,
  );

  // 5. Check opc.capability_eval_order_seq sequence and opc.protect_immutable_fact() function exist.
  const seqResult = await pool.query(`
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'opc'
      AND c.relname = 'capability_eval_order_seq'
      AND c.relkind = 'S'
  `);
  assert(seqResult.rows.length === 1, 'Expected sequence opc.capability_eval_order_seq to exist');

  const seqNextResult = await pool.query(`SELECT nextval('opc.capability_eval_order_seq')::bigint AS val`);
  assert(
    String(seqNextResult.rows[0].val) === '1',
    `Expected first nextval('opc.capability_eval_order_seq') to be 1, got ${seqNextResult.rows[0].val}`,
  );

  const fnResult = await pool.query(`
    SELECT p.proname
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opc'
      AND p.proname = 'protect_immutable_fact'
  `);
  assert(fnResult.rows.length >= 1, 'Expected trigger function opc.protect_immutable_fact() to exist');

  return {
    extensions: Object.fromEntries(installedExts),
    baseTableCount: tableResult.rows.length,
    tenantScopedTableCount: tablesWithCompanyId.length,
    foreignKeyCount: fkResult.rows.length,
  };
}

async function main() {
  const { Pool } = loadPgModule();
  const baseUrl = resolveBaseDatabaseUrl();
  const adminUrl = buildUrlForDatabase(baseUrl, 'postgres');
  const dbName = assertValidDbIdentifier(`opc_mig_verify_${randomBytes(8).toString('hex')}`);

  const files = await readMigrationFiles(MIGRATIONS_DIR);

  const adminPool = new Pool({ connectionString: adminUrl, max: 2 });
  let verifyPool;
  let dbCreated = false;
  let primaryError;

  try {
    const versionResult = await adminPool.query(
      `SELECT version() AS version, current_setting('server_version_num')::int AS version_num`,
    );
    const pgVersion = versionResult.rows[0].version;
    const pgVersionNum = versionResult.rows[0].version_num;
    assert(
      pgVersionNum >= 160000,
      `Expected PostgreSQL 16+, got server_version_num=${pgVersionNum} (${pgVersion})`,
    );

    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    dbCreated = true;

    verifyPool = new Pool({
      connectionString: buildUrlForDatabase(adminUrl, dbName),
      max: 4,
    });

    // Pass 1: Clean apply from empty database.
    const firstRun = await applyMigrationsLikeKernel(verifyPool, files);
    assert(
      firstRun.applied.length === files.length && firstRun.skipped.length === 0,
      `Pass 1 expected applied=${files.length}, skipped=0; got applied=${firstRun.applied.length}, skipped=${firstRun.skipped.length}`,
    );

    // Pass 2: Idempotent re-run must skip all migrations with verified checksums.
    const secondRun = await applyMigrationsLikeKernel(verifyPool, files);
    assert(
      secondRun.applied.length === 0 && secondRun.skipped.length === files.length,
      `Pass 2 idempotency expected applied=0, skipped=${files.length}; got applied=${secondRun.applied.length}, skipped=${secondRun.skipped.length}`,
    );

    // Pass 3: Verify all PostgreSQL 16 schema invariants.
    const summary = await verifySchemaInvariants(verifyPool, files);

    console.log(
      [
        `[verify-migrations] PASS`,
        `  target_cluster: ${redactDatabaseUrl(adminUrl)}`,
        `  pg_version: ${pgVersion}`,
        `  ephemeral_db: ${dbName} (will be dropped; opc_dev untouched)`,
        `  migrations_applied: ${firstRun.applied.length}/${files.length} (idempotent re-run skipped: ${secondRun.skipped.length}/${files.length})`,
        `  extensions: pgcrypto=${summary.extensions.pgcrypto}, vector=${summary.extensions.vector}`,
        `  opc_base_tables: ${summary.baseTableCount} (${summary.tenantScopedTableCount}/129 with company_id uuid NOT NULL; exempt: opc.company)`,
        `  opc_foreign_keys: ${summary.foreignKeyCount}/${summary.foreignKeyCount} tenant-anchored by company_id`,
        `  sequence: opc.capability_eval_order_seq verified`,
        `  founder_sec6_guard: 0 unapproved 0011_* files, 0 baseline RLS mutations`,
      ].join('\n'),
    );
  } catch (error) {
    primaryError = error;
  } finally {
    if (verifyPool !== undefined) {
      await verifyPool.end().catch(() => undefined);
    }

    let cleanupError;
    if (dbCreated) {
      try {
        await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        const leakCheck = await adminPool.query(
          'SELECT datname FROM pg_database WHERE datname = $1',
          [dbName],
        );
        assert(
          leakCheck.rows.length === 0,
          `Ephemeral database "${dbName}" still exists after DROP DATABASE WITH (FORCE)`,
        );
      } catch (error) {
        cleanupError = error;
      }
    }

    await adminPool.end().catch(() => undefined);

    if (primaryError !== undefined) {
      console.error('[verify-migrations] FAIL:', primaryError instanceof Error ? primaryError.message : primaryError);
      if (cleanupError !== undefined) {
        console.error(
          '[verify-migrations] CLEANUP ERROR:',
          cleanupError instanceof Error ? cleanupError.message : cleanupError,
        );
      }
      process.exitCode = 1;
    } else if (cleanupError !== undefined) {
      console.error(
        '[verify-migrations] CLEANUP FAIL:',
        cleanupError instanceof Error ? cleanupError.message : cleanupError,
      );
      process.exitCode = 1;
    } else {
      console.log(`[verify-migrations] Ephemeral DB "${dbName}" dropped cleanly (0 leaked DBs).`);
    }
  }
}

await main();
