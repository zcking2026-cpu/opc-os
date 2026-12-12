import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchCalibrationSnapshots,
  fetchCognitiveStrategies,
  fetchModelCatalog,
  fetchSpeculativeRuns,
  fetchWeightPolicies,
  formatMicroUsdString,
  freezeOrRollbackWeightPolicyApi,
  OpcApiError,
  type CalibrationActionDto,
  type CalibrationSnapshotDto,
  type CognitiveStrategyDto,
  type CognitiveStrategyStatusDto,
  type ConfiguredModelCatalogItemDto,
  type ModelCatalogDto,
  type RoutingWeightPolicyDto,
  type SpeculativeExecutionRunDto,
  type WeightPolicyOperationDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import type { SemanticTone } from '../../design-system/colors';
import {
  Badge,
  Button,
  ConfirmDialog,
  DataTable,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Tabs,
  type DataTableColumn,
  type TabItem,
} from '../../design-system/components';
import { formatBpsPercent } from '../../form-utils';
import { useOpsRefresh } from '../../layouts/OperationsLayout';
import './ops-shared.css';

type ModelsRoutingSubTab = 'catalog' | 'routing';

interface InlineErrorNotice {
  readonly title: string;
  readonly message: string;
  readonly isForbidden?: boolean;
}

function isAbortException(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function isForbiddenApiError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 403 ||
      err.code === 'FORBIDDEN' ||
      err.code === 'SEPARATION_OF_DUTIES_VIOLATION' ||
      err.code === 'NOT_FOUND_OR_FORBIDDEN')
  );
}

function isConflictOrStoppedError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 409 || err.code === 'CONFLICT_CAS' || err.code === 'COMPANY_STOPPED')
  );
}

function formatApiErrorNotice(label: string, err: unknown): InlineErrorNotice {
  if (err instanceof OpcApiError) {
    if (isForbiddenApiError(err)) {
      return {
        title: `${label}: Access Denied (${err.code})`,
        message: err.message,
        isForbidden: true,
      };
    }
    return {
      title: `${label}: ${err.code} (HTTP ${err.status})`,
      message: err.message,
    };
  }
  return {
    title: `${label}: Request Failed`,
    message: err instanceof Error ? err.message : 'Unable to complete request. Please retry.',
  };
}

