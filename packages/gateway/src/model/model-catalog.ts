import { OpcError, nonNegativeMicroUsd, type MicroUsd } from '@opc/shared';
import {
  DEFAULT_HTTP_GATEWAY_MAX_RESPONSE_BYTES,
  MAX_HTTP_GATEWAY_MAX_RESPONSE_BYTES,
  MIN_HTTP_GATEWAY_MAX_RESPONSE_BYTES,
  readBoundedResponseText,
  validateMaxResponseBytes,
  type ReadBoundedResponseTextOptions,
} from '../http-response-bounds.js';
import type { ModelCapabilities } from '../ports/model-port.js';
import type { FetchLike, ModelPricing } from './http-model-gateway.js';

export type ModelExecutionTier = 'T1' | 'T2' | 'T3' | 'T4' | 'T5';

/**
 * Rich model catalog entry pairing OpenAI-compatible capabilities, exact BigInt per-million
 * micro-USD pricing, and static routing metadata for tiers `T1`–`T5`.
 */
export interface ModelCatalogEntry {
  readonly modelId: string;
  readonly displayName: string;
  readonly providerId: string;
  readonly pricing: ModelPricing;
  readonly maxContextTokens: number;
  readonly maxOutputTokens: number;
  readonly supportsStreaming: boolean;
  readonly supportsToolCalls: boolean;
  readonly supportsJsonMode: boolean;
  readonly supportsVision?: boolean;
  readonly supportsReasoningEffort?: boolean;
  readonly maxImageInputTokensEstimate?: number;
  readonly supportedTiers: readonly ModelExecutionTier[];
  readonly qualityScore: number;
  readonly expectedLatencyMs: number;
  readonly expectedModelCostMicroUsd: MicroUsd;
}

export type ModelCatalogPresetName = 'magpie-codex';

const DEFAULT_CATALOG_TIMEOUT_MS = 10_000;
const USD_PER_TOKEN_TO_MICRO_USD_PER_MILLION_EXPONENT = 12;

export {
  DEFAULT_HTTP_GATEWAY_MAX_RESPONSE_BYTES,
  MAX_HTTP_GATEWAY_MAX_RESPONSE_BYTES,
  MIN_HTTP_GATEWAY_MAX_RESPONSE_BYTES,
  readBoundedResponseText,
  validateMaxResponseBytes,
  type ReadBoundedResponseTextOptions,
};

/**
 * All 10 Codex models exposed by the local Magpie gateway (`http://127.0.0.1:3425/v1`),
 * with exact BigInt micro-USD per-million-token pricing (`1 USD = 1_000_000n`) and
 * cost-tiered routing coverage across `T1`–`T5`.
 */
