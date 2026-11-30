import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addLineageEdge,
  proposeMemory,
  promoteMemory,
  publishCapability,
  quarantineOrRevokeCapability,
  recordCapabilityEvaluation,
  registerCapabilityVersion,
  revokeMemoryOrSource,
  transitionCapabilityVersion,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import { DeterministicEmbeddingProvider } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPrincipal,
  createTask,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  reconcileFact,
  releaseReservation,
  reserveBudget,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  addProviderLimitRule,
  markTicketHandoff,
  registerProviderAccount,
  releaseOrObserveTicket,
  requestGatewaySlot,
} from '../../packages/kernel/src/services/quota-queue.js';
import {
  acceptHandoff,
  activateManifest,
  commitHandoff,
  compileManifest,
  deprecateManifest,
  detachConsumer,
  evaluateManifest,
  prepareHandoff,
  proposeBlueprint,
  reviewBlueprint,
  revokeManifest,
  startManifestTrial,
  subscribeConsumer,
} from '../../packages/org/src/index.js';
import {
  acceptFulfillment,
  authorizeCustomerCommitment,
  buildAssetInventoryHealth,
  createProduct,
  evaluateAssetRetirementReadiness,
  executeControlledAssetRetirement,
  listAssetRetirements,
  listTechDebtItems,
  observeOrderRef,
  openSupportCase,
  proposeEstimatedRevenue,
  publishProductVersion,
  reconcileCommercialFact,
  recordFulfillment,
  registerCustomerRef,
  registerTechDebtItem,
  restorePriorAssetVersion,
  transitionCustomerCommitment,
  transitionProduct,
  transitionSupportCase,
  transitionTechDebtItem,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  techDebtId,
  type CapabilityId,
  type CompanyId,
  type OrgId,
  type PrincipalId,
  type ProductId,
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

async function countDeniedAudits(
  pool: TestPool,
  companyIdValue: CompanyId,
  targetType?: string,
): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1
       AND decision = 'DENY'
       AND ($2::text IS NULL OR target_type = $2)`,
    [companyIdValue, targetType ?? null],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function countCommandReceipts(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function createAndActivateCapability(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly producerPrincipalId: PrincipalId;
    readonly reviewerPrincipalId: PrincipalId;
    readonly publisherPrincipalId: PrincipalId;
    readonly ownerOrgId: OrgId;
    readonly slug: string;
    readonly keyPrefix: string;
    readonly dependencies?: readonly CapabilityId[];
  },
): Promise<{ readonly capabilityId: CapabilityId; readonly versionId: string }> {
  const reg = await registerCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.producerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-reg`,
    slug: params.slug,
    kind: 'Tool',
    ownerOrgId: params.ownerOrgId,
    description: `Capability ${params.slug}`,
    contentHash: sha256Hex(`cap-${params.slug}`),
    ...(params.dependencies !== undefined ? { dependencies: params.dependencies } : {}),
    worstCaseCostMicroUsd: microUsd(10_000n),
  });

  await transitionCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-eval-state`,
    capabilityVersionId: reg.result.version.versionId,
    targetStatus: 'EVALUATING',
  });

  await recordCapabilityEvaluation(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-eval-rec`,
    capabilityVersionId: reg.result.version.versionId,
    datasetRef: `ds:${params.slug}`,
    datasetHash: sha256Hex(`ds-${params.slug}`),
    rubricHash: sha256Hex(`rubric-${params.slug}`),
    verdict: 'PASS',
    evidenceRef: `ev:${params.slug}`,
    profileMetrics: {
      sampleSize: 10,
      observedPasses: 10,
      unknownCount: 0,
      p95LatencyMs: 50,
      avgCostMicroUsd: microUsd(1_000n),
    },
  });

  await publishCapability(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.publisherPrincipalId,
    idempotencyKey: `${params.keyPrefix}-canary`,
    capabilityVersionId: reg.result.version.versionId,
    targetStatus: 'CANARY',
    reason: 'Initial canary',
  });

  await publishCapability(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.publisherPrincipalId,
    idempotencyKey: `${params.keyPrefix}-active`,
    capabilityVersionId: reg.result.version.versionId,
    targetStatus: 'ACTIVE',
    reason: 'Promoted to active',
  });

  return {
    capabilityId: reg.result.capability.capabilityId,
    versionId: reg.result.version.versionId,
  };
}

