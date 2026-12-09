import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  AI_QA_GOALS,
  ALL_AI_QA_GOAL_IDS,
  ALL_NAMED_QA_ROUTES,
  buildQaMcpIsolationPolicy,
  computeNormalizedMainContentHash,
  createPostClaimWorkerTicker,
  createScopedExternalMcpFetchFn,
  extractMainViewSnapshotLines,
  formatAll16RoutesMentalMapForPrompt,
  hasValidCanonicalHashRouteShape,
  parseRouterFaithfulPageIdentity,
  startEphemeralLoopbackMcpServer,
  verifyObservedRouteMainContent,
  type AiQaGoalDefinition,
  type AiQaGoalId,
  type AiQaGoalVerificationResult,
  type ObservedQaRouteId,
  type ObservedRouteMainContentVerification,
  type ParsedRouterPageIdentity,
  type PostClaimWorkerTickerHandle,
  type QaNamedRouteDescriptor,
} from './ai-browser-qa-goals.js';

export {
  AI_QA_GOALS,
  ALL_AI_QA_GOAL_IDS,
  ALL_NAMED_QA_ROUTES,
  buildQaMcpIsolationPolicy,
  computeNormalizedMainContentHash,
  createPostClaimWorkerTicker,
  createScopedExternalMcpFetchFn,
  extractMainViewSnapshotLines,
  formatAll16RoutesMentalMapForPrompt,
  hasValidCanonicalHashRouteShape,
  parseRouterFaithfulPageIdentity,
  startEphemeralLoopbackMcpServer,
  verifyObservedRouteMainContent,
  type AiQaGoalDefinition,
  type AiQaGoalId,
  type AiQaGoalVerificationResult,
  type ObservedQaRouteId,
  type ObservedRouteMainContentVerification,
  type ParsedRouterPageIdentity,
  type PostClaimWorkerTickerHandle,
  type QaNamedRouteDescriptor,
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
  readonly screenshotCallId?: string | null;
  readonly screenshotPath: string | null;
}

export interface SavedQaScreenshot {
  readonly callId: string;
  readonly path: string;
  readonly byteLength: number;
  readonly mimeType?: 'image/png' | 'image/jpeg' | 'image/webp';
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

function toPortableReportPath(baseDir: string, filePath: string): string {
  const rel = relative(baseDir, filePath);
  if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) {
    return toPortablePath(rel);
  }
  return toPortablePath(filePath);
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

      // Pair 1-to-1 with an unbound explicit snapshot in the exact same epoch/viewport/pageKey/hash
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
      const nearestFollowing = sameEpochMatching.find((snap) => snap.callIndex > shot.callIndex);
      const pairedExplicit = nearestPreceding ?? nearestFollowing ?? null;

      if (pairedExplicit !== null) {
        pairedExplicit.boundScreenshotCallId = shot.call.callId;
        pairedExplicit.boundScreenshotPath = portablePath;
        pairedExplicit.bindingConfidence = 'bracketed';
        boundScreenshotsByCallId.set(shot.call.callId, {
          callId: shot.call.callId,
          path: portablePath,
          byteLength: savedPng.byteLength,
          mimeType: 'image/png',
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

      const targetSnap =
        precedingSnap.boundScreenshotCallId === null
          ? precedingSnap
          : followingSnap.boundScreenshotCallId === null
            ? followingSnap
            : null;
      if (targetSnap !== null) {
        targetSnap.boundScreenshotCallId = shot.call.callId;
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
            screenshotPath: portablePath,
            expectedRoute: precedingSnap.hashRoute,
            routeMatched: precedingSnap.hashRoute.length > 0,
            contentVerified: precedingSnap.contentVerified,
            matchedLandmark: precedingSnap.matchedLandmark,
          },
        });
      }

