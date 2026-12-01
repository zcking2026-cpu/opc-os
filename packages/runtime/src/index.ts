import { DOMAIN_CONTRACT_VERSION } from '@opc/domain';
import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * Trustworthy agent harness, context assembler, structured repair, loop detector,
 * and static profile router (`@opc/runtime`).
 * Maintains strict port-only boundaries against `@opc/gateway` (type-only imports only).
 */
export const RUNTIME_PACKAGE_VERSION =
  `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}` as const;

export * from './context-assembler.js';
export * from './structured-output.js';
export * from './loop-detector.js';
export * from './profile-router.js';
export * from './harness.js';
