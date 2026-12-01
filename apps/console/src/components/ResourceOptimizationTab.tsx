import { useState, type FormEvent } from 'react';
import {
  formatMicroUsdString,
  type CalibrationActionDto,
  type CalibrationSnapshotDto,
  type CognitiveStrategyDto,
  type CognitiveStrategyStatusDto,
  type ComputeLeaseDto,
  type ComputeLeaseStateDto,
  type ComputeNodeDto,
  type ComputeNodeStatusDto,
  type ComputePoolDto,
  type ComputePoolStatusDto,
  type DistillationCheckpointDto,
  type DistillationCheckpointStatusDto,
  type DistillationJobDto,
  type DistillationJobStatusDto,
  type RevokeTrainingSourceResultDto,
  type RoutingWeightPolicyDto,
  type SpeculativeExecutionRunDto,
  type TrainingDatasetDto,
  type TrainingDatasetStatusDto,
  type WeightPolicyOperationDto,
} from '../api';
import { formatBpsPercent, parsePositiveSafeIntInput } from '../form-utils';

export interface ResourceOptimizationTabProps {
  readonly weightPolicies: readonly RoutingWeightPolicyDto[];
  readonly calibrationSnapshots: readonly CalibrationSnapshotDto[];
  readonly cognitiveStrategies: readonly CognitiveStrategyDto[];
  readonly speculativeRuns: readonly SpeculativeExecutionRunDto[];
  readonly computePools: readonly ComputePoolDto[];
  readonly computeNodes: readonly ComputeNodeDto[];
  readonly computeLeases: readonly ComputeLeaseDto[];
  readonly trainingDatasets: readonly TrainingDatasetDto[];
  readonly distillationJobs: readonly DistillationJobDto[];
  readonly distillationCheckpoints: readonly DistillationCheckpointDto[];
  readonly lastDistillRevocation: RevokeTrainingSourceResultDto | null;
  readonly busyAction: boolean;
  readonly onValidationError: (message: string) => void;
  readonly onFreezeOrRollbackPolicy: (
    policyId: string,
    input: {
      readonly expectedVersion: number;
      readonly operation: WeightPolicyOperationDto;
      readonly reason: string;
    },
  ) => Promise<boolean>;
  readonly onMarkLeaseUnknown: (leaseId: string, reason: string) => Promise<boolean>;
  readonly onReleaseLease: (
    leaseId: string,
    input: {
      readonly releaseEvidenceRef: string;
      readonly durationMsOverride?: number;
    },
  ) => Promise<boolean>;
  readonly onRevokeTrainingSource: (input: {
    readonly revokedSourceRef: string;
    readonly reason: string;
    readonly maxLineageNodes?: number;
  }) => Promise<boolean>;
}

function calibrationActionPill(action: CalibrationActionDto): string {
  switch (action) {
    case 'ADJUST':
      return 'pill-emerald';
    case 'HOLD':
      return 'pill-sky';
    case 'FREEZE_ROLLBACK':
      return 'pill-crimson';
  }
}

function strategyStatusPill(status: CognitiveStrategyStatusDto): string {
  switch (status) {
    case 'ACTIVE':
      return 'pill-emerald';
    case 'CANDIDATE':
      return 'pill-sky';
    case 'DRAFT':
      return 'pill-muted';
    case 'FROZEN':
      return 'pill-amber';
    case 'RETIRED':
      return 'pill-crimson';
  }
}

function poolStatusPill(status: ComputePoolStatusDto): string {
  switch (status) {
    case 'ONLINE':
      return 'pill-emerald';
    case 'DRAINING':
    case 'DEGRADED':
      return 'pill-amber';
    case 'ISOLATED':
    case 'OFFLINE':
      return 'pill-crimson';
  }
}

function nodeStatusPill(status: ComputeNodeStatusDto): string {
  switch (status) {
    case 'ACTIVE':
      return 'pill-emerald';
    case 'DRAINING':
      return 'pill-amber';
    case 'FENCED':
    case 'OFFLINE':
      return 'pill-crimson';
  }
}

