import { useEffect, useState, type RefObject } from 'react';
import type {
  CancelTaskInDeskResponseDto,
  OpenClarificationDto,
  PendingApprovalDto,
  SessionIdentityDto,
  TaskDeliverableStepUserDto,
  TaskDeliverablesUserDto,
  TaskDto,
} from '../../api';
import type { GuardState } from '../../app/providers/WorkspaceDataProvider';
import { MarkdownView } from '../../components/MarkdownView';
import {
  ApprovalCard,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Progress,
  StatusIndicator,
  Textarea,
} from '../../design-system/components';
import {
  computeRealTaskProgress,
  formatFriendlyUsd,
  formatUnavailableDeliverableMessage,
  getStepStatusDisplay,
  getTaskStatusDisplay,
  isTerminalStatus,
  mergeClarificationOptionDraft,
  sanitizeBlockedReasonForUser,
} from '../../design-system/status/status-map';
import {
  mergeCancelExternalActions,
  type TaskNotice,
} from './conversation-types';
import { MediaAttachmentCard } from './MediaAttachmentCard';

export interface TaskContextRailProps {
  readonly session: SessionIdentityDto | null;
  readonly guardState: GuardState;
  readonly isGuardActive: boolean;
  readonly guardBlockedReason: string | null;

  readonly activeTaskId: string | null;
  readonly activeTask: TaskDto | null;
  readonly activeDeliverables: TaskDeliverablesUserDto | null;
  readonly loadingActiveDeliverables: boolean;
  readonly activeDeliverablesError: string | null;
  readonly activeTaskApprovals: readonly PendingApprovalDto[];
  readonly allPendingApprovals: readonly PendingApprovalDto[];
  readonly tasks: readonly TaskDto[];
  readonly activeTaskNotice: TaskNotice | null;
  readonly activeCancelReceipt: CancelTaskInDeskResponseDto | null;

  readonly readyUploadCount: number;
  readonly verifyingStepId: string | null;
  readonly taskActionBusyId: string | null;
  readonly approvingId: string | null;
  readonly approvalFeedback: TaskNotice | null;
  readonly reviewNotesByStepId: Readonly<Record<string, string>>;
  readonly clarificationDraftById: Readonly<Record<string, string>>;
  readonly clarificationAttachReadyById: Readonly<Record<string, boolean>>;
  readonly answeringClarificationId: string | null;
  readonly clarificationErrorById: Readonly<Record<string, string>>;
  readonly clarificationInputRefs?: RefObject<Map<string, HTMLTextAreaElement>>;

  readonly onRefreshTaskContext: () => void;
  readonly onOpenTaskDetail: (taskId: string) => void;
  readonly onOpenApprovalsPage: () => void;
  readonly onOpenTasksPage: () => void;
  readonly onSelectTaskThread: (taskId: string) => void;

  readonly onPauseOrResumeTask: (
    taskId: string,
    action: 'pause' | 'resume',
    expectedVersion?: number,
  ) => void;
  readonly onCancelTask: (taskId: string, expectedVersion?: number, reason?: string) => void;
  readonly onTransitionTask: (
    taskId: string,
    targetStatus: 'READY' | 'COMPLETED' | 'FAILED',
    expectedVersion: number,
  ) => void;
  readonly onApproveAction: (approval: PendingApprovalDto, reviewRef: string) => void;
  readonly onSetReviewNote: (stepId: string, text: string) => void;
  readonly onStartReviewDiscussion: (
    taskId: string,
    taskTitle: string,
    step: TaskDeliverableStepUserDto,
  ) => void;
  readonly onVerifyStep: (
    taskId: string,
    step: TaskDeliverableStepUserDto,
    verdict: 'PASS' | 'RETRY' | 'FAIL',
  ) => void;
  readonly onSetClarificationDraft: (clarificationId: string, text: string) => void;
  readonly onSetClarificationAttachReady: (clarificationId: string, attach: boolean) => void;
  readonly onAnswerClarification: (clarification: OpenClarificationDto) => void;
}

