import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import { computeEmptyCapabilityBaselineHash } from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  DockerSandboxRunner,
  HOLDOUT_NEWS_BATCH_V1,
  LocalArtifactStore,
  ManagedMcpGateway,
  MockModelProvider,
  NEWS_DEDUPER_BUILDER_SCRIPT,
  SandboxedCodingRuntimeAdapter,
  type ModelCapabilities,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  claimStep,
  createPgPool,
  createPrincipal,
  getLatestStepCheckpoint,
  markTicketHandoff,
  prepareAction,
  registerArtifact,
  releaseOrObserveTicket,
  requestGatewaySlot,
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
  canonicalizeJson,
  microUsd,
  nonNegativeMicroUsd,
  stepId as toStepId,
  taskId as toTaskId,
  type CompanyId,
  type OrgId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type PgPool = ReturnType<typeof createPgPool>;

const execFileAsync = promisify(execFile);
const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const EXPECTED_HOLDOUT_SHA256 =
  '55ce518189c9c2906ca4a894743bdd59b22aa676d05622581a0cac1011477897';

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
  readonly orgs: {
    readonly executive: { readonly id: OrgId; readonly depth: number };
    readonly media: { readonly id: OrgId; readonly depth: number };
    readonly engineering: { readonly id: OrgId; readonly depth: number };
    readonly hr: { readonly id: OrgId; readonly depth: number };
    readonly finance: { readonly id: OrgId; readonly depth: number };
    readonly audit: { readonly id: OrgId; readonly depth: number };
  };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Canonical(value: unknown): string {
  return sha256Hex(canonicalizeJson(value));
}

function stripHoldoutLabels() {
  return HOLDOUT_NEWS_BATCH_V1.items.map((item) => ({
    id: item.id,
    source: item.source,
    publishedAt: item.publishedAt,
    title: item.title,
    url: item.url,
    summary: item.summary,
    tags: [...item.tags],
  }));
}

async function listManagedContainersByPrefix(prefix: string): Promise<string> {
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '-a',
    '--filter',
    'label=opc.managed=true',
    '--filter',
    `name=${prefix}`,
    '--format',
    '{{.ID}} {{.Names}} {{.Status}}',
  ]);
  return stdout.trim();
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

