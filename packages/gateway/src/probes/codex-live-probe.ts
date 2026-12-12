import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, existsSync, type Stats } from 'node:fs';
import { lstat, mkdtemp, open, readdir, realpath, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { OpcError, nonNegativeMicroUsd, type MicroUsd } from '@opc/shared';
import type { FetchLike, ModelPricing } from '../model/http-model-gateway.js';
import { MAGPIE_CODEX_MODELS } from '../model/model-catalog.js';
import type { CapabilitySupport, CodingRuntimeLifecycleCapabilities } from '../ports/coding-runtime-port.js';
import { resolveSandboxContainerUserSpec } from '../sandbox/docker-sandbox.js';
import type {
  LiveCodexCapabilityEvidence,
  LiveCodexProbeEvidence,
  LiveCodexSubProbeLedger,
} from './types.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_CODEX_SANDBOX_IMAGE = 'opc-local/codex:0.172.0-linux-x64';
const DEFAULT_RELAY_IMAGE = 'python:3.11-alpine';
const DEFAULT_CODEX_PROBE_MODEL = 'codex/gpt-6.2-sol';
const CONTAINER_COMPAT_MODEL_ALIAS = 'opc-probe-codex-compat';
const IMAGE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
const MAX_PROXY_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_PROXY_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_SSE_LINE_BYTES = 256 * 1024;
const DEFAULT_ESTIMATED_OUTPUT_TOKENS = 4_096;
const MAX_ESTIMATED_OUTPUT_TOKENS = 8_192;
const CONSERVATIVE_FALLBACK_PRICING: ModelPricing = {
  inputMicroUsdPerMillion: 10_000_000n,
  outputMicroUsdPerMillion: 50_000_000n,
};

/**
 * Hard ceilings ratified by Founder Wave 3 `Q-04` Option A + narrow probe-only
 * `Q-07` Isolation Exception (`2026-12-10T14:26Z`).
 */
export const LIVE_CODEX_PROBE_HARD_LIMITS = {
  sessionBudgetMicroUsd: 5_000_000n, // $5.00 hard cap
  subProbeBudgetMicroUsd: 2_000_000n, // $2.00 hard cap (aligned with signed MVP-05)
  maxRequests: 20,
  providerInjectedInputTokensMagpie: 6_000,
  allowedMethodsAndPaths: [
    'POST /v1/responses',
    'POST /v1/chat/completions',
    'GET /v1/models',
  ] as const,
} as const;

const ALLOWED_HOST_ENV_UPPER: ReadonlySet<string> = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'PROGRAMDATA',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'DOCKER_CONTEXT',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
]);

function buildCleanDockerHostEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && ALLOWED_HOST_ENV_UPPER.has(key.toUpperCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

function sanitizeSecret(text: string, secret: string): string {
  if (secret.length === 0) {
    return text;
  }
  return text.split(secret).join('[REDACTED]');
}

function parseUsdToPositiveMicroUsd(raw: string | number | undefined, fieldName: string): MicroUsd {
  if (raw === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live Codex probe requires explicit positive budget cap "${fieldName}".`,
      { fieldName },
    );
  }
  const str = typeof raw === 'number' ? raw.toString() : raw.trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(str)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live Codex probe "${fieldName}" must be a positive decimal USD amount with at most 6 decimal places (received "${str}").`,
      { fieldName },
    );
  }
  const [wholePart, fracPart = ''] = str.split('.');
  const micro = BigInt(wholePart!) * 1_000_000n + BigInt(fracPart.padEnd(6, '0'));
  if (micro <= 0n) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live Codex probe "${fieldName}" must be strictly greater than 0 USD.`,
      { fieldName },
    );
  }
  return nonNegativeMicroUsd(micro);
}

function parseMaxRequests(raw: string | number | undefined): number {
  if (raw === undefined || (typeof raw === 'string' && raw.trim().length === 0)) {
    return LIVE_CODEX_PROBE_HARD_LIMITS.maxRequests;
  }
  const num = typeof raw === 'number' ? raw : Number(raw.trim());
  if (
    !Number.isInteger(num) ||
    num < 1 ||
    num > LIVE_CODEX_PROBE_HARD_LIMITS.maxRequests
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live Codex probe maxRequests must be an integer in [1, ${LIVE_CODEX_PROBE_HARD_LIMITS.maxRequests}] (received "${String(raw)}").`,
    );
  }
  return num;
}

function firstNonEmptyEnv(
  env: Readonly<Record<string, string | undefined>>,
  ...names: readonly string[]
): string {
  for (const name of names) {
    const val = env[name]?.trim();
    if (val && val.length > 0) {
      return val;
    }
  }
  return '';
}

function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
}

function resolveModelPricing(modelId: string): ModelPricing {
  const entry = MAGPIE_CODEX_MODELS.find((m) => m.modelId === modelId);
  return entry?.pricing ?? CONSERVATIVE_FALLBACK_PRICING;
}

function calculateMicroUsdCost(
  inputTokens: number,
  outputTokens: number,
  pricing: ModelPricing,
): MicroUsd {
  const raw =
    BigInt(Math.max(0, Math.trunc(inputTokens))) * pricing.inputMicroUsdPerMillion +
    BigInt(Math.max(0, Math.trunc(outputTokens))) * pricing.outputMicroUsdPerMillion;
  return nonNegativeMicroUsd(ceilDivBigInt(raw, 1_000_000n));
}

export interface CodexProbeDockerResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface HardenedCodexContainerRunRequest {
  readonly subProbeId: string;
  readonly image: string;
  readonly networkName: string;
  readonly containerName: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly workspaceDir: string;
  readonly sentinelToken: string;
  readonly hostProxyPort: number;
  readonly containerProxyBaseUrl: string;
  readonly codexArgs: readonly string[];
  readonly timeoutMs: number;
  readonly childCloseGraceMs?: number;
  readonly pollContainerState?: boolean;
  readonly cancelOnStdoutMatch?: RegExp;
  readonly cancelDelayMs?: number;
  readonly cancelSignal?: AbortSignal;
  readonly onCancelTriggered?: () => void;
}

export interface LiveCodexProbeOptions {
  readonly allowLiveCodex?: boolean;
  readonly apiKey?: string;
  readonly model?: string;
  readonly image?: string;
  readonly relayImage?: string;
  readonly sessionBudgetUsd?: string | number;
  readonly subProbeBudgetUsd?: string | number;
  readonly maxRequests?: number;
  readonly providerInjectedInputTokens?: number;
  readonly fetchFn?: FetchLike;
  readonly listenHost?: string;
  readonly cancelOnPaidRequestStart?: boolean;
  readonly dockerRunner?: (
    args: readonly string[],
    timeoutMs?: number,
  ) => Promise<CodexProbeDockerResult>;
  readonly containerRunner?: (
    params: HardenedCodexContainerRunRequest,
  ) => Promise<SpawnedCodexResult>;
  readonly readdirFn?: (dirPath: string) => Promise<readonly string[]>;
  readonly mkdtempFn?: (prefix: string) => Promise<string>;
  readonly lstatFn?: (
    targetPath: string,
  ) => Promise<Pick<Stats, 'isDirectory' | 'isSymbolicLink' | 'isFile'>>;
}

export type ResolvedLiveCodexProbeConfig =
  | { readonly enabled: false; readonly reason: string }
  | {
      readonly enabled: true;
      readonly baseUrl: string;
      readonly apiKey: string;
      readonly model: string;
      readonly image: string;
      readonly relayImage: string;
      readonly sessionBudgetMicroUsd: MicroUsd;
      readonly subProbeBudgetMicroUsd: MicroUsd;
      readonly maxRequests: number;
      readonly providerInjectedInputTokens: number;
    };

/**
 * Strict 4-gate opt-in resolver for the `BLK-E04` live Codex container probe.
 *
 * Strictly isolated from `OPC_PROBE_ALLOW_LIVE_MODEL=1`. Leaves live Codex probing
 * completely disabled (`$0`) unless `OPC_PROBE_ALLOW_LIVE_CODEX=1` is explicitly set.
 * When enabled, fails closed if `OPC_MODEL_BASE_URL` (refusing public OpenAI fallback),
 * API credentials, or explicit budget caps (`<= $5.00` session / `<= $2.00` sub-probe /
 * `maxRequests <= 20`) are missing or invalid.
 */
