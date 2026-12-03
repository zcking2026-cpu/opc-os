import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { OpcError, type OpcErrorCode } from '@opc/shared';
import { z } from 'zod';
import type { FetchLike } from '../model/http-model-gateway.js';
import type { McpToolRiskTier } from '../ports/mcp-port.js';
import { createAbortError, throwIfAborted } from '../testing/abort.js';
import {
  ManagedMcpGateway,
  type ManagedMcpSideEffect,
  type ManagedMcpToolDefinition,
} from './managed-mcp-gateway.js';

const MCP_PROTOCOL_VERSION = '2024-11-05';
const MCP_CLIENT_INFO = {
  name: 'opc-os',
  version: '1.3.0',
} as const;

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_NPX_CONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_RESULT_TEXT_BYTES = 32 * 1024;
const MAX_STDERR_LINES = 50;
const MAX_STDERR_BYTES = 8 * 1024;
const MAX_ERROR_BODY_CHARS = 512;
const MAX_LIST_TOOLS_PAGES = 20;
const CLOSE_GRACE_MS = 250;
const KILL_GRACE_MS = 1_000;

const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,48}$/i;
const COMPANY_ID_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const WINDOWS_RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const PLAYWRIGHT_SAFETY_NOTE =
  ' (Safety: never bypass CAPTCHA or anti-bot checks; pause and request human login or verification when prompted.)';

const MUTATION_TOOL_PATTERN =
  /\b(click|type|fill|press|select|upload|submit|evaluate|drag|post|create|update|delete|write|publish)\b/;
const READ_ONLY_TOOL_PATTERN =
  /\b(snapshot|screenshot|get|list|read|query|search|tabs|console|network|navigate|go back|wait)\b/;

const STDIO_INHERITED_ENV_ALLOWLIST = new Set<string>([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
  'NO_COLOR',
  'TERM',
  'PLAYWRIGHT_BROWSERS_PATH',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
]);

export type ExternalMcpPreset = 'playwright-browser';

export type ExternalMcpServerStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface StdioExternalMcpServerConfig {
  readonly serverId: string;
  readonly companyId?: string;
  readonly displayName?: string;
  readonly transport: 'stdio';
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly preset?: ExternalMcpPreset | null;
  readonly profileDir?: string;
  readonly timeoutMs?: number;
}

export interface HttpExternalMcpServerConfig {
  readonly serverId: string;
  readonly companyId?: string;
  readonly displayName?: string;
  readonly transport: 'http';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly preset?: ExternalMcpPreset | null;
  readonly timeoutMs?: number;
}

export type ExternalMcpServerConfig =
  | StdioExternalMcpServerConfig
  | HttpExternalMcpServerConfig;

export interface ExternalMcpToolSummary {
  readonly name: string;
  readonly remoteName: string;
  readonly description: string;
  readonly riskTier: McpToolRiskTier;
  readonly sideEffect: ManagedMcpSideEffect;
}

export interface ExternalMcpServerView {
  readonly serverId: string;
  readonly displayName: string;
  readonly transport: 'stdio' | 'http';
  readonly preset: 'playwright-browser' | null;
  readonly status: ExternalMcpServerStatus;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly profileDir?: string;
  readonly toolCount: number;
  readonly tools: readonly ExternalMcpToolSummary[];
  readonly lastError: string | null;
  readonly connectedAtIso: string | null;
}

export interface PlaywrightBrowserMcpConfigOptions {
  readonly baseProfilesDir: string;
  readonly companyId?: string;
  readonly serverId?: string;
  readonly displayName?: string;
  readonly profileName?: string;
  readonly browser?: 'chrome' | 'msedge';
}

export interface RemoteMcpToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}

export interface RemoteMcpToolCallResult {
  readonly content?: readonly unknown[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export interface ExternalMcpRequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ExternalMcpTransport {
  initialize(options?: ExternalMcpRequestOptions): Promise<unknown>;
  listTools(options?: ExternalMcpRequestOptions): Promise<readonly RemoteMcpToolDescriptor[]>;
  callTool(
    remoteToolName: string,
    args: Readonly<Record<string, unknown>>,
    options?: ExternalMcpRequestOptions,
  ): Promise<RemoteMcpToolCallResult>;
  close(): Promise<void>;
}

export interface StdioMcpTransportOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly onUnexpectedExit?: (reason: string, exitCode: number | null) => void;
}

export interface HttpMcpTransportOptions {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly fetchFn?: FetchLike;
}

export interface ExternalMcpManagerOptions {
  readonly mcpGateway: ManagedMcpGateway;
  readonly browserProfilesBaseDir?: string;
  readonly fetchFn?: FetchLike;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateServerId(serverId: string): string {
  if (typeof serverId !== 'string' || !SERVER_ID_PATTERN.test(serverId)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid MCP serverId "${String(serverId)}": must match ${SERVER_ID_PATTERN.source}`,
      { serverId },
    );
  }
  return serverId;
}

function validateProfileName(profileName: string): string {
  if (
    typeof profileName !== 'string' ||
    !PROFILE_NAME_PATTERN.test(profileName) ||
    WINDOWS_RESERVED_DEVICE_NAMES.test(profileName)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid browser profileName "${String(profileName)}": must match ${PROFILE_NAME_PATTERN.source}`,
      { profileName },
    );
  }
  return profileName;
}

function normalizeOptionalCompanyId(companyId?: string): string | null {
  if (companyId === undefined) {
    return null;
  }
  if (typeof companyId !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'External MCP companyId must be a non-empty string');
  }
  const normalized = companyId.trim();
  if (normalized.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'External MCP companyId must be a non-empty string');
  }
  return normalized;
}

function validateCompanyIdSegment(companyId: string): string {
  const normalized = normalizeOptionalCompanyId(companyId);
  if (
    normalized === null ||
    !COMPANY_ID_SEGMENT_PATTERN.test(normalized) ||
    WINDOWS_RESERVED_DEVICE_NAMES.test(normalized)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid browser MCP companyId "${String(companyId)}": must match ${COMPANY_ID_SEGMENT_PATTERN.source}`,
      { companyId },
    );
  }
  return normalized;
}

function buildServerKey(serverId: string, companyId: string | null): string {
  return companyId !== null ? `${companyId}::${serverId}` : serverId;
}

function validateHttpUrl(rawUrl: string, label: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `${label} must be a non-empty http(s) URL`);
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OpcError('VALIDATION_ERROR', `${label} must be a valid URL`, { url: rawUrl });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OpcError('VALIDATION_ERROR', `${label} must use http or https protocol`, {
      protocol: parsed.protocol,
    });
  }
  return trimmed;
}

function validateTimeoutMs(timeoutMs: number | undefined, label: string): number | undefined {
  if (timeoutMs === undefined) {
    return undefined;
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new OpcError('VALIDATION_ERROR', `${label} must be a positive finite number`, {
      timeoutMs,
    });
  }
  return Math.floor(timeoutMs);
}

function validateSpawnCommand(command: string, label: string): string {
  if (typeof command !== 'string') {
    throw new OpcError('VALIDATION_ERROR', `${label} must be a string`);
  }
  if (/[\0\r\n]/.test(command)) {
    throw new OpcError('VALIDATION_ERROR', `${label} contains disallowed control characters`);
  }
  return command;
}

function validateSpawnArg(arg: string, label: string): string {
  if (typeof arg !== 'string') {
    throw new OpcError('VALIDATION_ERROR', `${label} must be a string`);
  }
  if (arg.includes('\0')) {
    throw new OpcError('VALIDATION_ERROR', `${label} contains disallowed NUL byte`);
  }
  return arg;
}

function isNpxCommand(command: string): boolean {
  const name = basename(command.trim()).toLowerCase();
  return name === 'npx' || name === 'npx.cmd' || name === 'npx.exe';
}

function requiresWindowsCmdWrapper(command: string): boolean {
  if (process.platform !== 'win32') {
    return false;
  }
  const trimmed = command.trim();
  return /\.(cmd|bat)$/i.test(trimmed) || /^(npx|npm|pnpm|yarn)$/i.test(trimmed);
}

/**
 * Quotes a single argument for invocation via `cmd.exe /d /s /c` with `windowsVerbatimArguments: true`.
 */
function quoteForWindowsCmd(token: string, label: string): string {
  if (/[\0\r\n"]/.test(token)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${label} cannot contain quotes or line breaks when invoking a Windows batch/cmd shim`,
    );
  }
  const escapedTrailingBackslashes = token.replace(/(\\+)$/, '$1$1');
  return `"${escapedTrailingBackslashes}"`;
}

