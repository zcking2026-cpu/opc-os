import { useState, type FormEvent } from 'react';
import {
  DR_RECONCILIATION_FEEDS_LIST,
  type ArtifactGcPlanResultDto,
  type BackupSnapshotDto,
  type OfflineReplayDebugResultDto,
  type RecentTaskDto,
  type RecoveryDrillDto,
  type ReplayTraceCallDto,
  type TaskDto,
} from '../api';
import { useWorkspaceData } from '../app/providers/WorkspaceDataProvider';
import { ConfirmDialog } from '../design-system/components';
import {
  parseJsonTraceCallsInput,
  parseOptionalNonNegSafeIntInput,
  parseOptionalUuidInput,
  parsePositiveSafeIntInput,
  parseStrictIsoWithTzInput,
  splitCsvInput,
} from '../form-utils';

export type ReplayRecentTaskOption =
  | RecentTaskDto
  | Pick<TaskDto, 'taskId' | 'title' | 'status' | 'createdAt' | 'completedAt'>;

function sortTasksNewestFirst<T extends { readonly taskId: string; readonly createdAt: string }>(
  items: readonly T[],
): readonly T[] {
  return [...items].sort((a, b) => {
    const aMs = Date.parse(a.createdAt);
    const bMs = Date.parse(b.createdAt);
    const aValid = Number.isFinite(aMs);
    const bValid = Number.isFinite(bMs);
    if (aValid && bValid && bMs !== aMs) {
      return bMs - aMs;
    }
    if (aValid !== bValid) {
      return bValid ? 1 : -1;
    }
    if (b.createdAt !== a.createdAt) {
      return b.createdAt.localeCompare(a.createdAt);
    }
    return b.taskId.localeCompare(a.taskId);
  });
}

export interface ReplayDrTabProps {
  readonly replayResult: OfflineReplayDebugResultDto | null;
  readonly backups: readonly BackupSnapshotDto[];
  readonly drills: readonly RecoveryDrillDto[];
  readonly gcPlanResult: ArtifactGcPlanResultDto | null;
  readonly recentTasks?: readonly ReplayRecentTaskOption[] | undefined;
  readonly busyAction: boolean;
  readonly guardBlocked?: boolean | undefined;
  readonly guardUncertain?: boolean | undefined;
  readonly onValidationError: (message: string) => void;
  readonly onRunReplay: (input: {
    readonly mode: 'INSPECT' | 'OFFLINE_REPLAY';
    readonly fromIso?: string;
    readonly eventCutoffIso?: string;
    readonly limit?: number;
    readonly breakpoint?: {
      readonly point: 'BEFORE_ADMISSION' | 'AFTER_CHECKPOINT';
      readonly checkpointVerified?: boolean;
    };
    readonly expectedFixtureCalls?: readonly ReplayTraceCallDto[];
  }) => Promise<boolean>;
  readonly onCreateBackup: (logicalIdPrefix?: string) => Promise<boolean>;
  readonly onExecuteDrill: (input: {
    readonly backupSnapshotId: string;
    readonly externalAnchorEpoch: number;
    readonly reconciliationInventoryRef: string;
    readonly approvalRef?: string;
    readonly fenceOldSite?: boolean;
  }) => Promise<boolean>;
  readonly onEvaluateGcPlan: (input: {
    readonly policyAllowed?: boolean;
    readonly deleteIdentityFenced?: boolean;
    readonly heldArtifactIds?: readonly string[];
    readonly limit?: number;
  }) => Promise<boolean>;
}

