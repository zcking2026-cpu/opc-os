import { DOMAIN_CONTRACT_VERSION } from '@opc/domain';
import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * External gateway ports, mock providers, sandbox runner, and probes (`@opc/gateway`).
 */
export const GATEWAY_PACKAGE_VERSION = `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}` as const;

export * from './artifacts/local-artifact-store.js';
export * from './ports/model-port.js';
export * from './ports/mcp-port.js';
export * from './ports/sandbox-port.js';
export * from './ports/coding-runtime-port.js';
export * from './coding/sandboxed-coding-runtime.js';
export * from './ports/embedding-port.js';
export * from './embedding/deterministic-embedding-provider.js';
export * from './embedding/http-embedding-provider.js';
export * from './model/http-model-gateway.js';
export * from './model/model-catalog.js';
export * from './mcp/managed-mcp-gateway.js';
export * from './mcp/external-mcp-config-store.js';
export * from './mcp/external-mcp-manager.js';
export * from './notifications/webhook-notifier.js';
export * from './sandbox/docker-sandbox.js';
export * from './probes/types.js';
export * from './probes/sandbox-probe.js';
export * from './probes/model-probe.js';
export * from './probes/codex-live-probe.js';
export * from './probes/coding-cli-probe.js';
export * from './probes/run-probes.js';
export * from './testing/mock-model-provider.js';
export * from './testing/mock-mcp-server.js';
export * from './testing/holdout-fixtures.js';