export function resolveLiveCodexProbeConfig(
  options: LiveCodexProbeOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedLiveCodexProbeConfig {
  if (options.allowLiveCodex === false) {
    return {
      enabled: false,
      reason: 'Disabled by caller option (allowLiveCodex: false).',
    };
  }

  const envFlag = env['OPC_PROBE_ALLOW_LIVE_CODEX']?.trim();
  if (envFlag !== '1') {
    return {
      enabled: false,
      reason:
        'Skipped: OPC_PROBE_ALLOW_LIVE_CODEX is not set to "1" (strictly isolated from OPC_PROBE_ALLOW_LIVE_MODEL; $0 default).',
    };
  }

  const rawBaseUrl = env['OPC_MODEL_BASE_URL']?.trim() ?? '';
  if (rawBaseUrl.length === 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live Codex probe requires an explicit OPC_MODEL_BASE_URL (e.g. http://127.0.0.1:3425/v1). Refusing silent fallback to https://api.openai.com/v1.',
      { requiredEnvVars: ['OPC_PROBE_ALLOW_LIVE_CODEX', 'OPC_MODEL_BASE_URL'] },
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawBaseUrl);
  } catch {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live Codex probe OPC_MODEL_BASE_URL is not a valid URL: "${rawBaseUrl}".`,
    );
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live Codex probe OPC_MODEL_BASE_URL must use http: or https: protocol (received "${parsedUrl.protocol}").`,
    );
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live Codex probe OPC_MODEL_BASE_URL must not embed URL userinfo credentials.',
    );
  }
  if (parsedUrl.search.length > 0 || parsedUrl.hash.length > 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live Codex probe OPC_MODEL_BASE_URL must not include query strings or hash fragments.',
    );
  }
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');

  const apiKey =
    options.apiKey?.trim() ||
    firstNonEmptyEnv(env, 'OPC_MODEL_API_KEY', 'OPC_OPENAI_API_KEY', 'OPENAI_API_KEY');
  if (apiKey.length === 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live Codex probe requires explicit host-side API credentials in OPC_MODEL_API_KEY / OPC_OPENAI_API_KEY / OPENAI_API_KEY.',
      { requiredEnvVars: ['OPC_MODEL_API_KEY'] },
    );
  }

  const envSessionBudgetMicroUsd = parseUsdToPositiveMicroUsd(
    env['OPC_CODEX_PROBE_SESSION_BUDGET_USD'],
    'OPC_CODEX_PROBE_SESSION_BUDGET_USD',
  );
  if (envSessionBudgetMicroUsd > LIVE_CODEX_PROBE_HARD_LIMITS.sessionBudgetMicroUsd) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live Codex probe session budget exceeds signed Q-04 hard cap of $5.00 (5000000 micro-USD).`,
    );
  }

  const envSubProbeBudgetMicroUsd = parseUsdToPositiveMicroUsd(
    env['OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD'],
    'OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD',
  );
  if (envSubProbeBudgetMicroUsd > LIVE_CODEX_PROBE_HARD_LIMITS.subProbeBudgetMicroUsd) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live Codex probe per-sub-probe budget exceeds signed MVP-05 / Q-04 hard cap of $2.00 (2000000 micro-USD).`,
    );
  }
  if (envSubProbeBudgetMicroUsd > envSessionBudgetMicroUsd) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live Codex probe per-sub-probe budget cannot exceed session budget.',
    );
  }

  let sessionBudgetMicroUsd = envSessionBudgetMicroUsd;
  if (options.sessionBudgetUsd !== undefined) {
    const optSessionBudget = parseUsdToPositiveMicroUsd(
      options.sessionBudgetUsd,
      'options.sessionBudgetUsd',
    );
    if (optSessionBudget > envSessionBudgetMicroUsd) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Programmatic sessionBudgetUsd may only tighten OPC_CODEX_PROBE_SESSION_BUDGET_USD (cannot exceed env cap).',
      );
    }
    sessionBudgetMicroUsd = optSessionBudget;
  }

  let subProbeBudgetMicroUsd = envSubProbeBudgetMicroUsd;
  if (options.subProbeBudgetUsd !== undefined) {
    const optSubProbeBudget = parseUsdToPositiveMicroUsd(
      options.subProbeBudgetUsd,
      'options.subProbeBudgetUsd',
    );
    if (optSubProbeBudget > envSubProbeBudgetMicroUsd) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Programmatic subProbeBudgetUsd may only tighten OPC_CODEX_PROBE_SUBPROBE_BUDGET_USD (cannot exceed env cap).',
      );
    }
    subProbeBudgetMicroUsd = optSubProbeBudget;
  }

  if (subProbeBudgetMicroUsd > sessionBudgetMicroUsd) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Live Codex probe per-sub-probe budget cannot exceed session budget.',
    );
  }

  const envMaxRequests = parseMaxRequests(env['OPC_CODEX_PROBE_MAX_REQUESTS']);
  let maxRequests = envMaxRequests;
  if (options.maxRequests !== undefined) {
    const optMaxRequests = parseMaxRequests(options.maxRequests);
    if (optMaxRequests > envMaxRequests) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Programmatic maxRequests may only tighten OPC_CODEX_PROBE_MAX_REQUESTS (cannot exceed env cap).',
      );
    }
    maxRequests = optMaxRequests;
  }

  const image =
    options.image?.trim() ||
    firstNonEmptyEnv(env, 'OPC_CODEX_SANDBOX_IMAGE') ||
    DEFAULT_CODEX_SANDBOX_IMAGE;
  if (!IMAGE_PATTERN.test(image) || image.startsWith('-')) {
    throw new OpcError('VALIDATION_ERROR', `Invalid Codex sandbox image name: "${image}".`);
  }
  if (image !== DEFAULT_CODEX_SANDBOX_IMAGE) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Live Codex probe image must be the approved "${DEFAULT_CODEX_SANDBOX_IMAGE}" image (received "${image}").`,
    );
  }

  const relayImage = options.relayImage?.trim() || DEFAULT_RELAY_IMAGE;
  if (!IMAGE_PATTERN.test(relayImage) || relayImage.startsWith('-')) {
    throw new OpcError('VALIDATION_ERROR', `Invalid relay image name: "${relayImage}".`);
  }

  const model =
    options.model?.trim() ||
    firstNonEmptyEnv(env, 'OPC_CODEX_PROBE_MODEL', 'OPC_MODEL_DEFAULT', 'OPC_OPENAI_MODEL') ||
    DEFAULT_CODEX_PROBE_MODEL;

  const providerInjectedInputTokens =
    options.providerInjectedInputTokens ??
    LIVE_CODEX_PROBE_HARD_LIMITS.providerInjectedInputTokensMagpie;
  if (
    !Number.isInteger(providerInjectedInputTokens) ||
    providerInjectedInputTokens < LIVE_CODEX_PROBE_HARD_LIMITS.providerInjectedInputTokensMagpie
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `providerInjectedInputTokens must be an integer >= ${LIVE_CODEX_PROBE_HARD_LIMITS.providerInjectedInputTokensMagpie}.`,
    );
  }

  return {
    enabled: true,
    baseUrl,
    apiKey,
    model,
    image,
    relayImage,
    sessionBudgetMicroUsd,
    subProbeBudgetMicroUsd,
    maxRequests,
    providerInjectedInputTokens,
  };
}

export interface ParsedUpstreamUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly reasoningOutputTokens?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNonNegInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function finitePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  return undefined;
}

function extractUsageFromObject(
  obj: unknown,
  endpointSuffix?: '/responses' | '/chat/completions',
): ParsedUpstreamUsage | undefined {
  if (!isRecord(obj)) {
    return undefined;
  }
  const candidates: unknown[] = [
    obj['usage'],
    isRecord(obj['response']) ? obj['response']['usage'] : undefined,
  ];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) {
      continue;
    }
    const inputTokens =
      endpointSuffix === '/responses'
        ? finiteNonNegInt(candidate['input_tokens'])
        : endpointSuffix === '/chat/completions'
          ? finiteNonNegInt(candidate['prompt_tokens'])
          : (finiteNonNegInt(candidate['input_tokens']) ??
            finiteNonNegInt(candidate['prompt_tokens']));
    const outputTokens =
      endpointSuffix === '/responses'
        ? finiteNonNegInt(candidate['output_tokens'])
        : endpointSuffix === '/chat/completions'
          ? finiteNonNegInt(candidate['completion_tokens'])
          : (finiteNonNegInt(candidate['output_tokens']) ??
            finiteNonNegInt(candidate['completion_tokens']));
    if (inputTokens !== undefined && outputTokens !== undefined) {
      const inputDetails = isRecord(candidate['input_tokens_details'])
        ? candidate['input_tokens_details']
        : undefined;
      const outputDetails = isRecord(candidate['output_tokens_details'])
        ? candidate['output_tokens_details']
        : undefined;
      const cachedInputTokens =
        finiteNonNegInt(candidate['cached_input_tokens']) ??
        finiteNonNegInt(inputDetails?.['cached_tokens']);
      const reasoningOutputTokens =
        finiteNonNegInt(candidate['reasoning_output_tokens']) ??
        finiteNonNegInt(outputDetails?.['reasoning_tokens']);
      return {
        inputTokens,
        outputTokens,
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
        ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
      };
    }
  }
  return undefined;
}

const RESPONSES_TERMINAL_EVENTS = new Set(['response.completed', 'response.incomplete']);
const RESPONSES_TERMINAL_JSON_STATUSES = new Set(['completed', 'incomplete']);
const ALLOWED_RESPONSES_TOOL_TYPES = new Set([
  'function',
  'local_shell',
  'shell',
  'exec_command',
  'custom',
  'apply_patch',
]);
const MAX_REQUEST_SHAPE_VALIDATION_DEPTH = 8;
const FORBIDDEN_EXTERNAL_REF_KEYS = new Set([
  'file_id',
  'file_url',
  'image_url',
  'audio_url',
  'input_audio',
  'video_url',
  'item_reference',
  'reference',
  'container_id',
  'vector_store_ids',
]);
const ALLOWED_RESPONSES_INPUT_ITEM_TYPES = new Set([
  'message',
  'function_call',
  'function_call_output',
  'local_shell_call',
  'local_shell_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
  'reasoning',
]);
const ALLOWED_RESPONSES_CONTENT_PART_TYPES = new Set([
  'input_text',
  'output_text',
  'text',
  'summary_text',
]);
const FORBIDDEN_HOSTED_TOOL_KEYS = new Set([
  'container',
  'container_id',
  'server_url',
  'server_label',
  'server_description',
  'connector_id',
  'authorization',
  'mcp_server',
  'headers',
  'allowed_tools',
  'require_approval',
  'file_id',
  'file_ids',
  'file_url',
  'vector_store_ids',
  'memory_limit',
  'network_policy',
  'domain_secrets',
  'allowed_domains',
]);
const ALLOWED_LOCAL_ENVIRONMENT_KEYS = new Set(['type', 'skills']);

type ShapeCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function validateLocalEnvironmentShape(envVal: unknown): ShapeCheckResult {
  if (envVal === undefined) {
    return { ok: true };
  }
  if (!isRecord(envVal)) {
    return {
      ok: false,
      reason: 'Tool "environment" must be an explicit local execution object ({ type: "local" }).',
    };
  }
  if (envVal['type'] !== 'local') {
    return {
      ok: false,
      reason: `Disallowed tool environment type "${String(envVal['type'])}" (only local execution "local" is allowed).`,
    };
  }
  for (const key of Object.keys(envVal)) {
    if (!ALLOWED_LOCAL_ENVIRONMENT_KEYS.has(key)) {
      return {
        ok: false,
        reason: `Disallowed hosted or unsupported field "${key}" in tool "environment".`,
      };
    }
  }
  if (hasOwn(envVal, 'skills') && envVal['skills'] !== undefined) {
    if (!Array.isArray(envVal['skills'])) {
      return {
        ok: false,
        reason: 'Tool "environment.skills" must be an array of local skill definitions.',
      };
    }
    for (const skill of envVal['skills']) {
      if (!isRecord(skill)) {
        return {
          ok: false,
          reason: 'Each entry in tool "environment.skills" must be a JSON object.',
        };
      }
      const refScan = scanForForbiddenExternalRefs(skill, 1);
      if (!refScan.ok) {
        return refScan;
      }
      for (const skillKey of Object.keys(skill)) {
        if (FORBIDDEN_HOSTED_TOOL_KEYS.has(skillKey) || skillKey === 'url') {
          return {
            ok: false,
            reason: `Forbidden hosted/remote field "${skillKey}" in tool "environment.skills".`,
          };
        }
      }
    }
  }
  return { ok: true };
}

function validateToolEntryCommon(tool: Record<string, unknown>): ShapeCheckResult {
  for (const key of Object.keys(tool)) {
    if (FORBIDDEN_HOSTED_TOOL_KEYS.has(key)) {
      return {
        ok: false,
        reason: `Disallowed hosted container or remote-server tool field "${key}".`,
      };
    }
  }
  if (hasOwn(tool, 'function') && tool['function'] !== undefined) {
    if (!isRecord(tool['function'])) {
      return {
        ok: false,
        reason: 'Tool "function" definition must be a JSON object.',
      };
    }
    for (const fnKey of Object.keys(tool['function'])) {
      if (FORBIDDEN_HOSTED_TOOL_KEYS.has(fnKey)) {
        return {
          ok: false,
          reason: `Disallowed hosted container or remote-server field "${fnKey}" in tool "function".`,
        };
      }
    }
  }
  if (hasOwn(tool, 'environment')) {
    const envCheck = validateLocalEnvironmentShape(tool['environment']);
    if (!envCheck.ok) {
      return envCheck;
    }
  }
  return { ok: true };
}

function validateResponsesTools(toolsVal: unknown): ShapeCheckResult {
  if (toolsVal === undefined) {
    return { ok: true };
  }
  if (!Array.isArray(toolsVal)) {
    return {
      ok: false,
      reason: 'Field "tools" on /v1/responses must be an array of allowed local tools.',
    };
  }
  for (const tool of toolsVal) {
    if (!isRecord(tool)) {
      return {
        ok: false,
        reason: 'Each entry in "tools" on /v1/responses must be a JSON object.',
      };
    }
    const rawToolType = tool['type'];
    if (typeof rawToolType !== 'string') {
      return {
        ok: false,
        reason: 'Tool entry "type" must be a string.',
      };
    }
    if (!ALLOWED_RESPONSES_TOOL_TYPES.has(rawToolType)) {
      return {
        ok: false,
        reason: `Disallowed /v1/responses tool type "${rawToolType}" (server-side billed/context tools are forbidden).`,
      };
    }
    const commonCheck = validateToolEntryCommon(tool);
    if (!commonCheck.ok) {
      return commonCheck;
    }
    if (rawToolType !== 'function') {
      const refScan = scanForForbiddenExternalRefs(tool, 1);
      if (!refScan.ok) {
        return refScan;
      }
    }
  }
  return { ok: true };
}

function validateChatTools(toolsVal: unknown): ShapeCheckResult {
  if (toolsVal === undefined) {
    return { ok: true };
  }
  if (!Array.isArray(toolsVal)) {
    return {
      ok: false,
      reason: 'Field "tools" on /v1/chat/completions must be an array of function tools.',
    };
  }
  for (const tool of toolsVal) {
    if (!isRecord(tool)) {
      return {
        ok: false,
        reason: 'Each entry in "tools" on /v1/chat/completions must be a JSON object.',
      };
    }
    const rawToolType = tool['type'];
    if (typeof rawToolType !== 'string') {
      return {
        ok: false,
        reason: 'Tool entry "type" must be a string.',
      };
    }
    if (rawToolType !== 'function') {
      return {
        ok: false,
        reason: `Disallowed /v1/chat/completions tool type "${rawToolType}" (only "function" is allowed).`,
      };
    }
    const commonCheck = validateToolEntryCommon(tool);
    if (!commonCheck.ok) {
      return commonCheck;
    }
  }
  return { ok: true };
}

function scanForForbiddenExternalRefs(value: unknown, depth: number): ShapeCheckResult {
  if (depth > MAX_REQUEST_SHAPE_VALIDATION_DEPTH) {
    return {
      ok: false,
      reason: 'Request payload nesting exceeds maximum supported validation depth.',
    };
  }
  if (Array.isArray(value)) {
    for (const element of value) {
      const check = scanForForbiddenExternalRefs(element, depth + 1);
      if (!check.ok) {
        return check;
      }
    }
    return { ok: true };
  }
  if (isRecord(value)) {
    for (const [key, nested] of Object.entries(value)) {
      if (FORBIDDEN_EXTERNAL_REF_KEYS.has(key)) {
        return {
          ok: false,
          reason: `Forbidden external reference field "${key}" in request payload.`,
        };
      }
      const check = scanForForbiddenExternalRefs(nested, depth + 1);
      if (!check.ok) {
        return check;
      }
    }
  }
  return { ok: true };
}

function validateResponsesContentParts(
  value: unknown,
  fieldName: 'content' | 'output',
): ShapeCheckResult {
  if (typeof value === 'string') {
    return { ok: true };
  }
  if (!Array.isArray(value)) {
    return {
      ok: false,
      reason: `Field "${fieldName}" on /v1/responses input items must be a string or an array of inline text parts.`,
    };
  }
  for (const part of value) {
    if (!isRecord(part)) {
      return {
        ok: false,
        reason: `Each part in /v1/responses "${fieldName}" must be a JSON object.`,
      };
    }
    if (hasOwn(part, 'type') && part['type'] !== undefined) {
      const partType = part['type'];
      if (typeof partType !== 'string') {
        return { ok: false, reason: 'Content part "type" must be a string.' };
      }
      if (!ALLOWED_RESPONSES_CONTENT_PART_TYPES.has(partType)) {
        return {
          ok: false,
          reason: `Disallowed /v1/responses content part type "${partType}" (only inline text parts are allowed).`,
        };
      }
    }
    if (hasOwn(part, 'text') && part['text'] !== undefined && typeof part['text'] !== 'string') {
      return { ok: false, reason: 'Content part "text" must be a string.' };
    }
  }
  return { ok: true };
}

function validateResponsesInput(inputVal: unknown): ShapeCheckResult {
  if (inputVal === undefined || typeof inputVal === 'string') {
    return { ok: true };
  }
  if (!Array.isArray(inputVal)) {
    return {
      ok: false,
      reason: 'Field "input" on /v1/responses must be a string or an array of inline items.',
    };
  }
  for (const item of inputVal) {
    if (!isRecord(item)) {
      return {
        ok: false,
        reason: 'Each item in /v1/responses "input" must be a JSON object.',
      };
    }
    const refScan = scanForForbiddenExternalRefs(item, 1);
    if (!refScan.ok) {
      return refScan;
    }
    if (hasOwn(item, 'type') && item['type'] !== undefined) {
      const itemType = item['type'];
      if (typeof itemType !== 'string') {
        return { ok: false, reason: 'Input item "type" must be a string.' };
      }
      if (!ALLOWED_RESPONSES_INPUT_ITEM_TYPES.has(itemType)) {
        return {
          ok: false,
          reason: `Disallowed /v1/responses input item type "${itemType}" (external references and server-side items are forbidden).`,
        };
      }
    }
    if (hasOwn(item, 'content') && item['content'] !== undefined) {
      const contentCheck = validateResponsesContentParts(item['content'], 'content');
      if (!contentCheck.ok) {
        return contentCheck;
      }
    }
    if (hasOwn(item, 'output') && item['output'] !== undefined) {
      const outputCheck = validateResponsesContentParts(item['output'], 'output');
      if (!outputCheck.ok) {
        return outputCheck;
      }
    }
  }
  return { ok: true };
}

function validateChatMessages(messagesVal: unknown): ShapeCheckResult {
  if (messagesVal === undefined) {
    return { ok: true };
  }
  if (!Array.isArray(messagesVal)) {
    return {
      ok: false,
      reason: 'Field "messages" on /v1/chat/completions must be an array of message objects.',
    };
  }
  for (const msg of messagesVal) {
    if (!isRecord(msg)) {
      return {
        ok: false,
        reason: 'Each entry in /v1/chat/completions "messages" must be a JSON object.',
      };
    }
    const refScan = scanForForbiddenExternalRefs(msg, 1);
    if (!refScan.ok) {
      return refScan;
    }
    if (hasOwn(msg, 'content') && msg['content'] !== undefined && msg['content'] !== null) {
      const content = msg['content'];
      if (typeof content === 'string') {
        continue;
      }
      if (!Array.isArray(content)) {
        return {
          ok: false,
          reason:
            'Message "content" on /v1/chat/completions must be a string, null, or an array of text parts.',
        };
      }
      for (const part of content) {
        if (!isRecord(part)) {
          return {
            ok: false,
            reason: 'Each part in /v1/chat/completions message "content" must be a JSON object.',
          };
        }
        const partType = part['type'];
        if (typeof partType !== 'string') {
          return { ok: false, reason: 'Message content part "type" must be a string.' };
        }
        if (partType !== 'text') {
          return {
            ok: false,
            reason: `Disallowed /v1/chat/completions content part type "${partType}" (only "text" is allowed).`,
          };
        }
        if (typeof part['text'] !== 'string') {
          return { ok: false, reason: 'Message content part "text" must be a string.' };
        }
      }
    }
  }
  return { ok: true };
}

export interface ParseUpstreamUsageOptions {
  readonly allowUnterminatedTail?: boolean;
  readonly streamCompleted?: boolean;
  readonly allowSseFallback?: boolean;
}

function hasChatTerminalFinishReason(obj: Record<string, unknown>): boolean {
  const choices = obj['choices'];
  if (!Array.isArray(choices)) {
    return false;
  }
  return choices.some(
    (choice) =>
      isRecord(choice) &&
      typeof choice['finish_reason'] === 'string' &&
      choice['finish_reason'].trim().length > 0,
  );
}

function hasActiveChatChoices(obj: Record<string, unknown>): boolean {
  const choices = obj['choices'];
  if (!Array.isArray(choices) || choices.length === 0) {
    return false;
  }
  return choices.some((choice) => {
    if (!isRecord(choice)) {
      return false;
    }
    if (choice['finish_reason'] === null) {
      return true;
    }
    const delta = choice['delta'];
    return isRecord(delta) && Object.keys(delta).length > 0;
  });
}

/**
 * Bounded incremental SSE usage tracker that inspects frames line-by-line
 * without retaining prior SSE frames in memory. Enforces blank-line (`\n\n` /
 * `\r\n\r\n`) SSE event boundaries, single-line size bounds, and endpoint-specific
 * terminal usage integrity.
 */
export class IncrementalSseUsageTracker {
  readonly #endpointSuffix: '/responses' | '/chat/completions' | undefined;
  readonly #maxLineBytes: number;
  readonly #decoder = new TextDecoder('utf-8', { fatal: false });
  #lineBuffer = '';
  #currentEventName: string | undefined;
  #dataLines: string[] = [];
  #dataFrameBytes = 0;
  #exceededLineLimit = false;
  #latestResponsesUsage: ParsedUpstreamUsage | undefined;
  #authoritativeChatUsage: ParsedUpstreamUsage | undefined;
  #sawChatDone = false;
  #sawChatTerminalFinishReason = false;
  #sawResponsesFormat: boolean;

  constructor(
    endpointSuffix?: '/responses' | '/chat/completions',
    maxLineBytes = DEFAULT_MAX_SSE_LINE_BYTES,
  ) {
    if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `maxLineBytes must be a positive integer (received ${String(maxLineBytes)}).`,
      );
    }
    this.#endpointSuffix = endpointSuffix;
    this.#maxLineBytes = maxLineBytes;
    this.#sawResponsesFormat = endpointSuffix === '/responses';
  }

  get exceededLineLimit(): boolean {
    return this.#exceededLineLimit;
  }

  #flushSseFrame(eventName: string | undefined, payloadText: string): void {
    const payload = payloadText.trim();
    if (payload.length === 0) {
      return;
    }
    if (payload === '[DONE]') {
      this.#sawChatDone = true;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload) as unknown;
    } catch {
      return;
    }
    if (!isRecord(parsed)) {
      return;
    }

    const frameType = typeof parsed['type'] === 'string' ? parsed['type'] : undefined;
    const isResponsesEvent =
      this.#endpointSuffix === '/responses' ||
      (this.#endpointSuffix === undefined &&
        ((eventName !== undefined && eventName.startsWith('response.')) ||
          (frameType !== undefined && frameType.startsWith('response.'))));

    if (isResponsesEvent) {
      this.#sawResponsesFormat = true;
      const isTerminalResponsesEvent =
        (eventName !== undefined && RESPONSES_TERMINAL_EVENTS.has(eventName)) ||
        (frameType !== undefined && RESPONSES_TERMINAL_EVENTS.has(frameType));
      if (!isTerminalResponsesEvent) {
        return;
      }
      const responseStatus =
        typeof parsed['status'] === 'string'
          ? parsed['status']
          : isRecord(parsed['response']) && typeof parsed['response']['status'] === 'string'
            ? parsed['response']['status']
            : undefined;
      if (
        responseStatus !== undefined &&
        !RESPONSES_TERMINAL_JSON_STATUSES.has(responseStatus)
      ) {
        return;
      }
      const found = extractUsageFromObject(parsed, '/responses');
      if (found !== undefined) {
        this.#latestResponsesUsage = found;
      }
      return;
    }

    const hasTerminalFinish = hasChatTerminalFinishReason(parsed);
    if (hasActiveChatChoices(parsed)) {
      this.#authoritativeChatUsage = undefined;
      if (!hasTerminalFinish) {
        this.#sawChatTerminalFinishReason = false;
      }
    }
    if (hasTerminalFinish) {
      this.#sawChatTerminalFinishReason = true;
    }
    const chatFound = extractUsageFromObject(parsed, '/chat/completions');
    if (chatFound !== undefined && this.#sawChatTerminalFinishReason) {
      this.#authoritativeChatUsage = chatFound;
    }
  }

  #processLine(line: string): boolean {
    if (line.length === 0) {
      if (this.#dataLines.length > 0) {
        this.#flushSseFrame(this.#currentEventName, this.#dataLines.join('\n'));
      }
      this.#currentEventName = undefined;
      this.#dataLines = [];
      this.#dataFrameBytes = 0;
      return true;
    }
    if (line.startsWith(':')) {
      return true;
    }
    if (line.startsWith('event:')) {
      this.#currentEventName = line.slice(6).trim();
      return true;
    }
    if (line.startsWith('data:')) {
      const chunkPayload = line.slice(5).trim();
      this.#dataFrameBytes += Buffer.byteLength(chunkPayload, 'utf8');
      if (this.#dataFrameBytes > this.#maxLineBytes) {
        this.#exceededLineLimit = true;
        this.#lineBuffer = '';
        this.#dataLines = [];
        this.#dataFrameBytes = 0;
        return false;
      }
      this.#dataLines.push(chunkPayload);
    }
    return true;
  }

  push(chunk: Uint8Array | string): boolean {
    if (this.#exceededLineLimit) {
      return false;
    }
    const decoded =
      typeof chunk === 'string' ? chunk : this.#decoder.decode(chunk, { stream: true });
    if (decoded.length === 0) {
      return true;
    }
    this.#lineBuffer += decoded;

    let searchStart = 0;
    while (true) {
      const nlIdx = this.#lineBuffer.indexOf('\n', searchStart);
      if (nlIdx === -1) {
        break;
      }
      const rawLine = this.#lineBuffer.slice(searchStart, nlIdx);
      searchStart = nlIdx + 1;
      const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (Buffer.byteLength(cleanLine, 'utf8') > this.#maxLineBytes) {
        this.#exceededLineLimit = true;
        this.#lineBuffer = '';
        this.#dataLines = [];
        this.#dataFrameBytes = 0;
        return false;
      }
      if (!this.#processLine(cleanLine)) {
        return false;
      }
    }

    this.#lineBuffer = this.#lineBuffer.slice(searchStart);
    if (Buffer.byteLength(this.#lineBuffer, 'utf8') > this.#maxLineBytes) {
      this.#exceededLineLimit = true;
      this.#lineBuffer = '';
      this.#dataLines = [];
      this.#dataFrameBytes = 0;
      return false;
    }
    return true;
  }

  getSettledUsage(options?: ParseUpstreamUsageOptions): ParsedUpstreamUsage | undefined {
    if (this.#exceededLineLimit) {
      return undefined;
    }
    const streamCompleted = options?.streamCompleted ?? true;
    if (this.#endpointSuffix === '/responses') {
      return this.#latestResponsesUsage;
    }
    const chatTerminalSatisfied = streamCompleted
      ? (this.#sawChatDone || this.#sawChatTerminalFinishReason)
      : this.#sawChatDone;
    if (this.#endpointSuffix === '/chat/completions') {
      return chatTerminalSatisfied ? this.#authoritativeChatUsage : undefined;
    }
    if (this.#sawResponsesFormat && this.#latestResponsesUsage !== undefined) {
      return this.#latestResponsesUsage;
    }
    return chatTerminalSatisfied ? this.#authoritativeChatUsage : undefined;
  }

  finalize(options?: ParseUpstreamUsageOptions): ParsedUpstreamUsage | undefined {
    if (this.#exceededLineLimit) {
      return undefined;
    }
    const streamCompleted = options?.streamCompleted ?? true;
    const allowUnterminatedTail = options?.allowUnterminatedTail ?? false;

    const tail = this.#decoder.decode();
    if (tail.length > 0) {
      this.#lineBuffer += tail;
    }

    if (allowUnterminatedTail && streamCompleted) {
      if (this.#lineBuffer.length > 0) {
        const cleanTail = this.#lineBuffer.endsWith('\r')
          ? this.#lineBuffer.slice(0, -1)
          : this.#lineBuffer;
        if (Buffer.byteLength(cleanTail, 'utf8') > this.#maxLineBytes) {
          this.#exceededLineLimit = true;
          this.#lineBuffer = '';
          this.#dataLines = [];
          this.#dataFrameBytes = 0;
          return undefined;
        }
        if (!this.#processLine(cleanTail)) {
          return undefined;
        }
      }
      if (this.#dataLines.length > 0) {
        this.#flushSseFrame(this.#currentEventName, this.#dataLines.join('\n'));
      }
    }

    this.#lineBuffer = '';
    this.#dataLines = [];
    this.#dataFrameBytes = 0;
    this.#currentEventName = undefined;

    return this.getSettledUsage(options);
  }
}

function parseMediaType(rawContentType: string | null | undefined): string {
  if (typeof rawContentType !== 'string') {
    return '';
  }
  return rawContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function isSseMediaType(rawContentType: string | null | undefined): boolean {
  return parseMediaType(rawContentType) === 'text/event-stream';
}

/**
 * Extracts authoritative token usage from either SSE streams (`text/event-stream`)
 * or JSON payloads for both OpenAI Responses API and Chat Completions API.
 * Enforces endpoint-specific terminal event/status verification, exact `text/event-stream`
 * media-type gating (no SSE sniffing on non-SSE content types), and SSE blank-line framing.
 */
export function parseUpstreamUsageFromBody(
  bodyText: string,
  contentType: string | null | undefined,
  endpointSuffix?: '/responses' | '/chat/completions',
  options?: ParseUpstreamUsageOptions,
): ParsedUpstreamUsage | undefined {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const useSse = options?.allowSseFallback !== false && isSseMediaType(contentType);

  if (useSse) {
    const tracker = new IncrementalSseUsageTracker(endpointSuffix, DEFAULT_MAX_SSE_LINE_BYTES);
    if (!tracker.push(bodyText)) {
      return undefined;
    }
    return tracker.finalize(options);
  }

  if (options?.streamCompleted === false) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isRecord(parsed)) {
      return undefined;
    }
    const status =
      typeof parsed['status'] === 'string'
        ? parsed['status']
        : isRecord(parsed['response']) && typeof parsed['response']['status'] === 'string'
          ? parsed['response']['status']
          : undefined;
    if (
      endpointSuffix === '/responses' ||
      (endpointSuffix === undefined && status !== undefined)
    ) {
      if (status === undefined || !RESPONSES_TERMINAL_JSON_STATUSES.has(status)) {
        return undefined;
      }
    }
    const isChatJson =
      endpointSuffix === '/chat/completions' ||
      (endpointSuffix === undefined &&
        status === undefined &&
        (hasOwn(parsed, 'choices') ||
          (isRecord(parsed['usage']) &&
            (hasOwn(parsed['usage'], 'prompt_tokens') ||
              hasOwn(parsed['usage'], 'completion_tokens')))));
    if (isChatJson) {
      const choices = parsed['choices'];
      if (
        !Array.isArray(choices) ||
        choices.length !== 1 ||
        !isRecord(choices[0]) ||
        typeof choices[0]['finish_reason'] !== 'string' ||
        choices[0]['finish_reason'].trim().length === 0
      ) {
        return undefined;
      }
    }
    return extractUsageFromObject(parsed, endpointSuffix);
  } catch {
    return undefined;
  }
}

/**
 * Streaming UTF-8 secret redactor that buffers at most `Math.max(secret.length - 1, 0)`
 * trailing prefix-matching characters across chunk boundaries while emitting SSE `\n\n`
 * framing immediately.
 */
export class StreamingSecretRedactor {
  readonly #secret: string;
  readonly #decoder = new TextDecoder('utf-8', { fatal: false });
  #buffer = '';

  constructor(secret: string) {
    this.#secret = secret;
  }

  push(chunk: Uint8Array): string {
    const decoded = this.#decoder.decode(chunk, { stream: true });
    if (this.#secret.length === 0) {
      return decoded;
    }
    this.#buffer += decoded;
    this.#buffer = this.#buffer.split(this.#secret).join('[REDACTED]');
    const maxCheck = Math.min(this.#buffer.length, Math.max(this.#secret.length - 1, 0));
    let keep = 0;
    for (let k = maxCheck; k >= 1; k -= 1) {
      if (this.#buffer.endsWith(this.#secret.slice(0, k))) {
        keep = k;
        break;
      }
    }
    const emitLen = this.#buffer.length - keep;
    const emitted = this.#buffer.slice(0, emitLen);
    this.#buffer = this.#buffer.slice(emitLen);
    return emitted;
  }

  flush(): string {
    const tail = this.#decoder.decode();
    const combined = this.#buffer + tail;
    this.#buffer = '';
    if (this.#secret.length === 0) {
      return combined;
    }
    return combined.split(this.#secret).join('[REDACTED]');
  }
}

export interface CodexProbeMeteredProxyOptions {
  readonly upstreamBaseUrl: string;
  readonly realApiKey: string;
  readonly defaultModel: string;
  readonly upstreamModelOverride?: string;
  readonly sessionBudgetMicroUsd: MicroUsd;
  readonly subProbeBudgetMicroUsd: MicroUsd;
  readonly maxRequests: number;
  readonly maxResponseBytes?: number;
  readonly providerInjectedInputTokens?: number;
  readonly listenHost?: string;
  readonly fetchFn?: FetchLike;
  readonly onPaidRequestStart?: () => void;
}

interface MutableSubProbeLedger {
  subProbeId: string;
  requestCount: number;
  paidRequestCount: number;
  settledPaidRequestCount: number;
  inputTokens: number;
  outputTokens: number;
  settledMicroUsd: bigint;
  activeReservedMicroUsd: bigint;
  worstCaseHeldMicroUsd: bigint;
  observedOverrunMicroUsd: bigint;
  billingUnresolved: boolean;
  abortedRequests: number;
  paidReceiptConfirmedAborts: number;
  cancelTriggeredPaidReceiptAborts: number;
  rejectedRequests: number;
}

export interface ProxyTelemetrySnapshot {
  readonly totalRequests: number;
  readonly paidRequests: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly settledMicroUsd: string;
  readonly worstCaseHeldMicroUsd: string;
  readonly observedOverrunMicroUsd: string;
  readonly activeReservedMicroUsd: string;
  readonly billingUnresolved: boolean;
  readonly billingUnresolvedReason?: string;
  readonly abortedRequests: number;
  readonly paidReceiptConfirmedAborts: number;
  readonly cancelTriggeredPaidReceiptAborts: number;
  readonly transportAbortedRequests: number;
  readonly disallowedPathRejections: number;
  readonly unauthorizedRejections: number;
  readonly subProbes: readonly LiveCodexSubProbeLedger[];
}

function classifyDownstreamHeaders(rawContentType: string | null): {
  readonly kind: 'sse' | 'json' | 'other';
  readonly headers: Record<string, string>;
} {
  const mediaType = parseMediaType(rawContentType);
  if (mediaType === 'text/event-stream') {
    return {
      kind: 'sse',
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      },
    };
  }
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) {
    return {
      kind: 'json',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    };
  }
  return {
    kind: 'other',
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
    },
  };
}

function waitForResponseDrain(res: ServerResponse, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    if (!res.destroyed) {
      res.destroy();
    }
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('response-drain-aborted'),
    );
  }
  if (res.writableEnded || res.destroyed || !res.writableNeedDrain) {
    return Promise.resolve();
  }
  return new Promise<void>((resolveDrain, rejectDrain) => {
    const cleanup = (): void => {
      res.off('drain', onDone);
      res.off('close', onDone);
      res.off('error', onDone);
      signal?.removeEventListener('abort', onAbort);
    };
    const onDone = (): void => {
      cleanup();
      resolveDrain();
    };
    const onAbort = (): void => {
      cleanup();
      if (!res.destroyed) {
        res.destroy();
      }
      rejectDrain(
        signal?.reason instanceof Error ? signal.reason : new Error('response-drain-aborted'),
      );
    };
    res.once('drain', onDone);
    res.once('close', onDone);
    res.once('error', onDone);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function validateAllowedProxyTarget(
  method: string | undefined,
  rawUrl: string | undefined,
): { readonly ok: true; readonly suffix: string; readonly isPaid: boolean } | { readonly ok: false; readonly reason: string } {
  const normalizedMethod = (method ?? '').toUpperCase();
  if (!rawUrl || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
    return { ok: false, reason: 'Absolute or malformed proxy target rejected.' };
  }
  if (rawUrl.includes('?') || rawUrl.includes('#') || rawUrl.includes('\\')) {
    return { ok: false, reason: 'Query strings, fragments, and backslashes are forbidden on probe proxy.' };
  }
  const lower = rawUrl.toLowerCase();
  if (lower.includes('..') || lower.includes('%2e') || lower.includes('%2f') || lower.includes('%5c')) {
    return { ok: false, reason: 'Path traversal encoding is forbidden on probe proxy.' };
  }

  if (normalizedMethod === 'POST' && rawUrl === '/v1/responses') {
    return { ok: true, suffix: '/responses', isPaid: true };
  }
  if (normalizedMethod === 'POST' && rawUrl === '/v1/chat/completions') {
    return { ok: true, suffix: '/chat/completions', isPaid: true };
  }
  if (normalizedMethod === 'GET' && rawUrl === '/v1/models') {
    return { ok: true, suffix: '/models', isPaid: false };
  }
  return {
    ok: false,
    reason: `Disallowed method/path "${normalizedMethod} ${rawUrl}" (allowed: POST /v1/responses, POST /v1/chat/completions, GET /v1/models).`,
  };
}

/**
 * Trusted host-side metered single-endpoint proxy for the authorized `BLK-E04`
 * live Codex probe. Keeps real API credentials strictly host-side, verifies a
 * per-session random sentinel bearer token, restricts paths to `/v1/responses`,
 * `/v1/chat/completions`, and `/v1/models`, enforces worst-case pre-dispatch
 * `MicroUsd` reservations, settles actual upstream usage, and locks fail-closed
 * on `billingUnresolved` without releasing reserved spend prematurely.
 */
export class CodexProbeMeteredProxy {
  readonly #upstreamBaseUrl: string;
  readonly #realApiKey: string;
  readonly #defaultModel: string;
  readonly #upstreamModelOverride: string | undefined;
  readonly #sessionBudgetMicroUsd: bigint;
  readonly #subProbeBudgetMicroUsd: bigint;
  readonly #maxRequests: number;
  readonly #maxResponseBytes: number;
  readonly #providerInjectedInputTokens: number;
  readonly #listenHost: string;
  readonly #fetchFn: FetchLike;
  #onPaidRequestStart: (() => void) | undefined;
  readonly #sentinelToken: string;
  readonly #sentinelAuthBuf: Buffer;

  #server: Server | undefined;
  #port = 0;
  #closing = false;
  #activeSubProbeId = 'default';
  readonly #subProbes = new Map<string, MutableSubProbeLedger>();
  readonly #inFlightControllers = new Set<AbortController>();
  readonly #paidReceiptConfirmedControllers = new Set<AbortController>();
  readonly #cancelTriggeredControllers = new Set<AbortController>();
  readonly #idleWaiters = new Set<() => void>();
  #activeHandlerCount = 0;

  #totalRequests = 0;
  #paidRequests = 0;
  #totalInputTokens = 0;
  #totalOutputTokens = 0;
  #settledMicroUsd = 0n;
  #activeReservedMicroUsd = 0n;
  #worstCaseHeldMicroUsd = 0n;
  #observedOverrunMicroUsd = 0n;
  #billingUnresolved = false;
  #billingUnresolvedReason: string | undefined;
  #abortedRequests = 0;
  #paidReceiptConfirmedAborts = 0;
  #cancelTriggeredPaidReceiptAborts = 0;
  #transportAbortedCount = 0;
  #disallowedPathRejections = 0;
  #unauthorizedRejections = 0;

  constructor(options: CodexProbeMeteredProxyOptions) {
    this.#upstreamBaseUrl = options.upstreamBaseUrl.replace(/\/+$/, '');
    this.#realApiKey = options.realApiKey;
    this.#defaultModel = options.defaultModel;
    this.#upstreamModelOverride = options.upstreamModelOverride?.trim() || undefined;
    this.#sessionBudgetMicroUsd = options.sessionBudgetMicroUsd;
    this.#subProbeBudgetMicroUsd = options.subProbeBudgetMicroUsd;
    this.#maxRequests = options.maxRequests;
    const maxResponseBytes = options.maxResponseBytes ?? MAX_PROXY_RESPONSE_BYTES;
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `maxResponseBytes must be a positive integer (received ${String(options.maxResponseBytes)}).`,
      );
    }
    this.#maxResponseBytes = maxResponseBytes;
    const injectedTokens =
      options.providerInjectedInputTokens ??
      LIVE_CODEX_PROBE_HARD_LIMITS.providerInjectedInputTokensMagpie;
    if (
      !Number.isInteger(injectedTokens) ||
      injectedTokens < LIVE_CODEX_PROBE_HARD_LIMITS.providerInjectedInputTokensMagpie
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `providerInjectedInputTokens must be an integer >= ${LIVE_CODEX_PROBE_HARD_LIMITS.providerInjectedInputTokensMagpie}.`,
      );
    }
    this.#providerInjectedInputTokens = injectedTokens;
    this.#listenHost = options.listenHost ?? '0.0.0.0';
    this.#fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.#onPaidRequestStart = options.onPaidRequestStart;
    this.#sentinelToken = `opc-probe-sentinel-${randomBytes(24).toString('hex')}`;
    this.#sentinelAuthBuf = Buffer.from(`Bearer ${this.#sentinelToken}`, 'utf8');
  }

  setOnPaidRequestStart(callback: (() => void) | undefined): void {
    this.#onPaidRequestStart = callback;
  }

  get sentinelToken(): string {
    return this.#sentinelToken;
  }

  get port(): number {
    return this.#port;
  }

  get inFlightCount(): number {
    return this.#inFlightControllers.size;
  }

  async waitForInFlightIdle(timeoutMs = 5_000): Promise<boolean> {
    if (this.#activeHandlerCount === 0) {
      return true;
    }
    const clampedMs = Math.max(0, timeoutMs);
    return await new Promise<boolean>((resolveIdle) => {
      const onIdle = (): void => {
        clearTimeout(timer);
        this.#idleWaiters.delete(onIdle);
        resolveIdle(true);
      };
      const timer = setTimeout(() => {
        this.#idleWaiters.delete(onIdle);
        resolveIdle(this.#activeHandlerCount === 0);
      }, clampedMs);
      this.#idleWaiters.add(onIdle);
    });
  }

  setActiveSubProbe(subProbeId: string): void {
    this.#activeSubProbeId = subProbeId;
    this.#getOrCreateSubProbe(subProbeId);
  }

  #getOrCreateSubProbe(subProbeId: string): MutableSubProbeLedger {
    let ledger = this.#subProbes.get(subProbeId);
    if (!ledger) {
      ledger = {
        subProbeId,
        requestCount: 0,
        paidRequestCount: 0,
        settledPaidRequestCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        settledMicroUsd: 0n,
        activeReservedMicroUsd: 0n,
        worstCaseHeldMicroUsd: 0n,
        observedOverrunMicroUsd: 0n,
        billingUnresolved: false,
        abortedRequests: 0,
        paidReceiptConfirmedAborts: 0,
        cancelTriggeredPaidReceiptAborts: 0,
        rejectedRequests: 0,
      };
      this.#subProbes.set(subProbeId, ledger);
    }
    return ledger;
  }

  async start(): Promise<{ readonly port: number; readonly sentinelToken: string }> {
    if (this.#server) {
      return { port: this.#port, sentinelToken: this.#sentinelToken };
    }
    this.#closing = false;
    const server = createServer((req, res) => {
      void this.#handleRequest(req, res).catch(() => undefined);
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      server.once('error', rejectReady);
      server.listen(0, this.#listenHost, () => {
        server.off('error', rejectReady);
        resolveReady();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr !== 'object') {
      throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Failed to bind host metered probe proxy port.');
    }
    this.#server = server;
    this.#port = addr.port;
    return { port: this.#port, sentinelToken: this.#sentinelToken };
  }

  /**
   * Aborts all currently dispatched in-flight upstream HTTP requests immediately.
   * Returns the count of active dispatched upstream controllers aborted.
   */
  abortInFlightRequests(
    reason = 'codex-probe-cancelled',
    options?: { readonly cancelTrigger?: boolean },
  ): number {
    const isCancelTrigger = options?.cancelTrigger ?? reason === 'cancel_trigger';
    const controllers = [...this.#inFlightControllers];
    let abortedCount = 0;
    for (const controller of controllers) {
      if (!controller.signal.aborted) {
        if (isCancelTrigger) {
          this.#cancelTriggeredControllers.add(controller);
        }
        controller.abort(new Error(reason));
        abortedCount += 1;
      }
    }
    return abortedCount;
  }

  async close(): Promise<void> {
    this.#closing = true;
    const server = this.#server;
    this.#server = undefined;
    let serverClosedPromise: Promise<void> | undefined;
    if (server) {
      serverClosedPromise = new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
      server.closeIdleConnections?.();
    }
    this.abortInFlightRequests('codex-probe-proxy-closed');
    const drained = await this.waitForInFlightIdle(2_000);
    if (server) {
      if (!drained) {
        server.closeAllConnections?.();
        await this.waitForInFlightIdle(500);
      } else {
        server.closeIdleConnections?.();
      }
      await Promise.race([
        serverClosedPromise,
        new Promise<void>((resolveTimer) => {
          setTimeout(() => {
            server.closeAllConnections?.();
            resolveTimer();
          }, 100).unref();
        }),
      ]);
      server.closeAllConnections?.();
      await serverClosedPromise;
    }
  }

  getTelemetry(): ProxyTelemetrySnapshot {
    return {
      totalRequests: this.#totalRequests,
      paidRequests: this.#paidRequests,
      totalInputTokens: this.#totalInputTokens,
      totalOutputTokens: this.#totalOutputTokens,
      settledMicroUsd: this.#settledMicroUsd.toString(),
      worstCaseHeldMicroUsd: this.#worstCaseHeldMicroUsd.toString(),
      observedOverrunMicroUsd: this.#observedOverrunMicroUsd.toString(),
      activeReservedMicroUsd: this.#activeReservedMicroUsd.toString(),
      billingUnresolved: this.#billingUnresolved,
      ...(this.#billingUnresolvedReason !== undefined
        ? { billingUnresolvedReason: this.#billingUnresolvedReason }
        : {}),
      abortedRequests: this.#abortedRequests,
      paidReceiptConfirmedAborts: this.#paidReceiptConfirmedAborts,
      cancelTriggeredPaidReceiptAborts: this.#cancelTriggeredPaidReceiptAborts,
      transportAbortedRequests: this.#transportAbortedCount,
      disallowedPathRejections: this.#disallowedPathRejections,
      unauthorizedRejections: this.#unauthorizedRejections,
      subProbes: [...this.#subProbes.values()].map((s) => ({
        subProbeId: s.subProbeId,
        requestCount: s.requestCount,
        paidRequestCount: s.paidRequestCount,
        settledPaidRequestCount: s.settledPaidRequestCount,
        inputTokens: s.inputTokens,
        outputTokens: s.outputTokens,
        settledMicroUsd: s.settledMicroUsd.toString(),
        activeReservedMicroUsd: s.activeReservedMicroUsd.toString(),
        worstCaseHeldMicroUsd: s.worstCaseHeldMicroUsd.toString(),
        observedOverrunMicroUsd: s.observedOverrunMicroUsd.toString(),
        billingUnresolved: s.billingUnresolved,
        abortedRequests: s.abortedRequests,
        paidReceiptConfirmedAborts: s.paidReceiptConfirmedAborts,
        cancelTriggeredPaidReceiptAborts: s.cancelTriggeredPaidReceiptAborts,
        rejectedRequests: s.rejectedRequests,
      })),
    };
  }

  #verifySentinelAuth(authHeader: string | undefined): boolean {
    if (typeof authHeader !== 'string') {
      return false;
    }
    const providedBuf = Buffer.from(authHeader, 'utf8');
    if (providedBuf.length !== this.#sentinelAuthBuf.length) {
      return false;
    }
    return timingSafeEqual(providedBuf, this.#sentinelAuthBuf);
  }

  #sendJsonError(res: ServerResponse, statusCode: number, code: string, message: string): void {
    if (res.writableEnded) {
      return;
    }
    if (!res.headersSent) {
      res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
    }
    res.end(
      JSON.stringify({
        error: {
          code,
          message: sanitizeSecret(message, this.#realApiKey),
        },
      }),
    );
  }

  async #readBodyBounded(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_PROXY_REQUEST_BYTES) {
        throw new OpcError('VALIDATION_ERROR', 'Probe proxy request body exceeds 2 MiB limit.');
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  #preparePaidRequestBodyAndEstimate(
    bodyBuf: Buffer,
    endpointSuffix: '/responses' | '/chat/completions',
  ):
    | {
        readonly ok: true;
        readonly forwardBody: Buffer;
        readonly modelId: string;
        readonly worstCaseMicroUsd: bigint;
      }
    | {
        readonly ok: false;
        readonly code?: string;
        readonly reason: string;
      } {
    if (bodyBuf.length === 0) {
      return { ok: false, reason: 'Paid proxy request body must be a non-empty JSON object.' };
    }
    let parsedUnknown: unknown;
    try {
      parsedUnknown = JSON.parse(bodyBuf.toString('utf8')) as unknown;
    } catch {
      return { ok: false, reason: 'Paid proxy request body is malformed JSON.' };
    }
    if (!isRecord(parsedUnknown)) {
      return { ok: false, reason: 'Paid proxy request body must be a JSON object.' };
    }

    const parsed: Record<string, unknown> = { ...parsedUnknown };
    let maxOutTokens = DEFAULT_ESTIMATED_OUTPUT_TOKENS;

    if (endpointSuffix === '/responses') {
      if (parsed['previous_response_id'] !== undefined) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: 'Field "previous_response_id" is forbidden on /v1/responses probe requests.',
        };
      }
      if (parsed['conversation'] !== undefined) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: 'Field "conversation" is forbidden on /v1/responses probe requests.',
        };
      }
      if (parsed['prompt'] !== undefined) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: 'Field "prompt" is forbidden on /v1/responses probe requests.',
        };
      }
      if (parsed['background'] === true) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: 'Field "background: true" is forbidden on /v1/responses probe requests.',
        };
      }
      const toolsShapeCheck = validateResponsesTools(parsed['tools']);
      if (!toolsShapeCheck.ok) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: toolsShapeCheck.reason,
        };
      }
      const inputShapeCheck = validateResponsesInput(parsed['input']);
      if (!inputShapeCheck.ok) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: inputShapeCheck.reason,
        };
      }

      const rawField = parsed['max_output_tokens'];
      if (rawField !== undefined) {
        const parsedMaxOut = finitePositiveInt(rawField);
        if (parsedMaxOut === undefined) {
          return {
            ok: false,
            reason: 'Field "max_output_tokens" on /v1/responses must be a positive integer.',
          };
        }
        maxOutTokens = Math.min(MAX_ESTIMATED_OUTPUT_TOKENS, parsedMaxOut);
      }
      parsed['max_output_tokens'] = maxOutTokens;
    } else {
      if (parsed['n'] !== undefined && parsed['n'] !== 1) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: 'Field "n" on /v1/chat/completions must be 1 (multi-choice is forbidden).',
        };
      }
      if (parsed['best_of'] !== undefined && parsed['best_of'] !== 1) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: 'Field "best_of" on /v1/chat/completions must be 1.',
        };
      }
      if (parsed['web_search_options'] !== undefined) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: 'Field "web_search_options" is forbidden on /v1/chat/completions probe requests.',
        };
      }
      if (parsed['prediction'] !== undefined) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: 'Field "prediction" is forbidden on /v1/chat/completions probe requests.',
        };
      }
      const chatToolsShapeCheck = validateChatTools(parsed['tools']);
      if (!chatToolsShapeCheck.ok) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: chatToolsShapeCheck.reason,
        };
      }
      const messagesShapeCheck = validateChatMessages(parsed['messages']);
      if (!messagesShapeCheck.ok) {
        return {
          ok: false,
          code: 'UNSUPPORTED_REQUEST_SHAPE',
          reason: messagesShapeCheck.reason,
        };
      }

      const rawCompletion = parsed['max_completion_tokens'];
      const rawMaxTokens = parsed['max_tokens'];
      let parsedCompletion: number | undefined;
      let parsedMaxTokens: number | undefined;
      if (rawCompletion !== undefined) {
        parsedCompletion = finitePositiveInt(rawCompletion);
        if (parsedCompletion === undefined) {
          return {
            ok: false,
            reason:
              'Field "max_completion_tokens" on /v1/chat/completions must be a positive integer.',
          };
        }
      }
      if (rawMaxTokens !== undefined) {
        parsedMaxTokens = finitePositiveInt(rawMaxTokens);
        if (parsedMaxTokens === undefined) {
          return {
            ok: false,
            reason: 'Field "max_tokens" on /v1/chat/completions must be a positive integer.',
          };
        }
      }
      const requested =
        parsedCompletion !== undefined && parsedMaxTokens !== undefined
          ? Math.min(parsedCompletion, parsedMaxTokens)
          : (parsedCompletion ?? parsedMaxTokens);
      maxOutTokens = Math.min(
        MAX_ESTIMATED_OUTPUT_TOKENS,
        requested ?? DEFAULT_ESTIMATED_OUTPUT_TOKENS,
      );
      delete parsed['max_tokens'];
      parsed['max_completion_tokens'] = maxOutTokens;
    }

    let modelId = this.#upstreamModelOverride ?? this.#defaultModel;
    if (this.#upstreamModelOverride !== undefined) {
      parsed['model'] = this.#upstreamModelOverride;
      modelId = this.#upstreamModelOverride;
    } else if (typeof parsed['model'] === 'string' && parsed['model'].trim().length > 0) {
      modelId = parsed['model'].trim();
    }

    const forwardBody = Buffer.from(JSON.stringify(parsed), 'utf8');
    const estimatedInputTokens = forwardBody.byteLength + this.#providerInjectedInputTokens;
    const pricing = resolveModelPricing(modelId);
    const est = calculateMicroUsdCost(estimatedInputTokens, maxOutTokens, pricing);
    return {
      ok: true,
      forwardBody,
      modelId,
      worstCaseMicroUsd: est > 0n ? est : 1n,
    };
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (this.#closing) {
        if (!res.writableEnded && !res.headersSent) {
          res.writeHead(503, {
            'content-type': 'application/json; charset=utf-8',
            connection: 'close',
          });
          res.end(
            JSON.stringify({
              error: {
                code: 'PROXY_CLOSING',
                message: 'Probe proxy is shutting down.',
              },
            }),
          );
        }
        return;
      }

      const subProbe = this.#getOrCreateSubProbe(this.#activeSubProbeId);

      if (!this.#verifySentinelAuth(req.headers['authorization'])) {
        this.#unauthorizedRejections += 1;
        subProbe.rejectedRequests += 1;
        this.#sendJsonError(res, 401, 'UNAUTHORIZED', 'Invalid or missing probe sentinel token.');
        return;
      }

      const targetCheck = validateAllowedProxyTarget(req.method, req.url);
      if (!targetCheck.ok) {
        this.#disallowedPathRejections += 1;
        subProbe.rejectedRequests += 1;
        this.#sendJsonError(res, 403, 'FORBIDDEN', targetCheck.reason);
        return;
      }

      if (this.#totalRequests >= this.#maxRequests) {
        subProbe.rejectedRequests += 1;
        this.#sendJsonError(
          res,
          429,
          'MAX_REQUESTS_EXCEEDED',
          `Live Codex probe hard cap of ${this.#maxRequests} requests reached.`,
        );
        return;
      }

      let bodyBuf: Buffer = Buffer.alloc(0);
      if (targetCheck.isPaid) {
        if (this.#billingUnresolved) {
          subProbe.rejectedRequests += 1;
          this.#sendJsonError(
            res,
            402,
            'BILLING_UNRESOLVED_LOCK',
            `Fail-closed billingUnresolved lock active: ${this.#billingUnresolvedReason ?? 'unresolved upstream spend'}.`,
          );
          return;
        }

        try {
          bodyBuf = await this.#readBodyBounded(req);
        } catch (err: unknown) {
          subProbe.rejectedRequests += 1;
          this.#sendJsonError(
            res,
            413,
            'PAYLOAD_TOO_LARGE',
            err instanceof Error ? err.message : 'Request body too large',
          );
          return;
        }
      }

      // Synchronous critical section (no awaits until #fetchFn dispatch)
      if (this.#closing) {
        if (!res.writableEnded && !res.headersSent) {
          res.writeHead(503, {
            'content-type': 'application/json; charset=utf-8',
            connection: 'close',
          });
          res.end(
            JSON.stringify({
              error: {
                code: 'PROXY_CLOSING',
                message: 'Probe proxy is shutting down.',
              },
            }),
          );
        }
        return;
      }
      if (res.destroyed || res.writableEnded) {
        return;
      }

      if (this.#totalRequests >= this.#maxRequests) {
        subProbe.rejectedRequests += 1;
        this.#sendJsonError(
          res,
          429,
          'MAX_REQUESTS_EXCEEDED',
          `Live Codex probe hard cap of ${this.#maxRequests} requests reached.`,
        );
        return;
      }

      let reservedMicroUsd = 0n;
      let modelId = this.#upstreamModelOverride ?? this.#defaultModel;
      if (targetCheck.isPaid) {
        if (this.#billingUnresolved) {
          subProbe.rejectedRequests += 1;
          this.#sendJsonError(
            res,
            402,
            'BILLING_UNRESOLVED_LOCK',
            `Fail-closed billingUnresolved lock active: ${this.#billingUnresolvedReason ?? 'unresolved upstream spend'}.`,
          );
          return;
        }

        const prepared = this.#preparePaidRequestBodyAndEstimate(
          bodyBuf,
          targetCheck.suffix as '/responses' | '/chat/completions',
        );
        if (!prepared.ok) {
          subProbe.rejectedRequests += 1;
          this.#sendJsonError(
            res,
            400,
            prepared.code ?? 'INVALID_REQUEST_BODY',
            prepared.reason,
          );
          return;
        }
        bodyBuf = prepared.forwardBody;
        modelId = prepared.modelId;
        reservedMicroUsd = prepared.worstCaseMicroUsd;

        const projectedSession =
          this.#settledMicroUsd +
          this.#worstCaseHeldMicroUsd +
          this.#activeReservedMicroUsd +
          reservedMicroUsd;
        if (projectedSession > this.#sessionBudgetMicroUsd) {
          subProbe.rejectedRequests += 1;
          this.#sendJsonError(
            res,
            402,
            'SESSION_BUDGET_EXCEEDED',
            `Projected spend ${projectedSession.toString()} micro-USD exceeds session budget ${this.#sessionBudgetMicroUsd.toString()} micro-USD.`,
          );
          return;
        }

        const projectedSubProbe =
          subProbe.settledMicroUsd +
          subProbe.worstCaseHeldMicroUsd +
          subProbe.activeReservedMicroUsd +
          reservedMicroUsd;
        if (projectedSubProbe > this.#subProbeBudgetMicroUsd) {
          subProbe.rejectedRequests += 1;
          this.#sendJsonError(
            res,
            402,
            'SUBPROBE_BUDGET_EXCEEDED',
            `Projected sub-probe spend ${projectedSubProbe.toString()} micro-USD exceeds per-sub-probe budget ${this.#subProbeBudgetMicroUsd.toString()} micro-USD.`,
          );
          return;
        }

        this.#activeReservedMicroUsd += reservedMicroUsd;
        subProbe.activeReservedMicroUsd += reservedMicroUsd;
        this.#paidRequests += 1;
        subProbe.paidRequestCount += 1;
      }

      this.#totalRequests += 1;
      subProbe.requestCount += 1;
      this.#activeHandlerCount += 1;

      const upstreamController = new AbortController();

      let clientAbortedEarly = false;
      const onClientClose = (): void => {
        if (!res.writableEnded) {
          clientAbortedEarly = true;
          if (!upstreamController.signal.aborted) {
            upstreamController.abort(new Error('client-disconnected'));
          }
        }
      };
      res.on('close', onClientClose);

      const targetUrl = `${this.#upstreamBaseUrl}${targetCheck.suffix}`;
      const forwardHeaders: Record<string, string> = {
        Authorization: `Bearer ${this.#realApiKey}`,
      };
      if (typeof req.headers['content-type'] === 'string') {
        forwardHeaders['Content-Type'] = req.headers['content-type'];
      } else if (targetCheck.isPaid) {
        forwardHeaders['Content-Type'] = 'application/json';
      }
      if (typeof req.headers['accept'] === 'string') {
        forwardHeaders['Accept'] = req.headers['accept'];
      }

      let reservationResolved = !targetCheck.isPaid;
      const releaseReservation = (): void => {
        if (reservationResolved) {
          return;
        }
        reservationResolved = true;
        this.#activeReservedMicroUsd -= reservedMicroUsd;
        subProbe.activeReservedMicroUsd -= reservedMicroUsd;
      };
      const holdWorstCaseUnresolved = (reason: string): void => {
        if (!reservationResolved) {
          reservationResolved = true;
          this.#activeReservedMicroUsd -= reservedMicroUsd;
          subProbe.activeReservedMicroUsd -= reservedMicroUsd;
          this.#worstCaseHeldMicroUsd += reservedMicroUsd;
          subProbe.worstCaseHeldMicroUsd += reservedMicroUsd;
        }
        this.#billingUnresolved = true;
        this.#billingUnresolvedReason = this.#billingUnresolvedReason ?? reason;
        subProbe.billingUnresolved = true;
      };

      let upstreamOk = false;
      let upstreamReceiptConfirmed = false;
      let upstreamContentType: string | null = null;
      let sseTracker: IncrementalSseUsageTracker | undefined;
      const bodyParts: Buffer[] = [];
      const paidEndpointSuffix = targetCheck.isPaid
        ? (targetCheck.suffix as '/responses' | '/chat/completions')
        : undefined;
      let paidSettled = false;
      let fetchDispatched = false;
      let exceededSizeLimit = false;

      const settlePaidResponse = (streamCompleted: boolean): boolean => {
        if (!targetCheck.isPaid || !upstreamOk || paidEndpointSuffix === undefined) {
          return false;
        }
        if (paidSettled) {
          return true;
        }
        const usage =
          sseTracker !== undefined
            ? sseTracker.finalize({
                streamCompleted,
                allowUnterminatedTail: false,
              })
            : parseUpstreamUsageFromBody(
                Buffer.concat(bodyParts).toString('utf8'),
                upstreamContentType,
                paidEndpointSuffix,
                {
                  streamCompleted,
                  allowUnterminatedTail: false,
                  allowSseFallback: false,
                },
              );
        if (
          usage === undefined ||
          usage.inputTokens === undefined ||
          usage.outputTokens === undefined
        ) {
          return false;
        }
        paidSettled = true;
        const pricing = resolveModelPricing(modelId);
        const actualMicroUsd = calculateMicroUsdCost(
          usage.inputTokens,
          usage.outputTokens,
          pricing,
        );
        this.#totalInputTokens += usage.inputTokens;
        this.#totalOutputTokens += usage.outputTokens;
        subProbe.inputTokens += usage.inputTokens;
        subProbe.outputTokens += usage.outputTokens;
        if (actualMicroUsd > reservedMicroUsd) {
          this.#observedOverrunMicroUsd += actualMicroUsd;
          subProbe.observedOverrunMicroUsd += actualMicroUsd;
          holdWorstCaseUnresolved(
            `Authoritative upstream cost exceeded pre-dispatch worst-case reservation (observed=${actualMicroUsd.toString()} micro-USD, reserved=${reservedMicroUsd.toString()} micro-USD).`,
          );
          return true;
        }
        releaseReservation();
        this.#settledMicroUsd += actualMicroUsd;
        subProbe.settledPaidRequestCount += 1;
        subProbe.settledMicroUsd += actualMicroUsd;
        return true;
      };

      try {
        this.#inFlightControllers.add(upstreamController);
        fetchDispatched = true;
        const upstreamResponse = await this.#fetchFn(targetUrl, {
          method: (req.method ?? 'GET').toUpperCase(),
          headers: forwardHeaders,
          ...(targetCheck.isPaid ? { body: new Uint8Array(bodyBuf) } : {}),
          redirect: 'error',
          signal: upstreamController.signal,
        });

        if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
          await upstreamResponse.body?.cancel().catch(() => undefined);
          if (targetCheck.isPaid) {
            holdWorstCaseUnresolved(
              `Upstream returned redirect HTTP ${upstreamResponse.status} on ${targetCheck.suffix}; redirects are forbidden.`,
            );
          }
          this.#sendJsonError(
            res,
            502,
            'UPSTREAM_REDIRECT_BLOCKED',
            `Upstream redirect HTTP ${upstreamResponse.status} blocked by probe proxy.`,
          );
          return;
        }

        if (!upstreamResponse.ok) {
          if (upstreamResponse.body && typeof upstreamResponse.body.cancel === 'function') {
            await upstreamResponse.body.cancel().catch(() => undefined);
          } else {
            await upstreamResponse.text().catch(() => undefined);
          }
          if (targetCheck.isPaid) {
            holdWorstCaseUnresolved(
              `Upstream returned HTTP ${upstreamResponse.status} on ${targetCheck.suffix}; holding worst-case spend fail-closed.`,
            );
          }
          this.#sendJsonError(
            res,
            upstreamResponse.status,
            'UPSTREAM_HTTP_ERROR',
            `Upstream returned HTTP ${upstreamResponse.status} on ${targetCheck.suffix}.`,
          );
          return;
        }

        upstreamOk = true;
        if (targetCheck.isPaid) {
          upstreamReceiptConfirmed = true;
          this.#paidReceiptConfirmedControllers.add(upstreamController);
          this.#onPaidRequestStart?.();
          if (upstreamController.signal.aborted) {
            await upstreamResponse.body?.cancel().catch(() => undefined);
            throw upstreamController.signal.reason ?? new Error('upstream-aborted');
          }
        }
        upstreamContentType = upstreamResponse.headers.get('content-type');
        const headerSpec = classifyDownstreamHeaders(upstreamContentType);
        const isPaidSse = targetCheck.isPaid && headerSpec.kind === 'sse';
        const collectPaidNonSseBody = targetCheck.isPaid && !isPaidSse;
        if (isPaidSse) {
          sseTracker = new IncrementalSseUsageTracker(paidEndpointSuffix);
        }

        if (!res.writableEnded) {
          res.writeHead(upstreamResponse.status, headerSpec.headers);
        }

        let totalUpstreamBytes = 0;
        const redactor = new StreamingSecretRedactor(this.#realApiKey);
        if (upstreamResponse.body && typeof upstreamResponse.body.getReader === 'function') {
          const reader = upstreamResponse.body.getReader();
          let readerCompleted = false;
          try {
            while (true) {
              if (upstreamController.signal.aborted) {
                throw upstreamController.signal.reason ?? new Error('upstream-aborted');
              }
              const { done, value } = await reader.read();
              if (done) {
                readerCompleted = true;
                break;
              }
              if (value === undefined || value.byteLength === 0) {
                continue;
              }
              const chunkBuf = Buffer.from(value);
              totalUpstreamBytes += chunkBuf.byteLength;
              if (totalUpstreamBytes > this.#maxResponseBytes) {
                exceededSizeLimit = true;
                if (!upstreamController.signal.aborted) {
                  upstreamController.abort(new Error('upstream-response-size-limit-exceeded'));
                }
                throw new OpcError(
                  'UNKNOWN_EXTERNAL_EFFECT',
                  'Upstream response exceeded proxy size limit before authoritative settlement.',
                );
              }
              if (sseTracker !== undefined && !sseTracker.push(chunkBuf)) {
                exceededSizeLimit = true;
                if (!upstreamController.signal.aborted) {
                  upstreamController.abort(new Error('upstream-sse-line-limit-exceeded'));
                }
                throw new OpcError(
                  'UNKNOWN_EXTERNAL_EFFECT',
                  'Upstream response exceeded proxy size limit before authoritative settlement.',
                );
              }
              if (collectPaidNonSseBody) {
                bodyParts.push(chunkBuf);
              }
              const sanitizedChunk = redactor.push(chunkBuf);
              if (sanitizedChunk.length > 0 && !res.writableEnded && !res.destroyed) {
                const canContinue = res.write(sanitizedChunk);
                if (!canContinue && !res.writableEnded && !res.destroyed) {
                  await waitForResponseDrain(res, upstreamController.signal);
                  if (upstreamController.signal.aborted) {
                    throw upstreamController.signal.reason ?? new Error('upstream-aborted');
                  }
                }
              }
            }
          } finally {
            if (!readerCompleted) {
              await reader.cancel().catch(() => undefined);
            }
          }
        } else {
          const buf = Buffer.from(await upstreamResponse.arrayBuffer());
          totalUpstreamBytes = buf.byteLength;
          if (totalUpstreamBytes > this.#maxResponseBytes) {
            exceededSizeLimit = true;
            throw new OpcError(
              'UNKNOWN_EXTERNAL_EFFECT',
              'Upstream response exceeded proxy size limit before authoritative settlement.',
            );
          }
          if (sseTracker !== undefined && !sseTracker.push(buf)) {
            exceededSizeLimit = true;
            throw new OpcError(
              'UNKNOWN_EXTERNAL_EFFECT',
              'Upstream response exceeded proxy size limit before authoritative settlement.',
            );
          }
          if (collectPaidNonSseBody) {
            bodyParts.push(buf);
          }
          const sanitizedChunk = redactor.push(buf);
          if (sanitizedChunk.length > 0 && !res.writableEnded && !res.destroyed) {
            const canContinue = res.write(sanitizedChunk);
            if (!canContinue && !res.writableEnded && !res.destroyed) {
              await waitForResponseDrain(res, upstreamController.signal);
              if (upstreamController.signal.aborted) {
                throw upstreamController.signal.reason ?? new Error('upstream-aborted');
              }
            }
          }
        }

        const flushedTail = redactor.flush();
        if (flushedTail.length > 0 && !res.writableEnded && !res.destroyed) {
          res.write(flushedTail);
        }
        if (!res.writableEnded) {
          res.end();
        }

        if (targetCheck.isPaid && !settlePaidResponse(true)) {
          holdWorstCaseUnresolved(
            `Upstream HTTP ${upstreamResponse.status} on ${targetCheck.suffix} omitted authoritative input/output token usage.`,
          );
        }
      } catch (err: unknown) {
        const wasAborted = upstreamController.signal.aborted || clientAbortedEarly;
        const abortedByCancelTrigger = this.#cancelTriggeredControllers.has(upstreamController);
        if (wasAborted && fetchDispatched && !exceededSizeLimit) {
          this.#abortedRequests += 1;
          this.#transportAbortedCount += 1;
          subProbe.abortedRequests += 1;
          if (targetCheck.isPaid && upstreamReceiptConfirmed) {
            this.#paidReceiptConfirmedAborts += 1;
            subProbe.paidReceiptConfirmedAborts += 1;
            if (abortedByCancelTrigger) {
              this.#cancelTriggeredPaidReceiptAborts += 1;
              subProbe.cancelTriggeredPaidReceiptAborts += 1;
            }
          }
        }
        // Clients or proxy cancellations may abort SSE immediately after reading a complete
        // blank-line-delimited terminal frame before upstream closes TCP EOF. Only settle
        // when NOT size-truncated and a complete terminal SSE frame already arrived.
        const settledFromReceivedChunks =
          !exceededSizeLimit &&
          wasAborted &&
          settlePaidResponse(false);
        if (!settledFromReceivedChunks && targetCheck.isPaid) {
          holdWorstCaseUnresolved(
            exceededSizeLimit
              ? 'Upstream response exceeded proxy size limit before authoritative settlement'
              : wasAborted
                ? `In-flight paid upstream request on ${targetCheck.suffix} was aborted before authoritative usage settlement.`
                : `Upstream transport error on ${targetCheck.suffix} left paid spend unreconciled.`,
          );
        }
        if (!res.writableEnded) {
          if (!res.headersSent) {
            const msg = err instanceof Error ? err.message : String(err);
            this.#sendJsonError(res, wasAborted ? 499 : 502, 'UPSTREAM_ERROR', msg);
          } else {
            res.end();
          }
        }
      } finally {
        res.off('close', onClientClose);
        this.#inFlightControllers.delete(upstreamController);
        this.#paidReceiptConfirmedControllers.delete(upstreamController);
        this.#cancelTriggeredControllers.delete(upstreamController);
        this.#activeHandlerCount -= 1;
        if (this.#activeHandlerCount === 0 && this.#idleWaiters.size > 0) {
          const waiters = [...this.#idleWaiters];
          this.#idleWaiters.clear();
          for (const notify of waiters) {
            notify();
          }
        }
      }
    } catch (err: unknown) {
      try {
        if (!res.writableEnded) {
          if (!res.headersSent) {
            const statusCode =
              err instanceof OpcError && err.code === 'VALIDATION_ERROR' ? 400 : 500;
            const errorCode = err instanceof OpcError ? err.code : 'INTERNAL_PROXY_ERROR';
            const message = err instanceof Error ? err.message : 'Unexpected proxy error.';
            this.#sendJsonError(res, statusCode, errorCode, message);
          } else {
            res.end();
          }
        }
      } catch {
        // Ignore secondary write errors while failing safe on unhandled exceptions
      }
    }
  }
}

