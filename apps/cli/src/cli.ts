import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  ASSET_CRITICALITY_LEVELS,
  ASSET_RETIREMENT_DECISIONS,
  ATTENTION_ITEM_STATUSES,
  CALIBRATION_ACTIONS,
  CANARY_GUARD_ACTIONS,
  CANARY_ROLLOUT_STATUSES,
  CAPABILITY_KINDS,
  CHANGE_PROPOSAL_STATUSES,
  COGNITIVE_STRATEGY_STATUSES,
  COGNITIVE_TIERS,
  COMMITMENT_STATUSES,
  COMPUTE_LEASE_STATES,
  COMPUTE_NODE_STATUSES,
  COMPUTE_PLACEMENTS,
  COMPUTE_POOL_STATUSES,
  CONTINUITY_DRILL_KINDS,
  CONTINUITY_FAILURE_CAUSES,
  DEGRADATION_TIERS,
  DIAGNOSIS_SEVERITIES,
  DIAGNOSIS_SIGNAL_SOURCES,
  DISTILLATION_CHECKPOINT_STATUSES,
  DISTILLATION_JOB_STATUSES,
  EPISTEMIC_TYPES,
  EVALUATION_VERDICTS,
  EXPERIMENT_STATUSES,
  MEMORY_KINDS,
  MEMORY_STATUSES,
  OPERATION_WINDOW_STATUSES,
  PRODUCT_STATUSES,
  PROJECT_STATUSES,
  RELEASE_DECISION_KINDS,
  REPLAY_MODES,
  SYSTEM_PROPOSAL_STATUSES,
  TECH_DEBT_STATUSES,
  TRAINING_DATASET_SPLITS,
  TRAINING_DATASET_STATUSES,
  WEIGHT_POLICY_MODES,
  type ActionIntentStatus,
  type AssetCriticalityLevel,
  type AssetRetirementDecision,
  type AttentionItemStatus,
  type CalibrationAction,
  type CanaryGuardAction,
  type CanaryRolloutStatus,
  type CapabilityKind,
  type ChangeProposalStatus,
  type CognitiveStrategyStatus,
  type CognitiveTier,
  type CommitmentStatus,
  type ComputeLeaseState,
  type ComputeNodeStatus,
  type ComputePlacement,
  type ComputePoolStatus,
  type ContinuityDrillKind,
  type ContinuityFailureCause,
  type DegradationTier,
  type DiagnosisSeverity,
  type DiagnosisSignalSource,
  type DistillationCheckpointStatus,
  type DistillationJobStatus,
  type EpistemicType,
  type EvaluationVerdict,
  type ExperimentStatus,
  type MemoryKind,
  type MemoryStatus,
  type OperationWindowStatus,
  type ProductStatus,
  type ProjectStatus,
  type ReleaseDecisionKind,
  type ReplayMode,
  type SystemProposalStatus,
  type TechDebtStatus,
  type TrainingDatasetSplit,
  type TrainingDatasetStatus,
  type WeightPolicyMode,
} from '@opc/domain';
import {
  WEIGHT_POLICY_OPERATIONS,
  evaluateExperimentReport,
  executeManualSystemRollback,
  freezeOrRollbackWeightPolicy,
  listBuildAttestations,
  listCalibrationSnapshots,
  listCanaryRollouts,
  listCanaryTelemetry,
  listCapabilities,
  listChangeProposals,
  listCognitiveStrategies,
  listComputeLeases,
  listComputeNodes,
  listComputePools,
  listDiagnosisFindings,
  listDistillationCheckpoints,
  listDistillationJobs,
  listExperiments,
  listMemories,
  listReleaseDecisions,
  listRollbackLogs,
  listSpeculativeRuns,
  listSystemChangeProposals,
  listTrainingDatasets,
  listWeightPolicies,
  markComputeLeaseUnknown,
  proposeMemory,
  publishCapability,
  quarantineOrRevokeCapability,
  queryHybridRag,
  releaseComputeLease,
  revokeMemoryOrSource,
  revokeTrainingSourceAndQuarantine,
  runSelfDiagnosisScan,
  type WeightPolicyOperation,
} from '@opc/evolution';
import {
  DeterministicEmbeddingProvider,
  LocalArtifactStore,
  type EmbeddingProviderPort,
} from '@opc/gateway';
import {
  CommandBus,
  EXECUTION_TIERS,
  bootstrapCompany,
  createPgPool,
  createTask,
  getQuotaOverview,
  parseTimestampColumn,
  rearmCompany,
  reconcileFact,
  resolveBearerToken,
  setQuotaPolicy,
  stopCompany,
  type ExecutionTier,
  type ExternalRecoveryAuthorityReader,
  type QuotaOverview,
  type ReconcileAttemptResolution,
  type ReconcileIntentResolution,
  type ResolvedBearerIdentity,
} from '@opc/kernel';
import {
  CONTINUITY_DRILL_VERDICTS,
  DEFAULT_DR_MIGRATIONS_DIR,
  FileExternalEpochAnchor,
  RETROSPECTIVE_VERDICTS,
  buildAssetInventoryHealth,
  captureSloObservationSnapshot,
  createEphemeralPgRestoreTarget,
  createVerifiedBackupSnapshot,
  evaluateArtifactGcPlan,
  evaluateAssetRetirementReadiness,
  executeControlledAssetRetirement,
  executeDisasterRecoveryDrill,
  getAttentionInbox,
  getCurrentDegradationState,
  getRevenueFiveStateSummary,
  listAssetRetirements,
  listContinuityDrills,
  listContinuityPlans,
  listCustomerCommitments,
  listInitiativeMissions,
  listOperationWindows,
  listProducts,
  listProjects,
  listRecoveryDrills,
  listRetrospectives,
  listSloSnapshots,
  listTechDebtItems,
  recordOperationalRetrospective,
  registerContinuityPlan,
  registerOperationWindow,
  registerTechDebtItem,
  restoreFromBackupBundle,
  restorePriorAssetVersion,
  resolveDefaultDrAnchorDir,
  runOfflineReplayDebug,
  scanProactiveUtcSlot,
  transitionDegradationTier,
  transitionOperationWindow,
  transitionTechDebtItem,
  type ContinuityDrillVerdict,
  type PostBackupReconciliationBundle,
  type RetrospectiveVerdict,
} from '@opc/operations';
import {
  getOrgTree,
  installInitialOrgBlueprint,
  routeOrgRequest,
  transitionAgentLifecycle,
} from '@opc/org';
import {
  OpcError,
  actionId,
  backupSnapshotId,
  canaryRolloutId,
  capabilityId,
  companyId,
  computeLeaseId,
  computePoolId,
  continuityPlanId,
  customerRefId,
  diagnosisFindingId,
  distillationJobId,
  experimentId,
  leaseId,
  memoryId,
  missionId,
  nonNegativeMicroUsd,
  operationWindowId,
  orderRefId,
  orgId,
  principalId,
  productId,
  runId,
  serviceContractId,
  sloSnapshotId,
  stepId,
  systemChangeProposalId,
  taskId,
  techDebtId,
  trainingDatasetId,
  weightPolicyId,
  type OpcErrorCode,
} from '@opc/shared';
import type { Pool } from 'pg';

export interface CliDeps {
  readonly pool: Pool;
  readonly bus?: CommandBus;
  readonly recoveryAuthority?: ExternalRecoveryAuthorityReader;
  readonly defaultToken?: string;
  readonly serverUrl?: string;
  readonly embeddingProvider?: EmbeddingProviderPort;
  readonly artifactStore?: LocalArtifactStore;
}

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly data?: unknown;
}

export type QuotaShowResult = QuotaOverview;

const HELP_TEXT = [
  'OPC OS CLI (opc)',
  '',
  'Usage:',
  '  opc init --name <name> --cap-micro-usd <int> --max-agents <int> --max-requests <int> --max-queued <int> --max-wait-ms <int> [--company-id <uuid>] [--founder-name <name>] [--idempotency-key <key>]',
  '  opc quota show --token <bearer>',
  '  opc quota set --token <bearer> --expected-version <int> --max-agents <int> --max-requests <int> --max-queued <int> --max-wait-ms <int> [--approval-ref <ref>] [--idempotency-key <key>]',
  '  opc task create --token <bearer> [--server-url <url>] --title <title> [--goal <text>] [--goal-ref <ref>] [--plan-ref <ref>] [--contract-ref <ref>] [--business-scope <scope>] [--step-key <key>] [--step-title <title>] [--execution-tier <T0..T5>] [--idempotency-key <key>] [--json]',
  '  opc action list-reconcilable --token <bearer> [--server-url <url>] [--status <UNKNOWN|HANDOFF_MARKED|ACKNOWLEDGED>] [--limit <n>] [--json]',
  '  opc action reconcile --token <bearer> [--server-url <url>] --attempt-id <uuid> --status <EFFECT_CONFIRMED|NO_EFFECT> --evidence-ref <ref> [--intent-status <SUCCEEDED|FAILED|RETRY_READY|MANUAL_REVIEW>] [--provider-account <acct>] [--receipt-key <key>] [--notes <text>] [--no-release-reservation] [--idempotency-key <key>] [--json]',
  '  opc stop --token <bearer> [--reason <text>] [--idempotency-key <key>]',
  '  opc rearm --token <bearer> [--server-url <url>] --expected-stop-epoch <int> [--expected-recovery-epoch <int>] --approval-ref <ref> [--reconciliation-inventory-ref <ref>] [--reason <text>] [--idempotency-key <key>]',
  '  opc org install-blueprint --token <bearer> [--idempotency-key <key>]',
  '  opc org tree --token <bearer>',
  '  opc org route --token <bearer> --task-id <uuid> --source-org-id <uuid> (--capability-ref <ref> | --service-contract-id <uuid> | --target-org-id <uuid>) --purpose <text> [--return-to-org-id <uuid>] [--return-to-principal-id <uuid>] [--data-return-scope <a,b>] [--request-direct-call] [--estimated-cost-micro-usd <int>] [--service-version <int>] [--target-recipient-principal-id <uuid>] [--idempotency-key <key>]',
  '  opc hr retire [<agentId>] [--agent-id <uuid>] --token <bearer> [--expected-version <int>] [--unknown-dependencies <int>] [--reason <text>] [--idempotency-key <key>]',
  '  opc memory list --token <bearer> [--server-url <url>] [--scope <scope>] [--fact-key <key>] [--purpose <purpose>] [--kind <kind>] [--status <status>] [--limit <n>]',
  '  opc memory propose --token <bearer> [--server-url <url>] --scope <scope> [--fact-key <key>] --purpose <purpose> --kind <kind> --epistemic-type <type> --title <title> --content <text> --source <sourceRef> [--rights <rightsRef>] [--memory-id <uuid>] [--idempotency-key <key>]',
  '  opc memory rag --token <bearer> [--server-url <url>] --query <text> [--limit <n>] [--purpose <purpose>] [--scope <scope>]',
  '  opc memory revoke --token <bearer> [--server-url <url>] (--memory-id <uuid> | --source <sourceRef>) --reason <reason> [--idempotency-key <key>]',
  '  opc capability list --token <bearer> [--server-url <url>] [--kind <kind>] [--enabled-only]',
  '  opc capability publish --token <bearer> [--server-url <url>] --capability-id <uuid> --version-id <uuid> [--target-status <CANARY|ACTIVE>] [--reason <reason>] [--idempotency-key <key>]',
  '  opc capability quarantine --token <bearer> [--server-url <url>] --capability-id <uuid> --reason <reason> [--action <QUARANTINE|REVOKE>] [--version-id <uuid>] [--idempotency-key <key>]',
  '  opc evolution proposals --token <bearer> [--server-url <url>] [--status <status>] [--limit <n>]',
  '  opc evolution experiments --token <bearer> [--server-url <url>] [--status <status>] [--limit <n>]',
  '  opc evolution report --token <bearer> [--server-url <url>] --experiment-id <uuid>',
  '  opc business projects --token <bearer> [--server-url <url>] [--state <status>] [--limit <n>]',
  '  opc business products --token <bearer> [--server-url <url>] [--state <status>] [--limit <n>]',
  '  opc business commitments --token <bearer> [--server-url <url>] [--customer-id <uuid>] [--product-id <uuid>] [--order-id <uuid>] [--state <status>] [--limit <n>]',
  '  opc business revenue --token <bearer> [--server-url <url>] [--currency <ISO>] [--filter-to-currency] [--require-single-currency] [--order-id <uuid>]',
  '  opc proactive missions --token <bearer> [--server-url <url>] [--mission-id <uuid>] [--enabled] [--limit <n>]',
  '  opc proactive scan --token <bearer> [--server-url <url>] --mission-id <uuid> [--now-iso <iso>] [--idempotency-key <key>]',
  '  opc proactive inbox --token <bearer> [--server-url <url>] [--recipient-id <uuid>] [--status <status>] [--category <cat>] [--include-silenced] [--limit <n>]',
  '  opc replay run --token <bearer> [--server-url <url>] [--mode <OFFLINE_REPLAY|INSPECT>] [--from-iso <iso>] [--event-cutoff-iso <iso>] [--target-principal-id <uuid>] [--limit <n>]',
  '  opc dr backup --token <bearer> [--server-url <url>] [--artifact-dir <dir>] [--logical-id-prefix <prefix>] [--idempotency-key <key>]',
  '  opc dr drill --token <bearer> [--server-url <url>] --backup-snapshot-id <uuid> --external-anchor-epoch <int> --reconciliation-inventory-ref <ref> [--approval-ref <ref>] [--no-fence-old-site] [--artifact-dir <dir>] [--idempotency-key <key>]',
  '  opc dr drills --token <bearer> [--server-url <url>] [--backup-snapshot-id <uuid>] [--verdict <REARM_CANDIDATE|KEEP_STOPPED>] [--limit <n>]',
  '  opc dr gc --token <bearer> [--server-url <url>] [--artifact-dir <dir>] [--limit <n>]',
  '  opc maturity windows list --token <bearer> [--server-url <url>] [--status <status>] [--limit <n>] [--json]',
  '  opc maturity windows register --token <bearer> [--server-url <url>] --name <name> --scope <scope> --window-days <int> --baseline-ref <ref> --policy-version <ver> --owner <uuid> --evaluator <uuid> [--start] [--min-samples <n>] [--slo-target-bps <bps>] [--max-unknown-bps <bps>] [--max-p95-ms <ms>] [--max-rpo-ms <ms>] [--max-rto-ms <ms>] [--idempotency-key <key>] [--json]',
  '  opc maturity windows transition <windowId> --token <bearer> [--server-url <url>] --expected-version <n> --next-status <status> [--reason <text>] [--idempotency-key <key>] [--json]',
  '  opc maturity snapshots list --token <bearer> [--server-url <url>] [--window-id <uuid>] [--limit <n>] [--json]',
  '  opc maturity snapshots capture <windowId> --token <bearer> [--server-url <url>] [--cutoff-at <iso>] [--all-hard-gates-passed true|false] [--extra-human-minutes <n>] [--idempotency-key <key>] [--json]',
  '  opc maturity retrospectives list --token <bearer> [--server-url <url>] [--window-id <uuid>] [--limit <n>] [--json]',
  '  opc maturity retrospectives record <windowId> --token <bearer> [--server-url <url>] --snapshot-id <uuid> --verdict <ACCEPTED|REJECTED|DEFERRED> [--findings <a,b>] [--proposal-refs <a,b>] [--evidence-refs <a,b>] [--notes <text>] [--idempotency-key <key>] [--json]',
  '  opc debt list --token <bearer> [--server-url <url>] [--status <status>] [--criticality <level>] [--asset-ref <ref>] [--limit <n>] [--json]',
  '  opc debt register --token <bearer> [--server-url <url>] --asset-ref <ref> --asset-kind <kind> --criticality <level> --owner <uuid> --purpose <text> --maintenance <text> --exit-criteria <text> --upkeep-micro-usd <int> [--idempotency-key <key>] [--json]',
  '  opc debt transition <techDebtId> --token <bearer> [--server-url <url>] --expected-version <n> --next-status <status> [--upkeep-micro-usd <int>] [--reason <text>] [--idempotency-key <key>] [--json]',
  '  opc debt inventory --token <bearer> [--server-url <url>] [--json]',
  '  opc debt retire evaluate --token <bearer> [--server-url <url>] (--asset-ref <ref> | --capability-id <uuid> | --product-id <uuid>) --asset-kind <kind> --criticality <level> [--override] [--override-reason <text>] [--unknown-dependencies <n>] [--json]',
  '  opc debt retire execute --token <bearer> [--server-url <url>] (--asset-ref <ref> | --capability-id <uuid> | --product-id <uuid>) --asset-kind <kind> --criticality <level> --reason <text> [--override] [--override-reason <text>] [--replacement-ref <ref>] [--unknown-dependencies <n>] [--idempotency-key <key>] [--json]',
  '  opc debt retire restore --token <bearer> [--server-url <url>] (--asset-ref <ref> | --capability-id <uuid> | --product-id <uuid>) --asset-kind <kind> --prior-ref <ref> [--replacement-ref <ref>] --reason <text> [--criticality <level>] [--idempotency-key <key>] [--json]',
  '  opc debt retire list --token <bearer> [--server-url <url>] [--asset-ref <ref>] [--decision <decision>] [--limit <n>] [--json]',
  '  opc continuity plans list --token <bearer> [--server-url <url>] [--provider-key <key>] [--tier <tier>] [--limit <n>] [--json]',
  '  opc continuity plans register --token <bearer> [--server-url <url>] --provider-key <key> --primary-account-id <id> [--tier <tier>] [--max-429-backoff-ms <ms>] [--emergency-reserve-slots <n>] [--aging-threshold-seconds <s>] [--expected-version <n>] [--idempotency-key <key>] [--json]',
  '  opc continuity drills list --token <bearer> [--server-url <url>] [--plan-id <uuid>] [--kind <kind>] [--verdict <PASS|FAIL|UNKNOWN>] [--limit <n>] [--json]',
  '  opc continuity degradation status --token <bearer> [--server-url <url>] [--plan-id <uuid>] [--limit <n>] [--json]',
  '  opc continuity degradation set <planId> --token <bearer> [--server-url <url>] --expected-version <n> --next-tier <tier> --reason <text> [--failure-cause <cause>] [--idempotency-key <key>] [--json]',
  '  opc optimize policies list --token <bearer> [--server-url <url>] [--scope <scope>] [--mode <MANUAL|HYBRID|AUTO>] [--frozen true|false] [--limit <n>] [--json]',
  '  opc optimize policies freeze-rollback <policyId> --token <bearer> [--server-url <url>] --expected-version <n> --operation <FREEZE|ROLLBACK_TO_BASELINE|UNFREEZE> --reason <text> [--idempotency-key <key>] [--json]',
  '  opc optimize snapshots list --token <bearer> [--server-url <url>] [--policy-id <uuid>] [--profile-key <key>] [--domain <domain>] [--action <HOLD|ADJUST|FREEZE_ROLLBACK>] [--limit <n>] [--json]',
  '  opc optimize strategies list --token <bearer> [--server-url <url>] [--domain <domain>] [--status <status>] [--tier <T0..T5>] [--limit <n>] [--json]',
  '  opc optimize speculative list --token <bearer> [--server-url <url>] [--task-id <uuid>] [--step-id <uuid>] [--limit <n>] [--json]',
  '  opc compute pools list --token <bearer> [--server-url <url>] [--placement <placement>] [--status <status>] [--region <region>] [--limit <n>] [--json]',
  '  opc compute nodes list --token <bearer> [--server-url <url>] [--pool-id <uuid>] [--status <status>] [--limit <n>] [--json]',
  '  opc compute leases list --token <bearer> [--server-url <url>] [--pool-id <uuid>] [--state <state>] [--holder-id <uuid>] [--limit <n>] [--json]',
  '  opc compute leases mark-unknown <leaseId> --token <bearer> [--server-url <url>] --reason <text> [--idempotency-key <key>] [--json]',
  '  opc compute leases release <leaseId> --token <bearer> [--server-url <url>] --evidence-ref <ref|uuid> [--duration-ms <int>] [--idempotency-key <key>] [--json]',
  '  opc distill datasets list --token <bearer> [--server-url <url>] [--split <TRAIN|VALIDATION>] [--status <status>] [--limit <n>] [--json]',
  '  opc distill jobs list --token <bearer> [--server-url <url>] [--dataset-id <uuid>] [--status <status>] [--limit <n>] [--json]',
  '  opc distill checkpoints list --token <bearer> [--server-url <url>] [--job-id <uuid>] [--dataset-id <uuid>] [--status <status>] [--limit <n>] [--json]',
  '  opc distill revoke --token <bearer> [--server-url <url>] --source-ref <ref> --reason <text> [--max-lineage-nodes <n>] [--idempotency-key <key>] [--json]',
  '  opc self-rd diagnose --token <bearer> [--server-url <url>] [--lookback-hours <int>] [--slo-threshold-bps <int>] [--min-repetition <int>] [--cost-threshold-micro-usd <int>] [--idempotency-key <key>] [--json]',
  '  opc self-rd findings list --token <bearer> [--server-url <url>] [--source <source>] [--severity <severity>] [--limit <n>] [--json]',
  '  opc self-rd proposals list --token <bearer> [--server-url <url>] [--finding-id <uuid>] [--status <status>] [--mutex-group <group>] [--limit <n>] [--json]',
  '  opc self-rd attestations list --token <bearer> [--server-url <url>] [--proposal-id <uuid>] [--verdict <PASS|FAIL|UNKNOWN>] [--limit <n>] [--json]',
  '  opc self-rd decisions list --token <bearer> [--server-url <url>] [--proposal-id <uuid>] [--decision <REJECT|CANARY|PROMOTE|REVOKE>] [--limit <n>] [--json]',
  '  opc self-rd rollouts list --token <bearer> [--server-url <url>] [--proposal-id <uuid>] [--status <status>] [--mutex-group <group>] [--limit <n>] [--json]',
  '  opc self-rd telemetry list --token <bearer> [--server-url <url>] [--rollout-id <uuid>] [--action <action>] [--limit <n>] [--json]',
  '  opc self-rd rollbacks list --token <bearer> [--server-url <url>] [--proposal-id <uuid>] [--rollout-id <uuid>] [--limit <n>] [--json]',
  '  opc self-rd rollback [<rolloutId>] [--rollout-id <uuid>] --token <bearer> [--server-url <url>] --reason <text> [--reconcile-refs <a,b>] [--mark-irreversible-reconciled] [--idempotency-key <key>] [--json]',
  '',
].join('\n');

