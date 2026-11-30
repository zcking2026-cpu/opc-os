import type { MicroUsd } from '@opc/shared';

/**
 * Side-effect / risk classification tier for MCP tools (T0 = pure / read-only).
 */
export type McpToolRiskTier = 'T0' | 'T1' | 'T2' | 'T3';

/**
 * Metadata and JSON schema descriptor for an exposed MCP tool.
 */
export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly riskTier: McpToolRiskTier;
  readonly idempotent: boolean;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
}

/**
 * Serializable request envelope to invoke an MCP tool.
 */
export interface McpToolCallRequest {
  readonly callId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly idempotencyKey?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

/**
 * Deterministic result returned by `McpGatewayPort.callTool`.
 */
export interface McpToolCallResult {
  readonly callId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly output: Readonly<Record<string, unknown>>;
  readonly durationMs: number;
  readonly costMicroUsd?: MicroUsd;
}

/**
 * Hexagonal port contract for MCP tool servers and gateways.
 */
export interface McpGatewayPort {
  listTools(): Promise<McpToolDescriptor[]>;
  callTool(req: McpToolCallRequest, signal?: AbortSignal): Promise<McpToolCallResult>;
}
