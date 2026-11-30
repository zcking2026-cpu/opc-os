import { useEffect, useState, type FormEvent } from 'react';
import {
  ATTENTION_PRIORITIES_LIST,
  type AttentionInboxDto,
  type AttentionPriorityDto,
  type InitiativeMissionListEntryDto,
  type ScanProactiveUtcSlotResultDto,
} from '../api';
import {
  parseOptionalNonNegSafeIntInput,
  parseOptionalUuidInput,
  parsePositiveSafeIntInput,
  parseSha256HexInput,
  parseSilencePrioritiesInput,
  parseStrictIsoWithTzInput,
  type SilenceablePriorityDto,
} from '../form-utils';

export interface ProactiveAttentionTabProps {
  readonly missions: readonly InitiativeMissionListEntryDto[];
  readonly lastScanResult: ScanProactiveUtcSlotResultDto | null;
  readonly inbox: AttentionInboxDto | null;
  readonly defaultRecipientPrincipalId: string;
  readonly busyAction: boolean;
  readonly onValidationError: (message: string) => void;
  readonly onPublishPolicy: (input: {
    readonly goalRef: string;
    readonly triggerRef: string;
    readonly budgetRef: string;
    readonly approvalRef: string;
    readonly validFromIso: string;
    readonly validUntilIso: string;
    readonly anchorAtIso: string;
    readonly intervalSeconds: number;
    readonly graceSeconds: number;
    readonly misfirePolicy: 'LATEST' | 'SKIP';
    readonly maxPerWindow: number;
    readonly windowSeconds: number;
    readonly cooldownSeconds: number;
    readonly maxDepth: number;
  }) => Promise<boolean>;
  readonly onToggleMission: (
    missionId: string,
    input: {
      readonly expectedVersion: number;
      readonly enabled: boolean;
      readonly watermarkIso?: string;
    },
  ) => Promise<boolean>;
  readonly onScanMission: (
    missionId: string,
    input: {
      readonly nowIso?: string;
      readonly sourceDepth?: number;
      readonly budgetAvailable?: boolean;
    },
  ) => Promise<boolean>;
  readonly onBindTask: (
    missionId: string,
    input: {
      readonly occurrenceKey: string;
      readonly approvalRef: string;
      readonly title?: string;
    },
  ) => Promise<boolean>;
  readonly onEnqueueAttentionItem: (input: {
    readonly recipientPrincipalId: string;
    readonly category: string;
    readonly priority: AttentionPriorityDto;
    readonly decisionRef?: string;
    readonly paramsHash?: string;
    readonly dedupKey: string;
    readonly title: string;
    readonly deadlineIso?: string;
  }) => Promise<boolean>;
  readonly onUpdateSilencePolicy: (input: {
    readonly silencedPriorities: readonly string[];
    readonly digestBatchWindowSeconds?: number;
    readonly expectedVersion?: number;
  }) => Promise<boolean>;
  readonly onMarkAttentionItemState: (
    itemId: string,
    targetState: 'READ' | 'ACKNOWLEDGED' | 'DISMISSED',
    expectedVersion: number,
  ) => Promise<boolean>;
}

