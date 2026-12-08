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
import { createTask, transitionTask } from '../packages/kernel/src/index.js';
import { AgentHarness, type ExecutionProfileCandidate } from '../packages/runtime/src/index.js';
import { OpcError, nonNegativeMicroUsd } from '../packages/shared/src/index.js';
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

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface AiBrowserQaFinding {
  readonly id: string;
  readonly page: string;
  readonly viewport: string;
  readonly criterion: string;
  readonly severity: 'P0' | 'P1' | 'P2' | 'P3';
  readonly summary: string;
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

export type ObservedQaRouteId = 'home' | 'tasks' | 'approvals' | 'ops-agents';

export interface ObservedVisitedPage {
  readonly routeId?: ObservedQaRouteId;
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

export interface AiBrowserQaRunResult {
  readonly mode: 'deterministic-snapshot' | 'live-multimodal';
  readonly modelId: string;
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

export interface ValidateLiveQaOutputInput {
  readonly verifiedArtifactText: string;
  readonly recordedCalls: readonly RecordedMcpCallEntry[];
  readonly savedScreenshots: readonly SavedQaScreenshot[];
  readonly expectedScreenshotToolName?: string;
}

/**
 * Parses and strictly validates the live multimodal QA completion payload against actual
 * recorded MCP tool calls and verified captured PNG screenshots.
 */
export function parseAndValidateLiveQaOutput(
  input: ValidateLiveQaOutputInput,
): AiBrowserQaFinding[] {
  const expectedScreenshotToolName =
    input.expectedScreenshotToolName ?? DEFAULT_SCREENSHOT_TOOL_NAME;

  const executedCallIds = new Set(
    input.recordedCalls.filter((call) => !call.rejectedByPolicy).map((call) => call.callId),
  );
  const verifiedScreenshotCallIds = new Set(
    input.recordedCalls
      .filter(
        (call) =>
          !call.rejectedByPolicy &&
          !call.outerIsError &&
          !call.remoteIsError &&
          call.toolName === expectedScreenshotToolName,
      )
      .map((call) => call.callId),
  );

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
      if (!executedCallIds.has(cid)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Live QA finding[${idx}] ("${id}") references unrecorded or policy-rejected callId "${cid}".`,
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

export interface ObservedRouteMainContentVerification {
  readonly verified: boolean;
  readonly matchedLandmark: string | null;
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

interface ParsedAriaNodeLine {
  readonly role: string;
  readonly name: string;
}

const MAIN_LANDMARK_LINE_REGEX = /^\s*-\s+'?main(?=$|[\s:[\]'"])/i;
const SHARED_CHROME_LANDMARK_LINE_REGEX =
  /^\s*-\s+'?(?:complementary|navigation|banner|contentinfo)(?=$|[\s:[\]'"])/i;
const ARIA_ROLE_NAME_LINE_REGEX = /^\s*-\s+'?([a-zA-Z0-9_-]+)\s+"((?:[^"\\]|\\.)*)"/;

function extractMainViewSnapshotLines(snapshotText: string): readonly string[] {
  const lines = snapshotText.split(/\r?\n/);
  const hasMainLandmark = lines.some((line) => MAIN_LANDMARK_LINE_REGEX.test(line));

  if (hasMainLandmark) {
    const mainLines: string[] = [];
    let activeMainIndent: number | null = null;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      if (trimmed.startsWith('```') || trimmed.startsWith('###')) {
        activeMainIndent = null;
        continue;
      }
      const indent = line.search(/\S/);
      if (activeMainIndent !== null) {
        if (indent > activeMainIndent) {
          mainLines.push(line);
          continue;
        }
        activeMainIndent = null;
      }
      if (MAIN_LANDMARK_LINE_REGEX.test(line)) {
        activeMainIndent = indent;
      }
    }
    return mainLines;
  }

  // Fallback when a snapshot omits an explicit `- main` container:
  // still strip shared chrome subtrees (`complementary`, `navigation`, `banner`, `contentinfo`).
  const nonChromeLines: string[] = [];
  let skippedChromeIndent: number | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith('```') ||
      trimmed.startsWith('###') ||
      /^(?:-\s*)?Page URL:/i.test(trimmed) ||
      /^(?:-\s*)?Page Title:/i.test(trimmed)
    ) {
      skippedChromeIndent = null;
      continue;
    }
    const indent = line.search(/\S/);
    if (skippedChromeIndent !== null) {
      if (indent > skippedChromeIndent) {
        continue;
      }
      skippedChromeIndent = null;
    }
    if (SHARED_CHROME_LANDMARK_LINE_REGEX.test(line)) {
      skippedChromeIndent = indent;
      continue;
    }
    nonChromeLines.push(line);
  }
  return nonChromeLines;
}

