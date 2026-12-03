import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  acceptFulfillmentApi,
  authorizeCommitmentApi,
  captureSloSnapshotApi,
  createBackupSnapshotApi,
  createProductApi,
  createProjectApi,
  evaluateArtifactGcPlanApi,
  evaluateAssetRetirementApi,
  evaluatePerformanceAttributionApi,
  executeAssetRetirementApi,
  executeContinuityDrillApi,
  executeDrDrillApi,
  fetchAssetInventoryHealth,
  fetchAssetRetirements,
  fetchBackupSnapshots,
  fetchCommercialFacts,
  fetchCommitments,
  fetchContinuityDrills,
  fetchContinuityPlans,
  fetchDegradationState,
  fetchOperationWindows,
  fetchProducts,
  fetchProjects,
  fetchRecoveryDrills,
  fetchRetrospectives,
  fetchRevenueSummary,
  fetchSloSnapshots,
  fetchSupportCases,
  fetchTechDebtItems,
  observeOrderRefApi,
  OpcApiError,
  openSupportCaseApi,
  proposeEstimatedRevenueApi,
  publishProductVersionApi,
  reconcileCommercialFactApi,
  recordCommercialFactApi,
  recordFulfillmentApi,
  recordRetrospectiveApi,
  registerContinuityPlanApi,
  registerCustomerRefApi,
  registerOperationWindowApi,
  registerTechDebtItemApi,
  runOfflineReplayDebugApi,
  transitionCommitmentApi,
  transitionDegradationTierApi,
  transitionOperationWindowApi,
  transitionProductApi,
  transitionProjectApi,
  transitionSupportCaseApi,
  transitionTechDebtItemApi,
  type ArtifactGcPlanResultDto,
  type AssetInventoryHealthDto,
  type AssetRetirementReadinessDto,
  type AssetRetirementRecordDto,
  type BackupSnapshotDto,
  type CommercialFactListEntryDto,
  type ContinuityDrillRecordDto,
  type ContinuityPlanDto,
  type CurrentDegradationStateDto,
  type CustomerCommitmentListEntryDto,
  type OfflineReplayDebugResultDto,
  type OperationWindowDto,
  type OperationalRetrospectiveDto,
  type PerformanceAttributionViewDto,
  type ProductListEntryDto,
  type ProjectDto,
  type RecoveryDrillDto,
  type RevenueFiveStateSummaryDto,
  type SloSnapshotDto,
  type SupportCaseDto,
  type TechDebtItemDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import { BusinessRevenueTab } from '../../components/BusinessRevenueTab';
import { MaturityContinuityTab } from '../../components/MaturityContinuityTab';
import { ReplayDrTab } from '../../components/ReplayDrTab';
import {
  Badge,
  Button,
  ErrorState,
  LoadingState,
  Tabs,
  type TabItem,
} from '../../design-system/components';
import './ops-pages.css';

export interface OpsSystemOpsPageProps {
  readonly refreshTrigger?: number | undefined;
}

type SystemSubTab = 'reliability' | 'maturity' | 'business';

interface BannerFeedback {
  readonly tone: 'success' | 'warning' | 'danger' | 'info';
  readonly text: string;
}

type MaturityEndpointKey =
  | 'windows'
  | 'snapshots'
  | 'retrospectives'
  | 'techDebt'
  | 'assetInventory'
  | 'assetRetirements'
  | 'continuityPlans'
  | 'continuityDrills'
  | 'degradationState';

type MaturitySectionKey = 'slo' | 'assets' | 'continuity';

interface MaturityEndpointError {
  readonly key: MaturityEndpointKey;
  readonly section: MaturitySectionKey;
  readonly sectionTitle: string;
  readonly label: string;
  readonly forbidden: boolean;
  readonly message: string;
}

const MATURITY_SECTIONS: readonly {
  readonly section: MaturitySectionKey;
  readonly title: string;
}[] = [
  { section: 'slo', title: '1. SLO Windows, Cognitive Health & Retrospectives' },
  { section: 'assets', title: '2. Asset Inventory Health, Tech Debt & Controlled Retirement' },
  { section: 'continuity', title: '3. Provider Continuity & 5-Tier Degradation Ladder' },
];

const MATURITY_ENDPOINT_META: Readonly<
  Record<
    MaturityEndpointKey,
    {
      readonly section: MaturitySectionKey;
      readonly sectionTitle: string;
      readonly label: string;
    }
  >
