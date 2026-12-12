import { randomUUID } from 'node:crypto';
import { constants as fsConstants, readFileSync, unlinkSync } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { OpcError } from '@opc/shared';
import { z } from 'zod';
import type {
  ExternalMcpPreset,
  ExternalMcpServerConfig,
  HttpExternalMcpServerConfig,
  StdioExternalMcpServerConfig,
} from './external-mcp-manager.js';

export const EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION = 1 as const;

const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const PROFILE_NAME_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,48}$/i;
const COMPANY_ID_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const WINDOWS_RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PLAYWRIGHT_MCP_PACKAGE_ARG_PATTERN =
  /^@playwright\/mcp(?:@(?:latest|\d{1,4}\.\d{1,4}\.\d{1,4}))?$/;
const PLAYWRIGHT_BROWSER_NAME_PATTERN = /^(?:chrome|msedge|chromium)$/;

/**
 * Matches HTTP header or environment variable names that may hold credentials or session secrets.
 * Values for matching keys are NEVER written to disk by `LocalExternalMcpConfigStore`.
 */
export const SENSITIVE_CONFIG_KEY_PATTERN =
  /(?:^|[_-])key(?:$|[_-])|token|secret|password|passwd|api[_-]?key|auth|cookie|credential|private|session/i;

/**
 * Matches credential-bearing values that MUST NEVER be persisted to disk even when carried under
 * innocuous env/header names such as `DATABASE_URL` or custom headers.
 */
const SENSITIVE_VALUE_URL_USERINFO_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^/\s?#@]+@/i;
const SENSITIVE_VALUE_CONNECTION_PARAM_PATTERN =
  /(?:^|[;&?\s,])(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth|signature|sig)\s*=/i;
