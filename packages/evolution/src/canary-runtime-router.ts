import { createHash } from 'node:crypto';
import { CANARY_ROLLOUT_STATUSES, type CanaryRolloutStatus } from '@opc/domain';
import { assertNonEmptyText, parseBigIntColumn, parseSafeIntColumn } from '@opc/kernel';
import {
  OpcError,
  canaryRolloutId,
  companyId,
  systemChangeProposalId,
  type CanaryRolloutId,
  type CompanyId,
  type SystemChangeProposalId,
} from '@opc/shared';
import type { Pool, PoolClient } from 'pg';
import { canonicalizeRelativeScopeRef } from './self-diagnosis.js';

const CANARY_BUCKET_MODULUS = 10_000n;
const CANARY_ROLLOUT_STATUS_SET: ReadonlySet<string> = new Set(CANARY_ROLLOUT_STATUSES);
const ACTIVE_CANARY_EXECUTION_STATUSES: ReadonlySet<string> = new Set([
  'CANARY_ACTIVE',
  'EXPANDING',
  'PROMOTED',
]);

export interface CanaryRuntimeTargetResolution {
  readonly companyId: CompanyId;
  readonly scopeRef: string;
  readonly routingKey: string;
  readonly selectedTarget: 'CANDIDATE' | 'BASELINE';
  readonly rolloutId: CanaryRolloutId | null;
  readonly rolloutStatus: CanaryRolloutStatus | null;
  readonly proposalId: SystemChangeProposalId | null;
  readonly targetHash: string | null;
  readonly workerEpoch: number | null;
  readonly trafficBps: number;
  readonly bucketBps: number;
  readonly migrationHalted: boolean;
}

