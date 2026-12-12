import { OpcError, nonNegativeMicroUsd, type MicroUsd, type OpcErrorCode } from '@opc/shared';
import type {
  ModelCapabilities,
  ModelFinishReason,
  ModelGatewayPort,
  ModelInvokeRequest,
  ModelStreamEvent,
  ModelTokenUsage,
} from '../ports/model-port.js';
import { createAbortError, throwIfAborted } from '../testing/abort.js';
import {
  DEFAULT_HTTP_GATEWAY_MAX_RESPONSE_BYTES,
  readBoundedResponseText,
  validateMaxResponseBytes,
} from '../http-response-bounds.js';
import {
  catalogEntryToCapabilities,
  type ModelCatalogEntry,
} from './model-catalog.js';

const TOKENS_PER_MILLION = 1_000_000n;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_ERROR_BODY_CHARS = 512;
const MAX_ERROR_BODY_BYTES = 4_096;

/**
 * Per-million-token pricing rates in integer micro-USD (`1 USD = 1_000_000n`).
 */
export interface ModelPricing {
  readonly inputMicroUsdPerMillion: bigint;
  readonly outputMicroUsdPerMillion: bigint;
}

/**
 * Minimal `fetch`-compatible function signature for dependency injection in tests.
 */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Configuration options for `HttpModelGateway`.
 */
export interface HttpModelGatewayOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly defaultModel: string;
  readonly pricingByModel: Readonly<Record<string, ModelPricing>>;
  readonly models?: readonly ModelCatalogEntry[];
  readonly providerId?: string;
  readonly maxContextTokens?: number;
  readonly maxOutputTokens?: number;
  readonly supportsToolCalls?: boolean;
  readonly supportsJsonMode?: boolean;
  readonly supportsVision?: boolean;
  readonly supportsReasoningEffort?: boolean;
  readonly maxImageInputTokensEstimate?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly fetchFn?: FetchLike;
}

function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Computes exact `MicroUsd` cost from integer token counts using pure `BigInt` ceiling division.
 */
export function calculateModelCostMicroUsd(
  inputTokens: number,
  outputTokens: number,
  pricing: ModelPricing,
): MicroUsd {
  if (!Number.isInteger(inputTokens) || inputTokens < 0) {
    throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Provider returned invalid input token count', {
      inputTokens,
    });
  }
  if (!Number.isInteger(outputTokens) || outputTokens < 0) {
    throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Provider returned invalid output token count', {
      outputTokens,
    });
  }

  const inputCost = ceilDivBigInt(
    BigInt(inputTokens) * pricing.inputMicroUsdPerMillion,
    TOKENS_PER_MILLION,
  );
  const outputCost = ceilDivBigInt(
    BigInt(outputTokens) * pricing.outputMicroUsdPerMillion,
    TOKENS_PER_MILLION,
  );
  return nonNegativeMicroUsd(inputCost + outputCost);
}

function normalizeEndpointUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new OpcError('VALIDATION_ERROR', 'HttpModelGateway baseUrl must be a valid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OpcError('VALIDATION_ERROR', 'HttpModelGateway baseUrl must use http or https');
  }

  const trimmed = baseUrl.replace(/\/+$/, '');
  return `${trimmed}/chat/completions`;
}