function parseAriaRoleNameNodes(lines: readonly string[]): readonly ParsedAriaNodeLine[] {
  const nodes: ParsedAriaNodeLine[] = [];
  for (const line of lines) {
    if (line.includes('[aria-hidden]')) {
      continue;
    }
    const match = ARIA_ROLE_NAME_LINE_REGEX.exec(line);
    if (match === null) {
      continue;
    }
    const role = match[1]!.toLowerCase();
    const name = match[2]!.replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    if (name.length === 0) {
      continue;
    }
    nodes.push({ role, name });
  }
  return nodes;
}

const ROUTE_MAIN_LANDMARK_MATCHERS: Readonly<
  Record<ObservedQaRouteId, readonly ((node: ParsedAriaNodeLine) => boolean)[]>
> = {
  home: [
    (n) => n.role === 'form' && n.name.includes('向 AI 团队发起新工作'),
    (n) => n.role === 'region' && n.name.includes('欢迎概览'),
    (n) => n.role === 'textbox' && n.name.includes('描述你想交给 AI 团队完成的工作'),
    (n) => n.role === 'button' && n.name.includes('交给 AI 团队规划'),
    (n) => n.role === 'region' && n.name.includes('工作进展'),
    (n) =>
      n.role === 'heading' &&
      (n.name.includes('工作进展') ||
        n.name.includes('需要 AI 团队帮你') ||
        n.name.includes('今天想推进什么')),
    (n) => n.role === 'button' && n.name.includes('继续最近对话'),
  ],
  tasks: [
    (n) => n.role === 'heading' && n.name.includes('我的任务'),
    (n) => n.role === 'region' && n.name.includes('任务筛选与检索'),
    (n) => n.role === 'tablist' && n.name.includes('任务状态分类筛选'),
    (n) => n.role === 'button' && n.name.includes('新建 AI 工作委托'),
    (n) => n.role === 'searchbox' && n.name.includes('搜索任务'),
    (n) =>
      n.role === 'button' &&
      (n.name.includes('历史全量检索') || n.name.includes('按任务 ID 直达')),
    (n) => n.role === 'region' && n.name.includes('任务列表'),
  ],
  approvals: [
    (n) => n.role === 'heading' && n.name.includes('待我审批'),
    (n) => n.role === 'tablist' && n.name.includes('待我审批队列分类'),
    (n) => n.role === 'button' && n.name.includes('刷新待办队列'),
    (n) =>
      n.role === 'tabpanel' &&
      (n.name.includes('外部动作授权') ||
        n.name.includes('待验收成果') ||
        n.name.includes('待澄清问题') ||
        n.name.includes('外部操作审批') ||
        n.name.includes('成果验收队列')),
    (n) => n.role === 'button' && n.name.includes('展开核对完整业务条款'),
  ],
  'ops-agents': [
    (n) => n.role === 'heading' && n.name.includes('智能体与组织架构'),
    (n) => n.role === 'tablist' && n.name.includes('Agent and Organization sub-views'),
    (n) => n.role === 'heading' && n.name.includes('部门与组织层级'),
    (n) => n.role === 'tab' && n.name.includes('组织架构与服务'),
    (n) =>
      n.role === 'button' &&
      (n.name.includes('一键安装 6 部门标准蓝图') ||
        n.name.includes('新建部门') ||
        n.name.includes('Create Department')),
  ],
};

function inferObservedQaRouteIdFromHash(hashRoute: string): ObservedQaRouteId | null {
  if (hashRoute === '#/home' || hashRoute === '/') return 'home';
  if (hashRoute === '#/tasks') return 'tasks';
  if (hashRoute === '#/approvals') return 'approvals';
  if (hashRoute === '#/ops/agents') return 'ops-agents';
  return null;
}

