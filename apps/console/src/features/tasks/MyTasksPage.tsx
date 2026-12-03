import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { TaskDeliverablesUserDto, TaskDto } from '../../api';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { MY_TASK_FILTER_BUCKETS, useRouter } from '../../app/router';
import type { SemanticTone } from '../../design-system/colors';
import {
  Button,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Select,
  Tabs,
  TaskCard,
  type SelectOption,
  type TabItem,
} from '../../design-system/components';
import {
  MY_TASK_FILTER_LABELS,
  buildTaskFingerprint,
  classifyTaskBucket,
  isTerminalStatus,
  type MyTaskFilterBucket,
} from '../../design-system/status/status-map';
import './tasks.css';

export interface MyTasksPageProps {
  readonly filter?: MyTaskFilterBucket | undefined;
}

type TaskSortKey = 'updated_desc' | 'created_desc' | 'priority_desc' | 'status';

const SORT_OPTIONS: readonly SelectOption[] = [
  { value: 'updated_desc', label: '最近更新' },
  { value: 'created_desc', label: '创建时间' },
  { value: 'priority_desc', label: '优先级' },
  { value: 'status', label: '状态' },
];

const BUCKET_ORDER_WEIGHT: Readonly<Record<Exclude<MyTaskFilterBucket, 'all'>, number>> = {
  waiting_approval: 0,
  waiting_user: 1,
  failed: 2,
  running: 3,
  completed: 4,
  cancelled: 5,
};

const BUCKET_SET: ReadonlySet<string> = new Set(MY_TASK_FILTER_BUCKETS);

function isMyTaskFilterBucket(value: string): value is MyTaskFilterBucket {
  return BUCKET_SET.has(value);
}

function isTaskSortKey(value: string): value is TaskSortKey {
  return (
    value === 'updated_desc' ||
    value === 'created_desc' ||
    value === 'priority_desc' ||
    value === 'status'
  );
}

function getTabBadgeTone(bucket: MyTaskFilterBucket, count: number): SemanticTone {
  if (count === 0) {
    return 'neutral';
  }
  switch (bucket) {
    case 'running':
      return 'primary';
    case 'waiting_user':
    case 'waiting_approval':
      return 'warning';
    case 'completed':
      return 'success';
    case 'failed':
      return 'danger';
    case 'cancelled':
    case 'all':
      return 'neutral';
  }
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) {
    return 0;
  }
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
}

function shouldHydrateClarifications(task: TaskDto): boolean {
  const upper = task.status.toUpperCase();
  if (isTerminalStatus(upper) || upper === 'CANCELLING') {
    return false;
  }
  return (
    upper === 'ACTIVE' ||
    upper === 'WAITING' ||
    upper === 'RUNNING' ||
    upper === 'LEASED' ||
    upper === 'READY_TO_RESUME' ||
    upper === 'RETRY_READY'
  );
}

function pickAssigneeLabel(deliverables: TaskDeliverablesUserDto | undefined): string | null {
  if (deliverables === undefined) {
    return null;
  }
  for (let i = deliverables.steps.length - 1; i >= 0; i -= 1) {
    const role = deliverables.steps[i]?.diagnostics?.executorRole?.trim();
    if (role !== undefined && role.length > 0) {
      return role;
    }
  }
  return null;
}

function pickDeliverableSummary(deliverables: TaskDeliverablesUserDto | undefined): string | null {
  if (deliverables === undefined) {
    return null;
  }
  for (let i = deliverables.steps.length - 1; i >= 0; i -= 1) {
    const summary = deliverables.steps[i]?.summary?.trim();
    if (summary !== undefined && summary.length > 0) {
      return summary;
    }
  }
  return null;
}