const SENSITIVE_VALUE_AUTH_SCHEME_PATTERN = /^\s*(?:bearer|basic|token|digest)\s+/i;
const SENSITIVE_VALUE_TOKEN_PREFIX_PATTERN =
  /\b(?:sk-|pk_|ghp_|gho_|ghs_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/i;
const SENSITIVE_VALUE_PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN\s+[A-Z0-9 _-]*PRIVATE KEY-----/i;

export function isSensitiveConfigKey(key: string): boolean {
  return SENSITIVE_CONFIG_KEY_PATTERN.test(key);
}

export function isSensitiveConfigValue(value: string): boolean {
  return (
    SENSITIVE_VALUE_URL_USERINFO_PATTERN.test(value) ||
    SENSITIVE_VALUE_CONNECTION_PARAM_PATTERN.test(value) ||
    SENSITIVE_VALUE_AUTH_SCHEME_PATTERN.test(value) ||
    SENSITIVE_VALUE_TOKEN_PREFIX_PATTERN.test(value) ||
    SENSITIVE_VALUE_PEM_PRIVATE_KEY_PATTERN.test(value)
  );
}

export interface PersistableFieldValidator {
  readonly maxLength: number;
  readonly pattern: RegExp;
}

/**
 * Strict allowlist of non-secret HTTP protocol headers eligible for disk persistence.
 * Header names are matched case-insensitively and values MUST match a tight non-secret grammar.
 * Any header outside this allowlist or failing format validation is omitted from disk and forces
 * `requiresCredentials = true` so opaque credentials can never be written in plaintext.
 */
export const PERSISTABLE_NON_SECRET_HEADER_VALIDATORS: ReadonlyMap<
  string,
  PersistableFieldValidator
> = new Map<string, PersistableFieldValidator>([
  [
    'accept',
    {
      maxLength: 128,
      pattern:
        /^(?:application\/json|text\/event-stream|text\/plain|\*\/\*)(?: *; *q=(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?))?(?: *, *(?:application\/json|text\/event-stream|text\/plain|\*\/\*)(?: *; *q=(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?))?)*$/i,
    },
  ],
  [
    'accept-language',
    {
      maxLength: 64,
      pattern:
        /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?(?: *; *q=(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?))?(?: *, *[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?(?: *; *q=(?:0(?:\.\d{1,3})?|1(?:\.0{1,3})?))?)*$/i,
    },
  ],
  [
    'content-type',
    {
      maxLength: 128,
      pattern:
        /^(?:application\/json|text\/event-stream|text\/plain)(?: *; *charset=(?:utf-8|us-ascii|iso-8859-1))?$/i,
    },
  ],
  [
    'mcp-protocol-version',
    {
      maxLength: 10,
      pattern: /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/,
    },
  ],
  [
    'cache-control',
    {
      maxLength: 64,
      pattern:
        /^(?:no-cache|no-store|max-age=\d{1,7})(?: *, *(?:no-cache|no-store|max-age=\d{1,7}))*$/i,
    },
  ],
]);

/**
 * Strict allowlist of non-secret stdio runtime metadata env variables eligible for disk persistence.
 * Any variable outside this allowlist or failing strict value format validation is omitted from
 * disk and forces `requiresCredentials = true`.
 */
export const PERSISTABLE_NON_SECRET_ENV_VALIDATORS: ReadonlyMap<
  string,
  PersistableFieldValidator
> = new Map<string, PersistableFieldValidator>([
  ['NODE_ENV', { maxLength: 16, pattern: /^(?:development|production|test)$/ }],
  ['LOG_LEVEL', { maxLength: 16, pattern: /^(?:trace|debug|info|warn|error|fatal|silent)$/ }],
  [
    'TZ',
    {
      maxLength: 64,
      pattern:
        /^(?:UTC|GMT|Etc\/GMT(?:[+-](?:1[0-4]|[0-9]))?|[A-Z][A-Za-z_]{1,19}\/[A-Za-z_][A-Za-z_-]{0,23}(?:\/[A-Za-z_][A-Za-z_-]{0,23})?)$/,
    },
  ],
  [
    'LANG',
    {
      maxLength: 32,
      pattern:
        /^(?:C|POSIX|C\.UTF-8|[a-z]{2,3}(?:_[A-Z]{2})?(?:\.(?:UTF-8|utf8|ISO-8859-1|ASCII))?)$/,
    },
  ],
  [
    'LC_ALL',
    {
      maxLength: 32,
      pattern:
        /^(?:C|POSIX|C\.UTF-8|[a-z]{2,3}(?:_[A-Z]{2})?(?:\.(?:UTF-8|utf8|ISO-8859-1|ASCII))?)$/,
    },
  ],
  ['NO_COLOR', { maxLength: 5, pattern: /^(?:0|1|true|false)$/ }],
  ['CI', { maxLength: 5, pattern: /^(?:0|1|true|false)$/ }],
  ['FORCE_COLOR', { maxLength: 5, pattern: /^(?:0|1|true|false)$/ }],
]);

export function isPersistableNonSecretHeaderEntry(key: string, value: string): boolean {
  if (typeof key !== 'string' || typeof value !== 'string') {
    return false;
  }
  if (FORBIDDEN_OBJECT_KEYS.has(key) || isSensitiveConfigKey(key) || isSensitiveConfigValue(value)) {
    return false;
  }
  const validator = PERSISTABLE_NON_SECRET_HEADER_VALIDATORS.get(key.toLowerCase());
  if (validator === undefined) {
    return false;
  }
  return value.length <= validator.maxLength && validator.pattern.test(value);
}

export function isPersistableNonSecretEnvEntry(key: string, value: string): boolean {
  if (typeof key !== 'string' || typeof value !== 'string') {
    return false;
  }
  if (FORBIDDEN_OBJECT_KEYS.has(key) || isSensitiveConfigKey(key) || isSensitiveConfigValue(value)) {
    return false;
  }
  const validator = PERSISTABLE_NON_SECRET_ENV_VALIDATORS.get(key);
  if (validator === undefined) {
    return false;
  }
  return value.length <= validator.maxLength && validator.pattern.test(value);
}

export interface PersistablePlaywrightBrowserArgsContext {
  readonly companyId: string;
  readonly profileDir?: string | undefined;
  readonly browserProfilesBaseDir?: string | undefined;
}

/**
 * Validates that a `playwright-browser` preset stdio `args` array strictly matches the allowlisted
 * non-secret Playwright MCP launch shape (`-y @playwright/mcp[@latest|@x.y.z]` plus optional
 * `--headless`, `--browser`/`--browser=<chrome|msedge|chromium>`, and `--user-data-dir` bound to
 * the validated tenant `profileDir`). Arbitrary raw stdio args are NEVER persistable.
 */
export function isPersistablePlaywrightBrowserArgs(
  args: readonly string[],
  context: PersistablePlaywrightBrowserArgsContext,
): boolean {
  if (!Array.isArray(args) || args.length < 2 || args.length > 7) {
    return false;
  }
  for (const arg of args) {
    if (
      typeof arg !== 'string' ||
      arg.length === 0 ||
      arg.length > 1_024 ||
      /[\0\r\n]/.test(arg) ||
      isSensitiveConfigValue(arg)
    ) {
      return false;
    }
  }

  if (args[0] !== '-y' || !PLAYWRIGHT_MCP_PACKAGE_ARG_PATTERN.test(args[1]!)) {
    return false;
  }

  let seenHeadless = false;
  let seenBrowser = false;
  let seenUserDataDir = false;

  for (let i = 2; i < args.length; ) {
    const token = args[i]!;
    if (token === '--headless') {
      if (seenHeadless) {
        return false;
      }
      seenHeadless = true;
      i += 1;
      continue;
    }

    if (token === '--browser' || token.startsWith('--browser=')) {
      if (seenBrowser) {
        return false;
      }
      let browserValue: string;
      if (token === '--browser') {
        if (i + 1 >= args.length) {
          return false;
        }
        browserValue = args[i + 1]!;
        i += 2;
      } else {
        browserValue = token.slice('--browser='.length);
        i += 1;
      }
      if (!PLAYWRIGHT_BROWSER_NAME_PATTERN.test(browserValue)) {
        return false;
      }
      seenBrowser = true;
      continue;
    }

    if (token === '--user-data-dir' || token.startsWith('--user-data-dir=')) {
      if (seenUserDataDir || context.profileDir === undefined) {
        return false;
      }
      let rawDir: string;
      if (token === '--user-data-dir') {
        if (i + 1 >= args.length) {
          return false;
        }
        rawDir = args[i + 1]!;
        i += 2;
      } else {
        rawDir = token.slice('--user-data-dir='.length);
        i += 1;
      }
      if (rawDir.length === 0 || /[\0\r\n]/.test(rawDir) || isSensitiveConfigValue(rawDir)) {
        return false;
      }
      const expectedProfileDir = resolve(context.profileDir);
      if (rawDir !== expectedProfileDir) {
        return false;
      }
      const profileLeaf = basename(expectedProfileDir);
      if (
        !PROFILE_NAME_SEGMENT_PATTERN.test(profileLeaf) ||
        WINDOWS_RESERVED_DEVICE_NAMES.test(profileLeaf)
      ) {
        return false;
      }
      if (context.browserProfilesBaseDir !== undefined) {
        let safeCompanyId: string;
        let validatedDir: string;
        try {
          safeCompanyId = validateCompanyId(context.companyId);
          validatedDir = validateProfileDirWithinTenantBase(
            rawDir,
            context.browserProfilesBaseDir,
            safeCompanyId,
          );
        } catch {
          return false;
        }
        const tenantBase = resolve(resolve(context.browserProfilesBaseDir), safeCompanyId);
        const rel = relative(tenantBase, validatedDir);
        if (
          rel.includes('/') ||
          rel.includes('\\') ||
          !PROFILE_NAME_SEGMENT_PATTERN.test(rel) ||
          WINDOWS_RESERVED_DEVICE_NAMES.test(rel)
        ) {
          return false;
        }
      }
      seenUserDataDir = true;
      continue;
    }

    return false;
  }

  return true;
}

export interface PersistedStdioExternalMcpServerRecord {
  readonly companyId: string;
  readonly serverId: string;
  readonly displayName?: string;
  readonly transport: 'stdio';
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly preset: ExternalMcpPreset | null;
  readonly profileDir?: string;
  readonly timeoutMs?: number;
  readonly redactedEnvKeys?: readonly string[];
  readonly redactedArgsCount?: number;
  readonly requiresCredentials: boolean;
  readonly updatedAtIso: string;
  readonly mutationId?: string;
}

export interface PersistedHttpExternalMcpServerRecord {
  readonly companyId: string;
  readonly serverId: string;
  readonly displayName?: string;
  readonly transport: 'http';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly preset: ExternalMcpPreset | null;
  readonly timeoutMs?: number;
  readonly redactedHeaderKeys?: readonly string[];
  readonly requiresCredentials: boolean;
  readonly updatedAtIso: string;
  readonly mutationId?: string;
}

export type PersistedExternalMcpServerRecord =
  | PersistedStdioExternalMcpServerRecord
  | PersistedHttpExternalMcpServerRecord;

export interface PendingExternalMcpActivation {
  readonly mutationId: string;
  readonly record: PersistedExternalMcpServerRecord;
  readonly stagedAtIso: string;
}

export interface CommitPendingExternalMcpResult {
  readonly committed: PersistedExternalMcpServerRecord;
  readonly replacedRecord: PersistedExternalMcpServerRecord | undefined;
}

export interface SanitizedExternalMcpConfigResult {
  readonly record: PersistedExternalMcpServerRecord;
  readonly redactedKeys: readonly string[];
}

export interface ExternalMcpConfigStorePort {
  loadAll(): Promise<readonly PersistedExternalMcpServerRecord[]>;
  listByCompany(companyId: string): Promise<readonly PersistedExternalMcpServerRecord[]>;
  get(
    companyId: string,
    serverId: string,
  ): Promise<PersistedExternalMcpServerRecord | undefined>;
  upsert(
    companyId: string,
    config: ExternalMcpServerConfig,
  ): Promise<PersistedExternalMcpServerRecord>;
  remove(companyId: string, serverId: string): Promise<boolean>;
  restoreRecord(
    companyId: string,
    serverId: string,
    record: PersistedExternalMcpServerRecord | undefined,
  ): Promise<void>;
  stagePending(
    companyId: string,
    serverId: string,
    config: ExternalMcpServerConfig,
    mutationId: string,
  ): Promise<PersistedExternalMcpServerRecord>;
  commitPending(
    companyId: string,
    serverId: string,
    mutationId: string,
  ): Promise<CommitPendingExternalMcpResult>;
  discardPending(companyId: string, serverId: string, mutationId: string): Promise<boolean>;
  rollbackMutation(
    companyId: string,
    serverId: string,
    expectedMutationId: string,
    replacedRecord: PersistedExternalMcpServerRecord | undefined,
  ): Promise<boolean>;
}

export interface LocalExternalMcpConfigStoreOptions {
  readonly filePath: string;
  readonly browserProfilesBaseDir?: string;
  readonly lockAcquireTimeoutMs?: number;
}

interface PersistedStoreDocument {
  readonly schemaVersion: typeof EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION;
  readonly servers: Record<string, PersistedExternalMcpServerRecord>;
  readonly pendingActivations?: Record<string, PendingExternalMcpActivation>;
}

function validateCompanyId(rawCompanyId: string): string {
  if (typeof rawCompanyId !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'External MCP persisted companyId must be a string');
  }
  const normalized = rawCompanyId.trim();
  if (
    normalized.length === 0 ||
    !COMPANY_ID_SEGMENT_PATTERN.test(normalized) ||
    WINDOWS_RESERVED_DEVICE_NAMES.test(normalized)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid External MCP companyId "${String(rawCompanyId)}": must be a valid tenant identifier`,
      { companyId: rawCompanyId },
    );
  }
  return normalized;
}

function validateServerId(rawServerId: string): string {
  if (typeof rawServerId !== 'string' || !SERVER_ID_PATTERN.test(rawServerId)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid External MCP serverId "${String(rawServerId)}": must match ${SERVER_ID_PATTERN.source}`,
      { serverId: rawServerId },
    );
  }
  return rawServerId;
}

function validateMutationId(rawMutationId: string): string {
  if (
    typeof rawMutationId !== 'string' ||
    rawMutationId.length === 0 ||
    rawMutationId.length > 128 ||
    rawMutationId.trim() !== rawMutationId ||
    /[\0\r\n]/.test(rawMutationId)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'External MCP mutationId must be a non-empty string without leading/trailing whitespace or control characters',
    );
  }
  return rawMutationId;
}

export function buildPersistedServerKey(companyId: string, serverId: string): string {
  return `${companyId}::${serverId}`;
}

/**
 * Ensures a tenant-scoped browser `profileDir` stays strictly inside `<browserProfilesBaseDir>/<companyId>/`.
 */