function buildWindowsCmdLine(command: string, args: readonly string[]): string {
  const parts = [
    quoteForWindowsCmd(command, 'MCP stdio command'),
    ...args.map((arg, idx) => quoteForWindowsCmd(arg, `MCP stdio args[${idx}]`)),
  ];
  // Outer quotes are stripped by `cmd.exe /s /c`.
  return `"${parts.join(' ')}"`;
}

function mapHttpStatusToErrorCode(status: number): OpcErrorCode {
  if (status === 401) {
    return 'UNAUTHORIZED';
  }
  if (status === 403) {
    return 'FORBIDDEN';
  }
  if (status === 429) {
    return 'QUOTA_EXCEEDED';
  }
  if (status === 400 || status === 404 || status === 422) {
    return 'VALIDATION_ERROR';
  }
  return 'UNKNOWN_EXTERNAL_EFFECT';
}

function extractJsonRpcErrorMessage(errorVal: unknown): string {
  if (typeof errorVal === 'string') {
    return errorVal;
  }
  if (isRecord(errorVal)) {
    const code = errorVal['code'];
    const message = errorVal['message'];
    const prefix = typeof code === 'number' ? `[${code}] ` : '';
    if (typeof message === 'string' && message.length > 0) {
      return `${prefix}${message}`;
    }
  }
  return 'JSON-RPC error returned by remote MCP server';
}

function parseRemoteToolsFromResult(result: unknown): {
  readonly tools: readonly RemoteMcpToolDescriptor[];
  readonly nextCursor?: string;
} {
  if (!isRecord(result)) {
    throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Remote MCP tools/list returned non-object result');
  }

  const rawTools = result['tools'];
  if (!Array.isArray(rawTools)) {
    throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Remote MCP tools/list result missing tools array');
  }

  const tools: RemoteMcpToolDescriptor[] = [];
  for (const item of rawTools) {
    if (!isRecord(item) || typeof item['name'] !== 'string' || item['name'].trim().length === 0) {
      continue;
    }
    const name = item['name'].trim();
    const description =
      typeof item['description'] === 'string' ? item['description'] : undefined;
    const inputSchema = isRecord(item['inputSchema']) ? item['inputSchema'] : undefined;
    tools.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    });
  }

  const nextCursor =
    typeof result['nextCursor'] === 'string' && result['nextCursor'].length > 0
      ? result['nextCursor']
      : undefined;

  return {
    tools,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
}

function parseRemoteToolCallResult(result: unknown): RemoteMcpToolCallResult {
  if (!isRecord(result)) {
    return {
      content: [{ type: 'text', text: String(result ?? '') }],
      isError: false,
    };
  }
  const content = Array.isArray(result['content']) ? result['content'] : undefined;
  const isError = typeof result['isError'] === 'boolean' ? result['isError'] : undefined;
  const structuredContent = result['structuredContent'];
  return {
    ...(content !== undefined ? { content } : {}),
    ...(isError !== undefined ? { isError } : {}),
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const suffix = '\n...[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  const buf = Buffer.from(text, 'utf8').subarray(0, budget);
  let end = buf.length;

  // Walk back past UTF-8 continuation bytes (10xxxxxx) to avoid splitting a multi-byte character.
  while (end > 0) {
    const byte = buf[end - 1];
    if (byte === undefined || (byte & 0xc0) !== 0x80) {
      break;
    }
    end -= 1;
  }

  // If the leading byte's full sequence would exceed `buf.length`, strip it too.
  if (end > 0) {
    const lead = buf[end - 1];
    if (lead !== undefined) {
      const expectedLen =
        (lead & 0x80) === 0
          ? 1
          : (lead & 0xe0) === 0xc0
            ? 2
            : (lead & 0xf0) === 0xe0
              ? 3
              : (lead & 0xf8) === 0xf0
                ? 4
                : 1;
      if (end - 1 + expectedLen > buf.length) {
        end -= 1;
      }
    }
  }

  return `${buf.subarray(0, end).toString('utf8')}${suffix}`;
}

function formatMcpContentItem(item: unknown): string {
  if (typeof item === 'string') {
    return item;
  }
  if (!isRecord(item)) {
    return String(item ?? '');
  }
  const type = item['type'];
  if (type === 'text' && typeof item['text'] === 'string') {
    return item['text'];
  }
  if (type === 'image') {
    const mime = typeof item['mimeType'] === 'string' ? item['mimeType'] : 'image/unknown';
    const dataLen = typeof item['data'] === 'string' ? item['data'].length : 0;
    return `[image: ${mime}, ${dataLen} base64 chars]`;
  }
  if (type === 'audio') {
    const mime = typeof item['mimeType'] === 'string' ? item['mimeType'] : 'audio/unknown';
    return `[audio: ${mime}]`;
  }
  if (type === 'resource' && isRecord(item['resource'])) {
    const res = item['resource'];
    const uri = typeof res['uri'] === 'string' ? res['uri'] : 'unknown';
    if (typeof res['text'] === 'string') {
      return `[resource: ${uri}]\n${res['text']}`;
    }
    const mime = typeof res['mimeType'] === 'string' ? res['mimeType'] : 'binary';
    return `[resource: ${uri} (${mime})]`;
  }
  if (type === 'resource_link') {
    const label =
      typeof item['name'] === 'string'
        ? item['name']
        : typeof item['uri'] === 'string'
          ? item['uri']
          : 'unknown';
    return `[resource_link: ${label}]`;
  }
  try {
    return JSON.stringify(item);
  } catch {
    return '[unserializable content]';
  }
}

function normalizeRemoteToolCallOutput(result: RemoteMcpToolCallResult): {
  readonly text: string;
  readonly contentCount: number;
  readonly isError: boolean;
} {
  const items = Array.isArray(result.content) ? result.content : [];
  let rawText: string;
  if (items.length > 0) {
    rawText = items.map(formatMcpContentItem).join('\n');
  } else if (result.structuredContent !== undefined) {
    try {
      rawText = JSON.stringify(result.structuredContent);
    } catch {
      rawText = String(result.structuredContent);
    }
  } else {
    rawText = '';
  }

  return {
    text: truncateUtf8(rawText, MAX_RESULT_TEXT_BYTES),
    contentCount: items.length,
    isError: Boolean(result.isError),
  };
}

function normalizeIdentifierForClassification(text: string): string {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_./-]+/g, ' ')
    .toLowerCase();
}

