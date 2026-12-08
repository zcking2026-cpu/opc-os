import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  createOrOpenFounderThreadApi,
  formatUserFacingError,
  listFounderThreadsApi,
  newIdempotencyKey,
  OpcApiError,
  uploadFounderAttachmentApi,
  type MediaAttachmentPublicDto,
  type ProposalIntensity,
  type TaskDeliverableStepUserDto,
  type TaskDto,
} from '../../api';
import {
  ACTIVE_THREAD_STORAGE_PREFIX,
  isUnauthorizedApiError,
  useAuth,
} from '../../app/providers/AuthProvider';
import { useWorkspacePrefs } from '../../app/providers/ThemeProvider';
import { useWorkspaceData, type GuardState } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import {
  Badge,
  Button,
  DeliverableCard,
  Dropdown,
  EmptyState,
  ErrorState,
  LoadingState,
  StatusIndicator,
  TaskCard,
  type DeliverableFileKind,
  type DropdownItem,
} from '../../design-system/components';
import type { SemanticTone } from '../../design-system/colors';
import {
  classifyApprovalRisk,
  getApprovalBusinessSummary,
  getApprovalBusinessTitle,
} from '../../design-system/status/approval-policy';
import {
  buildTaskFingerprint,
  classifyTaskBucket,
  formatRelativeTime,
  getTaskStatusDisplay,
  isTerminalStatus,
  sanitizeBlockedReasonForUser,
} from '../../design-system/status/status-map';
import './home.css';

interface HomePendingUpload {
  readonly localId: string;
  readonly file: File;
  readonly filename: string;
  readonly byteLength: number;
  readonly previewUrl: string | null;
  readonly status: 'uploading' | 'ready' | 'error';
  readonly progress: number;
  readonly attachment: MediaAttachmentPublicDto | null;
  readonly errorMessage: string | null;
}

export interface HomeComposerDraftPayload {
  readonly handoffId: string;
  readonly companyId: string;
  readonly principalId: string;
  readonly threadId: string | null;
  readonly draftGoal: string;
  readonly intensity: ProposalIntensity;
  readonly attachmentIds: readonly string[];
  readonly createdAtIso: string;
}

interface AttentionFeedItem {
  readonly id: string;
  readonly kind: 'approval' | 'verifying' | 'clarification' | 'blocked';
  readonly badgeLabel: string;
  readonly badgeTone: SemanticTone;
  readonly borderMod: 'danger' | 'warning' | 'info';
  readonly title: string;
  readonly description: string;
  readonly meta: string;
  readonly actionLabel: string;
  readonly onOpen: () => void;
}

interface RecentDeliverableEntry {
  readonly id: string;
  readonly title: string;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly stepTitle: string;
  readonly kind: DeliverableFileKind;
  readonly summary: string | null;
  readonly versionLabel: string | null;
  readonly verdict: string | null;
  readonly sourceCount: number;
  readonly updatedAt: string;
  readonly sortTs: number;
}

const COMPOSER_ACCEPT_ATTR =
  'image/*,video/*,audio/*,.pdf,.doc,.docx,.txt,.md,.csv,.json,.zip';

const INTENSITY_OPTIONS: readonly { readonly value: ProposalIntensity; readonly label: string }[] = [
  { value: 'light', label: '轻度' },
  { value: 'standard', label: '标准' },
  { value: 'deep', label: '深度' },
];

const OPTIONAL_INSPIRATION_IDEAS: readonly string[] = [
  '调研近三个月行业动态并输出结构化对比简报',
  '基于我上传的资料整理一份本周项目进展周报',
  '排查当前进行中任务的卡点并给出推进建议',
  '起草一份面向客户的新功能发布说明与常见问题',
];

const MAX_ACTIVE_TASKS_ON_HOME = 6;
const MAX_HYDRATED_TASKS_ON_HOME = 12;
const MAX_DELIVERABLES_ON_HOME = 6;

export function buildHomeComposerDraftStorageKey(companyId: string, principalId: string): string {
  return `${ACTIVE_THREAD_STORAGE_PREFIX}home_draft::${companyId}::${principalId}`;
}

function formatByteLength(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  }
  return `${(kb / 1024).toFixed(1)} MB`;
}

function inferMediaFileKind(media: MediaAttachmentPublicDto): DeliverableFileKind {
  if (media.mediaKind === 'image') return 'image';
  if (media.mediaKind === 'video') return 'video';
  if (media.mediaKind === 'audio') return 'audio';
  const lowerMime = media.mimeType.toLowerCase();
  const lowerName = media.filename.toLowerCase();
  if (lowerMime.includes('pdf') || lowerName.endsWith('.pdf')) return 'pdf';
  if (lowerMime.includes('csv') || lowerName.endsWith('.csv') || lowerName.endsWith('.tsv')) {
    return 'table';
  }
  if (lowerName.endsWith('.md') || lowerName.endsWith('.markdown')) return 'markdown';
  if (
    lowerName.endsWith('.ts') ||
    lowerName.endsWith('.tsx') ||
    lowerName.endsWith('.js') ||
    lowerName.endsWith('.py') ||
    lowerName.endsWith('.json') ||
    lowerName.endsWith('.sql')
  ) {
    return 'code';
  }
  if (lowerMime.startsWith('text/') || lowerName.endsWith('.txt')) return 'text';
  return 'file';
}