export function validateProfileDirWithinTenantBase(
  profileDir: string,
  browserProfilesBaseDir: string,
  companyId: string,
): string {
  if (typeof profileDir !== 'string' || profileDir.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'External MCP profileDir must be a non-empty path');
  }
  const safeCompanyId = validateCompanyId(companyId);
  const resolvedBase = resolve(browserProfilesBaseDir);
  const tenantBase = resolve(resolvedBase, safeCompanyId);
  const resolvedProfile = resolve(profileDir);

  const rel = relative(tenantBase, resolvedProfile);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'External MCP profileDir escapes tenant browserProfilesBaseDir',
      { companyId: safeCompanyId },
    );
  }
  return resolvedProfile;
}

function validateSpawnCommand(command: string): string {
  if (typeof command !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'External MCP stdio command must be a string');
  }
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'External MCP stdio command must be non-empty');
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'External MCP stdio command contains disallowed control characters',
    );
  }
  return trimmed;
}

function validateSpawnArgs(args: readonly string[] | undefined): readonly string[] | undefined {
  if (args === undefined) {
    return undefined;
  }
  return args.map((arg, index) => {
    if (typeof arg !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `External MCP stdio args[${index}] must be a string`);
    }
    if (arg.includes('\0')) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `External MCP stdio args[${index}] contains disallowed NUL byte`,
      );
    }
    return arg;
  });
}

function partitionPersistableRecord(
  input: Readonly<Record<string, string>> | undefined,
  label: string,
  isPersistable: (key: string, value: string) => boolean,
): {
  readonly safe: Readonly<Record<string, string>> | undefined;
  readonly redactedKeys: readonly string[];
} {
  if (input === undefined) {
    return { safe: undefined, redactedKeys: [] };
  }

  const safe: Record<string, string> = {};
  const redacted: string[] = [];

  for (const key of Object.getOwnPropertyNames(input)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new OpcError('VALIDATION_ERROR', `Forbidden reserved key "${key}" in ${label}`);
    }
    const value = input[key];
    if (typeof value !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `Non-string value for key "${key}" in ${label}`);
    }
    if (isPersistable(key, value)) {
      safe[key] = value;
    } else {
      redacted.push(key);
    }
  }

  redacted.sort((a, b) => a.localeCompare(b));
  return {
    safe: Object.keys(safe).length > 0 ? safe : undefined,
    redactedKeys: redacted,
  };
}

function parseAndSanitizeHttpUrl(rawUrl: string): {
  readonly sanitizedUrl: string;
  readonly hadUserinfo: boolean;
  readonly hadQuery: boolean;
  readonly hadFragment: boolean;
  readonly hadStrippedUrlParts: boolean;
} {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'External MCP HTTP url must be a non-empty http(s) URL');
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OpcError('VALIDATION_ERROR', 'External MCP HTTP url must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OpcError('VALIDATION_ERROR', 'External MCP HTTP url must use http or https protocol', {
      protocol: parsed.protocol,
    });
  }
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hadUserinfo = parsed.username.length > 0 || parsed.password.length > 0;
  const hadQuery = parsed.search.length > 0 || beforeHash.includes('?');
  const hadFragment = parsed.hash.length > 0 || hashIdx >= 0;
  const hadStrippedUrlParts = hadUserinfo || hadQuery || hadFragment;
  if (hadStrippedUrlParts) {
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return {
      sanitizedUrl: parsed.toString(),
      hadUserinfo,
      hadQuery,
      hadFragment,
      hadStrippedUrlParts: true,
    };
  }
  return {
    sanitizedUrl: trimmed,
    hadUserinfo: false,
    hadQuery: false,
    hadFragment: false,
    hadStrippedUrlParts: false,
  };
}

/**
 * Sanitizes an `ExternalMcpServerConfig` for tenant-scoped disk persistence, keeping ONLY
 * explicitly allowlisted non-secret `headers`/`env` fields with validated formats, validated
 * `playwright-browser` preset stdio arguments (never arbitrary raw stdio arguments), and stripping
 * embedded URL userinfo, query parameters, and fragments.
 */
export function sanitizeExternalMcpConfigForPersistence(
  rawCompanyId: string,
  config: ExternalMcpServerConfig,
  options: {
    readonly browserProfilesBaseDir?: string;
    readonly nowIso?: string;
    readonly mutationId?: string;
  } = {},
): SanitizedExternalMcpConfigResult {
  const companyId = validateCompanyId(rawCompanyId);
  const serverId = validateServerId(config.serverId);
  if (config.companyId !== undefined && config.companyId.trim() !== companyId) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `External MCP server "${serverId}" companyId mismatch between config and store scope`,
      { serverId },
    );
  }

  const preset: ExternalMcpPreset | null = config.preset ?? null;
  if (preset !== null && preset !== 'playwright-browser') {
    throw new OpcError('VALIDATION_ERROR', `Unsupported External MCP preset "${String(preset)}"`);
  }

  const displayName = config.displayName?.trim();
  const timeoutMs = config.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new OpcError('VALIDATION_ERROR', 'External MCP timeoutMs must be a positive finite number');
  }
  const normalizedTimeoutMs = timeoutMs !== undefined ? Math.floor(timeoutMs) : undefined;
  const updatedAtIso = options.nowIso ?? new Date().toISOString();
  const mutationId =
    options.mutationId !== undefined ? validateMutationId(options.mutationId) : undefined;

  if (config.transport === 'stdio') {
    const command = validateSpawnCommand(config.command);
    const validatedArgs = validateSpawnArgs(config.args);
    let profileDir: string | undefined;
    if (config.profileDir !== undefined) {
      profileDir =
        options.browserProfilesBaseDir !== undefined
          ? validateProfileDirWithinTenantBase(
              config.profileDir,
              options.browserProfilesBaseDir,
              companyId,
            )
          : resolve(config.profileDir);
    }

    let safeArgs: readonly string[] | undefined;
    let redactedArgsCount: number | undefined;
    if (validatedArgs !== undefined && validatedArgs.length > 0) {
      if (
        preset === 'playwright-browser' &&
        isPersistablePlaywrightBrowserArgs(validatedArgs, {
          companyId,
          ...(profileDir !== undefined ? { profileDir } : {}),
          ...(options.browserProfilesBaseDir !== undefined
            ? { browserProfilesBaseDir: options.browserProfilesBaseDir }
            : {}),
        })
      ) {
        safeArgs = [...validatedArgs];
      } else {
        redactedArgsCount = validatedArgs.length;
      }
    }

    const { safe: safeEnv, redactedKeys: redactedEnvKeys } = partitionPersistableRecord(
      config.env,
      'stdio env',
      isPersistableNonSecretEnvEntry,
    );
    const redactedKeys =
      redactedArgsCount !== undefined
        ? [...redactedEnvKeys, 'args'].sort((a, b) => a.localeCompare(b))
        : redactedEnvKeys;
    const requiresCredentials = redactedEnvKeys.length > 0 || redactedArgsCount !== undefined;
    const record: PersistedStdioExternalMcpServerRecord = {
      companyId,
      serverId,
      ...(displayName !== undefined && displayName.length > 0 ? { displayName } : {}),
      transport: 'stdio',
      command,
      ...(safeArgs !== undefined ? { args: safeArgs } : {}),
      ...(safeEnv !== undefined ? { env: safeEnv } : {}),
      preset,
      ...(profileDir !== undefined ? { profileDir } : {}),
      ...(normalizedTimeoutMs !== undefined ? { timeoutMs: normalizedTimeoutMs } : {}),
      ...(redactedEnvKeys.length > 0 ? { redactedEnvKeys } : {}),
      ...(redactedArgsCount !== undefined ? { redactedArgsCount } : {}),
      requiresCredentials,
      updatedAtIso,
      ...(mutationId !== undefined ? { mutationId } : {}),
    };
    return { record, redactedKeys };
  }

  if (config.transport === 'http') {
    const { sanitizedUrl, hadUserinfo, hadQuery, hadFragment } = parseAndSanitizeHttpUrl(config.url);
    const { safe: safeHeaders, redactedKeys: rawRedactedHeaders } = partitionPersistableRecord(
      config.headers,
      'http headers',
      isPersistableNonSecretHeaderEntry,
    );
    const urlRedactedMarkers: string[] = [];
    if (hadUserinfo) {
      urlRedactedMarkers.push('url:userinfo');
    }
    if (hadQuery) {
      urlRedactedMarkers.push('url:query');
    }
    if (hadFragment) {
      urlRedactedMarkers.push('url:fragment');
    }
    const redactedHeaderKeys =
      urlRedactedMarkers.length > 0
        ? [...rawRedactedHeaders, ...urlRedactedMarkers].sort((a, b) => a.localeCompare(b))
        : rawRedactedHeaders;
    const requiresCredentials = redactedHeaderKeys.length > 0;
    const record: PersistedHttpExternalMcpServerRecord = {
      companyId,
      serverId,
      ...(displayName !== undefined && displayName.length > 0 ? { displayName } : {}),
      transport: 'http',
      url: sanitizedUrl,
      ...(safeHeaders !== undefined ? { headers: safeHeaders } : {}),
      preset,
      ...(normalizedTimeoutMs !== undefined ? { timeoutMs: normalizedTimeoutMs } : {}),
      ...(redactedHeaderKeys.length > 0 ? { redactedHeaderKeys } : {}),
      requiresCredentials,
      updatedAtIso,
      ...(mutationId !== undefined ? { mutationId } : {}),
    };
    return { record, redactedKeys: redactedHeaderKeys };
  }

  throw new OpcError('VALIDATION_ERROR', 'Unsupported External MCP transport');
}

