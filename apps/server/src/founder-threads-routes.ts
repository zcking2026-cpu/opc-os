import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { createReadStream } from 'node:fs';
import { extname } from 'node:path';
import type { Readable } from 'node:stream';
import {
  hasActiveGrant,
  type TaskStatus,
} from '@opc/domain';
import type {
  ExternalMcpManager,
  LocalArtifactStore,
  ManagedMcpGateway,
  ModelGatewayPort,
  SandboxRunnerPort,
} from '@opc/gateway';
import {
  CommandBus,
  answerClarificationRequest,
  cancelTaskSafe,
  createTask,
  hashApiToken,
  parseSafeIntColumn,
  parseTimestampColumn,
  pauseTask,
  replanTask,
  resumeTask,
  transitionTask,
  withTransaction,
  type CreateTaskStepInput,
  type ExecutionTier,
  type ReplanTaskResult,
  type T0ToolArgValidator,
  type TaskStepView,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  orgId,
  principalId,
  runId,
  stepId,
  taskId,
  type CompanyId,
  type OpcErrorCode,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
} from '@opc/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest, extractBearerToken } from './auth.js';
import {
  buildLiveT0ToolValidatorRegistry,
  buildValidatedT0StepInput,
  checkPrincipalFounderDeskGrants,
  deriveDefaultCoordinatorPrincipalId,
  describeDeterministicCapabilityLabel,
  extractEffectiveToolArgsFromStepInput,
  getBaselineT0ToolDescriptor,
  isCanonicalArtifactStorageRef,
  isHrAgentEligibleForStep,
  isTextMaterialAttachment,
  listRawGatewayTools,
  loadActiveOrgsInTx,
  loadLiveCapabilityCatalogInTx,
  mapTaskBusinessStatus,
  normalizeTaskProposal,
  resolveDeterministicCapabilityFromLabel,
  sanitizeTargetRefForBusinessSummary,
  validateT0ToolArguments,
  type CapabilityBlockerView,
  type ConversationMessageMode,
  type FounderDeskReferencedTaskView,
  type LiveHrAgentCatalogEntry,
  type LiveToolCatalogEntry,
  type NormalizedProposal,
  type PlanRevisionProposalView,
  type ProposalIntensity,
  type RawProposalStepInput,
  type TaskControlSuggestionView,
} from './founder-desk-routes.js';
import { UUID_PARAM_SCHEMA, parseWithZod, resolveIdempotencyKey } from './http-utils.js';

export interface RegisterFounderThreadsRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly modelGateway?: ModelGatewayPort | undefined;
  readonly mcpGateway?: ManagedMcpGateway | undefined;
  readonly externalMcpManager?: ExternalMcpManager | undefined;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly hasMediaSandbox?: boolean | undefined;
  readonly coordinatorPrincipalId?: PrincipalId | undefined;
}

export type MediaKind = 'image' | 'video' | 'audio' | 'document' | 'other';
export type MediaDirection = 'input' | 'output';
export type ConversationThreadKind = 'inbox' | 'task';
export type ConversationTurnState = 'CLAIMED' | 'HANDED_OFF' | 'COMPLETED' | 'INTERRUPTED';
export type ProposalDispatchPhase = 'PREPARED' | 'CREATED' | 'BOUND' | 'DISPATCHED' | 'FAILED';

export interface MediaAttachmentPublicView {
  readonly attachmentId: string;
  readonly filename: string;
  readonly mediaKind: MediaKind;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly direction: MediaDirection;
  readonly threadId: string | null;
  readonly messageId: string | null;
  readonly taskId: string | null;
  readonly stepId: string | null;
  readonly summary: string | null;
  readonly createdAtIso: string;
}

export interface PublicProposalStepView {
  readonly title: string;
  readonly intensity: ProposalIntensity;
  readonly dependsOnStepIndexes: readonly number[];
  readonly capabilityLabel?: string | null;
  readonly requiredRoleRef?: string | null;
  readonly dimensions?: readonly string[];
}

export interface PublicProposalView {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly orgName: string | null;
  readonly intensity: ProposalIntensity;
  readonly steps: readonly PublicProposalStepView[];
  readonly canDispatch?: boolean;
  readonly capabilityBlockers?: readonly CapabilityBlockerView[];
}

export interface PublicDispatchSnapshotView {
  readonly dispatchRef: string;
  readonly threadId: string;
  readonly sourceMessageId: string;
  readonly proposalId: string;
  readonly phase: ProposalDispatchPhase;
  readonly publicProposal: PublicProposalView;
  readonly attachmentIds: readonly string[];
  readonly frozenAttachmentIds: readonly string[];
  readonly taskId: string | null;
  readonly taskThreadId: string | null;
  readonly taskStatus: string | null;
  readonly taskBusinessStatus: string | null;
  readonly taskVersion: number | null;
  readonly lastPublicError: string | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface FounderThreadSummaryView {
  readonly threadId: string;
  readonly kind: ConversationThreadKind;
  readonly taskId: string | null;
  readonly title: string;
  readonly archived: boolean;
  readonly messageCount: number;
  readonly attachmentCount: number;
  readonly lastMessagePreview: string | null;
  readonly lastMessageAtIso: string | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface FounderTaskThreadItemView {
  readonly taskId: string;
  readonly threadId: string | null;
  readonly title: string;
  readonly goal: string;
  readonly status: string;
  readonly taskStatus: string;
  readonly businessStatus: string;
  readonly needsReview: boolean;
  readonly messageCount: number;
  readonly attachmentCount: number;
  readonly lastMessagePreview: string | null;
  readonly lastMessageAtIso: string | null;
  readonly taskCreatedAtIso: string;
  readonly taskUpdatedAtIso: string;
  readonly threadUpdatedAtIso: string | null;
  readonly updatedAtIso: string;
}

export interface FounderThreadMessageView {
  readonly messageId: string;
  readonly threadId: string;
  readonly seqNo: number;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly mode?: ConversationMessageMode;
  readonly requestId?: string;
  readonly turnState: ConversationTurnState;
  readonly followUpQuestions: readonly string[];
  readonly proposalId?: string;
  readonly proposal?: PublicProposalView;
  readonly publicProposal?: PublicProposalView;
  readonly canDispatch?: boolean;
  readonly dispatchRef?: string;
  readonly dispatch?: PublicDispatchSnapshotView;
  readonly seeded?: boolean;
  readonly referencedTasks: readonly FounderDeskReferencedTaskView[];
  readonly focusTaskId?: string;
  readonly focusStepId?: string;
  readonly focusStepTitle?: string;
  readonly planRevision?: PlanRevisionProposalView | null;
  readonly capabilityBlockers?: readonly CapabilityBlockerView[];
  readonly taskControlSuggestion?: TaskControlSuggestionView | null;
  readonly clarificationId?: string;
  readonly clarificationAnsweredId?: string | null;
  readonly degraded: boolean;
  readonly degradedReason?: string;
  readonly attachments: readonly MediaAttachmentPublicView[];
  readonly createdAtIso: string;
}

export interface AuthorizedThreadRecord {
  readonly id: string;
  readonly companyId: CompanyId;
  readonly createdByPrincipalId: PrincipalId;
  readonly kind: ConversationThreadKind;
  readonly taskId: TaskId | null;
  readonly title: string;
  readonly archived: boolean;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface AuthorizedMediaRecord {
  readonly attachmentId: string;
  readonly companyId: CompanyId;
  readonly uploadedByPrincipalId: PrincipalId;
  readonly threadId: string | null;
  readonly messageId: string | null;
  readonly taskId: TaskId | null;
  readonly stepId: StepId | null;
  readonly runId: RunId | null;
  readonly artifactId: string | null;
  readonly direction: MediaDirection;
  readonly originalFilename: string;
  readonly safeFilename: string;
  readonly mediaKind: MediaKind;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly contentHash: string;
  readonly storageRef: string;
  readonly metaJson: Record<string, unknown>;
  readonly createdAtIso: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_FILENAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const MAX_MEDIA_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB
const DEFAULT_MAX_COMPANY_MEDIA_BYTES = 2n * 1024n * 1024n * 1024n; // 2 GiB
const MAX_CONCURRENT_UPLOADS = 4;
const MEDIA_TICKET_TTL_MS = 5 * 60 * 1000;
const HEADER_SNIFF_BYTES = 4_096;
const SEEDED_CONTEXT_MESSAGE_LIMIT = 6;

const SAFE_INLINE_MEDIA_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/mp4',
  'application/pdf',
]);

const ACTIVE_DANGEROUS_EXTENSIONS: ReadonlySet<string> = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.svgz',
  '.js',
  '.mjs',
  '.cjs',
  '.xml',
  '.xsl',
  '.xslt',
]);

const ACTIVE_DANGEROUS_MIME_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/xml',
  'application/xml',
]);

const SAFE_DEGRADED_REASONS: ReadonlySet<string> = new Set([
  'company_stopped',
  'insufficient_budget',
  'quota_busy',
  'provider_binding_missing',
  'model_gateway_unconfigured',
  'admission_actors_missing',
  'interrupted_previous_attempt',
]);

const SAFE_REVIEW_STATUSES: ReadonlySet<string> = new Set([
  'NONE',
  'PENDING_REVIEW',
  'APPROVED',
  'NEEDS_REWORK',
  'FAILED',
]);

const MEDIA_CONTENT_QUERY_SCHEMA = z.object({
  ticket: z.string().min(1).max(2_048).optional(),
  download: z.enum(['1', '0', 'true', 'false']).optional(),
});

const LIST_THREADS_QUERY_SCHEMA = z.object({
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().optional(),
});

const CREATE_INBOX_THREAD_BODY_SCHEMA = z
  .object({
    kind: z.literal('inbox'),
    title: z.string().trim().min(1).max(160).optional(),
    archivePrevious: z.boolean().optional(),
  })
  .strict();

const OPEN_TASK_THREAD_BODY_SCHEMA = z
  .object({
    kind: z.literal('task'),
    taskId: z.string().uuid(),
  })
  .strict();

const CREATE_OR_OPEN_THREAD_BODY_SCHEMA = z.union([
  CREATE_INBOX_THREAD_BODY_SCHEMA,
  OPEN_TASK_THREAD_BODY_SCHEMA,
]);

const PROPOSAL_INTENSITY_SCHEMA = z.enum(['light', 'standard', 'deep']);

const DISPATCH_PROPOSAL_STEP_SCHEMA = z
  .object({
    title: z.string().trim().min(1).max(300),
    intensity: PROPOSAL_INTENSITY_SCHEMA.optional(),
    dependsOnStepIndexes: z.array(z.number().int()).optional(),
    stepKind: z.enum(['analysis_t0', 'llm']).optional(),
    executionMode: z.enum(['deterministic_tool', 'agent']).optional(),
    capabilityRef: z.string().trim().min(1).max(200).nullable().optional(),
    capabilityLabel: z.string().trim().min(1).max(200).nullable().optional(),
    requiredRoleRef: z.string().trim().min(1).max(200).nullable().optional(),
    requiredCapabilities: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
    dimensions: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(12).optional(),
  })
  .strict();

const CAPABILITY_BLOCKER_SCHEMA = z
  .object({
    capability: z.string().trim().min(1).max(200),
    reason: z.string().trim().max(1_000),
    alternative: z.string().trim().max(1_000),
  })
  .strict();

const DISPATCH_PROPOSAL_DRAFT_SCHEMA = z
  .object({
    title: z.string().trim().min(1).max(300),
    goal: z.string().trim().min(1).max(4_000),
    acceptanceCriteria: z.array(z.string().max(500)).max(12),
    orgName: z.string().max(200).nullable().optional(),
    intensity: PROPOSAL_INTENSITY_SCHEMA,
    steps: z.array(DISPATCH_PROPOSAL_STEP_SCHEMA).min(1).max(5),
    canDispatch: z.boolean().optional(),
    capabilityBlockers: z.array(CAPABILITY_BLOCKER_SCHEMA).max(20).optional(),
  })
  .strict();

const DISPATCH_PROPOSAL_BODY_SCHEMA = z
  .object({
    sourceMessageId: z.string().uuid(),
    proposalId: z.string().trim().min(1).max(128),
    draft: DISPATCH_PROPOSAL_DRAFT_SCHEMA,
    attachmentIds: z.array(z.string().uuid()).max(16).optional(),
  })
  .strict();

const REPLAN_ADD_STEP_SCHEMA = z
  .object({
    title: z.string().trim().min(1).max(300),
    intensity: PROPOSAL_INTENSITY_SCHEMA.optional(),
    stepKey: z.string().trim().min(1).max(120).optional(),
    executionTier: z.enum(['T0', 'T1', 'T2', 'T3']).optional(),
    executionMode: z.enum(['deterministic_tool', 'agent']).optional(),
    stepKind: z.enum(['analysis_t0', 'llm']).optional(),
    capabilityRef: z.string().trim().min(1).max(200).nullable().optional(),
    capabilityLabel: z.string().trim().min(1).max(200).nullable().optional(),
    requiredRoleRef: z.string().trim().min(1).max(200).nullable().optional(),
    requiredCapabilities: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
    dimensions: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(12).optional(),
    dependsOnStepIndexes: z.array(z.number().int()).max(12).optional(),
    dependsOnStepKeys: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
    input: z.record(z.unknown()).optional(),
  })
  .strict();

const REPLAN_TASK_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().positive(),
    expectedPlanVersion: z.number().int().positive(),
    revisionId: z.string().uuid().optional(),
    changeSummary: z.string().trim().min(1).max(2_000),
    newGoal: z.string().trim().min(1).max(4_000).nullable().optional(),
    newAcceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(12).optional(),
    reuseStepKeys: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    cancelStepKeys: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    supersedeStepKeys: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    addSteps: z.array(REPLAN_ADD_STEP_SCHEMA).max(10).optional(),
    invalidateAllPendingApprovals: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const TASK_CONTROL_BODY_SCHEMA = z
  .object({
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).max(600).optional(),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const ANSWER_CLARIFICATION_BODY_SCHEMA = z
  .object({
    answerText: z.string().trim().min(1).max(4_000),
    attachmentIds: z.array(z.string().uuid()).max(16).optional(),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

interface RawThreadRow {
  readonly company_id: string;
  readonly id: string;
  readonly created_by_principal_id: string;
  readonly kind: ConversationThreadKind;
  readonly task_id: string | null;
  readonly title: string;
  readonly archived: boolean;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawMediaAttachmentRow {
  readonly company_id: string;
  readonly id: string;
  readonly uploaded_by_principal_id: string;
  readonly thread_id: string | null;
  readonly message_id: string | null;
  readonly task_id: string | null;
  readonly step_id: string | null;
  readonly run_id: string | null;
  readonly artifact_id: string | null;
  readonly tool_call_id: string | null;
  readonly direction: MediaDirection;
  readonly original_filename: string;
  readonly safe_filename: string;
  readonly media_kind: MediaKind;
  readonly mime_type: string;
  readonly byte_length: string | number;
  readonly content_hash: string;
  readonly storage_ref: string;
  readonly meta_json: unknown;
  readonly created_at: Date | string;
}

interface RawProposalDispatchRow {
  readonly company_id: string;
  readonly id: string;
  readonly thread_id: string;
  readonly source_message_id: string;
  readonly proposal_id: string;
  readonly actor_principal_id: string;
  readonly phase: ProposalDispatchPhase;
  readonly create_idempotency_key: string;
  readonly ready_idempotency_key: string;
  readonly normalized_payload_json: unknown;
  readonly public_proposal_json: unknown;
  readonly frozen_attachment_ids: unknown;
  readonly task_id: string | null;
  readonly task_thread_id: string | null;
  readonly last_public_error: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly live_task_status?: string | null;
  readonly live_task_version?: string | number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReadableStream(value: unknown): value is Readable {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Readable).on === 'function' &&
    typeof (value as Readable)[Symbol.asyncIterator] === 'function'
  );
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function resolveMaxCompanyMediaBytes(): bigint {
  const raw = process.env['OPC_MAX_COMPANY_MEDIA_BYTES'];
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = BigInt(raw.trim());
    if (parsed > 0n) {
      return parsed;
    }
  }
  return DEFAULT_MAX_COMPANY_MEDIA_BYTES;
}

function deterministicUuidFromSeed(seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function parseUuidArrayColumn(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && UUID_REGEX.test(item));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '{}' || trimmed.length === 0) {
      return [];
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      return trimmed
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^"|"$/g, ''))
        .filter((s) => UUID_REGEX.test(s));
    }
  }
  return [];
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Maps internal domain/infrastructure errors into safe Chinese business messages
 * with zero internal tokens, IDs, paths, model names, or SQL details.
 */
export function sanitizePublicErrorMessage(err: unknown): string {
  if (err instanceof OpcError) {
    switch (err.code) {
      case 'COMPANY_STOPPED':
        return '企业当前处于暂停运行状态，恢复运行后可继续派发。';
      case 'BUDGET_EXCEEDED':
        return '当前可用预算不足，补充或解冻预算后可重试。';
      case 'QUOTA_EXCEEDED':
      case 'RESOURCE_BUSY':
        return '当前服务并发通道较忙，请稍后重试。';
      case 'UNAUTHORIZED':
      case 'FORBIDDEN':
      case 'NOT_FOUND_OR_FORBIDDEN':
      case 'SEPARATION_OF_DUTIES_VIOLATION':
        return '当前账号无权执行该操作或目标对象不存在。';
      case 'VALIDATION_ERROR':
        return '请求参数或附件格式不符合要求，请核对后重试。';
      case 'CONFLICT_CAS':
      case 'IDEMPOTENCY_CONFLICT':
      case 'INVALID_STATE_TRANSITION':
      case 'FENCING_EPOCH_STALE':
        return '状态已更新或存在重复提交，请刷新页面核对后重试。';
      case 'UNKNOWN_EXTERNAL_EFFECT':
        return '操作结果待确认，可安全重试以继续同步状态。';
    }
  }
  return '处理过程遇到临时异常，请稍后重试。';
}

/**
 * Strips internal execution fields (`stepKey`, `executionTier`, `dependsOnStepKeys`, `orgId`)
 * and returns a strict User-View allowlist proposal DTO.
 */
export function toPublicProposalView(
  proposal: NormalizedProposal | PublicProposalView,
): PublicProposalView {
  const blockers: CapabilityBlockerView[] =
    'capabilityBlockers' in proposal && Array.isArray(proposal.capabilityBlockers)
      ? proposal.capabilityBlockers
          .filter(
            (b): b is CapabilityBlockerView =>
              isRecord(b) && typeof b.capability === 'string' && b.capability.trim().length > 0,
          )
          .map((b) => ({
            capability: b.capability.trim(),
            reason: typeof b.reason === 'string' ? b.reason.trim() : '',
            alternative: typeof b.alternative === 'string' ? b.alternative.trim() : '',
          }))
      : [];
  const isBlocked = proposal.canDispatch === false || blockers.length > 0;
  return {
    title: proposal.title,
    goal: proposal.goal,
    acceptanceCriteria: [...proposal.acceptanceCriteria],
    orgName: proposal.orgName ?? null,
    intensity: proposal.intensity,
    steps: proposal.steps.map((step) => {
      const capLabel =
        'capabilityLabel' in step &&
        typeof step.capabilityLabel === 'string' &&
        step.capabilityLabel.trim().length > 0
          ? step.capabilityLabel.trim()
          : null;
      const roleRef =
        'requiredRoleRef' in step &&
        typeof step.requiredRoleRef === 'string' &&
        step.requiredRoleRef.trim().length > 0
          ? step.requiredRoleRef.trim()
          : null;
      const dims =
        'dimensions' in step && Array.isArray(step.dimensions)
          ? step.dimensions.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
          : [];
      return {
        title: step.title,
        intensity: step.intensity ?? proposal.intensity,
        dependsOnStepIndexes: [...(step.dependsOnStepIndexes ?? [])],
        ...(capLabel !== null ? { capabilityLabel: capLabel } : {}),
        ...(roleRef !== null ? { requiredRoleRef: roleRef } : {}),
        ...(dims.length > 0 ? { dimensions: dims } : {}),
      };
    }),
    ...(isBlocked
      ? { canDispatch: false }
      : proposal.canDispatch === true
        ? { canDispatch: true }
        : {}),
    ...(blockers.length > 0 ? { capabilityBlockers: blockers } : {}),
  };
}

export function parsePublicProposalFromUnknown(raw: unknown): PublicProposalView | null {
  if (!isRecord(raw)) {
    return null;
  }
  const title = typeof raw['title'] === 'string' ? raw['title'].trim() : '';
  const goal = typeof raw['goal'] === 'string' ? raw['goal'].trim() : '';
  const intensity = raw['intensity'];
  if (
    title.length === 0 ||
    goal.length === 0 ||
    (intensity !== 'light' && intensity !== 'standard' && intensity !== 'deep') ||
    !Array.isArray(raw['steps'])
  ) {
    return null;
  }

  const acceptanceCriteria = Array.isArray(raw['acceptanceCriteria'])
    ? raw['acceptanceCriteria']
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : [];

  const steps: PublicProposalStepView[] = [];
  for (const item of raw['steps']) {
    if (!isRecord(item)) {
      continue;
    }
    const stepTitle = typeof item['title'] === 'string' ? item['title'].trim() : '';
    if (stepTitle.length === 0) {
      continue;
    }
    const rawStepIntensity = item['intensity'];
    const stepIntensity: ProposalIntensity =
      rawStepIntensity === 'light' || rawStepIntensity === 'standard' || rawStepIntensity === 'deep'
        ? rawStepIntensity
        : intensity;
    const deps = Array.isArray(item['dependsOnStepIndexes'])
      ? item['dependsOnStepIndexes'].filter(
          (idx): idx is number => typeof idx === 'number' && Number.isInteger(idx) && idx >= 0,
        )
      : [];
    const capLabel =
      typeof item['capabilityLabel'] === 'string' && item['capabilityLabel'].trim().length > 0
        ? item['capabilityLabel'].trim()
        : null;
    const roleRef =
      typeof item['requiredRoleRef'] === 'string' && item['requiredRoleRef'].trim().length > 0
        ? item['requiredRoleRef'].trim()
        : null;
    const dims = Array.isArray(item['dimensions'])
      ? item['dimensions']
          .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
          .map((d) => d.trim())
      : [];
    steps.push({
      title: stepTitle,
      intensity: stepIntensity,
      dependsOnStepIndexes: deps,
      ...(capLabel !== null ? { capabilityLabel: capLabel } : {}),
      ...(roleRef !== null ? { requiredRoleRef: roleRef } : {}),
      ...(dims.length > 0 ? { dimensions: dims } : {}),
    });
  }

  if (steps.length === 0) {
    return null;
  }

  const capabilityBlockers: CapabilityBlockerView[] = [];
  if (Array.isArray(raw['capabilityBlockers'])) {
    for (const item of raw['capabilityBlockers']) {
      if (!isRecord(item)) {
        continue;
      }
      const cap = typeof item['capability'] === 'string' ? item['capability'].trim() : '';
      if (cap.length === 0) {
        continue;
      }
      capabilityBlockers.push({
        capability: cap,
        reason: typeof item['reason'] === 'string' ? item['reason'].trim() : '',
        alternative: typeof item['alternative'] === 'string' ? item['alternative'].trim() : '',
      });
    }
  }
  const canDispatch =
    raw['canDispatch'] === false || capabilityBlockers.length > 0
      ? false
      : raw['canDispatch'] === true
        ? true
        : undefined;

  return {
    title,
    goal,
    acceptanceCriteria,
    orgName: typeof raw['orgName'] === 'string' && raw['orgName'].trim().length > 0
      ? raw['orgName'].trim()
      : null,
    intensity,
    steps,
    ...(canDispatch !== undefined ? { canDispatch } : {}),
    ...(capabilityBlockers.length > 0 ? { capabilityBlockers } : {}),
  };
}

function sanitizeDisplayFilename(raw: string): string {
  const withoutControls = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  const segments = withoutControls.split(/[/\\]/).filter((s) => s.length > 0);
  const base = (segments[segments.length - 1] ?? withoutControls).trim();
  if (base.length === 0 || base === '.' || base === '..') {
    return 'attachment';
  }
  return base.slice(0, 180);
}

/**
 * Projects a DB `opc.media_attachment` row into the public User-View DTO
 * (strictly omitting `storageRef`, `contentHash`, `safeFilename`, `artifactId`, `runId`, and principal IDs).
 */
export function toMediaAttachmentPublicView(row: {
  readonly id: string;
  readonly original_filename: string;
  readonly media_kind: MediaKind;
  readonly mime_type: string;
  readonly byte_length: string | number;
  readonly direction: MediaDirection;
  readonly thread_id: string | null;
  readonly message_id: string | null;
  readonly task_id: string | null;
  readonly step_id: string | null;
  readonly meta_json: unknown;
  readonly created_at: Date | string;
}): MediaAttachmentPublicView {
  const summaryRaw =
    isRecord(row.meta_json) && typeof row.meta_json['summary'] === 'string'
      ? row.meta_json['summary'].trim()
      : '';
  return {
    attachmentId: row.id,
    filename: sanitizeDisplayFilename(row.original_filename),
    mediaKind: row.media_kind,
    mimeType: row.mime_type,
    byteLength: parseSafeIntColumn(row.byte_length, 'media_attachment.byte_length'),
    direction: row.direction,
    threadId: row.thread_id,
    messageId: row.message_id,
    taskId: row.task_id,
    stepId: row.step_id,
    summary: summaryRaw.length > 0 ? summaryRaw.slice(0, 500) : null,
    createdAtIso: parseTimestampColumn(row.created_at, 'media_attachment.created_at').iso,
  };
}

