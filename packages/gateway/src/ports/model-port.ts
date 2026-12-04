import type { MicroUsd } from '@opc/shared';

export type ModelMessageRole = 'system' | 'user' | 'assistant' | 'tool';

/**
 * Multimodal content part for user messages sent to vision-capable models.
 */
export type ModelContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image_url';
      readonly imageUrl: {
        readonly url: string;
        readonly detail?: 'auto' | 'low' | 'high';
      };
    };

/**
 * Single conversation message sent to a model gateway.
 */
export interface ModelMessage {
  readonly role: ModelMessageRole;
  readonly content: string;
  readonly contentParts?: readonly ModelContentPart[];
  readonly name?: string;
  readonly toolCallId?: string;
}

export type ModelResponseFormat =
  | { readonly type: 'text' }
  | { readonly type: 'json_object' };

/**
 * Static capability metadata declared by a model gateway adapter.
 */
export interface ModelCapabilities {
  readonly providerId: string;
  readonly modelId: string;
  readonly supportsStreaming: boolean;
  readonly supportsToolCalls: boolean;
  readonly supportsJsonMode: boolean;
  readonly supportsVision?: boolean;
  readonly supportsReasoningEffort?: boolean;
  readonly maxImageInputTokensEstimate?: number;
  readonly maxContextTokens: number;
  readonly maxOutputTokens: number;
}

/**
 * Narrow, serializable invocation request for a streaming model gateway.
 */
export interface ModelInvokeRequest {
  readonly requestId: string;
  readonly model?: string;
  readonly messages: readonly ModelMessage[];
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly reasoningEffort?: string;
  readonly responseFormat?: ModelResponseFormat;
  readonly metadata?: Readonly<Record<string, string>>;
}

/**
 * Exact token counts and micro-USD cost reported for a model invocation.
 */
export interface ModelTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicroUsd: MicroUsd;
}

export type ModelFinishReason = 'stop' | 'length' | 'tool_calls';

/**
 * Discriminated union of events emitted by `ModelGatewayPort.invokeStream`.
 */
export type ModelStreamEvent =
  | {
      readonly type: 'chunk';
      readonly delta: string;
      readonly index: number;
    }
  | {
      readonly type: 'usage';
      readonly usage: ModelTokenUsage;
      readonly usageReported?: boolean;
    }
  | {
      readonly type: 'done';
      readonly finishReason: ModelFinishReason;
      readonly fullText: string;
      readonly usage: ModelTokenUsage;
      readonly usageReported?: boolean;
    };

/**
 * Hexagonal port contract for LLM / foundation-model providers.
 */
export interface ModelGatewayPort {
  describe(): ModelCapabilities;
  listModels?(): readonly ModelCapabilities[];
  invokeStream(req: ModelInvokeRequest, signal?: AbortSignal): AsyncIterable<ModelStreamEvent>;
}
