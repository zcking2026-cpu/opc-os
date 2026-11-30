import { DOMAIN_CONTRACT_VERSION } from '@opc/domain';
import { GATEWAY_PACKAGE_VERSION } from '@opc/gateway';
import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * Trustworthy agent harness, context assembler, structured repair, loop detector,
 * and static profile router (`@opc/runtime`).
 */
export const RUNTIME_PACKAGE_VERSION =
  `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}/${GATEWAY_PACKAGE_VERSION}` as const;

export * from './context-assembler.js';
export * from './structured-output.js';
export * from './loop-detector.js';
export * from './profile-router.js';
export * from './harness.js';
