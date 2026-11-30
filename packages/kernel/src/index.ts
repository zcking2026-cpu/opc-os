import { DOMAIN_CONTRACT_VERSION } from '@opc/domain';
import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * Execution kernel and PostgreSQL harness package for OPC OS (`@opc/kernel`).
 */
export const KERNEL_PACKAGE_VERSION = `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}` as const;

export * from './db/client.js';
export * from './db/migrate.js';
export * from './db/test-db.js';
