import { OpcError, nonNegativeMicroUsd, type MicroUsd } from '@opc/shared';
import type {
  McpGatewayPort,
  McpToolCallRequest,
  McpToolCallResult,
  McpToolDescriptor,
} from '../ports/mcp-port.js';
import { delayWithAbort } from './abort.js';

export type MockMcpFaultMode = 'none' | 'unknown_effect' | 'tool_error' | 'transport_error';

/**
 * Custom offline tool registration supported by `MockMcpServer`.
 */
export interface MockMcpToolDefinition {
  readonly descriptor: McpToolDescriptor;
  readonly execute: (
    args: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
}

/**
 * Configuration options for the offline deterministic `MockMcpServer`.
 */
export interface MockMcpServerOptions {
  readonly delayMs?: number;
  readonly faultMode?: MockMcpFaultMode;
  readonly costMicroUsd?: MicroUsd;
  readonly additionalTools?: readonly MockMcpToolDefinition[];
}

function dedupeLines(text: string): { readonly text: string; readonly removedCount: number } {
  if (text.length === 0) {
    return { text: '', removedCount: 0 };
  }

  const normalized = text.replace(/\r\n/g, '\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  const lines = hasTrailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n');

  const seen = new Set<string>();
  const uniqueLines: string[] = [];
  let removedCount = 0;

  for (const line of lines) {
    if (seen.has(line)) {
      removedCount += 1;
    } else {
      seen.add(line);
      uniqueLines.push(line);
    }
  }

  const dedupedText = uniqueLines.join('\n') + (hasTrailingNewline ? '\n' : '');
  return {
    text: dedupedText,
    removedCount,
  };
}

const TEXT_DEDUPE_LINES_TOOL: MockMcpToolDefinition = {
  descriptor: {
    name: 'text.dedupe_lines',
    description:
      'Deterministically deduplicates lines while preserving first-seen order and trailing newline.',
    riskTier: 'T0',
    idempotent: true,
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      required: ['text', 'removedCount'],
      properties: {
        text: { type: 'string' },
        removedCount: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  execute: (args) => {
    const rawText = args['text'];
    if (typeof rawText !== 'string') {
      throw new OpcError('VALIDATION_ERROR', 'Argument "text" must be a string', {
        toolName: 'text.dedupe_lines',
      });
    }
    return dedupeLines(rawText);
  },
};

/**
 * Deterministic, zero-network offline `McpGatewayPort` implementation for tests and probes.
 */
export class MockMcpServer implements McpGatewayPort {
  readonly #tools = new Map<string, MockMcpToolDefinition>();
  readonly #calls: McpToolCallRequest[] = [];
  readonly #delayMs: number;
  readonly #costMicroUsd: MicroUsd;
  #faultMode: MockMcpFaultMode;

  constructor(options: MockMcpServerOptions = {}) {
    this.#delayMs = options.delayMs ?? 0;
    this.#faultMode = options.faultMode ?? 'none';
    this.#costMicroUsd = nonNegativeMicroUsd(options.costMicroUsd ?? 0n);

    this.#tools.set(TEXT_DEDUPE_LINES_TOOL.descriptor.name, TEXT_DEDUPE_LINES_TOOL);
    if (options.additionalTools !== undefined) {
      for (const tool of options.additionalTools) {
        this.#tools.set(tool.descriptor.name, tool);
      }
    }
  }

  setFaultMode(mode: MockMcpFaultMode): void {
    this.#faultMode = mode;
  }

  getCalls(): readonly McpToolCallRequest[] {
    return [...this.#calls];
  }

  resetCalls(): void {
    this.#calls.length = 0;
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    return Array.from(this.#tools.values(), (tool) => tool.descriptor);
  }

  async callTool(req: McpToolCallRequest, signal?: AbortSignal): Promise<McpToolCallResult> {
    this.#calls.push(req);
    await delayWithAbort(this.#delayMs, signal);

    if (this.#faultMode === 'unknown_effect') {
      throw new OpcError(
        'UNKNOWN_EXTERNAL_EFFECT',
        `Mock MCP transport outcome unknown for tool "${req.toolName}"`,
        {
          callId: req.callId,
          toolName: req.toolName,
        },
      );
    }

    if (this.#faultMode === 'transport_error') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Mock MCP transport error invoking "${req.toolName}"`,
        {
          callId: req.callId,
          toolName: req.toolName,
        },
      );
    }

    if (this.#faultMode === 'tool_error') {
      return {
        callId: req.callId,
        toolName: req.toolName,
        isError: true,
        output: {
          error: `Scripted mock tool failure for "${req.toolName}"`,
        },
        durationMs: this.#delayMs,
        costMicroUsd: this.#costMicroUsd,
      };
    }

    const tool = this.#tools.get(req.toolName);
    if (tool === undefined) {
      throw new OpcError('VALIDATION_ERROR', `Unknown mock MCP tool: "${req.toolName}"`, {
        callId: req.callId,
        toolName: req.toolName,
      });
    }

    const output = tool.execute(req.arguments);
    return {
      callId: req.callId,
      toolName: req.toolName,
      isError: false,
      output,
      durationMs: this.#delayMs,
      costMicroUsd: this.#costMicroUsd,
    };
  }
}
