import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  LocalArtifactStore,
  ManagedMcpGateway,
  type ModelGatewayPort,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  claimStep,
  commitAction,
  createPgPool,
  createPrincipal,
  getLatestStepCheckpoint,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  reconcileFact,
  recordAttemptOutcome,
  registerArtifact,
  reserveBudget,
  resolveBearerToken,
  settleUsage,
  submitStepOutcome,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  AgentHarness,
  type ExecutionProfileCandidate,
  type KernelClaimStepInput,
  type KernelClaimStepResult,
  type KernelHeartbeatInput,
  type KernelHeartbeatResult,
  type KernelLoadCheckpointInput,
  type KernelMarkTicketHandoffInput,
  type KernelMarkTicketHandoffResult,
  type KernelPrepareActionInput,
  type KernelPrepareActionResult,
  type KernelRegisterArtifactInput,
  type KernelRegisterArtifactResult,
  type KernelRegisterWaitInput,
  type KernelRegisterWaitResult,
  type KernelReleaseOrObserveTicketInput,
  type KernelReleaseOrObserveTicketResult,
  type KernelRequestGatewaySlotInput,
  type KernelRequestGatewaySlotResult,
  type KernelSaveCheckpointInput,
  type KernelSaveCheckpointResult,
  type KernelStepCheckpointView,
  type KernelSubmitStepResultInput,
  type KernelSubmitStepResultOutput,
  type RuntimeKernelPort,
} from '../../packages/runtime/src/index.js';
import {
  OpcError,
  actionId as toActionId,
  canonicalizeJson,
  envelopeId as toEnvelopeId,
  microUsd,
  orgId as toOrgId,
  principalId as toPrincipalId,
  stepId as toStepId,
  taskId as toTaskId,
  type CompanyId,
  type OrgId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type PgPool = ReturnType<typeof createPgPool>;

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const T0_PROFILES: readonly ExecutionProfileCandidate[] = [
  {
    profileId: 't0-deterministic-mcp',
    supportedTiers: ['T0'],
    modelId: null,
    providerId: null,
    dataRegions: ['us-east-1'],
    capabilities: ['text.dedupe_lines'],
    maxSensitivity: 'restricted',
    qualityScore: 100,
    expectedLatencyMs: 10,
    expectedModelCostMicroUsd: microUsd(0n),
  },
];

interface SeededCliCompany {
  readonly companyId: CompanyId;
  readonly rootOrgId: OrgId;
  readonly founderPrincipalId: PrincipalId;
  readonly founderToken: string;
  readonly t0WorkerPrincipalId: PrincipalId;
  readonly t0WorkerToken: string;
  readonly budgetAccountId: string;
}

interface InstalledBlueprintResult {
  readonly companyId: CompanyId;
  readonly rootOrgId: OrgId;
  readonly strippedSecretKeysCount: number;
  readonly strippedSourceGrantsCount: number;
  readonly orgs: {
    readonly executive: { readonly id: OrgId; readonly depth: number };
    readonly media: { readonly id: OrgId; readonly depth: number };
    readonly engineering: { readonly id: OrgId; readonly depth: number };
    readonly hr: { readonly id: OrgId; readonly depth: number };
    readonly finance: { readonly id: OrgId; readonly depth: number };
    readonly audit: { readonly id: OrgId; readonly depth: number };
  };
}

async function bootstrapViaCli(
  pool: PgPool,
  params: {
    readonly name: string;
    readonly founderName: string;
    readonly capMicroUsd: string;
    readonly maxAgents: number;
    readonly idempotencyKey: string;
  },
): Promise<SeededCliCompany> {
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
      '5',
      '--max-queued',
      '10',
      '--max-wait-ms',
      '5000',
      '--idempotency-key',
      params.idempotencyKey,
    ],
    { pool },
  );
  expect(initRes.exitCode).toBe(0);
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

function createKernelRuntimePort(deps: {
  readonly bus: CommandBus;
  readonly defaultReconcilerPrincipalId: PrincipalId;
}): RuntimeKernelPort {
  return {
    async claimStep(input: KernelClaimStepInput): Promise<KernelClaimStepResult> {
      const execResult = await claimStep(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        stepId: input.stepId,
        idempotencyKey: input.idempotencyKey,
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
      });
      return execResult.result;
    },

    async loadLatestCheckpoint(
      input: KernelLoadCheckpointInput,
    ): Promise<KernelStepCheckpointView | null> {
      const execResult = await getLatestStepCheckpoint(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        stepId: input.stepId,
      });
      return execResult.result;
    },

    async saveCheckpoint(input: KernelSaveCheckpointInput): Promise<KernelSaveCheckpointResult> {
      const execResult = await submitStepOutcome(deps.bus, {
        kind: 'checkpoint',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        stepId: input.stepId,
        runId: input.runId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
        idempotencyKey: input.idempotencyKey,
        payload: input.payload,
        ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
      });
      if (execResult.result.kind !== 'checkpoint') {
        throw new Error(`Unexpected step outcome kind: ${execResult.result.kind}`);
      }
      return {
        checkpointId: execResult.result.checkpointId,
        seqNo: execResult.result.seqNo,
        artifactId: execResult.result.artifactId,
        createdAt: execResult.result.createdAt,
      };
    },

    async heartbeat(input: KernelHeartbeatInput): Promise<KernelHeartbeatResult> {
      const execResult = await submitStepOutcome(deps.bus, {
        kind: 'heartbeat',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        stepId: input.stepId,
        runId: input.runId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
        idempotencyKey: input.idempotencyKey,
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
      });
      if (execResult.result.kind !== 'heartbeat') {
        throw new Error(`Unexpected step outcome kind: ${execResult.result.kind}`);
      }
      return {
        expiresAt: execResult.result.expiresAt,
        lastHeartbeatAt: execResult.result.lastHeartbeatAt,
      };
    },

    async registerWait(_input: KernelRegisterWaitInput): Promise<KernelRegisterWaitResult> {
      throw new Error('registerWait is not expected in deterministic T0 harness path');
    },

    async submitStepResult(
      input: KernelSubmitStepResultInput,
    ): Promise<KernelSubmitStepResultOutput> {
      const execResult = await submitStepOutcome(deps.bus, {
        kind: 'submit_result',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        stepId: input.stepId,
        runId: input.runId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
        idempotencyKey: input.idempotencyKey,
        ...(input.output !== undefined ? { output: input.output } : {}),
        ...(input.artifactId !== undefined ? { artifactId: input.artifactId } : {}),
      });
      if (execResult.result.kind !== 'submit_result') {
        throw new Error(`Unexpected step outcome kind: ${execResult.result.kind}`);
      }
      return {
        stepResultId: execResult.result.stepResultId,
        verdict: execResult.result.verdict,
        stepStatus: execResult.result.stepStatus,
        taskStatus: execResult.result.taskStatus,
        artifactId: execResult.result.artifactId,
      };
    },

    async requestGatewaySlot(
      _input: KernelRequestGatewaySlotInput,
    ): Promise<KernelRequestGatewaySlotResult> {
      throw new Error('requestGatewaySlot is not expected in deterministic T0 harness path');
    },

    async markTicketHandoff(
      _input: KernelMarkTicketHandoffInput,
    ): Promise<KernelMarkTicketHandoffResult> {
      throw new Error('markTicketHandoff is not expected in deterministic T0 harness path');
    },

    async releaseOrObserveTicket(
      _input: KernelReleaseOrObserveTicketInput,
    ): Promise<KernelReleaseOrObserveTicketResult> {
      throw new Error('releaseOrObserveTicket is not expected in deterministic T0 harness path');
    },

    async prepareAction(input: KernelPrepareActionInput): Promise<KernelPrepareActionResult> {
      const params: Record<string, unknown> =
        input.targetRef !== undefined && input.params['targetRef'] === undefined
          ? { ...input.params, targetRef: input.targetRef }
          : input.params;
      const execResult = await prepareAction(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        taskId: input.taskId,
        stepId: input.stepId,
        runId: input.runId,
        capabilityRef: input.capabilityRef,
        businessKey: input.businessKey,
        params,
        ...(input.reservationId !== undefined ? { reservationId: input.reservationId } : {}),
        ...(input.estimatedCostMicroUsd !== undefined
          ? { estimatedCostMicroUsd: input.estimatedCostMicroUsd }
          : {}),
        ...(input.requiresApproval !== undefined
          ? { requiresApproval: input.requiresApproval }
          : {}),
      });
      return {
        actionIntentId: execResult.result.actionIntentId,
        status: execResult.result.status,
        paramsHash: execResult.result.paramsHash,
        requiresApproval: execResult.result.requiresApproval,
        approvalId: execResult.result.approvalId,
        approvalExpiresAt: execResult.result.approvalExpiresAt,
      };
    },

    async registerArtifact(input: KernelRegisterArtifactInput): Promise<KernelRegisterArtifactResult> {
      const execResult = await registerArtifact(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        taskId: input.taskId,
        ...(input.stepId !== undefined ? { stepId: input.stepId } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.leaseId !== undefined ? { leaseId: input.leaseId } : {}),
        ...(input.fencingEpoch !== undefined ? { fencingEpoch: input.fencingEpoch } : {}),
        logicalId: input.logicalId,
        contentHash: input.contentHash,
        storageRef: input.storageRef,
        byteLength: input.byteLength,
        ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {}),
      });
      return {
        artifactId: execResult.result.artifactId,
        version: execResult.result.version,
        contentHash: execResult.result.contentHash,
        storageRef: execResult.result.storageRef,
        byteLength: execResult.result.byteLength,
      };
    },
  };
}

