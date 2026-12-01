import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * Pure domain contract package for OPC OS (`@opc/domain`).
 */
export const DOMAIN_CONTRACT_VERSION = OPC_PHASE_ZERO_VERSION;

export * from './state-machines.js';
export * from './budget.js';
export * from './quota.js';
export * from './commands.js';
export * from './authorization.js';
export * from './org-tree.js';
export * from './org-lifecycle.js';
export * from './memory-evolution.js';
export * from './business-ops.js';
export * from './maturity-continuity.js';
export * from './resource-optimization.js';
export * from './system-self-rd.js';