/**
 * Converts a non-secret `PersistedExternalMcpServerRecord` back into an `ExternalMcpServerConfig`.
 */
export function persistedRecordToExternalMcpServerConfig(
  record: PersistedExternalMcpServerRecord,
): ExternalMcpServerConfig {
  if (record.transport === 'stdio') {
    const stdioConfig: StdioExternalMcpServerConfig = {
      serverId: record.serverId,
      companyId: record.companyId,
      ...(record.displayName !== undefined ? { displayName: record.displayName } : {}),
      transport: 'stdio',
      command: record.command,
      ...(record.args !== undefined ? { args: [...record.args] } : {}),
      ...(record.env !== undefined ? { env: { ...record.env } } : {}),
      preset: record.preset,
      ...(record.profileDir !== undefined ? { profileDir: record.profileDir } : {}),
      ...(record.timeoutMs !== undefined ? { timeoutMs: record.timeoutMs } : {}),
    };
    return stdioConfig;
  }

  const httpConfig: HttpExternalMcpServerConfig = {
    serverId: record.serverId,
    companyId: record.companyId,
    ...(record.displayName !== undefined ? { displayName: record.displayName } : {}),
    transport: 'http',
    url: record.url,
    ...(record.headers !== undefined ? { headers: { ...record.headers } } : {}),
    preset: record.preset,
    ...(record.timeoutMs !== undefined ? { timeoutMs: record.timeoutMs } : {}),
  };
  return httpConfig;
}

const PERSISTED_STDIO_ENV_SCHEMA = z.record(z.string()).superRefine((obj, ctx) => {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Forbidden reserved key "${key}"`,
      });
      continue;
    }
    const value = obj[key];
    if (typeof value !== 'string' || !isPersistableNonSecretEnvEntry(key, value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Persisted stdio env entry "${key}" is not an explicitly allowlisted non-secret field with a valid value format`,
      });
    }
  }
});

const PERSISTED_HTTP_HEADERS_SCHEMA = z.record(z.string()).superRefine((obj, ctx) => {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Forbidden reserved key "${key}"`,
      });
      continue;
    }
    const value = obj[key];
    if (typeof value !== 'string' || !isPersistableNonSecretHeaderEntry(key, value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Persisted HTTP header "${key}" is not an explicitly allowlisted non-secret protocol header with a valid value format`,
      });
    }
  }
});

const COMPANY_ID_SCHEMA = z
  .string()
  .trim()
  .regex(COMPANY_ID_SEGMENT_PATTERN, 'Invalid companyId')
  .refine((val) => !WINDOWS_RESERVED_DEVICE_NAMES.test(val), {
    message: 'Reserved companyId segment',
  });

const SERVER_ID_SCHEMA = z.string().regex(SERVER_ID_PATTERN, 'Invalid serverId');

const MUTATION_ID_SCHEMA = z
  .string()
  .min(1)
  .max(128)
  .refine((val) => val.trim() === val && !/[\0\r\n]/.test(val), {
    message: 'Invalid mutationId',
  });

const PERSISTED_STDIO_RECORD_SCHEMA = z
  .object({
    companyId: COMPANY_ID_SCHEMA,
    serverId: SERVER_ID_SCHEMA,
    displayName: z.string().trim().min(1).max(120).optional(),
    transport: z.literal('stdio'),
    command: z.string().trim().min(1).max(512),
    args: z.array(z.string().max(4_096)).max(128).optional(),
    env: PERSISTED_STDIO_ENV_SCHEMA.optional(),
    preset: z.enum(['playwright-browser']).nullable(),
    profileDir: z.string().trim().min(1).max(1_024).optional(),
    timeoutMs: z.number().int().positive().optional(),
    redactedEnvKeys: z.array(z.string().min(1).max(128)).max(128).optional(),
    redactedArgsCount: z.number().int().positive().max(128).optional(),
    requiresCredentials: z.boolean(),
    updatedAtIso: z.string().datetime({ offset: true }),
    mutationId: MUTATION_ID_SCHEMA.optional(),
  })
  .strict();

const PERSISTED_HTTP_RECORD_SCHEMA = z
  .object({
    companyId: COMPANY_ID_SCHEMA,
    serverId: SERVER_ID_SCHEMA,
    displayName: z.string().trim().min(1).max(120).optional(),
    transport: z.literal('http'),
    url: z.string().trim().min(1).max(2_048),
    headers: PERSISTED_HTTP_HEADERS_SCHEMA.optional(),
    preset: z.enum(['playwright-browser']).nullable(),
    timeoutMs: z.number().int().positive().optional(),
    redactedHeaderKeys: z.array(z.string().min(1).max(128)).max(128).optional(),
    requiresCredentials: z.boolean(),
    updatedAtIso: z.string().datetime({ offset: true }),
    mutationId: MUTATION_ID_SCHEMA.optional(),
  })
  .strict();

const PERSISTED_RECORD_SCHEMA = z.discriminatedUnion('transport', [
  PERSISTED_STDIO_RECORD_SCHEMA,
  PERSISTED_HTTP_RECORD_SCHEMA,
]);

type ParsedPersistedRecord = z.infer<typeof PERSISTED_RECORD_SCHEMA>;

