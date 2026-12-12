import type {
  FounderTaskThreadItemDto,
  FounderThreadSummaryDto,
  TaskDto,
} from '../../api';
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
} from '../../design-system/components';
import {
  formatRelativeTime,
  getTaskStatusDisplay,
  mapRawStatus,
} from '../../design-system/status/status-map';

export interface ThreadSidebarProps {
  readonly inboxThread: FounderThreadSummaryDto | null;
  readonly activeThread: FounderThreadSummaryDto | null;
  readonly taskThreads: readonly FounderTaskThreadItemDto[];
  readonly totalTaskThreads: number;
  readonly hasMoreTaskThreads: boolean;
  readonly threadSearchQuery: string;
  readonly loadingThreadList: boolean;
  readonly loadingMoreThreads: boolean;
  readonly threadListError: string | null;
  readonly archivingInbox: boolean;
  readonly canUseDesk: boolean;
  readonly isGuardActive: boolean;
  readonly sendingChat: boolean;
  readonly tasksById: ReadonlyMap<string, TaskDto>;
  readonly onSearchChange: (q: string) => void;
  readonly onReloadList: () => void;
  readonly onLoadMore: () => void;
  readonly onSelectInbox: () => void;
  readonly onSelectTaskThread: (taskId: string, knownThreadId?: string | null) => void;
  readonly onStartNewInbox: () => void;
  readonly onAfterSelect?: () => void;
}

function resolveThreadItemStatus(
  item: FounderTaskThreadItemDto,
  liveTask: TaskDto | undefined,
): { readonly label: string; readonly tone: string; readonly pulse: boolean } {
  if (liveTask !== undefined) {
    const display = getTaskStatusDisplay(liveTask);
    return {
      label: display.userLabel,
      tone: display.tone,
      pulse: display.active === true,
    };
  }
  if (item.needsReview) {
    return { label: '等待验收', tone: 'warning', pulse: false };
  }
  const mapped = mapRawStatus(item.status);
  const chineseBiz = /[\u4e00-\u9fa5]/.test(item.businessStatus)
    ? item.businessStatus.trim()
    : mapped.userLabel;
  return {
    label: chineseBiz,
    tone: mapped.tone,
    pulse: mapped.active === true,
  };
}

