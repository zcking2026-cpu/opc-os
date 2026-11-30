import { DOMAIN_CONTRACT_VERSION } from '@opc/domain';
import { GATEWAY_PACKAGE_VERSION } from '@opc/gateway';
import { KERNEL_PACKAGE_VERSION } from '@opc/kernel';
import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * Commercial operations, five-state revenue ledger, proactive work, attention router,
 * offline replay debugger, and recovery_epoch disaster recovery package (`@opc/operations`).
 */
export const OPERATIONS_PACKAGE_VERSION =
  `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}/${KERNEL_PACKAGE_VERSION}/${GATEWAY_PACKAGE_VERSION}` as const;

export * from './commercial.js';
export * from './revenue-and-performance.js';
export * from './proactive-and-attention.js';
export * from './replay-and-recovery.js';
export * from './maturity-ops.js';
export * from './asset-lifecycle.js';
export * from './continuity-drills.js';
