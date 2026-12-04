import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPgPool,
  createPrincipal,
  createTask,
  openEnvelope,
  prepareAction,
  transitionTask,
  withIsolatedTestDb,
  withTransaction,
} from '../../packages/kernel/src/index.js';
import { microUsd } from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const CORE_RLS_TABLES = [
  'task',
  'step',
  'envelope',
  'action_intent',
  'approval',
  'audit_log',
] as const;

const SAFE_IDENTIFIER_REGEX = /^[a-z0-9_]+$/;

function assertSafeIdentifier(value: string, label: string): string {
  if (!SAFE_IDENTIFIER_REGEX.test(value) || value.length > 63) {
    throw new Error(`Unsafe PostgreSQL identifier for ${label}: ${value}`);
  }
  return value;
}

function buildRoleConnectionString(
  basePool: ReturnType<typeof createPgPool>,
  dbName: string,
  roleName: string,
  rolePassword: string,
): string {
  const opts = basePool.options;
  const baseUrl =
    opts.connectionString ??
    `postgresql://${opts.user ?? 'opc'}:${String(opts.password ?? 'opc_dev_only')}@${opts.host ?? '127.0.0.1'}:${String(opts.port ?? 54329)}/${dbName}`;
  const parsed = new URL(baseUrl);
  parsed.username = roleName;
  parsed.password = rolePassword;
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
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

describe('G02 / H14 Isolated Non-Superuser + PostgreSQL RLS Prototype', () => {
  it('enforces fail-closed tenant isolation across core opc.* tables using an ephemeral NOSUPERUSER NOBYPASSRLS role without touching opc_dev or migrations/', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);

      // 1. Bootstrap two independent tenants and seed rows across all 6 core tables in both companies.
      const companyA = await bootstrapCompany(pool, {
        companyName: 'RLS Tenant Alpha',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'rls-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'RLS Tenant Beta',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'rls-boot-b',
      });

      const seedTenantCoreRows = async (
        seeded: typeof companyA,
        tag: 'alpha' | 'beta',
      ): Promise<{
        readonly taskId: string;
        readonly taskTitle: string;
        readonly stepId: string;
        readonly envelopeId: string;
        readonly actionIntentId: string;
        readonly approvalId: string;
      }> => {
        const worker = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `rls-worker-${tag}`,
          kind: 'agent',
          name: `RLS-Worker-${tag}`,
          permissions: ['step.claim', 'step.result.submit', 'action.prepare', 'view.query'],
        });

        const envRes = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          accountId: seeded.budgetAccountId,
          capMicroUsd: microUsd(1_000_000n),
          label: `RLS Envelope ${tag}`,
          idempotencyKey: `rls-env-${tag}`,
        });

        const taskTitle = `RLS Seeded Task (${tag})`;
        const taskRes = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `rls-task-${tag}`,
          title: taskTitle,
          goal: `Verify PostgreSQL RLS tenant isolation for ${tag}`,
          envelopeId: envRes.result.envelopeId,
          steps: [
            {
              stepKey: `step-${tag}`,
              title: `Core step (${tag})`,
              executionTier: 'T1',
              envelopeId: envRes.result.envelopeId,
            },
          ],
        });
        const step = taskRes.result.steps[0]!;

        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `rls-ready-${tag}`,
        });

        const claimRes = await claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          stepId: step.stepId,
          idempotencyKey: `rls-claim-${tag}`,
        });

        const prepRes = await prepareAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: `rls-prep-${tag}`,
          taskId: taskRes.result.taskId,
          stepId: step.stepId,
          runId: claimRes.result.runId,
          capabilityRef: 'webhook.notify',
          businessKey: `rls-biz-${tag}`,
          params: { targetRef: `https://${tag}.example.test/hook`, tenant: tag },
          requiresApproval: true,
        });

        expect(prepRes.result.approvalId).toBeTruthy();

        return {
          taskId: taskRes.result.taskId,
          taskTitle,
          stepId: step.stepId,
          envelopeId: envRes.result.envelopeId,
          actionIntentId: prepRes.result.actionIntentId,
          approvalId: prepRes.result.approvalId!,
        };
      };

      const seedA = await seedTenantCoreRows(companyA, 'alpha');
      const seedB = await seedTenantCoreRows(companyB, 'beta');

      // Confirm superuser sees rows from BOTH tenants across all 6 core tables before RLS probe.
      for (const table of CORE_RLS_TABLES) {
        const res = await pool.query<{ readonly company_id: string; readonly cnt: number }>(
          `SELECT company_id, COUNT(*)::int AS cnt FROM opc.${table} GROUP BY company_id`,
        );
        const byCompany = new Map(res.rows.map((r) => [r.company_id, r.cnt]));
        expect(byCompany.get(companyA.companyId) ?? 0, `opc.${table} missing Tenant A`).toBeGreaterThanOrEqual(1);
        expect(byCompany.get(companyB.companyId) ?? 0, `opc.${table} missing Tenant B`).toBeGreaterThanOrEqual(1);
      }

      // 2. Create ephemeral NOSUPERUSER + NOBYPASSRLS role and enable + force RLS on the 6 core tables.
      const dbNameRes = await pool.query<{ readonly db: string }>('SELECT current_database() AS db');
      const dbName = assertSafeIdentifier(dbNameRes.rows[0]!.db, 'database');
      const roleName = assertSafeIdentifier(
        `opc_rls_probe_${randomBytes(6).toString('hex')}`,
        'roleName',
      );
      const rolePassword = `rls_pwd_${randomBytes(12).toString('hex')}`;

      let roleCreated = false;
      let rlsPool: ReturnType<typeof createPgPool> | undefined;

      try {
        await pool.query(
          `CREATE ROLE "${roleName}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${rolePassword}'`,
        );
        roleCreated = true;

        await pool.query(`GRANT CONNECT ON DATABASE "${dbName}" TO "${roleName}"`);
        await pool.query(`GRANT USAGE ON SCHEMA opc TO "${roleName}"`);
        await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA opc TO "${roleName}"`);

        for (const table of CORE_RLS_TABLES) {
          await pool.query(`ALTER TABLE opc.${table} ENABLE ROW LEVEL SECURITY`);
          await pool.query(`ALTER TABLE opc.${table} FORCE ROW LEVEL SECURITY`);
          await pool.query(`DROP POLICY IF EXISTS tenant_isolation ON opc.${table}`);
          await pool.query(`
            CREATE POLICY tenant_isolation ON opc.${table}
              USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
              WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
          `);
        }

        // Verify PostgreSQL catalog metadata confirms ENABLE + FORCE RLS and policy presence.
        const rlsCatalogRes = await pool.query<{
          readonly relname: string;
          readonly relrowsecurity: boolean;
          readonly relforcerowsecurity: boolean;
        }>(
          `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'opc' AND c.relname = ANY($1::text[])
           ORDER BY c.relname ASC`,
          [[...CORE_RLS_TABLES]],
        );
        expect(rlsCatalogRes.rows).toHaveLength(CORE_RLS_TABLES.length);
        for (const row of rlsCatalogRes.rows) {
          expect(row.relrowsecurity, `opc.${row.relname} relrowsecurity`).toBe(true);
          expect(row.relforcerowsecurity, `opc.${row.relname} relforcerowsecurity`).toBe(true);
        }

        // 3. Connect as the ephemeral non-SUPERUSER, non-BYPASSRLS role and verify role flags via pg_roles.
        rlsPool = createPgPool(buildRoleConnectionString(pool, dbName, roleName, rolePassword));
        const roleFlagsRes = await rlsPool.query<{
          readonly active_user: string;
          readonly rolsuper: boolean;
          readonly rolbypassrls: boolean;
        }>(
          `SELECT current_user AS active_user, rolsuper, rolbypassrls
           FROM pg_roles
           WHERE rolname = current_user`,
        );
        expect(roleFlagsRes.rows).toHaveLength(1);
        expect(roleFlagsRes.rows[0]).toEqual({
          active_user: roleName,
          rolsuper: false,
          rolbypassrls: false,
        });

        // 4A. Invariant 1 — Fail-closed when app.company_id is unset OR empty string.
        for (const table of CORE_RLS_TABLES) {
          const unsetCountRes = await rlsPool.query<{ readonly cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM opc.${table}`,
          );
          expect(unsetCountRes.rows[0]?.cnt, `opc.${table} must return 0 when unset`).toBe(0);
        }

        await withTransaction(rlsPool, async (client) => {
          await client.query("SELECT set_config('app.company_id', '', true)");
          for (const table of CORE_RLS_TABLES) {
            const emptyCountRes = await client.query<{ readonly cnt: number }>(
              `SELECT COUNT(*)::int AS cnt FROM opc.${table}`,
            );
            expect(emptyCountRes.rows[0]?.cnt, `opc.${table} must return 0 when empty`).toBe(0);
          }
        });

        await expectPgErrorCode(
          withTransaction(rlsPool, async (client) => {
            await client.query(
              `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
               VALUES ($1, $2, $3, $4, 'Unset GUC Blocked Insert', 'DRAFT')`,
              [
                companyA.companyId,
                randomUUID(),
                companyA.rootOrgId,
                companyA.founderPrincipalId,
              ],
            );
          }),
          '42501',
        );

        // 4B. Invariant 2 — Company A isolation (NO WHERE company_id clause) + cross-tenant UPDATE/DELETE yield 0 rows.
        await withTransaction(rlsPool, async (client) => {
          await client.query("SELECT set_config('app.company_id', $1, true)", [
            companyA.companyId,
          ]);

          for (const table of CORE_RLS_TABLES) {
            const rowsRes = await client.query<{ readonly company_id: string }>(
              `SELECT company_id FROM opc.${table}`,
            );
            expect(rowsRes.rows.length, `opc.${table} must be visible for Company A`).toBeGreaterThanOrEqual(1);
            expect(
              rowsRes.rows.every((r) => r.company_id === companyA.companyId),
              `opc.${table} leaked cross-tenant rows into Company A`,
            ).toBe(true);
            expect(rowsRes.rows.some((r) => r.company_id === companyB.companyId)).toBe(false);
          }

          // Cross-tenant UPDATE against Company B's task ID MUST affect 0 rows.
          const crossUpdateRes = await client.query(
            `UPDATE opc.task SET title = 'tampered-by-tenant-a' WHERE id = $1`,
            [seedB.taskId],
          );
          expect(crossUpdateRes.rowCount).toBe(0);

          // Cross-tenant DELETE against Company B's task ID MUST affect 0 rows.
          const crossDeleteRes = await client.query(`DELETE FROM opc.task WHERE id = $1`, [
            seedB.taskId,
          ]);
          expect(crossDeleteRes.rowCount).toBe(0);

          // Same-tenant INSERT under Company A context succeeds (proves policy is not trivially deny-all).
          const ownInsertId = randomUUID();
          const ownInsertRes = await client.query(
            `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
             VALUES ($1, $2, $3, $4, 'Authorized Tenant A Insert', 'DRAFT')`,
            [companyA.companyId, ownInsertId, companyA.rootOrgId, companyA.founderPrincipalId],
          );
          expect(ownInsertRes.rowCount).toBe(1);
        });

        // 4C. Invariant 3 — Cross-tenant INSERT / WITH CHECK rejection (PG 42501).
        await expectPgErrorCode(
          withTransaction(rlsPool, async (client) => {
            await client.query("SELECT set_config('app.company_id', $1, true)", [
              companyA.companyId,
            ]);
            await client.query(
              `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
               VALUES ($1, $2, $3, $4, 'Cross-Tenant Forged Task', 'DRAFT')`,
              [
                companyB.companyId,
                randomUUID(),
                companyB.rootOrgId,
                companyB.founderPrincipalId,
              ],
            );
          }),
          '42501',
        );

        await expectPgErrorCode(
          withTransaction(rlsPool, async (client) => {
            await client.query("SELECT set_config('app.company_id', $1, true)", [
              companyA.companyId,
            ]);
            await client.query(
              `INSERT INTO opc.audit_log (company_id, id, operation, target_type, decision, reason)
               VALUES ($1, $2, 'QueryAuthorizedView', 'task', 'ALLOW', 'forged cross-tenant audit')`,
              [companyB.companyId, randomUUID()],
            );
          }),
          '42501',
        );

        // Attempting to re-parent a Company A task to Company B via UPDATE triggers WITH CHECK 42501.
        await expectPgErrorCode(
          withTransaction(rlsPool, async (client) => {
            await client.query("SELECT set_config('app.company_id', $1, true)", [
              companyA.companyId,
            ]);
            await client.query(
              `UPDATE opc.task
               SET company_id = $1, org_id = $2, created_by_principal_id = $3
               WHERE id = $4`,
              [
                companyB.companyId,
                companyB.rootOrgId,
                companyB.founderPrincipalId,
                seedA.taskId,
              ],
            );
          }),
          '42501',
        );

        // 4D. Invariant 4 — Transaction-local GUC reset on the SAME physical connection + Company B isolation.
        const pooledClient = await rlsPool.connect();
        try {
          // Tx 1: Bind Company A locally.
          await pooledClient.query('BEGIN');
          await pooledClient.query("SELECT set_config('app.company_id', $1, true)", [
            companyA.companyId,
          ]);
          const tx1Tasks = await pooledClient.query<{ readonly company_id: string }>(
            'SELECT company_id FROM opc.task',
          );
          expect(tx1Tasks.rows.length).toBeGreaterThanOrEqual(1);
          expect(tx1Tasks.rows.every((r) => r.company_id === companyA.companyId)).toBe(true);
          await pooledClient.query('COMMIT');

          // Tx 2 on the EXACT SAME physical session without set_config -> GUC reset -> 0 rows across all 6 tables!
          await pooledClient.query('BEGIN');
          const gucAfterCommit = await pooledClient.query<{ readonly val: string | null }>(
            "SELECT NULLIF(current_setting('app.company_id', true), '') AS val",
          );
          expect(gucAfterCommit.rows[0]?.val).toBeNull();
          for (const table of CORE_RLS_TABLES) {
            const countRes = await pooledClient.query<{ readonly cnt: number }>(
              `SELECT COUNT(*)::int AS cnt FROM opc.${table}`,
            );
            expect(
              countRes.rows[0]?.cnt,
              `opc.${table} leaked rows after transaction-local reset`,
            ).toBe(0);
          }
          await pooledClient.query('COMMIT');

          // Tx 3 on the SAME session: Bind Company B locally -> ONLY Company B rows visible and task untouched!
          await pooledClient.query('BEGIN');
          await pooledClient.query("SELECT set_config('app.company_id', $1, true)", [
            companyB.companyId,
          ]);
          for (const table of CORE_RLS_TABLES) {
            const rowsRes = await pooledClient.query<{ readonly company_id: string }>(
              `SELECT company_id FROM opc.${table}`,
            );
            expect(rowsRes.rows.length, `opc.${table} must be visible for Company B`).toBeGreaterThanOrEqual(1);
            expect(
              rowsRes.rows.every((r) => r.company_id === companyB.companyId),
              `opc.${table} leaked cross-tenant rows into Company B`,
            ).toBe(true);
            expect(rowsRes.rows.some((r) => r.company_id === companyA.companyId)).toBe(false);
          }

          const taskBRes = await pooledClient.query<{ readonly title: string }>(
            'SELECT title FROM opc.task WHERE id = $1',
            [seedB.taskId],
          );
          expect(taskBRes.rows).toHaveLength(1);
          expect(taskBRes.rows[0]?.title).toBe(seedB.taskTitle);
          await pooledClient.query('COMMIT');
        } catch (err) {
          await pooledClient.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          pooledClient.release();
        }
      } finally {
        if (rlsPool !== undefined) {
          await rlsPool.end().catch(() => undefined);
        }
        if (roleCreated) {
          await pool
            .query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA opc FROM "${roleName}"`)
            .catch(() => undefined);
          await pool
            .query(`REVOKE ALL PRIVILEGES ON SCHEMA opc FROM "${roleName}"`)
            .catch(() => undefined);
          await pool
            .query(`REVOKE ALL PRIVILEGES ON DATABASE "${dbName}" FROM "${roleName}"`)
            .catch(() => undefined);
          await pool.query(`DROP OWNED BY "${roleName}"`).catch(() => undefined);
          await pool.query(`DROP ROLE IF EXISTS "${roleName}"`);
        }
      }

      // 5. Confirm zero cluster-global ephemeral role leaked after cleanup.
      const leakedRoleRes = await pool.query<{ readonly rolname: string }>(
        'SELECT rolname FROM pg_roles WHERE rolname = $1',
        [roleName],
      );
      expect(leakedRoleRes.rows).toHaveLength(0);
    });
  });
});
