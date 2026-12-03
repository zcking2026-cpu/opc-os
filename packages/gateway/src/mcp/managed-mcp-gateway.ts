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
  readonly tenantVisible?: boolean;
  readonly bindingToken?: string;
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
  readonly tenantVisible: boolean;
  readonly bindingToken: string | undefined;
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

const ANALYZE_SOURCES_INPUT_SCHEMA = z
  .object({
    sources: z
      .array(
        z
          .object({
            id: z.string().trim().min(1),
            title: z.string().trim().min(1),
            text: z.string().min(1),
          })
          .strict(),
      )
      .min(1)
      .max(20),
    dimensions: z.array(z.string().trim().min(1)).min(1).max(12),
    maxExcerptChars: z.number().int().min(40).max(600).optional(),
  })
  .strict();

type AnalyzeSourcesInput = z.infer<typeof ANALYZE_SOURCES_INPUT_SCHEMA>;

function tokenizeDimensionQuery(dimension: string): readonly string[] {
  const normalized = dimension.trim().toLowerCase();
  const tokens: string[] = [];
  const seen = new Set<string>();
  const addToken = (tok: string): void => {
    if (tok.length > 0 && !seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  };

  if (normalized.length > 0) {
    addToken(normalized);
  }

  for (const match of normalized.matchAll(/[a-z0-9_]+/g)) {
    const word = match[0];
    if (word.length >= 2) {
      addToken(word);
    }
  }

  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = match[0];
    if (seg.length === 1) {
      addToken(seg);
      continue;
    }
    addToken(seg);
    for (let i = 0; i <= seg.length - 2; i += 1) {
      addToken(seg.slice(i, i + 2));
    }
  }

  return tokens;
}

function countDeterministicWords(text: string): number {
  let count = 0;
  for (const _m of text.matchAll(/[A-Za-z0-9_]+|[\u4e00-\u9fff]/g)) {
    count += 1;
  }
  return count;
}

function truncateExcerpt(line: string, maxChars: number): string {
  if (line.length <= maxChars) {
    return line;
  }
  return `${line.slice(0, Math.max(1, maxChars - 1))}…`;
}

function analyzeSourcesDeterministically(input: AnalyzeSourcesInput): Record<string, unknown> {
  const maxExcerptChars = input.maxExcerptChars ?? 220;

  interface IndexedSource {
    readonly id: string;
    readonly title: string;
    readonly lines: readonly { readonly lineNumber: number; readonly text: string }[];
    readonly nonEmptyLines: readonly { readonly lineNumber: number; readonly text: string }[];
  }

  const indexedSources: IndexedSource[] = [];
  const sourceMetrics: Array<Record<string, unknown>> = [];

  for (const src of input.sources) {
    const normalized = src.text.replace(/\r\n/g, '\n');
    const rawLines = normalized.split('\n');
    const lines = rawLines.map((lineText, idx) => ({
      lineNumber: idx + 1,
      text: lineText.trim(),
    }));
    const nonEmptyLines = lines.filter((l) => l.text.length > 0);
    indexedSources.push({
      id: src.id,
      title: src.title,
      lines,
      nonEmptyLines,
    });
    sourceMetrics.push({
      id: src.id,
      title: src.title,
      lineCount: lines.length,
      nonEmptyLineCount: nonEmptyLines.length,
      wordCount: countDeterministicWords(normalized),
      charCount: normalized.length,
    });
  }

  const citationsMap = new Map<string, Record<string, unknown>>();
  const dimensionMatrix: Array<Record<string, unknown>> = [];
  const summaryLines: string[] = [
    `# Deterministic Source Analysis (${input.sources.length} sources, ${input.dimensions.length} dimensions)`,
    '',
    '## Source Metrics',
    ...sourceMetrics.map(
      (m) =>
        `- **${String(m['title'])}** (\`${String(m['id'])}\`): ${String(m['lineCount'])} lines (${String(m['nonEmptyLineCount'])} non-empty), ${String(m['wordCount'])} words, ${String(m['charCount'])} chars`,
    ),
    '',
    '## Dimension Matrix',
  ];

  for (const dimension of input.dimensions) {
    const tokens = tokenizeDimensionQuery(dimension);
    const entries: Array<Record<string, unknown>> = [];
    let matchedSourceCount = 0;

    summaryLines.push(`### ${dimension}`);

    for (const src of indexedSources) {
      const candidates = src.nonEmptyLines.length > 0 ? src.nonEmptyLines : src.lines.slice(0, 1);
      let bestLine = candidates[0] ?? { lineNumber: 1, text: '' };
      let bestScore = 0;

      for (const line of candidates) {
        const lower = line.text.toLowerCase();
        let score = 0;
        for (const tok of tokens) {
          if (lower.includes(tok)) {
            score += tok === tokens[0] ? 2 : 1;
          }
        }
        if (score > bestScore) {
          bestScore = score;
          bestLine = line;
        }
      }

      const matched = bestScore > 0;
      if (matched) {
        matchedSourceCount += 1;
      }

      const citation = `[来源: ${src.title} #L${bestLine.lineNumber}]`;
      const excerptBody = truncateExcerpt(bestLine.text, maxExcerptChars);
      const excerpt = excerptBody.length > 0 ? `${excerptBody} ${citation}` : citation;

      entries.push({
        sourceId: src.id,
        sourceTitle: src.title,
        matched,
        score: bestScore,
        lineNumber: bestLine.lineNumber,
        citation,
        excerpt,
      });

      const citKey = `${src.id}#${bestLine.lineNumber}`;
      if (!citationsMap.has(citKey)) {
        citationsMap.set(citKey, {
          sourceId: src.id,
          sourceTitle: src.title,
          lineNumber: bestLine.lineNumber,
          citation,
          excerpt,
        });
      }

      summaryLines.push(`- ${src.title} (${matched ? 'matched' : 'fallback'}): ${excerpt}`);
    }

    summaryLines.push('');
    dimensionMatrix.push({
      dimension,
      matchedSourceCount,
      entries,
    });
  }

  return {
    sourceCount: input.sources.length,
    dimensionCount: input.dimensions.length,
    sourceMetrics,
    dimensionMatrix,
    citations: Array.from(citationsMap.values()),
    markdownSummary: summaryLines.join('\n').trimEnd(),
  };
}

