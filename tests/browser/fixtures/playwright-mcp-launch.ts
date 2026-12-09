import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import {
  type ExternalMcpImageCapture,
  type McpGatewayPort,
  type McpToolCallRequest,
  type McpToolCallResult,
  type McpToolDescriptor,
  type ModelCapabilities,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelMessage,
  type ModelPricing,
  type ModelStreamEvent,
  type StdioExternalMcpServerConfig,
} from '../../../packages/gateway/src/index.js';
import { CommandBus, settleUsage } from '../../../packages/kernel/src/index.js';
import type {
  HarnessPrepareModelRequestInput,
  HarnessPreparedModelRequest,
} from '../../../packages/runtime/src/index.js';
import {
  OpcError,
  nonNegativeMicroUsd,
  type CompanyId,
  type EnvelopeId,
  type MicroUsd,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
} from '../../../packages/shared/src/index.js';

const requireFromHere = createRequire(import.meta.url);

export const CANONICAL_BROWSER_QA_TOOLS = [
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_resize',
  'browser_take_screenshot',
  'browser_wait_for',
  'browser_navigate_back',
] as const;

export const QA_ALLOWED_BROWSER_REMOTE_TOOLS = CANONICAL_BROWSER_QA_TOOLS;

export const MAX_LIVE_VISION_IMAGES_PER_REQUEST = 2;
export const MAX_IMAGE_INPUT_TOKENS_PER_IMAGE = 2_048;

/**
 * Conservative per-request provider-injected input token upper bounds, keyed by `providerId`.
 *
 * Measured Magpie Codex baseline (`docs/evidence/phase-0-probe-report.md:64`,
 * `docs/governance/IMPLEMENTATION_EVIDENCE.md:64-68`): a single 31-byte prompt with
 * `max_tokens: 16` records `5,423–5,459` injected prompt tokens. We reserve `6,000`
 * provider-overhead input tokens per Magpie request so caps below the documented real
 * provider baseline reject BEFORE dispatch with zero provider HTTP hits.
 */
export const PROVIDER_INJECTED_INPUT_TOKEN_BOUNDS: Readonly<Record<string, number>> = {
  magpie: 6_000,
};

/**
 * Resolves the conservative provider-injected input token bound for `providerId`, failing
 * closed when no documented bound or valid explicit override is available.
 */
export function resolveProviderInjectedInputTokenBound(
  providerId: string,
  explicitOverride?: number,
): number {
  if (explicitOverride !== undefined) {
    if (
      !Number.isInteger(explicitOverride) ||
      explicitOverride < 0 ||
      !Number.isSafeInteger(explicitOverride)
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Invalid providerOverheadInputTokens bound: ${String(explicitOverride)}`,
        { providerId, providerOverheadInputTokens: explicitOverride },
      );
    }
    return explicitOverride;
  }

  const normalizedProviderId = providerId.trim().toLowerCase();
  const knownBound = PROVIDER_INJECTED_INPUT_TOKEN_BOUNDS[normalizedProviderId];
  if (knownBound === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `No documented provider-injected input token overhead bound is configured for provider "${providerId}". Refusing live dispatch fail-closed.`,
      { providerId },
    );
  }
  return knownBound;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR_TYPE = Buffer.from('IHDR', 'ascii');
const MAX_REASONABLE_PNG_DIMENSION = 65_536;
const OVERSIZED_PNG_FALLBACK_TOKENS = 10_000_000;
const REQUEST_FRAMING_OVERHEAD_TOKENS = 64;
const MESSAGE_FRAMING_OVERHEAD_TOKENS = 16;

/**
 * Computes a strict conservative upper bound on vision input tokens for an image byte buffer:
 * - When bytes contain a valid PNG signature + IHDR chunk (bytes 16..23 = width/height),
 *   bounds tiled vision tokenization via
 *   `Math.max(minFloor, 1_600, Math.ceil(w/512) * Math.ceil(h/512) * 512 + 256, Math.ceil(bytes/128))`.
 * - Otherwise (non-PNG or truncated header), falls back to
 *   `Math.max(minFloor, 2_048, Math.ceil(bytes/128))`.
 */
export function estimateImageInputTokensFromBytes(
  bytes: Uint8Array,
  minTokensPerImage: number = MAX_IMAGE_INPUT_TOKENS_PER_IMAGE,
): number {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const byteBound = Math.ceil(buf.byteLength / 128);
  if (
    buf.byteLength >= 24 &&
    buf.subarray(0, 8).equals(PNG_SIGNATURE) &&
    buf.readUInt32BE(8) === 13 &&
    buf.subarray(12, 16).equals(PNG_IHDR_TYPE)
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) {
      if (width > MAX_REASONABLE_PNG_DIMENSION || height > MAX_REASONABLE_PNG_DIMENSION) {
        return Math.max(minTokensPerImage, OVERSIZED_PNG_FALLBACK_TOKENS, byteBound);
      }
      const tileBound = Math.ceil(width / 512) * Math.ceil(height / 512) * 512 + 256;
      return Math.max(minTokensPerImage, 1_600, tileBound, byteBound);
    }
  }
  return Math.max(minTokensPerImage, 2_048, byteBound);
}

function estimateImageInputTokensFromUrl(url: string, minTokensPerImage: number): number {
  const dataUrlMatch = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(url);
  if (dataUrlMatch !== null) {
    const base64Body = dataUrlMatch[1]!.replace(/\s+/g, '');
    const decoded = Buffer.from(base64Body, 'base64');
    return estimateImageInputTokensFromBytes(decoded, minTokensPerImage);
  }
  return Math.max(minTokensPerImage, 2_048, Math.ceil(Buffer.byteLength(url, 'utf8') / 128));
}

/**
 * Resolves the declared executable path from the lockfile-pinned `@playwright/mcp` package's
 * `package.json` `bin` field (never hardcoding an unverified subpath).
 */
export function resolvePinnedPlaywrightMcpBin(): string {
  const pkgPath = requireFromHere.resolve('@playwright/mcp/package.json');
  const rawPkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    readonly bin?: string | Record<string, string>;
  };
  let binRel: string | undefined;
  if (typeof rawPkg.bin === 'string') {
    binRel = rawPkg.bin;
  } else if (rawPkg.bin !== undefined && typeof rawPkg.bin === 'object') {
    binRel = rawPkg.bin['playwright-mcp'] ?? Object.values(rawPkg.bin)[0];
  }
  if (typeof binRel !== 'string' || binRel.trim().length === 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Pinned @playwright/mcp package.json does not declare a valid bin executable',
      { pkgPath },
    );
  }
  const binPath = resolve(dirname(pkgPath), binRel);
  if (!existsSync(binPath)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Resolved @playwright/mcp executable does not exist: ${binPath}`,
      { pkgPath, binPath },
    );
  }
  return binPath;
}

export interface HermeticPlaywrightMcpConfigOptions {
  readonly serverId: string;
  readonly companyId: string;
  readonly fixtureOrigin: string;
  readonly proxyUrl: string;
  readonly profileDir: string;
  readonly outputDir: string;
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
  readonly omitAllowedOrigins?: boolean;
  readonly allowOriginsForProxyAttributionTest?: boolean;
}

