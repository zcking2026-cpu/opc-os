import { useState, type FormEvent } from 'react';
import {
  CHANGE_DECISIONS_LIST,
  formatMicroUsdString,
  type ChangeDecisionDtoType,
  type ChangeProposalDto,
  type ExperimentListEntryDto,
  type ExperimentReportDto,
  type GetExperimentResponseDto,
} from '../api';
import {
  formatBpsPercent,
  parseOptionalNonNegSafeIntInput,
  parseRequiredMicroUsdInput,
  parseSha256HexInput,
  splitCsvInput,
} from '../form-utils';
import { ConfirmDialog } from '../design-system/components';

export interface EvolutionLabTabProps {
  readonly proposals: readonly ChangeProposalDto[];
  readonly experiments: readonly ExperimentListEntryDto[];
  readonly selectedExperimentId: string;
  readonly experimentDetail: GetExperimentResponseDto | null;
  readonly experimentReport: ExperimentReportDto | null;
  readonly busyAction: boolean;
  readonly guardBlocked?: boolean | undefined;
  readonly onValidationError: (message: string) => void;
  readonly onSelectExperiment: (experimentId: string) => void;
  readonly onRefreshExperimentReport: (experimentId: string) => Promise<void>;
  readonly onProposeChange: (input: {
    readonly title: string;
    readonly targetCapabilitySlug: string;
    readonly baselineHash: string;
    readonly touchedPaths: readonly string[];
    readonly diffText?: string;
    readonly trafficCapBps?: number;
    readonly costCapMicroUsd: string;
  }) => Promise<boolean>;
  readonly onDecideProposal: (
    proposalId: string,
    input: {
      readonly decision: ChangeDecisionDtoType;
      readonly currentBaselineHash?: string;
      readonly toolName?: string;
      readonly revokeAction?: 'QUARANTINE' | 'REVOKE';
      readonly reason: string;
    },
  ) => Promise<boolean>;
}

function formatTrafficCapPreviewPercent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return formatBpsPercent(0);
  }
  if (!/^\d+$/.test(trimmed)) {
    return '请输入 0–10000 整数 bps';
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num > 10_000) {
    return `${formatBpsPercent(trimmed)}（超出 100.00% 上限）`;
  }
  return formatBpsPercent(trimmed);
}

function formatCostCapPreviewUsd(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !/^\d+$/.test(trimmed)) {
    return '请输入非负整数 µUSD';
  }
  const formatted = formatMicroUsdString(trimmed);
  const match = /^(-?\$\d+)\.(\d{6})$/.exec(formatted);
  if (match === null) {
    return formatted;
  }
  const trimmedFrac = match[2]!.replace(/0+$/, '');
  const displayFrac = trimmedFrac.length < 2 ? trimmedFrac.padEnd(2, '0') : trimmedFrac;
  return `${match[1]}.${displayFrac}`;
}

