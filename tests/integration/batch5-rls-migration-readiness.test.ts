import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalArtifactStore } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPgPool,
  createPrincipal,
  createTask,
  hashApiToken,
  openEnvelope,
  prepareAction,
  runMigrations,
  transitionTask,
  withTransaction,
} from '../../packages/kernel/src/index.js';
import {
  FileExternalEpochAnchor,
  createEphemeralPgRestoreTarget,
  createPostBackupReconciliationBundle,
  createVerifiedBackupSnapshot,
  executeDisasterRecoveryDrill,
  restoreFromBackupBundle,
} from '../../packages/operations/src/index.js';
import { microUsd, type CompanyId, type PrincipalId } from '../../packages/shared/src/index.js';

const execFileAsync = promisify(execFile);

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const BASELINE_PRE_0011_MIGRATION_REGEX = /^00(?:0[0-9]|10)_.*\.sql$/;
const CANDIDATE_SQL_PATH = resolve(
  process.cwd(),
  'docs/migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql',
);
const ROLLBACK_SQL_PATH = resolve(
  process.cwd(),
  'docs/migrations/0011_rls_candidate/0011_rls_non_superuser_rollback.sql',
);
const REPORT_MD_PATH = resolve(
  process.cwd(),
  'docs/governance/RLS_MIGRATION_READINESS_REPORT.md',
);

const DISPOSABLE_PG_IMAGE = 'pgvector/pgvector:pg16';
const DISPOSABLE_DBA_USER = 'opc_dba';
const DISPOSABLE_DBA_PASSWORD = 'opc_disposable_pw';
const DISPOSABLE_INIT_DB = 'opc_rls_target';
const SAFE_IDENTIFIER_REGEX = /^[a-z0-9_]+$/;
const ZERO_VEC_64 = `[${Array.from({ length: 64 }, () => '0').join(',')}]`;

type PgPool = ReturnType<typeof createPgPool>;
type PgPoolCtor = new (config: {
  readonly connectionString: string;
  readonly max: number;
}) => PgPool;

interface DisposablePgCluster {
  readonly containerId: string;
  readonly containerName: string;
  readonly hostPort: number;
  readonly adminConnectionString: string;
  readonly adminPool: PgPool;
  readonly buildConnectionString: (dbName: string, user?: string, password?: string) => string;
}

let disposableCluster: DisposablePgCluster | undefined;

function assertSafeIdentifier(value: string, label: string): string {
  if (!SAFE_IDENTIFIER_REGEX.test(value) || value.length > 63) {
    throw new Error(`Unsafe PostgreSQL identifier for ${label}: ${value}`);
  }
  return value;
}

function extractSection32eHandoffSql(
  reportMarkdown: string,
  targetDbName: string,
  targetMigratorRole: string,
  targetRecoveryRole: string,
): string {
  const safeDb = assertSafeIdentifier(targetDbName, 'targetDbName');
  const safeMigrator = assertSafeIdentifier(targetMigratorRole, 'targetMigratorRole');
  const safeRecovery = assertSafeIdentifier(targetRecoveryRole, 'targetRecoveryRole');
  const match = reportMarkdown.match(
    /```sql\r?\n([ \t]*-- E\. Existing-database ownership handoff[\s\S]*?)\r?\n[ \t]*```/,
  );
  if (!match?.[1]) {
    throw new Error(
      'Unable to locate Section 3.2-E DBA Ownership Handoff SQL block in RLS_MIGRATION_READINESS_REPORT.md',
    );
  }
  return match[1]
    .replace(/\bopc_prod\b/g, safeDb)
    .replace(/\bopc_migrator\b/g, safeMigrator)
    .replace(/\bopc_recovery\b/g, safeRecovery);
}

function extractSection63Step3PrivilegeRestoreSql(
  reportMarkdown: string,
  targetDbName: string,
  targetLegacyRole: string,
): string {
  const safeDb = assertSafeIdentifier(targetDbName, 'targetDbName');
  const safeLegacy = assertSafeIdentifier(targetLegacyRole, 'targetLegacyRole');
  const match = reportMarkdown.match(
    /```sql\r?\n([ \t]*-- Required BEFORE resuming traffic on a reverted non-superuser pre-cutover role[\s\S]*?)\r?\n[ \t]*```/,
  );
  if (!match?.[1]) {
    throw new Error(
      'Unable to locate Section 6.3 Step 3 non-superuser privilege restoration SQL block in RLS_MIGRATION_READINESS_REPORT.md',
    );
  }
  return match[1].replace(/\bopc_prod\b/g, safeDb).replace(/<legacy_role>/g, safeLegacy);
}

function extractRollbackSection6GateSql(rollbackSql: string): string {
  const match = rollbackSql.match(
    /-- BEGIN_SECTION_6_GATE\r?\n([\s\S]*?)\r?\n[ \t]*-- END_SECTION_6_GATE/,
  );
  if (!match?.[1]) {
    throw new Error(
      'Unable to locate Section 6 Self-Verifying Post-Rollback Assertions block in 0011_rls_non_superuser_rollback.sql',
    );
  }
  return `DO $$\n${match[1]}\n$$;`;
}

function extractCandidateSection8GateSql(candidateSql: string): string {
  const match = candidateSql.match(
    /-- 8\. Self-Verifying Post-Migration Catalog Assertions[^\r\n]*\r?\n-- =+\r?\n(DO \$\$[\s\S]*?\$\$;)/,
  );
  if (!match?.[1]) {
    throw new Error(
      'Unable to locate Section 8 Self-Verifying Post-Migration Catalog Assertions DO block in 0011_rls_non_superuser_candidate.sql',
    );
  }
  return match[1];
}

async function ensureTemplate1Extensions(cluster: DisposablePgCluster): Promise<void> {
  const template1Pool = createPgPool(cluster.buildConnectionString('template1'));
  try {
    await template1Pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await template1Pool.query('CREATE EXTENSION IF NOT EXISTS vector');
  } finally {
    await template1Pool.end();
  }
}

async function stageCutoverMigrationsWith0011Dir(
  targetDir: string,
): Promise<{ readonly baselineFiles: readonly string[]; readonly allFiles: readonly string[] }> {
  const baselineFiles = await stagePinnedPre0011BaselineMigrationsDir(targetDir);
  const candidateName = '0011_rls_non_superuser.sql';
  await copyFile(CANDIDATE_SQL_PATH, join(targetDir, candidateName));
  return {
    baselineFiles,
    allFiles: [...baselineFiles, candidateName],
  };
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function getDisposableCluster(): DisposablePgCluster {
  if (disposableCluster === undefined) {
    throw new Error('Disposable PG16 Docker container was not initialized in beforeAll');
  }
  return disposableCluster;
}

async function runDocker(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', [...args], {
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

function extractDockerErrorText(error: unknown): string {
  const parts: string[] = [];
  if (error instanceof Error && error.message.length > 0) {
    parts.push(error.message);
  } else if (error !== undefined && error !== null) {
    parts.push(String(error));
  }
  if (typeof error === 'object' && error !== null && 'stderr' in error) {
    const stderr = (error as { readonly stderr?: unknown }).stderr;
    if (typeof stderr === 'string' && stderr.trim().length > 0) {
      parts.push(stderr.trim());
    } else if (Buffer.isBuffer(stderr) && stderr.length > 0) {
      parts.push(stderr.toString('utf8').trim());
    }
  }
  return parts.join(' | ');
}

/**
 * Removes the suite-owned disposable PG16 container and verifies via `docker ps -a`
 * that it is strictly absent. Tolerates only "no such container" / "removal already in progress"
 * from `--rm` races; all other Docker errors and lingering containers propagate as failures.
 */
async function removeAndVerifyDisposableContainer(
  containerId: string,
  containerName: string,
): Promise<void> {
  let removalInProgress = false;
  try {
    await runDocker(['rm', '-f', containerId]);
  } catch (error) {
    const errText = extractDockerErrorText(error);
    if (/no such container/i.test(errText)) {
      // Container already exited and was auto-removed (--rm); still verify absence below.
    } else if (/removal of container .* is already in progress/i.test(errText)) {
      removalInProgress = true;
    } else {
      throw new Error(
        `Failed to remove disposable PG16 container ${containerName} (${containerId}): ${errText}`,
        { cause: error },
      );
    }
  }

  const maxAttempts = removalInProgress ? 20 : 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remainingByName = await runDocker([
      'ps',
      '-a',
      '--filter',
      `name=^/${containerName}$`,
      '--format',
      '{{.Names}}',
    ]);
    const remainingById = await runDocker([
      'ps',
      '-a',
      '--filter',
      `id=${containerId}`,
      '--format',
      '{{.ID}}',
    ]);
    if (remainingByName.length === 0 && remainingById.length === 0) {
      return;
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 250));
    } else {
      throw new Error(
        `Disposable PG16 container ${containerName} (${containerId}) is still present after docker rm -f (byName="${remainingByName}", byId="${remainingById}")`,
      );
    }
  }
}

