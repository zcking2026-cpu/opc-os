import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  acceptFulfillment,
  authorizeCustomerCommitment,
  createProduct,
  createProject,
  listCustomerCommitments,
  listProducts,
  listProjects,
  listSupportCases,
  observeOrderRef,
  openSupportCase,
  publishProductVersion,
  recordFulfillment,
  registerCustomerRef,
  transitionCustomerCommitment,
  transitionProduct,
  transitionProject,
  transitionSupportCase,
} from '../../packages/operations/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  stopCompany,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  commitmentId,
  customerRefId,
  fulfillmentAcceptanceId,
  microUsd,
  orderRefId,
  principalId,
  productId,
  projectId,
  supportCaseId,
  type CompanyId,
  type PrincipalId,
  type TaskId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 5,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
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

async function seedArtifactVersion(
  pool: TestPool,
  params: {
    readonly companyId: CompanyId;
    readonly createdByPrincipalId: PrincipalId;
    readonly producerPrincipalId: PrincipalId;
    readonly logicalId: string;
  },
): Promise<{ readonly taskId: TaskId; readonly artifactVersionId: string }> {
  const newTaskId = randomUUID() as TaskId;
  const newArtifactId = randomUUID();
  const orgRes = await pool.query<{ readonly id: string }>(
    'SELECT id FROM opc.organization WHERE company_id = $1 AND parent_org_id IS NULL LIMIT 1',
    [params.companyId],
  );
  const rootOrgId = orgRes.rows[0]?.id ?? null;

  await pool.query(
    `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, owner_principal_id, title)
     VALUES ($1, $2, $3, $4, $4, $5)`,
    [params.companyId, newTaskId, rootOrgId, params.createdByPrincipalId, `Task ${params.logicalId}`],
  );
  await pool.query(
    `INSERT INTO opc.artifact_version (
       company_id, id, task_id, producer_principal_id, logical_id, version, content_hash, storage_ref, byte_length
     ) VALUES ($1, $2, $3, $4, $5, 1, $6, $7, 2048)`,
    [
      params.companyId,
      newArtifactId,
      newTaskId,
      params.producerPrincipalId,
      params.logicalId,
      sha256Hex(`${params.logicalId}-v1`),
      `artifacts/${params.logicalId}-v1.tgz`,
    ],
  );

  return { taskId: newTaskId, artifactVersionId: newArtifactId };
}

