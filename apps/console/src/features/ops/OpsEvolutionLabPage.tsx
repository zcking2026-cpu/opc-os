import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  decideChangeProposalApi,
  executeManualSystemRollbackApi,
  fetchBuildAttestations,
  fetchCanaryRollouts,
  fetchCanaryTelemetry,
  fetchChangeProposals,
  fetchDiagnosisFindings,
  fetchDistillationCheckpoints,
  fetchDistillationJobs,
  fetchExperimentReport,
  fetchExperiments,
  fetchReleaseDecisions,
  fetchRollbackLogs,
  fetchSystemChangeProposals,
  fetchTrainingDatasets,
  formatMicroUsdString,
  getExperimentApi,
  OpcApiError,
  proposeChangeApi,
  revokeTrainingSourceApi,
  runSelfDiagnosisScanApi,
  type BuildAttestationDto,
  type CanaryRolloutStateDto,
  type CanaryTelemetryObservationDto,
  type ChangeProposalDto,
  type DistillationCheckpointDto,
  type DistillationCheckpointStatusDto,
  type DistillationJobDto,
  type DistillationJobStatusDto,
  type ExperimentListEntryDto,
  type ExperimentReportDto,
  type GetExperimentResponseDto,
  type RevokeTrainingSourceResultDto,
  type RollbackExecutionLogDto,
  type RunSelfDiagnosisScanResultDto,
  type SelfDiagnosisFindingDto,
  type SystemChangeProposalDto,
  type SystemReleaseDecisionDto,
  type TrainingDatasetDto,
  type TrainingDatasetStatusDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import { EvolutionLabTab } from '../../components/EvolutionLabTab';
import { SelfRdTab } from '../../components/SelfRdTab';
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Tabs,
  type TabItem,
} from '../../design-system/components';
import { parsePositiveSafeIntInput } from '../../form-utils';
import './ops-pages.css';

export interface OpsEvolutionLabPageProps {
  readonly refreshTrigger?: number | undefined;
}

type EvolutionSubTab = 'experiments' | 'self-rd' | 'distillation';

interface BannerFeedback {
  readonly tone: 'success' | 'warning' | 'danger' | 'info';
  readonly text: string;
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function isConflictOrStoppedError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 409 || err.code === 'CONFLICT_CAS' || err.code === 'COMPANY_STOPPED')
  );
}

function isNotFoundApiError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 404 || err.code === 'NOT_FOUND' || err.code === 'NOT_FOUND_OR_FORBIDDEN')
  );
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

