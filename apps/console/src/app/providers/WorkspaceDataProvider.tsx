import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  fetchOverview,
  fetchPendingApprovals,
  fetchTaskDeliverablesOps,
  fetchTaskDeliverablesUser,
  fetchTaskDetail,
  OpcApiError,
  type OverviewDto,
  type PendingApprovalDto,
  type SessionIdentityDto,
  type TaskDeliverablesOpsDto,
  type TaskDeliverablesUserDto,
  type TaskDetailDto,
  type TaskDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth, type AuthStatus } from './AuthProvider';

export type GuardState = 'loading' | 'active' | 'stopped' | 'error';

export interface GuardUpdateInput {
  readonly stopped: boolean;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
}

interface GuardEpochPair {
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
}

function isEpochOlder(incoming: GuardEpochPair, latest: GuardEpochPair): boolean {
  return (
    incoming.recoveryEpoch < latest.recoveryEpoch ||
    (incoming.recoveryEpoch === latest.recoveryEpoch && incoming.stopEpoch < latest.stopEpoch)
  );
}

export interface LoadTaskResourceOptions {
  readonly force?: boolean;
  readonly signal?: AbortSignal;
}

export interface HydrationProgress {
  readonly checked: number;
  readonly total: number;
  readonly running: boolean;
}

export interface TaskResourceError {
  readonly status: number | null;
  readonly code: string;
  readonly message: string;
  readonly forbiddenOrNotFound: boolean;
}

export interface FrozenFounderDeskChatBodyDto {
  readonly requestId: string;
  readonly messages: readonly {
    readonly role: 'user' | 'assistant';
    readonly content: string;
  }[];
  readonly preferredIntensity?: 'light' | 'standard' | 'deep' | undefined;
  readonly threadId?: string | undefined;
  readonly attachmentIds?: readonly string[] | undefined;
  readonly focusTaskId?: string | undefined;
  readonly focusStepId?: string | undefined;
  readonly answerClarificationId?: string | undefined;
}

export interface SessionPendingChatSend {
  readonly sessionGen: number;
  readonly companyId: string;
  readonly principalId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly optimisticTurnId: string;
  readonly body: Readonly<FrozenFounderDeskChatBodyDto>;
  readonly draftText: string;
  readonly message: string;
  readonly attachmentIds: readonly string[];
  readonly focusTaskId?: string | undefined;
  readonly clarificationId?: string | undefined;
  readonly intensity: 'light' | 'standard' | 'deep';
  readonly status: 'in_flight' | 'unresolved';
  readonly createdAtIso: string;
  readonly errorMessage: string;
  readonly serverProcessing: boolean;
}

export interface WorkspaceDataContextValue {
  readonly overview: OverviewDto | null;
  readonly approvals: readonly PendingApprovalDto[];
  readonly guardState: GuardState;
  readonly guardStale: boolean;
  readonly stopEpoch: number | null;
  readonly recoveryEpoch: number | null;
  readonly coreError: string | null;
  readonly coreForbidden: boolean;
  readonly lastRefreshedAt: string | null;
  readonly refreshing: boolean;
  readonly overviewRefreshSeq: number;

  readonly refreshCore: (expectedSessionGen?: number) => Promise<void>;
  readonly markGuardStale: (expectedSessionGen?: number) => void;
  readonly applyGuardUpdate: (update: GuardUpdateInput, expectedSessionGen?: number) => boolean;

  readonly userDeliverablesByTask: Readonly<Record<string, TaskDeliverablesUserDto>>;
  readonly opsDeliverablesByTask: Readonly<Record<string, TaskDeliverablesOpsDto>>;
  readonly taskDetailsByTask: Readonly<Record<string, TaskDetailDto>>;
  readonly taskErrorsByTask: Readonly<Record<string, TaskResourceError>>;
  readonly revalidatingDeliverablesByTask: Readonly<Record<string, boolean>>;

  readonly loadUserDeliverables: (
    taskId: string,
    opts?: LoadTaskResourceOptions,
  ) => Promise<TaskDeliverablesUserDto | null>;
  readonly loadOpsDeliverables: (
    taskId: string,
    opts?: LoadTaskResourceOptions,
  ) => Promise<TaskDeliverablesOpsDto | null>;
  readonly loadTaskDetailById: (
    taskId: string,
    opts?: LoadTaskResourceOptions,
  ) => Promise<TaskDetailDto | null>;
  readonly invalidateTaskCache: (taskId: string) => void;

  readonly hydrateTasksDeliverables: (
    taskIds: readonly string[],
    opts?: { readonly force?: boolean; readonly signal?: AbortSignal | undefined },
  ) => Promise<void>;
  readonly hydrateUserDeliverables: (
    taskIds: readonly string[],
    options?: { readonly force?: boolean; readonly signal?: AbortSignal | undefined },
  ) => Promise<void>;
  readonly hydrationProgress: HydrationProgress;
  readonly clarificationCountByTask: Readonly<Record<string, number>>;

  readonly pendingChatSendsByThread: Readonly<Record<string, readonly SessionPendingChatSend[]>>;
  readonly upsertPendingChatSend: (entry: SessionPendingChatSend) => void;
  readonly removePendingChatSend: (threadId: string, requestId: string) => void;
  readonly markInFlightChatSendsUnresolved: (sessionGen: number, errorMessage: string) => void;
}

type CacheAudience = 'user' | 'ops' | 'detail';

interface CachedResourceEntry<T> {
  readonly data: T;
  readonly fingerprint: string;
  readonly fetchedAtMs: number;
  readonly keyGen: number;
  readonly overviewRefreshSeq: number;
}

interface DiscoveryTaskEntry {
  readonly taskId: string;
  readonly reqSessionGen: number;
  readonly reqCacheEpoch: number;
  readonly reqKeyGen: number;
  force: boolean;
  state: 'queued' | 'running' | 'done';
  readonly callers: Set<AbortSignal | null>;
  readonly signalListeners: Map<AbortSignal, () => void>;
  readonly controller: AbortController;
  queuedRevalDone: (() => void) | null;
  readonly resolvePromise: () => void;
  readonly promise: Promise<void>;
}

function cleanupDiscoveryEntryListeners(entry: DiscoveryTaskEntry): void {
  for (const [signal, onAbort] of entry.signalListeners.entries()) {
    signal.removeEventListener('abort', onAbort);
  }
  entry.signalListeners.clear();
  entry.callers.clear();
}

const ACTIVE_POLL_INTERVAL_MS = 5_000;
const IDLE_POLL_INTERVAL_MS = 10_000;
const MAX_HYDRATION_CONCURRENCY = 4;

const EMPTY_HYDRATION_PROGRESS: HydrationProgress = {
  checked: 0,
  total: 0,
  running: false,
};
const EMPTY_APPROVALS: readonly PendingApprovalDto[] = [];
const EMPTY_USER_DELIVERABLES: Readonly<Record<string, TaskDeliverablesUserDto>> = {};
const EMPTY_OPS_DELIVERABLES: Readonly<Record<string, TaskDeliverablesOpsDto>> = {};
const EMPTY_TASK_DETAILS: Readonly<Record<string, TaskDetailDto>> = {};
const EMPTY_TASK_ERRORS: Readonly<Record<string, TaskResourceError>> = {};
const EMPTY_CLARIFICATION_COUNTS: Readonly<Record<string, number>> = {};
const EMPTY_REVALIDATING_DELIVERABLES: Readonly<Record<string, boolean>> = {};
const EMPTY_PENDING_CHAT_SENDS: Readonly<Record<string, readonly SessionPendingChatSend[]>> = {};

function buildCacheKey(
  sessionGen: number,
  companyId: string,
  principalId: string,
  audience: CacheAudience,
  taskId: string,
): string {
  return `${sessionGen}::${companyId}::${principalId}::${audience}::${taskId}`;
}