      const anchor = targetSnap ?? precedingSnap;
      boundScreenshotsByCallId.set(shot.call.callId, {
        callId: shot.call.callId,
        path: portablePath,
        byteLength: savedPng.byteLength,
        mimeType: 'image/png',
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

    // Single-sided explicit snapshot in the same stateEpoch
    if (requireBracketed) {
      unboundScreenshotCallIds.push(shot.call.callId);
      continue;
    }

    const onlySnap = (precedingSnap ?? followingSnap)!;
    if (onlySnap.boundScreenshotCallId === null) {
      onlySnap.boundScreenshotCallId = shot.call.callId;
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

function doesParsedHashRouteMatchBound(
  parsedFinding: ParsedRouterPageIdentity,
  bound: BoundQaScreenshot,
  isBoundConcreteEntityRoute: boolean,
  boundHasEntityQuery: boolean,
  rawClaimHadQuery: boolean,
): boolean {
  if (parsedFinding.pageKey === bound.pageKey) {
    return true;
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
): boolean {
  const normalized = findingPage.trim().replace(/\s+/g, ' ');
  if (normalized.length === 0) {
    return false;
  }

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
    return normalized === bound.pageKey || normalized === bound.hashRoute;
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
        `- screenshotCallId="${entry.callId}" | page="${entry.pageKey}" | hashRoute="${entry.hashRoute}" | routeId="${entry.routeId ?? 'unknown'}" | viewport="${entry.viewport}" | snapshotCallId="${entry.snapshotCallId}" | confidence="${entry.bindingConfidence}"`,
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
    const screenshotCallIdRaw = raw['screenshotCallId'];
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
      screenshotCallId,
      screenshotPath: resolvedScreenshotPath,
    });
  }

  return validatedFindings;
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
  }): void => {
    findings.push({
      id: f.id,
      page: input.pageLabel,
      viewport: input.viewport,
      criterion: f.criterion,
      severity: f.severity,
      summary: f.summary,
      evidenceCallIds: [input.snapshotCallId],
      screenshotCallId: input.screenshotCallId,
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
      pushFinding({
        id: 'UX-QA-NAV-01',
        criterion: '导航清晰度：工作台核心一级导航入口可发现性',
        severity: 'P2',
        summary: `工作台首页主导航缺少核心一级入口（缺失：${missingNavs.join('、')}），新用户难以快速定位核心工作流。`,
      });
    }
  }

  // Rule 1 — Jargon & raw technical identifiers in Workspace views
  if (input.area !== 'ops') {
    const jargonMatches: string[] = [];
    const uuidMatches = visibleText.match(WORKSPACE_RAW_UUID_REGEX) ?? [];
    for (const u of uuidMatches) {
      jargonMatches.push(`UUID(${u})`);
    }
    const stackMatches = visibleText.match(WORKSPACE_STACK_TRACE_REGEX) ?? [];
    for (const s of stackMatches) {
      jargonMatches.push(`StackTrace(${truncateSingleLine(s, 60)})`);
    }
    const tokenMatches = visibleText.match(WORKSPACE_INTERNAL_TOKEN_REGEX) ?? [];
    for (const t of tokenMatches) {
      jargonMatches.push(`InternalToken(${t})`);
    }
    const uniqueJargon = [...new Set(jargonMatches)];
    if (uniqueJargon.length > 0) {
      pushFinding({
        id: 'UX-QA-JARGON-01',
        criterion: '专业术语与原始技术标识符隔离（工作台禁止裸露 UUID / 堆栈 / 内部状态枚举）',
        severity: 'P1',
        summary: `用户工作台可见界面直接暴露了原始技术标识符或内部状态词（检出：${uniqueJargon.slice(0, 5).join(', ')}），应转换为面向业务用户的自然语言表达。`,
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
      pushFinding({
        id: 'UX-QA-LANG-01',
        criterion: '中英文混用与 Workspace/Operations 信息架构语言一致性',
        severity: 'P1',
        summary: `AI 运维空间存在未中文化的一级导航、标题或关键控制项（检出：${[...untranslatedTerms].join(', ')}），与中文工作台造成明显的认知割裂。`,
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
        statusIssues.push(`同一状态上下文同时出现失败与冲突状态词（${truncateSingleLine(current, 70)}）`);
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
          `相邻任务状态行存在语义冲突（${truncateSingleLine(`${current} | ${next}`, 80)}）`,
        );
        foundContradiction = true;
        break;
      }
    }

    // 3b. Raw English status enum exposed in Workspace views
    if (input.area !== 'ops') {
      const rawStatusEnums = [...new Set(visibleText.match(WORKSPACE_RAW_STATUS_ENUM_REGEX) ?? [])];
      if (rawStatusEnums.length > 0 && !foundContradiction) {
        statusIssues.push(`工作台直接暴露未翻译的状态枚举（${rawStatusEnums.slice(0, 5).join(', ')}）`);
      } else if (rawStatusEnums.length > 0 && foundContradiction) {
        statusIssues.push(`含原始状态枚举（${rawStatusEnums.slice(0, 5).join(', ')}）`);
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
    const latestObserved = observedPages.at(-1);
    if (latestObserved !== undefined) {
      latestObserved.screenshotCallId = shotCallId;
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
      {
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
      },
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
    ' (2) Observe results dynamically after each action and replan if blocked or if a control is below the fold. Avoid calling the identical tool+args 3 times in a row or alternating snapshot/screenshot without an intervening action.' +
    goalScopeNote +
    `\n16-Route Console Mental Map (select ONLY routes relevant to the goal):\n${routesMentalMap}` +
    `\nEvaluate human-centered UX across all 10 Section VII dimensions: ${dimensionsList}.` +
    `\nTo finish, emit an outer AgentHarness complete decision with BOTH required string fields "summary" and "outputText": {"type":"complete","summary":"<short 1-sentence outcome summary>","outputText":"<JSON-encoded string>"}.` +
    '\nThe JSON inside "outputText" MUST have shape {"goalCompleted":boolean,"goalSummary":string,"stepsTaken":[string,...],"blockers":[string,...],"findings":[{"id":string,"page":string,"viewport":string,"criterion":string,"severity":"P0"|"P1"|"P2"|"P3","summary":string,"userAction":string,"expectedBehavior":string,"actualBehavior":string,"evidenceCallIds":[string,...],"screenshotCallId":string}]}.' +
    ' Omit screenshotPath (the runner resolves the exact saved PNG path automatically from screenshotCallId). Every evidenceCallIds entry must reference an actual executed MCP callId, and EVERY finding MUST include all 7 required fields (evidenceCallIds, page, viewport, screenshotCallId, userAction, expectedBehavior, actualBehavior) with screenshotCallId, page, and viewport EXACTLY matching an entry in the Verified Screenshot Observation Ledger (omitting fields or citing mismatched/cross-page/cross-task/drifted/fabricated screenshots fails validation).'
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
  }> = [];
  const plannedScreenshotPathByCallId = new Map<string, string>();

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
    plannedCaptures.push({ callId: capture.callId, outPath, capture });
    const existingPlanned = plannedScreenshotPathByCallId.get(capture.callId);
    if (
      existingPlanned === undefined ||
      (capture.mimeType === 'image/png' && !existingPlanned.toLowerCase().endsWith('.png'))
    ) {
      plannedScreenshotPathByCallId.set(capture.callId, outPath);
    }
    rawLiveScreenshots.push({
      callId: capture.callId,
      mimeType: capture.mimeType,
      bytes: capture.bytes,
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
          preSetup?.allowedExternalMcpUrl ?? null,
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
    const flushCapturedScreenshots = async (): Promise<SavedQaScreenshot[]> => {
      const saved: SavedQaScreenshot[] = [];
      for (const entry of plannedCaptures) {
        const { callId, outPath, capture: cap } = entry;
        await writeFile(outPath, cap.bytes);
        if (cap.mimeType === 'image/png') {
          const diskBytes = await readFile(outPath);
          if (diskBytes.byteLength < PNG_MAGIC.byteLength || !diskBytes.subarray(0, 8).equals(PNG_MAGIC)) {
            throw new Error(`Captured screenshot failed PNG magic header verification: ${outPath}`);
          }
        }
        const existingSaved = savedScreenshotPathsByCallId.get(callId);
        if (
          existingSaved === undefined ||
          (cap.mimeType === 'image/png' && !existingSaved.toLowerCase().endsWith('.png'))
        ) {
          savedScreenshotPathsByCallId.set(callId, outPath);
        }
        saved.push({
          callId,
          path: outPath,
          byteLength: cap.byteLength,
          mimeType: cap.mimeType,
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
      options.maxIterations ?? (mode === 'live-multimodal' ? 40 : 20);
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
          {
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
          },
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
          {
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
          },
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

    const liveCorrelation =
      mode === 'live-multimodal'
        ? correlateLiveObservedPagesAndScreenshots({
            recordedCalls,
            savedScreenshots,
            defaultViewport: '1440x900',
            expectedSnapshotToolName: snapToolName,
            expectedScreenshotToolName: shotToolName,
            requireBracketedScreenshots: effectiveRequireBracketed,
          })
        : null;

    let finalFindings: AiBrowserQaFinding[];
    try {
      finalFindings =
        mode === 'live-multimodal'
          ? parseAndValidateLiveQaOutput({
              verifiedArtifactText: verifiedText,
              recordedCalls,
              savedScreenshots,
              defaultViewport: '1440x900',
              expectedSnapshotToolName: snapToolName,
              expectedScreenshotToolName: shotToolName,
              requireBracketedScreenshots: effectiveRequireBracketed,
              ...(liveCorrelation !== null ? { correlation: liveCorrelation } : {}),
            })
          : getDriverFindings().map((f) => {
              const matchedShot =
                f.screenshotCallId !== undefined && f.screenshotCallId !== null
                  ? savedScreenshotPathsByCallId.get(f.screenshotCallId) ?? null
                  : null;
              const resolvedPath =
                matchedShot ?? (f.screenshotPath !== null ? toPortablePath(f.screenshotPath) : null);
              return {
                ...f,
                screenshotPath: resolvedPath,
              };
            });
    } catch (validationErr: unknown) {
      const accounting = readSessionAccounting();
      await writeFile(
        join(options.outputDir, 'ai-browser-qa-partial-trace.json'),
        JSON.stringify(
          {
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
          },
          null,
          2,
        ),
        'utf8',
      ).catch(() => undefined);
      throw validationErr;
    }

    const observedPages: readonly ObservedVisitedPage[] =
      mode === 'deterministic-snapshot'
        ? getDriverObservedPages().map((page) => {
            const flushedPath =
              page.screenshotCallId !== null
                ? savedScreenshotPathsByCallId.get(page.screenshotCallId) ?? null
                : null;
            return {
              ...page,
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
    };

    await writeFile(
      join(options.outputDir, 'ai-browser-qa-trace.json'),
      JSON.stringify(portableTracePayload, null, 2),
      'utf8',
    );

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
      '## Observed UX Findings',
      '',
      ...(portableTracePayload.findings.length === 0
        ? ['- No UX issues detected in this pass.']
        : portableTracePayload.findings.map(
            (f) =>
              `- **[${f.id}] [${f.severity}] ${f.page} (${f.viewport})** — ${f.summary}${f.userAction ? ` | Action: ${f.userAction} | Expected: ${f.expectedBehavior ?? ''} | Actual: ${f.actualBehavior ?? ''}` : ''} (callIds: \`${f.evidenceCallIds.join(', ')}\`, screenshotCallId: \`${f.screenshotCallId ?? 'n/a'}\`, screenshot: \`${f.screenshotPath ?? 'n/a'}\`)`,
          )),
      '',
    ];
    await writeFile(join(options.outputDir, 'ai-browser-qa-trace.md'), mdLines.join('\n'), 'utf8');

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

      for (const finding of runResult.findings) {
        allFindings.push({ ...finding, goalId });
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
        findingsCount: runResult.findings.length,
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
  const isFullAllGoalsSuite = ALL_AI_QA_GOAL_IDS.every((id) => requestedGoalSet.has(id));
  const allRequestedGoalsPassed =
    goalOutcomes.length === options.goals.length &&
    goalOutcomes.every((g) => g.status === 'passed');

  const suitePassed =
    allRequestedGoalsPassed &&
    haltedReason === null &&
    !anyBillingUnresolved &&
    !anyBudgetExhausted &&
    !tokenLeakedAny &&
    (!isFullAllGoalsSuite || missingRoutes.length === 0);

  const suiteStatus: AiBrowserQaSuiteStatus = anyBillingUnresolved
    ? 'FAILED_BILLING_UNRESOLVED'
    : anyBudgetExhausted
      ? 'INCOMPLETE_BUDGET_EXHAUSTED'
      : suitePassed
        ? 'PASSED'
        : 'FAILED';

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
  };

  await writeFile(
    join(options.outputDir, 'ai-ux-suite-summary.json'),
    JSON.stringify(suiteResult, null, 2),
    'utf8',
  );

  const suiteMdLines = [
    '# OPC OS AI Browser UX QA Suite Summary',
    '',
    `- **Suite Status**: \`${suiteResult.suiteStatus}\``,
    `- **Mode**: \`${suiteResult.mode}\``,
    `- **Requested Goals**: ${suiteResult.requestedGoals.map((g) => `\`${g}\``).join(', ')}`,
    `- **Invocation Spend / Cap (micro-USD)**: \`${suiteResult.totalSpendMicroUsd}\` / \`${suiteResult.invocationMaxBudgetMicroUsd}\` (Remaining: \`${suiteResult.remainingBudgetMicroUsd}\`)`,
    `- **16-Route Coverage**: \`${suiteResult.routeCoverage.coveredRoutes.length}/${suiteResult.routeCoverage.totalNamedRoutes}\`${suiteResult.routeCoverage.missingRoutes.length > 0 ? ` (Missing: ${suiteResult.routeCoverage.missingRoutes.map((r) => `\`${r}\``).join(', ')})` : ' (COMPLETE)'}`,
    `- **Token Leakage Check**: \`${suiteResult.tokenLeakedAny ? 'LEAKED' : 'CLEAN'}\``,
    ...(suiteResult.haltedReason !== null ? [`- **Halted Reason**: ${suiteResult.haltedReason}`] : []),
    '',
    '## Goal Results',
    '',
    '| Goal | Title | Status | Spend (micro-USD) | Findings | Notes |',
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
  ];
  await writeFile(
    join(options.outputDir, 'ai-ux-suite-summary.md'),
    suiteMdLines.join('\n'),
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
    if (rawGoal.toLowerCase() === 'all') {
      goals = [...ALL_AI_QA_GOAL_IDS];
    } else {
      const validSet = new Set<string>(ALL_AI_QA_GOAL_IDS);
      const parsedGoals: AiQaGoalId[] = [];
      for (const token of rawGoal.split(',')) {
        const upper = token.trim().toUpperCase();
        if (upper.length === 0) {
          continue;
        }
        if (!validSet.has(upper)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Unknown AI Browser QA goal "${token}". Expected A, B, C, D, E, F, G, comma-separated list, or "all".`,
          );
        }
        if (!parsedGoals.includes(upper as AiQaGoalId)) {
          parsedGoals.push(upper as AiQaGoalId);
        }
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