function formatOpsError(err: unknown): string {
  if (err instanceof OpcApiError) {
    return `[${err.code} / HTTP ${err.status}] ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function datasetStatusTone(
  status: TrainingDatasetStatusDto,
): 'success' | 'info' | 'warning' | 'danger' {
  switch (status) {
    case 'VERIFIED':
      return 'success';
    case 'DRAFT':
      return 'info';
    case 'EXPIRED':
      return 'warning';
    case 'TAINTED_REVOKED':
      return 'danger';
  }
}

function jobStatusTone(
  status: DistillationJobStatusDto,
): 'success' | 'info' | 'neutral' | 'warning' | 'danger' {
  switch (status) {
    case 'COMPLETED':
      return 'success';
    case 'RUNNING':
      return 'info';
    case 'PENDING':
      return 'neutral';
    case 'STOPPED_BUDGET':
    case 'STOPPED_NO_GAIN':
      return 'warning';
    case 'TAINTED_ABORTED':
      return 'danger';
  }
}

function checkpointStatusTone(
  status: DistillationCheckpointStatusDto,
): 'success' | 'info' | 'warning' | 'danger' | 'neutral' {
  switch (status) {
    case 'REGISTERED_MODEL':
      return 'success';
    case 'APPROVED_CANDIDATE':
      return 'info';
    case 'EVALUATING':
      return 'warning';
    case 'QUARANTINED':
      return 'danger';
    case 'RETIRED':
      return 'neutral';
  }
}

function resolveEvolutionSubTab(raw: string | undefined): EvolutionSubTab {
  if (raw === 'self-rd' || raw === 'distillation' || raw === 'experiments') {
    return raw;
  }
  return 'experiments';
}

export function OpsEvolutionLabPage({ refreshTrigger }: OpsEvolutionLabPageProps) {
  const { token, session, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const { guardState, guardStale, refreshCore, markGuardStale } = useWorkspaceData();
  const { route, navigate } = useRouter();

  const activeSubTab: EvolutionSubTab =
    route.space === 'ops' && route.category === 'evolution'
      ? resolveEvolutionSubTab(route.subTab)
      : 'experiments';

  const tokenRef = useRef<string>(token);
  tokenRef.current = token;

  const isGuardActive = guardState === 'active' && !guardStale;
  const isGuardBlocked = !isGuardActive;
  const isGuardUncertain = guardState === 'loading' || guardState === 'error' || guardStale;

  const guardBannerText = useMemo<string | null>(() => {
    if (guardState === 'stopped') {
      return '公司已处于紧急暂停状态（STOPPED）：常规变更提案、实验治理决策、自诊断扫描与蒸馏溯源撤销已暂停；授权只读查询、实验报告复核与紧急 Manual Rollback 回滚仍可用。';
    }
    if (guardState === 'loading') {
      return '正在同步公司运行态守卫状态，完成前暂停所有写入操作。';
    }
    if (guardState === 'error') {
      return '无法确认最新守卫状态，请先刷新工作空间核心状态。';
    }
    if (guardStale) {
      return '守卫状态正在重新校验，请稍候完成后再提交变更。';
    }
    return null;
  }, [guardState, guardStale]);

  const [busyAction, setBusyAction] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<BannerFeedback | null>(null);

  // ── Sub-tab 1: Evolution & A/B/C Lab ──
  const [changeProposals, setChangeProposals] = useState<readonly ChangeProposalDto[]>([]);
  const [experiments, setExperiments] = useState<readonly ExperimentListEntryDto[]>([]);
  const experimentsRef = useRef<readonly ExperimentListEntryDto[]>([]);
  const [selectedExperimentId, setSelectedExperimentId] = useState<string>('');
  const selectedExperimentIdRef = useRef<string>('');
  const [experimentDetail, setExperimentDetail] = useState<GetExperimentResponseDto | null>(null);
  const [experimentReport, setExperimentReport] = useState<ExperimentReportDto | null>(null);
  const [expListLoading, setExpListLoading] = useState<boolean>(false);
  const [expInspectLoading, setExpInspectLoading] = useState<boolean>(false);
  const [expError, setExpError] = useState<string | null>(null);
  const [expForbidden, setExpForbidden] = useState<boolean>(false);
  const [expInspectError, setExpInspectError] = useState<string | null>(null);
  const [expInspectForbidden, setExpInspectForbidden] = useState<boolean>(false);
  const expListAbortRef = useRef<AbortController | null>(null);
  const expListSeqRef = useRef<number>(0);
  const expInspectAbortRef = useRef<AbortController | null>(null);
  const expInspectSeqRef = useRef<number>(0);

  // ── Sub-tab 2: Self-R&D & Canary ──
  const [diagnosisFindings, setDiagnosisFindings] = useState<readonly SelfDiagnosisFindingDto[]>(
    [],
  );
  const [lastDiagnosisScan, setLastDiagnosisScan] = useState<RunSelfDiagnosisScanResultDto | null>(
    null,
  );
  const [systemProposals, setSystemProposals] = useState<readonly SystemChangeProposalDto[]>([]);
  const [buildAttestations, setBuildAttestations] = useState<readonly BuildAttestationDto[]>([]);
  const [releaseDecisions, setReleaseDecisions] = useState<readonly SystemReleaseDecisionDto[]>([]);
  const [canaryRollouts, setCanaryRollouts] = useState<readonly CanaryRolloutStateDto[]>([]);
  const [canaryTelemetry, setCanaryTelemetry] = useState<readonly CanaryTelemetryObservationDto[]>(
    [],
  );
  const [rollbackLogs, setRollbackLogs] = useState<readonly RollbackExecutionLogDto[]>([]);
  const [selfRdLoading, setSelfRdLoading] = useState<boolean>(false);
  const [selfRdError, setSelfRdError] = useState<string | null>(null);
  const [selfRdForbidden, setSelfRdForbidden] = useState<boolean>(false);
  const selfRdAbortRef = useRef<AbortController | null>(null);

  // ── Sub-tab 3: Model Distillation & Lineage ──
  const [trainingDatasets, setTrainingDatasets] = useState<readonly TrainingDatasetDto[]>([]);
  const [distillationJobs, setDistillationJobs] = useState<readonly DistillationJobDto[]>([]);
  const [distillationCheckpoints, setDistillationCheckpoints] = useState<
    readonly DistillationCheckpointDto[]
  >([]);
  const [lastDistillRevocation, setLastDistillRevocation] =
    useState<RevokeTrainingSourceResultDto | null>(null);
  const [distillLoading, setDistillLoading] = useState<boolean>(false);
  const [distillError, setDistillError] = useState<string | null>(null);
  const [distillForbidden, setDistillForbidden] = useState<boolean>(false);
  const distillAbortRef = useRef<AbortController | null>(null);

  const [revokedSourceRef, setRevokedSourceRef] = useState<string>('');
  const [revokeReason, setRevokeReason] = useState<string>('');
  const [revokeMaxNodes, setRevokeMaxNodes] = useState<string>('');
  const [pendingSourceRevokeConfirm, setPendingSourceRevokeConfirm] = useState<{
    readonly revokedSourceRef: string;
    readonly reason: string;
    readonly maxLineageNodes?: number;
  } | null>(null);

  // Reset all scoped state on session switch
  useEffect(() => {
    expListAbortRef.current?.abort();
    expListAbortRef.current = null;
    expListSeqRef.current += 1;
    expInspectAbortRef.current?.abort();
    expInspectAbortRef.current = null;
    expInspectSeqRef.current += 1;
    selfRdAbortRef.current?.abort();
    selfRdAbortRef.current = null;
    distillAbortRef.current?.abort();
    distillAbortRef.current = null;

    setBusyAction(false);
    setFeedback(null);

    setChangeProposals([]);
    experimentsRef.current = [];
    setExperiments([]);
    selectedExperimentIdRef.current = '';
    setSelectedExperimentId('');
    setExperimentDetail(null);
    setExperimentReport(null);
    setExpListLoading(false);
    setExpInspectLoading(false);
    setExpError(null);
    setExpForbidden(false);
    setExpInspectError(null);
    setExpInspectForbidden(false);

    setDiagnosisFindings([]);
    setLastDiagnosisScan(null);
    setSystemProposals([]);
    setBuildAttestations([]);
    setReleaseDecisions([]);
    setCanaryRollouts([]);
    setCanaryTelemetry([]);
    setRollbackLogs([]);
    setSelfRdError(null);
    setSelfRdForbidden(false);

    setTrainingDatasets([]);
    setDistillationJobs([]);
    setDistillationCheckpoints([]);
    setLastDistillRevocation(null);
    setPendingSourceRevokeConfirm(null);
    setDistillError(null);
    setDistillForbidden(false);
  }, [sessionGen]);

  useEffect(() => {
    return () => {
      expListAbortRef.current?.abort();
      expInspectAbortRef.current?.abort();
      selfRdAbortRef.current?.abort();
      distillAbortRef.current?.abort();
    };
  }, []);

  // ── Unified Selection-Scoped Experiment Inspector ──
  const clearExperimentInspection = useCallback((): void => {
    expInspectAbortRef.current?.abort();
    expInspectAbortRef.current = null;
    expInspectSeqRef.current += 1;
    setExperimentDetail(null);
    setExperimentReport(null);
    setExpInspectError(null);
    setExpInspectForbidden(false);
    setExpInspectLoading(false);
  }, []);

  const inspectExperiment = useCallback(
    async (
      experimentId: string,
      opts?: {
        readonly forceReport?: boolean;
        readonly experimentsSnapshot?: readonly ExperimentListEntryDto[];
      },
    ): Promise<void> => {
      const targetId = experimentId.trim();
      expInspectAbortRef.current?.abort();
      expInspectAbortRef.current = null;
      const reqSeq = ++expInspectSeqRef.current;

      // Immediately clear prior detail/report/errors BEFORE issuing the new request
      setExperimentDetail(null);
      setExperimentReport(null);
      setExpInspectError(null);
      setExpInspectForbidden(false);

      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (targetId.length === 0 || reqToken.length === 0) {
        setExpInspectLoading(false);
        return;
      }

      const controller = new AbortController();
      expInspectAbortRef.current = controller;
      setExpInspectLoading(true);

      const snapshotList = opts?.experimentsSnapshot ?? experimentsRef.current;
      const targetExp = snapshotList.find((e) => e.experimentId === targetId);
      const shouldFetchReport =
        opts?.forceReport === true ||
        (targetExp !== undefined && targetExp.status !== 'DRAFT' && targetExp.assignmentCount > 0);

      try {
        const detail = await getExperimentApi(reqToken, targetId, controller.signal);
        if (
          controller.signal.aborted ||
          getLiveSessionGen() !== reqGen ||
          selectedExperimentIdRef.current !== targetId ||
          expInspectSeqRef.current !== reqSeq
        ) {
          return;
        }
        setExperimentDetail(detail);

        if (!shouldFetchReport) {
          setExperimentReport(null);
          return;
        }

        const report = await fetchExperimentReport(reqToken, targetId, controller.signal);
        if (
          controller.signal.aborted ||
          getLiveSessionGen() !== reqGen ||
          selectedExperimentIdRef.current !== targetId ||
          expInspectSeqRef.current !== reqSeq
        ) {
          return;
        }
        setExperimentReport(report);
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (
          selectedExperimentIdRef.current !== targetId ||
          expInspectSeqRef.current !== reqSeq
        ) {
          return;
        }
        // Clear both detail and report so a prior experiment's report can never linger on denial/error
        setExperimentDetail(null);
        setExperimentReport(null);
        if (isForbiddenApiError(err)) {
          setExpInspectForbidden(true);
          setExpInspectError('当前凭据无权读取所选实验详情或报告（HTTP 403），会话状态未受影响。');
        } else if (isNotFoundApiError(err)) {
          setExpInspectForbidden(false);
          setExpInspectError('所选实验不存在或已不可访问（HTTP 404），已清除旧实验视图。');
        } else {
          setExpInspectForbidden(false);
          setExpInspectError(formatOpsError(err));
        }
      } finally {
        if (expInspectAbortRef.current === controller) {
          expInspectAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen && expInspectSeqRef.current === reqSeq) {
          setExpInspectLoading(false);
        }
      }
    },
    [getLiveSessionGen, handleUnauthorized],
  );

  // ── Scoped Fetch 1: Experiments & Change Proposals (List only; inspection delegated to inspectExperiment) ──
  const fetchExperimentsScoped = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0 || session === null) {
      return;
    }

    expListAbortRef.current?.abort();
    const controller = new AbortController();
    expListAbortRef.current = controller;
    const listSeq = ++expListSeqRef.current;

    setExpListLoading(true);
    setExpError(null);
    setExpForbidden(false);

    try {
      const [propRes, expRes] = await Promise.allSettled([
        fetchChangeProposals(reqToken, controller.signal),
        fetchExperiments(reqToken, controller.signal),
      ]);
      if (
        controller.signal.aborted ||
        getLiveSessionGen() !== reqGen ||
        expListSeqRef.current !== listSeq
      ) {
        return;
      }

      const rejected = [propRes, expRes].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      if (rejected.some((r) => isUnauthorizedApiError(r.reason))) {
        handleUnauthorized(undefined, reqGen);
        return;
      }

      const nextProposals = propRes.status === 'fulfilled' ? propRes.value : [];
      const nextExperiments = expRes.status === 'fulfilled' ? expRes.value : [];
      setChangeProposals(nextProposals);
      experimentsRef.current = nextExperiments;
      setExperiments(nextExperiments);

      if (rejected.length > 0) {
        const firstErr = rejected[0]?.reason;
        if (rejected.some((r) => isForbiddenApiError(r.reason))) {
          setExpForbidden(true);
          setExpError('当前凭据无权查看演进提案或 A/B/C 实验（HTTP 403），会话状态未受影响。');
        } else if (!isAbortError(firstErr)) {
          setExpError(formatOpsError(firstErr));
        }
      }

      const currentSelected = selectedExperimentIdRef.current;
      const selectedStillExists =
        currentSelected.length > 0 &&
        nextExperiments.some((e) => e.experimentId === currentSelected);

      if (currentSelected.length > 0 && !selectedStillExists) {
        selectedExperimentIdRef.current = '';
        setSelectedExperimentId('');
        clearExperimentInspection();
        return;
      }

      const nextSelectedId = selectedStillExists
        ? currentSelected
        : (nextExperiments[0]?.experimentId ?? '');

      if (nextSelectedId.length === 0) {
        selectedExperimentIdRef.current = '';
        setSelectedExperimentId('');
        clearExperimentInspection();
        return;
      }

      selectedExperimentIdRef.current = nextSelectedId;
      setSelectedExperimentId(nextSelectedId);
      void inspectExperiment(nextSelectedId, { experimentsSnapshot: nextExperiments });
    } finally {
      if (expListAbortRef.current === controller) {
        expListAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen && expListSeqRef.current === listSeq) {
        setExpListLoading(false);
      }
    }
  }, [clearExperimentInspection, getLiveSessionGen, handleUnauthorized, inspectExperiment, session]);

  const handleSelectExperiment = useCallback(
    (expId: string): void => {
      selectedExperimentIdRef.current = expId;
      setSelectedExperimentId(expId);
      setFeedback(null);
      if (expId.trim().length === 0) {
        clearExperimentInspection();
        return;
      }
      void inspectExperiment(expId);
    },
    [clearExperimentInspection, inspectExperiment],
  );

  useEffect(() => {
    if (activeSubTab !== 'experiments' || token.length === 0 || session === null) {
      return;
    }
    void fetchExperimentsScoped();
    return () => {
      expListAbortRef.current?.abort();
      expListAbortRef.current = null;
      expListSeqRef.current += 1;
      expInspectAbortRef.current?.abort();
      expInspectAbortRef.current = null;
      expInspectSeqRef.current += 1;
    };
  }, [activeSubTab, fetchExperimentsScoped, refreshTrigger, session, sessionGen, token]);

  // ── Scoped Fetch 2: Self-R&D & Canary ──
  const fetchSelfRdScoped = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0 || session === null) {
      return;
    }

    selfRdAbortRef.current?.abort();
    const controller = new AbortController();
    selfRdAbortRef.current = controller;

    setSelfRdLoading(true);
    setSelfRdError(null);
    setSelfRdForbidden(false);

    try {
      const results = await Promise.allSettled([
        fetchDiagnosisFindings(reqToken, controller.signal),
        fetchSystemChangeProposals(reqToken, controller.signal),
        fetchBuildAttestations(reqToken, controller.signal),
        fetchReleaseDecisions(reqToken, controller.signal),
        fetchCanaryRollouts(reqToken, controller.signal),
        fetchCanaryTelemetry(reqToken, controller.signal),
        fetchRollbackLogs(reqToken, controller.signal),
      ]);
      if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
        return;
      }

      const [
        findingsRes,
        proposalsRes,
        attestationsRes,
        decisionsRes,
        rolloutsRes,
        telemetryRes,
        rollbacksRes,
      ] = results;

      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (rejected.some((r) => isUnauthorizedApiError(r.reason))) {
        handleUnauthorized(undefined, reqGen);
        return;
      }

      setDiagnosisFindings(findingsRes.status === 'fulfilled' ? findingsRes.value : []);
      setSystemProposals(proposalsRes.status === 'fulfilled' ? proposalsRes.value : []);
      setBuildAttestations(attestationsRes.status === 'fulfilled' ? attestationsRes.value : []);
      setReleaseDecisions(decisionsRes.status === 'fulfilled' ? decisionsRes.value : []);
      setCanaryRollouts(rolloutsRes.status === 'fulfilled' ? rolloutsRes.value : []);
      setCanaryTelemetry(telemetryRes.status === 'fulfilled' ? telemetryRes.value : []);
      setRollbackLogs(rollbacksRes.status === 'fulfilled' ? rollbacksRes.value : []);

      if (rejected.length > 0) {
        const firstErr = rejected[0]?.reason;
        if (rejected.some((r) => isForbiddenApiError(r.reason))) {
          setSelfRdForbidden(true);
          setSelfRdError('当前凭据缺少查看 Self-R&D 与灰度发布的权限（HTTP 403），会话状态未受影响。');
        } else if (!isAbortError(firstErr)) {
          setSelfRdError(formatOpsError(firstErr));
        }
      }
    } finally {
      if (selfRdAbortRef.current === controller) {
        selfRdAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setSelfRdLoading(false);
      }
    }
  }, [getLiveSessionGen, handleUnauthorized, session]);

  useEffect(() => {
    if (activeSubTab !== 'self-rd' || token.length === 0 || session === null) {
      return;
    }
    void fetchSelfRdScoped();
    return () => {
      selfRdAbortRef.current?.abort();
      selfRdAbortRef.current = null;
    };
  }, [activeSubTab, fetchSelfRdScoped, refreshTrigger, session, sessionGen, token]);

  // ── Scoped Fetch 3: Distillation Datasets, Jobs & Checkpoints ──
  const fetchDistillationScoped = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0 || session === null) {
      return;
    }

    distillAbortRef.current?.abort();
    const controller = new AbortController();
    distillAbortRef.current = controller;

    setDistillLoading(true);
    setDistillError(null);
    setDistillForbidden(false);

    try {
      const [dsRes, jobsRes, ckptRes] = await Promise.allSettled([
        fetchTrainingDatasets(reqToken, controller.signal),
        fetchDistillationJobs(reqToken, controller.signal),
        fetchDistillationCheckpoints(reqToken, controller.signal),
      ]);
      if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
        return;
      }

      const rejected = [dsRes, jobsRes, ckptRes].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      if (rejected.some((r) => isUnauthorizedApiError(r.reason))) {
        handleUnauthorized(undefined, reqGen);
        return;
      }

      setTrainingDatasets(dsRes.status === 'fulfilled' ? dsRes.value : []);
      setDistillationJobs(jobsRes.status === 'fulfilled' ? jobsRes.value : []);
      setDistillationCheckpoints(ckptRes.status === 'fulfilled' ? ckptRes.value : []);

      if (rejected.length > 0) {
        const firstErr = rejected[0]?.reason;
        if (rejected.some((r) => isForbiddenApiError(r.reason))) {
          setDistillForbidden(true);
          setDistillError('当前凭据无权查看蒸馏数据集与检查点血缘（HTTP 403），会话状态未受影响。');
        } else if (!isAbortError(firstErr)) {
          setDistillError(formatOpsError(firstErr));
        }
      }
    } finally {
      if (distillAbortRef.current === controller) {
        distillAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setDistillLoading(false);
      }
    }
  }, [getLiveSessionGen, handleUnauthorized, session]);

  useEffect(() => {
    if (activeSubTab !== 'distillation' || token.length === 0 || session === null) {
      return;
    }
    void fetchDistillationScoped();
    return () => {
      distillAbortRef.current?.abort();
      distillAbortRef.current = null;
    };
  }, [activeSubTab, fetchDistillationScoped, refreshTrigger, session, sessionGen, token]);

  // ── Shared Mutation Runner ──
  const runScopedMutation = useCallback(
    async (
      fn: (reqToken: string, reqGen: number) => Promise<string | null>,
      refreshFn: () => Promise<void>,
      allowWhileStopped = false,
    ): Promise<boolean> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0 || busyAction) {
        return false;
      }
      if (allowWhileStopped ? isGuardUncertain : isGuardBlocked) {
        setFeedback({
          tone: 'warning',
          text: guardBannerText ?? '当前守卫状态禁止执行此变更操作，请先同步最新运行态。',
        });
        return false;
      }
      setBusyAction(true);
      setFeedback(null);
      try {
        const msg = await fn(reqToken, reqGen);
        if (getLiveSessionGen() !== reqGen) {
          return false;
        }
        if (msg !== null) {
          setFeedback({ tone: 'success', text: msg });
        }
        await refreshFn();
        return true;
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen) {
          return false;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return false;
        }
        if (isConflictOrStoppedError(err)) {
          markGuardStale(reqGen);
        }
        setFeedback({ tone: 'danger', text: formatOpsError(err) });
        return false;
      } finally {
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [
      busyAction,
      getLiveSessionGen,
      guardBannerText,
      handleUnauthorized,
      isGuardBlocked,
      isGuardUncertain,
      markGuardStale,
    ],
  );

  // ── Distillation Revocation Form ──
  const datasetNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ds of trainingDatasets) {
      map.set(ds.datasetId, ds.name);
    }
    return map;
  }, [trainingDatasets]);

  const handleRevokeTrainingSourceSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (isGuardBlocked) {
      return;
    }
    const trimmedSource = revokedSourceRef.trim();
    const trimmedReason = revokeReason.trim();
    if (trimmedSource.length === 0) {
      setFeedback({
        tone: 'warning',
        text: 'Revoked source reference is required (e.g. memory:<uuid> or doc:...).',
      });
      return;
    }
    if (trimmedReason.length === 0) {
      setFeedback({
        tone: 'warning',
        text: 'Revocation reason is required for audit trail accountability.',
      });
      return;
    }
    let maxLineageNodes: number | undefined;
    if (revokeMaxNodes.trim().length > 0) {
      const parsed = parsePositiveSafeIntInput(revokeMaxNodes, 'maxLineageNodes');
      if (!parsed.ok) {
        setFeedback({ tone: 'warning', text: parsed.message });
        return;
      }
      if (parsed.value > 4096) {
        setFeedback({ tone: 'warning', text: 'maxLineageNodes cannot exceed 4096.' });
        return;
      }
      maxLineageNodes = parsed.value;
    }
    setPendingSourceRevokeConfirm({
      revokedSourceRef: trimmedSource,
      reason: trimmedReason,
      ...(maxLineageNodes !== undefined ? { maxLineageNodes } : {}),
    });
  };

  const executeConfirmedRevokeTrainingSource = async (target: {
    readonly revokedSourceRef: string;
    readonly reason: string;
    readonly maxLineageNodes?: number;
  }): Promise<void> => {
    const ok = await runScopedMutation(async (reqToken, reqGen) => {
      const res = await revokeTrainingSourceApi(reqToken, {
        revokedSourceRef: target.revokedSourceRef,
        reason: target.reason,
        ...(target.maxLineageNodes !== undefined
          ? { maxLineageNodes: target.maxLineageNodes }
          : {}),
      });
      if (getLiveSessionGen() === reqGen) {
        setLastDistillRevocation(res);
      }
      return `Training source ${target.revokedSourceRef} revoked and quarantine cascade executed.`;
    }, fetchDistillationScoped);
    if (ok) {
      setRevokedSourceRef('');
      setRevokeReason('');
      setRevokeMaxNodes('');
    }
  };

  const tabItems: readonly TabItem[] = [
    {
      id: 'experiments',
      label: 'Evolution & A/B/C Lab',
      ...(activeSubTab === 'experiments' || experiments.length > 0
        ? { count: experiments.length }
        : {}),
    },
    {
      id: 'self-rd',
      label: 'Self-R&D & Canary',
      ...(activeSubTab === 'self-rd' || canaryRollouts.length > 0
        ? { count: canaryRollouts.length }
        : {}),
    },
    {
      id: 'distillation',
      label: 'Model Distillation & Lineage',
      ...(activeSubTab === 'distillation' || trainingDatasets.length > 0
        ? { count: trainingDatasets.length }
        : {}),
    },
  ];

  const handleSubTabChange = (nextId: string): void => {
    setFeedback(null);
    navigate({ space: 'ops', category: 'evolution', subTab: resolveEvolutionSubTab(nextId) });
  };

  const handleManualRefresh = (): void => {
    setFeedback(null);
    if (activeSubTab === 'experiments') {
      void fetchExperimentsScoped();
    } else if (activeSubTab === 'self-rd') {
      void fetchSelfRdScoped();
    } else {
      void fetchDistillationScoped();
    }
  };

  return (
    <div className="ops-page">
      <header className="ops-page-header">
        <div className="ops-page-heading">
          <div className="ops-page-title-row">
            <h1 className="ops-page-title">Evolution Lab</h1>
            <Badge tone="info" size="sm">
              Category 7
            </Badge>
          </div>
          <p className="ops-page-subtitle">
            演进变更提案与 A/B/C 实验经济学、受控 Self-R&amp;D 诊断与灰度发布回滚、垂直模型蒸馏血缘与防伪遗忘级联隔离。
          </p>
        </div>
        <div className="ops-page-actions">
          {activeSubTab === 'experiments' && selectedExperimentId.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              loading={expInspectLoading}
              onClick={() =>
                void inspectExperiment(selectedExperimentId, { forceReport: true })
              }
            >
              刷新实验报告
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            loading={expListLoading || expInspectLoading || selfRdLoading || distillLoading}
            onClick={handleManualRefresh}
          >
            刷新当前视图
          </Button>
        </div>
      </header>

      {guardBannerText !== null && (
        <div
          className={`ops-banner ${
            guardState === 'stopped' || guardState === 'error'
              ? 'ops-banner--danger'
              : 'ops-banner--warning'
          }`}
          role="alert"
        >
          <div className="ops-banner-body">
            <span className="ops-banner-title">
              运行态安全守卫（guardState={guardState}
              {guardStale ? ' · stale' : ''}）
            </span>
            <span>{guardBannerText}</span>
          </div>
          <Button variant="secondary" size="sm" onClick={() => void refreshCore(getLiveSessionGen())}>
            同步守卫状态
          </Button>
        </div>
      )}

      {feedback !== null && (
        <div className={`ops-banner ops-banner--${feedback.tone}`} role="status">
          <div className="ops-banner-body">{feedback.text}</div>
          <Button variant="ghost" size="sm" onClick={() => setFeedback(null)}>
            关闭
          </Button>
        </div>
      )}

      <div className="ops-subtab-bar">
        <Tabs
          items={tabItems}
          activeId={activeSubTab}
          onChange={handleSubTabChange}
          ariaLabel="Evolution Lab 子模块"
        />
      </div>

      {/* ==================================================================== */}
      {/* Sub-tab 1: Evolution & A/B/C Lab                                     */}
      {/* ==================================================================== */}
      {activeSubTab === 'experiments' && (
        <>
          {expError !== null && (
            <ErrorState
              compact
              title={expForbidden ? '无权访问演进实验室（403）' : '演进实验室数据加载失败'}
              message={expError}
              onRetry={() => void fetchExperimentsScoped()}
            />
          )}

          {expInspectError !== null && (
            <ErrorState
              compact
              title={
                expInspectForbidden ? '无权访问所选实验详情/报告（403）' : '实验详情/报告加载失败'
              }
              message={expInspectError}
              onRetry={() => {
                if (selectedExperimentId.length > 0) {
                  void inspectExperiment(selectedExperimentId, { forceReport: true });
                }
              }}
            />
          )}

          {expListLoading && changeProposals.length === 0 && experiments.length === 0 && expError === null ? (
            <LoadingState compact label="正在加载变更提案与 A/B/C 实验…" />
          ) : (
            !expForbidden && (
              <EvolutionLabTab
                proposals={changeProposals}
                experiments={experiments}
                selectedExperimentId={selectedExperimentId}
                experimentDetail={experimentDetail}
                experimentReport={experimentReport}
                busyAction={busyAction}
                guardBlocked={!isGuardActive}
                onValidationError={(msg) => setFeedback({ tone: 'warning', text: msg })}
                onSelectExperiment={handleSelectExperiment}
                onRefreshExperimentReport={async (expId) => {
                  if (selectedExperimentIdRef.current !== expId) {
                    selectedExperimentIdRef.current = expId;
                    setSelectedExperimentId(expId);
                  }
                  await inspectExperiment(expId, { forceReport: true });
                }}
                onProposeChange={async (input) =>
                  await runScopedMutation(async (reqToken) => {
                    await proposeChangeApi(reqToken, input);
                    return 'Change proposal submitted.';
                  }, fetchExperimentsScoped)
                }
                onDecideProposal={async (proposalId, input) =>
                  await runScopedMutation(async (reqToken) => {
                    await decideChangeProposalApi(reqToken, proposalId, input);
                    return `Proposal decision (${input.decision}) recorded.`;
                  }, fetchExperimentsScoped)
                }
              />
            )
          )}
        </>
      )}

      {/* ==================================================================== */}
      {/* Sub-tab 2: Self-R&D & Canary                                         */}
      {/* ==================================================================== */}
      {activeSubTab === 'self-rd' && (
        <>
          {selfRdError !== null && (
            <ErrorState
              compact
              title={selfRdForbidden ? '无权访问 Self-R&D 与灰度发布（403）' : 'Self-R&D 数据加载失败'}
              message={selfRdError}
              onRetry={() => void fetchSelfRdScoped()}
            />
          )}

          {selfRdLoading &&
          diagnosisFindings.length === 0 &&
          systemProposals.length === 0 &&
          canaryRollouts.length === 0 &&
          selfRdError === null ? (
            <LoadingState compact label="正在加载自诊断发现、构建证明与灰度发布状态…" />
          ) : (
            !selfRdForbidden && (
              <SelfRdTab
                findings={diagnosisFindings}
                lastDiagnosisScan={lastDiagnosisScan}
                proposals={systemProposals}
                attestations={buildAttestations}
                decisions={releaseDecisions}
                rollouts={canaryRollouts}
                telemetry={canaryTelemetry}
                rollbackLogs={rollbackLogs}
                busyAction={busyAction}
                guardBlocked={!isGuardActive}
                guardUncertain={isGuardUncertain}
                onValidationError={(msg) => setFeedback({ tone: 'warning', text: msg })}
                onRunSelfDiagnosisScan={async (input) =>
                  await runScopedMutation(
                    async (reqToken, reqGen) => {
                      const res = await runSelfDiagnosisScanApi(reqToken, input);
                      if (getLiveSessionGen() === reqGen) {
                        setLastDiagnosisScan(res);
                      }
                      return `Self-diagnosis scan completed (${res.findings.length} findings).`;
                    },
                    fetchSelfRdScoped,
                    false,
                  )
                }
                onExecuteManualRollback={async (rolloutId, input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await executeManualSystemRollbackApi(reqToken, rolloutId, input);
                      return `Manual rollback executed for rollout ${rolloutId.slice(0, 8)}.`;
                    },
                    fetchSelfRdScoped,
                    true,
                  )
                }
              />
            )
          )}
        </>
      )}

      {/* ==================================================================== */}
      {/* Sub-tab 3: Model Distillation & Lineage                              */}
      {/* ==================================================================== */}
      {activeSubTab === 'distillation' && (
        <section className="ops-section">
          <div className="ops-section-header">
            <h2 className="ops-section-title">
              Vertical Model Distillation Research &amp; Anti-Fake-Unlearning Revocation
            </h2>
            <div className="ops-header-meta">
              <Badge tone="info" size="sm">
                {trainingDatasets.length} datasets
              </Badge>
              <Badge tone="neutral" size="sm">
                {distillationJobs.length} jobs
              </Badge>
              <Badge
                tone={
                  distillationCheckpoints.some((c) => c.status === 'QUARANTINED')
                    ? 'danger'
                    : 'neutral'
                }
                size="sm"
              >
                {distillationCheckpoints.length} checkpoints
              </Badge>
            </div>
          </div>

          {distillError !== null && (
            <ErrorState
              compact
              title={distillForbidden ? '无权访问模型蒸馏血缘（403）' : '模型蒸馏数据加载失败'}
              message={distillError}
              onRetry={() => void fetchDistillationScoped()}
            />
          )}

          {distillLoading &&
          trainingDatasets.length === 0 &&
          distillationJobs.length === 0 &&
          distillationCheckpoints.length === 0 &&
          distillError === null ? (
            <LoadingState compact label="正在加载训练数据集、蒸馏任务与检查点…" />
          ) : (
            !distillForbidden && (
              <>
                <h3 className="ops-subsection-title">
                  Training Datasets ({trainingDatasets.length})
                </h3>
                {trainingDatasets.length === 0 ? (
                  <EmptyState
                    compact
                    title="暂无训练数据集"
                    description="No training datasets registered yet."
                  />
                ) : (
                  <div className="ops-table-wrap scroll-x">
                    <table className="ops-table">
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
                              <div className="ops-header-meta">
                                <strong>{ds.name}</strong>
                                <Badge tone="info" size="sm">
                                  {ds.split}
                                </Badge>
                              </div>
                              <div className="ops-mono ops-muted">{ds.datasetId}</div>
                            </td>
                            <td>
                              <Badge tone={datasetStatusTone(ds.status)} size="sm">
                                {ds.status}
                              </Badge>
                            </td>
                            <td className="ops-mono">
                              <div>{ds.rightsRef}</div>
                              <div className="ops-muted">
                                tosAllow={String(ds.providerTosAllowsDistillation)} · piiCleared=
                                {String(ds.piiCleared)}
                              </div>
                            </td>
                            <td className="ops-mono">
                              <div>{ds.residencyRegion}</div>
                              <div className="ops-muted">{ds.expiresAtIso}</div>
                            </td>
                            <td className="ops-mono">{ds.sourceRefs.join(', ') || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <h3 className="ops-subsection-title">
                  Distillation Jobs ({distillationJobs.length})
                </h3>
                {distillationJobs.length === 0 ? (
                  <EmptyState
                    compact
                    title="暂无蒸馏任务"
                    description="No distillation jobs created yet."
                  />
                ) : (
                  <div className="ops-table-wrap scroll-x">
                    <table className="ops-table">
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
                            <td className="ops-mono">
                              <div>{job.jobId}</div>
                              <div className="ops-muted">
                                dataset: {datasetNameById.get(job.datasetId) ?? job.datasetId}
                              </div>
                            </td>
                            <td className="ops-mono">
                              <div>
                                {job.teacherModelRef} → {job.studentBaseRef}
                              </div>
                              <div className="ops-muted">
                                baseline: {job.baselineComparisonRef}
                              </div>
                            </td>
                            <td>
                              <Badge tone={jobStatusTone(job.status)} size="sm">
                                {job.status}
                              </Badge>
                            </td>
                            <td className="ops-mono ops-tabular">
                              <div>{formatMicroUsdString(job.actualCostMicroUsd)}</div>
                              <div className="ops-muted">
                                cap {formatMicroUsdString(job.researchBudgetCapMicroUsd)}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <h3 className="ops-subsection-title">
                  Distillation Checkpoints ({distillationCheckpoints.length})
                </h3>
                {distillationCheckpoints.length === 0 ? (
                  <EmptyState
                    compact
                    title="暂无蒸馏检查点"
                    description="No distillation checkpoints submitted yet."
                  />
                ) : (
                  <div className="ops-table-wrap scroll-x">
                    <table className="ops-table">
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
                            <td className="ops-mono">
                              <div>{ckpt.checkpointId}</div>
                              <div className="ops-muted">
                                job: {ckpt.jobId} · v{ckpt.version}
                              </div>
                            </td>
                            <td>
                              <Badge tone={checkpointStatusTone(ckpt.status)} size="sm">
                                {ckpt.status}
                              </Badge>
                            </td>
                            <td className="ops-mono">{String(ckpt.holdoutNonInferior)}</td>
                            <td className="ops-mono ops-tabular">
                              {formatMicroUsdString(ckpt.netEconomicGainMicroUsd)}
                            </td>
                            <td className="ops-mono">{ckpt.registeredCapabilityId ?? '—'}</td>
                            <td className="ops-mono ops-muted">{ckpt.quarantineReason ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <h3 className="ops-subsection-title">
                  Revoke Training Source (Anti-Fake-Unlearning Quarantine Cascade)
                </h3>
                <form
                  className="ops-form-row ops-form-row--borderless"
                  onSubmit={handleRevokeTrainingSourceSubmit}
                >
                  <label className="ops-field ops-field--wide">
                    <span>Revoked Source Ref (Required)</span>
                    <input
                      type="text"
                      placeholder="memory:<uuid> or doc:corpus-v1"
                      value={revokedSourceRef}
                      onChange={(e) => setRevokedSourceRef(e.target.value)}
                      required
                    />
                  </label>
                  <label className="ops-field ops-field--wide">
                    <span>Revocation Reason (Required)</span>
                    <input
                      type="text"
                      placeholder="Upstream takedown / rights revoked"
                      value={revokeReason}
                      onChange={(e) => setRevokeReason(e.target.value)}
                      required
                    />
                  </label>
                  <label className="ops-field">
                    <span>Max Lineage Nodes</span>
                    <input
                      type="text"
                      placeholder="4096"
                      value={revokeMaxNodes}
                      onChange={(e) => setRevokeMaxNodes(e.target.value)}
                    />
                  </label>
                  <Button
                    type="submit"
                    variant="danger"
                    size="sm"
                    disabled={busyAction || isGuardBlocked}
                  >
                    Revoke Source &amp; Quarantine Cascade
                  </Button>
                </form>

                {lastDistillRevocation !== null && (
                  <div className="ops-banner ops-banner--warning">
                    <div className="ops-banner-body">
                      <div>
                        <strong>Last Source Revocation Cascade:</strong>{' '}
                        <span className="ops-mono">{lastDistillRevocation.revokedSourceRef}</span>{' '}
                        (lineageClosureComplete=
                        {String(lastDistillRevocation.lineageClosureComplete)})
                      </div>
                      <div className="ops-mono">
                        taintedDatasets={lastDistillRevocation.taintedDatasetIds.length} ·
                        abortedJobs={lastDistillRevocation.abortedJobIds.length} ·
                        quarantinedCheckpoints=
                        {lastDistillRevocation.quarantinedCheckpointIds.length} ·
                        quarantinedCapabilities=
                        {lastDistillRevocation.quarantinedCapabilityIds.length}
                      </div>
                      <div>{lastDistillRevocation.disclosureNote}</div>
                    </div>
                  </div>
                )}
              </>
            )
          )}
        </section>
      )}

      <ConfirmDialog
        open={pendingSourceRevokeConfirm !== null}
        onClose={() => setPendingSourceRevokeConfirm(null)}
        onConfirm={() => {
          if (pendingSourceRevokeConfirm === null) {
            return;
          }
          const target = pendingSourceRevokeConfirm;
          setPendingSourceRevokeConfirm(null);
          void executeConfirmedRevokeTrainingSource(target);
        }}
        title="确认撤销训练数据源并执行级联隔离？"
        description={
          pendingSourceRevokeConfirm !== null
            ? `即将不可逆撤销训练数据源「${pendingSourceRevokeConfirm.revokedSourceRef}」（原因：${pendingSourceRevokeConfirm.reason}）。系统将执行防伪遗忘反向血缘级联，污染关联数据集、中止蒸馏任务并隔离衍生检查点与能力（最大扫描节点：${pendingSourceRevokeConfirm.maxLineageNodes ?? 4096}）。`
            : ''
        }
        confirmLabel="确认撤销并级联隔离"
        cancelLabel="取消"
        tone="danger"
        busy={busyAction}
      />
    </div>
  );
}