/**
 * Builds a non-persisted (`persist: false`) hermetic `@playwright/mcp` stdio server config
 * pointing directly at the pinned local package `bin` executable and Playwright's bundled Chromium,
 * routing all browser traffic (including loopback `127.0.0.1`) through the QA fail-closed proxy.
 */
export function buildHermeticPlaywrightMcpConfig(
  options: HermeticPlaywrightMcpConfigOptions,
): StdioExternalMcpServerConfig {
  const binPath = resolvePinnedPlaywrightMcpBin();
  const executablePath = chromium.executablePath();
  if (!existsSync(executablePath)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Playwright Chromium executable not found at ${executablePath}. Run "pnpm exec playwright install chromium".`,
      { executablePath },
    );
  }
  const width = options.viewportWidth ?? 1440;
  const height = options.viewportHeight ?? 900;

  const env: Record<string, string> = {};
  if (process.env['PLAYWRIGHT_BROWSERS_PATH'] !== undefined) {
    env['PLAYWRIGHT_BROWSERS_PATH'] = process.env['PLAYWRIGHT_BROWSERS_PATH'];
  }

  return {
    serverId: options.serverId,
    companyId: options.companyId,
    displayName: `QA Hermetic Playwright MCP (${options.serverId})`,
    transport: 'stdio',
    command: process.execPath,
    args: [
      binPath,
      '--headless',
      '--executable-path',
      executablePath,
      '--user-data-dir',
      options.profileDir,
      '--output-dir',
      options.outputDir,
      '--proxy-server',
      options.proxyUrl,
      '--proxy-bypass',
      '<-loopback>',
      ...(options.omitAllowedOrigins === true ||
      options.allowOriginsForProxyAttributionTest === true
        ? []
        : ['--allowed-origins', options.fixtureOrigin]),
      '--image-responses',
      'allow',
      '--viewport-size',
      `${width}x${height}`,
    ],
    ...(Object.keys(env).length > 0 ? { env } : {}),
    preset: 'playwright-browser',
    profileDir: options.profileDir,
    timeoutMs: 30_000,
  };
}

export interface RecordedMcpCallEntry {
  readonly callId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly durationMs: number;
  readonly outerIsError: boolean;
  readonly remoteIsError: boolean;
  readonly rejectedByPolicy: boolean;
  readonly thrownError: string | null;
  readonly outputText: string;
  readonly capturedImageCount: number;
  readonly snapshotContentHash?: string;
  readonly autoBracketAttempted?: boolean;
  readonly preScreenshotSnapshotText?: string | null;
  readonly postScreenshotSnapshotText?: string | null;
  readonly autoPreSnapshotContentHash?: string;
  readonly autoPostSnapshotContentHash?: string;
}

const MAIN_LANDMARK_LINE_REGEX = /^\s*-\s+'?main(?=$|[\s:[\]'"])/i;
const SHARED_CHROME_LANDMARK_LINE_REGEX =
  /^\s*-\s+'?(?:complementary|navigation|banner|contentinfo)(?=$|[\s:[\]'"])/i;
const DIALOG_LANDMARK_LINE_REGEX = /^\s*-\s+'?(?:alert)?dialog(?=$|[\s:[\]'"])/i;

export function extractMainViewSnapshotLines(snapshotText: string): readonly string[] {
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
  // strip shared chrome subtrees (`complementary`, `navigation`, `banner`, `contentinfo`).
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

export function extractDialogSnapshotLines(snapshotText: string): readonly string[] {
  const lines = snapshotText.split(/\r?\n/);
  const dialogLines: string[] = [];
  let activeDialogIndent: number | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('###')) {
      activeDialogIndent = null;
      continue;
    }
    const indent = line.search(/\S/);
    if (activeDialogIndent !== null) {
      if (indent > activeDialogIndent) {
        dialogLines.push(line);
        continue;
      }
      activeDialogIndent = null;
    }
    if (DIALOG_LANDMARK_LINE_REGEX.test(line)) {
      activeDialogIndent = indent;
      dialogLines.push(line);
    }
  }
  return dialogLines;
}

function normalizeSnapshotLineForHash(line: string): string {
  return line
    .replace(/\[ref=[^\]]+\]/g, '')
    .replace(/\[box=[^\]]+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Computes a deterministic SHA-256 hex digest over normalized main-view accessibility lines
 * (plus any open `dialog`/`alertdialog` subtrees rendered outside `main`), stripping volatile
 * `[ref=...]` and `[box=...]` attributes and normalizing whitespace.
 * Preserves byte-for-byte compatibility with main-only snapshots when no dialog is present.
 */
export function computeNormalizedMainContentHash(snapshotText: string): string {
  const mainLines = extractMainViewSnapshotLines(snapshotText)
    .map(normalizeSnapshotLineForHash)
    .filter((line) => line.length > 0);
  const dialogLines = extractDialogSnapshotLines(snapshotText)
    .map(normalizeSnapshotLineForHash)
    .filter((line) => line.length > 0);
  const combined =
    dialogLines.length > 0 ? [...mainLines, '---dialog---', ...dialogLines] : mainLines;
  return createHash('sha256').update(combined.join('\n'), 'utf8').digest('hex');
}

export interface RecordingMcpGatewayOptions {
  readonly delegate: McpGatewayPort;
  readonly qaServerId: string;
  readonly fixtureOrigin: string;
  readonly getCapturedImagesForCall?: (callId: string) => readonly ExternalMcpImageCapture[];
  readonly remoteAllowlist?: readonly string[];
  readonly enableScreenshotBracketProbes?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const VALID_CLICK_BUTTONS = new Set(['left', 'right', 'middle']);
const VALID_MODIFIERS = new Set(['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift']);
const VALID_FORM_FIELD_TYPES = new Set(['textbox', 'checkbox', 'radio', 'combobox', 'slider']);
const VALID_SCREENSHOT_TYPES = new Set(['png', 'jpeg', 'webp']);
const VALID_SCREENSHOT_SCALES = new Set(['css', 'device']);

function matchesJsonSchemaType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'object':
      return isPlainRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

/**
 * Lightweight recursive JSON Schema validator for discovered MCP tool `inputSchema` objects.
 * Returns a descriptive violation string on mismatch, or `null` if valid.
 */
function validateValueAgainstJsonSchema(
  value: unknown,
  schema: unknown,
  path: string,
): string | null {
  if (!isPlainRecord(schema)) {
    return null;
  }

  const schemaType = schema['type'];
  if (typeof schemaType === 'string') {
    if (!matchesJsonSchemaType(value, schemaType)) {
      return `${path} must be of type ${schemaType}`;
    }
  } else if (Array.isArray(schemaType)) {
    const allowedTypes = schemaType.filter((t): t is string => typeof t === 'string');
    if (allowedTypes.length > 0 && !allowedTypes.some((t) => matchesJsonSchemaType(value, t))) {
      return `${path} must match one of types [${allowedTypes.join(', ')}]`;
    }
  }

  if (Array.isArray(schema['enum'])) {
    if (!schema['enum'].includes(value)) {
      return `${path} must be one of [${schema['enum'].map(String).join(', ')}]`;
    }
  }

  if (typeof value === 'string') {
    const minLength = schema['minLength'];
    if (typeof minLength === 'number' && value.length < minLength) {
      return `${path} must have length >= ${minLength}`;
    }
  }

  if (typeof value === 'number') {
    const minimum = schema['minimum'];
    if (typeof minimum === 'number' && value < minimum) {
      return `${path} must be >= ${minimum}`;
    }
    const maximum = schema['maximum'];
    if (typeof maximum === 'number' && value > maximum) {
      return `${path} must be <= ${maximum}`;
    }
  }

  if (Array.isArray(value)) {
    const minItems = schema['minItems'];
    if (typeof minItems === 'number' && value.length < minItems) {
      return `${path} must contain at least ${minItems} item(s)`;
    }
    if (schema['items'] !== undefined) {
      for (let i = 0; i < value.length; i += 1) {
        const itemErr = validateValueAgainstJsonSchema(value[i], schema['items'], `${path}[${i}]`);
        if (itemErr !== null) {
          return itemErr;
        }
      }
    }
  }

  if (isPlainRecord(value)) {
    const properties = isPlainRecord(schema['properties']) ? schema['properties'] : undefined;
    if (Array.isArray(schema['required'])) {
      for (const reqKey of schema['required']) {
        if (typeof reqKey === 'string') {
          if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
            const propSchema =
              properties !== undefined && Object.prototype.hasOwnProperty.call(properties, reqKey)
                ? properties[reqKey]
                : undefined;
            if (
              isPlainRecord(propSchema) &&
              Object.prototype.hasOwnProperty.call(propSchema, 'default')
            ) {
              continue;
            }
            return `missing required property "${path === 'args' ? reqKey : `${path}.${reqKey}`}"`;
          }
        }
      }
    }

    if (properties !== undefined) {
      for (const [key, propVal] of Object.entries(value)) {
        if (propVal === undefined) {
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(properties, key)) {
          const propErr = validateValueAgainstJsonSchema(
            propVal,
            properties[key],
            path === 'args' ? key : `${path}.${key}`,
          );
          if (propErr !== null) {
            return propErr;
          }
        } else if (schema['additionalProperties'] === false) {
          return `disallowed additional property "${path === 'args' ? key : `${path}.${key}`}"`;
        }
      }
    }
  }

  return null;
}

function validateCanonicalBrowserToolArgs(
  remoteName: string,
  args: Record<string, unknown>,
): string | null {
  switch (remoteName) {
    case 'browser_navigate': {
      if (!isNonEmptyTrimmedString(args['url'])) {
        return 'browser_navigate requires a non-empty string "url"';
      }
      return null;
    }
    case 'browser_snapshot': {
      if (args['target'] !== undefined && !isNonEmptyTrimmedString(args['target'])) {
        return 'browser_snapshot "target" must be a non-empty string when provided';
      }
      if (args['filename'] !== undefined) {
        return 'FORBIDDEN:browser_snapshot "filename" is disallowed under QA sandbox policy (omit filename for in-band snapshot capture)';
      }
      if (
        args['depth'] !== undefined &&
        (typeof args['depth'] !== 'number' || !Number.isFinite(args['depth']) || args['depth'] < 0)
      ) {
        return 'browser_snapshot "depth" must be a non-negative finite number when provided';
      }
      if (args['boxes'] !== undefined && typeof args['boxes'] !== 'boolean') {
        return 'browser_snapshot "boxes" must be a boolean when provided';
      }
      return null;
    }
    case 'browser_click': {
      if (!isNonEmptyTrimmedString(args['target'])) {
        return 'browser_click requires a non-empty string "target"';
      }
      if (args['element'] !== undefined && typeof args['element'] !== 'string') {
        return 'browser_click "element" must be a string when provided';
      }
      if (args['doubleClick'] !== undefined && typeof args['doubleClick'] !== 'boolean') {
        return 'browser_click "doubleClick" must be a boolean when provided';
      }
      if (
        args['button'] !== undefined &&
        (typeof args['button'] !== 'string' || !VALID_CLICK_BUTTONS.has(args['button']))
      ) {
        return 'browser_click "button" must be one of left, right, middle';
      }
      if (args['modifiers'] !== undefined) {
        if (
          !Array.isArray(args['modifiers']) ||
          args['modifiers'].some((m) => typeof m !== 'string' || !VALID_MODIFIERS.has(m))
        ) {
          return 'browser_click "modifiers" must be an array of valid modifier keys';
        }
      }
      return null;
    }
    case 'browser_type': {
      if (!isNonEmptyTrimmedString(args['target'])) {
        return 'browser_type requires a non-empty string "target"';
      }
      if (!isNonEmptyTrimmedString(args['text'])) {
        return 'browser_type requires a non-empty string "text"';
      }
      if (args['element'] !== undefined && typeof args['element'] !== 'string') {
        return 'browser_type "element" must be a string when provided';
      }
      if (args['submit'] !== undefined && typeof args['submit'] !== 'boolean') {
        return 'browser_type "submit" must be a boolean when provided';
      }
      if (args['slowly'] !== undefined && typeof args['slowly'] !== 'boolean') {
        return 'browser_type "slowly" must be a boolean when provided';
      }
      return null;
    }
    case 'browser_fill_form': {
      const fields = args['fields'];
      if (!Array.isArray(fields) || fields.length === 0) {
        return 'browser_fill_form requires a non-empty "fields" array';
      }
      for (let i = 0; i < fields.length; i += 1) {
        const field = fields[i];
        if (!isPlainRecord(field)) {
          return `browser_fill_form fields[${i}] must be an object`;
        }
        if (!isNonEmptyTrimmedString(field['target'])) {
          return `browser_fill_form fields[${i}].target must be a non-empty string`;
        }
        if (!isNonEmptyTrimmedString(field['name'])) {
          return `browser_fill_form fields[${i}].name must be a non-empty string`;
        }
        if (
          typeof field['type'] !== 'string' ||
          !VALID_FORM_FIELD_TYPES.has(field['type'])
        ) {
          return `browser_fill_form fields[${i}].type must be a valid field type`;
        }
        if (typeof field['value'] !== 'string') {
          return `browser_fill_form fields[${i}].value must be a string`;
        }
        if (field['element'] !== undefined && typeof field['element'] !== 'string') {
          return `browser_fill_form fields[${i}].element must be a string when provided`;
        }
      }
      return null;
    }
    case 'browser_select_option': {
      if (!isNonEmptyTrimmedString(args['target'])) {
        return 'browser_select_option requires a non-empty string "target"';
      }
      const values = args['values'];
      if (
        !Array.isArray(values) ||
        values.length === 0 ||
        values.some((v) => typeof v !== 'string')
      ) {
        return 'browser_select_option requires a non-empty string array "values"';
      }
      if (args['element'] !== undefined && typeof args['element'] !== 'string') {
        return 'browser_select_option "element" must be a string when provided';
      }
      return null;
    }
    case 'browser_press_key': {
      if (!isNonEmptyTrimmedString(args['key'])) {
        return 'browser_press_key requires a non-empty string "key"';
      }
      return null;
    }
    case 'browser_resize': {
      const width = args['width'];
      const height = args['height'];
      if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) {
        return 'browser_resize requires a positive finite number "width"';
      }
      if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) {
        return 'browser_resize requires a positive finite number "height"';
      }
      return null;
    }
    case 'browser_take_screenshot': {
      if (
        args['type'] !== undefined &&
        (typeof args['type'] !== 'string' || !VALID_SCREENSHOT_TYPES.has(args['type']))
      ) {
        return 'browser_take_screenshot "type" must be png, jpeg, or webp';
      }
      if (args['filename'] !== undefined) {
        return 'FORBIDDEN:browser_take_screenshot "filename" is disallowed under QA sandbox policy (omit filename so PNG bytes are returned in-band)';
      }
      if (args['fullPage'] !== undefined && typeof args['fullPage'] !== 'boolean') {
        return 'browser_take_screenshot "fullPage" must be a boolean when provided';
      }
      if (
        args['scale'] !== undefined &&
        (typeof args['scale'] !== 'string' || !VALID_SCREENSHOT_SCALES.has(args['scale']))
      ) {
        return 'browser_take_screenshot "scale" must be css or device';
      }
      if (args['target'] !== undefined && !isNonEmptyTrimmedString(args['target'])) {
        return 'browser_take_screenshot "target" must be a non-empty string when provided';
      }
      if (args['element'] !== undefined && typeof args['element'] !== 'string') {
        return 'browser_take_screenshot "element" must be a string when provided';
      }
      if (args['fullPage'] === true && isNonEmptyTrimmedString(args['target'])) {
        return 'browser_take_screenshot cannot combine "fullPage: true" with element "target"';
      }
      return null;
    }
    case 'browser_wait_for': {
      const hasTime = args['time'] !== undefined;
      const hasText = args['text'] !== undefined;
      const hasTextGone = args['textGone'] !== undefined;
      if (!hasTime && !hasText && !hasTextGone) {
        return 'browser_wait_for requires at least one of "time", "text", or "textGone"';
      }
      if (
        hasTime &&
        (typeof args['time'] !== 'number' ||
          !Number.isFinite(args['time']) ||
          args['time'] <= 0 ||
          args['time'] > 30)
      ) {
        return 'browser_wait_for "time" must be a finite number in (0, 30]';
      }
      if (hasText && !isNonEmptyTrimmedString(args['text'])) {
        return 'browser_wait_for "text" must be a non-empty string when provided';
      }
      if (hasTextGone && !isNonEmptyTrimmedString(args['textGone'])) {
        return 'browser_wait_for "textGone" must be a non-empty string when provided';
      }
      return null;
    }
    case 'browser_navigate_back': {
      return null;
    }
    default:
      return null;
  }
}

/**
 * Enforces ONE canonical exact allowlist of fully-qualified QA browser tool names
 * (`mcp.<qaServerId>.<remoteName>`) on BOTH `listTools()` discovery AND `callTool()` dispatch,
 * fails fast if any canonical required tool is missing during discovery, caches discovered
 * `inputSchema`s, validates argument shapes/schemas & strict `fixtureOrigin` URLs before
 * delegation, and records every executed call (including inner `remoteIsError: res.output['isError'] === true`).
 */
export class RecordingMcpGateway implements McpGatewayPort {
  readonly #delegate: McpGatewayPort;
  readonly #qaServerId: string;
  readonly #fixtureOrigin: string;
  readonly #allowedToolNames: ReadonlySet<string>;
  readonly #navigateToolName: string;
  readonly #snapshotToolName: string;
  readonly #screenshotToolName: string;
  readonly #enableScreenshotBracketProbes: boolean;
  readonly #toolNamePrefix: string;
  readonly #getCapturedImagesForCall:
    | ((callId: string) => readonly ExternalMcpImageCapture[])
    | undefined;
  readonly #discoveredInputSchemas = new Map<string, Readonly<Record<string, unknown>>>();
  readonly #records: RecordedMcpCallEntry[] = [];

  constructor(options: RecordingMcpGatewayOptions) {
    this.#delegate = options.delegate;
    this.#qaServerId = options.qaServerId;
    this.#fixtureOrigin = new URL(options.fixtureOrigin).origin;
    const remotes = options.remoteAllowlist ?? CANONICAL_BROWSER_QA_TOOLS;
    this.#toolNamePrefix = `mcp.${this.#qaServerId}.`;
    this.#allowedToolNames = new Set(remotes.map((r) => `${this.#toolNamePrefix}${r}`));
    this.#navigateToolName = `${this.#toolNamePrefix}browser_navigate`;
    this.#snapshotToolName = `${this.#toolNamePrefix}browser_snapshot`;
    this.#screenshotToolName = `${this.#toolNamePrefix}browser_take_screenshot`;
    this.#enableScreenshotBracketProbes = options.enableScreenshotBracketProbes !== false;
    this.#getCapturedImagesForCall = options.getCapturedImagesForCall;
  }

  get allowedToolNames(): ReadonlySet<string> {
    return this.#allowedToolNames;
  }

  getRecords(): readonly RecordedMcpCallEntry[] {
    return [...this.#records];
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    const allTools = await this.#delegate.listTools();
    const allowedTools = allTools.filter((tool) => this.#allowedToolNames.has(tool.name));
    const discoveredNames = new Set(allowedTools.map((tool) => tool.name));
    const missingTools = [...this.#allowedToolNames].filter((name) => !discoveredNames.has(name));
    if (missingTools.length > 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Missing required canonical browser QA MCP tool(s) from delegate discovery: ${missingTools.join(', ')}`,
        {
          qaServerId: this.#qaServerId,
          missingTools,
          discoveredAllowedTools: allowedTools.map((tool) => tool.name),
        },
      );
    }

    this.#discoveredInputSchemas.clear();
    const sanitizedTools = allowedTools.map((tool) => {
      if (
        (tool.name.endsWith('.browser_take_screenshot') ||
          tool.name.endsWith('.browser_snapshot')) &&
        isPlainRecord(tool.inputSchema) &&
        isPlainRecord(tool.inputSchema['properties']) &&
        Object.prototype.hasOwnProperty.call(tool.inputSchema['properties'], 'filename')
      ) {
        const nextProps = { ...tool.inputSchema['properties'] };
        delete nextProps['filename'];
        const nextSchema: Record<string, unknown> = {
          ...tool.inputSchema,
          properties: nextProps,
        };
        if (Array.isArray(tool.inputSchema['required'])) {
          nextSchema['required'] = tool.inputSchema['required'].filter((r) => r !== 'filename');
        }
        return {
          ...tool,
          inputSchema: nextSchema,
        };
      }
      return tool;
    });
    for (const tool of sanitizedTools) {
      if (isPlainRecord(tool.inputSchema)) {
        this.#discoveredInputSchemas.set(tool.name, tool.inputSchema);
      }
    }
    return sanitizedTools;
  }

  #rejectByPolicy(
    req: McpToolCallRequest,
    rawArgs: Record<string, unknown>,
    startedAt: number,
    code: 'FORBIDDEN' | 'VALIDATION_ERROR',
    errMsg: string,
    details: Record<string, unknown>,
  ): never {
    this.#records.push({
      callId: req.callId,
      toolName: req.toolName,
      arguments: rawArgs,
      durationMs: Date.now() - startedAt,
      outerIsError: true,
      remoteIsError: false,
      rejectedByPolicy: true,
      thrownError: errMsg,
      outputText: '',
      capturedImageCount: 0,
    });
    throw new OpcError(code, errMsg, details);
  }

  async #runSilentSnapshotProbe(
    probeCallId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly text: string; readonly contentHash: string } | null> {
    try {
      const probeRes = await this.#delegate.callTool(
        {
          callId: probeCallId,
          toolName: this.#snapshotToolName,
          arguments: {},
        },
        signal,
      );
      if (probeRes.isError) {
        return null;
      }
      const probeOutput = isPlainRecord(probeRes.output) ? probeRes.output : {};
      if (probeOutput['isError'] === true) {
        return null;
      }
      const probeText = typeof probeOutput['text'] === 'string' ? probeOutput['text'] : '';
      if (probeText.trim().length === 0) {
        return null;
      }
      const contentHash = computeNormalizedMainContentHash(probeText);
      return {
        text: probeText.slice(0, 32_000),
        contentHash,
      };
    } catch {
      return null;
    }
  }

  async callTool(req: McpToolCallRequest, signal?: AbortSignal): Promise<McpToolCallResult> {
    const startedAt = Date.now();
    const rawArgs = isPlainRecord(req.arguments) ? req.arguments : {};

    // 1. Strict canonical allowlist check BEFORE delegating to companyGateway
    if (!this.#allowedToolNames.has(req.toolName)) {
      this.#rejectByPolicy(
        req,
        rawArgs,
        startedAt,
        'FORBIDDEN',
        `Blocked disallowed MCP tool "${req.toolName}" outside QA browser allowlist`,
        { toolName: req.toolName },
      );
    }

    // 2. Strict argument object check BEFORE delegating
    if (!isPlainRecord(req.arguments)) {
      this.#rejectByPolicy(
        req,
        {},
        startedAt,
        'VALIDATION_ERROR',
        `Disallowed non-object arguments for MCP tool "${req.toolName}"`,
        { toolName: req.toolName },
      );
    }

    // 2.5. Reject forbidden host-write `filename` args BEFORE discovered-schema validation
    // so strict descriptors (`additionalProperties: false` after schema sanitization) fail
    // with `FORBIDDEN` (not `VALIDATION_ERROR`) with zero delegation.
    const remoteName = req.toolName.startsWith(this.#toolNamePrefix)
      ? req.toolName.slice(this.#toolNamePrefix.length)
      : req.toolName;
    if (
      (remoteName === 'browser_take_screenshot' || remoteName === 'browser_snapshot') &&
      req.arguments['filename'] !== undefined
    ) {
      const reason =
        remoteName === 'browser_take_screenshot'
          ? 'browser_take_screenshot "filename" is disallowed under QA sandbox policy (omit filename so PNG bytes are returned in-band)'
          : 'browser_snapshot "filename" is disallowed under QA sandbox policy (omit filename for in-band snapshot capture)';
      this.#rejectByPolicy(
        req,
        rawArgs,
        startedAt,
        'FORBIDDEN',
        `Invalid arguments for MCP tool "${req.toolName}": ${reason}`,
        { toolName: req.toolName, violation: reason },
      );
    }

    // 3. Validate against cached discovered tool inputSchema (if listTools() has run)
    const discoveredSchema = this.#discoveredInputSchemas.get(req.toolName);
    if (discoveredSchema !== undefined) {
      const schemaViolation = validateValueAgainstJsonSchema(
        req.arguments,
        discoveredSchema,
        'args',
      );
      if (schemaViolation !== null) {
        this.#rejectByPolicy(
          req,
          rawArgs,
          startedAt,
          'VALIDATION_ERROR',
          `Invalid arguments for MCP tool "${req.toolName}": ${schemaViolation}`,
          { toolName: req.toolName, violation: schemaViolation },
        );
      }
    }

    // 4. Canonical browser tool argument validation BEFORE delegating
    const canonicalViolation = validateCanonicalBrowserToolArgs(remoteName, req.arguments);
    if (canonicalViolation !== null) {
      const isForbidden = canonicalViolation.startsWith('FORBIDDEN:');
      const cleanMsg = isForbidden
        ? canonicalViolation.slice('FORBIDDEN:'.length)
        : canonicalViolation;
      this.#rejectByPolicy(
        req,
        rawArgs,
        startedAt,
        isForbidden ? 'FORBIDDEN' : 'VALIDATION_ERROR',
        `Invalid arguments for MCP tool "${req.toolName}": ${cleanMsg}`,
        { toolName: req.toolName, violation: cleanMsg },
      );
    }

    // 5. Strict fixtureOrigin URL enforcement on navigation or any URL argument
    if (req.toolName === this.#navigateToolName || typeof req.arguments['url'] === 'string') {
      const urlVal = req.arguments['url'];
      if (!isNonEmptyTrimmedString(urlVal)) {
        this.#rejectByPolicy(
          req,
          rawArgs,
          startedAt,
          'VALIDATION_ERROR',
          `Navigation tool "${req.toolName}" requires a non-empty string url`,
          { toolName: req.toolName },
        );
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(urlVal);
      } catch {
        this.#rejectByPolicy(
          req,
          rawArgs,
          startedAt,
          'FORBIDDEN',
          `Invalid navigation URL "${urlVal}" rejected before MCP delegation`,
          { url: urlVal },
        );
      }
      if (parsedUrl.protocol !== 'http:' || parsedUrl.origin !== this.#fixtureOrigin) {
        this.#rejectByPolicy(
          req,
          rawArgs,
          startedAt,
          'FORBIDDEN',
          `Blocked cross-origin navigation URL "${urlVal}" (allowed: ${this.#fixtureOrigin})`,
          {
            url: urlVal,
            allowedOrigin: this.#fixtureOrigin,
          },
        );
      }
    }

    const shouldBracketScreenshot =
      this.#enableScreenshotBracketProbes && req.toolName === this.#screenshotToolName;
    let preProbe: { readonly text: string; readonly contentHash: string } | null = null;
    if (shouldBracketScreenshot) {
      preProbe = await this.#runSilentSnapshotProbe(
        `internal-pre-shot-probe:${req.callId}`,
        signal,
      );
    }

    try {
      const res = await this.#delegate.callTool(req, signal);
      const outputRecord = isPlainRecord(res.output) ? res.output : {};
      const remoteIsError = outputRecord['isError'] === true;
      const rawText = typeof outputRecord['text'] === 'string' ? outputRecord['text'] : '';
      const capturedCount = this.#getCapturedImagesForCall?.(req.callId).length ?? 0;

      let postProbe: { readonly text: string; readonly contentHash: string } | null = null;
      if (shouldBracketScreenshot && !res.isError && !remoteIsError) {
        postProbe = await this.#runSilentSnapshotProbe(
          `internal-post-shot-probe:${req.callId}`,
          signal,
        );
      }

      const snapshotContentHash =
        req.toolName === this.#snapshotToolName &&
        !res.isError &&
        !remoteIsError &&
        rawText.trim().length > 0
          ? computeNormalizedMainContentHash(rawText)
          : undefined;
      const maxRecordedOutputChars = req.toolName === this.#snapshotToolName ? 32_000 : 4_000;
      this.#records.push({
        callId: req.callId,
        toolName: req.toolName,
        arguments: rawArgs,
        durationMs: Date.now() - startedAt,
        outerIsError: res.isError,
        remoteIsError,
        rejectedByPolicy: false,
        thrownError: null,
        outputText: rawText.slice(0, maxRecordedOutputChars),
        capturedImageCount: capturedCount,
        ...(snapshotContentHash !== undefined ? { snapshotContentHash } : {}),
        ...(shouldBracketScreenshot
          ? {
              autoBracketAttempted: true,
              preScreenshotSnapshotText: preProbe?.text ?? null,
              postScreenshotSnapshotText: postProbe?.text ?? null,
              ...(preProbe !== null ? { autoPreSnapshotContentHash: preProbe.contentHash } : {}),
              ...(postProbe !== null
                ? { autoPostSnapshotContentHash: postProbe.contentHash }
                : {}),
            }
          : {}),
      });

      return res;
    } catch (err) {
      this.#records.push({
        callId: req.callId,
        toolName: req.toolName,
        arguments: rawArgs,
        durationMs: Date.now() - startedAt,
        outerIsError: true,
        remoteIsError: false,
        rejectedByPolicy: false,
        thrownError: err instanceof Error ? err.message : String(err),
        outputText: '',
        capturedImageCount: 0,
        ...(shouldBracketScreenshot
          ? {
              autoBracketAttempted: true,
              preScreenshotSnapshotText: preProbe?.text ?? null,
              postScreenshotSnapshotText: null,
              ...(preProbe !== null ? { autoPreSnapshotContentHash: preProbe.contentHash } : {}),
            }
          : {}),
      });
      throw err;
    }
  }
}