/**
 * Verifies that a Playwright MCP snapshot rendered main-view-specific destination landmarks
 * for the target route (never satisfied by shared sidebar/topbar navigation links alone or an
 * empty `- main` container).
 */
export function verifyObservedRouteMainContent(
  routeId: ObservedQaRouteId,
  snapshotText: string,
): ObservedRouteMainContentVerification {
  const mainLines = extractMainViewSnapshotLines(snapshotText);
  if (mainLines.length === 0) {
    return { verified: false, matchedLandmark: null };
  }
  const nodes = parseAriaRoleNameNodes(mainLines);
  const matchers = ROUTE_MAIN_LANDMARK_MATCHERS[routeId];
  for (const matches of matchers) {
    const matchedNode = nodes.find((node) => matches(node));
    if (matchedNode !== undefined) {
      return {
        verified: true,
        matchedLandmark: `${matchedNode.role} "${matchedNode.name}"`,
      };
    }
  }
  return { verified: false, matchedLandmark: null };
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

export interface RunAiBrowserQaOptions {
  readonly outputDir: string;
  readonly liveVision?: boolean;
  readonly maxBudgetMicroUsd?: bigint;
  readonly existingApp?: IsolatedOpcBrowserApp;
  readonly liveModelBaseUrl?: string;
  readonly liveModelId?: string;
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

  const screenshotsDir = join(options.outputDir, 'ai-qa-screenshots');
  await mkdir(screenshotsDir, { recursive: true });

  const capturedByCallId = new Map<string, ExternalMcpImageCapture[]>();
  const pendingLiveScreenshots: LiveVisionImageAttachment[] = [];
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
    pendingLiveScreenshots.push({
      callId: capture.callId,
      mimeType: capture.mimeType,
      bytes: capture.bytes,
    });
  };

  const ownsApp = options.existingApp === undefined;
  const app =
    options.existingApp ??
    (await startIsolatedOpcBrowserApp({
      onToolImageCapture: handleImageCapture,
    }));

  const qaServerId = 'qa_browser';
  const profileDir = join(
    app.externalMcpManager.getBrowserProfilesBaseDir(),
    app.companyId,
    `pw-mcp-profile-${randomUUID().slice(0, 8)}`,
  );
  const mcpOutDir = join(app.tempDir, `pw-mcp-output-${randomUUID().slice(0, 8)}`);
  await mkdir(profileDir, { recursive: true });
  await mkdir(mcpOutDir, { recursive: true });

  try {
    // Seed realistic pending approval & waiting clarification so the explorer sees real Founder data
    await app.seedWaitingUserClarificationTask({
      title: 'AI 探索任务：季度渠道预算分析',
    });
    await app.seedPendingApprovalAction({
      taskTitle: 'AI 探索审批：对外合作邮件确认',
    });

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

    await companyGateway.callTool({
      callId: `bootstrap-health-${randomUUID()}`,
      toolName: navToolName,
      arguments: { url: `${app.origin}/api/health` },
    });
    await companyGateway.callTool({
      callId: `bootstrap-token-${randomUUID()}`,
      toolName: evalToolName,
      arguments: {
        function: `() => { window.sessionStorage.setItem('opc_founder_token', ${JSON.stringify(app.founderToken)}); return 'ok'; }`,
      },
    });
    await companyGateway.callTool({
      callId: `bootstrap-home-${randomUUID()}`,
      toolName: navToolName,
      arguments: { url: `${app.origin}/#/home` },
    });

    // Confirm authenticated GET /api/session matches fixture companyId + principalId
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
    if (!sessionCheckText.includes(app.companyId) || !sessionCheckText.includes(app.founderPrincipalId)) {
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

    // Wrap companyGateway in strict allowlist RecordingMcpGateway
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

    const goalPrompt =
      '作为第一次使用 OPC OS 的负责人，请浏览工作台首页、查看我的任务与待审批队列、巡检 AI 运维空间的 Agent 组织管理，并结合真实页面快照与截图记录人机交互问题。';

    // Seed one claimable model-backed (T1) QA exploration task & step (zero background polling race)
    const qaTask = await createTask(app.bus, {
      companyId: app.companyId,
      actorPrincipalId: app.founderPrincipalId,
      idempotencyKey: `qa-explore-task:${randomUUID()}`,
      title: 'AI Browser QA Exploration Run',
      goal: goalPrompt,
      acceptanceCriteria: [
        'Use only real Playwright MCP tool calls',
        'Verify captured PNG screenshots',
        'Report only directly observed UX findings',
      ],
      envelopeId: app.operatingEnvelopeId,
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
    let meteredLiveGateway: MeteredLiveQaModelGateway | null = null;
    let modelId: string;
    let getDriverFindings: () => readonly AiBrowserQaFinding[] = () => [];
    let getDriverObservedPages: () => readonly ObservedVisitedPage[] = () => [];
    let getDriverVisitedPages: () => readonly string[] = () => [];
    let prepareModelRequest:
      | ReturnType<typeof createLiveVisionPrepareModelRequest>
      | undefined;

    const effectiveMaxBudgetMicroUsd = nonNegativeMicroUsd(
      options.maxBudgetMicroUsd ??
        BigInt(process.env['OPC_AI_QA_MAX_BUDGET_MICRO_USD'] ?? '500000'),
    );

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
        envelopeId: app.operatingEnvelopeId,
        providerAccount: app.providerAccountId,
        settlerPrincipalId: app.reconcilerPrincipalId,
        taskId: qaTask.result.taskId,
        stepId: qaStepId,
        maxSpendMicroUsd: effectiveMaxBudgetMicroUsd,
        pricingByModel,
        tokensPerImage: MAX_IMAGE_INPUT_TOKENS_PER_IMAGE,
      });
      modelGateway = meteredLiveGateway;
      prepareModelRequest = createLiveVisionPrepareModelRequest({
        getPendingScreenshots: () => pendingLiveScreenshots,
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
        getPlannedScreenshots: () =>
          plannedCaptures.map((entry) => ({
            callId: entry.callId,
            path: entry.outPath,
            byteLength: entry.capture.byteLength,
            mimeType: entry.capture.mimeType,
          })),
      });
      modelGateway = snapshotDriver.gateway;
      modelId = snapshotDriver.gateway.describe().modelId;
      getDriverFindings = snapshotDriver.getFindings;
      getDriverObservedPages = snapshotDriver.getObservedPages;
      getDriverVisitedPages = snapshotDriver.getVisitedPages;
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

    const liveOutputSchemaContract =
      mode === 'live-multimodal'
        ? ' You MUST capture at least 1 PNG screenshot via mcp.qa_browser.browser_take_screenshot before completing. Final complete.outputText MUST be valid JSON with shape {"findings":[{"id":string,"page":string,"viewport":string,"criterion":string,"severity":"P0"|"P1"|"P2"|"P3","summary":string,"evidenceCallIds":[string,...],"screenshotCallId":string,"screenshotPath"?:string}]}. Every evidenceCallIds entry must reference an actual executed MCP callId, and EVERY finding MUST include a non-empty "screenshotCallId" pointing to a recorded mcp.qa_browser.browser_take_screenshot callId whose PNG was captured during this run (omitting screenshotCallId or citing non-screenshot/fabricated callIds or unsaved screenshotPath fails validation).'
        : '';

    const serializedToolDescriptors = formatDiscoveredToolDescriptorsForPrompt(discoveredTools);

    const execResult = await harness.executeStep({
      companyId: app.companyId,
      actorPrincipalId: app.workerPrincipalId,
      reconcilerPrincipalId: app.reconcilerPrincipalId,
      stepId: qaStepId,
      providerAccountId: app.providerAccountId,
      constitutionPolicy:
        'You are an honest UX QA explorer operating OPC OS through Playwright MCP. Never fabricate actions or click results.',
      goalAcceptance: goalPrompt,
      taskContract: `Available browser MCP tools (invoke via {"type":"call_tool","toolName":string,"args":object} matching each tool's inputSchema): ${serializedToolDescriptors}.${liveOutputSchemaContract}`,
      profileCandidates,
      allowedDataRegions: ['us-east-1'],
      requiredCapabilities: ['json_mode', 'tool_calls'],
      dataSensitivity: 'internal',
      minQualityScore: 70,
      remainingBudgetMicroUsd: effectiveMaxBudgetMicroUsd,
      maxIterations: 20,
    });

    // F-012 / F-003: Fail closed if live metered gateway exceeded spend cap on authoritative usage
    // or ended with unresolved provider billing (e.g. final turn omitted usage).
    if (meteredLiveGateway !== null && meteredLiveGateway.spendCapExceeded) {
      throw new OpcError(
        'BUDGET_EXCEEDED',
        meteredLiveGateway.getSpendCapExceededReason() ??
          `Live AI Browser QA run exceeded spend cap (settled: ${meteredLiveGateway.settledSpendMicroUsd.toString()} micro-USD, max: ${effectiveMaxBudgetMicroUsd.toString()} micro-USD). Failing run closed.`,
        {
          settledSpendMicroUsd: meteredLiveGateway.settledSpendMicroUsd.toString(),
          maxSpendMicroUsd: effectiveMaxBudgetMicroUsd.toString(),
          reservedInFlightMicroUsd: meteredLiveGateway.reservedInFlightMicroUsd.toString(),
        },
      );
    }
    if (meteredLiveGateway !== null && meteredLiveGateway.billingUnresolved) {
      throw new OpcError(
        'BUDGET_EXCEEDED',
        `Live AI Browser QA run ended with unresolved provider billing (retained hold: ${meteredLiveGateway.reservedInFlightMicroUsd.toString()} micro-USD). Failing run closed.`,
        {
          reservedInFlightMicroUsd: meteredLiveGateway.reservedInFlightMicroUsd.toString(),
          settledSpendMicroUsd: meteredLiveGateway.settledSpendMicroUsd.toString(),
        },
      );
    }

    if (execResult.status !== 'SUBMITTED_FOR_VERIFICATION') {
      throw new Error(`Expected AgentHarness status SUBMITTED_FOR_VERIFICATION, got ${execResult.status}`);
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
      verifiedText.includes(app.founderToken) || serializedRecords.includes(app.founderToken);

    const finalFindings: AiBrowserQaFinding[] =
      mode === 'live-multimodal'
        ? parseAndValidateLiveQaOutput({
            verifiedArtifactText: verifiedText,
            recordedCalls,
            savedScreenshots,
            expectedScreenshotToolName: `mcp.${qaServerId}.browser_take_screenshot`,
          })
        : getDriverFindings().map((f) => {
            const matchedShot =
              f.screenshotCallId !== undefined && f.screenshotCallId !== null
                ? savedScreenshotPathsByCallId.get(f.screenshotCallId) ?? null
                : null;
            const resolvedPath = matchedShot ?? (f.screenshotPath !== null ? toPortablePath(f.screenshotPath) : null);
            return {
              ...f,
              screenshotPath: resolvedPath,
            };
          });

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
        : recordedCalls
            .filter(
              (c) =>
                !c.rejectedByPolicy &&
                !c.outerIsError &&
                !c.remoteIsError &&
                c.toolName === `mcp.${qaServerId}.browser_snapshot`,
            )
            .map((c) => {
              const info = parseSnapshotPageInfo(c.outputText);
              const inferredRouteId =
                info !== null ? inferObservedQaRouteIdFromHash(info.hashRoute) : null;
              const mainCheck =
                inferredRouteId !== null
                  ? verifyObservedRouteMainContent(inferredRouteId, c.outputText)
                  : null;
              const firstPngShot =
                savedScreenshots.find((s) => s.mimeType === 'image/png' && s.byteLength > 0) ??
                savedScreenshots[0] ??
                null;
              return {
                ...(inferredRouteId !== null ? { routeId: inferredRouteId } : {}),
                url: info?.url ?? '',
                hashRoute: info?.hashRoute ?? '',
                title: info?.title ?? null,
                snapshotCallId: c.callId,
                screenshotCallId: firstPngShot?.callId ?? null,
                screenshotPath: firstPngShot !== null ? toPortablePath(firstPngShot.path) : null,
                expectedRoute: info?.hashRoute ?? '',
                routeMatched: info !== null && info.hashRoute.length > 0,
                contentVerified:
                  mainCheck !== null ? mainCheck.verified : c.outputText.trim().length > 0,
                matchedLandmark: mainCheck !== null ? mainCheck.matchedLandmark : null,
              };
            })
            .filter((p) => p.hashRoute.length > 0);

    if (mode === 'deterministic-snapshot') {
      // F-002: Final post-flush verification against actual disk-verified saved PNGs
      assertAllObservedPagesVerifiedWithScreenshots({
        observedPages,
        recordedCalls,
        savedScreenshots,
        expectedScreenshotToolName: `mcp.${qaServerId}.browser_take_screenshot`,
        expectedSnapshotToolName: `mcp.${qaServerId}.browser_snapshot`,
      });
    }

    const visitedPages: readonly string[] =
      mode === 'deterministic-snapshot'
        ? getDriverVisitedPages()
        : [...new Set(observedPages.map((p) => p.hashRoute))];

    const proxyStats = app.proxy.getStats();
    const runResult: AiBrowserQaRunResult = {
      mode,
      modelId,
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
      proxyStats: {
        allowedCount: proxyStats.allowedCount,
        deniedCount: proxyStats.deniedEntries.length,
      },
      tokenLeaked,
    };

    const portableTracePayload = {
      ...runResult,
      observedPages: runResult.observedPages.map((page) => ({
        ...page,
        screenshotPath:
          page.screenshotPath !== null
            ? toPortableReportPath(options.outputDir, page.screenshotPath)
            : null,
      })),
      savedScreenshots: runResult.savedScreenshots.map((shot) => ({
        ...shot,
        path: toPortableReportPath(options.outputDir, shot.path),
      })),
      findings: runResult.findings.map((finding) => ({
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
      `- **Mode**: \`${runResult.mode}\``,
      `- **Model / Driver**: \`${runResult.modelId}\``,
      `- **AgentHarness Outcome**: \`${runResult.harnessStatus}\``,
      `- **Verified Step Result / Artifact**: \`${runResult.stepResultId}\` / \`${runResult.artifactId}\` (\`${runResult.verifiedArtifactBytes}\` bytes, SHA-256 verified)`,
      `- **Observed Visited Pages**: ${runResult.visitedPages.length > 0 ? runResult.visitedPages.map((p) => `\`${p}\``).join(', ') : 'none'}`,
      `- **Recorded MCP Tool Calls**: \`${runResult.toolCalls.length}\``,
      `- **Validated PNG Screenshots**: \`${runResult.savedScreenshots.length}\``,
      `- **Proxy Allowed Requests**: \`${runResult.proxyStats.allowedCount}\` (Denied: \`${runResult.proxyStats.deniedCount}\`)`,
      `- **Founder Token Leakage Check**: \`${runResult.tokenLeaked ? 'LEAKED' : 'CLEAN (0 occurrences)'}\``,
      '',
      '## Executed MCP Tool Trace',
      '',
      '| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |',
      '|---|---|---|---:|---|---|---:|',
      ...runResult.toolCalls.map(
        (c, idx) =>
          `| ${idx + 1} | \`${c.callId}\` | \`${c.toolName}\` | ${c.durationMs} | ${c.outerIsError} | ${c.remoteIsError} | ${c.capturedImageCount} |`,
      ),
      '',
      '## Observed UX Findings',
      '',
      ...(portableTracePayload.findings.length === 0
        ? ['- No UX issues detected in this automated snapshot pass.']
        : portableTracePayload.findings.map(
            (f) =>
              `- **[${f.id}] [${f.severity}] ${f.page} (${f.viewport})** — ${f.summary} (callIds: \`${f.evidenceCallIds.join(', ')}\`, screenshotCallId: \`${f.screenshotCallId ?? 'n/a'}\`, screenshot: \`${f.screenshotPath ?? 'n/a'}\`)`,
          )),
      '',
    ];
    await writeFile(join(options.outputDir, 'ai-browser-qa-trace.md'), mdLines.join('\n'), 'utf8');

    return runResult;
  } finally {
    await app.externalMcpManager.disconnectServer(qaServerId, app.companyId).catch(() => undefined);
    if (ownsApp) {
      await app.close();
    }
  }
}

const isMainEntry =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const liveFromCli = process.argv.slice(2).includes('--live');
  const outDir = resolve(
    process.cwd(),
    process.env['OPC_AI_QA_OUTPUT_DIR'] ?? 'test-results/ai-browser-qa',
  );
  runAiBrowserQaSession({
    outputDir: outDir,
    ...(liveFromCli ? { liveVision: true } : {}),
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