export const MAGPIE_CODEX_MODELS: readonly ModelCatalogEntry[] = [
  {
    modelId: 'codex/gpt-6-luna',
    displayName: 'GPT-6-Luna',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 100_000n,
      outputMicroUsdPerMillion: 500_000n,
    },
    maxContextTokens: 272_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T1'],
    qualityScore: 82,
    expectedLatencyMs: 350,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(2_000n),
  },
  {
    modelId: 'codex/gpt-5.6-luna',
    displayName: 'GPT-5.6-Luna',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 200_000n,
      outputMicroUsdPerMillion: 1_200_000n,
    },
    maxContextTokens: 272_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T1'],
    qualityScore: 80,
    expectedLatencyMs: 400,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(4_400n),
  },
  {
    modelId: 'codex/gpt-6.1-terra',
    displayName: 'GPT-6.1 Terra',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 1_000_000n,
      outputMicroUsdPerMillion: 5_000_000n,
    },
    maxContextTokens: 500_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T2'],
    qualityScore: 88,
    expectedLatencyMs: 600,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(20_000n),
  },
  {
    modelId: 'codex/gpt-6.2-sol',
    displayName: 'GPT-6.2-Sol',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 2_000_000n,
      outputMicroUsdPerMillion: 10_000_000n,
    },
    maxContextTokens: 500_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T2', 'T3'],
    qualityScore: 93,
    expectedLatencyMs: 750,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(40_000n),
  },
  {
    modelId: 'codex/gpt-6.1-sol',
    displayName: 'GPT-6.1-Sol',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 2_000_000n,
      outputMicroUsdPerMillion: 10_000_000n,
    },
    maxContextTokens: 500_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T2', 'T3'],
    qualityScore: 91,
    expectedLatencyMs: 800,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(40_100n),
  },
  {
    modelId: 'codex/gpt-6-sol',
    displayName: 'GPT-6-Sol',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 2_000_000n,
      outputMicroUsdPerMillion: 10_000_000n,
    },
    maxContextTokens: 272_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T2', 'T3'],
    qualityScore: 90,
    expectedLatencyMs: 850,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(40_200n),
  },
  {
    modelId: 'codex/gpt-5.6-terra',
    displayName: 'GPT-5.6-Terra',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 2_000_000n,
      outputMicroUsdPerMillion: 12_000_000n,
    },
    maxContextTokens: 272_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T2', 'T3'],
    qualityScore: 87,
    expectedLatencyMs: 900,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(44_000n),
  },
  {
    modelId: 'codex/gpt-5.6-sol',
    displayName: 'GPT-5.6-Sol',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 5_000_000n,
      outputMicroUsdPerMillion: 30_000_000n,
    },
    maxContextTokens: 272_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T3', 'T4'],
    qualityScore: 92,
    expectedLatencyMs: 1_100,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(110_000n),
  },
  {
    modelId: 'codex/gpt-6.2-astra',
    displayName: 'GPT-6.2-Astra',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 8_000_000n,
      outputMicroUsdPerMillion: 40_000_000n,
    },
    maxContextTokens: 272_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T4', 'T5'],
    qualityScore: 98,
    expectedLatencyMs: 1_500,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(160_000n),
  },
  {
    modelId: 'codex/gpt-6-astra',
    displayName: 'GPT-6-Astra',
    providerId: 'magpie',
    pricing: {
      inputMicroUsdPerMillion: 10_000_000n,
      outputMicroUsdPerMillion: 50_000_000n,
    },
    maxContextTokens: 272_000,
    maxOutputTokens: 128_000,
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    supportsVision: true,
    supportsReasoningEffort: true,
    maxImageInputTokensEstimate: 1_500,
    supportedTiers: ['T4', 'T5'],
    qualityScore: 96,
    expectedLatencyMs: 1_600,
    expectedModelCostMicroUsd: nonNegativeMicroUsd(200_000n),
  },
] as const;

const PRESET_REGISTRY: Readonly<Record<ModelCatalogPresetName, readonly ModelCatalogEntry[]>> = {
  'magpie-codex': MAGPIE_CODEX_MODELS,
};

/**
 * Resolves a named built-in model catalog preset (case-insensitive).
 */
export function resolveModelCatalogPreset(
  presetName: string,
): readonly ModelCatalogEntry[] {
  const normalized = presetName.trim().toLowerCase();
  if (Object.hasOwn(PRESET_REGISTRY, normalized)) {
    return PRESET_REGISTRY[normalized as ModelCatalogPresetName];
  }
  throw new OpcError('VALIDATION_ERROR', `Unknown model catalog preset "${presetName}"`, {
    presetName,
    allowedPresets: Object.keys(PRESET_REGISTRY),
  });
}

/**
 * Converts a catalog entry into `ModelCapabilities` for `ModelGatewayPort`.
 */
export function catalogEntryToCapabilities(entry: ModelCatalogEntry): ModelCapabilities {
  return {
    providerId: entry.providerId,
    modelId: entry.modelId,
    supportsStreaming: entry.supportsStreaming,
    supportsToolCalls: entry.supportsToolCalls,
    supportsJsonMode: entry.supportsJsonMode,
    ...(entry.supportsVision !== undefined ? { supportsVision: entry.supportsVision } : {}),
    ...(entry.supportsReasoningEffort !== undefined
      ? { supportsReasoningEffort: entry.supportsReasoningEffort }
      : {}),
    ...(entry.maxImageInputTokensEstimate !== undefined
      ? { maxImageInputTokensEstimate: entry.maxImageInputTokensEstimate }
      : {}),
    maxContextTokens: entry.maxContextTokens,
    maxOutputTokens: entry.maxOutputTokens,
  };
}

/**
 * Extracts a `Record<modelId, ModelPricing>` suitable for `HttpModelGatewayOptions.pricingByModel`.
 */
export function buildPricingMapFromCatalog(
  entries: readonly ModelCatalogEntry[],
): Record<string, ModelPricing> {
  const result: Record<string, ModelPricing> = {};
  for (const entry of entries) {
    result[entry.modelId] = {
      inputMicroUsdPerMillion: entry.pricing.inputMicroUsdPerMillion,
      outputMicroUsdPerMillion: entry.pricing.outputMicroUsdPerMillion,
    };
  }
  return result;
}