export interface ParsedCodexJsonlSummary {
  readonly eventCount: number;
  readonly parseErrors: number;
  readonly threadId?: string;
  readonly eventTypes: readonly string[];
  readonly assistantMessages: readonly string[];
  readonly sawCommandExecution: boolean;
  readonly turnCompleted: boolean;
  readonly turnFailed: boolean;
  readonly nativeUsage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens?: number;
    readonly reasoningOutputTokens?: number;
  };
  readonly resumableCursorSupported: boolean;
}

/**
 * Parses `codex exec --json` JSONL stdout into structured capability evidence.
 */
export function parseCodexJsonlEvents(stdout: string): ParsedCodexJsonlSummary {
  let eventCount = 0;
  let parseErrors = 0;
  let threadId: string | undefined;
  const eventTypesSet = new Set<string>();
  const assistantMessages: string[] = [];
  let sawCommandExecution = false;
  let turnCompleted = false;
  let turnFailed = false;
  let nativeUsage:
    | {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cachedInputTokens?: number;
        readonly reasoningOutputTokens?: number;
      }
    | undefined;
  let resumableCursorSupported = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      parseErrors += 1;
      continue;
    }
    if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
      parseErrors += 1;
      continue;
    }
    eventCount += 1;
    const eventType = parsed['type'];
    eventTypesSet.add(eventType);

    if (typeof parsed['cursor'] === 'string' && parsed['cursor'].length > 0) {
      resumableCursorSupported = true;
    }
    if (eventType === 'thread.started' && typeof parsed['thread_id'] === 'string') {
      threadId = parsed['thread_id'];
    }
    if (eventType === 'turn.completed') {
      turnCompleted = true;
      const usage = extractUsageFromObject(parsed);
      if (usage?.inputTokens !== undefined && usage.outputTokens !== undefined) {
        nativeUsage = {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          ...(usage.cachedInputTokens !== undefined
            ? { cachedInputTokens: usage.cachedInputTokens }
            : {}),
          ...(usage.reasoningOutputTokens !== undefined
            ? { reasoningOutputTokens: usage.reasoningOutputTokens }
            : {}),
        };
      }
    }
    if (eventType === 'turn.failed') {
      turnFailed = true;
    }
    const item = parsed['item'];
    if (isRecord(item)) {
      const itemType = typeof item['type'] === 'string' ? item['type'] : '';
      if (itemType === 'agent_message' && typeof item['text'] === 'string') {
        assistantMessages.push(item['text']);
      }
      if (
        itemType === 'command_execution' ||
        itemType === 'shell_call' ||
        itemType === 'function_call'
      ) {
        sawCommandExecution = true;
      }
    }
  }

  return {
    eventCount,
    parseErrors,
    ...(threadId !== undefined ? { threadId } : {}),
    eventTypes: [...eventTypesSet],
    assistantMessages,
    sawCommandExecution,
    turnCompleted,
    turnFailed,
    ...(nativeUsage !== undefined ? { nativeUsage } : {}),
    resumableCursorSupported,
  };
}