export function ThreadSidebar({
  inboxThread,
  activeThread,
  taskThreads,
  totalTaskThreads,
  hasMoreTaskThreads,
  threadSearchQuery,
  loadingThreadList,
  loadingMoreThreads,
  threadListError,
  archivingInbox,
  canUseDesk,
  isGuardActive,
  sendingChat,
  tasksById,
  onSearchChange,
  onReloadList,
  onLoadMore,
  onSelectInbox,
  onSelectTaskThread,
  onStartNewInbox,
  onAfterSelect,
}: ThreadSidebarProps) {
  const isInboxActive = activeThread?.kind === 'inbox';

  return (
    <aside className="conv-sidebar" aria-label="会话与任务列表">
      <div className="conv-sidebar-top">
        <Button
          variant="primary"
          size="sm"
          fullWidth
          loading={archivingInbox}
          disabled={!canUseDesk || !isGuardActive || sendingChat || archivingInbox}
          onClick={() => {
            onStartNewInbox();
            onAfterSelect?.();
          }}
          icon={
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="M8 3v10M3 8h10"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
              />
            </svg>
          }
        >
          开启新总台对话
        </Button>

        <div className="conv-sidebar-search">
          <Input
            type="search"
            value={threadSearchQuery}
            placeholder="搜索任务或历史对话…"
            aria-label="搜索任务或历史对话"
            disabled={!canUseDesk}
            onChange={(e) => onSearchChange(e.target.value)}
            prefixIcon={
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5" />
                <path
                  d="M10.7 10.7L14 14"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            }
          />
        </div>
      </div>

      <div className="conv-sidebar-scroll">
        {/* Pinned Inbox Thread */}
        <div className="conv-sidebar-section">
          <div className="conv-sidebar-section-head">
            <span className="conv-sidebar-section-label">总台入口</span>
          </div>
          <button
            type="button"
            className={`conv-thread-item conv-thread-item--inbox${
              isInboxActive ? ' conv-thread-item--active' : ''
            }`}
            aria-current={isInboxActive ? 'page' : undefined}
            disabled={!canUseDesk}
            onClick={() => {
              onSelectInbox();
              onAfterSelect?.();
            }}
          >
            <div className="conv-thread-item-head">
              <span className="conv-thread-dot conv-thread-dot--primary" aria-hidden="true" />
              <span className="conv-thread-item-title">总台对话</span>
              {inboxThread !== null && inboxThread.messageCount > 0 && (
                <Badge tone="neutral" size="sm">
                  {inboxThread.messageCount}
                </Badge>
              )}
            </div>
            <p className="conv-thread-item-preview">
              {inboxThread?.lastMessagePreview !== null &&
              inboxThread?.lastMessagePreview !== undefined &&
              inboxThread.lastMessagePreview.trim().length > 0
                ? inboxThread.lastMessagePreview.trim()
                : '随时描述目标、规划方案或询问全局进度'}
            </p>
          </button>
        </div>

        {/* Paginated Task Threads */}
        <div className="conv-sidebar-section">
          <div className="conv-sidebar-section-head">
            <span className="conv-sidebar-section-label">任务会话</span>
            <span className="conv-sidebar-count">共 {totalTaskThreads} 项</span>
          </div>

          {threadListError !== null ? (
            <ErrorState
              compact
              title="会话列表加载失败"
              message={threadListError}
              onRetry={onReloadList}
            />
          ) : loadingThreadList && taskThreads.length === 0 ? (
            <LoadingState compact label="正在加载会话列表…" />
          ) : taskThreads.length === 0 ? (
            <EmptyState
              compact
              title={threadSearchQuery.trim().length > 0 ? '未找到匹配会话' : '暂无任务会话'}
              description={
                threadSearchQuery.trim().length > 0
                  ? '请尝试调整搜索关键词，或清空后查看全部任务。'
                  : '在总台对话中确认方案并启动任务后，会自动创建专属协作会话。'
              }
            />
          ) : (
            <div className="conv-thread-list" role="list">
              {taskThreads.map((item) => {
                const isActive =
                  activeThread?.kind === 'task' && activeThread.taskId === item.taskId;
                const liveTask = tasksById.get(item.taskId);
                const status = resolveThreadItemStatus(item, liveTask);

                return (
                  <button
                    key={item.taskId}
                    type="button"
                    role="listitem"
                    className={`conv-thread-item${isActive ? ' conv-thread-item--active' : ''}`}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => {
                      onSelectTaskThread(item.taskId, item.threadId);
                      onAfterSelect?.();
                    }}
                  >
                    <div className="conv-thread-item-head">
                      <span
                        className={`conv-thread-dot conv-thread-dot--${status.tone}${
                          status.pulse ? ' conv-thread-dot--pulse' : ''
                        }`}
                        aria-hidden="true"
                      />
                      <span className="conv-thread-item-title" title={item.title}>
                        {item.title}
                      </span>
                    </div>

                    <div className="conv-thread-item-meta">
                      <span className={`conv-thread-status conv-thread-status--${status.tone}`}>
                        {status.label}
                      </span>
                      <span className="conv-thread-time">
                        {formatRelativeTime(item.updatedAtIso)}
                      </span>
                    </div>

                    {item.lastMessagePreview !== null &&
                      item.lastMessagePreview.trim().length > 0 && (
                        <p className="conv-thread-item-preview">{item.lastMessagePreview.trim()}</p>
                      )}
                  </button>
                );
              })}
            </div>
          )}

          {hasMoreTaskThreads && (
            <div className="conv-sidebar-more">
              <Button
                variant="ghost"
                size="sm"
                fullWidth
                loading={loadingMoreThreads}
                disabled={loadingMoreThreads}
                onClick={onLoadMore}
              >
                加载更多
              </Button>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
