import { timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import {
  TASK_STATUSES,
  hasActiveGrant,
  type ActionIntentStatus,
  type TaskStatus,
} from '@opc/domain';
import type {
  ComputeWorkerTerminationVerifierPort,
  ExperimentArmRunnerPort,
  ExperimentOutputEvaluatorPort,
  SpeculativeExecutionRuntimeDeps,
  StagingCiVerificationPort,
  StagingPatchSandboxPort,
} from '@opc/evolution';
import {
  HttpModelGateway,
  type EmbeddingProviderPort,
  type ExternalMcpManager,
  type LocalArtifactStore,
  type ManagedMcpGateway,
  type ModelGatewayPort,
  type SandboxRunnerPort,
  type SandboxedCodingRuntimeAdapter,
  type WebhookNotificationAdapter,
} from '@opc/gateway';
import {
  CommandBus,
  STEP_VERIFICATION_VERDICTS,
  approveAction,
  cancelTaskSafe,
  configureEventSubscription,
  createTask,
  getQuotaOverviewInTx,
  listPendingApprovals,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  rearmCompany,
  readEvents,
  reconcileFact,
  setQuotaPolicy,
  stopCompany,
  transitionTask,
  verifyStep,
  type BudgetAccountView,
  type EnvelopeView,
  type ExecutionTier,
  type OutboxEventRecord,
  type QuotaOverview,
  type T0ToolArgValidator,
  type TaskDetailView,
  type TaskStepView,
} from '@opc/kernel';
import type {
  ContinuityDrillRuntimeDeps,
  DisasterRecoveryRuntimeDeps,
} from '@opc/operations';
import {
  OpcError,
  actionId,
  approvalId,
  companyId,
  envelopeId,
  leaseId,
  orgId,
  principalId,
  runId,
  sanitizeEventPayloadForPublicView,
  stepId,
  taskId,
  type ActionId,
  type CompanyId,
  type LeaseId,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
} from '@opc/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import { registerEvolutionRoutes } from './evolution-routes.js';
import {
  buildApprovalBusinessPreview,
  buildApprovalBusinessSummary,
  buildLiveT0ToolValidatorRegistry,
  classifyApprovalCapabilityKind,
  computeApprovalReviewRef,
  extractEffectiveToolArgsFromStepInput,
  getBaselineT0ToolDescriptor,
  listRawGatewayTools,
  registerFounderDeskRoutes,
  sanitizeApprovalDestinationForPublicView,
  validateT0ToolArguments,
  type LiveToolCatalogEntry,
} from './founder-desk-routes.js';
import { registerFounderThreadsRoutes } from './founder-threads-routes.js';
import {
  UUID_PARAM_SCHEMA,
  parseWithZod,
  positiveIntQuerySchema,
  resolveIdempotencyKey,
  serializeJsonSafe,
} from './http-utils.js';
import { registerMaturityRoutes } from './maturity-routes.js';
import { registerMcpRoutes } from './mcp-routes.js';
import { registerOperationsRoutes } from './operations-routes.js';
import { registerOptimizationRoutes } from './optimization-routes.js';
import { registerOrgRoutes } from './org-routes.js';
import { registerSelfRdRoutes } from './self-rd-routes.js';

export type OverviewQuotaView = Omit<QuotaOverview, 'companyId'>;

export interface RecentTaskSummaryView {
  readonly taskId: TaskId;
  readonly title: string;
  readonly status: TaskStatus;
  readonly priority: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface OverviewResponse {
  readonly company: {
    readonly companyId: CompanyId;
    readonly name: string;
    readonly status: string;
    readonly createdAtIso: string;
    readonly updatedAtIso: string;
  };
  readonly guard: {
    readonly companyId: CompanyId;
    readonly stopped: boolean;
    readonly stopEpoch: number;
    readonly recoveryEpoch: number;
    readonly eventSeq: string;
    readonly updatedAtIso: string;
  };
  readonly quota: OverviewQuotaView;
  readonly budgets: {
    readonly accounts: readonly BudgetAccountView[];
    readonly envelopes: readonly EnvelopeView[];
  };
  readonly tasks: readonly TaskDetailView[];
  readonly recentTasks: readonly RecentTaskSummaryView[];
  readonly pendingApprovalsCount: number;
}

export interface ConfiguredModelCatalogItemView {
  readonly modelId: string;
  readonly displayName: string;
  readonly providerId: string;
  readonly maxContextTokens: number;
  readonly maxOutputTokens: number;
  readonly supportsStreaming: boolean;
  readonly supportsToolCalls: boolean;
  readonly supportsJsonMode: boolean;
  readonly inputMicroUsdPerMillion: string;
  readonly outputMicroUsdPerMillion: string;
  readonly supportedTiers: readonly string[];
  readonly qualityScore: number;
  readonly expectedLatencyMs: number;
  readonly expectedModelCostMicroUsd: string;
  readonly isDefault: boolean;
}

export interface ModelCatalogResponse {
  readonly configured: boolean;
  readonly providerId: string | null;
  readonly defaultModelId: string | null;
  readonly models: readonly ConfiguredModelCatalogItemView[];
}

export interface RegisterOpcRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly notifier?: WebhookNotificationAdapter;
  readonly consoleDistDir?: string;
  readonly embeddingProvider?: EmbeddingProviderPort | null;
  readonly modelGateway?: ModelGatewayPort;
  readonly fallbackModelGateway?: ModelGatewayPort;
  readonly mcpGateway?: ManagedMcpGateway;
  readonly externalMcpManager?: ExternalMcpManager;
  readonly trustedRawStdioCompanyId?: CompanyId;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly codingRuntime?: SandboxedCodingRuntimeAdapter;
  readonly artifactStore?: LocalArtifactStore;
  readonly experimentArmRunner?: ExperimentArmRunnerPort;
  readonly experimentOutputEvaluator?: ExperimentOutputEvaluatorPort;
  readonly computeTerminationVerifier?: ComputeWorkerTerminationVerifierPort;
  readonly speculativeBranchEvaluator?: SpeculativeExecutionRuntimeDeps['branchOutputEvaluator'];
  readonly speculativeCostMeter?: SpeculativeExecutionRuntimeDeps['measureBranchCost'];
  readonly speculativeSettlerPrincipalId?: PrincipalId;
  readonly speculativeTrustedVerifierPrincipalId?: PrincipalId;
  readonly continuityDeps?: ContinuityDrillRuntimeDeps;
  readonly drDeps?: DisasterRecoveryRuntimeDeps;
  readonly stagingPatchRunner?: StagingPatchSandboxPort;
  readonly stagingCiVerifier?: StagingCiVerificationPort;
  readonly coordinatorPrincipalId?: PrincipalId;
}

const CREATE_TASK_STEP_SCHEMA = z
  .object({
    stepId: z.string().uuid().optional(),
    stepKey: z.string().trim().min(1),
    title: z.string().optional(),
    executionTier: z.enum(['T0', 'T1', 'T2', 'T3', 'T4', 'T5']).optional(),
    capabilityRef: z.string().trim().min(1).nullable().optional(),
    input: z.record(z.unknown()).optional(),
    maxRetries: z.number().int().nonnegative().optional(),
    assignedPrincipalId: z.string().uuid().nullable().optional(),
    envelopeId: z.string().uuid().nullable().optional(),
    dependsOnStepKeys: z.array(z.string().trim().min(1)).optional(),
    requiredCapabilities: z.array(z.string().trim().min(1)).max(24).optional(),
    requiredRoleRef: z.string().trim().min(1).max(200).nullable().optional(),
    fallbackPolicy: z.enum(['BLOCK', 'REASSIGN_QUALIFIED']).optional(),
    acceptanceCriteria: z.array(z.string().trim().min(1)).max(24).optional(),
  })
  .strict();

const CREATE_TASK_BODY_SCHEMA = z
  .object({
    taskId: z.string().uuid().optional(),
    orgId: z.string().uuid().nullable().optional(),
    businessScope: z.string().trim().min(1).nullable().optional(),
    title: z.string().trim().min(1),
    goal: z.string().optional(),
    goalRef: z.string().trim().min(1).optional(),
    planRef: z.string().trim().min(1).optional(),
    contractRef: z.string().trim().min(1).optional(),
    acceptanceCriteria: z.array(z.unknown()).optional(),
    envelopeId: z.string().uuid().nullable().optional(),
    priority: z.number().int().optional(),
    metadata: z.record(z.unknown()).optional(),
    steps: z.array(CREATE_TASK_STEP_SCHEMA).min(1),
    requireStrictT0: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

// Intentionally uses Zod default strip mode (non-.strict()): m1-server-and-cli contract tests
// verify forged body `companyId`/`actorPrincipalId` claims are ignored in favor of bearer identity
// and reach opaque 404 NOT_FOUND_OR_FORBIDDEN rather than 400.
const TRANSITION_TASK_BODY_SCHEMA = z.object({
  targetStatus: z.enum(TASK_STATUSES),
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const VERIFY_STEP_BODY_SCHEMA = z
  .object({
    verdict: z.enum(STEP_VERIFICATION_VERDICTS),
    evidenceRef: z.string().trim().min(1),
    notes: z.string().trim().min(1).optional(),
    expectedResultId: z.string().uuid().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const LIST_APPROVALS_QUERY_SCHEMA = z
  .object({
    taskId: z.string().uuid().optional(),
    includeExpired: z.enum(['true', 'false', '1', '0']).optional(),
    limit: z.coerce.number().int().positive().max(1000).optional(),
  })
  .strict();

export type ApprovalHistoryCategory = 'action' | 'verification' | 'clarification';

export type ApprovalHistoryDecisionOutcome =
  | 'APPROVED'
  | 'REVOKED'
  | 'EXPIRED_UNAPPROVED'
  | 'PASS'
  | 'RETRY'
  | 'FAIL'
  | 'ANSWERED'
  | 'CANCELLED'
  | 'EXPIRED';

export type ApprovalHistoryEffectiveLifecycleStatus =
  | 'ACTIVE'
  | 'EXHAUSTED'
  | 'REVOKED'
  | 'EXPIRED'
  | 'PASS'
  | 'RETRY'
  | 'FAIL'
  | 'ANSWERED'
  | 'CANCELLED';

export interface ApprovalHistoryItemDto {
  readonly id: string;
  readonly category: ApprovalHistoryCategory;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly stepId: string;
  readonly stepTitle: string;
  readonly title: string;
  readonly summary: string;
  readonly decisionOutcome: ApprovalHistoryDecisionOutcome;
  readonly effectiveLifecycleStatus: ApprovalHistoryEffectiveLifecycleStatus;
  readonly actorPrincipalId: string | null;
  readonly actorName: string | null;
  readonly decidedAt: string | null;
  readonly recordedAt: string;
  readonly notes: string | null;
  readonly approvedAt?: string | null;
  readonly approverName?: string | null;
  readonly estimatedCostMicroUsd?: string;
  readonly capabilityRef?: string;
  readonly targetRef?: string;
}

export interface ApprovalHistoryCountsDto {
  readonly action: number;
  readonly verification: number;
  readonly clarification: number;
  readonly total: number;
}

export interface ApprovalHistoryResponse {
  readonly items: readonly ApprovalHistoryItemDto[];
  readonly counts: ApprovalHistoryCountsDto;
}

const APPROVAL_HISTORY_QUERY_SCHEMA = z
  .object({
    category: z.enum(['all', 'action', 'verification', 'clarification']).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    taskId: z.string().uuid().optional(),
  })
  .strict();

const VERIFICATION_VERDICT_SUMMARY_LABEL: Readonly<Record<'PASS' | 'RETRY' | 'FAIL', string>> = {
  PASS: '验收通过',
  RETRY: '退回修改',
  FAIL: '验收不通过',
};

const APPROVE_ACTION_BODY_SCHEMA = z
  .object({
    actionIntentId: z.string().uuid().optional(),
    expectedParamsHash: z.string().trim().min(1).optional(),
    reviewRef: z.string().trim().min(1).optional(),
    remaining: z.number().int().positive().optional(),
    expiresAtIso: z.string().trim().min(1).optional(),
    expiresInMs: z.number().int().positive().optional(),
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine((data) => data.expectedParamsHash !== undefined || data.reviewRef !== undefined, {
    message: 'Either expectedParamsHash or reviewRef is required',
    path: ['expectedParamsHash'],
  });

export type ReconcilableAttemptStatus = 'UNKNOWN' | 'HANDOFF_MARKED' | 'ACKNOWLEDGED';

export interface ReconcilableActionAttemptView {
  readonly dispatchAttemptId: string;
  readonly actionIntentId: ActionId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly producerPrincipalId: PrincipalId;
  readonly requesterPrincipalId: PrincipalId;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly targetRef: string;
  readonly attemptStatus: ReconcilableAttemptStatus;
  readonly intentStatus: ActionIntentStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const RECONCILABLE_ATTEMPT_STATUSES = [
  'UNKNOWN',
  'HANDOFF_MARKED',
  'ACKNOWLEDGED',
] as const;

const LIST_RECONCILABLE_ACTIONS_QUERY_SCHEMA = z
  .object({
    status: z.enum(RECONCILABLE_ATTEMPT_STATUSES).optional(),
    limit: positiveIntQuerySchema(200).optional(),
  })
  .strict();

const DISPATCH_ATTEMPT_ID_PARAM_SCHEMA = z
  .object({
    dispatchAttemptId: z.string().uuid(),
  })
  .strict();

const RECONCILE_FACT_BODY_SCHEMA = z
  .object({
    resolvedAttemptStatus: z.enum(['EFFECT_CONFIRMED', 'NO_EFFECT']),
    resolvedIntentStatus: z
      .enum(['SUCCEEDED', 'FAILED', 'RETRY_READY', 'MANUAL_REVIEW'])
      .optional(),
    evidenceRef: z.string().trim().min(1),
    notes: z.string().trim().min(1).optional(),
    providerAccount: z.string().trim().min(1).optional(),
    receiptKey: z.string().trim().min(1).optional(),
    evidence: z.record(z.unknown()).optional(),
    releaseReservationOnNoEffect: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

function extractActionTargetRef(params: unknown, businessKey: string): string {
  if (typeof params === 'object' && params !== null && !Array.isArray(params)) {
    const rec = params as Record<string, unknown>;
    for (const key of ['targetRef', 'target', 'url', 'endpoint', 'recipient']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return businessKey;
}

const HISTORY_CREDENTIAL_KEY_GROUP =
  '(?:access[-_]?token|auth[-_]?token|authorization|auth|access[-_]?key|api[-_]?key|apikey|private[-_]?key|client[-_]?secret|session[-_]?token|refresh[-_]?token|token|password|passwd|pwd|secret|credential|cookie)';

const HISTORY_CREDENTIAL_ASSIGNMENT_RE = new RegExp(
  String.raw`((?:^|[?&\s;,/(\[{:："'\x60=])${HISTORY_CREDENTIAL_KEY_GROUP}\s*=\s*)(?!(?:${HISTORY_CREDENTIAL_KEY_GROUP})\s*=)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|["'][^\s&;,]+|[^\s&;,"']+)`,
  'gi',
);

const HISTORY_INLINE_SECRET_PATTERN = new RegExp(
  String.raw`(\bBearer\s+\S+|\b(?:sk-[a-zA-Z0-9_-]{8,}|opc_tok_[a-f0-9]{16,})\b|(?:^|[?&\s;,/(\[{:："'\x60=])${HISTORY_CREDENTIAL_KEY_GROUP}\s*=\s*(?!(?:${HISTORY_CREDENTIAL_KEY_GROUP})\s*=)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&;#]+)|[^@\s/:]+:[^@\s]+@)`,
  'i',
);

const HISTORY_LONG_HEX_SECRET_PATTERN = /[0-9a-f]{32,}/i;

function containsSensitiveHistorySecret(value: string): boolean {
  return HISTORY_INLINE_SECRET_PATTERN.test(value) || HISTORY_LONG_HEX_SECRET_PATTERN.test(value);
}

function redactApprovalSubjectForHistory(raw: string): string {
  let out = raw.trim();
  if (out.length === 0) {
    return '';
  }
  out = out.replace(/https?:\/\/[^\s"'<>]+/gi, (matchedUrl) => {
    try {
      const parsed = new URL(matchedUrl);
      if (
        containsSensitiveHistorySecret(parsed.hostname) ||
        containsSensitiveHistorySecret(parsed.host)
      ) {
        return '[redacted-url]';
      }
      const hasSecretParts =
        parsed.username.length > 0 ||
        parsed.password.length > 0 ||
        parsed.search.length > 0 ||
        parsed.hash.length > 0 ||
        HISTORY_INLINE_SECRET_PATTERN.test(matchedUrl) ||
        HISTORY_LONG_HEX_SECRET_PATTERN.test(parsed.pathname);
      if (hasSecretParts) {
        return parsed.hostname.length > 0
          ? `${parsed.protocol}//${parsed.host}`
          : '[redacted-url]';
      }
      const pathname = parsed.pathname === '/' && !matchedUrl.endsWith('/') ? '' : parsed.pathname;
      return `${parsed.protocol}//${parsed.host}${pathname}`;
    } catch {
      return '[redacted-url]';
    }
  });
  out = out.replace(HISTORY_CREDENTIAL_ASSIGNMENT_RE, '$1[REDACTED]');
  out = out.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\b(sk-[a-zA-Z0-9_-]{8,}|opc_tok_[a-f0-9]{16,})\b/gi, '[REDACTED]');
  out = out.replace(/[^@\s/:]+:[^@\s]+@/g, '[REDACTED]@');
  out = out.replace(/\b[0-9a-f]{32,}\b/gi, '[REDACTED]');
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > 120 ? `${out.slice(0, 117)}...` : out;
}

function extractSanitizedEmailSubjectForHistory(
  capabilityRef: string,
  params: unknown,
): string | null {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return null;
  }
  const rec = params as Record<string, unknown>;
  if (classifyApprovalCapabilityKind(capabilityRef, rec) !== 'email') {
    return null;
  }
  for (const key of ['subject', 'title'] as const) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      const safe = redactApprovalSubjectForHistory(val);
      if (safe.length > 0) {
        return safe;
      }
    }
  }
  return null;
}

function attachEmailSubjectToBusinessSummary(
  baseSummary: string,
  safeSubject: string | null,
): string {
  if (safeSubject === null) {
    return baseSummary;
  }
  const openIdx = baseSummary.indexOf('（');
  if (openIdx !== -1 && baseSummary.endsWith('）')) {
    return `${baseSummary.slice(0, openIdx + 1)}主题：${safeSubject}，${baseSummary.slice(openIdx + 1)}`;
  }
  return `${baseSummary}（主题：${safeSubject}）`;
}

const SET_QUOTA_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().positive(),
    maxAgents: z.number().int().nonnegative(),
    maxRequests: z.number().int().nonnegative(),
    maxQueued: z.number().int().nonnegative(),
    maxWaitMs: z.number().int().nonnegative(),
    approvalRef: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const STOP_COMPANY_BODY_SCHEMA = z
  .object({
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict()
  .default({});

const REARM_COMPANY_BODY_SCHEMA = z
  .object({
    expectedStopEpoch: z.number().int().nonnegative(),
    expectedRecoveryEpoch: z.number().int().nonnegative().optional(),
    approvalRef: z.string().trim().min(1),
    reconciliationInventoryRef: z.string().trim().min(1).optional(),
    reason: z.string().trim().min(1).optional(),
    idempotencyKey: z.string().trim().min(1).optional(),
  })
  .strict();

const EVENT_STREAM_QUERY_SCHEMA = z
  .object({
    once: z.enum(['1', 'true', '0', 'false']).optional(),
    afterSeq: z.string().regex(/^\d+$/).optional(),
    limit: z.coerce.number().int().positive().max(1000).optional(),
    purpose: z.string().trim().min(1).optional(),
    scopeRef: z.string().trim().min(1).optional(),
    pollIntervalMs: z.coerce.number().int().min(50).max(30_000).optional(),
  })
  .strict();

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function formatSseFrame(event: OutboxEventRecord): string {
  const sanitizedEvent: OutboxEventRecord = {
    ...event,
    payload: sanitizeEventPayloadForPublicView(event.payload),
  };
  return `id: ${sanitizedEvent.streamSequence}\nevent: ${sanitizedEvent.eventType}\ndata: ${JSON.stringify(sanitizedEvent)}\n\n`;
}

function getContentTypeForFile(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function extractCleanRawPathname(rawUrl: string): string | null {
  const pathOnly = (rawUrl.split('?')[0] ?? '/').trim();
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return null;
  }
  const segments = decoded.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      return null;
    }
  }
  return decoded;
}

async function resolveContainedStaticFile(
  realDistRoot: string,
  cleanPathname: string,
): Promise<string | null> {
  const relPath = cleanPathname.replace(/^\/+/, '');
  if (relPath.length === 0) {
    return null;
  }
  const candidate = resolve(realDistRoot, relPath);
  const relFromRoot = relative(realDistRoot, candidate);
  if (relFromRoot.length === 0 || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    return null;
  }

  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch {
    return null;
  }

  const realRel = relative(realDistRoot, realCandidate);
  if (realRel.length === 0 || realRel.startsWith('..') || isAbsolute(realRel)) {
    return null;
  }

  try {
    const fileStat = await stat(realCandidate);
    if (!fileStat.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  return realCandidate;
}

async function sendStaticFile(
  reply: FastifyReply,
  filePath: string,
  cacheControl: string,
): Promise<FastifyReply> {
  const bytes = await readFile(filePath);
  return reply
    .code(200)
    .header('content-type', getContentTypeForFile(filePath))
    .header('cache-control', cacheControl)
    .send(bytes);
}

/**
 * Registers all OPC OS Phase 1 REST, SSE, and optional static Founder Console routes.
 */
export function registerOpcRoutes(app: FastifyInstance, options: RegisterOpcRoutesOptions): void {
  const {
    pool,
    bus,
    notifier,
    consoleDistDir,
    embeddingProvider,
    modelGateway,
    fallbackModelGateway,
    mcpGateway,
    externalMcpManager,
    trustedRawStdioCompanyId,
    sandboxRunner,
    codingRuntime,
    artifactStore,
    experimentArmRunner,
    experimentOutputEvaluator,
    computeTerminationVerifier,
    speculativeBranchEvaluator,
    speculativeCostMeter,
    speculativeSettlerPrincipalId,
    speculativeTrustedVerifierPrincipalId,
    continuityDeps,
    drDeps,
    stagingPatchRunner,
    stagingCiVerifier,
    coordinatorPrincipalId,
  } = options;
  const activeStreamClosers = new Set<() => void>();

  app.addHook('onClose', (_instance, done) => {
    for (const closeStream of [...activeStreamClosers]) {
      closeStream();
    }
    activeStreamClosers.clear();
    done();
  });

  // Public health check
  app.get('/api/health', async (_request, reply) => {
    await pool.query('SELECT 1');
    return await reply.code(200).send({
      ok: true,
      status: 'ok',
      service: 'opc-server',
      timestamp: new Date().toISOString(),
    });
  });

  // Tenant-scoped Founder Overview snapshot executed through QueryAuthorizedView
  app.get('/api/overview', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const execResult = await bus.execute<OverviewResponse>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'Overview' },
      handler: async (tx) => {
        const companyRes = await tx.client.query<{
          readonly id: string;
          readonly name: string;
          readonly status: string;
          readonly created_at: Date | string;
          readonly updated_at: Date | string;
        }>(
          `SELECT id, name, status, created_at, updated_at
           FROM opc.company
           WHERE id = $1`,
          [tx.companyId],
        );
        const companyRow = companyRes.rows[0];
        if (companyRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Company not found or access denied');
        }

        const { companyId: _quotaCompanyId, ...quotaView } = await getQuotaOverviewInTx(tx);

        const accountRes = await tx.client.query<{
          readonly company_id: string;
          readonly id: string;
          readonly name: string;
          readonly currency: string;
          readonly total_cap: string | number;
          readonly allocated: string | number;
          readonly frozen: boolean;
          readonly version: string | number;
          readonly created_at: Date | string;
          readonly updated_at: Date | string;
          readonly total_net_overspend: string | number;
        }>(
          `SELECT
             a.company_id,
             a.id,
             a.name,
             a.currency,
             a.total_cap,
             a.allocated,
             a.frozen,
             a.version,
             a.created_at,
             a.updated_at,
             COALESCE(SUM(e.net_overspend), 0) AS total_net_overspend
           FROM opc.budget_account a
           LEFT JOIN opc.envelope e
             ON e.company_id = a.company_id
            AND e.account_id = a.id
           WHERE a.company_id = $1
           GROUP BY a.company_id, a.id
           ORDER BY a.created_at ASC, a.id ASC`,
          [tx.companyId],
        );

        const accounts: BudgetAccountView[] = accountRes.rows.map((row) => {
          const totalCap = parseBigIntColumn(row.total_cap, 'budget_account.total_cap');
          const allocated = parseBigIntColumn(row.allocated, 'budget_account.allocated');
          const totalOverspend = parseBigIntColumn(
            row.total_net_overspend,
            'budget_account.total_net_overspend',
          );
          const available = totalCap - allocated - totalOverspend;
          return {
            accountId: row.id,
            companyId: companyId(row.company_id),
            name: row.name,
            currency: row.currency,
            totalCapMicroUsd: totalCap.toString(),
            allocatedMicroUsd: allocated.toString(),
            totalNetOverspendMicroUsd: totalOverspend.toString(),
            availableMicroUsd: (available > 0n ? available : 0n).toString(),
            frozen: row.frozen,
            version: parseSafeIntColumn(row.version, 'budget_account.version'),
            createdAtIso: parseTimestampColumn(row.created_at, 'budget_account.created_at').iso,
            updatedAtIso: parseTimestampColumn(row.updated_at, 'budget_account.updated_at').iso,
          };
        });

        const envRes = await tx.client.query<{
          readonly company_id: string;
          readonly id: string;
          readonly account_id: string;
          readonly parent_envelope_id: string | null;
          readonly owner_principal_id: string | null;
          readonly org_id: string | null;
          readonly label: string | null;
          readonly cap: string | number;
          readonly free: string | number;
          readonly delegated: string | number;
          readonly held: string | number;
          readonly risk: string | number;
          readonly actual: string | number;
          readonly net_overspend: string | number;
          readonly frozen: boolean;
          readonly closed: boolean;
          readonly version: string | number;
          readonly created_at: Date | string;
          readonly updated_at: Date | string;
        }>(
          `SELECT
             company_id, id, account_id, parent_envelope_id, owner_principal_id, org_id, label,
             cap, free, delegated, held, risk, actual, net_overspend, frozen, closed,
             version, created_at, updated_at
           FROM opc.envelope
           WHERE company_id = $1
           ORDER BY created_at ASC, id ASC`,
          [tx.companyId],
        );

        const envelopes: EnvelopeView[] = envRes.rows.map((row) => ({
          envelopeId: envelopeId(row.id),
          companyId: companyId(row.company_id),
          accountId: row.account_id,
          parentEnvelopeId:
            row.parent_envelope_id !== null ? envelopeId(row.parent_envelope_id) : null,
          ownerPrincipalId:
            row.owner_principal_id !== null ? principalId(row.owner_principal_id) : null,
          orgId: row.org_id !== null ? orgId(row.org_id) : null,
          label: row.label,
          capMicroUsd: parseBigIntColumn(row.cap, 'envelope.cap').toString(),
          freeMicroUsd: parseBigIntColumn(row.free, 'envelope.free').toString(),
          delegatedMicroUsd: parseBigIntColumn(row.delegated, 'envelope.delegated').toString(),
          heldMicroUsd: parseBigIntColumn(row.held, 'envelope.held').toString(),
          riskMicroUsd: parseBigIntColumn(row.risk, 'envelope.risk').toString(),
          actualMicroUsd: parseBigIntColumn(row.actual, 'envelope.actual').toString(),
          netOverspendMicroUsd: parseBigIntColumn(
            row.net_overspend,
            'envelope.net_overspend',
          ).toString(),
          frozen: row.frozen,
          closed: row.closed,
          version: parseSafeIntColumn(row.version, 'envelope.version'),
          createdAtIso: parseTimestampColumn(row.created_at, 'envelope.created_at').iso,
          updatedAtIso: parseTimestampColumn(row.updated_at, 'envelope.updated_at').iso,
        }));

        const orchColCheck = await tx.client.query<{ readonly cnt: string | number }>(
          `SELECT COUNT(*) AS cnt
           FROM information_schema.columns
           WHERE table_schema = 'opc'
             AND (
               (table_name = 'task' AND column_name = 'paused')
               OR (table_name = 'step' AND column_name = 'in_active_plan')
             )`,
        );
        const hasOrch0010Cols = Number(orchColCheck.rows[0]?.cnt ?? 0) === 2;

        const taskRows = (
          await tx.client.query<{
            readonly id: string;
            readonly company_id: string;
            readonly org_id: string | null;
            readonly business_scope: string | null;
            readonly created_by_principal_id: string;
            readonly title: string;
            readonly goal: string;
            readonly acceptance_criteria: unknown[];
            readonly status: TaskStatus;
            readonly envelope_id: string | null;
            readonly priority: number;
            readonly plan_version: number;
            readonly paused: boolean;
            readonly paused_reason: string | null;
            readonly paused_at: Date | string | null;
            readonly blocked_reason: string | null;
            readonly metadata_json: Record<string, unknown>;
            readonly version: string | number;
            readonly created_at: Date | string;
            readonly updated_at: Date | string;
            readonly completed_at: Date | string | null;
          }>(
            hasOrch0010Cols
              ? `SELECT
                   id, company_id, org_id, business_scope, created_by_principal_id, title, goal,
                   acceptance_criteria, status, envelope_id, priority, plan_version,
                   paused, paused_reason, paused_at, blocked_reason,
                   metadata_json, version, created_at, updated_at, completed_at
                 FROM opc.task
                 WHERE company_id = $1
                 ORDER BY priority DESC, created_at ASC
                 LIMIT 100`
              : `SELECT
                   id, company_id, org_id, business_scope, created_by_principal_id, title, goal,
                   acceptance_criteria, status, envelope_id, priority, plan_version,
                   false AS paused, NULL::text AS paused_reason, NULL::timestamptz AS paused_at, NULL::text AS blocked_reason,
                   metadata_json, version, created_at, updated_at, completed_at
                 FROM opc.task
                 WHERE company_id = $1
                 ORDER BY priority DESC, created_at ASC
                 LIMIT 100`,
            [tx.companyId],
          )
        ).rows;

        const taskIds: TaskId[] = taskRows.map((t) => taskId(t.id));
        const stepsByTask = new Map<string, TaskStepView[]>();
        if (taskIds.length > 0) {
          const depRows = await tx.client.query<{
            readonly step_id: string;
            readonly depends_on_step_id: string;
          }>(
            `SELECT step_id, depends_on_step_id
             FROM opc.step_dependency
             WHERE company_id = $1 AND task_id = ANY($2::uuid[])`,
            [tx.companyId, taskIds],
          );
          const depsByStep = new Map<string, StepId[]>();
          for (const d of depRows.rows) {
            const list = depsByStep.get(d.step_id) ?? [];
            list.push(stepId(d.depends_on_step_id));
            depsByStep.set(d.step_id, list);
          }

          const stepRows = await tx.client.query<{
            readonly id: string;
            readonly task_id: string;
            readonly step_key: string;
            readonly title: string;
            readonly execution_tier: ExecutionTier;
            readonly capability_ref: string | null;
            readonly input_json: Record<string, unknown>;
            readonly status: TaskStepView['status'];
            readonly epoch: string | number;
            readonly max_retries: number;
            readonly retry_count: number;
            readonly assigned_principal_id: string | null;
            readonly envelope_id: string | null;
            readonly version: string | number;
            readonly plan_version: number;
            readonly in_active_plan: boolean;
            readonly blocked_reason: string | null;
          }>(
            hasOrch0010Cols
              ? `SELECT
                   id, task_id, step_key, title, execution_tier, capability_ref, input_json,
                   status, epoch, max_retries, retry_count, assigned_principal_id, envelope_id, version,
                   plan_version, in_active_plan, blocked_reason
                 FROM opc.step
                 WHERE company_id = $1 AND task_id = ANY($2::uuid[])
                 ORDER BY created_at ASC, id ASC`
              : `SELECT
                   id, task_id, step_key, title, execution_tier, capability_ref, input_json,
                   status, epoch, max_retries, retry_count, assigned_principal_id, envelope_id, version,
                   1 AS plan_version, true AS in_active_plan, NULL::text AS blocked_reason
                 FROM opc.step
                 WHERE company_id = $1 AND task_id = ANY($2::uuid[])
                 ORDER BY created_at ASC, id ASC`,
            [tx.companyId, taskIds],
          );

          for (const s of stepRows.rows) {
            const list = stepsByTask.get(s.task_id) ?? [];
            list.push({
              stepId: stepId(s.id),
              stepKey: s.step_key,
              title: s.title,
              executionTier: s.execution_tier,
              capabilityRef: s.capability_ref,
              input: s.input_json,
              status: s.status,
              epoch: parseSafeIntColumn(s.epoch, 'step.epoch'),
              maxRetries: s.max_retries,
              retryCount: s.retry_count,
              assignedPrincipalId:
                s.assigned_principal_id !== null ? principalId(s.assigned_principal_id) : null,
              envelopeId: s.envelope_id !== null ? envelopeId(s.envelope_id) : null,
              version: parseSafeIntColumn(s.version, 'step.version'),
              planVersion: s.plan_version,
              inActivePlan: s.in_active_plan === true,
              blockedReason: s.blocked_reason,
              dependsOnStepIds: depsByStep.get(s.id) ?? [],
            });
            stepsByTask.set(s.task_id, list);
          }
        }

        const tasks: TaskDetailView[] = taskRows.map((row) => ({
          taskId: taskId(row.id),
          companyId: companyId(row.company_id),
          orgId: row.org_id !== null ? orgId(row.org_id) : null,
          businessScope: row.business_scope,
          createdByPrincipalId: principalId(row.created_by_principal_id),
          title: row.title,
          goal: row.goal,
          acceptanceCriteria: Array.isArray(row.acceptance_criteria) ? row.acceptance_criteria : [],
          status: row.status,
          envelopeId: row.envelope_id !== null ? envelopeId(row.envelope_id) : null,
          priority: row.priority,
          planVersion: row.plan_version,
          paused: row.paused === true,
          pausedReason: row.paused_reason,
          pausedAt:
            row.paused_at !== null
              ? parseTimestampColumn(row.paused_at, 'task.paused_at').iso
              : null,
          blockedReason: row.blocked_reason,
          metadata: row.metadata_json,
          version: parseSafeIntColumn(row.version, 'task.version'),
          createdAt: parseTimestampColumn(row.created_at, 'task.created_at').iso,
          updatedAt: parseTimestampColumn(row.updated_at, 'task.updated_at').iso,
          completedAt:
            row.completed_at !== null
              ? parseTimestampColumn(row.completed_at, 'task.completed_at').iso
              : null,
          steps: stepsByTask.get(row.id) ?? [],
        }));

        const recentTaskRows = (
          await tx.client.query<{
            readonly id: string;
            readonly title: string;
            readonly status: TaskStatus;
            readonly priority: number;
            readonly created_at: Date | string;
            readonly updated_at: Date | string;
            readonly completed_at: Date | string | null;
          }>(
            `SELECT
               id, title, status, priority, created_at, updated_at, completed_at
             FROM opc.task
             WHERE company_id = $1
             ORDER BY created_at DESC, id DESC
             LIMIT 12`,
            [tx.companyId],
          )
        ).rows;

        const recentTasks: RecentTaskSummaryView[] = recentTaskRows.map((row) => ({
          taskId: taskId(row.id),
          title: row.title,
          status: row.status,
          priority: row.priority,
          createdAt: parseTimestampColumn(row.created_at, 'task.created_at').iso,
          updatedAt: parseTimestampColumn(row.updated_at, 'task.updated_at').iso,
          completedAt:
            row.completed_at !== null
              ? parseTimestampColumn(row.completed_at, 'task.completed_at').iso
              : null,
        }));

        const pendingRes = await tx.client.query<{ readonly cnt: string | number }>(
          `SELECT COUNT(*) AS cnt
           FROM opc.approval
           WHERE company_id = $1
             AND status = 'PENDING'
             AND expires_at > clock_timestamp()`,
          [tx.companyId],
        );
        const pendingApprovalsCount = parseSafeIntColumn(
          pendingRes.rows[0]?.cnt ?? 0,
          'overview.pendingApprovalsCount',
        );

        const overview: OverviewResponse = {
          company: {
            companyId: companyId(companyRow.id),
            name: companyRow.name,
            status: companyRow.status,
            createdAtIso: parseTimestampColumn(companyRow.created_at, 'company.created_at').iso,
            updatedAtIso: parseTimestampColumn(companyRow.updated_at, 'company.updated_at').iso,
          },
          guard: {
            companyId: tx.guard.companyId,
            stopped: tx.guard.stopped,
            stopEpoch: tx.guard.stopEpoch,
            recoveryEpoch: tx.guard.recoveryEpoch,
            eventSeq: tx.guard.eventSeq.toString(),
            updatedAtIso: tx.guard.updatedAtIso,
          },
          quota: quotaView,
          budgets: {
            accounts,
            envelopes,
          },
          tasks,
          recentTasks,
          pendingApprovalsCount,
        };

        return {
          result: overview,
          targetType: 'company',
          targetId: tx.companyId,
          auditSummary: 'Read founder overview snapshot',
        };
      },
    });

    return await reply.code(200).send(execResult.result);
  });

  // GET /api/models — Configured model gateway catalog (read-only authorized view)
  app.get('/api/models', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);

    const execResult = await bus.execute<ModelCatalogResponse>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'ModelCatalog' },
      handler: async (tx) => {
        if (modelGateway === undefined) {
          return {
            result: {
              configured: false,
              providerId: null,
              defaultModelId: null,
              models: [],
            },
            targetType: 'company',
            targetId: tx.companyId,
            auditSummary: 'Read model gateway catalog (unconfigured)',
          };
        }

        const primaryCaps = modelGateway.describe();
        let models: ConfiguredModelCatalogItemView[];
        if (modelGateway instanceof HttpModelGateway) {
          models = modelGateway.getCatalog().map((entry) => ({
            modelId: entry.modelId,
            displayName: entry.displayName,
            providerId: entry.providerId,
            maxContextTokens: entry.maxContextTokens,
            maxOutputTokens: entry.maxOutputTokens,
            supportsStreaming: entry.supportsStreaming,
            supportsToolCalls: entry.supportsToolCalls,
            supportsJsonMode: entry.supportsJsonMode,
            inputMicroUsdPerMillion: entry.pricing.inputMicroUsdPerMillion.toString(),
            outputMicroUsdPerMillion: entry.pricing.outputMicroUsdPerMillion.toString(),
            supportedTiers: [...entry.supportedTiers],
            qualityScore: entry.qualityScore,
            expectedLatencyMs: entry.expectedLatencyMs,
            expectedModelCostMicroUsd: entry.expectedModelCostMicroUsd.toString(),
            isDefault: entry.modelId === primaryCaps.modelId,
          }));
        } else {
          const listed = modelGateway.listModels?.() ?? [primaryCaps];
          models = listed.map((caps) => ({
            modelId: caps.modelId,
            displayName: caps.modelId,
            providerId: caps.providerId,
            maxContextTokens: caps.maxContextTokens,
            maxOutputTokens: caps.maxOutputTokens,
            supportsStreaming: caps.supportsStreaming,
            supportsToolCalls: caps.supportsToolCalls,
            supportsJsonMode: caps.supportsJsonMode,
            inputMicroUsdPerMillion: '0',
            outputMicroUsdPerMillion: '0',
            supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
            qualityScore: 90,
            expectedLatencyMs: 500,
            expectedModelCostMicroUsd: '1000',
            isDefault: caps.modelId === primaryCaps.modelId,
          }));
        }

        return {
          result: {
            configured: true,
            providerId: primaryCaps.providerId,
            defaultModelId: primaryCaps.modelId,
            models,
          },
          targetType: 'company',
          targetId: tx.companyId,
          auditSummary: `Read model gateway catalog (${models.length} models)`,
        };
      },
    });

    return await reply.code(200).send(execResult.result);
  });

  // POST /api/tasks
  app.post('/api/tasks', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(CREATE_TASK_BODY_SCHEMA, request.body, 'task creation body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    for (const step of body.steps) {
      if (step.input !== undefined && 'arguments' in step.input && step.input['arguments'] !== undefined) {
        const rawArgs = step.input['arguments'];
        if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Step "${step.stepKey}" input.arguments must be a plain object`,
            { stepKey: step.stepKey },
          );
        }
      }
    }

    const resolveStepEffectiveTier = (step: (typeof body.steps)[number]): string =>
      step.executionTier ?? 'T1';

    const hasT0Step = body.steps.some((step) => resolveStepEffectiveTier(step) === 'T0');
    let extraT0ToolValidators: ReadonlyMap<string, T0ToolArgValidator> | undefined;
    if (hasT0Step) {
      await bus.preflightAuthorizeAndCheckReceipt<void>({
        command: 'CreateTask',
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        skipReceiptCheck: true,
        payload: {
          preflight: 'create_task_t0_tools',
          title: body.title,
        },
        resolveAuthContext: async (tx) => ({
          resource: { companyId: tx.companyId },
        }),
      });
      const gatewayTools = await listRawGatewayTools(mcpGateway, auth.companyId, {
        pool,
        artifactStore,
        sandboxRunner,
      });
      const toolMap = new Map<string, LiveToolCatalogEntry>(
        gatewayTools.map((tool) => [tool.name, tool]),
      );
      extraT0ToolValidators = buildLiveT0ToolValidatorRegistry(gatewayTools);

      for (const step of body.steps) {
        if (resolveStepEffectiveTier(step) !== 'T0') {
          continue;
        }
        const capRef = typeof step.capabilityRef === 'string' ? step.capabilityRef.trim() : '';
        const inputToolName =
          step.input !== undefined && typeof step.input['toolName'] === 'string'
            ? step.input['toolName'].trim()
            : '';
        const resolvedToolName = capRef || inputToolName;
        if (resolvedToolName.length === 0) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `T0 step "${step.stepKey}" requires capabilityRef or input.toolName`,
            { stepKey: step.stepKey },
          );
        }
        const descriptor =
          toolMap.get(resolvedToolName) ??
          (resolvedToolName === 'materials.list_and_read'
            ? getBaselineT0ToolDescriptor(resolvedToolName)
            : undefined);
        if (
          descriptor === undefined ||
          descriptor.riskTier !== 'T0' ||
          descriptor.idempotent === false
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `T0 step "${step.stepKey}" references unavailable or non-T0 tool "${resolvedToolName}"`,
            { stepKey: step.stepKey, toolName: resolvedToolName },
          );
        }
        const toolArgs = extractEffectiveToolArgsFromStepInput(step.input);
        if (
          (resolvedToolName === 'text.analyze_sources' ||
            resolvedToolName === 'materials.list_and_read') &&
          Object.hasOwn(toolArgs, 'attachmentIds') &&
          toolArgs['attachmentIds'] !== undefined
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            resolvedToolName === 'materials.list_and_read'
              ? 'Raw task creation does not bind attachments; upload materials in Founder Workspace to pass attachmentIds to materials.list_and_read'
              : 'Raw task creation (POST /api/tasks) does not bind attachments; provide inline "sources" for text.analyze_sources',
            {
              stepKey: step.stepKey,
              toolName: resolvedToolName,
              invalidFields: ['attachmentIds'],
            },
          );
        }
        const schemaCheck = validateT0ToolArguments(resolvedToolName, toolArgs, descriptor, {
          allowAttachmentBackedT0: false,
        });
        if (!schemaCheck.valid) {
          throw new OpcError('VALIDATION_ERROR', schemaCheck.reason, {
            stepKey: step.stepKey,
            toolName: resolvedToolName,
            ...(schemaCheck.missingFields.length > 0
              ? { missingFields: schemaCheck.missingFields }
              : {}),
            ...(schemaCheck.invalidFields.length > 0
              ? { invalidFields: schemaCheck.invalidFields }
              : {}),
          });
        }
      }
    }

    const metadata: Record<string, unknown> = {
      ...(body.metadata ?? {}),
      ...(body.goalRef !== undefined ? { goalRef: body.goalRef } : {}),
      ...(body.planRef !== undefined ? { planRef: body.planRef } : {}),
      ...(body.contractRef !== undefined ? { contractRef: body.contractRef } : {}),
    };
    const resolvedGoal = body.goal ?? body.goalRef;

    const execResult = await createTask(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.taskId !== undefined ? { taskId: taskId(body.taskId) } : {}),
      ...(body.orgId !== undefined
        ? { orgId: body.orgId !== null ? orgId(body.orgId) : null }
        : {}),
      ...(body.businessScope !== undefined ? { businessScope: body.businessScope } : {}),
      title: body.title,
      ...(resolvedGoal !== undefined ? { goal: resolvedGoal } : {}),
      ...(body.acceptanceCriteria !== undefined
        ? { acceptanceCriteria: body.acceptanceCriteria }
        : {}),
      ...(body.envelopeId !== undefined
        ? { envelopeId: body.envelopeId !== null ? envelopeId(body.envelopeId) : null }
        : {}),
      ...(body.priority !== undefined ? { priority: body.priority } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      requireValidT0Binding: true,
      allowAttachmentBackedT0: false,
      ...(extraT0ToolValidators !== undefined && extraT0ToolValidators.size > 0
        ? { extraT0ToolValidators }
        : {}),
      steps: body.steps.map((s) => ({
        stepKey: s.stepKey,
        ...(s.stepId !== undefined ? { stepId: stepId(s.stepId) } : {}),
        ...(s.title !== undefined ? { title: s.title } : {}),
        ...(s.executionTier !== undefined ? { executionTier: s.executionTier } : {}),
        ...(s.capabilityRef !== undefined ? { capabilityRef: s.capabilityRef } : {}),
        ...(s.input !== undefined ? { input: s.input } : {}),
        ...(s.maxRetries !== undefined ? { maxRetries: s.maxRetries } : {}),
        ...(s.assignedPrincipalId !== undefined
          ? {
              assignedPrincipalId:
                s.assignedPrincipalId !== null ? principalId(s.assignedPrincipalId) : null,
            }
          : {}),
        ...(s.envelopeId !== undefined
          ? { envelopeId: s.envelopeId !== null ? envelopeId(s.envelopeId) : null }
          : {}),
        ...(s.dependsOnStepKeys !== undefined ? { dependsOnStepKeys: s.dependsOnStepKeys } : {}),
        ...(s.requiredCapabilities !== undefined
          ? { requiredCapabilities: s.requiredCapabilities }
          : {}),
        ...(s.requiredRoleRef !== undefined ? { requiredRoleRef: s.requiredRoleRef } : {}),
        ...(s.fallbackPolicy !== undefined ? { fallbackPolicy: s.fallbackPolicy } : {}),
        ...(s.acceptanceCriteria !== undefined
          ? { acceptanceCriteria: s.acceptanceCriteria }
          : {}),
      })),
    });

    return await reply.code(execResult.replayed ? 200 : 201).send({
      ...execResult.result,
      commandId: execResult.commandId,
      replayed: execResult.replayed,
    });
  });

  // POST /api/tasks/:id/transition
  app.post('/api/tasks/:id/transition', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'task id param');
    const body = parseWithZod(TRANSITION_TASK_BODY_SCHEMA, request.body, 'task transition body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    if (body.targetStatus === 'READY') {
      const targetTaskId = taskId(params.id);
      await bus.preflightAuthorizeAndCheckReceipt<void>({
        command: 'TransitionTask',
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        skipReceiptCheck: true,
        payload: {
          preflight: 'check_founder_proposal_dispatch_binding',
          taskId: targetTaskId,
          targetStatus: 'READY',
        },
        preflightCheck: async (tx) => {
          const taskDispatchRes = await tx.client.query<{
            readonly status: TaskStatus;
            readonly dispatch_id: string | null;
          }>(
            `SELECT status, metadata_json->>'founderProposalDispatchId' AS dispatch_id
             FROM opc.task
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, targetTaskId],
          );
          const taskMetaRow = taskDispatchRes.rows[0];
          if (taskMetaRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
          }
          if (
            taskMetaRow.status === 'DRAFT' &&
            taskMetaRow.dispatch_id !== null &&
            taskMetaRow.dispatch_id.trim().length > 0
          ) {
            const dispatchId = taskMetaRow.dispatch_id.trim();
            const uuidPattern =
              /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            if (!uuidPattern.test(dispatchId)) {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                'Proposal attachments and thread must be bound before transitioning task to READY',
              );
            }
            const tableCheck = await tx.client.query<{ readonly exists: string | null }>(
              `SELECT to_regclass('opc.proposal_dispatch')::text AS exists`,
            );
            if (tableCheck.rows[0]?.exists === null || tableCheck.rows[0]?.exists === undefined) {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                'Proposal attachments and thread must be bound before transitioning task to READY',
              );
            }
            const dispatchRes = await tx.client.query<{
              readonly phase: string;
              readonly task_id: string | null;
            }>(
              `SELECT phase, task_id
               FROM opc.proposal_dispatch
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, dispatchId],
            );
            const dispatchRow = dispatchRes.rows[0];
            if (
              dispatchRow === undefined ||
              dispatchRow.task_id !== params.id ||
              (dispatchRow.phase !== 'BOUND' && dispatchRow.phase !== 'DISPATCHED')
            ) {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                'Proposal attachments and thread must be bound before transitioning task to READY',
              );
            }
          }
        },
      });
    }

    if (body.targetStatus === 'CANCELLED' || body.targetStatus === 'CANCELLING') {
      if (auth.kind !== 'human') {
        const denyReason = 'Task cancellation via transition API is restricted to human principals';
        await bus.recordDeniedAudit({
          companyId: auth.companyId,
          principalId: auth.principalId,
          operation: 'TransitionTask',
          targetType: 'task',
          targetId: params.id,
          reason: denyReason,
          metadata: {
            route: 'POST /api/tasks/:id/transition',
            targetStatus: body.targetStatus,
            actorKind: auth.kind,
          },
        });
        throw new OpcError('FORBIDDEN', denyReason);
      }
      try {
        const cancelExec = await cancelTaskSafe(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          idempotencyKey,
          taskId: taskId(params.id),
          expectedVersion: body.expectedVersion,
          reason: body.reason ?? 'Task cancelled via transition API',
        });
        return await reply.code(200).send({
          ...cancelExec.result,
          completedAt: null,
          commandId: cancelExec.commandId,
          replayed: cancelExec.replayed,
        });
      } catch (error) {
        if (error instanceof OpcError && error.code === 'NOT_FOUND_OR_FORBIDDEN') {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
        }
        throw error;
      }
    }

    try {
      const execResult = await transitionTask(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        taskId: taskId(params.id),
        targetStatus: body.targetStatus,
        expectedVersion: body.expectedVersion,
        idempotencyKey,
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
      });

      return await reply.code(200).send({
        ...execResult.result,
        commandId: execResult.commandId,
        replayed: execResult.replayed,
      });
    } catch (error) {
      if (error instanceof OpcError && error.code === 'NOT_FOUND_OR_FORBIDDEN') {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }
      throw error;
    }
  });

  // POST /api/steps/:id/verify
  app.post('/api/steps/:id/verify', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'step id param');
    const body = parseWithZod(VERIFY_STEP_BODY_SCHEMA, request.body, 'step verify body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await verifyStep(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      stepId: stepId(params.id),
      verdict: body.verdict,
      evidenceRef: body.evidenceRef,
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
      ...(body.expectedResultId !== undefined ? { expectedResultId: body.expectedResultId } : {}),
      idempotencyKey,
    });

    return await reply.code(200).send({
      ...execResult.result,
      commandId: execResult.commandId,
      replayed: execResult.replayed,
    });
  });

  // GET /api/approvals/pending and GET /api/approvals
  const handleListApprovals = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_APPROVALS_QUERY_SCHEMA, request.query, 'approvals query');

    const execResult = await listPendingApprovals(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.taskId !== undefined ? { taskId: taskId(query.taskId) } : {}),
      ...(query.includeExpired !== undefined
        ? { includeExpired: query.includeExpired === 'true' || query.includeExpired === '1' }
        : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });

    const approveGrantExec = await bus.execute<{ readonly canApprove: boolean }>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'ApprovalsPreviewAuthCheck' },
      handler: async (tx) => ({
        result: {
          canApprove:
            tx.actor.kind === 'human' &&
            hasActiveGrant(tx.actor.grants, 'action.approve', tx.nowMs),
        },
        targetType: 'company',
        targetId: tx.companyId,
        auditSummary: 'Checked action.approve eligibility for rich approval previews',
      }),
    });
    const hasApproveGrant = approveGrantExec.result.canApprove;

    const approvals = execResult.result.map((item) => {
      const reviewRef = computeApprovalReviewRef({
        companyId: item.companyId,
        approvalId: item.approvalId,
        paramsHash: item.paramsHash,
        expiresAtIso: item.expiresAt,
      });
      const canSeeRichPreview =
        hasApproveGrant && item.requesterPrincipalId !== auth.principalId;

      return {
        approvalId: item.approvalId,
        companyId: item.companyId,
        actionIntentId: item.actionIntentId,
        taskId: item.taskId,
        stepId: item.stepId,
        runId: item.runId,
        capabilityRef: item.capabilityRef,
        targetRef: sanitizeApprovalDestinationForPublicView(item.targetRef, item.businessKey),
        businessKey: sanitizeApprovalDestinationForPublicView(item.businessKey),
        paramsHash: item.paramsHash,
        remaining: item.remaining,
        estimatedCostMicroUsd: item.estimatedCostMicroUsd,
        requesterPrincipalId: item.requesterPrincipalId,
        status: item.status,
        expiresAt: item.expiresAt,
        createdAt: item.createdAt,
        businessSummary: buildApprovalBusinessSummary({
          capabilityRef: item.capabilityRef,
          targetRef: item.targetRef,
          estimatedCostMicroUsd: item.estimatedCostMicroUsd,
        }),
        ...(canSeeRichPreview
          ? {
              businessPreview: buildApprovalBusinessPreview({
                capabilityRef: item.capabilityRef,
                targetRef: item.targetRef,
                businessKey: item.businessKey,
                params: item.params,
                paramsHash: item.paramsHash,
                reviewRef,
                estimatedCostMicroUsd: item.estimatedCostMicroUsd,
              }),
            }
          : {}),
        reviewRef,
      };
    });

    return await reply.code(200).send({
      approvals,
    });
  };
  app.get('/api/approvals/pending', handleListApprovals);
  app.get('/api/approvals', handleListApprovals);

  // GET /api/approvals/history — PG16-backed decision & approval history across actions, verifications, and clarifications
  app.get('/api/approvals/history', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      APPROVAL_HISTORY_QUERY_SCHEMA,
      request.query,
      'approval history query',
    );
    const category = query.category ?? 'all';
    const limit = query.limit ?? 50;
    const filterTaskId = query.taskId !== undefined ? taskId(query.taskId) : undefined;

    const execResult = await bus.execute<ApprovalHistoryResponse>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: {
        view: 'ApprovalHistory',
        category,
        limit,
        ...(filterTaskId !== undefined ? { taskId: filterTaskId } : {}),
      },
      handler: async (tx) => {
        const metaRes = await tx.client.query<{
          readonly eval_now: string;
          readonly clar_tbl: string | null;
          readonly revoke_cols: string | number;
        }>(
          `SELECT
             clock_timestamp()::text AS eval_now,
             to_regclass('opc.clarification_request')::text AS clar_tbl,
             (
               SELECT COUNT(*)
               FROM information_schema.columns
               WHERE table_schema = 'opc'
                 AND table_name = 'approval'
                 AND column_name IN ('revoked_by_principal_id', 'revoked_reason')
             ) AS revoke_cols`,
        );
        const metaRow = metaRes.rows[0];
        const evalNow = metaRow?.eval_now ?? tx.nowIso;
        const hasClarificationTable =
          metaRow?.clar_tbl !== null && metaRow?.clar_tbl !== undefined;
        const hasApprovalRevokeCols = Number(metaRow?.revoke_cols ?? 0) === 2;

        const items: ApprovalHistoryItemDto[] = [];
        let actionCount = 0;
        let verificationCount = 0;
        let clarificationCount = 0;

        // 1. Category: 'action'
        if (category === 'all' || category === 'action') {
          const actionParams: unknown[] =
            filterTaskId !== undefined
              ? [tx.companyId, evalNow, filterTaskId, limit]
              : [tx.companyId, evalNow, limit];
          const actionLimitParam = filterTaskId !== undefined ? '$4' : '$3';
          const actionRes = await tx.client.query<{
            readonly id: string;
            readonly task_id: string;
            readonly task_title: string;
            readonly step_id: string;
            readonly step_title: string;
            readonly issuer_id: string | null;
            readonly issuer_name: string | null;
            readonly revoked_by_principal_id: string | null;
            readonly revoker_name: string | null;
            readonly revoked_reason: string | null;
            readonly status: 'PENDING' | 'ACTIVE' | 'EXHAUSTED' | 'REVOKED' | 'EXPIRED';
            readonly expires_at: Date | string;
            readonly is_expired: boolean;
            readonly revoked_at: Date | string | null;
            readonly reason: string | null;
            readonly created_at: Date | string;
            readonly capability_ref: string;
            readonly business_key: string;
            readonly params_json: unknown;
            readonly estimated_cost: string | number;
            readonly approved_at: Date | string | null;
            readonly total_count: string | number;
          }>(
            `SELECT
               a.id,
               ai.task_id,
               t.title AS task_title,
               ai.step_id,
               s.title AS step_title,
               a.issuer_id,
               issuer.name AS issuer_name,
               ${hasApprovalRevokeCols ? 'a.revoked_by_principal_id' : 'NULL::uuid AS revoked_by_principal_id'},
               ${hasApprovalRevokeCols ? 'revoker.name AS revoker_name' : 'NULL::text AS revoker_name'},
               ${hasApprovalRevokeCols ? 'a.revoked_reason' : 'NULL::text AS revoked_reason'},
               a.status,
               a.expires_at,
               (a.expires_at <= $2::timestamptz) AS is_expired,
               a.revoked_at,
               a.reason,
               a.created_at,
               ai.capability_ref,
               ai.business_key,
               ai.params_json,
               ai.estimated_cost,
               appr_audit.approved_at,
               COUNT(*) OVER() AS total_count
             FROM opc.approval a
             JOIN opc.action_intent ai
               ON ai.company_id = a.company_id
              AND ai.id = a.action_intent_id
             JOIN opc.task t
               ON t.company_id = ai.company_id
              AND t.id = ai.task_id
             JOIN opc.step s
               ON s.company_id = ai.company_id
              AND s.id = ai.step_id
             LEFT JOIN opc.principal issuer
               ON issuer.company_id = a.company_id
              AND issuer.id = a.issuer_id
             ${
               hasApprovalRevokeCols
                 ? `LEFT JOIN opc.principal revoker
                      ON revoker.company_id = a.company_id
                     AND revoker.id = a.revoked_by_principal_id`
                 : ''
             }
             LEFT JOIN LATERAL (
               SELECT al.created_at AS approved_at
               FROM opc.audit_log al
               WHERE al.company_id = a.company_id
                 AND al.operation = 'ApproveAction'
                 AND al.decision = 'ALLOW'
                 AND al.target_type = 'approval'
                 AND al.target_id = a.id::text
               ORDER BY al.created_at ASC
               LIMIT 1
             ) appr_audit ON true
             WHERE a.company_id = $1
               AND (a.status <> 'PENDING' OR a.expires_at <= $2::timestamptz)
               ${filterTaskId !== undefined ? 'AND ai.task_id = $3' : ''}
             ORDER BY
               date_trunc(
                 'milliseconds',
                 CASE
                   WHEN a.status = 'REVOKED' THEN COALESCE(a.revoked_at, a.created_at)
                   WHEN a.issuer_id IS NOT NULL THEN COALESCE(appr_audit.approved_at, a.created_at)
                   ELSE a.expires_at
                 END
               ) DESC,
               a.id DESC
             LIMIT ${actionLimitParam}`,
            actionParams,
          );
          const firstActionRow = actionRes.rows[0];
          actionCount =
            firstActionRow !== undefined
              ? parseSafeIntColumn(firstActionRow.total_count, 'approval_history.action_count')
              : 0;

          for (const row of actionRes.rows) {
            const createdAtIso = parseTimestampColumn(row.created_at, 'approval.created_at').iso;
            const expiresAtIso = parseTimestampColumn(row.expires_at, 'approval.expires_at').iso;
            const approvedAuditIso =
              row.approved_at !== null
                ? parseTimestampColumn(row.approved_at, 'audit_log.created_at').iso
                : null;
            const revokedAtIso =
              row.revoked_at !== null
                ? parseTimestampColumn(row.revoked_at, 'approval.revoked_at').iso
                : null;

            const rawTargetRef = extractActionTargetRef(row.params_json, row.business_key);
            const safeTargetRef = sanitizeApprovalDestinationForPublicView(
              rawTargetRef,
              row.business_key,
            );
            const estimatedCostMicroUsd = parseBigIntColumn(
              row.estimated_cost,
              'action_intent.estimated_cost',
            ).toString();
            const baseBusinessSummary = buildApprovalBusinessSummary({
              capabilityRef: row.capability_ref,
              targetRef: safeTargetRef,
              estimatedCostMicroUsd,
            });
            const safeEmailSubject = extractSanitizedEmailSubjectForHistory(
              row.capability_ref,
              row.params_json,
            );
            const businessSummary = attachEmailSubjectToBusinessSummary(
              baseBusinessSummary,
              safeEmailSubject,
            );

            let effectiveLifecycleStatus: ApprovalHistoryEffectiveLifecycleStatus =
              (row.status === 'PENDING' || row.status === 'ACTIVE') && row.is_expired
                ? 'EXPIRED'
                : row.status === 'PENDING'
                  ? 'EXPIRED'
                  : row.status;

            let decisionOutcome: ApprovalHistoryDecisionOutcome;
            let decidedAt: string | null;
            let actorPrincipalId: string | null;
            let actorName: string | null;
            let notes: string | null;
            let approvedAt: string | null;
            let approverName: string | null;

            if (row.status === 'REVOKED') {
              decisionOutcome = 'REVOKED';
              effectiveLifecycleStatus = 'REVOKED';
              decidedAt = revokedAtIso;
              actorPrincipalId = row.revoked_by_principal_id ?? null;
              actorName = row.revoker_name ?? null;
              notes = row.revoked_reason ?? row.reason ?? null;
              approvedAt = approvedAuditIso ?? (row.issuer_id !== null ? createdAtIso : null);
              approverName = row.issuer_id !== null ? (row.issuer_name ?? null) : null;
            } else if (row.issuer_id !== null) {
              decisionOutcome = 'APPROVED';
              decidedAt = approvedAuditIso ?? createdAtIso;
              actorPrincipalId = row.issuer_id;
              actorName = row.issuer_name ?? null;
              notes = row.reason ?? null;
              approvedAt = decidedAt;
              approverName = actorName;
            } else {
              decisionOutcome = 'EXPIRED_UNAPPROVED';
              effectiveLifecycleStatus = 'EXPIRED';
              decidedAt = expiresAtIso;
              actorPrincipalId = null;
              actorName = null;
              notes = row.reason ?? null;
              approvedAt = null;
              approverName = null;
            }

            items.push({
              id: row.id,
              category: 'action',
              taskId: row.task_id,
              taskTitle: row.task_title,
              stepId: row.step_id,
              stepTitle: row.step_title,
              title: businessSummary,
              summary: businessSummary,
              decisionOutcome,
              effectiveLifecycleStatus,
              actorPrincipalId,
              actorName,
              decidedAt,
              recordedAt: createdAtIso,
              notes,
              approvedAt,
              approverName,
              estimatedCostMicroUsd,
              capabilityRef: row.capability_ref,
              targetRef: safeTargetRef,
            });
          }
        } else {
          const actionCountParams: unknown[] =
            filterTaskId !== undefined
              ? [tx.companyId, evalNow, filterTaskId]
              : [tx.companyId, evalNow];
          const actionCountRes = await tx.client.query<{ readonly cnt: string | number }>(
            `SELECT COUNT(*) AS cnt
             FROM opc.approval a
             JOIN opc.action_intent ai
               ON ai.company_id = a.company_id
              AND ai.id = a.action_intent_id
             JOIN opc.task t
               ON t.company_id = ai.company_id
              AND t.id = ai.task_id
             JOIN opc.step s
               ON s.company_id = ai.company_id
              AND s.id = ai.step_id
             WHERE a.company_id = $1
               AND (a.status <> 'PENDING' OR a.expires_at <= $2::timestamptz)
               ${filterTaskId !== undefined ? 'AND ai.task_id = $3' : ''}`,
            actionCountParams,
          );
          actionCount = parseSafeIntColumn(
            actionCountRes.rows[0]?.cnt ?? 0,
            'approval_history.action_count',
          );
        }

        // 2. Category: 'verification'
        if (category === 'all' || category === 'verification') {
          const verificationParams: unknown[] =
            filterTaskId !== undefined
              ? [tx.companyId, filterTaskId, limit]
              : [tx.companyId, limit];
          const verificationLimitParam = filterTaskId !== undefined ? '$3' : '$2';
          const verificationRes = await tx.client.query<{
            readonly id: string;
            readonly task_id: string;
            readonly task_title: string;
            readonly step_id: string;
            readonly step_title: string;
            readonly verifier_principal_id: string | null;
            readonly verifier_name: string | null;
            readonly verdict: 'PASS' | 'RETRY' | 'FAIL';
            readonly verification_notes: string | null;
            readonly submitted_at: Date | string;
            readonly verified_at: Date | string | null;
            readonly total_count: string | number;
          }>(
            `SELECT
               sr.id,
               sr.task_id,
               t.title AS task_title,
               sr.step_id,
               s.title AS step_title,
               sr.verifier_principal_id,
               verifier.name AS verifier_name,
               sr.verdict,
               sr.verification_notes,
               sr.submitted_at,
               sr.verified_at,
               COUNT(*) OVER() AS total_count
             FROM opc.step_result sr
             JOIN opc.task t
               ON t.company_id = sr.company_id
              AND t.id = sr.task_id
             JOIN opc.step s
               ON s.company_id = sr.company_id
              AND s.id = sr.step_id
             LEFT JOIN opc.principal verifier
               ON verifier.company_id = sr.company_id
              AND verifier.id = sr.verifier_principal_id
             WHERE sr.company_id = $1
               AND sr.verdict <> 'PENDING'
               ${filterTaskId !== undefined ? 'AND sr.task_id = $2' : ''}
             ORDER BY
               date_trunc('milliseconds', COALESCE(sr.verified_at, sr.submitted_at)) DESC,
               sr.id DESC
             LIMIT ${verificationLimitParam}`,
            verificationParams,
          );
          const firstVerRow = verificationRes.rows[0];
          verificationCount =
            firstVerRow !== undefined
              ? parseSafeIntColumn(firstVerRow.total_count, 'approval_history.verification_count')
              : 0;

          for (const row of verificationRes.rows) {
            const submittedAtIso = parseTimestampColumn(
              row.submitted_at,
              'step_result.submitted_at',
            ).iso;
            const verifiedAtIso =
              row.verified_at !== null
                ? parseTimestampColumn(row.verified_at, 'step_result.verified_at').iso
                : null;
            const displayStepTitle =
              row.step_title.trim().length > 0 ? row.step_title : row.task_title;

            items.push({
              id: row.id,
              category: 'verification',
              taskId: row.task_id,
              taskTitle: row.task_title,
              stepId: row.step_id,
              stepTitle: row.step_title,
              title: `阶段成果验收：${displayStepTitle}`,
              summary: `任务「${row.task_title}」步骤「${displayStepTitle}」${VERIFICATION_VERDICT_SUMMARY_LABEL[row.verdict]}`,
              decisionOutcome: row.verdict,
              effectiveLifecycleStatus: row.verdict,
              actorPrincipalId: row.verifier_principal_id ?? null,
              actorName: row.verifier_name ?? null,
              decidedAt: verifiedAtIso,
              recordedAt: submittedAtIso,
              notes: row.verification_notes ?? null,
            });
          }
        } else {
          const verificationCountParams: unknown[] =
            filterTaskId !== undefined ? [tx.companyId, filterTaskId] : [tx.companyId];
          const verificationCountRes = await tx.client.query<{ readonly cnt: string | number }>(
            `SELECT COUNT(*) AS cnt
             FROM opc.step_result sr
             JOIN opc.task t
               ON t.company_id = sr.company_id
              AND t.id = sr.task_id
             JOIN opc.step s
               ON s.company_id = sr.company_id
              AND s.id = sr.step_id
             WHERE sr.company_id = $1
               AND sr.verdict <> 'PENDING'
               ${filterTaskId !== undefined ? 'AND sr.task_id = $2' : ''}`,
            verificationCountParams,
          );
          verificationCount = parseSafeIntColumn(
            verificationCountRes.rows[0]?.cnt ?? 0,
            'approval_history.verification_count',
          );
        }

        // 3. Category: 'clarification'
        if (hasClarificationTable) {
          if (category === 'all' || category === 'clarification') {
            const clarificationParams: unknown[] =
              filterTaskId !== undefined
                ? [tx.companyId, filterTaskId, limit]
                : [tx.companyId, limit];
            const clarificationLimitParam = filterTaskId !== undefined ? '$3' : '$2';
            const clarificationRes = await tx.client.query<{
              readonly id: string;
              readonly task_id: string;
              readonly task_title: string;
              readonly step_id: string;
              readonly step_title: string;
              readonly question: string;
              readonly status: 'ANSWERED' | 'CANCELLED' | 'EXPIRED';
              readonly answer_text: string | null;
              readonly answered_by_principal_id: string | null;
              readonly answerer_name: string | null;
              readonly answered_at: Date | string | null;
              readonly created_at: Date | string;
              readonly total_count: string | number;
            }>(
              `SELECT
                 cr.id,
                 cr.task_id,
                 t.title AS task_title,
                 cr.step_id,
                 s.title AS step_title,
                 cr.question,
                 cr.status,
                 cr.answer_text,
                 cr.answered_by_principal_id,
                 answerer.name AS answerer_name,
                 cr.answered_at,
                 cr.created_at,
                 COUNT(*) OVER() AS total_count
               FROM opc.clarification_request cr
               JOIN opc.task t
                 ON t.company_id = cr.company_id
                AND t.id = cr.task_id
               JOIN opc.step s
                 ON s.company_id = cr.company_id
                AND s.id = cr.step_id
               LEFT JOIN opc.principal answerer
                 ON answerer.company_id = cr.company_id
                AND answerer.id = cr.answered_by_principal_id
               WHERE cr.company_id = $1
                 AND cr.status <> 'OPEN'
                 ${filterTaskId !== undefined ? 'AND cr.task_id = $2' : ''}
               ORDER BY
                 date_trunc(
                   'milliseconds',
                   CASE
                     WHEN cr.status = 'ANSWERED' THEN COALESCE(cr.answered_at, cr.created_at)
                     ELSE cr.created_at
                   END
                 ) DESC,
                 cr.id DESC
               LIMIT ${clarificationLimitParam}`,
              clarificationParams,
            );
            const firstClarRow = clarificationRes.rows[0];
            clarificationCount =
              firstClarRow !== undefined
                ? parseSafeIntColumn(
                    firstClarRow.total_count,
                    'approval_history.clarification_count',
                  )
                : 0;

            for (const row of clarificationRes.rows) {
              const createdAtIso = parseTimestampColumn(
                row.created_at,
                'clarification_request.created_at',
              ).iso;
              const isAnswered = row.status === 'ANSWERED';
              const answeredAtIso =
                isAnswered && row.answered_at !== null
                  ? parseTimestampColumn(row.answered_at, 'clarification_request.answered_at').iso
                  : null;
              const displayStepTitle =
                row.step_title.trim().length > 0 ? row.step_title : row.task_title;

              items.push({
                id: row.id,
                category: 'clarification',
                taskId: row.task_id,
                taskTitle: row.task_title,
                stepId: row.step_id,
                stepTitle: row.step_title,
                title: `任务澄清：${displayStepTitle}`,
                summary: row.question,
                decisionOutcome: row.status,
                effectiveLifecycleStatus: row.status,
                actorPrincipalId: isAnswered ? (row.answered_by_principal_id ?? null) : null,
                actorName: isAnswered ? (row.answerer_name ?? null) : null,
                decidedAt: isAnswered ? answeredAtIso : null,
                recordedAt: createdAtIso,
                notes: isAnswered ? (row.answer_text ?? null) : null,
              });
            }
          } else {
            const clarificationCountParams: unknown[] =
              filterTaskId !== undefined ? [tx.companyId, filterTaskId] : [tx.companyId];
            const clarificationCountRes = await tx.client.query<{
              readonly cnt: string | number;
            }>(
              `SELECT COUNT(*) AS cnt
               FROM opc.clarification_request cr
               JOIN opc.task t
                 ON t.company_id = cr.company_id
                AND t.id = cr.task_id
               JOIN opc.step s
                 ON s.company_id = cr.company_id
                AND s.id = cr.step_id
               WHERE cr.company_id = $1
                 AND cr.status <> 'OPEN'
                 ${filterTaskId !== undefined ? 'AND cr.task_id = $2' : ''}`,
              clarificationCountParams,
            );
            clarificationCount = parseSafeIntColumn(
              clarificationCountRes.rows[0]?.cnt ?? 0,
              'approval_history.clarification_count',
            );
          }
        }

        items.sort((a, b) => {
          const tsA = Date.parse(a.decidedAt ?? a.recordedAt);
          const tsB = Date.parse(b.decidedAt ?? b.recordedAt);
          if (tsB !== tsA) {
            return tsB - tsA;
          }
          if (b.id > a.id) {
            return 1;
          }
          if (b.id < a.id) {
            return -1;
          }
          return 0;
        });

        const pagedItems = items.slice(0, limit);
        const counts: ApprovalHistoryCountsDto = {
          action: actionCount,
          verification: verificationCount,
          clarification: clarificationCount,
          total: actionCount + verificationCount + clarificationCount,
        };

        return {
          result: {
            items: pagedItems,
            counts,
          },
          targetType: 'approval',
          targetId: filterTaskId ?? tx.companyId,
          auditSummary: `Read approval history (category=${category}, returned=${pagedItems.length}, total=${counts.total})`,
        };
      },
    });

    return await reply.code(200).send(execResult.result);
  });

  // POST /api/approvals/:id/approve
  app.post('/api/approvals/:id/approve', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'approval id param');
    const body = parseWithZod(APPROVE_ACTION_BODY_SCHEMA, request.body, 'approve action body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);
    const targetApprovalId = approvalId(params.id);

    let resolvedExpectedParamsHash: string;
    if (body.reviewRef !== undefined) {
      if (
        body.remaining !== undefined ||
        body.expiresAtIso !== undefined ||
        body.expiresInMs !== undefined
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Cannot override remaining, expiresAtIso, or expiresInMs when approving with reviewRef',
        );
      }

      const providedReviewRef = body.reviewRef;
      let resolvedFromReviewRef: string | null = null;
      await bus.preflightAuthorizeAndCheckReceipt<void>({
        command: 'ApproveAction',
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        skipReceiptCheck: true,
        payload: {
          preflight: 'resolve_approval_review_ref',
          approvalId: targetApprovalId,
          actionIntentId: body.actionIntentId ?? null,
        },
        resolveAuthContext: async (tx) => {
          const row = (
            await tx.client.query<{
              readonly requester_principal_id: string;
            }>(
              `SELECT requester_principal_id
               FROM opc.approval
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, targetApprovalId],
            )
          ).rows[0];
          const primarySentinel = principalId('00000000-0000-0000-0000-000000000000');
          const altSentinel = principalId('00000000-0000-0000-0000-000000000001');
          const sentinelRequesterId =
            tx.actor.principalId === primarySentinel ? altSentinel : primarySentinel;
          return {
            resource: {
              companyId: tx.companyId,
              requesterPrincipalId:
                row !== undefined ? principalId(row.requester_principal_id) : sentinelRequesterId,
            },
          };
        },
        preflightCheck: async (tx) => {
          const row = (
            await tx.client.query<{
              readonly id: string;
              readonly params_hash: string;
              readonly expires_at: Date | string;
            }>(
              `SELECT id, params_hash, expires_at
               FROM opc.approval
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, targetApprovalId],
            )
          ).rows[0];

          if (row === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Approval not found or access denied');
          }

          const expiresAtIso = parseTimestampColumn(row.expires_at, 'approval.expires_at').iso;
          const expectedReviewRef = computeApprovalReviewRef({
            companyId: tx.companyId,
            approvalId: row.id,
            paramsHash: row.params_hash,
            expiresAtIso,
          });

          const providedBuf = Buffer.from(providedReviewRef, 'utf8');
          const expectedBuf = Buffer.from(expectedReviewRef, 'utf8');
          if (
            providedBuf.byteLength !== expectedBuf.byteLength ||
            !timingSafeEqual(providedBuf, expectedBuf)
          ) {
            throw new OpcError('CONFLICT_CAS', 'Approval reviewRef mismatch', {
              approvalId: targetApprovalId,
            });
          }

          if (body.expectedParamsHash !== undefined && body.expectedParamsHash !== row.params_hash) {
            throw new OpcError('CONFLICT_CAS', 'Approval expectedParamsHash conflicts with reviewRef', {
              approvalId: targetApprovalId,
            });
          }

          resolvedFromReviewRef = row.params_hash;
        },
      });
      if (resolvedFromReviewRef === null) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Approval not found or access denied');
      }
      resolvedExpectedParamsHash = resolvedFromReviewRef;
    } else {
      resolvedExpectedParamsHash = body.expectedParamsHash!;
    }

    const execResult = await approveAction(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      approvalId: targetApprovalId,
      expectedParamsHash: resolvedExpectedParamsHash,
      idempotencyKey,
      ...(body.actionIntentId !== undefined
        ? { actionIntentId: actionId(body.actionIntentId) }
        : {}),
      ...(body.reviewRef === undefined && body.remaining !== undefined
        ? { remaining: body.remaining }
        : {}),
      ...(body.reviewRef === undefined && body.expiresAtIso !== undefined
        ? { expiresAtIso: body.expiresAtIso }
        : {}),
      ...(body.reviewRef === undefined && body.expiresInMs !== undefined
        ? { expiresInMs: body.expiresInMs }
        : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await reply.code(200).send({
      ...execResult.result,
      commandId: execResult.commandId,
      replayed: execResult.replayed,
    });
  });

  // GET /api/actions/reconcilable — Operator view of UNKNOWN / HANDOFF_MARKED / ACKNOWLEDGED attempts
  app.get('/api/actions/reconcilable', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(
      LIST_RECONCILABLE_ACTIONS_QUERY_SCHEMA,
      request.query,
      'reconcilable actions query',
    );
    const limit = query.limit ?? 50;

    const execResult = await bus.execute<readonly ReconcilableActionAttemptView[]>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: {
        view: 'ListReconcilableActionAttempts',
        status: query.status ?? null,
        limit,
      },
      handler: async (tx) => {
        const rows = (
          await tx.client.query<{
            readonly dispatch_attempt_id: string;
            readonly action_intent_id: string;
            readonly task_id: string;
            readonly step_id: string;
            readonly run_id: string;
            readonly lease_id: string;
            readonly producer_principal_id: string;
            readonly requester_principal_id: string;
            readonly capability_ref: string;
            readonly business_key: string;
            readonly params_json: unknown;
            readonly attempt_status: ReconcilableAttemptStatus;
            readonly intent_status: ActionIntentStatus;
            readonly created_at: Date | string;
            readonly updated_at: Date | string;
          }>(
            query.status !== undefined
              ? `SELECT
                   da.id AS dispatch_attempt_id,
                   da.action_intent_id,
                   da.task_id,
                   da.step_id,
                   da.run_id,
                   da.lease_id,
                   da.producer_principal_id,
                   ai.requester_principal_id,
                   ai.capability_ref,
                   ai.business_key,
                   ai.params_json,
                   da.status AS attempt_status,
                   ai.status AS intent_status,
                   da.created_at,
                   da.updated_at
                 FROM opc.dispatch_attempt da
                 JOIN opc.action_intent ai
                   ON ai.company_id = da.company_id
                  AND ai.id = da.action_intent_id
                 WHERE da.company_id = $1
                   AND da.status = $2
                 ORDER BY da.created_at DESC, da.id DESC
                 LIMIT $3`
              : `SELECT
                   da.id AS dispatch_attempt_id,
                   da.action_intent_id,
                   da.task_id,
                   da.step_id,
                   da.run_id,
                   da.lease_id,
                   da.producer_principal_id,
                   ai.requester_principal_id,
                   ai.capability_ref,
                   ai.business_key,
                   ai.params_json,
                   da.status AS attempt_status,
                   ai.status AS intent_status,
                   da.created_at,
                   da.updated_at
                 FROM opc.dispatch_attempt da
                 JOIN opc.action_intent ai
                   ON ai.company_id = da.company_id
                  AND ai.id = da.action_intent_id
                 WHERE da.company_id = $1
                   AND da.status IN ('UNKNOWN', 'HANDOFF_MARKED', 'ACKNOWLEDGED')
                 ORDER BY da.created_at DESC, da.id DESC
                 LIMIT $2`,
            query.status !== undefined ? [tx.companyId, query.status, limit] : [tx.companyId, limit],
          )
        ).rows;

        const attempts: ReconcilableActionAttemptView[] = rows.map((row) => ({
          dispatchAttemptId: row.dispatch_attempt_id,
          actionIntentId: actionId(row.action_intent_id),
          taskId: taskId(row.task_id),
          stepId: stepId(row.step_id),
          runId: runId(row.run_id),
          leaseId: leaseId(row.lease_id),
          producerPrincipalId: principalId(row.producer_principal_id),
          requesterPrincipalId: principalId(row.requester_principal_id),
          capabilityRef: row.capability_ref,
          businessKey: sanitizeApprovalDestinationForPublicView(row.business_key),
          targetRef: sanitizeApprovalDestinationForPublicView(
            extractActionTargetRef(row.params_json, row.business_key),
            row.business_key,
          ),
          attemptStatus: row.attempt_status,
          intentStatus: row.intent_status,
          createdAt: parseTimestampColumn(row.created_at, 'dispatch_attempt.created_at').iso,
          updatedAt: parseTimestampColumn(row.updated_at, 'dispatch_attempt.updated_at').iso,
        }));

        return {
          result: attempts,
          targetType: 'company',
          targetId: tx.companyId,
          auditSummary: `Listed ${attempts.length} reconcilable action dispatch attempt(s)`,
        };
      },
    });

    return await reply.code(200).send({
      attempts: execResult.result,
    });
  });

  // POST /api/actions/attempts/:dispatchAttemptId/reconcile (+ alias /api/actions/:dispatchAttemptId/reconcile)
  const handleReconcileActionAttempt = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(
      DISPATCH_ATTEMPT_ID_PARAM_SCHEMA,
      request.params,
      'dispatchAttemptId param',
    );
    const body = parseWithZod(
      RECONCILE_FACT_BODY_SCHEMA,
      request.body,
      'reconcile action attempt body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await reconcileFact(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      dispatchAttemptId: params.dispatchAttemptId,
      resolvedAttemptStatus: body.resolvedAttemptStatus,
      ...(body.resolvedIntentStatus !== undefined
        ? { resolvedIntentStatus: body.resolvedIntentStatus }
        : {}),
      evidenceRef: body.evidenceRef,
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
      ...(body.providerAccount !== undefined ? { providerAccount: body.providerAccount } : {}),
      ...(body.receiptKey !== undefined ? { receiptKey: body.receiptKey } : {}),
      ...(body.evidence !== undefined ? { evidence: body.evidence } : {}),
      ...(body.releaseReservationOnNoEffect !== undefined
        ? { releaseReservationOnNoEffect: body.releaseReservationOnNoEffect }
        : {}),
      idempotencyKey,
    });

    return await reply.code(200).send(
      serializeJsonSafe({
        ...execResult.result,
        commandId: execResult.commandId,
        replayed: execResult.replayed,
      }),
    );
  };
  app.post('/api/actions/attempts/:dispatchAttemptId/reconcile', handleReconcileActionAttempt);
  app.post('/api/actions/:dispatchAttemptId/reconcile', handleReconcileActionAttempt);

  // PUT /api/quota
  app.put('/api/quota', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(SET_QUOTA_BODY_SCHEMA, request.body, 'quota update body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await setQuotaPolicy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      expectedVersion: body.expectedVersion,
      maxAgents: body.maxAgents,
      maxRequests: body.maxRequests,
      maxQueued: body.maxQueued,
      maxWaitMs: body.maxWaitMs,
      ...(body.approvalRef !== undefined ? { approvalRef: body.approvalRef } : {}),
      idempotencyKey,
    });

    return await reply.code(200).send({
      ...execResult.result,
      commandId: execResult.commandId,
      replayed: execResult.replayed,
    });
  });

  // POST /api/company/stop
  app.post('/api/company/stop', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(STOP_COMPANY_BODY_SCHEMA, request.body ?? {}, 'stop company body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await stopCompany(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    if (notifier !== undefined && !execResult.replayed) {
      void notifier
        .notify({
          eventKind: 'company_stopped',
          companyId: execResult.result.companyId,
          title: 'Company Emergency Stop Activated',
          summary: `Stop epoch ${execResult.result.stopEpoch}: ${execResult.result.reason}`,
          details: {
            stopEpoch: execResult.result.stopEpoch,
            recoveryEpoch: execResult.result.recoveryEpoch,
            reason: execResult.result.reason,
            activeLeaseCount: execResult.result.activeLeases.length,
            inFlightDispatchCount: execResult.result.inFlightDispatchAttempts.length,
          },
          occurredAt: new Date().toISOString(),
        })
        .catch(() => undefined);
    }

    return await reply.code(200).send({
      ...execResult.result,
      commandId: execResult.commandId,
      replayed: execResult.replayed,
    });
  });

  // POST /api/company/rearm
  app.post('/api/company/rearm', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(REARM_COMPANY_BODY_SCHEMA, request.body, 'rearm company body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await rearmCompany(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      expectedStopEpoch: body.expectedStopEpoch,
      ...(body.expectedRecoveryEpoch !== undefined
        ? { expectedRecoveryEpoch: body.expectedRecoveryEpoch }
        : {}),
      approvalRef: body.approvalRef,
      ...(body.reconciliationInventoryRef !== undefined
        ? { reconciliationInventoryRef: body.reconciliationInventoryRef }
        : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
      idempotencyKey,
    },
    drDeps?.epochAnchor !== undefined ? { recoveryAuthority: drDeps.epochAnchor } : undefined);

    return await reply.code(200).send(
      serializeJsonSafe({
        ...execResult.result,
        commandId: execResult.commandId,
        replayed: execResult.replayed,
      }),
    );
  });

  // GET /api/events/stream (authorized SSE projection stream; supports ?once=1 for deterministic snapshots)
  app.get('/api/events/stream', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(EVENT_STREAM_QUERY_SCHEMA, request.query, 'event stream query');

    const assertLiveBearerIdentity = async (): Promise<void> => {
      const liveAuth = await authenticateBearerRequest(pool, request);
      if (
        liveAuth.companyId !== auth.companyId ||
        liveAuth.principalId !== auth.principalId
      ) {
        throw new OpcError('UNAUTHORIZED', 'Bearer token identity changed');
      }
    };

    const lastEventIdHeader = request.headers['last-event-id'];
    const rawAfterSeq =
      query.afterSeq ??
      (typeof lastEventIdHeader === 'string' && /^\d+$/.test(lastEventIdHeader.trim())
        ? lastEventIdHeader.trim()
        : undefined);
    const initialAfterSeq = rawAfterSeq !== undefined ? BigInt(rawAfterSeq) : undefined;
    const limit = query.limit ?? 100;
    const purpose = query.purpose ?? 'sse.stream';
    const scopeRef = query.scopeRef ?? '*';
    const once = query.once === '1' || query.once === 'true';
    const pollIntervalMs = query.pollIntervalMs ?? 500;

    const subExec = await configureEventSubscription(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      purpose,
      scopeRef,
    });
    const sub = subExec.result;

    const initialBatch = await readEvents(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      subscriptionId: sub.subscriptionId,
      generation: sub.generation,
      ...(initialAfterSeq !== undefined ? { afterSeq: initialAfterSeq } : {}),
      limit,
    });

    // Revalidate bearer token after fetching the initial batch and before opening/writing SSE frames.
    await assertLiveBearerIdentity();

    let cursor = initialAfterSeq ?? BigInt(sub.ackedSeq);

    reply.hijack();

    let closed = false;
    let polling = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const cleanup = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      activeStreamClosers.delete(cleanup);
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        try {
          reply.raw.end();
        } catch {
          // ignore write-after-end / destroyed socket errors during teardown
        }
      }
    };

    const isSocketClosed = (): boolean =>
      closed || request.raw.destroyed || reply.raw.destroyed || reply.raw.writableEnded;

    const safeWrite = (chunk: string): boolean => {
      if (isSocketClosed()) {
        cleanup();
        return false;
      }
      try {
        reply.raw.write(chunk);
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    activeStreamClosers.add(cleanup);
    request.raw.on('close', cleanup);
    request.raw.on('error', cleanup);
    reply.raw.on('close', cleanup);
    reply.raw.on('error', cleanup);

    if (isSocketClosed()) {
      cleanup();
      return reply;
    }

    try {
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
    } catch {
      cleanup();
      return reply;
    }

    if (initialBatch.result.events.length === 0) {
      if (!safeWrite(`: latestVisibleSeq=${initialBatch.result.latestVisibleSeq}\n\n`)) {
        return reply;
      }
    } else {
      for (const ev of initialBatch.result.events) {
        if (!safeWrite(formatSseFrame(ev))) {
          return reply;
        }
        const seq = BigInt(ev.streamSequence);
        if (seq > cursor) {
          cursor = seq;
        }
      }
    }

    if (once || isSocketClosed()) {
      cleanup();
      return reply;
    }

    timer = setInterval(() => {
      if (closed || polling) {
        return;
      }
      if (isSocketClosed()) {
        cleanup();
        return;
      }
      polling = true;
      void (async () => {
        try {
          await assertLiveBearerIdentity();
          const nextBatch = await readEvents(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            subscriptionId: sub.subscriptionId,
            generation: sub.generation,
            afterSeq: cursor,
            limit,
          });
          if (isSocketClosed()) {
            cleanup();
            return;
          }
          await assertLiveBearerIdentity();
          if (isSocketClosed()) {
            cleanup();
            return;
          }
          if (nextBatch.result.events.length === 0) {
            safeWrite(': keepalive\n\n');
            return;
          }
          for (const ev of nextBatch.result.events) {
            if (!safeWrite(formatSseFrame(ev))) {
              return;
            }
            const seq = BigInt(ev.streamSequence);
            if (seq > cursor) {
              cursor = seq;
            }
          }
        } catch (err: unknown) {
          if (!isSocketClosed()) {
            const msg = err instanceof OpcError ? err.message : 'Stream read error';
            safeWrite(`event: error\ndata: ${JSON.stringify({ message: msg })}\n\n`);
          }
          cleanup();
        } finally {
          polling = false;
        }
      })();
    }, pollIntervalMs);
    timer.unref();

    return reply;
  });

  // Founder Desk, Session Identity, Targeted Task Detail & Audience-Scoped Deliverables endpoints
  registerFounderDeskRoutes(app, {
    pool,
    bus,
    ...(modelGateway !== undefined ? { modelGateway } : {}),
    ...(artifactStore !== undefined ? { artifactStore } : {}),
    ...(mcpGateway !== undefined ? { mcpGateway } : {}),
    ...(externalMcpManager !== undefined ? { externalMcpManager } : {}),
    ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    ...(sandboxRunner !== undefined ? { hasMediaSandbox: true } : {}),
    ...(coordinatorPrincipalId !== undefined ? { coordinatorPrincipalId } : {}),
  });

  // Phase A persistent threads, streaming media upload/Range playback, and proposal dispatch
  registerFounderThreadsRoutes(app, {
    pool,
    bus,
    ...(artifactStore !== undefined ? { artifactStore } : {}),
    ...(modelGateway !== undefined ? { modelGateway } : {}),
    ...(mcpGateway !== undefined ? { mcpGateway } : {}),
    ...(externalMcpManager !== undefined ? { externalMcpManager } : {}),
    ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    ...(sandboxRunner !== undefined ? { hasMediaSandbox: true } : {}),
    ...(coordinatorPrincipalId !== undefined ? { coordinatorPrincipalId } : {}),
  });

  // External MCP server management & live tool inspection endpoints (AI Ops)
  registerMcpRoutes(app, {
    pool,
    bus,
    ...(mcpGateway !== undefined ? { mcpGateway } : {}),
    ...(externalMcpManager !== undefined ? { externalMcpManager } : {}),
    ...(artifactStore !== undefined ? { artifactStore } : {}),
    ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    ...(trustedRawStdioCompanyId !== undefined ? { trustedRawStdioCompanyId } : {}),
  });

  // Phase 2 M2 Organization, LCA Routing, Mailbox, Handoffs & Dynamic HR endpoints
  registerOrgRoutes(app, { pool, bus });

  // Phase 3 M3 Memory, Hybrid RAG, Capability Registry, Evolution Firewall & A/B/C Experiment endpoints
  registerEvolutionRoutes(app, {
    pool,
    bus,
    ...(embeddingProvider !== undefined ? { embeddingProvider } : {}),
    ...(mcpGateway !== undefined ? { mcpGateway } : {}),
    ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    ...(codingRuntime !== undefined ? { codingRuntime } : {}),
    ...(artifactStore !== undefined ? { artifactStore } : {}),
    ...(experimentArmRunner !== undefined ? { experimentArmRunner } : {}),
    ...(experimentOutputEvaluator !== undefined ? { experimentOutputEvaluator } : {}),
  });

  // Phase 4 M4 Business Ops, Five-State Revenue, Proactive/Attention, Replay & DR endpoints
  registerOperationsRoutes(app, {
    pool,
    bus,
    ...(artifactStore !== undefined ? { artifactStore } : {}),
    ...(drDeps !== undefined ? { drDeps } : {}),
  });

  // Phase 5 M5 Maturity & SLO Windows, Tech Debt / Controlled Retirement & Provider Continuity endpoints
  registerMaturityRoutes(app, {
    pool,
    bus,
    ...(modelGateway !== undefined ? { modelGateway } : {}),
    ...(fallbackModelGateway !== undefined ? { fallbackModelGateway } : {}),
    ...(mcpGateway !== undefined ? { mcpGateway } : {}),
    ...(continuityDeps !== undefined ? { continuityDeps } : {}),
  });

  // Phase 6 M6 Resource Optimization, Heterogeneous Compute & Distillation Research endpoints
  registerOptimizationRoutes(app, {
    pool,
    bus,
    ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    ...(artifactStore !== undefined ? { artifactStore } : {}),
    ...(computeTerminationVerifier !== undefined ? { computeTerminationVerifier } : {}),
    ...(speculativeBranchEvaluator !== undefined ? { speculativeBranchEvaluator } : {}),
    ...(speculativeCostMeter !== undefined ? { speculativeCostMeter } : {}),
    ...(speculativeSettlerPrincipalId !== undefined ? { speculativeSettlerPrincipalId } : {}),
    ...(speculativeTrustedVerifierPrincipalId !== undefined
      ? { speculativeTrustedVerifierPrincipalId }
      : {}),
  });

  // Phase 7 M7 Controlled Self-Diagnosis, Isolated Staging/CI & Canary Rollback endpoints
  registerSelfRdRoutes(app, {
    pool,
    bus,
    ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    ...(codingRuntime !== undefined ? { codingRuntime } : {}),
    ...(artifactStore !== undefined ? { artifactStore } : {}),
    ...(stagingPatchRunner !== undefined ? { stagingPatchRunner } : {}),
    ...(stagingCiVerifier !== undefined ? { stagingCiVerifier } : {}),
  });

  // Static SPA serving for built Founder Console bundle (when present)
  let realDistRoot: string | null = null;
  let indexHtmlPath: string | null = null;
  if (consoleDistDir !== undefined && existsSync(consoleDistDir)) {
    try {
      const distLstat = lstatSync(consoleDistDir);
      if (!distLstat.isSymbolicLink() && distLstat.isDirectory()) {
        const candidateRoot = realpathSync(consoleDistDir);
        const candidateIndex = resolve(candidateRoot, 'index.html');
        if (existsSync(candidateIndex)) {
          const indexLstat = lstatSync(candidateIndex);
          if (!indexLstat.isSymbolicLink()) {
            const realIndex = realpathSync(candidateIndex);
            const idxRel = relative(candidateRoot, realIndex);
            if (
              idxRel.length > 0 &&
              !idxRel.startsWith('..') &&
              !isAbsolute(idxRel) &&
              statSync(realIndex).isFile()
            ) {
              realDistRoot = candidateRoot;
              indexHtmlPath = realIndex;
            }
          }
        }
      }
    } catch {
      realDistRoot = null;
      indexHtmlPath = null;
    }
  }

  app.setNotFoundHandler(async (request, reply) => {
    const rawTarget = request.raw.url ?? request.url;
    const rawPath = (rawTarget.split('?')[0] ?? '/').trim();
    if (rawPath.startsWith('/api/') || rawPath === '/api') {
      return await reply.code(404).send({
        error: {
          code: 'NOT_FOUND_OR_FORBIDDEN',
          message: 'API route not found',
        },
      });
    }

    const cleanPathname = extractCleanRawPathname(rawTarget);
    if (cleanPathname === null) {
      return await reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request path',
        },
      });
    }

    const normalizedApiPath = cleanPathname.replace(/\/+/g, '/');
    if (normalizedApiPath === '/api' || normalizedApiPath.startsWith('/api/')) {
      return await reply.code(404).send({
        error: {
          code: 'NOT_FOUND_OR_FORBIDDEN',
          message: 'API route not found',
        },
      });
    }

    if (realDistRoot === null || indexHtmlPath === null || request.method !== 'GET') {
      return await reply.code(404).send({
        error: {
          code: 'NOT_FOUND_OR_FORBIDDEN',
          message: 'Not found',
        },
      });
    }

    if (cleanPathname === '/' || cleanPathname === '/index.html') {
      return await sendStaticFile(reply, indexHtmlPath, 'no-cache');
    }

    const assetFile = await resolveContainedStaticFile(realDistRoot, cleanPathname);
    if (assetFile !== null) {
      const cacheControl = cleanPathname.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';
      return await sendStaticFile(reply, assetFile, cacheControl);
    }

    if (cleanPathname.startsWith('/assets/') || extname(cleanPathname).length > 0) {
      return await reply.code(404).send({
        error: {
          code: 'NOT_FOUND_OR_FORBIDDEN',
          message: 'Asset not found',
        },
      });
    }

    // SPA client-side route fallback
    return await sendStaticFile(reply, indexHtmlPath, 'no-cache');
  });
}