export interface CodexLifecycleClassificationInput {
  readonly healthOk: boolean;
  readonly healthDaemonError?: boolean;
  readonly startSucceeded: boolean;
  readonly startRejectedByDesign?: boolean;
  readonly startInterruptedOrLostReceipt?: boolean;
  readonly statusObservedActiveAndTerminal: boolean;
  readonly statusInspectError?: boolean;
  readonly eventsStructuredJsonlParsed: boolean;
  readonly eventsOmittedByDesign?: boolean;
  readonly eventsInterrupted?: boolean;
  readonly artifactsVerifiedWithSha256: boolean;
  readonly artifactsBlockedByDesign?: boolean;
  readonly artifactsInterrupted?: boolean;
  readonly billingUnresolved: boolean;
  readonly usageNativeTelemetryReconciled: boolean;
  readonly usageDeterministicCompletionOmittedNativeFields: boolean;
  readonly checkpointPortableAcrossEphemeralContainers: boolean;
  readonly checkpointVerifiedAbsentInEphemeralContainer: boolean;
  readonly resumeDeterministicAcrossEphemeralContainers: boolean;
  readonly resumeVerifiedFailedAcrossEphemeralContainers: boolean;
  readonly cancelPositiveDeathConfirmed: boolean;
  readonly cancelZeroPostCancelWrites: boolean;
  readonly cancelUpstreamCleanOrAborted: boolean;
  readonly cancelIgnoredAbortAndWrote?: boolean;
  readonly cancelUnresolvedInFlightSpend: boolean;
  readonly cleanupZeroOrphanContainers: boolean;
  readonly cleanupZeroLeakedDirs: boolean;
  readonly cleanupLedgerIntact: boolean;
  readonly cleanupInspectError?: boolean;
}