/**
 * Parses a decimal USD-per-token string (or non-negative number) into exact integer
 * micro-USD per million tokens (`value * 10^12`) using pure string/BigInt digit arithmetic
 * with ceiling rounding on any sub-micro-USD fractional tail.
 */
export function parseUsdPerTokenToMicroUsdPerMillion(raw: string | number): bigint {
  const str = typeof raw === 'number' ? raw.toString() : raw.trim();
  if (str.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'USD-per-token price must be non-empty');
  }

  const match = /^([+]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(str);
  if (match === null) {
    throw new OpcError('VALIDATION_ERROR', `Invalid non-negative decimal USD price: "${str}"`, {
      raw: str,
    });
  }

  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  const exp = match[4] !== undefined ? Number(match[4]) : 0;
  if (!Number.isSafeInteger(exp)) {
    throw new OpcError('VALIDATION_ERROR', `Exponent out of range in USD price: "${str}"`, {
      raw: str,
    });
  }

  const digits = `${intPart}${fracPart}`.replace(/^0+/, '');
  if (digits.length === 0) {
    return 0n;
  }

  // Value is digits * 10^(exp - fracPart.length). Multiply by 10^12 -> shift = 12 + exp - fracPart.length.
  const shift = USD_PER_TOKEN_TO_MICRO_USD_PER_MILLION_EXPONENT + exp - fracPart.length;
  if (shift >= 0) {
    return BigInt(`${digits}${'0'.repeat(shift)}`);
  }

  const dropCount = -shift;
  if (dropCount >= digits.length) {
    // Strictly positive value smaller than 1 micro-USD per million tokens -> ceil to 1n.
    return 1n;
  }

  const wholeDigits = digits.slice(0, digits.length - dropCount);
  const droppedDigits = digits.slice(digits.length - dropCount);
  const whole = BigInt(wholeDigits);
  const hasNonZeroTail = /[1-9]/.test(droppedDigits);
  return hasNonZeroTail ? whole + 1n : whole;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeSecret(text: string, apiKey: string | undefined): string {
  if (apiKey === undefined || apiKey.length === 0) {
    return text;
  }
  return text.split(apiKey).join('[REDACTED]');
}

function normalizeModelsEndpointUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new OpcError('VALIDATION_ERROR', 'Model catalog baseUrl must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OpcError('VALIDATION_ERROR', 'Model catalog baseUrl must use http or https');
  }
  return `${baseUrl.replace(/\/+$/, '')}/models`;
}

function estimateStepHeadroomMicroUsd(pricing: ModelPricing): MicroUsd {
  // Estimate ~10k input + 2k output tokens headroom so normal agent turns reserve cleanly without overspend-freeze.
  const inputPart = pricing.inputMicroUsdPerMillion / 100n;
  const outputPart = pricing.outputMicroUsdPerMillion / 500n;
  const total = inputPart + outputPart;
  return nonNegativeMicroUsd(total > 0n ? total : 2_000n);
}

function inferTierMetadataFromPrice(pricing: ModelPricing): {
  readonly supportedTiers: readonly ModelExecutionTier[];
  readonly qualityScore: number;
  readonly expectedLatencyMs: number;
  readonly expectedModelCostMicroUsd: MicroUsd;
} {
  const inputMicroUsdPerMillion = pricing.inputMicroUsdPerMillion;
  const expectedModelCostMicroUsd = estimateStepHeadroomMicroUsd(pricing);
  if (inputMicroUsdPerMillion <= 300_000n) {
    return {
      supportedTiers: ['T1'],
      qualityScore: 81,
      expectedLatencyMs: 400,
      expectedModelCostMicroUsd,
    };
  }
  if (inputMicroUsdPerMillion <= 1_200_000n) {
    return {
      supportedTiers: ['T2'],
      qualityScore: 88,
      expectedLatencyMs: 650,
      expectedModelCostMicroUsd,
    };
  }
  if (inputMicroUsdPerMillion <= 3_000_000n) {
    return {
      supportedTiers: ['T2', 'T3'],
      qualityScore: 91,
      expectedLatencyMs: 850,
      expectedModelCostMicroUsd,
    };
  }
  if (inputMicroUsdPerMillion <= 6_000_000n) {
    return {
      supportedTiers: ['T3', 'T4'],
      qualityScore: 93,
      expectedLatencyMs: 1_100,
      expectedModelCostMicroUsd,
    };
  }
  return {
    supportedTiers: ['T4', 'T5'],
    qualityScore: 97,
    expectedLatencyMs: 1_500,
    expectedModelCostMicroUsd,
  };
}

function parsePositiveIntOrFallback(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
    return raw;
  }
  return fallback;
}

