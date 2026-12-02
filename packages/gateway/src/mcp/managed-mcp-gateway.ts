import { OpcError, nonNegativeMicroUsd, type MicroUsd } from '@opc/shared';
import { z } from 'zod';
import type {
  McpGatewayPort,
  McpToolCallRequest,
  McpToolCallResult,
  McpToolDescriptor,
  McpToolRiskTier,
} from '../ports/mcp-port.js';
import type { SandboxRunnerPort } from '../ports/sandbox-port.js';
import { createAbortError, throwIfAborted } from '../testing/abort.js';

export type ManagedMcpSideEffect = 'read' | 'write';

/**
 * Execution context passed to registered `ManagedMcpGateway` tool handlers.
 */
export interface ManagedMcpToolContext {
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly reportCost: (costMicroUsd: MicroUsd) => void;
}

/**
 * Typed tool registration descriptor accepted by `ManagedMcpGateway.registerTool`.
 */
export interface ManagedMcpToolDefinition<TInput = Readonly<Record<string, unknown>>> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  readonly rawInputSchema?: Readonly<Record<string, unknown>>;
  readonly sideEffect: ManagedMcpSideEffect;
  readonly riskTier?: McpToolRiskTier;
  readonly idempotent?: boolean;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly defaultCostMicroUsd?: MicroUsd;
  readonly timeoutMs?: number;
  readonly execute: (
    args: TInput,
    context: ManagedMcpToolContext,
  ) => Promise<Readonly<Record<string, unknown>>> | Readonly<Record<string, unknown>>;
}

/**
 * Configuration options for `ManagedMcpGateway`.
 */
export interface ManagedMcpGatewayOptions {
  readonly defaultTimeoutMs?: number;
}

/**
 * Configuration options for `createSandboxScriptTool`.
 */
export interface SandboxScriptToolOptions {
  readonly name?: string;
  readonly description?: string;
  readonly defaultTimeoutMs?: number;
  readonly defaultImage?: string;
  readonly defaultCostMicroUsd?: MicroUsd;
}

interface InternalRegisteredTool {
  readonly descriptor: McpToolDescriptor;
  readonly inputSchema: z.ZodType<unknown>;
  readonly sideEffect: ManagedMcpSideEffect;
  readonly defaultCostMicroUsd: MicroUsd;
  readonly timeoutMs: number | undefined;
  readonly execute: (
    args: unknown,
    context: ManagedMcpToolContext,
  ) => Promise<Readonly<Record<string, unknown>>> | Readonly<Record<string, unknown>>;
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

function isOptionalZodSchema(schema: z.ZodTypeAny): boolean {
  return (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodNullable
  );
}

function zodSchemaToJsonSchema(schema: z.ZodTypeAny): Readonly<Record<string, unknown>> {
  if (schema instanceof z.ZodOptional) {
    return zodSchemaToJsonSchema(schema.unwrap() as z.ZodTypeAny);
  }
  if (schema instanceof z.ZodDefault) {
    return zodSchemaToJsonSchema(schema._def.innerType as z.ZodTypeAny);
  }
  if (schema instanceof z.ZodNullable) {
    return zodSchemaToJsonSchema(schema.unwrap() as z.ZodTypeAny);
  }
  if (schema instanceof z.ZodString) {
    return { type: 'string' };
  }
  if (schema instanceof z.ZodNumber) {
    return { type: schema.isInt ? 'integer' : 'number' };
  }
  if (schema instanceof z.ZodBoolean) {
    return { type: 'boolean' };
  }
  if (schema instanceof z.ZodLiteral) {
    return { const: schema.value };
  }
  if (schema instanceof z.ZodEnum) {
    return { type: 'string', enum: [...schema.options] };
  }
  if (schema instanceof z.ZodArray) {
    return {
      type: 'array',
      items: zodSchemaToJsonSchema(schema.element as z.ZodTypeAny),
    };
  }
  if (schema instanceof z.ZodRecord) {
    return {
      type: 'object',
      additionalProperties: zodSchemaToJsonSchema(schema.valueSchema as z.ZodTypeAny),
    };
  }
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodTypeAny>;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, fieldSchema] of Object.entries(shape)) {
      properties[key] = zodSchemaToJsonSchema(fieldSchema);
      if (!isOptionalZodSchema(fieldSchema)) {
        required.push(key);
      }
    }
    const result: Record<string, unknown> = {
      type: 'object',
      properties,
      additionalProperties: schema._def.unknownKeys !== 'strict',
    };
    if (required.length > 0) {
      result['required'] = required;
    }
    return result;
  }
  return {};
}

const TEXT_DEDUPE_INPUT_SCHEMA = z
  .object({
    text: z.string(),
  })
  .strict();