function parseFlags(
  tokens: readonly string[],
  allowedFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string> = new Set(),
): ReadonlyMap<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.startsWith('--')) {
      throw new OpcError('VALIDATION_ERROR', `Unexpected positional argument: ${token}`);
    }
    const eqIndex = token.indexOf('=');
    let name: string;
    let value: string;
    if (eqIndex !== -1) {
      name = token.slice(2, eqIndex);
      value = token.slice(eqIndex + 1);
    } else {
      name = token.slice(2);
      const next = tokens[i + 1];
      if (booleanFlags.has(name)) {
        if (
          next !== undefined &&
          !next.startsWith('--') &&
          (next === 'true' || next === 'false' || next === '1' || next === '0')
        ) {
          value = next;
          i += 1;
        } else {
          value = 'true';
        }
      } else {
        if (next === undefined || next.startsWith('--')) {
          throw new OpcError('VALIDATION_ERROR', `Missing value for flag --${name}`);
        }
        value = next;
        i += 1;
      }
    }

    if (!allowedFlags.has(name)) {
      throw new OpcError('VALIDATION_ERROR', `Unknown flag --${name}`);
    }
    if (flags.has(name)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate flag --${name}`);
    }
    flags.set(name, value);
  }
  return flags;
}

function requireStringFlag(flags: ReadonlyMap<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `Missing required flag --${name}`);
  }
  return value.trim();
}

function optionalStringFlag(flags: ReadonlyMap<string, string>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined) {
    return undefined;
  }
  if (value.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} must not be empty`);
  }
  return value.trim();
}

function requireNonNegativeIntFlag(flags: ReadonlyMap<string, string>, name: string): number {
  const raw = requireStringFlag(flags, name);
  if (!/^\d+$/.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} must be a non-negative integer`, {
      flag: name,
      value: raw,
    });
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} is out of safe integer range`, {
      flag: name,
      value: raw,
    });
  }
  return num;
}

function requirePositiveIntFlag(flags: ReadonlyMap<string, string>, name: string): number {
  const num = requireNonNegativeIntFlag(flags, name);
  if (num < 1) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} must be a positive integer`, {
      flag: name,
      value: num,
    });
  }
  return num;
}

function requireNonNegativeBigIntFlag(flags: ReadonlyMap<string, string>, name: string): bigint {
  const raw = requireStringFlag(flags, name);
  if (!/^\d+$/.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} must be a non-negative integer`, {
      flag: name,
      value: raw,
    });
  }
  return BigInt(raw);
}

function optionalNonNegativeIntFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): number | undefined {
  if (!flags.has(name)) {
    return undefined;
  }
  return requireNonNegativeIntFlag(flags, name);
}

function optionalSignedIntFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): number | undefined {
  if (!flags.has(name)) {
    return undefined;
  }
  const raw = requireStringFlag(flags, name);
  if (!/^-?\d+$/.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} must be an integer`, {
      flag: name,
      value: raw,
    });
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} is out of safe integer range`, {
      flag: name,
      value: raw,
    });
  }
  return num;
}

function optionalPositiveIntFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): number | undefined {
  if (!flags.has(name)) {
    return undefined;
  }
  return requirePositiveIntFlag(flags, name);
}

function optionalNonNegativeBigIntFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): bigint | undefined {
  if (!flags.has(name)) {
    return undefined;
  }
  return requireNonNegativeBigIntFlag(flags, name);
}

function optionalBooleanFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): boolean | undefined {
  const raw = flags.get(name);
  if (raw === undefined) {
    return undefined;
  }
  if (raw === 'true' || raw === '1') {
    return true;
  }
  if (raw === 'false' || raw === '0') {
    return false;
  }
  throw new OpcError('VALIDATION_ERROR', `Flag --${name} must be a boolean (true|false)`, {
    flag: name,
    value: raw,
  });
}

function optionalCsvListFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): readonly string[] | undefined {
  const raw = flags.get(name);
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const items = trimmed.split(',').map((part) => part.trim());
  if (items.some((part) => part.length === 0)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Flag --${name} must not contain empty comma-separated items`,
      { flag: name, value: raw },
    );
  }
  return items;
}

const KNOWN_OPC_ERROR_CODES: ReadonlySet<string> = new Set<OpcErrorCode>([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'SEPARATION_OF_DUTIES_VIOLATION',
  'NOT_FOUND_OR_FORBIDDEN',
  'VALIDATION_ERROR',
  'CONFLICT_CAS',
  'IDEMPOTENCY_CONFLICT',
  'INVALID_STATE_TRANSITION',
  'COMPANY_STOPPED',
  'FENCING_EPOCH_STALE',
  'BUDGET_EXCEEDED',
  'QUOTA_EXCEEDED',
  'RESOURCE_BUSY',
  'UNKNOWN_EXTERNAL_EFFECT',
]);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuidValue(raw: string, flagName: string): string {
  if (!UUID_REGEX.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${flagName} must be a valid UUID`, {
      flag: flagName,
      value: raw,
    });
  }
  return raw;
}

function serializeCliJson(value: unknown, indent = 2): string {
  return `${JSON.stringify(
    value,
    (_key, v) => (typeof v === 'bigint' ? v.toString() : v),
    indent,
  )}\n`;
}

function resolveOptionalServerUrl(
  flags: ReadonlyMap<string, string>,
  deps: CliDeps,
): string | undefined {
  const raw =
    optionalStringFlag(flags, 'server-url') ??
    deps.serverUrl?.trim() ??
    process.env['OPC_SERVER_URL']?.trim();
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  if (!/^https?:\/\/\S+$/i.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid server URL: ${raw}`);
  }
  return raw.replace(/\/+$/, '');
}

function resolveRawBearerToken(
  flags: ReadonlyMap<string, string>,
  defaultToken: string | undefined,
): string {
  const envToken = process.env['OPC_TOKEN']?.trim();
  const rawToken =
    optionalStringFlag(flags, 'token') ??
    defaultToken ??
    (envToken !== undefined && envToken.length > 0 ? envToken : undefined);
  if (rawToken === undefined || rawToken.trim().length === 0) {
    throw new OpcError('UNAUTHORIZED', 'Missing required --token');
  }
  return rawToken.trim();
}

async function callServerApi<T = unknown>(
  serverUrl: string,
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${serverUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const errBody =
      typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? (parsed as {
            readonly error?: {
              readonly code?: unknown;
              readonly message?: unknown;
              readonly details?: unknown;
            };
          }).error
        : undefined;
    const rawCode = typeof errBody?.code === 'string' ? errBody.code : undefined;
    const msg =
      typeof errBody?.message === 'string'
        ? errBody.message
        : `HTTP ${response.status} ${response.statusText}`;
    if (rawCode !== undefined && KNOWN_OPC_ERROR_CODES.has(rawCode)) {
      const details =
        typeof errBody?.details === 'object' &&
        errBody.details !== null &&
        !Array.isArray(errBody.details)
          ? (errBody.details as Record<string, unknown>)
          : undefined;
      throw new OpcError(rawCode as OpcErrorCode, msg, details);
    }
    throw new Error(msg);
  }

  return parsed as T;
}

function assertCliEnum<T extends string>(
  raw: string,
  allowed: readonly T[],
  flagName: string,
): T {
  if (!allowed.includes(raw as T)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid --${flagName}: ${raw}`, {
      flag: flagName,
      value: raw,
      allowed,
    });
  }
  return raw as T;
}

async function resolveCliToken(
  pool: Pool,
  flags: ReadonlyMap<string, string>,
  defaultToken: string | undefined,
): Promise<ResolvedBearerIdentity> {
  const rawToken = resolveRawBearerToken(flags, defaultToken);
  const identity = await resolveBearerToken(pool, rawToken);
  if (identity === null) {
    throw new OpcError('UNAUTHORIZED', 'Invalid, revoked, or expired bearer token');
  }
  return identity;
}

function formatCliError(err: unknown): string {
  if (err instanceof OpcError) {
    return serializeCliJson(
      {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      },
      0,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return serializeCliJson(
    {
      error: {
        code: 'CLI_ERROR',
        message,
      },
    },
    0,
  );
}

const MAX_SIGNED_INT64_BIGINT = (1n << 63n) - 1n;

function okCliResult(data: unknown): CliResult {
  return {
    exitCode: 0,
    stdout: serializeCliJson(data),
    stderr: '',
    data,
  };
}

function buildQuerySuffix(params: URLSearchParams): string {
  const qs = params.toString();
  return qs.length > 0 ? `?${qs}` : '';
}

function requireSignedInt64MicroUsdFlag(flags: ReadonlyMap<string, string>, name: string): bigint {
  const value = requireNonNegativeBigIntFlag(flags, name);
  if (value > MAX_SIGNED_INT64_BIGINT) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} exceeds signed 64-bit integer bounds`, {
      flag: name,
      value: value.toString(),
    });
  }
  return value;
}

function optionalSignedInt64MicroUsdFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): bigint | undefined {
  if (!flags.has(name)) {
    return undefined;
  }
  return requireSignedInt64MicroUsdFlag(flags, name);
}

function extractPositionalUuidAndFlags(
  tokens: readonly string[],
  flagName: string,
  label: string,
  allowedFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string> = new Set(),
): { readonly id: string; readonly flags: ReadonlyMap<string, string> } {
  let positionalId: string | undefined;
  let flagStart = 0;
  const maybeArg = tokens[0];
  if (maybeArg !== undefined && !maybeArg.startsWith('--')) {
    const trimmed = maybeArg.trim();
    if (trimmed.length === 0) {
      throw new OpcError('VALIDATION_ERROR', `${label} must not be empty`);
    }
    positionalId = assertUuidValue(trimmed, flagName);
    flagStart = 1;
  }

  const flags = parseFlags(tokens.slice(flagStart), allowedFlags, booleanFlags);
  const rawFlagId = optionalStringFlag(flags, flagName);
  const flagId = rawFlagId !== undefined ? assertUuidValue(rawFlagId, flagName) : undefined;
  if (positionalId !== undefined && flagId !== undefined && positionalId !== flagId) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Positional <${label}> and --${flagName} must match when both are provided`,
    );
  }
  const resolved = positionalId ?? flagId;
  if (resolved === undefined) {
    throw new OpcError('VALIDATION_ERROR', `Missing required <${label}> or --${flagName}`);
  }
  return { id: resolved, flags };
}

function resolveAssetRefFromFlags(flags: ReadonlyMap<string, string>): string {
  const assetRef = optionalStringFlag(flags, 'asset-ref');
  const rawCapId = optionalStringFlag(flags, 'capability-id');
  const rawProdId = optionalStringFlag(flags, 'product-id');
  const derivedCap =
    rawCapId !== undefined ? `capability:${assertUuidValue(rawCapId, 'capability-id')}` : undefined;
  const derivedProd =
    rawProdId !== undefined ? `product:${assertUuidValue(rawProdId, 'product-id')}` : undefined;

  if (derivedCap !== undefined && derivedProd !== undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Pass either --capability-id or --product-id, not both',
    );
  }
  const derived = derivedCap ?? derivedProd;
  if (assetRef !== undefined && derived !== undefined && assetRef !== derived) {
    throw new OpcError(
      'VALIDATION_ERROR',
      '--asset-ref conflicts with --capability-id/--product-id',
    );
  }
  const resolved = assetRef ?? derived;
  if (resolved === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Missing required --asset-ref (or --capability-id / --product-id)',
    );
  }
  return resolved;
}

