import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  OpcApiError,
  approvePendingAction,
  createTaskApi,
  fetchOverview,
  fetchPendingApprovals,
  fetchRecentEvents,
  formatMicroUsdString,
  rearmCompanyApi,
  stopCompanyApi,
  transitionTaskApi,
  updateQuotaPolicy,
  verifyStepApi,
  type OutboxEventDto,
  type OverviewDto,
  type PendingApprovalDto,
} from './api';

const TOKEN_STORAGE_KEY = 'opc_founder_token';

type ConnectionStatus = 'disconnected' | 'loading' | 'connected' | 'unauthorized' | 'error';

function isAbortException(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function parseQuotaInput(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

export function App() {
  const [tokenInput, setTokenInput] = useState<string>(
    () => window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? '',
  );
  const [activeToken, setActiveToken] = useState<string>(
    () => window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? '',
  );
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(() =>
    window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ? 'loading' : 'disconnected',
  );
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true);
  const [overview, setOverview] = useState<OverviewDto | null>(null);
  const [approvals, setApprovals] = useState<readonly PendingApprovalDto[]>([]);
  const [events, setEvents] = useState<readonly OutboxEventDto[]>([]);
  const [errorBanner, setErrorBanner] = useState<{ code: string; message: string } | null>(null);
  const [busyAction, setBusyAction] = useState<boolean>(false);

  // Emergency Stop / Rearm modal state
  const [controlModal, setControlModal] = useState<'stop' | 'rearm' | null>(null);
  const [stopReason, setStopReason] = useState<string>('operator_emergency_stop');
  const [rearmApprovalRef, setRearmApprovalRef] = useState<string>('');

  // Inline Quota form state
  const [maxAgentsInput, setMaxAgentsInput] = useState<string>('');
  const [maxRequestsInput, setMaxRequestsInput] = useState<string>('');
  const [maxQueuedInput, setMaxQueuedInput] = useState<string>('');
  const [maxWaitMsInput, setMaxWaitMsInput] = useState<string>('');
  const [quotaDirty, setQuotaDirty] = useState<boolean>(false);
  const quotaDirtyRef = useRef<boolean>(false);
  const requestSeqRef = useRef<number>(0);
  const activeAbortRef = useRef<AbortController | null>(null);
  const activeTokenRef = useRef<string>(activeToken);

  const setQuotaDirtyFlag = useCallback((dirty: boolean): void => {
    quotaDirtyRef.current = dirty;
    setQuotaDirty(dirty);
  }, []);

  // Quick Task Create state
  const [taskTitleInput, setTaskTitleInput] = useState<string>('');
  const [taskGoalInput, setTaskGoalInput] = useState<string>('');
  const [taskStepKeyInput, setTaskStepKeyInput] = useState<string>('step-1');
  const [taskTierInput, setTaskTierInput] = useState<'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5'>('T0');

  const handleApiError = useCallback((err: unknown): void => {
    if (err instanceof OpcApiError) {
      setErrorBanner({ code: err.code, message: err.message });
      if (err.status === 401) {
        setConnectionStatus('unauthorized');
      }
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    setErrorBanner({ code: 'CLIENT_ERROR', message: msg });
  }, []);

  const refreshAll = useCallback(
    async (tokenToUse: string): Promise<void> => {
      const reqId = ++requestSeqRef.current;
      activeAbortRef.current?.abort();
      if (tokenToUse.trim().length === 0) {
        activeAbortRef.current = null;
        setConnectionStatus('disconnected');
        return;
      }
      const controller = new AbortController();
      activeAbortRef.current = controller;

      setConnectionStatus((prev) => (prev === 'connected' ? 'connected' : 'loading'));
      try {
        const [ov, pending] = await Promise.all([
          fetchOverview(tokenToUse, controller.signal),
          fetchPendingApprovals(tokenToUse, controller.signal),
        ]);
        if (
          reqId !== requestSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenToUse
        ) {
          return;
        }
        const latestSeq = BigInt(ov.guard.eventSeq);
        const startSeq = latestSeq > 50n ? (latestSeq - 50n).toString() : '0';
        const recent = await fetchRecentEvents(tokenToUse, 50, startSeq, controller.signal);
        if (
          reqId !== requestSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenToUse
        ) {
          return;
        }
        setOverview(ov);
        setApprovals(pending);
        setEvents([...recent].reverse());
        if (!quotaDirtyRef.current) {
          setMaxAgentsInput(String(ov.quota.maxAgents));
          setMaxRequestsInput(String(ov.quota.maxRequests));
          setMaxQueuedInput(String(ov.quota.maxQueued));
          setMaxWaitMsInput(String(ov.quota.maxWaitMs));
        }
        setConnectionStatus('connected');
      } catch (err: unknown) {
        if (
          reqId !== requestSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenToUse ||
          isAbortException(err)
        ) {
          return;
        }
        handleApiError(err);
        if (!(err instanceof OpcApiError && err.status === 401)) {
          setConnectionStatus('error');
        }
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
      }
    },
    [handleApiError],
  );

  useEffect(() => {
    activeTokenRef.current = activeToken;
    if (activeToken.trim().length > 0) {
      void refreshAll(activeToken);
    }
    return () => {
      requestSeqRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, [activeToken, refreshAll]);

  useEffect(() => {
    if (!autoRefresh || activeToken.trim().length === 0) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshAll(activeToken);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, activeToken, refreshAll]);

  const handleConnect = (e: FormEvent): void => {
    e.preventDefault();
    const trimmed = tokenInput.trim();
    if (trimmed.length === 0) {
      return;
    }
    setErrorBanner(null);
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
    if (trimmed === activeToken) {
      void refreshAll(trimmed);
      return;
    }
    requestSeqRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    activeTokenRef.current = trimmed;
    setQuotaDirtyFlag(false);
    setOverview(null);
    setApprovals([]);
    setEvents([]);
    setConnectionStatus('loading');
    setActiveToken(trimmed);
  };

  const handleDisconnect = (): void => {
    requestSeqRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    activeTokenRef.current = '';
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    setQuotaDirtyFlag(false);
    setMaxAgentsInput('');
    setMaxRequestsInput('');
    setMaxQueuedInput('');
    setMaxWaitMsInput('');
    setControlModal(null);
    setActiveToken('');
    setTokenInput('');
    setOverview(null);
    setApprovals([]);
    setEvents([]);
    setErrorBanner(null);
    setConnectionStatus('disconnected');
  };

  const runMutation = useCallback(
    async (fn: (token: string) => Promise<void>): Promise<void> => {
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0) {
        return;
      }
      setBusyAction(true);
      setErrorBanner(null);
      try {
        await fn(tokenForRequest);
        if (activeTokenRef.current !== tokenForRequest) {
          return;
        }
        await refreshAll(tokenForRequest);
      } catch (err: unknown) {
        if (activeTokenRef.current === tokenForRequest) {
          handleApiError(err);
        }
      } finally {
        setBusyAction(false);
      }
    },
    [handleApiError, refreshAll],
  );

  const handleQuotaSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (overview === null || activeToken.length === 0) {
      return;
    }
    const maxAgents = parseQuotaInput(maxAgentsInput);
    const maxRequests = parseQuotaInput(maxRequestsInput);
    const maxQueued = parseQuotaInput(maxQueuedInput);
    const maxWaitMs = parseQuotaInput(maxWaitMsInput);
    if (maxAgents === null || maxRequests === null || maxQueued === null || maxWaitMs === null) {
      setErrorBanner({
        code: 'VALIDATION_ERROR',
        message: 'All quota fields (maxAgents, maxRequests, maxQueued, maxWaitMs) must be non-empty safe non-negative integers.',
      });
      return;
    }

    const expectedVersion = overview.quota.version;
    await runMutation(async (tokenForRequest) => {
      await updateQuotaPolicy(tokenForRequest, {
        expectedVersion,
        maxAgents,
        maxRequests,
        maxQueued,
        maxWaitMs,
      });
      if (activeTokenRef.current === tokenForRequest) {
        setQuotaDirtyFlag(false);
      }
    });
  };

  const handleApprove = async (item: PendingApprovalDto): Promise<void> => {
    await runMutation(async (tokenForRequest) => {
      await approvePendingAction(
        tokenForRequest,
        item.approvalId,
        item.paramsHash,
        'Approved via Founder Console v0.1',
      );
    });
  };

  const handleStopConfirm = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    await runMutation(async (tokenForRequest) => {
      await stopCompanyApi(tokenForRequest, stopReason);
      if (activeTokenRef.current === tokenForRequest) {
        setControlModal(null);
      }
    });
  };

  const handleRearmConfirm = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (overview === null) {
      return;
    }
    const expectedStopEpoch = overview.guard.stopEpoch;
    await runMutation(async (tokenForRequest) => {
      await rearmCompanyApi(tokenForRequest, expectedStopEpoch, rearmApprovalRef);
      if (activeTokenRef.current === tokenForRequest) {
        setControlModal(null);
        setRearmApprovalRef('');
      }
    });
  };

  const handleCreateTask = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (taskTitleInput.trim().length === 0) {
      return;
    }
    await runMutation(async (tokenForRequest) => {
      await createTaskApi(tokenForRequest, {
        title: taskTitleInput.trim(),
        goal: taskGoalInput.trim(),
        stepKey: taskStepKeyInput.trim() || 'step-1',
        executionTier: taskTierInput,
      });
      if (activeTokenRef.current === tokenForRequest) {
        setTaskTitleInput('');
        setTaskGoalInput('');
      }
    });
  };

  const handleTransitionTask = async (
    taskId: string,
    targetStatus: string,
    expectedVersion: number,
  ): Promise<void> => {
    await runMutation(async (tokenForRequest) => {
      await transitionTaskApi(tokenForRequest, taskId, targetStatus, expectedVersion);
    });
  };

  const handleVerifyStep = async (stepId: string, verdict: 'PASS' | 'FAIL'): Promise<void> => {
    await runMutation(async (tokenForRequest) => {
      await verifyStepApi(
        tokenForRequest,
        stepId,
        verdict,
        `console:verify:${verdict.toLowerCase()}`,
      );
    });
  };

  const statusPillClass =
    connectionStatus === 'connected'
      ? 'pill-emerald'
      : connectionStatus === 'unauthorized' || connectionStatus === 'error'
        ? 'pill-crimson'
        : connectionStatus === 'loading'
          ? 'pill-sky'
          : 'pill-muted';

  return (
    <div className="app-shell">
      <header className="panel auth-bar">
        <div className="brand-group">
          <div>
            <div className="brand-title">OPC OS — Founder Console v0.1</div>
            <div className="brand-sub">Deterministic Kernel Control Plane</div>
          </div>
          <span className={`pill ${statusPillClass}`}>{connectionStatus}</span>
        </div>

        <form className="auth-controls" onSubmit={handleConnect}>
          <input
            type="password"
            className="token-input"
            placeholder="Bearer token (opc_tok_...)"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            aria-label="Bearer token"
          />
          <button type="submit" className="btn btn-primary" disabled={busyAction}>
            Connect
          </button>
          {activeToken.length > 0 && (
            <>
              <button
                type="button"
                className="btn"
                onClick={() => void refreshAll(activeToken)}
                disabled={busyAction}
              >
                Refresh
              </button>
              <label style={{ fontSize: '12px', color: 'var(--muted)', display: 'flex', gap: '4px', alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={autoRefresh}
                  onChange={(e) => setAutoRefresh(e.target.checked)}
                />
                Live (5s)
              </label>
              <button type="button" className="btn" onClick={handleDisconnect}>
                Disconnect
              </button>
            </>
          )}
        </form>
      </header>

      {errorBanner !== null && (
        <div className="error-banner" role="alert">
          <div>
            <span className="error-code">{errorBanner.code}</span>
            <span>{errorBanner.message}</span>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setErrorBanner(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {overview === null ? (
        <section className="panel">
          <p className="empty-state">
            Enter a valid founder or operator bearer token (stored in sessionStorage) to inspect
            company state, quota counters, budget ledger, pending approvals, tasks, and outbox
            events.
          </p>
        </section>
      ) : (
        <>
          <section className="panel company-header">
            <div>
              <h1 className="company-title">
                <span>{overview.company.name}</span>
                <span
                  className={`pill ${
                    overview.guard.stopped ? 'pill-crimson' : 'pill-emerald'
                  }`}
                >
                  {overview.guard.stopped ? 'STOPPED' : 'ACTIVE'}
                </span>
                {overview.quota.overLimit && (
                  <span className="pill pill-amber">OVER LIMIT</span>
                )}
              </h1>
              <div className="meta-row">
                <span>
                  Company: <span className="mono">{overview.company.companyId}</span>
                </span>
                <span>
                  stopEpoch: <strong className="mono tabular">{overview.guard.stopEpoch}</strong>
                </span>
                <span>
                  recoveryEpoch:{' '}
                  <strong className="mono tabular">{overview.guard.recoveryEpoch}</strong>
                </span>
                <span>
                  eventSeq: <strong className="mono tabular">{overview.guard.eventSeq}</strong>
                </span>
                <span>
                  Pending Approvals:{' '}
                  <strong className="mono tabular">{overview.pendingApprovalsCount}</strong>
                </span>
              </div>
            </div>

            <div>
              {overview.guard.stopped ? (
                <button
                  type="button"
                  className="btn btn-emerald"
                  onClick={() => setControlModal('rearm')}
                  disabled={busyAction}
                >
                  REARM COMPANY
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => setControlModal('stop')}
                  disabled={busyAction}
                >
                  EMERGENCY STOP
                </button>
              )}
            </div>
          </section>

          <section className="panel">
            <div className="section-header">
              <h2 className="section-title">Quota &amp; Concurrency (4 Separated Counters)</h2>
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                {quotaDirty && <span className="pill pill-amber">Unsaved edits</span>}
                <span className="pill pill-muted">Policy v{overview.quota.version}</span>
              </div>
            </div>

            <div className="quota-grid">
              <div className="stat-card">
                <div className="stat-label">
                  <span>Agent Headcount</span>
                  {overview.quota.headcountOverLimit && (
                    <span className="pill pill-amber">OVER LIMIT</span>
                  )}
                </div>
                <div className="stat-value">
                  {overview.quota.headcount} / {overview.quota.maxAgents}
                </div>
                <div className="stat-sub">Non-retired agent principals</div>
              </div>

              <div className="stat-card">
                <div className="stat-label">
                  <span>Distinct Running Agents</span>
                </div>
                <div className="stat-value">{overview.quota.runningDistinctAgents}</div>
                <div className="stat-sub">Active non-fenced step leases</div>
              </div>

              <div className="stat-card">
                <div className="stat-label">
                  <span>Active Gateway Slots</span>
                  {overview.quota.requestsOverLimit && (
                    <span className="pill pill-amber">OVER LIMIT</span>
                  )}
                </div>
                <div className="stat-value">
                  {overview.quota.occupiedSlots} / {overview.quota.maxRequests}
                </div>
                <div className="stat-sub">RESERVED | HANDOFF_MARKED | UNKNOWN</div>
              </div>

              <div className="stat-card">
                <div className="stat-label">
                  <span>Queued Waiters</span>
                </div>
                <div className="stat-value">
                  {overview.quota.queuedCount} / {overview.quota.maxQueued}
                </div>
                <div className="stat-sub">maxWaitMs: {overview.quota.maxWaitMs} ms</div>
              </div>
            </div>

            <form className="inline-form" onSubmit={(e) => void handleQuotaSubmit(e)}>
              <label className="field">
                <span>maxAgents</span>
                <input
                  type="number"
                  min={0}
                  value={maxAgentsInput}
                  onChange={(e) => {
                    setMaxAgentsInput(e.target.value);
                    setQuotaDirtyFlag(true);
                  }}
                />
              </label>
              <label className="field">
                <span>maxRequests</span>
                <input
                  type="number"
                  min={0}
                  value={maxRequestsInput}
                  onChange={(e) => {
                    setMaxRequestsInput(e.target.value);
                    setQuotaDirtyFlag(true);
                  }}
                />
              </label>
              <label className="field">
                <span>maxQueued</span>
                <input
                  type="number"
                  min={0}
                  value={maxQueuedInput}
                  onChange={(e) => {
                    setMaxQueuedInput(e.target.value);
                    setQuotaDirtyFlag(true);
                  }}
                />
              </label>
              <label className="field">
                <span>maxWaitMs</span>
                <input
                  type="number"
                  min={0}
                  value={maxWaitMsInput}
                  onChange={(e) => {
                    setMaxWaitMsInput(e.target.value);
                    setQuotaDirtyFlag(true);
                  }}
                />
              </label>
              <button type="submit" className="btn btn-primary" disabled={busyAction}>
                Update Quota (CAS v{overview.quota.version})
              </button>
            </form>
          </section>

          <div className="two-col">
            <section className="panel">
              <div className="section-header">
                <h2 className="section-title">Budget Ledger (Exact Micro-USD)</h2>
                <span className="pill pill-muted">
                  {overview.budgets.accounts.length} acct · {overview.budgets.envelopes.length} env
                </span>
              </div>

              <div className="ledger-list">
                {overview.budgets.accounts.map((acct) => (
                  <div key={acct.accountId} className="ledger-card">
                    <div className="ledger-top">
                      <div>
                        <strong>{acct.name}</strong>{' '}
                        <span className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {acct.accountId.slice(0, 8)}
                        </span>
                      </div>
                      {acct.frozen && <span className="pill pill-crimson">FROZEN</span>}
                    </div>
                    <div className="ledger-metrics">
                      <div>
                        <div className="metric-k">Total Cap</div>
                        <div className="metric-v">
                          {formatMicroUsdString(acct.totalCapMicroUsd)}
                        </div>
                      </div>
                      <div>
                        <div className="metric-k">Allocated</div>
                        <div className="metric-v">
                          {formatMicroUsdString(acct.allocatedMicroUsd)}
                        </div>
                      </div>
                      <div>
                        <div className="metric-k">Available</div>
                        <div className="metric-v">
                          {formatMicroUsdString(acct.availableMicroUsd)}
                        </div>
                      </div>
                      <div>
                        <div className="metric-k">Net Overspend</div>
                        <div className="metric-v">
                          {formatMicroUsdString(acct.totalNetOverspendMicroUsd)}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}

                {overview.budgets.envelopes.map((env) => (
                  <div key={env.envelopeId} className="ledger-card">
                    <div className="ledger-top">
                      <div>
                        <strong>{env.label ?? 'Envelope'}</strong>{' '}
                        <span className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {env.envelopeId.slice(0, 8)}
                        </span>
                      </div>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        {env.frozen && <span className="pill pill-crimson">FROZEN</span>}
                        {env.closed && <span className="pill pill-muted">CLOSED</span>}
                      </div>
                    </div>
                    <div className="ledger-metrics">
                      <div>
                        <div className="metric-k">Cap</div>
                        <div className="metric-v">{formatMicroUsdString(env.capMicroUsd)}</div>
                      </div>
                      <div>
                        <div className="metric-k">Free</div>
                        <div className="metric-v">{formatMicroUsdString(env.freeMicroUsd)}</div>
                      </div>
                      <div>
                        <div className="metric-k">Delegated</div>
                        <div className="metric-v">
                          {formatMicroUsdString(env.delegatedMicroUsd)}
                        </div>
                      </div>
                      <div>
                        <div className="metric-k">Held</div>
                        <div className="metric-v">{formatMicroUsdString(env.heldMicroUsd)}</div>
                      </div>
                      <div>
                        <div className="metric-k">Risk</div>
                        <div className="metric-v">{formatMicroUsdString(env.riskMicroUsd)}</div>
                      </div>
                      <div>
                        <div className="metric-k">Actual</div>
                        <div className="metric-v">{formatMicroUsdString(env.actualMicroUsd)}</div>
                      </div>
                      <div>
                        <div className="metric-k">Net Overspend</div>
                        <div className="metric-v">
                          {formatMicroUsdString(env.netOverspendMicroUsd)}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="panel">
              <div className="section-header">
                <h2 className="section-title">Pending Action Approvals (SoD Enforced)</h2>
                <span className={`pill ${approvals.length > 0 ? 'pill-amber' : 'pill-muted'}`}>
                  {approvals.length} pending
                </span>
              </div>

              {approvals.length === 0 ? (
                <div className="empty-state">No pending approvals.</div>
              ) : (
                <div className="ledger-list">
                  {approvals.map((item) => (
                    <div key={item.approvalId} className="approval-card">
                      <div className="ledger-top">
                        <div>
                          <strong className="mono">{item.capabilityRef}</strong>{' '}
                          <span className="pill pill-amber">PENDING</span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-emerald btn-sm"
                          disabled={busyAction}
                          onClick={() => void handleApprove(item)}
                        >
                          Approve
                        </button>
                      </div>
                      <div className="meta-row">
                        <span>
                          Target: <strong className="mono">{item.targetRef}</strong>
                        </span>
                        <span>
                          Est. Cost:{' '}
                          <strong className="mono">
                            {formatMicroUsdString(item.estimatedCostMicroUsd)}
                          </strong>
                        </span>
                      </div>
                      <div className="meta-row">
                        <span>
                          Requester: <span className="mono">{item.requesterPrincipalId}</span>
                        </span>
                        <span>
                          Expires: <span className="mono">{item.expiresAt}</span>
                        </span>
                      </div>
                      <div>
                        <div className="metric-k" style={{ marginBottom: '2px' }}>
                          params_hash (RFC 8785 SHA-256)
                        </div>
                        <div className="hash-box">{item.paramsHash}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <section className="panel">
            <div className="section-header">
              <h2 className="section-title">Tasks &amp; Steps</h2>
              <span className="pill pill-muted">{overview.tasks.length} tasks</span>
            </div>

            <form
              className="inline-form"
              style={{ borderTop: 'none', paddingTop: 0, marginBottom: '14px' }}
              onSubmit={(e) => void handleCreateTask(e)}
            >
              <label className="field field-wide">
                <span>Task Title</span>
                <input
                  type="text"
                  placeholder="Create task title..."
                  value={taskTitleInput}
                  onChange={(e) => setTaskTitleInput(e.target.value)}
                />
              </label>
              <label className="field field-wide">
                <span>Goal</span>
                <input
                  type="text"
                  placeholder="Optional goal..."
                  value={taskGoalInput}
                  onChange={(e) => setTaskGoalInput(e.target.value)}
                />
              </label>
              <label className="field">
                <span>Step Key</span>
                <input
                  type="text"
                  value={taskStepKeyInput}
                  onChange={(e) => setTaskStepKeyInput(e.target.value)}
                />
              </label>
              <label className="field">
                <span>Tier</span>
                <select
                  value={taskTierInput}
                  onChange={(e) =>
                    setTaskTierInput(
                      e.target.value as 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5',
                    )
                  }
                >
                  <option value="T0">T0</option>
                  <option value="T1">T1</option>
                  <option value="T2">T2</option>
                  <option value="T3">T3</option>
                  <option value="T4">T4</option>
                  <option value="T5">T5</option>
                </select>
              </label>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busyAction || taskTitleInput.trim().length === 0}
              >
                Create Task
              </button>
            </form>

            {overview.tasks.length === 0 ? (
              <div className="empty-state">No tasks created yet.</div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Task</th>
                    <th>Status</th>
                    <th>Steps</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.tasks.map((task) => (
                    <tr key={task.taskId}>
                      <td>
                        <div>
                          <strong>{task.title}</strong>
                        </div>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {task.taskId} · v{task.version}
                        </div>
                      </td>
                      <td>
                        <span className="pill pill-sky">{task.status}</span>
                      </td>
                      <td>
                        <div className="steps-sublist">
                          {task.steps.map((step) => (
                            <div key={step.stepId} className="step-row">
                              <div>
                                <strong className="mono">{step.stepKey}</strong> ({step.executionTier}
                                ) · <span className="pill pill-muted">{step.status}</span> · epoch{' '}
                                <span className="mono">{step.epoch}</span> · retries{' '}
                                <span className="mono">
                                  {step.retryCount}/{step.maxRetries}
                                </span>
                              </div>
                              {step.status === 'VERIFYING' && (
                                <div style={{ display: 'flex', gap: '6px' }}>
                                  <button
                                    type="button"
                                    className="btn btn-emerald btn-sm"
                                    disabled={busyAction}
                                    onClick={() => void handleVerifyStep(step.stepId, 'PASS')}
                                  >
                                    Verify PASS
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-danger btn-sm"
                                    disabled={busyAction}
                                    onClick={() => void handleVerifyStep(step.stepId, 'FAIL')}
                                  >
                                    Verify FAIL
                                  </button>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </td>
                      <td>
                        {task.status === 'DRAFT' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={busyAction}
                            onClick={() =>
                              void handleTransitionTask(task.taskId, 'READY', task.version)
                            }
                          >
                            Mark READY
                          </button>
                        )}
                        {task.status === 'VERIFYING' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-emerald"
                            disabled={busyAction}
                            onClick={() =>
                              void handleTransitionTask(task.taskId, 'COMPLETED', task.version)
                            }
                          >
                            Complete Task
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="panel">
            <div className="section-header">
              <h2 className="section-title">Recent Authorized Events (SSE Projection)</h2>
              <span className="pill pill-muted">{events.length} events</span>
            </div>

            {events.length === 0 ? (
              <div className="empty-state">No outbox events recorded yet.</div>
            ) : (
              <div className="events-list">
                {events.map((ev) => (
                  <div key={ev.eventId} className="event-row">
                    <div className="event-head">
                      <div>
                        <span className="pill pill-sky" style={{ marginRight: '8px' }}>
                          #{ev.streamSequence}
                        </span>
                        <strong className="mono">{ev.eventType}</strong>{' '}
                        <span style={{ color: 'var(--muted)' }}>
                          ({ev.aggregateType}
                          {ev.aggregateId !== null ? `:${ev.aggregateId.slice(0, 8)}` : ''})
                        </span>
                      </div>
                      <span className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {ev.createdAtIso}
                      </span>
                    </div>
                    <div className="hash-box">{JSON.stringify(ev.payload)}</div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {controlModal === 'stop' && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Emergency Stop">
          <form className="modal-card" onSubmit={(e) => void handleStopConfirm(e)}>
            <h3 style={{ margin: 0, color: 'var(--crimson)' }}>Confirm Emergency Company Stop</h3>
            <p style={{ margin: 0, fontSize: '13px', color: 'var(--muted)' }}>
              This atomically sets <code>stopped = true</code>, increments{' '}
              <code>stop_epoch</code>, fences active execution leases, and blocks all normal
              mutations with <code>409 COMPANY_STOPPED</code>.
            </p>
            <label className="field field-wide">
              <span>Stop Reason</span>
              <input
                type="text"
                value={stopReason}
                onChange={(e) => setStopReason(e.target.value)}
                required
              />
            </label>
            <div className="modal-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setControlModal(null)}
                disabled={busyAction}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn-danger" disabled={busyAction}>
                Execute StopCompany
              </button>
            </div>
          </form>
        </div>
      )}

      {controlModal === 'rearm' && overview !== null && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Rearm Company">
          <form className="modal-card" onSubmit={(e) => void handleRearmConfirm(e)}>
            <h3 style={{ margin: 0, color: 'var(--emerald)' }}>Rearm Stopped Company</h3>
            <p style={{ margin: 0, fontSize: '13px', color: 'var(--muted)' }}>
              CAS check against <code>expectedStopEpoch = {overview.guard.stopEpoch}</code>. Old
              fenced leases are never revived.
            </p>
            <label className="field field-wide">
              <span>Approval Reference (Required)</span>
              <input
                type="text"
                placeholder="e.g. founder-incident-review-001"
                value={rearmApprovalRef}
                onChange={(e) => setRearmApprovalRef(e.target.value)}
                required
              />
            </label>
            <div className="modal-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setControlModal(null)}
                disabled={busyAction}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-emerald"
                disabled={busyAction || rearmApprovalRef.trim().length === 0}
              >
                Execute RearmCompany
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
