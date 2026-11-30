import { DOMAIN_CONTRACT_VERSION } from '@opc/domain';
import { KERNEL_PACKAGE_VERSION } from '@opc/kernel';
import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * Organization tree, service directory, and blueprint installer package for OPC OS (`@opc/org`).
 */
export const ORG_PACKAGE_VERSION =
  `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}/${KERNEL_PACKAGE_VERSION}` as const;

export * from './org-tree.js';
export * from './lca-router.js';
export * from './mailbox-handoff.js';
export * from './hr-compiler.js';