describe('M5 Task 4: Asset Inventory Health, Tech Debt Register & 7-Blocker Controlled Retirement (CXG-02)', () => {
  it('supports tech debt CRUD, CAS transitions, anti-agent self-waiver protection, idempotent BigInt replay, and QueryAuthorizedView listing', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'TechDebt Alpha Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-td-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'TechDebt Beta Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-td-b',
      });

      const agent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'td-agent',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'TechDebt Tracker Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query', 'capability.publish'],
      });
      const inactiveHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'td-inactive-human',
        orgId: companyA.rootOrgId,
        kind: 'human',
        name: 'Inactive Owner',
        active: false,
        permissions: ['org.request.route'],
      });

      // Rejects blank fields, negative cost, inactive owner, and cross-tenant owner
      await expectOpcErrorCode(
        registerTechDebtItem(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'td-err-blank',
          assetRef: '   ',
          assetKind: 'capability',
          criticality: 'STANDARD',
          ownerPrincipalId: companyA.founderPrincipalId,
          purpose: 'Track legacy shim',
          maintenanceCommitment: 'Weekly check',
          exitCriteria: 'Delete shim',
          upkeepCostMicroUsd: microUsd(100n),
        }),
        'VALIDATION_ERROR',
      );

      await expectOpcErrorCode(
        registerTechDebtItem(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'td-err-neg',
          assetRef: 'cap:legacy-shim',
          assetKind: 'capability',
          criticality: 'STANDARD',
          ownerPrincipalId: companyA.founderPrincipalId,
          purpose: 'Track legacy shim',
          maintenanceCommitment: 'Weekly check',
          exitCriteria: 'Delete shim',
          upkeepCostMicroUsd: -1n as never,
        }),
        'VALIDATION_ERROR',
      );

      const denyBeforeInactive = await countDeniedAudits(
        pool,
        companyA.companyId,
        'tech_debt_item',
      );
      await expectOpcErrorCode(
        registerTechDebtItem(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'td-err-inactive-owner',
          assetRef: 'cap:legacy-shim',
          assetKind: 'capability',
          criticality: 'STANDARD',
          ownerPrincipalId: inactiveHuman.result.principalId,
          purpose: 'Track legacy shim',
          maintenanceCommitment: 'Weekly check',
          exitCriteria: 'Delete shim',
          upkeepCostMicroUsd: microUsd(500_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId, 'tech_debt_item')).toBe(
        denyBeforeInactive + 1,
      );

      await expectOpcErrorCode(
        registerTechDebtItem(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'td-err-cross-owner',
          assetRef: 'cap:legacy-shim',
          assetKind: 'capability',
          criticality: 'STANDARD',
          ownerPrincipalId: companyB.founderPrincipalId,
          purpose: 'Track legacy shim',
          maintenanceCommitment: 'Weekly check',
          exitCriteria: 'Delete shim',
          upkeepCostMicroUsd: microUsd(500_000n),
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Register via agent (RouteOrgRequest allowed for operational tracking)
      const explicitTdId = techDebtId(randomUUID());
      const created = await registerTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'td-reg-1',
        techDebtId: explicitTdId,
        assetRef: 'capability:legacy-parser',
        assetKind: 'capability',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: companyA.founderPrincipalId,
        purpose: 'Preserve legacy webhook fallback while migrating clients',
        maintenanceCommitment: 'Monitor DLQ daily and rotate TLS certs',
        exitCriteria: 'Zero v1 callers for 30 days',
        upkeepCostMicroUsd: microUsd(1_250_000n),
      });
      expect(created.replayed).toBe(false);
      expect(created.result.techDebtId).toBe(explicitTdId);
      expect(created.result.status).toBe('OPEN');
      expect(created.result.version).toBe(1);
      expect(created.result.upkeepCostMicroUsd).toBe(1_250_000n);

      // Idempotent replay preserves exact BigInt
      const replayedCreate = await registerTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'td-reg-1',
        techDebtId: explicitTdId,
        assetRef: 'capability:legacy-parser',
        assetKind: 'capability',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: companyA.founderPrincipalId,
        purpose: 'Preserve legacy webhook fallback while migrating clients',
        maintenanceCommitment: 'Monitor DLQ daily and rotate TLS certs',
        exitCriteria: 'Zero v1 callers for 30 days',
        upkeepCostMicroUsd: microUsd(1_250_000n),
      });
      expect(replayedCreate.replayed).toBe(true);
      expect(typeof replayedCreate.result.upkeepCostMicroUsd).toBe('bigint');
      expect(replayedCreate.result.upkeepCostMicroUsd).toBe(1_250_000n);

      // Verify TECH_DEBT_REGISTERED outbox event
      const regEv = await pool.query<{ readonly event_type: string; readonly aggregate_id: string }>(
        `SELECT event_type, aggregate_id
         FROM opc.outbox_event
         WHERE company_id = $1 AND aggregate_id = $2`,
        [companyA.companyId, explicitTdId],
      );
      expect(regEv.rows.some((r) => r.event_type === 'TECH_DEBT_REGISTERED')).toBe(true);

      // Invalid state transition OPEN -> RESOLVED directly rejected
      await expectOpcErrorCode(
        transitionTechDebtItem(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'td-trans-invalid',
          techDebtId: explicitTdId,
          expectedVersion: 1,
          nextStatus: 'RESOLVED',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Anti-agent waiver guard: agent CANNOT self-waive to ACCEPTED_RISK or WONT_FIX even with capability.publish grant!
      const denyBeforeAgentWaiver = await countDeniedAudits(
        pool,
        companyA.companyId,
        'tech_debt_item',
      );
      await expectOpcErrorCode(
        transitionTechDebtItem(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'td-agent-waive-risk',
          techDebtId: explicitTdId,
          expectedVersion: 1,
          nextStatus: 'ACCEPTED_RISK',
          reason: 'Agent tries to waive own tech debt',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        transitionTechDebtItem(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'td-agent-wontfix',
          techDebtId: explicitTdId,
          expectedVersion: 1,
          nextStatus: 'WONT_FIX',
          reason: 'Agent tries to mark WONT_FIX',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId, 'tech_debt_item')).toBe(
        denyBeforeAgentWaiver + 2,
      );

      // Agent CAN operationally transition OPEN -> TRIAGED -> MITIGATING
      const triaged = await transitionTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'td-triaged',
        techDebtId: explicitTdId,
        expectedVersion: 1,
        nextStatus: 'TRIAGED',
        upkeepCostMicroUsd: microUsd(900_000n),
        reason: 'Scoped migration plan approved',
      });
      expect(triaged.result.status).toBe('TRIAGED');
      expect(triaged.result.version).toBe(2);
      expect(triaged.result.upkeepCostMicroUsd).toBe(900_000n);

      // Stale expectedVersion -> CONFLICT_CAS
      await expectOpcErrorCode(
        transitionTechDebtItem(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'td-stale-cas',
          techDebtId: explicitTdId,
          expectedVersion: 1,
          nextStatus: 'MITIGATING',
        }),
        'CONFLICT_CAS',
      );

      // Human CAN transition TRIAGED -> ACCEPTED_RISK, and reopen ACCEPTED_RISK -> OPEN, then MITIGATING -> RESOLVED
      const accepted = await transitionTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'td-human-accept-risk',
        techDebtId: explicitTdId,
        expectedVersion: 2,
        nextStatus: 'ACCEPTED_RISK',
        reason: 'Deferred until Q3 partner cutover',
      });
      expect(accepted.result.status).toBe('ACCEPTED_RISK');
      expect(accepted.result.version).toBe(3);

      // Idempotent replay of transition preserves exact BigInt
      const acceptedReplay = await transitionTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'td-human-accept-risk',
        techDebtId: explicitTdId,
        expectedVersion: 2,
        nextStatus: 'ACCEPTED_RISK',
        reason: 'Deferred until Q3 partner cutover',
      });
      expect(acceptedReplay.replayed).toBe(true);
      expect(acceptedReplay.result.upkeepCostMicroUsd).toBe(900_000n);

      // Register second item for filtering & cross-tenant isolation check
      await registerTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'td-reg-2',
        assetRef: 'product:widget-pro',
        assetKind: 'product',
        criticality: 'LOW',
        ownerPrincipalId: companyA.founderPrincipalId,
        purpose: 'Clean up old CSS skin',
        maintenanceCommitment: 'None needed',
        exitCriteria: 'Remove stylesheet',
        upkeepCostMicroUsd: microUsd(100_000n),
      });

      const receiptsBeforeList = await countCommandReceipts(pool, companyA.companyId);
      const filtered = await listTechDebtItems(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        criticality: 'CRITICAL_GUARD',
        status: 'ACCEPTED_RISK',
      });
      expect(filtered.result).toHaveLength(1);
      expect(filtered.result[0]!.techDebtId).toBe(explicitTdId);
      expect(filtered.result[0]!.upkeepCostMicroUsd).toBe(900_000n);

      // QueryAuthorizedView writes zero receipts
      expect(await countCommandReceipts(pool, companyA.companyId)).toBe(receiptsBeforeList);

      // Cross-tenant isolation: Company B gets empty list and NOT_FOUND_OR_FORBIDDEN on Company A ID
      const listB = await listTechDebtItems(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
      });
      expect(listB.result).toHaveLength(0);

      await expectOpcErrorCode(
        transitionTechDebtItem(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'td-cross-trans',
          techDebtId: explicitTdId,
          expectedVersion: 3,
          nextStatus: 'OPEN',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('aggregates live multi-subsystem Asset Inventory Health with exact BigInt upkeep sums and zero receipt writes', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Inventory Corp A',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-inv-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Inventory Corp B',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-inv-b',
      });

      const humanReviewer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-rev',
        orgId: companyA.rootOrgId,
        kind: 'human',
        name: 'Inventory Reviewer',
        permissions: ['capability.publish', 'step.verify', 'org.request.route', 'view.query'],
      });
      const agentA1 = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-ag1',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'Active Agent 1',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
      });
      const embedder = new DeterministicEmbeddingProvider();
      await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-ag2',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'Retired Agent 2',
        agentLifecycle: 'RETIRED',
        active: false,
      });

      // 2 Capabilities: one ACTIVE, one DEPRECATED
      const capActive = await createAndActivateCapability(bus, {
        companyId: companyA.companyId,
        producerPrincipalId: companyA.t0WorkerPrincipalId,
        reviewerPrincipalId: humanReviewer.result.principalId,
        publisherPrincipalId: companyA.founderPrincipalId,
        ownerOrgId: companyA.rootOrgId,
        slug: 'inv-cap-active',
        keyPrefix: 'inv-cap1',
      });
      const capDeprecated = await createAndActivateCapability(bus, {
        companyId: companyA.companyId,
        producerPrincipalId: companyA.t0WorkerPrincipalId,
        reviewerPrincipalId: humanReviewer.result.principalId,
        publisherPrincipalId: companyA.founderPrincipalId,
        ownerOrgId: companyA.rootOrgId,
        slug: 'inv-cap-dep',
        keyPrefix: 'inv-cap2',
      });
      await transitionCapabilityVersion(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-cap2-dep',
        capabilityVersionId: capDeprecated.versionId,
        targetStatus: 'DEPRECATED',
        reason: 'Replaced soon',
      });

      // 2 Products: one OPERATING with an OPEN commitment, one RETIRING -> RETIRED
      const prodOp = await createProduct(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-prod-op',
        name: 'Core API SaaS',
        maintenanceRef: 'maint:core-api',
      });
      const prodVer = await publishProductVersion(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-prod-ver',
        productId: prodOp.result.productId,
        releaseDecisionRef: 'rel:core-1',
        verificationRef: 'ver:core-1',
      });
      await transitionProduct(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-prod-to-op',
        productId: prodOp.result.productId,
        targetState: 'OPERATING',
        expectedVersion: 1,
      });

      const cust = await registerCustomerRef(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-cust',
        provider: 'stripe',
        providerAccount: 'acct_inv',
        externalKey: 'cus_inv_1',
        displayName: 'Acme Buyer',
        rightsRef: 'rights:commercial',
      });
      const order = await observeOrderRef(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-order',
        customerId: cust.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_inv',
        externalKey: 'ord_inv_1',
        currency: 'USD',
      });
      const commitment = await authorizeCustomerCommitment(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-commit',
        customerId: cust.result.customerId,
        orderId: order.result.orderId,
        productId: prodOp.result.productId,
        productVersion: prodVer.result.version,
        scopeRef: 'scope:api-sla',
        acceptanceRef: 'acc:api-sla',
        authorizationRef: 'auth:founder',
      });
      await openSupportCase(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-case',
        customerId: cust.result.customerId,
        commitmentId: commitment.result.commitmentId,
        summary: 'Onboarding latency question',
      });

      // 2 Memories: 1 active PROMOTED, 1 revoked via revokeMemoryOrSource
      const memActive = await proposeMemory(bus, embedder, {
        companyId: companyA.companyId,
        actorPrincipalId: agentA1.result.principalId,
        idempotencyKey: 'inv-mem1-prop',
        orgId: companyA.rootOrgId,
        scopeRef: 'org:root',
        purpose: 'sop',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Active SOP',
        contentText: 'Always validate input hashes.',
        sourceRef: 'src:sop-active',
      });
      await verifyMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: humanReviewer.result.principalId,
        idempotencyKey: 'inv-mem1-ver',
        memoryId: memActive.result.memory.memoryId,
        verdict: 'PASS',
      });
      await promoteMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-mem1-prom',
        memoryId: memActive.result.memory.memoryId,
      });

      const memRevoked = await proposeMemory(bus, embedder, {
        companyId: companyA.companyId,
        actorPrincipalId: agentA1.result.principalId,
        idempotencyKey: 'inv-mem2-prop',
        orgId: companyA.rootOrgId,
        scopeRef: 'org:root',
        purpose: 'sop',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Bad Fact',
        contentText: 'Corrupted external feed claim.',
        sourceRef: 'src:bad-feed',
      });
      await verifyMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: humanReviewer.result.principalId,
        idempotencyKey: 'inv-mem2-ver',
        memoryId: memRevoked.result.memory.memoryId,
        verdict: 'PASS',
      });
      await promoteMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-mem2-prom',
        memoryId: memRevoked.result.memory.memoryId,
      });
      await revokeMemoryOrSource(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-mem2-rev',
        memoryId: memRevoked.result.memory.memoryId,
        reason: 'Bad upstream feed',
      });

      // Tech Debt items: 1 OPEN CRITICAL_GUARD (300_000n), 1 ACCEPTED_RISK (200_000n), 1 RESOLVED (999_999n excluded from active!)
      await registerTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-td1',
        assetRef: `capability:${capActive.capabilityId}`,
        assetKind: 'capability',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: companyA.founderPrincipalId,
        purpose: 'Guard check',
        maintenanceCommitment: 'Weekly check',
        exitCriteria: 'Automated check',
        upkeepCostMicroUsd: microUsd(300_000n),
      });
      const tdAccept = await registerTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-td2',
        assetRef: `capability:${capDeprecated.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
        ownerPrincipalId: companyA.founderPrincipalId,
        purpose: 'Keep deprecated fallback for partner B',
        maintenanceCommitment: 'Monitor alerts',
        exitCriteria: 'Partner B upgrade',
        upkeepCostMicroUsd: microUsd(200_000n),
      });
      await transitionTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-td2-acc',
        techDebtId: tdAccept.result.techDebtId,
        expectedVersion: 1,
        nextStatus: 'ACCEPTED_RISK',
        reason: 'Temporary partner window',
      });
      const tdResolved = await registerTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-td3',
        assetRef: 'workflow:old-cron',
        assetKind: 'workflow',
        criticality: 'LOW',
        ownerPrincipalId: companyA.founderPrincipalId,
        purpose: 'Old cron',
        maintenanceCommitment: 'None',
        exitCriteria: 'Replaced',
        upkeepCostMicroUsd: microUsd(999_999n),
      });
      await transitionTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-td3-tri',
        techDebtId: tdResolved.result.techDebtId,
        expectedVersion: 1,
        nextStatus: 'TRIAGED',
      });
      await transitionTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-td3-res',
        techDebtId: tdResolved.result.techDebtId,
        expectedVersion: 2,
        nextStatus: 'RESOLVED',
      });

      // Seed a BLOCKED and a RETIRED asset retirement record for companyA
      await executeControlledAssetRetirement(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-ret-blocked',
        assetRef: `capability:${capActive.capabilityId}`,
        assetKind: 'capability',
        criticality: 'CRITICAL_GUARD',
        reason: 'Attempt naive delete without override',
      });
      const cleanScratchProd = await createProduct(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-prod-ret',
        name: 'Scratch Utility Product',
        maintenanceRef: 'maint:scratch',
      });
      await executeControlledAssetRetirement(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'inv-ret-ok',
        assetRef: `product:${cleanScratchProd.result.productId}`,
        assetKind: 'product',
        criticality: 'LOW',
        reason: 'Decommission unused utility product',
      });

      // Ensure Company B noise does not leak into Company A
      await registerTechDebtItem(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'inv-b-td',
        assetRef: 'cap:b-only',
        assetKind: 'capability',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: companyB.founderPrincipalId,
        purpose: 'Company B isolation check',
        maintenanceCommitment: 'Weekly',
        exitCriteria: 'Delete',
        upkeepCostMicroUsd: microUsd(8_888_888n),
      });

      const receiptsBefore = await countCommandReceipts(pool, companyA.companyId);
      const health = await buildAssetInventoryHealth(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
      });
      expect(await countCommandReceipts(pool, companyA.companyId)).toBe(receiptsBefore);

      expect(health.result.companyId).toBe(companyA.companyId);
      expect(health.result.capabilities.totalIdentities).toBe(2);
      expect(health.result.capabilities.activeHeadCount).toBe(2);
      expect(health.result.capabilities.activeVersionCount).toBe(1);
      expect(health.result.capabilities.deprecatedVersionCount).toBe(1);

      expect(health.result.products.totalCount).toBe(2);
      expect(health.result.products.activeCount).toBe(1);
      expect(health.result.products.retiredCount).toBe(1);
      expect(health.result.products.byState.OPERATING).toBe(1);
      expect(health.result.products.byState.RETIRED).toBe(1);

      expect(health.result.memories.totalIdentities).toBe(2);
      expect(health.result.memories.activeCount).toBe(1);
      expect(health.result.memories.revokedCount).toBe(1);

      expect(health.result.agents.totalCount).toBe(2);
      expect(health.result.agents.activeCount).toBe(1);
      expect(health.result.agents.retiredCount).toBe(1);

      expect(health.result.techDebt.totalCount).toBe(3);
      expect(health.result.techDebt.openCount).toBe(1);
      expect(health.result.techDebt.acceptedRiskCount).toBe(1);
      expect(health.result.techDebt.resolvedCount).toBe(1);
      expect(health.result.techDebt.activeCount).toBe(2);
      expect(health.result.techDebt.criticalGuardActiveCount).toBe(1);
      expect(typeof health.result.techDebt.totalActiveUpkeepCostMicroUsd).toBe('bigint');
      expect(health.result.techDebt.totalActiveUpkeepCostMicroUsd).toBe(500_000n);

      expect(health.result.obligations.openCommitmentsCount).toBe(1);
      expect(health.result.obligations.openSupportCasesCount).toBe(1);
      expect(health.result.obligations.totalOpenObligations).toBe(2);

      expect(health.result.retirements.totalCount).toBe(2);
      expect(health.result.retirements.byDecision.BLOCKED).toBe(1);
      expect(health.result.retirements.byDecision.RETIRED).toBe(1);
    });
  });

  it('fails closed on reverse lineage closure overflow (> 4096 nodes) and enforces CRITICAL_GUARD anti-naive-deletion & tech-debt criticality escalation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Overflow Guard Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-ovf',
      });

      // 1) Multi-hop closure + overflow test:
      // Insert 4097 distinct edges targeting 'cap:overflow-target'
      const rootOverflowRef = 'cap:overflow-target';
      await pool.query(
        `INSERT INTO opc.asset_lineage_edge (company_id, id, source_ref, target_ref, relation, created_by_principal_id)
         SELECT $1, gen_random_uuid(), 'downstream-node-' || lpad(g::text, 4, '0'), $3, 'USES', $2
         FROM generate_series(1, 4097) AS g`,
        [company.companyId, company.founderPrincipalId, rootOverflowRef],
      );

      const readinessOvf = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: rootOverflowRef,
        assetKind: 'capability',
        criticality: 'LOW',
      });
      expect(readinessOvf.result.lineageClosureComplete).toBe(false);
      expect(readinessOvf.result.impactedCount).toBe(4096);
      expect(readinessOvf.result.impactedRefs).toHaveLength(4096);
      expect(readinessOvf.result.decision).toBe('BLOCKED');
      expect(readinessOvf.result.blockingReasons).toContain('lineage_closure_incomplete_or_overflow');

      const denyBeforeOvf = await countDeniedAudits(
        pool,
        company.companyId,
        'asset_retirement_record',
      );
      const execOvf = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'ovf-retire-attempt',
        assetRef: rootOverflowRef,
        assetKind: 'capability',
        criticality: 'LOW',
        reason: 'Retire despite massive unknown impact fan-out',
      });
      expect(execOvf.result.decision).toBe('BLOCKED');
      expect(execOvf.result.lineageComplete).toBe(false);
      expect(execOvf.result.impactedCount).toBe(4096);
      expect(await countDeniedAudits(pool, company.companyId, 'asset_retirement_record')).toBe(
        denyBeforeOvf + 1,
      );

      // 2) CRITICAL_GUARD escalation from opc.tech_debt_item even if caller tries passing criticality: 'LOW'
      const guardedRef = 'guard:p0-budget-circuit';
      await registerTechDebtItem(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'guard-td-reg',
        assetRef: guardedRef,
        assetKind: 'guard',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: company.founderPrincipalId,
        purpose: 'Hard budget cutoff enforcement',
        maintenanceCommitment: 'Always verify on release',
        exitCriteria: 'Replaced by kernel circuit v2',
        upkeepCostMicroUsd: microUsd(50_000n),
      });

      const naiveReadiness = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: guardedRef,
        assetKind: 'guard',
        criticality: 'LOW', // Caller attempts to downgrade severity!
      });
      expect(naiveReadiness.result.requestedCriticality).toBe('LOW');
      expect(naiveReadiness.result.effectiveCriticality).toBe('CRITICAL_GUARD');
      expect(naiveReadiness.result.decision).toBe('BLOCKED');
      expect(naiveReadiness.result.blockingReasons).toContain(
        'critical_guard_requires_explicit_override',
      );

      // Explicit override without reason ALSO blocked
      const execNoReason = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'guard-ret-no-reason',
        assetRef: guardedRef,
        assetKind: 'guard',
        criticality: 'LOW',
        explicitCriticalOverrideApproval: true,
        criticalOverrideReason: '   ',
        reason: 'Try overriding with whitespace reason',
      });
      expect(execNoReason.result.decision).toBe('BLOCKED');
      expect(execNoReason.result.criticality).toBe('CRITICAL_GUARD');
      expect(execNoReason.result.blockingReasons).toContain(
        'critical_guard_override_reason_required',
      );

      // Explicit human override + non-blank override reason + 0 blockers succeeds -> RETIRED
      const execOverrideOk = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'guard-ret-ok',
        assetRef: guardedRef,
        assetKind: 'guard',
        criticality: 'LOW',
        explicitCriticalOverrideApproval: true,
        criticalOverrideReason: 'Kernel v2 guard verified in 90-day window (ADR-019)',
        replacementRef: 'guard:p0-budget-circuit-v2',
        reason: 'Decommission v1 guard after v2 rollout',
      });
      expect(execOverrideOk.result.decision).toBe('RETIRED');
      expect(execOverrideOk.result.criticality).toBe('CRITICAL_GUARD');
      expect(execOverrideOk.result.replacementRef).toBe('guard:p0-budget-circuit-v2');

      const records = await listAssetRetirements(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: guardedRef,
      });
      expect(records.result.map((r) => r.decision)).toEqual(['RETIRED', 'BLOCKED']);
    });
  });

  it('blocks retirement across every one of the 7 mandatory blocker categories in live PG16 and succeeds cleanly once drained/resolved', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Seven Blockers Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-7b',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: '7b-reviewer',
        orgId: company.rootOrgId,
        kind: 'human',
        name: 'Reviewer Human',
        permissions: [
          'capability.publish',
          'step.verify',
          'view.query',
          'action.approve',
          'action.reconcile',
          'usage.settle',
          'org.request.route',
        ],
      });
      const workerAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: '7b-worker-agent',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'Worker Agent 7B',
        agentLifecycle: 'ACTIVE',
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
      });
      const env = await openEnvelope(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: '7b-env',
        accountId: company.budgetAccountId,
        orgId: company.rootOrgId,
        label: 'env-7b',
        capMicroUsd: microUsd(10_000_000n),
      });

      // ----------------------------------------------------------------------
      // Blocker 1: activeConsumers (multi-hop lineage downstream cap + active consumer_subscription)
      // ----------------------------------------------------------------------
      const baseCap = await createAndActivateCapability(bus, {
        companyId: company.companyId,
        producerPrincipalId: company.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: company.founderPrincipalId,
        ownerOrgId: company.rootOrgId,
        slug: 'b1-base-cap',
        keyPrefix: 'b1-base',
      });
      const midCap = await createAndActivateCapability(bus, {
        companyId: company.companyId,
        producerPrincipalId: company.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: company.founderPrincipalId,
        ownerOrgId: company.rootOrgId,
        slug: 'b1-mid-cap',
        keyPrefix: 'b1-mid',
      });
      const leafCap = await createAndActivateCapability(bus, {
        companyId: company.companyId,
        producerPrincipalId: company.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: company.founderPrincipalId,
        ownerOrgId: company.rootOrgId,
        slug: 'b1-leaf-cap',
        keyPrefix: 'b1-leaf',
      });
      await addLineageEdge(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-edge-mid-base',
        sourceRef: `capability:${midCap.capabilityId}`,
        targetRef: `capability:${baseCap.capabilityId}`,
        relation: 'USES',
      });
      await addLineageEdge(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-edge-leaf-mid',
        sourceRef: `capability:${leafCap.capabilityId}`,
        targetRef: `capability:${midCap.capabilityId}`,
        relation: 'DERIVED_FROM',
      });

      const prodTask = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-prod-task',
        orgId: company.rootOrgId,
        title: 'Producer Task',
        steps: [{ stepKey: 's1', title: 'S1', capabilityRef: `capability:${baseCap.capabilityId}` }],
      });
      const consTask = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-cons-task',
        orgId: company.rootOrgId,
        title: 'Consumer Task',
        steps: [{ stepKey: 's1', title: 'S1' }],
      });
      await addLineageEdge(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-edge-task-cap',
        sourceRef: `task:${prodTask.result.taskId}`,
        targetRef: `capability:${baseCap.capabilityId}`,
        relation: 'USES',
      });
      const sub = await subscribeConsumer(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-sub',
        producerTaskId: prodTask.result.taskId,
        consumerTaskId: consTask.result.taskId,
        consumerOrgId: company.rootOrgId,
      });

      const b1Readiness = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: `capability:${baseCap.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
      });
      expect(b1Readiness.result.lineageClosureComplete).toBe(true);
      expect(b1Readiness.result.impactedRefs).toContain(`capability:${midCap.capabilityId}`);
      expect(b1Readiness.result.impactedRefs).toContain(`capability:${leafCap.capabilityId}`);
      expect(b1Readiness.result.impactedRefs).toContain(`task:${prodTask.result.taskId}`);
      expect(b1Readiness.result.blockers.activeConsumers).toBeGreaterThanOrEqual(4);
      expect(b1Readiness.result.decision).toBe('BLOCKED');

      // Drain Blocker 1: detach subscription, cancel consumer/producer tasks, retire leaf & mid capabilities
      await detachConsumer(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-detach',
        subscriptionId: sub.result.subscriptionId,
      });
      await pool.query(
        `UPDATE opc.task SET status = 'COMPLETED', completed_at = clock_timestamp()
         WHERE company_id = $1 AND id = ANY($2::uuid[])`,
        [company.companyId, [prodTask.result.taskId, consTask.result.taskId]],
      );
      await pool.query(
        `UPDATE opc.step SET status = 'SUCCEEDED' WHERE company_id = $1 AND task_id = $2`,
        [company.companyId, prodTask.result.taskId],
      );
      // Leaf first, then mid!
      const retLeaf = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-ret-leaf',
        assetRef: `capability:${leafCap.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
        reason: 'Drain leaf before mid',
      });
      expect(retLeaf.result.decision).toBe('RETIRED');

      const retMid = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-ret-mid',
        assetRef: `capability:${midCap.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
        reason: 'Drain mid before base',
      });
      expect(retMid.result.decision).toBe('RETIRED');

      // Now baseCap is cleanly retirable AND atomically disables capability_head + capability_version!
      const retBase = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b1-ret-base',
        assetRef: `capability:${baseCap.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
        reason: 'All downstream consumers drained',
      });
      expect(retBase.result.decision).toBe('RETIRED');
      expect(retBase.result.totalBlockers).toBe(0);

      const baseCapStateRes = await pool.query<{
        readonly enabled: boolean;
        readonly status: string;
      }>(
        `SELECT ch.enabled, cv.status
         FROM opc.capability_head ch
         JOIN opc.capability_version cv
           ON cv.company_id = ch.company_id AND cv.id = ch.active_version_id
         WHERE ch.company_id = $1 AND ch.capability_id = $2`,
        [company.companyId, baseCap.capabilityId],
      );
      expect(baseCapStateRes.rows[0]?.enabled).toBe(false);
      expect(baseCapStateRes.rows[0]?.status).toBe('RETIRED');

      // ----------------------------------------------------------------------
      // Blockers 2, 4, 5: unresolvedEffects + unreleasedResources + unsettledCosts on a step/action/ticket/reservation
      // ----------------------------------------------------------------------
      const execCapRef = 'cap:b2-b4-b5-target';
      const task2 = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b2-task',
        orgId: company.rootOrgId,
        envelopeId: env.result.envelopeId,
        title: 'Task for B2/B4/B5',
        steps: [
          {
            stepKey: 's1',
            title: 'External call',
            executionTier: 'T1',
            capabilityRef: execCapRef,
            envelopeId: env.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        taskId: task2.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'b2-task-ready',
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        taskId: task2.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: 2,
        idempotencyKey: 'b2-task-active',
      });

      const step2Id = task2.result.steps[0]!.stepId;
      const claim = await claimStep(bus, {
        companyId: company.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        stepId: step2Id,
        idempotencyKey: 'b2-claim',
      });

      const resv = await reserveBudget(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b5-reserve',
        envelopeId: env.result.envelopeId,
        amountMicroUsd: microUsd(250_000n),
        principalId: workerAgent.result.principalId,
        taskId: task2.result.taskId,
        stepId: step2Id,
      });

      const prov = await registerProviderAccount(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-prov',
        providerName: 'openai',
        accountFingerprint: 'fp-7b-1',
        credentialRef: 'vault://7b/openai',
      });
      await addProviderLimitRule(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-rule',
        providerAccountId: prov.result.providerAccountId,
        dimension: 'CONCURRENCY',
        limitValue: 5,
      });
      const ticket = await requestGatewaySlot(bus, {
        companyId: company.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        idempotencyKey: 'b4-ticket',
        taskId: task2.result.taskId,
        stepId: step2Id,
        runId: claim.result.runId,
        leaseId: claim.result.leaseId,
        providerAccountId: prov.result.providerAccountId,
        requestKind: 'llm',
        requestKey: execCapRef,
      });

      const prep = await prepareAction(bus, {
        companyId: company.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        idempotencyKey: 'b2-prep',
        taskId: task2.result.taskId,
        stepId: step2Id,
        runId: claim.result.runId,
        capabilityRef: execCapRef,
        businessKey: 'b2-biz-1',
        params: { target: 'webhook' },
        reservationId: resv.result.reservationId,
        estimatedCostMicroUsd: microUsd(100_000n),
        requiresApproval: true,
      });
      const appr = await approveAction(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b2-appr',
        actionIntentId: prep.result.actionIntentId,
        expectedParamsHash: prep.result.paramsHash,
      });
      const committed = await commitAction(bus, {
        companyId: company.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        idempotencyKey: 'b2-commit',
        actionIntentId: prep.result.actionIntentId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
        approvalId: appr.result.approvalId,
        ticketId: ticket.result.ticketId,
        reservationId: resv.result.reservationId,
      });
      await markTicketHandoff(bus, {
        companyId: company.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        idempotencyKey: 'b4-ticket-handoff',
        ticketId: ticket.result.ticketId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: company.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        idempotencyKey: 'b2-handoff',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });

      // Unreconciled commercial ESTIMATED fact tied via evidenceRef = execCapRef
      const estFact = await proposeEstimatedRevenue(bus, {
        companyId: company.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        idempotencyKey: 'b5-est-fact',
        provider: 'stripe',
        providerAccount: 'acct_7b',
        eventKey: 'evt_7b_est_1',
        amountMinor: 500_000n,
        currency: 'USD',
        evidenceRef: execCapRef,
      });

      const blockedB245 = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: execCapRef,
        assetKind: 'capability',
        criticality: 'STANDARD',
      });
      expect(blockedB245.result.decision).toBe('BLOCKED');
      expect(blockedB245.result.blockers.activeConsumers).toBeGreaterThanOrEqual(1); // running step
      expect(blockedB245.result.blockers.unresolvedEffects).toBe(1); // HANDOFF_MARKED dispatch attempt
      expect(blockedB245.result.blockers.unreleasedResources).toBeGreaterThanOrEqual(2); // lease + RESERVED ticket
      expect(blockedB245.result.blockers.unsettledCosts).toBe(2); // HELD reservation + unreconciled ESTIMATED fact

      // Drain Blocker 2, 4, 5 step-by-step:
      // a) Reconcile dispatch_attempt (NO_EFFECT) + release reservation
      await reconcileFact(bus, {
        companyId: company.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'b2-reconcile',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        resolvedAttemptStatus: 'NO_EFFECT',
        resolvedIntentStatus: 'FAILED',
        evidenceRef: 'ev:b2-reconciled',
        releaseReservationOnNoEffect: false,
      });
      await releaseReservation(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b5-release-resv',
        reservationId: resv.result.reservationId,
      });
      await reconcileCommercialFact(bus, {
        companyId: company.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'b5-reconcile-fact',
        factId: estFact.result.fact.factId,
        status: 'MATCHED',
        evidenceRef: 'ev:b5-matched',
      });
      // b) Release ticket + release lease + mark step SUCCEEDED / task COMPLETED
      await releaseOrObserveTicket(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b4-release-ticket',
        ticketId: ticket.result.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'ev:b4-ticket-released',
      });
      await pool.query(
        `UPDATE opc.lease SET active = false, released_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [company.companyId, claim.result.leaseId],
      );
      await pool.query(
        `UPDATE opc.step SET status = 'SUCCEEDED' WHERE company_id = $1 AND id = $2`,
        [company.companyId, step2Id],
      );
      await pool.query(
        `UPDATE opc.task SET status = 'COMPLETED', completed_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [company.companyId, task2.result.taskId],
      );

      const retB245 = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b245-retire-ok',
        assetRef: execCapRef,
        assetKind: 'capability',
        criticality: 'STANDARD',
        reason: 'Effects reconciled, resources released, costs settled',
      });
      expect(retB245.result.decision).toBe('RETIRED');
      expect(retB245.result.totalBlockers).toBe(0);

      // ----------------------------------------------------------------------
      // Blocker 3: openObligations (customer_commitment OPEN + support_case OPEN)
      // ----------------------------------------------------------------------
      const prodB3 = await createProduct(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-prod',
        name: 'Product B3',
        maintenanceRef: 'maint:b3',
      });
      const prodB3Ver = await publishProductVersion(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-prod-ver',
        productId: prodB3.result.productId,
        releaseDecisionRef: 'rel:b3',
        verificationRef: 'ver:b3',
      });
      await transitionProduct(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-prod-op',
        productId: prodB3.result.productId,
        targetState: 'OPERATING',
        expectedVersion: 1,
      });

      const custB3 = await registerCustomerRef(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-cust',
        provider: 'stripe',
        providerAccount: 'acct_b3',
        externalKey: 'cus_b3',
        displayName: 'Customer B3',
        rightsRef: 'rights:b3',
      });
      const orderB3 = await observeOrderRef(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-ord',
        customerId: custB3.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_b3',
        externalKey: 'ord_b3',
        currency: 'USD',
      });
      const commitB3 = await authorizeCustomerCommitment(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-commit',
        customerId: custB3.result.customerId,
        orderId: orderB3.result.orderId,
        productId: prodB3.result.productId,
        productVersion: prodB3Ver.result.version,
        scopeRef: 'scope:b3',
        acceptanceRef: 'acc:b3',
        authorizationRef: 'auth:b3',
      });
      const caseB3 = await openSupportCase(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-case',
        customerId: custB3.result.customerId,
        commitmentId: commitB3.result.commitmentId,
        summary: 'Active support ticket before product sunset',
      });

      const blockedB3 = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: `product:${prodB3.result.productId}`,
        assetKind: 'product',
        criticality: 'STANDARD',
      });
      expect(blockedB3.result.decision).toBe('BLOCKED');
      expect(blockedB3.result.blockers.openObligations).toBe(2);

      // Record + independently accept fulfillment, fulfill commitment & close support case -> retires product cleanly to RETIRED!
      const fulB3 = await recordFulfillment(bus, {
        companyId: company.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        idempotencyKey: 'b3-fulfill-rec',
        commitmentId: commitB3.result.commitmentId,
        evidenceRef: 'ev:b3-delivered',
        scopePartRef: 'scope:b3',
      });
      await acceptFulfillment(bus, {
        companyId: company.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'b3-fulfill-acc',
        commitmentId: commitB3.result.commitmentId,
        fulfillmentId: fulB3.result.fulfillmentId,
        verdict: 'ACCEPTED',
        evidenceRef: 'ev:b3-accepted',
      });
      await transitionCustomerCommitment(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-commit-ful',
        commitmentId: commitB3.result.commitmentId,
        targetState: 'FULFILLED',
        expectedVersion: 1,
      });
      await transitionSupportCase(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-case-res',
        caseId: caseB3.result.caseId,
        targetState: 'RESOLVED',
        expectedVersion: 1,
      });
      await transitionSupportCase(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-case-cls',
        caseId: caseB3.result.caseId,
        targetState: 'CLOSED',
        expectedVersion: 2,
      });

      const retB3 = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b3-retire-ok',
        assetRef: `product:${prodB3.result.productId}`,
        assetKind: 'product',
        criticality: 'STANDARD',
        reason: 'Commitments fulfilled and support closed',
      });
      expect(retB3.result.decision).toBe('RETIRED');
      expect(retB3.result.totalBlockers).toBe(0);

      const prodStateRes = await pool.query<{ readonly state: string }>(
        'SELECT state FROM opc.product WHERE company_id = $1 AND id = $2',
        [company.companyId, prodB3.result.productId],
      );
      expect(prodStateRes.rows[0]?.state).toBe('RETIRED');

      // ----------------------------------------------------------------------
      // Blocker 6: untransferredResponsibilities (open handoff_record -> transfer)
      // ----------------------------------------------------------------------
      const oldOwnerAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b6-old-owner',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'Retiring Owner Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['task.create', 'org.request.route', 'view.query'],
      });
      const newOwnerAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b6-new-owner',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'Successor Owner Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
      });
      const handoffTask = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: oldOwnerAgent.result.principalId,
        idempotencyKey: 'b6-task',
        orgId: company.rootOrgId,
        title: 'Handoff Ownership Task',
        steps: [{ stepKey: 's1', title: 'Work' }],
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        taskId: handoffTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'b6-task-ready',
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        taskId: handoffTask.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: 2,
        idempotencyKey: 'b6-task-active',
      });
      const handoff = await prepareHandoff(bus, {
        companyId: company.companyId,
        actorPrincipalId: oldOwnerAgent.result.principalId,
        idempotencyKey: 'b6-prep-handoff',
        taskId: handoffTask.result.taskId,
        newOwnerId: newOwnerAgent.result.principalId,
        packageRef: 'pkg:b6-context',
        packagePayload: { note: 'transfer' },
      });

      const blockedB6 = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: `agent:${oldOwnerAgent.result.principalId}`,
        assetKind: 'agent',
        criticality: 'STANDARD',
      });
      expect(blockedB6.result.decision).toBe('BLOCKED');
      expect(blockedB6.result.blockers.untransferredResponsibilities).toBeGreaterThanOrEqual(1);

      await acceptHandoff(bus, {
        companyId: company.companyId,
        actorPrincipalId: newOwnerAgent.result.principalId,
        idempotencyKey: 'b6-accept',
        handoffId: handoff.result.handoffId,
        acceptanceRef: 'acc:b6-ready',
      });
      await commitHandoff(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b6-commit',
        handoffId: handoff.result.handoffId,
      });

      const retB6 = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b6-retire-ok',
        assetRef: `agent:${oldOwnerAgent.result.principalId}`,
        assetKind: 'agent',
        criticality: 'STANDARD',
        reason: 'Responsibilities transferred to successor',
      });
      expect(retB6.result.decision).toBe('RETIRED');
      expect(retB6.result.totalBlockers).toBe(0);

      // ----------------------------------------------------------------------
      // Blocker 7: unknownDependencies
      // ----------------------------------------------------------------------
      const blockedB7 = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: 'workflow:opaque-external-bridge',
        assetKind: 'workflow',
        criticality: 'STANDARD',
        unknownDependenciesCount: 2,
      });
      expect(blockedB7.result.decision).toBe('BLOCKED');
      expect(blockedB7.result.blockers.unknownDependencies).toBe(2);
      expect(blockedB7.result.blockingReasons).toContain('blocker:unknownDependencies:2');

      const retB7 = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b7-retire-ok',
        assetRef: 'workflow:opaque-external-bridge',
        assetKind: 'workflow',
        criticality: 'STANDARD',
        unknownDependenciesCount: 0,
        reason: 'All external dependencies inventoried and zero found',
      });
      expect(retB7.result.decision).toBe('RETIRED');
    });
  });

  it('prevents tombstone resurrection in restorePriorAssetVersion, blocks agents, and enforces immutability & cross-tenant isolation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Rollback Safe Corp A',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rb-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Rollback Safe Corp B',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rb-b',
      });

      const reviewer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rb-rev',
        orgId: companyA.rootOrgId,
        kind: 'human',
        name: 'RB Reviewer',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });
      const embedder = new DeterministicEmbeddingProvider();
      const agentWithPublishGrant = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rb-agent',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'RB Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['capability.publish', 'view.query'],
      });

      // Seed revoked memory tombstone
      const mem = await proposeMemory(bus, embedder, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rb-mem-prop',
        orgId: companyA.rootOrgId,
        scopeRef: 'org:root',
        purpose: 'sop',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Revoked Prior Config',
        contentText: 'Do not use old credentials.',
        sourceRef: 'src:rb-bad',
      });
      await verifyMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'rb-mem-ver',
        memoryId: mem.result.memory.memoryId,
        verdict: 'PASS',
      });
      await promoteMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rb-mem-prom',
        memoryId: mem.result.memory.memoryId,
      });
      await revokeMemoryOrSource(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rb-mem-rev',
        memoryId: mem.result.memory.memoryId,
        reason: 'Compromised source',
      });

      // Seed quarantined capability tombstone + clean replacement capability
      const quarantinedCap = await createAndActivateCapability(bus, {
        companyId: companyA.companyId,
        producerPrincipalId: companyA.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: companyA.founderPrincipalId,
        ownerOrgId: companyA.rootOrgId,
        slug: 'rb-quar-cap',
        keyPrefix: 'rb-qcap',
      });
      await quarantineOrRevokeCapability(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rb-qcap-quar',
        capabilityId: quarantinedCap.capabilityId,
        action: 'QUARANTINE',
        reason: 'Security incident',
      });

      const cleanReplacementCap = await createAndActivateCapability(bus, {
        companyId: companyA.companyId,
        producerPrincipalId: companyA.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: companyA.founderPrincipalId,
        ownerOrgId: companyA.rootOrgId,
        slug: 'rb-clean-cap',
        keyPrefix: 'rb-ccap',
      });

      // 1) Agent principal FORBIDDEN from controlled retirement or restorePriorAssetVersion (+ DENY audit)
      const denyBeforeAgent = await countDeniedAudits(
        pool,
        companyA.companyId,
        'asset_retirement_record',
      );
      await expectOpcErrorCode(
        executeControlledAssetRetirement(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentWithPublishGrant.result.principalId,
          idempotencyKey: 'rb-agent-ret',
          assetRef: 'workflow:agent-forbidden',
          assetKind: 'workflow',
          criticality: 'LOW',
          reason: 'Agent attempts retirement',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentWithPublishGrant.result.principalId,
          idempotencyKey: 'rb-agent-restore',
          assetRef: 'workflow:v2',
          assetKind: 'workflow',
          priorRef: 'workflow:v1',
          approvedReplacementReleaseRef: `capability:${cleanReplacementCap.capabilityId}`,
          reason: 'Agent attempts rollback',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId, 'asset_retirement_record')).toBe(
        denyBeforeAgent + 2,
      );

      // 2) Rejects restoring revoked memory tombstone
      const denyBeforeTomb = await countDeniedAudits(
        pool,
        companyA.companyId,
        'asset_retirement_record',
      );
      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'rb-revoked-mem',
          assetRef: 'workflow:mem-consumer',
          assetKind: 'memory',
          priorRef: `memory:${mem.result.memory.memoryId}`,
          approvedReplacementReleaseRef: `capability:${cleanReplacementCap.capabilityId}`,
          reason: 'Attempt rollback to revoked memory',
        }),
        'FORBIDDEN',
      );

      // 3) Rejects restoring quarantined capability tombstone
      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'rb-quar-cap-try',
          assetRef: 'workflow:cap-consumer',
          assetKind: 'capability',
          priorRef: `capability_version:${quarantinedCap.versionId}`,
          approvedReplacementReleaseRef: `capability:${cleanReplacementCap.capabilityId}`,
          reason: 'Attempt rollback to quarantined capability version',
        }),
        'FORBIDDEN',
      );

      // 3b) Also rejects quarantined capability referenced by 'capability:<slug>' AND bare '<capUuid>'
      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'rb-quar-cap-slug-try',
          assetRef: 'workflow:cap-consumer',
          assetKind: 'capability',
          priorRef: 'capability:rb-quar-cap',
          approvedReplacementReleaseRef: `capability:${cleanReplacementCap.capabilityId}`,
          reason: 'Attempt rollback to quarantined capability by slug ref',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'rb-quar-cap-bare-try',
          assetRef: 'workflow:cap-consumer',
          assetKind: 'capability',
          priorRef: quarantinedCap.capabilityId,
          approvedReplacementReleaseRef: `capability:${cleanReplacementCap.capabilityId}`,
          reason: 'Attempt rollback to quarantined capability by bare UUID',
        }),
        'FORBIDDEN',
      );

      // 4) Rejects blank/null approvedReplacementReleaseRef AND rejects revoked/quarantined replacement
      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'rb-null-repl',
          assetRef: 'workflow:cap-consumer',
          assetKind: 'capability',
          priorRef: 'workflow:good-v1',
          approvedReplacementReleaseRef: null,
          reason: 'Attempt rollback with no approved replacement',
        }),
        'FORBIDDEN',
      );

      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'rb-quar-repl',
          assetRef: 'workflow:cap-consumer',
          assetKind: 'capability',
          priorRef: 'workflow:good-v1',
          approvedReplacementReleaseRef: `capability:${quarantinedCap.capabilityId}`,
          reason: 'Attempt rollback citing quarantined replacement',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId, 'asset_retirement_record')).toBe(
        denyBeforeTomb + 6,
      );

      // 5) Valid non-revoked prior + approved clean replacement succeeds -> RESTORED_PRIOR + ASSET_RESTORED_PRIOR outbox event
      const restored = await restorePriorAssetVersion(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rb-good-restore',
        assetRef: `capability:${quarantinedCap.capabilityId}`,
        assetKind: 'capability',
        priorRef: 'capability:rb-clean-v1',
        approvedReplacementReleaseRef: `capability_version:${cleanReplacementCap.versionId}`,
        criticality: 'CRITICAL_GUARD',
        reason: 'Rollback incident deploy to approved clean v1 release',
      });
      expect(restored.result.decision).toBe('RESTORED_PRIOR');
      expect(restored.result.replacementRef).toBe(
        `capability_version:${cleanReplacementCap.versionId}`,
      );
      expect(restored.result.priorRef).toBe('capability:rb-clean-v1');

      // Idempotent replay
      const restoredReplay = await restorePriorAssetVersion(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rb-good-restore',
        assetRef: `capability:${quarantinedCap.capabilityId}`,
        assetKind: 'capability',
        priorRef: 'capability:rb-clean-v1',
        approvedReplacementReleaseRef: `capability_version:${cleanReplacementCap.versionId}`,
        criticality: 'CRITICAL_GUARD',
        reason: 'Rollback incident deploy to approved clean v1 release',
      });
      expect(restoredReplay.replayed).toBe(true);
      expect(restoredReplay.result.retirementId).toBe(restored.result.retirementId);

      // Immutability check on opc.asset_retirement_record
      await expect(
        pool.query(`UPDATE opc.asset_retirement_record SET reason = 'tamper' WHERE id = $1`, [
          restored.result.retirementId,
        ]),
      ).rejects.toThrow();
      await expect(
        pool.query('DELETE FROM opc.asset_retirement_record WHERE id = $1', [
          restored.result.retirementId,
        ]),
      ).rejects.toThrow();

      // Outbox event verified
      const outboxRes = await pool.query<{ readonly event_type: string }>(
        `SELECT event_type FROM opc.outbox_event
         WHERE company_id = $1 AND aggregate_id = $2`,
        [companyA.companyId, restored.result.retirementId],
      );
      expect(outboxRes.rows.some((r) => r.event_type === 'ASSET_RESTORED_PRIOR')).toBe(true);

      // Cross-tenant isolation: Company B cannot evaluate or restore Company A capability
      await expectOpcErrorCode(
        evaluateAssetRetirementReadiness(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          assetRef: `capability:${cleanReplacementCap.capabilityId}`,
          assetKind: 'capability',
          criticality: 'LOW',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      const listB = await listAssetRetirements(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
      });
      expect(listB.result).toHaveLength(0);
    });
  });

  it('covers active/deprecated manifest pinned dependencies, active capability_version retirement, direct memory archiving & non-resurrection', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Edge Coverage Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-edge',
      });
      const companyOther = await bootstrapCompany(pool, {
        companyName: 'Edge Other Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-edge-other',
      });

      const reviewer = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-rev',
        orgId: company.rootOrgId,
        kind: 'human',
        name: 'Edge Reviewer',
        permissions: [
          'capability.publish',
          'step.verify',
          'org.request.route',
          'view.query',
          'agent.lifecycle.manage',
        ],
      });
      const hrAuthor = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-hr-auth',
        orgId: company.rootOrgId,
        kind: 'human',
        name: 'HR Author',
        permissions: ['agent.lifecycle.manage', 'org.request.route', 'view.query'],
      });
      const hrCompiler = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-hr-comp',
        orgId: company.rootOrgId,
        kind: 'human',
        name: 'HR Compiler',
        permissions: ['agent.lifecycle.manage', 'org.request.route', 'view.query'],
      });
      const hrEvaluator = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-hr-eval',
        orgId: company.rootOrgId,
        kind: 'human',
        name: 'HR Evaluator',
        permissions: ['agent.lifecycle.manage', 'org.request.route', 'view.query'],
      });

      // 1) Active / Trial / bound-DEPRECATED agent_manifest_version blocks capability retirement
      const manifestCap = await createAndActivateCapability(bus, {
        companyId: company.companyId,
        producerPrincipalId: company.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: company.founderPrincipalId,
        ownerOrgId: company.rootOrgId,
        slug: 'edge-manifest-dep-cap',
        keyPrefix: 'edge-mcap',
      });

      const bp = await proposeBlueprint(bus, {
        companyId: company.companyId,
        actorPrincipalId: hrAuthor.result.principalId,
        idempotencyKey: 'edge-bp-prop',
        blueprintKey: 'edge-worker-bp',
        homeOrgId: company.rootOrgId,
        roleRef: 'role:edge-worker',
        missionRef: 'mission:edge',
        gapRationale: 'Need dedicated edge agent',
        costComparison: 'Within budget',
        requestedGrants: ['view.query'],
        allowedOperations: ['QueryAuthorizedView'],
        dependencies: [
          {
            id: `capability:${manifestCap.capabilityId}`,
            version: '1.0.0',
          },
          {
            id: 'edge-wrapper',
            version: '1.0.0',
            dependsOn: [`capability:${manifestCap.capabilityId}`],
          },
        ],
        touchedDomains: ['operations'],
        trialBudgetCapMicroUsd: microUsd(500_000n),
      });
      await reviewBlueprint(bus, {
        companyId: company.companyId,
        actorPrincipalId: hrCompiler.result.principalId,
        idempotencyKey: 'edge-bp-approve',
        blueprintId: bp.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: bp.result.stateVersion,
        notes: 'Approved blueprint',
      });
      const manifest = await compileManifest(bus, {
        companyId: company.companyId,
        actorPrincipalId: hrCompiler.result.principalId,
        idempotencyKey: 'edge-man-compile',
        blueprintId: bp.result.blueprintId,
        authorizedGrants: ['view.query'],
      });
      const evalMan = await evaluateManifest(bus, {
        companyId: company.companyId,
        actorPrincipalId: hrEvaluator.result.principalId,
        idempotencyKey: 'edge-man-eval',
        manifestId: manifest.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: manifest.result.stateVersion,
        rubricRef: 'rubric:edge-hr',
      });
      const trialEnv = await openEnvelope(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-trial-env',
        accountId: company.budgetAccountId,
        orgId: company.rootOrgId,
        label: 'edge-trial-env',
        capMicroUsd: microUsd(1_000_000n),
      });
      const trial = await startManifestTrial(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-man-trial',
        manifestId: manifest.result.manifestId,
        agentName: 'Bound Manifest Agent',
        parentEnvelopeId: trialEnv.result.envelopeId,
      });
      const blockedByTrialManifest = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: `capability:${manifestCap.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
      });
      expect(blockedByTrialManifest.result.decision).toBe('BLOCKED');
      expect(blockedByTrialManifest.result.blockers.activeConsumers).toBe(1);

      const activated = await activateManifest(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-man-activate',
        manifestId: manifest.result.manifestId,
        expectedStateVersion: evalMan.result.stateVersion,
        agentPrincipalId: trial.result.agentPrincipalId,
      });

      // Blocked while ACTIVE manifest pins capability
      const blockedByActiveManifest = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: `capability:${manifestCap.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
      });
      expect(blockedByActiveManifest.result.decision).toBe('BLOCKED');
      expect(blockedByActiveManifest.result.blockers.activeConsumers).toBe(1);

      // Still blocked when DEPRECATED with an active non-revoked binding!
      await deprecateManifest(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-man-deprecate',
        manifestId: manifest.result.manifestId,
        expectedStateVersion: activated.result.manifest.stateVersion,
        reason: 'Draining manifest before retirement',
      });
      const blockedByDeprecatedBoundManifest = await evaluateAssetRetirementReadiness(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        assetRef: `capability:${manifestCap.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
      });
      expect(blockedByDeprecatedBoundManifest.result.decision).toBe('BLOCKED');
      expect(blockedByDeprecatedBoundManifest.result.blockers.activeConsumers).toBe(1);

      // Revoke manifest & binding -> unblocks and retires manifestCap cleanly!
      await revokeManifest(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-man-revoke',
        manifestId: manifest.result.manifestId,
        reason: 'Decommission worker manifest',
      });
      const retAfterRevokeManifest = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-mcap-retire-ok',
        assetRef: `capability:${manifestCap.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
        reason: 'Bound agent manifest revoked',
      });
      expect(retAfterRevokeManifest.result.decision).toBe('RETIRED');
      expect(retAfterRevokeManifest.result.totalBlockers).toBe(0);

      // Revoked manifest tombstone cannot be resurrected via restorePriorAssetVersion + cross-tenant manifest ID blocked
      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'edge-man-no-resurrect',
          assetRef: 'agent:edge-worker-v2',
          assetKind: 'manifest',
          priorRef: `manifest:${manifest.result.manifestId}`,
          approvedReplacementReleaseRef: 'release:clean-manifest-v1',
          reason: 'Try restoring revoked manifest',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        evaluateAssetRetirementReadiness(bus, {
          companyId: companyOther.companyId,
          actorPrincipalId: companyOther.founderPrincipalId,
          assetRef: `manifest:${manifest.result.manifestId}`,
          assetKind: 'manifest',
          criticality: 'LOW',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 2) Retiring active capability_version:<verId> blocked when another capability consumes capability:<capId>
      const capParent = await createAndActivateCapability(bus, {
        companyId: company.companyId,
        producerPrincipalId: company.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: company.founderPrincipalId,
        ownerOrgId: company.rootOrgId,
        slug: 'edge-parent-cap',
        keyPrefix: 'edge-pcap',
      });
      const capChild = await createAndActivateCapability(bus, {
        companyId: company.companyId,
        producerPrincipalId: company.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: company.founderPrincipalId,
        ownerOrgId: company.rootOrgId,
        slug: 'edge-child-cap',
        keyPrefix: 'edge-ccap',
        dependencies: [capParent.capabilityId],
      });

      const blockedCapVer = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-capver-blocked',
        assetRef: `capability_version:${capParent.versionId}`,
        assetKind: 'capability_version',
        criticality: 'STANDARD',
        reason: 'Attempt retiring active capability_version while child consumes parent cap',
      });
      expect(blockedCapVer.result.decision).toBe('BLOCKED');
      expect(blockedCapVer.result.blockers.activeConsumers).toBe(1);

      // Retire child capability first, then retire active capability_version:<verId> cleanly
      const retChild = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-ccap-retire',
        assetRef: `capability:${capChild.capabilityId}`,
        assetKind: 'capability',
        criticality: 'STANDARD',
        reason: 'Retire child consumer first',
      });
      expect(retChild.result.decision).toBe('RETIRED');

      const retCapVer = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-capver-retire-ok',
        assetRef: `capability_version:${capParent.versionId}`,
        assetKind: 'capability_version',
        criticality: 'STANDARD',
        reason: 'Consumer drained; retire active capability_version',
      });
      expect(retCapVer.result.decision).toBe('RETIRED');
      expect(retCapVer.result.retiredTargetKind).toBe('capability_version');

      const parentVerRow = await pool.query<{
        readonly status: string;
        readonly enabled: boolean;
      }>(
        `SELECT cv.status, ch.enabled
         FROM opc.capability_version cv
         JOIN opc.capability_head ch
           ON ch.company_id = cv.company_id AND ch.capability_id = cv.capability_id
         WHERE cv.company_id = $1 AND cv.id = $2`,
        [company.companyId, capParent.versionId],
      );
      expect(parentVerRow.rows[0]?.status).toBe('RETIRED');
      expect(parentVerRow.rows[0]?.enabled).toBe(false);

      // 3) Direct controlled retirement of live memory:<uuid> -> ARCHIVED + non-resurrection via bare UUID or prefixed ref
      const embedder = new DeterministicEmbeddingProvider();
      const memTarget = await proposeMemory(bus, embedder, {
        companyId: company.companyId,
        actorPrincipalId: hrAuthor.result.principalId,
        idempotencyKey: 'edge-mem-prop',
        orgId: company.rootOrgId,
        scopeRef: 'org:root',
        purpose: 'sop',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Retirable Memory Fact',
        contentText: 'Deprecated tax rate rule from 2024.',
        sourceRef: 'src:edge-tax-2024',
      });
      await verifyMemory(bus, {
        companyId: company.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'edge-mem-ver',
        memoryId: memTarget.result.memory.memoryId,
        verdict: 'PASS',
      });
      await promoteMemory(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-mem-prom',
        memoryId: memTarget.result.memory.memoryId,
      });

      const retMem = await executeControlledAssetRetirement(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'edge-mem-retire',
        assetRef: `memory:${memTarget.result.memory.memoryId}`,
        assetKind: 'memory',
        criticality: 'STANDARD',
        reason: 'Archive superseded 2024 memory fact cleanly',
      });
      expect(retMem.result.decision).toBe('RETIRED');
      expect(retMem.result.retiredTargetKind).toBe('memory');

      const memHeadRow = await pool.query<{ readonly latest_status: string }>(
        'SELECT latest_status FROM opc.memory_head WHERE company_id = $1 AND memory_id = $2',
        [company.companyId, memTarget.result.memory.memoryId],
      );
      expect(memHeadRow.rows[0]?.latest_status).toBe('ARCHIVED');

      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'edge-mem-no-resurrect-bare',
          assetRef: 'workflow:tax-engine',
          assetKind: 'memory',
          priorRef: memTarget.result.memory.memoryId,
          approvedReplacementReleaseRef: 'memory:clean-tax-2026',
          reason: 'Try restoring archived memory by bare UUID',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        restorePriorAssetVersion(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'edge-mem-no-resurrect-prefixed',
          assetRef: 'workflow:tax-engine',
          assetKind: 'memory',
          priorRef: `memory:${memTarget.result.memory.memoryId}`,
          approvedReplacementReleaseRef: 'memory:clean-tax-2026',
          reason: 'Try restoring archived memory by prefixed UUID',
        }),
        'FORBIDDEN',
      );
    });
  });
});