function verifyAndCloneParsedPersistedRecord(
  rawRecord: ParsedPersistedRecord,
  browserProfilesBaseDir: string | undefined,
): PersistedExternalMcpServerRecord {
  const key = buildPersistedServerKey(rawRecord.companyId, rawRecord.serverId);
  if (rawRecord.transport === 'stdio') {
    validateSpawnCommand(rawRecord.command);
    validateSpawnArgs(rawRecord.args);
    if (rawRecord.profileDir !== undefined && browserProfilesBaseDir !== undefined) {
      validateProfileDirWithinTenantBase(
        rawRecord.profileDir,
        browserProfilesBaseDir,
        rawRecord.companyId,
      );
    }
    const hasRedactedArgs = (rawRecord.redactedArgsCount ?? 0) > 0;
    const hasPersistedArgs = rawRecord.args !== undefined && rawRecord.args.length > 0;
    if (hasPersistedArgs) {
      if (hasRedactedArgs) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `External MCP config store entry "${key}" cannot contain both persisted args and redactedArgsCount`,
          { key },
        );
      }
      if (rawRecord.preset === null) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `External MCP config store entry "${key}" must not persist arbitrary raw stdio args`,
          { key },
        );
      }
      if (
        !isPersistablePlaywrightBrowserArgs(rawRecord.args!, {
          companyId: rawRecord.companyId,
          ...(rawRecord.profileDir !== undefined ? { profileDir: rawRecord.profileDir } : {}),
          ...(browserProfilesBaseDir !== undefined ? { browserProfilesBaseDir } : {}),
        })
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `External MCP config store entry "${key}" contains non-allowlisted playwright-browser stdio args`,
          { key },
        );
      }
    }
    const expectedRequiresCreds =
      (rawRecord.redactedEnvKeys?.length ?? 0) > 0 || hasRedactedArgs;
    if (rawRecord.requiresCredentials !== expectedRequiresCreds) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `External MCP config store entry "${key}" has inconsistent requiresCredentials flag`,
        { key },
      );
    }
    return {
      companyId: rawRecord.companyId,
      serverId: rawRecord.serverId,
      ...(rawRecord.displayName !== undefined ? { displayName: rawRecord.displayName } : {}),
      transport: 'stdio',
      command: rawRecord.command,
      ...(hasPersistedArgs ? { args: [...rawRecord.args!] } : {}),
      ...(rawRecord.env !== undefined ? { env: { ...rawRecord.env } } : {}),
      preset: rawRecord.preset,
      ...(rawRecord.profileDir !== undefined ? { profileDir: rawRecord.profileDir } : {}),
      ...(rawRecord.timeoutMs !== undefined ? { timeoutMs: rawRecord.timeoutMs } : {}),
      ...(rawRecord.redactedEnvKeys !== undefined
        ? { redactedEnvKeys: [...rawRecord.redactedEnvKeys] }
        : {}),
      ...(rawRecord.redactedArgsCount !== undefined
        ? { redactedArgsCount: rawRecord.redactedArgsCount }
        : {}),
      requiresCredentials: rawRecord.requiresCredentials,
      updatedAtIso: rawRecord.updatedAtIso,
      ...(rawRecord.mutationId !== undefined ? { mutationId: rawRecord.mutationId } : {}),
    };
  }

  const urlCheck = parseAndSanitizeHttpUrl(rawRecord.url);
  if (urlCheck.hadStrippedUrlParts) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `External MCP config store entry "${key}" must not persist embedded URL credentials, query parameters, or fragments`,
      { key },
    );
  }
  const expectedRequiresCreds = (rawRecord.redactedHeaderKeys?.length ?? 0) > 0;
  if (rawRecord.requiresCredentials !== expectedRequiresCreds) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `External MCP config store entry "${key}" has inconsistent requiresCredentials flag`,
      { key },
    );
  }
  return {
    companyId: rawRecord.companyId,
    serverId: rawRecord.serverId,
    ...(rawRecord.displayName !== undefined ? { displayName: rawRecord.displayName } : {}),
    transport: 'http',
    url: rawRecord.url,
    ...(rawRecord.headers !== undefined ? { headers: { ...rawRecord.headers } } : {}),
    preset: rawRecord.preset,
    ...(rawRecord.timeoutMs !== undefined ? { timeoutMs: rawRecord.timeoutMs } : {}),
    ...(rawRecord.redactedHeaderKeys !== undefined
      ? { redactedHeaderKeys: [...rawRecord.redactedHeaderKeys] }
      : {}),
    requiresCredentials: rawRecord.requiresCredentials,
    updatedAtIso: rawRecord.updatedAtIso,
    ...(rawRecord.mutationId !== undefined ? { mutationId: rawRecord.mutationId } : {}),
  };
}

/**
 * Validates a sanitized persisted External MCP server record against the exact Zod schema and
 * semantic invariants enforced when loading `LocalExternalMcpConfigStore` from disk.
 */
export function validateSanitizedPersistedExternalMcpRecord(
  record: PersistedExternalMcpServerRecord,
  options: { readonly browserProfilesBaseDir?: string } = {},
): PersistedExternalMcpServerRecord {
  const validated = PERSISTED_RECORD_SCHEMA.safeParse(record);
  if (!validated.success) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `External MCP persisted config failed schema validation: ${validated.error.message}`,
      {
        issues: validated.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
    );
  }
  return verifyAndCloneParsedPersistedRecord(validated.data, options.browserProfilesBaseDir);
}

const PENDING_ACTIVATION_SCHEMA = z
  .object({
    mutationId: MUTATION_ID_SCHEMA,
    record: PERSISTED_RECORD_SCHEMA,
    stagedAtIso: z.string().datetime({ offset: true }),
  })
  .strict();

const PERSISTED_STORE_DOCUMENT_SCHEMA = z
  .object({
    schemaVersion: z.literal(EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION),
    servers: z.record(PERSISTED_RECORD_SCHEMA).superRefine((map, ctx) => {
      for (const key of Object.getOwnPropertyNames(map)) {
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Forbidden reserved server map key "${key}"`,
          });
        }
      }
    }),
    pendingActivations: z
      .record(PENDING_ACTIVATION_SCHEMA)
      .superRefine((map, ctx) => {
        for (const key of Object.getOwnPropertyNames(map)) {
          if (FORBIDDEN_OBJECT_KEYS.has(key)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Forbidden reserved pendingActivations map key "${key}"`,
            });
          }
        }
      })
      .optional(),
  })
  .strict();

const LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;
const INITIAL_LOCK_BACKOFF_MS = 5;
const MAX_LOCK_BACKOFF_MS = 50;

interface StoreLockFilePayload {
  readonly pid: number;
  readonly token: string;
  readonly createdAtIso: string;
}

function getFsErrorCode(err: unknown): string | undefined {
  return typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined;
}

function isEnoentError(err: unknown): boolean {
  return getFsErrorCode(err) === 'ENOENT';
}

function isTransientWindowsFsError(err: unknown): boolean {
  if (process.platform !== 'win32') {
    return false;
  }
  const code = getFsErrorCode(err);
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return getFsErrorCode(err) === 'EPERM';
  }
}