export function ProactiveAttentionTab(props: ProactiveAttentionTabProps) {
  const {
    missions,
    lastScanResult,
    inbox,
    defaultRecipientPrincipalId,
    busyAction,
    onValidationError,
    onPublishPolicy,
    onToggleMission,
    onScanMission,
    onBindTask,
    onEnqueueAttentionItem,
    onUpdateSilencePolicy,
    onMarkAttentionItemState,
  } = props;

  // Publish Initiative Policy form
  const [goalRef, setGoalRef] = useState<string>('goal:growth');
  const [triggerRef, setTriggerRef] = useState<string>('utc:hourly');
  const [budgetRef, setBudgetRef] = useState<string>('');
  const [approvalRef, setApprovalRef] = useState<string>('appr:proactive-1');
  const [validFromIso, setValidFromIso] = useState<string>(() => new Date().toISOString());
  const [validUntilIso, setValidUntilIso] = useState<string>(
    () => new Date(Date.now() + 24 * 3_600_000).toISOString(),
  );
  const [intervalSeconds, setIntervalSeconds] = useState<string>('3600');
  const [graceSeconds, setGraceSeconds] = useState<string>('600');
  const [misfirePolicy, setMisfirePolicy] = useState<'LATEST' | 'SKIP'>('LATEST');
  const [maxPerWindow, setMaxPerWindow] = useState<string>('1');
  const [windowSeconds, setWindowSeconds] = useState<string>('7200');
  const [cooldownSeconds, setCooldownSeconds] = useState<string>('1800');
  const [maxDepth, setMaxDepth] = useState<string>('2');

  // Manual UTC Scan controls per mission
  const [scanNowByMission, setScanNowByMission] = useState<Record<string, string>>({});
  const [bindApprovalByOcc, setBindApprovalByOcc] = useState<Record<string, string>>({});

  // Attention Silence Policy form
  const [silenceP1, setSilenceP1] = useState<boolean>(false);
  const [silenceP2, setSilenceP2] = useState<boolean>(false);
  const [silenceP3, setSilenceP3] = useState<boolean>(false);
  const [digestWindowInput, setDigestWindowInput] = useState<string>('900');
  const [silenceDirty, setSilenceDirty] = useState<boolean>(false);

  useEffect(() => {
    if (inbox === null || silenceDirty) {
      return;
    }
    const silenced = new Set<string>(inbox.preference.silencedPriorities);
    setSilenceP1(silenced.has('P1'));
    setSilenceP2(silenced.has('P2'));
    setSilenceP3(silenced.has('P3'));
    setDigestWindowInput(String(inbox.preference.digestBatchWindowSeconds));
  }, [inbox, silenceDirty]);

  // Enqueue Attention Item form
  const [attnRecipient, setAttnRecipient] = useState<string>(defaultRecipientPrincipalId);
  const [attnCategory, setAttnCategory] = useState<string>('approvals');
  const [attnPriority, setAttnPriority] = useState<AttentionPriorityDto>('P1');
  const [attnDedupKey, setAttnDedupKey] = useState<string>('');
  const [attnTitle, setAttnTitle] = useState<string>('');
  const [attnDecisionRef, setAttnDecisionRef] = useState<string>('');
  const [attnParamsHash, setAttnParamsHash] = useState<string>('');
  const [attnDeadlineIso, setAttnDeadlineIso] = useState<string>('');

  const handlePublishSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (
      goalRef.trim().length === 0 ||
      triggerRef.trim().length === 0 ||
      budgetRef.trim().length === 0 ||
      approvalRef.trim().length === 0
    ) {
      onValidationError('goalRef, triggerRef, budgetRef, and approvalRef are required.');
      return;
    }
    const parsedFrom = parseStrictIsoWithTzInput(validFromIso, 'validFromIso');
    if (!parsedFrom.ok) {
      onValidationError(parsedFrom.message);
      return;
    }
    const parsedUntil = parseStrictIsoWithTzInput(validUntilIso, 'validUntilIso');
    if (!parsedUntil.ok) {
      onValidationError(parsedUntil.message);
      return;
    }
    const parsedInterval = parsePositiveSafeIntInput(intervalSeconds, 'intervalSeconds');
    if (!parsedInterval.ok) {
      onValidationError(parsedInterval.message);
      return;
    }
    const parsedGrace = parseOptionalNonNegSafeIntInput(graceSeconds, 'graceSeconds');
    if (!parsedGrace.ok || parsedGrace.value >= parsedInterval.value) {
      onValidationError(
        parsedGrace.ok
          ? 'graceSeconds must be strictly less than intervalSeconds.'
          : parsedGrace.message,
      );
      return;
    }
    const parsedMaxWindow = parseOptionalNonNegSafeIntInput(maxPerWindow, 'maxPerWindow');
    const parsedWindowSec = parsePositiveSafeIntInput(windowSeconds, 'windowSeconds');
    const parsedCooldown = parseOptionalNonNegSafeIntInput(cooldownSeconds, 'cooldownSeconds');
    const parsedMaxDepth = parseOptionalNonNegSafeIntInput(maxDepth, 'maxDepth');
    if (
      !parsedMaxWindow.ok ||
      !parsedWindowSec.ok ||
      !parsedCooldown.ok ||
      !parsedMaxDepth.ok
    ) {
      onValidationError('Rate limit, window, cooldown, and maxDepth must be valid integers.');
      return;
    }

    const ok = await onPublishPolicy({
      goalRef: goalRef.trim(),
      triggerRef: triggerRef.trim(),
      budgetRef: budgetRef.trim(),
      approvalRef: approvalRef.trim(),
      validFromIso: parsedFrom.value,
      validUntilIso: parsedUntil.value,
      anchorAtIso: parsedFrom.value,
      intervalSeconds: parsedInterval.value,
      graceSeconds: parsedGrace.value,
      misfirePolicy,
      maxPerWindow: parsedMaxWindow.value,
      windowSeconds: parsedWindowSec.value,
      cooldownSeconds: parsedCooldown.value,
      maxDepth: parsedMaxDepth.value,
    });
    if (ok) {
      setApprovalRef('appr:proactive-next');
    }
  };

  const handleSilenceSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const chosen: SilenceablePriorityDto[] = [];
    if (silenceP1) chosen.push('P1');
    if (silenceP2) chosen.push('P2');
    if (silenceP3) chosen.push('P3');

    const validated = parseSilencePrioritiesInput(chosen);
    if (!validated.ok) {
      onValidationError(validated.message);
      return;
    }
    const parsedDigest = parseOptionalNonNegSafeIntInput(
      digestWindowInput,
      'digestBatchWindowSeconds',
    );
    if (!parsedDigest.ok) {
      onValidationError(parsedDigest.message);
      return;
    }
    const ok = await onUpdateSilencePolicy({
      silencedPriorities: validated.value,
      digestBatchWindowSeconds: parsedDigest.value,
      ...(inbox !== null ? { expectedVersion: inbox.preference.version } : {}),
    });
    if (ok) {
      setSilenceDirty(false);
    }
  };

  const handleEnqueueSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const targetRecipient = attnRecipient.trim() || defaultRecipientPrincipalId;
    const parsedRecip = parseOptionalUuidInput(targetRecipient, 'recipientPrincipalId');
    if (!parsedRecip.ok || parsedRecip.value === undefined) {
      onValidationError(parsedRecip.ok ? 'recipientPrincipalId is required.' : parsedRecip.message);
      return;
    }
    if (
      attnCategory.trim().length === 0 ||
      attnDedupKey.trim().length === 0 ||
      attnTitle.trim().length === 0
    ) {
      onValidationError('category, dedupKey, and title are required.');
      return;
    }
    let verifiedHash: string | undefined;
    if (attnParamsHash.trim().length > 0) {
      const parsedHash = parseSha256HexInput(attnParamsHash, 'paramsHash');
      if (!parsedHash.ok) {
        onValidationError(parsedHash.message);
        return;
      }
      verifiedHash = parsedHash.value;
    }
    let verifiedDeadline: string | undefined;
    if (attnDeadlineIso.trim().length > 0) {
      const parsedDl = parseStrictIsoWithTzInput(attnDeadlineIso, 'deadlineIso');
      if (!parsedDl.ok) {
        onValidationError(parsedDl.message);
        return;
      }
      verifiedDeadline = parsedDl.value;
    }

    const ok = await onEnqueueAttentionItem({
      recipientPrincipalId: parsedRecip.value,
      category: attnCategory.trim(),
      priority: attnPriority,
      ...(attnDecisionRef.trim().length > 0 ? { decisionRef: attnDecisionRef.trim() } : {}),
      ...(verifiedHash !== undefined ? { paramsHash: verifiedHash } : {}),
      dedupKey: attnDedupKey.trim(),
      title: attnTitle.trim(),
      ...(verifiedDeadline !== undefined ? { deadlineIso: verifiedDeadline } : {}),
    });
    if (ok) {
      setAttnDedupKey('');
      setAttnTitle('');
    }
  };

  const stopState = inbox?.stopProjectionState ?? 'UNKNOWN_OR_PENDING';
  const stopPillClass =
    stopState === 'STOPPED_VERIFIED'
      ? 'pill-emerald'
      : stopState === 'FENCED_RECONCILING'
        ? 'pill-amber'
        : 'pill-sky';

  return (
    <div className="stack-col">
      {/* Bounded Fixed-UTC Proactive Missions */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Bounded Fixed-UTC Proactive Missions (Zero Bursting · Explicit Task Binding)
          </h2>
          <span className="pill pill-muted">{missions.length} missions</span>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '14px' }}
          onSubmit={(e) => void handlePublishSubmit(e)}
        >
          <label className="field">
            <span>Goal Ref</span>
            <input type="text" value={goalRef} onChange={(e) => setGoalRef(e.target.value)} />
          </label>
          <label className="field">
            <span>Trigger Ref</span>
            <input
              type="text"
              value={triggerRef}
              onChange={(e) => setTriggerRef(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Budget Ref (Envelope/Acct)</span>
            <input
              type="text"
              placeholder="budget UUID or ref"
              value={budgetRef}
              onChange={(e) => setBudgetRef(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Approval Ref</span>
            <input
              type="text"
              value={approvalRef}
              onChange={(e) => setApprovalRef(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Valid From (UTC ISO)</span>
            <input
              type="text"
              value={validFromIso}
              onChange={(e) => setValidFromIso(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Valid Until (UTC ISO)</span>
            <input
              type="text"
              value={validUntilIso}
              onChange={(e) => setValidUntilIso(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Interval (s)</span>
            <input
              type="number"
              min={1}
              value={intervalSeconds}
              onChange={(e) => setIntervalSeconds(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Grace (s)</span>
            <input
              type="number"
              min={0}
              value={graceSeconds}
              onChange={(e) => setGraceSeconds(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Misfire</span>
            <select
              value={misfirePolicy}
              onChange={(e) => setMisfirePolicy(e.target.value as 'LATEST' | 'SKIP')}
            >
              <option value="LATEST">LATEST</option>
              <option value="SKIP">SKIP</option>
            </select>
          </label>
          <label className="field">
            <span>Max / Win</span>
            <input
              type="number"
              min={0}
              value={maxPerWindow}
              onChange={(e) => setMaxPerWindow(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Window (s)</span>
            <input
              type="number"
              min={1}
              value={windowSeconds}
              onChange={(e) => setWindowSeconds(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Cooldown (s)</span>
            <input
              type="number"
              min={0}
              value={cooldownSeconds}
              onChange={(e) => setCooldownSeconds(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Max Depth</span>
            <input
              type="number"
              min={0}
              value={maxDepth}
              onChange={(e) => setMaxDepth(e.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={busyAction}>
            Publish Policy
          </button>
        </form>

        {lastScanResult !== null && (
          <div className="banner-info" style={{ marginBottom: '12px' }}>
            Last UTC Scan: outcome <strong className="mono">{lastScanResult.outcome}</strong> ·
            skippedCount <strong className="mono">{lastScanResult.skippedCount}</strong> · slot{' '}
            <strong className="mono">{lastScanResult.selectedSlotIso ?? 'none'}</strong>
          </div>
        )}

        {missions.length === 0 ? (
          <div className="empty-state">No proactive missions published yet.</div>
        ) : (
          <div className="ledger-list">
            {missions.map((m) => {
              const nowInput = scanNowByMission[m.head.missionId] ?? '';
              return (
                <div key={m.head.missionId} className="ledger-card">
                  <div className="ledger-top">
                    <div>
                      <strong className="mono">{m.activePolicy?.goalRef ?? m.head.missionId}</strong>{' '}
                      <span
                        className={`pill ${m.head.enabled ? 'pill-emerald' : 'pill-muted'}`}
                      >
                        {m.head.enabled ? 'ENABLED' : 'DISABLED'}
                      </span>{' '}
                      <span className="pill pill-muted">
                        rev {m.head.revision} · v{m.head.version}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyAction}
                        onClick={() =>
                          void onToggleMission(m.head.missionId, {
                            expectedVersion: m.head.version,
                            enabled: !m.head.enabled,
                          })
                        }
                      >
                        {m.head.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <input
                        type="text"
                        placeholder="Optional nowIso (UTC)"
                        style={{ width: '190px', fontFamily: 'var(--mono)', fontSize: '11px' }}
                        value={nowInput}
                        onChange={(e) =>
                          setScanNowByMission((prev) => ({
                            ...prev,
                            [m.head.missionId]: e.target.value,
                          }))
                        }
                      />
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busyAction}
                        onClick={() => {
                          let validNow: string | undefined;
                          if (nowInput.trim().length > 0) {
                            const parsed = parseStrictIsoWithTzInput(nowInput, 'nowIso');
                            if (!parsed.ok) {
                              onValidationError(parsed.message);
                              return;
                            }
                            validNow = parsed.value;
                          }
                          void onScanMission(m.head.missionId, {
                            ...(validNow !== undefined ? { nowIso: validNow } : {}),
                          });
                        }}
                      >
                        Scan UTC Slot
                      </button>
                    </div>
                  </div>
                  <div className="meta-row" style={{ marginBottom: '8px' }}>
                    <span>
                      Mission: <span className="mono">{m.head.missionId}</span>
                    </span>
                    <span>
                      Watermark: <strong className="mono">{m.head.scanWatermarkIso}</strong>
                    </span>
                    {m.activePolicy !== null && (
                      <span>
                        Interval: <strong className="mono">{m.activePolicy.intervalSeconds}s</strong>{' '}
                        · Misfire: <strong className="mono">{m.activePolicy.misfirePolicy}</strong>
                      </span>
                    )}
                  </div>

                  {m.recentOccurrences.length > 0 && (
                    <div className="steps-sublist">
                      {m.recentOccurrences.map((occ) => {
                        const bound = m.taskBindings.find(
                          (b) => b.occurrenceKey === occ.occurrenceKey,
                        );
                        const occId = `${m.head.missionId}:${occ.occurrenceKey}`;
                        const apprVal = bindApprovalByOcc[occId] ?? 'appr:bind-task-1';
                        return (
                          <div key={occ.occurrenceKey} className="step-row">
                            <div>
                              <span
                                className={`pill ${
                                  occ.outcome === 'PROPOSAL_CANDIDATE_ONLY'
                                    ? 'pill-sky'
                                    : 'pill-amber'
                                }`}
                              >
                                {occ.outcome}
                              </span>{' '}
                              <span className="mono">{occ.occurrenceKey}</span> · skipped{' '}
                              <strong className="mono">{occ.skippedCount}</strong>
                            </div>
                            {bound !== undefined ? (
                              <span className="pill pill-emerald">
                                TASK BOUND: {bound.taskId.slice(0, 8)}
                              </span>
                            ) : occ.outcome === 'PROPOSAL_CANDIDATE_ONLY' ? (
                              <div style={{ display: 'flex', gap: '6px' }}>
                                <input
                                  type="text"
                                  style={{ width: '130px' }}
                                  value={apprVal}
                                  onChange={(e) =>
                                    setBindApprovalByOcc((prev) => ({
                                      ...prev,
                                      [occId]: e.target.value,
                                    }))
                                  }
                                />
                                <button
                                  type="button"
                                  className="btn btn-sm btn-emerald"
                                  disabled={busyAction}
                                  onClick={() => {
                                    const cleanApprovalRef = apprVal.trim();
                                    if (cleanApprovalRef.length === 0) {
                                      onValidationError(
                                        'approvalRef is required to bind a proactive occurrence to a task.',
                                      );
                                      return;
                                    }
                                    void onBindTask(m.head.missionId, {
                                      occurrenceKey: occ.occurrenceKey,
                                      approvalRef: cleanApprovalRef,
                                      title: `Proactive Task ${occ.occurrenceKey}`,
                                    });
                                  }}
                                >
                                  Bind Task (Approve)
                                </button>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Founder Attention Inbox & Critical Alert Immunity */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Founder Attention Inbox (Display-Only Grouping · sent != read != acknowledged != approved)
          </h2>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <span className={`pill ${stopPillClass}`}>stopProjection: {stopState}</span>
            {inbox !== null && (
              <span className="pill pill-muted">{inbox.silencedCount} silenced</span>
            )}
          </div>
        </div>

        <div className="banner-warn" style={{ marginBottom: '12px' }}>
          Critical Alert Immunity: <strong>P0</strong> alerts can NEVER be silenced. Marking an item{' '}
          <code>READ</code>, <code>ACKNOWLEDGED</code>, or <code>DISMISSED</code> updates attention
          state only and <strong>NEVER approves</strong> any underlying action or commitment.
        </div>

        {inbox !== null && (
          <div className="meta-row" style={{ marginBottom: '12px' }}>
            <span>
              Active Leases:{' '}
              <strong className="mono">{inbox.stopProjection.activeLeaseCount}</strong>
            </span>
            <span>
              In-Flight Actions:{' '}
              <strong className="mono">{inbox.stopProjection.inFlightActionCount}</strong>
            </span>
            <span>
              UNKNOWN Actions:{' '}
              <strong className="mono">{inbox.stopProjection.unknownActionCount}</strong>
            </span>
            <span>
              Current Silenced:{' '}
              <strong className="mono">
                {inbox.preference.silencedPriorities.length > 0
                  ? inbox.preference.silencedPriorities.join(', ')
                  : 'none'}
              </strong>{' '}
              (v{inbox.preference.version})
            </span>
          </div>
        )}

        <div className="two-col" style={{ marginBottom: '14px' }}>
          <form
            className="inline-form"
            style={{ borderTop: 'none', paddingTop: 0 }}
            onSubmit={(e) => void handleSilenceSubmit(e)}
          >
            <span className="pill pill-crimson">P0 LOCKED (IMMUNE)</span>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={silenceP1}
                onChange={(e) => {
                  setSilenceDirty(true);
                  setSilenceP1(e.target.checked);
                }}
              />
              Silence P1
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={silenceP2}
                onChange={(e) => {
                  setSilenceDirty(true);
                  setSilenceP2(e.target.checked);
                }}
              />
              Silence P2
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={silenceP3}
                onChange={(e) => {
                  setSilenceDirty(true);
                  setSilenceP3(e.target.checked);
                }}
              />
              Silence P3
            </label>
            <label className="field">
              <span>Digest Window (s)</span>
              <input
                type="number"
                min={0}
                value={digestWindowInput}
                onChange={(e) => {
                  setSilenceDirty(true);
                  setDigestWindowInput(e.target.value);
                }}
              />
            </label>
            <button type="submit" className="btn btn-sm btn-primary" disabled={busyAction}>
              Update Silence Policy
            </button>
          </form>

          <form
            className="inline-form"
            style={{ borderTop: 'none', paddingTop: 0 }}
            onSubmit={(e) => void handleEnqueueSubmit(e)}
          >
            <label className="field field-wide">
              <span>Recipient UUID</span>
              <input
                type="text"
                value={attnRecipient}
                onChange={(e) => setAttnRecipient(e.target.value)}
                placeholder={defaultRecipientPrincipalId}
              />
            </label>
            <label className="field">
              <span>Category</span>
              <input
                type="text"
                value={attnCategory}
                onChange={(e) => setAttnCategory(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Priority</span>
              <select
                value={attnPriority}
                onChange={(e) => setAttnPriority(e.target.value as AttentionPriorityDto)}
              >
                {ATTENTION_PRIORITIES_LIST.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Dedup Key</span>
              <input
                type="text"
                placeholder="appr:001"
                value={attnDedupKey}
                onChange={(e) => setAttnDedupKey(e.target.value)}
              />
            </label>
            <label className="field field-wide">
              <span>Title</span>
              <input
                type="text"
                placeholder="Approve Payout..."
                value={attnTitle}
                onChange={(e) => setAttnTitle(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Decision Ref (Opt)</span>
              <input
                type="text"
                value={attnDecisionRef}
                onChange={(e) => setAttnDecisionRef(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Params Hash (Opt)</span>
              <input
                type="text"
                value={attnParamsHash}
                onChange={(e) => setAttnParamsHash(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Deadline ISO (Opt)</span>
              <input
                type="text"
                value={attnDeadlineIso}
                onChange={(e) => setAttnDeadlineIso(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-sm btn-primary" disabled={busyAction}>
              Enqueue Item
            </button>
          </form>
        </div>

        {inbox === null || inbox.displayGroups.length === 0 ? (
          <div className="empty-state">No active attention items in inbox.</div>
        ) : (
          <div className="ledger-list">
            {inbox.displayGroups.map((group) => (
              <div key={`${group.recipientPrincipalId}:${group.category}`} className="ledger-card">
                <div className="ledger-top">
                  <div>
                    <strong className="mono">{group.category}</strong>{' '}
                    <span
                      className={`pill ${
                        group.hasCriticalP0 ? 'pill-crimson' : 'pill-amber'
                      }`}
                    >
                      {group.highestPriority}
                    </span>{' '}
                    <span className="pill pill-muted">
                      {group.itemCount} items · {group.distinctApprovalCount} distinct approvals
                    </span>
                  </div>
                </div>
                <div className="steps-sublist">
                  {group.items.map((gItem) => {
                    const fullItem = inbox.items.find((i) => i.itemId === gItem.id);
                    const ver = fullItem?.version ?? 1;
                    return (
                      <div key={gItem.id} className="step-row">
                        <div>
                          <span
                            className={`pill ${
                              gItem.priority === 'P0' ? 'pill-crimson' : 'pill-sky'
                            }`}
                          >
                            {gItem.priority}
                          </span>{' '}
                          <strong>{gItem.title}</strong>{' '}
                          <span className="pill pill-muted">{gItem.status}</span>
                          <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                            id: {gItem.id.slice(0, 8)} · ref: {gItem.decisionRef ?? '—'} · hash:{' '}
                            {gItem.paramsHash.slice(0, 12)}… · dl: {gItem.deadlineIso ?? '—'}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          {gItem.status === 'OPEN' && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyAction}
                              onClick={() =>
                                void onMarkAttentionItemState(gItem.id, 'READ', ver)
                              }
                            >
                              Mark READ
                            </button>
                          )}
                          {(gItem.status === 'OPEN' || gItem.status === 'READ') && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busyAction}
                              onClick={() =>
                                void onMarkAttentionItemState(gItem.id, 'ACKNOWLEDGED', ver)
                              }
                            >
                              Acknowledge (No Auto-Approve)
                            </button>
                          )}
                          {gItem.status !== 'DISMISSED' && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyAction}
                              onClick={() =>
                                void onMarkAttentionItemState(gItem.id, 'DISMISSED', ver)
                              }
                            >
                              Dismiss
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
