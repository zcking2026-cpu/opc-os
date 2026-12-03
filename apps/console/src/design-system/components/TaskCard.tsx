import type { PendingApprovalDto, TaskDto } from '../../api';
import {
  computeRealTaskProgress,
  formatRelativeTime,
  getTaskStatusDisplay,
  sanitizeBlockedReasonForUser,
} from '../status/status-map';
import { AgentAvatar } from './AgentAvatar';
import { Badge } from './Badge';
import { Button } from './Button';
import { Progress } from './Progress';
import { StatusIndicator } from './StatusIndicator';
import './composites.css';

export interface TaskCardProps {
  readonly task: TaskDto & { readonly businessStatus?: string | null | undefined };
  readonly approvals?: readonly PendingApprovalDto[] | undefined;
  readonly openClarificationCount?: number | undefined;
  readonly assigneeLabel?: string | null | undefined;
  readonly deliverableSummary?: string | null | undefined;
  readonly onOpenDetail: (taskId: string) => void;
  readonly onOpenConversation?: ((taskId: string) => void) | undefined;
  readonly selected?: boolean | undefined;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}

export function TaskCard({
  task,
  approvals,
  openClarificationCount = 0,
  assigneeLabel,
  deliverableSummary,
  onOpenDetail,
  onOpenConversation,
  selected = false,
  compact = false,
  className,
}: TaskCardProps) {
  const pendingApprovalCount =
    approvals !== undefined
      ? approvals.filter((item) => item.taskId === task.taskId).length
      : 0;

  const statusDisplay = getTaskStatusDisplay(
    {
      status: task.status,
      paused: task.paused ?? false,
      steps: task.steps,
      ...(task.businessStatus !== undefined ? { businessStatus: task.businessStatus } : {}),
    },
    {
      pendingApprovalCount,
      openClarificationCount,
    },
  );
  const progress = computeRealTaskProgress(task);
  const relativeTime = formatRelativeTime(task.updatedAt);

  const activeSteps = task.steps.filter((step) => step.inActivePlan !== false);
  const firstStepBlocker = activeSteps.find(
    (step) => typeof step.blockedReason === 'string' && step.blockedReason.trim().length > 0,
  )?.blockedReason;
  const sanitizedBlocker = sanitizeBlockedReasonForUser(
    task.blockedReason ?? firstStepBlocker ?? task.pausedReason ?? null,
  );

  // At most ONE concise urgent alert chip alongside the single primary status indicator
  let alertChip: { readonly label: string; readonly tone: 'warning' | 'danger' } | null = null;
  if (pendingApprovalCount > 0) {
    alertChip = { label: `${pendingApprovalCount} 项待审批`, tone: 'warning' };
  } else if (openClarificationCount > 0) {
    alertChip = { label: `${openClarificationCount} 项待补充`, tone: 'warning' };
  } else if (progress.verifyingSteps > 0) {
    alertChip = { label: `${progress.verifyingSteps} 步待验收`, tone: 'warning' };
  }

  const hasGoal = task.goal.trim().length > 0;
  const hasAssignee =
    assigneeLabel !== undefined && assigneeLabel !== null && assigneeLabel.trim().length > 0;
  const hasDeliverableSummary =
    deliverableSummary !== undefined &&
    deliverableSummary !== null &&
    deliverableSummary.trim().length > 0;

  const classes = [
    'ds-task-card',
    selected ? 'ds-task-card--selected' : '',
    compact ? 'ds-task-card--compact' : '',
    className?.trim() ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <article className={classes} data-task-id={task.taskId}>
      <div className="ds-task-card-header">
        <button
          type="button"
          className="ds-task-card-title-btn"
          onClick={() => onOpenDetail(task.taskId)}
        >
          {task.title}
        </button>

        <div className="ds-task-card-status-row">
          <StatusIndicator
            label={statusDisplay.userLabel}
            tone={statusDisplay.tone}
            pulse={statusDisplay.active === true}
            size="sm"
          />
          {alertChip !== null && (
            <Badge tone={alertChip.tone} size="sm">
              {alertChip.label}
            </Badge>
          )}
        </div>
      </div>

      {hasGoal && <p className="ds-task-card-goal">{task.goal.trim()}</p>}

      {progress.totalActiveSteps > 0 && progress.percent !== null && (
        <div className="ds-task-card-progress">
          <Progress
            value={progress.percent}
            label="步骤进度"
            detail={`${progress.completedSteps}/${progress.totalActiveSteps} 步已完成`}
            tone={statusDisplay.tone}
            size="sm"
          />
        </div>
      )}

      {sanitizedBlocker !== null && (
        <div className="ds-task-card-alert" role="status">
          {sanitizedBlocker}
        </div>
      )}

      {!compact && hasDeliverableSummary && (
        <div className="ds-task-card-deliverable">
          <span className="ds-task-card-deliverable-text">
            <span className="ds-task-card-deliverable-label">最新成果：</span>
            {deliverableSummary.trim()}
          </span>
        </div>
      )}

      <div className="ds-task-card-footer">
        <div className="ds-task-card-meta">
          {hasAssignee && (
            <span className="ds-task-card-assignee">
              <AgentAvatar name={assigneeLabel.trim()} size="sm" />
              <span>{assigneeLabel.trim()}</span>
            </span>
          )}
          <span className="ds-task-card-time">更新于 {relativeTime}</span>
        </div>

        <div className="ds-task-card-actions">
          {onOpenConversation !== undefined && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onOpenConversation(task.taskId)}
            >
              进入对话
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onOpenDetail(task.taskId)}
          >
            查看详情
          </Button>
        </div>
      </div>
    </article>
  );
}