function parseStoreLockPayload(raw: string): StoreLockFilePayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj['pid'] !== 'number' ||
    !Number.isInteger(obj['pid']) ||
    obj['pid'] <= 0 ||
    typeof obj['token'] !== 'string' ||
    obj['token'].length === 0 ||
    typeof obj['createdAtIso'] !== 'string' ||
    obj['createdAtIso'].length === 0
  ) {
    return undefined;
  }
  return {
    pid: obj['pid'],
    token: obj['token'],
    createdAtIso: obj['createdAtIso'],
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise<void>((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

interface LockStalenessInspection {
  readonly vanished: boolean;
  readonly stale: boolean;
  readonly token: string | undefined;
  readonly mtimeMs: number | undefined;
}

async function inspectLockStaleness(
  lockPath: string,
  nowMs: number,
): Promise<LockStalenessInspection> {
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(lockPath);
  } catch (err: unknown) {
    if (isEnoentError(err)) {
      return { vanished: true, stale: false, token: undefined, mtimeMs: undefined };
    }
    return { vanished: false, stale: false, token: undefined, mtimeMs: undefined };
  }

  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch (err: unknown) {
    if (isEnoentError(err)) {
      return { vanished: true, stale: false, token: undefined, mtimeMs: undefined };
    }
    return { vanished: false, stale: false, token: undefined, mtimeMs: st.mtimeMs };
  }

  const parsed = parseStoreLockPayload(raw);
  if (parsed === undefined) {
    // An empty or partial lockfile may belong to a live writer between open() and writeFile().
    // Only treat unparseable lockfiles as stale once their filesystem mtime exceeds STALE_LOCK_MS.
    const isOld = nowMs - st.mtimeMs >= STALE_LOCK_MS;
    return { vanished: false, stale: isOld, token: undefined, mtimeMs: st.mtimeMs };
  }

  // Never reap a well-formed lockfile while its owner PID is alive on this host, regardless of age.
  // Only reap a well-formed lockfile when its owner PID is confirmed dead.
  if (isProcessAlive(parsed.pid)) {
    return { vanished: false, stale: false, token: parsed.token, mtimeMs: st.mtimeMs };
  }

  return { vanished: false, stale: true, token: parsed.token, mtimeMs: st.mtimeMs };
}

/**
 * Atomic, tenant-scoped local JSON store for dynamic External MCP server configurations.
 *
 * Supported deployment topology:
 * - Same-host writers sharing a local filesystem and PID namespace. Cross-process write
 *   serialization relies on exclusive `O_CREAT | O_EXCL` lockfiles paired with same-host PID
 *   liveness checks (`process.kill(pid, 0)`); live-owner lockfiles are never stolen by age, and
 *   multi-host shared filesystems (e.g. NFS/SMB across distinct PID namespaces) are not supported.
 *
 * Security invariants:
 * - Every entry is strictly keyed by `${companyId}::${serverId}`; unscoped or mismatched entries fail closed.
 * - ONLY explicitly allowlisted non-secret HTTP protocol `headers` and stdio `env` keys with validated
 *   value formats are persisted; all unrecognized/opaque entries plus URL userinfo, query parameters,
 *   and fragments are omitted from disk and force `requiresCredentials = true`.
 * - Corrupt, tampered, non-allowlisted, or unsupported-version JSON files fail closed with `VALIDATION_ERROR`.
 * - Persisted `profileDir` paths are verified to stay within `<browserProfilesBaseDir>/<companyId>/`.
 * - Uncommitted 2-phase staging records live exclusively under `pendingActivations` and are ignored by
 *   `loadAll()`, `listByCompany()`, and `get()` so `servers` remains the sole authoritative committed view.
 */
export class LocalExternalMcpConfigStore implements ExternalMcpConfigStorePort {
  readonly #filePath: string;
  readonly #browserProfilesBaseDir: string | undefined;
  readonly #lockAcquireTimeoutMs: number;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(options: string | LocalExternalMcpConfigStoreOptions) {
    const rawFilePath = typeof options === 'string' ? options : options.filePath;
    if (typeof rawFilePath !== 'string' || rawFilePath.trim().length === 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'LocalExternalMcpConfigStore filePath must be a non-empty path',
      );
    }
    this.#filePath = resolve(rawFilePath);
    const rawBaseDir = typeof options === 'string' ? undefined : options.browserProfilesBaseDir;
    this.#browserProfilesBaseDir =
      rawBaseDir !== undefined && rawBaseDir.trim().length > 0 ? resolve(rawBaseDir) : undefined;
    const rawLockTimeoutMs = typeof options === 'string' ? undefined : options.lockAcquireTimeoutMs;
    if (
      rawLockTimeoutMs !== undefined &&
      (!Number.isFinite(rawLockTimeoutMs) || rawLockTimeoutMs <= 0)
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'LocalExternalMcpConfigStore lockAcquireTimeoutMs must be a positive finite number',
      );
    }
    this.#lockAcquireTimeoutMs =
      rawLockTimeoutMs !== undefined ? Math.floor(rawLockTimeoutMs) : LOCK_ACQUIRE_TIMEOUT_MS;
  }

  get filePath(): string {
    return this.#filePath;
  }

  get browserProfilesBaseDir(): string | undefined {
    return this.#browserProfilesBaseDir;
  }

  async loadAll(): Promise<readonly PersistedExternalMcpServerRecord[]> {
    const doc = await this.#readDocument();
    return Object.values(doc.servers).map((record) => this.#cloneRecord(record));
  }

  async listByCompany(rawCompanyId: string): Promise<readonly PersistedExternalMcpServerRecord[]> {
    const companyId = validateCompanyId(rawCompanyId);
    const doc = await this.#readDocument();
    const results: PersistedExternalMcpServerRecord[] = [];
    for (const record of Object.values(doc.servers)) {
      if (record.companyId === companyId) {
        results.push(this.#cloneRecord(record));
      }
    }
    return results;
  }

  async get(
    rawCompanyId: string,
    rawServerId: string,
  ): Promise<PersistedExternalMcpServerRecord | undefined> {
    const companyId = validateCompanyId(rawCompanyId);
    const serverId = validateServerId(rawServerId);
    const doc = await this.#readDocument();
    const record = doc.servers[buildPersistedServerKey(companyId, serverId)];
    return record !== undefined ? this.#cloneRecord(record) : undefined;
  }

  async upsert(
    rawCompanyId: string,
    config: ExternalMcpServerConfig,
  ): Promise<PersistedExternalMcpServerRecord> {
    // Fail fast on validation errors before acquiring the cross-process lock.
    const preflight = sanitizeExternalMcpConfigForPersistence(rawCompanyId, config, {
      ...(this.#browserProfilesBaseDir !== undefined
        ? { browserProfilesBaseDir: this.#browserProfilesBaseDir }
        : {}),
    });
    validateSanitizedPersistedExternalMcpRecord(preflight.record, {
      ...(this.#browserProfilesBaseDir !== undefined
        ? { browserProfilesBaseDir: this.#browserProfilesBaseDir }
        : {}),
    });

    const writtenRecord = await this.#runSerialized(async (lockToken) => {
      const mutationId = randomUUID();
      const { record } = sanitizeExternalMcpConfigForPersistence(rawCompanyId, config, {
        ...(this.#browserProfilesBaseDir !== undefined
          ? { browserProfilesBaseDir: this.#browserProfilesBaseDir }
          : {}),
        mutationId,
      });
      const validatedRecord = validateSanitizedPersistedExternalMcpRecord(record, {
        ...(this.#browserProfilesBaseDir !== undefined
          ? { browserProfilesBaseDir: this.#browserProfilesBaseDir }
          : {}),
      });
      const doc = await this.#readDocument();
      const nextServers: Record<string, PersistedExternalMcpServerRecord> = { ...doc.servers };
      nextServers[buildPersistedServerKey(validatedRecord.companyId, validatedRecord.serverId)] =
        validatedRecord;
      await this.#writeDocumentAtomically(
        {
          schemaVersion: EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION,
          servers: nextServers,
          ...(doc.pendingActivations !== undefined
            ? { pendingActivations: doc.pendingActivations }
            : {}),
        },
        lockToken,
      );
      return validatedRecord;
    });

    return this.#cloneRecord(writtenRecord);
  }

  async remove(rawCompanyId: string, rawServerId: string): Promise<boolean> {
    const companyId = validateCompanyId(rawCompanyId);
    const serverId = validateServerId(rawServerId);
    const key = buildPersistedServerKey(companyId, serverId);

    return await this.#runSerialized(async (lockToken) => {
      const doc = await this.#readDocument();
      if (!Object.prototype.hasOwnProperty.call(doc.servers, key)) {
        return false;
      }
      const nextServers: Record<string, PersistedExternalMcpServerRecord> = { ...doc.servers };
      delete nextServers[key];
      await this.#writeDocumentAtomically(
        {
          schemaVersion: EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION,
          servers: nextServers,
          ...(doc.pendingActivations !== undefined
            ? { pendingActivations: doc.pendingActivations }
            : {}),
        },
        lockToken,
      );
      return true;
    });
  }

  async restoreRecord(
    rawCompanyId: string,
    rawServerId: string,
    record: PersistedExternalMcpServerRecord | undefined,
  ): Promise<void> {
    const companyId = validateCompanyId(rawCompanyId);
    const serverId = validateServerId(rawServerId);
    const key = buildPersistedServerKey(companyId, serverId);

    let validatedRecord: PersistedExternalMcpServerRecord | undefined;
    if (record !== undefined) {
      validatedRecord = validateSanitizedPersistedExternalMcpRecord(record, {
        ...(this.#browserProfilesBaseDir !== undefined
          ? { browserProfilesBaseDir: this.#browserProfilesBaseDir }
          : {}),
      });
      if (validatedRecord.companyId !== companyId || validatedRecord.serverId !== serverId) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `External MCP restoreRecord scope mismatch: expected "${key}", got "${buildPersistedServerKey(validatedRecord.companyId, validatedRecord.serverId)}"`,
          { key },
        );
      }
    }

    await this.#runSerialized(async (lockToken) => {
      const doc = await this.#readDocument();
      const nextServers: Record<string, PersistedExternalMcpServerRecord> = { ...doc.servers };
      if (validatedRecord !== undefined) {
        nextServers[key] = validatedRecord;
      } else {
        if (!Object.prototype.hasOwnProperty.call(nextServers, key)) {
          return;
        }
        delete nextServers[key];
      }
      await this.#writeDocumentAtomically(
        {
          schemaVersion: EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION,
          servers: nextServers,
          ...(doc.pendingActivations !== undefined
            ? { pendingActivations: doc.pendingActivations }
            : {}),
        },
        lockToken,
      );
    });
  }

  async stagePending(
    rawCompanyId: string,
    rawServerId: string,
    config: ExternalMcpServerConfig,
    rawMutationId: string,
  ): Promise<PersistedExternalMcpServerRecord> {
    const companyId = validateCompanyId(rawCompanyId);
    const serverId = validateServerId(rawServerId);
    const mutationId = validateMutationId(rawMutationId);
    if (config.serverId !== serverId) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `External MCP stagePending serverId mismatch: expected "${serverId}", got "${config.serverId}"`,
        { serverId },
      );
    }
    const key = buildPersistedServerKey(companyId, serverId);
    const stagedAtIso = new Date().toISOString();
    const { record } = sanitizeExternalMcpConfigForPersistence(companyId, config, {
      ...(this.#browserProfilesBaseDir !== undefined
        ? { browserProfilesBaseDir: this.#browserProfilesBaseDir }
        : {}),
      nowIso: stagedAtIso,
      mutationId,
    });
    const validatedRecord = validateSanitizedPersistedExternalMcpRecord(record, {
      ...(this.#browserProfilesBaseDir !== undefined
        ? { browserProfilesBaseDir: this.#browserProfilesBaseDir }
        : {}),
    });

    await this.#runSerialized(async (lockToken) => {
      const doc = await this.#readDocument();
      const nextPending = Object.assign(
        Object.create(null) as Record<string, PendingExternalMcpActivation>,
        doc.pendingActivations ?? {},
      );
      nextPending[key] = {
        mutationId,
        record: validatedRecord,
        stagedAtIso,
      };
      await this.#writeDocumentAtomically(
        {
          schemaVersion: EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION,
          servers: doc.servers,
          pendingActivations: nextPending,
        },
        lockToken,
      );
    });

    return this.#cloneRecord(validatedRecord);
  }

  async commitPending(
    rawCompanyId: string,
    rawServerId: string,
    rawMutationId: string,
  ): Promise<CommitPendingExternalMcpResult> {
    const companyId = validateCompanyId(rawCompanyId);
    const serverId = validateServerId(rawServerId);
    const mutationId = validateMutationId(rawMutationId);
    const key = buildPersistedServerKey(companyId, serverId);

    return await this.#runSerialized(async (lockToken) => {
      const doc = await this.#readDocument();
      const pending = doc.pendingActivations?.[key];
      if (pending === undefined || pending.mutationId !== mutationId) {
        throw new OpcError(
          'CONFLICT_CAS',
          `External MCP pending activation "${key}" is missing or superseded by a newer mutation`,
          { key, mutationId },
        );
      }

      const existing = doc.servers[key];
      const replacedRecord = existing !== undefined ? this.#cloneRecord(existing) : undefined;
      const committedRecord: PersistedExternalMcpServerRecord =
        pending.record.mutationId === mutationId
          ? this.#cloneRecord(pending.record)
          : validateSanitizedPersistedExternalMcpRecord(
              { ...pending.record, mutationId },
              {
                ...(this.#browserProfilesBaseDir !== undefined
                  ? { browserProfilesBaseDir: this.#browserProfilesBaseDir }
                  : {}),
              },
            );

      const nextServers: Record<string, PersistedExternalMcpServerRecord> = {
        ...doc.servers,
        [key]: committedRecord,
      };
      const nextPending = Object.assign(
        Object.create(null) as Record<string, PendingExternalMcpActivation>,
        doc.pendingActivations ?? {},
      );
      delete nextPending[key];

      await this.#writeDocumentAtomically(
        {
          schemaVersion: EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION,
          servers: nextServers,
          ...(Object.keys(nextPending).length > 0 ? { pendingActivations: nextPending } : {}),
        },
        lockToken,
      );

      return {
        committed: this.#cloneRecord(committedRecord),
        replacedRecord,
      };
    });
  }

  async discardPending(
    rawCompanyId: string,
    rawServerId: string,
    rawMutationId: string,
  ): Promise<boolean> {
    const companyId = validateCompanyId(rawCompanyId);
    const serverId = validateServerId(rawServerId);
    const mutationId = validateMutationId(rawMutationId);
    const key = buildPersistedServerKey(companyId, serverId);

    return await this.#runSerialized(async (lockToken) => {
      const doc = await this.#readDocument();
      const pending = doc.pendingActivations?.[key];
      if (pending === undefined || pending.mutationId !== mutationId) {
        return false;
      }

      const nextPending = Object.assign(
        Object.create(null) as Record<string, PendingExternalMcpActivation>,
        doc.pendingActivations ?? {},
      );
      delete nextPending[key];

      await this.#writeDocumentAtomically(
        {
          schemaVersion: EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION,
          servers: doc.servers,
          ...(Object.keys(nextPending).length > 0 ? { pendingActivations: nextPending } : {}),
        },
        lockToken,
      );
      return true;
    });
  }

  async rollbackMutation(
    rawCompanyId: string,
    rawServerId: string,
    rawExpectedMutationId: string,
    replacedRecord: PersistedExternalMcpServerRecord | undefined,
  ): Promise<boolean> {
    const companyId = validateCompanyId(rawCompanyId);
    const serverId = validateServerId(rawServerId);
    const expectedMutationId = validateMutationId(rawExpectedMutationId);
    const key = buildPersistedServerKey(companyId, serverId);

    let validatedReplaced: PersistedExternalMcpServerRecord | undefined;
    if (replacedRecord !== undefined) {
      validatedReplaced = validateSanitizedPersistedExternalMcpRecord(replacedRecord, {
        ...(this.#browserProfilesBaseDir !== undefined
          ? { browserProfilesBaseDir: this.#browserProfilesBaseDir }
          : {}),
      });
      if (validatedReplaced.companyId !== companyId || validatedReplaced.serverId !== serverId) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `External MCP rollbackMutation scope mismatch: expected "${key}", got "${buildPersistedServerKey(validatedReplaced.companyId, validatedReplaced.serverId)}"`,
          { key },
        );
      }
    }

    return await this.#runSerialized(async (lockToken) => {
      const doc = await this.#readDocument();
      const current = doc.servers[key];
      if (current === undefined || current.mutationId !== expectedMutationId) {
        return false;
      }

      const nextServers: Record<string, PersistedExternalMcpServerRecord> = { ...doc.servers };
      if (validatedReplaced !== undefined) {
        nextServers[key] = validatedReplaced;
      } else {
        delete nextServers[key];
      }

      await this.#writeDocumentAtomically(
        {
          schemaVersion: EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION,
          servers: nextServers,
          ...(doc.pendingActivations !== undefined
            ? { pendingActivations: doc.pendingActivations }
            : {}),
        },
        lockToken,
      );
      return true;
    });
  }

  async #runSerialized<T>(fn: (lockToken: string) => Promise<T>): Promise<T> {
    const previous = this.#writeChain;
    let release!: () => void;
    this.#writeChain = new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    });
    await previous;
    try {
      return await this.#withCrossProcessLock(fn);
    } finally {
      release();
    }
  }

  async #withCrossProcessLock<T>(fn: (lockToken: string) => Promise<T>): Promise<T> {
    const lockPath = `${this.#filePath}.lock`;
    await mkdir(dirname(this.#filePath), { recursive: true });

    const token = randomUUID();
    const deadline = Date.now() + this.#lockAcquireTimeoutMs;
    let backoffMs = INITIAL_LOCK_BACKOFF_MS;

    for (;;) {
      try {
        const handle = await open(
          lockPath,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
          0o600,
        );
        let closed = false;
        try {
          const payload: StoreLockFilePayload = {
            pid: process.pid,
            token,
            createdAtIso: new Date().toISOString(),
          };
          await handle.writeFile(`${JSON.stringify(payload)}\n`, 'utf8');
          if (process.platform !== 'win32') {
            await handle.chmod(0o600);
          }
          await handle.close();
          closed = true;
        } catch (writeErr: unknown) {
          if (!closed) {
            await handle.close().catch(() => undefined);
          }
          await unlink(lockPath).catch(() => undefined);
          throw writeErr;
        }
        break;
      } catch (err: unknown) {
        const code = getFsErrorCode(err);
        if (code === 'EEXIST') {
          const reapedOrVanished = await this.#tryReapStaleLock(lockPath);
          if (reapedOrVanished) {
            continue;
          }
        } else if (!isTransientWindowsFsError(err)) {
          throw err;
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new OpcError(
            'RESOURCE_BUSY',
            `Timed out after ${this.#lockAcquireTimeoutMs}ms waiting for External MCP config store lock`,
            { lockPath },
          );
        }
        const jitterMs = Math.floor(Math.random() * 5);
        await sleepMs(Math.min(remainingMs, backoffMs + jitterMs));
        backoffMs = Math.min(MAX_LOCK_BACKOFF_MS, Math.ceil(backoffMs * 1.5));
      }
    }

    const onProcessExit = (): void => {
      try {
        const raw = readFileSync(lockPath, 'utf8');
        const parsed = parseStoreLockPayload(raw);
        if (parsed !== undefined && parsed.token === token) {
          unlinkSync(lockPath);
        }
      } catch {
        // Best-effort token-checked synchronous cleanup on clean process exit.
      }
    };
    process.once('exit', onProcessExit);

    try {
      return await fn(token);
    } finally {
      try {
        await this.#releaseCrossProcessLock(lockPath, token);
      } finally {
        process.off('exit', onProcessExit);
      }
    }
  }

  async #assertLockOwnership(lockPath: string, expectedToken: string): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const raw = await readFile(lockPath, 'utf8');
        const parsed = parseStoreLockPayload(raw);
        if (parsed !== undefined && parsed.token === expectedToken) {
          return;
        }
        throw new OpcError(
          'RESOURCE_BUSY',
          'External MCP config store lock ownership was lost before atomic commit',
          { lockPath },
        );
      } catch (err: unknown) {
        if (err instanceof OpcError) {
          throw err;
        }
        if (isTransientWindowsFsError(err) && attempt < 3) {
          await sleepMs(5 * (attempt + 1));
          continue;
        }
        throw new OpcError(
          'RESOURCE_BUSY',
          'External MCP config store lockfile is missing or unreadable before atomic commit',
          { lockPath },
        );
      }
    }
  }

  async #tryReapStaleLock(lockPath: string): Promise<boolean> {
    const firstCheck = await inspectLockStaleness(lockPath, Date.now());
    if (firstCheck.vanished) {
      return true;
    }
    if (!firstCheck.stale) {
      return false;
    }

    // Serialize stale-lock reaping across competing waiters so two waiters cannot both
    // observe the same stale lock and delete a newly acquired live lock.
    const reapPath = `${lockPath}.reap`;
    let reapHandle: Awaited<ReturnType<typeof open>>;
    try {
      reapHandle = await open(
        reapPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
    } catch (err: unknown) {
      if (getFsErrorCode(err) === 'EEXIST') {
        try {
          const reapStat = await stat(reapPath);
          if (Date.now() - reapStat.mtimeMs >= STALE_LOCK_MS) {
            await unlink(reapPath).catch(() => undefined);
          }
        } catch {
          // Ignore races if the other reaper already removed reapPath.
        }
      }
      return false;
    }
    await reapHandle.close().catch(() => undefined);

    try {
      const secondCheck = await inspectLockStaleness(lockPath, Date.now());
      if (secondCheck.vanished) {
        return true;
      }
      if (!secondCheck.stale) {
        return false;
      }
      const sameLock =
        firstCheck.token !== undefined
          ? secondCheck.token === firstCheck.token
          : secondCheck.token === undefined && secondCheck.mtimeMs === firstCheck.mtimeMs;
      if (!sameLock) {
        return false;
      }
      await unlink(lockPath).catch((err: unknown) => {
        if (!isEnoentError(err)) {
          throw err;
        }
      });
      return true;
    } catch {
      return false;
    } finally {
      await unlink(reapPath).catch(() => undefined);
    }
  }

  async #releaseCrossProcessLock(lockPath: string, expectedToken: string): Promise<void> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        const raw = await readFile(lockPath, 'utf8');
        const parsed = parseStoreLockPayload(raw);
        if (parsed === undefined || parsed.token !== expectedToken) {
          return;
        }
        await unlink(lockPath);
        return;
      } catch (err: unknown) {
        if (isEnoentError(err)) {
          return;
        }
        if (isTransientWindowsFsError(err) && attempt < 5) {
          await sleepMs(5 * (attempt + 1));
          continue;
        }
        // Best-effort token-checked unlock; avoid masking the primary operation outcome.
        return;
      }
    }
  }

  async #readDocument(): Promise<PersistedStoreDocument> {
    let rawText!: string;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        rawText = await readFile(this.#filePath, 'utf8');
        break;
      } catch (err: unknown) {
        if (isEnoentError(err)) {
          return {
            schemaVersion: EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION,
            servers: Object.create(null) as Record<string, PersistedExternalMcpServerRecord>,
          };
        }
        if (isTransientWindowsFsError(err) && attempt < 3) {
          await sleepMs(5 * (attempt + 1));
          continue;
        }
        throw new OpcError(
          'VALIDATION_ERROR',
          `Failed to read External MCP config store: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (err: unknown) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `External MCP config store contains corrupt JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const validated = PERSISTED_STORE_DOCUMENT_SCHEMA.safeParse(parsedJson);
    if (!validated.success) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `External MCP config store failed schema validation: ${validated.error.message}`,
        {
          issues: validated.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      );
    }

    const safeServers = Object.create(null) as Record<string, PersistedExternalMcpServerRecord>;
    for (const [key, rawRecord] of Object.entries(validated.data.servers)) {
      const expectedKey = buildPersistedServerKey(rawRecord.companyId, rawRecord.serverId);
      if (key !== expectedKey) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `External MCP config store key "${key}" does not match entry scope "${expectedKey}"`,
          { key, expectedKey },
        );
      }
      safeServers[expectedKey] = verifyAndCloneParsedPersistedRecord(
        rawRecord,
        this.#browserProfilesBaseDir,
      );
    }

    const safePending = Object.create(null) as Record<string, PendingExternalMcpActivation>;
    if (validated.data.pendingActivations !== undefined) {
      for (const [key, rawPending] of Object.entries(validated.data.pendingActivations)) {
        const expectedKey = buildPersistedServerKey(
          rawPending.record.companyId,
          rawPending.record.serverId,
        );
        if (key !== expectedKey) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `External MCP config store pendingActivations key "${key}" does not match entry scope "${expectedKey}"`,
            { key, expectedKey },
          );
        }
        const verifiedPendingRecord = verifyAndCloneParsedPersistedRecord(
          rawPending.record,
          this.#browserProfilesBaseDir,
        );
        if (
          verifiedPendingRecord.mutationId !== undefined &&
          verifiedPendingRecord.mutationId !== rawPending.mutationId
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `External MCP config store pendingActivations entry "${key}" mutationId mismatch`,
            { key },
          );
        }
        safePending[expectedKey] = {
          mutationId: rawPending.mutationId,
          record: verifiedPendingRecord,
          stagedAtIso: rawPending.stagedAtIso,
        };
      }
    }

    return {
      schemaVersion: EXTERNAL_MCP_CONFIG_STORE_SCHEMA_VERSION,
      servers: safeServers,
      ...(Object.keys(safePending).length > 0 ? { pendingActivations: safePending } : {}),
    };
  }

  async #writeDocumentAtomically(doc: PersistedStoreDocument, lockToken: string): Promise<void> {
    const dir = dirname(this.#filePath);
    const lockPath = `${this.#filePath}.lock`;
    await mkdir(dir, { recursive: true });

    const tmpPath = join(dir, `.${basename(this.#filePath)}.${process.pid}.${randomUUID()}.tmp`);
    const sortedServers: Record<string, PersistedExternalMcpServerRecord> = {};
    for (const key of Object.keys(doc.servers).sort((a, b) => a.localeCompare(b))) {
      const entry = doc.servers[key];
      if (entry !== undefined) {
        sortedServers[key] = entry;
      }
    }

    const sortedPending: Record<string, PendingExternalMcpActivation> = {};
    if (doc.pendingActivations !== undefined) {
      for (const key of Object.keys(doc.pendingActivations).sort((a, b) => a.localeCompare(b))) {
        const pendingEntry = doc.pendingActivations[key];
        if (pendingEntry !== undefined) {
          sortedPending[key] = pendingEntry;
        }
      }
    }

    const serialized = `${JSON.stringify(
      {
        schemaVersion: doc.schemaVersion,
        servers: sortedServers,
        ...(Object.keys(sortedPending).length > 0 ? { pendingActivations: sortedPending } : {}),
      },
      null,
      2,
    )}\n`;

    try {
      await writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        await chmod(tmpPath, 0o600);
      }
      let renameAttempt = 0;
      for (;;) {
        // Re-verify lockfile token ownership right before atomic publication so lost lock
        // ownership can never overwrite a concurrent writer's state.
        await this.#assertLockOwnership(lockPath, lockToken);
        try {
          await rename(tmpPath, this.#filePath);
          break;
        } catch (renameErr: unknown) {
          renameAttempt += 1;
          if (!isTransientWindowsFsError(renameErr) || renameAttempt >= 6) {
            throw renameErr;
          }
          await sleepMs(5 * renameAttempt);
        }
      }
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  #cloneRecord(record: PersistedExternalMcpServerRecord): PersistedExternalMcpServerRecord {
    if (record.transport === 'stdio') {
      return {
        ...record,
        ...(record.args !== undefined ? { args: [...record.args] } : {}),
        ...(record.env !== undefined ? { env: { ...record.env } } : {}),
        ...(record.redactedEnvKeys !== undefined
          ? { redactedEnvKeys: [...record.redactedEnvKeys] }
          : {}),
      };
    }
    return {
      ...record,
      ...(record.headers !== undefined ? { headers: { ...record.headers } } : {}),
      ...(record.redactedHeaderKeys !== undefined
        ? { redactedHeaderKeys: [...record.redactedHeaderKeys] }
        : {}),
    };
  }
}