describe('Phase 2 End-to-End Acceptance Suite (G17 & FT-10..12)', () => {
  const tempDirs: string[] = [];
  const cleanupCallbacks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cb of cleanupCallbacks.splice(0).reverse()) {
      await cb().catch(() => undefined);
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('Scenario 1: Blueprint Install + 3-Level LCA Routing + FT-10 Confused Deputy + Zero-Cost T0 AgentHarness + Verified Return', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-p2-e2e-s1-'));
      tempDirs.push(artifactDir);

      // 1. Bootstrap company via `opc init` and install 6-department blueprint via `opc org install-blueprint`
      const seeded = await bootstrapViaCli(pool, {
        name: 'Phase 2 Scenario 1 Corp',
        founderName: 'S1 Founder',
        capMicroUsd: '10000000',
        maxAgents: 5,
        idempotencyKey: 'p2-e2e-s1-init',
      });
      const bus = new CommandBus(pool);

      const bpCli = await runCli(
        ['org', 'install-blueprint', '--token', seeded.founderToken, '--idempotency-key', 's1-bp-cli'],
        { pool },
      );
      expect(bpCli.exitCode).toBe(0);
      const bpInstalled = JSON.parse(bpCli.stdout) as InstalledBlueprintResult;
      const { executive, media, engineering } = bpInstalled.orgs;

      const treeCli = await runCli(['org', 'tree', '--token', seeded.founderToken], { pool });
      expect(treeCli.exitCode).toBe(0);
      const treeJson = JSON.parse(treeCli.stdout) as { nodes: Array<{ name: string }> };
      expect(treeJson.nodes).toHaveLength(6);

      // Boot live Fastify server over loopback TCP
      const app = createOpcServer({ pool, bus });
      cleanupCallbacks.push(async () => {
        await app.close();
      });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

      // Verify HTTP blueprint install strips untrusted sourceSecrets & sourceGrants cleanly
      const grantsBeforeStrip = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      const stripRes = await httpJson<InstalledBlueprintResult>(
        `${baseUrl}/api/org/blueprint/install`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            sourceSecrets: { apiKey: 'sk-untrusted-never-store', token: 'secret-token' },
            sourceGrants: ['company.bootstrap', 'audit.read_all'],
            idempotencyKey: 's1-bp-http-strip',
          },
        },
      );
      expect(stripRes.status).toBe(200);
      expect(stripRes.json.strippedSecretKeysCount).toBe(2);
      expect(stripRes.json.strippedSourceGrantsCount).toBe(2);

      const grantsAfterStrip = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(grantsAfterStrip.rows[0]?.cnt).toBe(grantsBeforeStrip.rows[0]?.cnt);

      // 2. Create 3-level sub-departments via HTTP (`NewsDesk -> Media -> Executive -> Engineering -> Tooling`)
      const newsDeskRes = await httpJson<{ id: OrgId; depth: number }>(`${baseUrl}/api/org/nodes`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          parentOrgId: media.id,
          name: 'NewsDesk',
          mandate: 'Editorial desk requiring deterministic text cleanup',
          idempotencyKey: 's1-org-newsdesk',
        },
      });
      expect(newsDeskRes.status).toBe(201);
      expect(newsDeskRes.json.depth).toBe(2);
      const newsDeskOrgId = toOrgId(newsDeskRes.json.id);

      const toolingRes = await httpJson<{ id: OrgId; depth: number }>(`${baseUrl}/api/org/nodes`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          parentOrgId: engineering.id,
          name: 'Tooling',
          mandate: 'Engineering deterministic text tooling',
          idempotencyKey: 's1-org-tooling',
        },
      });
      expect(toolingRes.status).toBe(201);
      expect(toolingRes.json.depth).toBe(2);
      const toolingOrgId = toOrgId(toolingRes.json.id);

      // 3. Create Media Requester, Engineering Worker (service), Service Reconciler, and Media Verifier
      const mediaRequester = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: newsDeskOrgId,
        kind: 'human',
        name: 'Media-Requester',
        permissions: ['org.request.route', 'task.create', 'task.transition', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 's1-p-requester',
      });
      const mediaRequesterToken = mediaRequester.result.apiToken!;

      const engWorker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: toolingOrgId,
        kind: 'service',
        name: 'Engineering-Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'step.verify',
          'org.request.route',
          'finance.secret.read',
          'view.query',
        ],
        issueApiToken: true,
        idempotencyKey: 's1-p-eng-worker',
      });
      const engWorkerToken = engWorker.result.apiToken!;

      const reconciler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engineering.id,
        kind: 'service',
        name: 'S1-Service-Reconciler',
        permissions: ['action.reconcile', 'view.query'],
        idempotencyKey: 's1-p-reconciler',
      });

      const mediaVerifier = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: newsDeskOrgId,
        kind: 'human',
        name: 'Media-Verifier',
        permissions: ['step.verify', 'task.transition', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 's1-p-verifier',
      });
      const mediaVerifierToken = mediaVerifier.result.apiToken!;

      // 4. Register Engineering Service Contract via HTTP
      const svcRes = await httpJson<{ serviceContractId: string; status: string }>(
        `${baseUrl}/api/org/services`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            orgId: toolingOrgId,
            capabilityRef: 'text.dedupe_lines',
            version: 1,
            inputSchema: { type: 'object', required: ['text'] },
            outputSchema: { type: 'object', required: ['text', 'removedCount'] },
            requiredGrants: ['org.request.route'],
            dataReturnScope: ['public.news'],
            costModel: { baseMicroUsd: '0' },
            maintenanceOwnerId: engWorker.result.principalId,
            idempotencyKey: 's1-register-svc',
          },
        },
      );
      expect(svcRes.status).toBe(201);
      expect(svcRes.json.status).toBe('ACTIVE');

      // 5. Create Task (`alpha\nbeta\nalpha\n`) & transition DRAFT -> READY
      const taskCreateRes = await httpJson<{
        taskId: string;
        status: string;
        version: number;
        steps: Array<{ stepId: string }>;
      }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: mediaRequesterToken,
        body: {
          orgId: newsDeskOrgId,
          title: 'NewsDesk Deduplicate Lines',
          goal: 'Deduplicate news feed lines cleanly across 3-level org LCA route',
          idempotencyKey: 's1-create-task',
          steps: [
            {
              stepKey: 'dedupe',
              title: 'Run text.dedupe_lines',
              executionTier: 'T0',
              capabilityRef: 'text.dedupe_lines',
              input: { text: 'alpha\nbeta\nalpha\n' },
            },
          ],
        },
      });
      expect(taskCreateRes.status).toBe(201);
      const createdTaskId = toTaskId(taskCreateRes.json.taskId);
      const createdStepId = toStepId(taskCreateRes.json.steps[0]!.stepId);

      const readyRes = await httpJson<{ status: string; version: number }>(
        `${baseUrl}/api/tasks/${createdTaskId}/transition`,
        {
          method: 'POST',
          token: mediaRequesterToken,
          body: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 's1-task-ready',
          },
        },
      );
      expect(readyRes.status).toBe(200);
      expect(readyRes.json.status).toBe('READY');

      // 6. Media Requester routes 3-level cross-org request (`NewsDesk -> Media -> Executive (LCA) -> Engineering -> Tooling`)
      const routeRes = await httpJson<{
        orgRouteId: string;
        status: string;
        lcaOrgId: OrgId;
        hops: OrgId[];
        routeVersion: number;
        mailboxReceiptId: string;
        dataReturnScope: string[];
      }>(`${baseUrl}/api/org/route`, {
        method: 'POST',
        token: mediaRequesterToken,
        body: {
          taskId: createdTaskId,
          sourceOrgId: newsDeskOrgId,
          capabilityRef: 'text.dedupe_lines',
          purpose: 'dedupe_news_lines',
          returnToOrgId: newsDeskOrgId,
          returnToPrincipalId: mediaRequester.result.principalId,
          dataReturnScope: ['public.news'],
          idempotencyKey: 's1-route-3lvl',
        },
      });
      expect(routeRes.status).toBe(201);
      expect(routeRes.json.status).toBe('ROUTED');
      expect(routeRes.json.lcaOrgId).toBe(executive.id);
      expect(routeRes.json.routeVersion).toBe(1);
      expect(routeRes.json.hops).toEqual([
        newsDeskOrgId,
        media.id,
        executive.id,
        engineering.id,
        toolingOrgId,
      ]);

      // Recipient-only mailbox visibility & ACK != RESULT
      const requesterInboxRes = await httpJson<{ messages: unknown[] }>(`${baseUrl}/api/mailbox`, {
        method: 'GET',
        token: mediaRequesterToken,
      });
      expect(requesterInboxRes.status).toBe(200);
      expect(requesterInboxRes.json.messages).toHaveLength(0);

      const crossInboxRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/mailbox?recipientId=${engWorker.result.principalId}`,
        {
          method: 'GET',
          token: mediaRequesterToken,
        },
      );
      expect(crossInboxRes.status).toBe(404);
      expect(crossInboxRes.json.error.code).toBe('NOT_FOUND_OR_FORBIDDEN');

      const workerInboxRes = await httpJson<{
        messages: Array<{ receiptId: string; messageType: string; state: string }>;
      }>(`${baseUrl}/api/mailbox`, {
        method: 'GET',
        token: engWorkerToken,
      });
      expect(workerInboxRes.status).toBe(200);
      expect(workerInboxRes.json.messages).toHaveLength(1);
      expect(workerInboxRes.json.messages[0]).toMatchObject({
        receiptId: routeRes.json.mailboxReceiptId,
        messageType: 'REQUEST',
        state: 'PENDING',
      });

      const ackRes = await httpJson<{ state: string; version: number }>(
        `${baseUrl}/api/mailbox/${routeRes.json.mailboxReceiptId}/ack`,
        {
          method: 'POST',
          token: engWorkerToken,
          body: { idempotencyKey: 's1-mbox-ack' },
        },
      );
      expect(ackRes.status).toBe(200);
      expect(ackRes.json).toMatchObject({ state: 'ACKNOWLEDGED', version: 2 });

      const overviewAfterAck = await httpJson<{
        tasks: Array<{ taskId: string; status: string }>;
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: seeded.founderToken,
      });
      expect(overviewAfterAck.json.tasks.find((t) => t.taskId === createdTaskId)?.status).toBe(
        'READY',
      );

      // 7. Engineering Worker executes deterministic T0 step via AgentHarness (0 LLM calls, 0n model cost)
      let modelInvokeAttempts = 0;
      const failIfInvokedModelGateway: ModelGatewayPort = {
        describe() {
          return {
            providerId: 'forbidden-t0-spy',
            modelId: 'unused',
            supportsStreaming: false,
            supportsToolCalls: false,
            supportsJsonMode: false,
            maxContextTokens: 8192,
            maxOutputTokens: 1024,
          };
        },
        async *invokeStream() {
          modelInvokeAttempts += 1;
          throw new Error('ModelGatewayPort MUST NOT be invoked for T0 deterministic steps');
        },
      };

      const artifactStore = new LocalArtifactStore(artifactDir);
      const harness = new AgentHarness({
        kernel: createKernelRuntimePort({
          bus,
          defaultReconcilerPrincipalId: reconciler.result.principalId,
        }),
        modelGateway: failIfInvokedModelGateway,
        mcpGateway: new ManagedMcpGateway(),
        artifactStore,
      });

      const execResult = await harness.executeStep({
        companyId: seeded.companyId,
        actorPrincipalId: engWorker.result.principalId,
        reconcilerPrincipalId: reconciler.result.principalId,
        stepId: createdStepId,
        constitutionPolicy: 'Execute T0 deterministic capability strictly without model calls.',
        goalAcceptance: 'Deduplicate lines preserving order.',
        taskContract: 'Execute text.dedupe_lines.',
        profileCandidates: T0_PROFILES,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 80,
        remainingBudgetMicroUsd: microUsd(0n),
      });

      expect(modelInvokeAttempts).toBe(0);
      expect(execResult.status).toBe('SUBMITTED_FOR_VERIFICATION');
      if (execResult.status !== 'SUBMITTED_FOR_VERIFICATION') {
        throw new Error('Expected SUBMITTED_FOR_VERIFICATION');
      }
      expect(execResult.modelCalls).toBe(0);
      expect(execResult.totalModelCostMicroUsd).toBe(0n);
      expect(execResult.totalToolCostMicroUsd).toBe(0n);

      const verifiedBytes = await artifactStore.readVerified(
        execResult.storageRef,
        execResult.contentHash,
      );
      expect(Buffer.from(verifiedBytes).toString('utf8')).toBe(
        canonicalizeJson({ text: 'alpha\nbeta\n', removedCount: 1 }),
      );
      const computedSha = createHash('sha256').update(verifiedBytes).digest('hex');
      const artRow = await pool.query<{ readonly content_hash: string; readonly storage_ref: string }>(
        'SELECT content_hash, storage_ref FROM opc.artifact_version WHERE company_id = $1 AND id = $2',
        [seeded.companyId, execResult.artifactId],
      );
      expect(artRow.rows[0]).toEqual({
        content_hash: computedSha,
        storage_ref: execResult.storageRef,
      });

      const procRes = await httpJson<{ state: string }>(
        `${baseUrl}/api/mailbox/${routeRes.json.mailboxReceiptId}/process`,
        {
          method: 'POST',
          token: engWorkerToken,
          body: {
            decision: 'PROCESSED',
            resultRef: `artifact:${execResult.artifactId}`,
            idempotencyKey: 's1-mbox-proc',
          },
        },
      );
      expect(procRes.status).toBe(200);
      expect(procRes.json.state).toBe('PROCESSED');

      // 8. FT-10 Anti-Confused-Deputy Check: restricted scope ['finance.secret'] -> 403 FORBIDDEN + DENY audit_log
      const badReleaseRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/org/routes/${routeRes.json.orgRouteId}/release-result`,
        {
          method: 'POST',
          token: engWorkerToken,
          body: {
            returnToOrgId: newsDeskOrgId,
            purpose: 'dedupe_news_lines',
            requestedScopes: ['finance.secret'],
            resultPayload: { secret: 'exfiltrate' },
            idempotencyKey: 's1-release-confused-deputy',
          },
        },
      );
      expect(badReleaseRes.status).toBe(403);
      expect(badReleaseRes.json.error.code).toBe('FORBIDDEN');

      const denyAuditRes = await pool.query<{ readonly decision: string; readonly target_type: string }>(
        `SELECT decision, target_type
         FROM opc.audit_log
         WHERE company_id = $1
           AND decision = 'DENY'
           AND target_type = 'org_route_record'`,
        [seeded.companyId],
      );
      expect(denyAuditRes.rows).toHaveLength(1);

      const preReleaseResultInbox = await httpJson<{
        messages: Array<{ messageType: string; state: string }>;
      }>(`${baseUrl}/api/mailbox?messageType=RESULT`, {
        method: 'GET',
        token: mediaRequesterToken,
      });
      expect(preReleaseResultInbox.status).toBe(200);
      expect(preReleaseResultInbox.json.messages).toHaveLength(0);

      // 9. Engineering releases valid scoped ['public.news'] RESULT strictly to Media return_to (VERIFYING)
      const goodReleaseRes = await httpJson<{
        status: string;
        taskStatus: string;
        returnToOrgId: OrgId;
        returnToPrincipalId: PrincipalId;
        releasedScopes: string[];
      }>(`${baseUrl}/api/org/routes/${routeRes.json.orgRouteId}/release-result`, {
        method: 'POST',
        token: engWorkerToken,
        body: {
          returnToOrgId: newsDeskOrgId,
          purpose: 'dedupe_news_lines',
          requestedScopes: ['public.news'],
          resultPayload: {
            artifactId: execResult.artifactId,
            sha256: computedSha,
            text: 'alpha\nbeta\n',
          },
          idempotencyKey: 's1-release-valid',
        },
      });
      expect(goodReleaseRes.status).toBe(200);
      expect(goodReleaseRes.json).toMatchObject({
        status: 'RELEASED',
        taskStatus: 'VERIFYING',
        returnToOrgId: newsDeskOrgId,
        returnToPrincipalId: mediaRequester.result.principalId,
        releasedScopes: ['public.news'],
      });

      const requesterResultInbox = await httpJson<{
        messages: Array<{ messageType: string; state: string }>;
      }>(`${baseUrl}/api/mailbox?messageType=RESULT`, {
        method: 'GET',
        token: mediaRequesterToken,
      });
      expect(requesterResultInbox.status).toBe(200);
      expect(requesterResultInbox.json.messages).toHaveLength(1);
      expect(requesterResultInbox.json.messages[0]?.messageType).toBe('RESULT');

      // 10. Producer self-verify fails 403 SoD; independent Media Verifier passes; Task -> COMPLETED
      const selfVerifyRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/steps/${createdStepId}/verify`,
        {
          method: 'POST',
          token: engWorkerToken,
          body: {
            verdict: 'PASS',
            evidenceRef: `artifact:${execResult.artifactId}`,
            idempotencyKey: 's1-self-verify',
          },
        },
      );
      expect(selfVerifyRes.status).toBe(403);
      expect(selfVerifyRes.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');

      const passVerifyRes = await httpJson<{
        verdict: string;
        stepStatus: string;
        taskStatus: string;
      }>(`${baseUrl}/api/steps/${createdStepId}/verify`, {
        method: 'POST',
        token: mediaVerifierToken,
        body: {
          verdict: 'PASS',
          evidenceRef: `verified:${execResult.artifactId}:${computedSha}`,
          idempotencyKey: 's1-indep-verify',
        },
      });
      expect(passVerifyRes.status).toBe(200);
      expect(passVerifyRes.json).toMatchObject({
        verdict: 'PASS',
        stepStatus: 'SUCCEEDED',
        taskStatus: 'VERIFYING',
      });

      const preCompleteOverview = await httpJson<{
        tasks: Array<{ taskId: string; status: string; version: number }>;
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: mediaRequesterToken,
      });
      const taskRow = preCompleteOverview.json.tasks.find((t) => t.taskId === createdTaskId)!;
      expect(taskRow.status).toBe('VERIFYING');

      const completeRes = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${createdTaskId}/transition`,
        {
          method: 'POST',
          token: mediaRequesterToken,
          body: {
            targetStatus: 'COMPLETED',
            expectedVersion: taskRow.version,
            idempotencyKey: 's1-task-complete',
          },
        },
      );
      expect(completeRes.status).toBe(200);
      expect(completeRes.json.status).toBe('COMPLETED');
    });
  });

  it('Scenario 2: FT-11 Mid-Flight Reorg Reroute + Two-Party Responsibility Handoff + FT-12 Shared Consumer Detach', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapViaCli(pool, {
        name: 'Phase 2 Scenario 2 Corp',
        founderName: 'S2 Founder',
        capMicroUsd: '15000000',
        maxAgents: 6,
        idempotencyKey: 'p2-e2e-s2-init',
      });
      const bus = new CommandBus(pool);

      const app = createOpcServer({ pool, bus });
      cleanupCallbacks.push(async () => {
        await app.close();
      });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

      const bpRes = await httpJson<InstalledBlueprintResult>(
        `${baseUrl}/api/org/blueprint/install`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: { idempotencyKey: 's2-bp-install' },
        },
      );
      expect(bpRes.status).toBe(200);
      const { executive, media, engineering, finance } = bpRes.json.orgs;

      // 1. Create Tooling under Engineering
      const toolingRes = await httpJson<{ id: OrgId; version: number; depth: number }>(
        `${baseUrl}/api/org/nodes`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            parentOrgId: engineering.id,
            name: 'Tooling',
            mandate: 'Build and linting tooling',
            idempotencyKey: 's2-create-tooling',
          },
        },
      );
      expect(toolingRes.status).toBe(201);
      expect(toolingRes.json.depth).toBe(2);
      const toolingOrgId = toOrgId(toolingRes.json.id);

      const mediaOwner = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: media.id,
        kind: 'human',
        name: 'S2-Media-Owner',
        permissions: ['org.request.route', 'task.create', 'task.transition', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 's2-media-owner',
      });
      const mediaOwnerToken = mediaOwner.result.apiToken!;

      const engOwner = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: toolingOrgId,
        kind: 'human',
        name: 'S2-Eng-Owner',
        permissions: ['org.request.route', 'task.transition', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 's2-eng-owner',
      });
      const engOwnerToken = engOwner.result.apiToken!;

      const worker1 = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: media.id,
        kind: 'service',
        name: 'S2-Worker-1',
        permissions: ['step.claim', 'step.result.submit', 'view.query'],
        idempotencyKey: 's2-worker-1',
      });

      const worker2 = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: toolingOrgId,
        kind: 'service',
        name: 'S2-Worker-2',
        permissions: ['step.claim', 'step.result.submit', 'view.query'],
        idempotencyKey: 's2-worker-2',
      });

      const svcRes = await httpJson<{ serviceContractId: string }>(`${baseUrl}/api/org/services`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          orgId: toolingOrgId,
          capabilityRef: 'tooling.lint',
          version: 1,
          requiredGrants: ['org.request.route'],
          dataReturnScope: ['lint.summary'],
          maintenanceOwnerId: engOwner.result.principalId,
          idempotencyKey: 's2-svc-lint',
        },
      });
      expect(svcRes.status).toBe(201);

      // 2. Route request Media -> Tooling (route_version = 1)
      const routeTaskRes = await httpJson<{ taskId: string }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: mediaOwnerToken,
        body: {
          orgId: media.id,
          title: 'FT-11 Reorg Route Task',
          idempotencyKey: 's2-route-task',
          steps: [
            {
              stepKey: 'lint',
              title: 'Lint assets',
              executionTier: 'T0',
              capabilityRef: 'text.dedupe_lines',
              input: { text: 'sample\nsample' },
            },
          ],
        },
      });
      expect(routeTaskRes.status).toBe(201);
      const routeTaskId = toTaskId(routeTaskRes.json.taskId);

      const readyRouteTaskRes = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${routeTaskId}/transition`,
        {
          method: 'POST',
          token: mediaOwnerToken,
          body: { targetStatus: 'READY', expectedVersion: 1, idempotencyKey: 's2-route-task-ready' },
        },
      );
      expect(readyRouteTaskRes.status).toBe(200);
      const activeRouteTaskRes = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${routeTaskId}/transition`,
        {
          method: 'POST',
          token: mediaOwnerToken,
          body: { targetStatus: 'ACTIVE', expectedVersion: 2, idempotencyKey: 's2-route-task-active' },
        },
      );
      expect(activeRouteTaskRes.status).toBe(200);

      const routeV1Res = await httpJson<{
        orgRouteId: string;
        routeVersion: number;
        status: string;
        lcaOrgId: OrgId;
        hops: OrgId[];
        returnToOrgId: OrgId;
        returnToPrincipalId: PrincipalId;
        dataReturnScope: string[];
      }>(`${baseUrl}/api/org/route`, {
        method: 'POST',
        token: mediaOwnerToken,
        body: {
          taskId: routeTaskId,
          sourceOrgId: media.id,
          capabilityRef: 'tooling.lint',
          purpose: 'lint_release_bundle',
          returnToOrgId: media.id,
          returnToPrincipalId: mediaOwner.result.principalId,
          dataReturnScope: ['lint.summary'],
          idempotencyKey: 's2-route-v1',
        },
      });
      expect(routeV1Res.status).toBe(201);
      expect(routeV1Res.json).toMatchObject({
        routeVersion: 1,
        status: 'ROUTED',
        lcaOrgId: executive.id,
        hops: [media.id, executive.id, engineering.id, toolingOrgId],
      });

      // 3. Reparent Tooling mid-flight under Executive -> recompute appends immutable route_version = 2
      const reparentRes = await httpJson<{ id: OrgId; parentOrgId: OrgId; version: number; depth: number }>(
        `${baseUrl}/api/org/nodes/${toolingOrgId}/reparent`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            newParentOrgId: executive.id,
            expectedVersion: toolingRes.json.version,
            idempotencyKey: 's2-reparent-tooling',
          },
        },
      );
      expect(reparentRes.status).toBe(200);
      expect(reparentRes.json).toMatchObject({
        id: toolingOrgId,
        parentOrgId: executive.id,
        version: 2,
        depth: 1,
      });

      const routeV2Res = await httpJson<{
        orgRouteId: string;
        previousOrgRouteId: string;
        routeVersion: number;
        status: string;
        lcaOrgId: OrgId;
        hops: OrgId[];
        returnToOrgId: OrgId;
        returnToPrincipalId: PrincipalId;
        dataReturnScope: string[];
      }>(`${baseUrl}/api/org/routes/${routeV1Res.json.orgRouteId}/recompute`, {
        method: 'POST',
        token: seeded.founderToken,
        body: { idempotencyKey: 's2-recompute-v2' },
      });
      expect(routeV2Res.status).toBe(200);
      expect(routeV2Res.json).toMatchObject({
        previousOrgRouteId: routeV1Res.json.orgRouteId,
        routeVersion: 2,
        status: 'RECOMPUTED',
        lcaOrgId: executive.id,
        hops: [media.id, executive.id, toolingOrgId],
        returnToOrgId: media.id,
        returnToPrincipalId: mediaOwner.result.principalId,
        dataReturnScope: ['lint.summary'],
      });
      expect(routeV2Res.json.hops.length).toBeLessThan(routeV1Res.json.hops.length);

      const routesHistoryRes = await httpJson<{
        routes: Array<{ orgRouteId: string; routeVersion: number; status: string; hops: OrgId[] }>;
      }>(`${baseUrl}/api/org/routes?taskId=${routeTaskId}`, {
        method: 'GET',
        token: seeded.founderToken,
      });
      expect(routesHistoryRes.status).toBe(200);
      expect(routesHistoryRes.json.routes).toHaveLength(2);
      expect(routesHistoryRes.json.routes[0]).toMatchObject({
        orgRouteId: routeV1Res.json.orgRouteId,
        routeVersion: 1,
        status: 'ROUTED',
        hops: [media.id, executive.id, engineering.id, toolingOrgId],
      });
      expect(routesHistoryRes.json.routes[1]).toMatchObject({
        orgRouteId: routeV2Res.json.orgRouteId,
        routeVersion: 2,
        status: 'RECOMPUTED',
        hops: [media.id, executive.id, toolingOrgId],
      });

      // Stale route_version = 1 handle cannot be released (409 INVALID_STATE_TRANSITION)
      const staleReleaseRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/org/routes/${routeV1Res.json.orgRouteId}/release-result`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            returnToOrgId: media.id,
            purpose: 'lint_release_bundle',
            requestedScopes: ['lint.summary'],
            resultPayload: { stale: true },
            idempotencyKey: 's2-stale-release-v1',
          },
        },
      );
      expect(staleReleaseRes.status).toBe(409);
      expect(staleReleaseRes.json.error.code).toBe('INVALID_STATE_TRANSITION');

      // Recomputed route_version = 2 releases cleanly -> Task moves to VERIFYING
      const v2ReleaseRes = await httpJson<{
        status: string;
        taskStatus: string;
        returnToOrgId: OrgId;
        returnToPrincipalId: PrincipalId;
        releasedScopes: string[];
      }>(`${baseUrl}/api/org/routes/${routeV2Res.json.orgRouteId}/release-result`, {
        method: 'POST',
        token: engOwnerToken,
        body: {
          returnToOrgId: media.id,
          purpose: 'lint_release_bundle',
          requestedScopes: ['lint.summary'],
          resultPayload: { lintPassed: true, warnings: 0 },
          idempotencyKey: 's2-release-v2',
        },
      });
      expect(v2ReleaseRes.status).toBe(200);
      expect(v2ReleaseRes.json).toMatchObject({
        status: 'RELEASED',
        taskStatus: 'VERIFYING',
        returnToOrgId: media.id,
        returnToPrincipalId: mediaOwner.result.principalId,
        releasedScopes: ['lint.summary'],
      });

      // 4. Two-party handoff (`prepare -> accept -> commit`) with atomic lease revocation & FENCING_EPOCH_STALE
      const handoffTaskRes = await httpJson<{
        taskId: string;
        version: number;
        steps: Array<{ stepId: string }>;
      }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: mediaOwnerToken,
        body: {
          orgId: media.id,
          title: 'Two-Party Handoff Active Task',
          idempotencyKey: 's2-handoff-task',
          steps: [
            {
              stepKey: 'work',
              title: 'Execute handoff unit',
              executionTier: 'T0',
              capabilityRef: 'text.dedupe_lines',
              input: { text: 'sample\nsample' },
            },
          ],
        },
      });
      expect(handoffTaskRes.status).toBe(201);
      const handoffTaskId = toTaskId(handoffTaskRes.json.taskId);
      const handoffStepId = toStepId(handoffTaskRes.json.steps[0]!.stepId);

      const readyHandoffTask = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${handoffTaskId}/transition`,
        {
          method: 'POST',
          token: mediaOwnerToken,
          body: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 's2-handoff-ready',
          },
        },
      );
      expect(readyHandoffTask.status).toBe(200);

      const worker1Claim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker1.result.principalId,
        stepId: handoffStepId,
        leaseTtlMs: 60_000,
        idempotencyKey: 's2-w1-claim',
      });
      expect(worker1Claim.result.fencingEpoch).toBe(1);

      const prepHandoffRes = await httpJson<{ handoffId: string; state: string }>(
        `${baseUrl}/api/handoffs/prepare`,
        {
          method: 'POST',
          token: mediaOwnerToken,
          body: {
            taskId: handoffTaskId,
            newOwnerId: engOwner.result.principalId,
            packageRef: 'pkg://handoff-s2-v1',
            packagePayload: { progress: 'claimed_epoch_1' },
            idempotencyKey: 's2-handoff-prepare',
          },
        },
      );
      expect(prepHandoffRes.status).toBe(201);
      expect(prepHandoffRes.json.state).toBe('PROPOSED');
      const handoffId = prepHandoffRes.json.handoffId;

      const accHandoffRes = await httpJson<{ state: string; version: number }>(
        `${baseUrl}/api/handoffs/${handoffId}/accept`,
        {
          method: 'POST',
          token: engOwnerToken,
          body: {
            acceptanceRef: 'accept://eng-owner-s2',
            expectedVersion: 1,
            idempotencyKey: 's2-handoff-accept',
          },
        },
      );
      expect(accHandoffRes.status).toBe(200);
      expect(accHandoffRes.json).toMatchObject({ state: 'ACCEPTED', version: 2 });

      const commitHandoffRes = await httpJson<{
        state: string;
        ownerPrincipalId: PrincipalId;
        revokedLeaseIds: string[];
        fencedStepIds: string[];
        lostRunIds: string[];
      }>(`${baseUrl}/api/handoffs/${handoffId}/commit`, {
        method: 'POST',
        token: mediaOwnerToken,
        body: { expectedVersion: 2, idempotencyKey: 's2-handoff-commit' },
      });
      expect(commitHandoffRes.status).toBe(200);
      expect(commitHandoffRes.json).toMatchObject({
        state: 'TRANSFERRED',
        ownerPrincipalId: engOwner.result.principalId,
        revokedLeaseIds: [worker1Claim.result.leaseId],
        fencedStepIds: [handoffStepId],
        lostRunIds: [worker1Claim.result.runId],
      });

      const oldLeaseDb = await pool.query<{ readonly active: boolean; readonly revoked: boolean }>(
        'SELECT active, revoked FROM opc.lease WHERE company_id = $1 AND id = $2',
        [seeded.companyId, worker1Claim.result.leaseId],
      );
      expect(oldLeaseDb.rows[0]).toEqual({ active: false, revoked: true });

      const handedOffTaskDb = await pool.query<{ readonly owner_principal_id: string | null }>(
        'SELECT owner_principal_id FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, handoffTaskId],
      );
      expect(handedOffTaskDb.rows[0]?.owner_principal_id).toBe(engOwner.result.principalId);

      // Worker 1 stale submitStepOutcome fails FENCING_EPOCH_STALE
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker1.result.principalId,
          taskId: handoffTaskId,
          stepId: handoffStepId,
          runId: worker1Claim.result.runId,
          leaseId: worker1Claim.result.leaseId,
          fencingEpoch: worker1Claim.result.fencingEpoch,
          kind: 'submit_result',
          output: { stale: true },
          idempotencyKey: 's2-w1-stale-submit',
        }),
        'FENCING_EPOCH_STALE',
      );

      // Worker 2 cleanly claims & completes under the bumped epoch
      const worker2Claim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker2.result.principalId,
        stepId: handoffStepId,
        leaseTtlMs: 60_000,
        idempotencyKey: 's2-w2-claim',
      });
      expect(worker2Claim.result.fencingEpoch).toBe(3);
      expect(worker2Claim.result.attemptNo).toBe(2);

      const worker2Submit = await submitStepOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker2.result.principalId,
        taskId: handoffTaskId,
        stepId: handoffStepId,
        runId: worker2Claim.result.runId,
        leaseId: worker2Claim.result.leaseId,
        fencingEpoch: worker2Claim.result.fencingEpoch,
        kind: 'submit_result',
        output: { completedBy: 'worker2' },
        idempotencyKey: 's2-w2-submit',
      });
      expect(worker2Submit.result.kind).toBe('submit_result');
      if (worker2Submit.result.kind === 'submit_result') {
        expect(worker2Submit.result.stepStatus).toBe('VERIFYING');
        expect(worker2Submit.result.taskStatus).toBe('VERIFYING');
      }

      const handoffVerifyRes = await httpJson<{ stepStatus: string }>(
        `${baseUrl}/api/steps/${handoffStepId}/verify`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            verdict: 'PASS',
            evidenceRef: 'verified:s2-worker2-handoff',
            idempotencyKey: 's2-handoff-verify',
          },
        },
      );
      expect(handoffVerifyRes.status).toBe(200);
      expect(handoffVerifyRes.json.stepStatus).toBe('SUCCEEDED');

      const handoffOverview = await httpJson<{
        tasks: Array<{ taskId: string; version: number }>;
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: engOwnerToken,
      });
      const handoffTaskVersion = handoffOverview.json.tasks.find(
        (t) => t.taskId === handoffTaskId,
      )!.version;
      const handoffCompleteRes = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${handoffTaskId}/transition`,
        {
          method: 'POST',
          token: engOwnerToken,
          body: {
            targetStatus: 'COMPLETED',
            expectedVersion: handoffTaskVersion,
            idempotencyKey: 's2-handoff-complete',
          },
        },
      );
      expect(handoffCompleteRes.status).toBe(200);
      expect(handoffCompleteRes.json.status).toBe('COMPLETED');

      // 5. FT-12 Shared Consumer Detach
      const prodRes = await httpJson<{ taskId: string }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          orgId: toolingOrgId,
          title: 'Shared Upstream Producer Task',
          idempotencyKey: 's2-ft12-prod',
          steps: [
            {
              stepKey: 'produce',
              title: 'Produce shared artifact',
              executionTier: 'T0',
              capabilityRef: 'text.dedupe_lines',
              input: { text: 'sample\nsample' },
            },
          ],
        },
      });
      expect(prodRes.status).toBe(201);
      const producerTaskId = toTaskId(prodRes.json.taskId);

      await httpJson(`${baseUrl}/api/tasks/${producerTaskId}/transition`, {
        method: 'POST',
        token: seeded.founderToken,
        body: { targetStatus: 'READY', expectedVersion: 1, idempotencyKey: 's2-ft12-prod-ready' },
      });
      await httpJson(`${baseUrl}/api/tasks/${producerTaskId}/transition`, {
        method: 'POST',
        token: seeded.founderToken,
        body: { targetStatus: 'ACTIVE', expectedVersion: 2, idempotencyKey: 's2-ft12-prod-active' },
      });

      const consARes = await httpJson<{ taskId: string }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          orgId: media.id,
          title: 'Consumer A Task',
          idempotencyKey: 's2-ft12-cons-a',
          steps: [
            {
              stepKey: 'consume-a',
              title: 'Consume A',
              executionTier: 'T0',
              capabilityRef: 'text.dedupe_lines',
              input: { text: 'sample\nsample' },
            },
          ],
        },
      });
      const consBRes = await httpJson<{ taskId: string }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          orgId: finance.id,
          title: 'Consumer B Task',
          idempotencyKey: 's2-ft12-cons-b',
          steps: [
            {
              stepKey: 'consume-b',
              title: 'Consume B',
              executionTier: 'T0',
              capabilityRef: 'text.dedupe_lines',
              input: { text: 'sample\nsample' },
            },
          ],
        },
      });
      const consumerATaskId = toTaskId(consARes.json.taskId);
      const consumerBTaskId = toTaskId(consBRes.json.taskId);

      const subARes = await httpJson<{ subscriptionId: string; state: string }>(
        `${baseUrl}/api/consumers/subscribe`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            producerTaskId,
            consumerTaskId: consumerATaskId,
            consumerOrgId: media.id,
            idempotencyKey: 's2-ft12-sub-a',
          },
        },
      );
      const subBRes = await httpJson<{ subscriptionId: string; state: string }>(
        `${baseUrl}/api/consumers/subscribe`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            producerTaskId,
            consumerTaskId: consumerBTaskId,
            consumerOrgId: finance.id,
            idempotencyKey: 's2-ft12-sub-b',
          },
        },
      );
      expect(subARes.status).toBe(201);
      expect(subBRes.status).toBe(201);

      const detachARes = await httpJson<{
        state: string;
        remainingActiveConsumers: number;
        producerCanCancel: boolean;
      }>(`${baseUrl}/api/consumers/${subARes.json.subscriptionId}/detach`, {
        method: 'POST',
        token: seeded.founderToken,
        body: { idempotencyKey: 's2-ft12-detach-a' },
      });
      expect(detachARes.status).toBe(200);
      expect(detachARes.json).toMatchObject({
        state: 'DETACHED',
        remainingActiveConsumers: 1,
        producerCanCancel: false,
      });

      const overviewAfterDetachA = await httpJson<{
        tasks: Array<{ taskId: string; status: string }>;
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: seeded.founderToken,
      });
      expect(
        overviewAfterDetachA.json.tasks.find((t) => t.taskId === producerTaskId)?.status,
      ).toBe('ACTIVE');

      const subsAfterDetachA = await httpJson<{
        subscriptions: Array<{ subscriptionId: string; consumerTaskId: string; state: string }>;
      }>(`${baseUrl}/api/consumers?producerTaskId=${producerTaskId}`, {
        method: 'GET',
        token: seeded.founderToken,
      });
      expect(subsAfterDetachA.status).toBe(200);
      expect(
        subsAfterDetachA.json.subscriptions.find(
          (s) => s.subscriptionId === subARes.json.subscriptionId,
        )?.state,
      ).toBe('DETACHED');
      expect(
        subsAfterDetachA.json.subscriptions.find(
          (s) => s.subscriptionId === subBRes.json.subscriptionId,
        )?.state,
      ).toBe('ACTIVE');

      const detachBRes = await httpJson<{
        state: string;
        remainingActiveConsumers: number;
        producerCanCancel: boolean;
      }>(`${baseUrl}/api/consumers/${subBRes.json.subscriptionId}/detach`, {
        method: 'POST',
        token: seeded.founderToken,
        body: { idempotencyKey: 's2-ft12-detach-b' },
      });
      expect(detachBRes.status).toBe(200);
      expect(detachBRes.json).toMatchObject({
        state: 'DETACHED',
        remainingActiveConsumers: 0,
        producerCanCancel: true,
      });
    });
  });

  it('Scenario 3: G17 Dynamic HR Blueprint/Compiler/Evolution Firewall/3-Domain SoD/Bounded Trial/Safe Retirement & Post-Retirement Settlement', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      // 1. Bootstrap via `opc init` (`maxAgents = 1`, `capMicroUsd = 5_000_000n`)
      const seeded = await bootstrapViaCli(pool, {
        name: 'Phase 2 Scenario 3 Corp',
        founderName: 'S3 Founder',
        capMicroUsd: '5000000',
        maxAgents: 1,
        idempotencyKey: 'p2-e2e-s3-init',
      });
      const bus = new CommandBus(pool);

      const app = createOpcServer({ pool, bus });
      cleanupCallbacks.push(async () => {
        await app.close();
      });
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

      const bpRes = await httpJson<InstalledBlueprintResult>(
        `${baseUrl}/api/org/blueprint/install`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: { idempotencyKey: 's3-bp-install' },
        },
      );
      expect(bpRes.status).toBe(200);
      const { executive, media, engineering, hr, finance, audit } = bpRes.json.orgs;

      // 2. Create 4 distinct HR governance principals + Compiler + independent FinanceReconciler + open root envelope (2_000_000n)
      const author = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: hr.id,
        kind: 'human',
        name: 'S3-Author',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 's3-p-author',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: hr.id,
        kind: 'human',
        name: 'S3-Reviewer',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 's3-p-reviewer',
      });
      const compiler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engineering.id,
        kind: 'service',
        name: 'S3-Compiler',
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
        ],
        issueApiToken: true,
        idempotencyKey: 's3-p-compiler',
      });
      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: audit.id,
        kind: 'human',
        name: 'S3-Evaluator',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 's3-p-evaluator',
      });
      const releaseApprover = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: executive.id,
        kind: 'human',
        name: 'S3-ReleaseApprover',
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
        ],
        issueApiToken: true,
        idempotencyKey: 's3-p-release-approver',
      });
      const financeReconciler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: finance.id,
        kind: 'service',
        name: 'S3-Finance-Reconciler',
        permissions: ['action.reconcile', 'usage.settle', 'view.query'],
        idempotencyKey: 's3-p-finance-reconciler',
      });

      const rootEnvRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        label: 'S3 Root Operating Envelope',
        capMicroUsd: microUsd(2_000_000n),
        idempotencyKey: 's3-open-root-env',
      });
      const rootEnvId = rootEnvRes.result.envelopeId;

      // 3. Evolution Firewall: touching protected domain 'kernel' fails 403 FORBIDDEN + DENY audit_log
      const fwRes = await httpJson<{ error: { code: string } }>(`${baseUrl}/api/hr/blueprints`, {
        method: 'POST',
        token: author.result.apiToken!,
        body: {
          blueprintKey: 'bad.kernel.toucher',
          homeOrgId: media.id,
          roleRef: 'role://bad/kernel',
          missionRef: 'mission://bad/kernel',
          gapRationale: 'Attempt protected kernel modification',
          costComparison: '0',
          requestedGrants: ['step.claim'],
          allowedOperations: ['ClaimStep'],
          touchedDomains: ['kernel'],
          idempotencyKey: 's3-bp-fw-kernel',
        },
      });
      expect(fwRes.status).toBe(403);
      expect(fwRes.json.error.code).toBe('FORBIDDEN');

      const fwDenyAudit = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.audit_log
         WHERE company_id = $1
           AND decision = 'DENY'
           AND target_type = 'agent_blueprint_version'`,
        [seeded.companyId],
      );
      expect(Number(fwDenyAudit.rows[0]?.cnt)).toBeGreaterThanOrEqual(1);

      // 4. 3-Domain SoD & Zero Auto-Grant
      const propRes = await httpJson<{ blueprintId: string; state: string }>(
        `${baseUrl}/api/hr/blueprints`,
        {
          method: 'POST',
          token: author.result.apiToken!,
          body: {
            blueprintKey: 'media.dispatch.agent',
            homeOrgId: media.id,
            roleRef: 'role://media/dispatcher',
            missionRef: 'mission://media/dispatch',
            gapRationale: 'Execute bounded partner action dispatches in Media',
            costComparison: { monthlyMicroUsd: '500000' },
            requestedGrants: [
              'task.create',
              'step.claim',
              'step.result.submit',
              'action.prepare',
              'action.commit',
            ],
            allowedOperations: [
              'CreateTask',
              'ClaimStep',
              'SubmitStepOutcome',
              'PrepareAction',
              'CommitAction',
            ],
            touchedDomains: ['media'],
            trialBudgetCapMicroUsd: '500000',
            idempotencyKey: 's3-bp-valid',
          },
        },
      );
      expect(propRes.status).toBe(201);
      expect(propRes.json.state).toBe('DRAFT');
      const blueprintId = propRes.json.blueprintId;

      const selfReviewRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/hr/blueprints/${blueprintId}/review`,
        {
          method: 'POST',
          token: author.result.apiToken!,
          body: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            idempotencyKey: 's3-bp-self-review',
          },
        },
      );
      expect(selfReviewRes.status).toBe(403);
      expect(selfReviewRes.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');

      const approveReviewRes = await httpJson<{ state: string; stateVersion: number }>(
        `${baseUrl}/api/hr/blueprints/${blueprintId}/review`,
        {
          method: 'POST',
          token: reviewer.result.apiToken!,
          body: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            notes: 'Reviewed and approved for compilation',
            idempotencyKey: 's3-bp-approve-review',
          },
        },
      );
      expect(approveReviewRes.status).toBe(200);
      expect(approveReviewRes.json).toMatchObject({ state: 'APPROVED', stateVersion: 2 });

      const grantsBeforeCompile = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );

      const compileRes = await httpJson<{
        manifestId: string;
        contentHash: string;
        state: string;
      }>(`${baseUrl}/api/hr/blueprints/${blueprintId}/compile`, {
        method: 'POST',
        token: compiler.result.apiToken!,
        body: { idempotencyKey: 's3-manifest-compile' },
      });
      expect(compileRes.status).toBe(201);
      expect(compileRes.json.state).toBe('COMPILED');
      expect(compileRes.json.contentHash).toMatch(/^[0-9a-f]{64}$/);
      const manifestId = compileRes.json.manifestId;

      const grantsAfterCompile = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(grantsAfterCompile.rows[0]?.cnt).toBe(grantsBeforeCompile.rows[0]?.cnt);

      // Compile a 2nd TRIAL manifest (for headcount quota checks during ACTIVE/SUSPENDED and replacement after RETIRED)
      const replacementCompileRes = await httpJson<{ manifestId: string; state: string }>(
        `${baseUrl}/api/hr/blueprints/${blueprintId}/compile`,
        {
          method: 'POST',
          token: compiler.result.apiToken!,
          body: {
            manifestKey: 'media.dispatch.replacement',
            trialBudgetCapMicroUsd: '100000',
            idempotencyKey: 's3-manifest-compile-replacement',
          },
        },
      );
      expect(replacementCompileRes.status).toBe(201);
      const trialManifest2Id = replacementCompileRes.json.manifestId;
      const evalReplacementRes = await httpJson<{ state: string }>(
        `${baseUrl}/api/hr/manifests/${trialManifest2Id}/evaluate`,
        {
          method: 'POST',
          token: evaluator.result.apiToken!,
          body: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: 1,
            rubricRef: 'rubric://s3-eval-v1',
            idempotencyKey: 's3-eval-replacement',
          },
        },
      );
      expect(evalReplacementRes.status).toBe(200);
      expect(evalReplacementRes.json.state).toBe('TRIAL');

      // Non-forbidden permission missing from Compiler's own grants ('task.transition') fails compile 403 FORBIDDEN (0 grants inserted)
      const missingGrantBp = await httpJson<{ blueprintId: string }>(`${baseUrl}/api/hr/blueprints`, {
        method: 'POST',
        token: author.result.apiToken!,
        body: {
          blueprintKey: 'media.task.transitioner',
          homeOrgId: media.id,
          roleRef: 'role://media/transitioner',
          missionRef: 'mission://media/transition',
          gapRationale: 'Test zero auto-grant for unheld non-forbidden permission',
          costComparison: '0',
          requestedGrants: ['task.transition'],
          allowedOperations: ['TransitionTask'],
          touchedDomains: ['media'],
          idempotencyKey: 's3-bp-missing-grant',
        },
      });
      expect(missingGrantBp.status).toBe(201);
      await httpJson(`${baseUrl}/api/hr/blueprints/${missingGrantBp.json.blueprintId}/review`, {
        method: 'POST',
        token: reviewer.result.apiToken!,
        body: {
          decision: 'APPROVE',
          expectedStateVersion: 1,
          idempotencyKey: 's3-bp-missing-review',
        },
      });
      const missingGrantCompileRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/hr/blueprints/${missingGrantBp.json.blueprintId}/compile`,
        {
          method: 'POST',
          token: compiler.result.apiToken!,
          body: { idempotencyKey: 's3-compile-missing-grant' },
        },
      );
      expect(missingGrantCompileRes.status).toBe(403);
      expect(missingGrantCompileRes.json.error.code).toBe('FORBIDDEN');

      // Separate blueprint requesting forbidden 'audit.read_all' fails compile 403 FORBIDDEN (even as Founder)
      const forbiddenGrantBp = await httpJson<{ blueprintId: string }>(`${baseUrl}/api/hr/blueprints`, {
        method: 'POST',
        token: author.result.apiToken!,
        body: {
          blueprintKey: 'bad.audit.snooper',
          homeOrgId: media.id,
          roleRef: 'role://bad/snooper',
          missionRef: 'mission://bad/snoop',
          gapRationale: 'Attempt forbidden audit.read_all escalation',
          costComparison: '0',
          requestedGrants: ['audit.read_all'],
          allowedOperations: ['QueryAuthorizedView'],
          touchedDomains: ['media'],
          idempotencyKey: 's3-bp-forbidden-grant',
        },
      });
      expect(forbiddenGrantBp.status).toBe(201);
      await httpJson(`${baseUrl}/api/hr/blueprints/${forbiddenGrantBp.json.blueprintId}/review`, {
        method: 'POST',
        token: reviewer.result.apiToken!,
        body: {
          decision: 'APPROVE',
          expectedStateVersion: 1,
          idempotencyKey: 's3-bp-forbidden-review',
        },
      });
      const forbiddenCompileRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/hr/blueprints/${forbiddenGrantBp.json.blueprintId}/compile`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: { idempotencyKey: 's3-compile-forbidden-grant' },
        },
      );
      expect(forbiddenCompileRes.status).toBe(403);
      expect(forbiddenCompileRes.json.error.code).toBe('FORBIDDEN');

      const grantsAfterRejectedCompiles = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(grantsAfterRejectedCompiles.rows[0]?.cnt).toBe(grantsBeforeCompile.rows[0]?.cnt);

      // Author / Compiler self-evaluate fails 403 SoD -> independent Evaluator passes PASS_TO_TRIAL
      for (const [label, tok] of [
        ['author', author.result.apiToken!],
        ['compiler', compiler.result.apiToken!],
      ] as const) {
        const selfEvalRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/hr/manifests/${manifestId}/evaluate`,
          {
            method: 'POST',
            token: tok,
            body: {
              decision: 'PASS_TO_TRIAL',
              expectedStateVersion: 1,
              rubricRef: 'rubric://s3-eval-v1',
              idempotencyKey: `s3-self-eval-${label}`,
            },
          },
        );
        expect(selfEvalRes.status).toBe(403);
        expect(selfEvalRes.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
      }

      const evalRes = await httpJson<{ state: string; stateVersion: number }>(
        `${baseUrl}/api/hr/manifests/${manifestId}/evaluate`,
        {
          method: 'POST',
          token: evaluator.result.apiToken!,
          body: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: 1,
            rubricRef: 'rubric://s3-eval-v1',
            summary: { score: 99 },
            idempotencyKey: 's3-eval-pass',
          },
        },
      );
      expect(evalRes.status).toBe(200);
      expect(evalRes.json).toMatchObject({ state: 'TRIAL', stateVersion: 2 });

      // Trial cap exceeded (600_000n > 500_000n) fails 402 BUDGET_EXCEEDED
      const overCapTrialRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/hr/manifests/${manifestId}/trial`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            agentName: 'OverCap-Trial-Agent',
            parentEnvelopeId: rootEnvId,
            trialBudgetCapMicroUsd: '600000',
            idempotencyKey: 's3-trial-over-cap',
          },
        },
      );
      expect(overCapTrialRes.status).toBe(402);
      expect(overCapTrialRes.json.error.code).toBe('BUDGET_EXCEEDED');

      // Start bounded trial (500_000n child envelope, CREATED agent occupying 1 headcount seat)
      const trialRes = await httpJson<{
        agentPrincipalId: PrincipalId;
        agentLifecycle: string;
        active: boolean;
        trialEnvelopeId: string;
        trialBudgetCapMicroUsd: string;
        apiToken: string | null;
      }>(`${baseUrl}/api/hr/manifests/${manifestId}/trial`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          agentName: 'Media-Dispatcher-01',
          parentEnvelopeId: rootEnvId,
          trialBudgetCapMicroUsd: '500000',
          issueApiToken: true,
          tokenLabel: 's3-trial-token',
          idempotencyKey: 's3-trial-start',
        },
      });
      expect(trialRes.status).toBe(201);
      expect(trialRes.json).toMatchObject({
        agentLifecycle: 'CREATED',
        active: false,
        trialBudgetCapMicroUsd: '500000',
      });
      expect(trialRes.json.apiToken).toMatch(/^opc_tok_/);
      const agentId = toPrincipalId(trialRes.json.agentPrincipalId);
      const agentToken = trialRes.json.apiToken!;
      const trialEnvId = trialRes.json.trialEnvelopeId;

      // maxAgents = 1 headcount quota enforced while trial agent is CREATED -> 429 QUOTA_EXCEEDED
      const headcountWhileCreated = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/hr/manifests/${manifestId}/trial`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            agentName: 'Blocked-While-Created',
            parentEnvelopeId: rootEnvId,
            trialBudgetCapMicroUsd: '100000',
            idempotencyKey: 's3-quota-created',
          },
        },
      );
      expect(headcountWhileCreated.status).toBe(429);
      expect(headcountWhileCreated.json.error.code).toBe('QUOTA_EXCEEDED');

      // Direct lifecycle transition CREATED -> ACTIVE cannot bypass activateManifest SoD (409)
      const bypassActivateRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/hr/agents/${agentId}/lifecycle`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            targetLifecycle: 'ACTIVE',
            idempotencyKey: 's3-bypass-activate',
          },
        },
      );
      expect(bypassActivateRes.status).toBe(409);
      expect(bypassActivateRes.json.error.code).toBe('INVALID_STATE_TRANSITION');

      // Author / Compiler / Evaluator attempting activateManifest all fail 403 SoD -> independent ReleaseApprover activates (200)
      for (const [label, tok] of [
        ['author', author.result.apiToken!],
        ['compiler', compiler.result.apiToken!],
        ['evaluator', evaluator.result.apiToken!],
      ] as const) {
        const sodActivateRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/hr/manifests/${manifestId}/activate`,
          {
            method: 'POST',
            token: tok,
            body: {
              expectedStateVersion: 2,
              agentPrincipalId: agentId,
              idempotencyKey: `s3-activate-sod-${label}`,
            },
          },
        );
        expect(sodActivateRes.status).toBe(403);
        expect(sodActivateRes.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
      }

      const activateRes = await httpJson<{
        manifest: { state: string; stateVersion: number };
        activatedAgentPrincipalIds: PrincipalId[];
        issuedGrantIds: string[];
      }>(`${baseUrl}/api/hr/manifests/${manifestId}/activate`, {
        method: 'POST',
        token: releaseApprover.result.apiToken!,
        body: {
          expectedStateVersion: 2,
          agentPrincipalId: agentId,
          idempotencyKey: 's3-manifest-activate',
        },
      });
      expect(activateRes.status).toBe(200);
      expect(activateRes.json.manifest).toMatchObject({ state: 'ACTIVE', stateVersion: 3 });
      expect(activateRes.json.activatedAgentPrincipalIds).toEqual([agentId]);
      expect(activateRes.json.issuedGrantIds).toHaveLength(5);

      // maxAgents = 1 headcount quota enforced while agent is ACTIVE -> 429 QUOTA_EXCEEDED
      const headcountWhileActive = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/hr/manifests/${trialManifest2Id}/trial`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            agentName: 'Blocked-While-Active',
            parentEnvelopeId: rootEnvId,
            trialBudgetCapMicroUsd: '100000',
            idempotencyKey: 's3-quota-active',
          },
        },
      );
      expect(headcountWhileActive.status).toBe(429);
      expect(headcountWhileActive.json.error.code).toBe('QUOTA_EXCEEDED');

      // 5. Safe Retirement & Post-Retirement Settlement (activated agent creates & owns its task)
      const taskCreateRes = await httpJson<{
        taskId: string;
        steps: Array<{ stepId: string }>;
      }>(`${baseUrl}/api/tasks`, {
        method: 'POST',
        token: agentToken,
        body: {
          orgId: media.id,
          title: 'Trial Agent Action Dispatch Task',
          envelopeId: trialEnvId,
          idempotencyKey: 's3-task-create',
          steps: [
            {
              stepKey: 'dispatch',
              title: 'Prepare and commit approved action',
              executionTier: 'T2',
              envelopeId: trialEnvId,
            },
          ],
        },
      });
      expect(taskCreateRes.status).toBe(201);
      const agentTaskId = toTaskId(taskCreateRes.json.taskId);
      const agentStepId = toStepId(taskCreateRes.json.steps[0]!.stepId);

      await httpJson(`${baseUrl}/api/tasks/${agentTaskId}/transition`, {
        method: 'POST',
        token: seeded.founderToken,
        body: { targetStatus: 'READY', expectedVersion: 1, idempotencyKey: 's3-task-ready' },
      });

      const agentClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentId,
        stepId: agentStepId,
        leaseTtlMs: 60_000,
        idempotencyKey: 's3-agent-claim',
      });

      const reservation = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: toEnvelopeId(trialEnvId),
        amountMicroUsd: microUsd(100_000n),
        principalId: agentId,
        taskId: agentTaskId,
        stepId: agentStepId,
        idempotencyKey: 's3-reserve-100k',
      });

      const prepared = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentId,
        taskId: agentTaskId,
        stepId: agentStepId,
        runId: agentClaim.result.runId,
        capabilityRef: 'partner.notify',
        businessKey: 's3-biz-001',
        params: { targetRef: 'https://partner.example.invalid/notify', note: 'launch' },
        reservationId: reservation.result.reservationId,
        estimatedCostMicroUsd: microUsd(100_000n),
        requiresApproval: true,
        idempotencyKey: 's3-prepare-action',
      });

      const approveRes = await httpJson<{ status: string; intentStatus: string }>(
        `${baseUrl}/api/approvals/${prepared.result.approvalId!}/approve`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            expectedParamsHash: prepared.result.paramsHash,
            idempotencyKey: 's3-approve-action',
          },
        },
      );
      expect(approveRes.status).toBe(200);
      expect(approveRes.json).toMatchObject({ status: 'ACTIVE', intentStatus: 'AUTHORIZED' });

      const committed = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentId,
        actionIntentId: toActionId(prepared.result.actionIntentId),
        approvalId: prepared.result.approvalId!,
        leaseId: agentClaim.result.leaseId,
        fencingEpoch: agentClaim.result.fencingEpoch,
        reservationId: reservation.result.reservationId,
        providerAccount: 'partner-notify:prod',
        providerKey: 's3-biz-001',
        idempotencyKey: 's3-commit-action',
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentId,
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: agentClaim.result.leaseId,
        fencingEpoch: agentClaim.result.fencingEpoch,
        idempotencyKey: 's3-handoff-attempt',
      });
      const unknownOutcome = await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentId,
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: agentClaim.result.leaseId,
        fencingEpoch: agentClaim.result.fencingEpoch,
        outcome: 'UNKNOWN',
        errorDetail: 'Simulated downstream ACK timeout',
        idempotencyKey: 's3-outcome-unknown',
      });
      expect(unknownOutcome.result.reservationStatus).toBe('AT_RISK');

      // Inspect retirement readiness BEFORE suspending while active lease is still held -> includes unreleasedResources!
      const preSuspendCheckRes = await httpJson<{
        ready: boolean;
        blockingCategories: string[];
        counts: {
          unreleasedResources: number;
          unresolvedEffects: number;
          openObligations: number;
          unsettledCosts: number;
        };
      }>(`${baseUrl}/api/hr/agents/${agentId}/retirement-check`, {
        method: 'GET',
        token: seeded.founderToken,
      });
      expect(preSuspendCheckRes.status).toBe(200);
      expect(preSuspendCheckRes.json.ready).toBe(false);
      expect(preSuspendCheckRes.json.counts.unreleasedResources).toBeGreaterThanOrEqual(1);
      expect(preSuspendCheckRes.json.blockingCategories).toEqual(
        expect.arrayContaining([
          'unreleasedResources',
          'unresolvedEffects',
          'openObligations',
          'unsettledCosts',
        ]),
      );

      // Suspend agent (retains headcount seat, fences active lease)
      const suspendRes = await httpJson<{
        agentLifecycle: string;
        active: boolean;
        revokedLeaseIds: string[];
      }>(`${baseUrl}/api/hr/agents/${agentId}/lifecycle`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          targetLifecycle: 'SUSPENDED',
          reason: 'Preparing safe retirement',
          idempotencyKey: 's3-suspend-agent',
        },
      });
      expect(suspendRes.status).toBe(200);
      expect(suspendRes.json).toMatchObject({ agentLifecycle: 'SUSPENDED', active: false });
      expect(suspendRes.json.revokedLeaseIds).toContain(agentClaim.result.leaseId);

      // Verify SUSPENDED agent retains its headcount seat AND blocks 2nd trial with 429 QUOTA_EXCEEDED
      const seatCountDuringSuspend = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.principal
         WHERE company_id = $1 AND kind = 'agent' AND agent_lifecycle <> 'RETIRED'`,
        [seeded.companyId],
      );
      expect(seatCountDuringSuspend.rows[0]?.cnt).toBe('1');

      const headcountWhileSuspended = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/hr/manifests/${trialManifest2Id}/trial`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            agentName: 'Blocked-While-Suspended',
            parentEnvelopeId: rootEnvId,
            trialBudgetCapMicroUsd: '100000',
            idempotencyKey: 's3-quota-suspended',
          },
        },
      );
      expect(headcountWhileSuspended.status).toBe(429);
      expect(headcountWhileSuspended.json.error.code).toBe('QUOTA_EXCEEDED');

      // Inspect retirement readiness after suspend & attempt CLI `opc hr retire` -> exitCode 1 with blockingCategories
      const checkBlockedRes = await httpJson<{
        ready: boolean;
        blockingCategories: string[];
      }>(`${baseUrl}/api/hr/agents/${agentId}/retirement-check`, {
        method: 'GET',
        token: seeded.founderToken,
      });
      expect(checkBlockedRes.status).toBe(200);
      expect(checkBlockedRes.json.ready).toBe(false);
      expect(checkBlockedRes.json.blockingCategories).toEqual(
        expect.arrayContaining(['unresolvedEffects', 'openObligations', 'unsettledCosts']),
      );

      const cliBlockedRetire = await runCli(
        ['hr', 'retire', agentId, '--token', seeded.founderToken, '--idempotency-key', 's3-cli-retire-blocked'],
        { pool },
      );
      expect(cliBlockedRetire.exitCode).toBe(1);
      expect(JSON.parse(cliBlockedRetire.stderr)).toMatchObject({
        error: {
          code: 'CONFLICT_CAS',
          details: {
            blocked: true,
            blockingCategories: expect.arrayContaining([
              'unresolvedEffects',
              'openObligations',
              'unsettledCosts',
            ]),
          },
        },
      });

      // Independent FinanceReconciler reconciles UNKNOWN attempt & settles 42_000n
      await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeReconciler.result.principalId,
        dispatchAttemptId: committed.result.dispatchAttemptId,
        resolvedAttemptStatus: 'EFFECT_CONFIRMED',
        resolvedIntentStatus: 'SUCCEEDED',
        evidenceRef: 'receipt://s3-partner-confirmed',
        providerAccount: 'partner-notify:prod',
        receiptKey: 's3-rcpt-001',
        idempotencyKey: 's3-reconcile-unknown',
      });

      const initialSettle = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeReconciler.result.principalId,
        envelopeId: reservation.result.envelope.envelopeId,
        reservationId: reservation.result.reservationId,
        providerAccount: 'partner-notify:prod',
        billLine: 's3-bill-line-001',
        amountMicroUsd: microUsd(42_000n),
        taskId: agentTaskId,
        stepId: agentStepId,
        principalId: agentId,
        idempotencyKey: 's3-settle-42k',
      });
      expect(initialSettle.result.reservationStatus).toBe('SETTLED');
      expect(initialSettle.result.amountMicroUsd).toBe('42000');

      // Drain task ownership cleanly via two-party responsibility handoff (`prepare forcedTakeover -> accept -> commit`)
      const prepRetireHoff = await httpJson<{ handoffId: string }>(
        `${baseUrl}/api/handoffs/prepare`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            taskId: agentTaskId,
            newOwnerId: seeded.t0WorkerPrincipalId,
            packageRef: 'pkg://s3-retire-handoff',
            forcedTakeover: true,
            takeoverReason: 'Transfer suspended agent task ownership prior to retirement',
            idempotencyKey: 's3-retire-hoff-prep',
          },
        },
      );
      expect(prepRetireHoff.status).toBe(201);
      const accRetireHoff = await httpJson<{ state: string }>(
        `${baseUrl}/api/handoffs/${prepRetireHoff.json.handoffId}/accept`,
        {
          method: 'POST',
          token: seeded.t0WorkerToken,
          body: {
            acceptanceRef: 'accept://t0-worker-retire-takeover',
            expectedVersion: 1,
            idempotencyKey: 's3-retire-hoff-acc',
          },
        },
      );
      expect(accRetireHoff.status).toBe(200);
      const commitRetireHoff = await httpJson<{ state: string; ownerPrincipalId: PrincipalId }>(
        `${baseUrl}/api/handoffs/${prepRetireHoff.json.handoffId}/commit`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: { expectedVersion: 2, idempotencyKey: 's3-retire-hoff-commit' },
        },
      );
      expect(commitRetireHoff.status).toBe(200);
      expect(commitRetireHoff.json).toMatchObject({
        state: 'TRANSFERRED',
        ownerPrincipalId: seeded.t0WorkerPrincipalId,
      });

      const takeoverClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.t0WorkerPrincipalId,
        stepId: agentStepId,
        leaseTtlMs: 60_000,
        idempotencyKey: 's3-t0-takeover-claim',
      });
      await submitStepOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.t0WorkerPrincipalId,
        taskId: agentTaskId,
        stepId: agentStepId,
        runId: takeoverClaim.result.runId,
        leaseId: takeoverClaim.result.leaseId,
        fencingEpoch: takeoverClaim.result.fencingEpoch,
        kind: 'submit_result',
        output: { drainedBy: 't0Worker' },
        idempotencyKey: 's3-t0-takeover-submit',
      });
      await httpJson(`${baseUrl}/api/steps/${agentStepId}/verify`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          verdict: 'PASS',
          evidenceRef: 'verified:s3-drained',
          idempotencyKey: 's3-verify-drained',
        },
      });
      const overviewPreComplete = await httpJson<{
        tasks: Array<{ taskId: string; version: number }>;
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: seeded.t0WorkerToken,
      });
      const taskPreComplete = overviewPreComplete.json.tasks.find((t) => t.taskId === agentTaskId)!;
      const completedDrainedTask = await httpJson<{ status: string }>(
        `${baseUrl}/api/tasks/${agentTaskId}/transition`,
        {
          method: 'POST',
          token: seeded.t0WorkerToken,
          body: {
            targetStatus: 'COMPLETED',
            expectedVersion: taskPreComplete.version,
            idempotencyKey: 's3-task-complete',
          },
        },
      );
      expect(completedDrainedTask.status).toBe(200);
      expect(completedDrainedTask.json.status).toBe('COMPLETED');

      const postDrainCheckRes = await httpJson<{ ready: boolean; totalBlockers: number }>(
        `${baseUrl}/api/hr/agents/${agentId}/retirement-check`,
        {
          method: 'GET',
          token: seeded.founderToken,
        },
      );
      expect(postDrainCheckRes.status).toBe(200);
      expect(postDrainCheckRes.json).toMatchObject({ ready: true, totalBlockers: 0 });

      // Now `opc hr retire` succeeds cleanly (`RETIRED`, `active: false`, token revoked, headcount seat freed!)
      const cliOkRetire = await runCli(
        ['hr', 'retire', agentId, '--token', seeded.founderToken, '--idempotency-key', 's3-cli-retire-ok'],
        { pool },
      );
      expect(cliOkRetire.exitCode).toBe(0);
      expect(JSON.parse(cliOkRetire.stdout)).toMatchObject({
        agentPrincipalId: agentId,
        agentLifecycle: 'RETIRED',
        active: false,
      });

      const seatCountAfterRetire = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.principal
         WHERE company_id = $1 AND kind = 'agent' AND agent_lifecycle <> 'RETIRED'`,
        [seeded.companyId],
      );
      expect(seatCountAfterRetire.rows[0]?.cnt).toBe('0');
      expect(await resolveBearerToken(pool, agentToken)).toBeNull();

      // Freed headcount seat is reusable: starting a replacement trial succeeds (201)
      const replacementTrialRes = await httpJson<{
        agentPrincipalId: PrincipalId;
        agentLifecycle: string;
        trialBudgetCapMicroUsd: string;
      }>(`${baseUrl}/api/hr/manifests/${trialManifest2Id}/trial`, {
        method: 'POST',
        token: seeded.founderToken,
        body: {
          agentName: 'Media-Dispatcher-Replacement',
          parentEnvelopeId: rootEnvId,
          trialBudgetCapMicroUsd: '100000',
          idempotencyKey: 's3-replacement-trial',
        },
      });
      expect(replacementTrialRes.status).toBe(201);
      expect(replacementTrialRes.json).toMatchObject({
        agentLifecycle: 'CREATED',
        trialBudgetCapMicroUsd: '100000',
      });

      // RETIRED agent token returns 401 over HTTP; RETIRED -> ACTIVE returns 409
      const retiredTokenHttp = await httpJson<{ error: { code: string } }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: agentToken,
      });
      expect(retiredTokenHttp.status).toBe(401);
      expect(retiredTokenHttp.json.error.code).toBe('UNAUTHORIZED');

      const reactivateRetiredRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/hr/agents/${agentId}/lifecycle`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: { targetLifecycle: 'ACTIVE', idempotencyKey: 's3-reactivate-retired' },
        },
      );
      expect(reactivateRetiredRes.status).toBe(409);
      expect(reactivateRetiredRes.json.error.code).toBe('INVALID_STATE_TRANSITION');

      // Post-retirement immutable `correctionOf` settleUsage adjustment (+8_000n -> 50_000n total actual)
      const postRetireCorrection = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeReconciler.result.principalId,
        envelopeId: reservation.result.envelope.envelopeId,
        reservationId: reservation.result.reservationId,
        providerAccount: 'partner-notify:prod',
        billLine: 's3-bill-line-001-adj',
        amountMicroUsd: microUsd(8_000n),
        correctionOf: initialSettle.result.usageEntryId,
        taskId: agentTaskId,
        stepId: agentStepId,
        principalId: agentId,
        idempotencyKey: 's3-post-retire-correction-8k',
      });
      expect(postRetireCorrection.result.amountMicroUsd).toBe('8000');

      // Verify exact BigInt envelope conservation via HTTP overview & PG `opc.envelope`
      const finalOverview = await httpJson<{
        budgets: {
          envelopes: Array<{
            envelopeId: string;
            capMicroUsd: string;
            freeMicroUsd: string;
            delegatedMicroUsd: string;
            heldMicroUsd: string;
            riskMicroUsd: string;
            actualMicroUsd: string;
          }>;
        };
      }>(`${baseUrl}/api/overview`, {
        method: 'GET',
        token: seeded.founderToken,
      });
      expect(finalOverview.status).toBe(200);

      const trialEnvView = finalOverview.json.budgets.envelopes.find(
        (e) => e.envelopeId === trialEnvId,
      )!;
      const trialCap = BigInt(trialEnvView.capMicroUsd);
      const trialFree = BigInt(trialEnvView.freeMicroUsd);
      const trialDelegated = BigInt(trialEnvView.delegatedMicroUsd);
      const trialHeld = BigInt(trialEnvView.heldMicroUsd);
      const trialRisk = BigInt(trialEnvView.riskMicroUsd);
      const trialActual = BigInt(trialEnvView.actualMicroUsd);
      expect(trialCap).toBe(500_000n);
      expect(trialActual).toBe(50_000n);
      expect(trialFree).toBe(450_000n);
      expect(trialDelegated).toBe(0n);
      expect(trialHeld).toBe(0n);
      expect(trialRisk).toBe(0n);
      expect(trialCap).toBe(trialFree + trialDelegated + trialHeld + trialRisk + trialActual);

      const rootEnvView = finalOverview.json.budgets.envelopes.find(
        (e) => e.envelopeId === rootEnvId,
      )!;
      const rootCap = BigInt(rootEnvView.capMicroUsd);
      const rootFree = BigInt(rootEnvView.freeMicroUsd);
      const rootDelegated = BigInt(rootEnvView.delegatedMicroUsd);
      const rootHeld = BigInt(rootEnvView.heldMicroUsd);
      const rootRisk = BigInt(rootEnvView.riskMicroUsd);
      const rootActual = BigInt(rootEnvView.actualMicroUsd);
      expect(rootCap).toBe(2_000_000n);
      expect(rootFree).toBe(1_400_000n);
      expect(rootDelegated).toBe(600_000n);
      expect(rootCap).toBe(rootFree + rootDelegated + rootHeld + rootRisk + rootActual);

      const usageSumRes = await pool.query<{ readonly total_amount: string; readonly cnt: string }>(
        `SELECT COALESCE(SUM(amount), 0)::text AS total_amount, COUNT(*)::text AS cnt
         FROM opc.usage_entry
         WHERE company_id = $1 AND principal_id = $2`,
        [seeded.companyId, agentId],
      );
      expect(usageSumRes.rows[0]).toEqual({ total_amount: '50000', cnt: '2' });
    });
  });
});
