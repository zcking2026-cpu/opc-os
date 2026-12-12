import { useState, type FormEvent } from 'react';
import {
  formatMicroUsdString,
  type BuildAttestationDto,
  type CanaryGuardActionDto,
  type CanaryRolloutStateDto,
  type CanaryRolloutStatusDto,
  type CanaryTelemetryObservationDto,
  type DiagnosisSeverityDto,
  type RdRuntimeStateDto,
  type ReleaseDecisionKindDto,
  type RollbackExecutionLogDto,
  type RunSelfDiagnosisScanResultDto,
  type SelfDiagnosisFindingDto,
  type SystemChangeProposalDto,
  type SystemProposalStatusDto,
  type SystemReleaseDecisionDto,
} from '../api';
import {
  formatBpsPercent,
  parseOptionalMicroUsdInput,
  parsePositiveSafeIntInput,
  splitCsvInput,
} from '../form-utils';
import { ConfirmDialog } from '../design-system/components';

export interface SelfRdTabProps {
  readonly findings: readonly SelfDiagnosisFindingDto[];
  readonly lastDiagnosisScan: RunSelfDiagnosisScanResultDto | null;
  readonly proposals: readonly SystemChangeProposalDto[];
  readonly attestations: readonly BuildAttestationDto[];
  readonly decisions: readonly SystemReleaseDecisionDto[];
  readonly rollouts: readonly CanaryRolloutStateDto[];
  readonly telemetry: readonly CanaryTelemetryObservationDto[];
  readonly rollbackLogs: readonly RollbackExecutionLogDto[];
  readonly busyAction: boolean;
  readonly guardBlocked?: boolean | undefined;
  readonly guardUncertain?: boolean | undefined;
  readonly onValidationError: (message: string) => void;
  readonly onRunSelfDiagnosisScan: (input: {
    readonly lookbackHours?: number;
    readonly sloErrorBudgetThresholdBps?: number;
    readonly minRepetitionCount?: number;
    readonly costAnomalyThresholdMicroUsd?: string;
  }) => Promise<boolean>;
  readonly onExecuteManualRollback: (
    rolloutId: string,
    input: {
      readonly reason: string;
      readonly reconcileRefs?: readonly string[];
      readonly markIrreversibleReconciled?: boolean;
    },
  ) => Promise<boolean>;
}

function severityPill(severity: DiagnosisSeverityDto): string {
  switch (severity) {
    case 'CRITICAL':
    case 'HIGH':
      return 'pill-crimson';
    case 'MEDIUM':
      return 'pill-amber';
    case 'LOW':
      return 'pill-sky';
  }
}

function proposalStatusPill(status: SystemProposalStatusDto): string {
  switch (status) {
    case 'ACTIVE':
      return 'pill-emerald';
    case 'EXPERIMENT':
    case 'CANARY':
      return 'pill-sky';
    case 'DRAFT':
    case 'REVIEW':
      return 'pill-amber';
    case 'REJECTED':
    case 'QUARANTINED':
    case 'ROLLED_BACK':
      return 'pill-crimson';
  }
}

function runtimeStatePill(state: RdRuntimeStateDto): string {
  switch (state) {
    case 'COMPLETED':
      return 'pill-emerald';
    case 'DISPATCHED':
      return 'pill-sky';
    case 'NOT_STARTED':
      return 'pill-muted';
    case 'UNKNOWN':
    case 'CANCEL_REQUESTED':
      return 'pill-amber';
    case 'FAILED':
      return 'pill-crimson';
  }
}

function attestationVerdictPill(verdict: BuildAttestationDto['verdict']): string {
  switch (verdict) {
    case 'PASS':
      return 'pill-emerald';
    case 'UNKNOWN':
      return 'pill-amber';
    case 'FAIL':
      return 'pill-crimson';
  }
}

function releaseDecisionPill(decision: ReleaseDecisionKindDto): string {
  switch (decision) {
    case 'PROMOTE':
      return 'pill-emerald';
    case 'CANARY':
      return 'pill-sky';
    case 'REJECT':
    case 'REVOKE':
      return 'pill-crimson';
  }
}

function rolloutStatusPill(status: CanaryRolloutStatusDto): string {
  switch (status) {
    case 'PROMOTED':
      return 'pill-emerald';
    case 'CANARY_ACTIVE':
    case 'EXPANDING':
      return 'pill-sky';
    case 'HALTED_MIGRATION':
      return 'pill-amber';
    case 'AUTO_ROLLED_BACK':
    case 'QUARANTINED':
      return 'pill-crimson';
  }
}