function inferStepTextKind(step: TaskDeliverableStepUserDto): DeliverableFileKind {
  const text = step.deliverableText ?? '';
  if (/^#{1,3}\s+/m.test(text) || /```/.test(text)) {
    return 'markdown';
  }
  if (/^\s*\|.+\|\s*\n\s*\|[\s:-]+\|/m.test(text)) {
    return 'table';
  }
  return 'text';
}

function resolveWorkspaceHealth(
  guardState: GuardState,
  guardStale: boolean,
): { readonly label: string; readonly tone: SemanticTone; readonly pulse: boolean } {
  if (guardState === 'stopped') {
    return { label: '工作空间已紧急暂停', tone: 'danger', pulse: false };
  }
  if (guardState === 'error') {
    return { label: '状态同步异常', tone: 'danger', pulse: false };
  }
  if (guardState === 'loading' || guardStale) {
    return { label: '正在同步工作区状态', tone: 'info', pulse: true };
  }
  return { label: 'AI 团队运行正常', tone: 'success', pulse: true };
}

function parseIsoTimestamp(iso: string | null | undefined): number {
  if (!iso) {
    return 0;
  }
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function isStoppedOrConflictError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.code === 'COMPANY_STOPPED' || err.status === 409 || err.code === 'CONFLICT_CAS')
  );
}