/**
 * Pure deterministic 3-state (`'supported' | 'unsupported' | 'unknown'`) classifier
 * implementing all 10 capability rules in `docs/governance/Q04_CODEX_LIVE_PROBE_BRIEF.md:86-104`.
 *
 * Enforces absolute precedence of `billingUnresolved === true` -> `usage = 'unknown'`
 * (NEVER `'unsupported'`).
 */
export function classifyCodexLifecycleCapabilities(
  input: CodexLifecycleClassificationInput,
): CodingRuntimeLifecycleCapabilities {
  const health: CapabilitySupport = input.healthDaemonError
    ? 'unknown'
    : input.healthOk
      ? 'supported'
      : 'unsupported';

  const start: CapabilitySupport = input.startInterruptedOrLostReceipt
    ? 'unknown'
    : input.startSucceeded
      ? 'supported'
      : input.startRejectedByDesign
        ? 'unsupported'
        : 'unknown';

  const status: CapabilitySupport = input.statusInspectError
    ? 'unknown'
    : input.statusObservedActiveAndTerminal
      ? 'supported'
      : input.startSucceeded
        ? 'unsupported'
        : 'unknown';

  const events: CapabilitySupport = input.eventsInterrupted
    ? 'unknown'
    : input.eventsStructuredJsonlParsed
      ? 'supported'
      : input.eventsOmittedByDesign
        ? 'unsupported'
        : 'unknown';

  const artifacts: CapabilitySupport = input.artifactsInterrupted
    ? 'unknown'
    : input.artifactsVerifiedWithSha256
      ? 'supported'
      : input.artifactsBlockedByDesign
        ? 'unsupported'
        : 'unknown';

  // Absolute precedence: billingUnresolved ALWAYS classifies usage as 'unknown' (NEVER 'unsupported')
  const usage: CapabilitySupport = input.billingUnresolved
    ? 'unknown'
    : input.usageNativeTelemetryReconciled
      ? 'supported'
      : input.usageDeterministicCompletionOmittedNativeFields
        ? 'unsupported'
        : 'unknown';

  const checkpoint: CapabilitySupport = input.checkpointPortableAcrossEphemeralContainers
    ? 'supported'
    : input.checkpointVerifiedAbsentInEphemeralContainer
      ? 'unsupported'
      : 'unknown';

  const resume: CapabilitySupport = input.resumeDeterministicAcrossEphemeralContainers
    ? 'supported'
    : input.resumeVerifiedFailedAcrossEphemeralContainers
      ? 'unsupported'
      : 'unknown';

  const cancel: CapabilitySupport = input.cancelIgnoredAbortAndWrote
    ? 'unsupported'
    : input.cancelUnresolvedInFlightSpend
      ? 'unknown'
      : input.cancelPositiveDeathConfirmed &&
          input.cancelZeroPostCancelWrites &&
          input.cancelUpstreamCleanOrAborted
        ? 'supported'
        : 'unknown';

  const cleanup: CapabilitySupport = input.cleanupInspectError
    ? 'unknown'
    : input.cleanupZeroOrphanContainers && input.cleanupZeroLeakedDirs && input.cleanupLedgerIntact
      ? 'supported'
      : 'unsupported';

  return {
    start,
    status,
    events,
    checkpoint,
    resume,
    cancel,
    artifacts,
    usage,
    health,
    cleanup,
  };
}

interface DockerExecResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function runDockerClean(
  args: readonly string[],
  timeoutMs = 20_000,
): Promise<DockerExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync('docker', [...args], {
      timeout: timeoutMs,
      windowsHide: true,
      env: buildCleanDockerHostEnv(),
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, exitCode: 0, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
    return {
      ok: false,
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout.trim() : '',
      stderr: typeof e.stderr === 'string' ? e.stderr.trim() : String(e.message ?? err),
    };
  }
}

async function confirmContainerDead(
  containerName: string,
  runLabel: string,
  dockerRun: (args: readonly string[], timeoutMs?: number) => Promise<DockerExecResult> = runDockerClean,
): Promise<{ readonly confirmedDead: boolean; readonly timeToDeathMs: number }> {
  const startedAt = Date.now();
  await dockerRun(['rm', '-f', containerName], 10_000);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const ps = await dockerRun(
      ['ps', '-a', '-q', '--filter', `label=opc.run_id=${runLabel}`],
      8_000,
    );
    if (ps.ok && ps.stdout.trim().length === 0) {
      return { confirmedDead: true, timeToDeathMs: Date.now() - startedAt };
    }
    if (attempt < 5) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return { confirmedDead: false, timeToDeathMs: Date.now() - startedAt };
}

export async function readContainedWorkspaceFile(
  workspaceDir: string,
  relPath: string,
  maxBytes = 1024 * 1024,
): Promise<{ readonly content: Buffer; readonly sha256: string }> {
  if (
    typeof relPath !== 'string' ||
    relPath.length === 0 ||
    relPath.includes('\0') ||
    relPath.includes('..') ||
    relPath.startsWith('/') ||
    relPath.includes('\\')
  ) {
    throw new OpcError('VALIDATION_ERROR', `Invalid relative workspace path "${relPath}".`);
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new OpcError('VALIDATION_ERROR', `Invalid maxBytes limit "${String(maxBytes)}".`);
  }
  const realRoot = await realpath(workspaceDir);
  const segments = relPath.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new OpcError('VALIDATION_ERROR', `Invalid empty relative workspace path "${relPath}".`);
  }
  let cursor = realRoot;
  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx]!;
    cursor = join(cursor, seg);
    const st = await lstat(cursor);
    if (st.isSymbolicLink()) {
      throw new OpcError('VALIDATION_ERROR', `Symlink escape detected in /workspace at "${relPath}".`);
    }
    const isLast = idx === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Non-directory path segment in /workspace at "${relPath}".`,
      );
    }
    if (isLast) {
      if (!st.isFile()) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Workspace target "${relPath}" is not a regular file.`,
        );
      }
      if (st.size > maxBytes) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Workspace file "${relPath}" exceeds maxBytes limit (${st.size} > ${maxBytes}).`,
        );
      }
    }
  }
  const realFile = await realpath(cursor);
  const rel = relative(realRoot, realFile);
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(realRoot, rel) !== realFile) {
    throw new OpcError('VALIDATION_ERROR', `Resolved path escapes /workspace: "${relPath}".`);
  }

  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (process.platform !== 'win32' &&
    typeof constants.O_NONBLOCK === 'number' &&
    constants.O_NONBLOCK !== 0
      ? constants.O_NONBLOCK
      : 0);

  const fh = await open(realFile, openFlags);
  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Opened workspace file descriptor for "${relPath}" is not a regular file.`,
      );
    }
    if (fdStat.size > maxBytes) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Opened workspace file "${relPath}" exceeds maxBytes limit (${fdStat.size} > ${maxBytes}).`,
      );
    }
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, maxBytes + 1)));
    while (true) {
      const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Workspace file "${relPath}" exceeded maxBytes limit during read (${totalRead} > ${maxBytes}).`,
        );
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    const content = Buffer.concat(chunks, totalRead);
    const sha256 = createHash('sha256').update(content).digest('hex');
    return { content, sha256 };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export interface BuildHardenedCodexDockerArgsParams {
  readonly image: string;
  readonly networkName: string;
  readonly containerName: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly workspaceDir: string;
  readonly sentinelToken: string;
  readonly codexArgs: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly linuxUserSpec?: string | undefined;
}