export interface LiveVisionImageAttachment {
  readonly callId: string;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly bytes: Uint8Array;
  readonly sha256?: string;
  readonly pageKey?: string;
  readonly hashRoute?: string;
  readonly viewport?: string;
}

/**
 * Creates an `AgentHarnessOptions.prepareModelRequest` callback that attaches up to
 * `MAX_LIVE_VISION_IMAGES_PER_REQUEST` bounded captured screenshots as typed `image_url`
 * `contentParts` (correlated by `callId`) and adds the exact bounded image token estimate
 * BEFORE `AgentHarness` calls `requestGatewaySlot(...)`.
 */
export function createLiveVisionPrepareModelRequest(options: {
  readonly getPendingScreenshots: () => readonly LiveVisionImageAttachment[];
  readonly getObservationLedger?: () => string;
  readonly maxImagesPerRequest?: number;
  readonly tokensPerImage?: number;
  readonly providerOverheadInputTokens?: number;
}): (input: HarnessPrepareModelRequestInput) => HarnessPreparedModelRequest {
  const maxImages = options.maxImagesPerRequest ?? MAX_LIVE_VISION_IMAGES_PER_REQUEST;
  const tokensPerImage = options.tokensPerImage ?? MAX_IMAGE_INPUT_TOKENS_PER_IMAGE;
  const providerOverhead = options.providerOverheadInputTokens ?? 0;

  return (input: HarnessPrepareModelRequestInput): HarnessPreparedModelRequest => {
    const selected = options.getPendingScreenshots().slice(-maxImages);
    const ledgerText = options.getObservationLedger?.().trim() ?? '';
    if (selected.length === 0) {
      if (ledgerText.length === 0) {
        return { messages: input.messages, additionalInputTokens: providerOverhead };
      }
      const ledgerMsg: ModelMessage = {
        role: 'user',
        content: `Verified Screenshot Observation Ledger:\n${ledgerText}`,
      };
      return {
        messages: [...input.messages, ledgerMsg],
        additionalInputTokens: providerOverhead + Buffer.byteLength(ledgerMsg.content, 'utf8'),
      };
    }

    const callIds = selected.map((item) => item.callId).join(', ');
    const attachmentMetaLines = selected
      .map((item) => {
        const parts: string[] = [];
        if (item.pageKey !== undefined && item.pageKey.trim().length > 0) {
          parts.push(`pageKey=${item.pageKey.trim()}`);
        } else if (item.hashRoute !== undefined && item.hashRoute.trim().length > 0) {
          parts.push(`route=${item.hashRoute.trim()}`);
        }
        if (item.viewport !== undefined && item.viewport.trim().length > 0) {
          parts.push(`viewport=${item.viewport.trim()}`);
        }
        if (item.sha256 !== undefined && item.sha256.trim().length > 0) {
          parts.push(`sha256=${item.sha256.trim()}`);
        }
        return parts.length > 0 ? `- ${item.callId}: ${parts.join(', ')}` : null;
      })
      .filter((line): line is string => line !== null);

    const headerText = [
      `Inspect the ${selected.length} captured browser screenshot(s) from MCP callId(s): ${callIds}. Report only directly observed UI/UX facts.`,
      ...(attachmentMetaLines.length > 0
        ? ['Attached screenshot bindings:', ...attachmentMetaLines]
        : []),
      ...(ledgerText.length > 0
        ? [
            'Verified Screenshot Observation Ledger (every reported finding MUST cite exact verified snapshotCallId, screenshotCallId, and screenshotSha256 matching its page & viewport):',
            ledgerText,
          ]
        : []),
    ].join('\n');

    const contentParts: NonNullable<ModelMessage['contentParts']> = [
      {
        type: 'text',
        text: headerText,
      },
      ...selected.map((item) => ({
        type: 'image_url' as const,
        imageUrl: {
          url: `data:${item.mimeType};base64,${Buffer.from(item.bytes).toString('base64')}`,
          detail: 'high' as const,
        },
      })),
    ];

    const visionMessage: ModelMessage = {
      role: 'user',
      content: `[Attached ${selected.length} browser screenshot(s): ${callIds}]`,
      contentParts,
    };

    const ledgerTokenOverhead =
      ledgerText.length > 0 || attachmentMetaLines.length > 0
        ? Buffer.byteLength(headerText, 'utf8')
        : 0;
    const additionalInputTokens =
      providerOverhead +
      ledgerTokenOverhead +
      selected.reduce(
        (sum, item) => sum + estimateImageInputTokensFromBytes(item.bytes, tokensPerImage),
        0,
      );

    return {
      messages: [...input.messages, visionMessage],
      additionalInputTokens,
    };
  };
}

