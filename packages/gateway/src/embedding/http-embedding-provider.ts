import { OpcError, type OpcErrorCode } from '@opc/shared';
import type { FetchLike } from '../model/http-model-gateway.js';
import type {
  EmbeddingProviderDescriptor,
  EmbeddingProviderPort,
} from '../ports/embedding-port.js';
import { EMBEDDING_DIMENSIONS } from './deterministic-embedding-provider.js';

export const DEFAULT_HTTP_EMBEDDING_PROVIDER_ID = 'http-openai-embedding' as const;
export const DEFAULT_HTTP_EMBEDDING_TIMEOUT_MS = 15_000;
export const MAX_HTTP_EMBEDDING_TIMEOUT_MS = 120_000;
export const DEFAULT_HTTP_EMBEDDING_MAX_RESPONSE_BYTES = 1_048_576;
export const MIN_HTTP_EMBEDDING_MAX_RESPONSE_BYTES = 1_024;
export const MAX_HTTP_EMBEDDING_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_HTTP_EMBEDDING_MAX_VECTOR_LENGTH = 16_384;
export const MIN_HTTP_EMBEDDING_MAX_VECTOR_LENGTH = EMBEDDING_DIMENSIONS;
export const MAX_HTTP_EMBEDDING_MAX_VECTOR_LENGTH = 65_536;

const ZERO_EPSILON = 1e-12;

export type EmbeddingProjectionMode = 'strict' | 'truncate_l2' | 'folded_l2';

const ALLOWED_PROJECTION_MODES: ReadonlySet<string> = new Set<EmbeddingProjectionMode>([
  'strict',
  'truncate_l2',
  'folded_l2',
]);

/**
 * Configuration options for `HttpEmbeddingProvider`.
 */
export interface HttpEmbeddingProviderOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly providerId?: string;
  readonly indexVersion?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxVectorLength?: number;
  readonly projectionMode?: EmbeddingProjectionMode;
  readonly fetchFn?: FetchLike;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function normalizeEmbeddingsEndpointUrl(rawBaseUrl: string): string {
  if (typeof rawBaseUrl !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'HttpEmbeddingProvider baseUrl must be a string');
  }
  const trimmed = rawBaseUrl.trim();
  if (trimmed.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'HttpEmbeddingProvider baseUrl must be non-empty');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OpcError('VALIDATION_ERROR', 'HttpEmbeddingProvider baseUrl must be a valid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OpcError(
      'VALIDATION_ERROR',
      'HttpEmbeddingProvider baseUrl must use http or https',
    );
  }

  const normalizedPathname = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = normalizedPathname.endsWith('/embeddings')
    ? normalizedPathname
    : `${normalizedPathname}/embeddings`;
  return parsed.toString();
}