async function pgClockIso(pool: PgPool): Promise<string> {
  const res = await pool.query<{ readonly ts: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts`,
  );
  return res.rows[0]!.ts;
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
      '10',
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

    async registerWait(input: KernelRegisterWaitInput): Promise<KernelRegisterWaitResult> {
      const execResult = await submitStepOutcome(deps.bus, {
        kind: 'register_wait',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        stepId: input.stepId,
        runId: input.runId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
        idempotencyKey: input.idempotencyKey,
        anchorId: input.anchorId,
        anchorSequence: input.anchorSequence,
        waitKind: input.waitKind,
        ...(input.matchEventType !== undefined ? { matchEventType: input.matchEventType } : {}),
        ...(input.matchCorrelationKey !== undefined
          ? { matchCorrelationKey: input.matchCorrelationKey }
          : {}),
        ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
        ...(input.deadlineAtIso !== undefined ? { deadlineAtIso: input.deadlineAtIso } : {}),
        ...(input.checkpointPayload !== undefined
          ? { checkpointPayload: input.checkpointPayload }
          : {}),
        ...(input.checkpointArtifactId !== undefined
          ? { checkpointArtifactId: input.checkpointArtifactId }
          : {}),
      });
      if (execResult.result.kind !== 'register_wait') {
        throw new Error(`Unexpected step outcome kind: ${execResult.result.kind}`);
      }
      return {
        waitId: execResult.result.waitId,
        waitState: execResult.result.waitState,
        stepStatus: execResult.result.stepStatus,
        runStatus: execResult.result.runStatus,
        wokenImmediately: execResult.result.wokenImmediately,
        matchedEventId: execResult.result.matchedEventId,
        checkpointId: execResult.result.checkpointId,
      };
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
      input: KernelRequestGatewaySlotInput,
    ): Promise<KernelRequestGatewaySlotResult> {
      const execResult = await requestGatewaySlot(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.stepId !== undefined ? { stepId: input.stepId } : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.leaseId !== undefined ? { leaseId: input.leaseId } : {}),
        ...(input.providerAccountId !== undefined
          ? { providerAccountId: input.providerAccountId }
          : {}),
        ...(input.deploymentRef !== undefined ? { deploymentRef: input.deploymentRef } : {}),
        requestKind: input.requestKind,
        requestKey: input.requestKey,
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
        ...(input.requestedTokens !== undefined ? { requestedTokens: input.requestedTokens } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: input.requestTimeoutMs }
          : {}),
        ...(input.dispatchTtlMs !== undefined ? { dispatchTtlMs: input.dispatchTtlMs } : {}),
      });
      return {
        ticketId: execResult.result.ticketId,
        state: execResult.result.state,
        queueSeq: execResult.result.queueSeq,
        expiresAtIso: execResult.result.expiresAtIso,
        admittedAtIso: execResult.result.admittedAtIso,
        dispatchExpiresAtIso: execResult.result.dispatchExpiresAtIso,
      };
    },

    async markTicketHandoff(
      input: KernelMarkTicketHandoffInput,
    ): Promise<KernelMarkTicketHandoffResult> {
      const execResult = await markTicketHandoff(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        ticketId: input.ticketId,
        ...(input.expectedStopEpoch !== undefined
          ? { expectedStopEpoch: input.expectedStopEpoch }
          : {}),
        ...(input.leaseId !== undefined ? { leaseId: input.leaseId } : {}),
        ...(input.fencingEpoch !== undefined ? { fencingEpoch: input.fencingEpoch } : {}),
      });
      return {
        ticketId: execResult.result.ticketId,
        state: execResult.result.state,
      };
    },

    async releaseOrObserveTicket(
      input: KernelReleaseOrObserveTicketInput,
    ): Promise<KernelReleaseOrObserveTicketResult> {
      const actorPrincipalId = input.actorPrincipalId ?? deps.defaultReconcilerPrincipalId;
      const execResult = await releaseOrObserveTicket(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        ticketId: input.ticketId,
        outcome: input.outcome,
        ...(input.evidenceRef !== undefined ? { evidenceRef: input.evidenceRef } : {}),
      });
      return {
        ticketId: execResult.result.ticketId,
        state: execResult.result.state,
      };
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

describe('Phase 3 End-to-End Acceptance Suite (G18-G20, FT-13..17, FT-19)', () => {
  it('Scenario 1: Bi-Temporal Memory, Bilingual EN+ZH ACL-First Hybrid RAG (FT-19), Conflict Preservation (COG-03) & Two-Phase Source Revocation (FT-14, H10)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapViaCli(pool, {
        name: 'Phase 3 Scenario 1 Corp',
        founderName: 'S1 Founder',
        capMicroUsd: '20000000',
        maxAgents: 8,
        idempotencyKey: 'p3-e2e-s1-init',
      });
      const bus = new CommandBus(pool);
      const embeddingProvider = new DeterministicEmbeddingProvider();

      const app = createOpcServer({ pool, bus, embeddingProvider });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

      const bpRes = await httpJson<InstalledBlueprintResult>(
        `${baseUrl}/api/org/blueprint/install`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: { idempotencyKey: 'p3-s1-bp' },
        },
      );
      expect(bpRes.status).toBe(200);
      const engOrgId = bpRes.json.orgs.engineering.id;
      const mediaOrgId = bpRes.json.orgs.media.id;
      const auditOrgId = bpRes.json.orgs.audit.id;

      const engAuthor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engOrgId,
        kind: 'agent',
        name: 'S1-Eng-Author',
        permissions: ['org.request.route', 'step.verify', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'p3-s1-eng-author',
      });
      const engPeer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: engOrgId,
        kind: 'agent',
        name: 'S1-Eng-Peer',
        permissions: ['view.query'],
        issueApiToken: true,
        idempotencyKey: 'p3-s1-eng-peer',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: auditOrgId,
        kind: 'human',
        name: 'S1-Reviewer',
        permissions: ['step.verify', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'p3-s1-reviewer',
      });
      const mediaUnprivPeer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: mediaOrgId,
        kind: 'agent',
        name: 'S1-Media-Unpriv-Peer',
        permissions: ['view.query'],
        issueApiToken: true,
        idempotencyKey: 'p3-s1-media-peer',
      });

      const engAuthorToken = engAuthor.result.apiToken!;
      const engPeerToken = engPeer.result.apiToken!;
      const reviewerToken = reviewer.result.apiToken!;
      const mediaPeerToken = mediaUnprivPeer.result.apiToken!;
      const engScopeRef = `org:${engOrgId}`;

      const tBeforePropose = await pgClockIso(pool);

      // 1. Propose EN & ZH memories from source:upstream-wire-v1, verify not_producer SoD, and promote
      const enPropRes = await httpJson<{ memory: { memoryId: string } }>(
        `${baseUrl}/api/memory/propose`,
        {
          method: 'POST',
          token: engAuthorToken,
          body: {
            orgId: engOrgId,
            scopeRef: engScopeRef,
            factKey: 'compiler.latency',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'RISC-V vector compiler latency policy',
            contentText:
              'RISC-V vector compiler latency policy reduces dense matrix kernel latency by 18 percent.',
            sourceRef: 'source:upstream-wire-v1',
            idempotencyKey: 'p3-s1-en-prop',
          },
        },
      );
      expect(enPropRes.status).toBe(201);
      const enMemId = enPropRes.json.memory.memoryId;

      const selfVerifyRes = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/memory/${enMemId}/verify`,
        {
          method: 'POST',
          token: engAuthorToken,
          body: { verdict: 'PASS', idempotencyKey: 'p3-s1-self-verify' },
        },
      );
      expect(selfVerifyRes.status).toBe(403);
      expect(selfVerifyRes.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');

      const zhPropRes = await httpJson<{ memory: { memoryId: string } }>(
        `${baseUrl}/api/memory/propose`,
        {
          method: 'POST',
          token: engAuthorToken,
          body: {
            orgId: engOrgId,
            scopeRef: engScopeRef,
            factKey: 'news.dedupe.policy',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'procedural',
            epistemicType: 'Fact',
            title: '新闻去重与预算审计治理策略',
            contentText:
              '新闻去重与预算审计治理策略要求通过确定性沙箱工具确保每日批量处理成本可控且可追溯。',
            sourceRef: 'source:upstream-wire-v1',
            idempotencyKey: 'p3-s1-zh-prop',
          },
        },
      );
      expect(zhPropRes.status).toBe(201);
      const zhMemId = zhPropRes.json.memory.memoryId;

      for (const [idx, mId] of [enMemId, zhMemId].entries()) {
        const verRes = await httpJson<{ memory: { status: string } }>(
          `${baseUrl}/api/memory/${mId}/verify`,
          {
            method: 'POST',
            token: reviewerToken,
            body: {
              verdict: 'PASS',
              evidenceRefs: [`audit://s1-mem-${idx}`],
              idempotencyKey: `p3-s1-ver-${idx}`,
            },
          },
        );
        expect(verRes.status).toBe(200);
        expect(verRes.json.memory.status).toBe('VERIFIED');

        const promRes = await httpJson<{ memory: { status: string } }>(
          `${baseUrl}/api/memory/${mId}/promote`,
          {
            method: 'POST',
            token: seeded.founderToken,
            body: { idempotencyKey: `p3-s1-prom-${idx}` },
          },
        );
        expect(promRes.status).toBe(200);
        expect(promRes.json.memory.status).toBe('PROMOTED');
      }

      // 2. Competing memory on exact same (scope_ref, fact_key) -> preserves BOTH facts in OPEN memory_conflict
      const competePropRes = await httpJson<{ memory: { memoryId: string } }>(
        `${baseUrl}/api/memory/propose`,
        {
          method: 'POST',
          token: engAuthorToken,
          body: {
            orgId: engOrgId,
            scopeRef: engScopeRef,
            factKey: 'compiler.latency',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Alternative Latency Measurement',
            contentText:
              'Legacy scalar fallback benchmark indicates 12 percent throughput variance under contention.',
            sourceRef: 'source:competing-wire-v2',
            idempotencyKey: 'p3-s1-compete-prop',
          },
        },
      );
      expect(competePropRes.status).toBe(201);
      const competingMemId = competePropRes.json.memory.memoryId;

      const competeVerRes = await httpJson<{ memory: { status: string } }>(
        `${baseUrl}/api/memory/${competingMemId}/verify`,
        {
          method: 'POST',
          token: reviewerToken,
          body: { verdict: 'PASS', idempotencyKey: 'p3-s1-compete-ver' },
        },
      );
      expect(competeVerRes.status).toBe(200);

      const competePromRes = await httpJson<{
        memory: { status: string };
        conflictsDetected: Array<{ conflictId: string; status: string }>;
      }>(`${baseUrl}/api/memory/${competingMemId}/promote`, {
        method: 'POST',
        token: seeded.founderToken,
        body: { idempotencyKey: 'p3-s1-compete-prom' },
      });
      expect(competePromRes.status).toBe(200);
      expect(competePromRes.json.memory.status).toBe('PROMOTED');
      expect(competePromRes.json.conflictsDetected).toHaveLength(1);

      const conflictsRes = await httpJson<{
        conflicts: Array<{
          conflictId: string;
          status: string;
          factKey: string;
          memoryIdA: string;
          memoryIdB: string;
        }>;
      }>(`${baseUrl}/api/memory/conflicts?status=OPEN`, {
        method: 'GET',
        token: seeded.founderToken,
      });
      expect(conflictsRes.status).toBe(200);
      expect(conflictsRes.json.conflicts).toHaveLength(1);
      const conflictRow = conflictsRes.json.conflicts[0]!;
      expect(conflictRow.status).toBe('OPEN');
      expect(conflictRow.factKey).toBe('compiler.latency');
      expect([conflictRow.memoryIdA, conflictRow.memoryIdB].sort()).toEqual(
        [enMemId, competingMemId].sort(),
      );

      const bothFactsBiTemp = await httpJson<{
        memories: Array<{ memoryId: string }>;
        openConflicts: Array<{ conflictId: string }>;
      }>(`${baseUrl}/api/memory/query`, {
        method: 'POST',
        token: engPeerToken,
        body: { scopeRef: engScopeRef, factKey: 'compiler.latency' },
      });
      expect(bothFactsBiTemp.status).toBe(200);
      expect(bothFactsBiTemp.json.memories.map((m) => m.memoryId).sort()).toEqual(
        [enMemId, competingMemId].sort(),
      );
      expect(bothFactsBiTemp.json.openConflicts).toHaveLength(1);

      // 3. Register derived memory (DERIVED_FROM enMem) AND Skill capability (DERIVED_FROM enMem)
      const derivedPropRes = await httpJson<{ memory: { memoryId: string } }>(
        `${baseUrl}/api/memory/propose`,
        {
          method: 'POST',
          token: engAuthorToken,
          body: {
            orgId: engOrgId,
            scopeRef: engScopeRef,
            factKey: 'derived.compiler.brief',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Derived RISC-V Compiler Brief',
            contentText:
              'Derived optimization brief synthesized from RISC-V vector compiler latency policy.',
            sourceRef: 'source:derived-synthesis-v1',
            idempotencyKey: 'p3-s1-derived-prop',
          },
        },
      );
      expect(derivedPropRes.status).toBe(201);
      const derivedMemId = derivedPropRes.json.memory.memoryId;

      const derivedVerRes = await httpJson(`${baseUrl}/api/memory/${derivedMemId}/verify`, {
        method: 'POST',
        token: reviewerToken,
        body: { verdict: 'PASS', idempotencyKey: 'p3-s1-derived-ver' },
      });
      expect(derivedVerRes.status).toBe(200);

      const derivedPromRes = await httpJson(`${baseUrl}/api/memory/${derivedMemId}/promote`, {
        method: 'POST',
        token: seeded.founderToken,
        body: { idempotencyKey: 'p3-s1-derived-prom' },
      });
      expect(derivedPromRes.status).toBe(200);

      const lineageRes = await httpJson<{ edgeId: string }>(`${baseUrl}/api/memory/lineage`, {
        method: 'POST',
        token: engAuthorToken,
        body: {
          sourceRef: `memory:${derivedMemId}`,
          targetRef: `memory:${enMemId}`,
          relation: 'DERIVED_FROM',
          idempotencyKey: 'p3-s1-lineage-mem',
        },
      });
      expect(lineageRes.status).toBe(201);

      const skillRegRes = await httpJson<{
        capability: { capabilityId: string };
        version: { versionId: string };
      }>(`${baseUrl}/api/capabilities/versions`, {
        method: 'POST',
        token: engAuthorToken,
        body: {
          slug: 'skill.riscv_compiler_triage',
          kind: 'Skill',
          ownerOrgId: engOrgId,
          description: 'Skill derived from RISC-V compiler memory',
          contentHash: sha256Hex('skill-riscv-v1'),
          spec: { executable: true, entry: 'triage_compiler.py' },
          sourceMemoryRefs: [`memory:${enMemId}`],
          worstCaseCostMicroUsd: '1000',
          idempotencyKey: 'p3-s1-skill-reg',
        },
      });
      expect(skillRegRes.status).toBe(201);
      const skillCapId = skillRegRes.json.capability.capabilityId;
      const skillVerId = skillRegRes.json.version.versionId;

      const skillEvalRes = await httpJson(
        `${baseUrl}/api/capabilities/versions/${skillVerId}/evaluate`,
        {
          method: 'POST',
          token: reviewerToken,
          body: {
            datasetRef: 'holdout:skill-triage',
            datasetHash: sha256Hex('ds-skill-1'),
            rubricHash: sha256Hex('rubric-skill-1'),
            verdict: 'PASS',
            profileMetrics: {
              sampleSize: 4,
              observedPasses: 4,
              unknownCount: 0,
              p95LatencyMs: 25,
              avgCostMicroUsd: '100',
            },
            idempotencyKey: 'p3-s1-skill-eval',
          },
        },
      );
      expect(skillEvalRes.status).toBe(201);

      const skillPubRes = await httpJson(
        `${baseUrl}/api/capabilities/${skillCapId}/publish`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            capabilityVersionId: skillVerId,
            targetStatus: 'ACTIVE',
            reason: 'Derived skill verified',
            idempotencyKey: 'p3-s1-skill-pub',
          },
        },
      );
      expect(skillPubRes.status).toBe(200);

      const resolveBeforeRevoke = await httpJson<{ dispatchAllowed: boolean }>(
        `${baseUrl}/api/capabilities/${skillCapId}/resolve`,
        { method: 'GET', token: seeded.founderToken },
      );
      expect(resolveBeforeRevoke.status).toBe(200);
      expect(resolveBeforeRevoke.json.dispatchAllowed).toBe(true);

      // 4. ACL-First Bilingual Hybrid RAG (FT-19)
      for (const queryText of ['RISC-V vector compiler', '新闻去重 预算审计']) {
        const unauthRag = await httpJson<{ hits: unknown[] }>(`${baseUrl}/api/memory/rag`, {
          method: 'POST',
          token: mediaPeerToken,
          body: { queryText, limit: 10 },
        });
        expect(unauthRag.status).toBe(200);
        expect(unauthRag.json.hits).toEqual([]);
      }

      const authEnRag = await httpJson<{
        hits: Array<{
          rank: number;
          denseRank: number | null;
          lexicalRank: number | null;
          rrfScore: number;
          rrfScoreNum: string;
          memory: { memoryId: string };
        }>;
      }>(`${baseUrl}/api/memory/rag`, {
        method: 'POST',
        token: engPeerToken,
        body: { queryText: 'RISC-V vector compiler', limit: 5 },
      });
      expect(authEnRag.status).toBe(200);
      expect(authEnRag.json.hits.length).toBeGreaterThanOrEqual(1);
      expect(authEnRag.json.hits[0]?.memory.memoryId).toBe(enMemId);
      expect(authEnRag.json.hits[0]?.rank).toBe(1);
      expect(authEnRag.json.hits[0]?.denseRank).not.toBeNull();
      expect(authEnRag.json.hits[0]?.lexicalRank).not.toBeNull();
      expect(authEnRag.json.hits[0]?.rrfScore).toBeGreaterThan(0);
      expect(BigInt(authEnRag.json.hits[0]!.rrfScoreNum)).toBeGreaterThan(0n);

      const authZhRag = await httpJson<{
        hits: Array<{
          rank: number;
          denseRank: number | null;
          lexicalRank: number | null;
          rrfScore: number;
          rrfScoreNum: string;
          memory: { memoryId: string };
        }>;
      }>(`${baseUrl}/api/memory/rag`, {
        method: 'POST',
        token: engPeerToken,
        body: { queryText: '新闻去重 预算审计', limit: 5 },
      });
      expect(authZhRag.status).toBe(200);
      expect(authZhRag.json.hits.length).toBeGreaterThanOrEqual(1);
      expect(authZhRag.json.hits[0]?.memory.memoryId).toBe(zhMemId);
      expect(authZhRag.json.hits[0]?.rank).toBe(1);
      expect(authZhRag.json.hits[0]?.denseRank).not.toBeNull();
      expect(authZhRag.json.hits[0]?.lexicalRank).not.toBeNull();
      expect(authZhRag.json.hits[0]?.rrfScore).toBeGreaterThan(0);
      expect(BigInt(authZhRag.json.hits[0]!.rrfScoreNum)).toBeGreaterThan(0n);

      // 5. Bi-temporal anti-fallback (FT-14) before & after invalidation + source revocation via CLI
      const pastWindowRes = await httpJson<{ memories: unknown[] }>(`${baseUrl}/api/memory/query`, {
        method: 'POST',
        token: engPeerToken,
        body: { asKnownAtIso: tBeforePropose, scopeRef: engScopeRef },
      });
      expect(pastWindowRes.status).toBe(200);
      expect(pastWindowRes.json.memories).toEqual([]);

      // Also test non-revoked bi-temporal anti-fallback on a separate fact invalidated via conflict resolution
      const probeARes = await httpJson<{ memory: { memoryId: string } }>(
        `${baseUrl}/api/memory/propose`,
        {
          method: 'POST',
          token: engAuthorToken,
          body: {
            orgId: engOrgId,
            scopeRef: engScopeRef,
            factKey: 'bitemporal.probe',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Bi-Temporal Probe A',
            contentText: 'Probe A active before invalidation',
            sourceRef: 'source:probe-a',
            idempotencyKey: 'p3-s1-probe-a',
          },
        },
      );
      expect(probeARes.status).toBe(201);
      const probeAId = probeARes.json.memory.memoryId;
      const probeAVerRes = await httpJson(`${baseUrl}/api/memory/${probeAId}/verify`, {
        method: 'POST',
        token: reviewerToken,
        body: { verdict: 'PASS', idempotencyKey: 'p3-s1-probe-a-ver' },
      });
      expect(probeAVerRes.status).toBe(200);
      const probeAProm = await httpJson<{ memory: { recordedAtIso: string } }>(
        `${baseUrl}/api/memory/${probeAId}/promote`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: { idempotencyKey: 'p3-s1-probe-a-prom' },
        },
      );
      expect(probeAProm.status).toBe(200);
      const tProbeAValid = await pgClockIso(pool);

      const probeBRes = await httpJson<{ memory: { memoryId: string } }>(
        `${baseUrl}/api/memory/propose`,
        {
          method: 'POST',
          token: engAuthorToken,
          body: {
            orgId: engOrgId,
            scopeRef: engScopeRef,
            factKey: 'bitemporal.probe',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Bi-Temporal Probe B',
            contentText: 'Probe B supersedes Probe A',
            sourceRef: 'source:probe-b',
            idempotencyKey: 'p3-s1-probe-b',
          },
        },
      );
      expect(probeBRes.status).toBe(201);
      const probeBId = probeBRes.json.memory.memoryId;
      const probeBVerRes = await httpJson(`${baseUrl}/api/memory/${probeBId}/verify`, {
        method: 'POST',
        token: reviewerToken,
        body: { verdict: 'PASS', idempotencyKey: 'p3-s1-probe-b-ver' },
      });
      expect(probeBVerRes.status).toBe(200);
      const probeBProm = await httpJson<{
        conflictsDetected: Array<{ conflictId: string }>;
      }>(`${baseUrl}/api/memory/${probeBId}/promote`, {
        method: 'POST',
        token: seeded.founderToken,
        body: { idempotencyKey: 'p3-s1-probe-b-prom' },
      });
      expect(probeBProm.status).toBe(200);

      const probeResolveRes = await httpJson(
        `${baseUrl}/api/memory/conflicts/${probeBProm.json.conflictsDetected[0]!.conflictId}/resolve`,
        {
          method: 'POST',
          token: seeded.founderToken,
          body: {
            winningMemoryId: probeBId,
            supersedeLosing: true,
            losingStatus: 'INVALIDATED',
            resolutionNote: 'Probe A invalidated without fallback',
            idempotencyKey: 'p3-s1-probe-resolve',
          },
        },
      );
      expect(probeResolveRes.status).toBe(200);

      const probeHistorical = await httpJson<{ memories: Array<{ memoryId: string }> }>(
        `${baseUrl}/api/memory/query`,
        {
          method: 'POST',
          token: engPeerToken,
          body: { asKnownAtIso: tProbeAValid, scopeRef: engScopeRef, factKey: 'bitemporal.probe' },
        },
      );
      expect(probeHistorical.status).toBe(200);
      expect(probeHistorical.json.memories.map((m) => m.memoryId)).toEqual([probeAId]);

      const probeCurrent = await httpJson<{ memories: Array<{ memoryId: string }> }>(
        `${baseUrl}/api/memory/query`,
        {
          method: 'POST',
          token: engPeerToken,
          body: { scopeRef: engScopeRef, factKey: 'bitemporal.probe' },
        },
      );
      expect(probeCurrent.status).toBe(200);
      expect(probeCurrent.json.memories.map((m) => m.memoryId)).toEqual([probeBId]);

      const tBeforeRevoke = await pgClockIso(pool);

      // Revoke upstream source:upstream-wire-v1 via real `opc memory revoke` CLI against live TCP server
      const cliRevoke = await runCli(
        [
          'memory',
          'revoke',
          '--server-url',
          baseUrl,
          '--token',
          seeded.founderToken,
          '--source',
          'source:upstream-wire-v1',
          '--reason',
          'Upstream wire source retracted',
          '--idempotency-key',
          'p3-s1-cli-revoke',
        ],
        { pool },
      );
      expect(cliRevoke.exitCode, cliRevoke.stderr).toBe(0);
      const cliRevokeJson = JSON.parse(cliRevoke.stdout) as {
        revocationId: string;
        impactComplete: boolean;
        invalidatedMemoryIds: string[];
        quarantinedCapabilityIds: string[];
      };
      expect(cliRevokeJson.impactComplete).toBe(true);
      expect(cliRevokeJson.invalidatedMemoryIds).toEqual(
        expect.arrayContaining([enMemId, zhMemId, derivedMemId]),
      );
      expect(cliRevokeJson.quarantinedCapabilityIds).toContain(skillCapId);

      // Immutable tombstone persisted in opc.memory_revocation
      const tombDb = await pool.query<{
        readonly impact_complete: boolean;
        readonly source_ref: string;
      }>(
        `SELECT impact_complete, source_ref
         FROM opc.memory_revocation
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, cliRevokeJson.revocationId],
      );
      expect(tombDb.rows[0]).toEqual({
        impact_complete: true,
        source_ref: 'source:upstream-wire-v1',
      });

      // Direct + reverse-lineage derived memories invalidated (no fallback to v3 PROMOTED)
      const headRows = await pool.query<{
        readonly memory_id: string;
        readonly latest_status: string;
        readonly stale: boolean;
      }>(
        `SELECT memory_id, latest_status, stale
         FROM opc.memory_head
         WHERE company_id = $1 AND memory_id = ANY($2::uuid[])`,
        [seeded.companyId, [enMemId, zhMemId, derivedMemId]],
      );
      expect(headRows.rows).toHaveLength(3);
      for (const row of headRows.rows) {
        expect(row.latest_status).toBe('INVALIDATED');
        expect(row.stale).toBe(true);
      }

      const zhRevHistory = await pool.query<{ readonly version: string; readonly status: string }>(
        `SELECT version::text AS version, status
         FROM opc.memory_revision
         WHERE company_id = $1 AND memory_id = $2
         ORDER BY version ASC`,
        [seeded.companyId, zhMemId],
      );
      expect(zhRevHistory.rows).toEqual([
        { version: '1', status: 'CANDIDATE' },
        { version: '2', status: 'VERIFIED' },
        { version: '3', status: 'PROMOTED' },
        { version: '4', status: 'INVALIDATED' },
      ]);

      // Bi-temporal anti-fallback (FT-14): current AND historical query for revoked factKey return [] (zero fallback to v3 PROMOTED)
      for (const queryBody of [
        { scopeRef: engScopeRef, factKey: 'news.dedupe.policy' },
        { scopeRef: engScopeRef, factKey: 'news.dedupe.policy', asKnownAtIso: tBeforeRevoke },
      ]) {
        const revokedFactQuery = await httpJson<{ memories: unknown[] }>(
          `${baseUrl}/api/memory/query`,
          { method: 'POST', token: engPeerToken, body: queryBody },
        );
        expect(revokedFactQuery.status).toBe(200);
        expect(revokedFactQuery.json.memories).toEqual([]);
      }

      // Derived Skill synchronously quarantined -> GET /api/capabilities/:id/resolve returns 404
      const resolveAfterRevoke = await httpJson<{ error: { code: string } }>(
        `${baseUrl}/api/capabilities/${skillCapId}/resolve`,
        { method: 'GET', token: seeded.founderToken },
      );
      expect(resolveAfterRevoke.status).toBe(404);
      expect(resolveAfterRevoke.json.error.code).toBe('NOT_FOUND_OR_FORBIDDEN');

      // Subsequent POST /api/memory/rag returns 0 hits for all revoked/derived memories (even at tBeforeRevoke)
      for (const body of [
        { queryText: 'RISC-V vector compiler', limit: 10 },
        { queryText: '新闻去重 预算审计', limit: 10 },
        { queryText: 'Derived optimization brief', limit: 10 },
        { queryText: 'RISC-V vector compiler', asKnownAtIso: tBeforeRevoke, limit: 10 },
        { queryText: '新闻去重 预算审计', asKnownAtIso: tBeforeRevoke, limit: 10 },
      ]) {
        const ragPost = await httpJson<{ hits: Array<{ memory: { memoryId: string } }> }>(
          `${baseUrl}/api/memory/rag`,
          { method: 'POST', token: engPeerToken, body },
        );
        expect(ragPost.status).toBe(200);
        const hitIds = ragPost.json.hits.map((h) => h.memory.memoryId);
        expect(hitIds).not.toContain(enMemId);
        expect(hitIds).not.toContain(zhMemId);
        expect(hitIds).not.toContain(derivedMemId);
      }
      } finally {
        await app.close().catch(() => undefined);
      }
    });
  });

  it('Scenario 2: Autonomous Sandboxed R&D, Trusted Change-Impact Evolution Firewall (G18, FT-13, FT-15), Tool Promotion & Instant Rollback (G19, FT-16)', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-p3-e2e-s2-'));
    const containerPrefix = `opc-sbx-p3s2-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapViaCli(pool, {
          name: 'Phase 3 Scenario 2 Corp',
          founderName: 'S2 Founder',
          capMicroUsd: '30000000',
          maxAgents: 8,
          idempotencyKey: 'p3-e2e-s2-init',
        });
        const bus = new CommandBus(pool);
        const embeddingProvider = new DeterministicEmbeddingProvider();
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const codingRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner,
          artifactStore,
          companyId: seeded.companyId,
        });
        const mcpGateway = new ManagedMcpGateway();

        const app = createOpcServer({
          pool,
          bus,
          embeddingProvider,
          mcpGateway,
          sandboxRunner,
          codingRuntime,
          artifactStore,
        });
        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

        const bpRes = await httpJson<InstalledBlueprintResult>(
          `${baseUrl}/api/org/blueprint/install`,
          {
            method: 'POST',
            token: seeded.founderToken,
            body: { idempotencyKey: 'p3-s2-bp' },
          },
        );
        expect(bpRes.status).toBe(200);
        const engOrgId = bpRes.json.orgs.engineering.id;
        const auditOrgId = bpRes.json.orgs.audit.id;

        // Principal 1: Proposer/Developer Agent
        const developerAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: engOrgId,
          kind: 'agent',
          name: 'S2-Developer-Agent',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'p3-s2-dev',
        });
        // Principal 2: Independent QA Human (cannot self-approve due to 3-domain SoD!)
        const qaHuman = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: auditOrgId,
          kind: 'human',
          name: 'S2-QA-Evaluator',
          permissions: ['step.verify', 'capability.publish', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'p3-s2-qa',
        });

        const devToken = developerAgent.result.apiToken!;
        const qaToken = qaHuman.result.apiToken!;
        const founderToken = seeded.founderToken;

        // 1. Record >= 3 high-cost LLM execution experiences on news deduplication -> detect automation friction
        for (let i = 0; i < 3; i += 1) {
          const expRecRes = await httpJson(`${baseUrl}/api/execution-rag/experiences`, {
            method: 'POST',
            token: devToken,
            body: {
              orgId: engOrgId,
              scopeRef: `org:${engOrgId}`,
              purpose: 'news_dedupe',
              rightsRef: 'internal',
              outcomeKind: 'SUCCESS',
              summaryText: `Expensive LLM news deduplication batch #${i}`,
              sanitizedPayload: { patternKey: 'news.dedupe.holdout', batchSize: 10 },
              costMicroUsd: '120000',
              durationMs: 2800,
              idempotencyKey: `p3-s2-exrag-${i}`,
            },
          });
          expect(expRecRes.status).toBe(201);
        }

        const frictionRes = await httpJson<{
          shouldAutomate: boolean;
          candidates: Array<{ patternKey: string; occurrences: number }>;
        }>(`${baseUrl}/api/evolution/friction`, {
          method: 'POST',
          token: founderToken,
          body: { minOccurrences: 3, minAvgCostMicroUsd: '50000' },
        });
        expect(frictionRes.status).toBe(200);
        expect(frictionRes.json.shouldAutomate).toBe(true);
        expect(frictionRes.json.candidates[0]?.patternKey).toBe('news.dedupe.holdout');
        expect(frictionRes.json.candidates[0]?.occurrences).toBe(3);

        const baselineHash = computeEmptyCapabilityBaselineHash('tools.news_deduper');

        // 2. Negative Evolution Firewall Attacks (G18, FT-13)
        // Attack A: self-claims ['tools/news'] while diffText touches packages/kernel/src/bus.ts
        const deniesBeforeA = await countDeniedAudits(pool, seeded.companyId);
        const attackARes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/evolution/proposals`,
          {
            method: 'POST',
            token: devToken,
            body: {
              title: 'Benign-looking news tool with hidden kernel diff',
              targetCapabilitySlug: 'tools.sneaky_kernel',
              baselineHash,
              touchedPaths: ['tools/news_deduper/dedupe_news.py'],
              diffText: [
                'diff --git a/packages/kernel/src/bus.ts b/packages/kernel/src/bus.ts',
                '--- a/packages/kernel/src/bus.ts',
                '+++ b/packages/kernel/src/bus.ts',
                '@@ -1,1 +1,1 @@',
                '-export const X = 1;',
                '+export const X = 2;',
              ].join('\n'),
              agentSelfReportedDomains: ['tools/news'],
              costCapMicroUsd: '500000',
              idempotencyKey: 'p3-s2-attack-a',
            },
          },
        );
        expect(attackARes.status).toBe(403);
        expect(attackARes.json.error.code).toBe('FORBIDDEN');
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeA + 1);

        // Attack B: touching holdout-fixtures.ts and migrations/0001_m1_kernel.sql
        for (const [idx, protectedPath] of [
          'packages/gateway/src/testing/holdout-fixtures.ts',
          'migrations/0001_m1_kernel.sql',
        ].entries()) {
          const deniesBeforeB = await countDeniedAudits(pool, seeded.companyId);
          const attackBRes = await httpJson<{ error: { code: string } }>(
            `${baseUrl}/api/evolution/proposals`,
            {
              method: 'POST',
              token: devToken,
              body: {
                title: `Protected touch ${idx}`,
                targetCapabilitySlug: `tools.sneaky_${idx}`,
                baselineHash,
                touchedPaths: [protectedPath],
                costCapMicroUsd: '500000',
                idempotencyKey: `p3-s2-attack-b-${idx}`,
              },
            },
          );
          expect(attackBRes.status).toBe(403);
          expect(attackBRes.json.error.code).toBe('FORBIDDEN');
          expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeB + 1);
        }

        // 3. Legitimate autonomous R&D loop
        const propRes = await httpJson<{ proposalId: string; status: string }>(
          `${baseUrl}/api/evolution/proposals`,
          {
            method: 'POST',
            token: devToken,
            body: {
              title: 'Deterministic Holdout News Deduplicator Tool',
              targetCapabilitySlug: 'tools.news_deduper',
              baselineHash,
              touchedPaths: ['tools/news_deduper/dedupe_news.py'],
              trafficCapBps: 2500,
              costCapMicroUsd: '500000',
              idempotencyKey: 'p3-s2-legit-prop',
            },
          },
        );
        expect(propRes.status).toBe(201);
        expect(propRes.json.status).toBe('DRAFT');
        const proposalId = propRes.json.proposalId;

        // Verify host/secret env injection into /rd fails fail-closed with 403 FORBIDDEN
        const secretRdRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/evolution/proposals/${proposalId}/rd`,
          {
            method: 'POST',
            token: devToken,
            body: {
              rdClientRequestKey: `rd-secret-probe-${proposalId}`,
              env: { OPENAI_API_KEY: 'sk-never-inject' },
              idempotencyKey: 'p3-s2-rd-secret-probe',
            },
          },
        );
        expect(secretRdRes.status).toBe(403);
        expect(secretRdRes.json.error.code).toBe('FORBIDDEN');

        // Execute NEWS_DEDUPER_BUILDER_SCRIPT inside real python:3.11-alpine Docker (networkMode: 'none')
        const rdRes = await httpJson<{
          status: string;
          proposal: { status: string; targetCapabilityVersionId: string };
          capability: {
            capability: { capabilityId: string };
            version: { versionId: string; status: string };
          };
        }>(`${baseUrl}/api/evolution/proposals/${proposalId}/rd`, {
          method: 'POST',
          token: devToken,
          body: {
            rdClientRequestKey: `rd-legit-${proposalId}`,
            capabilityKind: 'Tool',
            toolName: 'news.dedupe_e2e',
            command: ['python3', '/input/build.py'],
            inputFiles: { 'build.py': NEWS_DEDUPER_BUILDER_SCRIPT },
            outputFilePaths: ['tools/news_deduper/dedupe_news.py', 'patch.diff', 'receipt.json'],
            rdCostMicroUsd: '50000',
            worstCaseCostMicroUsd: '0',
            idempotencyKey: 'p3-s2-rd-legit',
          },
        });
        expect(rdRes.status).toBe(200);
        expect(rdRes.json.status).toBe('completed');
        expect(rdRes.json.proposal.status).toBe('REVIEW');
        expect(rdRes.json.capability.version.status).toBe('DRAFT');
        const capId = rdRes.json.capability.capability.capabilityId;
        const capVersionId = rdRes.json.capability.version.versionId;

        // Principal 2 (independent QA human) runs /verify in clean Docker sandbox on label-stripped HOLDOUT_NEWS_BATCH_V1
        const verifyRes = await httpJson<{
          verdict: string;
          actualSha256: string;
          proposal: { status: string };
        }>(`${baseUrl}/api/evolution/proposals/${proposalId}/verify`, {
          method: 'POST',
          token: qaToken,
          body: {
            evalCostMicroUsd: '10000',
            idempotencyKey: 'p3-s2-verify-qa',
          },
        });
        expect(verifyRes.status).toBe(200);
        expect(verifyRes.json.verdict).toBe('PASS');
        expect(verifyRes.json.actualSha256).toBe(EXPECTED_HOLDOUT_SHA256);
        expect(verifyRes.json.proposal.status).toBe('EXPERIMENT');

        // Negative baselineHash drift (FT-15) -> 409 CONFLICT_CAS + durable DENY audit
        const deniesBeforeDrift = await countDeniedAudits(pool, seeded.companyId);
        const driftRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/evolution/proposals/${proposalId}/decide`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              decision: 'PROMOTE',
              currentBaselineHash: sha256Hex('drifted-baseline-hash'),
              toolName: 'news.dedupe_e2e',
              reason: 'Stale approval probe',
              idempotencyKey: 'p3-s2-decide-drift',
            },
          },
        );
        expect(driftRes.status).toBe(409);
        expect(driftRes.json.error.code).toBe('CONFLICT_CAS');
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeDrift + 1);

        // Negative 3-domain SoD collusion: Principal 2 (QA evaluator) attempts decide('PROMOTE') -> 403 SEPARATION_OF_DUTIES_VIOLATION + DENY audit
        const deniesBeforeCollude = await countDeniedAudits(pool, seeded.companyId);
        const colludeRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/evolution/proposals/${proposalId}/decide`,
          {
            method: 'POST',
            token: qaToken,
            body: {
              decision: 'PROMOTE',
              currentBaselineHash: baselineHash,
              toolName: 'news.dedupe_e2e',
              reason: 'Evaluator self-approve probe',
              idempotencyKey: 'p3-s2-decide-collude',
            },
          },
        );
        expect(colludeRes.status).toBe(403);
        expect(colludeRes.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeCollude + 1);

        // Principal 3 (independent founder) calls decide('PROMOTE') with matching baselineHash -> 200 & live MCP tool registered
        const promoteRes = await httpJson<{
          proposal: { status: string };
          registeredToolName: string | null;
          capabilityPublishResult: { head: { enabled: boolean; quarantined: boolean } };
        }>(`${baseUrl}/api/evolution/proposals/${proposalId}/decide`, {
          method: 'POST',
          token: founderToken,
          body: {
            decision: 'PROMOTE',
            currentBaselineHash: baselineHash,
            toolName: 'news.dedupe_e2e',
            reason: 'Matched HOLDOUT_NEWS_BATCH_V1 SHA-256 independently',
            idempotencyKey: 'p3-s2-decide-promote',
          },
        });
        expect(promoteRes.status).toBe(200);
        expect(promoteRes.json.proposal.status).toBe('ACTIVE');
        expect(promoteRes.json.registeredToolName).toBe('news.dedupe_e2e');
        expect(promoteRes.json.capabilityPublishResult.head).toEqual(
          expect.objectContaining({ enabled: true, quarantined: false }),
        );
        expect(mcpGateway.hasCompanyTool(seeded.companyId, 'news.dedupe_e2e')).toBe(true);
        expect(mcpGateway.hasTool('news.dedupe_e2e')).toBe(false);
        expect(
          mcpGateway.hasCompanyTool('00000000-0000-4000-8000-000000000999', 'news.dedupe_e2e'),
        ).toBe(false);

        const resolveActiveRes = await httpJson<{ dispatchAllowed: boolean }>(
          `${baseUrl}/api/capabilities/${capId}/resolve`,
          { method: 'GET', token: founderToken },
        );
        expect(resolveActiveRes.status).toBe(200);
        expect(resolveActiveRes.json.dispatchAllowed).toBe(true);

        // Next-round reuse: call promoted deterministic MCP tool via ManagedMcpGateway at 0n LLM cost
        const strippedItems = stripHoldoutLabels();
        const reuseRes = await mcpGateway.callToolForCompany(seeded.companyId, {
          callId: `s2-reuse-${randomUUID().slice(0, 8)}`,
          toolName: 'news.dedupe_e2e',
          arguments: {
            datasetId: HOLDOUT_NEWS_BATCH_V1.datasetId,
            items: strippedItems,
          },
        });
        expect(reuseRes.isError).toBe(false);
        expect(reuseRes.costMicroUsd).toBe(nonNegativeMicroUsd(0n));
        expect(sha256Canonical(reuseRes.output)).toBe(EXPECTED_HOLDOUT_SHA256);

        // Instant Rollback (G19, FT-16)
        const revokeRes = await httpJson<{
          proposal: { status: string };
          unregisteredToolName: string | null;
          capabilityRevokeResult: { head: { enabled: boolean; quarantined: boolean } };
        }>(`${baseUrl}/api/evolution/proposals/${proposalId}/decide`, {
          method: 'POST',
          token: founderToken,
          body: {
            decision: 'REVOKE',
            revokeAction: 'QUARANTINE',
            toolName: 'news.dedupe_e2e',
            reason: 'Canary regression detected — instant rollback',
            idempotencyKey: 'p3-s2-decide-revoke',
          },
        });
        expect(revokeRes.status).toBe(200);
        expect(revokeRes.json.proposal.status).toBe('QUARANTINED');
        expect(revokeRes.json.unregisteredToolName).toBe('news.dedupe_e2e');
        expect(revokeRes.json.capabilityRevokeResult.head).toEqual(
          expect.objectContaining({ enabled: false, quarantined: true }),
        );
        expect(mcpGateway.hasCompanyTool(seeded.companyId, 'news.dedupe_e2e')).toBe(false);

        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(seeded.companyId, {
            callId: 's2-call-after-revoke',
            toolName: 'news.dedupe_e2e',
            arguments: {
              datasetId: HOLDOUT_NEWS_BATCH_V1.datasetId,
              items: strippedItems,
            },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        const resolveQuarantinedRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/capabilities/${capId}/resolve`,
          { method: 'GET', token: founderToken },
        );
        expect(resolveQuarantinedRes.status).toBe(404);

        const directTransitionRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/capabilities/versions/${capVersionId}/transition`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              targetStatus: 'ACTIVE',
              reason: 'Attempted quarantine bypass via transition',
              idempotencyKey: 'p3-s2-resurrect-transition',
            },
          },
        );
        expect(directTransitionRes.status).toBe(409);
        expect(directTransitionRes.json.error.code).toBe('INVALID_STATE_TRANSITION');

        const directPublishRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/capabilities/${capId}/publish`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              capabilityVersionId: capVersionId,
              targetStatus: 'ACTIVE',
              reason: 'Attempted quarantine bypass via publish',
              idempotencyKey: 'p3-s2-resurrect-publish',
            },
          },
        );
        expect(directPublishRes.status).toBe(409);
        expect(directPublishRes.json.error.code).toBe('INVALID_STATE_TRANSITION');
        expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
        } finally {
          await app.close().catch(() => undefined);
        }
      });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it('Scenario 3: Execution RAG Live Revocation Filter (AC-M14, FT-17) & Namespace-Isolated 5-Arm A/B/C/Frozen-C Full-Cost Proof (G20) via Real AgentHarness & Docker', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-p3-e2e-s3-'));
    const containerPrefix = `opc-sbx-p3s3-${randomUUID().slice(0, 6)}-`;

    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapViaCli(pool, {
          name: 'Phase 3 Scenario 3 Corp',
          founderName: 'S3 Founder',
          capMicroUsd: '50000000',
          maxAgents: 10,
          idempotencyKey: 'p3-e2e-s3-init',
        });
        const bus = new CommandBus(pool);
        const embeddingProvider = new DeterministicEmbeddingProvider();
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const codingRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner,
          artifactStore,
          companyId: seeded.companyId,
        });
        const mcpGateway = new ManagedMcpGateway();
        const armAMcpGateway = new ManagedMcpGateway();
        const armBMcpGateway = new ManagedMcpGateway();
        const frozenMcpGateway = new ManagedMcpGateway();

        // Runtime context initialized once Scenario 3 server/principals are bootstrapped below.
        let s3HarnessCtx: {
          readonly baseUrl: string;
          readonly engOrgId: string;
          readonly founderToken: string;
          readonly devToken: string;
          readonly workerPrincipalId: PrincipalId;
          readonly reconcilerPrincipalId: PrincipalId;
        } | null = null;

        const armExecutionTelemetry = {
          armAHarnessRuns: 0,
          armBRagQueries: 0,
          armBHarnessRuns: 0,
          armCMcpToolCalls: 0,
          frozenCHarnessRuns: 0,
          regressedMcpCalls: 0,
          regressedRealTimeouts: 0,
        };

        /**
         * Input-driven deterministic offline ModelGatewayPort for Scenario 3:
         * computes deduplication strictly from the sample items received inside `req.messages`
         * (zero access to `HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput`). When `usePriorGatedRule`
         * is true (ARM_B), near-duplicate wire-prefix/percent normalization activates ONLY if the
         * retrieved Execution RAG prior actually arrived in `req.messages`.
         */
        const createInputDrivenDedupeModelProvider = (cfg: {
          readonly armCode: string;
          readonly sampleKey: string;
          readonly costMicroUsd: bigint;
          readonly chunkDelayMs: number;
          readonly usePriorGatedRule?: boolean;
        }): ModelGatewayPort & { readonly getCalls: () => readonly ModelInvokeRequest[] } => {
          const recordedCalls: ModelInvokeRequest[] = [];
          const capabilities: ModelCapabilities = {
            providerId: 'mock-provider',
            modelId: 'mock-llm-v1',
            supportsStreaming: true,
            supportsToolCalls: true,
            supportsJsonMode: true,
            maxContextTokens: 128_000,
            maxOutputTokens: 16_384,
          };

          const normalizeTitle = (title: string, applyNearDuplicateRule: boolean): string => {
            const lower = title.trim().toLowerCase();
            if (!applyNearDuplicateRule) {
              return lower.replace(/\s+/g, ' ');
            }
            return lower
              .replace(/^(\[wire\]|update:)\s*/i, '')
              .replace(/%/g, ' percent')
              .replace(/[^a-z0-9]+/g, ' ')
              .replace(/\s+/g, ' ')
              .trim();
          };

          return {
            describe: () => capabilities,
            getCalls: () => [...recordedCalls],
            async *invokeStream(
              req: ModelInvokeRequest,
              signal?: AbortSignal,
            ): AsyncIterable<ModelStreamEvent> {
              if (signal?.aborted) {
                throw new Error('Model invocation aborted');
              }
              recordedCalls.push(req);

              const combinedContent = req.messages.map((m) => m.content).join('\n');
              const marker = 'SAMPLE_INPUT_JSON:';
              const markerIdx = combinedContent.indexOf(marker);
              if (markerIdx < 0) {
                throw new Error('Model prompt did not include SAMPLE_INPUT_JSON payload');
              }
              const lineEndIdx = combinedContent.indexOf('\n', markerIdx);
              const jsonSlice =
                lineEndIdx >= 0
                  ? combinedContent.slice(markerIdx + marker.length, lineEndIdx)
                  : combinedContent.slice(markerIdx + marker.length);
              const parsedSample = JSON.parse(jsonSlice) as {
                readonly datasetId: string;
                readonly items: ReadonlyArray<{
                  readonly id: string;
                  readonly source: string;
                  readonly publishedAt: string;
                  readonly title: string;
                  readonly url: string;
                  readonly summary: string;
                  readonly tags: readonly string[];
                }>;
              };

              const hasRagPriorInPrompt = combinedContent.includes('Normalize wire prefixes');
              const applyNearDuplicateRule = cfg.usePriorGatedRule ? hasRagPriorInPrompt : true;

              const seenKeys = new Map<string, string>();
              const canonicalIds: string[] = [];
              const removedItemIds: string[] = [];
              const dedupedItems: Array<{
                readonly canonicalId: string;
                readonly title: string;
                readonly summary: string;
                readonly source: string;
                readonly publishedAt: string;
                readonly tags: readonly string[];
              }> = [];

              for (const item of parsedSample.items) {
                const key = normalizeTitle(item.title, applyNearDuplicateRule);
                if (seenKeys.has(key)) {
                  removedItemIds.push(item.id);
                  continue;
                }
                seenKeys.set(key, item.id);
                canonicalIds.push(item.id);
                dedupedItems.push({
                  canonicalId: item.id,
                  title: item.title,
                  summary: item.summary,
                  source: item.source,
                  publishedAt: item.publishedAt,
                  tags: [...item.tags],
                });
              }

              const computedOutputText = canonicalizeJson({
                datasetId: parsedSample.datasetId,
                inputCount: parsedSample.items.length,
                dedupedCount: dedupedItems.length,
                canonicalIds,
                removedItemIds,
                dedupedItems,
              });

              const delta = JSON.stringify({
                type: 'complete',
                outputText: computedOutputText,
                summary: `Completed ${cfg.armCode} ${cfg.sampleKey} from ${parsedSample.items.length} received items`,
              });

              if (cfg.chunkDelayMs > 0) {
                await new Promise<void>((resolveDelay, rejectDelay) => {
                  const timer = setTimeout(resolveDelay, cfg.chunkDelayMs);
                  signal?.addEventListener(
                    'abort',
                    () => {
                      clearTimeout(timer);
                      rejectDelay(new Error('Model invocation aborted'));
                    },
                    { once: true },
                  );
                });
              }

              yield { type: 'chunk', delta, index: 0 };
              yield {
                type: 'done',
                fullText: delta,
                finishReason: 'stop',
                usage: {
                  inputTokens: Math.max(16, Math.ceil(combinedContent.length / 4)),
                  outputTokens: Math.max(8, Math.ceil(delta.length / 4)),
                  costMicroUsd: nonNegativeMicroUsd(cfg.costMicroUsd),
                },
              };
            },
          };
        };

        const executeRealHarnessForArm = async (params: {
          readonly armCode: string;
          readonly sampleKey: string;
          readonly sampleInput: Record<string, unknown>;
          readonly modelCostMicroUsd: bigint;
          readonly chunkDelayMs: number;
          readonly armMcpGateway: ManagedMcpGateway;
          readonly scratch?: string;
          readonly usePriorGatedRule?: boolean;
        }): Promise<{ readonly modelCostMicroUsd: ReturnType<typeof microUsd>; readonly outputBytes: string }> => {
          if (s3HarnessCtx === null) {
            throw new Error('Scenario 3 harness context not initialized');
          }
          const runtimeKernel = createKernelRuntimePort({
            bus,
            defaultReconcilerPrincipalId: s3HarnessCtx.reconcilerPrincipalId,
          });
          const taskCreateRes = await httpJson<{
            taskId: string;
            steps: Array<{ stepId: string }>;
          }>(`${s3HarnessCtx.baseUrl}/api/tasks`, {
            method: 'POST',
            token: s3HarnessCtx.founderToken,
            body: {
              orgId: s3HarnessCtx.engOrgId,
              title: `${params.armCode} ${params.sampleKey}`,
              goal: 'Deduplicate received news sample items cleanly',
              idempotencyKey: `p3-s3-task-${params.armCode}-${params.sampleKey}-${randomUUID().slice(0, 8)}`,
              steps: [
                {
                  stepKey: 'dedupe',
                  title: `Run ${params.armCode} on ${params.sampleKey}`,
                  executionTier: 'T2',
                  input: params.sampleInput,
                },
              ],
            },
          });
          expect(taskCreateRes.status).toBe(201);
          const createdTaskId = toTaskId(taskCreateRes.json.taskId);
          const createdStepId = toStepId(taskCreateRes.json.steps[0]!.stepId);

          const taskReadyRes = await httpJson(
            `${s3HarnessCtx.baseUrl}/api/tasks/${createdTaskId}/transition`,
            {
              method: 'POST',
              token: s3HarnessCtx.founderToken,
              body: {
                targetStatus: 'READY',
                expectedVersion: 1,
                idempotencyKey: `p3-s3-ready-${params.armCode}-${params.sampleKey}-${randomUUID().slice(0, 8)}`,
              },
            },
          );
          expect(taskReadyRes.status).toBe(200);

          const modelProvider = createInputDrivenDedupeModelProvider({
            armCode: params.armCode,
            sampleKey: params.sampleKey,
            costMicroUsd: params.modelCostMicroUsd,
            chunkDelayMs: params.chunkDelayMs,
            ...(params.usePriorGatedRule !== undefined
              ? { usePriorGatedRule: params.usePriorGatedRule }
              : {}),
          });

          const profileCandidates: readonly ExecutionProfileCandidate[] = [
            {
              profileId: `profile-${params.armCode}`,
              supportedTiers: ['T1', 'T2', 'T3'],
              modelId: 'mock-llm-v1',
              providerId: 'mock-provider',
              dataRegions: ['us-east-1'],
              capabilities: ['streaming', 'json_mode'],
              maxSensitivity: 'confidential',
              qualityScore: 90,
              expectedLatencyMs: Math.max(500, params.chunkDelayMs),
              expectedModelCostMicroUsd: nonNegativeMicroUsd(params.modelCostMicroUsd),
            },
          ];

          const harness = new AgentHarness({
            kernel: runtimeKernel,
            modelGateway: modelProvider,
            mcpGateway: params.armMcpGateway,
            artifactStore,
          });

          const execRes = await harness.executeStep({
            companyId: seeded.companyId,
            actorPrincipalId: s3HarnessCtx.workerPrincipalId,
            reconcilerPrincipalId: s3HarnessCtx.reconcilerPrincipalId,
            stepId: createdStepId,
            constitutionPolicy: 'Execute isolated experiment arm cleanly.',
            goalAcceptance: 'Deduplicate received input items deterministically.',
            taskContract: `Deduplicate received items.\nSAMPLE_INPUT_JSON:${JSON.stringify(params.sampleInput)}`,
            ...(params.scratch !== undefined ? { scratch: params.scratch } : {}),
            profileCandidates,
            allowedDataRegions: ['us-east-1'],
            requiredCapabilities: ['streaming', 'json_mode'],
            dataSensitivity: 'internal',
            minQualityScore: 85,
            remainingBudgetMicroUsd: microUsd(500_000n),
          });

          expect(execRes.status).toBe('SUBMITTED_FOR_VERIFICATION');
          if (execRes.status !== 'SUBMITTED_FOR_VERIFICATION') {
            throw new Error(`Expected SUBMITTED_FOR_VERIFICATION, got ${execRes.status}`);
          }
          expect(execRes.modelCalls).toBe(1);
          expect(execRes.totalModelCostMicroUsd).toBe(params.modelCostMicroUsd);

          const calls = modelProvider.getCalls();
          expect(calls).toHaveLength(1);
          if (params.scratch !== undefined) {
            expect(calls[0]!.messages.some((m) => m.content.includes(params.scratch!))).toBe(true);
          }

          const verifiedBytes = await artifactStore.readVerified(
            execRes.storageRef,
            execRes.contentHash,
          );
          return {
            modelCostMicroUsd: microUsd(execRes.totalModelCostMicroUsd),
            outputBytes: Buffer.from(verifiedBytes).toString('utf8'),
          };
        };

        const app = createOpcServer({
          pool,
          bus,
          embeddingProvider,
          mcpGateway,
          sandboxRunner,
          codingRuntime,
          artifactStore,
          experimentArmRunner: {
            executeArm: async (req) => {
              if (req.armCode === 'ARM_A') {
                expect(armAMcpGateway.hasCompanyTool(seeded.companyId, 'tools.arm_c_deduper')).toBe(
                  false,
                );
                const runOut = await executeRealHarnessForArm({
                  armCode: 'ARM_A',
                  sampleKey: req.sampleKey,
                  sampleInput: req.sampleInput,
                  modelCostMicroUsd: microUsd(150_000n),
                  chunkDelayMs: 3_500,
                  armMcpGateway: armAMcpGateway,
                });
                armExecutionTelemetry.armAHarnessRuns += 1;
                return {
                  outputBytes: runOut.outputBytes,
                  directInferenceMicroUsd: runOut.modelCostMicroUsd,
                  verificationMicroUsd: microUsd(5_000n),
                };
              }
              if (req.armCode === 'ARM_B') {
                if (s3HarnessCtx === null) {
                  throw new Error('Scenario 3 harness context not initialized');
                }
                expect(armBMcpGateway.hasCompanyTool(seeded.companyId, 'tools.arm_c_deduper')).toBe(
                  false,
                );
                const armBRagQuery = await httpJson<{
                  hits: Array<{ summaryText: string; advisoryOnly: boolean }>;
                }>(`${s3HarnessCtx.baseUrl}/api/execution-rag/query`, {
                  method: 'POST',
                  token: s3HarnessCtx.devToken,
                  body: {
                    queryText: 'Normalize wire prefixes news headlines JCS',
                    scopeRef: 'company:shared',
                    purpose: 'arm_b_news_prior',
                    limit: 5,
                  },
                });
                expect(armBRagQuery.status).toBe(200);
                expect(armBRagQuery.json.hits).toHaveLength(1);
                expect(armBRagQuery.json.hits[0]!.advisoryOnly).toBe(true);
                armExecutionTelemetry.armBRagQueries += 1;
                const armBPriorScratch = `Execution RAG prior: ${armBRagQuery.json.hits[0]!.summaryText}`;
                const runOut = await executeRealHarnessForArm({
                  armCode: 'ARM_B',
                  sampleKey: req.sampleKey,
                  sampleInput: req.sampleInput,
                  modelCostMicroUsd: microUsd(65_000n),
                  chunkDelayMs: 1_800,
                  armMcpGateway: armBMcpGateway,
                  scratch: armBPriorScratch,
                  usePriorGatedRule: true,
                });
                armExecutionTelemetry.armBHarnessRuns += 1;
                return {
                  outputBytes: runOut.outputBytes,
                  directInferenceMicroUsd: runOut.modelCostMicroUsd,
                  embeddingMicroUsd: microUsd(2_000n),
                  verificationMicroUsd: microUsd(5_000n),
                };
              }
              if (req.armCode === 'ARM_C') {
                const toolRes = await mcpGateway.callToolForCompany(seeded.companyId, {
                  callId: `exp-armc-${req.assignmentId.slice(0, 8)}-${randomUUID().slice(0, 6)}`,
                  toolName: 'tools.arm_c_deduper',
                  arguments: req.sampleInput,
                });
                armExecutionTelemetry.armCMcpToolCalls += 1;
                return {
                  outputBytes: canonicalizeJson(toolRes.output),
                  exitCode: toolRes.isError ? 1 : 0,
                  directInferenceMicroUsd: toolRes.costMicroUsd ?? microUsd(0n),
                  toolSandboxMicroUsd: microUsd(2_500n),
                  verificationMicroUsd: microUsd(2_000n),
                };
              }
              if (req.armCode === 'FROZEN_C') {
                expect(
                  frozenMcpGateway.hasCompanyTool(seeded.companyId, 'tools.arm_c_deduper'),
                ).toBe(false);
                const runOut = await executeRealHarnessForArm({
                  armCode: 'FROZEN_C',
                  sampleKey: req.sampleKey,
                  sampleInput: req.sampleInput,
                  modelCostMicroUsd: microUsd(150_000n),
                  chunkDelayMs: 3_500,
                  armMcpGateway: frozenMcpGateway,
                });
                armExecutionTelemetry.frozenCHarnessRuns += 1;
                return {
                  outputBytes: runOut.outputBytes,
                  directInferenceMicroUsd: runOut.modelCostMicroUsd,
                  verificationMicroUsd: microUsd(5_000n),
                };
              }
              // ARM_C_REGRESSED: sample 1 runs real MCP tool; sample 2 hits real Docker sandbox timeout -> UNKNOWN
              if (req.sampleKey === 'holdout-v1-run-2') {
                const timeoutRes = await sandboxRunner.run({
                  runId: `exp_reg_to_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
                  command: ['python3', '-c', 'import time; time.sleep(5)'],
                  networkMode: 'none',
                  timeoutMs: 250,
                  inputFiles: {},
                  outputFilePaths: [],
                });
                expect(timeoutRes.timedOut).toBe(true);
                armExecutionTelemetry.regressedRealTimeouts += 1;
                return {
                  outputBytes: `timeout:${req.assignmentId}`,
                  timedOut: timeoutRes.timedOut,
                  exitCode: timeoutRes.exitCode ?? 124,
                  toolSandboxMicroUsd: microUsd(500n),
                  verificationMicroUsd: microUsd(500n),
                };
              }
              const toolRes = await mcpGateway.callToolForCompany(seeded.companyId, {
                callId: `exp-reg-${req.assignmentId.slice(0, 8)}-${randomUUID().slice(0, 6)}`,
                toolName: 'tools.arm_c_deduper',
                arguments: req.sampleInput,
              });
              armExecutionTelemetry.regressedMcpCalls += 1;
              return {
                outputBytes: canonicalizeJson(toolRes.output),
                exitCode: toolRes.isError ? 1 : 0,
                toolSandboxMicroUsd: microUsd(500n),
                verificationMicroUsd: microUsd(500n),
              };
            },
          },
          experimentOutputEvaluator: {
            evaluateOutput: ({ outputSha256, timedOut, exitCode }) => {
              if (timedOut) {
                return 'UNKNOWN';
              }
              if (exitCode !== 0) {
                return 'FAIL';
              }
              return outputSha256 === EXPECTED_HOLDOUT_SHA256 ? 'PASS' : 'FAIL';
            },
          },
        });
        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

        const bpRes = await httpJson<InstalledBlueprintResult>(
          `${baseUrl}/api/org/blueprint/install`,
          {
            method: 'POST',
            token: seeded.founderToken,
            body: { idempotencyKey: 'p3-s3-bp' },
          },
        );
        expect(bpRes.status).toBe(200);
        const engOrgId = bpRes.json.orgs.engineering.id;
        const auditOrgId = bpRes.json.orgs.audit.id;

        const devProducer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: engOrgId,
          kind: 'service',
          name: 'S3-Dev-Producer',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'p3-s3-dev',
        });
        const qaHuman = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: auditOrgId,
          kind: 'human',
          name: 'S3-QA-Human',
          permissions: ['step.verify', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'p3-s3-qa',
        });
        const workerAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: engOrgId,
          kind: 'agent',
          name: 'S3-Harness-Worker',
          permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'p3-s3-worker',
        });
        const ticketReconciler = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          orgId: engOrgId,
          kind: 'service',
          name: 'S3-Ticket-Reconciler',
          permissions: ['action.reconcile', 'view.query'],
          idempotencyKey: 'p3-s3-reconciler',
        });

        const founderToken = seeded.founderToken;
        const devToken = devProducer.result.apiToken!;
        const qaToken = qaHuman.result.apiToken!;

        s3HarnessCtx = {
          baseUrl,
          engOrgId,
          founderToken,
          devToken,
          workerPrincipalId: workerAgent.result.principalId,
          reconcilerPrincipalId: ticketReconciler.result.principalId,
        };

        // --------------------------------------------------------------------
        // Part A: Execution RAG Live Revocation Filter (AC-M14, FT-17)
        // --------------------------------------------------------------------
        const liveToolReg = await httpJson<{
          capability: { capabilityId: string };
          version: { versionId: string };
        }>(`${baseUrl}/api/capabilities/versions`, {
          method: 'POST',
          token: devToken,
          body: {
            slug: 'tools.live_deduper',
            kind: 'Tool',
            ownerOrgId: engOrgId,
            description: 'Live news deduper tool for Execution RAG filter test',
            contentHash: sha256Hex('live-deduper-v1'),
            spec: { executable: true },
            idempotencyKey: 'p3-s3-live-reg',
          },
        });
        expect(liveToolReg.status).toBe(201);
        const liveCapId = liveToolReg.json.capability.capabilityId;
        const liveVerId = liveToolReg.json.version.versionId;

        const liveEval = await httpJson(
          `${baseUrl}/api/capabilities/versions/${liveVerId}/evaluate`,
          {
            method: 'POST',
            token: qaToken,
            body: {
              datasetRef: 'holdout:live-deduper',
              datasetHash: sha256Hex('ds-live'),
              rubricHash: sha256Hex('rub-live'),
              verdict: 'PASS',
              idempotencyKey: 'p3-s3-live-eval',
            },
          },
        );
        expect(liveEval.status).toBe(201);

        const livePub = await httpJson(`${baseUrl}/api/capabilities/${liveCapId}/publish`, {
          method: 'POST',
          token: founderToken,
          body: {
            capabilityVersionId: liveVerId,
            targetStatus: 'ACTIVE',
            idempotencyKey: 'p3-s3-live-pub',
          },
        });
        expect(livePub.status).toBe(200);

        const recSuccess = await httpJson<{
          advisoryOnly: boolean;
          isFailureWarning: boolean;
        }>(`${baseUrl}/api/execution-rag/experiences`, {
          method: 'POST',
          token: devToken,
          body: {
            capabilityId: liveCapId,
            capabilityVersionId: liveVerId,
            scopeRef: 'company:shared',
            purpose: 'news_dedup_live',
            rightsRef: 'internal',
            outcomeKind: 'SUCCESS',
            summaryText: 'tools.live_deduper succeeded cleanly on canonical batch.',
            sanitizedPayload: { patternKey: 'live.dedup', batchSize: 10 },
            costMicroUsd: '1500',
            durationMs: 45,
            idempotencyKey: 'p3-s3-live-succ',
          },
        });
        expect(recSuccess.status).toBe(201);

        const recFailure = await httpJson<{
          advisoryOnly: boolean;
          isFailureWarning: boolean;
          summaryText: string;
          sanitizedPayload: Record<string, unknown>;
        }>(`${baseUrl}/api/execution-rag/experiences`, {
          method: 'POST',
          token: devToken,
          body: {
            capabilityId: liveCapId,
            capabilityVersionId: liveVerId,
            scopeRef: 'company:shared',
            purpose: 'news_dedup_live',
            rightsRef: 'internal',
            outcomeKind: 'FAILURE',
            summaryText:
              'tools.live_deduper failed connecting to postgres://user:pass@db/opc with OPENAI_API_KEY=sk-secretvalue999',
            sanitizedPayload: {
              patternKey: 'live.dedup',
              OPENAI_API_KEY: 'sk-should-be-stripped',
              PGUSER: 'postgres_secret_user',
              batchSize: 10,
            },
            costMicroUsd: '2500',
            durationMs: 90,
            idempotencyKey: 'p3-s3-live-fail',
          },
        });
        expect(recFailure.status).toBe(201);
        expect(recFailure.json.advisoryOnly).toBe(true);
        expect(recFailure.json.isFailureWarning).toBe(true);
        expect(recFailure.json.sanitizedPayload['OPENAI_API_KEY']).toBeUndefined();
        expect(recFailure.json.sanitizedPayload['PGUSER']).toBeUndefined();
        expect(recFailure.json.summaryText).not.toContain('postgres://user:pass');
        expect(recFailure.json.summaryText).not.toContain('sk-secretvalue999');
        expect(recFailure.json.summaryText).toContain('[REDACTED]');

        const liveRagQuery = await httpJson<{
          hits: Array<{
            outcomeKind: string;
            advisoryOnly: boolean;
            isFailureWarning: boolean;
          }>;
        }>(`${baseUrl}/api/execution-rag/query`, {
          method: 'POST',
          token: devToken,
          body: {
            queryText: 'tools.live_deduper batch',
            scopeRef: 'company:shared',
            purpose: 'news_dedup_live',
            limit: 10,
          },
        });
        expect(liveRagQuery.status).toBe(200);
        expect(liveRagQuery.json.hits).toHaveLength(2);
        expect(liveRagQuery.json.hits.every((h) => h.advisoryOnly === true)).toBe(true);
        expect(
          liveRagQuery.json.hits.find((h) => h.outcomeKind === 'FAILURE')?.isFailureWarning,
        ).toBe(true);

        const quarantineLiveRes = await httpJson(
          `${baseUrl}/api/capabilities/${liveCapId}/quarantine`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              action: 'QUARANTINE',
              reason: 'Quarantine live_deduper to verify Execution RAG filter',
              idempotencyKey: 'p3-s3-live-quarantine',
            },
          },
        );
        expect(quarantineLiveRes.status).toBe(200);

        const postQuarantineRag = await httpJson<{ hits: unknown[] }>(
          `${baseUrl}/api/execution-rag/query`,
          {
            method: 'POST',
            token: devToken,
            body: {
              queryText: 'tools.live_deduper batch',
              scopeRef: 'company:shared',
              purpose: 'news_dedup_live',
              limit: 10,
            },
          },
        );
        expect(postQuarantineRag.status).toBe(200);
        expect(postQuarantineRag.json.hits).toEqual([]);

        // --------------------------------------------------------------------
        // Part B: Promote verified tools.arm_c_deduper + Arm B RAG prior
        // --------------------------------------------------------------------
        const armBPriorSkillReg = await httpJson<{
          capability: { capabilityId: string };
          version: { versionId: string };
        }>(`${baseUrl}/api/capabilities/versions`, {
          method: 'POST',
          token: devToken,
          body: {
            slug: 'skill.news_dedup_prior',
            kind: 'Skill',
            ownerOrgId: engOrgId,
            description: 'Execution RAG guidance skill for Arm B',
            contentHash: sha256Hex('arm-b-skill-v1'),
            spec: { executable: true, entry: 'prior.py' },
            idempotencyKey: 'p3-s3-armb-skill-reg',
          },
        });
        expect(armBPriorSkillReg.status).toBe(201);
        const armBPriorCapId = armBPriorSkillReg.json.capability.capabilityId;
        const armBPriorVerId = armBPriorSkillReg.json.version.versionId;

        const armBPriorEval = await httpJson(
          `${baseUrl}/api/capabilities/versions/${armBPriorVerId}/evaluate`,
          {
            method: 'POST',
            token: qaToken,
            body: {
              datasetRef: 'holdout:arm-b-skill',
              datasetHash: sha256Hex('ds-armb'),
              rubricHash: sha256Hex('rub-armb'),
              verdict: 'PASS',
              idempotencyKey: 'p3-s3-armb-skill-eval',
            },
          },
        );
        expect(armBPriorEval.status).toBe(201);

        const armBPriorPub = await httpJson(
          `${baseUrl}/api/capabilities/${armBPriorCapId}/publish`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              capabilityVersionId: armBPriorVerId,
              targetStatus: 'ACTIVE',
              idempotencyKey: 'p3-s3-armb-skill-pub',
            },
          },
        );
        expect(armBPriorPub.status).toBe(200);

        const armBExpRec = await httpJson(`${baseUrl}/api/execution-rag/experiences`, {
          method: 'POST',
          token: devToken,
          body: {
            capabilityId: armBPriorCapId,
            capabilityVersionId: armBPriorVerId,
            scopeRef: 'company:shared',
            purpose: 'arm_b_news_prior',
            rightsRef: 'internal',
            outcomeKind: 'SUCCESS',
            summaryText:
              'Normalize wire prefixes and Jaccard token overlap on news headlines before JCS canonicalization.',
            sanitizedPayload: { patternKey: 'news.dedupe.prior', accuracy: 100 },
            costMicroUsd: '65000',
            durationMs: 1200,
            idempotencyKey: 'p3-s3-armb-exp',
          },
        });
        expect(armBExpRec.status).toBe(201);

        // Promote tools.arm_c_deduper via full R&D pipeline -> live on mcpGateway (isolated from frozenMcpGateway)
        const armCBaselineHash = computeEmptyCapabilityBaselineHash('tools.arm_c_deduper');
        const armCPropRes = await httpJson<{ proposalId: string }>(
          `${baseUrl}/api/evolution/proposals`,
          {
            method: 'POST',
            token: devToken,
            body: {
              title: 'Build Arm C Deterministic News Deduper',
              targetCapabilitySlug: 'tools.arm_c_deduper',
              baselineHash: armCBaselineHash,
              touchedPaths: ['tools/news_deduper/dedupe_news.py'],
              costCapMicroUsd: '500000',
              idempotencyKey: 'p3-s3-armc-prop',
            },
          },
        );
        expect(armCPropRes.status).toBe(201);
        const armCPropId = armCPropRes.json.proposalId;

        const armCRdRes = await httpJson<{
          status: string;
          capability: {
            capability: { capabilityId: string };
            version: { versionId: string };
          };
        }>(`${baseUrl}/api/evolution/proposals/${armCPropId}/rd`, {
          method: 'POST',
          token: devToken,
          body: {
            rdClientRequestKey: `rd-arm-c-${armCPropId}`,
            capabilityKind: 'Tool',
            toolName: 'tools.arm_c_deduper',
            command: ['python3', '/input/build.py'],
            inputFiles: { 'build.py': NEWS_DEDUPER_BUILDER_SCRIPT },
            outputFilePaths: ['tools/news_deduper/dedupe_news.py', 'patch.diff', 'receipt.json'],
            rdCostMicroUsd: '200000',
            worstCaseCostMicroUsd: '0',
            idempotencyKey: 'p3-s3-armc-rd',
          },
        });
        expect(armCRdRes.status).toBe(200);
        expect(armCRdRes.json.status).toBe('completed');
        const armCCapId = armCRdRes.json.capability.capability.capabilityId;
        const armCVerId = armCRdRes.json.capability.version.versionId;

        const armCVerifyRes = await httpJson<{ verdict: string; actualSha256: string }>(
          `${baseUrl}/api/evolution/proposals/${armCPropId}/verify`,
          {
            method: 'POST',
            token: qaToken,
            body: { evalCostMicroUsd: '10000', idempotencyKey: 'p3-s3-armc-verify' },
          },
        );
        expect(armCVerifyRes.status).toBe(200);
        expect(armCVerifyRes.json.verdict).toBe('PASS');
        expect(armCVerifyRes.json.actualSha256).toBe(EXPECTED_HOLDOUT_SHA256);

        const armCPromoteRes = await httpJson<{
          proposal: { status: string };
          registeredToolName: string | null;
        }>(`${baseUrl}/api/evolution/proposals/${armCPropId}/decide`, {
          method: 'POST',
          token: founderToken,
          body: {
            decision: 'PROMOTE',
            currentBaselineHash: armCBaselineHash,
            toolName: 'tools.arm_c_deduper',
            reason: 'Promote Arm C deterministic tool for G20 A/B/C proof',
            idempotencyKey: 'p3-s3-armc-promote',
          },
        });
        expect(armCPromoteRes.status).toBe(200);
        expect(armCPromoteRes.json.registeredToolName).toBe('tools.arm_c_deduper');
        expect(mcpGateway.hasCompanyTool(seeded.companyId, 'tools.arm_c_deduper')).toBe(true);
        expect(mcpGateway.hasTool('tools.arm_c_deduper')).toBe(false);
        expect(
          mcpGateway.hasCompanyTool('00000000-0000-4000-8000-000000000999', 'tools.arm_c_deduper'),
        ).toBe(false);
        expect(frozenMcpGateway.hasCompanyTool(seeded.companyId, 'tools.arm_c_deduper')).toBe(
          false,
        );

        // --------------------------------------------------------------------
        // Part C: Controlled 5-Arm Experiment on Frozen HOLDOUT_NEWS_BATCH_V1 (G20)
        // --------------------------------------------------------------------
        const expCreateRes = await httpJson<{ experimentId: string }>(`${baseUrl}/api/experiments`, {
          method: 'POST',
          token: founderToken,
          body: {
            name: 'Phase 3 G20 5-Arm Full-Cost Proof',
            protocolHash: sha256Hex('g20-5arm-proto-v1'),
            datasetRef: HOLDOUT_NEWS_BATCH_V1.datasetId,
            holdoutHash: EXPECTED_HOLDOUT_SHA256,
            rubricHash: sha256Hex('g20-jcs-sha256-rubric'),
            maxAllowedRegressionBps: 0,
            amortizationRuns: 10,
            idempotencyKey: 'p3-s3-exp-create',
          },
        });
        expect(expCreateRes.status).toBe(201);
        const expId = expCreateRes.json.experimentId;

        const registerArm = async (body: Record<string, unknown>) => {
          const res = await httpJson<{ variantId: string; armCode: string; namespaceKey: string }>(
            `${baseUrl}/api/experiments/${expId}/variants`,
            { method: 'POST', token: founderToken, body },
          );
          expect(res.status).toBe(201);
          return res.json;
        };

        const armA = await registerArm({
          armCode: 'ARM_A',
          role: 'BASELINE',
          namespaceKey: 'ns:arm-a',
          rdCostMicroUsd: '0',
          maintenanceCostMicroUsd: '0',
          idempotencyKey: 'p3-s3-var-a',
        });
        const armB = await registerArm({
          armCode: 'ARM_B',
          role: 'VARIANT',
          namespaceKey: 'ns:arm-b',
          capabilityId: armBPriorCapId,
          capabilityVersionId: armBPriorVerId,
          rdCostMicroUsd: '0',
          maintenanceCostMicroUsd: '5000',
          idempotencyKey: 'p3-s3-var-b',
        });
        const armC = await registerArm({
          armCode: 'ARM_C',
          role: 'VARIANT',
          namespaceKey: 'ns:arm-c',
          capabilityId: armCCapId,
          capabilityVersionId: armCVerId,
          rdCostMicroUsd: '200000',
          maintenanceCostMicroUsd: '20000',
          idempotencyKey: 'p3-s3-var-c',
        });
        const frozenC = await registerArm({
          armCode: 'FROZEN_C',
          role: 'VARIANT',
          namespaceKey: 'ns:frozen-c',
          rdCostMicroUsd: '0',
          maintenanceCostMicroUsd: '0',
          idempotencyKey: 'p3-s3-var-fc',
        });
        const armCRegressed = await registerArm({
          armCode: 'ARM_C_REGRESSED',
          role: 'VARIANT',
          namespaceKey: 'ns:arm-c-regressed',
          rdCostMicroUsd: '0',
          maintenanceCostMicroUsd: '0',
          idempotencyKey: 'p3-s3-var-creg',
        });

        // Freeze sample matrix with 2 frozen holdout runs
        const assignRes = await httpJson<{
          assignments: Array<{
            assignmentId: string;
            variantId: string;
            armCode: string;
            sampleKey: string;
          }>;
        }>(`${baseUrl}/api/experiments/${expId}/assign`, {
          method: 'POST',
          token: founderToken,
          body: {
            sampleKeys: ['holdout-v1-run-1', 'holdout-v1-run-2'],
            idempotencyKey: 'p3-s3-assign',
          },
        });
        expect(assignRes.status).toBe(200);
        expect(assignRes.json.assignments).toHaveLength(10);

        // Post-freeze variant registration & sample re-assignment MUST fail 409 INVALID_STATE_TRANSITION
        const postFreezeVarRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/experiments/${expId}/variants`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              armCode: 'LATE_ARM',
              role: 'VARIANT',
              namespaceKey: 'ns:late-arm',
              idempotencyKey: 'p3-s3-late-var',
            },
          },
        );
        expect(postFreezeVarRes.status).toBe(409);
        expect(postFreezeVarRes.json.error.code).toBe('INVALID_STATE_TRANSITION');

        const postFreezeAssignRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/experiments/${expId}/assign`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              sampleKeys: ['holdout-v1-run-3'],
              idempotencyKey: 'p3-s3-late-assign',
            },
          },
        );
        expect(postFreezeAssignRes.status).toBe(409);
        expect(postFreezeAssignRes.json.error.code).toBe('INVALID_STATE_TRANSITION');

        const assignFor = (vId: string) =>
          assignRes.json.assignments.filter((a) => a.variantId === vId);

        const execAssignmentOverHttp = async (
          assignmentId: string,
          body: Record<string, unknown>,
        ): Promise<{
          readonly executionId: string;
          readonly outputSha256: string;
          readonly evaluatedVerdict: 'PASS' | 'FAIL' | 'UNKNOWN';
          readonly directInferenceMicroUsd: string;
          readonly embeddingMicroUsd: string;
          readonly toolSandboxMicroUsd: string;
          readonly retryFailureMicroUsd: string;
          readonly verificationMicroUsd: string;
          readonly durationMs: number;
        }> => {
          const res = await httpJson<{
            readonly executionId: string;
            readonly outputSha256: string;
            readonly evaluatedVerdict: 'PASS' | 'FAIL' | 'UNKNOWN';
            readonly directInferenceMicroUsd: string;
            readonly embeddingMicroUsd: string;
            readonly toolSandboxMicroUsd: string;
            readonly retryFailureMicroUsd: string;
            readonly verificationMicroUsd: string;
            readonly durationMs: number;
          }>(`${baseUrl}/api/experiments/${expId}/assignments/${assignmentId}/execute`, {
            method: 'POST',
            token: devToken,
            body,
          });
          expect(res.status).toBe(201);
          return res.json;
        };

        // Cross-namespace outcome write (ARM_C writing with ns:arm-a) -> 403 FORBIDDEN + durable DENY audit
        const armCExec0 = await execAssignmentOverHttp(assignFor(armC.variantId)[0]!.assignmentId, {
          idempotencyKey: 'p3-s3-exec-c-0',
        });
        expect(armCExec0.outputSha256).toBe(EXPECTED_HOLDOUT_SHA256);
        expect(armCExec0.evaluatedVerdict).toBe('PASS');

        const deniesBeforeCrossNs = await countDeniedAudits(pool, seeded.companyId);
        const crossNsRes = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/experiments/${expId}/outcomes`,
          {
            method: 'POST',
            token: devToken,
            body: {
              variantId: armC.variantId,
              assignmentId: assignFor(armC.variantId)[0]!.assignmentId,
              executionId: armCExec0.executionId,
              namespaceKey: 'ns:arm-a',
              verdict: 'PASS',
              idempotencyKey: 'p3-s3-cross-ns',
            },
          },
        );
        expect(crossNsRes.status).toBe(403);
        expect(crossNsRes.json.error.code).toBe('FORBIDDEN');
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeCrossNs + 1);

        // Execute ARM_A via HTTP (real AgentHarness + MockModelProvider at provider boundary, ZERO learned tools)
        for (const [idx, a] of assignFor(armA.variantId).entries()) {
          const execA = await execAssignmentOverHttp(a.assignmentId, {
            idempotencyKey: `p3-s3-exec-a-${idx}`,
          });
          expect(execA.outputSha256).toBe(EXPECTED_HOLDOUT_SHA256);
          expect(execA.evaluatedVerdict).toBe('PASS');
          const outRes = await httpJson(`${baseUrl}/api/experiments/${expId}/outcomes`, {
            method: 'POST',
            token: devToken,
            body: {
              variantId: armA.variantId,
              assignmentId: a.assignmentId,
              executionId: execA.executionId,
              namespaceKey: 'ns:arm-a',
              verdict: execA.evaluatedVerdict,
              outputSha256: execA.outputSha256,
              directInferenceMicroUsd: execA.directInferenceMicroUsd,
              verificationMicroUsd: execA.verificationMicroUsd,
              durationMs: execA.durationMs,
              idempotencyKey: `p3-s3-out-a-${idx}`,
            },
          });
          expect(outRes.status).toBe(201);
        }

        // Execute ARM_B via HTTP (real Execution RAG query + real AgentHarness + MockModelProvider)
        for (const [idx, a] of assignFor(armB.variantId).entries()) {
          const execB = await execAssignmentOverHttp(a.assignmentId, {
            idempotencyKey: `p3-s3-exec-b-${idx}`,
          });
          expect(execB.outputSha256).toBe(EXPECTED_HOLDOUT_SHA256);
          expect(execB.evaluatedVerdict).toBe('PASS');
          const outRes = await httpJson(`${baseUrl}/api/experiments/${expId}/outcomes`, {
            method: 'POST',
            token: devToken,
            body: {
              variantId: armB.variantId,
              assignmentId: a.assignmentId,
              executionId: execB.executionId,
              namespaceKey: 'ns:arm-b',
              verdict: execB.evaluatedVerdict,
              outputSha256: execB.outputSha256,
              directInferenceMicroUsd: execB.directInferenceMicroUsd,
              embeddingMicroUsd: execB.embeddingMicroUsd,
              verificationMicroUsd: execB.verificationMicroUsd,
              durationMs: execB.durationMs,
              idempotencyKey: `p3-s3-out-b-${idx}`,
            },
          });
          expect(outRes.status).toBe(201);
        }

        // Execute ARM_C via HTTP (live promoted deterministic MCP tool in real Docker sandbox!)
        for (const [idx, a] of assignFor(armC.variantId).entries()) {
          const execC =
            idx === 0
              ? armCExec0
              : await execAssignmentOverHttp(a.assignmentId, {
                  idempotencyKey: `p3-s3-exec-c-${idx}`,
                });
          expect(execC.outputSha256).toBe(EXPECTED_HOLDOUT_SHA256);
          expect(execC.evaluatedVerdict).toBe('PASS');

          const outRes = await httpJson(`${baseUrl}/api/experiments/${expId}/outcomes`, {
            method: 'POST',
            token: devToken,
            body: {
              variantId: armC.variantId,
              assignmentId: a.assignmentId,
              executionId: execC.executionId,
              namespaceKey: 'ns:arm-c',
              verdict: execC.evaluatedVerdict,
              outputSha256: execC.outputSha256,
              directInferenceMicroUsd: execC.directInferenceMicroUsd,
              toolSandboxMicroUsd: execC.toolSandboxMicroUsd,
              verificationMicroUsd: execC.verificationMicroUsd,
              durationMs: execC.durationMs,
              idempotencyKey: `p3-s3-out-c-${idx}`,
            },
          });
          expect(outRes.status).toBe(201);
        }

        // Execute FROZEN_C via HTTP (real AgentHarness with isolated frozenMcpGateway, zero learned-tool leakage)
        for (const [idx, a] of assignFor(frozenC.variantId).entries()) {
          const execFc = await execAssignmentOverHttp(a.assignmentId, {
            idempotencyKey: `p3-s3-exec-fc-${idx}`,
          });
          expect(execFc.outputSha256).toBe(EXPECTED_HOLDOUT_SHA256);
          expect(execFc.evaluatedVerdict).toBe('PASS');
          const outRes = await httpJson(`${baseUrl}/api/experiments/${expId}/outcomes`, {
            method: 'POST',
            token: devToken,
            body: {
              variantId: frozenC.variantId,
              assignmentId: a.assignmentId,
              executionId: execFc.executionId,
              namespaceKey: 'ns:frozen-c',
              verdict: execFc.evaluatedVerdict,
              outputSha256: execFc.outputSha256,
              directInferenceMicroUsd: execFc.directInferenceMicroUsd,
              verificationMicroUsd: execFc.verificationMicroUsd,
              durationMs: execFc.durationMs,
              idempotencyKey: `p3-s3-out-fc-${idx}`,
            },
          });
          expect(outRes.status).toBe(201);
        }

        // Execute ARM_C_REGRESSED (1 real MCP tool PASS + 1 real Docker timeout UNKNOWN -> must fail non-inferiority)
        const regressedAssignments = assignFor(armCRegressed.variantId);
        const execReg0 = await execAssignmentOverHttp(regressedAssignments[0]!.assignmentId, {
          idempotencyKey: 'p3-s3-exec-creg-0',
        });
        expect(execReg0.evaluatedVerdict).toBe('PASS');
        const regOut0 = await httpJson(`${baseUrl}/api/experiments/${expId}/outcomes`, {
          method: 'POST',
          token: devToken,
          body: {
            variantId: armCRegressed.variantId,
            assignmentId: regressedAssignments[0]!.assignmentId,
            executionId: execReg0.executionId,
            namespaceKey: 'ns:arm-c-regressed',
            verdict: execReg0.evaluatedVerdict,
            outputSha256: execReg0.outputSha256,
            toolSandboxMicroUsd: execReg0.toolSandboxMicroUsd,
            verificationMicroUsd: execReg0.verificationMicroUsd,
            durationMs: execReg0.durationMs,
            idempotencyKey: 'p3-s3-out-creg-0',
          },
        });
        expect(regOut0.status).toBe(201);

        const execReg1 = await execAssignmentOverHttp(regressedAssignments[1]!.assignmentId, {
          idempotencyKey: 'p3-s3-exec-creg-1',
        });
        expect(execReg1.evaluatedVerdict).toBe('UNKNOWN');
        const regOut1 = await httpJson(`${baseUrl}/api/experiments/${expId}/outcomes`, {
          method: 'POST',
          token: devToken,
          body: {
            variantId: armCRegressed.variantId,
            assignmentId: regressedAssignments[1]!.assignmentId,
            executionId: execReg1.executionId,
            namespaceKey: 'ns:arm-c-regressed',
            verdict: execReg1.evaluatedVerdict,
            toolSandboxMicroUsd: execReg1.toolSandboxMicroUsd,
            verificationMicroUsd: execReg1.verificationMicroUsd,
            durationMs: execReg1.durationMs,
            idempotencyKey: 'p3-s3-out-creg-1',
          },
        });
        expect(regOut1.status).toBe(201);

        // Verify EVERY single arm genuinely executed its specified runtime path!
        expect(armExecutionTelemetry).toEqual({
          armAHarnessRuns: 2,
          armBRagQueries: 2,
          armBHarnessRuns: 2,
          armCMcpToolCalls: 2,
          frozenCHarnessRuns: 2,
          regressedMcpCalls: 1,
          regressedRealTimeouts: 1,
        });

        // Complete experiment
        const completeRes = await httpJson<{ status: string }>(
          `${baseUrl}/api/experiments/${expId}/complete`,
          {
            method: 'POST',
            token: founderToken,
            body: { targetStatus: 'COMPLETED', idempotencyKey: 'p3-s3-exp-complete' },
          },
        );
        expect(completeRes.status).toBe(200);
        expect(completeRes.json.status).toBe('COMPLETED');

        // Fetch report via BOTH GET /api/experiments/:id/report AND `opc evolution report` CLI against live TCP server
        interface ReportShape {
          baseline: {
            armCode: string;
            totalFullCostMicroUsd: string;
            passRateBps: string;
            unitVerifiedValueCostMicroUsd: string | null;
          };
          arms: Array<{
            armCode: string;
            passRateBps: string;
            unknownCount: number;
            directInferenceMicroUsd: string;
            embeddingMicroUsd: string;
            toolSandboxMicroUsd: string;
            verificationMicroUsd: string;
            amortizedRdMicroUsd: string;
            amortizedMaintenanceMicroUsd: string;
            totalFullCostMicroUsd: string;
          }>;
          comparisons: Array<{
            armCode: string;
            netSavingsMicroUsd: string;
            latencyDeltaMs: number;
            passRateDeltaBps: string;
            nonInferiorityPassed: boolean;
            promoteEligible: boolean;
          }>;
        }

        const httpReportRes = await httpJson<ReportShape>(
          `${baseUrl}/api/experiments/${expId}/report`,
          { method: 'GET', token: founderToken },
        );
        expect(httpReportRes.status).toBe(200);

        const cliReportRes = await runCli(
          [
            'evolution',
            'report',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--experiment-id',
            expId,
          ],
          { pool },
        );
        expect(cliReportRes.exitCode, cliReportRes.stderr).toBe(0);
        const cliReport = JSON.parse(cliReportRes.stdout) as ReportShape;

        for (const report of [httpReportRes.json, cliReport]) {
          expect(report.baseline).toMatchObject({
            armCode: 'ARM_A',
            totalFullCostMicroUsd: '310000',
            passRateBps: '10000',
            unitVerifiedValueCostMicroUsd: '155000',
          });

          const armBSum = report.arms.find((a) => a.armCode === 'ARM_B')!;
          expect(armBSum).toMatchObject({
            passRateBps: '10000',
            directInferenceMicroUsd: '130000',
            embeddingMicroUsd: '4000',
            verificationMicroUsd: '10000',
            amortizedMaintenanceMicroUsd: '1000',
            totalFullCostMicroUsd: '145000',
          });

          const cmpB = report.comparisons.find((c) => c.armCode === 'ARM_B')!;
          expect(cmpB.nonInferiorityPassed).toBe(true);
          expect(cmpB.netSavingsMicroUsd).toBe('165000');

          const armCSum = report.arms.find((a) => a.armCode === 'ARM_C')!;
          expect(armCSum).toMatchObject({
            passRateBps: '10000',
            directInferenceMicroUsd: '0',
            toolSandboxMicroUsd: '5000',
            verificationMicroUsd: '4000',
            amortizedRdMicroUsd: '40000',
            amortizedMaintenanceMicroUsd: '4000',
            totalFullCostMicroUsd: '53000',
          });
          expect(BigInt(armCSum.totalFullCostMicroUsd)).toBeLessThan(
            BigInt(armBSum.totalFullCostMicroUsd),
          );
          expect(BigInt(armBSum.totalFullCostMicroUsd)).toBeLessThan(
            BigInt(report.baseline.totalFullCostMicroUsd),
          );

          const cmpC = report.comparisons.find((c) => c.armCode === 'ARM_C')!;
          expect(cmpC.nonInferiorityPassed).toBe(true);
          expect(cmpC.promoteEligible).toBe(true);
          expect(BigInt(cmpC.netSavingsMicroUsd)).toBe(257_000n);
          expect(BigInt(cmpC.netSavingsMicroUsd)).toBeGreaterThan(0n);
          expect(cmpC.latencyDeltaMs).toBeGreaterThan(0);

          const cmpFrozenC = report.comparisons.find((c) => c.armCode === 'FROZEN_C')!;
          expect(cmpFrozenC.nonInferiorityPassed).toBe(true);
          expect(cmpFrozenC.netSavingsMicroUsd).toBe('0');
          expect(cmpFrozenC.promoteEligible).toBe(false);

          const armRegSum = report.arms.find((a) => a.armCode === 'ARM_C_REGRESSED')!;
          expect(armRegSum.passRateBps).toBe('5000');
          expect(armRegSum.unknownCount).toBe(1);

          const cmpReg = report.comparisons.find((c) => c.armCode === 'ARM_C_REGRESSED')!;
          expect(cmpReg.nonInferiorityPassed).toBe(false);
          expect(cmpReg.promoteEligible).toBe(false);
        }

          // Verify the input-driven model fixture truly depends on BOTH the received sample items
          // AND the retrieved Execution RAG prior (zero answer-key bypass):
          const verifyModelSensitivity = async (
            provider: ModelGatewayPort,
            promptMessages: ModelInvokeRequest['messages'],
          ): Promise<string> => {
            let finalJson = '';
            for await (const ev of provider.invokeStream({
              requestId: `probe-${randomUUID().slice(0, 8)}`,
              model: 'mock-llm-v1',
              messages: promptMessages,
            })) {
              if (ev.type === 'done') {
                finalJson = ev.fullText;
              }
            }
            const parsed = JSON.parse(finalJson) as { outputText: string };
            return sha256Hex(parsed.outputText);
          };

          const strippedForProbe = {
            datasetId: HOLDOUT_NEWS_BATCH_V1.datasetId,
            items: stripHoldoutLabels(),
          };
          const armBWithoutPriorDigest = await verifyModelSensitivity(
            createInputDrivenDedupeModelProvider({
              armCode: 'ARM_B',
              sampleKey: 'probe-no-prior',
              costMicroUsd: 1_000n,
              chunkDelayMs: 0,
              usePriorGatedRule: true,
            }),
            [
              {
                role: 'user',
                content: `Deduplicate received items.\nSAMPLE_INPUT_JSON:${JSON.stringify(strippedForProbe)}`,
              },
            ],
          );
          expect(armBWithoutPriorDigest).not.toBe(EXPECTED_HOLDOUT_SHA256);

          const corruptedSampleDigest = await verifyModelSensitivity(
            createInputDrivenDedupeModelProvider({
              armCode: 'ARM_A',
              sampleKey: 'probe-corrupted-input',
              costMicroUsd: 1_000n,
              chunkDelayMs: 0,
            }),
            [
              {
                role: 'user',
                content: `Deduplicate received items.\nSAMPLE_INPUT_JSON:${JSON.stringify({
                  datasetId: HOLDOUT_NEWS_BATCH_V1.datasetId,
                  items: strippedForProbe.items.slice(0, 3),
                })}`,
              },
            ],
          );
          expect(corruptedSampleDigest).not.toBe(EXPECTED_HOLDOUT_SHA256);

          expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
        } finally {
          await app.close().catch(() => undefined);
        }
      });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 90_000);
});