export interface MeteredLiveQaModelGatewayOptions {
  readonly delegate: ModelGatewayPort;
  readonly bus: CommandBus;
  readonly companyId: CompanyId;
  readonly envelopeId: EnvelopeId;
  readonly providerAccount: string;
  readonly settlerPrincipalId: PrincipalId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId?: RunId;
  readonly maxSpendMicroUsd: MicroUsd;
  readonly pricingByModel: Readonly<Record<string, ModelPricing>>;
  readonly tokensPerImage?: number;
  /**
   * Optional explicit override for provider-injected input token overhead.
   * When omitted, resolved fail-closed from `PROVIDER_INJECTED_INPUT_TOKEN_BOUNDS[delegate.describe().providerId]`.
   */
  readonly providerOverheadInputTokens?: number;
}

/**
 * Computes a strict conservative upper bound on input tokens for a prepared model request:
 * - Provider-side injected input tokens (`providerOverheadInputTokens`, e.g. 6,000 for Magpie's
 *   documented ~5.4k baseline in `docs/evidence/phase-0-probe-report.md:64`).
 * - Text content uses 1 token per UTF-8 byte (`Buffer.byteLength(text, 'utf8')`), because
 *   byte-level BPE tokenizers cannot exceed 1 token per UTF-8 byte, plus generous per-message
 *   and request framing overhead (`+16` per message, `+64` request framing).
 * - Image attachments use `estimateImageInputTokensFromUrl` (PNG IHDR tile-based upper bound
 *   or conservative byte-size fallback).
 */