function toPublicDispatchSnapshotView(row: RawProposalDispatchRow): PublicDispatchSnapshotView {
  const parsedProposal = parsePublicProposalFromUnknown(row.public_proposal_json) ?? {
    title: '任务方案',
    goal: '',
    acceptanceCriteria: [],
    orgName: null,
    intensity: 'standard',
    steps: [{ title: '执行任务', intensity: 'standard', dependsOnStepIndexes: [] }],
  };
  const liveStatus = row.live_task_status ?? null;
  const liveVersion =
    row.live_task_version !== null && row.live_task_version !== undefined
      ? parseSafeIntColumn(row.live_task_version, 'task.version')
      : null;

  const effectivePhase: ProposalDispatchPhase =
    row.phase !== 'DISPATCHED' &&
    liveStatus !== null &&
    liveStatus !== 'DRAFT'
      ? 'DISPATCHED'
      : row.phase;

  const frozenAttachmentIds = parseUuidArrayColumn(row.frozen_attachment_ids);

  return {
    dispatchRef: row.id,
    threadId: row.thread_id,
    sourceMessageId: row.source_message_id,
    proposalId: row.proposal_id,
    phase: effectivePhase,
    publicProposal: parsedProposal,
    attachmentIds: frozenAttachmentIds,
    frozenAttachmentIds,
    taskId: row.task_id,
    taskThreadId: row.task_thread_id,
    taskStatus: liveStatus,
    taskBusinessStatus: liveStatus !== null ? mapTaskBusinessStatus(liveStatus) : null,
    taskVersion: liveVersion,
    lastPublicError:
      row.last_public_error !== null && row.last_public_error.trim().length > 0
        ? row.last_public_error.trim()
        : null,
    createdAtIso: parseTimestampColumn(row.created_at, 'proposal_dispatch.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'proposal_dispatch.updated_at').iso,
  };
}

export function parseReferencedTasksFromMeta(raw: unknown): FounderDeskReferencedTaskView[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: FounderDeskReferencedTaskView[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const id = typeof item['taskId'] === 'string' ? item['taskId'] : '';
    const title = typeof item['title'] === 'string' ? item['title'] : '';
    const status = typeof item['status'] === 'string' ? item['status'] : '';
    if (!UUID_REGEX.test(id) || title.trim().length === 0 || status.trim().length === 0) {
      continue;
    }
    const reviewRaw = typeof item['reviewStatus'] === 'string' ? item['reviewStatus'] : 'NONE';
    const reviewStatus = SAFE_REVIEW_STATUSES.has(reviewRaw)
      ? (reviewRaw as FounderDeskReferencedTaskView['reviewStatus'])
      : 'NONE';
    out.push({
      taskId: id,
      title: title.trim(),
      status,
      businessStatus:
        typeof item['businessStatus'] === 'string' && item['businessStatus'].trim().length > 0
          ? item['businessStatus']
          : mapTaskBusinessStatus(status),
      summary: typeof item['summary'] === 'string' && item['summary'].trim().length > 0
        ? item['summary'].trim().slice(0, 300)
        : null,
      reviewStatus,
    });
  }
  return out;
}

function buildFounderThreadMessageView(params: {
  readonly row: {
    readonly id: string;
    readonly thread_id: string;
    readonly seq_no: string | number;
    readonly role: 'user' | 'assistant';
    readonly content: string;
    readonly mode: ConversationMessageMode | null;
    readonly request_id: string | null;
    readonly turn_state: ConversationTurnState;
    readonly meta_json: unknown;
    readonly created_at: Date | string;
  };
  readonly attachments: readonly MediaAttachmentPublicView[];
  readonly dispatchByRef: ReadonlyMap<string, PublicDispatchSnapshotView>;
  readonly dispatchByMessageId: ReadonlyMap<string, PublicDispatchSnapshotView>;
}): FounderThreadMessageView {
  const { row, attachments, dispatchByRef, dispatchByMessageId } = params;
  const meta = isRecord(row.meta_json) ? row.meta_json : {};

  const followUpQuestions = Array.isArray(meta['followUpQuestions'])
    ? meta['followUpQuestions']
        .filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
        .map((q) => q.trim())
        .slice(0, 6)
    : [];

  const proposalId =
    typeof meta['proposalId'] === 'string' && meta['proposalId'].trim().length > 0
      ? meta['proposalId'].trim()
      : null;

  const publicProposal =
    row.mode === 'proposal' ? parsePublicProposalFromUnknown(meta['publicProposal']) : null;

  const rawDispatchRef =
    typeof meta['dispatchRef'] === 'string' && UUID_REGEX.test(meta['dispatchRef'])
      ? meta['dispatchRef']
      : null;

  const dispatch =
    (rawDispatchRef !== null ? dispatchByRef.get(rawDispatchRef) : undefined) ??
    dispatchByMessageId.get(row.id) ??
    null;

  const degraded = meta['degraded'] === true;
  const rawDegradedReason =
    typeof meta['degradedReason'] === 'string' ? meta['degradedReason'] : null;
  const degradedReason =
    rawDegradedReason !== null && SAFE_DEGRADED_REASONS.has(rawDegradedReason)
      ? rawDegradedReason
      : null;

  const focusTaskId =
    typeof meta['focusTaskId'] === 'string' && UUID_REGEX.test(meta['focusTaskId'])
      ? meta['focusTaskId']
      : null;
  const focusStepId =
    typeof meta['focusStepId'] === 'string' && UUID_REGEX.test(meta['focusStepId'])
      ? meta['focusStepId']
      : null;
  const focusStepTitle =
    typeof meta['focusStepTitle'] === 'string' && meta['focusStepTitle'].trim().length > 0
      ? meta['focusStepTitle'].trim().slice(0, 300)
      : null;

  const planRevision =
    row.mode === 'plan_revision' && isRecord(meta['planRevision'])
      ? (({ proposerPrincipalId: _omitted, ...rest }) =>
          rest as unknown as PlanRevisionProposalView)(meta['planRevision'])
      : null;
  const capabilityBlockers = Array.isArray(meta['capabilityBlockers'])
    ? (meta['capabilityBlockers'] as unknown as readonly CapabilityBlockerView[])
    : [];
  const effectivePublicProposal: PublicProposalView | null =
    publicProposal !== null && capabilityBlockers.length > 0 && publicProposal.canDispatch !== false
      ? { ...publicProposal, canDispatch: false, capabilityBlockers }
      : publicProposal;
  const msgCanDispatch =
    effectivePublicProposal !== null
      ? effectivePublicProposal.canDispatch ?? (capabilityBlockers.length > 0 ? false : undefined)
      : undefined;
  const taskControlSuggestion =
    row.mode === 'task_control' && isRecord(meta['taskControlSuggestion'])
      ? (meta['taskControlSuggestion'] as unknown as TaskControlSuggestionView)
      : null;
  const clarificationId =
    typeof meta['clarificationId'] === 'string' && UUID_REGEX.test(meta['clarificationId'])
      ? meta['clarificationId']
      : null;
  const clarificationAnsweredId =
    typeof meta['clarificationAnsweredId'] === 'string' &&
    UUID_REGEX.test(meta['clarificationAnsweredId'])
      ? meta['clarificationAnsweredId']
      : meta['clarificationAnsweredId'] === null
        ? null
        : undefined;

  const dispatchRef = dispatch?.dispatchRef ?? rawDispatchRef;
  const isSeeded =
    typeof meta['seededFromThreadId'] === 'string' && UUID_REGEX.test(meta['seededFromThreadId']);

  return {
    messageId: row.id,
    threadId: row.thread_id,
    seqNo: parseSafeIntColumn(row.seq_no, 'conversation_message.seq_no'),
    role: row.role,
    content: row.content,
    ...(row.mode !== null ? { mode: row.mode } : {}),
    ...(row.request_id !== null ? { requestId: row.request_id } : {}),
    turnState: row.turn_state,
    followUpQuestions,
    ...(proposalId !== null ? { proposalId } : {}),
    ...(effectivePublicProposal !== null
      ? { proposal: effectivePublicProposal, publicProposal: effectivePublicProposal }
      : {}),
    ...(msgCanDispatch !== undefined ? { canDispatch: msgCanDispatch } : {}),
    ...(dispatchRef !== null ? { dispatchRef } : {}),
    ...(dispatch !== null ? { dispatch } : {}),
    ...(isSeeded ? { seeded: true } : {}),
    referencedTasks: parseReferencedTasksFromMeta(meta['referencedTasks']),
    ...(focusTaskId !== null ? { focusTaskId } : {}),
    ...(focusStepId !== null ? { focusStepId } : {}),
    ...(focusStepTitle !== null ? { focusStepTitle } : {}),
    ...(planRevision !== null ? { planRevision } : {}),
    ...(capabilityBlockers.length > 0 ? { capabilityBlockers } : {}),
    ...(taskControlSuggestion !== null ? { taskControlSuggestion } : {}),
    ...(clarificationId !== null ? { clarificationId } : {}),
    ...(clarificationAnsweredId !== undefined ? { clarificationAnsweredId } : {}),
    degraded,
    ...(degradedReason !== null ? { degradedReason } : {}),
    attachments,
    createdAtIso: parseTimestampColumn(row.created_at, 'conversation_message.created_at').iso,
  };
}

/**
 * Authorizes access to a persistent conversation thread via `QueryAuthorizedView`,
 * enforcing `human` actor restriction, strict `inbox` ownership, and tenant isolation.
 */
export async function authorizeThreadAccess(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly threadId: string;
    readonly requireHuman?: boolean;
  },
): Promise<AuthorizedThreadRecord> {
  if (!UUID_REGEX.test(params.threadId)) {
    throw new OpcError('VALIDATION_ERROR', 'Invalid threadId UUID', {
      threadId: params.threadId,
    });
  }

  const requireHuman = params.requireHuman ?? true;

  const execResult = await bus.execute<AuthorizedThreadRecord>({
    command: 'QueryAuthorizedView',
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    payload: { view: 'FounderThread', threadId: params.threadId },
    resolveAuthContext: async (tx) => ({
      resource: { companyId: tx.companyId },
    }),
    handler: async (tx) => {
      if (requireHuman && tx.actor.kind !== 'human') {
        throw new OpcError('FORBIDDEN', 'Founder Desk threads are restricted to human principals');
      }

      const row = (
        await tx.client.query<RawThreadRow>(
          `SELECT company_id, id, created_by_principal_id, kind, task_id, title, archived, created_at, updated_at
           FROM opc.conversation_thread
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, params.threadId],
        )
      ).rows[0];

      if (row === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Thread not found or access denied');
      }

      if (row.kind === 'inbox' && row.created_by_principal_id !== tx.actor.principalId) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Thread not found or access denied');
      }

      if (row.kind === 'task') {
        if (row.task_id === null) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Thread task binding is missing');
        }
        const taskRow = (
          await tx.client.query<{ readonly id: string }>(
            'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2',
            [tx.companyId, row.task_id],
          )
        ).rows[0];
        if (taskRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Thread task not found or access denied');
        }
      }

      return {
        result: {
          id: row.id,
          companyId: companyId(row.company_id),
          createdByPrincipalId: principalId(row.created_by_principal_id),
          kind: row.kind,
          taskId: row.task_id !== null ? taskId(row.task_id) : null,
          title: row.title,
          archived: row.archived,
          createdAtIso: parseTimestampColumn(row.created_at, 'conversation_thread.created_at').iso,
          updatedAtIso: parseTimestampColumn(row.updated_at, 'conversation_thread.updated_at').iso,
        },
        targetType: 'conversation_thread',
        targetId: row.id,
        auditSummary: `Authorized access to ${row.kind} thread ${row.id}`,
      };
    },
  });

  return execResult.result;
}

/**
 * Unified object authorization for media attachments (used for ticket issuance,
 * direct Bearer content reads, and every `?ticket=...` redemption).
 */
export async function authorizeMediaAccess(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly attachmentId: string;
  },
): Promise<AuthorizedMediaRecord> {
  if (!UUID_REGEX.test(params.attachmentId)) {
    throw new OpcError('VALIDATION_ERROR', 'Invalid attachmentId UUID', {
      attachmentId: params.attachmentId,
    });
  }

  const execResult = await bus.execute<AuthorizedMediaRecord>({
    command: 'QueryAuthorizedView',
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    payload: { view: 'MediaAttachment', attachmentId: params.attachmentId },
    resolveAuthContext: async (tx) => ({
      resource: { companyId: tx.companyId },
    }),
    handler: async (tx) => {
      const row = (
        await tx.client.query<RawMediaAttachmentRow>(
          `SELECT
             company_id, id, uploaded_by_principal_id, thread_id, message_id, task_id, step_id,
             run_id, artifact_id, tool_call_id, direction, original_filename, safe_filename,
             media_kind, mime_type, byte_length, content_hash, storage_ref, meta_json, created_at
           FROM opc.media_attachment
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, params.attachmentId],
        )
      ).rows[0];

      if (row === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Media attachment not found or access denied');
      }

      if (!isCanonicalArtifactStorageRef(row.storage_ref, row.content_hash)) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Media attachment storage reference invalid');
      }

      if (row.direction === 'input') {
        if (row.task_id === null) {
          if (row.uploaded_by_principal_id !== tx.actor.principalId) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Unattached media attachment is restricted to uploader',
            );
          }
          if (row.thread_id !== null) {
            const threadRow = (
              await tx.client.query<{
                readonly kind: ConversationThreadKind;
                readonly created_by_principal_id: string;
              }>(
                `SELECT kind, created_by_principal_id
                 FROM opc.conversation_thread
                 WHERE company_id = $1 AND id = $2`,
                [tx.companyId, row.thread_id],
              )
            ).rows[0];
            if (
              threadRow === undefined ||
              (threadRow.kind === 'inbox' &&
                threadRow.created_by_principal_id !== tx.actor.principalId)
            ) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Media thread access denied');
            }
          }
        } else {
          const taskRow = (
            await tx.client.query<{ readonly id: string }>(
              'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2',
              [tx.companyId, row.task_id],
            )
          ).rows[0];
          if (taskRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Media task not found or access denied');
          }
        }
      } else {
        // direction === 'output': MUST join to committed opc.step_result matching (company_id, step_id, run_id)
        if (row.task_id === null || row.step_id === null || row.run_id === null) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Output media is not bound to a run');
        }

        const srRow = (
          await tx.client.query<{
            readonly verdict: string;
            readonly producer_principal_id: string;
            readonly created_by_principal_id: string;
            readonly av_id: string | null;
            readonly av_content_hash: string | null;
            readonly av_storage_ref: string | null;
          }>(
            `SELECT
               sr.verdict,
               sr.producer_principal_id,
               t.created_by_principal_id,
               av.id AS av_id,
               av.content_hash AS av_content_hash,
               av.storage_ref AS av_storage_ref
             FROM opc.step_result sr
             JOIN opc.task t
               ON t.company_id = sr.company_id
              AND t.id = sr.task_id
             LEFT JOIN opc.artifact_version av
               ON av.company_id = $1
              AND av.id = $4::uuid
             WHERE sr.company_id = $1
               AND sr.step_id = $2
               AND sr.run_id = $3
             LIMIT 1`,
            [tx.companyId, row.step_id, row.run_id, row.artifact_id],
          )
        ).rows[0];

        if (srRow === undefined) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Output media is not bound to a submitted step result',
          );
        }

        if (
          row.artifact_id !== null &&
          (srRow.av_id === null ||
            srRow.av_content_hash !== row.content_hash ||
            srRow.av_storage_ref !== row.storage_ref)
        ) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Output media artifact binding mismatch');
        }

        if (srRow.verdict === 'PASS') {
          // Permitted for any company principal holding QueryAuthorizedView access.
        } else if (srRow.verdict === 'PENDING') {
          const isHumanReviewerOrFounder =
            tx.actor.kind === 'human' &&
            (hasActiveGrant(tx.actor.grants, 'step.verify', tx.nowMs) ||
              srRow.created_by_principal_id === tx.actor.principalId);
          if (!isHumanReviewerOrFounder) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Pending output media is restricted to authorized human reviewers',
            );
          }
        } else {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Output media from failed, retried, or unsubmitted runs is not accessible',
          );
        }
      }

      return {
        result: {
          attachmentId: row.id,
          companyId: companyId(row.company_id),
          uploadedByPrincipalId: principalId(row.uploaded_by_principal_id),
          threadId: row.thread_id,
          messageId: row.message_id,
          taskId: row.task_id !== null ? taskId(row.task_id) : null,
          stepId: row.step_id !== null ? stepId(row.step_id) : null,
          runId: row.run_id !== null ? runId(row.run_id) : null,
          artifactId: row.artifact_id,
          direction: row.direction,
          originalFilename: sanitizeDisplayFilename(row.original_filename),
          safeFilename: row.safe_filename,
          mediaKind: row.media_kind,
          mimeType: row.mime_type,
          byteLength: parseSafeIntColumn(row.byte_length, 'media_attachment.byte_length'),
          contentHash: row.content_hash,
          storageRef: row.storage_ref,
          metaJson: isRecord(row.meta_json) ? row.meta_json : {},
          createdAtIso: parseTimestampColumn(row.created_at, 'media_attachment.created_at').iso,
        },
        targetType: 'media_attachment',
        targetId: row.id,
        auditSummary: `Authorized access to ${row.direction} media attachment ${row.id}`,
      };
    },
  });

  return execResult.result;
}

function parseUploadOriginalFilename(rawHeader: string | string[] | undefined): string {
  if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'x-opc-filename header is required');
  }
  const raw = rawHeader.trim();
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new OpcError('VALIDATION_ERROR', 'x-opc-filename contains invalid percent encoding');
  }
  const cleaned = decoded.replace(/[\x00-\x1f\x7f]/g, '').trim();
  const segments = cleaned.split(/[/\\]/).filter((s) => s.length > 0);
  const leaf = (segments[segments.length - 1] ?? '').trim();
  if (leaf.length === 0 || leaf === '.' || leaf === '..') {
    throw new OpcError('VALIDATION_ERROR', 'x-opc-filename must contain a valid filename');
  }
  return leaf.slice(0, 180);
}

function normalizeDeclaredMime(rawHeader: string | string[] | undefined): string | null {
  if (typeof rawHeader !== 'string') {
    return null;
  }
  const base = (rawHeader.split(';')[0] ?? '').trim().toLowerCase();
  return base.length > 0 ? base : null;
}

function parseOptionalUuidHeader(
  rawHeader: string | string[] | undefined,
  headerName: string,
): string | null {
  if (rawHeader === undefined) {
    return null;
  }
  if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0) {
    return null;
  }
  const value = rawHeader.trim();
  if (!UUID_REGEX.test(value)) {
    throw new OpcError('VALIDATION_ERROR', `${headerName} must be a valid UUID`);
  }
  return value;
}

function hasMagicBytes(buf: Buffer, offset: number, bytes: readonly number[]): boolean {
  if (buf.byteLength < offset + bytes.length) {
    return false;
  }
  for (let i = 0; i < bytes.length; i++) {
    if (buf[offset + i] !== bytes[i]) {
      return false;
    }
  }
  return true;
}

function hasAsciiAt(buf: Buffer, offset: number, text: string): boolean {
  if (buf.byteLength < offset + text.length) {
    return false;
  }
  return buf.subarray(offset, offset + text.length).toString('ascii') === text;
}

function looksLikeActiveHtmlOrSvg(headerBuf: Buffer): boolean {
  const sample = headerBuf
    .subarray(0, Math.min(headerBuf.byteLength, HEADER_SNIFF_BYTES))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();

  if (
    sample.startsWith('<!doctype html') ||
    sample.startsWith('<html') ||
    sample.startsWith('<svg') ||
    sample.startsWith('<script') ||
    sample.startsWith('<xhtml')
  ) {
    return true;
  }
  if (sample.startsWith('<?xml') || sample.startsWith('<!doctype')) {
    return (
      sample.includes('<svg') ||
      sample.includes('<html') ||
      sample.includes('<xhtml') ||
      sample.includes('<script')
    );
  }
  return false;
}

