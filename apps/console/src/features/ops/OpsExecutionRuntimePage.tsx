import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  bindInitiativeTaskApi,
  createTaskApi,
  fetchComputeLeases,
  fetchComputeNodes,
  fetchComputePools,
  fetchProactiveMissions,
  fetchRecentEvents,
  formatMicroUsdString,
  markComputeLeaseUnknownApi,
  newIdempotencyKey,
  OpcApiError,
  publishInitiativePolicyApi,
  releaseComputeLeaseApi,
  scanProactiveUtcSlotApi,
  toggleInitiativeHeadApi,
  transitionTaskApi,
  updateQuotaPolicy,
  verifyStepApi,
  type ComputeLeaseDto,
  type ComputeLeaseStateDto,
  type ComputeNodeDto,
  type ComputeNodeStatusDto,
  type ComputePoolDto,
  type ComputePoolStatusDto,
  type InitiativeMissionListEntryDto,
  type OutboxEventDto,
  type ScanProactiveUtcSlotResultDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import { MarkdownView } from '../../components/MarkdownView';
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
import {
  parseOptionalNonNegSafeIntInput,
  parsePositiveSafeIntInput,
  parseStrictIsoWithTzInput,
} from '../../form-utils';
import './ops-pages.css';

export interface OpsExecutionRuntimePageProps {
  readonly refreshTrigger?: number | undefined;
}

type ExecutionSubTab = 'overview' | 'proactive' | 'compute';
type OpsT0ToolName = 'text.dedupe_lines' | 'text.analyze_sources';
type TaskTier = 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';

interface BannerFeedback {
  readonly tone: 'success' | 'warning' | 'danger' | 'info';
  readonly text: string;
}

interface ScopedEndpointError {
  readonly forbidden: boolean;
  readonly message: string;
}

type VerifyVerdict = 'PASS' | 'RETRY' | 'FAIL';

const OPS_T0_TOOL_DEFAULT_ARGS: Readonly<Record<OpsT0ToolName, string>> = {
  'text.dedupe_lines': JSON.stringify({ text: 'line1\nline1\nline2' }, null, 2),
  'text.analyze_sources': JSON.stringify(
    {
      sources: [
        {
          id: 'src-1',
          title: 'Source A',
          text: 'Pricing: $99/mo\nSLA: 99.9%',
        },
        {
          id: 'src-2',
          title: 'Source B',
          text: 'Pricing: $129/mo\nSLA: 99.95%',
        },
      ],
      dimensions: ['Pricing', 'SLA'],
    },
    null,
    2,
  ),
};

const OPS_ANALYZE_SOURCES_MAX_SOURCES = 20;
const OPS_ANALYZE_SOURCES_MAX_DIMENSIONS = 12;
const OPS_ANALYZE_SOURCES_MIN_EXCERPT_CHARS = 40;
const OPS_ANALYZE_SOURCES_MAX_EXCERPT_CHARS = 600;
const OPS_ANALYZE_SOURCES_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'sources',
  'dimensions',
  'maxExcerptChars',
]);
const OPS_ANALYZE_SOURCE_ENTRY_KEYS: ReadonlySet<string> = new Set(['id', 'title', 'text']);

function validateOpsT0ToolArgs(
  capabilityRef: string,
  args: Record<string, unknown>,
): string | null {
  switch (capabilityRef) {
    case 'text.analyze_sources': {
      if (
        Object.prototype.hasOwnProperty.call(args, 'attachmentIds') &&
        args['attachmentIds'] !== undefined
      ) {
        return '运维快捷创建不会绑定已上传附件，text.analyze_sources 不支持在此填写 "attachmentIds"；请直接提供内联 "sources" 数组，或前往「用户工作台」上传材料后再派发。';
      }
      for (const key of Object.keys(args)) {
        if (!OPS_ANALYZE_SOURCES_ALLOWED_KEYS.has(key) && args[key] !== undefined) {
          return `text.analyze_sources 包含不支持的参数字段 "${key}"（仅允许 sources、dimensions、maxExcerptChars）。`;
        }
      }

      const rawSources = args['sources'];
      if (
        !Array.isArray(rawSources) ||
        rawSources.length < 1 ||
        rawSources.length > OPS_ANALYZE_SOURCES_MAX_SOURCES
      ) {
        return `text.analyze_sources 在运维快捷创建中必须提供内联非空 "sources" 数组（1–${OPS_ANALYZE_SOURCES_MAX_SOURCES} 条，每条包含非空 id、title 和 text）。`;
      }
      for (let i = 0; i < rawSources.length; i += 1) {
        const item = rawSources[i];
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          return `text.analyze_sources "sources[${i}]" 必须是包含非空 id、title 和 text 的对象。`;
        }
        const rec = item as Record<string, unknown>;
        for (const key of Object.keys(rec)) {
          if (!OPS_ANALYZE_SOURCE_ENTRY_KEYS.has(key) && rec[key] !== undefined) {
            return `text.analyze_sources "sources[${i}]" 包含不支持的字段 "${key}"（仅允许 id、title、text）。`;
          }
        }
        if (
          typeof rec['id'] !== 'string' ||
          rec['id'].trim().length === 0 ||
          typeof rec['title'] !== 'string' ||
          rec['title'].trim().length === 0 ||
          typeof rec['text'] !== 'string' ||
          rec['text'].trim().length === 0
        ) {
          return `text.analyze_sources "sources[${i}]" 需要非空字符串字段：id、title 和 text。`;
        }
      }

      const rawDims = args['dimensions'];
      if (
        !Array.isArray(rawDims) ||
        rawDims.length < 1 ||
        rawDims.length > OPS_ANALYZE_SOURCES_MAX_DIMENSIONS ||
        !rawDims.every((d) => typeof d === 'string' && d.trim().length > 0)
      ) {
        return `text.analyze_sources 需要非空字符串数组 "dimensions"（1–${OPS_ANALYZE_SOURCES_MAX_DIMENSIONS} 项，每项均不可为空）。`;
      }

      if (args['maxExcerptChars'] !== undefined) {
        const maxExcerptChars = args['maxExcerptChars'];
        if (
          typeof maxExcerptChars !== 'number' ||
          !Number.isInteger(maxExcerptChars) ||
          maxExcerptChars < OPS_ANALYZE_SOURCES_MIN_EXCERPT_CHARS ||
          maxExcerptChars > OPS_ANALYZE_SOURCES_MAX_EXCERPT_CHARS
        ) {
          return `text.analyze_sources "maxExcerptChars" 必须为 ${OPS_ANALYZE_SOURCES_MIN_EXCERPT_CHARS}–${OPS_ANALYZE_SOURCES_MAX_EXCERPT_CHARS} 之间的整数。`;
        }
      }
      return null;
    }
    case 'text.dedupe_lines':
    case 'text.word_count': {
      for (const key of Object.keys(args)) {
        if (key !== 'text' && args[key] !== undefined) {
          return `${capabilityRef} 包含不支持的参数字段 "${key}"（仅允许 text）。`;
        }
      }
      if (typeof args['text'] !== 'string' || args['text'].trim().length === 0) {
        return `${capabilityRef} requires a non-empty string "text" argument.`;
      }
      return null;
    }
    case 'math.sum': {
      for (const key of Object.keys(args)) {
        if (key !== 'numbers' && args[key] !== undefined) {
          return `math.sum 包含不支持的参数字段 "${key}"（仅允许 numbers）。`;
        }
      }
      const rawNumbers = args['numbers'];
      if (
        !Array.isArray(rawNumbers) ||
        rawNumbers.length === 0 ||
        !rawNumbers.every((n) => typeof n === 'number' && Number.isFinite(n))
      ) {
        return 'math.sum requires a non-empty numeric array "numbers".';
      }
      return null;
    }
    case 'json.pretty': {
      for (const key of Object.keys(args)) {
        if (key !== 'value' && args[key] !== undefined) {
          return `json.pretty 包含不支持的参数字段 "${key}"（仅允许 value）。`;
        }
      }
      if (!Object.prototype.hasOwnProperty.call(args, 'value') || args['value'] === undefined) {
        return 'json.pretty requires a "value" argument.';
      }
      return null;
    }
    default:
      return null;
  }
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

function isAbortError(err: unknown): boolean {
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

function isCompanyStoppedError(err: unknown): boolean {
  return err instanceof OpcApiError && err.code === 'COMPANY_STOPPED';
}

function isConflictCasError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    !isCompanyStoppedError(err) &&
    (err.status === 409 || err.code === 'CONFLICT_CAS')
  );
}

