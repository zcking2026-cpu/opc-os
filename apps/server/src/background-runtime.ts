import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  resolveCanaryRuntimeTarget,
  type CanaryRuntimeTargetResolution,
} from '@opc/evolution';
import {
  HttpModelGateway,
  LocalArtifactStore,
  ManagedMcpGateway,
  WebhookNotificationAdapter,
  type McpGatewayPort,
  type McpToolCallRequest,
  type McpToolCallResult,
  type McpToolDescriptor,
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
  claimStep,
  getLatestStepCheckpoint,
  markTicketHandoff,
  prepareAction,
  promoteQueuedTickets,
  readEvents,
  registerArtifact,
  releaseOrObserveTicket,
  releaseReservation,
  requestGatewaySlot,
  reserveBudget,
  settleUsage,
  submitStepOutcome,
  wakeDueWaits,
  withTransaction,
} from '@opc/kernel';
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
} from '@opc/runtime';
import {
  OpcError,
  companyId as toCompanyId,
  envelopeId as toEnvelopeId,
  microUsd,
  nonNegativeMicroUsd,
  principalId as toPrincipalId,
  stepId as toStepId,
  taskId as toTaskId,
  type CompanyId,
  type LeaseId,
  type MicroUsd,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
} from '@opc/shared';
import type { Pool } from 'pg';
import { z } from 'zod';

export const SYSTEM_WEBHOOK_OUTBOX_PURPOSE = 'system.webhook_outbox';
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_MAX_STEPS_PER_TICK = 4;
const MAX_VERIFIED_ARTIFACT_CONTEXT_CHARS = 32_768;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const MAX_RETRY_FEEDBACK_EXCERPT_BYTES = 4_096;
const MAX_UPSTREAM_HANDOFF_EXCERPT_BYTES = 3_072;
const MAX_UPSTREAM_HANDOFF_STEPS = 3;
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

function createArtifactBoundMcpGateway(
  delegate: McpGatewayPort,
  artifactStore: LocalArtifactStore,
  binding: VerifiedReleaseExecutionBinding,
): McpGatewayPort {
  const bindingMetadata = buildBindingGatewayMetadata(binding);

  return {
    listTools: () => delegate.listTools(),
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
  };
}

export interface BackgroundRuntimeOptions {
  readonly enabled?: boolean;
  readonly autoStart?: boolean;
  readonly pollIntervalMs?: number;
  readonly maxStepsPerTick?: number;
  readonly allowedDataRegions?: readonly string[];
  readonly profileCandidates?: readonly ExecutionProfileCandidate[];
  readonly webhookSubscriptionPurpose?: string;
  readonly mediaSandboxImage?: string;
  readonly maxCompanyMediaBytes?: number | bigint;
  readonly canaryModelGateway?: ModelGatewayPort;
  readonly onCanaryRouteResolved?: (
    resolution: CanaryRuntimeTargetResolution,
    stepId: string,
  ) => void;
}

export interface OpcServerBackgroundRuntimeDeps {
  readonly pool: Pool;
  readonly bus: CommandBus;
  readonly artifactStore?: LocalArtifactStore;
  readonly modelGateway?: ModelGatewayPort;
  readonly mcpGateway?: McpGatewayPort;
  readonly notifier?: WebhookNotificationAdapter;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly options?: BackgroundRuntimeOptions;
}

export interface BackgroundTickSummary {
  readonly wokenWaits: number;
  readonly expiredWaits: number;
  readonly promotedTickets: number;
  readonly deliveredWebhooks: number;
  readonly executedSteps: number;
  readonly errors: readonly string[];
}

interface RawReadyStepCandidate {
  readonly company_id: string;
  readonly task_id: string;
  readonly task_title: string;
  readonly task_goal: string;
  readonly task_acceptance_criteria: unknown;
  readonly task_business_scope: string | null;
  readonly step_id: string;
  readonly step_key: string;
  readonly step_title: string;
  readonly step_capability_ref: string | null;
  readonly execution_tier: string;
  readonly assigned_principal_id: string | null;
  readonly step_envelope_id: string | null;
  readonly task_envelope_id: string | null;
}