function computeTaskFingerprint(task: TaskDto | undefined): string {
  if (task === undefined) {
    return '';
  }
  const stepDigest = task.steps
    .map(
      (step) =>
        `${step.stepId}:${step.status}:${step.version}:${step.inActivePlan === false ? '0' : '1'}:${step.blockedReason ?? ''}`,
    )
    .join('|');
  return `${task.taskId}:${task.status}:${task.version}:${task.planVersion ?? 1}:${task.paused ? '1' : '0'}:${task.updatedAt}:${stepDigest}`;
}

function hasActiveRunningTasks(overview: OverviewDto | null): boolean {
  if (overview === null || overview.guard.stopped) {
    return false;
  }
  return overview.tasks.some((task) => {
    if (task.paused === true) {
      return false;
    }
    const status = task.status.toUpperCase();
    if (
      status === 'RUNNING' ||
      status === 'ACTIVE' ||
      status === 'LEASED' ||
      status === 'READY' ||
      status === 'READY_TO_RESUME' ||
      status === 'RETRY_READY' ||
      status === 'CANCELLING'
    ) {
      return true;
    }
    return task.steps.some((step) => {
      if (step.inActivePlan === false) {
        return false;
      }
      const stepStatus = step.status.toUpperCase();
      return (
        stepStatus === 'RUNNING' ||
        stepStatus === 'LEASED' ||
        stepStatus === 'READY_TO_RESUME' ||
        stepStatus === 'RETRY_READY'
      );
    });
  });
}

function isForbiddenApiError(err: unknown): boolean {
  return err instanceof OpcApiError && (err.status === 403 || err.code === 'FORBIDDEN');
}

function isOpaqueTaskNotFoundError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    !isForbiddenApiError(err) &&
    (err.status === 404 ||
      (err.code === 'NOT_FOUND_OR_FORBIDDEN' && err.status === 404) ||
      err.code === 'NOT_FOUND')
  );
}

function toTaskResourceError(err: unknown): TaskResourceError {
  if (err instanceof OpcApiError) {
    return {
      status: err.status,
      code: err.code,
      message: err.message,
      forbiddenOrNotFound: isForbiddenApiError(err) || isOpaqueTaskNotFoundError(err),
    };
  }
  return {
    status: null,
    code: 'NETWORK_ERROR',
    message: err instanceof Error ? err.message : '加载任务数据失败，请稍后重试。',
    forbiddenOrNotFound: false,
  };
}

function formatCoreErrorMessage(err: unknown): string {
  if (err instanceof OpcApiError) {
    if (isForbiddenApiError(err)) {
      return '当前账号缺少查看工作区概览的权限（view.query），已清除受保护视图缓存。';
    }
    return err.message.trim().length > 0
      ? err.message
      : `同步工作区状态失败（HTTP ${err.status}）。`;
  }
  return '无法同步工作区最新状态，请检查网络或服务连接后重试。';
}

function omitRecordKey<T>(
  record: Readonly<Record<string, T>>,
  keyToRemove: string,
): Readonly<Record<string, T>> {
  if (!(keyToRemove in record)) {
    return record;
  }
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key !== keyToRemove) {
      next[key] = value;
    }
  }
  return next;
}

function createLinkedAbortController(signals: readonly (AbortSignal | undefined)[]): {
  readonly controller: AbortController;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const cleanups: (() => void)[] = [];

  for (const signal of signals) {
    if (signal === undefined) {
      continue;
    }
    if (signal.aborted) {
      controller.abort(signal.reason);
      return { controller, cleanup: () => undefined };
    }
    const onAbort = () => {
      controller.abort(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => {
      signal.removeEventListener('abort', onAbort);
    });
  }

  return {
    controller,
    cleanup: () => {
      for (const dispose of cleanups) {
        dispose();
      }
    },
  };
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | null> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => {
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? null : value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          resolve(null);
        } else {
          reject(err);
        }
      },
    );
  });
}

function readIsDocumentVisible(): boolean {
  if (typeof document === 'undefined') {
    return true;
  }
  return document.visibilityState !== 'hidden';
}

const WorkspaceDataContext = createContext<WorkspaceDataContextValue | null>(null);

export interface WorkspaceDataProviderProps {
  readonly children: ReactNode;
}