describe('M4 Task 3: @opc/operations Commercial Projects, Products, Commitments, Fulfillment SoD & Safe Exit', () => {
  it('manages project lifecycle with CAS and ensures closing/cancelling a project never modifies any product', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Commercial Projects Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-proj-1',
      });
      const bus = new CommandBus(pool);

      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'proj-agent',
        kind: 'agent',
        name: 'PM Agent',
        permissions: ['org.request.route', 'view.query', 'capability.publish'],
      });

      // Product created and moved to OPERATING (should remain completely untouched when projects close/cancel)
      const artifact = await seedArtifactVersion(pool, {
        companyId: seeded.companyId,
        createdByPrincipalId: seeded.founderPrincipalId,
        producerPrincipalId: agent.result.principalId,
        logicalId: 'prod-bundle',
      });
      const prod = await createProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prod-indep-1',
        name: 'Autonomous Analytics Suite',
        maintenanceRef: 'runbook:analytics-v1',
      });
      await publishProductVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prod-indep-v1',
        productId: prod.result.productId,
        artifactVersionId: artifact.artifactVersionId,
        releaseDecisionRef: 'rel:analytics-v1',
        verificationRef: 'verif:analytics-v1',
      });
      const operatingProd = await transitionProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prod-indep-op',
        productId: prod.result.productId,
        targetState: 'OPERATING',
        expectedVersion: 1,
      });
      expect(operatingProd.result.state).toBe('OPERATING');
      expect(operatingProd.result.version).toBe(2);

      // Validation errors on blank fields
      await expectOpcErrorCode(
        createProject(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'proj-bad-name',
          name: '   ',
          goalRef: 'goal:1',
          acceptanceRef: 'acc:1',
        }),
        'VALIDATION_ERROR',
      );

      // Create two projects via RouteOrgRequest (agent + founder)
      const proj1 = await createProject(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'proj-create-1',
        name: 'Q4 Launch Initiative',
        goalRef: 'goal:q4-launch',
        acceptanceRef: 'acc:q4-launch',
      });
      expect(proj1.result.state).toBe('PROPOSED');
      expect(proj1.result.version).toBe(1);
      expect(proj1.result.ownerPrincipalId).toBe(agent.result.principalId);

      const proj2 = await createProject(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'proj-create-2',
        name: 'Cancelled Exploration',
        goalRef: 'goal:explore',
        acceptanceRef: 'acc:explore',
      });

      // Illegal transition PROPOSED -> CLOSED blocked
      await expectOpcErrorCode(
        transitionProject(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'proj-illegal-close',
          projectId: proj1.result.projectId,
          targetState: 'CLOSED',
          expectedVersion: 1,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // PROPOSED -> ACTIVE -> BLOCKED -> ACTIVE -> CLOSED
      const active1 = await transitionProject(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'proj-active-1',
        projectId: proj1.result.projectId,
        targetState: 'ACTIVE',
        expectedVersion: 1,
      });
      expect(active1.result.version).toBe(2);

      // Stale expectedVersion -> CONFLICT_CAS
      await expectOpcErrorCode(
        transitionProject(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'proj-stale-cas',
          projectId: proj1.result.projectId,
          targetState: 'BLOCKED',
          expectedVersion: 1,
        }),
        'CONFLICT_CAS',
      );

      const blocked1 = await transitionProject(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'proj-block-1',
        projectId: proj1.result.projectId,
        targetState: 'BLOCKED',
        expectedVersion: 2,
      });
      const resumed1 = await transitionProject(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'proj-resume-1',
        projectId: proj1.result.projectId,
        targetState: 'ACTIVE',
        expectedVersion: blocked1.result.version,
      });
      const closed1 = await transitionProject(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'proj-close-1',
        projectId: proj1.result.projectId,
        targetState: 'CLOSED',
        expectedVersion: resumed1.result.version,
      });
      expect(closed1.result.state).toBe('CLOSED');
      expect(closed1.result.version).toBe(5);

      const cancelled2 = await transitionProject(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'proj-cancel-2',
        projectId: proj2.result.projectId,
        targetState: 'CANCELLED',
        expectedVersion: 1,
      });
      expect(cancelled2.result.state).toBe('CANCELLED');

      // Terminal CLOSED -> ACTIVE rejected
      await expectOpcErrorCode(
        transitionProject(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'proj-reopen-fail',
          projectId: proj1.result.projectId,
          targetState: 'ACTIVE',
          expectedVersion: 5,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Closing/cancelling projects MUST NOT modify the product!
      const products = await listProducts(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(products.result).toHaveLength(1);
      expect(products.result[0]?.state).toBe('OPERATING');
      expect(products.result[0]?.version).toBe(2);
      expect(products.result[0]?.updatedAtIso).toBe(operatingProd.result.updatedAtIso);

      // listProjects filters cleanly
      const closedProjects = await listProjects(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        state: 'CLOSED',
      });
      expect(closedProjects.result).toHaveLength(1);
      expect(closedProjects.result[0]?.projectId).toBe(proj1.result.projectId);
    });
  });

  it('blocks agents from authorizing commitments (DOP-02), blocks non-OPERATING products with DENY audit, and enforces independent VerifyStep SoD + anti-inflation scope coverage', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Commitments & SoD Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-comm-1',
      });
      const bus = new CommandBus(pool);

      const producerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-producer',
        kind: 'agent',
        name: 'Producer Agent',
        permissions: ['org.request.route', 'step.verify', 'view.query', 'capability.publish'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-reviewer',
        kind: 'human',
        name: 'Independent Verifier',
        permissions: ['step.verify', 'view.query'],
      });
      const commercialService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-service',
        kind: 'service',
        name: 'Commercial Authorizer Service',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      const artifact = await seedArtifactVersion(pool, {
        companyId: seeded.companyId,
        createdByPrincipalId: seeded.founderPrincipalId,
        producerPrincipalId: producerAgent.result.principalId,
        logicalId: 'saas-deliverable',
      });

      // Agent CANNOT create products, publish product versions, register customers, observe orders, or authorize commitments (even with capability.publish grant!)
      await expectOpcErrorCode(
        createProduct(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producerAgent.result.principalId,
          idempotencyKey: 'agent-create-prod-fail',
          name: 'Rogue Product',
          maintenanceRef: 'runbook:rogue',
        }),
        'FORBIDDEN',
      );

      // Founder creates product (DEVELOPMENT)
      const devProduct = await createProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-prod-1',
        name: 'Enterprise Copilot',
        maintenanceRef: 'runbook:copilot-v1',
      });
      expect(devProduct.result.state).toBe('DEVELOPMENT');

      // DEVELOPMENT -> OPERATING fails without a published product_version
      await expectOpcErrorCode(
        transitionProduct(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'op-without-ver-fail',
          productId: devProduct.result.productId,
          targetState: 'OPERATING',
          expectedVersion: 1,
        }),
        'VALIDATION_ERROR',
      );

      const pv1 = await publishProductVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pub-pv1',
        productId: devProduct.result.productId,
        artifactVersionId: artifact.artifactVersionId,
        releaseDecisionRef: 'rel:copilot-1',
        verificationRef: 'verif:copilot-1',
      });
      expect(pv1.result.version).toBe(1);

      // Customer & Order idempotency + validation
      await expectOpcErrorCode(
        registerCustomerRef(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producerAgent.result.principalId,
          idempotencyKey: 'agent-cust-fail',
          provider: 'stripe',
          providerAccount: 'acct_live',
          externalKey: 'cus_rogue',
          displayName: 'Rogue',
          rightsRef: 'rights:1',
        }),
        'FORBIDDEN',
      );

      const cust = await registerCustomerRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: commercialService.result.principalId,
        idempotencyKey: 'reg-cust-1',
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'cus_acme',
        displayName: 'Acme Buyer',
        rightsRef: 'rights:gdpr-acme',
      });
      expect(cust.result.duplicate).toBe(false);

      // Duplicate external key with identical displayName & rightsRef returns idempotently
      const custDup = await registerCustomerRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-cust-1-dup',
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'cus_acme',
        displayName: 'Acme Buyer',
        rightsRef: 'rights:gdpr-acme',
      });
      expect(custDup.result.duplicate).toBe(true);
      expect(custDup.result.customerId).toBe(cust.result.customerId);

      // Conflicting attributes on same externalKey throws IDEMPOTENCY_CONFLICT
      await expectOpcErrorCode(
        registerCustomerRef(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'reg-cust-1-conflict',
          provider: 'stripe',
          providerAccount: 'acct_live',
          externalKey: 'cus_acme',
          displayName: 'Tampered Buyer',
          rightsRef: 'rights:gdpr-acme',
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // Currency validation on observeOrderRef
      await expectOpcErrorCode(
        observeOrderRef(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: commercialService.result.principalId,
          idempotencyKey: 'ord-bad-cur',
          customerId: cust.result.customerId,
          provider: 'stripe',
          providerAccount: 'acct_live',
          externalKey: 'ord_bad',
          currency: 'usd',
          currencyExponent: 2,
        }),
        'VALIDATION_ERROR',
      );

      const ord = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: commercialService.result.principalId,
        idempotencyKey: 'ord-1',
        customerId: cust.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'ord_acme_001',
        currency: 'USD',
        currencyExponent: 2,
      });
      expect(ord.result.duplicate).toBe(false);

      const ordDup = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ord-1-dup',
        customerId: cust.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'ord_acme_001',
        currency: 'USD',
        currencyExponent: 2,
      });
      expect(ordDup.result.duplicate).toBe(true);
      expect(ordDup.result.orderId).toBe(ord.result.orderId);

      // Cannot authorize commitment while product is in DEVELOPMENT (+ durable DENY audit!)
      await expectOpcErrorCode(
        authorizeCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: commercialService.result.principalId,
          idempotencyKey: 'auth-comm-dev-fail',
          customerId: cust.result.customerId,
          orderId: ord.result.orderId,
          productId: devProduct.result.productId,
          productVersion: 1,
          scopeRef: 'scope:dev',
          requiredScopeParts: ['part-1'],
          acceptanceRef: 'acc:dev',
          authorizationRef: 'contract:signed-1',
          deadlineIso: '2026-12-31T23:59:59Z',
        }),
        'INVALID_STATE_TRANSITION',
      );
      const devDenyAudit = await pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.audit_log
         WHERE company_id = $1 AND decision = 'DENY' AND target_type = 'product' AND target_id = $2`,
        [seeded.companyId, devProduct.result.productId],
      );
      expect(devDenyAudit.rows.length).toBeGreaterThanOrEqual(1);

      // Move product to OPERATING -> SALES_PAUSED -> verify SALES_PAUSED blocks new commitments -> OPERATING
      await transitionProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prod-to-op',
        productId: devProduct.result.productId,
        targetState: 'OPERATING',
        expectedVersion: 1,
      });
      await transitionProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prod-to-paused',
        productId: devProduct.result.productId,
        targetState: 'SALES_PAUSED',
        expectedVersion: 2,
      });
      await expectOpcErrorCode(
        authorizeCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'auth-comm-paused-fail',
          customerId: cust.result.customerId,
          orderId: ord.result.orderId,
          productId: devProduct.result.productId,
          productVersion: 1,
          scopeRef: 'scope:paused',
          requiredScopeParts: ['part-1'],
          acceptanceRef: 'acc:paused',
          authorizationRef: 'contract:signed-paused',
          deadlineIso: '2026-12-31T23:59:59Z',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await transitionProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prod-back-to-op',
        productId: devProduct.result.productId,
        targetState: 'OPERATING',
        expectedVersion: 3,
      });

      // Agent STILL blocked from forging commitment even when product is OPERATING (DOP-02)
      await expectOpcErrorCode(
        authorizeCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producerAgent.result.principalId,
          idempotencyKey: 'agent-forge-comm-fail',
          customerId: cust.result.customerId,
          orderId: ord.result.orderId,
          productId: devProduct.result.productId,
          productVersion: 1,
          scopeRef: 'scope:forged',
          requiredScopeParts: ['part-1'],
          acceptanceRef: 'acc:forged',
          authorizationRef: 'agent:chat-promise',
          deadlineIso: '2026-12-31T23:59:59Z',
        }),
        'FORBIDDEN',
      );

      // Authorized service creates commitment with 3 required scope parts
      const commitment = await authorizeCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: commercialService.result.principalId,
        idempotencyKey: 'auth-comm-valid',
        customerId: cust.result.customerId,
        orderId: ord.result.orderId,
        productId: devProduct.result.productId,
        productVersion: 1,
        scopeRef: 'scope:acme-full',
        requiredScopeParts: ['core-deliverable', 'onboarding-pack', 'handover-docs'],
        acceptanceRef: 'acc:acme-criteria',
        authorizationRef: 'contract:acme-2026-001',
        deadlineIso: '2026-12-31T23:59:59Z',
      });
      expect(commitment.result.state).toBe('OPEN');
      expect(commitment.result.requiredScopeParts).toEqual([
        'core-deliverable',
        'onboarding-pack',
        'handover-docs',
      ]);

      // Cannot mark PARTIAL or FULFILLED with zero accepted fulfillments
      await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'comm-premature-partial',
          commitmentId: commitment.result.commitmentId,
          targetState: 'PARTIAL',
          expectedVersion: 1,
        }),
        'VALIDATION_ERROR',
      );

      // Producer agent records fulfillment 1 for 'core-deliverable'
      const ful1 = await recordFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producerAgent.result.principalId,
        idempotencyKey: 'ful-1',
        commitmentId: commitment.result.commitmentId,
        artifactVersionId: artifact.artifactVersionId,
        evidenceRef: 'ev:build-core-1',
        scopePartRef: 'core-deliverable',
      });
      expect(ful1.result.producerPrincipalId).toBe(producerAgent.result.principalId);

      // Self-acceptance MUST fail VerifyStep not_producer SoD!
      await expectOpcErrorCode(
        acceptFulfillment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producerAgent.result.principalId,
          idempotencyKey: 'acc-self-fail',
          commitmentId: commitment.result.commitmentId,
          fulfillmentId: ful1.result.fulfillmentId,
          verdict: 'ACCEPTED',
          evidenceRef: 'ev:self-stamp',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      // Independent reviewer accepts ful1
      const acc1 = await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-1',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful1.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:qa-core-pass',
      });
      expect(acc1.result.verdict).toBe('ACCEPTED');

      // Duplicate delivery for SAME scopePartRef ('core-deliverable') MUST NOT inflate coverage to satisfy FULFILLED!
      const ful1Dup = await recordFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producerAgent.result.principalId,
        idempotencyKey: 'ful-1-dup',
        commitmentId: commitment.result.commitmentId,
        artifactVersionId: artifact.artifactVersionId,
        evidenceRef: 'ev:build-core-2',
        scopePartRef: 'core-deliverable',
      });
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-1-dup',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful1Dup.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:qa-core-pass-2',
      });
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'acc-ful-1-dup-founder',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful1Dup.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:founder-core-pass-3',
      });

      const partialComm = await transitionCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: commercialService.result.principalId,
        idempotencyKey: 'comm-to-partial',
        commitmentId: commitment.result.commitmentId,
        targetState: 'PARTIAL',
        expectedVersion: 1,
      });
      expect(partialComm.result.state).toBe('PARTIAL');
      expect(partialComm.result.version).toBe(2);

      // Attempting FULFILLED still fails VALIDATION_ERROR because onboarding-pack & handover-docs are missing!
      const missingErr = await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: commercialService.result.principalId,
          idempotencyKey: 'comm-fulfilled-missing-scope',
          commitmentId: commitment.result.commitmentId,
          targetState: 'FULFILLED',
          expectedVersion: 2,
        }),
        'VALIDATION_ERROR',
      );
      expect(missingErr.details?.['missingScopeParts']).toEqual([
        'onboarding-pack',
        'handover-docs',
      ]);

      // Deliver onboarding-pack (REJECTED first -> still missing, then ACCEPTED) + handover-docs (DISPUTED)
      const ful2Bad = await recordFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producerAgent.result.principalId,
        idempotencyKey: 'ful-2-bad',
        commitmentId: commitment.result.commitmentId,
        evidenceRef: 'ev:onboarding-bad',
        scopePartRef: 'onboarding-pack',
      });
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-2-bad',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful2Bad.result.fulfillmentId,
        verdict: 'REJECTED',
        evidenceRef: 'ev:qa-onboarding-rejected',
      });
      const rejectedMissingErr = await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: commercialService.result.principalId,
          idempotencyKey: 'comm-fulfilled-rejected-not-enough',
          commitmentId: commitment.result.commitmentId,
          targetState: 'FULFILLED',
          expectedVersion: 2,
        }),
        'VALIDATION_ERROR',
      );
      expect(rejectedMissingErr.details?.['missingScopeParts']).toEqual([
        'onboarding-pack',
        'handover-docs',
      ]);

      const ful2 = await recordFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producerAgent.result.principalId,
        idempotencyKey: 'ful-2',
        commitmentId: commitment.result.commitmentId,
        evidenceRef: 'ev:onboarding-1',
        scopePartRef: 'onboarding-pack',
      });
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-2',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful2.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:qa-onboarding-pass',
      });

      const ful3 = await recordFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producerAgent.result.principalId,
        idempotencyKey: 'ful-3',
        commitmentId: commitment.result.commitmentId,
        evidenceRef: 'ev:handover-1',
        scopePartRef: 'handover-docs',
      });
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-3-disputed',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful3.result.fulfillmentId,
        verdict: 'DISPUTED',
        evidenceRef: 'ev:qa-handover-gap',
      });
      // >= 3 rapid verdicts within sub-millisecond window: ACCEPTED -> DISPUTED -> ACCEPTED -> DISPUTED
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-3-rapid-2',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful3.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:qa-handover-rapid-2',
      });
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-3-rapid-3',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful3.result.fulfillmentId,
        verdict: 'DISPUTED',
        evidenceRef: 'ev:qa-handover-rapid-3',
      });
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-3-rapid-4',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful3.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:qa-handover-rapid-4',
      });
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-3-rapid-5',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful3.result.fulfillmentId,
        verdict: 'DISPUTED',
        evidenceRef: 'ev:qa-handover-rapid-5',
      });

      const ful3VerdictOrder = await pool.query<{
        readonly verdict: string;
        readonly strictly_after_prev: boolean;
      }>(
        `SELECT
           verdict,
           (lag(recorded_at) OVER (ORDER BY recorded_at ASC) IS NULL
            OR recorded_at > lag(recorded_at) OVER (ORDER BY recorded_at ASC)) AS strictly_after_prev
         FROM opc.fulfillment_acceptance
         WHERE company_id = $1 AND fulfillment_id = $2
         ORDER BY recorded_at ASC`,
        [seeded.companyId, ful3.result.fulfillmentId],
      );
      expect(ful3VerdictOrder.rows.map((r) => r.verdict)).toEqual([
        'DISPUTED',
        'ACCEPTED',
        'DISPUTED',
        'ACCEPTED',
        'DISPUTED',
      ]);
      expect(ful3VerdictOrder.rows.every((r) => r.strictly_after_prev)).toBe(true);

      // Disputed latest acceptance deterministically wins & blocks FULFILLED with CONFLICT_CAS
      await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'comm-fulfilled-disputed-fail',
          commitmentId: commitment.result.commitmentId,
          targetState: 'FULFILLED',
          expectedVersion: 2,
        }),
        'CONFLICT_CAS',
      );

      // Resolve dispute on ful3 with independent ACCEPTED verdict -> now FULFILLED succeeds!
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'acc-ful-3-resolved',
        commitmentId: commitment.result.commitmentId,
        fulfillmentId: ful3.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:qa-handover-resolved',
      });

      const fulfilledComm = await transitionCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'comm-to-fulfilled',
        commitmentId: commitment.result.commitmentId,
        targetState: 'FULFILLED',
        expectedVersion: 2,
      });
      expect(fulfilledComm.result.state).toBe('FULFILLED');
      expect(fulfilledComm.result.version).toBe(3);

      // Further fulfillment and acceptance on terminal FULFILLED commitment rejected
      await expectOpcErrorCode(
        recordFulfillment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producerAgent.result.principalId,
          idempotencyKey: 'ful-after-fulfilled-fail',
          commitmentId: commitment.result.commitmentId,
          evidenceRef: 'ev:late',
          scopePartRef: 'extra',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        acceptFulfillment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'acc-after-fulfilled-fail',
          commitmentId: commitment.result.commitmentId,
          fulfillmentId: ful3.result.fulfillmentId,
          verdict: 'DISPUTED',
          evidenceRef: 'ev:late-dispute',
        }),
        'INVALID_STATE_TRANSITION',
      );
    });
  });

  it('enforces safe product exit (PROD-10, FT-20): blocks RETIRING->RETIRED until commitments are transferred/closed (same-customer non-cyclic) and support cases are CLOSED', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Safe Exit Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-exit-1',
      });
      const bus = new CommandBus(pool);

      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'exit-agent',
        kind: 'agent',
        name: 'Support Agent',
        permissions: ['org.request.route', 'view.query'],
      });

      // Legacy product (to retire) & replacement product (OPERATING)
      const legacyProd = await createProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'legacy-prod',
        name: 'Legacy v1',
        maintenanceRef: 'runbook:legacy',
      });
      await publishProductVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'legacy-pv1',
        productId: legacyProd.result.productId,
        releaseDecisionRef: 'rel:legacy-1',
        verificationRef: 'verif:legacy-1',
      });
      await transitionProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'legacy-op',
        productId: legacyProd.result.productId,
        targetState: 'OPERATING',
        expectedVersion: 1,
      });

      const nextProd = await createProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'next-prod',
        name: 'NextGen v2',
        maintenanceRef: 'runbook:nextgen',
      });
      await publishProductVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'next-pv1',
        productId: nextProd.result.productId,
        releaseDecisionRef: 'rel:next-1',
        verificationRef: 'verif:next-1',
      });
      await transitionProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'next-op',
        productId: nextProd.result.productId,
        targetState: 'OPERATING',
        expectedVersion: 1,
      });

      const custA = await registerCustomerRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'exit-cust-a',
        provider: 'stripe',
        providerAccount: 'acct_main',
        externalKey: 'cus_A',
        displayName: 'Customer A',
        rightsRef: 'rights:a',
      });
      const custB = await registerCustomerRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'exit-cust-b',
        provider: 'stripe',
        providerAccount: 'acct_main',
        externalKey: 'cus_B',
        displayName: 'Customer B',
        rightsRef: 'rights:b',
      });

      const ordA = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'exit-ord-a',
        customerId: custA.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_main',
        externalKey: 'ord_A',
        currency: 'USD',
        currencyExponent: 2,
      });
      const ordB = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'exit-ord-b',
        customerId: custB.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_main',
        externalKey: 'ord_B',
        currency: 'USD',
        currencyExponent: 2,
      });

      // Authorize commitment A1 on legacyProd, successor A2 on nextProd, and B1 (different customer) on nextProd
      const commA1 = await authorizeCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'comm-a1',
        customerId: custA.result.customerId,
        orderId: ordA.result.orderId,
        productId: legacyProd.result.productId,
        productVersion: 1,
        scopeRef: 'scope:legacy-sla',
        acceptanceRef: 'acc:legacy-sla',
        authorizationRef: 'auth:legacy-sla',
      });
      // Default requiredScopeParts to [scopeRef] when omitted
      expect(commA1.result.requiredScopeParts).toEqual(['scope:legacy-sla']);

      const commA2 = await authorizeCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'comm-a2',
        customerId: custA.result.customerId,
        orderId: ordA.result.orderId,
        productId: nextProd.result.productId,
        productVersion: 1,
        scopeRef: 'scope:next-sla',
        acceptanceRef: 'acc:next-sla',
        authorizationRef: 'auth:next-sla',
      });
      const commA3 = await authorizeCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'comm-a3',
        customerId: custA.result.customerId,
        orderId: ordA.result.orderId,
        productId: nextProd.result.productId,
        productVersion: 1,
        scopeRef: 'scope:next-sla-3',
        acceptanceRef: 'acc:next-sla-3',
        authorizationRef: 'auth:next-sla-3',
      });
      const commB1 = await authorizeCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'comm-b1',
        customerId: custB.result.customerId,
        orderId: ordB.result.orderId,
        productId: nextProd.result.productId,
        productVersion: 1,
        scopeRef: 'scope:b1',
        acceptanceRef: 'acc:b1',
        authorizationRef: 'auth:b1',
      });

      // Open support case linked to commA1 on legacyProd
      const sc1 = await openSupportCase(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'sc-1',
        customerId: custA.result.customerId,
        commitmentId: commA1.result.commitmentId,
        summary: 'Migration assistance required for Legacy v1',
      });
      expect(sc1.result.state).toBe('OPEN');

      // Cannot jump directly OPERATING -> RETIRED
      await expectOpcErrorCode(
        transitionProduct(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'legacy-jump-retired-fail',
          productId: legacyProd.result.productId,
          targetState: 'RETIRED',
          expectedVersion: 2,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Pause sales -> RETIRING -> publishProductVersion blocked while RETIRING
      await transitionProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'legacy-pause',
        productId: legacyProd.result.productId,
        targetState: 'SALES_PAUSED',
        expectedVersion: 2,
      });
      await transitionProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'legacy-retiring',
        productId: legacyProd.result.productId,
        targetState: 'RETIRING',
        expectedVersion: 3,
      });
      await expectOpcErrorCode(
        publishProductVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'legacy-pub-while-retiring-fail',
          productId: legacyProd.result.productId,
          releaseDecisionRef: 'rel:legacy-2',
          verificationRef: 'verif:legacy-2',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // RETIRING blocks new commitments (+ durable DENY audit)
      await expectOpcErrorCode(
        authorizeCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'legacy-comm-while-retiring-fail',
          customerId: custA.result.customerId,
          orderId: ordA.result.orderId,
          productId: legacyProd.result.productId,
          productVersion: 1,
          scopeRef: 'scope:retiring',
          acceptanceRef: 'acc:retiring',
          authorizationRef: 'auth:retiring',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // RETIRING -> RETIRED blocked while open commitment & open support case exist (CONFLICT_CAS + DENY audit)
      const exitErr1 = await expectOpcErrorCode(
        transitionProduct(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'legacy-retire-blocked-1',
          productId: legacyProd.result.productId,
          targetState: 'RETIRED',
          expectedVersion: 4,
        }),
        'CONFLICT_CAS',
      );
      expect(exitErr1.details?.['openCommitments']).toBe(1);
      expect(exitErr1.details?.['openSupportCases']).toBe(1);

      // Cross-customer transfer rejected
      await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'xfer-cross-cust-fail',
          commitmentId: commA1.result.commitmentId,
          targetState: 'TRANSFERRED',
          expectedVersion: 1,
          successorCommitmentId: commB1.result.commitmentId,
          transferEvidenceRef: 'xfer:invalid-cross',
        }),
        'VALIDATION_ERROR',
      );

      // Self-transfer & missing evidence rejected
      await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'xfer-self-fail',
          commitmentId: commA1.result.commitmentId,
          targetState: 'TRANSFERRED',
          expectedVersion: 1,
          successorCommitmentId: commA1.result.commitmentId,
          transferEvidenceRef: 'xfer:self',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'xfer-blank-ev-fail',
          commitmentId: commA1.result.commitmentId,
          targetState: 'TRANSFERRED',
          expectedVersion: 1,
          successorCommitmentId: commA2.result.commitmentId,
          transferEvidenceRef: '   ',
        }),
        'VALIDATION_ERROR',
      );

      // Valid transfer A1 -> A2
      const xferA1 = await transitionCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'xfer-a1-to-a2',
        commitmentId: commA1.result.commitmentId,
        targetState: 'TRANSFERRED',
        expectedVersion: 1,
        successorCommitmentId: commA2.result.commitmentId,
        transferEvidenceRef: 'xfer:signed-migration-addendum',
      });
      expect(xferA1.result.state).toBe('TRANSFERRED');
      expect(xferA1.result.successorCommitmentId).toBe(commA2.result.commitmentId);

      // Cycle detection: transferring A2 -> A1 fails with explicit cycle rejection; multi-hop A2 -> A3 works, then A3 -> A1 fails with cycle!
      const cycleErr1 = await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'xfer-cycle-a2-a1-fail',
          commitmentId: commA2.result.commitmentId,
          targetState: 'TRANSFERRED',
          expectedVersion: 1,
          successorCommitmentId: commA1.result.commitmentId,
          transferEvidenceRef: 'xfer:cycle-back',
        }),
        'VALIDATION_ERROR',
      );
      expect(cycleErr1.message).toMatch(/cycle/i);

      const xferA2 = await transitionCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'xfer-a2-to-a3',
        commitmentId: commA2.result.commitmentId,
        targetState: 'TRANSFERRED',
        expectedVersion: 1,
        successorCommitmentId: commA3.result.commitmentId,
        transferEvidenceRef: 'xfer:chain-hop-2',
      });
      expect(xferA2.result.state).toBe('TRANSFERRED');

      const cycleErr2 = await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'xfer-cycle-a3-a1-fail',
          commitmentId: commA3.result.commitmentId,
          targetState: 'TRANSFERRED',
          expectedVersion: 1,
          successorCommitmentId: commA1.result.commitmentId,
          transferEvidenceRef: 'xfer:to-cycle',
        }),
        'VALIDATION_ERROR',
      );
      expect(cycleErr2.message).toMatch(/cycle/i);

      // Transferring to a terminal (CANCELLED or FULFILLED) successor fails VALIDATION_ERROR
      const cancelledSuccessor = await authorizeCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'comm-a-cancelled-target',
        customerId: custA.result.customerId,
        orderId: ordA.result.orderId,
        productId: nextProd.result.productId,
        productVersion: 1,
        scopeRef: 'scope:cancelled-target',
        acceptanceRef: 'acc:cancelled-target',
        authorizationRef: 'auth:cancelled-target',
      });
      await transitionCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'comm-a-cancel-it',
        commitmentId: cancelledSuccessor.result.commitmentId,
        targetState: 'CANCELLED',
        expectedVersion: 1,
      });
      await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'xfer-to-cancelled-fail',
          commitmentId: commA3.result.commitmentId,
          targetState: 'TRANSFERRED',
          expectedVersion: 1,
          successorCommitmentId: cancelledSuccessor.result.commitmentId,
          transferEvidenceRef: 'xfer:to-cancelled',
        }),
        'VALIDATION_ERROR',
      );

      const fulfilledSuccessor = await authorizeCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'comm-a-fulfilled-target',
        customerId: custA.result.customerId,
        orderId: ordA.result.orderId,
        productId: nextProd.result.productId,
        productVersion: 1,
        scopeRef: 'scope:fulfilled-target',
        acceptanceRef: 'acc:fulfilled-target',
        authorizationRef: 'auth:fulfilled-target',
      });
      const fulSucc = await recordFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'ful-succ-target',
        commitmentId: fulfilledSuccessor.result.commitmentId,
        evidenceRef: 'ev:succ',
        scopePartRef: 'scope:fulfilled-target',
      });
      await acceptFulfillment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'acc-succ-target',
        commitmentId: fulfilledSuccessor.result.commitmentId,
        fulfillmentId: fulSucc.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:acc-succ',
      });
      await transitionCustomerCommitment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'comm-a-fulfill-it',
        commitmentId: fulfilledSuccessor.result.commitmentId,
        targetState: 'FULFILLED',
        expectedVersion: 1,
      });
      await expectOpcErrorCode(
        transitionCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'xfer-to-fulfilled-fail',
          commitmentId: commA3.result.commitmentId,
          targetState: 'TRANSFERRED',
          expectedVersion: 1,
          successorCommitmentId: fulfilledSuccessor.result.commitmentId,
          transferEvidenceRef: 'xfer:to-fulfilled',
        }),
        'VALIDATION_ERROR',
      );

      // Move support case OPEN -> INVESTIGATING -> RESOLVED (unclosed!) -> STILL blocks product retirement!
      await transitionSupportCase(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'sc-1-inv',
        caseId: sc1.result.caseId,
        targetState: 'INVESTIGATING',
        expectedVersion: 1,
      });
      await transitionSupportCase(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'sc-1-res',
        caseId: sc1.result.caseId,
        targetState: 'RESOLVED',
        expectedVersion: 2,
      });

      const exitErr2 = await expectOpcErrorCode(
        transitionProduct(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'legacy-retire-blocked-2',
          productId: legacyProd.result.productId,
          targetState: 'RETIRED',
          expectedVersion: 4,
        }),
        'CONFLICT_CAS',
      );
      expect(exitErr2.details?.['openCommitments']).toBe(0);
      expect(exitErr2.details?.['openSupportCases']).toBe(1);

      const retireDenies = await pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.audit_log
         WHERE company_id = $1 AND decision = 'DENY' AND target_type = 'product' AND target_id = $2`,
        [seeded.companyId, legacyProd.result.productId],
      );
      expect(retireDenies.rows.length).toBeGreaterThanOrEqual(2);

      // Close support case -> now RETIRING -> RETIRED succeeds!
      await transitionSupportCase(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'sc-1-close',
        caseId: sc1.result.caseId,
        targetState: 'CLOSED',
        expectedVersion: 3,
      });

      const retired = await transitionProduct(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'legacy-retire-ok',
        productId: legacyProd.result.productId,
        targetState: 'RETIRED',
        expectedVersion: 4,
      });
      expect(retired.result.state).toBe('RETIRED');
      expect(retired.result.version).toBe(5);

      // RETIRED also blocks new commitments (+ durable DENY audit)
      await expectOpcErrorCode(
        authorizeCustomerCommitment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'legacy-comm-while-retired-fail',
          customerId: custA.result.customerId,
          orderId: ordA.result.orderId,
          productId: legacyProd.result.productId,
          productVersion: 1,
          scopeRef: 'scope:retired',
          acceptanceRef: 'acc:retired',
          authorizationRef: 'auth:retired',
        }),
        'INVALID_STATE_TRANSITION',
      );
    });
  });

  it('enforces cross-tenant isolation, StopCompany write fencing, and stopped-company read visibility', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Tenant Alpha',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-iso-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Tenant Beta',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-iso-b',
      });
      const bus = new CommandBus(pool);

      const projA = await createProject(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'iso-proj-a',
        name: 'Alpha Project',
        goalRef: 'goal:a',
        acceptanceRef: 'acc:a',
      });
      const prodA = await createProduct(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'iso-prod-a',
        name: 'Alpha Product',
        maintenanceRef: 'runbook:a',
      });
      await publishProductVersion(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'iso-pv-a',
        productId: prodA.result.productId,
        releaseDecisionRef: 'rel:a',
        verificationRef: 'verif:a',
      });
      await transitionProduct(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'iso-op-a',
        productId: prodA.result.productId,
        targetState: 'OPERATING',
        expectedVersion: 1,
      });
      const custA = await registerCustomerRef(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'iso-cust-a',
        provider: 'stripe',
        providerAccount: 'acct_a',
        externalKey: 'cus_a',
        displayName: 'Alpha Customer',
        rightsRef: 'rights:a',
      });
      const ordA = await observeOrderRef(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'iso-ord-a',
        customerId: custA.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_a',
        externalKey: 'ord_a',
        currency: 'USD',
        currencyExponent: 2,
      });
      const commA = await authorizeCustomerCommitment(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'iso-comm-a',
        customerId: custA.result.customerId,
        orderId: ordA.result.orderId,
        productId: prodA.result.productId,
        productVersion: 1,
        scopeRef: 'scope:a',
        acceptanceRef: 'acc:a',
        authorizationRef: 'auth:a',
      });
      const fulA = await recordFulfillment(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.t0WorkerPrincipalId,
        idempotencyKey: 'iso-ful-a',
        commitmentId: commA.result.commitmentId,
        evidenceRef: 'ev:a',
        scopePartRef: 'scope:a',
      });
      const accA = await acceptFulfillment(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'iso-acc-a',
        commitmentId: commA.result.commitmentId,
        fulfillmentId: fulA.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:acc-a',
      });
      const caseA = await openSupportCase(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'iso-sc-a',
        customerId: custA.result.customerId,
        commitmentId: commA.result.commitmentId,
        summary: 'Alpha case',
      });

      // Cross-tenant attempts from Company B targeting Company A resources fail NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        transitionProject(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'x-proj',
          projectId: projectId(projA.result.projectId),
          targetState: 'ACTIVE',
          expectedVersion: 1,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        transitionProduct(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'x-prod',
          productId: productId(prodA.result.productId),
          targetState: 'SALES_PAUSED',
          expectedVersion: 2,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        authorizeCustomerCommitment(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'x-comm',
          customerId: customerRefId(custA.result.customerId),
          orderId: orderRefId(ordA.result.orderId),
          productId: productId(prodA.result.productId),
          productVersion: 1,
          scopeRef: 'scope:x',
          acceptanceRef: 'acc:x',
          authorizationRef: 'auth:x',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        acceptFulfillment(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'x-acc',
          commitmentId: commitmentId(commA.result.commitmentId),
          fulfillmentId: fulA.result.fulfillmentId,
          verdict: 'ACCEPTED',
          evidenceRef: 'ev:x',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        transitionSupportCase(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'x-sc',
          caseId: supportCaseId(caseA.result.caseId),
          targetState: 'INVESTIGATING',
          expectedVersion: 1,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Cross-tenant ownerPrincipalId and acceptanceId collision fail opaque NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        createProject(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'x-owner-proj',
          ownerPrincipalId: principalId(companyA.founderPrincipalId),
          name: 'Cross-Tenant Owner',
          goalRef: 'goal:x',
          acceptanceRef: 'acc:x',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      const prodB = await createProduct(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'iso-prod-b',
        name: 'Beta Product',
        maintenanceRef: 'runbook:b',
      });
      await publishProductVersion(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'iso-pv-b',
        productId: prodB.result.productId,
        releaseDecisionRef: 'rel:b',
        verificationRef: 'verif:b',
      });
      await transitionProduct(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'iso-op-b',
        productId: prodB.result.productId,
        targetState: 'OPERATING',
        expectedVersion: 1,
      });
      const custB = await registerCustomerRef(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'iso-cust-b',
        provider: 'stripe',
        providerAccount: 'acct_b',
        externalKey: 'cus_b',
        displayName: 'Beta Customer',
        rightsRef: 'rights:b',
      });
      const ordB = await observeOrderRef(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'iso-ord-b',
        customerId: custB.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_b',
        externalKey: 'ord_b',
        currency: 'USD',
        currencyExponent: 2,
      });
      const commB = await authorizeCustomerCommitment(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'iso-comm-b',
        customerId: custB.result.customerId,
        orderId: ordB.result.orderId,
        productId: prodB.result.productId,
        productVersion: 1,
        scopeRef: 'scope:b',
        acceptanceRef: 'acc:b',
        authorizationRef: 'auth:b',
      });
      const fulB = await recordFulfillment(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.t0WorkerPrincipalId,
        idempotencyKey: 'iso-ful-b',
        commitmentId: commB.result.commitmentId,
        evidenceRef: 'ev:b',
        scopePartRef: 'scope:b',
      });
      await expectOpcErrorCode(
        acceptFulfillment(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'x-acc-id-collision',
          acceptanceId: fulfillmentAcceptanceId(accA.result.acceptanceId),
          commitmentId: commB.result.commitmentId,
          fulfillmentId: fulB.result.fulfillmentId,
          verdict: 'ACCEPTED',
          evidenceRef: 'ev:x-acc-id',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Invalid list* limits (<= 0 or > 1000) fail VALIDATION_ERROR
      for (const badLimit of [0, -1, 1001]) {
        await expectOpcErrorCode(
          listProjects(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            limit: badLimit,
          }),
          'VALIDATION_ERROR',
        );
        await expectOpcErrorCode(
          listProducts(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            limit: badLimit,
          }),
          'VALIDATION_ERROR',
        );
        await expectOpcErrorCode(
          listCustomerCommitments(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            limit: badLimit,
          }),
          'VALIDATION_ERROR',
        );
        await expectOpcErrorCode(
          listSupportCases(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            limit: badLimit,
          }),
          'VALIDATION_ERROR',
        );
      }

      // StopCompany blocks mutations while preserving read-only QueryAuthorizedView visibility
      await stopCompany(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'stop-a',
        reason: 'Emergency halt check',
      });
      await expectOpcErrorCode(
        createProject(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'stopped-proj-fail',
          name: 'Blocked Project',
          goalRef: 'g',
          acceptanceRef: 'a',
        }),
        'COMPANY_STOPPED',
      );

      const listedProjects = await listProjects(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
      });
      expect(listedProjects.result).toHaveLength(1);

      const listedProducts = await listProducts(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
      });
      expect(listedProducts.result).toHaveLength(1);
      expect(listedProducts.result[0]?.versions).toHaveLength(1);

      const listedCommitments = await listCustomerCommitments(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
      });
      expect(listedCommitments.result).toHaveLength(1);
      expect(listedCommitments.result[0]?.fulfillments).toHaveLength(1);
      expect(listedCommitments.result[0]?.acceptances).toHaveLength(1);

      const listedCases = await listSupportCases(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
      });
      expect(listedCases.result).toHaveLength(1);
      expect(listedCases.result[0]?.caseId).toBe(caseA.result.caseId);
    });
  });
});
