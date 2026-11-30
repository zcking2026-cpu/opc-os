import { OpcError, nonNegativeMicroUsd, type MicroUsd } from '@opc/shared';
import type {
  ModelCapabilities,
  ModelFinishReason,
  ModelGatewayPort,
  ModelInvokeRequest,
  ModelStreamEvent,
  ModelTokenUsage,
} from '../ports/model-port.js';
import { delayWithAbort, throwIfAborted } from './abort.js';

export type MockModelFaultMode = 'none' | 'drop_mid_stream' | 'malformed_json' | 'error';

/**
 * Per-call override configuration for scripted `MockModelProvider` responses.
 */
export interface MockModelScriptedResponse {
  readonly chunks?: readonly string[];
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costMicroUsd?: MicroUsd;
  readonly finishReason?: ModelFinishReason;
  readonly chunkDelayMs?: number;
  readonly faultMode?: MockModelFaultMode;
  readonly dropAfterChunks?: number;
  readonly malformedJsonPayload?: string;
  readonly errorMessage?: string;
}

/**
 * Configuration options for the zero-cost offline `MockModelProvider`.
 */
export interface MockModelProviderOptions extends MockModelScriptedResponse {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly maxContextTokens?: number;
  readonly maxOutputTokens?: number;
  readonly scriptedResponses?: readonly MockModelScriptedResponse[];
}

const DEFAULT_CHUNKS: readonly string[] = ['Mock ', 'model ', 'response'];
const DEFAULT_MALFORMED_JSON = '{"status":"incomplete","items":[1,2,';

/**
 * Deterministic, zero-network offline `ModelGatewayPort` implementation for tests and probes.
 */
export class MockModelProvider implements ModelGatewayPort {
  readonly #capabilities: ModelCapabilities;
  readonly #defaults: Required<
    Pick<
      MockModelScriptedResponse,
      | 'chunks'
      | 'inputTokens'
      | 'outputTokens'
      | 'costMicroUsd'
      | 'finishReason'
      | 'chunkDelayMs'
      | 'faultMode'
      | 'dropAfterChunks'
      | 'malformedJsonPayload'
      | 'errorMessage'
    >
  >;
  readonly #scriptedResponses: readonly MockModelScriptedResponse[];
  readonly #calls: ModelInvokeRequest[] = [];

  constructor(options: MockModelProviderOptions = {}) {
    this.#capabilities = {
      providerId: options.providerId ?? 'mock-provider',
      modelId: options.modelId ?? 'mock-model-v1',
      supportsStreaming: true,
      supportsToolCalls: true,
      supportsJsonMode: true,
      maxContextTokens: options.maxContextTokens ?? 128_000,
      maxOutputTokens: options.maxOutputTokens ?? 16_384,
    };
    this.#defaults = {
      chunks: options.chunks ?? DEFAULT_CHUNKS,
      inputTokens: options.inputTokens ?? 16,
      outputTokens: options.outputTokens ?? 8,
      costMicroUsd: options.costMicroUsd ?? nonNegativeMicroUsd(100n),
      finishReason: options.finishReason ?? 'stop',
      chunkDelayMs: options.chunkDelayMs ?? 0,
      faultMode: options.faultMode ?? 'none',
      dropAfterChunks: options.dropAfterChunks ?? 1,
      malformedJsonPayload: options.malformedJsonPayload ?? DEFAULT_MALFORMED_JSON,
      errorMessage: options.errorMessage ?? 'Scripted mock model provider error',
    };
    this.#scriptedResponses = options.scriptedResponses ?? [];
  }

  describe(): ModelCapabilities {
    return this.#capabilities;
  }

  getCalls(): readonly ModelInvokeRequest[] {
    return [...this.#calls];
  }

  resetCalls(): void {
    this.#calls.length = 0;
  }

  async *invokeStream(
    req: ModelInvokeRequest,
    signal?: AbortSignal,
  ): AsyncIterable<ModelStreamEvent> {
    throwIfAborted(signal);

    const callIndex = this.#calls.length;
    this.#calls.push(req);

    const scripted = this.#scriptedResponses[callIndex];
    const faultMode = scripted?.faultMode ?? this.#defaults.faultMode;
    const chunkDelayMs = scripted?.chunkDelayMs ?? this.#defaults.chunkDelayMs;
    const dropAfterChunks = scripted?.dropAfterChunks ?? this.#defaults.dropAfterChunks;
    const malformedJsonPayload =
      scripted?.malformedJsonPayload ?? this.#defaults.malformedJsonPayload;
    const errorMessage = scripted?.errorMessage ?? this.#defaults.errorMessage;
    const finishReason = scripted?.finishReason ?? this.#defaults.finishReason;

    if (faultMode === 'error') {
      throw new OpcError('VALIDATION_ERROR', errorMessage, {
        requestId: req.requestId,
        providerId: this.#capabilities.providerId,
      });
    }

    const chunks =
      faultMode === 'malformed_json'
        ? [malformedJsonPayload]
        : (scripted?.chunks ?? this.#defaults.chunks);

    const usage: ModelTokenUsage = {
      inputTokens: scripted?.inputTokens ?? this.#defaults.inputTokens,
      outputTokens: scripted?.outputTokens ?? this.#defaults.outputTokens,
      costMicroUsd: nonNegativeMicroUsd(
        scripted?.costMicroUsd ?? this.#defaults.costMicroUsd,
      ),
    };

    let fullText = '';
    for (let index = 0; index < chunks.length; index++) {
      const delta = chunks[index];
      if (delta === undefined) {
        continue;
      }

      await delayWithAbort(chunkDelayMs, signal);
      fullText += delta;
      yield {
        type: 'chunk',
        delta,
        index,
      };

      if (faultMode === 'drop_mid_stream' && index + 1 >= dropAfterChunks) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Mock model stream dropped mid-flight after partial output',
          {
            requestId: req.requestId,
            emittedChunks: index + 1,
          },
        );
      }
    }

    throwIfAborted(signal);

    if (faultMode === 'drop_mid_stream') {
      throw new OpcError(
        'UNKNOWN_EXTERNAL_EFFECT',
        'Mock model stream dropped before completion',
        {
          requestId: req.requestId,
          emittedChunks: chunks.length,
        },
      );
    }

    yield {
      type: 'usage',
      usage,
    };

    yield {
      type: 'done',
      finishReason,
      fullText,
      usage,
    };
  }
}