function leaseStatePill(state: ComputeLeaseStateDto): string {
  switch (state) {
    case 'ACTIVE':
      return 'pill-emerald';
    case 'RELEASED':
      return 'pill-muted';
    case 'UNKNOWN_DISCONNECTED':
      return 'pill-violet';
    case 'FENCED':
      return 'pill-crimson';
  }
}

function datasetStatusPill(status: TrainingDatasetStatusDto): string {
  switch (status) {
    case 'VERIFIED':
      return 'pill-emerald';
    case 'DRAFT':
      return 'pill-sky';
    case 'EXPIRED':
      return 'pill-amber';
    case 'TAINTED_REVOKED':
      return 'pill-crimson';
  }
}

function jobStatusPill(status: DistillationJobStatusDto): string {
  switch (status) {
    case 'COMPLETED':
      return 'pill-emerald';
    case 'RUNNING':
      return 'pill-sky';
    case 'PENDING':
      return 'pill-muted';
    case 'STOPPED_BUDGET':
    case 'STOPPED_NO_GAIN':
      return 'pill-amber';
    case 'TAINTED_ABORTED':
      return 'pill-crimson';
  }
}

function checkpointStatusPill(status: DistillationCheckpointStatusDto): string {
  switch (status) {
    case 'REGISTERED_MODEL':
      return 'pill-emerald';
    case 'APPROVED_CANDIDATE':
      return 'pill-sky';
    case 'EVALUATING':
      return 'pill-amber';
    case 'QUARANTINED':
      return 'pill-crimson';
    case 'RETIRED':
      return 'pill-muted';
  }
}

function formatWeightMap(weights: Readonly<Record<string, number>>): string {
  const entries = Object.entries(weights);
  if (entries.length === 0) {
    return '—';
  }
  return entries
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
}