const SANDBOX_SCRIPT_INPUT_SCHEMA = z
  .object({
    command: z.array(z.string().min(1)).min(1),
    image: z.string().min(1).optional(),
    inputFiles: z.record(z.string()).optional(),
    outputFilePaths: z.array(z.string().min(1)).optional(),
    env: z.record(z.string()).optional(),
    networkMode: z.literal('none').optional(),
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
  readonly #companyTools = new Map<string, Map<string, InternalRegisteredTool>>();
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

    this.registerTool({
      name: 'text.analyze_sources',
      description:
        'Deterministically analyzes source texts across dimensions, emitting line-level citations [来源: <title> #L<line>], metrics, matrix, and markdown summary.',
      inputSchema: ANALYZE_SOURCES_INPUT_SCHEMA,
      sideEffect: 'read',
      riskTier: 'T0',
      idempotent: true,
      defaultCostMicroUsd: nonNegativeMicroUsd(0n),
      outputSchema: {
        type: 'object',
        required: [
          'sourceCount',
          'dimensionCount',
          'sourceMetrics',
          'dimensionMatrix',
          'citations',
          'markdownSummary',
        ],
        properties: {
          sourceCount: { type: 'integer', minimum: 1 },
          dimensionCount: { type: 'integer', minimum: 1 },
          sourceMetrics: { type: 'array' },
          dimensionMatrix: { type: 'array' },
          citations: { type: 'array' },
          markdownSummary: { type: 'string' },
        },
        additionalProperties: false,
      },
      execute: (args) => analyzeSourcesDeterministically(args),
    });
  }

  /**
   * Returns whether a registered tool is a deterministic read-only T0 capability (`sideEffect === 'read'`, `idempotent === true`, `riskTier === 'T0'`).
   */
  isDeterministicReadOnlyTool(toolName: string): boolean {
    if (typeof toolName !== 'string') {
      return false;
    }
    const tool = this.#tools.get(toolName);
    return (
      tool !== undefined &&
      tool.sideEffect === 'read' &&
      tool.descriptor.idempotent === true &&
      tool.descriptor.riskTier === 'T0'
    );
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

  #assertCompanyId(companyId: string): string {
    if (typeof companyId !== 'string') {
      throw new OpcError('VALIDATION_ERROR', 'MCP companyId must be a non-empty string');
    }
    const normalized = companyId.trim();
    if (normalized.length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'MCP companyId must be a non-empty string');
    }
    return normalized;
  }

  /**
   * Registers a typed tool scoped exclusively to a single company tenant.
   */
  registerCompanyTool<TInput>(companyId: string, tool: ManagedMcpToolDefinition<TInput>): this {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    if (tool.name.trim().length === 0 || tool.name !== tool.name.trim()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'MCP tool name must be non-empty without leading or trailing whitespace',
      );
    }

    const existing = this.#companyTools.get(normalizedCompanyId);
    if (existing?.has(tool.name)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `MCP tool "${tool.name}" is already registered for company "${normalizedCompanyId}"`,
        {
          companyId: normalizedCompanyId,
          toolName: tool.name,
        },
      );
    }

    const entry = this.#buildRegisteredTool(tool);
    let scoped = existing;
    if (scoped === undefined) {
      scoped = new Map<string, InternalRegisteredTool>();
      this.#companyTools.set(normalizedCompanyId, scoped);
    }
    scoped.set(tool.name, entry);
    return this;
  }

  /**
   * Validates and atomically registers or replaces a tool scoped exclusively to a single company tenant.
   */
  replaceCompanyTool<TInput>(companyId: string, tool: ManagedMcpToolDefinition<TInput>): this {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    const entry = this.#buildRegisteredTool(tool);
    let scoped = this.#companyTools.get(normalizedCompanyId);
    if (scoped === undefined) {
      scoped = new Map<string, InternalRegisteredTool>();
      this.#companyTools.set(normalizedCompanyId, scoped);
    }
    scoped.set(tool.name, entry);
    return this;
  }

  #getTenantVisibleGlobalTool(toolName: string): InternalRegisteredTool | undefined {
    const entry = this.#tools.get(toolName);
    return entry !== undefined && entry.tenantVisible ? entry : undefined;
  }

  /**
   * Returns whether a tool is dispatchable for the given company (company-scoped OR tenant-visible global built-in).
   */
  hasCompanyTool(companyId: string, toolName: string): boolean {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    if (typeof toolName !== 'string') {
      return false;
    }
    return (
      (this.#companyTools.get(normalizedCompanyId)?.has(toolName) ?? false) ||
      this.#getTenantVisibleGlobalTool(toolName) !== undefined
    );
  }

  /**
   * Returns whether a tool is registered specifically in the given company's tenant scope.
   */
  hasScopedCompanyTool(companyId: string, toolName: string): boolean {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    if (typeof toolName !== 'string') {
      return false;
    }
    return this.#companyTools.get(normalizedCompanyId)?.has(toolName) ?? false;
  }

  /**
   * Returns the current `bindingToken` for a company-scoped tool, or `undefined` if not registered or unbound.
   */
  getCompanyToolBindingToken(companyId: string, toolName: string): string | undefined {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    if (typeof toolName !== 'string') {
      return undefined;
    }
    return this.#companyTools.get(normalizedCompanyId)?.get(toolName)?.bindingToken;
  }

  /**
   * Unregisters a tool ONLY from the given company's tenant scope (never affecting other companies or global tools).
   */
  unregisterCompanyTool(companyId: string, toolName: string): boolean {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    if (typeof toolName !== 'string') {
      return false;
    }
    const scoped = this.#companyTools.get(normalizedCompanyId);
    if (scoped === undefined) {
      return false;
    }
    const deleted = scoped.delete(toolName);
    if (scoped.size === 0) {
      this.#companyTools.delete(normalizedCompanyId);
    }
    return deleted;
  }

  /**
   * Unregisters a tool from the given company's tenant scope ONLY if its current `bindingToken`
   * exactly matches `bindingToken` (preventing stale cleanup from deleting a newer registration).
   */
  unregisterCompanyToolIfTokenMatches(
    companyId: string,
    toolName: string,
    bindingToken: string,
  ): boolean {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    if (
      typeof toolName !== 'string' ||
      typeof bindingToken !== 'string' ||
      bindingToken.length === 0
    ) {
      return false;
    }
    const scoped = this.#companyTools.get(normalizedCompanyId);
    if (scoped === undefined) {
      return false;
    }
    const existing = scoped.get(toolName);
    if (existing === undefined || existing.bindingToken !== bindingToken) {
      return false;
    }
    const deleted = scoped.delete(toolName);
    if (scoped.size === 0) {
      this.#companyTools.delete(normalizedCompanyId);
    }
    return deleted;
  }

  /**
   * Returns whether a tool visible to the given company is a deterministic read-only T0 capability
   * (checking company-scoped override first, then tenant-visible global built-in scope).
   */
  isDeterministicReadOnlyToolForCompany(companyId: string, toolName: string): boolean {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    if (typeof toolName !== 'string') {
      return false;
    }
    const tool =
      this.#companyTools.get(normalizedCompanyId)?.get(toolName) ??
      this.#getTenantVisibleGlobalTool(toolName);
    return (
      tool !== undefined &&
      tool.sideEffect === 'read' &&
      tool.descriptor.idempotent === true &&
      tool.descriptor.riskTier === 'T0'
    );
  }

  /**
   * Lists tenant-visible global built-in tools merged with the given company's scoped tools
   * (company overrides same-name global tools; global tools with `tenantVisible: false` are excluded).
   */
  async listToolsForCompany(companyId: string): Promise<McpToolDescriptor[]> {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    const baseTools = (await this.listTools()).filter(
      (descriptor) => this.#tools.get(descriptor.name)?.tenantVisible !== false,
    );
    const scoped = this.#companyTools.get(normalizedCompanyId);
    if (scoped === undefined || scoped.size === 0) {
      return baseTools;
    }

    const merged = new Map<string, McpToolDescriptor>();
    for (const descriptor of baseTools) {
      merged.set(descriptor.name, descriptor);
    }
    for (const [name, entry] of scoped.entries()) {
      merged.set(name, entry.descriptor);
    }
    return Array.from(merged.values());
  }

  /**
   * Invokes a tool within a company's tenant scope (resolving company-scoped tool first, then tenant-visible global built-in).
   */
  async callToolForCompany(
    companyId: string,
    req: McpToolCallRequest,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    throwIfAborted(signal);

    const tool =
      this.#companyTools.get(normalizedCompanyId)?.get(req.toolName) ??
      this.#getTenantVisibleGlobalTool(req.toolName);
    if (tool === undefined) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `Unknown MCP tool: "${req.toolName}"`, {
        callId: req.callId,
        toolName: req.toolName,
        companyId: normalizedCompanyId,
      });
    }

    return this.#executeResolvedTool(tool, req, signal);
  }

  /**
   * Returns a tenant-scoped `McpGatewayPort` adapter bound to a single company.
   */
  forCompany(companyId: string): McpGatewayPort & {
    isDeterministicReadOnlyTool(toolName: string): boolean;
    replaceTool<TInput>(tool: ManagedMcpToolDefinition<TInput>): void;
    unregisterTool(toolName: string): boolean;
    unregisterToolIfTokenMatches(toolName: string, bindingToken: string): boolean;
    getToolBindingToken(toolName: string): string | undefined;
    hasTool(toolName: string): boolean;
  } {
    const normalizedCompanyId = this.#assertCompanyId(companyId);
    return {
      listTools: () => this.listToolsForCompany(normalizedCompanyId),
      callTool: (req, signal) => this.callToolForCompany(normalizedCompanyId, req, signal),
      isDeterministicReadOnlyTool: (toolName) =>
        this.isDeterministicReadOnlyToolForCompany(normalizedCompanyId, toolName),
      replaceTool: <TInput>(tool: ManagedMcpToolDefinition<TInput>): void => {
        this.replaceCompanyTool(normalizedCompanyId, tool);
      },
      unregisterTool: (toolName) => this.unregisterCompanyTool(normalizedCompanyId, toolName),
      unregisterToolIfTokenMatches: (toolName, bindingToken) =>
        this.unregisterCompanyToolIfTokenMatches(normalizedCompanyId, toolName, bindingToken),
      getToolBindingToken: (toolName) =>
        this.getCompanyToolBindingToken(normalizedCompanyId, toolName),
      hasTool: (toolName) => this.hasCompanyTool(normalizedCompanyId, toolName),
    };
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
      tenantVisible: tool.tenantVisible !== false,
      bindingToken: tool.bindingToken,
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

    return this.#executeResolvedTool(tool, req, signal);
  }

  async #executeResolvedTool(
    tool: InternalRegisteredTool,
    req: McpToolCallRequest,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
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
