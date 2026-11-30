import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CAPABILITY_KINDS } from '../../packages/domain/src/index.js';
import {
  type CapabilityCompositionInput,
  addLineageEdge,
  listCapabilities,
  proposeMemory,
  promoteMemory,
  publishCapability,
  quarantineOrRevokeCapability,
  recordCapabilityEvaluation,
  registerCapabilityVersion,
  resolvePinnedCapability,
  revokeMemoryOrSource,
  transitionCapabilityVersion,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import { DeterministicEmbeddingProvider } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  capabilityId,
  microUsd,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 5,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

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

describe('M3 Task 4: @opc/evolution 8-Kind Capability Registry, Eval, Pinning & Instant Quarantine', () => {
  it('registers all 8 CAPABILITY_KINDS, enforces Knowledge non-executability, Skill scope tightening, and peer-agent slug hijack protection', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Capability Kinds Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cap-1',
      });
      const bus = new CommandBus(pool);

      const agentA = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-agent-a',
        kind: 'agent',
        name: 'Agent Alpha',
        permissions: ['org.request.route', 'step.verify', 'view.query'],
      });
      const agentB = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-agent-b',
        kind: 'agent',
        name: 'Agent Beta',
        permissions: ['org.request.route', 'view.query'],
      });

      // 1. Register all 8 capability kinds
      for (const kind of CAPABILITY_KINDS) {
        const reg = await registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentA.result.principalId,
          idempotencyKey: `reg-kind-${kind}`,
          slug: `cap-${kind.toLowerCase()}`,
          kind,
          description: `Capability of kind ${kind}`,
          contentHash: sha256Hex(`spec-${kind}-v1`),
          spec: {
            executable: kind === 'Tool' || kind === 'Skill' || kind === 'Workflow' || kind === 'Agent',
          },
          worstCaseCostMicroUsd: microUsd(500n),
        });
        expect(reg.result.createdNewIdentity).toBe(true);
        expect(reg.result.capability.kind).toBe(kind);
        expect(reg.result.version.version).toBe(1);
        expect(reg.result.version.status).toBe('DRAFT');
        expect(reg.result.head.enabled).toBe(false);
        expect(reg.result.head.quarantined).toBe(false);
        expect(reg.result.head.activeVersionId).toBeNull();
      }

      // 2. Knowledge and Strategy MUST NOT be executable
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentA.result.principalId,
          idempotencyKey: 'reg-knowledge-exec',
          slug: 'knowledge-exec-forbidden',
          kind: 'Knowledge',
          contentHash: sha256Hex('knowledge-exec'),
          spec: { executable: true },
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentA.result.principalId,
          idempotencyKey: 'reg-strategy-exec',
          slug: 'strategy-exec-forbidden',
          kind: 'Strategy',
          contentHash: sha256Hex('strategy-exec'),
          spec: { executable: true },
        }),
        'VALIDATION_ERROR',
      );

      // 3. Immutable kind for existing slug
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentA.result.principalId,
          idempotencyKey: 'reg-kind-mismatch',
          slug: 'cap-tool',
          kind: 'Skill',
          contentHash: sha256Hex('mismatch'),
        }),
        'VALIDATION_ERROR',
      );

      // 4. Peer agent cannot hijack another owner's capability slug
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentB.result.principalId,
          idempotencyKey: 'reg-hijack',
          slug: 'cap-tool',
          kind: 'Tool',
          contentHash: sha256Hex('hijack-v2'),
        }),
        'FORBIDDEN',
      );

      // Owner can register v2; privileged founder can register v3
      const v2 = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        idempotencyKey: 'reg-tool-v2',
        slug: 'cap-tool',
        kind: 'Tool',
        contentHash: sha256Hex('tool-v2'),
      });
      expect(v2.result.createdNewIdentity).toBe(false);
      expect(v2.result.version.version).toBe(2);

      const v3 = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-tool-v3',
        slug: 'cap-tool',
        kind: 'Tool',
        contentHash: sha256Hex('tool-v3'),
      });
      expect(v3.result.version.version).toBe(3);

      // 5. Skill / ExecutionPackage local scope tightening vs widening + durable DENY audit
      const upperCeiling = {
        allowedPermissions: ['view.query', 'memory.read'],
        allowedScopes: ['org:eng', 'org:ops'],
        maxCostMicroUsd: microUsd(5_000n),
        networkMode: 'none' as const,
      };

      const tightened = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        idempotencyKey: 'reg-skill-tight',
        slug: 'skill-tightened',
        kind: 'Skill',
        contentHash: sha256Hex('skill-tight'),
        scopeCeiling: {
          allowedPermissions: ['view.query'],
          allowedScopes: ['org:eng'],
          maxCostMicroUsd: microUsd(2_500n),
          networkMode: 'none',
        },
        upperScopeCeiling: upperCeiling,
      });
      expect(tightened.result.version.scopeCeiling).toEqual({
        allowedPermissions: ['view.query'],
        allowedScopes: ['org:eng'],
        maxCostMicroUsd: '2500',
        networkMode: 'none',
      });

      // Omitting fields in scopeCeiling under upperScopeCeiling clamps/tightens rather than widening
      const clamped = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        idempotencyKey: 'reg-skill-clamp',
        slug: 'skill-clamped',
        kind: 'Skill',
        contentHash: sha256Hex('skill-clamp'),
        scopeCeiling: {
          allowedPermissions: ['memory.read'],
        },
        upperScopeCeiling: upperCeiling,
      });
      expect(clamped.result.version.scopeCeiling).toEqual({
        allowedPermissions: ['memory.read'],
        allowedScopes: ['org:eng', 'org:ops'],
        maxCostMicroUsd: '5000',
        networkMode: 'none',
      });

      // Widening permission -> FORBIDDEN + durable DENY audit
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentA.result.principalId,
          idempotencyKey: 'reg-skill-widen-perm',
          slug: 'skill-widen-perm',
          kind: 'Skill',
          contentHash: sha256Hex('widen-perm'),
          scopeCeiling: {
            allowedPermissions: ['view.query', 'capability.publish'],
            allowedScopes: ['org:eng'],
            maxCostMicroUsd: microUsd(1_000n),
            networkMode: 'none',
          },
          upperScopeCeiling: upperCeiling,
        }),
        'FORBIDDEN',
      );

      // Widening scope -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentA.result.principalId,
          idempotencyKey: 'reg-skill-widen-scope',
          slug: 'skill-widen-scope',
          kind: 'Skill',
          contentHash: sha256Hex('widen-scope'),
          scopeCeiling: {
            allowedPermissions: ['view.query'],
            allowedScopes: ['org:finance'],
          },
          upperScopeCeiling: upperCeiling,
        }),
        'FORBIDDEN',
      );

      // Exceeding maxCostMicroUsd -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentA.result.principalId,
          idempotencyKey: 'reg-skill-widen-cost',
          slug: 'skill-widen-cost',
          kind: 'Skill',
          contentHash: sha256Hex('widen-cost'),
          scopeCeiling: {
            allowedPermissions: ['view.query'],
            maxCostMicroUsd: microUsd(6_000n),
          },
          upperScopeCeiling: upperCeiling,
        }),
        'FORBIDDEN',
      );

      // Widening networkMode none -> restricted -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentA.result.principalId,
          idempotencyKey: 'reg-skill-widen-net',
          slug: 'skill-widen-net',
          kind: 'Skill',
          contentHash: sha256Hex('widen-net'),
          scopeCeiling: {
            allowedPermissions: ['view.query'],
            networkMode: 'restricted',
          },
          upperScopeCeiling: upperCeiling,
        }),
        'FORBIDDEN',
      );

      const denyLogs = await pool.query<{ readonly decision: string; readonly target_id: string }>(
        `SELECT decision, target_id
         FROM opc.audit_log
         WHERE company_id = $1 AND decision = 'DENY' AND target_type = 'capability'`,
        [seeded.companyId],
      );
      expect(denyLogs.rows.length).toBeGreaterThanOrEqual(4);

      // Cross-tenant isolation check
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Cap Tenant',
        capMicroUsd: microUsd(1_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cap-other',
      });
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: agentA.result.principalId,
          idempotencyKey: 'cross-tenant-reg',
          slug: 'cross-tenant-tool',
          kind: 'Tool',
          contentHash: sha256Hex('cross'),
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('enforces independent evaluation SoD, sample conservation (UNKNOWN in denominator), 3-domain SoD, dependency closure, and composition validation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Capability Governance Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cap-2',
      });
      const bus = new CommandBus(pool);

      const producer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-prod',
        kind: 'agent',
        name: 'Builder Agent',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-rev',
        kind: 'human',
        name: 'QA Reviewer',
        permissions: ['step.verify', 'capability.publish', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-app',
        kind: 'human',
        name: 'Release Approver',
        permissions: ['capability.publish', 'view.query'],
      });

      const datasetHash = sha256Hex('holdout-ds-v1');
      const rubricHash = sha256Hex('rubric-v1');

      // Base tool v1 (will be active dependency) and base tool quarantined (will block dependent publish)
      const depActive = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-dep-active',
        slug: 'dep-active-tool',
        kind: 'Tool',
        contentHash: sha256Hex('dep-active'),
        worstCaseCostMicroUsd: microUsd(100n),
      });
      const depEval = await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-dep-active',
        capabilityVersionId: depActive.result.version.versionId,
        datasetRef: 'holdout:v1',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: {
          sampleSize: 10,
          observedPasses: 10,
          unknownCount: 0,
          p95LatencyMs: 25,
          avgCostMicroUsd: microUsd(80n),
        },
      });
      expect(depEval.result.profileMetric?.passRateBps).toBe(10_000);
      await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-dep-active',
        capabilityVersionId: depActive.result.version.versionId,
        targetStatus: 'ACTIVE',
      });

      const depQuarantined = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-dep-q',
        slug: 'dep-quarantined-tool',
        kind: 'Tool',
        contentHash: sha256Hex('dep-q'),
      });
      await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'quar-dep',
        capabilityId: depQuarantined.result.capability.capabilityId,
        action: 'QUARANTINE',
        reason: 'Unsafe dep',
      });

      // Register main tool depending on depActive
      const mainTool = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-main-tool',
        slug: 'news-deduper',
        kind: 'Tool',
        contentHash: sha256Hex('news-deduper-v1'),
        dependencies: [depActive.result.capability.capabilityId],
        worstCaseCostMicroUsd: microUsd(200n),
      });
      const mainVerId = mainTool.result.version.versionId;

      // 1. Self-evaluation rejected by kernel not_producer SoD
      await expectOpcErrorCode(
        recordCapabilityEvaluation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          idempotencyKey: 'eval-self',
          capabilityVersionId: mainVerId,
          datasetRef: 'holdout:v1',
          datasetHash,
          rubricHash,
          verdict: 'PASS',
          profileMetrics: { sampleSize: 10, observedPasses: 10, unknownCount: 0 },
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      // 2. Sample conservation violation rejected (observedPasses > sampleSize - unknownCount)
      await expectOpcErrorCode(
        recordCapabilityEvaluation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'eval-bad-conservation',
          capabilityVersionId: mainVerId,
          datasetRef: 'holdout:v1',
          datasetHash,
          rubricHash,
          verdict: 'FAIL',
          profileMetrics: { sampleSize: 10, observedPasses: 8, unknownCount: 3 },
        }),
        'VALIDATION_ERROR',
      );

      // 3. UNKNOWN verdict keeps UNKNOWN in passRateBps denominator and cannot publish
      const unknownEval = await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-unknown',
        capabilityVersionId: mainVerId,
        datasetRef: 'holdout:v1',
        datasetHash,
        rubricHash,
        verdict: 'UNKNOWN',
        profileMetrics: { sampleSize: 10, observedPasses: 7, unknownCount: 2 },
      });
      expect(unknownEval.result.profileMetric?.passRateBps).toBe(7_000);
      expect(unknownEval.result.profileMetric?.unknownRateBps).toBe(2_000);
      expect(unknownEval.result.profileMetric?.failedCount).toBe(1);

      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'pub-unknown',
          capabilityVersionId: mainVerId,
          targetStatus: 'CANARY',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 4. FAIL verdict cannot publish
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-fail',
        capabilityVersionId: mainVerId,
        datasetRef: 'holdout:v1',
        datasetHash,
        rubricHash,
        verdict: 'FAIL',
        profileMetrics: { sampleSize: 10, observedPasses: 4, unknownCount: 1 },
      });
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'pub-fail',
          capabilityVersionId: mainVerId,
          targetStatus: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 5. Independent PASS evaluation
      const passEval = await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-pass',
        capabilityVersionId: mainVerId,
        datasetRef: 'holdout:v1',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        evidenceRef: 'artifact://eval/pass-1',
        profileMetrics: {
          sampleSize: 20,
          observedPasses: 20,
          unknownCount: 0,
          p95LatencyMs: 30,
          avgCostMicroUsd: microUsd(120n),
        },
      });
      expect(passEval.result.version.status).toBe('EVALUATING');

      // 6. Agent cannot publish even with capability.publish grant
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          idempotencyKey: 'pub-agent',
          capabilityVersionId: mainVerId,
          targetStatus: 'ACTIVE',
        }),
        'FORBIDDEN',
      );

      // 7. Reviewer (approver === reviewer) violates 3-domain SoD and records durable DENY audit
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'pub-reviewer-collude',
          capabilityVersionId: mainVerId,
          targetStatus: 'ACTIVE',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );
      const sodDenies = await pool.query<{ readonly reason: string }>(
        `SELECT reason
         FROM opc.audit_log
         WHERE company_id = $1 AND decision = 'DENY' AND target_id = $2`,
        [seeded.companyId, mainVerId],
      );
      expect(sodDenies.rows.length).toBeGreaterThanOrEqual(1);

      // 8. Dependent on QUARANTINED capability fails publish
      const blockedTool = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-blocked-dep',
        slug: 'blocked-by-dep',
        kind: 'Tool',
        contentHash: sha256Hex('blocked-dep'),
        dependencies: [depQuarantined.result.capability.capabilityId],
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-blocked-dep',
        capabilityVersionId: blockedTool.result.version.versionId,
        datasetRef: 'holdout:v1',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'pub-blocked-dep',
          capabilityVersionId: blockedTool.result.version.versionId,
          targetStatus: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 9. Composition validation rejects Knowledge node, cycle, port mismatch, and over-budget (ENGX-01/04)
      const badKnowledgeComp: CapabilityCompositionInput = {
        nodes: [
          {
            id: 'k1',
            kind: 'Knowledge',
            inputType: 'json',
            outputType: 'json',
            worstCaseCostMicroUsd: microUsd(10n),
          },
        ],
        edges: [],
        budgetCeilingMicroUsd: microUsd(1000n),
      };
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          idempotencyKey: 'reg-comp-knowledge',
          slug: 'wf-bad-knowledge',
          kind: 'Workflow',
          contentHash: sha256Hex('wf-bad-k'),
          composition: badKnowledgeComp,
        }),
        'VALIDATION_ERROR',
      );

      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          idempotencyKey: 'reg-comp-cycle',
          slug: 'wf-bad-cycle',
          kind: 'Workflow',
          contentHash: sha256Hex('wf-cycle'),
          composition: {
            nodes: [
              { id: 'n1', kind: 'Tool', inputType: 'a', outputType: 'a', worstCaseCostMicroUsd: microUsd(10n) },
              { id: 'n2', kind: 'Tool', inputType: 'a', outputType: 'a', worstCaseCostMicroUsd: microUsd(10n) },
            ],
            edges: [
              { fromNodeId: 'n1', toNodeId: 'n2' },
              { fromNodeId: 'n2', toNodeId: 'n1' },
            ],
            budgetCeilingMicroUsd: microUsd(100n),
          },
        }),
        'VALIDATION_ERROR',
      );

      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          idempotencyKey: 'reg-comp-budget',
          slug: 'wf-over-budget',
          kind: 'Workflow',
          contentHash: sha256Hex('wf-over-budget'),
          composition: {
            nodes: [
              { id: 'n1', kind: 'Tool', inputType: 'text', outputType: 'tokens', worstCaseCostMicroUsd: microUsd(600n) },
              { id: 'n2', kind: 'Skill', inputType: 'tokens', outputType: 'json', worstCaseCostMicroUsd: microUsd(600n) },
            ],
            edges: [{ fromNodeId: 'n1', toNodeId: 'n2' }],
            budgetCeilingMicroUsd: microUsd(1_000n),
          },
        }),
        'BUDGET_EXCEEDED',
      );

      // Valid composition workflow registers & publishes cleanly
      const validWf = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-comp-valid',
        slug: 'wf-valid',
        kind: 'Workflow',
        contentHash: sha256Hex('wf-valid'),
        composition: {
          nodes: [
            { id: 'fetch', kind: 'Tool', inputType: 'query', outputType: 'articles', worstCaseCostMicroUsd: microUsd(300n) },
            { id: 'dedup', kind: 'Skill', inputType: 'articles', outputType: 'canonical_articles', worstCaseCostMicroUsd: microUsd(200n) },
          ],
          edges: [{ fromNodeId: 'fetch', toNodeId: 'dedup' }],
          budgetCeilingMicroUsd: microUsd(500n),
        },
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-wf-valid',
        capabilityVersionId: validWf.result.version.versionId,
        datasetRef: 'holdout:v1',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 10, observedPasses: 10, unknownCount: 0 },
      });

      // CAS mismatch rejected
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'pub-bad-cas',
          capabilityVersionId: mainVerId,
          targetStatus: 'CANARY',
          expectedHeadCasVersion: 99,
        }),
        'CONFLICT_CAS',
      );

      // Valid CANARY -> ACTIVE publish succeeds + emits outbox event
      const canaryRes = await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-main-canary',
        capabilityVersionId: mainVerId,
        targetStatus: 'CANARY',
        expectedHeadCasVersion: 1,
        reason: 'Canary rollout',
      });
      expect(canaryRes.result.version.status).toBe('CANARY');
      expect(canaryRes.result.head.enabled).toBe(true);
      expect(canaryRes.result.head.headCasVersion).toBe(2);

      const activeRes = await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-main-active',
        capabilityVersionId: mainVerId,
        targetStatus: 'ACTIVE',
        expectedHeadCasVersion: 2,
        reason: 'Full promotion',
      });
      expect(activeRes.result.version.status).toBe('ACTIVE');
      expect(activeRes.result.head.enabled).toBe(true);
      expect(activeRes.result.head.activeVersionId).toBe(mainVerId);
      expect(activeRes.result.head.headCasVersion).toBe(3);

      // Two-step EVALUATING -> CANARY -> ACTIVE via publishCapability directly
      const wfActive = await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-wf-active',
        capabilityVersionId: validWf.result.version.versionId,
        targetStatus: 'ACTIVE',
      });
      expect(wfActive.result.version.status).toBe('ACTIVE');
      expect(wfActive.result.releases.map((r) => r.action)).toEqual(['CANARY', 'PROMOTE']);

      const outboxEvents = await pool.query<{ readonly event_type: string }>(
        `SELECT event_type
         FROM opc.outbox_event
         WHERE company_id = $1 AND event_type = 'capability.published'`,
        [seeded.companyId],
      );
      expect(outboxEvents.rows.length).toBeGreaterThanOrEqual(3);
    });
  });

  it('supports version pinning (PROD-03), instant quarantine & onDisabled hook, non-resurrection (G19/FT-16/PROD-02), permanent REVOKE, and lineage source revocation cascade', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Pinning & Quarantine Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cap-3',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const producer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p3-prod',
        kind: 'agent',
        name: 'Producer',
        permissions: ['org.request.route', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p3-rev',
        kind: 'human',
        name: 'Reviewer',
        permissions: ['step.verify', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p3-app',
        kind: 'human',
        name: 'Approver',
        permissions: ['capability.publish', 'view.query'],
      });

      const datasetHash = sha256Hex('ds-pin');
      const rubricHash = sha256Hex('rubric-pin');

      // Publish v1
      const v1 = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'pin-reg-v1',
        slug: 'pinned-deduper',
        kind: 'Skill',
        contentHash: sha256Hex('deduper-v1'),
        worstCaseCostMicroUsd: microUsd(200n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'pin-eval-v1',
        capabilityVersionId: v1.result.version.versionId,
        datasetRef: 'holdout:v1',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 10, observedPasses: 10, unknownCount: 0 },
      });
      await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pin-pub-v1',
        capabilityVersionId: v1.result.version.versionId,
        targetStatus: 'ACTIVE',
      });

      const capId = v1.result.capability.capabilityId;
      const v1Id = v1.result.version.versionId;

      // Pin in-flight run to v1, then publish v2 as new active head
      const v2 = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'pin-reg-v2',
        slug: 'pinned-deduper',
        kind: 'Skill',
        contentHash: sha256Hex('deduper-v2'),
        worstCaseCostMicroUsd: microUsd(150n),
      });
      const v2Id = v2.result.version.versionId;
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'pin-eval-v2',
        capabilityVersionId: v2Id,
        datasetRef: 'holdout:v2',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 12, observedPasses: 12, unknownCount: 0, p95LatencyMs: 18 },
      });
      await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pin-pub-v2',
        capabilityVersionId: v2Id,
        targetStatus: 'ACTIVE',
      });

      // Unpinned resolves v2; pinned resolves v1 (PROD-03)
      const resolvedUnpinned = await resolvePinnedCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        slug: 'pinned-deduper',
      });
      expect(resolvedUnpinned.result.pinnedVersion.versionId).toBe(v2Id);
      expect(resolvedUnpinned.result.isActiveHead).toBe(true);
      expect(resolvedUnpinned.result.dispatchAllowed).toBe(true);
      expect(resolvedUnpinned.result.latestProfileMetric?.sampleSize).toBe(12);

      const resolvedPinnedV1 = await resolvePinnedCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        capabilityId: capId,
        pinnedVersionId: v1Id,
        requireDispatchable: true,
      });
      expect(resolvedPinnedV1.result.pinnedVersion.versionId).toBe(v1Id);
      expect(resolvedPinnedV1.result.isActiveHead).toBe(false);
      expect(resolvedPinnedV1.result.dispatchAllowed).toBe(true);

      // Instant quarantine of active head (v2) disables dispatch & triggers onDisabled hook
      const disabledSlugs: string[] = [];
      const quarRes = await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'quar-v2',
        capabilityId: capId,
        action: 'QUARANTINE',
        reason: 'Canary anomaly detected',
        onDisabled: (slug) => disabledSlugs.push(slug),
      });
      expect(quarRes.result.version.status).toBe('QUARANTINED');
      expect(quarRes.result.head.enabled).toBe(false);
      expect(quarRes.result.head.quarantined).toBe(true);
      expect(disabledSlugs).toEqual(['pinned-deduper']);

      // Unpinned dispatch fails immediately (FT-16)
      await expectOpcErrorCode(
        resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          capabilityId: capId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Pinned lookup to quarantined v2 reports quarantined=true, dispatchAllowed=false, and FORBIDDEN on requireDispatchable
      const inspectedQuarantined = await resolvePinnedCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        capabilityId: capId,
        pinnedVersionId: v2Id,
      });
      expect(inspectedQuarantined.result.quarantined).toBe(true);
      expect(inspectedQuarantined.result.revoked).toBe(false);
      expect(inspectedQuarantined.result.dispatchAllowed).toBe(false);

      await expectOpcErrorCode(
        resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          capabilityId: capId,
          pinnedVersionId: v2Id,
          requireDispatchable: true,
        }),
        'FORBIDDEN',
      );

      // Non-resurrection (PROD-02):
      // 1) Cannot flip QUARANTINED directly back to ACTIVE/CANARY
      await expectOpcErrorCode(
        transitionCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'resurrect-direct-active',
          capabilityVersionId: v2Id,
          targetStatus: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'resurrect-pub-direct',
          capabilityVersionId: v2Id,
          targetStatus: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 2) Cannot call recordCapabilityEvaluation directly while QUARANTINED without governance transition first
      await expectOpcErrorCode(
        recordCapabilityEvaluation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'eval-while-quarantined',
          capabilityVersionId: v2Id,
          datasetRef: 'holdout:v3',
          datasetHash,
          rubricHash,
          verdict: 'PASS',
          profileMetrics: { sampleSize: 10, observedPasses: 10, unknownCount: 0 },
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 3) Transition QUARANTINED -> EVALUATING via governance, then try publishing with stale pre-quarantine eval -> still fails!
      const unquar = await transitionCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'unquar-to-eval',
        capabilityVersionId: v2Id,
        targetStatus: 'EVALUATING',
        reason: 'Re-evaluating after root-cause patch review',
      });
      expect(unquar.result.version.status).toBe('EVALUATING');

      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'resurrect-stale-eval',
          capabilityVersionId: v2Id,
          targetStatus: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 4) Brand-new independent post-quarantine PASS evaluation allows re-publishing!
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-post-quarantine',
        capabilityVersionId: v2Id,
        datasetRef: 'holdout:v3',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 15, observedPasses: 15, unknownCount: 0, p95LatencyMs: 16 },
      });
      const republished = await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-post-quarantine',
        capabilityVersionId: v2Id,
        targetStatus: 'ACTIVE',
      });
      expect(republished.result.version.status).toBe('ACTIVE');
      expect(republished.result.head.enabled).toBe(true);
      expect(republished.result.head.quarantined).toBe(false);

      // 5) REVOKE permanently retires version (terminal RETIRED state cannot leave!)
      const revoked = await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'revoke-v2',
        capabilityId: capId,
        versionId: v2Id,
        action: 'REVOKE',
        reason: 'Permanent retirement',
      });
      expect(revoked.result.version.status).toBe('RETIRED');
      expect(revoked.result.head.enabled).toBe(false);
      expect(revoked.result.head.quarantined).toBe(true);

      const inspectedRetired = await resolvePinnedCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        capabilityId: capId,
        pinnedVersionId: v2Id,
      });
      expect(inspectedRetired.result.revoked).toBe(true);
      expect(inspectedRetired.result.dispatchAllowed).toBe(false);

      await expectOpcErrorCode(
        transitionCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'unretire-v2',
          capabilityVersionId: v2Id,
          targetStatus: 'EVALUATING',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 6) Source memory lineage DERIVED_FROM + upstream revokeMemoryOrSource synchronously quarantines derived Skill!
      const memProp = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'mem-src-prop',
        scopeRef: 'org:eng',
        factKey: 'dedup.rule',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'procedural',
        epistemicType: 'Fact',
        title: 'Dedup Rule',
        contentText: 'Normalize punctuation before hashing headline',
        sourceRef: 'doc:dedup-spec',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'mem-src-ver',
        memoryId: memProp.result.memory.memoryId,
        verdict: 'PASS',
      });
      await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mem-src-prom',
        memoryId: memProp.result.memory.memoryId,
      });

      const derivedSkill = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-derived-skill',
        slug: 'derived-skill',
        kind: 'Skill',
        contentHash: sha256Hex('derived-skill-v1'),
        sourceMemoryRefs: [`memory:${memProp.result.memory.memoryId}`],
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-derived-skill',
        capabilityVersionId: derivedSkill.result.version.versionId,
        datasetRef: 'holdout:v1',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 8, observedPasses: 8, unknownCount: 0 },
      });
      await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-derived-skill',
        capabilityVersionId: derivedSkill.result.version.versionId,
        targetStatus: 'ACTIVE',
      });

      // Revoking upstream memory synchronously quarantines derivedSkill!
      const revocRes = await revokeMemoryOrSource(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'revoc-upstream-mem',
        memoryId: memProp.result.memory.memoryId,
        reason: 'Upstream spec poisoned',
      });
      expect(revocRes.result.quarantinedCapabilityIds).toContain(
        derivedSkill.result.capability.capabilityId,
      );

      await expectOpcErrorCode(
        resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          capabilityId: derivedSkill.result.capability.capabilityId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // listCapabilities returns structured summaries & latest profile metrics
      const listed = await listCapabilities(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
      });
      expect(listed.result.length).toBe(2);
      const pinnedEntry = listed.result.find((e) => e.capability.slug === 'pinned-deduper');
      expect(pinnedEntry?.versions.length).toBe(2);
      expect(pinnedEntry?.head.quarantined).toBe(true);
      expect(pinnedEntry?.latestProfileMetric?.sampleSize).toBe(15);

      const unknownId = capabilityId(randomUUID());
      await expectOpcErrorCode(
        resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          capabilityId: unknownId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('rejects cyclic capability dependencies, handles DEPRECATED -> RETIRED head disabling, idempotent replays, and exact slugPrefix filtering', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Capability Edge Cases Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cap-4',
      });
      const bus = new CommandBus(pool);

      const producer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p4-prod',
        kind: 'service',
        name: 'Service Producer',
        permissions: ['org.request.route', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p4-rev',
        kind: 'human',
        name: 'Reviewer 4',
        permissions: ['step.verify', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p4-app',
        kind: 'human',
        name: 'Approver 4',
        permissions: ['capability.publish', 'view.query'],
      });

      const datasetHash = sha256Hex('ds-4');
      const rubricHash = sha256Hex('rubric-4');

      // Register cap_alpha and cap_beta (beta USES alpha); attempting alpha v2 USES beta triggers cycle detection
      const alpha1 = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-alpha-1',
        slug: 'cap_alpha',
        kind: 'Tool',
        contentHash: sha256Hex('alpha-1'),
        worstCaseCostMicroUsd: microUsd(100n),
      });
      // Idempotent replay returns identical result with replayed: true
      const alpha1Replay = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-alpha-1',
        slug: 'cap_alpha',
        kind: 'Tool',
        contentHash: sha256Hex('alpha-1'),
        worstCaseCostMicroUsd: microUsd(100n),
      });
      expect(alpha1Replay.replayed).toBe(true);
      expect(alpha1Replay.result.version.versionId).toBe(alpha1.result.version.versionId);

      const beta1 = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-beta-1',
        slug: 'cap_beta',
        kind: 'Skill',
        contentHash: sha256Hex('beta-1'),
        dependencies: [alpha1.result.capability.capabilityId],
      });
      expect(beta1.result.lineageEdges.length).toBe(1);
      expect(beta1.result.lineageEdges[0]?.relation).toBe('USES');

      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          idempotencyKey: 'reg-alpha-cycle',
          slug: 'cap_alpha',
          kind: 'Tool',
          contentHash: sha256Hex('alpha-2'),
          dependencies: [beta1.result.capability.capabilityId],
        }),
        'VALIDATION_ERROR',
      );

      // Evaluate & publish alpha1, test idempotent replay on eval & publish
      const evalAlpha = await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-alpha-1',
        capabilityVersionId: alpha1.result.version.versionId,
        datasetRef: 'holdout:v4',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: {
          sampleSize: 10,
          observedPasses: 10,
          unknownCount: 0,
          p95LatencyMs: 12,
          avgCostMicroUsd: microUsd(50n),
        },
      });
      const evalAlphaReplay = await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-alpha-1',
        capabilityVersionId: alpha1.result.version.versionId,
        datasetRef: 'holdout:v4',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: {
          sampleSize: 10,
          observedPasses: 10,
          unknownCount: 0,
          p95LatencyMs: 12,
          avgCostMicroUsd: microUsd(50n),
        },
      });
      expect(evalAlphaReplay.replayed).toBe(true);
      expect(evalAlphaReplay.result.evaluation.evaluationId).toBe(
        evalAlpha.result.evaluation.evaluationId,
      );

      const pubAlpha = await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-alpha-1',
        capabilityId: alpha1.result.capability.capabilityId,
        capabilityVersionId: alpha1.result.version.versionId,
        targetStatus: 'ACTIVE',
      });
      const pubAlphaReplay = await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-alpha-1',
        capabilityId: alpha1.result.capability.capabilityId,
        capabilityVersionId: alpha1.result.version.versionId,
        targetStatus: 'ACTIVE',
      });
      expect(pubAlphaReplay.replayed).toBe(true);
      expect(pubAlphaReplay.result.release.releaseId).toBe(pubAlpha.result.release.releaseId);

      // exact slugPrefix with '_' does not act as wildcard for 'capXalpha'
      await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'reg-x-alpha',
        slug: 'capXalpha',
        kind: 'Tool',
        contentHash: sha256Hex('x-alpha'),
      });
      const filteredByPrefix = await listCapabilities(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        slugPrefix: 'cap_',
      });
      expect(filteredByPrefix.result.map((e) => e.capability.slug).sort()).toEqual([
        'cap_alpha',
        'cap_beta',
      ]);

      const enabledList = await listCapabilities(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        enabledOnly: true,
      });
      expect(enabledList.result.map((e) => e.capability.slug)).toEqual(['cap_alpha']);

      // DEPRECATED -> RETIRED disables active head; enabledOnly excludes DEPRECATED head
      const depRes = await transitionCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'dep-alpha-1',
        capabilityVersionId: alpha1.result.version.versionId,
        targetStatus: 'DEPRECATED',
        reason: 'Replaced soon',
      });
      expect(depRes.result.version.status).toBe('DEPRECATED');
      expect(depRes.result.release?.action).toBe('DEPRECATE');

      const enabledDuringDeprecated = await listCapabilities(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        enabledOnly: true,
      });
      expect(enabledDuringDeprecated.result).toEqual([]);

      const retRes = await transitionCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'ret-alpha-1',
        capabilityVersionId: alpha1.result.version.versionId,
        targetStatus: 'RETIRED',
        reason: 'End of life',
      });
      expect(retRes.result.version.status).toBe('RETIRED');
      expect(retRes.result.head.enabled).toBe(false);
      expect(retRes.result.release?.action).toBe('RETIRE');

      await expectOpcErrorCode(
        resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          capabilityId: alpha1.result.capability.capabilityId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('enforces transitive dependency/lineage revocation, cost ceiling checks, head sync on transitionCapabilityVersion, capability-wide quarantine, replay-safe hooks, and human producer SoD', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Transitive Closure & Edge Guards Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cap-5',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const humanProducer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p5-hprod',
        kind: 'human',
        name: 'Human Producer',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });
      const peerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p5-peer-agent',
        kind: 'agent',
        name: 'Peer Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p5-rev',
        kind: 'human',
        name: 'Reviewer 5',
        permissions: ['step.verify', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p5-app',
        kind: 'human',
        name: 'Approver 5',
        permissions: ['capability.publish', 'view.query'],
      });

      const datasetHash = sha256Hex('ds-5');
      const rubricHash = sha256Hex('rubric-5');

      // (a) Revoked sourceMemoryRefs (including uppercase MEMORY: bypass attempt) & worstCaseCostMicroUsd > upperScopeCeiling.maxCostMicroUsd
      const mem1 = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'mem5-1',
        scopeRef: 'org:eng',
        factKey: 'revoked.fact',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Revoked Fact',
        contentText: 'Poisoned data',
        sourceRef: 'doc:poison-1',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'mem5-1-ver',
        memoryId: mem1.result.memory.memoryId,
        verdict: 'PASS',
      });
      await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mem5-1-prom',
        memoryId: mem1.result.memory.memoryId,
      });
      await revokeMemoryOrSource(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mem5-1-rev',
        memoryId: mem1.result.memory.memoryId,
        reason: 'Compromised memory',
      });

      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanProducer.result.principalId,
          idempotencyKey: 'reg-revoked-upper-mem',
          slug: 'derived-from-revoked-mem',
          kind: 'Skill',
          contentHash: sha256Hex('rev-mem'),
          sourceMemoryRefs: [`MEMORY:${mem1.result.memory.memoryId.toUpperCase()}`],
        }),
        'FORBIDDEN',
      );

      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanProducer.result.principalId,
          idempotencyKey: 'reg-over-cost-ceiling',
          slug: 'skill-over-cost',
          kind: 'Skill',
          contentHash: sha256Hex('over-cost'),
          worstCaseCostMicroUsd: microUsd(2_000n),
          upperScopeCeiling: {
            allowedPermissions: ['view.query'],
            maxCostMicroUsd: microUsd(1_000n),
            networkMode: 'none',
          },
        }),
        'FORBIDDEN',
      );
      const costDenyAudit = await pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.audit_log
         WHERE company_id = $1 AND decision = 'DENY' AND target_id = 'skill-over-cost'`,
        [seeded.companyId],
      );
      expect(costDenyAudit.rows.length).toBe(1);

      // (b) Knowledge and Strategy reject composition
      const validDag: CapabilityCompositionInput = {
        nodes: [
          {
            id: 't1',
            kind: 'Tool',
            inputType: 'text',
            outputType: 'json',
            worstCaseCostMicroUsd: microUsd(10n),
          },
        ],
        edges: [],
        budgetCeilingMicroUsd: microUsd(100n),
      };
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanProducer.result.principalId,
          idempotencyKey: 'reg-knowledge-comp',
          slug: 'knowledge-with-comp',
          kind: 'Knowledge',
          contentHash: sha256Hex('k-comp'),
          composition: validDag,
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanProducer.result.principalId,
          idempotencyKey: 'reg-strategy-comp',
          slug: 'strategy-with-comp',
          kind: 'Strategy',
          contentHash: sha256Hex('s-comp'),
          composition: validDag,
        }),
        'VALIDATION_ERROR',
      );

      // (c) Transitive dependency quarantine check (C -> B -> quarantined A) AND transitive revoked lineage (C -> mem2 -> revoked S1)
      const capA = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-cap-a',
        slug: 'cap-chain-a',
        kind: 'Tool',
        contentHash: sha256Hex('chain-a'),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-cap-a',
        capabilityVersionId: capA.result.version.versionId,
        datasetRef: 'holdout:v5',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });
      await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-cap-a',
        capabilityVersionId: capA.result.version.versionId,
        targetStatus: 'ACTIVE',
      });

      const capB = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-cap-b',
        slug: 'cap-chain-b',
        kind: 'Skill',
        contentHash: sha256Hex('chain-b'),
        dependencies: [capA.result.capability.capabilityId],
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-cap-b',
        capabilityVersionId: capB.result.version.versionId,
        datasetRef: 'holdout:v5',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });
      await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-cap-b',
        capabilityVersionId: capB.result.version.versionId,
        targetStatus: 'ACTIVE',
      });

      const capC = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-cap-c',
        slug: 'cap-chain-c',
        kind: 'Workflow',
        contentHash: sha256Hex('chain-c'),
        dependencies: [capB.result.capability.capabilityId],
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-cap-c',
        capabilityVersionId: capC.result.version.versionId,
        datasetRef: 'holdout:v5',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });

      // Now quarantine A; B head remains active, yet publishing C fails transitively!
      await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'quar-chain-a',
        capabilityId: capA.result.capability.capabilityId,
        action: 'QUARANTINE',
        reason: 'Root tool compromised',
      });
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'pub-cap-c-blocked',
          capabilityVersionId: capC.result.version.versionId,
          targetStatus: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Transitive revoked lineage: D -> memory M2 -> source S1 (revoked after D registered)
      const mem2 = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'mem5-2',
        scopeRef: 'org:eng',
        factKey: 'clean.then.revoked',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Clean Fact',
        contentText: 'Initially valid',
        sourceRef: 'doc:s1-upstream',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'mem5-2-ver',
        memoryId: mem2.result.memory.memoryId,
        verdict: 'PASS',
      });
      await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'mem5-2-prom',
        memoryId: mem2.result.memory.memoryId,
      });
      await addLineageEdge(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'edge-m2-s1',
        sourceRef: `memory:${mem2.result.memory.memoryId}`,
        targetRef: 'source:doc:s1-upstream',
        relation: 'DERIVED_FROM',
      });

      const capD = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-cap-d',
        slug: 'cap-lineage-d',
        kind: 'Skill',
        contentHash: sha256Hex('chain-d'),
        sourceMemoryRefs: [`memory:${mem2.result.memory.memoryId}`],
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-cap-d',
        capabilityVersionId: capD.result.version.versionId,
        datasetRef: 'holdout:v5',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });
      // Revoke S1 (synchronously quarantines capD AND invalidates M2)
      await revokeMemoryOrSource(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'rev-s1-upstream',
        sourceRef: 'doc:s1-upstream',
        reason: 'S1 retracted',
      });
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'pub-cap-d-quarantined',
          capabilityVersionId: capD.result.version.versionId,
          targetStatus: 'CANARY',
        }),
        'INVALID_STATE_TRANSITION',
      );
      // Even after governance moves capD back to EVALUATING with a fresh PASS eval, transitive revoked lineage STILL blocks publish with FORBIDDEN!
      await transitionCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'unquar-cap-d',
        capabilityVersionId: capD.result.version.versionId,
        targetStatus: 'EVALUATING',
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-cap-d-fresh',
        capabilityVersionId: capD.result.version.versionId,
        datasetRef: 'holdout:v5',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'pub-cap-d-blocked',
          capabilityVersionId: capD.result.version.versionId,
          targetStatus: 'CANARY',
        }),
        'FORBIDDEN',
      );

      // Also verify an untouched EVALUATING capability whose memory later links to revoked S1 fails FORBIDDEN on publish!
      const mem3 = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'mem5-3',
        scopeRef: 'org:eng',
        factKey: 'clean.mem3',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Clean Mem3',
        contentText: 'Not yet linked to revoked source',
        sourceRef: 'doc:clean-3',
      });
      const capE = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-cap-e',
        slug: 'cap-lineage-e',
        kind: 'Skill',
        contentHash: sha256Hex('chain-e'),
        sourceMemoryRefs: [`memory:${mem3.result.memory.memoryId}`],
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-cap-e',
        capabilityVersionId: capE.result.version.versionId,
        datasetRef: 'holdout:v5',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });
      await addLineageEdge(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'edge-m3-s1',
        sourceRef: `memory:${mem3.result.memory.memoryId}`,
        targetRef: 'source:doc:s1-upstream',
        relation: 'DERIVED_FROM',
      });
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'pub-cap-e-blocked',
          capabilityVersionId: capE.result.version.versionId,
          targetStatus: 'CANARY',
        }),
        'FORBIDDEN',
      );

      // Unauthorized peer agent trying to hijack slug with mismatched kind gets FORBIDDEN (not VALIDATION_ERROR)
      await expectOpcErrorCode(
        registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: peerAgent.result.principalId,
          idempotencyKey: 'hijack-mismatch-kind',
          slug: 'cap-chain-b',
          kind: 'Tool',
          contentHash: sha256Hex('hijack-kind'),
        }),
        'FORBIDDEN',
      );

      // (d) transitionCapabilityVersion directly to CANARY and ACTIVE syncs capability_head cleanly
      const directCap = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-direct-trans',
        slug: 'direct-transition-tool',
        kind: 'Tool',
        contentHash: sha256Hex('direct-v1'),
        worstCaseCostMicroUsd: microUsd(500n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-direct-v1',
        capabilityVersionId: directCap.result.version.versionId,
        datasetRef: 'holdout:v5',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 10, observedPasses: 10, unknownCount: 0 },
      });

      // (g) Human producer === approver violates 3-domain SoD + DENY audit, and budgetCeilingMicroUsd check on non-composition capability
      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanProducer.result.principalId,
          idempotencyKey: 'pub-human-self-approve',
          capabilityVersionId: directCap.result.version.versionId,
          targetStatus: 'ACTIVE',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );
      const humanSodAudit = await pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.audit_log
         WHERE company_id = $1 AND principal_id = $2 AND decision = 'DENY' AND target_id = $3`,
        [seeded.companyId, humanProducer.result.principalId, directCap.result.version.versionId],
      );
      expect(humanSodAudit.rows.length).toBeGreaterThanOrEqual(1);

      await expectOpcErrorCode(
        publishCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'pub-budget-override-fail',
          capabilityVersionId: directCap.result.version.versionId,
          targetStatus: 'CANARY',
          budgetCeilingMicroUsd: microUsd(200n),
        }),
        'BUDGET_EXCEEDED',
      );

      const transCanary = await transitionCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'trans-direct-canary',
        capabilityVersionId: directCap.result.version.versionId,
        targetStatus: 'CANARY',
      });
      expect(transCanary.result.head.enabled).toBe(true);
      expect(transCanary.result.head.activeVersionId).toBe(directCap.result.version.versionId);

      const transActive = await transitionCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'trans-direct-active',
        capabilityVersionId: directCap.result.version.versionId,
        targetStatus: 'ACTIVE',
      });
      expect(transActive.result.head.enabled).toBe(true);
      expect(transActive.result.head.activeVersionId).toBe(directCap.result.version.versionId);

      const resolvedDirect = await resolvePinnedCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: peerAgent.result.principalId,
        slug: 'direct-transition-tool',
      });
      expect(resolvedDirect.result.pinnedVersion.versionId).toBe(
        directCap.result.version.versionId,
      );

      // (e) Quarantining/revoking pinned v1 via versionId while v2 remains active head,
      //     AND capability-wide quarantine handling terminal active_version_id + multiple non-terminal versions,
      //     AND (f) idempotent replay NOT re-invoking onDisabled!
      const directV2 = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-direct-v2',
        slug: 'direct-transition-tool',
        kind: 'Tool',
        contentHash: sha256Hex('direct-v2'),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-direct-v2',
        capabilityVersionId: directV2.result.version.versionId,
        datasetRef: 'holdout:v5',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 10, observedPasses: 10, unknownCount: 0 },
      });
      await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-direct-v2',
        capabilityVersionId: directV2.result.version.versionId,
        targetStatus: 'ACTIVE',
      });

      // Revoke old v1 explicitly while v2 stays active head!
      const hookCalls: string[] = [];
      const revV1 = await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'rev-old-v1',
        capabilityId: directCap.result.capability.capabilityId,
        versionId: directCap.result.version.versionId,
        action: 'REVOKE',
        reason: 'Retiring legacy v1 only',
        onDisabled: (slug) => hookCalls.push(slug),
      });
      expect(revV1.result.version.status).toBe('RETIRED');
      expect(revV1.result.head.enabled).toBe(true);
      expect(revV1.result.head.activeVersionId).toBe(directV2.result.version.versionId);
      expect(revV1.result.headDisabled).toBe(false);
      expect(hookCalls).toEqual([]);

      // Register v3 (DRAFT) while v2 is active head, then run capability-wide QUARANTINE -> BOTH v2 and v3 quarantined!
      const directV3 = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-direct-v3',
        slug: 'direct-transition-tool',
        kind: 'Tool',
        contentHash: sha256Hex('direct-v3'),
      });
      const capWideQuar = await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'quar-cap-wide',
        capabilityId: directCap.result.capability.capabilityId,
        action: 'QUARANTINE',
        reason: 'Capability-wide freeze',
        onDisabled: (slug) => hookCalls.push(slug),
      });
      expect(capWideQuar.result.head.enabled).toBe(false);
      expect(capWideQuar.result.head.quarantined).toBe(true);
      expect(capWideQuar.result.headDisabled).toBe(true);
      expect(hookCalls).toEqual(['direct-transition-tool']);

      // (f) Idempotent replay of quarantineOrRevokeCapability MUST NOT re-invoke onDisabled
      const capWideReplay = await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'quar-cap-wide',
        capabilityId: directCap.result.capability.capabilityId,
        action: 'QUARANTINE',
        reason: 'Capability-wide freeze',
        onDisabled: (slug) => hookCalls.push(slug),
      });
      expect(capWideReplay.replayed).toBe(true);
      expect(hookCalls).toEqual(['direct-transition-tool']);

      const v3Check = await resolvePinnedCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: peerAgent.result.principalId,
        capabilityId: directCap.result.capability.capabilityId,
        pinnedVersionId: directV3.result.version.versionId,
      });
      expect(v3Check.result.pinnedVersion.status).toBe('QUARANTINED');

      // Also test capability-wide REVOKE when head.active_version_id points to a terminal RETIRED version while a newer non-terminal DRAFT exists!
      const termCap = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-term-v1',
        slug: 'terminal-head-cap',
        kind: 'Tool',
        contentHash: sha256Hex('term-v1'),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'eval-term-v1',
        capabilityVersionId: termCap.result.version.versionId,
        datasetRef: 'holdout:v5',
        datasetHash,
        rubricHash,
        verdict: 'PASS',
        profileMetrics: { sampleSize: 5, observedPasses: 5, unknownCount: 0 },
      });
      await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'pub-term-v1',
        capabilityVersionId: termCap.result.version.versionId,
        targetStatus: 'ACTIVE',
      });
      // Deprecate then retire v1 while head.active_version_id still points to v1
      await transitionCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'dep-term-v1',
        capabilityVersionId: termCap.result.version.versionId,
        targetStatus: 'DEPRECATED',
      });
      await transitionCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'ret-term-v1',
        capabilityVersionId: termCap.result.version.versionId,
        targetStatus: 'RETIRED',
      });
      // Register v2 (DRAFT)
      const termV2 = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanProducer.result.principalId,
        idempotencyKey: 'reg-term-v2',
        slug: 'terminal-head-cap',
        kind: 'Tool',
        contentHash: sha256Hex('term-v2'),
      });
      // Capability-wide REVOKE does NOT crash on terminal active_version_id v1, and retires v2 cleanly!
      const capWideRev = await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'rev-term-cap-wide',
        capabilityId: termCap.result.capability.capabilityId,
        action: 'REVOKE',
        reason: 'Retire all non-terminal versions',
      });
      expect(capWideRev.result.version.versionId).toBe(termV2.result.version.versionId);
      expect(capWideRev.result.version.status).toBe('RETIRED');
      expect(capWideRev.result.head.enabled).toBe(false);
      expect(capWideRev.result.head.quarantined).toBe(true);
    });
  });
});