function sanitizeSecret(text: string, apiKey: string | undefined): string {
  if (apiKey === undefined || apiKey.length === 0) {
    return text;
  }
  return text.split(apiKey).join('[REDACTED]');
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

function mapFinishReason(raw: unknown): ModelFinishReason | undefined {
  if (typeof raw !== 'string' || raw.length === 0) {
    return undefined;
  }
  if (raw === 'stop' || raw === 'length' || raw === 'tool_calls') {
    return raw;
  }
  if (raw === 'function_call') {
    return 'tool_calls';
  }
  return 'stop';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractErrorMessage(errorValue: unknown, apiKey: string | undefined): string {
  if (typeof errorValue === 'string') {
    return sanitizeSecret(errorValue, apiKey);
  }
  if (isRecord(errorValue) && typeof errorValue['message'] === 'string') {
    return sanitizeSecret(errorValue['message'], apiKey);
  }
  return 'Upstream model provider error';
}

function parseUsageRecord(
  usageValue: unknown,
  pricing: ModelPricing,
): ModelTokenUsage | undefined {
  if (!isRecord(usageValue)) {
    return undefined;
  }

  const rawInput = usageValue['prompt_tokens'] ?? usageValue['input_tokens'];
  const rawOutput = usageValue['completion_tokens'] ?? usageValue['output_tokens'];

  if (typeof rawInput !== 'number' || typeof rawOutput !== 'number') {
    return undefined;
  }

  return {
    inputTokens: rawInput,
    outputTokens: rawOutput,
    costMicroUsd: calculateModelCostMicroUsd(rawInput, rawOutput, pricing),
  };
}

/**
 * OpenAI-compatible HTTP SSE streaming adapter implementing `ModelGatewayPort`.
 */
export class HttpModelGateway implements ModelGatewayPort {
  readonly #endpointUrl: string;
  readonly #apiKey: string | undefined;
  readonly #defaultModel: string;
  readonly #pricingByModel: Readonly<Record<string, ModelPricing>>;
  readonly #catalog: readonly ModelCatalogEntry[];
  readonly #supportsReasoningEffort: boolean;
  readonly #capabilities: ModelCapabilities;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #fetchFn: FetchLike;

  constructor(options: HttpModelGatewayOptions) {
    this.#endpointUrl = normalizeEndpointUrl(options.baseUrl);
    if (options.defaultModel.trim().length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'HttpModelGateway defaultModel must be non-empty');
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new OpcError('VALIDATION_ERROR', 'HttpModelGateway timeoutMs must be positive');
    }

    const maxResponseBytes = validateMaxResponseBytes(
      options.maxResponseBytes,
      DEFAULT_HTTP_GATEWAY_MAX_RESPONSE_BYTES,
      'HttpModelGateway maxResponseBytes',
    );

    const mergedPricing: Record<string, ModelPricing> = {};
    const catalogById = new Map<string, ModelCatalogEntry>();

    if (options.models !== undefined) {
      for (const entry of options.models) {
        if (entry.modelId.trim().length === 0) {
          throw new OpcError('VALIDATION_ERROR', 'ModelCatalogEntry modelId must be non-empty');
        }
        if (
          entry.pricing.inputMicroUsdPerMillion < 0n ||
          entry.pricing.outputMicroUsdPerMillion < 0n
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Model pricing for "${entry.modelId}" must be non-negative`,
          );
        }
        mergedPricing[entry.modelId] = {
          inputMicroUsdPerMillion: entry.pricing.inputMicroUsdPerMillion,
          outputMicroUsdPerMillion: entry.pricing.outputMicroUsdPerMillion,
        };
        catalogById.set(entry.modelId, entry);
      }
    }

    for (const [modelName, pricing] of Object.entries(options.pricingByModel)) {
      if (pricing.inputMicroUsdPerMillion < 0n || pricing.outputMicroUsdPerMillion < 0n) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Model pricing for "${modelName}" must be non-negative`,
        );
      }
      mergedPricing[modelName] = {
        inputMicroUsdPerMillion: pricing.inputMicroUsdPerMillion,
        outputMicroUsdPerMillion: pricing.outputMicroUsdPerMillion,
      };
      const existing = catalogById.get(modelName);
      if (existing !== undefined) {
        catalogById.set(modelName, {
          ...existing,
          pricing: mergedPricing[modelName],
        });
      }
    }

    const resolvedProviderId = options.providerId ?? 'http-openai';
    const defaultEntry = catalogById.get(options.defaultModel);

    for (const [modelName, pricing] of Object.entries(mergedPricing)) {
      if (!catalogById.has(modelName)) {
        catalogById.set(modelName, {
          modelId: modelName,
          displayName: modelName,
          providerId: resolvedProviderId,
          pricing,
          maxContextTokens: options.maxContextTokens ?? 128_000,
          maxOutputTokens: options.maxOutputTokens ?? 16_384,
          supportsStreaming: true,
          supportsToolCalls: options.supportsToolCalls ?? true,
          supportsJsonMode: options.supportsJsonMode ?? true,
          ...(options.supportsVision !== undefined
            ? { supportsVision: options.supportsVision }
            : {}),
          ...(options.supportsReasoningEffort !== undefined
            ? { supportsReasoningEffort: options.supportsReasoningEffort }
            : {}),
          ...(options.maxImageInputTokensEstimate !== undefined
            ? { maxImageInputTokensEstimate: options.maxImageInputTokensEstimate }
            : {}),
          supportedTiers: ['T1', 'T2', 'T3', 'T4', 'T5'],
          qualityScore: 90,
          expectedLatencyMs: 500,
          expectedModelCostMicroUsd: nonNegativeMicroUsd(1_000n),
        });
      }
    }

    const resolvedSupportsVision = options.supportsVision ?? defaultEntry?.supportsVision;
    const resolvedMaxImageInputTokensEstimate =
      options.maxImageInputTokensEstimate ?? defaultEntry?.maxImageInputTokensEstimate;
    const fallbackSupportsReasoningEffort = options.supportsReasoningEffort ?? false;

    this.#apiKey = options.apiKey;
    this.#defaultModel = options.defaultModel;
    this.#pricingByModel = mergedPricing;
    this.#catalog = [...catalogById.values()];
    this.#supportsReasoningEffort = fallbackSupportsReasoningEffort;
    this.#timeoutMs = timeoutMs;
    this.#maxResponseBytes = maxResponseBytes;
    this.#fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.#capabilities = {
      providerId: options.providerId ?? defaultEntry?.providerId ?? 'http-openai',
      modelId: options.defaultModel,
      supportsStreaming: defaultEntry?.supportsStreaming ?? true,
      supportsToolCalls: options.supportsToolCalls ?? defaultEntry?.supportsToolCalls ?? true,
      supportsJsonMode: options.supportsJsonMode ?? defaultEntry?.supportsJsonMode ?? true,
      ...(resolvedSupportsVision !== undefined ? { supportsVision: resolvedSupportsVision } : {}),
      supportsReasoningEffort:
        defaultEntry?.supportsReasoningEffort ?? fallbackSupportsReasoningEffort,
      ...(resolvedMaxImageInputTokensEstimate !== undefined
        ? { maxImageInputTokensEstimate: resolvedMaxImageInputTokensEstimate }
        : {}),
      maxContextTokens: options.maxContextTokens ?? defaultEntry?.maxContextTokens ?? 128_000,
      maxOutputTokens: options.maxOutputTokens ?? defaultEntry?.maxOutputTokens ?? 16_384,
    };
  }

  describe(): ModelCapabilities {
    return this.#capabilities;
  }

  listModels(): readonly ModelCapabilities[] {
    return this.#catalog.map((entry) => {
      const caps = catalogEntryToCapabilities(entry);
      return {
        ...caps,
        supportsReasoningEffort: entry.supportsReasoningEffort ?? this.#supportsReasoningEffort,
      };
    });
  }

  getCatalog(): readonly ModelCatalogEntry[] {
    return this.#catalog;
  }

  async *invokeStream(
    req: ModelInvokeRequest,
    signal?: AbortSignal,
  ): AsyncIterable<ModelStreamEvent> {
    throwIfAborted(signal);

    const model = req.model ?? this.#defaultModel;
    if (!Object.hasOwn(this.#pricingByModel, model)) {
      throw new OpcError('VALIDATION_ERROR', `No pricing configured for model "${model}"`, {
        requestId: req.requestId,
        model,
      });
    }
    const pricing = this.#pricingByModel[model];
    if (pricing === undefined) {
      throw new OpcError('VALIDATION_ERROR', `No pricing configured for model "${model}"`, {
        requestId: req.requestId,
        model,
      });
    }

    const requestBody: Record<string, unknown> = {
      model,
      messages: req.messages.map((message) => {
        if (message.role === 'tool') {
          const toolName =
            message.name !== undefined && message.name.length > 0 ? message.name : 'tool';
          return {
            role: 'user',
            content: `[Tool Result: ${toolName}]\n${message.content}`,
          };
        }
        const serializedContent: unknown =
          message.role === 'user' &&
          message.contentParts !== undefined &&
          message.contentParts.length > 0
            ? message.contentParts.map((part) =>
                part.type === 'text'
                  ? { type: 'text', text: part.text }
                  : {
                      type: 'image_url',
                      image_url: {
                        url: part.imageUrl.url,
                        ...(part.imageUrl.detail !== undefined
                          ? { detail: part.imageUrl.detail }
                          : {}),
                      },
                    },
              )
            : message.content;
        const serialized: Record<string, unknown> = {
          role: message.role,
          content: serializedContent,
        };
        if (message.name !== undefined) {
          serialized['name'] = message.name;
        }
        if (message.toolCallId !== undefined) {
          serialized['tool_call_id'] = message.toolCallId;
        }
        return serialized;
      }),
      stream: true,
      stream_options: { include_usage: true },
    };

    if (req.maxOutputTokens !== undefined) {
      requestBody['max_tokens'] = req.maxOutputTokens;
    }
    if (req.temperature !== undefined) {
      requestBody['temperature'] = req.temperature;
    }
    if (req.responseFormat !== undefined) {
      requestBody['response_format'] = { type: req.responseFormat.type };
    }
    const selectedModelCaps =
      this.listModels().find((entry) => entry.modelId === model) ?? this.#capabilities;
    if (
      req.reasoningEffort !== undefined &&
      selectedModelCaps.supportsReasoningEffort === true
    ) {
      const trimmedEffort = req.reasoningEffort.trim();
      if (trimmedEffort.length > 0 && trimmedEffort.toLowerCase() !== 'none') {
        requestBody['reasoning_effort'] = trimmedEffort;
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (this.#apiKey !== undefined && this.#apiKey.length > 0) {
      headers['Authorization'] = `Bearer ${this.#apiKey}`;
    }

    const requestController = new AbortController();
    let abortedByCaller = false;
    let timedOut = false;

    const onCallerAbort = (): void => {
      abortedByCaller = true;
      requestController.abort(signal?.reason);
    };

    signal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      requestController.abort(
        new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          `Model request timed out after ${this.#timeoutMs}ms`,
          { requestId: req.requestId, model },
        ),
      );
    }, this.#timeoutMs);

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      let response: Response;
      try {
        response = await this.#fetchFn(this.#endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
          signal: requestController.signal,
          redirect: 'error',
        });
      } catch (err: unknown) {
        if (abortedByCaller || signal?.aborted) {
          throw createAbortError(signal);
        }
        if (timedOut) {
          throw new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            `Model request timed out after ${this.#timeoutMs}ms`,
            { requestId: req.requestId, model },
          );
        }
        const detailMessage = err instanceof Error ? sanitizeSecret(err.message, this.#apiKey) : 'Network failure';
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          `Model request transport failed: ${detailMessage}`,
          { requestId: req.requestId, model },
        );
      }

      if (!response.ok) {
        let errorDetail = `HTTP ${response.status}`;
        try {
          const text = await readBoundedResponseText(response, {
            maxBytes: MAX_ERROR_BODY_BYTES,
            limitErrorMessage: 'Model error response exceeded limit',
            truncateOnLimit: true,
          });
          if (text.length > 0) {
            const clipped = text.slice(0, MAX_ERROR_BODY_CHARS);
            try {
              const parsedErr: unknown = JSON.parse(clipped);
              if (isRecord(parsedErr) && parsedErr['error'] !== null && parsedErr['error'] !== undefined) {
                errorDetail = extractErrorMessage(parsedErr['error'], this.#apiKey);
              } else {
                errorDetail = sanitizeSecret(clipped, this.#apiKey);
              }
            } catch {
              errorDetail = sanitizeSecret(clipped, this.#apiKey);
            }
          }
        } catch {
          // Keep status-based fallback message
        }

        throw new OpcError(
          mapHttpStatusToErrorCode(response.status),
          `Model provider returned HTTP ${response.status}: ${errorDetail}`,
          {
            requestId: req.requestId,
            model,
            statusCode: response.status,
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
            'Model provider response exceeded maximum size limit',
            {
              requestId: req.requestId,
              model,
              maxResponseBytes: this.#maxResponseBytes,
            },
          );
        }
      }

      if (response.body === null) {
        throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Model response did not include a body stream', {
          requestId: req.requestId,
          model,
        });
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');

      let lineBuffer = '';
      let fullText = '';
      let totalBytes = 0;
      let chunkIndex = 0;
      let finishReason: ModelFinishReason | undefined;
      let latestUsage: ModelTokenUsage | undefined;
      let sawDone = false;

      const processLine = (rawLine: string): ModelStreamEvent | undefined => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line.length === 0 || line.startsWith(':')) {
          return undefined;
        }
        if (!line.startsWith('data:')) {
          return undefined;
        }

        const payloadStr = line.slice(5).trimStart();
        if (payloadStr === '[DONE]') {
          sawDone = true;
          return undefined;
        }
        if (payloadStr.length === 0) {
          return undefined;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(payloadStr);
        } catch {
          throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'Malformed JSON in model SSE stream', {
            requestId: req.requestId,
            model,
          });
        }

        if (!isRecord(parsed)) {
          return undefined;
        }

        // Guard: OpenAI-compatible streams may emit `"error": null` in normal chunks.
        const rawError = parsed['error'];
        if (rawError !== undefined && rawError !== null) {
          const message = extractErrorMessage(rawError, this.#apiKey);
          throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', `Model SSE error: ${message}`, {
            requestId: req.requestId,
            model,
          });
        }

        const parsedUsage = parseUsageRecord(parsed['usage'], pricing);
        if (parsedUsage !== undefined) {
          latestUsage = parsedUsage;
        }

        const choices = parsed['choices'];
        if (Array.isArray(choices) && choices.length > 0) {
          const firstChoice = choices[0];
          if (isRecord(firstChoice)) {
            const mappedFinish = mapFinishReason(firstChoice['finish_reason']);
            if (mappedFinish !== undefined) {
              finishReason = mappedFinish;
            }

            const deltaObj = firstChoice['delta'];
            if (isRecord(deltaObj) && typeof deltaObj['content'] === 'string' && deltaObj['content'].length > 0) {
              const delta = deltaObj['content'];
              fullText += delta;
              const event: ModelStreamEvent = {
                type: 'chunk',
                delta,
                index: chunkIndex,
              };
              chunkIndex += 1;
              return event;
            }
          }
        }

        return undefined;
      };

      while (true) {
        let readResult: Awaited<ReturnType<typeof reader.read>>;
        try {
          readResult = await reader.read();
        } catch (err: unknown) {
          if (abortedByCaller || signal?.aborted) {
            throw createAbortError(signal);
          }
          if (timedOut) {
            throw new OpcError(
              'UNKNOWN_EXTERNAL_EFFECT',
              `Model stream timed out after ${this.#timeoutMs}ms`,
              {
                requestId: req.requestId,
                model,
                emittedChunks: chunkIndex,
              },
            );
          }
          const detail = err instanceof Error ? sanitizeSecret(err.message, this.#apiKey) : 'Stream read failure';
          throw new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            `Model stream interrupted: ${detail}`,
            {
              requestId: req.requestId,
              model,
              emittedChunks: chunkIndex,
            },
          );
        }

        if (readResult.done) {
          const trailing = decoder.decode();
          if (trailing.length > 0) {
            lineBuffer += trailing;
          }
          if (lineBuffer.length > 0) {
            const trailingEvent = processLine(lineBuffer);
            lineBuffer = '';
            if (trailingEvent !== undefined) {
              yield trailingEvent;
            }
          }
          break;
        }

        if (readResult.value !== undefined) {
          totalBytes += readResult.value.byteLength;
          if (totalBytes > this.#maxResponseBytes) {
            await reader.cancel().catch(() => undefined);
            throw new OpcError(
              'UNKNOWN_EXTERNAL_EFFECT',
              'Model provider response exceeded maximum size limit',
              {
                requestId: req.requestId,
                model,
                maxResponseBytes: this.#maxResponseBytes,
              },
            );
          }
        }

        lineBuffer += decoder.decode(readResult.value, { stream: true });
        let newlineIndex = lineBuffer.indexOf('\n');
        while (newlineIndex !== -1) {
          const line = lineBuffer.slice(0, newlineIndex);
          lineBuffer = lineBuffer.slice(newlineIndex + 1);
          const event = processLine(line);
          if (event !== undefined) {
            yield event;
          }
          newlineIndex = lineBuffer.indexOf('\n');
        }
      }

      if (abortedByCaller || signal?.aborted) {
        throw createAbortError(signal);
      }

      if (!sawDone && finishReason === undefined) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Model stream ended without [DONE] or finish_reason',
          {
            requestId: req.requestId,
            model,
            emittedChunks: chunkIndex,
          },
        );
      }

      const usageReported = latestUsage !== undefined;
      const finalUsage: ModelTokenUsage = latestUsage ?? {
        inputTokens: 0,
        outputTokens: 0,
        costMicroUsd: nonNegativeMicroUsd(0n),
      };

      yield {
        type: 'usage',
        usage: finalUsage,
        usageReported,
      };

      yield {
        type: 'done',
        finishReason: finishReason ?? 'stop',
        fullText,
        usage: finalUsage,
        usageReported,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
      if (reader !== undefined) {
        await reader.cancel().catch(() => {});
      }
    }
  }
}
