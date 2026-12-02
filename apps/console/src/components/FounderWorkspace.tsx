import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import {
  OpcApiError,
  approvePendingActionByReviewRef,
  createTaskApi,
  fetchTaskDeliverablesUser,
  fetchTaskDetail,
  formatUserFacingError,
  newIdempotencyKey,
  normalizeFounderProposalApi,
  sendFounderDeskChatApi,
  transitionTaskApi,
  verifyStepApi,
  type FounderDeskChatMessageDto,
  type FounderDeskReferencedTaskDto,
  type NormalizedFounderProposalDto,
  type PendingApprovalDto,
  type ProposalIntensity,
  type SessionIdentityDto,
  type StepReviewStatus,
  type TaskDeliverableStepUserDto,
  type TaskDeliverablesUserDto,
  type TaskDto,
} from '../api';
import { MarkdownView } from './MarkdownView';

export interface FounderWorkspaceProps {
  readonly token: string;
  readonly connectionGen: number;
  readonly connectionGenRef: RefObject<number>;
  readonly session: SessionIdentityDto | null;
  readonly companyStopped: boolean;
  readonly tasks: readonly TaskDto[];
  readonly approvals: readonly PendingApprovalDto[];
  readonly onRefreshOverview: () => Promise<void>;
  readonly onUnauthorized: (gen: number) => void;
}

interface EditableProposalStep {
  readonly title: string;
  readonly intensity?: ProposalIntensity;
  readonly dependsOnStepIndexes: readonly number[];
}

interface EditableProposalDraft {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteriaText: string;
  readonly orgName: string | null;
  readonly intensity: ProposalIntensity;
  readonly steps: readonly EditableProposalStep[];
}

interface PersistedConfirmationSnapshot {
  readonly proposalId: string;
  readonly createKey: string;
  readonly readyKey: string;
  readonly confirmedPayload: NormalizedFounderProposalDto;
  readonly phase: 'creating' | 'transitioning' | 'dispatched' | 'error';
  readonly taskId: string | null;
  readonly taskVersion: number | null;
  readonly taskStatus: string | null;
  readonly lastErrorMessage: string | null;
  readonly updatedAtIso: string;
}

interface FocusedReviewTarget {
  readonly taskId: string;
  readonly taskTitle: string;
  readonly stepId: string;
  readonly stepTitle: string;
}

interface ChatTurnItem {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAtIso: string;
  readonly mode?: 'clarify' | 'proposal' | 'status_answer';
  readonly followUpQuestions?: readonly string[];
  readonly proposalId?: string;
  readonly draft?: EditableProposalDraft;
  readonly referencedTasks?: readonly FounderDeskReferencedTaskDto[];
  readonly degraded?: boolean;
  readonly focusTaskId?: string;
  readonly focusStepId?: string;
  readonly focusStepTitle?: string;
}

type TaskFilterMode = 'all' | 'review' | 'active' | 'completed';

const QUICK_STARTERS: readonly string[] = [
  '我想交办一个新需求',
  '帮我看看目前所有任务的进度',
  '有哪些成果正在等我验收？',
];

const INTENSITY_LABELS: Readonly<Record<ProposalIntensity, string>> = {
  light: '轻量快速',
  standard: '标准均衡',
  deep: '深度分析',
};

function isAbortException(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function getChatStorageKey(session: SessionIdentityDto): string {
  return `opc_desk_chat::${session.companyId}::${session.principalId}`;
}

function getConfirmStorageKey(session: SessionIdentityDto): string {
  return `opc_desk_confirm::${session.companyId}::${session.principalId}`;
}

function isProposalIntensity(value: unknown): value is ProposalIntensity {
  return value === 'light' || value === 'standard' || value === 'deep';
}

function buildDraftFromNormalizedProposal(
  proposal: NormalizedFounderProposalDto,
): EditableProposalDraft {
  return {
    title: proposal.title,
    goal: proposal.goal,
    acceptanceCriteriaText: proposal.acceptanceCriteria.join('\n'),
    orgName: proposal.orgName,
    intensity: proposal.intensity,
    steps: proposal.steps.map((step) => ({
      title: step.title,
      intensity: step.intensity,
      dependsOnStepIndexes: [...step.dependsOnStepIndexes],
    })),
  };
}

function loadPersistedChatTurns(session: SessionIdentityDto): readonly ChatTurnItem[] {
  try {
    const raw = window.sessionStorage.getItem(getChatStorageKey(session));
    if (raw === null || raw.trim().length === 0) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const items: ChatTurnItem[] = [];
    for (const entry of parsed) {
      if (typeof entry !== 'object' || entry === null) {
        continue;
      }
      const record = entry as Record<string, unknown>;
      if (
        typeof record['id'] !== 'string' ||
        (record['role'] !== 'user' && record['role'] !== 'assistant') ||
        typeof record['content'] !== 'string'
      ) {
        continue;
      }
      const modeVal = record['mode'];
      const mode =
        modeVal === 'clarify' || modeVal === 'proposal' || modeVal === 'status_answer'
          ? modeVal
          : undefined;
      const followUpQuestions = Array.isArray(record['followUpQuestions'])
        ? record['followUpQuestions'].filter((q): q is string => typeof q === 'string')
        : undefined;
      const proposalId =
        typeof record['proposalId'] === 'string' ? record['proposalId'] : undefined;

      let draft: EditableProposalDraft | undefined;
      if (typeof record['draft'] === 'object' && record['draft'] !== null) {
        const rawDraft = record['draft'] as Record<string, unknown>;
        if (
          typeof rawDraft['title'] === 'string' &&
          typeof rawDraft['goal'] === 'string' &&
          typeof rawDraft['acceptanceCriteriaText'] === 'string' &&
          isProposalIntensity(rawDraft['intensity']) &&
          Array.isArray(rawDraft['steps'])
        ) {
          const steps: EditableProposalStep[] = [];
          for (const rawStep of rawDraft['steps']) {
            if (typeof rawStep !== 'object' || rawStep === null) {
              continue;
            }
            const stepRec = rawStep as Record<string, unknown>;
            if (typeof stepRec['title'] !== 'string') {
              continue;
            }
            const deps = Array.isArray(stepRec['dependsOnStepIndexes'])
              ? stepRec['dependsOnStepIndexes'].filter(
                  (d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 0,
                )
              : [];
            const stepIntensity = isProposalIntensity(stepRec['intensity'])
              ? stepRec['intensity']
              : undefined;
            steps.push({
              title: stepRec['title'],
              ...(stepIntensity !== undefined ? { intensity: stepIntensity } : {}),
              dependsOnStepIndexes: deps,
            });
          }
          if (steps.length > 0) {
            draft = {
              title: rawDraft['title'],
              goal: rawDraft['goal'],
              acceptanceCriteriaText: rawDraft['acceptanceCriteriaText'],
              orgName: typeof rawDraft['orgName'] === 'string' ? rawDraft['orgName'] : null,
              intensity: rawDraft['intensity'],
              steps,
            };
          }
        }
      }

      const referencedTasks: FounderDeskReferencedTaskDto[] | undefined = Array.isArray(
        record['referencedTasks'],
      )
        ? record['referencedTasks']
            .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
            .filter(
              (item) =>
                typeof item['taskId'] === 'string' &&
                typeof item['title'] === 'string' &&
                typeof item['status'] === 'string' &&
                typeof item['businessStatus'] === 'string',
            )
            .map((item) => ({
              taskId: item['taskId'] as string,
              title: item['title'] as string,
              status: item['status'] as string,
              businessStatus: item['businessStatus'] as string,
              summary: typeof item['summary'] === 'string' ? item['summary'] : null,
              reviewStatus:
                typeof item['reviewStatus'] === 'string' ? item['reviewStatus'] : 'NONE',
            }))
        : undefined;

      const focusTaskId =
        typeof record['focusTaskId'] === 'string' && record['focusTaskId'].trim().length > 0
          ? record['focusTaskId']
          : undefined;
      const focusStepId =
        typeof record['focusStepId'] === 'string' && record['focusStepId'].trim().length > 0
          ? record['focusStepId']
          : undefined;
      const focusStepTitle =
        typeof record['focusStepTitle'] === 'string' && record['focusStepTitle'].trim().length > 0
          ? record['focusStepTitle']
          : undefined;

      items.push({
        id: record['id'],
        role: record['role'],
        content: record['content'],
        createdAtIso:
          typeof record['createdAtIso'] === 'string'
            ? record['createdAtIso']
            : new Date().toISOString(),
        ...(mode !== undefined ? { mode } : {}),
        ...(followUpQuestions !== undefined && followUpQuestions.length > 0
          ? { followUpQuestions }
          : {}),
        ...(proposalId !== undefined ? { proposalId } : {}),
        ...(draft !== undefined ? { draft } : {}),
        ...(referencedTasks !== undefined && referencedTasks.length > 0
          ? { referencedTasks }
          : {}),
        ...(record['degraded'] === true ? { degraded: true } : {}),
        ...(focusTaskId !== undefined ? { focusTaskId } : {}),
        ...(focusStepId !== undefined ? { focusStepId } : {}),
        ...(focusStepTitle !== undefined ? { focusStepTitle } : {}),
      });
    }
    return items;
  } catch {
    return [];
  }
}

function loadPersistedConfirmSnapshots(
  session: SessionIdentityDto,
): Readonly<Record<string, PersistedConfirmationSnapshot>> {
  try {
    const raw = window.sessionStorage.getItem(getConfirmStorageKey(session));
    if (raw === null || raw.trim().length === 0) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, PersistedConfirmationSnapshot> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) {
        continue;
      }
      const rec = value as Record<string, unknown>;
      if (
        typeof rec['proposalId'] !== 'string' ||
        typeof rec['createKey'] !== 'string' ||
        typeof rec['readyKey'] !== 'string' ||
        typeof rec['confirmedPayload'] !== 'object' ||
        rec['confirmedPayload'] === null
      ) {
        continue;
      }
      const rawPhase = rec['phase'];
      if (
        rawPhase !== 'creating' &&
        rawPhase !== 'transitioning' &&
        rawPhase !== 'dispatched' &&
        rawPhase !== 'error'
      ) {
        continue;
      }
      // If a browser reload interrupted an in-flight dispatch, surface it immediately as recoverable.
      const recoveredPhase =
        rawPhase === 'creating' || rawPhase === 'transitioning' ? 'error' : rawPhase;
      const recoveredError =
        rawPhase === 'creating' || rawPhase === 'transitioning'
          ? '上次派发请求在页面刷新前未确认完成，可点击下方按钮核对并继续派发。'
          : typeof rec['lastErrorMessage'] === 'string'
            ? rec['lastErrorMessage']
            : null;

      result[key] = {
        proposalId: rec['proposalId'],
        createKey: rec['createKey'],
        readyKey: rec['readyKey'],
        confirmedPayload: rec['confirmedPayload'] as NormalizedFounderProposalDto,
        phase: recoveredPhase,
        taskId: typeof rec['taskId'] === 'string' ? rec['taskId'] : null,
        taskVersion: typeof rec['taskVersion'] === 'number' ? rec['taskVersion'] : null,
        taskStatus: typeof rec['taskStatus'] === 'string' ? rec['taskStatus'] : null,
        lastErrorMessage: recoveredError,
        updatedAtIso:
          typeof rec['updatedAtIso'] === 'string'
            ? rec['updatedAtIso']
            : new Date().toISOString(),
      };
    }
    return result;
  } catch {
    return {};
  }
}