/**
 * Classifies a remote MCP tool into a side-effect category and risk tier.
 * Mutation / interactive patterns take precedence over read-only patterns; unknown tools default to `write` / `T2`.
 */
export function classifyRemoteTool(
  remoteName: string,
  description?: string,
): { readonly sideEffect: ManagedMcpSideEffect; readonly riskTier: McpToolRiskTier } {
  const normalizedName = normalizeIdentifierForClassification(remoteName);

  if (MUTATION_TOOL_PATTERN.test(normalizedName)) {
    return { sideEffect: 'write', riskTier: 'T2' };
  }
  if (READ_ONLY_TOOL_PATTERN.test(normalizedName)) {
    return { sideEffect: 'read', riskTier: 'T1' };
  }

  if (description !== undefined && description.length > 0) {
    const normalizedDesc = normalizeIdentifierForClassification(description);
    if (MUTATION_TOOL_PATTERN.test(normalizedDesc)) {
      return { sideEffect: 'write', riskTier: 'T2' };
    }
    if (READ_ONLY_TOOL_PATTERN.test(normalizedDesc)) {
      return { sideEffect: 'read', riskTier: 'T1' };
    }
  }

  return { sideEffect: 'write', riskTier: 'T2' };
}

/**
 * Builds a headed Playwright Managed Browser MCP server config with an isolated persistent user-data profile.
 */
export function buildPlaywrightBrowserMcpConfig(
  options: PlaywrightBrowserMcpConfigOptions,
): StdioExternalMcpServerConfig {
  if (typeof options.baseProfilesDir !== 'string' || options.baseProfilesDir.trim().length === 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Playwright browser MCP baseProfilesDir must be a non-empty path',
    );
  }

  const serverId = validateServerId(options.serverId ?? 'browser');
  const profileName = validateProfileName(options.profileName ?? 'default');
  const safeCompanyId =
    options.companyId !== undefined ? validateCompanyIdSegment(options.companyId) : undefined;
  const browser = options.browser ?? 'chrome';
  if (browser !== 'chrome' && browser !== 'msedge') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Unsupported Playwright browser "${String(browser)}": expected "chrome" or "msedge"`,
      { browser },
    );
  }

  const resolvedBase = resolve(options.baseProfilesDir);
  const profileDir =
    safeCompanyId !== undefined
      ? resolve(resolvedBase, safeCompanyId, profileName)
      : resolve(resolvedBase, profileName);
  const rel = relative(resolvedBase, profileDir);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Resolved browser profileDir escapes baseProfilesDir`,
      {
        profileName,
        ...(safeCompanyId !== undefined ? { companyId: safeCompanyId } : {}),
      },
    );
  }

  const command = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const displayName = options.displayName?.trim() || `Managed Browser (${profileName})`;

  return {
    serverId,
    ...(safeCompanyId !== undefined ? { companyId: safeCompanyId } : {}),
    displayName,
    transport: 'stdio',
    command,
    args: [
      '-y',
      '@playwright/mcp@latest',
      '--user-data-dir',
      profileDir,
      '--browser',
      browser,
    ],
    preset: 'playwright-browser',
    profileDir,
  };
}

function buildSanitizedStdioEnv(
  explicitEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  const isWin32 = process.platform === 'win32';

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    const allowed = isWin32
      ? STDIO_INHERITED_ENV_ALLOWLIST.has(key.toUpperCase())
      : STDIO_INHERITED_ENV_ALLOWLIST.has(key);
    if (allowed) {
      sanitized[key] = value;
    }
  }

  if (explicitEnv !== undefined) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      if (
        typeof value !== 'string' ||
        key === '__proto__' ||
        key === 'constructor' ||
        key === 'prototype'
      ) {
        continue;
      }
      if (isWin32) {
        const upperKey = key.toUpperCase();
        for (const existingKey of Object.keys(sanitized)) {
          if (existingKey !== key && existingKey.toUpperCase() === upperKey) {
            delete sanitized[existingKey];
          }
        }
      }
      sanitized[key] = value;
    }
  }

  return sanitized;
}

interface PendingJsonRpcRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

/**
 * Standard MCP JSON-RPC 2.0 client over child process stdio (`stdin`/`stdout` newline-delimited JSON).
 */
export class StdioMcpTransport implements ExternalMcpTransport {
  readonly #child: ChildProcess;
  readonly #readline: ReadlineInterface;
  readonly #pending = new Map<number, PendingJsonRpcRequest>();
  readonly #stderrLines: string[] = [];
  #stderrBytes = 0;
  readonly #defaultTimeoutMs: number;
  readonly #useCmdWrapper: boolean;
  #nextRequestId = 1;
  #closed = false;
  #exited = false;
  #exitPromise: Promise<void>;
  #resolveExit!: () => void;
  #closePromise: Promise<void> | undefined;

  constructor(options: StdioMcpTransportOptions) {
    const command = validateSpawnCommand(options.command, 'MCP stdio command').trim();
    if (command.length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'MCP stdio command must be non-empty');
    }

    const args = (options.args ?? []).map((arg, index) =>
      validateSpawnArg(arg, `MCP stdio args[${index}]`),
    );
    this.#defaultTimeoutMs =
      validateTimeoutMs(options.timeoutMs, 'StdioMcpTransport timeoutMs') ??
      DEFAULT_CALL_TIMEOUT_MS;
    this.#useCmdWrapper = requiresWindowsCmdWrapper(command);

    const env = buildSanitizedStdioEnv(options.env);

