import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  CommandBus,
  DeniedAuditPersistenceError,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
  executeWithDeniedAudit,
  registerArtifact,
  registerProviderAccount,
  submitStepOutcome,
  transitionTask,
  updateProviderAccountVersionTag,
  wasDeniedAuditRecorded,
  withIsolatedTestDb,
  type DeniedAuditEntry,
  type DeniedAuditFailureContext,
} from '../../packages/kernel/src/index.js';
import { enqueueAttentionItem } from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  stepId,
  taskId,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 10,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

interface AuditLogRow {
  readonly id: string;
  readonly company_id: string;
  readonly principal_id: string | null;
  readonly operation: string;
  readonly target_type: string;
  readonly target_id: string | null;
  readonly decision: 'ALLOW' | 'DENY';
  readonly reason: string | null;
  readonly metadata_json: Record<string, unknown>;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

async function queryDenyAudits(
  pool: TestPool,
  companyIdFilter?: CompanyId,
  principalIdFilter?: PrincipalId,
): Promise<readonly AuditLogRow[]> {
  const clauses = [`decision = 'DENY'`];
  const params: unknown[] = [];
  if (companyIdFilter !== undefined) {
    params.push(companyIdFilter);
    clauses.push(`company_id = $${params.length}`);
  }
  if (principalIdFilter !== undefined) {
    params.push(principalIdFilter);
    clauses.push(`principal_id = $${params.length}`);
  }
  const res = await pool.query<AuditLogRow>(
    `SELECT id, company_id, principal_id, operation, target_type, target_id, decision, reason, metadata_json
     FROM opc.audit_log
     WHERE ${clauses.join(' AND ')}
     ORDER BY created_at ASC, id ASC`,
    params,
  );
  return res.rows;
}

function createAuditInsertFaultPool(
  realPool: TestPool,
  shouldFailAuditInsert: (sql: string, params: readonly unknown[] | undefined) => Error | null,
): TestPool {
  return new Proxy(realPool, {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(clientTarget, clientProp, clientReceiver) {
              if (clientProp === 'query') {
                return (...args: unknown[]) => {
                  const first = args[0];
                  const sql =
                    typeof first === 'string'
                      ? first
                      : typeof first === 'object' && first !== null && 'text' in first
                        ? String((first as { text: unknown }).text)
                        : '';
                  const params = Array.isArray(args[1])
                    ? (args[1] as readonly unknown[])
                    : typeof first === 'object' &&
                        first !== null &&
                        'values' in first &&
                        Array.isArray((first as { values: unknown }).values)
                      ? (first as { values: readonly unknown[] }).values
                      : undefined;
                  if (sql.includes('INSERT INTO opc.audit_log')) {
                    const injected = shouldFailAuditInsert(sql, params);
                    if (injected !== null) {
                      return Promise.reject(injected);
                    }
                  }
                  return (clientTarget.query as (...a: unknown[]) => unknown).apply(
                    clientTarget,
                    args,
                  );
                };
              }
              const value = Reflect.get(clientTarget, clientProp, clientReceiver);
              return typeof value === 'function' ? value.bind(clientTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('Batch 5.4.1 Stage 3: CommandBus DENY Audit Security Hardening (Real PG16 + Fastify Tests A-E)', () => {
  it('Test A (PG16 + HTTP): isolates concurrent Promise.all denials across 2 companies & multiple principals with zero cross-tenant/cross-principal contamination', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'DenyAudit Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-a-boot-alpha',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'DenyAudit Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-a-boot-beta',
      });

      const readOnlyA1 = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b541-a-ro-a1',
        kind: 'human',
        name: 'Alpha ReadOnly 1',
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const readOnlyA2 = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b541-a-ro-a2',
        kind: 'human',
        name: 'Alpha ReadOnly 2',
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const readOnlyB1 = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b541-a-ro-b1',
        kind: 'human',
        name: 'Beta ReadOnly 1',
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const readOnlyB2 = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b541-a-ro-b2',
        kind: 'human',
        name: 'Beta ReadOnly 2',
        permissions: ['view.query'],
        issueApiToken: true,
      });

      // 1. Concurrent CommandBus denials across 2 companies & 4 principals wrapped in executeWithDeniedAudit
      const busBatch = [
        { cid: companyA.companyId, pid: companyA.founderPrincipalId, label: 'alpha-founder' },
        { cid: companyA.companyId, pid: readOnlyA1.result.principalId, label: 'alpha-ro1' },
        { cid: companyB.companyId, pid: companyB.founderPrincipalId, label: 'beta-founder' },
        { cid: companyB.companyId, pid: readOnlyB1.result.principalId, label: 'beta-ro1' },
      ];

      const busSettled = await Promise.allSettled(
        busBatch.map((actor, idx) =>
          executeWithDeniedAudit(
            async (setDeniedAudit) =>
              await bus.execute({
                command: 'PublishCapability',
                companyId: actor.cid,
                actorPrincipalId: actor.pid,
                idempotencyKey: `b541-a-bus-${idx}`,
                payload: { label: actor.label },
                deniedAuditTarget: {
                  targetType: 'concurrent_probe',
                  targetId: actor.label,
                  metadata: { label: actor.label },
                },
                handler: async () => {
                  await delay((idx % 3) * 10);
                  setDeniedAudit({
                    companyId: actor.cid,
                    principalId: actor.pid,
                    operation: 'PublishCapability',
                    targetType: 'concurrent_probe',
                    targetId: actor.label,
                    reason: `Handler denied ${actor.label}`,
                    metadata: { label: actor.label, source: 'handler' },
                  });
                  throw new OpcError('FORBIDDEN', `Handler denied ${actor.label}`);
                },
              }),
            bus,
          ),
        ),
      );
      expect(busSettled.every((r) => r.status === 'rejected')).toBe(true);

      // 2. Concurrent HTTP 403 denials across 2 companies & 4 read-only operators via Fastify createOpcServer
      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        const httpActors = [
          { cid: companyA.companyId, pid: readOnlyA1.result.principalId, token: readOnlyA1.result.apiToken!, tag: 'http-a1' },
          { cid: companyA.companyId, pid: readOnlyA2.result.principalId, token: readOnlyA2.result.apiToken!, tag: 'http-a2' },
          { cid: companyB.companyId, pid: readOnlyB1.result.principalId, token: readOnlyB1.result.apiToken!, tag: 'http-b1' },
          { cid: companyB.companyId, pid: readOnlyB2.result.principalId, token: readOnlyB2.result.apiToken!, tag: 'http-b2' },
        ];

        const responses = await Promise.all(
          httpActors.map((actor) =>
            app.inject({
              method: 'POST',
              url: '/api/tasks',
              headers: { authorization: `Bearer ${actor.token}` },
              payload: {
                title: `Unauthorized ${actor.tag}`,
                steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
                idempotencyKey: `b541-a-${actor.tag}`,
              },
            }),
          ),
        );

        for (const res of responses) {
          expect(res.statusCode).toBe(403);
          expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }

        // Assert exact audit_log attribution for every actor across both tenants
        const allDenies = await queryDenyAudits(pool);
        expect(allDenies).toHaveLength(8);

        const deniesA = allDenies.filter((r) => r.company_id === companyA.companyId);
        const deniesB = allDenies.filter((r) => r.company_id === companyB.companyId);
        expect(deniesA).toHaveLength(4);
        expect(deniesB).toHaveLength(4);

        for (const actor of busBatch) {
          const rows = allDenies.filter(
            (r) =>
              r.company_id === actor.cid &&
              r.principal_id === actor.pid &&
              r.operation === 'PublishCapability',
          );
          expect(rows).toHaveLength(1);
          expect(rows[0]!.target_type).toBe('concurrent_probe');
          expect(rows[0]!.target_id).toBe(actor.label);
        }

        for (const actor of httpActors) {
          const rows = allDenies.filter(
            (r) =>
              r.company_id === actor.cid &&
              r.principal_id === actor.pid &&
              r.operation === 'CreateTask',
          );
          expect(rows).toHaveLength(1);
        }

        // Zero cross-tenant leakage (no Company A principal appears under Company B and vice versa)
        const companyAPrincipals = new Set<string>([
          companyA.founderPrincipalId,
          readOnlyA1.result.principalId,
          readOnlyA2.result.principalId,
        ]);
        const companyBPrincipals = new Set<string>([
          companyB.founderPrincipalId,
          readOnlyB1.result.principalId,
          readOnlyB2.result.principalId,
        ]);
        expect(deniesA.every((r) => r.principal_id !== null && companyAPrincipals.has(r.principal_id))).toBe(true);
        expect(deniesB.every((r) => r.principal_id !== null && companyBPrincipals.has(r.principal_id))).toBe(true);
      } finally {
        await app.close();
      }
    });
  });

  it('Test B (PG16): isolates nested executeWithDeniedAudit & nested bus.execute across 2 companies, rolls back outer business writes, and preserves outer staged entries on inner success', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Nested Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-b-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Nested Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-b-boot-b',
      });

      // B1/B2 on PG16: outer executeWithDeniedAudit(A) -> outer bus.execute(A) mutates opc.organization ->
      // inner bus.execute(B) throws FORBIDDEN. Outer business INSERT MUST roll back, strictly 1 DENY row for B, 0 for A!
      const rolledBackOrgId = randomUUID();
      const caughtNested = await executeWithDeniedAudit(
        async (setDeniedAudit) => {
          setDeniedAudit({
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'outer_a_must_not_hijack',
            reason: 'Outer A staged entry',
          });
          return await bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-b-outer-a',
            payload: { role: 'outer' },
            handler: async (tx) => {
              await tx.client.query(
                `INSERT INTO opc.organization (company_id, id, name, parent_org_id, status)
                 VALUES ($1, $2, $3, $4, 'ACTIVE')`,
                [companyA.companyId, rolledBackOrgId, 'Must Rollback Org', companyA.rootOrgId],
              );

              await bus.execute({
                command: 'PublishCapability',
                companyId: companyB.companyId,
                actorPrincipalId: companyB.founderPrincipalId,
                idempotencyKey: 'b541-b-inner-b',
                payload: { role: 'inner' },
                deniedAuditTarget: {
                  targetType: 'inner_beta_policy',
                  targetId: 'beta-deny-1',
                  metadata: { tenant: 'beta' },
                },
                handler: async () => {
                  throw new OpcError('FORBIDDEN', 'Inner Beta rejected');
                },
              });

              return { result: { ok: true } };
            },
          });
        },
        bus,
        () => ({
          companyId: companyA.companyId,
          principalId: companyA.founderPrincipalId,
          operation: 'PublishCapability',
          targetType: 'outer_on_caught_should_not_fire',
          reason: 'Should not fire',
        }),
      ).catch((e: unknown) => e);

      expect(caughtNested).toBeInstanceOf(OpcError);
      expect((caughtNested as OpcError).code).toBe('FORBIDDEN');

      // Verify outer business INSERT was rolled back on real PG16
      const orgCheck = await pool.query<{ readonly id: string }>(
        'SELECT id FROM opc.organization WHERE id = $1',
        [rolledBackOrgId],
      );
      expect(orgCheck.rows).toHaveLength(0);

      // Verify strictly 1 DENY row for Company B and 0 for Company A
      expect(await queryDenyAudits(pool, companyA.companyId)).toHaveLength(0);
      const bDenies = await queryDenyAudits(pool, companyB.companyId);
      expect(bDenies).toHaveLength(1);
      expect(bDenies[0]).toMatchObject({
        company_id: companyB.companyId,
        principal_id: companyB.founderPrincipalId,
        target_type: 'inner_beta_policy',
        target_id: 'beta-deny-1',
      });

      // B3 on PG16: outer setDeniedAudit(entryA) -> inner bus.execute(B) succeeds -> outer throws -> entryA preserved!
      const caughtPreserve = await executeWithDeniedAudit(
        async (setDeniedAudit) => {
          setDeniedAudit({
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'outer_preserved_pg',
            targetId: 'preserve-a-1',
            reason: 'Preserved across inner success on PG16',
            metadata: { preserved: true },
          });

          await bus.execute({
            command: 'QueryAuthorizedView',
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            payload: { view: 'ping' },
            handler: async () => ({ result: { pong: true } }),
          });

          throw new OpcError('IDEMPOTENCY_CONFLICT', 'Outer conflict after inner success');
        },
        bus,
      ).catch((e: unknown) => e);

      expect(caughtPreserve).toBeInstanceOf(OpcError);
      const aDeniesAfterPreserve = await queryDenyAudits(pool, companyA.companyId);
      expect(aDeniesAfterPreserve).toHaveLength(1);
      expect(aDeniesAfterPreserve[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'outer_preserved_pg',
        target_id: 'preserve-a-1',
        metadata_json: { preserved: true },
      });

      // B4 on PG16: inner bus.execute(B) throws non-audited IDEMPOTENCY_CONFLICT inside outer executeWithDeniedAudit(A)
      // whose onCaught audits IDEMPOTENCY_CONFLICT for A -> 0 misattributed rows to A!
      const caughtB4 = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async () =>
              await bus.execute({
                command: 'PublishCapability',
                companyId: companyB.companyId,
                actorPrincipalId: companyB.founderPrincipalId,
                idempotencyKey: 'b541-b4-inner-b',
                payload: {},
                handler: async () => {
                  throw new OpcError('IDEMPOTENCY_CONFLICT', 'Inner B conflict must not blame A');
                },
              }),
            bus,
          ),
        bus,
        (err) =>
          err instanceof OpcError && err.code === 'IDEMPOTENCY_CONFLICT'
            ? {
                companyId: companyA.companyId,
                principalId: companyA.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'misattributed_a',
                reason: err.message,
              }
            : null,
      ).catch((e: unknown) => e);

      expect(caughtB4).toBeInstanceOf(OpcError);
      expect((caughtB4 as OpcError).code).toBe('IDEMPOTENCY_CONFLICT');
      // Still only the 1 preserved row from B3 for Company A
      expect(await queryDenyAudits(pool, companyA.companyId)).toHaveLength(1);
    });
  });

  it('Test C (PG16 + HTTP): multi-layer FORBIDDEN & SEPARATION_OF_DUTIES_VIOLATION via Fastify HTTP + domain target preservation for updateProviderAccountVersionTag & enqueueAttentionItem', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'MultiLayer Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-c-boot',
      });

      const readOnlyUser = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b541-c-ro',
        kind: 'human',
        name: 'ReadOnly Operator',
        permissions: ['view.query'],
        issueApiToken: true,
      });

      const workerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b541-c-agent',
        kind: 'agent',
        name: 'Self-Verify Worker',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'step.claim',
          'step.result.submit',
          'step.verify',
          'org.request.route',
          'capability.publish',
          'view.query',
        ],
        issueApiToken: true,
      });

      // Set up a task + step in VERIFYING state produced by workerAgent for SoD HTTP test
      const created = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b541-c-task',
        title: 'SoD HTTP Verification Task',
        steps: [{ stepKey: 's1', title: 'Produce Output', executionTier: 'T1' }],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskId(created.result.taskId),
        targetStatus: 'READY',
        expectedVersion: created.result.version,
        idempotencyKey: 'b541-c-ready',
      });
      const targetStepId = stepId(created.result.steps[0]!.stepId);
      const claimed = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        stepId: targetStepId,
        idempotencyKey: 'b541-c-claim',
      });
      const artifact = await registerArtifact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        taskId: taskId(created.result.taskId),
        stepId: targetStepId,
        runId: claimed.result.runId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        logicalId: 'sod-deliverable',
        contentHash: sha256Hex('sod-deliverable-bytes'),
        storageRef: 'artifacts/sod-deliverable.txt',
        byteLength: 21,
        mediaType: 'text/plain',
        idempotencyKey: 'b541-c-art',
      });
      await submitStepOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        stepId: targetStepId,
        runId: claimed.result.runId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        kind: 'submit_result',
        output: { summary: 'Produced by worker' },
        artifactId: artifact.result.artifactId,
        idempotencyKey: 'b541-c-submit',
      });

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        // 1. Fastify HTTP FORBIDDEN -> 403 + strictly 1 DENY row
        const forbiddenRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${readOnlyUser.result.apiToken!}` },
          payload: {
            title: 'Denied Task',
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'b541-c-http-forbidden',
          },
        });
        expect(forbiddenRes.statusCode).toBe(403);
        const forbiddenBody = forbiddenRes.json() as { error: { code: string; message: string } };
        expect(forbiddenBody.error.code).toBe('FORBIDDEN');
        expect(forbiddenBody.error.message.length).toBeGreaterThan(0);

        const forbiddenAudits = await queryDenyAudits(
          pool,
          seeded.companyId,
          readOnlyUser.result.principalId,
        );
        expect(forbiddenAudits).toHaveLength(1);
        expect(forbiddenAudits[0]!.operation).toBe('CreateTask');

        // 2. Fastify HTTP SEPARATION_OF_DUTIES_VIOLATION -> 403 + strictly 1 DENY row
        const sodRes = await app.inject({
          method: 'POST',
          url: `/api/steps/${targetStepId}/verify`,
          headers: { authorization: `Bearer ${workerAgent.result.apiToken!}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'ev://self-verify-attempt',
            idempotencyKey: 'b541-c-http-sod',
          },
        });
        expect(sodRes.statusCode).toBe(403);
        const sodBody = sodRes.json() as { error: { code: string; message: string } };
        expect(sodBody.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
        expect(sodBody.error.message.length).toBeGreaterThan(0);

        const sodAudits = (
          await queryDenyAudits(pool, seeded.companyId, workerAgent.result.principalId)
        ).filter((r) => r.operation === 'VerifyStep');
        expect(sodAudits).toHaveLength(1);
      } finally {
        await app.close();
      }

      // 3. Verify quota-queue.ts fix: updateProviderAccountVersionTag preserves domain provider_account target (strictly 1 DENY row)
      const prov = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b541-c-reg-prov',
        providerName: 'openai',
        accountFingerprint: 'fp-b541-c-provider',
        credentialRef: 'env:OPENAI_B541_C_KEY',
      });
      const agentProvErr = await updateProviderAccountVersionTag(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        idempotencyKey: 'b541-c-agent-ver-tag',
        providerAccountId: prov.result.providerAccountId,
        providerVersionTag: 'v2-unauthorized',
      }).catch((e: unknown) => e);
      expect(agentProvErr).toBeInstanceOf(OpcError);
      expect((agentProvErr as OpcError).code).toBe('FORBIDDEN');

      const provDenies = (
        await queryDenyAudits(pool, seeded.companyId, workerAgent.result.principalId)
      ).filter((r) => r.operation === 'PublishCapability');
      expect(provDenies).toHaveLength(1);
      expect(provDenies[0]!.target_type).toBe('provider_account');
      expect(provDenies[0]!.target_id).toBe(prov.result.providerAccountId);

      // 4. Verify proactive-and-attention.ts Defect C-2 fix: enqueueAttentionItem dedup conflict preserves existing.id + diff metadata
      const firstAttention = await enqueueAttentionItem(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b541-c-att-1',
        recipientPrincipalId: seeded.founderPrincipalId,
        category: 'approval',
        priority: 'P1',
        dedupKey: 'b541-c-dedup-key',
        title: 'Initial Attention Item',
        params: { amount: 100 },
      });
      const conflictErr = await enqueueAttentionItem(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b541-c-att-2-conflict',
        recipientPrincipalId: seeded.founderPrincipalId,
        category: 'approval',
        priority: 'P1',
        dedupKey: 'b541-c-dedup-key',
        title: 'Initial Attention Item',
        params: { amount: 999 },
      }).catch((e: unknown) => e);
      expect(conflictErr).toBeInstanceOf(OpcError);
      expect((conflictErr as OpcError).code).toBe('IDEMPOTENCY_CONFLICT');

      const attDenies = (
        await queryDenyAudits(pool, seeded.companyId, seeded.founderPrincipalId)
      ).filter((r) => r.target_type === 'attention_item');
      expect(attDenies).toHaveLength(1);
      expect(attDenies[0]!.target_id).toBe(firstAttention.result.item.itemId);
      expect(attDenies[0]!.metadata_json).toHaveProperty('expectedParamsHash');
      expect(attDenies[0]!.metadata_json).toHaveProperty('actualParamsHash');
      expect(attDenies[0]!.metadata_json['expectedParamsHash']).not.toBe(
        attDenies[0]!.metadata_json['actualParamsHash'],
      );
    });
  });

  it('Test D (PG16 + HTTP): rolls back business writes, throws DeniedAuditPersistenceError, and returns fail-closed HTTP 500 INTERNAL_ERROR without leaking SQL when DENY audit INSERT fails', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const setupBus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'FailClosed PG Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-d-boot',
      });
      const readOnlyUser = await createPrincipal(setupBus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b541-d-ro',
        kind: 'human',
        name: 'FailClosed ReadOnly',
        permissions: ['view.query'],
        issueApiToken: true,
      });

      const injectedDbErr = Object.assign(
        new Error('FATAL: INSERT INTO opc.audit_log failed (internal_sql_secret_marker_99)'),
        { code: '42P01' },
      );
      const failingPool = createAuditInsertFaultPool(pool, (_sql, params) =>
        params?.[7] === 'DENY' ? injectedDbErr : null,
      );

      const failureContexts: DeniedAuditFailureContext[] = [];
      const failingBus = new CommandBus(failingPool, {
        onDeniedAuditFailure: (ctx) => {
          failureContexts.push(ctx);
        },
      });

      // 1. Direct CommandBus: handler performs real INSERT INTO opc.organization + UPDATE opc.company then throws FORBIDDEN
      const rolledBackOrgId = randomUUID();
      const origForbidden = new OpcError('FORBIDDEN', 'Handler rejected mutation on PG16');
      const outerOnCaught = vi.fn(() => ({
        companyId: seeded.companyId,
        principalId: seeded.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'outer_must_not_run',
        reason: 'Must not run',
      }));

      const caughtBusErr = await executeWithDeniedAudit(
        async (setDeniedAudit) =>
          await failingBus.execute({
            command: 'PublishCapability',
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'b541-d-bus-fail',
            payload: { orgId: rolledBackOrgId },
            handler: async (tx) => {
              await tx.client.query(
                `INSERT INTO opc.organization (company_id, id, name, parent_org_id, status)
                 VALUES ($1, $2, $3, $4, 'ACTIVE')`,
                [seeded.companyId, rolledBackOrgId, 'Ghost Org Must Rollback', seeded.rootOrgId],
              );
              await tx.client.query(
                `UPDATE opc.company SET name = 'CORRUPTED_NAME' WHERE id = $1`,
                [seeded.companyId],
              );
              setDeniedAudit({
                companyId: seeded.companyId,
                principalId: seeded.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'organization',
                targetId: rolledBackOrgId,
                reason: origForbidden.message,
              });
              throw origForbidden;
            },
          }),
        failingBus,
        outerOnCaught,
      ).catch((e: unknown) => e);

      // Assert (1): Both real PG16 mutations were ROLLED BACK
      const orgRows = await pool.query<{ readonly id: string }>(
        'SELECT id FROM opc.organization WHERE id = $1',
        [rolledBackOrgId],
      );
      expect(orgRows.rows).toHaveLength(0);
      const companyRow = await pool.query<{ readonly name: string }>(
        'SELECT name FROM opc.company WHERE id = $1',
        [seeded.companyId],
      );
      expect(companyRow.rows[0]!.name).toBe('FailClosed PG Corp');

      // Assert (2): DeniedAuditPersistenceError thrown with originalError preserved, onDeniedAuditFailure called once, wasDeniedAuditRecorded === false
      expect(caughtBusErr).toBeInstanceOf(DeniedAuditPersistenceError);
      expect(caughtBusErr).not.toBeInstanceOf(OpcError);
      const persistErr = caughtBusErr as DeniedAuditPersistenceError;
      expect(persistErr.originalError).toBe(origForbidden);
      expect(persistErr.auditError).toBe(injectedDbErr);
      expect(persistErr.cause).toBe(injectedDbErr);
      expect(persistErr.message).not.toContain('internal_sql_secret_marker_99');
      expect(persistErr.message).not.toContain('INSERT INTO');
      expect(wasDeniedAuditRecorded(origForbidden)).toBe(false);
      expect(failureContexts).toHaveLength(1);
      expect(outerOnCaught).not.toHaveBeenCalled();

      // Assert (3): Fastify HTTP returns fail-closed 500 INTERNAL_ERROR (never 200, never 400, no raw SQL leaked)
      const app = createOpcServer({ pool: failingPool, bus: failingBus });
      await app.ready();
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${readOnlyUser.result.apiToken!}` },
          payload: {
            title: 'HTTP Fail-Closed Audit Test',
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'b541-d-http-fail',
          },
        });
        expect(res.statusCode).toBe(500);
        expect(res.json()).toEqual({
          error: {
            code: 'INTERNAL_ERROR',
            message: 'Internal server error',
          },
        });
        expect(res.body).not.toContain('internal_sql_secret_marker_99');
        expect(res.body).not.toContain('opc.audit_log');
        expect(res.body).not.toContain('INSERT INTO');
        expect(failureContexts).toHaveLength(2);
      } finally {
        await app.close();
      }
    });
  });

  it('Test E (PG16): deduplicates rethrown Error across nested bus.execute + executeWithDeniedAudit to strictly 1 row and ignores post-settlement detached promises', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Dedup Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-e-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Dedup Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-e-boot-b',
      });

      // E1a (PG16): Same Error object rethrown across nested bus.execute (Company A outer -> Company B inner)
      // + nested executeWithDeniedAudit -> strictly 1 audit_log row total (for Company B, 0 for Company A)
      const sharedErrNested = new OpcError('FORBIDDEN', 'Rethrown PG16 nested shared error');
      const caughtSharedNested = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async () =>
              await bus.execute({
                command: 'PublishCapability',
                companyId: companyA.companyId,
                actorPrincipalId: companyA.founderPrincipalId,
                idempotencyKey: 'b541-e-outer',
                payload: { layer: 'outer' },
                handler: async () =>
                  await bus.execute({
                    command: 'PublishCapability',
                    companyId: companyB.companyId,
                    actorPrincipalId: companyB.founderPrincipalId,
                    idempotencyKey: 'b541-e-inner',
                    payload: { layer: 'inner' },
                    deniedAuditTarget: {
                      targetType: 'dedup_pg_nested_target',
                      targetId: 'dedup-nested-1',
                    },
                    handler: async () => {
                      throw sharedErrNested;
                    },
                  }),
              }),
            bus,
            () => ({
              companyId: companyA.companyId,
              principalId: companyA.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'dup_inner_fallback',
              reason: 'dup',
            }),
          ),
        bus,
        () => ({
          companyId: companyA.companyId,
          principalId: companyA.founderPrincipalId,
          operation: 'PublishCapability',
          targetType: 'dup_outer_fallback',
          reason: 'dup',
        }),
      ).catch((e: unknown) => e);

      expect(caughtSharedNested).toBe(sharedErrNested);
      expect(wasDeniedAuditRecorded(sharedErrNested)).toBe(true);
      expect(await queryDenyAudits(pool, companyA.companyId)).toHaveLength(0);
      const bDeniesAfterNested = await queryDenyAudits(pool, companyB.companyId);
      expect(bDeniesAfterNested).toHaveLength(1);
      expect(bDeniesAfterNested[0]).toMatchObject({
        target_type: 'dedup_pg_nested_target',
        target_id: 'dedup-nested-1',
      });

      // E1b (PG16): Same Error object rethrown across sequential bus.execute + nested executeWithDeniedAudit
      // within the SAME Company A -> strictly 1 audit_log row for Company A with rich staged target preserved
      const sharedErrSameTenant = new OpcError('FORBIDDEN', 'Rethrown PG16 same-tenant error');
      const caughtSharedSame = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async (setDeniedAudit) => {
              let firstErr: unknown;
              try {
                await bus.execute({
                  command: 'PublishCapability',
                  companyId: companyA.companyId,
                  actorPrincipalId: companyA.founderPrincipalId,
                  idempotencyKey: 'b541-e-same-1',
                  payload: { pass: 1 },
                  handler: async () => {
                    setDeniedAudit({
                      companyId: companyA.companyId,
                      principalId: companyA.founderPrincipalId,
                      operation: 'PublishCapability',
                      targetType: 'dedup_pg_target',
                      targetId: 'dedup-1',
                      reason: sharedErrSameTenant.message,
                    });
                    throw sharedErrSameTenant;
                  },
                });
              } catch (err) {
                firstErr = err;
              }
              return await bus.execute({
                command: 'PublishCapability',
                companyId: companyA.companyId,
                actorPrincipalId: companyA.founderPrincipalId,
                idempotencyKey: 'b541-e-same-2',
                payload: { pass: 2 },
                handler: async () => {
                  throw firstErr;
                },
              });
            },
            bus,
            () => ({
              companyId: companyA.companyId,
              principalId: companyA.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'dup_same_inner_fallback',
              reason: 'dup',
            }),
          ),
        bus,
        () => ({
          companyId: companyA.companyId,
          principalId: companyA.founderPrincipalId,
          operation: 'PublishCapability',
          targetType: 'dup_same_outer_fallback',
          reason: 'dup',
        }),
      ).catch((e: unknown) => e);

      expect(caughtSharedSame).toBe(sharedErrSameTenant);
      expect(wasDeniedAuditRecorded(sharedErrSameTenant)).toBe(true);
      const aDenies = await queryDenyAudits(pool, companyA.companyId);
      expect(aDenies).toHaveLength(1);
      expect(aDenies[0]).toMatchObject({
        target_type: 'dedup_pg_target',
        target_id: 'dedup-1',
      });

      // E2 (PG16): Detached promise firing AFTER executeWithDeniedAudit settled -> disposed slot ignored, 0 cross-attribution
      let releaseDetached!: () => void;
      const gate = new Promise<void>((resolvePromise) => {
        releaseDetached = resolvePromise;
      });
      let detachedPromise!: Promise<unknown>;
      const outerOnCaughtDetached = vi.fn(
        (): DeniedAuditEntry => ({
          companyId: companyA.companyId,
          principalId: companyA.founderPrincipalId,
          operation: 'PublishCapability',
          targetType: 'stale_outer_a_leak',
          reason: 'Must never be called',
        }),
      );

      await executeWithDeniedAudit(
        async (setDeniedAudit) => {
          detachedPromise = (async () => {
            await gate;
            setDeniedAudit({
              companyId: companyA.companyId,
              principalId: companyA.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'late_write_to_disposed_slot',
              reason: 'Must be ignored',
            });
            return await bus
              .execute({
                command: 'PublishCapability',
                companyId: companyB.companyId,
                actorPrincipalId: companyB.founderPrincipalId,
                idempotencyKey: 'b541-e-detached-b',
                payload: {},
                deniedAuditTarget: {
                  targetType: 'detached_pg_beta',
                  targetId: 'beta-detached-1',
                },
                handler: async () => {
                  throw new OpcError('FORBIDDEN', 'Detached Beta denied on PG16');
                },
              })
              .catch((e: unknown) => e);
          })();

          return await bus.execute({
            command: 'QueryAuthorizedView',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            payload: { view: 'main_a_ok' },
            handler: async () => ({ result: { ok: true } }),
          });
        },
        bus,
        outerOnCaughtDetached,
      );

      releaseDetached();
      const detachedErr = await detachedPromise;
      expect(detachedErr).toBeInstanceOf(OpcError);
      expect(outerOnCaughtDetached).not.toHaveBeenCalled();

      // Company A still has ONLY the 1 row from E1b (0 rows from detached promise)
      expect(await queryDenyAudits(pool, companyA.companyId)).toHaveLength(1);
      // Company B has 2 rows total: 1 from E1a + 1 from detached promise with its own target
      const bDenies = await queryDenyAudits(pool, companyB.companyId);
      expect(bDenies).toHaveLength(2);
      const detachedRow = bDenies.find((r) => r.target_type === 'detached_pg_beta');
      expect(detachedRow).toMatchObject({
        company_id: companyB.companyId,
        principal_id: companyB.founderPrincipalId,
        target_type: 'detached_pg_beta',
        target_id: 'beta-detached-1',
      });
    });
  });

  it('Test F (PG16): persists distinct DENY rows for same primitive "FORBIDDEN" inside one executeWithDeniedAudit and preserves staged target across sibling rejection', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Primitive Audit Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-f-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Primitive Audit Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-f-boot-b',
      });

      // F1 (PG16): Two distinct commands inside one live executeWithDeniedAudit throwing the exact same
      // primitive "FORBIDDEN" (first caught & handled, second propagating) -> exact 2 rows in opc.audit_log.
      let onCaughtSeq = 0;
      const caughtPrimitive = await executeWithDeniedAudit(
        async () => {
          try {
            await bus.execute({
              command: 'PublishCapability',
              companyId: companyA.companyId,
              actorPrincipalId: companyA.founderPrincipalId,
              idempotencyKey: 'b541-f-seq-1',
              payload: { seq: 1 },
              handler: async () => {
                throw 'FORBIDDEN';
              },
            });
          } catch (err) {
            expect(err).toBe('FORBIDDEN');
          }

          return await bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-f-seq-2',
            payload: { seq: 2 },
            handler: async () => {
              throw 'FORBIDDEN';
            },
          });
        },
        bus,
        (error) => {
          if (error !== 'FORBIDDEN') {
            return null;
          }
          onCaughtSeq += 1;
          return {
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'pg_primitive_forbidden',
            targetId: `pg-seq-${onCaughtSeq}`,
            reason: `PG16 sequential primitive denial ${onCaughtSeq}`,
            metadata: { seq: onCaughtSeq },
          };
        },
      ).catch((err: unknown) => err);

      expect(caughtPrimitive).toBe('FORBIDDEN');
      const seqDenies = await queryDenyAudits(pool, companyA.companyId);
      expect(seqDenies).toHaveLength(2);
      expect(seqDenies.map((r) => r.target_id)).toEqual(['pg-seq-1', 'pg-seq-2']);

      // F2 (PG16): Promise.all([bus.execute(A), bus.execute(B)]) where B rejects and settles executeWithDeniedAudit
      // BEFORE A is released -> A still commits its staged targetId 'only-for-a' in opc.audit_log.
      let markAEntered!: () => void;
      const aEntered = new Promise<void>((resolvePromise) => {
        markAEntered = resolvePromise;
      });
      let releaseA!: () => void;
      const aRelease = new Promise<void>((resolvePromise) => {
        releaseA = resolvePromise;
      });
      let markWrapperSettled!: () => void;
      const wrapperSettled = new Promise<void>((resolvePromise) => {
        markWrapperSettled = resolvePromise;
      });
      let execASettled!: Promise<void>;

      const siblingErr = await executeWithDeniedAudit(
        async (setDeniedAudit) => {
          setDeniedAudit({
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'pg_shared_slot_a',
            targetId: 'only-for-a',
            reason: 'PG16 staged target for A',
            metadata: { owner: 'A' },
          });

          const execA = bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-f-sibling-a',
            payload: { who: 'A' },
            handler: async () => {
              markAEntered();
              await aRelease;
              throw new OpcError('FORBIDDEN', 'Sibling A denied after wrapper settled');
            },
          });
          execASettled = execA.then(
            () => undefined,
            () => undefined,
          );

          const execB = bus.execute({
            command: 'PublishCapability',
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            idempotencyKey: 'b541-f-sibling-b',
            payload: { who: 'B' },
            deniedAuditTarget: {
              targetType: 'pg_domain_b',
              targetId: 'only-for-b',
              metadata: { owner: 'B' },
            },
            handler: async () => {
              await aEntered;
              throw new OpcError('FORBIDDEN', 'Sibling B denied first');
            },
          });

          const [resA] = await Promise.all([execA, execB]);
          return resA;
        },
        bus,
      )
        .catch((err: unknown) => err)
        .finally(() => {
          markWrapperSettled();
        });

      await wrapperSettled;
      expect(siblingErr).toBeInstanceOf(OpcError);

      releaseA();
      await execASettled;

      const aSiblingDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_shared_slot_a',
      );
      expect(aSiblingDenies).toHaveLength(1);
      expect(aSiblingDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_shared_slot_a',
        target_id: 'only-for-a',
        metadata_json: { owner: 'A' },
      });

      const bSiblingDenies = await queryDenyAudits(pool, companyB.companyId);
      expect(bSiblingDenies).toHaveLength(1);
      expect(bSiblingDenies[0]).toMatchObject({
        company_id: companyB.companyId,
        principal_id: companyB.founderPrincipalId,
        target_type: 'pg_domain_b',
        target_id: 'only-for-b',
        metadata_json: { owner: 'B' },
      });
    });
  });

  it('Test G (PG16): isolates overlapping same-principal Promise.all commands sharing one executeWithDeniedAudit (Round-2 F-001)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'SamePrincipal Overlap PG',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-g-boot-a',
      });

      // G1 (PG16): Same principal sharing one executeWithDeniedAudit:
      // wrapper stages targetA -> starts Command A (pauses inside tx holding company_guard lock) ->
      // wrapper stages targetB -> starts Command B (synchronously captures targetB, queues on lock) ->
      // release A & B to fail with FORBIDDEN -> BOTH committed rows exist with exact distinct targetId & metadata.
      let markAEntered!: () => void;
      const aEntered = new Promise<void>((resolvePromise) => {
        markAEntered = resolvePromise;
      });
      let releaseA!: () => void;
      const aRelease = new Promise<void>((resolvePromise) => {
        releaseA = resolvePromise;
      });
      let markBLaunched!: () => void;
      const bLaunched = new Promise<void>((resolvePromise) => {
        markBLaunched = resolvePromise;
      });
      let markBEntered!: () => void;
      const bEntered = new Promise<void>((resolvePromise) => {
        markBEntered = resolvePromise;
      });
      let releaseB!: () => void;
      const bRelease = new Promise<void>((resolvePromise) => {
        releaseB = resolvePromise;
      });

      let execASettled!: Promise<void>;
      let execBSettled!: Promise<void>;

      const g1Wrapper = executeWithDeniedAudit(
        async (setDeniedAudit) => {
          setDeniedAudit({
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'pg_same_principal_wrapper',
            targetId: 'pg-targetA',
            reason: 'PG16 wrapper staged targetA',
            metadata: { branch: 'A', origin: 'wrapper_pre' },
          });
          const execA = bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-g1-a',
            payload: { branch: 'A' },
            handler: async () => {
              markAEntered();
              await aRelease;
              throw new OpcError('FORBIDDEN', 'PG16 Command A denied');
            },
          });
          execASettled = execA.then(
            () => undefined,
            () => undefined,
          );

          await aEntered;

          setDeniedAudit({
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'pg_same_principal_wrapper',
            targetId: 'pg-targetB',
            reason: 'PG16 wrapper staged targetB',
            metadata: { branch: 'B', origin: 'wrapper_pre' },
          });
          const execB = bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-g1-b',
            payload: { branch: 'B' },
            handler: async () => {
              markBEntered();
              await bRelease;
              throw new OpcError('FORBIDDEN', 'PG16 Command B denied');
            },
          });
          execBSettled = execB.then(
            () => undefined,
            () => undefined,
          );
          markBLaunched();

          const [resA] = await Promise.all([execA, execB]);
          return resA;
        },
        bus,
        () => ({
          companyId: companyA.companyId,
          principalId: companyA.founderPrincipalId,
          operation: 'PublishCapability',
          targetType: 'pg_g1_outer_fallback_must_not_run',
          reason: 'Must not run',
        }),
      ).catch((err: unknown) => err);

      await bLaunched;
      releaseA();
      const caughtG1 = await g1Wrapper;
      expect(caughtG1).toBeInstanceOf(OpcError);

      await bEntered;
      releaseB();
      await Promise.all([execASettled, execBSettled]);

      const g1Rows = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_same_principal_wrapper',
      );
      expect(g1Rows).toHaveLength(2);
      expect(g1Rows.find((r) => r.target_id === 'pg-targetA')).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_same_principal_wrapper',
        target_id: 'pg-targetA',
        reason: 'PG16 wrapper staged targetA',
        metadata_json: { branch: 'A', origin: 'wrapper_pre' },
      });
      expect(g1Rows.find((r) => r.target_id === 'pg-targetB')).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_same_principal_wrapper',
        target_id: 'pg-targetB',
        reason: 'PG16 wrapper staged targetB',
        metadata_json: { branch: 'B', origin: 'wrapper_pre' },
      });

      // G2 (PG16): Both overlapping same-principal commands call setDeniedAudit(...) INSIDE their own
      // handlers sharing one executeWithDeniedAudit -> exact distinct targetId & metadata (even when
      // Command A settles Promise.all & disposes slot before Command B enters its handler).
      let markA2Staged!: () => void;
      const a2Staged = new Promise<void>((resolvePromise) => {
        markA2Staged = resolvePromise;
      });
      let releaseA2!: () => void;
      const a2Release = new Promise<void>((resolvePromise) => {
        releaseA2 = resolvePromise;
      });
      let markB2Launched!: () => void;
      const b2Launched = new Promise<void>((resolvePromise) => {
        markB2Launched = resolvePromise;
      });
      let markB2Staged!: () => void;
      const b2Staged = new Promise<void>((resolvePromise) => {
        markB2Staged = resolvePromise;
      });
      let releaseB2!: () => void;
      const b2Release = new Promise<void>((resolvePromise) => {
        releaseB2 = resolvePromise;
      });

      let execG2ASettled!: Promise<void>;
      let execG2BSettled!: Promise<void>;

      const g2Wrapper = executeWithDeniedAudit(
        async (setDeniedAudit) => {
          const execA = bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-g2-a',
            payload: { branch: 'handler-A' },
            handler: async () => {
              setDeniedAudit({
                companyId: companyA.companyId,
                principalId: companyA.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'pg_same_principal_in_handler',
                targetId: 'pg-handler-A',
                reason: 'PG16 in-handler staged A',
                metadata: { handlerBranch: 'A', marker: 'first' },
              });
              markA2Staged();
              await a2Release;
              throw new OpcError('FORBIDDEN', 'PG16 in-handler A denied');
            },
          });
          execG2ASettled = execA.then(
            () => undefined,
            () => undefined,
          );

          await a2Staged;

          const execB = bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-g2-b',
            payload: { branch: 'handler-B' },
            handler: async () => {
              setDeniedAudit({
                companyId: companyA.companyId,
                principalId: companyA.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'pg_same_principal_in_handler',
                targetId: 'pg-handler-B',
                reason: 'PG16 in-handler staged B',
                metadata: { handlerBranch: 'B', marker: 'second' },
              });
              markB2Staged();
              await b2Release;
              throw new OpcError('FORBIDDEN', 'PG16 in-handler B denied');
            },
          });
          execG2BSettled = execB.then(
            () => undefined,
            () => undefined,
          );
          markB2Launched();

          const [resA] = await Promise.all([execA, execB]);
          return resA;
        },
        bus,
      ).catch((err: unknown) => err);

      await b2Launched;
      releaseA2();
      const caughtG2 = await g2Wrapper;
      expect(caughtG2).toBeInstanceOf(OpcError);

      await b2Staged;
      releaseB2();
      await Promise.all([execG2ASettled, execG2BSettled]);

      const g2Rows = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_same_principal_in_handler',
      );
      expect(g2Rows).toHaveLength(2);
      expect(g2Rows.find((r) => r.target_id === 'pg-handler-A')).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_same_principal_in_handler',
        target_id: 'pg-handler-A',
        reason: 'PG16 in-handler staged A',
        metadata_json: { handlerBranch: 'A', marker: 'first' },
      });
      expect(g2Rows.find((r) => r.target_id === 'pg-handler-B')).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_same_principal_in_handler',
        target_id: 'pg-handler-B',
        reason: 'PG16 in-handler staged B',
        metadata_json: { handlerBranch: 'B', marker: 'second' },
      });

      // G4 (PG16, F-002): Single wrapper setDeniedAudit(entryA) followed by two overlapping
      // same-principal launches A & B that both deny -> A exclusively claims entryA, B gets its own deniedAuditTarget.
      let markG4AEntered!: () => void;
      const g4AEntered = new Promise<void>((resolvePromise) => {
        markG4AEntered = resolvePromise;
      });
      let releaseG4A!: () => void;
      const g4ARelease = new Promise<void>((resolvePromise) => {
        releaseG4A = resolvePromise;
      });
      let markG4BLaunched!: () => void;
      const g4BLaunched = new Promise<void>((resolvePromise) => {
        markG4BLaunched = resolvePromise;
      });
      let markG4BEntered!: () => void;
      const g4BEntered = new Promise<void>((resolvePromise) => {
        markG4BEntered = resolvePromise;
      });
      let releaseG4B!: () => void;
      const g4BRelease = new Promise<void>((resolvePromise) => {
        releaseG4B = resolvePromise;
      });

      let execG4ASettled!: Promise<void>;
      let execG4BSettled!: Promise<void>;

      const g4Wrapper = executeWithDeniedAudit(
        async (setDeniedAudit) => {
          setDeniedAudit({
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'pg_g4_pre_staged',
            targetId: 'pg-g4-only-for-a',
            reason: 'PG16 single pre-staged entry exclusively for A',
            metadata: { owner: 'A', pre: true },
          });

          const execA = bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-g4-a',
            payload: { branch: 'G4-A' },
            deniedAuditTarget: {
              targetType: 'pg_g4_fallback_a',
              targetId: 'pg-g4-fallback-a',
            },
            handler: async () => {
              markG4AEntered();
              await g4ARelease;
              throw new OpcError('FORBIDDEN', 'PG16 G4 A denied');
            },
          });
          execG4ASettled = execA.then(
            () => undefined,
            () => undefined,
          );

          await g4AEntered;

          // No second setDeniedAudit: B synchronously observes empty slot and keeps its own deniedAuditTarget.
          const execB = bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-g4-b',
            payload: { branch: 'G4-B' },
            deniedAuditTarget: {
              targetType: 'pg_g4_cmd_b_target',
              targetId: 'pg-g4-b-own',
              metadata: { owner: 'B' },
            },
            handler: async () => {
              markG4BEntered();
              await g4BRelease;
              throw new OpcError('FORBIDDEN', 'PG16 G4 B denied');
            },
          });
          execG4BSettled = execB.then(
            () => undefined,
            () => undefined,
          );
          markG4BLaunched();

          const [resA] = await Promise.all([execA, execB]);
          return resA;
        },
        bus,
      ).catch((err: unknown) => err);

      await g4BLaunched;
      releaseG4A();
      const caughtG4 = await g4Wrapper;
      expect(caughtG4).toBeInstanceOf(OpcError);

      await g4BEntered;
      releaseG4B();
      await Promise.all([execG4ASettled, execG4BSettled]);

      const g4ARows = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_g4_pre_staged',
      );
      const g4BRows = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_g4_cmd_b_target',
      );
      expect(g4ARows).toHaveLength(1);
      expect(g4ARows[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_g4_pre_staged',
        target_id: 'pg-g4-only-for-a',
        metadata_json: { owner: 'A', pre: true },
      });
      expect(g4BRows).toHaveLength(1);
      expect(g4BRows[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_g4_cmd_b_target',
        target_id: 'pg-g4-b-own',
        metadata_json: { owner: 'B' },
      });

      // G5 (PG16, F-002): Wrapper stages entryA -> launches A -> stages entryB -> launches B (claims entryB,
      // leaving slot.entry === null with stageVersion=2) -> A succeeds -> wrapper throws non-audited error ->
      // stale entryA is NOT resurrected and 0 rows are written for entryA.
      let markG5AEntered!: () => void;
      const g5AEntered = new Promise<void>((resolvePromise) => {
        markG5AEntered = resolvePromise;
      });
      let releaseG5A!: () => void;
      const g5ARelease = new Promise<void>((resolvePromise) => {
        releaseG5A = resolvePromise;
      });
      let markG5BEntered!: () => void;
      const g5BEntered = new Promise<void>((resolvePromise) => {
        markG5BEntered = resolvePromise;
      });
      let releaseG5B!: () => void;
      const g5BRelease = new Promise<void>((resolvePromise) => {
        releaseG5B = resolvePromise;
      });
      let execG5BSettled!: Promise<void>;

      const g5Wrapper = executeWithDeniedAudit(
        async (setDeniedAudit) => {
          setDeniedAudit({
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'pg_g5_stale_stage',
            targetId: 'pg-g5-stale-a',
            reason: 'PG16 stale entryA must never be resurrected',
            metadata: { stale: true },
          });
          const execA = bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-g5-a',
            payload: { branch: 'G5-A' },
            handler: async () => {
              markG5AEntered();
              await g5ARelease;
              return { result: { ok: 'A' } };
            },
          });

          await g5AEntered;

          setDeniedAudit({
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'pg_g5_newer_stage',
            targetId: 'pg-g5-entry-b',
            reason: 'PG16 newer entryB claimed by B',
            metadata: { newer: true },
          });
          const execB = bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-g5-b',
            payload: { branch: 'G5-B' },
            handler: async () => {
              markG5BEntered();
              await g5BRelease;
              return { result: { ok: 'B' } };
            },
          });
          execG5BSettled = execB.then(
            () => undefined,
            () => undefined,
          );

          // B has synchronously claimed entryB (slot.entry === null, stageVersion = 2) and is queued on
          // company_guard; release A so A succeeds while slot.entry === null and stageVersion !== 1.
          releaseG5A();
          await execA;

          throw new OpcError('IDEMPOTENCY_CONFLICT', 'PG16 G5 wrapper aborted after A succeeded');
        },
        bus,
      ).catch((err: unknown) => err);

      const caughtG5 = await g5Wrapper;
      expect(caughtG5).toBeInstanceOf(OpcError);
      expect((caughtG5 as OpcError).code).toBe('IDEMPOTENCY_CONFLICT');

      await g5BEntered;
      releaseG5B();
      await execG5BSettled;

      const allGDenies = await queryDenyAudits(pool, companyA.companyId);
      expect(allGDenies.filter((r) => r.target_type === 'pg_g5_stale_stage')).toHaveLength(0);
      expect(allGDenies.filter((r) => r.target_type === 'pg_g5_newer_stage')).toHaveLength(0);

      // Exact total across G1 (2) + G2 (2) + G4 (2) + G5 (0) = 6 rows
      expect(allGDenies).toHaveLength(6);
    });
  });

  it('Test H (PG16): records explicitly staged outer & wrapper-level denials after caught primitive while deduplicating unchanged rethrow (Round-2/3 F-002)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Nested Primitive Outer Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-h-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Nested Primitive Inner Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-h-boot-b',
      });

      // H1 (PG16): Unchanged nested primitive rethrow produces strictly 1 row (inner only, 0 outer).
      const outerFallbackH1 = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h1_outer_fallback_must_not_run',
        reason: 'Must not duplicate',
      }));
      const caughtH1 = await executeWithDeniedAudit(
        async () =>
          await bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-h1-outer',
            payload: { case: 'H1-outer' },
            handler: async () =>
              await bus.execute({
                command: 'PublishCapability',
                companyId: companyB.companyId,
                actorPrincipalId: companyB.founderPrincipalId,
                idempotencyKey: 'b541-h1-inner',
                payload: { case: 'H1-inner' },
                handler: async (innerTx) => {
                  innerTx.recordPostRollbackDeniedAudit?.({
                    companyId: companyB.companyId,
                    principalId: companyB.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: 'pg_h1_inner_target',
                    targetId: 'pg-inner-h1',
                    reason: 'PG16 inner primitive denial H1',
                    metadata: { layer: 'inner' },
                  });
                  throw 'FORBIDDEN';
                },
              }),
          }),
        bus,
        outerFallbackH1,
      ).catch((err: unknown) => err);

      expect(caughtH1).toBe('FORBIDDEN');
      expect(outerFallbackH1).not.toHaveBeenCalled();
      expect(await queryDenyAudits(pool, companyA.companyId)).toHaveLength(0);
      const h1InnerDenies = await queryDenyAudits(pool, companyB.companyId);
      expect(h1InnerDenies).toHaveLength(1);
      expect(h1InnerDenies[0]).toMatchObject({
        company_id: companyB.companyId,
        principal_id: companyB.founderPrincipalId,
        target_type: 'pg_h1_inner_target',
        target_id: 'pg-inner-h1',
        metadata_json: { layer: 'inner' },
      });

      // H2 (PG16): Same-tenant caught inner primitive + newly staged outer denial via tx.recordPostRollbackDeniedAudit
      // throwing the same primitive 'FORBIDDEN' -> strictly 2 rows (inner + outer, zero 3rd duplicate).
      // (Uses nested same-tenant executeWithDeniedAudit inside outer bus.execute to populate childNestedCarrier
      // without self-deadlocking PostgreSQL's per-company company_guard FOR UPDATE lock.)
      const outerFallbackH2 = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h2_outer_fallback_must_not_run',
        reason: 'Must not write 3rd row',
      }));
      const caughtH2 = await executeWithDeniedAudit(
        async () =>
          await bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-h2-outer',
            payload: { case: 'H2-outer' },
            handler: async (outerTx) => {
              try {
                await executeWithDeniedAudit(async (setInnerDeniedAudit) => {
                  setInnerDeniedAudit({
                    companyId: companyA.companyId,
                    principalId: companyA.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: 'pg_h2_inner_target',
                    targetId: 'pg-inner-h2',
                    reason: 'PG16 inner same-tenant primitive denial H2',
                    metadata: { layer: 'inner', via: 'tx' },
                  });
                  throw 'FORBIDDEN';
                }, bus);
              } catch (innerErr) {
                expect(innerErr).toBe('FORBIDDEN');
                outerTx.recordPostRollbackDeniedAudit?.({
                  companyId: companyA.companyId,
                  principalId: companyA.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h2_outer_target',
                  targetId: 'pg-outer-h2',
                  reason: 'PG16 outer same-tenant primitive denial H2',
                  metadata: { layer: 'outer', via: 'tx' },
                });
                throw 'FORBIDDEN';
              }
              return { result: 'unreachable' };
            },
          }),
        bus,
        outerFallbackH2,
      ).catch((err: unknown) => err);

      expect(caughtH2).toBe('FORBIDDEN');
      expect(outerFallbackH2).not.toHaveBeenCalled();
      const h2OuterDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h2_outer_target',
      );
      const h2InnerDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h2_inner_target',
      );
      expect(h2InnerDenies).toHaveLength(1);
      expect(h2InnerDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h2_inner_target',
        target_id: 'pg-inner-h2',
        metadata_json: { layer: 'inner', via: 'tx' },
      });
      expect(h2OuterDenies).toHaveLength(1);
      expect(h2OuterDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h2_outer_target',
        target_id: 'pg-outer-h2',
        metadata_json: { layer: 'outer', via: 'tx' },
      });

      // H3 (PG16): Same-tenant caught inner primitive + newly staged outer denial via setDeniedAudit
      // throwing the same primitive 'FORBIDDEN' -> strictly 2 rows (inner + outer, zero 3rd duplicate).
      const outerFallbackH3 = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h3_outer_fallback_must_not_run',
        reason: 'Must not write 3rd row',
      }));
      const caughtH3 = await executeWithDeniedAudit(
        async (setDeniedAudit) =>
          await bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-h3-outer',
            payload: { case: 'H3-outer' },
            handler: async () => {
              try {
                await executeWithDeniedAudit(async (setInnerDeniedAudit) => {
                  setInnerDeniedAudit({
                    companyId: companyA.companyId,
                    principalId: companyA.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: 'pg_h3_inner_target',
                    targetId: 'pg-inner-h3',
                    reason: 'PG16 inner same-tenant primitive denial H3',
                    metadata: { layer: 'inner', via: 'setDeniedAudit' },
                  });
                  throw 'FORBIDDEN';
                }, bus);
              } catch (innerErr) {
                expect(innerErr).toBe('FORBIDDEN');
                setDeniedAudit({
                  companyId: companyA.companyId,
                  principalId: companyA.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h3_outer_target',
                  targetId: 'pg-outer-h3',
                  reason: 'PG16 outer same-tenant primitive denial H3',
                  metadata: { layer: 'outer', via: 'setDeniedAudit' },
                });
                throw 'FORBIDDEN';
              }
              return { result: 'unreachable' };
            },
          }),
        bus,
        outerFallbackH3,
      ).catch((err: unknown) => err);

      expect(caughtH3).toBe('FORBIDDEN');
      expect(outerFallbackH3).not.toHaveBeenCalled();
      const h3OuterDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h3_outer_target',
      );
      const h3InnerDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h3_inner_target',
      );
      expect(h3InnerDenies).toHaveLength(1);
      expect(h3InnerDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h3_inner_target',
        target_id: 'pg-inner-h3',
        metadata_json: { layer: 'inner', via: 'setDeniedAudit' },
      });
      expect(h3OuterDenies).toHaveLength(1);
      expect(h3OuterDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h3_outer_target',
        target_id: 'pg-outer-h3',
        metadata_json: { layer: 'outer', via: 'setDeniedAudit' },
      });

      // H4a (PG16, Round-3 F-002): Caught command primitive rejection + wrapper-level setDeniedAudit(wrapperEntry)
      // outside any command tx + throw same primitive 'FORBIDDEN' -> strictly 2 distinct rows (cmd + wrapper),
      // and nested inside an outer executeWithDeniedAudit still deduplicates (0 third row).
      const outerFallbackH4a = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h4a_outer_fallback_must_not_run',
        reason: 'Must not write 3rd row',
      }));
      const innerFallbackH4a = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h4a_inner_fallback_must_not_run',
        reason: 'Explicit wrapperEntry must take precedence',
      }));
      const caughtH4a = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async (setDeniedAudit) => {
              try {
                await bus.execute({
                  command: 'PublishCapability',
                  companyId: companyA.companyId,
                  actorPrincipalId: companyA.founderPrincipalId,
                  idempotencyKey: 'b541-h4a-cmd',
                  payload: { case: 'H4a-cmd' },
                  handler: async (tx) => {
                    tx.recordPostRollbackDeniedAudit?.({
                      companyId: companyA.companyId,
                      principalId: companyA.founderPrincipalId,
                      operation: 'PublishCapability',
                      targetType: 'pg_h4a_cmd_target',
                      targetId: 'pg-cmd-h4a',
                      reason: 'PG16 command primitive denial H4a',
                      metadata: { layer: 'command' },
                    });
                    throw 'FORBIDDEN';
                  },
                });
              } catch (cmdErr) {
                expect(cmdErr).toBe('FORBIDDEN');
                setDeniedAudit({
                  companyId: companyA.companyId,
                  principalId: companyA.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h4a_wrapper_target',
                  targetId: 'pg-wrapper-h4a',
                  reason: 'PG16 independent wrapper primitive denial H4a',
                  metadata: { layer: 'wrapper' },
                });
                throw 'FORBIDDEN';
              }
              throw new Error('unreachable');
            },
            bus,
            innerFallbackH4a,
          ),
        bus,
        outerFallbackH4a,
      ).catch((err: unknown) => err);

      expect(caughtH4a).toBe('FORBIDDEN');
      expect(innerFallbackH4a).not.toHaveBeenCalled();
      expect(outerFallbackH4a).not.toHaveBeenCalled();
      const h4aCmdDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h4a_cmd_target',
      );
      const h4aWrapperDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h4a_wrapper_target',
      );
      expect(h4aCmdDenies).toHaveLength(1);
      expect(h4aCmdDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h4a_cmd_target',
        target_id: 'pg-cmd-h4a',
        metadata_json: { layer: 'command' },
      });
      expect(h4aWrapperDenies).toHaveLength(1);
      expect(h4aWrapperDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h4a_wrapper_target',
        target_id: 'pg-wrapper-h4a',
        metadata_json: { layer: 'wrapper' },
      });

      // H4b (PG16): Wrapper catches command primitive 'FORBIDDEN' and rethrows unchanged without setDeniedAudit
      // -> strictly 1 row (deduplicated).
      const wrapperFallbackH4b = vi.fn(() => ({
        companyId: companyB.companyId,
        principalId: companyB.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h4b_fallback_must_not_run',
        reason: 'Must not duplicate unchanged rethrow',
      }));
      const caughtH4b = await executeWithDeniedAudit(
        async () => {
          try {
            return await bus.execute({
              command: 'PublishCapability',
              companyId: companyB.companyId,
              actorPrincipalId: companyB.founderPrincipalId,
              idempotencyKey: 'b541-h4b-cmd',
              payload: { case: 'H4b-cmd' },
              handler: async (tx) => {
                tx.recordPostRollbackDeniedAudit?.({
                  companyId: companyB.companyId,
                  principalId: companyB.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h4b_cmd_target',
                  targetId: 'pg-cmd-h4b',
                  reason: 'PG16 command primitive denial H4b',
                  metadata: { layer: 'command' },
                });
                throw 'FORBIDDEN';
              },
            });
          } catch (err) {
            throw err;
          }
        },
        bus,
        wrapperFallbackH4b,
      ).catch((err: unknown) => err);

      expect(caughtH4b).toBe('FORBIDDEN');
      expect(wrapperFallbackH4b).not.toHaveBeenCalled();
      const h4bDenies = (await queryDenyAudits(pool, companyB.companyId)).filter(
        (r) => r.target_type === 'pg_h4b_cmd_target',
      );
      expect(h4bDenies).toHaveLength(1);
      expect(h4bDenies[0]).toMatchObject({
        company_id: companyB.companyId,
        principal_id: companyB.founderPrincipalId,
        target_type: 'pg_h4b_cmd_target',
        target_id: 'pg-cmd-h4b',
        metadata_json: { layer: 'command' },
      });

      // H4c (PG16): Pre-staged setDeniedAudit(preEntry) before command bubbling unchanged -> strictly 1 row.
      const wrapperFallbackH4c = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h4c_fallback_must_not_run',
        reason: 'Must not duplicate pre-staged command primitive denial',
      }));
      const caughtH4c = await executeWithDeniedAudit(
        async (setDeniedAudit) => {
          setDeniedAudit({
            companyId: companyA.companyId,
            principalId: companyA.founderPrincipalId,
            operation: 'PublishCapability',
            targetType: 'pg_h4c_pre_target',
            targetId: 'pg-pre-h4c',
            reason: 'PG16 pre-staged entry H4c',
            metadata: { stage: 'pre' },
          });
          return await bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-h4c-cmd',
            payload: { case: 'H4c-cmd' },
            handler: async () => {
              throw 'FORBIDDEN';
            },
          });
        },
        bus,
        wrapperFallbackH4c,
      ).catch((err: unknown) => err);

      expect(caughtH4c).toBe('FORBIDDEN');
      expect(wrapperFallbackH4c).not.toHaveBeenCalled();
      const h4cDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h4c_pre_target',
      );
      expect(h4cDenies).toHaveLength(1);
      expect(h4cDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h4c_pre_target',
        target_id: 'pg-pre-h4c',
        metadata_json: { stage: 'pre' },
      });

      // H5a (PG16, F-001): A command tx explicitly stages its own DENY record via
      // tx.recordPostRollbackDeniedAudit while rethrowing an already-audited same-tenant/same-principal
      // OpcError -> strictly 2 distinct rows committed, 0 duplicate from outer wrapper.
      // (Two sequential same-company commands avoid PG16 company_guard FOR UPDATE self-deadlock while
      // exercising the exact same #resolveAndRecordPostRollbackDeniedAudit object-dedup path.)
      const outerFallbackH5a = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h5a_outer_fallback_must_not_run',
        reason: 'Must not write extra fallback row',
      }));
      const sharedErrH5a = new OpcError('FORBIDDEN', 'PG16 shared audited OpcError H5a');
      const firstErrH5a = await bus
        .execute({
          command: 'PublishCapability',
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b541-h5a-inner',
          payload: { case: 'H5a-inner' },
          handler: async (innerTx) => {
            innerTx.recordPostRollbackDeniedAudit?.({
              companyId: companyA.companyId,
              principalId: companyA.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'pg_h5a_inner_target',
              targetId: 'pg-inner-h5a',
              reason: 'PG16 inner OpcError denial H5a',
              metadata: { layer: 'inner', kind: 'object' },
            });
            throw sharedErrH5a;
          },
        })
        .catch((err: unknown) => err);
      expect(firstErrH5a).toBe(sharedErrH5a);
      expect(wasDeniedAuditRecorded(firstErrH5a)).toBe(true);

      const caughtH5a = await executeWithDeniedAudit(
        async () =>
          await bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-h5a-outer',
            payload: { case: 'H5a-outer' },
            handler: async (outerTx) => {
              outerTx.recordPostRollbackDeniedAudit?.({
                companyId: companyA.companyId,
                principalId: companyA.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'pg_h5a_outer_target',
                targetId: 'pg-outer-h5a',
                reason: 'PG16 outer explicit OpcError denial H5a',
                metadata: { layer: 'outer', kind: 'object' },
              });
              throw firstErrH5a;
            },
          }),
        bus,
        outerFallbackH5a,
      ).catch((err: unknown) => err);

      expect(caughtH5a).toBe(sharedErrH5a);
      expect(outerFallbackH5a).not.toHaveBeenCalled();
      const h5aInnerDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h5a_inner_target',
      );
      const h5aOuterDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h5a_outer_target',
      );
      expect(h5aInnerDenies).toHaveLength(1);
      expect(h5aInnerDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h5a_inner_target',
        target_id: 'pg-inner-h5a',
        metadata_json: { layer: 'inner', kind: 'object' },
      });
      expect(h5aOuterDenies).toHaveLength(1);
      expect(h5aOuterDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h5a_outer_target',
        target_id: 'pg-outer-h5a',
        metadata_json: { layer: 'outer', kind: 'object' },
      });

      // H5b (PG16, F-001): Wrapper-level explicit setDeniedAudit after catching audited OpcError and
      // rethrowing the exact same OpcError -> strictly 2 rows (cmd + wrapper), 0 duplicate from outer wrapper.
      const innerFallbackH5b = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h5b_inner_fallback_must_not_run',
        reason: 'Explicit wrapper stage must take precedence',
      }));
      const outerFallbackH5b = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h5b_outer_fallback_must_not_run',
        reason: 'Outer wrapper must not write 3rd row',
      }));
      const sharedErrH5b = new OpcError('FORBIDDEN', 'PG16 shared audited OpcError H5b');
      const caughtH5b = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async (setDeniedAudit) => {
              try {
                await bus.execute({
                  command: 'PublishCapability',
                  companyId: companyA.companyId,
                  actorPrincipalId: companyA.founderPrincipalId,
                  idempotencyKey: 'b541-h5b-cmd',
                  payload: { case: 'H5b-cmd' },
                  handler: async (tx) => {
                    tx.recordPostRollbackDeniedAudit?.({
                      companyId: companyA.companyId,
                      principalId: companyA.founderPrincipalId,
                      operation: 'PublishCapability',
                      targetType: 'pg_h5b_cmd_target',
                      targetId: 'pg-cmd-h5b',
                      reason: 'PG16 command OpcError denial H5b',
                      metadata: { layer: 'command', kind: 'object' },
                    });
                    throw sharedErrH5b;
                  },
                });
              } catch (cmdErr) {
                expect(cmdErr).toBe(sharedErrH5b);
                expect(wasDeniedAuditRecorded(cmdErr)).toBe(true);
                setDeniedAudit({
                  companyId: companyA.companyId,
                  principalId: companyA.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h5b_wrapper_target',
                  targetId: 'pg-wrapper-h5b',
                  reason: 'PG16 explicit wrapper OpcError denial H5b',
                  metadata: { layer: 'wrapper', kind: 'object' },
                });
                throw cmdErr;
              }
              throw new Error('unreachable');
            },
            bus,
            innerFallbackH5b,
          ),
        bus,
        outerFallbackH5b,
      ).catch((err: unknown) => err);

      expect(caughtH5b).toBe(sharedErrH5b);
      expect(innerFallbackH5b).not.toHaveBeenCalled();
      expect(outerFallbackH5b).not.toHaveBeenCalled();
      const h5bCmdDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h5b_cmd_target',
      );
      const h5bWrapperDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h5b_wrapper_target',
      );
      expect(h5bCmdDenies).toHaveLength(1);
      expect(h5bCmdDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h5b_cmd_target',
        target_id: 'pg-cmd-h5b',
        metadata_json: { layer: 'command', kind: 'object' },
      });
      expect(h5bWrapperDenies).toHaveLength(1);
      expect(h5bWrapperDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h5b_wrapper_target',
        target_id: 'pg-wrapper-h5b',
        metadata_json: { layer: 'wrapper', kind: 'object' },
      });

      // H5c (PG16, F-001): Unchanged OpcError rethrow across outer tx + wrapper produces strictly 1 row
      // (both same-principal rethrow and nested cross-tenant rethrow), and cross-tenant origin guard
      // still blocks attributing B's OpcError to A on explicit stage.
      const outerFallbackH5c = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h5c_fallback_must_not_run',
        reason: 'Must not duplicate unchanged OpcError rethrow',
      }));
      const sharedErrH5c = new OpcError('FORBIDDEN', 'PG16 unchanged OpcError rethrow H5c');
      const firstErrH5c = await bus
        .execute({
          command: 'PublishCapability',
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b541-h5c-inner',
          payload: { case: 'H5c-inner' },
          handler: async (innerTx) => {
            innerTx.recordPostRollbackDeniedAudit?.({
              companyId: companyA.companyId,
              principalId: companyA.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'pg_h5c_inner_target',
              targetId: 'pg-inner-h5c',
              reason: 'PG16 inner unchanged OpcError H5c',
              metadata: { layer: 'inner' },
            });
            throw sharedErrH5c;
          },
        })
        .catch((err: unknown) => err);
      expect(firstErrH5c).toBe(sharedErrH5c);

      const caughtH5c = await executeWithDeniedAudit(
        async () =>
          await bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-h5c-outer',
            payload: { case: 'H5c-outer' },
            handler: async () => {
              throw firstErrH5c;
            },
          }),
        bus,
        outerFallbackH5c,
      ).catch((err: unknown) => err);

      expect(caughtH5c).toBe(sharedErrH5c);
      expect(outerFallbackH5c).not.toHaveBeenCalled();
      const h5cDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h5c_inner_target',
      );
      expect(h5cDenies).toHaveLength(1);
      expect(h5cDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h5c_inner_target',
        target_id: 'pg-inner-h5c',
      });

      const crossErrH5c = new OpcError('FORBIDDEN', 'PG16 cross-tenant origin guard H5c');
      const caughtH5cCross = await executeWithDeniedAudit(
        async (setDeniedAudit) => {
          try {
            await bus.execute({
              command: 'PublishCapability',
              companyId: companyA.companyId,
              actorPrincipalId: companyA.founderPrincipalId,
              idempotencyKey: 'b541-h5c-cross-outer-a',
              payload: { case: 'H5c-cross-outer-a' },
              handler: async (outerTx) => {
                try {
                  await bus.execute({
                    command: 'PublishCapability',
                    companyId: companyB.companyId,
                    actorPrincipalId: companyB.founderPrincipalId,
                    idempotencyKey: 'b541-h5c-cross-b',
                    payload: { case: 'H5c-cross-b' },
                    handler: async (tx) => {
                      tx.recordPostRollbackDeniedAudit?.({
                        companyId: companyB.companyId,
                        principalId: companyB.founderPrincipalId,
                        operation: 'PublishCapability',
                        targetType: 'pg_h5c_cross_b_target',
                        targetId: 'pg-cross-b-h5c',
                        reason: 'PG16 inner B denial',
                      });
                      throw crossErrH5c;
                    },
                  });
                } catch (innerErr) {
                  outerTx.recordPostRollbackDeniedAudit?.({
                    companyId: companyA.companyId,
                    principalId: companyA.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: 'pg_h5c_cross_a_must_not_write',
                    reason: 'Cross-tenant outer tx re-attribution must be blocked by origin guard',
                  });
                  throw innerErr;
                }
                return { result: 'unreachable' };
              },
            });
          } catch (err) {
            setDeniedAudit({
              companyId: companyA.companyId,
              principalId: companyA.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'pg_h5c_cross_a_must_not_write',
              reason: 'Cross-tenant wrapper re-attribution must be blocked by origin guard',
            });
            throw err;
          }
          throw new Error('unreachable');
        },
        bus,
      ).catch((err: unknown) => err);

      expect(caughtH5cCross).toBe(crossErrH5c);
      expect(
        (await queryDenyAudits(pool, companyA.companyId)).filter(
          (r) => r.target_type === 'pg_h5c_cross_a_must_not_write',
        ),
      ).toHaveLength(0);
      expect(
        (await queryDenyAudits(pool, companyB.companyId)).filter(
          (r) => r.target_type === 'pg_h5c_cross_b_target',
        ),
      ).toHaveLength(1);

      // H6a (PG16, Round-2 F-001): Barrier-controlled in-flight command paused while wrapper explicitly
      // calls setDeniedAudit(wrapperEntry), then command fails with OpcError and wrapper catches/rethrows ->
      // BOTH rows committed (cmd + wrapper, 2 distinct targets, 0 extra row from outer wrapper).
      const innerFallbackH6a = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h6a_inner_fallback_must_not_run',
        reason: 'Explicit wrapper stage must take precedence',
      }));
      const outerFallbackH6a = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h6a_outer_fallback_must_not_run',
        reason: 'Outer wrapper must not write 3rd row',
      }));
      const sharedErrH6a = new OpcError('FORBIDDEN', 'PG16 in-flight command OpcError H6a');
      let markH6aEntered!: () => void;
      const h6aEntered = new Promise<void>((resolvePromise) => {
        markH6aEntered = resolvePromise;
      });
      let releaseH6a!: () => void;
      const h6aRelease = new Promise<void>((resolvePromise) => {
        releaseH6a = resolvePromise;
      });

      const caughtH6a = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async (setDeniedAudit) => {
              const execA = bus.execute({
                command: 'PublishCapability',
                companyId: companyA.companyId,
                actorPrincipalId: companyA.founderPrincipalId,
                idempotencyKey: 'b541-h6a-cmd',
                payload: { case: 'H6a-cmd' },
                handler: async (tx) => {
                  tx.recordPostRollbackDeniedAudit?.({
                    companyId: companyA.companyId,
                    principalId: companyA.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: 'pg_h6a_cmd_target',
                    targetId: 'pg-cmd-h6a',
                    reason: 'PG16 in-flight command OpcError denial H6a',
                    metadata: { layer: 'command', kind: 'object' },
                  });
                  markH6aEntered();
                  await h6aRelease;
                  throw sharedErrH6a;
                },
              });

              await h6aEntered;
              setDeniedAudit({
                companyId: companyA.companyId,
                principalId: companyA.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'pg_h6a_wrapper_target',
                targetId: 'pg-wrapper-h6a',
                reason: 'PG16 unclaimed wrapper OpcError denial H6a',
                metadata: { layer: 'wrapper', kind: 'object' },
              });
              releaseH6a();

              try {
                return await execA;
              } catch (cmdErr) {
                expect(cmdErr).toBe(sharedErrH6a);
                expect(wasDeniedAuditRecorded(cmdErr)).toBe(true);
                throw cmdErr;
              }
            },
            bus,
            innerFallbackH6a,
          ),
        bus,
        outerFallbackH6a,
      ).catch((err: unknown) => err);

      expect(caughtH6a).toBe(sharedErrH6a);
      expect(innerFallbackH6a).not.toHaveBeenCalled();
      expect(outerFallbackH6a).not.toHaveBeenCalled();
      const h6aCmdDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h6a_cmd_target',
      );
      const h6aWrapperDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h6a_wrapper_target',
      );
      expect(h6aCmdDenies).toHaveLength(1);
      expect(h6aCmdDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h6a_cmd_target',
        target_id: 'pg-cmd-h6a',
        metadata_json: { layer: 'command', kind: 'object' },
      });
      expect(h6aWrapperDenies).toHaveLength(1);
      expect(h6aWrapperDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h6a_wrapper_target',
        target_id: 'pg-wrapper-h6a',
        metadata_json: { layer: 'wrapper', kind: 'object' },
      });

      // H6b (PG16, Round-2 F-001): Barrier-controlled in-flight command paused while wrapper explicitly
      // calls setDeniedAudit(wrapperEntry), then command fails with primitive 'FORBIDDEN' ->
      // BOTH rows committed (cmd + wrapper, 2 distinct targets, 0 extra row from outer wrapper).
      const innerFallbackH6b = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h6b_inner_fallback_must_not_run',
        reason: 'Explicit wrapper stage must take precedence',
      }));
      const outerFallbackH6b = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h6b_outer_fallback_must_not_run',
        reason: 'Outer wrapper must not write 3rd row',
      }));
      let markH6bEntered!: () => void;
      const h6bEntered = new Promise<void>((resolvePromise) => {
        markH6bEntered = resolvePromise;
      });
      let releaseH6b!: () => void;
      const h6bRelease = new Promise<void>((resolvePromise) => {
        releaseH6b = resolvePromise;
      });

      const caughtH6b = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async (setDeniedAudit) => {
              const execA = bus.execute({
                command: 'PublishCapability',
                companyId: companyA.companyId,
                actorPrincipalId: companyA.founderPrincipalId,
                idempotencyKey: 'b541-h6b-cmd',
                payload: { case: 'H6b-cmd' },
                handler: async (tx) => {
                  tx.recordPostRollbackDeniedAudit?.({
                    companyId: companyA.companyId,
                    principalId: companyA.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: 'pg_h6b_cmd_target',
                    targetId: 'pg-cmd-h6b',
                    reason: 'PG16 in-flight command primitive denial H6b',
                    metadata: { layer: 'command', kind: 'primitive' },
                  });
                  markH6bEntered();
                  await h6bRelease;
                  throw 'FORBIDDEN';
                },
              });

              await h6bEntered;
              setDeniedAudit({
                companyId: companyA.companyId,
                principalId: companyA.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'pg_h6b_wrapper_target',
                targetId: 'pg-wrapper-h6b',
                reason: 'PG16 unclaimed wrapper primitive denial H6b',
                metadata: { layer: 'wrapper', kind: 'primitive' },
              });
              releaseH6b();

              try {
                return await execA;
              } catch (cmdErr) {
                expect(cmdErr).toBe('FORBIDDEN');
                throw cmdErr;
              }
            },
            bus,
            innerFallbackH6b,
          ),
        bus,
        outerFallbackH6b,
      ).catch((err: unknown) => err);

      expect(caughtH6b).toBe('FORBIDDEN');
      expect(innerFallbackH6b).not.toHaveBeenCalled();
      expect(outerFallbackH6b).not.toHaveBeenCalled();
      const h6bCmdDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h6b_cmd_target',
      );
      const h6bWrapperDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h6b_wrapper_target',
      );
      expect(h6bCmdDenies).toHaveLength(1);
      expect(h6bCmdDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h6b_cmd_target',
        target_id: 'pg-cmd-h6b',
        metadata_json: { layer: 'command', kind: 'primitive' },
      });
      expect(h6bWrapperDenies).toHaveLength(1);
      expect(h6bWrapperDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h6b_wrapper_target',
        target_id: 'pg-wrapper-h6b',
        metadata_json: { layer: 'wrapper', kind: 'primitive' },
      });

      // H7 (PG16, Round-2 F-006): Pure wrapper-owned DENY persistence (NO bus.execute!) binds
      // ERROR_ORIGIN_CONTEXT so an outer cross-tenant wrapper explicitly staging Company B's entry
      // (and a cross-tenant bus.execute(B) explicitly rethrowing it) cannot persist any Company B row.
      const outerFallbackH7 = vi.fn(() => ({
        companyId: companyB.companyId,
        principalId: companyB.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h7_outer_fallback_must_not_run',
        reason: 'Cross-tenant fallback must not run',
      }));
      const wrapperOwnedErrH7 = new OpcError('FORBIDDEN', 'PG16 pure wrapper-owned denial H7');
      const caughtH7 = await executeWithDeniedAudit(
        async (setOuterDeniedAudit) => {
          try {
            return await executeWithDeniedAudit(
              async (setInnerDeniedAudit) => {
                setInnerDeniedAudit({
                  companyId: companyA.companyId,
                  principalId: companyA.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h7_inner_wrapper_a',
                  targetId: 'pg-wrapper-a-h7',
                  reason: 'PG16 pure wrapper-owned denial for Company A',
                  metadata: { owner: 'A', via: 'wrapper_only' },
                });
                throw wrapperOwnedErrH7;
              },
              bus,
            );
          } catch (err) {
            expect(err).toBe(wrapperOwnedErrH7);
            expect(wasDeniedAuditRecorded(err)).toBe(true);
            setOuterDeniedAudit({
              companyId: companyB.companyId,
              principalId: companyB.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'pg_h7_outer_wrapper_b_must_not_write',
              targetId: 'pg-wrapper-b-h7',
              reason: 'Cross-tenant outer wrapper stage must be blocked by wrapper-bound origin',
            });
            throw err;
          }
        },
        bus,
        outerFallbackH7,
      ).catch((err: unknown) => err);

      expect(caughtH7).toBe(wrapperOwnedErrH7);
      expect(wasDeniedAuditRecorded(wrapperOwnedErrH7)).toBe(true);
      expect(outerFallbackH7).not.toHaveBeenCalled();

      const caughtH7Cmd = await bus
        .execute({
          command: 'PublishCapability',
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'b541-h7-cmd-b',
          payload: { case: 'H7-cmd-b' },
          handler: async (tx) => {
            tx.recordPostRollbackDeniedAudit?.({
              companyId: companyB.companyId,
              principalId: companyB.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'pg_h7_cmd_b_must_not_write',
              reason: 'Cross-tenant command rethrow of wrapper-owned error must be blocked',
            });
            throw wrapperOwnedErrH7;
          },
        })
        .catch((err: unknown) => err);
      expect(caughtH7Cmd).toBe(wrapperOwnedErrH7);

      const h7ADenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h7_inner_wrapper_a',
      );
      expect(h7ADenies).toHaveLength(1);
      expect(h7ADenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h7_inner_wrapper_a',
        target_id: 'pg-wrapper-a-h7',
        metadata_json: { owner: 'A', via: 'wrapper_only' },
      });
      expect(
        (await queryDenyAudits(pool, companyB.companyId)).filter(
          (r) =>
            r.target_type === 'pg_h7_outer_wrapper_b_must_not_write' ||
            r.target_type === 'pg_h7_cmd_b_must_not_write',
        ),
      ).toHaveLength(0);

      // H8 (PG16 Session 2 R3 F-001): successful claimant restores wrapper entry WITH its explicit status
      // under stageVersion, so a sibling's audited rejection still persists BOTH distinct rows in opc.audit_log.
      let resolveH8ClaimantEntered!: () => void;
      const h8ClaimantEntered = new Promise<void>((r) => {
        resolveH8ClaimantEntered = r;
      });
      let resolveH8ReleaseClaimant!: () => void;
      const h8ReleaseClaimant = new Promise<void>((r) => {
        resolveH8ReleaseClaimant = r;
      });
      const outerFallbackH8 = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h8_outer_fallback_must_not_run',
        reason: 'Outer wrapper fallback must not emit 3rd row',
      }));
      const h8SiblingErr = new OpcError('FORBIDDEN', 'PG16 H8 sibling audited denial');

      const caughtH8 = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async (setWrapperDeniedAudit) => {
              setWrapperDeniedAudit({
                companyId: companyA.companyId,
                principalId: companyA.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'pg_h8_restored_wrapper_stage',
                targetId: 'pg-wrapper-h8',
                reason: 'PG16 restored explicit wrapper decision after claimant success',
                metadata: { phase: 'pg_h8_wrapper' },
              });

              const claimantPromise = bus.execute({
                command: 'PublishCapability',
                companyId: companyA.companyId,
                actorPrincipalId: companyA.founderPrincipalId,
                idempotencyKey: 'b541-h8-claimant-ok',
                payload: { case: 'H8-claimant' },
                handler: async () => {
                  resolveH8ClaimantEntered();
                  await h8ReleaseClaimant;
                  return { result: { ok: true } };
                },
              });
              await h8ClaimantEntered;

              // Start sibling while claimant holds company_guard lock so sibling launches with slot.entry === null,
              // then release claimant to succeed and restore slot.entry + explicitWrapperStage before sibling executes.
              const siblingPromise = bus.execute({
                command: 'PublishCapability',
                companyId: companyA.companyId,
                actorPrincipalId: companyA.founderPrincipalId,
                idempotencyKey: 'b541-h8-sibling-deny',
                payload: { case: 'H8-sibling' },
                deniedAuditTarget: {
                  targetType: 'pg_h8_sibling_cmd',
                  targetId: 'pg-sibling-h8',
                  metadata: { phase: 'pg_h8_sibling' },
                },
                handler: async () => {
                  throw h8SiblingErr;
                },
              });

              resolveH8ReleaseClaimant();
              await claimantPromise;
              return await siblingPromise;
            },
            bus,
          ),
        bus,
        outerFallbackH8,
      ).catch((err: unknown) => err);

      expect(caughtH8).toBe(h8SiblingErr);
      expect(outerFallbackH8).not.toHaveBeenCalled();
      const h8Denies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) =>
          r.target_type === 'pg_h8_sibling_cmd' ||
          r.target_type === 'pg_h8_restored_wrapper_stage',
      );
      expect(h8Denies).toHaveLength(2);
      expect(h8Denies.map((r) => r.target_type)).toEqual([
        'pg_h8_sibling_cmd',
        'pg_h8_restored_wrapper_stage',
      ]);

      // H9a (PG16 Session 2 R3 F-007 wrapper boundary): cross-tenant explicit wrapper stage after catching
      // Company A primitive rejection MUST NOT write a Company B row.
      const caughtH9a = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async (setWrapperDeniedAudit) => {
              try {
                return await bus.execute({
                  command: 'PublishCapability',
                  companyId: companyA.companyId,
                  actorPrincipalId: companyA.founderPrincipalId,
                  idempotencyKey: 'b541-h9a-inner-a',
                  payload: { case: 'H9a-inner' },
                  handler: async (tx) => {
                    tx.recordPostRollbackDeniedAudit?.({
                      companyId: companyA.companyId,
                      principalId: companyA.founderPrincipalId,
                      operation: 'PublishCapability',
                      targetType: 'pg_h9a_inner_prim_a',
                      targetId: 'pg-inner-a-h9a',
                      reason: 'PG16 inner Company A primitive denial',
                    });
                    throw 'FORBIDDEN';
                  },
                });
              } catch (err) {
                setWrapperDeniedAudit({
                  companyId: companyB.companyId,
                  principalId: companyB.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h9a_wrapper_b_must_not_write',
                  targetId: 'pg-wrapper-b-h9a',
                  reason: 'Cross-tenant wrapper stage must be blocked by preserved primitive origin',
                });
                throw err;
              }
            },
            bus,
          ),
        bus,
      ).catch((err: unknown) => err);

      expect(caughtH9a).toBe('FORBIDDEN');

      // H9b (PG16 Session 2 R3 F-007 command boundary): outer Company B command catching nested Company A
      // primitive rejection and staging a Company B denial MUST be blocked by child primitive origin.
      const caughtH9b = await bus
        .execute({
          command: 'PublishCapability',
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'b541-h9b-outer-b',
          payload: { case: 'H9b-outer' },
          handler: async (outerTx) => {
            try {
              await bus.execute({
                command: 'PublishCapability',
                companyId: companyA.companyId,
                actorPrincipalId: companyA.founderPrincipalId,
                idempotencyKey: 'b541-h9b-inner-a',
                payload: { case: 'H9b-inner' },
                handler: async (innerTx) => {
                  innerTx.recordPostRollbackDeniedAudit?.({
                    companyId: companyA.companyId,
                    principalId: companyA.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: 'pg_h9b_inner_prim_a',
                    targetId: 'pg-inner-a-h9b',
                    reason: 'PG16 inner Company A primitive denial',
                  });
                  throw 'FORBIDDEN';
                },
              });
            } catch (err) {
              outerTx.recordPostRollbackDeniedAudit?.({
                companyId: companyB.companyId,
                principalId: companyB.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'pg_h9b_outer_cmd_b_must_not_write',
                targetId: 'pg-outer-b-h9b',
                reason: 'Cross-tenant outer command stage must be blocked by child primitive origin',
              });
              throw err;
            }
            return { result: 'unreachable' };
          },
        })
        .catch((err: unknown) => err);

      expect(caughtH9b).toBe('FORBIDDEN');

      const h9ADenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h9a_inner_prim_a' || r.target_type === 'pg_h9b_inner_prim_a',
      );
      expect(h9ADenies).toHaveLength(2);
      expect(
        (await queryDenyAudits(pool, companyB.companyId)).filter(
          (r) =>
            r.target_type === 'pg_h9a_wrapper_b_must_not_write' ||
            r.target_type === 'pg_h9b_outer_cmd_b_must_not_write',
        ),
      ).toHaveLength(0);

      // H10 (PG16, F-001): Command staging tenant-level principalId: null with a primitive error
      // still binds authenticated actor origin, preserving it across nullable middle wrappers and
      // blocking attribution to a different principal in the same tenant, while genuinely
      // wrapper-owned tenant-level primitive denials remain supported.
      const userA2 = (
        await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b541-h10-user-a2',
          kind: 'human',
          name: 'Nested Primitive Alpha User 2',
          permissions: ['capability.publish'],
        })
      ).result.principalId;
      const companyC = await bootstrapCompany(pool, {
        companyName: 'Nested Primitive Gamma',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b541-h11-boot-c',
      });

      // H10a (PG16, F-001): Inner command (companyA, founderA) stages principalId: null + throws primitive;
      // outer wrapper explicitly staging { companyA, userA2 } MUST NOT commit a row attributed to userA2.
      const grandOuterFallbackH10a = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: userA2,
        operation: 'PublishCapability',
        targetType: 'pg_h10a_grand_outer_must_not_run',
        reason: 'Grand outer fallback must not run for propagated tenant-level primitive',
      }));
      const caughtH10a = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async (setOuterDeniedAudit) => {
              try {
                return await bus.execute({
                  command: 'PublishCapability',
                  companyId: companyA.companyId,
                  actorPrincipalId: companyA.founderPrincipalId,
                  idempotencyKey: 'b541-h10a-inner-a1',
                  payload: { case: 'H10a-inner' },
                  handler: async (tx) => {
                    tx.recordPostRollbackDeniedAudit?.({
                      companyId: companyA.companyId,
                      principalId: null,
                      operation: 'PublishCapability',
                      targetType: 'pg_h10a_inner_tenant_prim',
                      targetId: 'pg-inner-h10a',
                      reason: 'PG16 tenant-level primitive denial by authenticated actor A1',
                    });
                    throw 'TENANT_PRIM_DENY';
                  },
                });
              } catch (err) {
                setOuterDeniedAudit({
                  companyId: companyA.companyId,
                  principalId: userA2,
                  operation: 'PublishCapability',
                  targetType: 'pg_h10a_outer_a2_must_not_write',
                  targetId: 'pg-outer-a2-h10a',
                  reason: 'Same-tenant different-principal wrapper stage must be blocked',
                });
                throw err;
              }
            },
            bus,
          ),
        bus,
        grandOuterFallbackH10a,
      ).catch((err: unknown) => err);

      expect(caughtH10a).toBe('TENANT_PRIM_DENY');
      expect(grandOuterFallbackH10a).not.toHaveBeenCalled();
      const h10aInnerDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h10a_inner_tenant_prim',
      );
      expect(h10aInnerDenies).toHaveLength(1);
      expect(h10aInnerDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: null,
        target_type: 'pg_h10a_inner_tenant_prim',
        target_id: 'pg-inner-h10a',
      });
      expect(await queryDenyAudits(pool, companyA.companyId, userA2)).toHaveLength(0);

      // H10b (PG16, F-001): Middle wrapper staging another nullable tenant-level row preserves founderA
      // origin, blocking outer wrapper AND outer command for { companyA, userA2 } (while still allowing founderA).
      const caughtH10bWrapper = await executeWithDeniedAudit(
        async (setOuterDeniedAudit) => {
          try {
            return await executeWithDeniedAudit(
              async (setMiddleDeniedAudit) => {
                try {
                  return await bus.execute({
                    command: 'PublishCapability',
                    companyId: companyA.companyId,
                    actorPrincipalId: companyA.founderPrincipalId,
                    idempotencyKey: 'b541-h10b-wrapper-inner',
                    payload: { case: 'H10b-wrapper-inner' },
                    handler: async (tx) => {
                      tx.recordPostRollbackDeniedAudit?.({
                        companyId: companyA.companyId,
                        principalId: null,
                        operation: 'PublishCapability',
                        targetType: 'pg_h10b_inner_tenant_prim',
                        targetId: 'pg-inner-h10b',
                        reason: 'PG16 inner tenant-level primitive denial',
                      });
                      throw 'TENANT_PRIM_DENY';
                    },
                  });
                } catch (err) {
                  setMiddleDeniedAudit({
                    companyId: companyA.companyId,
                    principalId: null,
                    operation: 'PublishCapability',
                    targetType: 'pg_h10b_middle_tenant_prim',
                    targetId: 'pg-middle-h10b',
                    reason: 'PG16 middle nullable wrapper must preserve A1 origin',
                  });
                  throw err;
                }
              },
              bus,
            );
          } catch (err) {
            setOuterDeniedAudit({
              companyId: companyA.companyId,
              principalId: userA2,
              operation: 'PublishCapability',
              targetType: 'pg_h10b_outer_a2_must_not_write',
              targetId: 'pg-outer-a2-h10b',
              reason: 'Outer wrapper for actor A2 must remain blocked after middle nullable stage',
            });
            throw err;
          }
        },
        bus,
      ).catch((err: unknown) => err);

      expect(caughtH10bWrapper).toBe('TENANT_PRIM_DENY');
      const h10bWrapperDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) =>
          r.target_type === 'pg_h10b_inner_tenant_prim' ||
          r.target_type === 'pg_h10b_middle_tenant_prim',
      );
      expect(h10bWrapperDenies).toHaveLength(2);
      expect(h10bWrapperDenies.every((r) => r.principal_id === null)).toBe(true);

      // Outer command boundary (companyA, userA2) catching inner wrapper (founderA) through middle nullable wrapper
      // (uses inner executeWithDeniedAudit so PostgreSQL company_guard FOR UPDATE lock does not self-deadlock):
      const caughtH10bCmd = await bus
        .execute({
          command: 'PublishCapability',
          companyId: companyA.companyId,
          actorPrincipalId: userA2,
          idempotencyKey: 'b541-h10b-outer-cmd-a2',
          payload: { case: 'H10b-outer-cmd-a2' },
          handler: async (outerTx) => {
            try {
              await executeWithDeniedAudit(
                async (setMiddleDeniedAudit) => {
                  try {
                    return await executeWithDeniedAudit(async (setInnerDeniedAudit) => {
                      setInnerDeniedAudit({
                        companyId: companyA.companyId,
                        principalId: companyA.founderPrincipalId,
                        operation: 'PublishCapability',
                        targetType: 'pg_h10b_cmd_inner_a1',
                        targetId: 'pg-cmd-inner-a1-h10b',
                        reason: 'PG16 inner wrapper primitive denial attributed to A1',
                      });
                      throw 'TENANT_PRIM_DENY';
                    }, bus);
                  } catch (err) {
                    setMiddleDeniedAudit({
                      companyId: companyA.companyId,
                      principalId: null,
                      operation: 'PublishCapability',
                      targetType: 'pg_h10b_cmd_middle_null',
                      targetId: 'pg-cmd-middle-null-h10b',
                      reason: 'PG16 middle nullable wrapper must not downgrade A1 origin in nested carrier',
                    });
                    throw err;
                  }
                },
                bus,
              );
            } catch (err) {
              outerTx.recordPostRollbackDeniedAudit?.({
                companyId: companyA.companyId,
                principalId: userA2,
                operation: 'PublishCapability',
                targetType: 'pg_h10b_outer_cmd_a2_must_not_write',
                targetId: 'pg-outer-cmd-a2-h10b',
                reason: 'Outer command for A2 must be blocked by preserved A1 origin',
              });
              throw err;
            }
            return { result: 'unreachable' };
          },
        })
        .catch((err: unknown) => err);

      expect(caughtH10bCmd).toBe('TENANT_PRIM_DENY');
      expect(
        (await queryDenyAudits(pool, companyA.companyId)).filter(
          (r) =>
            r.target_type === 'pg_h10b_cmd_inner_a1' || r.target_type === 'pg_h10b_cmd_middle_null',
        ),
      ).toHaveLength(2);

      // Same-actor positive check: outer wrapper for founderA remains allowed after middle nullable stage:
      const caughtH10bSameActor = await executeWithDeniedAudit(
        async (setOuterDeniedAudit) => {
          try {
            return await executeWithDeniedAudit(
              async (setMiddleDeniedAudit) => {
                try {
                  return await bus.execute({
                    command: 'PublishCapability',
                    companyId: companyA.companyId,
                    actorPrincipalId: companyA.founderPrincipalId,
                    idempotencyKey: 'b541-h10b-same-actor-inner',
                    payload: { case: 'H10b-same-actor' },
                    handler: async (tx) => {
                      tx.recordPostRollbackDeniedAudit?.({
                        companyId: companyA.companyId,
                        principalId: null,
                        operation: 'PublishCapability',
                        targetType: 'pg_h10b_same_inner',
                        targetId: 'pg-same-inner-h10b',
                        reason: 'PG16 inner tenant denial by A1',
                      });
                      throw 'TENANT_PRIM_DENY';
                    },
                  });
                } catch (err) {
                  setMiddleDeniedAudit({
                    companyId: companyA.companyId,
                    principalId: null,
                    operation: 'PublishCapability',
                    targetType: 'pg_h10b_same_middle',
                    targetId: 'pg-same-middle-h10b',
                    reason: 'PG16 middle nullable denial',
                  });
                  throw err;
                }
              },
              bus,
            );
          } catch (err) {
            setOuterDeniedAudit({
              companyId: companyA.companyId,
              principalId: companyA.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'pg_h10b_same_outer_a1_allowed',
              targetId: 'pg-same-outer-a1-h10b',
              reason: 'Outer wrapper for the same authenticated actor A1 remains permitted',
            });
            throw err;
          }
        },
        bus,
      ).catch((err: unknown) => err);

      expect(caughtH10bSameActor).toBe('TENANT_PRIM_DENY');
      expect(
        (await queryDenyAudits(pool, companyA.companyId)).filter(
          (r) => r.target_type === 'pg_h10b_same_outer_a1_allowed',
        ),
      ).toHaveLength(1);

      // H10c (PG16, F-001): Genuinely wrapper-owned tenant-level primitive denial (origin === undefined,
      // principalId: null) still persists with principal_id = null, upgrades origin when middle wrapper
      // binds founderA, and blocks subsequent outer attribution to userA2.
      const caughtH10c = await executeWithDeniedAudit(
        async (setOuterDeniedAudit) => {
          try {
            return await executeWithDeniedAudit(
              async (setMiddleDeniedAudit) => {
                try {
                  return await executeWithDeniedAudit(async (setInnerDeniedAudit) => {
                    setInnerDeniedAudit({
                      companyId: companyA.companyId,
                      principalId: null,
                      operation: 'PublishCapability',
                      targetType: 'pg_h10c_wrapper_owned_tenant_prim',
                      targetId: 'pg-wrapper-owned-h10c',
                      reason: 'PG16 genuinely wrapper-owned tenant-level primitive denial',
                    });
                    throw 'WRAPPER_OWNED_TENANT_PRIM';
                  }, bus);
                } catch (err) {
                  setMiddleDeniedAudit({
                    companyId: companyA.companyId,
                    principalId: companyA.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: 'pg_h10c_middle_a1_upgrade',
                    targetId: 'pg-middle-a1-h10c',
                    reason: 'PG16 middle wrapper narrows null origin to founderA',
                  });
                  throw err;
                }
              },
              bus,
            );
          } catch (err) {
            setOuterDeniedAudit({
              companyId: companyA.companyId,
              principalId: userA2,
              operation: 'PublishCapability',
              targetType: 'pg_h10c_outer_a2_must_not_write',
              reason: 'After middle wrapper bound founderA, outer userA2 stage must be blocked',
            });
            throw err;
          }
        },
        bus,
      ).catch((err: unknown) => err);

      expect(caughtH10c).toBe('WRAPPER_OWNED_TENANT_PRIM');
      const h10cInner = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) => r.target_type === 'pg_h10c_wrapper_owned_tenant_prim',
      );
      expect(h10cInner).toHaveLength(1);
      expect(h10cInner[0]!.principal_id).toBeNull();
      expect(
        (await queryDenyAudits(pool, companyA.companyId)).filter(
          (r) => r.target_type === 'pg_h10c_middle_a1_upgrade',
        ),
      ).toHaveLength(1);
      expect(await queryDenyAudits(pool, companyA.companyId, userA2)).toHaveLength(0);

      // H10c Object Case 1 (PG16, F-004 wrapper-bound refinement): Wrapper-owned tenant-level
      // (principalId: null) Error object refined to founderA by a middle wrapper must block BOTH
      // an outer wrapper AND an outer CommandBus.execute for same-tenant different-principal userA2,
      // while still allowing a same-principal outer wrapper for founderA.
      const objErr1 = new OpcError('FORBIDDEN', 'PG16 wrapper-owned tenant-level object denial H10c-1');
      const caughtH10cObjWrap = await executeWithDeniedAudit(
        async (setOuterSameA1) => {
          try {
            return await bus.execute({
              command: 'PublishCapability',
              companyId: companyA.companyId,
              actorPrincipalId: userA2,
              idempotencyKey: 'b541-h10c-obj-wrap-outer-cmd-a2',
              payload: { case: 'H10c-obj-wrap-outer-cmd-a2' },
              handler: async (outerTx) => {
                try {
                  await executeWithDeniedAudit(
                    async (setOuterA2) => {
                      try {
                        return await executeWithDeniedAudit(
                          async (setMiddleA1) => {
                            try {
                              return await executeWithDeniedAudit(async (setInnerNull) => {
                                setInnerNull({
                                  companyId: companyA.companyId,
                                  principalId: null,
                                  operation: 'PublishCapability',
                                  targetType: 'pg_h10c_obj_wrap_inner_null',
                                  targetId: 'pg-obj-wrap-inner-null',
                                  reason: 'PG16 wrapper-owned tenant-level object denial',
                                });
                                throw objErr1;
                              }, bus);
                            } catch (err) {
                              setMiddleA1({
                                companyId: companyA.companyId,
                                principalId: companyA.founderPrincipalId,
                                operation: 'PublishCapability',
                                targetType: 'pg_h10c_obj_wrap_middle_a1_refine',
                                targetId: 'pg-obj-wrap-middle-a1',
                                reason: 'PG16 middle wrapper refines null object origin to founderA',
                              });
                              throw err;
                            }
                          },
                          bus,
                        );
                      } catch (err) {
                        setOuterA2({
                          companyId: companyA.companyId,
                          principalId: userA2,
                          operation: 'PublishCapability',
                          targetType: 'pg_h10c_obj_wrap_outer_wrap_a2_must_not_write',
                          targetId: 'pg-obj-wrap-outer-wrap-a2',
                          reason: 'Outer wrapper for userA2 must be blocked after founderA refinement',
                        });
                        throw err;
                      }
                    },
                    bus,
                  );
                } catch (err) {
                  outerTx.recordPostRollbackDeniedAudit?.({
                    companyId: companyA.companyId,
                    principalId: userA2,
                    operation: 'PublishCapability',
                    targetType: 'pg_h10c_obj_wrap_outer_cmd_a2_must_not_write',
                    targetId: 'pg-obj-wrap-outer-cmd-a2',
                    reason: 'Outer command for userA2 must be blocked after founderA refinement',
                  });
                  throw err;
                }
                return { result: 'unreachable' };
              },
            });
          } catch (err) {
            setOuterSameA1({
              companyId: companyA.companyId,
              principalId: companyA.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'pg_h10c_obj_wrap_outer_a1_allowed',
              targetId: 'pg-obj-wrap-outer-a1',
              reason: 'Same-principal outer wrapper for founderA remains allowed after refinement',
            });
            throw err;
          }
        },
        bus,
      ).catch((err: unknown) => err);

      expect(caughtH10cObjWrap).toBe(objErr1);
      expect(wasDeniedAuditRecorded(objErr1)).toBe(true);
      const h10cObjWrapDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) =>
          r.target_type === 'pg_h10c_obj_wrap_inner_null' ||
          r.target_type === 'pg_h10c_obj_wrap_middle_a1_refine' ||
          r.target_type === 'pg_h10c_obj_wrap_outer_a1_allowed',
      );
      expect(h10cObjWrapDenies).toHaveLength(3);
      expect(h10cObjWrapDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: null,
        target_type: 'pg_h10c_obj_wrap_inner_null',
        target_id: 'pg-obj-wrap-inner-null',
      });
      expect(h10cObjWrapDenies[1]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h10c_obj_wrap_middle_a1_refine',
        target_id: 'pg-obj-wrap-middle-a1',
      });
      expect(h10cObjWrapDenies[2]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h10c_obj_wrap_outer_a1_allowed',
        target_id: 'pg-obj-wrap-outer-a1',
      });
      expect(await queryDenyAudits(pool, companyA.companyId, userA2)).toHaveLength(0);

      // H10c Object Case 2 (PG16, F-004 command-bound refinement): Wrapper-owned tenant-level Error
      // object refined inside CommandBus.execute(companyA, founderA) must block BOTH enclosing outer
      // wrapper AND a subsequent CommandBus.execute(companyA, userA2) (sequential commands avoid PG16
      // company_guard FOR UPDATE self-deadlock).
      const objErr2 = new OpcError('FORBIDDEN', 'PG16 wrapper-owned tenant-level object denial H10c-2');
      const caughtH10cObjCmdWrap = await executeWithDeniedAudit(
        async (setOuterA2) => {
          try {
            return await bus.execute({
              command: 'PublishCapability',
              companyId: companyA.companyId,
              actorPrincipalId: companyA.founderPrincipalId,
              idempotencyKey: 'b541-h10c-obj-cmd-inner-a1',
              payload: { case: 'H10c-obj-cmd-inner-a1' },
              handler: async (innerTx) => {
                try {
                  await executeWithDeniedAudit(async (setInnerNull) => {
                    setInnerNull({
                      companyId: companyA.companyId,
                      principalId: null,
                      operation: 'PublishCapability',
                      targetType: 'pg_h10c_obj_cmd_inner_null',
                      targetId: 'pg-obj-cmd-inner-null',
                      reason: 'PG16 wrapper-owned tenant-level object denial inside command',
                    });
                    throw objErr2;
                  }, bus);
                } catch (err) {
                  innerTx.recordPostRollbackDeniedAudit?.({
                    companyId: companyA.companyId,
                    principalId: companyA.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: 'pg_h10c_obj_cmd_inner_a1_refine',
                    targetId: 'pg-obj-cmd-inner-a1',
                    reason: 'PG16 authenticated command refines null object origin to founderA',
                  });
                  throw err;
                }
                return { result: 'unreachable' };
              },
            });
          } catch (err) {
            setOuterA2({
              companyId: companyA.companyId,
              principalId: userA2,
              operation: 'PublishCapability',
              targetType: 'pg_h10c_obj_cmd_outer_wrap_a2_must_not_write',
              targetId: 'pg-obj-cmd-outer-wrap-a2',
              reason: 'Outer wrapper for userA2 must be blocked after command refinement',
            });
            throw err;
          }
        },
        bus,
      ).catch((err: unknown) => err);

      expect(caughtH10cObjCmdWrap).toBe(objErr2);
      expect(wasDeniedAuditRecorded(objErr2)).toBe(true);

      const caughtH10cObjCmdSubsequent = await bus
        .execute({
          command: 'PublishCapability',
          companyId: companyA.companyId,
          actorPrincipalId: userA2,
          idempotencyKey: 'b541-h10c-obj-cmd-outer-a2',
          payload: { case: 'H10c-obj-cmd-outer-a2' },
          handler: async (outerTx) => {
            outerTx.recordPostRollbackDeniedAudit?.({
              companyId: companyA.companyId,
              principalId: userA2,
              operation: 'PublishCapability',
              targetType: 'pg_h10c_obj_cmd_outer_cmd_a2_must_not_write',
              targetId: 'pg-obj-cmd-outer-cmd-a2',
              reason: 'Subsequent command for userA2 must be blocked after founderA refinement',
            });
            throw objErr2;
          },
        })
        .catch((err: unknown) => err);

      expect(caughtH10cObjCmdSubsequent).toBe(objErr2);
      const h10cObjCmdDenies = (await queryDenyAudits(pool, companyA.companyId)).filter(
        (r) =>
          r.target_type === 'pg_h10c_obj_cmd_inner_null' ||
          r.target_type === 'pg_h10c_obj_cmd_inner_a1_refine',
      );
      expect(h10cObjCmdDenies).toHaveLength(2);
      expect(h10cObjCmdDenies[0]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: null,
        target_type: 'pg_h10c_obj_cmd_inner_null',
        target_id: 'pg-obj-cmd-inner-null',
      });
      expect(h10cObjCmdDenies[1]).toMatchObject({
        company_id: companyA.companyId,
        principal_id: companyA.founderPrincipalId,
        target_type: 'pg_h10c_obj_cmd_inner_a1_refine',
        target_id: 'pg-obj-cmd-inner-a1',
      });
      expect(await queryDenyAudits(pool, companyA.companyId, userA2)).toHaveLength(0);

      // H11a (PG16, F-002 wrapper catch boundary): Two overlapping branches from different origins
      // (companyA/founderA and companyB/founderB) reject with 'OVERLAP_PRIM_FORBIDDEN' in BOTH
      // settlement orders (A_THEN_B and B_THEN_A). Both inner branch rows are preserved, NO 3rd row
      // is written for A, B, or C, and unresolved ambiguity propagates upward.
      for (const order of ['A_THEN_B', 'B_THEN_A'] as const) {
        let markAEntered!: () => void;
        const aEntered = new Promise<void>((r) => {
          markAEntered = r;
        });
        let markBEntered!: () => void;
        const bEntered = new Promise<void>((r) => {
          markBEntered = r;
        });
        let releaseA!: () => void;
        const aRelease = new Promise<void>((r) => {
          releaseA = r;
        });
        let releaseB!: () => void;
        const bRelease = new Promise<void>((r) => {
          releaseB = r;
        });
        const topFallbackH11a = vi.fn(() => ({
          companyId: companyA.companyId,
          principalId: companyA.founderPrincipalId,
          operation: 'PublishCapability',
          targetType: `pg_h11a_top_fallback_must_not_run_${order}`,
          reason: 'Top fallback must not write duplicate row on ambiguous primitive',
        }));

        const caughtH11a = await executeWithDeniedAudit(
          async () =>
            await executeWithDeniedAudit(
              async (setGrandOuterC) => {
                try {
                  return await executeWithDeniedAudit(
                    async (setOuterB) => {
                      try {
                        return await executeWithDeniedAudit(async (setMiddleA) => {
                          const branchA = bus.execute({
                            command: 'PublishCapability',
                            companyId: companyA.companyId,
                            actorPrincipalId: companyA.founderPrincipalId,
                            idempotencyKey: `b541-h11a-${order}-a`,
                            payload: { case: `H11a-${order}-A` },
                            handler: async (tx) => {
                              markAEntered();
                              await aRelease;
                              tx.recordPostRollbackDeniedAudit?.({
                                companyId: companyA.companyId,
                                principalId: companyA.founderPrincipalId,
                                operation: 'PublishCapability',
                                targetType: `pg_h11a_branch_a_${order}`,
                                targetId: `pg-branch-a-${order}`,
                                reason: 'PG16 Branch A primitive denial',
                              });
                              throw 'OVERLAP_PRIM_FORBIDDEN';
                            },
                          });
                          const branchB = bus.execute({
                            command: 'PublishCapability',
                            companyId: companyB.companyId,
                            actorPrincipalId: companyB.founderPrincipalId,
                            idempotencyKey: `b541-h11a-${order}-b`,
                            payload: { case: `H11a-${order}-B` },
                            handler: async (tx) => {
                              markBEntered();
                              await bRelease;
                              tx.recordPostRollbackDeniedAudit?.({
                                companyId: companyB.companyId,
                                principalId: companyB.founderPrincipalId,
                                operation: 'PublishCapability',
                                targetType: `pg_h11a_branch_b_${order}`,
                                targetId: `pg-branch-b-${order}`,
                                reason: 'PG16 Branch B primitive denial',
                              });
                              throw 'OVERLAP_PRIM_FORBIDDEN';
                            },
                          });

                          await Promise.all([aEntered, bEntered]);
                          if (order === 'A_THEN_B') {
                            releaseA();
                            await Promise.allSettled([branchA]);
                            releaseB();
                            await Promise.allSettled([branchB]);
                          } else {
                            releaseB();
                            await Promise.allSettled([branchB]);
                            releaseA();
                            await Promise.allSettled([branchA]);
                          }

                          setMiddleA({
                            companyId: companyA.companyId,
                            principalId: companyA.founderPrincipalId,
                            operation: 'PublishCapability',
                            targetType: `pg_h11a_middle_a_must_not_write_${order}`,
                            reason: 'Ambiguous multi-origin wrapper stage for A must fail closed',
                          });
                          throw 'OVERLAP_PRIM_FORBIDDEN';
                        }, bus);
                      } catch (err) {
                        setOuterB({
                          companyId: companyB.companyId,
                          principalId: companyB.founderPrincipalId,
                          operation: 'PublishCapability',
                          targetType: `pg_h11a_outer_b_must_not_write_${order}`,
                          reason: 'Ambiguous multi-origin outer wrapper stage for B must fail closed',
                        });
                        throw err;
                      }
                    },
                    bus,
                  );
                } catch (err) {
                  setGrandOuterC({
                    companyId: companyC.companyId,
                    principalId: companyC.founderPrincipalId,
                    operation: 'PublishCapability',
                    targetType: `pg_h11a_grand_outer_c_must_not_write_${order}`,
                    reason: 'Ambiguous multi-origin grand-outer stage for C must fail closed',
                  });
                  throw err;
                }
              },
              bus,
            ),
          bus,
          topFallbackH11a,
        ).catch((err: unknown) => err);

        expect(caughtH11a).toBe('OVERLAP_PRIM_FORBIDDEN');
        expect(topFallbackH11a).not.toHaveBeenCalled();
        expect(
          (await queryDenyAudits(pool, companyA.companyId)).filter(
            (r) => r.target_type === `pg_h11a_branch_a_${order}`,
          ),
        ).toHaveLength(1);
        expect(
          (await queryDenyAudits(pool, companyB.companyId)).filter(
            (r) => r.target_type === `pg_h11a_branch_b_${order}`,
          ),
        ).toHaveLength(1);
        expect(
          (await queryDenyAudits(pool, companyA.companyId)).filter(
            (r) => r.target_type === `pg_h11a_middle_a_must_not_write_${order}`,
          ),
        ).toHaveLength(0);
        expect(
          (await queryDenyAudits(pool, companyB.companyId)).filter(
            (r) => r.target_type === `pg_h11a_outer_b_must_not_write_${order}`,
          ),
        ).toHaveLength(0);
        expect(await queryDenyAudits(pool, companyC.companyId)).toHaveLength(0);
      }

      // H11b (PG16, F-002 command catch boundary): Outer bus.execute(companyA, founderA) runs two
      // overlapping nested branches (executeWithDeniedAudit for companyA/founderA + bus.execute for
      // companyB/founderB -> zero PG company_guard deadlock) settling with 'OVERLAP_CMD_FORBIDDEN'
      // in BOTH settlement orders (A_THEN_B and B_THEN_A). Both inner branch rows are preserved,
      // 0 outer command rows are written, and enclosing wrappers also fail closed.
      for (const order of ['A_THEN_B', 'B_THEN_A'] as const) {
        let markAEntered!: () => void;
        const aEntered = new Promise<void>((r) => {
          markAEntered = r;
        });
        let markBEntered!: () => void;
        const bEntered = new Promise<void>((r) => {
          markBEntered = r;
        });
        let releaseA!: () => void;
        const aRelease = new Promise<void>((r) => {
          releaseA = r;
        });
        let releaseB!: () => void;
        const bRelease = new Promise<void>((r) => {
          releaseB = r;
        });

        const caughtH11b = await executeWithDeniedAudit(
          async (setGrandOuterB) => {
            try {
              return await executeWithDeniedAudit(
                async (setOuterA) => {
                  try {
                    return await bus.execute({
                      command: 'PublishCapability',
                      companyId: companyA.companyId,
                      actorPrincipalId: companyA.founderPrincipalId,
                      idempotencyKey: `b541-h11b-${order}-outer`,
                      payload: { case: `H11b-${order}-outer` },
                      handler: async (outerTx) => {
                        const branchA = executeWithDeniedAudit(async (setBranchA) => {
                          markAEntered();
                          await aRelease;
                          setBranchA({
                            companyId: companyA.companyId,
                            principalId: companyA.founderPrincipalId,
                            operation: 'PublishCapability',
                            targetType: `pg_h11b_branch_a_${order}`,
                            targetId: `pg-cmd-branch-a-${order}`,
                            reason: 'PG16 nested branch A primitive denial',
                          });
                          throw 'OVERLAP_CMD_FORBIDDEN';
                        }, bus);
                        const branchB = bus.execute({
                          command: 'PublishCapability',
                          companyId: companyB.companyId,
                          actorPrincipalId: companyB.founderPrincipalId,
                          idempotencyKey: `b541-h11b-${order}-b`,
                          payload: { case: `H11b-${order}-B` },
                          handler: async (tx) => {
                            markBEntered();
                            await bRelease;
                            tx.recordPostRollbackDeniedAudit?.({
                              companyId: companyB.companyId,
                              principalId: companyB.founderPrincipalId,
                              operation: 'PublishCapability',
                              targetType: `pg_h11b_branch_b_${order}`,
                              targetId: `pg-cmd-branch-b-${order}`,
                              reason: 'PG16 nested command branch B primitive denial',
                            });
                            throw 'OVERLAP_CMD_FORBIDDEN';
                          },
                        });

                        await Promise.all([aEntered, bEntered]);
                        if (order === 'A_THEN_B') {
                          releaseA();
                          await Promise.allSettled([branchA]);
                          releaseB();
                          await Promise.allSettled([branchB]);
                        } else {
                          releaseB();
                          await Promise.allSettled([branchB]);
                          releaseA();
                          await Promise.allSettled([branchA]);
                        }

                        outerTx.recordPostRollbackDeniedAudit?.({
                          companyId: companyA.companyId,
                          principalId: companyA.founderPrincipalId,
                          operation: 'PublishCapability',
                          targetType: `pg_h11b_outer_cmd_must_not_write_${order}`,
                          reason: 'Ambiguous outer command stage must fail closed',
                        });
                        throw 'OVERLAP_CMD_FORBIDDEN';
                      },
                    });
                  } catch (err) {
                    setOuterA({
                      companyId: companyA.companyId,
                      principalId: companyA.founderPrincipalId,
                      operation: 'PublishCapability',
                      targetType: `pg_h11b_outer_wrapper_a_must_not_write_${order}`,
                      reason: 'Enclosing wrapper A must also receive unresolved multi-origin ambiguity',
                    });
                    throw err;
                  }
                },
                bus,
              );
            } catch (err) {
              setGrandOuterB({
                companyId: companyB.companyId,
                principalId: companyB.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: `pg_h11b_grand_outer_wrapper_b_must_not_write_${order}`,
                reason: 'Grand-outer wrapper B must also receive unresolved multi-origin ambiguity',
              });
              throw err;
            }
          },
          bus,
        ).catch((err: unknown) => err);

        expect(caughtH11b).toBe('OVERLAP_CMD_FORBIDDEN');
        expect(
          (await queryDenyAudits(pool, companyA.companyId)).filter(
            (r) => r.target_type === `pg_h11b_branch_a_${order}`,
          ),
        ).toHaveLength(1);
        expect(
          (await queryDenyAudits(pool, companyB.companyId)).filter(
            (r) => r.target_type === `pg_h11b_branch_b_${order}`,
          ),
        ).toHaveLength(1);
        expect(
          (await queryDenyAudits(pool, companyA.companyId)).filter(
            (r) =>
              r.target_type === `pg_h11b_outer_cmd_must_not_write_${order}` ||
              r.target_type === `pg_h11b_outer_wrapper_a_must_not_write_${order}`,
          ),
        ).toHaveLength(0);
        expect(
          (await queryDenyAudits(pool, companyB.companyId)).filter(
            (r) => r.target_type === `pg_h11b_grand_outer_wrapper_b_must_not_write_${order}`,
          ),
        ).toHaveLength(0);
      }

      // H11c (PG16, F-002 same-origin deduplication): Two overlapping branches of the SAME
      // { companyA, founderA } both rejecting 'SAME_ORIGIN_PRIM' deduplicate to 1 unambiguous origin
      // at BOTH wrapper and command boundaries, so explicit outer stages for { companyA, founderA } commit.
      const outerFallbackH11cWrapper = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h11c_wrap_fallback_must_not_run',
        reason: 'Fallback must not write duplicate row',
      }));
      const caughtH11cWrapper = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(async (setWrapperA) => {
            const b1 = bus.execute({
              command: 'PublishCapability',
              companyId: companyA.companyId,
              actorPrincipalId: companyA.founderPrincipalId,
              idempotencyKey: 'b541-h11c-wrap-1',
              payload: { case: 'H11c-wrap-1' },
              handler: async (tx) => {
                tx.recordPostRollbackDeniedAudit?.({
                  companyId: companyA.companyId,
                  principalId: companyA.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h11c_wrap_branch_1',
                  targetId: 'pg-wrap-1',
                  reason: 'PG16 same-origin branch 1',
                });
                throw 'SAME_ORIGIN_PRIM';
              },
            });
            const b2 = executeWithDeniedAudit(async (setB2) => {
              setB2({
                companyId: companyA.companyId,
                principalId: companyA.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'pg_h11c_wrap_branch_2',
                targetId: 'pg-wrap-2',
                reason: 'PG16 same-origin branch 2',
              });
              throw 'SAME_ORIGIN_PRIM';
            }, bus);
            await Promise.allSettled([b1, b2]);
            setWrapperA({
              companyId: companyA.companyId,
              principalId: companyA.founderPrincipalId,
              operation: 'PublishCapability',
              targetType: 'pg_h11c_wrap_outer_a_allowed',
              targetId: 'pg-wrap-outer',
              reason: 'Unambiguous same-origin explicit wrapper stage succeeds on PG16',
            });
            throw 'SAME_ORIGIN_PRIM';
          }, bus),
        bus,
        outerFallbackH11cWrapper,
      ).catch((err: unknown) => err);

      expect(caughtH11cWrapper).toBe('SAME_ORIGIN_PRIM');
      expect(outerFallbackH11cWrapper).not.toHaveBeenCalled();
      expect(
        (await queryDenyAudits(pool, companyA.companyId))
          .filter(
            (r) =>
              r.target_type === 'pg_h11c_wrap_branch_1' ||
              r.target_type === 'pg_h11c_wrap_branch_2' ||
              r.target_type === 'pg_h11c_wrap_outer_a_allowed',
          )
          .map((r) => r.target_type)
          .sort(),
      ).toEqual([
        'pg_h11c_wrap_branch_1',
        'pg_h11c_wrap_branch_2',
        'pg_h11c_wrap_outer_a_allowed',
      ]);

      const outerFallbackH11cCmd = vi.fn(() => ({
        companyId: companyA.companyId,
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
        targetType: 'pg_h11c_cmd_fallback_must_not_run',
        reason: 'Fallback must not write duplicate row',
      }));
      const caughtH11cCmd = await executeWithDeniedAudit(
        async () =>
          await bus.execute({
            command: 'PublishCapability',
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b541-h11c-cmd-outer',
            payload: { case: 'H11c-cmd-outer' },
            handler: async (outerTx) => {
              const b1 = executeWithDeniedAudit(async (setB1) => {
                setB1({
                  companyId: companyA.companyId,
                  principalId: companyA.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h11c_cmd_branch_1',
                  targetId: 'pg-cmd-1',
                  reason: 'PG16 same-origin nested branch 1',
                });
                throw 'SAME_ORIGIN_PRIM';
              }, bus);
              const b2 = executeWithDeniedAudit(async (setB2) => {
                setB2({
                  companyId: companyA.companyId,
                  principalId: companyA.founderPrincipalId,
                  operation: 'PublishCapability',
                  targetType: 'pg_h11c_cmd_branch_2',
                  targetId: 'pg-cmd-2',
                  reason: 'PG16 same-origin nested branch 2',
                });
                throw 'SAME_ORIGIN_PRIM';
              }, bus);
              await Promise.allSettled([b1, b2]);
              outerTx.recordPostRollbackDeniedAudit?.({
                companyId: companyA.companyId,
                principalId: companyA.founderPrincipalId,
                operation: 'PublishCapability',
                targetType: 'pg_h11c_cmd_outer_a_allowed',
                targetId: 'pg-cmd-outer',
                reason: 'Unambiguous same-origin explicit outer command stage succeeds on PG16',
              });
              throw 'SAME_ORIGIN_PRIM';
            },
          }),
        bus,
        outerFallbackH11cCmd,
      ).catch((err: unknown) => err);

      expect(caughtH11cCmd).toBe('SAME_ORIGIN_PRIM');
      expect(outerFallbackH11cCmd).not.toHaveBeenCalled();
      expect(
        (await queryDenyAudits(pool, companyA.companyId))
          .filter(
            (r) =>
              r.target_type === 'pg_h11c_cmd_branch_1' ||
              r.target_type === 'pg_h11c_cmd_branch_2' ||
              r.target_type === 'pg_h11c_cmd_outer_a_allowed',
          )
          .map((r) => r.target_type)
          .sort(),
      ).toEqual([
        'pg_h11c_cmd_branch_1',
        'pg_h11c_cmd_branch_2',
        'pg_h11c_cmd_outer_a_allowed',
      ]);

      // Exact total across H1 (1 B) + H2 (2 A) + H3 (2 A) + H4a (2 A) + H4b (1 A) + H4c (1 A) +
      // H5a (2 A) + H5b (2 A) + H5c (1 A + 2 B) + H6a (2 A) + H6b (2 A) + H7 (1 A) + H8 (2 A) +
      // H9a (1 A) + H9b (1 A) + H10a (1 A) + H10b (7 A) + H10c (7 A) + H11a (2 A + 2 B) +
      // H11b (2 A + 2 B) + H11c (6 A)
      // = 53 rows total (46 for companyA, 7 for companyB, 0 for companyC)
      expect(await queryDenyAudits(pool, companyA.companyId)).toHaveLength(46);
      expect(await queryDenyAudits(pool, companyB.companyId)).toHaveLength(7);
      expect(await queryDenyAudits(pool, companyC.companyId)).toHaveLength(0);
    });
  });

  it('Test I (PG16): BLK-E02 POST /api/tasks preserves 403 + durable DENY audit for unauthorized callers and rejects caller-supplied taskId/stepId with byte-identical 400 VALIDATION_ERROR without cross-tenant 409 oracle or DENY audit corruption', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'BLK-E02 Deny Audit Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'blke02-i-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'BLK-E02 Deny Audit Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'blke02-i-boot-b',
      });

      const readOnlyUser = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'blke02-i-readonly-a',
        kind: 'human',
        name: 'Read-Only Auditor A',
        orgId: companyA.rootOrgId,
        permissions: ['view.query'],
        issueApiToken: true,
        tokenLabel: 'blke02-i-readonly-tok',
      });

      const foreignTask = await createTask(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'blke02-i-foreign-task-b',
        title: 'Tenant B Private Task',
        steps: [{ stepKey: 's1', title: 'Private Step', executionTier: 'T1' }],
      });
      const foreignTaskId = foreignTask.result.taskId;
      const foreignStepId = foreignTask.result.steps[0]!.stepId;
      const absentUuid = randomUUID();

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        // 1. Unauthorized POST /api/tasks (valid body without taskId/stepId) -> 403 FORBIDDEN + exact +1 durable DENY audit
        const unauthRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${readOnlyUser.result.apiToken!}` },
          payload: {
            title: 'Unauthorized Task Creation',
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-i-unauth-create',
          },
        });
        expect(unauthRes.statusCode).toBe(403);
        expect(unauthRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        const deniesAfterUnauth = await queryDenyAudits(pool, companyA.companyId);
        expect(deniesAfterUnauth).toHaveLength(1);
        expect(deniesAfterUnauth[0]).toMatchObject({
          principal_id: readOnlyUser.result.principalId,
          operation: 'CreateTask',
          decision: 'DENY',
        });
        expect(await queryDenyAudits(pool, companyB.companyId)).toHaveLength(0);

        // 2. Authorized caller supplying foreign vs absent taskId or stepId -> byte-identical 400 VALIDATION_ERROR, zero 409 oracle, zero DENY audit corruption
        const authForeignTask = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            taskId: foreignTaskId,
            title: 'Caller Supplied Foreign TaskId',
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-i-auth-task-f',
          },
        });
        const authAbsentTask = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            taskId: absentUuid,
            title: 'Caller Supplied Absent TaskId',
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-i-auth-task-a',
          },
        });
        expect(authForeignTask.statusCode).toBe(400);
        expect(authAbsentTask.statusCode).toBe(400);
        expect(authForeignTask.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(authForeignTask.body).toBe(authAbsentTask.body);

        const authForeignStep = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            title: 'Caller Supplied Foreign StepId',
            steps: [{ stepId: foreignStepId, stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-i-auth-step-f',
          },
        });
        const authAbsentStep = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            title: 'Caller Supplied Absent StepId',
            steps: [{ stepId: absentUuid, stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-i-auth-step-a',
          },
        });
        expect(authForeignStep.statusCode).toBe(400);
        expect(authAbsentStep.statusCode).toBe(400);
        expect(authForeignStep.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(authForeignStep.body).toBe(authAbsentStep.body);

        // 3. Unauthorized caller supplying foreign vs absent taskId -> byte-identical 400 VALIDATION_ERROR without leaking 409 or corrupting DENY audit
        const unauthForeignTask = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${readOnlyUser.result.apiToken!}` },
          payload: {
            taskId: foreignTaskId,
            title: 'Unauthorized Foreign TaskId',
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-i-unauth-task-f',
          },
        });
        const unauthAbsentTask = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${readOnlyUser.result.apiToken!}` },
          payload: {
            taskId: absentUuid,
            title: 'Unauthorized Absent TaskId',
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-i-unauth-task-a',
          },
        });
        expect(unauthForeignTask.statusCode).toBe(400);
        expect(unauthAbsentTask.statusCode).toBe(400);
        expect(unauthForeignTask.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(unauthForeignTask.body).toBe(unauthAbsentTask.body);

        // 4. Valid authorized POST /api/tasks succeeds 201 and DENY audit log remains strictly uncorrupted (exact 1 row in A, 0 in B)
        const okRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            title: 'Clean Server-Minted Task',
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-i-auth-ok',
          },
        });
        expect(okRes.statusCode).toBe(201);
        expect(await queryDenyAudits(pool, companyA.companyId)).toHaveLength(1);
        expect(await queryDenyAudits(pool, companyB.companyId)).toHaveLength(0);
      } finally {
        await app.close();
      }
    });
  });
});