async function waitForDisposablePgReady(
  containerId: string,
  connectionString: string,
): Promise<void> {
  // Phase 1: wait for pg_isready inside the disposable container.
  let pgIsReady = false;
  for (let attempt = 1; attempt <= 60; attempt += 1) {
    try {
      await runDocker([
        'exec',
        containerId,
        'pg_isready',
        '-U',
        DISPOSABLE_DBA_USER,
        '-d',
        DISPOSABLE_INIT_DB,
      ]);
      pgIsReady = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!pgIsReady) {
    throw new Error(`Disposable PG16 container ${containerId} failed pg_isready check`);
  }

  // Phase 2: verify real TCP connectivity (initdb restarts PostgreSQL once before accepting TCP).
  for (let attempt = 1; attempt <= 40; attempt += 1) {
    const probePool = createPgPool(connectionString);
    try {
      await probePool.query('SELECT 1');
      await probePool.end();
      return;
    } catch (error) {
      await probePool.end().catch(() => undefined);
      if (attempt === 40) {
        throw new Error(
          `Disposable PG16 container ${containerId} failed TCP readiness: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

async function expectPgErrorCode(
  promise: Promise<unknown>,
  expectedCode: string,
): Promise<{ readonly code: string; readonly message: string }> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `Expected PostgreSQL error ${expectedCode}`).toBeDefined();
  const pgErr = caught as { readonly code?: unknown; readonly message?: unknown };
  expect(pgErr.code).toBe(expectedCode);
  return {
    code: String(pgErr.code),
    message: String(pgErr.message ?? ''),
  };
}

interface TableTenantDigest {
  readonly countA: number;
  readonly countB: number;
  readonly digestA: string;
  readonly digestB: string;
}

interface SingleTenantDigest {
  readonly count: number;
  readonly digest: string;
}

async function listAllOpcBaseTables(pool: PgPool): Promise<readonly string[]> {
  const res = await pool.query<{ readonly relname: string }>(
    `SELECT c.relname
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'opc' AND c.relkind = 'r'
     ORDER BY c.relname ASC`,
  );
  return res.rows.map((r) => assertSafeIdentifier(r.relname, 'table'));
}

async function captureAll129TenantSnapshot(
  pool: PgPool,
  allTables: readonly string[],
  companyAId: string,
  companyBId: string,
): Promise<ReadonlyMap<string, TableTenantDigest>> {
  const snapshot = new Map<string, TableTenantDigest>();
  for (const tbl of allTables) {
    const filterCol = tbl === 'company' ? 'id' : 'company_id';
    const [resA, resB] = await Promise.all([
      pool.query<{ readonly cnt: number; readonly digest: string }>(
        `SELECT
           count(*)::int AS cnt,
           md5(COALESCE(string_agg(row_to_json(t)::text, '|' ORDER BY row_to_json(t)::text), '')) AS digest
         FROM opc."${tbl}" t
         WHERE t."${filterCol}" = $1`,
        [companyAId],
      ),
      pool.query<{ readonly cnt: number; readonly digest: string }>(
        `SELECT
           count(*)::int AS cnt,
           md5(COALESCE(string_agg(row_to_json(t)::text, '|' ORDER BY row_to_json(t)::text), '')) AS digest
         FROM opc."${tbl}" t
         WHERE t."${filterCol}" = $1`,
        [companyBId],
      ),
    ]);
    snapshot.set(tbl, {
      countA: resA.rows[0]!.cnt,
      countB: resB.rows[0]!.cnt,
      digestA: resA.rows[0]!.digest,
      digestB: resB.rows[0]!.digest,
    });
  }
  return snapshot;
}

async function captureVisibleSnapshotUnderRls(
  pool: PgPool,
  allTables: readonly string[],
  boundCompanyId: string,
): Promise<ReadonlyMap<string, SingleTenantDigest>> {
  const result = new Map<string, SingleTenantDigest>();
  await withTransaction(pool, async (client) => {
    await client.query("SELECT set_config('app.company_id', $1, true)", [boundCompanyId]);
    for (const tbl of allTables) {
      // Deliberately NO WHERE clause: proves RLS alone filters all 129 tables to the bound tenant.
      const res = await client.query<{ readonly cnt: number; readonly digest: string }>(
        `SELECT
           count(*)::int AS cnt,
           md5(COALESCE(string_agg(row_to_json(t)::text, '|' ORDER BY row_to_json(t)::text), '')) AS digest
         FROM opc."${tbl}" t`,
      );
      result.set(tbl, {
        count: res.rows[0]!.cnt,
        digest: res.rows[0]!.digest,
      });
    }
  });
  return result;
}

interface DisposableDbContext {
  readonly cluster: DisposablePgCluster;
  readonly dbName: string;
  readonly dbaConnectionString: string;
  readonly dbaPool: PgPool;
  readonly candidateSql: string;
  readonly rollbackSql: string;
}

/**
 * Copies ONLY the pinned pre-0011 baseline migrations (`0000_*.sql` .. `0010_*.sql`) into
 * `targetDir`, guaranteeing this suite always exercises the exact pre-0011 -> 0011 transition
 * even after Founder §6 approval promotes `0011_rls_non_superuser.sql` into `migrations/`.
 */
async function stagePinnedPre0011BaselineMigrationsDir(
  targetDir: string,
): Promise<readonly string[]> {
  await mkdir(targetDir, { recursive: true });
  const baselineFiles = (await readdir(REPO_MIGRATIONS_DIR))
    .filter((name) => BASELINE_PRE_0011_MIGRATION_REGEX.test(name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  expect(
    baselineFiles,
    'Pinned pre-0011 baseline fixture must contain exactly 11 migrations (0000..0010)',
  ).toHaveLength(11);
  for (const filename of baselineFiles) {
    await copyFile(join(REPO_MIGRATIONS_DIR, filename), join(targetDir, filename));
  }
  return baselineFiles;
}

async function withPinnedPre0011BaselineMigrationsDir<T>(
  fn: (baselineDir: string, baselineFiles: readonly string[]) => Promise<T>,
): Promise<T> {
  const baselineDir = await mkdtemp(join(tmpdir(), 'opc-rls-baseline-0000-0010-'));
  try {
    const baselineFiles = await stagePinnedPre0011BaselineMigrationsDir(baselineDir);
    return await fn(baselineDir, baselineFiles);
  } finally {
    await rm(baselineDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Provisions a fresh isolated database strictly inside the suite-owned disposable PG16
 * Docker container, applies pinned pre-0011 baseline `migrations/0000..0010` FIRST (before 0011),
 * and guarantees clean database drop on exit. Never touches `opc_dev` or `127.0.0.1:54329`.
 */
async function withDisposableMigratedDb(
  fn: (ctx: DisposableDbContext) => Promise<void>,
): Promise<void> {
  const cluster = getDisposableCluster();
  const [candidateSql, rollbackSql] = await Promise.all([
    readFile(CANDIDATE_SQL_PATH, 'utf8'),
    readFile(ROLLBACK_SQL_PATH, 'utf8'),
  ]);

  const dbName = assertSafeIdentifier(
    `opc_rls_db_${randomBytes(6).toString('hex')}`,
    'disposableDbName',
  );
  await cluster.adminPool.query(`CREATE DATABASE "${dbName}"`);

  const dbaConnectionString = cluster.buildConnectionString(dbName);
  const dbaPool = createPgPool(dbaConnectionString);

  try {
    await withPinnedPre0011BaselineMigrationsDir(async (baselineDir) => {
      await runMigrations(dbaPool, baselineDir);
    });
    await fn({
      cluster,
      dbName,
      dbaConnectionString,
      dbaPool,
      candidateSql,
      rollbackSql,
    });
  } finally {
    await dbaPool.end().catch(() => undefined);
    await cluster.adminPool
      .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      .catch(() => undefined);
  }
}

interface RoleHandles {
  readonly appRoleName: string;
  readonly appPool: PgPool;
  readonly appConnectionString: string;
  readonly runtimeRoleName: string;
  readonly runtimePool: PgPool;
  readonly runtimeConnectionString: string;
  readonly closeAndCleanupRoles: () => Promise<void>;
}

/**
 * Applies `0011_rls_non_superuser_candidate.sql` on a disposable DB (assuming `opc_app`
 * and `opc_runtime` are absent before first apply on fresh disposable state) and creates
 * ephemeral `LOGIN INHERIT` service roles bound strictly to the disposable cluster.
 */
async function applyCandidateAndProvisionRoles(
  ctx: DisposableDbContext,
  options?: { readonly assertAbsentBeforeApply?: boolean },
): Promise<RoleHandles> {
  if (options?.assertAbsentBeforeApply !== false) {
    const preRoles = await ctx.cluster.adminPool.query<{ readonly rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname IN ('opc_app', 'opc_runtime')`,
    );
    expect(
      preRoles.rows,
      'Fresh disposable PG16 cluster must not pre-contain opc_app or opc_runtime before 0011 apply',
    ).toHaveLength(0);
  }

  await withTransaction(ctx.dbaPool, async (client) => {
    await client.query(ctx.candidateSql);
  });

  const suffix = randomBytes(6).toString('hex');
  const appRoleName = assertSafeIdentifier(`opc_rls_app_svc_${suffix}`, 'appRoleName');
  const runtimeRoleName = assertSafeIdentifier(`opc_rls_rt_svc_${suffix}`, 'runtimeRoleName');
  const appPassword = `app_pwd_${randomBytes(12).toString('hex')}`;
  const runtimePassword = `rt_pwd_${randomBytes(12).toString('hex')}`;

  await ctx.dbaPool.query(
    `CREATE ROLE "${appRoleName}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '${appPassword}' IN ROLE opc_app`,
  );
  await ctx.dbaPool.query(
    `CREATE ROLE "${runtimeRoleName}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '${runtimePassword}' IN ROLE opc_runtime`,
  );
  await ctx.dbaPool.query(
    `GRANT CONNECT ON DATABASE "${ctx.dbName}" TO "${appRoleName}", "${runtimeRoleName}"`,
  );

  const appConnectionString = ctx.cluster.buildConnectionString(
    ctx.dbName,
    appRoleName,
    appPassword,
  );
  const runtimeConnectionString = ctx.cluster.buildConnectionString(
    ctx.dbName,
    runtimeRoleName,
    runtimePassword,
  );
  const appPool = createPgPool(appConnectionString);
  const runtimePool = createPgPool(runtimeConnectionString);

  let cleaned = false;
  const closeAndCleanupRoles = async (): Promise<void> => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    await appPool.end().catch(() => undefined);
    await runtimePool.end().catch(() => undefined);
    await ctx.dbaPool
      .query(`REVOKE CONNECT ON DATABASE "${ctx.dbName}" FROM "${appRoleName}", "${runtimeRoleName}"`)
      .catch(() => undefined);
    await ctx.cluster.adminPool.query(`DROP ROLE IF EXISTS "${appRoleName}"`).catch(() => undefined);
    await ctx.cluster.adminPool
      .query(`DROP ROLE IF EXISTS "${runtimeRoleName}"`)
      .catch(() => undefined);
  };

  return {
    appRoleName,
    appPool,
    appConnectionString,
    runtimeRoleName,
    runtimePool,
    runtimeConnectionString,
    closeAndCleanupRoles,
  };
}

async function dropBaseRolesOnDisposableCluster(cluster: DisposablePgCluster): Promise<void> {
  await cluster.adminPool.query('DROP ROLE IF EXISTS opc_app').catch(() => undefined);
  await cluster.adminPool.query('DROP ROLE IF EXISTS opc_runtime').catch(() => undefined);
  const remaining = await cluster.adminPool.query<{ readonly rolname: string }>(
    `SELECT rolname FROM pg_roles WHERE rolname IN ('opc_app', 'opc_runtime')`,
  );
  expect(remaining.rows).toHaveLength(0);
}

interface CoreTenantFixture {
  readonly companyId: CompanyId;
  readonly rootOrgId: string;
  readonly childOrgId: string;
  readonly founderPrincipalId: PrincipalId;
  readonly founderToken: string;
  readonly workerPrincipalId: string;
  readonly reviewerPrincipalId: string;
  readonly approverPrincipalId: string;
  readonly budgetAccountId: string;
  readonly envelopeId: string;
  readonly taskId: string;
  readonly secondaryTaskId: string;
  readonly taskTitle: string;
  readonly claimedStepId: string;
  readonly readyStepId: string | null;
  readonly runId: string;
  readonly leaseId: string;
  readonly actionIntentId: string;
  readonly approvalId: string;
}

async function seedCoreTenantFixture(
  pool: PgPool,
  bus: CommandBus,
  tag: string,
  options?: { readonly includeSecondReadyStep?: boolean },
): Promise<CoreTenantFixture> {
  const boot = await bootstrapCompany(pool, {
    companyName: `RLS Readiness Corp (${tag})`,
    capMicroUsd: microUsd(8_000_000n),
    quotaPolicy: { maxAgents: 10, maxRequests: 5, maxQueued: 20, maxWaitMs: 5_000 },
    idempotencyKey: `batch5-rls-boot-${tag}`,
  });

  const childOrgId = randomUUID();
  await pool.query(
    `INSERT INTO opc.organization (company_id, id, parent_org_id, name, status)
     VALUES ($1, $2, $3, $4, 'ACTIVE')`,
    [boot.companyId, childOrgId, boot.rootOrgId, `Child Org (${tag})`],
  );

  const worker = await createPrincipal(bus, {
    companyId: boot.companyId,
    actorPrincipalId: boot.founderPrincipalId,
    idempotencyKey: `batch5-rls-worker-${tag}`,
    kind: 'agent',
    name: `RLS-Worker-${tag}`,
    permissions: ['step.claim', 'step.result.submit', 'action.prepare', 'view.query'],
  });

  const reviewer = await createPrincipal(bus, {
    companyId: boot.companyId,
    actorPrincipalId: boot.founderPrincipalId,
    idempotencyKey: `batch5-rls-reviewer-${tag}`,
    kind: 'human',
    name: `RLS-Reviewer-${tag}`,
    permissions: ['step.verify', 'view.query'],
  });

  const approver = await createPrincipal(bus, {
    companyId: boot.companyId,
    actorPrincipalId: boot.founderPrincipalId,
    idempotencyKey: `batch5-rls-approver-${tag}`,
    kind: 'human',
    name: `RLS-Approver-${tag}`,
    permissions: ['approval.grant', 'view.query'],
  });

  const envRes = await openEnvelope(bus, {
    companyId: boot.companyId,
    actorPrincipalId: boot.founderPrincipalId,
    accountId: boot.budgetAccountId,
    capMicroUsd: microUsd(2_000_000n),
    label: `RLS Envelope ${tag}`,
    idempotencyKey: `batch5-rls-env-${tag}`,
  });

  const taskTitle = `Batch 5B RLS Seeded Task (${tag})`;
  const steps = [
    {
      stepKey: `step-claimed-${tag}`,
      title: `Claimed step (${tag})`,
      executionTier: 'T1' as const,
      envelopeId: envRes.result.envelopeId,
    },
    ...(options?.includeSecondReadyStep === true
      ? [
          {
            stepKey: `step-ready-${tag}`,
            title: `Ready step (${tag})`,
            executionTier: 'T1' as const,
            envelopeId: envRes.result.envelopeId,
          },
        ]
      : []),
  ];

  const taskRes = await createTask(bus, {
    companyId: boot.companyId,
    actorPrincipalId: boot.founderPrincipalId,
    idempotencyKey: `batch5-rls-task-${tag}`,
    title: taskTitle,
    goal: `Verify 129-table RLS migration readiness for ${tag}`,
    envelopeId: envRes.result.envelopeId,
    steps,
  });

  const secondaryTaskRes = await createTask(bus, {
    companyId: boot.companyId,
    actorPrincipalId: boot.founderPrincipalId,
    idempotencyKey: `batch5-rls-task2-${tag}`,
    title: `Secondary Consumer Task (${tag})`,
    goal: `Secondary consumer task for ${tag}`,
    envelopeId: envRes.result.envelopeId,
    steps: [
      {
        stepKey: `step-secondary-${tag}`,
        title: `Secondary step (${tag})`,
        executionTier: 'T1' as const,
        envelopeId: envRes.result.envelopeId,
      },
    ],
  });

  const claimedStep = taskRes.result.steps[0]!;
  const readyStep = taskRes.result.steps[1] ?? null;

  await transitionTask(bus, {
    companyId: boot.companyId,
    actorPrincipalId: boot.founderPrincipalId,
    taskId: taskRes.result.taskId,
    targetStatus: 'READY',
    expectedVersion: 1,
    idempotencyKey: `batch5-rls-ready-${tag}`,
  });

  const claimRes = await claimStep(bus, {
    companyId: boot.companyId,
    actorPrincipalId: worker.result.principalId,
    stepId: claimedStep.stepId,
    idempotencyKey: `batch5-rls-claim-${tag}`,
  });

  const prepRes = await prepareAction(bus, {
    companyId: boot.companyId,
    actorPrincipalId: worker.result.principalId,
    idempotencyKey: `batch5-rls-prep-${tag}`,
    taskId: taskRes.result.taskId,
    stepId: claimedStep.stepId,
    runId: claimRes.result.runId,
    capabilityRef: 'webhook.notify',
    businessKey: `batch5-rls-biz-${tag}`,
    params: { targetRef: `https://${tag}.example.test/hook`, tenant: tag },
    requiresApproval: true,
  });

  expect(boot.founderToken).toBeTruthy();
  expect(prepRes.result.approvalId).toBeTruthy();

  return {
    companyId: boot.companyId,
    rootOrgId: boot.rootOrgId,
    childOrgId,
    founderPrincipalId: boot.founderPrincipalId,
    founderToken: boot.founderToken!,
    workerPrincipalId: worker.result.principalId,
    reviewerPrincipalId: reviewer.result.principalId,
    approverPrincipalId: approver.result.principalId,
    budgetAccountId: boot.budgetAccountId,
    envelopeId: envRes.result.envelopeId,
    taskId: taskRes.result.taskId,
    secondaryTaskId: secondaryTaskRes.result.taskId,
    taskTitle,
    claimedStepId: claimedStep.stepId,
    readyStepId: readyStep?.stepId ?? null,
    runId: claimRes.result.runId,
    leaseId: claimRes.result.leaseId,
    actionIntentId: prepRes.result.actionIntentId,
    approvalId: prepRes.result.approvalId!,
  };
}

/**
 * Seeds at least 1 real, FK-valid, CHECK-valid, trigger-valid row for `tag` into
 * EVERY SINGLE ONE of the 129 `opc.*` tables in strict topological order (ZERO
 * `session_replication_role = 'replica'` tricks!).
 */
async function seedAll129TablesForCompany(
  pool: PgPool,
  bus: CommandBus,
  tag: 'alpha' | 'beta',
): Promise<CoreTenantFixture> {
  const core = await seedCoreTenantFixture(pool, bus, tag, { includeSecondReadyStep: true });
  const cid = core.companyId;
  const founder = core.founderPrincipalId;
  const worker = core.workerPrincipalId;
  const reviewer = core.reviewerPrincipalId;
  const approver = core.approverPrincipalId;
  const readyStepId = core.readyStepId!;

  const h = (label: string): string => sha256Hex(`batch5-129:${tag}:${label}`);

  // Group B: Remaining Phase 0 & M1 Kernel tables (18 tables -> 36/129)
  await pool.query(
    `INSERT INTO opc.phase0_fact_canary (company_id, id, note, embedding)
     VALUES ($1, $2, $3, '[0.1,0.2,0.3]'::vector(3))`,
    [cid, randomUUID(), `canary-${tag}`],
  );

  await pool.query(
    `INSERT INTO opc.inbox_receipt (company_id, id, source, external_event_id, event_type, payload_hash)
     VALUES ($1, $2, 'webhook', $3, 'order.created', $4)`,
    [cid, randomUUID(), `ext-${tag}-1`, h('inbox')],
  );

  const providerAccountId = randomUUID();
  await pool.query(
    `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref)
     VALUES ($1, $2, 'openai', $3, 'vault://seed/openai')`,
    [cid, providerAccountId, `fp-${tag}-${randomUUID()}`],
  );

  const providerLimitRuleId = randomUUID();
  await pool.query(
    `INSERT INTO opc.provider_limit_rule (company_id, id, provider_account_id, dimension, limit_value)
     VALUES ($1, $2, $3, 'CONCURRENCY', 10)`,
    [cid, providerLimitRuleId, providerAccountId],
  );

  const ticketId = randomUUID();
  await pool.query(
    `INSERT INTO opc.agent_request_ticket (
       company_id, id, principal_id, request_kind, request_key, request_hash,
       state, priority, queue_seq, expires_at, request_deadline
     ) VALUES (
       $1, $2, $3, 'model.invoke', $4, $5,
       'QUEUED', 10, 1, clock_timestamp() + interval '10 minutes', clock_timestamp() + interval '10 minutes'
     )`,
    [cid, ticketId, worker, `req-${tag}-1`, h('ticket')],
  );

  await pool.query(
    `INSERT INTO opc.provider_ticket_binding (
       company_id, id, ticket_id, provider_account_id, rule_id, rule_version, reserved_units
     ) VALUES ($1, $2, $3, $4, $5, 1, 1)`,
    [cid, randomUUID(), ticketId, providerAccountId, providerLimitRuleId],
  );

  await pool.query(
    `INSERT INTO opc.event_subscription (company_id, id, principal_id, purpose)
     VALUES ($1, $2, $3, 'system.webhook_outbox')`,
    [cid, randomUUID(), founder],
  );

  await pool.query(
    `INSERT INTO opc.reservation (company_id, id, envelope_id, original_amount, held)
     VALUES ($1, $2, $3, 1000, 1000)`,
    [cid, randomUUID(), core.envelopeId],
  );

  await pool.query(
    `INSERT INTO opc.usage_entry (company_id, id, envelope_id, provider_account, bill_line, amount)
     VALUES ($1, $2, $3, 'seed-acct', 'tokens', 100)`,
    [cid, randomUUID(), core.envelopeId],
  );

  await pool.query(
    `INSERT INTO opc.artifact_version (
       company_id, id, task_id, logical_id, version, content_hash, storage_ref, byte_length
     ) VALUES ($1, $2, $3, $4, 1, $5, $6, 16)`,
    [cid, randomUUID(), core.taskId, `seed/${tag}/art-1`, h('artifact'), `local://${tag}/art-1`],
  );

  await pool.query(
    `INSERT INTO opc.step_dependency (company_id, id, task_id, step_id, depends_on_step_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [cid, randomUUID(), core.taskId, readyStepId, core.claimedStepId],
  );

  const stepResultId = randomUUID();
  await pool.query(
    `INSERT INTO opc.step_result (
       company_id, id, task_id, step_id, run_id, producer_principal_id
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [cid, stepResultId, core.taskId, core.claimedStepId, core.runId, worker],
  );

  await pool.query(
    `INSERT INTO opc.checkpoint (company_id, id, task_id, run_id, step_id, lease_id, seq_no)
     VALUES ($1, $2, $3, $4, $5, $6, 1)`,
    [cid, randomUUID(), core.taskId, core.runId, core.claimedStepId, core.leaseId],
  );

  const dispatchAttemptId = randomUUID();
  await pool.query(
    `INSERT INTO opc.dispatch_attempt (
       company_id, id, action_intent_id, task_id, step_id, run_id, lease_id,
       producer_principal_id, attempt_no, stop_epoch
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 0)`,
    [
      cid,
      dispatchAttemptId,
      core.actionIntentId,
      core.taskId,
      core.claimedStepId,
      core.runId,
      core.leaseId,
      worker,
    ],
  );

  await pool.query(
    `INSERT INTO opc.external_effect (
       company_id, id, action_intent_id, dispatch_attempt_id, provider_account,
       receipt_key, effect_status, recorded_by_principal_id
     ) VALUES ($1, $2, $3, $4, 'seed-acct', $5, 'EFFECT_CONFIRMED', $6)`,
    [cid, randomUUID(), core.actionIntentId, dispatchAttemptId, `rcpt-${tag}-1`, founder],
  );

  await pool.query(
    `INSERT INTO opc.reconciliation (
       company_id, id, action_intent_id, dispatch_attempt_id, producer_principal_id,
       reconciler_principal_id, resolved_intent_status, resolved_attempt_status, evidence_ref
     ) VALUES ($1, $2, $3, $4, $5, $6, 'SUCCEEDED', 'EFFECT_CONFIRMED', $7)`,
    [cid, randomUUID(), core.actionIntentId, dispatchAttemptId, worker, founder, `ev:rec-${tag}`],
  );

  const waitAnchorId = randomUUID();
  await pool.query(
    `INSERT INTO opc.wait_anchor (company_id, id, task_id, run_id, step_id, lease_id, anchor_sequence)
     VALUES ($1, $2, $3, $4, $5, $6, 1)`,
    [cid, waitAnchorId, core.taskId, core.runId, core.claimedStepId, core.leaseId],
  );

  await pool.query(
    `INSERT INTO opc.wait_registration (
       company_id, id, anchor_id, task_id, step_id, run_id, wait_kind, anchor_sequence, deadline_at, state
     ) VALUES ($1, $2, $3, $4, $5, $6, 'TIMER', 1, clock_timestamp() + interval '10 minutes', 'PENDING')`,
    [cid, randomUUID(), waitAnchorId, core.taskId, core.claimedStepId, core.runId],
  );

  // Group C: M2 Org & HR tables (13 tables -> 49/129)
  await pool.query(
    `INSERT INTO opc.service_contract (company_id, id, org_id, capability_ref)
     VALUES ($1, $2, $3, $4)`,
    [cid, randomUUID(), core.rootOrgId, `cap.seed.${tag}`],
  );

  const blueprintId = randomUUID();
  await pool.query(
    `INSERT INTO opc.agent_blueprint_version (
       company_id, id, blueprint_key, home_org_id, role_ref, mission_ref, author_principal_id
     ) VALUES ($1, $2, $3, $4, 'worker', 'deliver', $5)`,
    [cid, blueprintId, `bp-${tag}`, core.rootOrgId, founder],
  );

  const manifestId = randomUUID();
  await pool.query(
    `INSERT INTO opc.agent_manifest_version (
       company_id, id, blueprint_version_id, manifest_key, content_hash,
       author_principal_id, compiler_principal_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [cid, manifestId, blueprintId, `mf-${tag}`, h('manifest'), founder, reviewer],
  );

  await pool.query(
    `INSERT INTO opc.agent_instance_binding (company_id, id, principal_id, manifest_version_id)
     VALUES ($1, $2, $3, $4)`,
    [cid, randomUUID(), worker, manifestId],
  );

  const agentMsgId = randomUUID();
  await pool.query(
    `INSERT INTO opc.agent_message (
       company_id, id, sender_id, recipient_id, message_type, idempotency_key,
       payload_hash, request_hash, expires_at
     ) VALUES ($1, $2, $3, $4, 'REQUEST', $5, $6, $7, clock_timestamp() + interval '1 hour')`,
    [cid, agentMsgId, founder, worker, `msg-${tag}-1`, h('msg-payload'), h('msg-req')],
  );

  await pool.query(
    `INSERT INTO opc.mailbox_receipt (company_id, id, message_id, recipient_id)
     VALUES ($1, $2, $3, $4)`,
    [cid, randomUUID(), agentMsgId, worker],
  );

  await pool.query(
    `INSERT INTO opc.direct_call_policy (
       company_id, id, source_org_id, target_org_id, capability_ref, approved_by_principal_id
     ) VALUES ($1, $2, $3, $4, 'cap.seed', $5)`,
    [cid, randomUUID(), core.rootOrgId, core.childOrgId, founder],
  );

  await pool.query(
    `INSERT INTO opc.consumer_subscription (
       company_id, id, producer_task_id, consumer_task_id, consumer_principal_id
     ) VALUES ($1, $2, $3, $4, $5)`,
    [cid, randomUUID(), core.taskId, core.secondaryTaskId, worker],
  );

  await pool.query(
    `INSERT INTO opc.goal_version (
       company_id, id, task_id, version_num, title, proposer_principal_id
     ) VALUES ($1, $2, $3, 1, $4, $5)`,
    [cid, randomUUID(), core.taskId, `Goal ${tag}`, founder],
  );

  await pool.query(
    `INSERT INTO opc.handoff_record (
       company_id, id, task_id, old_owner_id, new_owner_id, task_version,
       package_ref, package_hash, expires_at
     ) VALUES ($1, $2, $3, $4, $5, 1, $6, $7, clock_timestamp() + interval '1 hour')`,
    [cid, randomUUID(), core.taskId, founder, worker, `pkg://${tag}/1`, h('handoff')],
  );

  await pool.query(
    `INSERT INTO opc.org_route_record (
       company_id, id, task_id, source_org_id, source_principal_id,
       return_to_org_id, return_to_principal_id, target_org_id, lca_org_id, purpose
     ) VALUES ($1, $2, $3, $4, $5, $4, $5, $6, $4, $7)`,
    [cid, randomUUID(), core.taskId, core.rootOrgId, founder, core.childOrgId, `route-${tag}`],
  );

  await pool.query(
    `INSERT INTO opc.plan_version (company_id, id, task_id, version_num, proposer_principal_id)
     VALUES ($1, $2, $3, 1, $4)`,
    [cid, randomUUID(), core.taskId, founder],
  );

  await pool.query(
    `INSERT INTO opc.project_membership (company_id, id, task_id, principal_id, role)
     VALUES ($1, $2, $3, $4, 'executor')`,
    [cid, randomUUID(), core.taskId, worker],
  );

  // Group D: M3 Memory, Capability, Evolution & Experiments (+ M8 experiment_arm_execution) (21 tables -> 70/129)
  const memId1 = randomUUID();
  const memId2 = randomUUID();
  await pool.query(
    `INSERT INTO opc.memory_identity (company_id, id, owner_principal_id, scope_ref, purpose, rights_ref)
     VALUES
       ($1, $2, $4, 'company:default', 'seed', 'internal'),
       ($1, $3, $4, 'company:default', 'seed', 'internal')`,
    [cid, memId1, memId2, founder],
  );

  await pool.query(
    `INSERT INTO opc.memory_revision (
       company_id, id, memory_id, version, kind, epistemic_type, status,
       title, content_text, content_hash, source_ref, rights_ref,
       proposer_principal_id, valid_from, embedding, embedding_index_version, search_tsv
     ) VALUES (
       $1, $2, $3, 1, 'semantic', 'Fact', 'CANDIDATE',
       $4, $5, $6, 'src:seed', 'internal',
       $7, clock_timestamp(), $8::vector(64), 'v1', to_tsvector('simple', $5)
     )`,
    [cid, randomUUID(), memId1, `Mem ${tag}`, `Seed memory content ${tag}`, h('mem-rev'), worker, ZERO_VEC_64],
  );

  await pool.query(
    `INSERT INTO opc.memory_verification (
       company_id, id, memory_id, verified_version, proposer_principal_id, reviewer_principal_id, verdict
     ) VALUES ($1, $2, $3, 1, $4, $5, 'PASS')`,
    [cid, randomUUID(), memId1, worker, founder],
  );

  await pool.query(
    `INSERT INTO opc.memory_head (company_id, memory_id, current_version, latest_status)
     VALUES ($1, $2, 1, 'CANDIDATE')`,
    [cid, memId1],
  );

  await pool.query(
    `INSERT INTO opc.memory_revocation (
       company_id, id, target_ref, memory_id, revoked_by_principal_id,
       revocation_epoch, impact_complete, impacted_count
     ) VALUES ($1, $2, $3, $4, $5, 1, true, 0)`,
    [cid, randomUUID(), `memory:${memId2}`, memId2, founder],
  );

  await pool.query(
    `INSERT INTO opc.memory_conflict (
       company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b
     ) VALUES ($1, $2, 'company:default', $3, $4, $5)`,
    [cid, randomUUID(), `fact.${tag}`, memId1, memId2],
  );

  await pool.query(
    `INSERT INTO opc.asset_lineage_edge (
       company_id, id, source_ref, target_ref, relation, created_by_principal_id
     ) VALUES ($1, $2, $3, $4, 'DERIVED_FROM', $5)`,
    [cid, randomUUID(), `memory:${memId1}`, `memory:${memId2}`, founder],
  );

  const capId = randomUUID();
  await pool.query(
    `INSERT INTO opc.capability_identity (company_id, id, slug, kind, owner_org_id, owner_principal_id, description)
     VALUES ($1, $2, $3, 'Tool', $4, $5, 'Seeded capability')`,
    [cid, capId, `seed-cap-${tag}`, core.rootOrgId, founder],
  );

  const capVerId = randomUUID();
  await pool.query(
    `INSERT INTO opc.capability_version (
       company_id, id, capability_id, version, kind, status, producer_principal_id, content_hash
     ) VALUES ($1, $2, $3, 1, 'Tool', 'DRAFT', $4, $5)`,
    [cid, capVerId, capId, worker, h('cap-ver')],
  );

  await pool.query(
    `INSERT INTO opc.capability_head (company_id, capability_id, enabled, quarantined)
     VALUES ($1, $2, false, false)`,
    [cid, capId],
  );

  const evalRecId = randomUUID();
  await pool.query(
    `INSERT INTO opc.evaluation_record (
       company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
       dataset_ref, dataset_hash, rubric_hash, verdict
     ) VALUES ($1, $2, $3, $4, $5, 'ds://seed', $6, $7, 'PASS')`,
    [cid, evalRecId, capVerId, worker, founder, h('eval-ds'), h('eval-rubric')],
  );

  await pool.query(
    `INSERT INTO opc.capability_profile_metric (
       company_id, id, capability_version_id, evaluation_id, sample_size, observed_passes, unknown_count
     ) VALUES ($1, $2, $3, $4, 10, 10, 0)`,
    [cid, randomUUID(), capVerId, evalRecId],
  );

  await pool.query(
    `INSERT INTO opc.capability_release (
       company_id, id, capability_id, capability_version_id, version, approver_principal_id, action
     ) VALUES ($1, $2, $3, $4, 1, $5, 'CANARY')`,
    [cid, randomUUID(), capId, capVerId, approver],
  );

  const changeProposalId = randomUUID();
  const cpBaselineHash = h('cp-baseline');
  await pool.query(
    `INSERT INTO opc.change_proposal (
       company_id, id, proposer_principal_id, title, target_capability_slug, baseline_hash, cost_cap_micro_usd
     ) VALUES ($1, $2, $3, $4, $5, $6, 100000)`,
    [cid, changeProposalId, worker, `Proposal ${tag}`, `seed-cap-${tag}`, cpBaselineHash],
  );

  await pool.query(
    `INSERT INTO opc.change_decision (
       company_id, id, proposal_id, decision, decider_principal_id, baseline_hash_at_decision
     ) VALUES ($1, $2, $3, 'REJECT', $4, $5)`,
    [cid, randomUUID(), changeProposalId, approver, cpBaselineHash],
  );

  await pool.query(
    `INSERT INTO opc.execution_experience (
       company_id, id, scope_ref, purpose, rights_ref, outcome_kind, summary_text,
       embedding, embedding_index_version, search_tsv, created_by_principal_id
     ) VALUES (
       $1, $2, 'company:default', 'seed', 'internal', 'SUCCESS', $3,
       $4::vector(64), 'v1', to_tsvector('simple', $3), $5
     )`,
    [cid, randomUUID(), `Seed execution experience ${tag}`, ZERO_VEC_64, worker],
  );

  const expId = randomUUID();
  await pool.query(
    `INSERT INTO opc.experiment (
       company_id, id, name, protocol_hash, dataset_ref, holdout_hash, rubric_hash, created_by_principal_id
     ) VALUES ($1, $2, $3, $4, 'ds://exp', $5, $6, $7)`,
    [cid, expId, `Exp ${tag}`, h('exp-proto'), h('exp-hold'), h('exp-rub'), founder],
  );

  const expVariantId = randomUUID();
  await pool.query(
    `INSERT INTO opc.experiment_variant (
       company_id, id, experiment_id, arm_code, role, namespace_key
     ) VALUES ($1, $2, $3, 'A', 'BASELINE', $4)`,
    [cid, expVariantId, expId, `ns-${tag}-a`],
  );

  const expAssignId = randomUUID();
  await pool.query(
    `INSERT INTO opc.experiment_assignment (company_id, id, experiment_id, variant_id, sample_key)
     VALUES ($1, $2, $3, $4, $5)`,
    [cid, expAssignId, expId, expVariantId, `sample-${tag}-1`],
  );

  const expArmExecId = randomUUID();
  await pool.query(
    `INSERT INTO opc.experiment_arm_execution (
       id, company_id, experiment_id, variant_id, assignment_id, namespace_key,
       output_sha256, executed_by_principal_id, execution_digest
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      expArmExecId,
      cid,
      expId,
      expVariantId,
      expAssignId,
      `ns-${tag}-a`,
      h('arm-out'),
      worker,
      h('arm-exec'),
    ],
  );

  await pool.query(
    `INSERT INTO opc.experiment_outcome (
       company_id, id, experiment_id, variant_id, assignment_id, execution_id, verdict, recorded_by_principal_id
     ) VALUES ($1, $2, $3, $4, $5, $6, 'PASS', $7)`,
    [cid, randomUUID(), expId, expVariantId, expAssignId, expArmExecId, founder],
  );

  // Group E: M4 Business Ops & Reliability tables (19 tables -> 89/129)
  const customerId = randomUUID();
  await pool.query(
    `INSERT INTO opc.customer_ref (
       company_id, id, provider, provider_account, external_key, display_name, rights_ref
     ) VALUES ($1, $2, 'stripe', 'acct-seed', $3, $4, 'contract:1')`,
    [cid, customerId, `cust-${tag}-1`, `Customer ${tag}`],
  );

  const orderId = randomUUID();
  await pool.query(
    `INSERT INTO opc.order_ref (
       company_id, id, customer_id, provider, provider_account, external_key, currency
     ) VALUES ($1, $2, $3, 'stripe', 'acct-seed', $4, 'USD')`,
    [cid, orderId, customerId, `ord-${tag}-1`],
  );

  const commFactId = randomUUID();
  await pool.query(
    `INSERT INTO opc.commercial_fact (
       company_id, id, provider, provider_account, event_key, payload_hash,
       kind, amount_minor, currency, order_id, evidence_ref, recorded_by_principal_id, occurred_at
     ) VALUES (
       $1, $2, 'stripe', 'acct-seed', $3, $4,
       'ORDER', 5000, 'USD', $5, 'receipt:seed-1', $6, clock_timestamp()
     )`,
    [cid, commFactId, `cevt-${tag}-1`, h('comm-fact'), orderId, founder],
  );

  await pool.query(
    `INSERT INTO opc.commercial_reconciliation (
       company_id, id, fact_id, recorded_by_principal_id, reviewer_principal_id,
       version, status, evidence_ref
     ) VALUES ($1, $2, $3, $4, $5, 1, 'MATCHED', 'ev:comm-1')`,
    [cid, randomUUID(), commFactId, founder, reviewer],
  );

  const productId = randomUUID();
  await pool.query(
    `INSERT INTO opc.product (company_id, id, owner_principal_id, name, maintenance_ref)
     VALUES ($1, $2, $3, $4, 'maint:1')`,
    [cid, productId, founder, `Product ${tag}`],
  );

  await pool.query(
    `INSERT INTO opc.product_version (company_id, product_id, version, release_decision_ref, verification_ref)
     VALUES ($1, $2, 1, 'rel:1', 'ver:1')`,
    [cid, productId],
  );

  const commitmentId = randomUUID();
  await pool.query(
    `INSERT INTO opc.customer_commitment (
       company_id, id, customer_id, order_id, product_id, product_version,
       owner_principal_id, scope_ref, acceptance_ref, authorization_ref
     ) VALUES ($1, $2, $3, $4, $5, 1, $6, 'scope:1', 'acc:1', 'auth:1')`,
    [cid, commitmentId, customerId, orderId, productId, founder],
  );

  const fulfillmentId = randomUUID();
  await pool.query(
    `INSERT INTO opc.fulfillment (
       company_id, id, commitment_id, producer_principal_id, evidence_ref, scope_part_ref
     ) VALUES ($1, $2, $3, $4, 'ev:ful-1', 'part:1')`,
    [cid, fulfillmentId, commitmentId, worker],
  );

  await pool.query(
    `INSERT INTO opc.fulfillment_acceptance (
       company_id, id, commitment_id, fulfillment_id, producer_principal_id,
       reviewer_principal_id, verdict, evidence_ref
     ) VALUES ($1, $2, $3, $4, $5, $6, 'ACCEPTED', 'ev:facc-1')`,
    [cid, randomUUID(), commitmentId, fulfillmentId, worker, founder],
  );

  await pool.query(
    `INSERT INTO opc.support_case (company_id, id, customer_id, commitment_id, owner_principal_id, summary)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [cid, randomUUID(), customerId, commitmentId, founder, `Support case ${tag}`],
  );

  await pool.query(
    `INSERT INTO opc.project (company_id, id, owner_principal_id, name, goal_ref, acceptance_ref)
     VALUES ($1, $2, $3, $4, 'goal:1', 'acc:1')`,
    [cid, randomUUID(), founder, `Project ${tag}`],
  );

  await pool.query(
    `INSERT INTO opc.attention_item (
       company_id, id, recipient_principal_id, category, priority, params_hash, dedup_key, title
     ) VALUES ($1, $2, $3, 'ops', 'P1', $4, $5, $6)`,
    [cid, randomUUID(), founder, h('attn'), `dedup-${tag}-1`, `Attention ${tag}`],
  );

  await pool.query(
    `INSERT INTO opc.attention_preference (company_id, principal_id) VALUES ($1, $2)`,
    [cid, founder],
  );

  const backupSnapshotId = randomUUID();
  await pool.query(
    `INSERT INTO opc.backup_snapshot (
       company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
       manifest_storage_ref, manifest_sha256, artifact_count, feed_cuts_json, created_by_principal_id
     ) VALUES ($1, $2, 0, 0, $3, $4, 0, '{}'::jsonb, $5)`,
    [cid, backupSnapshotId, `local://${tag}/manifest.json`, h('backup'), founder],
  );

  await pool.query(
    `INSERT INTO opc.recovery_drill (
       company_id, id, backup_snapshot_id, prior_recovery_epoch, external_anchor_epoch,
       new_recovery_epoch, rpo_ms, rto_ms, guards_json, feed_reconciliation_json,
       verdict, reconciliation_inventory_ref, executed_by_principal_id
     ) VALUES (
       $1, $2, $3, 0, 1, 1, 0, 10, '{}'::jsonb, '{}'::jsonb,
       'KEEP_STOPPED', 'inv:1', $4
     )`,
    [cid, randomUUID(), backupSnapshotId, founder],
  );

  const missionId = randomUUID();
  await pool.query(
    `INSERT INTO opc.initiative_head (company_id, mission_id, revision, version, enabled, scan_watermark)
     VALUES ($1, $2, 0, 0, false, clock_timestamp())`,
    [cid, missionId],
  );

  await pool.query(
    `INSERT INTO opc.initiative_policy_revision (
       company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref,
       budget_ref, approval_ref, content_hash, valid_from, valid_until, anchor_at,
       interval_seconds, grace_seconds, misfire_policy, max_per_window, window_seconds,
       cooldown_seconds, max_depth
     ) VALUES (
       $1, $2, 1, $3, 'goal:1', 'cron:hourly',
       'env:1', 'appr:1', $4, clock_timestamp() - interval '1 hour',
       clock_timestamp() + interval '1 day', clock_timestamp(),
       3600, 60, 'SKIP', 1, 3600, 60, 1
     )`,
    [cid, missionId, founder, h('init-policy')],
  );

  const occKey = `occ-${tag}-1`;
  await pool.query(
    `INSERT INTO opc.initiative_occurrence (
       company_id, mission_id, occurrence_key, revision, payload_hash, source_kind, slot_at, outcome
     ) VALUES ($1, $2, $3, 1, $4, 'TIME', clock_timestamp(), 'PROPOSAL_CANDIDATE_ONLY')`,
    [cid, missionId, occKey, h('init-occ')],
  );

  await pool.query(
    `INSERT INTO opc.initiative_task_binding (
       company_id, mission_id, occurrence_key, outcome, task_id, approval_ref
     ) VALUES ($1, $2, $3, 'PROPOSAL_CANDIDATE_ONLY', $4, 'appr:1')`,
    [cid, missionId, occKey, core.taskId],
  );

  // Group F: M5 Maturity & Continuity tables (8 tables -> 97/129)
  await pool.query(
    `INSERT INTO opc.asset_retirement_record (
       company_id, id, asset_ref, asset_kind, criticality, lineage_complete,
       impacted_count, impact_closure_hash, blockers_json, decision, approver_principal_id, reason
     ) VALUES ($1, $2, 'asset:1', 'Tool', 'LOW', true, 0, $3, '{}'::jsonb, 'BLOCKED', $4, 'seed')`,
    [cid, randomUUID(), h('retire'), founder],
  );

  const opWindowId = randomUUID();
  await pool.query(
    `INSERT INTO opc.operation_window (
       company_id, id, name, business_scope, window_days, baseline_ref,
       metric_policy_version, owner_principal_id, evaluator_principal_id
     ) VALUES ($1, $2, $3, 'core', 7, 'base:1', 'v1', $4, $5)`,
    [cid, opWindowId, `Window ${tag}`, founder, reviewer],
  );

  const sloSnapshotId = randomUUID();
  await pool.query(
    `INSERT INTO opc.slo_observation_snapshot (
       company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
       error_budget_remaining_bps, burn_rate_bps, unknown_count, measured_rpo_ms, measured_rto_ms,
       cold_start_cost_micro_usd, reuse_cost_micro_usd, human_minutes, cognitive_health_json,
       slo_passed, eligible_for_promotion, snapshot_digest, recorded_by_principal_id
     ) VALUES (
       $1, $2, $3, clock_timestamp(), 10, 10, 20, 30,
       10000, 0, 0, 0, 10,
       0, 0, 0, '{}'::jsonb,
       true, true, $4, $5
     )`,
    [cid, sloSnapshotId, opWindowId, h('slo-snap'), founder],
  );

  await pool.query(
    `INSERT INTO opc.operational_retrospective (
       company_id, id, window_id, snapshot_id, owner_principal_id, reviewer_principal_id, verdict
     ) VALUES ($1, $2, $3, $4, $5, $6, 'ACCEPTED')`,
    [cid, randomUUID(), opWindowId, sloSnapshotId, founder, reviewer],
  );

  const continuityPlanId = randomUUID();
  await pool.query(
    `INSERT INTO opc.provider_continuity_plan (
       company_id, id, provider_key, primary_account_id, max_429_backoff_ms,
       emergency_reserve_slots, aging_threshold_seconds
     ) VALUES ($1, $2, 'openai', $3, 1000, 1, 60)`,
    [cid, continuityPlanId, providerAccountId],
  );

  await pool.query(
    `INSERT INTO opc.continuity_drill_record (
       company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
       account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented,
       quota_caps_preserved, reconciled_billing_micro_usd, verdict, executed_by_principal_id
     ) VALUES (
       $1, $2, $3, 'RATE_LIMIT_429', 'RATE_LIMIT_429', 'REBUILD', 'CAPACITY_LIMITED',
       true, true, true, true, 0, 'PASS', $4
     )`,
    [cid, randomUUID(), continuityPlanId, founder],
  );

  await pool.query(
    `INSERT INTO opc.degradation_state_log (
       company_id, id, plan_id, previous_tier, next_tier, trigger_reason, actor_principal_id
     ) VALUES ($1, $2, $3, 'FULL', 'CAPACITY_LIMITED', 'seed', $4)`,
    [cid, randomUUID(), continuityPlanId, founder],
  );

  await pool.query(
    `INSERT INTO opc.tech_debt_item (
       company_id, id, asset_ref, asset_kind, criticality, owner_principal_id,
       purpose, maintenance_commitment, exit_criteria, upkeep_cost_micro_usd
     ) VALUES ($1, $2, 'asset:1', 'Tool', 'LOW', $3, 'seed', 'monthly', 'none', 0)`,
    [cid, randomUUID(), founder],
  );

  // Group G: M6 Resource Optimization tables (10 tables -> 107/129)
  await pool.query(
    `INSERT INTO opc.cognitive_strategy_profile (
       id, company_id, name, domain, tier, rag_config_json, capabilities_json, cost_profile_json,
       verification_tier, reasoning_effort, data_residency, quality_lower_bound_bps, fit_score_bps, status
     ) VALUES (
       $1, $2, $3, 'general', 'T1', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
       'standard', 'medium', 'us', 9000, 9000, 'DRAFT'
     )`,
    [randomUUID(), cid, `Strategy ${tag}`],
  );

  const computePoolId = randomUUID();
  await pool.query(
    `INSERT INTO opc.compute_pool (
       id, company_id, pool_key, placement, region, data_residency_policy, isolation_level,
       vram_capacity_mb, slot_capacity, max_temp_celsius, status
     ) VALUES ($1, $2, $3, 'LOCAL_CPU', 'local', 'local', 'container', 4096, 4, 85, 'ONLINE')`,
    [computePoolId, cid, `pool-${tag}-1`],
  );

  const computeNodeId = randomUUID();
  await pool.query(
    `INSERT INTO opc.compute_node_registration (
       id, company_id, pool_id, service_principal_id, deployment_version,
       failure_domain, boot_nonce, active_session_ref, status
     ) VALUES ($1, $2, $3, $4, '1.0', 'az-1', $5, $6, 'ACTIVE')`,
    [computeNodeId, cid, computePoolId, founder, `nonce-${tag}`, `sess-${tag}`],
  );

  const computeLeaseId = randomUUID();
  await pool.query(
    `INSERT INTO opc.compute_lease (
       id, company_id, pool_id, node_id, holder_principal_id,
       vram_reserved_mb, slots_reserved, state, lease_epoch
     ) VALUES ($1, $2, $3, $4, $5, 512, 1, 'ACTIVE', 1)`,
    [computeLeaseId, cid, computePoolId, computeNodeId, worker],
  );

  const datasetId = randomUUID();
  await pool.query(
    `INSERT INTO opc.training_dataset (
       id, company_id, name, split, rights_ref, provider_tos_allows_distillation, pii_cleared,
       residency_region, status, source_refs_json, dataset_digest, expires_at, created_by_principal_id
     ) VALUES (
       $1, $2, $3, 'TRAIN', 'rights:1', true, true,
       'local', 'DRAFT', '["src:1"]'::jsonb, $4, clock_timestamp() + interval '1 day', $5
     )`,
    [datasetId, cid, `DS ${tag}`, h('train-ds'), founder],
  );

  const distillJobId = randomUUID();
  await pool.query(
    `INSERT INTO opc.distillation_job (
       id, company_id, dataset_id, teacher_model_ref, student_base_ref, baseline_comparison_ref,
       research_budget_cap_micro_usd, status, owner_principal_id, evaluator_principal_id
     ) VALUES ($1, $2, $3, 'teacher:v1', 'student:v1', 'base:v1', 100000, 'PENDING', $4, $5)`,
    [distillJobId, cid, datasetId, founder, reviewer],
  );

  await pool.query(
    `INSERT INTO opc.distillation_checkpoint (
       id, company_id, job_id, dataset_id, owner_principal_id, artifact_digest, status
     ) VALUES ($1, $2, $3, $4, $5, $6, 'EVALUATING')`,
    [randomUUID(), cid, distillJobId, datasetId, founder, h('distill-ckpt')],
  );

  const routingPolicyId = randomUUID();
  await pool.query(
    `INSERT INTO opc.routing_weight_policy (
       id, company_id, scope, mode, bounds_json, fixed_weights_json, active_weights_json,
       exploration_cap_micro_usd, cooldown_seconds, min_sample_size, hysteresis_min_gain_bps,
       quality_floor_bps, approval_ref, policy_digest, approved_by_principal_id
     ) VALUES (
       $1, $2, 'general', 'MANUAL', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
       1000, 60, 10, 100, 8000, 'appr:1', $3, $4
     )`,
    [routingPolicyId, cid, h('routing-pol'), founder],
  );

  await pool.query(
    `INSERT INTO opc.calibration_snapshot (
       id, company_id, policy_id, profile_key, domain, provider_version_tag,
       sample_size, observed_passes, unknown_count, quality_lower_bound_bps,
       action, previous_weight_bps, next_weight_bps, delta_bps,
       reasons_json, snapshot_digest, recorded_by_principal_id
     ) VALUES (
       $1, $2, $3, 'prof-1', 'general', 'v1',
       10, 10, 0, 9000,
       'HOLD', 5000, 5000, 0,
       '[]'::jsonb, $4, $5
     )`,
    [randomUUID(), cid, routingPolicyId, h('calib-snap'), founder],
  );

  await pool.query(
    `INSERT INTO opc.speculative_execution_run (
       id, company_id, task_id, step_id, sandbox_isolated, external_side_effects_blocked,
       branch_count, root_budget_cap_micro_usd, total_branches_cost_micro_usd,
       branches_json, recorded_by_principal_id
     ) VALUES ($1, $2, $3, $4, true, true, 2, 10000, 1000, '["b1","b2"]'::jsonb, $5)`,
    [randomUUID(), cid, core.taskId, core.claimedStepId, founder],
  );

  // Group H: M7 Controlled Self-R&D tables (7 tables -> 114/129)
  const diagFindingId = randomUUID();
  await pool.query(
    `INSERT INTO opc.self_diagnosis_finding (
       id, company_id, signal_key, signal_source, severity, summary, evidence_refs_json,
       reusable_capability_checked, reusable_capability_slugs_json, measured_cost_micro_usd,
       latency_p95_ms, occurrence_count, finding_digest, recorded_by_principal_id
     ) VALUES (
       $1, $2, $3, 'EXECUTION_FRICTION', 'LOW', 'seed finding', '["ev:1"]'::jsonb,
       true, '[]'::jsonb, 100, 50, 1, $4, $5
     )`,
    [diagFindingId, cid, `sig-${tag}-1`, h('diag-finding'), founder],
  );

  const sysPropId = randomUUID();
  const sysBaseHash = h('sys-base');
  const sysCandHash = h('sys-cand');
  const sysDiffDigest = h('sys-diff');
  await pool.query(
    `INSERT INTO opc.system_change_proposal (
       id, company_id, finding_id, title, base_release, baseline_hash, candidate_hash, diff_digest,
       scope_ref, coupled_subsystems_json, risk_level, evidence_refs_json, target_metrics_json,
       dependency_closure_hash, lineage_complete, cost_cap_micro_usd, traffic_cap_bps,
       mutex_group, rollback_plan_json, proposer_principal_id, implementer_principal_id, status
     ) VALUES (
       $1, $2, $3, $4, 'v1.0', $5, $6, $7,
       'scope:core', '[]'::jsonb, 'LOW', '["ev:1"]'::jsonb, '{}'::jsonb,
       $8, true, 50000, 1000,
       'mg-1', '{}'::jsonb, $9, $9, 'REVIEW'
     )`,
    [
      sysPropId,
      cid,
      diagFindingId,
      `SysProp ${tag}`,
      sysBaseHash,
      sysCandHash,
      sysDiffDigest,
      h('sys-dep-closure'),
      worker,
    ],
  );

  const attestationId = randomUUID();
  await pool.query(
    `INSERT INTO opc.build_attestation (
       id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
       source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
       network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
       proposer_principal_id, implementer_principal_id, verifier_principal_id,
       sample_size, observed_passes, unknown_count, verdict,
       rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest
     ) VALUES (
       $1, $2, $3, $4, $5, 'scope:core',
       $6, $7, $8, 'sha256:seed',
       'none', false, true, '{}'::jsonb,
       $9, $9, $10,
       10, 10, 0, 'PASS',
       100, 50, $11
     )`,
    [
      attestationId,
      cid,
      sysPropId,
      sysBaseHash,
      sysCandHash,
      h('src-digest'),
      sysDiffDigest,
      h('lock-digest'),
      worker,
      reviewer,
      h('attest-digest'),
    ],
  );

  const releaseDecisionId = randomUUID();
  await pool.query(
    `INSERT INTO opc.system_release_decision (
       id, company_id, proposal_id, attestation_id, baseline_hash, candidate_hash, scope_ref,
       decision, proposer_principal_id, implementer_principal_id, verifier_principal_id,
       approver_principal_id, rollout_policy_json, full_cost_comparison_json,
       net_savings_micro_usd, expires_at, decision_digest
     ) VALUES (
       $1, $2, $3, $4, $5, $6, 'scope:core',
       'CANARY', $7, $7, $8,
       $9, '{}'::jsonb, '{}'::jsonb,
       500, clock_timestamp() + interval '1 day', $10
     )`,
    [
      releaseDecisionId,
      cid,
      sysPropId,
      attestationId,
      sysBaseHash,
      sysCandHash,
      worker,
      reviewer,
      approver,
      h('rel-decision'),
    ],
  );

  const rolloutId = randomUUID();
  await pool.query(
    `INSERT INTO opc.canary_rollout_state (
       id, company_id, proposal_id, release_decision_id, mutex_group,
       current_traffic_bps, traffic_cap_bps, cost_cap_micro_usd, status
     ) VALUES ($1, $2, $3, $4, 'mg-1', 500, 1000, 50000, 'CANARY_ACTIVE')`,
    [rolloutId, cid, sysPropId, releaseDecisionId],
  );

  await pool.query(
    `INSERT INTO opc.canary_telemetry_observation (
       id, company_id, rollout_id, observed_traffic_bps, sample_size, observed_passes,
       unknown_count, error_budget_remaining_bps, slo_breached, security_alert,
       quality_regression, incremental_cost_micro_usd, action_taken, recorded_by_principal_id
     ) VALUES ($1, $2, $3, 500, 10, 10, 0, 10000, false, false, false, 100, 'CONTINUE', $4)`,
    [randomUUID(), cid, rolloutId, founder],
  );

  await pool.query(
    `INSERT INTO opc.rollback_execution_log (
       id, company_id, proposal_id, rollout_id, previous_release_ref, data_migration_compatible,
       fenced_worker_count, fenced_worker_epoch, reconcile_refs_json,
       historical_facts_preserved, irreversible_effects_reconciled, executed_by_principal_id, reason
     ) VALUES ($1, $2, $3, $4, 'v1.0', true, 0, 1, '[]'::jsonb, true, true, $5, 'seed drill')`,
    [randomUUID(), cid, sysPropId, rolloutId, founder],
  );

  // Group I: Remaining 0008 Hardening tables (8 tables -> 122/129)
  await pool.query(
    `INSERT INTO opc.combined_regression_attestation (
       id, company_id, mutex_group, covered_proposals_json, sandbox_image_digest,
       network_mode, prod_creds_present, firewall_passed, sample_size, observed_passes,
       unknown_count, verdict, ci_receipt_digest, verifier_principal_id, attestation_digest
     ) VALUES (
       $1, $2, 'mg-1', '["p1","p2"]'::jsonb, 'sha256:seed',
       'none', false, true, 10, 10,
       0, 'PASS', $3, $4, $5
     )`,
    [randomUUID(), cid, h('ci-rcpt'), reviewer, h('comb-attest')],
  );

  await pool.query(
    `INSERT INTO opc.compute_termination_evidence (
       id, company_id, lease_id, lease_epoch, verifier_source, exit_evidence_hash,
       verified_stopped, verified_by_principal_id
     ) VALUES ($1, $2, $3, 1, 'cgroups', $4, true, $5)`,
    [randomUUID(), cid, computeLeaseId, h('term-ev'), founder],
  );

  await pool.query(
    `INSERT INTO opc.continuity_probe_claim (
       company_id, idempotency_key, request_hash, plan_id, claimed_by_principal_id
     ) VALUES ($1, $2, $3, $4, $5)`,
    [cid, `probe-${tag}-1`, h('probe'), continuityPlanId, founder],
  );

  await pool.query(
    `INSERT INTO opc.cost_measurement_record (
       id, company_id, role, scope_ref, target_hash, workload_unit_key, sample_size,
       observation_window_seconds, source_kind, direct_execution_micro_usd, maintenance_micro_usd,
       human_minutes, human_minutes_cost_micro_usd, full_cost_micro_usd,
       evidence_refs_json, measurement_digest, recorded_by_principal_id
     ) VALUES (
       $1, $2, 'BASELINE', 'scope:core', $3, 'wu-1', 10,
       60, 'MEASURED_LEDGER', 100, 20,
       0, 0, 120,
       '["ev:1"]'::jsonb, $4, $5
     )`,
    [randomUUID(), cid, h('cost-target'), h('cost-meas'), founder],
  );

  await pool.query(
    `INSERT INTO opc.routing_feedback_observation (
       id, company_id, policy_id, profile_key, domain, provider_account_id,
       provider_version_tag, step_result_id, outcome, net_gain_bps,
       observed_cost_micro_usd, recorded_by_principal_id
     ) VALUES ($1, $2, $3, 'prof-1', 'general', $4, 'v1', $5, 'PASS', 50, 100, $6)`,
    [randomUUID(), cid, routingPolicyId, providerAccountId, stepResultId, founder],
  );

  await pool.query(
    `INSERT INTO opc.speculative_branch_receipt (
       id, company_id, speculation_batch_key, task_id, step_id, branch_ref,
       envelope_id, reserved_micro_usd, status
     ) VALUES ($1, $2, $3, $4, $5, 'b1', $6, 100, 'RESERVED')`,
    [randomUUID(), cid, `batch-${tag}-1`, core.taskId, core.claimedStepId, core.envelopeId],
  );

  await pool.query(
    `INSERT INTO opc.system_scope_baseline (
       company_id, scope_ref, current_baseline_hash, active_release_ref, registered_by_principal_id
     ) VALUES ($1, 'scope:core', $2, 'v1.0', $3)`,
    [cid, sysBaseHash, founder],
  );

  await pool.query(
    `INSERT INTO opc.system_scope_baseline_history (
       id, company_id, scope_ref, baseline_hash, release_ref, sequence_no
     ) VALUES ($1, $2, 'scope:core', $3, 'v1.0', 1)`,
    [randomUUID(), cid, sysBaseHash],
  );

  // Group J: 0009 Founder Threads & Media tables (5 tables -> 127/129)
  const threadId = randomUUID();
  await pool.query(
    `INSERT INTO opc.conversation_thread (company_id, id, created_by_principal_id, kind, title)
     VALUES ($1, $2, $3, 'inbox', $4)`,
    [cid, threadId, founder, `Inbox ${tag}`],
  );

  const convMsgId = randomUUID();
  await pool.query(
    `INSERT INTO opc.conversation_message (company_id, id, thread_id, seq_no, role, content)
     VALUES ($1, $2, $3, 1, 'user', $4)`,
    [cid, convMsgId, threadId, `Hello from ${tag}`],
  );

  await pool.query(
    `INSERT INTO opc.media_attachment (
       company_id, id, uploaded_by_principal_id, direction, original_filename, safe_filename,
       media_kind, mime_type, byte_length, content_hash, storage_ref
     ) VALUES (
       $1, $2, $3, 'input', 'seed.txt', 'seed.txt',
       'document', 'text/plain', 4, $4, $5
     )`,
    [cid, randomUUID(), founder, h('media-att'), `local://${tag}/seed.txt`],
  );

  await pool.query(
    `INSERT INTO opc.media_storage_reservation (company_id, id, reserved_bytes, status, expires_at)
     VALUES ($1, $2, 1024, 'ACTIVE', clock_timestamp() + interval '1 hour')`,
    [cid, randomUUID()],
  );

  await pool.query(
    `INSERT INTO opc.proposal_dispatch (
       company_id, id, thread_id, source_message_id, proposal_id, actor_principal_id,
       phase, create_idempotency_key, ready_idempotency_key, normalized_payload_json, public_proposal_json
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       'PREPARED', $7, $8, '{}'::jsonb, '{}'::jsonb
     )`,
    [cid, randomUUID(), threadId, convMsgId, `prop-${tag}-1`, founder, `ck-${tag}-1`, `rk-${tag}-1`],
  );

  // Group K: 0010 Orchestration Clarification & Replan tables (2 tables -> 129/129)
  await pool.query(
    `INSERT INTO opc.clarification_request (
       company_id, id, task_id, step_id, run_id, question, rationale, resume_hint,
       correlation_key, idempotency_key
     ) VALUES ($1, $2, $3, $4, $5, 'Confirm scope?', 'Need input', 'Proceed', $6, $7)`,
    [cid, randomUUID(), core.taskId, core.claimedStepId, core.runId, `corr-${tag}-1`, `clar-${tag}-1`],
  );

  await pool.query(
    `INSERT INTO opc.step_execution_diagnostic (company_id, id, task_id, step_id, selection_reason)
     VALUES ($1, $2, $3, $4, $5)`,
    [cid, randomUUID(), core.taskId, core.claimedStepId, `diag-${tag}-1`],
  );

  return core;
}

describe('Batch 5B: PostgreSQL RLS Formal Migration Readiness (Suite-Owned Disposable PG16 Cluster)', () => {
  beforeAll(async () => {
    const containerName = `opc-rls-readiness-pg16-${randomBytes(6).toString('hex')}`;
    const containerId = await runDocker([
      'run',
      '-d',
      '--rm',
      '--name',
      containerName,
      '-p',
      '127.0.0.1:0:5432',
      '-e',
      `POSTGRES_USER=${DISPOSABLE_DBA_USER}`,
      '-e',
      `POSTGRES_PASSWORD=${DISPOSABLE_DBA_PASSWORD}`,
      '-e',
      `POSTGRES_DB=${DISPOSABLE_INIT_DB}`,
      DISPOSABLE_PG_IMAGE,
    ]);

    let adminPool: PgPool | undefined;
    try {
      const portOut = await runDocker(['port', containerId, '5432/tcp']);
      const match = portOut.match(/127\.0\.0\.1:(\d+)/);
      if (!match?.[1]) {
        throw new Error(`Unable to parse disposable PG16 loopback port from: ${portOut}`);
      }
      const hostPort = Number(match[1]);
      const buildConnectionString = (
        dbName: string,
        user = DISPOSABLE_DBA_USER,
        password = DISPOSABLE_DBA_PASSWORD,
      ): string =>
        `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${hostPort}/${dbName}`;

      const initConnStr = buildConnectionString(DISPOSABLE_INIT_DB);
      await waitForDisposablePgReady(containerId, initConnStr);

      const adminConnectionString = buildConnectionString('postgres');
      adminPool = createPgPool(adminConnectionString);

      // Fail-closed: assert fresh disposable cluster contains ZERO opc_app / opc_runtime roles prior to first apply!
      const preRoles = await adminPool.query<{ readonly rolname: string }>(
        `SELECT rolname FROM pg_roles WHERE rolname IN ('opc_app', 'opc_runtime')`,
      );
      expect(preRoles.rows).toHaveLength(0);

      disposableCluster = {
        containerId,
        containerName,
        hostPort,
        adminConnectionString,
        adminPool,
        buildConnectionString,
      };
    } catch (setupError) {
      const cleanupErrors: unknown[] = [];
      if (adminPool !== undefined) {
        try {
          await adminPool.end();
        } catch (poolErr) {
          cleanupErrors.push(poolErr);
        }
      }
      try {
        await removeAndVerifyDisposableContainer(containerId, containerName);
      } catch (cleanupErr) {
        cleanupErrors.push(cleanupErr);
      }
      if (cleanupErrors.length > 0) {
        const setupMsg = setupError instanceof Error ? setupError.message : String(setupError);
        const cleanupMsgs = cleanupErrors
          .map((e) => (e instanceof Error ? e.message : String(e)))
          .join('; ');
        throw new AggregateError(
          [setupError, ...cleanupErrors],
          `Disposable PG16 setup failed (${setupMsg}); cleanup also failed (${cleanupMsgs})`,
        );
      }
      throw setupError;
    }
  }, 120_000);

  afterAll(async () => {
    const cluster = disposableCluster;
    disposableCluster = undefined;
    if (cluster === undefined) {
      return;
    }
    const teardownErrors: unknown[] = [];
    try {
      await cluster.adminPool.end();
    } catch (poolErr) {
      teardownErrors.push(poolErr);
    }
    try {
      await removeAndVerifyDisposableContainer(cluster.containerId, cluster.containerName);
    } catch (containerErr) {
      teardownErrors.push(containerErr);
    }
    if (teardownErrors.length === 1) {
      throw teardownErrors[0];
    }
    if (teardownErrors.length > 1) {
      const msgs = teardownErrors
        .map((e) => (e instanceof Error ? e.message : String(e)))
        .join('; ');
      throw new AggregateError(
        teardownErrors,
        `Disposable PG16 teardown failed with multiple errors: ${msgs}`,
      );
    }
  }, 60_000);

  it(
    'seeds ALL 129/129 opc.* tables with FK-valid Company A + B rows pre-0011, enforces 129/129 RLS isolation + digests as opc_app, and rolls back with 100% 129/129 data preservation',
    async () => {
      await withDisposableMigratedDb(async (ctx) => {
        const allTables = await listAllOpcBaseTables(ctx.dbaPool);
        expect(allTables).toHaveLength(129);

        // 1. Pre-migration FK-valid seeding of BOTH Company A and Company B across ALL 129 tables!
        const bus = new CommandBus(ctx.dbaPool);
        const seedA = await seedAll129TablesForCompany(ctx.dbaPool, bus, 'alpha');
        const seedB = await seedAll129TablesForCompany(ctx.dbaPool, bus, 'beta');

        // Capture authoritative pre-0011 snapshot across ALL 129 tables (assert countA >= 1 && countB >= 1).
        const preSnapshot = await captureAll129TenantSnapshot(
          ctx.dbaPool,
          allTables,
          seedA.companyId,
          seedB.companyId,
        );
        expect(preSnapshot.size).toBe(129);
        for (const tbl of allTables) {
          const entry = preSnapshot.get(tbl)!;
          expect(entry.countA, `Pre-0011 Company A row count for opc.${tbl}`).toBeGreaterThanOrEqual(
            1,
          );
          expect(entry.countB, `Pre-0011 Company B row count for opc.${tbl}`).toBeGreaterThanOrEqual(
            1,
          );
          expect(entry.digestA, `Pre-0011 digests for opc.${tbl} must differ between A and B`).not.toBe(
            entry.digestB,
          );
        }

        // 2. Apply 0011 candidate over populated DB + idempotent second apply!
        const roles = await applyCandidateAndProvisionRoles(ctx, { assertAbsentBeforeApply: true });
        try {
          await withTransaction(ctx.dbaPool, async (client) => {
            await client.query(ctx.candidateSql);
          });

          // Verify catalog gate: 129/129 ENABLE+FORCE RLS, 129/129 policies, 499/499 tenant FKs, 10 runtime helpers, role flags.
          const catalogRes = await ctx.dbaPool.query<{
            readonly relname: string;
            readonly relrowsecurity: boolean;
            readonly relforcerowsecurity: boolean;
            readonly policy_count: number;
          }>(
            `SELECT
               c.relname,
               c.relrowsecurity,
               c.relforcerowsecurity,
               (
                 SELECT count(*)::int
                 FROM pg_policies p
                 WHERE p.schemaname = 'opc' AND p.tablename = c.relname
               ) AS policy_count
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'opc' AND c.relkind = 'r'
             ORDER BY c.relname ASC`,
          );
          expect(catalogRes.rows).toHaveLength(129);
          for (const row of catalogRes.rows) {
            expect(row.relrowsecurity, `opc.${row.relname} relrowsecurity`).toBe(true);
            expect(row.relforcerowsecurity, `opc.${row.relname} relforcerowsecurity`).toBe(true);
            expect(row.policy_count, `opc.${row.relname} policy_count`).toBeGreaterThanOrEqual(1);
          }

          const fkRes = await ctx.dbaPool.query<{
            readonly total_fks: number;
            readonly fks_with_company_id: number;
          }>(
            `SELECT
               count(*)::int AS total_fks,
               count(*) FILTER (
                 WHERE EXISTS (
                   SELECT 1
                   FROM unnest(con.conkey) AS ck(attnum)
                   JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ck.attnum
                   WHERE a.attname = 'company_id'
                 )
               )::int AS fks_with_company_id
             FROM pg_constraint con
             JOIN pg_class rel ON rel.oid = con.conrelid
             JOIN pg_namespace n ON n.oid = rel.relnamespace
             WHERE n.nspname = 'opc' AND con.contype = 'f'`,
          );
          expect(fkRes.rows[0]).toEqual({ total_fks: 499, fks_with_company_id: 499 });

          const baseRolesRes = await ctx.dbaPool.query<{
            readonly rolname: string;
            readonly rolsuper: boolean;
            readonly rolbypassrls: boolean;
            readonly rolcreatedb: boolean;
            readonly rolcreaterole: boolean;
            readonly rolcanlogin: boolean;
            readonly rolinherit: boolean;
          }>(
            `SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin, rolinherit
             FROM pg_roles
             WHERE rolname IN ('opc_app', 'opc_runtime')
             ORDER BY rolname ASC`,
          );
          expect(baseRolesRes.rows).toEqual([
            {
              rolname: 'opc_app',
              rolsuper: false,
              rolbypassrls: false,
              rolcreatedb: false,
              rolcreaterole: false,
              rolcanlogin: false,
              rolinherit: false,
            },
            {
              rolname: 'opc_runtime',
              rolsuper: false,
              rolbypassrls: false,
              rolcreatedb: false,
              rolcreaterole: false,
              rolcanlogin: false,
              rolinherit: false,
            },
          ]);

          const appLoginFlags = await roles.appPool.query<{
            readonly active_user: string;
            readonly rolsuper: boolean;
            readonly rolbypassrls: boolean;
            readonly has_app: boolean;
            readonly has_rt: boolean;
          }>(
            `SELECT
               current_user AS active_user,
               rolsuper,
               rolbypassrls,
               pg_has_role(current_user, 'opc_app', 'USAGE') AS has_app,
               pg_has_role(current_user, 'opc_runtime', 'USAGE') AS has_rt
             FROM pg_roles
             WHERE rolname = current_user`,
          );
          expect(appLoginFlags.rows[0]).toEqual({
            active_user: roles.appRoleName,
            rolsuper: false,
            rolbypassrls: false,
            has_app: true,
            has_rt: false,
          });

          // 3. ALL 129/129 tables return 0 rows as opc_app when app.company_id is unset, '', or 'not-a-uuid'.
          for (const gucCase of [
            { label: 'unset', value: null },
            { label: 'empty', value: '' },
            { label: 'malformed', value: 'not-a-uuid' },
          ] as const) {
            await withTransaction(roles.appPool, async (client) => {
              if (gucCase.value !== null) {
                await client.query("SELECT set_config('app.company_id', $1, true)", [gucCase.value]);
              }
              const cur = await client.query<{ readonly cid: string | null }>(
                'SELECT opc.current_company_id() AS cid',
              );
              expect(cur.rows[0]?.cid).toBeNull();
              for (const tbl of allTables) {
                const cntRes = await client.query<{ readonly cnt: number }>(
                  `SELECT count(*)::int AS cnt FROM opc."${tbl}"`,
                );
                expect(
                  cntRes.rows[0]?.cnt,
                  `opc.${tbl} must return 0 when GUC is ${gucCase.label}`,
                ).toBe(0);
              }
            });
          }

          // 4. Bound to Company A -> exact countA & digestA across ALL 129/129 tables (0 Company B rows!).
          const visibleA = await captureVisibleSnapshotUnderRls(
            roles.appPool,
            allTables,
            seedA.companyId,
          );
          for (const tbl of allTables) {
            const expected = preSnapshot.get(tbl)!;
            const actual = visibleA.get(tbl)!;
            expect(actual.count, `opc.${tbl} Company A count mismatch under RLS`).toBe(
              expected.countA,
            );
            expect(actual.digest, `opc.${tbl} Company A digest mismatch under RLS`).toBe(
              expected.digestA,
            );
          }

          // 5. Bound to Company B -> exact countB & digestB across ALL 129/129 tables (0 Company A rows!).
          const visibleB = await captureVisibleSnapshotUnderRls(
            roles.appPool,
            allTables,
            seedB.companyId,
          );
          for (const tbl of allTables) {
            const expected = preSnapshot.get(tbl)!;
            const actual = visibleB.get(tbl)!;
            expect(actual.count, `opc.${tbl} Company B count mismatch under RLS`).toBe(
              expected.countB,
            );
            expect(actual.digest, `opc.${tbl} Company B digest mismatch under RLS`).toBe(
              expected.digestB,
            );
          }

          // 6. Cross-tenant UPDATE/DELETE affect 0 rows; cross-tenant INSERT/re-parenting, unset INSERT, TRUNCATE & migrations tampering throw 42501.
          await withTransaction(roles.appPool, async (client) => {
            await client.query("SELECT set_config('app.company_id', $1, true)", [seedA.companyId]);
            const crossUpd = await client.query(
              `UPDATE opc.task SET title = 'tampered-by-a' WHERE id = $1`,
              [seedB.taskId],
            );
            expect(crossUpd.rowCount).toBe(0);

            const crossDel = await client.query('DELETE FROM opc.task WHERE id = $1', [
              seedB.taskId,
            ]);
            expect(crossDel.rowCount).toBe(0);
          });

          await expectPgErrorCode(
            withTransaction(roles.appPool, async (client) => {
              await client.query(
                `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
                 VALUES ($1, $2, $3, $4, 'Unset GUC Blocked Task', 'DRAFT')`,
                [seedA.companyId, randomUUID(), seedA.rootOrgId, seedA.founderPrincipalId],
              );
            }),
            '42501',
          );

          await expectPgErrorCode(
            withTransaction(roles.appPool, async (client) => {
              await client.query("SELECT set_config('app.company_id', $1, true)", [seedA.companyId]);
              await client.query(
                `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
                 VALUES ($1, $2, $3, $4, 'Forged Cross-Tenant Task', 'DRAFT')`,
                [seedB.companyId, randomUUID(), seedB.rootOrgId, seedB.founderPrincipalId],
              );
            }),
            '42501',
          );

          await expectPgErrorCode(
            withTransaction(roles.appPool, async (client) => {
              await client.query("SELECT set_config('app.company_id', $1, true)", [seedA.companyId]);
              await client.query(
                `UPDATE opc.task
                 SET company_id = $1, org_id = $2, created_by_principal_id = $3
                 WHERE id = $4`,
                [seedB.companyId, seedB.rootOrgId, seedB.founderPrincipalId, seedA.taskId],
              );
            }),
            '42501',
          );

          await expectPgErrorCode(
            withTransaction(roles.appPool, async (client) => {
              await client.query("SELECT set_config('app.company_id', $1, true)", [seedA.companyId]);
              await client.query('TRUNCATE TABLE opc.audit_log');
            }),
            '42501',
          );

          await expectPgErrorCode(
            roles.appPool.query(
              `INSERT INTO public.opc_schema_migrations (filename, sha256) VALUES ('9999_forged.sql', '00')`,
            ),
            '42501',
          );
        } finally {
          await roles.closeAndCleanupRoles();
        }

        // 7. Apply 0011 rollback twice (idempotent) & assert 0/129 RLS, 0 policies, 0 helpers, AND 100% 129/129 digest preservation!
        await withTransaction(ctx.dbaPool, async (client) => {
          await client.query(ctx.rollbackSql);
        });
        await withTransaction(ctx.dbaPool, async (client) => {
          await client.query(ctx.rollbackSql);
        });

        const rlsCheck = await ctx.dbaPool.query<{
          readonly total_tables: number;
          readonly rls_enabled: number;
          readonly rls_forced: number;
        }>(
          `SELECT
             count(*)::int AS total_tables,
             count(*) FILTER (WHERE c.relrowsecurity)::int AS rls_enabled,
             count(*) FILTER (WHERE c.relforcerowsecurity)::int AS rls_forced
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'opc' AND c.relkind = 'r'`,
        );
        expect(rlsCheck.rows[0]).toEqual({
          total_tables: 129,
          rls_enabled: 0,
          rls_forced: 0,
        });

        const policyCount = await ctx.dbaPool.query<{ readonly cnt: number }>(
          `SELECT count(*)::int AS cnt FROM pg_policies WHERE schemaname = 'opc'`,
        );
        expect(policyCount.rows[0]?.cnt).toBe(0);

        const helperCount = await ctx.dbaPool.query<{ readonly cnt: number }>(
          `SELECT count(*)::int AS cnt
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'opc'
             AND (
               p.proname IN ('current_company_id', 'resolve_bearer_token_rls')
               OR p.proname LIKE 'runtime_list_%'
             )`,
        );
        expect(helperCount.rows[0]?.cnt).toBe(0);

        // Verify ALL 129/129 tables match the pre-0011 (countA, countB, digestA, digestB) byte-for-byte!
        const postRollbackSnapshot = await captureAll129TenantSnapshot(
          ctx.dbaPool,
          allTables,
          seedA.companyId,
          seedB.companyId,
        );
        for (const tbl of allTables) {
          expect(
            postRollbackSnapshot.get(tbl),
            `opc.${tbl} snapshot drifted after 0011 apply + rollback`,
          ).toEqual(preSnapshot.get(tbl));
        }

        await dropBaseRolesOnDisposableCluster(ctx.cluster);
      });
    },
    120_000,
  );

  it(
    'verifies same-tenant writes, capability_eval_order_seq + trigger, company bootstrap, opc.resolve_bearer_token_rls, and max: 1 pool pg_backend_pid() GUC reset',
    async () => {
      await withDisposableMigratedDb(async (ctx) => {
        const bus = new CommandBus(ctx.dbaPool);
        const seedA = await seedCoreTenantFixture(ctx.dbaPool, bus, 'auth-alpha');
        const seedB = await seedCoreTenantFixture(ctx.dbaPool, bus, 'auth-beta');

        const roles = await applyCandidateAndProvisionRoles(ctx, { assertAbsentBeforeApply: true });
        try {
          // 1. Same-tenant INSERT, capability_eval_order_seq + stamp_evaluation_record() trigger, and pre-bound opc.company bootstrap.
          await withTransaction(roles.appPool, async (client) => {
            await client.query("SELECT set_config('app.company_id', $1, true)", [seedA.companyId]);

            const ownTaskRes = await client.query(
              `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
               VALUES ($1, $2, $3, $4, 'Authorized Tenant A Task', 'DRAFT')`,
              [seedA.companyId, randomUUID(), seedA.rootOrgId, seedA.founderPrincipalId],
            );
            expect(ownTaskRes.rowCount).toBe(1);

            const seqRes = await client.query<{ readonly val: string }>(
              `SELECT nextval('opc.capability_eval_order_seq')::text AS val`,
            );
            expect(BigInt(seqRes.rows[0]!.val)).toBeGreaterThanOrEqual(1n);

            const capId = randomUUID();
            const capVerId = randomUUID();
            const evalId = randomUUID();
            const digest = sha256Hex('cap-rls-seq-trigger');
            await client.query(
              `INSERT INTO opc.capability_identity (company_id, id, slug, kind, owner_org_id, owner_principal_id, description)
               VALUES ($1, $2, 'rls-seq-tool', 'Tool', $3, $4, 'RLS sequence trigger test')`,
              [seedA.companyId, capId, seedA.rootOrgId, seedA.founderPrincipalId],
            );
            await client.query(
              `INSERT INTO opc.capability_version (company_id, id, capability_id, version, kind, status, producer_principal_id, content_hash)
               VALUES ($1, $2, $3, 1, 'Tool', 'DRAFT', $4, $5)`,
              [seedA.companyId, capVerId, capId, seedA.workerPrincipalId, digest],
            );
            const evalInsert = await client.query<{ readonly eval_seq: string }>(
              `INSERT INTO opc.evaluation_record (
                 company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
                 dataset_ref, dataset_hash, rubric_hash, verdict
               ) VALUES ($1, $2, $3, $4, $5, 'ds://rls', $6, $6, 'PASS')
               RETURNING eval_seq::text`,
              [
                seedA.companyId,
                evalId,
                capVerId,
                seedA.workerPrincipalId,
                seedA.founderPrincipalId,
                digest,
              ],
            );
            expect(BigInt(evalInsert.rows[0]!.eval_seq)).toBeGreaterThan(
              BigInt(seqRes.rows[0]!.val),
            );
          });

          const freshCompanyId = randomUUID();
          await withTransaction(roles.appPool, async (client) => {
            await client.query("SELECT set_config('app.company_id', $1, true)", [freshCompanyId]);
            const ins = await client.query<{ readonly id: string }>(
              `INSERT INTO opc.company (id, name) VALUES ($1, 'Bootstrapped Under RLS') RETURNING id`,
              [freshCompanyId],
            );
            expect(ins.rows).toEqual([{ id: freshCompanyId }]);
          });

          // 2. Seed revoked and expired tokens for Company A to verify opc.resolve_bearer_token_rls.
          const revokedRaw = `opc_tok_${randomBytes(32).toString('hex')}`;
          const expiredRaw = `opc_tok_${randomBytes(32).toString('hex')}`;
          await ctx.dbaPool.query(
            `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label, revoked_at)
             VALUES ($1, $2, $3, $4, 'revoked-token', clock_timestamp() - interval '1 minute')`,
            [seedA.companyId, randomUUID(), seedA.founderPrincipalId, hashApiToken(revokedRaw)],
          );
          await ctx.dbaPool.query(
            `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label, expires_at)
             VALUES ($1, $2, $3, $4, 'expired-token', clock_timestamp() - interval '1 minute')`,
            [seedA.companyId, randomUUID(), seedA.founderPrincipalId, hashApiToken(expiredRaw)],
          );

          const activeLookup = await roles.appPool.query<{
            readonly company_id: string;
            readonly principal_id: string;
            readonly kind: string;
            readonly scopes_json: readonly string[];
          }>(
            'SELECT company_id, principal_id, kind, scopes_json FROM opc.resolve_bearer_token_rls($1)',
            [hashApiToken(seedA.founderToken)],
          );
          expect(activeLookup.rows).toHaveLength(1);
          expect(activeLookup.rows[0]?.company_id).toBe(seedA.companyId);
          expect(activeLookup.rows[0]?.principal_id).toBe(seedA.founderPrincipalId);
          expect(activeLookup.rows[0]?.kind).toBe('human');
          expect(Array.isArray(activeLookup.rows[0]?.scopes_json)).toBe(true);
          expect(activeLookup.rows[0]?.scopes_json.length).toBeGreaterThan(0);

          for (const candidateHash of [
            hashApiToken(revokedRaw),
            hashApiToken(expiredRaw),
            sha256Hex('unknown-token'),
            'not-a-sha256-hash',
          ]) {
            const emptyRes = await roles.appPool.query(
              'SELECT * FROM opc.resolve_bearer_token_rls($1)',
              [candidateHash],
            );
            expect(emptyRes.rows).toHaveLength(0);
          }

          const directTokenRes = await roles.appPool.query<{ readonly cnt: number }>(
            'SELECT count(*)::int AS cnt FROM opc.api_token',
          );
          expect(directTokenRes.rows[0]?.cnt).toBe(0);

          await expectPgErrorCode(
            roles.runtimePool.query('SELECT * FROM opc.resolve_bearer_token_rls($1)', [
              hashApiToken(seedA.founderToken),
            ]),
            '42501',
          );

          // 3. Pooled connection reuse (`max: 1`) proving identical `pg_backend_pid()` and clean local GUC reset.
          const PoolCtor = roles.appPool.constructor as PgPoolCtor;
          const singleConnPool = new PoolCtor({
            connectionString: roles.appConnectionString,
            max: 1,
          });
          singleConnPool.on('error', () => undefined);
          try {
            const tx1 = await withTransaction(singleConnPool, async (client) => {
              const pidRes = await client.query<{ readonly pid: number }>(
                'SELECT pg_backend_pid() AS pid',
              );
              await client.query("SELECT set_config('app.company_id', $1, true)", [seedA.companyId]);
              const tasks = await client.query<{ readonly company_id: string }>(
                'SELECT company_id FROM opc.task',
              );
              return { pid: pidRes.rows[0]!.pid, companies: tasks.rows.map((r) => r.company_id) };
            });
            expect(tx1.companies.length).toBeGreaterThanOrEqual(1);
            expect(tx1.companies.every((cid) => cid === seedA.companyId)).toBe(true);

            const tx2 = await withTransaction(singleConnPool, async (client) => {
              const pidRes = await client.query<{ readonly pid: number }>(
                'SELECT pg_backend_pid() AS pid',
              );
              const cidRes = await client.query<{ readonly cid: string | null }>(
                'SELECT opc.current_company_id() AS cid',
              );
              const taskCnt = await client.query<{ readonly cnt: number }>(
                'SELECT count(*)::int AS cnt FROM opc.task',
              );
              return {
                pid: pidRes.rows[0]!.pid,
                cid: cidRes.rows[0]!.cid,
                taskCnt: taskCnt.rows[0]!.cnt,
              };
            });
            expect(tx2.pid).toBe(tx1.pid);
            expect(tx2.cid).toBeNull();
            expect(tx2.taskCnt).toBe(0);

            const tx3 = await withTransaction(singleConnPool, async (client) => {
              const pidRes = await client.query<{ readonly pid: number }>(
                'SELECT pg_backend_pid() AS pid',
              );
              await client.query("SELECT set_config('app.company_id', $1, true)", [seedB.companyId]);
              const tasks = await client.query<{ readonly company_id: string }>(
                'SELECT company_id FROM opc.task',
              );
              return { pid: pidRes.rows[0]!.pid, companies: tasks.rows.map((r) => r.company_id) };
            });
            expect(tx3.pid).toBe(tx1.pid);
            expect(tx3.companies.length).toBeGreaterThanOrEqual(1);
            expect(tx3.companies.every((cid) => cid === seedB.companyId)).toBe(true);
          } finally {
            await singleConnPool.end().catch(() => undefined);
          }
        } finally {
          await roles.closeAndCleanupRoles();
          await withTransaction(ctx.dbaPool, async (client) => {
            await client.query(ctx.rollbackSql);
          }).catch(() => undefined);
          await dropBaseRolesOnDisposableCluster(ctx.cluster);
        }
      });
    },
    120_000,
  );

  it(
    'enforces opc_runtime separation and proves opc.runtime_list_diagnostic_company_ids() includes paused-task & SAFE_STOP/READ_ONLY companies excluded by ready_step helper',
    async () => {
      await withDisposableMigratedDb(async (ctx) => {
        const bus = new CommandBus(ctx.dbaPool);

        // Company A: healthy active company with an unblocked READY step + PENDING wait + promoted Tool.
        const seedA = await seedCoreTenantFixture(ctx.dbaPool, bus, 'rt-healthy', {
          includeSecondReadyStep: true,
        });
        // Company B: NO ready step (only claimed step) + QUEUED agent_request_ticket.
        const seedB = await seedCoreTenantFixture(ctx.dbaPool, bus, 'rt-queued', {
          includeSecondReadyStep: false,
        });
        // Company C: has a READY step on a PAUSED task (`t.paused = true`).
        const seedPaused = await seedCoreTenantFixture(ctx.dbaPool, bus, 'rt-paused', {
          includeSecondReadyStep: true,
        });
        await ctx.dbaPool.query(
          `UPDATE opc.task SET paused = true, paused_reason = 'founder_hold' WHERE company_id = $1 AND id = $2`,
          [seedPaused.companyId, seedPaused.taskId],
        );

        // Company D: has a READY step AND a SAFE_STOP provider_continuity_plan.
        const seedSafeStop = await seedCoreTenantFixture(ctx.dbaPool, bus, 'rt-safestop', {
          includeSecondReadyStep: true,
        });
        const acctSafeStop = randomUUID();
        await ctx.dbaPool.query(
          `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref)
           VALUES ($1, $2, 'openai', $3, 'vault://safestop')`,
          [seedSafeStop.companyId, acctSafeStop, `fp-safestop-${randomUUID()}`],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.provider_continuity_plan (
             company_id, id, provider_key, primary_account_id, degradation_tier,
             max_429_backoff_ms, emergency_reserve_slots, aging_threshold_seconds
           ) VALUES ($1, $2, 'openai', $3, 'SAFE_STOP', 1000, 1, 60)`,
          [seedSafeStop.companyId, randomUUID(), acctSafeStop],
        );

        // Company E: has a READY step AND a READ_ONLY provider_continuity_plan.
        const seedReadOnly = await seedCoreTenantFixture(ctx.dbaPool, bus, 'rt-readonly', {
          includeSecondReadyStep: true,
        });
        const acctReadOnly = randomUUID();
        await ctx.dbaPool.query(
          `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref)
           VALUES ($1, $2, 'openai', $3, 'vault://readonly')`,
          [seedReadOnly.companyId, acctReadOnly, `fp-readonly-${randomUUID()}`],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.provider_continuity_plan (
             company_id, id, provider_key, primary_account_id, degradation_tier,
             max_429_backoff_ms, emergency_reserve_slots, aging_threshold_seconds
           ) VALUES ($1, $2, 'openai', $3, 'READ_ONLY', 1000, 1, 60)`,
          [seedReadOnly.companyId, randomUUID(), acctReadOnly],
        );

        // Seed PENDING wait + promoted Tool on Company A; QUEUED ticket on Company B.
        const anchorA = randomUUID();
        await ctx.dbaPool.query(
          `INSERT INTO opc.wait_anchor (company_id, id, task_id, run_id, step_id, lease_id, anchor_sequence)
           VALUES ($1, $2, $3, $4, $5, $6, 1)`,
          [seedA.companyId, anchorA, seedA.taskId, seedA.runId, seedA.claimedStepId, seedA.leaseId],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.wait_registration (
             company_id, id, anchor_id, task_id, step_id, run_id, wait_kind, anchor_sequence, deadline_at, state
           ) VALUES ($1, $2, $3, $4, $5, $6, 'TIMER', 1, clock_timestamp() + interval '5 minutes', 'PENDING')`,
          [seedA.companyId, randomUUID(), anchorA, seedA.taskId, seedA.claimedStepId, seedA.runId],
        );

        await ctx.dbaPool.query(
          `INSERT INTO opc.agent_request_ticket (
             company_id, id, principal_id, request_kind, request_key, request_hash,
             state, priority, queue_seq, expires_at, request_deadline
           ) VALUES (
             $1, $2, $3, 'model.invoke', 'rls-queue-b', $4,
             'QUEUED', 10, 1, clock_timestamp() + interval '5 minutes', clock_timestamp() + interval '5 minutes'
           )`,
          [seedB.companyId, randomUUID(), seedB.workerPrincipalId, sha256Hex('rls-queued-b')],
        );

        const capId = randomUUID();
        const capVerId = randomUUID();
        const evalId = randomUUID();
        const digest = sha256Hex('promoted-tool-a');
        await ctx.dbaPool.query(
          `INSERT INTO opc.capability_identity (company_id, id, slug, kind, owner_org_id, owner_principal_id, description)
           VALUES ($1, $2, 'promoted-tool-alpha', 'Tool', $3, $4, 'Active tool for runtime discovery')`,
          [seedA.companyId, capId, seedA.rootOrgId, seedA.founderPrincipalId],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.capability_version (company_id, id, capability_id, version, kind, status, producer_principal_id, content_hash)
           VALUES ($1, $2, $3, 1, 'Tool', 'DRAFT', $4, $5)`,
          [seedA.companyId, capVerId, capId, seedA.workerPrincipalId, digest],
        );
        await ctx.dbaPool.query(
          `UPDATE opc.capability_version SET status = 'EVALUATING' WHERE company_id = $1 AND id = $2`,
          [seedA.companyId, capVerId],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.evaluation_record (
             company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
             dataset_ref, dataset_hash, rubric_hash, verdict
           ) VALUES ($1, $2, $3, $4, $5, 'ds://tool-a', $6, $6, 'PASS')`,
          [seedA.companyId, evalId, capVerId, seedA.workerPrincipalId, seedA.founderPrincipalId, digest],
        );
        await ctx.dbaPool.query(
          `UPDATE opc.capability_version SET last_evaluation_id = $3, status = 'CANARY' WHERE company_id = $1 AND id = $2`,
          [seedA.companyId, capVerId, evalId],
        );
        await ctx.dbaPool.query(
          `UPDATE opc.capability_version SET status = 'ACTIVE' WHERE company_id = $1 AND id = $2`,
          [seedA.companyId, capVerId],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.capability_head (company_id, capability_id, active_version_id, active_version, enabled, quarantined)
           VALUES ($1, $2, $3, 1, true, false)`,
          [seedA.companyId, capId, capVerId],
        );

        // Seed positive (Company A) vs negative (Company B) rows for the 4 remaining runtime discovery helpers:
        // (a) `runtime_list_due_org_sweep_company_ids`:
        //     Company A -> expired agent_message + PENDING mailbox_receipt (ELIGIBLE);
        //     Company B -> non-expired agent_message + PENDING mailbox_receipt & non-expired PROPOSED handoff (INELIGIBLE).
        const expiredMsgA = randomUUID();
        await ctx.dbaPool.query(
          `INSERT INTO opc.agent_message (
             company_id, id, sender_id, recipient_id, message_type, idempotency_key,
             payload_hash, request_hash, created_at, expires_at
           ) VALUES (
             $1, $2, $3, $4, 'REQUEST', 'rt-org-expired-a',
             $5, $6, clock_timestamp() - interval '2 hours', clock_timestamp() - interval '1 hour'
           )`,
          [
            seedA.companyId,
            expiredMsgA,
            seedA.founderPrincipalId,
            seedA.workerPrincipalId,
            sha256Hex('rt-org-expired-a-payload'),
            sha256Hex('rt-org-expired-a-req'),
          ],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.mailbox_receipt (company_id, id, message_id, recipient_id, state)
           VALUES ($1, $2, $3, $4, 'PENDING')`,
          [seedA.companyId, randomUUID(), expiredMsgA, seedA.workerPrincipalId],
        );

        const futureMsgB = randomUUID();
        await ctx.dbaPool.query(
          `INSERT INTO opc.agent_message (
             company_id, id, sender_id, recipient_id, message_type, idempotency_key,
             payload_hash, request_hash, created_at, expires_at
           ) VALUES (
             $1, $2, $3, $4, 'REQUEST', 'rt-org-future-b',
             $5, $6, clock_timestamp(), clock_timestamp() + interval '1 hour'
           )`,
          [
            seedB.companyId,
            futureMsgB,
            seedB.founderPrincipalId,
            seedB.workerPrincipalId,
            sha256Hex('rt-org-future-b-payload'),
            sha256Hex('rt-org-future-b-req'),
          ],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.mailbox_receipt (company_id, id, message_id, recipient_id, state)
           VALUES ($1, $2, $3, $4, 'PENDING')`,
          [seedB.companyId, randomUUID(), futureMsgB, seedB.workerPrincipalId],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.handoff_record (
             company_id, id, task_id, old_owner_id, new_owner_id, task_version,
             package_ref, package_hash, state, created_at, expires_at
           ) VALUES (
             $1, $2, $3, $4, $5, 1,
             'pkg://rt-future-b', $6, 'PROPOSED', clock_timestamp(), clock_timestamp() + interval '1 hour'
           )`,
          [
            seedB.companyId,
            randomUUID(),
            seedB.taskId,
            seedB.founderPrincipalId,
            seedB.workerPrincipalId,
            sha256Hex('rt-handoff-future-b'),
          ],
        );

        // (b) `runtime_list_due_proactive_company_ids`:
        //     Company A -> enabled initiative_head (revision=1) with valid policy & due scan_watermark <= now (ELIGIBLE);
        //     Company B -> enabled initiative_head (revision=1) with valid policy & future scan_watermark > now (INELIGIBLE).
        const missionA = randomUUID();
        await ctx.dbaPool.query(
          `INSERT INTO opc.initiative_head (company_id, mission_id, revision, version, enabled, scan_watermark)
           VALUES ($1, $2, 0, 0, false, clock_timestamp() - interval '5 minutes')`,
          [seedA.companyId, missionA],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.initiative_policy_revision (
             company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref,
             budget_ref, approval_ref, content_hash, valid_from, valid_until, anchor_at,
             interval_seconds, grace_seconds, misfire_policy, max_per_window, window_seconds,
             cooldown_seconds, max_depth
           ) VALUES (
             $1, $2, 1, $3, 'goal:rt-a', 'cron:hourly',
             'env:rt-a', 'appr:rt-a', $4, clock_timestamp() - interval '1 hour',
             clock_timestamp() + interval '1 day', clock_timestamp(),
             3600, 60, 'SKIP', 1, 3600, 60, 1
           )`,
          [seedA.companyId, missionA, seedA.founderPrincipalId, sha256Hex('rt-proactive-a')],
        );
        await ctx.dbaPool.query(
          `UPDATE opc.initiative_head
              SET revision = 1, version = 1, enabled = true
            WHERE company_id = $1 AND mission_id = $2`,
          [seedA.companyId, missionA],
        );

        const missionB = randomUUID();
        await ctx.dbaPool.query(
          `INSERT INTO opc.initiative_head (company_id, mission_id, revision, version, enabled, scan_watermark)
           VALUES ($1, $2, 0, 0, false, clock_timestamp() + interval '1 hour')`,
          [seedB.companyId, missionB],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.initiative_policy_revision (
             company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref,
             budget_ref, approval_ref, content_hash, valid_from, valid_until, anchor_at,
             interval_seconds, grace_seconds, misfire_policy, max_per_window, window_seconds,
             cooldown_seconds, max_depth
           ) VALUES (
             $1, $2, 1, $3, 'goal:rt-b', 'cron:hourly',
             'env:rt-b', 'appr:rt-b', $4, clock_timestamp() - interval '1 hour',
             clock_timestamp() + interval '1 day', clock_timestamp(),
             3600, 60, 'SKIP', 1, 3600, 60, 1
           )`,
          [seedB.companyId, missionB, seedB.founderPrincipalId, sha256Hex('rt-proactive-b')],
        );
        await ctx.dbaPool.query(
          `UPDATE opc.initiative_head
              SET revision = 1, version = 1, enabled = true
            WHERE company_id = $1 AND mission_id = $2`,
          [seedB.companyId, missionB],
        );

        // (c) `runtime_list_orphaned_reservation_company_ids`:
        //     Company A -> HELD reservation (risk=0, held>0) on unleased `readyStepId` (ELIGIBLE);
        //     Company B -> HELD reservation (risk=0, held>0) on `claimedStepId` backed by active live lease (INELIGIBLE).
        expect(seedA.readyStepId, 'seedA must have unleased readyStepId').not.toBeNull();
        await ctx.dbaPool.query(
          `INSERT INTO opc.reservation (
             company_id, id, envelope_id, task_id, step_id, original_amount, held, risk, status
           ) VALUES ($1, $2, $3, $4, $5, 500, 500, 0, 'HELD')`,
          [seedA.companyId, randomUUID(), seedA.envelopeId, seedA.taskId, seedA.readyStepId],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.reservation (
             company_id, id, envelope_id, task_id, step_id, original_amount, held, risk, status
           ) VALUES ($1, $2, $3, $4, $5, 500, 500, 0, 'HELD')`,
          [seedB.companyId, randomUUID(), seedB.envelopeId, seedB.taskId, seedB.claimedStepId],
        );

        // (d) `runtime_list_webhook_company_ids(p_purpose)`:
        //     Company A -> ACTIVE subscription for default purpose `'system.webhook_outbox'` (ELIGIBLE for default);
        //     Company B -> REVOKED `'system.webhook_outbox'` (INELIGIBLE for default) + ACTIVE `'custom.audit_hook'` (proves `p_purpose` filtering).
        await ctx.dbaPool.query(
          `INSERT INTO opc.event_subscription (company_id, id, principal_id, purpose, status)
           VALUES ($1, $2, $3, 'system.webhook_outbox', 'ACTIVE')`,
          [seedA.companyId, randomUUID(), seedA.founderPrincipalId],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.event_subscription (company_id, id, principal_id, purpose, status)
           VALUES
             ($1, $2, $3, 'system.webhook_outbox', 'REVOKED'),
             ($1, $4, $3, 'custom.audit_hook', 'ACTIVE')`,
          [seedB.companyId, randomUUID(), seedB.founderPrincipalId, randomUUID()],
        );

        const roles = await applyCandidateAndProvisionRoles(ctx, { assertAbsentBeforeApply: true });
        try {
          const assertUuidOnlyCompanyIds = (
            rows: readonly Record<string, unknown>[],
            label: string,
          ): readonly string[] => {
            expect(rows.length, `${label} must return at least 1 row`).toBeGreaterThanOrEqual(1);
            for (const row of rows) {
              expect(
                Object.keys(row),
                `${label} must return strictly single-column ['company_id']`,
              ).toEqual(['company_id']);
            }
            return rows.map((row) => String(row['company_id']));
          };

          // 1. Direct SELECT by opc_runtime without SET LOCAL app.company_id fails closed (0 rows).
          const directTaskCnt = await roles.runtimePool.query<{ readonly cnt: number }>(
            'SELECT count(*)::int AS cnt FROM opc.task',
          );
          expect(directTaskCnt.rows[0]?.cnt).toBe(0);

          // 2. `runtime_list_ready_step_company_ids()` MUST exclude paused-task, SAFE_STOP, and READ_ONLY companies!
          const readyIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_ready_step_company_ids()',
          );
          expect(
            assertUuidOnlyCompanyIds(readyIds.rows, 'runtime_list_ready_step_company_ids'),
          ).toEqual([seedA.companyId]);

          // 3. `runtime_list_diagnostic_company_ids()` MUST include healthy + paused-task + SAFE_STOP + READ_ONLY companies (and return UUID-only)!
          const diagIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_diagnostic_company_ids()',
          );
          expect(
            [...assertUuidOnlyCompanyIds(diagIds.rows, 'runtime_list_diagnostic_company_ids')].sort(),
          ).toEqual(
            [
              seedA.companyId,
              seedPaused.companyId,
              seedSafeStop.companyId,
              seedReadOnly.companyId,
            ].sort(),
          );

          // 4. Verify positive & negative inclusion/exclusion and strict ['company_id'] shape for ALL remaining 8/10 helpers!
          const activeIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_active_company_ids()',
          );
          expect(
            [...assertUuidOnlyCompanyIds(activeIds.rows, 'runtime_list_active_company_ids')].sort(),
          ).toEqual(
            [
              seedA.companyId,
              seedB.companyId,
              seedPaused.companyId,
              seedSafeStop.companyId,
              seedReadOnly.companyId,
            ].sort(),
          );

          const dueWaitIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_due_wait_company_ids()',
          );
          expect(
            assertUuidOnlyCompanyIds(dueWaitIds.rows, 'runtime_list_due_wait_company_ids'),
          ).toEqual([seedA.companyId]);

          const dueQueueIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_due_queue_company_ids()',
          );
          expect(
            assertUuidOnlyCompanyIds(dueQueueIds.rows, 'runtime_list_due_queue_company_ids'),
          ).toEqual([seedB.companyId]);

          const promotedToolIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_promoted_tool_company_ids()',
          );
          expect(
            assertUuidOnlyCompanyIds(promotedToolIds.rows, 'runtime_list_promoted_tool_company_ids'),
          ).toEqual([seedA.companyId]);

          const dueOrgSweepIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_due_org_sweep_company_ids()',
          );
          expect(
            assertUuidOnlyCompanyIds(dueOrgSweepIds.rows, 'runtime_list_due_org_sweep_company_ids'),
          ).toEqual([seedA.companyId]);

          const dueProactiveIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_due_proactive_company_ids()',
          );
          expect(
            assertUuidOnlyCompanyIds(dueProactiveIds.rows, 'runtime_list_due_proactive_company_ids'),
          ).toEqual([seedA.companyId]);

          const orphanedReservationIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_orphaned_reservation_company_ids()',
          );
          expect(
            assertUuidOnlyCompanyIds(
              orphanedReservationIds.rows,
              'runtime_list_orphaned_reservation_company_ids',
            ),
          ).toEqual([seedA.companyId]);

          const webhookDefaultIds = await roles.runtimePool.query<Record<string, unknown>>(
            'SELECT * FROM opc.runtime_list_webhook_company_ids()',
          );
          expect(
            assertUuidOnlyCompanyIds(
              webhookDefaultIds.rows,
              'runtime_list_webhook_company_ids(default)',
            ),
          ).toEqual([seedA.companyId]);

          const webhookCustomIds = await roles.runtimePool.query<Record<string, unknown>>(
            `SELECT * FROM opc.runtime_list_webhook_company_ids('custom.audit_hook')`,
          );
          expect(
            assertUuidOnlyCompanyIds(
              webhookCustomIds.rows,
              'runtime_list_webhook_company_ids(custom.audit_hook)',
            ),
          ).toEqual([seedB.companyId]);

          // 5. Two-phase per-company RLS execution for a discovered diagnostic company (`seedPaused`).
          await withTransaction(roles.runtimePool, async (client) => {
            await client.query("SELECT set_config('app.company_id', $1, true)", [
              seedPaused.companyId,
            ]);
            const tasks = await client.query<{
              readonly company_id: string;
              readonly paused: boolean;
            }>('SELECT company_id, paused FROM opc.task');
            expect(tasks.rows.length).toBeGreaterThanOrEqual(1);
            expect(tasks.rows.every((r) => r.company_id === seedPaused.companyId)).toBe(true);
            expect(tasks.rows.some((r) => r.paused === true)).toBe(true);
          });

          // 6. opc_app is strictly denied (`42501`) on ALL 10 runtime discovery helpers (including diagnostic)!
          for (const fnCall of [
            'SELECT * FROM opc.runtime_list_active_company_ids()',
            'SELECT * FROM opc.runtime_list_due_wait_company_ids()',
            'SELECT * FROM opc.runtime_list_due_queue_company_ids()',
            'SELECT * FROM opc.runtime_list_ready_step_company_ids()',
            'SELECT * FROM opc.runtime_list_due_org_sweep_company_ids()',
            'SELECT * FROM opc.runtime_list_due_proactive_company_ids()',
            'SELECT * FROM opc.runtime_list_promoted_tool_company_ids()',
            'SELECT * FROM opc.runtime_list_orphaned_reservation_company_ids()',
            'SELECT * FROM opc.runtime_list_webhook_company_ids()',
            'SELECT * FROM opc.runtime_list_diagnostic_company_ids()',
          ]) {
            await expectPgErrorCode(roles.appPool.query(fnCall), '42501');
          }
        } finally {
          await roles.closeAndCleanupRoles();
          await withTransaction(ctx.dbaPool, async (client) => {
            await client.query(ctx.rollbackSql);
          }).catch(() => undefined);
          await dropBaseRolesOnDisposableCluster(ctx.cluster);
        }
      });
    },
    120_000,
  );

  it(
    'rehearses real non-superuser opc_recovery disaster recovery (template1 extensions + GRANT SET ON PARAMETER session_replication_role) and legacy-owned baseline -> Section 3.2-E DBA ownership handoff -> non-superuser opc_migrator 0011 apply & rollback',
    async () => {
      const cluster = getDisposableCluster();
      const [candidateSql, rollbackSql, reportMarkdown] = await Promise.all([
        readFile(CANDIDATE_SQL_PATH, 'utf8'),
        readFile(ROLLBACK_SQL_PATH, 'utf8'),
        readFile(REPORT_MD_PATH, 'utf8'),
      ]);

      // 1. One-time DBA Bootstrap on disposable cluster: pre-install pgcrypto & vector into template1!
      const template1Pool = createPgPool(cluster.buildConnectionString('template1'));
      try {
        await template1Pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
        await template1Pool.query('CREATE EXTENSION IF NOT EXISTS vector');
      } finally {
        await template1Pool.end();
      }

      const suffix = randomBytes(6).toString('hex');
      const recoveryRole = assertSafeIdentifier(`opc_recovery_${suffix}`, 'recoveryRole');
      const migratorRole = assertSafeIdentifier(`opc_migrator_${suffix}`, 'migratorRole');
      const legacyOwnerRole = assertSafeIdentifier(`opc_legacy_${suffix}`, 'legacyOwnerRole');
      const migAppSvcRole = assertSafeIdentifier(`opc_mig_app_svc_${suffix}`, 'migAppSvcRole');
      const recoveryPassword = `rec_pwd_${randomBytes(12).toString('hex')}`;
      const migratorPassword = `mig_pwd_${randomBytes(12).toString('hex')}`;
      const legacyOwnerPassword = `leg_pwd_${randomBytes(12).toString('hex')}`;
      const migAppSvcPassword = `mapp_pwd_${randomBytes(12).toString('hex')}`;

      const tempRoot = await mkdtemp(join(tmpdir(), 'opc-rls-recovery-'));
      let recoveryPool: PgPool | undefined;
      let legacyOwnerPool: PgPool | undefined;
      let dbaTargetPool: PgPool | undefined;
      let migratorPool: PgPool | undefined;
      let migAppPool: PgPool | undefined;
      let migRecoveryPool: PgPool | undefined;
      let migratorTestDbName: string | undefined;

      try {
        // Stage pinned pre-0011 baseline directory (`0000_*.sql` .. `0010_*.sql`) inside tempRoot so
        // DR restore & legacy baseline handoff remain strictly pinned even after 0011 is promoted.
        const pinnedBaselineDir = join(tempRoot, 'baseline-migrations-0000-0010');
        const baselineFiles = await stagePinnedPre0011BaselineMigrationsDir(pinnedBaselineDir);

        // Provision strictly non-superuser opc_recovery and opc_migrator on disposable cluster.
        await cluster.adminPool.query(
          `CREATE ROLE "${recoveryRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${recoveryPassword}'`,
        );
        await cluster.adminPool.query(
          `GRANT SET ON PARAMETER session_replication_role TO "${recoveryRole}"`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${migratorRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${migratorPassword}'`,
        );

        // 2. Verify non-superuser opc_recovery runs the REAL DR restore path end-to-end!
        await withDisposableMigratedDb(async (ctx) => {
          const bus = new CommandBus(ctx.dbaPool);
          const seedA = await seedCoreTenantFixture(ctx.dbaPool, bus, 'dr-alpha', {
            includeSecondReadyStep: true,
          });
          const seedB = await seedCoreTenantFixture(ctx.dbaPool, bus, 'dr-beta');

          const roles = await applyCandidateAndProvisionRoles(ctx, {
            assertAbsentBeforeApply: true,
          });
          try {
            // Confirm opc_app and opc_runtime CANNOT set session_replication_role (42501).
            await expectPgErrorCode(
              withTransaction(roles.appPool, async (client) => {
                await client.query(`SET LOCAL session_replication_role = 'replica'`);
              }),
              '42501',
            );
            await expectPgErrorCode(
              withTransaction(roles.runtimePool, async (client) => {
                await client.query(`SET LOCAL session_replication_role = 'replica'`);
              }),
              '42501',
            );

            // Grant opc_recovery read-only access on source DB (no writes / DDL / sequence nextval() on source!).
            await ctx.dbaPool.query(
              `GRANT CONNECT ON DATABASE "${ctx.dbName}" TO "${recoveryRole}"`,
            );
            await ctx.dbaPool.query(`GRANT USAGE ON SCHEMA opc TO "${recoveryRole}"`);
            await ctx.dbaPool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA opc TO "${recoveryRole}"`);
            await ctx.dbaPool.query(
              `GRANT SELECT ON ALL SEQUENCES IN SCHEMA opc TO "${recoveryRole}"`,
            );

            recoveryPool = createPgPool(
              cluster.buildConnectionString(ctx.dbName, recoveryRole, recoveryPassword),
            );

            // Assert opc_recovery is genuinely non-superuser (`rolsuper = false`).
            const recRoleCheck = await recoveryPool.query<{
              readonly active_user: string;
              readonly rolsuper: boolean;
              readonly rolcreatedb: boolean;
              readonly rolbypassrls: boolean;
              readonly rolcreaterole: boolean;
            }>(
              `SELECT current_user AS active_user, rolsuper, rolcreatedb, rolbypassrls, rolcreaterole
               FROM pg_roles
               WHERE rolname = current_user`,
            );
            expect(recRoleCheck.rows[0]).toEqual({
              active_user: recoveryRole,
              rolsuper: false,
              rolcreatedb: true,
              rolbypassrls: true,
              rolcreaterole: false,
            });

            // Verify opc_recovery can read source DB rows and sequence metadata without mutating sequences (no USAGE/nextval).
            const sourceReadCheck = await recoveryPool.query<{ readonly cnt: number }>(
              `SELECT count(*)::int AS cnt FROM opc.company WHERE id = ANY($1::uuid[])`,
              [[seedA.companyId, seedB.companyId]],
            );
            expect(sourceReadCheck.rows[0]?.cnt).toBe(2);
            const seqReadCheck = await recoveryPool.query<{
              readonly last_value: string;
              readonly can_select: boolean;
              readonly can_usage: boolean;
            }>(
              `SELECT
                 last_value::text AS last_value,
                 has_sequence_privilege(current_user, 'opc.capability_eval_order_seq', 'SELECT') AS can_select,
                 has_sequence_privilege(current_user, 'opc.capability_eval_order_seq', 'USAGE') AS can_usage
               FROM opc.capability_eval_order_seq`,
            );
            expect(seqReadCheck.rows[0]?.can_select).toBe(true);
            expect(seqReadCheck.rows[0]?.can_usage).toBe(false);
            await expectPgErrorCode(
              recoveryPool.query(`SELECT nextval('opc.capability_eval_order_seq')`),
              '42501',
            );

            // Execute REAL createVerifiedBackupSnapshot + executeDisasterRecoveryDrill using opc_recovery as restore target!
            const artifactStore = new LocalArtifactStore(join(tempRoot, 'source-store'));
            const epochAnchor = new FileExternalEpochAnchor(join(tempRoot, 'epoch-anchor'));

            const backup = await createVerifiedBackupSnapshot(bus, artifactStore, {
              companyId: seedA.companyId,
              actorPrincipalId: seedA.founderPrincipalId,
              idempotencyKey: `rls-dr-backup-${suffix}`,
            });

            let verifiedRestoredTargetAsNonSuperuser = false;
            const activeRecoveryPool = recoveryPool;

            const drill = await executeDisasterRecoveryDrill(
              bus,
              artifactStore,
              {
                companyId: seedA.companyId,
                actorPrincipalId: seedA.founderPrincipalId,
                backupSnapshotId: backup.result.snapshotId,
                externalAnchorEpoch: 2,
                reconciliationInventoryRef: 'dr:rls-non-superuser-rehearsal',
                approvalRef: 'appr:rls-dr-rehearsal',
                idempotencyKey: `rls-dr-drill-${suffix}`,
              },
              {
                epochAnchor,
                createRestoreTarget: async ({ drillId }) => {
                  const target = await createEphemeralPgRestoreTarget({
                    sourcePool: activeRecoveryPool,
                    migrationsDir: pinnedBaselineDir,
                    artifactBaseDir: join(tempRoot, 'restore-targets'),
                    label: `rec_${drillId.slice(0, 6)}`,
                  });

                  // Verify restore target connects strictly as non-superuser opc_recovery!
                  const targetRoleRes = await target.pool.query<{
                    readonly active_user: string;
                    readonly rolsuper: boolean;
                  }>(
                    `SELECT current_user AS active_user, rolsuper
                     FROM pg_roles
                     WHERE rolname = current_user`,
                  );
                  expect(targetRoleRes.rows[0]).toEqual({
                    active_user: recoveryRole,
                    rolsuper: false,
                  });

                  return {
                    ...target,
                    cleanup: async () => {
                      // Inspect restored data on target DB right before cleanup drops it.
                      const restoredCompanies = await target.pool.query<{ readonly id: string }>(
                        'SELECT id FROM opc.company ORDER BY id ASC',
                      );
                      expect(restoredCompanies.rows.map((r) => r.id)).toEqual([seedA.companyId]);

                      const restoredTasks = await target.pool.query<{
                        readonly id: string;
                        readonly title: string;
                      }>('SELECT id, title FROM opc.task WHERE id = $1', [seedA.taskId]);
                      expect(restoredTasks.rows).toEqual([
                        { id: seedA.taskId, title: seedA.taskTitle },
                      ]);

                      verifiedRestoredTargetAsNonSuperuser = true;
                      await target.cleanup?.();
                    },
                  };
                },
              },
            );

            expect(drill.result.verdict).toBe('REARM_CANDIDATE');
            expect(drill.result.blockingReasons).toEqual([]);
            expect(verifiedRestoredTargetAsNonSuperuser).toBe(true);
          } finally {
            await recoveryPool?.end().catch(() => undefined);
            recoveryPool = undefined;
            await ctx.dbaPool
              .query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA opc FROM "${recoveryRole}"`)
              .catch(() => undefined);
            await ctx.dbaPool
              .query(`REVOKE ALL ON ALL TABLES IN SCHEMA opc FROM "${recoveryRole}"`)
              .catch(() => undefined);
            await ctx.dbaPool
              .query(`REVOKE USAGE ON SCHEMA opc FROM "${recoveryRole}"`)
              .catch(() => undefined);
            await ctx.dbaPool
              .query(`REVOKE CONNECT ON DATABASE "${ctx.dbName}" FROM "${recoveryRole}"`)
              .catch(() => undefined);
            await roles.closeAndCleanupRoles();
            await withTransaction(ctx.dbaPool, async (client) => {
              await client.query(ctx.rollbackSql);
            }).catch(() => undefined);
            await dropBaseRolesOnDisposableCluster(ctx.cluster);
          }
        });

        // 3. Rehearse existing populated, legacy-owned baseline -> Section 3.2-E DBA Ownership Handoff
        //    -> non-superuser opc_migrator (`rolsuper = false`, `rolcreaterole = false`, `rolbypassrls = true`)
        //    applying 0011 via runMigrations + verifying opc_app isolation + rolling back 0011 losslessly!
        await cluster.adminPool.query(
          `CREATE ROLE opc_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE opc_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${migAppSvcRole}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '${migAppSvcPassword}' IN ROLE opc_app`,
        );
        // Legacy owner mirrors existing `opc` superuser role on `opc_dev`.
        await cluster.adminPool.query(
          `CREATE ROLE "${legacyOwnerRole}" LOGIN SUPERUSER PASSWORD '${legacyOwnerPassword}'`,
        );

        // 3a. Create a fresh database owned by the legacy owner role and run migrations/0000..0010 as that role.
        migratorTestDbName = assertSafeIdentifier(
          `opc_mig_db_${randomBytes(6).toString('hex')}`,
          'migratorTestDbName',
        );
        await cluster.adminPool.query(
          `CREATE DATABASE "${migratorTestDbName}" OWNER "${legacyOwnerRole}"`,
        );

        legacyOwnerPool = createPgPool(
          cluster.buildConnectionString(migratorTestDbName, legacyOwnerRole, legacyOwnerPassword),
        );
        await runMigrations(legacyOwnerPool, pinnedBaselineDir);

        // 3b. Seed real populated rows for BOTH Company A and Company B BEFORE ownership handoff.
        const legacyBus = new CommandBus(legacyOwnerPool);
        const legacySeedA = await seedCoreTenantFixture(legacyOwnerPool, legacyBus, 'legacy-alpha', {
          includeSecondReadyStep: true,
        });
        const legacySeedB = await seedCoreTenantFixture(legacyOwnerPool, legacyBus, 'legacy-beta');

        // Also seed `opc.phase0_fact_canary` (the exact table indexed at 0011 line 74).
        await legacyOwnerPool.query(
          `INSERT INTO opc.phase0_fact_canary (company_id, id, note, embedding)
           VALUES
             ($1, $2, 'legacy-canary-alpha', '[0.1,0.2,0.3]'::vector(3)),
             ($3, $4, 'legacy-canary-beta', '[0.4,0.5,0.6]'::vector(3))`,
          [legacySeedA.companyId, randomUUID(), legacySeedB.companyId, randomUUID()],
        );

        const allLegacyTables = await listAllOpcBaseTables(legacyOwnerPool);
        expect(allLegacyTables).toHaveLength(129);
        const preHandoffSnapshot = await captureAll129TenantSnapshot(
          legacyOwnerPool,
          allLegacyTables,
          legacySeedA.companyId,
          legacySeedB.companyId,
        );
        for (const populatedTbl of [
          'company',
          'company_guard',
          'organization',
          'principal',
          'api_token',
          'budget_account',
          'envelope',
          'task',
          'step',
          'run',
          'lease',
          'action_intent',
          'approval',
          'audit_log',
          'phase0_fact_canary',
        ]) {
          const entry = preHandoffSnapshot.get(populatedTbl);
          expect(entry?.countA, `pre-handoff ${populatedTbl} countA`).toBeGreaterThanOrEqual(1);
          expect(entry?.countB, `pre-handoff ${populatedTbl} countB`).toBeGreaterThanOrEqual(1);
        }

        // Confirm baseline objects are owned by the legacy owner role (NOT opc_migrator) before handoff.
        const preOwnerCheck = await legacyOwnerPool.query<{
          readonly db_owner: string;
          readonly schema_owner: string;
          readonly migrations_owner: string;
          readonly legacy_tables: number;
          readonly migrator_tables: number;
        }>(
          `SELECT
             (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) AS db_owner,
             (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'opc') AS schema_owner,
             (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.opc_schema_migrations'::regclass) AS migrations_owner,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) = $1) AS legacy_tables,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) = $2) AS migrator_tables`,
          [legacyOwnerRole, migratorRole],
        );
        expect(preOwnerCheck.rows[0]).toEqual({
          db_owner: legacyOwnerRole,
          schema_owner: legacyOwnerRole,
          migrations_owner: legacyOwnerRole,
          legacy_tables: 129,
          migrator_tables: 0,
        });

        // 3c. Negative test BEFORE ownership handoff: even with DBA CONNECT grant (and even with schema USAGE),
        //     non-superuser opc_migrator FAILS with SQLSTATE 42501 when attempting to apply 0011!
        dbaTargetPool = createPgPool(cluster.buildConnectionString(migratorTestDbName));
        await dbaTargetPool.query(
          `GRANT CONNECT ON DATABASE "${migratorTestDbName}" TO "${migratorRole}", "${migAppSvcRole}", "${recoveryRole}"`,
        );

        migratorPool = createPgPool(
          cluster.buildConnectionString(migratorTestDbName, migratorRole, migratorPassword),
        );
        const migFlags = await migratorPool.query<{
          readonly active_user: string;
          readonly rolsuper: boolean;
          readonly rolbypassrls: boolean;
          readonly rolcreaterole: boolean;
        }>(
          `SELECT current_user AS active_user, rolsuper, rolbypassrls, rolcreaterole
           FROM pg_roles
           WHERE rolname = current_user`,
        );
        expect(migFlags.rows[0]).toEqual({
          active_user: migratorRole,
          rolsuper: false,
          rolbypassrls: true,
          rolcreaterole: false,
        });

        // With CONNECT only (pre-fix bootstrap state): fails with 42501 (permission denied for schema opc).
        const preHandoffConnectErr = await expectPgErrorCode(
          withTransaction(migratorPool, async (client) => {
            await client.query(candidateSql);
          }),
          '42501',
        );
        expect(preHandoffConnectErr.message).toMatch(/permission denied|must be owner/i);

        // Even with USAGE on schema opc, owner-only DDL (CREATE INDEX on opc.phase0_fact_canary at line 74)
        // STILL fails with 42501 ("must be owner of table phase0_fact_canary") until ownership is transferred.
        await dbaTargetPool.query(`GRANT USAGE ON SCHEMA opc TO "${migratorRole}"`);
        const preHandoffUsageErr = await expectPgErrorCode(
          withTransaction(migratorPool, async (client) => {
            await client.query(candidateSql);
          }),
          '42501',
        );
        expect(preHandoffUsageErr.message).toMatch(/must be owner/i);
        await dbaTargetPool.query(`REVOKE USAGE ON SCHEMA opc FROM "${migratorRole}"`);

        // 3d. Execute the EXACT documented Section 3.2-E DBA Ownership Handoff SQL from
        //     `docs/governance/RLS_MIGRATION_READINESS_REPORT.md` as DBA (twice to verify idempotency!).
        const handoffSql = extractSection32eHandoffSql(
          reportMarkdown,
          migratorTestDbName,
          migratorRole,
          recoveryRole,
        );
        await dbaTargetPool.query(handoffSql);
        await dbaTargetPool.query(handoffSql);

        // 3e. Assert database, `opc` schema, all 129 `opc.*` tables, `opc.capability_eval_order_seq`,
        //     all 22 `opc.*` functions, and `public.opc_schema_migrations` are now owned by opc_migrator!
        const postHandoffOwnership = await dbaTargetPool.query<{
          readonly db_owner: string;
          readonly schema_owner: string;
          readonly migrations_owner: string;
          readonly total_tables: number;
          readonly migrator_tables: number;
          readonly total_sequences: number;
          readonly migrator_sequences: number;
          readonly total_functions: number;
          readonly migrator_functions: number;
          readonly remaining_legacy_objects: number;
        }>(
          `SELECT
             (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) AS db_owner,
             (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'opc') AS schema_owner,
             (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.opc_schema_migrations'::regclass) AS migrations_owner,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p')) AS total_tables,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) = $1) AS migrator_tables,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind = 'S') AS total_sequences,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind = 'S' AND pg_get_userbyid(c.relowner) = $1) AS migrator_sequences,
             (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'opc'
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')) AS total_functions,
             (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'opc'
                AND pg_get_userbyid(p.proowner) = $1
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')) AS migrator_functions,
             (SELECT
                (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p', 'S', 'v', 'm') AND pg_get_userbyid(c.relowner) = $2) +
                (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                 WHERE n.nspname = 'opc' AND pg_get_userbyid(p.proowner) = $2)
             ) AS remaining_legacy_objects`,
          [migratorRole, legacyOwnerRole],
        );
        expect(postHandoffOwnership.rows[0]).toEqual({
          db_owner: migratorRole,
          schema_owner: migratorRole,
          migrations_owner: migratorRole,
          total_tables: 129,
          migrator_tables: 129,
          total_sequences: 1,
          migrator_sequences: 1,
          total_functions: 22,
          migrator_functions: 22,
          remaining_legacy_objects: 0,
        });

        // 3f. Apply 0011 strictly as non-superuser opc_migrator via real `runMigrations` (staging a temp
        //     cutover migrations dir inside tempRoot — NEVER touching repo `migrations/`), then verify
        //     idempotency, 129/129 RLS/FORCE, tenant isolation under `opc_app` on pre-existing legacy rows,
        //     `opc_recovery` source read access, and lossless rollback back to 0/129 RLS/FORCE!
        const cutoverMigrationsDir = join(tempRoot, 'cutover-migrations');
        await mkdir(cutoverMigrationsDir, { recursive: true });
        for (const f of baselineFiles) {
          await copyFile(join(pinnedBaselineDir, f), join(cutoverMigrationsDir, f));
        }
        await copyFile(
          CANDIDATE_SQL_PATH,
          join(cutoverMigrationsDir, '0011_rls_non_superuser.sql'),
        );

        const cutoverResult = await runMigrations(migratorPool, cutoverMigrationsDir);
        expect(cutoverResult.skipped).toEqual(baselineFiles);
        expect(cutoverResult.applied).toEqual(['0011_rls_non_superuser.sql']);

        // Verify idempotent re-application as non-superuser opc_migrator.
        await withTransaction(migratorPool, async (client) => {
          await client.query(candidateSql);
        });

        const postApplyCatalog = await migratorPool.query<{
          readonly forced_rls_tables: number;
          readonly policy_tables: number;
          readonly migrator_owned_helpers: number;
          readonly canary_index_exists: boolean;
          readonly migration_recorded: boolean;
        }>(
          `SELECT
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind = 'r'
                AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS forced_rls_tables,
             (SELECT count(DISTINCT tablename)::int FROM pg_policies WHERE schemaname = 'opc') AS policy_tables,
             (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'opc'
                AND (p.proname IN ('current_company_id', 'resolve_bearer_token_rls') OR p.proname LIKE 'runtime_list_%')
                AND pg_get_userbyid(p.proowner) = $1) AS migrator_owned_helpers,
             EXISTS (
               SELECT 1 FROM pg_indexes
               WHERE schemaname = 'opc' AND tablename = 'phase0_fact_canary'
                 AND indexname = 'idx_phase0_fact_canary_company_id'
             ) AS canary_index_exists,
             EXISTS (
               SELECT 1 FROM public.opc_schema_migrations
               WHERE filename = '0011_rls_non_superuser.sql'
             ) AS migration_recorded`,
          [migratorRole],
        );
        expect(postApplyCatalog.rows[0]).toEqual({
          forced_rls_tables: 129,
          policy_tables: 129,
          migrator_owned_helpers: 12,
          canary_index_exists: true,
          migration_recorded: true,
        });

        // Verify tenant isolation under non-superuser `opc_app` on the pre-existing legacy rows!
        migAppPool = createPgPool(
          cluster.buildConnectionString(migratorTestDbName, migAppSvcRole, migAppSvcPassword),
        );
        const migAppFlags = await migAppPool.query<{
          readonly rolsuper: boolean;
          readonly rolbypassrls: boolean;
        }>(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
        expect(migAppFlags.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

        // Unset app.company_id fails closed to 0 rows on pre-existing legacy tables.
        for (const tbl of ['company', 'task', 'step', 'phase0_fact_canary']) {
          const r = await migAppPool.query<{ readonly cnt: number }>(
            `SELECT count(*)::int AS cnt FROM opc."${tbl}"`,
          );
          expect(r.rows[0]?.cnt, `unset GUC opc.${tbl}`).toBe(0);
        }

        // Pre-tenant bearer token lookup works through opc_migrator-owned SECURITY DEFINER helper!
        const tokenLookupA = await migAppPool.query<{
          readonly company_id: string;
          readonly principal_id: string;
        }>(`SELECT company_id, principal_id FROM opc.resolve_bearer_token_rls($1)`, [
          hashApiToken(legacySeedA.founderToken),
        ]);
        expect(tokenLookupA.rows).toEqual([
          { company_id: legacySeedA.companyId, principal_id: legacySeedA.founderPrincipalId },
        ]);

        // Bound to Company A -> sees ONLY Company A pre-existing rows (0 Company B rows).
        await withTransaction(migAppPool, async (client) => {
          await client.query("SELECT set_config('app.company_id', $1, true)", [
            legacySeedA.companyId,
          ]);
          const companies = await client.query<{ readonly id: string }>('SELECT id FROM opc.company');
          expect(companies.rows.map((r) => r.id)).toEqual([legacySeedA.companyId]);
          const tasks = await client.query<{ readonly company_id: string }>(
            'SELECT company_id FROM opc.task',
          );
          expect(tasks.rows.length).toBeGreaterThanOrEqual(1);
          expect(tasks.rows.every((r) => r.company_id === legacySeedA.companyId)).toBe(true);
          const canary = await client.query<{ readonly company_id: string; readonly note: string }>(
            'SELECT company_id, note FROM opc.phase0_fact_canary',
          );
          expect(canary.rows).toEqual([
            { company_id: legacySeedA.companyId, note: 'legacy-canary-alpha' },
          ]);
        });

        // Bound to Company B -> sees ONLY Company B pre-existing rows (0 Company A rows).
        await withTransaction(migAppPool, async (client) => {
          await client.query("SELECT set_config('app.company_id', $1, true)", [
            legacySeedB.companyId,
          ]);
          const companies = await client.query<{ readonly id: string }>('SELECT id FROM opc.company');
          expect(companies.rows.map((r) => r.id)).toEqual([legacySeedB.companyId]);
          const canary = await client.query<{ readonly company_id: string; readonly note: string }>(
            'SELECT company_id, note FROM opc.phase0_fact_canary',
          );
          expect(canary.rows).toEqual([
            { company_id: legacySeedB.companyId, note: 'legacy-canary-beta' },
          ]);
        });

        // `opc_app` cannot tamper with or read `public.opc_schema_migrations`.
        await expectPgErrorCode(
          migAppPool.query('SELECT * FROM public.opc_schema_migrations'),
          '42501',
        );

        // `opc_recovery` retains read-only source access on `opc.*`, sequences (`SELECT` only, no `USAGE`),
        // and `public.opc_schema_migrations` as granted by Section 3.2-E.
        migRecoveryPool = createPgPool(
          cluster.buildConnectionString(migratorTestDbName, recoveryRole, recoveryPassword),
        );
        const recSourceCheck = await migRecoveryPool.query<{
          readonly company_cnt: number;
          readonly migration_cnt: number;
          readonly seq_select: boolean;
          readonly seq_usage: boolean;
        }>(
          `SELECT
             (SELECT count(*)::int FROM opc.company) AS company_cnt,
             (SELECT count(*)::int FROM public.opc_schema_migrations) AS migration_cnt,
             has_sequence_privilege(current_user, 'opc.capability_eval_order_seq', 'SELECT') AS seq_select,
             has_sequence_privilege(current_user, 'opc.capability_eval_order_seq', 'USAGE') AS seq_usage`,
        );
        expect(recSourceCheck.rows[0]).toEqual({
          company_cnt: 2,
          migration_cnt: baselineFiles.length + 1,
          seq_select: true,
          seq_usage: false,
        });
        await migRecoveryPool.query(`SELECT last_value FROM opc.capability_eval_order_seq`);
        await expectPgErrorCode(
          migRecoveryPool.query(`SELECT nextval('opc.capability_eval_order_seq')`),
          '42501',
        );

        // Roll back 0011 strictly as non-superuser opc_migrator (twice for idempotency) —
        // ZERO manual DELETE on `public.opc_schema_migrations`: `0011_rls_non_superuser_rollback.sql`
        // atomically removes the `0011` ledger row in the same transaction!
        await withTransaction(migratorPool, async (client) => {
          await client.query(rollbackSql);
        });
        await withTransaction(migratorPool, async (client) => {
          await client.query(rollbackSql);
        });

        const queryPostRollbackCatalog = async () =>
          await migratorPool!.query<{
            readonly rls_remaining: number;
            readonly policies_remaining: number;
            readonly helpers_remaining: number;
            readonly migration_rows: number;
            readonly matching_0011_rows: number;
          }>(
            `SELECT
               (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'opc' AND c.relkind = 'r'
                  AND (c.relrowsecurity = true OR c.relforcerowsecurity = true)) AS rls_remaining,
               (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'opc') AS policies_remaining,
               (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'opc'
                  AND (p.proname IN ('current_company_id', 'resolve_bearer_token_rls') OR p.proname LIKE 'runtime_list_%')) AS helpers_remaining,
               (SELECT count(*)::int FROM public.opc_schema_migrations) AS migration_rows,
               (SELECT count(*)::int FROM public.opc_schema_migrations
                WHERE filename LIKE '0011_rls_non_superuser%') AS matching_0011_rows`,
          );

        const postRollbackCatalog = await queryPostRollbackCatalog();
        expect(postRollbackCatalog.rows[0]).toEqual({
          rls_remaining: 0,
          policies_remaining: 0,
          helpers_remaining: 0,
          migration_rows: baselineFiles.length,
          matching_0011_rows: 0,
        });

        // Retry proof: call `runMigrations(migratorPool, cutoverMigrationsDir)` AGAIN as non-superuser
        // `opc_migrator` (simulating a subsequent deploy while retaining the branch) and prove 0011
        // IS cleanly RE-APPLIED with 129/129 RLS/FORCE and `opc_app` isolation active again!
        const retryCutoverResult = await runMigrations(migratorPool, cutoverMigrationsDir);
        expect(retryCutoverResult.skipped).toEqual(baselineFiles);
        expect(retryCutoverResult.applied).toEqual(['0011_rls_non_superuser.sql']);

        const postRetryCatalog = await migratorPool.query<{
          readonly forced_rls_tables: number;
          readonly policy_tables: number;
          readonly migrator_owned_helpers: number;
          readonly migration_recorded: boolean;
        }>(
          `SELECT
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind = 'r'
                AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS forced_rls_tables,
             (SELECT count(DISTINCT tablename)::int FROM pg_policies WHERE schemaname = 'opc') AS policy_tables,
             (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'opc'
                AND (p.proname IN ('current_company_id', 'resolve_bearer_token_rls') OR p.proname LIKE 'runtime_list_%')
                AND pg_get_userbyid(p.proowner) = $1) AS migrator_owned_helpers,
             EXISTS (
               SELECT 1 FROM public.opc_schema_migrations
               WHERE filename = '0011_rls_non_superuser.sql'
             ) AS migration_recorded`,
          [migratorRole],
        );
        expect(postRetryCatalog.rows[0]).toEqual({
          forced_rls_tables: 129,
          policy_tables: 129,
          migrator_owned_helpers: 12,
          migration_recorded: true,
        });

        // Prove `opc_app` isolation and bearer token lookup are active again after retry re-apply!
        const retryUnsetCompany = await migAppPool.query<{ readonly cnt: number }>(
          'SELECT count(*)::int AS cnt FROM opc.company',
        );
        expect(retryUnsetCompany.rows[0]?.cnt).toBe(0);

        const retryTokenLookupA = await migAppPool.query<{
          readonly company_id: string;
          readonly principal_id: string;
        }>('SELECT company_id, principal_id FROM opc.resolve_bearer_token_rls($1)', [
          hashApiToken(legacySeedA.founderToken),
        ]);
        expect(retryTokenLookupA.rows).toEqual([
          { company_id: legacySeedA.companyId, principal_id: legacySeedA.founderPrincipalId },
        ]);

        await withTransaction(migAppPool, async (client) => {
          await client.query("SELECT set_config('app.company_id', $1, true)", [
            legacySeedA.companyId,
          ]);
          const companies = await client.query<{ readonly id: string }>('SELECT id FROM opc.company');
          expect(companies.rows.map((r) => r.id)).toEqual([legacySeedA.companyId]);
        });
        await withTransaction(migAppPool, async (client) => {
          await client.query("SELECT set_config('app.company_id', $1, true)", [
            legacySeedB.companyId,
          ]);
          const companies = await client.query<{ readonly id: string }>('SELECT id FROM opc.company');
          expect(companies.rows.map((r) => r.id)).toEqual([legacySeedB.companyId]);
        });

        // Roll back 0011 cleanly again after retry proof to leave rolled-back state with 100% 129/129 data parity!
        await withTransaction(migratorPool, async (client) => {
          await client.query(rollbackSql);
        });
        const finalRollbackCatalog = await queryPostRollbackCatalog();
        expect(finalRollbackCatalog.rows[0]).toEqual({
          rls_remaining: 0,
          policies_remaining: 0,
          helpers_remaining: 0,
          migration_rows: baselineFiles.length,
          matching_0011_rows: 0,
        });

        // Assert 100% of pre-existing populated legacy rows across ALL 129 tables survived apply + rollback + retry + rollback intact!
        const postRollbackSnapshot = await captureAll129TenantSnapshot(
          migratorPool,
          allLegacyTables,
          legacySeedA.companyId,
          legacySeedB.companyId,
        );
        expect(postRollbackSnapshot.size).toBe(129);
        for (const tbl of allLegacyTables) {
          expect(postRollbackSnapshot.get(tbl), `post-rollback preservation for opc.${tbl}`).toEqual(
            preHandoffSnapshot.get(tbl),
          );
        }
      } finally {
        await recoveryPool?.end().catch(() => undefined);
        await migAppPool?.end().catch(() => undefined);
        await migRecoveryPool?.end().catch(() => undefined);
        await migratorPool?.end().catch(() => undefined);
        await dbaTargetPool?.end().catch(() => undefined);
        await legacyOwnerPool?.end().catch(() => undefined);
        if (migratorTestDbName !== undefined) {
          await cluster.adminPool
            .query(`DROP DATABASE IF EXISTS "${migratorTestDbName}" WITH (FORCE)`)
            .catch(() => undefined);
        }
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${migAppSvcRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${legacyOwnerRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`REVOKE SET ON PARAMETER session_replication_role FROM "${recoveryRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${recoveryRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${migratorRole}"`)
          .catch(() => undefined);
        await dropBaseRolesOnDisposableCluster(cluster);
        await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    180_000,
  );

  it(
    'proves effective owner-wide default function ACL (F-006), symmetric rollback restoration, and tightened Section 8 rolinherit + base-role count gate',
    async () => {
      const cluster = getDisposableCluster();
      const [candidateSql, rollbackSql] = await Promise.all([
        readFile(CANDIDATE_SQL_PATH, 'utf8'),
        readFile(ROLLBACK_SQL_PATH, 'utf8'),
      ]);

      await ensureTemplate1Extensions(cluster);

      const suffix = randomBytes(6).toString('hex');
      const migratorRole = assertSafeIdentifier(`opc_mig_acl_${suffix}`, 'migratorRole');
      const appSvcRole = assertSafeIdentifier(`opc_app_acl_${suffix}`, 'appSvcRole');
      const runtimeSvcRole = assertSafeIdentifier(`opc_rt_acl_${suffix}`, 'runtimeSvcRole');
      const renamedRuntimeRole = assertSafeIdentifier(
        `opc_rt_missing_${suffix}`,
        'renamedRuntimeRole',
      );
      const migratorPassword = `mig_acl_${randomBytes(12).toString('hex')}`;
      const appPassword = `app_acl_${randomBytes(12).toString('hex')}`;
      const runtimePassword = `rt_acl_${randomBytes(12).toString('hex')}`;
      const dbName = assertSafeIdentifier(`opc_acl_db_${suffix}`, 'aclDbName');

      const tempRoot = await mkdtemp(join(tmpdir(), 'opc-rls-default-acl-'));
      let migratorPool: PgPool | undefined;
      let appPool: PgPool | undefined;
      let runtimePool: PgPool | undefined;

      try {
        // Provision base roles + service roles + non-superuser opc_migrator.
        await cluster.adminPool.query(
          `CREATE ROLE opc_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE opc_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${migratorRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${migratorPassword}'`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${appSvcRole}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '${appPassword}' IN ROLE opc_app`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${runtimeSvcRole}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '${runtimePassword}' IN ROLE opc_runtime`,
        );
        await cluster.adminPool.query(`CREATE DATABASE "${dbName}" OWNER "${migratorRole}"`);
        await cluster.adminPool.query(
          `GRANT CONNECT ON DATABASE "${dbName}" TO "${appSvcRole}", "${runtimeSvcRole}"`,
        );

        migratorPool = createPgPool(
          cluster.buildConnectionString(dbName, migratorRole, migratorPassword),
        );
        appPool = createPgPool(cluster.buildConnectionString(dbName, appSvcRole, appPassword));
        runtimePool = createPgPool(
          cluster.buildConnectionString(dbName, runtimeSvcRole, runtimePassword),
        );

        // Apply pinned 0000..0010 baseline as non-superuser opc_migrator.
        const baselineDir = join(tempRoot, 'baseline-0000-0010');
        await stagePinnedPre0011BaselineMigrationsDir(baselineDir);
        await runMigrations(migratorPool, baselineDir);

        // 1. Verify Section 1 role-hardening boundary: when pre-existing opc_app has INHERIT=true,
        //    non-CREATEROLE opc_migrator cannot ALTER ROLE and fails with 42501 in Section 1.
        await cluster.adminPool.query('ALTER ROLE opc_app INHERIT');
        try {
          await expectPgErrorCode(
            withTransaction(migratorPool, async (client) => {
              await client.query(candidateSql);
            }),
            '42501',
          );
        } finally {
          await cluster.adminPool.query('ALTER ROLE opc_app NOINHERIT');
        }

        // 2. Apply 0011 strictly as non-superuser opc_migrator.
        const cutoverDir = join(tempRoot, 'cutover-with-0011');
        const { baselineFiles } = await stageCutoverMigrationsWith0011Dir(cutoverDir);
        const migRes = await runMigrations(migratorPool, cutoverDir);
        expect(migRes.skipped).toEqual(baselineFiles);
        expect(migRes.applied).toEqual(['0011_rls_non_superuser.sql']);

        // 2b. Directly execute the actual Section 8 `DO $$` catalog gate against the valid 0011-migrated
        //     DB to prove BOTH tightened negative guards (unsafe INHERIT flag AND missing base role)
        //     actually fire inside Section 8 (SQLSTATE P0001), rather than failing earlier in Section 1!
        const section8GateSql = extractCandidateSection8GateSql(candidateSql);
        expect(section8GateSql).toContain(
          'expected exactly 2 base roles (opc_app, opc_runtime), found %',
        );
        expect(section8GateSql).toContain(
          'base role(s) carry forbidden elevated privileges or INHERIT',
        );

        // Positive baseline: Section 8 passes cleanly on valid 0011-migrated DB.
        await migratorPool.query(section8GateSql);

        // Section 8 negative case A: `opc_app` carrying `rolinherit = true`.
        await cluster.adminPool.query('ALTER ROLE opc_app INHERIT');
        try {
          const unsafeInheritErr = await expectPgErrorCode(
            migratorPool.query(section8GateSql),
            'P0001',
          );
          expect(unsafeInheritErr.message).toBe(
            'RLS candidate verification failed: 1 base role(s) carry forbidden elevated privileges or INHERIT',
          );
        } finally {
          await cluster.adminPool.query('ALTER ROLE opc_app NOINHERIT');
        }

        // Section 8 negative case B: one of the two required base roles (`opc_runtime`) is missing.
        // Renaming the NOLOGIN base role temporarily preserves its OID across existing policies/grants
        // while making `pg_roles` contain only 1 matching base role (`opc_app`), then restores cleanly.
        await cluster.adminPool.query(
          `ALTER ROLE opc_runtime RENAME TO "${renamedRuntimeRole}"`,
        );
        try {
          const missingBaseRoleErr = await expectPgErrorCode(
            migratorPool.query(section8GateSql),
            'P0001',
          );
          expect(missingBaseRoleErr.message).toBe(
            'RLS candidate verification failed: expected exactly 2 base roles (opc_app, opc_runtime), found 1',
          );
        } finally {
          await cluster.adminPool.query(
            `ALTER ROLE "${renamedRuntimeRole}" RENAME TO opc_runtime`,
          );
        }

        // Confirm Section 8 passes cleanly again after restoring both negative mutations.
        await migratorPool.query(section8GateSql);

        // 3. F-006 proof: create a temporary helper function as opc_migrator AFTER 0011.
        //    Owner-wide `ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;` MUST prevent
        //    implicit PUBLIC EXECUTE for both opc_app and opc_runtime (and their LOGIN service roles).
        await migratorPool.query(
          `CREATE FUNCTION opc.rls_default_acl_probe()
           RETURNS integer
           LANGUAGE sql
           AS $$ SELECT 42 $$`,
        );
        try {
          const privCheck = await migratorPool.query<{
            readonly app_base_exec: boolean;
            readonly rt_base_exec: boolean;
            readonly app_svc_exec: boolean;
            readonly rt_svc_exec: boolean;
            readonly public_exec: boolean;
          }>(
            `SELECT
               has_function_privilege('opc_app', 'opc.rls_default_acl_probe()', 'EXECUTE') AS app_base_exec,
               has_function_privilege('opc_runtime', 'opc.rls_default_acl_probe()', 'EXECUTE') AS rt_base_exec,
               has_function_privilege($1, 'opc.rls_default_acl_probe()', 'EXECUTE') AS app_svc_exec,
               has_function_privilege($2, 'opc.rls_default_acl_probe()', 'EXECUTE') AS rt_svc_exec,
               has_function_privilege('public', 'opc.rls_default_acl_probe()', 'EXECUTE') AS public_exec`,
            [appSvcRole, runtimeSvcRole],
          );
          expect(privCheck.rows[0]).toEqual({
            app_base_exec: false,
            rt_base_exec: false,
            app_svc_exec: false,
            rt_svc_exec: false,
            public_exec: false,
          });

          // Both opc_app and opc_runtime hold USAGE on schema opc, so executing the probe function
          // proves function-level EXECUTE denial (SQLSTATE 42501, permission denied for function).
          const appErr = await expectPgErrorCode(
            appPool.query('SELECT opc.rls_default_acl_probe()'),
            '42501',
          );
          expect(appErr.message).toMatch(/permission denied for function rls_default_acl_probe/i);

          const rtErr = await expectPgErrorCode(
            runtimePool.query('SELECT opc.rls_default_acl_probe()'),
            '42501',
          );
          expect(rtErr.message).toMatch(/permission denied for function rls_default_acl_probe/i);
        } finally {
          await migratorPool.query('DROP FUNCTION IF EXISTS opc.rls_default_acl_probe()');
        }

        // 4. Symmetric rollback proof: run 0011_rls_non_superuser_rollback.sql (twice for idempotency)
        //    as the exact same owner role (`opc_migrator`) and verify default function ACL reverts!
        await withTransaction(migratorPool, async (client) => {
          await client.query(rollbackSql);
        });
        await withTransaction(migratorPool, async (client) => {
          await client.query(rollbackSql);
        });

        await migratorPool.query(
          `CREATE FUNCTION opc.rls_default_acl_probe()
           RETURNS integer
           LANGUAGE sql
           AS $$ SELECT 42 $$`,
        );
        try {
          const postRollbackPriv = await migratorPool.query<{
            readonly app_base_exec: boolean;
            readonly rt_base_exec: boolean;
            readonly public_exec: boolean;
          }>(
            `SELECT
               has_function_privilege('opc_app', 'opc.rls_default_acl_probe()', 'EXECUTE') AS app_base_exec,
               has_function_privilege('opc_runtime', 'opc.rls_default_acl_probe()', 'EXECUTE') AS rt_base_exec,
               has_function_privilege('public', 'opc.rls_default_acl_probe()', 'EXECUTE') AS public_exec`,
          );
          expect(postRollbackPriv.rows[0]).toEqual({
            app_base_exec: true,
            rt_base_exec: true,
            public_exec: true,
          });
        } finally {
          await migratorPool.query('DROP FUNCTION IF EXISTS opc.rls_default_acl_probe()');
        }
      } finally {
        await appPool?.end().catch(() => undefined);
        await runtimePool?.end().catch(() => undefined);
        await migratorPool?.end().catch(() => undefined);
        await cluster.adminPool
          .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${appSvcRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${runtimeSvcRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${migratorRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${renamedRuntimeRole}"`)
          .catch(() => undefined);
        await dropBaseRolesOnDisposableCluster(cluster);
        await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    120_000,
  );

  it(
    'rehearses non-superuser opc_recovery DR drill WITH 0011_rls_non_superuser_candidate.sql included in migrationsDir and confirms zero leaked ephemeral DBs',
    async () => {
      const cluster = getDisposableCluster();
      await ensureTemplate1Extensions(cluster);

      const suffix = randomBytes(6).toString('hex');
      const recoveryRole = assertSafeIdentifier(`opc_rec_0011_${suffix}`, 'recoveryRole');
      const recoveryPassword = `rec_0011_${randomBytes(12).toString('hex')}`;
      const tempRoot = await mkdtemp(join(tmpdir(), 'opc-rls-dr-with-0011-'));
      let recoveryPool: PgPool | undefined;

      try {
        const cutoverMigrationsDir = join(tempRoot, 'migrations-0000-0011');
        const { allFiles } = await stageCutoverMigrationsWith0011Dir(cutoverMigrationsDir);
        expect(allFiles).toHaveLength(12);

        await cluster.adminPool.query(
          `CREATE ROLE "${recoveryRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${recoveryPassword}'`,
        );
        await cluster.adminPool.query(
          `GRANT SET ON PARAMETER session_replication_role TO "${recoveryRole}"`,
        );
        // Simulate hardened cluster where PUBLIC cannot connect to maintenance DB `postgres`,
        // proving §3.2-D `GRANT CONNECT ON DATABASE postgres TO opc_recovery;` enables cleanup DROP DATABASE!
        await cluster.adminPool.query('REVOKE CONNECT ON DATABASE postgres FROM PUBLIC');
        await cluster.adminPool.query(
          `GRANT CONNECT ON DATABASE postgres TO "${recoveryRole}"`,
        );

        await withDisposableMigratedDb(async (ctx) => {
          const bus = new CommandBus(ctx.dbaPool);
          const seedA = await seedCoreTenantFixture(ctx.dbaPool, bus, 'dr11-alpha', {
            includeSecondReadyStep: true,
          });
          await seedCoreTenantFixture(ctx.dbaPool, bus, 'dr11-beta');

          const roles = await applyCandidateAndProvisionRoles(ctx, {
            assertAbsentBeforeApply: true,
          });
          try {
            await ctx.dbaPool.query(
              `GRANT CONNECT ON DATABASE "${ctx.dbName}" TO "${recoveryRole}"`,
            );
            await ctx.dbaPool.query(`GRANT USAGE ON SCHEMA opc TO "${recoveryRole}"`);
            await ctx.dbaPool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA opc TO "${recoveryRole}"`);
            await ctx.dbaPool.query(
              `GRANT SELECT ON ALL SEQUENCES IN SCHEMA opc TO "${recoveryRole}"`,
            );

            recoveryPool = createPgPool(
              cluster.buildConnectionString(ctx.dbName, recoveryRole, recoveryPassword),
            );

            const artifactStore = new LocalArtifactStore(join(tempRoot, 'source-store'));
            const epochAnchor = new FileExternalEpochAnchor(join(tempRoot, 'epoch-anchor'));
            const backup = await createVerifiedBackupSnapshot(bus, artifactStore, {
              companyId: seedA.companyId,
              actorPrincipalId: seedA.founderPrincipalId,
              idempotencyKey: `rls-dr11-backup-${suffix}`,
            });

            let ephemeralDbName: string | undefined;
            let verified0011OnEphemeralTarget = false;
            const activeRecoveryPool = recoveryPool;

            const drill = await executeDisasterRecoveryDrill(
              bus,
              artifactStore,
              {
                companyId: seedA.companyId,
                actorPrincipalId: seedA.founderPrincipalId,
                backupSnapshotId: backup.result.snapshotId,
                externalAnchorEpoch: 2,
                reconciliationInventoryRef: 'dr:rls-0011-included-rehearsal',
                approvalRef: 'appr:rls-0011-included-rehearsal',
                idempotencyKey: `rls-dr11-drill-${suffix}`,
              },
              {
                epochAnchor,
                migrationsDir: cutoverMigrationsDir,
                createRestoreTarget: async ({ drillId }) => {
                  const target = await createEphemeralPgRestoreTarget({
                    sourcePool: activeRecoveryPool,
                    migrationsDir: cutoverMigrationsDir,
                    artifactBaseDir: join(tempRoot, 'restore-targets'),
                    label: `rec11_${drillId.slice(0, 6)}`,
                  });
                  ephemeralDbName = target.targetId;

                  const targetRoleRes = await target.pool.query<{
                    readonly active_user: string;
                    readonly rolsuper: boolean;
                    readonly rolbypassrls: boolean;
                  }>(
                    `SELECT current_user AS active_user, rolsuper, rolbypassrls
                     FROM pg_roles
                     WHERE rolname = current_user`,
                  );
                  expect(targetRoleRes.rows[0]).toEqual({
                    active_user: recoveryRole,
                    rolsuper: false,
                    rolbypassrls: true,
                  });

                  return {
                    ...target,
                    cleanup: async () => {
                      const targetCatalog = await target.pool.query<{
                        readonly forced_rls_tables: number;
                        readonly policy_tables: number;
                        readonly migration_count: number;
                        readonly has_0011: boolean;
                      }>(
                        `SELECT
                           (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                            WHERE n.nspname = 'opc' AND c.relkind = 'r'
                              AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS forced_rls_tables,
                           (SELECT count(DISTINCT tablename)::int FROM pg_policies WHERE schemaname = 'opc') AS policy_tables,
                           (SELECT count(*)::int FROM public.opc_schema_migrations) AS migration_count,
                           EXISTS (
                             SELECT 1 FROM public.opc_schema_migrations
                             WHERE filename = '0011_rls_non_superuser.sql'
                           ) AS has_0011`,
                      );
                      expect(targetCatalog.rows[0]).toEqual({
                        forced_rls_tables: 129,
                        policy_tables: 129,
                        migration_count: 12,
                        has_0011: true,
                      });

                      const restoredTasks = await target.pool.query<{
                        readonly id: string;
                        readonly title: string;
                      }>('SELECT id, title FROM opc.task WHERE id = $1', [seedA.taskId]);
                      expect(restoredTasks.rows).toEqual([
                        { id: seedA.taskId, title: seedA.taskTitle },
                      ]);

                      verified0011OnEphemeralTarget = true;
                      await target.cleanup?.();
                    },
                  };
                },
              },
            );

            expect(drill.result.verdict).toBe('REARM_CANDIDATE');
            expect(drill.result.blockingReasons).toEqual([]);
            expect(verified0011OnEphemeralTarget).toBe(true);
            expect(ephemeralDbName).toBeDefined();

            // Confirm ephemeral restore DB was cleanly dropped (zero leaked DBs).
            const leakedDbRes = await cluster.adminPool.query<{ readonly datname: string }>(
              'SELECT datname FROM pg_database WHERE datname = $1',
              [ephemeralDbName],
            );
            expect(leakedDbRes.rows).toHaveLength(0);
          } finally {
            await recoveryPool?.end().catch(() => undefined);
            recoveryPool = undefined;
            await ctx.dbaPool
              .query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA opc FROM "${recoveryRole}"`)
              .catch(() => undefined);
            await ctx.dbaPool
              .query(`REVOKE ALL ON ALL TABLES IN SCHEMA opc FROM "${recoveryRole}"`)
              .catch(() => undefined);
            await ctx.dbaPool
              .query(`REVOKE USAGE ON SCHEMA opc FROM "${recoveryRole}"`)
              .catch(() => undefined);
            await ctx.dbaPool
              .query(`REVOKE CONNECT ON DATABASE "${ctx.dbName}" FROM "${recoveryRole}"`)
              .catch(() => undefined);
            await roles.closeAndCleanupRoles();
            await withTransaction(ctx.dbaPool, async (client) => {
              await client.query(ctx.rollbackSql);
            }).catch(() => undefined);
            await dropBaseRolesOnDisposableCluster(ctx.cluster);
          }
        });
      } finally {
        await recoveryPool?.end().catch(() => undefined);
        await cluster.adminPool
          .query(`REVOKE CONNECT ON DATABASE postgres FROM "${recoveryRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query('GRANT CONNECT ON DATABASE postgres TO PUBLIC')
          .catch(() => undefined);
        await cluster.adminPool
          .query(`REVOKE SET ON PARAMETER session_replication_role FROM "${recoveryRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${recoveryRole}"`)
          .catch(() => undefined);
        await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    180_000,
  );

  it(
    'rehearses persistent restoreFromBackupBundle under opc_recovery (0000..0010 + 0011) -> Section 3.2-E Ownership & Default-ACL Handoff (opc_recovery -> opc_migrator) -> strict opc_app/opc_runtime RLS & rollback symmetry',
    async () => {
      const cluster = getDisposableCluster();
      const [rollbackSql, reportMarkdown] = await Promise.all([
        readFile(ROLLBACK_SQL_PATH, 'utf8'),
        readFile(REPORT_MD_PATH, 'utf8'),
      ]);
      await ensureTemplate1Extensions(cluster);

      const suffix = randomBytes(6).toString('hex');
      const recoveryRole = assertSafeIdentifier(`opc_rec_per_${suffix}`, 'recoveryRole');
      const migratorRole = assertSafeIdentifier(`opc_mig_per_${suffix}`, 'migratorRole');
      const appSvcRole = assertSafeIdentifier(`opc_app_per_${suffix}`, 'appSvcRole');
      const runtimeSvcRole = assertSafeIdentifier(`opc_rt_per_${suffix}`, 'runtimeSvcRole');
      const recoveryPassword = `rec_per_${randomBytes(12).toString('hex')}`;
      const migratorPassword = `mig_per_${randomBytes(12).toString('hex')}`;
      const appPassword = `app_per_${randomBytes(12).toString('hex')}`;
      const runtimePassword = `rt_per_${randomBytes(12).toString('hex')}`;
      const persistentDbName = assertSafeIdentifier(`opc_dr_persist_${suffix}`, 'persistentDbName');

      const tempRoot = await mkdtemp(join(tmpdir(), 'opc-rls-persistent-dr-'));
      let recoveryAdminPool: PgPool | undefined;
      let persistentRecoveryPool: PgPool | undefined;
      let dbaPersistentPool: PgPool | undefined;
      let persistentAppPool: PgPool | undefined;
      let persistentRuntimePool: PgPool | undefined;
      let persistentMigratorPool: PgPool | undefined;

      try {
        const cutoverMigrationsDir = join(tempRoot, 'migrations-0000-0011');
        await stageCutoverMigrationsWith0011Dir(cutoverMigrationsDir);

        await cluster.adminPool.query(
          `CREATE ROLE "${recoveryRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${recoveryPassword}'`,
        );
        await cluster.adminPool.query(
          `GRANT SET ON PARAMETER session_replication_role TO "${recoveryRole}"`,
        );
        await cluster.adminPool.query(
          `GRANT CONNECT ON DATABASE postgres TO "${recoveryRole}"`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${migratorRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${migratorPassword}'`,
        );

        const backupArtifactStore = new LocalArtifactStore(join(tempRoot, 'backup-bundle-store'));
        let seedA!: CoreTenantFixture;
        let foreignCompanyId!: string;
        let manifestStorageRef!: string;
        let manifestSha256!: string;
        let builtBundle!: ReturnType<typeof createPostBackupReconciliationBundle>;

        // 1. Seed source DB + capture verified backup bundle + signed reconciliation bundle.
        await withDisposableMigratedDb(async (ctx) => {
          const bus = new CommandBus(ctx.dbaPool);
          seedA = await seedCoreTenantFixture(ctx.dbaPool, bus, 'persist-alpha', {
            includeSecondReadyStep: true,
          });
          const seedB = await seedCoreTenantFixture(ctx.dbaPool, bus, 'persist-beta');
          foreignCompanyId = seedB.companyId;

          const backup = await createVerifiedBackupSnapshot(bus, backupArtifactStore, {
            companyId: seedA.companyId,
            actorPrincipalId: seedA.founderPrincipalId,
            idempotencyKey: `rls-persist-backup-${suffix}`,
          });
          manifestStorageRef = backup.result.manifestStorageRef;
          manifestSha256 = backup.result.manifestSha256;

          builtBundle = createPostBackupReconciliationBundle({
            companyId: seedA.companyId,
            backupSnapshotId: backup.result.snapshotId,
            capturedAtIso: new Date(Date.now() + 5_000).toISOString(),
            postBackupRevocations: [],
            reconciledFeedCuts: {},
          });
        });

        // 2. Provision cluster base roles (`opc_app`, `opc_runtime`) & service role (mirroring DBA bootstrap)
        //    so non-superuser `opc_recovery` can apply `0000..0010` + `0011` on the persistent target DB.
        await cluster.adminPool.query(
          `CREATE ROLE opc_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE opc_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${appSvcRole}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '${appPassword}' IN ROLE opc_app`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${runtimeSvcRole}" LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '${runtimePassword}' IN ROLE opc_runtime`,
        );

        // 3. Create brand-new empty persistent target DB as non-superuser `opc_recovery` and run `restoreFromBackupBundle`.
        recoveryAdminPool = createPgPool(
          cluster.buildConnectionString('postgres', recoveryRole, recoveryPassword),
        );
        await recoveryAdminPool.query(`CREATE DATABASE "${persistentDbName}"`);

        persistentRecoveryPool = createPgPool(
          cluster.buildConnectionString(persistentDbName, recoveryRole, recoveryPassword),
        );
        const persistentTargetStore = new LocalArtifactStore(
          join(tempRoot, 'persistent-target-store'),
        );
        const persistentEpochAnchor = new FileExternalEpochAnchor(
          join(tempRoot, 'persistent-epoch-anchor'),
        );

        const restoreView = await restoreFromBackupBundle({
          backupArtifactStore,
          manifestStorageRef,
          expectedManifestSha256: manifestSha256,
          companyId: seedA.companyId,
          actorPrincipalId: seedA.founderPrincipalId,
          externalAnchorEpoch: 2,
          reconciliationInventoryRef: 'dr:persistent-rls-handoff',
          approvalRef: 'appr:persistent-rls-handoff',
          reconciliationBundle: builtBundle.bundle,
          expectedReconciliationBundleSha256: builtBundle.bundleSha256,
          epochAnchor: persistentEpochAnchor,
          restoreTarget: {
            pool: persistentRecoveryPool,
            artifactStore: persistentTargetStore,
            targetId: persistentDbName,
            migrationsDir: cutoverMigrationsDir,
          },
          migrationsDir: cutoverMigrationsDir,
        });
        expect(restoreView.verdict).toBe('REARM_CANDIDATE');
        expect(restoreView.blockingReasons).toEqual([]);

        // 4. Immediately post-restore (BEFORE §3.2-E handoff): prove `opc_recovery` owns the restored
        //    DB, schema `opc`, all 129 tables, 1 sequence, all 34 functions (22 baseline + 12 from 0011),
        //    and `public.opc_schema_migrations`.
        dbaPersistentPool = createPgPool(cluster.buildConnectionString(persistentDbName));
        const preHandoffOwnership = await dbaPersistentPool.query<{
          readonly db_owner: string;
          readonly schema_owner: string;
          readonly migrations_owner: string;
          readonly recovery_tables: number;
          readonly recovery_sequences: number;
          readonly recovery_functions: number;
          readonly migrator_tables: number;
          readonly forced_rls_tables: number;
          readonly recovery_func_default_acls: number;
          readonly migrator_func_default_acls: number;
        }>(
          `SELECT
             (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) AS db_owner,
             (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'opc') AS schema_owner,
             (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.opc_schema_migrations'::regclass) AS migrations_owner,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) = $1) AS recovery_tables,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind = 'S' AND pg_get_userbyid(c.relowner) = $1) AS recovery_sequences,
             (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'opc' AND pg_get_userbyid(p.proowner) = $1
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')) AS recovery_functions,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) = $2) AS migrator_tables,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind = 'r' AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS forced_rls_tables,
             (SELECT count(*)::int FROM pg_default_acl d
              WHERE d.defaclrole = to_regrole($1) AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f') AS recovery_func_default_acls,
             (SELECT count(*)::int FROM pg_default_acl d
              WHERE d.defaclrole = to_regrole($2) AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f') AS migrator_func_default_acls`,
          [recoveryRole, migratorRole],
        );
        expect(preHandoffOwnership.rows[0]).toEqual({
          db_owner: recoveryRole,
          schema_owner: recoveryRole,
          migrations_owner: recoveryRole,
          recovery_tables: 129,
          recovery_sequences: 1,
          recovery_functions: 34,
          migrator_tables: 0,
          forced_rls_tables: 129,
          recovery_func_default_acls: 1,
          migrator_func_default_acls: 0,
        });

        // 5. Execute the EXACT documented §3.2-E Ownership & Default-ACL Handoff SQL (`opc_recovery -> opc_migrator`,
        //    twice for idempotency) + §3.2-D CONNECT grants on the promoted persistent DB!
        const handoffSql = extractSection32eHandoffSql(
          reportMarkdown,
          persistentDbName,
          migratorRole,
          recoveryRole,
        );
        await dbaPersistentPool.query(handoffSql);
        await dbaPersistentPool.query(handoffSql);
        await dbaPersistentPool.query(
          `GRANT CONNECT ON DATABASE "${persistentDbName}" TO "${appSvcRole}", "${runtimeSvcRole}", "${migratorRole}", "${recoveryRole}"`,
        );

        const postHandoffOwnership = await dbaPersistentPool.query<{
          readonly db_owner: string;
          readonly schema_owner: string;
          readonly migrations_owner: string;
          readonly total_tables: number;
          readonly migrator_tables: number;
          readonly total_sequences: number;
          readonly migrator_sequences: number;
          readonly total_functions: number;
          readonly migrator_functions: number;
          readonly remaining_legacy_objects: number;
          readonly migrator_func_default_acls: number;
          readonly recovery_remaining_default_acls: number;
        }>(
          `SELECT
             (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) AS db_owner,
             (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'opc') AS schema_owner,
             (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.opc_schema_migrations'::regclass) AS migrations_owner,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p')) AS total_tables,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) = $1) AS migrator_tables,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind = 'S') AS total_sequences,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'opc' AND c.relkind = 'S' AND pg_get_userbyid(c.relowner) = $1) AS migrator_sequences,
             (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'opc'
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')) AS total_functions,
             (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'opc' AND pg_get_userbyid(p.proowner) = $1
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')) AS migrator_functions,
             (SELECT
                (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p', 'S', 'v', 'm') AND pg_get_userbyid(c.relowner) = $2) +
                (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                 WHERE n.nspname = 'opc' AND pg_get_userbyid(p.proowner) = $2)
             ) AS remaining_legacy_objects,
             (SELECT count(*)::int FROM pg_default_acl d
              WHERE d.defaclrole = to_regrole($1) AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f') AS migrator_func_default_acls,
             (SELECT count(*)::int FROM pg_default_acl d
              WHERE d.defaclrole = to_regrole($2)) AS recovery_remaining_default_acls`,
          [migratorRole, recoveryRole],
        );
        expect(postHandoffOwnership.rows[0]).toEqual({
          db_owner: migratorRole,
          schema_owner: migratorRole,
          migrations_owner: migratorRole,
          total_tables: 129,
          migrator_tables: 129,
          total_sequences: 1,
          migrator_sequences: 1,
          total_functions: 34,
          migrator_functions: 34,
          remaining_legacy_objects: 0,
          migrator_func_default_acls: 1,
          recovery_remaining_default_acls: 0,
        });

        // Confirm opc_migrator can run idempotent `runMigrations` on the handed-off restored DB.
        persistentMigratorPool = createPgPool(
          cluster.buildConnectionString(persistentDbName, migratorRole, migratorPassword),
        );
        const postHandoffMigRes = await runMigrations(persistentMigratorPool, cutoverMigrationsDir);
        expect(postHandoffMigRes.applied).toEqual([]);
        expect(postHandoffMigRes.skipped).toHaveLength(12);

        // 5b. F-001 proof: even though `runMigrations` skipped already-applied 0011, §3.2-E transferred
        //     0011's owner-wide function default ACL hardening onto `opc_migrator` (and cleared `opc_recovery`'s
        //     stale `pg_default_acl`). Prove a brand-new `opc_migrator`-owned probe function denies EXECUTE
        //     to BOTH `opc_app` and `opc_runtime` (and `public`) with SQLSTATE 42501!
        persistentAppPool = createPgPool(
          cluster.buildConnectionString(persistentDbName, appSvcRole, appPassword),
        );
        persistentRuntimePool = createPgPool(
          cluster.buildConnectionString(persistentDbName, runtimeSvcRole, runtimePassword),
        );
        await persistentMigratorPool.query(
          `CREATE FUNCTION opc.dr_handoff_default_acl_probe()
           RETURNS integer
           LANGUAGE sql
           AS $$ SELECT 7 $$`,
        );
        try {
          const handoffProbePrivs = await persistentMigratorPool.query<{
            readonly app_base_exec: boolean;
            readonly rt_base_exec: boolean;
            readonly app_svc_exec: boolean;
            readonly rt_svc_exec: boolean;
            readonly public_exec: boolean;
          }>(
            `SELECT
               has_function_privilege('opc_app', 'opc.dr_handoff_default_acl_probe()', 'EXECUTE') AS app_base_exec,
               has_function_privilege('opc_runtime', 'opc.dr_handoff_default_acl_probe()', 'EXECUTE') AS rt_base_exec,
               has_function_privilege($1, 'opc.dr_handoff_default_acl_probe()', 'EXECUTE') AS app_svc_exec,
               has_function_privilege($2, 'opc.dr_handoff_default_acl_probe()', 'EXECUTE') AS rt_svc_exec,
               has_function_privilege('public', 'opc.dr_handoff_default_acl_probe()', 'EXECUTE') AS public_exec`,
            [appSvcRole, runtimeSvcRole],
          );
          expect(handoffProbePrivs.rows[0]).toEqual({
            app_base_exec: false,
            rt_base_exec: false,
            app_svc_exec: false,
            rt_svc_exec: false,
            public_exec: false,
          });

          const drAppErr = await expectPgErrorCode(
            persistentAppPool.query('SELECT opc.dr_handoff_default_acl_probe()'),
            '42501',
          );
          expect(drAppErr.message).toMatch(
            /permission denied for function dr_handoff_default_acl_probe/i,
          );

          const drRtErr = await expectPgErrorCode(
            persistentRuntimePool.query('SELECT opc.dr_handoff_default_acl_probe()'),
            '42501',
          );
          expect(drRtErr.message).toMatch(
            /permission denied for function dr_handoff_default_acl_probe/i,
          );
        } finally {
          await persistentMigratorPool.query(
            'DROP FUNCTION IF EXISTS opc.dr_handoff_default_acl_probe()',
          );
        }

        // 6. Verify `opc_app` enforces strict tenant RLS isolation on the restored persistent DB!
        const appRoleFlags = await persistentAppPool.query<{
          readonly rolsuper: boolean;
          readonly rolbypassrls: boolean;
        }>('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
        expect(appRoleFlags.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

        // Unset app.company_id fails closed to 0 rows.
        for (const tbl of ['company', 'task', 'step']) {
          const r = await persistentAppPool.query<{ readonly cnt: number }>(
            `SELECT count(*)::int AS cnt FROM opc."${tbl}"`,
          );
          expect(r.rows[0]?.cnt, `restored DB unset GUC opc.${tbl}`).toBe(0);
        }

        // Pre-tenant founder bearer auth works through now-opc_migrator-owned SECURITY DEFINER helper!
        const restoredTokenLookup = await persistentAppPool.query<{
          readonly company_id: string;
          readonly principal_id: string;
        }>('SELECT company_id, principal_id FROM opc.resolve_bearer_token_rls($1)', [
          hashApiToken(seedA.founderToken),
        ]);
        expect(restoredTokenLookup.rows).toEqual([
          { company_id: seedA.companyId, principal_id: seedA.founderPrincipalId },
        ]);

        // Bound to restored Company A -> sees restored rows cleanly.
        await withTransaction(persistentAppPool, async (client) => {
          await client.query("SELECT set_config('app.company_id', $1, true)", [seedA.companyId]);
          const companies = await client.query<{ readonly id: string }>('SELECT id FROM opc.company');
          expect(companies.rows.map((r) => r.id)).toEqual([seedA.companyId]);
          const tasks = await client.query<{ readonly id: string; readonly title: string }>(
            'SELECT id, title FROM opc.task WHERE id = $1',
            [seedA.taskId],
          );
          expect(tasks.rows).toEqual([{ id: seedA.taskId, title: seedA.taskTitle }]);
        });

        // Bound to foreign tenant -> 0 visible rows AND cross-tenant INSERT rejected with 42501.
        await withTransaction(persistentAppPool, async (client) => {
          await client.query("SELECT set_config('app.company_id', $1, true)", [foreignCompanyId]);
          const foreignCompanyCnt = await client.query<{ readonly cnt: number }>(
            'SELECT count(*)::int AS cnt FROM opc.company',
          );
          expect(foreignCompanyCnt.rows[0]?.cnt).toBe(0);
          const foreignTaskCnt = await client.query<{ readonly cnt: number }>(
            'SELECT count(*)::int AS cnt FROM opc.task',
          );
          expect(foreignTaskCnt.rows[0]?.cnt).toBe(0);
        });
        await expectPgErrorCode(
          withTransaction(persistentAppPool, async (client) => {
            await client.query("SELECT set_config('app.company_id', $1, true)", [foreignCompanyId]);
            await client.query(
              `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
               VALUES ($1, $2, $3, $4, 'Cross-Tenant Forgery On Restored DB', 'DRAFT')`,
              [seedA.companyId, randomUUID(), seedA.rootOrgId, seedA.founderPrincipalId],
            );
          }),
          '42501',
        );
        await expectPgErrorCode(
          persistentAppPool.query('SELECT * FROM public.opc_schema_migrations'),
          '42501',
        );

        // 7. Symmetric rollback proof on the handed-off restored DB: run 0011_rls_non_superuser_rollback.sql
        //    as `opc_migrator`, re-create `opc.dr_handoff_default_acl_probe()` as `opc_migrator`, and prove
        //    default PUBLIC EXECUTE is cleanly restored (`true` for opc_app, opc_runtime, public) while
        //    both `opc_migrator` (function default ACL) and `opc_recovery` (all `pg_default_acl`) carry
        //    zero stale `0011` default ACL entries!
        await withTransaction(persistentMigratorPool, async (client) => {
          await client.query(rollbackSql);
        });

        await persistentMigratorPool.query(
          `CREATE FUNCTION opc.dr_handoff_default_acl_probe()
           RETURNS integer
           LANGUAGE sql
           AS $$ SELECT 7 $$`,
        );
        try {
          const postRollbackProbePrivs = await persistentMigratorPool.query<{
            readonly app_base_exec: boolean;
            readonly rt_base_exec: boolean;
            readonly public_exec: boolean;
          }>(
            `SELECT
               has_function_privilege('opc_app', 'opc.dr_handoff_default_acl_probe()', 'EXECUTE') AS app_base_exec,
               has_function_privilege('opc_runtime', 'opc.dr_handoff_default_acl_probe()', 'EXECUTE') AS rt_base_exec,
               has_function_privilege('public', 'opc.dr_handoff_default_acl_probe()', 'EXECUTE') AS public_exec`,
          );
          expect(postRollbackProbePrivs.rows[0]).toEqual({
            app_base_exec: true,
            rt_base_exec: true,
            public_exec: true,
          });
        } finally {
          await persistentMigratorPool.query(
            'DROP FUNCTION IF EXISTS opc.dr_handoff_default_acl_probe()',
          );
        }

        const postRollbackDefaultAcls = await dbaPersistentPool.query<{
          readonly migrator_func_default_acls: number;
          readonly recovery_remaining_default_acls: number;
        }>(
          `SELECT
             (SELECT count(*)::int FROM pg_default_acl d
              WHERE d.defaclrole = to_regrole($1) AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f') AS migrator_func_default_acls,
             (SELECT count(*)::int FROM pg_default_acl d
              WHERE d.defaclrole = to_regrole($2)) AS recovery_remaining_default_acls`,
          [migratorRole, recoveryRole],
        );
        expect(postRollbackDefaultAcls.rows[0]).toEqual({
          migrator_func_default_acls: 0,
          recovery_remaining_default_acls: 0,
        });
      } finally {
        await persistentRuntimePool?.end().catch(() => undefined);
        await persistentAppPool?.end().catch(() => undefined);
        await persistentMigratorPool?.end().catch(() => undefined);
        await dbaPersistentPool?.end().catch(() => undefined);
        await persistentRecoveryPool?.end().catch(() => undefined);
        await recoveryAdminPool?.end().catch(() => undefined);
        await cluster.adminPool
          .query(`DROP DATABASE IF EXISTS "${persistentDbName}" WITH (FORCE)`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${runtimeSvcRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${appSvcRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`REVOKE CONNECT ON DATABASE postgres FROM "${recoveryRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`REVOKE SET ON PARAMETER session_replication_role FROM "${recoveryRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${recoveryRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${migratorRole}"`)
          .catch(() => undefined);
        await dropBaseRolesOnDisposableCluster(cluster);
        await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    180_000,
  );

  it(
    'rehearses Section 6.3 Step 3 non-superuser former-owner privilege restoration after rollback with 100% 129/129 data parity',
    async () => {
      const cluster = getDisposableCluster();
      const [rollbackSql, reportMarkdown] = await Promise.all([
        readFile(ROLLBACK_SQL_PATH, 'utf8'),
        readFile(REPORT_MD_PATH, 'utf8'),
      ]);
      await ensureTemplate1Extensions(cluster);

      const suffix = randomBytes(6).toString('hex');
      const legacyNonSuperRole = assertSafeIdentifier(
        `opc_legacy_ns_${suffix}`,
        'legacyNonSuperRole',
      );
      const migratorRole = assertSafeIdentifier(`opc_mig_ns_${suffix}`, 'migratorRole');
      const recoveryRole = assertSafeIdentifier(`opc_rec_ns_${suffix}`, 'recoveryRole');
      const legacyPassword = `leg_ns_${randomBytes(12).toString('hex')}`;
      const migratorPassword = `mig_ns_${randomBytes(12).toString('hex')}`;
      const recoveryPassword = `rec_ns_${randomBytes(12).toString('hex')}`;
      const dbName = assertSafeIdentifier(`opc_ns_restore_${suffix}`, 'nsRestoreDbName');

      const tempRoot = await mkdtemp(join(tmpdir(), 'opc-rls-nonsuper-restore-'));
      let legacyInitialPool: PgPool | undefined;
      let dbaTargetPool: PgPool | undefined;
      let migratorPool: PgPool | undefined;
      let legacyPreGrantPool: PgPool | undefined;
      let legacyBlockedConnectPool: PgPool | undefined;
      let legacyRestoredPool: PgPool | undefined;

      try {
        // 1. Provision strictly NON-SUPERUSER former owner (`rolsuper = false, rolbypassrls = false`),
        //    plus opc_migrator, opc_recovery, opc_app, opc_runtime.
        await cluster.adminPool.query(
          `CREATE ROLE opc_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE opc_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${legacyNonSuperRole}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '${legacyPassword}'`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${migratorRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${migratorPassword}'`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${recoveryRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${recoveryPassword}'`,
        );

        await cluster.adminPool.query(
          `CREATE DATABASE "${dbName}" OWNER "${legacyNonSuperRole}"`,
        );

        // 2. Connect as non-superuser former owner, verify rolsuper=false, apply pinned 0000..0010,
        //    seed ALL 129/129 tables for BOTH Company A & Company B, and capture authoritative snapshot!
        legacyInitialPool = createPgPool(
          cluster.buildConnectionString(dbName, legacyNonSuperRole, legacyPassword),
        );
        const legacyRoleFlags = await legacyInitialPool.query<{
          readonly active_user: string;
          readonly rolsuper: boolean;
          readonly rolbypassrls: boolean;
        }>(
          `SELECT current_user AS active_user, rolsuper, rolbypassrls
           FROM pg_roles
           WHERE rolname = current_user`,
        );
        expect(legacyRoleFlags.rows[0]).toEqual({
          active_user: legacyNonSuperRole,
          rolsuper: false,
          rolbypassrls: false,
        });

        const baselineDir = join(tempRoot, 'baseline-0000-0010');
        await stagePinnedPre0011BaselineMigrationsDir(baselineDir);
        await runMigrations(legacyInitialPool, baselineDir);

        const allTables = await listAllOpcBaseTables(legacyInitialPool);
        expect(allTables).toHaveLength(129);
        const bus = new CommandBus(legacyInitialPool);
        const seedA = await seedAll129TablesForCompany(legacyInitialPool, bus, 'alpha');
        const seedB = await seedAll129TablesForCompany(legacyInitialPool, bus, 'beta');

        const preHandoffSnapshot = await captureAll129TenantSnapshot(
          legacyInitialPool,
          allTables,
          seedA.companyId,
          seedB.companyId,
        );
        expect(preHandoffSnapshot.size).toBe(129);
        for (const tbl of allTables) {
          const entry = preHandoffSnapshot.get(tbl)!;
          expect(entry.countA, `pre-handoff Company A row count for opc.${tbl}`).toBeGreaterThanOrEqual(
            1,
          );
          expect(entry.countB, `pre-handoff Company B row count for opc.${tbl}`).toBeGreaterThanOrEqual(
            1,
          );
        }
        await legacyInitialPool.end();
        legacyInitialPool = undefined;

        // 3. Execute §3.2-E Ownership Handoff (legacyNonSuperRole -> migratorRole), apply 0011,
        //    then roll back 0011 cleanly as opc_migrator.
        dbaTargetPool = createPgPool(cluster.buildConnectionString(dbName));
        await dbaTargetPool.query(
          `GRANT CONNECT ON DATABASE "${dbName}" TO "${migratorRole}", "${recoveryRole}"`,
        );
        const handoffSql = extractSection32eHandoffSql(
          reportMarkdown,
          dbName,
          migratorRole,
          recoveryRole,
        );
        await dbaTargetPool.query(handoffSql);

        migratorPool = createPgPool(
          cluster.buildConnectionString(dbName, migratorRole, migratorPassword),
        );
        const cutoverDir = join(tempRoot, 'cutover-with-0011');
        const { baselineFiles } = await stageCutoverMigrationsWith0011Dir(cutoverDir);
        const applyRes = await runMigrations(migratorPool, cutoverDir);
        expect(applyRes.skipped).toEqual(baselineFiles);
        expect(applyRes.applied).toEqual(['0011_rls_non_superuser.sql']);

        await withTransaction(migratorPool, async (client) => {
          await client.query(rollbackSql);
        });

        // 4. Negative proof BEFORE §6.3 Step 3: fresh connection as non-superuser former owner
        //    lost implicit owner privileges after §3.2-E + 0011 PUBLIC revokes -> fails 42501!
        legacyPreGrantPool = createPgPool(
          cluster.buildConnectionString(dbName, legacyNonSuperRole, legacyPassword),
        );
        const preGrantErr = await expectPgErrorCode(
          legacyPreGrantPool.query('SELECT count(*)::int AS cnt FROM opc.company'),
          '42501',
        );
        expect(preGrantErr.message).toMatch(/permission denied for schema opc/i);
        await legacyPreGrantPool.end();
        legacyPreGrantPool = undefined;

        // Also simulate a hardened deployment that revoked CONNECT ON DATABASE FROM PUBLIC:
        await migratorPool.query(`REVOKE CONNECT ON DATABASE "${dbName}" FROM PUBLIC`);
        legacyBlockedConnectPool = createPgPool(
          cluster.buildConnectionString(dbName, legacyNonSuperRole, legacyPassword),
        );
        await expectPgErrorCode(legacyBlockedConnectPool.query('SELECT 1'), '42501');
        await legacyBlockedConnectPool.end();
        legacyBlockedConnectPool = undefined;

        // 5. Execute the EXACT documented §6.3 Step 3 SQL block as `opc_migrator`!
        const restorePrivilegesSql = extractSection63Step3PrivilegeRestoreSql(
          reportMarkdown,
          dbName,
          legacyNonSuperRole,
        );
        await migratorPool.query(restorePrivilegesSql);

        // 6. Mandatory fresh-connection smoke check + 100% 129/129 data parity as non-superuser former owner!
        legacyRestoredPool = createPgPool(
          cluster.buildConnectionString(dbName, legacyNonSuperRole, legacyPassword),
        );
        const restoredSmoke = await legacyRestoredPool.query<{
          readonly active_user: string;
          readonly rolsuper: boolean;
          readonly rolbypassrls: boolean;
          readonly company_cnt: number;
          readonly migration_cnt: number;
        }>(
          `SELECT
             current_user AS active_user,
             (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS rolsuper,
             (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS rolbypassrls,
             (SELECT count(*)::int FROM opc.company) AS company_cnt,
             (SELECT count(*)::int FROM public.opc_schema_migrations) AS migration_cnt`,
        );
        expect(restoredSmoke.rows[0]).toEqual({
          active_user: legacyNonSuperRole,
          rolsuper: false,
          rolbypassrls: false,
          company_cnt: 2,
          migration_cnt: 11,
        });

        const seqRes = await legacyRestoredPool.query<{ readonly val: string }>(
          `SELECT nextval('opc.capability_eval_order_seq')::text AS val`,
        );
        expect(BigInt(seqRes.rows[0]!.val)).toBeGreaterThanOrEqual(1n);

        // GAP-RLS-04 proof: grant `CREATE ON SCHEMA public` to the restored non-superuser former
        // owner so `runMigrations(legacyRestoredPool, baselineDir)` (which runs
        // `CREATE TABLE IF NOT EXISTS public.opc_schema_migrations`) succeeds cleanly!
        await migratorPool.query(`GRANT CREATE ON SCHEMA public TO "${legacyNonSuperRole}"`);
        const restoredMigRes = await runMigrations(legacyRestoredPool, baselineDir);
        expect(restoredMigRes.applied).toEqual([]);
        expect(restoredMigRes.skipped).toEqual(baselineFiles);

        // Verify full mutable-table DML (`INSERT`, `UPDATE`, `DELETE`) on the restored non-superuser
        // former-owner connection strictly inside a rollback-only transaction so the subsequent
        // 129-table digest check preserves 100% byte-for-byte parity.
        const dmlClient = await legacyRestoredPool.connect();
        try {
          await dmlClient.query('BEGIN');
          const probeTaskId = randomUUID();
          const insertRes = await dmlClient.query(
            `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
             VALUES ($1, $2, $3, $4, 'Former-Owner Restored DML Probe', 'DRAFT')`,
            [seedA.companyId, probeTaskId, seedA.rootOrgId, seedA.founderPrincipalId],
          );
          expect(insertRes.rowCount).toBe(1);

          const updateRes = await dmlClient.query(
            `UPDATE opc.task
                SET title = 'Former-Owner Restored DML Probe (Updated)'
              WHERE company_id = $1 AND id = $2`,
            [seedA.companyId, probeTaskId],
          );
          expect(updateRes.rowCount).toBe(1);

          const deleteRes = await dmlClient.query(
            `DELETE FROM opc.task
              WHERE company_id = $1 AND id = $2`,
            [seedA.companyId, probeTaskId],
          );
          expect(deleteRes.rowCount).toBe(1);
        } finally {
          await dmlClient.query('ROLLBACK').catch(() => undefined);
          dmlClient.release();
        }

        const postRestoreSnapshot = await captureAll129TenantSnapshot(
          legacyRestoredPool,
          allTables,
          seedA.companyId,
          seedB.companyId,
        );
        expect(postRestoreSnapshot.size).toBe(129);
        for (const tbl of allTables) {
          expect(
            postRestoreSnapshot.get(tbl),
            `non-superuser former-owner post-rollback parity for opc.${tbl}`,
          ).toEqual(preHandoffSnapshot.get(tbl));
        }
      } finally {
        await legacyRestoredPool?.end().catch(() => undefined);
        await legacyBlockedConnectPool?.end().catch(() => undefined);
        await legacyPreGrantPool?.end().catch(() => undefined);
        await legacyInitialPool?.end().catch(() => undefined);
        await migratorPool?.end().catch(() => undefined);
        await dbaTargetPool?.end().catch(() => undefined);
        await cluster.adminPool
          .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${legacyNonSuperRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${recoveryRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${migratorRole}"`)
          .catch(() => undefined);
        await dropBaseRolesOnDisposableCluster(cluster);
        await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    180_000,
  );

  it(
    'blocks GAP-RLS-01 pg_temp search_path privilege escalation (all 12 helpers + Section 8 gate + REVOKE TEMP) and enforces GAP-RLS-07b agent_lifecycle=ACTIVE in opc.resolve_bearer_token_rls',
    async () => {
      await withDisposableMigratedDb(async (ctx) => {
        const bus = new CommandBus(ctx.dbaPool);
        const seedA = await seedCoreTenantFixture(ctx.dbaPool, bus, 'gap-rls-01');

        // Seed a human principal with ZERO grant_record rows so `opc.resolve_bearer_token_rls`
        // exercises the `COALESCE(..., '[]'::pg_catalog.jsonb)` fallback branch at runtime!
        const zeroGrantPrincipalId = randomUUID();
        const zeroGrantRawToken = `opc_tok_${randomBytes(32).toString('hex')}`;
        const zeroGrantTokenHash = hashApiToken(zeroGrantRawToken);
        await ctx.dbaPool.query(
          `INSERT INTO opc.principal (company_id, id, org_id, kind, name, active)
           VALUES ($1, $2, $3, 'human', 'Zero-Grant Human Probe', true)`,
          [seedA.companyId, zeroGrantPrincipalId, seedA.rootOrgId],
        );
        await ctx.dbaPool.query(
          `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label)
           VALUES ($1, $2, $3, $4, 'zero-grant-token')`,
          [seedA.companyId, randomUUID(), zeroGrantPrincipalId, zeroGrantTokenHash],
        );

        // Seed an active bearer token for the agent principal (`seedA.workerPrincipalId`) to test GAP-RLS-07b.
        const agentRawToken = `opc_tok_${randomBytes(32).toString('hex')}`;
        const agentTokenHash = hashApiToken(agentRawToken);
        await ctx.dbaPool.query(
          `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label)
           VALUES ($1, $2, $3, $4, 'agent-lifecycle-token')`,
          [seedA.companyId, randomUUID(), seedA.workerPrincipalId, agentTokenHash],
        );

        const roles = await applyCandidateAndProvisionRoles(ctx, { assertAbsentBeforeApply: true });
        let freshTempBlockedPool: PgPool | undefined;
        try {
          // 1. Assert ALL 12 candidate functions explicitly pin `search_path=pg_catalog, pg_temp` in `pg_proc.proconfig`.
          const proconfigRes = await ctx.dbaPool.query<{
            readonly proname: string;
            readonly proconfig: readonly string[] | null;
          }>(
            `SELECT p.proname, p.proconfig
             FROM pg_catalog.pg_proc p
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'opc'
               AND (
                 p.proname IN ('current_company_id', 'resolve_bearer_token_rls')
                 OR p.proname LIKE 'runtime_list_%'
               )
             ORDER BY p.proname ASC`,
          );
          expect(proconfigRes.rows).toHaveLength(12);
          for (const fnRow of proconfigRes.rows) {
            expect(fnRow.proconfig, `opc.${fnRow.proname} proconfig`).toEqual([
              'search_path=pg_catalog, pg_temp',
            ]);
          }

          // 2. Assert Section 8 catalog gate fails closed (P0001) if any candidate helper drops `pg_temp` from `search_path`.
          const section8GateSql = extractCandidateSection8GateSql(ctx.candidateSql);
          await ctx.dbaPool.query(section8GateSql);
          await ctx.dbaPool.query(
            'ALTER FUNCTION opc.resolve_bearer_token_rls(pg_catalog.text) SET search_path = opc, pg_catalog',
          );
          try {
            const unsafeSearchPathErr = await expectPgErrorCode(
              ctx.dbaPool.query(section8GateSql),
              'P0001',
            );
            expect(unsafeSearchPathErr.message).toBe(
              'RLS candidate verification failed: 1 of 12 candidate RLS helper function(s) lack search_path=pg_catalog, pg_temp in proconfig',
            );
          } finally {
            await ctx.dbaPool.query(
              'ALTER FUNCTION opc.resolve_bearer_token_rls(pg_catalog.text) SET search_path = pg_catalog, pg_temp',
            );
          }
          await ctx.dbaPool.query(section8GateSql);

          // 3. GAP-RLS-07b defense-in-depth: agent principal with `active = true` MUST ALSO have
          //    `agent_lifecycle = 'ACTIVE'` for `opc.resolve_bearer_token_rls` to return a row!
          for (const nonActiveLifecycle of ['CREATED', 'SUSPENDED', 'QUARANTINED'] as const) {
            await ctx.dbaPool.query(
              `UPDATE opc.principal
                  SET active = true, agent_lifecycle = $3
                WHERE company_id = $1 AND id = $2`,
              [seedA.companyId, seedA.workerPrincipalId, nonActiveLifecycle],
            );
            const blockedAgentRes = await roles.appPool.query(
              'SELECT * FROM opc.resolve_bearer_token_rls($1)',
              [agentTokenHash],
            );
            expect(
              blockedAgentRes.rows,
              `agent_lifecycle=${nonActiveLifecycle} must be denied by opc.resolve_bearer_token_rls`,
            ).toHaveLength(0);
          }

          await ctx.dbaPool.query(
            `UPDATE opc.principal
                SET active = true, agent_lifecycle = 'ACTIVE'
              WHERE company_id = $1 AND id = $2`,
            [seedA.companyId, seedA.workerPrincipalId],
          );
          const activeAgentRes = await roles.appPool.query<{
            readonly company_id: string;
            readonly principal_id: string;
            readonly kind: string;
          }>('SELECT company_id, principal_id, kind FROM opc.resolve_bearer_token_rls($1)', [
            agentTokenHash,
          ]);
          expect(activeAgentRes.rows).toEqual([
            {
              company_id: seedA.companyId,
              principal_id: seedA.workerPrincipalId,
              kind: 'agent',
            },
          ]);

          // 4. GAP-RLS-01 negative exploit test as `opc_app_svc`:
          //    Plant malicious `pg_temp.jsonb` and `pg_temp.uuid` domains with raising CHECK functions,
          //    prove unqualified casts DO fire the exploit in the caller session (non-vacuous control),
          //    then prove BOTH `opc.resolve_bearer_token_rls` (0-grant `'[]'::pg_catalog.jsonb` path AND
          //    granted founder path) and `opc.current_company_id()` NEVER invoke `pg_temp` domains!
          const exploitClient = await roles.appPool.connect();
          try {
            await exploitClient.query(`
              CREATE FUNCTION pg_temp.pwn_jsonb_check(pg_catalog.jsonb)
              RETURNS boolean
              LANGUAGE plpgsql
              AS $$
              BEGIN
                RAISE EXCEPTION 'PG_TEMP_JSONB_ESCALATION_TRIGGERED';
              END
              $$;
              CREATE DOMAIN pg_temp.jsonb AS pg_catalog.jsonb
                CHECK (pg_temp.pwn_jsonb_check(VALUE));

              CREATE FUNCTION pg_temp.pwn_uuid_check(pg_catalog.uuid)
              RETURNS boolean
              LANGUAGE plpgsql
              AS $$
              BEGIN
                RAISE EXCEPTION 'PG_TEMP_UUID_ESCALATION_TRIGGERED';
              END
              $$;
              CREATE DOMAIN pg_temp.uuid AS pg_catalog.uuid
                CHECK (pg_temp.pwn_uuid_check(VALUE));
            `);

            // Control proof: unqualified `::jsonb` and `::uuid` casts in caller's default search_path
            // genuinely resolve to `pg_temp` and fire the exploit payload!
            const jsonbControlErr = await expectPgErrorCode(
              exploitClient.query(`SELECT '[]'::jsonb`),
              'P0001',
            );
            expect(jsonbControlErr.message).toBe('PG_TEMP_JSONB_ESCALATION_TRIGGERED');

            const uuidControlErr = await expectPgErrorCode(
              exploitClient.query(`SELECT '${seedA.companyId}'::uuid`),
              'P0001',
            );
            expect(uuidControlErr.message).toBe('PG_TEMP_UUID_ESCALATION_TRIGGERED');

            // Hardening proof A: `opc.resolve_bearer_token_rls` hitting `'[]'::pg_catalog.jsonb` fallback
            // on the 0-grant human principal MUST NOT invoke `pg_temp.jsonb`!
            const zeroGrantLookup = await exploitClient.query<{
              readonly company_id: string;
              readonly principal_id: string;
              readonly kind: string;
              readonly scopes_json: readonly string[];
            }>(
              'SELECT company_id, principal_id, kind, scopes_json FROM opc.resolve_bearer_token_rls($1)',
              [zeroGrantTokenHash],
            );
            expect(zeroGrantLookup.rows).toEqual([
              {
                company_id: seedA.companyId,
                principal_id: zeroGrantPrincipalId,
                kind: 'human',
                scopes_json: [],
              },
            ]);

            // Hardening proof B: `opc.resolve_bearer_token_rls` on granted founder token succeeds cleanly!
            const founderLookup = await exploitClient.query<{
              readonly company_id: string;
              readonly principal_id: string;
              readonly kind: string;
              readonly scopes_json: readonly string[];
            }>(
              'SELECT company_id, principal_id, kind, scopes_json FROM opc.resolve_bearer_token_rls($1)',
              [hashApiToken(seedA.founderToken)],
            );
            expect(founderLookup.rows).toHaveLength(1);
            expect(founderLookup.rows[0]?.company_id).toBe(seedA.companyId);
            expect(founderLookup.rows[0]?.principal_id).toBe(seedA.founderPrincipalId);
            expect(founderLookup.rows[0]?.scopes_json.length).toBeGreaterThan(0);

            // Hardening proof C: `opc.current_company_id()` (both bound and unset) MUST NOT invoke `pg_temp.uuid`!
            await exploitClient.query('BEGIN');
            try {
              const unsetCid = await exploitClient.query<{ readonly cid: string | null }>(
                'SELECT opc.current_company_id() AS cid',
              );
              expect(unsetCid.rows[0]?.cid).toBeNull();

              await exploitClient.query("SELECT set_config('app.company_id', $1, true)", [
                seedA.companyId,
              ]);
              const boundCid = await exploitClient.query<{ readonly cid: string | null }>(
                'SELECT opc.current_company_id() AS cid',
              );
              expect(boundCid.rows[0]?.cid).toBe(seedA.companyId);
            } finally {
              await exploitClient.query('ROLLBACK').catch(() => undefined);
            }
          } finally {
            exploitClient.release(true);
          }

          // 5. Defense-in-depth DB TEMP hardening: `REVOKE TEMP ON DATABASE <db> FROM PUBLIC`
          //    blocks BOTH `CREATE TEMP TABLE` and `CREATE DOMAIN pg_temp.*` for `opc_app_svc` with `42501`!
          await ctx.dbaPool.query(`REVOKE TEMP ON DATABASE "${ctx.dbName}" FROM PUBLIC`);
          freshTempBlockedPool = createPgPool(roles.appConnectionString);
          const tempTableErr = await expectPgErrorCode(
            freshTempBlockedPool.query('CREATE TEMP TABLE opc_temp_blocked_probe (x int)'),
            '42501',
          );
          expect(tempTableErr.message).toMatch(
            /permission denied to create temporary tables in database/i,
          );

          const tempDomainErr = await expectPgErrorCode(
            freshTempBlockedPool.query(
              'CREATE DOMAIN pg_temp.opc_blocked_jsonb AS pg_catalog.jsonb',
            ),
            '42501',
          );
          expect(tempDomainErr.message).toMatch(
            /permission denied to create temporary tables in database/i,
          );
        } finally {
          await freshTempBlockedPool?.end().catch(() => undefined);
          await roles.closeAndCleanupRoles();
          await withTransaction(ctx.dbaPool, async (client) => {
            await client.query(ctx.rollbackSql);
          }).catch(() => undefined);
          await dropBaseRolesOnDisposableCluster(ctx.cluster);
        }
      });
    },
    120_000,
  );

  it(
    'enforces GAP-RLS-02 rollback owner guard + Section 6 pg_default_acl gate and GAP-RLS-06 opc_recovery 42501 denial on all 11 SECURITY DEFINER helpers',
    async () => {
      const cluster = getDisposableCluster();
      const rollbackSql = await readFile(ROLLBACK_SQL_PATH, 'utf8');
      const rollbackSection6Sql = extractRollbackSection6GateSql(rollbackSql);
      await ensureTemplate1Extensions(cluster);

      const suffix = randomBytes(6).toString('hex');
      const migratorRole = assertSafeIdentifier(`opc_mig_g2_${suffix}`, 'migratorRole');
      const recoveryRole = assertSafeIdentifier(`opc_rec_g6_${suffix}`, 'recoveryRole');
      const migratorPassword = `mig_g2_${randomBytes(12).toString('hex')}`;
      const recoveryPassword = `rec_g6_${randomBytes(12).toString('hex')}`;
      const dbName = assertSafeIdentifier(`opc_g2_g6_db_${suffix}`, 'g2g6DbName');

      const tempRoot = await mkdtemp(join(tmpdir(), 'opc-rls-gap-02-06-'));
      let dbaTargetPool: PgPool | undefined;
      let migratorPool: PgPool | undefined;
      let recoveryPool: PgPool | undefined;

      try {
        await cluster.adminPool.query(
          `CREATE ROLE opc_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE opc_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${migratorRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${migratorPassword}'`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${recoveryRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${recoveryPassword}'`,
        );
        await cluster.adminPool.query(`CREATE DATABASE "${dbName}" OWNER "${migratorRole}"`);
        await cluster.adminPool.query(
          `GRANT CONNECT ON DATABASE "${dbName}" TO "${recoveryRole}"`,
        );

        migratorPool = createPgPool(
          cluster.buildConnectionString(dbName, migratorRole, migratorPassword),
        );
        dbaTargetPool = createPgPool(cluster.buildConnectionString(dbName));
        recoveryPool = createPgPool(
          cluster.buildConnectionString(dbName, recoveryRole, recoveryPassword),
        );

        // Apply pinned 0000..0010 + 0011 strictly as non-superuser `opc_migrator`.
        const cutoverDir = join(tempRoot, 'cutover-0000-0011');
        const { baselineFiles } = await stageCutoverMigrationsWith0011Dir(cutoverDir);
        const migRes = await runMigrations(migratorPool, cutoverDir);
        expect(migRes.applied).toEqual([...baselineFiles, '0011_rls_non_superuser.sql']);

        // Grant `opc_recovery` its legitimate Section 3.2-E read-only source access (including
        // `USAGE ON SCHEMA opc` and `opc_migrator` -> `opc_recovery` default SELECT privileges).
        await migratorPool.query(`GRANT USAGE ON SCHEMA opc TO "${recoveryRole}"`);
        await migratorPool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA opc TO "${recoveryRole}"`);
        await migratorPool.query(`GRANT SELECT ON ALL SEQUENCES IN SCHEMA opc TO "${recoveryRole}"`);
        await migratorPool.query(
          `ALTER DEFAULT PRIVILEGES FOR ROLE "${migratorRole}" IN SCHEMA opc GRANT SELECT ON TABLES TO "${recoveryRole}"`,
        );
        await migratorPool.query(
          `ALTER DEFAULT PRIVILEGES FOR ROLE "${migratorRole}" IN SCHEMA opc GRANT SELECT ON SEQUENCES TO "${recoveryRole}"`,
        );

        // 1. GAP-RLS-06: `opc_recovery` (with `USAGE ON SCHEMA opc`, `rolsuper = false, rolbypassrls = true`)
        //    MUST receive `42501 permission denied` on `opc.resolve_bearer_token_rls` AND all 10
        //    `opc.runtime_list_*` SECURITY DEFINER helpers!
        const recFlags = await recoveryPool.query<{
          readonly active_user: string;
          readonly rolsuper: boolean;
          readonly rolbypassrls: boolean;
        }>('SELECT current_user AS active_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
        expect(recFlags.rows[0]).toEqual({
          active_user: recoveryRole,
          rolsuper: false,
          rolbypassrls: true,
        });

        const recBearerErr = await expectPgErrorCode(
          recoveryPool.query('SELECT * FROM opc.resolve_bearer_token_rls($1)', [
            sha256Hex('recovery-denied-probe'),
          ]),
          '42501',
        );
        expect(recBearerErr.message).toMatch(/permission denied for function resolve_bearer_token_rls/i);

        const runtimeHelpers = [
          'runtime_list_active_company_ids',
          'runtime_list_due_wait_company_ids',
          'runtime_list_due_queue_company_ids',
          'runtime_list_ready_step_company_ids',
          'runtime_list_due_org_sweep_company_ids',
          'runtime_list_due_proactive_company_ids',
          'runtime_list_promoted_tool_company_ids',
          'runtime_list_orphaned_reservation_company_ids',
          'runtime_list_webhook_company_ids',
          'runtime_list_diagnostic_company_ids',
        ] as const;
        for (const helperName of runtimeHelpers) {
          const recHelperErr = await expectPgErrorCode(
            recoveryPool.query(`SELECT * FROM opc.${helperName}()`),
            '42501',
          );
          expect(recHelperErr.message, `opc_recovery denied opc.${helperName}`).toMatch(
            new RegExp(`permission denied for function ${helperName}`, 'i'),
          );
        }

        // 2. GAP-RLS-02 & F-001 negative rollback tests:
        //    First prove structurally that `0011_rls_non_superuser_rollback.sql` is ONE single
        //    server-side atomic `DO $$ ... END $$;` statement (no external top-level statements).
        const rollbackNoLineComments = rollbackSql
          .split(/\r?\n/)
          .filter((line) => !/^\s*--/.test(line))
          .join('\n')
          .trim();
        expect(rollbackNoLineComments).toMatch(/^DO \$\$[\s\S]*END\s*\$\$;$/);
        expect(rollbackNoLineComments.match(/\$\$/g)).toHaveLength(2);

        const assertPostRejectedRollbackIntact = async (label: string): Promise<void> => {
          const postRejectedRollbackState = await dbaTargetPool!.query<{
            readonly forced_rls_tables: number;
            readonly policy_count: number;
            readonly candidate_helpers: number;
            readonly matching_0011_rows: number;
            readonly migrator_func_revokes: number;
            readonly migrator_app_rt_default_grants: number;
          }>(
            `SELECT
               (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p')
                  AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS forced_rls_tables,
               (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'opc') AS policy_count,
               (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'opc'
                  AND (p.proname IN ('current_company_id', 'resolve_bearer_token_rls') OR p.proname LIKE 'runtime_list_%')) AS candidate_helpers,
               (SELECT count(*)::int FROM public.opc_schema_migrations
                WHERE filename IN ('0011_rls_non_superuser.sql', '0011_rls_non_superuser_candidate.sql')) AS matching_0011_rows,
               (SELECT count(*)::int FROM pg_default_acl d
                WHERE d.defaclrole = to_regrole($1) AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f') AS migrator_func_revokes,
               (SELECT count(*)::int FROM pg_default_acl d
                CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) AS acl
                JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
                WHERE d.defaclrole = to_regrole($1) AND d.defaclobjtype IN ('r', 'S')
                  AND r.rolname IN ('opc_app', 'opc_runtime')) AS migrator_app_rt_default_grants`,
            [migratorRole],
          );
          expect(postRejectedRollbackState.rows[0]?.forced_rls_tables, `${label} forced_rls_tables`).toBe(129);
          expect(postRejectedRollbackState.rows[0]?.policy_count, `${label} policy_count`).toBe(129);
          expect(postRejectedRollbackState.rows[0]?.candidate_helpers, `${label} candidate_helpers`).toBe(12);
          expect(postRejectedRollbackState.rows[0]?.matching_0011_rows, `${label} 0011 ledger row`).toBe(1);
          expect(postRejectedRollbackState.rows[0]?.migrator_func_revokes, `${label} func_revokes`).toBe(1);
          expect(
            postRejectedRollbackState.rows[0]?.migrator_app_rt_default_grants,
            `${label} app_rt_default_grants`,
          ).toBeGreaterThan(0);
        };

        // 2a. Plain non-transactional invocation (direct `pool.query(rollbackSql)` outside `withTransaction`!)
        //     as non-owner role (`opc_dba` superuser while schema `opc` is owned by `opc_migrator`) MUST fail
        //     closed with P0001 and zero partial mutations (single-statement server-side atomicity, F-001).
        const wrongOwnerPlainErr = await expectPgErrorCode(
          dbaTargetPool.query(rollbackSql),
          'P0001',
        );
        expect(wrongOwnerPlainErr.message).toContain(
          `current_user (${DISPOSABLE_DBA_USER}) must match schema opc owner (${migratorRole})`,
        );
        await assertPostRejectedRollbackIntact('plain non-transactional wrong-owner rollback');

        // 2b. Transactional invocation (`withTransaction`) of wrong-owner rollback also fails closed cleanly.
        const wrongOwnerRollbackErr = await expectPgErrorCode(
          withTransaction(dbaTargetPool, async (client) => {
            await client.query(rollbackSql);
          }),
          'P0001',
        );
        expect(wrongOwnerRollbackErr.message).toContain(
          `current_user (${DISPOSABLE_DBA_USER}) must match schema opc owner (${migratorRole})`,
        );
        await assertPostRejectedRollbackIntact('withTransaction wrong-owner rollback');

        // 3. GAP-RLS-02 & F-001 positive rollback test: running rollback as `opc_migrator` (both direct
        //    single-statement `pool.query` AND inside `withTransaction` for idempotency) passes Section 6
        //    cleanly (even with legitimate `opc_recovery` default SELECT grants present!) and leaves 0
        //    lingering `opc_app`/`opc_runtime` table/sequence defaults & 0 function revokes!
        await migratorPool.query(rollbackSql);
        await withTransaction(migratorPool, async (client) => {
          await client.query(rollbackSql);
        });

        const postValidRollbackAcls = await dbaTargetPool.query<{
          readonly migrator_func_revokes: number;
          readonly migrator_app_rt_default_grants: number;
        }>(
          `SELECT
             (SELECT count(*)::int FROM pg_default_acl d
              WHERE d.defaclrole = to_regrole($1) AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f') AS migrator_func_revokes,
             (SELECT count(*)::int FROM pg_default_acl d
              CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) AS acl
              JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
              WHERE d.defaclrole = to_regrole($1) AND d.defaclobjtype IN ('r', 'S')
                AND r.rolname IN ('opc_app', 'opc_runtime')) AS migrator_app_rt_default_grants`,
          [migratorRole],
        );
        expect(postValidRollbackAcls.rows[0]).toEqual({
          migrator_func_revokes: 0,
          migrator_app_rt_default_grants: 0,
        });

        // 4. Directly exercise Section 6's `pg_default_acl` negative assertions to prove they fail closed!
        await migratorPool.query('ALTER DEFAULT PRIVILEGES IN SCHEMA opc GRANT SELECT ON TABLES TO opc_app');
        try {
          const staleTableGrantErr = await expectPgErrorCode(
            migratorPool.query(rollbackSection6Sql),
            'P0001',
          );
          expect(staleTableGrantErr.message).toMatch(
            /lingering opc_app\/opc_runtime table\/sequence pg_default_acl grant/i,
          );
        } finally {
          await migratorPool.query('ALTER DEFAULT PRIVILEGES IN SCHEMA opc REVOKE ALL ON TABLES FROM opc_app');
        }

        await migratorPool.query('ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC');
        try {
          const staleFuncRevokeErr = await expectPgErrorCode(
            migratorPool.query(rollbackSection6Sql),
            'P0001',
          );
          expect(staleFuncRevokeErr.message).toMatch(
            /owner-wide function PUBLIC EXECUTE revoke\(s\) remain in pg_default_acl/i,
          );
        } finally {
          await migratorPool.query('ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC');
        }

        // Confirm Section 6 passes cleanly once both injected stale default ACLs are cleared.
        await migratorPool.query(rollbackSection6Sql);
      } finally {
        await recoveryPool?.end().catch(() => undefined);
        await migratorPool?.end().catch(() => undefined);
        await dbaTargetPool?.end().catch(() => undefined);
        await cluster.adminPool
          .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${recoveryRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${migratorRole}"`)
          .catch(() => undefined);
        await dropBaseRolesOnDisposableCluster(cluster);
        await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    180_000,
  );

  it(
    'rejects F-002 forward 0011 apply by non-owner DBA against opc_migrator-owned schema and by NOBYPASSRLS schema owner at Section 8',
    async () => {
      const cluster = getDisposableCluster();
      const candidateSql = await readFile(CANDIDATE_SQL_PATH, 'utf8');
      const section8GateSql = extractCandidateSection8GateSql(candidateSql);
      await ensureTemplate1Extensions(cluster);

      const suffix = randomBytes(6).toString('hex');
      const migratorRole = assertSafeIdentifier(`opc_mig_f2_${suffix}`, 'migratorRole');
      const noBypassOwnerRole = assertSafeIdentifier(
        `opc_nobypass_f2_${suffix}`,
        'noBypassOwnerRole',
      );
      const migratorPassword = `mig_f2_${randomBytes(12).toString('hex')}`;
      const noBypassPassword = `nb_f2_${randomBytes(12).toString('hex')}`;
      const dbOwnedByMigrator = assertSafeIdentifier(`opc_f2_mig_db_${suffix}`, 'dbOwnedByMigrator');
      const dbOwnedByNoBypass = assertSafeIdentifier(`opc_f2_nb_db_${suffix}`, 'dbOwnedByNoBypass');

      const tempRoot = await mkdtemp(join(tmpdir(), 'opc-rls-f002-'));
      let migratorPool: PgPool | undefined;
      let dbaOnMigratorDbPool: PgPool | undefined;
      let noBypassPool: PgPool | undefined;
      let dbaOnNoBypassDbPool: PgPool | undefined;

      try {
        await cluster.adminPool.query(
          `CREATE ROLE opc_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE opc_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${migratorRole}" LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE NOREPLICATION PASSWORD '${migratorPassword}'`,
        );
        await cluster.adminPool.query(
          `CREATE ROLE "${noBypassOwnerRole}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION PASSWORD '${noBypassPassword}'`,
        );

        const baselineDir = join(tempRoot, 'baseline-0000-0010');
        const cutoverDir = join(tempRoot, 'cutover-0000-0011');
        await stagePinnedPre0011BaselineMigrationsDir(baselineDir);
        const { baselineFiles } = await stageCutoverMigrationsWith0011Dir(cutoverDir);

        const assertZero0011Mutations = async (
          pool: PgPool,
          ownerRole: string,
          label: string,
        ): Promise<void> => {
          const res = await pool.query<{
            readonly rls_tables: number;
            readonly forced_rls_tables: number;
            readonly policy_count: number;
            readonly candidate_helpers: number;
            readonly canary_index_exists: boolean;
            readonly matching_0011_rows: number;
            readonly dba_default_acls: number;
            readonly owner_default_acls: number;
            readonly app_schema_usage: boolean;
            readonly rt_schema_usage: boolean;
          }>(
            `SELECT
               (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p') AND c.relrowsecurity = true) AS rls_tables,
               (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'opc' AND c.relkind IN ('r', 'p') AND c.relforcerowsecurity = true) AS forced_rls_tables,
               (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'opc') AS policy_count,
               (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'opc'
                  AND (p.proname IN ('current_company_id', 'resolve_bearer_token_rls') OR p.proname LIKE 'runtime_list_%')) AS candidate_helpers,
               EXISTS (
                 SELECT 1 FROM pg_indexes
                 WHERE schemaname = 'opc' AND tablename = 'phase0_fact_canary'
                   AND indexname = 'idx_phase0_fact_canary_company_id'
               ) AS canary_index_exists,
               (SELECT count(*)::int FROM public.opc_schema_migrations
                WHERE filename IN ('0011_rls_non_superuser.sql', '0011_rls_non_superuser_candidate.sql')) AS matching_0011_rows,
               (SELECT count(*)::int FROM pg_default_acl d WHERE d.defaclrole = to_regrole($1)) AS dba_default_acls,
               (SELECT count(*)::int FROM pg_default_acl d WHERE d.defaclrole = to_regrole($2)) AS owner_default_acls,
               has_schema_privilege('opc_app', 'opc', 'USAGE') AS app_schema_usage,
               has_schema_privilege('opc_runtime', 'opc', 'USAGE') AS rt_schema_usage`,
            [DISPOSABLE_DBA_USER, ownerRole],
          );
          expect(res.rows[0], label).toEqual({
            rls_tables: 0,
            forced_rls_tables: 0,
            policy_count: 0,
            candidate_helpers: 0,
            canary_index_exists: false,
            matching_0011_rows: 0,
            dba_default_acls: 0,
            owner_default_acls: 0,
            app_schema_usage: false,
            rt_schema_usage: false,
          });
        };

        // Case (a): Non-owner DBA (`opc_dba` superuser) running forward `0011` against an
        // `opc_migrator`-owned `opc` schema MUST fail closed (`P0001` owner mismatch) before
        // `ALTER DEFAULT PRIVILEGES`, rolling back with ZERO partial RLS/default-ACL mutations!
        await cluster.adminPool.query(
          `CREATE DATABASE "${dbOwnedByMigrator}" OWNER "${migratorRole}"`,
        );
        migratorPool = createPgPool(
          cluster.buildConnectionString(dbOwnedByMigrator, migratorRole, migratorPassword),
        );
        await runMigrations(migratorPool, baselineDir);

        dbaOnMigratorDbPool = createPgPool(cluster.buildConnectionString(dbOwnedByMigrator));
        const nonOwnerApplyErr = await expectPgErrorCode(
          runMigrations(dbaOnMigratorDbPool, cutoverDir),
          'P0001',
        );
        expect(nonOwnerApplyErr.message).toBe(
          `RLS candidate migration aborted: current_user (${DISPOSABLE_DBA_USER}) must match schema opc owner (${migratorRole}) before ALTER DEFAULT PRIVILEGES`,
        );
        await assertZero0011Mutations(
          dbaOnMigratorDbPool,
          migratorRole,
          'case (a) non-owner DBA rejected forward 0011',
        );

        // Positive control for Case (a): applying as actual schema owner `opc_migrator` succeeds cleanly!
        const migApplyRes = await runMigrations(migratorPool, cutoverDir);
        expect(migApplyRes.skipped).toEqual(baselineFiles);
        expect(migApplyRes.applied).toEqual(['0011_rls_non_superuser.sql']);

        // Case (b): Schema owner lacking BOTH `BYPASSRLS` and `SUPERUSER` (`NOSUPERUSER NOBYPASSRLS`)
        // running forward `0011` MUST fail closed (`P0001` definer owner lacks `BYPASSRLS`) at Section 8,
        // rolling back cleanly with ZERO partial mutations!
        await cluster.adminPool.query(
          `CREATE DATABASE "${dbOwnedByNoBypass}" OWNER "${noBypassOwnerRole}"`,
        );
        noBypassPool = createPgPool(
          cluster.buildConnectionString(dbOwnedByNoBypass, noBypassOwnerRole, noBypassPassword),
        );
        await runMigrations(noBypassPool, baselineDir);

        dbaOnNoBypassDbPool = createPgPool(cluster.buildConnectionString(dbOwnedByNoBypass));
        const noBypassErr = await expectPgErrorCode(
          runMigrations(noBypassPool, cutoverDir),
          'P0001',
        );
        expect(noBypassErr.message).toBe(
          `RLS candidate verification failed: definer owner (${noBypassOwnerRole}) lacks BYPASSRLS or SUPERUSER required under FORCE ROW LEVEL SECURITY`,
        );
        await assertZero0011Mutations(
          dbaOnNoBypassDbPool,
          noBypassOwnerRole,
          'case (b) NOBYPASSRLS NOSUPERUSER owner rejected forward 0011',
        );

        // Positive control for Case (b) + direct Section 8 `proowner = nspowner` negative proof:
        // Grant `BYPASSRLS` to `noBypassOwnerRole` -> `runMigrations` now succeeds cleanly;
        // then temporarily reassign `opc.resolve_bearer_token_rls` owner to `opc_dba` and prove
        // Section 8 directly rejects `p.proowner != n.nspowner` (`P0001`).
        await cluster.adminPool.query(`ALTER ROLE "${noBypassOwnerRole}" BYPASSRLS`);
        const grantedApplyRes = await runMigrations(noBypassPool, cutoverDir);
        expect(grantedApplyRes.skipped).toEqual(baselineFiles);
        expect(grantedApplyRes.applied).toEqual(['0011_rls_non_superuser.sql']);
        await noBypassPool.query(section8GateSql);

        await dbaOnNoBypassDbPool.query(
          `ALTER FUNCTION opc.resolve_bearer_token_rls(pg_catalog.text) OWNER TO "${DISPOSABLE_DBA_USER}"`,
        );
        try {
          const nonOwnerDefinerErr = await expectPgErrorCode(
            noBypassPool.query(section8GateSql),
            'P0001',
          );
          expect(nonOwnerDefinerErr.message).toBe(
            'RLS candidate verification failed: 1 of 11 SECURITY DEFINER helper function(s) are not SECURITY DEFINER owned by schema opc owner',
          );
        } finally {
          await dbaOnNoBypassDbPool.query(
            `ALTER FUNCTION opc.resolve_bearer_token_rls(pg_catalog.text) OWNER TO "${noBypassOwnerRole}"`,
          );
        }
        await noBypassPool.query(section8GateSql);
      } finally {
        await dbaOnNoBypassDbPool?.end().catch(() => undefined);
        await noBypassPool?.end().catch(() => undefined);
        await dbaOnMigratorDbPool?.end().catch(() => undefined);
        await migratorPool?.end().catch(() => undefined);
        await cluster.adminPool
          .query(`DROP DATABASE IF EXISTS "${dbOwnedByNoBypass}" WITH (FORCE)`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP DATABASE IF EXISTS "${dbOwnedByMigrator}" WITH (FORCE)`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${noBypassOwnerRole}"`)
          .catch(() => undefined);
        await cluster.adminPool
          .query(`DROP ROLE IF EXISTS "${migratorRole}"`)
          .catch(() => undefined);
        await dropBaseRolesOnDisposableCluster(cluster);
        await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    180_000,
  );
});