export function WorkspaceDataProvider({ children }: WorkspaceDataProviderProps) {
  const { token, session, authStatus, sessionGen, getLiveSessionGen, handleUnauthorized } =
    useAuth();

  // Core state
  const [overview, setOverview] = useState<OverviewDto | null>(null);
  const [approvals, setApprovals] = useState<readonly PendingApprovalDto[]>([]);
  const [guardState, setGuardState] = useState<GuardState>('loading');
  const [guardStale, setGuardStale] = useState<boolean>(false);
  const [stopEpoch, setStopEpoch] = useState<number | null>(null);
  const [recoveryEpoch, setRecoveryEpoch] = useState<number | null>(null);
  const [coreError, setCoreError] = useState<string | null>(null);
  const [coreForbidden, setCoreForbidden] = useState<boolean>(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [overviewRefreshSeq, setOverviewRefreshSeq] = useState<number>(0);
  const [isDocumentVisible, setIsDocumentVisible] = useState<boolean>(readIsDocumentVisible);

  // Reactive revocation-safe caches
  const [userDeliverablesByTask, setUserDeliverablesByTask] = useState<
    Readonly<Record<string, TaskDeliverablesUserDto>>
  >({});
  const [opsDeliverablesByTask, setOpsDeliverablesByTask] = useState<
    Readonly<Record<string, TaskDeliverablesOpsDto>>
  >({});
  const [taskDetailsByTask, setTaskDetailsByTask] = useState<
    Readonly<Record<string, TaskDetailDto>>
  >({});
  const [taskErrorsByTask, setTaskErrorsByTask] = useState<
    Readonly<Record<string, TaskResourceError>>
  >({});
  const [revalidatingDeliverablesByTask, setRevalidatingDeliverablesByTask] = useState<
    Readonly<Record<string, boolean>>
  >(EMPTY_REVALIDATING_DELIVERABLES);
  const [pendingChatSendsByThread, setPendingChatSendsByThread] = useState<
    Readonly<Record<string, readonly SessionPendingChatSend[]>>
  >(EMPTY_PENDING_CHAT_SENDS);
  const [hydrationProgress, setHydrationProgress] = useState<HydrationProgress>(
    EMPTY_HYDRATION_PROGRESS,
  );

  // Latest auth/overview mirrors in refs so callbacks remain referentially stable
  const authRef = useRef<{
    token: string;
    session: SessionIdentityDto | null;
    authStatus: AuthStatus;
    sessionGen: number;
  }>({ token, session, authStatus, sessionGen });
  authRef.current = { token, session, authStatus, sessionGen };

  const overviewRef = useRef<OverviewDto | null>(overview);
  overviewRef.current = overview;

  const overviewRefreshSeqRef = useRef<number>(overviewRefreshSeq);
  overviewRefreshSeqRef.current = overviewRefreshSeq;

  const guardStaleRef = useRef<boolean>(guardStale);
  guardStaleRef.current = guardStale;

  const pendingChatSendsByThreadRef = useRef<
    Readonly<Record<string, readonly SessionPendingChatSend[]>>
  >(EMPTY_PENDING_CHAT_SENDS);

  // Monotonic guards & AbortControllers
  const coreReqSeqRef = useRef<number>(0);
  const coreAbortRef = useRef<AbortController | null>(null);
  const latestGuardEpochRef = useRef<GuardEpochPair | null>(null);
  const latestGuardStoppedRef = useRef<boolean | null>(null);
  const cacheEpochRef = useRef<number>(0);
  const resourceAbortRef = useRef<AbortController>(new AbortController());

  // Scoped cache storage keyed by `${sessionGen}::${companyId}::${principalId}::${audience}::${taskId}`
  const userCacheRef = useRef<Map<string, CachedResourceEntry<TaskDeliverablesUserDto>>>(
    new Map(),
  );
  const opsCacheRef = useRef<Map<string, CachedResourceEntry<TaskDeliverablesOpsDto>>>(
    new Map(),
  );
  const detailCacheRef = useRef<Map<string, CachedResourceEntry<TaskDetailDto>>>(new Map());
  const keyGenMapRef = useRef<Map<string, number>>(new Map());

  // Coalescing maps for concurrent identical non-forced requests (no external signal)
  const inFlightUserRef = useRef<Map<string, Promise<TaskDeliverablesUserDto | null>>>(
    new Map(),
  );
  const inFlightOpsRef = useRef<Map<string, Promise<TaskDeliverablesOpsDto | null>>>(
    new Map(),
  );
  const inFlightDetailRef = useRef<Map<string, Promise<TaskDetailDto | null>>>(new Map());

  // Bounded cross-task hydration semaphore & batch state (max 4 concurrent requests)
  const activeHydrationSlotsRef = useRef<number>(0);
  const discoveryEntriesRef = useRef<Map<string, DiscoveryTaskEntry>>(new Map());
  const discoveryWaitQueueRef = useRef<DiscoveryTaskEntry[]>([]);
  const deliverableRevalCountRef = useRef<Map<string, number>>(new Map());
  const hydrationCountsRef = useRef<{ checked: number; total: number; pending: number }>({
    checked: 0,
    total: 0,
    pending: 0,
  });

  const beginTaskDeliverableReval = useCallback(
    (taskId: string, reqSessionGen: number): (() => void) => {
      const reqCacheEpoch = cacheEpochRef.current;
      const nextCount = (deliverableRevalCountRef.current.get(taskId) ?? 0) + 1;
      deliverableRevalCountRef.current.set(taskId, nextCount);
      setRevalidatingDeliverablesByTask((prev) =>
        prev[taskId] === true ? prev : { ...prev, [taskId]: true },
      );

      let finished = false;
      return () => {
        if (finished) {
          return;
        }
        finished = true;
        if (
          getLiveSessionGen() !== reqSessionGen ||
          authRef.current.sessionGen !== reqSessionGen ||
          cacheEpochRef.current !== reqCacheEpoch
        ) {
          return;
        }
        const currentCount = deliverableRevalCountRef.current.get(taskId) ?? 0;
        if (currentCount <= 1) {
          deliverableRevalCountRef.current.delete(taskId);
          setRevalidatingDeliverablesByTask((prev) => omitRecordKey(prev, taskId));
        } else {
          deliverableRevalCountRef.current.set(taskId, currentCount - 1);
        }
      };
    },
    [getLiveSessionGen],
  );

  const upsertPendingChatSend = useCallback((entry: SessionPendingChatSend): void => {
    const {
      token: reqToken,
      session: reqSession,
      authStatus: reqStatus,
      sessionGen: reqSessionGen,
    } = authRef.current;
    if (
      reqStatus !== 'authenticated' ||
      reqSession === null ||
      reqToken.length === 0 ||
      entry.sessionGen !== reqSessionGen
    ) {
      return;
    }

    const prev = pendingChatSendsByThreadRef.current;
    const existingList = (prev[entry.threadId] ?? []).filter(
      (item) => item.sessionGen === reqSessionGen,
    );
    const matchIndex = existingList.findIndex((item) => item.requestId === entry.requestId);
    const nextList =
      matchIndex >= 0
        ? existingList.map((item, idx) => (idx === matchIndex ? entry : item))
        : [...existingList, entry];

    const next: Record<string, readonly SessionPendingChatSend[]> = {
      ...prev,
      [entry.threadId]: nextList,
    };
    pendingChatSendsByThreadRef.current = next;
    setPendingChatSendsByThread(next);
  }, []);

  const removePendingChatSend = useCallback((threadId: string, requestId: string): void => {
    const prev = pendingChatSendsByThreadRef.current;
    const existingList = prev[threadId];
    if (existingList === undefined) {
      return;
    }
    const nextList = existingList.filter((item) => item.requestId !== requestId);
    if (nextList.length === existingList.length) {
      return;
    }
    const next: Record<string, readonly SessionPendingChatSend[]> = {};
    for (const [key, list] of Object.entries(prev)) {
      if (key === threadId) {
        if (nextList.length > 0) {
          next[key] = nextList;
        }
      } else {
        next[key] = list;
      }
    }
    pendingChatSendsByThreadRef.current = next;
    setPendingChatSendsByThread(next);
  }, []);

  const markInFlightChatSendsUnresolved = useCallback(
    (reqSessionGen: number, errorMessage: string): void => {
      if (authRef.current.sessionGen !== reqSessionGen) {
        return;
      }
      const prev = pendingChatSendsByThreadRef.current;
      let changed = false;
      const next: Record<string, readonly SessionPendingChatSend[]> = {};

      for (const [threadId, list] of Object.entries(prev)) {
        const nextList = list.map((item) => {
          if (item.status !== 'in_flight') {
            return item;
          }
          changed = true;
          return {
            ...item,
            status: 'unresolved' as const,
            errorMessage: item.errorMessage.length > 0 ? item.errorMessage : errorMessage,
            serverProcessing: false,
          };
        });
        next[threadId] = nextList;
      }

      if (!changed) {
        return;
      }
      pendingChatSendsByThreadRef.current = next;
      setPendingChatSendsByThread(next);
    },
    [],
  );

  const abortAllDiscoveryEntries = useCallback((reason: string) => {
    const entries = Array.from(discoveryEntriesRef.current.values());
    const queuedEntries = discoveryWaitQueueRef.current;
    discoveryEntriesRef.current.clear();
    discoveryWaitQueueRef.current = [];

    const seen = new Set<DiscoveryTaskEntry>();
    for (const entry of [...entries, ...queuedEntries]) {
      if (seen.has(entry)) {
        continue;
      }
      seen.add(entry);
      cleanupDiscoveryEntryListeners(entry);
      if (entry.state !== 'done') {
        entry.state = 'done';
        entry.controller.abort(new DOMException(reason, 'AbortError'));
      }
      entry.queuedRevalDone = null;
      entry.resolvePromise();
    }
  }, []);

  const wipeResourceCaches = useCallback(
    (reason: string) => {
      cacheEpochRef.current += 1;
      resourceAbortRef.current.abort();
      resourceAbortRef.current = new AbortController();
      abortAllDiscoveryEntries(reason);

      userCacheRef.current.clear();
      opsCacheRef.current.clear();
      detailCacheRef.current.clear();
      keyGenMapRef.current.clear();
      inFlightUserRef.current.clear();
      inFlightOpsRef.current.clear();
      inFlightDetailRef.current.clear();

      deliverableRevalCountRef.current.clear();
      hydrationCountsRef.current = { checked: 0, total: 0, pending: 0 };

      setUserDeliverablesByTask({});
      setOpsDeliverablesByTask({});
      setTaskDetailsByTask({});
      setTaskErrorsByTask({});
      setRevalidatingDeliverablesByTask(EMPTY_REVALIDATING_DELIVERABLES);
      setHydrationProgress(EMPTY_HYDRATION_PROGRESS);
    },
    [abortAllDiscoveryEntries],
  );

  const wipeAllSessionState = useCallback(() => {
    coreReqSeqRef.current += 1;
    if (coreAbortRef.current !== null) {
      coreAbortRef.current.abort();
      coreAbortRef.current = null;
    }

    latestGuardEpochRef.current = null;
    latestGuardStoppedRef.current = null;

    wipeResourceCaches('Session invalidated');

    overviewRef.current = null;
    overviewRefreshSeqRef.current = 0;
    guardStaleRef.current = false;

    const {
      authStatus: curStatus,
      session: curSession,
      token: curToken,
      sessionGen: curGen,
    } = authRef.current;
    if (curStatus !== 'authenticated' || curSession === null || curToken.length === 0) {
      pendingChatSendsByThreadRef.current = EMPTY_PENDING_CHAT_SENDS;
      setPendingChatSendsByThread(EMPTY_PENDING_CHAT_SENDS);
    } else {
      const nextPending: Record<string, readonly SessionPendingChatSend[]> = {};
      for (const [threadId, list] of Object.entries(pendingChatSendsByThreadRef.current)) {
        const filtered = list.filter((item) => item.sessionGen === curGen);
        if (filtered.length > 0) {
          nextPending[threadId] = filtered;
        }
      }
      pendingChatSendsByThreadRef.current = nextPending;
      setPendingChatSendsByThread(nextPending);
    }

    setOverview(null);
    setApprovals([]);
    setGuardState('loading');
    setGuardStale(false);
    setStopEpoch(null);
    setRecoveryEpoch(null);
    setCoreError(null);
    setCoreForbidden(false);
    setLastRefreshedAt(null);
    setRefreshing(false);
    setOverviewRefreshSeq(0);
  }, [wipeResourceCaches]);

  const sweepSharedViewQueryDenial = useCallback(
    (err: unknown): void => {
      // Cancel any in-flight core poll so stale overview/approvals responses cannot re-commit later.
      coreReqSeqRef.current += 1;
      if (coreAbortRef.current !== null) {
        coreAbortRef.current.abort();
        coreAbortRef.current = null;
      }

      wipeResourceCaches('view.query 403 denial sweep');

      overviewRef.current = null;
      guardStaleRef.current = false;

      // Preserve the active Bearer session while wiping all protected view projections.
      setOverview(null);
      setApprovals([]);
      setGuardState('error');
      setGuardStale(false);
      setStopEpoch(null);
      setRecoveryEpoch(null);
      setCoreForbidden(true);
      setCoreError(formatCoreErrorMessage(err));
      setRefreshing(false);
    },
    [wipeResourceCaches],
  );

  // Atomically wipe entire cache & core state whenever sessionGen changes or session disconnects.
  const lastWipedGenRef = useRef<number>(sessionGen);
  useEffect(() => {
    if (lastWipedGenRef.current !== sessionGen) {
      lastWipedGenRef.current = sessionGen;
      wipeAllSessionState();
    } else if (authStatus !== 'authenticated' || session === null || token.length === 0) {
      wipeAllSessionState();
    }
  }, [sessionGen, authStatus, session, token, wipeAllSessionState]);

  // Abort all controllers on provider unmount.
  useEffect(() => {
    return () => {
      if (coreAbortRef.current !== null) {
        coreAbortRef.current.abort();
        coreAbortRef.current = null;
      }
      resourceAbortRef.current.abort();
      abortAllDiscoveryEntries('WorkspaceDataProvider unmounted');
    };
  }, [abortAllDiscoveryEntries]);

  const getCurrentTaskFingerprint = useCallback((taskId: string): string => {
    const currentOverview = overviewRef.current;
    if (currentOverview === null) {
      return '';
    }
    const found = currentOverview.tasks.find((task) => task.taskId === taskId);
    return computeTaskFingerprint(found);
  }, []);

  const deleteInFlightByPrefix = useCallback(
    <T,>(map: Map<string, Promise<T>>, prefix: string) => {
      for (const key of Array.from(map.keys())) {
        if (key.startsWith(prefix)) {
          map.delete(key);
        }
      }
    },
    [],
  );

  const evictTaskAcrossAllAudiences = useCallback(
    (
      taskId: string,
      targetSessionGen: number,
      companyId: string,
      principalId: string,
      errorToRecord?: TaskResourceError,
    ) => {
      const userKey = buildCacheKey(targetSessionGen, companyId, principalId, 'user', taskId);
      const opsKey = buildCacheKey(targetSessionGen, companyId, principalId, 'ops', taskId);
      const detailKey = buildCacheKey(targetSessionGen, companyId, principalId, 'detail', taskId);

      userCacheRef.current.delete(userKey);
      opsCacheRef.current.delete(opsKey);
      detailCacheRef.current.delete(detailKey);

      keyGenMapRef.current.set(userKey, (keyGenMapRef.current.get(userKey) ?? 0) + 1);
      keyGenMapRef.current.set(opsKey, (keyGenMapRef.current.get(opsKey) ?? 0) + 1);
      keyGenMapRef.current.set(detailKey, (keyGenMapRef.current.get(detailKey) ?? 0) + 1);

      deleteInFlightByPrefix(inFlightUserRef.current, `${userKey}::`);
      deleteInFlightByPrefix(inFlightOpsRef.current, `${opsKey}::`);
      deleteInFlightByPrefix(inFlightDetailRef.current, `${detailKey}::`);

      setUserDeliverablesByTask((prev) => omitRecordKey(prev, taskId));
      setOpsDeliverablesByTask((prev) => omitRecordKey(prev, taskId));
      setTaskDetailsByTask((prev) => omitRecordKey(prev, taskId));

      if (errorToRecord !== undefined) {
        setTaskErrorsByTask((prev) => ({ ...prev, [taskId]: errorToRecord }));
      } else {
        setTaskErrorsByTask((prev) => omitRecordKey(prev, taskId));
      }
    },
    [deleteInFlightByPrefix],
  );

  const invalidateTaskCache = useCallback(
    (taskId: string) => {
      const { session: currentSession, sessionGen: currentGen } = authRef.current;
      if (currentSession === null || taskId.trim().length === 0) {
        return;
      }
      evictTaskAcrossAllAudiences(
        taskId,
        currentGen,
        currentSession.companyId,
        currentSession.principalId,
      );
    },
    [evictTaskAcrossAllAudiences],
  );

  const refreshCore = useCallback(
    async (expectedSessionGen?: number): Promise<void> => {
      const liveSessionGen = getLiveSessionGen();
      if (expectedSessionGen !== undefined && expectedSessionGen !== liveSessionGen) {
        return;
      }

      const {
        token: reqToken,
        session: reqSession,
        authStatus: reqStatus,
        sessionGen: reqSessionGen,
      } = authRef.current;

      if (
        reqStatus !== 'authenticated' ||
        reqSession === null ||
        reqToken.length === 0 ||
        reqSessionGen !== liveSessionGen
      ) {
        return;
      }

      if (coreAbortRef.current !== null) {
        coreAbortRef.current.abort();
      }
      const controller = new AbortController();
      coreAbortRef.current = controller;

      const reqSeq = coreReqSeqRef.current + 1;
      coreReqSeqRef.current = reqSeq;

      setRefreshing(true);

      let unauthorizedHandled = false;
      const interceptImmediate401 = <T,>(promise: Promise<T>): Promise<T> =>
        promise.catch((err: unknown) => {
          if (
            !unauthorizedHandled &&
            !controller.signal.aborted &&
            isUnauthorizedApiError(err) &&
            getLiveSessionGen() === reqSessionGen &&
            coreReqSeqRef.current === reqSeq
          ) {
            unauthorizedHandled = true;
            controller.abort();
            handleUnauthorized(undefined, reqSessionGen);
          }
          throw err;
        });

      try {
        const [overviewResult, approvalsResult] = await Promise.allSettled([
          interceptImmediate401(fetchOverview(reqToken, controller.signal)),
          interceptImmediate401(fetchPendingApprovals(reqToken, controller.signal)),
        ]);

        if (unauthorizedHandled) {
          if (coreAbortRef.current === controller) {
            coreAbortRef.current = null;
          }
          return;
        }

        if (
          controller.signal.aborted ||
          getLiveSessionGen() !== reqSessionGen ||
          authRef.current.sessionGen !== reqSessionGen ||
          coreReqSeqRef.current !== reqSeq
        ) {
          return;
        }

        if (coreAbortRef.current === controller) {
          coreAbortRef.current = null;
        }

        // Check Bearer 401 on either core request first
        if (
          (overviewResult.status === 'rejected' && isUnauthorizedApiError(overviewResult.reason)) ||
          (approvalsResult.status === 'rejected' && isUnauthorizedApiError(approvalsResult.reason))
        ) {
          handleUnauthorized(undefined, reqSessionGen);
          return;
        }

        // Check shared view.query 403 denial on either core request BEFORE committing overview
        const forbiddenErr =
          overviewResult.status === 'rejected' && isForbiddenApiError(overviewResult.reason)
            ? overviewResult.reason
            : approvalsResult.status === 'rejected' && isForbiddenApiError(approvalsResult.reason)
              ? approvalsResult.reason
              : null;
        if (forbiddenErr !== null) {
          sweepSharedViewQueryDenial(forbiddenErr);
          return;
        }

        if (overviewResult.status === 'rejected') {
          const err = overviewResult.reason;
          // Transient error: enter guardState='error' to disable mutating controls while preserving
          // last authorized read-only overview if already loaded. Do NOT clear guardStale here:
          // guardStale clears ONLY when a fresh fetchOverview succeeds and commits.
          setGuardState('error');
          setCoreForbidden(false);
          setCoreError(formatCoreErrorMessage(err));
          return;
        }

        // Overview succeeded
        const nextOverview = overviewResult.value;
        const incomingEpoch: GuardEpochPair = {
          stopEpoch: nextOverview.guard.stopEpoch,
          recoveryEpoch: nextOverview.guard.recoveryEpoch,
        };
        const isStaleGuardEpoch =
          latestGuardEpochRef.current !== null &&
          isEpochOlder(incomingEpoch, latestGuardEpochRef.current);

        const nextRefreshSeq = overviewRefreshSeqRef.current + 1;
        const committedOverview: OverviewDto =
          isStaleGuardEpoch && latestGuardEpochRef.current !== null
            ? {
                ...nextOverview,
                guard: {
                  ...nextOverview.guard,
                  stopped: latestGuardStoppedRef.current ?? nextOverview.guard.stopped,
                  stopEpoch: latestGuardEpochRef.current.stopEpoch,
                  recoveryEpoch: latestGuardEpochRef.current.recoveryEpoch,
                },
              }
            : nextOverview;

        if (!isStaleGuardEpoch) {
          latestGuardEpochRef.current = incomingEpoch;
          latestGuardStoppedRef.current = nextOverview.guard.stopped;
          guardStaleRef.current = false;
          setGuardState(nextOverview.guard.stopped ? 'stopped' : 'active');
          setGuardStale(false);
          setStopEpoch(nextOverview.guard.stopEpoch);
          setRecoveryEpoch(nextOverview.guard.recoveryEpoch);
        }

        overviewRef.current = committedOverview;
        overviewRefreshSeqRef.current = nextRefreshSeq;

        setOverview(committedOverview);
        setCoreForbidden(false);
        setOverviewRefreshSeq(nextRefreshSeq);
        setLastRefreshedAt(new Date().toISOString());

        if (approvalsResult.status === 'fulfilled') {
          setApprovals(approvalsResult.value);
          setCoreError(null);
        } else {
          setCoreError(formatCoreErrorMessage(approvalsResult.reason));
        }
      } finally {
        if (
          getLiveSessionGen() === reqSessionGen &&
          authRef.current.sessionGen === reqSessionGen &&
          coreReqSeqRef.current === reqSeq
        ) {
          setRefreshing(false);
        }
      }
    },
    [getLiveSessionGen, handleUnauthorized, sweepSharedViewQueryDenial],
  );

  const markGuardStale = useCallback(
    (expectedSessionGen?: number): void => {
      const liveSessionGen = getLiveSessionGen();
      if (expectedSessionGen !== undefined && expectedSessionGen !== liveSessionGen) {
        return;
      }
      const {
        token: reqToken,
        session: reqSession,
        authStatus: reqStatus,
        sessionGen: reqSessionGen,
      } = authRef.current;
      if (
        reqStatus !== 'authenticated' ||
        reqSession === null ||
        reqToken.length === 0 ||
        reqSessionGen !== liveSessionGen
      ) {
        return;
      }
      guardStaleRef.current = true;
      setGuardStale(true);
      void refreshCore(reqSessionGen);
    },
    [getLiveSessionGen, refreshCore],
  );

  const applyGuardUpdate = useCallback(
    (update: GuardUpdateInput, expectedSessionGen?: number): boolean => {
      const liveSessionGen = getLiveSessionGen();
      if (expectedSessionGen !== undefined && expectedSessionGen !== liveSessionGen) {
        return false;
      }
      const {
        token: reqToken,
        session: reqSession,
        authStatus: reqStatus,
        sessionGen: reqSessionGen,
      } = authRef.current;
      if (
        reqStatus !== 'authenticated' ||
        reqSession === null ||
        reqToken.length === 0 ||
        reqSessionGen !== liveSessionGen
      ) {
        return false;
      }

      const hasFiniteEpochs =
        typeof update.stopEpoch === 'number' &&
        Number.isFinite(update.stopEpoch) &&
        typeof update.recoveryEpoch === 'number' &&
        Number.isFinite(update.recoveryEpoch);

      if (
        latestGuardEpochRef.current !== null &&
        hasFiniteEpochs &&
        isEpochOlder(
          { stopEpoch: update.stopEpoch, recoveryEpoch: update.recoveryEpoch },
          latestGuardEpochRef.current,
        )
      ) {
        void refreshCore(reqSessionGen);
        return false;
      }

      if (hasFiniteEpochs) {
        latestGuardEpochRef.current = {
          stopEpoch: update.stopEpoch,
          recoveryEpoch: update.recoveryEpoch,
        };
        latestGuardStoppedRef.current = update.stopped;
      }

      // Cancel any pre-mutation core poll so a stale response can never revert the reconciled guard state.
      coreReqSeqRef.current += 1;
      if (coreAbortRef.current !== null) {
        coreAbortRef.current.abort();
        coreAbortRef.current = null;
      }

      guardStaleRef.current = false;
      setGuardState(update.stopped ? 'stopped' : 'active');
      setGuardStale(false);
      setStopEpoch(update.stopEpoch);
      setRecoveryEpoch(update.recoveryEpoch);
      setRefreshing(false);

      setOverview((prev) => {
        if (prev === null) {
          return prev;
        }
        const patched: OverviewDto = {
          ...prev,
          guard: {
            ...prev.guard,
            stopped: update.stopped,
            stopEpoch: update.stopEpoch,
            recoveryEpoch: update.recoveryEpoch,
          },
        };
        overviewRef.current = patched;
        return patched;
      });

      return true;
    },
    [getLiveSessionGen, refreshCore],
  );

  // Initial fetch once authenticated (exactly 2 requests: overview + approvals/pending).
  useEffect(() => {
    if (authStatus !== 'authenticated' || session === null || token.length === 0) {
      return;
    }
    void refreshCore(sessionGen);
    return () => {
      if (coreAbortRef.current !== null) {
        coreAbortRef.current.abort();
        coreAbortRef.current = null;
      }
    };
  }, [authStatus, session, token, sessionGen, refreshCore]);

  // Visibility awareness: pause when hidden; on return to visible mark guardStale=true & immediately refreshCore().
  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    const handleVisibilityChange = () => {
      const visible = document.visibilityState !== 'hidden';
      setIsDocumentVisible(visible);
      if (visible) {
        markGuardStale(authRef.current.sessionGen);
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [markGuardStale]);

  // Steady-state polling: ONLY overview + approvals/pending (5s active / 10s idle), paused when hidden.
  const pollIntervalMs = hasActiveRunningTasks(overview)
    ? ACTIVE_POLL_INTERVAL_MS
    : IDLE_POLL_INTERVAL_MS;

  useEffect(() => {
    if (
      authStatus !== 'authenticated' ||
      session === null ||
      token.length === 0 ||
      !isDocumentVisible ||
      refreshing
    ) {
      return;
    }
    const timerId = window.setTimeout(() => {
      void refreshCore(sessionGen);
    }, pollIntervalMs);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [
    authStatus,
    session,
    token,
    sessionGen,
    isDocumentVisible,
    refreshing,
    pollIntervalMs,
    refreshCore,
  ]);

  const loadScopedTaskResource = useCallback(
    async <T,>(
      audience: CacheAudience,
      taskId: string,
      fetcher: (tok: string, id: string, sig?: AbortSignal) => Promise<T>,
      cacheMap: Map<string, CachedResourceEntry<T>>,
      inFlightMap: Map<string, Promise<T | null>>,
      commitState: (id: string, value: T) => void,
      opts?: LoadTaskResourceOptions,
    ): Promise<T | null> => {
      const trimmedId = taskId.trim();
      const liveSessionGen = getLiveSessionGen();
      const {
        token: reqToken,
        session: reqSession,
        authStatus: reqStatus,
        sessionGen: reqSessionGen,
      } = authRef.current;

      if (
        trimmedId.length === 0 ||
        opts?.signal?.aborted === true ||
        reqStatus !== 'authenticated' ||
        reqSession === null ||
        reqToken.length === 0 ||
        reqSessionGen !== liveSessionGen
      ) {
        return null;
      }

      const companyId = reqSession.companyId;
      const principalId = reqSession.principalId;
      const cacheKey = buildCacheKey(reqSessionGen, companyId, principalId, audience, trimmedId);
      const currentFingerprint = getCurrentTaskFingerprint(trimmedId);
      const currentOverviewSeq = overviewRefreshSeqRef.current;

      if (opts?.force === true) {
        // Fence any earlier in-flight request for this cacheKey so stale responses cannot overwrite forced refreshes.
        keyGenMapRef.current.set(cacheKey, (keyGenMapRef.current.get(cacheKey) ?? 0) + 1);
        deleteInFlightByPrefix(inFlightMap, `${cacheKey}::`);
      } else {
        const cached = cacheMap.get(cacheKey);
        if (cached !== undefined) {
          const isFresh =
            currentFingerprint.length > 0
              ? cached.fingerprint === currentFingerprint
              : cached.overviewRefreshSeq === currentOverviewSeq;
          if (isFresh) {
            return cached.data;
          }
        }
      }

      const reqCacheEpoch = cacheEpochRef.current;
      const reqKeyGen = keyGenMapRef.current.get(cacheKey) ?? 0;
      const flightKey = `${cacheKey}::${reqCacheEpoch}::${reqKeyGen}`;

      if (opts?.force !== true) {
        const existingFlight = inFlightMap.get(flightKey);
        if (existingFlight !== undefined) {
          return await awaitWithSignal(existingFlight, opts?.signal);
        }
      }

      const hasExternalSignal = opts?.signal !== undefined;
      const { controller, cleanup } = hasExternalSignal
        ? createLinkedAbortController([resourceAbortRef.current.signal, opts.signal])
        : {
            controller: null,
            cleanup: () => undefined,
          };
      const effectiveSignal = controller !== null ? controller.signal : resourceAbortRef.current.signal;

      const execute = (async (): Promise<T | null> => {
        const endDeliverableReval =
          audience === 'user' || audience === 'ops'
            ? beginTaskDeliverableReval(trimmedId, reqSessionGen)
            : null;
        try {
          const data = await fetcher(reqToken, trimmedId, effectiveSignal);

          // Strict dual-generation commit check (sessionGen + cacheEpoch + per-key keyGen)
          if (
            effectiveSignal.aborted ||
            getLiveSessionGen() !== reqSessionGen ||
            authRef.current.sessionGen !== reqSessionGen ||
            cacheEpochRef.current !== reqCacheEpoch ||
            (keyGenMapRef.current.get(cacheKey) ?? 0) !== reqKeyGen
          ) {
            return null;
          }

          cacheMap.set(cacheKey, {
            data,
            fingerprint: currentFingerprint,
            fetchedAtMs: Date.now(),
            keyGen: reqKeyGen,
            overviewRefreshSeq: currentOverviewSeq,
          });
          commitState(trimmedId, data);
          setTaskErrorsByTask((prev) => omitRecordKey(prev, trimmedId));
          return data;
        } catch (err: unknown) {
          if (
            effectiveSignal.aborted ||
            getLiveSessionGen() !== reqSessionGen ||
            authRef.current.sessionGen !== reqSessionGen ||
            cacheEpochRef.current !== reqCacheEpoch
          ) {
            return null;
          }

          if (isUnauthorizedApiError(err)) {
            handleUnauthorized(undefined, reqSessionGen);
            return null;
          }

          if (isForbiddenApiError(err)) {
            // Shared view.query 403 denial sweeps ALL overview, approvals, deliverables & task detail caches
            // while preserving the active Bearer session.
            sweepSharedViewQueryDenial(err);
            throw err;
          }

          if ((keyGenMapRef.current.get(cacheKey) ?? 0) !== reqKeyGen) {
            return null;
          }

          if (isOpaqueTaskNotFoundError(err)) {
            // Opaque task 404 immediately evicts ONLY this task across user, ops & detail
            // and bumps keyGen for all three so stale in-flight fetches can never repopulate.
            evictTaskAcrossAllAudiences(
              trimmedId,
              reqSessionGen,
              companyId,
              principalId,
              toTaskResourceError(err),
            );
            throw err;
          }

          setTaskErrorsByTask((prev) => ({ ...prev, [trimmedId]: toTaskResourceError(err) }));
          throw err;
        } finally {
          endDeliverableReval?.();
          cleanup();
        }
      })();

      if (!hasExternalSignal && opts?.force !== true) {
        inFlightMap.set(flightKey, execute);
        const cleanupInFlight = (): void => {
          if (inFlightMap.get(flightKey) === execute) {
            inFlightMap.delete(flightKey);
          }
        };
        void execute.then(cleanupInFlight, cleanupInFlight);
      }

      return await execute;
    },
    [
      beginTaskDeliverableReval,
      deleteInFlightByPrefix,
      evictTaskAcrossAllAudiences,
      getCurrentTaskFingerprint,
      getLiveSessionGen,
      handleUnauthorized,
      sweepSharedViewQueryDenial,
    ],
  );

  const loadUserDeliverables = useCallback(
    async (
      taskId: string,
      opts?: LoadTaskResourceOptions,
    ): Promise<TaskDeliverablesUserDto | null> => {
      return await loadScopedTaskResource(
        'user',
        taskId,
        fetchTaskDeliverablesUser,
        userCacheRef.current,
        inFlightUserRef.current,
        (id, value) => {
          setUserDeliverablesByTask((prev) => ({ ...prev, [id]: value }));
        },
        opts,
      );
    },
    [loadScopedTaskResource],
  );

  const loadOpsDeliverables = useCallback(
    async (
      taskId: string,
      opts?: LoadTaskResourceOptions,
    ): Promise<TaskDeliverablesOpsDto | null> => {
      return await loadScopedTaskResource(
        'ops',
        taskId,
        fetchTaskDeliverablesOps,
        opsCacheRef.current,
        inFlightOpsRef.current,
        (id, value) => {
          setOpsDeliverablesByTask((prev) => ({ ...prev, [id]: value }));
        },
        opts,
      );
    },
    [loadScopedTaskResource],
  );

  const loadTaskDetailById = useCallback(
    async (taskId: string, opts?: LoadTaskResourceOptions): Promise<TaskDetailDto | null> => {
      return await loadScopedTaskResource(
        'detail',
        taskId,
        fetchTaskDetail,
        detailCacheRef.current,
        inFlightDetailRef.current,
        (id, value) => {
          setTaskDetailsByTask((prev) => ({ ...prev, [id]: value }));
        },
        opts,
      );
    },
    [loadScopedTaskResource],
  );

  const cancelQueuedDiscoveryEntry = useCallback(
    (entry: DiscoveryTaskEntry): void => {
      if (entry.state !== 'queued') {
        return;
      }
      entry.state = 'done';
      if (discoveryEntriesRef.current.get(entry.taskId) === entry) {
        discoveryEntriesRef.current.delete(entry.taskId);
      }
      const idx = discoveryWaitQueueRef.current.indexOf(entry);
      if (idx >= 0) {
        discoveryWaitQueueRef.current.splice(idx, 1);
      }
      cleanupDiscoveryEntryListeners(entry);
      entry.queuedRevalDone?.();
      entry.queuedRevalDone = null;

      if (
        getLiveSessionGen() === entry.reqSessionGen &&
        authRef.current.sessionGen === entry.reqSessionGen &&
        cacheEpochRef.current === entry.reqCacheEpoch
      ) {
        const nextTotal = Math.max(
          hydrationCountsRef.current.checked,
          hydrationCountsRef.current.total - 1,
        );
        const nextPending = Math.max(0, hydrationCountsRef.current.pending - 1);
        hydrationCountsRef.current = {
          checked: hydrationCountsRef.current.checked,
          total: nextTotal,
          pending: nextPending,
        };
        setHydrationProgress({
          checked: hydrationCountsRef.current.checked,
          total: nextTotal,
          running: nextPending > 0,
        });
      }

      entry.resolvePromise();
    },
    [getLiveSessionGen],
  );

  const pumpDiscoveryQueue = useCallback(() => {
    const startEntry = (entry: DiscoveryTaskEntry): void => {
      activeHydrationSlotsRef.current += 1;
      entry.state = 'running';

      const activeResourceSignal = resourceAbortRef.current.signal;
      const onResourceAbort = (): void => {
        entry.controller.abort(activeResourceSignal.reason);
      };
      if (activeResourceSignal.aborted) {
        entry.controller.abort(activeResourceSignal.reason);
      } else {
        activeResourceSignal.addEventListener('abort', onResourceAbort, { once: true });
      }

      void (async (): Promise<void> => {
        try {
          if (
            entry.controller.signal.aborted ||
            activeResourceSignal.aborted ||
            getLiveSessionGen() !== entry.reqSessionGen ||
            authRef.current.sessionGen !== entry.reqSessionGen ||
            cacheEpochRef.current !== entry.reqCacheEpoch
          ) {
            return;
          }

          await loadUserDeliverables(entry.taskId, {
            force: entry.force,
            signal: entry.controller.signal,
          });
        } catch {
          // Scoped per-task errors (including 403 sweeps & 404 evictions) are already handled inside
          // loadUserDeliverables; keep remaining tasks in the hydration queue progressing.
        } finally {
          activeResourceSignal.removeEventListener('abort', onResourceAbort);
          entry.state = 'done';
          if (discoveryEntriesRef.current.get(entry.taskId) === entry) {
            discoveryEntriesRef.current.delete(entry.taskId);
          }
          cleanupDiscoveryEntryListeners(entry);
          entry.queuedRevalDone?.();
          entry.queuedRevalDone = null;

          if (
            getLiveSessionGen() === entry.reqSessionGen &&
            authRef.current.sessionGen === entry.reqSessionGen &&
            cacheEpochRef.current === entry.reqCacheEpoch
          ) {
            const nextChecked = hydrationCountsRef.current.checked + 1;
            const nextPending = Math.max(0, hydrationCountsRef.current.pending - 1);
            hydrationCountsRef.current = {
              checked: nextChecked,
              total: hydrationCountsRef.current.total,
              pending: nextPending,
            };
            setHydrationProgress({
              checked: nextChecked,
              total: hydrationCountsRef.current.total,
              running: nextPending > 0,
            });
          }

          activeHydrationSlotsRef.current = Math.max(0, activeHydrationSlotsRef.current - 1);
          entry.resolvePromise();
          pumpDiscoveryQueue();
        }
      })();
    };

    while (
      activeHydrationSlotsRef.current < MAX_HYDRATION_CONCURRENCY &&
      discoveryWaitQueueRef.current.length > 0
    ) {
      const next = discoveryWaitQueueRef.current.shift();
      if (next === undefined) {
        break;
      }
      if (
        next.state !== 'queued' ||
        next.callers.size === 0 ||
        next.controller.signal.aborted ||
        resourceAbortRef.current.signal.aborted ||
        getLiveSessionGen() !== next.reqSessionGen ||
        authRef.current.sessionGen !== next.reqSessionGen ||
        cacheEpochRef.current !== next.reqCacheEpoch
      ) {
        cancelQueuedDiscoveryEntry(next);
        continue;
      }
      startEntry(next);
    }
  }, [cancelQueuedDiscoveryEntry, getLiveSessionGen, loadUserDeliverables]);

  const attachCallerToDiscoveryEntry = useCallback(
    (entry: DiscoveryTaskEntry, callerSignal: AbortSignal | null): void => {
      if (entry.callers.has(callerSignal)) {
        return;
      }
      entry.callers.add(callerSignal);
      if (callerSignal === null) {
        return;
      }
      const onAbort = (): void => {
        entry.signalListeners.delete(callerSignal);
        entry.callers.delete(callerSignal);
        if (entry.callers.size > 0) {
          return;
        }
        if (entry.state === 'queued') {
          cancelQueuedDiscoveryEntry(entry);
        } else if (entry.state === 'running') {
          if (discoveryEntriesRef.current.get(entry.taskId) === entry) {
            discoveryEntriesRef.current.delete(entry.taskId);
          }
          entry.controller.abort(callerSignal.reason);
        }
      };
      entry.signalListeners.set(callerSignal, onAbort);
      callerSignal.addEventListener('abort', onAbort, { once: true });
    },
    [cancelQueuedDiscoveryEntry],
  );

  const hydrateTasksDeliverables = useCallback(
    async (
      taskIds: readonly string[],
      opts?: { readonly force?: boolean; readonly signal?: AbortSignal | undefined },
    ): Promise<void> => {
      if (opts?.signal?.aborted === true) {
        return;
      }

      const liveSessionGen = getLiveSessionGen();
      const {
        token: reqToken,
        session: reqSession,
        authStatus: reqStatus,
        sessionGen: reqSessionGen,
      } = authRef.current;

      if (
        reqStatus !== 'authenticated' ||
        reqSession === null ||
        reqToken.length === 0 ||
        reqSessionGen !== liveSessionGen
      ) {
        return;
      }

      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const rawId of taskIds) {
        const trimmed = rawId.trim();
        if (trimmed.length > 0 && !seen.has(trimmed)) {
          seen.add(trimmed);
          uniqueIds.push(trimmed);
        }
      }

      if (uniqueIds.length === 0) {
        return;
      }

      const force = opts?.force === true;
      const callerSignal: AbortSignal | null = opts?.signal ?? null;
      const reqCacheEpoch = cacheEpochRef.current;
      const currentOverviewSeq = overviewRefreshSeqRef.current;

      const toFetch: { readonly id: string; readonly keyGen: number }[] = [];
      const awaitedExisting: Promise<void>[] = [];
      let alreadyFreshCount = 0;

      for (const id of uniqueIds) {
        const cacheKey = buildCacheKey(
          reqSessionGen,
          reqSession.companyId,
          reqSession.principalId,
          'user',
          id,
        );
        const currentKeyGen = keyGenMapRef.current.get(cacheKey) ?? 0;
        const cached = userCacheRef.current.get(cacheKey);
        const currentFingerprint = getCurrentTaskFingerprint(id);
        const isFresh =
          !force &&
          cached !== undefined &&
          (currentFingerprint.length > 0
            ? cached.fingerprint === currentFingerprint
            : cached.overviewRefreshSeq === currentOverviewSeq);

        if (isFresh) {
          alreadyFreshCount += 1;
          continue;
        }

        const existingEntry = discoveryEntriesRef.current.get(id);
        if (
          existingEntry !== undefined &&
          existingEntry.state !== 'done' &&
          !existingEntry.controller.signal.aborted &&
          existingEntry.reqSessionGen === reqSessionGen &&
          existingEntry.reqCacheEpoch === reqCacheEpoch &&
          existingEntry.reqKeyGen === currentKeyGen
        ) {
          attachCallerToDiscoveryEntry(existingEntry, callerSignal);
          if (force && !existingEntry.force) {
            existingEntry.force = true;
            if (existingEntry.queuedRevalDone === null) {
              existingEntry.queuedRevalDone = beginTaskDeliverableReval(id, reqSessionGen);
            }
          }
          awaitedExisting.push(existingEntry.promise);
          continue;
        }

        toFetch.push({ id, keyGen: currentKeyGen });
      }

      if (toFetch.length === 0) {
        if (awaitedExisting.length > 0) {
          await awaitWithSignal(Promise.all(awaitedExisting), opts?.signal);
          return;
        }
        if (hydrationCountsRef.current.pending === 0) {
          setHydrationProgress({
            checked: alreadyFreshCount,
            total: uniqueIds.length,
            running: false,
          });
        }
        return;
      }

      if (hydrationCountsRef.current.pending === 0) {
        hydrationCountsRef.current = {
          checked: alreadyFreshCount,
          total: alreadyFreshCount + toFetch.length,
          pending: toFetch.length,
        };
      } else {
        hydrationCountsRef.current = {
          checked: hydrationCountsRef.current.checked,
          total: hydrationCountsRef.current.total + toFetch.length,
          pending: hydrationCountsRef.current.pending + toFetch.length,
        };
      }

      setHydrationProgress({
        checked: hydrationCountsRef.current.checked,
        total: hydrationCountsRef.current.total,
        running: true,
      });

      const newPromises: Promise<void>[] = [];
      for (const { id, keyGen } of toFetch) {
        let resolvePromise: () => void = () => undefined;
        const promise = new Promise<void>((resolve) => {
          resolvePromise = resolve;
        });
        const entry: DiscoveryTaskEntry = {
          taskId: id,
          reqSessionGen,
          reqCacheEpoch,
          reqKeyGen: keyGen,
          force,
          state: 'queued',
          callers: new Set<AbortSignal | null>(),
          signalListeners: new Map<AbortSignal, () => void>(),
          controller: new AbortController(),
          queuedRevalDone: force ? beginTaskDeliverableReval(id, reqSessionGen) : null,
          resolvePromise,
          promise,
        };
        attachCallerToDiscoveryEntry(entry, callerSignal);
        discoveryEntriesRef.current.set(id, entry);
        discoveryWaitQueueRef.current.push(entry);
        newPromises.push(promise);
      }

      pumpDiscoveryQueue();

      await awaitWithSignal(Promise.all([...newPromises, ...awaitedExisting]), opts?.signal);
    },
    [
      attachCallerToDiscoveryEntry,
      beginTaskDeliverableReval,
      getCurrentTaskFingerprint,
      getLiveSessionGen,
      pumpDiscoveryQueue,
    ],
  );

  const clarificationCountByTask = useMemo<Readonly<Record<string, number>>>(() => {
    const counts: Record<string, number> = {};
    for (const [taskId, dto] of Object.entries(userDeliverablesByTask)) {
      counts[taskId] = dto.openClarifications?.length ?? 0;
    }
    return counts;
  }, [userDeliverablesByTask]);

  const isAuthenticated = authStatus === 'authenticated' && session !== null && token.length > 0;

  const value = useMemo<WorkspaceDataContextValue>(
    () => ({
      overview: isAuthenticated ? overview : null,
      approvals: isAuthenticated ? approvals : EMPTY_APPROVALS,
      guardState: isAuthenticated ? guardState : 'loading',
      guardStale: isAuthenticated ? guardStale : false,
      stopEpoch: isAuthenticated ? stopEpoch : null,
      recoveryEpoch: isAuthenticated ? recoveryEpoch : null,
      coreError: isAuthenticated ? coreError : null,
      coreForbidden: isAuthenticated ? coreForbidden : false,
      lastRefreshedAt: isAuthenticated ? lastRefreshedAt : null,
      refreshing: isAuthenticated ? refreshing : false,
      overviewRefreshSeq: isAuthenticated ? overviewRefreshSeq : 0,
      refreshCore,
      markGuardStale,
      applyGuardUpdate,
      userDeliverablesByTask: isAuthenticated ? userDeliverablesByTask : EMPTY_USER_DELIVERABLES,
      opsDeliverablesByTask: isAuthenticated ? opsDeliverablesByTask : EMPTY_OPS_DELIVERABLES,
      taskDetailsByTask: isAuthenticated ? taskDetailsByTask : EMPTY_TASK_DETAILS,
      taskErrorsByTask: isAuthenticated ? taskErrorsByTask : EMPTY_TASK_ERRORS,
      revalidatingDeliverablesByTask: isAuthenticated
        ? revalidatingDeliverablesByTask
        : EMPTY_REVALIDATING_DELIVERABLES,
      loadUserDeliverables,
      loadOpsDeliverables,
      loadTaskDetailById,
      invalidateTaskCache,
      hydrateTasksDeliverables,
      hydrateUserDeliverables: hydrateTasksDeliverables,
      hydrationProgress: isAuthenticated ? hydrationProgress : EMPTY_HYDRATION_PROGRESS,
      clarificationCountByTask: isAuthenticated
        ? clarificationCountByTask
        : EMPTY_CLARIFICATION_COUNTS,
      pendingChatSendsByThread: isAuthenticated
        ? pendingChatSendsByThread
        : EMPTY_PENDING_CHAT_SENDS,
      upsertPendingChatSend,
      removePendingChatSend,
      markInFlightChatSendsUnresolved,
    }),
    [
      isAuthenticated,
      overview,
      approvals,
      guardState,
      guardStale,
      stopEpoch,
      recoveryEpoch,
      coreError,
      coreForbidden,
      lastRefreshedAt,
      refreshing,
      overviewRefreshSeq,
      refreshCore,
      markGuardStale,
      applyGuardUpdate,
      userDeliverablesByTask,
      opsDeliverablesByTask,
      taskDetailsByTask,
      taskErrorsByTask,
      revalidatingDeliverablesByTask,
      loadUserDeliverables,
      loadOpsDeliverables,
      loadTaskDetailById,
      invalidateTaskCache,
      hydrateTasksDeliverables,
      hydrationProgress,
      clarificationCountByTask,
      pendingChatSendsByThread,
      upsertPendingChatSend,
      removePendingChatSend,
      markInFlightChatSendsUnresolved,
    ],
  );

  return (
    <WorkspaceDataContext.Provider value={value}>{children}</WorkspaceDataContext.Provider>
  );
}

export function useWorkspaceData(): WorkspaceDataContextValue {
  const ctx = useContext(WorkspaceDataContext);
  if (ctx === null) {
    throw new Error('useWorkspaceData must be used within a WorkspaceDataProvider');
  }
  return ctx;
}
