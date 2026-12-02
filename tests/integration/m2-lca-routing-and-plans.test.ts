import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPgPool,
  createPrincipal,
  createTask,
  grantPermission,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  reconcileFact,
  recordAttemptOutcome,
  reserveBudget,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  wakeDueWaits,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  activatePlanRevision,
  createOrganization,
  installInitialOrgBlueprint,
  listGoalVersions,
  listOrgRoutes,
  listPlanVersions,
  proposeGoal,
  proposePlan,
  recomputeOrgRoute,
  registerServiceContract,
  releaseCrossOrgResult,
  reparentOrganization,
  reviewGoal,
  routeOrgRequest,
  setDirectCallPolicy,
  validatePlan,
} from '../../packages/org/src/index.js';
import {
  OpcError,
  microUsd,
  orgRouteId,
  taskId,
  type CompanyId,
  type OrgId,
  type PrincipalId,
  type ServiceContractId,
  type TaskId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 20,
  maxRequests: 10,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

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

describe('M2 Task 4: @opc/org LCA Routing, DataReleaseGate, Mid-Flight Rerouting & Goal/Plan Revisions', () => {
  it('routes 3-level cross-org LCA requests, enforces scope narrowing, persists immutable records/mailbox, and replays idempotently', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'LCA Routing Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-lca-1',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Foreign LCA Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-lca-foreign',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-lca-1',
      });
      const { executive, media, engineering } = bp.result.orgs;

      // Create 2nd-level child orgs: Media -> NewsDesk, Engineering -> Tooling.
      const newsDeskAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'agent-newsdesk',
        kind: 'agent',
        name: 'NewsDesk-Agent',
        orgId: media.id,
        permissions: ['org.request.route', 'task.create', 'task.transition', 'view.query'],
      });
      const toolingAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'agent-tooling',
        kind: 'agent',
        name: 'Tooling-Agent',
        orgId: engineering.id,
        permissions: ['org.request.route', 'view.query'],
      });

      const newsDesk = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: media.id,
        name: 'NewsDesk',
        ownerPrincipalId: newsDeskAgent.result.principalId,
        idempotencyKey: 'org-newsdesk',
      });
      const tooling = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: engineering.id,
        name: 'Tooling',
        ownerPrincipalId: toolingAgent.result.principalId,
        idempotencyKey: 'org-tooling',
      });

      // Register v1 and v2 service contracts on Tooling.
      await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: tooling.result.id,
        capabilityRef: 'tooling.build',
        version: 1,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['build.log'],
        costModel: { fixedMicroUsd: 1000 },
        maintenanceOwnerId: toolingAgent.result.principalId,
        idempotencyKey: 'sc-tooling-v1',
      });
      const contractV2 = await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: tooling.result.id,
        capabilityRef: 'tooling.build',
        version: 2,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['build.log', 'artifact.summary'],
        costModel: { fixedMicroUsd: 2000 },
        maintenanceOwnerId: toolingAgent.result.principalId,
        idempotencyKey: 'sc-tooling-v2',
      });
      await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: tooling.result.id,
        capabilityRef: 'tooling.blind_run',
        version: 1,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        requiredGrants: ['org.request.route'],
        dataReturnScope: [],
        costModel: { fixedMicroUsd: 100 },
        maintenanceOwnerId: toolingAgent.result.principalId,
        idempotencyKey: 'sc-tooling-empty-scope',
      });

      const createdTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newsDeskAgent.result.principalId,
        orgId: newsDesk.result.id,
        title: 'Cross-department video tooling request',
        steps: [{ stepKey: 'build', title: 'Run build' }],
        idempotencyKey: 'task-lca-1',
      });
      const readyTask = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newsDeskAgent.result.principalId,
        taskId: createdTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: createdTask.result.version,
        idempotencyKey: 'task-lca-1-ready',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newsDeskAgent.result.principalId,
        taskId: createdTask.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: readyTask.result.version,
        idempotencyKey: 'task-lca-1-active',
      });

      // Attempting to widen dataReturnScope beyond contract's allowlist -> FORBIDDEN.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: newsDeskAgent.result.principalId,
          taskId: createdTask.result.taskId,
          sourceOrgId: newsDesk.result.id,
          capabilityRef: 'tooling.build',
          purpose: 'build.pipeline',
          dataReturnScope: ['artifact.summary', 'finance.secret'],
          idempotencyKey: 'route-widen-scope',
        }),
        'FORBIDDEN',
      );

      // Empty contract dataReturnScope ([]) MUST also fail closed when caller requests any scope.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: newsDeskAgent.result.principalId,
          taskId: createdTask.result.taskId,
          sourceOrgId: newsDesk.result.id,
          capabilityRef: 'tooling.blind_run',
          purpose: 'blind.pipeline',
          dataReturnScope: ['leak.scope'],
          idempotencyKey: 'route-empty-contract-scope',
        }),
        'FORBIDDEN',
      );

      // Valid 3-level cross-org LCA route: NewsDesk -> Media -> Executive (LCA) -> Engineering -> Tooling.
      const routed = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newsDeskAgent.result.principalId,
        taskId: createdTask.result.taskId,
        sourceOrgId: newsDesk.result.id,
        capabilityRef: 'tooling.build',
        purpose: 'build.pipeline',
        dataReturnScope: ['artifact.summary'],
        payload: { repo: 'opc-video-cli', commit: 'abc1234' },
        idempotencyKey: 'route-lca-1',
      });

      expect(routed.replayed).toBe(false);
      expect(routed.result.status).toBe('ROUTED');
      expect(routed.result.routeVersion).toBe(1);
      expect(routed.result.lcaOrgId).toBe(executive.id);
      expect(routed.result.targetOrgId).toBe(tooling.result.id);
      expect(routed.result.serviceContractId).toBe(contractV2.result.serviceContractId);
      expect(routed.result.hops).toEqual([
        newsDesk.result.id,
        media.id,
        executive.id,
        engineering.id,
        tooling.result.id,
      ]);
      expect(routed.result.hopCount).toBe(4);
      expect(routed.result.totalHopCount).toBe(4);
      expect(routed.result.depth).toBe(1);
      expect(routed.result.directCallUsed).toBe(false);
      expect(routed.result.dataReturnScope).toEqual(['artifact.summary']);
      expect(routed.result.targetRecipientPrincipalId).toBe(toolingAgent.result.principalId);
      expect(routed.result.messageId).toBeTruthy();
      expect(routed.result.mailboxReceiptId).toBeTruthy();

      // Verify persisted immutable org_route_record, REQUEST agent_message, PENDING mailbox_receipt, and outbox_event.
      const routeRows = await pool.query<{
        readonly id: string;
        readonly status: string;
        readonly route_version: number;
        readonly lca_org_id: string;
        readonly route_hops_json: string[];
        readonly data_return_scope_json: string[];
        readonly org_tree_version_snapshot: unknown[];
      }>(
        `SELECT id, status, route_version, lca_org_id, route_hops_json, data_return_scope_json, org_tree_version_snapshot
         FROM opc.org_route_record
         WHERE company_id = $1 AND task_id = $2`,
        [seeded.companyId, createdTask.result.taskId],
      );
      expect(routeRows.rows).toHaveLength(1);
      expect(routeRows.rows[0]?.status).toBe('ROUTED');
      expect(routeRows.rows[0]?.lca_org_id).toBe(executive.id);
      expect(routeRows.rows[0]?.route_hops_json).toEqual([
        newsDesk.result.id,
        media.id,
        executive.id,
        engineering.id,
        tooling.result.id,
      ]);
      expect(routeRows.rows[0]?.data_return_scope_json).toEqual(['artifact.summary']);
      expect(Array.isArray(routeRows.rows[0]?.org_tree_version_snapshot)).toBe(true);
      expect(routeRows.rows[0]?.org_tree_version_snapshot.length).toBe(8);

      const msgRows = await pool.query<{
        readonly id: string;
        readonly message_type: string;
        readonly sender_id: string;
        readonly recipient_id: string;
        readonly route_ref: string;
        readonly route_version: number;
        readonly payload_hash: string;
        readonly request_hash: string;
      }>(
        `SELECT id, message_type, sender_id, recipient_id, route_ref, route_version, payload_hash, request_hash
         FROM opc.agent_message
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, routed.result.messageId],
      );
      expect(msgRows.rows).toHaveLength(1);
      expect(msgRows.rows[0]?.message_type).toBe('REQUEST');
      expect(msgRows.rows[0]?.sender_id).toBe(newsDeskAgent.result.principalId);
      expect(msgRows.rows[0]?.recipient_id).toBe(toolingAgent.result.principalId);
      expect(msgRows.rows[0]?.route_ref).toBe(routed.result.orgRouteId);
      expect(msgRows.rows[0]?.route_version).toBe(1);
      expect(msgRows.rows[0]?.payload_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(msgRows.rows[0]?.request_hash).toMatch(/^[0-9a-f]{64}$/);

      const receiptRows = await pool.query<{
        readonly id: string;
        readonly state: string;
        readonly recipient_id: string;
      }>(
        `SELECT id, state, recipient_id
         FROM opc.mailbox_receipt
         WHERE company_id = $1 AND message_id = $2`,
        [seeded.companyId, routed.result.messageId],
      );
      expect(receiptRows.rows).toEqual([
        {
          id: routed.result.mailboxReceiptId,
          state: 'PENDING',
          recipient_id: toolingAgent.result.principalId,
        },
      ]);

      const outboxRows = await pool.query<{ readonly event_type: string }>(
        `SELECT event_type FROM opc.outbox_event
         WHERE company_id = $1 AND aggregate_id = $2`,
        [seeded.companyId, routed.result.orgRouteId],
      );
      expect(outboxRows.rows.map((r) => r.event_type)).toContain('org.route.created');

      // Idempotent replay + IDEMPOTENCY_CONFLICT on mutated payload.
      const replayed = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newsDeskAgent.result.principalId,
        taskId: createdTask.result.taskId,
        sourceOrgId: newsDesk.result.id,
        capabilityRef: 'tooling.build',
        purpose: 'build.pipeline',
        dataReturnScope: ['artifact.summary'],
        payload: { repo: 'opc-video-cli', commit: 'abc1234' },
        idempotencyKey: 'route-lca-1',
      });
      expect(replayed.replayed).toBe(true);
      expect(replayed.result.orgRouteId).toBe(routed.result.orgRouteId);
      expect(replayed.result.messageId).toBe(routed.result.messageId);

      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: newsDeskAgent.result.principalId,
          taskId: createdTask.result.taskId,
          sourceOrgId: newsDesk.result.id,
          capabilityRef: 'tooling.build',
          purpose: 'build.pipeline.modified',
          dataReturnScope: ['artifact.summary'],
          payload: { repo: 'opc-video-cli', commit: 'abc1234' },
          idempotencyKey: 'route-lca-1',
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // listOrgRoutes scoped to company & rejects foreign company taskId.
      const listed = await listOrgRoutes(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newsDeskAgent.result.principalId,
        taskId: createdTask.result.taskId,
      });
      expect(listed.result).toHaveLength(1);
      expect(listed.result[0]?.orgRouteId).toBe(routed.result.orgRouteId);

      await expectOpcErrorCode(
        listOrgRoutes(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          taskId: createdTask.result.taskId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('enforces DataReleaseGate anti-confused-deputy (FT-10) and delivers RESULT strictly to returnToPrincipalId moving Task only to VERIFYING', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'DataGate Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-datagate',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-datagate',
      });
      const { media, engineering, finance } = bp.result.orgs;

      const mediaAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'dg-media-agent',
        kind: 'agent',
        name: 'Media-Requester',
        orgId: media.id,
        permissions: [
          'org.request.route',
          'task.create',
          'task.transition',
          'step.verify',
          'media.publish',
          'view.query',
        ],
      });
      const engAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'dg-eng-agent',
        kind: 'agent',
        name: 'Eng-Privileged',
        orgId: engineering.id,
        permissions: [
          'org.request.route',
          'step.claim',
          'step.result.submit',
          'finance.secret.read',
          'view.query',
        ],
      });
      const mediaVerifier = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'dg-media-verifier',
        kind: 'human',
        name: 'Media-Verifier',
        orgId: media.id,
        permissions: ['step.verify', 'task.transition', 'view.query'],
      });

      const contract = await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engineering.id,
        capabilityRef: 'eng.data_digest',
        version: 1,
        inputSchema: {},
        outputSchema: {},
        requiredGrants: ['media.publish'],
        dataReturnScope: ['public.news'],
        costModel: { fixedMicroUsd: 500 },
        maintenanceOwnerId: engAgent.result.principalId,
        idempotencyKey: 'sc-dg-1',
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaAgent.result.principalId,
        orgId: media.id,
        title: 'Publish sanitized release note',
        steps: [{ stepKey: 'digest', title: 'Generate digest' }],
        idempotencyKey: 'task-dg-1',
      });
      const stepId = taskRes.result.steps[0]!.stepId;
      const readyRes = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaAgent.result.principalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: taskRes.result.version,
        idempotencyKey: 'task-dg-ready',
      });
      const claimed = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        stepId,
        idempotencyKey: 'dg-claim-1',
      });

      const routed = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaAgent.result.principalId,
        taskId: taskRes.result.taskId,
        sourceOrgId: media.id,
        returnToOrgId: media.id,
        returnToPrincipalId: mediaAgent.result.principalId,
        serviceContractId: contract.result.serviceContractId,
        purpose: 'publish.brief',
        idempotencyKey: 'dg-route-1',
      });

      // 1. Confused deputy: Engineering attempts releasing restricted scope 'finance.secret'.
      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          orgRouteId: routed.result.orgRouteId,
          returnToOrgId: media.id,
          purpose: 'publish.brief',
          requestedScopes: ['public.news', 'finance.secret'],
          resultPayload: { secretSalaryTable: [1, 2, 3] },
          idempotencyKey: 'dg-release-bad-scope',
        }),
        'FORBIDDEN',
      );

      // 2. Confused deputy: empty requestedScopes -> FORBIDDEN.
      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          orgRouteId: routed.result.orgRouteId,
          returnToOrgId: media.id,
          purpose: 'publish.brief',
          requestedScopes: [],
          resultPayload: { summary: 'ok' },
          idempotencyKey: 'dg-release-empty-scope',
        }),
        'FORBIDDEN',
      );

      // 3. Confused deputy: Engineering attempts exfiltrating to Finance org != returnToOrgId.
      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          orgRouteId: routed.result.orgRouteId,
          returnToOrgId: finance.id,
          purpose: 'publish.brief',
          requestedScopes: ['public.news'],
          resultPayload: { summary: 'diverted' },
          idempotencyKey: 'dg-release-bad-org',
        }),
        'FORBIDDEN',
      );

      // 4. Confused deputy: mismatched purpose -> FORBIDDEN.
      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          orgRouteId: routed.result.orgRouteId,
          returnToOrgId: media.id,
          purpose: 'wire.transfer',
          requestedScopes: ['public.news'],
          resultPayload: { summary: 'wrong-purpose' },
          idempotencyKey: 'dg-release-bad-purpose',
        }),
        'FORBIDDEN',
      );

      // 5. Confused deputy: source grant revoked mid-flight -> FORBIDDEN!
      await pool.query(
        `UPDATE opc.grant_record
         SET revoked_at = clock_timestamp()
         WHERE company_id = $1 AND principal_id = $2 AND permission = 'media.publish' AND revoked_at IS NULL`,
        [seeded.companyId, mediaAgent.result.principalId],
      );
      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          orgRouteId: routed.result.orgRouteId,
          returnToOrgId: media.id,
          purpose: 'publish.brief',
          requestedScopes: ['public.news'],
          resultPayload: { summary: 'after-revoke' },
          idempotencyKey: 'dg-release-revoked-grant',
        }),
        'FORBIDDEN',
      );

      // 6. Confused deputy: passing requiredSourcePermissions: ['view.query'] cannot override revoked contract requiredGrants!
      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          orgRouteId: routed.result.orgRouteId,
          returnToOrgId: media.id,
          purpose: 'publish.brief',
          requestedScopes: ['public.news'],
          requiredSourcePermissions: ['view.query'],
          resultPayload: { summary: 'bypass-attempt' },
          idempotencyKey: 'dg-release-perm-override-bypass',
        }),
        'FORBIDDEN',
      );

      // Verify DataReleaseGate rejections persisted immutable audit_log DENY rows even though the business tx rolled back.
      const denyAuditRows = await pool.query<{
        readonly company_id: string;
        readonly principal_id: string;
        readonly operation: string;
        readonly target_type: string;
        readonly target_id: string | null;
        readonly command_receipt_id: string | null;
        readonly decision: string;
        readonly reason: string | null;
        readonly metadata_json: {
          readonly action?: string;
          readonly orgRouteId?: string;
          readonly taskId?: string;
          readonly deniedScopes?: readonly string[];
        };
      }>(
        `SELECT company_id, principal_id, operation, target_type, target_id,
                command_receipt_id, decision, reason, metadata_json
         FROM opc.audit_log
         WHERE company_id = $1 AND decision = 'DENY'
         ORDER BY created_at ASC`,
        [seeded.companyId],
      );
      expect(denyAuditRows.rows).toHaveLength(6);
      for (const auditRow of denyAuditRows.rows) {
        expect(auditRow.company_id).toBe(seeded.companyId);
        expect(auditRow.principal_id).toBe(engAgent.result.principalId);
        expect(auditRow.operation).toBe('RouteOrgRequest');
        expect(auditRow.target_type).toBe('org_route_record');
        expect(auditRow.target_id).toBe(routed.result.orgRouteId);
        expect(auditRow.command_receipt_id).toBeNull();
        expect(auditRow.decision).toBe('DENY');
        expect(auditRow.reason).toBeTruthy();
        expect(auditRow.metadata_json.action).toBe('release_cross_org_result');
        expect(auditRow.metadata_json.orgRouteId).toBe(routed.result.orgRouteId);
        expect(auditRow.metadata_json.taskId).toBe(taskRes.result.taskId);
      }
      expect(denyAuditRows.rows[0]?.metadata_json.deniedScopes).toContain('finance.secret');

      // Task must STILL be ACTIVE (never VERIFYING or COMPLETED) and zero RESULT messages exist!
      const taskCheckMid = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, taskRes.result.taskId],
      );
      expect(taskCheckMid.rows[0]?.status).toBe('ACTIVE');

      const resultMsgCheckMid = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM opc.agent_message
         WHERE company_id = $1 AND task_id = $2 AND message_type = 'RESULT'`,
        [seeded.companyId, taskRes.result.taskId],
      );
      expect(resultMsgCheckMid.rows[0]?.cnt).toBe('0');

      // Re-grant 'media.publish' to source principal, submit step result, and complete full single-task pipeline!
      await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetPrincipalId: mediaAgent.result.principalId,
        permission: 'media.publish',
        idempotencyKey: 'dg-regrant-media-publish',
      });

      await submitStepOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        stepId,
        runId: claimed.result.runId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        kind: 'submit_result',
        output: { summary: 'Release v0.2 ready' },
        idempotencyKey: 'dg-submit-step',
      });

      // Full single-task flow: releaseCrossOrgResult succeeds even though submitStepOutcome already moved task ACTIVE -> VERIFYING!
      const primaryReleased = await releaseCrossOrgResult(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        orgRouteId: routed.result.orgRouteId,
        returnToOrgId: media.id,
        purpose: 'publish.brief',
        requestedScopes: ['public.news'],
        resultPayload: { summary: 'Release v0.2 ready' },
        idempotencyKey: 'dg-release-primary-verifying',
      });
      expect(primaryReleased.result.status).toBe('RELEASED');
      expect(primaryReleased.result.routeVersion).toBe(2);
      expect(primaryReleased.result.taskStatus).toBe('VERIFYING');
      expect(primaryReleased.result.returnToPrincipalId).toBe(mediaAgent.result.principalId);

      // Also verify releaseCrossOrgResult moves an ACTIVE task cleanly to VERIFYING before submit_result.
      const activeTaskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaAgent.result.principalId,
        orgId: media.id,
        title: 'Active task awaiting cross-org release',
        steps: [{ stepKey: 's1', title: 'S1' }],
        idempotencyKey: 'task-dg-2',
      });
      const activeReady = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaAgent.result.principalId,
        taskId: activeTaskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: activeTaskRes.result.version,
        idempotencyKey: 'task-dg-2-ready',
      });
      const activeClaimed = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        stepId: activeTaskRes.result.steps[0]!.stepId,
        idempotencyKey: 'dg-claim-2',
      });
      const activeRouted = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaAgent.result.principalId,
        taskId: activeTaskRes.result.taskId,
        sourceOrgId: media.id,
        returnToOrgId: media.id,
        returnToPrincipalId: mediaAgent.result.principalId,
        serviceContractId: contract.result.serviceContractId,
        purpose: 'publish.brief',
        idempotencyKey: 'dg-route-2',
      });

      const released = await releaseCrossOrgResult(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        orgRouteId: activeRouted.result.orgRouteId,
        returnToOrgId: media.id,
        purpose: 'publish.brief',
        requestedScopes: ['public.news'],
        resultPayload: { headline: 'OPC OS v0.2 ships safely' },
        idempotencyKey: 'dg-release-valid',
      });

      expect(released.result.status).toBe('RELEASED');
      expect(released.result.routeVersion).toBe(2);
      expect(released.result.taskStatus).toBe('VERIFYING');
      expect(released.result.returnToOrgId).toBe(media.id);
      expect(released.result.returnToPrincipalId).toBe(mediaAgent.result.principalId);
      expect(released.result.releasedScopes).toEqual(['public.news']);

      // Verify task moved ONLY to VERIFYING (NOT COMPLETED) and RESULT message delivered strictly to mediaAgent.
      const taskAfterRelease = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, activeTaskRes.result.taskId],
      );
      expect(taskAfterRelease.rows[0]?.status).toBe('VERIFYING');

      const resultMsg = await pool.query<{
        readonly message_type: string;
        readonly recipient_id: string;
        readonly route_version: number;
      }>(
        `SELECT message_type, recipient_id, route_version
         FROM opc.agent_message
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, released.result.messageId],
      );
      expect(resultMsg.rows).toEqual([
        {
          message_type: 'RESULT',
          recipient_id: mediaAgent.result.principalId,
          route_version: 2,
        },
      ]);

      // Re-releasing an already RELEASED route fails INVALID_STATE_TRANSITION.
      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          orgRouteId: activeRouted.result.orgRouteId,
          returnToOrgId: media.id,
          purpose: 'publish.brief',
          requestedScopes: ['public.news'],
          resultPayload: { headline: 'duplicate' },
          idempotencyKey: 'dg-release-twice',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Independent verifier on first task completes via verifyStep PASS + transitionTask COMPLETED.
      await verifyStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaVerifier.result.principalId,
        stepId,
        verdict: 'PASS',
        evidenceRef: 'evidence://media-verifier/pass',
        idempotencyKey: 'dg-verify-pass',
      });
      const taskForComplete = await pool.query<{ readonly version: string | number }>(
        'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, taskRes.result.taskId],
      );
      const completed = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaVerifier.result.principalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'COMPLETED',
        expectedVersion: Number(taskForComplete.rows[0]!.version),
        idempotencyKey: 'dg-complete-1',
      });
      expect(completed.result.status).toBe('COMPLETED');
      expect(activeClaimed.result.leaseId).toBeTruthy();
      expect(readyRes.result.status).toBe('READY');
    });
  });

  it('denies direct cross-org calls by default and enforces active direct_call_policy & maxCostMicroUsd caps', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'DirectCall Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-dcp',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-dcp',
      });
      const { executive, media, engineering } = bp.result.orgs;

      await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engineering.id,
        capabilityRef: 'eng.compile',
        version: 1,
        inputSchema: {},
        outputSchema: {},
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['binary.hash'],
        costModel: { fixedMicroUsd: 25_000 },
        maintenanceOwnerId: seeded.t0WorkerPrincipalId,
        idempotencyKey: 'sc-dcp-1',
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: media.id,
        title: 'Direct call test task',
        steps: [{ stepKey: 'compile', title: 'Compile' }],
        idempotencyKey: 'task-dcp-1',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: taskRes.result.version,
        idempotencyKey: 'task-dcp-ready',
      });

      // Default-denied direct cross-org call -> FORBIDDEN.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          sourceOrgId: media.id,
          capabilityRef: 'eng.compile',
          purpose: 'compile.artifact',
          requestDirectCall: true,
          estimatedCostMicroUsd: microUsd(10_000n),
          idempotencyKey: 'dcp-denied-default',
        }),
        'FORBIDDEN',
      );

      // Install active direct call policy with maxCostMicroUsd = 50_000n.
      await setDirectCallPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: media.id,
        targetOrgId: engineering.id,
        capabilityRef: 'eng.compile',
        policyVersion: 1,
        permitScope: 'binary.hash',
        maxCostMicroUsd: microUsd(50_000n),
        active: true,
        idempotencyKey: 'dcp-policy-1',
      });

      // Omitting estimatedCostMicroUsd when requestDirectCall=true -> VALIDATION_ERROR.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          sourceOrgId: media.id,
          capabilityRef: 'eng.compile',
          purpose: 'compile.artifact',
          requestDirectCall: true,
          idempotencyKey: 'dcp-missing-cost',
        }),
        'VALIDATION_ERROR',
      );

      // Exceeding maxCostMicroUsd -> BUDGET_EXCEEDED.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          sourceOrgId: media.id,
          capabilityRef: 'eng.compile',
          purpose: 'compile.artifact',
          requestDirectCall: true,
          estimatedCostMicroUsd: microUsd(50_001n),
          idempotencyKey: 'dcp-over-budget',
        }),
        'BUDGET_EXCEEDED',
      );

      // Within policy cap -> succeeds with directCallUsed = true & 2-node direct hop!
      const directRoute = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        sourceOrgId: media.id,
        capabilityRef: 'eng.compile',
        purpose: 'compile.artifact',
        requestDirectCall: true,
        estimatedCostMicroUsd: microUsd(50_000n),
        idempotencyKey: 'dcp-allowed',
      });

      expect(directRoute.result.directCallUsed).toBe(true);
      expect(directRoute.result.hops).toEqual([media.id, engineering.id]);
      expect(directRoute.result.hopCount).toBe(1);
      expect(directRoute.result.lcaOrgId).toBe(executive.id);

      // Recomputing a direct-call route MUST require explicit estimatedCostMicroUsd -> VALIDATION_ERROR when omitted.
      await expectOpcErrorCode(
        recomputeOrgRoute(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgRouteId: directRoute.result.orgRouteId,
          idempotencyKey: 'dcp-recompute-missing-cost',
        }),
        'VALIDATION_ERROR',
      );

      // Tighten active direct-call policy cap to 20_000n; recompute exceeding lowered cap fails BUDGET_EXCEEDED.
      await setDirectCallPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: media.id,
        targetOrgId: engineering.id,
        capabilityRef: 'eng.compile',
        policyVersion: 1,
        permitScope: 'binary.hash',
        maxCostMicroUsd: microUsd(20_000n),
        active: true,
        idempotencyKey: 'dcp-policy-1-tighten',
      });

      await expectOpcErrorCode(
        recomputeOrgRoute(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgRouteId: directRoute.result.orgRouteId,
          estimatedCostMicroUsd: microUsd(25_000n),
          idempotencyKey: 'dcp-recompute-over-tightened-cap',
        }),
        'BUDGET_EXCEEDED',
      );

      const recomputedDirect = await recomputeOrgRoute(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgRouteId: directRoute.result.orgRouteId,
        estimatedCostMicroUsd: microUsd(20_000n),
        idempotencyKey: 'dcp-recompute-within-tightened-cap',
      });
      expect(recomputedDirect.result.routeVersion).toBe(2);
      expect(recomputedDirect.result.status).toBe('RECOMPUTED');
      expect(recomputedDirect.result.directCallUsed).toBe(true);

      // DirectCallPolicy.permitScope enforcement on both routeOrgRequest & recomputeOrgRoute:
      await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engineering.id,
        capabilityRef: 'eng.secret_or_public',
        version: 1,
        inputSchema: {},
        outputSchema: {},
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['public.news', 'finance.secret'],
        costModel: { fixedMicroUsd: 5_000 },
        maintenanceOwnerId: seeded.t0WorkerPrincipalId,
        idempotencyKey: 'sc-dcp-permit-scope',
      });
      await setDirectCallPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: media.id,
        targetOrgId: engineering.id,
        capabilityRef: 'eng.secret_or_public',
        policyVersion: 1,
        permitScope: 'public.news',
        maxCostMicroUsd: microUsd(50_000n),
        active: true,
        idempotencyKey: 'dcp-policy-permit-scope-1',
      });

      const taskScope = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: media.id,
        title: 'Direct call permitScope task',
        steps: [{ stepKey: 's1', title: 'S1' }],
        idempotencyKey: 'task-dcp-scope',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskScope.result.taskId,
        targetStatus: 'READY',
        expectedVersion: taskScope.result.version,
        idempotencyKey: 'task-dcp-scope-ready',
      });

      // Requested scope outside permitScope fails FORBIDDEN even though contract allows it.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskScope.result.taskId,
          sourceOrgId: media.id,
          capabilityRef: 'eng.secret_or_public',
          purpose: 'news.fetch',
          dataReturnScope: ['finance.secret'],
          requestDirectCall: true,
          estimatedCostMicroUsd: microUsd(5_000n),
          idempotencyKey: 'dcp-scope-forbidden',
        }),
        'FORBIDDEN',
      );

      // Matching scope inside permitScope succeeds.
      const scopedDirect = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskScope.result.taskId,
        sourceOrgId: media.id,
        capabilityRef: 'eng.secret_or_public',
        purpose: 'news.fetch',
        dataReturnScope: ['public.news'],
        requestDirectCall: true,
        estimatedCostMicroUsd: microUsd(5_000n),
        idempotencyKey: 'dcp-scope-ok',
      });
      expect(scopedDirect.result.directCallUsed).toBe(true);
      expect(scopedDirect.result.dataReturnScope).toEqual(['public.news']);

      // Narrowing permitScope away from route's dataReturnScope blocks recomputeOrgRoute with FORBIDDEN.
      await setDirectCallPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: media.id,
        targetOrgId: engineering.id,
        capabilityRef: 'eng.secret_or_public',
        policyVersion: 2,
        permitScope: 'other.scope',
        maxCostMicroUsd: microUsd(50_000n),
        active: true,
        idempotencyKey: 'dcp-policy-permit-scope-2',
      });
      await expectOpcErrorCode(
        recomputeOrgRoute(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgRouteId: scopedDirect.result.orgRouteId,
          estimatedCostMicroUsd: microUsd(5_000n),
          idempotencyKey: 'dcp-recompute-scope-forbidden',
        }),
        'FORBIDDEN',
      );

      // Wildcard permitScope '*' permits recomputeOrgRoute again.
      await setDirectCallPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: media.id,
        targetOrgId: engineering.id,
        capabilityRef: 'eng.secret_or_public',
        policyVersion: 3,
        permitScope: '*',
        maxCostMicroUsd: microUsd(50_000n),
        active: true,
        idempotencyKey: 'dcp-policy-permit-scope-3',
      });
      const recomputedWildcard = await recomputeOrgRoute(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgRouteId: scopedDirect.result.orgRouteId,
        estimatedCostMicroUsd: microUsd(5_000n),
        idempotencyKey: 'dcp-recompute-scope-wildcard-ok',
      });
      expect(recomputedWildcard.result.routeVersion).toBe(2);
      expect(recomputedWildcard.result.directCallUsed).toBe(true);
    });
  });

  it('recomputes mid-flight routes after reparenting (FT-11), rejects hop/depth overflow & loops, and moves unresolvable tasks to BLOCKED', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Reroute Corp',
        capMicroUsd: microUsd(15_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-reroute',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-reroute',
      });
      const { executive, media, engineering } = bp.result.orgs;

      const platform = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: executive.id,
        name: 'Platform',
        ownerPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'org-platform',
      });

      const contract = await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engineering.id,
        capabilityRef: 'eng.infra',
        version: 1,
        inputSchema: {},
        outputSchema: {},
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['infra.status'],
        costModel: {},
        maintenanceOwnerId: seeded.t0WorkerPrincipalId,
        idempotencyKey: 'sc-infra-1',
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: media.id,
        title: 'Mid-flight reorg task',
        steps: [{ stepKey: 's1', title: 'S1' }],
        idempotencyKey: 'task-reroute-1',
      });
      const readyRes = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: taskRes.result.version,
        idempotencyKey: 'task-reroute-ready',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: readyRes.result.version,
        idempotencyKey: 'task-reroute-active',
      });

      // Hop overflow rejected (`Media -> Executive -> Engineering` needs 2 hops).
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          sourceOrgId: media.id,
          serviceContractId: contract.result.serviceContractId,
          purpose: 'infra.check',
          maxHops: 1,
          idempotencyKey: 'route-hop-overflow',
        }),
        'VALIDATION_ERROR',
      );

      // Depth overflow rejected.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          sourceOrgId: media.id,
          serviceContractId: contract.result.serviceContractId,
          purpose: 'infra.check',
          currentDepth: 1,
          maxDepth: 1,
          idempotencyKey: 'route-depth-overflow',
        }),
        'VALIDATION_ERROR',
      );

      // (orgId, purpose) loop rejected.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          sourceOrgId: media.id,
          serviceContractId: contract.result.serviceContractId,
          purpose: 'infra.check',
          visitedOrgPurposes: [{ orgId: engineering.id, purpose: 'infra.check' }],
          idempotencyKey: 'route-loop-reject',
        }),
        'VALIDATION_ERROR',
      );

      // Initial valid route v1: Media -> Executive (LCA) -> Engineering.
      const routeV1 = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        sourceOrgId: media.id,
        returnToOrgId: media.id,
        returnToPrincipalId: seeded.founderPrincipalId,
        serviceContractId: contract.result.serviceContractId,
        purpose: 'infra.check',
        idempotencyKey: 'route-reroute-v1',
      });
      expect(routeV1.result.routeVersion).toBe(1);
      expect(routeV1.result.lcaOrgId).toBe(executive.id);
      expect(routeV1.result.hops).toEqual([media.id, executive.id, engineering.id]);
      expect(routeV1.result.hopCount).toBe(2);

      // Opening a second concurrent route while routeV1 is still ROUTED MUST fail CONFLICT_CAS.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: taskRes.result.taskId,
          sourceOrgId: media.id,
          serviceContractId: contract.result.serviceContractId,
          purpose: 'infra.concurrent',
          idempotencyKey: 'route-reroute-concurrent-open',
        }),
        'CONFLICT_CAS',
      );

      // Mid-flight reorg: reparent Engineering under Platform, and Media under Platform too -> LCA shifts to Platform!
      await reparentOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetOrgId: engineering.id,
        newParentOrgId: platform.result.id,
        expectedVersion: engineering.version,
        idempotencyKey: 'reparent-eng-platform',
      });

      const recomputedV2 = await recomputeOrgRoute(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgRouteId: routeV1.result.orgRouteId,
        idempotencyKey: 'recompute-v2',
      });
      expect(recomputedV2.result.status).toBe('RECOMPUTED');
      expect(recomputedV2.result.routeVersion).toBe(2);
      expect(recomputedV2.result.lcaOrgId).toBe(executive.id);
      expect(recomputedV2.result.hops).toEqual([
        media.id,
        executive.id,
        platform.result.id,
        engineering.id,
      ]);
      expect(recomputedV2.result.returnToOrgId).toBe(media.id);
      expect(recomputedV2.result.returnToPrincipalId).toBe(seeded.founderPrincipalId);
      expect(recomputedV2.result.dataReturnScope).toEqual(['infra.status']);
      expect(recomputedV2.result.hopCount).toBe(5); // 2 + 3 non-resetting hops
      expect(recomputedV2.result.depth).toBe(2);

      // Superseded route_version = 1 cannot be recomputed or released after v2 exists; callers must reference latest v2.
      await expectOpcErrorCode(
        recomputeOrgRoute(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgRouteId: routeV1.result.orgRouteId,
          idempotencyKey: 'recompute-stale-v1',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgRouteId: routeV1.result.orgRouteId,
          returnToOrgId: media.id,
          purpose: 'infra.check',
          requestedScopes: ['infra.status'],
          resultPayload: { stale: true },
          idempotencyKey: 'release-stale-v1',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Reparent Media under Platform as well -> LCA shifts to Platform!
      await reparentOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetOrgId: media.id,
        newParentOrgId: platform.result.id,
        expectedVersion: media.version,
        idempotencyKey: 'reparent-media-platform',
      });
      const recomputedV3 = await recomputeOrgRoute(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgRouteId: recomputedV2.result.orgRouteId,
        idempotencyKey: 'recompute-v3',
      });
      expect(recomputedV3.result.routeVersion).toBe(3);
      expect(recomputedV3.result.lcaOrgId).toBe(platform.result.id);
      expect(recomputedV3.result.hops).toEqual([media.id, platform.result.id, engineering.id]);

      // Verify route_version = 1 row remained 100% immutable!
      const allRoutes = await listOrgRoutes(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
      });
      expect(allRoutes.result.map((r) => [r.routeVersion, r.status, r.lcaOrgId])).toEqual([
        [1, 'ROUTED', executive.id],
        [2, 'RECOMPUTED', executive.id],
        [3, 'RECOMPUTED', platform.result.id],
      ]);
      expect(allRoutes.result[0]?.hops).toEqual([media.id, executive.id, engineering.id]);

      // LatestOnly filter returns v3.
      const latestOnlyRes = await listOrgRoutes(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        latestOnly: true,
      });
      expect(latestOnlyRes.result).toHaveLength(1);
      expect(latestOnlyRes.result[0]?.routeVersion).toBe(3);

      // Superseded v2 cannot be released; must release using latest v3.
      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgRouteId: recomputedV2.result.orgRouteId,
          returnToOrgId: media.id,
          purpose: 'infra.check',
          requestedScopes: ['infra.status'],
          resultPayload: { healthy: false },
          idempotencyKey: 'release-stale-v2',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Release using latest route handle v3 as a principal bound to Engineering succeeds as route_version = 4 ('RELEASED').
      const engReleaser = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engineering.id,
        kind: 'service',
        name: 'Engineering Infra Releaser',
        permissions: ['org.request.route'],
        idempotencyKey: 'p-eng-releaser-reroute',
      });
      const released = await releaseCrossOrgResult(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: engReleaser.result.principalId,
        orgRouteId: recomputedV3.result.orgRouteId,
        returnToOrgId: media.id,
        purpose: 'infra.check',
        requestedScopes: ['infra.status'],
        resultPayload: { healthy: true },
        idempotencyKey: 'release-after-reroute',
      });
      expect(released.result.routeVersion).toBe(4);
      expect(released.result.status).toBe('RELEASED');

      // Recomputing after RELEASED fails INVALID_STATE_TRANSITION.
      await expectOpcErrorCode(
        recomputeOrgRoute(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgRouteId: released.result.orgRouteId,
          idempotencyKey: 'recompute-after-release',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Even after transitioning VERIFYING -> ACTIVE and starting a new route chain (v5, ROUTED),
      // the prior already-RELEASED v4 route MUST NOT be re-releasable!
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: readyRes.result.version + 2,
        idempotencyKey: 'task-reroute-reactivate',
      });
      const routeV5 = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        sourceOrgId: media.id,
        returnToOrgId: media.id,
        returnToPrincipalId: seeded.founderPrincipalId,
        serviceContractId: contract.result.serviceContractId,
        purpose: 'infra.followup',
        idempotencyKey: 'route-reroute-v5',
      });
      expect(routeV5.result.routeVersion).toBe(5);
      expect(routeV5.result.status).toBe('ROUTED');

      await expectOpcErrorCode(
        releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgRouteId: released.result.orgRouteId,
          returnToOrgId: media.id,
          purpose: 'infra.check',
          requestedScopes: ['infra.status'],
          resultPayload: { replayAttack: true },
          idempotencyKey: 'release-already-released-after-v5',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Unresolvable target service reaches root without resolution -> moves task to BLOCKED + emits org.route.blocked.
      const unknownTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: media.id,
        title: 'Task requesting unknown capability',
        steps: [{ stepKey: 's1', title: 'S1' }],
        idempotencyKey: 'task-unknown-cap',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: unknownTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: unknownTask.result.version,
        idempotencyKey: 'task-unknown-ready',
      });

      const blockedRoute = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: unknownTask.result.taskId,
        sourceOrgId: media.id,
        returnToOrgId: media.id,
        returnToPrincipalId: seeded.founderPrincipalId,
        capabilityRef: 'nonexistent.quantum.compiler',
        purpose: 'unknown.work',
        idempotencyKey: 'route-unresolvable',
      });
      expect(blockedRoute.result.status).toBe('BLOCKED');
      expect(blockedRoute.result.taskStatus).toBe('BLOCKED');
      expect(blockedRoute.result.targetOrgId).toBeNull();
      expect(blockedRoute.result.lcaOrgId).toBeNull();
      expect(blockedRoute.result.messageId).toBeNull();
      expect(blockedRoute.result.reason).toContain('nonexistent.quantum.compiler');

      const blockedOutbox = await pool.query<{
        readonly event_type: string;
        readonly payload_json: {
          readonly returnToOrgId: string;
          readonly returnToPrincipalId: string;
          readonly reason: string;
        };
      }>(
        `SELECT event_type, payload_json FROM opc.outbox_event
         WHERE company_id = $1 AND aggregate_id = $2 AND event_type = 'org.route.blocked'`,
        [seeded.companyId, blockedRoute.result.orgRouteId],
      );
      expect(blockedOutbox.rows).toHaveLength(1);
      expect(blockedOutbox.rows[0]?.payload_json.returnToOrgId).toBe(media.id);
      expect(blockedOutbox.rows[0]?.payload_json.returnToPrincipalId).toBe(seeded.founderPrincipalId);
      expect(blockedOutbox.rows[0]?.payload_json.reason).toContain('nonexistent.quantum.compiler');

      // Recompute/release on BLOCKED route fails INVALID_STATE_TRANSITION.
      await expectOpcErrorCode(
        recomputeOrgRoute(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgRouteId: blockedRoute.result.orgRouteId,
          idempotencyKey: 'recompute-blocked',
        }),
        'INVALID_STATE_TRANSITION',
      );
    });
  });

  it('enforces Goal/Plan SoD, dual-connection activatePlanRevision CAS race, PROD-04 in-flight guards (lease/wait/UNKNOWN), and preserves envelope budget', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'GoalPlan Corp',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-gp',
      });
      const bus = new CommandBus(pool);

      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'GoalPlan Foreign Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-gp-foreign',
      });
      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-gp',
      });
      const { engineering } = bp.result.orgs;

      const proposer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'gp-proposer',
        kind: 'human',
        name: 'Planner',
        orgId: engineering.id,
        permissions: ['org.request.route', 'task.create', 'task.transition', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'gp-reviewer',
        kind: 'human',
        name: 'Reviewer-Validator',
        orgId: engineering.id,
        permissions: [
          'org.request.route',
          'action.approve',
          'action.reconcile',
          'step.verify',
          'view.query',
        ],
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'gp-worker',
        kind: 'agent',
        name: 'Exec-Worker',
        orgId: engineering.id,
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'view.query',
        ],
      });

      const envRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'gp-env',
        accountId: seeded.budgetAccountId,
        orgId: engineering.id,
        ownerPrincipalId: seeded.founderPrincipalId,
        label: 'Task Envelope',
        capMicroUsd: microUsd(5_000_000n),
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        orgId: engineering.id,
        envelopeId: envRes.result.envelopeId,
        title: 'Plan revisioning task',
        steps: [
          { stepKey: 's1', title: 'Step 1' },
          { stepKey: 's2', title: 'Step 2' },
        ],
        idempotencyKey: 'gp-task',
      });
      const targetTaskId = taskRes.result.taskId;
      const step1Id = taskRes.result.steps[0]!.stepId;
      const step2Id = taskRes.result.steps[1]!.stepId;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        targetStatus: 'READY',
        expectedVersion: taskRes.result.version,
        idempotencyKey: 'gp-task-ready',
      });

      // Goal v1: propose -> self-review fails SoD -> independent reviewer approves.
      const goal1 = await proposeGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        title: 'Goal v1',
        spec: { target: 'latency < 50ms' },
        idempotencyKey: 'gp-goal-1',
      });
      expect(goal1.result.versionNum).toBe(1);
      expect(goal1.result.status).toBe('DRAFT');

      await expectOpcErrorCode(
        reviewGoal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          goalVersionId: goal1.result.goalVersionId,
          decision: 'APPROVE',
          expectedVersion: goal1.result.version,
          idempotencyKey: 'gp-goal-1-self-review',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      const goal1Approved = await reviewGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        goalVersionId: goal1.result.goalVersionId,
        decision: 'APPROVE',
        expectedVersion: goal1.result.version,
        notes: 'Goal v1 approved',
        idempotencyKey: 'gp-goal-1-approve',
      });
      expect(goal1Approved.result.status).toBe('APPROVED');

      // Goal v2 two-step review (DRAFT -> REVIEWING -> APPROVED) supersedes Goal v1.
      const goal2 = await proposeGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        title: 'Goal v2',
        spec: { target: 'latency < 20ms' },
        idempotencyKey: 'gp-goal-2',
      });
      const goal2Reviewing = await reviewGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        goalVersionId: goal2.result.goalVersionId,
        decision: 'REVIEWING',
        expectedVersion: goal2.result.version,
        idempotencyKey: 'gp-goal-2-reviewing',
      });
      expect(goal2Reviewing.result.status).toBe('REVIEWING');

      const goal2Approved = await reviewGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        goalVersionId: goal2.result.goalVersionId,
        decision: 'APPROVE',
        expectedVersion: goal2Reviewing.result.version,
        idempotencyKey: 'gp-goal-2-approve',
      });
      expect(goal2Approved.result.status).toBe('APPROVED');

      // Goal v3 rejected stays REJECTED and does not supersede Goal v2.
      const goal3 = await proposeGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        title: 'Goal v3 rejected',
        idempotencyKey: 'gp-goal-3',
      });
      const goal3Rejected = await reviewGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        goalVersionId: goal3.result.goalVersionId,
        decision: 'REJECT',
        expectedVersion: goal3.result.version,
        notes: 'Out of scope',
        idempotencyKey: 'gp-goal-3-reject',
      });
      expect(goal3Rejected.result.status).toBe('REJECTED');

      const goals = await listGoalVersions(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: targetTaskId,
      });
      expect(goals.result.map((g) => [g.versionNum, g.status])).toEqual([
        [1, 'SUPERSEDED'],
        [2, 'APPROVED'],
        [3, 'REJECTED'],
      ]);

      // Plan v1: propose -> self-validate fails SoD -> independent validator validates -> activate.
      const plan1 = await proposePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        goalVersionId: goal2Approved.result.goalVersionId,
        steps: [{ stepKey: 's1' }, { stepKey: 's2' }],
        idempotencyKey: 'gp-plan-1',
      });
      expect(plan1.result.versionNum).toBe(1);
      expect(plan1.result.status).toBe('DRAFT');

      // Cross-tenant goal/plan operations rejected with NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        activatePlanRevision(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          planVersionId: plan1.result.planVersionId,
          expectedTaskVersion: 1,
          expectedPlanVersion: 1,
          idempotencyKey: 'gp-cross-tenant-act',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        listPlanVersions(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          taskId: targetTaskId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Cannot activate unvalidated DRAFT plan.
      await expectOpcErrorCode(
        activatePlanRevision(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: plan1.result.planVersionId,
          expectedTaskVersion: 2,
          expectedPlanVersion: plan1.result.version,
          idempotencyKey: 'gp-plan-1-unvalidated',
        }),
        'INVALID_STATE_TRANSITION',
      );

      await expectOpcErrorCode(
        validatePlan(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          planVersionId: plan1.result.planVersionId,
          decision: 'VALIDATE',
          expectedVersion: plan1.result.version,
          idempotencyKey: 'gp-plan-1-self-val',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      const plan1Validated = await validatePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: plan1.result.planVersionId,
        decision: 'VALIDATE',
        expectedVersion: plan1.result.version,
        notes: 'Valid plan v1',
        idempotencyKey: 'gp-plan-1-val',
      });
      expect(plan1Validated.result.status).toBe('VALIDATED');

      // Reserve some budget before activation to prove envelope budget is NEVER touched by plan activations.
      await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
        taskId: targetTaskId,
        amountMicroUsd: microUsd(250_000n),
        idempotencyKey: 'gp-reserve-1',
      });
      const envBeforeRes = await pool.query<{
        readonly cap: string;
        readonly free: string;
        readonly held: string;
        readonly risk: string;
        readonly actual: string;
        readonly version: string;
      }>(
        'SELECT cap::text, free::text, held::text, risk::text, actual::text, version::text FROM opc.envelope WHERE id = $1',
        [envRes.result.envelopeId],
      );

      const plan1Activated = await activatePlanRevision(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: plan1Validated.result.planVersionId,
        expectedTaskVersion: 2,
        expectedPlanVersion: plan1Validated.result.version,
        idempotencyKey: 'gp-plan-1-act',
      });
      expect(plan1Activated.result.status).toBe('ACTIVE');
      expect(plan1Activated.result.taskPlanVersion).toBe(1);
      expect(plan1Activated.result.taskVersion).toBe(3);

      // Prepare Plan v2 (VALIDATED) to test PROD-04 in-flight execution guards!
      const plan2 = await proposePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        goalVersionId: goal2Approved.result.goalVersionId,
        steps: [{ stepKey: 's1' }, { stepKey: 's2' }, { stepKey: 's3' }],
        idempotencyKey: 'gp-plan-2',
      });
      const plan2Validated = await validatePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: plan2.result.planVersionId,
        decision: 'VALIDATE',
        expectedVersion: plan2.result.version,
        idempotencyKey: 'gp-plan-2-val',
      });

      // Guard 1: Active lease blocks activatePlanRevision with RESOURCE_BUSY!
      const claim1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step1Id,
        idempotencyKey: 'gp-claim-s1',
      });
      // claimStep moved task READY -> ACTIVE (task.version = 4).
      await expectOpcErrorCode(
        activatePlanRevision(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: plan2Validated.result.planVersionId,
          expectedTaskVersion: 4,
          expectedPlanVersion: plan2Validated.result.version,
          idempotencyKey: 'gp-plan-2-act-busy-lease',
        }),
        'RESOURCE_BUSY',
      );

      // Guard 2: Pending wait (register_wait releases lease but leaves PENDING wait_registration) blocks with RESOURCE_BUSY!
      await submitStepOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step1Id,
        runId: claim1.result.runId,
        leaseId: claim1.result.leaseId,
        fencingEpoch: claim1.result.fencingEpoch,
        kind: 'register_wait',
        anchorId: claim1.result.anchorId,
        anchorSequence: claim1.result.anchorSequence,
        waitKind: 'TIMER',
        deadlineMs: 1,
        idempotencyKey: 'gp-wait-s1',
      });

      await expectOpcErrorCode(
        activatePlanRevision(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: plan2Validated.result.planVersionId,
          expectedTaskVersion: 4,
          expectedPlanVersion: plan2Validated.result.version,
          idempotencyKey: 'gp-plan-2-act-busy-wait',
        }),
        'RESOURCE_BUSY',
      );

      // Expire wait so step1 is READY_TO_RESUME, then claim again and create an UNKNOWN dispatch attempt!
      await new Promise((r) => setTimeout(r, 20));
      await wakeDueWaits(pool, seeded.companyId);
      const claim1b = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step1Id,
        idempotencyKey: 'gp-claim-s1b',
      });
      const prepared = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        taskId: targetTaskId,
        stepId: step1Id,
        runId: claim1b.result.runId,
        capabilityRef: 'ext.webhook',
        businessKey: 'gp-action-1',
        params: { url: 'https://example.invalid/hook' },
        requiresApproval: true,
        idempotencyKey: 'gp-prep-1',
      });
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        actionIntentId: prepared.result.actionIntentId,
        expectedParamsHash: prepared.result.paramsHash,
        idempotencyKey: 'gp-app-1',
      });
      const committed = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        actionIntentId: prepared.result.actionIntentId,
        leaseId: claim1b.result.leaseId,
        fencingEpoch: claim1b.result.fencingEpoch,
        idempotencyKey: 'gp-commit-1',
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claim1b.result.leaseId,
        fencingEpoch: claim1b.result.fencingEpoch,
        idempotencyKey: 'gp-handoff-1',
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claim1b.result.leaseId,
        fencingEpoch: claim1b.result.fencingEpoch,
        outcome: 'UNKNOWN',
        idempotencyKey: 'gp-unknown-1',
      });
      // Release lease on step1 by submitting result (note step2 is still READY so task stays ACTIVE).
      await submitStepOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step1Id,
        runId: claim1b.result.runId,
        leaseId: claim1b.result.leaseId,
        fencingEpoch: claim1b.result.fencingEpoch,
        kind: 'submit_result',
        output: { note: 'unknown attempt pending reconciliation' },
        idempotencyKey: 'gp-submit-s1b',
      });

      // Guard 3: Zero active leases and zero pending waits, ONLY an UNKNOWN dispatch_attempt -> STILL RESOURCE_BUSY!
      await expectOpcErrorCode(
        activatePlanRevision(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: plan2Validated.result.planVersionId,
          expectedTaskVersion: 4,
          expectedPlanVersion: plan2Validated.result.version,
          idempotencyKey: 'gp-plan-2-act-busy-unknown',
        }),
        'RESOURCE_BUSY',
      );

      // Reconcile the UNKNOWN attempt -> now ALL 3 in-flight guards are clear!
      await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        dispatchAttemptId: committed.result.dispatchAttemptId,
        resolvedAttemptStatus: 'EFFECT_CONFIRMED',
        resolvedIntentStatus: 'SUCCEEDED',
        evidenceRef: 'evidence://webhook-confirmed',
        idempotencyKey: 'gp-reconcile-1',
      });

      // Now activatePlanRevision(planV2) succeeds and supersedes planV1!
      const plan2Activated = await activatePlanRevision(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: plan2Validated.result.planVersionId,
        expectedTaskVersion: 4,
        expectedPlanVersion: plan2Validated.result.version,
        idempotencyKey: 'gp-plan-2-act-ok',
      });
      expect(plan2Activated.result.status).toBe('ACTIVE');
      expect(plan2Activated.result.taskPlanVersion).toBe(2);
      expect(plan2Activated.result.taskVersion).toBe(5);
      expect(plan2Activated.result.supersededPlanVersionId).toBe(plan1.result.planVersionId);

      // Dual-connection concurrent activatePlanRevision CAS race: propose & validate planV3a and planV3b.
      const plan3a = await proposePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        goalVersionId: goal2Approved.result.goalVersionId,
        steps: [{ stepKey: 's1' }, { stepKey: 's2' }, { stepKey: 's3a' }],
        idempotencyKey: 'gp-plan-3a',
      });
      const plan3aVal = await validatePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: plan3a.result.planVersionId,
        decision: 'VALIDATE',
        expectedVersion: plan3a.result.version,
        idempotencyKey: 'gp-plan-3a-val',
      });
      const plan3b = await proposePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        goalVersionId: goal2Approved.result.goalVersionId,
        steps: [{ stepKey: 's1' }, { stepKey: 's2' }, { stepKey: 's3b' }],
        idempotencyKey: 'gp-plan-3b',
      });
      const plan3bVal = await validatePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: plan3b.result.planVersionId,
        decision: 'VALIDATE',
        expectedVersion: plan3b.result.version,
        idempotencyKey: 'gp-plan-3b-val',
      });

      const poolOpts = pool.options;
      const connStr =
        poolOpts.connectionString ??
        `postgresql://${poolOpts.user ?? 'opc'}:${String(poolOpts.password ?? 'opc_dev_only')}@${poolOpts.host ?? '127.0.0.1'}:${String(poolOpts.port ?? 54329)}/${poolOpts.database ?? 'postgres'}`;
      const poolA = createPgPool(connStr);
      const poolB = createPgPool(connStr);

      try {
        const busA = new CommandBus(poolA);
        const busB = new CommandBus(poolB);

        const race = await Promise.allSettled([
          activatePlanRevision(busA, {
            companyId: seeded.companyId,
            actorPrincipalId: reviewer.result.principalId,
            planVersionId: plan3aVal.result.planVersionId,
            expectedTaskVersion: 5,
            expectedPlanVersion: plan3aVal.result.version,
            idempotencyKey: 'gp-race-3a',
          }),
          activatePlanRevision(busB, {
            companyId: seeded.companyId,
            actorPrincipalId: reviewer.result.principalId,
            planVersionId: plan3bVal.result.planVersionId,
            expectedTaskVersion: 5,
            expectedPlanVersion: plan3bVal.result.version,
            idempotencyKey: 'gp-race-3b',
          }),
        ]);

        const winners = race.filter((r) => r.status === 'fulfilled');
        const losers = race.filter((r) => r.status === 'rejected');
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        const loserErr = (losers[0] as PromiseRejectedResult).reason;
        expect(loserErr).toBeInstanceOf(OpcError);
        expect((loserErr as OpcError).code).toBe('CONFLICT_CAS');
      } finally {
        await poolA.end();
        await poolB.end();
      }

      // Strictly 1 ACTIVE plan on the task.
      const plansAfter = await listPlanVersions(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: targetTaskId,
      });
      const activePlans = plansAfter.result.filter((p) => p.status === 'ACTIVE');
      expect(activePlans).toHaveLength(1);

      // Envelope cap & balances NEVER reset or mutated by plan activations!
      const envAfterRes = await pool.query<{
        readonly cap: string;
        readonly free: string;
        readonly held: string;
        readonly risk: string;
        readonly actual: string;
        readonly version: string;
      }>(
        'SELECT cap::text, free::text, held::text, risk::text, actual::text, version::text FROM opc.envelope WHERE id = $1',
        [envRes.result.envelopeId],
      );
      expect(envAfterRes.rows[0]).toEqual(envBeforeRes.rows[0]);

      // Plans linked to DRAFT, REVIEWING, REJECTED, or SUPERSEDED goals MUST fail activation until linked goal is APPROVED.
      const goal4 = await proposeGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        title: 'Goal v4 pending approval',
        idempotencyKey: 'gp-goal-4',
      });
      const planOnDraftGoal = await proposePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        goalVersionId: goal4.result.goalVersionId,
        steps: [{ stepKey: 's1' }, { stepKey: 's2' }],
        idempotencyKey: 'gp-plan-draft-goal',
      });
      const planOnDraftGoalVal = await validatePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: planOnDraftGoal.result.planVersionId,
        decision: 'VALIDATE',
        expectedVersion: planOnDraftGoal.result.version,
        idempotencyKey: 'gp-plan-draft-goal-val',
      });

      await expectOpcErrorCode(
        activatePlanRevision(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: planOnDraftGoalVal.result.planVersionId,
          expectedTaskVersion: 6,
          expectedPlanVersion: planOnDraftGoalVal.result.version,
          idempotencyKey: 'gp-act-goal-draft',
        }),
        'INVALID_STATE_TRANSITION',
      );

      const goal4Reviewing = await reviewGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        goalVersionId: goal4.result.goalVersionId,
        decision: 'REVIEWING',
        expectedVersion: goal4.result.version,
        idempotencyKey: 'gp-goal-4-reviewing',
      });
      await expectOpcErrorCode(
        activatePlanRevision(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: planOnDraftGoalVal.result.planVersionId,
          expectedTaskVersion: 6,
          expectedPlanVersion: planOnDraftGoalVal.result.version,
          idempotencyKey: 'gp-act-goal-reviewing',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Plan proposed & validated before its linked goal is REJECTED MUST fail activation.
      const goal5 = await proposeGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        title: 'Goal v5 soon rejected',
        idempotencyKey: 'gp-goal-5',
      });
      const planOnRejectedGoal = await proposePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        goalVersionId: goal5.result.goalVersionId,
        steps: [{ stepKey: 's1' }],
        idempotencyKey: 'gp-plan-rejected-goal',
      });
      const planOnRejectedGoalVal = await validatePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: planOnRejectedGoal.result.planVersionId,
        decision: 'VALIDATE',
        expectedVersion: planOnRejectedGoal.result.version,
        idempotencyKey: 'gp-plan-rejected-goal-val',
      });
      await reviewGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        goalVersionId: goal5.result.goalVersionId,
        decision: 'REJECT',
        expectedVersion: goal5.result.version,
        idempotencyKey: 'gp-goal-5-reject',
      });
      await expectOpcErrorCode(
        activatePlanRevision(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: planOnRejectedGoalVal.result.planVersionId,
          expectedTaskVersion: 6,
          expectedPlanVersion: planOnRejectedGoalVal.result.version,
          idempotencyKey: 'gp-act-goal-rejected',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Plan validated while goal2 was APPROVED MUST fail activation once goal4 approval supersedes goal2.
      const planOnSupersededGoal = await proposePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: targetTaskId,
        goalVersionId: goal2Approved.result.goalVersionId,
        steps: [{ stepKey: 's1' }, { stepKey: 's2' }],
        idempotencyKey: 'gp-plan-superseded-goal',
      });
      const planOnSupersededGoalVal = await validatePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: planOnSupersededGoal.result.planVersionId,
        decision: 'VALIDATE',
        expectedVersion: planOnSupersededGoal.result.version,
        idempotencyKey: 'gp-plan-superseded-goal-val',
      });
      const goal4Approved = await reviewGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        goalVersionId: goal4.result.goalVersionId,
        decision: 'APPROVE',
        expectedVersion: goal4Reviewing.result.version,
        idempotencyKey: 'gp-goal-4-approve',
      });
      expect(goal4Approved.result.supersededGoalVersionId).toBe(goal2Approved.result.goalVersionId);

      await expectOpcErrorCode(
        activatePlanRevision(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: planOnSupersededGoalVal.result.planVersionId,
          expectedTaskVersion: 6,
          expectedPlanVersion: planOnSupersededGoalVal.result.version,
          idempotencyKey: 'gp-act-goal-superseded',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Once goal4 IS APPROVED, planOnDraftGoal activates cleanly!
      const planOnApprovedGoal4 = await activatePlanRevision(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        planVersionId: planOnDraftGoalVal.result.planVersionId,
        expectedTaskVersion: 6,
        expectedPlanVersion: planOnDraftGoalVal.result.version,
        idempotencyKey: 'gp-act-goal-approved',
      });
      expect(planOnApprovedGoal4.result.status).toBe('ACTIVE');
      expect(planOnApprovedGoal4.result.taskVersion).toBe(7);

      // Unused variable check for step2Id.
      expect(step2Id).toBeTruthy();
      expect(orgRouteId(randomUUID())).toBeTruthy();
      expect(taskId(targetTaskId)).toBe(targetTaskId);
      // Unused type imports check.
      const _typeRefs: [CompanyId, OrgId, PrincipalId, ServiceContractId, TaskId] | null = null;
      expect(_typeRefs).toBeNull();
    });
  });

  it('rejects capabilityRef+targetOrgId contract mismatch, contract-less dataReturnScope widening, and reviewGoal/validatePlan on terminal tasks', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Contract & Terminal Guard Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-guard-1',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-guard-1',
      });
      const { media, engineering } = bp.result.orgs;

      const proposer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'guard-proposer',
        kind: 'human',
        name: 'Guard-Proposer',
        orgId: media.id,
        permissions: ['org.request.route', 'task.create', 'task.transition', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'guard-reviewer',
        kind: 'human',
        name: 'Guard-Reviewer',
        orgId: engineering.id,
        permissions: ['org.request.route', 'view.query'],
      });

      const deprecatedContract = await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engineering.id,
        capabilityRef: 'eng.legacy_cap',
        version: 1,
        inputSchema: {},
        outputSchema: {},
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['summary'],
        costModel: { fixedMicroUsd: 100 },
        maintenanceOwnerId: seeded.t0WorkerPrincipalId,
        idempotencyKey: 'guard-sc-legacy',
      });
      await pool.query(
        `UPDATE opc.service_contract SET status = 'DEPRECATED', updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, deprecatedContract.result.serviceContractId],
      );

      const routeTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        orgId: media.id,
        title: 'Contract guard task',
        steps: [{ stepKey: 's1', title: 'S1' }],
        idempotencyKey: 'guard-task-1',
      });
      const routeTaskReady = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: routeTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: routeTask.result.version,
        idempotencyKey: 'guard-task-1-ready',
      });

      // Missing capabilityRef + explicit targetOrgId -> NOT_FOUND_OR_FORBIDDEN (never silently bypassed).
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          taskId: routeTask.result.taskId,
          sourceOrgId: media.id,
          targetOrgId: engineering.id,
          capabilityRef: 'eng.does_not_exist',
          purpose: 'missing.cap',
          idempotencyKey: 'guard-missing-cap-target',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Only non-ACTIVE capabilityRef + explicit targetOrgId -> INVALID_STATE_TRANSITION.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          taskId: routeTask.result.taskId,
          sourceOrgId: media.id,
          targetOrgId: engineering.id,
          capabilityRef: 'eng.legacy_cap',
          purpose: 'deprecated.cap',
          idempotencyKey: 'guard-deprecated-cap-target',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Contract-less targetOrgId route with non-empty dataReturnScope -> FORBIDDEN.
      await expectOpcErrorCode(
        routeOrgRequest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          taskId: routeTask.result.taskId,
          sourceOrgId: media.id,
          targetOrgId: engineering.id,
          targetRecipientPrincipalId: reviewer.result.principalId,
          purpose: 'contractless.scope.attempt',
          dataReturnScope: ['finance.secret'],
          idempotencyKey: 'guard-contractless-scope-deny',
        }),
        'FORBIDDEN',
      );

      // Contract-less targetOrgId route without dataReturnScope -> allowed with empty dataReturnScope [].
      const contractlessOk = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: routeTask.result.taskId,
        sourceOrgId: media.id,
        targetOrgId: engineering.id,
        targetRecipientPrincipalId: reviewer.result.principalId,
        purpose: 'contractless.empty.scope',
        idempotencyKey: 'guard-contractless-ok',
      });
      expect(contractlessOk.result.status).toBe('ROUTED');
      expect(contractlessOk.result.targetOrgId).toBe(engineering.id);
      expect(contractlessOk.result.serviceContractId).toBeNull();
      expect(contractlessOk.result.dataReturnScope).toEqual([]);

      // Terminal/cancelling task guard on reviewGoal & validatePlan:
      const gpTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        orgId: media.id,
        title: 'Terminal goal/plan guard task',
        steps: [{ stepKey: 's1', title: 'S1' }],
        idempotencyKey: 'guard-gp-task',
      });
      const gpTaskReady = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: gpTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: gpTask.result.version,
        idempotencyKey: 'guard-gp-task-ready',
      });
      const draftGoal = await proposeGoal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: gpTask.result.taskId,
        title: 'Goal before cancel',
        idempotencyKey: 'guard-draft-goal',
      });
      const draftPlan = await proposePlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: gpTask.result.taskId,
        goalVersionId: draftGoal.result.goalVersionId,
        steps: [{ stepKey: 's1' }],
        idempotencyKey: 'guard-draft-plan',
      });

      const cancellingTask = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: gpTask.result.taskId,
        targetStatus: 'CANCELLING',
        expectedVersion: gpTaskReady.result.version,
        idempotencyKey: 'guard-gp-task-cancelling',
      });

      await expectOpcErrorCode(
        reviewGoal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          goalVersionId: draftGoal.result.goalVersionId,
          decision: 'APPROVE',
          expectedVersion: draftGoal.result.version,
          idempotencyKey: 'guard-review-cancelling',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        validatePlan(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: draftPlan.result.planVersionId,
          decision: 'VALIDATE',
          expectedVersion: draftPlan.result.version,
          idempotencyKey: 'guard-validate-cancelling',
        }),
        'INVALID_STATE_TRANSITION',
      );

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        taskId: gpTask.result.taskId,
        targetStatus: 'CANCELLED',
        expectedVersion: cancellingTask.result.version,
        idempotencyKey: 'guard-gp-task-cancelled',
      });
      await expectOpcErrorCode(
        reviewGoal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          goalVersionId: draftGoal.result.goalVersionId,
          decision: 'APPROVE',
          expectedVersion: draftGoal.result.version,
          idempotencyKey: 'guard-review-cancelled',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        validatePlan(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          planVersionId: draftPlan.result.planVersionId,
          decision: 'VALIDATE',
          expectedVersion: draftPlan.result.version,
          idempotencyKey: 'guard-validate-cancelled',
        }),
        'INVALID_STATE_TRANSITION',
      );
      expect(routeTaskReady.result.status).toBe('READY');
    });
  });
});
