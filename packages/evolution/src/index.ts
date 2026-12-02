import { DOMAIN_CONTRACT_VERSION } from '@opc/domain';
import { GATEWAY_PACKAGE_VERSION } from '@opc/gateway';
import { KERNEL_PACKAGE_VERSION } from '@opc/kernel';
import { OPC_PHASE_ZERO_VERSION } from '@opc/shared';

/**
 * Bi-temporal memory, hybrid RAG, capability registry, and autonomous evolution package (`@opc/evolution`).
 */
export const EVOLUTION_PACKAGE_VERSION =
  `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}/${KERNEL_PACKAGE_VERSION}/${GATEWAY_PACKAGE_VERSION}` as const;

export * from './memory-rag.js';
export * from './capability-registry.js';
export * from './evolution-pipeline.js';
export * from './execution-rag-and-experiments.js';
export * from './routing-calibration.js';
export * from './heterogeneous-compute.js';
export * from './distillation-research.js';
export * from './self-diagnosis.js';
export * from './ast-import-analyzer.js';
export * from './staging-ci-pipeline.js';
export * from './canary-rollback.js';
export * from './canary-runtime-router.js';