function formatGoalAcceptance(
  taskGoal: string,
  taskTitle: string,
  rawAcceptanceCriteria: unknown,
): string {
  const baseGoal = taskGoal || taskTitle;
  if (!Array.isArray(rawAcceptanceCriteria)) {
    return baseGoal;
  }
  const criteria = rawAcceptanceCriteria
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (criteria.length === 0) {
    return baseGoal;
  }
  const formattedCriteria = criteria.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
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

/**
 * Production monolith background runtime owned by `apps/server`:
 * - Durable wait waker (`wakeDueWaits`)
 * - Fair gateway queue promoter (`promoteQueuedTickets`)
 * - Durable outbox webhook consumer (`opc.event_subscription` -> `readEvents` -> HTTP 2xx -> `ackEvents`)
 * - Bounded checkpoint-resumable `AgentHarness` worker for `READY` steps.
 */
export class OpcServerBackgroundRuntime {
  readonly #pool: Pool;
  readonly #bus: CommandBus;
  readonly #artifactStore: LocalArtifactStore | undefined;
  readonly #modelGateway: ModelGatewayPort | undefined;
  readonly #canaryModelGateway: ModelGatewayPort | undefined;
  readonly #onCanaryRouteResolved:
    | ((resolution: CanaryRuntimeTargetResolution, stepId: string) => void)
    | undefined;
  readonly #mcpGateway: McpGatewayPort;
  readonly #notifier: WebhookNotificationAdapter | undefined;
  readonly #sandboxRunner: SandboxRunnerPort | undefined;
  readonly #mediaSandboxImage: string;
  readonly #maxCompanyMediaBytes: bigint;
  readonly #pollIntervalMs: number;
  readonly #maxStepsPerTick: number;
  readonly #allowedDataRegions: readonly string[];
  readonly #customProfiles: readonly ExecutionProfileCandidate[] | undefined;
  readonly #webhookPurpose: string;

  #timer: ReturnType<typeof setInterval> | null = null;
  #inFlightTick: Promise<BackgroundTickSummary> | null = null;
  #stopped = false;
  #hasContinuityPlanTable: boolean | null = null;
  #hasCanaryRolloutTable: boolean | null = null;
  #hasMediaAttachmentTable: boolean | null = null;
  #activeMediaRuns = 0;
  readonly #activeStepIds = new Set<string>();

  constructor(deps: OpcServerBackgroundRuntimeDeps) {
    this.#pool = deps.pool;
    this.#bus = deps.bus;
    this.#artifactStore = deps.artifactStore;
    this.#modelGateway = deps.modelGateway;
    this.#canaryModelGateway = deps.options?.canaryModelGateway;
    this.#onCanaryRouteResolved = deps.options?.onCanaryRouteResolved;
    this.#mcpGateway = deps.mcpGateway ?? new ManagedMcpGateway();
    this.#notifier = deps.notifier;
    this.#sandboxRunner = deps.sandboxRunner;
    const rawMediaImage = deps.options?.mediaSandboxImage?.trim();
    this.#mediaSandboxImage =
      rawMediaImage !== undefined && rawMediaImage.length > 0
        ? rawMediaImage
        : DEFAULT_MEDIA_SANDBOX_IMAGE;
    this.#maxCompanyMediaBytes = parseMaxCompanyMediaBytes(deps.options?.maxCompanyMediaBytes);
    const poll = deps.options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#pollIntervalMs = Number.isInteger(poll) && poll > 0 ? poll : DEFAULT_POLL_INTERVAL_MS;
    const maxSteps = deps.options?.maxStepsPerTick ?? DEFAULT_MAX_STEPS_PER_TICK;
    this.#maxStepsPerTick = Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : DEFAULT_MAX_STEPS_PER_TICK;
    this.#allowedDataRegions = deps.options?.allowedDataRegions ?? ['us-east-1', 'local'];
    this.#customProfiles = deps.options?.profileCandidates;
    this.#webhookPurpose =
      deps.options?.webhookSubscriptionPurpose?.trim() || SYSTEM_WEBHOOK_OUTBOX_PURPOSE;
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
      void this.tick();
    }, this.#pollIntervalMs);
    timer.unref();
    this.#timer = timer;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#inFlightTick !== null) {
      await this.#inFlightTick.catch(() => undefined);
    }
  }

  async tick(): Promise<BackgroundTickSummary> {
    if (this.#inFlightTick !== null) {
      return await this.#inFlightTick;
    }
    const run = this.#executeTick().finally(() => {
      this.#inFlightTick = null;
    });
    this.#inFlightTick = run;
    return await run;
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

  #computeTierMinBudgets(): Readonly<Record<'T1' | 'T2' | 'T3' | 'T4' | 'T5', bigint | null>> {
    const profiles = this.#buildProfileCandidates();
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
        if (
          p.modelId !== null &&
          p.supportedTiers.includes(tier) &&
          p.qualityScore >= 70 &&
          p.maxSensitivity !== 'public' &&
          p.dataRegions.some((r) => allowedRegionSet.has(r))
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

  #minBudgetForTier(tier: string): bigint | null {
    const map = this.#computeTierMinBudgets();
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

  async #executeTick(): Promise<BackgroundTickSummary> {
    const errors: string[] = [];
    let wokenWaits = 0;
    let expiredWaits = 0;
    let promotedTickets = 0;
    let deliveredWebhooks = 0;
    let executedSteps = 0;

    // 0. Release any orphaned background-runtime HELD reservations from prior crashes
    await this.#releaseOrphanedBackgroundReservations(errors);

    const hasContinuityTable = await this.#checkContinuityPlanTable();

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
          wokenWaits += wakeRes.wokenCount;
          expiredWaits += wakeRes.expiredCount;
        } catch (err: unknown) {
          errors.push(`wakeDueWaits(${row.company_id}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err: unknown) {
      errors.push(`wait_scan: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 2. Fair gateway queue promotion + stale reservation expiry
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

    // 4. Ready step execution worker via AgentHarness
    if (this.#artifactStore !== undefined && !this.#stopped) {
      try {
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
        const stepsRes = await this.#pool.query<RawReadyStepCandidate>(
          `SELECT
             s.company_id,
             s.task_id,
             t.title AS task_title,
             t.goal AS task_goal,
             t.acceptance_criteria AS task_acceptance_criteria,
             t.business_scope AS task_business_scope,
             s.id AS step_id,
             s.step_key,
             s.title AS step_title,
             s.capability_ref AS step_capability_ref,
             s.execution_tier,
             s.assigned_principal_id,
             s.envelope_id AS step_envelope_id,
             t.envelope_id AS task_envelope_id
           FROM opc.step s
           JOIN opc.task t ON t.company_id = s.company_id AND t.id = s.task_id
           JOIN opc.company_guard cg ON cg.company_id = s.company_id
           WHERE (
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
                 )
               )
             )
             AND t.status IN ('READY', 'ACTIVE')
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
                         AND e_bound.free >= ${tierThresholdExpr}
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
                         AND e_fallback.free >= ${tierThresholdExpr}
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
             )
           ORDER BY t.priority DESC, s.created_at ASC
           LIMIT $1`,
          [
            this.#maxStepsPerTick,
            this.#modelGateway !== undefined,
            tierMinBudgets.T1 !== null ? tierMinBudgets.T1.toString() : null,
            tierMinBudgets.T2 !== null ? tierMinBudgets.T2.toString() : null,
            tierMinBudgets.T3 !== null ? tierMinBudgets.T3.toString() : null,
            tierMinBudgets.T4 !== null ? tierMinBudgets.T4.toString() : null,
            tierMinBudgets.T5 !== null ? tierMinBudgets.T5.toString() : null,
          ],
        );

        for (const candidate of stepsRes.rows) {
          if (this.#stopped) {
            break;
          }
          if (candidate.execution_tier !== 'T0' && this.#modelGateway === undefined) {
            continue;
          }
          try {
            const didExecute = await this.#executeReadyStepCandidate(candidate);
            if (didExecute) {
              executedSteps += 1;
            }
          } catch (err: unknown) {
            errors.push(`executeStep(${candidate.step_id}): ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } catch (err: unknown) {
        errors.push(`step_scan: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      wokenWaits,
      expiredWaits,
      promotedTickets,
      deliveredWebhooks,
      executedSteps,
      errors,
    };
  }

  async #executeReadyStepCandidate(candidate: RawReadyStepCandidate): Promise<boolean> {
    if (this.#artifactStore === undefined) {
      return false;
    }
    const cid = toCompanyId(candidate.company_id);

    // Resolve eligible active worker principal holding step.claim
    let workerPrincipalId: PrincipalId | null = null;
    if (candidate.assigned_principal_id !== null) {
      const assignedCheck = await this.#pool.query<{ readonly id: string }>(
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
           AND p.kind IN ('agent', 'service')
           AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
           AND g.permission = 'step.claim'
         LIMIT 1`,
        [cid, candidate.assigned_principal_id],
      );
      if (assignedCheck.rows[0] !== undefined) {
        workerPrincipalId = toPrincipalId(assignedCheck.rows[0].id);
      }
    }

    if (workerPrincipalId === null) {
      const workerRes = await this.#pool.query<{ readonly id: string }>(
        `SELECT p.id
         FROM opc.principal p
         JOIN opc.grant_record g
           ON g.company_id = p.company_id
          AND g.principal_id = p.id
          AND g.revoked_at IS NULL
          AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
         WHERE p.company_id = $1
           AND p.active = true
           AND p.kind IN ('agent', 'service')
           AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
           AND g.permission = 'step.claim'
         ORDER BY p.created_at ASC
         LIMIT 1`,
        [cid],
      );
      if (workerRes.rows[0] === undefined) {
        return false;
      }
      workerPrincipalId = toPrincipalId(workerRes.rows[0].id);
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

    // Resolve authoritative budget envelope (step -> task -> company root envelope)
    const tierMinBudgetMicroUsd =
      candidate.execution_tier === 'T0' ? 0n : this.#minBudgetForTier(candidate.execution_tier);
    if (candidate.execution_tier !== 'T0' && tierMinBudgetMicroUsd === null) {
      return false;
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
           AND e.free >= $2::bigint
         ORDER BY e.created_at ASC
         LIMIT 1`,
        [cid, tierMinBudgetMicroUsd.toString()],
      );
      targetEnvelopeId = fallbackEnvRes.rows[0]?.id ?? null;
    }

    let availableFreeMicroUsd = 0n;
    let envelopeBlocked = false;
    if (targetEnvelopeId !== null) {
      const envRes = await this.#pool.query<{
        readonly free: string | number | bigint;
        readonly held: string | number | bigint;
        readonly account_frozen: boolean;
        readonly envelope_frozen: boolean;
        readonly envelope_closed: boolean;
      }>(
        `SELECT
           e.free,
           e.held,
           ba.frozen AS account_frozen,
           e.frozen AS envelope_frozen,
           e.closed AS envelope_closed
         FROM opc.envelope e
         JOIN opc.budget_account ba ON ba.company_id = e.company_id AND ba.id = e.account_id
         WHERE e.company_id = $1 AND e.id = $2`,
        [cid, targetEnvelopeId],
      );
      const envRow = envRes.rows[0];
      if (envRow !== undefined) {
        envelopeBlocked =
          envRow.account_frozen || envRow.envelope_frozen || envRow.envelope_closed;
        const available = BigInt(envRow.free);
        availableFreeMicroUsd = available >= 0n ? available : 0n;
      }
    }

    // Fail closed for billable non-T0 execution when budget envelope/settler is unavailable, frozen, closed, or below tier profile estimate
    if (candidate.execution_tier !== 'T0') {
      if (
        targetEnvelopeId === null ||
        settlerPrincipalId === undefined ||
        envelopeBlocked ||
        tierMinBudgetMicroUsd === null ||
        availableFreeMicroUsd < tierMinBudgetMicroUsd
      ) {
        return false;
      }
    }

    const alreadySettledMicroUsd = await this.#getAlreadySettledStepCost(cid, candidate.step_id);

    // Resolve live M7 canary runtime target (B4 F-007 / F-010) BEFORE reserving budget or claiming the step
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
      return false;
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

    const hasMediaTable = await this.#checkMediaAttachmentTable();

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
    let claimedContext: {
      runId: RunId;
      leaseId: LeaseId;
      fencingEpoch: number;
      expiresAtMs: number;
      leaseTtlMs: number;
    } | null = null;

    const baseKernelPort = createKernelRuntimePort({
      bus: this.#bus,
      ...(reconcilerPrincipalId !== undefined
        ? { defaultReconcilerPrincipalId: reconcilerPrincipalId }
        : {}),
      ...(kernelCanaryContext !== undefined ? { canaryContext: kernelCanaryContext } : {}),
    });
    const kernelPort: RuntimeKernelPort = {
      ...baseKernelPort,
      claimStep: async (claimInput) => {
        const claimed = await baseKernelPort.claimStep(claimInput);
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

    const baseMcpGateway =
      releaseBinding !== null
        ? createArtifactBoundMcpGateway(this.#mcpGateway, this.#artifactStore, releaseBinding)
        : this.#mcpGateway;
    const stepMcpGateway: McpGatewayPort =
      this.#sandboxRunner !== undefined && this.#artifactStore !== undefined && hasMediaTable
        ? this.#createMediaScopedMcpGateway({
            delegate: baseMcpGateway,
            companyId: cid,
            taskId: toTaskId(candidate.task_id),
            stepId: toStepId(candidate.step_id),
            workerPrincipalId,
            sandboxRunner: this.#sandboxRunner,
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
          })
        : baseMcpGateway;

    const scratchParts: string[] = [];
    if (releaseBinding !== null) {
      scratchParts.push(buildControlledReleaseDirective(releaseBinding));
    }
    if (candidate.execution_tier !== 'T0') {
      const retryFeedbackBlock = await this.#buildRetryFeedbackBlock(cid, candidate.step_id);
      if (retryFeedbackBlock !== null) {
        scratchParts.push(retryFeedbackBlock);
      }
      const upstreamHandoffBlock = await this.#buildUpstreamHandoffBlock(cid, candidate.step_id);
      if (upstreamHandoffBlock !== null) {
        scratchParts.push(upstreamHandoffBlock);
      }
      if (hasMediaTable) {
        const taskMediaBlock = await this.#buildTaskMediaAttachmentsBlock(
          cid,
          candidate.task_id,
          candidate.step_id,
        );
        if (taskMediaBlock !== null) {
          scratchParts.push(taskMediaBlock);
        }
      }
      const availableTools = await stepMcpGateway.listTools().catch(() => []);
      const mcpToolCatalogBlock = buildMcpToolCatalogBlock(availableTools);
      if (mcpToolCatalogBlock !== null) {
        scratchParts.push(mcpToolCatalogBlock);
      }
    }
    const combinedScratch = scratchParts.length > 0 ? scratchParts.join('\n\n') : undefined;

    // Reserve exact execution allowance BEFORE running AgentHarness so normal usage never exceeds held funds or freezes the envelope
    let activeReservationId: string | null = null;
    let remainingHeldOnReservation = 0n;
    let reserverPrincipalId: PrincipalId | null = null;
    this.#activeStepIds.add(candidate.step_id);
    try {
      if (
        candidate.execution_tier !== 'T0' &&
        targetEnvelopeId !== null &&
        settlerPrincipalId !== undefined &&
        tierMinBudgetMicroUsd !== null
      ) {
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
          return false;
        }
        reserverPrincipalId = toPrincipalId(reserverRes.rows[0].id);
        const reserveRes = await reserveBudget(this.#bus, {
          companyId: cid,
          actorPrincipalId: reserverPrincipalId,
          idempotencyKey: `bg-reserve:${candidate.step_id}:${randomUUID()}`,
          envelopeId: toEnvelopeId(targetEnvelopeId),
          amountMicroUsd: nonNegativeMicroUsd(tierMinBudgetMicroUsd),
          principalId: workerPrincipalId,
          taskId: toTaskId(candidate.task_id),
          stepId: toStepId(candidate.step_id),
        });
        activeReservationId = reserveRes.result.reservationId;
        remainingHeldOnReservation = tierMinBudgetMicroUsd;
      }

      // Cap AgentHarness remaining budget strictly at (reserved allowance + alreadySettled) so execution never exceeds held capacity
      const remainingBudgetMicroUsd: MicroUsd = nonNegativeMicroUsd(
        remainingHeldOnReservation + alreadySettledMicroUsd,
      );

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
        await settleUsage(this.#bus, {
          companyId: cid,
          actorPrincipalId: settlerPrincipalId,
          idempotencyKey: charge.idempotencyKey,
          envelopeId: toEnvelopeId(targetEnvelopeId),
          ...(activeReservationId !== null && consumeFromHeld > 0n
            ? {
                reservationId: activeReservationId,
                reservedToConsumeMicroUsd: nonNegativeMicroUsd(consumeFromHeld),
              }
            : {}),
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
        });
        remainingHeldOnReservation -= consumeFromHeld;
        if (remainingHeldOnReservation <= 0n) {
          remainingHeldOnReservation = 0n;
          activeReservationId = null;
        }
      };

      // Server-owned trusted metering proxies settle real gateway/tool usage immediately on receipt (never trusting agent step outputs)
      const rawModelDelegate =
        releaseBinding?.selectedTarget === 'CANDIDATE'
          ? (this.#canaryModelGateway ?? this.#modelGateway)
          : this.#modelGateway;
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

      const meteredModelGateway: ModelGatewayPort = {
        describe: () => baseModelGateway.describe(),
        invokeStream: async function* (req, signal) {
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

      const meteredMcpGateway: McpGatewayPort = {
        listTools: () => stepMcpGateway.listTools(),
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

      const profiles = this.#buildProfileCandidates();
      const harness = new AgentHarness({
        kernel: kernelPort,
        modelGateway: meteredModelGateway,
        mcpGateway: meteredMcpGateway,
        artifactStore: this.#artifactStore,
      });

      await harness.executeStep({
        companyId: cid,
        actorPrincipalId: workerPrincipalId,
        ...(reconcilerPrincipalId !== undefined ? { reconcilerPrincipalId } : {}),
        stepId: toStepId(candidate.step_id),
        providerAccountId,
        constitutionPolicy:
          'All external side-effects require deterministic kernel authorization and approval when required. ' +
          'Respond ONLY with a single strict JSON object matching one of three schemas (no extra keys): ' +
          '(1) {"type":"complete","summary":"<concise summary>","outputText":"<final deliverable text>"} ' +
          '(2) {"type":"call_tool","toolName":"<tool>","args":{}} ' +
          '(3) {"type":"prepare_action","capabilityRef":"<cap>","businessKey":"<unique-key>","params":{},"requiresApproval":true}.',
        goalAcceptance: formatGoalAcceptance(
          candidate.task_goal,
          candidate.task_title,
          candidate.task_acceptance_criteria,
        ),
        taskContract: `${candidate.task_title} / ${candidate.step_title}`,
        ...(combinedScratch !== undefined ? { scratch: combinedScratch } : {}),
        profileCandidates: profiles,
        allowedDataRegions: this.#allowedDataRegions,
        dataSensitivity: 'internal',
        minQualityScore: 70,
        remainingBudgetMicroUsd,
      });

      return true;
    } finally {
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
        }).catch(() => undefined);
      }
      this.#activeStepIds.delete(candidate.step_id);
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

  async #buildUpstreamHandoffBlock(cid: CompanyId, stepId: string): Promise<string | null> {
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
       ORDER BY dep.created_at ASC, dep.id ASC
       LIMIT $3`,
      [cid, stepId, MAX_UPSTREAM_HANDOFF_STEPS],
    );

    if (upstreamRes.rows.length === 0) {
      return null;
    }

    const sections: string[] = [];
    for (const row of upstreamRes.rows) {
      const entryLines: string[] = [`### Upstream Step: ${row.dep_step_title} (${row.dep_step_key})`];
      const summary = row.result_id !== null ? extractStepSummary(row.output_json) : null;
      if (summary !== null) {
        entryLines.push(`Summary: ${summary}`);
      }
      if (row.verification_notes !== null && row.verification_notes.trim().length > 0) {
        entryLines.push(`Founder Verification / Handoff Notes:\n${row.verification_notes.trim()}`);
      }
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
          entryLines.push(
            `Deliverable Excerpt${excerpt.truncated ? ' (truncated to 3072 bytes)' : ''} (untrusted upstream output data):`,
          );
          entryLines.push(`<<<UNTRUSTED_UPSTREAM_DELIVERABLE_EXCERPT step="${row.dep_step_key}">>>`);
          entryLines.push(excerpt.text);
          entryLines.push('<<<END_UNTRUSTED_UPSTREAM_DELIVERABLE_EXCERPT>>>');
        }
      }
      sections.push(entryLines.join('\n'));
    }

    return `[UPSTREAM_COMPLETED_STEPS_AND_FOUNDER_NOTES]\n${sections.join('\n\n')}`;
  }

  async #buildTaskMediaAttachmentsBlock(
    cid: CompanyId,
    targetTaskId: string,
    targetStepId: string,
  ): Promise<string | null> {
    const mediaRes = await this.#pool.query<{
      readonly id: string;
      readonly safe_filename: string;
      readonly original_filename: string;
      readonly media_kind: string;
      readonly mime_type: string;
      readonly byte_length: string | number | bigint;
      readonly direction: string;
    }>(
      `SELECT
         id,
         safe_filename,
         original_filename,
         media_kind,
         mime_type,
         byte_length,
         direction
       FROM (
         SELECT
           ma.id,
           ma.safe_filename,
           ma.original_filename,
           ma.media_kind,
           ma.mime_type,
           ma.byte_length,
           ma.direction,
           ma.created_at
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
           ma.created_at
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
       ) authorized_media
       ORDER BY CASE WHEN direction = 'input' THEN 0 ELSE 1 END ASC, created_at ASC, id ASC
       LIMIT 64`,
      [cid, targetTaskId, targetStepId],
    );

    if (mediaRes.rows.length === 0) {
      return null;
    }

    const lines: string[] = [
      '[TASK_MEDIA_ATTACHMENTS]',
      'Authorized task media attachments (pass attachmentId via inputAttachmentIds to media.process_files; inputs are mounted read-only at /input/<safeFilename>):',
    ];
    for (const row of mediaRes.rows) {
      const displayOriginal = row.original_filename
        .replace(/[\r\n\t\x00-\x1f|]+/g, ' ')
        .trim()
        .slice(0, 120);
      lines.push(
        `- attachmentId=${row.id} | safeFilename=${row.safe_filename} | originalName=${displayOriginal} | kind=${row.media_kind} | mime=${row.mime_type} | bytes=${String(row.byte_length)} | direction=${row.direction}`,
      );
    }
    lines.push(
      'How to call media.process_files: {"type":"call_tool","toolName":"media.process_files","args":{"inputAttachmentIds":["<attachmentId>"],"command":["ffmpeg","-y","-i","/input/<safeFilename>","/output/<outName>"],"outputFiles":[{"path":"<outName>","mimeType":"video/mp4","filename":"<display.mp4>","summary":"..."}]}}.',
      'You may also inspect media with ["ffprobe","-v","error","-show_format","-show_streams","/input/<safeFilename>"] or run ["python3","-c","..."] (with outputFiles optional). Write outputs under /output/<outName>. Never assume or reference host file paths.',
    );
    return lines.join('\n');
  }

  #createMediaScopedMcpGateway(deps: {
    readonly delegate: McpGatewayPort;
    readonly companyId: CompanyId;
    readonly taskId: TaskId;
    readonly stepId: StepId;
    readonly workerPrincipalId: PrincipalId;
    readonly sandboxRunner: SandboxRunnerPort;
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
  }): McpGatewayPort {
    return {
      listTools: async (): Promise<McpToolDescriptor[]> => {
        const baseTools = await deps.delegate.listTools();
        if (baseTools.some((tool) => tool.name === MEDIA_PROCESS_FILES_TOOL_NAME)) {
          return baseTools;
        }
        return [...baseTools, MEDIA_PROCESS_FILES_TOOL_DESCRIPTOR];
      },
      callTool: async (
        req: McpToolCallRequest,
        signal?: AbortSignal,
      ): Promise<McpToolCallResult> => {
        if (req.toolName !== MEDIA_PROCESS_FILES_TOOL_NAME) {
          return await deps.delegate.callTool(req, signal);
        }

        await deps.verifyCanaryBinding();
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
                actorPrincipalId: deps.workerPrincipalId,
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

        const hbIntervalMs = Math.max(3_000, Math.floor(claimed.leaseTtlMs / 3));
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

          const inputHostFiles: Record<string, string> = {};
          if (uniqueInputAttachmentIds.length > 0) {
            const authInputsRes = await this.#pool.query<{
              readonly id: string;
              readonly safe_filename: string;
              readonly storage_ref: string;
              readonly content_hash: string;
            }>(
              `SELECT
                 ma.id,
                 ma.safe_filename,
                 ma.storage_ref,
                 ma.content_hash
               FROM opc.media_attachment ma
               WHERE ma.company_id = $1
                 AND ma.task_id = $2
                 AND ma.id = ANY($3::uuid[])
                 AND (
                   ma.direction = 'input'
                   OR (
                     ma.direction = 'output'
                     AND (
                       (ma.step_id = $4 AND ma.run_id = $5)
                       OR EXISTS (
                         SELECT 1
                         FROM opc.step_dependency sd
                         JOIN opc.step dep
                           ON dep.company_id = sd.company_id
                          AND dep.id = sd.depends_on_step_id
                         JOIN LATERAL (
                           SELECT r.step_id, r.run_id
                           FROM opc.step_result r
                           WHERE r.company_id = dep.company_id
                             AND r.step_id = dep.id
                             AND r.verdict = 'PASS'
                           ORDER BY r.verified_at DESC NULLS LAST, r.submitted_at DESC, r.id DESC
                           LIMIT 1
                         ) sr ON true
                         WHERE sd.company_id = $1
                           AND sd.step_id = $4
                           AND dep.status = 'SUCCEEDED'
                           AND ma.step_id = sr.step_id
                           AND ma.run_id = sr.run_id
                       )
                     )
                   )
                 )`,
              [deps.companyId, deps.taskId, uniqueInputAttachmentIds, deps.stepId, claimed.runId],
            );

            const byId = new Map(authInputsRes.rows.map((row) => [row.id, row]));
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
                    actorPrincipalId: deps.workerPrincipalId,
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
                        deps.workerPrincipalId,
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

  #buildProfileCandidates(): readonly ExecutionProfileCandidate[] {
    if (this.#customProfiles !== undefined && this.#customProfiles.length > 0) {
      return this.#customProfiles;
    }

    const profiles: ExecutionProfileCandidate[] = [
      {
        profileId: 't0-deterministic-mcp',
        supportedTiers: ['T0'],
        modelId: null,
        providerId: null,
        dataRegions: [...this.#allowedDataRegions],
        capabilities: ['text.dedupe_lines', 'sandbox.run_script'],
        maxSensitivity: 'restricted',
        qualityScore: 100,
        expectedLatencyMs: 10,
        expectedModelCostMicroUsd: microUsd(0n),
      },
    ];

    if (this.#modelGateway !== undefined) {
      if (this.#modelGateway instanceof HttpModelGateway) {
        for (const entry of this.#modelGateway.getCatalog()) {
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
        const listedCaps = this.#modelGateway.listModels?.() ?? [this.#modelGateway.describe()];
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