export interface ParseOpenAiModelsCatalogOptions {
  readonly prefixFilters?: readonly string[];
  readonly providerId?: string;
  readonly defaultPricing?: ModelPricing;
  readonly curatedTemplates?: readonly ModelCatalogEntry[];
}

/**
 * Parses an OpenAI/Magpie `/v1/models` JSON payload into normalized `ModelCatalogEntry[]`,
 * optionally filtering by model ID prefixes (e.g., `['codex/']`) and enriching matched models
 * with curated tier/quality metadata while keeping live pricing and token limits authoritative.
 */
export function parseOpenAiModelsCatalog(
  payload: unknown,
  options: ParseOpenAiModelsCatalogOptions = {},
): readonly ModelCatalogEntry[] {
  if (!isRecord(payload) || !Array.isArray(payload['data'])) {
    throw new OpcError('VALIDATION_ERROR', 'OpenAI /models response must contain a data array');
  }

  const normalizedPrefixes = (options.prefixFilters ?? [])
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const templateById = new Map<string, ModelCatalogEntry>();
  for (const tpl of options.curatedTemplates ?? MAGPIE_CODEX_MODELS) {
    templateById.set(tpl.modelId, tpl);
  }
  const fallbackPricing: ModelPricing = options.defaultPricing ?? {
    inputMicroUsdPerMillion: 1_500_000n,
    outputMicroUsdPerMillion: 6_000_000n,
  };

  const entries: ModelCatalogEntry[] = [];
  const seen = new Set<string>();

  for (const rawItem of payload['data']) {
    if (!isRecord(rawItem)) {
      continue;
    }
    const rawId = rawItem['id'];
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      continue;
    }
    const modelId = rawId.trim();
    if (seen.has(modelId)) {
      continue;
    }
    if (
      normalizedPrefixes.length > 0 &&
      !normalizedPrefixes.some((prefix) => modelId.startsWith(prefix))
    ) {
      continue;
    }
    seen.add(modelId);

    const template = templateById.get(modelId);
    const rawPricing = rawItem['pricing'];
    let inputMicroUsdPerMillion =
      template?.pricing.inputMicroUsdPerMillion ?? fallbackPricing.inputMicroUsdPerMillion;
    let outputMicroUsdPerMillion =
      template?.pricing.outputMicroUsdPerMillion ?? fallbackPricing.outputMicroUsdPerMillion;

    if (isRecord(rawPricing)) {
      const promptRaw = rawPricing['prompt'];
      if (
        (typeof promptRaw === 'string' && promptRaw.trim().length > 0) ||
        (typeof promptRaw === 'number' && Number.isFinite(promptRaw) && promptRaw >= 0)
      ) {
        inputMicroUsdPerMillion = parseUsdPerTokenToMicroUsdPerMillion(promptRaw);
      }
      const completionRaw = rawPricing['completion'];
      if (
        (typeof completionRaw === 'string' && completionRaw.trim().length > 0) ||
        (typeof completionRaw === 'number' &&
          Number.isFinite(completionRaw) &&
          completionRaw >= 0)
      ) {
        outputMicroUsdPerMillion = parseUsdPerTokenToMicroUsdPerMillion(completionRaw);
      }
    }

    const displayName =
      typeof rawItem['display_name'] === 'string' && rawItem['display_name'].trim().length > 0
        ? rawItem['display_name'].trim()
        : template?.displayName ?? modelId;

    const maxContextTokens = parsePositiveIntOrFallback(
      rawItem['context_length'] ?? rawItem['context_window'] ?? rawItem['max_input_tokens'],
      template?.maxContextTokens ?? 128_000,
    );
    const maxOutputTokens = parsePositiveIntOrFallback(
      rawItem['max_output_tokens'],
      template?.maxOutputTokens ?? 16_384,
    );
    const supportsToolCalls =
      typeof rawItem['tool_call'] === 'boolean'
        ? rawItem['tool_call']
        : template?.supportsToolCalls ?? true;
    const providerId =
      options.providerId ??
      template?.providerId ??
      (typeof rawItem['owned_by'] === 'string' && rawItem['owned_by'].trim().length > 0
        ? rawItem['owned_by'].trim()
        : 'http-openai');

    const rawInputModalities = rawItem['input_modalities'];
    const rawArchitecture = rawItem['architecture'];
    const hasImageInInputModalities =
      Array.isArray(rawInputModalities) &&
      rawInputModalities.some((m) => typeof m === 'string' && m.toLowerCase() === 'image');
    const hasImageInArchitecture =
      isRecord(rawArchitecture) &&
      ((typeof rawArchitecture['modality'] === 'string' &&
        rawArchitecture['modality'].toLowerCase().includes('image')) ||
        (Array.isArray(rawArchitecture['input_modalities']) &&
          rawArchitecture['input_modalities'].some(
            (m) => typeof m === 'string' && m.toLowerCase() === 'image',
          )));
    const detectedVision = hasImageInInputModalities || hasImageInArchitecture;
    const supportsVision = detectedVision ? true : template?.supportsVision;
    const rawSupportedParameters = rawItem['supported_parameters'];
    const declaredReasoningParam =
      Array.isArray(rawSupportedParameters) &&
      rawSupportedParameters.some(
        (param) => typeof param === 'string' && param.trim().toLowerCase() === 'reasoning_effort',
      );
    const supportsReasoningEffort =
      typeof rawItem['supports_reasoning_effort'] === 'boolean'
        ? rawItem['supports_reasoning_effort']
        : typeof rawItem['supportsReasoningEffort'] === 'boolean'
          ? rawItem['supportsReasoningEffort']
          : declaredReasoningParam
            ? true
            : template?.supportsReasoningEffort;
    const maxImageInputTokensEstimate = template?.maxImageInputTokensEstimate;

    const inferred = inferTierMetadataFromPrice({
      inputMicroUsdPerMillion,
      outputMicroUsdPerMillion,
    });
    entries.push({
      modelId,
      displayName,
      providerId,
      pricing: {
        inputMicroUsdPerMillion,
        outputMicroUsdPerMillion,
      },
      maxContextTokens,
      maxOutputTokens,
      supportsStreaming: template?.supportsStreaming ?? true,
      supportsToolCalls,
      supportsJsonMode: template?.supportsJsonMode ?? true,
      ...(supportsVision !== undefined ? { supportsVision } : {}),
      ...(supportsReasoningEffort !== undefined ? { supportsReasoningEffort } : {}),
      ...(maxImageInputTokensEstimate !== undefined ? { maxImageInputTokensEstimate } : {}),
      supportedTiers: template?.supportedTiers ?? inferred.supportedTiers,
      qualityScore: template?.qualityScore ?? inferred.qualityScore,
      expectedLatencyMs: template?.expectedLatencyMs ?? inferred.expectedLatencyMs,
      expectedModelCostMicroUsd:
        template?.expectedModelCostMicroUsd ?? inferred.expectedModelCostMicroUsd,
    });
  }

  return entries;
}

