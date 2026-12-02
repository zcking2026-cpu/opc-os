import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  DR_RECONCILIATION_FEEDS,
  type DrReconciliationFeed,
  type ReplayTraceCall,
} from '../../packages/domain/src/index.js';
import {
  addLineageEdge,
  promoteMemory,
  proposeMemory,
  revokeMemoryOrSource,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  LocalArtifactStore,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  approveAction,
  claimStep,
  commitAction,
  createPrincipal,
  createTask,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  reconcileFact,
  recordAttemptOutcome,
  registerArtifact,
  requestGatewaySlot,
  reserveBudget,
  resolveBearerToken,
  settleUsage,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  FileExternalEpochAnchor,
  createEphemeralPgRestoreTarget,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  type CompanyId,
  type OrgId,
  type PrincipalId,
  type TaskId,
} from '../../packages/shared/src/index.js';

type PgPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

interface BootstrappedCliCompany {
  readonly companyId: CompanyId;
  readonly rootOrgId: OrgId;
  readonly founderPrincipalId: PrincipalId;
  readonly founderToken: string;
  readonly t0WorkerPrincipalId: PrincipalId;
  readonly t0WorkerToken: string;
  readonly budgetAccountId: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function pgClockIso(pool: PgPool): Promise<string> {
  const res = await pool.query<{ readonly ts: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts`,
  );
  return res.rows[0]!.ts;
}

async function countDeniedAudits(pool: PgPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1 AND decision = 'DENY'`,
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function countTasks(pool: PgPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.task WHERE company_id = $1',
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function captureLedgerSnapshot(
  pool: PgPool,
  companyIdValue: CompanyId,
): Promise<{
  readonly eventSeq: string;
  readonly commandReceipts: number;
  readonly outboxEvents: number;
  readonly nonQueryAudits: number;
}> {
  const guardRes = await pool.query<{ readonly event_seq: string }>(
    'SELECT event_seq::text FROM opc.company_guard WHERE company_id = $1',
    [companyIdValue],
  );
  const receiptRes = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
    [companyIdValue],
  );
  const outboxRes = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.outbox_event WHERE company_id = $1',
    [companyIdValue],
  );
  const nonQueryAuditRes = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1 AND operation <> 'QueryAuthorizedView'`,
    [companyIdValue],
  );
  return {
    eventSeq: guardRes.rows[0]!.event_seq,
    commandReceipts: Number.parseInt(receiptRes.rows[0]!.cnt, 10),
    outboxEvents: Number.parseInt(outboxRes.rows[0]!.cnt, 10),
    nonQueryAudits: Number.parseInt(nonQueryAuditRes.rows[0]!.cnt, 10),
  };
}

async function expectOpcErrorCode(
  promise: Promise<unknown>,
  expectedCode: OpcError['code'],
): Promise<OpcError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `Expected OpcError(${expectedCode}), got ${String(caught)}`).toBeInstanceOf(
    OpcError,
  );
  const opcError = caught as OpcError;
  expect(opcError.code).toBe(expectedCode);
  return opcError;
}

async function bootstrapViaCli(
  pool: PgPool,
  params: {
    readonly name: string;
    readonly founderName: string;
    readonly capMicroUsd: string;
    readonly maxAgents: number;
    readonly maxRequests?: number;
    readonly idempotencyKey: string;
  },
): Promise<BootstrappedCliCompany> {
  const initRes = await runCli(
    [
      'init',
      '--name',
      params.name,
      '--founder-name',
      params.founderName,
      '--cap-micro-usd',
      params.capMicroUsd,
      '--max-agents',
      String(params.maxAgents),
      '--max-requests',
      String(params.maxRequests ?? 10),
      '--max-queued',
      '20',
      '--max-wait-ms',
      '5000',
      '--idempotency-key',
      params.idempotencyKey,
    ],
    { pool },
  );
  expect(initRes.exitCode, initRes.stderr).toBe(0);
  const parsed = JSON.parse(initRes.stdout) as {
    companyId: CompanyId;
    rootOrgId: OrgId;
    founderPrincipalId: PrincipalId;
    founderToken: string | null;
    t0WorkerPrincipalId: PrincipalId;
    t0WorkerToken: string | null;
    budgetAccountId: string;
  };
  expect(parsed.founderToken).toMatch(/^opc_tok_/);
  expect(parsed.t0WorkerToken).toMatch(/^opc_tok_/);
  return {
    companyId: parsed.companyId,
    rootOrgId: parsed.rootOrgId,
    founderPrincipalId: parsed.founderPrincipalId,
    founderToken: parsed.founderToken!,
    t0WorkerPrincipalId: parsed.t0WorkerPrincipalId,
    t0WorkerToken: parsed.t0WorkerToken!,
    budgetAccountId: parsed.budgetAccountId,
  };
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  options: {
    readonly method: 'GET' | 'POST' | 'PUT';
    readonly token?: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: T }> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) {
    headers['authorization'] = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(url, {
    method: options.method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await response.json()) as T;
  return { status: response.status, json };
}

async function writeAndRegisterArtifact(params: {
  readonly bus: CommandBus;
  readonly store: LocalArtifactStore;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId: TaskId;
  readonly logicalId: string;
  readonly content: string;
  readonly idempotencyKey: string;
}): Promise<{
  readonly artifactId: string;
  readonly storageRef: string;
  readonly contentHash: string;
}> {
  const stored = await params.store.writeContent({
    companyId: params.companyId,
    logicalId: params.logicalId,
    bytes: params.content,
  });
  const reg = await registerArtifact(params.bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: params.idempotencyKey,
    taskId: params.taskId,
    logicalId: params.logicalId,
    contentHash: stored.contentHash,
    storageRef: stored.storageRef,
    byteLength: stored.byteLength,
    mediaType: 'text/plain',
  });
  return {
    artifactId: reg.result.artifactId,
    storageRef: reg.result.storageRef,
    contentHash: reg.result.contentHash,
  };
}

describe('Phase 4 End-to-End Acceptance Suite (OPC OS M4 v1.0: G21, G22, FT-18, FT-20, H13)', () => {
  it(
    'Scenario 1 — Limited Real Business Operations, Five-State Revenue Separation, Read-Only Attribution & Safe Product Exit (G22, FT-20, PROD-10..11, DOP-02, PERF-01..02, DBG-T12)',
    async () => {
      const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-p4-s1-'));
      try {
        await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
          const seeded = await bootstrapViaCli(pool, {
            name: 'Phase 4 Scenario 1 Commercial Corp',
            founderName: 'S1 Founder',
            capMicroUsd: '30000000',
            maxAgents: 10,
            maxRequests: 10,
            idempotencyKey: 'p4-e2e-s1-init',
          });
          const bus = new CommandBus(pool);
          const artifactStore = new LocalArtifactStore(tempStoreDir);

          // Independent human verifier/reconciler + over-granted worker agent (structural guards must still block!)
          const reconciler = await createPrincipal(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            orgId: seeded.rootOrgId,
            kind: 'human',
            name: 'S1 Independent Reconciler',
            permissions: ['step.verify', 'action.reconcile', 'capability.publish', 'view.query'],
            issueApiToken: true,
            idempotencyKey: 'p4-s1-reconciler',
          });
          const workerAgent = await createPrincipal(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            orgId: seeded.rootOrgId,
            kind: 'agent',
            name: 'S1 Delivery & Sales Agent',
            permissions: [
              'org.request.route',
              'step.claim',
              'step.result.submit',
              'step.verify',
              'action.reconcile',
              'capability.publish',
              'view.query',
            ],
            issueApiToken: true,
            idempotencyKey: 'p4-s1-agent',
          });

          const founderToken = seeded.founderToken;
          const reconcilerToken = reconciler.result.apiToken!;
          const agentToken = workerAgent.result.apiToken!;

          const app = createOpcServer({ pool, bus, artifactStore });
          try {
            const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

            // 1. Seed a real artifact for immutable ProductVersion + Fulfillment
            const seedEnv = await openEnvelope(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s1-env',
              accountId: seeded.budgetAccountId,
              label: 'S1 Operations Envelope',
              capMicroUsd: microUsd(5_000_000n),
            });
            const seedTask = await createTask(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s1-task-seed',
              title: 'S1 Deliverable Build & Cohort Seed',
              envelopeId: seedEnv.result.envelopeId,
              steps: [{ stepKey: 'build', title: 'Build Release Bundle', executionTier: 'T1' }],
            });
            const prodArtifact = await writeAndRegisterArtifact({
              bus,
              store: artifactStore,
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              taskId: seedTask.result.taskId,
              logicalId: 'product/core-v1-bundle',
              content: 'core-ai-ops-release-v1.0.0',
              idempotencyKey: 'p4-s1-art-prod',
            });

            // 2. Project lifecycle + Product (DEVELOPMENT -> OPERATING after ProductVersion) + Customer + immutable Order (USD exp 2)
            const projCreate = await httpJson<{
              projectId: string;
              state: string;
              version: number;
            }>(`${baseUrl}/api/business/projects`, {
              method: 'POST',
              token: agentToken,
              body: {
                name: 'Q1 Commercial Launch',
                goalRef: 'goal:q1-launch',
                acceptanceRef: 'acc:q1-launch',
                idempotencyKey: 'p4-s1-proj-create',
              },
            });
            expect(projCreate.status).toBe(201);
            expect(projCreate.json.state).toBe('PROPOSED');

            const projActive = await httpJson<{ state: string; version: number }>(
              `${baseUrl}/api/business/projects/${projCreate.json.projectId}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'ACTIVE',
                  expectedVersion: projCreate.json.version,
                  idempotencyKey: 'p4-s1-proj-active',
                },
              },
            );
            expect(projActive.status).toBe(200);
            expect(projActive.json.state).toBe('ACTIVE');

            const prod1Create = await httpJson<{
              productId: string;
              state: string;
              version: number;
            }>(`${baseUrl}/api/business/products`, {
              method: 'POST',
              token: founderToken,
              body: {
                name: 'OPC Core v1',
                maintenanceRef: 'runbook:opc-core-v1',
                idempotencyKey: 'p4-s1-prod1-create',
              },
            });
            expect(prod1Create.status).toBe(201);
            expect(prod1Create.json.state).toBe('DEVELOPMENT');
            const prod1Id = prod1Create.json.productId;

            // Cannot move DEVELOPMENT -> OPERATING without an immutable ProductVersion
            const prodNoVerFail = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/business/products/${prod1Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'OPERATING',
                  expectedVersion: 1,
                  idempotencyKey: 'p4-s1-prod1-nover-fail',
                },
              },
            );
            expect(prodNoVerFail.status).toBe(400);
            expect(prodNoVerFail.json.error.code).toBe('VALIDATION_ERROR');

            const pv1Res = await httpJson<{ version: number; artifactVersionId: string }>(
              `${baseUrl}/api/business/products/${prod1Id}/versions`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  artifactVersionId: prodArtifact.artifactId,
                  releaseDecisionRef: 'rel:opc-core-1.0',
                  verificationRef: 'verif:opc-core-1.0',
                  idempotencyKey: 'p4-s1-prod1-pv1',
                },
              },
            );
            expect(pv1Res.status).toBe(201);
            expect(pv1Res.json.version).toBe(1);

            const prod1Operating = await httpJson<{
              state: string;
              version: number;
              updatedAtIso: string;
            }>(`${baseUrl}/api/business/products/${prod1Id}/transition`, {
              method: 'POST',
              token: founderToken,
              body: {
                targetState: 'OPERATING',
                expectedVersion: 1,
                idempotencyKey: 'p4-s1-prod1-op',
              },
            });
            expect(prod1Operating.status).toBe(200);
            expect(prod1Operating.json.state).toBe('OPERATING');
            expect(prod1Operating.json.version).toBe(2);

            // Closing the Project MUST NEVER close or modify the Product!
            const projClosed = await httpJson<{ state: string; version: number }>(
              `${baseUrl}/api/business/projects/${projCreate.json.projectId}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'CLOSED',
                  expectedVersion: projActive.json.version,
                  idempotencyKey: 'p4-s1-proj-close',
                },
              },
            );
            expect(projClosed.status).toBe(200);
            expect(projClosed.json.state).toBe('CLOSED');

            const prodListAfterProjClose = await httpJson<{
              products: Array<{ productId: string; state: string; version: number; updatedAtIso: string }>;
            }>(`${baseUrl}/api/business/products`, {
              method: 'GET',
              token: founderToken,
            });
            expect(prodListAfterProjClose.status).toBe(200);
            const checkedProd1 = prodListAfterProjClose.json.products.find(
              (p) => p.productId === prod1Id,
            );
            expect(checkedProd1).toMatchObject({
              productId: prod1Id,
              state: 'OPERATING',
              version: 2,
              updatedAtIso: prod1Operating.json.updatedAtIso,
            });

            // Customer & immutable Order (USD, exp 2)
            const custRes = await httpJson<{ customerId: string }>(
              `${baseUrl}/api/business/customers`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_p4_s1',
                  externalKey: 'cus_p4_s1',
                  displayName: 'Acme Enterprise',
                  rightsRef: 'rights:acme-e2e',
                  idempotencyKey: 'p4-s1-cust',
                },
              },
            );
            expect(custRes.status).toBe(201);
            const customerId = custRes.json.customerId;

            const ordRes = await httpJson<{
              orderId: string;
              currency: string;
              currencyExponent: number;
            }>(`${baseUrl}/api/business/orders`, {
              method: 'POST',
              token: founderToken,
              body: {
                customerId,
                provider: 'stripe',
                providerAccount: 'acct_p4_s1',
                externalKey: 'ord_p4_s1_usd',
                currency: 'USD',
                currencyExponent: 2,
                idempotencyKey: 'p4-s1-ord-usd',
              },
            });
            expect(ordRes.status).toBe(201);
            expect(ordRes.json.currency).toBe('USD');
            expect(ordRes.json.currencyExponent).toBe(2);
            const orderId = ordRes.json.orderId;

            // 3. Agent blocked 403 from forging commitment (DOP-02)
            const agentForgeComm = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/business/commitments`,
              {
                method: 'POST',
                token: agentToken,
                body: {
                  customerId,
                  orderId,
                  productId: prod1Id,
                  productVersion: 1,
                  scopeRef: 'scope:forged',
                  requiredScopeParts: ['part-a', 'part-b'],
                  acceptanceRef: 'acc:forged',
                  authorizationRef: 'agent:chat-promise',
                  idempotencyKey: 'p4-s1-agent-comm-deny',
                },
              },
            );
            expect(agentForgeComm.status).toBe(403);
            expect(agentForgeComm.json.error.code).toBe('FORBIDDEN');

            // Founder authorizes CustomerCommitment requiring 2 scope parts ['part-a', 'part-b']
            const comm1Res = await httpJson<{
              commitmentId: string;
              state: string;
              version: number;
              requiredScopeParts: string[];
            }>(`${baseUrl}/api/business/commitments`, {
              method: 'POST',
              token: founderToken,
              body: {
                customerId,
                orderId,
                productId: prod1Id,
                productVersion: 1,
                scopeRef: 'scope:enterprise-rollout',
                requiredScopeParts: ['part-a', 'part-b'],
                acceptanceRef: 'acc:enterprise-rollout',
                authorizationRef: 'contract:founder-e2e-001',
                idempotencyKey: 'p4-s1-comm1',
              },
            });
            expect(comm1Res.status).toBe(201);
            expect(comm1Res.json.state).toBe('OPEN');
            expect(comm1Res.json.requiredScopeParts).toEqual(['part-a', 'part-b']);
            const comm1Id = comm1Res.json.commitmentId;

            // Agent delivers part-a fulfillment -> self-accept blocked 403 SEPARATION_OF_DUTIES_VIOLATION -> verifier accepts
            const fulPartA1 = await httpJson<{ fulfillmentId: string }>(
              `${baseUrl}/api/business/commitments/${comm1Id}/fulfillments`,
              {
                method: 'POST',
                token: agentToken,
                body: {
                  artifactVersionId: prodArtifact.artifactId,
                  evidenceRef: 'git:commit-part-a-1',
                  scopePartRef: 'part-a',
                  idempotencyKey: 'p4-s1-ful-a1',
                },
              },
            );
            expect(fulPartA1.status).toBe(201);

            const selfAcceptDeny = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/business/fulfillments/${fulPartA1.json.fulfillmentId}/accept`,
              {
                method: 'POST',
                token: agentToken,
                body: {
                  commitmentId: comm1Id,
                  verdict: 'ACCEPTED',
                  evidenceRef: 'self:no',
                  idempotencyKey: 'p4-s1-self-acc-deny',
                },
              },
            );
            expect(selfAcceptDeny.status).toBe(403);
            expect(selfAcceptDeny.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');

            const acceptA1 = await httpJson<{ verdict: string }>(
              `${baseUrl}/api/business/fulfillments/${fulPartA1.json.fulfillmentId}/accept`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  commitmentId: comm1Id,
                  verdict: 'ACCEPTED',
                  evidenceRef: 'qa:part-a-verified',
                  idempotencyKey: 'p4-s1-acc-a1',
                },
              },
            );
            expect(acceptA1.status).toBe(201);
            expect(acceptA1.json.verdict).toBe('ACCEPTED');

            // Duplicate delivery of part-a cannot satisfy part-b (FULFILLED blocked 400 VALIDATION_ERROR)
            const fulPartADup = await httpJson<{ fulfillmentId: string }>(
              `${baseUrl}/api/business/commitments/${comm1Id}/fulfillments`,
              {
                method: 'POST',
                token: agentToken,
                body: {
                  evidenceRef: 'git:commit-part-a-dup',
                  scopePartRef: 'part-a',
                  idempotencyKey: 'p4-s1-ful-a-dup',
                },
              },
            );
            expect(fulPartADup.status).toBe(201);

            const acceptADup = await httpJson<{ verdict: string }>(
              `${baseUrl}/api/business/fulfillments/${fulPartADup.json.fulfillmentId}/accept`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  commitmentId: comm1Id,
                  verdict: 'ACCEPTED',
                  evidenceRef: 'qa:part-a-dup-verified',
                  idempotencyKey: 'p4-s1-acc-a-dup',
                },
              },
            );
            expect(acceptADup.status).toBe(201);

            const comm1Partial = await httpJson<{ state: string; version: number }>(
              `${baseUrl}/api/business/commitments/${comm1Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'PARTIAL',
                  expectedVersion: comm1Res.json.version,
                  idempotencyKey: 'p4-s1-comm1-partial',
                },
              },
            );
            expect(comm1Partial.status).toBe(200);
            expect(comm1Partial.json.state).toBe('PARTIAL');

            const comm1FulfilledBlocked = await httpJson<{
              error: { code: string; details?: { missingScopeParts?: string[] } };
            }>(`${baseUrl}/api/business/commitments/${comm1Id}/transition`, {
              method: 'POST',
              token: founderToken,
              body: {
                targetState: 'FULFILLED',
                expectedVersion: comm1Partial.json.version,
                idempotencyKey: 'p4-s1-comm1-fulfilled-fail',
              },
            });
            expect(comm1FulfilledBlocked.status).toBe(400);
            expect(comm1FulfilledBlocked.json.error.code).toBe('VALIDATION_ERROR');
            expect(comm1FulfilledBlocked.json.error.details?.missingScopeParts).toEqual(['part-b']);

            // Deliver & independently accept part-b -> FULFILLED succeeds
            const fulPartB = await httpJson<{ fulfillmentId: string }>(
              `${baseUrl}/api/business/commitments/${comm1Id}/fulfillments`,
              {
                method: 'POST',
                token: agentToken,
                body: {
                  evidenceRef: 'git:commit-part-b',
                  scopePartRef: 'part-b',
                  idempotencyKey: 'p4-s1-ful-b',
                },
              },
            );
            expect(fulPartB.status).toBe(201);
            const acceptB = await httpJson<{ verdict: string }>(
              `${baseUrl}/api/business/fulfillments/${fulPartB.json.fulfillmentId}/accept`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  commitmentId: comm1Id,
                  verdict: 'ACCEPTED',
                  evidenceRef: 'qa:part-b-verified',
                  idempotencyKey: 'p4-s1-acc-b',
                },
              },
            );
            expect(acceptB.status).toBe(201);

            const comm1Fulfilled = await httpJson<{ state: string; version: number }>(
              `${baseUrl}/api/business/commitments/${comm1Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'FULFILLED',
                  expectedVersion: comm1Partial.json.version,
                  idempotencyKey: 'p4-s1-comm1-fulfilled-ok',
                },
              },
            );
            expect(comm1Fulfilled.status).toBe(200);
            expect(comm1Fulfilled.json.state).toBe('FULFILLED');

            // 4. Five-State Revenue Ledger + Anti-Agent Guard + Correction + EUR isolation + StopCompany Decoupling + DBG-T12
            const estRes = await httpJson<{ fact: { factId: string; kind: string } }>(
              `${baseUrl}/api/revenue/estimates`,
              {
                method: 'POST',
                token: agentToken,
                body: {
                  provider: 'internal',
                  providerAccount: 'pipeline',
                  eventKey: 'p4-s1-est-1',
                  amountMinor: '500000',
                  currency: 'USD',
                  currencyExponent: 2,
                  orderId,
                  evidenceRef: 'crm:pipeline-opp-1',
                  idempotencyKey: 'p4-s1-est-req',
                },
              },
            );
            expect(estRes.status).toBe(201);
            expect(estRes.json.fact.kind).toBe('ESTIMATED');

            // Agent blocked 403 on authoritative REVENUE & CASH_IN
            for (const kind of ['REVENUE', 'CASH_IN'] as const) {
              const deniesBefore = await countDeniedAudits(pool, seeded.companyId);
              const agentFactDeny = await httpJson<{ error: { code: string } }>(
                `${baseUrl}/api/revenue/facts`,
                {
                  method: 'POST',
                  token: agentToken,
                  body: {
                    provider: 'stripe',
                    providerAccount: 'acct_p4_s1',
                    eventKey: `agent-forged-${kind}`,
                    kind,
                    amountMinor: '999999',
                    currency: 'USD',
                    currencyExponent: 2,
                    orderId,
                    evidenceRef: 'agent:self-claim',
                    idempotencyKey: `p4-s1-agent-deny-${kind}`,
                  },
                },
              );
              expect(agentFactDeny.status).toBe(403);
              expect(agentFactDeny.json.error.code).toBe('FORBIDDEN');
              expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(deniesBefore);
            }

            // Reconciler records ORDER -> REVENUE -> CASH_IN -> REFUND + CORRECTION, plus separate EUR fact
            const factOrder = await httpJson<{ fact: { factId: string } }>(
              `${baseUrl}/api/revenue/facts`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_p4_s1',
                  eventKey: 'evt_p4_s1_order',
                  kind: 'ORDER',
                  amountMinor: '120000',
                  currency: 'USD',
                  currencyExponent: 2,
                  orderId,
                  evidenceRef: 'stripe:ord_p4_s1_usd',
                  idempotencyKey: 'p4-s1-fact-order',
                },
              },
            );
            expect(factOrder.status).toBe(201);

            const factRevenue = await httpJson<{ fact: { factId: string } }>(
              `${baseUrl}/api/revenue/facts`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_p4_s1',
                  eventKey: 'evt_p4_s1_rev',
                  kind: 'REVENUE',
                  amountMinor: '100000',
                  currency: 'USD',
                  currencyExponent: 2,
                  orderId,
                  evidenceRef: 'stripe:inv_p4_s1',
                  idempotencyKey: 'p4-s1-fact-rev',
                },
              },
            );
            expect(factRevenue.status).toBe(201);

            const factCashIn = await httpJson<{ fact: { factId: string } }>(
              `${baseUrl}/api/revenue/facts`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_p4_s1',
                  eventKey: 'evt_p4_s1_cashin_1',
                  kind: 'CASH_IN',
                  amountMinor: '80000',
                  currency: 'USD',
                  currencyExponent: 2,
                  orderId,
                  evidenceRef: 'stripe:ch_p4_s1_1',
                  idempotencyKey: 'p4-s1-fact-cashin-1',
                },
              },
            );
            expect(factCashIn.status).toBe(201);

            const factRefund = await httpJson<{ fact: { factId: string } }>(
              `${baseUrl}/api/revenue/facts`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_p4_s1',
                  eventKey: 'evt_p4_s1_refund',
                  kind: 'REFUND',
                  amountMinor: '5000',
                  currency: 'USD',
                  currencyExponent: 2,
                  orderId,
                  evidenceRef: 'stripe:re_p4_s1',
                  idempotencyKey: 'p4-s1-fact-refund',
                },
              },
            );
            expect(factRefund.status).toBe(201);

            const factCorrection = await httpJson<{ fact: { factId: string } }>(
              `${baseUrl}/api/revenue/facts`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_p4_s1',
                  eventKey: 'evt_p4_s1_corr',
                  kind: 'CORRECTION',
                  amountMinor: '-10000',
                  currency: 'USD',
                  currencyExponent: 2,
                  orderId,
                  correctsId: factRevenue.json.fact.factId,
                  targetKind: 'REVENUE',
                  evidenceRef: 'stripe:cn_p4_s1',
                  idempotencyKey: 'p4-s1-fact-corr',
                },
              },
            );
            expect(factCorrection.status).toBe(201);

            const factEur = await httpJson<{ fact: { factId: string } }>(
              `${baseUrl}/api/revenue/facts`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_p4_s1_eu',
                  eventKey: 'evt_p4_s1_eur_rev',
                  kind: 'REVENUE',
                  amountMinor: '40000',
                  currency: 'EUR',
                  currencyExponent: 2,
                  evidenceRef: 'stripe:inv_eu_p4_s1',
                  idempotencyKey: 'p4-s1-fact-eur',
                },
              },
            );
            expect(factEur.status).toBe(201);

            // Rejects replay: evidence ref with 403 FORBIDDEN (DBG-T12)
            const deniesBeforeReplayRev = await countDeniedAudits(pool, seeded.companyId);
            const replayEvidenceDeny = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/revenue/facts`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_p4_s1',
                  eventKey: 'evt_p4_s1_replay_promo',
                  kind: 'REVENUE',
                  amountMinor: '25000',
                  currency: 'USD',
                  currencyExponent: 2,
                  orderId,
                  evidenceRef: 'replay:sim-run-99',
                  idempotencyKey: 'p4-s1-replay-ev-deny',
                },
              },
            );
            expect(replayEvidenceDeny.status).toBe(403);
            expect(replayEvidenceDeny.json.error.code).toBe('FORBIDDEN');
            expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(
              deniesBeforeReplayRev,
            );

            // Independent reconciliation (not_producer SoD: founder reconciles reconciler's fact)
            const recRes = await httpJson<{ status: string }>(
              `${baseUrl}/api/revenue/facts/${factRevenue.json.fact.factId}/reconcile`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  status: 'MATCHED',
                  evidenceRef: 'bank:stmt-p4-s1',
                  idempotencyKey: 'p4-s1-rec-1',
                },
              },
            );
            expect(recRes.status).toBe(201);
            expect(recRes.json.status).toBe('MATCHED');

            // StopCompany -> late CASH_IN STILL succeeds (201) via ReconcileFact!
            const stopForLateCash = await httpJson<{ stopped: boolean; stopEpoch: number }>(
              `${baseUrl}/api/company/stop`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  reason: 'Verify delayed cash-in reconciliation during company stop',
                  idempotencyKey: 'p4-s1-stop-1',
                },
              },
            );
            expect(stopForLateCash.status).toBe(200);
            expect(stopForLateCash.json.stopped).toBe(true);

            const lateCashInRes = await httpJson<{ fact: { factId: string; kind: string } }>(
              `${baseUrl}/api/revenue/facts`,
              {
                method: 'POST',
                token: reconcilerToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_p4_s1',
                  eventKey: 'evt_p4_s1_cashin_late_stopped',
                  kind: 'CASH_IN',
                  amountMinor: '15000',
                  currency: 'USD',
                  currencyExponent: 2,
                  orderId,
                  evidenceRef: 'stripe:ch_p4_s1_late',
                  idempotencyKey: 'p4-s1-fact-cashin-late',
                },
              },
            );
            expect(lateCashInRes.status).toBe(201);
            expect(lateCashInRes.json.fact.kind).toBe('CASH_IN');

            // Multi-currency collapse rejected (400 VALIDATION_ERROR) without FX conversion
            const collapseFail = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/revenue/summary?requireSingleCurrency=1`,
              { method: 'GET', token: founderToken },
            );
            expect(collapseFail.status).toBe(400);
            expect(collapseFail.json.error.code).toBe('VALIDATION_ERROR');

            // Summary HTTP + CLI (--server-url) prove exact BigInt 5 stages per currency (EUR & USD) without mixing
            const summaryAllRes = await httpJson<{
              currencies: Array<{
                currency: string;
                currencyExponent: number;
                estimatedMinor: string;
                contractedMinor: string;
                settledMinor: string;
                receivedMinor: string;
                availableCashMinor: string;
                refundMinor: string;
              }>;
              reconciliationCounts: { matched: number };
            }>(`${baseUrl}/api/revenue/summary`, { method: 'GET', token: founderToken });
            expect(summaryAllRes.status).toBe(200);
            expect(summaryAllRes.json.currencies).toEqual([
              expect.objectContaining({
                currency: 'EUR',
                currencyExponent: 2,
                estimatedMinor: '0',
                contractedMinor: '0',
                settledMinor: '40000',
                receivedMinor: '0',
                availableCashMinor: '0',
              }),
              expect.objectContaining({
                currency: 'USD',
                currencyExponent: 2,
                estimatedMinor: '500000',
                contractedMinor: '120000',
                settledMinor: '90000',
                receivedMinor: '95000',
                refundMinor: '5000',
                availableCashMinor: '90000',
              }),
            ]);
            expect(summaryAllRes.json.reconciliationCounts.matched).toBe(1);

            const cliRevRes = await runCli(
              [
                'business',
                'revenue',
                '--currency',
                'USD',
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(cliRevRes.exitCode, cliRevRes.stderr).toBe(0);
            expect(JSON.parse(cliRevRes.stdout)).toMatchObject({
              currencies: [
                {
                  currency: 'USD',
                  currencyExponent: 2,
                  estimatedMinor: '500000',
                  contractedMinor: '120000',
                  settledMinor: '90000',
                  receivedMinor: '95000',
                  refundMinor: '5000',
                  availableCashMinor: '90000',
                },
              ],
            });

            // Rearm company cleanly before quota/gateway/exit operations
            const rearmAfterStop = await httpJson<{ stopped: boolean }>(
              `${baseUrl}/api/company/rearm`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  expectedStopEpoch: stopForLateCash.json.stopEpoch,
                  approvalRef: 'appr:p4-s1-rearm',
                  idempotencyKey: 'p4-s1-rearm-1',
                },
              },
            );
            expect(rearmAfterStop.status).toBe(200);
            expect(rearmAfterStop.json.stopped).toBe(false);

            // 5. Read-Only Performance Attribution (ZERO DB writes, exact signed allocation + suspense, provisional cohort, >100% slotUtilizationBps)
            const tComp = await createTask(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s1-cohort-tcomp',
              title: 'Cohort Completed Task',
              envelopeId: seedEnv.result.envelopeId,
              steps: [{ stepKey: 's1', title: 'S1' }],
            });
            await transitionTask(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              taskId: tComp.result.taskId,
              targetStatus: 'READY',
              expectedVersion: 1,
              idempotencyKey: 'p4-s1-cohort-tcomp-ready',
            });
            const cClaim = await claimStep(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: workerAgent.result.principalId,
              stepId: tComp.result.steps[0]!.stepId,
              idempotencyKey: 'p4-s1-cohort-claim',
            });
            await submitStepOutcome(bus, {
              kind: 'submit_result',
              companyId: seeded.companyId,
              actorPrincipalId: workerAgent.result.principalId,
              taskId: tComp.result.taskId,
              stepId: tComp.result.steps[0]!.stepId,
              runId: cClaim.result.runId,
              leaseId: cClaim.result.leaseId,
              fencingEpoch: cClaim.result.fencingEpoch,
              output: { ok: true },
              idempotencyKey: 'p4-s1-cohort-submit',
            });
            await verifyStep(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: reconciler.result.principalId,
              stepId: tComp.result.steps[0]!.stepId,
              verdict: 'PASS',
              evidenceRef: 'qa:cohort-comp',
              idempotencyKey: 'p4-s1-cohort-verify',
            });
            const compTaskRow = await pool.query<{ readonly version: string | number }>(
              'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
              [seeded.companyId, tComp.result.taskId],
            );
            await transitionTask(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              taskId: tComp.result.taskId,
              targetStatus: 'COMPLETED',
              expectedVersion: Number(compTaskRow.rows[0]!.version),
              idempotencyKey: 'p4-s1-cohort-complete',
            });

            const resComp = await reserveBudget(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s1-res-comp',
              envelopeId: seedEnv.result.envelopeId,
              taskId: tComp.result.taskId,
              amountMicroUsd: microUsd(4_000n),
            });
            await settleUsage(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s1-use-comp',
              envelopeId: seedEnv.result.envelopeId,
              reservationId: resComp.result.reservationId,
              providerAccount: 'openai:prod',
              billLine: 'line-comp',
              amountMicroUsd: microUsd(4_000n),
              taskId: tComp.result.taskId,
            });

            // Pending task with HELD reservation -> forces provisional: true
            const tPend = await createTask(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s1-cohort-tpend',
              title: 'Cohort Pending Task',
              envelopeId: seedEnv.result.envelopeId,
              steps: [{ stepKey: 's1', title: 'S1' }],
            });
            await reserveBudget(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s1-res-pend',
              envelopeId: seedEnv.result.envelopeId,
              taskId: tPend.result.taskId,
              amountMicroUsd: microUsd(1_000n),
            });

            // 3 reserved gateway tickets then shrink maxRequests 10 -> 2 => 150% (15000 bps) un-clamped!
            for (let i = 1; i <= 3; i += 1) {
              await requestGatewaySlot(bus, {
                companyId: seeded.companyId,
                actorPrincipalId: workerAgent.result.principalId,
                idempotencyKey: `p4-s1-slot-${i}`,
                requestKind: 'llm.chat',
                requestKey: `s1-rk-${i}`,
              });
            }
            const shrinkQuotaRes = await httpJson(`${baseUrl}/api/quota`, {
              method: 'PUT',
              token: founderToken,
              body: {
                expectedVersion: 1,
                maxAgents: 10,
                maxRequests: 2,
                maxQueued: 20,
                maxWaitMs: 5000,
                approvalRef: 'appr:shrink-quota-s1',
                idempotencyKey: 'p4-s1-shrink-quota',
              },
            });
            expect(shrinkQuotaRes.status).toBe(200);

            const snapBeforeAttr = await captureLedgerSnapshot(pool, seeded.companyId);

            const attrRes = await httpJson<{
              readOnly: boolean;
              canMutateAuthority: boolean;
              costAllocation: {
                amountMinor: string;
                suspenseMinor: string;
                allocations: Array<{ consumerId: string; allocatedMinor: string }>;
              };
              frozenCohort: {
                acceptedCount: number;
                pendingCount: number;
                provisional: boolean;
                netCostMinor: string;
              };
              slotUtilization: {
                overCapacity: boolean;
                utilizationBps: string | null;
              };
            }>(`${baseUrl}/api/revenue/attribution`, {
              method: 'POST',
              token: founderToken,
              body: {
                currency: 'USD',
                filterToCurrency: true,
                costToAllocateMinor: '-10',
                allocationWeights: [
                  { consumerId: 'prod-b', weight: '1' },
                  { consumerId: 'prod-a', weight: '1' },
                  { consumerId: 'prod-c', weight: '1' },
                ],
                frozenTaskCohort: {
                  expectedTaskIds: [tComp.result.taskId, tPend.result.taskId],
                },
                humanMinutes: 25,
              },
            });
            expect(attrRes.status).toBe(200);
            expect(attrRes.json.readOnly).toBe(true);
            expect(attrRes.json.canMutateAuthority).toBe(false);
            expect(attrRes.json.costAllocation).toMatchObject({
              amountMinor: '-10',
              suspenseMinor: '0',
              allocations: [
                { consumerId: 'prod-a', allocatedMinor: '-4' },
                { consumerId: 'prod-b', allocatedMinor: '-3' },
                { consumerId: 'prod-c', allocatedMinor: '-3' },
              ],
            });
            expect(attrRes.json.frozenCohort).toMatchObject({
              acceptedCount: 1,
              pendingCount: 1,
              provisional: true,
              netCostMinor: '4000',
            });
            expect(attrRes.json.slotUtilization.overCapacity).toBe(true);
            expect(BigInt(attrRes.json.slotUtilization.utilizationBps!)).toBe(15_000n);

            // Empty weights route sharedCostMinor 100% into explicit suspenseMinor (zero fake split)
            const suspenseAttrRes = await httpJson<{
              costAllocation: { suspenseMinor: string; allocations: unknown[] };
            }>(`${baseUrl}/api/revenue/attribution`, {
              method: 'POST',
              token: founderToken,
              body: {
                sharedCostMinor: '25000',
                allocationWeights: [],
              },
            });
            expect(suspenseAttrRes.status).toBe(200);
            expect(suspenseAttrRes.json.costAllocation.allocations).toEqual([]);
            expect(suspenseAttrRes.json.costAllocation.suspenseMinor).toBe('25000');

            const snapAfterAttr = await captureLedgerSnapshot(pool, seeded.companyId);
            expect(snapAfterAttr).toEqual(snapBeforeAttr);

            // 6. Safe Product Exit (SALES_PAUSED blocks new commitments 409; RETIRING -> RETIRED blocked 409 until transferred + support case CLOSED)
            const comm2Res = await httpJson<{ commitmentId: string; version: number }>(
              `${baseUrl}/api/business/commitments`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  customerId,
                  orderId,
                  productId: prod1Id,
                  productVersion: 1,
                  scopeRef: 'scope:support-sla-v1',
                  acceptanceRef: 'acc:support-sla',
                  authorizationRef: 'contract:founder-e2e-002',
                  idempotencyKey: 'p4-s1-comm2',
                },
              },
            );
            expect(comm2Res.status).toBe(201);
            const comm2Id = comm2Res.json.commitmentId;

            const caseRes = await httpJson<{ caseId: string; version: number }>(
              `${baseUrl}/api/business/support-cases`,
              {
                method: 'POST',
                token: agentToken,
                body: {
                  customerId,
                  commitmentId: comm2Id,
                  summary: 'Customer migration assistance for v2',
                  idempotencyKey: 'p4-s1-case-open',
                },
              },
            );
            expect(caseRes.status).toBe(201);
            const caseId = caseRes.json.caseId;

            const pauseRes = await httpJson<{ state: string; version: number }>(
              `${baseUrl}/api/business/products/${prod1Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'SALES_PAUSED',
                  expectedVersion: 2,
                  idempotencyKey: 'p4-s1-prod1-pause',
                },
              },
            );
            expect(pauseRes.status).toBe(200);
            expect(pauseRes.json.state).toBe('SALES_PAUSED');

            // SALES_PAUSED blocks new commitments with 409 INVALID_STATE_TRANSITION + durable DENY audit
            const deniesBeforePausedComm = await countDeniedAudits(pool, seeded.companyId);
            const pausedCommDeny = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/business/commitments`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  customerId,
                  orderId,
                  productId: prod1Id,
                  productVersion: 1,
                  scopeRef: 'scope:paused-new',
                  acceptanceRef: 'acc:paused',
                  authorizationRef: 'contract:paused-attempt',
                  idempotencyKey: 'p4-s1-paused-comm-deny',
                },
              },
            );
            expect(pausedCommDeny.status).toBe(409);
            expect(pausedCommDeny.json.error.code).toBe('INVALID_STATE_TRANSITION');
            expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(
              deniesBeforePausedComm,
            );

            const retiringRes = await httpJson<{ state: string; version: number }>(
              `${baseUrl}/api/business/products/${prod1Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'RETIRING',
                  expectedVersion: pauseRes.json.version,
                  idempotencyKey: 'p4-s1-prod1-retiring',
                },
              },
            );
            expect(retiringRes.status).toBe(200);
            expect(retiringRes.json.state).toBe('RETIRING');

            // RETIRING -> RETIRED blocked 409 while open commitment & open support case exist
            const retireBlockedBoth = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/business/products/${prod1Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'RETIRED',
                  expectedVersion: retiringRes.json.version,
                  idempotencyKey: 'p4-s1-prod1-retire-fail-1',
                },
              },
            );
            expect(retireBlockedBoth.status).toBe(409);
            expect(retireBlockedBoth.json.error.code).toBe('CONFLICT_CAS');

            // Create replacement OPERATING product + same-customer successor commitment
            const prod2Res = await httpJson<{ productId: string }>(
              `${baseUrl}/api/business/products`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  name: 'OPC Core v2',
                  maintenanceRef: 'runbook:opc-core-v2',
                  idempotencyKey: 'p4-s1-prod2-create',
                },
              },
            );
            expect(prod2Res.status).toBe(201);
            const prod2Id = prod2Res.json.productId;
            const prod2Ver = await httpJson<{ version: number }>(
              `${baseUrl}/api/business/products/${prod2Id}/versions`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  releaseDecisionRef: 'rel:opc-core-2.0',
                  verificationRef: 'verif:opc-core-2.0',
                  idempotencyKey: 'p4-s1-prod2-pv1',
                },
              },
            );
            expect(prod2Ver.status).toBe(201);
            const prod2Op = await httpJson<{ state: string }>(
              `${baseUrl}/api/business/products/${prod2Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'OPERATING',
                  expectedVersion: 1,
                  idempotencyKey: 'p4-s1-prod2-op',
                },
              },
            );
            expect(prod2Op.status).toBe(200);

            const commSucc = await httpJson<{ commitmentId: string }>(
              `${baseUrl}/api/business/commitments`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  customerId,
                  orderId,
                  productId: prod2Id,
                  productVersion: 1,
                  scopeRef: 'scope:migrated-sla-v2',
                  acceptanceRef: 'acc:migrated-sla',
                  authorizationRef: 'contract:founder-e2e-003',
                  idempotencyKey: 'p4-s1-comm-succ',
                },
              },
            );
            expect(commSucc.status).toBe(201);

            const transferRes = await httpJson<{ state: string }>(
              `${baseUrl}/api/business/commitments/${comm2Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'TRANSFERRED',
                  expectedVersion: comm2Res.json.version,
                  successorCommitmentId: commSucc.json.commitmentId,
                  transferEvidenceRef: 'contract:migration-v1-to-v2',
                  idempotencyKey: 'p4-s1-comm2-transfer',
                },
              },
            );
            expect(transferRes.status).toBe(200);
            expect(transferRes.json.state).toBe('TRANSFERRED');

            // Still blocked 409 while support case remains OPEN!
            const retireBlockedCase = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/business/products/${prod1Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'RETIRED',
                  expectedVersion: retiringRes.json.version,
                  idempotencyKey: 'p4-s1-prod1-retire-fail-2',
                },
              },
            );
            expect(retireBlockedCase.status).toBe(409);
            expect(retireBlockedCase.json.error.code).toBe('CONFLICT_CAS');

            // Close support case: OPEN -> INVESTIGATING -> RESOLVED -> CLOSED
            const caseInv = await httpJson<{ version: number }>(
              `${baseUrl}/api/business/support-cases/${caseId}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'INVESTIGATING',
                  expectedVersion: caseRes.json.version,
                  idempotencyKey: 'p4-s1-case-inv',
                },
              },
            );
            expect(caseInv.status).toBe(200);
            const caseResolved = await httpJson<{ version: number }>(
              `${baseUrl}/api/business/support-cases/${caseId}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'RESOLVED',
                  expectedVersion: caseInv.json.version,
                  idempotencyKey: 'p4-s1-case-resolved',
                },
              },
            );
            expect(caseResolved.status).toBe(200);
            const caseClosed = await httpJson<{ state: string }>(
              `${baseUrl}/api/business/support-cases/${caseId}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'CLOSED',
                  expectedVersion: caseResolved.json.version,
                  idempotencyKey: 'p4-s1-case-closed',
                },
              },
            );
            expect(caseClosed.status).toBe(200);
            expect(caseClosed.json.state).toBe('CLOSED');

            // Now RETIRING -> RETIRED succeeds cleanly!
            const retiredRes = await httpJson<{ state: string; version: number }>(
              `${baseUrl}/api/business/products/${prod1Id}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'RETIRED',
                  expectedVersion: retiringRes.json.version,
                  idempotencyKey: 'p4-s1-prod1-retire-ok',
                },
              },
            );
            expect(retiredRes.status).toBe(200);
            expect(retiredRes.json.state).toBe('RETIRED');

            const cliRetiredProds = await runCli(
              [
                'business',
                'products',
                '--state',
                'RETIRED',
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(cliRetiredProds.exitCode, cliRetiredProds.stderr).toBe(0);
            expect(JSON.parse(cliRetiredProds.stdout)).toMatchObject({
              products: [expect.objectContaining({ productId: prod1Id, state: 'RETIRED' })],
            });

            const cliTransferredComms = await runCli(
              [
                'business',
                'commitments',
                '--state',
                'TRANSFERRED',
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(cliTransferredComms.exitCode, cliTransferredComms.stderr).toBe(0);
            expect(JSON.parse(cliTransferredComms.stdout)).toMatchObject({
              commitments: [expect.objectContaining({ commitmentId: comm2Id, state: 'TRANSFERRED' })],
            });
          } finally {
            await app.close().catch(() => undefined);
          }
        });
      } finally {
        await rm(tempStoreDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    90_000,
  );

  it(
    'Scenario 2 — Bounded Fixed-UTC Proactive Work & Founder Attention Router (INIT-01, INIT-02, DOP-03)',
    async () => {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapViaCli(pool, {
          name: 'Phase 4 Scenario 2 Proactive & Attention Corp',
          founderName: 'S2 Founder',
          capMicroUsd: '20000000',
          maxAgents: 10,
          idempotencyKey: 'p4-e2e-s2-init',
        });
        const bus = new CommandBus(pool);

        const schedulerSvc = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: seeded.rootOrgId,
          kind: 'service',
          name: 'S2 Scheduler Service',
          permissions: ['capability.publish', 'org.request.route', 'action.reconcile', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'p4-s2-scheduler',
        });
        const proactiveAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: seeded.rootOrgId,
          kind: 'agent',
          name: 'S2 Proactive Agent',
          permissions: [
            'org.request.route',
            'view.query',
            'task.create',
            'task.transition',
            'step.claim',
            'step.result.submit',
            'action.prepare',
            'action.commit',
          ],
          issueApiToken: true,
          idempotencyKey: 'p4-s2-agent',
        });

        const founderToken = seeded.founderToken;
        const schedulerToken = schedulerSvc.result.apiToken!;
        const agentToken = proactiveAgent.result.apiToken!;

        const env = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p4-s2-env',
          accountId: seeded.budgetAccountId,
          label: 'S2 Proactive Envelope',
          capMicroUsd: microUsd(5_000_000n),
        });

        const app = createOpcServer({ pool, bus });
        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

          // 1. Bounded Fixed-UTC Proactive Work
          const hourMs = 3_600_000;
          const anchorMs = Math.ceil(Date.now() / hourMs) * hourMs + 2 * hourMs;
          const t0Iso = new Date(anchorMs).toISOString();
          const t5Iso = new Date(anchorMs + 5 * hourMs).toISOString();
          const t6Iso = new Date(anchorMs + 6 * hourMs).toISOString();
          const t7Iso = new Date(anchorMs + 7 * hourMs).toISOString();
          const t8Iso = new Date(anchorMs + 8 * hourMs).toISOString();
          const t9Iso = new Date(anchorMs + 9 * hourMs).toISOString();
          const validUntilIso = new Date(anchorMs + 14 * hourMs).toISOString();

          const pol1Res = await httpJson<{
            policy: { revision: number };
            head: { missionId: string; version: number; enabled: boolean };
          }>(`${baseUrl}/api/proactive/policies`, {
            method: 'POST',
            token: founderToken,
            body: {
              goalRef: 'goal:proactive-growth',
              triggerRef: 'utc:hourly',
              budgetRef: env.result.envelopeId,
              approvalRef: 'appr:proactive-policy-1',
              validFromIso: t0Iso,
              validUntilIso,
              anchorAtIso: t0Iso,
              intervalSeconds: 3600,
              graceSeconds: 600,
              misfirePolicy: 'LATEST',
              maxPerWindow: 1,
              windowSeconds: 10800,
              cooldownSeconds: 1800,
              maxDepth: 2,
              idempotencyKey: 'p4-s2-pol1',
            },
          });
          expect(pol1Res.status).toBe(201);
          expect(pol1Res.json.policy.revision).toBe(1);
          expect(pol1Res.json.head.enabled).toBe(false);
          const m1Id = pol1Res.json.head.missionId;

          const toggleOn1 = await httpJson<{ enabled: boolean; version: number; scanWatermarkIso: string }>(
            `${baseUrl}/api/proactive/missions/${m1Id}/toggle`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                expectedVersion: pol1Res.json.head.version,
                enabled: true,
                watermarkIso: t0Iso,
                idempotencyKey: 'p4-s2-toggle-1',
              },
            },
          );
          expect(toggleOn1.status).toBe(200);
          expect(toggleOn1.json.enabled).toBe(true);

          // Second aligned mission to verify `opc proactive scan --server-url` also executes fresh 5h outage cleanly
          const pol2Res = await httpJson<{ head: { missionId: string; version: number } }>(
            `${baseUrl}/api/proactive/policies`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                goalRef: 'goal:proactive-cli-verify',
                triggerRef: 'utc:hourly',
                budgetRef: env.result.envelopeId,
                approvalRef: 'appr:proactive-policy-cli',
                validFromIso: t0Iso,
                validUntilIso,
                anchorAtIso: t0Iso,
                intervalSeconds: 3600,
                graceSeconds: 600,
                misfirePolicy: 'LATEST',
                maxPerWindow: 1,
                windowSeconds: 10800,
                cooldownSeconds: 1800,
                maxDepth: 2,
                idempotencyKey: 'p4-s2-pol-cli',
              },
            },
          );
          expect(pol2Res.status).toBe(201);
          const m2Id = pol2Res.json.head.missionId;
          const toggleOn2 = await httpJson<{ enabled: boolean }>(
            `${baseUrl}/api/proactive/missions/${m2Id}/toggle`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                expectedVersion: pol2Res.json.head.version,
                enabled: true,
                watermarkIso: t0Iso,
                idempotencyKey: 'p4-s2-toggle-2',
              },
            },
          );
          expect(toggleOn2.status).toBe(200);

          // Simulate 5-hour outage (now = watermark + 5h): MUST fire AT MOST 1 slot (skippedCount = 4, ZERO tasks created!)
          const tasksBeforeScan = await countTasks(pool, seeded.companyId);

          const scanHttp5h = await httpJson<{
            outcome: string;
            skippedCount: number;
            selectedSlotIso: string;
            occurrence: { occurrenceKey: string; outcome: string };
          }>(`${baseUrl}/api/proactive/missions/${m1Id}/scan`, {
            method: 'POST',
            token: schedulerToken,
            body: {
              nowIso: t5Iso,
              idempotencyKey: 'p4-s2-scan-http-5h',
            },
          });
          expect(scanHttp5h.status).toBe(200);
          expect(scanHttp5h.json.outcome).toBe('PROPOSAL_CANDIDATE_ONLY');
          expect(scanHttp5h.json.skippedCount).toBe(4);
          expect(scanHttp5h.json.selectedSlotIso).toBe(t5Iso);
          expect(scanHttp5h.json.occurrence.occurrenceKey).toBe(`utc:${t5Iso}`);
          expect(await countTasks(pool, seeded.companyId)).toBe(tasksBeforeScan);

          const scanCli5h = await runCli(
            [
              'proactive',
              'scan',
              '--mission-id',
              m2Id,
              '--now-iso',
              t5Iso,
              '--idempotency-key',
              'p4-s2-scan-cli-5h',
              '--server-url',
              baseUrl,
              '--token',
              schedulerToken,
            ],
            { pool },
          );
          expect(scanCli5h.exitCode, scanCli5h.stderr).toBe(0);
          expect(JSON.parse(scanCli5h.stdout)).toMatchObject({
            outcome: 'PROPOSAL_CANDIDATE_ONLY',
            skippedCount: 4,
            selectedSlotIso: t5Iso,
          });
          expect(await countTasks(pool, seeded.companyId)).toBe(tasksBeforeScan);

          // Re-scan within rate window (t6) -> SUPPRESSED_RATE
          const scan6hRate = await httpJson<{ outcome: string; suppressionReason: string }>(
            `${baseUrl}/api/proactive/missions/${m1Id}/scan`,
            {
              method: 'POST',
              token: agentToken,
              body: {
                nowIso: t6Iso,
                idempotencyKey: 'p4-s2-scan-6h-rate',
              },
            },
          );
          expect(scan6hRate.status).toBe(200);
          expect(scan6hRate.json.outcome).toBe('SUPPRESSED_RATE');

          // Publish & activate revision 2 -> rate history persists across revision!
          const pol1Rev2 = await httpJson<{
            policy: { revision: number };
            head: { revision: number };
          }>(`${baseUrl}/api/proactive/policies`, {
            method: 'POST',
            token: founderToken,
            body: {
              missionId: m1Id,
              goalRef: 'goal:proactive-growth-v2',
              triggerRef: 'utc:hourly',
              budgetRef: env.result.envelopeId,
              approvalRef: 'appr:proactive-policy-2',
              validFromIso: t0Iso,
              validUntilIso,
              anchorAtIso: t0Iso,
              intervalSeconds: 3600,
              graceSeconds: 600,
              misfirePolicy: 'LATEST',
              maxPerWindow: 1,
              windowSeconds: 10800,
              cooldownSeconds: 1800,
              maxDepth: 2,
              activateRevision: true,
              idempotencyKey: 'p4-s2-pol1-rev2',
            },
          });
          expect(pol1Rev2.status).toBe(201);
          expect(pol1Rev2.json.policy.revision).toBe(2);
          expect(pol1Rev2.json.head.revision).toBe(2);

          const scan7hRateAfterRev2 = await httpJson<{
            outcome: string;
            occurrence: { revision: number };
          }>(`${baseUrl}/api/proactive/missions/${m1Id}/scan`, {
            method: 'POST',
            token: agentToken,
            body: {
              nowIso: t7Iso,
              idempotencyKey: 'p4-s2-scan-7h-rate-rev2',
            },
          });
          expect(scan7hRateAfterRev2.status).toBe(200);
          expect(scan7hRateAfterRev2.json.outcome).toBe('SUPPRESSED_RATE');
          expect(scan7hRateAfterRev2.json.occurrence.revision).toBe(2);

          // Lineage depth overflow -> SUPPRESSED_LINEAGE
          const scan8hLineage = await httpJson<{ outcome: string }>(
            `${baseUrl}/api/proactive/missions/${m1Id}/scan`,
            {
              method: 'POST',
              token: agentToken,
              body: {
                nowIso: t8Iso,
                sourceDepth: 2,
                idempotencyKey: 'p4-s2-scan-8h-lineage',
              },
            },
          );
          expect(scan8hLineage.status).toBe(200);
          expect(scan8hLineage.json.outcome).toBe('SUPPRESSED_LINEAGE');

          // StopCompany -> agent fails closed 409 COMPANY_STOPPED; trusted service records SUPPRESSED_POLICY
          const stopProactive = await httpJson<{ stopped: boolean; stopEpoch: number }>(
            `${baseUrl}/api/company/stop`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                reason: 'Proactive emergency stop check',
                idempotencyKey: 'p4-s2-stop-pro',
              },
            },
          );
          expect(stopProactive.status).toBe(200);

          const agentScanStopped = await httpJson<{ error: { code: string } }>(
            `${baseUrl}/api/proactive/missions/${m1Id}/scan`,
            {
              method: 'POST',
              token: agentToken,
              body: {
                nowIso: t9Iso,
                idempotencyKey: 'p4-s2-agent-scan-stopped',
              },
            },
          );
          expect(agentScanStopped.status).toBe(409);
          expect(agentScanStopped.json.error.code).toBe('COMPANY_STOPPED');

          const svcScanStopped = await httpJson<{ outcome: string; suppressionReason: string }>(
            `${baseUrl}/api/proactive/missions/${m1Id}/scan`,
            {
              method: 'POST',
              token: schedulerToken,
              body: {
                nowIso: t9Iso,
                idempotencyKey: 'p4-s2-svc-scan-stopped',
              },
            },
          );
          expect(svcScanStopped.status).toBe(200);
          expect(svcScanStopped.json.outcome).toBe('SUPPRESSED_POLICY');
          expect(svcScanStopped.json.suppressionReason).toBe('company_stopped');

          // Rearm cleanly
          const rearmProactive = await httpJson<{ stopped: boolean }>(
            `${baseUrl}/api/company/rearm`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                expectedStopEpoch: stopProactive.json.stopEpoch,
                approvalRef: 'appr:p4-s2-rearm-1',
                idempotencyKey: 'p4-s2-rearm-1',
              },
            },
          );
          expect(rearmProactive.status).toBe(200);
          expect(rearmProactive.json.stopped).toBe(false);

          // Binding a SUPPRESSED_* occurrence is rejected 409 INVALID_STATE_TRANSITION
          for (const suppressedKey of [`utc:${t6Iso}`, `utc:${t8Iso}`, `utc:${t9Iso}`]) {
            const badBindRes = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/proactive/missions/${m1Id}/bind-task`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  occurrenceKey: suppressedKey,
                  approvalRef: 'appr:should-not-bind',
                  title: 'Should Never Bind',
                  idempotencyKey: `p4-s2-bad-bind-${suppressedKey}`,
                },
              },
            );
            expect(badBindRes.status).toBe(409);
            expect(badBindRes.json.error.code).toBe('INVALID_STATE_TRANSITION');
          }

          // Bind approved task cleanly; UNIQUE(company_id, task_id) rejects re-binding same taskId to m2Id
          const bindOk = await httpJson<{
            taskId: string;
            createdTask: boolean;
            outcome: string;
          }>(`${baseUrl}/api/proactive/missions/${m1Id}/bind-task`, {
            method: 'POST',
            token: founderToken,
            body: {
              occurrenceKey: `utc:${t5Iso}`,
              approvalRef: 'appr:bind-m1-t5',
              title: 'Approved Proactive Growth Execution',
              idempotencyKey: 'p4-s2-bind-m1-ok',
            },
          });
          expect(bindOk.status).toBe(201);
          expect(bindOk.json.createdTask).toBe(true);
          expect(bindOk.json.outcome).toBe('PROPOSAL_CANDIDATE_ONLY');

          const dupTaskBindDeny = await httpJson<{ error: { code: string } }>(
            `${baseUrl}/api/proactive/missions/${m2Id}/bind-task`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                occurrenceKey: `utc:${t5Iso}`,
                approvalRef: 'appr:bind-dup-task',
                taskId: bindOk.json.taskId,
                idempotencyKey: 'p4-s2-bind-dup-task-deny',
              },
            },
          );
          expect(dupTaskBindDeny.status).toBe(409);
          expect(dupTaskBindDeny.json.error.code).toBe('CONFLICT_CAS');

          const cliMissionsRes = await runCli(
            ['proactive', 'missions', '--mission-id', m1Id, '--server-url', baseUrl, '--token', founderToken],
            { pool },
          );
          expect(cliMissionsRes.exitCode, cliMissionsRes.stderr).toBe(0);
          expect(JSON.parse(cliMissionsRes.stdout)).toMatchObject({
            missions: [
              expect.objectContaining({
                head: expect.objectContaining({ missionId: m1Id, revision: 2 }),
              }),
            ],
          });

          // 2. Founder Attention Router (P0 anti-forgery & silence immunity, distinct approval grouping, READ/ACK != APPROVED, stopProjectionState)
          const actionTask = await createTask(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'p4-s2-action-task',
            title: 'External Vendor Payout',
            envelopeId: env.result.envelopeId,
            steps: [{ stepKey: 'payout', title: 'Execute Payout', executionTier: 'T2' }],
          });
          await transitionTask(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            taskId: actionTask.result.taskId,
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'p4-s2-action-task-ready',
          });
          const liveClaim = await claimStep(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: proactiveAgent.result.principalId,
            stepId: actionTask.result.steps[0]!.stepId,
            leaseTtlMs: 60_000,
            idempotencyKey: 'p4-s2-claim-payout',
          });
          const prepPayout = await prepareAction(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: proactiveAgent.result.principalId,
            taskId: actionTask.result.taskId,
            stepId: actionTask.result.steps[0]!.stepId,
            runId: liveClaim.result.runId,
            capabilityRef: 'stripe.payout',
            businessKey: 'p4-s2-payout-001',
            params: { amountMinor: 25_000, currency: 'USD' },
            requiresApproval: true,
            idempotencyKey: 'p4-s2-prep-payout',
          });
          const approvalId1 = prepPayout.result.approvalId!;

          // Agent blocked 403 from forging P0
          const deniesBeforeP0 = await countDeniedAudits(pool, seeded.companyId);
          const agentP0Deny = await httpJson<{ error: { code: string } }>(
            `${baseUrl}/api/attention/items`,
            {
              method: 'POST',
              token: agentToken,
              body: {
                recipientPrincipalId: seeded.founderPrincipalId,
                category: 'governance',
                priority: 'P0',
                dedupKey: 'agent-forged-p0-s2',
                title: 'Forged P0 Emergency',
                paramsHash: sha256Hex('forged-p0-s2'),
                idempotencyKey: 'p4-s2-agent-p0-deny',
              },
            },
          );
          expect(agentP0Deny.status).toBe(403);
          expect(agentP0Deny.json.error.code).toBe('FORBIDDEN');
          expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(deniesBeforeP0);

          // PUT /api/attention/preferences silencing P0 blocked 403
          const deniesBeforeSilenceP0 = await countDeniedAudits(pool, seeded.companyId);
          const silenceP0Deny = await httpJson<{ error: { code: string } }>(
            `${baseUrl}/api/attention/preferences`,
            {
              method: 'PUT',
              token: founderToken,
              body: {
                silencedPriorities: ['P0'],
                idempotencyKey: 'p4-s2-silence-p0-deny',
              },
            },
          );
          expect(silenceP0Deny.status).toBe(403);
          expect(silenceP0Deny.json.error.code).toBe('FORBIDDEN');
          expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(
            deniesBeforeSilenceP0,
          );

          // Silence P3 cleanly
          const silenceP3 = await httpJson<{ silencedPriorities: string[] }>(
            `${baseUrl}/api/attention/preferences`,
            {
              method: 'PUT',
              token: founderToken,
              body: {
                silencedPriorities: ['P3'],
                digestBatchWindowSeconds: 600,
                idempotencyKey: 'p4-s2-silence-p3',
              },
            },
          );
          expect(silenceP3.status).toBe(200);
          expect(silenceP3.json.silencedPriorities).toEqual(['P3']);

          const deadline1 = new Date(Date.now() + 3_600_000).toISOString();
          const deadline2 = new Date(Date.now() + 7_200_000).toISOString();
          const hash1 = prepPayout.result.paramsHash;
          const hash2 = sha256Hex('p4-s2-payout-002');

          const itemAppr1 = await httpJson<{ item: { itemId: string; version: number } }>(
            `${baseUrl}/api/attention/items`,
            {
              method: 'POST',
              token: agentToken,
              body: {
                recipientPrincipalId: seeded.founderPrincipalId,
                category: 'approvals',
                priority: 'P1',
                decisionRef: approvalId1,
                paramsHash: hash1,
                dedupKey: `appr:${approvalId1}`,
                title: 'Approve Stripe Payout #1',
                deadlineIso: deadline1,
                idempotencyKey: 'p4-s2-item-appr1',
              },
            },
          );
          expect(itemAppr1.status).toBe(201);

          const itemAppr2 = await httpJson<{ item: { itemId: string } }>(
            `${baseUrl}/api/attention/items`,
            {
              method: 'POST',
              token: agentToken,
              body: {
                recipientPrincipalId: seeded.founderPrincipalId,
                category: 'approvals',
                priority: 'P1',
                decisionRef: 'appr-payout-002',
                paramsHash: hash2,
                dedupKey: 'appr:payout-002',
                title: 'Approve Stripe Payout #2',
                deadlineIso: deadline2,
                idempotencyKey: 'p4-s2-item-appr2',
              },
            },
          );
          expect(itemAppr2.status).toBe(201);

          const itemP3 = await httpJson(`${baseUrl}/api/attention/items`, {
            method: 'POST',
            token: agentToken,
            body: {
              recipientPrincipalId: seeded.founderPrincipalId,
              category: 'digest',
              priority: 'P3',
              dedupKey: 'digest:daily',
              title: 'Daily Non-Urgent Digest',
              paramsHash: sha256Hex('digest:daily'),
              idempotencyKey: 'p4-s2-item-p3',
            },
          });
          expect(itemP3.status).toBe(201);

          const itemP0 = await httpJson(`${baseUrl}/api/attention/items`, {
            method: 'POST',
            token: founderToken,
            body: {
              recipientPrincipalId: seeded.founderPrincipalId,
              category: 'governance',
              priority: 'P0',
              decisionRef: 'gov:critical-alert',
              dedupKey: 'gov:critical-alert',
              title: 'Critical Stop & Audit Alert',
              paramsHash: sha256Hex('gov:critical-alert'),
              idempotencyKey: 'p4-s2-item-p0',
            },
          });
          expect(itemP0.status).toBe(201);

          interface InboxShape {
            silencedCount: number;
            stopProjectionState: string;
            stopProjection: {
              activeLeaseCount: number;
              inFlightActionCount: number;
              unknownActionCount: number;
            };
            items: Array<{ itemId: string; priority: string; paramsHash: string; deadlineIso: string | null }>;
            displayGroups: Array<{
              category: string;
              itemCount: number;
              distinctApprovalCount: number;
              items: Array<{ id: string; paramsHash: string; deadlineIso: string | null }>;
            }>;
          }

          const httpInbox = await httpJson<InboxShape>(`${baseUrl}/api/attention/inbox`, {
            method: 'GET',
            token: founderToken,
          });
          expect(httpInbox.status).toBe(200);

          const cliInboxRes = await runCli(
            ['proactive', 'inbox', '--server-url', baseUrl, '--token', founderToken],
            { pool },
          );
          expect(cliInboxRes.exitCode, cliInboxRes.stderr).toBe(0);
          const cliInbox = JSON.parse(cliInboxRes.stdout) as InboxShape;

          for (const inbox of [httpInbox.json, cliInbox]) {
            expect(inbox.silencedCount).toBe(1);
            expect(inbox.items.map((i) => i.priority)).toEqual(['P0', 'P1', 'P1']);
            expect(inbox.items.some((i) => i.priority === 'P3')).toBe(false);
            expect(inbox.stopProjectionState).toBe('UNKNOWN_OR_PENDING');

            const apprGroup = inbox.displayGroups.find((g) => g.category === 'approvals');
            expect(apprGroup).toBeDefined();
            expect(apprGroup!.itemCount).toBe(2);
            expect(apprGroup!.distinctApprovalCount).toBe(2);
            expect(apprGroup!.items.map((i) => i.paramsHash)).toEqual(
              expect.arrayContaining([hash1, hash2]),
            );
            expect(apprGroup!.items.map((i) => i.deadlineIso)).toEqual(
              expect.arrayContaining([deadline1, deadline2]),
            );
          }

          // READ & ACKNOWLEDGED leave underlying opc.approval PENDING (zero auto-approval!)
          const markRead = await httpJson<{ status: string; version: number }>(
            `${baseUrl}/api/attention/items/${itemAppr1.json.item.itemId}/state`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                targetState: 'READ',
                expectedVersion: itemAppr1.json.item.version,
                idempotencyKey: 'p4-s2-mark-read',
              },
            },
          );
          expect(markRead.status).toBe(200);
          expect(markRead.json.status).toBe('READ');

          const markAck = await httpJson<{ status: string; version: number }>(
            `${baseUrl}/api/attention/items/${itemAppr1.json.item.itemId}/state`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                targetState: 'ACKNOWLEDGED',
                expectedVersion: markRead.json.version,
                idempotencyKey: 'p4-s2-mark-ack',
              },
            },
          );
          expect(markAck.status).toBe(200);
          expect(markAck.json.status).toBe('ACKNOWLEDGED');

          const apprStatusRow = await pool.query<{ readonly status: string; readonly issuer_id: string | null }>(
            'SELECT status, issuer_id FROM opc.approval WHERE company_id = $1 AND id = $2',
            [seeded.companyId, approvalId1],
          );
          expect(apprStatusRow.rows[0]).toEqual({ status: 'PENDING', issuer_id: null });

          // Trigger UNKNOWN dispatch attempt + StopCompany -> stopProjectionState reflects FENCED_RECONCILING -> STOPPED_VERIFIED!
          await approveAction(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            approvalId: approvalId1,
            expectedParamsHash: hash1,
            idempotencyKey: 'p4-s2-appr-real',
          });
          const committed = await commitAction(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: proactiveAgent.result.principalId,
            actionIntentId: prepPayout.result.actionIntentId,
            leaseId: liveClaim.result.leaseId,
            fencingEpoch: liveClaim.result.fencingEpoch,
            approvalId: approvalId1,
            idempotencyKey: 'p4-s2-commit-real',
          });
          await markAttemptHandoff(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: proactiveAgent.result.principalId,
            dispatchAttemptId: committed.result.dispatchAttemptId,
            leaseId: liveClaim.result.leaseId,
            fencingEpoch: liveClaim.result.fencingEpoch,
            idempotencyKey: 'p4-s2-handoff-real',
          });
          await recordAttemptOutcome(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: proactiveAgent.result.principalId,
            dispatchAttemptId: committed.result.dispatchAttemptId,
            outcome: 'UNKNOWN',
            leaseId: liveClaim.result.leaseId,
            fencingEpoch: liveClaim.result.fencingEpoch,
            idempotencyKey: 'p4-s2-outcome-unk',
          });

          const stopForProj = await httpJson(`${baseUrl}/api/company/stop`, {
            method: 'POST',
            token: founderToken,
            body: {
              reason: 'Observe FENCED_RECONCILING -> STOPPED_VERIFIED',
              idempotencyKey: 'p4-s2-stop-proj',
            },
          });
          expect(stopForProj.status).toBe(200);

          const fencedInbox = await httpJson<InboxShape>(`${baseUrl}/api/attention/inbox`, {
            method: 'GET',
            token: founderToken,
          });
          expect(fencedInbox.status).toBe(200);
          expect(fencedInbox.json.stopProjectionState).toBe('FENCED_RECONCILING');
          expect(fencedInbox.json.stopProjection.activeLeaseCount).toBe(1);
          expect(fencedInbox.json.stopProjection.unknownActionCount).toBe(1);

          // Reconcile UNKNOWN action & revoke active lease -> STOPPED_VERIFIED
          await reconcileFact(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            dispatchAttemptId: committed.result.dispatchAttemptId,
            resolvedAttemptStatus: 'NO_EFFECT',
            resolvedIntentStatus: 'FAILED',
            evidenceRef: 'stripe:no-effect-e2e',
            idempotencyKey: 'p4-s2-rec-unk',
          });
          await pool.query(
            `UPDATE opc.lease
             SET active = false, revoked = true, released_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2`,
            [seeded.companyId, liveClaim.result.leaseId],
          );

          const verifiedStoppedInbox = await httpJson<InboxShape>(
            `${baseUrl}/api/attention/inbox`,
            { method: 'GET', token: founderToken },
          );
          expect(verifiedStoppedInbox.status).toBe(200);
          expect(verifiedStoppedInbox.json.stopProjectionState).toBe('STOPPED_VERIFIED');
          expect(verifiedStoppedInbox.json.stopProjection).toMatchObject({
            activeLeaseCount: 0,
            inFlightActionCount: 0,
            unknownActionCount: 0,
          });
        } finally {
          await app.close().catch(() => undefined);
        }
      });
    },
    90_000,
  );

  it(
    'Scenario 3 — Offline Deterministic Replay Debugger (DBG-01..02, DBG-T01..T12) & Independent recovery_epoch DR Backup-Restore + GC Drill (G21, FT-18, H13, STR-01..02)',
    async () => {
      const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-p4-s3-'));
      try {
        await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
          const seeded = await bootstrapViaCli(pool, {
            name: 'Phase 4 Scenario 3 Replay & DR Corp',
            founderName: 'S3 Founder',
            capMicroUsd: '30000000',
            maxAgents: 10,
            idempotencyKey: 'p4-e2e-s3-init',
          });
          const bus = new CommandBus(pool);
          const embeddingProvider = new DeterministicEmbeddingProvider();
          const artifactStore = new LocalArtifactStore(tempStoreDir);

          // Agent WITH active API token + Independent Reviewer human
          const workerAgent = await createPrincipal(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            orgId: seeded.rootOrgId,
            kind: 'agent',
            name: 'S3 Worker Agent',
            permissions: [
              'task.create',
              'task.transition',
              'step.claim',
              'step.result.submit',
              'action.prepare',
              'action.commit',
              'org.request.route',
              'view.query',
            ],
            issueApiToken: true,
            tokenLabel: 's3-worker-tok',
            idempotencyKey: 'p4-s3-worker',
          });
          const reviewer = await createPrincipal(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            orgId: seeded.rootOrgId,
            kind: 'human',
            name: 'S3 Independent Reviewer',
            permissions: ['step.verify', 'capability.publish', 'view.query'],
            issueApiToken: true,
            idempotencyKey: 'p4-s3-reviewer',
          });

          const founderToken = seeded.founderToken;
          const agentId = workerAgent.result.principalId;
          const agentToken = workerAgent.result.apiToken!;

          const app = createOpcServer({
            pool,
            bus,
            embeddingProvider,
            artifactStore,
            drDeps: {
              epochAnchor: new FileExternalEpochAnchor(join(tempStoreDir, 'dr-anchors')),
              createRestoreTarget: async ({ drillId }) =>
                await createEphemeralPgRestoreTarget({
                  sourcePool: pool,
                  migrationsDir: REPO_MIGRATIONS_DIR,
                  label: `p4e2e_${drillId.slice(0, 6)}`,
                }),
              migrationsDir: REPO_MIGRATIONS_DIR,
            },
          });
          try {
            const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

            // 1. Seed envelope, tasks, verified step artifact, fulfillment artifact, backup-only artifact, promoted & revoked memories
            const rootEnv = await openEnvelope(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-env',
              accountId: seeded.budgetAccountId,
              label: 'S3 Reliability Envelope',
              capMicroUsd: microUsd(5_000_000n),
            });

            const mainTask = await createTask(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-task',
              title: 'S3 Replay & DR Verification Task',
              envelopeId: rootEnv.result.envelopeId,
              steps: [
                { stepKey: 's1', title: 'Action & Verified Output Step', executionTier: 'T2' },
                { stepKey: 's2', title: 'Live Worker Lease Step', executionTier: 'T1' },
              ],
            });
            await transitionTask(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              taskId: mainTask.result.taskId,
              targetStatus: 'READY',
              expectedVersion: 1,
              idempotencyKey: 'p4-s3-task-ready',
            });
            const step1 = mainTask.result.steps[0]!;
            const step2 = mainTask.result.steps[1]!;

            const artStep = await writeAndRegisterArtifact({
              bus,
              store: artifactStore,
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              taskId: mainTask.result.taskId,
              logicalId: 'step/s1-output',
              content: 'deterministic-step-s1-verified-output',
              idempotencyKey: 'p4-s3-art-step',
            });
            const artFulfillment = await writeAndRegisterArtifact({
              bus,
              store: artifactStore,
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              taskId: mainTask.result.taskId,
              logicalId: 'fulfillment/customer-deliverable',
              content: 'customer-fulfillment-deliverable-v1',
              idempotencyKey: 'p4-s3-art-fulfillment',
            });
            const artBackupOnly = await writeAndRegisterArtifact({
              bus,
              store: artifactStore,
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              taskId: mainTask.result.taskId,
              logicalId: 'backup/snapshot-protected-blob',
              content: 'retained-by-backup-snapshot',
              idempotencyKey: 'p4-s3-art-backup-only',
            });

            // Commercial fulfillment referencing artFulfillment via HTTP
            const prodRes = await httpJson<{ productId: string }>(
              `${baseUrl}/api/business/products`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  name: 'S3 DR Protected Product',
                  maintenanceRef: 'runbook:s3-dr',
                  idempotencyKey: 'p4-s3-prod',
                },
              },
            );
            expect(prodRes.status).toBe(201);
            const pvRes = await httpJson(
              `${baseUrl}/api/business/products/${prodRes.json.productId}/versions`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  releaseDecisionRef: 'rel:s3-1',
                  verificationRef: 'verif:s3-1',
                  idempotencyKey: 'p4-s3-pv1',
                },
              },
            );
            expect(pvRes.status).toBe(201);
            const prodOpRes = await httpJson(
              `${baseUrl}/api/business/products/${prodRes.json.productId}/transition`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  targetState: 'OPERATING',
                  expectedVersion: 1,
                  idempotencyKey: 'p4-s3-prod-op',
                },
              },
            );
            expect(prodOpRes.status).toBe(200);
            const custRes = await httpJson<{ customerId: string }>(
              `${baseUrl}/api/business/customers`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  provider: 'stripe',
                  providerAccount: 'acct_s3',
                  externalKey: 'cus_s3',
                  displayName: 'S3 Enterprise Customer',
                  rightsRef: 'rights:s3',
                  idempotencyKey: 'p4-s3-cust',
                },
              },
            );
            expect(custRes.status).toBe(201);
            const ordRes = await httpJson<{ orderId: string }>(
              `${baseUrl}/api/business/orders`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  customerId: custRes.json.customerId,
                  provider: 'stripe',
                  providerAccount: 'acct_s3',
                  externalKey: 'ord_s3',
                  currency: 'USD',
                  currencyExponent: 2,
                  idempotencyKey: 'p4-s3-ord',
                },
              },
            );
            expect(ordRes.status).toBe(201);
            const commRes = await httpJson<{ commitmentId: string }>(
              `${baseUrl}/api/business/commitments`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  customerId: custRes.json.customerId,
                  orderId: ordRes.json.orderId,
                  productId: prodRes.json.productId,
                  productVersion: 1,
                  scopeRef: 'scope:s3-delivery',
                  requiredScopeParts: ['deliverable-1'],
                  acceptanceRef: 'acc:s3-delivery',
                  authorizationRef: 'auth:s3-1',
                  idempotencyKey: 'p4-s3-comm',
                },
              },
            );
            expect(commRes.status).toBe(201);
            const fulRes = await httpJson(
              `${baseUrl}/api/business/commitments/${commRes.json.commitmentId}/fulfillments`,
              {
                method: 'POST',
                token: agentToken,
                body: {
                  artifactVersionId: artFulfillment.artifactId,
                  evidenceRef: 'ev:s3-fulfill',
                  scopePartRef: 'deliverable-1',
                  idempotencyKey: 'p4-s3-ful',
                },
              },
            );
            expect(fulRes.status).toBe(201);

            // Promoted memory + soon-to-be-revoked memory (plus derived lineage)
            const promotedMem = await proposeMemory(bus, embeddingProvider, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-mem-ok-prop',
              scopeRef: 'company:shared',
              factKey: 's3.safe.runbook',
              purpose: 'ops',
              rightsRef: 'rights:internal',
              kind: 'semantic',
              epistemicType: 'Fact',
              title: 'DR Safe Runbook Policy',
              contentText: 'Disaster recovery safepolicyrunbook999 verified guidance',
              sourceRef: 'doc:s3-safe-runbook',
            });
            await verifyMemory(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: reviewer.result.principalId,
              idempotencyKey: 'p4-s3-mem-ok-ver',
              memoryId: promotedMem.result.memory.memoryId,
              verdict: 'PASS',
              evidenceRefs: ['ev:s3-safe'],
            });
            await promoteMemory(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-mem-ok-prom',
              memoryId: promotedMem.result.memory.memoryId,
            });

            const revokedMem = await proposeMemory(bus, embeddingProvider, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-mem-rev-prop',
              scopeRef: 'company:shared',
              factKey: 's3.revoked.secret',
              purpose: 'ops',
              rightsRef: 'rights:internal',
              kind: 'semantic',
              epistemicType: 'Fact',
              title: 'Revoked Unsafe Secret Token',
              contentText: 'Confidential revokedsecretomega777 must stay invisible',
              sourceRef: 'doc:s3-unsafe-secret',
            });
            await verifyMemory(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: reviewer.result.principalId,
              idempotencyKey: 'p4-s3-mem-rev-ver',
              memoryId: revokedMem.result.memory.memoryId,
              verdict: 'PASS',
              evidenceRefs: ['ev:s3-rev'],
            });
            await promoteMemory(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-mem-rev-prom',
              memoryId: revokedMem.result.memory.memoryId,
            });

            const derivedFromRevoked = await proposeMemory(bus, embeddingProvider, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-mem-der-prop',
              scopeRef: 'company:shared',
              factKey: 's3.derived.secret',
              purpose: 'ops',
              rightsRef: 'rights:internal',
              kind: 'semantic',
              epistemicType: 'Fact',
              title: 'Derived From Unsafe Source',
              contentText: 'Derived summary relying on revoked upstream',
              sourceRef: 'doc:s3-derived',
            });
            await verifyMemory(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: reviewer.result.principalId,
              idempotencyKey: 'p4-s3-mem-der-ver',
              memoryId: derivedFromRevoked.result.memory.memoryId,
              verdict: 'PASS',
              evidenceRefs: ['ev:s3-der'],
            });
            await promoteMemory(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-mem-der-prom',
              memoryId: derivedFromRevoked.result.memory.memoryId,
            });
            await addLineageEdge(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-edge-der',
              sourceRef: `memory:${derivedFromRevoked.result.memory.memoryId}`,
              targetRef: `memory:${revokedMem.result.memory.memoryId}`,
              relation: 'DERIVED_FROM',
            });

            // Capture historical cutoff BEFORE revocation so we prove DBG-T04 blocks revoked refs on historical cutoffs!
            const historicalCutoffIso = await pgClockIso(pool);

            await revokeMemoryOrSource(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: 'p4-s3-revoke-mem',
              memoryId: revokedMem.result.memory.memoryId,
              sourceRef: 'doc:s3-unsafe-secret',
              reason: 'Unsafe secret revoked prior to replay & backup',
            });

            // Complete & verify step 1 (so step 1's lease is closed, allowing AFTER_CHECKPOINT breakpoint verification before claiming live step 2 lease)
            const claim1 = await claimStep(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: agentId,
              stepId: step1.stepId,
              leaseTtlMs: 60_000,
              idempotencyKey: 'p4-s3-claim-s1',
            });
            await submitStepOutcome(bus, {
              kind: 'submit_result',
              companyId: seeded.companyId,
              actorPrincipalId: agentId,
              taskId: mainTask.result.taskId,
              stepId: step1.stepId,
              runId: claim1.result.runId,
              leaseId: claim1.result.leaseId,
              fencingEpoch: claim1.result.fencingEpoch,
              output: { ok: true },
              artifactId: artStep.artifactId,
              idempotencyKey: 'p4-s3-submit-s1',
            });
            await verifyStep(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: reviewer.result.principalId,
              stepId: step1.stepId,
              verdict: 'PASS',
              evidenceRef: 'qa:s3-step1-pass',
              idempotencyKey: 'p4-s3-verify-s1',
            });

            // 2. Offline Deterministic Replay Debugger (DBG-01..02, DBG-T01..T12)
            interface ReplayResultShape {
              valid: boolean;
              diverged: boolean;
              divergenceReason: string | null;
              allowed: boolean;
              breakpointBlocked: boolean;
              blockingReasons: string[];
              zeroProductionWritesVerified: boolean;
              commercialPromotionAllowed: boolean;
              envelopeConservationOk: boolean;
              checkedReceiptCount: number;
              observedCalls: ReplayTraceCall[];
            }

            const snapBeforeReplay = await captureLedgerSnapshot(pool, seeded.companyId);

            const inspectRes = await httpJson<ReplayResultShape>(`${baseUrl}/api/replay/run`, {
              method: 'POST',
              token: founderToken,
              body: {
                mode: 'INSPECT',
                eventCutoffIso: historicalCutoffIso,
                referencedMemoryIds: [promotedMem.result.memory.memoryId],
              },
            });
            expect(inspectRes.status).toBe(200);
            expect(inspectRes.json.valid).toBe(true);
            expect(inspectRes.json.diverged).toBe(false);
            expect(inspectRes.json.envelopeConservationOk).toBe(true);
            expect(inspectRes.json.commercialPromotionAllowed).toBe(false);
            expect(inspectRes.json.zeroProductionWritesVerified).toBe(true);
            const baselineCalls = inspectRes.json.observedCalls;
            expect(baselineCalls.length).toBeGreaterThan(0);

            const exactReplayRes = await httpJson<ReplayResultShape>(`${baseUrl}/api/replay/run`, {
              method: 'POST',
              token: founderToken,
              body: {
                mode: 'OFFLINE_REPLAY',
                eventCutoffIso: historicalCutoffIso,
                expectedFixtureCalls: baselineCalls,
                breakpoint: { point: 'AFTER_CHECKPOINT', checkpointVerified: true },
              },
            });
            expect(exactReplayRes.status).toBe(200);
            expect(exactReplayRes.json).toMatchObject({
              valid: true,
              diverged: false,
              allowed: true,
              breakpointBlocked: false,
              envelopeConservationOk: true,
              commercialPromotionAllowed: false,
              zeroProductionWritesVerified: true,
            });

            const cliReplayRes = await runCli(
              [
                'replay',
                'run',
                '--mode',
                'INSPECT',
                '--event-cutoff-iso',
                historicalCutoffIso,
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(cliReplayRes.exitCode, cliReplayRes.stderr).toBe(0);
            expect(JSON.parse(cliReplayRes.stdout)).toMatchObject({
              valid: true,
              diverged: false,
              envelopeConservationOk: true,
              commercialPromotionAllowed: false,
              zeroProductionWritesVerified: true,
            });

            // B2 F-004: OFFLINE_REPLAY without expectedFixtureCalls MUST fail closed (MISSING_FIXTURE)
            const cliMissingFixtureRes = await runCli(
              [
                'replay',
                'run',
                '--mode',
                'OFFLINE_REPLAY',
                '--event-cutoff-iso',
                historicalCutoffIso,
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(cliMissingFixtureRes.exitCode, cliMissingFixtureRes.stderr).toBe(0);
            expect(JSON.parse(cliMissingFixtureRes.stdout)).toMatchObject({
              valid: false,
              diverged: true,
              allowed: false,
              divergenceIndex: 0,
            });

            // Assert ZERO production DB writes after INSPECT + HTTP OFFLINE_REPLAY + CLI OFFLINE_REPLAY!
            const snapAfterReplay = await captureLedgerSnapshot(pool, seeded.companyId);
            expect(snapAfterReplay).toEqual(snapBeforeReplay);

            // DBG-T01: Tampered fixture fails diverged: true
            const tamperedReplay = await httpJson<ReplayResultShape>(`${baseUrl}/api/replay/run`, {
              method: 'POST',
              token: founderToken,
              body: {
                mode: 'OFFLINE_REPLAY',
                eventCutoffIso: historicalCutoffIso,
                expectedFixtureCalls: baselineCalls.map((call, idx) =>
                  idx === 0 ? { ...call, requestHash: 'f'.repeat(64) } : call,
                ),
              },
            });
            expect(tamperedReplay.status).toBe(200);
            expect(tamperedReplay.json.valid).toBe(false);
            expect(tamperedReplay.json.diverged).toBe(true);
            expect(tamperedReplay.json.divergenceReason).toBe('request_hash_mismatch');

            // DBG-T02: Missing fixture fails closed (diverged: true)
            const missingFixtureReplay = await httpJson<ReplayResultShape>(
              `${baseUrl}/api/replay/run`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  mode: 'OFFLINE_REPLAY',
                  eventCutoffIso: historicalCutoffIso,
                  expectedFixtureCalls: baselineCalls.slice(0, baselineCalls.length - 1),
                },
              },
            );
            expect(missingFixtureReplay.status).toBe(200);
            expect(missingFixtureReplay.json.valid).toBe(false);
            expect(missingFixtureReplay.json.diverged).toBe(true);
            expect(missingFixtureReplay.json.divergenceReason).toBe(
              'extra_observed_call_without_expected_fixture',
            );

            // DBG-T04: Revoked memory & derived memory blocked EVEN on historical cutoff before revocation!
            const revokedMemReplay = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/replay/run`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  mode: 'OFFLINE_REPLAY',
                  eventCutoffIso: historicalCutoffIso,
                  referencedMemoryIds: [revokedMem.result.memory.memoryId],
                },
              },
            );
            expect(revokedMemReplay.status).toBe(403);
            expect(revokedMemReplay.json.error.code).toBe('FORBIDDEN');

            const derivedRevokedReplay = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/replay/run`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  mode: 'OFFLINE_REPLAY',
                  eventCutoffIso: historicalCutoffIso,
                  referencedMemoryIds: [derivedFromRevoked.result.memory.memoryId],
                },
              },
            );
            expect(derivedRevokedReplay.status).toBe(403);
            expect(derivedRevokedReplay.json.error.code).toBe('FORBIDDEN');

            // AUTHORIZED_PRODUCTION mode rejected 403 FORBIDDEN
            const prodModeDeny = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/replay/run`,
              {
                method: 'POST',
                token: founderToken,
                body: { mode: 'AUTHORIZED_PRODUCTION' },
              },
            );
            expect(prodModeDeny.status).toBe(403);
            expect(prodModeDeny.json.error.code).toBe('FORBIDDEN');

            // Unprivileged agent sees ONLY its own receipts (cannot target founder!)
            const agentTargetFounderDeny = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/replay/run`,
              {
                method: 'POST',
                token: agentToken,
                body: { mode: 'INSPECT', targetPrincipalId: seeded.founderPrincipalId },
              },
            );
            expect(agentTargetFounderDeny.status).toBe(403);
            expect(agentTargetFounderDeny.json.error.code).toBe('FORBIDDEN');

            const agentOwnReceiptsCountRes = await pool.query<{ readonly cnt: string }>(
              `SELECT COUNT(*)::text AS cnt
               FROM opc.command_receipt
               WHERE company_id = $1 AND principal_id = $2`,
              [seeded.companyId, agentId],
            );
            const expectedAgentReceiptCount = Number.parseInt(
              agentOwnReceiptsCountRes.rows[0]!.cnt,
              10,
            );
            const agentOwnReplay = await httpJson<ReplayResultShape>(`${baseUrl}/api/replay/run`, {
              method: 'POST',
              token: agentToken,
              body: { mode: 'INSPECT' },
            });
            expect(agentOwnReplay.status).toBe(200);
            expect(agentOwnReplay.json.checkedReceiptCount).toBe(expectedAgentReceiptCount);
            expect(
              agentOwnReplay.json.observedCalls.some((c) => c.operation === 'PublishCapability'),
            ).toBe(false);

            // 3. Create live active worker lease on step2 + UNKNOWN external action, then prove DBG-T03 unsafe breakpoint blocked!
            const liveLeaseClaim = await claimStep(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: agentId,
              stepId: step2.stepId,
              leaseTtlMs: 60_000,
              idempotencyKey: 'p4-s3-claim-live-s2',
            });

            const actPrep = await prepareAction(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: agentId,
              taskId: mainTask.result.taskId,
              stepId: step2.stepId,
              runId: liveLeaseClaim.result.runId,
              capabilityRef: 'stripe.charge',
              businessKey: 'bk-s3-unknown-1',
              params: { amountMinor: 10_000 },
              requiresApproval: true,
              idempotencyKey: 'p4-s3-prep-unk',
            });
            await approveAction(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              approvalId: actPrep.result.approvalId!,
              expectedParamsHash: actPrep.result.paramsHash,
              idempotencyKey: 'p4-s3-appr-unk',
            });
            const actCommit = await commitAction(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: agentId,
              actionIntentId: actPrep.result.actionIntentId,
              leaseId: liveLeaseClaim.result.leaseId,
              fencingEpoch: liveLeaseClaim.result.fencingEpoch,
              approvalId: actPrep.result.approvalId!,
              idempotencyKey: 'p4-s3-commit-unk',
            });
            await markAttemptHandoff(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: agentId,
              dispatchAttemptId: actCommit.result.dispatchAttemptId,
              leaseId: liveLeaseClaim.result.leaseId,
              fencingEpoch: liveLeaseClaim.result.fencingEpoch,
              idempotencyKey: 'p4-s3-handoff-unk',
            });
            await recordAttemptOutcome(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: agentId,
              dispatchAttemptId: actCommit.result.dispatchAttemptId,
              outcome: 'UNKNOWN',
              leaseId: liveLeaseClaim.result.leaseId,
              fencingEpoch: liveLeaseClaim.result.fencingEpoch,
              errorDetail: 'timeout before DR drill',
              idempotencyKey: 'p4-s3-outcome-unk',
            });

            // DBG-T03: Unsafe breakpoint with live active lease & UNKNOWN effect blocked!
            const unsafeLiveBp = await httpJson<ReplayResultShape>(`${baseUrl}/api/replay/run`, {
              method: 'POST',
              token: founderToken,
              body: {
                mode: 'OFFLINE_REPLAY',
                eventCutoffIso: historicalCutoffIso,
                expectedFixtureCalls: baselineCalls,
                breakpoint: { point: 'BEFORE_ADMISSION', checkpointVerified: true },
              },
            });
            expect(unsafeLiveBp.status).toBe(200);
            expect(unsafeLiveBp.json.allowed).toBe(false);
            expect(unsafeLiveBp.json.breakpointBlocked).toBe(true);
            expect(unsafeLiveBp.json.valid).toBe(false);
            expect(unsafeLiveBp.json.blockingReasons).toContain('active_lease_still_live');

            // 4. Backup & independent recovery_epoch DR Drill + Rearm CAS + Two-Phase Artifact GC (G21, FT-18, H13, STR-01..02, DBG-T11)
            const cliBackup = await runCli(
              [
                'dr',
                'backup',
                '--idempotency-key',
                'p4-s3-cli-backup',
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(cliBackup.exitCode, cliBackup.stderr).toBe(0);
            const backupParsed = JSON.parse(cliBackup.stdout) as {
              snapshotId: string;
              artifactCount: number;
              recoveryEpochAtBackup: number;
            };
            expect(backupParsed.artifactCount).toBe(3);

            // StopCompany before executing DR drill
            const stopForDr = await httpJson<{ stopped: boolean; stopEpoch: number }>(
              `${baseUrl}/api/company/stop`,
              {
                method: 'POST',
                token: founderToken,
                body: {
                  reason: 'Simulated site failure prior to recovery_epoch DR drill',
                  idempotencyKey: 'p4-s3-stop-dr',
                },
              },
            );
            expect(stopForDr.status).toBe(200);
            expect(stopForDr.json.stopped).toBe(true);

            const cliDrill = await runCli(
              [
                'dr',
                'drill',
                '--backup-snapshot-id',
                backupParsed.snapshotId,
                '--external-anchor-epoch',
                String(backupParsed.recoveryEpochAtBackup + 5),
                '--reconciliation-inventory-ref',
                'dr:p4-s3-inventory-v1',
                '--approval-ref',
                'appr:p4-s3-dr-drill',
                '--idempotency-key',
                'p4-s3-cli-drill',
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(cliDrill.exitCode, cliDrill.stderr).toBe(0);
            const drillParsed = JSON.parse(cliDrill.stdout) as {
              priorRecoveryEpoch: number;
              newRecoveryEpoch: number;
              stopEpochAfterDrill: number;
              rpoMs: number;
              rtoMs: number;
              verdict: string;
              revokedLeaseCount: number;
              unresolvedUnknownDispatchCount: number;
              feedReconciliation: Record<DrReconciliationFeed, { reconciled: boolean }>;
            };
            expect(drillParsed.newRecoveryEpoch).toBeGreaterThan(drillParsed.priorRecoveryEpoch);
            expect(drillParsed.newRecoveryEpoch).toBe(backupParsed.recoveryEpochAtBackup + 6);
            expect(drillParsed.rpoMs).toBeGreaterThanOrEqual(0);
            expect(drillParsed.rtoMs).toBeGreaterThanOrEqual(0);
            expect(drillParsed.verdict).toBe('REARM_CANDIDATE');
            expect(drillParsed.revokedLeaseCount).toBe(2);
            expect(drillParsed.unresolvedUnknownDispatchCount).toBe(1);
            for (const feed of DR_RECONCILIATION_FEEDS) {
              expect(drillParsed.feedReconciliation[feed].reconciled).toBe(true);
            }

            // UNKNOWN external action preserved isolated (status = 'UNKNOWN', never auto-retried)
            const unkCheck = await pool.query<{ readonly status: string }>(
              'SELECT status FROM opc.dispatch_attempt WHERE id = $1',
              [actCommit.result.dispatchAttemptId],
            );
            expect(unkCheck.rows[0]?.status).toBe('UNKNOWN');

            // Old pre-recovery agent Bearer token immediately fails 401 UNAUTHORIZED over HTTP & token lookup!
            const staleTokenHttp = await httpJson<{ error: { code: string } }>(
              `${baseUrl}/api/business/projects`,
              { method: 'GET', token: agentToken },
            );
            expect(staleTokenHttp.status).toBe(401);
            expect(staleTokenHttp.json.error.code).toBe('UNAUTHORIZED');
            expect(await resolveBearerToken(pool, agentToken)).toBeNull();

            // Revoked memory remains invisible in Hybrid RAG after DR drill (DBG-T11), while safe memory stays visible
            const ragPostDr = await httpJson<{
              hits: Array<{ memory: { memoryId: string } }>;
            }>(`${baseUrl}/api/memory/rag`, {
              method: 'POST',
              token: founderToken,
              body: {
                queryText: 'revokedsecretomega777 safepolicyrunbook999',
                limit: 10,
              },
            });
            expect(ragPostDr.status).toBe(200);
            expect(
              ragPostDr.json.hits.some((h) => h.memory.memoryId === revokedMem.result.memory.memoryId),
            ).toBe(false);
            expect(
              ragPostDr.json.hits.some(
                (h) => h.memory.memoryId === promotedMem.result.memory.memoryId,
              ),
            ).toBe(true);

            // Rearm via CLI: stale --expected-recovery-epoch rejected 409 CONFLICT_CAS, exact CAS succeeds
            const staleRearmCli = await runCli(
              [
                'rearm',
                '--expected-stop-epoch',
                String(drillParsed.stopEpochAfterDrill),
                '--expected-recovery-epoch',
                String(drillParsed.newRecoveryEpoch - 1),
                '--approval-ref',
                'appr:p4-s3-rearm',
                '--reconciliation-inventory-ref',
                'dr:p4-s3-inventory-v1',
                '--idempotency-key',
                'p4-s3-rearm-stale',
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(staleRearmCli.exitCode).toBe(1);
            expect(JSON.parse(staleRearmCli.stderr)).toMatchObject({
              error: { code: 'CONFLICT_CAS' },
            });

            const validRearmCli = await runCli(
              [
                'rearm',
                '--expected-stop-epoch',
                String(drillParsed.stopEpochAfterDrill),
                '--expected-recovery-epoch',
                String(drillParsed.newRecoveryEpoch),
                '--approval-ref',
                'appr:p4-s3-rearm',
                '--reconciliation-inventory-ref',
                'dr:p4-s3-inventory-v1',
                '--reason',
                'Phase 4 DR recovery verified',
                '--idempotency-key',
                'p4-s3-rearm-valid',
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(validRearmCli.exitCode, validRearmCli.stderr).toBe(0);
            const rearmParsed = JSON.parse(validRearmCli.stdout) as {
              stopped: boolean;
              stopEpoch: number;
              recoveryEpoch: number;
              reconciliationInventoryRef: string;
            };
            expect(rearmParsed).toMatchObject({
              stopped: false,
              recoveryEpoch: drillParsed.newRecoveryEpoch + 1,
              reconciliationInventoryRef: 'dr:p4-s3-inventory-v1',
            });

            // Old pre-recovery worker lease immediately fails FENCING_EPOCH_STALE even after rearm!
            await expectOpcErrorCode(
              submitStepOutcome(bus, {
                kind: 'heartbeat',
                companyId: seeded.companyId,
                actorPrincipalId: agentId,
                stepId: step2.stepId,
                runId: liveLeaseClaim.result.runId,
                leaseId: liveLeaseClaim.result.leaseId,
                fencingEpoch: liveLeaseClaim.result.fencingEpoch,
                idempotencyKey: 'p4-s3-stale-lease-hb',
              }),
              'FENCING_EPOCH_STALE',
            );

            // Verify fenced step2 transitioned to RETRY_READY (epoch bumped) and interrupted run is LOST (never wedged!)
            const fencedStepRow = await pool.query<{
              readonly status: string;
              readonly epoch: string;
            }>('SELECT status, epoch::text FROM opc.step WHERE company_id = $1 AND id = $2', [
              seeded.companyId,
              step2.stepId,
            ]);
            expect(fencedStepRow.rows[0]?.status).toBe('RETRY_READY');
            expect(Number(fencedStepRow.rows[0]?.epoch)).toBe(
              liveLeaseClaim.result.fencingEpoch + 1,
            );

            const fencedRunRow = await pool.query<{
              readonly status: string;
              readonly ended_at: Date | null;
            }>('SELECT status, ended_at FROM opc.run WHERE company_id = $1 AND id = $2', [
              seeded.companyId,
              liveLeaseClaim.result.runId,
            ]);
            expect(fencedRunRow.rows[0]?.status).toBe('LOST');
            expect(fencedRunRow.rows[0]?.ended_at).not.toBeNull();

            // Fresh post-recovery worker with newly issued active token claims -> submits -> completes step2 cleanly!
            const recoveryWorker = await createPrincipal(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              orgId: seeded.rootOrgId,
              kind: 'agent',
              name: 'S3 Post-DR Recovery Worker',
              permissions: ['step.claim', 'step.result.submit', 'view.query'],
              issueApiToken: true,
              tokenLabel: 's3-post-dr-worker-tok',
              idempotencyKey: 'p4-s3-recovery-worker',
            });
            const recoveryWorkerToken = recoveryWorker.result.apiToken!;
            expect(await resolveBearerToken(pool, recoveryWorkerToken)).toEqual({
              companyId: seeded.companyId,
              principalId: recoveryWorker.result.principalId,
              kind: 'agent',
            });
            const newWorkerAuthHttp = await httpJson(`${baseUrl}/api/business/projects`, {
              method: 'GET',
              token: recoveryWorkerToken,
            });
            expect(newWorkerAuthHttp.status).toBe(200);

            const resumedClaim = await claimStep(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: recoveryWorker.result.principalId,
              stepId: step2.stepId,
              leaseTtlMs: 60_000,
              idempotencyKey: 'p4-s3-post-rearm-claim-s2',
            });
            expect(resumedClaim.result.stepStatus).toBe('RUNNING');
            expect(resumedClaim.result.runStatus).toBe('RUNNING');
            expect(resumedClaim.result.attemptNo).toBe(liveLeaseClaim.result.attemptNo + 1);
            expect(resumedClaim.result.fencingEpoch).toBe(
              liveLeaseClaim.result.fencingEpoch + 2,
            );
            expect(resumedClaim.result.stopEpoch).toBe(rearmParsed.stopEpoch);
            expect(resumedClaim.result.recoveryEpoch).toBe(rearmParsed.recoveryEpoch);

            const resumedSubmit = await submitStepOutcome(bus, {
              kind: 'submit_result',
              companyId: seeded.companyId,
              actorPrincipalId: recoveryWorker.result.principalId,
              taskId: mainTask.result.taskId,
              stepId: step2.stepId,
              runId: resumedClaim.result.runId,
              leaseId: resumedClaim.result.leaseId,
              fencingEpoch: resumedClaim.result.fencingEpoch,
              output: { resumedAfterDr: true },
              idempotencyKey: 'p4-s3-post-rearm-submit-s2',
            });
            expect(resumedSubmit.result).toMatchObject({
              kind: 'submit_result',
              stepStatus: 'VERIFYING',
              taskStatus: 'VERIFYING',
            });

            const verifiedStep2 = await verifyStep(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: reviewer.result.principalId,
              stepId: step2.stepId,
              verdict: 'PASS',
              evidenceRef: 'qa:s3-step2-post-dr-pass',
              idempotencyKey: 'p4-s3-post-rearm-verify-s2',
            });
            expect(verifiedStep2.result.stepStatus).toBe('SUCCEEDED');
            expect(verifiedStep2.result.runStatus).toBe('SUCCEEDED');

            // Register an unreferenced orphan staging artifact (no live refs, no backup dependency) -> GC proves BLOCKED vs DELETE_CANDIDATE (STR-01)
            const artOrphan = await writeAndRegisterArtifact({
              bus,
              store: artifactStore,
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              taskId: mainTask.result.taskId,
              logicalId: 'staging/unreferenced-orphan',
              content: 'ephemeral-staging-orphan-blob',
              idempotencyKey: 'p4-s3-art-orphan',
            });

            interface GcPlanShape {
              readOnly: boolean;
              candidates: Array<{
                artifactVersionId: string;
                decision: string;
                blockingReasons: string[];
              }>;
            }

            const httpGcPlan = await httpJson<GcPlanShape>(`${baseUrl}/api/dr/gc-plan`, {
              method: 'POST',
              token: founderToken,
              body: {},
            });
            expect(httpGcPlan.status).toBe(200);

            const cliGcPlan = await runCli(
              ['dr', 'gc', '--server-url', baseUrl, '--token', founderToken],
              { pool },
            );
            expect(cliGcPlan.exitCode, cliGcPlan.stderr).toBe(0);
            const cliGcParsed = JSON.parse(cliGcPlan.stdout) as GcPlanShape;

            for (const plan of [httpGcPlan.json, cliGcParsed]) {
              expect(plan.readOnly).toBe(true);
              const byId = new Map(plan.candidates.map((c) => [c.artifactVersionId, c]));
              expect(byId.get(artFulfillment.artifactId)?.decision).toBe('BLOCKED');
              expect(byId.get(artFulfillment.artifactId)?.blockingReasons).toEqual(
                expect.arrayContaining(['live_references_exist', 'backup_snapshot_dependency']),
              );
              expect(byId.get(artStep.artifactId)?.decision).toBe('BLOCKED');
              expect(byId.get(artStep.artifactId)?.blockingReasons).toEqual(
                expect.arrayContaining(['live_references_exist', 'backup_snapshot_dependency']),
              );
              expect(byId.get(artBackupOnly.artifactId)?.decision).toBe('BLOCKED');
              expect(byId.get(artBackupOnly.artifactId)?.blockingReasons).toEqual([
                'backup_snapshot_dependency',
              ]);
              expect(byId.get(artOrphan.artifactId)?.decision).toBe('DELETE_CANDIDATE');
              expect(byId.get(artOrphan.artifactId)?.blockingReasons).toEqual([]);
            }

            // Hold blocks even unreferenced orphan, and GC plan never deletes bytes on disk
            const heldGcPlan = await httpJson<GcPlanShape>(`${baseUrl}/api/dr/gc-plan`, {
              method: 'POST',
              token: founderToken,
              body: { heldArtifactIds: [artOrphan.artifactId] },
            });
            expect(heldGcPlan.status).toBe(200);
            const heldOrphan = heldGcPlan.json.candidates.find(
              (c) => c.artifactVersionId === artOrphan.artifactId,
            );
            expect(heldOrphan?.decision).toBe('BLOCKED');
            expect(heldOrphan?.blockingReasons).toContain('legal_or_operational_hold_active');

            const orphanBytes = await artifactStore.readVerified(
              artOrphan.storageRef,
              artOrphan.contentHash,
            );
            expect(Buffer.from(orphanBytes).toString('utf8')).toBe('ephemeral-staging-orphan-blob');

            const cliDrillsRes = await runCli(
              [
                'dr',
                'drills',
                '--backup-snapshot-id',
                backupParsed.snapshotId,
                '--verdict',
                'REARM_CANDIDATE',
                '--server-url',
                baseUrl,
                '--token',
                founderToken,
              ],
              { pool },
            );
            expect(cliDrillsRes.exitCode, cliDrillsRes.stderr).toBe(0);
            expect(JSON.parse(cliDrillsRes.stdout)).toMatchObject({
              drills: [
                expect.objectContaining({
                  backupSnapshotId: backupParsed.snapshotId,
                  verdict: 'REARM_CANDIDATE',
                  newRecoveryEpoch: drillParsed.newRecoveryEpoch,
                }),
              ],
            });
          } finally {
            await app.close().catch(() => undefined);
          }
        });
      } finally {
        await rm(tempStoreDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    90_000,
  );
});