export function HomePage() {
  const { token, session, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const { defaultIntensity, setDefaultIntensity } = useWorkspacePrefs();
  const {
    overview,
    approvals,
    guardState,
    guardStale,
    refreshCore,
    markGuardStale,
    userDeliverablesByTask,
    clarificationCountByTask,
    hydrateUserDeliverables,
    hydrationProgress,
  } = useWorkspaceData();
  const { navigate } = useRouter();

  const [goalText, setGoalText] = useState<string>('');
  const [intensity, setIntensity] = useState<ProposalIntensity>(() => defaultIntensity);
  const [intensityTouched, setIntensityTouched] = useState<boolean>(false);
  const [pendingUploads, setPendingUploads] = useState<readonly HomePendingUpload[]>([]);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);

  const [inboxThreadId, setInboxThreadId] = useState<string | null>(null);
  const [recentThreadId, setRecentThreadId] = useState<string | null>(null);

  const isMountedRef = useRef<boolean>(true);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef<number>(0);
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const manualHydrationAbortRef = useRef<AbortController | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      manualHydrationAbortRef.current?.abort();
      manualHydrationAbortRef.current = null;
    };
  }, []);

  // Sync default intensity from local preferences until the user explicitly overrides it here
  useEffect(() => {
    if (!intensityTouched) {
      setIntensity(defaultIntensity);
    }
  }, [defaultIntensity, intensityTouched]);

  // Cleanup all in-flight uploads and object URLs on unmount or sessionGen change
  useEffect(() => {
    manualHydrationAbortRef.current?.abort();
    manualHydrationAbortRef.current = null;
    setInboxThreadId(null);
    setRecentThreadId(null);
    setPendingUploads([]);
    setComposerError(null);
    setGoalText('');
    setSubmitting(false);
    setIsDragOver(false);

    const controllers = uploadControllersRef.current;
    const urls = previewUrlsRef.current;
    return () => {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
      for (const url of urls) {
        URL.revokeObjectURL(url);
      }
      urls.clear();
    };
  }, [sessionGen]);

  // Load recent threads & inbox thread ID once per session when Founder Desk is allowed
  useEffect(() => {
    if (session === null || !session.canUseFounderDesk || token.length === 0) {
      return;
    }
    const controller = new AbortController();
    const reqGen = getLiveSessionGen();

    void (async () => {
      try {
        const res = await listFounderThreadsApi(token, { limit: 10, signal: controller.signal });
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return;
        }
        setInboxThreadId(res.inboxThread.threadId);
        // Determine most recently updated thread across inbox and task threads
        let latestId: string = res.inboxThread.threadId;
        let latestTs = parseIsoTimestamp(res.inboxThread.updatedAtIso);
        for (const item of res.taskThreads) {
          if (item.threadId !== null) {
            const ts = parseIsoTimestamp(item.updatedAtIso);
            if (ts > latestTs) {
              latestTs = ts;
              latestId = item.threadId;
            }
          }
        }
        setRecentThreadId(latestId);
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [getLiveSessionGen, handleUnauthorized, session, sessionGen, token]);

  // Select prioritized tasks to hydrate for open clarifications & recent deliverables
  const hydrationCandidateIds = useMemo<readonly string[]>(() => {
    if (overview === null || overview.tasks.length === 0) {
      return [];
    }
    const sorted = [...overview.tasks].sort(
      (a, b) => parseIsoTimestamp(b.updatedAt) - parseIsoTimestamp(a.updatedAt),
    );
    const active: string[] = [];
    const completed: string[] = [];
    for (const task of sorted) {
      const upper = task.status.toUpperCase();
      if (!isTerminalStatus(upper)) {
        active.push(task.taskId);
      } else if (upper === 'COMPLETED' || upper === 'SUCCEEDED') {
        completed.push(task.taskId);
      }
    }
    return [...active.slice(0, 8), ...completed.slice(0, 6)].slice(0, MAX_HYDRATED_TASKS_ON_HOME);
  }, [overview]);

  const hydrationCandidateIdsRef = useRef<readonly string[]>(hydrationCandidateIds);
  hydrationCandidateIdsRef.current = hydrationCandidateIds;

  const hydrationSignature = useMemo(() => {
    if (overview === null || hydrationCandidateIds.length === 0) {
      return '';
    }
    const taskMap = new Map(overview.tasks.map((task) => [task.taskId, task]));
    return hydrationCandidateIds
      .map((id) => `${id}:${buildTaskFingerprint(taskMap.get(id))}`)
      .join('|');
  }, [hydrationCandidateIds, overview]);

  useEffect(() => {
    const ids = hydrationCandidateIdsRef.current;
    if (hydrationSignature.length === 0 || ids.length === 0) {
      return;
    }
    const controller = new AbortController();
    void hydrateUserDeliverables(ids, { signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [hydrationSignature, hydrateUserDeliverables, sessionGen]);

  const handleRetryWorkspace = useCallback((): void => {
    const reqGen = getLiveSessionGen();
    manualHydrationAbortRef.current?.abort();
    const controller = new AbortController();
    manualHydrationAbortRef.current = controller;
    void refreshCore(reqGen).then(() => {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        getLiveSessionGen() !== reqGen
      ) {
        return;
      }
      const ids = hydrationCandidateIdsRef.current;
      if (ids.length > 0) {
        void hydrateUserDeliverables(ids, { force: true, signal: controller.signal });
      }
    });
  }, [getLiveSessionGen, hydrateUserDeliverables, refreshCore]);

  const ensureInboxThreadId = useCallback(
    async (expectedSessionGen: number, signal?: AbortSignal): Promise<string | null> => {
      if (
        token.length === 0 ||
        session === null ||
        !session.canUseFounderDesk ||
        guardState !== 'active' ||
        guardStale ||
        getLiveSessionGen() !== expectedSessionGen
      ) {
        return null;
      }
      if (inboxThreadId !== null) {
        return inboxThreadId;
      }
      const thread = await createOrOpenFounderThreadApi(token, { kind: 'inbox' }, signal);
      if (signal?.aborted || getLiveSessionGen() !== expectedSessionGen) {
        return null;
      }
      setInboxThreadId(thread.threadId);
      return thread.threadId;
    },
    [getLiveSessionGen, guardStale, guardState, inboxThreadId, session, token],
  );

  const startSingleFileUpload = useCallback(
    async (localId: string, file: File): Promise<void> => {
      if (
        token.length === 0 ||
        session === null ||
        !session.canUseFounderDesk ||
        guardState !== 'active' ||
        guardStale
      ) {
        return;
      }
      const reqGen = getLiveSessionGen();
      const controller = new AbortController();
      uploadControllersRef.current.set(localId, controller);

      try {
        const targetThreadId = await ensureInboxThreadId(reqGen, controller.signal);
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return;
        }
        const uploaded = await uploadFounderAttachmentApi(token, file, {
          ...(targetThreadId !== null ? { threadId: targetThreadId } : {}),
          onProgress: (pct) => {
            if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
              return;
            }
            setPendingUploads((prev) =>
              prev.map((item) => (item.localId === localId ? { ...item, progress: pct } : item)),
            );
          },
          signal: controller.signal,
        });

        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return;
        }
        setPendingUploads((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: 'ready',
                  progress: 100,
                  attachment: uploaded,
                  errorMessage: null,
                }
              : item,
          ),
        );
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isStoppedOrConflictError(err)) {
          markGuardStale(reqGen);
        }
        const message = formatUserFacingError(err);
        setPendingUploads((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? { ...item, status: 'error', errorMessage: message }
              : item,
          ),
        );
      } finally {
        if (uploadControllersRef.current.get(localId) === controller) {
          uploadControllersRef.current.delete(localId);
        }
      }
    },
    [
      ensureInboxThreadId,
      getLiveSessionGen,
      guardStale,
      guardState,
      handleUnauthorized,
      markGuardStale,
      session,
      token,
    ],
  );

  const enqueueFiles = useCallback(
    (files: FileList | readonly File[]) => {
      if (
        session === null ||
        !session.canUseFounderDesk ||
        guardState !== 'active' ||
        guardStale
      ) {
        return;
      }
      const list = Array.from(files);
      if (list.length === 0) {
        return;
      }
      setComposerError(null);

      const newItems: HomePendingUpload[] = list.map((file, idx) => {
        const localId = `upload-${Date.now()}-${idx}-${Math.random().toString(16).slice(2, 8)}`;
        let previewUrl: string | null = null;
        if (file.type.startsWith('image/')) {
          previewUrl = URL.createObjectURL(file);
          previewUrlsRef.current.add(previewUrl);
        }
        return {
          localId,
          file,
          filename: file.name || '未命名附件',
          byteLength: file.size,
          previewUrl,
          status: 'uploading',
          progress: 0,
          attachment: null,
          errorMessage: null,
        };
      });

      setPendingUploads((prev) => [...prev, ...newItems]);
      for (const item of newItems) {
        void startSingleFileUpload(item.localId, item.file);
      }
    },
    [guardStale, guardState, session, startSingleFileUpload],
  );

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (
      session === null ||
      !session.canUseFounderDesk ||
      guardState !== 'active' ||
      guardStale
    ) {
      event.target.value = '';
      return;
    }
    if (event.target.files !== null && event.target.files.length > 0) {
      enqueueFiles(event.target.files);
    }
    event.target.value = '';
  };

  const handleRemoveUpload = (localId: string) => {
    const controller = uploadControllersRef.current.get(localId);
    if (controller !== undefined) {
      controller.abort();
      uploadControllersRef.current.delete(localId);
    }
    setPendingUploads((prev) => {
      const target = prev.find((item) => item.localId === localId);
      if (target?.previewUrl !== null && target?.previewUrl !== undefined) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((item) => item.localId !== localId);
    });
  };

  const handleRetryUpload = (item: HomePendingUpload) => {
    if (
      session === null ||
      !session.canUseFounderDesk ||
      guardState !== 'active' ||
      guardStale ||
      submitting
    ) {
      return;
    }
    setPendingUploads((prev) =>
      prev.map((entry) =>
        entry.localId === item.localId
          ? { ...entry, status: 'uploading', progress: 0, errorMessage: null }
          : entry,
      ),
    );
    void startSingleFileUpload(item.localId, item.file);
  };

  const handleDragEnter = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragCounterRef.current += 1;
    if (session?.canUseFounderDesk && guardState === 'active' && !guardStale) {
      setIsDragOver(true);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const handleDragLeave = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragOver(false);
    if (
      session === null ||
      !session.canUseFounderDesk ||
      guardState !== 'active' ||
      guardStale
    ) {
      return;
    }
    if (event.dataTransfer.files.length > 0) {
      enqueueFiles(event.dataTransfer.files);
    }
  };

  const canCompose = Boolean(session?.canUseFounderDesk) && guardState === 'active' && !guardStale;
  const hasUploadingFiles = pendingUploads.some((item) => item.status === 'uploading');
  const readyAttachmentIds = useMemo(
    () =>
      pendingUploads
        .filter(
          (item): item is HomePendingUpload & { readonly attachment: MediaAttachmentPublicDto } =>
            item.status === 'ready' && item.attachment !== null,
        )
        .map((item) => item.attachment.attachmentId),
    [pendingUploads],
  );
  const canSubmitComposer =
    canCompose &&
    !submitting &&
    !hasUploadingFiles &&
    (goalText.trim().length > 0 || readyAttachmentIds.length > 0);

  const handleSubmitComposer = useCallback(async (): Promise<void> => {
    if (
      !canSubmitComposer ||
      session === null ||
      guardState !== 'active' ||
      guardStale
    ) {
      return;
    }
    const reqGen = getLiveSessionGen();
    setSubmitting(true);
    setComposerError(null);
    try {
      const trimmedGoal =
        goalText.trim().length > 0
          ? goalText.trim()
          : '请结合我刚刚上传的素材，帮我分析目标并规划具体的执行步骤。';

      let targetThreadId = inboxThreadId;
      if (targetThreadId === null) {
        try {
          targetThreadId = await ensureInboxThreadId(reqGen);
        } catch (err: unknown) {
          if (getLiveSessionGen() !== reqGen) {
            return;
          }
          if (isUnauthorizedApiError(err)) {
            handleUnauthorized(undefined, reqGen);
            return;
          }
          if (isStoppedOrConflictError(err)) {
            markGuardStale(reqGen);
            setComposerError(formatUserFacingError(err));
            return;
          }
          // Non-fatal: still allow navigation into #/conversations with draftGoal
          targetThreadId = null;
        }
      }

      if (!isMountedRef.current || getLiveSessionGen() !== reqGen) {
        return;
      }

      const payload: HomeComposerDraftPayload = {
        handoffId: newIdempotencyKey(),
        companyId: session.companyId,
        principalId: session.principalId,
        threadId: targetThreadId,
        draftGoal: trimmedGoal,
        intensity,
        attachmentIds: readyAttachmentIds,
        createdAtIso: new Date().toISOString(),
      };

      if (typeof window !== 'undefined') {
        try {
          window.sessionStorage.setItem(
            buildHomeComposerDraftStorageKey(session.companyId, session.principalId),
            JSON.stringify(payload),
          );
        } catch {
          if (readyAttachmentIds.length > 0) {
            setComposerError('无法保存待交办附件草稿，请重试或前往 AI 对话直接发送。');
            return;
          }
        }
      }

      navigate({
        space: 'workspace',
        page: 'conversations',
        draftGoal: trimmedGoal,
      });
    } finally {
      if (getLiveSessionGen() === reqGen) {
        setSubmitting(false);
      }
    }
  }, [
    canSubmitComposer,
    ensureInboxThreadId,
    getLiveSessionGen,
    goalText,
    guardStale,
    guardState,
    handleUnauthorized,
    inboxThreadId,
    intensity,
    markGuardStale,
    navigate,
    readyAttachmentIds,
    session,
  ]);

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleSubmitComposer();
    }
  };

  // Active / running tasks for Work Progress & "继续现有任务" dropdown
  const activeTasks = useMemo<readonly TaskDto[]>(() => {
    if (overview === null) {
      return [];
    }
    const nonTerminal = overview.tasks.filter((task) => !isTerminalStatus(task.status));
    return [...nonTerminal].sort((a, b) => {
      const aBucket = classifyTaskBucket(a, approvals, clarificationCountByTask[a.taskId]);
      const bBucket = classifyTaskBucket(b, approvals, clarificationCountByTask[b.taskId]);
      const rank = (bucket: string): number => {
        if (bucket === 'running') return 0;
        if (bucket === 'waiting_approval') return 1;
        if (bucket === 'waiting_user') return 2;
        if (bucket === 'failed') return 3;
        return 4;
      };
      const diff = rank(aBucket) - rank(bBucket);
      if (diff !== 0) {
        return diff;
      }
      return parseIsoTimestamp(b.updatedAt) - parseIsoTimestamp(a.updatedAt);
    });
  }, [approvals, clarificationCountByTask, overview]);

  const continueTaskDropdownItems = useMemo<readonly DropdownItem[]>(() => {
    if (activeTasks.length === 0) {
      return [
        {
          id: 'empty',
          label: '暂无进行中的任务',
          description: '在上方输入目标即可开始新任务',
          disabled: true,
          onSelect: () => undefined,
        },
      ];
    }
    return activeTasks.slice(0, 8).map((task) => {
      const display = getTaskStatusDisplay(task, {
        pendingApprovalCount: approvals.filter((item) => item.taskId === task.taskId).length,
        openClarificationCount: clarificationCountByTask[task.taskId] ?? 0,
      });
      return {
        id: task.taskId,
        label: task.title,
        description: `${display.userLabel} · 更新于 ${formatRelativeTime(task.updatedAt)}`,
        onSelect: () =>
          navigate({
            space: 'workspace',
            page: 'conversations',
            taskId: task.taskId,
          }),
      };
    });
  }, [activeTasks, approvals, clarificationCountByTask, navigate]);

  // Prioritized Needs Attention list
  const attentionItems = useMemo<readonly AttentionFeedItem[]>(() => {
    const items: AttentionFeedItem[] = [];

    // 1. Pending action approvals
    for (const approval of approvals) {
      const risk = classifyApprovalRisk(approval);
      items.push({
        id: `approval:${approval.approvalId}`,
        kind: 'approval',
        badgeLabel: '待批准',
        badgeTone: risk.tone === 'danger' ? 'danger' : 'warning',
        borderMod: risk.tone === 'danger' ? 'danger' : 'warning',
        title: getApprovalBusinessTitle(approval),
        description: getApprovalBusinessSummary(approval),
        meta: `${risk.label} · 发起于 ${formatRelativeTime(approval.createdAt)}`,
        actionLabel: '前往审批',
        onOpen: () => navigate({ space: 'workspace', page: 'approvals', tab: 'actions' }),
      });
    }

    const tasks = overview?.tasks ?? [];

    // 2. Verifying steps
    for (const task of tasks) {
      if (isTerminalStatus(task.status)) {
        continue;
      }
      const verifyingSteps = task.steps.filter(
        (step) => step.inActivePlan !== false && step.status.toUpperCase() === 'VERIFYING',
      );
      if (task.status.toUpperCase() === 'VERIFYING' || verifyingSteps.length > 0) {
        const firstStepTitle = verifyingSteps[0]?.title;
        items.push({
          id: `verify:${task.taskId}`,
          kind: 'verifying',
          badgeLabel: '待验收',
          badgeTone: 'warning',
          borderMod: 'warning',
          title: task.title,
          description:
            verifyingSteps.length > 1
              ? `共有 ${verifyingSteps.length} 个步骤成果已产出（含「${firstStepTitle ?? ''}」），等待您确认验收。`
              : firstStepTitle !== undefined
                ? `步骤「${firstStepTitle}」已提交成果，请查看并决定通过或要求修订。`
                : '任务成果已产出，请查看并决定是否通过验收。',
          meta: `更新于 ${formatRelativeTime(task.updatedAt)}`,
          actionLabel: '查看验收',
          onOpen: () => navigate({ space: 'workspace', page: 'task-detail', taskId: task.taskId }),
        });
      }
    }

    // 3. Hydrated open clarifications
    for (const [taskId, dto] of Object.entries(userDeliverablesByTask)) {
      const openClarifications = dto.openClarifications ?? [];
      for (const clarification of openClarifications) {
        items.push({
          id: `clarify:${clarification.clarificationId}`,
          kind: 'clarification',
          badgeLabel: '待补充',
          badgeTone: 'info',
          borderMod: 'info',
          title: `${dto.title} · ${clarification.stepTitle}`,
          description: clarification.question,
          meta: `提问于 ${formatRelativeTime(clarification.createdAtIso)}`,
          actionLabel: '立即回复',
          onOpen: () =>
            navigate({ space: 'workspace', page: 'approvals', tab: 'clarifications' }),
        });
      }
      // Keep TypeScript happy if taskId is unused beyond loop destructuring
      void taskId;
    }

    // 4. Blocked or failed tasks
    for (const task of tasks) {
      const bucket = classifyTaskBucket(task, approvals, clarificationCountByTask[task.taskId]);
      if (bucket !== 'failed') {
        continue;
      }
      const firstBlockedStep = task.steps.find(
        (step) =>
          step.inActivePlan !== false &&
          typeof step.blockedReason === 'string' &&
          step.blockedReason.trim().length > 0,
      );
      const reason =
        sanitizeBlockedReasonForUser(
          task.blockedReason ?? firstBlockedStep?.blockedReason ?? null,
        ) ?? '任务执行过程中遇到卡点，请进入详情查看原因并决定重试或调整计划。';
      items.push({
        id: `blocked:${task.taskId}`,
        kind: 'blocked',
        badgeLabel: task.status.toUpperCase() === 'FAILED' ? '执行失败' : '存在卡点',
        badgeTone: 'danger',
        borderMod: 'danger',
        title: task.title,
        description: reason,
        meta: `更新于 ${formatRelativeTime(task.updatedAt)}`,
        actionLabel: '排查处理',
        onOpen: () => navigate({ space: 'workspace', page: 'task-detail', taskId: task.taskId }),
      });
    }

    return items;
  }, [approvals, clarificationCountByTask, navigate, overview, userDeliverablesByTask]);

  // Recent completed / verifying deliverables from hydrated tasks
  const recentDeliverables = useMemo<readonly RecentDeliverableEntry[]>(() => {
    const entries: RecentDeliverableEntry[] = [];
    const taskMap = new Map<string, TaskDto>();
    for (const task of overview?.tasks ?? []) {
      taskMap.set(task.taskId, task);
    }

    for (const dto of Object.values(userDeliverablesByTask)) {
      const task = taskMap.get(dto.taskId);
      const fallbackUpdatedAt = task?.updatedAt ?? '';

      for (const step of dto.steps) {
        const st = step.status.toUpperCase();
        if (st !== 'SUCCEEDED' && st !== 'COMPLETED' && st !== 'VERIFYING') {
          continue;
        }
        const mediaList = step.mediaDeliverables ?? [];
        const stepUpdatedAt = step.submittedAtIso ?? fallbackUpdatedAt;
        const versionLabel =
          step.planVersion !== undefined ? `计划 v${step.planVersion}` : null;
        const verdict =
          step.reviewStatus !== 'NONE'
            ? step.reviewStatus
            : st === 'VERIFYING'
              ? 'VERIFYING'
              : null;
        const sourceCount = step.sources?.length ?? 0;

        if (mediaList.length > 0) {
          for (const media of mediaList) {
            const mediaTime = media.createdAtIso || stepUpdatedAt;
            entries.push({
              id: `media:${media.attachmentId}`,
              title: media.filename,
              taskId: dto.taskId,
              taskTitle: dto.title,
              stepTitle: step.title,
              kind: inferMediaFileKind(media),
              summary: media.summary ?? step.summary,
              versionLabel,
              verdict,
              sourceCount,
              updatedAt: mediaTime,
              sortTs: parseIsoTimestamp(mediaTime),
            });
          }
        } else if (
          (step.deliverableText !== null && step.deliverableText.trim().length > 0) ||
          (step.summary !== null && step.summary.trim().length > 0)
        ) {
          entries.push({
            id: `step:${dto.taskId}:${step.stepId}`,
            title: `${step.title} 交付文档`,
            taskId: dto.taskId,
            taskTitle: dto.title,
            stepTitle: step.title,
            kind: inferStepTextKind(step),
            summary: step.summary ?? step.deliverableText?.slice(0, 140) ?? null,
            versionLabel,
            verdict,
            sourceCount,
            updatedAt: stepUpdatedAt,
            sortTs: parseIsoTimestamp(stepUpdatedAt),
          });
        }
      }
    }

    return entries.sort((a, b) => b.sortTs - a.sortTs).slice(0, MAX_DELIVERABLES_ON_HOME);
  }, [overview, userDeliverablesByTask]);

  const principalName = session?.principalName?.trim() || '负责人';
  const health = resolveWorkspaceHealth(guardState, guardStale);
  const visibleActiveTasks = activeTasks.slice(0, MAX_ACTIVE_TASKS_ON_HOME);

  return (
    <div className="home-page">
      {/* Compact Welcome Header */}
      <section className="home-welcome" aria-label="欢迎概览">
        <div className="home-welcome-left">
          <h2 className="home-welcome-title">你好，{principalName}</h2>
          <StatusIndicator
            label={health.label}
            tone={health.tone}
            pulse={health.pulse}
            size="sm"
          />
        </div>

        <div className="home-welcome-actions">
          {session?.canUseFounderDesk ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                navigate({
                  space: 'workspace',
                  page: 'conversations',
                  ...(recentThreadId !== null ? { threadId: recentThreadId } : {}),
                })
              }
              icon={
                <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <path
                    d="M3.2 4.2A1.8 1.8 0 0 1 5 2.4h8A1.8 1.8 0 0 1 14.8 4.2v6.6A1.8 1.8 0 0 1 13 12.6H7.2L3.8 15.2v-2.6H5a1.8 1.8 0 0 1-1.8-1.8V4.2Z"
                    strokeLinejoin="round"
                  />
                </svg>
              }
            >
              继续最近对话
            </Button>
          ) : null}
        </div>
      </section>

      {/* Hero Natural-Language AI Composer Card (Above-the-Fold Primary Focus) */}
      <form
        className={[
          'home-composer-card',
          isDragOver ? 'home-composer-card--dragover' : '',
          !canCompose ? 'home-composer-card--disabled' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmitComposer();
        }}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        aria-label="向 AI 团队发起新工作"
      >
        <div className="home-composer-head">
          <div className="home-composer-eyebrow">
            <span className="home-composer-eyebrow-icon" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.7">
                <path d="M9 2.5 10.6 7.4 15.5 9l-4.9 1.6L9 15.5l-1.6-4.9L2.5 9l4.9-1.6L9 2.5Z" strokeLinejoin="round" />
              </svg>
            </span>
            <span>新建工作需求</span>
          </div>

          {session?.canUseFounderDesk ? (
            <Dropdown
              triggerLabel={
                activeTasks.length > 0 ? `继续现有任务 (${activeTasks.length})` : '继续现有任务'
              }
              align="right"
              items={continueTaskDropdownItems}
              trigger={
                <span className="home-continue-task-trigger">
                  <span>继续现有任务{activeTasks.length > 0 ? ` (${activeTasks.length})` : ''}</span>
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                    <path d="M4.5 6.2 8 9.8l3.5-3.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </span>
              }
            />
          ) : null}
        </div>

        {!session?.canUseFounderDesk ? (
          <div className="home-composer-notice" role="status">
            当前账号未开通对话式任务交办权限，仅支持只读浏览下方工作进展与交付成果。
          </div>
        ) : guardState === 'stopped' ? (
          <div className="home-composer-notice" role="status">
            工作空间当前处于紧急暂停状态，恢复运行后即可向 AI 团队提交新任务。
          </div>
        ) : guardState === 'loading' || guardStale ? (
          <div className="home-composer-notice" role="status">
            正在同步工作区安全状态…
          </div>
        ) : guardState === 'error' ? (
          <div className="home-composer-notice" role="status">
            安全状态同步失败，请刷新后重试{' '}
            <button
              type="button"
              className="home-upload-chip-btn"
              onClick={handleRetryWorkspace}
            >
              立即重试
            </button>
          </div>
        ) : null}

        {composerError !== null ? (
          <ErrorState
            compact
            title="提交前遇到问题"
            message={composerError}
            onDismiss={() => setComposerError(null)}
          />
        ) : null}

        <div className="home-composer-textarea-wrap">
          <textarea
            ref={textareaRef}
            className="home-composer-textarea"
            value={goalText}
            onChange={(event) => setGoalText(event.target.value)}
            onKeyDown={handleTextareaKeyDown}
            disabled={!canCompose || submitting}
            placeholder="告诉 AI 团队你想完成什么工作..."
            aria-label="描述你想交给 AI 团队完成的工作"
          />

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={COMPOSER_ACCEPT_ATTR}
            className="home-hidden-file-input"
            aria-label="上传附件"
            aria-hidden="true"
            tabIndex={-1}
            onChange={handleFileInputChange}
            disabled={!canCompose || submitting}
          />

          {pendingUploads.length > 0 ? (
            <div className="home-upload-list" aria-label="已添加的素材附件">
              {pendingUploads.map((item) => (
                <div
                  key={item.localId}
                  className={[
                    'home-upload-chip',
                    item.status === 'uploading' ? 'home-upload-chip--uploading' : '',
                    item.status === 'error' ? 'home-upload-chip--error' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {item.previewUrl !== null ? (
                    <img
                      src={item.previewUrl}
                      alt={item.filename}
                      className="home-upload-thumb"
                    />
                  ) : (
                    <span className="home-upload-file-icon" aria-hidden="true">
                      <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
                        <path d="M5 2.5h5.5L14 6v9.5H5v-13Z" strokeLinejoin="round" />
                        <path d="M10.5 2.5V6H14" strokeLinejoin="round" />
                      </svg>
                    </span>
                  )}

                  <div className="home-upload-info">
                    <span className="home-upload-name" title={item.filename}>
                      {item.filename}
                    </span>
                    <span className="home-upload-meta">
                      {item.status === 'uploading'
                        ? `上传中 ${item.progress}%`
                        : item.status === 'error'
                          ? item.errorMessage ?? '上传失败'
                          : `${formatByteLength(item.byteLength)} · 已就绪`}
                    </span>
                  </div>

                  {item.status === 'error' ? (
                    <button
                      type="button"
                      className="home-upload-chip-btn"
                      disabled={!canCompose || submitting}
                      onClick={() => handleRetryUpload(item)}
                    >
                      重试
                    </button>
                  ) : null}

                  <button
                    type="button"
                    className="home-upload-chip-btn"
                    onClick={() => handleRemoveUpload(item.localId)}
                    aria-label={`移除附件 ${item.filename}`}
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        <div className="home-composer-toolbar">
          <div className="home-composer-tools-left">
            <Button
              variant="secondary"
              size="sm"
              disabled={!canCompose || submitting}
              onClick={() => fileInputRef.current?.click()}
              icon={
                <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <path
                    d="M14.2 8.4 8.6 14a3.4 3.4 0 0 1-4.8-4.8l6.2-6.2a2.2 2.2 0 1 1 3.1 3.1L7 12.2a1 1 0 1 1-1.4-1.4l5.4-5.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              }
            >
              上传文件 / 图片 / 音视频
            </Button>

            <div className="home-intensity-group" role="group" aria-label="执行强度">
              {INTENSITY_OPTIONS.map((option) => {
                const isActive = intensity === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    disabled={!canCompose || submitting}
                    className={`home-intensity-btn${isActive ? ' home-intensity-btn--active' : ''}`}
                    aria-pressed={isActive}
                    onClick={() => {
                      setIntensity(option.value);
                      setIntensityTouched(true);
                      setDefaultIntensity(option.value);
                    }}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="home-composer-tools-right">
            <span className="home-drag-hint">
              {isDragOver ? '松开即可上传附件' : '支持拖拽附件 · Ctrl+Enter 提交'}
            </span>
            <Button
              type="submit"
              variant="primary"
              size="md"
              loading={submitting}
              disabled={!canSubmitComposer}
            >
              {hasUploadingFiles ? '附件上传中…' : '交给 AI 团队规划'}
            </Button>
          </div>
        </div>

        <div className="home-composer-hint-bar">
          <div className="home-inspiration-block">
            <span className="home-inspiration-label">参考思路（可选）：</span>
            {OPTIONAL_INSPIRATION_IDEAS.map((idea) => (
              <button
                key={idea}
                type="button"
                disabled={!canCompose || submitting}
                className="home-inspiration-chip"
                onClick={() => {
                  setGoalText(idea);
                  textareaRef.current?.focus();
                }}
              >
                {idea}
              </button>
            ))}
          </div>
        </div>
      </form>

      {/* Main Content Grid: 工作进展 + 需要关注 */}
      <div className="home-grid">
        {/* Work Progress Section */}
        <section className="home-section" aria-labelledby="home-progress-heading">
          <div className="home-section-header">
            <div className="home-section-title-group">
              <h3 id="home-progress-heading" className="home-section-title">
                工作进展
              </h3>
              {overview !== null ? (
                <Badge tone={activeTasks.length > 0 ? 'primary' : 'neutral'} size="sm">
                  {activeTasks.length}
                </Badge>
              ) : null}
            </div>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate({ space: 'workspace', page: 'tasks' })}
            >
              查看全部任务
            </Button>
          </div>

          {overview === null && guardState === 'loading' ? (
            <LoadingState label="正在加载当前工作进展…" rows={2} />
          ) : visibleActiveTasks.length === 0 ? (
            <EmptyState
              compact
              title="暂无进行中的任务"
              description="在上方输入框描述你的目标，AI 团队会自动拆解计划并在此实时同步进展。"
            />
          ) : (
            <div className="home-task-list">
              {visibleActiveTasks.map((task) => {
                const hydrated = userDeliverablesByTask[task.taskId];
                const latestStepSummary = hydrated?.steps.find(
                  (step) => step.summary !== null && step.summary.trim().length > 0,
                )?.summary;
                return (
                  <TaskCard
                    key={task.taskId}
                    task={task}
                    approvals={approvals}
                    openClarificationCount={clarificationCountByTask[task.taskId] ?? 0}
                    deliverableSummary={latestStepSummary ?? null}
                    onOpenDetail={(taskId) =>
                      navigate({ space: 'workspace', page: 'task-detail', taskId })
                    }
                    {...(session?.canUseFounderDesk
                      ? {
                          onOpenConversation: (taskId: string) =>
                            navigate({ space: 'workspace', page: 'conversations', taskId }),
                        }
                      : {})}
                  />
                );
              })}
            </div>
          )}
        </section>

        {/* Prioritized Attention Section */}
        <section className="home-section" aria-labelledby="home-attention-heading">
          <div className="home-section-header">
            <div className="home-section-title-group">
              <h3 id="home-attention-heading" className="home-section-title">
                需要关注
              </h3>
              <Badge tone={attentionItems.length > 0 ? 'warning' : 'neutral'} size="sm">
                {attentionItems.length}
              </Badge>
              {hydrationProgress.running ? (
                <Badge tone="info" size="sm">
                  同步澄清中 ({hydrationProgress.checked}/{hydrationProgress.total})
                </Badge>
              ) : null}
            </div>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate({ space: 'workspace', page: 'approvals' })}
            >
              前往审批中心
            </Button>
          </div>

          {overview === null && guardState === 'loading' ? (
            <LoadingState label="正在检查待处理事项…" rows={2} />
          ) : attentionItems.length === 0 ? (
            <EmptyState
              compact
              title={hydrationProgress.running ? '正在同步待澄清与待办状态…' : '暂无需要关注的事项'}
              description={
                hydrationProgress.running
                  ? '系统正在核对各任务的最新澄清问题，请稍候。'
                  : '当前没有待审批操作、待验收成果、待回答澄清或阻塞卡点。'
              }
            />
          ) : (
            <div className="home-attention-list">
              {attentionItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`home-attention-item home-attention-item--${item.borderMod}`}
                  onClick={item.onOpen}
                >
                  <div className="home-attention-item-head">
                    <span className="home-attention-item-title">{item.title}</span>
                    <Badge tone={item.badgeTone} size="sm">
                      {item.badgeLabel}
                    </Badge>
                  </div>
                  <p className="home-attention-item-desc">{item.description}</p>
                  <div className="home-attention-item-meta">
                    <span>{item.meta}</span>
                    <span className="home-attention-item-action">{item.actionLabel} →</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Recent Deliverables Section */}
      <section className="home-section" aria-labelledby="home-deliverables-heading">
        <div className="home-section-header">
          <div className="home-section-title-group">
            <h3 id="home-deliverables-heading" className="home-section-title">
              最近交付
            </h3>
            {recentDeliverables.length > 0 ? (
              <Badge tone="success" size="sm">
                {recentDeliverables.length}
              </Badge>
            ) : null}
            {hydrationProgress.running && recentDeliverables.length > 0 ? (
              <Badge tone="info" size="sm">
                更新中…
              </Badge>
            ) : null}
          </div>

          <Button
            variant="ghost"
            size="sm"
            onClick={() => navigate({ space: 'workspace', page: 'deliverables' })}
          >
            进入交付中心
          </Button>
        </div>

        {recentDeliverables.length === 0 && hydrationProgress.running ? (
          <LoadingState
            compact
            label={`正在汇总最近交付成果 (${hydrationProgress.checked}/${hydrationProgress.total})…`}
          />
        ) : recentDeliverables.length === 0 ? (
          <EmptyState
            compact
            title="暂无最近交付成果"
            description="当任务步骤完成并产出文档、表格或多媒体文件后，最新成果会自动汇总在此。"
          />
        ) : (
          <div className="home-deliverables-grid">
            {recentDeliverables.map((entry) => (
              <DeliverableCard
                key={entry.id}
                id={entry.id}
                title={entry.title}
                taskTitle={entry.taskTitle}
                taskId={entry.taskId}
                stepTitle={entry.stepTitle}
                kind={entry.kind}
                summary={entry.summary}
                versionLabel={entry.versionLabel}
                verdict={entry.verdict}
                sourceCount={entry.sourceCount}
                updatedAt={entry.updatedAt}
                onPreview={() =>
                  navigate({ space: 'workspace', page: 'deliverables', taskId: entry.taskId })
                }
                onOpenTask={(taskId) =>
                  navigate({ space: 'workspace', page: 'task-detail', taskId })
                }
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