interface RawCanaryRouteSnapshotRow {
  readonly rollout_id: string | null;
  readonly proposal_id: string | null;
  readonly rollout_status: string | null;
  readonly current_traffic_bps: string | number | null;
  readonly fenced_worker_epoch: string | number | bigint | null;
  readonly proposal_baseline_hash: string | null;
  readonly proposal_candidate_hash: string | null;
  readonly current_baseline_hash: string | null;
  readonly previous_baseline_hash: string | null;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function computeDeterministicCanaryBucket(
  validCompanyId: CompanyId,
  normalizedScopeRef: string,
  normalizedRoutingKey: string,
): number {
  const digestHex = sha256Hex(`${validCompanyId}:${normalizedScopeRef}:${normalizedRoutingKey}`);
  return Number(BigInt(`0x${digestHex.slice(0, 8)}`) % CANARY_BUCKET_MODULUS);
}

function parseCanaryRolloutStatus(raw: string): CanaryRolloutStatus {
  if (!CANARY_ROLLOUT_STATUS_SET.has(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid canary_rollout_state.status: ${raw}`, {
      field: 'canary_rollout_state.status',
      value: raw,
    });
  }
  return raw as CanaryRolloutStatus;
}

/**
 * Resolves live production execution target (`CANDIDATE` vs `BASELINE`) for a tenant
 * self-R&D `scopeRef` and deterministic `routingKey`, honoring all 6 canary rollout
 * statuses including `HALTED_MIGRATION` fail-closed baseline pinning (`B4 F-007`).
 */
export async function resolveCanaryRuntimeTarget(
  pool: Pool | PoolClient,
  companyIdValue: CompanyId,
  scopeRef: string,
  routingKey: string,
): Promise<CanaryRuntimeTargetResolution> {
  const validCompanyId = companyId(companyIdValue);
  const normalizedScopeRef = canonicalizeRelativeScopeRef(assertNonEmptyText(scopeRef, 'scopeRef'));
  const normalizedRoutingKey = assertNonEmptyText(routingKey, 'routingKey');
  const bucketBps = computeDeterministicCanaryBucket(
    validCompanyId,
    normalizedScopeRef,
    normalizedRoutingKey,
  );

  const res = await pool.query<RawCanaryRouteSnapshotRow>(
    `WITH latest_rollout AS (
       SELECT
         crs.id AS rollout_id,
         crs.proposal_id,
         crs.status AS rollout_status,
         crs.current_traffic_bps,
         crs.fenced_worker_epoch,
         scp.baseline_hash AS proposal_baseline_hash,
         scp.candidate_hash AS proposal_candidate_hash
       FROM opc.canary_rollout_state crs
       JOIN opc.system_change_proposal scp
         ON scp.company_id = crs.company_id
        AND scp.id = crs.proposal_id
       WHERE crs.company_id = $1
         AND scp.scope_ref = $2
       ORDER BY crs.created_at DESC, crs.id DESC
       LIMIT 1
     ),
     scope_baseline AS (
       SELECT
         current_baseline_hash,
         previous_baseline_hash
       FROM opc.system_scope_baseline
       WHERE company_id = $1
         AND scope_ref = $2
     )
     SELECT
       lr.rollout_id,
       lr.proposal_id,
       lr.rollout_status,
       lr.current_traffic_bps,
       lr.fenced_worker_epoch,
       lr.proposal_baseline_hash,
       lr.proposal_candidate_hash,
       sb.current_baseline_hash,
       sb.previous_baseline_hash
     FROM scope_baseline sb
     FULL OUTER JOIN latest_rollout lr ON true
     LIMIT 1`,
    [validCompanyId, normalizedScopeRef],
  );

  const row = res.rows[0];
  const currentBaselineHash = row?.current_baseline_hash ?? null;
  const previousBaselineHash = row?.previous_baseline_hash ?? null;

  if (row === undefined || row.rollout_id === null || row.rollout_status === null) {
    return {
      companyId: validCompanyId,
      scopeRef: normalizedScopeRef,
      routingKey: normalizedRoutingKey,
      selectedTarget: 'BASELINE',
      rolloutId: null,
      rolloutStatus: null,
      proposalId: null,
      targetHash: currentBaselineHash,
      workerEpoch: null,
      trafficBps: 0,
      bucketBps,
      migrationHalted: false,
    };
  }

  const rolloutIdVal = canaryRolloutId(row.rollout_id);
  const proposalIdVal = systemChangeProposalId(row.proposal_id!);
  const rolloutStatus = parseCanaryRolloutStatus(row.rollout_status);
  const currentTrafficBps = parseSafeIntColumn(
    row.current_traffic_bps!,
    'canary_rollout_state.current_traffic_bps',
  );
  const workerEpoch = parseSafeIntColumn(
    row.fenced_worker_epoch!,
    'canary_rollout_state.fenced_worker_epoch',
  );

  if (rolloutStatus === 'PROMOTED') {
    return {
      companyId: validCompanyId,
      scopeRef: normalizedScopeRef,
      routingKey: normalizedRoutingKey,
      selectedTarget: 'CANDIDATE',
      rolloutId: rolloutIdVal,
      rolloutStatus,
      proposalId: proposalIdVal,
      targetHash: row.proposal_candidate_hash ?? currentBaselineHash,
      workerEpoch,
      trafficBps: currentTrafficBps,
      bucketBps,
      migrationHalted: false,
    };
  }

  if (rolloutStatus === 'CANARY_ACTIVE' || rolloutStatus === 'EXPANDING') {
    const selectedTarget: 'CANDIDATE' | 'BASELINE' =
      bucketBps < currentTrafficBps ? 'CANDIDATE' : 'BASELINE';
    const targetHash =
      selectedTarget === 'CANDIDATE'
        ? row.proposal_candidate_hash
        : (currentBaselineHash ?? row.proposal_baseline_hash);
    return {
      companyId: validCompanyId,
      scopeRef: normalizedScopeRef,
      routingKey: normalizedRoutingKey,
      selectedTarget,
      rolloutId: rolloutIdVal,
      rolloutStatus,
      proposalId: proposalIdVal,
      targetHash,
      workerEpoch: selectedTarget === 'CANDIDATE' ? workerEpoch : null,
      trafficBps: currentTrafficBps,
      bucketBps,
      migrationHalted: false,
    };
  }

  if (rolloutStatus === 'HALTED_MIGRATION') {
    return {
      companyId: validCompanyId,
      scopeRef: normalizedScopeRef,
      routingKey: normalizedRoutingKey,
      selectedTarget: 'BASELINE',
      rolloutId: rolloutIdVal,
      rolloutStatus,
      proposalId: proposalIdVal,
      targetHash: previousBaselineHash ?? row.proposal_baseline_hash ?? currentBaselineHash,
      workerEpoch: null,
      trafficBps: 0,
      bucketBps,
      migrationHalted: true,
    };
  }

  // AUTO_ROLLED_BACK | QUARANTINED
  return {
    companyId: validCompanyId,
    scopeRef: normalizedScopeRef,
    routingKey: normalizedRoutingKey,
    selectedTarget: 'BASELINE',
    rolloutId: rolloutIdVal,
    rolloutStatus,
    proposalId: proposalIdVal,
    targetHash: currentBaselineHash ?? row.proposal_baseline_hash ?? previousBaselineHash ?? null,
    workerEpoch: null,
    trafficBps: 0,
    bucketBps,
    migrationHalted: false,
  };
}

/**
 * Effect-boundary fencing check (`B4 F-007`): executed inside a PostgreSQL transaction before
 * committing candidate outputs/side effects. Rejects stale or rolled-back/halted candidate
 * workers with `OpcError('FENCING_EPOCH_STALE')`.
 */
export async function assertCanaryWorkerEpochActiveInTx(
  client: PoolClient,
  companyIdValue: CompanyId,
  rolloutIdValue: string,
  workerEpoch: number,
): Promise<void> {
  const validCompanyId = companyId(companyIdValue);
  const validRolloutId = canaryRolloutId(rolloutIdValue);
  if (typeof workerEpoch !== 'number' || !Number.isSafeInteger(workerEpoch)) {
    throw new OpcError('VALIDATION_ERROR', 'workerEpoch must be a safe integer', {
      field: 'workerEpoch',
      workerEpoch,
    });
  }
  if (workerEpoch < 1) {
    throw new OpcError(
      'FENCING_EPOCH_STALE',
      `Canary worker epoch (${workerEpoch}) is below minimum active epoch 1`,
      { rolloutId: validRolloutId, workerEpoch },
    );
  }

  const res = await client.query<{
    readonly status: string;
    readonly fenced_worker_epoch: string | number | bigint;
  }>(
    `SELECT status, fenced_worker_epoch
     FROM opc.canary_rollout_state
     WHERE company_id = $1 AND id = $2
     FOR SHARE`,
    [validCompanyId, validRolloutId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError(
      'FENCING_EPOCH_STALE',
      `Canary rollout '${validRolloutId}' not found for company '${validCompanyId}'`,
      { rolloutId: validRolloutId, workerEpoch },
    );
  }

  if (!ACTIVE_CANARY_EXECUTION_STATUSES.has(row.status)) {
    throw new OpcError(
      'FENCING_EPOCH_STALE',
      `Canary rollout '${validRolloutId}' is fenced in status '${row.status}'`,
      { rolloutId: validRolloutId, status: row.status, workerEpoch },
    );
  }

  const currentFencedEpoch = parseBigIntColumn(
    row.fenced_worker_epoch,
    'canary_rollout_state.fenced_worker_epoch',
  );
  if (BigInt(workerEpoch) < currentFencedEpoch) {
    throw new OpcError(
      'FENCING_EPOCH_STALE',
      `Canary worker epoch (${workerEpoch}) is stale against fenced_worker_epoch (${currentFencedEpoch.toString()})`,
      {
        rolloutId: validRolloutId,
        workerEpoch,
        fencedWorkerEpoch: currentFencedEpoch.toString(),
      },
    );
  }
}

/**
 * Production runtime router & worker epoch guard for M7 canary rollouts (`B4 F-007`).
 */
export class CanaryRuntimeRouter {
  readonly #pool: Pool | PoolClient;

  constructor(pool: Pool | PoolClient) {
    this.#pool = pool;
  }

  async resolveTarget(
    companyIdValue: CompanyId,
    scopeRef: string,
    routingKey: string,
  ): Promise<CanaryRuntimeTargetResolution> {
    return await resolveCanaryRuntimeTarget(this.#pool, companyIdValue, scopeRef, routingKey);
  }

  async resolveCanaryRuntimeTarget(
    companyIdValue: CompanyId,
    scopeRef: string,
    routingKey: string,
  ): Promise<CanaryRuntimeTargetResolution> {
    return await resolveCanaryRuntimeTarget(this.#pool, companyIdValue, scopeRef, routingKey);
  }

  async assertWorkerEpochActiveInTx(
    client: PoolClient,
    companyIdValue: CompanyId,
    rolloutIdValue: string,
    workerEpoch: number,
  ): Promise<void> {
    await assertCanaryWorkerEpochActiveInTx(client, companyIdValue, rolloutIdValue, workerEpoch);
  }

  async assertCanaryWorkerEpochActiveInTx(
    client: PoolClient,
    companyIdValue: CompanyId,
    rolloutIdValue: string,
    workerEpoch: number,
  ): Promise<void> {
    await assertCanaryWorkerEpochActiveInTx(client, companyIdValue, rolloutIdValue, workerEpoch);
  }
}
