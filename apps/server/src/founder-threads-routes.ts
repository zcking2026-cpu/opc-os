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
  evaluateCommandAuthorization,
  hasActiveGrant,
  type TaskStatus,
} from '@opc/domain';
import type { LocalArtifactStore, ModelGatewayPort } from '@opc/gateway';
import {
  CommandBus,
  createTask,
  parseSafeIntColumn,
  parseTimestampColumn,
  transitionTask,
  withTransaction,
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
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
} from '@opc/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import {
  checkPrincipalFounderDeskGrants,
  isCanonicalArtifactStorageRef,
  loadActiveOrgsInTx,
  mapTaskBusinessStatus,
  normalizeTaskProposal,
  type FounderDeskReferencedTaskView,
  type NormalizedProposal,
  type ProposalIntensity,
} from './founder-desk-routes.js';
import { UUID_PARAM_SCHEMA, parseWithZod } from './http-utils.js';

export interface RegisterFounderThreadsRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly modelGateway?: ModelGatewayPort | undefined;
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
}

export interface PublicProposalView {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria: readonly string[];
  readonly orgName: string | null;
  readonly intensity: ProposalIntensity;
  readonly steps: readonly PublicProposalStepView[];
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
  readonly mode?: 'clarify' | 'proposal' | 'status_answer';
  readonly requestId?: string;
  readonly turnState: ConversationTurnState;
  readonly followUpQuestions: readonly string[];
  readonly proposalId?: string;
  readonly proposal?: PublicProposalView;
  readonly publicProposal?: PublicProposalView;
  readonly dispatchRef?: string;
  readonly dispatch?: PublicDispatchSnapshotView;
  readonly referencedTasks: readonly FounderDeskReferencedTaskView[];
  readonly focusTaskId?: string;
  readonly focusStepId?: string;
  readonly focusStepTitle?: string;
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
  return {
    title: proposal.title,
    goal: proposal.goal,
    acceptanceCriteria: [...proposal.acceptanceCriteria],
    orgName: proposal.orgName ?? null,
    intensity: proposal.intensity,
    steps: proposal.steps.map((step) => ({
      title: step.title,
      intensity: step.intensity ?? proposal.intensity,
      dependsOnStepIndexes: [...(step.dependsOnStepIndexes ?? [])],
    })),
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
    steps.push({
      title: stepTitle,
      intensity: stepIntensity,
      dependsOnStepIndexes: deps,
    });
  }

  if (steps.length === 0) {
    return null;
  }

  return {
    title,
    goal,
    acceptanceCriteria,
    orgName: typeof raw['orgName'] === 'string' && raw['orgName'].trim().length > 0
      ? raw['orgName'].trim()
      : null,
    intensity,
    steps,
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
    readonly mode: 'clarify' | 'proposal' | 'status_answer' | null;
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

  const dispatchRef = dispatch?.dispatchRef ?? rawDispatchRef;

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
    ...(publicProposal !== null ? { proposal: publicProposal, publicProposal } : {}),
    ...(dispatchRef !== null ? { dispatchRef } : {}),
    ...(dispatch !== null ? { dispatch } : {}),
    referencedTasks: parseReferencedTasksFromMeta(meta['referencedTasks']),
    ...(focusTaskId !== null ? { focusTaskId } : {}),
    ...(focusStepId !== null ? { focusStepId } : {}),
    ...(focusStepTitle !== null ? { focusStepTitle } : {}),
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
    resolveAuthContext: async (tx) => {
      const row = (
        await tx.client.query<{ readonly company_id: string }>(
          'SELECT company_id FROM opc.conversation_thread WHERE id = $1',
          [params.threadId],
        )
      ).rows[0];
      if (row === undefined) {
        const preAuth = evaluateCommandAuthorization({
          command: 'QueryAuthorizedView',
          nowMs: tx.guard.nowMs,
          companyStopped: tx.guard.stopped,
          actor: tx.actor,
          resource: { companyId: tx.companyId },
        });
        if (!preAuth.allowed) {
          throw new OpcError(preAuth.code, preAuth.reason);
        }
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Thread not found or access denied');
      }
      return {
        resource: { companyId: companyId(row.company_id) },
      };
    },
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
    resolveAuthContext: async (tx) => {
      const row = (
        await tx.client.query<{ readonly company_id: string }>(
          'SELECT company_id FROM opc.media_attachment WHERE id = $1',
          [params.attachmentId],
        )
      ).rows[0];
      if (row === undefined) {
        const preAuth = evaluateCommandAuthorization({
          command: 'QueryAuthorizedView',
          nowMs: tx.guard.nowMs,
          companyStopped: tx.guard.stopped,
          actor: tx.actor,
          resource: { companyId: tx.companyId },
        });
        if (!preAuth.allowed) {
          throw new OpcError(preAuth.code, preAuth.reason);
        }
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Media attachment not found or access denied');
      }
      return {
        resource: { companyId: companyId(row.company_id) },
      };
    },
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
  const { pool, bus, artifactStore } = deps;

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
  ): { readonly companyId: CompanyId; readonly principalId: PrincipalId } => {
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
    if (fields.length !== 4) {
      throw new OpcError('UNAUTHORIZED', 'Malformed media stream ticket claims');
    }
    const [rawCompanyId, rawPrincipalId, rawAttachmentId, rawExpMs] = fields as [
      string,
      string,
      string,
      string,
    ];

    if (
      !UUID_REGEX.test(rawCompanyId) ||
      !UUID_REGEX.test(rawPrincipalId) ||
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
    };
  };