function guardActionPill(action: CanaryGuardActionDto): string {
  switch (action) {
    case 'EXPAND':
      return 'pill-emerald';
    case 'CONTINUE':
      return 'pill-sky';
    case 'HALT_INCOMPATIBLE_MIGRATION':
      return 'pill-amber';
    case 'AUTO_ROLLBACK_QUARANTINE':
      return 'pill-crimson';
  }
}

function canExecuteManualRollback(status: CanaryRolloutStatusDto): boolean {
  return (
    status === 'CANARY_ACTIVE' ||
    status === 'EXPANDING' ||
    status === 'PROMOTED' ||
    status === 'HALTED_MIGRATION'
  );
}

function shortDigest(value: string | null): string {
  if (value === null || value.length === 0) {
    return '—';
  }
  return value.length <= 16 ? value : `${value.slice(0, 12)}…`;
}

export function SelfRdTab(props: SelfRdTabProps) {
  const {
    findings,
    lastDiagnosisScan,
    proposals,
    attestations,
    decisions,
    rollouts,
    telemetry,
    rollbackLogs,
    busyAction,
    guardBlocked = false,
    guardUncertain = false,
    onValidationError,
    onRunSelfDiagnosisScan,
    onExecuteManualRollback,
  } = props;

  const ordinaryMutationDisabled = Boolean(busyAction) || Boolean(guardBlocked);
  const emergencyRollbackDisabled = Boolean(busyAction) || Boolean(guardUncertain);

  // --- Section 1: Self-Diagnosis Scanner Controls ---
  const [lookbackHoursInput, setLookbackHoursInput] = useState<string>('24');
  const [sloThresholdBpsInput, setSloThresholdBpsInput] = useState<string>('-100');
  const [minRepetitionInput, setMinRepetitionInput] = useState<string>('2');
  const [costThresholdMicroUsdInput, setCostThresholdMicroUsdInput] = useState<string>('100000');

  // --- Section 3: Strict per-rollout rollback inputs (zero cross-entity fallback) ---
  const [rollbackReasonsByRollout, setRollbackReasonsByRollout] = useState<Record<string, string>>(
    {},
  );
  const [reconcileRefsByRollout, setReconcileRefsByRollout] = useState<Record<string, string>>({});
  const [markReconciledByRollout, setMarkReconciledByRollout] = useState<Record<string, boolean>>(
    {},
  );
  const [pendingRollbackConfirm, setPendingRollbackConfirm] = useState<{
    readonly rolloutId: string;
    readonly reason: string;
    readonly reconcileRefs: readonly string[];
    readonly markIrreversibleReconciled: boolean;
  } | null>(null);

  const handleRunDiagnosis = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }

    let lookbackHours: number | undefined;
    if (lookbackHoursInput.trim().length > 0) {
      const parsedLookback = parsePositiveSafeIntInput(lookbackHoursInput, 'Lookback Hours');
      if (!parsedLookback.ok) {
        onValidationError(parsedLookback.message);
        return;
      }
      if (parsedLookback.value > 8760) {
        onValidationError('Lookback Hours must be between 1 and 8760.');
        return;
      }
      lookbackHours = parsedLookback.value;
    }

    let sloErrorBudgetThresholdBps: number | undefined;
    const trimmedSlo = sloThresholdBpsInput.trim();
    if (trimmedSlo.length > 0) {
      if (!/^-?\d+$/.test(trimmedSlo)) {
        onValidationError('SLO Error-Budget Threshold (bps) must be an integer.');
        return;
      }
      const parsedSlo = Number(trimmedSlo);
      if (!Number.isSafeInteger(parsedSlo) || parsedSlo < -10_000 || parsedSlo > 10_000) {
        onValidationError('SLO Error-Budget Threshold (bps) must be between -10000 and 10000.');
        return;
      }
      sloErrorBudgetThresholdBps = parsedSlo;
    }

    let minRepetitionCount: number | undefined;
    if (minRepetitionInput.trim().length > 0) {
      const parsedRep = parsePositiveSafeIntInput(minRepetitionInput, 'Min Repetition Count');
      if (!parsedRep.ok) {
        onValidationError(parsedRep.message);
        return;
      }
      minRepetitionCount = parsedRep.value;
    }

    const parsedCost = parseOptionalMicroUsdInput(costThresholdMicroUsdInput);
    if (!parsedCost.ok) {
      onValidationError(
        'Cost Anomaly Threshold (µUSD) must be a non-negative integer string without decimals or signs.',
      );
      return;
    }
    if (parsedCost.value !== undefined && BigInt(parsedCost.value) > (1n << 63n) - 1n) {
      onValidationError('Cost Anomaly Threshold (µUSD) exceeds signed 64-bit integer bounds.');
      return;
    }

    await onRunSelfDiagnosisScan({
      ...(lookbackHours !== undefined ? { lookbackHours } : {}),
      ...(sloErrorBudgetThresholdBps !== undefined ? { sloErrorBudgetThresholdBps } : {}),
      ...(minRepetitionCount !== undefined ? { minRepetitionCount } : {}),
      ...(parsedCost.value !== undefined ? { costAnomalyThresholdMicroUsd: parsedCost.value } : {}),
    });
  };

  const handleManualRollbackClick = (rolloutId: string): void => {
    const rawReason = rollbackReasonsByRollout[rolloutId] ?? '';
    const trimmedReason = rawReason.trim();
    if (trimmedReason.length === 0) {
      onValidationError(
        `A non-empty rollback reason is required before executing manual rollback for rollout ${rolloutId}.`,
      );
      return;
    }
    const rawRefs = reconcileRefsByRollout[rolloutId] ?? '';
    const reconcileRefs = splitCsvInput(rawRefs);
    const markIrreversibleReconciled = markReconciledByRollout[rolloutId] ?? false;

    setPendingRollbackConfirm({
      rolloutId,
      reason: trimmedReason,
      reconcileRefs,
      markIrreversibleReconciled,
    });
  };

  const executeConfirmedManualRollback = async (target: {
    readonly rolloutId: string;
    readonly reason: string;
    readonly reconcileRefs: readonly string[];
    readonly markIrreversibleReconciled: boolean;
  }): Promise<void> => {
    const ok = await onExecuteManualRollback(target.rolloutId, {
      reason: target.reason,
      ...(target.reconcileRefs.length > 0 ? { reconcileRefs: target.reconcileRefs } : {}),
      ...(target.markIrreversibleReconciled ? { markIrreversibleReconciled: true } : {}),
    });
    if (ok) {
      setRollbackReasonsByRollout((prev) => {
        const next = { ...prev };
        delete next[target.rolloutId];
        return next;
      });
      setReconcileRefsByRollout((prev) => {
        const next = { ...prev };
        delete next[target.rolloutId];
        return next;
      });
      setMarkReconciledByRollout((prev) => {
        const next = { ...prev };
        delete next[target.rolloutId];
        return next;
      });
    }
  };

  const activeRolloutsCount = rollouts.filter(
    (r) => r.status === 'CANARY_ACTIVE' || r.status === 'EXPANDING',
  ).length;
  const quarantinedProposalsCount = proposals.filter(
    (p) => p.status === 'QUARANTINED' || p.status === 'ROLLED_BACK',
  ).length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div className="quota-grid">
        <div className="stat-card">
          <div className="stat-label">
            <span>Diagnosis Findings</span>
          </div>
          <div className="stat-value">{findings.length}</div>
          <div className="stat-sub">Evidence-backed telemetry anomalies</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">
            <span>System Proposals</span>
          </div>
          <div className="stat-value">{proposals.length}</div>
          <div className="stat-sub">Quarantined / rolled back: {quarantinedProposalsCount}</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">
            <span>Build Attestations</span>
          </div>
          <div className="stat-value">{attestations.length}</div>
          <div className="stat-sub">Clean networkMode=none CI proofs</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">
            <span>Active Canaries</span>
          </div>
          <div className="stat-value">{activeRolloutsCount}</div>
          <div className="stat-sub">Rollback logs recorded: {rollbackLogs.length}</div>
        </div>
      </div>

      {/* Section 1: Self-Diagnosis Scanner & Evidence-Backed Proposals */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            1. Self-Diagnosis Scanner &amp; Evidence-Backed Proposals (LIFE-07-01)
          </h2>
          <span className="pill pill-muted">POST /api/self-rd/diagnose</span>
        </div>

        <form className="inline-form" onSubmit={(e) => void handleRunDiagnosis(e)}>
          <label className="field">
            <span>Lookback Hours</span>
            <input
              type="number"
              min={1}
              max={8760}
              value={lookbackHoursInput}
              onChange={(e) => setLookbackHoursInput(e.target.value)}
            />
          </label>
          <label className="field">
            <span>SLO Error-Budget Threshold (bps)</span>
            <input
              type="number"
              min={-10000}
              max={10000}
              value={sloThresholdBpsInput}
              onChange={(e) => setSloThresholdBpsInput(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Min Repetition Count</span>
            <input
              type="number"
              min={1}
              value={minRepetitionInput}
              onChange={(e) => setMinRepetitionInput(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Cost Anomaly Threshold (µUSD)</span>
            <input
              type="text"
              value={costThresholdMicroUsdInput}
              onChange={(e) => setCostThresholdMicroUsdInput(e.target.value)}
              placeholder="100000"
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={ordinaryMutationDisabled}>
            Run Self-Diagnosis Scan
          </button>
        </form>

        {lastDiagnosisScan !== null && (
          <div className="banner-info" style={{ marginTop: '10px' }}>
            Last scan discovered <strong>{lastDiagnosisScan.findings.length}</strong> verified
            findings, rejected{' '}
            <strong>{lastDiagnosisScan.rejectedSignals.length}</strong> speculative signals, and
            checked <strong>{lastDiagnosisScan.activeCapabilityCount}</strong> active reusable
            capabilities.
          </div>
        )}

        <h3 style={{ marginTop: '14px', marginBottom: '6px', fontSize: '13px' }}>
          Self-Diagnosis Findings ({findings.length})
        </h3>
        {findings.length === 0 ? (
          <p className="empty-state">No self-diagnosis findings recorded yet.</p>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Signal</th>
                  <th>Source</th>
                  <th>Severity</th>
                  <th>Cost (µUSD)</th>
                  <th>Reusable Capabilities</th>
                  <th>Occurrences / Evidence</th>
                </tr>
              </thead>
              <tbody>
                {findings.map((f) => (
                  <tr key={f.findingId}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{f.signalKey}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>{f.summary}</div>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {f.findingId}
                      </div>
                    </td>
                    <td>
                      <span className="pill pill-muted">{f.signalSource}</span>
                    </td>
                    <td>
                      <span className={`pill ${severityPill(f.severity)}`}>{f.severity}</span>
                    </td>
                    <td className="mono tabular">{formatMicroUsdString(f.measuredCostMicroUsd)}</td>
                    <td>
                      {f.reuseExistingFirst && (
                        <span className="pill pill-emerald" style={{ marginRight: '4px' }}>
                          reuse-first
                        </span>
                      )}
                      {f.reusableCapabilitySlugs.length === 0 ? (
                        <span className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          none
                        </span>
                      ) : (
                        <span className="mono" style={{ fontSize: '11px' }}>
                          {f.reusableCapabilitySlugs.join(', ')}
                        </span>
                      )}
                    </td>
                    <td>
                      <div className="mono tabular">{f.occurrenceCount}x · P95 {f.latencyP95Ms}ms</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {f.evidenceRefs.slice(0, 2).join(', ')}
                        {f.evidenceRefs.length > 2 ? ` (+${f.evidenceRefs.length - 2})` : ''}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 style={{ marginTop: '14px', marginBottom: '6px', fontSize: '13px' }}>
          System Change Proposals ({proposals.length})
        </h3>
        {proposals.length === 0 ? (
          <p className="empty-state">No SystemChangeProposals recorded yet.</p>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Title &amp; Scope</th>
                  <th>Status</th>
                  <th>R&amp;D Runtime</th>
                  <th>Mutex Group</th>
                  <th>Caps (Cost / Traffic)</th>
                  <th>Baseline / Candidate</th>
                </tr>
              </thead>
              <tbody>
                {proposals.map((p) => (
                  <tr key={p.proposalId}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{p.title}</div>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {p.scopeRef} · {p.baseRelease}
                      </div>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {p.proposalId}
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${proposalStatusPill(p.status)}`}>{p.status}</span>
                    </td>
                    <td>
                      <span className={`pill ${runtimeStatePill(p.rdRuntimeState)}`}>
                        {p.rdRuntimeState}
                      </span>
                    </td>
                    <td className="mono">{p.mutexGroup ?? '—'}</td>
                    <td className="mono tabular">
                      <div>{formatMicroUsdString(p.costCapMicroUsd)}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        max {formatBpsPercent(p.trafficCapBps)}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>base: {shortDigest(p.baselineHash)}</div>
                      <div>cand: {shortDigest(p.candidateHash)}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Section 2: Isolated Staging Build Attestations & 3-Domain SoD Release Decisions */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            2. Isolated Staging Build Attestations &amp; 3-Domain SoD Release Decisions (LIFE-07-02 /
            LIFE-07-03)
          </h2>
          <span className="pill pill-muted">VerifyStep + PublishCapability</span>
        </div>

        <h3 style={{ marginTop: '4px', marginBottom: '6px', fontSize: '13px' }}>
          Immutable Build Attestations ({attestations.length})
        </h3>
        {attestations.length === 0 ? (
          <p className="empty-state">No BuildAttestations recorded yet.</p>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Proposal / Attestation</th>
                  <th>Verdict</th>
                  <th>Sandbox Isolation</th>
                  <th>Samples (Pass / Total / Unknown)</th>
                  <th>R&amp;D + CI Cost</th>
                  <th>Verifier Principal</th>
                </tr>
              </thead>
              <tbody>
                {attestations.map((a) => (
                  <tr key={a.attestationId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>prop: {a.proposalId}</div>
                      <div style={{ color: 'var(--muted)' }}>att: {a.attestationId}</div>
                    </td>
                    <td>
                      <span className={`pill ${attestationVerdictPill(a.verdict)}`}>
                        {a.verdict}
                      </span>
                    </td>
                    <td>
                      <span className="pill pill-emerald" style={{ marginRight: '4px' }}>
                        net={a.networkMode}
                      </span>
                      <span
                        className={`pill ${a.prodCredsPresent ? 'pill-crimson' : 'pill-emerald'}`}
                        style={{ marginRight: '4px' }}
                      >
                        creds={String(a.prodCredsPresent)}
                      </span>
                      <span
                        className={`pill ${a.firewallPassed ? 'pill-emerald' : 'pill-crimson'}`}
                      >
                        fw={a.firewallPassed ? 'PASS' : 'BLOCK'}
                      </span>
                    </td>
                    <td className="mono tabular">
                      {a.observedPasses} / {a.sampleSize} (unk: {a.unknownCount})
                    </td>
                    <td className="mono tabular">
                      <div>R&amp;D: {formatMicroUsdString(a.rdCostMicroUsd)}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        CI: {formatMicroUsdString(a.ciCostMicroUsd)}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {a.verifierPrincipalId}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 style={{ marginTop: '14px', marginBottom: '6px', fontSize: '13px' }}>
          3-Domain SoD System Release Decisions ({decisions.length})
        </h3>
        {decisions.length === 0 ? (
          <p className="empty-state">No SystemReleaseDecisions issued yet.</p>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Proposal / Decision ID</th>
                  <th>Decision</th>
                  <th>Net Full-Cost Savings (R-05)</th>
                  <th>Expires At</th>
                  <th>3-Domain SoD Principals</th>
                </tr>
              </thead>
              <tbody>
                {decisions.map((d) => (
                  <tr key={d.decisionId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>prop: {d.proposalId}</div>
                      <div style={{ color: 'var(--muted)' }}>dec: {d.decisionId}</div>
                    </td>
                    <td>
                      <span className={`pill ${releaseDecisionPill(d.decision)}`}>{d.decision}</span>
                    </td>
                    <td className="mono tabular">{formatMicroUsdString(d.netSavingsMicroUsd)}</td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {d.expiresAtIso}
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>P: {shortDigest(d.proposerPrincipalId)} · I: {shortDigest(d.implementerPrincipalId)}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        V: {shortDigest(d.verifierPrincipalId)} · A: {shortDigest(d.approverPrincipalId)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Section 3: Canary Rollout Guard, Telemetry & XI-15 Rollback Logs */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            3. Canary Rollout Guard, Telemetry &amp; XI-15 Rollback Logs (LIFE-07-04 / ADV-11 /
            XI-15)
          </h2>
          <span className="pill pill-muted">POST /api/self-rd/rollouts/:id/rollback</span>
        </div>

        <h3 style={{ marginTop: '4px', marginBottom: '6px', fontSize: '13px' }}>
          Canary Rollouts ({rollouts.length})
        </h3>
        {rollouts.length === 0 ? (
          <p className="empty-state">No CanaryRolloutState rows active or recorded yet.</p>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Rollout &amp; Mutex</th>
                  <th>Status</th>
                  <th>Traffic / Cap</th>
                  <th>Cumulative / Cost Cap</th>
                  <th>Fencing Epoch &amp; Effects</th>
                  <th>Manual Rollback (XI-15)</th>
                </tr>
              </thead>
              <tbody>
                {rollouts.map((r) => {
                  const rollbackAllowed = canExecuteManualRollback(r.status);
                  const rowReason = rollbackReasonsByRollout[r.rolloutId] ?? '';
                  const rowRefs = reconcileRefsByRollout[r.rolloutId] ?? '';
                  const rowMarkReconciled = markReconciledByRollout[r.rolloutId] ?? false;

                  return (
                    <tr key={r.rolloutId}>
                      <td className="mono" style={{ fontSize: '11px' }}>
                        <div>{r.rolloutId}</div>
                        <div style={{ color: 'var(--muted)' }}>prop: {r.proposalId}</div>
                        <div style={{ color: 'var(--muted)' }}>mutex: {r.mutexGroup ?? '—'}</div>
                      </td>
                      <td>
                        <span className={`pill ${rolloutStatusPill(r.status)}`}>{r.status}</span>
                        {r.rollbackReason !== null && (
                          <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
                            {r.rollbackReason}
                          </div>
                        )}
                      </td>
                      <td className="mono tabular">
                        {formatBpsPercent(r.currentTrafficBps)} / {formatBpsPercent(r.trafficCapBps)}
                      </td>
                      <td className="mono tabular">
                        <div>{formatMicroUsdString(r.cumulativeCostMicroUsd)}</div>
                        <div style={{ color: 'var(--muted)', fontSize: '11px' }}>
                          cap: {formatMicroUsdString(r.costCapMicroUsd)}
                        </div>
                      </td>
                      <td className="mono tabular" style={{ fontSize: '11px' }}>
                        <div>epoch: {r.fencedWorkerEpoch}</div>
                        <div>unresolved: {r.unresolvedExternalEffectsCount}</div>
                        <div>facts preserved: {String(r.historicalFactsPreserved)}</div>
                      </td>
                      <td>
                        {rollbackAllowed ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '220px' }}>
                            <input
                              type="text"
                              aria-label={`Manual rollback reason for ${r.rolloutId}`}
                              placeholder="Required rollback reason"
                              value={rowReason}
                              onChange={(e) => {
                                const val = e.target.value;
                                setRollbackReasonsByRollout((prev) => ({
                                  ...prev,
                                  [r.rolloutId]: val,
                                }));
                              }}
                            />
                            <input
                              type="text"
                              aria-label={`Reconcile refs CSV for ${r.rolloutId}`}
                              placeholder="Optional reconcileRefs CSV"
                              value={rowRefs}
                              onChange={(e) => {
                                const val = e.target.value;
                                setReconcileRefsByRollout((prev) => ({
                                  ...prev,
                                  [r.rolloutId]: val,
                                }));
                              }}
                            />
                            <label
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '4px',
                                fontSize: '11px',
                                color: 'var(--muted)',
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={rowMarkReconciled}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setMarkReconciledByRollout((prev) => ({
                                    ...prev,
                                    [r.rolloutId]: checked,
                                  }));
                                }}
                              />
                              markIrreversibleReconciled
                            </label>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={emergencyRollbackDisabled}
                              onClick={() => handleManualRollbackClick(r.rolloutId)}
                            >
                              Manual Rollback
                            </button>
                          </div>
                        ) : (
                          <span className="pill pill-muted">Terminal Non-Resurrectable</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <h3 style={{ marginTop: '14px', marginBottom: '6px', fontSize: '13px' }}>
          Canary Telemetry Observations ({telemetry.length})
        </h3>
        {telemetry.length === 0 ? (
          <p className="empty-state">No canary telemetry observations recorded yet.</p>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Rollout</th>
                  <th>Action Taken</th>
                  <th>Traffic</th>
                  <th>Pass / Sample / Unknown</th>
                  <th>Error Budget Remaining</th>
                  <th>Breach Signals</th>
                  <th>Cost (µUSD)</th>
                </tr>
              </thead>
              <tbody>
                {telemetry.map((t) => (
                  <tr key={t.observationId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {t.rolloutId}
                    </td>
                    <td>
                      <span className={`pill ${guardActionPill(t.actionTaken)}`}>
                        {t.actionTaken}
                      </span>
                    </td>
                    <td className="mono tabular">{formatBpsPercent(t.observedTrafficBps)}</td>
                    <td className="mono tabular">
                      {t.observedPasses} / {t.sampleSize} (unk: {t.unknownCount})
                    </td>
                    <td className="mono tabular">
                      {formatBpsPercent(t.errorBudgetRemainingBps)}
                    </td>
                    <td>
                      {t.sloBreached && (
                        <span className="pill pill-crimson" style={{ marginRight: '4px' }}>
                          SLO_BREACH
                        </span>
                      )}
                      {t.securityAlert && (
                        <span className="pill pill-crimson" style={{ marginRight: '4px' }}>
                          SEC_ALERT
                        </span>
                      )}
                      {t.qualityRegression && (
                        <span className="pill pill-amber" style={{ marginRight: '4px' }}>
                          QUALITY_REG
                        </span>
                      )}
                      {t.incompatibleDataMigration && (
                        <span className="pill pill-amber">INCOMPAT_MIGRATION</span>
                      )}
                      {!t.sloBreached &&
                        !t.securityAlert &&
                        !t.qualityRegression &&
                        !t.incompatibleDataMigration && (
                          <span className="pill pill-emerald">HEALTHY</span>
                        )}
                    </td>
                    <td className="mono tabular">
                      {formatMicroUsdString(t.incrementalCostMicroUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <h3 style={{ marginTop: '14px', marginBottom: '6px', fontSize: '13px' }}>
          XI-15 Rollback Execution Logs ({rollbackLogs.length})
        </h3>
        {rollbackLogs.length === 0 ? (
          <p className="empty-state">No rollback execution logs recorded yet.</p>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Rollout / Proposal</th>
                  <th>Prior Release</th>
                  <th>Migration &amp; Non-Erasure</th>
                  <th>Fenced Workers &amp; Epoch</th>
                  <th>Reconcile Refs &amp; Reason</th>
                </tr>
              </thead>
              <tbody>
                {rollbackLogs.map((log) => (
                  <tr key={log.rollbackLogId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>rollout: {log.rolloutId}</div>
                      <div style={{ color: 'var(--muted)' }}>prop: {log.proposalId}</div>
                    </td>
                    <td className="mono">{log.previousReleaseRef}</td>
                    <td>
                      <span
                        className={`pill ${log.dataMigrationCompatible ? 'pill-emerald' : 'pill-amber'}`}
                        style={{ marginRight: '4px' }}
                      >
                        compat={String(log.dataMigrationCompatible)}
                      </span>
                      <span
                        className={`pill ${log.historicalFactsPreserved ? 'pill-emerald' : 'pill-crimson'}`}
                      >
                        XI-15 preserved={String(log.historicalFactsPreserved)}
                      </span>
                    </td>
                    <td className="mono tabular">
                      <div>fenced: {log.fencedWorkerCount}</div>
                      <div style={{ color: 'var(--muted)', fontSize: '11px' }}>
                        epoch: {log.fencedWorkerEpoch}
                      </div>
                    </td>
                    <td style={{ fontSize: '11px' }}>
                      <div>{log.reason}</div>
                      <div className="mono" style={{ color: 'var(--muted)' }}>
                        reconcile: {log.reconcileRefs.length === 0 ? 'none' : log.reconcileRefs.join(', ')}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={pendingRollbackConfirm !== null}
        onClose={() => setPendingRollbackConfirm(null)}
        onConfirm={() => {
          if (pendingRollbackConfirm === null) {
            return;
          }
          const target = pendingRollbackConfirm;
          setPendingRollbackConfirm(null);
          void executeConfirmedManualRollback(target);
        }}
        title="确认执行灰度手动回滚（Manual Rollback）？"
        description={
          pendingRollbackConfirm !== null
            ? `即将对灰度实例 ${pendingRollbackConfirm.rolloutId.slice(0, 8)} 执行手动回滚并围栏当前 Canary 纪元（终止不可复活，原因：${pendingRollbackConfirm.reason}${
                pendingRollbackConfirm.markIrreversibleReconciled
                  ? '；已勾选 markIrreversibleReconciled'
                  : ''
              }）。`
            : ''
        }
        confirmLabel="确认执行回滚"
        cancelLabel="取消"
        tone="danger"
        busy={busyAction}
      />
    </div>
  );
}