export function ResourceOptimizationTab(props: ResourceOptimizationTabProps) {
  const {
    weightPolicies,
    calibrationSnapshots,
    cognitiveStrategies,
    speculativeRuns,
    computePools,
    computeNodes,
    computeLeases,
    trainingDatasets,
    distillationJobs,
    distillationCheckpoints,
    lastDistillRevocation,
    busyAction,
    onValidationError,
    onFreezeOrRollbackPolicy,
    onMarkLeaseUnknown,
    onReleaseLease,
    onRevokeTrainingSource,
  } = props;

  const [policyReason, setPolicyReason] = useState<string>('Operator action via Founder Console v1.2');
  const [leaseUnknownReason, setLeaseUnknownReason] = useState<string>(
    'Telemetry link disconnected; hold capacity pending evidence',
  );
  const [leaseReleaseEvidenceRef, setLeaseReleaseEvidenceRef] = useState<string>(
    'nvidia-smi://verified-release',
  );
  const [leaseDurationOverride, setLeaseDurationOverride] = useState<string>('');
  const [revokedSourceRef, setRevokedSourceRef] = useState<string>('');
  const [revokeReason, setRevokeReason] = useState<string>('');
  const [revokeMaxNodes, setRevokeMaxNodes] = useState<string>('');

  const poolKeyById = new Map<string, string>();
  for (const p of computePools) {
    poolKeyById.set(p.poolId, p.poolKey);
  }

  const datasetNameById = new Map<string, string>();
  for (const d of trainingDatasets) {
    datasetNameById.set(d.datasetId, d.name);
  }

  const handlePolicyOperation = async (
    policy: RoutingWeightPolicyDto,
    operation: WeightPolicyOperationDto,
  ): Promise<void> => {
    const trimmedReason = policyReason.trim();
    if (trimmedReason.length === 0) {
      onValidationError('Policy operation reason is required before freezing, rolling back, or unfreezing.');
      return;
    }
    await onFreezeOrRollbackPolicy(policy.policyId, {
      expectedVersion: policy.version,
      operation,
      reason: trimmedReason,
    });
  };

  const handleMarkUnknownClick = async (leaseId: string): Promise<void> => {
    const trimmedReason = leaseUnknownReason.trim();
    if (trimmedReason.length === 0) {
      onValidationError('Reason is required before marking a compute lease UNKNOWN_DISCONNECTED.');
      return;
    }
    await onMarkLeaseUnknown(leaseId, trimmedReason);
  };

  const handleReleaseClick = async (leaseId: string): Promise<void> => {
    const trimmedEvidence = leaseReleaseEvidenceRef.trim();
    if (trimmedEvidence.length === 0) {
      onValidationError('Release evidence reference is required before releasing a compute lease.');
      return;
    }
    const trimmedDuration = leaseDurationOverride.trim();
    let parsedDuration: number | undefined;
    if (trimmedDuration.length > 0) {
      if (!/^\d+$/.test(trimmedDuration)) {
        onValidationError('Optional lease duration override (ms) must be a non-negative integer.');
        return;
      }
      const num = Number(trimmedDuration);
      if (!Number.isSafeInteger(num) || num < 0) {
        onValidationError('Optional lease duration override (ms) is out of safe integer range.');
        return;
      }
      parsedDuration = num;
    }
    await onReleaseLease(leaseId, {
      releaseEvidenceRef: trimmedEvidence,
      ...(parsedDuration !== undefined ? { durationMsOverride: parsedDuration } : {}),
    });
  };

  const handleRevokeSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const trimmedSource = revokedSourceRef.trim();
    const trimmedReason = revokeReason.trim();
    if (trimmedSource.length === 0) {
      onValidationError('Revoked source reference is required (e.g. memory:<uuid> or doc:...).');
      return;
    }
    if (trimmedReason.length === 0) {
      onValidationError('Revocation reason is required for audit trail accountability.');
      return;
    }
    let maxLineageNodes: number | undefined;
    if (revokeMaxNodes.trim().length > 0) {
      const parsed = parsePositiveSafeIntInput(revokeMaxNodes, 'maxLineageNodes');
      if (!parsed.ok) {
        onValidationError(parsed.message);
        return;
      }
      if (parsed.value > 4096) {
        onValidationError('maxLineageNodes cannot exceed 4096.');
        return;
      }
      maxLineageNodes = parsed.value;
    }
    const ok = await onRevokeTrainingSource({
      revokedSourceRef: trimmedSource,
      reason: trimmedReason,
      ...(maxLineageNodes !== undefined ? { maxLineageNodes } : {}),
    });
    if (ok) {
      setRevokedSourceRef('');
      setRevokeReason('');
      setRevokeMaxNodes('');
    }
  };

  const frozenPolicyCount = weightPolicies.filter((p) => p.frozen).length;
  const activeStrategyCount = cognitiveStrategies.filter((s) => s.status === 'ACTIVE').length;
  const activeOrUnknownLeaseCount = computeLeases.filter(
    (l) => l.state === 'ACTIVE' || l.state === 'UNKNOWN_DISCONNECTED',
  ).length;
  const quarantinedCheckpointCount = distillationCheckpoints.filter(
    (c) => c.status === 'QUARANTINED',
  ).length;

  return (
    <div className="stack-col">
      {/* ==================================================================== */}
      {/* Section 1: Routing Calibration, Cognitive Strategies & Speculative   */}
      {/* ==================================================================== */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            1. Routing Weight Calibration, Cognitive Strategies &amp; Speculative Runs
          </h2>
        </div>

        <div className="quota-grid">
          <div className="stat-card">
            <div className="stat-label">
              <span>Weight Policies</span>
              <span className={frozenPolicyCount > 0 ? 'pill pill-amber' : 'pill pill-emerald'}>
                {frozenPolicyCount} frozen
              </span>
            </div>
            <div className="stat-value">{weightPolicies.length}</div>
            <div className="stat-sub">Bounded calibration snapshots: {calibrationSnapshots.length}</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">
              <span>Cognitive Strategies</span>
              <span className="pill pill-emerald">{activeStrategyCount} active</span>
            </div>
            <div className="stat-value">{cognitiveStrategies.length}</div>
            <div className="stat-sub">T0 deterministic non-override enforced</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">
              <span>Speculative Runs</span>
              <span className="pill pill-sky">Sandboxed</span>
            </div>
            <div className="stat-value">{speculativeRuns.length}</div>
            <div className="stat-sub">All branches billed · single verified winner</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">
              <span>Active / Held Compute Leases</span>
              <span className="pill pill-violet">{computePools.length} pools</span>
            </div>
            <div className="stat-value">{activeOrUnknownLeaseCount}</div>
            <div className="stat-sub">Quarantined checkpoints: {quarantinedCheckpointCount}</div>
          </div>
        </div>

        <div className="inline-form" style={{ marginBottom: '12px' }}>
          <label className="field field-wide">
            <span>Freeze / Rollback / Unfreeze Reason (Required for policy actions)</span>
            <input
              type="text"
              value={policyReason}
              onChange={(e) => setPolicyReason(e.target.value)}
              placeholder="Operator freeze/rollback reason"
            />
          </label>
        </div>

        {weightPolicies.length === 0 ? (
          <div className="empty-state">No routing weight policies registered yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Scope / Mode</th>
                  <th>Status</th>
                  <th>Active vs Fixed Weights (bps)</th>
                  <th>Exploration Spent / Cap</th>
                  <th>Constraints</th>
                  <th>Version</th>
                  <th>Controls</th>
                </tr>
              </thead>
              <tbody>
                {weightPolicies.map((p) => (
                  <tr key={p.policyId}>
                    <td>
                      <div className="mono">{p.scope}</div>
                      <span className="pill pill-sky">{p.mode}</span>
                    </td>
                    <td>
                      <span className={p.frozen ? 'pill pill-crimson' : 'pill pill-emerald'}>
                        {p.frozen ? 'FROZEN' : 'LIVE'}
                      </span>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>active: {formatWeightMap(p.activeWeights)}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        fixed: {formatWeightMap(p.fixedWeights)}
                      </div>
                    </td>
                    <td className="mono tabular">
                      <div>{formatMicroUsdString(p.explorationSpentMicroUsd)}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        cap {formatMicroUsdString(p.explorationCapMicroUsd)}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>
                        [{p.bounds.minWeightBps}..{p.bounds.maxWeightBps}] Δ≤{p.bounds.maxStepDeltaBps}
                      </div>
                      <div style={{ color: 'var(--muted)' }}>
                        minN={p.minSampleSize} cd={p.cooldownSeconds}s floor={formatBpsPercent(p.qualityFloorBps)}
                      </div>
                    </td>
                    <td className="mono tabular">v{p.version}</td>
                    <td>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {!p.frozen && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busyAction}
                            onClick={() => void handlePolicyOperation(p, 'FREEZE')}
                          >
                            Freeze
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={busyAction}
                          onClick={() => void handlePolicyOperation(p, 'ROLLBACK_TO_BASELINE')}
                        >
                          Rollback
                        </button>
                        {p.frozen && (
                          <button
                            type="button"
                            className="btn btn-sm btn-emerald"
                            disabled={busyAction}
                            onClick={() => void handlePolicyOperation(p, 'UNFREEZE')}
                          >
                            Unfreeze
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 className="section-title" style={{ marginTop: '18px', marginBottom: '8px' }}>
          Calibration Snapshots
        </h3>
        {calibrationSnapshots.length === 0 ? (
          <div className="empty-state">No calibration snapshots recorded yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Recorded At</th>
                  <th>Profile / Domain / Version</th>
                  <th>Samples (Pass / Unk)</th>
                  <th>Wilson Lower Bound</th>
                  <th>Action</th>
                  <th>Weight Δ (bps)</th>
                  <th>Reasons</th>
                </tr>
              </thead>
              <tbody>
                {calibrationSnapshots.map((s) => (
                  <tr key={s.snapshotId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {s.recordedAtIso}
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>
                      <strong>{s.profileKey}</strong> · {s.domain}
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {s.providerVersionTag}
                      </div>
                    </td>
                    <td className="mono tabular">
                      {s.sampleSize} ({s.observedPasses} pass / {s.unknownCount} unk)
                    </td>
                    <td className="mono tabular">
                      {formatBpsPercent(s.qualityLowerBoundBps)} ({s.qualityLowerBoundBps} bps)
                    </td>
                    <td>
                      <span className={`pill ${calibrationActionPill(s.action)}`}>{s.action}</span>
                    </td>
                    <td className="mono tabular">
                      {s.previousWeightBps} → {s.nextWeightBps} ({s.deltaBps >= 0 ? `+${s.deltaBps}` : s.deltaBps})
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {s.reasons.length > 0 ? s.reasons.join(', ') : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 className="section-title" style={{ marginTop: '18px', marginBottom: '8px' }}>
          Cognitive Strategies ({cognitiveStrategies.length})
        </h3>
        {cognitiveStrategies.length === 0 ? (
          <div className="empty-state">No cognitive strategies registered yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Name / Domain</th>
                  <th>Tier / Status</th>
                  <th>Quality LB / Fit</th>
                  <th>Residency</th>
                  <th>Inference Cost / Latency</th>
                  <th>Ref</th>
                </tr>
              </thead>
              <tbody>
                {cognitiveStrategies.map((st) => (
                  <tr key={st.strategyId}>
                    <td>
                      <strong>{st.name}</strong>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {st.domain} · v{st.version}
                      </div>
                    </td>
                    <td>
                      <span className="pill pill-sky" style={{ marginRight: '6px' }}>
                        {st.tier}
                      </span>
                      <span className={`pill ${strategyStatusPill(st.status)}`}>{st.status}</span>
                    </td>
                    <td className="mono tabular">
                      {formatBpsPercent(st.qualityLowerBoundBps)} / fit {formatBpsPercent(st.fitScoreBps)}
                    </td>
                    <td className="mono">{st.dataResidency}</td>
                    <td className="mono tabular" style={{ fontSize: '11px' }}>
                      <div>{formatMicroUsdString(st.costProfile.inferenceCostMicroUsd)}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        p95 {st.costProfile.tailLatencyMs} ms · {st.verificationTier}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {st.deterministicProgramRef ?? st.modelRef ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 className="section-title" style={{ marginTop: '18px', marginBottom: '8px' }}>
          Sandboxed Speculative Execution Runs ({speculativeRuns.length})
        </h3>
        {speculativeRuns.length === 0 ? (
          <div className="empty-state">No speculative execution runs recorded yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Recorded At</th>
                  <th>Task / Step</th>
                  <th>Isolation</th>
                  <th>Winner / Discarded</th>
                  <th>Billed Cost / Cap</th>
                </tr>
              </thead>
              <tbody>
                {speculativeRuns.map((run) => (
                  <tr key={run.speculativeRunId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {run.recordedAtIso}
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>task: {run.taskId}</div>
                      <div style={{ color: 'var(--muted)' }}>step: {run.stepId}</div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      sandbox={String(run.sandboxIsolated)} · blockedSideEffects=
                      {String(run.externalSideEffectsBlocked)} · branches={run.branchCount}
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>
                        <strong>winner:</strong> {run.winnerBranchRef ?? 'NONE'}
                      </div>
                      <div style={{ color: 'var(--muted)' }}>
                        discarded: {run.discardedBranchRefs.join(', ') || '—'}
                      </div>
                    </td>
                    <td className="mono tabular">
                      <div>{formatMicroUsdString(run.totalBranchesCostMicroUsd)}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        cap {formatMicroUsdString(run.rootBudgetCapMicroUsd)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ==================================================================== */}
      {/* Section 2: Heterogeneous Compute Pools, Worker Nodes & GPU Leases    */}
      {/* ==================================================================== */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            2. Heterogeneous Compute Pools, Worker Nodes &amp; GPU Leases
          </h2>
        </div>

        <h3 className="section-title" style={{ marginBottom: '8px' }}>
          Compute Pools ({computePools.length})
        </h3>
        {computePools.length === 0 ? (
          <div className="empty-state">No compute pools registered yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Pool Key / Placement</th>
                  <th>Region / Residency</th>
                  <th>Status</th>
                  <th>VRAM (Obs / Cap · Reserved)</th>
                  <th>Slots (Obs / Cap · Resv · Emerg)</th>
                  <th>Temp (Obs / Max)</th>
                  <th>Hourly Rate (HW + Energy)</th>
                </tr>
              </thead>
              <tbody>
                {computePools.map((pool) => (
                  <tr key={pool.poolId}>
                    <td>
                      <strong className="mono">{pool.poolKey}</strong>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {pool.placement} · v{pool.version}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{pool.region}</div>
                      <div style={{ color: 'var(--muted)' }}>{pool.dataResidencyPolicy}</div>
                    </td>
                    <td>
                      <span className={`pill ${poolStatusPill(pool.status)}`}>{pool.status}</span>
                    </td>
                    <td className="mono tabular">
                      {pool.observedVramMb ?? '—'} / {pool.vramCapacityMb} MB
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        reserved: {pool.vramReservedMb} MB
                      </div>
                    </td>
                    <td className="mono tabular">
                      {pool.observedSlots ?? '—'} / {pool.slotCapacity}
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        reserved: {pool.slotsReserved} · reserve: {pool.emergencyReserveSlots}
                      </div>
                    </td>
                    <td className="mono tabular">
                      {pool.observedTempCelsius ?? '—'} / {pool.maxTempCelsius} °C
                    </td>
                    <td className="mono tabular" style={{ fontSize: '11px' }}>
                      <div>hw: {formatMicroUsdString(pool.hwAmortizationMicroUsdPerHour)}/hr</div>
                      <div style={{ color: 'var(--muted)' }}>
                        energy: {formatMicroUsdString(pool.energyMicroUsdPerHour)}/hr
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 className="section-title" style={{ marginTop: '18px', marginBottom: '8px' }}>
          Worker Compute Nodes ({computeNodes.length})
        </h3>
        {computeNodes.length === 0 ? (
          <div className="empty-state">No worker compute nodes registered yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Node ID / Pool</th>
                  <th>Status</th>
                  <th>Failure Domain / Boot Nonce</th>
                  <th>Deployment / Session</th>
                  <th>Last Heartbeat</th>
                </tr>
              </thead>
              <tbody>
                {computeNodes.map((n) => (
                  <tr key={n.nodeId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{n.nodeId}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        pool: {poolKeyById.get(n.poolId) ?? n.poolId}
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${nodeStatusPill(n.status)}`}>{n.status}</span>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{n.failureDomain}</div>
                      <div style={{ color: 'var(--muted)' }}>nonce: {n.bootNonce}</div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{n.deploymentVersion}</div>
                      <div style={{ color: 'var(--muted)' }}>{n.activeSessionRef}</div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {n.lastHeartbeatAtIso}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 className="section-title" style={{ marginTop: '18px', marginBottom: '8px' }}>
          GPU / Compute Leases ({computeLeases.length})
        </h3>

        <div className="inline-form" style={{ marginBottom: '12px' }}>
          <label className="field field-wide">
            <span>Mark-Unknown Reason</span>
            <input
              type="text"
              value={leaseUnknownReason}
              onChange={(e) => setLeaseUnknownReason(e.target.value)}
              placeholder="Disconnect reason"
            />
          </label>
          <label className="field field-wide">
            <span>Release Evidence Ref (Required for release)</span>
            <input
              type="text"
              value={leaseReleaseEvidenceRef}
              onChange={(e) => setLeaseReleaseEvidenceRef(e.target.value)}
              placeholder="nvidia-smi://..."
            />
          </label>
          <label className="field">
            <span>Duration Override (ms)</span>
            <input
              type="text"
              value={leaseDurationOverride}
              onChange={(e) => setLeaseDurationOverride(e.target.value)}
              placeholder="optional"
            />
          </label>
        </div>

        {computeLeases.length === 0 ? (
          <div className="empty-state">No compute leases recorded yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Lease ID / Pool</th>
                  <th>State</th>
                  <th>Reserved (VRAM / Slots)</th>
                  <th>Epoch / Fallback</th>
                  <th>Amortized Cost / Evidence</th>
                  <th>Controls</th>
                </tr>
              </thead>
              <tbody>
                {computeLeases.map((l) => (
                  <tr key={l.leaseId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{l.leaseId}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        pool: {poolKeyById.get(l.poolId) ?? l.poolId}
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${leaseStatePill(l.state)}`}>{l.state}</span>
                    </td>
                    <td className="mono tabular">
                      {l.vramReservedMb} MB · {l.slotsReserved} slots
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>epoch {l.leaseEpoch}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        fallback={String(l.fallbackUsed)}
                        {l.fallbackTargetRef !== null ? ` (${l.fallbackTargetRef})` : ''}
                      </div>
                    </td>
                    <td className="mono tabular" style={{ fontSize: '11px' }}>
                      <div>{formatMicroUsdString(l.amortizedCostMicroUsd)}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        {l.releaseEvidenceRef ?? 'active/unreleased'}
                      </div>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {l.state === 'ACTIVE' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busyAction}
                            onClick={() => void handleMarkUnknownClick(l.leaseId)}
                          >
                            Mark Unknown
                          </button>
                        )}
                        {(l.state === 'ACTIVE' || l.state === 'UNKNOWN_DISCONNECTED') && (
                          <button
                            type="button"
                            className="btn btn-sm btn-emerald"
                            disabled={busyAction}
                            onClick={() => void handleReleaseClick(l.leaseId)}
                          >
                            Release
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ==================================================================== */}
      {/* Section 3: Vertical Model Distillation Research & Revocation         */}
      {/* ==================================================================== */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            3. Vertical Model Distillation Research &amp; Anti-Fake-Unlearning Revocation
          </h2>
        </div>

        <h3 className="section-title" style={{ marginBottom: '8px' }}>
          Training Datasets ({trainingDatasets.length})
        </h3>
        {trainingDatasets.length === 0 ? (
          <div className="empty-state">No training datasets registered yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Name / Split</th>
                  <th>Status</th>
                  <th>Rights / ToS / PII</th>
                  <th>Residency / Expires</th>
                  <th>Source Refs</th>
                </tr>
              </thead>
              <tbody>
                {trainingDatasets.map((ds) => (
                  <tr key={ds.datasetId}>
                    <td>
                      <strong>{ds.name}</strong>{' '}
                      <span className="pill pill-sky">{ds.split}</span>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {ds.datasetId}
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${datasetStatusPill(ds.status)}`}>{ds.status}</span>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{ds.rightsRef}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        tosAllow={String(ds.providerTosAllowsDistillation)} · piiCleared=
                        {String(ds.piiCleared)}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{ds.residencyRegion}</div>
                      <div style={{ color: 'var(--muted)' }}>{ds.expiresAtIso}</div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {ds.sourceRefs.join(', ') || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 className="section-title" style={{ marginTop: '18px', marginBottom: '8px' }}>
          Distillation Jobs ({distillationJobs.length})
        </h3>
        {distillationJobs.length === 0 ? (
          <div className="empty-state">No distillation jobs created yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Job / Dataset</th>
                  <th>Teacher → Student / Baseline</th>
                  <th>Status</th>
                  <th>Actual Spend / Budget Cap</th>
                </tr>
              </thead>
              <tbody>
                {distillationJobs.map((job) => (
                  <tr key={job.jobId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{job.jobId}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        dataset: {datasetNameById.get(job.datasetId) ?? job.datasetId}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>
                        {job.teacherModelRef} → {job.studentBaseRef}
                      </div>
                      <div style={{ color: 'var(--muted)' }}>
                        baseline: {job.baselineComparisonRef}
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${jobStatusPill(job.status)}`}>{job.status}</span>
                    </td>
                    <td className="mono tabular">
                      <div>{formatMicroUsdString(job.actualCostMicroUsd)}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        cap {formatMicroUsdString(job.researchBudgetCapMicroUsd)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 className="section-title" style={{ marginTop: '18px', marginBottom: '8px' }}>
          Distillation Checkpoints ({distillationCheckpoints.length})
        </h3>
        {distillationCheckpoints.length === 0 ? (
          <div className="empty-state">No distillation checkpoints submitted yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Checkpoint / Job</th>
                  <th>Status</th>
                  <th>Holdout Non-Inferior</th>
                  <th>Net Economic Gain</th>
                  <th>Registered Capability</th>
                  <th>Quarantine Reason</th>
                </tr>
              </thead>
              <tbody>
                {distillationCheckpoints.map((ckpt) => (
                  <tr key={ckpt.checkpointId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{ckpt.checkpointId}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        job: {ckpt.jobId} · v{ckpt.version}
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${checkpointStatusPill(ckpt.status)}`}>
                        {ckpt.status}
                      </span>
                    </td>
                    <td className="mono">{String(ckpt.holdoutNonInferior)}</td>
                    <td className="mono tabular">
                      {formatMicroUsdString(ckpt.netEconomicGainMicroUsd)}
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {ckpt.registeredCapabilityId ?? '—'}
                    </td>
                    <td className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                      {ckpt.quarantineReason ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 className="section-title" style={{ marginTop: '18px', marginBottom: '8px' }}>
          Revoke Training Source (Anti-Fake-Unlearning Quarantine Cascade)
        </h3>
        <form className="inline-form" onSubmit={(e) => void handleRevokeSubmit(e)}>
          <label className="field field-wide">
            <span>Revoked Source Ref (Required)</span>
            <input
              type="text"
              placeholder="memory:<uuid> or doc:corpus-v1"
              value={revokedSourceRef}
              onChange={(e) => setRevokedSourceRef(e.target.value)}
              required
            />
          </label>
          <label className="field field-wide">
            <span>Revocation Reason (Required)</span>
            <input
              type="text"
              placeholder="Upstream takedown / rights revoked"
              value={revokeReason}
              onChange={(e) => setRevokeReason(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Max Lineage Nodes</span>
            <input
              type="text"
              placeholder="4096"
              value={revokeMaxNodes}
              onChange={(e) => setRevokeMaxNodes(e.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-danger" disabled={busyAction}>
            Revoke Source &amp; Quarantine Cascade
          </button>
        </form>

        {lastDistillRevocation !== null && (
          <div className="banner-warn" style={{ marginTop: '12px' }}>
            <div>
              <strong>Last Source Revocation Cascade:</strong>{' '}
              <span className="mono">{lastDistillRevocation.revokedSourceRef}</span> (lineageClosureComplete=
              {String(lastDistillRevocation.lineageClosureComplete)})
            </div>
            <div className="mono" style={{ fontSize: '11px', marginTop: '4px' }}>
              taintedDatasets={lastDistillRevocation.taintedDatasetIds.length} · abortedJobs=
              {lastDistillRevocation.abortedJobIds.length} · quarantinedCheckpoints=
              {lastDistillRevocation.quarantinedCheckpointIds.length} · quarantinedCapabilities=
              {lastDistillRevocation.quarantinedCapabilityIds.length}
            </div>
            <div style={{ marginTop: '4px' }}>{lastDistillRevocation.disclosureNote}</div>
          </div>
        )}
      </section>
    </div>
  );
}