function projectAndNormalizeEmbedding(
  raw: readonly unknown[],
  projectionMode: EmbeddingProjectionMode,
  providerId: string,
  model: string,
  maxVectorLength: number,
): readonly number[] {
  if (raw.length > maxVectorLength) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Embedding vector length exceeds configured maximum',
      {
        providerId,
        model,
        actualDimensions: raw.length,
        maxVectorLength,
      },
    );
  }

  if (raw.length < EMBEDDING_DIMENSIONS) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Embedding provider returned ${raw.length} dimensions, which is less than required ${EMBEDDING_DIMENSIONS}`,
      {
        providerId,
        model,
        expectedDimensions: EMBEDDING_DIMENSIONS,
        actualDimensions: raw.length,
      },
    );
  }

  if (raw.length > EMBEDDING_DIMENSIONS && projectionMode === 'strict') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Embedding provider returned ${raw.length} dimensions, expected ${EMBEDDING_DIMENSIONS}; configure projectionMode: 'truncate_l2' | 'folded_l2' to project higher-dimensional vectors`,
      {
        providerId,
        model,
        expectedDimensions: EMBEDDING_DIMENSIONS,
        actualDimensions: raw.length,
        projectionMode,
      },
    );
  }

  const finiteRaw = new Array<number>(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    if (!(i in raw)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Embedding vector element at index ${i} is missing (sparse array)`,
        { providerId, model, index: i },
      );
    }
    const val = raw[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Embedding vector element at index ${i} is not a finite number`,
        { providerId, model, index: i },
      );
    }
    finiteRaw[i] = val;
  }

  let projected: number[];
  if (finiteRaw.length === EMBEDDING_DIMENSIONS) {
    projected = finiteRaw;
  } else if (projectionMode === 'truncate_l2') {
    projected = finiteRaw.slice(0, EMBEDDING_DIMENSIONS);
  } else {
    projected = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    for (let i = 0; i < finiteRaw.length; i += 1) {
      const sign = (Math.floor(i / EMBEDDING_DIMENSIONS) & 1) === 0 ? 1 : -1;
      const bin = i % EMBEDDING_DIMENSIONS;
      projected[bin] = (projected[bin] ?? 0) + sign * finiteRaw[i]!;
    }
  }

  let sumSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const val = projected[i]!;
    if (!Number.isFinite(val)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Projected embedding vector element at index ${i} is not finite`,
        { providerId, model, index: i },
      );
    }
    sumSq += val * val;
  }

  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= ZERO_EPSILON) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Embedding vector must have a non-zero L2 norm',
      { providerId, model },
    );
  }

  const normalized = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const val = projected[i]! / norm;
    normalized[i] = Object.is(val, -0) ? 0 : val;
  }
  return Object.freeze(normalized);
}

/**
 * OpenAI-compatible HTTP `/embeddings` adapter implementing `EmbeddingProviderPort`
 * with fail-closed validation, AbortController timeout enforcement, and optional
 * deterministic 64-d projection (`strict` | `truncate_l2` | `folded_l2`).
 */
export class HttpEmbeddingProvider implements EmbeddingProviderPort {
  readonly #endpointUrl: string;
  readonly #model: string;
  readonly #apiKey: string | undefined;
  readonly #providerId: string;
  readonly #indexVersion: string;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #maxVectorLength: number;
  readonly #projectionMode: EmbeddingProjectionMode;
  readonly #fetchFn: FetchLike;

  constructor(options: HttpEmbeddingProviderOptions) {
    this.#endpointUrl = normalizeEmbeddingsEndpointUrl(options.baseUrl);

    if (typeof options.model !== 'string' || options.model.trim().length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'HttpEmbeddingProvider model must be non-empty');
    }
    const model = options.model.trim();

    if (options.apiKey !== undefined && typeof options.apiKey !== 'string') {
      throw new OpcError('VALIDATION_ERROR', 'HttpEmbeddingProvider apiKey must be a string');
    }
    const trimmedApiKey = options.apiKey?.trim();
    const apiKey = trimmedApiKey !== undefined && trimmedApiKey.length > 0 ? trimmedApiKey : undefined;

    const rawProviderId = options.providerId ?? DEFAULT_HTTP_EMBEDDING_PROVIDER_ID;
    if (typeof rawProviderId !== 'string' || rawProviderId.trim().length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'HttpEmbeddingProvider providerId must be non-empty');
    }
    const providerId = rawProviderId.trim();

    const rawProjectionMode = options.projectionMode ?? 'strict';
    if (typeof rawProjectionMode !== 'string' || !ALLOWED_PROJECTION_MODES.has(rawProjectionMode)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `HttpEmbeddingProvider projectionMode must be one of 'strict', 'truncate_l2', or 'folded_l2'`,
        { projectionMode: rawProjectionMode },
      );
    }
    const projectionMode: EmbeddingProjectionMode = rawProjectionMode;

    const rawIndexVersion =
      options.indexVersion ?? `http:${model}:${EMBEDDING_DIMENSIONS}d:${projectionMode}`;
    if (typeof rawIndexVersion !== 'string' || rawIndexVersion.trim().length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'HttpEmbeddingProvider indexVersion must be non-empty');
    }
    const indexVersion = rawIndexVersion.trim();

    const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_EMBEDDING_TIMEOUT_MS;
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_HTTP_EMBEDDING_TIMEOUT_MS
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `HttpEmbeddingProvider timeoutMs must be a positive integer <= ${MAX_HTTP_EMBEDDING_TIMEOUT_MS}`,
        { timeoutMs },
      );
    }

    const maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_HTTP_EMBEDDING_MAX_RESPONSE_BYTES;
    if (
      typeof maxResponseBytes !== 'number' ||
      !Number.isInteger(maxResponseBytes) ||
      maxResponseBytes < MIN_HTTP_EMBEDDING_MAX_RESPONSE_BYTES ||
      maxResponseBytes > MAX_HTTP_EMBEDDING_MAX_RESPONSE_BYTES
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `HttpEmbeddingProvider maxResponseBytes must be an integer between ${MIN_HTTP_EMBEDDING_MAX_RESPONSE_BYTES} and ${MAX_HTTP_EMBEDDING_MAX_RESPONSE_BYTES}`,
        { maxResponseBytes },
      );
    }

    const maxVectorLength =
      options.maxVectorLength ?? DEFAULT_HTTP_EMBEDDING_MAX_VECTOR_LENGTH;
    if (
      typeof maxVectorLength !== 'number' ||
      !Number.isInteger(maxVectorLength) ||
      maxVectorLength < MIN_HTTP_EMBEDDING_MAX_VECTOR_LENGTH ||
      maxVectorLength > MAX_HTTP_EMBEDDING_MAX_VECTOR_LENGTH
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `HttpEmbeddingProvider maxVectorLength must be an integer between ${MIN_HTTP_EMBEDDING_MAX_VECTOR_LENGTH} and ${MAX_HTTP_EMBEDDING_MAX_VECTOR_LENGTH}`,
        { maxVectorLength },
      );
    }

    if (options.fetchFn !== undefined && typeof options.fetchFn !== 'function') {
      throw new OpcError('VALIDATION_ERROR', 'HttpEmbeddingProvider fetchFn must be a function');
    }

    this.#model = model;
    this.#apiKey = apiKey;
    this.#providerId = providerId;
    this.#indexVersion = indexVersion;
    this.#timeoutMs = timeoutMs;
    this.#maxResponseBytes = maxResponseBytes;
    this.#maxVectorLength = maxVectorLength;
    this.#projectionMode = projectionMode;
    this.#fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  describe(): EmbeddingProviderDescriptor {
    return {
      providerId: this.#providerId,
      indexVersion: this.#indexVersion,
      dimensions: EMBEDDING_DIMENSIONS,
      transport: 'external',
    };
  }

  async embed(text: string): Promise<readonly number[]> {
    if (typeof text !== 'string') {
      throw new OpcError('VALIDATION_ERROR', 'Embedding input text must be a string');
    }
    const trimmedText = text.trim();
    if (trimmedText.length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'Embedding input text must be non-empty');
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (this.#apiKey !== undefined) {
      headers['Authorization'] = `Bearer ${this.#apiKey}`;
    }

    const requestBody = JSON.stringify({
      model: this.#model,
      input: trimmedText,
      ...(this.#projectionMode === 'strict' ? { dimensions: EMBEDDING_DIMENSIONS } : {}),
    });

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Embedding provider request timed out',
          { providerId: this.#providerId, timeoutMs: this.#timeoutMs },
        ),
      );
    }, this.#timeoutMs);

    try {
      let response: Response;
      try {
        response = await this.#fetchFn(this.#endpointUrl, {
          method: 'POST',
          headers,
          body: requestBody,
          signal: controller.signal,
        });
      } catch {
        if (timedOut) {
          throw new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            'Embedding provider request timed out',
            { providerId: this.#providerId, timeoutMs: this.#timeoutMs },
          );
        }
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Embedding provider network request failed',
          { providerId: this.#providerId },
        );
      }

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new OpcError(
          mapHttpStatusToErrorCode(response.status),
          `Embedding provider returned HTTP ${response.status}`,
          {
            providerId: this.#providerId,
            status: response.status,
          },
        );
      }

      const rawContentLength = response.headers?.get?.('content-length')?.trim();
      if (rawContentLength !== undefined && /^\d+$/.test(rawContentLength)) {
        const declaredLength = Number(rawContentLength);
        if (!Number.isSafeInteger(declaredLength) || declaredLength > this.#maxResponseBytes) {
          await response.body?.cancel?.().catch(() => undefined);
          throw new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            'Embedding provider response exceeded maximum size limit',
            {
              providerId: this.#providerId,
              maxResponseBytes: this.#maxResponseBytes,
            },
          );
        }
      }

      let rawBody: string;
      let exceededResponseLimit = false;
      try {
        if (
          response.body !== null &&
          response.body !== undefined &&
          typeof response.body.getReader === 'function'
        ) {
          const reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              if (value !== undefined) {
                const chunk =
                  value instanceof Uint8Array
                    ? value
                    : new Uint8Array(value as ArrayBufferLike);
                totalBytes += chunk.byteLength;
                if (totalBytes > this.#maxResponseBytes) {
                  exceededResponseLimit = true;
                  await reader.cancel().catch(() => undefined);
                  break;
                }
                chunks.push(chunk);
              }
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // Ignore if stream lock was already released or cancelled.
            }
          }
          rawBody = exceededResponseLimit ? '' : Buffer.concat(chunks, totalBytes).toString('utf8');
        } else {
          rawBody = await response.text();
          if (Buffer.byteLength(rawBody, 'utf8') > this.#maxResponseBytes) {
            exceededResponseLimit = true;
          }
        }
      } catch {
        if (timedOut) {
          throw new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            'Embedding provider request timed out',
            { providerId: this.#providerId, timeoutMs: this.#timeoutMs },
          );
        }
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Embedding provider returned unreadable or invalid JSON response',
          { providerId: this.#providerId },
        );
      }

      if (exceededResponseLimit) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Embedding provider response exceeded maximum size limit',
          {
            providerId: this.#providerId,
            maxResponseBytes: this.#maxResponseBytes,
          },
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Embedding provider returned unreadable or invalid JSON response',
          { providerId: this.#providerId },
        );
      }

      if (!isRecord(parsed) || !Array.isArray(parsed['data'])) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Embedding provider response missing data[0].embedding array',
          { providerId: this.#providerId, model: this.#model },
        );
      }

      if (parsed['data'].length !== 1) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          parsed['data'].length > 1
            ? 'Embedding provider returned unexpected multiple embeddings for single input'
            : 'Embedding provider response missing data[0].embedding array',
          { providerId: this.#providerId, model: this.#model },
        );
      }

      const firstEntry = parsed['data'][0];
      if (!isRecord(firstEntry) || !Array.isArray(firstEntry['embedding'])) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Embedding provider response missing data[0].embedding array',
          { providerId: this.#providerId, model: this.#model },
        );
      }

      return projectAndNormalizeEmbedding(
        firstEntry['embedding'],
        this.#projectionMode,
        this.#providerId,
        this.#model,
        this.#maxVectorLength,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