    this.#exitPromise = new Promise<void>((resolveExit) => {
      this.#resolveExit = resolveExit;
    });

    if (this.#useCmdWrapper) {
      const comSpec = process.env['ComSpec'] ?? process.env['COMSPEC'] ?? 'cmd.exe';
      const cmdLine = buildWindowsCmdLine(command, args);
      this.#child = spawn(comSpec, ['/d', '/s', '/c', cmdLine], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: false,
        windowsVerbatimArguments: true,
        env,
      });
    } else {
      this.#child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: false,
        shell: false,
        env,
      });
    }

    if (this.#child.stdout === null || this.#child.stdin === null) {
      throw new OpcError(
        'UNKNOWN_EXTERNAL_EFFECT',
        'MCP stdio child process did not expose stdin/stdout pipes',
      );
    }

    this.#child.stdin.on('error', () => {
      // Ignore EPIPE / broken pipe errors during shutdown; exit/close handlers reject pending calls.
    });

    this.#child.stderr?.setEncoding('utf8');
    this.#child.stderr?.on('data', (chunk: string) => {
      this.#recordStderr(chunk);
    });

    this.#readline = createInterface({
      input: this.#child.stdout,
      crlfDelay: Infinity,
    });

    this.#readline.on('line', (line: string) => {
      this.#handleStdoutLine(line);
    });

    this.#child.on('error', (err: Error) => {
      this.#exited = true;
      this.#resolveExit();
      const stderrSnippet = this.getRecentStderr();
      const detail = stderrSnippet.length > 0 ? ` (stderr: ${stderrSnippet})` : '';
      const message = `MCP stdio child process error: ${err.message}${detail}`;
      this.#rejectAllPending(new OpcError('UNKNOWN_EXTERNAL_EFFECT', message));
      if (!this.#closed) {
        this.#closed = true;
        options.onUnexpectedExit?.(message, null);
      }
    });

    this.#child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      this.#exited = true;
      this.#resolveExit();
      const stderrSnippet = this.getRecentStderr();
      const detail = stderrSnippet.length > 0 ? ` (stderr: ${stderrSnippet})` : '';
      const reason = `MCP stdio child process exited (code=${String(code)}, signal=${String(signal)})${detail}`;
      this.#rejectAllPending(new OpcError('UNKNOWN_EXTERNAL_EFFECT', reason));
      if (!this.#closed) {
        this.#closed = true;
        options.onUnexpectedExit?.(reason, code);
      }
    });
  }

  getRecentStderr(): string {
    return this.#stderrLines.join('\n').trim();
  }

  #recordStderr(chunk: string): void {
    const normalized = chunk.replace(/\r\n/g, '\n');
    for (const rawLine of normalized.split('\n')) {
      const line = rawLine.trimEnd();
      if (line.length === 0) {
        continue;
      }
      this.#stderrLines.push(line);
      this.#stderrBytes += Buffer.byteLength(line, 'utf8');
      while (
        this.#stderrLines.length > MAX_STDERR_LINES ||
        (this.#stderrBytes > MAX_STDERR_BYTES && this.#stderrLines.length > 1)
      ) {
        const dropped = this.#stderrLines.shift();
        if (dropped !== undefined) {
          this.#stderrBytes -= Buffer.byteLength(dropped, 'utf8');
        }
      }
    }
  }

  #writeMessage(payload: Record<string, unknown>): void {
    if (this.#closed || this.#exited || this.#child.stdin === null || this.#child.stdin.destroyed) {
      throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'MCP stdio transport is closed');
    }
    this.#child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #handleStdoutLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Ignore noisy non-JSON stdout banners (e.g., npx download output) and retain for diagnostics.
      this.#recordStderr(`[stdout] ${trimmed}`);
      return;
    }

    if (!isRecord(parsed)) {
      return;
    }

    const id = parsed['id'];
    const method = parsed['method'];

    // Server-initiated JSON-RPC request (both method and id present).
    if (typeof method === 'string' && id !== undefined && id !== null) {
      if (method === 'ping') {
        try {
          this.#writeMessage({ jsonrpc: '2.0', id, result: {} });
        } catch {
          // Ignore if closing.
        }
      } else {
        try {
          this.#writeMessage({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32601,
              message: `Method "${method}" not supported by OPC MCP client`,
            },
          });
        } catch {
          // Ignore if closing.
        }
      }
      return;
    }

    // Response to one of our outgoing requests.
    if (typeof id === 'number') {
      const pending = this.#pending.get(id);
      if (pending === undefined) {
        return;
      }
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.cleanupAbort();

      const rpcError = parsed['error'];
      if (rpcError !== undefined && rpcError !== null) {
        pending.reject(
          new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            `MCP stdio "${pending.method}" failed: ${extractJsonRpcErrorMessage(rpcError)}`,
          ),
        );
        return;
      }

      pending.resolve(parsed['result']);
    }
  }

  #rejectAllPending(err: Error): void {
    for (const [id, pending] of this.#pending.entries()) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.cleanupAbort();
      pending.reject(err);
    }
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    options: ExternalMcpRequestOptions = {},
  ): Promise<unknown> {
    throwIfAborted(options.signal);
    if (this.#closed || this.#exited) {
      return Promise.reject(
        new OpcError('UNKNOWN_EXTERNAL_EFFECT', `MCP stdio transport is closed (${method})`),
      );
    }

    const timeoutMs =
      validateTimeoutMs(options.timeoutMs, `MCP request "${method}" timeoutMs`) ??
      this.#defaultTimeoutMs;
    const id = this.#nextRequestId;
    this.#nextRequestId += 1;

    return new Promise<unknown>((resolveReq, rejectReq) => {
      const signal = options.signal;
      const onAbort = (): void => {
        const entry = this.#pending.get(id);
        if (entry === undefined) {
          return;
        }
        this.#pending.delete(id);
        clearTimeout(entry.timer);
        rejectReq(createAbortError(signal));
      };

      const cleanupAbort = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        const entry = this.#pending.get(id);
        if (entry === undefined) {
          return;
        }
        this.#pending.delete(id);
        cleanupAbort();
        const stderrSnippet = this.getRecentStderr();
        const detail = stderrSnippet.length > 0 ? ` (stderr: ${stderrSnippet})` : '';
        rejectReq(
          new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            `MCP stdio request "${method}" timed out after ${timeoutMs}ms${detail}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      this.#pending.set(id, {
        method,
        resolve: resolveReq,
        reject: rejectReq,
        timer,
        cleanupAbort,
      });

      try {
        this.#writeMessage({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (err: unknown) {
        const entry = this.#pending.get(id);
        if (entry !== undefined) {
          this.#pending.delete(id);
          clearTimeout(entry.timer);
          cleanupAbort();
        }
        rejectReq(err);
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.#writeMessage({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async initialize(options: ExternalMcpRequestOptions = {}): Promise<unknown> {
    const result = await this.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
      options,
    );
    this.notify('notifications/initialized');
    return result;
  }

  async listTools(
    options: ExternalMcpRequestOptions = {},
  ): Promise<readonly RemoteMcpToolDescriptor[]> {
    const collected: RemoteMcpToolDescriptor[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_LIST_TOOLS_PAGES; page += 1) {
      const params = cursor !== undefined ? { cursor } : {};
      const result = await this.request('tools/list', params, options);
      const parsed = parseRemoteToolsFromResult(result);
      collected.push(...parsed.tools);
      if (parsed.nextCursor === undefined) {
        break;
      }
      cursor = parsed.nextCursor;
    }

    return collected;
  }

  async callTool(
    remoteToolName: string,
    args: Readonly<Record<string, unknown>>,
    options: ExternalMcpRequestOptions = {},
  ): Promise<RemoteMcpToolCallResult> {
    const result = await this.request(
      'tools/call',
      {
        name: remoteToolName,
        arguments: args,
      },
      options,
    );
    return parseRemoteToolCallResult(result);
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) {
      return this.#closePromise;
    }
    this.#closed = true;
    this.#closePromise = this.#performClose();
    return this.#closePromise;
  }

  async #performClose(): Promise<void> {
    this.#rejectAllPending(new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'MCP stdio transport closed'));
    this.#readline.close();

    try {
      this.#child.stdin?.end();
    } catch {
      // Ignore stdin shutdown errors.
    }

    if (this.#exited) {
      return;
    }

    const waitWithTimer = (ms: number): Promise<void> =>
      new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, ms);
        timer.unref?.();
        void this.#exitPromise.then(() => {
          clearTimeout(timer);
          resolveWait();
        });
      });

    // Give compliant stdio MCP servers a brief grace period to exit on stdin EOF.
    await waitWithTimer(CLOSE_GRACE_MS);
    if (this.#exited) {
      return;
    }

    if (process.platform === 'win32' && this.#useCmdWrapper && this.#child.pid !== undefined) {
      try {
        const killer = spawn('taskkill', ['/pid', String(this.#child.pid), '/t', '/f'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.unref();
      } catch {
        this.#child.kill();
      }
    } else {
      try {
        this.#child.kill('SIGTERM');
      } catch {
        // Process may already have exited.
      }
    }

    await waitWithTimer(KILL_GRACE_MS);
    if (!this.#exited) {
      try {
        this.#child.kill('SIGKILL');
      } catch {
        // Ignore if already exited.
      }
      await waitWithTimer(CLOSE_GRACE_MS);
    }
  }
}

function parseSseJsonRpcResponse(sseText: string, expectedId: number): Record<string, unknown> {
  const lines = sseText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let dataLines: string[] = [];
  let matched: Record<string, unknown> | undefined;

  const flushEvent = (): void => {
    if (dataLines.length === 0) {
      return;
    }
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (payload.length === 0 || payload === '[DONE]') {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of candidates) {
      if (isRecord(item) && item['id'] === expectedId) {
        matched = item;
      }
    }
  };

  for (const line of lines) {
    if (line.length === 0) {
      flushEvent();
      if (matched !== undefined) {
        return matched;
      }
      continue;
    }
    if (line.startsWith(':')) {
      continue;
    }
    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  }

  flushEvent();
  if (matched !== undefined) {
    return matched;
  }

  throw new OpcError(
    'UNKNOWN_EXTERNAL_EFFECT',
    `MCP HTTP SSE response ended without JSON-RPC message for id=${expectedId}`,
  );
}

/**
 * Standard MCP JSON-RPC 2.0 client over HTTP / Streamable HTTP (JSON and `text/event-stream`).
 */
export class HttpMcpTransport implements ExternalMcpTransport {
  readonly #url: string;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #defaultTimeoutMs: number;
  readonly #fetchFn: FetchLike;
  #sessionId: string | undefined;
  #nextRequestId = 1;
  #closed = false;

  constructor(options: HttpMcpTransportOptions) {
    this.#url = validateHttpUrl(options.url, 'MCP HTTP url');
    this.#headers = options.headers !== undefined ? { ...options.headers } : {};
    this.#defaultTimeoutMs =
      validateTimeoutMs(options.timeoutMs, 'HttpMcpTransport timeoutMs') ??
      DEFAULT_CALL_TIMEOUT_MS;
    this.#fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  async #sendJsonRpc(
    payload: Record<string, unknown>,
    expectedId: number | undefined,
    options: ExternalMcpRequestOptions = {},
  ): Promise<unknown> {
    throwIfAborted(options.signal);
    if (this.#closed) {
      throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'MCP HTTP transport is closed');
    }

    const timeoutMs =
      validateTimeoutMs(options.timeoutMs, 'MCP HTTP request timeoutMs') ??
      this.#defaultTimeoutMs;

    const headers: Record<string, string> = {
      ...this.#headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.#sessionId !== undefined) {
      headers['Mcp-Session-Id'] = this.#sessionId;
    }

    const controller = new AbortController();
    let abortedByCaller = false;
    let timedOut = false;

    const onCallerAbort = (): void => {
      abortedByCaller = true;
      controller.abort(options.signal?.reason);
    };

    options.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new OpcError('UNKNOWN_EXTERNAL_EFFECT', `MCP HTTP request timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);
    timer.unref?.();

    try {
      let response: Response;
      try {
        response = await this.#fetchFn(this.#url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (err: unknown) {
        if (abortedByCaller || options.signal?.aborted) {
          throw createAbortError(options.signal);
        }
        if (timedOut) {
          throw new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            `MCP HTTP request timed out after ${timeoutMs}ms`,
          );
        }
        const detail = err instanceof Error ? err.message : 'Network failure';
        throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', `MCP HTTP request failed: ${detail}`);
      }

      const returnedSessionId = response.headers.get('mcp-session-id');
      if (returnedSessionId !== null && returnedSessionId.trim().length > 0) {
        this.#sessionId = returnedSessionId.trim();
      }

      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const errText = await response.text();
          if (errText.trim().length > 0) {
            detail = errText.trim().slice(0, MAX_ERROR_BODY_CHARS);
          }
        } catch {
          // Retain status detail.
        }
        throw new OpcError(
          mapHttpStatusToErrorCode(response.status),
          `MCP HTTP server returned HTTP ${response.status}: ${detail}`,
          { statusCode: response.status },
        );
      }

      // Notifications do not expect a JSON-RPC result payload.
      if (expectedId === undefined) {
        return undefined;
      }

      if (response.status === 202 || response.status === 204) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          `MCP HTTP server returned HTTP ${response.status} with no JSON-RPC response body`,
        );
      }

      const bodyText = await response.text();
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();

      let rpcMessage: Record<string, unknown>;
      if (contentType.includes('text/event-stream')) {
        rpcMessage = parseSseJsonRpcResponse(bodyText, expectedId);
      } else {
        let parsed: unknown;
        let isSseFallback = false;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          if (bodyText.includes('data:')) {
            isSseFallback = true;
          } else {
            throw new OpcError(
              'UNKNOWN_EXTERNAL_EFFECT',
              'MCP HTTP server returned malformed JSON response',
            );
          }
        }

        if (isSseFallback) {
          rpcMessage = parseSseJsonRpcResponse(bodyText, expectedId);
        } else if (Array.isArray(parsed)) {
          const found = parsed.find(
            (item): item is Record<string, unknown> =>
              isRecord(item) && item['id'] === expectedId,
          );
          if (found === undefined) {
            throw new OpcError(
              'UNKNOWN_EXTERNAL_EFFECT',
              `MCP HTTP batch response missing JSON-RPC id=${expectedId}`,
            );
          }
          rpcMessage = found;
        } else if (isRecord(parsed)) {
          rpcMessage = parsed;
        } else {
          throw new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            'MCP HTTP server returned non-object JSON-RPC payload',
          );
        }
      }

      const rpcError = rpcMessage['error'];
      if (rpcError !== undefined && rpcError !== null) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          `MCP HTTP JSON-RPC error: ${extractJsonRpcErrorMessage(rpcError)}`,
        );
      }

      return rpcMessage['result'];
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    options: ExternalMcpRequestOptions = {},
  ): Promise<unknown> {
    const id = this.#nextRequestId;
    this.#nextRequestId += 1;
    return this.#sendJsonRpc(
      {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      },
      id,
      options,
    );
  }

  async notify(
    method: string,
    params?: Record<string, unknown>,
    options: ExternalMcpRequestOptions = {},
  ): Promise<void> {
    await this.#sendJsonRpc(
      {
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      },
      undefined,
      options,
    );
  }

  async initialize(options: ExternalMcpRequestOptions = {}): Promise<unknown> {
    const result = await this.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
      options,
    );
    await this.notify('notifications/initialized', undefined, options);
    return result;
  }

  async listTools(
    options: ExternalMcpRequestOptions = {},
  ): Promise<readonly RemoteMcpToolDescriptor[]> {
    const collected: RemoteMcpToolDescriptor[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_LIST_TOOLS_PAGES; page += 1) {
      const params = cursor !== undefined ? { cursor } : {};
      const result = await this.request('tools/list', params, options);
      const parsed = parseRemoteToolsFromResult(result);
      collected.push(...parsed.tools);
      if (parsed.nextCursor === undefined) {
        break;
      }
      cursor = parsed.nextCursor;
    }

    return collected;
  }

  async callTool(
    remoteToolName: string,
    args: Readonly<Record<string, unknown>>,
    options: ExternalMcpRequestOptions = {},
  ): Promise<RemoteMcpToolCallResult> {
    const result = await this.request(
      'tools/call',
      {
        name: remoteToolName,
        arguments: args,
      },
      options,
    );
    return parseRemoteToolCallResult(result);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#sessionId = undefined;
  }
}