> = {
  windows: {
    section: 'slo',
    sectionTitle: '1. SLO Windows, Cognitive Health & Retrospectives',
    label: 'Operation Windows',
  },
  snapshots: {
    section: 'slo',
    sectionTitle: '1. SLO Windows, Cognitive Health & Retrospectives',
    label: 'SLO Snapshots',
  },
  retrospectives: {
    section: 'slo',
    sectionTitle: '1. SLO Windows, Cognitive Health & Retrospectives',
    label: 'Operational Retrospectives',
  },
  techDebt: {
    section: 'assets',
    sectionTitle: '2. Asset Inventory Health, Tech Debt & Controlled Retirement',
    label: 'Tech Debt Ledger',
  },
  assetInventory: {
    section: 'assets',
    sectionTitle: '2. Asset Inventory Health, Tech Debt & Controlled Retirement',
    label: 'Asset Inventory Health',
  },
  assetRetirements: {
    section: 'assets',
    sectionTitle: '2. Asset Inventory Health, Tech Debt & Controlled Retirement',
    label: 'Asset Retirements',
  },
  continuityPlans: {
    section: 'continuity',
    sectionTitle: '3. Provider Continuity & 5-Tier Degradation Ladder',
    label: 'Continuity Plans',
  },
  continuityDrills: {
    section: 'continuity',
    sectionTitle: '3. Provider Continuity & 5-Tier Degradation Ladder',
    label: 'Continuity Drills',
  },
  degradationState: {
    section: 'continuity',
    sectionTitle: '3. Provider Continuity & 5-Tier Degradation Ladder',
    label: 'Degradation State',
  },
};

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function isConflictOrStoppedError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 409 || err.code === 'CONFLICT_CAS' || err.code === 'COMPANY_STOPPED')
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

function resolveSystemSubTab(raw: string | undefined): SystemSubTab {
  if (raw === 'maturity' || raw === 'business' || raw === 'reliability') {
    return raw;
  }
  return 'reliability';
}