const SANDBOX_SCRIPT_INPUT_SCHEMA = z
  .object({
    command: z.array(z.string().min(1)).min(1),
    image: z.string().min(1).optional(),
    inputFiles: z.record(z.string()).optional(),
    outputFilePaths: z.array(z.string().min(1)).optional(),
    env: z.record(z.string()).optional(),
    networkMode: z.enum(['none', 'restricted']).optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .strict();

type SandboxScriptInput = z.infer<typeof SANDBOX_SCRIPT_INPUT_SCHEMA>;

/**
 * Creates a typed tool definition bridging `SandboxRunnerPort` into `ManagedMcpGateway`.
 */
export function createSandboxScriptTool(
  sandboxRunner: SandboxRunnerPort,
  options: SandboxScriptToolOptions = {},
): ManagedMcpToolDefinition<SandboxScriptInput> {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
  return {
    name: options.name ?? 'sandbox.run_script',
    description:
      options.description ??
      'Executes a command inside an isolated SandboxRunnerPort container.',
    inputSchema: SANDBOX_SCRIPT_INPUT_SCHEMA,
    sideEffect: 'write',
    riskTier: 'T2',
    idempotent: false,
    ...(options.defaultCostMicroUsd !== undefined
      ? { defaultCostMicroUsd: options.defaultCostMicroUsd }
      : {}),
    execute: async (input, context) => {
      const image = input.image ?? options.defaultImage;
      const result = await sandboxRunner.run({
        runId: context.callId,
        command: input.command,
        networkMode: input.networkMode ?? 'none',
        timeoutMs: input.timeoutMs ?? defaultTimeoutMs,
        signal: context.signal,
        ...(image !== undefined ? { image } : {}),
        ...(input.inputFiles !== undefined ? { inputFiles: input.inputFiles } : {}),
        ...(input.outputFilePaths !== undefined
          ? { outputFilePaths: input.outputFilePaths }
          : {}),
        ...(input.env !== undefined ? { env: input.env } : {}),
      });

      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        outputs: result.outputs,
      };
    },
  };
}

/**
 * Zod-validated, timeout-bounded, AbortSignal-aware `McpGatewayPort` adapter.
 */
export class ManagedMcpGateway implements McpGatewayPort {
  readonly #tools = new Map<string, InternalRegisteredTool>();
  readonly #defaultTimeoutMs: number | undefined;

  constructor(options: ManagedMcpGatewayOptions = {}) {
    if (
      options.defaultTimeoutMs !== undefined &&
      (!Number.isFinite(options.defaultTimeoutMs) || options.defaultTimeoutMs <= 0)
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'ManagedMcpGateway defaultTimeoutMs must be a positive number',
      );
    }

    this.#defaultTimeoutMs = options.defaultTimeoutMs;

    this.registerTool({
      name: 'text.dedupe_lines',
      description:
        'Deterministically deduplicates lines while preserving first-seen order and trailing newline.',
      inputSchema: TEXT_DEDUPE_INPUT_SCHEMA,
      sideEffect: 'read',
      riskTier: 'T0',
      idempotent: true,
      defaultCostMicroUsd: nonNegativeMicroUsd(0n),
      outputSchema: {
        type: 'object',
        required: ['text', 'removedCount'],
        properties: {
          text: { type: 'string' },
          removedCount: { type: 'integer', minimum: 0 },
        },
        additionalProperties: false,
      },
      execute: ({ text }) => dedupeLines(text),
    });
  }

  /**
   * Registers a typed tool with Zod input validation and risk classification.
   */
  registerTool<TInput>(tool: ManagedMcpToolDefinition<TInput>): this {
    if (tool.name.trim().length === 0 || tool.name !== tool.name.trim()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'MCP tool name must be non-empty without leading or trailing whitespace',
      );
    }
    if (this.#tools.has(tool.name)) {
      throw new OpcError('VALIDATION_ERROR', `MCP tool "${tool.name}" is already registered`, {
        toolName: tool.name,
      });
    }

    this.#tools.set(tool.name, this.#buildRegisteredTool(tool));
    return this;
  }

  /**
   * Validates and atomically registers or replaces an existing MCP tool definition.
   */
  replaceTool<TInput>(tool: ManagedMcpToolDefinition<TInput>): this {
    const entry = this.#buildRegisteredTool(tool);
    this.#tools.set(tool.name, entry);
    return this;
  }

  /**
   * Returns whether a tool is currently registered and dispatchable.
   */
  hasTool(toolName: string): boolean {
    return typeof toolName === 'string' && this.#tools.has(toolName);
  }

  /**
   * Immediately unregisters a tool from live dispatch (used on capability quarantine/revocation).
   */
  unregisterTool(toolName: string): boolean {
    return typeof toolName === 'string' && this.#tools.delete(toolName);
  }

  #buildRegisteredTool<TInput>(tool: ManagedMcpToolDefinition<TInput>): InternalRegisteredTool {
    if (tool.name.trim().length === 0 || tool.name !== tool.name.trim()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'MCP tool name must be non-empty without leading or trailing whitespace',
      );
    }
    if (
      tool.timeoutMs !== undefined &&
      (!Number.isFinite(tool.timeoutMs) || tool.timeoutMs <= 0)
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `MCP tool "${tool.name}" timeoutMs must be a positive number`,
      );
    }

    const defaultCostMicroUsd = nonNegativeMicroUsd(tool.defaultCostMicroUsd ?? 0n);
    const riskTier: McpToolRiskTier =
      tool.riskTier ?? (tool.sideEffect === 'read' ? 'T0' : 'T2');
    const idempotent = tool.idempotent ?? tool.sideEffect === 'read';

    const descriptor: McpToolDescriptor = {
      name: tool.name,
      description: tool.description,
      riskTier,
      idempotent,
      inputSchema: tool.rawInputSchema ?? zodSchemaToJsonSchema(tool.inputSchema),
      ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
    };

    return {
      descriptor,
      inputSchema: tool.inputSchema as z.ZodType<unknown>,
      sideEffect: tool.sideEffect,
      defaultCostMicroUsd,
      timeoutMs: tool.timeoutMs,
      execute: (args, context) => tool.execute(args as TInput, context),
    };
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    return Array.from(this.#tools.values(), (entry) => entry.descriptor);
  }

  async callTool(req: McpToolCallRequest, signal?: AbortSignal): Promise<McpToolCallResult> {
    throwIfAborted(signal);

    const tool = this.#tools.get(req.toolName);
    if (tool === undefined) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `Unknown MCP tool: "${req.toolName}"`, {
        callId: req.callId,
        toolName: req.toolName,
      });
    }

    const parsed = tool.inputSchema.safeParse(req.arguments);
    if (!parsed.success) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Invalid arguments for MCP tool "${req.toolName}": ${parsed.error.message}`,
        {
          callId: req.callId,
          toolName: req.toolName,
          issues: parsed.error.issues,
        },
      );
    }

    const effectiveTimeoutMs = tool.timeoutMs ?? this.#defaultTimeoutMs;
    const callController = new AbortController();
    let abortedByCaller = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onCallerAbort: (() => void) | undefined;

    const startedAt = performance.now();
    let reportedCost: MicroUsd | undefined;

    const context: ManagedMcpToolContext = {
      callId: req.callId,
      signal: callController.signal,
      reportCost: (cost: MicroUsd) => {
        reportedCost = nonNegativeMicroUsd(cost);
      },
    };

    try {
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onCallerAbort = (): void => {
          abortedByCaller = true;
          const err = createAbortError(signal);
          callController.abort(err);
          reject(err);
        };

        signal?.addEventListener('abort', onCallerAbort, { once: true });

        if (effectiveTimeoutMs !== undefined) {
          timer = setTimeout(() => {
            timedOut = true;
            const timeoutErr = new OpcError(
              'UNKNOWN_EXTERNAL_EFFECT',
              `MCP tool "${req.toolName}" timed out after ${effectiveTimeoutMs}ms`,
              {
                callId: req.callId,
                toolName: req.toolName,
                timeoutMs: effectiveTimeoutMs,
              },
            );
            callController.abort(timeoutErr);
            reject(timeoutErr);
          }, effectiveTimeoutMs);
        }
      });

      const executionPromise = Promise.resolve().then(() => tool.execute(parsed.data, context));
      const output = await Promise.race([executionPromise, abortPromise]);

      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      return {
        callId: req.callId,
        toolName: req.toolName,
        isError: false,
        output,
        durationMs,
        costMicroUsd: reportedCost ?? tool.defaultCostMicroUsd,
      };
    } catch (err: unknown) {
      if (abortedByCaller || signal?.aborted) {
        throw createAbortError(signal);
      }
      if (timedOut) {
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          `MCP tool "${req.toolName}" timed out after ${effectiveTimeoutMs ?? 0}ms`,
          {
            callId: req.callId,
            toolName: req.toolName,
          },
        );
      }
      if (err instanceof OpcError) {
        throw err;
      }

      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      const message = err instanceof Error ? err.message : 'Unknown MCP tool execution error';
      return {
        callId: req.callId,
        toolName: req.toolName,
        isError: true,
        output: { error: message },
        durationMs,
        costMicroUsd: reportedCost ?? tool.defaultCostMicroUsd,
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (onCallerAbort !== undefined) {
        signal?.removeEventListener('abort', onCallerAbort);
      }
    }
  }
}
