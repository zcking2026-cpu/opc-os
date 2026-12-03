import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import {
  formatUserFacingError,
  issueMediaStreamTicketApi,
  type TaskDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import {
  Badge,
  Button,
  DeliverableCard,
  Drawer,
  EmptyState,
  ErrorState,
  FilePreview,
  Input,
  LoadingState,
  Progress,
  Select,
  Tabs,
  type DeliverableFileKind,
  type SelectOption,
  type TabItem,
} from '../../design-system/components';
import { getTaskStatusDisplay, buildTaskFingerprint } from '../../design-system/status/status-map';
import {
  extractDeliverableEntries,
  formatDateTimeFull,
  getSafeExternalHttpUrl,
  isAbortError,
  isSafeSameOriginMediaUrl,
  mapSourceKindLabel,
  triggerAuthenticatedMediaDownload,
  triggerTextBlobDownload,
  type DeliverableEntry,
} from './deliverable-helpers';
import { MediaTicketPreview } from './MediaTicketPreview';
import './deliverables.css';

type TypeFilterId =
  | 'all'
  | 'markdown'
  | 'table'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'code'
  | 'file';

const DELIVERABLE_CANDIDATE_STATUSES = new Set([
  'COMPLETED',
  'SUCCEEDED',
  'VERIFYING',
  'ACTIVE',
  'RUNNING',
  'WAITING',
]);

function getTaskHydrationPriority(task: TaskDto, routeTaskId: string | undefined): number {
  if (routeTaskId !== undefined && task.taskId === routeTaskId) {
    return 0;
  }
  const upper = task.status.toUpperCase();
  if (upper === 'VERIFYING') {
    return 1;
  }
  if (upper === 'COMPLETED' || upper === 'SUCCEEDED') {
    return 2;
  }
  if (upper === 'ACTIVE' || upper === 'RUNNING' || upper === 'WAITING') {
    return 3;
  }
  return 4;
}

function isTaskLikelyToHaveDeliverables(task: TaskDto, routeTaskId: string | undefined): boolean {
  if (routeTaskId !== undefined && task.taskId === routeTaskId) {
    return true;
  }
  const upper = task.status.toUpperCase();
  if (DELIVERABLE_CANDIDATE_STATUSES.has(upper)) {
    return true;
  }
  return task.steps.some((step) => {
    if (step.inActivePlan === false) {
      return false;
    }
    const st = step.status.toUpperCase();
    return st === 'SUCCEEDED' || st === 'COMPLETED' || st === 'VERIFYING';
  });
}

function matchesTypeFilter(kind: DeliverableFileKind, filter: TypeFilterId): boolean {
  if (filter === 'all') {
    return true;
  }
  if (filter === 'markdown') {
    return kind === 'markdown' || kind === 'text';
  }
  return kind === filter;
}

function formatVerdictBadge(
  verdict: string | null,
): { readonly label: string; readonly tone: 'success' | 'warning' | 'danger' | 'neutral' } {
  if (verdict === null) {
    return { label: '无验收记录', tone: 'neutral' };
  }
  const upper = verdict.trim().toUpperCase();
  if (upper === 'APPROVED' || upper === 'PASSED' || upper === 'PASS' || upper === 'AUTO_PASSED') {
    return { label: '已通过验收', tone: 'success' };
  }
  if (upper === 'PENDING_REVIEW' || upper === 'VERIFYING' || upper === 'NEEDS_USER_REVIEW') {
    return { label: '待人工验收', tone: 'warning' };
  }
  if (upper === 'NEEDS_REWORK' || upper === 'RETRY') {
    return { label: '待修改重做', tone: 'warning' };
  }
  if (upper === 'FAILED' || upper === 'REJECTED' || upper === 'FAIL') {
    return { label: '验收未通过', tone: 'danger' };
  }
  return { label: verdict, tone: 'neutral' };
}

function mapAcceptanceCheckBadge(
  status: 'AUTO_PASSED' | 'NEEDS_USER_REVIEW' | 'FAILED',
): { readonly label: string; readonly tone: 'success' | 'warning' | 'danger' } {
  switch (status) {
    case 'AUTO_PASSED':
      return { label: '自动核验通过', tone: 'success' };
    case 'NEEDS_USER_REVIEW':
      return { label: '需人工复核', tone: 'warning' };
    case 'FAILED':
      return { label: '核验未通过', tone: 'danger' };
  }
}

export function DeliverablesPage(): React.JSX.Element {
  const { token, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const {
    overview,
    coreError,
    coreForbidden,
    refreshing,
    refreshCore,
    userDeliverablesByTask,
    taskErrorsByTask,
    loadUserDeliverables,
    hydrateUserDeliverables,
    hydrationProgress,
  } = useWorkspaceData();
  const { route, navigate, replace } = useRouter();

  const routeTaskId =
    route.space === 'workspace' && route.page === 'deliverables' ? route.taskId : undefined;

  const [typeFilter, setTypeFilter] = useState<TypeFilterId>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [jumpTaskId, setJumpTaskId] = useState<string>('');
  const [previewEntryId, setPreviewEntryId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{
    readonly tone: 'danger' | 'warning' | 'info';
    readonly text: string;
  } | null>(null);

  const isMountedRef = useRef<boolean>(true);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const manualHydrationAbortRef = useRef<AbortController | null>(null);
  const lastForcedScopeRef = useRef<string | null>(null);

  // Reset transient page state on session switch
  useEffect(() => {
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    manualHydrationAbortRef.current?.abort();
    manualHydrationAbortRef.current = null;
    lastForcedScopeRef.current = null;
    setPreviewEntryId(null);
    setDownloadingId(null);
    setActionNotice(null);
  }, [sessionGen]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      downloadAbortRef.current?.abort();
      downloadAbortRef.current = null;
      manualHydrationAbortRef.current?.abort();
      manualHydrationAbortRef.current = null;
    };
  }, []);

  const selectedTaskFilter = routeTaskId ?? 'all';
  const overviewTasks = overview?.tasks ?? [];
  const isAtOverviewCap = overviewTasks.length >= 100;

  const taskById = useMemo(() => {
    const map = new Map<string, TaskDto>();
    for (const task of overviewTasks) {
      map.set(task.taskId, task);
    }
    return map;
  }, [overviewTasks]);

  // Bounded list of tasks likely to have deliverables, prioritized cleanly (never burst 100 requests)
  const prioritizedCandidateTasks = useMemo(() => {
    return overviewTasks
      .filter((task) => isTaskLikelyToHaveDeliverables(task, routeTaskId))
      .sort((a, b) => {
        const pa = getTaskHydrationPriority(a, routeTaskId);
        const pb = getTaskHydrationPriority(b, routeTaskId);
        return pa - pb;
      });
  }, [overviewTasks, routeTaskId]);

  const hydrationTargetIds = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    if (routeTaskId !== undefined && routeTaskId.trim().length > 0) {
      seen.add(routeTaskId);
      ids.push(routeTaskId);
    }
    for (const task of prioritizedCandidateTasks) {
      if (!seen.has(task.taskId)) {
        seen.add(task.taskId);
        ids.push(task.taskId);
      }
    }
    return ids;
  }, [prioritizedCandidateTasks, routeTaskId]);

  const hydrationTargetIdsRef = useRef<readonly string[]>(hydrationTargetIds);
  hydrationTargetIdsRef.current = hydrationTargetIds;
  const hasOverview = overview !== null;

  const hydrationSignature = useMemo(() => {
    if (selectedTaskFilter !== 'all') {
      const fp = buildTaskFingerprint(taskById.get(selectedTaskFilter));
      return `single::${selectedTaskFilter}::${fp}`;
    }
    return hydrationTargetIds
      .map((id) => `${id}:${buildTaskFingerprint(taskById.get(id))}`)
      .join('|');
  }, [hydrationTargetIds, selectedTaskFilter, taskById]);

  // Hydrate bounded candidates via WorkspaceDataProvider (max 4 concurrent requests).
  // Force-revalidate on EVERY scope transition (`${sessionGen}::${selectedTaskFilter}`),
  // while subsequent routine overview polls in the same scope run non-forced.
  useEffect(() => {
    if (!hasOverview && routeTaskId === undefined) {
      return;
    }
    const controller = new AbortController();
    const candidateTaskIds =
      selectedTaskFilter !== 'all' ? [selectedTaskFilter] : hydrationTargetIdsRef.current;
    const scopeKey = `${sessionGen}::${selectedTaskFilter}`;
    const isScopeTransition = lastForcedScopeRef.current !== scopeKey;

    if (candidateTaskIds.length === 0) {
      if (isScopeTransition && selectedTaskFilter !== 'all') {
        lastForcedScopeRef.current = scopeKey;
        void loadUserDeliverables(selectedTaskFilter, {
          force: true,
          signal: controller.signal,
        }).catch(() => undefined);
      }
      return () => {
        controller.abort();
      };
    }

    if (isScopeTransition) {
      lastForcedScopeRef.current = scopeKey;
      void hydrateUserDeliverables(candidateTaskIds, {
        force: true,
        signal: controller.signal,
      });
      if (selectedTaskFilter !== 'all' && !candidateTaskIds.includes(selectedTaskFilter)) {
        void loadUserDeliverables(selectedTaskFilter, {
          force: true,
          signal: controller.signal,
        }).catch(() => undefined);
      }
      return () => {
        controller.abort();
      };
    }

    void hydrateUserDeliverables(candidateTaskIds, { signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [
    hasOverview,
    hydrateUserDeliverables,
    hydrationSignature,
    loadUserDeliverables,
    routeTaskId,
    selectedTaskFilter,
    sessionGen,
  ]);

  // Extract ONLY real deliverable entries from hydrated task deliverables
  const orderedExtractionTaskIds = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    if (routeTaskId !== undefined && !seen.has(routeTaskId)) {
      seen.add(routeTaskId);
      ids.push(routeTaskId);
    }
    for (const task of overviewTasks) {
      if (!seen.has(task.taskId)) {
        seen.add(task.taskId);
        ids.push(task.taskId);
      }
    }
    return ids;
  }, [overviewTasks, routeTaskId]);

  const allEntries = useMemo(
    () => extractDeliverableEntries(orderedExtractionTaskIds, userDeliverablesByTask, taskById),
    [orderedExtractionTaskIds, taskById, userDeliverablesByTask],
  );

  // Task selector options
  const taskSelectOptions = useMemo<readonly SelectOption[]>(() => {
    const opts: SelectOption[] = [{ value: 'all', label: '全部任务（已同步范围）' }];
    const seen = new Set<string>();

    if (routeTaskId !== undefined && !taskById.has(routeTaskId)) {
      seen.add(routeTaskId);
      const deepDto = userDeliverablesByTask[routeTaskId];
      opts.push({
        value: routeTaskId,
        label: deepDto ? `${deepDto.title}（指定任务）` : `指定任务：${routeTaskId}`,
      });
    }

    for (const task of overviewTasks) {
      if (seen.has(task.taskId)) {
        continue;
      }
      seen.add(task.taskId);
      const statusInfo = getTaskStatusDisplay(task);
      opts.push({
        value: task.taskId,
        label: `${task.title} · ${statusInfo.userLabel}`,
      });
    }
    return opts;
  }, [overviewTasks, routeTaskId, taskById, userDeliverablesByTask]);

  // Apply Task + Search filters first so type pill counts reflect the active scope accurately
  const entriesAfterTaskAndSearch = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allEntries.filter((entry) => {
      if (selectedTaskFilter !== 'all' && entry.taskId !== selectedTaskFilter) {
        return false;
      }
      if (q.length === 0) {
        return true;
      }
      if (
        entry.title.toLowerCase().includes(q) ||
        entry.taskTitle.toLowerCase().includes(q) ||
        entry.stepTitle.toLowerCase().includes(q) ||
        entry.taskId.toLowerCase().includes(q)
      ) {
        return true;
      }
      if (entry.summary !== null && entry.summary.toLowerCase().includes(q)) {
        return true;
      }
      if (entry.attachment !== null && entry.attachment.filename.toLowerCase().includes(q)) {
        return true;
      }
      if (entry.sources.some((src) => src.title.toLowerCase().includes(q))) {
        return true;
      }
      if (entry.textContent !== null && entry.textContent.toLowerCase().includes(q)) {
        return true;
      }
      return false;
    });
  }, [allEntries, searchQuery, selectedTaskFilter]);

  const typeCounts = useMemo(() => {
    let markdown = 0;
    let table = 0;
    let image = 0;
    let video = 0;
    let audio = 0;
    let pdf = 0;
    let code = 0;
    let file = 0;

    for (const entry of entriesAfterTaskAndSearch) {
      switch (entry.kind) {
        case 'markdown':
        case 'text':
          markdown += 1;
          break;
        case 'table':
          table += 1;
          break;
        case 'image':
          image += 1;
          break;
        case 'video':
          video += 1;
          break;
        case 'audio':
          audio += 1;
          break;
        case 'pdf':
          pdf += 1;
          break;
        case 'code':
          code += 1;
          break;
        case 'file':
          file += 1;
          break;
      }
    }

    return {
      all: entriesAfterTaskAndSearch.length,
      markdown,
      table,
      image,
      video,
      audio,
      pdf,
      code,
      file,
    };
  }, [entriesAfterTaskAndSearch]);

  const typeTabs = useMemo<readonly TabItem[]>(() => {
    const base: TabItem[] = [
      { id: 'all', label: '全部', count: typeCounts.all },
      { id: 'markdown', label: '文档', count: typeCounts.markdown },
      { id: 'table', label: '表格', count: typeCounts.table },
      { id: 'image', label: '图片', count: typeCounts.image },
      { id: 'video', label: '视频', count: typeCounts.video },
      { id: 'audio', label: '音频', count: typeCounts.audio },
      { id: 'pdf', label: 'PDF', count: typeCounts.pdf },
      { id: 'code', label: '代码', count: typeCounts.code },
    ];
    if (typeCounts.file > 0 || typeFilter === 'file') {
      base.push({ id: 'file', label: '其他附件', count: typeCounts.file });
    }
    return base;
  }, [typeCounts, typeFilter]);

  const filteredEntries = useMemo(
    () => entriesAfterTaskAndSearch.filter((entry) => matchesTypeFilter(entry.kind, typeFilter)),
    [entriesAfterTaskAndSearch, typeFilter],
  );

  const activePreviewEntry = useMemo(
    () => (previewEntryId !== null ? allEntries.find((e) => e.id === previewEntryId) ?? null : null),
    [allEntries, previewEntryId],
  );

  const selectedTaskError =
    selectedTaskFilter !== 'all' ? taskErrorsByTask[selectedTaskFilter] ?? null : null;

  const failedHydrationCount = useMemo(() => {
    let count = 0;
    for (const id of hydrationTargetIds) {
      if (taskErrorsByTask[id] !== undefined) {
        count += 1;
      }
    }
    return count;
  }, [hydrationTargetIds, taskErrorsByTask]);

  const handleSelectTaskFilter = useCallback(
    (nextTaskId: string): void => {
      if (nextTaskId === 'all') {
        replace({ space: 'workspace', page: 'deliverables' });
      } else {
        replace({ space: 'workspace', page: 'deliverables', taskId: nextTaskId });
      }
    },
    [replace],
  );

  const handleJumpToTaskSubmit = useCallback(
    (event: React.FormEvent<HTMLFormElement>): void => {
      event.preventDefault();
      const trimmed = jumpTaskId.trim();
      if (trimmed.length === 0) {
        return;
      }
      navigate({ space: 'workspace', page: 'task-detail', taskId: trimmed });
    },
    [jumpTaskId, navigate],
  );

  const handleRefreshAll = useCallback((): void => {
    const reqGen = getLiveSessionGen();
    manualHydrationAbortRef.current?.abort();
    const controller = new AbortController();
    manualHydrationAbortRef.current = controller;
    setActionNotice(null);
    void refreshCore(reqGen).then(() => {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        getLiveSessionGen() !== reqGen
      ) {
        return;
      }
      if (selectedTaskFilter !== 'all') {
        void loadUserDeliverables(selectedTaskFilter, {
          force: true,
          signal: controller.signal,
        }).catch(() => undefined);
      } else {
        const ids = hydrationTargetIdsRef.current;
        if (ids.length > 0) {
          void hydrateUserDeliverables(ids, { force: true, signal: controller.signal });
        }
      }
    });
  }, [
    getLiveSessionGen,
    hydrateUserDeliverables,
    loadUserDeliverables,
    refreshCore,
    selectedTaskFilter,
  ]);

  const handleResetFilters = useCallback((): void => {
    setTypeFilter('all');
    setSearchQuery('');
    if (selectedTaskFilter !== 'all') {
      replace({ space: 'workspace', page: 'deliverables' });
    }
  }, [replace, selectedTaskFilter]);

  const handleDownloadEntry = useCallback(
    async (entry: DeliverableEntry): Promise<void> => {
      setActionNotice(null);
      if (entry.sourceKind === 'text') {
        if (entry.textContent !== null && entry.textContent.length > 0) {
          triggerTextBlobDownload(entry.title, entry.textContent, entry.kind, entry.language);
        }
        return;
      }

      const attachment = entry.attachment;
      if (attachment === null || downloadingId !== null) {
        return;
      }

      const reqGen = getLiveSessionGen();
      downloadAbortRef.current?.abort();
      const controller = new AbortController();
      downloadAbortRef.current = controller;
      setDownloadingId(entry.id);

      try {
        const ticket = await issueMediaStreamTicketApi(
          token,
          attachment.attachmentId,
          controller.signal,
        );
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return;
        }
        if (!isSafeSameOriginMediaUrl(ticket.downloadUrl)) {
          setActionNotice({
            tone: 'danger',
            text: '下载链接校验未通过，已中止下载。请刷新后重试。',
          });
          return;
        }
        triggerAuthenticatedMediaDownload(ticket.downloadUrl, attachment.filename);
      } catch (err: unknown) {
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen || isAbortError(err)) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        setActionNotice({
          tone: 'danger',
          text: `下载「${entry.title}」失败：${formatUserFacingError(err)}`,
        });
      } finally {
        if (downloadAbortRef.current === controller) {
          downloadAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setDownloadingId((curr) => (curr === entry.id ? null : curr));
        }
      }
    },
    [downloadingId, getLiveSessionGen, handleUnauthorized, token],
  );

  const openTaskDetail = useCallback(
    (taskId: string): void => {
      setPreviewEntryId(null);
      navigate({ space: 'workspace', page: 'task-detail', taskId });
    },
    [navigate],
  );

  const syncPercent =
    hydrationProgress.total > 0
      ? Math.min(100, Math.round((hydrationProgress.checked / hydrationProgress.total) * 100))
      : 0;

  return (
    <div className="deliv-page">
      <header className="deliv-header">
        <div className="deliv-header-text">
          <div className="deliv-title-row">
            <h1 className="deliv-title">交付中心</h1>
            <Badge tone="neutral" size="sm">
              共 {allEntries.length} 项真实成果
            </Badge>
          </div>
          <p className="deliv-subtitle">
            集中浏览、检索与下载 AI 团队在各任务中产出的真实文档、数据表、代码与受控多媒体文件。
          </p>
        </div>

        <div className="deliv-header-actions">
          <Button
            variant="secondary"
            size="sm"
            loading={refreshing || hydrationProgress.running}
            onClick={handleRefreshAll}
          >
            刷新交付列表
          </Button>
        </div>
      </header>

      {/* Honest 100-task snapshot cap disclosure + direct Task-ID lookup */}
      <section
        className={`deliv-scope-banner${isAtOverviewCap ? ' deliv-scope-banner--warning' : ''}`}
        aria-label="概览范围说明与按任务 ID 跳转"
      >
        <div className="deliv-scope-copy">
          {isAtOverviewCap ? (
            <>
              <span className="deliv-scope-title">当前展示前 100 项任务概览快照内的交付成果</span>
              <span>
                工作区概览按优先级与创建时间最多返回前 100 项任务；如需查看更早任务的成果，请直接输入任务 ID 跳转查看。
              </span>
            </>
          ) : (
            <>
              <span className="deliv-scope-title">跨任务成果索引（实时按需同步）</span>
              <span>
                仅展示各任务真实产出的正文交付与受控媒体附件；如需直达某个特定任务，可输入任务 ID 查看。
              </span>
            </>
          )}
        </div>

        <form className="deliv-jump-form" onSubmit={handleJumpToTaskSubmit}>
          <Input
            className="deliv-jump-input"
            aria-label="输入任务 ID 直接查看"
            placeholder="输入任务 ID（如 task_...）"
            value={jumpTaskId}
            onChange={(event) => setJumpTaskId(event.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            size="md"
            disabled={jumpTaskId.trim().length === 0}
          >
            按任务 ID 查看
          </Button>
        </form>
      </section>

      {/* Core auth/fetch errors (never logs out on 403) */}
      {coreForbidden && (
        <ErrorState
          title="无权查看工作区任务概览"
          message={coreError ?? '当前账号缺少查看概览的权限（view.query），您仍可通过上方「按任务 ID 查看」访问有权查看的单个任务。'}
          onRetry={() => void refreshCore(getLiveSessionGen())}
        />
      )}

      {!coreForbidden && coreError !== null && (
        <ErrorState
          compact
          title="同步工作区概览遇到问题"
          message={coreError}
          onRetry={() => void refreshCore(getLiveSessionGen())}
        />
      )}

      {actionNotice !== null && (
        <div className={`deliv-notice-banner deliv-notice-banner--${actionNotice.tone}`} role="alert">
          <span>{actionNotice.text}</span>
          <Button variant="ghost" size="sm" onClick={() => setActionNotice(null)}>
            关闭
          </Button>
        </div>
      )}

      {/* Honest bounded hydration progress */}
      {hydrationProgress.running && (
        <section className="deliv-sync-bar" role="status" aria-live="polite">
          <div className="deliv-sync-top">
            <span className="deliv-sync-label">
              <span className="ds-spinner ds-spinner--sm" aria-hidden="true" />
              正在按批次同步各任务交付成果（{hydrationProgress.checked}/{hydrationProgress.total}）…
            </span>
            <span>并发上限 4 · {syncPercent}%</span>
          </div>
          <Progress value={syncPercent} tone="primary" size="sm" />
        </section>
      )}

      {/* Filter Controls */}
      <section className="deliv-filters-card" aria-label="交付成果筛选">
        <div className="deliv-filters-row">
          <Select
            label="所属任务"
            value={selectedTaskFilter}
            options={taskSelectOptions}
            onChange={(event) => handleSelectTaskFilter(event.target.value)}
          />

          <Input
            label="搜索交付成果"
            placeholder="按标题、所属任务、阶段名称、摘要或来源检索…"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            prefixIcon={
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                <circle cx="7" cy="7" r="4.8" />
                <path d="M10.8 10.8 14 14" strokeLinecap="round" />
              </svg>
            }
          />

          <Button
            variant="ghost"
            size="md"
            disabled={
              selectedTaskFilter === 'all' &&
              typeFilter === 'all' &&
              searchQuery.trim().length === 0
            }
            onClick={handleResetFilters}
          >
            重置筛选
          </Button>
        </div>

        <div className="deliv-type-tabs-wrap">
          <Tabs
            className="deliv-type-tabs"
            variant="pill"
            ariaLabel="按交付物类型筛选"
            items={typeTabs}
            activeId={typeFilter}
            onChange={(nextId) => setTypeFilter(nextId as TypeFilterId)}
          />
          <span className="deliv-result-meta">
            当前显示 {filteredEntries.length} / {allEntries.length} 项
          </span>
        </div>
      </section>

      {/* Scoped per-task error when filtering to a single task */}
      {selectedTaskError !== null && (
        <ErrorState
          title="加载指定任务交付物失败"
          message={selectedTaskError.message}
          onRetry={() => {
            if (selectedTaskFilter !== 'all') {
              manualHydrationAbortRef.current?.abort();
              const controller = new AbortController();
              manualHydrationAbortRef.current = controller;
              void loadUserDeliverables(selectedTaskFilter, {
                force: true,
                signal: controller.signal,
              }).catch(() => undefined);
            }
          }}
        />
      )}

      {/* Partial hydration warning if some tasks failed to load in cross-task mode */}
      {selectedTaskFilter === 'all' && failedHydrationCount > 0 && (
        <div className="deliv-notice-banner deliv-notice-banner--warning" role="status">
          <span>
            有 {failedHydrationCount} 个任务的交付详情未能加载（可能无查看权限或网络波动），其余任务的成果已正常展示。
          </span>
          <Button variant="secondary" size="sm" onClick={handleRefreshAll}>
            重试同步
          </Button>
        </div>
      )}

      {/* Main Deliverables Grid */}
      {overview === null && !coreForbidden && allEntries.length === 0 ? (
        <LoadingState label="正在加载工作区任务与交付成果…" rows={4} />
      ) : hydrationProgress.running && allEntries.length === 0 ? (
        <LoadingState
          label={`正在同步各任务交付成果（${hydrationProgress.checked}/${hydrationProgress.total}）…`}
          rows={4}
        />
      ) : filteredEntries.length === 0 ? (
        allEntries.length === 0 ? (
          <EmptyState
            title="暂无已产出的交付成果"
            description={
              selectedTaskFilter !== 'all'
                ? '该任务当前尚未产出可预览的正文交付或媒体附件。'
                : '当 AI 团队完成阶段执行或提交待验收成果后，所有真实的文档、表格、代码与附件将自动汇总到这里。'
            }
            action={
              selectedTaskFilter !== 'all' ? (
                <Button variant="secondary" onClick={() => openTaskDetail(selectedTaskFilter)}>
                  查看任务执行进度
                </Button>
              ) : (
                <Button
                  variant="primary"
                  onClick={() => navigate({ space: 'workspace', page: 'home' })}
                >
                  前往工作台发起任务
                </Button>
              )
            }
          />
        ) : (
          <EmptyState
            title="未找到符合条件的交付成果"
            description="当前筛选条件下没有匹配项，请尝试切换文件类型、任务范围或清空搜索关键词。"
            action={
              <Button variant="secondary" onClick={handleResetFilters}>
                重置全部筛选
              </Button>
            }
          />
        )
      ) : (
        <section className="deliv-grid" aria-label="交付成果列表">
          {filteredEntries.map((entry) => (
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
              sourceCount={entry.sources.length}
              updatedAt={entry.updatedAt}
              canDownload={entry.canDownload}
              onPreview={() => setPreviewEntryId(entry.id)}
              onDownload={() => void handleDownloadEntry(entry)}
              onOpenTask={openTaskDetail}
            />
          ))}
        </section>
      )}

      {/* Right-Side Full Preview Drawer */}
      <Drawer
        open={activePreviewEntry !== null}
        onClose={() => setPreviewEntryId(null)}
        title={activePreviewEntry?.title ?? '交付成果预览'}
        subtitle={
          activePreviewEntry !== null
            ? `${activePreviewEntry.taskTitle} / ${activePreviewEntry.stepTitle}`
            : undefined
        }
        side="right"
        width="lg"
        footer={
          activePreviewEntry !== null ? (
            <div className="deliv-drawer-footer">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => openTaskDetail(activePreviewEntry.taskId)}
              >
                前往所属任务
              </Button>
              <div className="deliv-drawer-footer-group">
                {activePreviewEntry.canDownload && (
                  <Button
                    variant="primary"
                    size="sm"
                    loading={downloadingId === activePreviewEntry.id}
                    onClick={() => void handleDownloadEntry(activePreviewEntry)}
                  >
                    {activePreviewEntry.sourceKind === 'media' ? '下载附件' : '下载文档'}
                  </Button>
                )}
                <Button variant="secondary" size="sm" onClick={() => setPreviewEntryId(null)}>
                  关闭
                </Button>
              </div>
            </div>
          ) : null
        }
      >
        {activePreviewEntry !== null && (
          <div className="deliv-drawer-stack">
            {activePreviewEntry.sourceKind === 'media' && activePreviewEntry.attachment !== null ? (
              <MediaTicketPreview
                attachment={activePreviewEntry.attachment}
                kind={activePreviewEntry.kind}
                title={activePreviewEntry.title}
              />
            ) : (
              <FilePreview
                kind={activePreviewEntry.kind}
                title={activePreviewEntry.title}
                textContent={activePreviewEntry.textContent}
                language={activePreviewEntry.language}
                onDownload={() => void handleDownloadEntry(activePreviewEntry)}
              />
            )}

            {activePreviewEntry.deliverableTruncated && (
              <div className="deliv-notice-banner deliv-notice-banner--info" role="status">
                <span>
                  该正文交付因长度限制已按服务端摘要窗口截断展示，可下载当前内容或前往任务详情查看上下文。
                </span>
              </div>
            )}

            {/* Origin, Plan Version & Verification Metadata */}
            <section className="deliv-drawer-section" aria-label="归属与验收信息">
              <h3 className="deliv-drawer-section-title">
                <span>来源任务与验收状态</span>
                {(() => {
                  const badge = formatVerdictBadge(activePreviewEntry.verdict);
                  return (
                    <Badge tone={badge.tone} size="sm" dot>
                      {badge.label}
                    </Badge>
                  );
                })()}
              </h3>

              <div className="deliv-meta-grid">
                <div className="deliv-meta-item">
                  <span className="deliv-meta-label">所属任务</span>
                  <span className="deliv-meta-value">
                    <button
                      type="button"
                      className="deliv-link-btn"
                      onClick={() => openTaskDetail(activePreviewEntry.taskId)}
                    >
                      {activePreviewEntry.taskTitle}
                    </button>
                  </span>
                </div>

                <div className="deliv-meta-item">
                  <span className="deliv-meta-label">产出阶段</span>
                  <span className="deliv-meta-value">{activePreviewEntry.stepTitle}</span>
                </div>

                <div className="deliv-meta-item">
                  <span className="deliv-meta-label">方案版本</span>
                  <span className="deliv-meta-value">
                    {activePreviewEntry.planVersion !== null
                      ? `方案 v${activePreviewEntry.planVersion}`
                      : '当前版本'}
                  </span>
                </div>

                <div className="deliv-meta-item">
                  <span className="deliv-meta-label">提交 / 更新时间</span>
                  <span className="deliv-meta-value">
                    {formatDateTimeFull(activePreviewEntry.updatedAt)}
                  </span>
                </div>
              </div>

              {activePreviewEntry.verificationNotes !== null && (
                <div>
                  <div className="deliv-meta-label">验收备注</div>
                  <p className="deliv-notes-box">{activePreviewEntry.verificationNotes}</p>
                </div>
              )}

              {activePreviewEntry.verdict === 'PENDING_REVIEW' && (
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setPreviewEntryId(null);
                      navigate({ space: 'workspace', page: 'approvals', tab: 'verifications' });
                    }}
                  >
                    前往「待我审批 · 待验收成果」处理验收
                  </Button>
                </div>
              )}

              {activePreviewEntry.acceptanceChecks.length > 0 && (
                <div>
                  <div className="deliv-meta-label">验收标准核查</div>
                  <ul className="deliv-checks-list">
                    {activePreviewEntry.acceptanceChecks.map((check, idx) => {
                      const checkBadge = mapAcceptanceCheckBadge(check.status);
                      return (
                        <li key={`check-${idx}`} className="deliv-check-item">
                          <div className="deliv-source-header">
                            <span className="deliv-source-title">{check.criterion}</span>
                            <Badge tone={checkBadge.tone} size="sm">
                              {checkBadge.label}
                            </Badge>
                          </div>
                          {check.detail.trim().length > 0 && (
                            <p className="deliv-source-excerpt">{check.detail}</p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {activePreviewEntry.limitations.length > 0 && (
                <div>
                  <div className="deliv-meta-label">已知局限与说明</div>
                  <ul className="deliv-limitations-list">
                    {activePreviewEntry.limitations.map((lim, idx) => (
                      <li key={`lim-${idx}`}>{lim}</li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            {/* Source Citations */}
            <section className="deliv-drawer-section" aria-label="引用来源">
              <h3 className="deliv-drawer-section-title">
                <span>引用来源与依据</span>
                <Badge tone="neutral" size="sm">
                  {activePreviewEntry.sources.length} 项
                </Badge>
              </h3>

              {activePreviewEntry.sources.length === 0 ? (
                <p className="deliv-empty-muted">该交付成果未附带结构化来源引用记录。</p>
              ) : (
                <ul className="deliv-sources-list">
                  {activePreviewEntry.sources.map((src, idx) => {
                    const safeHref = getSafeExternalHttpUrl(src.sourceRef);
                    return (
                      <li key={`${src.id}-${idx}`} className="deliv-source-item">
                        <div className="deliv-source-header">
                          <div className="deliv-source-title-row">
                            <Badge tone="info" size="sm">
                              {mapSourceKindLabel(src.kind)}
                            </Badge>
                            <span className="deliv-source-title">{src.title}</span>
                            {typeof src.version === 'number' && (
                              <Badge tone="neutral" size="sm">
                                v{src.version}
                              </Badge>
                            )}
                          </div>
                          {src.timestampIso !== undefined && src.timestampIso !== null && (
                            <span className="deliv-source-time">
                              {formatDateTimeFull(src.timestampIso)}
                            </span>
                          )}
                        </div>
                        {src.excerptSummary !== undefined &&
                          src.excerptSummary !== null &&
                          src.excerptSummary.trim().length > 0 && (
                            <p className="deliv-source-excerpt">{src.excerptSummary.trim()}</p>
                          )}
                        {safeHref !== null ? (
                          <a
                            href={safeHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="deliv-source-link"
                          >
                            {safeHref}
                          </a>
                        ) : src.sourceRef !== undefined &&
                          src.sourceRef !== null &&
                          src.sourceRef.trim().length > 0 ? (
                          <span className="deliv-source-ref">{src.sourceRef.trim()}</span>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        )}
      </Drawer>
    </div>
  );
}

export default DeliverablesPage;