interface ManagedServerEntry {
  readonly companyId: string | null;
  readonly serverId: string;
  readonly bindingToken: string;
  readonly displayName: string;
  readonly transportKind: 'stdio' | 'http';
  readonly preset: 'playwright-browser' | null;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly profileDir?: string;
  status: ExternalMcpServerStatus;
  tools: readonly ExternalMcpToolSummary[];
  registeredToolNames: string[];
  lastError: string | null;
  connectedAtIso: string | null;
  transport: ExternalMcpTransport | undefined;
  disconnecting: boolean;
}

const RAW_TOOL_ARGS_SCHEMA = z.record(z.unknown());

/**
 * Manages live external MCP server connections (Stdio & Streamable HTTP) and registers discovered
 * tools directly into `ManagedMcpGateway` under `mcp.<serverId>.<remoteToolName>`.
 */
export class ExternalMcpManager {
  readonly #mcpGateway: ManagedMcpGateway;
  readonly #browserProfilesBaseDir: string;
  readonly #fetchFn: FetchLike | undefined;
  readonly #servers = new Map<string, ManagedServerEntry>();

  constructor(options: ExternalMcpManagerOptions) {
    this.#mcpGateway = options.mcpGateway;
    this.#browserProfilesBaseDir = resolve(
      options.browserProfilesBaseDir ?? resolve(process.cwd(), '.opc-browser-profiles'),
    );
    this.#fetchFn = options.fetchFn;
  }

  getBrowserProfilesBaseDir(): string {
    return this.#browserProfilesBaseDir;
  }

  listServers(companyId?: string): readonly ExternalMcpServerView[] {
    const normalizedCompanyId = normalizeOptionalCompanyId(companyId);
    const views: ExternalMcpServerView[] = [];
    for (const entry of this.#servers.values()) {
      if (entry.companyId === normalizedCompanyId) {
        views.push(this.#toServerView(entry));
      }
    }
    return views;
  }

  async connectServer(
    config: ExternalMcpServerConfig,
    companyId?: string,
  ): Promise<ExternalMcpServerView> {
    const serverId = validateServerId(config.serverId);
    const explicitCompanyId = normalizeOptionalCompanyId(companyId);
    const configCompanyId = normalizeOptionalCompanyId(config.companyId);
    if (
      explicitCompanyId !== null &&
      configCompanyId !== null &&
      explicitCompanyId !== configCompanyId
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `External MCP server "${serverId}" companyId mismatch between config and caller scope`,
        { serverId },
      );
    }
    const normalizedCompanyId = explicitCompanyId ?? configCompanyId;
    const serverKey = buildServerKey(serverId, normalizedCompanyId);
    const configuredTimeoutMs = validateTimeoutMs(config.timeoutMs, 'External MCP timeoutMs');
    const preset: ExternalMcpPreset | null = config.preset ?? null;

    if (preset !== null && preset !== 'playwright-browser') {
      throw new OpcError('VALIDATION_ERROR', `Unsupported External MCP preset "${String(preset)}"`);
    }

    let normalizedCommand: string | undefined;
    let normalizedArgs: readonly string[] | undefined;
    let normalizedUrl: string | undefined;
    let normalizedProfileDir: string | undefined;

    if (config.transport === 'stdio') {
      normalizedCommand = validateSpawnCommand(config.command, 'MCP stdio command').trim();
      if (normalizedCommand.length === 0) {
        throw new OpcError('VALIDATION_ERROR', 'MCP stdio command must be non-empty');
      }
      normalizedArgs = (config.args ?? []).map((arg, idx) =>
        validateSpawnArg(arg, `MCP stdio args[${idx}]`),
      );
      if (config.profileDir !== undefined) {
        if (config.profileDir.trim().length === 0) {
          throw new OpcError('VALIDATION_ERROR', 'MCP stdio profileDir must be non-empty');
        }
        normalizedProfileDir = resolve(config.profileDir);
      }
    } else if (config.transport === 'http') {
      normalizedUrl = validateHttpUrl(config.url, 'MCP HTTP url');
    } else {
      throw new OpcError('VALIDATION_ERROR', 'Unsupported External MCP transport');
    }

    // Cleanly disconnect any existing connection for the same (companyId, serverId) before reconnecting.
    if (this.#servers.has(serverKey)) {
      await this.#disconnectServerByKey(serverKey);
    }

    const displayName = config.displayName?.trim() || serverId;
    const entry: ManagedServerEntry = {
      companyId: normalizedCompanyId,
      serverId,
      bindingToken: `ext-mcp:${randomUUID()}`,
      displayName,
      transportKind: config.transport,
      preset,
      ...(normalizedCommand !== undefined ? { command: normalizedCommand } : {}),
      ...(normalizedArgs !== undefined ? { args: [...normalizedArgs] } : {}),
      ...(normalizedUrl !== undefined ? { url: normalizedUrl } : {}),
      ...(normalizedProfileDir !== undefined ? { profileDir: normalizedProfileDir } : {}),
      status: 'connecting',
      tools: [],
      registeredToolNames: [],
      lastError: null,
      connectedAtIso: null,
      transport: undefined,
      disconnecting: false,
    };

    this.#servers.set(serverKey, entry);

    const connectTimeoutMs =
      configuredTimeoutMs ??
      (config.transport === 'stdio' &&
      (preset === 'playwright-browser' ||
        (normalizedCommand !== undefined && isNpxCommand(normalizedCommand)))
        ? DEFAULT_NPX_CONNECT_TIMEOUT_MS
        : DEFAULT_CONNECT_TIMEOUT_MS);
    const callTimeoutMs = configuredTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;

    let transport: ExternalMcpTransport | undefined;

    try {
      if (normalizedProfileDir !== undefined) {
        await mkdir(normalizedProfileDir, { recursive: true });
      }

      if (config.transport === 'stdio') {
        transport = new StdioMcpTransport({
          command: normalizedCommand!,
          args: normalizedArgs ?? [],
          ...(config.env !== undefined ? { env: config.env } : {}),
          timeoutMs: callTimeoutMs,
          onUnexpectedExit: (reason, exitCode) => {
            if (entry.disconnecting || this.#servers.get(serverKey) !== entry) {
              return;
            }
            for (const toolName of entry.registeredToolNames) {
              if (entry.companyId !== null) {
                this.#mcpGateway.unregisterCompanyToolIfTokenMatches(
                  entry.companyId,
                  toolName,
                  entry.bindingToken,
                );
              } else {
                this.#mcpGateway.unregisterTool(toolName);
              }
            }
            entry.registeredToolNames = [];
            entry.tools = [];
            entry.transport = undefined;
            entry.status = exitCode === 0 ? 'disconnected' : 'error';
            entry.lastError = reason;
          },
        });
      } else {
        transport = new HttpMcpTransport({
          url: normalizedUrl!,
          ...(config.headers !== undefined ? { headers: config.headers } : {}),
          timeoutMs: callTimeoutMs,
          ...(this.#fetchFn !== undefined ? { fetchFn: this.#fetchFn } : {}),
        });
      }

      entry.transport = transport;

      await transport.initialize({ timeoutMs: connectTimeoutMs });
      const remoteTools = await transport.listTools({ timeoutMs: connectTimeoutMs });

      if (entry.disconnecting || this.#servers.get(serverKey) !== entry) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          `External MCP server "${serverId}" was disconnected while connecting`,
          { serverId },
        );
      }

      const activeTransport = transport;
      const toolSummaries: ExternalMcpToolSummary[] = [];
      const seenToolNames = new Set<string>();

      for (const remoteTool of remoteTools) {
        const namespacedName = `mcp.${serverId}.${remoteTool.name}`;
        if (seenToolNames.has(namespacedName)) {
          continue;
        }
        seenToolNames.add(namespacedName);

        const classification = classifyRemoteTool(remoteTool.name, remoteTool.description);
        const baseDescription = `[MCP:${serverId}] ${
          remoteTool.description !== undefined && remoteTool.description.trim().length > 0
            ? remoteTool.description.trim()
            : remoteTool.name
        }`;
        const description =
          preset === 'playwright-browser'
            ? `${baseDescription}${PLAYWRIGHT_SAFETY_NOTE}`
            : baseDescription;

        const rawInputSchema: Readonly<Record<string, unknown>> =
          remoteTool.inputSchema !== undefined
            ? remoteTool.inputSchema
            : { type: 'object', properties: {}, additionalProperties: true };

        const toolDef: ManagedMcpToolDefinition<Record<string, unknown>> = {
          name: namespacedName,
          description,
          inputSchema: RAW_TOOL_ARGS_SCHEMA,
          rawInputSchema,
          sideEffect: classification.sideEffect,
          riskTier: classification.riskTier,
          idempotent: classification.sideEffect === 'read',
          timeoutMs: callTimeoutMs,
          execute: async (args, context) => {
            const rawCallResult = await activeTransport.callTool(remoteTool.name, args, {
              signal: context.signal,
              timeoutMs: callTimeoutMs,
            });
            return normalizeRemoteToolCallOutput(rawCallResult);
          },
        };

        if (normalizedCompanyId !== null) {
          if (
            this.#mcpGateway.hasScopedCompanyTool(normalizedCompanyId, namespacedName) &&
            this.#mcpGateway.getCompanyToolBindingToken(normalizedCompanyId, namespacedName) !==
              entry.bindingToken
          ) {
            throw new OpcError(
              'CONFLICT_CAS',
              `External MCP tool "${namespacedName}" conflicts with an existing binding owned by another capability or server`,
              {
                companyId: normalizedCompanyId,
                serverId,
                toolName: namespacedName,
              },
            );
          }
          this.#mcpGateway.replaceCompanyTool(normalizedCompanyId, {
            ...toolDef,
            bindingToken: entry.bindingToken,
          });
        } else {
          this.#mcpGateway.replaceTool({ ...toolDef, tenantVisible: false });
        }

        entry.registeredToolNames.push(namespacedName);
        toolSummaries.push({
          name: namespacedName,
          remoteName: remoteTool.name,
          description,
          riskTier: classification.riskTier,
          sideEffect: classification.sideEffect,
        });
      }

      entry.tools = toolSummaries;
      entry.status = 'connected';
      entry.lastError = null;
      entry.connectedAtIso = new Date().toISOString();

      return this.#toServerView(entry);
    } catch (err: unknown) {
      entry.disconnecting = true;
      for (const toolName of entry.registeredToolNames) {
        if (normalizedCompanyId !== null) {
          this.#mcpGateway.unregisterCompanyToolIfTokenMatches(
            normalizedCompanyId,
            toolName,
            entry.bindingToken,
          );
        } else {
          this.#mcpGateway.unregisterTool(toolName);
        }
      }
      entry.registeredToolNames = [];
      entry.tools = [];

      if (transport !== undefined) {
        await transport.close().catch(() => {});
      }
      entry.transport = undefined;
      entry.status = 'error';
      entry.connectedAtIso = null;
      entry.lastError = err instanceof Error ? err.message : 'Failed to connect External MCP server';
      entry.disconnecting = false;

      throw err;
    }
  }

  async disconnectServer(
    serverId: string,
    companyId?: string,
  ): Promise<{ readonly removedToolsCount: number }> {
    const normalizedCompanyId = normalizeOptionalCompanyId(companyId);
    if (typeof serverId !== 'string') {
      return { removedToolsCount: 0 };
    }
    const entry = this.#getOwnedEntry(serverId, normalizedCompanyId);
    if (entry === undefined) {
      return { removedToolsCount: 0 };
    }

    return this.#disconnectServerByKey(buildServerKey(entry.serverId, entry.companyId));
  }

  async openBrowserLoginUrl(
    serverId: string,
    url: string,
    companyId?: string,
  ): Promise<{ readonly serverId: string; readonly url: string; readonly toolName: string }> {
    const normalizedCompanyId = normalizeOptionalCompanyId(companyId);
    const validatedUrl = validateHttpUrl(url, 'Browser login url');
    const entry = this.#getOwnedEntry(serverId, normalizedCompanyId);
    if (entry === undefined || entry.status !== 'connected') {
      throw new OpcError(
        'NOT_FOUND_OR_FORBIDDEN',
        `External MCP server "${serverId}" is not connected`,
        { serverId },
      );
    }

    const navTool =
      entry.tools.find((t) => t.remoteName === 'browser_navigate') ??
      entry.tools.find((t) => t.remoteName.toLowerCase() === 'browser_navigate') ??
      entry.tools.find((t) => {
        const lower = t.remoteName.toLowerCase();
        return lower.endsWith('navigate') || lower.endsWith('goto');
      });

    if (navTool === undefined) {
      throw new OpcError(
        'NOT_FOUND_OR_FORBIDDEN',
        `External MCP server "${serverId}" does not expose a browser navigation tool`,
        { serverId },
      );
    }

    const callRequest = {
      callId: `mcp-login-${serverId}-${Date.now()}`,
      toolName: navTool.name,
      arguments: { url: validatedUrl },
    };
    const result =
      normalizedCompanyId !== null
        ? await this.#mcpGateway.callToolForCompany(normalizedCompanyId, callRequest)
        : await this.#mcpGateway.callTool(callRequest);

    if (result.isError || result.output['isError'] === true) {
      const errorDetail =
        typeof result.output['text'] === 'string' && result.output['text'].length > 0
          ? result.output['text']
          : typeof result.output['error'] === 'string'
            ? result.output['error']
            : 'Browser navigation tool reported an error';
      throw new OpcError(
        'UNKNOWN_EXTERNAL_EFFECT',
        `Failed to open login URL via "${navTool.name}": ${errorDetail}`,
        { serverId, toolName: navTool.name, url: validatedUrl },
      );
    }

    return {
      serverId,
      url: validatedUrl,
      toolName: navTool.name,
    };
  }

  async disconnectAll(): Promise<void> {
    const serverKeys = Array.from(this.#servers.keys());
    await Promise.allSettled(serverKeys.map((key) => this.#disconnectServerByKey(key)));
  }

  async closeAll(): Promise<void> {
    await this.disconnectAll();
  }

  #getOwnedEntry(
    serverId: string,
    normalizedCompanyId: string | null,
  ): ManagedServerEntry | undefined {
    const serverKey = buildServerKey(serverId, normalizedCompanyId);
    const entry = this.#servers.get(serverKey);
    if (
      entry === undefined ||
      entry.companyId !== normalizedCompanyId ||
      entry.serverId !== serverId
    ) {
      return undefined;
    }
    return entry;
  }

  async #disconnectServerByKey(
    serverKey: string,
  ): Promise<{ readonly removedToolsCount: number }> {
    const entry = this.#servers.get(serverKey);
    if (entry === undefined) {
      return { removedToolsCount: 0 };
    }

    entry.disconnecting = true;
    this.#servers.delete(serverKey);

    let removedToolsCount = 0;
    for (const toolName of entry.registeredToolNames) {
      const removed =
        entry.companyId !== null
          ? this.#mcpGateway.unregisterCompanyToolIfTokenMatches(
              entry.companyId,
              toolName,
              entry.bindingToken,
            )
          : this.#mcpGateway.unregisterTool(toolName);
      if (removed) {
        removedToolsCount += 1;
      }
    }
    entry.registeredToolNames = [];
    entry.tools = [];

    const transport = entry.transport;
    entry.transport = undefined;
    entry.status = 'disconnected';
    if (transport !== undefined) {
      await transport.close().catch(() => {});
    }

    return { removedToolsCount };
  }

  #toServerView(entry: ManagedServerEntry): ExternalMcpServerView {
    return {
      serverId: entry.serverId,
      displayName: entry.displayName,
      transport: entry.transportKind,
      preset: entry.preset,
      status: entry.status,
      ...(entry.command !== undefined ? { command: entry.command } : {}),
      ...(entry.args !== undefined ? { args: [...entry.args] } : {}),
      ...(entry.url !== undefined ? { url: entry.url } : {}),
      ...(entry.profileDir !== undefined ? { profileDir: entry.profileDir } : {}),
      toolCount: entry.tools.length,
      tools: entry.tools.map((tool) => ({ ...tool })),
      lastError: entry.lastError,
      connectedAtIso: entry.connectedAtIso,
    };
  }
}

