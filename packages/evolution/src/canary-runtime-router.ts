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
  readonly artifactRef: string | null;
  readonly artifactSha256: string | null;
  readonly workerEpoch: number | null;
  readonly trafficBps: number;
  readonly bucketBps: number;
  readonly migrationHalted: boolean;
  readonly scopeHalted: boolean;
}

interface RawCanaryRouteSnapshotRow {
  readonly rollout_id: string | null;
  readonly proposal_id: string | null;
  readonly rollout_status: string | null;
  readonly current_traffic_bps: string | number | null;
  readonly fenced_worker_epoch: string | number | bigint | null;
  readonly proposal_baseline_hash: string | null;
  readonly proposal_candidate_hash: string | null;
  readonly candidate_artifact_ref: string | null;
  readonly candidate_artifact_sha256: string | null;
  readonly current_baseline_hash: string | null;
  readonly previous_baseline_hash: string | null;
  readonly active_proposal_id: string | null;
  readonly active_artifact_ref: string | null;
  readonly active_artifact_sha256: string | null;
  readonly scope_halted: boolean | null;
  readonly active_proposal_quarantined: boolean | null;
  readonly eligible_history_hash: string | null;
  readonly eligible_history_artifact_ref: string | null;
  readonly eligible_history_artifact_sha256: string | null;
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
 * statuses, `scope_halted` fail-closed state (`B4 F-010`), and attested artifact identity (`B4 F-007`).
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
         scp.candidate_hash AS proposal_candidate_hash,
         ba.candidate_artifact_ref,
         ba.candidate_artifact_sha256
       FROM opc.canary_rollout_state crs
       JOIN opc.system_change_proposal scp
         ON scp.company_id = crs.company_id
        AND scp.id = crs.proposal_id
       LEFT JOIN LATERAL (
         SELECT ba_cand.candidate_artifact_ref, ba_cand.candidate_artifact_sha256
         FROM opc.build_attestation ba_cand
         WHERE ba_cand.company_id = crs.company_id
           AND ba_cand.proposal_id = crs.proposal_id
           AND ba_cand.candidate_hash = scp.candidate_hash
           AND ba_cand.verdict = 'PASS'
         ORDER BY ba_cand.recorded_at DESC, ba_cand.id DESC
         LIMIT 1
       ) ba ON true
       WHERE crs.company_id = $1
         AND scp.scope_ref = $2
       ORDER BY crs.created_at DESC, crs.id DESC
       LIMIT 1
     ),
     scope_baseline AS (
       SELECT
         sb.current_baseline_hash,
         sb.previous_baseline_hash,
         sb.active_proposal_id,
         sb.active_artifact_ref,
         sb.active_artifact_sha256,
         sb.scope_halted,
         (
           sb.active_proposal_id IS NOT NULL
           AND (
             p_active.status = 'QUARANTINED'
             OR EXISTS (
               SELECT 1
               FROM opc.canary_rollout_state crs_active
               WHERE crs_active.company_id = sb.company_id
                 AND crs_active.proposal_id = sb.active_proposal_id
                 AND crs_active.status = 'QUARANTINED'
             )
           )
         ) AS active_proposal_quarantined
       FROM opc.system_scope_baseline sb
       LEFT JOIN opc.system_change_proposal p_active
         ON p_active.company_id = sb.company_id
        AND p_active.id = sb.active_proposal_id
       WHERE sb.company_id = $1
         AND sb.scope_ref = $2
     )
     SELECT
       lr.rollout_id,
       lr.proposal_id,
       lr.rollout_status,
       lr.current_traffic_bps,
       lr.fenced_worker_epoch,
       lr.proposal_baseline_hash,
       lr.proposal_candidate_hash,
       lr.candidate_artifact_ref,
       lr.candidate_artifact_sha256,
       sb.current_baseline_hash,
       sb.previous_baseline_hash,
       sb.active_proposal_id,
       sb.active_artifact_ref,
       sb.active_artifact_sha256,
       sb.scope_halted,
       sb.active_proposal_quarantined,
       eh.baseline_hash AS eligible_history_hash,
       eh.artifact_ref AS eligible_history_artifact_ref,
       eh.artifact_sha256 AS eligible_history_artifact_sha256
     FROM scope_baseline sb
     FULL OUTER JOIN latest_rollout lr ON true
     LEFT JOIN LATERAL (
       SELECT h.baseline_hash, h.artifact_ref, h.artifact_sha256
       FROM opc.system_scope_baseline_history h
       LEFT JOIN opc.system_change_proposal hp
         ON hp.company_id = h.company_id
        AND hp.id = h.proposal_id
       WHERE h.company_id = $1
         AND h.scope_ref = $2
         AND (lr.proposal_id IS NULL OR h.proposal_id IS DISTINCT FROM lr.proposal_id)
         AND (lr.proposal_candidate_hash IS NULL OR h.baseline_hash <> lr.proposal_candidate_hash)
         AND (hp.status IS NULL OR hp.status <> 'QUARANTINED')
         AND NOT EXISTS (
           SELECT 1
           FROM opc.canary_rollout_state crs_h
           WHERE crs_h.company_id = h.company_id
             AND crs_h.proposal_id = h.proposal_id
             AND crs_h.status = 'QUARANTINED'
         )
         AND NOT EXISTS (
           SELECT 1
           FROM opc.system_change_proposal qp
           LEFT JOIN opc.canary_rollout_state qcrs
             ON qcrs.company_id = qp.company_id
            AND qcrs.proposal_id = qp.id
           WHERE qp.company_id = h.company_id
             AND qp.scope_ref = h.scope_ref
             AND qp.candidate_hash = h.baseline_hash
             AND (qp.status = 'QUARANTINED' OR qcrs.status = 'QUARANTINED')
         )
       ORDER BY h.sequence_no DESC
       LIMIT 1
     ) eh ON true
     LIMIT 1`,
    [validCompanyId, normalizedScopeRef],
  );

  const row = res.rows[0];
  const currentBaselineHash = row?.current_baseline_hash ?? null;
  const activeArtifactRef = row?.active_artifact_ref ?? null;
  const activeArtifactSha256 = row?.active_artifact_sha256 ?? null;
  const scopeHalted =
    row?.scope_halted === true || row?.active_proposal_quarantined === true;

  if (scopeHalted) {
    const rolloutIdVal =
      row?.rollout_id !== null && row?.rollout_id !== undefined
        ? canaryRolloutId(row.rollout_id)
        : null;
    const proposalIdVal =
      row?.proposal_id !== null && row?.proposal_id !== undefined
        ? systemChangeProposalId(row.proposal_id)
        : null;
    const rolloutStatus =
      row?.rollout_status !== null && row?.rollout_status !== undefined
        ? parseCanaryRolloutStatus(row.rollout_status)
        : null;
    return {
      companyId: validCompanyId,
      scopeRef: normalizedScopeRef,
      routingKey: normalizedRoutingKey,
      selectedTarget: 'BASELINE',
      rolloutId: rolloutIdVal,
      rolloutStatus,
      proposalId: proposalIdVal,
      targetHash: null,
      artifactRef: null,
      artifactSha256: null,
      workerEpoch: null,
      trafficBps: 0,
      bucketBps,
      migrationHalted: true,
      scopeHalted: true,
    };
  }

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
      artifactRef: activeArtifactRef,
      artifactSha256: activeArtifactSha256,
      workerEpoch: null,
      trafficBps: 0,
      bucketBps,
      migrationHalted: false,
      scopeHalted: false,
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
      artifactRef: row.candidate_artifact_ref ?? null,
      artifactSha256: row.candidate_artifact_sha256 ?? null,
      workerEpoch,
      trafficBps: currentTrafficBps,
      bucketBps,
      migrationHalted: false,
      scopeHalted: false,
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
      artifactRef:
        selectedTarget === 'CANDIDATE' ? (row.candidate_artifact_ref ?? null) : activeArtifactRef,
      artifactSha256:
        selectedTarget === 'CANDIDATE'
          ? (row.candidate_artifact_sha256 ?? null)
          : activeArtifactSha256,
      workerEpoch: selectedTarget === 'CANDIDATE' ? workerEpoch : null,
      trafficBps: currentTrafficBps,
      bucketBps,
      migrationHalted: false,
      scopeHalted: false,
    };
  }

  const activeBaselineMatchesHaltedRollout =
    row.active_proposal_id !== null &&
    row.active_proposal_id.toLowerCase() === row.proposal_id!.toLowerCase();

  const resolveAuthoritativeFallbackBinding = (): {
    readonly targetHash: string | null;
    readonly artifactRef: string | null;
    readonly artifactSha256: string | null;
    readonly unavailable: boolean;
  } => {
    // Prefer the locked live baseline binding ONLY when it is NOT the rolled-back/halted proposal itself.
    if (
      currentBaselineHash !== null &&
      !activeBaselineMatchesHaltedRollout &&
      row.active_proposal_quarantined !== true
    ) {
      return {
        targetHash: currentBaselineHash,
        artifactRef: activeArtifactRef,
        artifactSha256: activeArtifactSha256,
        unavailable: false,
      };
    }
    // Otherwise resolve the newest eligible predecessor hash + artifact atomically as ONE binding from history.
    if (row.eligible_history_hash !== null) {
      return {
        targetHash: row.eligible_history_hash,
        artifactRef: row.eligible_history_artifact_ref ?? null,
        artifactSha256: row.eligible_history_artifact_sha256 ?? null,
        unavailable: false,
      };
    }
    return {
      targetHash: null,
      artifactRef: null,
      artifactSha256: null,
      unavailable: true,
    };
  };

  if (rolloutStatus === 'HALTED_MIGRATION') {
    const binding = resolveAuthoritativeFallbackBinding();
    return {
      companyId: validCompanyId,
      scopeRef: normalizedScopeRef,
      routingKey: normalizedRoutingKey,
      selectedTarget: 'BASELINE',
      rolloutId: rolloutIdVal,
      rolloutStatus,
      proposalId: proposalIdVal,
      targetHash: binding.targetHash,
      artifactRef: binding.artifactRef,
      artifactSha256: binding.artifactSha256,
      workerEpoch: null,
      trafficBps: 0,
      bucketBps,
      migrationHalted: true,
      scopeHalted: binding.unavailable,
    };
  }

  // AUTO_ROLLED_BACK | QUARANTINED
  const rollbackBinding = resolveAuthoritativeFallbackBinding();
  return {
    companyId: validCompanyId,
    scopeRef: normalizedScopeRef,
    routingKey: normalizedRoutingKey,
    selectedTarget: 'BASELINE',
    rolloutId: rolloutIdVal,
    rolloutStatus,
    proposalId: proposalIdVal,
    targetHash: rollbackBinding.targetHash,
    artifactRef: rollbackBinding.artifactRef,
    artifactSha256: rollbackBinding.artifactSha256,
    workerEpoch: null,
    trafficBps: 0,
    bucketBps,
    migrationHalted: rollbackBinding.unavailable,
    scopeHalted: rollbackBinding.unavailable,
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
    readonly proposal_status: string | null;
    readonly scope_halted: boolean | null;
  }>(
    `SELECT crs.status,
            crs.fenced_worker_epoch,
            scp.status AS proposal_status,
            sb.scope_halted
     FROM opc.canary_rollout_state crs
     LEFT JOIN opc.system_change_proposal scp
       ON scp.company_id = crs.company_id
      AND scp.id = crs.proposal_id
     LEFT JOIN opc.system_scope_baseline sb
       ON sb.company_id = crs.company_id
      AND sb.scope_ref = scp.scope_ref
     WHERE crs.company_id = $1 AND crs.id = $2
     FOR SHARE OF crs`,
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

  if (
    row.scope_halted === true ||
    row.proposal_status === 'QUARANTINED' ||
    row.proposal_status === 'ROLLED_BACK' ||
    row.proposal_status === 'REJECTED'
  ) {
    throw new OpcError(
      'FENCING_EPOCH_STALE',
      `Canary rollout '${validRolloutId}' scope or proposal is fenced (scopeHalted=${String(row.scope_halted)}, proposalStatus=${String(row.proposal_status)})`,
      {
        rolloutId: validRolloutId,
        scopeHalted: row.scope_halted === true,
        proposalStatus: row.proposal_status,
        workerEpoch,
      },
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