  // 1. POST /api/media/:id/stream-ticket
  app.post('/api/media/:id/stream-ticket', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'media id param');

    const media = await authorizeMediaAccess(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      attachmentId: params.id,
    });

    const expMs = Date.now() + MEDIA_TICKET_TTL_MS;
    const payloadStr = `${auth.companyId}:${auth.principalId}:${media.attachmentId}:${expMs}`;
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
          readonly mode: 'clarify' | 'proposal' | 'status_answer' | null;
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
           WHERE pd.company_id = $1 AND pd.thread_id = $2`,
          [auth.companyId, authorizedThread.id],
        )
      ).rows;

      const dispatchByRef = new Map<string, PublicDispatchSnapshotView>();
      const dispatchByMessageId = new Map<string, PublicDispatchSnapshotView>();
      for (const dRow of dispatchRows) {
        const snapshot = toPublicDispatchSnapshotView(dRow);
        dispatchByRef.set(snapshot.dispatchRef, snapshot);
        dispatchByMessageId.set(snapshot.sourceMessageId, snapshot);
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
        }>(
          `SELECT id, seq_no, role, mode, meta_json->>'proposalId' AS proposal_id_meta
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

      const activeOrgs = await loadActiveOrgsInTx(client, auth.companyId);
      const normalizedProposal = normalizeTaskProposal(body.draft, activeOrgs);
      const publicProposal = toPublicProposalView(normalizedProposal);

      if (normalizedAttachmentIds.length > 0) {
        const attRows = (
          await client.query<RawMediaAttachmentRow>(
            `SELECT *
             FROM opc.media_attachment
             WHERE company_id = $1 AND id = ANY($2::uuid[])`,
            [auth.companyId, normalizedAttachmentIds],
          )
        ).rows;

        const attMap = new Map(attRows.map((a) => [a.id, a]));
        for (const attId of normalizedAttachmentIds) {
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
        }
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
          !stringArraysEqual(existingFrozenAtts, normalizedAttachmentIds)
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

        return {
          row: existingRow,
          normalizedProposal,
          sourceMessageSeqNo: parseSafeIntColumn(srcMsgRow.seq_no, 'conversation_message.seq_no'),
        };
      }

      const dispatchId = randomUUID();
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
          normalizedAttachmentIds,
        ],
      );

      await client.query(
        `UPDATE opc.conversation_message
         SET meta_json = jsonb_set(meta_json, '{dispatchRef}', to_jsonb($3::text), true)
         WHERE company_id = $1 AND id = $2`,
        [auth.companyId, body.sourceMessageId, dispatchId],
      );

      return {
        row: insertedRes.rows[0]!,
        normalizedProposal,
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
            metadata: {
              founderProposalDispatchId: dispatchRow.id,
              sourceThreadId: sourceThread.id,
            },
            steps: normalizedProposal.steps.map((step) => ({
              stepKey: step.stepKey,
              title: step.title,
              executionTier: step.executionTier,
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
                readonly mode: 'clarify' | 'proposal' | 'status_answer' | null;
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
}