export interface FetchOpenAiModelsCatalogOptions extends ParseOpenAiModelsCatalogOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly fetchFn?: FetchLike;
}

/**
 * Fetches `GET <baseUrl>/models` from an OpenAI-compatible gateway (such as local Magpie)
 * and parses matching models into `ModelCatalogEntry[]`.
 */
export async function fetchOpenAiModelsCatalog(
  options: FetchOpenAiModelsCatalogOptions,
): Promise<readonly ModelCatalogEntry[]> {
  const endpointUrl = normalizeModelsEndpointUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
  const maxResponseBytes = validateMaxResponseBytes(
    options.maxResponseBytes,
    DEFAULT_HTTP_GATEWAY_MAX_RESPONSE_BYTES,
    'fetchOpenAiModelsCatalog maxResponseBytes',
  );
  const fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (options.apiKey !== undefined && options.apiKey.length > 0) {
    headers['Authorization'] = `Bearer ${options.apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchFn(endpointUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (err: unknown) {
      const detail =
        err instanceof Error ? sanitizeSecret(err.message, options.apiKey) : 'Network failure';
      throw new OpcError(
        'UNKNOWN_EXTERNAL_EFFECT',
        `Failed to fetch model catalog from ${endpointUrl}: ${detail}`,
      );
    }

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new OpcError(
        'UNKNOWN_EXTERNAL_EFFECT',
        `Model catalog endpoint returned HTTP ${response.status}`,
        { statusCode: response.status },
      );
    }

    let rawBody: string;
    try {
      rawBody = await readBoundedResponseText(response, {
        maxBytes: maxResponseBytes,
        limitErrorMessage: 'Model catalog response exceeded maximum size limit',
      });
    } catch (err: unknown) {
      if (err instanceof OpcError) {
        throw err;
      }
      throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Model catalog endpoint returned invalid JSON');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Model catalog endpoint returned invalid JSON');
    }

    return parseOpenAiModelsCatalog(payload, options);
  } finally {
    clearTimeout(timer);
  }
}