function formatOpsError(err: unknown): string {
  if (err instanceof OpcApiError) {
    return `[${err.code} / HTTP ${err.status}] ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function toScopedEndpointError(err: unknown, label: string): ScopedEndpointError {
  if (isForbiddenApiError(err)) {
    return {
      forbidden: true,
      message: `当前凭据无权查看 ${label}（HTTP 403），会话状态未受影响。`,
    };
  }
  return {
    forbidden: false,
    message: formatOpsError(err),
  };
}

function poolStatusTone(status: ComputePoolStatusDto): 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'ONLINE':
      return 'success';
    case 'DRAINING':
    case 'DEGRADED':
      return 'warning';
    case 'ISOLATED':
    case 'OFFLINE':
      return 'danger';
  }
}

function nodeStatusTone(status: ComputeNodeStatusDto): 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'ACTIVE':
      return 'success';
    case 'DRAINING':
      return 'warning';
    case 'FENCED':
    case 'OFFLINE':
      return 'danger';
  }
}

function leaseStateTone(state: ComputeLeaseStateDto): 'success' | 'neutral' | 'warning' | 'danger' {
  switch (state) {
    case 'ACTIVE':
      return 'success';
    case 'RELEASED':
      return 'neutral';
    case 'UNKNOWN_DISCONNECTED':
      return 'warning';
    case 'FENCED':
      return 'danger';
  }
}

function resolveExecutionSubTab(raw: string | undefined): ExecutionSubTab {
  if (raw === 'proactive' || raw === 'compute' || raw === 'overview') {
    return raw;
  }
  return 'overview';
}

export function OpsExecutionRuntimePage({ refreshTrigger }: OpsExecutionRuntimePageProps) {
  const { token, session, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const {
    overview,
    guardState,
    guardStale,
    coreError,
    coreForbidden,
    refreshing,
    overviewRefreshSeq,
    refreshCore,
    markGuardStale,
    opsDeliverablesByTask,
    taskErrorsByTask,
    revalidatingDeliverablesByTask,
    loadOpsDeliverables,
    invalidateTaskCache,
  } = useWorkspaceData();
  const { route, navigate } = useRouter();

  const activeSubTab: ExecutionSubTab =
    route.space === 'ops' && route.category === 'execution'
      ? resolveExecutionSubTab(route.subTab)
      : 'overview';

  const tokenRef = useRef<string>(token);
  tokenRef.current = token;

  // Guard lifecycle (INV-4)
  const isGuardActive = guardState === 'active' && !guardStale;
  const isGuardBlocked = !isGuardActive;
  const isGuardUncertain = guardState === 'loading' || guardState === 'error' || guardStale;

  const guardBannerText = useMemo<string | null>(() => {
    if (guardState === 'stopped') {
      return '公司已处于紧急暂停状态（STOPPED）：已禁用常规配额修改、任务创建/流转、步骤验收与主动任务派发；授权只读查询、产出与成本遥测、事件流及 GPU 租约对账释放仍可用。';
    }
    if (guardState === 'loading') {
      return '正在同步工作空间运行态与守卫纪元，完成前暂停所有写入操作。';
    }
    if (guardState === 'error') {
      return '无法确认最新守卫状态，请先刷新工作空间核心状态后再执行变更操作。';
    }
    if (guardStale) {
      return '守卫状态正在重新校验，请稍候同步完成后再提交变更。';
    }
    return null;
  }, [guardState, guardStale]);

  // Shared action feedback
  const [busyAction, setBusyAction] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<BannerFeedback | null>(null);

  // ── Sub-tab 1: Control Overview state ──
  const [maxAgentsInput, setMaxAgentsInput] = useState<string>('');
  const [maxRequestsInput, setMaxRequestsInput] = useState<string>('');
  const [maxQueuedInput, setMaxQueuedInput] = useState<string>('');
  const [maxWaitMsInput, setMaxWaitMsInput] = useState<string>('');
  const [quotaBaseVersion, setQuotaBaseVersion] = useState<number | null>(null);
  const [quotaDirty, setQuotaDirty] = useState<boolean>(false);
  const [quotaConflict, setQuotaConflict] = useState<boolean>(false);
  const [quotaReloadRequested, setQuotaReloadRequested] = useState<boolean>(false);
  const [quotaReloadInFlight, setQuotaReloadInFlight] = useState<boolean>(false);
  const quotaReloadStartSeqRef = useRef<number>(overviewRefreshSeq);

  const [taskTitleInput, setTaskTitleInput] = useState<string>('');
  const [taskGoalInput, setTaskGoalInput] = useState<string>('');
  const [taskStepKeyInput, setTaskStepKeyInput] = useState<string>('step-1');
  const [taskTierInput, setTaskTierInput] = useState<TaskTier>('T0');
  const [taskT0CapabilityInput, setTaskT0CapabilityInput] =
    useState<OpsT0ToolName>('text.dedupe_lines');
  const [taskT0ArgsJsonInput, setTaskT0ArgsJsonInput] = useState<string>(
    OPS_T0_TOOL_DEFAULT_ARGS['text.dedupe_lines'],
  );
  const [createTaskError, setCreateTaskError] = useState<string | null>(null);

  const [expandedOpsTaskId, setExpandedOpsTaskId] = useState<string | null>(null);
  const [loadingDeliverablesByTask, setLoadingDeliverablesByTask] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const opsInFlightCountRef = useRef<Record<string, number>>({});
  const lastExpandedTaskSigRef = useRef<string | null>(null);
  const [localOpsErrors, setLocalOpsErrors] = useState<Readonly<Record<string, string>>>({});
  const [verifyingKey, setVerifyingKey] = useState<string | null>(null);
  const [rejectConfirm, setRejectConfirm] = useState<{
    readonly taskId: string;
    readonly taskTitle: string;
    readonly stepId: string;
    readonly stepKey: string;
    readonly resultId: string;
  } | null>(null);
  const [disableMissionConfirm, setDisableMissionConfirm] = useState<{
    readonly missionId: string;
    readonly goalRef: string;
    readonly version: number;
  } | null>(null);
  const [leaseConfirm, setLeaseConfirm] = useState<
    | {
        readonly kind: 'mark_unknown';
        readonly leaseId: string;
        readonly poolLabel: string;
        readonly state: ComputeLeaseStateDto;
        readonly leaseEpoch: string;
        readonly reason: string;
      }
    | {
        readonly kind: 'release';
        readonly leaseId: string;
        readonly poolLabel: string;
        readonly state: ComputeLeaseStateDto;
        readonly leaseEpoch: string;
        readonly releaseEvidenceRef: string;
        readonly durationMsOverride?: number;
      }
    | null
  >(null);
  const [stepStaleAlertById, setStepStaleAlertById] = useState<Readonly<Record<string, string>>>(
    {},
  );

  // Recent Authorized Events (cursor + limit=50)
  const [events, setEvents] = useState<readonly OutboxEventDto[]>([]);
  const [eventsLoading, setEventsLoading] = useState<boolean>(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [eventsForbidden, setEventsForbidden] = useState<boolean>(false);
  const lastObservedSeqRef = useRef<bigint>(0n);
  const eventsAbortRef = useRef<AbortController | null>(null);

  // ── Sub-tab 2: Proactive & Attention (Section 1: Proactive Missions) ──
  const [missions, setMissions] = useState<readonly InitiativeMissionListEntryDto[]>([]);
  const [missionsLoading, setMissionsLoading] = useState<boolean>(false);
  const [missionsLoaded, setMissionsLoaded] = useState<boolean>(false);
  const [missionsError, setMissionsError] = useState<string | null>(null);
  const [missionsForbidden, setMissionsForbidden] = useState<boolean>(false);
  const [lastScanResult, setLastScanResult] = useState<ScanProactiveUtcSlotResultDto | null>(null);
  const proactiveAbortRef = useRef<AbortController | null>(null);

  const [goalRef, setGoalRef] = useState<string>('goal:growth');
  const [triggerRef, setTriggerRef] = useState<string>('utc:hourly');
  const [budgetRef, setBudgetRef] = useState<string>('');
  const [approvalRef, setApprovalRef] = useState<string>('appr:proactive-1');
  const [validFromIso, setValidFromIso] = useState<string>(() => new Date().toISOString());
  const [validUntilIso, setValidUntilIso] = useState<string>(() =>
    new Date(Date.now() + 24 * 3_600_000).toISOString(),
  );
  const [intervalSeconds, setIntervalSeconds] = useState<string>('3600');
  const [graceSeconds, setGraceSeconds] = useState<string>('600');
  const [misfirePolicy, setMisfirePolicy] = useState<'LATEST' | 'SKIP'>('LATEST');
  const [maxPerWindow, setMaxPerWindow] = useState<string>('1');
  const [windowSeconds, setWindowSeconds] = useState<string>('7200');
  const [cooldownSeconds, setCooldownSeconds] = useState<string>('1800');
  const [maxDepth, setMaxDepth] = useState<string>('2');
  const [scanNowByMission, setScanNowByMission] = useState<Readonly<Record<string, string>>>({});
  const [bindApprovalByOcc, setBindApprovalByOcc] = useState<Readonly<Record<string, string>>>({});

  // ── Sub-tab 3: Compute Pools & GPU Leases (Section 2 of ResourceOptimizationTab) ──
  const [computePools, setComputePools] = useState<readonly ComputePoolDto[]>([]);
  const [computeNodes, setComputeNodes] = useState<readonly ComputeNodeDto[]>([]);
  const [computeLeases, setComputeLeases] = useState<readonly ComputeLeaseDto[]>([]);
  const [computeLoading, setComputeLoading] = useState<boolean>(false);
  const [computeLoaded, setComputeLoaded] = useState<boolean>(false);
  const [poolsError, setPoolsError] = useState<ScopedEndpointError | null>(null);
  const [nodesError, setNodesError] = useState<ScopedEndpointError | null>(null);
  const [leasesError, setLeasesError] = useState<ScopedEndpointError | null>(null);
  const computeAbortRef = useRef<AbortController | null>(null);

  const [leaseUnknownReason, setLeaseUnknownReason] = useState<string>(
    'Telemetry link disconnected; hold capacity pending evidence',
  );
  const [leaseReleaseEvidenceRef, setLeaseReleaseEvidenceRef] = useState<string>(
    'nvidia-smi://verified-release',
  );
  const [leaseDurationOverride, setLeaseDurationOverride] = useState<string>('');

  const mutationAbortRef = useRef<AbortController | null>(null);

  // Reset all scoped state on session switch / disconnect
  useEffect(() => {
    eventsAbortRef.current?.abort();
    eventsAbortRef.current = null;
    proactiveAbortRef.current?.abort();
    proactiveAbortRef.current = null;
    computeAbortRef.current?.abort();
    computeAbortRef.current = null;
    mutationAbortRef.current?.abort();
    mutationAbortRef.current = null;
    lastObservedSeqRef.current = 0n;
    opsInFlightCountRef.current = {};
    lastExpandedTaskSigRef.current = null;

    setBusyAction(false);
    setFeedback(null);
    setQuotaBaseVersion(null);
    setQuotaDirty(false);
    setQuotaConflict(false);
    setQuotaReloadRequested(false);
    setQuotaReloadInFlight(false);
    setMaxAgentsInput('');
    setMaxRequestsInput('');
    setMaxQueuedInput('');
    setMaxWaitMsInput('');
    setCreateTaskError(null);
    setExpandedOpsTaskId(null);
    setLoadingDeliverablesByTask({});
    setLocalOpsErrors({});
    setVerifyingKey(null);
    setRejectConfirm(null);
    setDisableMissionConfirm(null);
    setLeaseConfirm(null);
    setStepStaleAlertById({});

    setEvents([]);
    setEventsError(null);
    setEventsForbidden(false);

    setMissions([]);
    setMissionsLoaded(false);
    setMissionsError(null);
    setMissionsForbidden(false);
    setLastScanResult(null);

    setComputePools([]);
    setComputeNodes([]);
    setComputeLeases([]);
    setComputeLoaded(false);
    setPoolsError(null);
    setNodesError(null);
    setLeasesError(null);
  }, [sessionGen]);

  const isRejectTargetRevalidating =
    rejectConfirm !== null &&
    (loadingDeliverablesByTask[rejectConfirm.taskId] === true ||
      Boolean(revalidatingDeliverablesByTask[rejectConfirm.taskId]) ||
      refreshing);

  useEffect(() => {
    if (rejectConfirm === null || isRejectTargetRevalidating) {
      return;
    }
    const taskMatch = overview?.tasks.find((t) => t.taskId === rejectConfirm.taskId);
    const overviewStep = taskMatch?.steps.find((s) => s.stepId === rejectConfirm.stepId);
    const opsStep = opsDeliverablesByTask[rejectConfirm.taskId]?.steps.find(
      (s) => s.stepId === rejectConfirm.stepId,
    );
    const loadedResultId = opsStep?.resultId?.trim() ?? '';
    if (
      taskMatch === undefined ||
      overviewStep?.status !== 'VERIFYING' ||
      loadedResultId !== rejectConfirm.resultId
    ) {
      const staleMsg = `交付成果已刷新或步骤状态已变更（原凭据 ${rejectConfirm.resultId.slice(0, 8)} 已失效），请重新审阅最新成果与 resultId 后再确认 FAIL。`;
      setStepStaleAlertById((prev) => ({
        ...prev,
        [rejectConfirm.stepId]: staleMsg,
      }));
      setFeedback({
        tone: 'warning',
        text: `任务「${rejectConfirm.taskTitle}」步骤 ${rejectConfirm.stepKey}：${staleMsg}`,
      });
      setRejectConfirm(null);
    }
  }, [
    isRejectTargetRevalidating,
    opsDeliverablesByTask,
    overview?.tasks,
    rejectConfirm,
  ]);

  useEffect(() => {
    return () => {
      eventsAbortRef.current?.abort();
      proactiveAbortRef.current?.abort();
      computeAbortRef.current?.abort();
      mutationAbortRef.current?.abort();
    };
  }, []);

  // Sync quota inputs & captured CAS base version atomically from overview.quota while not dirty/conflicted
  useEffect(() => {
    if (overview === null || quotaDirty || quotaConflict) {
      return;
    }
    setMaxAgentsInput(String(overview.quota.maxAgents));
    setMaxRequestsInput(String(overview.quota.maxRequests));
    setMaxQueuedInput(String(overview.quota.maxQueued));
    setMaxWaitMsInput(String(overview.quota.maxWaitMs));
    setQuotaBaseVersion(overview.quota.version);
  }, [overview, quotaConflict, quotaDirty]);

  const handleReloadLatestQuota = useCallback(async (): Promise<void> => {
    const reqGen = getLiveSessionGen();
    quotaReloadStartSeqRef.current = overviewRefreshSeq;
    setQuotaReloadInFlight(true);
    setQuotaReloadRequested(true);
    try {
      await refreshCore(reqGen);
    } finally {
      if (getLiveSessionGen() === reqGen) {
        setQuotaReloadInFlight(false);
      }
    }
  }, [getLiveSessionGen, overviewRefreshSeq, refreshCore]);

  useEffect(() => {
    if (!quotaReloadRequested || quotaReloadInFlight || refreshing) {
      return;
    }
    setQuotaReloadRequested(false);
    if (
      overview !== null &&
      guardState !== 'error' &&
      overviewRefreshSeq > quotaReloadStartSeqRef.current
    ) {
      setMaxAgentsInput(String(overview.quota.maxAgents));
      setMaxRequestsInput(String(overview.quota.maxRequests));
      setMaxQueuedInput(String(overview.quota.maxQueued));
      setMaxWaitMsInput(String(overview.quota.maxWaitMs));
      setQuotaBaseVersion(overview.quota.version);
      setQuotaConflict(false);
      setQuotaDirty(false);
      setFeedback(null);
    } else if (quotaConflict) {
      setFeedback({
        tone: 'danger',
        text: '重新加载最新配额失败，请检查网络连接后重试。',
      });
    }
  }, [
    coreError,
    guardState,
    overview,
    overviewRefreshSeq,
    quotaConflict,
    quotaReloadInFlight,
    quotaReloadRequested,
    refreshing,
  ]);

  // ── Scoped Fetch 1: Recent Authorized Events (category mount) ──
  const overviewEventSeq = overview?.guard.eventSeq;

  const fetchEventsScoped = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0 || session === null) {
      return;
    }

    eventsAbortRef.current?.abort();
    const controller = new AbortController();
    eventsAbortRef.current = controller;

    setEventsLoading(true);
    setEventsError(null);
    setEventsForbidden(false);

    let latestSeq = lastObservedSeqRef.current;
    if (overviewEventSeq !== undefined) {
      try {
        const parsedSeq = BigInt(overviewEventSeq);
        if (parsedSeq > latestSeq) {
          latestSeq = parsedSeq;
        }
      } catch {
        // retain previous sequence cursor
      }
    }
    const afterSeq = latestSeq > 50n ? (latestSeq - 50n).toString() : '0';

    try {
      const recent = await fetchRecentEvents(reqToken, 50, afterSeq, controller.signal);
      if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
        return;
      }
      for (const ev of recent) {
        try {
          const seq = BigInt(ev.streamSequence);
          if (seq > lastObservedSeqRef.current) {
            lastObservedSeqRef.current = seq;
          }
        } catch {
          // ignore non-numeric sequence
        }
      }
      setEvents([...recent].reverse());
    } catch (err: unknown) {
      if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
        return;
      }
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized(undefined, reqGen);
        return;
      }
      if (isForbiddenApiError(err)) {
        setEvents([]);
        setEventsForbidden(true);
        setEventsError('当前凭据无权读取授权事件流（HTTP 403），会话状态未受影响。');
        return;
      }
      setEventsError(formatOpsError(err));
    } finally {
      if (eventsAbortRef.current === controller) {
        eventsAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setEventsLoading(false);
      }
    }
  }, [getLiveSessionGen, handleUnauthorized, overviewEventSeq, session]);

  const overviewReadyForEvents = overview !== null || coreError !== null || coreForbidden;

  useEffect(() => {
    if (token.length === 0 || session === null || !overviewReadyForEvents) {
      return;
    }
    void fetchEventsScoped();
    return () => {
      eventsAbortRef.current?.abort();
      eventsAbortRef.current = null;
    };
  }, [
    fetchEventsScoped,
    overviewReadyForEvents,
    refreshTrigger,
    session,
    sessionGen,
    token,
  ]);

  // ── On-demand Ops Deliverables loader (single task on expand/button/expanded revalidation) ──
  const fetchTaskOpsDeliverables = useCallback(
    async (taskId: string, force = false): Promise<void> => {
      const reqGen = getLiveSessionGen();
      const nextCount = (opsInFlightCountRef.current[taskId] ?? 0) + 1;
      opsInFlightCountRef.current[taskId] = nextCount;
      setLoadingDeliverablesByTask((prev) =>
        prev[taskId] === true ? prev : { ...prev, [taskId]: true },
      );
      setLocalOpsErrors((prev) => {
        if (!(taskId in prev)) return prev;
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
      try {
        await loadOpsDeliverables(taskId, force ? { force: true } : undefined);
      } catch (err: unknown) {
        if (isAbortError(err) || getLiveSessionGen() !== reqGen) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        setLocalOpsErrors((prev) => ({ ...prev, [taskId]: formatOpsError(err) }));
      } finally {
        if (getLiveSessionGen() === reqGen) {
          const remaining = Math.max(0, (opsInFlightCountRef.current[taskId] ?? 1) - 1);
          if (remaining === 0) {
            delete opsInFlightCountRef.current[taskId];
            setLoadingDeliverablesByTask((prev) => {
              if (!prev[taskId]) return prev;
              const next = { ...prev };
              delete next[taskId];
              return next;
            });
          } else {
            opsInFlightCountRef.current[taskId] = remaining;
          }
        }
      }
    },
    [getLiveSessionGen, handleUnauthorized, loadOpsDeliverables],
  );

  // Revalidate ONLY the currently expanded task if its overview fingerprint changes (never all VERIFYING tasks)
  const expandedTaskSig = useMemo<string | null>(() => {
    if (expandedOpsTaskId === null || overview === null) {
      return null;
    }
    const expandedTask = overview.tasks.find((t) => t.taskId === expandedOpsTaskId);
    if (expandedTask === undefined) {
      return null;
    }
    const stepSig = expandedTask.steps
      .map((s) => `${s.stepId}:${s.status}:${s.version}:${s.blockedReason ?? ''}`)
      .join(',');
    return `${expandedTask.taskId}:${expandedTask.status}:${expandedTask.version}:${expandedTask.updatedAt}:${stepSig}`;
  }, [expandedOpsTaskId, overview]);

  useEffect(() => {
    if (
      activeSubTab !== 'overview' ||
      expandedOpsTaskId === null ||
      expandedTaskSig === null ||
      token.length === 0
    ) {
      if (activeSubTab !== 'overview' || expandedOpsTaskId === null) {
        lastExpandedTaskSigRef.current = null;
      }
      return;
    }
    if (lastExpandedTaskSigRef.current === expandedTaskSig) {
      return;
    }
    lastExpandedTaskSigRef.current = expandedTaskSig;
    void fetchTaskOpsDeliverables(expandedOpsTaskId, false);
  }, [activeSubTab, expandedOpsTaskId, expandedTaskSig, fetchTaskOpsDeliverables, sessionGen, token]);

  // ── Scoped Fetch 2: Proactive Missions (category mount) ──
  const fetchProactiveScoped = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0 || session === null) {
      return;
    }

    proactiveAbortRef.current?.abort();
    const controller = new AbortController();
    proactiveAbortRef.current = controller;

    setMissionsLoading(true);
    setMissionsError(null);
    setMissionsForbidden(false);

    try {
      const list = await fetchProactiveMissions(reqToken, controller.signal);
      if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
        return;
      }
      setMissions(list);
      setMissionsLoaded(true);
    } catch (err: unknown) {
      if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
        return;
      }
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized(undefined, reqGen);
        return;
      }
      if (isForbiddenApiError(err)) {
        setMissions([]);
        setMissionsForbidden(true);
        setMissionsError('当前凭据无权查看主动任务策略（HTTP 403），会话状态未受影响。');
        return;
      }
      setMissionsError(formatOpsError(err));
    } finally {
      if (proactiveAbortRef.current === controller) {
        proactiveAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setMissionsLoading(false);
      }
    }
  }, [getLiveSessionGen, handleUnauthorized, session]);

  useEffect(() => {
    if (token.length === 0 || session === null) {
      return;
    }
    void fetchProactiveScoped();
    return () => {
      proactiveAbortRef.current?.abort();
      proactiveAbortRef.current = null;
    };
  }, [fetchProactiveScoped, refreshTrigger, session, sessionGen, token]);

  // ── Scoped Fetch 3: Compute Pools, Nodes & Leases (category mount) ──
  const fetchComputeScoped = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0 || session === null) {
      return;
    }

    computeAbortRef.current?.abort();
    const controller = new AbortController();
    computeAbortRef.current = controller;

    setComputeLoading(true);
    setPoolsError(null);
    setNodesError(null);
    setLeasesError(null);

    try {
      const [poolsRes, nodesRes, leasesRes] = await Promise.allSettled([
        fetchComputePools(reqToken, controller.signal),
        fetchComputeNodes(reqToken, controller.signal),
        fetchComputeLeases(reqToken, controller.signal),
      ]);
      if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
        return;
      }

      const rejected = [poolsRes, nodesRes, leasesRes].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      if (rejected.some((r) => isUnauthorizedApiError(r.reason))) {
        handleUnauthorized(undefined, reqGen);
        return;
      }

      if (poolsRes.status === 'fulfilled') {
        setComputePools(poolsRes.value);
        setPoolsError(null);
      } else if (!isAbortError(poolsRes.reason)) {
        setComputePools([]);
        setPoolsError(toScopedEndpointError(poolsRes.reason, 'Compute Pools'));
      }

      if (nodesRes.status === 'fulfilled') {
        setComputeNodes(nodesRes.value);
        setNodesError(null);
      } else if (!isAbortError(nodesRes.reason)) {
        setComputeNodes([]);
        setNodesError(toScopedEndpointError(nodesRes.reason, 'Worker Compute Nodes'));
      }

      if (leasesRes.status === 'fulfilled') {
        setComputeLeases(leasesRes.value);
        setLeasesError(null);
        setComputeLoaded(true);
      } else if (!isAbortError(leasesRes.reason)) {
        setComputeLeases([]);
        setLeasesError(toScopedEndpointError(leasesRes.reason, 'GPU / Compute Leases'));
      }
    } finally {
      if (computeAbortRef.current === controller) {
        computeAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setComputeLoading(false);
      }
    }
  }, [getLiveSessionGen, handleUnauthorized, session]);

  useEffect(() => {
    if (token.length === 0 || session === null) {
      return;
    }
    void fetchComputeScoped();
    return () => {
      computeAbortRef.current?.abort();
      computeAbortRef.current = null;
    };
  }, [fetchComputeScoped, refreshTrigger, session, sessionGen, token]);

  // ── Unified Mutation Runner ──
  const runOpsMutation = useCallback(
    async (
      fn: (reqToken: string, signal: AbortSignal, reqGen: number) => Promise<string | null>,
      onSuccessRefresh?: (reqGen: number) => Promise<void>,
      onError?: (err: unknown, reqGen: number) => void,
    ): Promise<boolean> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0 || busyAction) {
        return false;
      }
      mutationAbortRef.current?.abort();
      const controller = new AbortController();
      mutationAbortRef.current = controller;

      setBusyAction(true);
      setFeedback(null);
      try {
        const successMsg = await fn(reqToken, controller.signal, reqGen);
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return false;
        }
        if (successMsg !== null) {
          setFeedback({ tone: 'success', text: successMsg });
        }
        if (onSuccessRefresh !== undefined) {
          await onSuccessRefresh(reqGen);
        }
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
        onError?.(err, reqGen);
        setFeedback({ tone: 'danger', text: formatOpsError(err) });
        return false;
      } finally {
        if (mutationAbortRef.current === controller) {
          mutationAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [busyAction, getLiveSessionGen, handleUnauthorized, markGuardStale],
  );

  // ── Overview Handlers ──
  const isQuotaSaveDisabled =
    !isGuardActive ||
    overview === null ||
    quotaBaseVersion === null ||
    quotaConflict ||
    busyAction;

  const handleUpdateQuota = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (isQuotaSaveDisabled || overview === null || quotaBaseVersion === null) {
      return;
    }
    const maxAgents = parseQuotaInput(maxAgentsInput);
    const maxRequests = parseQuotaInput(maxRequestsInput);
    const maxQueued = parseQuotaInput(maxQueuedInput);
    const maxWaitMs = parseQuotaInput(maxWaitMsInput);
    if (maxAgents === null || maxRequests === null || maxQueued === null || maxWaitMs === null) {
      setFeedback({
        tone: 'warning',
        text: 'All quota fields (maxAgents, maxRequests, maxQueued, maxWaitMs) must be non-empty safe non-negative integers.',
      });
      return;
    }
    const expectedVersion = quotaBaseVersion;
    await runOpsMutation(
      async (reqToken, _signal, reqGen) => {
        await updateQuotaPolicy(reqToken, {
          expectedVersion,
          maxAgents,
          maxRequests,
          maxQueued,
          maxWaitMs,
        });
        if (getLiveSessionGen() !== reqGen) {
          return null;
        }
        setQuotaBaseVersion(null);
        return `Quota policy updated from CAS v${expectedVersion}.`;
      },
      async (reqGen) => {
        await refreshCore(reqGen);
        if (getLiveSessionGen() === reqGen) {
          setQuotaDirty(false);
          setQuotaConflict(false);
          await fetchEventsScoped();
        }
      },
      (err, reqGen) => {
        if (getLiveSessionGen() === reqGen && isConflictCasError(err)) {
          setQuotaConflict(true);
        }
      },
    );
  };

  const handleCreateTask = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setCreateTaskError(null);
    if (isGuardBlocked || taskTitleInput.trim().length === 0) {
      return;
    }

    let t0Binding:
      | {
          readonly capabilityRef: string;
          readonly input: Record<string, unknown>;
        }
      | undefined;

    if (taskTierInput === 'T0') {
      const capabilityRef = taskT0CapabilityInput.trim();
      if (capabilityRef.length === 0) {
        const msg = 'T0 steps require a deterministic tool (capabilityRef).';
        setCreateTaskError(msg);
        return;
      }
      let parsedArgs: unknown;
      try {
        parsedArgs = JSON.parse(taskT0ArgsJsonInput);
      } catch {
        setCreateTaskError(
          'T0 Tool Arguments JSON is invalid. Please provide a valid JSON object.',
        );
        return;
      }
      if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) {
        setCreateTaskError('T0 Tool Arguments JSON must be a JSON object.');
        return;
      }
      const typedArgs = parsedArgs as Record<string, unknown>;
      const schemaError = validateOpsT0ToolArgs(capabilityRef, typedArgs);
      if (schemaError !== null) {
        setCreateTaskError(schemaError);
        return;
      }
      t0Binding = {
        capabilityRef,
        input: {
          arguments: typedArgs,
        },
      };
    }

    await runOpsMutation(
      async (reqToken, signal, reqGen) => {
        try {
          await createTaskApi(
            reqToken,
            {
              title: taskTitleInput.trim(),
              goal: taskGoalInput.trim(),
              stepKey: taskStepKeyInput.trim() || 'step-1',
              executionTier: taskTierInput,
              ...(taskTierInput === 'T0' ? { requireStrictT0: true } : {}),
              ...(t0Binding !== undefined ? t0Binding : {}),
            },
            signal,
          );
        } catch (err: unknown) {
          if (getLiveSessionGen() === reqGen) {
            if (err instanceof OpcApiError) {
              const detailText =
                err.details !== undefined ? ` — ${JSON.stringify(err.details)}` : '';
              setCreateTaskError(`[${err.code} / HTTP ${err.status}] ${err.message}${detailText}`);
            } else if (!isAbortError(err)) {
              setCreateTaskError(err instanceof Error ? err.message : String(err));
            }
          }
          throw err;
        }
        if (getLiveSessionGen() !== reqGen) {
          return null;
        }
        setCreateTaskError(null);
        setTaskTitleInput('');
        setTaskGoalInput('');
        return 'Task created successfully.';
      },
      async (reqGen) => {
        await refreshCore(reqGen);
        if (getLiveSessionGen() === reqGen) {
          await fetchEventsScoped();
        }
      },
    );
  };

  const handleTransitionTask = async (
    taskId: string,
    targetStatus: string,
    expectedVersion: number,
  ): Promise<void> => {
    if (isGuardBlocked) {
      return;
    }
    await runOpsMutation(
      async (reqToken, signal) => {
        await transitionTaskApi(reqToken, taskId, targetStatus, expectedVersion, { signal });
        return `Task transitioned to ${targetStatus}.`;
      },
      async (reqGen) => {
        if (getLiveSessionGen() !== reqGen) {
          return;
        }
        invalidateTaskCache(taskId);
        await refreshCore(reqGen);
        if (getLiveSessionGen() === reqGen) {
          await fetchEventsScoped();
        }
      },
    );
  };

  const handleToggleOpsDeliverables = (taskId: string): void => {
    if (expandedOpsTaskId === taskId) {
      lastExpandedTaskSigRef.current = null;
      setExpandedOpsTaskId(null);
      return;
    }
    lastExpandedTaskSigRef.current = null;
    setExpandedOpsTaskId(taskId);
  };

  // INV-3: Step Verification strictly bound to displayed expectedResultId from loadOpsDeliverables(taskId)
  const handleVerifyStep = async (
    taskId: string,
    stepId: string,
    verdict: VerifyVerdict,
    displayedResultId: string,
  ): Promise<void> => {
    if (
      isGuardBlocked ||
      busyAction ||
      verifyingKey !== null ||
      loadingDeliverablesByTask[taskId] === true ||
      Boolean(revalidatingDeliverablesByTask[taskId])
    ) {
      return;
    }
    const opsDto = opsDeliverablesByTask[taskId];
    const opsStep = opsDto?.steps.find((s) => s.stepId === stepId);
    const loadedResultId = opsStep?.resultId?.trim() ?? '';
    const expectedResultId = displayedResultId.trim();
    if (
      opsDto === undefined ||
      loadedResultId.length === 0 ||
      expectedResultId.length === 0 ||
      loadedResultId !== expectedResultId
    ) {
      setFeedback({
        tone: 'warning',
        text: '验收结果凭据（resultId）尚未加载或已更新，请先加载/刷新最新验收结果后再提交结论。',
      });
      void fetchTaskOpsDeliverables(taskId, true);
      return;
    }

    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (reqToken.length === 0) {
      return;
    }

    mutationAbortRef.current?.abort();
    const controller = new AbortController();
    mutationAbortRef.current = controller;

    const actionKey = `${stepId}:${verdict}`;
    setBusyAction(true);
    setVerifyingKey(actionKey);
    setFeedback(null);

    try {
      await verifyStepApi(
        reqToken,
        stepId,
        verdict,
        `console:verify:${verdict.toLowerCase()}:${expectedResultId}`,
        {
          expectedResultId,
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
        return;
      }
      setStepStaleAlertById((prev) => {
        if (!(stepId in prev)) return prev;
        const next = { ...prev };
        delete next[stepId];
        return next;
      });
      setFeedback({
        tone: 'success',
        text:
          verdict === 'RETRY'
            ? `Step ${stepId.slice(0, 8)} returned for retry (RETRY) against resultId ${expectedResultId.slice(0, 8)}.`
            : `Step ${stepId.slice(0, 8)} verified (${verdict}) against resultId ${expectedResultId.slice(0, 8)}.`,
      });
      invalidateTaskCache(taskId);
      await Promise.all([
        fetchTaskOpsDeliverables(taskId, true),
        refreshCore(reqGen),
        fetchEventsScoped(),
      ]);
    } catch (err: unknown) {
      if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
        return;
      }
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized(undefined, reqGen);
        return;
      }
      if (err instanceof OpcApiError && err.code === 'COMPANY_STOPPED') {
        markGuardStale(reqGen);
        invalidateTaskCache(taskId);
        setStepStaleAlertById((prev) => ({
          ...prev,
          [stepId]: '公司已处于紧急暂停状态（COMPANY_STOPPED），已触发守卫状态同步，请待恢复后再试。',
        }));
        setFeedback({
          tone: 'warning',
          text: '公司已进入紧急暂停状态（COMPANY_STOPPED），已同步最新守卫状态。',
        });
        return;
      }
      // INV-3: On 409 CONFLICT_CAS, invalidate task cache & guard stale, refresh deliverables, require fresh confirmation
      if (err instanceof OpcApiError && (err.status === 409 || err.code === 'CONFLICT_CAS')) {
        invalidateTaskCache(taskId);
        markGuardStale(reqGen);
        setStepStaleAlertById((prev) => ({
          ...prev,
          [stepId]: `409 CONFLICT_CAS：结果凭据 ${expectedResultId.slice(0, 8)} 已过期。已清除缓存并刷新最新 Ops 交付物，请重新核对新 resultId 后再提交验收。`,
        }));
        setFeedback({
          tone: 'warning',
          text: '步骤产出或守卫纪元已更新（409 CONFLICT_CAS），已刷新最新交付物与守卫状态，请重新核对后再点击 Verify。',
        });
        await fetchTaskOpsDeliverables(taskId, true);
        return;
      }
      setFeedback({ tone: 'danger', text: formatOpsError(err) });
    } finally {
      if (mutationAbortRef.current === controller) {
        mutationAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen) {
        setBusyAction(false);
        setVerifyingKey((curr) => (curr === actionKey ? null : curr));
      }
    }
  };

  // ── Proactive Missions Handlers (Section 1 of ProactiveAttentionTab) ──
  const handlePublishPolicy = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (isGuardBlocked) {
      return;
    }
    if (
      goalRef.trim().length === 0 ||
      triggerRef.trim().length === 0 ||
      budgetRef.trim().length === 0 ||
      approvalRef.trim().length === 0
    ) {
      setFeedback({
        tone: 'warning',
        text: 'goalRef, triggerRef, budgetRef, and approvalRef are required.',
      });
      return;
    }
    const parsedFrom = parseStrictIsoWithTzInput(validFromIso, 'validFromIso');
    if (!parsedFrom.ok) {
      setFeedback({ tone: 'warning', text: parsedFrom.message });
      return;
    }
    const parsedUntil = parseStrictIsoWithTzInput(validUntilIso, 'validUntilIso');
    if (!parsedUntil.ok) {
      setFeedback({ tone: 'warning', text: parsedUntil.message });
      return;
    }
    const parsedInterval = parsePositiveSafeIntInput(intervalSeconds, 'intervalSeconds');
    if (!parsedInterval.ok) {
      setFeedback({ tone: 'warning', text: parsedInterval.message });
      return;
    }
    const parsedGrace = parseOptionalNonNegSafeIntInput(graceSeconds, 'graceSeconds');
    if (!parsedGrace.ok || parsedGrace.value >= parsedInterval.value) {
      setFeedback({
        tone: 'warning',
        text: parsedGrace.ok
          ? 'graceSeconds must be strictly less than intervalSeconds.'
          : parsedGrace.message,
      });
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
      setFeedback({
        tone: 'warning',
        text: 'Rate limit, window, cooldown, and maxDepth must be valid integers.',
      });
      return;
    }

    const ok = await runOpsMutation(
      async (reqToken) => {
        await publishInitiativePolicyApi(reqToken, {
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
        return 'Proactive initiative policy published.';
      },
      fetchProactiveScoped,
    );
    if (ok) {
      setApprovalRef('appr:proactive-next');
    }
  };

  // ── Compute Lease Handlers (Section 2 of ResourceOptimizationTab) ──
  const poolKeyById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of computePools) {
      map.set(p.poolId, p.poolKey);
    }
    return map;
  }, [computePools]);

  const activeOrUnknownLeaseCount = useMemo(
    () =>
      computeLeases.filter((l) => l.state === 'ACTIVE' || l.state === 'UNKNOWN_DISCONNECTED')
        .length,
    [computeLeases],
  );

  const executeMarkLeaseUnknown = async (leaseId: string, reason: string): Promise<void> => {
    if (isGuardUncertain) {
      return;
    }
    await runOpsMutation(
      async (reqToken) => {
        await markComputeLeaseUnknownApi(reqToken, leaseId, { reason });
        return `Compute lease ${leaseId.slice(0, 8)} marked UNKNOWN_DISCONNECTED.`;
      },
      fetchComputeScoped,
    );
  };

  const executeReleaseLease = async (
    leaseId: string,
    releaseEvidenceRef: string,
    durationMsOverride?: number,
  ): Promise<void> => {
    if (isGuardUncertain) {
      return;
    }
    await runOpsMutation(
      async (reqToken) => {
        await releaseComputeLeaseApi(reqToken, leaseId, {
          releaseEvidenceRef,
          ...(durationMsOverride !== undefined ? { durationMsOverride } : {}),
        });
        return `Compute lease ${leaseId.slice(0, 8)} released and reconciled.`;
      },
      fetchComputeScoped,
    );
  };

  const handleRequestMarkLeaseUnknownConfirm = (lease: ComputeLeaseDto): void => {
    if (isGuardUncertain || busyAction) {
      return;
    }
    const trimmedReason = leaseUnknownReason.trim();
    if (trimmedReason.length === 0) {
      setFeedback({
        tone: 'warning',
        text: 'Reason is required before marking a compute lease UNKNOWN_DISCONNECTED.',
      });
      return;
    }
    setLeaseConfirm({
      kind: 'mark_unknown',
      leaseId: lease.leaseId,
      poolLabel: poolKeyById.get(lease.poolId) ?? lease.poolId,
      state: lease.state,
      leaseEpoch: lease.leaseEpoch,
      reason: trimmedReason,
    });
  };

  const handleRequestReleaseLeaseConfirm = (lease: ComputeLeaseDto): void => {
    if (isGuardUncertain || busyAction) {
      return;
    }
    const trimmedEvidence = leaseReleaseEvidenceRef.trim();
    if (trimmedEvidence.length === 0) {
      setFeedback({
        tone: 'warning',
        text: 'Release evidence reference is required before releasing a compute lease.',
      });
      return;
    }
    const trimmedDuration = leaseDurationOverride.trim();
    let parsedDuration: number | undefined;
    if (trimmedDuration.length > 0) {
      if (!/^\d+$/.test(trimmedDuration)) {
        setFeedback({
          tone: 'warning',
          text: 'Optional lease duration override (ms) must be a non-negative integer.',
        });
        return;
      }
      const num = Number(trimmedDuration);
      if (!Number.isSafeInteger(num) || num < 0) {
        setFeedback({
          tone: 'warning',
          text: 'Optional lease duration override (ms) is out of safe integer range.',
        });
        return;
      }
      parsedDuration = num;
    }
    setLeaseConfirm({
      kind: 'release',
      leaseId: lease.leaseId,
      poolLabel: poolKeyById.get(lease.poolId) ?? lease.poolId,
      state: lease.state,
      leaseEpoch: lease.leaseEpoch,
      releaseEvidenceRef: trimmedEvidence,
      ...(parsedDuration !== undefined ? { durationMsOverride: parsedDuration } : {}),
    });
  };

  const tabItems: readonly TabItem[] = [
    {
      id: 'overview',
      label: 'Control Overview',
      count: overview?.tasks.length,
    },
    {
      id: 'proactive',
      label: 'Proactive & Attention',
      ...(missionsLoaded || activeSubTab === 'proactive' || missions.length > 0
        ? { count: missions.length }
        : {}),
    },
    {
      id: 'compute',
      label: 'Compute Pools & GPU Leases',
      ...(computeLoaded || activeSubTab === 'compute' || computeLeases.length > 0
        ? { count: computeLeases.length }
        : {}),
    },
  ];

  const handleSubTabChange = (nextId: string): void => {
    setFeedback(null);
    navigate({ space: 'ops', category: 'execution', subTab: resolveExecutionSubTab(nextId) });
  };

  const handleManualRefresh = (): void => {
    setFeedback(null);
    const reqGen = getLiveSessionGen();
    if (activeSubTab === 'overview') {
      void refreshCore(reqGen).then(() => {
        if (getLiveSessionGen() === reqGen) {
          return fetchEventsScoped();
        }
        return undefined;
      });
    } else if (activeSubTab === 'proactive') {
      void fetchProactiveScoped();
    } else {
      void fetchComputeScoped();
    }
  };

  return (
    <div className="ops-page">
      <header className="ops-page-header">
        <div className="ops-page-heading">
          <div className="ops-page-title-row">
            <h1 className="ops-page-title">Execution &amp; Runtime</h1>
            <Badge tone="info" size="sm">
              Category 5
            </Badge>
          </div>
          <p className="ops-page-subtitle">
            并发配额、任务与步骤调度（T0 确定性工具 &amp; 结果绑定验收）、授权事件流、固定 UTC 主动任务与异构算力租约管理。
          </p>
        </div>
        <div className="ops-page-actions">
          <Button
            variant="secondary"
            size="sm"
            loading={refreshing || eventsLoading || missionsLoading || computeLoading}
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
          ariaLabel="Execution & Runtime 子模块"
        />
      </div>

      {/* ==================================================================== */}
      {/* Sub-tab 1: Control Overview                                          */}
      {/* ==================================================================== */}
      {activeSubTab === 'overview' && (
        <>
          {coreForbidden && (
            <ErrorState
              title="无权查看工作区核心概览（HTTP 403）"
              message={coreError ?? '当前凭据缺少 view.query 权限，已清除受保护视图缓存。'}
              onRetry={() => void refreshCore(getLiveSessionGen())}
            />
          )}

          {!coreForbidden && overview === null && (
            <LoadingState
              label={coreError ?? '正在加载 Quota、Tasks 与运行态概览…'}
            />
          )}

          {overview !== null && (
            <>
              {/* Quota & Concurrency */}
              <section className="ops-section">
                <div className="ops-section-header">
                  <h2 className="ops-section-title">
                    Quota &amp; Concurrency (4 Separated Counters)
                  </h2>
                  <div className="ops-header-meta">
                    {quotaDirty && (
                      <Badge tone="warning" size="sm">
                        Unsaved edits
                      </Badge>
                    )}
                    <Badge tone="neutral" size="sm">
                      Policy v{overview.quota.version}
                    </Badge>
                  </div>
                </div>

                <div className="ops-kpi-grid">
                  <div className="ops-kpi-card">
                    <div className="ops-kpi-label">
                      <span>Agent Headcount</span>
                      {overview.quota.headcountOverLimit && (
                        <Badge tone="warning" size="sm">
                          OVER LIMIT
                        </Badge>
                      )}
                    </div>
                    <div className="ops-kpi-value">
                      {overview.quota.headcount} / {overview.quota.maxAgents}
                    </div>
                    <div className="ops-kpi-sub">Non-retired agent principals</div>
                  </div>

                  <div className="ops-kpi-card">
                    <div className="ops-kpi-label">
                      <span>Distinct Running Agents</span>
                    </div>
                    <div className="ops-kpi-value">{overview.quota.runningDistinctAgents}</div>
                    <div className="ops-kpi-sub">Active non-fenced step leases</div>
                  </div>

                  <div className="ops-kpi-card">
                    <div className="ops-kpi-label">
                      <span>Active Gateway Slots</span>
                      {overview.quota.requestsOverLimit && (
                        <Badge tone="warning" size="sm">
                          OVER LIMIT
                        </Badge>
                      )}
                    </div>
                    <div className="ops-kpi-value">
                      {overview.quota.occupiedSlots} / {overview.quota.maxRequests}
                    </div>
                    <div className="ops-kpi-sub">RESERVED | HANDOFF_MARKED | UNKNOWN</div>
                  </div>

                  <div className="ops-kpi-card">
                    <div className="ops-kpi-label">
                      <span>Queued Waiters</span>
                    </div>
                    <div className="ops-kpi-value">
                      {overview.quota.queuedCount} / {overview.quota.maxQueued}
                    </div>
                    <div className="ops-kpi-sub">maxWaitMs: {overview.quota.maxWaitMs} ms</div>
                  </div>
                </div>

                {quotaConflict && (
                  <div className="ops-banner ops-banner--warning" role="alert">
                    <div className="ops-banner-body">
                      <span className="ops-banner-title">
                        并发配额版本冲突（409 CONFLICT_CAS）
                      </span>
                      <span>
                        并发配额已被其他会话更新（当前表单基线 v{quotaBaseVersion ?? '—'} 已过期；服务端最新为 v
                        {overview.quota.version}）。请先重新加载最新配额后再编辑并保存。
                      </span>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={quotaReloadInFlight || refreshing}
                      disabled={quotaReloadInFlight || refreshing}
                      onClick={() => void handleReloadLatestQuota()}
                    >
                      重新加载最新配额
                    </Button>
                  </div>
                )}

                <form className="ops-form-row" onSubmit={(e) => void handleUpdateQuota(e)}>
                  <label className="ops-field">
                    <span>maxAgents</span>
                    <input
                      type="number"
                      min={0}
                      value={maxAgentsInput}
                      disabled={!isGuardActive || quotaConflict || busyAction}
                      onChange={(e) => {
                        setMaxAgentsInput(e.target.value);
                        setQuotaDirty(true);
                      }}
                    />
                  </label>
                  <label className="ops-field">
                    <span>maxRequests</span>
                    <input
                      type="number"
                      min={0}
                      value={maxRequestsInput}
                      disabled={!isGuardActive || quotaConflict || busyAction}
                      onChange={(e) => {
                        setMaxRequestsInput(e.target.value);
                        setQuotaDirty(true);
                      }}
                    />
                  </label>
                  <label className="ops-field">
                    <span>maxQueued</span>
                    <input
                      type="number"
                      min={0}
                      value={maxQueuedInput}
                      disabled={!isGuardActive || quotaConflict || busyAction}
                      onChange={(e) => {
                        setMaxQueuedInput(e.target.value);
                        setQuotaDirty(true);
                      }}
                    />
                  </label>
                  <label className="ops-field">
                    <span>maxWaitMs</span>
                    <input
                      type="number"
                      min={0}
                      value={maxWaitMsInput}
                      disabled={!isGuardActive || quotaConflict || busyAction}
                      onChange={(e) => {
                        setMaxWaitMsInput(e.target.value);
                        setQuotaDirty(true);
                      }}
                    />
                  </label>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={isQuotaSaveDisabled}
                  >
                    Update Quota (CAS v{quotaBaseVersion ?? overview.quota.version})
                  </Button>
                </form>
              </section>

              {/* Tasks & Steps */}
              <section className="ops-section">
                <div className="ops-section-header">
                  <h2 className="ops-section-title">Tasks &amp; Steps</h2>
                  <Badge tone="neutral" size="sm">
                    {overview.tasks.length} tasks
                  </Badge>
                </div>

                {overview.tasks.length === 0 ? (
                  <EmptyState
                    compact
                    title="暂无任务"
                    description="No tasks created yet. 使用下方快捷表单创建 T0–T5 任务。"
                  />
                ) : (
                  <div className="ops-table-wrap scroll-x" data-testid="ops-tasks-table">
                    <table className="ops-table">
                      <thead>
                        <tr>
                          <th>Task</th>
                          <th>Status</th>
                          <th>Steps</th>
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overview.tasks.map((task) => {
                          const isOpsExpanded = expandedOpsTaskId === task.taskId;
                          const opsDeliverables = opsDeliverablesByTask[task.taskId];
                          const hasLoadedDeliverable = opsDeliverables !== undefined;
                          const isLoadingDeliverable =
                            loadingDeliverablesByTask[task.taskId] === true ||
                            Boolean(revalidatingDeliverablesByTask[task.taskId]);
                          const hasVerifyingStep = task.steps.some((s) => s.status === 'VERIFYING');
                          const opsErrorMsg =
                            localOpsErrors[task.taskId] ?? taskErrorsByTask[task.taskId]?.message;

                          return (
                            <Fragment key={task.taskId}>
                              <tr>
                                <td>
                                  <div>
                                    <strong>{task.title}</strong>
                                  </div>
                                  <div className="ops-mono ops-muted">
                                    {task.taskId} · v{task.version}
                                  </div>
                                </td>
                                <td>
                                  <Badge tone="info" size="sm">
                                    {task.status}
                                  </Badge>
                                </td>
                                <td>
                                  <div className="ops-steps-list">
                                    {task.steps.map((step) => {
                                      const opsStep = opsDeliverables?.steps.find(
                                        (ds) => ds.stepId === step.stepId,
                                      );
                                      const boundResultId = opsStep?.resultId?.trim() ?? '';
                                      const hasBoundResultId =
                                        hasLoadedDeliverable && boundResultId.length > 0;
                                      const staleAlert = stepStaleAlertById[step.stepId];
                                      const passBusy = verifyingKey === `${step.stepId}:PASS`;
                                      const retryBusy = verifyingKey === `${step.stepId}:RETRY`;
                                      const failBusy = verifyingKey === `${step.stepId}:FAIL`;
                                      const verifyDisabled =
                                        !hasLoadedDeliverable ||
                                        !hasBoundResultId ||
                                        isLoadingDeliverable ||
                                        verifyingKey !== null ||
                                        busyAction ||
                                        !isGuardActive;

                                      return (
                                        <div key={step.stepId} className="ops-step-item">
                                          <div>
                                            <strong className="ops-mono">{step.stepKey}</strong> (
                                            {step.executionTier}) ·{' '}
                                            <Badge tone="neutral" size="sm">
                                              {step.status}
                                            </Badge>{' '}
                                            · epoch{' '}
                                            <span className="ops-mono">{step.epoch}</span> ·
                                            retries{' '}
                                            <span className="ops-mono">
                                              {step.retryCount}/{step.maxRetries}
                                            </span>
                                          </div>

                                          {step.status === 'VERIFYING' && (
                                            <div className="ops-step-verify-group">
                                              {isLoadingDeliverable ? (
                                                <Badge tone="warning" size="sm">
                                                  加载验收结果中…
                                                </Badge>
                                              ) : hasBoundResultId ? (
                                                <Badge tone="info" size="sm">
                                                  resultId: {boundResultId.slice(0, 8)}
                                                </Badge>
                                              ) : (
                                                <>
                                                  {hasLoadedDeliverable && (
                                                    <Badge tone="warning" size="sm">
                                                      暂无 resultId
                                                    </Badge>
                                                  )}
                                                  <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    onClick={() =>
                                                      void fetchTaskOpsDeliverables(
                                                        task.taskId,
                                                        true,
                                                      )
                                                    }
                                                  >
                                                    {hasLoadedDeliverable
                                                      ? '刷新验收结果'
                                                      : '加载验收结果'}
                                                  </Button>
                                                </>
                                              )}
                                              <Button
                                                variant="success"
                                                size="sm"
                                                loading={passBusy}
                                                disabled={verifyDisabled}
                                                onClick={() =>
                                                  void handleVerifyStep(
                                                    task.taskId,
                                                    step.stepId,
                                                    'PASS',
                                                    boundResultId,
                                                  )
                                                }
                                              >
                                                {passBusy ? '提交中…' : 'Verify PASS'}
                                              </Button>
                                              <Button
                                                variant="secondary"
                                                size="sm"
                                                loading={retryBusy}
                                                disabled={verifyDisabled}
                                                onClick={() =>
                                                  void handleVerifyStep(
                                                    task.taskId,
                                                    step.stepId,
                                                    'RETRY',
                                                    boundResultId,
                                                  )
                                                }
                                              >
                                                {retryBusy ? '提交中…' : '退回重试 (RETRY)'}
                                              </Button>
                                              <Button
                                                variant="danger"
                                                size="sm"
                                                loading={failBusy}
                                                disabled={verifyDisabled}
                                                onClick={() =>
                                                  setRejectConfirm({
                                                    taskId: task.taskId,
                                                    taskTitle: task.title,
                                                    stepId: step.stepId,
                                                    stepKey: step.stepKey,
                                                    resultId: boundResultId,
                                                  })
                                                }
                                              >
                                                {failBusy ? '提交中…' : 'Verify FAIL'}
                                              </Button>
                                            </div>
                                          )}

                                          {staleAlert !== undefined && (
                                            <div className="ops-step-stale-note" role="alert">
                                              {staleAlert}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                </td>
                                <td>
                                  <div className="ops-task-actions">
                                    {task.status === 'DRAFT' && (
                                      <Button
                                        variant="primary"
                                        size="sm"
                                        disabled={busyAction || isGuardBlocked}
                                        onClick={() =>
                                          void handleTransitionTask(
                                            task.taskId,
                                            'READY',
                                            task.version,
                                          )
                                        }
                                      >
                                        Mark READY
                                      </Button>
                                    )}
                                    {task.status === 'VERIFYING' && (
                                      <Button
                                        variant="success"
                                        size="sm"
                                        disabled={busyAction || isGuardBlocked}
                                        onClick={() =>
                                          void handleTransitionTask(
                                            task.taskId,
                                            'COMPLETED',
                                            task.version,
                                          )
                                        }
                                      >
                                        Complete Task
                                      </Button>
                                    )}
                                    {!isOpsExpanded &&
                                      hasVerifyingStep &&
                                      !hasLoadedDeliverable && (
                                        <Button
                                          variant="primary"
                                          size="sm"
                                          loading={isLoadingDeliverable}
                                          onClick={() =>
                                            void fetchTaskOpsDeliverables(task.taskId, true)
                                          }
                                        >
                                          加载验收结果
                                        </Button>
                                      )}
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      onClick={() => handleToggleOpsDeliverables(task.taskId)}
                                    >
                                      {isOpsExpanded ? '收起产出 / 耗费' : '查看产出 / 耗费'}
                                    </Button>
                                  </div>
                                </td>
                              </tr>

                              {isOpsExpanded && (
                                <tr>
                                  <td colSpan={4} className="ops-deliverables-cell">
                                    <div className="ops-deliverables-box">
                                      <div className="ops-deliverables-header">
                                        <div className="ops-meta-strip">
                                          <strong>Ops Deliverable &amp; Cost Telemetry</strong>
                                          {opsDeliverables !== undefined && (
                                            <>
                                              <span>
                                                Total Cost:{' '}
                                                <strong className="ops-mono ops-tabular">
                                                  {formatMicroUsdString(
                                                    opsDeliverables.totalCostMicroUsd,
                                                  )}
                                                </strong>
                                              </span>
                                              <span>
                                                Status:{' '}
                                                <span className="ops-mono">
                                                  {opsDeliverables.status} (v
                                                  {opsDeliverables.version})
                                                </span>
                                              </span>
                                            </>
                                          )}
                                        </div>
                                        <Button
                                          variant="secondary"
                                          size="sm"
                                          loading={isLoadingDeliverable}
                                          onClick={() =>
                                            void fetchTaskOpsDeliverables(task.taskId, true)
                                          }
                                        >
                                          Refresh Telemetry
                                        </Button>
                                      </div>

                                      {opsErrorMsg !== undefined && (
                                        <ErrorState
                                          compact
                                          title="交付物遥测加载失败"
                                          message={opsErrorMsg}
                                          onRetry={() =>
                                            void fetchTaskOpsDeliverables(task.taskId, true)
                                          }
                                        />
                                      )}

                                      {isLoadingDeliverable && opsDeliverables === undefined ? (
                                        <LoadingState
                                          compact
                                          label="Loading deliverable & usage telemetry..."
                                        />
                                      ) : opsDeliverables !== undefined ? (
                                        <div className="ops-steps-list">
                                          {opsDeliverables.acceptanceCriteria.length > 0 && (
                                            <div className="ops-deliverable-step">
                                              <div className="ops-metric-k">
                                                Acceptance Criteria
                                              </div>
                                              <ul>
                                                {opsDeliverables.acceptanceCriteria.map((ac, i) => (
                                                  <li key={`${task.taskId}-ops-ac-${i}`}>{ac}</li>
                                                ))}
                                              </ul>
                                            </div>
                                          )}

                                          {opsDeliverables.steps.map((step) => (
                                            <div
                                              key={step.stepId}
                                              className="ops-deliverable-step"
                                            >
                                              <div className="ops-deliverables-header">
                                                <div>
                                                  <strong className="ops-mono">
                                                    {step.stepKey}
                                                  </strong>{' '}
                                                  ({step.executionTier}) ·{' '}
                                                  <strong>{step.title}</strong>
                                                </div>
                                                <div className="ops-header-meta">
                                                  <Badge tone="neutral" size="sm">
                                                    {step.status}
                                                  </Badge>
                                                  <Badge tone="info" size="sm">
                                                    verdict: {step.verdict ?? 'NONE'}
                                                  </Badge>
                                                  {step.resultId !== null && (
                                                    <Badge tone="primary" size="sm">
                                                      resultId: {step.resultId.slice(0, 8)}
                                                    </Badge>
                                                  )}
                                                  <span className="ops-mono ops-muted">
                                                    epoch {step.epoch} · retries {step.retryCount}/
                                                    {step.maxRetries}
                                                  </span>
                                                </div>
                                              </div>

                                              <div className="ops-telemetry-grid">
                                                <div>
                                                  <div className="ops-metric-k">Model Usage</div>
                                                  {step.usageByModel.length === 0 ? (
                                                    <div className="ops-muted">
                                                      No metered model usage recorded.
                                                    </div>
                                                  ) : (
                                                    <div className="ops-steps-list">
                                                      {step.usageByModel.map((u, idx) => (
                                                        <div
                                                          key={`${step.stepId}-u-${idx}`}
                                                          className="ops-usage-row ops-tabular"
                                                        >
                                                          <span>{u.modelName}</span>
                                                          <span>
                                                            in: {u.inputTokens} / out:{' '}
                                                            {u.outputTokens}
                                                          </span>
                                                          <strong>
                                                            {formatMicroUsdString(u.costMicroUsd)}
                                                          </strong>
                                                        </div>
                                                      ))}
                                                    </div>
                                                  )}
                                                </div>

                                                <div>
                                                  <div className="ops-metric-k">
                                                    Artifact Provenance
                                                  </div>
                                                  {step.artifactId !== null ? (
                                                    <div className="ops-code-box">
                                                      <div>artifactId: {step.artifactId}</div>
                                                      <div>
                                                        sha256: {step.contentHash ?? 'n/a'}
                                                      </div>
                                                      <div>
                                                        storageRef: {step.storageRef ?? 'n/a'} (
                                                        {step.byteLength ?? '0'} B)
                                                      </div>
                                                    </div>
                                                  ) : (
                                                    <div className="ops-muted">
                                                      No artifact attached.
                                                    </div>
                                                  )}
                                                  {step.deliverableUnavailableReason !== null && (
                                                    <Badge tone="warning" size="sm">
                                                      unavailable:{' '}
                                                      {step.deliverableUnavailableReason}
                                                    </Badge>
                                                  )}
                                                </div>
                                              </div>

                                              {step.summary !== null &&
                                                step.summary.trim().length > 0 && (
                                                  <div>
                                                    <div className="ops-metric-k">Summary</div>
                                                    <div className="ops-markdown-surface">
                                                      <MarkdownView
                                                        content={step.summary}
                                                        className="md-view-compact"
                                                      />
                                                    </div>
                                                  </div>
                                                )}

                                              {step.verificationNotes !== undefined &&
                                                step.verificationNotes !== null &&
                                                step.verificationNotes.trim().length > 0 && (
                                                  <div>
                                                    <div className="ops-metric-k">
                                                      Verification Notes
                                                    </div>
                                                    <div className="ops-code-box">
                                                      {step.verificationNotes}
                                                    </div>
                                                  </div>
                                                )}

                                              {step.deliverableText !== null &&
                                                step.deliverableText.trim().length > 0 && (
                                                  <div>
                                                    <div className="ops-metric-k">
                                                      Deliverable Content
                                                      {step.deliverableTruncated
                                                        ? ' (truncated)'
                                                        : ''}
                                                    </div>
                                                    <div className="ops-markdown-surface">
                                                      <MarkdownView
                                                        content={step.deliverableText}
                                                      />
                                                    </div>
                                                  </div>
                                                )}
                                            </div>
                                          ))}
                                        </div>
                                      ) : null}
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                <form
                  className="ops-form-row"
                  data-testid="ops-create-task-form"
                  onSubmit={(e) => void handleCreateTask(e)}
                >
                  <label className="ops-field ops-field--wide">
                    <span>Task Title</span>
                    <input
                      type="text"
                      placeholder="Create task title..."
                      value={taskTitleInput}
                      onChange={(e) => setTaskTitleInput(e.target.value)}
                    />
                  </label>
                  <label className="ops-field ops-field--wide">
                    <span>Goal</span>
                    <input
                      type="text"
                      placeholder="Optional goal..."
                      value={taskGoalInput}
                      onChange={(e) => setTaskGoalInput(e.target.value)}
                    />
                  </label>
                  <label className="ops-field">
                    <span>Step Key</span>
                    <input
                      type="text"
                      value={taskStepKeyInput}
                      onChange={(e) => setTaskStepKeyInput(e.target.value)}
                    />
                  </label>
                  <label className="ops-field">
                    <span>Tier</span>
                    <select
                      value={taskTierInput}
                      onChange={(e) => {
                        setCreateTaskError(null);
                        setTaskTierInput(e.target.value as TaskTier);
                      }}
                    >
                      <option value="T0">T0 (Tool)</option>
                      <option value="T1">T1</option>
                      <option value="T2">T2</option>
                      <option value="T3">T3</option>
                      <option value="T4">T4</option>
                      <option value="T5">T5</option>
                    </select>
                  </label>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={
                      busyAction ||
                      isGuardBlocked ||
                      taskTitleInput.trim().length === 0 ||
                      (taskTierInput === 'T0' && taskT0CapabilityInput.trim().length === 0)
                    }
                  >
                    Create Task
                  </Button>

                  {taskTierInput === 'T0' && (
                    <div className="ops-t0-box">
                      <label className="ops-field ops-field--wide">
                        <span>Deterministic Tool (capabilityRef) *</span>
                        <select
                          value={taskT0CapabilityInput}
                          onChange={(e) => {
                            const nextTool = e.target.value as OpsT0ToolName;
                            setCreateTaskError(null);
                            setTaskT0CapabilityInput(nextTool);
                            setTaskT0ArgsJsonInput(OPS_T0_TOOL_DEFAULT_ARGS[nextTool]);
                          }}
                        >
                          <option value="text.dedupe_lines">text.dedupe_lines</option>
                          <option value="text.analyze_sources">text.analyze_sources</option>
                        </select>
                      </label>
                      <label className="ops-field ops-field--full">
                        <span>Tool Arguments JSON *</span>
                        <textarea
                          className="ops-mono-input"
                          rows={4}
                          value={taskT0ArgsJsonInput}
                          onChange={(e) => {
                            setCreateTaskError(null);
                            setTaskT0ArgsJsonInput(e.target.value);
                          }}
                          placeholder='{"text":"line1\nline1\nline2"}'
                        />
                      </label>
                    </div>
                  )}

                  {createTaskError !== null && (
                    <div className="ops-banner ops-banner--danger ops-field--full" role="alert">
                      <div className="ops-banner-body">{createTaskError}</div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setCreateTaskError(null)}
                      >
                        Dismiss
                      </Button>
                    </div>
                  )}
                </form>
              </section>
            </>
          )}

          {/* Recent Authorized Events */}
          <section className="ops-section">
            <div className="ops-section-header">
              <h2 className="ops-section-title">Recent Authorized Events (SSE Projection)</h2>
              <div className="ops-header-meta">
                <Badge tone="neutral" size="sm">
                  {events.length} events
                </Badge>
                <Button
                  variant="secondary"
                  size="sm"
                  loading={eventsLoading}
                  onClick={() => void fetchEventsScoped()}
                >
                  拉取最新 50 条
                </Button>
              </div>
            </div>

            {eventsError !== null && (
              <ErrorState
                compact
                title={eventsForbidden ? '无权读取事件流（403）' : '事件流加载失败'}
                message={eventsError}
                onRetry={() => void fetchEventsScoped()}
              />
            )}

            {eventsLoading && events.length === 0 && eventsError === null ? (
              <LoadingState compact label="正在拉取最新授权事件…" />
            ) : events.length === 0 && eventsError === null ? (
              <EmptyState compact title="暂无 Outbox 事件" description="No outbox events recorded yet." />
            ) : (
              <div className="ops-events-list">
                {events.map((ev) => (
                  <div key={ev.eventId} className="ops-event-item">
                    <div className="ops-event-head">
                      <div className="ops-header-meta">
                        <Badge tone="info" size="sm">
                          #{ev.streamSequence}
                        </Badge>
                        <strong className="ops-mono">{ev.eventType}</strong>
                        <span className="ops-muted">
                          ({ev.aggregateType}
                          {ev.aggregateId !== null ? `:${ev.aggregateId.slice(0, 8)}` : ''})
                        </span>
                      </div>
                      <span className="ops-mono ops-muted">{ev.createdAtIso}</span>
                    </div>
                    <div className="ops-code-box">{JSON.stringify(ev.payload)}</div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {/* ==================================================================== */}
      {/* Sub-tab 2: Proactive & Attention (Proactive Missions)                */}
      {/* ==================================================================== */}
      {activeSubTab === 'proactive' && (
        <section className="ops-section">
          <div className="ops-section-header">
            <h2 className="ops-section-title">
              Bounded Fixed-UTC Proactive Missions (Zero Bursting · Explicit Task Binding)
            </h2>
            <Badge tone="neutral" size="sm">
              {missions.length} missions
            </Badge>
          </div>

          {missionsError !== null && (
            <ErrorState
              compact
              title={missionsForbidden ? '无权访问主动任务（403）' : '主动任务加载失败'}
              message={missionsError}
              onRetry={() => void fetchProactiveScoped()}
            />
          )}

          {!missionsForbidden && (
            <>
              <form
                className="ops-form-row ops-form-row--borderless"
                onSubmit={(e) => void handlePublishPolicy(e)}
              >
                <label className="ops-field">
                  <span>Goal Ref</span>
                  <input
                    type="text"
                    value={goalRef}
                    onChange={(e) => setGoalRef(e.target.value)}
                  />
                </label>
                <label className="ops-field">
                  <span>Trigger Ref</span>
                  <input
                    type="text"
                    value={triggerRef}
                    onChange={(e) => setTriggerRef(e.target.value)}
                  />
                </label>
                <label className="ops-field ops-field--wide">
                  <span>Budget Ref (Envelope/Acct)</span>
                  <input
                    type="text"
                    placeholder="budget UUID or ref"
                    value={budgetRef}
                    onChange={(e) => setBudgetRef(e.target.value)}
                  />
                </label>
                <label className="ops-field">
                  <span>Approval Ref</span>
                  <input
                    type="text"
                    value={approvalRef}
                    onChange={(e) => setApprovalRef(e.target.value)}
                  />
                </label>
                <label className="ops-field ops-field--wide">
                  <span>Valid From (UTC ISO)</span>
                  <input
                    type="text"
                    className="ops-mono-input"
                    value={validFromIso}
                    onChange={(e) => setValidFromIso(e.target.value)}
                  />
                </label>
                <label className="ops-field ops-field--wide">
                  <span>Valid Until (UTC ISO)</span>
                  <input
                    type="text"
                    className="ops-mono-input"
                    value={validUntilIso}
                    onChange={(e) => setValidUntilIso(e.target.value)}
                  />
                </label>
                <label className="ops-field">
                  <span>Interval (s)</span>
                  <input
                    type="number"
                    min={1}
                    value={intervalSeconds}
                    onChange={(e) => setIntervalSeconds(e.target.value)}
                  />
                </label>
                <label className="ops-field">
                  <span>Grace (s)</span>
                  <input
                    type="number"
                    min={0}
                    value={graceSeconds}
                    onChange={(e) => setGraceSeconds(e.target.value)}
                  />
                </label>
                <label className="ops-field">
                  <span>Misfire</span>
                  <select
                    value={misfirePolicy}
                    onChange={(e) => setMisfirePolicy(e.target.value as 'LATEST' | 'SKIP')}
                  >
                    <option value="LATEST">LATEST</option>
                    <option value="SKIP">SKIP</option>
                  </select>
                </label>
                <label className="ops-field">
                  <span>Max / Win</span>
                  <input
                    type="number"
                    min={0}
                    value={maxPerWindow}
                    onChange={(e) => setMaxPerWindow(e.target.value)}
                  />
                </label>
                <label className="ops-field">
                  <span>Window (s)</span>
                  <input
                    type="number"
                    min={1}
                    value={windowSeconds}
                    onChange={(e) => setWindowSeconds(e.target.value)}
                  />
                </label>
                <label className="ops-field">
                  <span>Cooldown (s)</span>
                  <input
                    type="number"
                    min={0}
                    value={cooldownSeconds}
                    onChange={(e) => setCooldownSeconds(e.target.value)}
                  />
                </label>
                <label className="ops-field">
                  <span>Max Depth</span>
                  <input
                    type="number"
                    min={0}
                    value={maxDepth}
                    onChange={(e) => setMaxDepth(e.target.value)}
                  />
                </label>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={busyAction || isGuardBlocked}
                >
                  Publish Policy
                </Button>
              </form>

              {lastScanResult !== null && (
                <div className="ops-banner ops-banner--info">
                  <div className="ops-banner-body">
                    <span>
                      Last UTC Scan: outcome{' '}
                      <strong className="ops-mono">{lastScanResult.outcome}</strong> ·
                      skippedCount{' '}
                      <strong className="ops-mono">{lastScanResult.skippedCount}</strong> · slot{' '}
                      <strong className="ops-mono">{lastScanResult.selectedSlotIso ?? 'none'}</strong>
                    </span>
                  </div>
                </div>
              )}

              {missionsLoading && missions.length === 0 ? (
                <LoadingState compact label="Loading proactive missions..." />
              ) : missions.length === 0 ? (
                <EmptyState
                  compact
                  title="暂无主动任务策略"
                  description="No proactive missions published yet."
                />
              ) : (
                <div className="ops-budget-list">
                  {missions.map((m) => {
                    const nowInput = scanNowByMission[m.head.missionId] ?? '';
                    return (
                      <div key={m.head.missionId} className="ops-budget-card">
                        <div className="ops-deliverables-header">
                          <div className="ops-header-meta">
                            <strong className="ops-mono">
                              {m.activePolicy?.goalRef ?? m.head.missionId}
                            </strong>
                            <Badge tone={m.head.enabled ? 'success' : 'neutral'} size="sm">
                              {m.head.enabled ? 'ENABLED' : 'DISABLED'}
                            </Badge>
                            <Badge tone="neutral" size="sm">
                              rev {m.head.revision} · v{m.head.version}
                            </Badge>
                          </div>

                          <div className="ops-header-meta">
                            <Button
                              variant={m.head.enabled ? 'danger' : 'secondary'}
                              size="sm"
                              disabled={busyAction || isGuardBlocked}
                              onClick={() => {
                                if (m.head.enabled) {
                                  setDisableMissionConfirm({
                                    missionId: m.head.missionId,
                                    goalRef: m.activePolicy?.goalRef ?? m.head.missionId,
                                    version: m.head.version,
                                  });
                                  return;
                                }
                                void runOpsMutation(
                                  async (reqToken) => {
                                    await toggleInitiativeHeadApi(reqToken, m.head.missionId, {
                                      expectedVersion: m.head.version,
                                      enabled: true,
                                    });
                                    return `Mission ${m.head.missionId.slice(0, 8)} enabled.`;
                                  },
                                  fetchProactiveScoped,
                                );
                              }}
                            >
                              {m.head.enabled ? 'Disable' : 'Enable'}
                            </Button>

                            <label className="ops-field">
                              <input
                                type="text"
                                className="ops-mono-input"
                                placeholder="Optional nowIso (UTC)"
                                aria-label="Optional nowIso (UTC)"
                                value={nowInput}
                                onChange={(e) =>
                                  setScanNowByMission((prev) => ({
                                    ...prev,
                                    [m.head.missionId]: e.target.value,
                                  }))
                                }
                              />
                            </label>

                            <Button
                              variant="primary"
                              size="sm"
                              disabled={busyAction || isGuardBlocked}
                              onClick={() => {
                                let validNow: string | undefined;
                                if (nowInput.trim().length > 0) {
                                  const parsed = parseStrictIsoWithTzInput(nowInput, 'nowIso');
                                  if (!parsed.ok) {
                                    setFeedback({ tone: 'warning', text: parsed.message });
                                    return;
                                  }
                                  validNow = parsed.value;
                                }
                                void runOpsMutation(
                                  async (reqToken, _signal, reqGen) => {
                                    const res = await scanProactiveUtcSlotApi(
                                      reqToken,
                                      m.head.missionId,
                                      {
                                        ...(validNow !== undefined ? { nowIso: validNow } : {}),
                                      },
                                    );
                                    if (getLiveSessionGen() === reqGen) {
                                      setLastScanResult(res);
                                    }
                                    return `UTC slot scanned: ${res.outcome}`;
                                  },
                                  fetchProactiveScoped,
                                );
                              }}
                            >
                              Scan UTC Slot
                            </Button>
                          </div>
                        </div>

                        <div className="ops-meta-strip">
                          <span>
                            Mission: <span className="ops-mono">{m.head.missionId}</span>
                          </span>
                          <span>
                            Watermark:{' '}
                            <strong className="ops-mono">{m.head.scanWatermarkIso}</strong>
                          </span>
                          {m.activePolicy !== null && (
                            <span>
                              Interval:{' '}
                              <strong className="ops-mono">
                                {m.activePolicy.intervalSeconds}s
                              </strong>{' '}
                              · Misfire:{' '}
                              <strong className="ops-mono">
                                {m.activePolicy.misfirePolicy}
                              </strong>
                            </span>
                          )}
                        </div>

                        {m.recentOccurrences.length > 0 && (
                          <div className="ops-steps-list">
                            {m.recentOccurrences.map((occ) => {
                              const bound = m.taskBindings.find(
                                (b) => b.occurrenceKey === occ.occurrenceKey,
                              );
                              const occId = `${m.head.missionId}:${occ.occurrenceKey}`;
                              const apprVal = bindApprovalByOcc[occId] ?? 'appr:bind-task-1';

                              return (
                                <div key={occ.occurrenceKey} className="ops-step-item">
                                  <div className="ops-header-meta">
                                    <Badge
                                      tone={
                                        occ.outcome === 'PROPOSAL_CANDIDATE_ONLY'
                                          ? 'info'
                                          : 'warning'
                                      }
                                      size="sm"
                                    >
                                      {occ.outcome}
                                    </Badge>
                                    <span className="ops-mono">{occ.occurrenceKey}</span>
                                    <span>
                                      skipped <strong className="ops-mono">{occ.skippedCount}</strong>
                                    </span>
                                  </div>

                                  {bound !== undefined ? (
                                    <Badge tone="success" size="sm">
                                      TASK BOUND: {bound.taskId.slice(0, 8)}
                                    </Badge>
                                  ) : occ.outcome === 'PROPOSAL_CANDIDATE_ONLY' ? (
                                    <div className="ops-header-meta">
                                      <label className="ops-field">
                                        <input
                                          type="text"
                                          aria-label="Bind approvalRef"
                                          value={apprVal}
                                          onChange={(e) =>
                                            setBindApprovalByOcc((prev) => ({
                                              ...prev,
                                              [occId]: e.target.value,
                                            }))
                                          }
                                        />
                                      </label>
                                      <Button
                                        variant="success"
                                        size="sm"
                                        disabled={busyAction || isGuardBlocked}
                                        onClick={() => {
                                          const cleanApprovalRef = apprVal.trim();
                                          if (cleanApprovalRef.length === 0) {
                                            setFeedback({
                                              tone: 'warning',
                                              text: 'approvalRef is required to bind a proactive occurrence to a task.',
                                            });
                                            return;
                                          }
                                          void runOpsMutation(
                                            async (reqToken) => {
                                              await bindInitiativeTaskApi(
                                                reqToken,
                                                m.head.missionId,
                                                {
                                                  occurrenceKey: occ.occurrenceKey,
                                                  approvalRef: cleanApprovalRef,
                                                  title: `Proactive Task ${occ.occurrenceKey}`,
                                                },
                                              );
                                              return `Occurrence ${occ.occurrenceKey} bound to task.`;
                                            },
                                            async (reqGen) => {
                                              await fetchProactiveScoped();
                                              if (getLiveSessionGen() === reqGen) {
                                                await refreshCore(reqGen);
                                              }
                                            },
                                          );
                                        }}
                                      >
                                        Bind Task (Approve)
                                      </Button>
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
            </>
          )}
        </section>
      )}

      {/* ==================================================================== */}
      {/* Sub-tab 3: Compute Pools, Worker Nodes & GPU Leases                  */}
      {/* ==================================================================== */}
      {activeSubTab === 'compute' && (
        <section className="ops-section">
          <div className="ops-section-header">
            <h2 className="ops-section-title">
              Heterogeneous Compute Pools, Worker Nodes &amp; GPU Leases
            </h2>
            <div className="ops-header-meta">
              <Badge tone="info" size="sm">
                {computePools.length} pools
              </Badge>
              <Badge tone="neutral" size="sm">
                {computeNodes.length} nodes
              </Badge>
              <Badge tone={activeOrUnknownLeaseCount > 0 ? 'warning' : 'neutral'} size="sm">
                {activeOrUnknownLeaseCount} active/held leases
              </Badge>
            </div>
          </div>

          <h3 className="ops-subsection-title">Compute Pools ({computePools.length})</h3>
          {poolsError !== null ? (
            <ErrorState
              compact
              title={
                poolsError.forbidden ? '无权访问 Compute Pools（403）' : 'Compute Pools 加载失败'
              }
              message={poolsError.message}
              onRetry={() => void fetchComputeScoped()}
            />
          ) : computeLoading && computePools.length === 0 ? (
            <LoadingState compact label="正在加载算力池…" />
          ) : computePools.length === 0 ? (
            <EmptyState compact title="暂无算力池" description="No compute pools registered yet." />
          ) : (
            <div className="ops-table-wrap scroll-x">
              <table className="ops-table">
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
                        <strong className="ops-mono">{pool.poolKey}</strong>
                        <div className="ops-mono ops-muted">
                          {pool.placement} · v{pool.version}
                        </div>
                      </td>
                      <td className="ops-mono">
                        <div>{pool.region}</div>
                        <div className="ops-muted">{pool.dataResidencyPolicy}</div>
                      </td>
                      <td>
                        <Badge tone={poolStatusTone(pool.status)} size="sm">
                          {pool.status}
                        </Badge>
                      </td>
                      <td className="ops-mono ops-tabular">
                        {pool.observedVramMb ?? '—'} / {pool.vramCapacityMb} MB
                        <div className="ops-muted">reserved: {pool.vramReservedMb} MB</div>
                      </td>
                      <td className="ops-mono ops-tabular">
                        {pool.observedSlots ?? '—'} / {pool.slotCapacity}
                        <div className="ops-muted">
                          reserved: {pool.slotsReserved} · reserve: {pool.emergencyReserveSlots}
                        </div>
                      </td>
                      <td className="ops-mono ops-tabular">
                        {pool.observedTempCelsius ?? '—'} / {pool.maxTempCelsius} °C
                      </td>
                      <td className="ops-mono ops-tabular">
                        <div>
                          hw: {formatMicroUsdString(pool.hwAmortizationMicroUsdPerHour)}/hr
                        </div>
                        <div className="ops-muted">
                          energy: {formatMicroUsdString(pool.energyMicroUsdPerHour)}/hr
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="ops-subsection-title">Worker Compute Nodes ({computeNodes.length})</h3>
          {nodesError !== null ? (
            <ErrorState
              compact
              title={
                nodesError.forbidden
                  ? '无权访问 Worker Compute Nodes（403）'
                  : 'Worker Compute Nodes 加载失败'
              }
              message={nodesError.message}
              onRetry={() => void fetchComputeScoped()}
            />
          ) : computeLoading && computeNodes.length === 0 ? (
            <LoadingState compact label="正在加载算力工作节点…" />
          ) : computeNodes.length === 0 ? (
            <EmptyState
              compact
              title="暂无算力工作节点"
              description="No worker compute nodes registered yet."
            />
          ) : (
            <div className="ops-table-wrap scroll-x">
              <table className="ops-table">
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
                      <td className="ops-mono">
                        <div>{n.nodeId}</div>
                        <div className="ops-muted">
                          pool: {poolKeyById.get(n.poolId) ?? n.poolId}
                        </div>
                      </td>
                      <td>
                        <Badge tone={nodeStatusTone(n.status)} size="sm">
                          {n.status}
                        </Badge>
                      </td>
                      <td className="ops-mono">
                        <div>{n.failureDomain}</div>
                        <div className="ops-muted">nonce: {n.bootNonce}</div>
                      </td>
                      <td className="ops-mono">
                        <div>{n.deploymentVersion}</div>
                        <div className="ops-muted">{n.activeSessionRef}</div>
                      </td>
                      <td className="ops-mono">{n.lastHeartbeatAtIso}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="ops-subsection-title">
            GPU / Compute Leases ({computeLeases.length})
          </h3>

          {leasesError !== null ? (
            <ErrorState
              compact
              title={
                leasesError.forbidden
                  ? '无权访问 GPU / Compute Leases（403）'
                  : 'GPU / Compute Leases 加载失败'
              }
              message={leasesError.message}
              onRetry={() => void fetchComputeScoped()}
            />
          ) : computeLoading && computeLeases.length === 0 ? (
            <LoadingState compact label="正在加载算力租约…" />
          ) : (
            <>
              <div className="ops-form-row ops-form-row--borderless">
                <label className="ops-field ops-field--wide">
                  <span>Mark-Unknown Reason</span>
                  <input
                    type="text"
                    value={leaseUnknownReason}
                    onChange={(e) => setLeaseUnknownReason(e.target.value)}
                    placeholder="Disconnect reason"
                  />
                </label>
                <label className="ops-field ops-field--wide">
                  <span>Release Evidence Ref (Required for release)</span>
                  <input
                    type="text"
                    value={leaseReleaseEvidenceRef}
                    onChange={(e) => setLeaseReleaseEvidenceRef(e.target.value)}
                    placeholder="nvidia-smi://..."
                  />
                </label>
                <label className="ops-field">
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
                <EmptyState
                  compact
                  title="暂无算力租约记录"
                  description="No compute leases recorded yet."
                />
              ) : (
                <div className="ops-table-wrap scroll-x">
                  <table className="ops-table">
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
                          <td className="ops-mono">
                            <div>{l.leaseId}</div>
                            <div className="ops-muted">
                              pool: {poolKeyById.get(l.poolId) ?? l.poolId}
                            </div>
                          </td>
                          <td>
                            <Badge tone={leaseStateTone(l.state)} size="sm">
                              {l.state}
                            </Badge>
                          </td>
                          <td className="ops-mono ops-tabular">
                            {l.vramReservedMb} MB · {l.slotsReserved} slots
                          </td>
                          <td className="ops-mono">
                            <div>epoch {l.leaseEpoch}</div>
                            <div className="ops-muted">
                              fallback={String(l.fallbackUsed)}
                              {l.fallbackTargetRef !== null ? ` (${l.fallbackTargetRef})` : ''}
                            </div>
                          </td>
                          <td className="ops-mono ops-tabular">
                            <div>{formatMicroUsdString(l.amortizedCostMicroUsd)}</div>
                            <div className="ops-muted">
                              {l.releaseEvidenceRef ?? 'active/unreleased'}
                            </div>
                          </td>
                          <td>
                            <div className="ops-task-actions">
                              {l.state === 'ACTIVE' && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={busyAction || isGuardUncertain}
                                  onClick={() => handleRequestMarkLeaseUnknownConfirm(l)}
                                >
                                  Mark Unknown
                                </Button>
                              )}
                              {(l.state === 'ACTIVE' || l.state === 'UNKNOWN_DISCONNECTED') && (
                                <Button
                                  variant="success"
                                  size="sm"
                                  disabled={busyAction || isGuardUncertain}
                                  onClick={() => handleRequestReleaseLeaseConfirm(l)}
                                >
                                  Release
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Step Verify FAIL Confirmation Dialog strictly bound to step.resultId */}
      <ConfirmDialog
        open={rejectConfirm !== null}
        onClose={() => setRejectConfirm(null)}
        onConfirm={() => {
          if (
            rejectConfirm === null ||
            isRejectTargetRevalidating ||
            isGuardBlocked ||
            busyAction ||
            verifyingKey !== null
          ) {
            return;
          }
          const target = rejectConfirm;
          const taskMatch = overview?.tasks.find((t) => t.taskId === target.taskId);
          const overviewStep = taskMatch?.steps.find((s) => s.stepId === target.stepId);
          const loadedResultId =
            opsDeliverablesByTask[target.taskId]?.steps
              .find((s) => s.stepId === target.stepId)
              ?.resultId?.trim() ?? '';
          if (
            taskMatch === undefined ||
            overviewStep?.status !== 'VERIFYING' ||
            loadedResultId.length === 0 ||
            loadedResultId !== target.resultId
          ) {
            const staleMsg = `交付成果已刷新或步骤状态已变更（原凭据 ${target.resultId.slice(0, 8)} 已失效），请重新审阅最新成果与 resultId 后再确认 FAIL。`;
            setStepStaleAlertById((prev) => ({
              ...prev,
              [target.stepId]: staleMsg,
            }));
            setFeedback({
              tone: 'warning',
              text: `任务「${target.taskTitle}」步骤 ${target.stepKey}：${staleMsg}`,
            });
            setRejectConfirm(null);
            return;
          }
          setRejectConfirm(null);
          void handleVerifyStep(target.taskId, target.stepId, 'FAIL', target.resultId);
        }}
        title="确认标记步骤验收失败（Verify FAIL）？"
        description={
          rejectConfirm !== null
            ? `确认将任务「${rejectConfirm.taskTitle}」的步骤 ${rejectConfirm.stepKey}（stepId: ${rejectConfirm.stepId.slice(0, 8)} · resultId: ${rejectConfirm.resultId.slice(0, 8)}）标记为 FAIL 吗？提交后该步骤将进入失败状态并记录验收审计日志。`
            : ''
        }
        confirmLabel="确认 Verify FAIL"
        cancelLabel="再检查一下"
        tone="danger"
        busy={(verifyingKey !== null && verifyingKey.endsWith(':FAIL')) || isRejectTargetRevalidating}
      >
        {isRejectTargetRevalidating ? (
          <p className="ops-meta-mini" role="status">
            正在刷新最新结果，请稍候...
          </p>
        ) : null}
      </ConfirmDialog>

      {/* Compute Lease High-Risk Confirmation Dialog */}
      <ConfirmDialog
        open={leaseConfirm !== null}
        onClose={() => setLeaseConfirm(null)}
        onConfirm={() => {
          if (leaseConfirm === null || busyAction || isGuardUncertain) {
            return;
          }
          const target = leaseConfirm;
          setLeaseConfirm(null);
          if (target.kind === 'mark_unknown') {
            void executeMarkLeaseUnknown(target.leaseId, target.reason);
          } else {
            void executeReleaseLease(
              target.leaseId,
              target.releaseEvidenceRef,
              target.durationMsOverride,
            );
          }
        }}
        title={
          leaseConfirm?.kind === 'mark_unknown'
            ? '高危警告：确认将算力租约标记为 UNKNOWN_DISCONNECTED？'
            : '高危警告：确认终止释放该算力租约（Release）？'
        }
        description={
          leaseConfirm === null
            ? ''
            : leaseConfirm.kind === 'mark_unknown'
              ? `即将把算力租约「${leaseConfirm.leaseId.slice(0, 8)}」（池 ${leaseConfirm.poolLabel} · 当前状态 ${leaseConfirm.state} · epoch ${leaseConfirm.leaseEpoch}）标记为 UNKNOWN_DISCONNECTED，原因：${leaseConfirm.reason}。此操作将推进租约纪元（advance lease epoch）并立即围栏隔离（fence）活跃租约，阻断旧节点继续写入或执行。`
              : `即将对算力租约「${leaseConfirm.leaseId.slice(0, 8)}」（池 ${leaseConfirm.poolLabel} · 当前状态 ${leaseConfirm.state} · epoch ${leaseConfirm.leaseEpoch}）执行终态释放（Release），释放凭据：${leaseConfirm.releaseEvidenceRef}${
                  leaseConfirm.durationMsOverride !== undefined
                    ? ` · 时长覆盖 ${leaseConfirm.durationMsOverride} ms`
                    : ''
                }。此操作不可逆，将终态释放该租约、归还算力池容量（return pool capacity）并触发费用摊销结算（settle cost amortization）。`
        }
        confirmLabel={
          leaseConfirm?.kind === 'mark_unknown' ? '确认 Mark Unknown' : '确认释放租约'
        }
        cancelLabel="取消"
        tone="danger"
        busy={busyAction || isGuardUncertain}
      />

      {/* Disable Proactive Mission Confirmation Dialog */}
      <ConfirmDialog
        open={disableMissionConfirm !== null}
        onClose={() => setDisableMissionConfirm(null)}
        onConfirm={() => {
          if (disableMissionConfirm === null) {
            return;
          }
          const target = disableMissionConfirm;
          setDisableMissionConfirm(null);
          void runOpsMutation(
            async (reqToken) => {
              await toggleInitiativeHeadApi(reqToken, target.missionId, {
                expectedVersion: target.version,
                enabled: false,
              });
              return `Mission ${target.missionId.slice(0, 8)} disabled.`;
            },
            fetchProactiveScoped,
          );
        }}
        title="确认停用主动任务策略（Disable）？"
        description={
          disableMissionConfirm !== null
            ? `确认停用主动任务「${disableMissionConfirm.goalRef}」（missionId: ${disableMissionConfirm.missionId.slice(0, 8)} · v${disableMissionConfirm.version}）吗？停用后将不再自动触发后续 UTC 周期扫描派发。`
            : ''
        }
        confirmLabel="确认停用"
        cancelLabel="取消"
        tone="danger"
        busy={busyAction}
      />
    </div>
  );
}