export function estimatePreparedInputTokens(
  messages: readonly ModelMessage[],
  tokensPerImage: number = MAX_IMAGE_INPUT_TOKENS_PER_IMAGE,
  providerOverheadInputTokens = 0,
): number {
  if (
    !Number.isInteger(providerOverheadInputTokens) ||
    providerOverheadInputTokens < 0 ||
    !Number.isSafeInteger(providerOverheadInputTokens)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid providerOverheadInputTokens: ${String(providerOverheadInputTokens)}`,
    );
  }
  let tokens = REQUEST_FRAMING_OVERHEAD_TOKENS + providerOverheadInputTokens;
  for (const msg of messages) {
    tokens += MESSAGE_FRAMING_OVERHEAD_TOKENS + Buffer.byteLength(msg.role, 'utf8');
    if (msg.name !== undefined && msg.name.length > 0) {
      tokens += Buffer.byteLength(msg.name, 'utf8') + 4;
    }
    if (msg.toolCallId !== undefined && msg.toolCallId.length > 0) {
      tokens += Buffer.byteLength(msg.toolCallId, 'utf8') + 4;
    }

    if (msg.role === 'tool') {
      const toolName = msg.name !== undefined && msg.name.length > 0 ? msg.name : 'tool';
      const wrapped = `[Tool Result: ${toolName}]\n${msg.content}`;
      tokens += Buffer.byteLength(wrapped, 'utf8');
    } else if (msg.contentParts !== undefined && msg.contentParts.length > 0) {
      let textPartsTokens = 0;
      let imagePartsTokens = 0;
      for (const part of msg.contentParts) {
        if (part.type === 'text') {
          textPartsTokens += Buffer.byteLength(part.text, 'utf8') + 8;
        } else if (part.type === 'image_url') {
          imagePartsTokens += estimateImageInputTokensFromUrl(part.imageUrl.url, tokensPerImage) + 8;
        }
      }
      tokens +=
        Math.max(textPartsTokens, Buffer.byteLength(msg.content, 'utf8')) + imagePartsTokens;
    } else {
      tokens += Buffer.byteLength(msg.content, 'utf8');
    }
  }
  return Math.max(1, tokens);
}

function computeWorstCaseCostMicroUsd(
  inputTokens: number,
  maxOutputTokens: number,
  pricing: ModelPricing,
): bigint {
  const inputCost = (BigInt(inputTokens) * pricing.inputMicroUsdPerMillion + 999_999n) / 1_000_000n;
  const outputCost =
    (BigInt(Math.max(0, maxOutputTokens)) * pricing.outputMicroUsdPerMillion + 999_999n) / 1_000_000n;
  return inputCost + outputCost;
}

/**
 * Trusted server-boundary model gateway wrapper for opt-in live QA vision runs (`OPC_AI_QA_LIVE=1`),
 * mirroring `apps/server/src/background-runtime.ts:6436-6471`:
 *
 * 1. Computes strict conservative worst-case cost from the exact prepared request (1 token per
 *    UTF-8 byte + framing + PNG IHDR / byte-bounded image upper bound + full `maxOutputTokens`)
 *    and holds that allowance across dispatch, throwing `BUDGET_EXCEEDED` with 0 provider calls if exceeded.
 * 2. Settles authoritative reported usage (including zero-cost responses) exactly once per
 *    `req.requestId` through kernel `settleUsage` using the seeded `Reconciler QA` settler
 *    principal BEFORE yielding usage/done to `AgentHarness`.
 * 3. Enforces post-settlement authoritative overage fail-closed: always settles authoritative
 *    provider charges, then locks `spendCapExceeded = true` and throws `BUDGET_EXCEEDED` if
 *    `settledSpendMicroUsd > maxSpendMicroUsd`, permanently blocking further calls and preventing
 *    final-turn silent overage completion.
 * 4. If a live provider stream terminates without authoritative usage or settlement fails, retains
 *    the worst-case hold and sets `billingUnresolved = true` to block any further live calls.
 */
export class MeteredLiveQaModelGateway implements ModelGatewayPort {
  readonly #options: MeteredLiveQaModelGatewayOptions;
  readonly #tokensPerImage: number;
  #settledSpendMicroUsd = 0n;
  #reservedInFlightMicroUsd = 0n;
  #unsettledHoldCount = 0;
  #billingUnresolved = false;
  #spendCapExceeded = false;
  #spendCapExceededReason: string | null = null;

  constructor(options: MeteredLiveQaModelGatewayOptions) {
    this.#options = options;
    this.#tokensPerImage = options.tokensPerImage ?? MAX_IMAGE_INPUT_TOKENS_PER_IMAGE;
  }

  get settledSpendMicroUsd(): bigint {
    return this.#settledSpendMicroUsd;
  }

  get reservedInFlightMicroUsd(): bigint {
    return this.#reservedInFlightMicroUsd;
  }

  get billingUnresolved(): boolean {
    return this.#billingUnresolved;
  }

  get spendCapExceeded(): boolean {
    return this.#spendCapExceeded;
  }

  getSpendCapExceededReason(): string | null {
    return this.#spendCapExceededReason;
  }

  getUnsettledHoldCount(): number {
    return this.#unsettledHoldCount;
  }

  describe(): ModelCapabilities {
    return this.#options.delegate.describe();
  }

  listModels(): readonly ModelCapabilities[] {
    return this.#options.delegate.listModels?.() ?? [this.#options.delegate.describe()];
  }

  async *invokeStream(
    req: ModelInvokeRequest,
    signal?: AbortSignal,
  ): AsyncIterable<ModelStreamEvent> {
    if (this.#spendCapExceeded) {
      throw new OpcError(
        'BUDGET_EXCEEDED',
        this.#spendCapExceededReason ??
          `Live QA spend cap (${this.#options.maxSpendMicroUsd.toString()} micro-USD) was already exceeded; halting further live model calls.`,
        {
          requestId: req.requestId,
          settledSpendMicroUsd: this.#settledSpendMicroUsd.toString(),
          maxSpendMicroUsd: this.#options.maxSpendMicroUsd.toString(),
        },
      );
    }

    if (this.#billingUnresolved) {
      throw new OpcError(
        'BUDGET_EXCEEDED',
        'Live QA spend accounting is unresolved from a prior provider call; halting further live model calls.',
        { requestId: req.requestId },
      );
    }

    const modelName = req.model ?? this.#options.delegate.describe().modelId;
    const pricing = this.#options.pricingByModel[modelName];
    if (pricing === undefined) {
      throw new OpcError('VALIDATION_ERROR', `No pricing configured for live QA model "${modelName}"`, {
        requestId: req.requestId,
        modelName,
      });
    }

    const maxOutputTokens = req.maxOutputTokens ?? 1_024;
    if (
      !Number.isInteger(maxOutputTokens) ||
      maxOutputTokens < 0 ||
      !Number.isSafeInteger(maxOutputTokens)
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Invalid maxOutputTokens for live QA request: ${String(req.maxOutputTokens)}`,
        { requestId: req.requestId, maxOutputTokens: req.maxOutputTokens },
      );
    }
    const effectiveReq: ModelInvokeRequest =
      req.maxOutputTokens === undefined ? { ...req, maxOutputTokens } : req;

    const providerId = this.#options.delegate.describe().providerId;
    const providerOverheadInputTokens = resolveProviderInjectedInputTokenBound(
      providerId,
      this.#options.providerOverheadInputTokens,
    );

    const estimatedInputTokens = estimatePreparedInputTokens(
      effectiveReq.messages,
      this.#tokensPerImage,
      providerOverheadInputTokens,
    );
    const worstCaseMicroUsd = computeWorstCaseCostMicroUsd(
      estimatedInputTokens,
      maxOutputTokens,
      pricing,
    );

    const projectedTotal =
      this.#settledSpendMicroUsd + this.#reservedInFlightMicroUsd + worstCaseMicroUsd;
    if (projectedTotal > this.#options.maxSpendMicroUsd) {
      throw new OpcError(
        'BUDGET_EXCEEDED',
        `Live QA request worst-case cost (${worstCaseMicroUsd.toString()} micro-USD) exceeds remaining spend cap (${this.#options.maxSpendMicroUsd.toString()} micro-USD)`,
        {
          requestId: req.requestId,
          estimatedInputTokens,
          maxOutputTokens,
          worstCaseMicroUsd: worstCaseMicroUsd.toString(),
          settledSpendMicroUsd: this.#settledSpendMicroUsd.toString(),
          reservedInFlightMicroUsd: this.#reservedInFlightMicroUsd.toString(),
          maxSpendMicroUsd: this.#options.maxSpendMicroUsd.toString(),
        },
      );
    }

    this.#reservedInFlightMicroUsd += worstCaseMicroUsd;
    this.#unsettledHoldCount += 1;
    let holdReleased = false;
    const releaseHold = (): void => {
      if (!holdReleased) {
        holdReleased = true;
        this.#reservedInFlightMicroUsd -= worstCaseMicroUsd;
        this.#unsettledHoldCount -= 1;
      }
    };

    let settledForRequest = false;
    let settledCostForRequest = 0n;
    let settlementCompleted = false;
    let sawAuthoritativeUsage = false;
    let sawUnreportedUsage = false;

    try {
      for await (const event of this.#options.delegate.invokeStream(effectiveReq, signal)) {
        if ((event.type === 'usage' || event.type === 'done') && event.usageReported !== true) {
          sawUnreportedUsage = true;
        }
        const eventUsage =
          event.type === 'usage'
            ? event.usage
            : event.type === 'done' && !settledForRequest
              ? event.usage
              : undefined;
        const authoritative =
          (event.type === 'usage' || event.type === 'done') && event.usageReported === true;

        if (
          settledForRequest &&
          (event.type === 'usage' || event.type === 'done') &&
          event.usageReported === true &&
          event.usage.costMicroUsd !== settledCostForRequest
        ) {
          this.#billingUnresolved = true;
          throw new OpcError(
            'BUDGET_EXCEEDED',
            `Conflicting authoritative usage reported between usage (${settledCostForRequest.toString()} micro-USD) and ${event.type} (${event.usage.costMicroUsd.toString()} micro-USD) events on request ${req.requestId}.`,
            {
              requestId: req.requestId,
              usageCostMicroUsd: settledCostForRequest.toString(),
              doneCostMicroUsd: event.usage.costMicroUsd.toString(),
            },
          );
        }

        if (eventUsage !== undefined && authoritative && !sawUnreportedUsage) {
          sawAuthoritativeUsage = true;
          if (!settledForRequest) {
            settledForRequest = true;
            settledCostForRequest = eventUsage.costMicroUsd;
            await settleUsage(this.#options.bus, {
              companyId: this.#options.companyId,
              actorPrincipalId: this.#options.settlerPrincipalId,
              idempotencyKey: `qa-gw-settle:${this.#options.stepId}:${req.requestId}`,
              envelopeId: this.#options.envelopeId,
              taskId: this.#options.taskId,
              stepId: this.#options.stepId,
              ...(this.#options.runId !== undefined ? { runId: this.#options.runId } : {}),
              billLine: `qa:${this.#options.stepId}:${req.requestId}`,
              providerAccount: this.#options.providerAccount,
              modelName,
              inputTokens: eventUsage.inputTokens,
              outputTokens: eventUsage.outputTokens,
              amountMicroUsd: nonNegativeMicroUsd(eventUsage.costMicroUsd),
              metadata: {
                source: 'trusted_qa_model_gateway',
                requestId: req.requestId,
              },
            });
            this.#settledSpendMicroUsd += eventUsage.costMicroUsd;
            settlementCompleted = true;

            if (this.#settledSpendMicroUsd > this.#options.maxSpendMicroUsd) {
              this.#spendCapExceeded = true;
              this.#spendCapExceededReason =
                `Authoritative live QA spend (${this.#settledSpendMicroUsd.toString()} micro-USD) exceeded maxSpendMicroUsd (${this.#options.maxSpendMicroUsd.toString()} micro-USD) on request ${req.requestId}.`;
              releaseHold();
              throw new OpcError('BUDGET_EXCEEDED', this.#spendCapExceededReason, {
                requestId: req.requestId,
                actualCostMicroUsd: eventUsage.costMicroUsd.toString(),
                settledSpendMicroUsd: this.#settledSpendMicroUsd.toString(),
                maxSpendMicroUsd: this.#options.maxSpendMicroUsd.toString(),
              });
            }
          }
        }
        yield event;
      }

      if (sawUnreportedUsage || !sawAuthoritativeUsage || !settlementCompleted) {
        // Provider returned without authoritative billing usage: keep worst-case hold locked & halt further calls!
        this.#billingUnresolved = true;
      } else {
        releaseHold();
      }
    } catch (err) {
      if (settlementCompleted && !sawUnreportedUsage && !this.#billingUnresolved) {
        releaseHold();
      } else {
        // Transport drop, conflicting usage, or settlement failure leaves provider charge unresolved: retain hold & lock!
        this.#billingUnresolved = true;
      }
      throw err;
    } finally {
      if (!holdReleased) {
        if (settlementCompleted && !sawUnreportedUsage && !this.#billingUnresolved) {
          releaseHold();
        } else {
          this.#billingUnresolved = true;
        }
      }
    }
  }
}