export function EvolutionLabTab(props: EvolutionLabTabProps) {
  function defaultDecisionReason(decision: ChangeDecisionDtoType): string {
    return `Governance ${decision} via Console v1.3`;
  }

  const {
    proposals,
    experiments,
    selectedExperimentId,
    experimentDetail,
    experimentReport,
    busyAction,
    guardBlocked = false,
    onValidationError,
    onSelectExperiment,
    onRefreshExperimentReport,
    onProposeChange,
    onDecideProposal,
  } = props;

  const ordinaryMutationDisabled = Boolean(busyAction) || Boolean(guardBlocked);

  // Propose Change form state (preserved on firewall denial / validation error)
  const [title, setTitle] = useState<string>('');
  const [slug, setSlug] = useState<string>('');
  const [baselineHash, setBaselineHash] = useState<string>('');
  const [touchedPathsCsv, setTouchedPathsCsv] = useState<string>('tools/news_deduper/dedupe_news.py');
  const [diffText, setDiffText] = useState<string>('');
  const [trafficCapBpsInput, setTrafficCapBpsInput] = useState<string>('1000');
  const [costCapInput, setCostCapInput] = useState<string>('500000');

  // Decide Proposal state per proposalId
  const [decisionByProposal, setDecisionByProposal] = useState<
    Record<string, ChangeDecisionDtoType>
  >({});
  const [baselineByProposal, setBaselineByProposal] = useState<Record<string, string>>({});
  const [reasonByProposal, setReasonByProposal] = useState<Record<string, string>>({});
  const [pendingDecideConfirm, setPendingDecideConfirm] = useState<{
    readonly proposalId: string;
    readonly title: string;
    readonly decision: 'REJECT' | 'REVOKE';
    readonly reason: string;
  } | null>(null);

  const resolvedExperimentId =
    selectedExperimentId.length > 0 &&
    experiments.some((exp) => exp.experimentId === selectedExperimentId)
      ? selectedExperimentId
      : (experiments[0]?.experimentId ?? '');

  const handleProposeSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    if (title.trim().length === 0 || slug.trim().length === 0) {
      onValidationError('Proposal title and targetCapabilitySlug are required.');
      return;
    }
    const parsedHash = parseSha256HexInput(baselineHash, 'baselineHash');
    if (!parsedHash.ok) {
      onValidationError(parsedHash.message);
      return;
    }
    const parsedCostCap = parseRequiredMicroUsdInput(costCapInput, 'costCapMicroUsd');
    if (!parsedCostCap.ok) {
      onValidationError(parsedCostCap.message);
      return;
    }
    const parsedTraffic = parseOptionalNonNegSafeIntInput(trafficCapBpsInput, 'trafficCapBps');
    if (!parsedTraffic.ok || parsedTraffic.value > 10_000) {
      onValidationError(
        parsedTraffic.ok
          ? 'trafficCapBps must be between 0 and 10000.'
          : parsedTraffic.message,
      );
      return;
    }

    const touchedPaths = splitCsvInput(touchedPathsCsv);
    const ok = await onProposeChange({
      title: title.trim(),
      targetCapabilitySlug: slug.trim(),
      baselineHash: parsedHash.value,
      touchedPaths,
      ...(diffText.trim().length > 0 ? { diffText } : {}),
      trafficCapBps: parsedTraffic.value,
      costCapMicroUsd: parsedCostCap.value,
    });
    if (ok) {
      setTitle('');
      setSlug('');
      setDiffText('');
    }
  };

  const handleDecideClick = async (proposal: ChangeProposalDto): Promise<void> => {
    const decision = decisionByProposal[proposal.proposalId] ?? 'PROMOTE';
    const currentHash = (baselineByProposal[proposal.proposalId] ?? proposal.baselineHash).trim();
    const reason = (
      reasonByProposal[proposal.proposalId] ?? defaultDecisionReason(decision)
    ).trim();
    if (reason.length === 0) {
      onValidationError('Decision reason must not be empty.');
      return;
    }
    if (decision === 'CANARY' || decision === 'PROMOTE') {
      const parsedHash = parseSha256HexInput(currentHash, 'currentBaselineHash');
      if (!parsedHash.ok) {
        onValidationError(parsedHash.message);
        return;
      }
      await onDecideProposal(proposal.proposalId, {
        decision,
        currentBaselineHash: parsedHash.value,
        reason,
      });
      return;
    }
    if (decision === 'REJECT' || decision === 'REVOKE') {
      setPendingDecideConfirm({
        proposalId: proposal.proposalId,
        title: proposal.title,
        decision,
        reason,
      });
      return;
    }
    await onDecideProposal(proposal.proposalId, {
      decision,
      reason,
    });
  };

  return (
    <div className="stack-col">
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Propose Evolution Change (Trusted Diff Firewall + 3-Domain SoD)
          </h2>
          <span className="pill pill-muted">{proposals.length} proposals</span>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '14px' }}
          onSubmit={(e) => void handleProposeSubmit(e)}
        >
          <label className="field field-wide">
            <span>Title</span>
            <input
              type="text"
              placeholder="Deterministic News Deduper"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>targetCapabilitySlug</span>
            <input
              type="text"
              placeholder="tools.news_deduper"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>baselineHash (64-hex SHA-256)</span>
            <input
              type="text"
              placeholder="64 lowercase hex chars"
              value={baselineHash}
              onChange={(e) => setBaselineHash(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>touchedPaths (CSV)</span>
            <input
              type="text"
              value={touchedPathsCsv}
              onChange={(e) => setTouchedPathsCsv(e.target.value)}
            />
          </label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
            <label className="field">
              <span>trafficCapBps</span>
              <input
                type="number"
                min={0}
                max={10000}
                value={trafficCapBpsInput}
                onChange={(e) => setTrafficCapBpsInput(e.target.value)}
              />
            </label>
            <span
              data-testid="evolution-traffic-cap-preview"
              style={{
                fontSize: '11px',
                color: 'var(--ds-text-secondary, #475569)',
                fontWeight: 500,
              }}
            >
              当前流量上限：{formatTrafficCapPreviewPercent(trafficCapBpsInput)}
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
            <label className="field">
              <span>Cost Cap (µUSD)</span>
              <input
                type="text"
                value={costCapInput}
                onChange={(e) => setCostCapInput(e.target.value)}
              />
            </label>
            <span
              data-testid="evolution-cost-cap-preview"
              style={{
                fontSize: '11px',
                color: 'var(--ds-text-secondary, #475569)',
                fontWeight: 500,
              }}
            >
              折合美元：{formatCostCapPreviewUsd(costCapInput)}
            </span>
          </div>
          <label className="field" style={{ flex: 1, minWidth: 'min(100%, 280px)' }}>
            <span>Unified Diff (Optional — inspected by Firewall)</span>
            <textarea
              rows={2}
              style={{ width: '100%', fontFamily: 'var(--mono)', fontSize: '12px' }}
              value={diffText}
              onChange={(e) => setDiffText(e.target.value)}
              placeholder="--- a/tools/... +++ b/tools/..."
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={ordinaryMutationDisabled}>
            Propose Change
          </button>
        </form>

        {proposals.length === 0 ? (
          <div className="empty-state">No evolution change proposals recorded yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Proposal &amp; Status</th>
                  <th>Baseline &amp; Touched Paths</th>
                  <th>R&amp;D / Eval / Cap Cost</th>
                  <th>SoD Principals</th>
                  <th>Governance Decide</th>
                </tr>
              </thead>
              <tbody>
                {proposals.map((prop) => {
                  const statusClass =
                    prop.status === 'ACTIVE'
                      ? 'pill-emerald'
                      : prop.status === 'REJECTED' || prop.status === 'QUARANTINED'
                        ? 'pill-crimson'
                        : prop.status === 'CANARY' || prop.status === 'EXPERIMENT'
                          ? 'pill-sky'
                          : 'pill-amber';
                  const decisionVal = decisionByProposal[prop.proposalId] ?? 'PROMOTE';
                  const baselineVal = baselineByProposal[prop.proposalId] ?? prop.baselineHash;
                  const reasonVal =
                    reasonByProposal[prop.proposalId] ?? defaultDecisionReason(decisionVal);

                  return (
                    <tr key={prop.proposalId}>
                      <td>
                        <div>
                          <strong>{prop.title}</strong>
                        </div>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {prop.targetCapabilitySlug} · {prop.proposalId.slice(0, 8)}
                        </div>
                        <div style={{ marginTop: '4px' }}>
                          <span className={`pill ${statusClass}`}>{prop.status}</span>{' '}
                          <span className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                            v{prop.version} · cap {formatBpsPercent(prop.trafficCapBps)}
                          </span>
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: '11px' }}>
                        <div>base: {prop.baselineHash.slice(0, 16)}…</div>
                        <div style={{ color: 'var(--muted)', marginTop: '2px' }}>
                          paths: {prop.touchedPaths.join(', ')}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: '12px' }}>
                        <div>R&amp;D: {formatMicroUsdString(prop.rdCostMicroUsd)}</div>
                        <div>Eval: {formatMicroUsdString(prop.evalCostMicroUsd)}</div>
                        <div style={{ color: 'var(--muted)' }}>
                          Cap: {formatMicroUsdString(prop.costCapMicroUsd)}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        <div>prop: {prop.proposerPrincipalId.slice(0, 8)}</div>
                        <div>impl: {prop.implementerPrincipalId?.slice(0, 8) ?? '—'}</div>
                        <div>eval: {prop.evaluatorPrincipalId?.slice(0, 8) ?? '—'}</div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                          <select
                            aria-label={`Decision for ${prop.title}`}
                            value={decisionVal}
                            onChange={(e) =>
                              setDecisionByProposal((prev) => ({
                                ...prev,
                                [prop.proposalId]: e.target.value as ChangeDecisionDtoType,
                              }))
                            }
                          >
                            {CHANGE_DECISIONS_LIST.map((d) => (
                              <option key={d} value={d}>
                                {d}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            style={{ width: '140px', fontFamily: 'var(--mono)', fontSize: '11px' }}
                            value={baselineVal}
                            onChange={(e) =>
                              setBaselineByProposal((prev) => ({
                                ...prev,
                                [prop.proposalId]: e.target.value,
                              }))
                            }
                            aria-label={`Baseline hash for ${prop.title}`}
                          />
                          <input
                            type="text"
                            style={{ width: '160px' }}
                            value={reasonVal}
                            onChange={(e) =>
                              setReasonByProposal((prev) => ({
                                ...prev,
                                [prop.proposalId]: e.target.value,
                              }))
                            }
                            aria-label={`Reason for ${prop.title}`}
                          />
                          <button
                            type="button"
                            className={`btn btn-sm ${
                              decisionVal === 'REJECT' || decisionVal === 'REVOKE'
                                ? 'btn-danger'
                                : 'btn-emerald'
                            }`}
                            disabled={ordinaryMutationDisabled}
                            onClick={() => void handleDecideClick(prop)}
                          >
                            Apply {decisionVal}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Controlled A/B/C Full-Cost Economics Proof (BigInt µUSD)
          </h2>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              aria-label="Select Experiment"
              value={resolvedExperimentId}
              onChange={(e) => onSelectExperiment(e.target.value)}
            >
              {experiments.length === 0 ? (
                <option value="">No experiments</option>
              ) : (
                experiments.map((exp) => (
                  <option key={exp.experimentId} value={exp.experimentId}>
                    {exp.name} ({exp.status})
                  </option>
                ))
              )}
            </select>
            {resolvedExperimentId.length > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busyAction}
                onClick={() => void onRefreshExperimentReport(resolvedExperimentId)}
              >
                Evaluate Report
              </button>
            )}
          </div>
        </div>

        {experiments.length === 0 ? (
          <div className="empty-state" data-testid="evolution-experiments-empty-guidance">
            暂无 A/B/C 实验：请通过已授权接口 POST /api/experiments 创建实验草稿（需提供 name、protocolHash、datasetRef、holdoutHash、rubricHash），并注册 BASELINE 与 VARIANT 实验组后再进行对比评估。
          </div>
        ) : (
          <>
            {experimentDetail !== null && (
              <div className="meta-row" style={{ marginBottom: '12px' }}>
                <span>
                  Status: <strong className="mono">{experimentDetail.experiment.status}</strong>
                </span>
                <span>
                  Dataset: <strong className="mono">{experimentDetail.experiment.datasetRef}</strong>
                </span>
                <span>
                  Max Regression:{' '}
                  <strong className="mono">
                    {formatBpsPercent(experimentDetail.experiment.maxAllowedRegressionBps)}
                  </strong>
                </span>
                <span>
                  Amortization Runs:{' '}
                  <strong className="mono">{experimentDetail.experiment.amortizationRuns}</strong>
                </span>
                <span>
                  Assignments:{' '}
                  <strong className="mono">{experimentDetail.totalAssignments}</strong> · Latest
                  Outcomes: <strong className="mono">{experimentDetail.totalLatestOutcomes}</strong>
                </span>
              </div>
            )}

            {experimentReport === null ? (
              <div className="empty-state">
                Select an experiment with frozen assignments (FROZEN / RUNNING / COMPLETED) and
                click Evaluate Report to view exact BigInt full-cost economics.
              </div>
            ) : (
              <div className="scroll-x">
                <table>
                  <thead>
                    <tr>
                      <th>Arm &amp; Role</th>
                      <th>Pass Rate (UNKNOWN in denom)</th>
                      <th>Cost Breakdown (Inf / Emb / Sbx / Retry / Verif / R&amp;D+Maint)</th>
                      <th>Total Full Cost</th>
                      <th>Unit Verified Value Cost</th>
                      <th>Net Savings</th>
                      <th>Avg Latency</th>
                      <th>Non-Inferiority</th>
                      <th>Promote Eligible</th>
                    </tr>
                  </thead>
                  <tbody>
                    {experimentReport.arms.map((arm) => {
                      const cmp = experimentReport.comparisons.find(
                        (c) => c.armCode === arm.armCode,
                      );
                      const amortizedCombined = (
                        BigInt(arm.amortizedRdMicroUsd) + BigInt(arm.amortizedMaintenanceMicroUsd)
                      ).toString();

                      return (
                        <tr key={arm.armCode}>
                          <td>
                            <strong className="mono">{arm.armCode}</strong>{' '}
                            <span
                              className={`pill ${
                                arm.role === 'BASELINE' ? 'pill-sky' : 'pill-violet'
                              }`}
                            >
                              {arm.role}
                            </span>
                          </td>
                          <td className="mono" style={{ fontSize: '12px' }}>
                            <div>
                              <strong>{formatBpsPercent(arm.passRateBps)}</strong>
                            </div>
                            <div style={{ color: 'var(--muted)' }}>
                              {arm.verifiedPassCount}P / {arm.failedCount}F / {arm.unknownCount}U (n=
                              {arm.sampleCount})
                            </div>
                          </td>
                          <td className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                            <div>
                              inf {formatMicroUsdString(arm.directInferenceMicroUsd)} · emb{' '}
                              {formatMicroUsdString(arm.embeddingMicroUsd)} · sbx{' '}
                              {formatMicroUsdString(arm.toolSandboxMicroUsd)}
                            </div>
                            <div>
                              retry {formatMicroUsdString(arm.retryFailureMicroUsd)} · ver{' '}
                              {formatMicroUsdString(arm.verificationMicroUsd)} · amort{' '}
                              {formatMicroUsdString(amortizedCombined)}
                            </div>
                          </td>
                          <td className="metric-v">
                            {formatMicroUsdString(arm.totalFullCostMicroUsd)}
                          </td>
                          <td className="metric-v">
                            {arm.unitVerifiedValueCostMicroUsd !== null
                              ? formatMicroUsdString(arm.unitVerifiedValueCostMicroUsd)
                              : 'N/A'}
                          </td>
                          <td className="metric-v">
                            {cmp !== undefined
                              ? formatMicroUsdString(cmp.netSavingsMicroUsd)
                              : '— (Baseline)'}
                          </td>
                          <td className="mono" style={{ fontSize: '12px' }}>
                            <div>{Math.round(arm.avgLatencyMs)} ms</div>
                            {cmp !== undefined && (
                              <div style={{ color: 'var(--muted)', fontSize: '11px' }}>
                                Δ {Math.round(cmp.latencyDeltaMs)} ms
                              </div>
                            )}
                          </td>
                          <td>
                            {cmp === undefined ? (
                              <span className="pill pill-muted">BASELINE</span>
                            ) : cmp.nonInferiorityPassed ? (
                              <span className="pill pill-emerald">PASS</span>
                            ) : (
                              <span className="pill pill-crimson">FAIL</span>
                            )}
                          </td>
                          <td>
                            {cmp === undefined ? (
                              <span className="pill pill-muted">CONTROL</span>
                            ) : cmp.promoteEligible ? (
                              <span className="pill pill-emerald">ELIGIBLE</span>
                            ) : (
                              <span className="pill pill-crimson">BLOCKED</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>

      <ConfirmDialog
        open={pendingDecideConfirm !== null}
        onClose={() => setPendingDecideConfirm(null)}
        onConfirm={() => {
          if (pendingDecideConfirm === null) {
            return;
          }
          const target = pendingDecideConfirm;
          setPendingDecideConfirm(null);
          void onDecideProposal(target.proposalId, {
            decision: target.decision,
            ...(target.decision === 'REVOKE' ? { revokeAction: 'REVOKE' } : {}),
            reason: target.reason,
          });
        }}
        title={
          pendingDecideConfirm?.decision === 'REVOKE'
            ? '确认永久吊销演化提案及能力（REVOKE）？'
            : '确认驳回演化提案（REJECT）？'
        }
        description={
          pendingDecideConfirm === null
            ? ''
            : pendingDecideConfirm.decision === 'REVOKE'
              ? `即将对提案「${pendingDecideConfirm.title}」执行 REVOKE（原因：${pendingDecideConfirm.reason}）。此操作将不可逆吊销关联能力与版本并阻断后续发布。`
              : `即将驳回演化提案「${pendingDecideConfirm.title}」（原因：${pendingDecideConfirm.reason}）。驳回后该提案将进入终态。`
        }
        confirmLabel={pendingDecideConfirm?.decision === 'REVOKE' ? '确认 REVOKE' : '确认 REJECT'}
        cancelLabel="取消"
        tone="danger"
        busy={busyAction}
      />
    </div>
  );
}