const STDIO_CONFIG_SCHEMA = z
  .object({
    serverId: z.string().regex(SERVER_ID_PATTERN, 'Invalid serverId'),
    companyId: z.string().trim().min(1).optional(),
    displayName: z.string().min(1).optional(),
    transport: z.literal('stdio'),
    command: z.string().trim().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
    preset: z.enum(['playwright-browser']).nullable().optional(),
    profileDir: z.string().trim().min(1).optional(),
    timeoutMs: z.number().finite().positive().optional(),
  })
  .strict();

const HTTP_CONFIG_SCHEMA = z
  .object({
    serverId: z.string().regex(SERVER_ID_PATTERN, 'Invalid serverId'),
    companyId: z.string().trim().min(1).optional(),
    displayName: z.string().min(1).optional(),
    transport: z.literal('http'),
    url: z.string().trim().min(1),
    headers: z.record(z.string()).optional(),
    preset: z.enum(['playwright-browser']).nullable().optional(),
    timeoutMs: z.number().finite().positive().optional(),
  })
  .strict();

const EXTERNAL_MCP_CONFIG_SCHEMA = z.discriminatedUnion('transport', [
  STDIO_CONFIG_SCHEMA,
  HTTP_CONFIG_SCHEMA,
]);

/**
 * Parses and validates JSON-encoded External MCP server configurations (for env-driven startup).
 */
