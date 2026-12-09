import { DOMAIN_CONTRACT_VERSION } from '@opc/domain';
import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * Execution kernel and PostgreSQL harness package for OPC OS (`@opc/kernel`).
 */
export const KERNEL_PACKAGE_VERSION = `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}` as const;

export * from './db/client.js';
export * from './db/migrate.js';
export * from './db/test-db.js';
export * from './repositories/guard.js';
export * from './bus.js';
export {
  DeniedAuditPersistenceError,
  type CommandBusOptions,
  type DeniedAuditFailureContext,
} from './bus.js';
export * from './services/governance.js';
export * from './services/events.js';
export * from './services/tasks.js';
export * from './services/waits.js';
export * from './services/budget.js';
export * from './services/quota-queue.js';
export * from './services/actions.js';