function normalizeModelsSubTab(raw: string | undefined): ModelsRoutingSubTab {
  return raw === 'routing' ? 'routing' : 'catalog';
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

function mapCalibrationActionTone(action: CalibrationActionDto): SemanticTone {
  switch (action) {
    case 'ADJUST':
      return 'success';
    case 'HOLD':
      return 'info';
    case 'FREEZE_ROLLBACK':
      return 'danger';
  }
}

function mapStrategyStatusTone(status: CognitiveStrategyStatusDto): SemanticTone {
  switch (status) {
    case 'ACTIVE':
      return 'success';
    case 'CANDIDATE':
      return 'info';
    case 'DRAFT':
      return 'neutral';
    case 'FROZEN':
      return 'warning';
    case 'RETIRED':
      return 'danger';
  }
}

export function OpsModelsRoutingPage() {
  const { token, authStatus, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const { guardState, guardStale, markGuardStale } = useWorkspaceData();
  const { route, navigate } = useRouter();
  const { opsRefreshSeq } = useOpsRefresh();

  const activeSubTab: ModelsRoutingSubTab =
    route.space === 'ops' && route.category === 'models'
      ? normalizeModelsSubTab(route.subTab)
      : 'catalog';

  const [modelCatalog, setModelCatalog] = useState<ModelCatalogDto | null>(null);
  const [weightPolicies, setWeightPolicies] = useState<readonly RoutingWeightPolicyDto[]>([]);
  const [calibrationSnapshots, setCalibrationSnapshots] = useState<
    readonly CalibrationSnapshotDto[]
  >([]);
  const [cognitiveStrategies, setCognitiveStrategies] = useState<readonly CognitiveStrategyDto[]>(
    [],
  );
  const [speculativeRuns, setSpeculativeRuns] = useState<readonly SpeculativeExecutionRunDto[]>([]);

  const [policyReason, setPolicyReason] = useState<string>(
    'Operator action via Founder Console v1.3',
  );
  const [loading, setLoading] = useState<boolean>(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState<boolean>(false);
  const [loadErrors, setLoadErrors] = useState<readonly InlineErrorNotice[]>([]);
  const [actionError, setActionError] = useState<InlineErrorNotice | null>(null);
  const [busyPolicyId, setBusyPolicyId] = useState<string | null>(null);
  const [pendingPolicyConfirm, setPendingPolicyConfirm] = useState<{
    readonly policy: RoutingWeightPolicyDto;
    readonly operation: WeightPolicyOperationDto;
    readonly reason: string;
  } | null>(null);

  const tokenRef = useRef<string>(token);
  tokenRef.current = token;

  const loadSeqRef = useRef<number>(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  const isGuardActive = guardState === 'active' && !guardStale;
  const mutationsBlocked = !isGuardActive;

  useEffect(() => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    loadSeqRef.current += 1;

    setModelCatalog(null);
    setWeightPolicies([]);
    setCalibrationSnapshots([]);
    setCognitiveStrategies([]);
    setSpeculativeRuns([]);
    setLoadErrors([]);
    setActionError(null);
    setBusyPolicyId(null);
    setPendingPolicyConfirm(null);
    setHasLoadedOnce(false);
    setLoading(true);
  }, [sessionGen]);

  const loadCategoryData = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (authStatus !== 'authenticated' || reqToken.length === 0) {
      setLoading(false);
      return;
    }

    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const reqSeq = ++loadSeqRef.current;

    setLoading(true);

    try {
      const [catalogRes, policiesRes, snapshotsRes, strategiesRes, speculativeRes] =
        await Promise.allSettled([
          fetchModelCatalog(reqToken, controller.signal),
          fetchWeightPolicies(reqToken, controller.signal),
          fetchCalibrationSnapshots(reqToken, controller.signal),
          fetchCognitiveStrategies(reqToken, controller.signal),
          fetchSpeculativeRuns(reqToken, controller.signal),
        ]);

      if (
        controller.signal.aborted ||
        getLiveSessionGen() !== reqGen ||
        loadSeqRef.current !== reqSeq
      ) {
        return;
      }

      const settledAll = [catalogRes, policiesRes, snapshotsRes, strategiesRes, speculativeRes];
      for (const item of settledAll) {
        if (item.status === 'rejected' && isUnauthorizedApiError(item.reason)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
      }

      const nextErrors: InlineErrorNotice[] = [];

      if (catalogRes.status === 'fulfilled') {
        setModelCatalog(catalogRes.value);
      } else if (!isAbortException(catalogRes.reason)) {
        if (isForbiddenApiError(catalogRes.reason)) {
          setModelCatalog(null);
        }
        nextErrors.push(formatApiErrorNotice('Model Gateway Catalog', catalogRes.reason));
      }

      if (policiesRes.status === 'fulfilled') {
        setWeightPolicies(policiesRes.value);
      } else if (!isAbortException(policiesRes.reason)) {
        if (isForbiddenApiError(policiesRes.reason)) {
          setWeightPolicies([]);
        }
        nextErrors.push(formatApiErrorNotice('Routing Weight Policies', policiesRes.reason));
      }

      if (snapshotsRes.status === 'fulfilled') {
        setCalibrationSnapshots(snapshotsRes.value);
      } else if (!isAbortException(snapshotsRes.reason)) {
        if (isForbiddenApiError(snapshotsRes.reason)) {
          setCalibrationSnapshots([]);
        }
        nextErrors.push(formatApiErrorNotice('Calibration Snapshots', snapshotsRes.reason));
      }

      if (strategiesRes.status === 'fulfilled') {
        setCognitiveStrategies(strategiesRes.value);
      } else if (!isAbortException(strategiesRes.reason)) {
        if (isForbiddenApiError(strategiesRes.reason)) {
          setCognitiveStrategies([]);
        }
        nextErrors.push(formatApiErrorNotice('Cognitive Strategies', strategiesRes.reason));
      }

      if (speculativeRes.status === 'fulfilled') {
        setSpeculativeRuns(speculativeRes.value);
      } else if (!isAbortException(speculativeRes.reason)) {
        if (isForbiddenApiError(speculativeRes.reason)) {
          setSpeculativeRuns([]);
        }
        nextErrors.push(formatApiErrorNotice('Speculative Runs', speculativeRes.reason));
      }

      setLoadErrors(nextErrors);
      setHasLoadedOnce(true);
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen && loadSeqRef.current === reqSeq) {
        setLoading(false);
      }
    }
  }, [authStatus, getLiveSessionGen, handleUnauthorized]);

  useEffect(() => {
    void loadCategoryData();
    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [loadCategoryData, sessionGen, opsRefreshSeq]);

  const executePolicyOperation = useCallback(
    async (
      policy: RoutingWeightPolicyDto,
      operation: WeightPolicyOperationDto,
      trimmedReason: string,
    ): Promise<void> => {
      if (mutationsBlocked) {
        setActionError({
          title: 'Mutation Blocked by Guard State',
          message:
            guardState === 'stopped'
              ? 'Company is STOPPED. Rearm before modifying routing weight policies.'
              : 'Guard state is syncing or unavailable. Wait for sync before mutating.',
        });
        return;
      }
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0) {
        return;
      }

      setBusyPolicyId(policy.policyId);
      setActionError(null);

      try {
        await freezeOrRollbackWeightPolicyApi(reqToken, policy.policyId, {
          expectedVersion: policy.version,
          operation,
          reason: trimmedReason,
        });
        if (getLiveSessionGen() !== reqGen) {
          return;
        }
        await loadCategoryData();
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen || isAbortException(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isConflictOrStoppedError(err)) {
          markGuardStale(reqGen);
          void loadCategoryData();
        }
        setActionError(formatApiErrorNotice(`Weight Policy (${operation})`, err));
      } finally {
        if (getLiveSessionGen() === reqGen) {
          setBusyPolicyId(null);
        }
      }
    },
    [
      getLiveSessionGen,
      guardState,
      handleUnauthorized,
      loadCategoryData,
      markGuardStale,
      mutationsBlocked,
    ],
  );

  const handlePolicyOperation = useCallback(
    (policy: RoutingWeightPolicyDto, operation: WeightPolicyOperationDto): void => {
      if (mutationsBlocked) {
        setActionError({
          title: 'Mutation Blocked by Guard State',
          message:
            guardState === 'stopped'
              ? 'Company is STOPPED. Rearm before modifying routing weight policies.'
              : 'Guard state is syncing or unavailable. Wait for sync before mutating.',
        });
        return;
      }
      const trimmedReason = policyReason.trim();
      if (trimmedReason.length === 0) {
        setActionError({
          title: 'Validation Error',
          message:
            'Policy operation reason is required before freezing, rolling back, or unfreezing.',
        });
        return;
      }
      setPendingPolicyConfirm({
        policy,
        operation,
        reason: trimmedReason,
      });
    },
    [guardState, mutationsBlocked, policyReason],
  );

  const modelColumns = useMemo<readonly DataTableColumn<ConfiguredModelCatalogItemDto>[]>(
    () => [
      {
        key: 'modelId',
        header: 'Model ID',
        render: (m) => (
          <div className="ops-model-id-cell">
            <span className="mono">{m.modelId}</span>
            {m.isDefault ? (
              <Badge tone="info" size="sm">
                DEFAULT
              </Badge>
            ) : null}
          </div>
        ),
      },
      {
        key: 'displayName',
        header: 'Display Name',
        render: (m) => (
          <div>
            <div>{m.displayName}</div>
            <div className="ops-cell-sub mono">{m.providerId}</div>
          </div>
        ),
      },
      {
        key: 'tiers',
        header: 'Tiers',
        render: (m) => <span className="mono">{m.supportedTiers.join(', ') || '—'}</span>,
      },
      {
        key: 'context',
        header: 'Context / Max Out',
        align: 'right',
        render: (m) => (
          <span className="mono tabular">
            {Math.round(m.maxContextTokens / 1000)}k / {Math.round(m.maxOutputTokens / 1000)}k
          </span>
        ),
      },
      {
        key: 'inputCost',
        header: 'Input / 1M',
        align: 'right',
        render: (m) => (
          <span className="mono tabular">{formatMicroUsdString(m.inputMicroUsdPerMillion)}</span>
        ),
      },
      {
        key: 'outputCost',
        header: 'Output / 1M',
        align: 'right',
        render: (m) => (
          <span className="mono tabular">{formatMicroUsdString(m.outputMicroUsdPerMillion)}</span>
        ),
      },
      {
        key: 'quality',
        header: 'Quality / Latency',
        align: 'right',
        render: (m) => (
          <div>
            <span className="mono tabular">质量分 {m.qualityScore}/100</span>
            <div className="ops-cell-sub mono tabular">延迟 {m.expectedLatencyMs} ms</div>
          </div>
        ),
      },
      {
        key: 'capabilities',
        header: 'Capabilities',
        render: (m) => (
          <div className="ops-cap-badges">
            {m.supportsStreaming ? (
              <Badge tone="success" size="sm">
                Stream
              </Badge>
            ) : null}
            {m.supportsToolCalls ? (
              <Badge tone="info" size="sm">
                Tools
              </Badge>
            ) : null}
            {m.supportsJsonMode ? (
              <Badge tone="primary" size="sm">
                JSON
              </Badge>
            ) : null}
            {!m.supportsStreaming && !m.supportsToolCalls && !m.supportsJsonMode ? (
              <Badge tone="neutral" size="sm">
                Text
              </Badge>
            ) : null}
          </div>
        ),
      },
    ],
    [],
  );

  const policyColumns = useMemo<readonly DataTableColumn<RoutingWeightPolicyDto>[]>(
    () => [
      {
        key: 'scope',
        header: 'Scope / Mode',
        render: (p) => (
          <div>
            <div className="mono">{p.scope}</div>
            <Badge tone="info" size="sm">
              {p.mode}
            </Badge>
          </div>
        ),
      },
      {
        key: 'status',
        header: 'Status',
        render: (p) => (
          <Badge tone={p.frozen ? 'danger' : 'success'} size="sm">
            {p.frozen ? 'FROZEN' : 'LIVE'}
          </Badge>
        ),
      },
      {
        key: 'weights',
        header: 'Active vs Fixed Weights (bps)',
        render: (p) => (
          <div className="mono" style={{ fontSize: '11px' }}>
            <div>active: {formatWeightMap(p.activeWeights)}</div>
            <div className="ops-cell-sub">fixed: {formatWeightMap(p.fixedWeights)}</div>
          </div>
        ),
      },
      {
        key: 'exploration',
        header: 'Exploration Spent / Cap',
        align: 'right',
        render: (p) => (
          <div className="mono tabular">
            <div>{formatMicroUsdString(p.explorationSpentMicroUsd)}</div>
            <div className="ops-cell-sub">cap {formatMicroUsdString(p.explorationCapMicroUsd)}</div>
          </div>
        ),
      },
      {
        key: 'constraints',
        header: 'Constraints',
        render: (p) => (
          <div className="mono" style={{ fontSize: '11px' }}>
            <div>
              [{p.bounds.minWeightBps}..{p.bounds.maxWeightBps}] Δ≤{p.bounds.maxStepDeltaBps}
            </div>
            <div className="ops-cell-sub">
              minN={p.minSampleSize} cd={p.cooldownSeconds}s floor=
              {formatBpsPercent(p.qualityFloorBps)}
            </div>
          </div>
        ),
      },
      {
        key: 'version',
        header: 'Version',
        align: 'right',
        render: (p) => <span className="mono tabular">v{p.version}</span>,
      },
      {
        key: 'controls',
        header: 'Controls',
        render: (p) => {
          const disabled = busyPolicyId !== null || mutationsBlocked;
          return (
            <div className="ops-policy-controls">
              {!p.frozen ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={disabled}
                  loading={busyPolicyId === p.policyId}
                  onClick={() => handlePolicyOperation(p, 'FREEZE')}
                >
                  Freeze
                </Button>
              ) : null}
              <Button
                variant="danger"
                size="sm"
                disabled={disabled}
                loading={busyPolicyId === p.policyId}
                onClick={() => handlePolicyOperation(p, 'ROLLBACK_TO_BASELINE')}
              >
                Rollback
              </Button>
              {p.frozen ? (
                <Button
                  variant="success"
                  size="sm"
                  disabled={disabled}
                  loading={busyPolicyId === p.policyId}
                  onClick={() => handlePolicyOperation(p, 'UNFREEZE')}
                >
                  Unfreeze
                </Button>
              ) : null}
            </div>
          );
        },
      },
    ],
    [busyPolicyId, handlePolicyOperation, mutationsBlocked],
  );

  const calibrationColumns = useMemo<readonly DataTableColumn<CalibrationSnapshotDto>[]>(
    () => [
      {
        key: 'recordedAt',
        header: 'Recorded At',
        render: (s) => (
          <span className="mono" style={{ fontSize: '11px' }}>
            {s.recordedAtIso}
          </span>
        ),
      },
      {
        key: 'profile',
        header: 'Profile / Domain / Version',
        render: (s) => (
          <div className="mono" style={{ fontSize: '12px' }}>
            <strong>{s.profileKey}</strong> · {s.domain}
            <div className="ops-cell-sub">{s.providerVersionTag}</div>
          </div>
        ),
      },
      {
        key: 'samples',
        header: 'Samples (Pass / Unk)',
        align: 'right',
        render: (s) => (
          <span className="mono tabular">
            {s.sampleSize} ({s.observedPasses} pass / {s.unknownCount} unk)
          </span>
        ),
      },
      {
        key: 'wilson',
        header: 'Wilson Lower Bound',
        align: 'right',
        render: (s) => (
          <span className="mono tabular">
            {formatBpsPercent(s.qualityLowerBoundBps)} ({s.qualityLowerBoundBps} bps)
          </span>
        ),
      },
      {
        key: 'action',
        header: 'Action',
        render: (s) => (
          <Badge tone={mapCalibrationActionTone(s.action)} size="sm">
            {s.action}
          </Badge>
        ),
      },
      {
        key: 'delta',
        header: 'Weight Δ (bps)',
        align: 'right',
        render: (s) => (
          <span className="mono tabular">
            {s.previousWeightBps} → {s.nextWeightBps} (
            {s.deltaBps >= 0 ? `+${s.deltaBps}` : s.deltaBps})
          </span>
        ),
      },
      {
        key: 'reasons',
        header: 'Reasons',
        render: (s) => (
          <span className="mono" style={{ fontSize: '11px' }}>
            {s.reasons.length > 0 ? s.reasons.join(', ') : '—'}
          </span>
        ),
      },
    ],
    [],
  );

  const strategyColumns = useMemo<readonly DataTableColumn<CognitiveStrategyDto>[]>(
    () => [
      {
        key: 'name',
        header: 'Name / Domain',
        render: (st) => (
          <div>
            <strong>{st.name}</strong>
            <div className="ops-cell-sub mono">
              {st.domain} · v{st.version}
            </div>
          </div>
        ),
      },
      {
        key: 'tierStatus',
        header: 'Tier / Status',
        render: (st) => (
          <div className="ops-cap-badges">
            <Badge tone="info" size="sm">
              {st.tier}
            </Badge>
            <Badge tone={mapStrategyStatusTone(st.status)} size="sm">
              {st.status}
            </Badge>
          </div>
        ),
      },
      {
        key: 'quality',
        header: 'Quality LB / Fit',
        align: 'right',
        render: (st) => (
          <span className="mono tabular">
            {formatBpsPercent(st.qualityLowerBoundBps)} / fit {formatBpsPercent(st.fitScoreBps)}
          </span>
        ),
      },
      {
        key: 'residency',
        header: 'Residency',
        render: (st) => <span className="mono">{st.dataResidency}</span>,
      },
      {
        key: 'cost',
        header: 'Inference Cost / Latency',
        align: 'right',
        render: (st) => (
          <div className="mono tabular" style={{ fontSize: '11px' }}>
            <div>{formatMicroUsdString(st.costProfile.inferenceCostMicroUsd)}</div>
            <div className="ops-cell-sub">
              p95 {st.costProfile.tailLatencyMs} ms · {st.verificationTier}
            </div>
          </div>
        ),
      },
      {
        key: 'ref',
        header: 'Ref',
        render: (st) => (
          <span className="mono" style={{ fontSize: '11px' }}>
            {st.deterministicProgramRef ?? st.modelRef ?? '—'}
          </span>
        ),
      },
    ],
    [],
  );

  const speculativeColumns = useMemo<readonly DataTableColumn<SpeculativeExecutionRunDto>[]>(
    () => [
      {
        key: 'recordedAt',
        header: 'Recorded At',
        render: (run) => (
          <span className="mono" style={{ fontSize: '11px' }}>
            {run.recordedAtIso}
          </span>
        ),
      },
      {
        key: 'taskStep',
        header: 'Task / Step',
        render: (run) => (
          <div className="mono" style={{ fontSize: '11px' }}>
            <div>task: {run.taskId}</div>
            <div className="ops-cell-sub">step: {run.stepId}</div>
          </div>
        ),
      },
      {
        key: 'isolation',
        header: 'Isolation',
        render: (run) => (
          <span className="mono" style={{ fontSize: '11px' }}>
            sandbox={String(run.sandboxIsolated)} · blockedSideEffects=
            {String(run.externalSideEffectsBlocked)} · branches={run.branchCount}
          </span>
        ),
      },
      {
        key: 'winner',
        header: 'Winner / Discarded',
        render: (run) => (
          <div className="mono" style={{ fontSize: '11px' }}>
            <div>
              <strong>winner:</strong> {run.winnerBranchRef ?? 'NONE'}
            </div>
            <div className="ops-cell-sub">
              discarded: {run.discardedBranchRefs.join(', ') || '—'}
            </div>
          </div>
        ),
      },
      {
        key: 'billedCost',
        header: 'Billed Cost / Cap',
        align: 'right',
        render: (run) => (
          <div className="mono tabular">
            <div>{formatMicroUsdString(run.totalBranchesCostMicroUsd)}</div>
            <div className="ops-cell-sub">
              cap {formatMicroUsdString(run.rootBudgetCapMicroUsd)}
            </div>
          </div>
        ),
      },
    ],
    [],
  );

  const frozenPolicyCount = weightPolicies.filter((p) => p.frozen).length;
  const activeStrategyCount = cognitiveStrategies.filter((s) => s.status === 'ACTIVE').length;

  const tabItems = useMemo<readonly TabItem[]>(
    () => [
      {
        id: 'catalog',
        label: 'Model Gateway Catalog',
        count: modelCatalog?.models.length ?? 0,
      },
      {
        id: 'routing',
        label: 'Resource Optimization',
        count: weightPolicies.length + cognitiveStrategies.length,
      },
    ],
    [cognitiveStrategies.length, modelCatalog?.models.length, weightPolicies.length],
  );

  const handleTabChange = (nextId: string) => {
    navigate({
      space: 'ops',
      category: 'models',
      subTab: normalizeModelsSubTab(nextId),
    });
  };

  return (
    <div className="ops-page">
      <div className="ops-page-header">
        <div className="ops-page-heading">
          <div className="ops-page-title-row">
            <h1 className="ops-page-title">模型与智能路由</h1>
            {modelCatalog?.configured ? (
              <Badge tone="success" size="sm">
                {modelCatalog.providerId ?? 'gateway'} · {modelCatalog.models.length} 个模型
              </Badge>
            ) : (
              <Badge tone="neutral" size="sm">
                模型网关未配置
              </Badge>
            )}
          </div>
          <p className="ops-page-subtitle">
            查看已接入大模型目录、受控路由权重策略、Wilson 校准快照、认知策略与沙箱投机执行记录。
          </p>
        </div>
        <div className="ops-page-actions">
          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            onClick={() => void loadCategoryData()}
          >
            刷新视图
          </Button>
        </div>
      </div>

      <div className="ops-page-tabs">
        <Tabs
          items={tabItems}
          activeId={activeSubTab}
          onChange={handleTabChange}
          ariaLabel="Models and Routing sub-views"
          variant="underline"
        />
      </div>

      <div className="ops-page-banners">
        {mutationsBlocked ? (
          <div className="ops-guard-notice" role="status">
            {guardState === 'stopped'
              ? 'Company is STOPPED: weight policy Freeze / Rollback / Unfreeze actions are disabled. Read-only catalog and telemetry remain accessible.'
              : 'Company guard state is syncing or unavailable: policy mutations are temporarily disabled.'}
          </div>
        ) : null}

        {actionError !== null ? (
          <ErrorState
            compact
            title={actionError.title}
            message={actionError.message}
            onDismiss={() => setActionError(null)}
          />
        ) : null}

        {loadErrors.map((err, idx) => (
          <ErrorState
            key={`${err.title}-${idx}`}
            compact
            title={err.title}
            message={err.message}
            {...(err.isForbidden !== true ? { onRetry: () => void loadCategoryData() } : {})}
          />
        ))}
      </div>

      {loading && !hasLoadedOnce ? (
        <LoadingState label="Loading model catalog and routing optimization telemetry..." rows={4} />
      ) : (
        <div className="ops-section-stack">
          {activeSubTab === 'catalog' ? (
            <>
              <div className="ops-catalog-summary">
                <div>
                  <h3 className="ops-subsection-title">Model Gateway Catalog</h3>
                  <p className="ops-page-subtitle">
                    Read-only view of configured gateway provider, default routing model, context
                    limits, per-million token costs, and feature capabilities.
                  </p>
                </div>
                <div className="ops-catalog-badges">
                  {modelCatalog?.configured ? (
                    <>
                      <Badge tone="success" size="md">
                        Provider: {modelCatalog.providerId ?? 'gateway'}
                      </Badge>
                      <Badge tone="neutral" size="md">
                        {modelCatalog.models.length} models
                      </Badge>
                      {modelCatalog.defaultModelId !== null ? (
                        <Badge tone="info" size="md">
                          default: {modelCatalog.defaultModelId}
                        </Badge>
                      ) : null}
                    </>
                  ) : (
                    <Badge tone="neutral" size="md">
                      Not Configured
                    </Badge>
                  )}
                </div>
              </div>

              {modelCatalog === null ||
              !modelCatalog.configured ||
              modelCatalog.models.length === 0 ? (
                <EmptyState
                  title="No Model Gateway Configured"
                  description="Configure OPC_MODEL_BASE_URL or OPC_MODEL_CATALOG_PRESET on the server to populate the model catalog."
                />
              ) : (
                <DataTable
                  columns={modelColumns}
                  rows={modelCatalog.models}
                  rowKey={(m) => m.modelId}
                  emptyText="No models returned by the gateway catalog."
                />
              )}
            </>
          ) : null}

          {activeSubTab === 'routing' ? (
            <section className="panel">
              <div className="section-header">
                <h3 className="section-title">
                  Resource Optimization — Routing Weight Policies, Calibration &amp; Strategies
                </h3>
              </div>

              <div className="quota-grid">
                <div className="stat-card">
                  <div className="stat-label">
                    <span>Weight Policies</span>
                    <Badge tone={frozenPolicyCount > 0 ? 'warning' : 'success'} size="sm">
                      {frozenPolicyCount} frozen
                    </Badge>
                  </div>
                  <div className="stat-value">{weightPolicies.length}</div>
                  <div className="stat-sub">
                    Bounded calibration snapshots: {calibrationSnapshots.length}
                  </div>
                </div>
                <div className="stat-card">
                  <div className="stat-label">
                    <span>Cognitive Strategies</span>
                    <Badge tone="success" size="sm">
                      {activeStrategyCount} active
                    </Badge>
                  </div>
                  <div className="stat-value">{cognitiveStrategies.length}</div>
                  <div className="stat-sub">T0 deterministic non-override enforced</div>
                </div>
                <div className="stat-card">
                  <div className="stat-label">
                    <span>Speculative Runs</span>
                    <Badge tone="info" size="sm">
                      Sandboxed
                    </Badge>
                  </div>
                  <div className="stat-value">{speculativeRuns.length}</div>
                  <div className="stat-sub">All branches billed · single verified winner</div>
                </div>
              </div>

              <div className="ops-policy-reason-row" style={{ marginBottom: '12px' }}>
                <Input
                  label="Freeze / Rollback / Unfreeze Reason (Required for policy actions)"
                  value={policyReason}
                  onChange={(event) => setPolicyReason(event.target.value)}
                  placeholder="Operator freeze/rollback reason"
                  disabled={busyPolicyId !== null}
                />
              </div>

              <div className="ops-subsection-header">
                <h4 className="ops-subsection-title">
                  Routing Weight Policies ({weightPolicies.length})
                </h4>
              </div>
              <DataTable
                compact
                columns={policyColumns}
                rows={weightPolicies}
                rowKey={(p) => p.policyId}
                emptyText="No routing weight policies registered yet."
              />

              <div className="ops-subsection-header">
                <h4 className="ops-subsection-title">
                  Calibration Snapshots ({calibrationSnapshots.length})
                </h4>
              </div>
              <DataTable
                compact
                columns={calibrationColumns}
                rows={calibrationSnapshots}
                rowKey={(s) => s.snapshotId}
                emptyText="No calibration snapshots recorded yet."
              />

              <div className="ops-subsection-header">
                <h4 className="ops-subsection-title">
                  Cognitive Strategies ({cognitiveStrategies.length})
                </h4>
              </div>
              <DataTable
                compact
                columns={strategyColumns}
                rows={cognitiveStrategies}
                rowKey={(st) => st.strategyId}
                emptyText="No cognitive strategies registered yet."
              />

              <div className="ops-subsection-header">
                <h4 className="ops-subsection-title">
                  Sandboxed Speculative Runs ({speculativeRuns.length})
                </h4>
              </div>
              <DataTable
                compact
                columns={speculativeColumns}
                rows={speculativeRuns}
                rowKey={(run) => run.speculativeRunId}
                emptyText="No speculative execution runs recorded yet."
              />
            </section>
          ) : null}
        </div>
      )}

      <ConfirmDialog
        open={pendingPolicyConfirm !== null}
        onClose={() => setPendingPolicyConfirm(null)}
        onConfirm={() => {
          if (pendingPolicyConfirm === null) {
            return;
          }
          const target = pendingPolicyConfirm;
          setPendingPolicyConfirm(null);
          void executePolicyOperation(target.policy, target.operation, target.reason);
        }}
        title={
          pendingPolicyConfirm?.operation === 'ROLLBACK_TO_BASELINE'
            ? '确认回滚路由权重策略至基线（Rollback）？'
            : pendingPolicyConfirm?.operation === 'FREEZE'
              ? '确认冻结路由权重策略（Freeze）？'
              : '确认解冻路由权重策略（Unfreeze）？'
        }
        description={
          pendingPolicyConfirm !== null
            ? pendingPolicyConfirm.operation === 'ROLLBACK_TO_BASELINE'
              ? `即将对策略「${pendingPolicyConfirm.policy.scope} / ${pendingPolicyConfirm.policy.mode}」（v${pendingPolicyConfirm.policy.version}）执行不可逆基线回滚，并重置当前动态校准权重。原因：${pendingPolicyConfirm.reason}`
              : pendingPolicyConfirm.operation === 'FREEZE'
                ? `即将冻结策略「${pendingPolicyConfirm.policy.scope} / ${pendingPolicyConfirm.policy.mode}」（v${pendingPolicyConfirm.policy.version}），期间将暂停自动权重校准调整。原因：${pendingPolicyConfirm.reason}`
                : `即将解冻策略「${pendingPolicyConfirm.policy.scope} / ${pendingPolicyConfirm.policy.mode}」（v${pendingPolicyConfirm.policy.version}），恢复后续权重校准与策略变更。原因：${pendingPolicyConfirm.reason}`
            : ''
        }
        confirmLabel={
          pendingPolicyConfirm?.operation === 'ROLLBACK_TO_BASELINE'
            ? '确认回滚'
            : pendingPolicyConfirm?.operation === 'FREEZE'
              ? '确认冻结'
              : '确认解冻'
        }
        cancelLabel="取消"
        tone="danger"
        busy={busyPolicyId !== null}
      />
    </div>
  );
}