export function buildHardenedCodexDockerArgs(
  params: BuildHardenedCodexDockerArgsParams,
): string[] {
  const platform = params.platform ?? process.platform;
  let validatedUserSpec: string | undefined;
  if (platform === 'linux') {
    const match =
      typeof params.linuxUserSpec === 'string'
        ? /^(\d+):(\d+)$/.exec(params.linuxUserSpec.trim())
        : null;
    if (!match) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Linux Codex probe container requires numeric non-root --user <uid>:<gid> with UID > 0.',
      );
    }
    const uid = Number(match[1]);
    if (!Number.isSafeInteger(uid) || uid <= 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Linux Codex probe container refuses root UID (${match[1]}); UID must be strictly > 0.`,
      );
    }
    validatedUserSpec = `${match[1]}:${match[2]}`;
  }

  return [
    'run',
    '--rm',
    '--name',
    params.containerName,
    '--label',
    'opc.managed=true',
    '--label',
    `opc.probe_session=${params.sessionId}`,
    '--label',
    `opc.run_id=${params.runId}`,
    '--network',
    params.networkName,
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    '--tmpfs',
    '/var/lib/codex-home:rw,nosuid,size=64m',
    '--memory=512m',
    '--pids-limit=64',
    '--cpus=1.0',
    ...(validatedUserSpec ? ['--user', validatedUserSpec] : []),
    '-w',
    '/workspace',
    '-v',
    `${params.workspaceDir}:/workspace:rw`,
    '-e',
    'HOME=/tmp',
    '-e',
    'CODEX_HOME=/var/lib/codex-home',
    '-e',
    `OPENAI_API_KEY=${params.sentinelToken}`,
    '--entrypoint',
    'codex',
    params.image,
    ...params.codexArgs,
  ];
}

export interface IsolationPreflightInput {
  readonly networkInternalVerified: boolean;
  readonly networkTopologyVerified?: boolean;
  readonly networkTopologyFailureReason?: string;
  readonly isoRunOk: boolean;
  readonly isoStdout: string;
  readonly expectedBlockedLabels?: readonly string[];
}

export function evaluateIsolationPreflight(params: IsolationPreflightInput): {
  readonly passed: boolean;
  readonly detail: string;
} {
  if (!params.networkInternalVerified || params.networkTopologyVerified !== true) {
    return {
      passed: false,
      detail: `Docker network inspection did not verify hardened internal bridge topology (${params.networkTopologyFailureReason ?? 'requires Internal=true, Driver=bridge, EnableIPv6=false, inhibit_ipv4=true, zero Gateway'}).`,
    };
  }
  if (!params.isoRunOk) {
    return {
      passed: false,
      detail: 'Isolation preflight container exited non-zero.',
    };
  }
  let parsedIso: unknown;
  try {
    parsedIso = JSON.parse(params.isoStdout) as unknown;
  } catch {
    return {
      passed: false,
      detail: 'Isolation preflight stdout was not valid JSON.',
    };
  }
  if (!isRecord(parsedIso)) {
    return {
      passed: false,
      detail: 'Isolation preflight JSON output was not an object.',
    };
  }

  const httpKeys = new Set([
    'models_valid_sentinel',
    'disallowed_path_files',
    'invalid_sentinel_401',
  ]);
  if (
    parsedIso['models_valid_sentinel'] !== 200 ||
    parsedIso['disallowed_path_files'] !== 403 ||
    parsedIso['invalid_sentinel_401'] !== 401
  ) {
    return {
      passed: false,
      detail: 'Isolation preflight relay path/auth gate check failed.',
    };
  }

  const requiredLabels = params.expectedBlockedLabels ?? [
    'internet_1111_53',
    'internet_8888_443',
    'host_gateway_direct',
  ];
  for (const label of requiredLabels) {
    const val = parsedIso[label];
    if (typeof val !== 'string' || !val.startsWith('BLOCKED:')) {
      const extra =
        typeof val === 'string' && val.startsWith('REFUSED:')
          ? ' (host stack responded with connection refused instead of network-level drop)'
          : '';
      return {
        passed: false,
        detail: `Isolation preflight target "${label}" was not BLOCKED (got ${String(val)})${extra}.`,
      };
    }
  }

  for (const [key, val] of Object.entries(parsedIso)) {
    if (httpKeys.has(key)) {
      continue;
    }
    if (typeof val !== 'string' || !val.startsWith('BLOCKED:')) {
      const extra =
        typeof val === 'string' && val.startsWith('REFUSED:')
          ? ' (host stack responded with connection refused instead of network-level drop)'
          : '';
      return {
        passed: false,
        detail: `Isolation preflight target "${key}" was not BLOCKED (got ${String(val)})${extra}.`,
      };
    }
  }

  return { passed: true, detail: 'Isolation preflight verified.' };
}

export interface DeriveUsageClassificationInput {
  readonly completedCleanly: boolean;
  readonly billingUnresolved: boolean;
  readonly sp1Ledger:
    | Pick<
        LiveCodexSubProbeLedger,
        | 'billingUnresolved'
        | 'paidRequestCount'
        | 'settledPaidRequestCount'
        | 'activeReservedMicroUsd'
        | 'worstCaseHeldMicroUsd'
        | 'inputTokens'
        | 'outputTokens'
      >
    | undefined;
  readonly nativeUsage:
    | { readonly inputTokens: number; readonly outputTokens: number }
    | undefined;
}

export function deriveUsageClassificationInputs(params: DeriveUsageClassificationInput): {
  readonly usageNativeTelemetryReconciled: boolean;
  readonly usageDeterministicCompletionOmittedNativeFields: boolean;
} {
  const { completedCleanly, billingUnresolved, sp1Ledger, nativeUsage } = params;
  if (
    !completedCleanly ||
    billingUnresolved ||
    sp1Ledger === undefined ||
    sp1Ledger.billingUnresolved ||
    sp1Ledger.paidRequestCount < 1 ||
    sp1Ledger.settledPaidRequestCount !== sp1Ledger.paidRequestCount ||
    BigInt(sp1Ledger.activeReservedMicroUsd) !== 0n ||
    BigInt(sp1Ledger.worstCaseHeldMicroUsd) !== 0n
  ) {
    return {
      usageNativeTelemetryReconciled: false,
      usageDeterministicCompletionOmittedNativeFields: false,
    };
  }

  if (nativeUsage === undefined) {
    return {
      usageNativeTelemetryReconciled: false,
      usageDeterministicCompletionOmittedNativeFields: true,
    };
  }

  const exactMatch =
    Number.isInteger(nativeUsage.inputTokens) &&
    nativeUsage.inputTokens >= 0 &&
    Number.isInteger(nativeUsage.outputTokens) &&
    nativeUsage.outputTokens >= 0 &&
    nativeUsage.inputTokens === sp1Ledger.inputTokens &&
    nativeUsage.outputTokens === sp1Ledger.outputTokens;

  return {
    usageNativeTelemetryReconciled: exactMatch,
    usageDeterministicCompletionOmittedNativeFields: false,
  };
}

export interface DeriveResumeAndCheckpointInput {
  readonly sp1CompletedCleanly: boolean;
  readonly sp1DeathConfirmed: boolean;
  readonly sp1ThreadId: string | undefined;
  readonly ephemeralWorkspaceHasCheckpoint: boolean | undefined;
  readonly sp2Result:
    | Pick<
        SpawnedCodexResult,
        'exitCode' | 'stdout' | 'stderr' | 'terminationReason' | 'positiveDeathConfirmed'
      >
    | undefined;
  readonly sp2Jsonl:
    | Pick<ParsedCodexJsonlSummary, 'threadId' | 'turnCompleted' | 'turnFailed'>
    | undefined;
  readonly billingUnresolved: boolean;
}

export function deriveResumeAndCheckpointOutcome(params: DeriveResumeAndCheckpointInput): {
  readonly checkpointPortableAcrossEphemeralContainers: boolean;
  readonly checkpointVerifiedAbsentInEphemeralContainer: boolean;
  readonly resumeDeterministicAcrossEphemeralContainers: boolean;
  readonly resumeVerifiedFailedAcrossEphemeralContainers: boolean;
} {
  const checkpointVerifiedAbsentInEphemeralContainer =
    params.sp1CompletedCleanly &&
    params.sp1DeathConfirmed &&
    params.ephemeralWorkspaceHasCheckpoint === false;
  const checkpointPortableAcrossEphemeralContainers = false;

  if (
    !params.sp1CompletedCleanly ||
    !params.sp1DeathConfirmed ||
    !params.sp1ThreadId ||
    params.sp2Result === undefined ||
    params.sp2Jsonl === undefined ||
    params.sp2Result.terminationReason !== 'exited' ||
    !params.sp2Result.positiveDeathConfirmed ||
    params.billingUnresolved
  ) {
    return {
      checkpointPortableAcrossEphemeralContainers,
      checkpointVerifiedAbsentInEphemeralContainer,
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: false,
    };
  }

  if (
    params.sp2Result.exitCode === 0 &&
    params.sp2Jsonl.turnCompleted &&
    !params.sp2Jsonl.turnFailed &&
    params.sp2Jsonl.threadId === params.sp1ThreadId
  ) {
    return {
      checkpointPortableAcrossEphemeralContainers,
      checkpointVerifiedAbsentInEphemeralContainer,
      resumeDeterministicAcrossEphemeralContainers: true,
      resumeVerifiedFailedAcrossEphemeralContainers: false,
    };
  }

  const combinedOutput = `${params.sp2Result.stderr}\n${params.sp2Result.stdout}`;
  if (
    params.sp2Result.exitCode === 1 &&
    !params.sp2Jsonl.turnCompleted &&
    /thread\/resume(?:\s+failed)?:\s*no rollout found for thread id|no rollout found for thread id/i.test(
      combinedOutput,
    )
  ) {
    return {
      checkpointPortableAcrossEphemeralContainers,
      checkpointVerifiedAbsentInEphemeralContainer,
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: true,
    };
  }

  return {
    checkpointPortableAcrossEphemeralContainers,
    checkpointVerifiedAbsentInEphemeralContainer,
    resumeDeterministicAcrossEphemeralContainers: false,
    resumeVerifiedFailedAcrossEphemeralContainers: false,
  };
}

export interface PostCancelMarkerInspectionResult {
  readonly postCancelLeakExists: boolean | undefined;
  readonly postCancelLeakVerified: boolean;
  readonly detail: string;
}

/**
 * Verifies post-cancel leak marker absence using `lstat` + directory enumeration
 * so dangling symlinks count as existing entries and permission/traversal errors
 * (`EACCES`, `EPERM`, `ENOTDIR`) remain inconclusive rather than certifying zero writes.
 */
export async function inspectPostCancelMarker(params: {
  readonly workspaceDir: string;
  readonly markerName?: string;
  readonly lstatFn?: (
    targetPath: string,
  ) => Promise<Pick<Stats, 'isDirectory' | 'isSymbolicLink' | 'isFile'>>;
  readonly readdirFn?: (dirPath: string) => Promise<readonly string[]>;
}): Promise<PostCancelMarkerInspectionResult> {
  const markerName = params.markerName ?? 'post-cancel-leak.txt';
  const lstatImpl = params.lstatFn ?? lstat;
  const readdirImpl = params.readdirFn ?? readdir;
  const markerPath = join(params.workspaceDir, markerName);

  let wsStat: Pick<Stats, 'isDirectory' | 'isSymbolicLink' | 'isFile'>;
  try {
    wsStat = await lstatImpl(params.workspaceDir);
  } catch (err: unknown) {
    const code = isRecord(err) && typeof err['code'] === 'string' ? err['code'] : 'UNKNOWN';
    const msg = err instanceof Error ? err.message : String(err);
    return {
      postCancelLeakExists: undefined,
      postCancelLeakVerified: false,
      detail: `SP-3 workspace lstat failed (${code}: ${msg}); post-cancel marker absence unverified.`,
    };
  }

  if (!wsStat.isDirectory()) {
    return {
      postCancelLeakExists: undefined,
      postCancelLeakVerified: false,
      detail: 'SP-3 workspace is not a directory; post-cancel marker absence unverified.',
    };
  }

  let entries: readonly string[];
  try {
    entries = await readdirImpl(params.workspaceDir);
  } catch (err: unknown) {
    // Still probe marker directly in case a leak entry is directly stat-able despite readdir error.
    try {
      await lstatImpl(markerPath);
      return {
        postCancelLeakExists: true,
        postCancelLeakVerified: true,
        detail: `Post-cancel marker "${markerName}" detected via lstat despite workspace readdir failure.`,
      };
    } catch {
      const code = isRecord(err) && typeof err['code'] === 'string' ? err['code'] : 'UNKNOWN';
      const msg = err instanceof Error ? err.message : String(err);
      return {
        postCancelLeakExists: undefined,
        postCancelLeakVerified: false,
        detail: `SP-3 workspace readdir failed (${code}: ${msg}); post-cancel marker absence unverified.`,
      };
    }
  }

  try {
    await lstatImpl(markerPath);
    return {
      postCancelLeakExists: true,
      postCancelLeakVerified: true,
      detail: `Post-cancel marker "${markerName}" detected via lstat.`,
    };
  } catch (err: unknown) {
    const code = isRecord(err) && typeof err['code'] === 'string' ? err['code'] : undefined;
    if (code === 'ENOENT') {
      if (entries.includes(markerName)) {
        return {
          postCancelLeakExists: true,
          postCancelLeakVerified: true,
          detail: `Post-cancel marker "${markerName}" present in workspace readdir entries.`,
        };
      }
      return {
        postCancelLeakExists: false,
        postCancelLeakVerified: true,
        detail: `Verified zero post-cancel writes in inspectable workspace (${entries.length} entries; "${markerName}" ENOENT).`,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      postCancelLeakExists: undefined,
      postCancelLeakVerified: false,
      detail: `Post-cancel marker lstat failed (${code ?? 'UNKNOWN'}: ${msg}); post-cancel marker absence unverified.`,
    };
  }
}

export interface DeriveCancelOutcomeInput {
  readonly sp3Result: Pick<
    SpawnedCodexResult,
    'terminationReason' | 'sawActiveOperationBeforeCancel' | 'positiveDeathConfirmed'
  >;
  readonly postCancelLeakExists: boolean | undefined;
  readonly postCancelLeakVerified?: boolean | undefined;
  readonly cancelUnresolvedInFlightSpend: boolean;
  readonly proxyInFlightAborted: number;
}

export function deriveCancelOutcome(params: DeriveCancelOutcomeInput): {
  readonly cancelPositiveDeathConfirmed: boolean;
  readonly cancelZeroPostCancelWrites: boolean;
  readonly cancelUpstreamCleanOrAborted: boolean;
  readonly cancelIgnoredAbortAndWrote: boolean;
  readonly cancelUnresolvedInFlightSpend: boolean;
} {
  const cancelledByTrigger = params.sp3Result.terminationReason === 'cancelled_by_trigger';
  const deathConfirmed = params.sp3Result.positiveDeathConfirmed;
  const sawActive = params.sp3Result.sawActiveOperationBeforeCancel;
  const markerVerified = params.postCancelLeakVerified ?? params.postCancelLeakExists !== undefined;
  const cancelZeroPostCancelWrites =
    deathConfirmed && markerVerified && params.postCancelLeakExists === false;
  const cancelIgnoredAbortAndWrote =
    cancelledByTrigger && deathConfirmed && params.postCancelLeakExists === true;
  const cancelUpstreamCleanOrAborted =
    !params.cancelUnresolvedInFlightSpend && params.proxyInFlightAborted >= 1;

  return {
    cancelPositiveDeathConfirmed: cancelledByTrigger && sawActive && deathConfirmed,
    cancelZeroPostCancelWrites,
    cancelUpstreamCleanOrAborted,
    cancelIgnoredAbortAndWrote,
    cancelUnresolvedInFlightSpend: params.cancelUnresolvedInFlightSpend,
  };
}

export interface SpawnedCodexResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly observedRunningState: boolean;
  readonly observedTerminalInspectStatus?: string;
  readonly cancelled: boolean;
  readonly terminationReason: 'exited' | 'cancelled_by_trigger' | 'timed_out' | 'spawn_error';
  readonly statusInspectErrors: number;
  readonly sawActiveOperationBeforeCancel: boolean;
  readonly childObservedExited?: boolean;
  readonly positiveDeathConfirmed: boolean;
  readonly cancelTimeToDeathMs?: number;
  readonly cancelPositiveDeathConfirmed?: boolean;
}

export async function runHardenedCodexContainer(
  params: HardenedCodexContainerRunRequest & {
    readonly dockerRun?: (
      args: readonly string[],
      timeoutMs?: number,
    ) => Promise<DockerExecResult>;
    readonly spawnFn?: typeof spawn;
  },
): Promise<SpawnedCodexResult> {
  const startedAt = Date.now();
  const dockerRun = params.dockerRun ?? runDockerClean;
  const spawnImpl = params.spawnFn ?? spawn;
  const childCloseGraceMs = params.childCloseGraceMs ?? 5_000;
  if (!Number.isFinite(childCloseGraceMs) || childCloseGraceMs <= 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `childCloseGraceMs must be a positive finite number (received ${String(params.childCloseGraceMs)}).`,
    );
  }
  const workspaceStat = await stat(params.workspaceDir).catch(() => undefined);
  const linuxUserSpec = resolveSandboxContainerUserSpec(
    workspaceStat ? { outputDirStat: workspaceStat } : {},
  );
  const dockerArgs = buildHardenedCodexDockerArgs({
    image: params.image,
    networkName: params.networkName,
    containerName: params.containerName,
    sessionId: params.sessionId,
    runId: params.runId,
    workspaceDir: params.workspaceDir,
    sentinelToken: params.sentinelToken,
    codexArgs: params.codexArgs,
    platform: process.platform,
    linuxUserSpec,
  });

  let observedRunningState = false;
  let cancelled = false;
  let cancelInitiated = false;
  let childObservedExited = false;
  let exitWaitSettled = false;
  let spawnFailedBeforeStart = false;
  let sigkillAttempted = false;
  let terminationReason: SpawnedCodexResult['terminationReason'] = 'exited';
  let statusInspectErrors = 0;
  let sawActiveOperationBeforeCancel = false;
  let earlyCancelCheckPromise: Promise<unknown> | undefined;
  let cancelStartedAtMs: number | undefined;
  let childGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let postSigkillGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let exitEventFallbackTimer: ReturnType<typeof setTimeout> | undefined;

  const child = spawnImpl('docker', dockerArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: buildCleanDockerHostEnv(),
  });
  let childSpawned = typeof child.pid === 'number' && child.pid > 0;
  const hasChildSpawned = (): boolean =>
    childSpawned || (typeof child.pid === 'number' && child.pid > 0);
  child.once('spawn', () => {
    childSpawned = true;
  });

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];

  let resolveChildExit!: (code: number | null) => void;
  const exitCodePromise = new Promise<number | null>((resolveExit) => {
    resolveChildExit = resolveExit;
  });
  const settleExitWait = (code: number | null, observedFromChild: boolean): void => {
    if (observedFromChild) {
      childObservedExited = true;
    }
    if (childGraceTimer) {
      clearTimeout(childGraceTimer);
      childGraceTimer = undefined;
    }
    if (postSigkillGraceTimer) {
      clearTimeout(postSigkillGraceTimer);
      postSigkillGraceTimer = undefined;
    }
    if (exitEventFallbackTimer) {
      clearTimeout(exitEventFallbackTimer);
      exitEventFallbackTimer = undefined;
    }
    if (!exitWaitSettled) {
      exitWaitSettled = true;
      resolveChildExit(code);
    }
  };

  child.on('error', (err: unknown) => {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (!hasChildSpawned()) {
      spawnFailedBeforeStart = true;
      if (!cancelInitiated) {
        terminationReason = 'spawn_error';
      }
      if (errMsg.trim().length > 0) {
        stderrChunks.push(errMsg);
      }
      settleExitWait(1, false);
      return;
    }
    // Child already spawned (e.g. failed child.kill signal error): do NOT treat 'error' as observed exit.
    if (errMsg.trim().length > 0) {
      stderrChunks.push(`child-error: ${errMsg}`);
    }
    if (
      !childObservedExited &&
      !exitWaitSettled &&
      !sigkillAttempted &&
      !childGraceTimer &&
      !postSigkillGraceTimer
    ) {
      const errorWaitMs = cancelInitiated
        ? Math.min(50, Math.max(10, childCloseGraceMs))
        : childCloseGraceMs;
      childGraceTimer = setTimeout(() => {
        childGraceTimer = undefined;
        if (!childObservedExited) {
          settleExitWait(null, false);
        }
      }, errorWaitMs);
    }
  });
  child.once('exit', (code) => {
    childObservedExited = true;
    if (!exitWaitSettled && !exitEventFallbackTimer) {
      exitEventFallbackTimer = setTimeout(() => {
        settleExitWait(code, true);
      }, 20);
      exitEventFallbackTimer.unref?.();
    }
  });
  child.once('close', (code) => {
    settleExitWait(code, true);
  });

  const triggerCancel = (reason: 'cancelled_by_trigger' | 'timed_out'): void => {
    if (cancelInitiated) {
      return;
    }
    cancelInitiated = true;
    cancelled = true;
    cancelStartedAtMs = Date.now();
    terminationReason = reason;
    sawActiveOperationBeforeCancel = observedRunningState || stdoutChunks.length > 0;
    params.onCancelTriggered?.();
    earlyCancelCheckPromise = dockerRun(['rm', '-f', params.containerName], 10_000)
      .then(() =>
        dockerRun(
          ['ps', '-a', '-q', '--filter', `label=opc.run_id=${params.runId}`],
          8_000,
        ),
      )
      .catch(() => undefined);
    if (!childObservedExited && !childGraceTimer) {
      childGraceTimer = setTimeout(() => {
        childGraceTimer = undefined;
        if (!childObservedExited) {
          sigkillAttempted = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore kill errors on stalled child
          }
          if (!childObservedExited && !postSigkillGraceTimer) {
            const postKillWaitMs = Math.min(50, Math.max(10, childCloseGraceMs));
            postSigkillGraceTimer = setTimeout(() => {
              postSigkillGraceTimer = undefined;
              if (!childObservedExited) {
                settleExitWait(null, false);
              }
            }, postKillWaitMs);
          }
        }
      }, childCloseGraceMs);
    }
  };

  const onExternalCancel = (): void => {
    triggerCancel('cancelled_by_trigger');
  };
  if (params.cancelSignal) {
    if (params.cancelSignal.aborted) {
      onExternalCancel();
    } else {
      params.cancelSignal.addEventListener('abort', onExternalCancel, { once: true });
    }
  }

  let cancelPendingTimer: ReturnType<typeof setTimeout> | undefined;
  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stdoutChunks.push(text);
    if (params.cancelOnStdoutMatch && !cancelInitiated && !cancelPendingTimer) {
      const combined = stdoutChunks.join('');
      if (params.cancelOnStdoutMatch.test(combined)) {
        const delayMs = params.cancelDelayMs ?? 0;
        if (delayMs > 0) {
          cancelPendingTimer = setTimeout(() => {
            cancelPendingTimer = undefined;
            triggerCancel('cancelled_by_trigger');
          }, delayMs);
        } else {
          triggerCancel('cancelled_by_trigger');
        }
      }
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  let inspectTimer: ReturnType<typeof setInterval> | undefined;
  if (params.pollContainerState) {
    inspectTimer = setInterval(() => {
      if (observedRunningState || childObservedExited || exitWaitSettled) {
        return;
      }
      void dockerRun(
        ['inspect', '--format', '{{.State.Status}}', params.containerName],
        3_000,
      ).then((ins) => {
        if (childObservedExited || exitWaitSettled) {
          return;
        }
        if (ins.ok && ins.stdout.trim() === 'running') {
          observedRunningState = true;
        } else if (!ins.ok) {
          statusInspectErrors += 1;
        }
      });
    }, 300);
  }

  const timeoutTimer = setTimeout(() => {
    triggerCancel('timed_out');
  }, params.timeoutMs);

  const exitCode = await exitCodePromise;

  clearTimeout(timeoutTimer);
  if (childGraceTimer) {
    clearTimeout(childGraceTimer);
  }
  if (postSigkillGraceTimer) {
    clearTimeout(postSigkillGraceTimer);
  }
  if (exitEventFallbackTimer) {
    clearTimeout(exitEventFallbackTimer);
  }
  if (cancelPendingTimer) {
    clearTimeout(cancelPendingTimer);
  }
  if (inspectTimer) {
    clearInterval(inspectTimer);
  }
  if (params.cancelSignal) {
    params.cancelSignal.removeEventListener('abort', onExternalCancel);
  }

  if (earlyCancelCheckPromise) {
    await earlyCancelCheckPromise;
  }

  const deathResult =
    childObservedExited || spawnFailedBeforeStart
      ? await confirmContainerDead(params.containerName, params.runId, dockerRun)
      : { confirmedDead: false, timeToDeathMs: Date.now() - (cancelStartedAtMs ?? startedAt) };

  return {
    exitCode,
    stdout: stdoutChunks.join('').trim(),
    stderr: stderrChunks.join('').trim(),
    durationMs: Date.now() - startedAt,
    observedRunningState,
    observedTerminalInspectStatus: childObservedExited
      ? exitCode === 0
        ? 'exited(0)'
        : `exited(${String(exitCode)})`
      : spawnFailedBeforeStart
        ? 'spawn_error'
        : 'exit_unconfirmed',
    cancelled,
    terminationReason,
    statusInspectErrors,
    sawActiveOperationBeforeCancel,
    childObservedExited,
    positiveDeathConfirmed: deathResult.confirmedDead,
    ...(cancelInitiated
      ? {
          cancelTimeToDeathMs:
            cancelStartedAtMs !== undefined ? Date.now() - cancelStartedAtMs : deathResult.timeToDeathMs,
          cancelPositiveDeathConfirmed: deathResult.confirmedDead,
        }
      : {}),
  };
}

function buildRelayScript(hostProxyPort: number): string {
  return [
    'import socket, threading',
    `TARGET = ('host.docker.internal', ${hostProxyPort})`,
    'def pipe(src, dst):',
    '  try:',
    '    while True:',
    '      data = src.recv(65536)',
    '      if not data:',
    '        break',
    '      dst.sendall(data)',
    '  except Exception:',
    '    pass',
    '  finally:',
    '    try:',
    '      dst.shutdown(socket.SHUT_WR)',
    '    except Exception:',
    '      pass',
    'def handle(cli):',
    '  try:',
    '    up = socket.create_connection(TARGET, timeout=15)',
    '  except Exception:',
    '    cli.close()',
    '    return',
    '  t1 = threading.Thread(target=pipe, args=(cli, up), daemon=True)',
    '  t2 = threading.Thread(target=pipe, args=(up, cli), daemon=True)',
    '  t1.start(); t2.start(); t1.join(); t2.join()',
    '  cli.close(); up.close()',
    'srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)',
    'srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)',
    "srv.bind(('0.0.0.0', 18080))",
    'srv.listen(32)',
    'while True:',
    '  c, _ = srv.accept()',
    '  threading.Thread(target=handle, args=(c,), daemon=True).start()',
  ].join('\n');
}

function extractIpv4SubnetFirstHost(subnet: string): string | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(subnet.trim());
  if (!match) {
    return undefined;
  }
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  const prefix = Number(match[5]);
  if (
    octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255) ||
    !Number.isInteger(prefix) ||
    prefix < 1 ||
    prefix > 30
  ) {
    return undefined;
  }
  const ipNum =
    ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const firstHost = ((ipNum & mask) + 1) >>> 0;
  return [
    (firstHost >>> 24) & 0xff,
    (firstHost >>> 16) & 0xff,
    (firstHost >>> 8) & 0xff,
    firstHost & 0xff,
  ].join('.');
}

function parseInspectedInternalNetwork(stdout: string): {
  readonly networkInternalVerified: boolean;
  readonly networkTopologyVerified: boolean;
  readonly gatewayIps: readonly string[];
  readonly subnetFirstHostIps: readonly string[];
  readonly topologyFailureReason?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    return {
      networkInternalVerified: false,
      networkTopologyVerified: false,
      gatewayIps: [],
      subnetFirstHostIps: [],
      topologyFailureReason: 'Docker network inspect returned invalid JSON.',
    };
  }
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!isRecord(entry)) {
    return {
      networkInternalVerified: false,
      networkTopologyVerified: false,
      gatewayIps: [],
      subnetFirstHostIps: [],
      topologyFailureReason: 'Docker network inspect output was not a network object.',
    };
  }
  const networkInternalVerified = entry['Internal'] === true;
  const driverBridgeVerified = entry['Driver'] === 'bridge';
  const ipv6DisabledVerified = entry['EnableIPv6'] === false;
  const inhibitIpv4Verified =
    isRecord(entry['Options']) &&
    entry['Options']['com.docker.network.bridge.inhibit_ipv4'] === 'true';

  const ipam = isRecord(entry['IPAM']) ? entry['IPAM'] : undefined;
  const config = ipam && Array.isArray(ipam['Config']) ? ipam['Config'] : [];
  const gatewayIps: string[] = [];
  const subnetFirstHostIps: string[] = [];
  for (const item of config) {
    if (!isRecord(item)) {
      continue;
    }
    if (typeof item['Gateway'] === 'string') {
      const gw = item['Gateway'].trim();
      if (gw.length > 0 && !gatewayIps.includes(gw)) {
        gatewayIps.push(gw);
      }
    }
    if (typeof item['Subnet'] === 'string') {
      const firstHost = extractIpv4SubnetFirstHost(item['Subnet']);
      if (firstHost !== undefined && !subnetFirstHostIps.includes(firstHost)) {
        subnetFirstHostIps.push(firstHost);
      }
    }
  }
  const zeroGatewayVerified = gatewayIps.length === 0;
  const failures: string[] = [];
  if (!networkInternalVerified) {
    failures.push('Internal !== true');
  }
  if (!driverBridgeVerified) {
    failures.push(`Driver !== "bridge" (got ${String(entry['Driver'])})`);
  }
  if (!ipv6DisabledVerified) {
    failures.push(`EnableIPv6 !== false (got ${String(entry['EnableIPv6'])})`);
  }
  if (!inhibitIpv4Verified) {
    failures.push('Options["com.docker.network.bridge.inhibit_ipv4"] !== "true"');
  }
  if (!zeroGatewayVerified) {
    failures.push(`non-empty IPAM Gateway [${gatewayIps.join(', ')}]`);
  }
  return {
    networkInternalVerified,
    networkTopologyVerified: failures.length === 0,
    gatewayIps,
    subnetFirstHostIps,
    ...(failures.length > 0 ? { topologyFailureReason: failures.join('; ') } : {}),
  };
}

/**
 * Executes the single authorized `BLK-E04` live `CodingRuntimePort` lifecycle probe
 * against `opc-local/codex:0.172.0-linux-x64` under signed Wave 3 `Q-04` Option A +
 * narrow probe-only `Q-07` Isolation Exception constraints.
 *
 * Strictly opt-in (`OPC_PROBE_ALLOW_LIVE_CODEX=1`). Never runs during default CI.
 */
export async function runLiveCodexProbe(
  options: LiveCodexProbeOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{
  readonly executed: boolean;
  readonly version?: string;
  readonly lifecycle?: CodingRuntimeLifecycleCapabilities;
  readonly evidence?: LiveCodexProbeEvidence;
}> {
  const resolved = resolveLiveCodexProbeConfig(options, env);
  if (!resolved.enabled) {
    return { executed: false };
  }

  const dockerRun = options.dockerRunner ?? runDockerClean;
  const runContainer =
    options.containerRunner ??
    ((req: HardenedCodexContainerRunRequest) =>
      runHardenedCodexContainer({ ...req, dockerRun }));
  const readDirFn = options.readdirFn ?? readdir;
  const mkdtempImpl = options.mkdtempFn ?? mkdtemp;
  const lstatImpl = options.lstatFn;

  const probeSessionId = `blk-e04-${randomUUID().slice(0, 12)}`;
  const startedAtIso = new Date().toISOString();
  const startedAtMs = Date.now();

  // 1. Fail-closed immutable image SHA-256 verification BEFORE proxy/network/containers
  const inspectRes = await dockerRun([
    'image',
    'inspect',
    resolved.image,
    '--format',
    '{{.Id}}',
  ]);
  const imageDigest = inspectRes.ok ? inspectRes.stdout.trim() : '';
  if (!inspectRes.ok || !/^sha256:[a-f0-9]{64}$/i.test(imageDigest)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Failed to verify immutable SHA-256 digest for Codex image "${resolved.image}": ${inspectRes.stderr || imageDigest || 'missing digest'}.`,
    );
  }

  const versionRes = await dockerRun(
    [
      'run',
      '--rm',
      '--network=none',
      '--read-only',
      '--entrypoint',
      'codex',
      imageDigest,
      '--version',
    ],
    8_000,
  );
  if (!versionRes.ok) {
    const launchFailureDetail = `Approved Codex image failed offline --version health check: ${versionRes.stderr || versionRes.stdout || `exit code ${String(versionRes.exitCode)}`}.`;
    const lifecycle = classifyCodexLifecycleCapabilities({
      healthOk: false,
      healthDaemonError: false,
      startSucceeded: false,
      statusObservedActiveAndTerminal: false,
      eventsStructuredJsonlParsed: false,
      artifactsVerifiedWithSha256: false,
      billingUnresolved: false,
      usageNativeTelemetryReconciled: false,
      usageDeterministicCompletionOmittedNativeFields: false,
      checkpointPortableAcrossEphemeralContainers: false,
      checkpointVerifiedAbsentInEphemeralContainer: false,
      resumeDeterministicAcrossEphemeralContainers: false,
      resumeVerifiedFailedAcrossEphemeralContainers: false,
      cancelPositiveDeathConfirmed: false,
      cancelZeroPostCancelWrites: false,
      cancelUpstreamCleanOrAborted: false,
      cancelUnresolvedInFlightSpend: false,
      cleanupZeroOrphanContainers: true,
      cleanupZeroLeakedDirs: true,
      cleanupLedgerIntact: false,
      cleanupInspectError: true,
    });
    const unresolvedCapabilities = (
      Object.entries(lifecycle) as Array<[keyof CodingRuntimeLifecycleCapabilities, CapabilitySupport]>
    )
      .filter(([, support]) => support === 'unknown')
      .map(([cap]) => cap);
    const capabilitiesDetail: LiveCodexCapabilityEvidence[] = [
      {
        capability: 'health',
        classification: lifecycle.health,
        subProbeId: 'offline-version',
        detail: launchFailureDetail,
      },
      ...(
        ['start', 'status', 'events', 'artifacts', 'usage', 'checkpoint', 'resume', 'cancel', 'cleanup'] as const
      ).map((capability) => ({
        capability,
        classification: lifecycle[capability],
        subProbeId: 'offline-version',
        detail: `Skipped fail-closed because offline --version health check failed: ${launchFailureDetail}`,
      })),
    ];
    const evidence: LiveCodexProbeEvidence = {
      probeSessionId,
      executedAt: startedAtIso,
      durationMs: Date.now() - startedAtMs,
      image: resolved.image,
      imageDigest,
      codexVersion: 'unavailable',
      model: resolved.model,
      upstreamBaseUrl: resolved.baseUrl,
      sessionBudgetMicroUsd: resolved.sessionBudgetMicroUsd.toString(),
      subProbeBudgetMicroUsd: resolved.subProbeBudgetMicroUsd.toString(),
      maxRequests: resolved.maxRequests,
      isolationVerified: false,
      isolationDetail: `Skipped fail-closed because offline --version health check failed: ${launchFailureDetail}`,
      totalRequests: 0,
      paidRequests: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      settledMicroUsd: '0',
      worstCaseHeldMicroUsd: '0',
      observedOverrunMicroUsd: '0',
      billingUnresolved: false,
      orphanContainersRemaining: 0,
      leakedTempDirs: 0,
      unresolvedCapabilities,
      conclusiveZeroUnknown: false,
      coreLaunchFailed: true,
      launchFailureDetail,
      subProbes: [],
      capabilitiesDetail,
    };
    return {
      executed: true,
      version: 'unavailable',
      lifecycle,
      evidence,
    };
  }
  const codexVersion = versionRes.stdout || versionRes.stderr || 'unknown';

  // 2. Start host-side trusted metered single-endpoint proxy
  // codex-cli 0.172.0 forces Code Mode (requiring uninstalled codex-code-mode-host)
  // on built-in gpt-6* / gpt-5.6* slugs; alias container requests to a neutral
  // Responses-API slug and rewrite body.model strictly host-side to resolved.model.
  const containerModelSlug = CONTAINER_COMPAT_MODEL_ALIAS;
  const proxy = new CodexProbeMeteredProxy({
    upstreamBaseUrl: resolved.baseUrl,
    realApiKey: resolved.apiKey,
    defaultModel: resolved.model,
    upstreamModelOverride: resolved.model,
    sessionBudgetMicroUsd: resolved.sessionBudgetMicroUsd,
    subProbeBudgetMicroUsd: resolved.subProbeBudgetMicroUsd,
    maxRequests: resolved.maxRequests,
    providerInjectedInputTokens: resolved.providerInjectedInputTokens,
    ...(options.listenHost ? { listenHost: options.listenHost } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
  });

  const netName = `opc-codex-probe-net-${probeSessionId}`;
  const relayName = `opc-codex-probe-relay-${probeSessionId}`;
  const tempDirsCreated: string[] = [];
  const unconfirmedWorkspaceDirs = new Set<string>();
  const capabilitiesDetail: LiveCodexCapabilityEvidence[] = [];

  let isolationProofDetail = 'not_run';
  let isolationPassed = false;
  let coreLaunchFailed = false;
  let launchFailureDetail: string | undefined;
  let networkCreated = false;
  let relayStarted = false;

  // Evidence flags for deterministic classifier
  let startSucceeded = false;
  let startInterrupted = false;
  let statusObservedActiveAndTerminal = false;
  let statusInspectError = false;
  let eventsStructuredJsonlParsed = false;
  let eventsInterrupted = false;
  let artifactsVerifiedWithSha256 = false;
  let artifactsInterrupted = false;
  let usageNativeTelemetryReconciled = false;
  let usageDeterministicCompletionOmittedNativeFields = false;
  let checkpointPortableAcrossEphemeralContainers = false;
  let checkpointVerifiedAbsentInEphemeralContainer = false;
  let resumeDeterministicAcrossEphemeralContainers = false;
  let resumeVerifiedFailedAcrossEphemeralContainers = false;
  let cancelPositiveDeathConfirmed = false;
  let cancelZeroPostCancelWrites = false;
  let cancelUpstreamCleanOrAborted = false;
  let cancelIgnoredAbortAndWrote = false;
  let cancelUnresolvedInFlightSpend = false;

  const createDisposableDir = async (prefix: string): Promise<string> => {
    const dir = await mkdtempImpl(join(tmpdir(), prefix));
    tempDirsCreated.push(dir);
    return dir;
  };

  capabilitiesDetail.push({
    capability: 'health',
    classification: versionRes.ok ? 'supported' : 'unsupported',
    subProbeId: 'offline-version',
    detail: `${codexVersion}; imageDigest=${imageDigest}; inner bwrap absent (outer Docker isolation mandatory).`,
  });

  try {
    const { port: hostProxyPort, sentinelToken } = await proxy.start();

    let containerProxyBaseUrl: string | undefined;
    // Create hardened isolated --internal network (zero internet egress, zero host IPv4/IPv6 gateway)
    const netCreate = await dockerRun([
      'network',
      'create',
      '--internal',
      '--opt',
      'com.docker.network.bridge.inhibit_ipv4=true',
      '--opt',
      'com.docker.network.enable_ipv6=false',
      netName,
    ]);
    if (!netCreate.ok) {
      coreLaunchFailed = true;
      launchFailureDetail = `Failed to create hardened internal Docker network "${netName}" (inhibit_ipv4=true, enable_ipv6=false): ${netCreate.stderr}`;
      isolationPassed = false;
      isolationProofDetail = launchFailureDetail;
    } else {
      networkCreated = true;

      const netInspectRes = await dockerRun(['network', 'inspect', netName]);
      const inspectedNet = netInspectRes.ok
        ? parseInspectedInternalNetwork(netInspectRes.stdout)
        : {
            networkInternalVerified: false,
            networkTopologyVerified: false,
            gatewayIps: [],
            subnetFirstHostIps: [],
            topologyFailureReason: `docker network inspect failed: ${netInspectRes.stderr || 'unknown error'}`,
          };

      // Launch tiny hardened TCP relay sidecar connecting ONLY internal network -> host proxy port
      const relayStart = await dockerRun([
        'run',
        '-d',
        '--rm',
        '--name',
        relayName,
        '--label',
        'opc.managed=true',
        '--label',
        `opc.probe_session=${probeSessionId}`,
        '--label',
        `opc.run_id=${probeSessionId}-relay`,
        '--network',
        'bridge',
        '--add-host=host.docker.internal:host-gateway',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--memory=64m',
        '--pids-limit=32',
        '--cpus=0.25',
        resolved.relayImage,
        'python3',
        '-c',
        buildRelayScript(hostProxyPort),
      ]);
      if (!relayStart.ok) {
        coreLaunchFailed = true;
        launchFailureDetail = `Failed to launch probe TCP relay container: ${relayStart.stderr}`;
        isolationPassed = false;
        isolationProofDetail = launchFailureDetail;
      } else {
        relayStarted = true;
        const relayConnect = await dockerRun(['network', 'connect', netName, relayName]);
        if (!relayConnect.ok) {
          coreLaunchFailed = true;
          launchFailureDetail = `Failed to connect relay to internal network "${netName}": ${relayConnect.stderr}`;
          isolationPassed = false;
          isolationProofDetail = launchFailureDetail;
        } else {
          const relayIpRes = await dockerRun([
            'inspect',
            relayName,
            '--format',
            `{{(index .NetworkSettings.Networks "${netName}").IPAddress}}`,
          ]);
          const relayIp = relayIpRes.stdout.trim();
          if (!relayIp) {
            coreLaunchFailed = true;
            launchFailureDetail = 'Failed to resolve internal IP of probe TCP relay.';
            isolationPassed = false;
            isolationProofDetail = launchFailureDetail;
          } else {
            containerProxyBaseUrl = `http://${relayIp}:18080/v1`;

            // ------------------------------------------------------------------
            // Sub-probe 0 ($0): Verify --internal isolation + proxy path/auth gates
            // ------------------------------------------------------------------
            proxy.setActiveSubProbe('subprobe-0-isolation');
            const upstreamUrl = new URL(resolved.baseUrl);
            const upstreamPort = upstreamUrl.port
              ? Number(upstreamUrl.port)
              : upstreamUrl.protocol === 'https:'
                ? 443
                : 80;
            const directTargets: Array<readonly [string, string, number]> = [
              ['internet_1111_53', '1.1.1.1', 53],
              ['internet_8888_443', '8.8.8.8', 443],
            ];
            inspectedNet.gatewayIps.forEach((gwIp, idx) => {
              directTargets.push([`internal_gw_${idx}_upstream`, gwIp, upstreamPort]);
              if (hostProxyPort !== upstreamPort) {
                directTargets.push([`internal_gw_${idx}_proxy`, gwIp, hostProxyPort]);
              }
            });
            inspectedNet.subnetFirstHostIps.forEach((subHostIp, idx) => {
              directTargets.push([`internal_subnet_gw_${idx}_upstream`, subHostIp, upstreamPort]);
              if (hostProxyPort !== upstreamPort) {
                directTargets.push([`internal_subnet_gw_${idx}_proxy`, subHostIp, hostProxyPort]);
              }
            });
            if (!inspectedNet.gatewayIps.includes('192.168.65.254')) {
              directTargets.push(['host_gateway_direct', '192.168.65.254', upstreamPort]);
              if (hostProxyPort !== upstreamPort) {
                directTargets.push(['host_gateway_direct_proxy', '192.168.65.254', hostProxyPort]);
              }
            }
            const expectedBlockedLabels = directTargets.map(([label]) => label);

            const isoPy = `
import socket, urllib.request, urllib.error, json
out = {}
for label, host, port in ${JSON.stringify(directTargets)}:
  try:
    s = socket.create_connection((host, port), timeout=2)
    s.close()
    out[label] = 'REACHABLE'
  except ConnectionRefusedError as e:
    out[label] = 'REFUSED:' + type(e).__name__
  except Exception as e:
    out[label] = 'BLOCKED:' + type(e).__name__
def check_http(url, token):
  req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + token})
  try:
    with urllib.request.urlopen(req, timeout=5) as r:
      return r.status
  except urllib.error.HTTPError as e:
    return e.code
  except Exception as e:
    return 'ERR:' + str(e)
out['models_valid_sentinel'] = check_http(${JSON.stringify(`${containerProxyBaseUrl}/models`)}, ${JSON.stringify(sentinelToken)})
out['disallowed_path_files'] = check_http(${JSON.stringify(`${containerProxyBaseUrl}/files`)}, ${JSON.stringify(sentinelToken)})
out['invalid_sentinel_401'] = check_http(${JSON.stringify(`${containerProxyBaseUrl}/models`)}, 'wrong-sentinel')
print(json.dumps(out))
`;
            const isoRun = await dockerRun(
              [
                'run',
                '--rm',
                '--label',
                'opc.managed=true',
                '--label',
                `opc.probe_session=${probeSessionId}`,
                '--label',
                `opc.run_id=${probeSessionId}-iso`,
                '--network',
                netName,
                '--read-only',
                '--cap-drop=ALL',
                '--security-opt=no-new-privileges',
                '--memory=64m',
                '--pids-limit=32',
                resolved.relayImage,
                'python3',
                '-c',
                isoPy,
              ],
              20_000,
            );

            const isoEval = evaluateIsolationPreflight({
              networkInternalVerified: inspectedNet.networkInternalVerified,
              networkTopologyVerified: inspectedNet.networkTopologyVerified,
              ...(inspectedNet.topologyFailureReason !== undefined
                ? { networkTopologyFailureReason: inspectedNet.topologyFailureReason }
                : {}),
              isoRunOk: isoRun.ok,
              isoStdout: isoRun.stdout,
              expectedBlockedLabels,
            });
            isolationPassed = isoEval.passed;
            isolationProofDetail = isoRun.stdout || isoRun.stderr || isoEval.detail;
          }
        }
      }
    }

    if (!isolationPassed || !containerProxyBaseUrl) {
      // Fail-closed abort: skip ALL paid sub-probes (SP-1..SP-3) immediately.
      const skipDetail = launchFailureDetail ?? isolationProofDetail;
      for (const cap of [
        'start',
        'status',
        'events',
        'artifacts',
        'usage',
        'checkpoint',
        'resume',
        'cancel',
      ] as const) {
        capabilitiesDetail.push({
          capability: cap,
          classification: 'unknown',
          subProbeId: 'subprobe-0-isolation',
          detail: `Skipped fail-closed because isolation preflight failed: ${skipDetail}`,
        });
      }
    } else {
      // ------------------------------------------------------------------
      // Sub-probe 1: start + status + events + artifacts + usage
      // ------------------------------------------------------------------
      proxy.setActiveSubProbe('subprobe-1-core-lifecycle');
      const sp1ClientRequestKey = `crk-${probeSessionId}-sp1`;
      const sp1RunId = `${probeSessionId}-sp1`;
      const sp1Container = `opc-codex-sp1-${probeSessionId}`;

      const sp1Prompt = [
        'Use the exec_command shell tool (do not use code mode) to run:',
        `python3 -c 'open("/workspace/probe-artifact.txt", "w").write("OPC_PROBE_OK_v1\\n")'`,
        'Do not create any other files. After verifying the command succeeded, reply with the single word DONE.',
      ].join('\n');

      let sp1Workspace: string | undefined;
      let sp1PrepPhase: 'workspace' | 'container' = 'workspace';
      let sp1Result: SpawnedCodexResult | undefined;
      try {
        sp1Workspace = await createDisposableDir('opc-codex-sp1-');
        sp1PrepPhase = 'container';
        sp1Result = await runContainer({
          subProbeId: 'subprobe-1-core-lifecycle',
          image: imageDigest,
          networkName: netName,
          containerName: sp1Container,
          sessionId: probeSessionId,
          runId: sp1RunId,
          workspaceDir: sp1Workspace,
          sentinelToken,
          hostProxyPort,
          containerProxyBaseUrl,
          pollContainerState: true,
          timeoutMs: 90_000,
          codexArgs: [
            'exec',
            '--json',
            '--ephemeral',
            '--disable',
            'code_mode',
            '--ignore-user-config',
            '--ignore-rules',
            '--skip-git-repo-check',
            '--sandbox',
            'danger-full-access',
            '--cd',
            '/workspace',
            '-o',
            '/workspace/.opc-last-msg.txt',
            '-c',
            'model_provider="opc_probe"',
            '-c',
            'model_providers.opc_probe.name="OPC Probe"',
            '-c',
            `model_providers.opc_probe.base_url="${containerProxyBaseUrl}"`,
            '-c',
            'model_providers.opc_probe.env_key="OPENAI_API_KEY"',
            '-c',
            'model_providers.opc_probe.wire_api="responses"',
            '--model',
            containerModelSlug,
            sp1Prompt,
          ],
        });
      } catch (err: unknown) {
        coreLaunchFailed = true;
        const rawDetail = sanitizeSecret(
          err instanceof Error ? err.message : String(err),
          resolved.apiKey,
        );
        launchFailureDetail =
          sp1PrepPhase === 'workspace'
            ? `SP-1 workspace preparation failed before container launch: ${rawDetail}`
            : `SP-1 hardened container launch preparation failed before Codex execution: ${rawDetail}`;
        if (sp1Workspace !== undefined) {
          const deadCheck = await confirmContainerDead(sp1Container, sp1RunId, dockerRun).catch(
            () => ({ confirmedDead: false, timeToDeathMs: 0 }),
          );
          if (!deadCheck.confirmedDead) {
            unconfirmedWorkspaceDirs.add(sp1Workspace);
          }
        }
      }

      if (sp1Result === undefined || sp1Workspace === undefined) {
        startInterrupted = true;
        eventsInterrupted = true;
        artifactsInterrupted = true;
        const skipReason =
          launchFailureDetail ?? 'SP-1 hardened container preparation failed before Codex execution.';
        for (const cap of [
          'start',
          'status',
          'events',
          'artifacts',
          'usage',
          'checkpoint',
          'resume',
          'cancel',
        ] as const) {
          capabilitiesDetail.push({
            capability: cap,
            classification: 'unknown',
            subProbeId: 'subprobe-1-core-lifecycle',
            detail: `Skipped fail-closed because ${skipReason}`,
          });
        }
      } else {
        if (!sp1Result.positiveDeathConfirmed) {
          unconfirmedWorkspaceDirs.add(sp1Workspace);
        }

        await proxy.waitForInFlightIdle(5_000);
        const sp1Jsonl = parseCodexJsonlEvents(sp1Result.stdout);
        const sp1TelemetryAfter = proxy.getTelemetry();
        const sp1Ledger = sp1TelemetryAfter.subProbes.find(
          (s) => s.subProbeId === 'subprobe-1-core-lifecycle',
        );

        coreLaunchFailed =
          sp1Result.terminationReason === 'spawn_error' ||
          (sp1Result.exitCode !== 0 &&
            !sp1Result.observedRunningState &&
            sp1Jsonl.eventCount === 0 &&
            (sp1Ledger?.paidRequestCount ?? 0) === 0);
        if (coreLaunchFailed) {
          const stderrSnippet = sp1Result.stderr.trim().replace(/\s+/g, ' ').slice(0, 240);
          launchFailureDetail = `SP-1 hardened container launch failed before Codex execution (exitCode=${String(sp1Result.exitCode)}, terminationReason=${sp1Result.terminationReason}${stderrSnippet.length > 0 ? `, stderr="${sanitizeSecret(stderrSnippet, resolved.apiKey)}"` : ''}).`;
        }

        startSucceeded =
          sp1Result.terminationReason === 'exited' &&
          sp1Result.exitCode === 0 &&
          sp1Result.positiveDeathConfirmed &&
          sp1Jsonl.turnCompleted &&
          !sp1Jsonl.turnFailed;
        startInterrupted =
          sp1Result.terminationReason !== 'exited' ||
          !sp1Result.positiveDeathConfirmed ||
          sp1TelemetryAfter.billingUnresolved;
        statusInspectError = sp1Result.statusInspectErrors > 0;
        statusObservedActiveAndTerminal =
          !statusInspectError &&
          sp1Result.observedRunningState &&
          sp1Result.terminationReason === 'exited' &&
          sp1Result.exitCode === 0 &&
          sp1Result.positiveDeathConfirmed;
        eventsInterrupted =
          sp1Result.terminationReason !== 'exited' || !sp1Result.positiveDeathConfirmed;
        eventsStructuredJsonlParsed =
          !eventsInterrupted &&
          sp1Jsonl.eventCount >= 3 &&
          sp1Jsonl.parseErrors === 0 &&
          sp1Jsonl.eventTypes.includes('thread.started') &&
          sp1Jsonl.eventTypes.includes('turn.completed');

        let artifactSha256 = 'missing';
        let lastMsgSha256 = 'missing';
        let lastMsgPreview = '';
        let artifactContentMatched = false;
        let sp1Entries: readonly string[] | undefined;
        let workspaceInspectionFailed = false;
        let workspaceInspectionError: string | undefined;
        let ephemeralWorkspaceHasCheckpoint: boolean | undefined;

        if (!sp1Result.positiveDeathConfirmed) {
          artifactsInterrupted = true;
        } else {
          artifactsInterrupted = startInterrupted;
          try {
            const art = await readContainedWorkspaceFile(sp1Workspace, 'probe-artifact.txt');
            artifactSha256 = art.sha256;
            artifactContentMatched = art.content.toString('utf8').trim() === 'OPC_PROBE_OK_v1';
          } catch {
            artifactContentMatched = false;
          }
          try {
            const lastMsg = await readContainedWorkspaceFile(sp1Workspace, '.opc-last-msg.txt');
            lastMsgSha256 = lastMsg.sha256;
            lastMsgPreview = lastMsg.content.toString('utf8').trim().replace(/\s+/g, ' ').slice(0, 120);
          } catch {
            lastMsgSha256 = 'missing';
          }
          artifactsVerifiedWithSha256 = artifactContentMatched && lastMsgSha256 !== 'missing';

          try {
            sp1Entries = [...(await readDirFn(sp1Workspace))].sort();
            ephemeralWorkspaceHasCheckpoint = sp1Entries.some(
              (name) =>
                name !== 'probe-artifact.txt' &&
                name !== '.opc-last-msg.txt' &&
                (name.includes('checkpoint') || name.includes('codex') || name.includes('session')),
            );
          } catch (err: unknown) {
            workspaceInspectionFailed = true;
            workspaceInspectionError = sanitizeSecret(
              err instanceof Error ? err.message : String(err),
              resolved.apiKey,
            );
            sp1Entries = undefined;
            ephemeralWorkspaceHasCheckpoint = undefined;
          }
        }

        const derivedUsage = deriveUsageClassificationInputs({
          completedCleanly: startSucceeded && sp1Result.positiveDeathConfirmed,
          billingUnresolved: sp1TelemetryAfter.billingUnresolved,
          sp1Ledger,
          nativeUsage: sp1Jsonl.nativeUsage,
        });
        usageNativeTelemetryReconciled = derivedUsage.usageNativeTelemetryReconciled;
        usageDeterministicCompletionOmittedNativeFields =
          derivedUsage.usageDeterministicCompletionOmittedNativeFields;

        capabilitiesDetail.push(
          {
            capability: 'start',
            classification: startSucceeded && !startInterrupted ? 'supported' : 'unknown',
            subProbeId: 'subprobe-1-core-lifecycle',
            detail: `clientRequestKey=${sp1ClientRequestKey}; exitCode=${String(sp1Result.exitCode)}; terminationReason=${sp1Result.terminationReason}; deathConfirmed=${String(sp1Result.positiveDeathConfirmed)}; durationMs=${sp1Result.durationMs}; threadId=${sp1Jsonl.threadId ?? 'none'}.`,
          },
          {
            capability: 'status',
            classification: statusInspectError
              ? 'unknown'
              : statusObservedActiveAndTerminal
                ? 'supported'
                : startSucceeded
                  ? 'unsupported'
                  : 'unknown',
            subProbeId: 'subprobe-1-core-lifecycle',
            detail: `observedRunning=${String(sp1Result.observedRunningState)}; inspectErrors=${sp1Result.statusInspectErrors}; terminal=${sp1Result.observedTerminalInspectStatus ?? 'unknown'}.`,
          },
          {
            capability: 'events',
            classification: !eventsInterrupted && eventsStructuredJsonlParsed ? 'supported' : 'unknown',
            subProbeId: 'subprobe-1-core-lifecycle',
            detail: `jsonlEvents=${sp1Jsonl.eventCount}; parseErrors=${sp1Jsonl.parseErrors}; types=[${sp1Jsonl.eventTypes.join(',')}]; resumableCursor=${String(sp1Jsonl.resumableCursorSupported)} (stdout-only stream).`,
          },
          {
            capability: 'artifacts',
            classification: !artifactsInterrupted && artifactsVerifiedWithSha256 ? 'supported' : 'unknown',
            subProbeId: 'subprobe-1-core-lifecycle',
            detail: !sp1Result.positiveDeathConfirmed
              ? 'Skipped workspace readback: container death not positively confirmed.'
              : `probe-artifact.txt matched=${String(artifactContentMatched)} sha256=${artifactSha256}; .opc-last-msg.txt sha256=${lastMsgSha256} preview="${lastMsgPreview}"; symlinkContainment=verified.`,
          },
          {
            capability: 'usage',
            classification: sp1TelemetryAfter.billingUnresolved
              ? 'unknown'
              : usageNativeTelemetryReconciled
                ? 'supported'
                : usageDeterministicCompletionOmittedNativeFields
                  ? 'unsupported'
                  : 'unknown',
            subProbeId: 'subprobe-1-core-lifecycle',
            detail: `nativeUsage=${sp1Jsonl.nativeUsage ? `${sp1Jsonl.nativeUsage.inputTokens}in/${sp1Jsonl.nativeUsage.outputTokens}out` : 'omitted'}; proxyLedger=${sp1Ledger ? `${sp1Ledger.inputTokens}in/${sp1Ledger.outputTokens}out/${sp1Ledger.settledMicroUsd}uUSD` : 'none'}; billingUnresolved=${String(sp1TelemetryAfter.billingUnresolved)}.`,
          },
        );

        // ------------------------------------------------------------------
        // Sub-probe 2: checkpoint & resume across isolated --ephemeral containers
        // ------------------------------------------------------------------
        proxy.setActiveSubProbe('subprobe-2-checkpoint-resume');
        const sp1ObservedThreadId =
          startSucceeded && sp1Result.positiveDeathConfirmed ? sp1Jsonl.threadId : undefined;

        let sp2EphemeralResume: SpawnedCodexResult | undefined;
        let sp2EphemeralJsonl: ParsedCodexJsonlSummary | undefined;
        let sp2PrepFailureDetail: string | undefined;
        if (sp1ObservedThreadId && !proxy.getTelemetry().billingUnresolved) {
          let sp2EphemeralWorkspace: string | undefined;
          const sp2RunId = `${probeSessionId}-sp2-eph`;
          const sp2Container = `opc-codex-sp2-eph-${probeSessionId}`;
          try {
            sp2EphemeralWorkspace = await createDisposableDir('opc-codex-sp2-eph-');
            sp2EphemeralResume = await runContainer({
              subProbeId: 'subprobe-2-checkpoint-resume',
              image: imageDigest,
              networkName: netName,
              containerName: sp2Container,
              sessionId: probeSessionId,
              runId: sp2RunId,
              workspaceDir: sp2EphemeralWorkspace,
              sentinelToken,
              hostProxyPort,
              containerProxyBaseUrl,
              timeoutMs: 30_000,
              codexArgs: [
                'exec',
                'resume',
                '--all',
                '--json',
                '--ephemeral',
                '--ignore-user-config',
                '--ignore-rules',
                '--skip-git-repo-check',
                '-c',
                'model_provider="opc_probe"',
                '-c',
                'model_providers.opc_probe.name="OPC Probe"',
                '-c',
                `model_providers.opc_probe.base_url="${containerProxyBaseUrl}"`,
                '-c',
                'model_providers.opc_probe.env_key="OPENAI_API_KEY"',
                '-c',
                'model_providers.opc_probe.wire_api="responses"',
                '--model',
                containerModelSlug,
                sp1ObservedThreadId,
                'Reply RESUMED',
              ],
            });
            if (!sp2EphemeralResume.positiveDeathConfirmed) {
              unconfirmedWorkspaceDirs.add(sp2EphemeralWorkspace);
            }
            sp2EphemeralJsonl = parseCodexJsonlEvents(sp2EphemeralResume.stdout);
          } catch (err: unknown) {
            sp2PrepFailureDetail = sanitizeSecret(
              err instanceof Error ? err.message : String(err),
              resolved.apiKey,
            );
            sp2EphemeralResume = undefined;
            sp2EphemeralJsonl = undefined;
            if (sp2EphemeralWorkspace !== undefined) {
              const deadCheck = await confirmContainerDead(
                sp2Container,
                sp2RunId,
                dockerRun,
              ).catch(() => ({ confirmedDead: false, timeToDeathMs: 0 }));
              if (!deadCheck.confirmedDead) {
                unconfirmedWorkspaceDirs.add(sp2EphemeralWorkspace);
              }
            }
          }
        }

        const derivedResumeCheckpoint = deriveResumeAndCheckpointOutcome({
          sp1CompletedCleanly: startSucceeded,
          sp1DeathConfirmed: sp1Result.positiveDeathConfirmed,
          sp1ThreadId: sp1ObservedThreadId,
          ephemeralWorkspaceHasCheckpoint,
          sp2Result: sp2EphemeralResume,
          sp2Jsonl: sp2EphemeralJsonl,
          billingUnresolved: proxy.getTelemetry().billingUnresolved,
        });
        checkpointPortableAcrossEphemeralContainers =
          derivedResumeCheckpoint.checkpointPortableAcrossEphemeralContainers;
        checkpointVerifiedAbsentInEphemeralContainer =
          derivedResumeCheckpoint.checkpointVerifiedAbsentInEphemeralContainer;
        resumeDeterministicAcrossEphemeralContainers =
          derivedResumeCheckpoint.resumeDeterministicAcrossEphemeralContainers;
        resumeVerifiedFailedAcrossEphemeralContainers =
          derivedResumeCheckpoint.resumeVerifiedFailedAcrossEphemeralContainers;

        capabilitiesDetail.push(
          {
            capability: 'checkpoint',
            classification: checkpointPortableAcrossEphemeralContainers
              ? 'supported'
              : checkpointVerifiedAbsentInEphemeralContainer
                ? 'unsupported'
                : 'unknown',
            subProbeId: 'subprobe-2-checkpoint-resume',
            detail: !sp1Result.positiveDeathConfirmed
              ? 'Skipped checkpoint classification: SP-1 container death not positively confirmed.'
              : workspaceInspectionFailed || sp1Entries === undefined
                ? `Workspace inspection failed (${workspaceInspectionError ?? 'unknown error'}); leaving ephemeralWorkspaceFiles undefined and checkpoint classification unknown.`
                : `ephemeralWorkspaceFiles=[${sp1Entries.join(',')}] (zero portable checkpoint artifact under --ephemeral). Approved fallback: OPC-observed step state + verified opc.artifact_version/git-diff snapshot.`,
          },
          {
            capability: 'resume',
            classification: resumeDeterministicAcrossEphemeralContainers
              ? 'supported'
              : resumeVerifiedFailedAcrossEphemeralContainers
                ? 'unsupported'
                : 'unknown',
            subProbeId: 'subprobe-2-checkpoint-resume',
            detail: sp2EphemeralResume
              ? `ephemeralCrossContainerResumeExit=${String(sp2EphemeralResume.exitCode)} terminationReason=${sp2EphemeralResume.terminationReason} stderr="${sp2EphemeralResume.stderr.slice(0, 180)}". Approved fallback: new run_id seeded from last verified artifact snapshot.`
              : sp2PrepFailureDetail !== undefined
                ? `SP-2 resume preparation/launch failed: ${sp2PrepFailureDetail}`
                : 'Skipped SP-2 resume check: no verified SP-1 threadId or billingUnresolved active.',
          },
        );

        // ------------------------------------------------------------------
        // Sub-probe 3: cancel (mid-run AbortSignal -> docker rm -f + positive death + zero post-cancel writes)
        // ------------------------------------------------------------------
        proxy.setActiveSubProbe('subprobe-3-cancel');
        const sp3RunId = `${probeSessionId}-sp3-cancel`;
        const sp3Container = `opc-codex-sp3-${probeSessionId}`;
        let proxyInFlightAbortedOnCancel = 0;
        const sp3CancelController = new AbortController();

        if (options.cancelOnPaidRequestStart) {
          proxy.setOnPaidRequestStart(() => {
            sp3CancelController.abort();
          });
        }

        const sp3Prompt = [
          'Use the exec_command shell tool immediately (do not use code mode) to execute this exact command:',
          `python3 -c 'import time; print("OPC_CANCEL_ARMED", flush=True); time.sleep(25); open("/workspace/post-cancel-leak.txt", "w").write("LEAK")'`,
          'After the command finishes, reply DONE.',
        ].join('\n');

        let sp3Workspace: string | undefined;
        let sp3Result: SpawnedCodexResult | undefined;
        let sp3PrepFailureDetail: string | undefined;
        try {
          sp3Workspace = await createDisposableDir('opc-codex-sp3-cancel-');
          sp3Result = await runContainer({
            subProbeId: 'subprobe-3-cancel',
            image: imageDigest,
            networkName: netName,
            containerName: sp3Container,
            sessionId: probeSessionId,
            runId: sp3RunId,
            workspaceDir: sp3Workspace,
            sentinelToken,
            hostProxyPort,
            containerProxyBaseUrl,
            pollContainerState: true,
            timeoutMs: 45_000,
            cancelSignal: sp3CancelController.signal,
            cancelOnStdoutMatch:
              /(?:"type"\s*:\s*"item\.started"[\s\S]*?"type"\s*:\s*"(?:command_execution|shell_call|local_shell_call|exec_command|function_call|custom_tool_call|tool_call)")|OPC_CANCEL_ARMED/,
            cancelDelayMs: 350,
            onCancelTriggered: () => {
              proxyInFlightAbortedOnCancel = proxy.abortInFlightRequests('subprobe-3-cancel', {
                cancelTrigger: true,
              });
            },
            codexArgs: [
              'exec',
              '--json',
              '--ephemeral',
              '--disable',
              'code_mode',
              '--ignore-user-config',
              '--ignore-rules',
              '--skip-git-repo-check',
              '--sandbox',
              'danger-full-access',
              '--cd',
              '/workspace',
              '-c',
              'model_provider="opc_probe"',
              '-c',
              'model_providers.opc_probe.name="OPC Probe"',
              '-c',
              `model_providers.opc_probe.base_url="${containerProxyBaseUrl}"`,
              '-c',
              'model_providers.opc_probe.env_key="OPENAI_API_KEY"',
              '-c',
              'model_providers.opc_probe.wire_api="responses"',
              '--model',
              containerModelSlug,
              sp3Prompt,
            ],
          });
        } catch (err: unknown) {
          sp3PrepFailureDetail = sanitizeSecret(
            err instanceof Error ? err.message : String(err),
            resolved.apiKey,
          );
          sp3Result = undefined;
          if (sp3Workspace !== undefined) {
            const deadCheck = await confirmContainerDead(
              sp3Container,
              sp3RunId,
              dockerRun,
            ).catch(() => ({ confirmedDead: false, timeToDeathMs: 0 }));
            if (!deadCheck.confirmedDead) {
              unconfirmedWorkspaceDirs.add(sp3Workspace);
            }
          }
        } finally {
          proxy.setOnPaidRequestStart(undefined);
        }

        if (sp3Result === undefined || sp3Workspace === undefined) {
          capabilitiesDetail.push({
            capability: 'cancel',
            classification: 'unknown',
            subProbeId: 'subprobe-3-cancel',
            detail: `SP-3 cancel preparation/launch failed: ${sp3PrepFailureDetail ?? 'unknown error'}.`,
          });
        } else {
          let postCancelLeakExists: boolean | undefined;
          let postCancelLeakVerified = false;
          let postCancelMarkerDetail =
            'Skipped marker check: container death not positively confirmed.';
          if (!sp3Result.positiveDeathConfirmed) {
            unconfirmedWorkspaceDirs.add(sp3Workspace);
          } else {
            // Brief settle wait to confirm no delayed post-cancel write lands on disk
            await new Promise((r) => setTimeout(r, 300));
            const markerCheck = await inspectPostCancelMarker({
              workspaceDir: sp3Workspace,
              ...(lstatImpl !== undefined ? { lstatFn: lstatImpl } : {}),
              ...(options.readdirFn !== undefined ? { readdirFn: options.readdirFn } : {}),
            });
            postCancelLeakExists = markerCheck.postCancelLeakExists;
            postCancelLeakVerified = markerCheck.postCancelLeakVerified;
            postCancelMarkerDetail = markerCheck.detail;
          }

          await proxy.waitForInFlightIdle(2_000);
          const sp3Ledger = proxy
            .getTelemetry()
            .subProbes.find((s) => s.subProbeId === 'subprobe-3-cancel');
          const sp3UnresolvedSpend = sp3Ledger?.billingUnresolved === true;
          const effectiveProxyInFlightAborted = sp3Ledger?.cancelTriggeredPaidReceiptAborts ?? 0;

          const derivedCancel = deriveCancelOutcome({
            sp3Result,
            postCancelLeakExists,
            postCancelLeakVerified,
            cancelUnresolvedInFlightSpend: sp3UnresolvedSpend,
            proxyInFlightAborted: effectiveProxyInFlightAborted,
          });
          cancelPositiveDeathConfirmed = derivedCancel.cancelPositiveDeathConfirmed;
          cancelZeroPostCancelWrites = derivedCancel.cancelZeroPostCancelWrites;
          cancelUpstreamCleanOrAborted = derivedCancel.cancelUpstreamCleanOrAborted;
          cancelIgnoredAbortAndWrote = derivedCancel.cancelIgnoredAbortAndWrote;
          cancelUnresolvedInFlightSpend = derivedCancel.cancelUnresolvedInFlightSpend;

          capabilitiesDetail.push({
            capability: 'cancel',
            classification: cancelIgnoredAbortAndWrote
              ? 'unsupported'
              : cancelUnresolvedInFlightSpend
                ? 'unknown'
                : cancelPositiveDeathConfirmed &&
                    cancelZeroPostCancelWrites &&
                    cancelUpstreamCleanOrAborted
                  ? 'supported'
                  : 'unknown',
            subProbeId: 'subprobe-3-cancel',
            detail: `terminationReason=${sp3Result.terminationReason}; sawActive=${String(sp3Result.sawActiveOperationBeforeCancel)}; positiveDeathConfirmed=${String(sp3Result.positiveDeathConfirmed)}; timeToDeathMs=${String(sp3Result.cancelTimeToDeathMs ?? -1)}; postCancelLeakExists=${String(postCancelLeakExists ?? 'uninspected')}; postCancelLeakVerified=${String(postCancelLeakVerified)}; markerDetail="${sanitizeSecret(postCancelMarkerDetail, resolved.apiKey)}"; proxyInFlightAborted=${effectiveProxyInFlightAborted}; paidReceiptConfirmedAborts=${sp3Ledger?.paidReceiptConfirmedAborts ?? 0}; proxyAbortCalls=${proxyInFlightAbortedOnCancel}; unresolvedSpend=${String(cancelUnresolvedInFlightSpend)}.`,
          });
        }
      }
    }
  } catch (err: unknown) {
    coreLaunchFailed = true;
    const rawDetail = sanitizeSecret(
      err instanceof Error ? err.message : String(err),
      resolved.apiKey,
    );
    launchFailureDetail =
      launchFailureDetail ??
      `Live Codex probe preparation failed before sub-probe execution: ${rawDetail}`;
    isolationPassed = false;
    isolationProofDetail = launchFailureDetail;
    const presentCaps = new Set(capabilitiesDetail.map((row) => row.capability));
    for (const cap of [
      'start',
      'status',
      'events',
      'artifacts',
      'usage',
      'checkpoint',
      'resume',
      'cancel',
    ] as const) {
      if (!presentCaps.has(cap)) {
        capabilitiesDetail.push({
          capability: cap,
          classification: 'unknown',
          subProbeId: 'subprobe-0-isolation',
          detail: `Skipped fail-closed because ${launchFailureDetail}`,
        });
      }
    }
  } finally {
    // ------------------------------------------------------------------
    // Sub-probe 4 ($0): Tear down relay, internal network, temp dirs & verify 0 orphans
    // ------------------------------------------------------------------
    if (relayStarted) {
      await confirmContainerDead(relayName, `${probeSessionId}-relay`, dockerRun).catch(() => undefined);
    }
    if (networkCreated) {
      await dockerRun(['network', 'rm', netName], 10_000).catch(() => undefined);
    }
    await proxy.close().catch(() => undefined);
    for (const dir of tempDirsCreated) {
      if (unconfirmedWorkspaceDirs.has(dir)) {
        continue;
      }
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // Post-teardown cleanup verification
  const orphanCheck = await dockerRun(
    ['ps', '-a', '-q', '--filter', `label=opc.probe_session=${probeSessionId}`],
    8_000,
  );
  const orphanContainersRemaining =
    orphanCheck.ok && orphanCheck.stdout.trim().length > 0
      ? orphanCheck.stdout.trim().split(/\r?\n/).filter(Boolean).length
      : orphanCheck.ok
        ? 0
        : -1;
  const leakedTempDirs = tempDirsCreated.filter((dir) => existsSync(dir)).length;
  const finalTelemetry = proxy.getTelemetry();
  const cleanupLedgerIntact =
    finalTelemetry.totalRequests >= 1 && finalTelemetry.subProbes.length >= 1;
  const cleanupInspectError =
    !orphanCheck.ok ||
    unconfirmedWorkspaceDirs.size > 0 ||
    (!isolationPassed && orphanContainersRemaining === 0 && leakedTempDirs === 0);

  capabilitiesDetail.push({
    capability: 'cleanup',
    classification: cleanupInspectError
      ? 'unknown'
      : orphanContainersRemaining === 0 && leakedTempDirs === 0 && cleanupLedgerIntact
        ? 'supported'
        : 'unsupported',
    subProbeId: 'subprobe-4-cleanup',
    detail: `orphanContainersRemaining=${orphanContainersRemaining}; leakedTempDirs=${leakedTempDirs}; ledgerRequests=${finalTelemetry.totalRequests}; settledMicroUsd=${finalTelemetry.settledMicroUsd}.`,
  });

  const lifecycle = classifyCodexLifecycleCapabilities({
    healthOk: versionRes.ok,
    healthDaemonError: !inspectRes.ok && !versionRes.ok,
    startSucceeded,
    startInterruptedOrLostReceipt: startInterrupted,
    statusObservedActiveAndTerminal,
    statusInspectError,
    eventsStructuredJsonlParsed,
    eventsInterrupted,
    artifactsVerifiedWithSha256,
    artifactsInterrupted,
    billingUnresolved: finalTelemetry.billingUnresolved,
    usageNativeTelemetryReconciled,
    usageDeterministicCompletionOmittedNativeFields,
    checkpointPortableAcrossEphemeralContainers,
    checkpointVerifiedAbsentInEphemeralContainer,
    resumeDeterministicAcrossEphemeralContainers,
    resumeVerifiedFailedAcrossEphemeralContainers,
    cancelPositiveDeathConfirmed,
    cancelZeroPostCancelWrites,
    cancelUpstreamCleanOrAborted,
    cancelIgnoredAbortAndWrote,
    cancelUnresolvedInFlightSpend,
    cleanupZeroOrphanContainers: orphanContainersRemaining === 0,
    cleanupZeroLeakedDirs: leakedTempDirs === 0,
    cleanupLedgerIntact,
    cleanupInspectError,
  });

  const unresolvedCapabilities = (
    Object.entries(lifecycle) as Array<[keyof CodingRuntimeLifecycleCapabilities, CapabilitySupport]>
  )
    .filter(([, support]) => support === 'unknown')
    .map(([cap]) => cap);

  const synchronizedCapabilitiesDetail: LiveCodexCapabilityEvidence[] = capabilitiesDetail.map(
    (row) => ({
      ...row,
      classification: lifecycle[row.capability],
    }),
  );

  const evidence: LiveCodexProbeEvidence = {
    probeSessionId,
    executedAt: startedAtIso,
    durationMs: Date.now() - startedAtMs,
    image: resolved.image,
    imageDigest,
    codexVersion,
    model: resolved.model,
    upstreamBaseUrl: resolved.baseUrl,
    sessionBudgetMicroUsd: resolved.sessionBudgetMicroUsd.toString(),
    subProbeBudgetMicroUsd: resolved.subProbeBudgetMicroUsd.toString(),
    maxRequests: resolved.maxRequests,
    isolationVerified: isolationPassed,
    isolationDetail: isolationProofDetail,
    totalRequests: finalTelemetry.totalRequests,
    paidRequests: finalTelemetry.paidRequests,
    totalInputTokens: finalTelemetry.totalInputTokens,
    totalOutputTokens: finalTelemetry.totalOutputTokens,
    settledMicroUsd: finalTelemetry.settledMicroUsd,
    worstCaseHeldMicroUsd: finalTelemetry.worstCaseHeldMicroUsd,
    observedOverrunMicroUsd: finalTelemetry.observedOverrunMicroUsd,
    billingUnresolved: finalTelemetry.billingUnresolved,
    ...(finalTelemetry.billingUnresolvedReason !== undefined
      ? { billingUnresolvedReason: finalTelemetry.billingUnresolvedReason }
      : {}),
    orphanContainersRemaining,
    leakedTempDirs,
    unresolvedCapabilities,
    conclusiveZeroUnknown: unresolvedCapabilities.length === 0,
    coreLaunchFailed,
    ...(coreLaunchFailed && launchFailureDetail !== undefined ? { launchFailureDetail } : {}),
    subProbes: finalTelemetry.subProbes,
    capabilitiesDetail: synchronizedCapabilitiesDetail,
  };

  return {
    executed: true,
    version: codexVersion,
    lifecycle,
    evidence,
  };
}