function formatChineseTime(iso: string | null): string {
  if (iso === null || iso.trim().length === 0) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function taskNeedsFounderReview(task: TaskDto): boolean {
  return (
    task.status === 'VERIFYING' ||
    (task.status === 'ACTIVE' && task.steps.some((step) => step.status === 'VERIFYING'))
  );
}

function getTaskBusinessBadge(task: TaskDto): {
  readonly label: string;
  readonly pillClass: string;
} {
  if (taskNeedsFounderReview(task)) {
    return { label: '待你验收', pillClass: 'pill-amber' };
  }
  switch (task.status) {
    case 'DRAFT':
      return { label: '草稿', pillClass: 'pill-muted' };
    case 'READY':
      return { label: '等待开始', pillClass: 'pill-sky' };
    case 'ACTIVE':
      return { label: '处理中', pillClass: 'pill-sky' };
    case 'COMPLETED':
      return { label: '已完成', pillClass: 'pill-emerald' };
    case 'FAILED':
      return { label: '已失败', pillClass: 'pill-crimson' };
    case 'CANCELLED':
      return { label: '已取消', pillClass: 'pill-muted' };
    default:
      return { label: '处理中', pillClass: 'pill-sky' };
  }
}

function getDispatchedCardBadge(status: string | null): {
  readonly label: string;
  readonly pillClass: string;
} {
  switch (status) {
    case 'READY':
      return { label: '已派发，等待 AI 接单', pillClass: 'pill-sky' };
    case 'ACTIVE':
      return { label: '处理中', pillClass: 'pill-sky' };
    case 'VERIFYING':
      return { label: '待你验收', pillClass: 'pill-amber' };
    case 'COMPLETED':
      return { label: '已完成', pillClass: 'pill-emerald' };
    case 'FAILED':
      return { label: '已失败', pillClass: 'pill-crimson' };
    case 'CANCELLED':
      return { label: '已取消', pillClass: 'pill-muted' };
    default:
      return { label: '已派发，等待 AI 接单', pillClass: 'pill-sky' };
  }
}

function getStepBusinessBadge(step: TaskDeliverableStepUserDto): {
  readonly label: string;
  readonly pillClass: string;
} {
  const reviewStatus: StepReviewStatus = step.reviewStatus;
  if (reviewStatus === 'PENDING_REVIEW') {
    return { label: '待你验收', pillClass: 'pill-amber' };
  }
  if (reviewStatus === 'APPROVED') {
    return { label: '已验收通过', pillClass: 'pill-emerald' };
  }
  if (reviewStatus === 'NEEDS_REWORK') {
    return { label: '已退回重做', pillClass: 'pill-sky' };
  }
  if (reviewStatus === 'FAILED') {
    return { label: '执行失败', pillClass: 'pill-crimson' };
  }
  if (step.businessStatus.trim().length > 0 && /[\u4e00-\u9fa5]/.test(step.businessStatus)) {
    const pillClass =
      step.status === 'SUCCEEDED'
        ? 'pill-emerald'
        : step.status === 'FAILED'
          ? 'pill-crimson'
          : step.status === 'VERIFYING'
            ? 'pill-amber'
            : step.status === 'RUNNING' || step.status === 'CLAIMED'
              ? 'pill-sky'
              : 'pill-muted';
    return { label: step.businessStatus, pillClass };
  }
  switch (step.status) {
    case 'SUCCEEDED':
      return { label: '已完成', pillClass: 'pill-emerald' };
    case 'FAILED':
      return { label: '已失败', pillClass: 'pill-crimson' };
    case 'RUNNING':
    case 'CLAIMED':
      return { label: '处理中', pillClass: 'pill-sky' };
    case 'VERIFYING':
      return { label: '待你验收', pillClass: 'pill-amber' };
    case 'PENDING':
    case 'READY':
      return { label: '等待开始', pillClass: 'pill-muted' };
    default:
      return { label: '等待开始', pillClass: 'pill-muted' };
  }
}

function formatUnavailableDeliverableMessage(reason: string): string {
  switch (reason) {
    case 'unverified_provenance':
      return '该成果暂未通过可信来源校验，当前不展示正文内容。';
    case 'artifact_missing':
    case 'read_failed':
      return '成果正文暂时无法读取，请稍后刷新查看。';
    case 'no_artifact':
      return '该步骤未生成附加正文，请查看上方成果摘要。';
    default:
      return '成果正文暂不可预览，请参考摘要或稍后刷新。';
  }
}

function mapReferencedStatusPill(status: string): string {
  switch (status) {
    case 'VERIFYING':
      return 'pill-amber';
    case 'COMPLETED':
      return 'pill-emerald';
    case 'FAILED':
      return 'pill-crimson';
    case 'READY':
    case 'ACTIVE':
      return 'pill-sky';
    default:
      return 'pill-muted';
  }
}

function buildTaskFingerprint(task: TaskDto | undefined): string {
  if (task === undefined) {
    return '';
  }
  const stepsPart = task.steps.map((s) => `${s.stepId}:${s.status}:${s.version}`).join(',');
  return `${task.taskId}|${task.status}|${task.version}|${task.updatedAt}|${stepsPart}`;
}

export function FounderWorkspace({
  token,
  connectionGen,
  connectionGenRef,
  session,
  companyStopped,
  tasks,
  approvals,
  onRefreshOverview,
  onUnauthorized,
}: FounderWorkspaceProps) {
  const sessionKey = session !== null ? `${session.companyId}::${session.principalId}` : null;

  const [chatTurns, setChatTurns] = useState<readonly ChatTurnItem[]>([]);
  const [confirmSnapshots, setConfirmSnapshots] = useState<
    Readonly<Record<string, PersistedConfirmationSnapshot>>
  >({});
  const [composerText, setComposerText] = useState<string>('');
  const [preferredIntensity, setPreferredIntensity] = useState<ProposalIntensity>('standard');
  const [sendingChat, setSendingChat] = useState<boolean>(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [confirmingProposalId, setConfirmingProposalId] = useState<string | null>(null);
  const [draftErrorByProposal, setDraftErrorByProposal] = useState<
    Readonly<Record<string, string>>
  >({});

  const [taskFilter, setTaskFilter] = useState<TaskFilterMode>('all');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [deliverablesByTask, setDeliverablesByTask] = useState<
    Readonly<Record<string, TaskDeliverablesUserDto>>
  >({});
  const [loadingDeliverableTaskId, setLoadingDeliverableTaskId] = useState<string | null>(null);
  const [deliverableErrorByTask, setDeliverableErrorByTask] = useState<
    Readonly<Record<string, string>>
  >({});
  const [taskNoticeByTask, setTaskNoticeByTask] = useState<
    Readonly<Record<string, { readonly tone: 'info' | 'warn'; readonly text: string }>>
  >({});
  const [verifyingStepId, setVerifyingStepId] = useState<string | null>(null);
  const [taskActionBusyId, setTaskActionBusyId] = useState<string | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [approvalFeedback, setApprovalFeedback] = useState<{
    readonly tone: 'info' | 'warn';
    readonly text: string;
  } | null>(null);
  const [reviewNotesByStepId, setReviewNotesByStepId] = useState<
    Readonly<Record<string, string>>
  >({});
  const [focusedReview, setFocusedReview] = useState<FocusedReviewTarget | null>(null);
  const [filledFeedbackTurnId, setFilledFeedbackTurnId] = useState<string | null>(null);

  const chatTurnsRef = useRef<readonly ChatTurnItem[]>(chatTurns);
  chatTurnsRef.current = chatTurns;

  const confirmSnapshotsRef = useRef<Readonly<Record<string, PersistedConfirmationSnapshot>>>(
    confirmSnapshots,
  );
  confirmSnapshotsRef.current = confirmSnapshots;

  const reviewNotesByStepIdRef = useRef<Readonly<Record<string, string>>>(reviewNotesByStepId);
  reviewNotesByStepIdRef.current = reviewNotesByStepId;

  const focusedReviewRef = useRef<FocusedReviewTarget | null>(focusedReview);
  focusedReviewRef.current = focusedReview;

  const filledFeedbackTimerRef = useRef<number | null>(null);

  const chatAbortRef = useRef<AbortController | null>(null);
  const confirmAbortRef = useRef<AbortController | null>(null);
  const deliverablesAbortRef = useRef<AbortController | null>(null);
  const deliverablesReqSeqRef = useRef<number>(0);
  const actionAbortRef = useRef<AbortController | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  const abortAllWorkspaceRequests = useCallback((): void => {
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    confirmAbortRef.current?.abort();
    confirmAbortRef.current = null;
    deliverablesAbortRef.current?.abort();
    deliverablesAbortRef.current = null;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
  }, []);

  // Re-hydrate principal-scoped session history and reset transient state whenever
  // connection generation or authenticated identity changes (F-005, F-014).
  useEffect(() => {
    abortAllWorkspaceRequests();
    deliverablesReqSeqRef.current += 1;
    setSendingChat(false);
    setChatError(null);
    setConfirmingProposalId(null);
    setDraftErrorByProposal({});
    setSelectedTaskId(null);
    setDeliverablesByTask({});
    setLoadingDeliverableTaskId(null);
    setDeliverableErrorByTask({});
    setTaskNoticeByTask({});
    setVerifyingStepId(null);
    setTaskActionBusyId(null);
    setApprovingId(null);
    setApprovalFeedback(null);
    setReviewNotesByStepId({});
    setFocusedReview(null);
    setFilledFeedbackTurnId(null);
    if (filledFeedbackTimerRef.current !== null) {
      window.clearTimeout(filledFeedbackTimerRef.current);
      filledFeedbackTimerRef.current = null;
    }

    if (session === null) {
      setChatTurns([]);
      setConfirmSnapshots({});
      return;
    }

    const hydratedTurns = loadPersistedChatTurns(session);
    const hydratedConfirms = loadPersistedConfirmSnapshots(session);
    chatTurnsRef.current = hydratedTurns;
    confirmSnapshotsRef.current = hydratedConfirms;
    setChatTurns(hydratedTurns);
    setConfirmSnapshots(hydratedConfirms);

    return () => {
      abortAllWorkspaceRequests();
      if (filledFeedbackTimerRef.current !== null) {
        window.clearTimeout(filledFeedbackTimerRef.current);
        filledFeedbackTimerRef.current = null;
      }
    };
  }, [sessionKey, connectionGen, abortAllWorkspaceRequests]);

  // Keep chat scrolled near latest turn when messages append.
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el !== null) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chatTurns.length, sendingChat]);

  const persistChatTurns = useCallback(
    (
      nextTurns: readonly ChatTurnItem[],
      targetSession: SessionIdentityDto | null,
      expectedGen: number,
    ): void => {
      if (targetSession === null || expectedGen !== connectionGenRef.current) {
        return;
      }
      chatTurnsRef.current = nextTurns;
      setChatTurns(nextTurns);
      try {
        window.sessionStorage.setItem(
          getChatStorageKey(targetSession),
          JSON.stringify(nextTurns),
        );
      } catch {
        // ignore storage quota errors gracefully
      }
    },
    [connectionGenRef],
  );

  const persistConfirmSnapshot = useCallback(
    (
      snapshot: PersistedConfirmationSnapshot,
      targetSession: SessionIdentityDto | null,
      expectedGen: number,
    ): void => {
      if (targetSession === null || expectedGen !== connectionGenRef.current) {
        return;
      }
      const nextMap: Record<string, PersistedConfirmationSnapshot> = {
        ...confirmSnapshotsRef.current,
        [snapshot.proposalId]: snapshot,
      };
      confirmSnapshotsRef.current = nextMap;
      setConfirmSnapshots(nextMap);
      try {
        window.sessionStorage.setItem(
          getConfirmStorageKey(targetSession),
          JSON.stringify(nextMap),
        );
      } catch {
        // ignore storage quota errors gracefully
      }
    },
    [connectionGenRef],
  );

  const loadTaskDeliverables = useCallback(
    async (taskId: string, silent = false): Promise<void> => {
      const gen = connectionGenRef.current;
      const currentToken = token;
      if (currentToken.trim().length === 0) {
        return;
      }
      const seq = ++deliverablesReqSeqRef.current;
      deliverablesAbortRef.current?.abort();
      const controller = new AbortController();
      deliverablesAbortRef.current = controller;

      if (!silent) {
        setLoadingDeliverableTaskId(taskId);
      }
      setDeliverableErrorByTask((prev) => {
        if (!(taskId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[taskId];
        return next;
      });

      try {
        const data = await fetchTaskDeliverablesUser(currentToken, taskId, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          seq !== deliverablesReqSeqRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        setDeliverablesByTask((prev) => ({
          ...prev,
          [taskId]: data,
        }));
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== deliverablesReqSeqRef.current ||
          controller.signal.aborted ||
          isAbortException(err)
        ) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        setDeliverableErrorByTask((prev) => ({
          ...prev,
          [taskId]: formatUserFacingError(err),
        }));
      } finally {
        if (deliverablesAbortRef.current === controller) {
          deliverablesAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === deliverablesReqSeqRef.current) {
          setLoadingDeliverableTaskId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [connectionGenRef, onUnauthorized, token],
  );

  const sortedTasks = useMemo(() => {
    return [...tasks].sort((a, b) => {
      const timeA = Date.parse(a.createdAt || a.updatedAt);
      const timeB = Date.parse(b.createdAt || b.updatedAt);
      if (Number.isNaN(timeA) || Number.isNaN(timeB)) {
        return b.createdAt.localeCompare(a.createdAt);
      }
      return timeB - timeA;
    });
  }, [tasks]);

  const tasksById = useMemo(() => {
    const map = new Map<string, TaskDto>();
    for (const task of tasks) {
      map.set(task.taskId, task);
    }
    return map;
  }, [tasks]);

  const kpiCounts = useMemo(() => {
    let pendingReview = 0;
    let inProgress = 0;
    let completed = 0;
    for (const task of tasks) {
      if (taskNeedsFounderReview(task)) {
        pendingReview += 1;
      } else if (task.status === 'READY' || task.status === 'ACTIVE') {
        inProgress += 1;
      } else if (task.status === 'COMPLETED') {
        completed += 1;
      }
    }
    return { pendingReview, inProgress, completed };
  }, [tasks]);

  const filteredTasks = useMemo(() => {
    return sortedTasks.filter((task) => {
      if (taskFilter === 'review') {
        return taskNeedsFounderReview(task);
      }
      if (taskFilter === 'active') {
        return (task.status === 'READY' || task.status === 'ACTIVE') && !taskNeedsFounderReview(task);
      }
      if (taskFilter === 'completed') {
        return task.status === 'COMPLETED';
      }
      return true;
    });
  }, [sortedTasks, taskFilter]);

  const selectedTask = selectedTaskId !== null ? tasksById.get(selectedTaskId) : undefined;
  const selectedTaskFingerprint = buildTaskFingerprint(selectedTask);

  // Automatically fetch/refresh deliverables whenever the selected task changes or updates via polling.
  useEffect(() => {
    if (selectedTaskId === null) {
      return;
    }
    const hasCached = deliverablesByTask[selectedTaskId] !== undefined;
    void loadTaskDeliverables(selectedTaskId, hasCached);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTaskId, selectedTaskFingerprint]);

  const handleSelectTask = useCallback((taskId: string): void => {
    setTaskFilter('all');
    setSelectedTaskId(taskId);
  }, []);

  const handleToggleTaskCard = useCallback((taskId: string): void => {
    setSelectedTaskId((prev) => (prev === taskId ? null : taskId));
  }, []);

  const handleStartNewConversation = useCallback((): void => {
    const gen = connectionGenRef.current;
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    setSendingChat(false);
    setChatError(null);
    setDraftErrorByProposal({});
    setComposerText('');
    setFocusedReview(null);
    persistChatTurns([], session, gen);
  }, [connectionGenRef, persistChatTurns, session]);

  const handleStartReviewDiscussion = useCallback(
    (task: TaskDto, step: TaskDeliverableStepUserDto): void => {
      setFocusedReview({
        taskId: task.taskId,
        taskTitle: task.title,
        stepId: step.stepId,
        stepTitle: step.title,
      });
      window.requestAnimationFrame(() => {
        composerInputRef.current?.focus();
      });
    },
    [],
  );

  const handleFillReviewNotesFromTurn = useCallback(
    (
      turn: ChatTurnItem,
      target: { readonly taskId: string; readonly stepId: string },
    ): void => {
      const concise = turn.content.trim().slice(0, 2000);
      if (concise.length === 0) {
        return;
      }
      setReviewNotesByStepId((prev) => ({
        ...prev,
        [target.stepId]: concise,
      }));
      setTaskFilter('all');
      setSelectedTaskId(target.taskId);
      setFilledFeedbackTurnId(turn.id);
      if (filledFeedbackTimerRef.current !== null) {
        window.clearTimeout(filledFeedbackTimerRef.current);
      }
      filledFeedbackTimerRef.current = window.setTimeout(() => {
        setFilledFeedbackTurnId((curr) => (curr === turn.id ? null : curr));
        filledFeedbackTimerRef.current = null;
      }, 2200);
    },
    [],
  );

  const handleSendChat = useCallback(
    async (rawText: string): Promise<void> => {
      const trimmed = rawText.trim();
      if (trimmed.length === 0 || sendingChat) {
        return;
      }
      if (session === null || !session.canUseFounderDesk) {
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;
      const currentSession = session;

      const userTurn: ChatTurnItem = {
        id: newIdempotencyKey(),
        role: 'user',
        content: trimmed,
        createdAtIso: new Date().toISOString(),
      };
      const updatedTurns = [...chatTurnsRef.current, userTurn];
      persistChatTurns(updatedTurns, currentSession, gen);
      setComposerText('');
      setChatError(null);
      setSendingChat(true);

      chatAbortRef.current?.abort();
      const controller = new AbortController();
      chatAbortRef.current = controller;

      const requestId = newIdempotencyKey();
      const recentSlice = updatedTurns.slice(-20);
      const boundedMessagesReversed: FounderDeskChatMessageDto[] = [];
      let totalChars = 0;
      for (let i = recentSlice.length - 1; i >= 0; i -= 1) {
        const turn = recentSlice[i];
        if (turn === undefined) {
          continue;
        }
        const clipped = turn.content.slice(0, 4000);
        if (boundedMessagesReversed.length > 0 && totalChars + clipped.length > 24_000) {
          break;
        }
        boundedMessagesReversed.push({
          role: turn.role,
          content: clipped,
        });
        totalChars += clipped.length;
      }
      const boundedMessages = boundedMessagesReversed.reverse();

      const activeFocus = focusedReviewRef.current;

      try {
        const res = await sendFounderDeskChatApi(
          currentToken,
          {
            requestId,
            messages: boundedMessages,
            preferredIntensity,
            ...(activeFocus !== null
              ? {
                  focusTaskId: activeFocus.taskId,
                  focusStepId: activeFocus.stepId,
                }
              : {}),
          },
          controller.signal,
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        const proposalId = res.proposal !== null ? newIdempotencyKey() : undefined;
        const draft =
          res.proposal !== null ? buildDraftFromNormalizedProposal(res.proposal) : undefined;

        const assistantTurn: ChatTurnItem = {
          id: newIdempotencyKey(),
          role: 'assistant',
          content: res.reply,
          createdAtIso: new Date().toISOString(),
          mode: res.mode,
          ...(res.followUpQuestions.length > 0
            ? { followUpQuestions: [...res.followUpQuestions] }
            : {}),
          ...(proposalId !== undefined ? { proposalId } : {}),
          ...(draft !== undefined ? { draft } : {}),
          ...(res.referencedTasks.length > 0 ? { referencedTasks: [...res.referencedTasks] } : {}),
          ...(res.degraded ? { degraded: true } : {}),
          ...(activeFocus !== null
            ? {
                focusTaskId: activeFocus.taskId,
                focusStepId: activeFocus.stepId,
                focusStepTitle: activeFocus.stepTitle,
              }
            : {}),
        };

        persistChatTurns([...chatTurnsRef.current, assistantTurn], currentSession, gen);
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        setChatError(formatUserFacingError(err));
      } finally {
        if (chatAbortRef.current === controller) {
          chatAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setSendingChat(false);
        }
      }
    },
    [
      connectionGenRef,
      onUnauthorized,
      persistChatTurns,
      preferredIntensity,
      sendingChat,
      session,
      token,
    ],
  );

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSendChat(composerText);
    }
  };

  const handleFollowUpChipClick = (question: string): void => {
    const promptPrefix = `关于「${question}」：`;
    setComposerText((prev) => {
      const trimmed = prev.trim();
      if (trimmed.length === 0) {
        return promptPrefix;
      }
      return `${prev}\n${promptPrefix}`;
    });
    composerInputRef.current?.focus();
  };

  const updateProposalDraft = useCallback(
    (
      turnId: string,
      updater: (current: EditableProposalDraft) => EditableProposalDraft,
    ): void => {
      const gen = connectionGenRef.current;
      const nextTurns = chatTurnsRef.current.map((turn) => {
        if (turn.id !== turnId || turn.draft === undefined) {
          return turn;
        }
        return {
          ...turn,
          draft: updater(turn.draft),
        };
      });
      persistChatTurns(nextTurns, session, gen);
    },
    [connectionGenRef, persistChatTurns, session],
  );

  const completeTransitionFromAuthoritativeTask = useCallback(
    async (
      currentToken: string,
      currentSession: SessionIdentityDto,
      gen: number,
      snapshot: PersistedConfirmationSnapshot,
      taskId: string,
      signal: AbortSignal,
    ): Promise<void> => {
      const detail = await fetchTaskDetail(currentToken, taskId, signal);
      if (gen !== connectionGenRef.current || signal.aborted) {
        return;
      }

      if (
        detail.status === 'READY' ||
        detail.status === 'ACTIVE' ||
        detail.status === 'VERIFYING' ||
        detail.status === 'COMPLETED'
      ) {
        persistConfirmSnapshot(
          {
            ...snapshot,
            phase: 'dispatched',
            taskId: detail.taskId,
            taskVersion: detail.version,
            taskStatus: detail.status,
            lastErrorMessage: null,
            updatedAtIso: new Date().toISOString(),
          },
          currentSession,
          gen,
        );
        setSelectedTaskId(detail.taskId);
        void onRefreshOverview();
        return;
      }

      if (detail.status === 'FAILED' || detail.status === 'CANCELLED') {
        persistConfirmSnapshot(
          {
            ...snapshot,
            phase: 'error',
            taskId: detail.taskId,
            taskVersion: detail.version,
            taskStatus: detail.status,
            lastErrorMessage: '该任务已结束或已取消，无法继续派发。',
            updatedAtIso: new Date().toISOString(),
          },
          currentSession,
          gen,
        );
        void onRefreshOverview();
        return;
      }

      // Status is DRAFT: reuse exact readyKey unless version changed after a prior conflict.
      const nextReadyKey =
        snapshot.taskVersion !== null && detail.version !== snapshot.taskVersion
          ? `desk-ready:${snapshot.proposalId}:v${detail.version}`
          : snapshot.readyKey;

      const beforeTransitionSnapshot: PersistedConfirmationSnapshot = {
        ...snapshot,
        readyKey: nextReadyKey,
        phase: 'transitioning',
        taskId: detail.taskId,
        taskVersion: detail.version,
        taskStatus: detail.status,
        lastErrorMessage: null,
        updatedAtIso: new Date().toISOString(),
      };
      persistConfirmSnapshot(beforeTransitionSnapshot, currentSession, gen);

      try {
        const transitioned = await transitionTaskApi(
          currentToken,
          detail.taskId,
          'READY',
          detail.version,
          {
            idempotencyKey: nextReadyKey,
            reason: '创始人在用户工作台确认并交办任务',
            signal,
          },
        );
        if (gen !== connectionGenRef.current || signal.aborted) {
          return;
        }
        persistConfirmSnapshot(
          {
            ...beforeTransitionSnapshot,
            phase: 'dispatched',
            taskId: transitioned.taskId,
            taskVersion: transitioned.version,
            taskStatus: transitioned.status,
            lastErrorMessage: null,
            updatedAtIso: new Date().toISOString(),
          },
          currentSession,
          gen,
        );
        setSelectedTaskId(transitioned.taskId);
        void onRefreshOverview();
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 409) {
          // Verify whether the task was already transitioned concurrently.
          try {
            const latest = await fetchTaskDetail(currentToken, detail.taskId, signal);
            if (gen !== connectionGenRef.current || signal.aborted) {
              return;
            }
            if (
              latest.status === 'READY' ||
              latest.status === 'ACTIVE' ||
              latest.status === 'VERIFYING' ||
              latest.status === 'COMPLETED'
            ) {
              persistConfirmSnapshot(
                {
                  ...beforeTransitionSnapshot,
                  phase: 'dispatched',
                  taskId: latest.taskId,
                  taskVersion: latest.version,
                  taskStatus: latest.status,
                  lastErrorMessage: null,
                  updatedAtIso: new Date().toISOString(),
                },
                currentSession,
                gen,
              );
              setSelectedTaskId(latest.taskId);
              void onRefreshOverview();
              return;
            }
          } catch {
            // fall through to standard error handling
          }
        }
        throw err;
      }
    },
    [connectionGenRef, onRefreshOverview, persistConfirmSnapshot],
  );

  // Recoverable Confirmation Saga — Step 1..4 (F-007)
  const handleConfirmProposal = useCallback(
    async (turn: ChatTurnItem): Promise<void> => {
      if (
        turn.proposalId === undefined ||
        turn.draft === undefined ||
        session === null ||
        !session.canUseFounderDesk ||
        confirmingProposalId !== null
      ) {
        return;
      }

      const proposalId = turn.proposalId;
      const draft = turn.draft;
      const trimmedTitle = draft.title.trim();
      const trimmedGoal = draft.goal.trim();
      const criteria = draft.acceptanceCriteriaText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const cleanedSteps = draft.steps.map((step) => ({
        title: step.title.trim(),
        ...(step.intensity !== undefined ? { intensity: step.intensity } : {}),
        ...(step.dependsOnStepIndexes.length > 0
          ? { dependsOnStepIndexes: [...step.dependsOnStepIndexes] }
          : {}),
      }));

      if (trimmedTitle.length === 0 || trimmedGoal.length === 0) {
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: '请先填写任务名称和核心目标。',
        }));
        return;
      }
      if (criteria.length === 0) {
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: '请至少填写一条验收标准（每行一条）。',
        }));
        return;
      }
      if (cleanedSteps.length === 0 || cleanedSteps.some((s) => s.title.length === 0)) {
        setDraftErrorByProposal((prev) => ({
          ...prev,
          [proposalId]: '请确保每个执行步骤都有清晰的名称。',
        }));
        return;
      }

      setDraftErrorByProposal((prev) => {
        if (!(proposalId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[proposalId];
        return next;
      });

      const gen = connectionGenRef.current;
      const currentToken = token;
      const currentSession = session;

      confirmAbortRef.current?.abort();
      const controller = new AbortController();
      confirmAbortRef.current = controller;
      setConfirmingProposalId(proposalId);

      let frozenSnapshot: PersistedConfirmationSnapshot | null = null;

      try {
        // 1. Server-side deterministic normalization on edited draft.
        const normalized = await normalizeFounderProposalApi(
          currentToken,
          {
            title: trimmedTitle,
            goal: trimmedGoal,
            acceptanceCriteria: criteria,
            ...(draft.orgName !== null ? { orgName: draft.orgName } : {}),
            intensity: draft.intensity,
            steps: cleanedSteps,
          },
          controller.signal,
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }

        // 2. Freeze immutable confirmedPayload + stable keys into sessionStorage BEFORE POST /api/tasks.
        frozenSnapshot = {
          proposalId,
          createKey: `desk-create:${proposalId}`,
          readyKey: `desk-ready:${proposalId}`,
          confirmedPayload: normalized,
          phase: 'creating',
          taskId: null,
          taskVersion: null,
          taskStatus: null,
          lastErrorMessage: null,
          updatedAtIso: new Date().toISOString(),
        };
        persistConfirmSnapshot(frozenSnapshot, currentSession, gen);

        // 3. Create task with stable createKey and immediately persist returned { taskId, version }.
        const created = await createTaskApi(
          currentToken,
          {
            title: normalized.title,
            goal: normalized.goal,
            acceptanceCriteria: normalized.acceptanceCriteria,
            ...(normalized.orgId !== null ? { orgId: normalized.orgId } : {}),
            idempotencyKey: frozenSnapshot.createKey,
            steps: normalized.steps.map((step) => ({
              stepKey: step.stepKey,
              title: step.title,
              executionTier: step.executionTier,
              ...(step.dependsOnStepKeys.length > 0
                ? { dependsOnStepKeys: step.dependsOnStepKeys }
                : {}),
            })),
          },
          controller.signal,
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }

        frozenSnapshot = {
          ...frozenSnapshot,
          phase: 'transitioning',
          taskId: created.taskId,
          taskVersion: created.version,
          taskStatus: created.status,
          lastErrorMessage: null,
          updatedAtIso: new Date().toISOString(),
        };
        persistConfirmSnapshot(frozenSnapshot, currentSession, gen);

        // 4. Transition task to READY with stable readyKey.
        if (created.status !== 'DRAFT') {
          await completeTransitionFromAuthoritativeTask(
            currentToken,
            currentSession,
            gen,
            frozenSnapshot,
            created.taskId,
            controller.signal,
          );
          return;
        }

        const transitioned = await transitionTaskApi(
          currentToken,
          created.taskId,
          'READY',
          created.version,
          {
            idempotencyKey: frozenSnapshot.readyKey,
            reason: '创始人在用户工作台确认并交办任务',
            signal: controller.signal,
          },
        );
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }

        persistConfirmSnapshot(
          {
            ...frozenSnapshot,
            phase: 'dispatched',
            taskId: transitioned.taskId,
            taskVersion: transitioned.version,
            taskStatus: transitioned.status,
            lastErrorMessage: null,
            updatedAtIso: new Date().toISOString(),
          },
          currentSession,
          gen,
        );
        setSelectedTaskId(transitioned.taskId);
        void onRefreshOverview();
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        const message = formatUserFacingError(err);
        if (frozenSnapshot !== null) {
          persistConfirmSnapshot(
            {
              ...frozenSnapshot,
              phase: 'error',
              lastErrorMessage: message,
              updatedAtIso: new Date().toISOString(),
            },
            currentSession,
            gen,
          );
        } else {
          setDraftErrorByProposal((prev) => ({
            ...prev,
            [proposalId]: message,
          }));
        }
      } finally {
        if (confirmAbortRef.current === controller) {
          confirmAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setConfirmingProposalId((curr) => (curr === proposalId ? null : curr));
        }
      }
    },
    [
      completeTransitionFromAuthoritativeTask,
      confirmingProposalId,
      connectionGenRef,
      onRefreshOverview,
      onUnauthorized,
      persistConfirmSnapshot,
      session,
      token,
    ],
  );

  // Recoverable Confirmation Saga — Resume / Retry after network or partial error (F-007)
  const handleResumeConfirmProposal = useCallback(
    async (proposalId: string): Promise<void> => {
      const existing = confirmSnapshotsRef.current[proposalId];
      if (
        existing === undefined ||
        session === null ||
        !session.canUseFounderDesk ||
        confirmingProposalId !== null
      ) {
        return;
      }

      const gen = connectionGenRef.current;
      const currentToken = token;
      const currentSession = session;

      confirmAbortRef.current?.abort();
      const controller = new AbortController();
      confirmAbortRef.current = controller;
      setConfirmingProposalId(proposalId);

      let workingSnapshot: PersistedConfirmationSnapshot = {
        ...existing,
        phase: existing.taskId === null ? 'creating' : 'transitioning',
        lastErrorMessage: null,
        updatedAtIso: new Date().toISOString(),
      };
      persistConfirmSnapshot(workingSnapshot, currentSession, gen);

      try {
        let resolvedTaskId = workingSnapshot.taskId;
        if (resolvedTaskId === null) {
          const payload = workingSnapshot.confirmedPayload;
          const created = await createTaskApi(
            currentToken,
            {
              title: payload.title,
              goal: payload.goal,
              acceptanceCriteria: payload.acceptanceCriteria,
              ...(payload.orgId !== null ? { orgId: payload.orgId } : {}),
              idempotencyKey: workingSnapshot.createKey,
              steps: payload.steps.map((step) => ({
                stepKey: step.stepKey,
                title: step.title,
                executionTier: step.executionTier,
                ...(step.dependsOnStepKeys.length > 0
                  ? { dependsOnStepKeys: step.dependsOnStepKeys }
                  : {}),
              })),
            },
            controller.signal,
          );
          if (gen !== connectionGenRef.current || controller.signal.aborted) {
            return;
          }
          resolvedTaskId = created.taskId;
          workingSnapshot = {
            ...workingSnapshot,
            phase: 'transitioning',
            taskId: created.taskId,
            taskVersion: created.version,
            taskStatus: created.status,
            lastErrorMessage: null,
            updatedAtIso: new Date().toISOString(),
          };
          persistConfirmSnapshot(workingSnapshot, currentSession, gen);
        }

        await completeTransitionFromAuthoritativeTask(
          currentToken,
          currentSession,
          gen,
          workingSnapshot,
          resolvedTaskId,
          controller.signal,
        );
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        persistConfirmSnapshot(
          {
            ...workingSnapshot,
            phase: 'error',
            lastErrorMessage: formatUserFacingError(err),
            updatedAtIso: new Date().toISOString(),
          },
          currentSession,
          gen,
        );
      } finally {
        if (confirmAbortRef.current === controller) {
          confirmAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setConfirmingProposalId((curr) => (curr === proposalId ? null : curr));
        }
      }
    },
    [
      completeTransitionFromAuthoritativeTask,
      confirmingProposalId,
      connectionGenRef,
      onUnauthorized,
      persistConfirmSnapshot,
      session,
      token,
    ],
  );

  // Per-step review action bound to expectedResultId (F-008, F-009)
  const handleVerifyStep = useCallback(
    async (
      taskId: string,
      step: TaskDeliverableStepUserDto,
      verdict: 'PASS' | 'RETRY' | 'FAIL',
    ): Promise<void> => {
      if (verifyingStepId !== null || taskActionBusyId !== null) {
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;

      actionAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;
      setVerifyingStepId(step.stepId);

      const resultSuffix = step.resultId ?? step.stepId;
      const evidenceRef = `founder-desk:${verdict.toLowerCase()}:${resultSuffix}`;
      const trimmedNotes = (reviewNotesByStepIdRef.current[step.stepId] ?? '').trim();

      try {
        await verifyStepApi(currentToken, step.stepId, verdict, evidenceRef, {
          ...(step.resultId !== null ? { expectedResultId: step.resultId } : {}),
          ...(trimmedNotes.length > 0 ? { notes: trimmedNotes } : {}),
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        setReviewNotesByStepId((prev) => {
          if (!(step.stepId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[step.stepId];
          return next;
        });
        if (focusedReviewRef.current?.stepId === step.stepId) {
          setFocusedReview(null);
        }
        const okMessage =
          verdict === 'PASS'
            ? trimmedNotes.length > 0
              ? '已附说明确认该步骤验收通过。'
              : '已确认该步骤验收通过。'
            : verdict === 'RETRY'
              ? trimmedNotes.length > 0
                ? '已将修改意见发给 AI，正在按你的要求重新调整...'
                : '已退回该步骤重新处理。'
              : '已将该步骤标记为失败。';
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'info', text: okMessage },
        }));
        await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        if (err instanceof OpcApiError && err.status === 409 && err.code === 'CONFLICT_CAS') {
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: { tone: 'warn', text: '交付结果已更新，请先查看最新内容再确认。' },
          }));
          await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (actionAbortRef.current === controller) {
          actionAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setVerifyingStepId((curr) => (curr === step.stepId ? null : curr));
        }
      }
    },
    [
      connectionGenRef,
      loadTaskDeliverables,
      onRefreshOverview,
      onUnauthorized,
      taskActionBusyId,
      token,
      verifyingStepId,
    ],
  );

  // Task-level transition: Start (READY), Complete (COMPLETED), Terminate (FAILED)
  const handleTaskTransition = useCallback(
    async (
      taskId: string,
      targetStatus: 'READY' | 'COMPLETED' | 'FAILED',
      expectedVersion: number,
    ): Promise<void> => {
      if (taskActionBusyId !== null || verifyingStepId !== null) {
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;

      actionAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;
      setTaskActionBusyId(taskId);

      const reason =
        targetStatus === 'READY'
          ? '创始人在用户工作台启动任务'
          : targetStatus === 'COMPLETED'
            ? '创始人在用户工作台确认结案'
            : '创始人在用户工作台终止任务';

      try {
        await transitionTaskApi(currentToken, taskId, targetStatus, expectedVersion, {
          reason,
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        const okMessage =
          targetStatus === 'READY'
            ? '任务已派发，等待 AI 接单执行。'
            : targetStatus === 'COMPLETED'
              ? '任务已确认结案。'
              : '任务已终止。';
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'info', text: okMessage },
        }));
        await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        if (err instanceof OpcApiError && err.status === 409 && err.code === 'CONFLICT_CAS') {
          setTaskNoticeByTask((prev) => ({
            ...prev,
            [taskId]: { tone: 'warn', text: '任务状态刚刚发生了变化，已为你刷新最新进度。' },
          }));
          await Promise.all([loadTaskDeliverables(taskId, true), onRefreshOverview()]);
          return;
        }
        setTaskNoticeByTask((prev) => ({
          ...prev,
          [taskId]: { tone: 'warn', text: formatUserFacingError(err) },
        }));
      } finally {
        if (actionAbortRef.current === controller) {
          actionAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setTaskActionBusyId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [
      connectionGenRef,
      loadTaskDeliverables,
      onRefreshOverview,
      onUnauthorized,
      taskActionBusyId,
      token,
      verifyingStepId,
    ],
  );

  // High-risk approval via opaque server reviewRef (F-013)
  const handleApproveDecision = useCallback(
    async (item: PendingApprovalDto): Promise<void> => {
      if (approvingId !== null) {
        return;
      }
      if (item.reviewRef === undefined || item.reviewRef.trim().length === 0) {
        setApprovalFeedback({
          tone: 'warn',
          text: '当前审批信息不完整，请刷新页面后重试。',
        });
        return;
      }
      const gen = connectionGenRef.current;
      const currentToken = token;

      actionAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;
      setApprovingId(item.approvalId);
      setApprovalFeedback(null);

      try {
        await approvePendingActionByReviewRef(currentToken, item.approvalId, item.reviewRef, {
          reason: '创始人在用户工作台同意执行',
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (gen !== connectionGenRef.current || controller.signal.aborted) {
          return;
        }
        setApprovalFeedback({ tone: 'info', text: '已同意执行该项待决策操作。' });
        await onRefreshOverview();
      } catch (err: unknown) {
        if (gen !== connectionGenRef.current || controller.signal.aborted || isAbortException(err)) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          onUnauthorized(gen);
          return;
        }
        if (err instanceof OpcApiError && err.status === 409 && err.code === 'CONFLICT_CAS') {
          setApprovalFeedback({
            tone: 'warn',
            text: '该审批请求内容已变更或已过期，已为你刷新最新列表。',
          });
          await onRefreshOverview();
          return;
        }
        setApprovalFeedback({ tone: 'warn', text: formatUserFacingError(err) });
      } finally {
        if (actionAbortRef.current === controller) {
          actionAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setApprovingId((curr) => (curr === item.approvalId ? null : curr));
        }
      }
    },
    [approvingId, connectionGenRef, onRefreshOverview, onUnauthorized, token],
  );

  const canUseDesk = session?.canUseFounderDesk ?? false;

  const lastAssistantTurnId = useMemo(() => {
    for (let i = chatTurns.length - 1; i >= 0; i -= 1) {
      const turn = chatTurns[i];
      if (turn !== undefined && turn.role === 'assistant') {
        return turn.id;
      }
    }
    return null;
  }, [chatTurns]);

  return (
    <div className="founder-workspace">
      {/* Left Pane: 需求对话台 */}
      <section className="panel founder-desk-pane" aria-label="需求对话台">
        <div className="founder-pane-header">
          <div>
            <h2 className="founder-pane-title">需求与进度对话</h2>
            <div className="founder-pane-subtitle">
              用自然语言描述目标，确认方案后再交办执行
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={handleStartNewConversation}
            disabled={sendingChat && chatTurns.length === 0}
          >
            开启新对话
          </button>
        </div>

        {session !== null && !session.canUseFounderDesk && (
          <div className="banner-warn" role="status">
            当前账号为只读查看权限，暂无法通过对话交办新任务。你仍可在右侧查看任务进度与交付成果。
          </div>
        )}

        {companyStopped && (
          <div className="banner-warn" role="status">
            公司当前处于暂停状态，期间仍可查询历史进展，但暂无法交办新任务或审批执行。
          </div>
        )}

        <div className="founder-chat-thread" ref={chatScrollRef}>
          {chatTurns.length === 0 ? (
            <div className="founder-chat-welcome">
              <div className="founder-welcome-heading">今天想推进哪件事？</div>
              <p className="founder-welcome-copy">
                你可以直接用业务语言说明想法，我会帮你梳理目标、验收标准和执行步骤，并在你亲自确认后正式交办；也可以随时问我当前任务进展或有哪些成果正在等你验收。
              </p>
              <div className="founder-starter-chips">
                {QUICK_STARTERS.map((starter) => (
                  <button
                    key={starter}
                    type="button"
                    className="founder-chip"
                    disabled={!canUseDesk || sendingChat}
                    onClick={() => void handleSendChat(starter)}
                  >
                    {starter}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            chatTurns.map((turn) => {
              const snapshot =
                turn.proposalId !== undefined ? confirmSnapshots[turn.proposalId] : undefined;
              const liveLinkedTask =
                snapshot?.taskId !== null && snapshot?.taskId !== undefined
                  ? tasksById.get(snapshot.taskId)
                  : undefined;
              const draftError =
                turn.proposalId !== undefined ? draftErrorByProposal[turn.proposalId] : undefined;

              let fillReviewTarget: {
                readonly taskId: string;
                readonly stepId: string;
                readonly stepTitle: string;
              } | null = null;
              if (turn.role === 'assistant' && turn.content.trim().length > 0) {
                if (turn.focusTaskId !== undefined && turn.focusStepId !== undefined) {
                  const focusedTask = tasksById.get(turn.focusTaskId);
                  const focusedStep = focusedTask?.steps.find(
                    (s) => s.stepId === turn.focusStepId,
                  );
                  if (
                    focusedReview?.stepId === turn.focusStepId ||
                    focusedStep?.status === 'VERIFYING'
                  ) {
                    fillReviewTarget = {
                      taskId: turn.focusTaskId,
                      stepId: turn.focusStepId,
                      stepTitle:
                        turn.focusStepTitle ??
                        focusedStep?.title ??
                        focusedReview?.stepTitle ??
                        '当前步骤',
                    };
                  }
                }
                if (
                  fillReviewTarget === null &&
                  turn.referencedTasks !== undefined &&
                  turn.referencedTasks.length > 0
                ) {
                  for (const refTask of turn.referencedTasks) {
                    const liveTask = tasksById.get(refTask.taskId);
                    const pendingStep = liveTask?.steps.find((s) => s.status === 'VERIFYING');
                    if (pendingStep !== undefined) {
                      fillReviewTarget = {
                        taskId: refTask.taskId,
                        stepId: pendingStep.stepId,
                        stepTitle: pendingStep.title,
                      };
                      break;
                    }
                  }
                }
                if (
                  fillReviewTarget === null &&
                  focusedReview !== null &&
                  turn.id === lastAssistantTurnId
                ) {
                  fillReviewTarget = {
                    taskId: focusedReview.taskId,
                    stepId: focusedReview.stepId,
                    stepTitle: focusedReview.stepTitle,
                  };
                }
              }

              return (
                <div
                  key={turn.id}
                  className={`founder-bubble ${
                    turn.role === 'user' ? 'founder-bubble-user' : 'founder-bubble-assistant'
                  }`}
                >
                  <div className="founder-bubble-meta">
                    <span>{turn.role === 'user' ? '我' : '业务助理'}</span>
                    <span>{formatChineseTime(turn.createdAtIso)}</span>
                  </div>
                  {turn.role === 'assistant' ? (
                    <div className="founder-bubble-md">
                      <MarkdownView content={turn.content} />
                    </div>
                  ) : (
                    <div className="founder-bubble-text">{turn.content}</div>
                  )}

                  {fillReviewTarget !== null && (
                    <div className="founder-bubble-actions">
                      <button
                        type="button"
                        className="btn btn-sm founder-fill-notes-btn"
                        onClick={() => {
                          if (fillReviewTarget !== null) {
                            handleFillReviewNotesFromTurn(turn, fillReviewTarget);
                          }
                        }}
                      >
                        {filledFeedbackTurnId === turn.id
                          ? '已填入修改意见'
                          : '一键填入修改意见'}
                      </button>
                      <span className="founder-hint-muted">
                        填入「{fillReviewTarget.stepTitle}」的验收意见框
                      </span>
                    </div>
                  )}

                  {turn.degraded && (
                    <div className="founder-degraded-note">
                      当前为基础汇总模式，以上为最新任务状态整理。
                    </div>
                  )}

                  {turn.followUpQuestions !== undefined && turn.followUpQuestions.length > 0 && (
                    <div className="founder-followup-block">
                      <div className="founder-sub-label">可点击快速补充说明：</div>
                      <div className="founder-starter-chips">
                        {turn.followUpQuestions.map((question, idx) => (
                          <button
                            key={`${turn.id}-q-${idx}`}
                            type="button"
                            className="founder-chip founder-chip-followup"
                            disabled={!canUseDesk || sendingChat}
                            onClick={() => handleFollowUpChipClick(question)}
                          >
                            {question}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {turn.referencedTasks !== undefined && turn.referencedTasks.length > 0 && (
                    <div className="founder-ref-tasks">
                      <div className="founder-sub-label">相关任务（点击查看交付详情）：</div>
                      <div className="founder-ref-list">
                        {turn.referencedTasks.map((refTask) => (
                          <button
                            key={refTask.taskId}
                            type="button"
                            className="founder-ref-badge"
                            onClick={() => handleSelectTask(refTask.taskId)}
                          >
                            <span className="founder-ref-title">{refTask.title}</span>
                            <span
                              className={`pill ${mapReferencedStatusPill(refTask.status)}`}
                            >
                              {refTask.businessStatus}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {turn.proposalId !== undefined && turn.draft !== undefined && (
                    <div className="founder-proposal-card">
                      <div className="founder-proposal-header">
                        <span className="founder-proposal-badge">需求确认卡</span>
                        {snapshot !== undefined && snapshot.phase === 'dispatched' && (
                          <span
                            className={`pill ${
                              liveLinkedTask !== undefined
                                ? getTaskBusinessBadge(liveLinkedTask).pillClass
                                : getDispatchedCardBadge(snapshot.taskStatus).pillClass
                            }`}
                          >
                            {liveLinkedTask !== undefined
                              ? liveLinkedTask.status === 'READY'
                                ? '已派发，等待 AI 接单'
                                : getTaskBusinessBadge(liveLinkedTask).label
                              : getDispatchedCardBadge(snapshot.taskStatus).label}
                          </span>
                        )}
                        {snapshot !== undefined &&
                          (snapshot.phase === 'creating' ||
                            snapshot.phase === 'transitioning') && (
                            <span className="pill pill-sky">正在交办...</span>
                          )}
                        {snapshot !== undefined && snapshot.phase === 'error' && (
                          <span className="pill pill-amber">派发待继续</span>
                        )}
                      </div>

                      {snapshot !== undefined ? (
                        <div className="founder-proposal-locked">
                          <div className="founder-locked-row">
                            <span className="founder-locked-label">任务名称</span>
                            <strong>{snapshot.confirmedPayload.title}</strong>
                          </div>
                          <div className="founder-locked-row">
                            <span className="founder-locked-label">核心目标</span>
                            <div>{snapshot.confirmedPayload.goal}</div>
                          </div>
                          <div className="founder-locked-row">
                            <span className="founder-locked-label">执行强度</span>
                            <span>{INTENSITY_LABELS[snapshot.confirmedPayload.intensity]}</span>
                          </div>
                          {snapshot.confirmedPayload.acceptanceCriteria.length > 0 && (
                            <div className="founder-locked-row">
                              <span className="founder-locked-label">验收标准</span>
                              <ul className="founder-criteria-list">
                                {snapshot.confirmedPayload.acceptanceCriteria.map((item, idx) => (
                                  <li key={`${snapshot.proposalId}-ac-${idx}`}>{item}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                          <div className="founder-locked-row">
                            <span className="founder-locked-label">执行步骤</span>
                            <ol className="founder-step-preview-list">
                              {snapshot.confirmedPayload.steps.map((step, idx) => (
                                <li key={`${snapshot.proposalId}-step-${idx}`}>{step.title}</li>
                              ))}
                            </ol>
                          </div>

                          {snapshot.lastErrorMessage !== null && (
                            <div className="banner-warn">{snapshot.lastErrorMessage}</div>
                          )}

                          <div className="founder-proposal-actions">
                            {snapshot.phase === 'dispatched' && snapshot.taskId !== null && (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={() => {
                                  if (snapshot.taskId !== null) {
                                    handleSelectTask(snapshot.taskId);
                                  }
                                }}
                              >
                                查看任务详情
                              </button>
                            )}
                            {snapshot.phase === 'error' && (
                              <button
                                type="button"
                                className="btn btn-primary"
                                disabled={
                                  confirmingProposalId !== null || companyStopped || !canUseDesk
                                }
                                onClick={() =>
                                  void handleResumeConfirmProposal(snapshot.proposalId)
                                }
                              >
                                {confirmingProposalId === snapshot.proposalId
                                  ? '正在核对并派发...'
                                  : '继续完成派发'}
                              </button>
                            )}
                            {(snapshot.phase === 'creating' ||
                              snapshot.phase === 'transitioning') && (
                              <button type="button" className="btn btn-primary" disabled>
                                正在交办任务...
                              </button>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="founder-proposal-editor">
                          <label className="founder-form-field">
                            <span>任务名称</span>
                            <input
                              type="text"
                              value={turn.draft.title}
                              disabled={confirmingProposalId !== null || !canUseDesk}
                              onChange={(e) =>
                                updateProposalDraft(turn.id, (curr) => ({
                                  ...curr,
                                  title: e.target.value,
                                }))
                              }
                            />
                          </label>

                          <label className="founder-form-field">
                            <span>核心目标</span>
                            <textarea
                              rows={2}
                              value={turn.draft.goal}
                              disabled={confirmingProposalId !== null || !canUseDesk}
                              onChange={(e) =>
                                updateProposalDraft(turn.id, (curr) => ({
                                  ...curr,
                                  goal: e.target.value,
                                }))
                              }
                            />
                          </label>

                          <label className="founder-form-field">
                            <span>验收标准（每行一条）</span>
                            <textarea
                              rows={3}
                              value={turn.draft.acceptanceCriteriaText}
                              disabled={confirmingProposalId !== null || !canUseDesk}
                              onChange={(e) =>
                                updateProposalDraft(turn.id, (curr) => ({
                                  ...curr,
                                  acceptanceCriteriaText: e.target.value,
                                }))
                              }
                            />
                          </label>

                          <label className="founder-form-field founder-form-field-compact">
                            <span>执行强度</span>
                            <select
                              value={turn.draft.intensity}
                              disabled={confirmingProposalId !== null || !canUseDesk}
                              onChange={(e) => {
                                const nextIntensity = e.target.value as ProposalIntensity;
                                updateProposalDraft(turn.id, (curr) => ({
                                  ...curr,
                                  intensity: nextIntensity,
                                  steps: curr.steps.map((step) =>
                                    step.intensity === undefined ||
                                    step.intensity === curr.intensity
                                      ? { ...step, intensity: nextIntensity }
                                      : step,
                                  ),
                                }));
                              }}
                            >
                              <option value="light">轻量快速</option>
                              <option value="standard">标准均衡</option>
                              <option value="deep">深度分析</option>
                            </select>
                          </label>

                          <div className="founder-form-field">
                            <div className="founder-steps-header">
                              <span>执行步骤</span>
                              {turn.draft.steps.length < 5 && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={confirmingProposalId !== null || !canUseDesk}
                                  onClick={() =>
                                    updateProposalDraft(turn.id, (curr) => ({
                                      ...curr,
                                      steps: [
                                        ...curr.steps,
                                        {
                                          title: '',
                                          intensity: curr.intensity,
                                          dependsOnStepIndexes:
                                            curr.steps.length > 0 ? [curr.steps.length - 1] : [],
                                        },
                                      ],
                                    }))
                                  }
                                >
                                  + 添加步骤
                                </button>
                              )}
                            </div>

                            <div className="founder-step-inputs">
                              {turn.draft.steps.map((step, stepIndex) => (
                                <div key={`${turn.id}-edit-step-${stepIndex}`} className="founder-step-input-row">
                                  <span className="founder-step-num">{stepIndex + 1}</span>
                                  <input
                                    type="text"
                                    placeholder={`步骤 ${stepIndex + 1} 内容`}
                                    value={step.title}
                                    disabled={confirmingProposalId !== null || !canUseDesk}
                                    onChange={(e) =>
                                      updateProposalDraft(turn.id, (curr) => ({
                                        ...curr,
                                        steps: curr.steps.map((s, i) =>
                                          i === stepIndex ? { ...s, title: e.target.value } : s,
                                        ),
                                      }))
                                    }
                                  />
                                  {turn.draft !== undefined && turn.draft.steps.length > 1 && (
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      disabled={confirmingProposalId !== null || !canUseDesk}
                                      onClick={() =>
                                        updateProposalDraft(turn.id, (curr) => {
                                          const remaining = curr.steps
                                            .filter((_, i) => i !== stepIndex)
                                            .map((s) => ({
                                              ...s,
                                              dependsOnStepIndexes: s.dependsOnStepIndexes
                                                .filter((dep) => dep !== stepIndex)
                                                .map((dep) => (dep > stepIndex ? dep - 1 : dep)),
                                            }));
                                          return {
                                            ...curr,
                                            steps: remaining,
                                          };
                                        })
                                      }
                                    >
                                      删除
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>

                          {draftError !== undefined && (
                            <div className="banner-warn">{draftError}</div>
                          )}

                          <div className="founder-proposal-actions">
                            <button
                              type="button"
                              className="btn btn-emerald"
                              disabled={
                                confirmingProposalId !== null || companyStopped || !canUseDesk
                              }
                              onClick={() => void handleConfirmProposal(turn)}
                            >
                              {confirmingProposalId === turn.proposalId
                                ? '正在交办...'
                                : '确认并交办'}
                            </button>
                            {companyStopped && (
                              <span className="founder-hint-muted">
                                公司暂停期间暂不可交办新任务
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}

          {sendingChat && (
            <div className="founder-bubble founder-bubble-assistant founder-bubble-typing">
              <div className="founder-bubble-meta">
                <span>业务助理</span>
              </div>
              <div className="founder-bubble-text">正在整理思路与最新任务信息...</div>
            </div>
          )}
        </div>

        {chatError !== null && (
          <div className="banner-warn founder-chat-error" role="alert">
            <span>{chatError}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setChatError(null)}
            >
              知道了
            </button>
          </div>
        )}

        {focusedReview !== null && (
          <div className="founder-focus-banner" role="status">
            <span className="founder-focus-banner-text">
              正在讨论调整：《{focusedReview.taskTitle}》· {focusedReview.stepTitle}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setFocusedReview(null)}
            >
              退出讨论
            </button>
          </div>
        )}

        <form
          className="founder-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSendChat(composerText);
          }}
        >
          <textarea
            ref={composerInputRef}
            className="founder-composer-input"
            rows={2}
            placeholder={
              !canUseDesk
                ? '当前账号暂不支持发起对话交办'
                : focusedReview !== null
                  ? `就「${focusedReview.stepTitle}」说出你希望如何修改或补充，我将帮你梳理具体调整意见...（Enter 发送）`
                  : '输入你想交办的业务目标，或询问任意任务进度与待验收成果...（Enter 发送，Shift+Enter 换行）'
            }
            value={composerText}
            disabled={!canUseDesk || sendingChat}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={handleComposerKeyDown}
          />
          <div className="founder-composer-bar">
            <label className="founder-intensity-picker">
              <span>默认强度</span>
              <select
                value={preferredIntensity}
                disabled={!canUseDesk || sendingChat}
                onChange={(e) => setPreferredIntensity(e.target.value as ProposalIntensity)}
              >
                <option value="light">轻量快速</option>
                <option value="standard">标准均衡</option>
                <option value="deep">深度分析</option>
              </select>
            </label>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!canUseDesk || sendingChat || composerText.trim().length === 0}
            >
              {sendingChat ? '发送中...' : '发送'}
            </button>
          </div>
        </form>
      </section>

      {/* Right Pane: 我的任务与交付成果 */}
      <section className="founder-tasks-pane" aria-label="我的任务与交付成果">
        {/* 3 KPI Summary Cards */}
        <div className="founder-kpi-grid">
          <button
            type="button"
            className={`founder-kpi-card ${taskFilter === 'review' ? 'founder-kpi-active' : ''}`}
            onClick={() => setTaskFilter((prev) => (prev === 'review' ? 'all' : 'review'))}
          >
            <span className="founder-kpi-label">待你验收</span>
            <span
              className={`founder-kpi-value ${kpiCounts.pendingReview > 0 ? 'founder-kpi-amber' : ''}`}
            >
              {kpiCounts.pendingReview}
            </span>
          </button>

          <button
            type="button"
            className={`founder-kpi-card ${taskFilter === 'active' ? 'founder-kpi-active' : ''}`}
            onClick={() => setTaskFilter((prev) => (prev === 'active' ? 'all' : 'active'))}
          >
            <span className="founder-kpi-label">处理中</span>
            <span className="founder-kpi-value founder-kpi-sky">{kpiCounts.inProgress}</span>
          </button>

          <button
            type="button"
            className={`founder-kpi-card ${taskFilter === 'completed' ? 'founder-kpi-active' : ''}`}
            onClick={() => setTaskFilter((prev) => (prev === 'completed' ? 'all' : 'completed'))}
          >
            <span className="founder-kpi-label">已完成</span>
            <span className="founder-kpi-value founder-kpi-emerald">{kpiCounts.completed}</span>
          </button>
        </div>

        {/* Conditional High-Risk Approvals Block (待你拍板) */}
        {approvals.length > 0 && (
          <div className="panel founder-approvals-panel">
            <div className="founder-pane-header">
              <h2 className="founder-pane-title">待你拍板</h2>
              <span className="pill pill-amber">{approvals.length} 项待确认</span>
            </div>

            {approvalFeedback !== null && (
              <div
                className={approvalFeedback.tone === 'info' ? 'banner-info' : 'banner-warn'}
                style={{ marginBottom: '10px' }}
              >
                {approvalFeedback.text}
              </div>
            )}

            <div className="founder-approval-list">
              {approvals.map((item) => (
                <div key={item.approvalId} className="founder-approval-item">
                  <div className="founder-approval-copy">
                    <div className="founder-approval-summary">
                      {item.businessSummary !== undefined && item.businessSummary.trim().length > 0
                        ? item.businessSummary
                        : '待确认的高风险操作'}
                    </div>
                    <div className="founder-approval-meta">
                      有效期至 {formatChineseTime(item.expiresAt)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-emerald btn-sm"
                    disabled={approvingId !== null || companyStopped}
                    onClick={() => void handleApproveDecision(item)}
                  >
                    {approvingId === item.approvalId ? '提交中...' : '同意执行'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Business Task List & Deliverable Reader */}
        <div className="panel founder-task-list-panel">
          <div className="founder-pane-header">
            <div>
              <h2 className="founder-pane-title">我的任务与交付成果</h2>
              <div className="founder-pane-subtitle">
                点击任务展开查看交付正文与验收操作
              </div>
            </div>
            {taskFilter !== 'all' && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setTaskFilter('all')}
              >
                显示全部 ({tasks.length})
              </button>
            )}
          </div>

          {filteredTasks.length === 0 ? (
            <div className="empty-state">
              {tasks.length === 0
                ? '还没有交办任何任务，可以在左侧对话台直接说明你的第一个需求。'
                : '当前筛选条件下暂无任务。'}
            </div>
          ) : (
            <div className="founder-task-cards">
              {filteredTasks.map((task) => {
                const isExpanded = selectedTaskId === task.taskId;
                const badge = getTaskBusinessBadge(task);
                const completedSteps = task.steps.filter((s) => s.status === 'SUCCEEDED').length;
                const deliverables = deliverablesByTask[task.taskId];
                const isLoadingDeliverables =
                  loadingDeliverableTaskId === task.taskId && deliverables === undefined;
                const deliverableError = deliverableErrorByTask[task.taskId];
                const taskNotice = taskNoticeByTask[task.taskId];

                return (
                  <article
                    key={task.taskId}
                    className={`founder-task-card ${
                      isExpanded ? 'founder-task-card-expanded' : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="founder-task-card-trigger"
                      aria-expanded={isExpanded}
                      onClick={() => handleToggleTaskCard(task.taskId)}
                    >
                      <div className="founder-task-card-top">
                        <span className="founder-task-title">{task.title}</span>
                        <span className={`pill ${badge.pillClass}`}>{badge.label}</span>
                      </div>
                      <div className="founder-task-meta">
                        <span>
                          进度：{completedSteps}/{task.steps.length} 步完成
                        </span>
                        <span>更新于 {formatChineseTime(task.updatedAt)}</span>
                      </div>
                    </button>

                    {isExpanded && (
                      <div className="founder-task-detail">
                        {taskNotice !== undefined && (
                          <div
                            className={
                              taskNotice.tone === 'info' ? 'banner-info' : 'banner-warn'
                            }
                          >
                            {taskNotice.text}
                          </div>
                        )}

                        {deliverableError !== undefined && (
                          <div className="banner-warn">{deliverableError}</div>
                        )}

                        {isLoadingDeliverables ? (
                          <div className="empty-state">正在加载任务详情与交付成果...</div>
                        ) : deliverables !== undefined ? (
                          <>
                            {deliverables.goal.trim().length > 0 && (
                              <div className="founder-detail-section">
                                <div className="founder-detail-label">核心目标</div>
                                <div className="founder-detail-text">{deliverables.goal}</div>
                              </div>
                            )}

                            {deliverables.acceptanceCriteria.length > 0 && (
                              <div className="founder-detail-section">
                                <div className="founder-detail-label">验收标准</div>
                                <ul className="founder-criteria-list">
                                  {deliverables.acceptanceCriteria.map((criterion, idx) => (
                                    <li key={`${task.taskId}-ac-${idx}`}>{criterion}</li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            {deliverables.waitingReason !== null &&
                            deliverables.waitingReason.trim().length > 0 ? (
                              <div className="banner-info">{deliverables.waitingReason}</div>
                            ) : deliverables.status === 'READY' ? (
                              <div className="banner-info">
                                已派发，正在等待 AI 接单开始处理。
                              </div>
                            ) : null}

                            <div className="founder-step-deliverables">
                              {deliverables.steps.map((step, index) => {
                                const stepBadge = getStepBusinessBadge(step);
                                const isStepBusy = verifyingStepId === step.stepId;
                                const stepNotes = reviewNotesByStepId[step.stepId] ?? '';
                                const hasStepNotes = stepNotes.trim().length > 0;
                                const isFocusedForDiscussion =
                                  focusedReview?.stepId === step.stepId;
                                const reviewActionDisabled =
                                  verifyingStepId !== null ||
                                  taskActionBusyId !== null ||
                                  companyStopped;

                                return (
                                  <div key={step.stepId} className="founder-deliverable-card">
                                    <div className="founder-deliverable-head">
                                      <div className="founder-deliverable-title">
                                        <span className="founder-step-num">{index + 1}</span>
                                        <strong>{step.title}</strong>
                                      </div>
                                      <span className={`pill ${stepBadge.pillClass}`}>
                                        {stepBadge.label}
                                      </span>
                                    </div>

                                    {step.submittedAtIso !== null && (
                                      <div className="founder-deliverable-time">
                                        交付时间：{formatChineseTime(step.submittedAtIso)}
                                      </div>
                                    )}

                                    {step.summary !== null && step.summary.trim().length > 0 && (
                                      <div className="founder-deliverable-summary">
                                        <div className="founder-detail-label">成果摘要</div>
                                        <MarkdownView
                                          content={step.summary}
                                          className="md-view-compact"
                                        />
                                      </div>
                                    )}

                                    {step.deliverableText !== null &&
                                    step.deliverableText.trim().length > 0 ? (
                                      <div className="founder-deliverable-reader">
                                        <div className="founder-detail-label">交付正文</div>
                                        <div className="founder-prose-box">
                                          <MarkdownView content={step.deliverableText} />
                                        </div>
                                        {step.deliverableTruncated && (
                                          <div className="founder-hint-muted">
                                            内容较长，以上已展示核心正文片段。
                                          </div>
                                        )}
                                      </div>
                                    ) : step.deliverableUnavailableReason !== null ? (
                                      <div className="founder-hint-muted">
                                        {formatUnavailableDeliverableMessage(
                                          step.deliverableUnavailableReason,
                                        )}
                                      </div>
                                    ) : step.reviewStatus === 'NONE' ? (
                                      <div className="founder-hint-muted">
                                        暂未生成交付成果，完成后将自动展示在这里。
                                      </div>
                                    ) : null}

                                    {step.verificationNotes !== undefined &&
                                      step.verificationNotes !== null &&
                                      step.verificationNotes.trim().length > 0 && (
                                        <div className="founder-prior-notes">
                                          <div className="founder-detail-label">
                                            你的上次备注 / 修改意见
                                          </div>
                                          <div className="founder-prior-notes-text">
                                            {step.verificationNotes}
                                          </div>
                                        </div>
                                      )}

                                    {/* Per-Step Interactive Review Intervention (F-008, F-009) */}
                                    {step.reviewStatus === 'PENDING_REVIEW' && (
                                      <div className="founder-review-intervention">
                                        <label className="founder-review-field">
                                          <span className="founder-review-field-label">
                                            介入调整 / 补充说明
                                          </span>
                                          <textarea
                                            className="founder-review-textarea"
                                            rows={3}
                                            value={stepNotes}
                                            disabled={reviewActionDisabled}
                                            placeholder="可输入修改意见（如：指定平台与运营主题、去掉占位符、调整语气），或填写你已手动完成的外部操作回执..."
                                            onChange={(e) => {
                                              const nextVal = e.target.value;
                                              setReviewNotesByStepId((prev) => ({
                                                ...prev,
                                                [step.stepId]: nextVal,
                                              }));
                                            }}
                                          />
                                        </label>

                                        <div className="founder-step-actions">
                                          <button
                                            type="button"
                                            className="btn btn-emerald btn-sm"
                                            disabled={reviewActionDisabled}
                                            onClick={() =>
                                              void handleVerifyStep(task.taskId, step, 'PASS')
                                            }
                                          >
                                            {isStepBusy
                                              ? '提交中...'
                                              : hasStepNotes
                                                ? '附说明验收通过'
                                                : '确认验收通过'}
                                          </button>

                                          {step.canRetry && (
                                            <button
                                              type="button"
                                              className="btn btn-primary btn-sm"
                                              disabled={reviewActionDisabled}
                                              onClick={() =>
                                                void handleVerifyStep(task.taskId, step, 'RETRY')
                                              }
                                            >
                                              按意见调整重做
                                            </button>
                                          )}

                                          {step.retriesExhausted && (
                                            <button
                                              type="button"
                                              className="btn btn-danger btn-sm"
                                              disabled={reviewActionDisabled}
                                              onClick={() =>
                                                void handleVerifyStep(task.taskId, step, 'FAIL')
                                              }
                                            >
                                              标记失败
                                            </button>
                                          )}

                                          <button
                                            type="button"
                                            className={`btn btn-sm ${
                                              isFocusedForDiscussion
                                                ? 'founder-discuss-btn-active'
                                                : ''
                                            }`}
                                            disabled={!canUseDesk}
                                            onClick={() =>
                                              handleStartReviewDiscussion(task, step)
                                            }
                                          >
                                            {isFocusedForDiscussion
                                              ? '正在对话讨论中'
                                              : '在对话中讨论调整'}
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>

                            {/* Task-Level Action Footer */}
                            <div className="founder-task-actions">
                              {deliverables.status === 'DRAFT' && (
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={
                                    taskActionBusyId !== null ||
                                    verifyingStepId !== null ||
                                    companyStopped
                                  }
                                  onClick={() =>
                                    void handleTaskTransition(
                                      deliverables.taskId,
                                      'READY',
                                      deliverables.version,
                                    )
                                  }
                                >
                                  {taskActionBusyId === deliverables.taskId
                                    ? '启动中...'
                                    : '开始执行'}
                                </button>
                              )}

                              {deliverables.canCompleteTask && (
                                <button
                                  type="button"
                                  className="btn btn-emerald btn-sm"
                                  disabled={
                                    taskActionBusyId !== null ||
                                    verifyingStepId !== null ||
                                    companyStopped
                                  }
                                  onClick={() =>
                                    void handleTaskTransition(
                                      deliverables.taskId,
                                      'COMPLETED',
                                      deliverables.version,
                                    )
                                  }
                                >
                                  {taskActionBusyId === deliverables.taskId
                                    ? '提交中...'
                                    : '确认结案'}
                                </button>
                              )}

                              {deliverables.hasFailedSteps &&
                                (deliverables.status === 'ACTIVE' ||
                                  deliverables.status === 'VERIFYING') && (
                                  <button
                                    type="button"
                                    className="btn btn-danger btn-sm"
                                    disabled={
                                      taskActionBusyId !== null ||
                                      verifyingStepId !== null ||
                                      companyStopped
                                    }
                                    onClick={() =>
                                      void handleTaskTransition(
                                        deliverables.taskId,
                                        'FAILED',
                                        deliverables.version,
                                      )
                                    }
                                  >
                                    {taskActionBusyId === deliverables.taskId
                                      ? '处理中...'
                                      : '终止任务'}
                                  </button>
                                )}

                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={loadingDeliverableTaskId === task.taskId}
                                onClick={() => void loadTaskDeliverables(task.taskId, false)}
                              >
                                刷新成果
                              </button>
                            </div>
                          </>
                        ) : null}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