export function TaskContextRail({
  session,
  guardState,
  isGuardActive,
  guardBlockedReason,
  activeTaskId,
  activeTask,
  activeDeliverables,
  loadingActiveDeliverables,
  activeDeliverablesError,
  activeTaskApprovals,
  allPendingApprovals,
  tasks,
  activeTaskNotice,
  activeCancelReceipt,
  readyUploadCount,
  verifyingStepId,
  taskActionBusyId,
  approvingId,
  approvalFeedback,
  reviewNotesByStepId,
  clarificationDraftById,
  clarificationAttachReadyById,
  answeringClarificationId,
  clarificationErrorById,
  clarificationInputRefs,
  onRefreshTaskContext,
  onOpenTaskDetail,
  onOpenApprovalsPage,
  onOpenTasksPage,
  onSelectTaskThread,
  onPauseOrResumeTask,
  onCancelTask,
  onTransitionTask,
  onApproveAction,
  onSetReviewNote,
  onStartReviewDiscussion,
  onVerifyStep,
  onSetClarificationDraft,
  onSetClarificationAttachReady,
  onAnswerClarification,
}: TaskContextRailProps) {
  const [cancelDialogOpen, setCancelDialogOpen] = useState<boolean>(false);
  const [cancelReason, setCancelReason] = useState<string>('');
  const [terminateDialogOpen, setTerminateDialogOpen] = useState<boolean>(false);
  const [rejectConfirm, setRejectConfirm] = useState<{
    readonly taskId: string;
    readonly taskTitle: string;
    readonly stepId: string;
    readonly stepTitle: string;
    readonly resultId: string;
  } | null>(null);
  const [staleRejectNotice, setStaleRejectNotice] = useState<{
    readonly taskId: string;
    readonly stepId: string;
    readonly text: string;
  } | null>(null);

  useEffect(() => {
    setStaleRejectNotice((prev) => (prev !== null && prev.taskId !== activeTaskId ? null : prev));
  }, [activeTaskId]);

  useEffect(() => {
    if (rejectConfirm === null) {
      return;
    }
    if (activeTaskId !== rejectConfirm.taskId) {
      setRejectConfirm(null);
      return;
    }
    if (loadingActiveDeliverables) {
      return;
    }
    const match = activeDeliverables?.steps.find((s) => s.stepId === rejectConfirm.stepId);
    const isVerifying =
      match !== undefined &&
      (match.status.toUpperCase() === 'VERIFYING' || match.reviewStatus === 'PENDING_REVIEW');
    const currentResultId = match?.resultId?.trim() ?? '';
    if (!isVerifying || currentResultId !== rejectConfirm.resultId.trim()) {
      setStaleRejectNotice({
        taskId: rejectConfirm.taskId,
        stepId: rejectConfirm.stepId,
        text: `「${rejectConfirm.stepTitle}」的交付成果已刷新或状态已变更，原结果凭据已失效。请重新审阅最新成果后再确认标记失败。`,
      });
      setRejectConfirm(null);
    }
  }, [activeDeliverables?.steps, activeTaskId, loadingActiveDeliverables, rejectConfirm]);

  // Inbox mode: show helpful quick context & attention shortcuts
  if (activeTaskId === null) {
    const attentionTasks = tasks
      .filter((t) => {
        const st = t.status.toUpperCase();
        return (
          st === 'VERIFYING' ||
          st === 'WAITING_APPROVAL' ||
          t.steps.some((s) => s.inActivePlan !== false && s.status.toUpperCase() === 'VERIFYING')
        );
      })
      .slice(0, 4);

    const runningTasks = tasks
      .filter((t) => {
        const st = t.status.toUpperCase();
        return (st === 'ACTIVE' || st === 'RUNNING' || st === 'READY') && t.paused !== true;
      })
      .slice(0, 4);

    return (
      <aside className="conv-rail" aria-label="工作区上下文">
        <div className="conv-rail-scroll">
          <section className="conv-rail-card">
            <h3 className="conv-rail-section-title">总台协作说明</h3>
            <p className="conv-rail-desc">
              在这里用业务语言说出目标，AI 助理会先为你整理执行计划与验收标准；你确认启动后，系统会为该任务自动建立专属对话与执行追踪栏。
            </p>
            <div className="conv-rail-quick-links">
              <Button variant="secondary" size="sm" onClick={onOpenTasksPage}>
                查看我的任务
              </Button>
              <Button variant="secondary" size="sm" onClick={onOpenApprovalsPage}>
                待我审批
                {allPendingApprovals.length > 0 ? `（${allPendingApprovals.length}）` : ''}
              </Button>
            </div>
          </section>

          {attentionTasks.length > 0 && (
            <section className="conv-rail-card">
              <div className="conv-rail-card-head">
                <h3 className="conv-rail-section-title">待你验收或确认</h3>
                <Badge tone="warning" size="sm">
                  {attentionTasks.length}
                </Badge>
              </div>
              <div className="conv-rail-task-list">
                {attentionTasks.map((task) => {
                  const display = getTaskStatusDisplay(task, {
                    pendingApprovalCount: allPendingApprovals.filter((a) => a.taskId === task.taskId)
                      .length,
                  });
                  return (
                    <button
                      key={task.taskId}
                      type="button"
                      className="conv-rail-task-btn"
                      onClick={() => onSelectTaskThread(task.taskId)}
                    >
                      <span className="conv-rail-task-title">{task.title}</span>
                      <StatusIndicator label={display.userLabel} tone={display.tone} size="sm" />
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {runningTasks.length > 0 && (
            <section className="conv-rail-card">
              <div className="conv-rail-card-head">
                <h3 className="conv-rail-section-title">正在推进的任务</h3>
                <Badge tone="primary" size="sm">
                  {runningTasks.length}
                </Badge>
              </div>
              <div className="conv-rail-task-list">
                {runningTasks.map((task) => {
                  const display = getTaskStatusDisplay(task);
                  const prog = computeRealTaskProgress(task);
                  return (
                    <button
                      key={task.taskId}
                      type="button"
                      className="conv-rail-task-btn"
                      onClick={() => onSelectTaskThread(task.taskId)}
                    >
                      <span className="conv-rail-task-title">{task.title}</span>
                      <span className="conv-rail-task-meta">
                        {prog.totalActiveSteps > 0
                          ? `已完成 ${prog.completedSteps}/${prog.totalActiveSteps} 步`
                          : display.userLabel}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </aside>
    );
  }

  // Task Thread Context Rail
  const taskTitle = activeDeliverables?.title ?? activeTask?.title ?? '任务上下文';
  const taskStatus = activeDeliverables?.status ?? activeTask?.status ?? 'ACTIVE';
  const taskVersion = activeDeliverables?.version ?? activeTask?.version;
  const planVersion = activeDeliverables?.planVersion ?? activeTask?.planVersion ?? 1;
  const isPaused = activeDeliverables?.paused === true || activeTask?.paused === true;
  const isTerminal = isTerminalStatus(taskStatus);
  const openClarifications = activeDeliverables?.openClarifications ?? [];
  const supersededSteps = activeDeliverables?.supersededSteps ?? [];
  const inputAttachments = activeDeliverables?.inputAttachments ?? [];

  const statusDisplay =
    activeTask !== null
      ? getTaskStatusDisplay(activeTask, {
          pendingApprovalCount: activeTaskApprovals.length,
          openClarificationCount: openClarifications.length,
        })
      : getTaskStatusDisplay(
          {
            status: taskStatus,
            paused: isPaused,
            steps: [],
            businessStatus: activeDeliverables?.businessStatus ?? null,
          },
          {
            pendingApprovalCount: activeTaskApprovals.length,
            openClarificationCount: openClarifications.length,
          },
        );

  const realProgress =
    activeTask !== null
      ? computeRealTaskProgress(activeTask)
      : activeDeliverables !== null && activeDeliverables.steps.length > 0
        ? computeRealTaskProgress({
            steps: activeDeliverables.steps.map((s) => ({
              stepId: s.stepId,
              stepKey: s.stepId,
              title: s.title,
              executionTier: 'T1',
              capabilityRef: null,
              status: s.status,
              epoch: 1,
              maxRetries: 1,
              retryCount: 0,
              assignedPrincipalId: null,
              envelopeId: null,
              version: 1,
              inActivePlan: true,
            })),
          })
        : {
            totalActiveSteps: 0,
            completedSteps: 0,
            verifyingSteps: 0,
            runningSteps: 0,
            percent: null,
          };

  const sanitizedBlockedReason = sanitizeBlockedReasonForUser(
    activeDeliverables?.blockedReason ?? activeTask?.blockedReason,
  );
  const controlBusy =
    !isGuardActive ||
    taskActionBusyId !== null ||
    verifyingStepId !== null ||
    answeringClarificationId !== null;
  const isTaskMutating = taskActionBusyId === activeTaskId;
  const isHumanPrincipal = session?.kind === 'human';

  // Merge step data from real activeDeliverables.steps (richer) with fallback to activeTask.steps
  const deliverableStepById = new Map<string, TaskDeliverableStepUserDto>();
  for (const dStep of activeDeliverables?.steps ?? []) {
    deliverableStepById.set(dStep.stepId, dStep);
  }
  const activePlanTaskSteps = (activeTask?.steps ?? []).filter((s) => s.inActivePlan !== false);

  return (
    <aside className="conv-rail" aria-label="任务计划与执行上下文">
      <div className="conv-rail-scroll">
        {/* 1. Task Overview & Progress Card */}
        <section className="conv-rail-card">
          <div className="conv-rail-card-head">
            <StatusIndicator
              label={statusDisplay.userLabel}
              tone={statusDisplay.tone}
              pulse={statusDisplay.active === true}
              size="sm"
            />
            <div className="conv-rail-badges">
              <Badge tone="neutral" size="sm">
                第 {planVersion} 版计划
              </Badge>
              {activeDeliverables?.actualCostUsdFormatted !== undefined &&
                activeDeliverables.actualCostUsdFormatted !== null &&
                activeDeliverables.actualCostUsdFormatted.trim().length > 0 && (
                  <Badge tone="neutral" size="sm">
                    {formatFriendlyUsd(activeDeliverables.actualCostUsdFormatted)}
                  </Badge>
                )}
            </div>
          </div>

          <h3 className="conv-rail-task-heading">{taskTitle}</h3>

          {realProgress.totalActiveSteps > 0 && (
            <Progress
              value={realProgress.percent}
              label="执行进度"
              detail={`${realProgress.completedSteps} / ${realProgress.totalActiveSteps} 步已完成`}
              tone={
                statusDisplay.tone === 'danger'
                  ? 'danger'
                  : statusDisplay.tone === 'success'
                    ? 'success'
                    : 'primary'
              }
              size="sm"
            />
          )}

          {activeDeliverables?.statusNarrative !== undefined &&
            activeDeliverables.statusNarrative !== null && (
              <div className="conv-rail-narrative">
                {activeDeliverables.statusNarrative.completedSummary.trim().length > 0 && (
                  <p>{activeDeliverables.statusNarrative.completedSummary}</p>
                )}
                {activeDeliverables.statusNarrative.nextSummary.trim().length > 0 && (
                  <p className="conv-rail-narrative-next">
                    下一步：{activeDeliverables.statusNarrative.nextSummary}
                  </p>
                )}
              </div>
            )}

          {sanitizedBlockedReason !== null && (
            <div className="conv-inline-alert conv-inline-alert--warning" role="alert">
              {sanitizedBlockedReason}
            </div>
          )}

          {activeTaskNotice !== null && (
            <div
              className={`conv-inline-alert ${
                activeTaskNotice.tone === 'warn'
                  ? 'conv-inline-alert--warning'
                  : 'conv-inline-alert--info'
              }`}
              role="status"
            >
              {activeTaskNotice.text}
            </div>
          )}

          <div className="conv-rail-actions">
            <Button
              variant="secondary"
              size="sm"
              fullWidth
              onClick={() => onOpenTaskDetail(activeTaskId)}
            >
              查看完整任务详情
            </Button>

            {!isTerminal && (
              <div className="conv-rail-control-row">
                {taskStatus.toUpperCase() === 'DRAFT' && taskVersion !== undefined && (
                  <Button
                    variant="primary"
                    size="sm"
                    loading={isTaskMutating}
                    disabled={controlBusy}
                    onClick={() => onTransitionTask(activeTaskId, 'READY', taskVersion)}
                  >
                    启动执行
                  </Button>
                )}

                {taskStatus.toUpperCase() !== 'DRAFT' &&
                  (isPaused ? (
                    <Button
                      variant="success"
                      size="sm"
                      loading={isTaskMutating}
                      disabled={controlBusy}
                      onClick={() => onPauseOrResumeTask(activeTaskId, 'resume', taskVersion)}
                    >
                      继续执行
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={isTaskMutating}
                      disabled={controlBusy}
                      onClick={() => onPauseOrResumeTask(activeTaskId, 'pause', taskVersion)}
                    >
                      暂停
                    </Button>
                  ))}

                {activeDeliverables?.canCompleteTask === true && taskVersion !== undefined && (
                  <Button
                    variant="success"
                    size="sm"
                    loading={isTaskMutating}
                    disabled={controlBusy}
                    onClick={() => onTransitionTask(activeTaskId, 'COMPLETED', taskVersion)}
                  >
                    确认结案
                  </Button>
                )}

                {activeDeliverables?.hasFailedSteps === true && taskVersion !== undefined && (
                  <Button
                    variant="danger"
                    size="sm"
                    loading={isTaskMutating}
                    disabled={controlBusy}
                    onClick={() => setTerminateDialogOpen(true)}
                  >
                    终止任务
                  </Button>
                )}

                <Button
                  variant="ghost"
                  size="sm"
                  disabled={controlBusy}
                  onClick={() => {
                    setCancelReason('');
                    setCancelDialogOpen(true);
                  }}
                >
                  取消任务
                </Button>
              </div>
            )}
          </div>

          {activeCancelReceipt !== null && (
            <div className="conv-cancel-receipt" role="status">
              <div className="conv-detail-label">任务取消回执</div>
              {(activeCancelReceipt.cancelledStepKeys?.length ?? 0) > 0 && (
                <p>已中止 {activeCancelReceipt.cancelledStepKeys?.length ?? 0} 个未完成步骤。</p>
              )}
              {(activeCancelReceipt.alreadyCompletedStepKeys?.length ?? 0) > 0 && (
                <p>
                  已保留 {activeCancelReceipt.alreadyCompletedStepKeys?.length ?? 0} 个已完成产出。
                </p>
              )}
              {(() => {
                const ext = mergeCancelExternalActions(activeCancelReceipt);
                return ext.length > 0 ? (
                  <p>已提交的外部操作：{ext.join('；')}</p>
                ) : null;
              })()}
            </div>
          )}
        </section>

        {/* 2. Pending Action Approvals for this task (INV-2 via shared ApprovalCard) */}
        {activeTaskApprovals.length > 0 && (
          <section className="conv-rail-card">
            <div className="conv-rail-card-head">
              <h3 className="conv-rail-section-title">待你审批的外部动作</h3>
              <Badge tone="warning" size="sm" dot>
                {activeTaskApprovals.length}
              </Badge>
            </div>
            {approvalFeedback !== null && (
              <div
                className={`conv-inline-alert ${
                  approvalFeedback.tone === 'warn'
                    ? 'conv-inline-alert--warning'
                    : 'conv-inline-alert--info'
                }`}
                role="status"
              >
                {approvalFeedback.text}
              </div>
            )}
            <div className="conv-rail-stack">
              {activeTaskApprovals.map((approval) => (
                <ApprovalCard
                  key={approval.approvalId}
                  approval={approval}
                  session={session}
                  taskTitle={taskTitle}
                  companyStopped={guardState === 'stopped'}
                  guardBlockedReason={guardBlockedReason}
                  approving={approvingId === approval.approvalId}
                  onApprove={onApproveAction}
                />
              ))}
            </div>
          </section>
        )}

        {/* 3. Open Clarifications (INV-1: human-only reply form) */}
        {openClarifications.length > 0 && (
          <section className="conv-rail-card conv-rail-card--attention">
            <div className="conv-rail-card-head">
              <h3 className="conv-rail-section-title">待澄清问题</h3>
              <Badge tone="warning" size="sm" dot>
                {openClarifications.length}
              </Badge>
            </div>

            <div className="conv-rail-stack">
              {openClarifications.map((clar) => {
                const draftText = clarificationDraftById[clar.clarificationId] ?? '';
                const attachReady = clarificationAttachReadyById[clar.clarificationId] !== false;
                const clarError = clarificationErrorById[clar.clarificationId];
                const isSubmitting = answeringClarificationId === clar.clarificationId;

                return (
                  <div key={clar.clarificationId} className="conv-clarification-item">
                    <div className="conv-clarification-step">{clar.stepTitle}</div>
                    <p className="conv-clarification-question">{clar.question}</p>
                    {clar.rationale.trim().length > 0 && (
                      <p className="conv-clarification-rationale">{clar.rationale}</p>
                    )}

                    {clar.options.length > 0 && isHumanPrincipal && (
                      <div className="conv-chip-row">
                        {clar.options.map((option, idx) => (
                          <button
                            key={`${clar.clarificationId}-opt-${idx}`}
                            type="button"
                            className="conv-chip"
                            disabled={!isGuardActive || isSubmitting}
                            onClick={() =>
                              onSetClarificationDraft(
                                clar.clarificationId,
                                mergeClarificationOptionDraft(draftText, option, clar.options),
                              )
                            }
                          >
                            {option}
                          </button>
                        ))}
                      </div>
                    )}

                    {clar.requiredMaterials.length > 0 && (
                      <div className="conv-clarification-materials">
                        <span className="conv-detail-label">建议补充材料：</span>
                        <span>{clar.requiredMaterials.join('、')}</span>
                      </div>
                    )}

                    {!isHumanPrincipal ? (
                      <div className="conv-inline-alert conv-inline-alert--info" role="status">
                        当前为非人工账号，澄清问题仅支持只读查看。
                      </div>
                    ) : (
                      <div className="conv-clarification-form">
                        <textarea
                          ref={(node) => {
                            if (clarificationInputRefs?.current !== undefined) {
                              if (node !== null) {
                                clarificationInputRefs.current.set(clar.clarificationId, node);
                              } else {
                                clarificationInputRefs.current.delete(clar.clarificationId);
                              }
                            }
                          }}
                          className="ds-textarea"
                          rows={2}
                          value={draftText}
                          disabled={!isGuardActive || isSubmitting}
                          placeholder="输入你的补充说明或确认方案…"
                          aria-label={`回答澄清问题：${clar.stepTitle}`}
                          onChange={(e) =>
                            onSetClarificationDraft(clar.clarificationId, e.target.value)
                          }
                        />

                        {readyUploadCount > 0 && (
                          <label className="conv-checkbox-row">
                            <input
                              type="checkbox"
                              checked={attachReady}
                              disabled={!isGuardActive || isSubmitting}
                              onChange={(e) =>
                                onSetClarificationAttachReady(
                                  clar.clarificationId,
                                  e.target.checked,
                                )
                              }
                            />
                            <span>同时附带对话框已上传的 {readyUploadCount} 个素材</span>
                          </label>
                        )}

                        {clarError !== undefined && (
                          <ErrorState compact title="无法提交补充说明" message={clarError} />
                        )}

                        <Button
                          variant="primary"
                          size="sm"
                          loading={isSubmitting}
                          disabled={
                            !isGuardActive ||
                            answeringClarificationId !== null ||
                            (draftText.trim().length === 0 && (!attachReady || readyUploadCount === 0))
                          }
                          onClick={() => onAnswerClarification(clar)}
                        >
                          提交补充信息
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 4. Real Execution Stages & Deliverables / Inline Verification */}
        <section className="conv-rail-card">
          <div className="conv-rail-card-head">
            <h3 className="conv-rail-section-title">执行计划与阶段产出</h3>
            <Button variant="ghost" size="sm" onClick={onRefreshTaskContext}>
              刷新
            </Button>
          </div>

          {activeDeliverablesError !== null && (
            <ErrorState
              compact
              title="加载任务产出失败"
              message={activeDeliverablesError}
              onRetry={onRefreshTaskContext}
            />
          )}

          {staleRejectNotice !== null && staleRejectNotice.taskId === activeTaskId && (
            <div className="conv-inline-alert conv-inline-alert--warning" role="alert">
              {staleRejectNotice.text}
            </div>
          )}

          {loadingActiveDeliverables && activeDeliverables === null ? (
            <LoadingState compact label="正在加载执行阶段与成果…" />
          ) : activeDeliverables !== null && activeDeliverables.steps.length > 0 ? (
            <ol className="conv-stage-list">
              {activeDeliverables.steps.map((step, index) => {
                const display = getStepStatusDisplay({
                  status: step.status,
                  inActivePlan: true,
                  businessStatus: step.businessStatus,
                });
                const isVerifyingStep =
                  step.status.toUpperCase() === 'VERIFYING' ||
                  step.reviewStatus === 'PENDING_REVIEW';
                const hasResultId = step.resultId !== null && step.resultId.trim().length > 0;
                const verifyDisabled =
                  loadingActiveDeliverables ||
                  !hasResultId ||
                  !isGuardActive ||
                  verifyingStepId !== null;
                const isVerifyingThis = verifyingStepId === step.stepId;
                const reviewNotes = reviewNotesByStepId[step.stepId] ?? '';
                const hasDeliverableText =
                  step.deliverableText !== null && step.deliverableText.trim().length > 0;
                const mediaItems = step.mediaDeliverables ?? [];

                return (
                  <li
                    key={step.stepId}
                    className={`conv-stage-item${
                      isVerifyingStep ? ' conv-stage-item--verifying' : ''
                    }`}
                  >
                    <div className="conv-stage-head">
                      <span className="conv-stage-index">{index + 1}</span>
                      <span className="conv-stage-title">{step.title}</span>
                      <StatusIndicator
                        label={display.userLabel}
                        tone={display.tone}
                        pulse={display.active === true}
                        size="sm"
                      />
                    </div>

                    {step.summary !== null && step.summary.trim().length > 0 && (
                      <p className="conv-stage-summary">{step.summary.trim()}</p>
                    )}

                    {(() => {
                      const taskStepFallback = activeTask?.steps.find(
                        (s) => s.stepId === step.stepId,
                      );
                      const stepBlockedNotice = sanitizeBlockedReasonForUser(
                        step.blockedNextAction ?? taskStepFallback?.blockedReason ?? null,
                      );
                      return stepBlockedNotice !== null ? (
                        <div className="conv-inline-alert conv-inline-alert--warning" role="alert">
                          {stepBlockedNotice}
                        </div>
                      ) : null;
                    })()}

                    {/* Media deliverables for this step */}
                    {mediaItems.length > 0 && (
                      <div className="conv-stage-media">
                        {mediaItems.map((media) => (
                          <MediaAttachmentCard
                            key={`${step.stepId}-media-${media.attachmentId}`}
                            attachment={media}
                            variant="deliverable"
                          />
                        ))}
                      </div>
                    )}

                    {/* Expandable deliverable text preview */}
                    {hasDeliverableText ? (
                      <details className="conv-stage-preview" open={isVerifyingStep}>
                        <summary>
                          {isVerifyingStep ? '展开 / 收起待验收正文' : '查看本步交付正文'}
                        </summary>
                        <div className="conv-stage-preview-body">
                          <MarkdownView content={step.deliverableText ?? ''} />
                          {step.deliverableTruncated && (
                            <p className="conv-inline-hint">
                              内容较长已截取摘要展示，可点击上方「查看完整任务详情」查阅全文。
                            </p>
                          )}
                        </div>
                      </details>
                    ) : step.deliverableUnavailableReason !== null ? (
                      <p className="conv-inline-hint">
                        {formatUnavailableDeliverableMessage(step.deliverableUnavailableReason)}
                      </p>
                    ) : null}

                    {/* Inline Step Verification Controls (INV-3: strictly bound to expectedResultId) */}
                    {isVerifyingStep && (
                      <div className="conv-verify-box">
                        <Textarea
                          label="验收说明或修改意见（可选）"
                          rows={2}
                          value={reviewNotes}
                          disabled={!isGuardActive || isVerifyingThis}
                          placeholder="若需调整，请写明具体修改要求，或点击左侧消息的「一键填入修改意见」…"
                          onChange={(e) => onSetReviewNote(step.stepId, e.target.value)}
                        />

                        {!hasResultId ? (
                          <p className="conv-inline-hint">
                            正在同步该步骤的成果版本号，同步完成后可提交验收结论。
                          </p>
                        ) : loadingActiveDeliverables ? (
                          <p className="conv-inline-hint">
                            正在刷新该步骤的最新交付成果，刷新完成后可提交验收结论。
                          </p>
                        ) : null}

                        <div className="conv-verify-actions">
                          <Button
                            variant="success"
                            size="sm"
                            loading={isVerifyingThis}
                            disabled={verifyDisabled}
                            onClick={() => onVerifyStep(activeTaskId, step, 'PASS')}
                          >
                            验收通过
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={verifyDisabled || !step.canRetry}
                            onClick={() => onVerifyStep(activeTaskId, step, 'RETRY')}
                          >
                            {step.retriesExhausted ? '重试次数已满' : '退回修改'}
                          </Button>
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={verifyDisabled}
                            onClick={() => {
                              if (step.resultId !== null && step.resultId.trim().length > 0) {
                                setStaleRejectNotice(null);
                                setRejectConfirm({
                                  taskId: activeTaskId,
                                  taskTitle,
                                  stepId: step.stepId,
                                  stepTitle: step.title,
                                  resultId: step.resultId,
                                });
                              }
                            }}
                          >
                            标记失败
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              onStartReviewDiscussion(activeTaskId, taskTitle, step)
                            }
                          >
                            围绕此步讨论
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          ) : activePlanTaskSteps.length > 0 ? (
            <ol className="conv-stage-list">
              {activePlanTaskSteps.map((step, index) => {
                const display = getStepStatusDisplay(step);
                const dStep = deliverableStepById.get(step.stepId);
                return (
                  <li key={step.stepId} className="conv-stage-item">
                    <div className="conv-stage-head">
                      <span className="conv-stage-index">{index + 1}</span>
                      <span className="conv-stage-title">{step.title}</span>
                      <StatusIndicator
                        label={display.userLabel}
                        tone={display.tone}
                        pulse={display.active === true}
                        size="sm"
                      />
                    </div>
                    {dStep?.summary !== undefined &&
                      dStep.summary !== null &&
                      dStep.summary.trim().length > 0 && (
                        <p className="conv-stage-summary">{dStep.summary.trim()}</p>
                      )}
                    {(() => {
                      const fallbackNotice = sanitizeBlockedReasonForUser(
                        dStep?.blockedNextAction ?? step.blockedReason ?? null,
                      );
                      return fallbackNotice !== null ? (
                        <div className="conv-inline-alert conv-inline-alert--warning" role="alert">
                          {fallbackNotice}
                        </div>
                      ) : null;
                    })()}
                  </li>
                );
              })}
            </ol>
          ) : (
            <EmptyState
              compact
              title="暂无执行阶段记录"
              description="任务开始执行后，各阶段进度和交付产出将实时同步到这里。"
            />
          )}

          {supersededSteps.length > 0 && (
            <details className="conv-superseded-details">
              <summary>查看历史已替换步骤（{supersededSteps.length}）</summary>
              <ul className="conv-superseded-list">
                {supersededSteps.map((s) => (
                  <li key={s.stepId} className="conv-superseded-item">
                    <span>{s.title}</span>
                    <Badge tone="neutral" size="sm">
                      第 {s.planVersion} 版 · 已替换
                    </Badge>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>

        {/* 5. Input Materials */}
        {inputAttachments.length > 0 && (
          <section className="conv-rail-card">
            <div className="conv-rail-card-head">
              <h3 className="conv-rail-section-title">任务输入素材</h3>
              <Badge tone="neutral" size="sm">
                {inputAttachments.length}
              </Badge>
            </div>
            <div className="conv-rail-stack">
              {inputAttachments.map((att) => (
                <MediaAttachmentCard
                  key={`input-${att.attachmentId}`}
                  attachment={att}
                  variant="input"
                />
              ))}
            </div>
          </section>
        )}
      </div>

      {/* Cancel Task ConfirmDialog */}
      <ConfirmDialog
        open={cancelDialogOpen}
        onClose={() => setCancelDialogOpen(false)}
        onConfirm={() => {
          setCancelDialogOpen(false);
          onCancelTask(activeTaskId, taskVersion, cancelReason);
        }}
        title="确认取消当前任务？"
        description={`即将取消任务「${taskTitle}」。未完成的步骤将安全中止，已完成的成果会被保留。`}
        confirmLabel="确认取消任务"
        cancelLabel="暂不取消"
        tone="danger"
        busy={isTaskMutating}
      >
        <Textarea
          label="取消原因（可选）"
          rows={2}
          value={cancelReason}
          placeholder="例如：需求变更，改用新方案推进…"
          onChange={(e) => setCancelReason(e.target.value)}
        />
      </ConfirmDialog>

      {/* Terminate Failed Task ConfirmDialog */}
      <ConfirmDialog
        open={terminateDialogOpen}
        onClose={() => setTerminateDialogOpen(false)}
        onConfirm={() => {
          setTerminateDialogOpen(false);
          if (taskVersion !== undefined) {
            onTransitionTask(activeTaskId, 'FAILED', taskVersion);
          }
        }}
        title="确认终止当前任务？"
        description={`任务「${taskTitle}」存在失败步骤，确认终止后任务将结束并不再自动重试。`}
        confirmLabel="确认终止"
        cancelLabel="取消"
        tone="danger"
        busy={isTaskMutating}
      />

      {/* Step FAIL Reject ConfirmDialog strictly bound to step.resultId */}
      <ConfirmDialog
        open={rejectConfirm !== null}
        onClose={() => setRejectConfirm(null)}
        onConfirm={() => {
          if (
            rejectConfirm === null ||
            loadingActiveDeliverables ||
            verifyingStepId !== null ||
            !isGuardActive
          ) {
            return;
          }
          const match = activeDeliverables?.steps.find((s) => s.stepId === rejectConfirm.stepId);
          const isMatchVerifying =
            match !== undefined &&
            (match.status.toUpperCase() === 'VERIFYING' || match.reviewStatus === 'PENDING_REVIEW');
          if (
            activeTaskId !== rejectConfirm.taskId ||
            !isMatchVerifying ||
            match.resultId === null ||
            match.resultId.trim() !== rejectConfirm.resultId.trim()
          ) {
            setStaleRejectNotice({
              taskId: rejectConfirm.taskId,
              stepId: rejectConfirm.stepId,
              text: `「${rejectConfirm.stepTitle}」的交付成果已刷新或状态已变更，原结果凭据已失效。请重新审阅最新成果后再确认标记失败。`,
            });
            setRejectConfirm(null);
            return;
          }
          setStaleRejectNotice(null);
          setRejectConfirm(null);
          onVerifyStep(rejectConfirm.taskId, match, 'FAIL');
        }}
        title="确认标记该步骤失败？"
        description={
          rejectConfirm !== null
            ? `确认将「${rejectConfirm.taskTitle} / ${rejectConfirm.stepTitle}」（结果凭据 ${rejectConfirm.resultId.slice(0, 8)}）标记为验收失败（驳回）吗？提交后该步骤将进入失败状态。`
            : ''
        }
        confirmLabel="确认标记失败"
        cancelLabel="再检查一下"
        tone="danger"
        busy={verifyingStepId !== null || loadingActiveDeliverables}
      >
        {loadingActiveDeliverables ? (
          <p className="conv-inline-hint" role="status">
            正在刷新最新结果，请稍候...
          </p>
        ) : null}
      </ConfirmDialog>
    </aside>
  );
}