export function parseExternalMcpConfigsJson(raw: string): readonly ExternalMcpServerConfig[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : 'Invalid JSON';
    throw new OpcError(
      'VALIDATION_ERROR',
      `Failed to parse External MCP server configs JSON: ${detail}`,
    );
  }

  const rawList: unknown = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed['servers'])
      ? parsed['servers']
      : null;

  if (!Array.isArray(rawList)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'External MCP server configs JSON must be an array of server configs',
    );
  }

  const configs: ExternalMcpServerConfig[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < rawList.length; i += 1) {
    const validated = EXTERNAL_MCP_CONFIG_SCHEMA.safeParse(rawList[i]);
    if (!validated.success) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Invalid External MCP server config at index ${i}: ${validated.error.message}`,
        { index: i, issues: validated.error.issues },
      );
    }

    const item = validated.data;
    const serverKey = buildServerKey(item.serverId, item.companyId ?? null);
    if (seenKeys.has(serverKey)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Duplicate External MCP serverId "${item.serverId}" in config JSON`,
        {
          serverId: item.serverId,
          ...(item.companyId !== undefined ? { companyId: item.companyId } : {}),
        },
      );
    }
    seenKeys.add(serverKey);

    if (item.transport === 'stdio') {
      validateSpawnCommand(item.command, `configs[${i}].command`);
      if (item.args !== undefined) {
        item.args.forEach((arg, idx) => validateSpawnArg(arg, `configs[${i}].args[${idx}]`));
      }
      configs.push({
        serverId: item.serverId,
        ...(item.companyId !== undefined ? { companyId: item.companyId } : {}),
        transport: 'stdio',
        command: item.command,
        ...(item.displayName !== undefined ? { displayName: item.displayName } : {}),
        ...(item.args !== undefined ? { args: item.args } : {}),
        ...(item.env !== undefined ? { env: item.env } : {}),
        ...(item.preset !== undefined ? { preset: item.preset } : {}),
        ...(item.profileDir !== undefined ? { profileDir: item.profileDir } : {}),
        ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
      });
    } else {
      const normalizedUrl = validateHttpUrl(item.url, `configs[${i}].url`);
      configs.push({
        serverId: item.serverId,
        ...(item.companyId !== undefined ? { companyId: item.companyId } : {}),
        transport: 'http',
        url: normalizedUrl,
        ...(item.displayName !== undefined ? { displayName: item.displayName } : {}),
        ...(item.headers !== undefined ? { headers: item.headers } : {}),
        ...(item.preset !== undefined ? { preset: item.preset } : {}),
        ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
      });
    }
  }

  return configs;
}
