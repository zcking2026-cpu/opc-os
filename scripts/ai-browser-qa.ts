import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createKernelRuntimePort } from '../apps/server/src/app.js';
import {
  HttpModelGateway,
  MAGPIE_CODEX_MODELS,
  buildPricingMapFromCatalog,
  type ExternalMcpImageCapture,
  type McpToolDescriptor,
  type ModelCapabilities,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
} from '../packages/gateway/src/index.js';
import { createTask, openEnvelope, transitionTask } from '../packages/kernel/src/index.js';
import { AgentHarness, type ExecutionProfileCandidate } from '../packages/runtime/src/index.js';
import { OpcError, nonNegativeMicroUsd, orgId } from '../packages/shared/src/index.js';
import {
  startIsolatedOpcBrowserApp,
  type IsolatedOpcBrowserApp,
} from '../tests/browser/fixtures/opc-test-app.js';
import {
  MAX_IMAGE_INPUT_TOKENS_PER_IMAGE,
  MeteredLiveQaModelGateway,
  RecordingMcpGateway,
  buildHermeticPlaywrightMcpConfig,
  createLiveVisionPrepareModelRequest,
  resolveProviderInjectedInputTokenBound,
  type LiveVisionImageAttachment,
  type RecordedMcpCallEntry,
} from '../tests/browser/fixtures/playwright-mcp-launch.js';
import {
  AI_QA_GOAL_IDS,
  AI_QA_GOALS,
  ALL_AI_QA_GOAL_IDS,
  ALL_NAMED_QA_ROUTES,
  CORE_AI_QA_GOAL_IDS,
  DEEP_AI_QA_GOAL_IDS,
  buildQaMcpIsolationPolicy,
  computeNormalizedMainContentHash,
  createPostClaimWorkerTicker,
  createScopedExternalMcpFetchFn,
  extractDialogSnapshotLines,
  extractMainViewSnapshotLines,
  formatAll16RoutesMentalMapForPrompt,
  hasValidCanonicalHashRouteShape,
  parseRouterFaithfulPageIdentity,
  startEphemeralLoopbackMcpServer,
  verifyGoalADeliverablesPreviewControlsUi,
  verifyGoalCApprovalHistoryUi,
  verifyGoalEFixSurfacesUi,
  verifyGoalFEvolutionEmptyGuidanceUi,
  verifyGoalHStateAndUi,
  verifyGoalIRecoveryStateAndUi,
  verifyGoalJStateAndUi,
  verifyGoalKStateAndUi,
  verifyObservedRouteMainContent,
  type AiQaGoalDefinition,
  type AiQaGoalId,
  type AiQaGoalVerificationResult,
  type CoreAiQaGoalId,
  type DeepAiQaGoalId,
  type ObservedQaRouteId,
  type ObservedRouteMainContentVerification,
  type ParsedRouterPageIdentity,
  type PostClaimWorkerTickerHandle,
  type QaNamedRouteDescriptor,
} from './ai-browser-qa-goals.js';

export {
  AI_QA_GOAL_IDS,
  AI_QA_GOALS,
  ALL_AI_QA_GOAL_IDS,
  ALL_NAMED_QA_ROUTES,
  CORE_AI_QA_GOAL_IDS,
  DEEP_AI_QA_GOAL_IDS,
  buildQaMcpIsolationPolicy,
  computeNormalizedMainContentHash,
  createPostClaimWorkerTicker,
  createScopedExternalMcpFetchFn,
  extractDialogSnapshotLines,
  extractMainViewSnapshotLines,
  formatAll16RoutesMentalMapForPrompt,
  hasValidCanonicalHashRouteShape,
  parseRouterFaithfulPageIdentity,
  startEphemeralLoopbackMcpServer,
  verifyGoalADeliverablesPreviewControlsUi,
  verifyGoalCApprovalHistoryUi,
  verifyGoalEFixSurfacesUi,
  verifyGoalFEvolutionEmptyGuidanceUi,
  verifyGoalHStateAndUi,
  verifyGoalIRecoveryStateAndUi,
  verifyGoalJStateAndUi,
  verifyGoalKStateAndUi,
  verifyObservedRouteMainContent,
  type AiQaGoalDefinition,
  type AiQaGoalId,
  type AiQaGoalVerificationResult,
  type CoreAiQaGoalId,
  type DeepAiQaGoalId,
  type ObservedQaRouteId,
  type ObservedRouteMainContentVerification,
  type ParsedRouterPageIdentity,
  type PostClaimWorkerTickerHandle,
  type QaNamedRouteDescriptor,
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

/**
 * Computes a lowercase 64-hex SHA-256 digest for PNG capture bytes.
 */
export function computePngSha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface AiBrowserQaFinding {
  readonly id: string;
  readonly page: string;
  readonly viewport: string;
  readonly criterion: string;
  readonly severity: 'P0' | 'P1' | 'P2' | 'P3';
  readonly summary: string;
  readonly userAction?: string;
  readonly expectedBehavior?: string;
  readonly actualBehavior?: string;
  readonly evidenceCallIds: readonly string[];
  readonly snapshotCallId?: string | null;
  readonly screenshotCallId?: string | null;
  readonly screenshotSha256?: string | null;
  readonly screenshotPath: string | null;
}

export interface ReviewedQaFinding extends AiBrowserQaFinding {
  readonly userAction: string;
  readonly expectedBehavior: string;
  readonly actualBehavior: string;
  readonly snapshotCallId: string;
  readonly screenshotCallId: string;
  readonly screenshotSha256: string;
  readonly screenshotPath: string;
  readonly findingKind: 'interactive' | 'static-observation';
  readonly verificationSummary: string;
}

export interface NeedsHumanReviewQaFinding {
  readonly index: number;
  readonly finding: AiBrowserQaFinding & {
    readonly userAction: string;
    readonly expectedBehavior: string;
    readonly actualBehavior: string;
    readonly snapshotCallId: string;
    readonly screenshotCallId: string;
    readonly screenshotSha256: string;
    readonly screenshotPath: string;
  };
  readonly findingKind: 'interactive' | 'static-observation';
  readonly humanReviewReasons: readonly string[];
}

export interface RejectedQaFinding {
  readonly index: number;
  readonly findingId: string | null;
  readonly rawCandidate: unknown;
  readonly rejectionReasons: readonly string[];
}

export interface QaFindingReviewReport {
  readonly reviewerType: 'deterministic-evidence-auditor';
  readonly totalCandidates: number;
  readonly verifiedFindings: readonly ReviewedQaFinding[];
  readonly needsHumanReviewFindings: readonly NeedsHumanReviewQaFinding[];
  readonly rejectedFindings: readonly RejectedQaFinding[];
}

export interface SavedQaScreenshot {
  readonly callId: string;
  readonly path: string;
  readonly byteLength: number;
  readonly mimeType?: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly sha256?: string;
}

export interface ObservedVisitedPage {
  readonly routeId?: ObservedQaRouteId;
  readonly pageKey?: string;
  readonly viewport?: string;
  readonly bindingConfidence?: 'bracketed' | 'single_sided' | 'unbound';
  readonly mainContentHash?: string;
  readonly url: string;
  readonly hashRoute: string;
  readonly title: string | null;
  readonly snapshotCallId: string;
  readonly screenshotCallId: string | null;
  readonly screenshotSha256?: string | null;
  readonly screenshotPath: string | null;
  readonly expectedRoute: string;
  readonly routeMatched: boolean;
  readonly contentVerified: boolean;
  readonly matchedLandmark: string | null;
}

export interface LiveQaGoalOutcome {
  readonly goalCompleted?: boolean;
  readonly goalSummary?: string;
  readonly stepsTaken?: readonly string[];
  readonly blockers?: readonly string[];
}

export interface AiBrowserQaRunResult {
  readonly mode: 'deterministic-snapshot' | 'live-multimodal';
  readonly modelId: string;
  readonly goalId?: AiQaGoalId;
  readonly goalPrompt: string;
  readonly harnessStatus: string;
  readonly stepResultId: string;
  readonly artifactId: string;
  readonly storageRef: string;
  readonly contentHash: string;
  readonly verifiedArtifactBytes: number;
  readonly visitedPages: readonly string[];
  readonly observedPages: readonly ObservedVisitedPage[];
  readonly toolCalls: readonly RecordedMcpCallEntry[];
  readonly savedScreenshots: readonly SavedQaScreenshot[];
  readonly findings: readonly AiBrowserQaFinding[];
  readonly verifiedFindings?: readonly ReviewedQaFinding[];
  readonly findingReview?: QaFindingReviewReport;
  readonly goalOutcome?: LiveQaGoalOutcome;
  readonly goalVerification?: AiQaGoalVerificationResult;
  readonly spendMicroUsd?: string;
  readonly billingUnresolved?: boolean;
  readonly spendCapExceeded?: boolean;
  readonly unboundScreenshotCallIds?: readonly string[];
  readonly ambiguousScreenshotCallIds?: readonly string[];
  readonly proxyStats: {
    readonly allowedCount: number;
    readonly deniedCount: number;
  };
  readonly tokenLeaked: boolean;
}

const VALID_QA_SEVERITIES = new Set<AiBrowserQaFinding['severity']>(['P0', 'P1', 'P2', 'P3']);
const DEFAULT_SCREENSHOT_TOOL_NAME = 'mcp.qa_browser.browser_take_screenshot';
const DEFAULT_SNAPSHOT_TOOL_NAME = 'mcp.qa_browser.browser_snapshot';

/**
 * Normalizes a filesystem path to portable POSIX-style forward slashes so emitted reports,
 * traces, and finding evidence remain cross-platform consistent.
 */
export function toPortablePath(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

interface TmpDirPrefixEntry {
  readonly prefix: string;
  readonly isFileUrl: boolean;
  readonly caseInsensitive: boolean;
}

function buildFileUrlPrefixesForPath(trimmedPath: string): readonly string[] {
  const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(trimmedPath);
  const isPosixAbs = trimmedPath.startsWith('/');
  const urls = new Set<string>();

  const addUrlWithDriveVariants = (rawHref: string): void => {
    const noTrailingSlash = rawHref.replace(/\/+$/, '');
    if (noTrailingSlash.length === 0) {
      return;
    }
    urls.add(noTrailingSlash);
    const driveMatch = noTrailingSlash.match(/^file:\/\/\/([A-Za-z])(:|%3[Aa])(\/.*)?$/);
    if (driveMatch) {
      const driveLetter = driveMatch[1]!;
      const rest = driveMatch[3] ?? '';
      const upper = driveLetter.toUpperCase();
      const lower = driveLetter.toLowerCase();
      urls.add(`file:///${upper}:${rest}`);
      urls.add(`file:///${lower}:${rest}`);
      urls.add(`file:///${upper}%3A${rest}`);
      urls.add(`file:///${lower}%3a${rest}`);
      urls.add(`file:///${upper}%3a${rest}`);
      urls.add(`file:///${lower}%3A${rest}`);
    }
  };

  if (isWindowsDrive) {
    const portable = toPortablePath(trimmedPath);
    if (process.platform === 'win32') {
      try {
        addUrlWithDriveVariants(pathToFileURL(trimmedPath).href);
        addUrlWithDriveVariants(pathToFileURL(`${trimmedPath}\\`).href);
      } catch {
        // Fall through to portable URL construction
      }
    } else {
      const drive = portable.slice(0, 2);
      const restPath = portable.slice(2);
      try {
        const posixHref = pathToFileURL(restPath.startsWith('/') ? restPath : `/${restPath}`).href;
        const encodedRest = posixHref.replace(/^file:\/\//, '');
        addUrlWithDriveVariants(`file:///${drive}${encodedRest}`);
      } catch {
        // Fall through to portable URL construction
      }
    }
    addUrlWithDriveVariants(`file:///${portable}`);
  } else if (isPosixAbs) {
    if (process.platform !== 'win32') {
      try {
        addUrlWithDriveVariants(pathToFileURL(trimmedPath).href);
        addUrlWithDriveVariants(pathToFileURL(`${trimmedPath}/`).href);
      } catch {
        // Fall through to WHATWG URL encoding
      }
    } else {
      try {
        const u = new URL('file:///');
        u.pathname = trimmedPath
          .replaceAll('%', '%25')
          .replaceAll('#', '%23')
          .replaceAll('?', '%3F');
        addUrlWithDriveVariants(u.href);
      } catch {
        // Ignore synthetic encoding errors
      }
    }
    addUrlWithDriveVariants(`file://${trimmedPath}`);
  } else {
    try {
      addUrlWithDriveVariants(pathToFileURL(trimmedPath).href);
    } catch {
      // Ignore synthetic path that cannot convert to file URL
    }
  }

  return [...urls];
}

function collectTmpDirPrefixes(tmpRootOverride?: string): readonly TmpDirPrefixEntry[] {
  const fileUrlEntries = new Map<string, TmpDirPrefixEntry>();
  const pathEntries = new Map<string, TmpDirPrefixEntry>();

  const registerEntry = (
    target: Map<string, TmpDirPrefixEntry>,
    prefix: string,
    isFileUrl: boolean,
    caseInsensitive: boolean,
  ): void => {
    const existing = target.get(prefix);
    if (!existing) {
      target.set(prefix, { prefix, isFileUrl, caseInsensitive });
    } else if (caseInsensitive && !existing.caseInsensitive) {
      target.set(prefix, { prefix, isFileUrl, caseInsensitive: true });
    }
  };

  const addCandidate = (rawPath: string): void => {
    const trimmed = rawPath.replace(/[\\/]+$/, '');
    if (trimmed.length === 0 || /^[A-Za-z]:$/.test(trimmed)) {
      return;
    }
    const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
    const caseInsensitive = process.platform === 'win32' || isWindowsDrive;

    for (const fileUrl of buildFileUrlPrefixesForPath(trimmed)) {
      registerEntry(fileUrlEntries, fileUrl, true, caseInsensitive);
    }

    registerEntry(pathEntries, trimmed, false, caseInsensitive);
    const portable = toPortablePath(trimmed);
    if (portable.length > 0) {
      registerEntry(pathEntries, portable, false, caseInsensitive);
    }
    if (trimmed.includes('\\')) {
      registerEntry(pathEntries, trimmed.replaceAll('\\', '\\\\'), false, caseInsensitive);
    }
  };

  const rawTmp = tmpRootOverride ?? tmpdir();
  addCandidate(rawTmp);

  const isNativePathStyle =
    tmpRootOverride === undefined ||
    (process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(rawTmp)) ||
    (process.platform !== 'win32' && rawTmp.startsWith('/'));

  if (isNativePathStyle) {
    addCandidate(resolve(rawTmp));
    try {
      addCandidate(realpathSync(rawTmp));
    } catch {
      // Ignore when tmpdir cannot be realpath-resolved
    }
  }

  const sortedUrls = [...fileUrlEntries.values()].sort(
    (a, b) => b.prefix.length - a.prefix.length,
  );
  const sortedPaths = [...pathEntries.values()].sort((a, b) => b.prefix.length - a.prefix.length);
  return [...sortedUrls, ...sortedPaths];
}

/**
 * Replaces host `os.tmpdir()` path prefixes (including percent-encoded `file:///` URLs) with
 * `<TMPDIR>` so serialized QA traces, summaries, and finding ledgers never leak local
 * workstation temporary directories into committed evidence.
 */
export function sanitizeTmpDirPaths(text: string, tmpRootOverride?: string): string {
  if (text.length === 0) {
    return text;
  }
  const prefixes = collectTmpDirPrefixes(tmpRootOverride);
  if (prefixes.length === 0) {
    return text;
  }
  let sanitized = text;
  for (const entry of prefixes) {
    const flags = entry.caseInsensitive ? 'gi' : 'g';
    if (entry.isFileUrl) {
      const trailingSlashPattern = new RegExp(
        `(^|[\\s"'(\\[=\`,;:])(${escapeRegExp(`${entry.prefix}/`)})(?=$|[\\s"')\\]\`,;:?&#])`,
        flags,
      );
      sanitized = sanitized.replace(trailingSlashPattern, '$1<TMPDIR>');

      const urlPattern = new RegExp(
        `(^|[\\s"'(\\[=\`,;:])(${escapeRegExp(entry.prefix)})(?=[/\\\\?&#]|$|[\\s"')\\]\`,;:])`,
        flags,
      );
      sanitized = sanitized.replace(urlPattern, '$1<TMPDIR>');
    } else {
      const pattern = new RegExp(
        `(^|file:\\/\\/\\/?|[\\s"'(\\[=\`,;:])(${escapeRegExp(entry.prefix)})(?=[/\\\\]|$|[\\s"')\\]\`,;:])`,
        flags,
      );
      sanitized = sanitized.replace(pattern, '$1<TMPDIR>');
    }
  }
  return sanitized;
}

function sanitizeReportValue<T>(value: T): T {
  if (typeof value === 'string') {
    return sanitizeTmpDirPaths(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeReportValue(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (entry !== undefined) {
          out[key] = sanitizeReportValue(entry);
        }
      }
      return out as T;
    }
  }
  return value;
}

function toPortableReportPath(baseDir: string, filePath: string): string {
  const rel = relative(baseDir, filePath);
  if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) {
    return toPortablePath(rel);
  }
  return sanitizeTmpDirPaths(toPortablePath(filePath));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function truncateSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function compactSchemaNode(schema: unknown, depth: number): Record<string, unknown> {
  if (!isPlainRecord(schema) || depth > 5) {
    return {};
  }
  const out: Record<string, unknown> = {};
  if (typeof schema['type'] === 'string' || Array.isArray(schema['type'])) {
    out['type'] = schema['type'];
  }
  if (typeof schema['description'] === 'string' && schema['description'].trim().length > 0) {
    out['description'] = truncateSingleLine(schema['description'], 100);
  }
  if (Array.isArray(schema['enum']) && schema['enum'].length > 0) {
    out['enum'] = schema['enum'];
  }
  if (typeof schema['minimum'] === 'number') {
    out['minimum'] = schema['minimum'];
  }
  if (typeof schema['maximum'] === 'number') {
    out['maximum'] = schema['maximum'];
  }
  if (typeof schema['minItems'] === 'number') {
    out['minItems'] = schema['minItems'];
  }
  if (typeof schema['minLength'] === 'number') {
    out['minLength'] = schema['minLength'];
  }
  if (Array.isArray(schema['required'])) {
    const reqKeys = schema['required'].filter((k): k is string => typeof k === 'string');
    if (reqKeys.length > 0) {
      out['required'] = reqKeys;
    }
  }
  if (isPlainRecord(schema['properties'])) {
    const compactedProps: Record<string, unknown> = {};
    for (const key of Object.keys(schema['properties']).sort()) {
      compactedProps[key] = compactSchemaNode(schema['properties'][key], depth + 1);
    }
    out['properties'] = compactedProps;
  }
  if (isPlainRecord(schema['items'])) {
    out['items'] = compactSchemaNode(schema['items'], depth + 1);
  }
  for (const unionKey of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(schema[unionKey]) && schema[unionKey].length > 0) {
      out[unionKey] = schema[unionKey].map((branch) => compactSchemaNode(branch, depth + 1));
    }
  }
  return out;
}

/**
 * Produces a compact, deterministic JSON representation of discovered MCP tool descriptors
 * (name, concise description, and compacted `inputSchema` preserving `required` and `properties`)
 * suitable for injection into the live model `taskContract` without bloating prompt tokens.
 */
export function formatDiscoveredToolDescriptorsForPrompt(
  tools: readonly McpToolDescriptor[],
): string {
  const compacted = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((tool) => ({
      name: tool.name,
      description: truncateSingleLine(tool.description, 160),
      inputSchema: compactSchemaNode(tool.inputSchema, 0),
    }));
  return JSON.stringify(compacted);
}

export interface ResolvedLiveQaConfig {
  readonly enabled: boolean;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly modelId?: string;
}

/**
 * Resolves live multimodal QA mode & validates provider endpoint, credentials, and catalog model
 * fail-closed BEFORE any fixture or browser process is launched.
 *
 * Supported live configuration (paired with the Magpie Codex catalog `MAGPIE_CODEX_MODELS`):
 * - `OPC_AI_QA_LIVE=1` (or CLI `--live` / `options.liveVision = true`)
 * - `OPC_MODEL_BASE_URL` (REQUIRED, e.g. `http://127.0.0.1:3425/v1` for local Magpie; never
 *   silently defaults to a public third-party API endpoint so local credentials cannot leak)
 * - `OPC_MODEL_API_KEY` (or `OPENAI_API_KEY`)
 * - `OPC_AI_QA_MODEL` (optional, default `codex/gpt-6.2-sol`, must exist in `MAGPIE_CODEX_MODELS`)
 *
 * Never logs or embeds credential values in errors.
 */
export function resolveLiveQaConfig(
  options: Pick<RunAiBrowserQaOptions, 'liveVision' | 'liveModelBaseUrl' | 'liveModelId'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedLiveQaConfig {
  const envFlag = env['OPC_AI_QA_LIVE']?.trim().toLowerCase();
  const useLiveVision =
    options.liveVision === true ||
    (options.liveVision !== false && (envFlag === '1' || envFlag === 'true'));

  if (!useLiveVision) {
    return { enabled: false };
  }

  const opcKey = env['OPC_MODEL_API_KEY']?.trim() ?? '';
  const openaiKey = env['OPENAI_API_KEY']?.trim() ?? '';
  const apiKey = opcKey.length > 0 ? opcKey : openaiKey;

  if (apiKey.length === 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live AI Browser QA mode was explicitly requested, but no non-empty API key is configured. Set OPC_MODEL_API_KEY or OPENAI_API_KEY alongside explicit OPC_MODEL_BASE_URL (e.g. http://127.0.0.1:3425/v1 for Magpie; refusing silent fallback to deterministic mode).',
      {
        requiredEnvVars: ['OPC_MODEL_API_KEY', 'OPENAI_API_KEY', 'OPC_MODEL_BASE_URL'],
      },
    );
  }

  const baseUrl =
    options.liveModelBaseUrl?.trim() || env['OPC_MODEL_BASE_URL']?.trim() || '';
  if (baseUrl.length === 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live AI Browser QA mode uses the Magpie model catalog (default model: codex/gpt-6.2-sol) and requires an explicit OPC_MODEL_BASE_URL (e.g. http://127.0.0.1:3425/v1). Refusing to default to a public OpenAI endpoint so credentials cannot be sent to the wrong provider.',
      {
        requiredEnvVars: ['OPC_MODEL_BASE_URL'],
        exampleBaseUrl: 'http://127.0.0.1:3425/v1',
        defaultModel: 'codex/gpt-6.2-sol',
      },
    );
  }

  let parsedBaseUrl: URL;
  try {
    parsedBaseUrl = new URL(baseUrl);
  } catch {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live AI Browser QA OPC_MODEL_BASE_URL is not a valid URL: "${baseUrl}". Expected an http(s) endpoint such as http://127.0.0.1:3425/v1.`,
      { requiredEnvVars: ['OPC_MODEL_BASE_URL'] },
    );
  }
  if (parsedBaseUrl.protocol !== 'http:' && parsedBaseUrl.protocol !== 'https:') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live AI Browser QA OPC_MODEL_BASE_URL must use http: or https: protocol (received "${parsedBaseUrl.protocol}").`,
      { requiredEnvVars: ['OPC_MODEL_BASE_URL'] },
    );
  }

  const modelId =
    options.liveModelId?.trim() || env['OPC_AI_QA_MODEL']?.trim() || 'codex/gpt-6.2-sol';
  const supportedModels = MAGPIE_CODEX_MODELS.map((m) => m.modelId);
  if (!supportedModels.includes(modelId)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live AI Browser QA model "${modelId}" is not in the configured Magpie catalog (${supportedModels.join(', ')}).`,
      { modelId, supportedModels },
    );
  }

  return {
    enabled: true,
    apiKey,
    baseUrl,
    modelId,
  };
}

export interface BoundQaScreenshot {
  readonly callId: string;
  readonly path: string;
  readonly byteLength: number;
  readonly mimeType: 'image/png';
  readonly sha256?: string;
  readonly url: string;
  readonly hashRoute: string;
  readonly pageKey: string;
  readonly routeId: ObservedQaRouteId | null;
  readonly title: string | null;
  readonly viewport: string;
  readonly snapshotCallId: string;
  readonly mainContentHash: string;
  readonly bindingConfidence: 'bracketed' | 'single_sided';
  readonly contentVerified: boolean;
  readonly matchedLandmark: string | null;
  readonly snapshotText: string;
}

export interface CorrelateLiveObservationsInput {
  readonly recordedCalls: readonly RecordedMcpCallEntry[];
  readonly savedScreenshots: readonly SavedQaScreenshot[];
  readonly defaultViewport?: string;
  readonly expectedSnapshotToolName?: string;
  readonly expectedScreenshotToolName?: string;
  readonly requireBracketedScreenshots?: boolean;
}

export interface CorrelateLiveObservationsResult {
  readonly observedPages: readonly ObservedVisitedPage[];
  readonly boundScreenshotsByCallId: ReadonlyMap<string, BoundQaScreenshot>;
  readonly unboundScreenshotCallIds: readonly string[];
  readonly ambiguousScreenshotCallIds: readonly string[];
}

const EPOCH_INCREMENTING_REMOTE_TOOLS = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_resize',
  'browser_wait_for',
]);

function extractRemoteToolSuffix(toolName: string): string {
  const dotIdx = toolName.lastIndexOf('.');
  return dotIdx >= 0 ? toolName.slice(dotIdx + 1) : toolName;
}

function normalizeViewportLabel(raw: string): string {
  const match = /^(\d+)\s*[xX]\s*(\d+)$/.exec(raw.trim());
  if (match === null) {
    return raw.trim().toLowerCase();
  }
  return `${Number(match[1])}x${Number(match[2])}`;
}

/**
 * Conservatively correlates recorded MCP snapshots and verified PNG screenshots across
 * chronological `stateEpoch`s and `currentViewport`s:
 * - Increments `stateEpoch` on EVERY mutating, navigation, wait, resize, or errored/rejected call.
 * - Verifies bracketed stability via automatic pre/post snapshot probes on `browser_take_screenshot`
 *   (Case 1) or explicit same-epoch pre/post `browser_snapshot` calls (Case 2), checking BOTH
 *   exact `pageKey` AND `computeNormalizedMainContentHash` (catching same-route async drift).
 * - Never shares a screenshot across pages, tasks, or epochs, and never borrows `firstPngShot`.
 */
export function correlateLiveObservedPagesAndScreenshots(
  input: CorrelateLiveObservationsInput,
): CorrelateLiveObservationsResult {
  const expectedSnapshotToolName = input.expectedSnapshotToolName ?? DEFAULT_SNAPSHOT_TOOL_NAME;
  const expectedScreenshotToolName =
    input.expectedScreenshotToolName ?? DEFAULT_SCREENSHOT_TOOL_NAME;
  const requireBracketed = input.requireBracketedScreenshots === true;

  const verifiedPngByCallId = new Map<string, SavedQaScreenshot & { readonly mimeType: 'image/png' }>();
  for (const shot of input.savedScreenshots) {
    if (
      shot.mimeType === 'image/png' &&
      shot.byteLength > 0 &&
      isNonEmptyTrimmedString(shot.path) &&
      shot.path.toLowerCase().endsWith('.png') &&
      !verifiedPngByCallId.has(shot.callId)
    ) {
      verifiedPngByCallId.set(shot.callId, { ...shot, mimeType: 'image/png' });
    }
  }

  interface ExplicitSnapshotRecord {
    readonly callIndex: number;
    readonly callId: string;
    readonly epoch: number;
    readonly viewport: string;
    readonly url: string;
    readonly hashRoute: string;
    readonly pageKey: string;
    readonly routeId: ObservedQaRouteId | null;
    readonly title: string | null;
    readonly mainContentHash: string;
    readonly contentVerified: boolean;
    readonly matchedLandmark: string | null;
    readonly outputText: string;
    boundScreenshotCallId: string | null;
    boundScreenshotSha256: string | null;
    boundScreenshotPath: string | null;
    bindingConfidence: 'bracketed' | 'single_sided' | 'unbound';
  }

  interface ScreenshotCandidateRecord {
    readonly callIndex: number;
    readonly call: RecordedMcpCallEntry;
    readonly epoch: number;
    readonly viewport: string;
  }

  interface SynthesizedPageRecord {
    readonly callIndex: number;
    readonly page: ObservedVisitedPage;
  }

  const explicitSnapshots: ExplicitSnapshotRecord[] = [];
  const screenshotCandidates: ScreenshotCandidateRecord[] = [];
  const synthesizedPages: SynthesizedPageRecord[] = [];

  let currentViewport = normalizeViewportLabel(input.defaultViewport ?? '1440x900');
  let stateEpoch = 0;

  for (let idx = 0; idx < input.recordedCalls.length; idx += 1) {
    const call = input.recordedCalls[idx]!;
    const failedOrRejected = call.rejectedByPolicy || call.outerIsError || call.remoteIsError;
    const remoteName = extractRemoteToolSuffix(call.toolName);

    if (failedOrRejected) {
      stateEpoch += 1;
      continue;
    }

    if (remoteName === 'browser_resize') {
      stateEpoch += 1;
      const width = call.arguments['width'];
      const height = call.arguments['height'];
      if (
        typeof width === 'number' &&
        Number.isFinite(width) &&
        width > 0 &&
        typeof height === 'number' &&
        Number.isFinite(height) &&
        height > 0
      ) {
        currentViewport = `${Math.round(width)}x${Math.round(height)}`;
      }
      continue;
    }

    if (EPOCH_INCREMENTING_REMOTE_TOOLS.has(remoteName)) {
      stateEpoch += 1;
      continue;
    }

    if (call.toolName === expectedSnapshotToolName) {
      const info = parseSnapshotPageInfo(call.outputText);
      if (info !== null) {
        const identity = parseRouterFaithfulPageIdentity(info.url);
        const mainContentHash = isNonEmptyTrimmedString(call.snapshotContentHash)
          ? call.snapshotContentHash.trim()
          : computeNormalizedMainContentHash(call.outputText);
        const mainCheck =
          identity.routeId !== null
            ? verifyObservedRouteMainContent(identity.routeId, call.outputText)
            : null;
        explicitSnapshots.push({
          callIndex: idx,
          callId: call.callId,
          epoch: stateEpoch,
          viewport: currentViewport,
          url: info.url,
          hashRoute: identity.hashRoute,
          pageKey: identity.pageKey,
          routeId: identity.routeId,
          title: info.title,
          mainContentHash,
          contentVerified:
            mainCheck !== null ? mainCheck.verified : call.outputText.trim().length > 0,
          matchedLandmark: mainCheck !== null ? mainCheck.matchedLandmark : null,
          outputText: call.outputText,
          boundScreenshotCallId: null,
          boundScreenshotSha256: null,
          boundScreenshotPath: null,
          bindingConfidence: 'unbound',
        });
      }
      continue;
    }

    if (call.toolName === expectedScreenshotToolName) {
      screenshotCandidates.push({
        callIndex: idx,
        call,
        epoch: stateEpoch,
        viewport: currentViewport,
      });
    }
  }

  const boundScreenshotsByCallId = new Map<string, BoundQaScreenshot>();
  const unboundScreenshotCallIds: string[] = [];
  const ambiguousScreenshotCallIds: string[] = [];

  for (const shot of screenshotCandidates) {
    const savedPng = verifiedPngByCallId.get(shot.call.callId);
    if (savedPng === undefined) {
      unboundScreenshotCallIds.push(shot.call.callId);
      continue;
    }

    const portablePath = toPortablePath(savedPng.path);
    const autoBracketAttempted = shot.call.autoBracketAttempted === true;
    const hasPreProbe = isNonEmptyTrimmedString(shot.call.preScreenshotSnapshotText);
    const hasPostProbe = isNonEmptyTrimmedString(shot.call.postScreenshotSnapshotText);

    // Case 1: Automatic internal pre/post bracketed snapshot probes captured on RecordingMcpGateway
    // (or synthetic records carrying inline probes).
    // Whenever autoBracketAttempted === true, BOTH probes must be present and valid; if either
    // probe failed or returned empty, fail closed as unbracketed (NEVER fall through to Case 2).
    if (autoBracketAttempted || hasPreProbe || hasPostProbe) {
      if (!hasPreProbe || !hasPostProbe) {
        unboundScreenshotCallIds.push(shot.call.callId);
        continue;
      }
      const preText = shot.call.preScreenshotSnapshotText!;
      const postText = shot.call.postScreenshotSnapshotText!;
      const preInfo = parseSnapshotPageInfo(preText);
      const postInfo = parseSnapshotPageInfo(postText);
      if (preInfo === null || postInfo === null) {
        ambiguousScreenshotCallIds.push(shot.call.callId);
        continue;
      }
      const preIdentity = parseRouterFaithfulPageIdentity(preInfo.url);
      const postIdentity = parseRouterFaithfulPageIdentity(postInfo.url);
      if (
        !isNonEmptyTrimmedString(preIdentity.pageKey) ||
        !isNonEmptyTrimmedString(postIdentity.pageKey)
      ) {
        ambiguousScreenshotCallIds.push(shot.call.callId);
        continue;
      }
      const preHash = isNonEmptyTrimmedString(shot.call.autoPreSnapshotContentHash)
        ? shot.call.autoPreSnapshotContentHash.trim()
        : computeNormalizedMainContentHash(preText);
      const postHash = isNonEmptyTrimmedString(shot.call.autoPostSnapshotContentHash)
        ? shot.call.autoPostSnapshotContentHash.trim()
        : computeNormalizedMainContentHash(postText);

      if (preIdentity.pageKey !== postIdentity.pageKey || preHash !== postHash) {
        ambiguousScreenshotCallIds.push(shot.call.callId);
        continue;
      }

      const mainCheck =
        postIdentity.routeId !== null
          ? verifyObservedRouteMainContent(postIdentity.routeId, postText)
          : null;
      const contentVerified =
        mainCheck !== null ? mainCheck.verified : postText.trim().length > 0;
      const matchedLandmark = mainCheck !== null ? mainCheck.matchedLandmark : null;

      // Pair 1-to-1 ONLY with an unbound explicit snapshot strictly preceding the screenshot
      // capture in the exact same epoch/viewport/pageKey/hash so `boundShot.snapshotCallId`
      // never points to a chronologically later tool call (F-003).
      const sameEpochMatching = explicitSnapshots.filter(
        (snap) =>
          snap.epoch === shot.epoch &&
          snap.viewport === shot.viewport &&
          snap.boundScreenshotCallId === null &&
          snap.pageKey === postIdentity.pageKey &&
          snap.mainContentHash === postHash,
      );
      const nearestPreceding = [...sameEpochMatching]
        .reverse()
        .find((snap) => snap.callIndex < shot.callIndex);
      const pairedExplicit = nearestPreceding ?? null;

      const savedSha256 = isNonEmptyTrimmedString(savedPng.sha256)
        ? savedPng.sha256.trim().toLowerCase()
        : undefined;

      if (pairedExplicit !== null) {
        pairedExplicit.boundScreenshotCallId = shot.call.callId;
        pairedExplicit.boundScreenshotSha256 = savedSha256 ?? null;
        pairedExplicit.boundScreenshotPath = portablePath;
        pairedExplicit.bindingConfidence = 'bracketed';
        boundScreenshotsByCallId.set(shot.call.callId, {
          callId: shot.call.callId,
          path: portablePath,
          byteLength: savedPng.byteLength,
          mimeType: 'image/png',
          ...(savedSha256 !== undefined ? { sha256: savedSha256 } : {}),
          url: postInfo.url,
          hashRoute: postIdentity.hashRoute,
          pageKey: postIdentity.pageKey,
          routeId: postIdentity.routeId,
          title: postInfo.title ?? pairedExplicit.title,
          viewport: shot.viewport,
          snapshotCallId: pairedExplicit.callId,
          mainContentHash: postHash,
          bindingConfidence: 'bracketed',
          contentVerified,
          matchedLandmark,
          snapshotText: postText,
        });
      } else {
        synthesizedPages.push({
          callIndex: shot.callIndex,
          page: {
            ...(postIdentity.routeId !== null ? { routeId: postIdentity.routeId } : {}),
            pageKey: postIdentity.pageKey,
            viewport: shot.viewport,
            bindingConfidence: 'bracketed',
            mainContentHash: postHash,
            url: postInfo.url,
            hashRoute: postIdentity.hashRoute,
            title: postInfo.title,
            snapshotCallId: shot.call.callId,
            screenshotCallId: shot.call.callId,
            ...(savedSha256 !== undefined ? { screenshotSha256: savedSha256 } : {}),
            screenshotPath: portablePath,
            expectedRoute: postIdentity.hashRoute,
            routeMatched: postIdentity.hashRoute.length > 0,
            contentVerified,
            matchedLandmark,
          },
        });
        boundScreenshotsByCallId.set(shot.call.callId, {
          callId: shot.call.callId,
          path: portablePath,
          byteLength: savedPng.byteLength,
          mimeType: 'image/png',
          ...(savedSha256 !== undefined ? { sha256: savedSha256 } : {}),
          url: postInfo.url,
          hashRoute: postIdentity.hashRoute,
          pageKey: postIdentity.pageKey,
          routeId: postIdentity.routeId,
          title: postInfo.title,
          viewport: shot.viewport,
          snapshotCallId: shot.call.callId,
          mainContentHash: postHash,
          bindingConfidence: 'bracketed',
          contentVerified,
          matchedLandmark,
          snapshotText: postText,
        });
      }
      continue;
    }

    // Case 2: Explicit recorded snapshots in the exact same stateEpoch & viewport
    const sameEpochSnaps = explicitSnapshots.filter(
      (snap) => snap.epoch === shot.epoch && snap.viewport === shot.viewport,
    );
    const precedingSnap = [...sameEpochSnaps]
      .reverse()
      .find((snap) => snap.callIndex < shot.callIndex);
    const followingSnap = sameEpochSnaps.find((snap) => snap.callIndex > shot.callIndex);

    if (precedingSnap === undefined && followingSnap === undefined) {
      unboundScreenshotCallIds.push(shot.call.callId);
      continue;
    }

    if (precedingSnap !== undefined && followingSnap !== undefined) {
      if (
        precedingSnap.pageKey !== followingSnap.pageKey ||
        precedingSnap.viewport !== followingSnap.viewport ||
        precedingSnap.mainContentHash !== followingSnap.mainContentHash
      ) {
        ambiguousScreenshotCallIds.push(shot.call.callId);
        continue;
      }

      const savedSha256 = isNonEmptyTrimmedString(savedPng.sha256)
        ? savedPng.sha256.trim().toLowerCase()
        : undefined;
      // Never promote `followingSnap` into `boundShot.snapshotCallId` so snapshotCallIndex <= captureCallIndex (F-003).
      const targetSnap = precedingSnap.boundScreenshotCallId === null ? precedingSnap : null;
      if (targetSnap !== null) {
        targetSnap.boundScreenshotCallId = shot.call.callId;
        targetSnap.boundScreenshotSha256 = savedSha256 ?? null;
        targetSnap.boundScreenshotPath = portablePath;
        targetSnap.bindingConfidence = 'bracketed';
      } else {
        synthesizedPages.push({
          callIndex: shot.callIndex,
          page: {
            ...(precedingSnap.routeId !== null ? { routeId: precedingSnap.routeId } : {}),
            pageKey: precedingSnap.pageKey,
            viewport: shot.viewport,
            bindingConfidence: 'bracketed',
            mainContentHash: precedingSnap.mainContentHash,
            url: precedingSnap.url,
            hashRoute: precedingSnap.hashRoute,
            title: precedingSnap.title,
            snapshotCallId: precedingSnap.callId,
            screenshotCallId: shot.call.callId,
            ...(savedSha256 !== undefined ? { screenshotSha256: savedSha256 } : {}),
            screenshotPath: portablePath,
            expectedRoute: precedingSnap.hashRoute,
            routeMatched: precedingSnap.hashRoute.length > 0,
            contentVerified: precedingSnap.contentVerified,
            matchedLandmark: precedingSnap.matchedLandmark,
          },
        });
      }

      const anchor = precedingSnap;
      boundScreenshotsByCallId.set(shot.call.callId, {
        callId: shot.call.callId,
        path: portablePath,
        byteLength: savedPng.byteLength,
        mimeType: 'image/png',
        ...(savedSha256 !== undefined ? { sha256: savedSha256 } : {}),
        url: anchor.url,
        hashRoute: anchor.hashRoute,
        pageKey: anchor.pageKey,
        routeId: anchor.routeId,
        title: anchor.title,
        viewport: shot.viewport,
        snapshotCallId: anchor.callId,
        mainContentHash: anchor.mainContentHash,
        bindingConfidence: 'bracketed',
        contentVerified: anchor.contentVerified,
        matchedLandmark: anchor.matchedLandmark,
        snapshotText: anchor.outputText,
      });
      continue;
    }

    // Single-sided explicit snapshot in the same stateEpoch: still require a preceding snapshot
    // so `boundShot.snapshotCallId` never points to a chronologically later tool call (F-003).
    if (requireBracketed || precedingSnap === undefined) {
      unboundScreenshotCallIds.push(shot.call.callId);
      continue;
    }

    const savedSha256 = isNonEmptyTrimmedString(savedPng.sha256)
      ? savedPng.sha256.trim().toLowerCase()
      : undefined;
    const onlySnap = precedingSnap;
    if (onlySnap.boundScreenshotCallId === null) {
      onlySnap.boundScreenshotCallId = shot.call.callId;
      onlySnap.boundScreenshotSha256 = savedSha256 ?? null;
      onlySnap.boundScreenshotPath = portablePath;
      onlySnap.bindingConfidence = 'single_sided';
    } else {
      synthesizedPages.push({
        callIndex: shot.callIndex,
        page: {
          ...(onlySnap.routeId !== null ? { routeId: onlySnap.routeId } : {}),
          pageKey: onlySnap.pageKey,
          viewport: shot.viewport,
          bindingConfidence: 'single_sided',
          mainContentHash: onlySnap.mainContentHash,
          url: onlySnap.url,
          hashRoute: onlySnap.hashRoute,
          title: onlySnap.title,
          snapshotCallId: onlySnap.callId,
          screenshotCallId: shot.call.callId,
          ...(savedSha256 !== undefined ? { screenshotSha256: savedSha256 } : {}),
          screenshotPath: portablePath,
          expectedRoute: onlySnap.hashRoute,
          routeMatched: onlySnap.hashRoute.length > 0,
          contentVerified: onlySnap.contentVerified,
          matchedLandmark: onlySnap.matchedLandmark,
        },
      });
    }

    boundScreenshotsByCallId.set(shot.call.callId, {
      callId: shot.call.callId,
      path: portablePath,
      byteLength: savedPng.byteLength,
      mimeType: 'image/png',
      ...(savedSha256 !== undefined ? { sha256: savedSha256 } : {}),
      url: onlySnap.url,
      hashRoute: onlySnap.hashRoute,
      pageKey: onlySnap.pageKey,
      routeId: onlySnap.routeId,
      title: onlySnap.title,
      viewport: shot.viewport,
      snapshotCallId: onlySnap.callId,
      mainContentHash: onlySnap.mainContentHash,
      bindingConfidence: 'single_sided',
      contentVerified: onlySnap.contentVerified,
      matchedLandmark: onlySnap.matchedLandmark,
      snapshotText: onlySnap.outputText,
    });
  }

  const combinedChronological: Array<{ readonly callIndex: number; readonly page: ObservedVisitedPage }> = [
    ...explicitSnapshots.map((snap) => ({
      callIndex: snap.callIndex,
      page: {
        ...(snap.routeId !== null ? { routeId: snap.routeId } : {}),
        pageKey: snap.pageKey,
        viewport: snap.viewport,
        bindingConfidence: snap.bindingConfidence,
        mainContentHash: snap.mainContentHash,
        url: snap.url,
        hashRoute: snap.hashRoute,
        title: snap.title,
        snapshotCallId: snap.callId,
        screenshotCallId: snap.boundScreenshotCallId,
        ...(snap.boundScreenshotSha256 !== null
          ? { screenshotSha256: snap.boundScreenshotSha256 }
          : {}),
        screenshotPath: snap.boundScreenshotPath,
        expectedRoute: snap.hashRoute,
        routeMatched: snap.hashRoute.length > 0,
        contentVerified: snap.contentVerified,
        matchedLandmark: snap.matchedLandmark,
      },
    })),
    ...synthesizedPages,
  ];
  combinedChronological.sort((a, b) => a.callIndex - b.callIndex);

  return {
    observedPages: combinedChronological.map((item) => item.page),
    boundScreenshotsByCallId,
    unboundScreenshotCallIds,
    ambiguousScreenshotCallIds,
  };
}

const CONCRETE_ENTITY_ROUTE_IDS = new Set<ObservedQaRouteId>([
  'task-detail',
  'conversation-thread',
]);

const ROUTE_LABEL_HINTS: Readonly<Record<ObservedQaRouteId, readonly string[]>> = {
  home: ['home', 'workspace home', '工作台首页', '工作台'],
  conversations: [
    'conversations',
    'ai 总台',
    'ai 总台对话',
    'ai 总台对话工作区',
    'ai 对话',
    'ai 对话工作区',
    '对话工作区',
  ],
  'conversation-thread': [
    'conversation-thread',
    'conversation thread',
    'conversation',
    'thread',
    '对话线程',
    '会话线程',
    '任务对话线程',
    '对话',
    '会话',
  ],
  tasks: ['tasks', 'my tasks', '我的任务', '我的任务列表', '任务列表'],
  'task-detail': [
    'task-detail',
    'task detail',
    'task',
    '任务详情',
    '任务详情与进展时间线',
    '任务',
  ],
  approvals: ['approvals', 'approval', '待我审批', '待我审批中心', '审批中心'],
  deliverables: ['deliverables', 'deliverable', '交付中心'],
  settings: ['settings', 'system settings', '系统设置'],
  'ops-agents': [
    'ops-agents',
    'ops agents',
    'agents & org',
    'agent & organization',
    'operations — agent & organization',
    '智能体与组织',
    '智能体与组织架构',
    '运维：智能体与组织',
    '运维：智能体与组织架构',
  ],
  'ops-capabilities': [
    'ops-capabilities',
    'ops capabilities',
    'capabilities & skills',
    '能力与 mcp',
    '能力注册表',
    '能力注册表与外部 mcp',
    '能力注册表与外部 mcp（capabilities & skills）',
    '运维：能力与 mcp',
    '运维：能力注册表与外部 mcp',
  ],
  'ops-models': [
    'ops-models',
    'ops models',
    'models & routing',
    '模型与智能路由',
    '模型与路由',
    '运维：模型与路由',
    '运维：模型与智能路由',
  ],
  'ops-memory': [
    'ops-memory',
    'ops memory',
    'memory & rag',
    '记忆与知识',
    '记忆与知识库',
    '运维：记忆与知识',
    '运维：记忆与知识库',
  ],
  'ops-execution': [
    'ops-execution',
    'ops execution',
    'execution & runtime',
    '执行与运行态',
    '执行与运行时',
    '运维：执行与运行态',
    '运维：执行与运行时',
  ],
  'ops-governance': [
    'ops-governance',
    'ops governance',
    'governance & security',
    '治理与安全',
    '治理与安全控制',
    '运维：治理与安全',
    '运维：治理与安全控制',
  ],
  'ops-evolution': [
    'ops-evolution',
    'ops evolution',
    'evolution lab',
    '演进实验室',
    '运维：演进实验室',
  ],
  'ops-system': [
    'ops-system',
    'ops system',
    'system operations',
    '系统运维',
    '系统可靠与运营',
    '运维：系统运维',
    '运维：系统可靠与运营',
  ],
};

const HASH_ROUTE_TOKEN_SOURCE = '#\\/[^\\s()\\[\\]【】（）"\'`,;。、]*';
const BARE_HASH_ROUTE_CLAIM_REGEX = new RegExp(`^${HASH_ROUTE_TOKEN_SOURCE}$`);
const LABEL_BEFORE_WRAPPED_HASH_REGEX = new RegExp(
  `^(?:(.+?)\\s*)?(?:\\((${HASH_ROUTE_TOKEN_SOURCE})\\)|（(${HASH_ROUTE_TOKEN_SOURCE})）|\\[(${HASH_ROUTE_TOKEN_SOURCE})\\]|【(${HASH_ROUTE_TOKEN_SOURCE})】)$`,
);
const LABEL_BEFORE_BARE_HASH_REGEX = new RegExp(
  `^(.+?)(?:\\s*[:：]\\s*|\\s+[-—]\\s+|\\s+)(${HASH_ROUTE_TOKEN_SOURCE})$`,
);
const HASH_BEFORE_LABEL_REGEX = new RegExp(
  `^(${HASH_ROUTE_TOKEN_SOURCE})\\s*(?:\\(([^()]+)\\)|（([^（）]+)）|\\[([^\\[\\]]+)\\]|【([^【】]+)】|(?:[:：]\\s*|\\s+[-—]\\s+)(.+))$`,
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeCanonicalPageLabel(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

const NORMALIZED_ROUTE_LABEL_SET_BY_ID: ReadonlyMap<ObservedQaRouteId, ReadonlySet<string>> =
  new Map(
    (
      Object.entries(ROUTE_LABEL_HINTS) as [ObservedQaRouteId, readonly string[]][]
    ).map(([routeId, hints]) => [
      routeId,
      new Set([
        normalizeCanonicalPageLabel(routeId),
        ...hints.map((hint) => normalizeCanonicalPageLabel(hint)),
      ]),
    ]),
  );

function matchesExactCanonicalRouteLabel(label: string, routeId: ObservedQaRouteId): boolean {
  const normalizedLabel = normalizeCanonicalPageLabel(label);
  if (normalizedLabel.length === 0) {
    return false;
  }
  return NORMALIZED_ROUTE_LABEL_SET_BY_ID.get(routeId)?.has(normalizedLabel) ?? false;
}

function parseCanonicalExplicitHashRouteClaim(
  normalized: string,
): { readonly hashToken: string; readonly labelText: string } | null {
  const firstIdx = normalized.indexOf('#/');
  if (firstIdx < 0) {
    return null;
  }
  // Strictly ONE explicit `#/...` token is allowed.
  if (normalized.lastIndexOf('#/') !== firstIdx) {
    return null;
  }

  if (BARE_HASH_ROUTE_CLAIM_REGEX.test(normalized)) {
    return { hashToken: normalized, labelText: '' };
  }

  const labelBeforeWrapped = LABEL_BEFORE_WRAPPED_HASH_REGEX.exec(normalized);
  if (labelBeforeWrapped !== null) {
    const hashToken =
      labelBeforeWrapped[2] ??
      labelBeforeWrapped[3] ??
      labelBeforeWrapped[4] ??
      labelBeforeWrapped[5] ??
      '';
    const rawPrefix = (labelBeforeWrapped[1] ?? '').trim();
    const labelText =
      rawPrefix.length > 0
        ? rawPrefix.replace(/^(.+?)(?:\s*[:：]|\s+[-—])$/, '$1').trim()
        : '';
    return { hashToken, labelText };
  }

  const labelBeforeBare = LABEL_BEFORE_BARE_HASH_REGEX.exec(normalized);
  if (labelBeforeBare !== null) {
    return {
      labelText: labelBeforeBare[1]!.trim(),
      hashToken: labelBeforeBare[2]!,
    };
  }

  const hashBeforeLabel = HASH_BEFORE_LABEL_REGEX.exec(normalized);
  if (hashBeforeLabel !== null) {
    const labelText = (
      hashBeforeLabel[2] ??
      hashBeforeLabel[3] ??
      hashBeforeLabel[4] ??
      hashBeforeLabel[5] ??
      hashBeforeLabel[6] ??
      ''
    ).trim();
    return {
      hashToken: hashBeforeLabel[1]!,
      labelText,
    };
  }

  return null;
}

function hasEntityQueryParams(pageKey: string): boolean {
  const qIdx = pageKey.indexOf('?');
  if (qIdx < 0) {
    return false;
  }
  const params = new URLSearchParams(pageKey.slice(qIdx + 1));
  for (const key of ['taskId', 'threadId'] as const) {
    const val = params.get(key)?.trim();
    if (val !== undefined && val.length > 0) {
      return true;
    }
  }
  return false;
}

export interface MatchFindingPageOptions {
  /**
   * When `true` (enforced by the authoritative `reviewQaFindingsIndependently` gate),
   * requires exact complete canonical `pageKey` equality (preserving `?tab=...`,
   * `?subTab=...`, `?filter=...`, `?taskId=...`, `?threadId=...`) and rejects
   * query-omitted hash routes or label-only claims whenever `bound.pageKey` carries
   * any query parameter.
   */
  readonly requireExactPageKey?: boolean;
}

function doesParsedHashRouteMatchBound(
  parsedFinding: ParsedRouterPageIdentity,
  bound: BoundQaScreenshot,
  isBoundConcreteEntityRoute: boolean,
  boundHasEntityQuery: boolean,
  rawClaimHadQuery: boolean,
  requireExactPageKey: boolean,
): boolean {
  if (parsedFinding.pageKey === bound.pageKey) {
    return true;
  }
  if (requireExactPageKey) {
    return false;
  }
  // Concrete entity routes (`#/tasks/<id>`, `#/conversations/<threadId>`) and any bound
  // canonical pageKey carrying entity-bearing query parameters (`taskId` or `threadId`,
  // e.g. `#/deliverables?taskId=<id>`) MUST match exact `bound.pageKey`.
  if (
    isBoundConcreteEntityRoute ||
    boundHasEntityQuery ||
    (parsedFinding.routeId !== null && CONCRETE_ENTITY_ROUTE_IDS.has(parsedFinding.routeId))
  ) {
    return false;
  }
  if (bound.routeId === null || parsedFinding.routeId !== bound.routeId) {
    return false;
  }
  // If the submitted claim explicitly specifies query parameters (including default values
  // such as `?filter=all` or `?tab=actions` that normalize away from `pageKey`), it must match
  // `bound.pageKey` exactly; only query-omitted claims (e.g. `#/approvals`) may match a
  // non-entity `bound.hashRoute`.
  if (rawClaimHadQuery || parsedFinding.pageKey.includes('?')) {
    return parsedFinding.pageKey === bound.pageKey;
  }
  return parsedFinding.hashRoute === bound.hashRoute;
}

function matchesCanonicalConcreteEntityClaim(
  normalized: string,
  boundRouteId: ObservedQaRouteId,
  expectedEntityId: string,
): boolean {
  const escapedId = escapeRegExp(expectedEntityId);
  const wrappedIdMatch = new RegExp(
    `^(.+?)\\s*(?:\\(${escapedId}\\)|（${escapedId}）|\\[${escapedId}\\]|【${escapedId}】)$`,
    'i',
  ).exec(normalized);
  if (wrappedIdMatch !== null) {
    const rawPrefix = wrappedIdMatch[1]!.trim();
    const labelText = rawPrefix.replace(/^(.+?)(?:\s*[:：/]|\s+[-—])$/, '$1').trim();
    return matchesExactCanonicalRouteLabel(labelText, boundRouteId);
  }

  const separatedIdMatch = new RegExp(
    `^(.+?)(?:\\s*[:：/]\\s*|\\s+[-—]\\s+|\\s+)${escapedId}$`,
    'i',
  ).exec(normalized);
  if (separatedIdMatch !== null) {
    const labelText = separatedIdMatch[1]!.trim();
    return matchesExactCanonicalRouteLabel(labelText, boundRouteId);
  }

  return false;
}

function extractEntityIdsFromParsedHashRoute(
  parsed: Pick<ParsedRouterPageIdentity, 'pageKey' | 'routeId'>,
): readonly string[] {
  const ids: string[] = [];
  const withoutHash = parsed.pageKey.startsWith('#') ? parsed.pageKey.slice(1) : parsed.pageKey;
  const qIdx = withoutHash.indexOf('?');
  const pathPart = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const queryPart = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : '';
  const segments = pathPart
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
  if (
    (parsed.routeId === 'task-detail' || parsed.routeId === 'conversation-thread') &&
    segments[1] !== undefined &&
    segments[1].length > 0
  ) {
    ids.push(segments[1]);
  }
  if (queryPart.length > 0) {
    const params = new URLSearchParams(queryPart);
    for (const key of ['taskId', 'threadId'] as const) {
      const val = params.get(key)?.trim();
      if (val !== undefined && val.length > 0 && !ids.includes(val)) {
        ids.push(val);
      }
    }
  }
  return ids;
}

export function doesFindingPageMatchBoundScreenshot(
  findingPage: string,
  bound: BoundQaScreenshot,
  options?: MatchFindingPageOptions,
): boolean {
  const normalized = findingPage.trim().replace(/\s+/g, ' ');
  if (normalized.length === 0) {
    return false;
  }

  const requireExactPageKey = options?.requireExactPageKey === true;
  const isBoundConcreteEntityRoute =
    bound.routeId !== null && CONCRETE_ENTITY_ROUTE_IDS.has(bound.routeId);
  const boundHasEntityQuery = hasEntityQueryParams(bound.pageKey);
  const boundEntityIds = extractEntityIdsFromParsedHashRoute({
    pageKey: bound.pageKey,
    routeId: bound.routeId,
  });

  // Case A & Case B: explicit `#/...` hash route token(s) present.
  // Validate the raw hash route shape BEFORE normalization so unexpected trailing segments,
  // unknown query parameters, or invalid Ops subtabs/tabs/filters fail closed, while preserving
  // supported router aliases. Require strictly ONE canonical `#/...` token matching `bound` plus
  // an optional surrounding label that is an EXACT whole-string canonical label for `bound.routeId`.
  if (normalized.includes('#/')) {
    const parsedClaim = parseCanonicalExplicitHashRouteClaim(normalized);
    if (parsedClaim === null) {
      return false;
    }
    if (bound.routeId !== null && !hasValidCanonicalHashRouteShape(parsedClaim.hashToken)) {
      return false;
    }
    const parsedFinding = parseRouterFaithfulPageIdentity(parsedClaim.hashToken);
    const rawClaimHadQuery = parsedClaim.hashToken.includes('?');
    if (
      !doesParsedHashRouteMatchBound(
        parsedFinding,
        bound,
        isBoundConcreteEntityRoute,
        boundHasEntityQuery,
        rawClaimHadQuery,
        requireExactPageKey,
      )
    ) {
      return false;
    }
    if (parsedClaim.labelText.length === 0) {
      return true;
    }
    if (bound.routeId === null) {
      return false;
    }
    return matchesExactCanonicalRouteLabel(parsedClaim.labelText, bound.routeId);
  }

  // Case C: no explicit `#/...` token.
  if (bound.routeId === null) {
    return requireExactPageKey
      ? normalized === bound.pageKey
      : normalized === bound.pageKey || normalized === bound.hashRoute;
  }

  // Under strict authoritative review (`requireExactPageKey`), ANY bound canonical pageKey
  // carrying query parameters (`?tab=...`, `?subTab=...`, `?filter=...`, `?taskId=...`, etc.)
  // MUST NOT match a query-omitting label-only claim.
  if (requireExactPageKey && bound.pageKey.includes('?')) {
    return false;
  }

  // Any bound canonical pageKey carrying entity-bearing query parameters (`taskId`/`threadId`,
  // e.g. `#/deliverables?taskId=<id>` or `#/conversations/<tid>?taskId=<id>`) requires the bound
  // canonical page key rather than an entity-omitting label-only claim.
  if (boundHasEntityQuery) {
    return false;
  }

  // Concrete entity routes MUST match exact canonical form `<canonicalLabel> <boundEntityIds[0]>`
  // with optional `:`, `-`, `/`, or balanced parentheses/brackets around the single bound entity ID.
  if (isBoundConcreteEntityRoute) {
    const primaryBoundEntityId = boundEntityIds[0];
    if (primaryBoundEntityId === undefined || primaryBoundEntityId.length === 0) {
      return false;
    }
    return matchesCanonicalConcreteEntityClaim(normalized, bound.routeId, primaryBoundEntityId);
  }

  // Static non-entity routes MUST match an exact whole-string canonical label for `bound.routeId`
  // (zero unrecognized extra text or multi-route strings allowed).
  return matchesExactCanonicalRouteLabel(normalized, bound.routeId);
}

export function formatObservationLedgerForPrompt(
  correlation: CorrelateLiveObservationsResult,
): string {
  const entries = [...correlation.boundScreenshotsByCallId.values()];
  if (entries.length === 0) {
    return '';
  }
  return entries
    .map(
      (entry) =>
        `- screenshotCallId="${entry.callId}" | page="${entry.pageKey}" | hashRoute="${entry.hashRoute}" | routeId="${entry.routeId ?? 'unknown'}" | viewport="${entry.viewport}" | snapshotCallId="${entry.snapshotCallId}" | screenshotSha256="${entry.sha256 ?? ''}" | confidence="${entry.bindingConfidence}"`,
    )
    .join('\n');
}

export function parseLiveQaCompletionMetadata(verifiedArtifactText: string): LiveQaGoalOutcome {
  try {
    const parsed = JSON.parse(verifiedArtifactText) as unknown;
    if (!isPlainRecord(parsed)) {
      return {};
    }
    const goalCompleted =
      typeof parsed['goalCompleted'] === 'boolean' ? parsed['goalCompleted'] : undefined;
    const goalSummary = isNonEmptyTrimmedString(parsed['goalSummary'])
      ? parsed['goalSummary'].trim()
      : undefined;
    const stepsTaken = Array.isArray(parsed['stepsTaken'])
      ? parsed['stepsTaken'].filter((s): s is string => isNonEmptyTrimmedString(s)).map((s) => s.trim())
      : undefined;
    const blockers = Array.isArray(parsed['blockers'])
      ? parsed['blockers'].filter((s): s is string => isNonEmptyTrimmedString(s)).map((s) => s.trim())
      : undefined;
    return {
      ...(goalCompleted !== undefined ? { goalCompleted } : {}),
      ...(goalSummary !== undefined ? { goalSummary } : {}),
      ...(stepsTaken !== undefined ? { stepsTaken } : {}),
      ...(blockers !== undefined ? { blockers } : {}),
    };
  } catch {
    return {};
  }
}

export interface ValidateLiveQaOutputInput {
  readonly verifiedArtifactText: string;
  readonly recordedCalls: readonly RecordedMcpCallEntry[];
  readonly savedScreenshots: readonly SavedQaScreenshot[];
  readonly defaultViewport?: string;
  readonly expectedSnapshotToolName?: string;
  readonly expectedScreenshotToolName?: string;
  readonly requireBracketedScreenshots?: boolean;
  readonly correlation?: CorrelateLiveObservationsResult;
}

/**
 * Parses and strictly validates the live multimodal QA completion payload against actual
 * recorded MCP tool calls, verified captured PNG screenshots, conservative screenshot-to-snapshot
 * bindings (page, task ID, viewport, bracketed stability), and all 7 Section VIII finding fields.
 */
export function parseAndValidateLiveQaOutput(
  input: ValidateLiveQaOutputInput,
): AiBrowserQaFinding[] {
  const expectedScreenshotToolName =
    input.expectedScreenshotToolName ?? DEFAULT_SCREENSHOT_TOOL_NAME;

  const correlation =
    input.correlation ??
    correlateLiveObservedPagesAndScreenshots({
      recordedCalls: input.recordedCalls,
      savedScreenshots: input.savedScreenshots,
      ...(input.defaultViewport !== undefined ? { defaultViewport: input.defaultViewport } : {}),
      ...(input.expectedSnapshotToolName !== undefined
        ? { expectedSnapshotToolName: input.expectedSnapshotToolName }
        : {}),
      expectedScreenshotToolName,
      ...(input.requireBracketedScreenshots !== undefined
        ? { requireBracketedScreenshots: input.requireBracketedScreenshots }
        : {}),
    });

  const recordedCallById = new Map<string, RecordedMcpCallEntry>();
  const validEvidenceCallIds = new Set<string>();
  const verifiedScreenshotCallIds = new Set<string>();
  for (const call of input.recordedCalls) {
    recordedCallById.set(call.callId, call);
    if (!call.rejectedByPolicy && !call.outerIsError && !call.remoteIsError) {
      validEvidenceCallIds.add(call.callId);
      if (call.toolName === expectedScreenshotToolName) {
        verifiedScreenshotCallIds.add(call.callId);
      }
    }
  }

  const validatedPngs = input.savedScreenshots.filter(
    (shot) =>
      verifiedScreenshotCallIds.has(shot.callId) &&
      shot.mimeType === 'image/png' &&
      shot.byteLength > 0 &&
      shot.path.toLowerCase().endsWith('.png'),
  );
  if (validatedPngs.length < 1) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live AI Browser QA run failed: requires at least 1 validated captured PNG screenshot from a successful ${expectedScreenshotToolName} call, got ${validatedPngs.length}.`,
      {
        expectedScreenshotToolName,
        savedScreenshotCount: input.savedScreenshots.length,
        validatedPngCount: validatedPngs.length,
      },
    );
  }
  if (input.requireBracketedScreenshots === true && correlation.boundScreenshotsByCallId.size < 1) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live AI Browser QA run failed: requires at least 1 bracketed, drift-free screenshot bound to a verified page state (unbound=${correlation.unboundScreenshotCallIds.length}, ambiguous=${correlation.ambiguousScreenshotCallIds.length}).`,
      {
        unboundScreenshotCallIds: correlation.unboundScreenshotCallIds,
        ambiguousScreenshotCallIds: correlation.ambiguousScreenshotCallIds,
      },
    );
  }

  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(input.verifiedArtifactText);
  } catch {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live AI Browser QA artifact outputText is not valid JSON matching the required findings schema.',
    );
  }

  if (!isPlainRecord(parsedPayload) || !Array.isArray(parsedPayload['findings'])) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live AI Browser QA artifact outputText must be a JSON object with a "findings" array.',
    );
  }

  const verifiedPngsByCallId = new Map<string, SavedQaScreenshot[]>();
  for (const shot of validatedPngs) {
    const existing = verifiedPngsByCallId.get(shot.callId) ?? [];
    existing.push(shot);
    verifiedPngsByCallId.set(shot.callId, existing);
  }

  const ambiguousSet = new Set(correlation.ambiguousScreenshotCallIds);
  const rawFindings = parsedPayload['findings'] as readonly unknown[];
  const validatedFindings: AiBrowserQaFinding[] = [];

  for (let idx = 0; idx < rawFindings.length; idx += 1) {
    const raw = rawFindings[idx];
    if (!isPlainRecord(raw)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live AI Browser QA finding[${idx}] must be a JSON object.`,
        { index: idx },
      );
    }

    const id = raw['id'];
    const page = raw['page'];
    const viewport = raw['viewport'];
    const criterion = raw['criterion'];
    const severity = raw['severity'];
    const summary = raw['summary'];
    const userAction = raw['userAction'];
    const expectedBehavior = raw['expectedBehavior'];
    const actualBehavior = raw['actualBehavior'];
    const evidenceCallIdsRaw = raw['evidenceCallIds'];
    const snapshotCallIdRaw = raw['snapshotCallId'];
    const screenshotCallIdRaw = raw['screenshotCallId'];
    const screenshotSha256Raw = raw['screenshotSha256'];
    const screenshotPathRaw = raw['screenshotPath'];

    if (!isNonEmptyTrimmedString(id)) {
      throw new OpcError('VALIDATION_ERROR', `Live QA finding[${idx}] requires non-empty string "id".`, {
        index: idx,
      });
    }
    if (!isNonEmptyTrimmedString(page)) {
      throw new OpcError('VALIDATION_ERROR', `Live QA finding[${idx}] requires non-empty string "page".`, {
        index: idx,
      });
    }
    if (!isNonEmptyTrimmedString(viewport)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] requires non-empty string "viewport".`,
        { index: idx },
      );
    }
    if (!isNonEmptyTrimmedString(criterion)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] requires non-empty string "criterion".`,
        { index: idx },
      );
    }
    if (
      typeof severity !== 'string' ||
      !VALID_QA_SEVERITIES.has(severity as AiBrowserQaFinding['severity'])
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] has invalid "severity" (must be P0, P1, P2, or P3).`,
        { index: idx, severity: String(severity) },
      );
    }
    if (!isNonEmptyTrimmedString(summary)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] requires non-empty string "summary".`,
        { index: idx },
      );
    }
    if (!isNonEmptyTrimmedString(userAction)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] ("${id}") requires non-empty string "userAction".`,
        { index: idx, findingId: id },
      );
    }
    if (!isNonEmptyTrimmedString(expectedBehavior)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] ("${id}") requires non-empty string "expectedBehavior".`,
        { index: idx, findingId: id },
      );
    }
    if (!isNonEmptyTrimmedString(actualBehavior)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] ("${id}") requires non-empty string "actualBehavior".`,
        { index: idx, findingId: id },
      );
    }

    if (!Array.isArray(evidenceCallIdsRaw) || evidenceCallIdsRaw.length === 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] ("${id}") requires a non-empty "evidenceCallIds" array.`,
        { index: idx, findingId: id },
      );
    }
    const evidenceCallIds: string[] = [];
    for (const cid of evidenceCallIdsRaw) {
      if (!isNonEmptyTrimmedString(cid)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Live QA finding[${idx}] ("${id}") contains an invalid non-string or empty evidenceCallId.`,
          { index: idx, findingId: id },
        );
      }
      if (!validEvidenceCallIds.has(cid)) {
        const recorded = recordedCallById.get(cid);
        const reason =
          recorded !== undefined &&
          !recorded.rejectedByPolicy &&
          (recorded.outerIsError || recorded.remoteIsError)
            ? `references failed/errored callId "${cid}" (outerIsError=${String(recorded.outerIsError)}, remoteIsError=${String(recorded.remoteIsError)})`
            : `references unrecorded or policy-rejected callId "${cid}"`;
        throw new OpcError(
          'VALIDATION_ERROR',
          `Live QA finding[${idx}] ("${id}") ${reason}.`,
          { index: idx, findingId: id, callId: cid },
        );
      }
      evidenceCallIds.push(cid);
    }

    // F-003: Every live finding MUST carry an explicit non-empty screenshotCallId (never inferred from screenshotPath).
    if (!isNonEmptyTrimmedString(screenshotCallIdRaw)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] ("${id}") is missing required screenshot evidence: every live finding must include a non-empty "screenshotCallId" referencing a successful ${expectedScreenshotToolName} call (path-only findings are rejected).`,
        { index: idx, findingId: id },
      );
    }
    const screenshotCallId = screenshotCallIdRaw.trim();
    const callShots = verifiedPngsByCallId.get(screenshotCallId);
    if (callShots === undefined || callShots.length === 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] ("${id}") references unverified or non-screenshot screenshotCallId "${screenshotCallId}" (must be a non-errored ${expectedScreenshotToolName} call with a captured PNG).`,
        { index: idx, findingId: id, screenshotCallId, expectedScreenshotToolName },
      );
    }

    const boundShot = correlation.boundScreenshotsByCallId.get(screenshotCallId);
    if (boundShot === undefined) {
      const reason = ambiguousSet.has(screenshotCallId)
        ? 'was marked ambiguous/drifted during capture (pre/post pageKey or main-view content hash changed)'
        : 'is unbound to any verified snapshot in the same state epoch (or lacked required bracketed verification)';
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] ("${id}") references screenshotCallId "${screenshotCallId}" which ${reason}.`,
        { index: idx, findingId: id, screenshotCallId },
      );
    }

    if (!doesFindingPageMatchBoundScreenshot(page.trim(), boundShot)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] ("${id}") claims page "${page.trim()}" which does not match bound screenshot "${screenshotCallId}" captured on "${boundShot.pageKey}" (cross-page/cross-task screenshot borrowing is rejected).`,
        {
          index: idx,
          findingId: id,
          screenshotCallId,
          claimedPage: page.trim(),
          boundPageKey: boundShot.pageKey,
          boundHashRoute: boundShot.hashRoute,
        },
      );
    }

    const normalizedFindingViewport = normalizeViewportLabel(viewport);
    const normalizedBoundViewport = normalizeViewportLabel(boundShot.viewport);
    if (normalizedFindingViewport !== normalizedBoundViewport) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Live QA finding[${idx}] ("${id}") claims viewport "${viewport.trim()}" which does not match bound screenshot "${screenshotCallId}" viewport "${boundShot.viewport}".`,
        {
          index: idx,
          findingId: id,
          screenshotCallId,
          claimedViewport: viewport.trim(),
          boundViewport: boundShot.viewport,
        },
      );
    }

    let resolvedScreenshotPath: string;
    if (screenshotPathRaw !== undefined && screenshotPathRaw !== null) {
      if (!isNonEmptyTrimmedString(screenshotPathRaw)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Live QA finding[${idx}] ("${id}") has invalid "screenshotPath".`,
          { index: idx, findingId: id },
        );
      }
      const normalizedProvidedPath = resolve(screenshotPathRaw);
      const matchedShot = callShots.find((shot) => resolve(shot.path) === normalizedProvidedPath);
      if (matchedShot === undefined) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Live QA finding[${idx}] ("${id}") references unsaved or mismatched screenshotPath "${screenshotPathRaw}" that does not match any verified PNG for screenshotCallId "${screenshotCallId}".`,
          { index: idx, findingId: id, screenshotCallId, screenshotPath: screenshotPathRaw },
        );
      }
      resolvedScreenshotPath = toPortablePath(matchedShot.path);
    } else {
      resolvedScreenshotPath = toPortablePath(callShots[0]!.path);
    }

    if (snapshotCallIdRaw !== undefined && snapshotCallIdRaw !== null) {
      if (!isNonEmptyTrimmedString(snapshotCallIdRaw)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Live QA finding[${idx}] ("${id}") has invalid "snapshotCallId".`,
          { index: idx, findingId: id },
        );
      }
      if (snapshotCallIdRaw.trim() !== boundShot.snapshotCallId) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Live QA finding[${idx}] ("${id}") claims snapshotCallId "${snapshotCallIdRaw.trim()}" which does not match bound screenshot "${screenshotCallId}" snapshotCallId "${boundShot.snapshotCallId}".`,
          {
            index: idx,
            findingId: id,
            screenshotCallId,
            claimedSnapshotCallId: snapshotCallIdRaw.trim(),
            boundSnapshotCallId: boundShot.snapshotCallId,
          },
        );
      }
    }

    let resolvedScreenshotSha256 = boundShot.sha256 ?? callShots[0]!.sha256;
    if (screenshotSha256Raw !== undefined && screenshotSha256Raw !== null) {
      if (
        !isNonEmptyTrimmedString(screenshotSha256Raw) ||
        !SHA256_HEX_REGEX.test(screenshotSha256Raw.trim())
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Live QA finding[${idx}] ("${id}") has invalid "screenshotSha256" (must be a 64-character hex SHA-256 digest).`,
          { index: idx, findingId: id },
        );
      }
      const normalizedClaimedSha = screenshotSha256Raw.trim().toLowerCase();
      if (
        resolvedScreenshotSha256 !== undefined &&
        normalizedClaimedSha !== resolvedScreenshotSha256.toLowerCase()
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Live QA finding[${idx}] ("${id}") claims screenshotSha256 "${normalizedClaimedSha}" which does not match bound screenshot SHA-256 "${resolvedScreenshotSha256}".`,
          {
            index: idx,
            findingId: id,
            screenshotCallId,
            claimedScreenshotSha256: normalizedClaimedSha,
            boundScreenshotSha256: resolvedScreenshotSha256,
          },
        );
      }
      resolvedScreenshotSha256 = normalizedClaimedSha;
    }

    validatedFindings.push({
      id: id.trim(),
      page: page.trim(),
      viewport: viewport.trim(),
      criterion: criterion.trim(),
      severity: severity as AiBrowserQaFinding['severity'],
      summary: summary.trim(),
      userAction: userAction.trim(),
      expectedBehavior: expectedBehavior.trim(),
      actualBehavior: actualBehavior.trim(),
      evidenceCallIds,
      snapshotCallId: boundShot.snapshotCallId,
      screenshotCallId,
      ...(resolvedScreenshotSha256 !== undefined
        ? { screenshotSha256: resolvedScreenshotSha256 }
        : {}),
      screenshotPath: resolvedScreenshotPath,
    });
  }

  return validatedFindings;
}

// ---------------------------------------------------------------------------
// Independent Per-Finding Evidence Review Gate (F-006, F-007)
// ---------------------------------------------------------------------------

export interface ReviewQaFindingsInput {
  readonly rawCandidates?: readonly unknown[];
  readonly verifiedArtifactText?: string;
  readonly recordedCalls: readonly RecordedMcpCallEntry[];
  readonly savedScreenshots: readonly SavedQaScreenshot[];
  readonly defaultViewport?: string;
  readonly expectedSnapshotToolName?: string;
  readonly expectedScreenshotToolName?: string;
  readonly requireBracketedScreenshots?: boolean;
  readonly correlation?: CorrelateLiveObservationsResult;
}

const INTERACTIVE_MCP_ACTION_SUFFIXES = new Set([
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_navigate',
  'browser_navigate_back',
]);

const INTERACTIVE_USER_ACTION_REGEX =
  /\b(?:click(?:ed|ing)?|tap(?:ped|ping)?|press(?:ed|ing)?|toggle(?:d|ing)?|expand(?:ed|ing)?|refresh(?:ed|ing)?|submit(?:ted|ting)?|type(?:d|ing)?|fill(?:ed|ing)?|enter(?:ed|ing)?|input(?:ted|ting)?|select(?:ed|ing)?|choose|chose|scroll(?:ed|ing)?|navigate(?:d|ing)?|go\s+back|execute(?:d|ing)?|run|ran|trigger(?:ed|ing)?|drill(?:ed|ing)?|approve(?:d|ing)?|reject(?:ed|ing)?|create(?:d|ing)?|connect(?:ed|ing)?|resolve(?:d|ing)?|suspend(?:ed|ing)?|compile(?:d|ing)?|promote(?:d|ing)?|canary|revise(?:d|ing)?|delete(?:d|ing)?|save(?:d|ing)?|upload(?:ed|ing)?|download(?:ed|ing)?)\b|(?:点击|按下|输入|填写|提交|选择|切换|展开|收起|刷新|勾选|滚动|导航|跳转|返回|执行|触发|演练|批准|审批|拒绝|创建|连接|解决|暂停|编译|发布|修改|保存|下载|上传)/i;

const INTERACTIVE_CLICK_INTENT_REGEX =
  /\b(?:click(?:ed|ing)?|tap(?:ped|ping)?|toggle(?:d|ing)?|expand(?:ed|ing)?|refresh(?:ed|ing)?|submit(?:ted|ting)?|execute(?:d|ing)?|run|ran|trigger(?:ed|ing)?|drill(?:ed|ing)?|approve(?:d|ing)?|reject(?:ed|ing)?|create(?:d|ing)?|connect(?:ed|ing)?|resolve(?:d|ing)?|suspend(?:ed|ing)?|compile(?:d|ing)?|promote(?:d|ing)?|canary|delete(?:d|ing)?|save(?:d|ing)?|download(?:ed|ing)?)\b|(?:点击|切换|展开|收起|刷新|提交|执行|触发|演练|批准|审批|拒绝|创建|连接|解决|暂停|编译|发布|保存|下载)/i;
const INTERACTIVE_TYPE_INTENT_REGEX =
  /\b(?:type(?:d|ing)?|fill(?:ed|ing)?|enter(?:ed|ing)?|input(?:ted|ting)?)\b|(?:输入|填写|键入)/i;
const INTERACTIVE_SELECT_INTENT_REGEX = /\b(?:select(?:ed|ing)?|choose|chose|dropdown)\b|(?:选择|下拉)/i;
const INTERACTIVE_PRESS_INTENT_REGEX =
  /\b(?:press(?:ed|ing)?|key|pagedown|pageup|escape|scroll(?:ed|ing)?)\b|(?:按键|回车|翻页|滚动)/i;
const INTERACTIVE_NAVIGATE_INTENT_REGEX =
  /\b(?:navigate(?:d|ing)?|go\s+back|go\s+to)\b|(?:导航|跳转|返回)/i;

const POSITIVE_EXECUTION_CLAIM_REGEX =
  /(?:\b(?:executed|ran|triggered|started|created|succeeded|completed|submitted|dispatched|performed|produced|inserted|added|recorded)\b|(?:已执行|成功执行|触发了|创建了|生成了|新增了|完成了|运行了|立即执行|执行成功))/i;
const NEGATED_OR_BLOCKED_EXECUTION_REGEX =
  /(?:\b(?:disabled|blocked|prevented|cannot|can't|could\s+not|unable|failed\s+to|not\s+clickable|unclickable|refused|no-op|did\s+not|didn't|never\s+(?:ran|executed|created))\b|(?:禁用|不可点击|无法点击|未执行|未能|被阻止|没有创建|未创建|失败|无法执行|未触发))/i;
const POSITIVE_RECORD_CREATION_CLAIM_REGEX =
  /(?:\b(?:created|added|inserted|generated|recorded|produced)\b[\s\S]{0,40}\b(?:record|drill|backup|item|entry|task|proposal|experiment|manifest|blueprint|server)\b|(?:创建了|新增了|生成了|产生了)[^\n。；;]{0,24}(?:记录|演练|备份|条目|任务|提案|实验|清单|蓝图))/i;
const NEGATED_RECORD_CREATION_REGEX =
  /(?:\b(?:did\s+not|didn't|never|not|failed\s+to|unable\s+to)\s+(?:create|add|insert|generate|record|produce|created|added|inserted|generated|recorded)\b|\bno\s+(?:new\s+)?(?:dr\s+)?(?:recovery\s+)?(?:record|drill|backup|item|entry)\s+(?:was\s+)?(?:created|added|inserted|generated|recorded)\b|(?:没有|未|未能|不曾)(?:创建|新增|生成|产生))/i;
const SNAPSHOT_EMPTY_STATE_REGEX =
  /(?:\b(?:no\s+backups?|no\s+dr\s+(?:recovery\s+)?drills?|no\s+recovery\s+drills?|no\s+records?|no\s+experiments?|0\s+backups?|0\s+drills?|0\s+records?)\b|(?:暂无备份|暂无演练|暂无记录|没有备份|0\s*个备份|0\s*条记录|暂无实验|当前尚无))/i;

const ABSENCE_CLAIM_REGEX =
  /(?:\b(?:missing|absent|lacks?|lacking|without|not\s+found|not\s+visible|not\s+displayed|not\s+shown|no\s+clear|does\s+not\s+(?:show|display|have|include|provide)|untranslated)\b|(?:缺少|缺失|未显示|未展示|找不到|不存在|没有显示|没有提供|未提供|无明确|未中文化|缺乏))/i;
const NORMATIVE_EXPECTED_DIRECTIVE_REGEX =
  /(?:\b(?:should|must|need(?:s)?|expect(?:ed|s)?|require(?:d|s)?|avoid|prevent|disable(?:d)?|enable(?:d)?|provide|display|show|hide|keep|render|sync(?:hroniz\w*)?)\b|(?:应|应该|应当|必须|需要|需|不得|不应|禁止|避免|提供|展示|显示|保持|同步|引导))/i;
const CONCRETE_UX_CRITERION_REGEX =
  /(?:\b(?:chinese|bilingual|localized|localised|translated|untranslated|consistent\s+language|human[- ]?readable|plain\s+language|uuid|stack\s*trace|status\s+enum|technical\s+identifier|readable\s+(?:name|title|label)|warning|risk|impact|guidance|explanation|hint|helper|tooltip|units?|next[- ]?step|read\/write|read[- ]?only|disable[ds]?|enable[ds]?|clickable|prevent|block(?:ed)?|confirm(?:ation)?|guard|prerequisite|not\s+clickable|unclickable|synchroniz\w*|state\s+sync|status\s+indicator|consistent\s+status|no\s+contradict\w*|accurat\w*|reflect(?:s|ed)?|refresh(?:es|ed)?|update[ds]?|error\s+recovery|retry|empty\s+state|actionable|primary\s+(?:entry|cta|action|nav)|navigation|single\s+primary|deduplicat\w*|no\s+duplicate|unique\s+(?:cta|button)|contrast|wcag|accessibility|a11y|aria|keyboard|focus|no\s+(?:horizontal\s+)?overflow|without\s+overflow|no\s+clipping|without\s+clipping|above\s+the\s+fold|within\s+viewport)\b|(?:中文|中文化|未中文化|英文标签|语言一致|自然语言|中英|人类可读|可读名称|名称|标题|原始\s*uuid|uuid|异常堆栈|堆栈|状态枚举|内部状态|技术标识符|风险|警告|警示|脑裂|影响|说明|引导|提示|单位|读写|分级|下一步|禁用|启用|置灰|不可点击|可点击|防误触|二次确认|前置条件|禁止点击|阻止|状态同步|同步更新|状态反馈|运行状态|状态指示|无矛盾|矛盾状态|状态一致|准确|实时更新|刷新|错误恢复|重试|空态|主操作|操作入口|一级入口|主导航|可交互|单一|唯一|去重|不重复|避免重复|对比度|无障碍|完整渲染|横向溢出|边界裁切|裁切|截断|遮挡|首屏|键盘))/i;

const VISUAL_GEOMETRY_CLAIM_REGEX =
  /(?:\b(?:clip(?:ped|ping)?|truncat(?:ed|ing|ion)?|cut[\s-]*off|cutoff|ellipsi[sz]\w*|ellipsis|scrollwidth|horizontal\s+overflow|overflow(?!(?:\s+menu\b))(?:s|ed|ing|-x|-y)?|overlap(?:ped|ping|s)?|occlud(?:ed|ing)|occlusion|obstruct(?:ed|ing)|obscur(?:ed|ing)|covered\s+by|misalign(?:ed|ment)?|out\s+of\s+alignment|layout\s+(?:broken|shift|cutoff|break|glitch|overflow|overlap)|text\s+(?:is\s+)?cut|visually\s+(?:clipped|truncated|cut|broken|hidden|overlapped)|visual\s+(?:clipping|truncation|overlap|glitch))\b|(?:截断|裁切|裁剪|被截|显示不全|展示不全|看不全|文字被截|文本被截|内容被截|横向溢出|水平溢出|页面溢出|内容溢出|边界溢出|溢出|超出视口|超出边界|超出容器|遮挡|遮盖|重叠|对齐错位|排版错位|布局错位|布局溢出|布局塌陷|样式错乱|视觉遮挡|视觉截断|视觉裁切))/i;
const VISUAL_CONTRAST_PIXEL_CLAIM_REGEX =
  /(?:\b(?:(?:color|low|poor|weak|insufficient|button|text|label|badge|icon|visual|foreground|background|wcag)\s+contrast|contrast\s+(?:ratio|is\s+(?:low|poor|weak|insufficient|too\s+low)|issue|problem)|wcag\s*(?:aa|aaa)|font\s*size\s+too\s+small|visually\s+indistinguishable|blurry|pixelated|visual\s+polish|styling\s+looks)\b|(?:对比度|色彩对比|低对比|字号过小|字体过小|颜色过浅|颜色过淡|颜色不够|视觉样式|视觉效果))/i;
const VISUAL_ALIGNMENT_ONLY_REGEX =
  /(?:\b(?:misalign(?:ed|ment)?|out\s+of\s+alignment)\b|(?:对齐错位|排版错位|布局错位))/i;
const VISUAL_OVERLAP_ONLY_REGEX =
  /(?:\b(?:overlap(?:ped|ping|s)?|occlud(?:ed|ing)|occlusion|obstruct(?:ed|ing))\b|(?:遮挡|遮盖|重叠))/i;
const VISUAL_OVERFLOW_OR_CLIP_REGEX =
  /(?:\b(?:clip(?:ped|ping)?|truncat(?:ed|ing|ion)?|cut\s*off|cutoff|scrollwidth|overflow(?!(?:\s+menu\b))(?:s|ed|ing|-x|-y)?|text\s+cut)\b|(?:截断|裁切|裁剪|被截|显示不全|展示不全|看不全|溢出|超出视口|超出边界|超出容器))/i;

const GENERIC_QA_CORROBORATION_TOKENS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'when',
  'where',
  'while',
  'after',
  'before',
  'should',
  'must',
  'need',
  'needs',
  'does',
  'did',
  'not',
  'have',
  'has',
  'are',
  'was',
  'were',
  'been',
  'being',
  'page',
  'view',
  'screen',
  'button',
  'buttons',
  'link',
  'links',
  'text',
  'texts',
  'label',
  'labels',
  'status',
  'state',
  'user',
  'users',
  'item',
  'items',
  'list',
  'table',
  'panel',
  'card',
  'section',
  'header',
  'title',
  'value',
  'values',
  'input',
  'form',
  'field',
  'fields',
  'show',
  'shows',
  'shown',
  'showing',
  'display',
  'displays',
  'displayed',
  'displaying',
  'visible',
  'click',
  'clicked',
  'clicking',
  'action',
  'actions',
  'issue',
  'error',
  'errors',
  'warning',
  'notice',
  'message',
  'info',
  'data',
  'content',
  'clear',
  'clearly',
  'still',
  'only',
  'also',
  'more',
  'less',
  'than',
  'very',
  'without',
  'there',
  'here',
  'about',
  'under',
  'over',
  '页面',
  '界面',
  '视图',
  '按钮',
  '文本',
  '文字',
  '内容',
  '标签',
  '列表',
  '表格',
  '标题',
  '状态',
  '用户',
  '操作',
  '点击',
  '显示',
  '展示',
  '提示',
  '信息',
  '问题',
  '系统',
  '当前',
  '应该',
  '需要',
  '可以',
  '无法',
  '缺少',
  '没有',
  '存在',
  '导致',
  '进行',
  '查看',
  '检查',
  '浏览',
  '页面上',
  '工作',
]);

interface FlexibleSnapshotElement {
  readonly role: string;
  readonly name: string;
  readonly ref: string | null;
  readonly disabled: boolean;
  readonly ariaHidden: boolean;
  readonly rawLine: string;
}

function parseSnapshotControlsFlexible(snapshotText: string): FlexibleSnapshotElement[] {
  const results: FlexibleSnapshotElement[] = [];
  const lineRegex = /^\s*-\s+'?([a-zA-Z0-9_-]+)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/;
  const refRegex = /\[ref=([a-zA-Z0-9_-]+)\]/;
  for (const line of snapshotText.split(/\r?\n/)) {
    const match = lineRegex.exec(line);
    if (match === null) {
      continue;
    }
    const role = match[1]!.toLowerCase();
    const rawName = match[2] ?? '';
    const name = rawName.replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    const rest = match[3] ?? '';
    const refMatch = refRegex.exec(rest);
    results.push({
      role,
      name,
      ref: refMatch !== null ? refMatch[1]! : null,
      disabled: line.includes('[disabled]'),
      ariaHidden: line.includes('[aria-hidden]'),
      rawLine: line,
    });
  }
  return results;
}

function extractQuotedUiLiterals(text: string): string[] {
  const literals: string[] = [];
  const patterns = [
    /"([^"\n]{2,80})"/g,
    /「([^」\n]{2,80})」/g,
    /『([^』\n]{2,80})』/g,
    /【([^】\n]{2,80})】/g,
    /`([^`\n]{2,80})`/g,
    /(?<![A-Za-z0-9])'([^'\n]{2,80})'(?![A-Za-z0-9])/g,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const val = m[1]!.trim();
      if (val.length >= 2 && !literals.includes(val)) {
        literals.push(val);
      }
    }
  }
  return literals;
}

function extractSpecificCorroborationTokens(text: string): string[] {
  const normalized = text.toLowerCase();
  const tokens = new Set<string>();
  for (const m of normalized.matchAll(/[a-z][a-z0-9_.-]{2,}|[0-9]+(?:%|ms|px|µusd|usd|bps)/g)) {
    const tok = m[0]!.replace(/^[._-]+|[._-]+$/g, '');
    if (tok.length >= 3 && !GENERIC_QA_CORROBORATION_TOKENS.has(tok)) {
      tokens.add(tok);
    }
  }
  for (const m of text.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const seg = m[0]!;
    if (seg.length <= 6 && !GENERIC_QA_CORROBORATION_TOKENS.has(seg)) {
      tokens.add(seg);
    }
    if (seg.length >= 2) {
      for (let i = 0; i <= seg.length - 2; i += 1) {
        const bi = seg.slice(i, i + 2);
        if (!GENERIC_QA_CORROBORATION_TOKENS.has(bi)) {
          tokens.add(bi);
        }
      }
    }
  }
  return [...tokens];
}

function normalizeTextForSubstrSearch(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ');
}

function classifyQaFindingKind(userAction: string): 'interactive' | 'static-observation' {
  return INTERACTIVE_USER_ACTION_REGEX.test(userAction) ? 'interactive' : 'static-observation';
}

function resolveCallPageIdentity(
  call: RecordedMcpCallEntry,
  boundScreenshotsByCallId: ReadonlyMap<string, BoundQaScreenshot>,
): ParsedRouterPageIdentity | null {
  const bound = boundScreenshotsByCallId.get(call.callId);
  if (bound !== undefined) {
    return {
      url: bound.url,
      pageKey: bound.pageKey,
      hashRoute: bound.hashRoute,
      routeId: bound.routeId,
    };
  }
  const probeText = isNonEmptyTrimmedString(call.postScreenshotSnapshotText)
    ? call.postScreenshotSnapshotText
    : isNonEmptyTrimmedString(call.preScreenshotSnapshotText)
      ? call.preScreenshotSnapshotText
      : null;
  if (probeText !== null) {
    const info = parseSnapshotPageInfo(probeText);
    if (info !== null) {
      return parseRouterFaithfulPageIdentity(info.url);
    }
  }
  // Extract observed `Page URL:` from any recorded MCP tool output (snapshot, click, navigate, navigate_back, etc.)
  if (isNonEmptyTrimmedString(call.outputText)) {
    const info = parseSnapshotPageInfo(call.outputText);
    if (info !== null) {
      return parseRouterFaithfulPageIdentity(info.url);
    }
  }
  const suffix = extractRemoteToolSuffix(call.toolName);
  if (suffix === 'browser_navigate' && isNonEmptyTrimmedString(call.arguments['url'])) {
    return parseRouterFaithfulPageIdentity(call.arguments['url']);
  }
  return null;
}

function isSameNavigationEpisodeIdentity(
  identity: ParsedRouterPageIdentity,
  bound: BoundQaScreenshot,
): boolean {
  // Authoritative episode boundaries require exact complete canonical `pageKey` equality
  // (e.g. `#/approvals` and `#/approvals?tab=history` are distinct navigation episodes).
  return identity.pageKey === bound.pageKey;
}

function findNearestPrecedingSnapshotText(
  callIndex: number,
  recordedCalls: readonly RecordedMcpCallEntry[],
): string | null {
  for (let i = callIndex - 1; i >= 0; i -= 1) {
    const prev = recordedCalls[i];
    if (prev === undefined || prev.rejectedByPolicy || prev.outerIsError || prev.remoteIsError) {
      continue;
    }
    const prevSuffix = extractRemoteToolSuffix(prev.toolName);
    if (prevSuffix === 'browser_snapshot' && isNonEmptyTrimmedString(prev.outputText)) {
      return prev.outputText;
    }
    if (isNonEmptyTrimmedString(prev.postScreenshotSnapshotText)) {
      return prev.postScreenshotSnapshotText;
    }
    if (isNonEmptyTrimmedString(prev.preScreenshotSnapshotText)) {
      return prev.preScreenshotSnapshotText;
    }
  }
  return null;
}

const LIKELY_NAVIGATION_CLICK_LABEL_REGEX =
  /(?:#\/|\b(?:nav|tab|back|history|overview|settings|home|tasks|approvals|deliverables|governance|capabilities|models|memory|execution|evolution|system)\b|(?:返回|上一页|切换|进入|查看详情|详情页|首页|工作台|总台|我的任务|待我审批|审批历史|审批记录|交付中心|系统设置|运维|子页))/i;

function isLikelyNavigationClickWithoutUrl(
  call: RecordedMcpCallEntry,
  callIndex: number,
  recordedCalls: readonly RecordedMcpCallEntry[],
  boundShot: BoundQaScreenshot,
  boundScreenshotsByCallId: ReadonlyMap<string, BoundQaScreenshot>,
): boolean {
  const prevSnapText = findNearestPrecedingSnapshotText(callIndex, recordedCalls);
  const refs: string[] = [];
  for (const key of ['ref', 'target'] as const) {
    const raw = call.arguments[key];
    if (isNonEmptyTrimmedString(raw)) {
      refs.push(raw.trim());
    }
  }
  let resolvedRole: string | null = null;
  let resolvedName = '';
  if (prevSnapText !== null && refs.length > 0) {
    const elements = parseAccessibilitySnapshotElements(prevSnapText);
    const matched = elements.find((el) => refs.includes(el.ref));
    if (matched !== undefined) {
      resolvedRole = matched.role;
      resolvedName = matched.name;
    }
  }
  if (resolvedRole === 'link' || resolvedRole === 'tab' || resolvedRole === 'menuitem') {
    return true;
  }
  const declaredElement = isNonEmptyTrimmedString(call.arguments['element'])
    ? call.arguments['element'].trim()
    : '';
  const candidateLabel = resolvedName.length > 0 ? resolvedName : declaredElement;
  if (candidateLabel.length > 0 && LIKELY_NAVIGATION_CLICK_LABEL_REGEX.test(candidateLabel)) {
    return true;
  }

  // Verify the nearest preceding observable page before this click was ALREADY `boundShot.pageKey`;
  // otherwise we cannot prove this click stayed within `boundShot.pageKey` (fail-closed).
  for (let j = callIndex - 1; j >= 0; j -= 1) {
    const earlier = recordedCalls[j];
    if (
      earlier === undefined ||
      earlier.rejectedByPolicy ||
      earlier.outerIsError ||
      earlier.remoteIsError
    ) {
      continue;
    }
    const earlierSuffix = extractRemoteToolSuffix(earlier.toolName);
    const earlierIdentity = resolveCallPageIdentity(earlier, boundScreenshotsByCallId);
    if (earlierIdentity !== null) {
      return !isSameNavigationEpisodeIdentity(earlierIdentity, boundShot);
    }
    if (earlierSuffix === 'browser_navigate_back' || earlierSuffix === 'browser_navigate') {
      return true;
    }
  }
  return true;
}

interface StructuredActionTarget {
  readonly role: string;
  readonly name: string;
}

interface StructuredActionFieldEntry {
  readonly targetLabels: readonly string[];
  readonly value: string | null;
}

interface StructuredEpisodeActionDescriptor {
  readonly callId: string;
  readonly callIndex: number;
  readonly suffix: string;
  readonly resolvedTargets: readonly StructuredActionTarget[];
  readonly fallbackElementLabels: readonly string[];
  readonly inputValues: readonly string[];
  readonly fieldEntries: readonly StructuredActionFieldEntry[];
  readonly url: string | null;
  readonly resolvedPageKey: string | null;
  readonly resolvedHashRoute: string | null;
  readonly resolvedRouteId: ObservedQaRouteId | null;
  readonly key: string | null;
  readonly submit: boolean;
}

function buildStructuredActionDescriptor(
  call: RecordedMcpCallEntry,
  callIndex: number,
  recordedCalls: readonly RecordedMcpCallEntry[],
): StructuredEpisodeActionDescriptor {
  const suffix = extractRemoteToolSuffix(call.toolName);
  const prevSnapText = findNearestPrecedingSnapshotText(callIndex, recordedCalls);
  const elementByRef = new Map<string, ParsedSnapshotElement>();
  if (prevSnapText !== null) {
    for (const el of parseAccessibilitySnapshotElements(prevSnapText)) {
      if (!elementByRef.has(el.ref)) {
        elementByRef.set(el.ref, el);
      }
    }
  }

  const resolvedTargets: StructuredActionTarget[] = [];
  const fallbackElementLabels: string[] = [];
  const inputValues: string[] = [];
  const fieldEntries: StructuredActionFieldEntry[] = [];

  const resolveDirectRef = (): boolean => {
    let matchedNamed = false;
    for (const key of ['ref', 'target'] as const) {
      const raw = call.arguments[key];
      if (!isNonEmptyTrimmedString(raw)) {
        continue;
      }
      const el = elementByRef.get(raw.trim());
      if (el !== undefined) {
        resolvedTargets.push({ role: el.role, name: el.name });
        if (el.name.trim().length > 0) {
          matchedNamed = true;
        }
      }
    }
    return matchedNamed;
  };

  if (
    suffix === 'browser_click' ||
    suffix === 'browser_type' ||
    suffix === 'browser_select_option'
  ) {
    const matchedNamedRef = resolveDirectRef();
    if (!matchedNamedRef && isNonEmptyTrimmedString(call.arguments['element'])) {
      fallbackElementLabels.push(call.arguments['element'].trim());
    }
    if (suffix === 'browser_type' && isNonEmptyTrimmedString(call.arguments['text'])) {
      inputValues.push(call.arguments['text'].trim());
    }
    if (suffix === 'browser_select_option') {
      if (Array.isArray(call.arguments['values'])) {
        for (const v of call.arguments['values']) {
          if (isNonEmptyTrimmedString(v)) {
            inputValues.push(v.trim());
          }
        }
      } else if (isNonEmptyTrimmedString(call.arguments['value'])) {
        inputValues.push(call.arguments['value'].trim());
      }
    }
  } else if (suffix === 'browser_fill_form' && Array.isArray(call.arguments['fields'])) {
    for (const rawField of call.arguments['fields']) {
      if (!isPlainRecord(rawField)) {
        continue;
      }
      const fieldTargetLabels: string[] = [];
      let fieldResolvedNamed = false;
      for (const refKey of ['ref', 'target'] as const) {
        const rawRef = rawField[refKey];
        if (!isNonEmptyTrimmedString(rawRef)) {
          continue;
        }
        const el = elementByRef.get(rawRef.trim());
        if (el !== undefined) {
          resolvedTargets.push({ role: el.role, name: el.name });
          if (el.name.trim().length > 0) {
            fieldTargetLabels.push(el.name.trim(), `${el.role} ${el.name.trim()}`);
            fieldResolvedNamed = true;
          }
        }
      }
      if (!fieldResolvedNamed && isNonEmptyTrimmedString(rawField['name'])) {
        const fname = rawField['name'].trim();
        fallbackElementLabels.push(fname);
        fieldTargetLabels.push(fname);
      }
      const val = isNonEmptyTrimmedString(rawField['value']) ? rawField['value'].trim() : null;
      if (val !== null) {
        inputValues.push(val);
      }
      fieldEntries.push({ targetLabels: fieldTargetLabels, value: val });
    }
  }

  const key =
    suffix === 'browser_press_key' && isNonEmptyTrimmedString(call.arguments['key'])
      ? call.arguments['key'].trim()
      : null;
  const url =
    suffix === 'browser_navigate' && isNonEmptyTrimmedString(call.arguments['url'])
      ? call.arguments['url'].trim()
      : null;
  const submit = suffix === 'browser_type' && call.arguments['submit'] === true;

  const outputInfo = isNonEmptyTrimmedString(call.outputText)
    ? parseSnapshotPageInfo(call.outputText)
    : null;
  const identitySourceUrl = outputInfo?.url ?? url;
  const identity =
    identitySourceUrl !== null ? parseRouterFaithfulPageIdentity(identitySourceUrl) : null;

  return {
    callId: call.callId,
    callIndex,
    suffix,
    resolvedTargets,
    fallbackElementLabels,
    inputValues,
    fieldEntries,
    url,
    resolvedPageKey: identity?.pageKey ?? null,
    resolvedHashRoute: identity?.hashRoute ?? null,
    resolvedRouteId: identity?.routeId ?? null,
    key,
    submit,
  };
}

type ClaimedInteractionKind =
  | 'click'
  | 'type'
  | 'select'
  | 'press'
  | 'navigate'
  | 'navigate_back';

interface ClaimedInteraction {
  readonly clauseIndex: number;
  readonly kind: ClaimedInteractionKind;
  readonly target: string;
  readonly targetRole: 'control' | 'value' | 'route' | 'key' | 'control_or_value';
}

interface ExtractedUserActionInteractions {
  readonly claimedInteractions: readonly ClaimedInteraction[];
  readonly unresolvedActionClauses: readonly string[];
}

function splitActionClausesOutsideQuotes(text: string): string[] {
  const clauses: string[] = [];
  let current = '';
  let quoteClose: string | null = null;

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      clauses.push(trimmed);
    }
    current = '';
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoteClose !== null) {
      current += ch;
      if (ch === quoteClose) {
        quoteClose = null;
      }
      continue;
    }

    if (ch === '"' || ch === '`') {
      quoteClose = ch;
      current += ch;
      continue;
    }
    if (ch === '「') {
      quoteClose = '」';
      current += ch;
      continue;
    }
    if (ch === '『') {
      quoteClose = '』';
      current += ch;
      continue;
    }
    if (ch === '【') {
      quoteClose = '】';
      current += ch;
      continue;
    }
    if (ch === "'") {
      const prevCh = i > 0 ? text[i - 1]! : '';
      const nextCh = i + 1 < text.length ? text[i + 1]! : '';
      if (!/[A-Za-z0-9]/.test(prevCh) || !/[A-Za-z0-9]/.test(nextCh)) {
        quoteClose = "'";
      }
      current += ch;
      continue;
    }

    // Punctuation separators
    if (ch === ',' || ch === '，' || ch === ';' || ch === '；' || ch === '。' || ch === '\n' || ch === '→') {
      flush();
      continue;
    }
    if (ch === '-' && text[i + 1] === '>') {
      flush();
      i += 1;
      continue;
    }

    const rest = text.slice(i);
    // Chinese sequential connectors outside quotes
    const zhSeqMatch = /^(?:然后|并且|接着|随后)/.exec(rest);
    if (zhSeqMatch !== null) {
      flush();
      i += zhSeqMatch[0]!.length - 1;
      continue;
    }
    if (
      ch === '并' &&
      (i === 0 || !/[合一]/.test(text[i - 1]!)) &&
      /^(?:点击|按下|输入|填写|键入|提交|选择|切换|展开|收起|刷新|勾选|滚动|导航|跳转|返回|执行|触发|演练|批准|审批|拒绝|创建|连接|解决|暂停|编译|发布|修改|保存|下载|上传|在|向|对|将|把)/.test(
        rest.slice(1).trimStart(),
      )
    ) {
      flush();
      continue;
    }
    if (
      ch === '后' &&
      /^(?:再)?(?:点击|按下|输入|填写|键入|提交|选择|切换|展开|收起|刷新|勾选|滚动|导航|跳转|返回|执行|触发|演练|批准|审批|拒绝|创建|连接|解决|暂停|编译|发布|修改|保存|下载|上传|在|向|对|将|把)/.test(
        rest.slice(1).trimStart(),
      )
    ) {
      flush();
      if (text[i + 1] === '再') {
        i += 1;
      }
      continue;
    }
    if (
      ch === '再' &&
      (i === 0 || !/[不未无]/.test(text[i - 1]!)) &&
      /^(?:点击|按下|输入|填写|键入|提交|选择|切换|展开|收起|刷新|勾选|滚动|导航|跳转|返回|执行|触发|演练|批准|审批|拒绝|创建|连接|解决|暂停|编译|发布|修改|保存|下载|上传|在|向|对|将|把)/.test(
        rest.slice(1).trimStart(),
      )
    ) {
      flush();
      continue;
    }

    // English sequential connectors (`then`, `followed by`, `and <action-verb>`) outside quotes
    if (i === 0 || /\s/.test(text[i - 1]!)) {
      const enThenMatch = /^(?:and\s+then|then|followed\s+by)\b/i.exec(rest);
      if (enThenMatch !== null) {
        flush();
        i += enThenMatch[0]!.length - 1;
        continue;
      }
      const enAndActionMatch =
        /^and\s+(?=(?:click|tap|press|toggle|expand|refresh|submit|type|fill|enter|input|select|choose|scroll|navigate|go\s+back|go\s+to|open|switch|execute|run|trigger|drill|approve|reject|create|connect|resolve|suspend|compile|promote|revise|delete|save|upload|download)\b)/i.exec(
          rest,
        );
      if (enAndActionMatch !== null) {
        flush();
        i += enAndActionMatch[0]!.length - 1;
        continue;
      }
    }

    current += ch;
  }
  flush();
  return clauses;
}

interface PositionedQuotedLiteral {
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

function extractPositionedQuotedUiLiterals(text: string): PositionedQuotedLiteral[] {
  const results: PositionedQuotedLiteral[] = [];
  const patterns = [
    /"([^"\n]{1,80})"/g,
    /「([^」\n]{1,80})」/g,
    /『([^』\n]{1,80})』/g,
    /【([^】\n]{1,80})】/g,
    /`([^`\n]{1,80})`/g,
    /(?<![A-Za-z0-9])'([^'\n]{1,80})'(?![A-Za-z0-9])/g,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const val = m[1]!.trim();
      const start = m.index ?? -1;
      if (val.length >= 1 && start >= 0) {
        const end = start + m[0]!.length;
        const overlaps = results.some((r) => !(end <= r.start || start >= r.end));
        if (!overlaps) {
          results.push({ value: val, start, end });
        }
      }
    }
  }
  results.sort((a, b) => a.start - b.start);
  return results;
}

function normalizePressKeyName(raw: string): string {
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'esc' || lowered === 'escape') return 'escape';
  if (lowered === 'return' || lowered === 'enter' || lowered === '回车') return 'enter';
  if (lowered === 'space' || lowered === ' ' || lowered === '空格') return 'space';
  if (lowered === 'backspace' || lowered === '退格') return 'backspace';
  if (lowered === 'pagedown' || lowered === '翻页' || lowered === '向下滚动' || lowered === '下滑') {
    return 'pagedown';
  }
  if (lowered === 'pageup' || lowered === '向上滚动' || lowered === '上滑') {
    return 'pageup';
  }
  return lowered;
}

function extractClaimedInteractionsFromUserAction(params: {
  readonly userAction: string;
  readonly boundPageKey: string;
  readonly knownControlNames: readonly string[];
}): ExtractedUserActionInteractions {
  const clauses = splitActionClausesOutsideQuotes(params.userAction);
  const claimedInteractions: ClaimedInteraction[] = [];
  const unresolvedActionClauses: string[] = [];

  // Sort known control names longest-first so compound labels match before substrings
  const sortedKnownControls = [...new Set(params.knownControlNames)]
    .filter((name) => {
      const trimmed = name.trim();
      const norm = normalizeTextForSubstrSearch(trimmed);
      if (GENERIC_QA_CORROBORATION_TOKENS.has(norm)) {
        return false;
      }
      return /[\u4e00-\u9fa5]{2,}/.test(trimmed) || trimmed.length >= 3;
    })
    .sort((a, b) => b.length - a.length);

  for (let clauseIdx = 0; clauseIdx < clauses.length; clauseIdx += 1) {
    const clause = clauses[clauseIdx]!;
    if (!INTERACTIVE_USER_ACTION_REGEX.test(clause)) {
      continue;
    }

    const hasNavBack = /\bgo\s+back\b|浏览器返回|返回上一页|点击返回|后退/i.test(clause);
    const hasType = INTERACTIVE_TYPE_INTENT_REGEX.test(clause);
    const hasSelect = INTERACTIVE_SELECT_INTENT_REGEX.test(clause);
    const hasPress = INTERACTIVE_PRESS_INTENT_REGEX.test(clause);
    const hasNav = !hasNavBack && INTERACTIVE_NAVIGATE_INTENT_REGEX.test(clause);
    const hasClick = INTERACTIVE_CLICK_INTENT_REGEX.test(clause);
    const hasNonNavAction = hasClick || hasType || hasSelect || hasPress;

    const clauseItems: ClaimedInteraction[] = [];
    const maskedSpans: Array<{ readonly start: number; readonly end: number }> = [];

    if (hasNavBack) {
      clauseItems.push({
        clauseIndex: clauseIdx,
        kind: 'navigate_back',
        target: 'back',
        targetRole: 'route',
      });
    }

    // Hash routes in clause
    for (const m of clause.matchAll(/#\/[^\s()[\]【】（）"'`,;。、]+/g)) {
      const routeToken = m[0]!;
      const start = m.index ?? 0;
      const end = start + routeToken.length;
      maskedSpans.push({ start, end });
      const prefix = clause.slice(Math.max(0, start - 16), start);
      const isLocativeContext =
        hasNonNavAction &&
        !hasNav &&
        (/(?:^|\s)(?:on|in|at)\s+(?:page\s+)?$/i.test(prefix) || /(?:在|位于)\s*(?:页面\s*)?$/.test(prefix));
      const parsedRoute = parseRouterFaithfulPageIdentity(routeToken);
      if (isLocativeContext && parsedRoute.pageKey === params.boundPageKey) {
        // Pure locative page context agreeing with bound capture pageKey (e.g. `Click "X" on #/ops/system`)
        continue;
      }
      clauseItems.push({
        clauseIndex: clauseIdx,
        kind: 'navigate',
        target: routeToken,
        targetRole: 'route',
      });
    }

    // Quoted literals in clause (preserving position for control vs value disambiguation)
    const quotedLiterals = extractPositionedQuotedUiLiterals(clause);
    const typeVerbMatch =
      /\b(?:type(?:d|ing)?|fill(?:ed|ing)?|enter(?:ed|ing)?|input(?:ted|ting)?)\b|(?:输入|填写|键入)/i.exec(
        clause,
      );
    const selectVerbMatch = /\b(?:select(?:ed|ing)?|choose|chose)\b|(?:选择|下拉)/i.exec(clause);

    for (const q of quotedLiterals) {
      maskedSpans.push({ start: q.start, end: q.end });
      const before = clause.slice(Math.max(0, q.start - 18), q.start);
      const after = clause.slice(q.end, Math.min(clause.length, q.end + 18));

      if (hasType) {
        let targetRole: ClaimedInteraction['targetRole'] = 'control_or_value';
        if (quotedLiterals.length >= 2) {
          if (
            /(?:在|向|对|into|in)\s*$/i.test(before) ||
            /^\s*(?:输入框|文本框|表单项|字段|栏|field|input|textbox|box)/i.test(after) ||
            (/\bwith\b/i.test(after) && /\bfill(?:ed|ing)?\b/i.test(before)) ||
            (typeVerbMatch !== null && q.end <= typeVerbMatch.index)
          ) {
            targetRole = 'control';
          } else {
            targetRole = 'value';
          }
        } else if (
          /(?:在|向|into|in)\s*$/i.test(before) ||
          /^\s*(?:输入框|文本框|表单项|字段|field|input|textbox|box)/i.test(after)
        ) {
          targetRole = 'control';
        } else if (/\bwith\b\s*$/i.test(before)) {
          targetRole = 'value';
        }
        clauseItems.push({
          clauseIndex: clauseIdx,
          kind: 'type',
          target: q.value,
          targetRole,
        });
      } else if (hasSelect) {
        let targetRole: ClaimedInteraction['targetRole'] = 'control_or_value';
        if (quotedLiterals.length >= 2) {
          if (
            /(?:在|in|from)\s*$/i.test(before) ||
            /^\s*(?:下拉|下拉框|选择器|dropdown|select|combobox|field)/i.test(after) ||
            (selectVerbMatch !== null && q.end <= selectVerbMatch.index)
          ) {
            targetRole = 'control';
          } else {
            targetRole = 'value';
          }
        }
        clauseItems.push({
          clauseIndex: clauseIdx,
          kind: 'select',
          target: q.value,
          targetRole,
        });
      } else if (hasPress && !hasClick) {
        clauseItems.push({
          clauseIndex: clauseIdx,
          kind: 'press',
          target: normalizePressKeyName(q.value),
          targetRole: 'key',
        });
      } else if (hasNav && !hasClick) {
        clauseItems.push({
          clauseIndex: clauseIdx,
          kind: 'navigate',
          target: q.value,
          targetRole: 'control',
        });
      } else {
        clauseItems.push({
          clauseIndex: clauseIdx,
          kind: 'click',
          target: q.value,
          targetRole: 'control',
        });
      }
    }

    // Unquoted known snapshot control names outside already-extracted spans
    const chars = [...clause];
    for (const span of maskedSpans) {
      for (let p = span.start; p < span.end && p < chars.length; p += 1) {
        chars[p] = ' ';
      }
    }
    let remainingClause = chars.join('');
    let normRemaining = normalizeTextForSubstrSearch(remainingClause);
    for (const ctrlName of sortedKnownControls) {
      const normCtrl = normalizeTextForSubstrSearch(ctrlName);
      if (normCtrl.length === 0) {
        continue;
      }
      const hitIdx = normRemaining.indexOf(normCtrl);
      if (hitIdx < 0) {
        continue;
      }
      const alreadyCovered = clauseItems.some(
        (item) => normalizeTextForSubstrSearch(item.target) === normCtrl,
      );
      if (!alreadyCovered) {
        const kind: ClaimedInteractionKind = hasType
          ? 'type'
          : hasSelect
            ? 'select'
            : hasNav && !hasClick
              ? 'navigate'
              : 'click';
        clauseItems.push({
          clauseIndex: clauseIdx,
          kind,
          target: ctrlName,
          targetRole: 'control',
        });
      }
      // Mask out matched span so shorter substrings do not double-match
      normRemaining =
        normRemaining.slice(0, hitIdx) +
        ' '.repeat(normCtrl.length) +
        normRemaining.slice(hitIdx + normCtrl.length);
      remainingClause = normRemaining;
    }

    // Explicit key / scroll direction when hasPress and no press item yet
    if (hasPress && !clauseItems.some((item) => item.kind === 'press')) {
      const keyMatch =
        /\b(Enter|Escape|Esc|Tab|Space|Backspace|Delete|PageDown|PageUp|Home|End|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)\b|(回车|空格|退格|翻页|向下滚动|下滑|向上滚动|上滑)/i.exec(
          clause,
        );
      if (keyMatch !== null) {
        const matchedKey = keyMatch[1] ?? keyMatch[2] ?? '';
        clauseItems.push({
          clauseIndex: clauseIdx,
          kind: 'press',
          target: normalizePressKeyName(matchedKey),
          targetRole: 'key',
        });
      } else if (/\bscroll\s+down\b/i.test(clause)) {
        clauseItems.push({
          clauseIndex: clauseIdx,
          kind: 'press',
          target: 'pagedown',
          targetRole: 'key',
        });
      } else if (/\bscroll\s+up\b/i.test(clause)) {
        clauseItems.push({
          clauseIndex: clauseIdx,
          kind: 'press',
          target: 'pageup',
          targetRole: 'key',
        });
      }
    }

    if (clauseItems.length === 0) {
      unresolvedActionClauses.push(clause);
    } else {
      claimedInteractions.push(...clauseItems);
    }
  }

  return { claimedInteractions, unresolvedActionClauses };
}

function getDescriptorTargetLabels(desc: StructuredEpisodeActionDescriptor): string[] {
  const namedResolved = desc.resolvedTargets
    .filter((t) => t.name.trim().length > 0)
    .flatMap((t) => [t.name.trim(), `${t.role} ${t.name.trim()}`]);
  const fieldTargetLabels = desc.fieldEntries.flatMap((f) => f.targetLabels);
  if (namedResolved.length > 0) {
    return [...new Set([...namedResolved, ...fieldTargetLabels])];
  }
  return [...new Set([...desc.fallbackElementLabels, ...fieldTargetLabels])];
}

function targetStringsMatch(hint: string, candidate: string): boolean {
  const normHint = normalizeTextForSubstrSearch(hint);
  const normCandidate = normalizeTextForSubstrSearch(candidate);
  if (normHint.length === 0 || normCandidate.length === 0) {
    return false;
  }
  if (normCandidate === normHint) {
    return true;
  }
  if (normHint.length >= 2 && normCandidate.includes(normHint)) {
    return true;
  }
  if (
    normCandidate.length >= 2 &&
    !GENERIC_QA_CORROBORATION_TOKENS.has(normCandidate) &&
    normHint.includes(normCandidate)
  ) {
    return true;
  }
  return false;
}

function valueStringsMatch(claimedValue: string, recordedValue: string): boolean {
  const normClaimed = normalizeTextForSubstrSearch(claimedValue);
  const normRecorded = normalizeTextForSubstrSearch(recordedValue);
  if (normClaimed.length === 0 || normRecorded.length === 0) {
    return false;
  }
  return normRecorded === normClaimed || (normClaimed.length >= 2 && normRecorded.includes(normClaimed));
}

function pressKeysMatch(claimedKey: string, recordedKey: string): boolean {
  const normClaimed = normalizePressKeyName(claimedKey);
  const normRecorded = normalizePressKeyName(recordedKey);
  if (normClaimed === normRecorded) {
    return true;
  }
  if (normClaimed === 'pagedown' && normRecorded === 'arrowdown') {
    return true;
  }
  if (normClaimed === 'pageup' && normRecorded === 'arrowup') {
    return true;
  }
  return false;
}

function doesActionDescriptorMatchClaimedInteraction(
  claimed: ClaimedInteraction,
  desc: StructuredEpisodeActionDescriptor,
): boolean {
  const targetLabels = getDescriptorTargetLabels(desc);

  if (claimed.kind === 'navigate_back') {
    return desc.suffix === 'browser_navigate_back';
  }

  if (claimed.kind === 'navigate') {
    if (desc.suffix !== 'browser_navigate' && desc.suffix !== 'browser_click') {
      return false;
    }
    if (claimed.targetRole === 'route') {
      const parsedClaim = parseRouterFaithfulPageIdentity(claimed.target);
      return desc.resolvedPageKey !== null && desc.resolvedPageKey === parsedClaim.pageKey;
    }
    if (targetLabels.some((lbl) => targetStringsMatch(claimed.target, lbl))) {
      return true;
    }
    return (
      desc.resolvedRouteId !== null &&
      matchesExactCanonicalRouteLabel(claimed.target, desc.resolvedRouteId)
    );
  }

  if (claimed.kind === 'press') {
    return (
      desc.suffix === 'browser_press_key' &&
      desc.key !== null &&
      pressKeysMatch(claimed.target, desc.key)
    );
  }

  if (claimed.kind === 'type') {
    if (desc.suffix !== 'browser_type' && desc.suffix !== 'browser_fill_form') {
      return false;
    }
    if (claimed.targetRole === 'control') {
      return targetLabels.some((lbl) => targetStringsMatch(claimed.target, lbl));
    }
    if (claimed.targetRole === 'value') {
      return desc.inputValues.some((val) => valueStringsMatch(claimed.target, val));
    }
    return (
      targetLabels.some((lbl) => targetStringsMatch(claimed.target, lbl)) ||
      desc.inputValues.some((val) => valueStringsMatch(claimed.target, val))
    );
  }

  if (claimed.kind === 'select') {
    if (
      desc.suffix !== 'browser_select_option' &&
      desc.suffix !== 'browser_click' &&
      desc.suffix !== 'browser_fill_form'
    ) {
      return false;
    }
    if (claimed.targetRole === 'control') {
      return targetLabels.some((lbl) => targetStringsMatch(claimed.target, lbl));
    }
    if (claimed.targetRole === 'value') {
      return (
        desc.inputValues.some((val) => valueStringsMatch(claimed.target, val)) ||
        (desc.suffix === 'browser_click' &&
          targetLabels.some((lbl) => targetStringsMatch(claimed.target, lbl)))
      );
    }
    return (
      desc.inputValues.some((val) => valueStringsMatch(claimed.target, val)) ||
      targetLabels.some((lbl) => targetStringsMatch(claimed.target, lbl))
    );
  }

  // claimed.kind === 'click'
  if (
    desc.suffix !== 'browser_click' &&
    !(desc.suffix === 'browser_type' && desc.submit) &&
    desc.suffix !== 'browser_fill_form'
  ) {
    return false;
  }
  return targetLabels.some((lbl) => targetStringsMatch(claimed.target, lbl));
}

function doesActionDescriptorMatchTypeControlAndValuePair(
  controlTarget: string,
  valueTarget: string,
  desc: StructuredEpisodeActionDescriptor,
): boolean {
  if (desc.suffix === 'browser_type') {
    const targetLabels = getDescriptorTargetLabels(desc);
    return (
      targetLabels.some((lbl) => targetStringsMatch(controlTarget, lbl)) &&
      desc.inputValues.some((val) => valueStringsMatch(valueTarget, val))
    );
  }
  if (desc.suffix === 'browser_fill_form') {
    return desc.fieldEntries.some(
      (entry) =>
        entry.value !== null &&
        valueStringsMatch(valueTarget, entry.value) &&
        entry.targetLabels.some((lbl) => targetStringsMatch(controlTarget, lbl)),
    );
  }
  return false;
}

interface ClauseOrderMatchResult {
  readonly matched: boolean;
  readonly failedClauseIndex?: number;
  readonly failedLabel?: string;
}

/**
 * Verifies that claimed interaction clauses occurred in strictly chronological order
 * across successive `clauseIndex` steps (F-002).
 *
 * Within a single clause, multiple fields (e.g. a single `browser_fill_form` call or
 * parallel `browser_type` entries) may match at indices `> prevClauseMaxCallIndex` and
 * advance `prevClauseMaxCallIndex = max(matchedIndicesForClause)`. Across distinct
 * successive clauses (`clause 0 -> clause 1 -> ...`), every requirement in clause `k`
 * MUST match a recorded descriptor strictly AFTER `prevClauseMaxCallIndex`.
 *
 * Choosing the earliest matching descriptor `> prevClauseMaxCallIndex` for each
 * requirement within clause `k` minimizes `clauseMaxCallIndex`, which is provably
 * optimal for satisfying all downstream clauses.
 */
function matchClaimedInteractionClausesInOrder(
  claimedInteractions: readonly ClaimedInteraction[],
  structuredDescriptors: readonly StructuredEpisodeActionDescriptor[],
): ClauseOrderMatchResult {
  if (claimedInteractions.length === 0) {
    return { matched: true };
  }

  const sortedDescriptors = [...structuredDescriptors].sort((a, b) => a.callIndex - b.callIndex);
  const byClauseIndex = new Map<number, ClaimedInteraction[]>();
  for (const claimed of claimedInteractions) {
    const list = byClauseIndex.get(claimed.clauseIndex) ?? [];
    list.push(claimed);
    byClauseIndex.set(claimed.clauseIndex, list);
  }
  const orderedClauseIndices = [...byClauseIndex.keys()].sort((a, b) => a - b);

  let prevClauseMaxCallIndex = -1;
  for (const clauseIndex of orderedClauseIndices) {
    const clauseItems = byClauseIndex.get(clauseIndex)!;
    const requirements: Array<{
      readonly label: string;
      readonly matches: (desc: StructuredEpisodeActionDescriptor) => boolean;
    }> = [];

    const typeItems = clauseItems.filter((item) => item.kind === 'type');
    const nonTypeItems = clauseItems.filter((item) => item.kind !== 'type');
    const typeControls = typeItems.filter((item) => item.targetRole === 'control');
    const typeValues = typeItems.filter((item) => item.targetRole === 'value');
    const typeOthers = typeItems.filter(
      (item) => item.targetRole !== 'control' && item.targetRole !== 'value',
    );

    if (typeControls.length > 0 && typeValues.length > 0) {
      for (const ctrl of typeControls) {
        for (const val of typeValues) {
          requirements.push({
            label: `type("${ctrl.target}"="${val.target}")`,
            matches: (desc) =>
              doesActionDescriptorMatchTypeControlAndValuePair(ctrl.target, val.target, desc),
          });
        }
      }
      for (const item of typeOthers) {
        requirements.push({
          label: `${item.kind}:"${item.target}"`,
          matches: (desc) => doesActionDescriptorMatchClaimedInteraction(item, desc),
        });
      }
    } else {
      for (const item of typeItems) {
        requirements.push({
          label: `${item.kind}:"${item.target}"`,
          matches: (desc) => doesActionDescriptorMatchClaimedInteraction(item, desc),
        });
      }
    }

    for (const item of nonTypeItems) {
      requirements.push({
        label: `${item.kind}:"${item.target}"`,
        matches: (desc) => doesActionDescriptorMatchClaimedInteraction(item, desc),
      });
    }

    let clauseMaxCallIndex = prevClauseMaxCallIndex;
    for (const req of requirements) {
      const earliestMatch = sortedDescriptors.find(
        (desc) => desc.callIndex > prevClauseMaxCallIndex && req.matches(desc),
      );
      if (earliestMatch === undefined) {
        return {
          matched: false,
          failedClauseIndex: clauseIndex,
          failedLabel: req.label,
        };
      }
      if (earliestMatch.callIndex > clauseMaxCallIndex) {
        clauseMaxCallIndex = earliestMatch.callIndex;
      }
    }
    prevClauseMaxCallIndex = clauseMaxCallIndex;
  }

  return { matched: true };
}

function isActionCallKindCompatible(
  userAction: string,
  actionSuffix: string,
  callArgs: Readonly<Record<string, unknown>>,
): boolean {
  const wantsClick = INTERACTIVE_CLICK_INTENT_REGEX.test(userAction);
  const wantsType = INTERACTIVE_TYPE_INTENT_REGEX.test(userAction);
  const wantsSelect = INTERACTIVE_SELECT_INTENT_REGEX.test(userAction);
  const wantsPress = INTERACTIVE_PRESS_INTENT_REGEX.test(userAction);
  const wantsNavigate = INTERACTIVE_NAVIGATE_INTENT_REGEX.test(userAction);

  if (wantsClick) {
    if (
      actionSuffix === 'browser_click' ||
      actionSuffix === 'browser_press_key' ||
      actionSuffix === 'browser_fill_form' ||
      (actionSuffix === 'browser_type' && callArgs['submit'] === true)
    ) {
      return true;
    }
    // Navigation alone NEVER satisfies an explicit click/submit/execute/drill claim.
    if (!wantsType && !wantsSelect && !wantsPress) {
      return false;
    }
  }
  if (wantsType) {
    if (actionSuffix === 'browser_type' || actionSuffix === 'browser_fill_form') {
      return true;
    }
    if (!wantsClick && !wantsSelect && !wantsPress) {
      return false;
    }
  }
  if (wantsSelect) {
    if (
      actionSuffix === 'browser_select_option' ||
      actionSuffix === 'browser_click' ||
      actionSuffix === 'browser_fill_form'
    ) {
      return true;
    }
    if (!wantsClick && !wantsType && !wantsPress) {
      return false;
    }
  }
  if (wantsPress) {
    if (actionSuffix === 'browser_press_key') {
      return true;
    }
  }
  if (wantsNavigate) {
    if (
      actionSuffix === 'browser_navigate' ||
      actionSuffix === 'browser_navigate_back' ||
      actionSuffix === 'browser_click'
    ) {
      return true;
    }
  }
  return !wantsClick && !wantsType && !wantsSelect && !wantsPress && !wantsNavigate;
}

interface ControlStatePolarityClaims {
  readonly claimsDisabled: boolean;
  readonly claimsEnabled: boolean;
  readonly claimsSelected: boolean;
  readonly claimsNotSelected: boolean;
  readonly claimsExpanded: boolean;
  readonly claimsNotExpanded: boolean;
}

const NEGATED_ENABLED_STATE_REGEX_GLOBAL =
  /(?:\b(?:not|never|no\s+longer|isn['’]t|is\s+not|aren['’]t|are\s+not|wasn['’]t|was\s+not|should\s+not|shouldn['’]t|must\s+not|mustn['’]t|cannot|can['’]t|could\s+not|couldn['’]t|unable\s+to)\s+(?:be\s+)?(?:currently\s+|actually\s+|really\s+|even\s+|still\s+|yet\s+|now\s+|properly\s+|visually\s+|remain\s+|stay\s+)?(?:clickable|enabled|active|interactive|actionable|clicked|activated)\b|\b(?:cannot|can['’]t|could\s+not|couldn['’]t|unable\s+to|impossible\s+to|fail(?:s|ed)?\s+to)\s+(?:currently\s+|actually\s+|even\s+|properly\s+)?(?:click|tap|press|activate|use|interact\s+with)\b|\b(?:unclickable|non-?clickable|inoperable|greyed[- ]?out|grayed[- ]?out)\b|(?:(?:不可|无法|不能|不应(?:该|当)?|不得)(?:正常|直接|真正|有效|继续|仍)?(?:可)?(?:被)?(?:点击|使用|操作|执行|启用|激活)|(?:未|没有|并未)(?:被)?(?:启用|激活|开启)|(?:不可用|点不了|点不动)))/gi;

const NEGATED_DISABLED_STATE_REGEX_GLOBAL =
  /(?:\b(?:not|never|no\s+longer|isn['’]t|is\s+not|aren['’]t|are\s+not|wasn['’]t|was\s+not|should\s+not|shouldn['’]t|must\s+not|mustn['’]t)\s+(?:be\s+)?(?:currently\s+|actually\s+|really\s+|even\s+|still\s+|yet\s+|now\s+|properly\s+|visually\s+|remain\s+|stay\s+)?(?:disabled|greyed[- ]?out|grayed[- ]?out|unclickable|non-?clickable|inactive)\b|(?:未禁用|未被禁用|没有禁用|没有被禁用|并未禁用|并未被禁用|不禁用|非禁用|不应(?:该|当)?禁用|不得禁用|未置灰|没有置灰|并未置灰|未灰显|不是禁用|并非禁用))/gi;

const POSITIVE_DISABLED_STATE_REGEX =
  /(?:\bdisabled\b|(?:已禁用|被禁用|处于禁用|呈禁用|禁用状态|保持禁用|应禁用|禁用|置灰|灰显))/i;

const POSITIVE_ENABLED_STATE_REGEX =
  /(?:\b(?:clickable|enabled|interactive|actionable)\b|\b(?:still|remains?|stays?)\s+active\b|(?:仍可点击|仍可执行|仍可操作|可点击|可执行|已启用|处于启用|启用状态))/i;

const NEGATED_SELECTED_STATE_REGEX_GLOBAL =
  /(?:\b(?:not|never|no\s+longer|isn['’]t|is\s+not|aren['’]t|are\s+not|wasn['’]t|was\s+not|should\s+not|shouldn['’]t|must\s+not|mustn['’]t)\s+(?:be\s+)?(?:currently\s+|actually\s+|properly\s+|visually\s+|remain\s+|stay\s+)?(?:selected|active|highlighted|checked)\b|\b(?:unselected|deselected|unchecked)\b|(?:未选中|未被选中|没有选中|没有被选中|并未选中|未高亮|没有高亮|未勾选|取消选中|不应(?:该|当)?选中|不得选中))/gi;

const POSITIVE_SELECTED_STATE_REGEX =
  /(?:\b(?:selected|highlighted|checked)\b|\b(?:still|remains?|stays?|is|currently)\s+active\b|(?:已选中|被选中|处于选中|选中状态|保持选中|仍选中|选中|高亮|已勾选))/i;

const NEGATED_EXPANDED_STATE_REGEX_GLOBAL =
  /(?:\b(?:not|never|no\s+longer|isn['’]t|is\s+not|aren['’]t|are\s+not|wasn['’]t|was\s+not|should\s+not|shouldn['’]t|must\s+not|mustn['’]t)\s+(?:be\s+)?(?:currently\s+|actually\s+|properly\s+|remain\s+|stay\s+)?(?:expanded|open|opened)\b|\b(?:collapsed|closed|unexpanded)\b|(?:未展开|没有展开|未被展开|并未展开|已收起|被收起|处于收起|收起状态|已折叠|折叠状态|未打开|没有打开|不应(?:该|当)?展开|不得展开))/gi;

const POSITIVE_EXPANDED_STATE_REGEX =
  /(?:\b(?:expanded|opened)\b|\b(?:still|remains?|stays?|is)\s+open\b|(?:已展开|被展开|处于展开|展开状态|仍展开|保持展开|未收起|未折叠))/i;

function splitTextOutsideQuotesByMode(text: string, mode: 'sentence' | 'subclause'): string[] {
  const parts: string[] = [];
  let current = '';
  let quoteClose: string | null = null;
  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      parts.push(trimmed);
    }
    current = '';
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoteClose !== null) {
      current += ch;
      if (ch === quoteClose) {
        quoteClose = null;
      }
      continue;
    }
    if (ch === '"' || ch === '`') {
      quoteClose = ch;
      current += ch;
      continue;
    }
    if (ch === '「') {
      quoteClose = '」';
      current += ch;
      continue;
    }
    if (ch === '『') {
      quoteClose = '』';
      current += ch;
      continue;
    }
    if (ch === '【') {
      quoteClose = '】';
      current += ch;
      continue;
    }
    if (ch === "'") {
      const prevCh = i > 0 ? text[i - 1]! : '';
      const nextCh = i + 1 < text.length ? text[i + 1]! : '';
      if (!/[A-Za-z0-9]/.test(prevCh) || !/[A-Za-z0-9]/.test(nextCh)) {
        quoteClose = "'";
      }
      current += ch;
      continue;
    }

    if (mode === 'sentence') {
      if (ch === '。' || ch === ';' || ch === '；' || ch === '\n' || ch === '!' || ch === '！') {
        flush();
        continue;
      }
      if (
        ch === '.' &&
        (i === 0 || !/[0-9]/.test(text[i - 1]!)) &&
        (i + 1 >= text.length || /\s/.test(text[i + 1]!))
      ) {
        flush();
        continue;
      }
    } else {
      if (ch === ',' || ch === '，') {
        flush();
        continue;
      }
      const rest = text.slice(i);
      const zhContrast = /^(?:但是|然而|但|而|却)/.exec(rest);
      if (zhContrast !== null) {
        flush();
        i += zhContrast[0]!.length - 1;
        continue;
      }
      if (i === 0 || /\s/.test(text[i - 1]!)) {
        const enContrast = /^(?:while|whereas|but|however|yet)\b/i.exec(rest);
        if (enContrast !== null) {
          flush();
          i += enContrast[0]!.length - 1;
          continue;
        }
      }
    }

    current += ch;
  }
  flush();
  return parts;
}

function maskControlNameForPolarityCheck(text: string, ctrlName: string): string {
  const escaped = ctrlName
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  if (escaped.length === 0) {
    return text;
  }
  return text.replace(new RegExp(escaped, 'gi'), ' ');
}

function evaluatePolarityOnMaskedSegment(masked: string): ControlStatePolarityClaims {
  NEGATED_ENABLED_STATE_REGEX_GLOBAL.lastIndex = 0;
  const hasNegEnabled = NEGATED_ENABLED_STATE_REGEX_GLOBAL.test(masked);
  NEGATED_ENABLED_STATE_REGEX_GLOBAL.lastIndex = 0;
  const withoutNegEnabled = masked.replace(NEGATED_ENABLED_STATE_REGEX_GLOBAL, ' ');

  NEGATED_DISABLED_STATE_REGEX_GLOBAL.lastIndex = 0;
  const hasNegDisabled = NEGATED_DISABLED_STATE_REGEX_GLOBAL.test(masked);
  NEGATED_DISABLED_STATE_REGEX_GLOBAL.lastIndex = 0;
  const withoutNegDisabled = masked.replace(NEGATED_DISABLED_STATE_REGEX_GLOBAL, ' ');

  const claimsDisabled = hasNegEnabled || POSITIVE_DISABLED_STATE_REGEX.test(withoutNegDisabled);
  const claimsEnabled = hasNegDisabled || POSITIVE_ENABLED_STATE_REGEX.test(withoutNegEnabled);

  NEGATED_SELECTED_STATE_REGEX_GLOBAL.lastIndex = 0;
  const claimsNotSelected = NEGATED_SELECTED_STATE_REGEX_GLOBAL.test(masked);
  NEGATED_SELECTED_STATE_REGEX_GLOBAL.lastIndex = 0;
  const withoutNegSelected = masked.replace(NEGATED_SELECTED_STATE_REGEX_GLOBAL, ' ');
  const claimsSelected = POSITIVE_SELECTED_STATE_REGEX.test(withoutNegSelected);

  NEGATED_EXPANDED_STATE_REGEX_GLOBAL.lastIndex = 0;
  const claimsNotExpanded = NEGATED_EXPANDED_STATE_REGEX_GLOBAL.test(masked);
  NEGATED_EXPANDED_STATE_REGEX_GLOBAL.lastIndex = 0;
  const withoutNegExpanded = masked.replace(NEGATED_EXPANDED_STATE_REGEX_GLOBAL, ' ');
  const claimsExpanded = POSITIVE_EXPANDED_STATE_REGEX.test(withoutNegExpanded);

  return {
    claimsDisabled,
    claimsEnabled,
    claimsSelected,
    claimsNotSelected,
    claimsExpanded,
    claimsNotExpanded,
  };
}

function mergePolarityClaims(
  a: ControlStatePolarityClaims,
  b: ControlStatePolarityClaims,
): ControlStatePolarityClaims {
  return {
    claimsDisabled: a.claimsDisabled || b.claimsDisabled,
    claimsEnabled: a.claimsEnabled || b.claimsEnabled,
    claimsSelected: a.claimsSelected || b.claimsSelected,
    claimsNotSelected: a.claimsNotSelected || b.claimsNotSelected,
    claimsExpanded: a.claimsExpanded || b.claimsExpanded,
    claimsNotExpanded: a.claimsNotExpanded || b.claimsNotExpanded,
  };
}

function hasAnyPolarityClaim(p: ControlStatePolarityClaims): boolean {
  return (
    p.claimsDisabled ||
    p.claimsEnabled ||
    p.claimsSelected ||
    p.claimsNotSelected ||
    p.claimsExpanded ||
    p.claimsNotExpanded
  );
}

/**
 * Extracts polarity-aware state assertions scoped to a specific visible control `ctrlName`.
 * Prevents negated phrases (`not clickable`, `不可点击`, `not disabled`, `未禁用`,
 * `not selected`, `not expanded`) from matching the opposite polarity and prevents
 * a control's own label (e.g. "展开工具") from self-triggering a state claim (F-001).
 */
function analyzeControlStatePolarity(
  text: string,
  ctrlName: string,
  otherBoundControlNames: readonly string[],
): ControlStatePolarityClaims {
  const empty: ControlStatePolarityClaims = {
    claimsDisabled: false,
    claimsEnabled: false,
    claimsSelected: false,
    claimsNotSelected: false,
    claimsExpanded: false,
    claimsNotExpanded: false,
  };
  const normCtrlName = normalizeTextForSubstrSearch(ctrlName);
  if (normCtrlName.length === 0 || !normalizeTextForSubstrSearch(text).includes(normCtrlName)) {
    return empty;
  }

  let acc = empty;
  const sentences = splitTextOutsideQuotesByMode(text, 'sentence');
  for (const sentence of sentences) {
    const normSentence = normalizeTextForSubstrSearch(sentence);
    if (!normSentence.includes(normCtrlName)) {
      continue;
    }

    let sentenceSubAcc = empty;
    const subclauses = splitTextOutsideQuotesByMode(sentence, 'subclause');
    for (const sub of subclauses) {
      if (!normalizeTextForSubstrSearch(sub).includes(normCtrlName)) {
        continue;
      }
      const subPolarity = evaluatePolarityOnMaskedSegment(
        maskControlNameForPolarityCheck(sub, ctrlName),
      );
      sentenceSubAcc = mergePolarityClaims(sentenceSubAcc, subPolarity);
    }

    if (hasAnyPolarityClaim(sentenceSubAcc)) {
      acc = mergePolarityClaims(acc, sentenceSubAcc);
      continue;
    }

    // Fall back to the full sentence ONLY when no other distinct bound control appears in the sentence
    // (handles pronoun continuations like `"Export report has no tooltip, yet it is not clickable"`).
    const hasOtherControlInSentence = otherBoundControlNames.some((other) => {
      const normOther = normalizeTextForSubstrSearch(other);
      return (
        normOther.length >= 3 &&
        normOther !== normCtrlName &&
        !normCtrlName.includes(normOther) &&
        !normOther.includes(normCtrlName) &&
        !GENERIC_QA_CORROBORATION_TOKENS.has(normOther) &&
        normSentence.includes(normOther)
      );
    });
    if (!hasOtherControlInSentence) {
      const fullSentencePolarity = evaluatePolarityOnMaskedSegment(
        maskControlNameForPolarityCheck(sentence, ctrlName),
      );
      acc = mergePolarityClaims(acc, fullSentencePolarity);
    }
  }

  return acc;
}

function detectBoundSnapshotContradictions(params: {
  readonly userAction: string;
  readonly actualBehavior: string;
  readonly summary: string;
  readonly boundMainAndDialogText: string;
  readonly boundControls: readonly FlexibleSnapshotElement[];
  readonly allControls?: readonly FlexibleSnapshotElement[];
}): string[] {
  const contradictions: string[] = [];
  const combinedActual = `${params.actualBehavior} ${params.summary}`;
  const normalizedActionAndActual = normalizeTextForSubstrSearch(
    `${params.userAction} ${params.actualBehavior} ${params.summary}`,
  );
  const normalizedSnapshot = normalizeTextForSubstrSearch(params.boundMainAndDialogText);

  // 1. Claiming execution / creation / success for a control that is [disabled] in the bound snapshot
  const claimsPositiveExecution =
    POSITIVE_EXECUTION_CLAIM_REGEX.test(combinedActual) &&
    !NEGATED_OR_BLOCKED_EXECUTION_REGEX.test(combinedActual);
  if (claimsPositiveExecution) {
    for (const ctrl of params.boundControls) {
      if (!ctrl.disabled || ctrl.ariaHidden || ctrl.name.length < 3) {
        continue;
      }
      const normCtrlName = normalizeTextForSubstrSearch(ctrl.name);
      const ctrlTokens = extractSpecificCorroborationTokens(ctrl.name);
      const exactNameHit = normalizedActionAndActual.includes(normCtrlName);
      const tokenHits = ctrlTokens.filter((t) => normalizedActionAndActual.includes(t));
      if (exactNameHit || (ctrlTokens.length >= 2 && tokenHits.length >= 2)) {
        contradictions.push(
          `Contradiction: finding claims execution/success in actualBehavior, but bound snapshot shows ${ctrl.role} "${ctrl.name}" is [disabled].`,
        );
        break;
      }
    }
  }

  // 2. Claiming a created record/drill/backup/item while bound snapshot shows explicit empty/zero-record state
  const claimsRecordCreated =
    POSITIVE_RECORD_CREATION_CLAIM_REGEX.test(combinedActual) &&
    !NEGATED_RECORD_CREATION_REGEX.test(combinedActual) &&
    !NEGATED_OR_BLOCKED_EXECUTION_REGEX.test(combinedActual);
  if (claimsRecordCreated && SNAPSHOT_EMPTY_STATE_REGEX.test(params.boundMainAndDialogText)) {
    contradictions.push(
      'Contradiction: finding claims a record/drill/backup/item was created, but bound snapshot explicitly shows an empty/zero-record state.',
    );
  }

  // 3. Direct false-absence contradiction: claiming a quoted UI label is directly missing when it is verbatim present
  const directAbsenceLiteralRegex =
    /(?:missing|not\s+found|absent|not\s+visible|not\s+displayed|does\s+not\s+(?:show|display)|缺少|缺失|未显示|找不到|不存在|没有显示)\s*[:：]?\s*(?:"([^"\n]{2,60})"|「([^」\n]{2,60})」|『([^』\n]{2,60})』|`([^`\n]{2,60})`)/gi;
  for (const m of params.actualBehavior.matchAll(directAbsenceLiteralRegex)) {
    const claimedMissing = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (claimedMissing.length >= 3) {
      const normMissing = normalizeTextForSubstrSearch(claimedMissing);
      if (normalizedSnapshot.includes(normMissing)) {
        contradictions.push(
          `Contradiction: actualBehavior claims "${claimedMissing}" is missing/not displayed, but "${claimedMissing}" is present in the bound snapshot.`,
        );
      }
    }
  }

  // 4. Direct control-state polarity contradiction (F-001):
  //    e.g., claiming an enabled control is `not clickable`/`disabled`, or a `[disabled]` control is `clickable`/`enabled`.
  const stateCheckControls = params.allControls ?? params.boundControls;
  const visibleControlNames = stateCheckControls
    .filter((c) => !c.ariaHidden && c.name.length >= 3)
    .map((c) => c.name);
  const normActualOnly = normalizeTextForSubstrSearch(params.actualBehavior);
  const checkedPolarityControlKeys = new Set<string>();
  for (const ctrl of stateCheckControls) {
    if (ctrl.ariaHidden || ctrl.name.length < 3) {
      continue;
    }
    const normName = normalizeTextForSubstrSearch(ctrl.name);
    if (
      GENERIC_QA_CORROBORATION_TOKENS.has(normName) ||
      !normActualOnly.includes(normName)
    ) {
      continue;
    }
    const dedupeKey = `${ctrl.role}|${normName}|${String(ctrl.disabled)}|${String(ctrl.rawLine.includes('[selected]'))}|${String(ctrl.rawLine.includes('[expanded]'))}`;
    if (checkedPolarityControlKeys.has(dedupeKey)) {
      continue;
    }
    checkedPolarityControlKeys.add(dedupeKey);

    const polarity = analyzeControlStatePolarity(
      params.actualBehavior,
      ctrl.name,
      visibleControlNames,
    );
    if (!ctrl.disabled && polarity.claimsDisabled && !polarity.claimsEnabled) {
      contradictions.push(
        `Contradiction: actualBehavior claims "${ctrl.name}" is disabled/not clickable, but bound snapshot shows ${ctrl.role} "${ctrl.name}" is enabled (not [disabled]).`,
      );
    } else if (ctrl.disabled && polarity.claimsEnabled && !polarity.claimsDisabled) {
      contradictions.push(
        `Contradiction: actualBehavior claims "${ctrl.name}" is clickable/enabled, but bound snapshot shows ${ctrl.role} "${ctrl.name}" is [disabled].`,
      );
    }
    const isSelected = ctrl.rawLine.includes('[selected]');
    if (isSelected && polarity.claimsNotSelected && !polarity.claimsSelected) {
      contradictions.push(
        `Contradiction: actualBehavior claims "${ctrl.name}" is not selected, but bound snapshot shows ${ctrl.role} "${ctrl.name}" is [selected].`,
      );
    } else if (
      !isSelected &&
      (ctrl.role === 'tab' || ctrl.role === 'option' || ctrl.role === 'treeitem') &&
      polarity.claimsSelected &&
      !polarity.claimsNotSelected
    ) {
      contradictions.push(
        `Contradiction: actualBehavior claims "${ctrl.name}" is selected, but bound snapshot does not show ${ctrl.role} "${ctrl.name}" as [selected].`,
      );
    }
    const isExpanded = ctrl.rawLine.includes('[expanded]');
    if (isExpanded && polarity.claimsNotExpanded && !polarity.claimsExpanded) {
      contradictions.push(
        `Contradiction: actualBehavior claims "${ctrl.name}" is collapsed/not expanded, but bound snapshot shows ${ctrl.role} "${ctrl.name}" is [expanded].`,
      );
    }
  }

  return contradictions;
}

/**
 * Extracts rendered UI chrome & display content from a snapshot while stripping
 * user-typed textbox/searchbox input value payloads so echoing an input value
 * cannot by itself corroborate a UI defect.
 */
function extractChromeAndDisplaySnapshotContent(snapshotText: string): string {
  const visible = extractVisibleSnapshotContent(snapshotText);
  const keptLines: string[] = [];
  let skipTextboxValueIndent: number | null = null;

  for (const line of visible.split(/\r?\n/)) {
    const indentMatch = /^(\s*)/.exec(line);
    const indent = indentMatch !== null ? indentMatch[1]!.length : 0;

    if (skipTextboxValueIndent !== null) {
      if (line.trim().length > 0 && indent > skipTextboxValueIndent) {
        continue;
      }
      skipTextboxValueIndent = null;
    }

    const inputRoleMatch = /^(\s*-\s+'?(?:textbox|searchbox)(?:\s+"(?:[^"\\]|\\.)*")?)\s*:(.*)$/i.exec(
      line,
    );
    if (inputRoleMatch !== null) {
      // Keep the control role & accessible label, drop its typed value payload
      keptLines.push(inputRoleMatch[1]!);
      if (inputRoleMatch[2]!.trim().length === 0) {
        skipTextboxValueIndent = indent;
      }
      continue;
    }
    keptLines.push(line);
  }
  return keptLines.join('\n');
}

function hasDeterministicGeometryOverflowEvidence(
  snapshotText: string,
  boundViewport: string,
): {
  readonly hasOverflowOrClipMeasurement: boolean;
  readonly hasOverlapMeasurement: boolean;
} {
  const viewportWidth = parseViewportWidth(boundViewport) ?? 1440;
  const hasExplicitOverflowMarker =
    /\[(?:clipped|overflow-x|horizontal-overflow)\]/i.test(snapshotText) ||
    /(?:overflow-x:\s*overflow|clipped=true|horizontalOverflow=true)/i.test(snapshotText);
  const parsedElements = parseAccessibilitySnapshotElements(snapshotText);
  const hasBoxOverflowOrCompression = parsedElements.some(
    (el) =>
      !el.ariaHidden &&
      el.box !== undefined &&
      el.box.width > 1 &&
      el.box.height > 1 &&
      (el.box.x + el.box.width > viewportWidth + 2 ||
        el.box.x < -2 ||
        (INTERACTIVE_ACCESSIBILITY_ROLES.has(el.role) &&
          el.name.trim().length > 0 &&
          (el.box.width < 8 || el.box.height < 8))),
  );

  const interactiveWithBox = parsedElements.filter(
    (el) =>
      !el.ariaHidden &&
      INTERACTIVE_ACCESSIBILITY_ROLES.has(el.role) &&
      el.box !== undefined &&
      el.box.width > 1 &&
      el.box.height > 1,
  );
  let hasOverlapMeasurement = false;
  for (let a = 0; a < interactiveWithBox.length && !hasOverlapMeasurement; a += 1) {
    const ba = interactiveWithBox[a]!.box!;
    for (let b = a + 1; b < interactiveWithBox.length; b += 1) {
      const bb = interactiveWithBox[b]!.box!;
      const ox = Math.min(ba.x + ba.width, bb.x + bb.width) - Math.max(ba.x, bb.x);
      const oy = Math.min(ba.y + ba.height, bb.y + bb.height) - Math.max(ba.y, bb.y);
      if (ox > 2 && oy > 2) {
        hasOverlapMeasurement = true;
        break;
      }
    }
  }

  return {
    hasOverflowOrClipMeasurement: hasExplicitOverflowMarker || hasBoxOverflowOrCompression,
    hasOverlapMeasurement: hasExplicitOverflowMarker || hasOverlapMeasurement,
  };
}

function detectUnmeasuredVisualGeometryClaim(params: {
  readonly summary: string;
  readonly actualBehavior: string;
  readonly boundSnapshotText: string;
  readonly boundViewport: string;
}): {
  readonly isVisualGeometryClaim: boolean;
  readonly hasDeterministicMeasurement: boolean;
  readonly reason?: string;
} {
  const combined = `${params.summary}\n${params.actualBehavior}`;
  const isContrastOrPixelStyle = VISUAL_CONTRAST_PIXEL_CLAIM_REGEX.test(combined);
  const isLayoutGeometry = VISUAL_GEOMETRY_CLAIM_REGEX.test(combined);

  if (!isContrastOrPixelStyle && !isLayoutGeometry) {
    return { isVisualGeometryClaim: false, hasDeterministicMeasurement: false };
  }

  if (isContrastOrPixelStyle) {
    const hasContrastMeasurement =
      /\[(?:contrast-ratio|axe-violation|wcag-contrast)=[^\]]+\]/i.test(params.boundSnapshotText);
    if (!hasContrastMeasurement) {
      return {
        isVisualGeometryClaim: true,
        hasDeterministicMeasurement: false,
        reason:
          'Visual/geometry claim requires pixel or bounding-box measurement unavailable in ARIA snapshot text (unmeasured contrast/visual styling claim).',
      };
    }
  }

  if (isLayoutGeometry) {
    if (VISUAL_ALIGNMENT_ONLY_REGEX.test(combined)) {
      return {
        isVisualGeometryClaim: true,
        hasDeterministicMeasurement: false,
        reason:
          'Visual/geometry claim requires pixel or bounding-box measurement unavailable in ARIA snapshot text (visual alignment cannot be established from ARIA text).',
      };
    }
    const geo = hasDeterministicGeometryOverflowEvidence(
      params.boundSnapshotText,
      params.boundViewport,
    );
    const claimsOverlap = VISUAL_OVERLAP_ONLY_REGEX.test(combined);
    const claimsOverflowOrClip = VISUAL_OVERFLOW_OR_CLIP_REGEX.test(combined);
    const measured = claimsOverflowOrClip
      ? geo.hasOverflowOrClipMeasurement
      : claimsOverlap
        ? geo.hasOverlapMeasurement
        : geo.hasOverflowOrClipMeasurement;

    if (!measured) {
      return {
        isVisualGeometryClaim: true,
        hasDeterministicMeasurement: false,
        reason:
          'Visual/geometry claim requires pixel or bounding-box measurement unavailable in ARIA snapshot text.',
      };
    }
  }

  return { isVisualGeometryClaim: true, hasDeterministicMeasurement: true };
}

function hasSnapshotContradictoryStatusWording(visibleSurface: string): boolean {
  const failureMarkerRe = /(?:执行失败|已失败|任务失败|失败任务|\bFAILED\b)/;
  const conflictingPositiveRe = /(?:\bVERIFYING\b|验收中|等待验收|\bSUCCEEDED\b|\bCOMPLETED\b|已完成|运行正常)/;
  const contentLines = visibleSurface
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^-\s+tab\b/i.test(line) &&
        !/^-\s+link\b/i.test(line) &&
        !/当前没有待|暂无需要关注/.test(line),
    );
  for (let i = 0; i < contentLines.length; i += 1) {
    const current = contentLines[i]!;
    if (failureMarkerRe.test(current) && conflictingPositiveRe.test(current)) {
      return true;
    }
    const next = contentLines[i + 1];
    if (
      next !== undefined &&
      !/^-\s+(?:article|listitem|region|navigation|complementary|banner|main)\b/i.test(next) &&
      ((failureMarkerRe.test(current) && conflictingPositiveRe.test(next)) ||
        (conflictingPositiveRe.test(current) && failureMarkerRe.test(next)))
    ) {
      return true;
    }
  }
  return false;
}

function hasSnapshotMissingNextStepCondition(
  boundControls: readonly FlexibleSnapshotElement[],
): boolean {
  const visibleInteractive = boundControls.filter(
    (c) => !c.ariaHidden && INTERACTIVE_ACCESSIBILITY_ROLES.has(c.role),
  );
  if (visibleInteractive.length === 0) {
    return true;
  }
  const hasTextbox = boundControls.some(
    (c) => !c.ariaHidden && (c.role === 'textbox' || c.role === 'searchbox'),
  );
  const hasApprovalCta = boundControls.some(
    (c) =>
      !c.ariaHidden &&
      c.role === 'button' &&
      /(?:展开核对|核对|批准|通过|拒绝|退回|查看|回复|提交|审批|详情|处理)/.test(c.name),
  );
  const hasActionableViewControl = boundControls.some(
    (c) =>
      !c.ariaHidden &&
      (c.role === 'button' ||
        c.role === 'textbox' ||
        c.role === 'searchbox' ||
        c.role === 'tab'),
  );
  return !hasTextbox || !hasApprovalCta || !hasActionableViewControl;
}

function evaluateDeterministicFactGrounding(params: {
  readonly summary: string;
  readonly actualBehavior: string;
  readonly boundSnapshotText: string;
  readonly boundMainAndDialogText: string;
  readonly boundControls: readonly FlexibleSnapshotElement[];
  readonly boundViewport: string;
}): {
  readonly corroborated: boolean;
  readonly matchedSignals: readonly string[];
} {
  const matchedSignals: string[] = [];
  const normMainDialog = normalizeTextForSubstrSearch(params.boundMainAndDialogText);
  const normFull = normalizeTextForSubstrSearch(params.boundSnapshotText);
  const normActual = normalizeTextForSubstrSearch(params.actualBehavior);
  const isNavOrChromeCheck = /(?:导航|navigation|sidebar|nav\b|chrome|一级入口|顶部|侧边栏)/i.test(
    params.actualBehavior,
  );
  const targetSnapshotText = isNavOrChromeCheck
    ? params.boundSnapshotText
    : params.boundMainAndDialogText;
  const searchSurface = isNavOrChromeCheck ? normFull : normMainDialog;
  const visibleSurface = extractVisibleSnapshotContent(targetSnapshotText);
  const normVisibleSurface = normalizeTextForSubstrSearch(visibleSurface);
  const chromeDisplaySurface = extractChromeAndDisplaySnapshotContent(targetSnapshotText);
  const normChromeDisplay = normalizeTextForSubstrSearch(chromeDisplaySurface);
  const fullChromeDisplaySurface = extractChromeAndDisplaySnapshotContent(params.boundSnapshotText);
  const normFullChromeDisplay = normalizeTextForSubstrSearch(fullChromeDisplaySurface);

  // Signal 1: Deterministic geometry/overflow measurement (ONLY when backed by real box/overflow markers)
  const visualCheck = detectUnmeasuredVisualGeometryClaim({
    summary: params.summary,
    actualBehavior: params.actualBehavior,
    boundSnapshotText: params.boundSnapshotText,
    boundViewport: params.boundViewport,
  });
  if (visualCheck.isVisualGeometryClaim && !visualCheck.hasDeterministicMeasurement) {
    return { corroborated: false, matchedSignals: [] };
  }
  if (visualCheck.isVisualGeometryClaim && visualCheck.hasDeterministicMeasurement) {
    matchedSignals.push('overflow-geometry');
  }

  // Signal 2: Concrete raw technical identifiers / stack traces / workflow tokens / raw status enums in visible snapshot
  const actualUuids = params.actualBehavior.match(WORKSPACE_RAW_UUID_REGEX) ?? [];
  for (const uuid of actualUuids) {
    if (normVisibleSurface.includes(uuid.toLowerCase()) || normFullChromeDisplay.includes(uuid.toLowerCase())) {
      matchedSignals.push(`uuid:${uuid}`);
    }
  }
  if (
    /(?:\buuid\b|裸\s*id|原始\s*id|仅显示\s*id|id\s+without\s+(?:a\s+)?name)/i.test(
      params.actualBehavior,
    ) &&
    WORKSPACE_RAW_UUID_REGEX.test(chromeDisplaySurface)
  ) {
    matchedSignals.push('raw-uuid-in-snapshot');
  }
  WORKSPACE_RAW_UUID_REGEX.lastIndex = 0;

  const actualTokens = [
    ...(params.actualBehavior.match(WORKSPACE_INTERNAL_TOKEN_REGEX) ?? []),
    ...(params.actualBehavior.match(WORKSPACE_RAW_STATUS_ENUM_REGEX) ?? []),
  ];
  for (const tok of actualTokens) {
    if (visibleSurface.includes(tok)) {
      matchedSignals.push(`raw-token:${tok}`);
    }
  }
  const actualStacks = params.actualBehavior.match(WORKSPACE_STACK_TRACE_REGEX) ?? [];
  for (const stackLine of actualStacks) {
    const normStack = normalizeTextForSubstrSearch(stackLine);
    if (normVisibleSurface.includes(normStack)) {
      matchedSignals.push('stack-trace');
      break;
    }
  }
  WORKSPACE_STACK_TRACE_REGEX.lastIndex = 0;

  // Signal 3: Mixed-language / untranslated English chrome actually co-occurring in rendered UI
  for (const term of OPS_UNTRANSLATED_CHROME_TERMS) {
    if (
      normActual.includes(term.toLowerCase()) &&
      normFullChromeDisplay.includes(term.toLowerCase())
    ) {
      matchedSignals.push(`untranslated-chrome:"${term}"`);
    }
  }
  const quotedLiterals = extractQuotedUiLiterals(params.actualBehavior);
  const claimsMixedLanguage =
    /(?:untranslated|mixed[- ]?language|bilingual|english\s+(?:label|text|button|heading|tab|chrome|copy|term)|未中文化|未翻译|中英混用|中英文混用|英文标签|英文按钮|英文标题|全英文|纯英文|语言不一致)/i.test(
      `${params.summary} ${params.actualBehavior}`,
    );
  if (claimsMixedLanguage && /[\u4e00-\u9fa5]/.test(fullChromeDisplaySurface)) {
    for (const lit of quotedLiterals) {
      const normLit = normalizeTextForSubstrSearch(lit);
      if (
        !GENERIC_QA_CORROBORATION_TOKENS.has(normLit) &&
        /[A-Za-z]{3,}/.test(lit) &&
        !/[\u4e00-\u9fa5]/.test(lit) &&
        normFullChromeDisplay.includes(normLit)
      ) {
        matchedSignals.push(`mixed-language:"${lit}"`);
      }
    }
  }

  // Signal 4: Specific polarity-aware control state corroboration (disabled/enabled/selected/expanded/duplicate)
  // NEVER admit a finding merely because a normal control name is mentioned without a verified state defect,
  // and NEVER match a negated state phrase (`not clickable`, `不可点击`, `not disabled`, `未禁用`) as the opposite polarity (F-001).
  let hasBoundControlAnchor = false;
  const visibleControlNames = params.boundControls
    .filter((c) => !c.ariaHidden && c.name.length >= 3)
    .map((c) => c.name);
  for (const ctrl of params.boundControls) {
    if (ctrl.ariaHidden || ctrl.name.length < 3) {
      continue;
    }
    const normName = normalizeTextForSubstrSearch(ctrl.name);
    if (normActual.includes(normName) && !GENERIC_QA_CORROBORATION_TOKENS.has(normName)) {
      hasBoundControlAnchor = true;
      const polarity = analyzeControlStatePolarity(
        params.actualBehavior,
        ctrl.name,
        visibleControlNames,
      );
      if (ctrl.disabled && polarity.claimsDisabled && !polarity.claimsEnabled) {
        matchedSignals.push(`disabled-control:"${ctrl.name}"`);
      } else if (!ctrl.disabled && polarity.claimsEnabled && !polarity.claimsDisabled) {
        matchedSignals.push(`enabled-control:"${ctrl.name}"`);
      } else if (
        ctrl.rawLine.includes('[selected]') &&
        polarity.claimsSelected &&
        !polarity.claimsNotSelected
      ) {
        matchedSignals.push(`selected-control:"${ctrl.name}"`);
      } else if (
        ctrl.rawLine.includes('[expanded]') &&
        polarity.claimsExpanded &&
        !polarity.claimsNotExpanded
      ) {
        matchedSignals.push(`expanded-control:"${ctrl.name}"`);
      }
    }
  }

  const claimsDuplicateControls =
    /(?:duplicate|competing|two\s+(?:identical|similar|download|primary|submit)|multiple\s+(?:primary|download|submit)|重复|两个[^\n。；;]{0,12}按钮|多个[^\n。；;]{0,12}按钮|并存)/i.test(
      `${params.summary} ${params.actualBehavior}`,
    );
  if (claimsDuplicateControls) {
    const visibleButtonsAndLinks = params.boundControls.filter(
      (c) => !c.ariaHidden && (c.role === 'button' || c.role === 'link') && c.name.trim().length > 0,
    );
    const matchedQuotedControls = quotedLiterals.filter((lit) => {
      const normLit = normalizeTextForSubstrSearch(lit);
      return (
        !GENERIC_QA_CORROBORATION_TOKENS.has(normLit) &&
        visibleButtonsAndLinks.some((c) => normalizeTextForSubstrSearch(c.name) === normLit)
      );
    });
    const countsByName = new Map<string, number>();
    for (const c of visibleButtonsAndLinks) {
      const n = normalizeTextForSubstrSearch(c.name);
      countsByName.set(n, (countsByName.get(n) ?? 0) + 1);
    }
    const hasExactDuplicateNamedInClaim = [...countsByName.entries()].some(
      ([name, count]) =>
        count >= 2 && !GENERIC_QA_CORROBORATION_TOKENS.has(name) && normActual.includes(name),
    );
    if (matchedQuotedControls.length >= 2 || hasExactDuplicateNamedInClaim) {
      matchedSignals.push('duplicate-controls');
    }
  }

  // Signal 5: Verified absence grounded in bound snapshot (structural OR anchored quoted-literal absence)
  const assertsAbsence = ABSENCE_CLAIM_REGEX.test(params.actualBehavior);
  if (assertsAbsence) {
    // 5a: Missing primary navigation entries
    if (/(?:主导航|一级入口|primary\s+nav)/i.test(params.actualBehavior)) {
      const navControls = params.boundControls.filter(
        (c) => !c.ariaHidden && (c.role === 'link' || c.role === 'menuitem' || c.role === 'tab'),
      );
      for (const lit of quotedLiterals) {
        const normLit = normalizeTextForSubstrSearch(lit);
        if (
          lit.length >= 2 &&
          !GENERIC_QA_CORROBORATION_TOKENS.has(normLit) &&
          !navControls.some((c) => normalizeTextForSubstrSearch(c.name).includes(normLit))
        ) {
          matchedSignals.push(`missing-primary-nav:"${lit}"`);
        }
      }
    }

    // 5b: Missing runtime status indicator
    if (
      /(?:运行态|状态指示器|status\s+indicator)/i.test(params.actualBehavior) &&
      !params.boundControls.some((c) => !c.ariaHidden && (c.role === 'status' || c.role === 'alert'))
    ) {
      matchedSignals.push('missing-status-indicator');
    }

    // 5c: Missing next-step interactive control
    if (
      /(?:自然语言任务输入框|主要提交|交办操作按钮|可交互控件|下一步操作入口|核对\/批准\/处理操作按钮|可操作的筛选)/i.test(
        params.actualBehavior,
      ) &&
      hasSnapshotMissingNextStepCondition(params.boundControls)
    ) {
      matchedSignals.push('missing-nextstep-control');
    }

    // 5d: Anchored quoted-literal absence (requires BOTH a non-generic quoted literal explicitly
    // asserted absent in an absence phrase AND genuinely absent from the bound snapshot, PLUS a
    // real anchor control/literal present in rendered UI)
    const positionedActualQuotes = extractPositionedQuotedUiLiterals(params.actualBehavior);
    const presentQuotedAnchors = quotedLiterals.filter((lit) => {
      const normLit = normalizeTextForSubstrSearch(lit);
      return (
        !GENERIC_QA_CORROBORATION_TOKENS.has(normLit) &&
        (normChromeDisplay.includes(normLit) || normFullChromeDisplay.includes(normLit))
      );
    });
    const absentQuotedLiterals = positionedActualQuotes
      .filter((q) => {
        const normLit = normalizeTextForSubstrSearch(q.value);
        if (
          q.value.length < 2 ||
          GENERIC_QA_CORROBORATION_TOKENS.has(normLit) ||
          normVisibleSurface.includes(normLit) ||
          searchSurface.includes(normLit)
        ) {
          return false;
        }
        const beforeCtx = params.actualBehavior.slice(Math.max(0, q.start - 24), q.start);
        const afterCtx = params.actualBehavior.slice(
          q.end,
          Math.min(params.actualBehavior.length, q.end + 20),
        );
        const precededByAbsenceCue =
          /(?:\b(?:missing|absent|lacks?|lacking|without|not\s+found|not\s+visible|not\s+displayed|not\s+shown|no\s+(?:clear\s+)?|does\s+not\s+(?:show|display|have|include|provide))\b|(?:缺少|缺失|未显示|未展示|找不到|不存在|没有显示|没有提供|未提供|无明确|缺乏|无))\s*[:：]?\s*(?:[^\n。；;]{0,6})?$/i.test(
            beforeCtx,
          );
        const followedByAbsenceCue =
          /^\s*(?:[^\n。；;]{0,8})?(?:\b(?:is\s+missing|missing|absent|not\s+found|not\s+displayed|not\s+visible|not\s+shown)\b|(?:缺失|未显示|未展示|不存在|找不到))/i.test(
            afterCtx,
          );
        return precededByAbsenceCue || followedByAbsenceCue;
      })
      .map((q) => q.value);
    if (absentQuotedLiterals.length > 0 && (presentQuotedAnchors.length > 0 || hasBoundControlAnchor)) {
      for (const absentLit of absentQuotedLiterals) {
        matchedSignals.push(`anchored-absence:"${absentLit}"`);
      }
    }
  }

  // Signal 6: Contradictory status wording or concrete observed error/alert/stale-state value
  if (
    /(?:矛盾|冲突|contradict|conflict)/i.test(params.actualBehavior) &&
    hasSnapshotContradictoryStatusWording(visibleSurface)
  ) {
    matchedSignals.push('contradictory-status');
  }

  const statusAndAlertControls = params.boundControls.filter(
    (c) => !c.ariaHidden && (c.role === 'status' || c.role === 'alert'),
  );
  for (const q of extractPositionedQuotedUiLiterals(params.actualBehavior)) {
    const lit = q.value;
    const normLit = normalizeTextForSubstrSearch(lit);
    if (
      lit.length < 2 ||
      GENERIC_QA_CORROBORATION_TOKENS.has(normLit) ||
      !normChromeDisplay.includes(normLit)
    ) {
      continue;
    }
    const inStatusOrAlert = statusAndAlertControls.some(
      (c) =>
        normalizeTextForSubstrSearch(c.name).includes(normLit) ||
        normalizeTextForSubstrSearch(c.rawLine).includes(normLit),
    );
    const isErrorLiteral =
      /(?:\b(?:error|failed|exception|denied|forbidden|timeout|invalid|nan|undefined|null|500|502|503|404|403|401)\b|(?:错误|失败|异常|超时|拒绝|无效))/i.test(
        lit,
      );
    const beforeCtx = params.actualBehavior.slice(Math.max(0, q.start - 20), q.start);
    const directlyAssertsObservedStaleOrErrorValue =
      /(?:\b(?:still\s+(?:shows?|displays?|reads?)|remains?|shows?\s+(?:error|stale|old))\b|(?:仍显示|仍然显示|仍为|保持为|显示旧值|报错|错误提示))\s*[:：]?\s*(?:[^\n。；;]{0,6})?$/i.test(
        beforeCtx,
      );
    if (inStatusOrAlert || isErrorLiteral || directlyAssertsObservedStaleOrErrorValue) {
      matchedSignals.push(`observed-state:"${lit}"`);
    }
  }

  return {
    corroborated: matchedSignals.length > 0,
    matchedSignals,
  };
}

const EXPECTED_CONFIRMATION_RULE_REGEX =
  /(?:\b(?:confirm(?:ation)?(?:\s+(?:dialog|modal|prompt|step|guard|check))?|double[- ]?confirm|prompt\s+(?:the\s+user\s+)?(?:for|to)\s+confirm|confirmation\s+before)\b|(?:二次确认|确认弹窗|确认对话框|弹出确认|确认提示框|确认步骤|确认拦截))/i;
const EXPECTED_CONTRAST_A11Y_RULE_REGEX =
  /(?:\b(?:contrast|wcag|accessibility|a11y|keyboard|focus)\b|(?:对比度|无障碍|键盘))/i;
const EXPECTED_OVERFLOW_RULE_REGEX =
  /(?:\b(?:(?:horizontal\s+)?overflow|clipping|truncat(?:ed|ing|ion)|cut[\s-]*off|above\s+the\s+fold|within\s+viewport)\b|(?:横向溢出|边界裁切|裁切|截断|遮挡|完整渲染))/i;
const EXPECTED_DUPLICATE_RULE_REGEX =
  /(?:\b(?:single\s+primary|deduplicat\w*|no\s+duplicate|unique\s+(?:cta|button)|duplicate)\b|(?:单一|唯一|去重|不重复|避免重复|重复按钮))/i;
const EXPECTED_STATE_SYNC_OR_ERROR_RULE_REGEX =
  /(?:\b(?:synchroniz\w*|state\s+sync|accurat\w*|reflect(?:s|ed)?|refresh(?:es|ed)?|update[ds]?|error\s+recovery|retry)\b|(?:状态同步|同步更新|状态反馈|状态一致|实时更新|错误恢复|重试))/i;
const EXPECTED_EXPLANATION_OR_ENTRY_RULE_REGEX =
  /(?:\b(?:warning|risk|impact|guidance|explanation|hint|helper|tooltip|units?|read\/write|read[- ]?only|next[- ]?step|actionable|entry|shortcut|option|readable\s+(?:name|title|label))\b|(?:风险|警告|警示|脑裂|影响|说明|引导|提示|单位|读写|分级|下一步|操作入口|快捷入口|辅助操作|入口|可读名称))/i;

function corroborateExpectedBehaviorCriterion(params: {
  readonly expectedBehavior: string;
  readonly boundMainAndDialogText: string;
  readonly boundSnapshotText: string;
  readonly boundControls: readonly FlexibleSnapshotElement[];
  readonly boundViewport: string;
  readonly boundPageKey: string;
  readonly boundRouteId: ObservedQaRouteId | null;
  readonly verifiedActualSignals?: readonly string[];
}): { readonly corroborated: boolean; readonly reason?: string } {
  const trimmed = params.expectedBehavior.trim();
  if (
    trimmed.length < 8 ||
    !NORMATIVE_EXPECTED_DIRECTIVE_REGEX.test(trimmed) ||
    !CONCRETE_UX_CRITERION_REGEX.test(trimmed)
  ) {
    return {
      corroborated: false,
      reason:
        'expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).',
    };
  }

  const verifiedSignals = params.verifiedActualSignals ?? [];
  const normExpected = normalizeTextForSubstrSearch(trimmed);
  const fullChromeDisplay = extractChromeAndDisplaySnapshotContent(params.boundSnapshotText);
  const normFullChromeDisplay = normalizeTextForSubstrSearch(fullChromeDisplay);
  const mainChromeDisplay = extractChromeAndDisplaySnapshotContent(params.boundMainAndDialogText);
  const normMainChromeDisplay = normalizeTextForSubstrSearch(mainChromeDisplay);
  const visibleMainText = extractVisibleSnapshotContent(params.boundMainAndDialogText);
  const visibleFullText = extractVisibleSnapshotContent(params.boundSnapshotText);

  // Bare route names/keys NEVER independently ground expectedBehavior.
  const bareRouteLabels = new Set<string>([normalizeTextForSubstrSearch(params.boundPageKey)]);
  if (params.boundRouteId !== null) {
    bareRouteLabels.add(normalizeTextForSubstrSearch(params.boundRouteId));
    for (const hint of ROUTE_LABEL_HINTS[params.boundRouteId] ?? []) {
      bareRouteLabels.add(normalizeTextForSubstrSearch(hint));
    }
  }

  const expectedQuoted = extractQuotedUiLiterals(trimmed);
  const matchedAnchorQuotes = expectedQuoted.filter((lit) => {
    const n = normalizeTextForSubstrSearch(lit);
    return (
      !GENERIC_QA_CORROBORATION_TOKENS.has(n) &&
      !bareRouteLabels.has(n) &&
      (normMainChromeDisplay.includes(n) || normFullChromeDisplay.includes(n))
    );
  });
  const matchedAnchorControls = params.boundControls.filter((ctrl) => {
    if (ctrl.ariaHidden || ctrl.name.length < 3) {
      return false;
    }
    const normCtrl = normalizeTextForSubstrSearch(ctrl.name);
    return (
      !GENERIC_QA_CORROBORATION_TOKENS.has(normCtrl) &&
      !bareRouteLabels.has(normCtrl) &&
      normExpected.includes(normCtrl)
    );
  });

  // Mask matched visible control labels before checking unverified-requirement guards so a
  // button whose own label contains e.g. "Confirm" does not self-trigger the confirmation guard.
  let expectedWithoutAnchorLabels = trimmed;
  for (const ctrl of matchedAnchorControls) {
    expectedWithoutAnchorLabels = maskControlNameForPolarityCheck(
      expectedWithoutAnchorLabels,
      ctrl.name,
    );
  }

  // Explicit fail-closed guards for requirement classes that CANNOT be corroborated merely by
  // mentioning a visible control label without independent capture evidence (F-001).
  if (EXPECTED_CONFIRMATION_RULE_REGEX.test(expectedWithoutAnchorLabels)) {
    return {
      corroborated: false,
      reason:
        'expectedBehavior asserts a confirmation-dialog/prompt requirement that cannot be independently verified from the bound capture alone.',
    };
  }
  if (EXPECTED_CONTRAST_A11Y_RULE_REGEX.test(expectedWithoutAnchorLabels)) {
    const hasContrastOrA11yMeasurement =
      /\[(?:contrast-ratio|axe-violation|wcag-contrast)=[^\]]+\]/i.test(params.boundSnapshotText);
    if (!hasContrastOrA11yMeasurement) {
      return {
        corroborated: false,
        reason:
          'expectedBehavior asserts a visual contrast or accessibility criterion without deterministic measurement in the bound capture.',
      };
    }
    return { corroborated: true };
  }
  if (EXPECTED_OVERFLOW_RULE_REGEX.test(expectedWithoutAnchorLabels)) {
    const geo = hasDeterministicGeometryOverflowEvidence(
      params.boundSnapshotText,
      params.boundViewport,
    );
    if (!geo.hasOverflowOrClipMeasurement && !geo.hasOverlapMeasurement) {
      return {
        corroborated: false,
        reason:
          'expectedBehavior asserts an overflow/clipping geometry criterion without deterministic bounding-box or overflow evidence in the bound capture.',
      };
    }
    return { corroborated: true };
  }
  if (EXPECTED_DUPLICATE_RULE_REGEX.test(expectedWithoutAnchorLabels)) {
    const visibleButtonsAndLinks = params.boundControls.filter(
      (c) => !c.ariaHidden && (c.role === 'button' || c.role === 'link') && c.name.trim().length > 0,
    );
    const countsByName = new Map<string, number>();
    for (const c of visibleButtonsAndLinks) {
      const n = normalizeTextForSubstrSearch(c.name);
      countsByName.set(n, (countsByName.get(n) ?? 0) + 1);
    }
    const hasDuplicateVisibleControl =
      verifiedSignals.includes('duplicate-controls') ||
      [...countsByName.entries()].some(
        ([name, count]) => count >= 2 && !GENERIC_QA_CORROBORATION_TOKENS.has(name),
      );
    if (!hasDuplicateVisibleControl) {
      return {
        corroborated: false,
        reason:
          'expectedBehavior asserts a deduplication/unique-control criterion without duplicate controls in the bound capture.',
      };
    }
    return { corroborated: true };
  }

  // Capture-verified structural UX defect conditions directly present in bound snapshot
  // (strictly independent of actualBehavior prose and bare route names).

  // 3a. Raw UUID / stack trace / internal token / raw status enum rule when snapshot actually exposes one
  const hasRawTechnicalArtifact =
    WORKSPACE_RAW_UUID_REGEX.test(fullChromeDisplay) ||
    WORKSPACE_STACK_TRACE_REGEX.test(visibleFullText) ||
    WORKSPACE_INTERNAL_TOKEN_REGEX.test(visibleFullText) ||
    WORKSPACE_RAW_STATUS_ENUM_REGEX.test(visibleMainText);
  WORKSPACE_RAW_UUID_REGEX.lastIndex = 0;
  WORKSPACE_STACK_TRACE_REGEX.lastIndex = 0;
  WORKSPACE_INTERNAL_TOKEN_REGEX.lastIndex = 0;
  WORKSPACE_RAW_STATUS_ENUM_REGEX.lastIndex = 0;
  if (
    /(?:\buuid\b|堆栈|stack\s*trace|状态枚举|内部状态|status\s+enum|technical\s+identifier|原始技术标识符)/i.test(
      trimmed,
    ) &&
    hasRawTechnicalArtifact
  ) {
    return { corroborated: true };
  }

  // 3b. Chinese / bilingual consistency rule when bound capture actually has untranslated English chrome
  const hasUntranslatedChrome =
    OPS_UNTRANSLATED_CHROME_TERMS.some((term) => normFullChromeDisplay.includes(term.toLowerCase())) ||
    (/[\u4e00-\u9fa5]/.test(fullChromeDisplay) &&
      params.boundControls.some(
        (c) =>
          !c.ariaHidden &&
          OPS_CHROME_ROLES.has(c.role) &&
          /[A-Za-z]{3,}/.test(c.name) &&
          !/[\u4e00-\u9fa5]/.test(c.name),
      ));
  if (
    /(?:未中文化|中文一致|英文标签|中英|untranslated|mixed[- ]?language|bilingual|consistent\s+language)/i.test(
      trimmed,
    ) &&
    hasUntranslatedChrome
  ) {
    return { corroborated: true };
  }

  // 3c. Primary navigation completeness rule when quoted expected nav item is absent from nav controls
  if (/(?:主导航|一级入口|primary\s+nav)/i.test(trimmed) && expectedQuoted.length > 0) {
    const navControls = params.boundControls.filter(
      (c) => !c.ariaHidden && (c.role === 'link' || c.role === 'menuitem' || c.role === 'tab'),
    );
    const referencesMissingNav = expectedQuoted.some((lit) => {
      const n = normalizeTextForSubstrSearch(lit);
      return (
        !GENERIC_QA_CORROBORATION_TOKENS.has(n) &&
        !navControls.some((c) => normalizeTextForSubstrSearch(c.name).includes(n))
      );
    });
    if (referencesMissingNav) {
      return { corroborated: true };
    }
  }

  // 3d. Status clarity / status indicator rule when bound capture actually lacks status indicator or has contradictory status wording
  if (
    /(?:运行状态|状态指示器|status\s+indicator|矛盾状态|contradict)/i.test(trimmed) &&
    (!params.boundControls.some((c) => !c.ariaHidden && (c.role === 'status' || c.role === 'alert')) ||
      hasSnapshotContradictoryStatusWording(visibleFullText))
  ) {
    return { corroborated: true };
  }

  // 3e. Next-step / primary actionable control rule when bound capture actually lacks those controls
  if (
    /(?:主操作入口|下一步引导|可交互控件|next[- ]?step|primary\s+(?:cta|action|entry))/i.test(trimmed) &&
    hasSnapshotMissingNextStepCondition(params.boundControls)
  ) {
    return { corroborated: true };
  }

  // Subject-anchored rule grounding (F-001):
  // Mentioning a visible control name or quoted UI literal in `expectedBehavior` ONLY corroborates
  // the rule when the asserted normative criterion aligns with an actual corroborated defect/property
  // condition on that control/capture (NEVER blindly returning true for unrelated rules on a label).
  const hasSpecificSubjectAnchor =
    matchedAnchorControls.length > 0 || matchedAnchorQuotes.length > 0;

  if (hasSpecificSubjectAnchor) {
    // S1: Control disabled/enabled/selected/expanded state mismatch on an anchored control
    if (matchedAnchorControls.length > 0) {
      const visibleControlNames = params.boundControls
        .filter((c) => !c.ariaHidden && c.name.length >= 3)
        .map((c) => c.name);
      const hasPrerequisiteOrErrorContext =
        SNAPSHOT_EMPTY_STATE_REGEX.test(params.boundSnapshotText) ||
        params.boundControls.some((c) => !c.ariaHidden && c.role === 'alert');
      for (const ctrl of matchedAnchorControls) {
        const expectedPolarity = analyzeControlStatePolarity(
          trimmed,
          ctrl.name,
          visibleControlNames,
        );
        if (
          expectedPolarity.claimsDisabled &&
          !expectedPolarity.claimsEnabled &&
          !ctrl.disabled &&
          verifiedSignals.includes(`enabled-control:"${ctrl.name}"`) &&
          hasPrerequisiteOrErrorContext
        ) {
          return { corroborated: true };
        }
        if (
          expectedPolarity.claimsEnabled &&
          !expectedPolarity.claimsDisabled &&
          ctrl.disabled &&
          verifiedSignals.includes(`disabled-control:"${ctrl.name}"`)
        ) {
          return { corroborated: true };
        }
        if (
          expectedPolarity.claimsNotSelected &&
          !expectedPolarity.claimsSelected &&
          ctrl.rawLine.includes('[selected]') &&
          verifiedSignals.includes(`selected-control:"${ctrl.name}"`)
        ) {
          return { corroborated: true };
        }
        if (
          expectedPolarity.claimsNotExpanded &&
          !expectedPolarity.claimsExpanded &&
          ctrl.rawLine.includes('[expanded]') &&
          verifiedSignals.includes(`expanded-control:"${ctrl.name}"`)
        ) {
          return { corroborated: true };
        }
      }
    }

    // S2: Observed error / stale-state / status sync rule tied to verified status/error signal
    if (
      EXPECTED_STATE_SYNC_OR_ERROR_RULE_REGEX.test(trimmed) &&
      verifiedSignals.some(
        (sig) =>
          sig.startsWith('observed-state:') ||
          sig === 'contradictory-status' ||
          sig === 'missing-status-indicator',
      )
    ) {
      return { corroborated: true };
    }

    // S3: Anchored absence — missing risk warning / explanation / unit / secondary entry next to an anchored control
    if (
      EXPECTED_EXPLANATION_OR_ENTRY_RULE_REGEX.test(trimmed) &&
      verifiedSignals.some((sig) => sig.startsWith('anchored-absence:'))
    ) {
      return { corroborated: true };
    }
  }

  return {
    corroborated: false,
    reason:
      'expectedBehavior criterion could not be independently grounded against a concrete subject, control, or verified defect condition in the bound capture (self-references to actualBehavior and bare route labels are insufficient).',
  };
}

/**
 * Independent per-finding evidence review gate (`F-006`, `F-007`):
 * Evaluates every candidate finding individually so one malformed candidate NEVER aborts artifact
 * emission for the run. Verifies:
 * 1. Structural completeness of all 9 evidence fields + metadata (`rejectedFindings` on failure).
 * 2. On-disk PNG existence, PNG magic header, and independent SHA-256 equality with BOTH
 *    `finding.screenshotSha256` and `bound.sha256` (`rejectedFindings` on failure).
 * 3. Capture binding integrity (`screenshotCallId`, `snapshotCallId`, `contentVerified`,
 *    `bindingConfidence !== 'unbound'`, canonical `page`, `viewport`, and same-episode chronological
 *    `evidenceCallIds`) (`rejectedFindings` on failure).
 * 4. Action-to-outcome and static-property corroboration against recorded MCP actions and bound
 *    main+dialog snapshot text, including explicit contradiction checks (`needsHumanReviewFindings`
 *    when metadata is valid but action/outcome/expectation cannot be deterministically corroborated).
 *
 * ONLY findings passing ALL checks enter `verifiedFindings`.
 */
export async function reviewQaFindingsIndependently(
  input: ReviewQaFindingsInput,
): Promise<QaFindingReviewReport> {
  const expectedSnapshotToolName = input.expectedSnapshotToolName ?? DEFAULT_SNAPSHOT_TOOL_NAME;
  const expectedScreenshotToolName =
    input.expectedScreenshotToolName ?? DEFAULT_SCREENSHOT_TOOL_NAME;

  const correlation =
    input.correlation ??
    correlateLiveObservedPagesAndScreenshots({
      recordedCalls: input.recordedCalls,
      savedScreenshots: input.savedScreenshots,
      ...(input.defaultViewport !== undefined ? { defaultViewport: input.defaultViewport } : {}),
      expectedSnapshotToolName,
      expectedScreenshotToolName,
      ...(input.requireBracketedScreenshots !== undefined
        ? { requireBracketedScreenshots: input.requireBracketedScreenshots }
        : {}),
    });

  let candidates: readonly unknown[];
  const verifiedFindings: ReviewedQaFinding[] = [];
  const needsHumanReviewFindings: NeedsHumanReviewQaFinding[] = [];
  const rejectedFindings: RejectedQaFinding[] = [];

  if (input.rawCandidates !== undefined) {
    candidates = input.rawCandidates;
  } else if (input.verifiedArtifactText !== undefined) {
    try {
      const parsed = JSON.parse(input.verifiedArtifactText) as unknown;
      if (!isPlainRecord(parsed) || !Array.isArray(parsed['findings'])) {
        rejectedFindings.push({
          index: -1,
          findingId: null,
          rawCandidate: input.verifiedArtifactText.slice(0, 200),
          rejectionReasons: [
            'Artifact payload is not a JSON object containing a "findings" array.',
          ],
        });
        return {
          reviewerType: 'deterministic-evidence-auditor',
          totalCandidates: 0,
          verifiedFindings,
          needsHumanReviewFindings,
          rejectedFindings,
        };
      }
      candidates = parsed['findings'] as readonly unknown[];
    } catch {
      rejectedFindings.push({
        index: -1,
        findingId: null,
        rawCandidate: input.verifiedArtifactText.slice(0, 200),
        rejectionReasons: ['Artifact payload is not valid JSON.'],
      });
      return {
        reviewerType: 'deterministic-evidence-auditor',
        totalCandidates: 0,
        verifiedFindings,
        needsHumanReviewFindings,
        rejectedFindings,
      };
    }
  } else {
    candidates = [];
  }

  const recordedCallById = new Map<string, RecordedMcpCallEntry>();
  const recordedCallIndexById = new Map<string, number>();
  const validEvidenceCallIds = new Set<string>();
  const verifiedScreenshotCallIds = new Set<string>();
  input.recordedCalls.forEach((call, idx) => {
    recordedCallById.set(call.callId, call);
    recordedCallIndexById.set(call.callId, idx);
    if (!call.rejectedByPolicy && !call.outerIsError && !call.remoteIsError) {
      validEvidenceCallIds.add(call.callId);
      if (call.toolName === expectedScreenshotToolName) {
        verifiedScreenshotCallIds.add(call.callId);
      }
    }
  });

  const verifiedPngsByCallId = new Map<string, SavedQaScreenshot[]>();
  for (const shot of input.savedScreenshots) {
    if (
      verifiedScreenshotCallIds.has(shot.callId) &&
      shot.mimeType === 'image/png' &&
      shot.byteLength > 0 &&
      isNonEmptyTrimmedString(shot.path) &&
      shot.path.toLowerCase().endsWith('.png')
    ) {
      const existing = verifiedPngsByCallId.get(shot.callId) ?? [];
      existing.push(shot);
      verifiedPngsByCallId.set(shot.callId, existing);
    }
  }

  const ambiguousSet = new Set(correlation.ambiguousScreenshotCallIds);
  const diskDigestCache = new Map<
    string,
    { readonly ok: boolean; readonly sha256?: string; readonly error?: string }
  >();

  const verifyOnDiskPng = async (
    filePath: string,
  ): Promise<{ readonly ok: boolean; readonly sha256?: string; readonly error?: string }> => {
    const resolvedPath = resolve(filePath);
    const cached = diskDigestCache.get(resolvedPath);
    if (cached !== undefined) {
      return cached;
    }
    if (!existsSync(resolvedPath)) {
      const res = { ok: false, error: `Cited screenshot PNG does not exist on disk: "${toPortablePath(filePath)}".` };
      diskDigestCache.set(resolvedPath, res);
      return res;
    }
    try {
      const bytes = await readFile(resolvedPath);
      if (bytes.byteLength < PNG_MAGIC.byteLength || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
        const res = {
          ok: false,
          error: `Cited screenshot file fails PNG magic-byte verification (expected 89 50 4E 47 0D 0A 1A 0A): "${toPortablePath(filePath)}".`,
        };
        diskDigestCache.set(resolvedPath, res);
        return res;
      }
      const sha256 = computePngSha256Hex(bytes);
      const res = { ok: true, sha256 };
      diskDigestCache.set(resolvedPath, res);
      return res;
    } catch (err) {
      const res = {
        ok: false,
        error: `Failed to read cited screenshot PNG "${toPortablePath(filePath)}": ${err instanceof Error ? err.message : String(err)}`,
      };
      diskDigestCache.set(resolvedPath, res);
      return res;
    }
  };

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const raw = candidates[idx];
    if (!isPlainRecord(raw)) {
      rejectedFindings.push({
        index: idx,
        findingId: null,
        rawCandidate: raw,
        rejectionReasons: [`Finding[${idx}] must be a JSON object.`],
      });
      continue;
    }

    const findingId = isNonEmptyTrimmedString(raw['id']) ? raw['id'].trim() : null;
    const rejectionReasons: string[] = [];

    // Stage 0: Per-finding structural parsing (all 9 required fields + metadata)
    const id = raw['id'];
    const page = raw['page'];
    const viewport = raw['viewport'];
    const criterion = raw['criterion'];
    const severity = raw['severity'];
    const summary = raw['summary'];
    const userAction = raw['userAction'];
    const expectedBehavior = raw['expectedBehavior'];
    const actualBehavior = raw['actualBehavior'];
    const evidenceCallIdsRaw = raw['evidenceCallIds'];
    const snapshotCallIdRaw = raw['snapshotCallId'];
    const screenshotCallIdRaw = raw['screenshotCallId'];
    const screenshotSha256Raw = raw['screenshotSha256'];
    const screenshotPathRaw = raw['screenshotPath'];

    if (!isNonEmptyTrimmedString(id)) rejectionReasons.push('Missing required non-empty string "id".');
    if (!isNonEmptyTrimmedString(page)) rejectionReasons.push('Missing required non-empty string "page".');
    if (!isNonEmptyTrimmedString(viewport)) rejectionReasons.push('Missing required non-empty string "viewport".');
    if (!isNonEmptyTrimmedString(criterion)) rejectionReasons.push('Missing required non-empty string "criterion".');
    if (
      typeof severity !== 'string' ||
      !VALID_QA_SEVERITIES.has(severity as AiBrowserQaFinding['severity'])
    ) {
      rejectionReasons.push('Invalid "severity" (must be P0, P1, P2, or P3).');
    }
    if (!isNonEmptyTrimmedString(summary)) rejectionReasons.push('Missing required non-empty string "summary".');
    if (!isNonEmptyTrimmedString(userAction)) rejectionReasons.push('Missing required non-empty string "userAction".');
    if (!isNonEmptyTrimmedString(expectedBehavior)) {
      rejectionReasons.push('Missing required non-empty string "expectedBehavior".');
    }
    if (!isNonEmptyTrimmedString(actualBehavior)) {
      rejectionReasons.push('Missing required non-empty string "actualBehavior".');
    }
    if (!Array.isArray(evidenceCallIdsRaw) || evidenceCallIdsRaw.length === 0) {
      rejectionReasons.push('Missing required non-empty "evidenceCallIds" array.');
    } else if (evidenceCallIdsRaw.some((cid) => !isNonEmptyTrimmedString(cid))) {
      rejectionReasons.push('"evidenceCallIds" contains an empty or non-string entry.');
    }
    if (!isNonEmptyTrimmedString(snapshotCallIdRaw)) {
      rejectionReasons.push('Missing required non-empty string "snapshotCallId".');
    }
    if (!isNonEmptyTrimmedString(screenshotCallIdRaw)) {
      rejectionReasons.push('Missing required non-empty string "screenshotCallId".');
    }
    if (
      !isNonEmptyTrimmedString(screenshotSha256Raw) ||
      !SHA256_HEX_REGEX.test(screenshotSha256Raw.trim())
    ) {
      rejectionReasons.push(
        'Missing or invalid "screenshotSha256" (must be a 64-character lowercase/uppercase hex SHA-256 digest).',
      );
    }
    if (
      screenshotPathRaw !== undefined &&
      screenshotPathRaw !== null &&
      !isNonEmptyTrimmedString(screenshotPathRaw)
    ) {
      rejectionReasons.push('Invalid optional "screenshotPath" (must be a non-empty string when provided).');
    }

    if (rejectionReasons.length > 0) {
      rejectedFindings.push({
        index: idx,
        findingId,
        rawCandidate: raw,
        rejectionReasons,
      });
      continue;
    }

    const trimmedId = (id as string).trim();
    const trimmedPage = (page as string).trim();
    const trimmedViewport = (viewport as string).trim();
    const trimmedCriterion = (criterion as string).trim();
    const trimmedSeverity = severity as AiBrowserQaFinding['severity'];
    const trimmedSummary = (summary as string).trim();
    const trimmedUserAction = (userAction as string).trim();
    const trimmedExpected = (expectedBehavior as string).trim();
    const trimmedActual = (actualBehavior as string).trim();
    const evidenceCallIds = (evidenceCallIdsRaw as string[]).map((c) => c.trim());
    const trimmedSnapshotCallId = (snapshotCallIdRaw as string).trim();
    const trimmedScreenshotCallId = (screenshotCallIdRaw as string).trim();
    const trimmedSha256 = (screenshotSha256Raw as string).trim().toLowerCase();

    // Stage 1 & 2: Artifact, Crypto, Capture Binding & Navigation Episode Integrity
    const callShots = verifiedPngsByCallId.get(trimmedScreenshotCallId);
    if (callShots === undefined || callShots.length === 0) {
      rejectionReasons.push(
        `References unverified or non-screenshot screenshotCallId "${trimmedScreenshotCallId}" (must be a successful ${expectedScreenshotToolName} call with a saved PNG).`,
      );
    }

    const boundShot = correlation.boundScreenshotsByCallId.get(trimmedScreenshotCallId);
    if (boundShot === undefined) {
      const reason = ambiguousSet.has(trimmedScreenshotCallId)
        ? 'was marked ambiguous/drifted during capture (pre/post pageKey or content hash changed)'
        : 'is unbound to any verified snapshot in the same state epoch';
      rejectionReasons.push(`screenshotCallId "${trimmedScreenshotCallId}" ${reason}.`);
    } else {
      if (!boundShot.contentVerified) {
        rejectionReasons.push(
          `Bound screenshot "${trimmedScreenshotCallId}" failed main-view content verification (contentVerified=false).`,
        );
      }
      if (
        boundShot.bindingConfidence !== 'bracketed' &&
        boundShot.bindingConfidence !== 'single_sided'
      ) {
        rejectionReasons.push(
          `Bound screenshot "${trimmedScreenshotCallId}" has invalid bindingConfidence="${String(boundShot.bindingConfidence)}".`,
        );
      }
      if (boundShot.callId !== trimmedScreenshotCallId) {
        rejectionReasons.push(
          `screenshotCallId "${trimmedScreenshotCallId}" does not match bound callId "${boundShot.callId}".`,
        );
      }
      if (trimmedSnapshotCallId !== boundShot.snapshotCallId) {
        rejectionReasons.push(
          `snapshotCallId "${trimmedSnapshotCallId}" does not match bound screenshot "${trimmedScreenshotCallId}" snapshotCallId "${boundShot.snapshotCallId}".`,
        );
      }
      if (!doesFindingPageMatchBoundScreenshot(trimmedPage, boundShot, { requireExactPageKey: true })) {
        rejectionReasons.push(
          `Claimed page "${trimmedPage}" does not match bound screenshot "${trimmedScreenshotCallId}" captured on "${boundShot.pageKey}" (cross-page/cross-task screenshot borrowing is rejected).`,
        );
      }
      if (normalizeViewportLabel(trimmedViewport) !== normalizeViewportLabel(boundShot.viewport)) {
        rejectionReasons.push(
          `Claimed viewport "${trimmedViewport}" does not match bound screenshot "${trimmedScreenshotCallId}" viewport "${boundShot.viewport}".`,
        );
      }
    }

    let matchedSavedShot: SavedQaScreenshot | undefined;
    if (callShots !== undefined && callShots.length > 0) {
      if (screenshotPathRaw !== undefined && screenshotPathRaw !== null) {
        const normalizedProvidedPath = resolve(screenshotPathRaw as string);
        matchedSavedShot = callShots.find((shot) => resolve(shot.path) === normalizedProvidedPath);
        if (matchedSavedShot === undefined) {
          rejectionReasons.push(
            `Cited screenshotPath "${screenshotPathRaw as string}" does not match any verified PNG for screenshotCallId "${trimmedScreenshotCallId}".`,
          );
        }
      } else {
        matchedSavedShot = callShots[0];
      }
    }

    if (matchedSavedShot !== undefined) {
      const diskCheck = await verifyOnDiskPng(matchedSavedShot.path);
      if (!diskCheck.ok || diskCheck.sha256 === undefined) {
        rejectionReasons.push(diskCheck.error ?? 'On-disk PNG verification failed.');
      } else {
        if (diskCheck.sha256 !== trimmedSha256) {
          rejectionReasons.push(
            `On-disk PNG SHA-256 "${diskCheck.sha256}" does not match finding screenshotSha256 "${trimmedSha256}".`,
          );
        }
        if (boundShot !== undefined) {
          if (!isNonEmptyTrimmedString(boundShot.sha256)) {
            rejectionReasons.push(
              `Bound screenshot "${trimmedScreenshotCallId}" is missing capture-time sha256 digest.`,
            );
          } else if (diskCheck.sha256 !== boundShot.sha256.trim().toLowerCase()) {
            rejectionReasons.push(
              `On-disk PNG SHA-256 "${diskCheck.sha256}" does not match bound capture sha256 "${boundShot.sha256}".`,
            );
          } else if (trimmedSha256 !== boundShot.sha256.trim().toLowerCase()) {
            rejectionReasons.push(
              `Finding screenshotSha256 "${trimmedSha256}" does not match bound capture sha256 "${boundShot.sha256}".`,
            );
          }
        }
        if (
          isNonEmptyTrimmedString(matchedSavedShot.sha256) &&
          diskCheck.sha256 !== matchedSavedShot.sha256.trim().toLowerCase()
        ) {
          rejectionReasons.push(
            `On-disk PNG SHA-256 "${diskCheck.sha256}" does not match saved screenshot record sha256 "${matchedSavedShot.sha256}".`,
          );
        }
      }
    }

    // Navigation episode boundary for evidenceCallIds & interactive action matching (F-003)
    const captureCallIndex = recordedCallIndexById.get(trimmedScreenshotCallId) ?? -1;
    const snapshotCallIndex =
      boundShot !== undefined ? (recordedCallIndexById.get(boundShot.snapshotCallId) ?? -1) : -1;
    let episodeStartExclusive = -1;
    let episodeFirstObservedIndex = -1;
    if (boundShot !== undefined && captureCallIndex >= 0) {
      if (snapshotCallIndex < 0 || snapshotCallIndex > captureCallIndex) {
        rejectionReasons.push(
          `Bound snapshotCallId "${boundShot.snapshotCallId}" occurred chronologically AFTER cited capture "${trimmedScreenshotCallId}" or is missing from recordedCalls.`,
        );
      }
      for (let i = captureCallIndex - 1; i >= 0; i -= 1) {
        const prev = input.recordedCalls[i]!;
        if (prev.rejectedByPolicy || prev.outerIsError || prev.remoteIsError) {
          continue;
        }
        const prevSuffix = extractRemoteToolSuffix(prev.toolName);
        const prevIdentity = resolveCallPageIdentity(prev, correlation.boundScreenshotsByCallId);

        // Any call observing a different canonical pageKey immediately closes the prior episode.
        if (prevIdentity !== null && !isSameNavigationEpisodeIdentity(prevIdentity, boundShot)) {
          episodeStartExclusive = i;
          break;
        }

        if (prevSuffix === 'browser_navigate') {
          episodeStartExclusive = prevIdentity === null ? i : i - 1;
          break;
        }

        if (prevSuffix === 'browser_navigate_back') {
          // Back navigation starts a new episode; if URL is unobservable, fail closed after `i`.
          episodeStartExclusive = prevIdentity === null ? i : i - 1;
          break;
        }

        if (prevSuffix === 'browser_click') {
          if (
            prevIdentity === null &&
            isLikelyNavigationClickWithoutUrl(
              prev,
              i,
              input.recordedCalls,
              boundShot,
              correlation.boundScreenshotsByCallId,
            )
          ) {
            // Navigation/tab click or unanchored click with no observable URL -> fail-closed boundary after `i`.
            episodeStartExclusive = i;
            break;
          }
          continue;
        }

        if (
          (prevSuffix === 'browser_snapshot' || prevSuffix === 'browser_take_screenshot') &&
          prevIdentity === null
        ) {
          episodeStartExclusive = i;
          break;
        }
      }

      for (let i = episodeStartExclusive + 1; i <= captureCallIndex; i += 1) {
        const c = input.recordedCalls[i];
        if (c === undefined || c.rejectedByPolicy || c.outerIsError || c.remoteIsError) {
          continue;
        }
        const cIdentity = resolveCallPageIdentity(c, correlation.boundScreenshotsByCallId);
        if (cIdentity !== null && isSameNavigationEpisodeIdentity(cIdentity, boundShot)) {
          episodeFirstObservedIndex = i;
          break;
        }
      }
    }

    for (const cid of evidenceCallIds) {
      if (!validEvidenceCallIds.has(cid)) {
        const recorded = recordedCallById.get(cid);
        const detail =
          recorded !== undefined &&
          !recorded.rejectedByPolicy &&
          (recorded.outerIsError || recorded.remoteIsError)
            ? `references failed/errored evidenceCallId "${cid}"`
            : `references unrecorded or policy-rejected evidenceCallId "${cid}"`;
        rejectionReasons.push(detail);
        continue;
      }
      if (boundShot !== undefined && captureCallIndex >= 0) {
        const cidIdx = recordedCallIndexById.get(cid) ?? -1;
        if (cidIdx < 0 || cidIdx > captureCallIndex) {
          rejectionReasons.push(
            `evidenceCallId "${cid}" occurred chronologically AFTER cited capture "${trimmedScreenshotCallId}".`,
          );
        } else if (cidIdx <= episodeStartExclusive) {
          rejectionReasons.push(
            `evidenceCallId "${cid}" belongs to a prior navigation episode before reaching "${boundShot.pageKey}".`,
          );
        } else if (episodeFirstObservedIndex < 0 || cidIdx < episodeFirstObservedIndex) {
          rejectionReasons.push(
            `evidenceCallId "${cid}" occurred before navigation episode page "${boundShot.pageKey}" could be established.`,
          );
        } else {
          const cidCall = recordedCallById.get(cid)!;
          const cidSuffix = extractRemoteToolSuffix(cidCall.toolName);
          const cidIdentity = resolveCallPageIdentity(
            cidCall,
            correlation.boundScreenshotsByCallId,
          );
          if (
            cidIdentity !== null &&
            !isSameNavigationEpisodeIdentity(cidIdentity, boundShot)
          ) {
            rejectionReasons.push(
              `evidenceCallId "${cid}" belongs to different page "${cidIdentity.pageKey}" instead of bound page "${boundShot.pageKey}".`,
            );
          } else if (
            cidIdentity === null &&
            (cidSuffix === 'browser_snapshot' ||
              cidSuffix === 'browser_take_screenshot' ||
              cidSuffix === 'browser_navigate' ||
              cidSuffix === 'browser_navigate_back')
          ) {
            rejectionReasons.push(
              `evidenceCallId "${cid}" (${cidSuffix}) has no observable page identity and cannot be established as belonging to "${boundShot.pageKey}".`,
            );
          }
        }
      }
    }

    if (rejectionReasons.length > 0 || boundShot === undefined || matchedSavedShot === undefined) {
      rejectedFindings.push({
        index: idx,
        findingId: trimmedId,
        rawCandidate: raw,
        rejectionReasons,
      });
      continue;
    }

    // Stage 3: Action-to-Outcome & Static-Property Corroboration (F-001, F-002, F-007)
    const findingKind = classifyQaFindingKind(trimmedUserAction);
    const humanReviewReasons: string[] = [];

    const boundMainLines = extractMainViewSnapshotLines(boundShot.snapshotText);
    const boundDialogLines = extractDialogSnapshotLines(boundShot.snapshotText);
    const boundMainAndDialogText =
      boundMainLines.length > 0 || boundDialogLines.length > 0
        ? [...boundMainLines, ...boundDialogLines].join('\n')
        : boundShot.snapshotText;
    const boundControls = parseSnapshotControlsFlexible(boundMainAndDialogText);
    const allSnapshotControls = parseSnapshotControlsFlexible(boundShot.snapshotText);

    // 3A. Interactive action verification (F-002: structured descriptors & ALL material interactions)
    if (findingKind === 'interactive') {
      const episodeActionStart = Math.max(episodeStartExclusive + 1, episodeFirstObservedIndex);
      const episodeActionCalls: Array<{
        readonly call: RecordedMcpCallEntry;
        readonly callIndex: number;
        readonly suffix: string;
      }> = [];
      if (episodeFirstObservedIndex >= 0) {
        for (let i = episodeActionStart; i <= captureCallIndex; i += 1) {
          const call = input.recordedCalls[i];
          if (
            call === undefined ||
            call.rejectedByPolicy ||
            call.outerIsError ||
            call.remoteIsError
          ) {
            continue;
          }
          const suffix = extractRemoteToolSuffix(call.toolName);
          if (INTERACTIVE_MCP_ACTION_SUFFIXES.has(suffix)) {
            episodeActionCalls.push({ call, callIndex: i, suffix });
          }
        }
      }

      const kindCompatibleActions = episodeActionCalls.filter((entry) =>
        isActionCallKindCompatible(trimmedUserAction, entry.suffix, entry.call.arguments),
      );
      if (kindCompatibleActions.length === 0) {
        humanReviewReasons.push(
          `Interactive finding claims userAction "${trimmedUserAction}", but no matching successful MCP interaction call was recorded on this navigation episode at or before screenshot "${trimmedScreenshotCallId}".`,
        );
      } else {
        const structuredDescriptors = episodeActionCalls.map((entry) =>
          buildStructuredActionDescriptor(entry.call, entry.callIndex, input.recordedCalls),
        );

        // Collect known control names from bound snapshot and snapshots immediately preceding episode actions
        const knownControlNames: string[] = allSnapshotControls
          .filter((ctrl) => !ctrl.ariaHidden && ctrl.name.trim().length > 0)
          .map((ctrl) => ctrl.name.trim());
        for (const desc of structuredDescriptors) {
          for (const resolved of desc.resolvedTargets) {
            if (resolved.name.trim().length > 0) {
              knownControlNames.push(resolved.name.trim());
            }
          }
        }

        const extractedInteractions = extractClaimedInteractionsFromUserAction({
          userAction: trimmedUserAction,
          boundPageKey: boundShot.pageKey,
          knownControlNames,
        });

        if (
          extractedInteractions.claimedInteractions.length === 0 ||
          extractedInteractions.unresolvedActionClauses.length > 0
        ) {
          const detail =
            extractedInteractions.unresolvedActionClauses.length > 0
              ? ` (unresolved action clause: "${extractedInteractions.unresolvedActionClauses.join('; ')}")`
              : '';
          humanReviewReasons.push(
            `Interactive finding target could not be resolved against recorded episode MCP actions${detail}.`,
          );
        } else {
          const unmatched: ClaimedInteraction[] = [];
          for (const claimed of extractedInteractions.claimedInteractions) {
            const matched = structuredDescriptors.some((desc) =>
              doesActionDescriptorMatchClaimedInteraction(claimed, desc),
            );
            if (!matched) {
              unmatched.push(claimed);
            }
          }

          // For any `type` clause specifying BOTH a control target and an input value, require a
          // single `browser_type` or `browser_fill_form` field entry matching BOTH together.
          const typeClausesByIndex = new Map<number, ClaimedInteraction[]>();
          for (const claimed of extractedInteractions.claimedInteractions) {
            if (claimed.kind === 'type') {
              const list = typeClausesByIndex.get(claimed.clauseIndex) ?? [];
              list.push(claimed);
              typeClausesByIndex.set(claimed.clauseIndex, list);
            }
          }
          const unmatchedPairs: string[] = [];
          for (const clauseItems of typeClausesByIndex.values()) {
            const controls = clauseItems.filter((item) => item.targetRole === 'control');
            const values = clauseItems.filter((item) => item.targetRole === 'value');
            for (const ctrl of controls) {
              for (const val of values) {
                const pairMatched = structuredDescriptors.some((desc) =>
                  doesActionDescriptorMatchTypeControlAndValuePair(ctrl.target, val.target, desc),
                );
                if (!pairMatched) {
                  unmatchedPairs.push(`type("${ctrl.target}"="${val.target}")`);
                }
              }
            }
          }

          if (unmatched.length > 0 || unmatchedPairs.length > 0) {
            const details = [
              ...unmatched.map((u) => `${u.kind}:"${u.target}"`),
              ...unmatchedPairs,
            ];
            humanReviewReasons.push(
              `Recorded episode interaction calls do not match all material interactions claimed in userAction (${details.join(', ')}) for "${trimmedUserAction}".`,
            );
          } else {
            const orderCheck = matchClaimedInteractionClausesInOrder(
              extractedInteractions.claimedInteractions,
              structuredDescriptors,
            );
            if (!orderCheck.matched) {
              const stepDesc =
                orderCheck.failedClauseIndex !== undefined
                  ? `clause #${orderCheck.failedClauseIndex + 1} (${orderCheck.failedLabel ?? 'interaction'})`
                  : (orderCheck.failedLabel ?? 'interaction');
              humanReviewReasons.push(
                `Recorded episode interaction calls do not match the chronological order of interactions claimed in userAction (${stepDesc} did not occur after preceding claimed interaction) for "${trimmedUserAction}".`,
              );
            }
          }
        }
      }
    }

    // 3B. Explicit contradiction detection against bound main+dialog snapshot
    const contradictions = detectBoundSnapshotContradictions({
      userAction: trimmedUserAction,
      actualBehavior: trimmedActual,
      summary: trimmedSummary,
      boundMainAndDialogText,
      boundControls,
      allControls: allSnapshotControls,
    });
    for (const c of contradictions) {
      humanReviewReasons.push(c);
    }

    // 3C. Unmeasured visual/pixel/geometry guard & grounded corroboration of actualBehavior (F-001)
    const visualGeometryCheck = detectUnmeasuredVisualGeometryClaim({
      summary: trimmedSummary,
      actualBehavior: trimmedActual,
      boundSnapshotText: boundShot.snapshotText,
      boundViewport: boundShot.viewport,
    });
    let actualGrounding: {
      readonly corroborated: boolean;
      readonly matchedSignals: readonly string[];
    };
    if (visualGeometryCheck.isVisualGeometryClaim && !visualGeometryCheck.hasDeterministicMeasurement) {
      humanReviewReasons.push(
        visualGeometryCheck.reason ??
          'Visual/geometry claim requires pixel or bounding-box measurement unavailable in ARIA snapshot text.',
      );
      actualGrounding = { corroborated: false, matchedSignals: [] };
    } else {
      actualGrounding = evaluateDeterministicFactGrounding({
        summary: trimmedSummary,
        actualBehavior: trimmedActual,
        boundSnapshotText: boundShot.snapshotText,
        boundMainAndDialogText,
        boundControls: allSnapshotControls,
        boundViewport: boundShot.viewport,
      });
      if (!actualGrounding.corroborated) {
        humanReviewReasons.push(
          `actualBehavior could not be deterministically corroborated against bound capture "${trimmedScreenshotCallId}" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient).`,
        );
      }
    }

    // 3D. Independent grounded corroboration of expectedBehavior criterion (F-001)
    const expectedGrounding = corroborateExpectedBehaviorCriterion({
      expectedBehavior: trimmedExpected,
      boundMainAndDialogText,
      boundSnapshotText: boundShot.snapshotText,
      boundControls: allSnapshotControls,
      boundViewport: boundShot.viewport,
      boundPageKey: boundShot.pageKey,
      boundRouteId: boundShot.routeId,
      verifiedActualSignals: actualGrounding.matchedSignals,
    });
    if (!expectedGrounding.corroborated) {
      humanReviewReasons.push(
        expectedGrounding.reason ??
          'expectedBehavior criterion could not be independently corroborated against bound capture context.',
      );
    }

    const baseFinding = {
      id: trimmedId,
      page: trimmedPage,
      viewport: trimmedViewport,
      criterion: trimmedCriterion,
      severity: trimmedSeverity,
      summary: trimmedSummary,
      userAction: trimmedUserAction,
      expectedBehavior: trimmedExpected,
      actualBehavior: trimmedActual,
      evidenceCallIds,
      snapshotCallId: boundShot.snapshotCallId,
      screenshotCallId: trimmedScreenshotCallId,
      screenshotSha256: trimmedSha256,
      screenshotPath: toPortablePath(matchedSavedShot.path),
    };

    if (humanReviewReasons.length > 0) {
      needsHumanReviewFindings.push({
        index: idx,
        finding: baseFinding,
        findingKind,
        humanReviewReasons,
      });
      continue;
    }

    verifiedFindings.push({
      ...baseFinding,
      findingKind,
      verificationSummary: `Verified (${findingKind}): on-disk PNG SHA-256 + ${boundShot.bindingConfidence} capture binding (${boundShot.pageKey}, ${boundShot.viewport}) + snapshot signals [${actualGrounding.matchedSignals.slice(0, 4).join(', ')}]`,
    });
  }

  return {
    reviewerType: 'deterministic-evidence-auditor',
    totalCandidates: candidates.length,
    verifiedFindings,
    needsHumanReviewFindings,
    rejectedFindings,
  };
}

function escapeMdInline(value: string): string {
  return value.replace(/\r?\n/g, ' ').trim();
}

export async function writeReviewedFindingsArtifacts(params: {
  readonly outputDir: string;
  readonly scopeLabel: string;
  readonly verifiedFindings: readonly (ReviewedQaFinding & { readonly goalId?: AiQaGoalId })[];
  readonly needsHumanReviewFindings: readonly (NeedsHumanReviewQaFinding & {
    readonly goalId?: AiQaGoalId;
  })[];
  readonly rejectedFindings: readonly (RejectedQaFinding & { readonly goalId?: AiQaGoalId })[];
  readonly totalCandidates?: number;
}): Promise<{ readonly jsonPath: string; readonly mdPath: string }> {
  await mkdir(params.outputDir, { recursive: true });
  const totalCandidates =
    params.totalCandidates ??
    params.verifiedFindings.length +
      params.needsHumanReviewFindings.length +
      params.rejectedFindings.length;

  const portableVerified = params.verifiedFindings.map((f) => ({
    ...f,
    screenshotPath: toPortableReportPath(params.outputDir, f.screenshotPath),
  }));
  const portableNeedsReview = params.needsHumanReviewFindings.map((item) => ({
    ...item,
    finding: {
      ...item.finding,
      screenshotPath: toPortableReportPath(params.outputDir, item.finding.screenshotPath),
    },
  }));

  const payload = {
    reviewerType: 'deterministic-evidence-auditor' as const,
    scope: params.scopeLabel,
    totalCandidates,
    verifiedCount: portableVerified.length,
    needsHumanReviewCount: portableNeedsReview.length,
    rejectedCount: params.rejectedFindings.length,
    verifiedFindings: portableVerified,
    needsHumanReviewFindings: portableNeedsReview,
    rejectedFindings: params.rejectedFindings,
  };

  const jsonPath = join(params.outputDir, 'ai-ux-reviewed-findings.json');
  const mdPath = join(params.outputDir, 'ai-ux-reviewed-findings.md');

  await writeFile(jsonPath, JSON.stringify(sanitizeReportValue(payload), null, 2), 'utf8');

  const mdLines: string[] = [
    `# AI Browser UX Reviewed Findings Ledger (${params.scopeLabel})`,
    '',
    '- **Reviewer**: `deterministic-evidence-auditor`',
    `- **Total Candidate Findings**: \`${totalCandidates}\``,
    `- **Verified Findings (Authoritative)**: \`${portableVerified.length}\``,
    `- **Needs Human Review**: \`${portableNeedsReview.length}\``,
    `- **Rejected Findings**: \`${params.rejectedFindings.length}\``,
    '',
    '## Verified Findings',
    '',
  ];

  if (portableVerified.length === 0) {
    mdLines.push('- No independently verified UX findings in this scope.');
  } else {
    for (const f of portableVerified) {
      const goalPrefix = f.goalId !== undefined ? `[Goal ${f.goalId}] ` : '';
      mdLines.push(`### ${goalPrefix}[${f.id}] [${f.severity}] ${escapeMdInline(f.summary)}`);
      mdLines.push(`- **criterion**: ${escapeMdInline(f.criterion)}`);
      mdLines.push(`- **page**: \`${f.page}\``);
      mdLines.push(`- **viewport**: \`${f.viewport}\``);
      mdLines.push(`- **userAction**: ${escapeMdInline(f.userAction)}`);
      mdLines.push(`- **evidenceCallIds**: ${f.evidenceCallIds.map((c) => `\`${c}\``).join(', ')}`);
      mdLines.push(`- **snapshotCallId**: \`${f.snapshotCallId}\``);
      mdLines.push(`- **screenshotCallId**: \`${f.screenshotCallId}\``);
      mdLines.push(`- **screenshotSha256**: \`${f.screenshotSha256}\``);
      mdLines.push(`- **screenshotPath**: \`${f.screenshotPath}\``);
      mdLines.push(`- **expectedBehavior**: ${escapeMdInline(f.expectedBehavior)}`);
      mdLines.push(`- **actualBehavior**: ${escapeMdInline(f.actualBehavior)}`);
      mdLines.push(`- **verification**: ${escapeMdInline(f.verificationSummary)}`);
      mdLines.push('');
    }
  }

  mdLines.push('', '## Needs Human Review', '');
  if (portableNeedsReview.length === 0) {
    mdLines.push('- None.');
  } else {
    for (const item of portableNeedsReview) {
      const f = item.finding;
      const goalPrefix = item.goalId !== undefined ? `[Goal ${item.goalId}] ` : '';
      mdLines.push(`### ${goalPrefix}[${f.id}] [${f.severity}] ${escapeMdInline(f.summary)}`);
      mdLines.push(`- **findingKind**: \`${item.findingKind}\``);
      mdLines.push(`- **page**: \`${f.page}\``);
      mdLines.push(`- **viewport**: \`${f.viewport}\``);
      mdLines.push(`- **userAction**: ${escapeMdInline(f.userAction)}`);
      mdLines.push(`- **evidenceCallIds**: ${f.evidenceCallIds.map((c) => `\`${c}\``).join(', ')}`);
      mdLines.push(`- **snapshotCallId**: \`${f.snapshotCallId}\``);
      mdLines.push(`- **screenshotCallId**: \`${f.screenshotCallId}\``);
      mdLines.push(`- **screenshotSha256**: \`${f.screenshotSha256}\``);
      mdLines.push(`- **expectedBehavior**: ${escapeMdInline(f.expectedBehavior)}`);
      mdLines.push(`- **actualBehavior**: ${escapeMdInline(f.actualBehavior)}`);
      mdLines.push(`- **humanReviewReasons**: ${item.humanReviewReasons.map((r) => escapeMdInline(r)).join(' | ')}`);
      mdLines.push('');
    }
  }

  mdLines.push('', '## Rejected Findings', '');
  if (params.rejectedFindings.length === 0) {
    mdLines.push('- None.');
  } else {
    for (const rej of params.rejectedFindings) {
      const goalPrefix = rej.goalId !== undefined ? `[Goal ${rej.goalId}] ` : '';
      mdLines.push(
        `- ${goalPrefix}**Candidate #${rej.index}** (\`${rej.findingId ?? 'unknown-id'}\`): ${rej.rejectionReasons.map((r) => escapeMdInline(r)).join(' | ')}`,
      );
    }
  }
  mdLines.push('');

  await writeFile(mdPath, sanitizeTmpDirPaths(mdLines.join('\n')), 'utf8');
  return { jsonPath, mdPath };
}

export interface ParsedSnapshotPageInfo {
  readonly url: string;
  readonly hashRoute: string;
  readonly title: string | null;
}

/**
 * Extracts observed Page URL, normalized `#/...` hash route (or pathname fallback),
 * and Page Title directly from `@playwright/mcp` snapshot headers.
 */
export function parseSnapshotPageInfo(snapshotText: string): ParsedSnapshotPageInfo | null {
  const urlMatch = /^\s*(?:-\s*)?Page URL:\s*(\S+)/im.exec(snapshotText);
  if (urlMatch === null) {
    return null;
  }
  const rawUrl = urlMatch[1]!.trim();
  const titleMatch = /^\s*(?:-\s*)?Page Title:\s*(.+)$/im.exec(snapshotText);
  const title = titleMatch !== null ? titleMatch[1]!.trim() : null;

  try {
    const parsed = new URL(rawUrl);
    const hash = parsed.hash.trim();
    const hashRoute =
      hash.length > 0
        ? hash.split('?')[0]!
        : parsed.pathname.length > 0
          ? parsed.pathname
          : '/';
    return { url: rawUrl, hashRoute, title };
  } catch {
    return {
      url: rawUrl,
      hashRoute: rawUrl.includes('#') ? `#${rawUrl.split('#')[1]!.split('?')[0]!}` : rawUrl,
      title,
    };
  }
}

export const REQUIRED_DETERMINISTIC_QA_ROUTES: readonly {
  readonly routeId: ObservedQaRouteId;
  readonly expectedRoute: string;
}[] = [
  { routeId: 'home', expectedRoute: '#/home' },
  { routeId: 'tasks', expectedRoute: '#/tasks' },
  { routeId: 'approvals', expectedRoute: '#/approvals' },
  { routeId: 'ops-agents', expectedRoute: '#/ops/agents' },
] as const;

function inferObservedQaRouteIdFromHash(hashRoute: string): ObservedQaRouteId | null {
  return parseRouterFaithfulPageIdentity(hashRoute).routeId;
}

export interface AssertAllObservedPagesVerifiedInput {
  readonly observedPages: readonly ObservedVisitedPage[];
  readonly recordedCalls: readonly RecordedMcpCallEntry[];
  readonly savedScreenshots: readonly SavedQaScreenshot[];
  readonly requiredRoutes?: readonly {
    readonly routeId: ObservedQaRouteId;
    readonly expectedRoute: string;
  }[];
  readonly expectedScreenshotToolName?: string;
  readonly expectedSnapshotToolName?: string;
}

/**
 * Strictly validates before returning deterministic QA completion that:
 * (a) Every required route (`home`, `tasks`, `approvals`, `ops-agents`) was observed with a
 *     matching hash route AND verified main-view-specific landmark content (re-checked against
 *     the actual recorded snapshot text, never satisfied by shared sidebar nav alone);
 * (b) Every observed page has its own distinct non-empty `screenshotCallId` referencing a
 *     successful (`!rejectedByPolicy && !outerIsError && !remoteIsError`) screenshot tool call
 *     AND a verified saved PNG (`mimeType === 'image/png' && byteLength > 0`) in `savedScreenshots`.
 *
 * Throws `OpcError('VALIDATION_ERROR', ...)` on any failure so a blank main view or missing PNG
 * can never silently skip UX evaluation or return a completed report.
 */
export function assertAllObservedPagesVerifiedWithScreenshots(
  input: AssertAllObservedPagesVerifiedInput,
): void {
  const requiredRoutes = input.requiredRoutes ?? REQUIRED_DETERMINISTIC_QA_ROUTES;
  const expectedScreenshotToolName =
    input.expectedScreenshotToolName ?? DEFAULT_SCREENSHOT_TOOL_NAME;
  const expectedSnapshotToolName =
    input.expectedSnapshotToolName ?? DEFAULT_SNAPSHOT_TOOL_NAME;

  const recordedByCallId = new Map<string, RecordedMcpCallEntry>();
  const successfulScreenshotCallIds = new Set<string>();
  for (const call of input.recordedCalls) {
    recordedByCallId.set(call.callId, call);
    if (
      !call.rejectedByPolicy &&
      !call.outerIsError &&
      !call.remoteIsError &&
      call.toolName === expectedScreenshotToolName
    ) {
      successfulScreenshotCallIds.add(call.callId);
    }
  }

  const verifiedPngByCallId = new Map<string, SavedQaScreenshot>();
  for (const shot of input.savedScreenshots) {
    if (
      successfulScreenshotCallIds.has(shot.callId) &&
      shot.mimeType === 'image/png' &&
      shot.byteLength > 0 &&
      isNonEmptyTrimmedString(shot.path) &&
      shot.path.toLowerCase().endsWith('.png')
    ) {
      if (!verifiedPngByCallId.has(shot.callId)) {
        verifiedPngByCallId.set(shot.callId, shot);
      }
    }
  }

  // (a) Verify every required route was observed with route match & main-view-specific content
  for (const req of requiredRoutes) {
    const matchedPage = input.observedPages.find(
      (page) =>
        page.routeId === req.routeId ||
        inferObservedQaRouteIdFromHash(page.expectedRoute || page.hashRoute) === req.routeId,
    );
    if (matchedPage === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `AI Browser QA completeness check failed: required route "${req.routeId}" (${req.expectedRoute}) was not observed.`,
        { routeId: req.routeId, expectedRoute: req.expectedRoute },
      );
    }
    if (!matchedPage.routeMatched) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `AI Browser QA route check failed for "${req.routeId}": expected "${req.expectedRoute}", observed "${matchedPage.hashRoute || '<missing>'}".`,
        {
          routeId: req.routeId,
          expectedRoute: req.expectedRoute,
          observedHashRoute: matchedPage.hashRoute,
          snapshotCallId: matchedPage.snapshotCallId,
        },
      );
    }
    if (!matchedPage.contentVerified || !isNonEmptyTrimmedString(matchedPage.matchedLandmark)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `AI Browser QA main-view verification failed for "${req.routeId}" (${req.expectedRoute}): no destination-specific main-view landmark was verified (shared sidebar navigation is insufficient).`,
        {
          routeId: req.routeId,
          expectedRoute: req.expectedRoute,
          snapshotCallId: matchedPage.snapshotCallId,
          contentVerified: matchedPage.contentVerified,
          matchedLandmark: matchedPage.matchedLandmark,
        },
      );
    }

    const snapCall = recordedByCallId.get(matchedPage.snapshotCallId);
    if (
      snapCall === undefined ||
      snapCall.rejectedByPolicy ||
      snapCall.outerIsError ||
      snapCall.remoteIsError ||
      snapCall.toolName !== expectedSnapshotToolName
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `AI Browser QA snapshot verification failed for "${req.routeId}" (${req.expectedRoute}): snapshotCallId "${matchedPage.snapshotCallId}" is missing, errored, or not a successful ${expectedSnapshotToolName} call.`,
        {
          routeId: req.routeId,
          expectedRoute: req.expectedRoute,
          snapshotCallId: matchedPage.snapshotCallId,
          expectedSnapshotToolName,
        },
      );
    }
    const rechecked = verifyObservedRouteMainContent(req.routeId, snapCall.outputText);
    if (!rechecked.verified || !isNonEmptyTrimmedString(rechecked.matchedLandmark)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `AI Browser QA main-view verification failed for "${req.routeId}" (${req.expectedRoute}): recorded snapshot "${matchedPage.snapshotCallId}" did not contain a destination-specific main-view landmark.`,
        {
          routeId: req.routeId,
          expectedRoute: req.expectedRoute,
          snapshotCallId: matchedPage.snapshotCallId,
        },
      );
    }
  }

  // (b) Verify EVERY observed page has its own successful screenshot call + verified saved PNG
  const seenScreenshotCallIds = new Set<string>();
  for (const page of input.observedPages) {
    const label = page.expectedRoute || page.hashRoute || page.snapshotCallId;
    if (!page.contentVerified || !isNonEmptyTrimmedString(page.matchedLandmark)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Observed page "${label}" failed main-view content verification (missing verified destination landmark).`,
        {
          expectedRoute: page.expectedRoute,
          hashRoute: page.hashRoute,
          snapshotCallId: page.snapshotCallId,
        },
      );
    }
    if (!isNonEmptyTrimmedString(page.screenshotCallId)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Observed page "${label}" is missing a screenshotCallId; refusing to skip UX evaluation or complete without a verified PNG screenshot.`,
        {
          expectedRoute: page.expectedRoute,
          hashRoute: page.hashRoute,
          snapshotCallId: page.snapshotCallId,
        },
      );
    }
    const shotCallId = page.screenshotCallId.trim();
    if (seenScreenshotCallIds.has(shotCallId)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Observed page "${label}" reuses duplicate screenshotCallId "${shotCallId}"; every observed page requires its own verified PNG screenshot.`,
        {
          expectedRoute: page.expectedRoute,
          hashRoute: page.hashRoute,
          screenshotCallId: shotCallId,
        },
      );
    }
    seenScreenshotCallIds.add(shotCallId);

    if (!successfulScreenshotCallIds.has(shotCallId)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Observed page "${label}" references missing, errored, or non-screenshot screenshotCallId "${shotCallId}" (expected a successful ${expectedScreenshotToolName} call).`,
        {
          expectedRoute: page.expectedRoute,
          hashRoute: page.hashRoute,
          screenshotCallId: shotCallId,
          expectedScreenshotToolName,
        },
      );
    }
    const verifiedPng = verifiedPngByCallId.get(shotCallId);
    if (verifiedPng === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Observed page "${label}" screenshot call "${shotCallId}" produced no verified saved PNG (requires mimeType="image/png" and byteLength > 0); refusing to skip UX evaluation.`,
        {
          expectedRoute: page.expectedRoute,
          hashRoute: page.hashRoute,
          screenshotCallId: shotCallId,
        },
      );
    }
  }
}

export interface ParsedSnapshotElementBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ParsedSnapshotElement {
  readonly role: string;
  readonly name: string;
  readonly ref: string;
  readonly disabled?: boolean;
  readonly ariaHidden?: boolean;
  readonly box?: ParsedSnapshotElementBox;
}

/**
 * Parses accessible elements (`role "name" [ref=e12] [box=x,y,w,h]`) directly from
 * `@playwright/mcp` accessibility snapshot YAML/text output without hardcoded CSS selectors.
 */
export function parseAccessibilitySnapshotElements(snapshotText: string): ParsedSnapshotElement[] {
  const results: ParsedSnapshotElement[] = [];
  const lineRegex =
    /^\s*-\s+'?([a-zA-Z0-9_-]+)(?:\s+"((?:[^"\\]|\\.)*)")?(?:[^\n]*?)\[ref=([a-zA-Z0-9_-]+)\]([^\n]*)$/;
  const boxRegex =
    /\[box=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\]/;
  for (const line of snapshotText.split(/\r?\n/)) {
    const match = lineRegex.exec(line);
    if (match === null) {
      continue;
    }
    const role = match[1]!.toLowerCase();
    const rawName = match[2] ?? '';
    const name = rawName.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const ref = match[3]!;
    const disabled = line.includes('[disabled]');
    const ariaHidden = line.includes('[aria-hidden]');
    const boxMatch = boxRegex.exec(line);
    let box: ParsedSnapshotElementBox | undefined;
    if (boxMatch !== null) {
      const x = Number(boxMatch[1]);
      const y = Number(boxMatch[2]);
      const width = Number(boxMatch[3]);
      const height = Number(boxMatch[4]);
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(width) &&
        Number.isFinite(height)
      ) {
        box = { x, y, width, height };
      }
    }
    results.push({
      role,
      name,
      ref,
      ...(disabled ? { disabled: true } : {}),
      ...(ariaHidden ? { ariaHidden: true } : {}),
      ...(box !== undefined ? { box } : {}),
    });
  }
  return results;
}

export type QaSnapshotArea = 'home' | 'tasks' | 'approvals' | 'ops' | 'generic';

export interface DeterministicUxOverflowEvidence {
  readonly viewportWidth: number;
  readonly viewportHeight?: number;
  readonly documentScrollWidth?: number;
  readonly clippedControls?: readonly {
    readonly label: string;
    readonly reason?: string;
  }[];
}

export interface DeterministicUxSnapshotInput {
  readonly area: QaSnapshotArea;
  readonly pageLabel: string;
  readonly viewport: string;
  readonly snapshotText: string;
  readonly snapshotCallId: string;
  readonly screenshotCallId: string;
  readonly screenshotSha256?: string | null;
  readonly screenshotPath: string;
  readonly overflowEvidence?: DeterministicUxOverflowEvidence;
}

const INTERACTIVE_ACCESSIBILITY_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'tab',
  'menuitem',
  'checkbox',
  'radio',
]);

const OPS_CHROME_ROLES = new Set(['link', 'heading', 'button', 'tab', 'menuitem']);

const OPS_UNTRANSLATED_CHROME_TERMS = [
  'Agents & Org',
  'Agent & Organization',
  'Capabilities & Skills',
  'Capabilities & MCP',
  'Models & Routing',
  'Models & Budget',
  'Governance & Security',
  'Emergency Stop',
  'Rearm System',
] as const;

const WORKSPACE_RAW_UUID_REGEX =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const WORKSPACE_STACK_TRACE_REGEX =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError):\s+[^\n]+|^\s*at\s+[A-Za-z0-9_$.<>]+\s*\([^)\n]+:\d+:\d+\)/gm;
const WORKSPACE_INTERNAL_TOKEN_REGEX =
  /\b(?:WAITING_CLARIFICATION|SUBMITTED_FOR_VERIFICATION|DISPATCHED|VERIFYING|QUEUED)\b/g;
const WORKSPACE_RAW_STATUS_ENUM_REGEX =
  /\b(?:FAILED|COMPLETED|SUCCEEDED|RUNNING|PENDING_APPROVAL|WAITING_USER|WAITING_APPROVAL|RETRY_READY|READY_TO_RESUME|BLOCKED|CANCELLED|VERIFYING)\b/g;

function extractVisibleSnapshotContent(snapshotText: string): string {
  const cleanedLines: string[] = [];
  for (const rawLine of snapshotText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith('###') ||
      trimmed.startsWith('```') ||
      /^(?:-\s*)?Page URL:/i.test(trimmed) ||
      /^(?:-\s*)?Page Title:/i.test(trimmed) ||
      /^(?:-\s*)?\/url:/i.test(trimmed) ||
      /^(?:-\s*)?\/placeholder:/i.test(trimmed)
    ) {
      continue;
    }
    const stripped = rawLine
      .replace(/\[ref=[^\]]+\]/g, '')
      .replace(/\[box=[^\]]+\]/g, '')
      .replace(/\[cursor=[^\]]+\]/g, '')
      .replace(/\[level=\d+\]/g, '')
      .replace(/\[(?:disabled|active|selected|expanded|checked|pressed(?:=[^\]]+)?|aria-hidden|invalid(?:=[^\]]+)?)\]/g, '');
    cleanedLines.push(stripped);
  }
  return cleanedLines.join('\n');
}

function parseViewportWidth(viewport: string): number | null {
  const match = /^(\d+)\s*[xX]\s*(\d+)$/.exec(viewport.trim());
  if (match === null) {
    return null;
  }
  const width = Number(match[1]);
  return Number.isFinite(width) && width > 0 ? width : null;
}

/**
 * Pure, deterministic UX rule evaluator covering Navigation Clarity plus all 5 Batch 5.2 QA rules:
 * - Rule 0 (`UX-QA-NAV-01`): Primary navigation discoverability on Home (`AI 总台` / `我的任务` / `待我审批` / `系统设置`)
 * - Rule 1 (`UX-QA-JARGON-01`): Raw UUIDs, JS stack traces, or internal workflow tokens leaked in Workspace
 * - Rule 2 (`UX-QA-LANG-01`): Untranslated English primary nav/heading/control chrome in Chinese Operations views
 * - Rule 3 (`UX-QA-STATUS-01`): Contradictory task/agent status wording, raw status enums in Workspace, or missing active status indicator
 * - Rule 4 (`UX-QA-NEXTSTEP-01`): Missing primary next-step affordances (Home composer/submit, Approvals inspect/action CTA, or zero actionable controls)
 * - Rule 5 (`UX-QA-OVERFLOW-01`): Horizontal overflow or clipped interactive controls from Playwright MCP `[box=x,y,w,h]` or structured overflow evidence
 *
 * Every emitted finding carries explicit `evidenceCallIds`, `screenshotCallId`, and portable forward-slash `screenshotPath`.
 */
export function evaluateDeterministicSnapshotUxRules(
  input: DeterministicUxSnapshotInput,
): AiBrowserQaFinding[] {
  const findings: AiBrowserQaFinding[] = [];
  const portableScreenshotPath = toPortablePath(input.screenshotPath);
  const elements = parseAccessibilitySnapshotElements(input.snapshotText);
  const visibleText = extractVisibleSnapshotContent(input.snapshotText);

  const pushFinding = (f: {
    readonly id: string;
    readonly criterion: string;
    readonly severity: AiBrowserQaFinding['severity'];
    readonly summary: string;
    readonly userAction: string;
    readonly expectedBehavior: string;
    readonly actualBehavior: string;
  }): void => {
    findings.push({
      id: f.id,
      page: input.pageLabel,
      viewport: input.viewport,
      criterion: f.criterion,
      severity: f.severity,
      summary: f.summary,
      userAction: f.userAction,
      expectedBehavior: f.expectedBehavior,
      actualBehavior: f.actualBehavior,
      evidenceCallIds: [input.snapshotCallId],
      snapshotCallId: input.snapshotCallId,
      screenshotCallId: input.screenshotCallId,
      ...(isNonEmptyTrimmedString(input.screenshotSha256)
        ? { screenshotSha256: input.screenshotSha256.trim().toLowerCase() }
        : {}),
      screenshotPath: portableScreenshotPath,
    });
  };

  // Rule 0 — Navigation clarity (Home primary navigation discoverability)
  if (input.area === 'home') {
    const navElements = elements.filter(
      (e) => !e.ariaHidden && (e.role === 'link' || e.role === 'menuitem' || e.role === 'tab'),
    );
    const requiredPrimaryNavs: readonly {
      readonly label: string;
      readonly match: (name: string) => boolean;
    }[] = [
      {
        label: 'AI 总台',
        match: (name) => name.includes('AI 总台') || name.includes('AI总台') || name.includes('对话'),
      },
      { label: '我的任务', match: (name) => name.includes('我的任务') },
      { label: '待我审批', match: (name) => name.includes('待我审批') },
      { label: '系统设置', match: (name) => name.includes('系统设置') },
    ];
    const missingNavs = requiredPrimaryNavs
      .filter((req) => !navElements.some((el) => req.match(el.name)))
      .map((req) => req.label);
    if (missingNavs.length > 0) {
      const quotedMissing = missingNavs.map((label) => `「${label}」`).join('、');
      pushFinding({
        id: 'UX-QA-NAV-01',
        criterion: '导航清晰度：工作台核心一级导航入口可发现性',
        severity: 'P2',
        summary: `工作台首页主导航缺少核心一级入口（缺失：${missingNavs.join('、')}），新用户难以快速定位核心工作流。`,
        userAction: `静态巡检 ${input.pageLabel} 主导航一级入口完整性`,
        expectedBehavior:
          '工作台首页主导航应完整展示「AI 总台」「我的任务」「待我审批」「系统设置」四个核心一级入口。',
        actualBehavior: `工作台首页主导航未显示核心一级入口：${quotedMissing}。`,
      });
    }
  }

  // Rule 1 — Jargon & raw technical identifiers in Workspace views
  if (input.area !== 'ops') {
    const jargonMatches: string[] = [];
    const rawTokensForEvidence: string[] = [];
    const uuidMatches = visibleText.match(WORKSPACE_RAW_UUID_REGEX) ?? [];
    for (const u of uuidMatches) {
      jargonMatches.push(`UUID(${u})`);
      rawTokensForEvidence.push(u);
    }
    const stackMatches = visibleText.match(WORKSPACE_STACK_TRACE_REGEX) ?? [];
    for (const s of stackMatches) {
      jargonMatches.push(`StackTrace(${truncateSingleLine(s, 60)})`);
      rawTokensForEvidence.push(truncateSingleLine(s, 48));
    }
    const tokenMatches = visibleText.match(WORKSPACE_INTERNAL_TOKEN_REGEX) ?? [];
    for (const t of tokenMatches) {
      jargonMatches.push(`InternalToken(${t})`);
      rawTokensForEvidence.push(t);
    }
    const uniqueJargon = [...new Set(jargonMatches)];
    const uniqueRawTokens = [...new Set(rawTokensForEvidence)];
    if (uniqueJargon.length > 0) {
      const quotedTokens = uniqueRawTokens
        .slice(0, 5)
        .map((tok) => `「${tok}」`)
        .join('、');
      pushFinding({
        id: 'UX-QA-JARGON-01',
        criterion: '专业术语与原始技术标识符隔离（工作台禁止裸露 UUID / 堆栈 / 内部状态枚举）',
        severity: 'P1',
        summary: `用户工作台可见界面直接暴露了原始技术标识符或内部状态词（检出：${uniqueJargon.slice(0, 5).join(', ')}），应转换为面向业务用户的自然语言表达。`,
        userAction: `静态巡检 ${input.pageLabel} 可见业务文案与技术标识符隔离情况`,
        expectedBehavior:
          '用户工作台可见界面应使用面向业务用户的自然语言表达，不应直接裸露原始 UUID、异常堆栈或内部状态枚举。',
        actualBehavior: `用户工作台可见界面直接暴露了原始技术标识符或内部状态词：${quotedTokens}（${uniqueJargon.slice(0, 5).join(', ')}）。`,
      });
    }
  }

  // Rule 2 — Mixed language in Chinese Operations views
  if (input.area === 'ops') {
    const untranslatedTerms = new Set<string>();
    for (const el of elements) {
      if (el.ariaHidden || !OPS_CHROME_ROLES.has(el.role)) {
        continue;
      }
      if (/[\u4e00-\u9fa5]/.test(el.name)) {
        continue;
      }
      for (const term of OPS_UNTRANSLATED_CHROME_TERMS) {
        if (el.name.includes(term)) {
          untranslatedTerms.add(term);
        }
      }
    }
    for (const line of visibleText.split(/\r?\n/)) {
      if (/[\u4e00-\u9fa5]/.test(line)) {
        continue;
      }
      for (const term of OPS_UNTRANSLATED_CHROME_TERMS) {
        if (line.includes(term)) {
          untranslatedTerms.add(term);
        }
      }
    }
    if (untranslatedTerms.size > 0) {
      const termList = [...untranslatedTerms];
      const quotedTerms = termList.map((term) => `"${term}"`).join(', ');
      pushFinding({
        id: 'UX-QA-LANG-01',
        criterion: '中英文混用与 Workspace/Operations 信息架构语言一致性',
        severity: 'P1',
        summary: `AI 运维空间存在未中文化的一级导航、标题或关键控制项（检出：${termList.join(', ')}），与中文工作台造成明显的认知割裂。`,
        userAction: `静态巡检 ${input.pageLabel} 中英文信息架构与导航标题一致性`,
        expectedBehavior: `AI 运维空间（${input.pageLabel}）的一级导航、标题与关键控制项应保持中文一致性，避免直接裸露未中文化英文标签。`,
        actualBehavior: `AI 运维空间可见导航/标题/控制项中检出未中文化英文项：${quotedTerms}。`,
      });
    }
  }

  // Rule 3 — Status clarity (contradictory wording, raw status enums in Workspace, missing status indicator)
  {
    const statusIssues: string[] = [];

    // 3a. Contradictory failure vs verifying/active/completed wording inside a single non-tab item context
    const contentLines = visibleText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length > 0 &&
          !/^-\s+tab\b/i.test(line) &&
          !/^-\s+link\b/i.test(line) &&
          !/当前没有待|暂无需要关注/.test(line),
      );
    const failureMarkerRe = /(?:执行失败|已失败|任务失败|失败任务|\bFAILED\b)/;
    const conflictingPositiveRe = /(?:\bVERIFYING\b|验收中|等待验收|\bSUCCEEDED\b|\bCOMPLETED\b|已完成|运行正常)/;
    let foundContradiction = false;
    for (let i = 0; i < contentLines.length; i += 1) {
      const current = contentLines[i]!;
      if (failureMarkerRe.test(current) && conflictingPositiveRe.test(current)) {
        statusIssues.push(`同一状态上下文同时出现失败与冲突状态词（"${truncateSingleLine(current, 70)}"）`);
        foundContradiction = true;
        break;
      }
      const next = contentLines[i + 1];
      if (
        next !== undefined &&
        !/^-\s+(?:article|listitem|region|navigation|complementary|banner|main)\b/i.test(next) &&
        ((failureMarkerRe.test(current) && conflictingPositiveRe.test(next)) ||
          (conflictingPositiveRe.test(current) && failureMarkerRe.test(next)))
      ) {
        statusIssues.push(
          `相邻任务状态行存在语义冲突（"${truncateSingleLine(current, 36)}" | "${truncateSingleLine(next, 36)}"）`,
        );
        foundContradiction = true;
        break;
      }
    }

    // 3b. Raw English status enum exposed in Workspace views
    if (input.area !== 'ops') {
      const rawStatusEnums = [...new Set(visibleText.match(WORKSPACE_RAW_STATUS_ENUM_REGEX) ?? [])];
      if (rawStatusEnums.length > 0 && !foundContradiction) {
        statusIssues.push(`工作台直接暴露未翻译的状态枚举（${rawStatusEnums.slice(0, 5).map((s) => `"${s}"`).join(', ')}）`);
      } else if (rawStatusEnums.length > 0 && foundContradiction) {
        statusIssues.push(`含原始状态枚举（${rawStatusEnums.slice(0, 5).map((s) => `"${s}"`).join(', ')}）`);
      }
    }

    // 3c. Missing clear runtime/workspace status indicator on active overview pages
    if (input.area === 'home' || input.area === 'ops') {
      const hasStatusRole = elements.some(
        (e) => !e.ariaHidden && (e.role === 'status' || e.role === 'alert'),
      );
      const hasKnownStatusCopy =
        /(?:运行中|AI 团队运行正常|已紧急暂停|已急停|同步中|正在同步|连接异常|状态同步异常|运行正常|只读协作模式)/.test(
          visibleText,
        );
      if (!hasStatusRole && !hasKnownStatusCopy) {
        statusIssues.push('当前活跃视图缺少清晰可见的运行态/团队状态指示器');
      }
    }

    if (statusIssues.length > 0) {
      pushFinding({
        id: 'UX-QA-STATUS-01',
        criterion: '状态表达清晰度与一致性（无矛盾状态词、无裸露英文枚举、运行状态清晰可见）',
        severity: 'P1',
        summary: `页面状态反馈存在清晰度问题：${statusIssues.join('；')}。`,
        userAction: `静态巡检 ${input.pageLabel} 任务与系统运行状态反馈表达`,
        expectedBehavior: `页面（${input.pageLabel}）状态反馈应清晰一致，不得出现矛盾状态词或裸露英文状态枚举，并应提供明确的运行状态指示器。`,
        actualBehavior: `页面状态反馈存在清晰度问题：${statusIssues.join('；')}。`,
      });
    }
  }

  // Rule 4 — Missing next-step affordances
  {
    const interactiveElements = elements.filter(
      (e) => !e.ariaHidden && INTERACTIVE_ACCESSIBILITY_ROLES.has(e.role),
    );
    let nextStepIssue: string | null = null;

    if (interactiveElements.length === 0) {
      nextStepIssue = '当前页面未检出任何可交互控件（按钮、输入框或导航链接），用户缺乏明确下一步操作入口';
    } else if (input.area === 'home') {
      const isGatedNotice = /(?:只读协作模式|未开通对话式任务交办|工作空间当前处于紧急暂停)/.test(
        visibleText,
      );
      const hasComposer = elements.some(
        (e) => !e.ariaHidden && (e.role === 'textbox' || e.role === 'searchbox'),
      );
      const hasPrimarySubmit = elements.some(
        (e) =>
          !e.ariaHidden &&
          e.role === 'button' &&
          /(?:交给\s*AI|规划|提交|发送|发起|新建|继续最近对话)/.test(e.name),
      );
      if (!isGatedNotice && (!hasComposer || !hasPrimarySubmit)) {
        const missingParts: string[] = [];
        if (!hasComposer) missingParts.push('自然语言任务输入框');
        if (!hasPrimarySubmit) missingParts.push('主要提交/交办操作按钮');
        nextStepIssue = `工作台首页缺少核心任务交办闭环控件（缺失：${missingParts.join('、')}）`;
      }
    } else if (input.area === 'approvals') {
      const isEmptyQueue = /(?:暂无待审批|暂无待处理|暂无待验收|暂无待补充|当前没有待)/.test(
        visibleText,
      );
      const hasApprovalItems =
        !isEmptyQueue &&
        /(?:待批准|待验收|待补充|外部操作|外部邮件|审批单|需人工复核|AI 探索审批|收款方|收件人)/.test(
          visibleText,
        );
      const hasApprovalActionCta = elements.some(
        (e) =>
          !e.ariaHidden &&
          e.role === 'button' &&
          /(?:展开核对|核对|批准|通过|拒绝|退回|查看|回复|提交|审批|详情|处理)/.test(e.name),
      );
      if (hasApprovalItems && !hasApprovalActionCta) {
        nextStepIssue = '待审批视图存在待处理事项，但缺少清晰的核对/批准/处理操作按钮';
      }
    } else if (input.area === 'tasks' || input.area === 'ops') {
      const hasActionableViewControl = elements.some(
        (e) =>
          !e.ariaHidden &&
          (e.role === 'button' ||
            e.role === 'textbox' ||
            e.role === 'searchbox' ||
            e.role === 'tab'),
      );
      if (!hasActionableViewControl) {
        nextStepIssue = '当前业务视图缺少可操作的筛选、搜索或推进按钮';
      }
    }

    if (nextStepIssue !== null) {
      pushFinding({
        id: 'UX-QA-NEXTSTEP-01',
        criterion: '下一步行动引导完整性（核心视图应提供清晰可执行的主操作入口）',
        severity: 'P1',
        summary: `${nextStepIssue}。`,
        userAction: `静态巡检 ${input.pageLabel} 可交互控件与下一步操作入口`,
        expectedBehavior: `核心业务视图（${input.pageLabel}）应提供清晰可执行的主操作入口或下一步引导控件。`,
        actualBehavior: `${nextStepIssue}。`,
      });
    }
  }

  // Rule 5 — Overflow / clipping cues (bounding boxes from Playwright MCP snapshot + structured overflowEvidence + explicit clipping markers)
  {
    const viewportWidth =
      input.overflowEvidence?.viewportWidth ?? parseViewportWidth(input.viewport) ?? 1440;
    const overflowReasons: string[] = [];

    if (
      input.overflowEvidence?.documentScrollWidth !== undefined &&
      input.overflowEvidence.documentScrollWidth > viewportWidth + 2
    ) {
      overflowReasons.push(
        `页面文档横向溢出 (scrollWidth=${input.overflowEvidence.documentScrollWidth}px > viewportWidth=${viewportWidth}px)`,
      );
    }

    for (const clipped of input.overflowEvidence?.clippedControls ?? []) {
      overflowReasons.push(
        `控件被裁切「${clipped.label}」${clipped.reason ? `（${clipped.reason}）` : ''}`,
      );
    }

    for (const el of elements) {
      if (el.ariaHidden || el.box === undefined) {
        continue;
      }
      const { x, width, height } = el.box;
      if (width <= 1 || height <= 1) {
        continue;
      }
      const label = el.name.trim().length > 0 ? `${el.role} "${truncateSingleLine(el.name, 36)}"` : `${el.role}[${el.ref}]`;
      if (x + width > viewportWidth + 2) {
        overflowReasons.push(
          `元素 ${label} 超出视口右边界 (x=${x}, width=${width}, right=${Math.round(x + width)} > ${viewportWidth})`,
        );
      } else if (x < -2) {
        overflowReasons.push(`元素 ${label} 被视口左边界裁切 (x=${x}, width=${width})`);
      } else if (
        INTERACTIVE_ACCESSIBILITY_ROLES.has(el.role) &&
        el.name.trim().length > 0 &&
        (width < 8 || height < 8)
      ) {
        overflowReasons.push(
          `交互控件 ${label} 尺寸异常压缩/裁切 (width=${width}, height=${height})`,
        );
      }
    }

    if (
      /\[(?:clipped|overflow-x|horizontal-overflow)\]/i.test(input.snapshotText) ||
      /(?:overflow-x:\s*overflow|clipped=true|horizontalOverflow=true)/i.test(input.snapshotText)
    ) {
      overflowReasons.push('页面快照包含明确的横向溢出或控件裁切标记');
    }

    const uniqueOverflow = [...new Set(overflowReasons)];
    if (uniqueOverflow.length > 0) {
      pushFinding({
        id: 'UX-QA-OVERFLOW-01',
        criterion: '布局溢出与控件裁切检查（无横向溢出或可见交互控件被裁切）',
        severity: 'P2',
        summary: `在 ${input.viewport} 视口下检测到布局溢出或控件裁切风险：${uniqueOverflow.slice(0, 5).join('；')}。`,
        userAction: `静态巡检 ${input.pageLabel} 在 ${input.viewport} 视口下的布局与控件边界`,
        expectedBehavior: `在 ${input.viewport} 视口下，${input.pageLabel} 的页面内容与交互控件应完整渲染且无横向溢出或边界裁切。`,
        actualBehavior: `在 ${input.viewport} 视口下检测到布局溢出或控件裁切风险：${uniqueOverflow.slice(0, 5).join('；')}。`,
      });
    }
  }

  return findings;
}

/**
 * Goal-directed snapshot-driven QA driver speaking `AgentHarness` `ModelDecision` JSON.
 * Dynamically resolves browser tools from the discovered allowlist, inspects live accessibility
 * snapshots (with bounding boxes) returned by `@playwright/mcp`, exercises real click + typing
 * interactions via human-visible controls, derives `visitedPages` from observed `Page URL:`
 * headers, captures screenshots on every explored view, and evaluates all deterministic UX rules.
 */
function createSnapshotDrivenQaModelGateway(params: {
  readonly origin: string;
  readonly discoveredToolNames: readonly string[];
  readonly getRecordedCalls: () => readonly RecordedMcpCallEntry[];
  readonly getScreenshotPathForCall: (callId: string) => string | null;
  readonly getScreenshotSha256ForCall: (callId: string) => string | null;
  readonly getPlannedScreenshots: () => readonly SavedQaScreenshot[];
}): {
  readonly gateway: ModelGatewayPort;
  readonly getFindings: () => readonly AiBrowserQaFinding[];
  readonly getObservedPages: () => readonly ObservedVisitedPage[];
  readonly getVisitedPages: () => readonly string[];
} {
  const findTool = (remoteSuffix: string): string => {
    const found = params.discoveredToolNames.find((name) => name.endsWith(`.${remoteSuffix}`));
    if (found === undefined) {
      throw new Error(`Required allowlisted browser MCP tool missing: ${remoteSuffix}`);
    }
    return found;
  };

  const navigateTool = findTool('browser_navigate');
  const snapshotTool = findTool('browser_snapshot');
  const clickTool = findTool('browser_click');
  const typeTool = findTool('browser_type');
  const screenshotTool = findTool('browser_take_screenshot');

  const caps: ModelCapabilities = {
    providerId: 'qa-snapshot-driver',
    modelId: 'qa/snapshot-explorer-v1',
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    maxContextTokens: 128_000,
    maxOutputTokens: 2_048,
  };

  interface CapturedSnapshotEntry {
    readonly routeId: ObservedQaRouteId;
    readonly area: QaSnapshotArea;
    readonly pageLabel: string;
    readonly snapshotText: string;
    readonly snapshotCallId: string;
    screenshotCallId: string | null;
  }

  const findings: AiBrowserQaFinding[] = [];
  const observedPages: Array<{
    readonly routeId: ObservedQaRouteId;
    readonly url: string;
    readonly hashRoute: string;
    readonly title: string | null;
    readonly snapshotCallId: string;
    screenshotCallId: string | null;
    screenshotSha256: string | null;
    screenshotPath: string | null;
    readonly expectedRoute: string;
    readonly routeMatched: boolean;
    readonly contentVerified: boolean;
    readonly matchedLandmark: string | null;
  }> = [];
  const capturedSnapshots: CapturedSnapshotEntry[] = [];

  let stage = 0;
  let navRefTasks: string | null = null;
  let navRefApprovals: string | null = null;
  let typedInteraction: {
    readonly callId: string;
    readonly target: string;
    readonly element: string;
    readonly text: string;
    readonly hashRoute: string;
  } | null = null;
  let pendingTypeInfo: {
    readonly target: string;
    readonly element: string;
    readonly text: string;
    readonly hashRoute: string;
  } | null = null;

  const extractLastToolText = (req: ModelInvokeRequest): string => {
    const unwrapToolContent = (raw: string): string => {
      const trimmed = raw.trim();
      const tryParse = (candidate: string): string | null => {
        try {
          const parsed = JSON.parse(candidate) as Record<string, unknown>;
          if (typeof parsed['text'] === 'string') return parsed['text'];
          if (typeof parsed['output'] === 'string') return parsed['output'];
          if (parsed['output'] && typeof parsed['output'] === 'object') {
            const outObj = parsed['output'] as Record<string, unknown>;
            if (typeof outObj['text'] === 'string') return outObj['text'];
            if (typeof outObj['output'] === 'string') return outObj['output'];
          }
          if (typeof parsed['content'] === 'string') return parsed['content'];
          if (parsed['result'] && typeof parsed['result'] === 'object') {
            const inner = parsed['result'] as Record<string, unknown>;
            if (typeof inner['text'] === 'string') return inner['text'];
            if (typeof inner['output'] === 'string') return inner['output'];
          }
          if (Array.isArray(parsed['content'])) {
            const parts = parsed['content']
              .filter(
                (item): item is { readonly text: string } =>
                  typeof item === 'object' &&
                  item !== null &&
                  typeof (item as Record<string, unknown>)['text'] === 'string',
              )
              .map((item) => item.text);
            if (parts.length > 0) return parts.join('\n');
          }
        } catch {
          return null;
        }
        return null;
      };
      if (trimmed.startsWith('{')) {
        const direct = tryParse(trimmed);
        if (direct !== null) return direct;
      }
      const jsonIdx = trimmed.indexOf('{');
      if (jsonIdx >= 0) {
        const embedded = tryParse(trimmed.slice(jsonIdx));
        if (embedded !== null) return embedded;
      }
      return raw;
    };

    for (let i = req.messages.length - 1; i >= 0; i -= 1) {
      const m = req.messages[i];
      if (m !== undefined && (m.role === 'tool' || m.content.includes('Tool Result'))) {
        return unwrapToolContent(m.content);
      }
    }
    return unwrapToolContent(req.messages.at(-1)?.content ?? '');
  };

  const recordObservedSnapshot = (input: {
    readonly routeId: ObservedQaRouteId;
    readonly area: QaSnapshotArea;
    readonly pageLabel: string;
    readonly expectedRoute: string;
    readonly snapshotText: string;
    readonly snapshotCallId: string;
  }): ParsedSnapshotPageInfo | null => {
    const pageInfo = parseSnapshotPageInfo(input.snapshotText);
    const observedHash = pageInfo?.hashRoute ?? '';
    const routeMatched =
      observedHash === input.expectedRoute ||
      (input.expectedRoute === '#/home' && observedHash === '/');
    const contentCheck = verifyObservedRouteMainContent(input.routeId, input.snapshotText);
    observedPages.push({
      routeId: input.routeId,
      url: pageInfo?.url ?? '',
      hashRoute: observedHash,
      title: pageInfo?.title ?? null,
      snapshotCallId: input.snapshotCallId,
      screenshotCallId: null,
      screenshotSha256: null,
      screenshotPath: null,
      expectedRoute: input.expectedRoute,
      routeMatched,
      contentVerified: contentCheck.verified,
      matchedLandmark: contentCheck.matchedLandmark,
    });
    capturedSnapshots.push({
      routeId: input.routeId,
      area: input.area,
      pageLabel: input.pageLabel,
      snapshotText: input.snapshotText,
      snapshotCallId: input.snapshotCallId,
      screenshotCallId: null,
    });
    return pageInfo;
  };

  const attachScreenshotCallIdToLatest = (shotCallId: string | null): void => {
    const plannedPath = shotCallId !== null ? params.getScreenshotPathForCall(shotCallId) : null;
    const plannedSha256 =
      shotCallId !== null ? params.getScreenshotSha256ForCall(shotCallId) : null;
    const latestObserved = observedPages.at(-1);
    if (latestObserved !== undefined) {
      latestObserved.screenshotCallId = shotCallId;
      latestObserved.screenshotSha256 = plannedSha256;
      latestObserved.screenshotPath = plannedPath !== null ? toPortablePath(plannedPath) : null;
    }
    const latestCaptured = capturedSnapshots.at(-1);
    if (latestCaptured !== undefined) {
      latestCaptured.screenshotCallId = shotCallId;
    }
  };

  const gateway: ModelGatewayPort = {
    describe: () => caps,
    listModels: () => [caps],
    async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
      const lastOutput = extractLastToolText(req);
      const records = params.getRecordedCalls();
      const lastRecord = records.at(-1);
      let decision: Record<string, unknown>;

      if (stage === 0) {
        stage = 1;
        decision = {
          type: 'call_tool',
          toolName: snapshotTool,
          args: { boxes: true },
        };
      } else if (stage === 1) {
        const homeSnapCallId = lastRecord?.callId ?? 'home-snapshot';
        const homePageInfo = recordObservedSnapshot({
          routeId: 'home',
          area: 'home',
          pageLabel: 'Workspace Home (#/home)',
          expectedRoute: '#/home',
          snapshotText: lastOutput,
          snapshotCallId: homeSnapCallId,
        });

        const elements = parseAccessibilitySnapshotElements(lastOutput);
        navRefTasks =
          elements.find((e) => e.role === 'link' && e.name.includes('我的任务'))?.ref ?? null;
        navRefApprovals =
          elements.find((e) => e.role === 'link' && e.name.includes('待我审批'))?.ref ?? null;

        const editableTextbox = elements.find(
          (e) =>
            (e.role === 'textbox' || e.role === 'searchbox') &&
            e.disabled !== true &&
            e.ariaHidden !== true,
        );
        if (editableTextbox !== undefined) {
          const sampleInputText = 'AI Browser QA 探索输入自检';
          const elementDesc = editableTextbox.name || 'Workspace composer textbox';
          pendingTypeInfo = {
            target: editableTextbox.ref,
            element: elementDesc,
            text: sampleInputText,
            hashRoute: homePageInfo?.hashRoute ?? '#/home',
          };
          stage = 2;
          decision = {
            type: 'call_tool',
            toolName: typeTool,
            args: {
              target: editableTextbox.ref,
              element: elementDesc,
              text: sampleInputText,
              submit: false,
            },
          };
        } else {
          stage = 3;
          decision = {
            type: 'call_tool',
            toolName: screenshotTool,
            args: {},
          };
        }
      } else if (stage === 2) {
        if (pendingTypeInfo !== null && lastRecord !== undefined) {
          typedInteraction = {
            callId: lastRecord.callId,
            ...pendingTypeInfo,
          };
          pendingTypeInfo = null;
        }
        stage = 3;
        decision = {
          type: 'call_tool',
          toolName: screenshotTool,
          args: {},
        };
      } else if (stage === 3) {
        attachScreenshotCallIdToLatest(
          lastRecord?.toolName === screenshotTool ? lastRecord.callId : null,
        );
        stage = 4;
        if (navRefTasks !== null) {
          decision = {
            type: 'call_tool',
            toolName: clickTool,
            args: { element: '我的任务 navigation link', target: navRefTasks },
          };
        } else {
          decision = {
            type: 'call_tool',
            toolName: navigateTool,
            args: { url: `${params.origin}/#/tasks` },
          };
        }
      } else if (stage === 4) {
        stage = 5;
        decision = {
          type: 'call_tool',
          toolName: snapshotTool,
          args: { boxes: true },
        };
      } else if (stage === 5) {
        const tasksSnapCallId = lastRecord?.callId ?? 'tasks-snapshot';
        const tasksPageInfo = recordObservedSnapshot({
          routeId: 'tasks',
          area: 'tasks',
          pageLabel: 'My Tasks (#/tasks)',
          expectedRoute: '#/tasks',
          snapshotText: lastOutput,
          snapshotCallId: tasksSnapCallId,
        });
        const tasksElements = parseAccessibilitySnapshotElements(lastOutput);
        navRefApprovals =
          tasksElements.find((e) => e.role === 'link' && e.name.includes('待我审批'))?.ref ??
          navRefApprovals;

        if (typedInteraction === null) {
          const searchInput = tasksElements.find(
            (e) =>
              (e.role === 'searchbox' || e.role === 'textbox') &&
              e.disabled !== true &&
              e.ariaHidden !== true,
          );
          if (searchInput !== undefined) {
            const sampleInputText = 'AI Browser QA 探索输入自检';
            const elementDesc = searchInput.name || 'My Tasks search input';
            pendingTypeInfo = {
              target: searchInput.ref,
              element: elementDesc,
              text: sampleInputText,
              hashRoute: tasksPageInfo?.hashRoute ?? '#/tasks',
            };
            stage = 6;
            decision = {
              type: 'call_tool',
              toolName: typeTool,
              args: {
                target: searchInput.ref,
                element: elementDesc,
                text: sampleInputText,
                submit: false,
              },
            };
          } else {
            stage = 7;
            decision = {
              type: 'call_tool',
              toolName: screenshotTool,
              args: {},
            };
          }
        } else {
          stage = 7;
          decision = {
            type: 'call_tool',
            toolName: screenshotTool,
            args: {},
          };
        }
      } else if (stage === 6) {
        if (pendingTypeInfo !== null && lastRecord !== undefined) {
          typedInteraction = {
            callId: lastRecord.callId,
            ...pendingTypeInfo,
          };
          pendingTypeInfo = null;
        }
        stage = 7;
        decision = {
          type: 'call_tool',
          toolName: screenshotTool,
          args: {},
        };
      } else if (stage === 7) {
        attachScreenshotCallIdToLatest(
          lastRecord?.toolName === screenshotTool ? lastRecord.callId : null,
        );
        stage = 8;
        if (navRefApprovals !== null) {
          decision = {
            type: 'call_tool',
            toolName: clickTool,
            args: { element: '待我审批 navigation link', target: navRefApprovals },
          };
        } else {
          decision = {
            type: 'call_tool',
            toolName: navigateTool,
            args: { url: `${params.origin}/#/approvals` },
          };
        }
      } else if (stage === 8) {
        stage = 9;
        decision = {
          type: 'call_tool',
          toolName: snapshotTool,
          args: { boxes: true },
        };
      } else if (stage === 9) {
        const approvalsSnapCallId = lastRecord?.callId ?? 'approvals-snapshot';
        recordObservedSnapshot({
          routeId: 'approvals',
          area: 'approvals',
          pageLabel: 'Approvals (#/approvals)',
          expectedRoute: '#/approvals',
          snapshotText: lastOutput,
          snapshotCallId: approvalsSnapCallId,
        });
        stage = 10;
        decision = {
          type: 'call_tool',
          toolName: screenshotTool,
          args: {},
        };
      } else if (stage === 10) {
        attachScreenshotCallIdToLatest(
          lastRecord?.toolName === screenshotTool ? lastRecord.callId : null,
        );
        stage = 11;
        decision = {
          type: 'call_tool',
          toolName: navigateTool,
          args: { url: `${params.origin}/#/ops/agents` },
        };
      } else if (stage === 11) {
        stage = 12;
        decision = {
          type: 'call_tool',
          toolName: snapshotTool,
          args: { boxes: true },
        };
      } else if (stage === 12) {
        const opsSnapCallId = lastRecord?.callId ?? 'ops-snapshot';
        recordObservedSnapshot({
          routeId: 'ops-agents',
          area: 'ops',
          pageLabel: 'Operations — Agent & Organization (#/ops/agents)',
          expectedRoute: '#/ops/agents',
          snapshotText: lastOutput,
          snapshotCallId: opsSnapCallId,
        });
        stage = 13;
        decision = {
          type: 'call_tool',
          toolName: screenshotTool,
          args: {},
        };
      } else {
        attachScreenshotCallIdToLatest(
          lastRecord?.toolName === screenshotTool ? lastRecord.callId : null,
        );

        // F-002: Fail closed BEFORE UX rule evaluation & completion if any required page failed
        // main-view verification or lacks a successful screenshot call with a verified PNG.
        assertAllObservedPagesVerifiedWithScreenshots({
          observedPages,
          recordedCalls: records,
          savedScreenshots: params.getPlannedScreenshots(),
          expectedScreenshotToolName: screenshotTool,
          expectedSnapshotToolName: snapshotTool,
        });

        const evaluatedFindings: AiBrowserQaFinding[] = [];
        for (const entry of capturedSnapshots) {
          const screenshotCallId = entry.screenshotCallId;
          const plannedPath =
            screenshotCallId !== null ? params.getScreenshotPathForCall(screenshotCallId) : null;
          if (screenshotCallId === null || plannedPath === null) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `Observed page "${entry.pageLabel}" is missing a verified captured PNG screenshot; refusing to skip deterministic UX rule evaluation.`,
              {
                routeId: entry.routeId,
                pageLabel: entry.pageLabel,
                snapshotCallId: entry.snapshotCallId,
                screenshotCallId,
              },
            );
          }
          evaluatedFindings.push(
            ...evaluateDeterministicSnapshotUxRules({
              area: entry.area,
              pageLabel: entry.pageLabel,
              viewport: '1440x900',
              snapshotText: entry.snapshotText,
              snapshotCallId: entry.snapshotCallId,
              screenshotCallId,
              screenshotSha256: params.getScreenshotSha256ForCall(screenshotCallId),
              screenshotPath: plannedPath,
            }),
          );
        }
        findings.splice(0, findings.length, ...evaluatedFindings);

        const visitedPages = observedPages
          .filter((page) => page.routeMatched && page.contentVerified && page.hashRoute.length > 0)
          .map((page) => page.hashRoute);

        const screenshotsByRoute: Record<string, string | null> = {};
        for (const page of observedPages) {
          if (page.hashRoute.length > 0) {
            screenshotsByRoute[page.hashRoute] = page.screenshotCallId;
          }
        }

        const summaryPayload = {
          goal: 'Explore OPC OS Workspace, Tasks, Approvals, and Operations as first-time Founder',
          visitedPages,
          observedPages: observedPages.map((p) => ({ ...p })),
          typedInteraction,
          recordedToolCallsCount: records.length,
          screenshots: screenshotsByRoute,
          findings,
        };

        decision = {
          type: 'complete',
          summary: `Completed real MCP browser UX exploration across ${visitedPages.length} verified OPC OS areas (${records.length} tool calls, ${findings.length} evidence-backed UX findings).`,
          outputText: JSON.stringify(summaryPayload, null, 2),
        };
      }

      const jsonText = JSON.stringify(decision);
      yield { type: 'chunk', delta: jsonText, index: 0 };
      yield {
        type: 'done',
        finishReason: 'stop',
        fullText: jsonText,
        usage: {
          inputTokens: 200,
          outputTokens: 80,
          costMicroUsd: nonNegativeMicroUsd(0n),
        },
        usageReported: true,
      };
    },
  };

  return {
    gateway,
    getFindings: () => [...findings],
    getObservedPages: () => observedPages.map((p) => ({ ...p })),
    getVisitedPages: () =>
      observedPages
        .filter((page) => page.routeMatched && page.contentVerified && page.hashRoute.length > 0)
        .map((page) => page.hashRoute),
  };
}

export const DEFAULT_SINGLE_GOAL_MAX_BUDGET_MICRO_USD = 500_000n;
export const DEFAULT_MULTI_GOAL_MAX_BUDGET_MICRO_USD = 2_000_000n;

export interface AiBrowserQaSessionAccounting {
  readonly settledSpendMicroUsd: string;
  readonly billingUnresolved: boolean;
  readonly spendCapExceeded: boolean;
}

/**
 * Wraps any error thrown during a metered QA session lifecycle (execution, flushing, verification,
 * report writes, or teardown) into a typed `OpcError` carrying live accounting metadata
 * (`settledSpendMicroUsd`, `billingUnresolved`, `spendCapExceeded`, `originalErrorMessage`)
 * while preserving the original error as `cause`.
 */
export function wrapAiBrowserQaSessionError(
  err: unknown,
  accounting: AiBrowserQaSessionAccounting,
): OpcError {
  const originalErrorMessage = err instanceof Error ? err.message : String(err);
  const baseDetails = err instanceof OpcError && err.details !== undefined ? err.details : {};
  const mergedDetails: Record<string, unknown> = {
    ...baseDetails,
    settledSpendMicroUsd: accounting.settledSpendMicroUsd,
    billingUnresolved: accounting.billingUnresolved,
    spendCapExceeded: accounting.spendCapExceeded,
    originalErrorMessage,
  };
  const code =
    err instanceof OpcError
      ? err.code
      : accounting.billingUnresolved || accounting.spendCapExceeded
        ? 'BUDGET_EXCEEDED'
        : 'UNKNOWN_EXTERNAL_EFFECT';
  const wrapped = new OpcError(code, originalErrorMessage, mergedDetails);
  wrapped.cause = err;
  return wrapped;
}

/**
 * Extracts typed session accounting metadata (`settledSpendMicroUsd`, `billingUnresolved`,
 * `spendCapExceeded`) attached to a thrown `runAiBrowserQaSession` error.
 */
export function extractAiBrowserQaSessionAccounting(
  err: unknown,
): AiBrowserQaSessionAccounting | null {
  if (!(err instanceof OpcError) || err.details === undefined) {
    return null;
  }
  const rawSpend = err.details['settledSpendMicroUsd'];
  const rawBillingUnresolved = err.details['billingUnresolved'];
  const rawSpendCapExceeded = err.details['spendCapExceeded'];
  if (
    typeof rawSpend !== 'string' &&
    typeof rawBillingUnresolved !== 'boolean' &&
    typeof rawSpendCapExceeded !== 'boolean'
  ) {
    return null;
  }
  let settledSpendMicroUsd = '0';
  if (typeof rawSpend === 'string' && /^\d+$/.test(rawSpend.trim())) {
    settledSpendMicroUsd = rawSpend.trim();
  }
  return {
    settledSpendMicroUsd,
    billingUnresolved: rawBillingUnresolved === true,
    spendCapExceeded: rawSpendCapExceeded === true,
  };
}

export interface PostHarnessMeteringGuardInput {
  readonly outputDir: string;
  readonly mode: 'deterministic-snapshot' | 'live-multimodal';
  readonly modelId: string;
  readonly goalId?: AiQaGoalId;
  readonly harnessStatus: string;
  readonly effectiveMaxBudgetMicroUsd: bigint;
  readonly meteredLiveGateway: Pick<
    MeteredLiveQaModelGateway,
    | 'spendCapExceeded'
    | 'billingUnresolved'
    | 'settledSpendMicroUsd'
    | 'reservedInFlightMicroUsd'
    | 'getSpendCapExceededReason'
  > | null;
  readonly flushCapturedScreenshots: () => Promise<readonly SavedQaScreenshot[]>;
  readonly recordedCalls: readonly RecordedMcpCallEntry[];
}

/**
 * Post-harness metering fail-closed guard (F-012 / F-003 / F-009):
 * When the live metered gateway ended with `spendCapExceeded` or `billingUnresolved`, flushes
 * captured PNG screenshots and writes `ai-browser-qa-partial-trace.json` BEFORE throwing so
 * partial screenshots, recorded tool calls, settled spend, and halt reason are never lost.
 */
export async function enforcePostHarnessMeteringOrPersistPartialEvidence(
  input: PostHarnessMeteringGuardInput,
): Promise<void> {
  const gw = input.meteredLiveGateway;
  if (gw === null || (!gw.spendCapExceeded && !gw.billingUnresolved)) {
    return;
  }

  const haltReason = gw.billingUnresolved
    ? `Live AI Browser QA run ended with unresolved provider billing (retained hold: ${gw.reservedInFlightMicroUsd.toString()} micro-USD). Failing run closed.`
    : gw.getSpendCapExceededReason() ??
      `Live AI Browser QA run exceeded spend cap (settled: ${gw.settledSpendMicroUsd.toString()} micro-USD, max: ${input.effectiveMaxBudgetMicroUsd.toString()} micro-USD). Failing run closed.`;

  await mkdir(input.outputDir, { recursive: true }).catch(() => undefined);
  const partialScreenshots = await input.flushCapturedScreenshots().catch(() => []);
  await writeFile(
    join(input.outputDir, 'ai-browser-qa-partial-trace.json'),
    JSON.stringify(
      sanitizeReportValue({
        mode: input.mode,
        modelId: input.modelId,
        ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
        harnessStatus: input.harnessStatus,
        haltReason,
        spendMicroUsd: gw.settledSpendMicroUsd.toString(),
        reservedInFlightMicroUsd: gw.reservedInFlightMicroUsd.toString(),
        billingUnresolved: gw.billingUnresolved,
        spendCapExceeded: gw.spendCapExceeded,
        savedScreenshots: partialScreenshots.map((shot) => ({
          ...shot,
          path: toPortableReportPath(input.outputDir, shot.path),
        })),
        toolCalls: input.recordedCalls,
      }),
      null,
      2,
    ),
    'utf8',
  ).catch(() => undefined);

  throw new OpcError('BUDGET_EXCEEDED', haltReason, {
    settledSpendMicroUsd: gw.settledSpendMicroUsd.toString(),
    maxSpendMicroUsd: input.effectiveMaxBudgetMicroUsd.toString(),
    reservedInFlightMicroUsd: gw.reservedInFlightMicroUsd.toString(),
    billingUnresolved: gw.billingUnresolved,
    spendCapExceeded: gw.spendCapExceeded,
  });
}

export interface RunAiBrowserQaOptions {
  readonly outputDir: string;
  readonly liveVision?: boolean;
  readonly maxBudgetMicroUsd?: bigint;
  readonly existingApp?: IsolatedOpcBrowserApp;
  readonly liveModelBaseUrl?: string;
  readonly liveModelId?: string;
  readonly goalId?: AiQaGoalId;
  readonly maxIterations?: number;
  readonly requireBracketedScreenshots?: boolean;
  readonly enablePostClaimWorkerTicker?: boolean;
}

const SECTION_VII_UX_DIMENSIONS = [
  '1. 初次认知与信息架构清晰度（无需看文档即可明白当前页面职责与核心入口）',
  '2. 任务闭环连贯性与下一步行动引导（交办->推进->澄清/审批->交付->复盘无断层）',
  '3. 业务语言友好度（用户工作台禁止裸露 UUID、堆栈、内部枚举或后端术语）',
  '4. 中英文一致性与工作台/运维空间双空间体验统一',
  '5. 状态反馈准确性与实时同步清晰度（无矛盾状态词、无假完成或过期数字）',
  '6. 审批与高风险操作条款可读性与安全护栏（关键收件人/金额/影响一目了然）',
  '7. 失败、空态与异常场景的可恢复性（说清原因并提供明确下一步恢复动作）',
  '8. 视觉层级、留白、对比度与对齐质量',
  '9. 交互控件可达性、防溢出与防裁切（按钮/表格/抽屉不重叠、不被裁切）',
  '10. 信息密度与认知负荷平衡（重点突出、无冗余噪音干扰决策）',
] as const;

function buildLiveAutonomousTaskContract(params: {
  readonly serializedToolDescriptors: string;
  readonly goalDef: AiQaGoalDefinition | undefined;
  readonly maxIterations: number;
}): string {
  const routesMentalMap = formatAll16RoutesMentalMapForPrompt();
  const dimensionsList = SECTION_VII_UX_DIMENSIONS.join('；');
  const goalScopeNote =
    params.goalDef !== undefined
      ? ` 当前目标 [${params.goalDef.id}] 优先相关页面参考：${params.goalDef.targetRoutes.join(', ')}（请根据页面实际状态自主导航与操作，不要机械硬编码固定脚本）。`
      : ' 请根据用户目标自主选择最相关的页面进行真实端到端探索。';

  return (
    'CRITICAL EXECUTION PROTOCOL: All 11 mcp.qa_browser.* tools listed below ARE live and wired directly into this AgentHarness loop. Whenever you return JSON {"type":"call_tool","toolName":"mcp.qa_browser.<name>","args":{...}}, the host executes that exact Playwright browser tool and returns the live DOM snapshot / PNG screenshot on the next turn. NEVER claim browser tools are unavailable — ALWAYS begin turn 1 by calling mcp.qa_browser.browser_snapshot! And on EVERY required page you visit (especially the final destination page before emitting {"type":"complete",...}), you MUST call mcp.qa_browser.browser_take_screenshot with {} after browser_snapshot so that every visited page has verified screenshot evidence.\n' +
    `Available browser MCP tools (invoke via {"type":"call_tool","toolName":string,"args":object} matching each tool's inputSchema): ${params.serializedToolDescriptors}.` +
    ' You MUST capture at least 1 PNG screenshot via mcp.qa_browser.browser_take_screenshot before completing. Always call browser_take_screenshot with {} or {"type":"png"} (NEVER pass filename — host file writes are blocked by sandbox policy and images are captured in-band automatically).' +
    ` You have at most ${params.maxIterations} total tool iterations; budget turns efficiently (typically 1 browser_snapshot + 1 browser_take_screenshot per key page state) and emit {"type":"complete",...} well before running out of iterations once the goal and required pages are verified.` +
    ' Autonomous Exploration Rules: (1) Operate strictly as a real user via the 11 allowlisted Playwright MCP tools; inspect DOM/text/refs with browser_snapshot, interact via browser_click/browser_type/browser_fill_form/browser_select_option, scroll long views with browser_press_key ("PageDown"/"PageUp"), wait for async updates with browser_wait_for, and capture browser_take_screenshot on every key state or defect you evaluate.' +
    ' (2) Observe results dynamically after each action and replan if blocked or if a control is below the fold. Avoid calling the identical tool+args 3 times in a row or alternating snapshot/screenshot without an intervening action. If the Observation Ledger ever marks a key screenshot as AMBIGUOUS (e.g., due to a brief background refresh), call browser_snapshot followed by browser_take_screenshot once more on that settled page before emitting {"type":"complete",...}.' +
    goalScopeNote +
    `\n16-Route Console Mental Map (select ONLY routes relevant to the goal):\n${routesMentalMap}` +
    `\nEvaluate human-centered UX across all 10 Section VII dimensions: ${dimensionsList}.` +
    `\nTo finish, emit an outer AgentHarness complete decision with BOTH required string fields "summary" and "outputText": {"type":"complete","summary":"<short 1-sentence outcome summary>","outputText":"<JSON-encoded string>"}.` +
    '\nThe JSON inside "outputText" MUST have shape {"goalCompleted":boolean,"goalSummary":string,"stepsTaken":[string,...],"blockers":[string,...],"findings":[{"id":string,"page":string,"viewport":string,"criterion":string,"severity":"P0"|"P1"|"P2"|"P3","summary":string,"userAction":string,"expectedBehavior":string,"actualBehavior":string,"evidenceCallIds":[string,...],"snapshotCallId":string,"screenshotCallId":string,"screenshotSha256":string}]}.' +
    ' Omit screenshotPath (the runner resolves the exact saved PNG path automatically from screenshotCallId). Every evidenceCallIds entry must reference an actual executed MCP callId from the same page episode at or before the cited capture, and EVERY finding MUST include all 9 required audit fields (page, viewport, userAction, evidenceCallIds, snapshotCallId, screenshotCallId, screenshotSha256, expectedBehavior, actualBehavior) copying page, viewport, snapshotCallId, screenshotCallId, and screenshotSha256 EXACTLY from an entry in the Verified Screenshot Observation Ledger. Every finding is independently audited against on-disk PNG SHA-256, capture binding, recorded episode MCP actions, and bound snapshot text; unsupported or contradicted claims are rejected or held for human review.'
  );
}

function wrapModelGatewayWithFirstDispatchHook(
  delegate: ModelGatewayPort,
  onFirstDispatch: () => void,
): ModelGatewayPort {
  let dispatched = false;
  return {
    describe: () => delegate.describe(),
    ...(delegate.listModels !== undefined ? { listModels: () => delegate.listModels!() } : {}),
    async *invokeStream(req: ModelInvokeRequest, signal?: AbortSignal): AsyncIterable<ModelStreamEvent> {
      if (!dispatched) {
        dispatched = true;
        onFirstDispatch();
      }
      for await (const ev of delegate.invokeStream(req, signal)) {
        yield ev;
      }
    },
  };
}

/**
 * Executes a full, real, kernel-backed AI Browser QA session using:
 * `ExternalMcpManager` -> pinned local `@playwright/mcp` (headless Chromium + fail-closed loopback proxy)
 * -> `mcpGateway.forCompany(companyId)` -> `RecordingMcpGateway` -> `AgentHarness.executeStep(...)`
 * via `createKernelRuntimePort({ bus, defaultReconcilerPrincipalId })`.
 */
export async function runAiBrowserQaSession(
  options: RunAiBrowserQaOptions,
): Promise<AiBrowserQaRunResult> {
  // F-004: Fail closed on missing/blank live credentials BEFORE launching any isolated app/fixture.
  const liveConfig = resolveLiveQaConfig(options);
  const goalDef: AiQaGoalDefinition | undefined =
    options.goalId !== undefined ? AI_QA_GOALS[options.goalId] : undefined;

  const screenshotsDir = join(options.outputDir, 'ai-qa-screenshots');
  await mkdir(screenshotsDir, { recursive: true });

  const capturedByCallId = new Map<string, ExternalMcpImageCapture[]>();
  const rawLiveScreenshots: LiveVisionImageAttachment[] = [];
  let plannedScreenshotSeq = 0;
  const plannedCaptures: Array<{
    readonly callId: string;
    readonly outPath: string;
    readonly capture: ExternalMcpImageCapture;
    readonly sha256: string;
  }> = [];
  const plannedScreenshotPathByCallId = new Map<string, string>();
  const plannedScreenshotSha256ByCallId = new Map<string, string>();

  const handleImageCapture = (capture: ExternalMcpImageCapture): void => {
    const existing = capturedByCallId.get(capture.callId) ?? [];
    existing.push(capture);
    capturedByCallId.set(capture.callId, existing);
    plannedScreenshotSeq += 1;
    const ext =
      capture.mimeType === 'image/png'
        ? 'png'
        : capture.mimeType === 'image/jpeg'
          ? 'jpg'
          : 'webp';
    const safeCallToken = capture.callId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 20);
    const outPath = toPortablePath(
      join(
        screenshotsDir,
        `qa-shot-${String(plannedScreenshotSeq).padStart(2, '0')}-${safeCallToken}.${ext}`,
      ),
    );
    const sha256 = computePngSha256Hex(capture.bytes);
    plannedCaptures.push({ callId: capture.callId, outPath, capture, sha256 });
    const existingPlanned = plannedScreenshotPathByCallId.get(capture.callId);
    if (
      existingPlanned === undefined ||
      (capture.mimeType === 'image/png' && !existingPlanned.toLowerCase().endsWith('.png'))
    ) {
      plannedScreenshotPathByCallId.set(capture.callId, outPath);
      plannedScreenshotSha256ByCallId.set(capture.callId, sha256);
    }
    rawLiveScreenshots.push({
      callId: capture.callId,
      mimeType: capture.mimeType,
      bytes: capture.bytes,
      sha256,
    });
  };

  const qaServerId = 'qa_browser';
  const preSetup = goalDef?.prepareBeforeApp !== undefined ? await goalDef.prepareBeforeApp() : undefined;

  const ownsApp = options.existingApp === undefined;
  let app: IsolatedOpcBrowserApp;
  try {
    app =
      options.existingApp ??
      (await startIsolatedOpcBrowserApp({
        onToolImageCapture: handleImageCapture,
        qaMcpIsolationPolicy: buildQaMcpIsolationPolicy({
          qaServerId,
          ...(preSetup?.allowedHttpOrigins !== undefined
            ? { allowedHttpOrigins: preSetup.allowedHttpOrigins }
            : {}),
        }),
        externalMcpFetchFn: createScopedExternalMcpFetchFn(
          preSetup?.allowedExternalMcpUrls ?? preSetup?.allowedExternalMcpUrl ?? null,
        ),
      }));
  } catch (err) {
    await preSetup?.cleanup?.().catch(() => undefined);
    throw err;
  }

  const profileDir = join(
    app.externalMcpManager.getBrowserProfilesBaseDir(),
    app.companyId,
    `pw-mcp-profile-${randomUUID().slice(0, 8)}`,
  );
  const mcpOutDir = join(app.tempDir, `pw-mcp-output-${randomUUID().slice(0, 8)}`);

  let postClaimTicker: PostClaimWorkerTickerHandle | null = null;
  let goalSetupCleanup: (() => Promise<void>) | undefined;
  let meteredLiveGateway: MeteredLiveQaModelGateway | null = null;
  let runResult: AiBrowserQaRunResult | undefined;
  let primaryError: unknown = undefined;
  let hasPrimaryError = false;

  const readSessionAccounting = (): AiBrowserQaSessionAccounting => ({
    settledSpendMicroUsd:
      meteredLiveGateway !== null ? meteredLiveGateway.settledSpendMicroUsd.toString() : '0',
    billingUnresolved: meteredLiveGateway !== null ? meteredLiveGateway.billingUnresolved : false,
    spendCapExceeded: meteredLiveGateway !== null ? meteredLiveGateway.spendCapExceeded : false,
  });

  try {
    await mkdir(profileDir, { recursive: true });
    await mkdir(mcpOutDir, { recursive: true });

    let goalSetupState: Readonly<Record<string, unknown>> = preSetup?.preState ?? {};
    let goalPromptAddendum = '';
    if (goalDef !== undefined) {
      const setupRes = await goalDef.setup(app, preSetup?.preState);
      goalSetupState = setupRes.state;
      goalPromptAddendum = setupRes.promptAddendum ?? '';
      goalSetupCleanup = setupRes.cleanup;
    } else {
      // Default exploration fixture data when running without a specific goalId
      await app.seedWaitingUserClarificationTask({
        title: 'AI 探索任务：季度渠道预算分析',
      });
      await app.seedPendingApprovalAction({
        taskTitle: 'AI 探索审批：对外合作邮件确认',
      });
    }

    const mcpConfig = buildHermeticPlaywrightMcpConfig({
      serverId: qaServerId,
      companyId: app.companyId,
      fixtureOrigin: app.origin,
      proxyUrl: app.proxy.proxyUrl,
      profileDir,
      outputDir: mcpOutDir,
      viewportWidth: 1440,
      viewportHeight: 900,
    });

    await app.externalMcpManager.connectServer(mcpConfig, app.companyId, { persist: false });
    const companyGateway = app.mcpGateway.forCompany(app.companyId);

    // Pre-driver authenticated Console session bootstrap (strictly OUTSIDE RecordingMcpGateway & AI driver!)
    const navToolName = `mcp.${qaServerId}.browser_navigate`;
    const evalToolName = `mcp.${qaServerId}.browser_evaluate`;
    const snapToolName = `mcp.${qaServerId}.browser_snapshot`;
    const shotToolName = `mcp.${qaServerId}.browser_take_screenshot`;

    const authRole = goalDef?.authRole ?? 'founder';
    const sessionToken = authRole === 'approver' ? app.approverToken : app.founderToken;
    const expectedPrincipalId =
      authRole === 'approver' ? app.approverPrincipalId : app.founderPrincipalId;

    await companyGateway.callTool({
      callId: `bootstrap-health-${randomUUID()}`,
      toolName: navToolName,
      arguments: { url: `${app.origin}/api/health` },
    });
    await companyGateway.callTool({
      callId: `bootstrap-token-${randomUUID()}`,
      toolName: evalToolName,
      arguments: {
        function: `() => { window.sessionStorage.setItem('opc_founder_token', ${JSON.stringify(sessionToken)}); return 'ok'; }`,
      },
    });
    await companyGateway.callTool({
      callId: `bootstrap-home-${randomUUID()}`,
      toolName: navToolName,
      arguments: { url: `${app.origin}/#/home` },
    });

    // Confirm authenticated GET /api/session matches fixture companyId + expected principalId
    const sessionCheck = await companyGateway.callTool({
      callId: `bootstrap-session-check-${randomUUID()}`,
      toolName: evalToolName,
      arguments: {
        function: `async () => {
          const tok = window.sessionStorage.getItem('opc_founder_token');
          const res = await fetch('/api/session', { headers: { Authorization: 'Bearer ' + tok } });
          const data = await res.json();
          return JSON.stringify({ status: res.status, companyId: data.companyId, principalId: data.principalId });
        }`,
      },
    });
    const sessionCheckText = String(sessionCheck.output['text'] ?? '');
    if (!sessionCheckText.includes(app.companyId) || !sessionCheckText.includes(expectedPrincipalId)) {
      throw new Error(`Pre-driver MCP session verification failed: ${sessionCheckText}`);
    }

    // Verify protected Workspace rendered the fixture tenant before handing off to AI driver
    let tenantRendered = false;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const snap = await companyGateway.callTool({
        callId: `bootstrap-wait-tenant-${attempt}`,
        toolName: snapToolName,
        arguments: {},
      });
      if (String(snap.output['text'] ?? '').includes(app.companyName)) {
        tenantRendered = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!tenantRendered) {
      throw new Error(`Authenticated tenant "${app.companyName}" did not render in MCP browser`);
    }

    // Wrap companyGateway in strict allowlist RecordingMcpGateway (with automatic bracketed probes)
    const recordingGateway = new RecordingMcpGateway({
      delegate: companyGateway,
      qaServerId,
      fixtureOrigin: app.origin,
      getCapturedImagesForCall: (callId) => capturedByCallId.get(callId) ?? [],
    });
    const discoveredTools = await recordingGateway.listTools();
    const discoveredToolNames = discoveredTools.map((t) => t.name);

    const savedScreenshotPathsByCallId = new Map<string, string>();
    const savedScreenshotSha256ByCallId = new Map<string, string>();
    const flushCapturedScreenshots = async (): Promise<SavedQaScreenshot[]> => {
      const saved: SavedQaScreenshot[] = [];
      for (const entry of plannedCaptures) {
        const { callId, outPath, capture: cap, sha256: captureSha256 } = entry;
        await writeFile(outPath, cap.bytes);
        const diskBytes = await readFile(outPath);
        if (cap.mimeType === 'image/png') {
          if (diskBytes.byteLength < PNG_MAGIC.byteLength || !diskBytes.subarray(0, 8).equals(PNG_MAGIC)) {
            throw new Error(`Captured screenshot failed PNG magic header verification: ${outPath}`);
          }
        }
        const diskSha256 = computePngSha256Hex(diskBytes);
        if (diskSha256 !== captureSha256) {
          throw new Error(
            `Captured screenshot failed write-time SHA-256 integrity check (${outPath}): expected ${captureSha256}, got ${diskSha256}`,
          );
        }
        const existingSaved = savedScreenshotPathsByCallId.get(callId);
        if (
          existingSaved === undefined ||
          (cap.mimeType === 'image/png' && !existingSaved.toLowerCase().endsWith('.png'))
        ) {
          savedScreenshotPathsByCallId.set(callId, outPath);
          savedScreenshotSha256ByCallId.set(callId, diskSha256);
        }
        saved.push({
          callId,
          path: outPath,
          byteLength: cap.byteLength,
          mimeType: cap.mimeType,
          sha256: diskSha256,
        });
      }
      return saved;
    };

    const baseGoalPrompt =
      goalDef?.userGoalPrompt ??
      '作为第一次使用 OPC OS 的负责人，请浏览工作台首页、查看我的任务与待审批队列、巡检 AI 运维空间的 Agent 组织管理，并结合真实页面快照与截图记录人机交互问题。';
    const goalPrompt =
      goalPromptAddendum.length > 0 ? `${baseGoalPrompt}\n${goalPromptAddendum}` : baseGoalPrompt;

    // Open a dedicated QA Explorer budget envelope so live QA LLM usage settlement never
    // freezes or contends with the Founder's product operatingEnvelopeId!
    const qaExplorerEnvRes = await openEnvelope(app.bus, {
      companyId: app.companyId,
      actorPrincipalId: app.founderPrincipalId,
      idempotencyKey: `qa-explorer-env:${randomUUID()}`,
      accountId: app.budgetAccountId,
      orgId: orgId(app.rootOrgId),
      ownerPrincipalId: app.founderPrincipalId,
      label: 'QA Explorer Metered Envelope',
      capMicroUsd: nonNegativeMicroUsd(50_000_000n),
    });
    const qaExplorerEnvelopeId = qaExplorerEnvRes.result.envelopeId;

    // Seed one claimable model-backed (T1) QA exploration task & step (zero background polling race)
    const qaTask = await createTask(app.bus, {
      companyId: app.companyId,
      actorPrincipalId: app.founderPrincipalId,
      idempotencyKey: `qa-explore-task:${randomUUID()}`,
      title: goalDef !== undefined ? `AI Browser QA Goal ${goalDef.id}: ${goalDef.title}` : 'AI Browser QA Exploration Run',
      goal: goalPrompt,
      acceptanceCriteria: [
        'Use only real Playwright MCP tool calls',
        'Verify captured PNG screenshots',
        'Report only directly observed UX findings',
      ],
      envelopeId: qaExplorerEnvelopeId,
      steps: [
        {
          stepKey: 'qa_explore_console',
          title: 'Explore OPC OS Console via Playwright MCP',
          executionTier: 'T1',
        },
      ],
    });
    await transitionTask(app.bus, {
      companyId: app.companyId,
      actorPrincipalId: app.founderPrincipalId,
      idempotencyKey: `qa-explore-ready:${randomUUID()}`,
      taskId: qaTask.result.taskId,
      expectedVersion: qaTask.result.version,
      targetStatus: 'READY',
    });
    const qaStepId = qaTask.result.steps[0]!.stepId;

    let mode: 'deterministic-snapshot' | 'live-multimodal' = 'deterministic-snapshot';
    let modelGateway: ModelGatewayPort;
    let modelId: string;
    let getDriverFindings: () => readonly AiBrowserQaFinding[] = () => [];
    let getDriverObservedPages: () => readonly ObservedVisitedPage[] = () => [];
    let getDriverVisitedPages: () => readonly string[] = () => [];
    let prepareModelRequest:
      | ReturnType<typeof createLiveVisionPrepareModelRequest>
      | undefined;

    const envBudgetRaw = process.env['OPC_AI_QA_MAX_BUDGET_MICRO_USD']?.trim();
    const effectiveMaxBudgetMicroUsd = nonNegativeMicroUsd(
      options.maxBudgetMicroUsd ??
        (envBudgetRaw !== undefined && envBudgetRaw.length > 0
          ? BigInt(envBudgetRaw)
          : DEFAULT_SINGLE_GOAL_MAX_BUDGET_MICRO_USD),
    );
    const effectiveRequireBracketed = options.requireBracketedScreenshots ?? true;

    const getPlannedSavedScreenshots = (): readonly SavedQaScreenshot[] =>
      plannedCaptures.map((entry) => ({
        callId: entry.callId,
        path: entry.outPath,
        byteLength: entry.capture.byteLength,
        mimeType: entry.capture.mimeType,
        sha256: entry.sha256,
      }));

    if (liveConfig.enabled) {
      mode = 'live-multimodal';
      modelId = liveConfig.modelId!;
      const pricingByModel = buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS);
      const rawHttp = new HttpModelGateway({
        baseUrl: liveConfig.baseUrl!,
        apiKey: liveConfig.apiKey!,
        providerId: 'magpie',
        defaultModel: modelId,
        pricingByModel,
        models: MAGPIE_CODEX_MODELS,
      });
      meteredLiveGateway = new MeteredLiveQaModelGateway({
        delegate: rawHttp,
        bus: app.bus,
        companyId: app.companyId,
        envelopeId: qaExplorerEnvelopeId,
        providerAccount: app.providerAccountId,
        settlerPrincipalId: app.reconcilerPrincipalId,
        taskId: qaTask.result.taskId,
        stepId: qaStepId,
        maxSpendMicroUsd: effectiveMaxBudgetMicroUsd,
        pricingByModel,
        tokensPerImage: MAX_IMAGE_INPUT_TOKENS_PER_IMAGE,
      });
      modelGateway = meteredLiveGateway;

      const buildLiveTurnCorrelation = (): CorrelateLiveObservationsResult =>
        correlateLiveObservedPagesAndScreenshots({
          recordedCalls: recordingGateway.getRecords(),
          savedScreenshots: getPlannedSavedScreenshots(),
          defaultViewport: '1440x900',
          expectedSnapshotToolName: snapToolName,
          expectedScreenshotToolName: shotToolName,
          requireBracketedScreenshots: effectiveRequireBracketed,
        });

      prepareModelRequest = createLiveVisionPrepareModelRequest({
        getPendingScreenshots: () => {
          const liveCorr = buildLiveTurnCorrelation();
          return rawLiveScreenshots.map((item) => {
            const bound = liveCorr.boundScreenshotsByCallId.get(item.callId);
            return bound !== undefined
              ? {
                  ...item,
                  pageKey: bound.pageKey,
                  hashRoute: bound.hashRoute,
                  viewport: bound.viewport,
                  ...(bound.sha256 !== undefined ? { sha256: bound.sha256 } : {}),
                }
              : item;
          });
        },
        getObservationLedger: () => formatObservationLedgerForPrompt(buildLiveTurnCorrelation()),
        providerOverheadInputTokens: resolveProviderInjectedInputTokenBound('magpie'),
      });
    } else {
      const snapshotDriver = createSnapshotDrivenQaModelGateway({
        origin: app.origin,
        discoveredToolNames,
        getRecordedCalls: () => recordingGateway.getRecords(),
        getScreenshotPathForCall: (callId) =>
          savedScreenshotPathsByCallId.get(callId) ??
          plannedScreenshotPathByCallId.get(callId) ??
          null,
        getScreenshotSha256ForCall: (callId) =>
          savedScreenshotSha256ByCallId.get(callId) ??
          plannedScreenshotSha256ByCallId.get(callId) ??
          null,
        getPlannedScreenshots: getPlannedSavedScreenshots,
      });
      modelGateway = snapshotDriver.gateway;
      modelId = snapshotDriver.gateway.describe().modelId;
      getDriverFindings = snapshotDriver.getFindings;
      getDriverObservedPages = snapshotDriver.getObservedPages;
      getDriverVisitedPages = snapshotDriver.getVisitedPages;
    }

    const shouldEnableTicker =
      options.enablePostClaimWorkerTicker ?? (goalDef?.needsPostClaimWorkerTicker === true);
    if (shouldEnableTicker) {
      postClaimTicker = createPostClaimWorkerTicker(app, qaStepId);
      modelGateway = wrapModelGatewayWithFirstDispatchHook(modelGateway, () => {
        postClaimTicker?.onFirstModelDispatch();
      });
    }

    const kernelPort = createKernelRuntimePort({
      bus: app.bus,
      defaultReconcilerPrincipalId: app.reconcilerPrincipalId,
    });

    const harness = new AgentHarness({
      kernel: kernelPort,
      modelGateway,
      mcpGateway: recordingGateway,
      artifactStore: app.artifactStore,
      ...(prepareModelRequest !== undefined ? { prepareModelRequest } : {}),
    });

    const profileCandidates: readonly ExecutionProfileCandidate[] = [
      {
        profileId: 'qa-browser-profile',
        supportedTiers: ['T1', 'T2'],
        modelId,
        dataRegions: ['us-east-1'],
        maxSensitivity: 'internal',
        qualityScore: 90,
        expectedLatencyMs: 1_000,
        expectedModelCostMicroUsd: nonNegativeMicroUsd(
          effectiveMaxBudgetMicroUsd < 50_000n ? effectiveMaxBudgetMicroUsd : 50_000n,
        ),
        capabilities: ['json_mode', 'tool_calls'],
      },
    ];

    const effectiveMaxIterations =
      options.maxIterations ??
      (mode === 'live-multimodal' ? (goalDef?.defaultMaxIterations ?? 40) : 20);
    const serializedToolDescriptors = formatDiscoveredToolDescriptorsForPrompt(discoveredTools);
    const taskContract =
      mode === 'live-multimodal'
        ? buildLiveAutonomousTaskContract({
            serializedToolDescriptors,
            goalDef,
            maxIterations: effectiveMaxIterations,
          })
        : `Available browser MCP tools (invoke via {"type":"call_tool","toolName":string,"args":object} matching each tool's inputSchema): ${serializedToolDescriptors}.`;

    let execResult: Awaited<ReturnType<AgentHarness['executeStep']>>;
    try {
      execResult = await harness.executeStep({
        companyId: app.companyId,
        actorPrincipalId: app.workerPrincipalId,
        reconcilerPrincipalId: app.reconcilerPrincipalId,
        stepId: qaStepId,
        providerAccountId: app.providerAccountId,
        constitutionPolicy:
          'You are an honest, goal-directed UX QA explorer operating OPC OS through Playwright MCP. Never fabricate actions, tool results, or visual findings.',
        goalAcceptance: goalPrompt,
        taskContract,
        profileCandidates,
        allowedDataRegions: ['us-east-1'],
        requiredCapabilities: ['json_mode', 'tool_calls'],
        dataSensitivity: 'internal',
        minQualityScore: 70,
        remainingBudgetMicroUsd: effectiveMaxBudgetMicroUsd,
        maxIterations: effectiveMaxIterations,
      });
    } catch (harnessErr: unknown) {
      if (postClaimTicker !== null) {
        await postClaimTicker.stop().catch(() => undefined);
        postClaimTicker = null;
      }
      const partialScreenshots = await flushCapturedScreenshots().catch(() => []);
      const partialCalls = recordingGateway.getRecords();
      const accounting = readSessionAccounting();
      await writeFile(
        join(options.outputDir, 'ai-browser-qa-partial-trace.json'),
        JSON.stringify(
          sanitizeReportValue({
            mode,
            modelId,
            ...(options.goalId !== undefined ? { goalId: options.goalId } : {}),
            harnessStatus: 'THROWN',
            error: harnessErr instanceof Error ? harnessErr.message : String(harnessErr),
            spendMicroUsd: accounting.settledSpendMicroUsd,
            billingUnresolved: accounting.billingUnresolved,
            spendCapExceeded: accounting.spendCapExceeded,
            savedScreenshots: partialScreenshots.map((shot) => ({
              ...shot,
              path: toPortableReportPath(options.outputDir, shot.path),
            })),
            toolCalls: partialCalls,
          }),
          null,
          2,
        ),
        'utf8',
      ).catch(() => undefined);
      throw harnessErr;
    }

    // Stop post-claim worker ticker before final state verification so PG state is quiescent
    if (postClaimTicker !== null) {
      await postClaimTicker.stop();
      postClaimTicker = null;
    }

    // F-012 / F-003 / F-009: Fail closed if live metered gateway exceeded spend cap on authoritative
    // usage or ended with unresolved provider billing — flushing partial PNG screenshots and
    // ai-browser-qa-partial-trace.json BEFORE throwing so partial evidence is never lost.
    await enforcePostHarnessMeteringOrPersistPartialEvidence({
      outputDir: options.outputDir,
      mode,
      modelId,
      ...(options.goalId !== undefined ? { goalId: options.goalId } : {}),
      harnessStatus: execResult.status,
      effectiveMaxBudgetMicroUsd,
      meteredLiveGateway,
      flushCapturedScreenshots,
      recordedCalls: recordingGateway.getRecords(),
    });

    if (execResult.status !== 'SUBMITTED_FOR_VERIFICATION') {
      const partialScreenshots = await flushCapturedScreenshots().catch(() => []);
      const partialCalls = recordingGateway.getRecords();
      const accounting = readSessionAccounting();
      await writeFile(
        join(options.outputDir, 'ai-browser-qa-partial-trace.json'),
        JSON.stringify(
          sanitizeReportValue({
            mode,
            modelId,
            ...(options.goalId !== undefined ? { goalId: options.goalId } : {}),
            harnessStatus: execResult.status,
            spendMicroUsd: accounting.settledSpendMicroUsd,
            billingUnresolved: accounting.billingUnresolved,
            spendCapExceeded: accounting.spendCapExceeded,
            savedScreenshots: partialScreenshots.map((shot) => ({
              ...shot,
              path: toPortableReportPath(options.outputDir, shot.path),
            })),
            toolCalls: partialCalls,
          }),
          null,
          2,
        ),
        'utf8',
      ).catch(() => undefined);
      throw new OpcError(
        'VALIDATION_ERROR',
        `Expected AgentHarness status SUBMITTED_FOR_VERIFICATION, got ${execResult.status}`,
        {
          harnessStatus: execResult.status,
          settledSpendMicroUsd: accounting.settledSpendMicroUsd,
          recordedCallsCount: partialCalls.length,
        },
      );
    }

    // Flush and validate all captured PNG bytes from onToolImageCapture
    const savedScreenshots = await flushCapturedScreenshots();

    // Verify opc.step_result JOIN opc.artifact_version & LocalArtifactStore.readVerified
    const dbCheck = await app.pool.query<{
      readonly step_result_id: string;
      readonly artifact_id: string;
      readonly storage_ref: string;
      readonly content_hash: string;
    }>(
      `SELECT sr.id AS step_result_id,
              av.id AS artifact_id,
              av.storage_ref,
              av.content_hash
       FROM opc.step_result sr
       JOIN opc.artifact_version av
         ON av.company_id = sr.company_id
        AND av.id = sr.artifact_id
       WHERE sr.company_id = $1 AND sr.id = $2`,
      [app.companyId, execResult.stepResultId],
    );
    const dbRow = dbCheck.rows[0];
    if (
      dbRow === undefined ||
      dbRow.artifact_id !== execResult.artifactId ||
      dbRow.storage_ref !== execResult.storageRef ||
      dbRow.content_hash !== execResult.contentHash
    ) {
      throw new Error(
        `Persisted step_result/artifact_version mismatch: ${JSON.stringify(dbRow ?? null)}`,
      );
    }

    const verifiedBytes = await app.artifactStore.readVerified(
      execResult.storageRef,
      execResult.contentHash,
    );

    // Assert every quota ticket for this step was cleanly RELEASED
    const ticketRows = await app.pool.query<{ readonly state: string }>(
      `SELECT state FROM opc.agent_request_ticket WHERE company_id = $1 AND step_id = $2`,
      [app.companyId, qaStepId],
    );
    if (
      ticketRows.rows.length === 0 ||
      ticketRows.rows.some((r: { readonly state: string }) => r.state !== 'RELEASED')
    ) {
      throw new Error(
        `Unexpected quota ticket states after QA run: ${JSON.stringify(ticketRows.rows)}`,
      );
    }

    const recordedCalls = recordingGateway.getRecords();
    const verifiedText = Buffer.from(verifiedBytes).toString('utf8');
    const serializedRecords = JSON.stringify(recordedCalls);
    const tokenLeaked =
      verifiedText.includes(app.founderToken) ||
      serializedRecords.includes(app.founderToken) ||
      verifiedText.includes(app.approverToken) ||
      serializedRecords.includes(app.approverToken);

    const sessionCorrelation = correlateLiveObservedPagesAndScreenshots({
      recordedCalls,
      savedScreenshots,
      defaultViewport: '1440x900',
      expectedSnapshotToolName: snapToolName,
      expectedScreenshotToolName: shotToolName,
      requireBracketedScreenshots: mode === 'live-multimodal' ? effectiveRequireBracketed : false,
    });
    const liveCorrelation = mode === 'live-multimodal' ? sessionCorrelation : null;

    let candidateFindingsForReview: readonly unknown[];
    try {
      if (mode === 'live-multimodal') {
        const successfulShotCallIds = new Set(
          recordedCalls
            .filter(
              (c) =>
                !c.rejectedByPolicy &&
                !c.outerIsError &&
                !c.remoteIsError &&
                c.toolName === shotToolName,
            )
            .map((c) => c.callId),
        );
        const validatedPngCount = savedScreenshots.filter(
          (shot) =>
            successfulShotCallIds.has(shot.callId) &&
            shot.mimeType === 'image/png' &&
            shot.byteLength > 0 &&
            shot.path.toLowerCase().endsWith('.png'),
        ).length;
        if (validatedPngCount < 1) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Live AI Browser QA run failed: requires at least 1 validated captured PNG screenshot from a successful ${shotToolName} call, got ${validatedPngCount}.`,
          );
        }
        if (effectiveRequireBracketed && sessionCorrelation.boundScreenshotsByCallId.size < 1) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Live AI Browser QA run failed: requires at least 1 bracketed, drift-free screenshot bound to a verified page state (unbound=${sessionCorrelation.unboundScreenshotCallIds.length}, ambiguous=${sessionCorrelation.ambiguousScreenshotCallIds.length}).`,
          );
        }
        let parsedPayload: unknown;
        try {
          parsedPayload = JSON.parse(verifiedText);
        } catch {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Live AI Browser QA artifact outputText is not valid JSON matching the required findings schema.',
          );
        }
        if (!isPlainRecord(parsedPayload) || !Array.isArray(parsedPayload['findings'])) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Live AI Browser QA artifact outputText must be a JSON object with a "findings" array.',
          );
        }
        candidateFindingsForReview = parsedPayload['findings'] as readonly unknown[];
      } else {
        candidateFindingsForReview = getDriverFindings().map((f) => {
          const shotCallId = f.screenshotCallId ?? null;
          const bound =
            shotCallId !== null
              ? sessionCorrelation.boundScreenshotsByCallId.get(shotCallId)
              : undefined;
          const matchedShotPath =
            shotCallId !== null ? savedScreenshotPathsByCallId.get(shotCallId) ?? null : null;
          const resolvedPath =
            matchedShotPath ?? (f.screenshotPath !== null ? toPortablePath(f.screenshotPath) : null);
          const resolvedSha256 =
            bound?.sha256 ??
            (shotCallId !== null ? savedScreenshotSha256ByCallId.get(shotCallId) : undefined) ??
            f.screenshotSha256 ??
            null;
          const resolvedSnapshotCallId = bound?.snapshotCallId ?? f.snapshotCallId ?? null;
          const mergedEvidenceCallIds =
            resolvedSnapshotCallId !== null && !f.evidenceCallIds.includes(resolvedSnapshotCallId)
              ? [...f.evidenceCallIds, resolvedSnapshotCallId]
              : [...f.evidenceCallIds];
          return {
            ...f,
            evidenceCallIds: mergedEvidenceCallIds,
            snapshotCallId: resolvedSnapshotCallId,
            screenshotSha256: resolvedSha256,
            screenshotPath: resolvedPath,
          };
        });
      }
    } catch (validationErr: unknown) {
      const accounting = readSessionAccounting();
      await writeFile(
        join(options.outputDir, 'ai-browser-qa-partial-trace.json'),
        JSON.stringify(
          sanitizeReportValue({
            mode,
            modelId,
            ...(options.goalId !== undefined ? { goalId: options.goalId } : {}),
            harnessStatus: execResult.status,
            spendMicroUsd: accounting.settledSpendMicroUsd,
            billingUnresolved: accounting.billingUnresolved,
            spendCapExceeded: accounting.spendCapExceeded,
            validationError:
              validationErr instanceof Error ? validationErr.message : String(validationErr),
            verifiedArtifactText: verifiedText,
            observedPages: liveCorrelation?.observedPages ?? [],
            unboundScreenshotCallIds: liveCorrelation?.unboundScreenshotCallIds ?? [],
            ambiguousScreenshotCallIds: liveCorrelation?.ambiguousScreenshotCallIds ?? [],
            savedScreenshots: savedScreenshots.map((shot) => ({
              ...shot,
              path: toPortableReportPath(options.outputDir, shot.path),
            })),
            toolCalls: recordedCalls,
          }),
          null,
          2,
        ),
        'utf8',
      ).catch(() => undefined);
      throw validationErr;
    }

    // F-006 / F-007: Independent per-finding review gate — malformed/invalid/uncorroborated
    // candidates go to rejectedFindings or needsHumanReviewFindings without aborting artifacts.
    const findingReview = await reviewQaFindingsIndependently({
      rawCandidates: candidateFindingsForReview,
      recordedCalls,
      savedScreenshots,
      defaultViewport: '1440x900',
      expectedSnapshotToolName: snapToolName,
      expectedScreenshotToolName: shotToolName,
      requireBracketedScreenshots: mode === 'live-multimodal' ? effectiveRequireBracketed : false,
      correlation: sessionCorrelation,
    });
    const finalFindings: readonly ReviewedQaFinding[] = findingReview.verifiedFindings;

    const observedPages: readonly ObservedVisitedPage[] =
      mode === 'deterministic-snapshot'
        ? getDriverObservedPages().map((page) => {
            const flushedPath =
              page.screenshotCallId !== null
                ? savedScreenshotPathsByCallId.get(page.screenshotCallId) ?? null
                : null;
            const flushedSha =
              page.screenshotCallId !== null
                ? savedScreenshotSha256ByCallId.get(page.screenshotCallId) ?? null
                : null;
            return {
              ...page,
              ...(flushedSha !== null ? { screenshotSha256: flushedSha } : {}),
              screenshotPath:
                flushedPath ??
                (page.screenshotPath !== null ? toPortablePath(page.screenshotPath) : null),
            };
          })
        : (liveCorrelation?.observedPages ?? []);

    if (mode === 'deterministic-snapshot') {
      // F-002: Final post-flush verification against actual disk-verified saved PNGs
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages,
        recordedCalls,
        savedScreenshots,
        expectedScreenshotToolName: shotToolName,
        expectedSnapshotToolName: snapToolName,
      });
    }

    const goalOutcome =
      mode === 'live-multimodal' ? parseLiveQaCompletionMetadata(verifiedText) : undefined;

    let goalVerification: AiQaGoalVerificationResult | undefined;
    if (goalDef !== undefined) {
      const boundShotByCallId = liveCorrelation?.boundScreenshotsByCallId;
      goalVerification = await goalDef.verify({
        app,
        qaTaskId: qaTask.result.taskId,
        qaStepId,
        setupState: goalSetupState,
        observedPages: observedPages.map((p) => {
          const bound =
            p.screenshotCallId !== null ? boundShotByCallId?.get(p.screenshotCallId) : undefined;
          return {
            ...p,
            ...(bound !== undefined ? { snapshotText: bound.snapshotText } : {}),
          };
        }),
        recordedCalls,
      });
    }

    const visitedPages: readonly string[] =
      mode === 'deterministic-snapshot'
        ? getDriverVisitedPages()
        : [...new Set(observedPages.map((p) => p.hashRoute).filter((h) => h.length > 0))];

    const proxyStats = app.proxy.getStats();
    const completedRunResult: AiBrowserQaRunResult = {
      mode,
      modelId,
      ...(options.goalId !== undefined ? { goalId: options.goalId } : {}),
      goalPrompt,
      harnessStatus: execResult.status,
      stepResultId: execResult.stepResultId,
      artifactId: execResult.artifactId,
      storageRef: toPortablePath(execResult.storageRef),
      contentHash: execResult.contentHash,
      verifiedArtifactBytes: verifiedBytes.byteLength,
      visitedPages,
      observedPages,
      toolCalls: recordedCalls,
      savedScreenshots,
      findings: finalFindings,
      verifiedFindings: findingReview.verifiedFindings,
      findingReview,
      ...(goalOutcome !== undefined ? { goalOutcome } : {}),
      ...(goalVerification !== undefined ? { goalVerification } : {}),
      ...(meteredLiveGateway !== null
        ? {
            spendMicroUsd: meteredLiveGateway.settledSpendMicroUsd.toString(),
            billingUnresolved: meteredLiveGateway.billingUnresolved,
            spendCapExceeded: meteredLiveGateway.spendCapExceeded,
          }
        : { spendMicroUsd: '0', billingUnresolved: false, spendCapExceeded: false }),
      ...(liveCorrelation !== null
        ? {
            unboundScreenshotCallIds: liveCorrelation.unboundScreenshotCallIds,
            ambiguousScreenshotCallIds: liveCorrelation.ambiguousScreenshotCallIds,
          }
        : {}),
      proxyStats: {
        allowedCount: proxyStats.allowedCount,
        deniedCount: proxyStats.deniedEntries.length,
      },
      tokenLeaked,
    };

    const portableTracePayload = {
      ...completedRunResult,
      observedPages: completedRunResult.observedPages.map((page) => ({
        ...page,
        screenshotPath:
          page.screenshotPath !== null
            ? toPortableReportPath(options.outputDir, page.screenshotPath)
            : null,
      })),
      savedScreenshots: completedRunResult.savedScreenshots.map((shot) => ({
        ...shot,
        path: toPortableReportPath(options.outputDir, shot.path),
      })),
      findings: completedRunResult.findings.map((finding) => ({
        ...finding,
        screenshotPath:
          finding.screenshotPath !== null
            ? toPortableReportPath(options.outputDir, finding.screenshotPath)
            : null,
      })),
      verifiedFindings: (completedRunResult.verifiedFindings ?? []).map((finding) => ({
        ...finding,
        screenshotPath: toPortableReportPath(options.outputDir, finding.screenshotPath),
      })),
      findingReview: {
        ...findingReview,
        verifiedFindings: findingReview.verifiedFindings.map((finding) => ({
          ...finding,
          screenshotPath: toPortableReportPath(options.outputDir, finding.screenshotPath),
        })),
        needsHumanReviewFindings: findingReview.needsHumanReviewFindings.map((item) => ({
          ...item,
          finding: {
            ...item.finding,
            screenshotPath: toPortableReportPath(options.outputDir, item.finding.screenshotPath),
          },
        })),
      },
    };

    await writeFile(
      join(options.outputDir, 'ai-browser-qa-trace.json'),
      JSON.stringify(sanitizeReportValue(portableTracePayload), null, 2),
      'utf8',
    );

    await writeReviewedFindingsArtifacts({
      outputDir: options.outputDir,
      scopeLabel: options.goalId !== undefined ? `Goal ${options.goalId}` : `Session (${mode})`,
      verifiedFindings: findingReview.verifiedFindings.map((f) => ({
        ...f,
        ...(options.goalId !== undefined ? { goalId: options.goalId } : {}),
      })),
      needsHumanReviewFindings: findingReview.needsHumanReviewFindings.map((item) => ({
        ...item,
        ...(options.goalId !== undefined ? { goalId: options.goalId } : {}),
      })),
      rejectedFindings: findingReview.rejectedFindings.map((rej) => ({
        ...rej,
        ...(options.goalId !== undefined ? { goalId: options.goalId } : {}),
      })),
      totalCandidates: findingReview.totalCandidates,
    });

    const mdLines = [
      '# AI Browser QA Execution Trace Report',
      '',
      `- **Mode**: \`${completedRunResult.mode}\``,
      ...(completedRunResult.goalId !== undefined ? [`- **Goal**: \`${completedRunResult.goalId}\``] : []),
      `- **Model / Driver**: \`${completedRunResult.modelId}\``,
      `- **AgentHarness Outcome**: \`${completedRunResult.harnessStatus}\``,
      `- **Settled Spend (micro-USD)**: \`${completedRunResult.spendMicroUsd ?? '0'}\``,
      ...(completedRunResult.goalVerification !== undefined
        ? [
            `- **Goal Verification**: \`${completedRunResult.goalVerification.passed ? 'PASSED' : 'FAILED'}\`${completedRunResult.goalVerification.failureReasons.length > 0 ? ` (${completedRunResult.goalVerification.failureReasons.join('; ')})` : ''}`,
          ]
        : []),
      `- **Verified Step Result / Artifact**: \`${completedRunResult.stepResultId}\` / \`${completedRunResult.artifactId}\` (\`${completedRunResult.verifiedArtifactBytes}\` bytes, SHA-256 verified)`,
      `- **Observed Visited Pages**: ${completedRunResult.visitedPages.length > 0 ? completedRunResult.visitedPages.map((p) => `\`${p}\``).join(', ') : 'none'}`,
      `- **Recorded MCP Tool Calls**: \`${completedRunResult.toolCalls.length}\``,
      `- **Validated PNG Screenshots**: \`${completedRunResult.savedScreenshots.length}\``,
      `- **Proxy Allowed Requests**: \`${completedRunResult.proxyStats.allowedCount}\` (Denied: \`${completedRunResult.proxyStats.deniedCount}\`)`,
      `- **Auth Token Leakage Check**: \`${completedRunResult.tokenLeaked ? 'LEAKED' : 'CLEAN (0 occurrences)'}\``,
      '',
      '## Executed MCP Tool Trace',
      '',
      '| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |',
      '|---|---|---|---:|---|---|---:|',
      ...completedRunResult.toolCalls.map(
        (c, idx) =>
          `| ${idx + 1} | \`${c.callId}\` | \`${c.toolName}\` | ${c.durationMs} | ${c.outerIsError} | ${c.remoteIsError} | ${c.capturedImageCount} |`,
      ),
      '',
      '## Observed UX Findings (Independently Verified)',
      '',
      `- **Review Summary**: verified=\`${findingReview.verifiedFindings.length}\`, needsHumanReview=\`${findingReview.needsHumanReviewFindings.length}\`, rejected=\`${findingReview.rejectedFindings.length}\` (reviewer: \`${findingReview.reviewerType}\`)`,
      '',
      ...(portableTracePayload.findings.length === 0
        ? ['- No independently verified UX issues detected in this pass.']
        : portableTracePayload.findings.map(
            (f) =>
              `- **[${f.id}] [${f.severity}] ${f.page} (${f.viewport})** — ${f.summary}${f.userAction ? ` | Action: ${f.userAction} | Expected: ${f.expectedBehavior ?? ''} | Actual: ${f.actualBehavior ?? ''}` : ''} (callIds: \`${f.evidenceCallIds.join(', ')}\`, snapshotCallId: \`${f.snapshotCallId ?? 'n/a'}\`, screenshotCallId: \`${f.screenshotCallId ?? 'n/a'}\`, sha256: \`${f.screenshotSha256 ?? 'n/a'}\`, screenshot: \`${f.screenshotPath ?? 'n/a'}\`)`,
          )),
      '',
    ];
    await writeFile(
      join(options.outputDir, 'ai-browser-qa-trace.md'),
      sanitizeTmpDirPaths(mdLines.join('\n')),
      'utf8',
    );

    runResult = completedRunResult;
  } catch (sessionErr: unknown) {
    primaryError = sessionErr;
    hasPrimaryError = true;
  } finally {
    if (postClaimTicker !== null) {
      await postClaimTicker.stop().catch(() => undefined);
    }
    await goalSetupCleanup?.().catch(() => undefined);
    await preSetup?.cleanup?.().catch(() => undefined);
    await app.externalMcpManager.disconnectServer(qaServerId, app.companyId).catch(() => undefined);
    if (ownsApp) {
      try {
        await app.close();
      } catch (closeErr: unknown) {
        if (!hasPrimaryError) {
          primaryError = closeErr;
          hasPrimaryError = true;
        }
      }
    }
  }

  if (hasPrimaryError) {
    throw wrapAiBrowserQaSessionError(primaryError, readSessionAccounting());
  }

  return runResult!;
}

// ---------------------------------------------------------------------------
// Invocation-Wide Multi-Goal Suite Coordinator & 16-Route Coverage Tracker
// ---------------------------------------------------------------------------

export interface RunAiBrowserQaSuiteOptions {
  readonly outputDir: string;
  readonly goals: readonly AiQaGoalId[];
  readonly liveVision?: boolean;
  readonly maxBudgetMicroUsd?: bigint;
  readonly liveModelBaseUrl?: string;
  readonly liveModelId?: string;
  readonly maxIterations?: number;
  readonly runSingleSession?: (options: RunAiBrowserQaOptions) => Promise<AiBrowserQaRunResult>;
}

export interface AiQaSuiteGoalOutcome {
  readonly goalId: AiQaGoalId;
  readonly title: string;
  readonly status: 'passed' | 'failed' | 'skipped';
  readonly spendMicroUsd: string;
  readonly findingsCount: number;
  readonly visitedPages: readonly string[];
  readonly goalVerification?: AiQaGoalVerificationResult;
  readonly errorMessage?: string;
}

export interface AiQaRouteCoverageEvidence {
  readonly routeId: ObservedQaRouteId;
  readonly canonicalRoute: string;
  readonly displayName: string;
  readonly covered: boolean;
  readonly goalIds: readonly AiQaGoalId[];
  readonly samplePageKey: string | null;
  readonly sampleScreenshotCallId: string | null;
}

export type AiBrowserQaSuiteStatus =
  | 'PASSED'
  | 'FAILED'
  | 'INCOMPLETE_BUDGET_EXHAUSTED'
  | 'FAILED_BILLING_UNRESOLVED';

export interface AiBrowserQaSuiteResult {
  readonly suiteStatus: AiBrowserQaSuiteStatus;
  readonly mode: 'deterministic-snapshot' | 'live-multimodal';
  readonly requestedGoals: readonly AiQaGoalId[];
  readonly invocationMaxBudgetMicroUsd: string;
  readonly totalSpendMicroUsd: string;
  readonly remainingBudgetMicroUsd: string;
  readonly haltedReason: string | null;
  readonly tokenLeakedAny: boolean;
  readonly goalOutcomes: readonly AiQaSuiteGoalOutcome[];
  readonly routeCoverage: {
    readonly totalNamedRoutes: number;
    readonly coveredRoutes: readonly ObservedQaRouteId[];
    readonly missingRoutes: readonly ObservedQaRouteId[];
    readonly perRouteEvidence: Readonly<Record<ObservedQaRouteId, AiQaRouteCoverageEvidence>>;
  };
  readonly findings: readonly (AiBrowserQaFinding & { readonly goalId: AiQaGoalId })[];
  readonly findingReviewSummary?: {
    readonly reviewerType: 'deterministic-evidence-auditor';
    readonly totalCandidates: number;
    readonly verifiedCount: number;
    readonly needsHumanReviewCount: number;
    readonly rejectedCount: number;
  };
}

const GENERAL_INBOX_HEADING_REGEX = /^\s*-\s+'?heading\s+"AI 总台对话"(?=$|[\s:[\]])/;
const TASK_DETAIL_HEADER_BUTTON_REGEX = /^\s*-\s+'?button\s+"任务详情"(?=$|[\s:[\]])/;

/**
 * Determines whether a Playwright accessibility snapshot represents the general AI 总台 inbox hub
 * (redirected from `#/conversations` to `#/conversations/<generalThreadId>`) rather than a
 * concrete task-specific conversation thread.
 */
export function isVerifiedGeneralInboxHubSnapshot(snapshotText: string): boolean {
  if (!isNonEmptyTrimmedString(snapshotText)) {
    return false;
  }
  const mainLines = extractMainViewSnapshotLines(snapshotText);
  const linesToCheck = mainLines.length > 0 ? mainLines : snapshotText.split(/\r?\n/);
  const hasHubHeading = linesToCheck.some(
    (line) => !line.includes('[aria-hidden]') && GENERAL_INBOX_HEADING_REGEX.test(line),
  );
  if (!hasHubHeading) {
    return false;
  }
  const hasTaskDetailHeaderButton = linesToCheck.some(
    (line) => !line.includes('[aria-hidden]') && TASK_DETAIL_HEADER_BUTTON_REGEX.test(line),
  );
  if (hasTaskDetailHeaderButton) {
    return false;
  }
  return snapshotText.includes('总台入口');
}

/**
 * Classifies a verified bound observed page into at most ONE canonical 16-route coverage bucket:
 * - General-inbox redirects (`routeId === 'conversation-thread'` displaying heading `AI 总台对话`
 *   and `总台入口`, not a task-specific thread) are classified EXCLUSIVELY as `'conversations'`.
 * - Non-hub concrete conversation threads (e.g., task conversation threads) are classified
 *   EXCLUSIVELY as `'conversation-thread'`.
 */
export function classifyObservedPageCoverageRoute(
  page: Pick<ObservedVisitedPage, 'routeId'>,
  snapshotText: string,
): ObservedQaRouteId | null {
  if (page.routeId === undefined) {
    return null;
  }
  if (page.routeId === 'conversation-thread' && isVerifiedGeneralInboxHubSnapshot(snapshotText)) {
    return 'conversations';
  }
  return page.routeId;
}

export async function runAiBrowserQaSuite(
  options: RunAiBrowserQaSuiteOptions,
): Promise<AiBrowserQaSuiteResult> {
  if (options.goals.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'runAiBrowserQaSuite requires at least 1 goalId');
  }

  const runSingle = options.runSingleSession ?? runAiBrowserQaSession;
  const isCustomRunner = options.runSingleSession !== undefined;
  const resolvedLive = isCustomRunner
    ? { enabled: options.liveVision === true }
    : resolveLiveQaConfig(options);

  await mkdir(options.outputDir, { recursive: true });

  const envBudgetRaw = process.env['OPC_AI_QA_MAX_BUDGET_MICRO_USD']?.trim();
  const defaultSuiteBudgetMicroUsd =
    options.goals.length === 1
      ? DEFAULT_SINGLE_GOAL_MAX_BUDGET_MICRO_USD
      : DEFAULT_MULTI_GOAL_MAX_BUDGET_MICRO_USD;
  const invocationMaxBudgetMicroUsd = nonNegativeMicroUsd(
    options.maxBudgetMicroUsd ??
      (envBudgetRaw !== undefined && envBudgetRaw.length > 0
        ? BigInt(envBudgetRaw)
        : defaultSuiteBudgetMicroUsd),
  );
  let remainingBudgetMicroUsd: bigint = invocationMaxBudgetMicroUsd;
  let totalSpendMicroUsd = 0n;
  let haltedReason: string | null = null;
  let anyBillingUnresolved = false;
  let anyBudgetExhausted = false;
  let tokenLeakedAny = false;

  const goalOutcomes: AiQaSuiteGoalOutcome[] = [];
  const allFindings: Array<AiBrowserQaFinding & { readonly goalId: AiQaGoalId }> = [];
  const suiteVerifiedForLedger: Array<ReviewedQaFinding & { readonly goalId: AiQaGoalId }> = [];
  const suiteNeedsHumanReviewForLedger: Array<
    NeedsHumanReviewQaFinding & { readonly goalId: AiQaGoalId }
  > = [];
  const suiteRejectedForLedger: Array<RejectedQaFinding & { readonly goalId: AiQaGoalId }> = [];
  let suiteTotalCandidates = 0;

  const routeMap = new Map<
    ObservedQaRouteId,
    {
      readonly goalIds: Set<AiQaGoalId>;
      samplePageKey: string | null;
      sampleScreenshotCallId: string | null;
    }
  >();
  for (const descriptor of ALL_NAMED_QA_ROUTES) {
    routeMap.set(descriptor.routeId, {
      goalIds: new Set<AiQaGoalId>(),
      samplePageKey: null,
      sampleScreenshotCallId: null,
    });
  }
  const conversationScreenshotRouteClaim = new Map<string, 'conversations' | 'conversation-thread'>();

  for (const goalId of options.goals) {
    const goalDef = AI_QA_GOALS[goalId];
    if (haltedReason !== null) {
      goalOutcomes.push({
        goalId,
        title: goalDef.title,
        status: 'skipped',
        spendMicroUsd: '0',
        findingsCount: 0,
        visitedPages: [],
        errorMessage: `Skipped after suite halt: ${haltedReason}`,
      });
      continue;
    }

    if (resolvedLive.enabled && remainingBudgetMicroUsd <= 0n) {
      anyBudgetExhausted = true;
      haltedReason = `Invocation-wide spend cap (${invocationMaxBudgetMicroUsd.toString()} micro-USD) exhausted before Goal ${goalId}.`;
      goalOutcomes.push({
        goalId,
        title: goalDef.title,
        status: 'skipped',
        spendMicroUsd: '0',
        findingsCount: 0,
        visitedPages: [],
        errorMessage: haltedReason,
      });
      continue;
    }

    const goalOutDir = join(options.outputDir, `goal-${goalId}`);
    let runResult: AiBrowserQaRunResult | null = null;
    let runError: unknown = null;
    let hasRunError = false;
    try {
      runResult = await runSingle({
        outputDir: goalOutDir,
        goalId,
        ...(options.liveVision !== undefined ? { liveVision: options.liveVision } : {}),
        maxBudgetMicroUsd: remainingBudgetMicroUsd,
        ...(options.liveModelBaseUrl !== undefined
          ? { liveModelBaseUrl: options.liveModelBaseUrl }
          : {}),
        ...(options.liveModelId !== undefined ? { liveModelId: options.liveModelId } : {}),
        ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
      });
    } catch (err: unknown) {
      runError = err;
      hasRunError = true;
    }

    // Debit each goal's settledSpendMicroUsd EXACTLY ONCE whether it returned OR threw.
    const errorAccounting = hasRunError ? extractAiBrowserQaSessionAccounting(runError) : null;
    const goalSpend =
      runResult !== null
        ? BigInt(runResult.spendMicroUsd ?? '0')
        : errorAccounting !== null
          ? BigInt(errorAccounting.settledSpendMicroUsd)
          : 0n;
    totalSpendMicroUsd += goalSpend;
    remainingBudgetMicroUsd =
      totalSpendMicroUsd >= invocationMaxBudgetMicroUsd
        ? 0n
        : invocationMaxBudgetMicroUsd - totalSpendMicroUsd;

    if (!hasRunError && runResult !== null) {
      if (runResult.tokenLeaked) {
        tokenLeakedAny = true;
      }

      // Record verified bound route coverage (each bound screenshot maps exclusively to ONE route;
      // a single screenshot callId can NEVER cover both `conversations` and `conversation-thread`).
      const snapshotTextByCallId = new Map<string, string>();
      for (const call of runResult.toolCalls) {
        const probeText = isNonEmptyTrimmedString(call.postScreenshotSnapshotText)
          ? call.postScreenshotSnapshotText
          : isNonEmptyTrimmedString(call.preScreenshotSnapshotText)
            ? call.preScreenshotSnapshotText
            : null;
        if (probeText !== null) {
          snapshotTextByCallId.set(call.callId, probeText);
        } else if (
          extractRemoteToolSuffix(call.toolName) === 'browser_snapshot' &&
          isNonEmptyTrimmedString(call.outputText)
        ) {
          snapshotTextByCallId.set(call.callId, call.outputText);
        }
      }
      for (const page of runResult.observedPages) {
        if (
          page.routeId !== undefined &&
          page.contentVerified &&
          page.screenshotCallId !== null &&
          page.screenshotCallId.trim().length > 0 &&
          page.bindingConfidence !== 'unbound'
        ) {
          const shotKey = `${goalId}:${page.screenshotCallId.trim()}`;
          const snapText =
            snapshotTextByCallId.get(page.screenshotCallId) ??
            snapshotTextByCallId.get(page.snapshotCallId) ??
            '';
          const effectiveRouteId = classifyObservedPageCoverageRoute(page, snapText);
          if (effectiveRouteId === null) {
            continue;
          }
          if (effectiveRouteId === 'conversations' || effectiveRouteId === 'conversation-thread') {
            const existingClaim = conversationScreenshotRouteClaim.get(shotKey);
            if (existingClaim !== undefined && existingClaim !== effectiveRouteId) {
              continue;
            }
            conversationScreenshotRouteClaim.set(shotKey, effectiveRouteId);
          }
          const tracker = routeMap.get(effectiveRouteId);
          if (tracker !== undefined) {
            tracker.goalIds.add(goalId);
            if (tracker.samplePageKey === null) {
              tracker.samplePageKey = page.pageKey ?? page.hashRoute;
            }
            if (tracker.sampleScreenshotCallId === null) {
              tracker.sampleScreenshotCallId = page.screenshotCallId;
            }
          }
        }
      }

      // F-004 / F-006 / F-007: Route ONLY independently verified findings into suite aggregation and ledger.
      // NEVER fall back to raw unreviewed `runResult.findings` when both `findingReview` and `verifiedFindings` are absent.
      const authoritativeVerifiedFindings: readonly ReviewedQaFinding[] =
        runResult.findingReview !== undefined
          ? runResult.findingReview.verifiedFindings
          : runResult.verifiedFindings !== undefined
            ? runResult.verifiedFindings
            : [];

      for (const finding of authoritativeVerifiedFindings) {
        allFindings.push({ ...finding, goalId });
      }
      if (runResult.findingReview !== undefined) {
        suiteTotalCandidates += runResult.findingReview.totalCandidates;
        for (const vf of runResult.findingReview.verifiedFindings) {
          suiteVerifiedForLedger.push({ ...vf, goalId });
        }
        for (const hr of runResult.findingReview.needsHumanReviewFindings) {
          suiteNeedsHumanReviewForLedger.push({ ...hr, goalId });
        }
        for (const rj of runResult.findingReview.rejectedFindings) {
          suiteRejectedForLedger.push({ ...rj, goalId });
        }
      } else if (runResult.verifiedFindings !== undefined) {
        suiteTotalCandidates += runResult.verifiedFindings.length;
        for (const vf of runResult.verifiedFindings) {
          suiteVerifiedForLedger.push({ ...vf, goalId });
        }
      }

      const goalBillingUnresolved = runResult.billingUnresolved === true;
      const goalSpendCapExceeded =
        runResult.spendCapExceeded === true ||
        (resolvedLive.enabled && totalSpendMicroUsd > invocationMaxBudgetMicroUsd);
      const budgetViolation = goalBillingUnresolved || goalSpendCapExceeded;

      if (goalBillingUnresolved) {
        anyBillingUnresolved = true;
        haltedReason = `Goal ${goalId} ended with unresolved provider billing; halting suite fail-closed.`;
      }
      if (goalSpendCapExceeded) {
        anyBudgetExhausted = true;
        if (haltedReason === null) {
          haltedReason = `Invocation-wide spend cap (${invocationMaxBudgetMicroUsd.toString()} micro-USD) exceeded at Goal ${goalId} (total settled: ${totalSpendMicroUsd.toString()} micro-USD).`;
        }
      }

      const goalPassed =
        !budgetViolation &&
        !runResult.tokenLeaked &&
        (runResult.goalVerification?.passed ?? true);

      goalOutcomes.push({
        goalId,
        title: goalDef.title,
        status: goalPassed ? 'passed' : 'failed',
        spendMicroUsd: goalSpend.toString(),
        findingsCount: authoritativeVerifiedFindings.length,
        visitedPages: runResult.visitedPages,
        ...(runResult.goalVerification !== undefined
          ? { goalVerification: runResult.goalVerification }
          : {}),
        ...(!goalPassed
          ? {
              errorMessage:
                haltedReason ??
                (runResult.tokenLeaked
                  ? 'Auth token leaked in trace/artifact'
                  : runResult.goalVerification?.failureReasons.join('; ') ?? 'Goal failed'),
            }
          : {}),
      });
    } else {
      const errMsg = runError instanceof Error ? runError.message : String(runError);
      const isBudgetError = runError instanceof OpcError && runError.code === 'BUDGET_EXCEEDED';
      const goalBillingUnresolved =
        errorAccounting?.billingUnresolved === true ||
        (isBudgetError && /unresolved/i.test(errMsg));
      const goalSpendCapExceeded =
        errorAccounting?.spendCapExceeded === true ||
        (isBudgetError && !goalBillingUnresolved) ||
        (resolvedLive.enabled && totalSpendMicroUsd > invocationMaxBudgetMicroUsd);

      if (goalBillingUnresolved) {
        anyBillingUnresolved = true;
        haltedReason = `Goal ${goalId} failed closed with unresolved provider billing: ${errMsg}`;
      }
      if (goalSpendCapExceeded) {
        anyBudgetExhausted = true;
        if (haltedReason === null) {
          haltedReason = `Goal ${goalId} halted on budget/spend cap control: ${errMsg}`;
        }
      }
      goalOutcomes.push({
        goalId,
        title: goalDef.title,
        status: 'failed',
        spendMicroUsd: goalSpend.toString(),
        findingsCount: 0,
        visitedPages: [],
        errorMessage: errMsg,
      });
    }
  }

  const coveredRoutes: ObservedQaRouteId[] = [];
  const missingRoutes: ObservedQaRouteId[] = [];
  const perRouteEvidence = {} as Record<ObservedQaRouteId, AiQaRouteCoverageEvidence>;

  for (const descriptor of ALL_NAMED_QA_ROUTES) {
    const tracker = routeMap.get(descriptor.routeId)!;
    const covered = tracker.goalIds.size > 0;
    if (covered) {
      coveredRoutes.push(descriptor.routeId);
    } else {
      missingRoutes.push(descriptor.routeId);
    }
    perRouteEvidence[descriptor.routeId] = {
      routeId: descriptor.routeId,
      canonicalRoute: descriptor.canonicalRoute,
      displayName: descriptor.displayName,
      covered,
      goalIds: [...tracker.goalIds],
      samplePageKey: tracker.samplePageKey,
      sampleScreenshotCallId: tracker.sampleScreenshotCallId,
    };
  }

  const requestedGoalSet = new Set(options.goals);
  // F-009: Enforce strict 16-route full-coverage whenever all 7 CORE goals (A-G) are selected
  // (covers both `--goal=core` and `--goal=all`).
  const requiresFull16RouteCoverage = CORE_AI_QA_GOAL_IDS.every((id) => requestedGoalSet.has(id));
  const allRequestedGoalsPassed =
    goalOutcomes.length === options.goals.length &&
    goalOutcomes.every((g) => g.status === 'passed');

  const suitePassed =
    allRequestedGoalsPassed &&
    haltedReason === null &&
    !anyBillingUnresolved &&
    !anyBudgetExhausted &&
    !tokenLeakedAny &&
    (!requiresFull16RouteCoverage || missingRoutes.length === 0);

  const suiteStatus: AiBrowserQaSuiteStatus = anyBillingUnresolved
    ? 'FAILED_BILLING_UNRESOLVED'
    : anyBudgetExhausted
      ? 'INCOMPLETE_BUDGET_EXHAUSTED'
      : suitePassed
        ? 'PASSED'
        : 'FAILED';

  const findingReviewSummary = {
    reviewerType: 'deterministic-evidence-auditor' as const,
    totalCandidates: suiteTotalCandidates,
    verifiedCount: suiteVerifiedForLedger.length,
    needsHumanReviewCount: suiteNeedsHumanReviewForLedger.length,
    rejectedCount: suiteRejectedForLedger.length,
  };

  const suiteResult: AiBrowserQaSuiteResult = {
    suiteStatus,
    mode: resolvedLive.enabled ? 'live-multimodal' : 'deterministic-snapshot',
    requestedGoals: [...options.goals],
    invocationMaxBudgetMicroUsd: invocationMaxBudgetMicroUsd.toString(),
    totalSpendMicroUsd: totalSpendMicroUsd.toString(),
    remainingBudgetMicroUsd: remainingBudgetMicroUsd.toString(),
    haltedReason,
    tokenLeakedAny,
    goalOutcomes,
    routeCoverage: {
      totalNamedRoutes: ALL_NAMED_QA_ROUTES.length,
      coveredRoutes,
      missingRoutes,
      perRouteEvidence,
    },
    findings: allFindings,
    findingReviewSummary,
  };

  const portableSuitePayload = sanitizeReportValue({
    ...suiteResult,
    findings: suiteResult.findings.map((finding) => ({
      ...finding,
      screenshotPath:
        finding.screenshotPath !== null
          ? toPortableReportPath(options.outputDir, finding.screenshotPath)
          : null,
    })),
  });

  await writeFile(
    join(options.outputDir, 'ai-ux-suite-summary.json'),
    JSON.stringify(portableSuitePayload, null, 2),
    'utf8',
  );

  await writeReviewedFindingsArtifacts({
    outputDir: options.outputDir,
    scopeLabel: `Suite (${suiteResult.requestedGoals.join(',')})`,
    verifiedFindings: suiteVerifiedForLedger,
    needsHumanReviewFindings: suiteNeedsHumanReviewForLedger,
    rejectedFindings: suiteRejectedForLedger,
    totalCandidates: suiteTotalCandidates,
  });

  const suiteMdLines = [
    '# OPC OS AI Browser UX QA Suite Summary',
    '',
    `- **Suite Status**: \`${suiteResult.suiteStatus}\``,
    `- **Mode**: \`${suiteResult.mode}\``,
    `- **Requested Goals**: ${suiteResult.requestedGoals.map((g) => `\`${g}\``).join(', ')}`,
    `- **Invocation Spend / Cap (micro-USD)**: \`${suiteResult.totalSpendMicroUsd}\` / \`${suiteResult.invocationMaxBudgetMicroUsd}\` (Remaining: \`${suiteResult.remainingBudgetMicroUsd}\`)`,
    `- **16-Route Coverage**: \`${suiteResult.routeCoverage.coveredRoutes.length}/${suiteResult.routeCoverage.totalNamedRoutes}\`${suiteResult.routeCoverage.missingRoutes.length > 0 ? ` (Missing: ${suiteResult.routeCoverage.missingRoutes.map((r) => `\`${r}\``).join(', ')})` : ' (COMPLETE)'}`,
    `- **Independent Finding Review**: verified=\`${findingReviewSummary.verifiedCount}\`, needsHumanReview=\`${findingReviewSummary.needsHumanReviewCount}\`, rejected=\`${findingReviewSummary.rejectedCount}\` (reviewer: \`${findingReviewSummary.reviewerType}\`)`,
    `- **Token Leakage Check**: \`${suiteResult.tokenLeakedAny ? 'LEAKED' : 'CLEAN'}\``,
    ...(suiteResult.haltedReason !== null ? [`- **Halted Reason**: ${suiteResult.haltedReason}`] : []),
    '',
    '## Goal Results',
    '',
    '| Goal | Title | Status | Spend (micro-USD) | Verified Findings | Notes |',
    '|---|---|---|---:|---:|---|',
    ...suiteResult.goalOutcomes.map(
      (g) =>
        `| \`${g.goalId}\` | ${g.title} | \`${g.status.toUpperCase()}\` | ${g.spendMicroUsd} | ${g.findingsCount} | ${g.errorMessage ?? 'OK'} |`,
    ),
    '',
    '## 16-Route Coverage Matrix',
    '',
    '| Route ID | Canonical Route | Covered | Goals | Sample Page Key | Sample Screenshot Call ID |',
    '|---|---|---|---|---|---|',
    ...ALL_NAMED_QA_ROUTES.map((desc) => {
      const ev = suiteResult.routeCoverage.perRouteEvidence[desc.routeId];
      return `| \`${ev.routeId}\` | \`${ev.canonicalRoute}\` | ${ev.covered ? 'YES' : 'NO'} | ${ev.goalIds.join(', ') || '-'} | \`${ev.samplePageKey ?? '-'}\` | \`${ev.sampleScreenshotCallId ?? '-'}\` |`;
    }),
    '',
    '## Authoritative Verified UX Findings',
    '',
    ...(suiteResult.findings.length === 0
      ? ['- No independently verified UX findings in this suite run.']
      : suiteResult.findings.map(
          (f) =>
            `- **[Goal ${f.goalId}] [${f.id}] [${f.severity}] ${f.page} (${f.viewport})** — ${f.summary} (snapshotCallId: \`${f.snapshotCallId ?? 'n/a'}\`, screenshotCallId: \`${f.screenshotCallId ?? 'n/a'}\`, sha256: \`${f.screenshotSha256 ?? 'n/a'}\`)`,
        )),
    '',
  ];
  await writeFile(
    join(options.outputDir, 'ai-ux-suite-summary.md'),
    sanitizeTmpDirPaths(suiteMdLines.join('\n')),
    'utf8',
  );

  return suiteResult;
}

export interface ParsedAiBrowserQaCliArgs {
  readonly live: boolean;
  readonly goals: readonly AiQaGoalId[] | null;
  readonly outputDir: string;
  readonly modelId?: string;
  readonly maxBudgetMicroUsd?: bigint;
}

export function parseAiBrowserQaCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedAiBrowserQaCliArgs {
  let live = false;
  let rawGoal: string | undefined;
  let outputDir = resolve(
    process.cwd(),
    env['OPC_AI_QA_OUTPUT_DIR'] ?? 'test-results/ai-browser-qa',
  );
  let modelId: string | undefined;
  let maxBudgetMicroUsd: bigint | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--live') {
      live = true;
    } else if (arg.startsWith('--goal=')) {
      rawGoal = arg.slice('--goal='.length).trim();
    } else if (arg === '--goal' && argv[i + 1] !== undefined) {
      rawGoal = argv[++i]!.trim();
    } else if (arg.startsWith('--output-dir=')) {
      outputDir = resolve(process.cwd(), arg.slice('--output-dir='.length).trim());
    } else if (arg === '--output-dir' && argv[i + 1] !== undefined) {
      outputDir = resolve(process.cwd(), argv[++i]!.trim());
    } else if (arg.startsWith('--model=')) {
      modelId = arg.slice('--model='.length).trim();
    } else if (arg === '--model' && argv[i + 1] !== undefined) {
      modelId = argv[++i]!.trim();
    } else if (arg.startsWith('--max-budget-micro-usd=')) {
      maxBudgetMicroUsd = BigInt(arg.slice('--max-budget-micro-usd='.length).trim());
    } else if (arg === '--max-budget-micro-usd' && argv[i + 1] !== undefined) {
      maxBudgetMicroUsd = BigInt(argv[++i]!.trim());
    }
  }

  let goals: readonly AiQaGoalId[] | null = null;
  if (rawGoal !== undefined && rawGoal.length > 0) {
    const loweredWhole = rawGoal.toLowerCase();
    if (loweredWhole === 'all') {
      goals = [...ALL_AI_QA_GOAL_IDS];
    } else if (loweredWhole === 'core') {
      goals = [...CORE_AI_QA_GOAL_IDS];
    } else if (loweredWhole === 'deep') {
      goals = [...DEEP_AI_QA_GOAL_IDS];
    } else {
      const validSet = new Set<string>(ALL_AI_QA_GOAL_IDS);
      const parsedGoals: AiQaGoalId[] = [];
      const pushGoal = (goalId: AiQaGoalId): void => {
        if (!parsedGoals.includes(goalId)) {
          parsedGoals.push(goalId);
        }
      };
      for (const token of rawGoal.split(',')) {
        const trimmed = token.trim();
        if (trimmed.length === 0) {
          continue;
        }
        const lowered = trimmed.toLowerCase();
        if (lowered === 'core') {
          for (const id of CORE_AI_QA_GOAL_IDS) pushGoal(id);
          continue;
        }
        if (lowered === 'deep') {
          for (const id of DEEP_AI_QA_GOAL_IDS) pushGoal(id);
          continue;
        }
        if (lowered === 'all') {
          for (const id of ALL_AI_QA_GOAL_IDS) pushGoal(id);
          continue;
        }
        const upper = trimmed.toUpperCase();
        if (!validSet.has(upper)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Unknown AI Browser QA goal "${token}". Expected A-K, "core", "deep", "all", or comma-separated list.`,
          );
        }
        pushGoal(upper as AiQaGoalId);
      }
      if (parsedGoals.length === 0) {
        throw new OpcError('VALIDATION_ERROR', 'Empty --goal specification');
      }
      goals = parsedGoals;
    }
  }

  return {
    live,
    goals,
    outputDir,
    ...(modelId !== undefined && modelId.length > 0 ? { modelId } : {}),
    ...(maxBudgetMicroUsd !== undefined ? { maxBudgetMicroUsd } : {}),
  };
}

const isMainEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const cli = parseAiBrowserQaCliArgs(process.argv.slice(2));
  if (cli.goals !== null) {
    runAiBrowserQaSuite({
      outputDir: cli.outputDir,
      goals: cli.goals,
      ...(cli.live ? { liveVision: true } : {}),
      ...(cli.modelId !== undefined ? { liveModelId: cli.modelId } : {}),
      ...(cli.maxBudgetMicroUsd !== undefined
        ? { maxBudgetMicroUsd: cli.maxBudgetMicroUsd }
        : {}),
    })
      .then((suite) => {
        console.log(
          `[ai-browser-qa] Suite ${suite.suiteStatus} (${suite.mode}) goals=${suite.requestedGoals.join(',')} routes=${suite.routeCoverage.coveredRoutes.length}/${suite.routeCoverage.totalNamedRoutes} spend=${suite.totalSpendMicroUsd}/${suite.invocationMaxBudgetMicroUsd} findings=${suite.findings.length}`,
        );
        if (suite.suiteStatus !== 'PASSED') {
          process.exitCode = 1;
        }
      })
      .catch((err) => {
        console.error('[ai-browser-qa] Suite Failed:', err);
        process.exitCode = 1;
      });
  } else {
    runAiBrowserQaSession({
      outputDir: cli.outputDir,
      ...(cli.live ? { liveVision: true } : {}),
      ...(cli.modelId !== undefined ? { liveModelId: cli.modelId } : {}),
      ...(cli.maxBudgetMicroUsd !== undefined
        ? { maxBudgetMicroUsd: cli.maxBudgetMicroUsd }
        : {}),
    })
      .then((result) => {
        console.log(
          `[ai-browser-qa] Completed (${result.mode}) calls=${result.toolCalls.length} screenshots=${result.savedScreenshots.length} findings=${result.findings.length} tokenLeaked=${result.tokenLeaked}`,
        );
        if (result.tokenLeaked) {
          process.exitCode = 1;
        }
      })
      .catch((err) => {
        console.error('[ai-browser-qa] Failed:', err);
        process.exitCode = 1;
      });
  }
}