function sniffMediaType(
  headerBuf: Buffer,
  originalFilename: string,
  declaredMime: string | null,
): { readonly mediaKind: MediaKind; readonly mimeType: string; readonly defaultExt: string } {
  const ext = extname(originalFilename).toLowerCase();

  // Active web-executable / XSS-capable formats are always neutralized.
  if (
    ACTIVE_DANGEROUS_EXTENSIONS.has(ext) ||
    (declaredMime !== null && ACTIVE_DANGEROUS_MIME_TYPES.has(declaredMime)) ||
    looksLikeActiveHtmlOrSvg(headerBuf)
  ) {
    return { mediaKind: 'other', mimeType: 'application/octet-stream', defaultExt: '.bin' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (hasMagicBytes(headerBuf, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mediaKind: 'image', mimeType: 'image/png', defaultExt: '.png' };
  }

  // JPEG: FF D8 FF
  if (hasMagicBytes(headerBuf, 0, [0xff, 0xd8, 0xff])) {
    return { mediaKind: 'image', mimeType: 'image/jpeg', defaultExt: '.jpg' };
  }

  // GIF: GIF87a / GIF89a
  if (hasAsciiAt(headerBuf, 0, 'GIF87a') || hasAsciiAt(headerBuf, 0, 'GIF89a')) {
    return { mediaKind: 'image', mimeType: 'image/gif', defaultExt: '.gif' };
  }

  // RIFF container: WEBP or WAV
  if (hasAsciiAt(headerBuf, 0, 'RIFF') && headerBuf.byteLength >= 12) {
    if (hasAsciiAt(headerBuf, 8, 'WEBP')) {
      return { mediaKind: 'image', mimeType: 'image/webp', defaultExt: '.webp' };
    }
    if (hasAsciiAt(headerBuf, 8, 'WAVE')) {
      return { mediaKind: 'audio', mimeType: 'audio/wav', defaultExt: '.wav' };
    }
  }

  // PDF: %PDF-
  if (hasAsciiAt(headerBuf, 0, '%PDF-')) {
    return { mediaKind: 'document', mimeType: 'application/pdf', defaultExt: '.pdf' };
  }

  // OGG: OggS
  if (hasAsciiAt(headerBuf, 0, 'OggS')) {
    return { mediaKind: 'audio', mimeType: 'audio/ogg', defaultExt: '.ogg' };
  }

  // EBML (WebM / Matroska): 1A 45 DF A3
  if (hasMagicBytes(headerBuf, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    const ebmlSlice = headerBuf.subarray(0, Math.min(headerBuf.byteLength, 256)).toString('latin1').toLowerCase();
    if (ebmlSlice.includes('webm') || ext === '.webm') {
      return { mediaKind: 'video', mimeType: 'video/webm', defaultExt: '.webm' };
    }
    return { mediaKind: 'video', mimeType: 'application/octet-stream', defaultExt: '.mkv' };
  }

  // ISO BMFF (ftyp at offset 4..8): MP4, MOV, M4A
  if (hasAsciiAt(headerBuf, 4, 'ftyp') && headerBuf.byteLength >= 12) {
    const majorBrand = headerBuf.subarray(8, 12).toString('ascii');
    if (majorBrand === 'qt  ') {
      return { mediaKind: 'video', mimeType: 'video/quicktime', defaultExt: '.mov' };
    }
    if (majorBrand === 'M4A ' || majorBrand === 'M4B ') {
      return { mediaKind: 'audio', mimeType: 'audio/mp4', defaultExt: '.m4a' };
    }
    return { mediaKind: 'video', mimeType: 'video/mp4', defaultExt: '.mp4' };
  }

  // MP3: ID3 tag or MPEG audio frame sync (excluding JPEG FF D8)
  if (hasAsciiAt(headerBuf, 0, 'ID3')) {
    return { mediaKind: 'audio', mimeType: 'audio/mpeg', defaultExt: '.mp3' };
  }
  if (
    headerBuf.byteLength >= 2 &&
    headerBuf[0] === 0xff &&
    ((headerBuf[1] ?? 0) & 0xe0) === 0xe0 &&
    ((headerBuf[1] ?? 0) & 0x06) !== 0x00
  ) {
    return { mediaKind: 'audio', mimeType: 'audio/mpeg', defaultExt: '.mp3' };
  }

  // Non-magic safe document extensions (never inline-rendered due to SAFE_INLINE_MEDIA_MIME_TYPES allowlist)
  switch (ext) {
    case '.txt':
      return { mediaKind: 'document', mimeType: 'text/plain', defaultExt: '.txt' };
    case '.md':
      return { mediaKind: 'document', mimeType: 'text/markdown', defaultExt: '.md' };
    case '.csv':
      return { mediaKind: 'document', mimeType: 'text/csv', defaultExt: '.csv' };
    case '.json':
      return { mediaKind: 'document', mimeType: 'application/json', defaultExt: '.json' };
    case '.docx':
      return {
        mediaKind: 'document',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        defaultExt: '.docx',
      };
    default:
      return { mediaKind: 'other', mimeType: 'application/octet-stream', defaultExt: '' };
  }
}

function buildSafeMediaFilename(
  originalFilename: string,
  attachmentId: string,
  defaultExt: string,
): string {
  const rawExt = extname(originalFilename).toLowerCase();
  const safeExt =
    /^\.[a-z0-9]{1,10}$/.test(rawExt) && !ACTIVE_DANGEROUS_EXTENSIONS.has(rawExt)
      ? rawExt
      : defaultExt;

  const rawBase =
    rawExt.length > 0 && originalFilename.toLowerCase().endsWith(rawExt)
      ? originalFilename.slice(0, originalFilename.length - rawExt.length)
      : originalFilename;

  let slug = rawBase
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 48);

  if (slug.length === 0 || !/^[A-Za-z0-9]/.test(slug)) {
    slug = `file${slug.length > 0 ? `_${slug}` : ''}`.slice(0, 48);
  }

  const suffix = `-${attachmentId.slice(0, 8)}${safeExt}`;
  const maxSlugLen = Math.max(1, 120 - suffix.length);
  const candidate = `${slug.slice(0, maxSlugLen)}${suffix}`;

  if (!SAFE_FILENAME_REGEX.test(candidate)) {
    return `file-${attachmentId.slice(0, 12)}${safeExt}`.slice(0, 120);
  }
  return candidate;
}

function buildContentDisposition(disposition: 'inline' | 'attachment', filename: string): string {
  const cleaned = filename.replace(/[\r\n\0"\\]/g, '_').trim() || 'file';
  const asciiFallback = cleaned.replace(/[^\x20-\x7e]/g, '_') || 'file';
  const encoded = encodeURIComponent(cleaned).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

async function loadThreadSummaryById(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetThreadId: string,
  actorPrincipalId: PrincipalId,
  canVerifySteps: boolean,
): Promise<FounderThreadSummaryView> {
  const res = await client.query<
    RawThreadRow & {
      readonly message_count: string | number;
      readonly last_message_preview: string | null;
      readonly last_message_at: Date | string | null;
      readonly attachment_count: string | number;
    }
  >(
    `SELECT
       ct.company_id, ct.id, ct.created_by_principal_id, ct.kind, ct.task_id, ct.title, ct.archived,
       ct.created_at, ct.updated_at,
       COALESCE(msg_stats.message_count, 0) AS message_count,
       msg_stats.last_message_preview,
       msg_stats.last_message_at,
       COALESCE(att_stats.attachment_count, 0) AS attachment_count
     FROM opc.conversation_thread ct
     LEFT JOIN opc.task t
       ON t.company_id = ct.company_id
      AND t.id = ct.task_id
     LEFT JOIN LATERAL (
       SELECT
         COUNT(*)::bigint AS message_count,
         (ARRAY_AGG(cm.content ORDER BY cm.seq_no DESC))[1] AS last_message_preview,
         MAX(cm.created_at) AS last_message_at
       FROM opc.conversation_message cm
       WHERE cm.company_id = ct.company_id
         AND cm.thread_id = ct.id
     ) msg_stats ON true
     LEFT JOIN LATERAL (
       SELECT COUNT(DISTINCT ma.id)::bigint AS attachment_count
       FROM opc.media_attachment ma
       LEFT JOIN opc.step_result sr
         ON ma.direction = 'output'
        AND sr.company_id = ma.company_id
        AND sr.step_id = ma.step_id
        AND sr.run_id = ma.run_id
       WHERE ma.company_id = ct.company_id
         AND (
           ma.thread_id = ct.id
           OR (ct.task_id IS NOT NULL AND ma.task_id = ct.task_id)
         )
         AND (
           (ma.direction = 'input' AND (ma.task_id IS NOT NULL OR ma.uploaded_by_principal_id = $3))
           OR (
             ma.direction = 'output'
             AND sr.id IS NOT NULL
             AND (
               sr.verdict = 'PASS'
               OR (
                 sr.verdict = 'PENDING'
                 AND ($4::boolean = true OR t.created_by_principal_id = $3)
               )
             )
             AND (
               ma.artifact_id IS NULL
               OR EXISTS (
                 SELECT 1
                 FROM opc.artifact_version av
                 WHERE av.company_id = ma.company_id
                   AND av.id = ma.artifact_id
                   AND av.content_hash = ma.content_hash
                   AND av.storage_ref = ma.storage_ref
               )
             )
           )
         )
     ) att_stats ON true
     WHERE ct.company_id = $1 AND ct.id = $2`,
    [targetCompanyId, targetThreadId, actorPrincipalId, canVerifySteps],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Thread not found or access denied');
  }
  const preview =
    row.last_message_preview !== null && row.last_message_preview.trim().length > 0
      ? row.last_message_preview.trim().slice(0, 140)
      : null;
  return {
    threadId: row.id,
    kind: row.kind,
    taskId: row.task_id,
    title: row.title,
    archived: row.archived,
    messageCount: parseSafeIntColumn(row.message_count, 'thread.message_count'),
    attachmentCount: parseSafeIntColumn(row.attachment_count, 'thread.attachment_count'),
    lastMessagePreview: preview,
    lastMessageAtIso:
      row.last_message_at !== null
        ? parseTimestampColumn(row.last_message_at, 'thread.last_message_at').iso
        : null,
    createdAtIso: parseTimestampColumn(row.created_at, 'conversation_thread.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'conversation_thread.updated_at').iso,
  };
}

async function ensureActiveInboxThreadId(
  pool: Pool,
  targetCompanyId: CompanyId,
  actorPrincipalId: PrincipalId,
): Promise<string> {
  return await withTransaction(pool, async (client) => {
    await client.query(
      'SELECT id FROM opc.principal WHERE company_id = $1 AND id = $2 FOR UPDATE',
      [targetCompanyId, actorPrincipalId],
    );
    const existing = await client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.conversation_thread
       WHERE company_id = $1
         AND created_by_principal_id = $2
         AND kind = 'inbox'
         AND archived = false
       ORDER BY updated_at DESC, created_at DESC, id ASC
       LIMIT 1`,
      [targetCompanyId, actorPrincipalId],
    );
    if (existing.rows[0] !== undefined) {
      return existing.rows[0].id;
    }

    const newThreadId = randomUUID();
    await client.query(
      `INSERT INTO opc.conversation_thread (
         company_id, id, created_by_principal_id, kind, task_id, title, archived
       ) VALUES ($1, $2, $3, 'inbox', NULL, $4, false)`,
      [targetCompanyId, newThreadId, actorPrincipalId, '总台对话'],
    );
    return newThreadId;
  });
}

/**
 * Registers Phase A persistent threads, streaming media upload/Range playback,
 * short-lived HMAC stream tickets, and server-orchestrated proposal dispatch routes.
 */
export function registerFounderThreadsRoutes(
  app: FastifyInstance,
  deps: RegisterFounderThreadsRoutesOptions,
): void {
  const {
    pool,
    bus,
    artifactStore,
    mcpGateway,
    sandboxRunner,
    hasMediaSandbox,
    coordinatorPrincipalId,
  } = deps;

  const appendTaskThreadSystemNote = async (params: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly taskId: string;
    readonly content: string;
    readonly mode: ConversationMessageMode;
    readonly requestIdSeed: string;
    readonly meta?: Record<string, unknown>;
  }): Promise<void> => {
    const requestIdVal = deterministicUuidFromSeed(params.requestIdSeed);
    await withTransaction(pool, async (client) => {
      const taskRow = (
        await client.query<{ readonly id: string; readonly title: string }>(
          'SELECT id, title FROM opc.task WHERE company_id = $1 AND id = $2 FOR SHARE',
          [params.companyId, params.taskId],
        )
      ).rows[0];
      if (taskRow === undefined) {
        return;
      }

      const candidateThreadId = randomUUID();
      const threadRes = await client.query<{ readonly id: string }>(
        `INSERT INTO opc.conversation_thread (
           company_id, id, created_by_principal_id, kind, task_id, title, archived
         ) VALUES ($1, $2, $3, 'task', $4, $5, false)
         ON CONFLICT (company_id, task_id) WHERE task_id IS NOT NULL
         DO UPDATE SET updated_at = clock_timestamp()
         RETURNING id`,
        [params.companyId, candidateThreadId, params.actorPrincipalId, taskRow.id, taskRow.title],
      );
      const taskThreadId = threadRes.rows[0]!.id;

      await client.query(
        'SELECT id FROM opc.conversation_thread WHERE company_id = $1 AND id = $2 FOR UPDATE',
        [params.companyId, taskThreadId],
      );

      const existing = await client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.conversation_message
         WHERE company_id = $1 AND thread_id = $2 AND request_id = $3 AND role = 'assistant'`,
        [params.companyId, taskThreadId, requestIdVal],
      );
      if (existing.rows.length > 0) {
        return;
      }

      const seqRes = await client.query<{ readonly max_seq: string | number }>(
        `SELECT COALESCE(MAX(seq_no), 0) AS max_seq
         FROM opc.conversation_message
         WHERE company_id = $1 AND thread_id = $2`,
        [params.companyId, taskThreadId],
      );
      const nextSeq =
        parseSafeIntColumn(seqRes.rows[0]?.max_seq ?? 0, 'conversation_message.seq_no') + 1;

      const metaJson: Record<string, unknown> = {
        followUpQuestions: [],
        referencedTasks: [],
        degraded: false,
        focusTaskId: taskRow.id,
        ...(params.meta ?? {}),
      };

      await client.query(
        `INSERT INTO opc.conversation_message (
           company_id, id, thread_id, seq_no, role, author_principal_id, content,
           mode, request_id, request_digest, turn_state, meta_json
         ) VALUES (
           $1, $2, $3, $4, 'assistant', NULL, $5,
           $6, $7, NULL, 'COMPLETED', $8::jsonb
         )
         ON CONFLICT (company_id, thread_id, request_id, role) WHERE request_id IS NOT NULL
         DO NOTHING`,
        [
          params.companyId,
          randomUUID(),
          taskThreadId,
          nextSeq,
          params.content,
          params.mode,
          requestIdVal,
          canonicalizeJson(metaJson),
        ],
      );
    }).catch(() => undefined);
  };

  const envSecret = process.env['OPC_MEDIA_TICKET_SECRET'];
  const ticketSigningKey: Buffer =
    typeof envSecret === 'string' && envSecret.length >= 32
      ? Buffer.from(envSecret, 'utf8')
      : randomBytes(32);

  let activeUploads = 0;
  const inFlightDispatches = new Set<string>();

  const verifyStreamTicket = (
    ticket: string,
    expectedAttachmentId: string,
  ): {
    readonly companyId: CompanyId;
    readonly principalId: PrincipalId;
    readonly tokenId: string;
  } => {
    const parts = ticket.split('.');
    if (parts.length !== 2) {
      throw new OpcError('UNAUTHORIZED', 'Invalid media stream ticket format');
    }
    const [payloadB64, sigHex] = parts as [string, string];
    if (payloadB64.length === 0 || !/^[0-9a-f]{64}$/i.test(sigHex)) {
      throw new OpcError('UNAUTHORIZED', 'Invalid media stream ticket signature format');
    }

    const expectedHex = createHmac('sha256', ticketSigningKey)
      .update(payloadB64, 'utf8')
      .digest('hex');

    const sigBuf = Buffer.from(sigHex.toLowerCase(), 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (sigBuf.byteLength !== expectedBuf.byteLength || !timingSafeEqual(sigBuf, expectedBuf)) {
      throw new OpcError('UNAUTHORIZED', 'Invalid media stream ticket signature');
    }

    let decodedPayload: string;
    try {
      decodedPayload = Buffer.from(payloadB64, 'base64url').toString('utf8');
    } catch {
      throw new OpcError('UNAUTHORIZED', 'Malformed media stream ticket payload');
    }

    const fields = decodedPayload.split(':');
    if (fields.length !== 5) {
      throw new OpcError('UNAUTHORIZED', 'Malformed media stream ticket claims');
    }
    const [rawCompanyId, rawPrincipalId, rawTokenId, rawAttachmentId, rawExpMs] = fields as [
      string,
      string,
      string,
      string,
      string,
    ];

    if (
      !UUID_REGEX.test(rawCompanyId) ||
      !UUID_REGEX.test(rawPrincipalId) ||
      !UUID_REGEX.test(rawTokenId) ||
      !UUID_REGEX.test(rawAttachmentId)
    ) {
      throw new OpcError('UNAUTHORIZED', 'Malformed media stream ticket identifiers');
    }
    if (rawAttachmentId !== expectedAttachmentId) {
      throw new OpcError('UNAUTHORIZED', 'Media stream ticket attachment mismatch');
    }

    const expMs = Number(rawExpMs);
    if (!Number.isSafeInteger(expMs) || Date.now() > expMs) {
      throw new OpcError('UNAUTHORIZED', 'Media stream ticket has expired');
    }

    return {
      companyId: companyId(rawCompanyId),
      principalId: principalId(rawPrincipalId),
      tokenId: rawTokenId,
    };
  };

  // 1. POST /api/media/:id/stream-ticket
  app.post('/api/media/:id/stream-ticket', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const rawToken = extractBearerToken(request.headers.authorization);
    if (rawToken === null) {
      throw new OpcError('UNAUTHORIZED', 'Missing or malformed Bearer Authorization header');
    }
    const tokenRow = (
      await pool.query<{ readonly id: string }>(
        `SELECT t.id
         FROM opc.api_token t
         JOIN opc.company c
           ON c.id = t.company_id
         WHERE t.token_hash = $1
           AND t.company_id = $2
           AND t.principal_id = $3
           AND t.revoked_at IS NULL
           AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp())
           AND c.status = 'ACTIVE'`,
        [hashApiToken(rawToken), auth.companyId, auth.principalId],
      )
    ).rows[0];
    if (tokenRow === undefined) {
      throw new OpcError('UNAUTHORIZED', 'Invalid, revoked, or expired bearer token');
    }

    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'media id param');

    const media = await authorizeMediaAccess(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      attachmentId: params.id,
    });

    const expMs = Date.now() + MEDIA_TICKET_TTL_MS;
    const payloadStr = `${auth.companyId}:${auth.principalId}:${tokenRow.id}:${media.attachmentId}:${expMs}`;
    const payloadB64 = Buffer.from(payloadStr, 'utf8').toString('base64url');
    const sigHex = createHmac('sha256', ticketSigningKey)
      .update(payloadB64, 'utf8')
      .digest('hex');
    const ticket = `${payloadB64}.${sigHex}`;
    const encodedTicket = encodeURIComponent(ticket);

    return await reply.code(200).send({
      ticket,
      url: `/api/media/${media.attachmentId}/content?ticket=${encodedTicket}`,
      downloadUrl: `/api/media/${media.attachmentId}/content?ticket=${encodedTicket}&download=1`,
      expiresAtIso: new Date(expMs).toISOString(),
    });
  });

  // 2. GET /api/media/:id/content — Bearer or HMAC ticket + live DB auth + HTTP Range 206 streaming
  app.get('/api/media/:id/content', async (request, reply) => {
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'media id param');
    const query = parseWithZod(MEDIA_CONTENT_QUERY_SCHEMA, request.query, 'media content query');

    let actorCompanyId: CompanyId;
    let actorPrincipalId: PrincipalId;

    if (query.ticket !== undefined) {
      const claims = verifyStreamTicket(query.ticket, params.id);
      const activeTokenRow = (
        await pool.query<{ readonly id: string }>(
          `SELECT t.id
           FROM opc.api_token t
           JOIN opc.principal p
             ON p.company_id = t.company_id
            AND p.id = t.principal_id
           JOIN opc.company c
             ON c.id = t.company_id
           WHERE t.company_id = $1
             AND t.id = $2
             AND t.principal_id = $3
             AND t.revoked_at IS NULL
             AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp())
             AND p.active = true
             AND c.status = 'ACTIVE'`,
          [claims.companyId, claims.tokenId, claims.principalId],
        )
      ).rows[0];
      if (activeTokenRow === undefined) {
        throw new OpcError('UNAUTHORIZED', 'Media stream ticket token has been revoked or expired');
      }
      if (request.headers.authorization !== undefined) {
        const bearerAuth = await authenticateBearerRequest(pool, request);
        if (
          bearerAuth.companyId !== claims.companyId ||
          bearerAuth.principalId !== claims.principalId
        ) {
          throw new OpcError('UNAUTHORIZED', 'Bearer token conflicts with stream ticket principal');
        }
      }
      actorCompanyId = claims.companyId;
      actorPrincipalId = claims.principalId;
    } else {
      const auth = await authenticateBearerRequest(pool, request);
      actorCompanyId = auth.companyId;
      actorPrincipalId = auth.principalId;
    }

    const media = await authorizeMediaAccess(bus, {
      companyId: actorCompanyId,
      actorPrincipalId,
      attachmentId: params.id,
    });

    if (artifactStore === undefined) {
      throw new OpcError('VALIDATION_ERROR', 'Artifact store is not configured');
    }

    const resolved = await artifactStore.resolveVerifiedPath(media.storageRef, media.contentHash);
    if (resolved.byteLength !== media.byteLength) {
      throw new OpcError('VALIDATION_ERROR', 'Verified media byte length mismatch', {
        attachmentId: media.attachmentId,
      });
    }

    const totalSize = resolved.byteLength;
    const forceDownload = query.download === '1' || query.download === 'true';
    const isSafeInline = SAFE_INLINE_MEDIA_MIME_TYPES.has(media.mimeType);
    const responseContentType = isSafeInline ? media.mimeType : 'application/octet-stream';
    const dispositionKind: 'inline' | 'attachment' =
      isSafeInline && !forceDownload ? 'inline' : 'attachment';
    const contentDisposition = buildContentDisposition(dispositionKind, media.originalFilename);

    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    reply.header('Accept-Ranges', 'bytes');
    reply.header('Content-Type', responseContentType);
    reply.header('Content-Disposition', contentDisposition);

    const rawRange = request.headers.range;
    if (rawRange !== undefined) {
      if (typeof rawRange !== 'string') {
        return await reply
          .code(416)
          .header('Content-Range', `bytes */${totalSize}`)
          .send();
      }
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rawRange.trim());
      if (match === null || totalSize === 0) {
        return await reply
          .code(416)
          .header('Content-Range', `bytes */${totalSize}`)
          .send();
      }

      const rawStart = match[1] ?? '';
      const rawEnd = match[2] ?? '';
      if (rawStart.length === 0 && rawEnd.length === 0) {
        return await reply
          .code(416)
          .header('Content-Range', `bytes */${totalSize}`)
          .send();
      }

      let start: number;
      let end: number;
      if (rawStart.length === 0) {
        const suffixLen = Number(rawEnd);
        if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
          return await reply
            .code(416)
            .header('Content-Range', `bytes */${totalSize}`)
            .send();
        }
        start = Math.max(0, totalSize - suffixLen);
        end = totalSize - 1;
      } else {
        start = Number(rawStart);
        end = rawEnd.length === 0 ? totalSize - 1 : Math.min(Number(rawEnd), totalSize - 1);
      }

      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        start >= totalSize ||
        end < start
      ) {
        return await reply
          .code(416)
          .header('Content-Range', `bytes */${totalSize}`)
          .send();
      }

      const chunkLength = end - start + 1;
      reply.code(206);
      reply.header('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      reply.header('Content-Length', String(chunkLength));
      return await reply.send(createReadStream(resolved.path, { start, end }));
    }

    reply.code(200);
    reply.header('Content-Length', String(totalSize));
    if (totalSize === 0) {
      return await reply.send(Buffer.alloc(0));
    }
    return await reply.send(createReadStream(resolved.path));
  });

  // 3. POST /api/founder-desk/attachments — Encapsulated streaming binary upload
  app.register(async (uploadScope) => {
    uploadScope.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
      done(null, payload);
    });
    uploadScope.addContentTypeParser('*', (_req, payload, done) => {
      done(null, payload);
    });

    uploadScope.post('/api/founder-desk/attachments', async (request, reply) => {
      const auth = await authenticateBearerRequest(pool, request);
      if (auth.kind !== 'human') {
        throw new OpcError('FORBIDDEN', 'Media uploads are restricted to human principals');
      }

      if (artifactStore === undefined) {
        throw new OpcError('VALIDATION_ERROR', 'Artifact store is not configured');
      }

      const originalFilename = parseUploadOriginalFilename(request.headers['x-opc-filename']);
      const declaredMime = normalizeDeclaredMime(request.headers['x-opc-mime-type']);
      const requestedThreadId = parseOptionalUuidHeader(
        request.headers['x-opc-thread-id'],
        'x-opc-thread-id',
      );
      const requestedTaskId = parseOptionalUuidHeader(
        request.headers['x-opc-task-id'],
        'x-opc-task-id',
      );

      let resolvedThreadId: string | null = requestedThreadId;
      let resolvedTaskId: string | null = requestedTaskId;

      if (!isReadableStream(request.body)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Upload body must be a binary stream (application/octet-stream)',
        );
      }
      const incomingStream = request.body;

      // Authorize view.query + task.create grants and verify thread/task ownership
      await bus.execute<{ readonly ok: true }>({
        command: 'QueryAuthorizedView',
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        payload: {
          view: 'FounderMediaUpload',
          threadId: requestedThreadId,
          taskId: requestedTaskId,
        },
        handler: async (tx) => {
          const grants = await checkPrincipalFounderDeskGrants(
            tx.client,
            tx.companyId,
            auth.principalId,
          );
          if (!grants.hasViewQuery || !grants.hasTaskCreate) {
            throw new OpcError(
              'FORBIDDEN',
              'Media upload requires active view.query and task.create grants',
            );
          }

          if (requestedThreadId !== null) {
            const threadRow = (
              await tx.client.query<{
                readonly kind: ConversationThreadKind;
                readonly task_id: string | null;
                readonly created_by_principal_id: string;
              }>(
                `SELECT kind, task_id, created_by_principal_id
                 FROM opc.conversation_thread
                 WHERE company_id = $1 AND id = $2`,
                [tx.companyId, requestedThreadId],
              )
            ).rows[0];
            if (threadRow === undefined) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Thread not found or access denied');
            }
            if (
              threadRow.kind === 'inbox' &&
              threadRow.created_by_principal_id !== tx.actor.principalId
            ) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Thread not found or access denied');
            }
            if (threadRow.kind === 'task') {
              if (threadRow.task_id === null) {
                throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task thread binding missing');
              }
              if (requestedTaskId !== null && requestedTaskId !== threadRow.task_id) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  'x-opc-task-id conflicts with the target task thread',
                );
              }
              resolvedTaskId = threadRow.task_id;
            }
          }

          if (resolvedTaskId !== null) {
            const taskRow = (
              await tx.client.query<{ readonly id: string }>(
                'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2',
                [tx.companyId, resolvedTaskId],
              )
            ).rows[0];
            if (taskRow === undefined) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
            }
          }

          return {
            result: { ok: true },
            targetType: 'company',
            targetId: tx.companyId,
            auditSummary: 'Authorized Founder Desk media upload',
          };
        },
      });

      // Validate Content-Length header when present
      let declaredContentLength: number | null = null;
      const rawContentLength = request.headers['content-length'];
      if (rawContentLength !== undefined) {
        if (typeof rawContentLength !== 'string' || !/^\d+$/.test(rawContentLength.trim())) {
          throw new OpcError('VALIDATION_ERROR', 'Invalid Content-Length header');
        }
        const parsedLen = Number(rawContentLength.trim());
        if (!Number.isSafeInteger(parsedLen) || parsedLen < 0) {
          throw new OpcError('VALIDATION_ERROR', 'Content-Length out of safe range');
        }
        if (parsedLen === 0) {
          throw new OpcError('VALIDATION_ERROR', 'Uploaded file must not be empty');
        }
        if (parsedLen > MAX_MEDIA_UPLOAD_BYTES) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Upload exceeds maximum size of ${MAX_MEDIA_UPLOAD_BYTES} bytes`,
          );
        }
        declaredContentLength = parsedLen;
      }

      if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
        throw new OpcError(
          'RESOURCE_BUSY',
          'Too many concurrent uploads in progress; please retry shortly',
        );
      }

      activeUploads += 1;
      let reservationId: string | null = null;
      let reservationCommitted = false;
      const uploadAbortController = new AbortController();
      let payloadEnded = false;

      const onStreamEnd = (): void => {
        payloadEnded = true;
      };
      const onRequestAborted = (): void => {
        uploadAbortController.abort(new OpcError('VALIDATION_ERROR', 'Upload aborted by client'));
      };
      const onRequestClose = (): void => {
        if (!payloadEnded && !incomingStream.readableEnded) {
          uploadAbortController.abort(
            new OpcError('VALIDATION_ERROR', 'Client disconnected during upload'),
          );
        }
      };

      incomingStream.once('end', onStreamEnd);
      request.raw.once('aborted', onRequestAborted);
      request.raw.once('close', onRequestClose);

      try {
        const maxCompanyBytes = resolveMaxCompanyMediaBytes();
        const candidateReservationId = randomUUID();

        const reservationResult = await withTransaction(pool, async (client) => {
          const compRes = await client.query<{ readonly id: string }>(
            'SELECT id FROM opc.company WHERE id = $1 FOR UPDATE',
            [auth.companyId],
          );
          if (compRes.rows.length === 0) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Company not found');
          }

          const usageRes = await client.query<{
            readonly used_bytes: string;
            readonly active_reserved_bytes: string;
          }>(
            `SELECT
               (SELECT COALESCE(SUM(byte_length), 0)
                FROM opc.media_attachment
                WHERE company_id = $1)::text AS used_bytes,
               (SELECT COALESCE(SUM(reserved_bytes), 0)
                FROM opc.media_storage_reservation
                WHERE company_id = $1
                  AND status = 'ACTIVE'
                  AND expires_at > clock_timestamp())::text AS active_reserved_bytes`,
            [auth.companyId],
          );

          const usedBytes = BigInt(usageRes.rows[0]?.used_bytes ?? '0');
          const activeReserved = BigInt(usageRes.rows[0]?.active_reserved_bytes ?? '0');
          const availableBytes = maxCompanyBytes - usedBytes - activeReserved;

          let reserveBytes: number;
          let cappedByQuota = false;
          if (declaredContentLength !== null) {
            if (BigInt(declaredContentLength) > availableBytes) {
              throw new OpcError('QUOTA_EXCEEDED', 'Company media storage quota exceeded', {
                maxCompanyBytes: maxCompanyBytes.toString(),
                usedBytes: usedBytes.toString(),
                activeReservedBytes: activeReserved.toString(),
                requestedBytes: declaredContentLength,
              });
            }
            reserveBytes = declaredContentLength;
          } else {
            if (availableBytes <= 0n) {
              throw new OpcError('QUOTA_EXCEEDED', 'Company media storage quota exceeded', {
                maxCompanyBytes: maxCompanyBytes.toString(),
                usedBytes: usedBytes.toString(),
                activeReservedBytes: activeReserved.toString(),
              });
            }
            if (availableBytes < BigInt(MAX_MEDIA_UPLOAD_BYTES)) {
              reserveBytes = Number(availableBytes);
              cappedByQuota = true;
            } else {
              reserveBytes = MAX_MEDIA_UPLOAD_BYTES;
            }
          }

          await client.query(
            `INSERT INTO opc.media_storage_reservation (
               company_id, id, reserved_bytes, status, expires_at
             ) VALUES ($1, $2, $3, 'ACTIVE', clock_timestamp() + interval '15 minutes')`,
            [auth.companyId, candidateReservationId, reserveBytes],
          );

          return { reserveBytes, cappedByQuota };
        });

        reservationId = candidateReservationId;

        const attachmentId = randomUUID();
        let detectedMedia: {
          readonly mediaKind: MediaKind;
          readonly mimeType: string;
          readonly defaultExt: string;
        } | null = null;
        let totalReadBytes = 0;
        const streamLimit = declaredContentLength ?? reservationResult.reserveBytes;

        async function* sniffAndStreamChunks(): AsyncGenerator<Uint8Array> {
          const headerChunks: Buffer[] = [];
          let headerByteLen = 0;

          for await (const rawChunk of incomingStream) {
            const buf = Buffer.isBuffer(rawChunk)
              ? rawChunk
              : Buffer.from(rawChunk as Uint8Array);
            if (buf.byteLength === 0) {
              continue;
            }
            totalReadBytes += buf.byteLength;
            if (totalReadBytes > streamLimit) {
              if (reservationResult.cappedByQuota && totalReadBytes <= MAX_MEDIA_UPLOAD_BYTES) {
                throw new OpcError('QUOTA_EXCEEDED', 'Company media storage quota exceeded');
              }
              throw new OpcError(
                'VALIDATION_ERROR',
                `Upload exceeds maximum allowed size of ${streamLimit} bytes`,
              );
            }

            if (detectedMedia === null) {
              headerChunks.push(buf);
              headerByteLen += buf.byteLength;
              if (headerByteLen >= HEADER_SNIFF_BYTES) {
                const combined = Buffer.concat(headerChunks);
                detectedMedia = sniffMediaType(combined, originalFilename, declaredMime);
                headerChunks.length = 0;
                yield combined;
              }
            } else {
              yield buf;
            }
          }

          if (detectedMedia === null) {
            const combined = Buffer.concat(headerChunks);
            headerChunks.length = 0;
            if (combined.byteLength === 0) {
              throw new OpcError('VALIDATION_ERROR', 'Uploaded file must not be empty');
            }
            detectedMedia = sniffMediaType(combined, originalFilename, declaredMime);
            yield combined;
          }
        }

        const receipt = await artifactStore.writeStream({
          companyId: auth.companyId,
          logicalId: `media/${attachmentId}`,
          stream: sniffAndStreamChunks(),
          maxBytes: streamLimit,
          signal: uploadAbortController.signal,
        });

        if (receipt.byteLength <= 0) {
          throw new OpcError('VALIDATION_ERROR', 'Uploaded file must not be empty');
        }
        if (declaredContentLength !== null && receipt.byteLength !== declaredContentLength) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Uploaded stream byte length did not match declared Content-Length',
          );
        }

        const finalMedia = detectedMedia ?? {
          mediaKind: 'other' as MediaKind,
          mimeType: 'application/octet-stream',
          defaultExt: '',
        };
        const safeFilename = buildSafeMediaFilename(
          originalFilename,
          attachmentId,
          finalMedia.defaultExt,
        );

        const insertedRow = await withTransaction(pool, async (client) => {
          await client.query('SELECT id FROM opc.company WHERE id = $1 FOR UPDATE', [
            auth.companyId,
          ]);

          const usageRes = await client.query<{
            readonly used_bytes: string;
            readonly other_reserved_bytes: string;
          }>(
            `SELECT
               (SELECT COALESCE(SUM(byte_length), 0)
                FROM opc.media_attachment
                WHERE company_id = $1)::text AS used_bytes,
               (SELECT COALESCE(SUM(reserved_bytes), 0)
                FROM opc.media_storage_reservation
                WHERE company_id = $1
                  AND id <> $2
                  AND status = 'ACTIVE'
                  AND expires_at > clock_timestamp())::text AS other_reserved_bytes`,
            [auth.companyId, candidateReservationId],
          );

          const usedBytes = BigInt(usageRes.rows[0]?.used_bytes ?? '0');
          const otherReserved = BigInt(usageRes.rows[0]?.other_reserved_bytes ?? '0');
          if (usedBytes + otherReserved + BigInt(receipt.byteLength) > maxCompanyBytes) {
            throw new OpcError('QUOTA_EXCEEDED', 'Company media storage quota exceeded');
          }

          const insertRes = await client.query<RawMediaAttachmentRow>(
            `INSERT INTO opc.media_attachment (
               company_id, id, uploaded_by_principal_id, thread_id, message_id, task_id,
               step_id, run_id, artifact_id, tool_call_id, direction, original_filename,
               safe_filename, media_kind, mime_type, byte_length, content_hash, storage_ref, meta_json
             ) VALUES (
               $1, $2, $3, $4, NULL, $5,
               NULL, NULL, NULL, NULL, 'input', $6,
               $7, $8, $9, $10, $11, $12, '{}'::jsonb
             )
             RETURNING *`,
            [
              auth.companyId,
              attachmentId,
              auth.principalId,
              resolvedThreadId,
              resolvedTaskId,
              originalFilename,
              safeFilename,
              finalMedia.mediaKind,
              finalMedia.mimeType,
              receipt.byteLength,
              receipt.contentHash,
              receipt.storageRef,
            ],
          );

          await client.query(
            `UPDATE opc.media_storage_reservation
             SET status = 'COMMITTED',
                 reserved_bytes = $3
             WHERE company_id = $1 AND id = $2 AND status = 'ACTIVE'`,
            [auth.companyId, candidateReservationId, receipt.byteLength],
          );

          if (resolvedThreadId !== null) {
            await client.query(
              `UPDATE opc.conversation_thread
               SET updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [auth.companyId, resolvedThreadId],
            );
          }

          return insertRes.rows[0]!;
        });

        reservationCommitted = true;

        return await reply.code(201).send({
          attachment: toMediaAttachmentPublicView(insertedRow),
        });
      } finally {
        activeUploads -= 1;
        incomingStream.off('end', onStreamEnd);
        request.raw.off('aborted', onRequestAborted);
        request.raw.off('close', onRequestClose);
        if (!reservationCommitted && reservationId !== null) {
          await pool
            .query(
              `UPDATE opc.media_storage_reservation
               SET status = 'RELEASED'
               WHERE company_id = $1 AND id = $2 AND status = 'ACTIVE'`,
              [auth.companyId, reservationId],
            )
            .catch(() => undefined);
        }
      }
    });
  });

  // 4. GET /api/founder-desk/threads — Paginated & searchable thread discovery
  app.get('/api/founder-desk/threads', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    if (auth.kind !== 'human') {
      throw new OpcError('FORBIDDEN', 'Founder Desk threads are restricted to human principals');
    }

    const query = parseWithZod(
      LIST_THREADS_QUERY_SCHEMA,
      request.query,
      'founder desk threads query',
    );
    const searchTerm = (query.q ?? '').trim();
    const likePattern =
      searchTerm.length > 0 ? `%${escapeSqlLikePattern(searchTerm)}%` : null;
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    const offset = Math.max(0, query.offset ?? 0);

    // Authorize read access upfront via QueryAuthorizedView
    const listAuth = await bus.execute<{ readonly canVerifySteps: boolean }>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'FounderThreadList', q: searchTerm, limit, offset },
      handler: async (tx) => {
        if (tx.actor.kind !== 'human') {
          throw new OpcError('FORBIDDEN', 'Founder Desk threads are restricted to human principals');
        }
        return {
          result: {
            canVerifySteps: hasActiveGrant(tx.actor.grants, 'step.verify', tx.nowMs),
          },
          targetType: 'company',
          targetId: tx.companyId,
          auditSummary: 'Authorized Founder Desk thread discovery',
        };
      },
    });
    const canVerifySteps = listAuth.result.canVerifySteps;

    const inboxThreadId = await ensureActiveInboxThreadId(pool, auth.companyId, auth.principalId);

    const result = await withTransaction(pool, async (client) => {
      const inboxThread = await loadThreadSummaryById(
        client,
        auth.companyId,
        inboxThreadId,
        auth.principalId,
        canVerifySteps,
      );

      const countRes = await client.query<{ readonly total: string }>(
        `SELECT COUNT(*)::text AS total
         FROM opc.task t
         WHERE t.company_id = $1
           AND (
             $2::text IS NULL
             OR t.title ILIKE $2 ESCAPE '\\'
             OR t.goal ILIKE $2 ESCAPE '\\'
           )`,
        [auth.companyId, likePattern],
      );
      const totalTasks = parseSafeIntColumn(countRes.rows[0]?.total ?? '0', 'threads.totalTasks');

      const taskRows = (
        await client.query<{
          readonly task_id: string;
          readonly title: string;
          readonly goal: string;
          readonly task_status: TaskStatus;
          readonly needs_review: boolean;
          readonly task_created_at: Date | string;
          readonly task_updated_at: Date | string;
          readonly thread_id: string | null;
          readonly thread_updated_at: Date | string | null;
          readonly message_count: string | number;
          readonly last_message_preview: string | null;
          readonly last_message_at: Date | string | null;
          readonly attachment_count: string | number;
        }>(
          `SELECT
             t.id AS task_id,
             t.title,
             t.goal,
             t.status AS task_status,
             (
               t.status = 'VERIFYING'
               OR (
                 t.status = 'ACTIVE'
                 AND EXISTS (
                   SELECT 1
                   FROM opc.step s
                   WHERE s.company_id = t.company_id
                     AND s.task_id = t.id
                     AND s.status = 'VERIFYING'
                 )
               )
             ) AS needs_review,
             t.created_at AS task_created_at,
             t.updated_at AS task_updated_at,
             ct.id AS thread_id,
             ct.updated_at AS thread_updated_at,
             COALESCE(msg_stats.message_count, 0) AS message_count,
             msg_stats.last_message_preview,
             msg_stats.last_message_at,
             COALESCE(att_stats.attachment_count, 0) AS attachment_count
           FROM opc.task t
           LEFT JOIN opc.conversation_thread ct
             ON ct.company_id = t.company_id
            AND ct.task_id = t.id
            AND ct.kind = 'task'
           LEFT JOIN LATERAL (
             SELECT
               COUNT(*)::bigint AS message_count,
               (ARRAY_AGG(cm.content ORDER BY cm.seq_no DESC))[1] AS last_message_preview,
               MAX(cm.created_at) AS last_message_at
             FROM opc.conversation_message cm
             WHERE cm.company_id = t.company_id
               AND cm.thread_id = ct.id
           ) msg_stats ON ct.id IS NOT NULL
           LEFT JOIN LATERAL (
             SELECT COUNT(DISTINCT ma.id)::bigint AS attachment_count
             FROM opc.media_attachment ma
             LEFT JOIN opc.step_result sr
               ON ma.direction = 'output'
              AND sr.company_id = ma.company_id
              AND sr.step_id = ma.step_id
              AND sr.run_id = ma.run_id
             WHERE ma.company_id = t.company_id
               AND (
                 ma.task_id = t.id
                 OR (ct.id IS NOT NULL AND ma.thread_id = ct.id)
               )
               AND (
                 (ma.direction = 'input' AND (ma.task_id IS NOT NULL OR ma.uploaded_by_principal_id = $5))
                 OR (
                   ma.direction = 'output'
                   AND sr.id IS NOT NULL
                   AND (
                     sr.verdict = 'PASS'
                     OR (
                       sr.verdict = 'PENDING'
                       AND ($6::boolean = true OR t.created_by_principal_id = $5)
                     )
                   )
                   AND (
                     ma.artifact_id IS NULL
                     OR EXISTS (
                       SELECT 1
                       FROM opc.artifact_version av
                       WHERE av.company_id = ma.company_id
                         AND av.id = ma.artifact_id
                         AND av.content_hash = ma.content_hash
                         AND av.storage_ref = ma.storage_ref
                     )
                   )
                 )
               )
           ) att_stats ON true
           WHERE t.company_id = $1
             AND (
               $2::text IS NULL
               OR t.title ILIKE $2 ESCAPE '\\'
               OR t.goal ILIKE $2 ESCAPE '\\'
             )
           ORDER BY COALESCE(ct.updated_at, t.updated_at) DESC, t.created_at DESC, t.id ASC
           LIMIT $3 OFFSET $4`,
          [auth.companyId, likePattern, limit, offset, auth.principalId, canVerifySteps],
        )
      ).rows;

      const taskThreads: FounderTaskThreadItemView[] = taskRows.map((row) => {
        const taskCreatedAtIso = parseTimestampColumn(
          row.task_created_at,
          'task.created_at',
        ).iso;
        const taskUpdatedAtIso = parseTimestampColumn(
          row.task_updated_at,
          'task.updated_at',
        ).iso;
        const threadUpdatedAtIso =
          row.thread_updated_at !== null
            ? parseTimestampColumn(row.thread_updated_at, 'conversation_thread.updated_at').iso
            : null;
        const preview =
          row.last_message_preview !== null && row.last_message_preview.trim().length > 0
            ? row.last_message_preview.trim().slice(0, 140)
            : null;
        const lastMessageAtIso =
          row.last_message_at !== null
            ? parseTimestampColumn(row.last_message_at, 'conversation_message.created_at').iso
            : null;

        return {
          taskId: row.task_id,
          threadId: row.thread_id,
          title: row.title,
          goal: row.goal,
          status: row.task_status,
          taskStatus: row.task_status,
          businessStatus: mapTaskBusinessStatus(row.task_status),
          needsReview: row.needs_review === true,
          messageCount: parseSafeIntColumn(row.message_count, 'task_thread.message_count'),
          attachmentCount: parseSafeIntColumn(
            row.attachment_count,
            'task_thread.attachment_count',
          ),
          lastMessagePreview: preview,
          lastMessageAtIso,
          taskCreatedAtIso,
          taskUpdatedAtIso,
          threadUpdatedAtIso,
          updatedAtIso: threadUpdatedAtIso ?? taskUpdatedAtIso,
        };
      });

      const hasMore = offset + taskThreads.length < totalTasks;
      return { inboxThread, taskThreads, totalTasks, hasMore };
    });

    return await reply.code(200).send(result);
  });

  // 5. POST /api/founder-desk/threads — Create inbox thread or open/upsert task thread
  app.post('/api/founder-desk/threads', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    if (auth.kind !== 'human') {
      throw new OpcError('FORBIDDEN', 'Founder Desk threads are restricted to human principals');
    }

    const body = parseWithZod(
      CREATE_OR_OPEN_THREAD_BODY_SCHEMA,
      request.body,
      'create or open thread body',
    );

    const openAuth = await bus.execute<{ readonly canVerifySteps: boolean }>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'OpenFounderThread', kind: body.kind },
      handler: async (tx) => {
        if (tx.actor.kind !== 'human') {
          throw new OpcError('FORBIDDEN', 'Founder Desk threads are restricted to human principals');
        }
        return {
          result: {
            canVerifySteps: hasActiveGrant(tx.actor.grants, 'step.verify', tx.nowMs),
          },
          targetType: 'company',
          targetId: tx.companyId,
          auditSummary: `Authorized creating/opening ${body.kind} thread`,
        };
      },
    });
    const canVerifySteps = openAuth.result.canVerifySteps;

    if (body.kind === 'inbox') {
      const thread = await withTransaction(pool, async (client) => {
        await client.query(
          'SELECT id FROM opc.principal WHERE company_id = $1 AND id = $2 FOR UPDATE',
          [auth.companyId, auth.principalId],
        );
        if (body.archivePrevious === true) {
          await client.query(
            `UPDATE opc.conversation_thread
             SET archived = true,
                 updated_at = clock_timestamp()
             WHERE company_id = $1
               AND created_by_principal_id = $2
               AND kind = 'inbox'
               AND archived = false`,
            [auth.companyId, auth.principalId],
          );
        }

        const threadId = randomUUID();
        const title = body.title !== undefined && body.title.length > 0 ? body.title : '总台对话';
        await client.query(
          `INSERT INTO opc.conversation_thread (
             company_id, id, created_by_principal_id, kind, task_id, title, archived
           ) VALUES ($1, $2, $3, 'inbox', NULL, $4, false)`,
          [auth.companyId, threadId, auth.principalId, title],
        );
        return await loadThreadSummaryById(
          client,
          auth.companyId,
          threadId,
          auth.principalId,
          canVerifySteps,
        );
      });

      return await reply.code(201).send({ thread });
    }

    // kind === 'task'
    const thread = await withTransaction(pool, async (client) => {
      const taskRow = (
        await client.query<{ readonly id: string; readonly title: string }>(
          'SELECT id, title FROM opc.task WHERE company_id = $1 AND id = $2',
          [auth.companyId, body.taskId],
        )
      ).rows[0];
      if (taskRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }

      const candidateThreadId = randomUUID();
      const upsertRes = await client.query<{ readonly id: string }>(
        `INSERT INTO opc.conversation_thread (
           company_id, id, created_by_principal_id, kind, task_id, title, archived
         ) VALUES ($1, $2, $3, 'task', $4, $5, false)
         ON CONFLICT (company_id, task_id) WHERE task_id IS NOT NULL
         DO UPDATE SET updated_at = opc.conversation_thread.updated_at
         RETURNING id`,
        [auth.companyId, candidateThreadId, auth.principalId, taskRow.id, taskRow.title],
      );
      return await loadThreadSummaryById(
        client,
        auth.companyId,
        upsertRes.rows[0]!.id,
        auth.principalId,
        canVerifySteps,
      );
    });

    return await reply.code(200).send({ thread });
  });

  // 6. GET /api/founder-desk/threads/:id/messages — Authorized public thread history
  app.get('/api/founder-desk/threads/:id/messages', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    if (auth.kind !== 'human') {
      throw new OpcError('FORBIDDEN', 'Founder Desk threads are restricted to human principals');
    }
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'thread id param');

    const authorizedThread = await authorizeThreadAccess(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      threadId: params.id,
      requireHuman: true,
    });

    const msgAuth = await bus.execute<{ readonly canVerifySteps: boolean }>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'FounderThreadMessagesGrantCheck', threadId: authorizedThread.id },
      handler: async (tx) => ({
        result: {
          canVerifySteps: hasActiveGrant(tx.actor.grants, 'step.verify', tx.nowMs),
        },
        targetType: 'conversation_thread',
        targetId: authorizedThread.id,
        auditSummary: 'Checked step verification privilege for thread media projection',
      }),
    });
    const canVerifySteps = msgAuth.result.canVerifySteps;

    const payload = await withTransaction(pool, async (client) => {
      const thread = await loadThreadSummaryById(
        client,
        auth.companyId,
        authorizedThread.id,
        auth.principalId,
        canVerifySteps,
      );

      const messageRows = (
        await client.query<{
          readonly id: string;
          readonly thread_id: string;
          readonly seq_no: string | number;
          readonly role: 'user' | 'assistant';
          readonly content: string;
          readonly mode: ConversationMessageMode | null;
          readonly request_id: string | null;
          readonly turn_state: ConversationTurnState;
          readonly meta_json: unknown;
          readonly created_at: Date | string;
        }>(
          `SELECT id, thread_id, seq_no, role, content, mode, request_id, turn_state, meta_json, created_at
           FROM opc.conversation_message
           WHERE company_id = $1 AND thread_id = $2
           ORDER BY seq_no ASC, created_at ASC`,
          [auth.companyId, authorizedThread.id],
        )
      ).rows;

      const dispatchRows = (
        await client.query<RawProposalDispatchRow>(
          `SELECT
             pd.*,
             t.status AS live_task_status,
             t.version AS live_task_version
           FROM opc.proposal_dispatch pd
           LEFT JOIN opc.task t
             ON t.company_id = pd.company_id
            AND t.id = pd.task_id
           WHERE pd.company_id = $1
             AND (pd.thread_id = $2 OR pd.task_thread_id = $2)`,
          [auth.companyId, authorizedThread.id],
        )
      ).rows;

      const dispatchByRef = new Map<string, PublicDispatchSnapshotView>();
      const dispatchByMessageId = new Map<string, PublicDispatchSnapshotView>();
      for (const dRow of dispatchRows) {
        const snapshot = toPublicDispatchSnapshotView(dRow);
        dispatchByRef.set(snapshot.dispatchRef, snapshot);
        if (dRow.thread_id === authorizedThread.id) {
          dispatchByMessageId.set(snapshot.sourceMessageId, snapshot);
        }
      }

      const attachmentRows = (
        await client.query<RawMediaAttachmentRow>(
          `SELECT DISTINCT ON (ma.id)
             ma.*
           FROM opc.media_attachment ma
           LEFT JOIN opc.task t
             ON t.company_id = ma.company_id
            AND t.id = ma.task_id
           LEFT JOIN opc.step_result sr
             ON ma.direction = 'output'
            AND sr.company_id = ma.company_id
            AND sr.step_id = ma.step_id
            AND sr.run_id = ma.run_id
           WHERE ma.company_id = $1
             AND (
               ma.thread_id = $2
               OR ($3::uuid IS NOT NULL AND ma.task_id = $3::uuid)
             )
             AND (
               (ma.direction = 'input' AND (ma.task_id IS NOT NULL OR ma.uploaded_by_principal_id = $4))
               OR (
                 ma.direction = 'output'
                 AND sr.id IS NOT NULL
                 AND (
                   sr.verdict = 'PASS'
                   OR (
                     sr.verdict = 'PENDING'
                     AND ($5::boolean = true OR t.created_by_principal_id = $4)
                   )
                 )
                 AND (
                   ma.artifact_id IS NULL
                   OR EXISTS (
                     SELECT 1
                     FROM opc.artifact_version av
                     WHERE av.company_id = ma.company_id
                       AND av.id = ma.artifact_id
                       AND av.content_hash = ma.content_hash
                       AND av.storage_ref = ma.storage_ref
                   )
                 )
               )
             )
           ORDER BY ma.id, ma.created_at ASC`,
          [
            auth.companyId,
            authorizedThread.id,
            authorizedThread.taskId,
            auth.principalId,
            canVerifySteps,
          ],
        )
      ).rows;

      // Sort chronologically after DISTINCT ON (ma.id)
      attachmentRows.sort((a, b) => {
        const ta = parseTimestampColumn(a.created_at, 'media_attachment.created_at').ms;
        const tb = parseTimestampColumn(b.created_at, 'media_attachment.created_at').ms;
        return ta !== tb ? ta - tb : a.id.localeCompare(b.id);
      });

      const attachmentsByMessageId = new Map<string, MediaAttachmentPublicView[]>();
      const threadAttachments: MediaAttachmentPublicView[] = [];
      for (const aRow of attachmentRows) {
        const view = toMediaAttachmentPublicView(aRow);
        threadAttachments.push(view);
        if (view.messageId !== null) {
          const list = attachmentsByMessageId.get(view.messageId) ?? [];
          list.push(view);
          attachmentsByMessageId.set(view.messageId, list);
        }
      }

      const messages: FounderThreadMessageView[] = messageRows.map((mRow) =>
        buildFounderThreadMessageView({
          row: mRow,
          attachments: attachmentsByMessageId.get(mRow.id) ?? [],
          dispatchByRef,
          dispatchByMessageId,
        }),
      );

      let taskStatus: string | null = null;
      let taskBusinessStatus: string | null = null;
      if (authorizedThread.kind === 'task' && authorizedThread.taskId !== null) {
        const taskRow = (
          await client.query<{ readonly status: TaskStatus }>(
            'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
            [auth.companyId, authorizedThread.taskId],
          )
        ).rows[0];
        if (taskRow !== undefined) {
          taskStatus = taskRow.status;
          taskBusinessStatus = mapTaskBusinessStatus(taskRow.status);
        }
      }

      return {
        thread,
        taskStatus,
        taskBusinessStatus,
        messages,
        threadAttachments,
        attachments: threadAttachments,
      };
    });

    return await reply.code(200).send(payload);
  });

  // 7. POST /api/founder-desk/threads/:id/dispatch-proposal — Bind-before-READY saga
  app.post('/api/founder-desk/threads/:id/dispatch-proposal', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    if (auth.kind !== 'human') {
      throw new OpcError('FORBIDDEN', 'Proposal dispatch is restricted to human principals');
    }

    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'thread id param');
    const body = parseWithZod(
      DISPATCH_PROPOSAL_BODY_SCHEMA,
      request.body,
      'dispatch proposal body',
    );

    // Check required grants upfront before touching dispatch records
    await bus.execute<{ readonly ok: true }>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: {
        view: 'AuthorizeProposalDispatch',
        threadId: params.id,
        proposalId: body.proposalId,
      },
      handler: async (tx) => {
        if (tx.actor.kind !== 'human') {
          throw new OpcError('FORBIDDEN', 'Proposal dispatch requires a human principal');
        }
        const grants = await checkPrincipalFounderDeskGrants(
          tx.client,
          tx.companyId,
          auth.principalId,
        );
        const hasTransition = hasActiveGrant(tx.actor.grants, 'task.transition', tx.nowMs);
        if (!grants.hasViewQuery || !grants.hasTaskCreate || !hasTransition) {
          throw new OpcError(
            'FORBIDDEN',
            'Proposal dispatch requires active view.query, task.create, and task.transition grants',
          );
        }
        return {
          result: { ok: true },
          targetType: 'company',
          targetId: tx.companyId,
          auditSummary: 'Authorized Founder Desk proposal dispatch',
        };
      },
    });

    const sourceThread = await authorizeThreadAccess(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      threadId: params.id,
      requireHuman: true,
    });

    const gatewayTools = await listRawGatewayTools(mcpGateway, auth.companyId, {
      pool,
      artifactStore,
      sandboxRunner,
    });
    const normalizedAttachmentIds = [...new Set(body.attachmentIds ?? [])];

    // Step 0: Validate source message, attachments, normalize draft, and idempotently create/load opc.proposal_dispatch
    const prepared = await withTransaction(pool, async (client) => {
      await client.query(
        'SELECT id FROM opc.conversation_thread WHERE company_id = $1 AND id = $2 FOR UPDATE',
        [auth.companyId, sourceThread.id],
      );

      const srcMsgRow = (
        await client.query<{
          readonly id: string;
          readonly seq_no: string | number;
          readonly role: string;
          readonly mode: string | null;
          readonly proposal_id_meta: string | null;
          readonly server_proposal_steps: unknown;
          readonly stored_capability_blockers: unknown;
          readonly stored_public_proposal: unknown;
        }>(
          `SELECT id, seq_no, role, mode,
                  meta_json->>'proposalId' AS proposal_id_meta,
                  meta_json->'serverProposalSteps' AS server_proposal_steps,
                  meta_json->'capabilityBlockers' AS stored_capability_blockers,
                  meta_json->'publicProposal' AS stored_public_proposal
           FROM opc.conversation_message
           WHERE company_id = $1 AND thread_id = $2 AND id = $3`,
          [auth.companyId, sourceThread.id, body.sourceMessageId],
        )
      ).rows[0];

      if (
        srcMsgRow === undefined ||
        srcMsgRow.role !== 'assistant' ||
        srcMsgRow.mode !== 'proposal' ||
        srcMsgRow.proposal_id_meta !== body.proposalId
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'sourceMessageId must refer to a proposal message in this thread with matching proposalId',
        );
      }

      const existingRow = (
        await client.query<RawProposalDispatchRow>(
          `SELECT
             pd.*,
             t.status AS live_task_status,
             t.version AS live_task_version
           FROM opc.proposal_dispatch pd
           LEFT JOIN opc.task t
             ON t.company_id = pd.company_id
            AND t.id = pd.task_id
           WHERE pd.company_id = $1 AND pd.thread_id = $2 AND pd.proposal_id = $3
           FOR UPDATE OF pd`,
          [auth.companyId, sourceThread.id, body.proposalId],
        )
      ).rows[0];

      // Inherit COMPLETED parent task context (attachments & verified deliverables) for follow-up dispatches
      let parentTaskId: string | null = null;
      const inheritedDeliverables: {
        readonly stepId: string;
        readonly stepTitle: string;
        readonly artifactId: string | null;
        readonly summary: string | null;
      }[] = [];
      const inheritedAttachmentIds: string[] = [];

      if (sourceThread.kind === 'task' && sourceThread.taskId !== null) {
        const parentTaskRow = (
          await client.query<{ readonly id: string; readonly status: TaskStatus }>(
            'SELECT id, status FROM opc.task WHERE company_id = $1 AND id = $2 FOR SHARE',
            [auth.companyId, sourceThread.taskId],
          )
        ).rows[0];
        if (parentTaskRow !== undefined && parentTaskRow.status === 'COMPLETED') {
          parentTaskId = parentTaskRow.id;
          const parentAtts = (
            await client.query<{ readonly id: string }>(
              `SELECT id
               FROM opc.media_attachment
               WHERE company_id = $1 AND task_id = $2 AND direction = 'input'
               ORDER BY created_at ASC, id ASC
               LIMIT 16`,
              [auth.companyId, parentTaskRow.id],
            )
          ).rows;
          for (const a of parentAtts) {
            inheritedAttachmentIds.push(a.id);
          }

          const parentDelivs = (
            await client.query<{
              readonly step_id: string;
              readonly step_title: string;
              readonly artifact_id: string | null;
              readonly summary: string | null;
            }>(
              `SELECT DISTINCT ON (sr.step_id)
                 sr.step_id,
                 s.title AS step_title,
                 sr.artifact_id,
                 sr.output_json->>'summary' AS summary
               FROM opc.step_result sr
               JOIN opc.step s
                 ON s.company_id = sr.company_id
                AND s.id = sr.step_id
               WHERE sr.company_id = $1
                 AND sr.task_id = $2
                 AND sr.verdict = 'PASS'
                 AND sr.verifier_principal_id IS NOT NULL
                 AND sr.verifier_principal_id <> sr.producer_principal_id
               ORDER BY sr.step_id, sr.submitted_at DESC`,
              [auth.companyId, parentTaskRow.id],
            )
          ).rows;
          for (const d of parentDelivs.slice(0, 5)) {
            inheritedDeliverables.push({
              stepId: d.step_id,
              stepTitle: d.step_title,
              artifactId: d.artifact_id,
              summary: d.summary !== null && d.summary.trim().length > 0 ? d.summary.trim() : null,
            });
          }
        }
      }

      const effectiveAttachmentIds = [...new Set([...normalizedAttachmentIds, ...inheritedAttachmentIds])];

      const textAttachmentRows: RawMediaAttachmentRow[] = [];
      if (effectiveAttachmentIds.length > 0) {
        const attRows = (
          await client.query<RawMediaAttachmentRow>(
            `SELECT *
             FROM opc.media_attachment
             WHERE company_id = $1 AND id = ANY($2::uuid[])`,
            [auth.companyId, effectiveAttachmentIds],
          )
        ).rows;

        const attMap = new Map(attRows.map((a) => [a.id, a]));
        for (const attId of effectiveAttachmentIds) {
          const att = attMap.get(attId);
          if (att === undefined || att.direction !== 'input') {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Attachment not found or cannot be bound to proposal',
              { attachmentId: attId },
            );
          }
          const allowedInSourceThread =
            att.thread_id === sourceThread.id ||
            (att.task_id === null && att.uploaded_by_principal_id === auth.principalId) ||
            (sourceThread.kind === 'task' &&
              sourceThread.taskId !== null &&
              att.task_id === sourceThread.taskId);
          if (!allowedInSourceThread) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Attachment is not accessible from this thread',
              { attachmentId: attId },
            );
          }
          textAttachmentRows.push(att);
        }
      }

      const candidateDispatchId = existingRow !== undefined ? existingRow.id : randomUUID();
      const clonedTextAttachmentIds = textAttachmentRows
        .filter((att) =>
          isTextMaterialAttachment({
            mimeType: att.mime_type,
            filename: att.original_filename,
            mediaKind: att.media_kind,
          }),
        )
        .map((att) => deterministicUuidFromSeed(`clone-att:${candidateDispatchId}:${att.id}`));

      const serverStepsRaw = Array.isArray(srcMsgRow.server_proposal_steps)
        ? (srcMsgRow.server_proposal_steps as readonly unknown[])
        : [];
      const mergedDraftSteps: RawProposalStepInput[] = body.draft.steps.map((draftStep, idx) => {
        const srv = serverStepsRaw.length === body.draft.steps.length ? serverStepsRaw[idx] : undefined;
        const srvRec = isRecord(srv) ? srv : null;
        const srvTier = srvRec !== null ? srvRec['executionTier'] : undefined;
        const srvCapRef =
          srvRec !== null && typeof srvRec['capabilityRef'] === 'string'
            ? srvRec['capabilityRef']
            : null;
        const srvRoleRef =
          srvRec !== null && typeof srvRec['requiredRoleRef'] === 'string'
            ? srvRec['requiredRoleRef']
            : null;
        const srvReqCaps =
          srvRec !== null && Array.isArray(srvRec['requiredCapabilities'])
            ? srvRec['requiredCapabilities'].filter(
                (c): c is string => typeof c === 'string' && c.trim().length > 0,
              )
            : [];
        const srvDims =
          srvRec !== null && Array.isArray(srvRec['dimensions'])
            ? srvRec['dimensions'].filter(
                (d): d is string => typeof d === 'string' && d.trim().length > 0,
              )
            : [];
        const srvAC =
          srvRec !== null && Array.isArray(srvRec['acceptanceCriteria'])
            ? srvRec['acceptanceCriteria'].filter(
                (c): c is string => typeof c === 'string' && c.trim().length > 0,
              )
            : [];
        const srvInput = srvRec !== null && isRecord(srvRec['input']) ? srvRec['input'] : undefined;

        const effectiveCapRef =
          draftStep.capabilityRef !== undefined
            ? draftStep.capabilityRef
            : draftStep.capabilityLabel !== undefined
              ? resolveDeterministicCapabilityFromLabel(draftStep.capabilityLabel)
              : srvCapRef;
        const effectiveExecMode =
          draftStep.executionMode ??
          (draftStep.stepKind === 'analysis_t0' || srvTier === 'T0'
            ? 'deterministic_tool'
            : undefined);
        const effectiveRoleRef =
          draftStep.requiredRoleRef !== undefined ? draftStep.requiredRoleRef : srvRoleRef;
        const effectiveDims =
          draftStep.dimensions !== undefined ? draftStep.dimensions : srvDims;
        const effectiveReqCaps =
          draftStep.requiredCapabilities !== undefined ? draftStep.requiredCapabilities : srvReqCaps;
        const effectiveAC =
          draftStep.acceptanceCriteria !== undefined ? draftStep.acceptanceCriteria : srvAC;

        return {
          title: draftStep.title,
          ...(draftStep.intensity !== undefined ? { intensity: draftStep.intensity } : {}),
          ...(draftStep.dependsOnStepIndexes !== undefined
            ? { dependsOnStepIndexes: draftStep.dependsOnStepIndexes }
            : {}),
          ...(draftStep.stepKind !== undefined ? { stepKind: draftStep.stepKind } : {}),
          ...(effectiveExecMode !== undefined ? { executionMode: effectiveExecMode } : {}),
          ...(effectiveCapRef !== null && effectiveCapRef !== undefined
            ? { capabilityRef: effectiveCapRef }
            : {}),
          ...(draftStep.capabilityLabel !== undefined
            ? { capabilityLabel: draftStep.capabilityLabel }
            : {}),
          ...(effectiveRoleRef !== null && effectiveRoleRef !== undefined
            ? { requiredRoleRef: effectiveRoleRef }
            : {}),
          ...(effectiveReqCaps.length > 0 ? { requiredCapabilities: effectiveReqCaps } : {}),
          ...(effectiveDims.length > 0 ? { dimensions: effectiveDims } : {}),
          ...(effectiveAC.length > 0 ? { acceptanceCriteria: effectiveAC } : {}),
          ...(srvInput !== undefined ? { input: srvInput } : {}),
        };
      });

      const activeOrgs = await loadActiveOrgsInTx(client, auth.companyId);
      const liveCatalog = await loadLiveCapabilityCatalogInTx(client, auth.companyId, {
        gatewayTools,
        ...(hasMediaSandbox !== undefined ? { hasMediaSandbox } : {}),
      });
      const normalizedProposal = normalizeTaskProposal(
        { ...body.draft, steps: mergedDraftSteps },
        activeOrgs,
        {
          liveTools: liveCatalog.tools,
          serviceContractCaps: new Set(liveCatalog.serviceContractCaps),
          blockedCapabilities: new Set(liveCatalog.blockedCapabilities),
          activeRoleRefs: liveCatalog.activeRoleRefs,
          hrAgents: liveCatalog.hrAgents,
          textAttachmentIds: clonedTextAttachmentIds,
        },
      );

      // Re-validate against live catalog, HR roles, deterministic T0 schemas, and persisted blockers (B2 F-005).
      const liveToolMap = new Map(liveCatalog.tools.map((tool) => [tool.name, tool]));
      const blockedCapSet = new Set(liveCatalog.blockedCapabilities);
      const dispatchBlockers: CapabilityBlockerView[] = [];
      const seenDispatchBlocker = new Set<string>();
      const appendDispatchBlocker = (b: CapabilityBlockerView): void => {
        const cap = b.capability.trim();
        if (cap.length === 0) return;
        const key = `${cap}:${b.reason.trim()}`;
        if (!seenDispatchBlocker.has(key)) {
          seenDispatchBlocker.add(key);
          dispatchBlockers.push({
            capability: cap,
            reason: b.reason.trim(),
            alternative: b.alternative.trim(),
          });
        }
      };
      for (const b of normalizedProposal.capabilityBlockers ?? []) {
        appendDispatchBlocker(b);
      }
      if (Array.isArray(srcMsgRow.stored_capability_blockers)) {
        for (const item of srcMsgRow.stored_capability_blockers) {
          if (isRecord(item) && typeof item['capability'] === 'string') {
            appendDispatchBlocker({
              capability: item['capability'],
              reason: typeof item['reason'] === 'string' ? item['reason'] : '',
              alternative: typeof item['alternative'] === 'string' ? item['alternative'] : '',
            });
          }
        }
      }
      for (const item of body.draft.capabilityBlockers ?? []) {
        appendDispatchBlocker(item);
      }
      for (const step of normalizedProposal.steps) {
        if (step.executionTier === 'T0') {
          const toolName = step.capabilityRef?.trim() ?? '';
          const descriptor =
            toolName.length > 0
              ? liveToolMap.get(toolName) ??
                (!blockedCapSet.has(toolName) ? getBaselineT0ToolDescriptor(toolName) : undefined)
              : undefined;
          if (
            toolName.length === 0 ||
            blockedCapSet.has(toolName) ||
            descriptor === undefined ||
            descriptor.riskTier !== 'T0' ||
            descriptor.idempotent === false
          ) {
            appendDispatchBlocker({
              capability: toolName || step.stepKey,
              reason: `确定性工具「${toolName || step.stepKey}」未在实时工具目录中启用或不符合 T0 要求。`,
              alternative: '请先在网关/能力管理中接入并启用该工具。',
            });
          } else {
            let toolArgs: Record<string, unknown>;
            try {
              toolArgs = extractEffectiveToolArgsFromStepInput(step.input);
            } catch {
              toolArgs = {};
            }
            const schemaCheck = validateT0ToolArguments(toolName, toolArgs, descriptor);
            if (!schemaCheck.valid) {
              appendDispatchBlocker({
                capability: toolName,
                reason: schemaCheck.reason,
                alternative: '请补充完整合法的工具输入材料与参数后再派发。',
              });
            }
          }
        }
      }
      const storedPubBlocked =
        isRecord(srcMsgRow.stored_public_proposal) &&
        srcMsgRow.stored_public_proposal['canDispatch'] === false;
      const isProposalBlocked =
        dispatchBlockers.length > 0 ||
        normalizedProposal.canDispatch === false ||
        body.draft.canDispatch === false ||
        storedPubBlocked;
      if (isProposalBlocked && existingRow?.phase !== 'DISPATCHED') {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Proposal cannot be dispatched because required capabilities, roles, or tool inputs are unavailable or incomplete',
          {
            proposalId: body.proposalId,
            capabilityBlockers: dispatchBlockers,
          },
        );
      }

      const publicProposal = toPublicProposalView(normalizedProposal);

      if (existingRow !== undefined) {
        if (
          existingRow.actor_principal_id !== auth.principalId ||
          existingRow.source_message_id !== body.sourceMessageId
        ) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Proposal dispatch conflicts with existing actor or source message',
          );
        }

        const existingPublic = parsePublicProposalFromUnknown(existingRow.public_proposal_json);
        const existingFrozenAtts = parseUuidArrayColumn(existingRow.frozen_attachment_ids);
        if (
          existingPublic === null ||
          canonicalizeJson(existingPublic) !== canonicalizeJson(publicProposal) ||
          !stringArraysEqual(existingFrozenAtts, effectiveAttachmentIds)
        ) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Proposal dispatch draft or attachments differ from previously frozen proposal',
          );
        }

        await client.query(
          `UPDATE opc.conversation_message
           SET meta_json = jsonb_set(meta_json, '{dispatchRef}', to_jsonb($3::text), true)
           WHERE company_id = $1 AND id = $2
             AND (meta_json->>'dispatchRef' IS DISTINCT FROM $3)`,
          [auth.companyId, body.sourceMessageId, existingRow.id],
        );

        const extraT0ToolValidators = buildLiveT0ToolValidatorRegistry(
          liveCatalog.tools,
          blockedCapSet,
        );

        return {
          row: existingRow,
          normalizedProposal,
          extraT0ToolValidators,
          parentTaskId,
          inheritedDeliverables,
          sourceMessageSeqNo: parseSafeIntColumn(srcMsgRow.seq_no, 'conversation_message.seq_no'),
        };
      }

      const dispatchId = candidateDispatchId;
      const createIdempotencyKey = `prop-create:${dispatchId}`;
      const readyIdempotencyKey = `prop-ready:${dispatchId}`;

      const insertedRes = await client.query<RawProposalDispatchRow>(
        `INSERT INTO opc.proposal_dispatch (
           company_id, id, thread_id, source_message_id, proposal_id, actor_principal_id,
           phase, create_idempotency_key, ready_idempotency_key,
           normalized_payload_json, public_proposal_json, frozen_attachment_ids,
           task_id, task_thread_id, last_public_error
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           'PREPARED', $7, $8,
           $9::jsonb, $10::jsonb, $11::uuid[],
           NULL, NULL, NULL
         )
         RETURNING *`,
        [
          auth.companyId,
          dispatchId,
          sourceThread.id,
          body.sourceMessageId,
          body.proposalId,
          auth.principalId,
          createIdempotencyKey,
          readyIdempotencyKey,
          canonicalizeJson(normalizedProposal),
          canonicalizeJson(publicProposal),
          effectiveAttachmentIds,
        ],
      );

      await client.query(
        `UPDATE opc.conversation_message
         SET meta_json = jsonb_set(meta_json, '{dispatchRef}', to_jsonb($3::text), true)
         WHERE company_id = $1 AND id = $2`,
        [auth.companyId, body.sourceMessageId, dispatchId],
      );

      const extraT0ToolValidators = buildLiveT0ToolValidatorRegistry(
        liveCatalog.tools,
        blockedCapSet,
      );

      return {
        row: insertedRes.rows[0]!,
        normalizedProposal,
        extraT0ToolValidators,
        parentTaskId,
        inheritedDeliverables,
        sourceMessageSeqNo: parseSafeIntColumn(srcMsgRow.seq_no, 'conversation_message.seq_no'),
      };
    });

    let dispatchRow = prepared.row;
    const normalizedProposal = prepared.normalizedProposal;

    // Fast path: already DISPATCHED replay
    if (
      dispatchRow.phase === 'DISPATCHED' &&
      dispatchRow.task_id !== null &&
      dispatchRow.task_thread_id !== null
    ) {
      const dispatchView = toPublicDispatchSnapshotView(dispatchRow);
      return await reply.code(200).send({
        dispatch: dispatchView,
        taskId: dispatchRow.task_id,
        taskThreadId: dispatchRow.task_thread_id,
        taskStatus: dispatchView.taskStatus ?? 'READY',
        taskVersion: dispatchView.taskVersion ?? 1,
      });
    }

    const inFlightKey = `${auth.companyId}:${dispatchRow.id}`;
    if (inFlightDispatches.has(inFlightKey)) {
      throw new OpcError('RESOURCE_BUSY', 'Proposal dispatch is currently in progress');
    }
    inFlightDispatches.add(inFlightKey);

    try {
      // Stage 1: Create DRAFT task if task_id IS NULL
      if (dispatchRow.task_id === null) {
        let createdTaskId: TaskId;
        try {
          const createRes = await createTask(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey: dispatchRow.create_idempotency_key,
            ...(normalizedProposal.orgId !== null ? { orgId: orgId(normalizedProposal.orgId) } : {}),
            title: normalizedProposal.title,
            goal: normalizedProposal.goal,
            acceptanceCriteria: normalizedProposal.acceptanceCriteria,
            requireValidT0Binding: true,
            ...(prepared.extraT0ToolValidators.size > 0
              ? { extraT0ToolValidators: prepared.extraT0ToolValidators }
              : {}),
            metadata: {
              founderProposalDispatchId: dispatchRow.id,
              sourceThreadId: sourceThread.id,
              ...(prepared.parentTaskId !== null ? { parentTaskId: prepared.parentTaskId } : {}),
              ...(prepared.inheritedDeliverables.length > 0
                ? { inheritedDeliverables: prepared.inheritedDeliverables }
                : {}),
            },
            steps: normalizedProposal.steps.map((step) => ({
              stepKey: step.stepKey,
              title: step.title,
              executionTier: step.executionTier,
              ...(step.capabilityRef !== null ? { capabilityRef: step.capabilityRef } : {}),
              ...(step.input !== undefined ? { input: step.input } : {}),
              ...(step.requiredCapabilities.length > 0
                ? { requiredCapabilities: step.requiredCapabilities }
                : {}),
              ...(step.requiredRoleRef !== null
                ? { requiredRoleRef: step.requiredRoleRef }
                : {}),
              ...(step.acceptanceCriteria.length > 0
                ? { acceptanceCriteria: step.acceptanceCriteria }
                : {}),
              ...(step.dependsOnStepKeys.length > 0
                ? { dependsOnStepKeys: step.dependsOnStepKeys }
                : {}),
            })),
          });
          createdTaskId = createRes.result.taskId;
        } catch (err: unknown) {
          const publicErr = sanitizePublicErrorMessage(err);
          await pool
            .query(
              `UPDATE opc.proposal_dispatch
               SET phase = CASE WHEN phase = 'PREPARED' THEN 'FAILED' ELSE phase END,
                   last_public_error = $3,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [auth.companyId, dispatchRow.id, publicErr],
            )
            .catch(() => undefined);
          throw err;
        }

        dispatchRow = await withTransaction(pool, async (client) => {
          const updated = await client.query<RawProposalDispatchRow>(
            `UPDATE opc.proposal_dispatch
             SET task_id = COALESCE(task_id, $3),
                 phase = CASE WHEN phase IN ('PREPARED', 'FAILED') THEN 'CREATED' ELSE phase END,
                 last_public_error = NULL,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING *`,
            [auth.companyId, dispatchRow.id, createdTaskId],
          );
          return updated.rows[0]!;
        });
      }

      const targetTaskId = dispatchRow.task_id!;

      // Stage 2: Bind task thread, seed context turns, and clone/link attachments BEFORE READY
      if (
        dispatchRow.phase === 'PREPARED' ||
        dispatchRow.phase === 'CREATED' ||
        (dispatchRow.phase === 'FAILED' && dispatchRow.task_thread_id === null)
      ) {
        try {
          dispatchRow = await withTransaction(pool, async (client) => {
            const lockedDispatch = (
              await client.query<RawProposalDispatchRow>(
                `SELECT *
                 FROM opc.proposal_dispatch
                 WHERE company_id = $1 AND id = $2
                 FOR UPDATE`,
                [auth.companyId, dispatchRow.id],
              )
            ).rows[0]!;

            if (lockedDispatch.phase === 'BOUND' || lockedDispatch.phase === 'DISPATCHED') {
              return lockedDispatch;
            }

            const taskMetaRes = await client.query<{
              readonly id: string;
              readonly title: string;
            }>(
              'SELECT id, title FROM opc.task WHERE company_id = $1 AND id = $2 FOR SHARE',
              [auth.companyId, targetTaskId],
            );
            const taskMeta = taskMetaRes.rows[0];
            if (taskMeta === undefined) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Target task not found for binding');
            }

            const candidateTaskThreadId = randomUUID();
            const upsertThreadRes = await client.query<{ readonly id: string }>(
              `INSERT INTO opc.conversation_thread (
                 company_id, id, created_by_principal_id, kind, task_id, title, archived
               ) VALUES ($1, $2, $3, 'task', $4, $5, false)
               ON CONFLICT (company_id, task_id) WHERE task_id IS NOT NULL
               DO UPDATE SET updated_at = clock_timestamp()
               RETURNING id`,
              [
                auth.companyId,
                candidateTaskThreadId,
                auth.principalId,
                targetTaskId,
                taskMeta.title,
              ],
            );
            const taskThreadId = upsertThreadRes.rows[0]!.id;

            await client.query(
              'SELECT id FROM opc.conversation_thread WHERE company_id = $1 AND id = $2 FOR UPDATE',
              [auth.companyId, taskThreadId],
            );

            // Seed last 6 context turns from source thread idempotently
            const contextRows = (
              await client.query<{
                readonly id: string;
                readonly role: 'user' | 'assistant';
                readonly author_principal_id: string | null;
                readonly content: string;
                readonly mode: ConversationMessageMode | null;
                readonly meta_json: unknown;
                readonly created_at: Date | string;
              }>(
                `SELECT id, role, author_principal_id, content, mode, meta_json, created_at
                 FROM opc.conversation_message
                 WHERE company_id = $1
                   AND thread_id = $2
                   AND seq_no <= $3
                 ORDER BY seq_no DESC
                 LIMIT ${SEEDED_CONTEXT_MESSAGE_LIMIT}`,
                [auth.companyId, sourceThread.id, prepared.sourceMessageSeqNo],
              )
            ).rows.reverse();

            const seqRes = await client.query<{ readonly max_seq: string | number }>(
              `SELECT COALESCE(MAX(seq_no), 0) AS max_seq
               FROM opc.conversation_message
               WHERE company_id = $1 AND thread_id = $2`,
              [auth.companyId, taskThreadId],
            );
            let nextSeq = parseSafeIntColumn(seqRes.rows[0]?.max_seq ?? 0, 'conversation_message.seq_no');

            const seededMsgIdBySrcMsgId = new Map<string, string>();
            for (const srcMsg of contextRows) {
              const seedRequestId = deterministicUuidFromSeed(
                `seed-req:${lockedDispatch.id}:${srcMsg.id}`,
              );
              const existingSeed = await client.query<{ readonly id: string }>(
                `SELECT id
                 FROM opc.conversation_message
                 WHERE company_id = $1
                   AND thread_id = $2
                   AND request_id = $3
                   AND role = $4`,
                [auth.companyId, taskThreadId, seedRequestId, srcMsg.role],
              );
              if (existingSeed.rows[0] !== undefined) {
                seededMsgIdBySrcMsgId.set(srcMsg.id, existingSeed.rows[0].id);
                continue;
              }

              nextSeq += 1;
              const seededMsgId = deterministicUuidFromSeed(
                `seed-msg:${lockedDispatch.id}:${srcMsg.id}`,
              );

              // Project seeded meta strictly through public allowlist
              const rawMeta = isRecord(srcMsg.meta_json) ? srcMsg.meta_json : {};
              const seededMeta: Record<string, unknown> = {
                seededFromThreadId: sourceThread.id,
                seededFromMessageId: srcMsg.id,
              };
              if (Array.isArray(rawMeta['followUpQuestions'])) {
                seededMeta['followUpQuestions'] = rawMeta['followUpQuestions'].filter(
                  (q): q is string => typeof q === 'string',
                );
              }
              if (srcMsg.mode === 'proposal') {
                if (typeof rawMeta['proposalId'] === 'string') {
                  seededMeta['proposalId'] = rawMeta['proposalId'];
                }
                const cleanProp = parsePublicProposalFromUnknown(rawMeta['publicProposal']);
                if (cleanProp !== null) {
                  seededMeta['publicProposal'] = cleanProp;
                }
                if (srcMsg.id === body.sourceMessageId) {
                  seededMeta['dispatchRef'] = lockedDispatch.id;
                }
              }
              if (srcMsg.mode === 'plan_revision' && isRecord(rawMeta['planRevision'])) {
                seededMeta['planRevision'] = rawMeta['planRevision'];
              }
              if (Array.isArray(rawMeta['capabilityBlockers'])) {
                seededMeta['capabilityBlockers'] = rawMeta['capabilityBlockers'];
              }
              if (
                srcMsg.mode === 'task_control' &&
                isRecord(rawMeta['taskControlSuggestion'])
              ) {
                seededMeta['taskControlSuggestion'] = rawMeta['taskControlSuggestion'];
              }
              if (typeof rawMeta['clarificationId'] === 'string') {
                seededMeta['clarificationId'] = rawMeta['clarificationId'];
              }
              if (
                typeof rawMeta['clarificationAnsweredId'] === 'string' ||
                rawMeta['clarificationAnsweredId'] === null
              ) {
                seededMeta['clarificationAnsweredId'] = rawMeta['clarificationAnsweredId'];
              }

              await client.query(
                `INSERT INTO opc.conversation_message (
                   company_id, id, thread_id, seq_no, role, author_principal_id, content,
                   mode, request_id, request_digest, turn_state, meta_json, created_at
                 ) VALUES (
                   $1, $2, $3, $4, $5, $6, $7,
                   $8, $9, NULL, 'COMPLETED', $10::jsonb, $11
                 )
                 ON CONFLICT (company_id, thread_id, request_id, role) WHERE request_id IS NOT NULL
                 DO NOTHING`,
                [
                  auth.companyId,
                  seededMsgId,
                  taskThreadId,
                  nextSeq,
                  srcMsg.role,
                  srcMsg.author_principal_id,
                  srcMsg.content,
                  srcMsg.mode,
                  seedRequestId,
                  canonicalizeJson(seededMeta),
                  srcMsg.created_at,
                ],
              );
              seededMsgIdBySrcMsgId.set(srcMsg.id, seededMsgId);
            }

            // Clone/link every frozen attachment onto (task_id = targetTaskId, thread_id = taskThreadId)
            const frozenIds = parseUuidArrayColumn(lockedDispatch.frozen_attachment_ids);
            if (frozenIds.length > 0) {
              const srcAtts = (
                await client.query<RawMediaAttachmentRow>(
                  `SELECT *
                   FROM opc.media_attachment
                   WHERE company_id = $1 AND id = ANY($2::uuid[])`,
                  [auth.companyId, frozenIds],
                )
              ).rows;
              const srcAttMap = new Map(srcAtts.map((a) => [a.id, a]));

              for (const srcAttId of frozenIds) {
                const srcAtt = srcAttMap.get(srcAttId);
                if (srcAtt === undefined) {
                  throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Frozen attachment missing', {
                    attachmentId: srcAttId,
                  });
                }
                if (!isCanonicalArtifactStorageRef(srcAtt.storage_ref, srcAtt.content_hash)) {
                  throw new OpcError('VALIDATION_ERROR', 'Invalid attachment storage reference', {
                    attachmentId: srcAttId,
                  });
                }

                const clonedAttId = deterministicUuidFromSeed(
                  `clone-att:${lockedDispatch.id}:${srcAtt.id}`,
                );
                const clonedMessageId =
                  srcAtt.message_id !== null
                    ? (seededMsgIdBySrcMsgId.get(srcAtt.message_id) ?? null)
                    : null;
                const clonedMeta = {
                  ...(isRecord(srcAtt.meta_json) ? srcAtt.meta_json : {}),
                  clonedFromAttachmentId: srcAtt.id,
                  dispatchRef: lockedDispatch.id,
                };

                await client.query(
                  `INSERT INTO opc.media_attachment (
                     company_id, id, uploaded_by_principal_id, thread_id, message_id, task_id,
                     step_id, run_id, artifact_id, tool_call_id, direction, original_filename,
                     safe_filename, media_kind, mime_type, byte_length, content_hash, storage_ref, meta_json
                   ) VALUES (
                     $1, $2, $3, $4, $5, $6,
                     NULL, NULL, NULL, NULL, 'input', $7,
                     $8, $9, $10, $11, $12, $13, $14::jsonb
                   )
                   ON CONFLICT (id) DO NOTHING`,
                  [
                    auth.companyId,
                    clonedAttId,
                    srcAtt.uploaded_by_principal_id,
                    taskThreadId,
                    clonedMessageId,
                    targetTaskId,
                    srcAtt.original_filename,
                    srcAtt.safe_filename,
                    srcAtt.media_kind,
                    srcAtt.mime_type,
                    parseSafeIntColumn(srcAtt.byte_length, 'media_attachment.byte_length'),
                    srcAtt.content_hash,
                    srcAtt.storage_ref,
                    canonicalizeJson(clonedMeta),
                  ],
                );
              }
            }

            // Synchronize initial opc.plan_version v1 row idempotently
            const existingPlanV1 = await client.query<{ readonly id: string }>(
              `SELECT id
               FROM opc.plan_version
               WHERE company_id = $1 AND task_id = $2 AND version_num = 1`,
              [auth.companyId, targetTaskId],
            );
            if (existingPlanV1.rows.length === 0) {
              const serviceProposer = (
                await client.query<{ readonly id: string }>(
                  `SELECT id
                   FROM opc.principal
                   WHERE company_id = $1
                     AND active = true
                     AND kind = 'service'
                     AND id <> $2
                   ORDER BY created_at ASC, id ASC
                   LIMIT 1`,
                  [auth.companyId, auth.principalId],
                )
              ).rows[0];
              const stepSnapshotRows = (
                await client.query<{
                  readonly id: string;
                  readonly step_key: string;
                  readonly execution_tier: string;
                  readonly capability_ref: string | null;
                  readonly status: string;
                }>(
                  `SELECT id, step_key, execution_tier, capability_ref, status
                   FROM opc.step
                   WHERE company_id = $1 AND task_id = $2
                   ORDER BY created_at ASC, id ASC`,
                  [auth.companyId, targetTaskId],
                )
              ).rows;
              const stepsJsonSnapshot = stepSnapshotRows.map((s) => ({
                stepId: s.id,
                stepKey: s.step_key,
                executionTier: s.execution_tier,
                capabilityRef: s.capability_ref,
                planVersion: 1,
                status: s.status,
              }));
              const hasDistinctProposer = serviceProposer !== undefined;
              await client.query(
                `INSERT INTO opc.plan_version (
                   company_id, id, task_id, version_num, steps_json, status,
                   proposer_principal_id, validator_principal_id, validation_notes
                 ) VALUES (
                   $1, $2, $3, 1, $4::jsonb, $5, $6, $7, $8
                 )
                 ON CONFLICT (company_id, task_id, version_num) DO NOTHING`,
                [
                  auth.companyId,
                  deterministicUuidFromSeed(`plan-v1:${targetTaskId}`),
                  targetTaskId,
                  canonicalizeJson(stepsJsonSnapshot),
                  hasDistinctProposer ? 'ACTIVE' : 'DRAFT',
                  hasDistinctProposer ? serviceProposer.id : auth.principalId,
                  hasDistinctProposer ? auth.principalId : null,
                  '创始人在用户工作台确认立项初始执行方案 v1',
                ],
              );
            }

            const boundRes = await client.query<RawProposalDispatchRow>(
              `UPDATE opc.proposal_dispatch
               SET phase = 'BOUND',
                   task_thread_id = $3,
                   last_public_error = NULL,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2
               RETURNING *`,
              [auth.companyId, lockedDispatch.id, taskThreadId],
            );
            return boundRes.rows[0]!;
          });
        } catch (err: unknown) {
          const publicErr = sanitizePublicErrorMessage(err);
          await pool
            .query(
              `UPDATE opc.proposal_dispatch
               SET phase = CASE WHEN phase IN ('PREPARED', 'CREATED') THEN 'FAILED' ELSE phase END,
                   last_public_error = $3,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [auth.companyId, dispatchRow.id, publicErr],
            )
            .catch(() => undefined);
          throw err;
        }
      }

      // Stage 3: Verify task status and transition DRAFT -> READY after binding is committed
      const liveTaskRes = await pool.query<{
        readonly id: string;
        readonly status: TaskStatus;
        readonly version: string | number;
      }>(
        'SELECT id, status, version FROM opc.task WHERE company_id = $1 AND id = $2',
        [auth.companyId, targetTaskId],
      );
      const liveTask = liveTaskRes.rows[0];
      if (liveTask === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found after creation');
      }

      let finalTaskStatus: string = liveTask.status;
      let finalTaskVersion = parseSafeIntColumn(liveTask.version, 'task.version');

      if (liveTask.status === 'DRAFT') {
        try {
          const readyKey =
            finalTaskVersion === 1
              ? dispatchRow.ready_idempotency_key
              : `${dispatchRow.ready_idempotency_key}:v${finalTaskVersion}`;
          const transRes = await transitionTask(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            taskId: taskId(targetTaskId),
            targetStatus: 'READY',
            expectedVersion: finalTaskVersion,
            idempotencyKey: readyKey,
            reason: '创始人在用户工作台确认并交办任务',
          });
          finalTaskStatus = transRes.result.status;
          finalTaskVersion = transRes.result.version;
        } catch (err: unknown) {
          if (err instanceof OpcError && err.code === 'CONFLICT_CAS') {
            const recheck = (
              await pool.query<{ readonly status: TaskStatus; readonly version: string | number }>(
                'SELECT status, version FROM opc.task WHERE company_id = $1 AND id = $2',
                [auth.companyId, targetTaskId],
              )
            ).rows[0];
            if (
              recheck !== undefined &&
              recheck.status !== 'DRAFT' &&
              recheck.status !== 'FAILED' &&
              recheck.status !== 'CANCELLED'
            ) {
              finalTaskStatus = recheck.status;
              finalTaskVersion = parseSafeIntColumn(recheck.version, 'task.version');
            } else {
              const publicErr = sanitizePublicErrorMessage(err);
              await pool
                .query(
                  `UPDATE opc.proposal_dispatch
                   SET last_public_error = $3,
                       updated_at = clock_timestamp()
                   WHERE company_id = $1 AND id = $2`,
                  [auth.companyId, dispatchRow.id, publicErr],
                )
                .catch(() => undefined);
              throw err;
            }
          } else {
            const publicErr = sanitizePublicErrorMessage(err);
            await pool
              .query(
                `UPDATE opc.proposal_dispatch
                 SET last_public_error = $3,
                     updated_at = clock_timestamp()
                 WHERE company_id = $1 AND id = $2`,
                [auth.companyId, dispatchRow.id, publicErr],
              )
              .catch(() => undefined);
            throw err;
          }
        }
      } else if (liveTask.status === 'FAILED' || liveTask.status === 'CANCELLED') {
        const err = new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot dispatch proposal because task is already ${liveTask.status}`,
        );
        await pool
          .query(
            `UPDATE opc.proposal_dispatch
             SET last_public_error = $3,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2`,
            [auth.companyId, dispatchRow.id, sanitizePublicErrorMessage(err)],
          )
          .catch(() => undefined);
        throw err;
      }

      const finalDispatchRow = (
        await pool.query<RawProposalDispatchRow>(
          `UPDATE opc.proposal_dispatch
           SET phase = 'DISPATCHED',
               last_public_error = NULL,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2
           RETURNING *`,
          [auth.companyId, dispatchRow.id],
        )
      ).rows[0]!;

      const dispatchView = toPublicDispatchSnapshotView({
        ...finalDispatchRow,
        live_task_status: finalTaskStatus,
        live_task_version: finalTaskVersion,
      });

      return await reply.code(200).send({
        dispatch: dispatchView,
        taskId: targetTaskId,
        taskThreadId: dispatchView.taskThreadId,
        taskStatus: finalTaskStatus,
        taskVersion: finalTaskVersion,
      });
    } finally {
      inFlightDispatches.delete(inFlightKey);
    }
  });

  // 8. POST /api/founder-desk/tasks/:id/replan — Human-only mid-flight DAG replanning
  app.post('/api/founder-desk/tasks/:id/replan', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    if (auth.kind !== 'human') {
      const denyReason = 'Task replanning is restricted to human principals';
      await bus.recordDeniedAudit({
        companyId: auth.companyId,
        principalId: auth.principalId,
        operation: 'RouteOrgRequest',
        targetType: 'task',
        targetId: typeof (request.params as { id?: unknown })?.id === 'string'
          ? (request.params as { id: string }).id
          : null,
        reason: denyReason,
        metadata: { route: 'POST /api/founder-desk/tasks/:id/replan', actorKind: auth.kind },
      });
      throw new OpcError('FORBIDDEN', denyReason);
    }

    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'task id param');
    const body = parseWithZod(REPLAN_TASK_BODY_SCHEMA, request.body, 'replan task body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);
    const targetTaskId = taskId(params.id);

    const stripUndefinedForCanonical = (value: unknown): unknown => {
      if (value === null || typeof value !== 'object') {
        return value;
      }
      if (Array.isArray(value)) {
        return value.map((item) =>
          item === undefined ? null : stripUndefinedForCanonical(item),
        );
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v !== undefined) {
          out[k] = stripUndefinedForCanonical(v);
        }
      }
      return out;
    };
    const normalizeStepKeysForDigest = (keys: readonly string[] | undefined): readonly string[] =>
      keys !== undefined ? keys.map((k) => k.trim()).filter((k) => k.length > 0) : [];

    const replanRequestDigest = createHash('sha256')
      .update(
        canonicalizeJson({
          taskId: targetTaskId,
          expectedVersion: body.expectedVersion,
          expectedPlanVersion: body.expectedPlanVersion,
          revisionId: body.revisionId ?? null,
          changeSummary: body.changeSummary,
          newGoal: body.newGoal ?? null,
          hasNewAcceptanceCriteria: body.newAcceptanceCriteria !== undefined,
          newAcceptanceCriteria: body.newAcceptanceCriteria ?? null,
          reuseStepKeys: normalizeStepKeysForDigest(body.reuseStepKeys),
          cancelStepKeys: normalizeStepKeysForDigest(body.cancelStepKeys),
          supersedeStepKeys: normalizeStepKeysForDigest(body.supersedeStepKeys),
          updateSteps: [],
          addSteps: (body.addSteps ?? []).map((step) => ({
            ...(stripUndefinedForCanonical(step) as Record<string, unknown>),
            hasDependsOnStepKeys: step.dependsOnStepKeys !== undefined,
            hasDependsOnStepIndexes: step.dependsOnStepIndexes !== undefined,
          })),
          invalidateAllPendingApprovals: body.invalidateAllPendingApprovals === true,
        }),
        'utf8',
      )
      .digest('hex');

    const normalizeRevisionStringList = (raw: unknown): string[] =>
      Array.isArray(raw)
        ? raw
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter((item) => item.length > 0)
        : [];
    const normalizeRevisionIntList = (raw: unknown): number[] =>
      Array.isArray(raw)
        ? raw.filter((item): item is number => typeof item === 'number' && Number.isInteger(item))
        : [];
    const intArraysEqual = (a: readonly number[], b: readonly number[]): boolean =>
      a.length === b.length && a.every((v, idx) => v === b[idx]);
    const hasOwnArray = (obj: Record<string, unknown>, key: string): boolean =>
      Object.hasOwn(obj, key) && Array.isArray(obj[key]);

    type ReplanAddStepInput = z.infer<typeof REPLAN_ADD_STEP_SCHEMA>;
    interface CanonicalPlanRevision {
      readonly expectedVersion: number;
      readonly expectedPlanVersion: number;
      readonly changeSummary: string;
      readonly newGoal: string | null;
      readonly newAcceptanceCriteria: readonly string[] | undefined;
      readonly reuseStepKeys: readonly string[];
      readonly cancelStepKeys: readonly string[];
      readonly supersedeStepKeys: readonly string[];
      readonly invalidateAllPendingApprovals: boolean;
      readonly addSteps: readonly ReplanAddStepInput[];
    }

    type ReplanPrepOutput =
      | {
          readonly kind: 'replay_via_bus';
          readonly proposerPrincipalId: PrincipalId;
          readonly canonicalRevision: CanonicalPlanRevision;
          readonly finalReuseKeys: readonly string[];
          readonly finalCancelKeys: readonly string[];
          readonly finalSupersedeKeys: readonly string[];
          readonly compiledAddSteps: readonly CreateTaskStepInput[];
          readonly extraT0ToolValidators: ReadonlyMap<string, T0ToolArgValidator>;
        }
      | {
          readonly kind: 'execute';
          readonly proposerPrincipalId: PrincipalId;
          readonly canonicalRevision: CanonicalPlanRevision;
          readonly taskAcceptanceCriteria: readonly string[];
          readonly existingSteps: readonly {
            readonly id: string;
            readonly stepKey: string;
            readonly status: string;
            readonly planVersion: number;
            readonly inActivePlan: boolean;
            readonly capabilityRef: string | null;
          }[];
          readonly existingDepKeysByStepKey: ReadonlyMap<string, readonly string[]>;
          readonly textAttachmentIds: readonly string[];
          readonly liveTools: readonly LiveToolCatalogEntry[];
          readonly liveToolNames: ReadonlySet<string>;
          readonly serviceContractCaps: ReadonlySet<string>;
          readonly blockedCapabilities: ReadonlySet<string>;
          readonly activeRoleRefs: ReadonlySet<string>;
          readonly hrAgents: readonly LiveHrAgentCatalogEntry[];
        };

    await bus.execute<{ readonly ok: true }>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'AuthorizeTaskReplanGrants', taskId: targetTaskId },
      resolveAuthContext: async (tx) => ({
        resource: { companyId: tx.companyId },
      }),
      handler: async (tx) => {
        if (tx.actor.kind !== 'human') {
          throw new OpcError('FORBIDDEN', 'Task replanning requires a human principal');
        }
        const grants = await checkPrincipalFounderDeskGrants(
          tx.client,
          tx.companyId,
          auth.principalId,
        );
        const hasTransition = hasActiveGrant(tx.actor.grants, 'task.transition', tx.nowMs);
        const hasRoute = hasActiveGrant(tx.actor.grants, 'org.request.route', tx.nowMs);
        if (!grants.hasViewQuery || !hasTransition || !hasRoute) {
          throw new OpcError(
            'FORBIDDEN',
            'Task replanning requires active view.query, task.transition, and org.request.route grants',
          );
        }

        const taskExists = (
          await tx.client.query<{ readonly id: string }>(
            'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2',
            [tx.companyId, targetTaskId],
          )
        ).rows[0];
        if (taskExists === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
        }

        return {
          result: { ok: true },
          targetType: 'task',
          targetId: targetTaskId,
          auditSummary: `Authorized Founder Desk replan grants for task ${targetTaskId}`,
        };
      },
    });

    const gatewayTools = await listRawGatewayTools(mcpGateway, auth.companyId, {
      pool,
      artifactStore,
      sandboxRunner,
    });

    const prep = await bus.execute<ReplanPrepOutput>({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: { view: 'AuthorizeTaskReplan', taskId: targetTaskId },
      resolveAuthContext: async (tx) => ({
        resource: { companyId: tx.companyId },
      }),
      handler: async (tx) => {
        if (tx.actor.kind !== 'human') {
          throw new OpcError('FORBIDDEN', 'Task replanning requires a human principal');
        }
        const grants = await checkPrincipalFounderDeskGrants(
          tx.client,
          tx.companyId,
          auth.principalId,
        );
        const hasTransition = hasActiveGrant(tx.actor.grants, 'task.transition', tx.nowMs);
        const hasRoute = hasActiveGrant(tx.actor.grants, 'org.request.route', tx.nowMs);
        if (!grants.hasViewQuery || !hasTransition || !hasRoute) {
          throw new OpcError(
            'FORBIDDEN',
            'Task replanning requires active view.query, task.transition, and org.request.route grants',
          );
        }

        const taskRow = (
          await tx.client.query<{
            readonly id: string;
            readonly acceptance_criteria: unknown;
            readonly metadata_json: unknown;
          }>(
            `SELECT id, acceptance_criteria, metadata_json
             FROM opc.task
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, targetTaskId],
          )
        ).rows[0];
        if (taskRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
        }

        if (body.revisionId === undefined) {
          throw new OpcError(
            'SEPARATION_OF_DUTIES_VIOLATION',
            'Task replanning requires a persisted coordinator plan revisionId with an authenticated distinct proposer',
            { taskId: targetTaskId },
          );
        }

        // Check persisted RouteOrgRequest receipt upfront so replay reconstructs deterministic
        // CommandBus inputs and verifies request_hash atomically inside CommandBus.execute.
        const receiptRow = (
          await tx.client.query<{
            readonly id: string;
            readonly status: string;
            readonly result_json: unknown;
            readonly error_code: string | null;
          }>(
            `SELECT id, status, result_json, error_code
             FROM opc.command_receipt
             WHERE company_id = $1
               AND principal_id = $2
               AND operation = 'RouteOrgRequest'
               AND idempotency_key = $3`,
            [tx.companyId, auth.principalId, idempotencyKey],
          )
        ).rows[0];
        if (receiptRow !== undefined && receiptRow.status === 'FAILED') {
          throw new OpcError(
            (receiptRow.error_code as OpcErrorCode | null) ?? 'VALIDATION_ERROR',
            `Command RouteOrgRequest previously failed for idempotency key "${idempotencyKey}"`,
            { taskId: targetTaskId, idempotencyKey },
          );
        }

        // Exact revision provenance enforcement (mandatory revisionId):
        // verify targetTaskId, baseTaskVersion, basePlanVersion, full operation equivalence,
        // and non-null distinct proposerPrincipalId directly from persisted meta_json->'planRevision'.
        const revRow = (
          await tx.client.query<{
            readonly author_principal_id: string | null;
            readonly plan_revision: unknown;
          }>(
            `SELECT cm.author_principal_id, cm.meta_json->'planRevision' AS plan_revision
             FROM opc.conversation_message cm
             JOIN opc.conversation_thread ct
               ON ct.company_id = cm.company_id
              AND ct.id = cm.thread_id
             WHERE cm.company_id = $1
               AND cm.role = 'assistant'
               AND cm.mode = 'plan_revision'
               AND cm.meta_json->'planRevision'->>'revisionId' = $2
               AND (
                 (ct.kind = 'task' AND ct.task_id = $3)
                 OR (
                   ct.kind = 'inbox'
                   AND ct.created_by_principal_id = $4
                   AND cm.meta_json->'planRevision'->>'targetTaskId' = $3::text
                 )
               )
             ORDER BY cm.created_at DESC
             LIMIT 1`,
            [tx.companyId, body.revisionId, targetTaskId, auth.principalId],
          )
        ).rows[0];
        if (revRow === undefined || !isRecord(revRow.plan_revision)) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Referenced plan revision was not found for this task',
            { revisionId: body.revisionId, taskId: targetTaskId },
          );
        }

        const storedRev = revRow.plan_revision;
        if (
          storedRev['revisionId'] !== body.revisionId ||
          storedRev['targetTaskId'] !== targetTaskId
        ) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Referenced plan revision does not belong to target task',
            { revisionId: body.revisionId, taskId: targetTaskId },
          );
        }

        const storedBaseTaskVer =
          typeof storedRev['baseTaskVersion'] === 'number' &&
          Number.isSafeInteger(storedRev['baseTaskVersion']) &&
          storedRev['baseTaskVersion'] > 0
            ? storedRev['baseTaskVersion']
            : null;
        const storedBasePlanVer =
          typeof storedRev['basePlanVersion'] === 'number' &&
          Number.isSafeInteger(storedRev['basePlanVersion']) &&
          storedRev['basePlanVersion'] > 0
            ? storedRev['basePlanVersion']
            : null;
        if (
          storedBaseTaskVer === null ||
          storedBasePlanVer === null ||
          body.expectedVersion !== storedBaseTaskVer ||
          body.expectedPlanVersion !== storedBasePlanVer
        ) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Submitted expectedVersion or expectedPlanVersion does not match persisted plan revision',
            {
              revisionId: body.revisionId,
              expectedVersion: body.expectedVersion,
              baseTaskVersion: storedBaseTaskVer,
              expectedPlanVersion: body.expectedPlanVersion,
              basePlanVersion: storedBasePlanVer,
            },
          );
        }

        const storedSummary =
          typeof storedRev['summary'] === 'string' ? storedRev['summary'].trim() : '';
        const storedNewGoal =
          typeof storedRev['newGoal'] === 'string' && storedRev['newGoal'].trim().length > 0
            ? storedRev['newGoal'].trim()
            : null;
        const submittedNewGoal =
          typeof body.newGoal === 'string' && body.newGoal.trim().length > 0
            ? body.newGoal.trim()
            : null;

        const storedNewAcRaw = storedRev['newAcceptanceCriteria'];
        const storedNewAcInvalid =
          Object.hasOwn(storedRev, 'newAcceptanceCriteria') &&
          storedNewAcRaw !== undefined &&
          storedNewAcRaw !== null &&
          !Array.isArray(storedNewAcRaw);
        const storedHasNewAcceptanceCriteria = hasOwnArray(storedRev, 'newAcceptanceCriteria');
        const submittedHasNewAcceptanceCriteria = body.newAcceptanceCriteria !== undefined;

        const storedAddStepsRaw = Array.isArray(storedRev['addSteps'])
          ? storedRev['addSteps']
          : [];
        const submittedAddSteps = body.addSteps ?? [];

        const resolveStepEffectiveTierForProvenance = (
          step: Record<string, unknown>,
        ): ExecutionTier => {
          const explicitTier = step['executionTier'];
          if (
            explicitTier === 'T0' ||
            explicitTier === 'T1' ||
            explicitTier === 'T2' ||
            explicitTier === 'T3'
          ) {
            return explicitTier;
          }
          const labelMapped = resolveDeterministicCapabilityFromLabel(
            typeof step['capabilityLabel'] === 'string' ? step['capabilityLabel'] : null,
          );
          const rawCap =
            typeof step['capabilityRef'] === 'string' && step['capabilityRef'].trim().length > 0
              ? step['capabilityRef'].trim()
              : labelMapped;
          const execMode = step['executionMode'];
          const stepKind = step['stepKind'];
          if (
            execMode === 'deterministic_tool' ||
            stepKind === 'analysis_t0' ||
            (execMode !== 'agent' &&
              (rawCap === 'text.analyze_sources' ||
                rawCap === 'text.dedupe_lines' ||
                rawCap === 'materials.list_and_read'))
          ) {
            return 'T0';
          }
          const intensity = step['intensity'];
          return intensity === 'light' ? 'T1' : intensity === 'deep' ? 'T3' : 'T2';
        };

        const addStepsMatch = (): boolean => {
          if (!Array.isArray(storedRev['addSteps'])) {
            return false;
          }
          if (submittedAddSteps.length !== storedAddStepsRaw.length) {
            return false;
          }
          for (let i = 0; i < submittedAddSteps.length; i += 1) {
            const sub = submittedAddSteps[i]!;
            const persisted = storedAddStepsRaw[i];
            if (!isRecord(persisted)) {
              return false;
            }
            const subTitle = sub.title.trim();
            const persistedTitle =
              typeof persisted['title'] === 'string' ? persisted['title'].trim() : '';
            if (subTitle !== persistedTitle) {
              return false;
            }
            const subIntensity = sub.intensity ?? 'standard';
            const persistedIntensity =
              typeof persisted['intensity'] === 'string' ? persisted['intensity'] : 'standard';
            if (subIntensity !== persistedIntensity) {
              return false;
            }
            const subStepKey =
              typeof sub.stepKey === 'string' && sub.stepKey.trim().length > 0
                ? sub.stepKey.trim()
                : null;
            const persistedStepKey =
              typeof persisted['stepKey'] === 'string' && persisted['stepKey'].trim().length > 0
                ? persisted['stepKey'].trim()
                : null;
            if (subStepKey !== persistedStepKey) {
              return false;
            }
            if (
              sub.executionMode !== undefined &&
              typeof persisted['executionMode'] === 'string' &&
              sub.executionMode !== persisted['executionMode']
            ) {
              return false;
            }
            const subKind = sub.stepKind ?? null;
            const persistedKind =
              typeof persisted['stepKind'] === 'string' ? persisted['stepKind'] : null;
            if (subKind !== persistedKind) {
              return false;
            }
            if (
              resolveStepEffectiveTierForProvenance(sub as unknown as Record<string, unknown>) !==
              resolveStepEffectiveTierForProvenance(persisted)
            ) {
              return false;
            }
            const subCap =
              typeof sub.capabilityRef === 'string' && sub.capabilityRef.trim().length > 0
                ? sub.capabilityRef.trim()
                : null;
            const persistedCap =
              typeof persisted['capabilityRef'] === 'string' &&
              persisted['capabilityRef'].trim().length > 0
                ? persisted['capabilityRef'].trim()
                : null;
            if (subCap !== persistedCap) {
              return false;
            }
            const subCapLabel =
              typeof sub.capabilityLabel === 'string' && sub.capabilityLabel.trim().length > 0
                ? sub.capabilityLabel.trim()
                : null;
            const persistedCapLabel =
              typeof persisted['capabilityLabel'] === 'string' &&
              persisted['capabilityLabel'].trim().length > 0
                ? persisted['capabilityLabel'].trim()
                : null;
            if (subCapLabel !== persistedCapLabel) {
              return false;
            }
            const subRole =
              typeof sub.requiredRoleRef === 'string' && sub.requiredRoleRef.trim().length > 0
                ? sub.requiredRoleRef.trim()
                : null;
            const persistedRole =
              typeof persisted['requiredRoleRef'] === 'string' &&
              persisted['requiredRoleRef'].trim().length > 0
                ? persisted['requiredRoleRef'].trim()
                : null;
            if (subRole !== persistedRole) {
              return false;
            }
            const storedDepKeysInvalid =
              Object.hasOwn(persisted, 'dependsOnStepKeys') &&
              persisted['dependsOnStepKeys'] !== undefined &&
              persisted['dependsOnStepKeys'] !== null &&
              !Array.isArray(persisted['dependsOnStepKeys']);
            const storedDepIdxsInvalid =
              Object.hasOwn(persisted, 'dependsOnStepIndexes') &&
              persisted['dependsOnStepIndexes'] !== undefined &&
              persisted['dependsOnStepIndexes'] !== null &&
              !Array.isArray(persisted['dependsOnStepIndexes']);
            if (storedDepKeysInvalid || storedDepIdxsInvalid) {
              return false;
            }
            const storedHasDepKeys = hasOwnArray(persisted, 'dependsOnStepKeys');
            const subHasDepKeys = sub.dependsOnStepKeys !== undefined;
            const storedHasDepIdxs = hasOwnArray(persisted, 'dependsOnStepIndexes');
            const subHasDepIdxs = sub.dependsOnStepIndexes !== undefined;
            if (storedHasDepKeys !== subHasDepKeys || storedHasDepIdxs !== subHasDepIdxs) {
              return false;
            }
            if (
              !stringArraysEqual(
                normalizeRevisionStringList(sub.requiredCapabilities),
                normalizeRevisionStringList(persisted['requiredCapabilities']),
              ) ||
              !stringArraysEqual(
                normalizeRevisionStringList(sub.dimensions),
                normalizeRevisionStringList(persisted['dimensions']),
              ) ||
              !stringArraysEqual(
                normalizeRevisionStringList(sub.acceptanceCriteria),
                normalizeRevisionStringList(persisted['acceptanceCriteria']),
              ) ||
              (storedHasDepIdxs &&
                !intArraysEqual(
                  normalizeRevisionIntList(sub.dependsOnStepIndexes),
                  normalizeRevisionIntList(persisted['dependsOnStepIndexes']),
                )) ||
              (storedHasDepKeys &&
                !stringArraysEqual(
                  normalizeRevisionStringList(sub.dependsOnStepKeys),
                  normalizeRevisionStringList(persisted['dependsOnStepKeys']),
                ))
            ) {
              return false;
            }
            if (persisted['input'] !== undefined) {
              if (
                canonicalizeJson(stripUndefinedForCanonical(sub.input ?? null)) !==
                canonicalizeJson(stripUndefinedForCanonical(persisted['input']))
              ) {
                return false;
              }
            } else if (sub.input !== undefined) {
              return false;
            }
          }
          return true;
        };

        const operationsMatch =
          !storedNewAcInvalid &&
          body.changeSummary.trim() === storedSummary &&
          submittedNewGoal === storedNewGoal &&
          storedHasNewAcceptanceCriteria === submittedHasNewAcceptanceCriteria &&
          (!storedHasNewAcceptanceCriteria ||
            stringArraysEqual(
              normalizeRevisionStringList(body.newAcceptanceCriteria),
              normalizeRevisionStringList(storedNewAcRaw),
            )) &&
          stringArraysEqual(
            normalizeRevisionStringList(body.reuseStepKeys),
            normalizeRevisionStringList(storedRev['reuseStepKeys']),
          ) &&
          stringArraysEqual(
            normalizeRevisionStringList(body.cancelStepKeys),
            normalizeRevisionStringList(storedRev['cancelStepKeys']),
          ) &&
          stringArraysEqual(
            normalizeRevisionStringList(body.supersedeStepKeys),
            normalizeRevisionStringList(storedRev['supersedeStepKeys']),
          ) &&
          (body.invalidateAllPendingApprovals === true) ===
            (storedRev['willInvalidateApprovals'] === true) &&
          addStepsMatch();

        if (!operationsMatch) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Submitted replan payload does not match persisted plan revision',
            { revisionId: body.revisionId, taskId: targetTaskId },
          );
        }

        const rawProposerId = storedRev['proposerPrincipalId'];
        if (typeof rawProposerId !== 'string' || !UUID_REGEX.test(rawProposerId)) {
          throw new OpcError(
            'SEPARATION_OF_DUTIES_VIOLATION',
            'Persisted plan revision is missing an authenticated proposerPrincipalId',
            { revisionId: body.revisionId, taskId: targetTaskId },
          );
        }
        const expectedCoordinatorId =
          coordinatorPrincipalId ?? deriveDefaultCoordinatorPrincipalId(tx.companyId);
        if (
          revRow.author_principal_id === null ||
          revRow.author_principal_id !== rawProposerId ||
          revRow.author_principal_id !== expectedCoordinatorId ||
          revRow.author_principal_id === auth.principalId
        ) {
          throw new OpcError(
            'SEPARATION_OF_DUTIES_VIOLATION',
            'Plan revision must be authored and proposed by a distinct authenticated coordinator service principal',
            {
              revisionId: body.revisionId,
              authorPrincipalId: revRow.author_principal_id,
              proposerPrincipalId: rawProposerId,
            },
          );
        }
        const verifiedProposer = (
          await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.principal
             WHERE company_id = $1
               AND id = $2
               AND active = true
               AND kind = 'service'
             LIMIT 1`,
            [tx.companyId, expectedCoordinatorId],
          )
        ).rows[0];
        if (verifiedProposer === undefined) {
          throw new OpcError(
            'SEPARATION_OF_DUTIES_VIOLATION',
            'Plan revision author principal is not an active authenticated Founder Desk coordinator service principal',
            {
              revisionId: body.revisionId,
              authorPrincipalId: revRow.author_principal_id,
            },
          );
        }
        const revisionProposerId = principalId(revRow.author_principal_id);

        const parseCanonicalAddStep = (persisted: Record<string, unknown>): ReplanAddStepInput => {
          const title = typeof persisted['title'] === 'string' ? persisted['title'].trim() : '';
          const intensity =
            persisted['intensity'] === 'light' ||
            persisted['intensity'] === 'standard' ||
            persisted['intensity'] === 'deep'
              ? persisted['intensity']
              : undefined;
          const stepKey =
            typeof persisted['stepKey'] === 'string' && persisted['stepKey'].trim().length > 0
              ? persisted['stepKey'].trim()
              : undefined;
          const executionTier =
            persisted['executionTier'] === 'T0' ||
            persisted['executionTier'] === 'T1' ||
            persisted['executionTier'] === 'T2' ||
            persisted['executionTier'] === 'T3'
              ? persisted['executionTier']
              : undefined;
          const executionMode =
            persisted['executionMode'] === 'deterministic_tool' ||
            persisted['executionMode'] === 'agent'
              ? persisted['executionMode']
              : undefined;
          const stepKind =
            persisted['stepKind'] === 'analysis_t0' || persisted['stepKind'] === 'llm'
              ? persisted['stepKind']
              : undefined;
          const capabilityRef =
            persisted['capabilityRef'] === null
              ? null
              : typeof persisted['capabilityRef'] === 'string' &&
                  persisted['capabilityRef'].trim().length > 0
                ? persisted['capabilityRef'].trim()
                : undefined;
          const capabilityLabel =
            persisted['capabilityLabel'] === null
              ? null
              : typeof persisted['capabilityLabel'] === 'string' &&
                  persisted['capabilityLabel'].trim().length > 0
                ? persisted['capabilityLabel'].trim()
                : undefined;
          const requiredRoleRef =
            persisted['requiredRoleRef'] === null
              ? null
              : typeof persisted['requiredRoleRef'] === 'string' &&
                  persisted['requiredRoleRef'].trim().length > 0
                ? persisted['requiredRoleRef'].trim()
                : undefined;
          const requiredCapabilities = hasOwnArray(persisted, 'requiredCapabilities')
            ? normalizeRevisionStringList(persisted['requiredCapabilities'])
            : undefined;
          const dimensions = hasOwnArray(persisted, 'dimensions')
            ? normalizeRevisionStringList(persisted['dimensions'])
            : undefined;
          const acceptanceCriteria = hasOwnArray(persisted, 'acceptanceCriteria')
            ? normalizeRevisionStringList(persisted['acceptanceCriteria'])
            : undefined;
          const dependsOnStepIndexes = hasOwnArray(persisted, 'dependsOnStepIndexes')
            ? normalizeRevisionIntList(persisted['dependsOnStepIndexes'])
            : undefined;
          const dependsOnStepKeys = hasOwnArray(persisted, 'dependsOnStepKeys')
            ? normalizeRevisionStringList(persisted['dependsOnStepKeys'])
            : undefined;
          const input = isRecord(persisted['input']) ? persisted['input'] : undefined;

          return {
            title,
            ...(intensity !== undefined ? { intensity } : {}),
            ...(stepKey !== undefined ? { stepKey } : {}),
            ...(executionTier !== undefined ? { executionTier } : {}),
            ...(executionMode !== undefined ? { executionMode } : {}),
            ...(stepKind !== undefined ? { stepKind } : {}),
            ...(capabilityRef !== undefined ? { capabilityRef } : {}),
            ...(capabilityLabel !== undefined ? { capabilityLabel } : {}),
            ...(requiredRoleRef !== undefined ? { requiredRoleRef } : {}),
            ...(requiredCapabilities !== undefined ? { requiredCapabilities } : {}),
            ...(dimensions !== undefined ? { dimensions } : {}),
            ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
            ...(dependsOnStepIndexes !== undefined ? { dependsOnStepIndexes } : {}),
            ...(dependsOnStepKeys !== undefined ? { dependsOnStepKeys } : {}),
            ...(input !== undefined ? { input } : {}),
          };
        };

        const canonicalRevision: CanonicalPlanRevision = {
          expectedVersion: storedBaseTaskVer,
          expectedPlanVersion: storedBasePlanVer,
          changeSummary: storedSummary,
          newGoal: storedNewGoal,
          newAcceptanceCriteria: storedHasNewAcceptanceCriteria
            ? normalizeRevisionStringList(storedNewAcRaw)
            : undefined,
          reuseStepKeys: normalizeRevisionStringList(storedRev['reuseStepKeys']),
          cancelStepKeys: normalizeRevisionStringList(storedRev['cancelStepKeys']),
          supersedeStepKeys: normalizeRevisionStringList(storedRev['supersedeStepKeys']),
          invalidateAllPendingApprovals: storedRev['willInvalidateApprovals'] === true,
          addSteps: storedAddStepsRaw.map((step) =>
            parseCanonicalAddStep(step as Record<string, unknown>),
          ),
        };

        if (receiptRow !== undefined) {
          const rawResult = isRecord(receiptRow.result_json) ? receiptRow.result_json : null;
          const rTaskId =
            rawResult !== null && typeof rawResult['taskId'] === 'string'
              ? rawResult['taskId']
              : null;
          const rPrevPlanVer =
            rawResult !== null && typeof rawResult['previousPlanVersion'] === 'number'
              ? rawResult['previousPlanVersion']
              : null;
          const rPlanVer =
            rawResult !== null && typeof rawResult['planVersion'] === 'number'
              ? rawResult['planVersion']
              : null;
          const rPlanVerRecordId =
            rawResult !== null && typeof rawResult['planVersionRecordId'] === 'string'
              ? rawResult['planVersionRecordId']
              : null;
          const rChangeSummary =
            rawResult !== null && typeof rawResult['changeSummary'] === 'string'
              ? rawResult['changeSummary']
              : null;
          const rCancelledKeys =
            rawResult !== null ? normalizeRevisionStringList(rawResult['cancelledStepKeys']) : [];
          const rSupersededKeys =
            rawResult !== null ? normalizeRevisionStringList(rawResult['supersededStepKeys']) : [];
          const rAddedKeys =
            rawResult !== null ? normalizeRevisionStringList(rawResult['addedStepKeys']) : [];
          const rSteps =
            rawResult !== null && Array.isArray(rawResult['steps'])
              ? (rawResult['steps'] as readonly TaskStepView[])
              : null;

          const canonicalAddSteps = canonicalRevision.addSteps;
          if (
            rawResult === null ||
            rTaskId !== targetTaskId ||
            rPrevPlanVer !== canonicalRevision.expectedPlanVersion ||
            rPlanVer === null ||
            rPlanVerRecordId === null ||
            !UUID_REGEX.test(rPlanVerRecordId) ||
            rChangeSummary !== canonicalRevision.changeSummary ||
            rAddedKeys.length !== canonicalAddSteps.length ||
            rSteps === null
          ) {
            throw new OpcError(
              'IDEMPOTENCY_CONFLICT',
              `Idempotency key "${idempotencyKey}" already used with different replan parameters`,
              { taskId: targetTaskId, idempotencyKey },
            );
          }

          const rCancelledSet = new Set(rCancelledKeys);
          const rSupersededSet = new Set(rSupersededKeys);
          const cancelSet = new Set<string>();
          const supersedeSet = new Set<string>();
          for (const k of [
            ...canonicalRevision.cancelStepKeys,
            ...canonicalRevision.supersedeStepKeys,
          ]) {
            if (rCancelledSet.has(k)) {
              cancelSet.add(k);
            } else if (rSupersededSet.has(k)) {
              supersedeSet.add(k);
            } else {
              throw new OpcError(
                'IDEMPOTENCY_CONFLICT',
                `Idempotency key "${idempotencyKey}" already used with different replan parameters`,
                { taskId: targetTaskId, idempotencyKey },
              );
            }
          }
          if (
            cancelSet.size !== rCancelledSet.size ||
            supersedeSet.size !== rSupersededSet.size
          ) {
            throw new OpcError(
              'IDEMPOTENCY_CONFLICT',
              `Idempotency key "${idempotencyKey}" already used with different replan parameters`,
              { taskId: targetTaskId, idempotencyKey },
            );
          }

          const finalCancelKeys = [...cancelSet];
          const finalSupersedeKeys = [...supersedeSet];
          const finalReuseKeys = [...new Set(canonicalRevision.reuseStepKeys)].filter(
            (k) => !cancelSet.has(k) && !supersedeSet.has(k),
          );

          const pvRow = (
            await tx.client.query<{ readonly proposer_principal_id: string | null }>(
              `SELECT proposer_principal_id
               FROM opc.plan_version
               WHERE company_id = $1 AND id = $2
               LIMIT 1`,
              [tx.companyId, rPlanVerRecordId],
            )
          ).rows[0];
          const committedProposerRaw = pvRow?.proposer_principal_id ?? null;
          if (
            committedProposerRaw === null ||
            !UUID_REGEX.test(committedProposerRaw) ||
            committedProposerRaw !== revisionProposerId
          ) {
            throw new OpcError(
              'IDEMPOTENCY_CONFLICT',
              `Idempotency key "${idempotencyKey}" already used with different replan parameters`,
              { taskId: targetTaskId, idempotencyKey },
            );
          }

          const rStepByKey = new Map(rSteps.map((s) => [s.stepKey, s]));
          const rStepKeyById = new Map(rSteps.map((s) => [s.stepId, s.stepKey]));
          const compiledAddSteps: CreateTaskStepInput[] = rAddedKeys.map((addedKey, idx) => {
            const rStep = rStepByKey.get(addedKey);
            if (rStep === undefined) {
              throw new OpcError(
                'IDEMPOTENCY_CONFLICT',
                `Idempotency key "${idempotencyKey}" already used with different replan parameters`,
                { taskId: targetTaskId, idempotencyKey },
              );
            }
            const rawSub = canonicalAddSteps[idx]!;
            let resolvedDeps: string[];
            if (
              rawSub.dependsOnStepKeys !== undefined ||
              rawSub.dependsOnStepIndexes !== undefined
            ) {
              const depSet = new Set<string>();
              resolvedDeps = [];
              for (const dk of rawSub.dependsOnStepKeys ?? []) {
                if (!depSet.has(dk)) {
                  depSet.add(dk);
                  resolvedDeps.push(dk);
                }
              }
              for (const depIdx of rawSub.dependsOnStepIndexes ?? []) {
                const targetKey = rAddedKeys[depIdx];
                if (targetKey === undefined) {
                  throw new OpcError(
                    'IDEMPOTENCY_CONFLICT',
                    `Idempotency key "${idempotencyKey}" already used with different replan parameters`,
                    { taskId: targetTaskId, idempotencyKey },
                  );
                }
                if (!depSet.has(targetKey)) {
                  depSet.add(targetKey);
                  resolvedDeps.push(targetKey);
                }
              }
            } else {
              const depIdSet = new Set(rStep.dependsOnStepIds);
              resolvedDeps = rSteps
                .filter((s) => depIdSet.has(s.stepId))
                .map((s) => s.stepKey);
            }
            // Validate explicit dependsOnStepKeys/Indexes match committed step dependencies
            const expectedDepSet = new Set(
              rStep.dependsOnStepIds
                .map((depId) => rStepKeyById.get(depId))
                .filter((k): k is string => k !== undefined),
            );
            if (
              resolvedDeps.length !== expectedDepSet.size ||
              resolvedDeps.some((k) => !expectedDepSet.has(k))
            ) {
              throw new OpcError(
                'IDEMPOTENCY_CONFLICT',
                `Idempotency key "${idempotencyKey}" already used with different replan parameters`,
                { taskId: targetTaskId, idempotencyKey },
              );
            }

            return {
              stepId: stepId(rStep.stepId),
              stepKey: rStep.stepKey,
              title: rStep.title,
              executionTier: rStep.executionTier,
              ...(rStep.capabilityRef !== null ? { capabilityRef: rStep.capabilityRef } : {}),
              input: rStep.input,
              maxRetries: rStep.maxRetries,
              assignedPrincipalId: rStep.assignedPrincipalId,
              envelopeId: rStep.envelopeId,
              ...(rStep.fallbackPolicy !== undefined
                ? { fallbackPolicy: rStep.fallbackPolicy }
                : {}),
              ...(rStep.requiredCapabilities !== undefined &&
              rStep.requiredCapabilities.length > 0
                ? { requiredCapabilities: [...rStep.requiredCapabilities] }
                : {}),
              ...(rStep.requiredRoleRef !== undefined && rStep.requiredRoleRef !== null
                ? { requiredRoleRef: rStep.requiredRoleRef }
                : {}),
              ...(rStep.acceptanceCriteria !== undefined &&
              rStep.acceptanceCriteria.length > 0
                ? { acceptanceCriteria: [...rStep.acceptanceCriteria] }
                : {}),
              ...(resolvedDeps.length > 0 ? { dependsOnStepKeys: resolvedDeps } : {}),
            };
          });

          const extraT0ToolValidators = buildLiveT0ToolValidatorRegistry(gatewayTools);

          return {
            result: {
              kind: 'replay_via_bus',
              proposerPrincipalId: principalId(committedProposerRaw),
              canonicalRevision,
              finalReuseKeys,
              finalCancelKeys,
              finalSupersedeKeys,
              compiledAddSteps,
              extraT0ToolValidators,
            },
            targetType: 'task',
            targetId: targetTaskId,
            auditSummary: `Prepared atomic receipt replay for Founder Desk replan of task ${targetTaskId}`,
          };
        }

        const stepRows = (
          await tx.client.query<{
            readonly id: string;
            readonly step_key: string;
            readonly status: string;
            readonly plan_version: number | string;
            readonly in_active_plan: boolean;
            readonly capability_ref: string | null;
          }>(
            `SELECT id, step_key, status, plan_version, in_active_plan, capability_ref
             FROM opc.step
             WHERE company_id = $1 AND task_id = $2
             ORDER BY created_at ASC, id ASC`,
            [tx.companyId, targetTaskId],
          )
        ).rows;

        const depRows = (
          await tx.client.query<{ readonly step_id: string; readonly depends_on_step_id: string }>(
            `SELECT step_id, depends_on_step_id
             FROM opc.step_dependency
             WHERE company_id = $1 AND task_id = $2`,
            [tx.companyId, targetTaskId],
          )
        ).rows;
        const keyById = new Map(stepRows.map((s) => [s.id, s.step_key]));
        const depMap = new Map<string, string[]>();
        for (const d of depRows) {
          const childKey = keyById.get(d.step_id);
          const parentKey = keyById.get(d.depends_on_step_id);
          if (childKey !== undefined && parentKey !== undefined) {
            const list = depMap.get(childKey) ?? [];
            list.push(parentKey);
            depMap.set(childKey, list);
          }
        }

        const parentTaskIdMeta =
          isRecord(taskRow.metadata_json) &&
          typeof taskRow.metadata_json['parentTaskId'] === 'string' &&
          UUID_REGEX.test(taskRow.metadata_json['parentTaskId'])
            ? taskRow.metadata_json['parentTaskId']
            : null;
        const attTaskScopeIds =
          parentTaskIdMeta !== null ? [targetTaskId, parentTaskIdMeta] : [targetTaskId];

        const attRows = (
          await tx.client.query<{
            readonly id: string;
            readonly original_filename: string;
            readonly media_kind: MediaKind;
            readonly mime_type: string;
          }>(
            `SELECT id, original_filename, media_kind, mime_type
             FROM opc.media_attachment
             WHERE company_id = $1
               AND task_id = ANY($2::uuid[])
               AND direction = 'input'
             ORDER BY (task_id = $3) DESC, created_at ASC, id ASC`,
            [tx.companyId, attTaskScopeIds, targetTaskId],
          )
        ).rows;
        const textAttachmentIds = attRows
          .filter((a) =>
            isTextMaterialAttachment({
              mimeType: a.mime_type,
              filename: a.original_filename,
              mediaKind: a.media_kind,
            }),
          )
          .map((a) => a.id);

        const liveCatalog = await loadLiveCapabilityCatalogInTx(tx.client, tx.companyId, {
          gatewayTools,
          ...(hasMediaSandbox !== undefined ? { hasMediaSandbox } : {}),
        });

        const taskAC = Array.isArray(taskRow.acceptance_criteria)
          ? taskRow.acceptance_criteria.filter(
              (c): c is string => typeof c === 'string' && c.trim().length > 0,
            )
          : [];

        return {
          result: {
            kind: 'execute',
            proposerPrincipalId: revisionProposerId,
            canonicalRevision,
            taskAcceptanceCriteria: taskAC,
            existingSteps: stepRows.map((s) => ({
              id: s.id,
              stepKey: s.step_key,
              status: s.status,
              planVersion: parseSafeIntColumn(s.plan_version, 'step.plan_version'),
              inActivePlan: s.in_active_plan,
              capabilityRef: s.capability_ref,
            })),
            existingDepKeysByStepKey: depMap,
            textAttachmentIds,
            liveTools: liveCatalog.tools,
            liveToolNames: liveCatalog.liveToolNames,
            serviceContractCaps: new Set(liveCatalog.serviceContractCaps),
            blockedCapabilities: new Set(liveCatalog.blockedCapabilities),
            activeRoleRefs: liveCatalog.activeRoleRefs,
            hrAgents: liveCatalog.hrAgents,
          },
          targetType: 'task',
          targetId: targetTaskId,
          auditSummary: `Prepared Founder Desk replan for task ${targetTaskId}`,
        };
      },
    });

    const canonicalRevision = prep.result.canonicalRevision;
    let proposerPrincipalId: PrincipalId;
    let finalReuseKeys: string[];
    let finalCancelKeys: string[];
    let finalSupersedeKeys: string[];
    let compiledAddSteps: CreateTaskStepInput[];
    let extraT0ToolValidators: ReadonlyMap<string, T0ToolArgValidator>;

    if (prep.result.kind === 'replay_via_bus') {
      proposerPrincipalId = prep.result.proposerPrincipalId;
      finalReuseKeys = [...prep.result.finalReuseKeys];
      finalCancelKeys = [...prep.result.finalCancelKeys];
      finalSupersedeKeys = [...prep.result.finalSupersedeKeys];
      compiledAddSteps = [...prep.result.compiledAddSteps];
      extraT0ToolValidators = prep.result.extraT0ToolValidators;
    } else {
      const ctx = prep.result;
      proposerPrincipalId = ctx.proposerPrincipalId;
      const stepByKey = new Map(ctx.existingSteps.map((s) => [s.stepKey, s]));
      const terminalStatuses = new Set(['SUCCEEDED', 'FAILED', 'LOST', 'CANCELLED']);

      // Partition cancel vs supersede cleanly for valid active steps; pass unknown/inactive through for kernel validation
      const cancelSet = new Set<string>();
      const supersedeSet = new Set<string>();
      for (const k of canonicalRevision.cancelStepKeys) {
        const existing = stepByKey.get(k);
        if (existing === undefined || !existing.inActivePlan) {
          cancelSet.add(k);
        } else if (terminalStatuses.has(existing.status)) {
          supersedeSet.add(k);
        } else {
          cancelSet.add(k);
        }
      }
      for (const k of canonicalRevision.supersedeStepKeys) {
        const existing = stepByKey.get(k);
        if (existing === undefined || !existing.inActivePlan) {
          supersedeSet.add(k);
        } else if (terminalStatuses.has(existing.status)) {
          supersedeSet.add(k);
        } else {
          cancelSet.add(k);
        }
      }
      finalCancelKeys = [...cancelSet];
      finalSupersedeKeys = [...supersedeSet];
      finalReuseKeys = [...new Set(canonicalRevision.reuseStepKeys)].filter(
        (k) => !cancelSet.has(k) && !supersedeSet.has(k),
      );

      // Derive deterministic stepKeys anchored on expectedPlanVersion (never mutable total step count).
      const usedStepKeys = new Set(
        ctx.existingSteps
          .filter((s) => s.planVersion <= canonicalRevision.expectedPlanVersion)
          .map((s) => s.stepKey),
      );
      const nextPlanVersion = canonicalRevision.expectedPlanVersion + 1;
      const rawAddSteps = canonicalRevision.addSteps;
      const assignedAddKeys: string[] = rawAddSteps.map((s, idx) => {
        if (
          typeof s.stepKey === 'string' &&
          s.stepKey.trim().length > 0 &&
          !usedStepKeys.has(s.stepKey.trim())
        ) {
          const chosen = s.stepKey.trim();
          usedStepKeys.add(chosen);
          return chosen;
        }
        let candidate = `v${nextPlanVersion}-step-${idx + 1}`;
        let suffix = 2;
        while (usedStepKeys.has(candidate)) {
          candidate = `v${nextPlanVersion}-step-${idx + 1}-${suffix}`;
          suffix += 1;
        }
        usedStepKeys.add(candidate);
        return candidate;
      });

      const effectiveTaskAC =
        canonicalRevision.newAcceptanceCriteria ?? ctx.taskAcceptanceCriteria;
      const liveToolMap = new Map(ctx.liveTools.map((t) => [t.name, t]));

      compiledAddSteps = rawAddSteps.map((raw, idx) => {
        const stepKey = assignedAddKeys[idx]!;
        const labelMappedCap = resolveDeterministicCapabilityFromLabel(raw.capabilityLabel);
        const rawCap =
          typeof raw.capabilityRef === 'string' && raw.capabilityRef.trim().length > 0
            ? raw.capabilityRef.trim()
            : labelMappedCap;

        const dims = (raw.dimensions ?? [])
          .map((d) => d.trim())
          .filter((d) => d.length > 0);
        const reqCaps = (raw.requiredCapabilities ?? [])
          .map((c) => c.trim())
          .filter((c) => c.length > 0);
        for (const reqCap of reqCaps) {
          if (
            ctx.blockedCapabilities.has(reqCap) ||
            (!ctx.liveToolNames.has(reqCap) &&
              !ctx.serviceContractCaps.has(reqCap) &&
              reqCap !== 'materials.list_and_read')
          ) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Requested requiredCapability "${reqCap}" is unavailable in live catalog`,
              { stepKey, capability: reqCap },
            );
          }
        }

        const rawToolDesc = rawCap !== null ? liveToolMap.get(rawCap) : undefined;
        const wantsT0 =
          raw.executionTier === 'T0' ||
          raw.executionMode === 'deterministic_tool' ||
          raw.stepKind === 'analysis_t0' ||
          rawCap === 'text.analyze_sources' ||
          rawCap === 'text.dedupe_lines' ||
          rawCap === 'materials.list_and_read' ||
          (raw.executionTier === undefined &&
            raw.executionMode !== 'agent' &&
            rawToolDesc !== undefined &&
            rawToolDesc.riskTier === 'T0' &&
            rawToolDesc.idempotent !== false);

        let executionTier: ExecutionTier;
        let capabilityRef: string | null = null;
        let stepInput: Record<string, unknown> | undefined = raw.input;

        if (wantsT0) {
          const candidateTool = rawCap ?? 'text.analyze_sources';
          const candidateDescriptor =
            liveToolMap.get(candidateTool) ??
            (!ctx.blockedCapabilities.has(candidateTool)
              ? getBaselineT0ToolDescriptor(candidateTool)
              : undefined);
          const isAvailableT0 =
            !ctx.blockedCapabilities.has(candidateTool) &&
            candidateDescriptor !== undefined &&
            candidateDescriptor.riskTier === 'T0' &&
            candidateDescriptor.idempotent !== false;
          const builtInput = isAvailableT0
            ? buildValidatedT0StepInput({
                toolName: candidateTool,
                rawInput: raw.input,
                attachmentIds: ctx.textAttachmentIds,
                dimensions: dims,
                fallbackDimensions: effectiveTaskAC,
                toolDescriptor: candidateDescriptor,
              })
            : null;
          if (builtInput === null) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Deterministic T0 tool "${candidateTool}" is unavailable or missing valid arguments`,
              { stepKey, toolName: candidateTool },
            );
          }
          executionTier = 'T0';
          capabilityRef = candidateTool;
          stepInput = builtInput;
        } else {
          if (rawCap !== null) {
            if (
              ctx.blockedCapabilities.has(rawCap) ||
              (!ctx.liveToolNames.has(rawCap) &&
                !ctx.serviceContractCaps.has(rawCap) &&
                rawCap !== 'materials.list_and_read')
            ) {
              throw new OpcError(
                'VALIDATION_ERROR',
                `Requested capabilityRef "${rawCap}" is unavailable or disabled`,
                { stepKey, capabilityRef: rawCap },
              );
            }
            capabilityRef = rawCap;
          }
          const rawInt = raw.intensity ?? 'standard';
          executionTier =
            raw.executionTier ??
            (rawInt === 'light' ? 'T1' : rawInt === 'deep' ? 'T3' : 'T2');
        }

        const stepAC = (raw.acceptanceCriteria ?? [])
          .map((c) => c.trim())
          .filter((c) => c.length > 0);
        if (executionTier !== 'T0' && dims.length > 0) {
          stepInput = {
            ...(stepInput ?? {}),
            dimensions: dims,
          };
          const dimSummary = `需重点核验新增维度：${dims.join('、')}`;
          if (!stepAC.includes(dimSummary)) {
            stepAC.push(dimSummary);
          }
        }

        const resolvedDeps: string[] = [];
        const seenDeps = new Set<string>();
        for (const dk of raw.dependsOnStepKeys ?? []) {
          if (!seenDeps.has(dk)) {
            seenDeps.add(dk);
            resolvedDeps.push(dk);
          }
        }
        for (const depIdx of raw.dependsOnStepIndexes ?? []) {
          if (
            !Number.isInteger(depIdx) ||
            depIdx < 0 ||
            depIdx >= rawAddSteps.length ||
            depIdx === idx
          ) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `addSteps[${idx}].dependsOnStepIndexes contains invalid index ${depIdx}`,
              { stepKey, depIdx },
            );
          }
          const targetKey = assignedAddKeys[depIdx]!;
          if (!seenDeps.has(targetKey)) {
            seenDeps.add(targetKey);
            resolvedDeps.push(targetKey);
          }
        }

        if (
          rawAddSteps.length === 1 &&
          executionTier !== 'T0' &&
          raw.dependsOnStepKeys === undefined &&
          raw.dependsOnStepIndexes === undefined
        ) {
          const replacedParentDeps = new Set<string>();
          for (const rk of [...finalCancelKeys, ...finalSupersedeKeys]) {
            for (const parentKey of ctx.existingDepKeysByStepKey.get(rk) ?? []) {
              replacedParentDeps.add(parentKey);
            }
          }
          for (const existing of ctx.existingSteps) {
            if (
              existing.inActivePlan &&
              existing.status === 'SUCCEEDED' &&
              !cancelSet.has(existing.stepKey) &&
              !supersedeSet.has(existing.stepKey) &&
              (replacedParentDeps.has(existing.stepKey) ||
                existing.capabilityRef === 'text.analyze_sources')
            ) {
              if (!seenDeps.has(existing.stepKey)) {
                seenDeps.add(existing.stepKey);
                resolvedDeps.push(existing.stepKey);
              }
            }
          }
        }

        const roleRef =
          typeof raw.requiredRoleRef === 'string' && raw.requiredRoleRef.trim().length > 0
            ? raw.requiredRoleRef.trim()
            : null;
        if (
          roleRef !== null &&
          !ctx.hrAgents.some((agent) =>
            isHrAgentEligibleForStep(agent, {
              executionTier,
              requiredRoleRef: roleRef,
              requiredCapabilities: reqCaps,
              capabilityRef,
            }),
          )
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Requested requiredRoleRef "${roleRef}" has no active eligible HR agent with required grants and capabilities`,
            {
              stepKey,
              requiredRoleRef: roleRef,
              capabilityBlockers: [
                {
                  capability: roleRef,
                  reason: `变更步骤指定的专业角色「${roleRef}」当前没有具备所需授权与能力清单的在职激活数字员工。`,
                  alternative: '请先聘用并激活具备对应权限与能力的角色员工，或更换已激活角色。',
                },
              ],
            },
          );
        }

        return {
          stepId: stepId(
            deterministicUuidFromSeed(
              `replan-step:${targetTaskId}:${idempotencyKey}:${idx}:${stepKey}`,
            ),
          ),
          stepKey,
          title: raw.title.trim(),
          executionTier,
          ...(capabilityRef !== null ? { capabilityRef } : {}),
          ...(stepInput !== undefined ? { input: stepInput } : {}),
          ...(reqCaps.length > 0 ? { requiredCapabilities: reqCaps } : {}),
          ...(roleRef !== null ? { requiredRoleRef: roleRef } : {}),
          ...(stepAC.length > 0 ? { acceptanceCriteria: stepAC } : {}),
          ...(resolvedDeps.length > 0 ? { dependsOnStepKeys: resolvedDeps } : {}),
        };
      });

      extraT0ToolValidators = buildLiveT0ToolValidatorRegistry(
        ctx.liveTools,
        ctx.blockedCapabilities,
      );
    }

    const replanExec = await replanTask(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      taskId: targetTaskId,
      expectedVersion: canonicalRevision.expectedVersion,
      expectedPlanVersion: canonicalRevision.expectedPlanVersion,
      proposerPrincipalId,
      replanRequestDigest,
      ...(canonicalRevision.newGoal !== null ? { goal: canonicalRevision.newGoal } : {}),
      ...(canonicalRevision.newAcceptanceCriteria !== undefined
        ? { acceptanceCriteria: canonicalRevision.newAcceptanceCriteria }
        : {}),
      changeSummary: canonicalRevision.changeSummary,
      ...(finalReuseKeys.length > 0 ? { reuseStepKeys: finalReuseKeys } : {}),
      ...(finalCancelKeys.length > 0 ? { cancelStepKeys: finalCancelKeys } : {}),
      ...(finalSupersedeKeys.length > 0 ? { supersedeStepKeys: finalSupersedeKeys } : {}),
      ...(compiledAddSteps.length > 0 ? { addSteps: compiledAddSteps } : {}),
      invalidateAllPendingApprovals: canonicalRevision.invalidateAllPendingApprovals,
      ...(extraT0ToolValidators.size > 0 ? { extraT0ToolValidators } : {}),
    });

    const r = replanExec.result;
    const invCount = r.invalidatedApprovalIds.length;
    const noteText =
      invCount > 0
        ? `方案已确认升级至 v${r.planVersion}（${canonicalRevision.changeSummary}），复用 ${r.reusedStepKeys.length} 个既有步骤、新增 ${r.addedStepKeys.length} 个步骤，并自动作废 ${invCount} 项旧待审批操作。`
        : `方案已确认升级至 v${r.planVersion}（${canonicalRevision.changeSummary}），复用 ${r.reusedStepKeys.length} 个既有步骤、新增 ${r.addedStepKeys.length} 个步骤，系统将继续调度执行。`;

    await appendTaskThreadSystemNote({
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      taskId: r.taskId,
      content: noteText,
      mode: 'plan_revision',
      requestIdSeed: `replan-note:${r.taskId}:${r.planVersion}:${idempotencyKey}`,
      meta: {
        replanRequestDigest,
        ...(body.revisionId !== undefined ? { revisionId: body.revisionId } : {}),
      },
    });

    return await reply.code(200).send({
      taskId: r.taskId,
      version: r.version,
      planVersion: r.planVersion,
      status: r.status,
      reusedStepKeys: r.reusedStepKeys,
      cancelledStepKeys: r.cancelledStepKeys,
      supersededStepKeys: r.supersededStepKeys,
      addedStepKeys: r.addedStepKeys,
      invalidatedApprovalIds: r.invalidatedApprovalIds,
      unresolvedExternalAttempts: r.unresolvedExternalAttempts,
      summary: canonicalRevision.changeSummary,
    });
  });

  // 9. POST /api/founder-desk/tasks/:id/pause — Human-only safe task pause
  app.post('/api/founder-desk/tasks/:id/pause', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    if (auth.kind !== 'human') {
      const denyReason = 'Task pause is restricted to human principals';
      await bus.recordDeniedAudit({
        companyId: auth.companyId,
        principalId: auth.principalId,
        operation: 'TransitionTask',
        targetType: 'task',
        targetId: typeof (request.params as { id?: unknown })?.id === 'string'
          ? (request.params as { id: string }).id
          : null,
        reason: denyReason,
        metadata: { route: 'POST /api/founder-desk/tasks/:id/pause', actorKind: auth.kind },
      });
      throw new OpcError('FORBIDDEN', denyReason);
    }

    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'task id param');
    const body = parseWithZod(TASK_CONTROL_BODY_SCHEMA, request.body, 'pause task body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);
    const reason = body.reason ?? '创始人在用户工作台暂停任务推进';

    const pauseExec = await pauseTask(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      taskId: taskId(params.id),
      expectedVersion: body.expectedVersion,
      reason,
    });

    const p = pauseExec.result;
    await appendTaskThreadSystemNote({
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      taskId: p.taskId,
      content: `任务已暂停推进（${p.pausedReason}），在恢复继续前不会再领取或执行后续步骤。`,
      mode: 'task_control',
      requestIdSeed: `pause-note:${p.taskId}:${p.version}:${idempotencyKey}`,
    });

    return await reply.code(200).send({
      taskId: p.taskId,
      version: p.version,
      status: p.status,
      paused: p.paused,
      pausedReason: p.pausedReason,
      pausedAt: p.pausedAt,
    });
  });

  // 10. POST /api/founder-desk/tasks/:id/resume — Human-only task resume
  app.post('/api/founder-desk/tasks/:id/resume', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    if (auth.kind !== 'human') {
      const denyReason = 'Task resume is restricted to human principals';
      await bus.recordDeniedAudit({
        companyId: auth.companyId,
        principalId: auth.principalId,
        operation: 'TransitionTask',
        targetType: 'task',
        targetId: typeof (request.params as { id?: unknown })?.id === 'string'
          ? (request.params as { id: string }).id
          : null,
        reason: denyReason,
        metadata: { route: 'POST /api/founder-desk/tasks/:id/resume', actorKind: auth.kind },
      });
      throw new OpcError('FORBIDDEN', denyReason);
    }

    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'task id param');
    const body = parseWithZod(TASK_CONTROL_BODY_SCHEMA, request.body, 'resume task body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const resumeExec = await resumeTask(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      taskId: taskId(params.id),
      expectedVersion: body.expectedVersion,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    const res = resumeExec.result;
    await appendTaskThreadSystemNote({
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      taskId: res.taskId,
      content: '任务已恢复推进，后台执行调度将在下一轮继续跟进处理。',
      mode: 'task_control',
      requestIdSeed: `resume-note:${res.taskId}:${res.version}:${idempotencyKey}`,
    });

    return await reply.code(200).send({
      taskId: res.taskId,
      version: res.version,
      status: res.status,
      paused: res.paused,
      pausedReason: res.pausedReason,
      pausedAt: res.pausedAt,
    });
  });

  // 11. POST /api/founder-desk/tasks/:id/cancel — Human-only safe task cancel with external action report
  app.post('/api/founder-desk/tasks/:id/cancel', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    if (auth.kind !== 'human') {
      const denyReason = 'Task cancel is restricted to human principals';
      await bus.recordDeniedAudit({
        companyId: auth.companyId,
        principalId: auth.principalId,
        operation: 'TransitionTask',
        targetType: 'task',
        targetId: typeof (request.params as { id?: unknown })?.id === 'string'
          ? (request.params as { id: string }).id
          : null,
        reason: denyReason,
        metadata: { route: 'POST /api/founder-desk/tasks/:id/cancel', actorKind: auth.kind },
      });
      throw new OpcError('FORBIDDEN', denyReason);
    }

    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'task id param');
    const body = parseWithZod(TASK_CONTROL_BODY_SCHEMA, request.body, 'cancel task body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);
    const reason = body.reason ?? '创始人在用户工作台安全取消任务';

    const cancelExec = await cancelTaskSafe(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      taskId: taskId(params.id),
      expectedVersion: body.expectedVersion,
      reason,
    });

    const c = cancelExec.result;
    const allIntentIds = [
      ...new Set([
        ...c.confirmedExternalActions.map((a) => a.actionIntentId),
        ...c.unresolvedExternalActions.map((a) => a.actionIntentId),
      ]),
    ];

    const intentInfoMap = new Map<
      string,
      {
        readonly capabilityRef: string;
        readonly targetRef: string | null;
      }
    >();
    if (allIntentIds.length > 0) {
      const intentRows = (
        await pool.query<{
          readonly id: string;
          readonly capability_ref: string;
          readonly business_key: string;
          readonly params_json: Record<string, unknown>;
        }>(
          `SELECT id, capability_ref, business_key, params_json
           FROM opc.action_intent
           WHERE company_id = $1 AND id = ANY($2::uuid[])`,
          [auth.companyId, allIntentIds],
        )
      ).rows;
      for (const row of intentRows) {
        let rawTarget = row.business_key;
        if (isRecord(row.params_json)) {
          for (const k of ['targetRef', 'target', 'url', 'endpoint', 'recipient']) {
            if (typeof row.params_json[k] === 'string' && row.params_json[k].trim().length > 0) {
              rawTarget = row.params_json[k].trim();
              break;
            }
          }
        }
        intentInfoMap.set(row.id, {
          capabilityRef: row.capability_ref,
          targetRef: sanitizeTargetRefForBusinessSummary(rawTarget),
        });
      }
    }

    const mapExternalAttempt = (
      ref: {
        readonly actionIntentId: string;
        readonly status: string;
      },
      summaryLabel: string,
    ) => {
      const info = intentInfoMap.get(ref.actionIntentId);
      const cap = info?.capabilityRef ?? '外部动作';
      const target = info?.targetRef ?? null;
      return {
        actionIntentId: ref.actionIntentId,
        capabilityRef: cap,
        ...(target !== null ? { targetRef: target } : {}),
        status: ref.status,
        summary: target !== null ? `${cap}（${target}）：${summaryLabel}` : `${cap}：${summaryLabel}`,
      };
    };

    const confirmedExternalActions = c.confirmedExternalActions.map((a) =>
      mapExternalAttempt(a, '已提交外部执行（不可回滚）'),
    );
    const unresolvedExternalActions = c.unresolvedExternalActions.map((a) =>
      mapExternalAttempt(a, '外部投递状态待人工对账确认'),
    );

    const summaryParts = [
      `任务已安全取消：中止 ${c.cancelledStepKeys.length} 个未完成步骤`,
      `保留 ${c.alreadyCompletedStepKeys.length} 个已完成步骤记录`,
    ];
    if (c.invalidatedApprovalIds.length > 0) {
      summaryParts.push(`自动作废 ${c.invalidatedApprovalIds.length} 项待审批操作`);
    }
    if (confirmedExternalActions.length > 0) {
      summaryParts.push(`其中 ${confirmedExternalActions.length} 项已发出外部操作已客观留痕`);
    }
    if (unresolvedExternalActions.length > 0) {
      summaryParts.push(`另有 ${unresolvedExternalActions.length} 项外部操作结果待核对`);
    }

    await appendTaskThreadSystemNote({
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      taskId: c.taskId,
      content: `${summaryParts.join('，')}。`,
      mode: 'task_control',
      requestIdSeed: `cancel-note:${c.taskId}:${c.version}:${idempotencyKey}`,
    });

    return await reply.code(200).send({
      taskId: c.taskId,
      version: c.version,
      status: c.status,
      cancelledStepKeys: c.cancelledStepKeys,
      alreadyCompletedStepKeys: c.alreadyCompletedStepKeys,
      confirmedExternalActions,
      committedExternalActions: confirmedExternalActions,
      unresolvedExternalActions,
      invalidatedApprovalIds: c.invalidatedApprovalIds,
    });
  });

  // 12. POST /api/founder-desk/clarifications/:id/answer — Human-only inline clarification reply
  app.post('/api/founder-desk/clarifications/:id/answer', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    if (auth.kind !== 'human') {
      const denyReason = 'Answering clarifications is restricted to human principals';
      await bus.recordDeniedAudit({
        companyId: auth.companyId,
        principalId: auth.principalId,
        operation: 'RouteOrgRequest',
        targetType: 'clarification_request',
        targetId: typeof (request.params as { id?: unknown })?.id === 'string'
          ? (request.params as { id: string }).id
          : null,
        reason: denyReason,
        metadata: { route: 'POST /api/founder-desk/clarifications/:id/answer', actorKind: auth.kind },
      });
      throw new OpcError('FORBIDDEN', denyReason);
    }

    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'clarification id param');
    const body = parseWithZod(
      ANSWER_CLARIFICATION_BODY_SCHEMA,
      request.body,
      'answer clarification body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);
    const attachmentIds = body.attachmentIds !== undefined ? [...new Set(body.attachmentIds)] : [];

    const clarExec = await answerClarificationRequest(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      clarificationId: params.id,
      answerText: body.answerText,
      ...(attachmentIds.length > 0 ? { answerAttachmentIds: attachmentIds } : {}),
    });

    const ans = clarExec.result;
    await appendTaskThreadSystemNote({
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      taskId: ans.taskId,
      content: `已提交澄清补充：「${body.answerText.trim().slice(0, 180)}」。原暂停步骤已唤醒并将继续执行。`,
      mode: 'clarification_answered',
      requestIdSeed: `clar-note:${ans.clarificationId}:${idempotencyKey}`,
      meta: {
        clarificationId: ans.clarificationId,
        clarificationAnsweredId: ans.clarificationId,
        focusStepId: ans.stepId,
      },
    });

    return await reply.code(200).send({
      clarificationId: ans.clarificationId,
      taskId: ans.taskId,
      stepId: ans.stepId,
      status: ans.status,
      resumed: true,
    });
  });
}
