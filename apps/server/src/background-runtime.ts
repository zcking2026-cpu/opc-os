import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  computeDueUtcSlot,
  type ProactiveMisfirePolicy,
} from '@opc/domain';
import {
  queryBiTemporalMemory,
  queryHybridRag,
  reconcileCompanyPromotedToolsFromDb,
  recordCanaryTelemetryAndGuard,
  recordExecutionExperience,
  resolveCanaryRuntimeTarget,
  retrieveExecutionExperiences,
  selectOptimalCognitiveStrategy,
  type CanaryRuntimeTargetResolution,
  type ExecutionExperienceHit,
  type MemoryRevisionView,
} from '@opc/evolution';
import {
  HttpModelGateway,
  LocalArtifactStore,
  ManagedMcpGateway,
  WebhookNotificationAdapter,
  type EmbeddingProviderPort,
  type McpGatewayPort,
  type McpToolCallRequest,
  type McpToolCallResult,
  type McpToolDescriptor,
  type ModelCapabilities,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelMessage,
  type ModelStreamEvent,
  type NotificationEventKind,
  type SandboxRunnerPort,
} from '@opc/gateway';
import {
  CommandBus,
  ackEvents,
  cancelQueuedTicket,
  claimStep,
  commitAction,
  getActionIntent,
  getLatestStepCheckpoint,
  markAttemptHandoff,
  markTicketHandoff,
  parkExpiredSetupClaim,
  parseSafeIntColumn,
  parseTimestampColumn,
  prepareAction,
  promoteQueuedTickets,
  readEvents,
  recordAttemptOutcome,
  recordHandedOffAttemptUnknown,
  registerArtifact,
  releaseOrObserveTicket,
  releaseReservation,
  requestGatewaySlot,
  reserveBudget,
  settleUsage,
  submitStepOutcome,
  verifyStep,
  wakeDueWaits,
  withTransaction,
  type ExecutionTier,
} from '@opc/kernel';
import {
  enqueueAttentionItem,
  scanProactiveUtcSlot,
  type AttentionStepPrecondition,
} from '@opc/operations';
import {
  expireDueHandoffs,
  expireDueMailboxMessages,
} from '@opc/org';
import {
  AgentHarness,
  defaultEstimateTokens,
  selectStaticExecutionProfile,
  type ExecutionProfileCandidate,
  type ExecutionProfileSelection,
  type ExternalActionAdapterPort,
  type HarnessExecutionResult,
  type HarnessMcpGatewayPort,
  type KernelActionIntentView,
  type KernelCancelQueuedTicketInput,
  type KernelCancelQueuedTicketResult,
  type KernelClaimStepInput,
  type KernelClaimStepResult,
  type KernelCommitActionInput,
  type KernelCommitActionResult,
  type KernelGetActionIntentInput,
  type KernelHeartbeatInput,
  type KernelHeartbeatResult,
  type KernelLoadCheckpointInput,
  type KernelMarkAttemptHandoffInput,
  type KernelMarkAttemptHandoffResult,
  type KernelMarkTicketHandoffInput,
  type KernelMarkTicketHandoffResult,
  type KernelPrepareActionInput,
  type KernelPrepareActionResult,
  type KernelRecordAttemptOutcomeInput,
  type KernelRecordAttemptOutcomeResult,
  type KernelRecordHandedOffAttemptUnknownInput,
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
  type KernelSubmitClarificationInput,
  type KernelSubmitClarificationResult,
  type KernelSubmitStepResultInput,
  type KernelSubmitStepResultOutput,
  type RuntimeKernelPort,
} from '@opc/runtime';
import {
  OpcError,
  canaryRolloutId as toCanaryRolloutId,
  companyId as toCompanyId,
  envelopeId as toEnvelopeId,
  leaseId as toLeaseId,
  microUsd,
  missionId as toMissionId,
  nonNegativeMicroUsd,
  orgId as toOrgId,
  principalId as toPrincipalId,
  runId as toRunId,
  stepId as toStepId,
  taskId as toTaskId,
  type CompanyId,
  type LeaseId,
  type MicroUsd,
  type OpcErrorCode,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
} from '@opc/shared';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';

export const SYSTEM_WEBHOOK_OUTBOX_PURPOSE = 'system.webhook_outbox';
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_STEPS_PER_TICK = 4;
const DEFAULT_MAX_CONCURRENT_STEPS = 4;
const MIN_CONCURRENT_STEPS = 1;
const MAX_CONCURRENT_STEPS = 16;
const DEFAULT_STEP_AGING_INTERVAL_SECONDS = 60;
const DEFAULT_PROACTIVE_SCAN_BATCH_SIZE = 64;
const MIN_PROACTIVE_SCAN_BATCH_SIZE = 1;
const MAX_PROACTIVE_SCAN_BATCH_SIZE = 256;
const PREFLIGHT_DEFER_MS = 15_000;
const SCAN_CYCLE_PROGRESS_MAX_TICKS = 8;
const SCAN_CYCLE_PROGRESS_MAX_MS = 120_000;
const MAX_SCAN_CYCLE_DEFERRED_STEPS = 4_096;
const MAX_EXPIRED_RECONSIDER_PER_TICK = 32;
const MAX_CANDIDATE_SCAN_PAGES = 16;
const STEP_RESERVE_MULTIPLIER = 15n;
const STEP_RESERVE_FLOOR_MICRO_USD = 300_000n;
const STEP_RESERVE_CAP_MICRO_USD = 2_000_000n;
const MAX_VERIFIED_ARTIFACT_CONTEXT_CHARS = 32_768;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

/**
 * Estimates potentially reclaimable unspent, risk-free `background_lease` holds
 * owned by superseded (inactive/revoked/expired/fenced) leases for the same step
 * and envelope. Authoritative eligibility, release, and replacement funding remain
 * strictly inside the lease-fenced `reserveBudget` transaction.
 */
function buildReclaimableStepHeldSql(
  companyIdExpr: string,
  stepIdExpr: string,
  envelopeIdExpr: string,
): string {
  return `COALESCE((
    SELECT SUM(r_rec.held)::bigint
    FROM opc.reservation r_rec
    WHERE r_rec.company_id = ${companyIdExpr}
      AND r_rec.step_id = ${stepIdExpr}
      AND r_rec.envelope_id = ${envelopeIdExpr}
      AND r_rec.status = 'HELD'
      AND r_rec.held > 0
      AND r_rec.risk = 0
      AND r_rec.settled_amount = 0
      AND EXISTS (
        SELECT 1
        FROM opc.audit_log al_rec
        JOIN opc.lease l_rec
          ON l_rec.company_id = r_rec.company_id
         AND l_rec.id::text = al_rec.metadata_json->>'leaseId'
         AND l_rec.step_id = r_rec.step_id
        JOIN opc.company_guard cg_rec
          ON cg_rec.company_id = r_rec.company_id
        WHERE al_rec.company_id = r_rec.company_id
          AND al_rec.operation = 'RouteOrgRequest'
          AND al_rec.decision = 'ALLOW'
          AND al_rec.target_type = 'reservation'
          AND al_rec.target_id = r_rec.id::text
          AND al_rec.metadata_json->>'reservationSource' = 'background_lease'
          AND al_rec.metadata_json->>'leaseId' IS NOT NULL
          AND (
            l_rec.active = false
            OR l_rec.revoked = true
            OR l_rec.expires_at <= clock_timestamp()
            OR l_rec.stop_epoch <> cg_rec.stop_epoch
            OR l_rec.recovery_epoch <> cg_rec.recovery_epoch
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM opc.action_intent ai_rec
        WHERE ai_rec.company_id = r_rec.company_id
          AND ai_rec.reservation_id = r_rec.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM opc.usage_entry ue_rec
        WHERE ue_rec.company_id = r_rec.company_id
          AND ue_rec.reservation_id = r_rec.id
      )
  ), 0::bigint)`;
}

/**
 * Shared read-only SQL filter matching kernel `inspectSetupOnlyLeaseEvidenceInTx`:
 * verifies zero persisted per-lease execution evidence exists for an expired `pre_claim_setup`
 * lease across `step_result`, `execution_started_audit`, `checkpoint`, `action_intent`,
 * `dispatch_attempt`, `agent_request_ticket`, `artifact_version`, and `usage_entry`.
 * Authoritative verification under recovery locks remains inside kernel `claimStep` and
 * `parkExpiredSetupClaim`.
 */
function buildNoSetupLeaseExecutionEvidenceSql(leaseAlias: string, stepAlias: string): string {
  return `AND NOT EXISTS (
    SELECT 1
    FROM opc.step_result sr_ev
    WHERE sr_ev.company_id = ${leaseAlias}.company_id
      AND sr_ev.step_id = ${stepAlias}.id
      AND sr_ev.run_id = ${leaseAlias}.run_id
      AND (
        sr_ev.lease_id = ${leaseAlias}.id
        OR (sr_ev.lease_id IS NULL AND sr_ev.submitted_at >= ${leaseAlias}.created_at)
      )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM opc.audit_log al_exec_ev
    WHERE al_exec_ev.company_id = ${leaseAlias}.company_id
      AND al_exec_ev.operation = 'SubmitStepOutcome'
      AND al_exec_ev.decision = 'ALLOW'
      AND al_exec_ev.target_id IN (${stepAlias}.id::text, ${leaseAlias}.id::text)
      AND al_exec_ev.metadata_json->>'leaseId' = ${leaseAlias}.id::text
      AND al_exec_ev.metadata_json->>'executionStarted' = 'true'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM opc.checkpoint cp_ev
    WHERE cp_ev.company_id = ${leaseAlias}.company_id
      AND cp_ev.lease_id = ${leaseAlias}.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM opc.action_intent ai_ev
    WHERE ai_ev.company_id = ${leaseAlias}.company_id
      AND ai_ev.run_id = ${leaseAlias}.run_id
      AND (
        ai_ev.created_at >= ${leaseAlias}.created_at
        OR EXISTS (
          SELECT 1
          FROM opc.audit_log al_ai_ev
          WHERE al_ai_ev.company_id = ${leaseAlias}.company_id
            AND al_ai_ev.operation = 'PrepareAction'
            AND al_ai_ev.decision = 'ALLOW'
            AND al_ai_ev.target_type = 'action_intent'
            AND al_ai_ev.target_id = ai_ev.id::text
            AND al_ai_ev.created_at >= ${leaseAlias}.created_at
        )
      )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM opc.dispatch_attempt da_ev
    WHERE da_ev.company_id = ${leaseAlias}.company_id
      AND da_ev.lease_id = ${leaseAlias}.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM opc.agent_request_ticket tkt_ev
    WHERE tkt_ev.company_id = ${leaseAlias}.company_id
      AND (
        tkt_ev.lease_id = ${leaseAlias}.id
        OR (
          tkt_ev.lease_id IS NULL
          AND tkt_ev.step_id = ${stepAlias}.id
          AND tkt_ev.run_id = ${leaseAlias}.run_id
          AND tkt_ev.queued_at >= ${leaseAlias}.created_at
        )
      )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM opc.artifact_version av_ev
    WHERE av_ev.company_id = ${leaseAlias}.company_id
      AND (
        (av_ev.step_id = ${stepAlias}.id AND av_ev.created_at >= ${leaseAlias}.created_at)
        OR (
          av_ev.step_id IS NULL
          AND av_ev.task_id = ${stepAlias}.task_id
          AND av_ev.producer_principal_id = ${leaseAlias}.worker_principal_id
          AND av_ev.created_at >= ${leaseAlias}.created_at
          AND EXISTS (
            SELECT 1
            FROM opc.audit_log al_av_ev
            WHERE al_av_ev.company_id = ${leaseAlias}.company_id
              AND al_av_ev.operation = 'SubmitStepOutcome'
              AND al_av_ev.decision = 'ALLOW'
              AND al_av_ev.target_type = 'artifact_version'
              AND al_av_ev.target_id = av_ev.id::text
          )
        )
      )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM opc.usage_entry ue_ev
    WHERE ue_ev.company_id = ${leaseAlias}.company_id
      AND (
        ue_ev.metadata_json->>'leaseId' = ${leaseAlias}.id::text
        OR (
          NULLIF(ue_ev.metadata_json->>'leaseId', '') IS NULL
          AND ue_ev.created_at >= ${leaseAlias}.created_at
          AND (
            ue_ev.step_id = ${stepAlias}.id
            OR ue_ev.metadata_json->>'runId' = ${leaseAlias}.run_id::text
          )
        )
      )
  )`;
}
const MAX_RETRY_FEEDBACK_EXCERPT_BYTES = 4_096;
const MAX_UPSTREAM_HANDOFF_EXCERPT_BYTES = 3_072;
const MAX_UPSTREAM_HANDOFF_STEPS = 3;
const MAX_INHERITED_DELIVERABLES = 8;
const MAX_INHERITED_DELIVERABLE_TITLE_CHARS = 160;
const MAX_INHERITED_DELIVERABLE_SUMMARY_CHARS = 600;
const MAX_INHERITED_DELIVERABLES_CHARS = 4_096;
const MAX_MCP_TOOL_CATALOG_ITEMS = 25;
const MAX_MCP_TOOL_DESCRIPTION_CHARS = 120;
const DEFAULT_MEDIA_SANDBOX_IMAGE = 'opc-media-sandbox:local';
const MAX_CONCURRENT_MEDIA_RUNS = 2;
const MAX_MEDIA_INPUT_FILES = 8;
const MAX_MEDIA_OUTPUT_FILES = 8;
const MAX_MEDIA_COMMAND_ARGS = 64;
const MIN_MEDIA_TIMEOUT_MS = 1_000;
const MAX_MEDIA_TIMEOUT_MS = 180_000;
const DEFAULT_MEDIA_TIMEOUT_MS = 90_000;
const MAX_MEDIA_STAGED_INPUT_BYTES = 200 * 1024 * 1024;
const MAX_MEDIA_BINARY_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_MEDIA_TOTAL_OUTPUT_BYTES = 256 * 1024 * 1024;
const MAX_MEDIA_TOTAL_OUTPUT_FILES = 32;
const MEDIA_SANDBOX_TMPFS_SIZE_MB = 256;
const MEDIA_SANDBOX_MEMORY_MB = 1024;
const MEDIA_SANDBOX_CPUS = 1;
const MEDIA_SANDBOX_PIDS_LIMIT = 128;
const DEFAULT_MAX_COMPANY_MEDIA_BYTES = 2n * 1024n * 1024n * 1024n;
const MEDIA_PROCESS_FILES_TOOL_NAME = 'media.process_files';
const MATERIALS_LIST_AND_READ_TOOL_NAME = 'materials.list_and_read';
const TEXT_ANALYZE_SOURCES_TOOL_NAME = 'text.analyze_sources';
const MAX_MATERIALS_TOTAL_CHARS = 65_536;
const DEFAULT_MATERIALS_MAX_CHARS_PER_FILE = 16_384;
const MAX_ANALYZE_SOURCE_BYTES_PER_FILE = 65_536;
const MAX_AUTHORIZED_MEMORIES = 5;
const DEFAULT_COGNITIVE_RAG_TOKEN_BUDGET = 1_000;
const MAX_EXECUTION_EXPERIENCES = 3;
const MAX_ACTIVE_SKILLS = 4;
const MAX_ACTIVE_SKILL_CHARS = 2_000;
const MAX_ACTIVE_SKILLS_TOTAL_CHARS = 6_000;
const MAX_COGNITIVE_RAG_RETRIEVAL_ROUNDS = 3;
const MAX_COGNITIVE_RAG_COMBINED_TOKEN_BUDGET = 8_000;
const MIN_RAG_ENTRY_TOKENS = 8;
const UUID_STRING_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MEDIA_FILENAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const FORBIDDEN_MEDIA_PATH_SEGMENTS = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const WINDOWS_RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const DANGEROUS_MEDIA_EXTENSIONS = new Set([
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
  '.php',
  '.asp',
  '.aspx',
  '.jsp',
]);

type MediaKind = 'image' | 'video' | 'audio' | 'document' | 'other';

const SAFE_MEDIA_MIME_KINDS: Readonly<Record<string, MediaKind>> = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/webp': 'image',
  'image/gif': 'image',
  'video/mp4': 'video',
  'video/webm': 'video',
  'video/quicktime': 'video',
  'audio/mpeg': 'audio',
  'audio/wav': 'audio',
  'audio/ogg': 'audio',
  'audio/mp4': 'audio',
  'application/pdf': 'document',
  'text/plain': 'document',
  'text/csv': 'document',
  'application/json': 'document',
  'application/octet-stream': 'other',
};

const EXT_TO_SAFE_MEDIA_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
};

const MATERIALS_LIST_AND_READ_TOOL_DESCRIPTOR: McpToolDescriptor = {
  name: MATERIALS_LIST_AND_READ_TOOL_NAME,
  description:
    'List and read authorized text/document attachments for this task with line numbers (no host paths).',
  riskTier: 'T0',
  idempotent: true,
  inputSchema: {
    type: 'object',
    properties: {
      attachmentIds: {
        type: 'array',
        items: { type: 'string', format: 'uuid' },
        maxItems: 32,
      },
      maxCharsPerFile: {
        type: 'integer',
        minimum: 200,
        maximum: MAX_MATERIALS_TOTAL_CHARS,
      },
    },
    additionalProperties: false,
  },
};

const MATERIALS_LIST_AND_READ_ARGS_SCHEMA = z
  .object({
    attachmentIds: z.array(z.string().uuid()).max(32).optional(),
    maxCharsPerFile: z.number().int().min(200).max(MAX_MATERIALS_TOTAL_CHARS).optional(),
  })
  .strict();

const TEXT_ANALYZE_ATTACHMENT_IDS_SCHEMA = z.array(z.string().uuid()).max(32);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function extractStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function extractUuidMetadataField(metadataJson: unknown, field: string): string | null {
  if (!isPlainRecord(metadataJson)) {
    return null;
  }
  const raw = metadataJson[field];
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return UUID_STRING_REGEX.test(trimmed) ? trimmed : null;
}

function extractParentTaskId(metadataJson: unknown): string | null {
  return extractUuidMetadataField(metadataJson, 'parentTaskId');
}

function extractFounderProposalDispatchId(metadataJson: unknown): string | null {
  return extractUuidMetadataField(metadataJson, 'founderProposalDispatchId');
}

function extractRequestedInheritedStepIds(
  metadataJson: unknown,
): { readonly present: boolean; readonly stepIds: readonly string[] } {
  if (!isPlainRecord(metadataJson) || metadataJson['inheritedDeliverables'] === undefined) {
    return { present: false, stepIds: [] };
  }
  const rawList = metadataJson['inheritedDeliverables'];
  if (!Array.isArray(rawList)) {
    return { present: true, stepIds: [] };
  }
  const seen = new Set<string>();
  const stepIds: string[] = [];
  for (const item of rawList) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const rawStepId = typeof item['stepId'] === 'string' ? item['stepId'].trim() : '';
    if (rawStepId.length === 0 || !UUID_STRING_REGEX.test(rawStepId) || seen.has(rawStepId)) {
      continue;
    }
    seen.add(rawStepId);
    stepIds.push(rawStepId);
  }
  return { present: true, stepIds };
}

function extractPinnedDependencyIds(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(raw)) {
    return out;
  }
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.add(item.trim());
    } else if (
      isPlainRecord(item) &&
      typeof item['id'] === 'string' &&
      item['id'].trim().length > 0
    ) {
      out.add(item['id'].trim());
    }
  }
  return out;
}

interface WorkerManifestToolGuard {
  readonly principalId: PrincipalId;
  readonly manifestVersionId: string;
  readonly manifestKey: string;
  readonly allowedOperations: readonly string[];
  readonly pinnedDependencies: ReadonlySet<string>;
  readonly grantedPermissions: ReadonlySet<string>;
}

function buildWorkerManifestToolGuard(
  worker: EligibleWorkerCandidate,
): WorkerManifestToolGuard | null {
  if (worker.manifest_version_id === null) {
    return null;
  }
  return {
    principalId: toPrincipalId(worker.principal_id),
    manifestVersionId: worker.manifest_version_id,
    manifestKey: worker.manifest_key ?? worker.manifest_version_id,
    allowedOperations: extractStringArray(worker.allowed_operations_json),
    pinnedDependencies: extractPinnedDependencyIds(worker.pinned_dependencies_json),
    grantedPermissions: new Set(worker.permissions),
  };
}

function isToolPermittedByManifestStaticRules(
  toolName: string,
  manifestGuard: WorkerManifestToolGuard,
): boolean {
  if (toolName === MATERIALS_LIST_AND_READ_TOOL_NAME) {
    return true;
  }
  if (manifestGuard.pinnedDependencies.has(toolName)) {
    return true;
  }
  return manifestGuard.allowedOperations.some(
    (op) =>
      op === '*' ||
      op === toolName ||
      (op.endsWith('.*') && toolName.startsWith(op.slice(0, -1))),
  );
}

function isToolPermittedByWorkerManifest(
  toolName: string,
  manifestGuard: WorkerManifestToolGuard | null,
): boolean {
  if (manifestGuard === null) {
    return true;
  }
  return (
    isToolPermittedByManifestStaticRules(toolName, manifestGuard) ||
    manifestGuard.grantedPermissions.has(toolName)
  );
}

function appendStepScopedTools(
  baseTools: readonly McpToolDescriptor[],
  includeStepTools: boolean,
  hasSandboxRunner: boolean,
): McpToolDescriptor[] {
  if (!includeStepTools) {
    return [...baseTools];
  }
  const extraTools: McpToolDescriptor[] = [];
  if (!baseTools.some((tool) => tool.name === MATERIALS_LIST_AND_READ_TOOL_NAME)) {
    extraTools.push(MATERIALS_LIST_AND_READ_TOOL_DESCRIPTOR);
  }
  if (
    hasSandboxRunner &&
    !baseTools.some((tool) => tool.name === MEDIA_PROCESS_FILES_TOOL_NAME)
  ) {
    extraTools.push(MEDIA_PROCESS_FILES_TOOL_DESCRIPTOR);
  }
  return extraTools.length > 0 ? [...baseTools, ...extraTools] : [...baseTools];
}

interface VerifiedInheritedDeliverableEntry {
  readonly stepId: string;
  readonly stepTitle: string;
  readonly artifactId: string | null;
  readonly summary: string | null;
}

function formatVerifiedInheritedDeliverablesBlockWithSources(
  parentTaskId: string,
  verifiedEntries: readonly VerifiedInheritedDeliverableEntry[],
): {
  readonly block: string | null;
  readonly sources: readonly StepSourceEntry[];
} {
  if (verifiedEntries.length === 0) {
    return { block: null, sources: [] };
  }

  const lines: string[] = [
    '[INHERITED_PARENT_TASK_DELIVERABLES]',
    `Verified deliverables inherited from completed parent task (${parentTaskId}) (cite as [来源: parent_step:<stepId>]):`,
  ];
  const sources: StepSourceEntry[] = [];
  let totalChars = lines.join('\n').length;
  let includedCount = 0;

  for (const entry of verifiedEntries.slice(0, MAX_INHERITED_DELIVERABLES)) {
    const cleanTitle = entry.stepTitle.replace(/[\r\n\t\x00-\x1f]+/g, ' ').trim();
    const safeTitle =
      cleanTitle.length > MAX_INHERITED_DELIVERABLE_TITLE_CHARS
        ? `${cleanTitle.slice(0, MAX_INHERITED_DELIVERABLE_TITLE_CHARS - 1)}…`
        : cleanTitle;
    const cleanSummary =
      entry.summary !== null ? entry.summary.replace(/\s+/g, ' ').trim() : null;
    const boundedSummary =
      cleanSummary !== null && cleanSummary.length > MAX_INHERITED_DELIVERABLE_SUMMARY_CHARS
        ? `${cleanSummary.slice(0, MAX_INHERITED_DELIVERABLE_SUMMARY_CHARS - 1)}…`
        : cleanSummary;

    const metaLine = `- stepId=${entry.stepId} | stepTitle=${safeTitle}${
      entry.artifactId !== null ? ` | artifactId=${entry.artifactId}` : ''
    }`;
    const entryBlock =
      boundedSummary !== null ? `${metaLine}\n  summary: ${boundedSummary}` : metaLine;

    if (
      totalChars + entryBlock.length + 1 > MAX_INHERITED_DELIVERABLES_CHARS &&
      includedCount > 0
    ) {
      break;
    }

    const finalEntryBlock =
      totalChars + entryBlock.length + 1 > MAX_INHERITED_DELIVERABLES_CHARS
        ? `${entryBlock.slice(0, Math.max(64, MAX_INHERITED_DELIVERABLES_CHARS - totalChars - 2))}…`
        : entryBlock;

    lines.push(finalEntryBlock);
    totalChars += finalEntryBlock.length + 1;
    includedCount += 1;

    sources.push({
      kind: 'upstream_step',
      id: entry.stepId,
      title: safeTitle,
      sourceRef: `parent_step:${entry.stepId}`,
      artifactId: entry.artifactId,
      ...(boundedSummary !== null ? { excerptSummary: boundedSummary.slice(0, 200) } : {}),
    });
  }

  if (verifiedEntries.length > includedCount) {
    lines.push(
      `... (${verifiedEntries.length - includedCount} additional inherited parent deliverables omitted)`,
    );
  }

  return {
    block: lines.join('\n'),
    sources,
  };
}

function isTextOrDocumentAttachment(mediaKind: string, mimeType: string): boolean {
  if (mediaKind === 'document' || mediaKind === 'other') {
    return true;
  }
  const baseMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    baseMime.startsWith('text/') ||
    baseMime === 'application/json' ||
    baseMime === 'application/markdown' ||
    baseMime === 'application/csv'
  );
}

function formatLineNumberedText(
  rawText: string,
  maxChars: number,
): { readonly text: string; readonly lineCount: number; readonly truncated: boolean } {
  const normalized = rawText.replace(/\r\n/g, '\n');
  if (normalized.length === 0) {
    return { text: '', lineCount: 0, truncated: false };
  }
  const lines = normalized.split('\n');
  const outLines: string[] = [];
  let charCount = 0;
  let truncated = false;

  for (let i = 0; i < lines.length; i += 1) {
    const formattedLine = `L${i + 1}: ${lines[i] ?? ''}`;
    const additionLen = formattedLine.length + (outLines.length > 0 ? 1 : 0);
    if (charCount + additionLen > maxChars) {
      const remaining = maxChars - charCount - (outLines.length > 0 ? 1 : 0);
      if (remaining > 16) {
        outLines.push(`${formattedLine.slice(0, remaining - 1)}…`);
      }
      truncated = true;
      break;
    }
    outLines.push(formattedLine);
    charCount += additionLen;
  }

  return {
    text: outLines.join('\n'),
    lineCount: lines.length,
    truncated,
  };
}

function isCanaryScopePathCapability(capabilityRef: string): boolean {
  const trimmed = capabilityRef.trim();
  return (
    trimmed.startsWith('packages/') ||
    trimmed.startsWith('apps/') ||
    trimmed.endsWith('.ts') ||
    trimmed.endsWith('.tsx') ||
    trimmed.endsWith('.js')
  );
}

const MEDIA_PROCESS_FILES_TOOL_DESCRIPTOR: McpToolDescriptor = {
  name: MEDIA_PROCESS_FILES_TOOL_NAME,
  description:
    'Run ffmpeg/ffprobe/python3 on task media in an isolated offline container and save output files.',
  riskTier: 'T2',
  idempotent: false,
  inputSchema: {
    type: 'object',
    properties: {
      inputAttachmentIds: {
        type: 'array',
        items: { type: 'string', format: 'uuid' },
        maxItems: MAX_MEDIA_INPUT_FILES,
      },
      command: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: MAX_MEDIA_COMMAND_ARGS,
      },
      outputFiles: {
        type: 'array',
        maxItems: MAX_MEDIA_OUTPUT_FILES,
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            mimeType: { type: 'string' },
            filename: { type: 'string' },
            summary: { type: 'string' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
      timeoutMs: {
        type: 'integer',
        minimum: MIN_MEDIA_TIMEOUT_MS,
        maximum: MAX_MEDIA_TIMEOUT_MS,
      },
    },
    required: ['command'],
    additionalProperties: false,
  },
};

const MEDIA_OUTPUT_FILE_SPEC_SCHEMA = z
  .object({
    path: z.string().min(1).max(255),
    mimeType: z.string().trim().min(1).max(160).optional(),
    filename: z.string().trim().min(1).max(200).optional(),
    summary: z.string().trim().min(1).max(1_000).optional(),
  })
  .strict();

const MEDIA_PROCESS_FILES_ARGS_SCHEMA = z
  .object({
    inputAttachmentIds: z.array(z.string().uuid()).max(MAX_MEDIA_INPUT_FILES).default([]),
    command: z
      .array(
        z
          .string()
          .min(1)
          .max(16_384)
          .refine((arg) => !arg.includes('\0'), {
            message: 'command arguments must not contain null bytes',
          }),
      )
      .min(1)
      .max(MAX_MEDIA_COMMAND_ARGS),
    outputFiles: z.array(MEDIA_OUTPUT_FILE_SPEC_SCHEMA).max(MAX_MEDIA_OUTPUT_FILES).default([]),
    timeoutMs: z.number().int().optional(),
  })
  .strict();

function createMediaAbortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const message = typeof reason === 'string' && reason.length > 0 ? reason : 'Operation aborted';
  return new DOMException(message, 'AbortError');
}

function validateRelativeOutputPath(rawPath: string): void {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'outputFiles[].path must be a non-empty relative path');
  }
  if (rawPath.includes('\0') || rawPath.includes('\\') || rawPath.includes(':')) {
    throw new OpcError('VALIDATION_ERROR', `Invalid characters in outputFiles[].path: ${rawPath}`, {
      path: rawPath,
    });
  }
  if (rawPath.startsWith('/')) {
    throw new OpcError('VALIDATION_ERROR', `outputFiles[].path must be relative: ${rawPath}`, {
      path: rawPath,
    });
  }
  const segments = rawPath.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || FORBIDDEN_MEDIA_PATH_SEGMENTS.has(segment)) {
      throw new OpcError('VALIDATION_ERROR', `Unsafe segment in outputFiles[].path: ${rawPath}`, {
        path: rawPath,
        segment,
      });
    }
    if (/[. ]$/.test(segment)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Trailing dot or space not allowed in outputFiles[].path: ${rawPath}`,
        { path: rawPath, segment },
      );
    }
    const dotIdx = segment.indexOf('.');
    const baseName = dotIdx === -1 ? segment : segment.slice(0, dotIdx);
    if (WINDOWS_RESERVED_DEVICE_NAMES.test(baseName)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Reserved device name not allowed in outputFiles[].path: ${rawPath}`,
        { path: rawPath, segment },
      );
    }
  }
}

function sanitizeOriginalFilename(rawName: string, fallbackPrefix: string): string {
  const cleaned = posix
    .basename(rawName.replace(/\\/g, '/'))
    .replace(/[\0\r\n\t\x00-\x1f]/g, ' ')
    .trim()
    .slice(0, 200);
  return cleaned.length > 0 ? cleaned : `${fallbackPrefix}_file`;
}

function toSafeMediaFilename(rawName: string, fallbackPrefix: string): string {
  const baseOnly = posix.basename(rawName.replace(/\\/g, '/')).trim();
  const sanitizedChars = baseOnly.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/\.{2,}/g, '.');
  let candidate = sanitizedChars.replace(/^[._-]+/, '').replace(/[.]+$/, '');
  if (candidate.length === 0) {
    candidate = `${fallbackPrefix}_file`;
  }
  const dotIdx = candidate.indexOf('.');
  const stem = dotIdx === -1 ? candidate : candidate.slice(0, dotIdx);
  if (
    FORBIDDEN_MEDIA_PATH_SEGMENTS.has(candidate) ||
    WINDOWS_RESERVED_DEVICE_NAMES.test(stem) ||
    !/^[A-Za-z0-9]/.test(candidate)
  ) {
    candidate = `${fallbackPrefix}_${candidate}`;
  }
  if (candidate.length > 120) {
    const ext = posix.extname(candidate);
    if (ext.length > 1 && ext.length <= 20) {
      const maxStemLen = Math.max(1, 120 - ext.length);
      const trimmedStem = candidate.slice(0, maxStemLen).replace(/[.]+$/, '') || fallbackPrefix;
      candidate = `${trimmedStem}${ext}`;
    } else {
      candidate = candidate.slice(0, 120).replace(/[.]+$/, '') || `${fallbackPrefix}_file`;
    }
  }
  if (!SAFE_MEDIA_FILENAME_REGEX.test(candidate)) {
    return `${fallbackPrefix}_file`;
  }
  return candidate;
}

function allocateUniqueSafeFilename(
  rawName: string,
  used: Set<string>,
  fallbackPrefix: string,
): string {
  const baseCandidate = toSafeMediaFilename(rawName, fallbackPrefix);
  if (!used.has(baseCandidate)) {
    used.add(baseCandidate);
    return baseCandidate;
  }
  const ext = posix.extname(baseCandidate);
  const stem = ext.length > 0 ? baseCandidate.slice(0, -ext.length) : baseCandidate;
  for (let i = 2; i < 10_000; i += 1) {
    const suffix = `_${i}`;
    const maxStemLen = Math.max(1, 120 - ext.length - suffix.length);
    const trimmedStem = stem.slice(0, maxStemLen).replace(/[.]+$/, '') || fallbackPrefix;
    const nextCandidate = `${trimmedStem}${suffix}${ext}`;
    if (SAFE_MEDIA_FILENAME_REGEX.test(nextCandidate) && !used.has(nextCandidate)) {
      used.add(nextCandidate);
      return nextCandidate;
    }
  }
  throw new OpcError('VALIDATION_ERROR', 'Unable to allocate unique safe output filename');
}

async function readFileHeaderBytes(filePath: string, maxBytes = 512): Promise<Buffer> {
  const handle = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function isDangerousMimeType(mime: string | undefined): boolean {
  if (mime === undefined) {
    return false;
  }
  return (
    mime.includes('html') ||
    mime.includes('svg') ||
    mime.includes('javascript') ||
    mime.includes('ecmascript') ||
    mime.includes('xml') ||
    mime === 'text/vbscript' ||
    mime === 'application/x-shockwave-flash'
  );
}

function sniffMagicMediaMime(
  headerBytes: Buffer,
  ext: string,
  requestedMime: string | undefined,
): string | undefined {
  if (headerBytes.byteLength >= 8) {
    if (
      headerBytes[0] === 0x89 &&
      headerBytes[1] === 0x50 &&
      headerBytes[2] === 0x4e &&
      headerBytes[3] === 0x47 &&
      headerBytes[4] === 0x0d &&
      headerBytes[5] === 0x0a &&
      headerBytes[6] === 0x1a &&
      headerBytes[7] === 0x0a
    ) {
      return 'image/png';
    }
    if (headerBytes.subarray(0, 6).toString('ascii') === 'GIF87a' || headerBytes.subarray(0, 6).toString('ascii') === 'GIF89a') {
      return 'image/gif';
    }
    if (headerBytes.subarray(4, 8).toString('ascii') === 'ftyp') {
      return ext === '.m4a' || requestedMime === 'audio/mp4' ? 'audio/mp4' : 'video/mp4';
    }
  }
  if (
    headerBytes.byteLength >= 12 &&
    headerBytes.subarray(0, 4).toString('ascii') === 'RIFF'
  ) {
    const fourcc = headerBytes.subarray(8, 12).toString('ascii');
    if (fourcc === 'WEBP') {
      return 'image/webp';
    }
    if (fourcc === 'WAVE') {
      return 'audio/wav';
    }
  }
  if (headerBytes.byteLength >= 5 && headerBytes.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (
    headerBytes.byteLength >= 4 &&
    headerBytes[0] === 0x1a &&
    headerBytes[1] === 0x45 &&
    headerBytes[2] === 0xdf &&
    headerBytes[3] === 0xa3
  ) {
    return 'video/webm';
  }
  if (headerBytes.byteLength >= 4 && headerBytes.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (headerBytes.byteLength >= 3) {
    if (headerBytes[0] === 0xff && headerBytes[1] === 0xd8 && headerBytes[2] === 0xff) {
      return 'image/jpeg';
    }
    if (headerBytes.subarray(0, 3).toString('ascii') === 'ID3') {
      return 'audio/mpeg';
    }
  }
  if (
    headerBytes.byteLength >= 2 &&
    headerBytes[0] === 0xff &&
    ((headerBytes[1] ?? 0) & 0xe0) === 0xe0 &&
    (ext === '.mp3' || requestedMime === 'audio/mpeg')
  ) {
    return 'audio/mpeg';
  }
  return undefined;
}

function classifySafeMediaOutput(
  headerBytes: Buffer,
  requestedMimeType: string | undefined,
  filename: string,
): { readonly mimeType: string; readonly mediaKind: MediaKind } {
  const requestedMime = requestedMimeType?.split(';')[0]?.trim().toLowerCase();
  const ext = posix.extname(filename).toLowerCase();
  const headerText = headerBytes
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();

  const looksLikeActiveMarkup =
    headerText.startsWith('<!doctype') ||
    headerText.startsWith('<html') ||
    headerText.startsWith('<svg') ||
    headerText.startsWith('<script') ||
    headerText.startsWith('<?xml');

  if (
    looksLikeActiveMarkup ||
    DANGEROUS_MEDIA_EXTENSIONS.has(ext) ||
    isDangerousMimeType(requestedMime)
  ) {
    return { mimeType: 'application/octet-stream', mediaKind: 'other' };
  }

  const sniffedMime = sniffMagicMediaMime(headerBytes, ext, requestedMime);
  if (sniffedMime !== undefined) {
    if (
      requestedMime !== undefined &&
      Object.hasOwn(SAFE_MEDIA_MIME_KINDS, requestedMime) &&
      requestedMime !== 'application/octet-stream' &&
      SAFE_MEDIA_MIME_KINDS[requestedMime] === SAFE_MEDIA_MIME_KINDS[sniffedMime]
    ) {
      return {
        mimeType: requestedMime,
        mediaKind: SAFE_MEDIA_MIME_KINDS[requestedMime]!,
      };
    }
    return {
      mimeType: sniffedMime,
      mediaKind: SAFE_MEDIA_MIME_KINDS[sniffedMime] ?? 'other',
    };
  }

  if (requestedMime !== undefined && Object.hasOwn(SAFE_MEDIA_MIME_KINDS, requestedMime)) {
    return {
      mimeType: requestedMime,
      mediaKind: SAFE_MEDIA_MIME_KINDS[requestedMime]!,
    };
  }

  const extMime = Object.hasOwn(EXT_TO_SAFE_MEDIA_MIME, ext)
    ? EXT_TO_SAFE_MEDIA_MIME[ext]
    : undefined;
  if (extMime !== undefined) {
    return {
      mimeType: extMime,
      mediaKind: SAFE_MEDIA_MIME_KINDS[extMime] ?? 'other',
    };
  }

  return { mimeType: 'application/octet-stream', mediaKind: 'other' };
}

function parseMaxCompanyMediaBytes(optionValue: number | bigint | undefined): bigint {
  if (typeof optionValue === 'bigint') {
    return optionValue > 0n ? optionValue : DEFAULT_MAX_COMPANY_MEDIA_BYTES;
  }
  if (typeof optionValue === 'number') {
    return Number.isSafeInteger(optionValue) && optionValue > 0
      ? BigInt(optionValue)
      : DEFAULT_MAX_COMPANY_MEDIA_BYTES;
  }
  const rawEnv = process.env['OPC_MAX_COMPANY_MEDIA_BYTES']?.trim();
  if (rawEnv !== undefined && /^\d+$/.test(rawEnv)) {
    const parsed = BigInt(rawEnv);
    if (parsed > 0n) {
      return parsed;
    }
  }
  return DEFAULT_MAX_COMPANY_MEDIA_BYTES;
}

const EXTERNAL_PLATFORM_BROWSER_SAFETY_RULE =
  'If you use a browser tool and encounter a login screen, QR code, 2FA prompt, CAPTCHA, or anti-bot challenge, ' +
  'NEVER attempt to bypass CAPTCHA or guess credentials — stop immediately and either call prepare_action (requiresApproval=true) ' +
  'or complete with a clear summary asking the Founder to log in via the managed browser window. ' +
  'Before publishing public posts or modifying live external account settings, use prepare_action with requiresApproval=true.';

interface RawStepResultExcerptRow {
  readonly producer_principal_id: string;
  readonly output_json: unknown;
  readonly verification_notes: string | null;
  readonly artifact_id: string | null;
  readonly av_producer_principal_id: string | null;
  readonly av_storage_ref: string | null;
  readonly av_content_hash: string | null;
}

function isCanonicalArtifactStorageRef(storageRef: string, contentHash: string): boolean {
  if (!SHA256_HEX_REGEX.test(contentHash)) {
    return false;
  }
  return storageRef === `blobs/${contentHash.slice(0, 2)}/${contentHash}`;
}

function decodeBoundedUtf8(
  bytes: Uint8Array,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const truncated = bytes.byteLength > maxBytes;
  const slice = truncated ? bytes.subarray(0, maxBytes) : bytes;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  return {
    text: decoder.decode(slice),
    truncated,
  };
}

function extractStepSummary(outputJson: unknown): string | null {
  if (typeof outputJson !== 'object' || outputJson === null || Array.isArray(outputJson)) {
    return null;
  }
  const rec = outputJson as Record<string, unknown>;
  if (typeof rec['summary'] === 'string' && rec['summary'].trim().length > 0) {
    return rec['summary'].trim();
  }
  if (typeof rec['message'] === 'string' && rec['message'].trim().length > 0) {
    return rec['message'].trim();
  }
  return null;
}

function extractStepOutputText(outputJson: unknown): string | null {
  if (typeof outputJson !== 'object' || outputJson === null || Array.isArray(outputJson)) {
    return null;
  }
  const rec = outputJson as Record<string, unknown>;
  if (typeof rec['outputText'] === 'string' && rec['outputText'].trim().length > 0) {
    return rec['outputText'].trim();
  }
  return null;
}

async function readBoundedStepResultExcerpt(
  artifactStore: LocalArtifactStore | undefined,
  row: RawStepResultExcerptRow,
  maxBytes: number,
): Promise<{ readonly text: string; readonly truncated: boolean } | null> {
  if (
    artifactStore !== undefined &&
    row.artifact_id !== null &&
    row.av_storage_ref !== null &&
    row.av_content_hash !== null &&
    row.av_producer_principal_id !== null &&
    row.av_producer_principal_id === row.producer_principal_id &&
    isCanonicalArtifactStorageRef(row.av_storage_ref, row.av_content_hash)
  ) {
    try {
      const bytes = await artifactStore.readVerified(row.av_storage_ref, row.av_content_hash);
      const decoded = decodeBoundedUtf8(bytes, maxBytes);
      const trimmed = decoded.text.trim();
      if (trimmed.length > 0) {
        return { text: trimmed, truncated: decoded.truncated };
      }
    } catch {
      // Fall back to output_json text if artifact blob cannot be verified/read.
    }
  }

  const fallbackText = extractStepOutputText(row.output_json) ?? extractStepSummary(row.output_json);
  if (fallbackText === null) {
    return null;
  }
  const decoded = decodeBoundedUtf8(Buffer.from(fallbackText, 'utf8'), maxBytes);
  const trimmed = decoded.text.trim();
  return trimmed.length > 0 ? { text: trimmed, truncated: decoded.truncated } : null;
}

function buildMcpToolCatalogBlock(tools: readonly McpToolDescriptor[]): string | null {
  if (tools.length === 0) {
    return null;
  }

  const prioritized = [...tools].sort((a, b) => {
    const aExternal = a.name.startsWith('mcp.') ? 0 : 1;
    const bExternal = b.name.startsWith('mcp.') ? 0 : 1;
    if (aExternal !== bExternal) {
      return aExternal - bExternal;
    }
    return a.name.localeCompare(b.name);
  });

  const selected = prioritized.slice(0, MAX_MCP_TOOL_CATALOG_ITEMS);
  const lines: string[] = [
    '[AVAILABLE_MCP_TOOLS]',
    'Callable tools for {"type":"call_tool","toolName":"<name>","args":{...}}:',
  ];

  for (const tool of selected) {
    const compactDesc = tool.description.replace(/\s+/g, ' ').trim();
    const desc =
      compactDesc.length > MAX_MCP_TOOL_DESCRIPTION_CHARS
        ? `${compactDesc.slice(0, MAX_MCP_TOOL_DESCRIPTION_CHARS - 1)}…`
        : compactDesc;
    const rawProps = tool.inputSchema['properties'];
    const propKeys =
      typeof rawProps === 'object' && rawProps !== null && !Array.isArray(rawProps)
        ? Object.keys(rawProps).slice(0, 12)
        : [];
    const argsPart = propKeys.length > 0 ? ` | args={${propKeys.join(', ')}}` : '';
    lines.push(`- ${tool.name} [${tool.riskTier}${argsPart}]: ${desc}`);
  }

  if (tools.length > selected.length) {
    lines.push(`... (${tools.length - selected.length} additional tools omitted)`);
  }

  lines.push(`EXTERNAL PLATFORM & BROWSER SAFETY RULE: ${EXTERNAL_PLATFORM_BROWSER_SAFETY_RULE}`);
  return lines.join('\n');
}

interface VerifiedReleaseExecutionBinding {
  readonly selectedTarget: 'CANDIDATE' | 'BASELINE';
  readonly scopeRef: string;
  readonly rolloutId: string | null;
  readonly workerEpoch: number | null;
  readonly proposalId: string | null;
  readonly executedReleaseHash: string | null;
  readonly executedArtifactRef: string | null;
  readonly executedArtifactSha256: string | null;
  readonly verifiedArtifactContent: string | null;
}

function sha256BytesHex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildControlledReleaseDirective(binding: VerifiedReleaseExecutionBinding): string {
  const headerLines = [
    '[CONTROLLED_RELEASE_EXECUTION_BINDING]',
    `target=${binding.selectedTarget}`,
    `scopeRef=${binding.scopeRef}`,
    `executedReleaseHash=${binding.executedReleaseHash ?? 'none'}`,
    `executedArtifactRef=${binding.executedArtifactRef ?? 'none'}`,
    `executedArtifactSha256=${binding.executedArtifactSha256 ?? 'none'}`,
  ];
  if (binding.verifiedArtifactContent === null) {
    return headerLines.join('\n');
  }
  const excerpt =
    binding.verifiedArtifactContent.length > MAX_VERIFIED_ARTIFACT_CONTEXT_CHARS
      ? binding.verifiedArtifactContent.slice(0, MAX_VERIFIED_ARTIFACT_CONTEXT_CHARS)
      : binding.verifiedArtifactContent;
  return [
    ...headerLines,
    `--- BEGIN VERIFIED RELEASE ARTIFACT (${binding.verifiedArtifactContent.length} chars) ---`,
    excerpt,
    '--- END VERIFIED RELEASE ARTIFACT ---',
  ].join('\n');
}

async function verifyBoundArtifactInStore(
  artifactStore: LocalArtifactStore,
  artifactRef: string,
  expectedSha256: string,
): Promise<Uint8Array> {
  const bytes = await artifactStore.readVerified(artifactRef, expectedSha256);
  const actualSha = sha256BytesHex(bytes);
  if (actualSha !== expectedSha256.toLowerCase()) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Release artifact SHA-256 mismatch against attested hash (tampering detected)',
      {
        artifactRef,
        expectedSha256,
        actualSha256: actualSha,
      },
    );
  }
  return bytes;
}

function buildBindingGatewayMetadata(binding: VerifiedReleaseExecutionBinding): Record<string, string> {
  return {
    canaryTarget: binding.selectedTarget,
    scopeRef: binding.scopeRef,
    ...(binding.executedReleaseHash !== null
      ? { executedReleaseHash: binding.executedReleaseHash }
      : {}),
    ...(binding.executedArtifactRef !== null
      ? { executedArtifactRef: binding.executedArtifactRef }
      : {}),
    ...(binding.executedArtifactSha256 !== null
      ? { executedArtifactSha256: binding.executedArtifactSha256 }
      : {}),
    ...(binding.rolloutId !== null ? { canaryRolloutId: binding.rolloutId } : {}),
    ...(binding.workerEpoch !== null ? { canaryWorkerEpoch: String(binding.workerEpoch) } : {}),
    ...(binding.proposalId !== null ? { canaryProposalId: binding.proposalId } : {}),
  };
}

function createArtifactBoundModelGateway(
  delegate: ModelGatewayPort,
  artifactStore: LocalArtifactStore,
  binding: VerifiedReleaseExecutionBinding,
): ModelGatewayPort {
  const bindingMetadata = buildBindingGatewayMetadata(binding);
  const directive = buildControlledReleaseDirective(binding);

  return {
    describe: () => delegate.describe(),
    ...(delegate.listModels !== undefined ? { listModels: () => delegate.listModels!() } : {}),
    async *invokeStream(
      req: ModelInvokeRequest,
      signal?: AbortSignal,
    ): AsyncIterable<ModelStreamEvent> {
      if (binding.executedArtifactRef !== null && binding.executedArtifactSha256 !== null) {
        await verifyBoundArtifactInStore(
          artifactStore,
          binding.executedArtifactRef,
          binding.executedArtifactSha256,
        );
      }

      const messagesWithReleaseBinding: ModelMessage[] =
        req.messages.length > 0 && req.messages[0]!.role === 'system'
          ? [
              {
                ...req.messages[0]!,
                content: `${directive}\n\n${req.messages[0]!.content}`,
              },
              ...req.messages.slice(1),
            ]
          : [{ role: 'system', content: directive }, ...req.messages];

      const boundReq: ModelInvokeRequest = {
        ...req,
        messages: messagesWithReleaseBinding,
        metadata: {
          ...(req.metadata ?? {}),
          ...bindingMetadata,
        },
      };

      for await (const event of delegate.invokeStream(boundReq, signal)) {
        yield event;
      }
    },
  };
}

function formatMicroUsdDigits(amount: bigint): string {
  return amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function createArtifactBoundMcpGateway(
  delegate: HarnessMcpGatewayPort,
  artifactStore: LocalArtifactStore,
  binding: VerifiedReleaseExecutionBinding,
): HarnessMcpGatewayPort {
  const bindingMetadata = buildBindingGatewayMetadata(binding);

  return {
    listTools: () => delegate.listTools(),
    ...(typeof delegate.isDeterministicReadOnlyTool === 'function'
      ? {
          isDeterministicReadOnlyTool: (toolName: string): boolean =>
            delegate.isDeterministicReadOnlyTool!(toolName),
        }
      : {}),
    ...(typeof delegate.managesOwnLeaseKeepalive === 'function'
      ? {
          managesOwnLeaseKeepalive: (toolName: string): boolean =>
            delegate.managesOwnLeaseKeepalive!(toolName),
        }
      : {}),
    callTool: async (
      req: McpToolCallRequest,
      signal?: AbortSignal,
    ): Promise<McpToolCallResult> => {
      if (binding.executedArtifactRef !== null && binding.executedArtifactSha256 !== null) {
        await verifyBoundArtifactInStore(
          artifactStore,
          binding.executedArtifactRef,
          binding.executedArtifactSha256,
        );
      }
      return await delegate.callTool(
        {
          ...req,
          metadata: {
            ...(req.metadata ?? {}),
            ...bindingMetadata,
          },
        },
        signal,
      );
    },
  };
}

/**
 * Production hexagonal bridge mapping `@opc/runtime`'s narrow `RuntimeKernelPort`
 * onto `@opc/kernel`'s PostgreSQL-backed `CommandBus` services.
 */
export function createKernelRuntimePort(deps: {
  readonly bus: CommandBus;
  readonly defaultReconcilerPrincipalId?: PrincipalId;
  readonly defaultThreadId?: string | null;
  readonly canaryContext?: {
    readonly rolloutId?: string | null;
    readonly workerEpoch?: number | null;
    readonly executedReleaseHash?: string | null;
    readonly executedArtifactRef?: string | null;
    readonly canaryProposalId?: string | null;
  };
}): RuntimeKernelPort {
  return {
    async claimStep(input: KernelClaimStepInput): Promise<KernelClaimStepResult> {
      const ctx = deps.canaryContext;
      const hasCanaryFencing =
        ctx?.rolloutId !== undefined &&
        ctx.rolloutId !== null &&
        ctx.workerEpoch !== undefined &&
        ctx.workerEpoch !== null;
      const execResult = await claimStep(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        stepId: input.stepId,
        idempotencyKey: input.idempotencyKey,
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
        ...(input.claimMode !== undefined ? { claimMode: input.claimMode } : {}),
        ...(input.expectedPlanVersion !== undefined
          ? { expectedPlanVersion: input.expectedPlanVersion }
          : {}),
        ...(input.expectedStepVersion !== undefined
          ? { expectedStepVersion: input.expectedStepVersion }
          : {}),
        ...(hasCanaryFencing
          ? {
              canaryRolloutId: ctx.rolloutId!,
              canaryWorkerEpoch: ctx.workerEpoch!,
            }
          : {}),
        ...(ctx?.executedReleaseHash !== undefined
          ? { executedReleaseHash: ctx.executedReleaseHash }
          : {}),
        ...(ctx?.executedArtifactRef !== undefined
          ? { executedArtifactRef: ctx.executedArtifactRef }
          : {}),
        ...(ctx?.canaryProposalId !== undefined
          ? { canaryProposalId: ctx.canaryProposalId }
          : {}),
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
        throw new OpcError('INVALID_STATE_TRANSITION', `Unexpected step outcome kind: ${execResult.result.kind}`);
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
        ...(input.markExecutionStarted !== undefined
          ? { markExecutionStarted: input.markExecutionStarted }
          : {}),
      });
      if (execResult.result.kind !== 'heartbeat') {
        throw new OpcError('INVALID_STATE_TRANSITION', `Unexpected step outcome kind: ${execResult.result.kind}`);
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
        throw new OpcError('INVALID_STATE_TRANSITION', `Unexpected step outcome kind: ${execResult.result.kind}`);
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
        throw new OpcError('INVALID_STATE_TRANSITION', `Unexpected step outcome kind: ${execResult.result.kind}`);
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

    async cancelQueuedTicket(
      input: KernelCancelQueuedTicketInput,
    ): Promise<KernelCancelQueuedTicketResult> {
      const execResult = await cancelQueuedTicket(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        ticketId: input.ticketId,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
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
      if (actorPrincipalId === undefined) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'releaseOrObserveTicket requires actorPrincipalId or defaultReconcilerPrincipalId',
        );
      }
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

    async submitClarificationRequest(
      input: KernelSubmitClarificationInput,
    ): Promise<KernelSubmitClarificationResult> {
      const effectiveThreadId = input.threadId !== undefined ? input.threadId : deps.defaultThreadId;
      const execResult = await submitStepOutcome(deps.bus, {
        kind: 'request_clarification',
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
        ...(effectiveThreadId !== undefined ? { threadId: effectiveThreadId } : {}),
        question: input.question,
        rationale: input.rationale,
        ...(input.options !== undefined ? { options: input.options } : {}),
        ...(input.requiredMaterials !== undefined
          ? { requiredMaterials: input.requiredMaterials }
          : {}),
        ...(input.resumeHint !== undefined ? { resumeHint: input.resumeHint } : {}),
        correlationKey: input.correlationKey,
        ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
        ...(input.checkpointPayload !== undefined
          ? { checkpointPayload: input.checkpointPayload }
          : {}),
        ...(input.checkpointArtifactId !== undefined
          ? { checkpointArtifactId: input.checkpointArtifactId }
          : {}),
      });
      if (execResult.result.kind !== 'request_clarification') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Unexpected step outcome kind: ${execResult.result.kind}`,
        );
      }
      return {
        clarificationId: execResult.result.clarificationId,
        waitId: execResult.result.waitId,
        waitState: execResult.result.waitState,
        stepStatus: execResult.result.stepStatus,
        runStatus: execResult.result.runStatus,
        correlationKey: execResult.result.correlationKey,
        checkpointId: execResult.result.checkpointId,
      };
    },

    async getActionIntent(input: KernelGetActionIntentInput): Promise<KernelActionIntentView> {
      const execResult = await getActionIntent(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        actionIntentId: input.actionIntentId,
      });
      const r = execResult.result;
      return {
        actionIntentId: r.actionIntentId,
        capabilityRef: r.capabilityRef,
        businessKey: r.businessKey,
        params: r.params,
        status: r.status,
        requiresApproval: r.requiresApproval,
        latestApprovalId: r.latestApprovalId ?? null,
        latestApprovalStatus: r.latestApprovalStatus ?? null,
        attempts: r.attempts.map((a) => ({
          dispatchAttemptId: a.dispatchAttemptId,
          attemptNo: a.attemptNo,
          status: a.status,
          leaseId: a.leaseId,
          approvalId: a.approvalId,
        })),
      };
    },

    async commitAction(input: KernelCommitActionInput): Promise<KernelCommitActionResult> {
      const res = await commitAction(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        actionIntentId: input.actionIntentId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
        ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
      });
      return {
        actionIntentId: res.result.actionIntentId,
        dispatchAttemptId: res.result.dispatchAttemptId,
        attemptNo: res.result.attemptNo,
        approvalStatus: res.result.approvalStatus,
        intentStatus: res.result.intentStatus,
        replayed: res.replayed,
      };
    },

    async markAttemptHandoff(
      input: KernelMarkAttemptHandoffInput,
    ): Promise<KernelMarkAttemptHandoffResult> {
      const res = await markAttemptHandoff(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        dispatchAttemptId: input.dispatchAttemptId,
        leaseId: input.leaseId,
        fencingEpoch: input.fencingEpoch,
      });
      return {
        dispatchAttemptId: res.result.dispatchAttemptId,
        attemptStatus: res.result.attemptStatus,
        intentStatus: res.result.intentStatus,
        replayed: res.replayed,
      };
    },

    async recordAttemptOutcome(
      input: KernelRecordAttemptOutcomeInput,
    ): Promise<KernelRecordAttemptOutcomeResult> {
      const res = await recordAttemptOutcome(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        dispatchAttemptId: input.dispatchAttemptId,
        outcome: input.outcome,
        ...(input.leaseId !== undefined ? { leaseId: input.leaseId } : {}),
        ...(input.fencingEpoch !== undefined ? { fencingEpoch: input.fencingEpoch } : {}),
        ...(input.providerAccount !== undefined ? { providerAccount: input.providerAccount } : {}),
        ...(input.receiptKey !== undefined ? { receiptKey: input.receiptKey } : {}),
        ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
        ...(input.errorDetail !== undefined ? { errorDetail: input.errorDetail } : {}),
      });
      return {
        dispatchAttemptId: res.result.dispatchAttemptId,
        attemptStatus: res.result.attemptStatus,
        intentStatus: res.result.intentStatus,
        replayed: res.replayed,
      };
    },

    async recordHandedOffAttemptUnknown(
      input: KernelRecordHandedOffAttemptUnknownInput,
    ): Promise<KernelRecordAttemptOutcomeResult> {
      const res = await recordHandedOffAttemptUnknown(deps.bus, {
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        dispatchAttemptId: input.dispatchAttemptId,
        ...(input.errorDetail !== undefined ? { errorDetail: input.errorDetail } : {}),
      });
      return {
        dispatchAttemptId: res.result.dispatchAttemptId,
        attemptStatus: res.result.attemptStatus,
        intentStatus: res.result.intentStatus,
        replayed: res.replayed,
      };
    },
  };
}

export interface BackgroundRuntimeOptions {
  readonly enabled?: boolean;
  readonly autoStart?: boolean;
  readonly pollIntervalMs?: number;
  readonly maxStepsPerTick?: number;
  readonly maxConcurrentSteps?: number;
  readonly stepAgingIntervalSeconds?: number;
  readonly proactiveScanBatchSize?: number;
  readonly enableOrgTtlSweeps?: boolean;
  readonly enableProactiveScanner?: boolean;
  readonly enableAttentionRouting?: boolean;
  readonly enableCanaryTelemetryWriteback?: boolean;
  readonly enableMultiTenantFairness?: boolean;
  readonly maxScanCycleDeferredSteps?: number;
  readonly allowedDataRegions?: readonly string[];
  readonly profileCandidates?: readonly ExecutionProfileCandidate[];
  readonly webhookSubscriptionPurpose?: string;
  readonly mediaSandboxImage?: string;
  readonly maxCompanyMediaBytes?: number | bigint;
  readonly canaryModelGateway?: ModelGatewayPort;
  readonly actionAdapter?: ExternalActionAdapterPort;
  readonly attentionRecipientByCompany?: Readonly<Record<string, PrincipalId>>;
  readonly onLaneError?: (lane: 'housekeeping' | 'steps', error: unknown) => void;
  readonly onCanaryRouteResolved?: (
    resolution: CanaryRuntimeTargetResolution,
    stepId: string,
  ) => void;
}

export interface OpcServerBackgroundRuntimeDeps {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly artifactStore?: LocalArtifactStore;
  readonly embeddingProvider?: EmbeddingProviderPort;
  readonly modelGateway?: ModelGatewayPort;
  readonly mcpGateway?: McpGatewayPort;
  readonly notifier?: WebhookNotificationAdapter;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly actionAdapter?: ExternalActionAdapterPort;
  readonly options?: BackgroundRuntimeOptions;
}

export interface BackgroundHousekeepingTickSummary {
  readonly wokenWaits: number;
  readonly expiredWaits: number;
  readonly promotedTickets: number;
  readonly deliveredWebhooks: number;
  readonly expiredMailboxMessages: number;
  readonly expiredHandoffs: number;
  readonly scannedProactiveMissions: number;
  readonly errors: readonly string[];
}

export interface BackgroundStepsTickSummary {
  readonly executedSteps: number;
  readonly enqueuedAttentionItems: number;
  readonly recordedCanaryTelemetry: number;
  readonly errors: readonly string[];
}

export interface BackgroundTickSummary {
  readonly wokenWaits: number;
  readonly expiredWaits: number;
  readonly promotedTickets: number;
  readonly deliveredWebhooks: number;
  readonly executedSteps: number;
  readonly expiredMailboxMessages: number;
  readonly expiredHandoffs: number;
  readonly scannedProactiveMissions: number;
  readonly enqueuedAttentionItems: number;
  readonly recordedCanaryTelemetry: number;
  readonly errors: readonly string[];
}

interface RawReadyStepCandidate {
  readonly company_id: string;
  readonly task_id: string;
  readonly task_priority: number | string;
  readonly effective_priority: string;
  readonly fair_rank: string;
  readonly tenant_last_serviced_us: string;
  readonly is_due_reconsider: boolean;
  readonly step_created_at_raw: string;
  readonly task_org_id: string | null;
  readonly created_by_principal_id: string;
  readonly task_title: string;
  readonly task_goal: string;
  readonly task_acceptance_criteria: unknown;
  readonly task_business_scope: string | null;
  readonly task_plan_version: number;
  readonly task_metadata_json: unknown;
  readonly step_id: string;
  readonly step_key: string;
  readonly step_title: string;
  readonly step_capability_ref: string | null;
  readonly step_status: string;
  readonly step_version: number | string;
  readonly execution_tier: string;
  readonly assigned_principal_id: string | null;
  readonly step_envelope_id: string | null;
  readonly task_envelope_id: string | null;
  readonly step_plan_version: number;
  readonly required_capabilities_json: unknown;
  readonly required_role_ref: string | null;
  readonly fallback_policy: string;
  readonly acceptance_criteria_json: unknown;
  readonly input_json: unknown;
  readonly blocked_reason: string | null;
}

interface CandidateScanCursor {
  readonly fairRank: bigint;
  readonly tenantLastServicedUs: bigint;
  readonly isDueReconsider: boolean;
  readonly basePriority: bigint;
  readonly createdAtIso: string;
  readonly stepId: string;
}

interface ScanCycleDeferredCandidateMeta {
  readonly companyId: string;
  readonly basePriority: bigint;
  readonly createdAtIso: string;
  readonly stepId: string;
  readonly rejectedAtTickIso: string;
  readonly fromDueReconsider: boolean;
}

interface ScanCycleDeferredEntry extends ScanCycleDeferredCandidateMeta {
  readonly expiresAtMs: number;
  ticksRemaining: number;
}

interface ScanCycleOverflowFloor {
  readonly basePriority: bigint;
  readonly createdAtIso: string;
  readonly stepId: string;
  readonly snapshotCreatedAtIso: string;
  readonly expiresAtMs: number;
  ticksRemaining: number;
}

function parseIsoTimestampUs(iso: string): bigint {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(iso);
  if (match === null) {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? BigInt(ms) * 1_000n : 0n;
  }
  const baseMs = Date.parse(`${match[1]!}${match[3]!}`);
  if (!Number.isFinite(baseMs)) {
    return 0n;
  }
  const frac = (match[2] ?? '').slice(0, 6).padEnd(6, '0');
  return BigInt(baseMs) * 1_000n + BigInt(frac);
}

function compareIsoTimestamps(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const aUs = parseIsoTimestampUs(a);
  const bUs = parseIsoTimestampUs(b);
  if (aUs < bUs) {
    return -1;
  }
  if (aUs > bUs) {
    return 1;
  }
  return 0;
}

function computeEffectivePriorityAtTick(
  basePriority: bigint,
  createdAtIso: string,
  tickNowUs: bigint,
  stepAgingIntervalSeconds: number,
): bigint {
  if (stepAgingIntervalSeconds <= 0) {
    return basePriority;
  }
  const createdAtUs = parseIsoTimestampUs(createdAtIso);
  if (tickNowUs <= createdAtUs) {
    return basePriority;
  }
  const agingIntervalUs = BigInt(stepAgingIntervalSeconds) * 1_000_000n;
  return basePriority + (tickNowUs - createdAtUs) / agingIntervalUs;
}

function compareIntraCompanyScanOrder(
  a: { readonly basePriority: bigint; readonly createdAtIso: string; readonly stepId: string },
  b: { readonly basePriority: bigint; readonly createdAtIso: string; readonly stepId: string },
  tickNowUs: bigint,
  stepAgingIntervalSeconds: number,
): number {
  const aEff = computeEffectivePriorityAtTick(
    a.basePriority,
    a.createdAtIso,
    tickNowUs,
    stepAgingIntervalSeconds,
  );
  const bEff = computeEffectivePriorityAtTick(
    b.basePriority,
    b.createdAtIso,
    tickNowUs,
    stepAgingIntervalSeconds,
  );
  if (aEff !== bEff) {
    return aEff > bEff ? -1 : 1;
  }
  const createdCmp = compareIsoTimestamps(a.createdAtIso, b.createdAtIso);
  if (createdCmp !== 0) {
    return createdCmp;
  }
  const aId = a.stepId.toLowerCase();
  const bId = b.stepId.toLowerCase();
  if (aId < bId) {
    return -1;
  }
  if (aId > bId) {
    return 1;
  }
  return 0;
}

type ReadyStepDispatchOutcome =
  | 'executed'
  | 'setup_parked'
  | 'preflight_rejected'
  | 'conflict_cas'
  | 'already_active';

interface StepTickMutableCounters {
  enqueuedAttentionItems: number;
  recordedCanaryTelemetry: number;
}

interface LoadedActiveSkill {
  readonly capabilityId: string;
  readonly slug: string;
  readonly version: number;
  readonly instructions: string;
}

interface AppliedCognitiveRagConfig {
  readonly rrfK: number | null;
  readonly maxRetrievalRounds: number;
  readonly effectiveRetrievalRounds: number;
  readonly useReranker: boolean;
  readonly contextTokenBudget: number | null;
  readonly combinedTokenBudget: number;
  readonly maxMemoryHits: number;
  readonly maxExperienceHits: number;
}

interface AppliedCognitiveStrategyConfig {
  readonly profileId: string;
  readonly ragConfig: Record<string, unknown>;
  readonly reasoningEffort: string;
  readonly verificationTier: string;
  readonly capabilities: Record<string, unknown>;
  readonly ragConfigApplied: AppliedCognitiveRagConfig;
}

interface EligibleWorkerCandidate {
  readonly principal_id: string;
  readonly kind: 'agent' | 'service';
  readonly name: string;
  readonly org_id: string | null;
  readonly manifest_version_id: string | null;
  readonly manifest_state: string | null;
  readonly manifest_key: string | null;
  readonly allowed_operations_json: unknown;
  readonly pinned_dependencies_json: unknown;
  readonly compiled_spec_json: unknown;
  readonly role_ref: string | null;
  readonly mission_ref: string | null;
  readonly blueprint_spec_json: unknown;
  readonly home_org_id: string | null;
  readonly permissions: readonly string[];
  readonly active_lease_count: number;
}

type ExecutorSelectionOutcome =
  | {
      readonly qualified: true;
      readonly worker: EligibleWorkerCandidate;
      readonly selectionReason: string;
      readonly roleContextBlock: string | null;
    }
  | {
      readonly qualified: false;
      readonly blockedCode: string;
      readonly blockedNextAction: string;
      readonly selectionReason: string;
    };

interface StepSourceEntry {
  readonly kind: 'attachment' | 'memory' | 'upstream_step' | 'clarification' | 'execution_rag';
  readonly id: string;
  readonly title: string;
  readonly sourceRef?: string;
  readonly factKey?: string | null;
  readonly version?: number;
  readonly timestampIso?: string;
  readonly validFromIso?: string;
  readonly scopeRef?: string;
  readonly ownerPrincipalId?: string;
  readonly mimeType?: string;
  readonly direction?: string;
  readonly stepKey?: string;
  readonly resultId?: string | null;
  readonly artifactId?: string | null;
  readonly excerptSummary?: string | null;
}

interface AutomatedAcceptanceCheck {
  readonly criterion: string;
  readonly kind: 'non_empty' | 'citations' | 'dimensions' | 'tool_output' | 'subjective';
  readonly status: 'AUTO_PASSED' | 'FAILED' | 'NEEDS_USER_REVIEW';
  readonly detail: string;
}

interface StepDiagnosticWriteInput {
  readonly companyId: CompanyId;
  readonly taskId: string;
  readonly stepId: string;
  readonly runId: string | null;
  readonly planVersion: number;
  readonly executorPrincipalId: string | null;
  readonly executorRoleRef: string | null;
  readonly executorManifestVersionId: string | null;
  readonly selectionReason: string;
  readonly blockedCode: string | null;
  readonly blockedNextAction: string | null;
  readonly strategy: Record<string, unknown>;
  readonly sources: readonly StepSourceEntry[];
  readonly acceptanceChecks: readonly AutomatedAcceptanceCheck[];
  readonly limitations: readonly string[];
}

interface AuthorizedMaterialRow {
  readonly id: string;
  readonly safe_filename: string;
  readonly original_filename: string;
  readonly media_kind: string;
  readonly mime_type: string;
  readonly byte_length: string | number | bigint;
  readonly direction: string;
  readonly storage_ref: string;
  readonly content_hash: string;
  readonly created_at_iso: string;
}

function formatGoalAcceptance(
  taskGoal: string,
  taskTitle: string,
  rawTaskCriteria: unknown,
  rawStepCriteria?: unknown,
): string {
  const baseGoal = taskGoal || taskTitle;
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const list of [rawStepCriteria, rawTaskCriteria]) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const item of list) {
      if (typeof item !== 'string') {
        continue;
      }
      const trimmed = item.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        combined.push(trimmed);
      }
    }
  }
  if (combined.length === 0) {
    return baseGoal;
  }
  const formattedCriteria = combined.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
  const section = `Acceptance Criteria:\n${formattedCriteria}`;
  return baseGoal.length > 0 ? `${baseGoal}\n\n${section}` : section;
}

interface RawWebhookSubscriptionRow {
  readonly company_id: string;
  readonly id: string;
  readonly principal_id: string;
  readonly generation: string | number;
  readonly scope_ref: string;
}

function mapOutboxEventToNotificationKind(
  eventType: string,
  payload: Record<string, unknown>,
): NotificationEventKind {
  if (eventType === 'company.stopped') {
    return 'company_stopped';
  }
  if (eventType === 'budget.frozen' || eventType === 'budget.overspent') {
    return 'budget_frozen';
  }
  if (eventType === 'action.prepared' && payload['requiresApproval'] === true) {
    return 'approval_requested';
  }
  return 'alert_summary';
}

function buildUnavailableModelGateway(): ModelGatewayPort {
  return {
    describe: () => ({
      providerId: 'unconfigured',
      modelId: 'none',
      supportsStreaming: false,
      supportsToolCalls: false,
      supportsJsonMode: false,
      maxContextTokens: 0,
      maxOutputTokens: 0,
    }),
    async *invokeStream() {
      throw new OpcError(
        'VALIDATION_ERROR',
        'No ModelGatewayPort configured for non-T0 background step execution (set OPC_MODEL_BASE_URL)',
      );
    },
  };
}

function clampInt(value: number, min: number, max: number): number {
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}

function isDeterministicAutoVerifyTier(tier: string | null | undefined): boolean {
  if (tier === undefined || tier === null) {
    return true;
  }
  const trimmed = tier.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return /^(t0|t0_deterministic|deterministic|auto)$/i.test(trimmed);
}

function scopeMatchesAllowedPattern(scope: string, allowedPattern: string): boolean {
  if (allowedPattern === '*') {
    return true;
  }
  if (allowedPattern === scope) {
    return true;
  }
  if (allowedPattern.endsWith('.*')) {
    const prefix = allowedPattern.slice(0, -1);
    return scope.startsWith(prefix) && scope.length > prefix.length;
  }
  return false;
}

function extractLexicalTokens(text: string): Set<string> {
  const normalized = text.toLowerCase();
  const tokens = new Set<string>();
  const matches = normalized.match(/[a-z0-9_]{2,}|[\u4e00-\u9fff]+/g);
  if (matches !== null) {
    for (const token of matches) {
      tokens.add(token);
      if (/^[\u4e00-\u9fff]{2,}$/.test(token)) {
        for (let i = 0; i < token.length - 1; i += 1) {
          tokens.add(token.slice(i, i + 2));
        }
      }
    }
  }
  return tokens;
}

function countLexicalOverlap(queryTokens: ReadonlySet<string>, text: string): number {
  if (queryTokens.size === 0 || text.trim().length === 0) {
    return 0;
  }
  const docTokens = extractLexicalTokens(text);
  let overlap = 0;
  for (const token of queryTokens) {
    if (docTokens.has(token)) {
      overlap += 1;
    }
  }
  return overlap;
}

function extractInputKeywords(inputJson: unknown): string {
  if (!isPlainRecord(inputJson)) {
    return '';
  }
  const parts: string[] = [];
  for (const [key, value] of Object.entries(inputJson)) {
    if (typeof value === 'string' && value.trim().length > 0) {
      parts.push(`${key} ${value.trim()}`);
    } else if (Array.isArray(value)) {
      const strs = extractStringArray(value);
      if (strs.length > 0) {
        parts.push(`${key} ${strs.join(' ')}`);
      }
    }
    if (parts.join(' ').length >= 240) {
      break;
    }
  }
  return parts.join(' ').slice(0, 240).trim();
}

function truncateTextToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || text.length === 0) {
    return '';
  }
  if (defaultEstimateTokens(text) <= maxTokens) {
    return text;
  }
  const codePoints = Array.from(text);
  if (codePoints.length === 0) {
    return '';
  }
  const ellipsis = '…';
  if (defaultEstimateTokens(`${codePoints[0]!}${ellipsis}`) <= maxTokens) {
    let lo = 1;
    let hi = codePoints.length - 1;
    let best = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = `${codePoints.slice(0, mid).join('')}${ellipsis}`;
      if (defaultEstimateTokens(candidate) <= maxTokens) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return `${codePoints.slice(0, best).join('')}${ellipsis}`;
  }

  let lo = 1;
  let hi = codePoints.length;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = codePoints.slice(0, mid).join('');
    if (defaultEstimateTokens(candidate) <= maxTokens) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best > 0 ? codePoints.slice(0, best).join('') : '';
}

function parseAppliedCognitiveRagConfig(
  rawRagConfig: unknown,
): AppliedCognitiveRagConfig {
  const rec = isPlainRecord(rawRagConfig) ? rawRagConfig : {};
  const rawRrfK = rec['rrfK'];
  const rrfK =
    typeof rawRrfK === 'number' && Number.isInteger(rawRrfK) && rawRrfK > 0 ? rawRrfK : null;
  const rawMaxRounds = rec['maxRetrievalRounds'];
  const maxRetrievalRounds =
    typeof rawMaxRounds === 'number' && Number.isInteger(rawMaxRounds) && rawMaxRounds >= 0
      ? rawMaxRounds
      : 1;
  const effectiveRetrievalRounds = Math.min(maxRetrievalRounds, MAX_COGNITIVE_RAG_RETRIEVAL_ROUNDS);
  const useReranker = rec['useReranker'] === true;
  const rawTokenBudget = rec['contextTokenBudget'];
  const contextTokenBudget =
    typeof rawTokenBudget === 'number' && Number.isInteger(rawTokenBudget) && rawTokenBudget >= 0
      ? rawTokenBudget
      : null;
  const combinedTokenBudget =
    contextTokenBudget !== null
      ? Math.min(MAX_COGNITIVE_RAG_COMBINED_TOKEN_BUDGET, Math.max(0, contextTokenBudget))
      : DEFAULT_COGNITIVE_RAG_TOKEN_BUDGET;

  return {
    rrfK,
    maxRetrievalRounds,
    effectiveRetrievalRounds,
    useReranker,
    contextTokenBudget,
    combinedTokenBudget,
    maxMemoryHits:
      maxRetrievalRounds === 0 || combinedTokenBudget === 0 ? 0 : MAX_AUTHORIZED_MEMORIES,
    maxExperienceHits:
      maxRetrievalRounds === 0 || combinedTokenBudget === 0 ? 0 : MAX_EXECUTION_EXPERIENCES,
  };
}

/**
 * Production monolith background runtime owned by `apps/server`:
 * - Non-blocking Housekeeping Lane (orphan reservation release, durable wait waker,
 *   fair gateway queue promoter, outbox webhook delivery, `@opc/org` mailbox/handoff TTL sweeps,
 *   `@opc/operations` proactive UTC mission scanner)
 * - Bounded concurrent Step Execution Lane with deterministic anti-starvation aging,
 *   active `Skill` loading, full `CognitiveStrategyRecord` application, Founder Attention routing,
 *   and M7 canary telemetry writeback.
 */
export class OpcServerBackgroundRuntime {
  readonly #pool: Pool;
  readonly #bus: CommandBus;
  readonly #artifactStore: LocalArtifactStore | undefined;
  readonly #embeddingProvider: EmbeddingProviderPort | undefined;
  readonly #modelGateway: ModelGatewayPort | undefined;
  readonly #canaryModelGateway: ModelGatewayPort | undefined;
  readonly #onCanaryRouteResolved:
    | ((resolution: CanaryRuntimeTargetResolution, stepId: string) => void)
    | undefined;
  readonly #mcpGateway: McpGatewayPort;
  readonly #notifier: WebhookNotificationAdapter | undefined;
  readonly #sandboxRunner: SandboxRunnerPort | undefined;
  readonly #actionAdapter: ExternalActionAdapterPort | undefined;
  readonly #mediaSandboxImage: string;
  readonly #maxCompanyMediaBytes: bigint;
  readonly #pollIntervalMs: number;
  readonly #maxStepsPerTick: number;
  readonly #maxConcurrentSteps: number;
  readonly #stepAgingIntervalSeconds: number;
  readonly #proactiveScanBatchSize: number;
  readonly #enableOrgTtlSweeps: boolean;
  readonly #enableProactiveScanner: boolean;
  readonly #enableAttentionRouting: boolean;
  readonly #enableCanaryTelemetryWriteback: boolean;
  readonly #enableMultiTenantFairness: boolean;
  readonly #maxScanCycleDeferredSteps: number;
  readonly #allowedDataRegions: readonly string[];
  readonly #customProfiles: readonly ExecutionProfileCandidate[] | undefined;
  readonly #webhookPurpose: string;
  readonly #attentionRecipientByCompany: Readonly<Record<string, PrincipalId>> | undefined;
  readonly #onLaneError: ((lane: 'housekeeping' | 'steps', error: unknown) => void) | undefined;

  #timer: ReturnType<typeof setInterval> | null = null;
  #inFlightHousekeeping: Promise<BackgroundHousekeepingTickSummary> | null = null;
  #inFlightStepTick: Promise<BackgroundStepsTickSummary> | null = null;
  #stopped = false;
  #hasContinuityPlanTable: boolean | null = null;
  #hasCanaryRolloutTable: boolean | null = null;
  #hasMediaAttachmentTable: boolean | null = null;
  #hasProposalDispatchTables: boolean | null = null;
  #hasStepExecutionDiagnosticTable: boolean | null = null;
  #hasClarificationRequestTable: boolean | null = null;
  #hasCognitiveStrategyTable: boolean | null = null;
  #hasOrch0010Columns: boolean | null = null;
  #hasMailboxReceiptTable: boolean | null = null;
  #hasHandoffRecordTable: boolean | null = null;
  #hasInitiativeTables: boolean | null = null;
  #hasAttentionItemTable: boolean | null = null;
  #hasCapabilityRegistryTables: boolean | null = null;
  #activeMediaRuns = 0;
  readonly #activeStepIds = new Set<string>();
  readonly #preflightDeferredUntilMs = new Map<string, number>();
  #proactiveScanCursor: {
    readonly companyId: string;
    readonly missionId: string;
  } | null = null;
  #candidateScanResumeCursor: CandidateScanCursor | null = null;
  #scanCycleDeferredStepIds = new Map<string, ScanCycleDeferredEntry>();
  readonly #scanCyclePendingReconsiderStepIds = new Map<string, string>();
  #scanCycleOverflowFloorByCompany = new Map<string, ScanCycleOverflowFloor>();

  constructor(deps: OpcServerBackgroundRuntimeDeps) {
    this.#pool = deps.pool;
    this.#bus = deps.bus;
    this.#artifactStore = deps.artifactStore;
    this.#embeddingProvider = deps.embeddingProvider;
    this.#modelGateway = deps.modelGateway;
    this.#canaryModelGateway = deps.options?.canaryModelGateway;
    this.#onCanaryRouteResolved = deps.options?.onCanaryRouteResolved;
    this.#mcpGateway = deps.mcpGateway ?? new ManagedMcpGateway();
    this.#notifier = deps.notifier;
    this.#sandboxRunner = deps.sandboxRunner;
    this.#actionAdapter = deps.actionAdapter ?? deps.options?.actionAdapter;
    const rawMediaImage = deps.options?.mediaSandboxImage?.trim();
    this.#mediaSandboxImage =
      rawMediaImage !== undefined && rawMediaImage.length > 0
        ? rawMediaImage
        : DEFAULT_MEDIA_SANDBOX_IMAGE;
    this.#maxCompanyMediaBytes = parseMaxCompanyMediaBytes(deps.options?.maxCompanyMediaBytes);
    const poll = deps.options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#pollIntervalMs = Number.isInteger(poll) && poll > 0 ? poll : DEFAULT_POLL_INTERVAL_MS;
    const maxSteps = deps.options?.maxStepsPerTick ?? DEFAULT_MAX_STEPS_PER_TICK;
    this.#maxStepsPerTick =
      Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : DEFAULT_MAX_STEPS_PER_TICK;
    const rawMaxConcurrent = deps.options?.maxConcurrentSteps;
    this.#maxConcurrentSteps =
      rawMaxConcurrent !== undefined && Number.isInteger(rawMaxConcurrent)
        ? clampInt(rawMaxConcurrent, MIN_CONCURRENT_STEPS, MAX_CONCURRENT_STEPS)
        : DEFAULT_MAX_CONCURRENT_STEPS;
    const rawAgingSec = deps.options?.stepAgingIntervalSeconds;
    this.#stepAgingIntervalSeconds =
      rawAgingSec !== undefined && Number.isInteger(rawAgingSec) && rawAgingSec >= 0
        ? Math.min(rawAgingSec, 2_147_483_647)
        : DEFAULT_STEP_AGING_INTERVAL_SECONDS;
    const rawProactiveBatch = deps.options?.proactiveScanBatchSize;
    this.#proactiveScanBatchSize =
      rawProactiveBatch !== undefined && Number.isInteger(rawProactiveBatch)
        ? clampInt(
            rawProactiveBatch,
            MIN_PROACTIVE_SCAN_BATCH_SIZE,
            MAX_PROACTIVE_SCAN_BATCH_SIZE,
          )
        : DEFAULT_PROACTIVE_SCAN_BATCH_SIZE;
    this.#enableOrgTtlSweeps = deps.options?.enableOrgTtlSweeps !== false;
    this.#enableProactiveScanner = deps.options?.enableProactiveScanner !== false;
    this.#enableAttentionRouting = deps.options?.enableAttentionRouting !== false;
    this.#enableCanaryTelemetryWriteback = deps.options?.enableCanaryTelemetryWriteback !== false;
    this.#enableMultiTenantFairness = deps.options?.enableMultiTenantFairness !== false;
    const rawMaxScanCycleDeferred = deps.options?.maxScanCycleDeferredSteps;
    this.#maxScanCycleDeferredSteps =
      rawMaxScanCycleDeferred !== undefined && Number.isInteger(rawMaxScanCycleDeferred)
        ? Math.max(1, rawMaxScanCycleDeferred)
        : MAX_SCAN_CYCLE_DEFERRED_STEPS;
    this.#allowedDataRegions = deps.options?.allowedDataRegions ?? ['us-east-1', 'local'];
    this.#customProfiles = deps.options?.profileCandidates;
    this.#webhookPurpose =
      deps.options?.webhookSubscriptionPurpose?.trim() || SYSTEM_WEBHOOK_OUTBOX_PURPOSE;
    this.#attentionRecipientByCompany = deps.options?.attentionRecipientByCompany;
    this.#onLaneError = deps.options?.onLaneError;
  }

  get running(): boolean {
    return this.#timer !== null;
  }

  start(): void {
    if (this.#timer !== null) {
      return;
    }
    this.#stopped = false;
    const timer = setInterval(() => {
      this.tickHousekeeping().catch((error: unknown) => {
        this.#handleTimerLaneError('housekeeping', error);
      });
      this.tickSteps().catch((error: unknown) => {
        this.#handleTimerLaneError('steps', error);
      });
    }, this.#pollIntervalMs);
    timer.unref();
    this.#timer = timer;
  }

  #handleTimerLaneError(lane: 'housekeeping' | 'steps', error: unknown): void {
    if (this.#onLaneError !== undefined) {
      try {
        this.#onLaneError(lane, error);
      } catch {
        // Callback bugs must never crash the background runtime timer or leak unhandled rejections.
      }
      return;
    }
    const detail = error instanceof Error ? error.message : String(error);
    try {
      process.stderr.write(`[OpcServerBackgroundRuntime] ${lane} lane error: ${detail}\n`);
    } catch {
      // Ignore stderr failures in restricted environments.
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await Promise.all([
      this.#inFlightHousekeeping?.catch(() => undefined) ?? Promise.resolve(),
      this.#inFlightStepTick?.catch(() => undefined) ?? Promise.resolve(),
    ]);
    this.#scanCycleDeferredStepIds.clear();
    this.#scanCyclePendingReconsiderStepIds.clear();
    this.#scanCycleOverflowFloorByCompany.clear();
  }

  async tickHousekeeping(): Promise<BackgroundHousekeepingTickSummary> {
    if (this.#inFlightHousekeeping !== null) {
      return await this.#inFlightHousekeeping;
    }
    const run = this.#executeHousekeepingTick().finally(() => {
      if (this.#inFlightHousekeeping === run) {
        this.#inFlightHousekeeping = null;
      }
    });
    this.#inFlightHousekeeping = run;
    return await run;
  }

  async tickSteps(): Promise<BackgroundStepsTickSummary> {
    if (this.#inFlightStepTick !== null) {
      return await this.#inFlightStepTick;
    }
    const run = this.#executeStepsTick().finally(() => {
      if (this.#inFlightStepTick === run) {
        this.#inFlightStepTick = null;
      }
    });
    this.#inFlightStepTick = run;
    return await run;
  }

  async tick(): Promise<BackgroundTickSummary> {
    const hk = await this.tickHousekeeping();
    const st = await this.tickSteps();
    return {
      wokenWaits: hk.wokenWaits,
      expiredWaits: hk.expiredWaits,
      promotedTickets: hk.promotedTickets,
      deliveredWebhooks: hk.deliveredWebhooks,
      executedSteps: st.executedSteps,
      expiredMailboxMessages: hk.expiredMailboxMessages,
      expiredHandoffs: hk.expiredHandoffs,
      scannedProactiveMissions: hk.scannedProactiveMissions,
      enqueuedAttentionItems: st.enqueuedAttentionItems,
      recordedCanaryTelemetry: st.recordedCanaryTelemetry,
      errors: [...hk.errors, ...st.errors],
    };
  }

  async #checkContinuityPlanTable(): Promise<boolean> {
    if (this.#hasContinuityPlanTable !== null) {
      return this.#hasContinuityPlanTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.provider_continuity_plan')::text AS exists`,
    );
    this.#hasContinuityPlanTable = res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasContinuityPlanTable;
  }

  async #checkCanaryRolloutTable(): Promise<boolean> {
    if (this.#hasCanaryRolloutTable !== null) {
      return this.#hasCanaryRolloutTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.canary_rollout_state')::text AS exists`,
    );
    this.#hasCanaryRolloutTable = res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasCanaryRolloutTable;
  }

  async #checkMediaAttachmentTable(): Promise<boolean> {
    if (this.#hasMediaAttachmentTable !== null) {
      return this.#hasMediaAttachmentTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.media_attachment')::text AS exists`,
    );
    this.#hasMediaAttachmentTable =
      res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasMediaAttachmentTable;
  }

  async #checkProposalDispatchTables(): Promise<boolean> {
    if (this.#hasProposalDispatchTables !== null) {
      return this.#hasProposalDispatchTables;
    }
    const res = await this.#pool.query<{
      readonly dispatch_tbl: string | null;
      readonly thread_tbl: string | null;
    }>(
      `SELECT
         to_regclass('opc.proposal_dispatch')::text AS dispatch_tbl,
         to_regclass('opc.conversation_thread')::text AS thread_tbl`,
    );
    this.#hasProposalDispatchTables =
      res.rows[0]?.dispatch_tbl !== null &&
      res.rows[0]?.dispatch_tbl !== undefined &&
      res.rows[0]?.thread_tbl !== null &&
      res.rows[0]?.thread_tbl !== undefined;
    return this.#hasProposalDispatchTables;
  }

  async #checkStepExecutionDiagnosticTable(): Promise<boolean> {
    if (this.#hasStepExecutionDiagnosticTable !== null) {
      return this.#hasStepExecutionDiagnosticTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.step_execution_diagnostic')::text AS exists`,
    );
    this.#hasStepExecutionDiagnosticTable =
      res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasStepExecutionDiagnosticTable;
  }

  async #checkClarificationRequestTable(): Promise<boolean> {
    if (this.#hasClarificationRequestTable !== null) {
      return this.#hasClarificationRequestTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.clarification_request')::text AS exists`,
    );
    this.#hasClarificationRequestTable =
      res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasClarificationRequestTable;
  }

  async #checkCognitiveStrategyTable(): Promise<boolean> {
    if (this.#hasCognitiveStrategyTable !== null) {
      return this.#hasCognitiveStrategyTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.cognitive_strategy_profile')::text AS exists`,
    );
    this.#hasCognitiveStrategyTable =
      res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasCognitiveStrategyTable;
  }

  async #checkOrch0010Columns(): Promise<boolean> {
    if (this.#hasOrch0010Columns !== null) {
      return this.#hasOrch0010Columns;
    }
    const res = await this.#pool.query<{ readonly cnt: string | number }>(
      `SELECT COUNT(*)::integer AS cnt
       FROM information_schema.columns
       WHERE table_schema = 'opc'
         AND (
           (table_name = 'task' AND column_name = 'paused')
           OR (table_name = 'step' AND column_name = 'in_active_plan')
         )`,
    );
    this.#hasOrch0010Columns = Number(res.rows[0]?.cnt ?? 0) === 2;
    return this.#hasOrch0010Columns;
  }

  async #checkMailboxReceiptTable(): Promise<boolean> {
    if (this.#hasMailboxReceiptTable !== null) {
      return this.#hasMailboxReceiptTable;
    }
    const res = await this.#pool.query<{
      readonly receipt_tbl: string | null;
      readonly message_tbl: string | null;
    }>(
      `SELECT
         to_regclass('opc.mailbox_receipt')::text AS receipt_tbl,
         to_regclass('opc.agent_message')::text AS message_tbl`,
    );
    this.#hasMailboxReceiptTable =
      res.rows[0]?.receipt_tbl !== null &&
      res.rows[0]?.receipt_tbl !== undefined &&
      res.rows[0]?.message_tbl !== null &&
      res.rows[0]?.message_tbl !== undefined;
    return this.#hasMailboxReceiptTable;
  }

  async #checkHandoffRecordTable(): Promise<boolean> {
    if (this.#hasHandoffRecordTable !== null) {
      return this.#hasHandoffRecordTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.handoff_record')::text AS exists`,
    );
    this.#hasHandoffRecordTable =
      res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasHandoffRecordTable;
  }

  async #checkInitiativeTables(): Promise<boolean> {
    if (this.#hasInitiativeTables !== null) {
      return this.#hasInitiativeTables;
    }
    const res = await this.#pool.query<{
      readonly head_tbl: string | null;
      readonly policy_tbl: string | null;
    }>(
      `SELECT
         to_regclass('opc.initiative_head')::text AS head_tbl,
         to_regclass('opc.initiative_policy_revision')::text AS policy_tbl`,
    );
    this.#hasInitiativeTables =
      res.rows[0]?.head_tbl !== null &&
      res.rows[0]?.head_tbl !== undefined &&
      res.rows[0]?.policy_tbl !== null &&
      res.rows[0]?.policy_tbl !== undefined;
    return this.#hasInitiativeTables;
  }

  async #checkAttentionItemTable(): Promise<boolean> {
    if (this.#hasAttentionItemTable !== null) {
      return this.#hasAttentionItemTable;
    }
    const res = await this.#pool.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.attention_item')::text AS exists`,
    );
    this.#hasAttentionItemTable =
      res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
    return this.#hasAttentionItemTable;
  }

  async #checkCapabilityRegistryTables(): Promise<boolean> {
    if (this.#hasCapabilityRegistryTables !== null) {
      return this.#hasCapabilityRegistryTables;
    }
    const res = await this.#pool.query<{
      readonly head_tbl: string | null;
      readonly ver_tbl: string | null;
      readonly id_tbl: string | null;
    }>(
      `SELECT
         to_regclass('opc.capability_head')::text AS head_tbl,
         to_regclass('opc.capability_version')::text AS ver_tbl,
         to_regclass('opc.capability_identity')::text AS id_tbl`,
    );
    this.#hasCapabilityRegistryTables =
      res.rows[0]?.head_tbl !== null &&
      res.rows[0]?.head_tbl !== undefined &&
      res.rows[0]?.ver_tbl !== null &&
      res.rows[0]?.ver_tbl !== undefined &&
      res.rows[0]?.id_tbl !== null &&
      res.rows[0]?.id_tbl !== undefined;
    return this.#hasCapabilityRegistryTables;
  }

  async #resolveCompanyGovernanceActor(
    cid: CompanyId,
    permission: string,
  ): Promise<PrincipalId | null> {
    const res = await this.#pool.query<{ readonly id: string }>(
      `SELECT p.id
       FROM opc.principal p
       JOIN opc.grant_record g
         ON g.company_id = p.company_id
        AND g.principal_id = p.id
        AND g.revoked_at IS NULL
        AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
       WHERE p.company_id = $1
         AND p.active = true
         AND p.kind IN ('service', 'human')
         AND g.permission = $2
       ORDER BY CASE p.kind WHEN 'service' THEN 0 ELSE 1 END, p.created_at ASC
       LIMIT 1`,
      [cid, permission],
    );
    return res.rows[0] !== undefined ? toPrincipalId(res.rows[0].id) : null;
  }

  async #resolveCompanyFounderPrincipal(cid: CompanyId): Promise<PrincipalId | null> {
    if (
      this.#attentionRecipientByCompany !== undefined &&
      Object.hasOwn(this.#attentionRecipientByCompany, cid)
    ) {
      const configuredId = this.#attentionRecipientByCompany[cid];
      const trimmedConfiguredId = typeof configuredId === 'string' ? configuredId.trim() : '';
      if (!UUID_STRING_REGEX.test(trimmedConfiguredId)) {
        return null;
      }
      const configuredRes = await this.#pool.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.principal
         WHERE company_id = $1
           AND id = $2::uuid
           AND kind = 'human'
           AND active = true
         LIMIT 1`,
        [cid, trimmedConfiguredId],
      );
      return configuredRes.rows[0] !== undefined ? toPrincipalId(configuredRes.rows[0].id) : null;
    }

    const receiptRes = await this.#pool.query<{ readonly founder_id: string | null }>(
      `SELECT COALESCE(NULLIF(result_json->>'founderPrincipalId', ''), principal_id::text) AS founder_id
       FROM opc.command_receipt
       WHERE company_id = $1
         AND operation = 'BootstrapCompany'
         AND status = 'SUCCEEDED'
       ORDER BY created_at ASC, id ASC
       LIMIT 1`,
      [cid],
    );
    const recordedFounderId = receiptRes.rows[0]?.founder_id?.trim() ?? '';
    if (!UUID_STRING_REGEX.test(recordedFounderId)) {
      return null;
    }

    const principalRes = await this.#pool.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.principal
       WHERE company_id = $1
         AND id = $2::uuid
         AND kind = 'human'
         AND active = true
       LIMIT 1`,
      [cid, recordedFounderId],
    );
    return principalRes.rows[0] !== undefined ? toPrincipalId(principalRes.rows[0].id) : null;
  }

  #alignProfilesWithLiveGateway(
    profiles: readonly ExecutionProfileCandidate[],
    modelGateway: ModelGatewayPort | undefined,
  ): readonly ExecutionProfileCandidate[] {
    if (modelGateway === undefined) {
      return profiles;
    }
    const liveModelCapsById = new Map<string, ModelCapabilities>();
    if (modelGateway instanceof HttpModelGateway) {
      for (const entry of modelGateway.getCatalog()) {
        liveModelCapsById.set(entry.modelId, {
          providerId: entry.providerId,
          modelId: entry.modelId,
          supportsStreaming: entry.supportsStreaming,
          supportsToolCalls: entry.supportsToolCalls,
          supportsJsonMode: entry.supportsJsonMode,
          maxContextTokens: entry.maxContextTokens,
          maxOutputTokens: entry.maxOutputTokens,
        });
      }
    }
    const listedCaps = modelGateway.listModels?.() ?? [modelGateway.describe()];
    for (const caps of listedCaps) {
      if (!liveModelCapsById.has(caps.modelId)) {
        liveModelCapsById.set(caps.modelId, caps);
      }
    }

    const filteredProfiles: ExecutionProfileCandidate[] = [];
    for (const p of profiles) {
      if (p.modelId === null) {
        filteredProfiles.push(p);
        continue;
      }
      const liveCaps = liveModelCapsById.get(p.modelId);
      if (liveCaps === undefined) {
        continue;
      }
      filteredProfiles.push({
        ...p,
        capabilities: p.capabilities.filter((cap) => {
          if (cap === 'json_mode') {
            return liveCaps.supportsJsonMode === true;
          }
          if (cap === 'tool_calls') {
            return liveCaps.supportsToolCalls === true;
          }
          return true;
        }),
      });
    }
    return filteredProfiles;
  }

  #computeTierMinBudgets(
    requiredCapabilities: readonly string[] = ['json_mode'],
    modelGateway: ModelGatewayPort | undefined = this.#modelGateway,
  ): Readonly<Record<'T1' | 'T2' | 'T3' | 'T4' | 'T5', bigint | null>> {
    const profiles = this.#alignProfilesWithLiveGateway(
      this.#buildProfileCandidates([], modelGateway),
      modelGateway,
    );
    const allowedRegionSet = new Set(this.#allowedDataRegions);
    const tiers = ['T1', 'T2', 'T3', 'T4', 'T5'] as const;
    const result: Record<'T1' | 'T2' | 'T3' | 'T4' | 'T5', bigint | null> = {
      T1: null,
      T2: null,
      T3: null,
      T4: null,
      T5: null,
    };
    for (const tier of tiers) {
      let minCost: bigint | null = null;
      for (const p of profiles) {
        const capSet = new Set(p.capabilities);
        if (
          p.modelId !== null &&
          p.supportedTiers.includes(tier) &&
          p.qualityScore >= 70 &&
          p.maxSensitivity !== 'public' &&
          p.dataRegions.some((r) => allowedRegionSet.has(r)) &&
          requiredCapabilities.every((cap) => capSet.has(cap))
        ) {
          const c =
            BigInt(p.expectedModelCostMicroUsd) + BigInt(p.expectedToolCostMicroUsd ?? 0n);
          const normalized = c > 0n ? c : 1n;
          if (minCost === null || normalized < minCost) {
            minCost = normalized;
          }
        }
      }
      result[tier] = minCost;
    }
    return result;
  }

  #minBudgetForTier(
    tier: string,
    requiredCapabilities: readonly string[] = ['json_mode'],
    modelGateway: ModelGatewayPort | undefined = this.#modelGateway,
  ): bigint | null {
    const map = this.#computeTierMinBudgets(requiredCapabilities, modelGateway);
    if (tier === 'T1' || tier === 'T2' || tier === 'T3' || tier === 'T4' || tier === 'T5') {
      return map[tier];
    }
    return null;
  }

  async #getAlreadySettledStepCost(cid: CompanyId, stepId: string): Promise<bigint> {
    const res = await this.#pool.query<{ readonly settled_sum: string | number | bigint }>(
      `SELECT COALESCE(SUM(amount), 0) AS settled_sum
       FROM opc.usage_entry
       WHERE company_id = $1
         AND step_id = $2
         AND (bill_line LIKE 'bg:%' OR bill_line LIKE 'bg-tool:%')`,
      [cid, stepId],
    );
    return BigInt(res.rows[0]?.settled_sum ?? 0);
  }

  /**
   * Releases orphaned background-runtime `HELD` budget reservations left behind by
   * a worker crash after `reserveBudget` (or after partial gateway settlement) once
   * the step holds no live unexpired, non-fenced lease. Never reads untrusted agent outputs.
   */
  async #releaseOrphanedBackgroundReservations(errors: string[]): Promise<void> {
    try {
      const orphanedRes = await this.#pool.query<{
        readonly company_id: string;
        readonly reservation_id: string;
        readonly step_id: string;
        readonly actor_principal_id: string;
      }>(
        `SELECT
           r.company_id,
           r.id AS reservation_id,
           r.step_id,
           cr.principal_id AS actor_principal_id
         FROM opc.reservation r
         JOIN opc.company_guard cg ON cg.company_id = r.company_id
         JOIN opc.command_receipt cr
           ON cr.company_id = r.company_id
          AND cr.operation = 'RouteOrgRequest'
          AND cr.status = 'SUCCEEDED'
          AND cr.idempotency_key LIKE 'bg-reserve:' || r.step_id::text || ':%'
          AND cr.result_json->>'reservationId' = r.id::text
         WHERE r.status = 'HELD'
           AND r.step_id IS NOT NULL
           AND r.risk = 0
           AND r.held > 0
           AND NOT EXISTS (
             SELECT 1
             FROM opc.lease l
             WHERE l.company_id = r.company_id
               AND l.step_id = r.step_id
               AND l.active = true
               AND l.revoked = false
               AND l.expires_at > clock_timestamp()
               AND l.stop_epoch = cg.stop_epoch
               AND l.recovery_epoch = cg.recovery_epoch
           )
         ORDER BY r.created_at ASC
         LIMIT 25`,
      );

      for (const row of orphanedRes.rows) {
        if (this.#stopped) {
          break;
        }
        if (this.#activeStepIds.has(row.step_id)) {
          continue;
        }
        try {
          const cid = toCompanyId(row.company_id);
          let actorId: PrincipalId | null = toPrincipalId(row.actor_principal_id);
          const actorActiveRes = await this.#pool.query<{ readonly id: string }>(
            `SELECT p.id
             FROM opc.principal p
             JOIN opc.grant_record g
               ON g.company_id = p.company_id
              AND g.principal_id = p.id
              AND g.revoked_at IS NULL
              AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
             WHERE p.company_id = $1
               AND p.id = $2
               AND p.active = true
               AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
               AND g.permission = 'org.request.route'
             LIMIT 1`,
            [cid, actorId],
          );
          if (actorActiveRes.rows[0] === undefined) {
            const fallbackActorRes = await this.#pool.query<{ readonly id: string }>(
              `SELECT p.id
               FROM opc.principal p
               JOIN opc.grant_record g
                 ON g.company_id = p.company_id
                AND g.principal_id = p.id
                AND g.revoked_at IS NULL
                AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
               WHERE p.company_id = $1
                 AND p.active = true
                 AND p.kind IN ('human', 'service')
                 AND g.permission = 'org.request.route'
               ORDER BY p.created_at ASC
               LIMIT 1`,
              [cid],
            );
            actorId =
              fallbackActorRes.rows[0] !== undefined
                ? toPrincipalId(fallbackActorRes.rows[0].id)
                : null;
          }
          if (actorId === null) {
            continue;
          }

          await releaseReservation(this.#bus, {
            companyId: cid,
            actorPrincipalId: actorId,
            idempotencyKey: `bg-orphan-release:${row.reservation_id}`,
            reservationId: row.reservation_id,
          });
        } catch (err: unknown) {
          errors.push(
            `orphanReservation(${row.reservation_id}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err: unknown) {
      errors.push(
        `orphan_reservation_scan: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Recovers expired `pre_claim_setup` leases directly from persisted PostgreSQL
   * lease, claim audit, and wait-anchor evidence (handling worker grant expiry or
   * abrupt process exit before in-memory cleanup could register a TIMER wait).
   * Delegates authoritative validation and locking to `parkExpiredSetupClaim`.
   */
  async #recoverExpiredSetupClaims(errors: string[]): Promise<void> {
    try {
      const expiredSetupRes = await this.#pool.query<{
        readonly company_id: string;
        readonly task_id: string;
        readonly step_id: string;
        readonly run_id: string;
        readonly lease_id: string;
        readonly worker_principal_id: string;
        readonly lease_epoch: string | number;
        readonly anchor_id: string;
        readonly anchor_sequence: string | number;
      }>(
        `SELECT
           s.company_id,
           s.task_id,
           s.id AS step_id,
           l.run_id,
           l.id AS lease_id,
           l.worker_principal_id,
           l.epoch AS lease_epoch,
           wa.id AS anchor_id,
           wa.anchor_sequence
         FROM opc.step s
         JOIN opc.company c ON c.id = s.company_id
         JOIN opc.company_guard cg ON cg.company_id = s.company_id
         JOIN opc.lease l
           ON l.company_id = s.company_id
          AND l.step_id = s.id
          AND l.active = true
          AND l.revoked = false
          AND l.epoch = s.epoch
          AND l.stop_epoch = cg.stop_epoch
          AND l.recovery_epoch = cg.recovery_epoch
          AND l.expires_at <= clock_timestamp()
         JOIN opc.run r
           ON r.company_id = l.company_id
          AND r.id = l.run_id
          AND r.status = 'RUNNING'
         JOIN LATERAL (
           SELECT wa_inner.id, wa_inner.anchor_sequence
           FROM opc.wait_anchor wa_inner
           WHERE wa_inner.company_id = l.company_id
             AND wa_inner.lease_id = l.id
           ORDER BY wa_inner.created_at ASC, wa_inner.id ASC
           LIMIT 1
         ) wa ON true
         WHERE c.status = 'ACTIVE'
           AND cg.stopped = false
           AND s.status = 'RUNNING'
           AND EXISTS (
             SELECT 1
             FROM opc.audit_log al
             WHERE al.company_id = l.company_id
               AND al.operation = 'ClaimStep'
               AND al.decision = 'ALLOW'
               AND al.target_type = 'step'
               AND al.target_id = s.id::text
               AND al.metadata_json->>'leaseId' = l.id::text
               AND al.metadata_json->>'claimMode' = 'pre_claim_setup'
           )
           ${buildNoSetupLeaseExecutionEvidenceSql('l', 's')}
         ORDER BY l.expires_at ASC
         LIMIT 32`,
      );

      for (const row of expiredSetupRes.rows) {
        if (this.#stopped) {
          break;
        }
        try {
          const cid = toCompanyId(row.company_id);
          const governanceActorId = await this.#resolveCompanyGovernanceActor(
            cid,
            'org.request.route',
          );
          if (governanceActorId === null) {
            continue;
          }
          const leaseEpoch = parseSafeIntColumn(row.lease_epoch, 'lease.epoch');
          await parkExpiredSetupClaim(this.#bus, {
            companyId: cid,
            actorPrincipalId: governanceActorId,
            idempotencyKey: `bg-hk-setup-park-expired:${row.step_id}:${row.run_id}:${leaseEpoch}`,
            taskId: toTaskId(row.task_id),
            stepId: toStepId(row.step_id),
            runId: toRunId(row.run_id),
            leaseId: toLeaseId(row.lease_id),
            workerPrincipalId: toPrincipalId(row.worker_principal_id),
            fencingEpoch: leaseEpoch,
            anchorId: row.anchor_id,
            anchorSequence: row.anchor_sequence,
            deadlineMs: 0,
          });
        } catch (err: unknown) {
          if (
            err instanceof OpcError &&
            (err.code === 'INVALID_STATE_TRANSITION' ||
              err.code === 'CONFLICT_CAS' ||
              err.code === 'FENCING_EPOCH_STALE')
          ) {
            continue;
          }
          errors.push(
            `expiredSetupClaim(${row.lease_id}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err: unknown) {
      errors.push(
        `expired_setup_claim_scan: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async #executeHousekeepingTick(): Promise<BackgroundHousekeepingTickSummary> {
    const errors: string[] = [];
    let wokenWaits = 0;
    let expiredWaits = 0;
    let promotedTickets = 0;
    let deliveredWebhooks = 0;
    let expiredMailboxMessages = 0;
    let expiredHandoffs = 0;
    let scannedProactiveMissions = 0;

    let hasContinuityTable: boolean | null = null;
    if (!this.#stopped) {
      try {
        hasContinuityTable = await this.#checkContinuityPlanTable();
      } catch (err: unknown) {
        errors.push(
          `continuity_table_probe: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 0. Release any orphaned background-runtime HELD reservations from prior crashes
    await this.#releaseOrphanedBackgroundReservations(errors);

    // 0b. Recover expired pre-claim setup leases before waking due TIMER waits
    if (!this.#stopped) {
      await this.#recoverExpiredSetupClaims(errors);
    }

    // 1. Durable waits (TIMER + EVENT) across active non-stopped companies
    try {
      const waitCompaniesRes = await this.#pool.query<{ readonly company_id: string }>(
        `SELECT DISTINCT wr.company_id
         FROM opc.wait_registration wr
         JOIN opc.company_guard cg ON cg.company_id = wr.company_id
         WHERE wr.state = 'PENDING'
           AND cg.stopped = false`,
      );
      for (const row of waitCompaniesRes.rows) {
        if (this.#stopped) {
          break;
        }
        try {
          const wakeRes = await wakeDueWaits(this.#pool, toCompanyId(row.company_id));
          for (const wokenWait of wakeRes.woken) {
            this.#preflightDeferredUntilMs.delete(wokenWait.stepId);
            this.#scanCycleDeferredStepIds.delete(wokenWait.stepId);
            this.#scanCyclePendingReconsiderStepIds.delete(wokenWait.stepId);
          }
          wokenWaits += wakeRes.wokenCount;
          expiredWaits += wakeRes.expiredCount;
        } catch (err: unknown) {
          errors.push(`wakeDueWaits(${row.company_id}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err: unknown) {
      errors.push(`wait_scan: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 2. Fair gateway queue promotion + stale reservation expiry (fail-closed if continuity table probe failed)
    if (!this.#stopped && hasContinuityTable !== null) {
      try {
        const continuityQueueClause = hasContinuityTable
          ? `AND NOT EXISTS (
               SELECT 1
               FROM opc.provider_continuity_plan pcp
               WHERE pcp.company_id = t.company_id
                 AND pcp.degradation_tier IN ('SAFE_STOP', 'READ_ONLY')
             )`
          : '';
        const queueCompaniesRes = await this.#pool.query<{ readonly company_id: string }>(
          `SELECT DISTINCT t.company_id
           FROM opc.agent_request_ticket t
           JOIN opc.company_guard cg ON cg.company_id = t.company_id
           WHERE cg.stopped = false
             ${continuityQueueClause}
             AND (
               t.state = 'QUEUED'
               OR (t.state = 'RESERVED' AND t.dispatch_expires_at IS NOT NULL AND t.dispatch_expires_at <= clock_timestamp())
             )`,
        );
        for (const row of queueCompaniesRes.rows) {
          if (this.#stopped) {
            break;
          }
          try {
            const promoRes = await promoteQueuedTickets(this.#pool, toCompanyId(row.company_id));
            promotedTickets += promoRes.promotedCount;
          } catch (err: unknown) {
            errors.push(`promoteQueuedTickets(${row.company_id}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } catch (err: unknown) {
        errors.push(`queue_scan: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 3. Durable outbox webhook consumer (at-least-once: ackEvents strictly AFTER HTTP 2xx)
    if (this.#notifier !== undefined && !this.#stopped) {
      try {
        const subsRes = await this.#pool.query<RawWebhookSubscriptionRow>(
          `SELECT company_id, id, principal_id, generation, scope_ref
           FROM opc.event_subscription
           WHERE status = 'ACTIVE'
             AND purpose = $1`,
          [this.#webhookPurpose],
        );

        for (const sub of subsRes.rows) {
          if (this.#stopped) {
            break;
          }
          try {
            const cid = toCompanyId(sub.company_id);
            const actorPid = toPrincipalId(sub.principal_id);
            const generation =
              typeof sub.generation === 'number'
                ? sub.generation
                : Number.parseInt(sub.generation, 10);

            const batch = await readEvents(this.#bus, {
              companyId: cid,
              actorPrincipalId: actorPid,
              subscriptionId: sub.id,
              generation,
              limit: 50,
            });

            for (const ev of batch.result.events) {
              if (this.#stopped) {
                break;
              }

              const receipt = await this.#notifier.notify({
                eventId: ev.eventId,
                eventKind: mapOutboxEventToNotificationKind(ev.eventType, ev.payload),
                companyId: cid,
                title: `OPC Event: ${ev.eventType}`,
                summary: `${ev.aggregateType}${ev.aggregateId !== null ? `:${ev.aggregateId}` : ''} seq=${ev.streamSequence}`,
                details: {
                  eventId: ev.eventId,
                  eventType: ev.eventType,
                  streamSequence: ev.streamSequence,
                  payload: ev.payload,
                },
                occurredAt: ev.createdAtIso,
              });

              if (!receipt.delivered) {
                errors.push(
                  `webhook(${sub.id}, seq=${ev.streamSequence}): ${receipt.error ?? 'delivery failed'}`,
                );
                // Do NOT advance acked_seq so unacked event retries cleanly after transient error or restart.
                break;
              }

              await ackEvents(this.#bus, {
                companyId: cid,
                actorPrincipalId: actorPid,
                subscriptionId: sub.id,
                generation,
                ackedSeq: ev.streamSequence,
              });
              deliveredWebhooks += 1;
            }
          } catch (err: unknown) {
            errors.push(`outbox_webhook(${sub.id}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } catch (err: unknown) {
        errors.push(`outbox_scan: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 4. @opc/org Mailbox & Handoff TTL sweeps (GAP-CODE-06)
    if (this.#enableOrgTtlSweeps && !this.#stopped) {
      let hasMailboxTable = false;
      try {
        hasMailboxTable = await this.#checkMailboxReceiptTable();
      } catch (err: unknown) {
        errors.push(`mailbox_table_probe: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (hasMailboxTable) {
        try {
          const mailboxCompaniesRes = await this.#pool.query<{ readonly company_id: string }>(
            `SELECT DISTINCT r.company_id
             FROM opc.mailbox_receipt r
             JOIN opc.agent_message m
               ON m.company_id = r.company_id
              AND m.id = r.message_id
             JOIN opc.company_guard cg
               ON cg.company_id = r.company_id
             WHERE cg.stopped = false
               AND r.state IN ('PENDING', 'ACKNOWLEDGED')
               AND m.expires_at <= clock_timestamp()`,
          );
          for (const row of mailboxCompaniesRes.rows) {
            if (this.#stopped) {
              break;
            }
            try {
              const cid = toCompanyId(row.company_id);
              const actorPrincipalId = await this.#resolveCompanyGovernanceActor(
                cid,
                'org.request.route',
              );
              if (actorPrincipalId === null) {
                continue;
              }
              const expireRes = await expireDueMailboxMessages(this.#bus, {
                companyId: cid,
                actorPrincipalId,
                idempotencyKey: `bg-mailbox-ttl:${cid}:${randomUUID()}`,
              });
              expiredMailboxMessages += expireRes.result.expiredCount;
            } catch (err: unknown) {
              if (err instanceof OpcError && err.code === 'COMPANY_STOPPED') {
                continue;
              }
              errors.push(
                `expireDueMailboxMessages(${row.company_id}): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        } catch (err: unknown) {
          errors.push(`mailbox_ttl_scan: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (!this.#stopped) {
        let hasHandoffTable = false;
        try {
          hasHandoffTable = await this.#checkHandoffRecordTable();
        } catch (err: unknown) {
          errors.push(`handoff_table_probe: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (hasHandoffTable) {
          try {
            const handoffCompaniesRes = await this.#pool.query<{ readonly company_id: string }>(
              `SELECT DISTINCT h.company_id
               FROM opc.handoff_record h
               JOIN opc.company_guard cg
                 ON cg.company_id = h.company_id
               WHERE cg.stopped = false
                 AND h.state IN ('PROPOSED', 'ACCEPTED')
                 AND h.expires_at <= clock_timestamp()`,
            );
            for (const row of handoffCompaniesRes.rows) {
              if (this.#stopped) {
                break;
              }
              try {
                const cid = toCompanyId(row.company_id);
                const actorPrincipalId = await this.#resolveCompanyGovernanceActor(
                  cid,
                  'org.request.route',
                );
                if (actorPrincipalId === null) {
                  continue;
                }
                const expireRes = await expireDueHandoffs(this.#bus, {
                  companyId: cid,
                  actorPrincipalId,
                  idempotencyKey: `bg-handoff-ttl:${cid}:${randomUUID()}`,
                });
                expiredHandoffs += expireRes.result.expiredCount;
              } catch (err: unknown) {
                if (err instanceof OpcError && err.code === 'COMPANY_STOPPED') {
                  continue;
                }
                errors.push(
                  `expireDueHandoffs(${row.company_id}): ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          } catch (err: unknown) {
            errors.push(`handoff_ttl_scan: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }

    // 5. @opc/operations Proactive UTC Mission Scanner (strictly PROPOSAL_CANDIDATE_ONLY, GAP-CODE-10, rotating cursor F-004)
    if (this.#enableProactiveScanner && !this.#stopped && hasContinuityTable !== null) {
      let hasInitiativeTables = false;
      try {
        hasInitiativeTables = await this.#checkInitiativeTables();
      } catch (err: unknown) {
        errors.push(`initiative_table_probe: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (hasInitiativeTables) {
        try {
          const continuityProactiveClause = hasContinuityTable
            ? `AND NOT EXISTS (
                 SELECT 1
                 FROM opc.provider_continuity_plan pcp
                 WHERE pcp.company_id = h.company_id
                   AND pcp.degradation_tier IN ('SAFE_STOP', 'READ_ONLY')
               )`
            : '';
          const queryProactiveBatch = async (
            batchCursor: { readonly companyId: string; readonly missionId: string } | null,
          ) => {
            const queryParams: unknown[] = [this.#proactiveScanBatchSize];
            let cursorClause = '';
            if (batchCursor !== null) {
              queryParams.push(batchCursor.companyId, batchCursor.missionId);
              cursorClause = 'AND (h.company_id, h.mission_id) > ($2::uuid, $3::uuid)';
            }
            return await this.#pool.query<{
              readonly company_id: string;
              readonly mission_id: string;
              readonly scan_watermark: Date | string;
              readonly anchor_at: Date | string;
              readonly interval_seconds: number;
              readonly grace_seconds: number;
              readonly misfire_policy: ProactiveMisfirePolicy;
              readonly db_now: Date | string;
            }>(
              `SELECT
                 h.company_id,
                 h.mission_id,
                 h.scan_watermark,
                 p.anchor_at,
                 p.interval_seconds,
                 p.grace_seconds,
                 p.misfire_policy,
                 clock_timestamp() AS db_now
               FROM opc.initiative_head h
               JOIN opc.initiative_policy_revision p
                 ON p.company_id = h.company_id
                AND p.mission_id = h.mission_id
                AND p.revision = h.revision
               JOIN opc.company_guard cg
                 ON cg.company_id = h.company_id
               WHERE cg.stopped = false
                 AND h.enabled = true
                 AND h.revision >= 1
                 AND p.valid_from <= clock_timestamp()
                 AND p.valid_until > clock_timestamp()
                 AND h.scan_watermark <= clock_timestamp()
                 ${continuityProactiveClause}
                 ${cursorClause}
               ORDER BY h.company_id ASC, h.mission_id ASC
               LIMIT $1`,
              queryParams,
            );
          };

          let missionsRes = await queryProactiveBatch(this.#proactiveScanCursor);
          if (this.#proactiveScanCursor !== null && missionsRes.rows.length === 0) {
            this.#proactiveScanCursor = null;
            missionsRes = await queryProactiveBatch(null);
          }

          for (const row of missionsRes.rows) {
            if (this.#stopped) {
              break;
            }
            try {
              const anchorMs = parseTimestampColumn(
                row.anchor_at,
                'initiative_policy_revision.anchor_at',
              ).ms;
              const watermarkMs = parseTimestampColumn(
                row.scan_watermark,
                'initiative_head.scan_watermark',
              ).ms;
              const dbNowMs = parseTimestampColumn(row.db_now, 'proactive_scan.db_now').ms;
              if (dbNowMs < watermarkMs) {
                continue;
              }
              const due = computeDueUtcSlot({
                anchorSec: Math.floor(anchorMs / 1000),
                intervalSec: row.interval_seconds,
                graceSec: row.grace_seconds,
                watermarkSec: Math.floor(watermarkMs / 1000),
                nowSec: Math.floor(dbNowMs / 1000),
                misfire: row.misfire_policy,
              });
              if (due.selectedSlotSec === null && due.skippedCount === 0) {
                continue;
              }

              const cid = toCompanyId(row.company_id);
              const actorPrincipalId = await this.#resolveCompanyGovernanceActor(
                cid,
                'org.request.route',
              );
              if (actorPrincipalId === null) {
                continue;
              }
              const slotKey =
                due.selectedSlotSec !== null
                  ? new Date(due.selectedSlotSec * 1000).toISOString()
                  : `skip-${Math.floor(dbNowMs / 1000)}`;
              const scanRes = await scanProactiveUtcSlot(this.#bus, {
                companyId: cid,
                actorPrincipalId,
                idempotencyKey: `bg-proactive-scan:${row.mission_id}:${slotKey}`,
                missionId: toMissionId(row.mission_id),
                evidenceRef: 'proactive:background-utc-scanner',
              });
              if (
                scanRes.result.outcome !== 'NO_DUE_SLOT' &&
                !scanRes.result.duplicate &&
                !scanRes.replayed
              ) {
                scannedProactiveMissions += 1;
              }
            } catch (err: unknown) {
              if (
                err instanceof OpcError &&
                (err.code === 'COMPANY_STOPPED' ||
                  err.code === 'CONFLICT_CAS' ||
                  err.code === 'INVALID_STATE_TRANSITION' ||
                  err.code === 'NOT_FOUND_OR_FORBIDDEN')
              ) {
                continue;
              }
              errors.push(
                `scanProactiveUtcSlot(${row.mission_id}): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }

          if (!this.#stopped) {
            if (missionsRes.rows.length === this.#proactiveScanBatchSize) {
              const last = missionsRes.rows[missionsRes.rows.length - 1]!;
              this.#proactiveScanCursor = {
                companyId: last.company_id,
                missionId: last.mission_id,
              };
            } else {
              this.#proactiveScanCursor = null;
            }
          }
        } catch (err: unknown) {
          errors.push(`proactive_scan: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return {
      wokenWaits,
      expiredWaits,
      promotedTickets,
      deliveredWebhooks,
      expiredMailboxMessages,
      expiredHandoffs,
      scannedProactiveMissions,
      errors,
    };
  }

  async #executeStepsTick(): Promise<BackgroundStepsTickSummary> {
    const errors: string[] = [];
    let executedSteps = 0;
    const stepCounters: StepTickMutableCounters = {
      enqueuedAttentionItems: 0,
      recordedCanaryTelemetry: 0,
    };

    // Ready step execution worker via AgentHarness (bounded concurrent pool + deterministic aging)
    if (this.#artifactStore !== undefined && !this.#stopped) {
      let hasContinuityTable: boolean | null = null;
      try {
        hasContinuityTable = await this.#checkContinuityPlanTable();
      } catch (err: unknown) {
        errors.push(
          `continuity_table_probe: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      let hasOrchColumns: boolean | null = null;
      if (hasContinuityTable !== null && !this.#stopped) {
        try {
          hasOrchColumns = await this.#checkOrch0010Columns();
        } catch (err: unknown) {
          errors.push(`orch_columns_probe: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (hasContinuityTable !== null && hasOrchColumns !== null && !this.#stopped) {
        let hasDiagnosticTable = false;
        try {
          hasDiagnosticTable = await this.#checkStepExecutionDiagnosticTable();
        } catch (err: unknown) {
          errors.push(
            `diagnostic_table_probe: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        try {
          const tickNowRes = await this.#pool.query<{ readonly now_iso: string }>(
            `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now_iso`,
          );
        const tickNowIso = tickNowRes.rows[0]?.now_iso ?? new Date().toISOString();
        const scanLimit = Math.max(this.#maxStepsPerTick * 4, 16);
        const tierMinBudgets = this.#computeTierMinBudgets();
        const tierThresholdExpr = `(CASE s.execution_tier
          WHEN 'T1' THEN $3::bigint
          WHEN 'T2' THEN $4::bigint
          WHEN 'T3' THEN $5::bigint
          WHEN 'T4' THEN $6::bigint
          WHEN 'T5' THEN $7::bigint
          ELSE NULL
        END)`;
        const continuityStepClause = hasContinuityTable
          ? `AND NOT EXISTS (
               SELECT 1
               FROM opc.provider_continuity_plan pcp
               WHERE pcp.company_id = s.company_id
                 AND pcp.degradation_tier IN ('SAFE_STOP', 'READ_ONLY')
             )
             AND (
               NOT EXISTS (
                 SELECT 1
                 FROM opc.provider_continuity_plan pcp_core
                 WHERE pcp_core.company_id = s.company_id
                   AND pcp_core.degradation_tier = 'CORE_ONLY'
               )
               OR t.priority >= 50
             )`
          : '';
        const orchSelectFields = hasOrchColumns
          ? `t.org_id AS task_org_id,
             t.created_by_principal_id,
             t.plan_version AS task_plan_version,
             t.metadata_json AS task_metadata_json,
             s.plan_version AS step_plan_version,
             s.required_capabilities_json,
             s.required_role_ref,
             s.fallback_policy,
             s.acceptance_criteria_json,
             s.input_json,
             s.blocked_reason`
          : `t.org_id AS task_org_id,
             t.created_by_principal_id,
             t.plan_version AS task_plan_version,
             t.metadata_json AS task_metadata_json,
             t.plan_version AS step_plan_version,
             '[]'::jsonb AS required_capabilities_json,
             NULL::text AS required_role_ref,
             'BLOCK'::text AS fallback_policy,
             '[]'::jsonb AS acceptance_criteria_json,
             s.input_json,
             NULL::text AS blocked_reason`;
        const orchTaskStepFilter = hasOrchColumns
          ? `AND t.paused = false
             AND s.in_active_plan = true`
          : '';
        const depActiveFilter = hasOrchColumns ? `AND dep.in_active_plan = true` : '';
        const baseEligibleWhereClause = `(
                    s.status IN ('READY', 'READY_TO_RESUME', 'RETRY_READY')
                    OR (
                      s.status IN ('LEASED', 'RUNNING')
                      AND NOT EXISTS (
                        SELECT 1
                        FROM opc.lease l_live
                        WHERE l_live.company_id = s.company_id
                          AND l_live.step_id = s.id
                          AND l_live.active = true
                          AND l_live.revoked = false
                          AND l_live.expires_at > clock_timestamp()
                          AND l_live.stop_epoch = cg.stop_epoch
                          AND l_live.recovery_epoch = cg.recovery_epoch
                      )
                      AND (
                        s.retry_count < s.max_retries
                        OR EXISTS (
                          SELECT 1
                          FROM opc.lease l_fenced
                          WHERE l_fenced.company_id = s.company_id
                            AND l_fenced.step_id = s.id
                            AND l_fenced.active = true
                            AND (
                              l_fenced.stop_epoch <> cg.stop_epoch
                              OR l_fenced.recovery_epoch <> cg.recovery_epoch
                            )
                        )
                        OR (
                          s.status = 'RUNNING'
                          AND EXISTS (
                            SELECT 1
                            FROM opc.lease l_setup
                            JOIN opc.run r_setup
                              ON r_setup.company_id = l_setup.company_id
                             AND r_setup.id = l_setup.run_id
                             AND r_setup.status = 'RUNNING'
                            WHERE l_setup.company_id = s.company_id
                              AND l_setup.step_id = s.id
                              AND l_setup.active = true
                              AND l_setup.revoked = false
                              AND l_setup.epoch = s.epoch
                              AND l_setup.stop_epoch = cg.stop_epoch
                              AND l_setup.recovery_epoch = cg.recovery_epoch
                              AND l_setup.expires_at <= clock_timestamp()
                              AND EXISTS (
                                SELECT 1
                                FROM opc.wait_anchor wa_setup
                                WHERE wa_setup.company_id = l_setup.company_id
                                  AND wa_setup.lease_id = l_setup.id
                              )
                              AND EXISTS (
                                SELECT 1
                                FROM opc.audit_log al_setup
                                WHERE al_setup.company_id = l_setup.company_id
                                  AND al_setup.operation = 'ClaimStep'
                                  AND al_setup.decision = 'ALLOW'
                                  AND al_setup.target_type = 'step'
                                  AND al_setup.target_id = s.id::text
                                  AND al_setup.metadata_json->>'leaseId' = l_setup.id::text
                                  AND al_setup.metadata_json->>'claimMode' = 'pre_claim_setup'
                              )
                              ${buildNoSetupLeaseExecutionEvidenceSql('l_setup', 's')}
                          )
                        )
                      )
                    )
                  )
                  AND t.status IN ('READY', 'ACTIVE')
                  ${orchTaskStepFilter}
                  AND cg.stopped = false
                  ${continuityStepClause}
                  AND NOT EXISTS (
                    SELECT 1
                    FROM opc.lease l
                    WHERE l.company_id = s.company_id
                      AND l.step_id = s.id
                      AND l.active = true
                      AND l.revoked = false
                      AND l.expires_at > clock_timestamp()
                      AND l.stop_epoch = cg.stop_epoch
                      AND l.recovery_epoch = cg.recovery_epoch
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM opc.step_dependency sd
                    JOIN opc.step dep
                      ON dep.company_id = sd.company_id
                     AND dep.id = sd.depends_on_step_id
                    WHERE sd.company_id = s.company_id
                      AND sd.step_id = s.id
                      ${depActiveFilter}
                      AND dep.status <> 'SUCCEEDED'
                  )
                  AND (
                    s.execution_tier = 'T0'
                    OR (
                      $2::boolean = true
                      AND ${tierThresholdExpr} IS NOT NULL
                      AND EXISTS (
                        SELECT 1
                        FROM opc.principal p_settle
                        JOIN opc.grant_record g_settle
                          ON g_settle.company_id = p_settle.company_id
                         AND g_settle.principal_id = p_settle.id
                         AND g_settle.revoked_at IS NULL
                         AND (g_settle.expires_at IS NULL OR g_settle.expires_at > clock_timestamp())
                        WHERE p_settle.company_id = s.company_id
                          AND p_settle.active = true
                          AND p_settle.kind IN ('human', 'service')
                          AND g_settle.permission = 'usage.settle'
                      )
                      AND EXISTS (
                        SELECT 1
                        FROM opc.principal p_res
                        JOIN opc.grant_record g_res
                          ON g_res.company_id = p_res.company_id
                         AND g_res.principal_id = p_res.id
                         AND g_res.revoked_at IS NULL
                         AND (g_res.expires_at IS NULL OR g_res.expires_at > clock_timestamp())
                        WHERE p_res.company_id = s.company_id
                          AND p_res.active = true
                          AND (p_res.kind <> 'agent' OR p_res.agent_lifecycle = 'ACTIVE')
                          AND g_res.permission = 'org.request.route'
                      )
                      AND (
                        (
                          COALESCE(s.envelope_id, t.envelope_id) IS NOT NULL
                          AND EXISTS (
                            SELECT 1
                            FROM opc.envelope e_bound
                            JOIN opc.budget_account ba_bound
                              ON ba_bound.company_id = e_bound.company_id
                             AND ba_bound.id = e_bound.account_id
                            WHERE e_bound.company_id = s.company_id
                              AND e_bound.id = COALESCE(s.envelope_id, t.envelope_id)
                              AND ba_bound.frozen = false
                              AND e_bound.frozen = false
                              AND e_bound.closed = false
                              AND (
                                e_bound.free + ${buildReclaimableStepHeldSql('s.company_id', 's.id', 'e_bound.id')}
                              ) >= ${tierThresholdExpr}
                          )
                        )
                        OR (
                          COALESCE(s.envelope_id, t.envelope_id) IS NULL
                          AND EXISTS (
                            SELECT 1
                            FROM opc.envelope e_fallback
                            JOIN opc.budget_account ba_fallback
                              ON ba_fallback.company_id = e_fallback.company_id
                             AND ba_fallback.id = e_fallback.account_id
                            WHERE e_fallback.company_id = s.company_id
                              AND ba_fallback.frozen = false
                              AND e_fallback.frozen = false
                              AND e_fallback.closed = false
                              AND (
                                e_fallback.free + ${buildReclaimableStepHeldSql('s.company_id', 's.id', 'e_fallback.id')}
                              ) >= ${tierThresholdExpr}
                          )
                        )
                      )
                    )
                  )
                  AND EXISTS (
                    SELECT 1
                    FROM opc.principal p_work
                    JOIN opc.grant_record g_work
                      ON g_work.company_id = p_work.company_id
                     AND g_work.principal_id = p_work.id
                     AND g_work.revoked_at IS NULL
                     AND (g_work.expires_at IS NULL OR g_work.expires_at > clock_timestamp())
                    WHERE p_work.company_id = s.company_id
                      AND p_work.active = true
                      AND p_work.kind IN ('agent', 'service')
                      AND (p_work.kind <> 'agent' OR p_work.agent_lifecycle = 'ACTIVE')
                      AND g_work.permission = 'step.claim'
                  )`;

        const tickNowUs = parseIsoTimestampUs(tickNowIso);
        const nowMs = Date.now();
        for (const [deferredStepId, untilMs] of this.#preflightDeferredUntilMs) {
          if (untilMs <= nowMs) {
            this.#preflightDeferredUntilMs.delete(deferredStepId);
          }
        }
        const activeScanCycleDeferredStepIds = new Map<string, ScanCycleDeferredEntry>();
        const activeOverflowFloors = new Map<string, ScanCycleOverflowFloor>();
        if (this.#enableMultiTenantFairness) {
          // Prune genuinely no-longer-eligible pending-reconsideration entries (completed,
          // cancelled, leased, company-stopped) without arbitrary tick-count expiry so due IDs
          // are never dropped uninspected behind sustained higher-priority or cross-tenant work.
          if (this.#scanCyclePendingReconsiderStepIds.size > 0) {
            const pendingIdsToCheck = Array.from(
              this.#scanCyclePendingReconsiderStepIds.keys(),
            ).filter(
              (stepId) =>
                !this.#activeStepIds.has(stepId) && !this.#preflightDeferredUntilMs.has(stepId),
            );
            if (pendingIdsToCheck.length > 0) {
              const eligiblePendingRes = await this.#pool.query<{ readonly step_id: string }>(
                `SELECT s.id AS step_id
                 FROM opc.step s
                 JOIN opc.task t ON t.company_id = s.company_id AND t.id = s.task_id
                 JOIN opc.company_guard cg ON cg.company_id = s.company_id
                 WHERE ${baseEligibleWhereClause}
                   AND s.id = ANY($1::uuid[])`,
                [
                  pendingIdsToCheck,
                  this.#modelGateway !== undefined,
                  tierMinBudgets.T1 !== null ? tierMinBudgets.T1.toString() : null,
                  tierMinBudgets.T2 !== null ? tierMinBudgets.T2.toString() : null,
                  tierMinBudgets.T3 !== null ? tierMinBudgets.T3.toString() : null,
                  tierMinBudgets.T4 !== null ? tierMinBudgets.T4.toString() : null,
                  tierMinBudgets.T5 !== null ? tierMinBudgets.T5.toString() : null,
                ],
              );
              const stillEligiblePendingIds = new Set(
                eligiblePendingRes.rows.map((row) => row.step_id),
              );
              for (const pendingStepId of pendingIdsToCheck) {
                if (!stillEligiblePendingIds.has(pendingStepId)) {
                  this.#scanCyclePendingReconsiderStepIds.delete(pendingStepId);
                }
              }
            }
          }

          // Retain unexpired per-company overflow floors (evicted backlog resumes reconsideration
          // once its bounded TTL/tick budget elapses or the scan cycle wraps).
          for (const [companyId, floor] of this.#scanCycleOverflowFloorByCompany) {
            if (floor.expiresAtMs > nowMs && floor.ticksRemaining > 0) {
              activeOverflowFloors.set(companyId, { ...floor });
            } else {
              this.#scanCycleOverflowFloorByCompany.delete(companyId);
            }
          }

          // Bounded expired-entry reconsideration (Audit 5-III Session 3 Round 2 F-001):
          // Admit oldest expired deferred entries into #scanCyclePendingReconsiderStepIds
          // (up to MAX_EXPIRED_RECONSIDER_PER_TICK per tenant, and bounded globally) so due IDs
          // get intra-tenant priority on their tenant's fair turn without starving other tenants
          // or consuming more than MAX_EXPIRED_RECONSIDER_PER_TICK inspections in a single tick.
          const pendingCountByCompany = new Map<string, number>();
          for (const companyId of this.#scanCyclePendingReconsiderStepIds.values()) {
            pendingCountByCompany.set(companyId, (pendingCountByCompany.get(companyId) ?? 0) + 1);
          }
          const maxTotalPendingReconsider = Math.max(
            MAX_EXPIRED_RECONSIDER_PER_TICK,
            this.#maxScanCycleDeferredSteps,
          );
          for (const [deferredStepId, entry] of this.#scanCycleDeferredStepIds) {
            if (this.#scanCyclePendingReconsiderStepIds.has(deferredStepId)) {
              this.#scanCycleDeferredStepIds.delete(deferredStepId);
              continue;
            }
            const isExpired = entry.expiresAtMs <= nowMs || entry.ticksRemaining <= 0;
            if (!isExpired) {
              activeScanCycleDeferredStepIds.set(deferredStepId, { ...entry });
              continue;
            }
            const companyPending = pendingCountByCompany.get(entry.companyId) ?? 0;
            if (
              !this.#preflightDeferredUntilMs.has(deferredStepId) &&
              !this.#activeStepIds.has(deferredStepId) &&
              companyPending < MAX_EXPIRED_RECONSIDER_PER_TICK &&
              this.#scanCyclePendingReconsiderStepIds.size < maxTotalPendingReconsider
            ) {
              this.#scanCycleDeferredStepIds.delete(deferredStepId);
              this.#scanCyclePendingReconsiderStepIds.set(deferredStepId, entry.companyId);
              pendingCountByCompany.set(entry.companyId, companyPending + 1);
            } else {
              activeScanCycleDeferredStepIds.set(deferredStepId, {
                ...entry,
                ticksRemaining: 0,
              });
            }
          }
        } else {
          this.#scanCycleDeferredStepIds.clear();
          this.#scanCyclePendingReconsiderStepIds.clear();
          this.#scanCycleOverflowFloorByCompany.clear();
        }
        const hadScanCycleState =
          activeScanCycleDeferredStepIds.size > 0 ||
          this.#scanCyclePendingReconsiderStepIds.size > 0 ||
          activeOverflowFloors.size > 0;
        const handledStepIds = new Set<string>();
        const tickRejectedEntries = new Map<string, ScanCycleDeferredCandidateMeta>();
        let cursor: CandidateScanCursor | null = this.#enableMultiTenantFairness
          ? null
          : this.#candidateScanResumeCursor;
        let wrapped = false;
        let scanCycleWrapped = false;
        let reachedEnd = false;
        let hitInspectionLimit = false;
        let hitDueInspectionCap = false;
        let page = 0;
        let inspectedCandidates = 0;
        let inspectedDueCandidates = 0;
        const maxCandidatesPerTick = MAX_CANDIDATE_SCAN_PAGES * scanLimit;
        const poolConcurrency = Math.min(this.#maxConcurrentSteps, this.#maxStepsPerTick);

        while (
          !this.#stopped &&
          executedSteps < this.#maxStepsPerTick &&
          page < MAX_CANDIDATE_SCAN_PAGES &&
          inspectedCandidates < maxCandidatesPerTick
        ) {
          let rerankAfterPreflightReject = false;
          let hitDueInspectionCapThisPage = false;
          const dueBudgetExhausted =
            this.#enableMultiTenantFairness &&
            inspectedDueCandidates >= MAX_EXPIRED_RECONSIDER_PER_TICK;
          const withheldDueStepIds =
            dueBudgetExhausted && this.#scanCyclePendingReconsiderStepIds.size > 0
              ? Array.from(this.#scanCyclePendingReconsiderStepIds.keys())
              : [];
          if (withheldDueStepIds.length > 0) {
            hitDueInspectionCap = true;
          }
          const activeDueStepIds =
            this.#enableMultiTenantFairness &&
            !dueBudgetExhausted &&
            this.#scanCyclePendingReconsiderStepIds.size > 0
              ? Array.from(this.#scanCyclePendingReconsiderStepIds.keys()).filter(
                  (stepId) =>
                    !handledStepIds.has(stepId) &&
                    !this.#preflightDeferredUntilMs.has(stepId) &&
                    !this.#activeStepIds.has(stepId),
                )
              : [];
          const excludedStepIds = Array.from(
            new Set<string>([
              ...handledStepIds,
              ...this.#preflightDeferredUntilMs.keys(),
              ...(this.#enableMultiTenantFairness ? activeScanCycleDeferredStepIds.keys() : []),
              ...withheldDueStepIds,
              ...this.#activeStepIds,
            ]),
          );
          const currentCursor: CandidateScanCursor | null = cursor;
          const queryParams: unknown[] = [
            scanLimit,
            this.#modelGateway !== undefined,
            tierMinBudgets.T1 !== null ? tierMinBudgets.T1.toString() : null,
            tierMinBudgets.T2 !== null ? tierMinBudgets.T2.toString() : null,
            tierMinBudgets.T3 !== null ? tierMinBudgets.T3.toString() : null,
            tierMinBudgets.T4 !== null ? tierMinBudgets.T4.toString() : null,
            tierMinBudgets.T5 !== null ? tierMinBudgets.T5.toString() : null,
            excludedStepIds,
          ];
          const needsTickNow =
            this.#enableMultiTenantFairness || this.#stepAgingIntervalSeconds > 0;
          let tickNowParamIdx = -1;
          if (needsTickNow) {
            tickNowParamIdx = queryParams.length + 1;
            queryParams.push(tickNowIso);
          }
          let agingSecParamIdx = -1;
          let effectivePriorityExpr = '(t.priority::bigint)';
          if (this.#stepAgingIntervalSeconds > 0) {
            agingSecParamIdx = queryParams.length + 1;
            queryParams.push(this.#stepAgingIntervalSeconds);
            effectivePriorityExpr = `(t.priority::bigint + FLOOR(GREATEST(0, EXTRACT(EPOCH FROM ($${tickNowParamIdx}::timestamptz - s.created_at))) / $${agingSecParamIdx}::double precision)::bigint)`;
          }
          let dueIdsParamIdx = -1;
          let isDueSelectExpr = 'false';
          if (activeDueStepIds.length > 0) {
            dueIdsParamIdx = queryParams.length + 1;
            queryParams.push(activeDueStepIds);
            isDueSelectExpr = `(s.id = ANY($${dueIdsParamIdx}::uuid[]))`;
          }
          let overflowFloorClause = '';
          if (this.#enableMultiTenantFairness && activeOverflowFloors.size > 0) {
            const ovCompanyIds: string[] = [];
            const ovBasePriorities: string[] = [];
            const ovCreatedAtIsos: string[] = [];
            const ovStepIds: string[] = [];
            const ovSnapshotAtIsos: string[] = [];
            for (const [companyId, floor] of activeOverflowFloors) {
              ovCompanyIds.push(companyId);
              ovBasePriorities.push(floor.basePriority.toString());
              ovCreatedAtIsos.push(floor.createdAtIso);
              ovStepIds.push(floor.stepId);
              ovSnapshotAtIsos.push(floor.snapshotCreatedAtIso);
            }
            const ovCompanyIdx = queryParams.length + 1;
            const ovBasePrioIdx = queryParams.length + 2;
            const ovCreatedAtIdx = queryParams.length + 3;
            const ovStepIdIdx = queryParams.length + 4;
            const ovSnapshotAtIdx = queryParams.length + 5;
            queryParams.push(
              ovCompanyIds,
              ovBasePriorities,
              ovCreatedAtIsos,
              ovStepIds,
              ovSnapshotAtIsos,
            );
            const ovEffectivePriorityExpr =
              this.#stepAgingIntervalSeconds > 0
                ? `(ov.base_priority + FLOOR(GREATEST(0, EXTRACT(EPOCH FROM ($${tickNowParamIdx}::timestamptz - ov.created_at))) / $${agingSecParamIdx}::double precision)::bigint)`
                : `ov.base_priority`;
            const dueExemptPrefix =
              dueIdsParamIdx > 0 ? `s.id = ANY($${dueIdsParamIdx}::uuid[]) OR ` : '';
            overflowFloorClause = `AND (
              ${dueExemptPrefix}NOT EXISTS (
                SELECT 1
                FROM unnest(
                  $${ovCompanyIdx}::uuid[],
                  $${ovBasePrioIdx}::bigint[],
                  $${ovCreatedAtIdx}::timestamptz[],
                  $${ovStepIdIdx}::uuid[],
                  $${ovSnapshotAtIdx}::timestamptz[]
                ) AS ov(company_id, base_priority, created_at, step_id, snapshot_created_at)
                WHERE ov.company_id = s.company_id
                  AND s.created_at <= ov.snapshot_created_at
                  AND (
                    (${effectivePriorityExpr}) > ${ovEffectivePriorityExpr}
                    OR (
                      (${effectivePriorityExpr}) = ${ovEffectivePriorityExpr}
                      AND (
                        s.created_at < ov.created_at
                        OR (s.created_at = ov.created_at AND s.id <= ov.step_id)
                      )
                    )
                  )
              )
            )`;
          }
          let keysetClause = '';
          if (currentCursor !== null) {
            const fairIdx = queryParams.length + 1;
            const lastSrvIdx = queryParams.length + 2;
            const dueCursorIdx = queryParams.length + 3;
            const basePIdx = queryParams.length + 4;
            const cIdx = queryParams.length + 5;
            const idIdx = queryParams.length + 6;
            queryParams.push(
              currentCursor.fairRank.toString(),
              currentCursor.tenantLastServicedUs.toString(),
              currentCursor.isDueReconsider,
              currentCursor.basePriority.toString(),
              currentCursor.createdAtIso,
              currentCursor.stepId,
            );
            const cursorEffectivePriorityExpr =
              this.#stepAgingIntervalSeconds > 0
                ? `($${basePIdx}::bigint + FLOOR(GREATEST(0, EXTRACT(EPOCH FROM ($${tickNowParamIdx}::timestamptz - $${cIdx}::timestamptz))) / $${agingSecParamIdx}::double precision)::bigint)`
                : `$${basePIdx}::bigint`;
            keysetClause = `AND (
                 rc.fair_rank_num > $${fairIdx}::bigint
                 OR (
                   rc.fair_rank_num = $${fairIdx}::bigint
                   AND (
                     rc.tenant_last_serviced_us > $${lastSrvIdx}::bigint
                     OR (
                       rc.tenant_last_serviced_us = $${lastSrvIdx}::bigint
                       AND (
                         rc.is_due_reconsider < $${dueCursorIdx}::boolean
                         OR (
                           rc.is_due_reconsider = $${dueCursorIdx}::boolean
                           AND (
                             rc.effective_priority_num < ${cursorEffectivePriorityExpr}
                             OR (
                               rc.effective_priority_num = ${cursorEffectivePriorityExpr}
                               AND (
                                 rc.step_created_at > $${cIdx}::timestamptz
                                 OR (rc.step_created_at = $${cIdx}::timestamptz AND rc.step_id > $${idIdx}::uuid)
                               )
                             )
                           )
                         )
                       )
                     )
                   )
                 )
               )`;
          }

          const fairRankCteClause = this.#enableMultiTenantFairness
            ? `, company_running AS (
                 SELECT s_run.company_id, COUNT(*)::bigint AS active_running
                 FROM opc.step s_run
                 JOIN opc.company_guard cg_run ON cg_run.company_id = s_run.company_id
                 WHERE s_run.status = 'RUNNING'
                   AND EXISTS (
                     SELECT 1
                     FROM opc.lease l_run
                     WHERE l_run.company_id = s_run.company_id
                       AND l_run.step_id = s_run.id
                       AND l_run.active = true
                       AND l_run.revoked = false
                       AND l_run.expires_at > $${tickNowParamIdx}::timestamptz
                       AND l_run.stop_epoch = cg_run.stop_epoch
                       AND l_run.recovery_epoch = cg_run.recovery_epoch
                   )
                 GROUP BY s_run.company_id
               ),
               company_last_serviced AS (
                 SELECT
                   l_srv.company_id,
                   (EXTRACT(EPOCH FROM MAX(l_srv.created_at)) * 1000000)::bigint AS last_serviced_us
                 FROM opc.lease l_srv
                 WHERE l_srv.company_id IN (SELECT DISTINCT company_id FROM eligible_candidates)
                 GROUP BY l_srv.company_id
               ),
               ranked_candidates AS (
                 SELECT
                   ec.*,
                   (
                     COALESCE(cr.active_running, 0::bigint) +
                     ROW_NUMBER() OVER (
                       PARTITION BY ec.company_id
                       ORDER BY ec.is_due_reconsider DESC, ec.effective_priority_num DESC, ec.step_created_at ASC, ec.step_id ASC
                     )::bigint
                   )::bigint AS fair_rank_num,
                   COALESCE(cls.last_serviced_us, 0::bigint)::bigint AS tenant_last_serviced_us
                 FROM eligible_candidates ec
                 LEFT JOIN company_running cr ON cr.company_id = ec.company_id
                 LEFT JOIN company_last_serviced cls ON cls.company_id = ec.company_id
               )`
            : `, ranked_candidates AS (
                 SELECT
                   ec.*,
                   0::bigint AS fair_rank_num,
                   0::bigint AS tenant_last_serviced_us
                 FROM eligible_candidates ec
               )`;

          const stepsRes: { readonly rows: readonly RawReadyStepCandidate[] } =
            await this.#pool.query<RawReadyStepCandidate>(
            `WITH eligible_candidates AS (
               SELECT
                 s.company_id,
                 s.task_id,
                 t.priority::text AS task_priority,
                 (${effectivePriorityExpr})::bigint AS effective_priority_num,
                 (${isDueSelectExpr}) AS is_due_reconsider,
                 s.created_at AS step_created_at,
                 to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS step_created_at_raw,
                 t.title AS task_title,
                 t.goal AS task_goal,
                 t.acceptance_criteria AS task_acceptance_criteria,
                 t.business_scope AS task_business_scope,
                 s.id AS step_id,
                 s.step_key,
                 s.title AS step_title,
                 s.capability_ref AS step_capability_ref,
                 s.status AS step_status,
                 s.version AS step_version,
                 s.execution_tier,
                 s.assigned_principal_id,
                 s.envelope_id AS step_envelope_id,
                 t.envelope_id AS task_envelope_id,
                 ${orchSelectFields}
               FROM opc.step s
               JOIN opc.task t ON t.company_id = s.company_id AND t.id = s.task_id
               JOIN opc.company_guard cg ON cg.company_id = s.company_id
               WHERE ${baseEligibleWhereClause}
                 AND NOT (s.id = ANY($8::uuid[]))
                 ${overflowFloorClause}
             )
             ${fairRankCteClause}
             SELECT
               rc.company_id,
               rc.task_id,
               rc.task_priority,
               rc.effective_priority_num::text AS effective_priority,
               rc.fair_rank_num::text AS fair_rank,
               rc.tenant_last_serviced_us::text AS tenant_last_serviced_us,
               rc.is_due_reconsider,
               rc.step_created_at_raw,
               rc.task_title,
               rc.task_goal,
               rc.task_acceptance_criteria,
               rc.task_business_scope,
               rc.step_id,
               rc.step_key,
               rc.step_title,
               rc.step_capability_ref,
               rc.step_status,
               rc.step_version,
               rc.execution_tier,
               rc.assigned_principal_id,
               rc.step_envelope_id,
               rc.task_envelope_id,
               rc.task_org_id,
               rc.created_by_principal_id,
               rc.task_plan_version,
               rc.task_metadata_json,
               rc.step_plan_version,
               rc.required_capabilities_json,
               rc.required_role_ref,
               rc.fallback_policy,
               rc.acceptance_criteria_json,
               rc.input_json,
               rc.blocked_reason
             FROM ranked_candidates rc
             WHERE true
               ${keysetClause}
             ORDER BY
               rc.fair_rank_num ASC,
               rc.tenant_last_serviced_us ASC,
               rc.is_due_reconsider DESC,
               rc.effective_priority_num DESC,
               rc.step_created_at ASC,
               rc.step_id ASC
             LIMIT $1`,
            queryParams,
          );

          let nextIdx = 0;
          let inFlight = 0;
          const pageProgress: {
            lastInspectedRowIdx: number;
            lastInspectedRow: RawReadyStepCandidate | null;
            stoppedByInspectionLimit: boolean;
          } = {
            lastInspectedRowIdx: -1,
            lastInspectedRow: null,
            stoppedByInspectionLimit: false,
          };
          const runWorker = async (): Promise<void> => {
            while (!this.#stopped && !rerankAfterPreflightReject && !hitDueInspectionCapThisPage) {
              if (executedSteps + inFlight >= this.#maxStepsPerTick) {
                return;
              }
              if (inspectedCandidates >= maxCandidatesPerTick) {
                pageProgress.stoppedByInspectionLimit = true;
                return;
              }
              let candidate: RawReadyStepCandidate | undefined;
              let candidateIdx = -1;
              let candidateIsDue = false;
              while (nextIdx < stepsRes.rows.length) {
                const idx = nextIdx;
                const row = stepsRes.rows[idx]!;
                const rowIsDue =
                  row.is_due_reconsider || this.#scanCyclePendingReconsiderStepIds.has(row.step_id);
                if (
                  this.#enableMultiTenantFairness &&
                  rowIsDue &&
                  inspectedDueCandidates >= MAX_EXPIRED_RECONSIDER_PER_TICK
                ) {
                  hitDueInspectionCap = true;
                  hitDueInspectionCapThisPage = true;
                  return;
                }
                nextIdx += 1;
                if (handledStepIds.has(row.step_id) || this.#activeStepIds.has(row.step_id)) {
                  continue;
                }
                if (row.execution_tier !== 'T0' && this.#modelGateway === undefined) {
                  continue;
                }
                candidate = row;
                candidateIdx = idx;
                candidateIsDue = rowIsDue;
                break;
              }
              if (candidate === undefined) {
                return;
              }
              handledStepIds.add(candidate.step_id);
              if (candidateIsDue) {
                inspectedDueCandidates += 1;
                this.#scanCyclePendingReconsiderStepIds.delete(candidate.step_id);
              }
              inspectedCandidates += 1;
              if (candidateIdx > pageProgress.lastInspectedRowIdx) {
                pageProgress.lastInspectedRowIdx = candidateIdx;
                pageProgress.lastInspectedRow = candidate;
              }
              if (inspectedCandidates >= maxCandidatesPerTick) {
                pageProgress.stoppedByInspectionLimit = true;
              }
              inFlight += 1;
              try {
                const outcome = await this.#executeReadyStepCandidate(
                  candidate,
                  stepCounters,
                  errors,
                );
                if (outcome === 'executed' || outcome === 'setup_parked') {
                  this.#preflightDeferredUntilMs.delete(candidate.step_id);
                  this.#scanCycleDeferredStepIds.delete(candidate.step_id);
                  this.#scanCyclePendingReconsiderStepIds.delete(candidate.step_id);
                  activeScanCycleDeferredStepIds.delete(candidate.step_id);
                  if (outcome === 'executed') {
                    executedSteps += 1;
                  }
                } else if (
                  outcome === 'preflight_rejected' &&
                  !this.#activeStepIds.has(candidate.step_id)
                ) {
                  this.#preflightDeferredUntilMs.set(
                    candidate.step_id,
                    Date.now() + PREFLIGHT_DEFER_MS,
                  );
                  const rejectedAtTickIso =
                    compareIsoTimestamps(tickNowIso, candidate.step_created_at_raw) >= 0
                      ? tickNowIso
                      : candidate.step_created_at_raw;
                  tickRejectedEntries.set(candidate.step_id, {
                    companyId: candidate.company_id,
                    basePriority: BigInt(candidate.task_priority),
                    createdAtIso: candidate.step_created_at_raw,
                    stepId: candidate.step_id,
                    rejectedAtTickIso,
                    fromDueReconsider: candidateIsDue,
                  });
                  if (this.#enableMultiTenantFairness) {
                    rerankAfterPreflightReject = true;
                  }
                }
              } catch (err: unknown) {
                errors.push(
                  `executeStep(${candidate.step_id}): ${err instanceof Error ? err.message : String(err)}`,
                );
              } finally {
                inFlight -= 1;
              }
            }
          };

          const workerCount = Math.min(
            poolConcurrency,
            Math.max(0, this.#maxStepsPerTick - executedSteps),
            stepsRes.rows.length,
          );
          if (workerCount > 0) {
            await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
          }

          if (this.#stopped || executedSteps >= this.#maxStepsPerTick) {
            break;
          }

          if (
            pageProgress.stoppedByInspectionLimit ||
            inspectedCandidates >= maxCandidatesPerTick
          ) {
            hitInspectionLimit = true;
            const inspectedTail = pageProgress.lastInspectedRow;
            if (inspectedTail !== null) {
              BigInt(inspectedTail.effective_priority);
              cursor = {
                fairRank: BigInt(inspectedTail.fair_rank),
                tenantLastServicedUs: BigInt(inspectedTail.tenant_last_serviced_us),
                isDueReconsider: inspectedTail.is_due_reconsider,
                basePriority: BigInt(inspectedTail.task_priority),
                createdAtIso: inspectedTail.step_created_at_raw,
                stepId: inspectedTail.step_id,
              };
            }
            break;
          }

          if (rerankAfterPreflightReject || hitDueInspectionCapThisPage) {
            cursor = currentCursor;
            continue;
          }

          page += 1;
          if (stepsRes.rows.length < scanLimit) {
            if (cursor !== null && !wrapped) {
              cursor = null;
              wrapped = true;
              continue;
            }
            if (
              this.#enableMultiTenantFairness &&
              (activeScanCycleDeferredStepIds.size > 0 || activeOverflowFloors.size > 0) &&
              !scanCycleWrapped
            ) {
              activeScanCycleDeferredStepIds.clear();
              activeOverflowFloors.clear();
              if (!hitDueInspectionCap) {
                this.#scanCyclePendingReconsiderStepIds.clear();
              }
              scanCycleWrapped = true;
              cursor = null;
              continue;
            }
            if (hitDueInspectionCap && this.#scanCyclePendingReconsiderStepIds.size > 0) {
              break;
            }
            reachedEnd = true;
            break;
          }
          const lastRow: RawReadyStepCandidate = stepsRes.rows[stepsRes.rows.length - 1]!;
          BigInt(lastRow.effective_priority);
          cursor = {
            fairRank: BigInt(lastRow.fair_rank),
            tenantLastServicedUs: BigInt(lastRow.tenant_last_serviced_us),
            isDueReconsider: lastRow.is_due_reconsider,
            basePriority: BigInt(lastRow.task_priority),
            createdAtIso: lastRow.step_created_at_raw,
            stepId: lastRow.step_id,
          };
        }

        const hitScanBudget =
          page >= MAX_CANDIDATE_SCAN_PAGES ||
          hitInspectionLimit ||
          inspectedCandidates >= maxCandidatesPerTick;
        if (this.#enableMultiTenantFairness) {
          this.#candidateScanResumeCursor = null;
          if (
            !this.#stopped &&
            !reachedEnd &&
            (hitScanBudget ||
              activeScanCycleDeferredStepIds.size > 0 ||
              this.#scanCyclePendingReconsiderStepIds.size > 0 ||
              activeOverflowFloors.size > 0 ||
              (hadScanCycleState && tickRejectedEntries.size > 0))
          ) {
            for (const pendingStepId of this.#scanCyclePendingReconsiderStepIds.keys()) {
              if (handledStepIds.has(pendingStepId)) {
                this.#scanCyclePendingReconsiderStepIds.delete(pendingStepId);
              }
            }
            const nextScanCycleDeferred = new Map<string, ScanCycleDeferredEntry>();
            for (const [stepId, entry] of activeScanCycleDeferredStepIds) {
              if (handledStepIds.has(stepId) || tickRejectedEntries.has(stepId)) {
                continue;
              }
              const remaining = Math.max(0, entry.ticksRemaining - 1);
              nextScanCycleDeferred.set(stepId, {
                ...entry,
                ticksRemaining: remaining,
              });
            }
            for (const [stepId, meta] of tickRejectedEntries) {
              nextScanCycleDeferred.delete(stepId);
              nextScanCycleDeferred.set(stepId, {
                ...meta,
                expiresAtMs: nowMs + SCAN_CYCLE_PROGRESS_MAX_MS,
                ticksRemaining: SCAN_CYCLE_PROGRESS_MAX_TICKS,
              });
            }
            const nextOverflowFloors = new Map<string, ScanCycleOverflowFloor>(
              activeOverflowFloors,
            );
            const advancedOverflowCompanies = new Set<string>();
            while (nextScanCycleDeferred.size > this.#maxScanCycleDeferredSteps) {
              const firstIter = nextScanCycleDeferred.entries().next();
              if (firstIter.done) {
                break;
              }
              const [oldestStepId, oldestEntry] = firstIter.value;
              nextScanCycleDeferred.delete(oldestStepId);
              // Only contiguous ordinary-scan rejections may advance the per-company overflow
              // floor so out-of-order due reconsiderations never leap over uninspected steps.
              if (oldestEntry.fromDueReconsider) {
                continue;
              }
              const existingFloor = nextOverflowFloors.get(oldestEntry.companyId);
              if (existingFloor === undefined) {
                nextOverflowFloors.set(oldestEntry.companyId, {
                  basePriority: oldestEntry.basePriority,
                  createdAtIso: oldestEntry.createdAtIso,
                  stepId: oldestEntry.stepId,
                  snapshotCreatedAtIso: oldestEntry.rejectedAtTickIso,
                  expiresAtMs: nowMs + SCAN_CYCLE_PROGRESS_MAX_MS,
                  ticksRemaining: SCAN_CYCLE_PROGRESS_MAX_TICKS,
                });
                advancedOverflowCompanies.add(oldestEntry.companyId);
              } else {
                const orderCmp = compareIntraCompanyScanOrder(
                  oldestEntry,
                  existingFloor,
                  tickNowUs,
                  this.#stepAgingIntervalSeconds,
                );
                if (orderCmp >= 0) {
                  const nextSnapshotCreatedAtIso =
                    compareIsoTimestamps(
                      existingFloor.snapshotCreatedAtIso,
                      oldestEntry.rejectedAtTickIso,
                    ) >= 0
                      ? existingFloor.snapshotCreatedAtIso
                      : oldestEntry.rejectedAtTickIso;
                  nextOverflowFloors.set(oldestEntry.companyId, {
                    basePriority: oldestEntry.basePriority,
                    createdAtIso: oldestEntry.createdAtIso,
                    stepId: oldestEntry.stepId,
                    snapshotCreatedAtIso: nextSnapshotCreatedAtIso,
                    expiresAtMs: nowMs + SCAN_CYCLE_PROGRESS_MAX_MS,
                    ticksRemaining: SCAN_CYCLE_PROGRESS_MAX_TICKS,
                  });
                  advancedOverflowCompanies.add(oldestEntry.companyId);
                }
              }
            }
            for (const [companyId, floor] of nextOverflowFloors) {
              if (advancedOverflowCompanies.has(companyId)) {
                continue;
              }
              const remaining = floor.ticksRemaining - 1;
              if (remaining <= 0 || floor.expiresAtMs <= nowMs) {
                nextOverflowFloors.delete(companyId);
              } else {
                nextOverflowFloors.set(companyId, {
                  ...floor,
                  ticksRemaining: remaining,
                });
              }
            }
            this.#scanCycleDeferredStepIds = nextScanCycleDeferred;
            this.#scanCycleOverflowFloorByCompany = nextOverflowFloors;
          } else {
            this.#scanCycleDeferredStepIds.clear();
            this.#scanCyclePendingReconsiderStepIds.clear();
            this.#scanCycleOverflowFloorByCompany.clear();
          }
        } else if (
          !this.#stopped &&
          executedSteps < this.#maxStepsPerTick &&
          !reachedEnd &&
          hitScanBudget &&
          cursor !== null
        ) {
          this.#candidateScanResumeCursor = cursor;
          this.#scanCycleDeferredStepIds.clear();
          this.#scanCyclePendingReconsiderStepIds.clear();
          this.#scanCycleOverflowFloorByCompany.clear();
        } else {
          this.#candidateScanResumeCursor = null;
          this.#scanCycleDeferredStepIds.clear();
          this.#scanCyclePendingReconsiderStepIds.clear();
          this.#scanCycleOverflowFloorByCompany.clear();
        }

        if (hasDiagnosticTable && !this.#stopped) {
          await this.#diagnoseBlockedReadySteps(
            hasOrchColumns,
            hasContinuityTable,
            tierMinBudgets,
            handledStepIds,
            errors,
            stepCounters,
          );
        }
        } catch (err: unknown) {
          errors.push(`step_scan: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return {
      executedSteps,
      enqueuedAttentionItems: stepCounters.enqueuedAttentionItems,
      recordedCanaryTelemetry: stepCounters.recordedCanaryTelemetry,
      errors,
    };
  }

  async #executeReadyStepCandidate(
    candidate: RawReadyStepCandidate,
    stepCounters: StepTickMutableCounters,
    stepErrors: string[],
  ): Promise<ReadyStepDispatchOutcome> {
    if (this.#artifactStore === undefined) {
      return 'preflight_rejected';
    }
    if (this.#activeStepIds.has(candidate.step_id)) {
      return 'already_active';
    }
    this.#activeStepIds.add(candidate.step_id);
    try {
      return await this.#executeReadyStepCandidateLocked(candidate, stepCounters, stepErrors);
    } finally {
      this.#activeStepIds.delete(candidate.step_id);
    }
  }

  async #executeReadyStepCandidateLocked(
    candidate: RawReadyStepCandidate,
    stepCounters: StepTickMutableCounters,
    stepErrors: string[],
  ): Promise<ReadyStepDispatchOutcome> {
    if (this.#artifactStore === undefined) {
      return 'preflight_rejected';
    }
    const cid = toCompanyId(candidate.company_id);
    const expectedStepVersion = parseSafeIntColumn(candidate.step_version, 'step.version');
    const preClaimGuard = {
      expectedStepVersion,
      expectedStepStatus: candidate.step_status,
    } as const;
    const hasMediaTable = await this.#checkMediaAttachmentTable();
    let hasDiagnosticTable = false;
    try {
      hasDiagnosticTable = await this.#checkStepExecutionDiagnosticTable();
    } catch {
      hasDiagnosticTable = false;
    }
    const hasClarificationTable = await this.#checkClarificationRequestTable();
    const hasOrchColumns = await this.#checkOrch0010Columns();
    const parentTaskId = await this.#resolveAuthorizedParentTaskId(
      cid,
      candidate.task_id,
      candidate.task_metadata_json,
    );

    // Pre-resolve canary scope target before reserving budget or claiming step
    const canaryScopeCandidates = [
      candidate.step_capability_ref?.trim() || null,
      candidate.task_business_scope?.trim() || null,
    ].filter(
      (scope, idx, arr): scope is string =>
        scope !== null &&
        scope !== '*' &&
        !scope.includes('..') &&
        !scope.startsWith('/') &&
        !scope.includes(':') &&
        arr.indexOf(scope) === idx,
    );
    let canaryResolution: CanaryRuntimeTargetResolution | null = null;
    if (canaryScopeCandidates.length > 0 && (await this.#checkCanaryRolloutTable())) {
      for (const candidateScope of canaryScopeCandidates) {
        const resolved = await resolveCanaryRuntimeTarget(
          this.#pool,
          cid,
          candidateScope,
          candidate.step_id,
        );
        if (canaryResolution === null) {
          canaryResolution = resolved;
        } else if (
          !canaryResolution.scopeHalted &&
          canaryResolution.rolloutId === null &&
          canaryResolution.targetHash === null &&
          canaryResolution.artifactRef === null &&
          (resolved.scopeHalted ||
            resolved.rolloutId !== null ||
            resolved.targetHash !== null ||
            resolved.artifactRef !== null)
        ) {
          canaryResolution = resolved;
        }
        if (resolved.scopeHalted || resolved.rolloutId !== null) {
          canaryResolution = resolved;
          break;
        }
      }
      if (canaryResolution !== null) {
        this.#onCanaryRouteResolved?.(canaryResolution, candidate.step_id);
      }
    }

    if (canaryResolution?.scopeHalted === true) {
      const diagRes = await this.#recordBlockedDiagnostic(
        hasDiagnosticTable,
        hasOrchColumns,
        {
          companyId: cid,
          taskId: candidate.task_id,
          stepId: candidate.step_id,
          sourceOrgId: candidate.task_org_id,
          planVersion: candidate.step_plan_version,
          selectionReason: '金丝雀发布作用域已触发回滚暂停保护',
          blockedCode: 'CANARY_SCOPE_HALTED',
          blockedNextAction: '当前能力作用域已被金丝雀回滚保护暂停，请先在自研演进面板检查并恢复基线作用域。',
          preClaimGuard,
        },
        stepCounters,
      );
      return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
    }

    let releaseBinding: VerifiedReleaseExecutionBinding | null = null;
    if (
      canaryResolution !== null &&
      (canaryResolution.selectedTarget === 'CANDIDATE' ||
        canaryResolution.rolloutId !== null ||
        canaryResolution.targetHash !== null ||
        canaryResolution.artifactRef !== null ||
        canaryResolution.migrationHalted)
    ) {
      if (canaryResolution.selectedTarget === 'CANDIDATE') {
        if (
          canaryResolution.migrationHalted ||
          canaryResolution.rolloutId === null ||
          canaryResolution.workerEpoch === null ||
          canaryResolution.proposalId === null ||
          canaryResolution.targetHash === null ||
          canaryResolution.artifactRef === null ||
          canaryResolution.artifactSha256 === null
        ) {
          throw new OpcError(
            'FORBIDDEN',
            'Candidate canary target lacks attested executable artifact binding or active fencing epoch',
            {
              stepId: candidate.step_id,
              scopeRef: canaryResolution.scopeRef,
              rolloutId: canaryResolution.rolloutId,
              workerEpoch: canaryResolution.workerEpoch,
              proposalId: canaryResolution.proposalId,
              targetHash: canaryResolution.targetHash,
              artifactRef: canaryResolution.artifactRef,
              migrationHalted: canaryResolution.migrationHalted,
            },
          );
        }
        const artifactBytes = await verifyBoundArtifactInStore(
          this.#artifactStore,
          canaryResolution.artifactRef,
          canaryResolution.artifactSha256,
        );
        releaseBinding = {
          selectedTarget: 'CANDIDATE',
          scopeRef: canaryResolution.scopeRef,
          rolloutId: canaryResolution.rolloutId,
          workerEpoch: canaryResolution.workerEpoch,
          proposalId: canaryResolution.proposalId,
          executedReleaseHash: canaryResolution.targetHash,
          executedArtifactRef: canaryResolution.artifactRef,
          executedArtifactSha256: canaryResolution.artifactSha256,
          verifiedArtifactContent: Buffer.from(artifactBytes).toString('utf8'),
        };
      } else {
        if ((canaryResolution.artifactRef !== null) !== (canaryResolution.artifactSha256 !== null)) {
          throw new OpcError(
            'FORBIDDEN',
            'Baseline release target has incomplete artifact binding metadata',
            {
              stepId: candidate.step_id,
              scopeRef: canaryResolution.scopeRef,
              artifactRef: canaryResolution.artifactRef,
            },
          );
        }
        let verifiedBaselineContent: string | null = null;
        if (canaryResolution.artifactRef !== null && canaryResolution.artifactSha256 !== null) {
          const baselineBytes = await verifyBoundArtifactInStore(
            this.#artifactStore,
            canaryResolution.artifactRef,
            canaryResolution.artifactSha256,
          );
          verifiedBaselineContent = Buffer.from(baselineBytes).toString('utf8');
        }
        releaseBinding = {
          selectedTarget: 'BASELINE',
          scopeRef: canaryResolution.scopeRef,
          rolloutId: null,
          workerEpoch: null,
          proposalId: null,
          executedReleaseHash: canaryResolution.targetHash,
          executedArtifactRef: canaryResolution.artifactRef,
          executedArtifactSha256: canaryResolution.artifactSha256,
          verifiedArtifactContent: verifiedBaselineContent,
        };
      }
    }

    // Resolve reconciler principal (human | service with action.reconcile)
    const reconcilerRes = await this.#pool.query<{ readonly id: string }>(
      `SELECT p.id
       FROM opc.principal p
       JOIN opc.grant_record g
         ON g.company_id = p.company_id
        AND g.principal_id = p.id
        AND g.revoked_at IS NULL
        AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
       WHERE p.company_id = $1
         AND p.active = true
         AND p.kind IN ('human', 'service')
         AND g.permission = 'action.reconcile'
       ORDER BY p.created_at ASC
       LIMIT 1`,
      [cid],
    );
    const reconcilerPrincipalId =
      reconcilerRes.rows[0] !== undefined ? toPrincipalId(reconcilerRes.rows[0].id) : undefined;

    const kernelCanaryContext =
      releaseBinding !== null && releaseBinding.selectedTarget === 'CANDIDATE'
        ? {
            rolloutId: releaseBinding.rolloutId,
            workerEpoch: releaseBinding.workerEpoch,
            canaryProposalId: releaseBinding.proposalId,
            executedReleaseHash: releaseBinding.executedReleaseHash,
            executedArtifactRef: releaseBinding.executedArtifactRef,
          }
        : releaseBinding !== null &&
            (releaseBinding.executedReleaseHash !== null ||
              releaseBinding.executedArtifactRef !== null)
          ? {
              executedReleaseHash: releaseBinding.executedReleaseHash,
              executedArtifactRef: releaseBinding.executedArtifactRef,
            }
          : undefined;

    let claimedRunId: RunId | null = null;
    let pendingPreClaim: KernelClaimStepResult | null = null;
    let activeSetupClaim: KernelClaimStepResult | null = null;
    let executionHandoffCompleted = false;
    let claimedContext: {
      runId: RunId;
      leaseId: LeaseId;
      fencingEpoch: number;
      expiresAtMs: number;
      leaseTtlMs: number;
    } | null = null;

    let taskThreadId: string | null = null;
    if (hasClarificationTable || hasMediaTable) {
      const threadRes = await this.#pool
        .query<{ readonly id: string }>(
          `SELECT id
           FROM opc.conversation_thread
           WHERE company_id = $1 AND task_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [cid, candidate.task_id],
        )
        .catch(() => ({ rows: [] as ReadonlyArray<{ readonly id: string }> }));
      taskThreadId = threadRes.rows[0]?.id ?? null;
    }

    const baseKernelPort = createKernelRuntimePort({
      bus: this.#bus,
      ...(reconcilerPrincipalId !== undefined
        ? { defaultReconcilerPrincipalId: reconcilerPrincipalId }
        : {}),
      ...(taskThreadId !== null ? { defaultThreadId: taskThreadId } : {}),
      ...(kernelCanaryContext !== undefined ? { canaryContext: kernelCanaryContext } : {}),
    });
    const kernelPort: RuntimeKernelPort = {
      ...baseKernelPort,
      claimStep: async (claimInput) => {
        const claimed =
          pendingPreClaim !== null
            ? (() => {
                const cached = pendingPreClaim;
                pendingPreClaim = null;
                return cached;
              })()
            : await baseKernelPort.claimStep(claimInput);
        claimedRunId = claimed.runId;
        const leaseTtlMs = claimInput.leaseTtlMs ?? 30_000;
        const parsedExpires = Date.parse(claimed.expiresAt);
        claimedContext = {
          runId: claimed.runId,
          leaseId: claimed.leaseId,
          fencingEpoch: claimed.fencingEpoch,
          expiresAtMs: Number.isFinite(parsedExpires) ? parsedExpires : Date.now() + leaseTtlMs,
          leaseTtlMs,
        };
        return claimed;
      },
      heartbeat: async (hbInput) => {
        const hbRes = await baseKernelPort.heartbeat(hbInput);
        if (
          claimedContext !== null &&
          hbInput.leaseId === claimedContext.leaseId &&
          hbInput.fencingEpoch === claimedContext.fencingEpoch
        ) {
          const parsedExpires = Date.parse(hbRes.expiresAt);
          if (Number.isFinite(parsedExpires)) {
            claimedContext.expiresAtMs = parsedExpires;
          }
        }
        return hbRes;
      },
    };

    const recordedMaterialSources: StepSourceEntry[] = [];

    if (
      this.#mcpGateway instanceof ManagedMcpGateway &&
      this.#artifactStore !== undefined &&
      this.#sandboxRunner !== undefined
    ) {
      try {
        await reconcileCompanyPromotedToolsFromDb({
          pool: this.#pool,
          companyId: cid,
          mcpGateway: this.#mcpGateway,
          artifactStore: this.#artifactStore,
          sandboxRunner: this.#sandboxRunner,
        });
      } catch (error: unknown) {
        const pgCode =
          typeof error === 'object' && error !== null && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined;
        if (pgCode !== '42P01' && pgCode !== '3F000') {
          throw error;
        }
      }
    }

    const tenantMcpGateway: HarnessMcpGatewayPort =
      this.#mcpGateway instanceof ManagedMcpGateway
        ? this.#mcpGateway.forCompany(cid)
        : this.#mcpGateway;
    const baseMcpGateway: HarnessMcpGatewayPort =
      releaseBinding !== null
        ? createArtifactBoundMcpGateway(tenantMcpGateway, this.#artifactStore, releaseBinding)
        : tenantMcpGateway;

    const rawBaseTools = await baseMcpGateway.listTools().catch(() => []);
    const unfilteredAvailableTools = appendStepScopedTools(
      rawBaseTools,
      this.#artifactStore !== undefined && hasMediaTable,
      this.#sandboxRunner !== undefined,
    );

    // Decision 1: Qualified Executor Selection & HR Role/Capability Matching
    const executorSelection = await this.#selectQualifiedExecutor(
      cid,
      candidate,
      unfilteredAvailableTools,
    );
    if (!executorSelection.qualified) {
      const diagRes = await this.#recordBlockedDiagnostic(
        hasDiagnosticTable,
        hasOrchColumns,
        {
          companyId: cid,
          taskId: candidate.task_id,
          stepId: candidate.step_id,
          sourceOrgId: candidate.task_org_id,
          planVersion: candidate.step_plan_version,
          selectionReason: executorSelection.selectionReason,
          blockedCode: executorSelection.blockedCode,
          blockedNextAction: executorSelection.blockedNextAction,
          preClaimGuard,
        },
        stepCounters,
      );
      return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
    }

    const selectedWorker = executorSelection.worker;
    const workerPrincipalId = toPrincipalId(selectedWorker.principal_id);
    const manifestToolGuard = buildWorkerManifestToolGuard(selectedWorker);

    const availableTools =
      manifestToolGuard !== null
        ? unfilteredAvailableTools.filter((tool) =>
            isToolPermittedByWorkerManifest(tool.name, manifestToolGuard),
          )
        : unfilteredAvailableTools;
    const availableToolNames = new Set(availableTools.map((t) => t.name));

    const stepMcpGateway: HarnessMcpGatewayPort =
      this.#artifactStore !== undefined && hasMediaTable
        ? this.#createStepScopedMcpGateway({
            delegate: baseMcpGateway,
            companyId: cid,
            taskId: toTaskId(candidate.task_id),
            stepId: toStepId(candidate.step_id),
            parentTaskId,
            hasClarificationTable,
            getWorkerPrincipalId: () => workerPrincipalId,
            manifestToolGuard,
            availableTools,
            ...(this.#sandboxRunner !== undefined ? { sandboxRunner: this.#sandboxRunner } : {}),
            artifactStore: this.#artifactStore,
            kernelPort,
            getClaimedContext: () => claimedContext,
            verifyCanaryBinding: async () => {
              if (
                releaseBinding !== null &&
                releaseBinding.executedArtifactRef !== null &&
                releaseBinding.executedArtifactSha256 !== null
              ) {
                await verifyBoundArtifactInStore(
                  this.#artifactStore!,
                  releaseBinding.executedArtifactRef,
                  releaseBinding.executedArtifactSha256,
                );
              }
            },
            recordMaterialSource: (entry) => {
              recordedMaterialSources.push(entry);
            },
          })
        : manifestToolGuard !== null
          ? {
              listTools: async () => {
                const tools = await baseMcpGateway.listTools();
                return tools.filter((tool) =>
                  isToolPermittedByWorkerManifest(tool.name, manifestToolGuard),
                );
              },
              ...(typeof baseMcpGateway.isDeterministicReadOnlyTool === 'function'
                ? {
                    isDeterministicReadOnlyTool: (toolName: string) =>
                      isToolPermittedByWorkerManifest(toolName, manifestToolGuard) &&
                      baseMcpGateway.isDeterministicReadOnlyTool!(toolName),
                  }
                : {}),
              ...(typeof baseMcpGateway.managesOwnLeaseKeepalive === 'function'
                ? {
                    managesOwnLeaseKeepalive: (toolName: string) =>
                      baseMcpGateway.managesOwnLeaseKeepalive!(toolName),
                  }
                : {}),
              callTool: async (req, signal) => {
                await this.#assertWorkerManifestToolCallAuthorized(
                  cid,
                  req.toolName,
                  manifestToolGuard,
                  claimedContext,
                );
                return await baseMcpGateway.callTool(req, signal);
              },
            }
          : baseMcpGateway;

    // Resolve usage settler principal (human | service with usage.settle)
    const settlerRes = await this.#pool.query<{ readonly id: string }>(
      `SELECT p.id
       FROM opc.principal p
       JOIN opc.grant_record g
         ON g.company_id = p.company_id
        AND g.principal_id = p.id
        AND g.revoked_at IS NULL
        AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
       WHERE p.company_id = $1
         AND p.active = true
         AND p.kind IN ('human', 'service')
         AND g.permission = 'usage.settle'
       ORDER BY p.created_at ASC
       LIMIT 1`,
      [cid],
    );
    const settlerPrincipalId =
      settlerRes.rows[0] !== undefined ? toPrincipalId(settlerRes.rows[0].id) : undefined;

    // Resolve active provider account (optional)
    const providerRes = await this.#pool.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.provider_account
       WHERE company_id = $1 AND status = 'ACTIVE'
       ORDER BY created_at ASC
       LIMIT 1`,
      [cid],
    );
    const providerAccountId = providerRes.rows[0]?.id ?? null;

    const extraT0Capabilities = availableTools
      .filter((t) => t.riskTier === 'T0' && t.idempotent)
      .map((t) => t.name);
    const rawModelDelegate =
      releaseBinding?.selectedTarget === 'CANDIDATE'
        ? (this.#canaryModelGateway ?? this.#modelGateway)
        : this.#modelGateway;
    const profiles = this.#buildProfileCandidates(extraT0Capabilities, rawModelDelegate);

    // Resolve authoritative budget envelope (step -> task -> company root envelope)
    const tierMinBudgetMicroUsd =
      candidate.execution_tier === 'T0'
        ? 0n
        : this.#minBudgetForTier(candidate.execution_tier, ['json_mode'], rawModelDelegate);
    if (candidate.execution_tier !== 'T0' && tierMinBudgetMicroUsd === null) {
      const diagRes = await this.#recordBlockedDiagnostic(
        hasDiagnosticTable,
        hasOrchColumns,
        {
          companyId: cid,
          taskId: candidate.task_id,
          stepId: candidate.step_id,
          sourceOrgId: candidate.task_org_id,
          planVersion: candidate.step_plan_version,
          executorPrincipalId: selectedWorker.principal_id,
          executorRoleRef: selectedWorker.role_ref,
          executorManifestVersionId: selectedWorker.manifest_version_id,
          selectionReason: executorSelection.selectionReason,
          blockedCode: 'NO_FEASIBLE_PROFILE',
          blockedNextAction: '当前没有支持该执行层级或质量/区域要求的可用模型配置，请检查模型目录或策略配置。',
          preClaimGuard,
        },
        stepCounters,
      );
      return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
    }

    let targetEnvelopeId = candidate.step_envelope_id ?? candidate.task_envelope_id;
    if (targetEnvelopeId === null && tierMinBudgetMicroUsd !== null && tierMinBudgetMicroUsd > 0n) {
      const fallbackEnvRes = await this.#pool.query<{ readonly id: string }>(
        `SELECT e.id
         FROM opc.envelope e
         JOIN opc.budget_account ba ON ba.company_id = e.company_id AND ba.id = e.account_id
         WHERE e.company_id = $1
           AND ba.frozen = false
           AND e.frozen = false
           AND e.closed = false
           AND (
             e.free + ${buildReclaimableStepHeldSql('e.company_id', '$3::uuid', 'e.id')}
           ) >= $2::bigint
         ORDER BY e.created_at ASC
         LIMIT 1`,
        [cid, tierMinBudgetMicroUsd.toString(), candidate.step_id],
      );
      targetEnvelopeId = fallbackEnvRes.rows[0]?.id ?? null;
    }

    let availableFreeMicroUsd = 0n;
    let envelopeBlocked = false;
    if (targetEnvelopeId !== null) {
      const envRes = await this.#pool.query<{
        readonly free: string | number | bigint;
        readonly held: string | number | bigint;
        readonly reclaimable_step_held: string | number | bigint;
        readonly account_frozen: boolean;
        readonly envelope_frozen: boolean;
        readonly envelope_closed: boolean;
      }>(
        `SELECT
           e.free,
           e.held,
           ${buildReclaimableStepHeldSql('e.company_id', '$3::uuid', 'e.id')} AS reclaimable_step_held,
           ba.frozen AS account_frozen,
           e.frozen AS envelope_frozen,
           e.closed AS envelope_closed
         FROM opc.envelope e
         JOIN opc.budget_account ba ON ba.company_id = e.company_id AND ba.id = e.account_id
         WHERE e.company_id = $1 AND e.id = $2`,
        [cid, targetEnvelopeId, candidate.step_id],
      );
      const envRow = envRes.rows[0];
      if (envRow !== undefined) {
        envelopeBlocked =
          envRow.account_frozen || envRow.envelope_frozen || envRow.envelope_closed;
        const rawFree = BigInt(envRow.free);
        const reclaimableStepHeld = BigInt(envRow.reclaimable_step_held);
        const available =
          (rawFree >= 0n ? rawFree : 0n) + (reclaimableStepHeld >= 0n ? reclaimableStepHeld : 0n);
        availableFreeMicroUsd = available >= 0n ? available : 0n;
      }
    }

    // Fail closed for billable non-T0 execution when budget envelope/settler is unavailable, frozen, closed, or below tier profile estimate
    if (candidate.execution_tier !== 'T0') {
      if (settlerPrincipalId === undefined) {
        const diagRes = await this.#recordBlockedDiagnostic(
          hasDiagnosticTable,
          hasOrchColumns,
          {
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            sourceOrgId: candidate.task_org_id,
            planVersion: candidate.step_plan_version,
            executorPrincipalId: selectedWorker.principal_id,
            executorRoleRef: selectedWorker.role_ref,
            executorManifestVersionId: selectedWorker.manifest_version_id,
            selectionReason: executorSelection.selectionReason,
            blockedCode: 'ORCHESTRATION_PERMISSION_MISSING',
            blockedNextAction: '缺少具备预算结算（usage.settle）权限的服务或人工主体，请检查授权配置。',
            preClaimGuard,
          },
          stepCounters,
        );
        return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
      }
      if (
        targetEnvelopeId === null ||
        envelopeBlocked ||
        tierMinBudgetMicroUsd === null ||
        availableFreeMicroUsd < tierMinBudgetMicroUsd
      ) {
        const diagRes = await this.#recordBlockedDiagnostic(
          hasDiagnosticTable,
          hasOrchColumns,
          {
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            sourceOrgId: candidate.task_org_id,
            planVersion: candidate.step_plan_version,
            executorPrincipalId: selectedWorker.principal_id,
            executorRoleRef: selectedWorker.role_ref,
            executorManifestVersionId: selectedWorker.manifest_version_id,
            selectionReason: executorSelection.selectionReason,
            blockedCode: 'BUDGET_INSUFFICIENT',
            blockedNextAction: '当前预算包可用余额不足、已冻结或已关闭，请充值、解冻或分配新的预算包后继续。',
            preClaimGuard,
          },
          stepCounters,
        );
        return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
      }
    }

    const alreadySettledMicroUsd = await this.#getAlreadySettledStepCost(cid, candidate.step_id);

    const stepSources: StepSourceEntry[] = [];
    const strategyMeta: Record<string, unknown> = {
      executionTier: candidate.execution_tier,
      executorSelection: {
        principalId: selectedWorker.principal_id,
        kind: selectedWorker.kind,
        roleRef: selectedWorker.role_ref,
        manifestVersionId: selectedWorker.manifest_version_id,
        selectionReason: executorSelection.selectionReason,
      },
    };

    const contextWorkingState: Record<string, unknown> = {};
    const contextEvidenceRefs: string[] = [];
    if (releaseBinding !== null) {
      contextWorkingState['controlledReleaseDirective'] =
        buildControlledReleaseDirective(releaseBinding);
    }
    if (executorSelection.roleContextBlock !== null) {
      contextWorkingState['executorRoleAndBoundaries'] = executorSelection.roleContextBlock;
    }

    let hasTaskInputAttachments = false;
    let retryFeedbackText: string | null = null;
    let upstreamHandoffText: string | null = null;
    if (candidate.execution_tier !== 'T0') {
      const retryFeedbackBlock = await this.#buildRetryFeedbackBlock(cid, candidate.step_id);
      if (retryFeedbackBlock !== null) {
        retryFeedbackText = retryFeedbackBlock;
        contextWorkingState['retryFeedback'] = retryFeedbackBlock;
      }

      const upstreamHandoff = await this.#buildUpstreamHandoffBlockWithSources(
        cid,
        candidate.step_id,
        hasOrchColumns,
      );
      if (upstreamHandoff.block !== null) {
        upstreamHandoffText = upstreamHandoff.block;
        contextEvidenceRefs.push(upstreamHandoff.block);
      }
      stepSources.push(...upstreamHandoff.sources);

      const inheritedDeliverables = await this.#buildAuthorizedInheritedDeliverablesBlockWithSources(
        cid,
        parentTaskId,
        candidate.task_metadata_json,
      );
      if (inheritedDeliverables.block !== null) {
        contextEvidenceRefs.push(inheritedDeliverables.block);
      }
      stepSources.push(...inheritedDeliverables.sources);

      if (hasClarificationTable) {
        const clarifResult = await this.#buildClarificationAnswersBlock(cid, candidate.step_id);
        if (clarifResult.block !== null) {
          contextWorkingState['clarificationAnswers'] = clarifResult.block;
        }
        stepSources.push(...clarifResult.sources);
      }

      if (hasMediaTable) {
        const taskMediaBlock = await this.#buildTaskMediaAttachmentsBlock(
          cid,
          candidate.task_id,
          candidate.step_id,
          parentTaskId,
          hasClarificationTable,
          availableToolNames,
        );
        if (taskMediaBlock !== null) {
          hasTaskInputAttachments = true;
          contextWorkingState['taskInputAttachments'] = taskMediaBlock;
        }
      }

      const mcpToolCatalogBlock = buildMcpToolCatalogBlock(availableTools);
      if (mcpToolCatalogBlock !== null) {
        contextWorkingState['mcpToolCatalog'] = mcpToolCatalogBlock;
      }

      // LOAD_SKILL (GAP-CODE-08): load active published Skill playbooks into L5 context (never exposed as callable MCP tools)
      const loadedSkills = await this.#loadActiveSkillsForStep(cid, candidate, selectedWorker);
      strategyMeta['activeSkills'] = {
        count: loadedSkills.length,
        keys: loadedSkills.map((skill) => skill.slug),
      };
      if (loadedSkills.length > 0) {
        contextWorkingState['activeSkills'] = loadedSkills.map((skill) => ({
          slug: skill.slug,
          capabilityId: skill.capabilityId,
          version: skill.version,
          instructions: skill.instructions,
        }));
      }
    }

    const requiredStepTier: ExecutionTier =
      candidate.execution_tier === 'T0' ||
      candidate.execution_tier === 'T1' ||
      candidate.execution_tier === 'T2' ||
      candidate.execution_tier === 'T3' ||
      candidate.execution_tier === 'T4' ||
      candidate.execution_tier === 'T5'
        ? candidate.execution_tier
        : 'T1';
    const inputToolName =
      isPlainRecord(candidate.input_json) && typeof candidate.input_json['toolName'] === 'string'
        ? candidate.input_json['toolName'].trim()
        : '';
    const resolvedT0ToolName =
      candidate.execution_tier === 'T0'
        ? candidate.step_capability_ref?.trim() ||
          (inputToolName.length > 0 ? inputToolName : null)
        : null;
    const stepRequiredCapabilities = extractStringArray(candidate.required_capabilities_json);
    const trimmedStepCap = candidate.step_capability_ref?.trim() ?? '';
    const requiresToolsForStep =
      candidate.execution_tier !== 'T0' &&
      (hasTaskInputAttachments ||
        (trimmedStepCap.length > 0 && availableToolNames.has(trimmedStepCap)) ||
        stepRequiredCapabilities.some((cap) => availableToolNames.has(cap)));
    const requiredProfileCapabilities: readonly string[] =
      candidate.execution_tier === 'T0'
        ? resolvedT0ToolName !== null
          ? [resolvedT0ToolName]
          : []
        : requiresToolsForStep
          ? ['json_mode', 'tool_calls']
          : ['json_mode'];

    let stepMinBudgetMicroUsd = 0n;
    if (candidate.execution_tier !== 'T0') {
      const capabilityMinBudgetMicroUsd = this.#minBudgetForTier(
        candidate.execution_tier,
        requiredProfileCapabilities,
        rawModelDelegate,
      );
      if (capabilityMinBudgetMicroUsd === null) {
        const diagRes = await this.#recordBlockedDiagnostic(
          hasDiagnosticTable,
          hasOrchColumns,
          {
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            sourceOrgId: candidate.task_org_id,
            planVersion: candidate.step_plan_version,
            executorPrincipalId: selectedWorker.principal_id,
            executorRoleRef: selectedWorker.role_ref,
            executorManifestVersionId: selectedWorker.manifest_version_id,
            selectionReason: executorSelection.selectionReason,
            blockedCode: 'NO_FEASIBLE_PROFILE',
            blockedNextAction: `当前模型目录中没有满足执行层级 ${candidate.execution_tier} 及所需能力（${requiredProfileCapabilities.join(', ')}）的可用模型配置，请配置具备相应能力的模型或调整步骤配置。`,
            preClaimGuard,
          },
          stepCounters,
        );
        return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
      }
      stepMinBudgetMicroUsd = capabilityMinBudgetMicroUsd;
    }

    // Complete all read-only budget & release preflight checks BEFORE claiming the step lease
    let activeReservationId: string | null = null;
    let remainingHeldOnReservation = 0n;
    let reserverPrincipalId: PrincipalId | null = null;
    let stepReserveAmountMicroUsd = 0n;
    let settledDuringStepMicroUsd = 0n;
    const stepStartedAtMs = Date.now();

    if (
      candidate.execution_tier !== 'T0' &&
      targetEnvelopeId !== null &&
      settlerPrincipalId !== undefined
    ) {
      if (stepMinBudgetMicroUsd > STEP_RESERVE_CAP_MICRO_USD) {
        const diagRes = await this.#recordBlockedDiagnostic(
          hasDiagnosticTable,
          hasOrchColumns,
          {
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            sourceOrgId: candidate.task_org_id,
            planVersion: candidate.step_plan_version,
            executorPrincipalId: selectedWorker.principal_id,
            executorRoleRef: selectedWorker.role_ref,
            executorManifestVersionId: selectedWorker.manifest_version_id,
            selectionReason: executorSelection.selectionReason,
            blockedCode: 'STEP_RESERVE_CAP_EXCEEDED',
            blockedNextAction: `当前步骤所需最低模型配置预估费用（${formatMicroUsdDigits(stepMinBudgetMicroUsd)} micro-USD）超过单步预算预留上限（${formatMicroUsdDigits(STEP_RESERVE_CAP_MICRO_USD)} micro-USD），请配置更低成本的可用模型或调整步骤能力要求。`,
            preClaimGuard,
          },
          stepCounters,
        );
        return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
      }
      if (availableFreeMicroUsd < stepMinBudgetMicroUsd) {
        const diagRes = await this.#recordBlockedDiagnostic(
          hasDiagnosticTable,
          hasOrchColumns,
          {
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            sourceOrgId: candidate.task_org_id,
            planVersion: candidate.step_plan_version,
            executorPrincipalId: selectedWorker.principal_id,
            executorRoleRef: selectedWorker.role_ref,
            executorManifestVersionId: selectedWorker.manifest_version_id,
            selectionReason: executorSelection.selectionReason,
            blockedCode: 'BUDGET_INSUFFICIENT',
            blockedNextAction: `当前预算包可用余额（${formatMicroUsdDigits(availableFreeMicroUsd)} micro-USD）低于本步骤所需最低模型配置预估费用（${formatMicroUsdDigits(stepMinBudgetMicroUsd)} micro-USD），请充值、解冻或分配新的预算包后继续。`,
            preClaimGuard,
          },
          stepCounters,
        );
        return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
      }
      if (stepMinBudgetMicroUsd > 0n) {
        const reserverRes = await this.#pool.query<{ readonly id: string }>(
          `SELECT p.id
           FROM opc.principal p
           JOIN opc.grant_record g
             ON g.company_id = p.company_id
            AND g.principal_id = p.id
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
           WHERE p.company_id = $1
             AND p.active = true
             AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
             AND g.permission = 'org.request.route'
           ORDER BY CASE WHEN p.id = $2 THEN 0 WHEN p.id = $3 THEN 1 ELSE 2 END, p.created_at ASC
           LIMIT 1`,
          [cid, settlerPrincipalId, workerPrincipalId],
        );
        if (reserverRes.rows[0] === undefined) {
          const diagRes = await this.#recordBlockedDiagnostic(
            hasDiagnosticTable,
            hasOrchColumns,
            {
              companyId: cid,
              taskId: candidate.task_id,
              stepId: candidate.step_id,
              sourceOrgId: candidate.task_org_id,
              planVersion: candidate.step_plan_version,
              executorPrincipalId: selectedWorker.principal_id,
              executorRoleRef: selectedWorker.role_ref,
              executorManifestVersionId: selectedWorker.manifest_version_id,
              selectionReason: executorSelection.selectionReason,
              blockedCode: 'ORCHESTRATION_PERMISSION_MISSING',
              blockedNextAction: '缺少具备 org.request.route 权限的服务或员工主体以预留预算，请检查权限配置。',
              preClaimGuard,
            },
            stepCounters,
          );
          return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
        }
        reserverPrincipalId = toPrincipalId(reserverRes.rows[0].id);
        // Reserve realistic multi-turn execution headroom (bounded by available free balance)
        // so normal multi-turn / long-output steps stay within held funds instead of overflowing
        // a tiny single-call hold and falsely freezing a funded envelope; unused funds are
        // released deterministically in finally.
        const scaledHeadroomMicroUsd = stepMinBudgetMicroUsd * STEP_RESERVE_MULTIPLIER;
        const desiredReserveMicroUsd =
          scaledHeadroomMicroUsd > STEP_RESERVE_CAP_MICRO_USD
            ? STEP_RESERVE_CAP_MICRO_USD
            : scaledHeadroomMicroUsd > STEP_RESERVE_FLOOR_MICRO_USD
              ? scaledHeadroomMicroUsd
              : STEP_RESERVE_FLOOR_MICRO_USD;
        stepReserveAmountMicroUsd =
          availableFreeMicroUsd < desiredReserveMicroUsd
            ? availableFreeMicroUsd
            : desiredReserveMicroUsd;
      }
    }

    if (
      releaseBinding?.selectedTarget === 'CANDIDATE' &&
      rawModelDelegate === undefined &&
      candidate.execution_tier !== 'T0'
    ) {
      throw new OpcError(
        'FORBIDDEN',
        'Cannot execute CANDIDATE billable step without an active model gateway',
        {
          stepId: candidate.step_id,
          scopeRef: releaseBinding.scopeRef,
          rolloutId: releaseBinding.rolloutId,
        },
      );
    }

    const expectedPlanVersion = parseSafeIntColumn(
      candidate.task_plan_version,
      'task.plan_version',
    );
    const stepLeaseTtlMs = candidate.execution_tier === 'T0' ? 30_000 : 90_000;
    const claimIdempotencyKey = `claim:${candidate.step_id}:${randomUUID()}`;

    // Atomically acquire the step lease BEFORE reserving budget so concurrent multi-instance
    // runtimes racing on the same READY step never create duplicate reservations or overwrite
    // blocked diagnostics on the losing instance.
    let preClaimed: KernelClaimStepResult;
    try {
      preClaimed = await baseKernelPort.claimStep({
        companyId: cid,
        actorPrincipalId: workerPrincipalId,
        stepId: toStepId(candidate.step_id),
        idempotencyKey: claimIdempotencyKey,
        leaseTtlMs: stepLeaseTtlMs,
        claimMode: 'pre_claim_setup',
        expectedPlanVersion,
        expectedStepVersion,
      });
    } catch (claimErr: unknown) {
      if (
        claimErr instanceof OpcError &&
        claimErr.code === 'CONFLICT_CAS' &&
        isPlainRecord(claimErr.details) &&
        claimErr.details['expiredSetupLeaseOnly'] === true
      ) {
        const recovered = await this.#recoverAndReclaimExpiredSetupStep({
          companyId: cid,
          taskId: candidate.task_id,
          stepId: candidate.step_id,
          workerPrincipalId,
          stepLeaseTtlMs,
          expectedPlanVersion,
          claimDetails: claimErr.details,
          baseKernelPort,
        });
        if (recovered === null) {
          return 'conflict_cas';
        }
        preClaimed = recovered;
      } else if (
        claimErr instanceof OpcError &&
        (claimErr.code === 'CONFLICT_CAS' ||
          claimErr.code === 'INVALID_STATE_TRANSITION' ||
          claimErr.code === 'RESOURCE_BUSY')
      ) {
        return 'conflict_cas';
      } else {
        throw claimErr;
      }
    }

    pendingPreClaim = preClaimed;
    activeSetupClaim = preClaimed;
    claimedRunId = preClaimed.runId;
    const preClaimParsedExpires = Date.parse(preClaimed.expiresAt);
    claimedContext = {
      runId: preClaimed.runId,
      leaseId: preClaimed.leaseId,
      fencingEpoch: preClaimed.fencingEpoch,
      expiresAtMs: Number.isFinite(preClaimParsedExpires)
        ? preClaimParsedExpires
        : Date.now() + stepLeaseTtlMs,
      leaseTtlMs: stepLeaseTtlMs,
    };

    // Keep the pre-claimed lease alive across post-claim setup AND AgentHarness initialization
    // (loadLatestCheckpoint, profile selection, T0 descriptor / model capability checks), and ALWAYS
    // stop + await-drain any in-flight setup heartbeat right before execution handoff or cleanup runs.
    const setupHeartbeatIntervalMs = Math.max(1_000, Math.floor(stepLeaseTtlMs / 3));
    let setupHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let setupHeartbeatStopped = false;
    let setupHeartbeatInFlight: Promise<void> | null = null;
    let setupHeartbeatSeq = 0;

    const stopSetupHeartbeat = async (): Promise<void> => {
      setupHeartbeatStopped = true;
      if (setupHeartbeatTimer !== null) {
        clearInterval(setupHeartbeatTimer);
        setupHeartbeatTimer = null;
      }
      if (setupHeartbeatInFlight !== null) {
        await setupHeartbeatInFlight.catch(() => undefined);
      }
    };

    let setupClaimParkedOrSuperseded = false;
    const parkActiveSetupClaimIfNeeded = async (setupErr?: unknown): Promise<boolean> => {
      await stopSetupHeartbeat();
      if (executionHandoffCompleted || activeSetupClaim === null) {
        return setupClaimParkedOrSuperseded;
      }
      const isRetryable = isRetryablePreHandoffSetupError(setupErr);
      const claimToPark = activeSetupClaim;
      activeSetupClaim = null;
      pendingPreClaim = null;
      const parkDeadlineIso = new Date(Date.now() + 5_000).toISOString();
      const parkIdempotencyKey = `bg-setup-park:${claimToPark.stepId}:${claimToPark.runId}:${claimToPark.fencingEpoch}`;

      let parkedOrSuperseded = false;
      let lastParkError: unknown = null;
      let hitFencingStale = false;
      let hitForbidden = false;

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          await baseKernelPort.registerWait(
            isRetryable
              ? {
                  companyId: cid,
                  actorPrincipalId: workerPrincipalId,
                  taskId: claimToPark.taskId,
                  stepId: claimToPark.stepId,
                  runId: claimToPark.runId,
                  leaseId: claimToPark.leaseId,
                  fencingEpoch: claimToPark.fencingEpoch,
                  idempotencyKey: parkIdempotencyKey,
                  anchorId: claimToPark.anchorId,
                  anchorSequence: claimToPark.anchorSequence,
                  waitKind: 'TIMER',
                  deadlineAtIso: parkDeadlineIso,
                }
              : {
                  companyId: cid,
                  actorPrincipalId: workerPrincipalId,
                  taskId: claimToPark.taskId,
                  stepId: claimToPark.stepId,
                  runId: claimToPark.runId,
                  leaseId: claimToPark.leaseId,
                  fencingEpoch: claimToPark.fencingEpoch,
                  idempotencyKey: parkIdempotencyKey,
                  anchorId: claimToPark.anchorId,
                  anchorSequence: claimToPark.anchorSequence,
                  waitKind: 'EVENT',
                  matchEventType: 'task.resumed',
                  matchCorrelationKey: claimToPark.taskId,
                },
          );
          parkedOrSuperseded = true;
          lastParkError = null;
          break;
        } catch (parkErr: unknown) {
          lastParkError = parkErr;
          if (parkErr instanceof OpcError && parkErr.code === 'FENCING_EPOCH_STALE') {
            hitFencingStale = true;
            break;
          }
          if (parkErr instanceof OpcError && parkErr.code === 'FORBIDDEN') {
            hitForbidden = true;
            break;
          }
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 50));
          }
        }
      }

      let shouldTryExpiredGovernancePark = isRetryable && hitFencingStale;
      if (isRetryable && !parkedOrSuperseded && !shouldTryExpiredGovernancePark && hitForbidden) {
        const leaseExpiryRes = await this.#pool
          .query<{ readonly is_expired: boolean }>(
            `SELECT (expires_at <= clock_timestamp()) AS is_expired
             FROM opc.lease
             WHERE company_id = $1 AND id = $2`,
            [cid, claimToPark.leaseId],
          )
          .catch(() => null);
        if (leaseExpiryRes?.rows[0]?.is_expired === true) {
          shouldTryExpiredGovernancePark = true;
        }
      }

      if (!parkedOrSuperseded && shouldTryExpiredGovernancePark) {
        try {
          const governanceActorId = await this.#resolveCompanyGovernanceActor(
            cid,
            'org.request.route',
          );
          if (governanceActorId === null) {
            lastParkError = new OpcError(
              'FORBIDDEN',
              'No active governance actor with org.request.route to park expired setup claim',
            );
          } else {
            const expiredParkRes = await parkExpiredSetupClaim(this.#bus, {
              companyId: cid,
              actorPrincipalId: governanceActorId,
              idempotencyKey: `bg-setup-park-expired:${claimToPark.stepId}:${claimToPark.runId}:${claimToPark.fencingEpoch}`,
              taskId: claimToPark.taskId,
              stepId: claimToPark.stepId,
              runId: claimToPark.runId,
              leaseId: claimToPark.leaseId,
              workerPrincipalId,
              fencingEpoch: claimToPark.fencingEpoch,
              anchorId: claimToPark.anchorId,
              anchorSequence: claimToPark.anchorSequence,
              deadlineAtIso: parkDeadlineIso,
            });
            if (
              expiredParkRes.result.parked ||
              expiredParkRes.result.reason === 'superseded_or_not_running' ||
              expiredParkRes.result.reason === 'step_result_already_submitted'
            ) {
              parkedOrSuperseded = true;
              lastParkError = null;
            }
          }
        } catch (fallbackErr: unknown) {
          lastParkError = fallbackErr;
        }
      }

      if (!parkedOrSuperseded && lastParkError !== null) {
        stepErrors.push(
          `parkPreClaim(${claimToPark.stepId}): ${lastParkError instanceof Error ? lastParkError.message : String(lastParkError)}`,
        );
      }
      setupClaimParkedOrSuperseded = parkedOrSuperseded;
      return parkedOrSuperseded;
    };

    setupHeartbeatTimer = setInterval(() => {
      if (
        setupHeartbeatStopped ||
        setupHeartbeatInFlight !== null ||
        executionHandoffCompleted ||
        activeSetupClaim === null
      ) {
        return;
      }
      const claimForHb = activeSetupClaim;
      setupHeartbeatSeq += 1;
      const hbSeq = setupHeartbeatSeq;
      const hbPromise = kernelPort
        .heartbeat({
          companyId: cid,
          actorPrincipalId: workerPrincipalId,
          taskId: claimForHb.taskId,
          stepId: claimForHb.stepId,
          runId: claimForHb.runId,
          leaseId: claimForHb.leaseId,
          fencingEpoch: claimForHb.fencingEpoch,
          leaseTtlMs: stepLeaseTtlMs,
          idempotencyKey: `bg-setup-hb:${claimForHb.stepId}:${claimForHb.runId}:${claimForHb.fencingEpoch}:${hbSeq}`,
        })
        .then(() => undefined)
        .catch(() => {
          setupHeartbeatStopped = true;
          if (setupHeartbeatTimer !== null) {
            clearInterval(setupHeartbeatTimer);
            setupHeartbeatTimer = null;
          }
        })
        .finally(() => {
          if (setupHeartbeatInFlight === hbPromise) {
            setupHeartbeatInFlight = null;
          }
        });
      setupHeartbeatInFlight = hbPromise;
    }, setupHeartbeatIntervalMs);
    setupHeartbeatTimer.unref();

    let capturedPreHandoffError: unknown = undefined;
    try {
      // Reserve exact execution allowance ONLY on the single winning claim holder BEFORE running AgentHarness,
      // strictly lease-fenced to preClaimed.leaseId & preClaimed.fencingEpoch so a stalled pre-claim can never hold duplicate budget.
      if (
        candidate.execution_tier !== 'T0' &&
        targetEnvelopeId !== null &&
        settlerPrincipalId !== undefined &&
        reserverPrincipalId !== null &&
        stepReserveAmountMicroUsd > 0n
      ) {
        const reserveRes = await reserveBudget(this.#bus, {
          companyId: cid,
          actorPrincipalId: reserverPrincipalId,
          idempotencyKey: `bg-reserve:${candidate.step_id}:${randomUUID()}`,
          envelopeId: toEnvelopeId(targetEnvelopeId),
          amountMicroUsd: nonNegativeMicroUsd(stepReserveAmountMicroUsd),
          principalId: workerPrincipalId,
          taskId: toTaskId(candidate.task_id),
          stepId: toStepId(candidate.step_id),
          leaseId: preClaimed.leaseId,
          fencingEpoch: preClaimed.fencingEpoch,
        });
        activeReservationId = reserveRes.result.reservationId;
        remainingHeldOnReservation = stepReserveAmountMicroUsd;
      }

      // Clear stale blocked reason once claim & budget reservation succeed
      if (hasOrchColumns) {
        await this.#clearStepBlockedReason(
          cid,
          candidate.task_id,
          candidate.step_id,
          preClaimed.fencingEpoch,
        );
      }

      // Cap AgentHarness remaining budget strictly at (reserved allowance + alreadySettled) so execution never exceeds held capacity,
      // while keeping profile selection affordability bounded strictly by freshReservationMicroUsd.
      const freshReservationMicroUsd: MicroUsd = nonNegativeMicroUsd(remainingHeldOnReservation);
      const remainingBudgetMicroUsd: MicroUsd = nonNegativeMicroUsd(
        remainingHeldOnReservation + alreadySettledMicroUsd,
      );

      const validatedProfiles: readonly ExecutionProfileCandidate[] =
        candidate.execution_tier !== 'T0'
          ? this.#alignProfilesWithLiveGateway(profiles, rawModelDelegate)
          : profiles;

      let effectiveProfiles: readonly ExecutionProfileCandidate[] = validatedProfiles;
      let selectedVerificationTier: string | null = null;
      let reasoningEffortToForward: string | undefined = undefined;

      // Decision 2: Authorized Enterprise Memory, Execution RAG & Cognitive Strategy
      if (candidate.execution_tier !== 'T0') {
        const intel = await this.#buildAuthorizedMemoryAndRagContext({
          companyId: cid,
          candidate,
          selectedWorker,
          availableTools,
          remainingBudgetMicroUsd: freshReservationMicroUsd,
          profiles: validatedProfiles,
          requiredStepTier,
          requiredProfileCapabilities,
          requiresToolsForStep,
          modelGateway: rawModelDelegate,
          retryFeedbackText,
          upstreamHandoffText,
        });
        if (intel.memoryBlock !== null) {
          contextEvidenceRefs.push(intel.memoryBlock);
        }
        if (intel.experiencesBlock !== null) {
          contextEvidenceRefs.push(intel.experiencesBlock);
        }
        if (intel.appliedCognitiveConfig !== null) {
          const trimmedVerTier = intel.appliedCognitiveConfig.verificationTier.trim();
          selectedVerificationTier = trimmedVerTier.length > 0 ? trimmedVerTier : null;
          reasoningEffortToForward = intel.reasoningEffortToPass;
          contextWorkingState['cognitiveStrategy'] = {
            profileId: intel.appliedCognitiveConfig.profileId,
            reasoningEffort: intel.appliedCognitiveConfig.reasoningEffort,
            reasoningEffortForwarded: intel.reasoningEffortForwarded,
            verificationTier: intel.appliedCognitiveConfig.verificationTier,
            ragConfigApplied: intel.appliedCognitiveConfig.ragConfigApplied,
          };
        }
        stepSources.push(...intel.memorySources);
        Object.assign(strategyMeta, intel.strategyMeta);
        effectiveProfiles = intel.effectiveProfiles;

        try {
          selectStaticExecutionProfile({
            requiredTier: requiredStepTier,
            candidates: effectiveProfiles,
            allowedDataRegions: this.#allowedDataRegions,
            ...(requiredProfileCapabilities.length > 0
              ? { requiredCapabilities: requiredProfileCapabilities }
              : {}),
            dataSensitivity: 'internal',
            minQualityScore: 70,
            remainingBudgetMicroUsd: freshReservationMicroUsd,
          });
        } catch (profileErr: unknown) {
          capturedPreHandoffError = profileErr;
          const diagRes = await this.#recordBlockedDiagnostic(
            hasDiagnosticTable,
            hasOrchColumns,
            {
              companyId: cid,
              taskId: candidate.task_id,
              stepId: candidate.step_id,
              sourceOrgId: candidate.task_org_id,
              runId: preClaimed.runId,
              planVersion: candidate.step_plan_version,
              executorPrincipalId: selectedWorker.principal_id,
              executorRoleRef: selectedWorker.role_ref,
              executorManifestVersionId: selectedWorker.manifest_version_id,
              selectionReason: executorSelection.selectionReason,
              blockedCode: 'NO_FEASIBLE_PROFILE',
              blockedNextAction:
                '当前预算预留额度或模型能力/区域/质量策略下没有可用的执行模型配置，请检查模型目录、预算余额或策略配置，修复后可通过暂停再恢复任务（Pause → Resume）重试该步骤。',
              strategy: strategyMeta,
              sources: this.#dedupeStepSources([...stepSources, ...recordedMaterialSources]),
              postClaimLeaseGuard: {
                leaseId: preClaimed.leaseId,
                fencingEpoch: preClaimed.fencingEpoch,
              },
            },
            stepCounters,
          );
          const parked = await parkActiveSetupClaimIfNeeded(profileErr);
          if (parked) {
            return 'setup_parked';
          }
          return diagRes.stale ? 'conflict_cas' : 'preflight_rejected';
        }
      } else {
        strategyMeta['enterpriseMemory'] = { status: 'NOT_APPLICABLE_T0' };
        strategyMeta['executionRag'] = { status: 'NOT_APPLICABLE_T0' };
        const t0CognitiveStrategy = await this.#resolveT0CognitiveVerificationTier(
          cid,
          candidate,
          selectedWorker,
          remainingBudgetMicroUsd,
        );
        if (t0CognitiveStrategy !== null) {
          selectedVerificationTier = t0CognitiveStrategy.verificationTier;
          strategyMeta['cognitiveStrategy'] = {
            status: 'DETERMINISTIC_T0_COGNITIVE_VERIFICATION',
            profileId: t0CognitiveStrategy.profileId,
            verificationTier: t0CognitiveStrategy.verificationTier,
            cognitiveApplied: true,
          };
          strategyMeta['cognitiveApplied'] = true;
        } else {
          strategyMeta['cognitiveStrategy'] = {
            status: 'DETERMINISTIC_T0_NO_MODEL',
            cognitiveApplied: false,
            fallbackReason: 'deterministic_t0_no_model',
          };
          strategyMeta['cognitiveApplied'] = false;
          strategyMeta['fallbackReason'] = 'deterministic_t0_no_model';
        }
        strategyMeta['ragStatus'] = 'NOT_APPLICABLE_T0';
        try {
          const previewSelection = selectStaticExecutionProfile({
            requiredTier: requiredStepTier,
            candidates: profiles,
            allowedDataRegions: this.#allowedDataRegions,
            ...(requiredProfileCapabilities.length > 0
              ? { requiredCapabilities: requiredProfileCapabilities }
              : {}),
            dataSensitivity: 'internal',
            minQualityScore: 70,
            remainingBudgetMicroUsd,
          });
          strategyMeta['executedProfileId'] = previewSelection.profile.profileId;
          strategyMeta['executedModelId'] = previewSelection.profile.modelId;
          strategyMeta['staticProfileRouter'] = {
            profileId: previewSelection.profile.profileId,
            tier: previewSelection.tier,
            modelId: previewSelection.profile.modelId,
            providerId: previewSelection.profile.providerId ?? null,
            selectedDataRegion: previewSelection.selectedDataRegion,
            expectedTotalCostMicroUsd: previewSelection.expectedTotalCostMicroUsd.toString(),
          };
          strategyMeta['strategySummary'] = `static:${previewSelection.profile.profileId} (${previewSelection.tier})`;
        } catch {
          // AgentHarness will still enforce strict profile selection and surface exact NO_FEASIBLE_PROFILE error if inapplicable.
        }
      }

      const hasContextWorkingState = Object.keys(contextWorkingState).length > 0;

      const settleBusinessScope =
        candidate.task_business_scope?.trim() ||
        (releaseBinding !== null ? releaseBinding.scopeRef : null);
      const executedReleaseHashToSettle = releaseBinding?.executedReleaseHash ?? null;

      const settleTrustedCharge = async (charge: {
        readonly billLine: string;
        readonly idempotencyKey: string;
        readonly amountMicroUsd: bigint;
        readonly inputTokens?: number;
        readonly outputTokens?: number;
        readonly modelName?: string;
        readonly runId?: RunId;
        readonly metadata: Record<string, unknown>;
      }): Promise<void> => {
        if (
          charge.amountMicroUsd <= 0n ||
          targetEnvelopeId === null ||
          settlerPrincipalId === undefined
        ) {
          return;
        }
        const effectiveRunId = charge.runId ?? claimedRunId;
        const consumeFromHeld =
          activeReservationId !== null && remainingHeldOnReservation > 0n
            ? charge.amountMicroUsd <= remainingHeldOnReservation
              ? charge.amountMicroUsd
              : remainingHeldOnReservation
            : 0n;
        const baseSettleInput = {
          companyId: cid,
          actorPrincipalId: settlerPrincipalId,
          envelopeId: toEnvelopeId(targetEnvelopeId),
          providerAccount: providerAccountId ?? 'model-gateway',
          billLine: charge.billLine,
          amountMicroUsd: nonNegativeMicroUsd(charge.amountMicroUsd),
          ...(charge.inputTokens !== undefined ? { inputTokens: charge.inputTokens } : {}),
          ...(charge.outputTokens !== undefined ? { outputTokens: charge.outputTokens } : {}),
          ...(charge.modelName !== undefined ? { modelName: charge.modelName } : {}),
          taskId: toTaskId(candidate.task_id),
          stepId: toStepId(candidate.step_id),
          ...(effectiveRunId !== null ? { runId: effectiveRunId } : {}),
          principalId: workerPrincipalId,
          ...(settleBusinessScope !== null ? { businessScope: settleBusinessScope } : {}),
          ...(executedReleaseHashToSettle !== null
            ? { executedReleaseHash: executedReleaseHashToSettle }
            : {}),
          metadata: {
            ...charge.metadata,
            ...(effectiveRunId !== null ? { runId: effectiveRunId } : {}),
          },
        };
        try {
          await settleUsage(this.#bus, {
            ...baseSettleInput,
            idempotencyKey: charge.idempotencyKey,
            ...(activeReservationId !== null && consumeFromHeld > 0n
              ? {
                  reservationId: activeReservationId,
                  reservedToConsumeMicroUsd: nonNegativeMicroUsd(consumeFromHeld),
                }
              : {}),
          });
        } catch (settleErr: unknown) {
          const supersededStatus =
            activeReservationId !== null &&
            consumeFromHeld > 0n &&
            settleErr instanceof OpcError &&
            settleErr.code === 'INVALID_STATE_TRANSITION' &&
            isPlainRecord(settleErr.details) &&
            (settleErr.details['status'] === 'RELEASED' ||
              settleErr.details['status'] === 'SETTLED')
              ? String(settleErr.details['status'])
              : null;
          if (supersededStatus === null) {
            throw settleErr;
          }
          // Reservation was already reconciled/released by a superseding takeover or housekeeping:
          // settle the already-incurred provider bill unreservedly for truthful accounting, then abort as stale.
          const supersededReservationId = activeReservationId;
          remainingHeldOnReservation = 0n;
          activeReservationId = null;
          await settleUsage(this.#bus, {
            ...baseSettleInput,
            idempotencyKey: `${charge.idempotencyKey}:unreserved`,
          });
          settledDuringStepMicroUsd += charge.amountMicroUsd;
          throw new OpcError(
            'FENCING_EPOCH_STALE',
            `Background step reservation ${supersededReservationId} is already ${supersededStatus}; aborting stale execution after settling incurred usage`,
            {
              stepId: candidate.step_id,
              reservationId: supersededReservationId,
              status: supersededStatus,
              ...(claimedContext !== null
                ? {
                    leaseId: claimedContext.leaseId,
                    fencingEpoch: claimedContext.fencingEpoch,
                  }
                : {}),
            },
          );
        }
        settledDuringStepMicroUsd += charge.amountMicroUsd;
        remainingHeldOnReservation -= consumeFromHeld;
        if (remainingHeldOnReservation <= 0n) {
          remainingHeldOnReservation = 0n;
          activeReservationId = null;
        }
      };

      // Server-owned trusted metering proxies settle real gateway/tool usage immediately on receipt (never trusting agent step outputs)
      const baseModelGateway =
        rawModelDelegate !== undefined
          ? releaseBinding !== null
            ? createArtifactBoundModelGateway(
                rawModelDelegate,
                this.#artifactStore,
                releaseBinding,
              )
            : rawModelDelegate
          : buildUnavailableModelGateway();

      const buildChargeBindingMetadata = (): Record<string, unknown> =>
        releaseBinding !== null
          ? {
              canaryTarget: releaseBinding.selectedTarget,
              canaryMigrationHalted: canaryResolution?.migrationHalted ?? false,
              ...(releaseBinding.executedReleaseHash !== null
                ? { executedReleaseHash: releaseBinding.executedReleaseHash }
                : {}),
              ...(releaseBinding.executedArtifactRef !== null
                ? { executedArtifactRef: releaseBinding.executedArtifactRef }
                : {}),
              ...(releaseBinding.selectedTarget === 'CANDIDATE'
                ? {
                    canaryRolloutId: releaseBinding.rolloutId,
                    canaryWorkerEpoch: releaseBinding.workerEpoch,
                    canaryProposalId: releaseBinding.proposalId,
                  }
                : {}),
            }
          : canaryResolution !== null
            ? {
                canaryTarget: 'BASELINE',
                canaryMigrationHalted: canaryResolution.migrationHalted,
              }
            : {};

      let actualExecutedModelId: string | null = null;
      const meteredModelGateway: ModelGatewayPort = {
        describe: () => baseModelGateway.describe(),
        listModels: () => baseModelGateway.listModels?.() ?? [baseModelGateway.describe()],
        invokeStream: async function* (req, signal) {
          if (typeof req.model === 'string' && req.model.trim().length > 0) {
            actualExecutedModelId = req.model.trim();
          }
          let settledForRequest = false;
          for await (const event of baseModelGateway.invokeStream(req, signal)) {
            const eventUsage =
              event.type === 'usage'
                ? event.usage
                : event.type === 'done' && !settledForRequest
                  ? event.usage
                  : undefined;
            if (eventUsage !== undefined && eventUsage.costMicroUsd > 0n) {
              settledForRequest = true;
              await settleTrustedCharge({
                idempotencyKey: `bg-gw-settle:${candidate.step_id}:${req.requestId}`,
                billLine: `bg:${candidate.step_id}:${req.requestId}`,
                amountMicroUsd: eventUsage.costMicroUsd,
                inputTokens: eventUsage.inputTokens,
                outputTokens: eventUsage.outputTokens,
                ...(req.model !== undefined ? { modelName: req.model } : {}),
                ...(claimedRunId !== null ? { runId: claimedRunId } : {}),
                metadata: {
                  source: 'trusted_model_gateway',
                  requestId: req.requestId,
                  ...buildChargeBindingMetadata(),
                },
              });
            }
            yield event;
          }
        },
      };

      const meteredMcpGateway: HarnessMcpGatewayPort & {
        isDeterministicReadOnlyTool(name: string): boolean;
        managesOwnLeaseKeepalive(toolName: string): boolean;
      } = {
        listTools: () => stepMcpGateway.listTools(),
        isDeterministicReadOnlyTool: (toolName: string): boolean => {
          if (typeof stepMcpGateway.isDeterministicReadOnlyTool === 'function') {
            return stepMcpGateway.isDeterministicReadOnlyTool(toolName);
          }
          return availableTools.some(
            (tool) => tool.name === toolName && tool.riskTier === 'T0' && tool.idempotent === true,
          );
        },
        managesOwnLeaseKeepalive: (toolName: string): boolean => {
          if (typeof stepMcpGateway.managesOwnLeaseKeepalive === 'function') {
            return stepMcpGateway.managesOwnLeaseKeepalive(toolName);
          }
          return false;
        },
        callTool: async (req, signal) => {
          const toolRes = await stepMcpGateway.callTool(req, signal);
          if (toolRes.costMicroUsd !== undefined && toolRes.costMicroUsd > 0n) {
            await settleTrustedCharge({
              idempotencyKey: `bg-tool-settle:${candidate.step_id}:${req.callId}`,
              billLine: `bg-tool:${candidate.step_id}:${req.callId}`,
              amountMicroUsd: toolRes.costMicroUsd,
              ...(claimedRunId !== null ? { runId: claimedRunId } : {}),
              metadata: {
                source: 'trusted_mcp_gateway',
                toolName: req.toolName,
                callId: req.callId,
                ...buildChargeBindingMetadata(),
              },
            });
          }
          return toolRes;
        },
      };

      const harness = new AgentHarness({
        kernel: kernelPort,
        modelGateway: meteredModelGateway,
        mcpGateway: meteredMcpGateway,
        artifactStore: this.#artifactStore,
        ...(this.#actionAdapter !== undefined ? { actionAdapter: this.#actionAdapter } : {}),
        blockUnconfiguredOutboundDispatch: this.#actionAdapter === undefined,
      });

      let harnessResult: HarnessExecutionResult;
      try {
        harnessResult = await harness.executeStep({
          companyId: cid,
          actorPrincipalId: workerPrincipalId,
          ...(reconcilerPrincipalId !== undefined ? { reconcilerPrincipalId } : {}),
          stepId: toStepId(candidate.step_id),
          claimIdempotencyKey,
          leaseTtlMs: stepLeaseTtlMs,
          expectedPlanVersion,
          expectedStepVersion,
          ...(taskThreadId !== null ? { threadId: taskThreadId } : {}),
          providerAccountId,
          constitutionPolicy:
            'All external side-effects require deterministic kernel authorization and approval when required. ' +
            'When citing uploaded materials, enterprise memories, or upstream step outputs, include exact citations like [来源: <filename_or_ref> #L<line>]. ' +
            'Respond ONLY with a single strict JSON object matching one of four schemas (no extra keys): ' +
            '(1) {"type":"complete","summary":"<concise summary>","outputText":"<final deliverable text>"} ' +
            '(2) {"type":"call_tool","toolName":"<tool>","args":{}} ' +
            '(3) {"type":"prepare_action","capabilityRef":"<cap>","businessKey":"<unique-key>","params":{},"requiresApproval":true} ' +
            '(4) {"type":"ask_user","question":"<clear question>","rationale":"<why needed>","options":["..."],"requiredMaterials":["..."],"resumeHint":"<what resumes>"}. ' +
            'Use "ask_user" ONLY when critical information or materials are genuinely missing and block accurate completion.',
          goalAcceptance: formatGoalAcceptance(
            candidate.task_goal,
            candidate.task_title,
            candidate.task_acceptance_criteria,
            candidate.acceptance_criteria_json,
          ),
          taskContract: `${candidate.task_title} / ${candidate.step_title}`,
          ...(hasContextWorkingState ? { contextWorkingState } : {}),
          ...(contextEvidenceRefs.length > 0 ? { contextEvidenceRefs } : {}),
          profileCandidates: effectiveProfiles,
          allowedDataRegions: this.#allowedDataRegions,
          ...(requiredProfileCapabilities.length > 0
            ? { requiredCapabilities: requiredProfileCapabilities }
            : {}),
          dataSensitivity: 'internal',
          minQualityScore: 70,
          remainingBudgetMicroUsd,
          ...(candidate.execution_tier !== 'T0'
            ? { profileSelectionBudgetMicroUsd: freshReservationMicroUsd }
            : {}),
          ...(reasoningEffortToForward !== undefined
            ? { reasoningEffort: reasoningEffortToForward }
            : {}),
          onBeforeExecutionHandoff: async (claim) => {
            await stopSetupHeartbeat();
            const handoffRes = await submitStepOutcome(this.#bus, {
              kind: 'heartbeat',
              companyId: cid,
              actorPrincipalId: workerPrincipalId,
              taskId: claim.taskId,
              stepId: claim.stepId,
              runId: claim.runId,
              leaseId: claim.leaseId,
              fencingEpoch: claim.fencingEpoch,
              leaseTtlMs: stepLeaseTtlMs,
              markExecutionStarted: true,
              idempotencyKey: `bg-exec-handoff:${claim.stepId}:${claim.runId}:${claim.leaseId}`,
            });
            if (
              handoffRes.result.kind === 'heartbeat' &&
              claimedContext !== null &&
              claim.leaseId === claimedContext.leaseId &&
              claim.fencingEpoch === claimedContext.fencingEpoch
            ) {
              const parsedExpires = Date.parse(handoffRes.result.expiresAt);
              if (Number.isFinite(parsedExpires)) {
                claimedContext.expiresAtMs = parsedExpires;
              }
            }
            executionHandoffCompleted = true;
            activeSetupClaim = null;
          },
        });
      } catch (execErr: unknown) {
        capturedPreHandoffError = execErr;
        if (execErr instanceof OpcError && execErr.code === 'CONFLICT_CAS') {
          return 'conflict_cas';
        }
        if (
          !executionHandoffCompleted &&
          activeSetupClaim !== null &&
          isRetryablePreHandoffSetupError(execErr)
        ) {
          const parkedOrSuperseded = await parkActiveSetupClaimIfNeeded(execErr);
          if (parkedOrSuperseded) {
            throw execErr;
          }
        }
        if (actualExecutedModelId !== null) {
          strategyMeta['executedModelId'] = actualExecutedModelId;
          if (isPlainRecord(strategyMeta['cognitiveStrategy'])) {
            strategyMeta['cognitiveStrategy'] = {
              ...strategyMeta['cognitiveStrategy'],
              executedModelId: actualExecutedModelId,
            };
          }
        }
        const errMessage = execErr instanceof Error ? execErr.message : String(execErr);
        const errCode =
          execErr instanceof OpcError
            ? execErr.code === 'VALIDATION_ERROR' && execErr.message === 'NO_FEASIBLE_PROFILE'
              ? 'NO_FEASIBLE_PROFILE'
              : execErr.code
            : 'EXECUTION_FAILED';
        await this.#recordExecutionExperienceBestEffort({
          companyId: cid,
          candidate,
          selectedWorker,
          outcomeKind: 'FAILURE',
          summaryText: `步骤「${candidate.step_title || candidate.step_key}」(${candidate.execution_tier}) 执行失败: ${errCode} - ${errMessage.slice(0, 300)}`,
          costMicroUsd: 0n,
          durationMs: Date.now() - stepStartedAtMs,
          extraPayload: { errorCode: errCode, runId: claimedRunId },
        });
        await this.#recordBlockedDiagnostic(
          hasDiagnosticTable,
          hasOrchColumns,
          {
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            sourceOrgId: candidate.task_org_id,
            runId: claimedRunId,
            planVersion: candidate.step_plan_version,
            executorPrincipalId: selectedWorker.principal_id,
            executorRoleRef: selectedWorker.role_ref,
            executorManifestVersionId: selectedWorker.manifest_version_id,
            selectionReason: executorSelection.selectionReason,
            blockedCode: errCode,
            blockedNextAction:
              !executionHandoffCompleted &&
              activeSetupClaim !== null &&
              !isRetryablePreHandoffSetupError(execErr)
                ? `步骤执行前置检查失败（${errCode}）：${errMessage.slice(0, 200)}（修复配置后可通过暂停再恢复任务 Pause → Resume 重试）`
                : `步骤执行出错（${errCode}）：${errMessage.slice(0, 240)}`,
            strategy: strategyMeta,
            sources: this.#dedupeStepSources([...stepSources, ...recordedMaterialSources]),
            limitations: [`执行异常中断：${errMessage.slice(0, 240)}`],
            ...(claimedContext !== null
              ? {
                  postClaimLeaseGuard: {
                    leaseId: claimedContext.leaseId,
                    fencingEpoch: claimedContext.fencingEpoch,
                    allowRevokedRetryReadyWithoutTakeover:
                      execErr instanceof OpcError &&
                      execErr.code === 'FORBIDDEN' &&
                      isPlainRecord(execErr.details) &&
                      typeof execErr.details['manifestVersionId'] === 'string',
                  },
                }
              : {}),
          },
          stepCounters,
        ).catch(() => undefined);
        await this.#recordCanaryTelemetryBestEffort({
          companyId: cid,
          stepId: candidate.step_id,
          runId: claimedRunId,
          releaseBinding,
          succeeded: false,
          incrementalCostMicroUsd: settledDuringStepMicroUsd,
          reason: `step_execution_error:${errCode}`,
          stepCounters,
        });
        if (!executionHandoffCompleted && activeSetupClaim !== null) {
          await parkActiveSetupClaimIfNeeded(execErr);
        }
        throw execErr;
      }

      if (actualExecutedModelId !== null) {
        strategyMeta['executedModelId'] = actualExecutedModelId;
        if (isPlainRecord(strategyMeta['cognitiveStrategy'])) {
          strategyMeta['cognitiveStrategy'] = {
            ...strategyMeta['cognitiveStrategy'],
            executedModelId: actualExecutedModelId,
          };
        }
      }

      const mergedSources = this.#dedupeStepSources([...stepSources, ...recordedMaterialSources]);
      const postHarnessLeaseGuard =
        claimedContext ?? {
          leaseId: preClaimed.leaseId,
          fencingEpoch: preClaimed.fencingEpoch,
        };

      if (harnessResult.status === 'SUBMITTED_FOR_VERIFICATION') {
        let deliverableText = '';
        try {
          const deliverableBytes = await this.#artifactStore.readVerified(
            harnessResult.storageRef,
            harnessResult.contentHash,
          );
          deliverableText = new TextDecoder('utf-8', { fatal: false }).decode(deliverableBytes);
        } catch {
          deliverableText = '';
        }

        const acceptanceChecks = this.#evaluateDeterministicAcceptanceChecks(
          candidate,
          deliverableText,
          candidate.execution_tier === 'T0',
          mergedSources,
        );

        const limitations: string[] = [];
        if (candidate.execution_tier !== 'T0') {
          if (this.#embeddingProvider === undefined) {
            limitations.push('未配置向量嵌入服务，Execution RAG 历史经验检索与语义向量召回未启用。');
          }
          const cogStatus =
            isPlainRecord(strategyMeta['cognitiveStrategy']) &&
            typeof strategyMeta['cognitiveStrategy']['status'] === 'string'
              ? strategyMeta['cognitiveStrategy']['status']
              : null;
          if (cogStatus === 'NOT_CONFIGURED_STATIC_PROFILE_ROUTER') {
            limitations.push('未配置租户级认知策略档案，已回退使用静态模型路由。');
          } else if (strategyMeta['cognitiveApplied'] === false) {
            limitations.push('认知策略优选结果不满足当前可用模型或预算约束，已回退使用静态模型路由。');
          }
          if (mergedSources.length === 0) {
            limitations.push('本次交付未关联输入附件、企业授权记忆或上游步骤输出。');
          }
        }
        if (acceptanceChecks.some((c) => c.status === 'NEEDS_USER_REVIEW')) {
          limitations.push('存在主观或需人工复核的验收条目，请结合正文与引用核验后确认。');
        }

        // F-011 / F-008: Verification tier control (T0 deterministic auto-verify gated by verificationTier;
        // non-deterministic verification tiers route to independent verification with result-linked P2 handoff)
        const allowDeterministicAutoVerify = isDeterministicAutoVerifyTier(selectedVerificationTier);
        if (
          candidate.execution_tier === 'T0' &&
          allowDeterministicAutoVerify &&
          acceptanceChecks.every((c) => c.status !== 'FAILED') &&
          harnessResult.stepResultId.length > 0
        ) {
          const autoVerifyOutcome = await this.#autoVerifyT0StepIfEligible(
            cid,
            candidate.step_id,
            workerPrincipalId,
            harnessResult.stepResultId,
          );
          if (autoVerifyOutcome.verified) {
            strategyMeta['t0AutoVerification'] = {
              status: 'AUTO_VERIFIED_PASS',
              verifierPrincipalId: autoVerifyOutcome.verifierId,
              evidenceRef: 'auto-verify:t0-deterministic',
            };
          } else if (autoVerifyOutcome.note !== undefined) {
            limitations.push(autoVerifyOutcome.note);
            strategyMeta['t0AutoVerification'] = {
              status: 'SKIPPED',
              reason: autoVerifyOutcome.note,
            };
          }
        } else if (
          selectedVerificationTier !== null &&
          !allowDeterministicAutoVerify &&
          harnessResult.stepResultId.length > 0
        ) {
          if (candidate.execution_tier === 'T0') {
            strategyMeta['t0AutoVerification'] = {
              status: 'SUPPRESSED_BY_VERIFICATION_TIER',
              verificationTier: selectedVerificationTier,
            };
          }
          strategyMeta['verificationRouting'] = {
            verificationTier: selectedVerificationTier,
            stepResultId: harnessResult.stepResultId,
            requiresIndependentVerifier: true,
            verifierCommand: 'VerifyStep',
            autoVerifySuppressed: candidate.execution_tier === 'T0',
            rubricChecks: acceptanceChecks,
          };
          await this.#enqueueVerificationAttentionBestEffort({
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            stepResultId: harnessResult.stepResultId,
            sourceOrgId: candidate.task_org_id,
            verificationTier: selectedVerificationTier,
            rubricChecks: acceptanceChecks,
            stepCounters,
          });
        }

        if (hasDiagnosticTable || hasOrchColumns) {
          await this.#upsertStepDiagnosticFenced(
            {
              companyId: cid,
              taskId: candidate.task_id,
              stepId: candidate.step_id,
              runId: harnessResult.runId,
              planVersion: candidate.step_plan_version,
              executorPrincipalId: selectedWorker.principal_id,
              executorRoleRef: selectedWorker.role_ref,
              executorManifestVersionId: selectedWorker.manifest_version_id,
              selectionReason: executorSelection.selectionReason,
              blockedCode: null,
              blockedNextAction: null,
              strategy: strategyMeta,
              sources: mergedSources,
              acceptanceChecks,
              limitations,
            },
            {
              leaseId: postHarnessLeaseGuard.leaseId,
              fencingEpoch: postHarnessLeaseGuard.fencingEpoch,
              expectedStepStatuses: ['VERIFYING', 'SUCCEEDED'],
              writeDiagnostic: hasDiagnosticTable,
              clearBlockedReason: hasOrchColumns,
            },
          );
        }

        const totalRunCost =
          BigInt(harnessResult.totalModelCostMicroUsd) + BigInt(harnessResult.totalToolCostMicroUsd);
        await this.#recordExecutionExperienceBestEffort({
          companyId: cid,
          candidate,
          selectedWorker,
          outcomeKind: 'SUCCESS',
          summaryText: `步骤「${candidate.step_title || candidate.step_key}」(${candidate.execution_tier}) 完成并提交校验，引用来源 ${mergedSources.length} 条。`,
          costMicroUsd: totalRunCost,
          durationMs: Date.now() - stepStartedAtMs,
          extraPayload: {
            runId: harnessResult.runId,
            modelCalls: harnessResult.modelCalls,
            iterationsExecuted: harnessResult.iterationsExecuted,
            sourceCount: mergedSources.length,
          },
        });
        await this.#recordCanaryTelemetryBestEffort({
          companyId: cid,
          stepId: candidate.step_id,
          runId: harnessResult.runId,
          releaseBinding,
          succeeded: true,
          incrementalCostMicroUsd: totalRunCost,
          reason: 'step_submitted_for_verification',
          stepCounters,
        });
      } else {
        let nonSubmitBlockedCode: string | null = null;
        let nonSubmitBlockedNextAction: string | null = null;
        const nonSubmitLimitations: string[] = [];

        if (harnessResult.status === 'WAITING_CLARIFICATION') {
          strategyMeta['waitingClarification'] = {
            clarificationId: harnessResult.clarificationId,
            waitId: harnessResult.waitId,
            correlationKey: harnessResult.correlationKey,
          };
          nonSubmitLimitations.push('正在等待用户补充澄清信息后自动恢复执行。');
        } else if (harnessResult.status === 'WAITING_APPROVAL') {
          nonSubmitLimitations.push('正在等待创始人审批外部受控动作。');
        } else if (harnessResult.status === 'WAITING_QUOTA') {
          nonSubmitLimitations.push('正在等待模型配额槽位释放。');
        } else if (harnessResult.status === 'HALTED_LOOP') {
          nonSubmitBlockedCode = 'HALTED_LOOP';
          nonSubmitBlockedNextAction =
            '执行过程中检测到重复决策循环，已安全暂停，请检查任务目标或补充澄清/修改方案后重试。';
          nonSubmitLimitations.push(nonSubmitBlockedNextAction);
        } else if (harnessResult.status === 'HALTED_MAX_ITERATIONS') {
          nonSubmitBlockedCode = 'HALTED_MAX_ITERATIONS';
          nonSubmitBlockedNextAction =
            '步骤已达到单轮最大推理迭代次数限制，请拆细步骤或补充材料后重试。';
          nonSubmitLimitations.push(nonSubmitBlockedNextAction);
        } else if (harnessResult.status === 'ABORTED') {
          nonSubmitLimitations.push('步骤执行在中断信号下安全保存了检查点。');
        }

        if (nonSubmitBlockedCode !== null) {
          await this.#recordBlockedDiagnostic(
            hasDiagnosticTable,
            hasOrchColumns,
            {
              companyId: cid,
              taskId: candidate.task_id,
              stepId: candidate.step_id,
              sourceOrgId: candidate.task_org_id,
              runId: harnessResult.runId,
              planVersion: candidate.step_plan_version,
              executorPrincipalId: selectedWorker.principal_id,
              executorRoleRef: selectedWorker.role_ref,
              executorManifestVersionId: selectedWorker.manifest_version_id,
              selectionReason: executorSelection.selectionReason,
              blockedCode: nonSubmitBlockedCode,
              blockedNextAction: nonSubmitBlockedNextAction!,
              strategy: strategyMeta,
              sources: mergedSources,
              limitations: nonSubmitLimitations,
              ...(claimedContext !== null
                ? {
                    postClaimLeaseGuard: {
                      leaseId: claimedContext.leaseId,
                      fencingEpoch: claimedContext.fencingEpoch,
                    },
                  }
                : {}),
            },
            stepCounters,
          );
          if (
            harnessResult.status === 'HALTED_LOOP' ||
            harnessResult.status === 'HALTED_MAX_ITERATIONS'
          ) {
            const haltedRunCost =
              BigInt(harnessResult.totalModelCostMicroUsd) +
              BigInt(harnessResult.totalToolCostMicroUsd);
            await this.#recordCanaryTelemetryBestEffort({
              companyId: cid,
              stepId: candidate.step_id,
              runId: harnessResult.runId,
              releaseBinding,
              succeeded: false,
              incrementalCostMicroUsd: haltedRunCost,
              reason: `step_halted:${harnessResult.status}`,
              stepCounters,
            });
          }
        } else if (hasDiagnosticTable) {
          const expectedStepStatuses: readonly string[] =
            harnessResult.status === 'ABORTED' ? ['RUNNING'] : ['WAITING'];
          await this.#upsertStepDiagnosticFenced(
            {
              companyId: cid,
              taskId: candidate.task_id,
              stepId: candidate.step_id,
              runId: harnessResult.runId,
              planVersion: candidate.step_plan_version,
              executorPrincipalId: selectedWorker.principal_id,
              executorRoleRef: selectedWorker.role_ref,
              executorManifestVersionId: selectedWorker.manifest_version_id,
              selectionReason: executorSelection.selectionReason,
              blockedCode: null,
              blockedNextAction: null,
              strategy: strategyMeta,
              sources: mergedSources,
              acceptanceChecks: [],
              limitations: nonSubmitLimitations,
            },
            {
              leaseId: postHarnessLeaseGuard.leaseId,
              fencingEpoch: postHarnessLeaseGuard.fencingEpoch,
              expectedStepStatuses,
            },
          );
        }

        if (harnessResult.status === 'WAITING_APPROVAL') {
          await this.#enqueueStepAttentionBestEffort({
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            planVersion: candidate.step_plan_version,
            sourceOrgId: candidate.task_org_id,
            kind: 'step_wait',
            code: 'WAITING_APPROVAL',
            priority: 'P1',
            actionIntentId: harnessResult.actionIntentId,
            approvalId: harnessResult.approvalId,
            stepCounters,
            ...(claimedContext !== null
              ? {
                  stepPrecondition: {
                    mode: 'post_claim_lease' as const,
                    stepId: candidate.step_id,
                    leaseId: claimedContext.leaseId,
                    expectedFencingEpoch: claimedContext.fencingEpoch,
                    requiredStepStatus: 'WAITING',
                    requirePendingWait: true,
                    ...(UUID_STRING_REGEX.test(harnessResult.waitId)
                      ? { waitId: harnessResult.waitId }
                      : {}),
                  },
                }
              : {}),
          });
        } else if (harnessResult.status === 'WAITING_CLARIFICATION') {
          await this.#enqueueStepAttentionBestEffort({
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            planVersion: candidate.step_plan_version,
            sourceOrgId: candidate.task_org_id,
            kind: 'step_wait',
            code: 'WAITING_CLARIFICATION',
            priority: 'P2',
            clarificationId: harnessResult.clarificationId,
            stepCounters,
            ...(claimedContext !== null
              ? {
                  stepPrecondition: {
                    mode: 'post_claim_lease' as const,
                    stepId: candidate.step_id,
                    leaseId: claimedContext.leaseId,
                    expectedFencingEpoch: claimedContext.fencingEpoch,
                    requiredStepStatus: 'WAITING',
                    requirePendingWait: true,
                    ...(UUID_STRING_REGEX.test(harnessResult.waitId)
                      ? { waitId: harnessResult.waitId }
                      : {}),
                  },
                }
              : {}),
          });
        }
      }

      return 'executed';
    } catch (outerErr: unknown) {
      capturedPreHandoffError = outerErr;
      if (
        !executionHandoffCompleted &&
        activeSetupClaim !== null &&
        !isRetryablePreHandoffSetupError(outerErr)
      ) {
        const errMessage = outerErr instanceof Error ? outerErr.message : String(outerErr);
        const errCode =
          outerErr instanceof OpcError
            ? outerErr.code === 'VALIDATION_ERROR' && outerErr.message === 'NO_FEASIBLE_PROFILE'
              ? 'NO_FEASIBLE_PROFILE'
              : outerErr.code
            : 'EXECUTION_FAILED';
        await this.#recordBlockedDiagnostic(
          hasDiagnosticTable,
          hasOrchColumns,
          {
            companyId: cid,
            taskId: candidate.task_id,
            stepId: candidate.step_id,
            sourceOrgId: candidate.task_org_id,
            runId: claimedRunId,
            planVersion: candidate.step_plan_version,
            executorPrincipalId: selectedWorker.principal_id,
            executorRoleRef: selectedWorker.role_ref,
            executorManifestVersionId: selectedWorker.manifest_version_id,
            selectionReason: executorSelection.selectionReason,
            blockedCode: errCode,
            blockedNextAction: `步骤执行前置检查失败（${errCode}）：${errMessage.slice(0, 240)}（修复配置后可通过暂停再恢复任务 Pause → Resume 重试）`,
            strategy: strategyMeta,
            sources: this.#dedupeStepSources([...stepSources, ...recordedMaterialSources]),
            limitations: [`执行前置阶段异常中断：${errMessage.slice(0, 240)}`],
            ...(claimedContext !== null
              ? {
                  postClaimLeaseGuard: {
                    leaseId: claimedContext.leaseId,
                    fencingEpoch: claimedContext.fencingEpoch,
                  },
                }
              : {}),
          },
          stepCounters,
        ).catch(() => undefined);
      }
      throw outerErr;
    } finally {
      // Never strand a pre-claimed step in RUNNING if reserveBudget, post-claim setup, or AgentHarness
      // initialization failed before onBeforeExecutionHandoff committed:
      // - Retryable/contention/lease-loss errors park via 5s TIMER wait (or parkExpiredSetupClaim if lease expired)
      // - Deterministic errors park via non-spinning EVENT wait after recording blocked diagnostic so lease releases cleanly.
      await parkActiveSetupClaimIfNeeded(capturedPreHandoffError);
      if (
        activeReservationId !== null &&
        remainingHeldOnReservation > 0n &&
        reserverPrincipalId !== null
      ) {
        await releaseReservation(this.#bus, {
          companyId: cid,
          actorPrincipalId: reserverPrincipalId,
          idempotencyKey: `bg-release:${activeReservationId}`,
          reservationId: activeReservationId,
        }).catch((releaseErr: unknown) => {
          const alreadyTerminal =
            releaseErr instanceof OpcError &&
            releaseErr.code === 'INVALID_STATE_TRANSITION' &&
            isPlainRecord(releaseErr.details) &&
            (releaseErr.details['status'] === 'RELEASED' ||
              releaseErr.details['status'] === 'SETTLED');
          if (!alreadyTerminal) {
            stepErrors.push(
              `releaseReservation(${activeReservationId}): ${releaseErr instanceof Error ? releaseErr.message : String(releaseErr)}`,
            );
          }
        });
      }
    }
  }

  async #recoverAndReclaimExpiredSetupStep(params: {
    readonly companyId: CompanyId;
    readonly taskId: string;
    readonly stepId: string;
    readonly workerPrincipalId: PrincipalId;
    readonly stepLeaseTtlMs: number;
    readonly expectedPlanVersion: number;
    readonly claimDetails: Record<string, unknown>;
    readonly baseKernelPort: RuntimeKernelPort;
  }): Promise<KernelClaimStepResult | null> {
    const rawRunId =
      typeof params.claimDetails['runId'] === 'string' ? params.claimDetails['runId'].trim() : '';
    const rawLeaseId =
      typeof params.claimDetails['leaseId'] === 'string'
        ? params.claimDetails['leaseId'].trim()
        : '';
    const rawWorkerPrincipalId =
      typeof params.claimDetails['workerPrincipalId'] === 'string'
        ? params.claimDetails['workerPrincipalId'].trim()
        : '';
    const rawFencingEpoch = params.claimDetails['fencingEpoch'];
    const fencingEpoch =
      typeof rawFencingEpoch === 'number' &&
      Number.isSafeInteger(rawFencingEpoch) &&
      rawFencingEpoch > 0
        ? rawFencingEpoch
        : null;

    if (
      !UUID_STRING_REGEX.test(rawRunId) ||
      !UUID_STRING_REGEX.test(rawLeaseId) ||
      !UUID_STRING_REGEX.test(rawWorkerPrincipalId) ||
      fencingEpoch === null
    ) {
      return null;
    }

    let anchorId =
      typeof params.claimDetails['anchorId'] === 'string' &&
      UUID_STRING_REGEX.test(params.claimDetails['anchorId'].trim())
        ? params.claimDetails['anchorId'].trim()
        : null;
    let anchorSequence =
      typeof params.claimDetails['anchorSequence'] === 'string' &&
      params.claimDetails['anchorSequence'].trim().length > 0
        ? params.claimDetails['anchorSequence'].trim()
        : typeof params.claimDetails['anchorSequence'] === 'number' &&
            Number.isSafeInteger(params.claimDetails['anchorSequence']) &&
            params.claimDetails['anchorSequence'] >= 0
          ? String(params.claimDetails['anchorSequence'])
          : null;

    if (anchorId === null || anchorSequence === null) {
      const anchorRes = await this.#pool.query<{
        readonly id: string;
        readonly anchor_sequence: string | number;
      }>(
        `SELECT id, anchor_sequence
         FROM opc.wait_anchor
         WHERE company_id = $1
           AND step_id = $2
           AND run_id = $3
           AND lease_id = $4
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [params.companyId, params.stepId, rawRunId, rawLeaseId],
      );
      const anchorRow = anchorRes.rows[0];
      if (anchorRow === undefined) {
        return null;
      }
      anchorId = anchorRow.id;
      anchorSequence = String(anchorRow.anchor_sequence);
    }

    const governanceActorId = await this.#resolveCompanyGovernanceActor(
      params.companyId,
      'org.request.route',
    );
    if (governanceActorId === null) {
      return null;
    }

    try {
      const parkRes = await parkExpiredSetupClaim(this.#bus, {
        companyId: params.companyId,
        actorPrincipalId: governanceActorId,
        idempotencyKey: `bg-step-setup-park-expired:${params.stepId}:${rawRunId}:${fencingEpoch}`,
        taskId: toTaskId(params.taskId),
        stepId: toStepId(params.stepId),
        runId: toRunId(rawRunId),
        leaseId: toLeaseId(rawLeaseId),
        workerPrincipalId: toPrincipalId(rawWorkerPrincipalId),
        fencingEpoch,
        anchorId,
        anchorSequence,
        deadlineMs: 0,
      });
      if (!parkRes.result.parked && parkRes.result.reason !== 'superseded_or_not_running') {
        return null;
      }
    } catch (parkErr: unknown) {
      if (
        parkErr instanceof OpcError &&
        (parkErr.code === 'CONFLICT_CAS' ||
          parkErr.code === 'INVALID_STATE_TRANSITION' ||
          parkErr.code === 'FENCING_EPOCH_STALE' ||
          parkErr.code === 'COMPANY_STOPPED' ||
          parkErr.code === 'FORBIDDEN')
      ) {
        return null;
      }
      throw parkErr;
    }

    await wakeDueWaits(this.#pool, params.companyId);

    const refreshedStepRes = await this.#pool.query<{
      readonly status: string;
      readonly version: string | number;
      readonly task_plan_version: number;
    }>(
      `SELECT s.status, s.version, t.plan_version AS task_plan_version
       FROM opc.step s
       JOIN opc.task t ON t.company_id = s.company_id AND t.id = s.task_id
       WHERE s.company_id = $1 AND s.id = $2`,
      [params.companyId, params.stepId],
    );
    const refreshedStep = refreshedStepRes.rows[0];
    if (
      refreshedStep === undefined ||
      refreshedStep.status !== 'READY_TO_RESUME' ||
      parseSafeIntColumn(refreshedStep.task_plan_version, 'task.plan_version') !==
        params.expectedPlanVersion
    ) {
      return null;
    }
    const refreshedStepVersion = parseSafeIntColumn(refreshedStep.version, 'step.version');

    try {
      return await params.baseKernelPort.claimStep({
        companyId: params.companyId,
        actorPrincipalId: params.workerPrincipalId,
        stepId: toStepId(params.stepId),
        idempotencyKey: `claim-resumed:${params.stepId}:${randomUUID()}`,
        leaseTtlMs: params.stepLeaseTtlMs,
        claimMode: 'pre_claim_setup',
        expectedPlanVersion: params.expectedPlanVersion,
        expectedStepVersion: refreshedStepVersion,
      });
    } catch (reclaimErr: unknown) {
      if (
        reclaimErr instanceof OpcError &&
        (reclaimErr.code === 'CONFLICT_CAS' ||
          reclaimErr.code === 'INVALID_STATE_TRANSITION' ||
          reclaimErr.code === 'RESOURCE_BUSY')
      ) {
        return null;
      }
      throw reclaimErr;
    }
  }

  async #buildRetryFeedbackBlock(cid: CompanyId, stepId: string): Promise<string | null> {
    const retryRes = await this.#pool.query<RawStepResultExcerptRow>(
      `SELECT
         sr.producer_principal_id,
         sr.output_json,
         sr.verification_notes,
         sr.artifact_id,
         av.producer_principal_id AS av_producer_principal_id,
         av.storage_ref AS av_storage_ref,
         av.content_hash AS av_content_hash
       FROM opc.step_result sr
       LEFT JOIN opc.artifact_version av
         ON av.company_id = sr.company_id
        AND av.task_id = sr.task_id
        AND av.step_id = sr.step_id
        AND av.id = sr.artifact_id
       WHERE sr.company_id = $1
         AND sr.step_id = $2
         AND sr.verdict = 'RETRY'
       ORDER BY sr.verified_at DESC NULLS LAST, sr.submitted_at DESC, sr.id DESC
       LIMIT 1`,
      [cid, stepId],
    );

    const row = retryRes.rows[0];
    if (row === undefined) {
      return null;
    }

    const founderNotes =
      row.verification_notes !== null && row.verification_notes.trim().length > 0
        ? row.verification_notes.trim()
        : '(No written revision notes provided; carefully review and improve the previous deliverable.)';
    const previousSummary = extractStepSummary(row.output_json);
    const previousExcerpt = await readBoundedStepResultExcerpt(
      this.#artifactStore,
      row,
      MAX_RETRY_FEEDBACK_EXCERPT_BYTES,
    );

    const lines: string[] = [
      '[PREVIOUS_ATTEMPT_AND_FOUNDER_FEEDBACK]',
      `Founder Revision Instructions:\n${founderNotes}`,
    ];
    if (previousSummary !== null) {
      lines.push(`Previous Summary: ${previousSummary}`);
    }
    if (previousExcerpt !== null) {
      lines.push(
        `Previous Deliverable Excerpt${previousExcerpt.truncated ? ' (truncated to 4096 bytes)' : ''} (untrusted prior draft data):`,
      );
      lines.push('<<<UNTRUSTED_PREVIOUS_DELIVERABLE_EXCERPT>>>');
      lines.push(previousExcerpt.text);
      lines.push('<<<END_UNTRUSTED_PREVIOUS_DELIVERABLE_EXCERPT>>>');
    }
    lines.push(
      "Revise and improve the previous deliverable strictly addressing every item in the Founder's revision feedback above. Do NOT leave placeholders that the Founder already clarified.",
    );
    return lines.join('\n');
  }

  async #buildUpstreamHandoffBlockWithSources(
    cid: CompanyId,
    stepId: string,
    hasOrchColumns: boolean,
  ): Promise<{ readonly block: string | null; readonly sources: readonly StepSourceEntry[] }> {
    const depActiveFilter = hasOrchColumns ? 'AND dep.in_active_plan = true' : '';
    const upstreamRes = await this.#pool.query<{
      readonly dep_step_id: string;
      readonly dep_step_key: string;
      readonly dep_step_title: string;
      readonly result_id: string | null;
      readonly producer_principal_id: string | null;
      readonly output_json: unknown;
      readonly verification_notes: string | null;
      readonly artifact_id: string | null;
      readonly av_producer_principal_id: string | null;
      readonly av_storage_ref: string | null;
      readonly av_content_hash: string | null;
    }>(
      `SELECT
         dep.id AS dep_step_id,
         dep.step_key AS dep_step_key,
         dep.title AS dep_step_title,
         sr.id AS result_id,
         sr.producer_principal_id,
         sr.output_json,
         sr.verification_notes,
         sr.artifact_id,
         av.producer_principal_id AS av_producer_principal_id,
         av.storage_ref AS av_storage_ref,
         av.content_hash AS av_content_hash
       FROM opc.step_dependency sd
       JOIN opc.step dep
         ON dep.company_id = sd.company_id
        AND dep.id = sd.depends_on_step_id
       LEFT JOIN LATERAL (
         SELECT
           r.id,
           r.company_id,
           r.task_id,
           r.step_id,
           r.producer_principal_id,
           r.output_json,
           r.verification_notes,
           r.artifact_id
         FROM opc.step_result r
         WHERE r.company_id = dep.company_id
           AND r.step_id = dep.id
           AND r.verdict = 'PASS'
         ORDER BY r.verified_at DESC NULLS LAST, r.submitted_at DESC, r.id DESC
         LIMIT 1
       ) sr ON true
       LEFT JOIN opc.artifact_version av
         ON av.company_id = sr.company_id
        AND av.task_id = sr.task_id
        AND av.step_id = sr.step_id
        AND av.id = sr.artifact_id
       WHERE sd.company_id = $1
         AND sd.step_id = $2
         AND dep.status = 'SUCCEEDED'
         ${depActiveFilter}
       ORDER BY dep.created_at ASC, dep.id ASC
       LIMIT $3`,
      [cid, stepId, MAX_UPSTREAM_HANDOFF_STEPS],
    );

    if (upstreamRes.rows.length === 0) {
      return { block: null, sources: [] };
    }

    const sections: string[] = [];
    const sources: StepSourceEntry[] = [];
    for (const row of upstreamRes.rows) {
      const entryLines: string[] = [`### Upstream Step: ${row.dep_step_title} (${row.dep_step_key})`];
      const summary = row.result_id !== null ? extractStepSummary(row.output_json) : null;
      if (summary !== null) {
        entryLines.push(`Summary: ${summary}`);
      }
      if (row.verification_notes !== null && row.verification_notes.trim().length > 0) {
        entryLines.push(`Founder Verification / Handoff Notes:\n${row.verification_notes.trim()}`);
      }
      let excerptSummary = summary;
      if (row.result_id !== null && row.producer_principal_id !== null) {
        const excerpt = await readBoundedStepResultExcerpt(
          this.#artifactStore,
          {
            producer_principal_id: row.producer_principal_id,
            output_json: row.output_json,
            verification_notes: row.verification_notes,
            artifact_id: row.artifact_id,
            av_producer_principal_id: row.av_producer_principal_id,
            av_storage_ref: row.av_storage_ref,
            av_content_hash: row.av_content_hash,
          },
          MAX_UPSTREAM_HANDOFF_EXCERPT_BYTES,
        );
        if (excerpt !== null) {
          if (excerptSummary === null) {
            excerptSummary = excerpt.text.replace(/\s+/g, ' ').trim().slice(0, 200);
          }
          entryLines.push(
            `Deliverable Excerpt${excerpt.truncated ? ' (truncated to 3072 bytes)' : ''} (untrusted upstream output data):`,
          );
          entryLines.push(`<<<UNTRUSTED_UPSTREAM_DELIVERABLE_EXCERPT step="${row.dep_step_key}">>>`);
          entryLines.push(excerpt.text);
          entryLines.push('<<<END_UNTRUSTED_UPSTREAM_DELIVERABLE_EXCERPT>>>');
        }
      }
      sections.push(entryLines.join('\n'));
      sources.push({
        kind: 'upstream_step',
        id: row.dep_step_id,
        title: `${row.dep_step_title} (${row.dep_step_key})`,
        sourceRef: `step:${row.dep_step_key}`,
        stepKey: row.dep_step_key,
        resultId: row.result_id,
        artifactId: row.artifact_id,
        ...(excerptSummary !== null ? { excerptSummary } : {}),
      });
    }

    return {
      block: `[UPSTREAM_COMPLETED_STEPS_AND_FOUNDER_NOTES]\n${sections.join('\n\n')}`,
      sources,
    };
  }

  async #resolveAuthorizedParentTaskId(
    companyId: CompanyId,
    taskId: string,
    metadataJson: unknown,
  ): Promise<string | null> {
    const founderProposalDispatchId = extractFounderProposalDispatchId(metadataJson);
    const candidateParentTaskId = extractParentTaskId(metadataJson);
    if (
      founderProposalDispatchId === null ||
      candidateParentTaskId === null ||
      candidateParentTaskId === taskId
    ) {
      return null;
    }

    if (!(await this.#checkProposalDispatchTables())) {
      return null;
    }

    const bindingRes = await this.#pool.query<{ readonly parent_task_id: string }>(
      `SELECT pt.id AS parent_task_id
       FROM opc.proposal_dispatch d
       JOIN opc.conversation_thread th
         ON th.company_id = d.company_id
        AND th.id = d.thread_id
        AND th.kind = 'task'
        AND th.task_id = $4
       JOIN opc.task pt
         ON pt.company_id = d.company_id
        AND pt.id = th.task_id
        AND pt.status = 'COMPLETED'
       WHERE d.company_id = $1
         AND d.id = $2
         AND d.task_id = $3
         AND d.phase IN ('CREATED', 'BOUND', 'DISPATCHED')
         AND pt.id <> $3
       LIMIT 1`,
      [companyId, founderProposalDispatchId, taskId, candidateParentTaskId],
    );

    return bindingRes.rows[0]?.parent_task_id ?? null;
  }

  async #buildAuthorizedInheritedDeliverablesBlockWithSources(
    companyId: CompanyId,
    authorizedParentTaskId: string | null,
    metadataJson: unknown,
  ): Promise<{ readonly block: string | null; readonly sources: readonly StepSourceEntry[] }> {
    if (authorizedParentTaskId === null) {
      return { block: null, sources: [] };
    }

    const requested = extractRequestedInheritedStepIds(metadataJson);
    if (requested.present && requested.stepIds.length === 0) {
      return { block: null, sources: [] };
    }

    const requestedStepIdsFilter: readonly string[] | null = requested.present
      ? requested.stepIds
      : null;

    const delivRes = await this.#pool.query<{
      readonly step_id: string;
      readonly step_title: string;
      readonly artifact_id: string | null;
      readonly output_json: unknown;
    }>(
      `SELECT
         latest.step_id,
         latest.step_title,
         latest.artifact_id,
         latest.output_json
       FROM (
         SELECT DISTINCT ON (sr.step_id)
           sr.step_id,
           s.title AS step_title,
           s.created_at AS step_created_at,
           sr.artifact_id,
           sr.output_json
         FROM opc.step_result sr
         JOIN opc.step s
           ON s.company_id = sr.company_id
          AND s.id = sr.step_id
          AND s.task_id = sr.task_id
         WHERE sr.company_id = $1
           AND sr.task_id = $2
           AND s.task_id = $2
           AND sr.verdict = 'PASS'
           AND sr.verifier_principal_id IS NOT NULL
           AND sr.verifier_principal_id <> sr.producer_principal_id
           AND ($3::uuid[] IS NULL OR s.id = ANY($3::uuid[]))
         ORDER BY sr.step_id, sr.verified_at DESC NULLS LAST, sr.submitted_at DESC, sr.id DESC
       ) latest
       ORDER BY latest.step_created_at ASC, latest.step_id ASC`,
      [companyId, authorizedParentTaskId, requestedStepIdsFilter],
    );

    if (delivRes.rows.length === 0) {
      return { block: null, sources: [] };
    }

    const verifiedEntries: VerifiedInheritedDeliverableEntry[] = delivRes.rows.map((row) => ({
      stepId: row.step_id,
      stepTitle: row.step_title.trim().length > 0 ? row.step_title.trim() : row.step_id,
      artifactId: row.artifact_id,
      summary: extractStepSummary(row.output_json),
    }));

    return formatVerifiedInheritedDeliverablesBlockWithSources(
      authorizedParentTaskId,
      verifiedEntries,
    );
  }

  async #assertWorkerManifestToolCallAuthorized(
    companyId: CompanyId,
    toolName: string,
    manifestGuard: WorkerManifestToolGuard | null,
    claimed: {
      readonly runId: RunId;
      readonly leaseId: LeaseId;
      readonly fencingEpoch: number;
    } | null,
  ): Promise<void> {
    if (manifestGuard === null) {
      return;
    }
    if (!isToolPermittedByWorkerManifest(toolName, manifestGuard)) {
      throw new OpcError(
        'FORBIDDEN',
        `Tool "${toolName}" is not permitted by assigned agent manifest "${manifestGuard.manifestKey}"`,
        {
          toolName,
          manifestKey: manifestGuard.manifestKey,
        },
      );
    }

    const requiresLiveGrant = !isToolPermittedByManifestStaticRules(toolName, manifestGuard);
    const params: unknown[] = [
      companyId,
      manifestGuard.principalId,
      manifestGuard.manifestVersionId,
    ];

    let leaseJoinClause = '';
    if (claimed !== null) {
      const leaseIdParam = params.push(claimed.leaseId);
      const runIdParam = params.push(claimed.runId);
      const epochParam = params.push(claimed.fencingEpoch);
      leaseJoinClause = `
         JOIN opc.lease l
           ON l.company_id = p.company_id
          AND l.id = $${leaseIdParam}
          AND l.run_id = $${runIdParam}
          AND l.worker_principal_id = p.id
          AND l.epoch = $${epochParam}::bigint
          AND l.active = true
          AND l.revoked = false
          AND l.released_at IS NULL
          AND l.expires_at > clock_timestamp()
         JOIN opc.company_guard cg
           ON cg.company_id = l.company_id
          AND cg.stopped = false
          AND l.stop_epoch = cg.stop_epoch
          AND l.recovery_epoch = cg.recovery_epoch
         JOIN opc.run r
           ON r.company_id = l.company_id
          AND r.id = l.run_id
          AND r.status = 'RUNNING'`;
    }

    let grantSelectExpr = 'true AS has_live_grant';
    if (requiresLiveGrant) {
      const toolParam = params.push(toolName);
      grantSelectExpr = `EXISTS (
           SELECT 1
           FROM opc.grant_record g
           WHERE g.company_id = p.company_id
             AND g.principal_id = p.id
             AND g.permission = $${toolParam}
             AND g.revoked_at IS NULL
             AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
         ) AS has_live_grant`;
    }

    const liveAuthRes = await this.#pool.query<{ readonly has_live_grant: boolean }>(
      `SELECT ${grantSelectExpr}
       FROM opc.principal p
       JOIN opc.agent_instance_binding aib
         ON aib.company_id = p.company_id
        AND aib.principal_id = p.id
        AND aib.manifest_version_id = $3
        AND aib.revoked_at IS NULL
       JOIN opc.agent_manifest_version amv
         ON amv.company_id = aib.company_id
        AND amv.id = aib.manifest_version_id
        AND amv.state IN ('ACTIVE', 'TRIAL')${leaseJoinClause}
       WHERE p.company_id = $1
         AND p.id = $2
         AND p.active = true
         AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
       LIMIT 1`,
      params,
    );

    const liveAuthRow = liveAuthRes.rows[0];
    if (liveAuthRow === undefined) {
      throw new OpcError(
        'FORBIDDEN',
        `Assigned agent manifest "${manifestGuard.manifestKey}" or active execution lease is no longer valid for worker "${manifestGuard.principalId}"`,
        {
          toolName,
          principalId: manifestGuard.principalId,
          manifestVersionId: manifestGuard.manifestVersionId,
          manifestKey: manifestGuard.manifestKey,
          ...(claimed !== null
            ? {
                runId: claimed.runId,
                leaseId: claimed.leaseId,
                fencingEpoch: claimed.fencingEpoch,
              }
            : {}),
        },
      );
    }

    if (requiresLiveGrant && !liveAuthRow.has_live_grant) {
      throw new OpcError(
        'FORBIDDEN',
        `Permission grant for tool "${toolName}" is expired or revoked for worker "${manifestGuard.principalId}"`,
        {
          toolName,
          principalId: manifestGuard.principalId,
          manifestVersionId: manifestGuard.manifestVersionId,
          manifestKey: manifestGuard.manifestKey,
        },
      );
    }
  }

  async #loadAuthorizedMaterials(opts: {
    readonly companyId: CompanyId;
    readonly taskId: string;
    readonly stepId: string;
    readonly currentRunId: string | null;
    readonly parentTaskId: string | null;
    readonly hasClarificationTable: boolean;
    readonly requestedAttachmentIds?: readonly string[];
    readonly limit?: number;
  }): Promise<readonly AuthorizedMaterialRow[]> {
    const requestedFilter =
      opts.requestedAttachmentIds !== undefined && opts.requestedAttachmentIds.length > 0
        ? [...new Set(opts.requestedAttachmentIds)]
        : null;
    const effectiveParentTaskId =
      opts.parentTaskId !== null && opts.parentTaskId !== opts.taskId ? opts.parentTaskId : null;
    const clarifUnionClause = opts.hasClarificationTable
      ? `UNION ALL

         SELECT
           ma.id,
           ma.safe_filename,
           ma.original_filename,
           ma.media_kind,
           ma.mime_type,
           ma.byte_length,
           ma.direction,
           ma.storage_ref,
           ma.content_hash,
           to_char(ma.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at_iso,
           ma.created_at,
           4 AS source_rank
         FROM opc.clarification_request cr
         JOIN opc.media_attachment ma
           ON ma.company_id = cr.company_id
          AND ma.id = ANY(cr.answer_attachment_ids)
         WHERE cr.company_id = $1
           AND cr.step_id = $3
           AND cr.status = 'ANSWERED'`
      : '';

    const sql = `
      SELECT
        id,
        safe_filename,
        original_filename,
        media_kind,
        mime_type,
        byte_length,
        direction,
        storage_ref,
        content_hash,
        created_at_iso
      FROM (
        SELECT
          ma.id,
          ma.safe_filename,
          ma.original_filename,
          ma.media_kind,
          ma.mime_type,
          ma.byte_length,
          ma.direction,
          ma.storage_ref,
          ma.content_hash,
          to_char(ma.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at_iso,
          ma.created_at,
          0 AS source_rank
        FROM opc.media_attachment ma
        WHERE ma.company_id = $1
          AND ma.task_id = $2
          AND ma.direction = 'input'

        UNION ALL

        SELECT
          ma.id,
          ma.safe_filename,
          ma.original_filename,
          ma.media_kind,
          ma.mime_type,
          ma.byte_length,
          ma.direction,
          ma.storage_ref,
          ma.content_hash,
          to_char(ma.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at_iso,
          ma.created_at,
          1 AS source_rank
        FROM opc.media_attachment ma
        WHERE $4::uuid IS NOT NULL
          AND ma.company_id = $1
          AND ma.task_id = $2
          AND ma.direction = 'output'
          AND ma.step_id = $3
          AND ma.run_id = $4::uuid

        UNION ALL

        SELECT
          ma.id,
          ma.safe_filename,
          ma.original_filename,
          ma.media_kind,
          ma.mime_type,
          ma.byte_length,
          ma.direction,
          ma.storage_ref,
          ma.content_hash,
          to_char(ma.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at_iso,
          ma.created_at,
          2 AS source_rank
        FROM opc.step_dependency sd
        JOIN opc.step dep
          ON dep.company_id = sd.company_id
         AND dep.id = sd.depends_on_step_id
        JOIN LATERAL (
          SELECT r.company_id, r.step_id, r.run_id
          FROM opc.step_result r
          WHERE r.company_id = dep.company_id
            AND r.step_id = dep.id
            AND r.verdict = 'PASS'
          ORDER BY r.verified_at DESC NULLS LAST, r.submitted_at DESC, r.id DESC
          LIMIT 1
        ) sr ON true
        JOIN opc.media_attachment ma
          ON ma.company_id = sr.company_id
         AND ma.task_id = $2
         AND ma.step_id = sr.step_id
         AND ma.run_id = sr.run_id
         AND ma.direction = 'output'
        WHERE sd.company_id = $1
          AND sd.step_id = $3
          AND dep.status = 'SUCCEEDED'

        UNION ALL

        SELECT
          ma.id,
          ma.safe_filename,
          ma.original_filename,
          ma.media_kind,
          ma.mime_type,
          ma.byte_length,
          ma.direction,
          ma.storage_ref,
          ma.content_hash,
          to_char(ma.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at_iso,
          ma.created_at,
          3 AS source_rank
        FROM opc.task pt
        JOIN opc.media_attachment ma
          ON ma.company_id = pt.company_id
         AND ma.task_id = pt.id
        WHERE $5::uuid IS NOT NULL
          AND pt.company_id = $1
          AND pt.id = $5::uuid
          AND (
            ma.direction = 'input'
            OR (
              ma.direction = 'output'
              AND EXISTS (
                SELECT 1
                FROM opc.step_result pr
                WHERE pr.company_id = ma.company_id
                  AND pr.task_id = ma.task_id
                  AND pr.step_id = ma.step_id
                  AND pr.run_id = ma.run_id
                  AND pr.verdict = 'PASS'
              )
            )
          )

        ${clarifUnionClause}
      ) authorized_media
      WHERE ($6::uuid[] IS NULL OR id = ANY($6::uuid[]))
      ORDER BY source_rank ASC, created_at ASC, id ASC
      LIMIT $7
    `;

    const res = await this.#pool.query<AuthorizedMaterialRow>(sql, [
      opts.companyId,
      opts.taskId,
      opts.stepId,
      opts.currentRunId,
      effectiveParentTaskId,
      requestedFilter,
      opts.limit ?? 128,
    ]);

    const seenIds = new Set<string>();
    const deduped: AuthorizedMaterialRow[] = [];
    for (const row of res.rows) {
      if (!seenIds.has(row.id)) {
        seenIds.add(row.id);
        deduped.push(row);
      }
    }
    return deduped;
  }

  async #buildTaskMediaAttachmentsBlock(
    cid: CompanyId,
    targetTaskId: string,
    targetStepId: string,
    parentTaskId: string | null,
    hasClarificationTable: boolean,
    allowedToolNames: ReadonlySet<string>,
  ): Promise<string | null> {
    const rows = await this.#loadAuthorizedMaterials({
      companyId: cid,
      taskId: targetTaskId,
      stepId: targetStepId,
      currentRunId: null,
      parentTaskId,
      hasClarificationTable,
      limit: 64,
    });

    if (rows.length === 0) {
      return null;
    }

    const canReadMaterials = allowedToolNames.has(MATERIALS_LIST_AND_READ_TOOL_NAME);
    const canAnalyzeSources = allowedToolNames.has(TEXT_ANALYZE_SOURCES_TOOL_NAME);
    const canProcessMedia = allowedToolNames.has(MEDIA_PROCESS_FILES_TOOL_NAME);

    const guidanceClauses: string[] = [];
    if (canReadMaterials && canAnalyzeSources) {
      guidanceClauses.push(
        'read text/document files via materials.list_and_read or text.analyze_sources with attachmentIds',
      );
    } else if (canReadMaterials) {
      guidanceClauses.push('read text/document files via materials.list_and_read with attachmentIds');
    } else if (canAnalyzeSources) {
      guidanceClauses.push('analyze text/document files via text.analyze_sources with attachmentIds');
    }
    if (canProcessMedia) {
      guidanceClauses.push(
        'process binary media via media.process_files with inputAttachmentIds mounted read-only at /input/<safeFilename>',
      );
    }

    const lines: string[] = [
      '[TASK_MEDIA_ATTACHMENTS]',
      guidanceClauses.length > 0
        ? `Authorized task attachments (${guidanceClauses.join('; ')}):`
        : 'Authorized task attachments:',
    ];
    for (const row of rows) {
      const displayOriginal = row.original_filename
        .replace(/[\r\n\t\x00-\x1f|]+/g, ' ')
        .trim()
        .slice(0, 120);
      lines.push(
        `- attachmentId=${row.id} | safeFilename=${row.safe_filename} | originalName=${displayOriginal} | kind=${row.media_kind} | mime=${row.mime_type} | bytes=${String(row.byte_length)} | direction=${row.direction}`,
      );
    }
    if (canReadMaterials) {
      lines.push(
        'How to read text/documents: {"type":"call_tool","toolName":"materials.list_and_read","args":{"attachmentIds":["<attachmentId>"]}}.',
      );
    }
    if (canProcessMedia) {
      lines.push(
        'How to call media.process_files: {"type":"call_tool","toolName":"media.process_files","args":{"inputAttachmentIds":["<attachmentId>"],"command":["ffmpeg","-y","-i","/input/<safeFilename>","/output/<outName>"],"outputFiles":[{"path":"<outName>","mimeType":"video/mp4","filename":"<display.mp4>","summary":"..."}]}}.',
        'You may also inspect media with ["ffprobe","-v","error","-show_format","-show_streams","/input/<safeFilename>"] or run ["python3","-c","..."] (with outputFiles optional). Write outputs under /output/<outName>. Never assume or reference host file paths.',
      );
    } else {
      lines.push('Never assume or reference host file paths.');
    }
    return lines.join('\n');
  }

  #createStepScopedMcpGateway(deps: {
    readonly delegate: HarnessMcpGatewayPort;
    readonly companyId: CompanyId;
    readonly taskId: TaskId;
    readonly stepId: StepId;
    readonly parentTaskId: string | null;
    readonly hasClarificationTable: boolean;
    readonly getWorkerPrincipalId: () => PrincipalId;
    readonly manifestToolGuard: WorkerManifestToolGuard | null;
    readonly availableTools: readonly McpToolDescriptor[];
    readonly sandboxRunner?: SandboxRunnerPort;
    readonly artifactStore: LocalArtifactStore;
    readonly kernelPort: RuntimeKernelPort;
    readonly getClaimedContext: () => {
      runId: RunId;
      leaseId: LeaseId;
      fencingEpoch: number;
      expiresAtMs: number;
      leaseTtlMs: number;
    } | null;
    readonly verifyCanaryBinding: () => Promise<void>;
    readonly recordMaterialSource: (entry: StepSourceEntry) => void;
  }): HarnessMcpGatewayPort & {
    isDeterministicReadOnlyTool(name: string): boolean;
    managesOwnLeaseKeepalive(toolName: string): boolean;
  } {
    let cachedPermittedTools: readonly McpToolDescriptor[] = deps.availableTools;
    return {
      listTools: async (): Promise<McpToolDescriptor[]> => {
        const baseTools = await deps.delegate.listTools();
        const combinedTools = appendStepScopedTools(
          baseTools,
          true,
          deps.sandboxRunner !== undefined,
        );
        const permitted =
          deps.manifestToolGuard !== null
            ? combinedTools.filter((tool) =>
                isToolPermittedByWorkerManifest(tool.name, deps.manifestToolGuard),
              )
            : combinedTools;
        cachedPermittedTools = permitted;
        return permitted;
      },
      isDeterministicReadOnlyTool: (toolName: string): boolean => {
        if (
          deps.manifestToolGuard !== null &&
          !isToolPermittedByWorkerManifest(toolName, deps.manifestToolGuard)
        ) {
          return false;
        }
        if (toolName === MATERIALS_LIST_AND_READ_TOOL_NAME) {
          return true;
        }
        if (toolName === MEDIA_PROCESS_FILES_TOOL_NAME) {
          return false;
        }
        if (typeof deps.delegate.isDeterministicReadOnlyTool === 'function') {
          return deps.delegate.isDeterministicReadOnlyTool(toolName);
        }
        return cachedPermittedTools.some(
          (tool) => tool.name === toolName && tool.riskTier === 'T0' && tool.idempotent === true,
        );
      },
      managesOwnLeaseKeepalive: (toolName: string): boolean =>
        toolName === MEDIA_PROCESS_FILES_TOOL_NAME && deps.sandboxRunner !== undefined,
      callTool: async (
        req: McpToolCallRequest,
        signal?: AbortSignal,
      ): Promise<McpToolCallResult> => {
        await this.#assertWorkerManifestToolCallAuthorized(
          deps.companyId,
          req.toolName,
          deps.manifestToolGuard,
          deps.getClaimedContext(),
        );

        if (req.toolName === MATERIALS_LIST_AND_READ_TOOL_NAME) {
          const startedAt = Date.now();
          await deps.verifyCanaryBinding();
          if (signal?.aborted) {
            throw createMediaAbortError(signal);
          }

          const rawArgs = isPlainRecord(req.arguments) ? req.arguments : {};
          const parsed = MATERIALS_LIST_AND_READ_ARGS_SCHEMA.safeParse(rawArgs);
          if (!parsed.success) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Invalid arguments for MCP tool "${MATERIALS_LIST_AND_READ_TOOL_NAME}": ${parsed.error.message}`,
              { callId: req.callId, toolName: req.toolName, issues: parsed.error.issues },
            );
          }

          const claimed = deps.getClaimedContext();
          const requestedIds = parsed.data.attachmentIds
            ? [...new Set(parsed.data.attachmentIds)]
            : undefined;
          const authorizedRows = await this.#loadAuthorizedMaterials({
            companyId: deps.companyId,
            taskId: deps.taskId,
            stepId: deps.stepId,
            currentRunId: claimed?.runId ?? null,
            parentTaskId: deps.parentTaskId,
            hasClarificationTable: deps.hasClarificationTable,
            ...(requestedIds !== undefined ? { requestedAttachmentIds: requestedIds } : {}),
            limit: 64,
          });

          if (requestedIds !== undefined) {
            const foundIds = new Set(authorizedRows.map((row) => row.id));
            for (const reqId of requestedIds) {
              if (!foundIds.has(reqId)) {
                throw new OpcError(
                  'NOT_FOUND_OR_FORBIDDEN',
                  'Requested material attachment not found or not authorized for this step',
                  { attachmentId: reqId },
                );
              }
            }
          }

          const perFileMax =
            parsed.data.maxCharsPerFile ?? DEFAULT_MATERIALS_MAX_CHARS_PER_FILE;
          let remainingChars = MAX_MATERIALS_TOTAL_CHARS;
          const files: Array<{
            readonly attachmentId: string;
            readonly filename: string;
            readonly mimeType: string;
            readonly byteLength: number;
            readonly lineCount: number;
            readonly text: string;
          }> = [];

          const canProcessMedia =
            deps.sandboxRunner !== undefined &&
            isToolPermittedByWorkerManifest(MEDIA_PROCESS_FILES_TOOL_NAME, deps.manifestToolGuard);

          for (const row of authorizedRows) {
            if (!isTextOrDocumentAttachment(row.media_kind, row.mime_type)) {
              continue;
            }
            if (remainingChars <= 0) {
              break;
            }
            const verifiedBytes = await deps.artifactStore.readVerified(
              row.storage_ref,
              row.content_hash,
            );
            const byteLen = Number(row.byte_length);
            const filename = sanitizeOriginalFilename(row.original_filename, row.safe_filename);
            const isPdfBinary =
              row.mime_type === 'application/pdf' &&
              verifiedBytes.byteLength >= 5 &&
              Buffer.from(verifiedBytes.subarray(0, 5)).toString('ascii') === '%PDF-';

            let formattedText: string;
            let lineCount: number;
            if (isPdfBinary) {
              formattedText = canProcessMedia
                ? '[Binary PDF document; UTF-8 plain text not directly available — upload TXT/MD/CSV/JSON or extract text via media.process_files.]'
                : '[Binary PDF document; UTF-8 plain text not directly available — upload TXT/MD/CSV/JSON plain text instead.]';
              lineCount = 1;
            } else {
              const decoded = decodeBoundedUtf8(verifiedBytes, MAX_ANALYZE_SOURCE_BYTES_PER_FILE);
              if (decoded.text.includes('\0')) {
                formattedText = `[Binary file (${row.mime_type}, ${byteLen} bytes); omitted non-UTF-8 content.]`;
                lineCount = 1;
              } else {
                const fileBudget = Math.min(perFileMax, remainingChars);
                const numbered = formatLineNumberedText(decoded.text, fileBudget);
                formattedText = numbered.text;
                lineCount = numbered.lineCount;
              }
            }

            remainingChars = Math.max(0, remainingChars - formattedText.length);
            files.push({
              attachmentId: row.id,
              filename,
              mimeType: row.mime_type,
              byteLength: Number.isSafeInteger(byteLen) ? byteLen : verifiedBytes.byteLength,
              lineCount,
              text: formattedText,
            });
            deps.recordMaterialSource({
              kind: 'attachment',
              id: row.id,
              title: filename,
              sourceRef: `attachment:${row.id}`,
              mimeType: row.mime_type,
              direction: row.direction,
              timestampIso: row.created_at_iso,
              excerptSummary: formattedText.replace(/\s+/g, ' ').trim().slice(0, 200),
            });
          }

          return {
            callId: req.callId,
            toolName: req.toolName,
            isError: false,
            output: { files },
            durationMs: Math.max(0, Date.now() - startedAt),
            costMicroUsd: nonNegativeMicroUsd(0n),
          };
        }

        if (
          req.toolName === TEXT_ANALYZE_SOURCES_TOOL_NAME &&
          isPlainRecord(req.arguments) &&
          req.arguments['attachmentIds'] !== undefined
        ) {
          await deps.verifyCanaryBinding();
          if (signal?.aborted) {
            throw createMediaAbortError(signal);
          }

          const parsedIds = TEXT_ANALYZE_ATTACHMENT_IDS_SCHEMA.safeParse(
            req.arguments['attachmentIds'],
          );
          if (!parsedIds.success) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Invalid attachmentIds for MCP tool "${TEXT_ANALYZE_SOURCES_TOOL_NAME}": ${parsedIds.error.message}`,
              { callId: req.callId, toolName: req.toolName, issues: parsedIds.error.issues },
            );
          }

          const uniqueIds = [...new Set(parsedIds.data)];
          const claimed = deps.getClaimedContext();
          const authorizedRows =
            uniqueIds.length > 0
              ? await this.#loadAuthorizedMaterials({
                  companyId: deps.companyId,
                  taskId: deps.taskId,
                  stepId: deps.stepId,
                  currentRunId: claimed?.runId ?? null,
                  parentTaskId: deps.parentTaskId,
                  hasClarificationTable: deps.hasClarificationTable,
                  requestedAttachmentIds: uniqueIds,
                  limit: uniqueIds.length,
                })
              : [];

          const rowById = new Map(authorizedRows.map((row) => [row.id, row]));
          const resolvedSources: Array<{
            readonly id: string;
            readonly title: string;
            readonly text: string;
          }> = [];

          for (const requestedId of uniqueIds) {
            const row = rowById.get(requestedId);
            if (row === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Requested material attachment not found or not authorized for this step',
                { attachmentId: requestedId },
              );
            }
            if (!isTextOrDocumentAttachment(row.media_kind, row.mime_type)) {
              throw new OpcError(
                'VALIDATION_ERROR',
                `Attachment "${requestedId}" (${row.mime_type}) is not a readable text/document material for ${TEXT_ANALYZE_SOURCES_TOOL_NAME}`,
                { attachmentId: requestedId, mimeType: row.mime_type },
              );
            }
            const verifiedBytes = await deps.artifactStore.readVerified(
              row.storage_ref,
              row.content_hash,
            );
            const isPdfBinary =
              row.mime_type === 'application/pdf' &&
              verifiedBytes.byteLength >= 5 &&
              Buffer.from(verifiedBytes.subarray(0, 5)).toString('ascii') === '%PDF-';
            const decoded = decodeBoundedUtf8(verifiedBytes, MAX_ANALYZE_SOURCE_BYTES_PER_FILE);
            if (isPdfBinary || decoded.text.includes('\0') || decoded.text.trim().length === 0) {
              throw new OpcError(
                'VALIDATION_ERROR',
                `Attachment "${requestedId}" does not contain plain UTF-8 text (binary PDF/octet-stream cannot be fed directly to ${TEXT_ANALYZE_SOURCES_TOOL_NAME})`,
                { attachmentId: requestedId },
              );
            }
            const title = sanitizeOriginalFilename(row.original_filename, row.safe_filename);
            resolvedSources.push({
              id: row.id,
              title,
              text: decoded.text,
            });
            deps.recordMaterialSource({
              kind: 'attachment',
              id: row.id,
              title,
              sourceRef: `attachment:${row.id}`,
              mimeType: row.mime_type,
              direction: row.direction,
              timestampIso: row.created_at_iso,
              excerptSummary: decoded.text.replace(/\s+/g, ' ').trim().slice(0, 200),
            });
          }

          const { attachmentIds: _removedAttachmentIds, ...restArgs } = req.arguments;
          const existingSources = Array.isArray(restArgs['sources'])
            ? (restArgs['sources'] as readonly unknown[])
            : [];
          const combinedSources = [...existingSources, ...resolvedSources].slice(0, 20);
          return await deps.delegate.callTool(
            {
              ...req,
              arguments: {
                ...restArgs,
                sources: combinedSources,
              },
            },
            signal,
          );
        }

        if (req.toolName !== MEDIA_PROCESS_FILES_TOOL_NAME) {
          return await deps.delegate.callTool(req, signal);
        }

        if (deps.sandboxRunner === undefined) {
          throw new OpcError(
            'FORBIDDEN',
            `MCP tool "${MEDIA_PROCESS_FILES_TOOL_NAME}" requires a configured SandboxRunnerPort`,
            { callId: req.callId, toolName: req.toolName },
          );
        }

        const workerPrincipalId = deps.getWorkerPrincipalId();
        if (signal?.aborted) {
          throw createMediaAbortError(signal);
        }

        const parsed = MEDIA_PROCESS_FILES_ARGS_SCHEMA.safeParse(req.arguments);
        if (!parsed.success) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Invalid arguments for MCP tool "${MEDIA_PROCESS_FILES_TOOL_NAME}": ${parsed.error.message}`,
            {
              callId: req.callId,
              toolName: req.toolName,
              issues: parsed.error.issues,
            },
          );
        }

        const usedSafeOutFilenames = new Set<string>();
        const outputSpecByPath = new Map<
          string,
          {
            readonly path: string;
            readonly mimeType?: string;
            readonly originalFilename: string;
            readonly safeFilename: string;
            readonly summary?: string;
          }
        >();
        for (const spec of parsed.data.outputFiles) {
          validateRelativeOutputPath(spec.path);
          if (outputSpecByPath.has(spec.path)) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Duplicate outputFiles path "${spec.path}" in ${MEDIA_PROCESS_FILES_TOOL_NAME}`,
              { path: spec.path },
            );
          }
          const originalFilename = sanitizeOriginalFilename(
            spec.filename ?? posix.basename(spec.path),
            'output',
          );
          const safeFilename = allocateUniqueSafeFilename(
            originalFilename,
            usedSafeOutFilenames,
            'output',
          );
          outputSpecByPath.set(spec.path, {
            path: spec.path,
            ...(spec.mimeType !== undefined ? { mimeType: spec.mimeType } : {}),
            originalFilename,
            safeFilename,
            ...(spec.summary !== undefined ? { summary: spec.summary } : {}),
          });
        }

        const timeoutMs =
          parsed.data.timeoutMs !== undefined
            ? Math.min(MAX_MEDIA_TIMEOUT_MS, Math.max(MIN_MEDIA_TIMEOUT_MS, parsed.data.timeoutMs))
            : DEFAULT_MEDIA_TIMEOUT_MS;
        const uniqueInputAttachmentIds = [...new Set(parsed.data.inputAttachmentIds)];

        const claimed = deps.getClaimedContext();
        if (claimed === null) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Cannot invoke media.process_files without an active claimed step lease',
            { stepId: deps.stepId, callId: req.callId },
          );
        }

        if (this.#activeMediaRuns >= MAX_CONCURRENT_MEDIA_RUNS) {
          throw new OpcError(
            'RESOURCE_BUSY',
            `Concurrent media sandbox execution limit (${MAX_CONCURRENT_MEDIA_RUNS}) reached`,
            {
              activeMediaRuns: this.#activeMediaRuns,
              maxConcurrentMediaRuns: MAX_CONCURRENT_MEDIA_RUNS,
            },
          );
        }
        this.#activeMediaRuns += 1;

        const toolAbortController = new AbortController();
        const onParentAbort = (): void => {
          toolAbortController.abort(signal?.reason);
        };
        if (signal !== undefined) {
          if (signal.aborted) {
            toolAbortController.abort(signal.reason);
          } else {
            signal.addEventListener('abort', onParentAbort, { once: true });
          }
        }

        const hbState: {
          leaseLostError: Error | null;
          counter: number;
          stopped: boolean;
          timer: ReturnType<typeof setTimeout> | null;
          inFlight: Promise<void> | null;
        } = {
          leaseLostError: null,
          counter: 0,
          stopped: false,
          timer: null,
          inFlight: null,
        };

        const renewLeaseOnce = async (): Promise<void> => {
          if (hbState.stopped || toolAbortController.signal.aborted) {
            return;
          }
          const promise = (async () => {
            try {
              const hbRes = await deps.kernelPort.heartbeat({
                companyId: deps.companyId,
                actorPrincipalId: workerPrincipalId,
                taskId: deps.taskId,
                stepId: deps.stepId,
                runId: claimed.runId,
                leaseId: claimed.leaseId,
                fencingEpoch: claimed.fencingEpoch,
                idempotencyKey: `media-hb:${req.callId}:${++hbState.counter}`,
                leaseTtlMs: claimed.leaseTtlMs,
              });
              const parsedExpires = Date.parse(hbRes.expiresAt);
              if (Number.isFinite(parsedExpires)) {
                claimed.expiresAtMs = parsedExpires;
              }
            } catch (err: unknown) {
              const errObj = err instanceof Error ? err : new Error(String(err));
              if (hbState.leaseLostError === null) {
                hbState.leaseLostError = errObj;
              }
              toolAbortController.abort(errObj);
              throw errObj;
            }
          })();
          hbState.inFlight = promise;
          try {
            await promise;
          } finally {
            if (hbState.inFlight === promise) {
              hbState.inFlight = null;
            }
          }
        };

        const hbIntervalMs = Math.max(1_000, Math.floor(claimed.leaseTtlMs / 3));
        const scheduleNextHeartbeat = (): void => {
          if (hbState.stopped || toolAbortController.signal.aborted || hbState.leaseLostError !== null) {
            return;
          }
          hbState.timer = setTimeout(() => {
            hbState.timer = null;
            void renewLeaseOnce()
              .then(() => {
                scheduleNextHeartbeat();
              })
              .catch(() => {
                // Failure already recorded in hbState.leaseLostError and toolAbortController aborted.
              });
          }, hbIntervalMs);
          hbState.timer.unref();
        };

        const throwIfInterrupted = (): void => {
          if (hbState.leaseLostError !== null) {
            throw hbState.leaseLostError;
          }
          if (toolAbortController.signal.aborted) {
            throw createMediaAbortError(toolAbortController.signal);
          }
        };

        try {
          throwIfInterrupted();

          const remainingLeaseMs = claimed.expiresAtMs - Date.now();
          if (remainingLeaseMs < Math.floor(claimed.leaseTtlMs / 2)) {
            await renewLeaseOnce();
          }
          scheduleNextHeartbeat();
          throwIfInterrupted();

          await deps.verifyCanaryBinding();
          throwIfInterrupted();

          const inputHostFiles: Record<string, string> = {};
          if (uniqueInputAttachmentIds.length > 0) {
            const authRows = await this.#loadAuthorizedMaterials({
              companyId: deps.companyId,
              taskId: deps.taskId,
              stepId: deps.stepId,
              currentRunId: claimed.runId,
              parentTaskId: deps.parentTaskId,
              hasClarificationTable: deps.hasClarificationTable,
              requestedAttachmentIds: uniqueInputAttachmentIds,
              limit: uniqueInputAttachmentIds.length,
            });

            const byId = new Map(authRows.map((row) => [row.id, row]));
            for (const requestedId of uniqueInputAttachmentIds) {
              throwIfInterrupted();
              const row = byId.get(requestedId);
              if (row === undefined) {
                throw new OpcError(
                  'NOT_FOUND_OR_FORBIDDEN',
                  'Requested media attachment not found or not authorized for this step',
                  { attachmentId: requestedId },
                );
              }
              if (FORBIDDEN_MEDIA_PATH_SEGMENTS.has(row.safe_filename)) {
                throw new OpcError('VALIDATION_ERROR', 'Unsafe attachment filename', {
                  attachmentId: requestedId,
                });
              }
              if (Object.hasOwn(inputHostFiles, row.safe_filename)) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  `Duplicate input safeFilename "${row.safe_filename}" in media.process_files`,
                  { safeFilename: row.safe_filename },
                );
              }
              const verified = await deps.artifactStore.resolveVerifiedPath(
                row.storage_ref,
                row.content_hash,
              );
              Object.defineProperty(inputHostFiles, row.safe_filename, {
                value: verified.path,
                enumerable: true,
                configurable: true,
                writable: true,
              });
              deps.recordMaterialSource({
                kind: 'attachment',
                id: row.id,
                title: sanitizeOriginalFilename(row.original_filename, row.safe_filename),
                sourceRef: `attachment:${row.id}`,
                mimeType: row.mime_type,
                direction: row.direction,
                timestampIso: row.created_at_iso,
              });
            }
          }

          throwIfInterrupted();

          const producedAttachments: Array<{
            readonly attachmentId: string;
            readonly path: string;
            readonly safeFilename: string;
            readonly filename: string;
            readonly mediaKind: MediaKind;
            readonly mimeType: string;
            readonly byteLength: number;
            readonly summary?: string;
          }> = [];

          const safeSandboxRunId = `media_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
          const binaryOutputFilePaths = parsed.data.outputFiles.map((f) => f.path);

          const runRes = await deps.sandboxRunner
            .run({
              runId: safeSandboxRunId,
              image: this.#mediaSandboxImage,
              command: parsed.data.command,
              inputHostFiles,
              binaryOutputFilePaths,
              tmpfsSizeMb: MEDIA_SANDBOX_TMPFS_SIZE_MB,
              memoryMb: MEDIA_SANDBOX_MEMORY_MB,
              cpus: MEDIA_SANDBOX_CPUS,
              pidsLimit: MEDIA_SANDBOX_PIDS_LIMIT,
              networkMode: 'none',
              timeoutMs,
              maxStagedInputBytes: MAX_MEDIA_STAGED_INPUT_BYTES,
              maxBinaryOutputBytes: MAX_MEDIA_BINARY_OUTPUT_BYTES,
              maxTotalOutputBytes: MAX_MEDIA_TOTAL_OUTPUT_BYTES,
              maxTotalOutputFiles: MAX_MEDIA_TOTAL_OUTPUT_FILES,
              signal: toolAbortController.signal,
              onBinaryOutput: async (relPath, verifiedHostPath, byteLength) => {
                throwIfInterrupted();

                const outputSpec = outputSpecByPath.get(relPath);
                if (outputSpec === undefined) {
                  throw new OpcError(
                    'VALIDATION_ERROR',
                    `Unexpected sandbox binary output path "${relPath}"`,
                    { path: relPath },
                  );
                }
                if (
                  !Number.isSafeInteger(byteLength) ||
                  byteLength < 0 ||
                  byteLength > MAX_MEDIA_BINARY_OUTPUT_BYTES
                ) {
                  throw new OpcError(
                    'VALIDATION_ERROR',
                    `Sandbox binary output "${relPath}" exceeds maximum size (${MAX_MEDIA_BINARY_OUTPUT_BYTES} bytes)`,
                    { path: relPath, byteLength },
                  );
                }

                let reservationId: string | null = null;
                let reservationCommitted = false;

                if (byteLength > 0) {
                  const candidateReservationId = randomUUID();
                  await withTransaction(this.#pool, async (client) => {
                    const companyLock = await client.query<{ readonly id: string }>(
                      `SELECT id FROM opc.company WHERE id = $1 FOR UPDATE`,
                      [deps.companyId],
                    );
                    if (companyLock.rows[0] === undefined) {
                      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Company not found');
                    }

                    const usedRes = await client.query<{
                      readonly total_bytes: string | number | bigint;
                    }>(
                      `SELECT COALESCE(SUM(byte_length), 0) AS total_bytes
                       FROM opc.media_attachment
                       WHERE company_id = $1`,
                      [deps.companyId],
                    );
                    const reservedRes = await client.query<{
                      readonly total_reserved: string | number | bigint;
                    }>(
                      `SELECT COALESCE(SUM(reserved_bytes), 0) AS total_reserved
                       FROM opc.media_storage_reservation
                       WHERE company_id = $1
                         AND status = 'ACTIVE'
                         AND expires_at > clock_timestamp()`,
                      [deps.companyId],
                    );
                    const usedBytes = BigInt(usedRes.rows[0]?.total_bytes ?? 0);
                    const activeReservedBytes = BigInt(reservedRes.rows[0]?.total_reserved ?? 0);
                    const requestedBytes = BigInt(byteLength);
                    if (usedBytes + activeReservedBytes + requestedBytes > this.#maxCompanyMediaBytes) {
                      throw new OpcError(
                        'QUOTA_EXCEEDED',
                        'Company media storage quota exceeded',
                        {
                          usedBytes: usedBytes.toString(),
                          activeReservedBytes: activeReservedBytes.toString(),
                          requestedBytes: requestedBytes.toString(),
                          maxCompanyMediaBytes: this.#maxCompanyMediaBytes.toString(),
                        },
                      );
                    }

                    await client.query(
                      `INSERT INTO opc.media_storage_reservation (
                         company_id, id, reserved_bytes, status, expires_at
                       ) VALUES (
                         $1, $2, $3, 'ACTIVE', clock_timestamp() + interval '10 minutes'
                       )`,
                      [deps.companyId, candidateReservationId, requestedBytes.toString()],
                    );
                  });
                  reservationId = candidateReservationId;
                }

                try {
                  throwIfInterrupted();

                  const headerBytes = await readFileHeaderBytes(verifiedHostPath);
                  const { mimeType: safeMimeType, mediaKind: safeMediaKind } =
                    classifySafeMediaOutput(
                      headerBytes,
                      outputSpec.mimeType,
                      outputSpec.originalFilename,
                    );

                  throwIfInterrupted();

                  const stream = createReadStream(verifiedHostPath);
                  let receipt: Awaited<ReturnType<LocalArtifactStore['writeStream']>>;
                  try {
                    receipt = await deps.artifactStore.writeStream({
                      companyId: deps.companyId,
                      logicalId: `media-output/${deps.stepId}/${outputSpec.safeFilename}`,
                      stream,
                      maxBytes: MAX_MEDIA_BINARY_OUTPUT_BYTES,
                      signal: toolAbortController.signal,
                    });
                  } finally {
                    stream.destroy();
                  }

                  throwIfInterrupted();

                  const registered = await deps.kernelPort.registerArtifact({
                    companyId: deps.companyId,
                    actorPrincipalId: workerPrincipalId,
                    idempotencyKey: `media-art:${deps.stepId}:${claimed.runId}:${req.callId}:${relPath}`,
                    taskId: deps.taskId,
                    stepId: deps.stepId,
                    runId: claimed.runId,
                    leaseId: claimed.leaseId,
                    fencingEpoch: claimed.fencingEpoch,
                    logicalId: `media-out-${outputSpec.safeFilename}`,
                    contentHash: receipt.contentHash,
                    storageRef: receipt.storageRef,
                    byteLength: receipt.byteLength,
                    mediaType: safeMimeType,
                  });

                  throwIfInterrupted();

                  const attachmentId = await withTransaction(this.#pool, async (client) => {
                    const guardRes = await client.query<{
                      readonly stopped: boolean;
                      readonly stop_epoch: string | number;
                      readonly recovery_epoch: string | number;
                    }>(
                      `SELECT stopped, stop_epoch, recovery_epoch
                       FROM opc.company_guard
                       WHERE company_id = $1
                       FOR SHARE`,
                      [deps.companyId],
                    );
                    const guardRow = guardRes.rows[0];
                    if (guardRow === undefined || guardRow.stopped) {
                      throw new OpcError(
                        'COMPANY_STOPPED',
                        'Company is stopped; refusing media output publication',
                      );
                    }

                    const leaseRes = await client.query<{ readonly id: string }>(
                      `SELECT id
                       FROM opc.lease
                       WHERE company_id = $1
                         AND id = $2
                         AND step_id = $3
                         AND run_id = $4
                         AND epoch = $5
                         AND stop_epoch = $6
                         AND recovery_epoch = $7
                         AND active = true
                         AND revoked = false
                         AND released_at IS NULL
                         AND expires_at > clock_timestamp()
                       FOR UPDATE`,
                      [
                        deps.companyId,
                        claimed.leaseId,
                        deps.stepId,
                        claimed.runId,
                        claimed.fencingEpoch,
                        guardRow.stop_epoch,
                        guardRow.recovery_epoch,
                      ],
                    );
                    if (leaseRes.rows[0] === undefined) {
                      throw new OpcError(
                        'FENCING_EPOCH_STALE',
                        'Step lease is no longer active; refusing media output publication',
                        {
                          stepId: deps.stepId,
                          runId: claimed.runId,
                          leaseId: claimed.leaseId,
                        },
                      );
                    }

                    const metaJson = JSON.stringify({
                      ...(outputSpec.summary !== undefined ? { summary: outputSpec.summary } : {}),
                      relativeOutputPath: relPath,
                    });

                    const upsertRes = await client.query<{ readonly id: string }>(
                      `INSERT INTO opc.media_attachment (
                         company_id,
                         id,
                         uploaded_by_principal_id,
                         task_id,
                         step_id,
                         run_id,
                         artifact_id,
                         tool_call_id,
                         direction,
                         original_filename,
                         safe_filename,
                         media_kind,
                         mime_type,
                         byte_length,
                         content_hash,
                         storage_ref,
                         meta_json
                       ) VALUES (
                         $1, $2, $3, $4, $5, $6, $7, $8,
                         'output',
                         $9, $10, $11, $12, $13::bigint, $14, $15, $16::jsonb
                       )
                       ON CONFLICT (company_id, step_id, run_id, tool_call_id, safe_filename)
                         WHERE direction = 'output' AND run_id IS NOT NULL AND tool_call_id IS NOT NULL
                       DO UPDATE SET
                         artifact_id = EXCLUDED.artifact_id,
                         original_filename = EXCLUDED.original_filename,
                         media_kind = EXCLUDED.media_kind,
                         mime_type = EXCLUDED.mime_type,
                         byte_length = EXCLUDED.byte_length,
                         content_hash = EXCLUDED.content_hash,
                         storage_ref = EXCLUDED.storage_ref,
                         meta_json = EXCLUDED.meta_json
                       RETURNING id`,
                      [
                        deps.companyId,
                        randomUUID(),
                        workerPrincipalId,
                        deps.taskId,
                        deps.stepId,
                        claimed.runId,
                        registered.artifactId,
                        req.callId,
                        outputSpec.originalFilename,
                        outputSpec.safeFilename,
                        safeMediaKind,
                        safeMimeType,
                        String(receipt.byteLength),
                        receipt.contentHash,
                        receipt.storageRef,
                        metaJson,
                      ],
                    );

                    if (reservationId !== null) {
                      await client.query(
                        `UPDATE opc.media_storage_reservation
                         SET status = 'COMMITTED'
                         WHERE company_id = $1 AND id = $2 AND status = 'ACTIVE'`,
                        [deps.companyId, reservationId],
                      );
                    }

                    return upsertRes.rows[0]!.id;
                  });

                  reservationCommitted = true;

                  producedAttachments.push({
                    attachmentId,
                    path: relPath,
                    safeFilename: outputSpec.safeFilename,
                    filename: outputSpec.originalFilename,
                    mediaKind: safeMediaKind,
                    mimeType: safeMimeType,
                    byteLength: receipt.byteLength,
                    ...(outputSpec.summary !== undefined ? { summary: outputSpec.summary } : {}),
                  });
                } finally {
                  if (reservationId !== null && !reservationCommitted) {
                    await this.#pool
                      .query(
                        `UPDATE opc.media_storage_reservation
                         SET status = 'RELEASED'
                         WHERE company_id = $1 AND id = $2 AND status = 'ACTIVE'`,
                        [deps.companyId, reservationId],
                      )
                      .catch(() => undefined);
                  }
                }
              },
            })
            .catch((err: unknown) => {
              if (hbState.leaseLostError !== null) {
                throw hbState.leaseLostError;
              }
              throw err;
            });

          throwIfInterrupted();

          hbState.stopped = true;
          if (hbState.timer !== null) {
            clearTimeout(hbState.timer);
            hbState.timer = null;
          }
          if (hbState.inFlight !== null) {
            await hbState.inFlight.catch(() => undefined);
          }
          throwIfInterrupted();

          return {
            callId: req.callId,
            toolName: req.toolName,
            isError: runRes.exitCode !== 0 || runRes.timedOut,
            output: {
              exitCode: runRes.exitCode,
              stdout: runRes.stdout.slice(0, 8_000),
              stderr: runRes.stderr.slice(0, 8_000),
              timedOut: runRes.timedOut,
              durationMs: runRes.durationMs,
              producedAttachments,
            },
            durationMs: runRes.durationMs,
            costMicroUsd: nonNegativeMicroUsd(0n),
          };
        } finally {
          hbState.stopped = true;
          if (hbState.timer !== null) {
            clearTimeout(hbState.timer);
            hbState.timer = null;
          }
          signal?.removeEventListener('abort', onParentAbort);
          if (hbState.inFlight !== null) {
            await hbState.inFlight.catch(() => undefined);
          }
          this.#activeMediaRuns -= 1;
        }
      },
    };
  }

  async #selectQualifiedExecutor(
    cid: CompanyId,
    candidate: RawReadyStepCandidate,
    availableTools: readonly McpToolDescriptor[],
  ): Promise<ExecutorSelectionOutcome> {
    const isT0 = candidate.execution_tier === 'T0';
    const inputToolName =
      isPlainRecord(candidate.input_json) && typeof candidate.input_json['toolName'] === 'string'
        ? candidate.input_json['toolName'].trim()
        : '';
    const effectiveT0ToolName = isT0 ? candidate.step_capability_ref?.trim() || inputToolName : '';

    if (isT0) {
      const liveTool =
        effectiveT0ToolName.length > 0
          ? availableTools.find((t) => t.name === effectiveT0ToolName)
          : undefined;
      if (
        effectiveT0ToolName.length === 0 ||
        liveTool === undefined ||
        liveTool.riskTier !== 'T0' ||
        liveTool.idempotent !== true
      ) {
        return {
          qualified: false,
          blockedCode: 'MISSING_CAPABILITY',
          blockedNextAction:
            effectiveT0ToolName.length > 0
              ? `T0 确定性工具「${effectiveT0ToolName}」未注册或不符合只读幂等（T0 + idempotent）要求，请检查工具目录或调整步骤配置。`
              : 'T0 确定性步骤未指定有效的 capabilityRef 或 input.toolName，请补充只读工具名称。',
          selectionReason: `T0 capability "${effectiveT0ToolName || '(empty)'}" missing or not deterministic read-only`,
        };
      }
    }

    const reqCaps = extractStringArray(candidate.required_capabilities_json);
    const effectiveCap = isT0
      ? effectiveT0ToolName.length > 0
        ? effectiveT0ToolName
        : null
      : candidate.step_capability_ref?.trim() || null;
    if (
      effectiveCap !== null &&
      !isCanaryScopePathCapability(effectiveCap) &&
      !reqCaps.includes(effectiveCap)
    ) {
      reqCaps.push(effectiveCap);
    }
    const requiredRoleRef =
      candidate.required_role_ref !== null && candidate.required_role_ref.trim().length > 0
        ? candidate.required_role_ref.trim()
        : null;

    const workersRes = await this.#pool.query<EligibleWorkerCandidate>(
      `SELECT
         p.id AS principal_id,
         p.kind,
         p.name,
         p.org_id,
         amv.id AS manifest_version_id,
         amv.state AS manifest_state,
         amv.manifest_key,
         amv.allowed_operations_json,
         amv.pinned_dependencies_json,
         amv.compiled_spec_json,
         abv.role_ref,
         abv.mission_ref,
         abv.spec_json AS blueprint_spec_json,
         abv.home_org_id,
         COALESCE(
           ARRAY_AGG(DISTINCT g.permission) FILTER (WHERE g.permission IS NOT NULL),
           ARRAY[]::text[]
         ) AS permissions,
         (
           SELECT COUNT(*)::integer
           FROM opc.lease l
           WHERE l.company_id = p.company_id
             AND l.worker_principal_id = p.id
             AND l.active = true
             AND l.revoked = false
             AND l.released_at IS NULL
             AND l.expires_at > clock_timestamp()
         ) AS active_lease_count
       FROM opc.principal p
       LEFT JOIN opc.grant_record g
         ON g.company_id = p.company_id
        AND g.principal_id = p.id
        AND g.revoked_at IS NULL
        AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
       LEFT JOIN opc.agent_instance_binding aib
         ON aib.company_id = p.company_id
        AND aib.principal_id = p.id
        AND aib.revoked_at IS NULL
       LEFT JOIN opc.agent_manifest_version amv
         ON amv.company_id = aib.company_id
        AND amv.id = aib.manifest_version_id
       LEFT JOIN opc.agent_blueprint_version abv
         ON abv.company_id = amv.company_id
        AND abv.id = amv.blueprint_version_id
       WHERE p.company_id = $1
         AND p.active = true
         AND p.kind IN ('agent', 'service')
         AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
         AND COALESCE(p.claims_blocked, false) = false
         AND EXISTS (
           SELECT 1
           FROM opc.grant_record g_claim
           WHERE g_claim.company_id = p.company_id
             AND g_claim.principal_id = p.id
             AND g_claim.permission = 'step.claim'
             AND g_claim.revoked_at IS NULL
             AND (g_claim.expires_at IS NULL OR g_claim.expires_at > clock_timestamp())
         )
         AND (aib.id IS NULL OR amv.state IN ('ACTIVE', 'TRIAL'))
       GROUP BY
         p.company_id,
         p.id,
         p.kind,
         p.name,
         p.org_id,
         p.created_at,
         amv.id,
         amv.state,
         amv.manifest_key,
         amv.allowed_operations_json,
         amv.pinned_dependencies_json,
         amv.compiled_spec_json,
         abv.role_ref,
         abv.mission_ref,
         abv.spec_json,
         abv.home_org_id
       ORDER BY p.created_at ASC`,
      [cid],
    );

    const eligibleWorkers = workersRes.rows;
    if (eligibleWorkers.length === 0) {
      return {
        qualified: false,
        blockedCode: 'NO_QUALIFIED_EXECUTOR',
        blockedNextAction: '当前公司没有激活且具备 step.claim 权限的执行员工或服务主体，请先聘用或恢复员工。',
        selectionReason: 'No active agent or service principal holds step.claim grant',
      };
    }

    const toolByName = new Map(availableTools.map((tool) => [tool.name, tool]));

    const evaluateWorkerFit = (
      worker: EligibleWorkerCandidate,
    ): { readonly matches: boolean; readonly mismatchReason: string } => {
      const grantedPerms = new Set(worker.permissions);
      const requiredKernelPerms = isT0
        ? (['step.claim', 'step.result.submit', 'view.query'] as const)
        : (['step.claim', 'step.result.submit', 'view.query', 'org.request.route'] as const);
      const missingKernelPerms = requiredKernelPerms.filter((perm) => !grantedPerms.has(perm));
      if (missingKernelPerms.length > 0) {
        return {
          matches: false,
          mismatchReason: `missing required kernel execution permission(s): ${missingKernelPerms.join(', ')}`,
        };
      }

      if (requiredRoleRef !== null) {
        if (worker.manifest_version_id === null || worker.role_ref?.trim() !== requiredRoleRef) {
          return {
            matches: false,
            mismatchReason: `requires role "${requiredRoleRef}" (worker role: "${worker.role_ref ?? 'none'}")`,
          };
        }
      }

      if (reqCaps.length > 0) {
        const workerManifestGuard = buildWorkerManifestToolGuard(worker);
        if (workerManifestGuard !== null) {
          for (const cap of reqCaps) {
            if (!isToolPermittedByWorkerManifest(cap, workerManifestGuard)) {
              return {
                matches: false,
                mismatchReason: `HR manifest "${workerManifestGuard.manifestKey}" does not permit capability "${cap}"`,
              };
            }
          }
        } else {
          for (const cap of reqCaps) {
            const liveTool = toolByName.get(cap);
            const isBuiltinMcpTool =
              liveTool !== undefined &&
              ((liveTool.riskTier === 'T0' && liveTool.idempotent) ||
                cap === MEDIA_PROCESS_FILES_TOOL_NAME);
            if (!grantedPerms.has(cap) && !isBuiltinMcpTool) {
              return {
                matches: false,
                mismatchReason: `non-manifest worker "${worker.name}" lacks capability "${cap}"`,
              };
            }
          }
        }
      }

      return { matches: true, mismatchReason: '' };
    };

    const buildRoleContextBlock = (worker: EligibleWorkerCandidate): string | null => {
      if (worker.manifest_version_id === null) {
        return null;
      }
      const allowedOps = extractStringArray(worker.allowed_operations_json);
      const specRec = isPlainRecord(worker.blueprint_spec_json)
        ? worker.blueprint_spec_json
        : isPlainRecord(worker.compiled_spec_json)
          ? worker.compiled_spec_json
          : null;
      const gapRationale =
        specRec !== null && typeof specRec['gapRationale'] === 'string'
          ? specRec['gapRationale'].trim()
          : '';
      const lines = [
        '[EXECUTOR_ROLE_AND_BOUNDARIES]',
        `principalId=${worker.principal_id} | name=${worker.name}`,
        `roleRef=${worker.role_ref ?? 'unspecified'} | missionRef=${worker.mission_ref ?? 'unspecified'}`,
        `manifestKey=${worker.manifest_key ?? worker.manifest_version_id} | manifestState=${worker.manifest_state ?? 'ACTIVE'}`,
        `allowedOperations=${allowedOps.length > 0 ? allowedOps.join(', ') : '(unspecified)'}`,
      ];
      if (gapRationale.length > 0) {
        lines.push(`responsibilitiesSummary=${gapRationale.slice(0, 400)}`);
      }
      lines.push(
        'Note: Role boundaries are advisory context only; all actual permissions remain enforced by the OPC OS kernel.',
      );
      return lines.join('\n');
    };

    const rankQualifiedWorkers = (
      qualifiedList: readonly EligibleWorkerCandidate[],
    ): EligibleWorkerCandidate[] => {
      const indexMap = new Map(eligibleWorkers.map((w, idx) => [w.principal_id, idx]));
      const tierScore = (w: EligibleWorkerCandidate): number => {
        if (isT0) {
          if (w.kind === 'service') {
            return 0;
          }
          if (w.manifest_version_id !== null) {
            return w.manifest_state === 'ACTIVE' ? 1 : 2;
          }
          return 3;
        }
        if (w.kind === 'agent' && w.manifest_version_id !== null) {
          return w.manifest_state === 'ACTIVE' ? 0 : 1;
        }
        if (w.kind === 'agent') {
          return 2;
        }
        return 3;
      };
      const orgMismatchScore = (w: EligibleWorkerCandidate): number => {
        if (candidate.task_org_id === null) {
          return 0;
        }
        return w.org_id === candidate.task_org_id || w.home_org_id === candidate.task_org_id ? 0 : 1;
      };

      return [...qualifiedList].sort((a, b) => {
        const tDiff = tierScore(a) - tierScore(b);
        if (tDiff !== 0) {
          return tDiff;
        }
        const oDiff = orgMismatchScore(a) - orgMismatchScore(b);
        if (oDiff !== 0) {
          return oDiff;
        }
        const leaseDiff = a.active_lease_count - b.active_lease_count;
        if (leaseDiff !== 0) {
          return leaseDiff;
        }
        return (indexMap.get(a.principal_id) ?? 0) - (indexMap.get(b.principal_id) ?? 0);
      });
    };

    // Rule A: Explicit assigned_principal_id
    if (candidate.assigned_principal_id !== null) {
      const assigned = eligibleWorkers.find((w) => w.principal_id === candidate.assigned_principal_id);
      if (assigned !== undefined) {
        const fit = evaluateWorkerFit(assigned);
        if (fit.matches) {
          const roleNote = assigned.role_ref !== null ? `，角色档案：${assigned.role_ref}` : '';
          return {
            qualified: true,
            worker: assigned,
            selectionReason: `按显式指派命中合格执行主体「${assigned.name}」(${assigned.kind}${roleNote})`,
            roleContextBlock: buildRoleContextBlock(assigned),
          };
        }
        if (candidate.fallback_policy !== 'REASSIGN_QUALIFIED') {
          return {
            qualified: false,
            blockedCode: 'ASSIGNED_EXECUTOR_UNAVAILABLE',
            blockedNextAction:
              '指定的执行主体当前不满足所需角色或能力清单要求（fallback_policy=BLOCK），请更换指派对象、补充授权或改为 REASSIGN_QUALIFIED。',
            selectionReason: `Assigned principal ${candidate.assigned_principal_id} disqualified: ${fit.mismatchReason}`,
          };
        }
      } else if (candidate.fallback_policy !== 'REASSIGN_QUALIFIED') {
        return {
          qualified: false,
          blockedCode: 'ASSIGNED_EXECUTOR_UNAVAILABLE',
          blockedNextAction:
            '指定的执行主体当前不可用（已停用、被冻结、已退休或缺少 step.claim 权限），请恢复该执行主体或修改任务分配策略。',
          selectionReason: `Assigned principal ${candidate.assigned_principal_id} unavailable or inactive`,
        };
      }

      // fallback_policy === 'REASSIGN_QUALIFIED'
      const alternatives = rankQualifiedWorkers(
        eligibleWorkers.filter(
          (w) => w.principal_id !== candidate.assigned_principal_id && evaluateWorkerFit(w).matches,
        ),
      );
      const substitute = alternatives[0];
      if (substitute === undefined) {
        return {
          qualified: false,
          blockedCode: 'NO_QUALIFIED_EXECUTOR',
          blockedNextAction: `原指派主体（${candidate.assigned_principal_id}）不可用且当前没有满足要求的其他合格执行主体，请先聘用或激活匹配角色的员工。`,
          selectionReason: `Assigned principal ${candidate.assigned_principal_id} unavailable and no qualified substitute found`,
        };
      }
      return {
        qualified: true,
        worker: substitute,
        selectionReason: `原指派主体（${candidate.assigned_principal_id}）不可用或不匹配，已按 fallback_policy=REASSIGN_QUALIFIED 改派为合格主体「${substitute.name}」${substitute.role_ref !== null ? `（角色 ${substitute.role_ref}）` : ''}`,
        roleContextBlock: buildRoleContextBlock(substitute),
      };
    }

    // Rule B: Role & capability matching
    const qualified = rankQualifiedWorkers(
      eligibleWorkers.filter((w) => evaluateWorkerFit(w).matches),
    );
    const chosen = qualified[0];
    if (chosen === undefined) {
      const reqSummaryParts: string[] = [];
      if (requiredRoleRef !== null) {
        reqSummaryParts.push(`角色=${requiredRoleRef}`);
      }
      if (reqCaps.length > 0) {
        reqSummaryParts.push(`能力=[${reqCaps.join(', ')}]`);
      }
      const reqSummary = reqSummaryParts.join('，') || '无特殊限制';
      return {
        qualified: false,
        blockedCode: 'NO_QUALIFIED_EXECUTOR',
        blockedNextAction: `没有满足当前步骤要求（${reqSummary}）的激活执行员工或服务主体，请通过 HR 聘用匹配员工或调整步骤能力/角色要求。`,
        selectionReason: `No eligible worker satisfied requirements (${reqSummary})`,
      };
    }

    const matchDetails: string[] = [];
    if (chosen.manifest_version_id !== null && chosen.role_ref !== null) {
      matchDetails.push(`HR清单角色=${chosen.role_ref}`);
    } else {
      matchDetails.push(`主体类型=${chosen.kind}`);
    }
    if (reqCaps.length > 0) {
      matchDetails.push(`能力校验通过(${reqCaps.join(',')})`);
    }
    if (
      candidate.task_org_id !== null &&
      (chosen.org_id === candidate.task_org_id || chosen.home_org_id === candidate.task_org_id)
    ) {
      matchDetails.push('部门归属一致');
    }
    matchDetails.push(`当前租约负载=${chosen.active_lease_count}`);

    return {
      qualified: true,
      worker: chosen,
      selectionReason: `选中「${chosen.name}」（${matchDetails.join('，')}）`,
      roleContextBlock: buildRoleContextBlock(chosen),
    };
  }

  async #loadActiveSkillsForStep(
    cid: CompanyId,
    candidate: RawReadyStepCandidate,
    selectedWorker: EligibleWorkerCandidate,
  ): Promise<readonly LoadedActiveSkill[]> {
    try {
      if (!(await this.#checkCapabilityRegistryTables())) {
        return [];
      }
      const skillRes = await this.#pool.query<{
        readonly capability_id: string;
        readonly slug: string;
        readonly description: string;
        readonly version_id: string;
        readonly version: string | number;
        readonly content_hash: string;
        readonly artifact_ref: string | null;
        readonly spec_json: unknown;
        readonly scope_ceiling_json: unknown;
      }>(
        `SELECT
           ci.id AS capability_id,
           ci.slug,
           ci.description,
           cv.id AS version_id,
           cv.version,
           cv.content_hash,
           cv.artifact_ref,
           cv.spec_json,
           cv.scope_ceiling_json
         FROM opc.capability_head ch
         JOIN opc.capability_identity ci
           ON ci.company_id = ch.company_id
          AND ci.id = ch.capability_id
         JOIN opc.capability_version cv
           ON cv.company_id = ch.company_id
          AND cv.capability_id = ch.capability_id
          AND cv.id = ch.active_version_id
         WHERE ch.company_id = $1
           AND ch.enabled = true
           AND ch.quarantined = false
           AND ci.kind = 'Skill'
           AND cv.kind = 'Skill'
           AND cv.status = 'ACTIVE'
         ORDER BY ch.updated_at DESC, ci.slug ASC
         LIMIT 32`,
        [cid],
      );

      if (skillRes.rows.length === 0) {
        return [];
      }

      const pinnedDeps = extractPinnedDependencyIds(selectedWorker.pinned_dependencies_json);
      const allowedOps = extractStringArray(selectedWorker.allowed_operations_json).filter(
        (op) => op !== '*',
      );
      const stepReqCaps = new Set(extractStringArray(candidate.required_capabilities_json));
      const stepCapRef = candidate.step_capability_ref?.trim() ?? '';
      const stepRoleRef = candidate.required_role_ref?.trim() ?? '';
      const workerRoleRef = selectedWorker.role_ref?.trim() ?? '';
      const taskScope = candidate.task_business_scope?.trim() ?? '';

      const matchesOpPattern = (slug: string): boolean =>
        allowedOps.some(
          (op) => op === slug || (op.endsWith('.*') && slug.startsWith(op.slice(0, -1))),
        );

      const stepEffectiveScopes: string[] = [];
      if (taskScope.length > 0) {
        stepEffectiveScopes.push(taskScope);
      }
      if (stepCapRef.length > 0) {
        stepEffectiveScopes.push(stepCapRef);
      }
      if (stepRoleRef.length > 0) {
        stepEffectiveScopes.push(stepRoleRef);
      }
      for (const cap of stepReqCaps) {
        if (!stepEffectiveScopes.includes(cap)) {
          stepEffectiveScopes.push(cap);
        }
      }

      // F-007: Enforce tri-state scope_ceiling_json.allowedScopes BEFORE both explicit match AND general fallback.
      // - absent/undefined allowedScopes: unrestricted by this ceiling
      // - empty array []: DENY ALL (never eligible for explicit match or fallback)
      // - non-empty array: step effective scope must satisfy one of allowedScopes (exact, '*', or 'foo.*' prefix wildcard)
      const eligibleRows = skillRes.rows.filter((row) => {
        if (!isPlainRecord(row.scope_ceiling_json)) {
          return true;
        }
        if (
          !Object.hasOwn(row.scope_ceiling_json, 'allowedScopes') ||
          row.scope_ceiling_json['allowedScopes'] === undefined
        ) {
          return true;
        }
        const rawAllowedScopes = row.scope_ceiling_json['allowedScopes'];
        if (!Array.isArray(rawAllowedScopes)) {
          return false;
        }
        const allowedScopes = extractStringArray(rawAllowedScopes);
        if (allowedScopes.length === 0) {
          return false;
        }
        if (allowedScopes.includes('*')) {
          return true;
        }
        if (stepEffectiveScopes.length === 0) {
          return false;
        }
        return stepEffectiveScopes.some((scope) =>
          allowedScopes.some((pattern) => scopeMatchesAllowedPattern(scope, pattern)),
        );
      });

      const explicitMatches: typeof eligibleRows = [];
      for (const row of eligibleRows) {
        const spec = isPlainRecord(row.spec_json) ? row.spec_json : {};
        const specRoles = extractStringArray(spec['roles']);
        const specScopes = extractStringArray(spec['scopes']);
        const specTags = extractStringArray(spec['tags']);

        const isExplicit =
          pinnedDeps.has(row.slug) ||
          pinnedDeps.has(row.capability_id) ||
          pinnedDeps.has(row.version_id) ||
          matchesOpPattern(row.slug) ||
          stepReqCaps.has(row.slug) ||
          stepReqCaps.has(row.capability_id) ||
          (stepCapRef.length > 0 &&
            (stepCapRef === row.slug || stepCapRef === row.capability_id)) ||
          (stepRoleRef.length > 0 &&
            (row.slug === stepRoleRef ||
              specRoles.includes(stepRoleRef) ||
              specTags.includes(stepRoleRef))) ||
          (workerRoleRef.length > 0 && specRoles.includes(workerRoleRef)) ||
          (taskScope.length > 0 &&
            (row.slug === taskScope ||
              specScopes.includes(taskScope) ||
              specTags.includes(taskScope)));

        if (isExplicit) {
          explicitMatches.push(row);
        }
      }

      const selectedRows = (explicitMatches.length > 0 ? explicitMatches : eligibleRows).slice(
        0,
        MAX_ACTIVE_SKILLS,
      );

      const loaded: LoadedActiveSkill[] = [];
      let totalChars = 0;

      for (const row of selectedRows) {
        const spec = isPlainRecord(row.spec_json) ? row.spec_json : {};
        let rawText = '';

        if (
          row.artifact_ref !== null &&
          row.artifact_ref.trim().length > 0 &&
          this.#artifactStore !== undefined
        ) {
          const ref = row.artifact_ref.trim();
          const expectedHash =
            typeof spec['artifactSha256'] === 'string' &&
            SHA256_HEX_REGEX.test(spec['artifactSha256'].trim())
              ? spec['artifactSha256'].trim()
              : row.content_hash;
          if (ref.startsWith(`${cid}/`)) {
            try {
              const bytes = await this.#artifactStore.readVerified(ref, expectedHash);
              const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes).trim();
              if (decoded.length > 0) {
                rawText = decoded;
              }
            } catch {
              // Fall back cleanly to spec_json fields below
            }
          }
        }

        if (rawText.length === 0) {
          for (const field of ['instructions', 'prompt', 'playbook', 'content', 'summary', 'description']) {
            const val = spec[field];
            if (typeof val === 'string' && val.trim().length > 0) {
              rawText = val.trim();
              break;
            }
          }
        }
        if (rawText.length === 0) {
          const stepLines = extractStringArray(spec['steps']);
          const ruleLines = extractStringArray(spec['rules']);
          const combined = [...stepLines, ...ruleLines];
          if (combined.length > 0) {
            rawText = combined.join('\n');
          } else if (row.description.trim().length > 0) {
            rawText = row.description.trim();
          }
        }
        if (rawText.length === 0) {
          continue;
        }

        const remainingBudget = MAX_ACTIVE_SKILLS_TOTAL_CHARS - totalChars;
        if (remainingBudget <= 0) {
          break;
        }
        const perSkillCap = Math.min(MAX_ACTIVE_SKILL_CHARS, remainingBudget);
        const boundedInstructions =
          rawText.length > perSkillCap
            ? `${rawText.slice(0, Math.max(1, perSkillCap - 1))}…`
            : rawText;

        loaded.push({
          capabilityId: row.capability_id,
          slug: row.slug,
          version: parseSafeIntColumn(row.version, 'capability_version.version'),
          instructions: boundedInstructions,
        });
        totalChars += boundedInstructions.length;
      }

      return loaded;
    } catch {
      return [];
    }
  }

  async #resolveT0CognitiveVerificationTier(
    cid: CompanyId,
    candidate: RawReadyStepCandidate,
    selectedWorker: EligibleWorkerCandidate,
    remainingBudgetMicroUsd: MicroUsd,
  ): Promise<{ readonly profileId: string; readonly verificationTier: string } | null> {
    try {
      if (!(await this.#checkCognitiveStrategyTable())) {
        return null;
      }
      const domainRes = await this.#pool.query<{ readonly domain: string }>(
        `SELECT DISTINCT domain
         FROM opc.cognitive_strategy_profile
         WHERE company_id = $1
           AND status = 'ACTIVE'
           AND tier = 'T0'
         ORDER BY domain ASC
         LIMIT 8`,
        [cid],
      );
      if (domainRes.rows.length === 0) {
        return null;
      }
      const requestedScope = candidate.task_business_scope?.trim() ?? '';
      const targetDomain =
        domainRes.rows.find((r) => r.domain === requestedScope)?.domain ??
        domainRes.rows.find((r) => r.domain === 'general' || r.domain === 'default')?.domain ??
        domainRes.rows[0]!.domain;

      const workerPrincipalId = toPrincipalId(selectedWorker.principal_id);
      const workerCanSelect =
        selectedWorker.permissions.includes('strategy.select') ||
        selectedWorker.permissions.includes('capability.use') ||
        selectedWorker.permissions.includes('capability.publish');
      let strategyActorId: PrincipalId | null = workerCanSelect ? workerPrincipalId : null;
      if (strategyActorId === null) {
        const actorRes = await this.#pool.query<{ readonly id: string }>(
          `SELECT p.id
           FROM opc.principal p
           JOIN opc.grant_record g
             ON g.company_id = p.company_id
            AND g.principal_id = p.id
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
           WHERE p.company_id = $1
             AND p.active = true
             AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
             AND g.permission IN ('strategy.select', 'capability.use', 'capability.publish')
           ORDER BY CASE p.kind WHEN 'service' THEN 0 WHEN 'human' THEN 1 ELSE 2 END, p.created_at ASC
           LIMIT 1`,
          [cid],
        );
        strategyActorId =
          actorRes.rows[0] !== undefined ? toPrincipalId(actorRes.rows[0].id) : null;
      }
      if (strategyActorId === null) {
        return null;
      }

      const decisionRes = await selectOptimalCognitiveStrategy(this.#bus, {
        companyId: cid,
        actorPrincipalId: strategyActorId,
        domain: targetDomain,
        requirements: {
          requiredResidency: this.#allowedDataRegions[0] ?? 'local',
          requiredModalities: ['text'],
          requiresStructuredOutput: true,
          requiresTools: true,
          requiresReasoningEffort: false,
          deterministicCapable: true,
          qualityFloorBps: 7_000,
          deadlineMs: 120_000,
          maxBudgetMicroUsd: BigInt(remainingBudgetMicroUsd),
        },
        includeCandidates: false,
      });
      const selected = decisionRes.result.selected;
      if (selected === null || selected.tier !== 'T0') {
        return null;
      }
      const stratRowRes = await this.#pool.query<{ readonly verification_tier: string }>(
        `SELECT verification_tier
         FROM opc.cognitive_strategy_profile
         WHERE company_id = $1 AND id = $2
         LIMIT 1`,
        [cid, selected.profileId],
      );
      const verificationTier = stratRowRes.rows[0]?.verification_tier?.trim() ?? '';
      if (verificationTier.length === 0) {
        return null;
      }
      return { profileId: selected.profileId, verificationTier };
    } catch {
      return null;
    }
  }

  async #buildAuthorizedMemoryAndRagContext(opts: {
    readonly companyId: CompanyId;
    readonly candidate: RawReadyStepCandidate;
    readonly selectedWorker: EligibleWorkerCandidate;
    readonly availableTools: readonly McpToolDescriptor[];
    readonly remainingBudgetMicroUsd: MicroUsd;
    readonly profiles: readonly ExecutionProfileCandidate[];
    readonly requiredStepTier: ExecutionTier;
    readonly requiredProfileCapabilities: readonly string[];
    readonly requiresToolsForStep: boolean;
    readonly modelGateway?: ModelGatewayPort | undefined;
    readonly retryFeedbackText?: string | null;
    readonly upstreamHandoffText?: string | null;
  }): Promise<{
    readonly memoryBlock: string | null;
    readonly experiencesBlock: string | null;
    readonly memorySources: readonly StepSourceEntry[];
    readonly strategyMeta: Record<string, unknown>;
    readonly effectiveProfiles: readonly ExecutionProfileCandidate[];
    readonly appliedCognitiveConfig: AppliedCognitiveStrategyConfig | null;
    readonly reasoningEffortToPass: string | undefined;
    readonly reasoningEffortForwarded: string | null;
  }> {
    const primaryQueryText =
      [
        opts.candidate.task_title,
        opts.candidate.task_goal,
        opts.candidate.step_title,
        opts.candidate.step_key,
      ]
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .join(' ') || 'company task execution context';
    const rerankReferenceText = [
      opts.candidate.step_title,
      opts.candidate.task_goal,
      opts.candidate.task_title,
    ]
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .join(' ');
    const rerankQueryTokens = extractLexicalTokens(rerankReferenceText);

    const workerPrincipalId = toPrincipalId(opts.selectedWorker.principal_id);
    const requesterPrincipalId = toPrincipalId(opts.candidate.created_by_principal_id);
    const workerHasViewQuery = opts.selectedWorker.permissions.includes('view.query');

    const strategyMeta: Record<string, unknown> = {};
    const memorySources: StepSourceEntry[] = [];
    let memoryBlock: string | null = null;
    let experiencesBlock: string | null = null;

    // 1. Cognitive Strategy Selection FIRST (so selected rag_config_json, reasoning_effort & verification_tier apply to RAG + execution)
    const trySelectStatic = (
      cands: readonly ExecutionProfileCandidate[],
    ): ExecutionProfileSelection | null => {
      if (cands.length === 0) {
        return null;
      }
      try {
        return selectStaticExecutionProfile({
          requiredTier: opts.requiredStepTier,
          candidates: cands,
          allowedDataRegions: this.#allowedDataRegions,
          ...(opts.requiredProfileCapabilities.length > 0
            ? { requiredCapabilities: opts.requiredProfileCapabilities }
            : {}),
          dataSensitivity: 'internal',
          minQualityScore: 70,
          remainingBudgetMicroUsd: opts.remainingBudgetMicroUsd,
        });
      } catch {
        return null;
      }
    };

    let effectiveProfiles: readonly ExecutionProfileCandidate[] = opts.profiles;
    let cognitiveApplied = false;
    let fallbackReason: string | null = null;
    let selectedCognitiveProfileId: string | null = null;
    let executedSelection: ExecutionProfileSelection | null = null;
    let appliedCognitiveConfig: AppliedCognitiveStrategyConfig | null = null;
    let reasoningEffortToPass: string | undefined = undefined;
    let reasoningEffortForwarded: string | null = null;

    let hasCognitiveTable = false;
    let cognitiveTableProbeFailed = false;
    try {
      hasCognitiveTable = await this.#checkCognitiveStrategyTable();
    } catch {
      cognitiveTableProbeFailed = true;
    }
    if (!hasCognitiveTable) {
      fallbackReason = cognitiveTableProbeFailed ? 'table_probe_failed' : 'table_unavailable';
      strategyMeta['cognitiveStrategy'] = {
        status: 'NOT_CONFIGURED_STATIC_PROFILE_ROUTER',
        reason: fallbackReason,
        cognitiveApplied: false,
        fallbackReason,
      };
    } else {
      const domainRes = await this.#pool.query<{ readonly domain: string }>(
        `SELECT DISTINCT domain
         FROM opc.cognitive_strategy_profile
         WHERE company_id = $1
           AND status = 'ACTIVE'
         ORDER BY domain ASC
         LIMIT 8`,
        [opts.companyId],
      );
      if (domainRes.rows.length === 0) {
        fallbackReason = 'no_active_tenant_strategy_profiles';
        strategyMeta['cognitiveStrategy'] = {
          status: 'NOT_CONFIGURED_STATIC_PROFILE_ROUTER',
          reason: fallbackReason,
          cognitiveApplied: false,
          fallbackReason,
        };
      } else {
        const requestedScope = opts.candidate.task_business_scope?.trim() ?? '';
        const targetDomain =
          domainRes.rows.find((r) => r.domain === requestedScope)?.domain ??
          domainRes.rows.find((r) => r.domain === 'general' || r.domain === 'default')?.domain ??
          domainRes.rows[0]!.domain;

        const workerCanSelect =
          opts.selectedWorker.permissions.includes('strategy.select') ||
          opts.selectedWorker.permissions.includes('capability.use') ||
          opts.selectedWorker.permissions.includes('capability.publish');

        let strategyActorId: PrincipalId | null = workerCanSelect ? workerPrincipalId : null;
        if (strategyActorId === null) {
          const actorRes = await this.#pool.query<{ readonly id: string }>(
            `SELECT p.id
             FROM opc.principal p
             JOIN opc.grant_record g
               ON g.company_id = p.company_id
              AND g.principal_id = p.id
              AND g.revoked_at IS NULL
              AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
             WHERE p.company_id = $1
               AND p.active = true
               AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
               AND g.permission IN ('strategy.select', 'capability.use', 'capability.publish')
             ORDER BY CASE p.kind WHEN 'service' THEN 0 WHEN 'human' THEN 1 ELSE 2 END, p.created_at ASC
             LIMIT 1`,
            [opts.companyId],
          );
          strategyActorId =
            actorRes.rows[0] !== undefined ? toPrincipalId(actorRes.rows[0].id) : null;
        }

        if (strategyActorId === null) {
          fallbackReason = 'missing_strategy_select_grant';
          strategyMeta['cognitiveStrategy'] = {
            status: 'NOT_CONFIGURED_STATIC_PROFILE_ROUTER',
            reason: fallbackReason,
            cognitiveApplied: false,
            fallbackReason,
          };
        } else {
          try {
            const decisionRes = await selectOptimalCognitiveStrategy(this.#bus, {
              companyId: opts.companyId,
              actorPrincipalId: strategyActorId,
              domain: targetDomain,
              requirements: {
                requiredResidency: this.#allowedDataRegions[0] ?? 'local',
                requiredModalities: ['text'],
                requiresStructuredOutput: true,
                requiresTools: opts.requiresToolsForStep,
                requiresReasoningEffort:
                  opts.candidate.execution_tier === 'T3' ||
                  opts.candidate.execution_tier === 'T4' ||
                  opts.candidate.execution_tier === 'T5',
                deterministicCapable: false,
                qualityFloorBps: 7_000,
                deadlineMs: 120_000,
                maxBudgetMicroUsd: BigInt(opts.remainingBudgetMicroUsd),
              },
              includeCandidates: false,
            });
            const dec = decisionRes.result;
            if (dec.selected === null) {
              fallbackReason = 'cognitive_no_feasible_profile';
            } else {
              selectedCognitiveProfileId = dec.selected.profileId;
              let modelRef: string | null = null;
              let stratRow: {
                readonly model_ref: string | null;
                readonly rag_config_json: unknown;
                readonly capabilities_json: unknown;
                readonly reasoning_effort: string;
                readonly verification_tier: string;
              } | null = null;
              const stratRowRes = await this.#pool
                .query<{
                  readonly model_ref: string | null;
                  readonly rag_config_json: unknown;
                  readonly capabilities_json: unknown;
                  readonly reasoning_effort: string;
                  readonly verification_tier: string;
                }>(
                  `SELECT
                     model_ref,
                     rag_config_json,
                     capabilities_json,
                     reasoning_effort,
                     verification_tier
                   FROM opc.cognitive_strategy_profile
                   WHERE company_id = $1 AND id = $2
                   LIMIT 1`,
                  [opts.companyId, dec.selected.profileId],
                )
                .catch(() => null);
              if (stratRowRes !== null && stratRowRes.rows[0] !== undefined) {
                stratRow = stratRowRes.rows[0];
                if (stratRow.model_ref !== null && stratRow.model_ref.trim().length > 0) {
                  modelRef = stratRow.model_ref.trim();
                }
              }

              const idMatches = opts.profiles.filter(
                (p) =>
                  p.profileId === dec.selected!.profileId &&
                  p.supportedTiers.includes(dec.selected!.tier) &&
                  (modelRef === null || p.modelId === modelRef),
              );
              const modelRefMatches =
                modelRef !== null
                  ? opts.profiles.filter(
                      (p) =>
                        p.modelId === modelRef && p.supportedTiers.includes(dec.selected!.tier),
                    )
                  : [];

              const hasExactCatalogCandidate =
                idMatches.length > 0 || modelRefMatches.length > 0;
              const matchedSelection =
                trySelectStatic(idMatches) ?? trySelectStatic(modelRefMatches);

              if (matchedSelection !== null) {
                cognitiveApplied = true;
                executedSelection = matchedSelection;
                effectiveProfiles = [matchedSelection.profile];
                if (stratRow !== null) {
                  const ragConfig = isPlainRecord(stratRow.rag_config_json)
                    ? stratRow.rag_config_json
                    : {};
                  const capabilities = isPlainRecord(stratRow.capabilities_json)
                    ? stratRow.capabilities_json
                    : {};
                  appliedCognitiveConfig = {
                    profileId: dec.selected.profileId,
                    ragConfig,
                    reasoningEffort: stratRow.reasoning_effort,
                    verificationTier: stratRow.verification_tier,
                    capabilities,
                    ragConfigApplied: parseAppliedCognitiveRagConfig(ragConfig),
                  };

                  const trimmedEffort = stratRow.reasoning_effort.trim();
                  const strategyAllowsEffort =
                    capabilities['supportsReasoningEffort'] === true &&
                    trimmedEffort.length > 0 &&
                    trimmedEffort.toLowerCase() !== 'none';
                  if (strategyAllowsEffort) {
                    const effectiveGateway = opts.modelGateway ?? this.#modelGateway;
                    const selectedModelId = matchedSelection.profile.modelId;
                    const liveDescriptors =
                      effectiveGateway !== undefined
                        ? (effectiveGateway.listModels?.() ?? [effectiveGateway.describe()])
                        : [];
                    const described = effectiveGateway?.describe();
                    const liveCaps =
                      selectedModelId !== null
                        ? (liveDescriptors.find((d) => d.modelId === selectedModelId) ??
                          (described?.modelId === selectedModelId ? described : undefined))
                        : described;
                    if (liveCaps?.supportsReasoningEffort === true) {
                      reasoningEffortToPass = trimmedEffort;
                      reasoningEffortForwarded = trimmedEffort;
                    }
                  }
                }
              } else {
                cognitiveApplied = false;
                fallbackReason = hasExactCatalogCandidate
                  ? 'cognitive_profile_incompatible_with_live_constraints'
                  : 'cognitive_model_not_in_live_catalog_tier_fallback';
              }
            }

            strategyMeta['cognitiveStrategy'] = {
              status: dec.status,
              domain: targetDomain,
              selected:
                dec.selected !== null
                  ? {
                      profileId: dec.selected.profileId,
                      tier: dec.selected.tier,
                      expectedTotalCostMicroUsd: dec.selected.expectedTotalCostMicroUsd.toString(),
                      qualityLowerBoundBps: dec.selected.qualityLowerBoundBps,
                      tailLatencyMs: dec.selected.tailLatencyMs,
                    }
                  : null,
              rejectionCount: dec.rejections.length,
              cognitiveApplied,
              ...(appliedCognitiveConfig !== null
                ? {
                    profileId: appliedCognitiveConfig.profileId,
                    reasoningEffort: appliedCognitiveConfig.reasoningEffort,
                    reasoningEffortForwarded,
                    verificationTier: appliedCognitiveConfig.verificationTier,
                    ragConfigApplied: appliedCognitiveConfig.ragConfigApplied,
                    capabilities: appliedCognitiveConfig.capabilities,
                  }
                : {}),
              ...(fallbackReason !== null ? { fallbackReason } : {}),
            };
          } catch (err: unknown) {
            fallbackReason = err instanceof OpcError ? err.code : 'STRATEGY_SELECT_FAILED';
            strategyMeta['cognitiveStrategy'] = {
              status: 'NOT_CONFIGURED_STATIC_PROFILE_ROUTER',
              reason: fallbackReason,
              cognitiveApplied: false,
              fallbackReason,
            };
          }
        }
      }
    }

    if (!cognitiveApplied) {
      effectiveProfiles = opts.profiles;
      executedSelection = trySelectStatic(opts.profiles);
    }

    strategyMeta['cognitiveApplied'] = cognitiveApplied;
    if (!cognitiveApplied && fallbackReason !== null) {
      strategyMeta['fallbackReason'] = fallbackReason;
    }
    if (executedSelection !== null) {
      strategyMeta['executedProfileId'] = executedSelection.profile.profileId;
      strategyMeta['executedModelId'] = executedSelection.profile.modelId;
      strategyMeta['staticProfileRouter'] = {
        profileId: executedSelection.profile.profileId,
        tier: executedSelection.tier,
        modelId: executedSelection.profile.modelId,
        providerId: executedSelection.profile.providerId ?? null,
        selectedDataRegion: executedSelection.selectedDataRegion,
        expectedTotalCostMicroUsd: executedSelection.expectedTotalCostMicroUsd.toString(),
      };
      if (isPlainRecord(strategyMeta['cognitiveStrategy'])) {
        strategyMeta['cognitiveStrategy'] = {
          ...strategyMeta['cognitiveStrategy'],
          executedProfileId: executedSelection.profile.profileId,
          executedModelId: executedSelection.profile.modelId,
        };
      }
      strategyMeta['strategySummary'] =
        cognitiveApplied && selectedCognitiveProfileId !== null
          ? `cognitive:${selectedCognitiveProfileId} -> ${executedSelection.profile.profileId} (${executedSelection.tier})`
          : `static:${executedSelection.profile.profileId} (${executedSelection.tier})`;
    }

    const activeRagConfig: AppliedCognitiveRagConfig = appliedCognitiveConfig?.ragConfigApplied ?? {
      rrfK: null,
      maxRetrievalRounds: 1,
      effectiveRetrievalRounds: 1,
      useReranker: false,
      contextTokenBudget: null,
      combinedTokenBudget: DEFAULT_COGNITIVE_RAG_TOKEN_BUDGET,
      maxMemoryHits: MAX_AUTHORIZED_MEMORIES,
      maxExperienceHits: MAX_EXECUTION_EXPERIENCES,
    };

    // 2. Enterprise Memory & Execution RAG (strict intersection: requester AND worker, controlled by canonical CognitiveStrategyRagConfig)
    if (activeRagConfig.maxRetrievalRounds === 0) {
      strategyMeta['enterpriseMemory'] = {
        status: 'SKIPPED_ZERO_RETRIEVAL_ROUNDS',
        skippedZeroRetrievalRounds: true,
        retrievedCount: 0,
        retrievalRoundsExecuted: 0,
        queriesExecuted: 0,
        reranked: false,
        rrfK: activeRagConfig.rrfK,
        combinedTokenBudget: activeRagConfig.combinedTokenBudget,
        usedTokens: 0,
        usedChars: 0,
      };
      strategyMeta['executionRag'] = {
        status: 'SKIPPED_ZERO_RETRIEVAL_ROUNDS',
        skippedZeroRetrievalRounds: true,
        retrievedCount: 0,
        retrievalRoundsExecuted: 0,
        queriesExecuted: 0,
        reranked: false,
        rrfK: activeRagConfig.rrfK,
        combinedTokenBudget: activeRagConfig.combinedTokenBudget,
        usedTokens: 0,
        usedChars: 0,
      };
      strategyMeta['ragContextBudget'] = {
        contextTokenBudget: activeRagConfig.contextTokenBudget,
        combinedTokenBudget: activeRagConfig.combinedTokenBudget,
        memoryTokensUsed: 0,
        experienceTokensUsed: 0,
        totalRagTokensUsed: 0,
        memoryChars: 0,
        experienceChars: 0,
        combinedChars: 0,
      };
      strategyMeta['ragStatus'] = 'SKIPPED_ZERO_RETRIEVAL_ROUNDS';
      if (isPlainRecord(strategyMeta['cognitiveStrategy'])) {
        strategyMeta['cognitiveStrategy'] = {
          ...strategyMeta['cognitiveStrategy'],
          skippedZeroRetrievalRounds: true,
          combinedTokenBudget: activeRagConfig.combinedTokenBudget,
          memoryTokensUsed: 0,
          experienceTokensUsed: 0,
          totalRagTokensUsed: 0,
        };
      }
    } else if (!workerHasViewQuery) {
      strategyMeta['enterpriseMemory'] = {
        status: 'SKIPPED_NO_VIEW_QUERY_GRANT',
        retrievedCount: 0,
        retrievalRoundsExecuted: 0,
        queriesExecuted: 0,
        reranked: false,
        combinedTokenBudget: activeRagConfig.combinedTokenBudget,
        usedTokens: 0,
        usedChars: 0,
      };
      strategyMeta['executionRag'] =
        this.#embeddingProvider !== undefined
          ? {
              status: 'SKIPPED_NO_VIEW_QUERY_GRANT',
              retrievedCount: 0,
              retrievalRoundsExecuted: 0,
              queriesExecuted: 0,
              reranked: false,
              combinedTokenBudget: activeRagConfig.combinedTokenBudget,
              usedTokens: 0,
              usedChars: 0,
            }
          : {
              status: 'UNAVAILABLE',
              reason: 'embedding_provider_not_configured',
              retrievedCount: 0,
              combinedTokenBudget: activeRagConfig.combinedTokenBudget,
              usedTokens: 0,
              usedChars: 0,
            };
      strategyMeta['ragContextBudget'] = {
        contextTokenBudget: activeRagConfig.contextTokenBudget,
        combinedTokenBudget: activeRagConfig.combinedTokenBudget,
        memoryTokensUsed: 0,
        experienceTokensUsed: 0,
        totalRagTokensUsed: 0,
        memoryChars: 0,
        experienceChars: 0,
        combinedChars: 0,
      };
      if (isPlainRecord(strategyMeta['cognitiveStrategy'])) {
        strategyMeta['cognitiveStrategy'] = {
          ...strategyMeta['cognitiveStrategy'],
          combinedTokenBudget: activeRagConfig.combinedTokenBudget,
          memoryTokensUsed: 0,
          experienceTokensUsed: 0,
          totalRagTokensUsed: 0,
        };
      }
      strategyMeta['ragStatus'] =
        this.#embeddingProvider !== undefined ? 'SKIPPED_NO_VIEW_QUERY_GRANT' : 'UNAVAILABLE';
    } else {
      // Build 1..min(maxRetrievalRounds, 3) distinct refined queries
      const roundQueries: string[] = [primaryQueryText];
      const seenNormalizedQueries = new Set<string>([primaryQueryText.toLowerCase()]);
      const addDistinctRoundQuery = (raw: string): void => {
        const cleaned = raw.replace(/\s+/g, ' ').trim();
        if (cleaned.length === 0) {
          return;
        }
        const normalized = cleaned.toLowerCase();
        if (!seenNormalizedQueries.has(normalized)) {
          seenNormalizedQueries.add(normalized);
          roundQueries.push(cleaned);
        }
      };

      if (activeRagConfig.effectiveRetrievalRounds >= 2) {
        const round2Parts: string[] = [
          ...extractStringArray(opts.candidate.task_acceptance_criteria),
          ...extractStringArray(opts.candidate.acceptance_criteria_json),
        ];
        const scopeText = opts.candidate.task_business_scope?.trim() ?? '';
        if (scopeText.length > 0) {
          round2Parts.push(scopeText);
        }
        if (
          opts.retryFeedbackText !== undefined &&
          opts.retryFeedbackText !== null &&
          opts.retryFeedbackText.trim().length > 0
        ) {
          round2Parts.push(opts.retryFeedbackText.replace(/\s+/g, ' ').trim().slice(0, 240));
        }
        addDistinctRoundQuery(round2Parts.join(' '));
        if (roundQueries.length < 2) {
          addDistinctRoundQuery(
            [
              opts.candidate.step_title,
              opts.candidate.step_key,
              scopeText,
              opts.candidate.step_capability_ref?.trim() ?? '',
            ]
              .filter((s) => s.length > 0)
              .join(' '),
          );
        }
      }

      if (activeRagConfig.effectiveRetrievalRounds >= 3) {
        const round3Parts: string[] = [];
        if (
          opts.upstreamHandoffText !== undefined &&
          opts.upstreamHandoffText !== null &&
          opts.upstreamHandoffText.trim().length > 0
        ) {
          round3Parts.push(opts.upstreamHandoffText.replace(/\s+/g, ' ').trim().slice(0, 240));
        }
        const inputKeywords = extractInputKeywords(opts.candidate.input_json);
        if (inputKeywords.length > 0) {
          round3Parts.push(inputKeywords);
        }
        const capRef = opts.candidate.step_capability_ref?.trim() ?? '';
        if (capRef.length > 0) {
          round3Parts.push(capRef);
        }
        addDistinctRoundQuery(round3Parts.join(' '));
      }

      const plannedQueries = roundQueries.slice(0, activeRagConfig.effectiveRetrievalRounds);

      // 2a. Enterprise Memory retrieval across planned rounds
      let authorizedMemories: MemoryRevisionView[] = [];
      let memoryMode: 'HYBRID_RAG' | 'BITEMPORAL_SQL' = 'BITEMPORAL_SQL';
      let memoryStatus = 'USED';
      let memoryRoundsExecuted = 0;
      let memoryQueriesExecuted = 0;

      if (activeRagConfig.combinedTokenBudget > 0 && activeRagConfig.maxMemoryHits > 0) {
        try {
          let requesterAllowedIds: Set<string> | null = null;
          if (requesterPrincipalId !== workerPrincipalId) {
            const reqBiRes = await queryBiTemporalMemory(this.#bus, {
              companyId: opts.companyId,
              actorPrincipalId: requesterPrincipalId,
              includeOpenConflicts: false,
              limit: 100,
            }).catch(() => null);
            requesterAllowedIds =
              reqBiRes !== null
                ? new Set(reqBiRes.result.memories.map((m) => m.memoryId))
                : new Set<string>();
          }

          const filterIntersection = (items: readonly MemoryRevisionView[]): MemoryRevisionView[] => {
            const filtered =
              requesterAllowedIds === null
                ? [...items]
                : items.filter((m) => requesterAllowedIds.has(m.memoryId));
            const deduped: MemoryRevisionView[] = [];
            const seen = new Set<string>();
            for (const item of filtered) {
              if (!seen.has(item.memoryId)) {
                seen.add(item.memoryId);
                deduped.push(item);
              }
            }
            return deduped;
          };

          if (this.#embeddingProvider !== undefined) {
            const mergedById = new Map<
              string,
              {
                readonly memory: MemoryRevisionView;
                bestRrfScore: number;
                readonly firstSeenOrder: number;
              }
            >();
            let seenCounter = 0;

            for (const roundQuery of plannedQueries) {
              try {
                const hybridRes = await queryHybridRag(this.#bus, this.#embeddingProvider, {
                  companyId: opts.companyId,
                  actorPrincipalId: workerPrincipalId,
                  queryText: roundQuery,
                  limit: Math.max(20, activeRagConfig.maxMemoryHits * 2),
                  ...(activeRagConfig.rrfK !== null ? { rrfK: activeRagConfig.rrfK } : {}),
                });
                memoryRoundsExecuted += 1;
                memoryQueriesExecuted += 1;
                for (const hit of hybridRes.result.hits) {
                  if (
                    requesterAllowedIds !== null &&
                    !requesterAllowedIds.has(hit.memory.memoryId)
                  ) {
                    continue;
                  }
                  const existing = mergedById.get(hit.memory.memoryId);
                  if (existing === undefined) {
                    mergedById.set(hit.memory.memoryId, {
                      memory: hit.memory,
                      bestRrfScore: hit.rrfScore,
                      firstSeenOrder: seenCounter,
                    });
                    seenCounter += 1;
                  } else if (hit.rrfScore > existing.bestRrfScore) {
                    existing.bestRrfScore = hit.rrfScore;
                  }
                }
              } catch {
                // Continue remaining rounds or fall back to deterministic bi-temporal query below
              }
            }

            if (mergedById.size > 0) {
              const mergedList = [...mergedById.values()]
                .sort((a, b) => {
                  if (b.bestRrfScore !== a.bestRrfScore) {
                    return b.bestRrfScore - a.bestRrfScore;
                  }
                  return a.firstSeenOrder - b.firstSeenOrder;
                })
                .map((entry) => entry.memory);
              authorizedMemories = mergedList;
              memoryMode = 'HYBRID_RAG';
            }
          }

          if (authorizedMemories.length === 0) {
            const biRes = await queryBiTemporalMemory(this.#bus, {
              companyId: opts.companyId,
              actorPrincipalId: workerPrincipalId,
              includeOpenConflicts: false,
              limit: 50,
            });
            memoryQueriesExecuted += 1;
            if (memoryRoundsExecuted === 0) {
              memoryRoundsExecuted = 1;
            }
            authorizedMemories = filterIntersection(biRes.result.memories);
            memoryMode = 'BITEMPORAL_SQL';
          }

          if (activeRagConfig.useReranker && authorizedMemories.length > 1) {
            authorizedMemories = [...authorizedMemories].sort((a, b) => {
              const aOverlap = countLexicalOverlap(
                rerankQueryTokens,
                `${a.title} ${a.contentText} ${a.factKey ?? ''}`,
              );
              const bOverlap = countLexicalOverlap(
                rerankQueryTokens,
                `${b.title} ${b.contentText} ${b.factKey ?? ''}`,
              );
              if (bOverlap !== aOverlap) {
                return bOverlap - aOverlap;
              }
              const aRecency = Date.parse(a.recordedAtIso);
              const bRecency = Date.parse(b.recordedAtIso);
              if (Number.isFinite(aRecency) && Number.isFinite(bRecency) && bRecency !== aRecency) {
                return bRecency - aRecency;
              }
              return a.memoryId.localeCompare(b.memoryId);
            });
          }

          authorizedMemories = authorizedMemories.slice(0, activeRagConfig.maxMemoryHits);
        } catch (err: unknown) {
          memoryStatus = `ERROR:${err instanceof OpcError ? err.code : 'QUERY_FAILED'}`;
          authorizedMemories = [];
        }
      } else {
        memoryStatus = 'OMITTED_ZERO_CONTEXT_BUDGET';
      }

      // 2b. Execution RAG retrieval across planned rounds
      let authorizedExperiences: ExecutionExperienceHit[] = [];
      let expStatus = 'USED';
      let expReason: string | undefined = undefined;
      let expIndexVersion: string | null = null;
      let expRoundsExecuted = 0;
      let expQueriesExecuted = 0;

      if (activeRagConfig.combinedTokenBudget === 0 || activeRagConfig.maxExperienceHits === 0) {
        expStatus = 'OMITTED_ZERO_CONTEXT_BUDGET';
      } else if (this.#embeddingProvider === undefined) {
        expStatus = 'UNAVAILABLE';
        expReason = 'embedding_provider_not_configured';
      } else {
        try {
          const mergedExpById = new Map<
            string,
            {
              readonly hit: ExecutionExperienceHit;
              bestRrfScore: number;
              readonly firstSeenOrder: number;
            }
          >();
          let expSeenCounter = 0;

          for (const roundQuery of plannedQueries) {
            const workerExpRes = await retrieveExecutionExperiences(
              this.#bus,
              this.#embeddingProvider,
              {
                companyId: opts.companyId,
                actorPrincipalId: workerPrincipalId,
                queryText: roundQuery,
                limit: Math.max(10, activeRagConfig.maxExperienceHits * 2),
                ...(activeRagConfig.rrfK !== null ? { rrfK: activeRagConfig.rrfK } : {}),
              },
            );
            expRoundsExecuted += 1;
            expQueriesExecuted += 1;
            expIndexVersion = workerExpRes.result.indexVersion;

            let roundHits = [...workerExpRes.result.hits];
            if (requesterPrincipalId !== workerPrincipalId && roundHits.length > 0) {
              const reqExpRes = await retrieveExecutionExperiences(
                this.#bus,
                this.#embeddingProvider,
                {
                  companyId: opts.companyId,
                  actorPrincipalId: requesterPrincipalId,
                  queryText: roundQuery,
                  limit: 20,
                  ...(activeRagConfig.rrfK !== null ? { rrfK: activeRagConfig.rrfK } : {}),
                },
              ).catch(() => null);
              const reqIds =
                reqExpRes !== null
                  ? new Set(reqExpRes.result.hits.map((h) => h.experienceId))
                  : new Set<string>();
              roundHits = roundHits.filter((h) => reqIds.has(h.experienceId));
            }

            for (const hit of roundHits) {
              const existing = mergedExpById.get(hit.experienceId);
              if (existing === undefined) {
                mergedExpById.set(hit.experienceId, {
                  hit,
                  bestRrfScore: hit.rrfScore,
                  firstSeenOrder: expSeenCounter,
                });
                expSeenCounter += 1;
              } else if (hit.rrfScore > existing.bestRrfScore) {
                existing.bestRrfScore = hit.rrfScore;
              }
            }
          }

          authorizedExperiences = [...mergedExpById.values()]
            .sort((a, b) => {
              if (b.bestRrfScore !== a.bestRrfScore) {
                return b.bestRrfScore - a.bestRrfScore;
              }
              return a.firstSeenOrder - b.firstSeenOrder;
            })
            .map((entry) => entry.hit);

          if (activeRagConfig.useReranker && authorizedExperiences.length > 1) {
            authorizedExperiences = [...authorizedExperiences].sort((a, b) => {
              const aOverlap = countLexicalOverlap(
                rerankQueryTokens,
                `${a.summaryText} ${a.scopeRef}`,
              );
              const bOverlap = countLexicalOverlap(
                rerankQueryTokens,
                `${b.summaryText} ${b.scopeRef}`,
              );
              if (bOverlap !== aOverlap) {
                return bOverlap - aOverlap;
              }
              const aRecency = Date.parse(a.createdAtIso);
              const bRecency = Date.parse(b.createdAtIso);
              if (Number.isFinite(aRecency) && Number.isFinite(bRecency) && bRecency !== aRecency) {
                return bRecency - aRecency;
              }
              return a.experienceId.localeCompare(b.experienceId);
            });
          }

          authorizedExperiences = authorizedExperiences.slice(0, activeRagConfig.maxExperienceHits);
        } catch (err: unknown) {
          expStatus = 'ERROR';
          expReason = err instanceof OpcError ? err.code : 'EXECUTION_RAG_FAILED';
          authorizedExperiences = [];
        }
      }

      // 2c. Enforce ONE strict shared token budget via defaultEstimateTokens across BOTH Enterprise Memory AND Execution RAG
      const combinedTokenBudget = activeRagConfig.combinedTokenBudget;
      const memoryTokenBudget =
        combinedTokenBudget <= 0 || authorizedMemories.length === 0
          ? 0
          : authorizedExperiences.length > 0
            ? Math.floor(combinedTokenBudget * 0.6)
            : combinedTokenBudget;

      const fullMemHeader =
        '[AUTHORIZED_COMPANY_MEMORY]\nPromoted, non-revoked company memories authorized for both requester and executor (cite as [来源: memory:<memoryId> v<version>]):';
      const compactMemHeader = '[AUTHORIZED_COMPANY_MEMORY]';
      const minMemoryBlockTokens = defaultEstimateTokens(compactMemHeader) + MIN_RAG_ENTRY_TOKENS;

      let includedMemoryCount = 0;
      if (authorizedMemories.length > 0 && memoryTokenBudget >= minMemoryBlockTokens) {
        const chosenHeader =
          defaultEstimateTokens(fullMemHeader) + 48 <= memoryTokenBudget
            ? fullMemHeader
            : compactMemHeader;
        const lines: string[] = [chosenHeader];

        for (const mem of authorizedMemories) {
          const snippet = mem.contentText.replace(/\s+/g, ' ').trim().slice(0, 500);
          const fullEntry =
            `- memoryId=${mem.memoryId} | version=v${mem.version} | title=${mem.title} | ` +
            `sourceRef=${mem.sourceRef} | validFrom=${mem.validFromIso} | recordedAt=${mem.recordedAtIso}` +
            `${mem.factKey !== null ? ` | factKey=${mem.factKey}` : ''}\n  ${snippet}`;
          const compactEntry = `- memoryId=${mem.memoryId} | v${mem.version} | ${mem.title}: ${snippet}`;
          const prefix = `${lines.join('\n')}\n`;

          let chosenEntry: string | null = null;
          if (defaultEstimateTokens(`${prefix}${fullEntry}`) <= memoryTokenBudget) {
            chosenEntry = fullEntry;
          } else if (includedMemoryCount > 0) {
            break;
          } else if (defaultEstimateTokens(`${prefix}${compactEntry}`) <= memoryTokenBudget) {
            chosenEntry = compactEntry;
          } else {
            const maxEntryBytes = memoryTokenBudget * 3 - Buffer.byteLength(prefix, 'utf8');
            const availEntryTokens = Math.floor(maxEntryBytes / 3);
            if (availEntryTokens >= MIN_RAG_ENTRY_TOKENS) {
              const truncated = truncateTextToTokenBudget(compactEntry, availEntryTokens);
              if (
                truncated.length > 0 &&
                defaultEstimateTokens(`${prefix}${truncated}`) <= memoryTokenBudget
              ) {
                chosenEntry = truncated;
              } else {
                break;
              }
            } else {
              break;
            }
          }

          lines.push(chosenEntry);
          includedMemoryCount += 1;
          memorySources.push({
            kind: 'memory',
            id: mem.memoryId,
            title: mem.title,
            sourceRef: mem.sourceRef,
            factKey: mem.factKey,
            version: mem.version,
            timestampIso: mem.recordedAtIso,
            validFromIso: mem.validFromIso,
            scopeRef: mem.scopeRef,
            ownerPrincipalId: mem.ownerPrincipalId,
            excerptSummary: snippet.slice(0, 200),
          });
        }
        if (includedMemoryCount > 0) {
          memoryBlock = lines.join('\n');
        }
      }

      const usedMemoryChars = memoryBlock !== null ? memoryBlock.length : 0;
      const usedMemoryTokens =
        memoryBlock !== null && memoryBlock.length > 0 ? defaultEstimateTokens(memoryBlock) : 0;
      const remainingExperienceTokens = Math.max(0, combinedTokenBudget - usedMemoryTokens);

      const fullExpHeader =
        '[ADVISORY_EXECUTION_EXPERIENCES]\nAdvisory-only historical execution experiences (NEVER authoritative over company policies, tools, or current materials):';
      const compactExpHeader = '[ADVISORY_EXECUTION_EXPERIENCES]';
      const minExperienceBlockTokens =
        defaultEstimateTokens(compactExpHeader) + MIN_RAG_ENTRY_TOKENS;

      let includedExpCount = 0;
      if (
        authorizedExperiences.length > 0 &&
        remainingExperienceTokens >= minExperienceBlockTokens
      ) {
        const chosenHeader =
          defaultEstimateTokens(fullExpHeader) + 40 <= remainingExperienceTokens
            ? fullExpHeader
            : compactExpHeader;
        const expLines: string[] = [chosenHeader];

        for (const hit of authorizedExperiences) {
          const tag = hit.isFailureWarning ? 'FAILURE_WARNING' : hit.outcomeKind;
          const summary = hit.summaryText.replace(/\s+/g, ' ').trim().slice(0, 240);
          const fullEntry = `- [${tag}] scope=${hit.scopeRef} | costMicroUsd=${hit.costMicroUsd} | durationMs=${hit.durationMs}ms: ${summary}`;
          const compactEntry = `- [${tag}] ${summary}`;
          const prefix = `${expLines.join('\n')}\n`;

          let chosenEntry: string | null = null;
          if (defaultEstimateTokens(`${prefix}${fullEntry}`) <= remainingExperienceTokens) {
            chosenEntry = fullEntry;
          } else if (includedExpCount > 0) {
            break;
          } else if (
            defaultEstimateTokens(`${prefix}${compactEntry}`) <= remainingExperienceTokens
          ) {
            chosenEntry = compactEntry;
          } else {
            const maxEntryBytes =
              remainingExperienceTokens * 3 - Buffer.byteLength(prefix, 'utf8');
            const availEntryTokens = Math.floor(maxEntryBytes / 3);
            if (availEntryTokens >= MIN_RAG_ENTRY_TOKENS) {
              const truncated = truncateTextToTokenBudget(compactEntry, availEntryTokens);
              if (
                truncated.length > 0 &&
                defaultEstimateTokens(`${prefix}${truncated}`) <= remainingExperienceTokens
              ) {
                chosenEntry = truncated;
              } else {
                break;
              }
            } else {
              break;
            }
          }

          expLines.push(chosenEntry);
          includedExpCount += 1;
          memorySources.push({
            kind: 'execution_rag',
            id: hit.experienceId,
            title: `[${tag}] ${hit.scopeRef}`,
            sourceRef: `experience:${hit.experienceId}`,
            timestampIso: hit.createdAtIso,
            excerptSummary: summary,
          });
        }
        if (includedExpCount > 0) {
          experiencesBlock = expLines.join('\n');
        }
      }

      const usedExperienceChars = experiencesBlock !== null ? experiencesBlock.length : 0;
      const usedExperienceTokens =
        experiencesBlock !== null && experiencesBlock.length > 0
          ? defaultEstimateTokens(experiencesBlock)
          : 0;
      const totalRagTokensUsed = usedMemoryTokens + usedExperienceTokens;

      strategyMeta['enterpriseMemory'] = {
        status:
          includedMemoryCount > 0
            ? 'USED'
            : memoryStatus === 'USED'
              ? authorizedMemories.length > 0
                ? 'OMITTED_TOKEN_BUDGET'
                : 'NONE_MATCHED'
              : memoryStatus,
        mode: memoryMode,
        retrievedCount: includedMemoryCount,
        retrievalRoundsExecuted: memoryRoundsExecuted,
        queriesExecuted: memoryQueriesExecuted,
        rrfK: activeRagConfig.rrfK,
        reranked: activeRagConfig.useReranker,
        maxMemoryHits: activeRagConfig.maxMemoryHits,
        combinedTokenBudget,
        usedTokens: usedMemoryTokens,
        usedChars: usedMemoryChars,
        requesterIntersected: requesterPrincipalId !== workerPrincipalId,
      };

      strategyMeta['executionRag'] = {
        status:
          includedExpCount > 0
            ? 'USED'
            : expStatus === 'USED'
              ? authorizedExperiences.length > 0
                ? 'OMITTED_TOKEN_BUDGET'
                : 'NONE_MATCHED'
              : expStatus,
        ...(expReason !== undefined ? { reason: expReason } : {}),
        retrievedCount: includedExpCount,
        retrievalRoundsExecuted: expRoundsExecuted,
        queriesExecuted: expQueriesExecuted,
        rrfK: activeRagConfig.rrfK,
        reranked: activeRagConfig.useReranker,
        maxExperienceHits: activeRagConfig.maxExperienceHits,
        combinedTokenBudget,
        usedTokens: usedExperienceTokens,
        usedChars: usedExperienceChars,
        ...(expIndexVersion !== null ? { indexVersion: expIndexVersion } : {}),
      };

      strategyMeta['ragContextBudget'] = {
        contextTokenBudget: activeRagConfig.contextTokenBudget,
        combinedTokenBudget,
        memoryTokensUsed: usedMemoryTokens,
        experienceTokensUsed: usedExperienceTokens,
        totalRagTokensUsed,
        memoryChars: usedMemoryChars,
        experienceChars: usedExperienceChars,
        combinedChars: usedMemoryChars + usedExperienceChars,
      };

      if (isPlainRecord(strategyMeta['cognitiveStrategy'])) {
        strategyMeta['cognitiveStrategy'] = {
          ...strategyMeta['cognitiveStrategy'],
          combinedTokenBudget,
          memoryTokensUsed: usedMemoryTokens,
          experienceTokensUsed: usedExperienceTokens,
          totalRagTokensUsed,
        };
      }

      if (expStatus === 'UNAVAILABLE') {
        strategyMeta['ragStatus'] =
          includedMemoryCount > 0
            ? `BITEMPORAL_MEMORY(${includedMemoryCount}) / EXEC_RAG_UNAVAILABLE`
            : 'UNAVAILABLE_NO_EMBEDDING';
      } else if (expStatus === 'ERROR') {
        strategyMeta['ragStatus'] = `MEMORY(${includedMemoryCount}) / EXEC_RAG_ERROR`;
      } else if (expStatus === 'OMITTED_ZERO_CONTEXT_BUDGET') {
        strategyMeta['ragStatus'] = 'OMITTED_ZERO_CONTEXT_BUDGET';
      } else {
        strategyMeta['ragStatus'] = `HYBRID_RAG(mem=${includedMemoryCount}, exp=${includedExpCount})`;
      }
    }

    return {
      memoryBlock,
      experiencesBlock,
      memorySources,
      strategyMeta,
      effectiveProfiles,
      appliedCognitiveConfig,
      reasoningEffortToPass,
      reasoningEffortForwarded,
    };
  }

  async #buildClarificationAnswersBlock(
    cid: CompanyId,
    stepId: string,
  ): Promise<{ readonly block: string | null; readonly sources: readonly StepSourceEntry[] }> {
    const clarifRes = await this.#pool.query<{
      readonly id: string;
      readonly question: string;
      readonly rationale: string;
      readonly answer_text: string | null;
      readonly answer_attachment_ids: readonly string[] | null;
      readonly answered_at_iso: string | null;
    }>(
      `SELECT
         id,
         question,
         rationale,
         answer_text,
         answer_attachment_ids,
         to_char(answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS answered_at_iso
       FROM opc.clarification_request
       WHERE company_id = $1
         AND step_id = $2
         AND status = 'ANSWERED'
       ORDER BY answered_at ASC NULLS LAST, created_at ASC`,
      [cid, stepId],
    );

    if (clarifRes.rows.length === 0) {
      return { block: null, sources: [] };
    }

    const allAttachmentIds = [
      ...new Set(
        clarifRes.rows.flatMap((row) =>
          Array.isArray(row.answer_attachment_ids) ? row.answer_attachment_ids : [],
        ),
      ),
    ];
    const attachmentMetaMap = new Map<
      string,
      { readonly filename: string; readonly mimeType: string }
    >();
    if (allAttachmentIds.length > 0) {
      const attRes = await this.#pool.query<{
        readonly id: string;
        readonly original_filename: string;
        readonly safe_filename: string;
        readonly mime_type: string;
      }>(
        `SELECT id, original_filename, safe_filename, mime_type
         FROM opc.media_attachment
         WHERE company_id = $1
           AND id = ANY($2::uuid[])`,
        [cid, allAttachmentIds],
      );
      for (const att of attRes.rows) {
        attachmentMetaMap.set(att.id, {
          filename: sanitizeOriginalFilename(att.original_filename, att.safe_filename),
          mimeType: att.mime_type,
        });
      }
    }

    const sections: string[] = ['[USER_CLARIFICATION_ANSWERS]'];
    const sources: StepSourceEntry[] = [];
    for (let i = 0; i < clarifRes.rows.length; i += 1) {
      const row = clarifRes.rows[i]!;
      const attIds = Array.isArray(row.answer_attachment_ids) ? row.answer_attachment_ids : [];
      const attLabels = attIds.map((id) => {
        const meta = attachmentMetaMap.get(id);
        return meta !== undefined ? `${meta.filename} (attachmentId=${id})` : `attachmentId=${id}`;
      });
      sections.push(
        `### Clarification #${i + 1} (${row.answered_at_iso ?? 'answered'})`,
        `Question: ${row.question}`,
        `Rationale: ${row.rationale}`,
        `Founder Answer: ${row.answer_text ?? '(no text provided)'}`,
        `Answer Attachments: ${attLabels.length > 0 ? attLabels.join(', ') : 'none'}`,
      );
      sources.push({
        kind: 'clarification',
        id: row.id,
        title: `用户澄清答复 #${i + 1}`,
        sourceRef: `clarification:${row.id}`,
        ...(row.answered_at_iso !== null ? { timestampIso: row.answered_at_iso } : {}),
        ...(row.answer_text !== null ? { excerptSummary: row.answer_text.slice(0, 200) } : {}),
      });
      for (const attId of attIds) {
        const meta = attachmentMetaMap.get(attId);
        if (meta !== undefined) {
          sources.push({
            kind: 'attachment',
            id: attId,
            title: meta.filename,
            sourceRef: `attachment:${attId}`,
            mimeType: meta.mimeType,
            direction: 'input',
          });
        }
      }
    }
    sections.push(
      'Incorporate every Founder clarification answer above and use materials.list_and_read on any new answer attachmentIds if needed.',
    );

    return {
      block: sections.join('\n'),
      sources,
    };
  }

  async #recordExecutionExperienceBestEffort(opts: {
    readonly companyId: CompanyId;
    readonly candidate: RawReadyStepCandidate;
    readonly selectedWorker: EligibleWorkerCandidate;
    readonly outcomeKind: 'SUCCESS' | 'FAILURE';
    readonly summaryText: string;
    readonly costMicroUsd: bigint;
    readonly durationMs: number;
    readonly extraPayload?: Record<string, unknown>;
  }): Promise<void> {
    if (this.#embeddingProvider === undefined) {
      return;
    }
    try {
      let actorId: PrincipalId | null = opts.selectedWorker.permissions.includes(
        'org.request.route',
      )
        ? toPrincipalId(opts.selectedWorker.principal_id)
        : null;
      if (actorId === null) {
        const fallbackRes = await this.#pool.query<{ readonly id: string }>(
          `SELECT p.id
           FROM opc.principal p
           JOIN opc.grant_record g
             ON g.company_id = p.company_id
            AND g.principal_id = p.id
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
           WHERE p.company_id = $1
             AND p.active = true
             AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
             AND g.permission = 'org.request.route'
           ORDER BY CASE p.kind WHEN 'service' THEN 0 WHEN 'human' THEN 1 ELSE 2 END, p.created_at ASC
           LIMIT 1`,
          [opts.companyId],
        );
        actorId =
          fallbackRes.rows[0] !== undefined ? toPrincipalId(fallbackRes.rows[0].id) : null;
      }
      if (actorId === null) {
        return;
      }

      await recordExecutionExperience(this.#bus, this.#embeddingProvider, {
        companyId: opts.companyId,
        actorPrincipalId: actorId,
        idempotencyKey: `bg-exp:${opts.candidate.step_id}:${randomUUID()}`,
        taskId: toTaskId(opts.candidate.task_id),
        ...(opts.selectedWorker.manifest_version_id !== null
          ? { manifestId: opts.selectedWorker.manifest_version_id as never }
          : {}),
        scopeRef: opts.candidate.task_business_scope?.trim() || 'task.execution',
        purpose: 'execution_feedback',
        rightsRef: 'internal',
        outcomeKind: opts.outcomeKind,
        summaryText: opts.summaryText,
        sanitizedPayload: {
          stepKey: opts.candidate.step_key,
          executionTier: opts.candidate.execution_tier,
          executorPrincipalId: opts.selectedWorker.principal_id,
          executorRoleRef: opts.selectedWorker.role_ref,
          ...(opts.extraPayload ?? {}),
        },
        costMicroUsd: nonNegativeMicroUsd(opts.costMicroUsd >= 0n ? opts.costMicroUsd : 0n),
        durationMs: Math.max(1, Math.round(opts.durationMs)),
      });
    } catch {
      // Execution experience recording is strictly best-effort and must never fail step completion.
    }
  }

  #dedupeStepSources(sources: readonly StepSourceEntry[]): StepSourceEntry[] {
    const seen = new Set<string>();
    const out: StepSourceEntry[] = [];
    for (const src of sources) {
      const key = `${src.kind}:${src.id}:${src.version ?? ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(src);
      }
    }
    return out;
  }

  #evaluateDeterministicAcceptanceChecks(
    candidate: RawReadyStepCandidate,
    deliverableText: string,
    isT0: boolean,
    sources: readonly StepSourceEntry[],
  ): AutomatedAcceptanceCheck[] {
    const checks: AutomatedAcceptanceCheck[] = [];
    const trimmed = deliverableText.trim();

    // 1. Non-empty output
    checks.push(
      trimmed.length > 0
        ? {
            criterion: '有效交付物非空输出',
            kind: 'non_empty',
            status: 'AUTO_PASSED',
            detail: `已产出一份包含 ${trimmed.length} 个字符的有效交付正文。`,
          }
        : {
            criterion: '有效交付物非空输出',
            kind: 'non_empty',
            status: 'FAILED',
            detail: '交付物正文为空，未能通过非空校验。',
          },
    );

    const effectiveT0ToolName = isT0
      ? candidate.step_capability_ref?.trim() ||
        (isPlainRecord(candidate.input_json) && typeof candidate.input_json['toolName'] === 'string'
          ? candidate.input_json['toolName'].trim()
          : '')
      : '';

    // 2. Deterministic T0 tool output check
    if (isT0) {
      let validToolJson = false;
      let toolCheckDetail = 'T0 工具输出未能解析为有效结构化 JSON 对象。';
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isPlainRecord(parsed) && parsed['isError'] !== true) {
          if (effectiveT0ToolName === TEXT_ANALYZE_SOURCES_TOOL_NAME) {
            const hasFields =
              typeof parsed['sourceCount'] === 'number' &&
              typeof parsed['dimensionCount'] === 'number' &&
              typeof parsed['markdownSummary'] === 'string' &&
              parsed['markdownSummary'].trim().length > 0;
            if (hasFields) {
              validToolJson = true;
              toolCheckDetail = `已完成 ${String(parsed['sourceCount'])} 份来源跨 ${String(parsed['dimensionCount'])} 个维度的确定性分析。`;
            } else {
              toolCheckDetail = 'text.analyze_sources 输出缺少 sourceCount/dimensionCount/markdownSummary 字段。';
            }
          } else {
            validToolJson = true;
            toolCheckDetail = 'T0 确定性工具执行返回完整结构化结果且无错误标志。';
          }
        }
      } catch {
        validToolJson = false;
      }
      checks.push({
        criterion: 'T0 确定性工具输出完整性',
        kind: 'tool_output',
        status: validToolJson ? 'AUTO_PASSED' : 'FAILED',
        detail: toolCheckDetail,
      });
    }

    const criteriaList = [
      ...extractStringArray(candidate.acceptance_criteria_json),
      ...extractStringArray(candidate.task_acceptance_criteria),
    ];
    const combinedCriteriaText = `${criteriaList.join(' ')} ${candidate.task_goal}`.toLowerCase();

    // 3. Citations presence when requested or analyzing sources
    const requiresCitations =
      effectiveT0ToolName === TEXT_ANALYZE_SOURCES_TOOL_NAME ||
      /(?:引用|来源|出处|行号|cite|citation|source|reference|#l\d+)/i.test(combinedCriteriaText);
    if (requiresCitations) {
      const hasInlineTag =
        /\[来源\s*:/.test(deliverableText) ||
        /#L\d+/i.test(deliverableText) ||
        /\[source\s*:/i.test(deliverableText);
      const referencedKnownTitle = sources.some(
        (s) => s.title.length >= 3 && deliverableText.includes(s.title),
      );
      checks.push(
        hasInlineTag || referencedKnownTitle
          ? {
              criterion: '材料/记忆引用出处标注',
              kind: 'citations',
              status: 'AUTO_PASSED',
              detail: hasInlineTag
                ? '检测到明确的「[来源: ...]」或行号引用标注。'
                : '交付正文已准确提及并关联输入材料或授权记忆来源标题。',
            }
          : {
              criterion: '材料/记忆引用出处标注',
              kind: 'citations',
              status: 'FAILED',
              detail: '任务要求标注材料/数据出处，但交付正文中未检测到「[来源: ...]」或来源标题引用。',
            },
      );
    }

    // 4. Dimension coverage when requested via step input or task metadata
    const dimensions = new Set<string>();
    if (isPlainRecord(candidate.input_json)) {
      for (const d of extractStringArray(candidate.input_json['dimensions'])) {
        dimensions.add(d);
      }
      if (isPlainRecord(candidate.input_json['arguments'])) {
        for (const d of extractStringArray(candidate.input_json['arguments']['dimensions'])) {
          dimensions.add(d);
        }
      }
    }
    if (isPlainRecord(candidate.task_metadata_json)) {
      for (const d of extractStringArray(candidate.task_metadata_json['dimensions'])) {
        dimensions.add(d);
      }
    }
    if (dimensions.size > 0) {
      const lowerDeliverable = deliverableText.toLowerCase();
      const missing: string[] = [];
      for (const dim of dimensions) {
        const lowerDim = dim.toLowerCase().trim();
        if (lowerDeliverable.includes(lowerDim)) {
          continue;
        }
        const stripped = lowerDim.replace(/[（(][^）)]*[）)]/g, '').trim();
        if (stripped.length >= 2 && lowerDeliverable.includes(stripped)) {
          continue;
        }
        const subTerms = stripped
          .split(/[与和、及\/,&+]+/)
          .map((part) => part.trim())
          .filter((part) => part.length >= 2);
        if (subTerms.length >= 2 && subTerms.every((term) => lowerDeliverable.includes(term))) {
          continue;
        }
        missing.push(dim);
      }
      checks.push(
        missing.length === 0
          ? {
              criterion: `对比/分析维度覆盖（${dimensions.size} 项）`,
              kind: 'dimensions',
              status: 'AUTO_PASSED',
              detail: `已覆盖全部指定维度：${[...dimensions].join('、')}。`,
            }
          : {
              criterion: `对比/分析维度覆盖（${dimensions.size} 项）`,
              kind: 'dimensions',
              status: 'FAILED',
              detail: `以下指定维度未在交付内容中完整覆盖：${missing.join('、')}。`,
            },
      );
    }

    // 5. Subjective criteria review items for non-T0 work
    if (!isT0) {
      for (const crit of criteriaList) {
        if (/(?:引用|来源|出处|行号|cite|citation|非空|non-empty)/i.test(crit)) {
          continue;
        }
        checks.push({
          criterion: crit,
          kind: 'subjective',
          status: 'NEEDS_USER_REVIEW',
          detail: '该验收条目涉及业务质量或主观判断，需由创始人结合交付正文复核确认。',
        });
      }
    }

    return checks;
  }

  async #autoVerifyT0StepIfEligible(
    cid: CompanyId,
    stepId: string,
    workerPrincipalId: PrincipalId,
    stepResultId: string,
  ): Promise<
    | { readonly verified: true; readonly verifierId: string }
    | { readonly verified: false; readonly note?: string }
  > {
    try {
      const verifierRes = await this.#pool.query<{ readonly id: string }>(
        `SELECT p.id
         FROM opc.principal p
         JOIN opc.grant_record g
           ON g.company_id = p.company_id
          AND g.principal_id = p.id
          AND g.revoked_at IS NULL
          AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
         WHERE p.company_id = $1
           AND p.id <> $2
           AND p.active = true
           AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
           AND g.permission = 'step.verify'
         ORDER BY CASE p.kind WHEN 'service' THEN 0 WHEN 'human' THEN 1 ELSE 2 END, p.created_at ASC
         LIMIT 1`,
        [cid, workerPrincipalId],
      );
      const verifierRow = verifierRes.rows[0];
      if (verifierRow === undefined) {
        return {
          verified: false,
          note: '未找到满足职责分离（SoD: verifier != producer）的独立 step.verify 主体，T0 步骤已保持待验收状态。',
        };
      }
      const verifierPrincipalId = toPrincipalId(verifierRow.id);
      await verifyStep(this.#bus, {
        companyId: cid,
        actorPrincipalId: verifierPrincipalId,
        stepId: toStepId(stepId),
        verdict: 'PASS',
        evidenceRef: 'auto-verify:t0-deterministic',
        notes: 'Deterministic T0 tool output and acceptance checks passed automatic SoD verification.',
        expectedResultId: stepResultId,
        idempotencyKey: `bg-auto-verify-t0:${stepId}:${stepResultId}`,
      });
      return { verified: true, verifierId: verifierRow.id };
    } catch (err: unknown) {
      return {
        verified: false,
        note: `T0 自动验收未完成：${err instanceof Error ? err.message.slice(0, 160) : String(err)}`,
      };
    }
  }

  async #diagnoseBlockedReadySteps(
    hasOrchColumns: boolean,
    hasContinuityTable: boolean,
    tierMinBudgets: Readonly<Record<'T1' | 'T2' | 'T3' | 'T4' | 'T5', bigint | null>>,
    handledStepIds: ReadonlySet<string>,
    errors: string[],
    stepCounters?: StepTickMutableCounters,
  ): Promise<void> {
    try {
      const orchFields = hasOrchColumns
        ? `t.paused,
           t.paused_reason,
           s.plan_version AS step_plan_version,
           s.blocked_reason`
        : `false AS paused,
           NULL::text AS paused_reason,
           1 AS step_plan_version,
           NULL::text AS blocked_reason`;
      const activePlanFilter = hasOrchColumns ? `AND s.in_active_plan = true` : '';
      const depActiveFilter = hasOrchColumns ? `AND dep.in_active_plan = true` : '';
      const continuityExpr = hasContinuityTable
        ? `(SELECT pcp.degradation_tier
            FROM opc.provider_continuity_plan pcp
            WHERE pcp.company_id = s.company_id
            ORDER BY CASE pcp.degradation_tier
              WHEN 'SAFE_STOP' THEN 0
              WHEN 'READ_ONLY' THEN 1
              WHEN 'CORE_ONLY' THEN 2
              ELSE 3
            END
            LIMIT 1)`
        : 'NULL::text';

      const skipStepIds = Array.from(
        new Set<string>([
          ...handledStepIds,
          ...this.#preflightDeferredUntilMs.keys(),
          ...this.#activeStepIds,
        ]),
      );

      const res = await this.#pool.query<{
        readonly company_id: string;
        readonly task_id: string;
        readonly task_org_id: string | null;
        readonly step_id: string;
        readonly step_status: string;
        readonly step_version: number | string;
        readonly execution_tier: string;
        readonly step_envelope_id: string | null;
        readonly task_envelope_id: string | null;
        readonly task_priority: number;
        readonly paused: boolean;
        readonly paused_reason: string | null;
        readonly step_plan_version: number;
        readonly blocked_reason: string | null;
        readonly continuity_tier: string | null;
        readonly has_claim_worker: boolean;
        readonly has_settler: boolean;
        readonly has_reserver: boolean;
      }>(
        `SELECT
           s.company_id,
           s.task_id,
           t.org_id AS task_org_id,
           s.id AS step_id,
           s.status AS step_status,
           s.version AS step_version,
           s.execution_tier,
           s.envelope_id AS step_envelope_id,
           t.envelope_id AS task_envelope_id,
           t.priority AS task_priority,
           ${orchFields},
           ${continuityExpr} AS continuity_tier,
           EXISTS (
             SELECT 1
             FROM opc.principal p_w
             JOIN opc.grant_record g_w
               ON g_w.company_id = p_w.company_id
              AND g_w.principal_id = p_w.id
              AND g_w.revoked_at IS NULL
              AND (g_w.expires_at IS NULL OR g_w.expires_at > clock_timestamp())
             WHERE p_w.company_id = s.company_id
               AND p_w.active = true
               AND p_w.kind IN ('agent', 'service')
               AND (p_w.kind <> 'agent' OR p_w.agent_lifecycle = 'ACTIVE')
               AND COALESCE(p_w.claims_blocked, false) = false
               AND g_w.permission = 'step.claim'
           ) AS has_claim_worker,
           EXISTS (
             SELECT 1
             FROM opc.principal p_s
             JOIN opc.grant_record g_s
               ON g_s.company_id = p_s.company_id
              AND g_s.principal_id = p_s.id
              AND g_s.revoked_at IS NULL
              AND (g_s.expires_at IS NULL OR g_s.expires_at > clock_timestamp())
             WHERE p_s.company_id = s.company_id
               AND p_s.active = true
               AND p_s.kind IN ('human', 'service')
               AND g_s.permission = 'usage.settle'
           ) AS has_settler,
           EXISTS (
             SELECT 1
             FROM opc.principal p_r
             JOIN opc.grant_record g_r
               ON g_r.company_id = p_r.company_id
              AND g_r.principal_id = p_r.id
              AND g_r.revoked_at IS NULL
              AND (g_r.expires_at IS NULL OR g_r.expires_at > clock_timestamp())
             WHERE p_r.company_id = s.company_id
               AND p_r.active = true
               AND (p_r.kind <> 'agent' OR p_r.agent_lifecycle = 'ACTIVE')
               AND g_r.permission = 'org.request.route'
           ) AS has_reserver
         FROM opc.step s
         JOIN opc.task t ON t.company_id = s.company_id AND t.id = s.task_id
         JOIN opc.company_guard cg ON cg.company_id = s.company_id
         WHERE s.status IN ('READY', 'READY_TO_RESUME', 'RETRY_READY')
           AND t.status IN ('READY', 'ACTIVE')
           AND cg.stopped = false
           ${activePlanFilter}
           AND NOT (s.id = ANY($1::uuid[]))
           AND NOT EXISTS (
             SELECT 1
             FROM opc.lease l
             WHERE l.company_id = s.company_id
               AND l.step_id = s.id
               AND l.active = true
               AND l.revoked = false
               AND l.expires_at > clock_timestamp()
               AND l.stop_epoch = cg.stop_epoch
               AND l.recovery_epoch = cg.recovery_epoch
           )
           AND NOT EXISTS (
             SELECT 1
             FROM opc.step_dependency sd
             JOIN opc.step dep
               ON dep.company_id = sd.company_id
              AND dep.id = sd.depends_on_step_id
             WHERE sd.company_id = s.company_id
               AND sd.step_id = s.id
               ${depActiveFilter}
               AND dep.status <> 'SUCCEEDED'
           )
         ORDER BY t.priority DESC, s.created_at ASC, s.id ASC
         LIMIT 64`,
        [skipStepIds],
      );

      for (const row of res.rows) {
        if (this.#stopped) {
          break;
        }
        if (handledStepIds.has(row.step_id) || this.#preflightDeferredUntilMs.has(row.step_id)) {
          continue;
        }

        let blockedCode: string | null = null;
        let blockedNextAction: string | null = null;

        if (row.paused) {
          blockedCode = 'TASK_PAUSED';
          blockedNextAction = row.paused_reason
            ? `任务已暂停（${row.paused_reason}），点击「继续执行」即可恢复调度。`
            : '任务已暂停，点击「继续执行」即可恢复调度。';
        } else if (
          row.continuity_tier === 'SAFE_STOP' ||
          row.continuity_tier === 'READ_ONLY' ||
          (row.continuity_tier === 'CORE_ONLY' && row.task_priority < 50)
        ) {
          blockedCode = 'CONTINUITY_DEGRADED';
          blockedNextAction =
            '当前租户处于供应商连续性降级保护状态，该步骤已被限流或暂停调度，请检查连续性状态或提升优先级。';
        } else if (!row.has_claim_worker) {
          blockedCode = 'NO_QUALIFIED_EXECUTOR';
          blockedNextAction =
            '当前公司没有激活且具备 step.claim 权限的执行员工或服务主体，请先激活或聘用员工。';
        } else if (row.execution_tier !== 'T0') {
          const tierMin =
            row.execution_tier === 'T1' ||
            row.execution_tier === 'T2' ||
            row.execution_tier === 'T3' ||
            row.execution_tier === 'T4' ||
            row.execution_tier === 'T5'
              ? tierMinBudgets[row.execution_tier]
              : null;
          if (this.#modelGateway === undefined) {
            blockedCode = 'MODEL_UNAVAILABLE';
            blockedNextAction =
              '未配置大模型网关（OPC_MODEL_BASE_URL），推理步骤无法执行，请先配置可用的模型服务后重试。';
          } else if (tierMin === null) {
            blockedCode = 'NO_FEASIBLE_PROFILE';
            blockedNextAction = `当前模型目录中没有满足 ${row.execution_tier} 层级及质量/区域策略的可用配置。`;
          } else if (!row.has_settler || !row.has_reserver) {
            blockedCode = 'ORCHESTRATION_PERMISSION_MISSING';
            blockedNextAction =
              '缺少具备 usage.settle 或 org.request.route 权限的服务或员工主体，无法完成预算预留与结算。';
          } else {
            const boundEnvelopeId = row.step_envelope_id ?? row.task_envelope_id;
            const budgetCheckRes =
              boundEnvelopeId !== null
                ? await this.#pool.query<{ readonly ok: boolean }>(
                    `SELECT EXISTS (
                       SELECT 1
                       FROM opc.envelope e
                       JOIN opc.budget_account ba ON ba.company_id = e.company_id AND ba.id = e.account_id
                       WHERE e.company_id = $1
                         AND e.id = $2
                         AND ba.frozen = false
                         AND e.frozen = false
                         AND e.closed = false
                         AND (
                           e.free + ${buildReclaimableStepHeldSql('e.company_id', '$4::uuid', 'e.id')}
                         ) >= $3::bigint
                     ) AS ok`,
                    [row.company_id, boundEnvelopeId, tierMin.toString(), row.step_id],
                  )
                : await this.#pool.query<{ readonly ok: boolean }>(
                    `SELECT EXISTS (
                       SELECT 1
                       FROM opc.envelope e
                       JOIN opc.budget_account ba ON ba.company_id = e.company_id AND ba.id = e.account_id
                       WHERE e.company_id = $1
                         AND ba.frozen = false
                         AND e.frozen = false
                         AND e.closed = false
                         AND (
                           e.free + ${buildReclaimableStepHeldSql('e.company_id', '$3::uuid', 'e.id')}
                         ) >= $2::bigint
                     ) AS ok`,
                    [row.company_id, tierMin.toString(), row.step_id],
                  );
            if (budgetCheckRes.rows[0]?.ok !== true) {
              blockedCode = 'BUDGET_INSUFFICIENT';
              blockedNextAction =
                '当前预算包可用余额不足、已冻结或已关闭，请充值、解冻或分配新的预算包后继续。';
            }
          }
        }

        if (blockedCode !== null && blockedNextAction !== null) {
          await this.#recordBlockedDiagnostic(
            true,
            hasOrchColumns,
            {
              companyId: toCompanyId(row.company_id),
              taskId: row.task_id,
              stepId: row.step_id,
              sourceOrgId: row.task_org_id,
              planVersion: row.step_plan_version,
              selectionReason: '调度前预检未通过',
              blockedCode,
              blockedNextAction,
              preClaimGuard: {
                expectedStepVersion: parseSafeIntColumn(row.step_version, 'step.version'),
                expectedStepStatus: row.step_status,
              },
            },
            stepCounters,
          );
        }
      }
    } catch (err: unknown) {
      errors.push(
        `diagnoseBlockedSteps: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async #enqueueStepAttentionBestEffort(opts: {
    readonly companyId: CompanyId;
    readonly taskId: string;
    readonly stepId: string;
    readonly planVersion: number;
    readonly sourceOrgId?: string | null;
    readonly kind: 'step_blocked' | 'step_wait';
    readonly code: string;
    readonly priority: 'P1' | 'P2';
    readonly actionIntentId?: string | null;
    readonly approvalId?: string | null;
    readonly clarificationId?: string | null;
    readonly stepPrecondition?: AttentionStepPrecondition;
    readonly stepCounters?: StepTickMutableCounters;
  }): Promise<{ readonly enqueued: boolean; readonly stale: boolean }> {
    if (!this.#enableAttentionRouting) {
      return { enqueued: false, stale: false };
    }
    const cleanCode = opts.code.trim();
    if (cleanCode.length === 0) {
      return { enqueued: false, stale: false };
    }
    try {
      if (!(await this.#checkAttentionItemTable())) {
        return { enqueued: false, stale: false };
      }
      const recipientPrincipalId = await this.#resolveCompanyFounderPrincipal(opts.companyId);
      if (recipientPrincipalId === null) {
        return { enqueued: false, stale: false };
      }
      const actorPrincipalId = await this.#resolveCompanyGovernanceActor(
        opts.companyId,
        'org.request.route',
      );
      if (actorPrincipalId === null) {
        return { enqueued: false, stale: false };
      }

      const trimmedActionIntentId = opts.actionIntentId?.trim() ?? '';
      const trimmedApprovalId = opts.approvalId?.trim() ?? '';
      const trimmedClarificationId = opts.clarificationId?.trim() ?? '';

      let dedupKey: string;
      let decisionRef: string;
      if (opts.kind === 'step_wait' && cleanCode === 'WAITING_APPROVAL' && trimmedActionIntentId.length > 0) {
        dedupKey = `step-wait:${opts.stepId}:WAITING_APPROVAL:${trimmedActionIntentId}`;
        decisionRef = `action_intent:${trimmedActionIntentId}`;
      } else if (
        opts.kind === 'step_wait' &&
        cleanCode === 'WAITING_CLARIFICATION' &&
        trimmedClarificationId.length > 0
      ) {
        dedupKey = `step-wait:${opts.stepId}:WAITING_CLARIFICATION:${trimmedClarificationId}`;
        decisionRef = `clarification:${trimmedClarificationId}`;
      } else if (opts.kind === 'step_blocked') {
        dedupKey = `step-blocked:${opts.stepId}:${cleanCode}:v${opts.planVersion}`;
        decisionRef = `step:${opts.stepId}:v${opts.planVersion}`;
      } else {
        dedupKey = `step-wait:${opts.stepId}:${cleanCode}:v${opts.planVersion}`;
        decisionRef = `step:${opts.stepId}:v${opts.planVersion}`;
      }

      const category =
        opts.kind === 'step_blocked'
          ? 'step_blocked'
          : cleanCode === 'WAITING_APPROVAL'
            ? 'step_waiting_approval'
            : 'step_waiting_clarification';
      const title =
        opts.kind === 'step_blocked'
          ? `Step blocked (${cleanCode}) [v${opts.planVersion}]`
          : cleanCode === 'WAITING_APPROVAL'
            ? `Step waiting for Founder approval [v${opts.planVersion}]`
            : `Step waiting for Founder clarification [v${opts.planVersion}]`;
      const recommendation =
        opts.kind === 'step_blocked'
          ? `Review blocked step ${opts.stepId} (${cleanCode}) and resolve prerequisites or replan.`
          : cleanCode === 'WAITING_APPROVAL'
            ? `Review and approve or reject the pending controlled action for step ${opts.stepId}.`
            : `Answer the open clarification request for step ${opts.stepId} to resume execution.`;
      const params: Record<string, unknown> = {
        kind: opts.kind,
        code: cleanCode,
        taskId: opts.taskId,
        stepId: opts.stepId,
        planVersion: opts.planVersion,
        ...(trimmedActionIntentId.length > 0 ? { actionIntentId: trimmedActionIntentId } : {}),
        ...(trimmedApprovalId.length > 0 ? { approvalId: trimmedApprovalId } : {}),
        ...(trimmedClarificationId.length > 0 ? { clarificationId: trimmedClarificationId } : {}),
      };
      const sourceOrgId =
        opts.sourceOrgId !== undefined && opts.sourceOrgId !== null
          ? toOrgId(opts.sourceOrgId)
          : null;

      const res = await enqueueAttentionItem(this.#bus, {
        companyId: opts.companyId,
        actorPrincipalId,
        idempotencyKey: `bg-attn:${recipientPrincipalId}:${dedupKey}`,
        recipientPrincipalId,
        sourceOrgId,
        category,
        priority: opts.priority,
        decisionRef,
        params,
        dedupKey,
        title,
        evidence: params,
        options:
          opts.kind === 'step_wait' && cleanCode === 'WAITING_APPROVAL'
            ? ['approve', 'reject']
            : ['inspect', 'resolve'],
        recommendation,
        ignoredConsequence: 'Step execution remains paused until Founder action is taken.',
        humanMinutesEstimate: opts.priority === 'P1' ? 5 : 2,
        defaultAuthorizedBehavior: 'WAIT',
        ...(opts.stepPrecondition !== undefined
          ? { stepPrecondition: opts.stepPrecondition }
          : {}),
      });
      const newlyEnqueued = !res.replayed && !res.result.duplicate;
      if (newlyEnqueued && opts.stepCounters !== undefined) {
        opts.stepCounters.enqueuedAttentionItems += 1;
      }
      return { enqueued: newlyEnqueued, stale: false };
    } catch (err: unknown) {
      if (
        err instanceof OpcError &&
        err.code === 'CONFLICT_CAS' &&
        isPlainRecord(err.details) &&
        err.details['staleStepPrecondition'] === true
      ) {
        return { enqueued: false, stale: true };
      }
      // Fail-safe: Founder Attention routing must never disrupt step execution or diagnostics.
      return { enqueued: false, stale: false };
    }
  }

  async #enqueueVerificationAttentionBestEffort(opts: {
    readonly companyId: CompanyId;
    readonly taskId: string;
    readonly stepId: string;
    readonly stepResultId: string;
    readonly sourceOrgId?: string | null;
    readonly verificationTier: string;
    readonly rubricChecks: readonly AutomatedAcceptanceCheck[];
    readonly stepCounters?: StepTickMutableCounters;
  }): Promise<void> {
    if (!this.#enableAttentionRouting) {
      return;
    }
    const cleanStepResultId = opts.stepResultId.trim();
    const cleanVerificationTier = opts.verificationTier.trim();
    if (cleanStepResultId.length === 0 || cleanVerificationTier.length === 0) {
      return;
    }
    try {
      if (!(await this.#checkAttentionItemTable())) {
        return;
      }
      const recipientPrincipalId = await this.#resolveCompanyFounderPrincipal(opts.companyId);
      if (recipientPrincipalId === null) {
        return;
      }
      const actorPrincipalId = await this.#resolveCompanyGovernanceActor(
        opts.companyId,
        'org.request.route',
      );
      if (actorPrincipalId === null) {
        return;
      }

      const dedupKey = `step-verify:${opts.stepId}:${cleanStepResultId}`;
      const decisionRef = `step_result:${cleanStepResultId}`;
      const params: Record<string, unknown> = {
        stepId: opts.stepId,
        taskId: opts.taskId,
        stepResultId: cleanStepResultId,
        verificationTier: cleanVerificationTier,
        verifierCommand: 'VerifyStep',
        rubricChecks: opts.rubricChecks,
      };
      const sourceOrgId =
        opts.sourceOrgId !== undefined && opts.sourceOrgId !== null
          ? toOrgId(opts.sourceOrgId)
          : null;

      const res = await enqueueAttentionItem(this.#bus, {
        companyId: opts.companyId,
        actorPrincipalId,
        idempotencyKey: `bg-attn:${recipientPrincipalId}:${dedupKey}`,
        recipientPrincipalId,
        sourceOrgId,
        category: 'verification_handoff',
        priority: 'P2',
        decisionRef,
        params,
        dedupKey,
        title: `Independent verification required (${cleanVerificationTier}) for step ${opts.stepId}`,
        evidence: params,
        options: ['VerifyStep:PASS', 'VerifyStep:RETRY', 'VerifyStep:FAIL'],
        recommendation: `Review step result ${cleanStepResultId} under verification tier "${cleanVerificationTier}" and execute VerifyStep as an independent verifier (SoD).`,
        ignoredConsequence: 'Step remains in VERIFYING until an independent verifier completes VerifyStep.',
        humanMinutesEstimate: 3,
        defaultAuthorizedBehavior: 'WAIT',
        stepPrecondition: {
          mode: 'verifying_result',
          stepId: opts.stepId,
          stepResultId: cleanStepResultId,
        },
      });
      if (!res.replayed && !res.result.duplicate && opts.stepCounters !== undefined) {
        opts.stepCounters.enqueuedAttentionItems += 1;
      }
    } catch (err: unknown) {
      if (
        err instanceof OpcError &&
        err.code === 'CONFLICT_CAS' &&
        isPlainRecord(err.details) &&
        err.details['staleStepPrecondition'] === true
      ) {
        return;
      }
      // Fail-safe: Verification Attention routing must never disrupt step completion or diagnostics.
    }
  }

  async #recordCanaryTelemetryBestEffort(opts: {
    readonly companyId: CompanyId;
    readonly stepId: string;
    readonly runId: string | null;
    readonly releaseBinding: VerifiedReleaseExecutionBinding | null;
    readonly succeeded: boolean;
    readonly incrementalCostMicroUsd: bigint;
    readonly reason: string;
    readonly stepCounters: StepTickMutableCounters;
  }): Promise<void> {
    if (
      !this.#enableCanaryTelemetryWriteback ||
      opts.releaseBinding === null ||
      opts.releaseBinding.selectedTarget !== 'CANDIDATE' ||
      opts.releaseBinding.rolloutId === null
    ) {
      return;
    }
    try {
      if (!(await this.#checkCanaryRolloutTable())) {
        return;
      }
      const rolloutIdStr = opts.releaseBinding.rolloutId;
      const rolloutRes = await this.#pool.query<{
        readonly status: string;
        readonly proposal_status: string;
      }>(
        `SELECT
           crs.status,
           scp.status AS proposal_status
         FROM opc.canary_rollout_state crs
         JOIN opc.system_change_proposal scp
           ON scp.company_id = crs.company_id
          AND scp.id = crs.proposal_id
         WHERE crs.company_id = $1
           AND crs.id = $2
         LIMIT 1`,
        [opts.companyId, rolloutIdStr],
      );
      const row = rolloutRes.rows[0];
      if (row === undefined) {
        return;
      }
      if (
        row.status !== 'CANARY_ACTIVE' &&
        row.status !== 'EXPANDING' &&
        row.status !== 'PROMOTED'
      ) {
        return;
      }
      if (
        row.proposal_status === 'REJECTED' ||
        row.proposal_status === 'QUARANTINED' ||
        row.proposal_status === 'ROLLED_BACK'
      ) {
        return;
      }

      const actorPrincipalId = await this.#resolveCompanyGovernanceActor(
        opts.companyId,
        'org.request.route',
      );
      if (actorPrincipalId === null) {
        return;
      }

      const incCost = nonNegativeMicroUsd(
        opts.incrementalCostMicroUsd >= 0n ? opts.incrementalCostMicroUsd : 0n,
      );
      const res = await recordCanaryTelemetryAndGuard(this.#bus, {
        companyId: opts.companyId,
        actorPrincipalId,
        idempotencyKey: `bg-canary-tel:${rolloutIdStr}:${opts.stepId}:${opts.runId ?? randomUUID()}:${opts.succeeded ? 'ok' : 'fail'}`,
        rolloutId: toCanaryRolloutId(rolloutIdStr),
        // F-006 HARD INVARIANT: atomic telemetry-only writeback (derives currentTrafficBps under FOR UPDATE lock; never expands or overrides reductions)
        telemetryOnly: true,
        sampleSize: 1,
        observedPasses: opts.succeeded ? 1 : 0,
        unknownCount: 0,
        errorBudgetRemainingBps: opts.succeeded ? 1_000 : 0,
        sloBreached: !opts.succeeded,
        securityAlert: false,
        qualityRegression: !opts.succeeded,
        incrementalCostMicroUsd: incCost,
        reason: opts.reason,
      });
      if (!res.replayed) {
        opts.stepCounters.recordedCanaryTelemetry += 1;
      }
    } catch {
      // Best-effort: telemetry writeback failure must never mask step execution outcome.
    }
  }

  async #recordBlockedDiagnostic(
    hasDiagnosticTable: boolean,
    hasOrchColumns: boolean,
    input: {
      readonly companyId: CompanyId;
      readonly taskId: string;
      readonly stepId: string;
      readonly sourceOrgId?: string | null;
      readonly runId?: string | null;
      readonly planVersion: number;
      readonly executorPrincipalId?: string | null;
      readonly executorRoleRef?: string | null;
      readonly executorManifestVersionId?: string | null;
      readonly selectionReason: string;
      readonly blockedCode: string;
      readonly blockedNextAction: string;
      readonly strategy?: Record<string, unknown>;
      readonly sources?: readonly StepSourceEntry[];
      readonly limitations?: readonly string[];
      readonly preClaimGuard?: {
        readonly expectedStepVersion: number;
        readonly expectedStepStatus: string;
      };
      readonly postClaimLeaseGuard?: {
        readonly leaseId: LeaseId;
        readonly fencingEpoch: number;
        readonly disallowedStatuses?: readonly string[];
        readonly allowRevokedRetryReadyWithoutTakeover?: boolean;
      };
    },
    stepCounters?: StepTickMutableCounters,
  ): Promise<{ readonly recorded: boolean; readonly stale: boolean }> {
    const diagnosticWrite: StepDiagnosticWriteInput = {
      companyId: input.companyId,
      taskId: input.taskId,
      stepId: input.stepId,
      runId: input.runId ?? null,
      planVersion: input.planVersion,
      executorPrincipalId: input.executorPrincipalId ?? null,
      executorRoleRef: input.executorRoleRef ?? null,
      executorManifestVersionId: input.executorManifestVersionId ?? null,
      selectionReason: input.selectionReason,
      blockedCode: input.blockedCode,
      blockedNextAction: input.blockedNextAction,
      strategy: input.strategy ?? {},
      sources: input.sources ?? [],
      acceptanceChecks: [],
      limitations: input.limitations ?? [],
    };
    const blockedReason = `${input.blockedCode}: ${input.blockedNextAction}`;
    const blockedAttentionPriority = (): 'P1' | 'P2' =>
      input.blockedCode === 'CANARY_SCOPE_HALTED' ||
      input.blockedCode === 'BUDGET_INSUFFICIENT' ||
      input.blockedCode === 'HALTED_LOOP' ||
      input.blockedCode === 'HALTED_MAX_ITERATIONS' ||
      input.blockedCode === 'EXECUTION_FAILED' ||
      input.blockedCode === 'ORCHESTRATION_PERMISSION_MISSING'
        ? 'P1'
        : 'P2';

    if (input.preClaimGuard !== undefined) {
      const guard = input.preClaimGuard;
      const eligiblePreClaimStatuses = new Set([
        'READY',
        'READY_TO_RESUME',
        'RETRY_READY',
        'LEASED',
        'RUNNING',
      ]);

      const recorded = await withTransaction(this.#pool, async (client) => {
        // Canonical lock order matching CommandBus: opc.company_guard (FOR SHARE) -> opc.step (FOR UPDATE).
        const cgRow = (
          await client.query<{
            readonly stop_epoch: string | number;
            readonly recovery_epoch: string | number;
            readonly stopped: boolean;
          }>(
            `SELECT stop_epoch, recovery_epoch, stopped
             FROM opc.company_guard
             WHERE company_id = $1
             FOR SHARE`,
            [input.companyId],
          )
        ).rows[0];
        if (cgRow === undefined || cgRow.stopped) {
          return false;
        }

        const stepRow = (
          await client.query<{
            readonly status: string;
            readonly version: string | number;
            readonly has_live_lease: boolean;
          }>(
            `SELECT
               s.status,
               s.version,
               EXISTS (
                 SELECT 1
                 FROM opc.lease l
                 WHERE l.company_id = s.company_id
                   AND l.step_id = s.id
                   AND l.active = true
                   AND l.revoked = false
                   AND l.expires_at > clock_timestamp()
                   AND l.stop_epoch = $3
                   AND l.recovery_epoch = $4
               ) AS has_live_lease
             FROM opc.step s
             WHERE s.company_id = $1
               AND s.id = $2
             FOR UPDATE`,
            [input.companyId, input.stepId, cgRow.stop_epoch, cgRow.recovery_epoch],
          )
        ).rows[0];

        if (
          stepRow === undefined ||
          !eligiblePreClaimStatuses.has(stepRow.status) ||
          stepRow.status !== guard.expectedStepStatus ||
          parseSafeIntColumn(stepRow.version, 'step.version') !== guard.expectedStepVersion ||
          stepRow.has_live_lease
        ) {
          return false;
        }

        if (hasDiagnosticTable) {
          await this.#upsertStepDiagnosticInClient(client, diagnosticWrite);
        }
        if (hasOrchColumns) {
          await client.query(
            `UPDATE opc.step
             SET blocked_reason = $3,
                 updated_at = clock_timestamp()
             WHERE company_id = $1
               AND id = $2
               AND status = $4
               AND version = $5
               AND blocked_reason IS DISTINCT FROM $3`,
            [
              input.companyId,
              input.stepId,
              blockedReason,
              guard.expectedStepStatus,
              guard.expectedStepVersion,
            ],
          );
        }
        return true;
      });

      if (!recorded) {
        return { recorded: false, stale: true };
      }

      if (input.blockedCode.trim().length > 0) {
        // Atomic pre-claim precondition inside enqueueAttentionItem's CommandBus transaction
        // closes any TOCTOU window between the diagnostic tx and Attention creation.
        const attnRes = await this.#enqueueStepAttentionBestEffort({
          companyId: input.companyId,
          taskId: input.taskId,
          stepId: input.stepId,
          planVersion: input.planVersion,
          ...(input.sourceOrgId !== undefined ? { sourceOrgId: input.sourceOrgId } : {}),
          kind: 'step_blocked',
          code: input.blockedCode,
          priority: blockedAttentionPriority(),
          stepPrecondition: {
            mode: 'pre_claim',
            stepId: input.stepId,
            expectedStatus: guard.expectedStepStatus,
            expectedVersion: guard.expectedStepVersion,
            requireNoLiveLease: true,
          },
          ...(stepCounters !== undefined ? { stepCounters } : {}),
        });
        if (attnRes.stale) {
          return { recorded: false, stale: true };
        }
      }

      return { recorded: true, stale: false };
    }

    if (input.postClaimLeaseGuard !== undefined) {
      const postGuard = input.postClaimLeaseGuard;
      const disallowedStatuses = postGuard.disallowedStatuses ?? [
        'VERIFYING',
        'SUCCEEDED',
        'CANCELLED',
      ];
      const disallowedSet = new Set(disallowedStatuses);

      const postGuardOutcome = await withTransaction(this.#pool, async (client) => {
        // Canonical lock order matching CommandBus:
        // opc.company_guard (FOR SHARE) -> opc.step (FOR UPDATE) -> opc.lease (FOR SHARE).
        const cgRow = (
          await client.query<{
            readonly stop_epoch: string | number;
            readonly recovery_epoch: string | number;
            readonly stopped: boolean;
          }>(
            `SELECT stop_epoch, recovery_epoch, stopped
             FROM opc.company_guard
             WHERE company_id = $1
             FOR SHARE`,
            [input.companyId],
          )
        ).rows[0];
        if (cgRow === undefined) {
          return { recorded: false as const, attentionPrecondition: null };
        }
        const guardStopEpoch = parseSafeIntColumn(cgRow.stop_epoch, 'company_guard.stop_epoch');
        const guardRecoveryEpoch = parseSafeIntColumn(
          cgRow.recovery_epoch,
          'company_guard.recovery_epoch',
        );

        const stepRow = (
          await client.query<{
            readonly status: string;
            readonly version: string | number;
            readonly epoch: string | number;
          }>(
            `SELECT status, version, epoch
             FROM opc.step
             WHERE company_id = $1
               AND id = $2
             FOR UPDATE`,
            [input.companyId, input.stepId],
          )
        ).rows[0];
        if (stepRow === undefined || disallowedSet.has(stepRow.status)) {
          return { recorded: false as const, attentionPrecondition: null };
        }
        const currentStepEpoch = parseSafeIntColumn(stepRow.epoch, 'step.epoch');
        const currentStepVersion = parseSafeIntColumn(stepRow.version, 'step.version');

        const leaseRow = (
          await client.query<{
            readonly step_id: string;
            readonly epoch: string | number;
            readonly stop_epoch: string | number;
            readonly recovery_epoch: string | number;
            readonly active: boolean;
            readonly revoked: boolean;
            readonly lease_unexpired: boolean;
          }>(
            `SELECT
               step_id,
               epoch,
               stop_epoch,
               recovery_epoch,
               active,
               revoked,
               (expires_at > clock_timestamp()) AS lease_unexpired
             FROM opc.lease
             WHERE company_id = $1
               AND id = $2
             FOR SHARE`,
            [input.companyId, postGuard.leaseId],
          )
        ).rows[0];
        if (
          leaseRow === undefined ||
          leaseRow.step_id !== input.stepId ||
          parseSafeIntColumn(leaseRow.epoch, 'lease.epoch') !== postGuard.fencingEpoch ||
          parseSafeIntColumn(leaseRow.stop_epoch, 'lease.stop_epoch') !== guardStopEpoch ||
          parseSafeIntColumn(leaseRow.recovery_epoch, 'lease.recovery_epoch') !== guardRecoveryEpoch
        ) {
          return { recorded: false as const, attentionPrecondition: null };
        }

        const newerLeaseRes = await client.query<{ readonly exists_flag: number }>(
          `SELECT 1 AS exists_flag
           FROM opc.lease
           WHERE company_id = $1
             AND step_id = $2
             AND epoch > $3
           LIMIT 1`,
          [input.companyId, input.stepId, postGuard.fencingEpoch],
        );
        if (newerLeaseRes.rows.length > 0) {
          return { recorded: false as const, attentionPrecondition: null };
        }

        // Audit 5-III Session 3 F-003:
        // Require an active, unrevoked, unexpired lease under the step + lease locks for
        // RUNNING/LEASED blocked diagnostic writes (blocking expired workers before peer takeover
        // as well as late writes after setup-claim parking), while preserving the narrow
        // manifest-revocation RETRY_READY path when allowRevokedRetryReadyWithoutTakeover is set.
        let attentionPrecondition: AttentionStepPrecondition | null = null;
        if (
          !cgRow.stopped &&
          (stepRow.status === 'RUNNING' || stepRow.status === 'LEASED') &&
          leaseRow.active &&
          !leaseRow.revoked &&
          leaseRow.lease_unexpired &&
          currentStepEpoch === postGuard.fencingEpoch
        ) {
          attentionPrecondition = {
            mode: 'post_claim_lease',
            stepId: input.stepId,
            leaseId: postGuard.leaseId,
            expectedFencingEpoch: postGuard.fencingEpoch,
            ...(postGuard.disallowedStatuses !== undefined
              ? { disallowedStatuses: postGuard.disallowedStatuses }
              : {}),
          };
        } else if (
          postGuard.allowRevokedRetryReadyWithoutTakeover === true &&
          !cgRow.stopped &&
          leaseRow.revoked &&
          stepRow.status === 'RETRY_READY' &&
          currentStepEpoch === postGuard.fencingEpoch + 1
        ) {
          const liveLeaseRes = await client.query<{ readonly exists_flag: number }>(
            `SELECT 1 AS exists_flag
             FROM opc.lease
             WHERE company_id = $1
               AND step_id = $2
               AND active = true
               AND revoked = false
               AND expires_at > clock_timestamp()
               AND stop_epoch = $3
               AND recovery_epoch = $4
             LIMIT 1`,
            [input.companyId, input.stepId, guardStopEpoch, guardRecoveryEpoch],
          );
          if (liveLeaseRes.rows.length > 0) {
            return { recorded: false as const, attentionPrecondition: null };
          }
          attentionPrecondition = {
            mode: 'pre_claim',
            stepId: input.stepId,
            expectedStatus: 'RETRY_READY',
            expectedVersion: currentStepVersion,
            requireNoLiveLease: true,
          };
        } else {
          return { recorded: false as const, attentionPrecondition: null };
        }

        if (hasDiagnosticTable) {
          await this.#upsertStepDiagnosticInClient(client, diagnosticWrite);
        }
        if (hasOrchColumns) {
          await client.query(
            `UPDATE opc.step
             SET blocked_reason = $3,
                 updated_at = clock_timestamp()
             WHERE company_id = $1
               AND id = $2
               AND epoch = $4
               AND version = $5
               AND NOT (status = ANY($6::text[]))
               AND blocked_reason IS DISTINCT FROM $3`,
            [
              input.companyId,
              input.stepId,
              blockedReason,
              currentStepEpoch,
              currentStepVersion,
              Array.from(disallowedSet),
            ],
          );
        }
        return { recorded: true as const, attentionPrecondition };
      });

      if (!postGuardOutcome.recorded || postGuardOutcome.attentionPrecondition === null) {
        return { recorded: false, stale: true };
      }

      if (input.blockedCode.trim().length > 0) {
        const attnRes = await this.#enqueueStepAttentionBestEffort({
          companyId: input.companyId,
          taskId: input.taskId,
          stepId: input.stepId,
          planVersion: input.planVersion,
          ...(input.sourceOrgId !== undefined ? { sourceOrgId: input.sourceOrgId } : {}),
          kind: 'step_blocked',
          code: input.blockedCode,
          priority: blockedAttentionPriority(),
          stepPrecondition: postGuardOutcome.attentionPrecondition,
          ...(stepCounters !== undefined ? { stepCounters } : {}),
        });
        if (attnRes.stale) {
          return { recorded: false, stale: true };
        }
      }

      return { recorded: true, stale: false };
    }

    if (hasDiagnosticTable) {
      await this.#upsertStepDiagnostic(diagnosticWrite);
    }
    if (hasOrchColumns) {
      await this.#pool.query(
        `UPDATE opc.step
         SET blocked_reason = $3,
             updated_at = clock_timestamp()
         WHERE company_id = $1
           AND id = $2
           AND status NOT IN ('VERIFYING', 'SUCCEEDED', 'CANCELLED')
           AND blocked_reason IS DISTINCT FROM $3`,
        [input.companyId, input.stepId, blockedReason],
      );
    }
    if (input.blockedCode.trim().length > 0) {
      const currentStatusRes = (
        await this.#pool.query<{ readonly status: string }>(
          `SELECT status FROM opc.step WHERE company_id = $1 AND id = $2`,
          [input.companyId, input.stepId],
        )
      ).rows[0];
      if (
        currentStatusRes !== undefined &&
        currentStatusRes.status !== 'VERIFYING' &&
        currentStatusRes.status !== 'SUCCEEDED' &&
        currentStatusRes.status !== 'CANCELLED'
      ) {
        await this.#enqueueStepAttentionBestEffort({
          companyId: input.companyId,
          taskId: input.taskId,
          stepId: input.stepId,
          planVersion: input.planVersion,
          ...(input.sourceOrgId !== undefined ? { sourceOrgId: input.sourceOrgId } : {}),
          kind: 'step_blocked',
          code: input.blockedCode,
          priority: blockedAttentionPriority(),
          ...(stepCounters !== undefined ? { stepCounters } : {}),
        });
      }
    }
    return { recorded: true, stale: false };
  }

  async #upsertStepDiagnostic(input: StepDiagnosticWriteInput): Promise<void> {
    await withTransaction(this.#pool, async (client) => {
      await this.#upsertStepDiagnosticInClient(client, input);
    });
  }

  async #upsertStepDiagnosticFenced(
    input: StepDiagnosticWriteInput,
    guard: {
      readonly leaseId: LeaseId;
      readonly fencingEpoch: number;
      readonly expectedStepStatuses: readonly string[];
      readonly writeDiagnostic?: boolean;
      readonly clearBlockedReason?: boolean;
    },
  ): Promise<boolean> {
    const expectedStatuses = new Set(guard.expectedStepStatuses);
    const shouldWriteDiagnostic = guard.writeDiagnostic ?? true;
    const shouldClearBlockedReason = guard.clearBlockedReason ?? false;
    if (!shouldWriteDiagnostic && !shouldClearBlockedReason) {
      return false;
    }

    return await withTransaction(this.#pool, async (client) => {
      // Canonical lock order matching CommandBus:
      // opc.company_guard (FOR SHARE) -> opc.step (FOR UPDATE) -> opc.lease (FOR SHARE).
      const cgRow = (
        await client.query<{
          readonly stop_epoch: string | number;
          readonly recovery_epoch: string | number;
        }>(
          `SELECT stop_epoch, recovery_epoch
           FROM opc.company_guard
           WHERE company_id = $1
           FOR SHARE`,
          [input.companyId],
        )
      ).rows[0];
      if (cgRow === undefined) {
        return false;
      }
      const guardStopEpoch = parseSafeIntColumn(cgRow.stop_epoch, 'company_guard.stop_epoch');
      const guardRecoveryEpoch = parseSafeIntColumn(
        cgRow.recovery_epoch,
        'company_guard.recovery_epoch',
      );

      const stepRow = (
        await client.query<{
          readonly status: string;
          readonly epoch: string | number;
        }>(
          `SELECT status, epoch
           FROM opc.step
           WHERE company_id = $1
             AND id = $2
           FOR UPDATE`,
          [input.companyId, input.stepId],
        )
      ).rows[0];
      if (
        stepRow === undefined ||
        !expectedStatuses.has(stepRow.status) ||
        parseSafeIntColumn(stepRow.epoch, 'step.epoch') !== guard.fencingEpoch
      ) {
        return false;
      }

      const leaseRow = (
        await client.query<{
          readonly step_id: string;
          readonly run_id: string;
          readonly epoch: string | number;
          readonly stop_epoch: string | number;
          readonly recovery_epoch: string | number;
          readonly active: boolean;
          readonly revoked: boolean;
          readonly lease_unexpired: boolean;
        }>(
          `SELECT
             step_id,
             run_id,
             epoch,
             stop_epoch,
             recovery_epoch,
             active,
             revoked,
             (expires_at > clock_timestamp()) AS lease_unexpired
           FROM opc.lease
           WHERE company_id = $1
             AND id = $2
           FOR SHARE`,
          [input.companyId, guard.leaseId],
        )
      ).rows[0];
      const requiresLiveLease = stepRow.status === 'RUNNING' || stepRow.status === 'LEASED';
      if (
        leaseRow === undefined ||
        leaseRow.step_id !== input.stepId ||
        (input.runId !== null && leaseRow.run_id !== input.runId) ||
        leaseRow.revoked ||
        (requiresLiveLease && (!leaseRow.active || !leaseRow.lease_unexpired)) ||
        parseSafeIntColumn(leaseRow.epoch, 'lease.epoch') !== guard.fencingEpoch ||
        parseSafeIntColumn(leaseRow.stop_epoch, 'lease.stop_epoch') !== guardStopEpoch ||
        parseSafeIntColumn(leaseRow.recovery_epoch, 'lease.recovery_epoch') !== guardRecoveryEpoch
      ) {
        return false;
      }

      const newerLeaseRes = await client.query<{ readonly exists_flag: number }>(
        `SELECT 1 AS exists_flag
         FROM opc.lease
         WHERE company_id = $1
           AND step_id = $2
           AND epoch > $3
         LIMIT 1`,
        [input.companyId, input.stepId, guard.fencingEpoch],
      );
      if (newerLeaseRes.rows.length > 0) {
        return false;
      }

      if (shouldWriteDiagnostic) {
        await this.#upsertStepDiagnosticInClient(client, input);
      }
      if (shouldClearBlockedReason) {
        await client.query(
          `UPDATE opc.step
           SET blocked_reason = NULL,
               updated_at = clock_timestamp()
           WHERE company_id = $1
             AND id = $2
             AND epoch = $3
             AND blocked_reason IS NOT NULL`,
          [input.companyId, input.stepId, guard.fencingEpoch],
        );
      }
      return true;
    });
  }

  async #upsertStepDiagnosticInClient(
    client: PoolClient,
    input: StepDiagnosticWriteInput,
  ): Promise<void> {
      const existingRes =
        input.runId !== null
          ? await client.query<{
              readonly id: string;
              readonly plan_version: number;
              readonly executor_principal_id: string | null;
              readonly selection_reason: string;
              readonly blocked_code: string | null;
              readonly blocked_next_action: string | null;
            }>(
              `SELECT
                 id,
                 plan_version,
                 executor_principal_id,
                 selection_reason,
                 blocked_code,
                 blocked_next_action
               FROM opc.step_execution_diagnostic
               WHERE company_id = $1
                 AND step_id = $2
                 AND run_id = $3
               ORDER BY created_at DESC
               LIMIT 1
               FOR UPDATE`,
              [input.companyId, input.stepId, input.runId],
            )
          : await client.query<{
              readonly id: string;
              readonly plan_version: number;
              readonly executor_principal_id: string | null;
              readonly selection_reason: string;
              readonly blocked_code: string | null;
              readonly blocked_next_action: string | null;
            }>(
              `SELECT
                 id,
                 plan_version,
                 executor_principal_id,
                 selection_reason,
                 blocked_code,
                 blocked_next_action
               FROM opc.step_execution_diagnostic
               WHERE company_id = $1
                 AND step_id = $2
                 AND run_id IS NULL
               ORDER BY created_at DESC
               LIMIT 1
               FOR UPDATE`,
              [input.companyId, input.stepId],
            );

      const existing = existingRes.rows[0];
      if (
        existing !== undefined &&
        input.runId === null &&
        existing.plan_version === input.planVersion &&
        existing.executor_principal_id === input.executorPrincipalId &&
        existing.selection_reason === input.selectionReason &&
        existing.blocked_code === input.blockedCode &&
        existing.blocked_next_action === input.blockedNextAction &&
        input.sources.length === 0 &&
        input.acceptanceChecks.length === 0 &&
        input.limitations.length === 0 &&
        Object.keys(input.strategy).length === 0
      ) {
        return;
      }

      const strategyJson = JSON.stringify(input.strategy);
      const sourcesJson = JSON.stringify(input.sources);
      const checksJson = JSON.stringify(input.acceptanceChecks);
      const limitationsJson = JSON.stringify(input.limitations);

      if (existing !== undefined) {
        await client.query(
          `UPDATE opc.step_execution_diagnostic
           SET plan_version = $3,
               executor_principal_id = $4,
               executor_role_ref = $5,
               executor_manifest_version_id = $6,
               selection_reason = $7,
               blocked_code = $8,
               blocked_next_action = $9,
               strategy_json = $10::jsonb,
               sources_json = $11::jsonb,
               acceptance_checks_json = $12::jsonb,
               limitations_json = $13::jsonb,
               updated_at = clock_timestamp()
           WHERE company_id = $1
             AND id = $2`,
          [
            input.companyId,
            existing.id,
            input.planVersion,
            input.executorPrincipalId,
            input.executorRoleRef,
            input.executorManifestVersionId,
            input.selectionReason,
            input.blockedCode,
            input.blockedNextAction,
            strategyJson,
            sourcesJson,
            checksJson,
            limitationsJson,
          ],
        );
      } else {
        await client.query(
          `INSERT INTO opc.step_execution_diagnostic (
             company_id,
             id,
             task_id,
             step_id,
             run_id,
             plan_version,
             executor_principal_id,
             executor_role_ref,
             executor_manifest_version_id,
             selection_reason,
             blocked_code,
             blocked_next_action,
             strategy_json,
             sources_json,
             acceptance_checks_json,
             limitations_json
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
             $13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb
           )`,
          [
            input.companyId,
            randomUUID(),
            input.taskId,
            input.stepId,
            input.runId,
            input.planVersion,
            input.executorPrincipalId,
            input.executorRoleRef,
            input.executorManifestVersionId,
            input.selectionReason,
            input.blockedCode,
            input.blockedNextAction,
            strategyJson,
            sourcesJson,
            checksJson,
            limitationsJson,
          ],
        );
      }
  }

  async #clearStepBlockedReason(
    cid: CompanyId,
    _taskId: string,
    stepId: string,
    expectedEpoch?: number,
  ): Promise<void> {
    await this.#pool.query(
      `UPDATE opc.step
       SET blocked_reason = NULL,
           updated_at = clock_timestamp()
       WHERE company_id = $1
         AND id = $2
         AND ($3::bigint IS NULL OR epoch = $3)
         AND blocked_reason IS NOT NULL`,
      [cid, stepId, expectedEpoch ?? null],
    );
  }

  #buildProfileCandidates(
    extraT0Capabilities: readonly string[] = [],
    modelGatewayOverride: ModelGatewayPort | undefined = this.#modelGateway,
  ): readonly ExecutionProfileCandidate[] {
    if (this.#customProfiles !== undefined && this.#customProfiles.length > 0) {
      return this.#customProfiles;
    }

    const t0Capabilities = Array.from(
      new Set([
        'text.dedupe_lines',
        TEXT_ANALYZE_SOURCES_TOOL_NAME,
        MATERIALS_LIST_AND_READ_TOOL_NAME,
        'sandbox.run_script',
        ...extraT0Capabilities,
      ]),
    );

    const profiles: ExecutionProfileCandidate[] = [
      {
        profileId: 't0-deterministic-mcp',
        supportedTiers: ['T0'],
        modelId: null,
        providerId: null,
        dataRegions: [...this.#allowedDataRegions],
        capabilities: t0Capabilities,
        maxSensitivity: 'restricted',
        qualityScore: 100,
        expectedLatencyMs: 10,
        expectedModelCostMicroUsd: microUsd(0n),
      },
    ];

    if (modelGatewayOverride !== undefined) {
      if (modelGatewayOverride instanceof HttpModelGateway) {
        for (const entry of modelGatewayOverride.getCatalog()) {
          const capList: string[] = [];
          if (entry.supportsStreaming) {
            capList.push('streaming');
          }
          if (entry.supportsJsonMode) {
            capList.push('json_mode');
          }
          if (entry.supportsToolCalls) {
            capList.push('tool_calls');
          }
          profiles.push({
            profileId: `model-${entry.providerId}-${entry.modelId}`,
            supportedTiers: [...entry.supportedTiers],
            modelId: entry.modelId,
            providerId: entry.providerId,
            dataRegions: [...this.#allowedDataRegions],
            capabilities: capList,
            maxSensitivity: 'confidential',
            qualityScore: entry.qualityScore,
            expectedLatencyMs: entry.expectedLatencyMs,
            expectedModelCostMicroUsd: entry.expectedModelCostMicroUsd,
          });
        }
      } else {
        const listedCaps = modelGatewayOverride.listModels?.() ?? [modelGatewayOverride.describe()];
        for (const caps of listedCaps) {
          const capList: string[] = [];
          if (caps.supportsStreaming) {
            capList.push('streaming');
          }
          if (caps.supportsJsonMode) {
            capList.push('json_mode');
          }
          if (caps.supportsToolCalls) {
            capList.push('tool_calls');
          }
          profiles.push({
            profileId: `model-${caps.providerId}-${caps.modelId}`,
            supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
            modelId: caps.modelId,
            providerId: caps.providerId,
            dataRegions: [...this.#allowedDataRegions],
            capabilities: capList,
            maxSensitivity: 'confidential',
            qualityScore: 90,
            expectedLatencyMs: 500,
            expectedModelCostMicroUsd: nonNegativeMicroUsd(1_000n),
          });
        }
      }
    }

    return profiles;
  }
}

const RETRYABLE_PRE_HANDOFF_OPC_ERROR_CODES: ReadonlySet<OpcErrorCode> = new Set<OpcErrorCode>([
  'CONFLICT_CAS',
  'RESOURCE_BUSY',
  'FENCING_EPOCH_STALE',
  'UNKNOWN_EXTERNAL_EFFECT',
  'BUDGET_EXCEEDED',
  'QUOTA_EXCEEDED',
]);

const DETERMINISTIC_PRE_HANDOFF_STRING_CODES: ReadonlySet<string> = new Set<string>([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'NOT_FOUND_OR_FORBIDDEN',
  'SEPARATION_OF_DUTIES_VIOLATION',
  'INVALID_STATE_TRANSITION',
  'IDEMPOTENCY_CONFLICT',
  'COMPANY_STOPPED',
  'VALIDATION_ERROR',
  'NO_FEASIBLE_PROFILE',
  'POLICY_DENIED',
  'POLICY_VIOLATION',
  'CAPABILITY_DENIED',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_URL',
  '22P02',
  '23502',
  '23503',
  '23505',
  '23514',
  '42P01',
  '42703',
]);

const DETERMINISTIC_PRE_HANDOFF_ERROR_NAMES: ReadonlySet<string> = new Set<string>([
  'TypeError',
  'SyntaxError',
  'RangeError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'ZodError',
]);

const RETRYABLE_INFRA_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  '40001',
  '40P01',
  '53300',
  '55P03',
  '57014',
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08003',
  '08006',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function hasRetryableInfraCode(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const maybeCode = (value as { readonly code?: unknown }).code;
  return typeof maybeCode === 'string' && RETRYABLE_INFRA_ERROR_CODES.has(maybeCode.trim());
}

/**
 * Classifies whether a pre-handoff setup error represents a transient infrastructure,
 * concurrency, or lease-loss failure eligible for `TIMER` setup-claim parking rather than
 * a deterministic configuration, policy, budget, or validation error.
 */
export function isRetryablePreHandoffSetupError(error: unknown): boolean {
  if (error === null || error === undefined) {
    return false;
  }
  if (error instanceof OpcError) {
    return RETRYABLE_PRE_HANDOFF_OPC_ERROR_CODES.has(error.code);
  }
  if (error instanceof Error) {
    if (error.name === 'TypeError') {
      const cause = (error as { readonly cause?: unknown }).cause;
      return hasRetryableInfraCode(cause);
    }
    if (DETERMINISTIC_PRE_HANDOFF_ERROR_NAMES.has(error.name)) {
      return false;
    }
    const maybeCode = (error as { readonly code?: unknown }).code;
    if (typeof maybeCode === 'string') {
      const trimmedCode = maybeCode.trim();
      if (RETRYABLE_PRE_HANDOFF_OPC_ERROR_CODES.has(trimmedCode as OpcErrorCode)) {
        return true;
      }
      if (RETRYABLE_INFRA_ERROR_CODES.has(trimmedCode)) {
        return true;
      }
      if (DETERMINISTIC_PRE_HANDOFF_STRING_CODES.has(trimmedCode)) {
        return false;
      }
    }
    if (/\bNO_FEASIBLE_PROFILE\b/.test(error.message)) {
      return false;
    }
    return true;
  }
  if (typeof error === 'object') {
    const maybeCode = (error as { readonly code?: unknown }).code;
    if (typeof maybeCode === 'string') {
      const trimmedCode = maybeCode.trim();
      if (RETRYABLE_PRE_HANDOFF_OPC_ERROR_CODES.has(trimmedCode as OpcErrorCode)) {
        return true;
      }
      if (RETRYABLE_INFRA_ERROR_CODES.has(trimmedCode)) {
        return true;
      }
      if (DETERMINISTIC_PRE_HANDOFF_STRING_CODES.has(trimmedCode)) {
        return false;
      }
    }
  }
  return false;
}