export function OpsSystemOpsPage({ refreshTrigger }: OpsSystemOpsPageProps) {
  const { token, session, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const { guardState, guardStale, refreshCore, markGuardStale } = useWorkspaceData();
  const { route, navigate } = useRouter();

  const activeSubTab: SystemSubTab =
    route.space === 'ops' && route.category === 'system'
      ? resolveSystemSubTab(route.subTab)
      : 'reliability';

  const tokenRef = useRef<string>(token);
  tokenRef.current = token;

  const isGuardActive = guardState === 'active' && !guardStale;
  const isGuardBlocked = !isGuardActive;
  const isGuardUncertain = guardState === 'loading' || guardState === 'error' || guardStale;

  const guardBannerText = useMemo<string | null>(() => {
    if (guardState === 'stopped') {
      return '公司已处于紧急暂停状态（STOPPED）：常规运维窗口/债务/商业写入操作已禁用；授权只读查询、离线回放与 DR 演练、GC 计划评估、只读归因与商业事实对账（ReconcileFact）仍可用。';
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

  // ── Sub-tab 1: Replay & DR Reliability ──
  const [replayResult, setReplayResult] = useState<OfflineReplayDebugResultDto | null>(null);
  const [backupSnapshots, setBackupSnapshots] = useState<readonly BackupSnapshotDto[]>([]);
  const [recoveryDrills, setRecoveryDrills] = useState<readonly RecoveryDrillDto[]>([]);
  const [gcPlanResult, setGcPlanResult] = useState<ArtifactGcPlanResultDto | null>(null);
  const [drLoading, setDrLoading] = useState<boolean>(false);
  const [drError, setDrError] = useState<string | null>(null);
  const [drForbidden, setDrForbidden] = useState<boolean>(false);
  const drAbortRef = useRef<AbortController | null>(null);
  const replayAbortRef = useRef<AbortController | null>(null);
  const gcAbortRef = useRef<AbortController | null>(null);

  // ── Sub-tab 2: Maturity & Continuity ──
  const [operationWindows, setOperationWindows] = useState<readonly OperationWindowDto[]>([]);
  const [sloSnapshots, setSloSnapshots] = useState<readonly SloSnapshotDto[]>([]);
  const [retrospectives, setRetrospectives] = useState<readonly OperationalRetrospectiveDto[]>([]);
  const [techDebtItems, setTechDebtItems] = useState<readonly TechDebtItemDto[]>([]);
  const [assetInventoryHealth, setAssetInventoryHealth] = useState<AssetInventoryHealthDto | null>(
    null,
  );
  const [retirementEvaluation, setRetirementEvaluation] =
    useState<AssetRetirementReadinessDto | null>(null);
  const [assetRetirements, setAssetRetirements] = useState<readonly AssetRetirementRecordDto[]>([]);
  const [continuityPlans, setContinuityPlans] = useState<readonly ContinuityPlanDto[]>([]);
  const [continuityDrills, setContinuityDrills] = useState<readonly ContinuityDrillRecordDto[]>([]);
  const [degradationState, setDegradationState] = useState<CurrentDegradationStateDto | null>(null);
  const [maturityLoading, setMaturityLoading] = useState<boolean>(false);
  const [maturityLoadedOnce, setMaturityLoadedOnce] = useState<boolean>(false);
  const [maturityEndpointErrors, setMaturityEndpointErrors] = useState<
    Partial<Record<MaturityEndpointKey, MaturityEndpointError>>
  >({});
  const maturityAbortRef = useRef<AbortController | null>(null);
  const retirementEvalAbortRef = useRef<AbortController | null>(null);

  // ── Sub-tab 3: Business & Revenue ──
  const [projects, setProjects] = useState<readonly ProjectDto[]>([]);
  const [products, setProducts] = useState<readonly ProductListEntryDto[]>([]);
  const [commitments, setCommitments] = useState<readonly CustomerCommitmentListEntryDto[]>([]);
  const [supportCases, setSupportCases] = useState<readonly SupportCaseDto[]>([]);
  const [revenueSummary, setRevenueSummary] = useState<RevenueFiveStateSummaryDto | null>(null);
  const [commercialFacts, setCommercialFacts] = useState<readonly CommercialFactListEntryDto[]>([]);
  const [attributionResult, setAttributionResult] = useState<PerformanceAttributionViewDto | null>(
    null,
  );
  const [businessLoading, setBusinessLoading] = useState<boolean>(false);
  const [businessError, setBusinessError] = useState<string | null>(null);
  const [businessForbidden, setBusinessForbidden] = useState<boolean>(false);
  const businessAbortRef = useRef<AbortController | null>(null);
  const attributionAbortRef = useRef<AbortController | null>(null);

  // Reset all scoped state on session switch
  useEffect(() => {
    drAbortRef.current?.abort();
    drAbortRef.current = null;
    replayAbortRef.current?.abort();
    replayAbortRef.current = null;
    gcAbortRef.current?.abort();
    gcAbortRef.current = null;
    maturityAbortRef.current?.abort();
    maturityAbortRef.current = null;
    retirementEvalAbortRef.current?.abort();
    retirementEvalAbortRef.current = null;
    businessAbortRef.current?.abort();
    businessAbortRef.current = null;
    attributionAbortRef.current?.abort();
    attributionAbortRef.current = null;

    setBusyAction(false);
    setFeedback(null);

    setReplayResult(null);
    setBackupSnapshots([]);
    setRecoveryDrills([]);
    setGcPlanResult(null);
    setDrError(null);
    setDrForbidden(false);

    setOperationWindows([]);
    setSloSnapshots([]);
    setRetrospectives([]);
    setTechDebtItems([]);
    setAssetInventoryHealth(null);
    setRetirementEvaluation(null);
    setAssetRetirements([]);
    setContinuityPlans([]);
    setContinuityDrills([]);
    setDegradationState(null);
    setMaturityLoadedOnce(false);
    setMaturityEndpointErrors({});

    setProjects([]);
    setProducts([]);
    setCommitments([]);
    setSupportCases([]);
    setRevenueSummary(null);
    setCommercialFacts([]);
    setAttributionResult(null);
    setBusinessError(null);
    setBusinessForbidden(false);
  }, [sessionGen]);

  useEffect(() => {
    return () => {
      drAbortRef.current?.abort();
      replayAbortRef.current?.abort();
      gcAbortRef.current?.abort();
      maturityAbortRef.current?.abort();
      retirementEvalAbortRef.current?.abort();
      businessAbortRef.current?.abort();
      attributionAbortRef.current?.abort();
    };
  }, []);

  // ── Scoped Fetch 1: Replay & DR Reliability ──
  const fetchReliabilityScoped = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0 || session === null) {
      return;
    }

    drAbortRef.current?.abort();
    const controller = new AbortController();
    drAbortRef.current = controller;

    setDrLoading(true);
    setDrError(null);
    setDrForbidden(false);

    try {
      const [backupsRes, drillsRes] = await Promise.allSettled([
        fetchBackupSnapshots(reqToken, controller.signal),
        fetchRecoveryDrills(reqToken, controller.signal),
      ]);
      if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
        return;
      }

      const rejected = [backupsRes, drillsRes].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      if (rejected.some((r) => isUnauthorizedApiError(r.reason))) {
        handleUnauthorized(undefined, reqGen);
        return;
      }

      setBackupSnapshots(backupsRes.status === 'fulfilled' ? backupsRes.value : []);
      setRecoveryDrills(drillsRes.status === 'fulfilled' ? drillsRes.value : []);

      if (rejected.length > 0) {
        const firstErr = rejected[0]?.reason;
        if (rejected.some((r) => isForbiddenApiError(r.reason))) {
          setDrForbidden(true);
          setDrError('当前凭据无权查看备份与容灾演练记录（HTTP 403），会话状态未受影响。');
        } else if (!isAbortError(firstErr)) {
          setDrError(formatOpsError(firstErr));
        }
      }
    } finally {
      if (drAbortRef.current === controller) {
        drAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setDrLoading(false);
      }
    }
  }, [getLiveSessionGen, handleUnauthorized, session]);

  useEffect(() => {
    if (activeSubTab !== 'reliability' || token.length === 0 || session === null) {
      return;
    }
    void fetchReliabilityScoped();
    return () => {
      drAbortRef.current?.abort();
      drAbortRef.current = null;
    };
  }, [activeSubTab, fetchReliabilityScoped, refreshTrigger, session, sessionGen, token]);

  // ── Scoped Fetch 2: Maturity & Continuity (per-endpoint / per-section 403 & error isolation) ──
  const fetchMaturityScoped = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0 || session === null) {
      return;
    }

    maturityAbortRef.current?.abort();
    const controller = new AbortController();
    maturityAbortRef.current = controller;

    setMaturityLoading(true);
    setMaturityEndpointErrors({});

    try {
      const results = await Promise.allSettled([
        fetchOperationWindows(reqToken, controller.signal),
        fetchSloSnapshots(reqToken, undefined, controller.signal),
        fetchRetrospectives(reqToken, undefined, controller.signal),
        fetchTechDebtItems(reqToken, controller.signal),
        fetchAssetInventoryHealth(reqToken, controller.signal),
        fetchAssetRetirements(reqToken, controller.signal),
        fetchContinuityPlans(reqToken, controller.signal),
        fetchContinuityDrills(reqToken, controller.signal),
        fetchDegradationState(reqToken, controller.signal),
      ]);
      if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
        return;
      }

      const [
        winRes,
        snapRes,
        retroRes,
        debtRes,
        invRes,
        retRes,
        planRes,
        drillRes,
        degRes,
      ] = results;

      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (rejected.some((r) => isUnauthorizedApiError(r.reason))) {
        handleUnauthorized(undefined, reqGen);
        return;
      }

      const nextErrors: Partial<Record<MaturityEndpointKey, MaturityEndpointError>> = {};
      const recordEndpointFailure = (key: MaturityEndpointKey, reason: unknown): void => {
        if (isAbortError(reason)) {
          return;
        }
        const meta = MATURITY_ENDPOINT_META[key];
        const forbidden = isForbiddenApiError(reason);
        nextErrors[key] = {
          key,
          section: meta.section,
          sectionTitle: meta.sectionTitle,
          label: meta.label,
          forbidden,
          message: forbidden
            ? `当前凭据无权查看 ${meta.label}（HTTP 403），其他已授权区块不受影响。`
            : formatOpsError(reason),
        };
      };

      if (winRes.status === 'fulfilled') setOperationWindows(winRes.value);
      else {
        setOperationWindows([]);
        recordEndpointFailure('windows', winRes.reason);
      }

      if (snapRes.status === 'fulfilled') setSloSnapshots(snapRes.value);
      else {
        setSloSnapshots([]);
        recordEndpointFailure('snapshots', snapRes.reason);
      }

      if (retroRes.status === 'fulfilled') setRetrospectives(retroRes.value);
      else {
        setRetrospectives([]);
        recordEndpointFailure('retrospectives', retroRes.reason);
      }

      if (debtRes.status === 'fulfilled') setTechDebtItems(debtRes.value);
      else {
        setTechDebtItems([]);
        recordEndpointFailure('techDebt', debtRes.reason);
      }

      if (invRes.status === 'fulfilled') setAssetInventoryHealth(invRes.value);
      else {
        setAssetInventoryHealth(null);
        recordEndpointFailure('assetInventory', invRes.reason);
      }

      if (retRes.status === 'fulfilled') setAssetRetirements(retRes.value);
      else {
        setAssetRetirements([]);
        recordEndpointFailure('assetRetirements', retRes.reason);
      }

      if (planRes.status === 'fulfilled') setContinuityPlans(planRes.value);
      else {
        setContinuityPlans([]);
        recordEndpointFailure('continuityPlans', planRes.reason);
      }

      if (drillRes.status === 'fulfilled') setContinuityDrills(drillRes.value);
      else {
        setContinuityDrills([]);
        recordEndpointFailure('continuityDrills', drillRes.reason);
      }

      if (degRes.status === 'fulfilled') setDegradationState(degRes.value);
      else {
        setDegradationState(null);
        recordEndpointFailure('degradationState', degRes.reason);
      }

      setMaturityEndpointErrors(nextErrors);
      setMaturityLoadedOnce(true);
    } finally {
      if (maturityAbortRef.current === controller) {
        maturityAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setMaturityLoading(false);
      }
    }
  }, [getLiveSessionGen, handleUnauthorized, session]);

  useEffect(() => {
    if (activeSubTab !== 'maturity' || token.length === 0 || session === null) {
      return;
    }
    void fetchMaturityScoped();
    return () => {
      maturityAbortRef.current?.abort();
      maturityAbortRef.current = null;
    };
  }, [activeSubTab, fetchMaturityScoped, refreshTrigger, session, sessionGen, token]);

  // ── Scoped Fetch 3: Business & Revenue ──
  const fetchBusinessScoped = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0 || session === null) {
      return;
    }

    businessAbortRef.current?.abort();
    const controller = new AbortController();
    businessAbortRef.current = controller;

    setBusinessLoading(true);
    setBusinessError(null);
    setBusinessForbidden(false);

    try {
      const results = await Promise.allSettled([
        fetchProjects(reqToken, controller.signal),
        fetchProducts(reqToken, controller.signal),
        fetchCommitments(reqToken, controller.signal),
        fetchSupportCases(reqToken, controller.signal),
        fetchRevenueSummary(reqToken, controller.signal),
        fetchCommercialFacts(reqToken, controller.signal),
      ]);
      if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
        return;
      }

      const [projRes, prodRes, commRes, caseRes, revRes, factRes] = results;

      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (rejected.some((r) => isUnauthorizedApiError(r.reason))) {
        handleUnauthorized(undefined, reqGen);
        return;
      }

      setProjects(projRes.status === 'fulfilled' ? projRes.value : []);
      setProducts(prodRes.status === 'fulfilled' ? prodRes.value : []);
      setCommitments(commRes.status === 'fulfilled' ? commRes.value : []);
      setSupportCases(caseRes.status === 'fulfilled' ? caseRes.value : []);
      setRevenueSummary(revRes.status === 'fulfilled' ? revRes.value : null);
      setCommercialFacts(factRes.status === 'fulfilled' ? factRes.value : []);

      if (rejected.length > 0) {
        const firstErr = rejected[0]?.reason;
        if (rejected.some((r) => isForbiddenApiError(r.reason))) {
          setBusinessForbidden(true);
          setBusinessError('当前凭据无权查看商业履约与收入数据（HTTP 403），会话状态未受影响。');
        } else if (!isAbortError(firstErr)) {
          setBusinessError(formatOpsError(firstErr));
        }
      }
    } finally {
      if (businessAbortRef.current === controller) {
        businessAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setBusinessLoading(false);
      }
    }
  }, [getLiveSessionGen, handleUnauthorized, session]);

  useEffect(() => {
    if (activeSubTab !== 'business' || token.length === 0 || session === null) {
      return;
    }
    void fetchBusinessScoped();
    return () => {
      businessAbortRef.current?.abort();
      businessAbortRef.current = null;
    };
  }, [activeSubTab, fetchBusinessScoped, refreshTrigger, session, sessionGen, token]);

  // ── Shared Mutation Runners (Honoring INV-4 stopped vs reconciliation policy) ──
  const runScopedMutationWithResult = useCallback(
    async <T,>(
      fn: (reqToken: string) => Promise<T>,
      refreshFn?: () => Promise<void>,
      allowWhileStopped = false,
      successMessage?: string,
    ): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0 || busyAction) {
        return { ok: false };
      }
      if (allowWhileStopped ? isGuardUncertain : isGuardBlocked) {
        setFeedback({
          tone: 'warning',
          text: guardBannerText ?? '当前守卫状态禁止执行此写入操作，请先同步最新运行态。',
        });
        return { ok: false };
      }

      setBusyAction(true);
      setFeedback(null);
      try {
        const value = await fn(reqToken);
        if (getLiveSessionGen() !== reqGen) {
          return { ok: false };
        }
        if (successMessage !== undefined) {
          setFeedback({ tone: 'success', text: successMessage });
        }
        if (refreshFn !== undefined) {
          await refreshFn();
        }
        return { ok: true, value };
      } catch (err: unknown) {
        if (isAbortError(err) || getLiveSessionGen() !== reqGen) {
          return { ok: false };
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return { ok: false };
        }
        if (isConflictOrStoppedError(err)) {
          markGuardStale(reqGen);
        }
        setFeedback({ tone: 'danger', text: formatOpsError(err) });
        return { ok: false };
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

  const runScopedMutation = useCallback(
    async (
      fn: (reqToken: string) => Promise<void>,
      refreshFn?: () => Promise<void>,
      allowWhileStopped = false,
      successMessage?: string,
    ): Promise<boolean> => {
      const res = await runScopedMutationWithResult(
        fn,
        refreshFn,
        allowWhileStopped,
        successMessage,
      );
      return res.ok;
    },
    [runScopedMutationWithResult],
  );

  // ── On-demand Read/Diagnostic Evaluators ──
  const handleRunReplay = useCallback(
    async (input: {
      readonly mode: 'INSPECT' | 'OFFLINE_REPLAY';
      readonly fromIso?: string;
      readonly eventCutoffIso?: string;
      readonly limit?: number;
      readonly breakpoint?: {
        readonly point: 'BEFORE_ADMISSION' | 'AFTER_CHECKPOINT';
        readonly checkpointVerified?: boolean;
      };
      readonly expectedFixtureCalls?: readonly {
        readonly tick: number;
        readonly key: string;
        readonly operation: string;
        readonly target: string;
        readonly requestHash: string;
        readonly outcome: 'OBSERVED' | 'UNKNOWN' | 'REJECTED';
        readonly resultHash?: string;
      }[];
    }): Promise<boolean> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0 || busyAction) {
        return false;
      }
      replayAbortRef.current?.abort();
      const controller = new AbortController();
      replayAbortRef.current = controller;

      setBusyAction(true);
      setFeedback(null);
      try {
        const res = await runOfflineReplayDebugApi(reqToken, input, controller.signal);
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return false;
        }
        setReplayResult(res);
        return true;
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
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
        if (replayAbortRef.current === controller) {
          replayAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [busyAction, getLiveSessionGen, handleUnauthorized, markGuardStale],
  );

  const handleEvaluateGcPlan = useCallback(
    async (input: {
      readonly policyAllowed?: boolean;
      readonly deleteIdentityFenced?: boolean;
      readonly heldArtifactIds?: readonly string[];
      readonly limit?: number;
    }): Promise<boolean> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0 || busyAction) {
        return false;
      }
      gcAbortRef.current?.abort();
      const controller = new AbortController();
      gcAbortRef.current = controller;

      setBusyAction(true);
      setFeedback(null);
      try {
        const res = await evaluateArtifactGcPlanApi(reqToken, input, controller.signal);
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return false;
        }
        setGcPlanResult(res);
        return true;
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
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
        if (gcAbortRef.current === controller) {
          gcAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [busyAction, getLiveSessionGen, handleUnauthorized, markGuardStale],
  );

  const handleEvaluateRetirement = useCallback(
    async (input: {
      readonly assetRef: string;
      readonly assetKind: string;
      readonly criticality: 'CRITICAL_GUARD' | 'STANDARD' | 'LOW';
      readonly explicitCriticalOverrideApproval?: boolean;
      readonly criticalOverrideReason?: string | null;
      readonly unknownDependenciesCount?: number;
    }): Promise<boolean> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0 || busyAction) {
        return false;
      }
      retirementEvalAbortRef.current?.abort();
      const controller = new AbortController();
      retirementEvalAbortRef.current = controller;

      setBusyAction(true);
      setFeedback(null);
      try {
        const res = await evaluateAssetRetirementApi(reqToken, input, controller.signal);
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return false;
        }
        setRetirementEvaluation(res);
        return true;
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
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
        if (retirementEvalAbortRef.current === controller) {
          retirementEvalAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [busyAction, getLiveSessionGen, handleUnauthorized, markGuardStale],
  );

  const handleEvaluateAttribution = useCallback(
    async (input: {
      readonly currency?: string;
      readonly filterToCurrency?: boolean;
      readonly costToAllocateMinor?: string;
      readonly sharedCostMinor?: string;
      readonly allocationWeights?: readonly {
        readonly consumerId: string;
        readonly weight: string;
      }[];
      readonly humanMinutes?: number;
    }): Promise<boolean> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0 || busyAction) {
        return false;
      }
      attributionAbortRef.current?.abort();
      const controller = new AbortController();
      attributionAbortRef.current = controller;

      setBusyAction(true);
      setFeedback(null);
      try {
        const res = await evaluatePerformanceAttributionApi(reqToken, input, controller.signal);
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return false;
        }
        setAttributionResult(res);
        return true;
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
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
        if (attributionAbortRef.current === controller) {
          attributionAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [busyAction, getLiveSessionGen, handleUnauthorized, markGuardStale],
  );

  const tabItems: readonly TabItem[] = [
    {
      id: 'reliability',
      label: 'Replay & DR Reliability',
      ...(activeSubTab === 'reliability' || backupSnapshots.length > 0
        ? { count: backupSnapshots.length }
        : {}),
    },
    {
      id: 'maturity',
      label: 'Maturity & Continuity',
      ...(activeSubTab === 'maturity' || operationWindows.length > 0
        ? { count: operationWindows.length }
        : {}),
    },
    {
      id: 'business',
      label: 'Business & Revenue',
      ...(activeSubTab === 'business' || commercialFacts.length > 0
        ? { count: commercialFacts.length }
        : {}),
    },
  ];

  const handleSubTabChange = (nextId: string): void => {
    setFeedback(null);
    navigate({ space: 'ops', category: 'system', subTab: resolveSystemSubTab(nextId) });
  };

  const handleManualRefresh = (): void => {
    setFeedback(null);
    if (activeSubTab === 'reliability') {
      void fetchReliabilityScoped();
    } else if (activeSubTab === 'maturity') {
      void fetchMaturityScoped();
    } else {
      void fetchBusinessScoped();
    }
  };

  return (
    <div className="ops-page">
      <header className="ops-page-header">
        <div className="ops-page-heading">
          <div className="ops-page-title-row">
            <h1 className="ops-page-title">System Operations</h1>
            <Badge tone="info" size="sm">
              Category 8
            </Badge>
          </div>
          <p className="ops-page-subtitle">
            离线回放与容灾演练（Replay / Backup / DR / GC）、运营成熟度与业务连续性、商业交付与五态收入对账及组件库预览。
          </p>
        </div>
        <div className="ops-page-actions">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => navigate({ space: 'ops', category: 'design-system' })}
          >
            查看 Design System 组件库
          </Button>
          <Button
            variant="secondary"
            size="sm"
            loading={drLoading || maturityLoading || businessLoading}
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
          ariaLabel="System Operations 子模块"
        />
      </div>

      {/* ==================================================================== */}
      {/* Sub-tab 1: Replay & DR Reliability                                   */}
      {/* ==================================================================== */}
      {activeSubTab === 'reliability' && (
        <>
          {drError !== null && (
            <ErrorState
              compact
              title={drForbidden ? '无权访问容灾与回放模块（403）' : '容灾数据加载失败'}
              message={drError}
              onRetry={() => void fetchReliabilityScoped()}
            />
          )}

          {drLoading && backupSnapshots.length === 0 && recoveryDrills.length === 0 && drError === null ? (
            <LoadingState compact label="正在加载备份快照与恢复演练记录…" />
          ) : (
            !drForbidden && (
              <ReplayDrTab
                replayResult={replayResult}
                backups={backupSnapshots}
                drills={recoveryDrills}
                gcPlanResult={gcPlanResult}
                busyAction={busyAction}
                guardBlocked={!isGuardActive}
                guardUncertain={isGuardUncertain}
                onValidationError={(msg) => setFeedback({ tone: 'warning', text: msg })}
                onRunReplay={handleRunReplay}
                onCreateBackup={async (logicalIdPrefix) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await createBackupSnapshotApi(reqToken, logicalIdPrefix);
                    },
                    fetchReliabilityScoped,
                    true,
                    'Backup snapshot created.',
                  )
                }
                onExecuteDrill={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await executeDrDrillApi(reqToken, input);
                    },
                    fetchReliabilityScoped,
                    true,
                    'DR recovery drill executed.',
                  )
                }
                onEvaluateGcPlan={handleEvaluateGcPlan}
              />
            )
          )}
        </>
      )}

      {/* ==================================================================== */}
      {/* Sub-tab 2: Maturity & Continuity                                     */}
      {/* ==================================================================== */}
      {activeSubTab === 'maturity' && (() => {
        const allEndpointErrors = Object.values(maturityEndpointErrors).filter(
          (e): e is MaturityEndpointError => e !== undefined,
        );
        const allMaturityForbidden =
          allEndpointErrors.length === Object.keys(MATURITY_ENDPOINT_META).length &&
          allEndpointErrors.every((e) => e.forbidden);

        return (
          <>
            {MATURITY_SECTIONS.map(({ section, title }) => {
              const sectionErrors = allEndpointErrors.filter((e) => e.section === section);
              if (sectionErrors.length === 0) {
                return null;
              }
              const allSectionForbidden = sectionErrors.every((e) => e.forbidden);
              return (
                <ErrorState
                  key={section}
                  compact
                  title={
                    allSectionForbidden
                      ? `${title} — 部分或全部接口无权访问（403）`
                      : `${title} — 数据加载失败`
                  }
                  message={sectionErrors.map((e) => `${e.label}: ${e.message}`).join('；')}
                  onRetry={() => void fetchMaturityScoped()}
                />
              );
            })}

            {maturityLoading &&
            !maturityLoadedOnce &&
            operationWindows.length === 0 &&
            techDebtItems.length === 0 &&
            continuityPlans.length === 0 &&
            allEndpointErrors.length === 0 ? (
              <LoadingState compact label="正在加载运营窗口、SLO 快照、技术债与连续性预案…" />
            ) : (
              !allMaturityForbidden && (
                <MaturityContinuityTab
                windows={operationWindows}
                snapshots={sloSnapshots}
                retrospectives={retrospectives}
                techDebtItems={techDebtItems}
                assetInventory={assetInventoryHealth}
                retirementEvaluation={retirementEvaluation}
                assetRetirements={assetRetirements}
                continuityPlans={continuityPlans}
                continuityDrills={continuityDrills}
                degradationState={degradationState}
                busyAction={busyAction}
                guardBlocked={!isGuardActive}
                onValidationError={(msg) => setFeedback({ tone: 'warning', text: msg })}
                onRegisterWindow={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await registerOperationWindowApi(reqToken, input);
                    },
                    fetchMaturityScoped,
                    false,
                    'Operation window registered.',
                  )
                }
                onTransitionWindow={async (id, expectedVersion, nextStatus) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await transitionOperationWindowApi(reqToken, id, {
                        expectedVersion,
                        nextStatus,
                      });
                    },
                    fetchMaturityScoped,
                    false,
                    `Operation window transitioned to ${nextStatus}.`,
                  )
                }
                onCaptureSnapshot={async (id, input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await captureSloSnapshotApi(reqToken, id, input);
                    },
                    fetchMaturityScoped,
                    false,
                    'SLO snapshot captured.',
                  )
                }
                onRecordRetrospective={async (id, input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await recordRetrospectiveApi(reqToken, id, input);
                    },
                    fetchMaturityScoped,
                    false,
                    'Operational retrospective recorded.',
                  )
                }
                onRegisterTechDebt={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await registerTechDebtItemApi(reqToken, input);
                    },
                    fetchMaturityScoped,
                    false,
                    'Tech debt item registered.',
                  )
                }
                onTransitionTechDebt={async (id, expectedVersion, nextStatus) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await transitionTechDebtItemApi(reqToken, id, {
                        expectedVersion,
                        nextStatus,
                      });
                    },
                    fetchMaturityScoped,
                    false,
                    `Tech debt item transitioned to ${nextStatus}.`,
                  )
                }
                onEvaluateRetirement={handleEvaluateRetirement}
                onExecuteRetirement={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await executeAssetRetirementApi(reqToken, input);
                    },
                    fetchMaturityScoped,
                    false,
                    'Asset retirement executed.',
                  )
                }
                onRegisterContinuityPlan={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await registerContinuityPlanApi(reqToken, input);
                    },
                    fetchMaturityScoped,
                    false,
                    'Continuity plan registered.',
                  )
                }
                onTransitionDegradation={async (id, input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await transitionDegradationTierApi(reqToken, id, input);
                    },
                    fetchMaturityScoped,
                    false,
                    `Degradation tier transitioned to ${input.nextTier}.`,
                  )
                }
                onExecuteContinuityDrill={async (id, input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await executeContinuityDrillApi(reqToken, id, input);
                    },
                    fetchMaturityScoped,
                    false,
                    'Continuity drill executed.',
                  )
                }
              />
              )
            )}
          </>
        );
      })()}

      {/* ==================================================================== */}
      {/* Sub-tab 3: Business & Revenue                                        */}
      {/* ==================================================================== */}
      {activeSubTab === 'business' && (
        <>
          {businessError !== null && (
            <ErrorState
              compact
              title={businessForbidden ? '无权访问商业与收入模块（403）' : '商业与收入数据加载失败'}
              message={businessError}
              onRetry={() => void fetchBusinessScoped()}
            />
          )}

          {businessLoading &&
          projects.length === 0 &&
          products.length === 0 &&
          commercialFacts.length === 0 &&
          revenueSummary === null &&
          businessError === null ? (
            <LoadingState compact label="正在加载商业项目、产品、履约承诺与五态收入汇总…" />
          ) : (
            !businessForbidden && (
              <BusinessRevenueTab
                projects={projects}
                products={products}
                commitments={commitments}
                supportCases={supportCases}
                revenueSummary={revenueSummary}
                commercialFacts={commercialFacts}
                attributionResult={attributionResult}
                busyAction={busyAction}
                guardBlocked={!isGuardActive}
                guardUncertain={isGuardUncertain}
                onValidationError={(msg) => setFeedback({ tone: 'warning', text: msg })}
                onCreateProject={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await createProjectApi(reqToken, input);
                    },
                    fetchBusinessScoped,
                    false,
                    'Commercial project created.',
                  )
                }
                onTransitionProject={async (id, targetState, expectedVersion) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await transitionProjectApi(reqToken, id, targetState, expectedVersion);
                    },
                    fetchBusinessScoped,
                    false,
                    `Project transitioned to ${targetState}.`,
                  )
                }
                onCreateProduct={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await createProductApi(reqToken, input);
                    },
                    fetchBusinessScoped,
                    false,
                    'Product created.',
                  )
                }
                onPublishProductVersion={async (id, input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await publishProductVersionApi(reqToken, id, input);
                    },
                    fetchBusinessScoped,
                    false,
                    'Product version published.',
                  )
                }
                onTransitionProduct={async (id, targetState, expectedVersion) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await transitionProductApi(reqToken, id, targetState, expectedVersion);
                    },
                    fetchBusinessScoped,
                    false,
                    `Product transitioned to ${targetState}.`,
                  )
                }
                onAuthorizeCommitment={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await authorizeCommitmentApi(reqToken, input);
                    },
                    fetchBusinessScoped,
                    false,
                    'Customer commitment authorized.',
                  )
                }
                onRegisterCustomer={async (input) => {
                  const res = await runScopedMutationWithResult(
                    async (reqToken) => await registerCustomerRefApi(reqToken, input),
                    fetchBusinessScoped,
                    false,
                    'Customer reference registered.',
                  );
                  return res.ok ? res.value.customerId : null;
                }}
                onObserveOrder={async (input) => {
                  const res = await runScopedMutationWithResult(
                    async (reqToken) => await observeOrderRefApi(reqToken, input),
                    fetchBusinessScoped,
                    false,
                    'Order reference observed.',
                  );
                  return res.ok ? res.value.orderId : null;
                }}
                onOpenSupportCase={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await openSupportCaseApi(reqToken, input);
                    },
                    fetchBusinessScoped,
                    false,
                    'Support case opened.',
                  )
                }
                onTransitionCommitment={async (id, input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await transitionCommitmentApi(reqToken, id, input);
                    },
                    fetchBusinessScoped,
                    false,
                    `Commitment transitioned to ${input.targetState}.`,
                  )
                }
                onRecordFulfillment={async (id, input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await recordFulfillmentApi(reqToken, id, input);
                    },
                    fetchBusinessScoped,
                    false,
                    'Fulfillment evidence recorded.',
                  )
                }
                onAcceptFulfillment={async (id, input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await acceptFulfillmentApi(reqToken, id, input);
                    },
                    fetchBusinessScoped,
                    false,
                    `Fulfillment verdict (${input.verdict}) recorded.`,
                  )
                }
                onTransitionSupportCase={async (id, targetState, expectedVersion) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await transitionSupportCaseApi(reqToken, id, targetState, expectedVersion);
                    },
                    fetchBusinessScoped,
                    false,
                    `Support case transitioned to ${targetState}.`,
                  )
                }
                onProposeEstimate={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await proposeEstimatedRevenueApi(reqToken, input);
                    },
                    fetchBusinessScoped,
                    false,
                    'Estimated revenue proposed.',
                  )
                }
                onRecordCommercialFact={async (input) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await recordCommercialFactApi(reqToken, input);
                    },
                    fetchBusinessScoped,
                    false,
                    'Commercial fact recorded.',
                  )
                }
                onReconcileFact={async (id, status, evidenceRef) =>
                  await runScopedMutation(
                    async (reqToken) => {
                      await reconcileCommercialFactApi(reqToken, id, status, evidenceRef);
                    },
                    fetchBusinessScoped,
                    true,
                    `Commercial fact reconciled (${status}).`,
                  )
                }
                onEvaluateAttribution={handleEvaluateAttribution}
              />
            )
          )}
        </>
      )}
    </div>
  );
}