const RECONCILABLE_ATTEMPT_STATUSES = [
  'UNKNOWN',
  'HANDOFF_MARKED',
  'ACKNOWLEDGED',
] as const;

type ReconcilableAttemptStatus = (typeof RECONCILABLE_ATTEMPT_STATUSES)[number];

const RECONCILE_ATTEMPT_RESOLUTIONS = ['EFFECT_CONFIRMED', 'NO_EFFECT'] as const;
const RECONCILE_INTENT_RESOLUTIONS = [
  'SUCCEEDED',
  'FAILED',
  'RETRY_READY',
  'MANUAL_REVIEW',
] as const;

function extractActionTargetRef(params: unknown, businessKey: string): string {
  if (typeof params === 'object' && params !== null && !Array.isArray(params)) {
    const rec = params as Record<string, unknown>;
    for (const key of ['targetRef', 'target', 'url', 'endpoint', 'recipient']) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return businessKey;
}

async function handleActionCli(
  argv: readonly string[],
  deps: CliDeps,
  bus: CommandBus,
): Promise<CliResult> {
  const sub = argv[1];

  if (sub === 'list-reconcilable') {
    const flags = parseFlags(
      argv.slice(2),
      new Set(['token', 'server-url', 'status', 'limit', 'json']),
      new Set(['json']),
    );
    optionalBooleanFlag(flags, 'json');
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<ReconcilableAttemptStatus>(
            rawStatus,
            RECONCILABLE_ATTEMPT_STATUSES,
            'status',
          )
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');
    if (limit !== undefined && limit > 200) {
      throw new OpcError('VALIDATION_ERROR', 'Flag --limit must be between 1 and 200', {
        flag: 'limit',
        value: limit,
      });
    }

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (status !== undefined) params.set('status', status);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/actions/reconcilable${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const effectiveLimit = limit ?? 50;
    const execResult = await bus.execute({
      command: 'QueryAuthorizedView',
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      payload: {
        view: 'ListReconcilableActionAttempts',
        status: status ?? null,
        limit: effectiveLimit,
      },
      handler: async (tx) => {
        const rows = (
          await tx.client.query<{
            readonly dispatch_attempt_id: string;
            readonly action_intent_id: string;
            readonly task_id: string;
            readonly step_id: string;
            readonly run_id: string;
            readonly lease_id: string;
            readonly producer_principal_id: string;
            readonly requester_principal_id: string;
            readonly capability_ref: string;
            readonly business_key: string;
            readonly params_json: unknown;
            readonly attempt_status: ReconcilableAttemptStatus;
            readonly intent_status: ActionIntentStatus;
            readonly created_at: Date | string;
            readonly updated_at: Date | string;
          }>(
            status !== undefined
              ? `SELECT
                   da.id AS dispatch_attempt_id,
                   da.action_intent_id,
                   da.task_id,
                   da.step_id,
                   da.run_id,
                   da.lease_id,
                   da.producer_principal_id,
                   ai.requester_principal_id,
                   ai.capability_ref,
                   ai.business_key,
                   ai.params_json,
                   da.status AS attempt_status,
                   ai.status AS intent_status,
                   da.created_at,
                   da.updated_at
                 FROM opc.dispatch_attempt da
                 JOIN opc.action_intent ai
                   ON ai.company_id = da.company_id
                  AND ai.id = da.action_intent_id
                 WHERE da.company_id = $1
                   AND da.status = $2
                 ORDER BY da.created_at DESC, da.id DESC
                 LIMIT $3`
              : `SELECT
                   da.id AS dispatch_attempt_id,
                   da.action_intent_id,
                   da.task_id,
                   da.step_id,
                   da.run_id,
                   da.lease_id,
                   da.producer_principal_id,
                   ai.requester_principal_id,
                   ai.capability_ref,
                   ai.business_key,
                   ai.params_json,
                   da.status AS attempt_status,
                   ai.status AS intent_status,
                   da.created_at,
                   da.updated_at
                 FROM opc.dispatch_attempt da
                 JOIN opc.action_intent ai
                   ON ai.company_id = da.company_id
                  AND ai.id = da.action_intent_id
                 WHERE da.company_id = $1
                   AND da.status IN ('UNKNOWN', 'HANDOFF_MARKED', 'ACKNOWLEDGED')
                 ORDER BY da.created_at DESC, da.id DESC
                 LIMIT $2`,
            status !== undefined
              ? [tx.companyId, status, effectiveLimit]
              : [tx.companyId, effectiveLimit],
          )
        ).rows;

        const attempts = rows.map((row) => ({
          dispatchAttemptId: row.dispatch_attempt_id,
          actionIntentId: actionId(row.action_intent_id),
          taskId: taskId(row.task_id),
          stepId: stepId(row.step_id),
          runId: runId(row.run_id),
          leaseId: leaseId(row.lease_id),
          producerPrincipalId: principalId(row.producer_principal_id),
          requesterPrincipalId: principalId(row.requester_principal_id),
          capabilityRef: row.capability_ref,
          businessKey: row.business_key,
          targetRef: extractActionTargetRef(row.params_json, row.business_key),
          attemptStatus: row.attempt_status,
          intentStatus: row.intent_status,
          createdAt: parseTimestampColumn(row.created_at, 'dispatch_attempt.created_at').iso,
          updatedAt: parseTimestampColumn(row.updated_at, 'dispatch_attempt.updated_at').iso,
        }));

        return {
          result: { attempts },
          targetType: 'company',
          targetId: tx.companyId,
          auditSummary: `Listed ${attempts.length} reconcilable action dispatch attempt(s)`,
        };
      },
    });

    return okCliResult(execResult.result);
  }

  if (sub === 'reconcile') {
    const { id: attemptId, flags } = extractPositionalUuidAndFlags(
      argv.slice(2),
      'attempt-id',
      'attemptId',
      new Set([
        'token',
        'server-url',
        'attempt-id',
        'status',
        'evidence-ref',
        'intent-status',
        'provider-account',
        'receipt-key',
        'notes',
        'no-release-reservation',
        'idempotency-key',
        'json',
      ]),
      new Set(['no-release-reservation', 'json']),
    );
    optionalBooleanFlag(flags, 'json');
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const resolvedAttemptStatus = assertCliEnum<ReconcileAttemptResolution>(
      requireStringFlag(flags, 'status'),
      RECONCILE_ATTEMPT_RESOLUTIONS,
      'status',
    );
    const rawIntentStatus = optionalStringFlag(flags, 'intent-status');
    const resolvedIntentStatus =
      rawIntentStatus !== undefined
        ? assertCliEnum<ReconcileIntentResolution>(
            rawIntentStatus,
            RECONCILE_INTENT_RESOLUTIONS,
            'intent-status',
          )
        : undefined;
    const evidenceRef = requireStringFlag(flags, 'evidence-ref');
    const providerAccount = optionalStringFlag(flags, 'provider-account');
    const receiptKey = optionalStringFlag(flags, 'receipt-key');
    const notes = optionalStringFlag(flags, 'notes');
    const noReleaseReservation = optionalBooleanFlag(flags, 'no-release-reservation') === true;
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/actions/attempts/${encodeURIComponent(attemptId)}/reconcile`,
          {
            resolvedAttemptStatus,
            ...(resolvedIntentStatus !== undefined ? { resolvedIntentStatus } : {}),
            evidenceRef,
            ...(notes !== undefined ? { notes } : {}),
            ...(providerAccount !== undefined ? { providerAccount } : {}),
            ...(receiptKey !== undefined ? { receiptKey } : {}),
            ...(noReleaseReservation ? { releaseReservationOnNoEffect: false } : {}),
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await reconcileFact(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      dispatchAttemptId: attemptId,
      resolvedAttemptStatus,
      ...(resolvedIntentStatus !== undefined ? { resolvedIntentStatus } : {}),
      evidenceRef,
      ...(notes !== undefined ? { notes } : {}),
      ...(providerAccount !== undefined ? { providerAccount } : {}),
      ...(receiptKey !== undefined ? { receiptKey } : {}),
      ...(noReleaseReservation ? { releaseReservationOnNoEffect: false } : {}),
    });

    return okCliResult({
      ...execResult.result,
      commandId: execResult.commandId,
      replayed: execResult.replayed,
    });
  }

  throw new OpcError('VALIDATION_ERROR', `Unknown action subcommand: ${String(sub)}`);
}

async function handleMaturityCli(
  argv: readonly string[],
  deps: CliDeps,
  bus: CommandBus,
): Promise<CliResult> {
  const group = argv[1];
  const action = argv[2];

  if (group === 'windows' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'status', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<OperationWindowStatus>(rawStatus, OPERATION_WINDOW_STATUSES, 'status')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (status !== undefined) params.set('status', status);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(serverUrl, token, 'GET', `/api/maturity/windows${buildQuerySuffix(params)}`),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listOperationWindows(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(status !== undefined ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ windows: execResult.result });
  }

  if (group === 'windows' && action === 'register') {
    const flags = parseFlags(
      argv.slice(3),
      new Set([
        'token',
        'server-url',
        'window-id',
        'name',
        'scope',
        'window-days',
        'baseline-ref',
        'policy-version',
        'owner',
        'evaluator',
        'start',
        'min-samples',
        'slo-target-bps',
        'max-unknown-bps',
        'max-p95-ms',
        'max-rpo-ms',
        'max-rto-ms',
        'idempotency-key',
        'json',
      ]),
      new Set(['start', 'json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawWindowId = optionalStringFlag(flags, 'window-id');
    if (rawWindowId !== undefined) assertUuidValue(rawWindowId, 'window-id');
    const name = requireStringFlag(flags, 'name');
    const businessScope = requireStringFlag(flags, 'scope');
    const windowDays = requirePositiveIntFlag(flags, 'window-days');
    const baselineRef = requireStringFlag(flags, 'baseline-ref');
    const metricPolicyVersion = requireStringFlag(flags, 'policy-version');
    const owner = assertUuidValue(requireStringFlag(flags, 'owner'), 'owner');
    const evaluator = assertUuidValue(requireStringFlag(flags, 'evaluator'), 'evaluator');
    const startImmediately = optionalBooleanFlag(flags, 'start');
    const minRequiredSamples = optionalPositiveIntFlag(flags, 'min-samples') ?? 20;
    const sloTargetSuccessBps = optionalPositiveIntFlag(flags, 'slo-target-bps') ?? 9500;
    const maxUnknownRateBps = optionalNonNegativeIntFlag(flags, 'max-unknown-bps') ?? 200;
    const maxP95Ms = optionalNonNegativeIntFlag(flags, 'max-p95-ms') ?? 1000;
    const maxRpoMs = optionalNonNegativeIntFlag(flags, 'max-rpo-ms') ?? 5000;
    const maxRtoMs = optionalNonNegativeIntFlag(flags, 'max-rto-ms') ?? 30_000;
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    const objectives = {
      minRequiredSamples,
      sloTargetSuccessBps,
      maxUnknownRateBps,
      maxP95Ms,
      maxRpoMs,
      maxRtoMs,
    };

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(serverUrl, token, 'POST', '/api/maturity/windows', {
          ...(rawWindowId !== undefined ? { windowId: rawWindowId } : {}),
          name,
          businessScope,
          windowDays,
          baselineRef,
          metricPolicyVersion,
          objectives,
          ownerPrincipalId: owner,
          evaluatorPrincipalId: evaluator,
          ...(startImmediately !== undefined ? { startImmediately } : {}),
          idempotencyKey,
        }),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await registerOperationWindow(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(rawWindowId !== undefined ? { windowId: operationWindowId(rawWindowId) } : {}),
      name,
      businessScope,
      windowDays,
      baselineRef,
      metricPolicyVersion,
      objectives,
      ownerPrincipalId: principalId(owner),
      evaluatorPrincipalId: principalId(evaluator),
      ...(startImmediately !== undefined ? { startImmediately } : {}),
    });
    return okCliResult(execResult.result);
  }

  if (group === 'windows' && action === 'transition') {
    const { id: resolvedWindowId, flags } = extractPositionalUuidAndFlags(
      argv.slice(3),
      'window-id',
      'windowId',
      new Set([
        'token',
        'server-url',
        'window-id',
        'expected-version',
        'next-status',
        'reason',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const expectedVersion = requirePositiveIntFlag(flags, 'expected-version');
    const nextStatus = assertCliEnum<OperationWindowStatus>(
      requireStringFlag(flags, 'next-status'),
      OPERATION_WINDOW_STATUSES,
      'next-status',
    );
    const reason = optionalStringFlag(flags, 'reason');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/maturity/windows/${resolvedWindowId}/transition`,
          {
            expectedVersion,
            nextStatus,
            ...(reason !== undefined ? { reason } : {}),
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await transitionOperationWindow(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      windowId: operationWindowId(resolvedWindowId),
      expectedVersion,
      nextStatus,
      ...(reason !== undefined ? { reason } : {}),
    });
    return okCliResult(execResult.result);
  }

  if (group === 'snapshots' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'window-id', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawWindowId = optionalStringFlag(flags, 'window-id');
    if (rawWindowId !== undefined) assertUuidValue(rawWindowId, 'window-id');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawWindowId !== undefined) params.set('windowId', rawWindowId);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/maturity/snapshots${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listSloSnapshots(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawWindowId !== undefined ? { windowId: operationWindowId(rawWindowId) } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ snapshots: execResult.result });
  }

  if (group === 'snapshots' && action === 'capture') {
    const { id: resolvedWindowId, flags } = extractPositionalUuidAndFlags(
      argv.slice(3),
      'window-id',
      'windowId',
      new Set([
        'token',
        'server-url',
        'window-id',
        'cutoff-at',
        'all-hard-gates-passed',
        'extra-human-minutes',
        'idempotency-key',
        'json',
      ]),
      new Set(['all-hard-gates-passed', 'json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const cutoffAt = optionalStringFlag(flags, 'cutoff-at');
    const allHardGatesPassed = optionalBooleanFlag(flags, 'all-hard-gates-passed');
    const extraHumanMinutes = optionalNonNegativeIntFlag(flags, 'extra-human-minutes');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/maturity/windows/${resolvedWindowId}/snapshots`,
          {
            ...(cutoffAt !== undefined ? { cutoffAt } : {}),
            ...(allHardGatesPassed !== undefined ? { allHardGatesPassed } : {}),
            ...(extraHumanMinutes !== undefined ? { extraHumanMinutes } : {}),
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await captureSloObservationSnapshot(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      windowId: operationWindowId(resolvedWindowId),
      ...(cutoffAt !== undefined ? { cutoffAt } : {}),
      ...(allHardGatesPassed !== undefined ? { allHardGatesPassed } : {}),
      ...(extraHumanMinutes !== undefined ? { extraHumanMinutes } : {}),
    });
    return okCliResult(execResult.result);
  }

  if (group === 'retrospectives' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'window-id', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawWindowId = optionalStringFlag(flags, 'window-id');
    if (rawWindowId !== undefined) assertUuidValue(rawWindowId, 'window-id');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawWindowId !== undefined) params.set('windowId', rawWindowId);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/maturity/retrospectives${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listRetrospectives(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawWindowId !== undefined ? { windowId: operationWindowId(rawWindowId) } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ retrospectives: execResult.result });
  }

  if (group === 'retrospectives' && action === 'record') {
    const { id: resolvedWindowId, flags } = extractPositionalUuidAndFlags(
      argv.slice(3),
      'window-id',
      'windowId',
      new Set([
        'token',
        'server-url',
        'window-id',
        'snapshot-id',
        'verdict',
        'findings',
        'proposal-refs',
        'evidence-refs',
        'notes',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const snapshotId = assertUuidValue(requireStringFlag(flags, 'snapshot-id'), 'snapshot-id');
    const verdict = assertCliEnum<RetrospectiveVerdict>(
      requireStringFlag(flags, 'verdict'),
      RETROSPECTIVE_VERDICTS,
      'verdict',
    );
    const findings = optionalCsvListFlag(flags, 'findings') ?? [];
    const proposalRefs = optionalCsvListFlag(flags, 'proposal-refs') ?? [];
    const evidenceRefs = optionalCsvListFlag(flags, 'evidence-refs') ?? [];
    const notes = optionalStringFlag(flags, 'notes');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/maturity/windows/${resolvedWindowId}/retrospectives`,
          {
            snapshotId,
            verdict,
            findings: [...findings],
            proposalRefs: [...proposalRefs],
            evidenceRefs: [...evidenceRefs],
            ...(notes !== undefined ? { notes } : {}),
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await recordOperationalRetrospective(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      windowId: operationWindowId(resolvedWindowId),
      snapshotId: sloSnapshotId(snapshotId),
      verdict,
      findings,
      proposalRefs,
      evidenceRefs,
      ...(notes !== undefined ? { notes } : {}),
    });
    return okCliResult(execResult.result);
  }

  throw new OpcError(
    'VALIDATION_ERROR',
    `Unknown maturity subcommand: ${String(group)} ${String(action)}`.trim(),
  );
}

async function handleDebtCli(
  argv: readonly string[],
  deps: CliDeps,
  bus: CommandBus,
): Promise<CliResult> {
  const sub = argv[1];

  if (sub === 'list') {
    const flags = parseFlags(
      argv.slice(2),
      new Set(['token', 'server-url', 'status', 'criticality', 'asset-ref', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<TechDebtStatus>(rawStatus, TECH_DEBT_STATUSES, 'status')
        : undefined;
    const rawCriticality = optionalStringFlag(flags, 'criticality');
    const criticality =
      rawCriticality !== undefined
        ? assertCliEnum<AssetCriticalityLevel>(
            rawCriticality,
            ASSET_CRITICALITY_LEVELS,
            'criticality',
          )
        : undefined;
    const assetRef = optionalStringFlag(flags, 'asset-ref');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (status !== undefined) params.set('status', status);
      if (criticality !== undefined) params.set('criticality', criticality);
      if (assetRef !== undefined) params.set('assetRef', assetRef);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(serverUrl, token, 'GET', `/api/debt/items${buildQuerySuffix(params)}`),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listTechDebtItems(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(status !== undefined ? { status } : {}),
      ...(criticality !== undefined ? { criticality } : {}),
      ...(assetRef !== undefined ? { assetRef } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ items: execResult.result });
  }

  if (sub === 'register') {
    const flags = parseFlags(
      argv.slice(2),
      new Set([
        'token',
        'server-url',
        'asset-ref',
        'asset-kind',
        'criticality',
        'owner',
        'purpose',
        'maintenance',
        'exit-criteria',
        'upkeep-micro-usd',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const assetRef = requireStringFlag(flags, 'asset-ref');
    const assetKind = requireStringFlag(flags, 'asset-kind');
    const criticality = assertCliEnum<AssetCriticalityLevel>(
      requireStringFlag(flags, 'criticality'),
      ASSET_CRITICALITY_LEVELS,
      'criticality',
    );
    const owner = assertUuidValue(requireStringFlag(flags, 'owner'), 'owner');
    const purpose = requireStringFlag(flags, 'purpose');
    const maintenanceCommitment = requireStringFlag(flags, 'maintenance');
    const exitCriteria = requireStringFlag(flags, 'exit-criteria');
    const upkeepCost = requireSignedInt64MicroUsdFlag(flags, 'upkeep-micro-usd');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(serverUrl, token, 'POST', '/api/debt/items', {
          assetRef,
          assetKind,
          criticality,
          ownerPrincipalId: owner,
          purpose,
          maintenanceCommitment,
          exitCriteria,
          upkeepCostMicroUsd: upkeepCost.toString(),
          idempotencyKey,
        }),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await registerTechDebtItem(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      assetRef,
      assetKind,
      criticality,
      ownerPrincipalId: principalId(owner),
      purpose,
      maintenanceCommitment,
      exitCriteria,
      upkeepCostMicroUsd: nonNegativeMicroUsd(upkeepCost),
    });
    return okCliResult(execResult.result);
  }

  if (sub === 'transition') {
    const { id: resolvedDebtId, flags } = extractPositionalUuidAndFlags(
      argv.slice(2),
      'tech-debt-id',
      'techDebtId',
      new Set([
        'token',
        'server-url',
        'tech-debt-id',
        'expected-version',
        'next-status',
        'upkeep-micro-usd',
        'reason',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const expectedVersion = requirePositiveIntFlag(flags, 'expected-version');
    const nextStatus = assertCliEnum<TechDebtStatus>(
      requireStringFlag(flags, 'next-status'),
      TECH_DEBT_STATUSES,
      'next-status',
    );
    const upkeepCost = optionalSignedInt64MicroUsdFlag(flags, 'upkeep-micro-usd');
    const reason = optionalStringFlag(flags, 'reason');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/debt/items/${resolvedDebtId}/transition`,
          {
            expectedVersion,
            nextStatus,
            ...(upkeepCost !== undefined ? { upkeepCostMicroUsd: upkeepCost.toString() } : {}),
            ...(reason !== undefined ? { reason } : {}),
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await transitionTechDebtItem(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      techDebtId: techDebtId(resolvedDebtId),
      expectedVersion,
      nextStatus,
      ...(upkeepCost !== undefined ? { upkeepCostMicroUsd: nonNegativeMicroUsd(upkeepCost) } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    return okCliResult(execResult.result);
  }

  if (sub === 'inventory') {
    const flags = parseFlags(
      argv.slice(2),
      new Set(['token', 'server-url', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(await callServerApi(serverUrl, token, 'GET', '/api/debt/inventory'));
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await buildAssetInventoryHealth(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
    });
    return okCliResult(execResult.result);
  }

  if (sub === 'retire') {
    const action = argv[2];

    if (action === 'list') {
      const flags = parseFlags(
        argv.slice(3),
        new Set(['token', 'server-url', 'asset-ref', 'decision', 'limit', 'json']),
        new Set(['json']),
      );
      const serverUrl = resolveOptionalServerUrl(flags, deps);
      const assetRef = optionalStringFlag(flags, 'asset-ref');
      const rawDecision = optionalStringFlag(flags, 'decision');
      const decision =
        rawDecision !== undefined
          ? assertCliEnum<AssetRetirementDecision>(
              rawDecision,
              ASSET_RETIREMENT_DECISIONS,
              'decision',
            )
          : undefined;
      const limit = optionalPositiveIntFlag(flags, 'limit');

      if (serverUrl !== undefined) {
        const token = resolveRawBearerToken(flags, deps.defaultToken);
        const params = new URLSearchParams();
        if (assetRef !== undefined) params.set('assetRef', assetRef);
        if (decision !== undefined) params.set('decision', decision);
        if (limit !== undefined) params.set('limit', String(limit));
        return okCliResult(
          await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/debt/retirements${buildQuerySuffix(params)}`,
          ),
        );
      }

      const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
      const execResult = await listAssetRetirements(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        ...(assetRef !== undefined ? { assetRef } : {}),
        ...(decision !== undefined ? { decision } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return okCliResult({ retirements: execResult.result });
    }

    if (action === 'evaluate') {
      const flags = parseFlags(
        argv.slice(3),
        new Set([
          'token',
          'server-url',
          'asset-ref',
          'capability-id',
          'product-id',
          'asset-kind',
          'criticality',
          'override',
          'override-reason',
          'unknown-dependencies',
          'json',
        ]),
        new Set(['override', 'json']),
      );
      const serverUrl = resolveOptionalServerUrl(flags, deps);
      const assetRef = resolveAssetRefFromFlags(flags);
      const assetKind = requireStringFlag(flags, 'asset-kind');
      const criticality = assertCliEnum<AssetCriticalityLevel>(
        requireStringFlag(flags, 'criticality'),
        ASSET_CRITICALITY_LEVELS,
        'criticality',
      );
      const explicitCriticalOverrideApproval = optionalBooleanFlag(flags, 'override');
      const criticalOverrideReason = optionalStringFlag(flags, 'override-reason');
      const unknownDependenciesCount = optionalNonNegativeIntFlag(flags, 'unknown-dependencies');

      if (serverUrl !== undefined) {
        const token = resolveRawBearerToken(flags, deps.defaultToken);
        return okCliResult(
          await callServerApi(serverUrl, token, 'POST', '/api/debt/retirements/evaluate', {
            assetRef,
            assetKind,
            criticality,
            ...(explicitCriticalOverrideApproval !== undefined
              ? { explicitCriticalOverrideApproval }
              : {}),
            ...(criticalOverrideReason !== undefined ? { criticalOverrideReason } : {}),
            ...(unknownDependenciesCount !== undefined ? { unknownDependenciesCount } : {}),
          }),
        );
      }

      const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
      const execResult = await evaluateAssetRetirementReadiness(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        assetRef,
        assetKind,
        criticality,
        ...(explicitCriticalOverrideApproval !== undefined
          ? { explicitCriticalOverrideApproval }
          : {}),
        ...(criticalOverrideReason !== undefined ? { criticalOverrideReason } : {}),
        ...(unknownDependenciesCount !== undefined ? { unknownDependenciesCount } : {}),
      });
      return okCliResult(execResult.result);
    }

    if (action === 'execute') {
      const flags = parseFlags(
        argv.slice(3),
        new Set([
          'token',
          'server-url',
          'asset-ref',
          'capability-id',
          'product-id',
          'asset-kind',
          'criticality',
          'reason',
          'override',
          'override-reason',
          'replacement-ref',
          'unknown-dependencies',
          'idempotency-key',
          'json',
        ]),
        new Set(['override', 'json']),
      );
      const serverUrl = resolveOptionalServerUrl(flags, deps);
      const assetRef = resolveAssetRefFromFlags(flags);
      const assetKind = requireStringFlag(flags, 'asset-kind');
      const criticality = assertCliEnum<AssetCriticalityLevel>(
        requireStringFlag(flags, 'criticality'),
        ASSET_CRITICALITY_LEVELS,
        'criticality',
      );
      const reason = requireStringFlag(flags, 'reason');
      const explicitCriticalOverrideApproval = optionalBooleanFlag(flags, 'override');
      const criticalOverrideReason = optionalStringFlag(flags, 'override-reason');
      const replacementRef = optionalStringFlag(flags, 'replacement-ref');
      const unknownDependenciesCount = optionalNonNegativeIntFlag(flags, 'unknown-dependencies');
      const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

      if (serverUrl !== undefined) {
        const token = resolveRawBearerToken(flags, deps.defaultToken);
        return okCliResult(
          await callServerApi(serverUrl, token, 'POST', '/api/debt/retirements/execute', {
            assetRef,
            assetKind,
            criticality,
            reason,
            ...(explicitCriticalOverrideApproval !== undefined
              ? { explicitCriticalOverrideApproval }
              : {}),
            ...(criticalOverrideReason !== undefined ? { criticalOverrideReason } : {}),
            ...(replacementRef !== undefined ? { replacementRef } : {}),
            ...(unknownDependenciesCount !== undefined ? { unknownDependenciesCount } : {}),
            idempotencyKey,
          }),
        );
      }

      const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
      const execResult = await executeControlledAssetRetirement(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        assetRef,
        assetKind,
        criticality,
        reason,
        ...(explicitCriticalOverrideApproval !== undefined
          ? { explicitCriticalOverrideApproval }
          : {}),
        ...(criticalOverrideReason !== undefined ? { criticalOverrideReason } : {}),
        ...(replacementRef !== undefined ? { replacementRef } : {}),
        ...(unknownDependenciesCount !== undefined ? { unknownDependenciesCount } : {}),
      });
      return okCliResult(execResult.result);
    }

    if (action === 'restore') {
      const flags = parseFlags(
        argv.slice(3),
        new Set([
          'token',
          'server-url',
          'asset-ref',
          'capability-id',
          'product-id',
          'asset-kind',
          'prior-ref',
          'replacement-ref',
          'reason',
          'criticality',
          'idempotency-key',
          'json',
        ]),
        new Set(['json']),
      );
      const serverUrl = resolveOptionalServerUrl(flags, deps);
      const assetRef = resolveAssetRefFromFlags(flags);
      const assetKind = requireStringFlag(flags, 'asset-kind');
      const priorRef = requireStringFlag(flags, 'prior-ref');
      const approvedReplacementReleaseRef = flags.has('replacement-ref')
        ? (flags.get('replacement-ref')?.trim() ?? '')
        : null;
      const reason = requireStringFlag(flags, 'reason');
      const rawCriticality = optionalStringFlag(flags, 'criticality');
      const criticality =
        rawCriticality !== undefined
          ? assertCliEnum<AssetCriticalityLevel>(
              rawCriticality,
              ASSET_CRITICALITY_LEVELS,
              'criticality',
            )
          : undefined;
      const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

      if (serverUrl !== undefined) {
        const token = resolveRawBearerToken(flags, deps.defaultToken);
        return okCliResult(
          await callServerApi(serverUrl, token, 'POST', '/api/debt/retirements/restore', {
            assetRef,
            assetKind,
            priorRef,
            approvedReplacementReleaseRef,
            reason,
            ...(criticality !== undefined ? { criticality } : {}),
            idempotencyKey,
          }),
        );
      }

      const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
      const execResult = await restorePriorAssetVersion(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        assetRef,
        assetKind,
        priorRef,
        approvedReplacementReleaseRef,
        reason,
        ...(criticality !== undefined ? { criticality } : {}),
      });
      return okCliResult(execResult.result);
    }

    throw new OpcError('VALIDATION_ERROR', `Unknown debt retire subcommand: ${String(action)}`);
  }

  throw new OpcError('VALIDATION_ERROR', `Unknown debt subcommand: ${String(sub)}`);
}

async function handleContinuityCli(
  argv: readonly string[],
  deps: CliDeps,
  bus: CommandBus,
): Promise<CliResult> {
  const group = argv[1];
  const action = argv[2];

  if (group === 'plans' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'provider-key', 'tier', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const providerKey = optionalStringFlag(flags, 'provider-key');
    const rawTier = optionalStringFlag(flags, 'tier');
    const degradationTier =
      rawTier !== undefined
        ? assertCliEnum<DegradationTier>(rawTier, DEGRADATION_TIERS, 'tier')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (providerKey !== undefined) params.set('providerKey', providerKey);
      if (degradationTier !== undefined) params.set('degradationTier', degradationTier);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/continuity/plans${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listContinuityPlans(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(providerKey !== undefined ? { providerKey } : {}),
      ...(degradationTier !== undefined ? { degradationTier } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ plans: execResult.result });
  }

  if (group === 'plans' && action === 'register') {
    const flags = parseFlags(
      argv.slice(3),
      new Set([
        'token',
        'server-url',
        'plan-id',
        'provider-key',
        'primary-account-id',
        'tier',
        'max-429-backoff-ms',
        'emergency-reserve-slots',
        'aging-threshold-seconds',
        'expected-version',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawPlanId = optionalStringFlag(flags, 'plan-id');
    if (rawPlanId !== undefined) assertUuidValue(rawPlanId, 'plan-id');
    const providerKey = requireStringFlag(flags, 'provider-key');
    const primaryAccountId = requireStringFlag(flags, 'primary-account-id');
    const rawTier = optionalStringFlag(flags, 'tier');
    const degradationTier =
      rawTier !== undefined
        ? assertCliEnum<DegradationTier>(rawTier, DEGRADATION_TIERS, 'tier')
        : undefined;
    const max429BackoffMs = optionalNonNegativeIntFlag(flags, 'max-429-backoff-ms') ?? 15_000;
    const emergencyReserveSlots = optionalNonNegativeIntFlag(flags, 'emergency-reserve-slots') ?? 1;
    const agingThresholdSeconds = optionalPositiveIntFlag(flags, 'aging-threshold-seconds') ?? 60;
    const expectedVersion = optionalPositiveIntFlag(flags, 'expected-version');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(serverUrl, token, 'POST', '/api/continuity/plans', {
          ...(rawPlanId !== undefined ? { planId: rawPlanId } : {}),
          providerKey,
          primaryAccountId,
          fallbackTargets: [],
          ...(degradationTier !== undefined ? { degradationTier } : {}),
          max429BackoffMs,
          emergencyReserveSlots,
          agingThresholdSeconds,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          idempotencyKey,
        }),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await registerContinuityPlan(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(rawPlanId !== undefined ? { planId: continuityPlanId(rawPlanId) } : {}),
      providerKey,
      primaryAccountId,
      fallbackTargets: [],
      ...(degradationTier !== undefined ? { degradationTier } : {}),
      max429BackoffMs,
      emergencyReserveSlots,
      agingThresholdSeconds,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    return okCliResult(execResult.result);
  }

  if (group === 'drills' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'plan-id', 'kind', 'verdict', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawPlanId = optionalStringFlag(flags, 'plan-id');
    if (rawPlanId !== undefined) assertUuidValue(rawPlanId, 'plan-id');
    const rawKind = optionalStringFlag(flags, 'kind');
    const drillKind =
      rawKind !== undefined
        ? assertCliEnum<ContinuityDrillKind>(rawKind, CONTINUITY_DRILL_KINDS, 'kind')
        : undefined;
    const rawVerdict = optionalStringFlag(flags, 'verdict');
    const verdict =
      rawVerdict !== undefined
        ? assertCliEnum<ContinuityDrillVerdict>(rawVerdict, CONTINUITY_DRILL_VERDICTS, 'verdict')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawPlanId !== undefined) params.set('planId', rawPlanId);
      if (drillKind !== undefined) params.set('drillKind', drillKind);
      if (verdict !== undefined) params.set('verdict', verdict);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/continuity/drills${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listContinuityDrills(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawPlanId !== undefined ? { planId: continuityPlanId(rawPlanId) } : {}),
      ...(drillKind !== undefined ? { drillKind } : {}),
      ...(verdict !== undefined ? { verdict } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ drills: execResult.result });
  }

  if (group === 'degradation' && action === 'status') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'plan-id', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawPlanId = optionalStringFlag(flags, 'plan-id');
    if (rawPlanId !== undefined) assertUuidValue(rawPlanId, 'plan-id');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawPlanId !== undefined) params.set('planId', rawPlanId);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/continuity/degradation${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await getCurrentDegradationState(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawPlanId !== undefined ? { planId: continuityPlanId(rawPlanId) } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult(execResult.result);
  }

  if (group === 'degradation' && action === 'set') {
    const { id: resolvedPlanId, flags } = extractPositionalUuidAndFlags(
      argv.slice(3),
      'plan-id',
      'planId',
      new Set([
        'token',
        'server-url',
        'plan-id',
        'expected-version',
        'next-tier',
        'reason',
        'failure-cause',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const expectedVersion = requirePositiveIntFlag(flags, 'expected-version');
    const nextTier = assertCliEnum<DegradationTier>(
      requireStringFlag(flags, 'next-tier'),
      DEGRADATION_TIERS,
      'next-tier',
    );
    const triggerReason = requireStringFlag(flags, 'reason');
    const rawCause = optionalStringFlag(flags, 'failure-cause');
    const failureCause =
      rawCause !== undefined
        ? assertCliEnum<ContinuityFailureCause>(
            rawCause,
            CONTINUITY_FAILURE_CAUSES,
            'failure-cause',
          )
        : undefined;
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/continuity/plans/${resolvedPlanId}/degradation`,
          {
            expectedVersion,
            nextTier,
            triggerReason,
            ...(failureCause !== undefined ? { failureCause } : {}),
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await transitionDegradationTier(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      planId: continuityPlanId(resolvedPlanId),
      expectedVersion,
      nextTier,
      triggerReason,
      ...(failureCause !== undefined ? { failureCause } : {}),
    });
    return okCliResult(execResult.result);
  }

  throw new OpcError(
    'VALIDATION_ERROR',
    `Unknown continuity subcommand: ${String(group)} ${String(action)}`.trim(),
  );
}

function optionalUuidFlag(flags: ReadonlyMap<string, string>, name: string): string | undefined {
  const value = optionalStringFlag(flags, name);
  return value !== undefined ? assertUuidValue(value, name) : undefined;
}

async function handleOptimizeCli(
  argv: readonly string[],
  deps: CliDeps,
  bus: CommandBus,
): Promise<CliResult> {
  const group = argv[1];
  const action = argv[2];

  if (group === 'policies' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'scope', 'mode', 'frozen', 'limit', 'json']),
      new Set(['frozen', 'json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const scope = optionalStringFlag(flags, 'scope');
    const rawMode = optionalStringFlag(flags, 'mode');
    const mode =
      rawMode !== undefined
        ? assertCliEnum<WeightPolicyMode>(rawMode, WEIGHT_POLICY_MODES, 'mode')
        : undefined;
    const frozen = optionalBooleanFlag(flags, 'frozen');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (scope !== undefined) params.set('scope', scope);
      if (mode !== undefined) params.set('mode', mode);
      if (frozen !== undefined) params.set('frozen', String(frozen));
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/optimize/weight-policies${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listWeightPolicies(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(scope !== undefined ? { scope } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(frozen !== undefined ? { frozen } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ policies: execResult.result });
  }

  if (group === 'policies' && action === 'freeze-rollback') {
    const { id: resolvedPolicyId, flags } = extractPositionalUuidAndFlags(
      argv.slice(3),
      'policy-id',
      'policyId',
      new Set([
        'token',
        'server-url',
        'policy-id',
        'expected-version',
        'operation',
        'reason',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const expectedVersion = requirePositiveIntFlag(flags, 'expected-version');
    const operation = assertCliEnum<WeightPolicyOperation>(
      requireStringFlag(flags, 'operation'),
      WEIGHT_POLICY_OPERATIONS,
      'operation',
    );
    const reason = requireStringFlag(flags, 'reason');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/optimize/weight-policies/${resolvedPolicyId}/freeze-rollback`,
          {
            expectedVersion,
            operation,
            reason,
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await freezeOrRollbackWeightPolicy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      policyId: weightPolicyId(resolvedPolicyId),
      expectedVersion,
      operation,
      reason,
    });
    return okCliResult(execResult.result);
  }

  if (group === 'snapshots' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'policy-id', 'profile-key', 'domain', 'action', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawPolicyId = optionalUuidFlag(flags, 'policy-id');
    const profileKey = optionalStringFlag(flags, 'profile-key');
    const domain = optionalStringFlag(flags, 'domain');
    const rawAction = optionalStringFlag(flags, 'action');
    const snapshotAction =
      rawAction !== undefined
        ? assertCliEnum<CalibrationAction>(rawAction, CALIBRATION_ACTIONS, 'action')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawPolicyId !== undefined) params.set('policyId', rawPolicyId);
      if (profileKey !== undefined) params.set('profileKey', profileKey);
      if (domain !== undefined) params.set('domain', domain);
      if (snapshotAction !== undefined) params.set('action', snapshotAction);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/optimize/calibration-snapshots${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listCalibrationSnapshots(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawPolicyId !== undefined ? { policyId: weightPolicyId(rawPolicyId) } : {}),
      ...(profileKey !== undefined ? { profileKey } : {}),
      ...(domain !== undefined ? { domain } : {}),
      ...(snapshotAction !== undefined ? { action: snapshotAction } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ snapshots: execResult.result });
  }

  if (group === 'strategies' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'domain', 'status', 'tier', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const domain = optionalStringFlag(flags, 'domain');
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<CognitiveStrategyStatus>(
            rawStatus,
            COGNITIVE_STRATEGY_STATUSES,
            'status',
          )
        : undefined;
    const rawTier = optionalStringFlag(flags, 'tier');
    const tier =
      rawTier !== undefined
        ? assertCliEnum<CognitiveTier>(rawTier, COGNITIVE_TIERS, 'tier')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (domain !== undefined) params.set('domain', domain);
      if (status !== undefined) params.set('status', status);
      if (tier !== undefined) params.set('tier', tier);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/optimize/strategies${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listCognitiveStrategies(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(domain !== undefined ? { domain } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(tier !== undefined ? { tier } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ strategies: execResult.result });
  }

  if (group === 'speculative' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'task-id', 'step-id', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawTaskId = optionalUuidFlag(flags, 'task-id');
    const rawStepId = optionalUuidFlag(flags, 'step-id');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawTaskId !== undefined) params.set('taskId', rawTaskId);
      if (rawStepId !== undefined) params.set('stepId', rawStepId);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/optimize/speculative-runs${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listSpeculativeRuns(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawTaskId !== undefined ? { taskId: taskId(rawTaskId) } : {}),
      ...(rawStepId !== undefined ? { stepId: stepId(rawStepId) } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ runs: execResult.result });
  }

  throw new OpcError(
    'VALIDATION_ERROR',
    `Unknown optimize subcommand: ${String(group)} ${String(action)}`.trim(),
  );
}

async function handleComputeCli(
  argv: readonly string[],
  deps: CliDeps,
  bus: CommandBus,
): Promise<CliResult> {
  const group = argv[1];
  const action = argv[2];

  if (group === 'pools' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'placement', 'status', 'region', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawPlacement = optionalStringFlag(flags, 'placement');
    const placement =
      rawPlacement !== undefined
        ? assertCliEnum<ComputePlacement>(rawPlacement, COMPUTE_PLACEMENTS, 'placement')
        : undefined;
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<ComputePoolStatus>(rawStatus, COMPUTE_POOL_STATUSES, 'status')
        : undefined;
    const region = optionalStringFlag(flags, 'region');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (placement !== undefined) params.set('placement', placement);
      if (status !== undefined) params.set('status', status);
      if (region !== undefined) params.set('region', region);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(serverUrl, token, 'GET', `/api/compute/pools${buildQuerySuffix(params)}`),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listComputePools(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(placement !== undefined ? { placement } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ pools: execResult.result });
  }

  if (group === 'nodes' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'pool-id', 'status', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawPoolId = optionalUuidFlag(flags, 'pool-id');
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<ComputeNodeStatus>(rawStatus, COMPUTE_NODE_STATUSES, 'status')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawPoolId !== undefined) params.set('poolId', rawPoolId);
      if (status !== undefined) params.set('status', status);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(serverUrl, token, 'GET', `/api/compute/nodes${buildQuerySuffix(params)}`),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listComputeNodes(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawPoolId !== undefined ? { poolId: computePoolId(rawPoolId) } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ nodes: execResult.result });
  }

  if (group === 'leases' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'pool-id', 'state', 'holder-id', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawPoolId = optionalUuidFlag(flags, 'pool-id');
    const rawState = optionalStringFlag(flags, 'state');
    const state =
      rawState !== undefined
        ? assertCliEnum<ComputeLeaseState>(rawState, COMPUTE_LEASE_STATES, 'state')
        : undefined;
    const rawHolderId = optionalUuidFlag(flags, 'holder-id');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawPoolId !== undefined) params.set('poolId', rawPoolId);
      if (state !== undefined) params.set('state', state);
      if (rawHolderId !== undefined) params.set('holderPrincipalId', rawHolderId);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(serverUrl, token, 'GET', `/api/compute/leases${buildQuerySuffix(params)}`),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listComputeLeases(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawPoolId !== undefined ? { poolId: computePoolId(rawPoolId) } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(rawHolderId !== undefined ? { holderPrincipalId: principalId(rawHolderId) } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ leases: execResult.result });
  }

  if (group === 'leases' && action === 'mark-unknown') {
    const { id: resolvedLeaseId, flags } = extractPositionalUuidAndFlags(
      argv.slice(3),
      'lease-id',
      'leaseId',
      new Set(['token', 'server-url', 'lease-id', 'reason', 'idempotency-key', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const reason = requireStringFlag(flags, 'reason');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/compute/leases/${resolvedLeaseId}/mark-unknown`,
          {
            reason,
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await markComputeLeaseUnknown(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      leaseId: computeLeaseId(resolvedLeaseId),
      reason,
    });
    return okCliResult(execResult.result);
  }

  if (group === 'leases' && action === 'release') {
    const { id: resolvedLeaseId, flags } = extractPositionalUuidAndFlags(
      argv.slice(3),
      'lease-id',
      'leaseId',
      new Set([
        'token',
        'server-url',
        'lease-id',
        'evidence-ref',
        'duration-ms',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const releaseEvidenceRef = requireStringFlag(flags, 'evidence-ref');
    const durationMsOverride = optionalNonNegativeIntFlag(flags, 'duration-ms');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/compute/leases/${resolvedLeaseId}/release`,
          {
            releaseEvidenceRef,
            ...(durationMsOverride !== undefined ? { durationMsOverride } : {}),
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await releaseComputeLease(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      leaseId: computeLeaseId(resolvedLeaseId),
      releaseEvidenceRef,
      ...(durationMsOverride !== undefined ? { durationMsOverride } : {}),
    });
    return okCliResult(execResult.result);
  }

  throw new OpcError(
    'VALIDATION_ERROR',
    `Unknown compute subcommand: ${String(group)} ${String(action)}`.trim(),
  );
}

async function handleDistillCli(
  argv: readonly string[],
  deps: CliDeps,
  bus: CommandBus,
): Promise<CliResult> {
  const group = argv[1];
  const action = argv[2];

  if (group === 'datasets' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'split', 'status', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawSplit = optionalStringFlag(flags, 'split');
    const split =
      rawSplit !== undefined
        ? assertCliEnum<TrainingDatasetSplit>(rawSplit, TRAINING_DATASET_SPLITS, 'split')
        : undefined;
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<TrainingDatasetStatus>(rawStatus, TRAINING_DATASET_STATUSES, 'status')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (split !== undefined) params.set('split', split);
      if (status !== undefined) params.set('status', status);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/distill/datasets${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listTrainingDatasets(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(split !== undefined ? { split } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ datasets: execResult.result });
  }

  if (group === 'jobs' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'dataset-id', 'status', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawDatasetId = optionalUuidFlag(flags, 'dataset-id');
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<DistillationJobStatus>(rawStatus, DISTILLATION_JOB_STATUSES, 'status')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawDatasetId !== undefined) params.set('datasetId', rawDatasetId);
      if (status !== undefined) params.set('status', status);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(serverUrl, token, 'GET', `/api/distill/jobs${buildQuerySuffix(params)}`),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listDistillationJobs(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawDatasetId !== undefined ? { datasetId: trainingDatasetId(rawDatasetId) } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ jobs: execResult.result });
  }

  if (group === 'checkpoints' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'job-id', 'dataset-id', 'status', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawJobId = optionalUuidFlag(flags, 'job-id');
    const rawDatasetId = optionalUuidFlag(flags, 'dataset-id');
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<DistillationCheckpointStatus>(
            rawStatus,
            DISTILLATION_CHECKPOINT_STATUSES,
            'status',
          )
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawJobId !== undefined) params.set('jobId', rawJobId);
      if (rawDatasetId !== undefined) params.set('datasetId', rawDatasetId);
      if (status !== undefined) params.set('status', status);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/distill/checkpoints${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listDistillationCheckpoints(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawJobId !== undefined ? { jobId: distillationJobId(rawJobId) } : {}),
      ...(rawDatasetId !== undefined ? { datasetId: trainingDatasetId(rawDatasetId) } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ checkpoints: execResult.result });
  }

  if (group === 'revoke') {
    const flags = parseFlags(
      argv.slice(2),
      new Set([
        'token',
        'server-url',
        'source-ref',
        'reason',
        'max-lineage-nodes',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const revokedSourceRef = requireStringFlag(flags, 'source-ref');
    const reason = requireStringFlag(flags, 'reason');
    const maxLineageNodes = optionalPositiveIntFlag(flags, 'max-lineage-nodes');
    if (maxLineageNodes !== undefined && maxLineageNodes > 4096) {
      throw new OpcError('VALIDATION_ERROR', 'Flag --max-lineage-nodes must be <= 4096', {
        flag: 'max-lineage-nodes',
        value: maxLineageNodes,
      });
    }
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(serverUrl, token, 'POST', '/api/distill/revoke-source', {
          revokedSourceRef,
          reason,
          ...(maxLineageNodes !== undefined ? { maxLineageNodes } : {}),
          idempotencyKey,
        }),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await revokeTrainingSourceAndQuarantine(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      revokedSourceRef,
      reason,
      ...(maxLineageNodes !== undefined ? { maxLineageNodes } : {}),
    });
    return okCliResult(execResult.result);
  }

  throw new OpcError(
    'VALIDATION_ERROR',
    `Unknown distill subcommand: ${String(group)} ${String(action)}`.trim(),
  );
}

async function handleSelfRdCli(
  argv: readonly string[],
  deps: CliDeps,
  bus: CommandBus,
): Promise<CliResult> {
  const group = argv[1];
  const action = argv[2];

  if (group === 'diagnose') {
    const flags = parseFlags(
      argv.slice(2),
      new Set([
        'token',
        'server-url',
        'lookback-hours',
        'slo-threshold-bps',
        'min-repetition',
        'cost-threshold-micro-usd',
        'idempotency-key',
        'json',
      ]),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const lookbackHours = optionalPositiveIntFlag(flags, 'lookback-hours');
    if (lookbackHours !== undefined && lookbackHours > 8760) {
      throw new OpcError('VALIDATION_ERROR', 'Flag --lookback-hours must be between 1 and 8760', {
        flag: 'lookback-hours',
        value: lookbackHours,
      });
    }
    const sloErrorBudgetThresholdBps = optionalSignedIntFlag(flags, 'slo-threshold-bps');
    if (
      sloErrorBudgetThresholdBps !== undefined &&
      (sloErrorBudgetThresholdBps < -10_000 || sloErrorBudgetThresholdBps > 10_000)
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Flag --slo-threshold-bps must be between -10000 and 10000',
        { flag: 'slo-threshold-bps', value: sloErrorBudgetThresholdBps },
      );
    }
    const minRepetitionCount = optionalPositiveIntFlag(flags, 'min-repetition');
    const costAnomalyThresholdMicroUsd = optionalSignedInt64MicroUsdFlag(
      flags,
      'cost-threshold-micro-usd',
    );
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(serverUrl, token, 'POST', '/api/self-rd/diagnose', {
          ...(lookbackHours !== undefined ? { lookbackHours } : {}),
          ...(sloErrorBudgetThresholdBps !== undefined ? { sloErrorBudgetThresholdBps } : {}),
          ...(minRepetitionCount !== undefined ? { minRepetitionCount } : {}),
          ...(costAnomalyThresholdMicroUsd !== undefined
            ? { costAnomalyThresholdMicroUsd: costAnomalyThresholdMicroUsd.toString() }
            : {}),
          idempotencyKey,
        }),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await runSelfDiagnosisScan(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(lookbackHours !== undefined ? { lookbackHours } : {}),
      ...(sloErrorBudgetThresholdBps !== undefined ? { sloErrorBudgetThresholdBps } : {}),
      ...(minRepetitionCount !== undefined ? { minRepetitionCount } : {}),
      ...(costAnomalyThresholdMicroUsd !== undefined
        ? { costAnomalyThresholdMicroUsd: nonNegativeMicroUsd(costAnomalyThresholdMicroUsd) }
        : {}),
    });
    return okCliResult(execResult.result);
  }

  if (group === 'findings' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'source', 'severity', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawSource = optionalStringFlag(flags, 'source');
    const signalSource =
      rawSource !== undefined
        ? assertCliEnum<DiagnosisSignalSource>(rawSource, DIAGNOSIS_SIGNAL_SOURCES, 'source')
        : undefined;
    const rawSeverity = optionalStringFlag(flags, 'severity');
    const severity =
      rawSeverity !== undefined
        ? assertCliEnum<DiagnosisSeverity>(rawSeverity, DIAGNOSIS_SEVERITIES, 'severity')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (signalSource !== undefined) params.set('signalSource', signalSource);
      if (severity !== undefined) params.set('severity', severity);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/self-rd/findings${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listDiagnosisFindings(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(signalSource !== undefined ? { signalSource } : {}),
      ...(severity !== undefined ? { severity } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ findings: execResult.result });
  }

  if (group === 'proposals' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'finding-id', 'status', 'mutex-group', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawFindingId = optionalStringFlag(flags, 'finding-id');
    if (rawFindingId !== undefined) assertUuidValue(rawFindingId, 'finding-id');
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<SystemProposalStatus>(rawStatus, SYSTEM_PROPOSAL_STATUSES, 'status')
        : undefined;
    const mutexGroup = optionalStringFlag(flags, 'mutex-group');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawFindingId !== undefined) params.set('findingId', rawFindingId);
      if (status !== undefined) params.set('status', status);
      if (mutexGroup !== undefined) params.set('mutexGroup', mutexGroup);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/self-rd/proposals${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listSystemChangeProposals(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawFindingId !== undefined ? { findingId: diagnosisFindingId(rawFindingId) } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(mutexGroup !== undefined ? { mutexGroup } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ proposals: execResult.result });
  }

  if (group === 'attestations' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'proposal-id', 'verdict', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawProposalId = optionalStringFlag(flags, 'proposal-id');
    if (rawProposalId !== undefined) assertUuidValue(rawProposalId, 'proposal-id');
    const rawVerdict = optionalStringFlag(flags, 'verdict');
    const verdict =
      rawVerdict !== undefined
        ? assertCliEnum<EvaluationVerdict>(rawVerdict, EVALUATION_VERDICTS, 'verdict')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawProposalId !== undefined) params.set('proposalId', rawProposalId);
      if (verdict !== undefined) params.set('verdict', verdict);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/self-rd/attestations${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listBuildAttestations(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawProposalId !== undefined
        ? { proposalId: systemChangeProposalId(rawProposalId) }
        : {}),
      ...(verdict !== undefined ? { verdict } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ attestations: execResult.result });
  }

  if (group === 'decisions' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'proposal-id', 'decision', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawProposalId = optionalStringFlag(flags, 'proposal-id');
    if (rawProposalId !== undefined) assertUuidValue(rawProposalId, 'proposal-id');
    const rawDecision = optionalStringFlag(flags, 'decision');
    const decision =
      rawDecision !== undefined
        ? assertCliEnum<ReleaseDecisionKind>(rawDecision, RELEASE_DECISION_KINDS, 'decision')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawProposalId !== undefined) params.set('proposalId', rawProposalId);
      if (decision !== undefined) params.set('decision', decision);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/self-rd/decisions${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listReleaseDecisions(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawProposalId !== undefined
        ? { proposalId: systemChangeProposalId(rawProposalId) }
        : {}),
      ...(decision !== undefined ? { decision } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ decisions: execResult.result });
  }

  if (group === 'rollouts' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'proposal-id', 'status', 'mutex-group', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawProposalId = optionalStringFlag(flags, 'proposal-id');
    if (rawProposalId !== undefined) assertUuidValue(rawProposalId, 'proposal-id');
    const rawStatus = optionalStringFlag(flags, 'status');
    const status =
      rawStatus !== undefined
        ? assertCliEnum<CanaryRolloutStatus>(rawStatus, CANARY_ROLLOUT_STATUSES, 'status')
        : undefined;
    const mutexGroup = optionalStringFlag(flags, 'mutex-group');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawProposalId !== undefined) params.set('proposalId', rawProposalId);
      if (status !== undefined) params.set('status', status);
      if (mutexGroup !== undefined) params.set('mutexGroup', mutexGroup);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/self-rd/rollouts${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listCanaryRollouts(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawProposalId !== undefined
        ? { proposalId: systemChangeProposalId(rawProposalId) }
        : {}),
      ...(status !== undefined ? { status } : {}),
      ...(mutexGroup !== undefined ? { mutexGroup } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ rollouts: execResult.result });
  }

  if (group === 'telemetry' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'rollout-id', 'action', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawRolloutId = optionalStringFlag(flags, 'rollout-id');
    if (rawRolloutId !== undefined) assertUuidValue(rawRolloutId, 'rollout-id');
    const rawAction = optionalStringFlag(flags, 'action');
    const actionTaken =
      rawAction !== undefined
        ? assertCliEnum<CanaryGuardAction>(rawAction, CANARY_GUARD_ACTIONS, 'action')
        : undefined;
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawRolloutId !== undefined) params.set('rolloutId', rawRolloutId);
      if (actionTaken !== undefined) params.set('actionTaken', actionTaken);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/self-rd/telemetry${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listCanaryTelemetry(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawRolloutId !== undefined ? { rolloutId: canaryRolloutId(rawRolloutId) } : {}),
      ...(actionTaken !== undefined ? { actionTaken } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ observations: execResult.result });
  }

  if (group === 'rollbacks' && action === 'list') {
    const flags = parseFlags(
      argv.slice(3),
      new Set(['token', 'server-url', 'proposal-id', 'rollout-id', 'limit', 'json']),
      new Set(['json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const rawProposalId = optionalStringFlag(flags, 'proposal-id');
    if (rawProposalId !== undefined) assertUuidValue(rawProposalId, 'proposal-id');
    const rawRolloutId = optionalStringFlag(flags, 'rollout-id');
    if (rawRolloutId !== undefined) assertUuidValue(rawRolloutId, 'rollout-id');
    const limit = optionalPositiveIntFlag(flags, 'limit');

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      const params = new URLSearchParams();
      if (rawProposalId !== undefined) params.set('proposalId', rawProposalId);
      if (rawRolloutId !== undefined) params.set('rolloutId', rawRolloutId);
      if (limit !== undefined) params.set('limit', String(limit));
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'GET',
          `/api/self-rd/rollbacks${buildQuerySuffix(params)}`,
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await listRollbackLogs(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(rawProposalId !== undefined
        ? { proposalId: systemChangeProposalId(rawProposalId) }
        : {}),
      ...(rawRolloutId !== undefined ? { rolloutId: canaryRolloutId(rawRolloutId) } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return okCliResult({ rollbacks: execResult.result });
  }

  if (group === 'rollback') {
    const { id: rawRolloutId, flags } = extractPositionalUuidAndFlags(
      argv.slice(2),
      'rollout-id',
      'Rollout ID',
      new Set([
        'token',
        'server-url',
        'rollout-id',
        'reason',
        'reconcile-refs',
        'mark-irreversible-reconciled',
        'idempotency-key',
        'json',
      ]),
      new Set(['mark-irreversible-reconciled', 'json']),
    );
    const serverUrl = resolveOptionalServerUrl(flags, deps);
    const reason = requireStringFlag(flags, 'reason');
    const reconcileRefs = optionalCsvListFlag(flags, 'reconcile-refs');
    const markIrreversibleReconciled = optionalBooleanFlag(flags, 'mark-irreversible-reconciled');
    const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

    if (serverUrl !== undefined) {
      const token = resolveRawBearerToken(flags, deps.defaultToken);
      return okCliResult(
        await callServerApi(
          serverUrl,
          token,
          'POST',
          `/api/self-rd/rollouts/${encodeURIComponent(rawRolloutId)}/rollback`,
          {
            reason,
            ...(reconcileRefs !== undefined ? { reconcileRefs } : {}),
            ...(markIrreversibleReconciled !== undefined
              ? { markIrreversibleReconciled }
              : {}),
            idempotencyKey,
          },
        ),
      );
    }

    const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
    const execResult = await executeManualSystemRollback(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      rolloutId: canaryRolloutId(rawRolloutId),
      reason,
      ...(reconcileRefs !== undefined ? { reconcileRefs } : {}),
      ...(markIrreversibleReconciled !== undefined ? { markIrreversibleReconciled } : {}),
    });
    return okCliResult(execResult.result);
  }

  throw new OpcError(
    'VALIDATION_ERROR',
    `Unknown self-rd subcommand: ${String(group)} ${String(action ?? '')}`.trim(),
  );
}

/**
 * Executes an `opc` CLI invocation deterministically without calling `process.exit()`.
 */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<CliResult> {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
      return {
        exitCode: 0,
        stdout: `${HELP_TEXT}\n`,
        stderr: '',
      };
    }

    const envAnchorDir = process.env['OPC_DR_ANCHOR_DIR']?.trim();
    const resolvedRecoveryAuthority =
      deps.recoveryAuthority ??
      (envAnchorDir !== undefined && envAnchorDir.length > 0
        ? new FileExternalEpochAnchor(envAnchorDir)
        : undefined);
    const bus =
      deps.bus ??
      new CommandBus(
        deps.pool,
        resolvedRecoveryAuthority !== undefined
          ? { recoveryAuthority: resolvedRecoveryAuthority }
          : undefined,
      );
    const cmd = argv[0];

    if (cmd === 'init') {
      const flags = parseFlags(
        argv.slice(1),
        new Set([
          'company-id',
          'name',
          'founder-name',
          'cap-micro-usd',
          'max-agents',
          'max-requests',
          'max-queued',
          'max-wait-ms',
          'idempotency-key',
        ]),
      );

      const rawCompanyId = optionalStringFlag(flags, 'company-id');
      const founderName = optionalStringFlag(flags, 'founder-name');
      const result = await bootstrapCompany(deps.pool, {
        ...(rawCompanyId !== undefined ? { companyId: companyId(rawCompanyId) } : {}),
        companyName: requireStringFlag(flags, 'name'),
        ...(founderName !== undefined ? { founderName } : {}),
        capMicroUsd: nonNegativeMicroUsd(requireNonNegativeBigIntFlag(flags, 'cap-micro-usd')),
        quotaPolicy: {
          maxAgents: requireNonNegativeIntFlag(flags, 'max-agents'),
          maxRequests: requireNonNegativeIntFlag(flags, 'max-requests'),
          maxQueued: requireNonNegativeIntFlag(flags, 'max-queued'),
          maxWaitMs: requireNonNegativeIntFlag(flags, 'max-wait-ms'),
        },
        idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
      });

      return {
        exitCode: 0,
        stdout: serializeCliJson(result),
        stderr: '',
        data: result,
      };
    }

    if (cmd === 'quota') {
      const sub = argv[1];
      if (sub === 'show') {
        const flags = parseFlags(argv.slice(2), new Set(['token']));
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);

        const execResult = await getQuotaOverview(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      if (sub === 'set') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'expected-version',
            'max-agents',
            'max-requests',
            'max-queued',
            'max-wait-ms',
            'approval-ref',
            'idempotency-key',
          ]),
        );
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const approvalRef = optionalStringFlag(flags, 'approval-ref');

        const execResult = await setQuotaPolicy(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          expectedVersion: requirePositiveIntFlag(flags, 'expected-version'),
          maxAgents: requireNonNegativeIntFlag(flags, 'max-agents'),
          maxRequests: requireNonNegativeIntFlag(flags, 'max-requests'),
          maxQueued: requireNonNegativeIntFlag(flags, 'max-queued'),
          maxWaitMs: requireNonNegativeIntFlag(flags, 'max-wait-ms'),
          ...(approvalRef !== undefined ? { approvalRef } : {}),
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown quota subcommand: ${String(sub)}`);
    }

    if (cmd === 'task') {
      const sub = argv[1];
      if (sub === 'create') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'title',
            'goal',
            'goal-ref',
            'plan-ref',
            'contract-ref',
            'business-scope',
            'step-key',
            'step-title',
            'execution-tier',
            'idempotency-key',
            'json',
          ]),
          new Set(['json']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const title = requireStringFlag(flags, 'title');
        const goal = optionalStringFlag(flags, 'goal');
        const goalRef = optionalStringFlag(flags, 'goal-ref');
        const planRef = optionalStringFlag(flags, 'plan-ref');
        const contractRef = optionalStringFlag(flags, 'contract-ref');
        const businessScope = optionalStringFlag(flags, 'business-scope');
        const stepKey = optionalStringFlag(flags, 'step-key') ?? 'step-1';
        const stepTitle = optionalStringFlag(flags, 'step-title') ?? title;
        const rawTier = optionalStringFlag(flags, 'execution-tier') ?? 'T1';
        if (!EXECUTION_TIERS.includes(rawTier as ExecutionTier)) {
          throw new OpcError('VALIDATION_ERROR', `Invalid --execution-tier: ${rawTier}`);
        }
        const executionTier = rawTier as ExecutionTier;

        const metadata: Record<string, unknown> = {
          ...(goalRef !== undefined ? { goalRef } : {}),
          ...(planRef !== undefined ? { planRef } : {}),
          ...(contractRef !== undefined ? { contractRef } : {}),
        };
        const resolvedGoal = goal ?? goalRef;
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          return okCliResult(
            await callServerApi(serverUrl, token, 'POST', '/api/tasks', {
              title,
              ...(resolvedGoal !== undefined ? { goal: resolvedGoal } : {}),
              ...(businessScope !== undefined ? { businessScope } : {}),
              ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
              steps: [
                {
                  stepKey,
                  title: stepTitle,
                  executionTier,
                },
              ],
              idempotencyKey,
            }),
          );
        }

        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const execResult = await createTask(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          idempotencyKey,
          title,
          ...(resolvedGoal !== undefined ? { goal: resolvedGoal } : {}),
          ...(businessScope !== undefined ? { businessScope } : {}),
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
          steps: [
            {
              stepKey,
              title: stepTitle,
              executionTier,
            },
          ],
        });

        return okCliResult(execResult.result);
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown task subcommand: ${String(sub)}`);
    }

    if (cmd === 'stop') {
      const flags = parseFlags(
        argv.slice(1),
        new Set(['token', 'reason', 'idempotency-key']),
      );
      const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
      const reason = optionalStringFlag(flags, 'reason');

      const execResult = await stopCompany(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
        ...(reason !== undefined ? { reason } : {}),
      });

      return {
        exitCode: 0,
        stdout: serializeCliJson(execResult.result),
        stderr: '',
        data: execResult.result,
      };
    }

    if (cmd === 'rearm') {
      const flags = parseFlags(
        argv.slice(1),
        new Set([
          'token',
          'server-url',
          'expected-stop-epoch',
          'expected-recovery-epoch',
          'approval-ref',
          'reconciliation-inventory-ref',
          'anchor-dir',
          'reason',
          'idempotency-key',
        ]),
      );
      const serverUrl = resolveOptionalServerUrl(flags, deps);
      const expectedStopEpoch = requireNonNegativeIntFlag(flags, 'expected-stop-epoch');
      const expectedRecoveryEpoch = optionalNonNegativeIntFlag(flags, 'expected-recovery-epoch');
      const approvalRef = requireStringFlag(flags, 'approval-ref');
      const reconciliationInventoryRef = optionalStringFlag(flags, 'reconciliation-inventory-ref');
      const anchorDir = optionalStringFlag(flags, 'anchor-dir');
      const reason = optionalStringFlag(flags, 'reason');
      const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

      let data: unknown;
      if (serverUrl !== undefined) {
        const token = resolveRawBearerToken(flags, deps.defaultToken);
        data = await callServerApi(serverUrl, token, 'POST', '/api/company/rearm', {
          expectedStopEpoch,
          ...(expectedRecoveryEpoch !== undefined ? { expectedRecoveryEpoch } : {}),
          approvalRef,
          ...(reconciliationInventoryRef !== undefined ? { reconciliationInventoryRef } : {}),
          ...(reason !== undefined ? { reason } : {}),
          idempotencyKey,
        });
      } else {
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const execResult = await rearmCompany(
          bus,
          {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            expectedStopEpoch,
            ...(expectedRecoveryEpoch !== undefined ? { expectedRecoveryEpoch } : {}),
            approvalRef,
            ...(reconciliationInventoryRef !== undefined ? { reconciliationInventoryRef } : {}),
            ...(reason !== undefined ? { reason } : {}),
            idempotencyKey,
          },
          anchorDir !== undefined
            ? { recoveryAuthority: new FileExternalEpochAnchor(anchorDir) }
            : undefined,
        );
        data = execResult.result;
      }

      return {
        exitCode: 0,
        stdout: serializeCliJson(data),
        stderr: '',
        data,
      };
    }

    if (cmd === 'org') {
      const sub = argv[1];
      if (sub === 'install-blueprint') {
        const flags = parseFlags(argv.slice(2), new Set(['token', 'idempotency-key']));
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);

        const execResult = await installInitialOrgBlueprint(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      if (sub === 'tree') {
        const flags = parseFlags(argv.slice(2), new Set(['token']));
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);

        const execResult = await getOrgTree(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      if (sub === 'route') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'task-id',
            'source-org-id',
            'capability-ref',
            'service-contract-id',
            'service-version',
            'target-org-id',
            'target-recipient-principal-id',
            'purpose',
            'return-to-org-id',
            'return-to-principal-id',
            'data-return-scope',
            'request-direct-call',
            'estimated-cost-micro-usd',
            'idempotency-key',
          ]),
          new Set(['request-direct-call']),
        );
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const capabilityRef = optionalStringFlag(flags, 'capability-ref');
        const rawContractId = optionalStringFlag(flags, 'service-contract-id');
        const serviceVersion = optionalPositiveIntFlag(flags, 'service-version');
        const rawTargetOrgId = optionalStringFlag(flags, 'target-org-id');
        const rawRecipientId = optionalStringFlag(flags, 'target-recipient-principal-id');
        const rawReturnToOrgId = optionalStringFlag(flags, 'return-to-org-id');
        const rawReturnToPrincipalId = optionalStringFlag(flags, 'return-to-principal-id');
        const dataReturnScope = optionalCsvListFlag(flags, 'data-return-scope');
        const requestDirectCall = optionalBooleanFlag(flags, 'request-direct-call');
        const estimatedCost = optionalNonNegativeBigIntFlag(flags, 'estimated-cost-micro-usd');

        const execResult = await routeOrgRequest(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
          taskId: taskId(requireStringFlag(flags, 'task-id')),
          sourceOrgId: orgId(requireStringFlag(flags, 'source-org-id')),
          ...(rawReturnToOrgId !== undefined ? { returnToOrgId: orgId(rawReturnToOrgId) } : {}),
          ...(rawReturnToPrincipalId !== undefined
            ? { returnToPrincipalId: principalId(rawReturnToPrincipalId) }
            : {}),
          ...(rawContractId !== undefined
            ? { serviceContractId: serviceContractId(rawContractId) }
            : {}),
          ...(capabilityRef !== undefined ? { capabilityRef } : {}),
          ...(serviceVersion !== undefined ? { serviceVersion } : {}),
          ...(rawTargetOrgId !== undefined ? { targetOrgId: orgId(rawTargetOrgId) } : {}),
          ...(rawRecipientId !== undefined
            ? { targetRecipientPrincipalId: principalId(rawRecipientId) }
            : {}),
          purpose: requireStringFlag(flags, 'purpose'),
          ...(dataReturnScope !== undefined ? { dataReturnScope } : {}),
          ...(requestDirectCall !== undefined ? { requestDirectCall } : {}),
          ...(estimatedCost !== undefined
            ? { estimatedCostMicroUsd: nonNegativeMicroUsd(estimatedCost) }
            : {}),
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown org subcommand: ${String(sub)}`);
    }

    if (cmd === 'hr') {
      const sub = argv[1];
      if (sub === 'retire') {
        let positionalAgentId: string | undefined;
        let flagStart = 2;
        const maybeAgentArg = argv[2];
        if (maybeAgentArg !== undefined && !maybeAgentArg.startsWith('--')) {
          positionalAgentId = maybeAgentArg.trim();
          if (positionalAgentId.length === 0) {
            throw new OpcError('VALIDATION_ERROR', 'Agent ID must not be empty');
          }
          flagStart = 3;
        }
        const flags = parseFlags(
          argv.slice(flagStart),
          new Set([
            'token',
            'agent-id',
            'expected-version',
            'unknown-dependencies',
            'reason',
            'idempotency-key',
          ]),
        );
        const flagAgentId = optionalStringFlag(flags, 'agent-id');
        if (
          positionalAgentId !== undefined &&
          flagAgentId !== undefined &&
          positionalAgentId !== flagAgentId
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Positional <agentId> and --agent-id must match when both are provided',
          );
        }
        const resolvedAgentId = positionalAgentId ?? flagAgentId;
        if (resolvedAgentId === undefined) {
          throw new OpcError('VALIDATION_ERROR', 'Missing required <agentId> or --agent-id');
        }

        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const expectedVersion = optionalPositiveIntFlag(flags, 'expected-version');
        const unknownDependencies = optionalNonNegativeIntFlag(flags, 'unknown-dependencies');
        const reason = optionalStringFlag(flags, 'reason');

        const execResult = await transitionAgentLifecycle(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
          agentPrincipalId: principalId(resolvedAgentId),
          targetLifecycle: 'RETIRED',
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          ...(unknownDependencies !== undefined ? { unknownDependencies } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown hr subcommand: ${String(sub)}`);
    }

    if (cmd === 'memory') {
      const sub = argv[1];
      if (sub === 'list') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'scope',
            'fact-key',
            'purpose',
            'kind',
            'status',
            'limit',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const scopeRef = optionalStringFlag(flags, 'scope');
        const factKey = optionalStringFlag(flags, 'fact-key');
        const purpose = optionalStringFlag(flags, 'purpose');
        const rawKind = optionalStringFlag(flags, 'kind');
        const kind =
          rawKind !== undefined ? assertCliEnum<MemoryKind>(rawKind, MEMORY_KINDS, 'kind') : undefined;
        const rawStatus = optionalStringFlag(flags, 'status');
        const status =
          rawStatus !== undefined
            ? assertCliEnum<MemoryStatus>(rawStatus, MEMORY_STATUSES, 'status')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (scopeRef !== undefined) params.set('scopeRef', scopeRef);
          if (factKey !== undefined) params.set('factKey', factKey);
          if (purpose !== undefined) params.set('purpose', purpose);
          if (kind !== undefined) params.set('kind', kind);
          if (status !== undefined) params.set('status', status);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/memory${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listMemories(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(scopeRef !== undefined ? { scopeRef } : {}),
            ...(factKey !== undefined ? { factKey } : {}),
            ...(purpose !== undefined ? { purpose } : {}),
            ...(kind !== undefined ? { kind } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { memories: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'propose') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'memory-id',
            'scope',
            'fact-key',
            'purpose',
            'kind',
            'epistemic-type',
            'title',
            'content',
            'source',
            'rights',
            'idempotency-key',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMemId = optionalStringFlag(flags, 'memory-id');
        if (rawMemId !== undefined) {
          assertUuidValue(rawMemId, 'memory-id');
        }
        const scopeRef = requireStringFlag(flags, 'scope');
        const factKey = optionalStringFlag(flags, 'fact-key');
        const purpose = requireStringFlag(flags, 'purpose');
        const kind = assertCliEnum<MemoryKind>(
          requireStringFlag(flags, 'kind'),
          MEMORY_KINDS,
          'kind',
        );
        const epistemicType = assertCliEnum<EpistemicType>(
          requireStringFlag(flags, 'epistemic-type'),
          EPISTEMIC_TYPES,
          'epistemic-type',
        );
        const title = requireStringFlag(flags, 'title');
        const contentText = requireStringFlag(flags, 'content');
        const sourceRef = requireStringFlag(flags, 'source');
        const rightsRef = optionalStringFlag(flags, 'rights') ?? 'internal';
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/memory/propose', {
            ...(rawMemId !== undefined ? { memoryId: rawMemId } : {}),
            scopeRef,
            ...(factKey !== undefined ? { factKey } : {}),
            purpose,
            rightsRef,
            kind,
            epistemicType,
            title,
            contentText,
            sourceRef,
            idempotencyKey,
          });
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const embeddingProvider = deps.embeddingProvider ?? new DeterministicEmbeddingProvider();
          const execResult = await proposeMemory(bus, embeddingProvider, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            ...(rawMemId !== undefined ? { memoryId: memoryId(rawMemId) } : {}),
            scopeRef,
            ...(factKey !== undefined ? { factKey } : {}),
            purpose,
            rightsRef,
            kind,
            epistemicType,
            title,
            contentText,
            sourceRef,
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'rag') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'query', 'limit', 'purpose', 'scope']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const queryText = requireStringFlag(flags, 'query');
        const limit = optionalPositiveIntFlag(flags, 'limit');
        const purpose = optionalStringFlag(flags, 'purpose');
        const scopeRef = optionalStringFlag(flags, 'scope');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/memory/rag', {
            queryText,
            ...(limit !== undefined ? { limit } : {}),
            ...(purpose !== undefined ? { purpose } : {}),
            ...(scopeRef !== undefined ? { scopeRef } : {}),
          });
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const embeddingProvider = deps.embeddingProvider ?? new DeterministicEmbeddingProvider();
          const execResult = await queryHybridRag(bus, embeddingProvider, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            queryText,
            ...(limit !== undefined ? { limit } : {}),
            ...(purpose !== undefined ? { purpose } : {}),
            ...(scopeRef !== undefined ? { scopeRef } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'revoke') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'memory-id', 'source', 'reason', 'idempotency-key']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMemoryId = optionalStringFlag(flags, 'memory-id');
        if (rawMemoryId !== undefined) {
          assertUuidValue(rawMemoryId, 'memory-id');
        }
        const sourceRef = optionalStringFlag(flags, 'source');
        if (rawMemoryId === undefined && sourceRef === undefined) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Either --memory-id or --source must be provided',
          );
        }
        const reason = requireStringFlag(flags, 'reason');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/memory/revoke', {
            ...(rawMemoryId !== undefined ? { memoryId: rawMemoryId } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
            reason,
            idempotencyKey,
          });
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await revokeMemoryOrSource(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            ...(rawMemoryId !== undefined ? { memoryId: memoryId(rawMemoryId) } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
            reason,
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown memory subcommand: ${String(sub)}`);
    }

    if (cmd === 'capability') {
      const sub = argv[1];
      if (sub === 'list') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'kind', 'enabled-only']),
          new Set(['enabled-only']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawKind = optionalStringFlag(flags, 'kind');
        const kind =
          rawKind !== undefined
            ? assertCliEnum<CapabilityKind>(rawKind, CAPABILITY_KINDS, 'kind')
            : undefined;
        const enabledOnly = optionalBooleanFlag(flags, 'enabled-only');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (kind !== undefined) params.set('kind', kind);
          if (enabledOnly !== undefined) params.set('enabledOnly', String(enabledOnly));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/capabilities${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listCapabilities(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(kind !== undefined ? { kind } : {}),
            ...(enabledOnly !== undefined ? { enabledOnly } : {}),
          });
          data = { capabilities: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'publish') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'capability-id',
            'version-id',
            'target-status',
            'reason',
            'idempotency-key',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawCapId = assertUuidValue(requireStringFlag(flags, 'capability-id'), 'capability-id');
        const versionId = assertUuidValue(requireStringFlag(flags, 'version-id'), 'version-id');
        const rawTargetStatus = optionalStringFlag(flags, 'target-status') ?? 'ACTIVE';
        const targetStatus = assertCliEnum<'CANARY' | 'ACTIVE'>(
          rawTargetStatus,
          ['CANARY', 'ACTIVE'],
          'target-status',
        );
        const reason = optionalStringFlag(flags, 'reason');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(
            serverUrl,
            token,
            'POST',
            `/api/capabilities/${encodeURIComponent(rawCapId)}/publish`,
            {
              capabilityVersionId: versionId,
              targetStatus,
              ...(reason !== undefined ? { reason } : {}),
              idempotencyKey,
            },
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await publishCapability(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            capabilityId: capabilityId(rawCapId),
            capabilityVersionId: versionId,
            targetStatus,
            ...(reason !== undefined ? { reason } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'quarantine') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'capability-id',
            'version-id',
            'action',
            'reason',
            'idempotency-key',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawCapId = assertUuidValue(requireStringFlag(flags, 'capability-id'), 'capability-id');
        const rawVersionId = optionalStringFlag(flags, 'version-id');
        if (rawVersionId !== undefined) {
          assertUuidValue(rawVersionId, 'version-id');
        }
        const rawAction = optionalStringFlag(flags, 'action') ?? 'QUARANTINE';
        const action = assertCliEnum<'QUARANTINE' | 'REVOKE'>(
          rawAction,
          ['QUARANTINE', 'REVOKE'],
          'action',
        );
        const reason = requireStringFlag(flags, 'reason');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(
            serverUrl,
            token,
            'POST',
            `/api/capabilities/${encodeURIComponent(rawCapId)}/quarantine`,
            {
              ...(rawVersionId !== undefined ? { versionId: rawVersionId } : {}),
              action,
              reason,
              idempotencyKey,
            },
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await quarantineOrRevokeCapability(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            capabilityId: capabilityId(rawCapId),
            ...(rawVersionId !== undefined ? { versionId: rawVersionId } : {}),
            action,
            reason,
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown capability subcommand: ${String(sub)}`);
    }

    if (cmd === 'evolution') {
      const sub = argv[1];
      if (sub === 'proposals') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'status', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawStatus = optionalStringFlag(flags, 'status');
        const status =
          rawStatus !== undefined
            ? assertCliEnum<ChangeProposalStatus>(rawStatus, CHANGE_PROPOSAL_STATUSES, 'status')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (status !== undefined) params.set('status', status);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/evolution/proposals${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listChangeProposals(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(status !== undefined ? { status } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { proposals: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'experiments') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'status', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawStatus = optionalStringFlag(flags, 'status');
        const status =
          rawStatus !== undefined
            ? assertCliEnum<ExperimentStatus>(rawStatus, EXPERIMENT_STATUSES, 'status')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (status !== undefined) params.set('status', status);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/experiments${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listExperiments(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(status !== undefined ? { status } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { experiments: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'report') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'experiment-id']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawExpId = assertUuidValue(
          requireStringFlag(flags, 'experiment-id'),
          'experiment-id',
        );

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/experiments/${encodeURIComponent(rawExpId)}/report`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await evaluateExperimentReport(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            experimentId: experimentId(rawExpId),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown evolution subcommand: ${String(sub)}`);
    }

    if (cmd === 'business') {
      const sub = argv[1];
      if (sub === 'projects') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'state', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawState = optionalStringFlag(flags, 'state');
        const state =
          rawState !== undefined
            ? assertCliEnum<ProjectStatus>(rawState, PROJECT_STATUSES, 'state')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (state !== undefined) params.set('state', state);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/business/projects${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listProjects(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(state !== undefined ? { state } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { projects: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'products') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'state', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawState = optionalStringFlag(flags, 'state');
        const state =
          rawState !== undefined
            ? assertCliEnum<ProductStatus>(rawState, PRODUCT_STATUSES, 'state')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (state !== undefined) params.set('state', state);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/business/products${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listProducts(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(state !== undefined ? { state } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { products: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'commitments') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'customer-id',
            'product-id',
            'order-id',
            'state',
            'limit',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawCustomerId = optionalStringFlag(flags, 'customer-id');
        if (rawCustomerId !== undefined) assertUuidValue(rawCustomerId, 'customer-id');
        const rawProductId = optionalStringFlag(flags, 'product-id');
        if (rawProductId !== undefined) assertUuidValue(rawProductId, 'product-id');
        const rawOrderId = optionalStringFlag(flags, 'order-id');
        if (rawOrderId !== undefined) assertUuidValue(rawOrderId, 'order-id');
        const rawState = optionalStringFlag(flags, 'state');
        const state =
          rawState !== undefined
            ? assertCliEnum<CommitmentStatus>(rawState, COMMITMENT_STATUSES, 'state')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawCustomerId !== undefined) params.set('customerId', rawCustomerId);
          if (rawProductId !== undefined) params.set('productId', rawProductId);
          if (rawOrderId !== undefined) params.set('orderId', rawOrderId);
          if (state !== undefined) params.set('state', state);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/business/commitments${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listCustomerCommitments(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawCustomerId !== undefined ? { customerId: customerRefId(rawCustomerId) } : {}),
            ...(rawProductId !== undefined ? { productId: productId(rawProductId) } : {}),
            ...(rawOrderId !== undefined ? { orderId: orderRefId(rawOrderId) } : {}),
            ...(state !== undefined ? { state } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { commitments: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'revenue') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'currency',
            'filter-to-currency',
            'require-single-currency',
            'order-id',
          ]),
          new Set(['filter-to-currency', 'require-single-currency']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawCurrency = optionalStringFlag(flags, 'currency');
        if (rawCurrency !== undefined && !/^[A-Z]{3}$/.test(rawCurrency)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Flag --currency must be a 3-letter uppercase ISO currency code',
            { currency: rawCurrency },
          );
        }
        const rawOrderId = optionalStringFlag(flags, 'order-id');
        if (rawOrderId !== undefined) assertUuidValue(rawOrderId, 'order-id');
        const explicitFilterToCurrency = optionalBooleanFlag(flags, 'filter-to-currency');
        const requireSingleCurrency = optionalBooleanFlag(flags, 'require-single-currency');
        const filterToCurrency =
          explicitFilterToCurrency ??
          (rawCurrency !== undefined && requireSingleCurrency !== true ? true : undefined);

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawCurrency !== undefined) params.set('currency', rawCurrency);
          if (filterToCurrency !== undefined) {
            params.set('filterToCurrency', String(filterToCurrency));
          }
          if (requireSingleCurrency !== undefined) {
            params.set('requireSingleCurrency', String(requireSingleCurrency));
          }
          if (rawOrderId !== undefined) params.set('orderId', rawOrderId);
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/revenue/summary${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await getRevenueFiveStateSummary(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawCurrency !== undefined ? { currency: rawCurrency } : {}),
            ...(filterToCurrency !== undefined ? { filterToCurrency } : {}),
            ...(requireSingleCurrency !== undefined ? { requireSingleCurrency } : {}),
            ...(rawOrderId !== undefined ? { orderId: orderRefId(rawOrderId) } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown business subcommand: ${String(sub)}`);
    }

    if (cmd === 'proactive') {
      const sub = argv[1];
      if (sub === 'missions') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'mission-id', 'enabled', 'limit']),
          new Set(['enabled']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMissionId = optionalStringFlag(flags, 'mission-id');
        if (rawMissionId !== undefined) assertUuidValue(rawMissionId, 'mission-id');
        const enabled = optionalBooleanFlag(flags, 'enabled');
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawMissionId !== undefined) params.set('missionId', rawMissionId);
          if (enabled !== undefined) params.set('enabled', String(enabled));
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/proactive/missions${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listInitiativeMissions(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawMissionId !== undefined ? { missionId: missionId(rawMissionId) } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { missions: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'scan') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'mission-id', 'now-iso', 'idempotency-key']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMissionId = assertUuidValue(
          requireStringFlag(flags, 'mission-id'),
          'mission-id',
        );
        const nowIso = optionalStringFlag(flags, 'now-iso');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(
            serverUrl,
            token,
            'POST',
            `/api/proactive/missions/${encodeURIComponent(rawMissionId)}/scan`,
            {
              ...(nowIso !== undefined ? { nowIso } : {}),
              idempotencyKey,
            },
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await scanProactiveUtcSlot(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            missionId: missionId(rawMissionId),
            ...(nowIso !== undefined ? { nowIso } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'inbox') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'recipient-id',
            'status',
            'category',
            'include-silenced',
            'limit',
          ]),
          new Set(['include-silenced']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawRecipientId = optionalStringFlag(flags, 'recipient-id');
        if (rawRecipientId !== undefined) assertUuidValue(rawRecipientId, 'recipient-id');
        const rawStatus = optionalStringFlag(flags, 'status');
        const status =
          rawStatus !== undefined
            ? assertCliEnum<AttentionItemStatus>(rawStatus, ATTENTION_ITEM_STATUSES, 'status')
            : undefined;
        const category = optionalStringFlag(flags, 'category');
        const includeSilenced = optionalBooleanFlag(flags, 'include-silenced');
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawRecipientId !== undefined) params.set('recipientPrincipalId', rawRecipientId);
          if (status !== undefined) params.set('status', status);
          if (category !== undefined) params.set('category', category);
          if (includeSilenced !== undefined) {
            params.set('includeSilenced', String(includeSilenced));
          }
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/attention/inbox${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await getAttentionInbox(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawRecipientId !== undefined
              ? { recipientPrincipalId: principalId(rawRecipientId) }
              : {}),
            ...(status !== undefined ? { status } : {}),
            ...(category !== undefined ? { category } : {}),
            ...(includeSilenced !== undefined ? { includeSilenced } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown proactive subcommand: ${String(sub)}`);
    }

    if (cmd === 'replay') {
      const sub = argv[1];
      if (sub === 'run') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'mode',
            'from-iso',
            'event-cutoff-iso',
            'target-principal-id',
            'limit',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMode = optionalStringFlag(flags, 'mode') ?? 'OFFLINE_REPLAY';
        const mode = assertCliEnum<ReplayMode>(rawMode, REPLAY_MODES, 'mode');
        const fromIso = optionalStringFlag(flags, 'from-iso');
        const eventCutoffIso = optionalStringFlag(flags, 'event-cutoff-iso');
        const rawTargetPrincipalId = optionalStringFlag(flags, 'target-principal-id');
        if (rawTargetPrincipalId !== undefined) {
          assertUuidValue(rawTargetPrincipalId, 'target-principal-id');
        }
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/replay/run', {
            mode,
            ...(fromIso !== undefined ? { fromIso } : {}),
            ...(eventCutoffIso !== undefined ? { eventCutoffIso } : {}),
            ...(rawTargetPrincipalId !== undefined
              ? { targetPrincipalId: rawTargetPrincipalId }
              : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await runOfflineReplayDebug(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            mode,
            ...(fromIso !== undefined ? { fromIso } : {}),
            ...(eventCutoffIso !== undefined ? { eventCutoffIso } : {}),
            ...(rawTargetPrincipalId !== undefined
              ? { targetPrincipalId: principalId(rawTargetPrincipalId) }
              : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown replay subcommand: ${String(sub)}`);
    }

    if (cmd === 'dr') {
      const sub = argv[1];
      if (sub === 'backup') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'artifact-dir',
            'logical-id-prefix',
            'idempotency-key',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const artifactDir = optionalStringFlag(flags, 'artifact-dir');
        const logicalIdPrefix = optionalStringFlag(flags, 'logical-id-prefix');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/dr/backups', {
            ...(logicalIdPrefix !== undefined ? { logicalIdPrefix } : {}),
            idempotencyKey,
          });
        } else {
          const store =
            artifactDir !== undefined ? new LocalArtifactStore(artifactDir) : deps.artifactStore;
          if (store === undefined) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Missing required --artifact-dir for direct-DB dr backup',
            );
          }
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await createVerifiedBackupSnapshot(bus, store, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            ...(logicalIdPrefix !== undefined ? { logicalIdPrefix } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'drill') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'backup-snapshot-id',
            'external-anchor-epoch',
            'reconciliation-inventory-ref',
            'approval-ref',
            'no-fence-old-site',
            'artifact-dir',
            'idempotency-key',
          ]),
          new Set(['no-fence-old-site']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawBackupSnapshotId = assertUuidValue(
          requireStringFlag(flags, 'backup-snapshot-id'),
          'backup-snapshot-id',
        );
        const externalAnchorEpoch = requireNonNegativeIntFlag(flags, 'external-anchor-epoch');
        const reconciliationInventoryRef = requireStringFlag(flags, 'reconciliation-inventory-ref');
        const approvalRef = optionalStringFlag(flags, 'approval-ref');
        const noFenceOldSite = optionalBooleanFlag(flags, 'no-fence-old-site') === true;
        const fenceOldSite = !noFenceOldSite;
        const artifactDir = optionalStringFlag(flags, 'artifact-dir');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/dr/drill', {
            backupSnapshotId: rawBackupSnapshotId,
            externalAnchorEpoch,
            reconciliationInventoryRef,
            ...(approvalRef !== undefined ? { approvalRef } : {}),
            fenceOldSite,
            idempotencyKey,
          });
        } else {
          const store =
            artifactDir !== undefined ? new LocalArtifactStore(artifactDir) : deps.artifactStore;
          if (store === undefined) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Missing required --artifact-dir for direct-DB dr drill',
            );
          }
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const drillEpochAnchor =
            resolvedRecoveryAuthority instanceof FileExternalEpochAnchor
              ? resolvedRecoveryAuthority
              : envAnchorDir !== undefined && envAnchorDir.length > 0
                ? new FileExternalEpochAnchor(resolveDefaultDrAnchorDir())
                : new FileExternalEpochAnchor(join(store.rootDir, '.opc-dr-anchors'));
          const execResult = await executeDisasterRecoveryDrill(
            bus,
            store,
            {
              companyId: auth.companyId,
              actorPrincipalId: auth.principalId,
              idempotencyKey,
              backupSnapshotId: backupSnapshotId(rawBackupSnapshotId),
              externalAnchorEpoch,
              reconciliationInventoryRef,
              ...(approvalRef !== undefined ? { approvalRef } : {}),
              fenceOldSite,
            },
            {
              epochAnchor: drillEpochAnchor,
              createRestoreTarget: async ({ drillId }) =>
                await createEphemeralPgRestoreTarget({
                  sourcePool: deps.pool,
                  migrationsDir: DEFAULT_DR_MIGRATIONS_DIR,
                  label: `clidr_${drillId.slice(0, 6)}`,
                }),
              migrationsDir: DEFAULT_DR_MIGRATIONS_DIR,
            },
          );
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'restore') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'backup-artifact-dir',
            'manifest-ref',
            'manifest-sha256',
            'company-id',
            'actor-principal-id',
            'external-anchor-epoch',
            'reconciliation-inventory-ref',
            'reconciliation-bundle-file',
            'reconciliation-bundle-sha256',
            'prior-owner-fenced-ref',
            'anchor-dir',
            'target-db-url',
            'target-artifact-dir',
            'target-id',
            'approval-ref',
            'migrations-dir',
          ]),
        );
        const backupArtifactDir = requireStringFlag(flags, 'backup-artifact-dir');
        const manifestStorageRef = requireStringFlag(flags, 'manifest-ref');
        const expectedManifestSha256 = requireStringFlag(flags, 'manifest-sha256');
        const rawCompanyId = requireStringFlag(flags, 'company-id');
        assertUuidValue(rawCompanyId, 'company-id');
        const rawActorId = requireStringFlag(flags, 'actor-principal-id');
        assertUuidValue(rawActorId, 'actor-principal-id');
        const externalAnchorEpoch = requireNonNegativeIntFlag(flags, 'external-anchor-epoch');
        const reconciliationInventoryRef = requireStringFlag(flags, 'reconciliation-inventory-ref');
        const reconciliationBundleFile = optionalStringFlag(flags, 'reconciliation-bundle-file');
        const reconciliationBundleSha256 = optionalStringFlag(flags, 'reconciliation-bundle-sha256');
        const priorOwnerFencedRef = optionalStringFlag(flags, 'prior-owner-fenced-ref');
        const configuredAnchorDir =
          resolvedRecoveryAuthority instanceof FileExternalEpochAnchor
            ? resolvedRecoveryAuthority.anchorDir
            : envAnchorDir !== undefined && envAnchorDir.length > 0
              ? resolveDefaultDrAnchorDir()
              : undefined;
        const explicitAnchorDir = optionalStringFlag(flags, 'anchor-dir');
        const normalizeDirForCmp = (p: string): string => {
          const r = resolve(p);
          return process.platform === 'win32' ? r.toLowerCase() : r;
        };
        if (
          configuredAnchorDir !== undefined &&
          explicitAnchorDir !== undefined &&
          normalizeDirForCmp(explicitAnchorDir) !== normalizeDirForCmp(configuredAnchorDir)
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `--anchor-dir (${resolve(explicitAnchorDir)}) does not match configured external recovery authority (${configuredAnchorDir})`,
            {
              suppliedAnchorDir: resolve(explicitAnchorDir),
              configuredAnchorDir,
            },
          );
        }
        const anchorDir = explicitAnchorDir ?? configuredAnchorDir;
        if (anchorDir === undefined) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Missing required --anchor-dir (or OPC_DR_ANCHOR_DIR) for dr restore',
          );
        }
        const restoreEpochAnchor =
          resolvedRecoveryAuthority instanceof FileExternalEpochAnchor &&
          normalizeDirForCmp(anchorDir) === normalizeDirForCmp(resolvedRecoveryAuthority.anchorDir)
            ? resolvedRecoveryAuthority
            : new FileExternalEpochAnchor(anchorDir);
        const targetDbUrl = requireStringFlag(flags, 'target-db-url');
        const targetArtifactDir = requireStringFlag(flags, 'target-artifact-dir');
        const targetId = optionalStringFlag(flags, 'target-id') ?? `target_${randomUUID().slice(0, 8)}`;
        const approvalRef = optionalStringFlag(flags, 'approval-ref');
        const migrationsDir = optionalStringFlag(flags, 'migrations-dir') ?? DEFAULT_DR_MIGRATIONS_DIR;

        let parsedReconciliationBundle: PostBackupReconciliationBundle | undefined;
        let expectedBundleSha: string | undefined;
        if (reconciliationBundleFile !== undefined || reconciliationBundleSha256 !== undefined) {
          if (reconciliationBundleFile === undefined || reconciliationBundleSha256 === undefined) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Both --reconciliation-bundle-file and --reconciliation-bundle-sha256 must be provided together',
            );
          }
          const rawBundleText = await readFile(reconciliationBundleFile, 'utf8');
          let rawParsed: unknown;
          try {
            rawParsed = JSON.parse(rawBundleText);
          } catch {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Reconciliation bundle file is not valid JSON',
              { reconciliationBundleFile },
            );
          }
          if (typeof rawParsed !== 'object' || rawParsed === null || Array.isArray(rawParsed)) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Reconciliation bundle JSON must be an object',
              { reconciliationBundleFile },
            );
          }
          parsedReconciliationBundle = rawParsed as PostBackupReconciliationBundle;
          expectedBundleSha = reconciliationBundleSha256;
        }

        const targetPool = createPgPool(targetDbUrl);
        try {
          const data = await restoreFromBackupBundle({
            backupArtifactStore: new LocalArtifactStore(backupArtifactDir),
            manifestStorageRef,
            expectedManifestSha256,
            companyId: companyId(rawCompanyId),
            actorPrincipalId: principalId(rawActorId),
            externalAnchorEpoch,
            reconciliationInventoryRef,
            ...(parsedReconciliationBundle !== undefined
              ? {
                  reconciliationBundle: parsedReconciliationBundle,
                  expectedReconciliationBundleSha256: expectedBundleSha,
                }
              : {}),
            ...(priorOwnerFencedRef !== undefined
              ? { priorActiveOwnerFencedConfirmationRef: priorOwnerFencedRef }
              : {}),
            ...(approvalRef !== undefined ? { approvalRef } : {}),
            epochAnchor: restoreEpochAnchor,
            restoreTarget: {
              pool: targetPool,
              artifactStore: new LocalArtifactStore(targetArtifactDir),
              targetId,
              migrationsDir,
            },
            migrationsDir,
          });
          return {
            exitCode: 0,
            stdout: serializeCliJson(data),
            stderr: '',
            data,
          };
        } finally {
          await targetPool.end().catch(() => undefined);
        }
      }

      if (sub === 'drills') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'backup-snapshot-id', 'verdict', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawBackupId = optionalStringFlag(flags, 'backup-snapshot-id');
        if (rawBackupId !== undefined) assertUuidValue(rawBackupId, 'backup-snapshot-id');
        const rawVerdict = optionalStringFlag(flags, 'verdict');
        const verdict =
          rawVerdict !== undefined
            ? assertCliEnum<'REARM_CANDIDATE' | 'KEEP_STOPPED'>(
                rawVerdict,
                ['REARM_CANDIDATE', 'KEEP_STOPPED'],
                'verdict',
              )
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawBackupId !== undefined) params.set('backupSnapshotId', rawBackupId);
          if (verdict !== undefined) params.set('verdict', verdict);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/dr/drills${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listRecoveryDrills(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawBackupId !== undefined
              ? { backupSnapshotId: backupSnapshotId(rawBackupId) }
              : {}),
            ...(verdict !== undefined ? { verdict } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { drills: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'gc') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'artifact-dir', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const artifactDir = optionalStringFlag(flags, 'artifact-dir');
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/dr/gc-plan', {
            ...(limit !== undefined ? { limit } : {}),
          });
        } else {
          const store =
            artifactDir !== undefined ? new LocalArtifactStore(artifactDir) : deps.artifactStore;
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await evaluateArtifactGcPlan(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(store !== undefined ? { artifactStore: store } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown dr subcommand: ${String(sub)}`);
    }

    if (cmd === 'action') {
      return await handleActionCli(argv, deps, bus);
    }

    if (cmd === 'maturity') {
      return await handleMaturityCli(argv, deps, bus);
    }

    if (cmd === 'debt') {
      return await handleDebtCli(argv, deps, bus);
    }

    if (cmd === 'continuity') {
      return await handleContinuityCli(argv, deps, bus);
    }

    if (cmd === 'optimize') {
      return await handleOptimizeCli(argv, deps, bus);
    }

    if (cmd === 'compute') {
      return await handleComputeCli(argv, deps, bus);
    }

    if (cmd === 'distill') {
      return await handleDistillCli(argv, deps, bus);
    }

    if (cmd === 'self-rd') {
      return await handleSelfRdCli(argv, deps, bus);
    }

    throw new OpcError('VALIDATION_ERROR', `Unknown command: ${String(cmd)}`);
  } catch (error: unknown) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: formatCliError(error),
    };
  }
}
