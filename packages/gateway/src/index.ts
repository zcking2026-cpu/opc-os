import { DOMAIN_CONTRACT_VERSION } from '@opc/domain';
import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * External gateway ports, mock providers, sandbox runner, and probes (`@opc/gateway`).
 */
export const GATEWAY_PACKAGE_VERSION = `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}` as const;

export * from './ports/model-port.js';
export * from './ports/mcp-port.js';
export * from './ports/sandbox-port.js';
export * from './ports/coding-runtime-port.js';
export * from './testing/mock-model-provider.js';
export * from './testing/mock-mcp-server.js';
export * from './testing/holdout-fixtures.js';