export function MyTasksPage({ filter: propFilter }: MyTasksPageProps) {
  const { route, navigate } = useRouter();
  const {
    overview,
    approvals,
    coreError,
    coreForbidden,
    refreshing,
    refreshCore,
    userDeliverablesByTask,
    hydrateTasksDeliverables,
    hydrationProgress,
    clarificationCountByTask,
  } = useWorkspaceData();

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<TaskSortKey>('updated_desc');
  const [jumpPanelOpen, setJumpPanelOpen] = useState<boolean>(false);
  const [jumpTaskId, setJumpTaskId] = useState<string>('');
  const [jumpError, setJumpError] = useState<string | null>(null);
  const jumpPanelRef = useRef<HTMLDivElement | null>(null);

  const activeFilter: MyTaskFilterBucket =
    route.space === 'workspace' && route.page === 'tasks'
      ? (route.filter ?? 'all')
      : (propFilter ?? 'all');

  const allTasks = overview?.tasks ?? [];
  const isSnapshotCapped = allTasks.length >= 100;

  // Bounded clarification hydration for non-terminal ACTIVE/WAITING tasks
  const hydrationCandidates = useMemo(() => {
    const ids: string[] = [];
    const fingerprints: string[] = [];
    for (const task of allTasks) {
      if (shouldHydrateClarifications(task)) {
        ids.push(task.taskId);
        fingerprints.push(buildTaskFingerprint(task));
      }
    }
    return {
      ids,
      signature: fingerprints.join('|'),
    };
  }, [allTasks]);

  const hydrationCandidateIdsRef = useRef<readonly string[]>(hydrationCandidates.ids);
  hydrationCandidateIdsRef.current = hydrationCandidates.ids;

  useEffect(() => {
    const ids = hydrationCandidateIdsRef.current;
    if (ids.length === 0) {
      return;
    }
    void hydrateTasksDeliverables(ids);
  }, [hydrationCandidates.signature, hydrateTasksDeliverables]);

  // Deterministic 7-bucket classification & live counts
  const classifiedTasks = useMemo(() => {
    const counts: Record<MyTaskFilterBucket, number> = {
      all: allTasks.length,
      running: 0,
      waiting_user: 0,
      waiting_approval: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };

    const items = allTasks.map((task) => {
      const clarificationCount = clarificationCountByTask[task.taskId] ?? 0;
      const bucket = classifyTaskBucket(task, approvals, clarificationCount);
      counts[bucket] += 1;
      return { task, bucket, clarificationCount };
    });

    return { items, counts };
  }, [allTasks, approvals, clarificationCountByTask]);

  const tabItems = useMemo<readonly TabItem[]>(() => {
    return MY_TASK_FILTER_BUCKETS.map((bucket) => {
      const count = classifiedTasks.counts[bucket];
      return {
        id: bucket,
        label: MY_TASK_FILTER_LABELS[bucket],
        count,
        badgeTone: getTabBadgeTone(bucket, count),
      };
    });
  }, [classifiedTasks.counts]);

  const visibleTasks = useMemo(() => {
    const trimmedQuery = searchQuery.trim().toLowerCase();

    const filtered = classifiedTasks.items.filter(({ task, bucket }) => {
      if (activeFilter !== 'all' && bucket !== activeFilter) {
        return false;
      }
      if (trimmedQuery.length === 0) {
        return true;
      }
      if (task.title.toLowerCase().includes(trimmedQuery)) {
        return true;
      }
      if (task.goal.toLowerCase().includes(trimmedQuery)) {
        return true;
      }
      if (task.taskId.toLowerCase().includes(trimmedQuery)) {
        return true;
      }
      return task.steps.some((step) => step.title.toLowerCase().includes(trimmedQuery));
    });

    return [...filtered].sort((a, b) => {
      switch (sortBy) {
        case 'created_desc': {
          const diff = parseIsoMs(b.task.createdAt) - parseIsoMs(a.task.createdAt);
          return diff !== 0 ? diff : b.task.priority - a.task.priority;
        }
        case 'priority_desc': {
          const diff = b.task.priority - a.task.priority;
          return diff !== 0 ? diff : parseIsoMs(b.task.updatedAt) - parseIsoMs(a.task.updatedAt);
        }
        case 'status': {
          const diff = BUCKET_ORDER_WEIGHT[a.bucket] - BUCKET_ORDER_WEIGHT[b.bucket];
          return diff !== 0 ? diff : parseIsoMs(b.task.updatedAt) - parseIsoMs(a.task.updatedAt);
        }
        case 'updated_desc':
        default: {
          const diff = parseIsoMs(b.task.updatedAt) - parseIsoMs(a.task.updatedAt);
          return diff !== 0 ? diff : b.task.priority - a.task.priority;
        }
      }
    });
  }, [activeFilter, classifiedTasks.items, searchQuery, sortBy]);

  const handleFilterChange = useCallback(
    (nextId: string) => {
      if (!isMyTaskFilterBucket(nextId)) {
        return;
      }
      navigate({
        space: 'workspace',
        page: 'tasks',
        ...(nextId !== 'all' ? { filter: nextId } : {}),
      });
    },
    [navigate],
  );

  const handleOpenDetail = useCallback(
    (taskId: string) => {
      navigate({ space: 'workspace', page: 'task-detail', taskId });
    },
    [navigate],
  );

  const handleOpenConversation = useCallback(
    (taskId: string) => {
      navigate({ space: 'workspace', page: 'conversations', taskId });
    },
    [navigate],
  );

  const handleCreateDelegation = useCallback(() => {
    navigate({ space: 'workspace', page: 'home' });
  }, [navigate]);

  const handleToggleJumpPanel = useCallback(() => {
    setJumpPanelOpen((prev) => {
      const next = !prev;
      if (next) {
        window.setTimeout(() => {
          jumpPanelRef.current?.querySelector('input')?.focus();
        }, 0);
      } else {
        setJumpError(null);
      }
      return next;
    });
  }, []);

  const handleJumpSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const trimmed = jumpTaskId.trim();
      if (trimmed.length === 0) {
        setJumpError('请输入完整的任务 ID 后再直达详情。');
        return;
      }
      setJumpError(null);
      navigate({ space: 'workspace', page: 'task-detail', taskId: trimmed });
    },
    [jumpTaskId, navigate],
  );

  const handleResetFilters = useCallback(() => {
    setSearchQuery('');
    if (activeFilter !== 'all') {
      navigate({ space: 'workspace', page: 'tasks' });
    }
  }, [activeFilter, navigate]);

  const hasActiveFilters = searchQuery.trim().length > 0 || activeFilter !== 'all';

  return (
    <div className="tasks-page">
      <header className="tasks-header">
        <div className="tasks-header-title-group">
          <h1 className="tasks-page-title">我的任务</h1>
          <p className="tasks-page-subtitle">
            按业务状态追踪所有 AI 工作委托的执行进度、待补充信息与成果验收。
          </p>
        </div>

        <div className="tasks-header-actions">
          <Button
            variant="secondary"
            size="md"
            loading={refreshing}
            onClick={() => void refreshCore()}
          >
            刷新
          </Button>
          <Button variant="primary" size="md" onClick={handleCreateDelegation}>
            新建 AI 工作委托
          </Button>
        </div>
      </header>

      {/* Top-level permission / core fetch states */}
      {coreForbidden ? (
        <ErrorState
          title="暂无任务列表查看权限"
          message={coreError ?? '当前账号缺少查看工作区任务概览的权限，请联系管理员确认授权。'}
          onRetry={() => void refreshCore()}
          retryLabel="重新检查权限"
        />
      ) : overview === null && coreError !== null ? (
        <ErrorState
          title="任务列表加载失败"
          message={coreError}
          onRetry={() => void refreshCore()}
        />
      ) : overview === null ? (
        <LoadingState label="正在加载我的任务列表…" rows={4} />
      ) : (
        <>
          {coreError !== null && (
            <ErrorState
              compact
              title="状态同步提醒"
              message={coreError}
              onRetry={() => void refreshCore()}
            />
          )}

          {isSnapshotCapped && (
            <div className="tasks-notice tasks-notice--info" role="status">
              <div className="tasks-notice-body">
                <span className="tasks-notice-title">
                  当前展示按优先级与创建时间排序的前 100 项任务
                </span>
                <span>
                  如需查看超出当前快照范围的历史或低优先级任务，可通过「按任务 ID 直达」直接打开对应任务详情。
                </span>
              </div>
              <div className="tasks-notice-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setJumpPanelOpen(true);
                    window.setTimeout(() => {
                      jumpPanelRef.current?.querySelector('input')?.focus();
                    }, 0);
                  }}
                >
                  按任务 ID 直达
                </Button>
              </div>
            </div>
          )}

          <section className="tasks-controls-card" aria-label="任务筛选与检索">
            <div className="tasks-tabs-row">
              <div className="tasks-tabs-wrap">
                <Tabs
                  items={tabItems}
                  activeId={activeFilter}
                  onChange={handleFilterChange}
                  ariaLabel="任务状态分类筛选"
                  variant="pill"
                />
              </div>

              {hydrationProgress.running && (
                <div className="tasks-hydration-pill" role="status" aria-live="polite">
                  <span className="ds-spinner ds-spinner--sm" aria-hidden="true" />
                  <span>
                    正在同步澄清状态 ({hydrationProgress.checked}/{hydrationProgress.total})...
                  </span>
                </div>
              )}
            </div>

            <div className="tasks-toolbar">
              <div className="tasks-search-wrap">
                <Input
                  label="搜索任务"
                  type="search"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="按任务标题、业务目标或步骤名称筛选…"
                  aria-label="搜索任务标题、目标或步骤名称"
                  prefixIcon={
                    <svg
                      width="15"
                      height="15"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      aria-hidden="true"
                    >
                      <circle cx="7.2" cy="7.2" r="4.8" />
                      <path d="M11 11l3 3" strokeLinecap="round" />
                    </svg>
                  }
                />
              </div>

              <div className="tasks-sort-wrap">
                <Select
                  label="排序方式"
                  value={sortBy}
                  options={SORT_OPTIONS}
                  onChange={(event) => {
                    const nextVal = event.target.value;
                    if (isTaskSortKey(nextVal)) {
                      setSortBy(nextVal);
                    }
                  }}
                />
              </div>

              <div className="tasks-toolbar-extra">
                <Button
                  variant={jumpPanelOpen ? 'primary' : 'secondary'}
                  size="md"
                  aria-expanded={jumpPanelOpen}
                  onClick={handleToggleJumpPanel}
                >
                  按任务 ID 直达
                </Button>
              </div>
            </div>

            {jumpPanelOpen && (
              <div ref={jumpPanelRef} className="tasks-jump-panel">
                <form className="tasks-jump-form" onSubmit={handleJumpSubmit} noValidate>
                  <div className="tasks-jump-input">
                    <Input
                      label="按任务 ID 直达详情"
                      value={jumpTaskId}
                      onChange={(event) => {
                        setJumpTaskId(event.target.value);
                        if (jumpError !== null) {
                          setJumpError(null);
                        }
                      }}
                      placeholder="粘贴或输入任务 ID（支持打开前 100 项之外的已授权任务）"
                      {...(jumpError !== null ? { error: jumpError } : {})}
                    />
                  </div>
                  <Button type="submit" variant="primary" size="md">
                    打开任务详情
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="md"
                    onClick={() => {
                      setJumpPanelOpen(false);
                      setJumpError(null);
                    }}
                  >
                    收起
                  </Button>
                </form>
                <p className="tasks-jump-hint">
                  直接跳转至 <code>#/tasks/:taskId</code>，系统将按当前账号权限实时加载完整任务详情与交付成果。
                </p>
              </div>
            )}
          </section>

          <div className="tasks-result-meta">
            <span>
              当前显示 <strong>{visibleTasks.length}</strong> 项任务
              {activeFilter !== 'all' ? `（分类：${MY_TASK_FILTER_LABELS[activeFilter]}）` : ''}
              {searchQuery.trim().length > 0 ? ` · 搜索词：「${searchQuery.trim()}」` : ''}
            </span>
            {hasActiveFilters && (
              <Button variant="ghost" size="sm" onClick={handleResetFilters}>
                清除筛选条件
              </Button>
            )}
          </div>

          {visibleTasks.length === 0 ? (
            allTasks.length === 0 ? (
              <EmptyState
                title="还没有 AI 工作委托"
                description="在工作台用自然语言描述你的业务目标，AI 团队将自动拆解计划并透明推进执行。"
                action={
                  <Button variant="primary" size="md" onClick={handleCreateDelegation}>
                    新建 AI 工作委托
                  </Button>
                }
              />
            ) : (
              <EmptyState
                title="没有符合条件的任务"
                description={
                  hydrationProgress.running && activeFilter === 'waiting_user'
                    ? '系统仍在同步各任务的澄清状态，请稍候片刻或切换至全部任务查看。'
                    : '可以尝试切换状态分类、清空搜索关键词，或使用「按任务 ID 直达」定位指定任务。'
                }
                action={
                  <Button variant="secondary" size="md" onClick={handleResetFilters}>
                    查看全部任务
                  </Button>
                }
              />
            )
          ) : (
            <section className="tasks-grid" aria-label="任务列表">
              {visibleTasks.map(({ task, clarificationCount }) => {
                const hydrated = userDeliverablesByTask[task.taskId];
                const assigneeLabel = pickAssigneeLabel(hydrated);
                const deliverableSummary = pickDeliverableSummary(hydrated);
                const enrichedTask =
                  hydrated?.businessStatus !== undefined
                    ? { ...task, businessStatus: hydrated.businessStatus }
                    : task;

                return (
                  <TaskCard
                    key={task.taskId}
                    task={enrichedTask}
                    approvals={approvals}
                    openClarificationCount={clarificationCount}
                    assigneeLabel={assigneeLabel}
                    deliverableSummary={deliverableSummary}
                    onOpenDetail={handleOpenDetail}
                    onOpenConversation={handleOpenConversation}
                  />
                );
              })}
            </section>
          )}
        </>
      )}
    </div>
  );
}

export default MyTasksPage;