export function ReplayDrTab(props: ReplayDrTabProps) {
  const {
    replayResult,
    backups,
    drills,
    gcPlanResult,
    recentTasks,
    busyAction,
    guardBlocked: _guardBlocked = false,
    guardUncertain = false,
    onValidationError,
    onRunReplay,
    onCreateBackup,
    onExecuteDrill,
    onEvaluateGcPlan,
  } = props;

  const { overview } = useWorkspaceData();
  const availableRecentTasks: readonly ReplayRecentTaskOption[] =
    recentTasks !== undefined
      ? recentTasks.slice(0, 12)
      : overview?.recentTasks !== undefined
        ? overview.recentTasks.slice(0, 12)
        : sortTasksNewestFirst(overview?.tasks ?? []).slice(0, 12);

  // Replay / GC are read-only; Backup & DR Drill remain available while company is STOPPED.
  const drControlDisabled = Boolean(busyAction) || Boolean(guardUncertain);

  // Replay Debugger form
  const [selectedRecentTaskId, setSelectedRecentTaskId] = useState<string>('');
  const [replayMode, setReplayMode] = useState<'INSPECT' | 'OFFLINE_REPLAY'>('OFFLINE_REPLAY');
  const [replayFromIso, setReplayFromIso] = useState<string>('');
  const [replayCutoffIso, setReplayCutoffIso] = useState<string>('');
  const [replayLimit, setReplayLimit] = useState<string>('100');
  const [useBreakpoint, setUseBreakpoint] = useState<boolean>(false);
  const [breakpointPoint, setBreakpointPoint] = useState<'BEFORE_ADMISSION' | 'AFTER_CHECKPOINT'>(
    'AFTER_CHECKPOINT',
  );
  const [checkpointVerified, setCheckpointVerified] = useState<boolean>(true);
  const [expectedFixtureJson, setExpectedFixtureJson] = useState<string>('');

  // Backup & DR Drill forms
  const [backupPrefix, setBackupPrefix] = useState<string>('backup-manifest');
  const [drillBackupId, setDrillBackupId] = useState<string>('');
  const [drillAnchorEpoch, setDrillAnchorEpoch] = useState<string>('1');
  const [drillInventoryRef, setDrillInventoryRef] = useState<string>('dr:inv-console-001');
  const [drillApprovalRef, setDrillApprovalRef] = useState<string>('appr:dr-console-001');
  const [drillFenceOldSite, setDrillFenceOldSite] = useState<boolean>(true);

  // Artifact GC Plan form
  const [gcPolicyAllowed, setGcPolicyAllowed] = useState<boolean>(true);
  const [gcDeleteFenced, setGcDeleteFenced] = useState<boolean>(true);
  const [gcHeldIdsCsv, setGcHeldIdsCsv] = useState<string>('');
  const [pendingDrillConfirm, setPendingDrillConfirm] = useState<{
    readonly backupSnapshotId: string;
    readonly externalAnchorEpoch: number;
    readonly reconciliationInventoryRef: string;
    readonly approvalRef?: string;
    readonly fenceOldSite: boolean;
  } | null>(null);

  const resolvedBackupId =
    drillBackupId.length > 0 && backups.some((b) => b.snapshotId === drillBackupId)
      ? drillBackupId
      : (backups[0]?.snapshotId ?? '');
  const hasAvailableBackup = backups.length > 0 && resolvedBackupId.length > 0;
  const drDrillDisabled = drControlDisabled || !hasAvailableBackup;

  const selectedRecentTask =
    selectedRecentTaskId.length > 0
      ? availableRecentTasks.find((t) => t.taskId === selectedRecentTaskId) ?? null
      : null;

  const handleSelectRecentTask = (taskId: string): void => {
    setSelectedRecentTaskId(taskId);
    const matched = availableRecentTasks.find((t) => t.taskId === taskId);
    if (matched === undefined) {
      return;
    }
    const createdMs = Date.parse(matched.createdAt);
    if (Number.isFinite(createdMs)) {
      setReplayFromIso(new Date(createdMs).toISOString());
    }
    if (matched.completedAt !== null) {
      const completedMs = Date.parse(matched.completedAt);
      if (Number.isFinite(completedMs)) {
        setReplayCutoffIso(new Date(completedMs).toISOString());
        return;
      }
    }
    setReplayCutoffIso('');
  };

  const handleRunReplaySubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    let validFrom: string | undefined;
    if (replayFromIso.trim().length > 0) {
      const parsed = parseStrictIsoWithTzInput(replayFromIso, 'fromIso');
      if (!parsed.ok) {
        onValidationError(parsed.message);
        return;
      }
      validFrom = parsed.value;
    }
    let validCutoff: string | undefined;
    if (replayCutoffIso.trim().length > 0) {
      const parsed = parseStrictIsoWithTzInput(replayCutoffIso, 'eventCutoffIso');
      if (!parsed.ok) {
        onValidationError(parsed.message);
        return;
      }
      validCutoff = parsed.value;
    }
    const parsedLimit = parsePositiveSafeIntInput(replayLimit, 'limit');
    if (!parsedLimit.ok || parsedLimit.value > 5000) {
      onValidationError(
        parsedLimit.ok ? 'Replay limit must be between 1 and 5000.' : parsedLimit.message,
      );
      return;
    }
    const parsedFixture = parseJsonTraceCallsInput(expectedFixtureJson, 'Expected Fixture Calls');
    if (!parsedFixture.ok) {
      onValidationError(parsedFixture.message);
      return;
    }

    await onRunReplay({
      mode: replayMode,
      ...(validFrom !== undefined ? { fromIso: validFrom } : {}),
      ...(validCutoff !== undefined ? { eventCutoffIso: validCutoff } : {}),
      limit: parsedLimit.value,
      ...(useBreakpoint
        ? { breakpoint: { point: breakpointPoint, checkpointVerified } }
        : {}),
      ...(parsedFixture.value !== undefined
        ? { expectedFixtureCalls: parsedFixture.value }
        : {}),
    });
  };

  const handleDrillSubmit = (e: FormEvent): void => {
    e.preventDefault();
    const parsedBackup = parseOptionalUuidInput(resolvedBackupId, 'backupSnapshotId');
    if (!parsedBackup.ok || parsedBackup.value === undefined) {
      onValidationError(
        parsedBackup.ok ? 'Create or select a backupSnapshotId first.' : parsedBackup.message,
      );
      return;
    }
    const parsedAnchor = parseOptionalNonNegSafeIntInput(
      drillAnchorEpoch,
      'externalAnchorEpoch',
    );
    if (!parsedAnchor.ok) {
      onValidationError(parsedAnchor.message);
      return;
    }
    if (drillInventoryRef.trim().length === 0) {
      onValidationError('reconciliationInventoryRef is required.');
      return;
    }

    setPendingDrillConfirm({
      backupSnapshotId: parsedBackup.value,
      externalAnchorEpoch: parsedAnchor.value,
      reconciliationInventoryRef: drillInventoryRef.trim(),
      ...(drillApprovalRef.trim().length > 0 ? { approvalRef: drillApprovalRef.trim() } : {}),
      fenceOldSite: drillFenceOldSite,
    });
  };

  const handleGcSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const heldParts = splitCsvInput(gcHeldIdsCsv);
    for (const heldId of heldParts) {
      const check = parseOptionalUuidInput(heldId, 'heldArtifactId');
      if (!check.ok) {
        onValidationError(check.message);
        return;
      }
    }
    await onEvaluateGcPlan({
      policyAllowed: gcPolicyAllowed,
      deleteIdentityFenced: gcDeleteFenced,
      ...(heldParts.length > 0 ? { heldArtifactIds: heldParts } : {}),
    });
  };

  return (
    <div className="stack-col">
      {/* Offline Deterministic Replay Debugger */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Offline Deterministic Replay Debugger (Zero Production Writes · Read-Only)
          </h2>
          {replayResult !== null && (
            <span
              className={`pill ${
                replayResult.valid && !replayResult.diverged ? 'pill-emerald' : 'pill-crimson'
              }`}
            >
              {replayResult.diverged ? 'DIVERGED' : replayResult.valid ? 'VERIFIED' : 'BLOCKED'}
            </span>
          )}
        </div>

        <div
          data-testid="replay-recent-task-helper"
          className="ledger-card"
          style={{
            marginBottom: '12px',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'flex-end',
            gap: '12px',
          }}
        >
          <label className="field field-wide" style={{ flex: '1 1 260px', minWidth: 0 }}>
            <span>选择近期任务（快速定位回放窗口）</span>
            <select
              aria-label="选择近期任务"
              style={{ width: '100%' }}
              value={selectedRecentTaskId}
              onChange={(e) => handleSelectRecentTask(e.target.value)}
            >
              {availableRecentTasks.length === 0 ? (
                <option value="">暂无近期任务</option>
              ) : (
                <>
                  <option value="">选择近期任务以自动填充 From / Cutoff ISO…</option>
                  {availableRecentTasks.map((t) => (
                    <option key={t.taskId} value={t.taskId}>
                      {t.title} ({t.status}) · {t.taskId.slice(0, 8)}
                    </option>
                  ))}
                </>
              )}
            </select>
          </label>
          <div
            style={{
              flex: '1 1 260px',
              minWidth: 0,
              fontSize: '12px',
              color: 'var(--ds-text-secondary, #475569)',
              lineHeight: 1.5,
            }}
          >
            {selectedRecentTask !== null ? (
              <>
                已定位任务 <strong className="mono">{selectedRecentTask.taskId}</strong>
                （已自动填充起始 UTC 时间窗口，可按需微调 From / Cutoff ISO 后执行只读回放）。
              </>
            ) : availableRecentTasks.length > 0 ? (
              '从下拉列表选择近期任务即可自动填充回放起止时间窗口，无需手动查找任务 ID 或 UTC 时间戳。'
            ) : (
              '暂无近期任务：可先在「执行与运行态」创建任务，或直接填写下方 From ISO / Cutoff ISO 运行只读回放。'
            )}
          </div>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '12px' }}
          onSubmit={(e) => void handleRunReplaySubmit(e)}
        >
          <label className="field">
            <span>Mode</span>
            <select
              value={replayMode}
              onChange={(e) => setReplayMode(e.target.value as 'INSPECT' | 'OFFLINE_REPLAY')}
            >
              <option value="OFFLINE_REPLAY">OFFLINE_REPLAY</option>
              <option value="INSPECT">INSPECT</option>
            </select>
          </label>
          <label className="field field-wide">
            <span>From ISO (Opt)</span>
            <input
              type="text"
              placeholder="2026-12-01T00:00:00Z"
              value={replayFromIso}
              onChange={(e) => setReplayFromIso(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Cutoff ISO (Opt)</span>
            <input
              type="text"
              placeholder="2026-12-01T23:59:59Z"
              value={replayCutoffIso}
              onChange={(e) => setReplayCutoffIso(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Limit</span>
            <input
              type="number"
              min={1}
              max={5000}
              value={replayLimit}
              onChange={(e) => setReplayLimit(e.target.value)}
            />
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={useBreakpoint}
              onChange={(e) => setUseBreakpoint(e.target.checked)}
            />
            Breakpoint Check
          </label>
          {useBreakpoint && (
            <>
              <label className="field">
                <span>Point</span>
                <select
                  value={breakpointPoint}
                  onChange={(e) =>
                    setBreakpointPoint(
                      e.target.value as 'BEFORE_ADMISSION' | 'AFTER_CHECKPOINT',
                    )
                  }
                >
                  <option value="AFTER_CHECKPOINT">AFTER_CHECKPOINT</option>
                  <option value="BEFORE_ADMISSION">BEFORE_ADMISSION</option>
                </select>
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={checkpointVerified}
                  onChange={(e) => setCheckpointVerified(e.target.checked)}
                />
                checkpointVerified
              </label>
            </>
          )}
          <label className="field" style={{ flex: 1, minWidth: 'min(100%, 280px)' }}>
            <span>Expected Fixture Calls JSON (Optional)</span>
            <textarea
              rows={2}
              style={{ width: '100%', fontFamily: 'var(--mono)', fontSize: '11px' }}
              value={expectedFixtureJson}
              onChange={(e) => setExpectedFixtureJson(e.target.value)}
              placeholder='[{"tick":1,"key":"...","operation":"...","target":"...","requestHash":"...","outcome":"OBSERVED"}]'
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={busyAction}>
            Run Offline Replay
          </button>
        </form>

        {replayResult !== null && (
          <div className="ledger-card">
            <div className="meta-row" style={{ marginBottom: '8px' }}>
              <span>
                zeroProductionWritesVerified:{' '}
                <strong className="mono" style={{ color: 'var(--emerald)' }}>
                  {String(replayResult.zeroProductionWritesVerified)}
                </strong>
              </span>
              <span>
                commercialPromotionAllowed:{' '}
                <strong className="mono">{String(replayResult.commercialPromotionAllowed)}</strong>
              </span>
              <span>
                envelopeConservationOk:{' '}
                <strong className="mono">{String(replayResult.envelopeConservationOk)}</strong>
              </span>
              <span>
                commercialFactDigestsOk:{' '}
                <strong className="mono">{String(replayResult.commercialFactDigestsOk)}</strong>
              </span>
              <span>
                diverged: <strong className="mono">{String(replayResult.diverged)}</strong>
                {replayResult.divergenceReason !== null && ` (${replayResult.divergenceReason})`}
              </span>
              <span>
                Checked Receipts:{' '}
                <strong className="mono">{replayResult.checkedReceiptCount}</strong> · Verified:{' '}
                <strong className="mono">{replayResult.verifiedCount}</strong>
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  setExpectedFixtureJson(JSON.stringify(replayResult.observedCalls, null, 2))
                }
              >
                Use Observed as Expected Fixture
              </button>
            </div>
            {replayResult.blockingReasons.length > 0 && (
              <div className="banner-warn" style={{ marginBottom: '8px' }}>
                Blocking Reasons: {replayResult.blockingReasons.join(', ')}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Verified Backups & recovery_epoch DR Drills */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Verified Backups &amp; recovery_epoch Disaster Recovery Drills (6-Feed + 7-Guard)
          </h2>
          <span className="pill pill-muted">
            {backups.length} backups · {drills.length} drills
          </span>
        </div>

        <div className="two-col" style={{ marginBottom: '14px' }}>
          <form
            className="inline-form"
            style={{ borderTop: 'none', paddingTop: 0 }}
            onSubmit={(e) => {
              e.preventDefault();
              void onCreateBackup(backupPrefix);
            }}
          >
            <label className="field field-wide">
              <span>Manifest Logical Prefix</span>
              <input
                type="text"
                value={backupPrefix}
                onChange={(e) => setBackupPrefix(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={drControlDisabled}>
              Create Verified Backup
            </button>
          </form>

          <form
            className="inline-form"
            style={{ borderTop: 'none', paddingTop: 0 }}
            onSubmit={handleDrillSubmit}
          >
            <label className="field field-wide">
              <span>Backup Snapshot</span>
              <select
                aria-label="Backup Snapshot"
                value={resolvedBackupId}
                onChange={(e) => setDrillBackupId(e.target.value)}
              >
                {backups.length === 0 ? (
                  <option value="">No backups</option>
                ) : (
                  backups.map((b) => (
                    <option key={b.snapshotId} value={b.snapshotId}>
                      {b.snapshotId.slice(0, 8)} (recEpoch {b.recoveryEpochAtBackup}, {b.artifactCount} arts)
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className="field">
              <span>External Anchor Epoch</span>
              <input
                type="number"
                min={0}
                value={drillAnchorEpoch}
                onChange={(e) => setDrillAnchorEpoch(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Inventory Ref</span>
              <input
                type="text"
                value={drillInventoryRef}
                onChange={(e) => setDrillInventoryRef(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Approval Ref</span>
              <input
                type="text"
                value={drillApprovalRef}
                onChange={(e) => setDrillApprovalRef(e.target.value)}
              />
            </label>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                flex: '1 1 260px',
                minWidth: 0,
              }}
            >
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={drillFenceOldSite}
                  onChange={(e) => setDrillFenceOldSite(e.target.checked)}
                />
                Fence Old Site
              </label>
              <span
                data-testid="dr-fence-old-site-warning"
                style={{
                  fontSize: '12px',
                  color: 'var(--ds-danger-text, #b91c1c)',
                  lineHeight: 1.45,
                }}
              >
                高风险：勾选后将永久隔离旧站点以防脑裂，演练前请确认最新快照已就绪
              </span>
            </div>
            <button type="submit" className="btn btn-danger" disabled={drDrillDisabled}>
              Execute DR Drill
            </button>
            {!hasAvailableBackup && (
              <div
                className="banner-warn"
                role="status"
                data-testid="dr-drill-no-backup-hint"
                style={{ width: '100%' }}
              >
                请先创建快照备份，再执行灾难恢复演练。
              </div>
            )}
          </form>
        </div>

        {backups.length > 0 && (
          <div className="scroll-x" style={{ marginBottom: '14px' }}>
            <table>
              <thead>
                <tr>
                  <th>Backup Snapshot</th>
                  <th>Epochs at Backup</th>
                  <th>Artifacts</th>
                  <th>Manifest SHA-256</th>
                </tr>
              </thead>
              <tbody>
                {backups.map((b) => (
                  <tr key={b.snapshotId}>
                    <td className="mono">{b.snapshotId}</td>
                    <td className="mono">
                      stop {b.stopEpochAtBackup} · recovery {b.recoveryEpochAtBackup}
                    </td>
                    <td className="mono">{b.artifactCount}</td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {b.manifestSha256.slice(0, 24)}…
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {drills.length === 0 ? (
          <div className="empty-state">No DR recovery drills executed yet.</div>
        ) : (
          <div className="ledger-list">
            {drills.map((d) => (
              <div key={d.drillId} className="ledger-card">
                <div className="ledger-top">
                  <div>
                    <span
                      className={`pill ${
                        d.verdict === 'REARM_CANDIDATE' ? 'pill-emerald' : 'pill-crimson'
                      }`}
                    >
                      {d.verdict}
                    </span>{' '}
                    <strong className="mono">{d.drillId.slice(0, 8)}</strong> · recoveryEpoch{' '}
                    <strong className="mono">
                      {d.priorRecoveryEpoch} → {d.newRecoveryEpoch}
                    </strong>{' '}
                    (anchor {d.externalAnchorEpoch})
                  </div>
                  <div className="mono" style={{ fontSize: '12px', color: 'var(--muted)' }}>
                    RPO: <strong>{d.rpoMs} ms</strong> · RTO: <strong>{d.rtoMs} ms</strong>
                  </div>
                </div>
                <div className="meta-row" style={{ marginBottom: '8px' }}>
                  <span>
                    Inventory Ref: <strong className="mono">{d.reconciliationInventoryRef}</strong>
                  </span>
                  <span>
                    Fenced Leases: <strong className="mono">{d.revokedLeaseCount}</strong> ·
                    Revoked Agent Tokens:{' '}
                    <strong className="mono">{d.revokedAgentTokenCount}</strong>
                  </span>
                  <span>
                    Verified Artifacts: <strong className="mono">{d.verifiedArtifactCount}</strong>
                  </span>
                  <span>
                    UNKNOWN Dispatches:{' '}
                    <strong className="mono">{d.unresolvedUnknownDispatchCount}</strong>
                  </span>
                </div>
                <div className="chip-row" style={{ marginBottom: '8px' }}>
                  {DR_RECONCILIATION_FEEDS_LIST.map((feed) => {
                    const detail = d.feedReconciliation[feed];
                    return (
                      <span
                        key={feed}
                        className={`pill ${detail.reconciled ? 'pill-emerald' : 'pill-crimson'}`}
                      >
                        {feed}: {detail.reconciled ? 'OK' : 'UNRECONCILED'}
                      </span>
                    );
                  })}
                </div>
                {d.blockingReasons.length > 0 && (
                  <div className="banner-warn">
                    Blocking Reasons: {d.blockingReasons.join(', ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Two-Phase Artifact GC Plan */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Two-Phase Artifact GC Verifier (STR-01 Reference &amp; Backup Protection)
          </h2>
          {gcPlanResult !== null && (
            <span className="pill pill-muted">
              {gcPlanResult.deleteCandidateCount} delete candidates · {gcPlanResult.blockedCount}{' '}
              blocked
            </span>
          )}
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '12px' }}
          onSubmit={(e) => void handleGcSubmit(e)}
        >
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={gcPolicyAllowed}
              onChange={(e) => setGcPolicyAllowed(e.target.checked)}
            />
            policyAllowed
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={gcDeleteFenced}
              onChange={(e) => setGcDeleteFenced(e.target.checked)}
            />
            deleteIdentityFenced
          </label>
          <label className="field field-wide">
            <span>Held Artifact IDs (UUID CSV)</span>
            <input
              type="text"
              placeholder="optional UUIDs under legal hold"
              value={gcHeldIdsCsv}
              onChange={(e) => setGcHeldIdsCsv(e.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={busyAction}>
            Evaluate GC Plan (Read-Only)
          </button>
        </form>

        {gcPlanResult !== null && (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Logical ID</th>
                  <th>Decision</th>
                  <th>Ref Count &amp; Backup Dep</th>
                  <th>Blocking Reasons</th>
                </tr>
              </thead>
              <tbody>
                {gcPlanResult.candidates.map((c) => (
                  <tr key={c.artifactVersionId}>
                    <td>
                      <strong className="mono">{c.logicalId}</strong> v{c.version}
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {c.artifactVersionId.slice(0, 8)} · {c.storageRef}
                      </div>
                    </td>
                    <td>
                      <span
                        className={`pill ${
                          c.decision === 'DELETE_CANDIDATE' ? 'pill-amber' : 'pill-emerald'
                        }`}
                      >
                        {c.decision}
                      </span>
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>
                      refs: {c.refCount} · backupDep: {String(c.backupDependency)} · held:{' '}
                      {String(c.held)}
                    </td>
                    <td className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                      {c.blockingReasons.length > 0 ? c.blockingReasons.join(', ') : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={pendingDrillConfirm !== null}
        onClose={() => setPendingDrillConfirm(null)}
        onConfirm={() => {
          if (pendingDrillConfirm === null) {
            return;
          }
          const target = pendingDrillConfirm;
          setPendingDrillConfirm(null);
          void onExecuteDrill(target);
        }}
        title={
          pendingDrillConfirm?.fenceOldSite
            ? '确认执行灾难恢复演练并永久隔离旧站点？'
            : '确认执行灾难恢复演练（DR Drill）？'
        }
        description={
          pendingDrillConfirm !== null
            ? `${
                pendingDrillConfirm.fenceOldSite
                  ? '高风险警告：已勾选 Fence Old Site，演练将永久吊销旧站点租约与智能体凭证以防止脑裂（不可逆）。'
                  : '即将基于所选快照执行灾难恢复演练并推进恢复纪元。'
              } 快照：${pendingDrillConfirm.backupSnapshotId.slice(0, 8)} · 外部锚点纪元：${pendingDrillConfirm.externalAnchorEpoch} · 清单引用：${pendingDrillConfirm.reconciliationInventoryRef}`
            : ''
        }
        confirmLabel="确认执行 DR Drill"
        cancelLabel="取消"
        tone="danger"
        busy={busyAction}
      />
    </div>
  );
}
