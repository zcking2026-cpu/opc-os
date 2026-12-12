import { useState } from 'react';
import type {
  CapabilityBlockerDto,
  FounderThreadSummaryDto,
  OpenClarificationDto,
  ProposalIntensity,
  SessionIdentityDto,
  TaskDeliverablesUserDto,
  TaskDto,
} from '../../api';
import {
  Badge,
  Button,
  ConfirmDialog,
  ErrorState,
  Input,
  Select,
  Textarea,
  type SelectOption,
} from '../../design-system/components';
import {
  getTaskStatusDisplay,
  mapRawStatus,
} from '../../design-system/status/status-map';
import {
  INTENSITY_LABELS,
  getCapabilityBlockerAlternatives,
  hasValidRevisionBaseVersions,
  isProposalTurnBlocked,
  resolveRevisionTargetTaskId,
  type AppliedReplanState,
  type ChatTurnItem,
  type DraftProposalError,
  type EditableProposalDraft,
  type FocusedReviewTarget,
} from './conversation-types';

const INTENSITY_OPTIONS: readonly SelectOption[] = [
  { value: 'light', label: INTENSITY_LABELS.light },
  { value: 'standard', label: INTENSITY_LABELS.standard },
  { value: 'deep', label: INTENSITY_LABELS.deep },
];

export interface FillReviewTarget {
  readonly taskId: string;
  readonly stepId: string;
  readonly stepTitle: string;
}

export interface StructuredTurnCardsProps {
  readonly turn: ChatTurnItem;
  readonly session: SessionIdentityDto | null;
  readonly activeThread: FounderThreadSummaryDto | null;
  readonly activeTaskId: string | null;
  readonly canUseDesk: boolean;
  readonly isGuardActive: boolean;
  readonly sendingChat: boolean;
  readonly tasksById: ReadonlyMap<string, TaskDto>;
  readonly getDeliverablesForTask: (taskId: string) => TaskDeliverablesUserDto | undefined;
  readonly activeOpenClarifications: readonly OpenClarificationDto[];
  readonly focusedReview: FocusedReviewTarget | null;
  readonly lastAssistantTurnId: string | null;
  readonly filledFeedbackTurnId: string | null;
  readonly confirmingProposalId: string | null;
  readonly draftError: DraftProposalError | undefined;
  readonly proposalCandidateAttachmentIds: readonly string[];
  readonly replanningTurnId: string | null;
  readonly appliedReplan: AppliedReplanState | undefined;
  readonly replanError: string | undefined;
  readonly isReplanMarkedStale: boolean;
  readonly taskActionBusyId: string | null;
  readonly verifyingStepId: string | null;
  readonly resolveStepDisplayName: (taskId: string | null | undefined, stepKey: string) => string;
  readonly onFillReviewNotes: (turn: ChatTurnItem, target: FillReviewTarget) => void;
  readonly onUpdateProposalDraft: (
    turnId: string,
    updater: (curr: EditableProposalDraft) => EditableProposalDraft,
  ) => void;
  readonly onConfirmProposal: (turn: ChatTurnItem) => void;
  readonly onRetryProposalDispatch: (turn: ChatTurnItem) => void;
  readonly onRequestAlternativeProposal: (turn: ChatTurnItem) => void;
  readonly onApplyPlanRevision: (turn: ChatTurnItem) => void;
  readonly onRequestFreshRevisionPreview: (turn: ChatTurnItem, targetTaskId: string | null) => void;
  readonly onPauseOrResumeTask: (taskId: string, action: 'pause' | 'resume') => void;
  readonly onCancelTask: (taskId: string, reason?: string) => void;
  readonly onFollowUpClick: (question: string) => void;
  readonly onSelectTaskThread: (taskId: string, knownThreadId?: string | null) => void;
  readonly onOpenTaskDetail: (taskId: string) => void;
  readonly onOpenApprovalsPage: () => void;
  readonly onFocusClarification?: (clarificationId: string) => void;
}

function renderBlockerItems(
  turnId: string,
  blockers: readonly CapabilityBlockerDto[],
) {
  return (
    <ul className="conv-blocker-list">
      {blockers.map((blocker, idx) => {
        const altList = getCapabilityBlockerAlternatives(blocker);
        return (
          <li key={`${turnId}-blk-${idx}`} className="conv-blocker-item">
            <div className="conv-blocker-cap">{blocker.capability}</div>
            <div className="conv-blocker-row">
              <span className="conv-detail-label">原因：</span>
              <span>{blocker.reason}</span>
            </div>
            {altList.length > 0 && (
              <div className="conv-blocker-row">
                <span className="conv-detail-label">替代建议：</span>
                <span>{altList.join('；')}</span>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function computeFillReviewTarget(
  turn: ChatTurnItem,
  tasksById: ReadonlyMap<string, TaskDto>,
  getDeliverablesForTask: (taskId: string) => TaskDeliverablesUserDto | undefined,
  focusedReview: FocusedReviewTarget | null,
  lastAssistantTurnId: string | null,
): FillReviewTarget | null {
  if (turn.role !== 'assistant' || turn.content.trim().length === 0) {
    return null;
  }
  if (turn.focusTaskId !== undefined && turn.focusStepId !== undefined) {
    const focusedTask = tasksById.get(turn.focusTaskId);
    const focusedStep = focusedTask?.steps.find((s) => s.stepId === turn.focusStepId);
    const cachedDelivStep = getDeliverablesForTask(turn.focusTaskId)?.steps.find(
      (s) => s.stepId === turn.focusStepId,
    );
    if (
      focusedReview?.stepId === turn.focusStepId ||
      focusedStep?.status === 'VERIFYING' ||
      cachedDelivStep?.reviewStatus === 'PENDING_REVIEW'
    ) {
      return {
        taskId: turn.focusTaskId,
        stepId: turn.focusStepId,
        stepTitle:
          turn.focusStepTitle ??
          focusedStep?.title ??
          cachedDelivStep?.title ??
          focusedReview?.stepTitle ??
          '当前步骤',
      };
    }
  }
  if (turn.referencedTasks !== undefined && turn.referencedTasks.length > 0) {
    for (const refTask of turn.referencedTasks) {
      const liveTask = tasksById.get(refTask.taskId);
      const pendingStep = liveTask?.steps.find((s) => s.status === 'VERIFYING');
      if (pendingStep !== undefined) {
        return {
          taskId: refTask.taskId,
          stepId: pendingStep.stepId,
          stepTitle: pendingStep.title,
        };
      }
    }
  }
  if (focusedReview !== null && turn.id === lastAssistantTurnId) {
    return {
      taskId: focusedReview.taskId,
      stepId: focusedReview.stepId,
      stepTitle: focusedReview.stepTitle,
    };
  }
  return null;
}

export function StructuredTurnCards({
  turn,
  session,
  activeThread,
  activeTaskId,
  canUseDesk,
  isGuardActive,
  sendingChat,
  tasksById,
  getDeliverablesForTask,
  activeOpenClarifications,
  focusedReview,
  lastAssistantTurnId,
  filledFeedbackTurnId,
  confirmingProposalId,
  draftError,
  proposalCandidateAttachmentIds,
  replanningTurnId,
  appliedReplan,
  replanError,
  isReplanMarkedStale,
  taskActionBusyId,
  verifyingStepId,
  resolveStepDisplayName,
  onFillReviewNotes,
  onUpdateProposalDraft,
  onConfirmProposal,
  onRetryProposalDispatch,
  onRequestAlternativeProposal,
  onApplyPlanRevision,
  onRequestFreshRevisionPreview,
  onPauseOrResumeTask,
  onCancelTask,
  onFollowUpClick,
  onSelectTaskThread,
  onOpenTaskDetail,
  onOpenApprovalsPage,
  onFocusClarification,
}: StructuredTurnCardsProps) {
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState<boolean>(false);

  const fillReviewTarget = computeFillReviewTarget(
    turn,
    tasksById,
    getDeliverablesForTask,
    focusedReview,
    lastAssistantTurnId,
  );

  const dispatch = turn.dispatch;
  const hasProposalCard =
    turn.proposalId !== undefined && (turn.draft !== undefined || dispatch !== undefined);
  const blockers = turn.capabilityBlockers ?? [];
  const isProposalBlocked = isProposalTurnBlocked(turn);
  const showStandaloneBlockers = !hasProposalCard && blockers.length > 0;

  const matchedOpenClarification =
    turn.clarificationId !== undefined && turn.clarificationId !== null
      ? activeOpenClarifications.find((c) => c.clarificationId === turn.clarificationId) ?? null
      : null;

  const hasClarificationAnswered =
    turn.mode === 'clarification_answered' ||
    (turn.clarificationAnsweredId !== undefined && turn.clarificationAnsweredId !== null);

  const hasAnyStructuredContent =
    fillReviewTarget !== null ||
    turn.degraded === true ||
    hasClarificationAnswered ||
    matchedOpenClarification !== null ||
    turn.mode === 'approval_guidance' ||
    showStandaloneBlockers ||
    (turn.taskControlSuggestion !== undefined && turn.taskControlSuggestion !== null) ||
    (turn.planRevision !== undefined && turn.planRevision !== null) ||
    hasProposalCard ||
    (turn.referencedTasks !== undefined && turn.referencedTasks.length > 0) ||
    (turn.followUpQuestions !== undefined && turn.followUpQuestions.length > 0);

  if (!hasAnyStructuredContent) {
    return null;
  }

  return (
    <div className="conv-structured-stack">
      {/* 1. Review Feedback Quick-Fill Action */}
      {fillReviewTarget !== null && (
        <div className="conv-inline-action-bar">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onFillReviewNotes(turn, fillReviewTarget)}
          >
            {filledFeedbackTurnId === turn.id ? '已填入验收意见框' : '一键填入修改意见'}
          </Button>
          <span className="conv-inline-hint">
            填入「{fillReviewTarget.stepTitle}」的验收意见框
          </span>
        </div>
      )}

      {/* 2. Subtle Degraded Mode Note */}
      {turn.degraded === true && (
        <div className="conv-soft-note">当前为基础汇总模式，以上为最新任务状态整理。</div>
      )}

      {/* 3. Clarification Answered Pill */}
      {hasClarificationAnswered && (
        <div className="conv-status-pill-banner conv-status-pill-banner--success" role="status">
          <Badge tone="success" size="sm" dot>
            已补充确认
          </Badge>
          <span>已记录你的补充说明，相关执行步骤已恢复推进。</span>
        </div>
      )}

      {/* 4. Open Clarification Card */}
      {matchedOpenClarification !== null && (
        <div className="conv-card conv-card--warning" role="region" aria-label="待澄清问题">
          <div className="conv-card-head">
            <Badge tone="warning" size="sm" dot>
              等待你补充信息
            </Badge>
            <span className="conv-card-meta">{matchedOpenClarification.stepTitle}</span>
          </div>
          <p className="conv-card-title">{matchedOpenClarification.question}</p>
          {matchedOpenClarification.rationale.trim().length > 0 && (
            <p className="conv-card-desc">{matchedOpenClarification.rationale}</p>
          )}
          <div className="conv-card-actions">
            {session?.kind === 'human' ? (
              <Button
                variant="primary"
                size="sm"
                onClick={() => onFocusClarification?.(matchedOpenClarification.clarificationId)}
              >
                前往补充答复
              </Button>
            ) : (
              <span className="conv-inline-hint">
                当前为非人工账号，澄清问题仅支持只读查看。
              </span>
            )}
          </div>
        </div>
      )}

      {/* 5. Approval Guidance Banner */}
      {turn.mode === 'approval_guidance' && (
        <div className="conv-card conv-card--info" role="region" aria-label="外部动作审批提示">
          <div className="conv-card-head">
            <Badge tone="warning" size="sm" dot>
              需人工核对授权
            </Badge>
            <span className="conv-card-meta">对话不会自动批准高风险操作</span>
          </div>
          <p className="conv-card-desc">
            涉及对外发送、发布或资金等高风险操作，请展开核对完整业务条款后再亲自批准执行。
          </p>
          <div className="conv-card-actions">
            <Button variant="secondary" size="sm" onClick={onOpenApprovalsPage}>
              前往「待我审批」
            </Button>
          </div>
        </div>
      )}

      {/* 6. Standalone Capability Blocker Card (rendered ONLY when no proposal card exists — zero duplication!) */}
      {showStandaloneBlockers && (
        <div className="conv-card conv-card--danger" role="region" aria-label="能力限制与替代建议">
          <div className="conv-card-head">
            <Badge tone="danger" size="sm" dot>
              能力受限 · 需调整方案
            </Badge>
          </div>
          {renderBlockerItems(turn.id, blockers)}
          <div className="conv-card-actions">
            <Button
              variant="primary"
              size="sm"
              disabled={!canUseDesk || !isGuardActive || sendingChat}
              onClick={() => onRequestAlternativeProposal(turn)}
            >
              按替代建议生成可执行方案
            </Button>
          </div>
        </div>
      )}

      {/* 7. Task Control Suggestion Card */}
      {turn.taskControlSuggestion !== undefined &&
        turn.taskControlSuggestion !== null &&
        (() => {
          const suggestion = turn.taskControlSuggestion;
          const suggestionTaskId =
            turn.focusTaskId ??
            (activeThread?.kind === 'task' ? activeThread.taskId : null) ??
            activeTaskId;
          const isBusy = suggestionTaskId !== null && taskActionBusyId === suggestionTaskId;
          const disabled =
            suggestionTaskId === null ||
            taskActionBusyId !== null ||
            verifyingStepId !== null ||
            !isGuardActive ||
            !canUseDesk;

          return (
            <div className="conv-card conv-card--neutral" role="region" aria-label="任务控制建议">
              <div className="conv-card-head">
                <Badge tone="info" size="sm">
                  任务控制建议
                </Badge>
              </div>
              <p className="conv-card-desc">{suggestion.reason}</p>
              <div className="conv-card-actions">
                {suggestion.action === 'cancel' ? (
                  <>
                    <Button
                      variant="danger"
                      size="sm"
                      loading={isBusy}
                      disabled={disabled}
                      onClick={() => setCancelConfirmOpen(true)}
                    >
                      取消任务
                    </Button>
                    <ConfirmDialog
                      open={cancelConfirmOpen}
                      onClose={() => setCancelConfirmOpen(false)}
                      onConfirm={() => {
                        setCancelConfirmOpen(false);
                        if (suggestionTaskId !== null) {
                          onCancelTask(suggestionTaskId, suggestion.reason);
                        }
                      }}
                      title="确认取消当前任务？"
                      description="取消后将中止尚未完成的步骤，已完成的步骤与产出会被保留，并在右侧展示取消回执。"
                      confirmLabel="确认取消任务"
                      cancelLabel="先保留"
                      tone="danger"
                      busy={isBusy}
                    />
                  </>
                ) : (
                  <Button
                    variant={suggestion.action === 'resume' ? 'success' : 'primary'}
                    size="sm"
                    loading={isBusy}
                    disabled={disabled}
                    onClick={() => {
                      if (suggestionTaskId !== null) {
                        onPauseOrResumeTask(
                          suggestionTaskId,
                          suggestion.action === 'resume' ? 'resume' : 'pause',
                        );
                      }
                    }}
                  >
                    {suggestion.action === 'resume' ? '继续执行' : '暂停任务'}
                  </Button>
                )}
              </div>
            </div>
          );
        })()}

      {/* 8. Mid-flight Plan Revision Diff & Confirm Card (clean Chinese, zero CAS jargon) */}
      {turn.planRevision !== undefined &&
        turn.planRevision !== null &&
        (() => {
          const rev = turn.planRevision;
          const isApplying = replanningTurnId === turn.id;
          const revTaskId = resolveRevisionTargetTaskId(
            rev,
            turn.focusTaskId,
            activeThread?.kind === 'task' ? activeThread.taskId : null,
            activeTaskId,
          );
          const hasValidBaseVersions = hasValidRevisionBaseVersions(rev);
          const loadedDeliverable =
            revTaskId !== null ? getDeliverablesForTask(revTaskId) : undefined;
          const loadedTask = revTaskId !== null ? tasksById.get(revTaskId) : undefined;
          const currentPlanVersion = loadedDeliverable?.planVersion ?? loadedTask?.planVersion;
          const hasPlanVersionMismatch =
            hasValidBaseVersions &&
            currentPlanVersion !== undefined &&
            rev.basePlanVersion !== currentPlanVersion;
          const isStaleRevision =
            appliedReplan === undefined &&
            (!hasValidBaseVersions || hasPlanVersionMismatch || isReplanMarkedStale);
          const removedKeys = [...rev.cancelStepKeys, ...(rev.supersedeStepKeys ?? [])];

          return (
            <div
              className={`conv-card conv-revision-card${
                isStaleRevision ? ' conv-card--muted' : ''
              }`}
              role="region"
              aria-label="方案调整建议"
            >
              <div className="conv-card-head">
                <div className="conv-card-head-left">
                  <Badge tone="primary" size="sm">
                    方案调整建议
                  </Badge>
                  {hasValidBaseVersions && (
                    <Badge tone="neutral" size="sm">
                      基于第 {rev.basePlanVersion} 版计划
                    </Badge>
                  )}
                  {rev.addedDimensions !== undefined &&
                    rev.addedDimensions.map((dim, dIdx) => (
                      <Badge key={`${turn.id}-dim-${dIdx}`} tone="info" size="sm">
                        + {dim}
                      </Badge>
                    ))}
                </div>
                {appliedReplan !== undefined ? (
                  <Badge tone="success" size="sm" dot>
                    已升级至第 {appliedReplan.planVersion} 版
                  </Badge>
                ) : isStaleRevision ? (
                  <Badge tone="warning" size="sm">
                    建议已过期
                  </Badge>
                ) : (
                  <Badge tone="warning" size="sm" dot>
                    待确认调整
                  </Badge>
                )}
              </div>

              <div className="conv-card-title">{rev.summary}</div>

              {rev.impactSummary.trim().length > 0 && (
                <p className="conv-card-desc">
                  <span className="conv-detail-label">调整影响：</span>
                  {rev.impactSummary}
                </p>
              )}

              {rev.willInvalidateApprovals === true && (
                <div className="conv-inline-alert conv-inline-alert--warning" role="alert">
                  确认调整后，该任务下旧的待审批事项将自动作废，避免按旧参数执行。
                </div>
              )}

              {rev.newGoal !== undefined &&
                rev.newGoal !== null &&
                rev.newGoal.trim().length > 0 && (
                  <div className="conv-meta-block">
                    <div className="conv-detail-label">更新后核心目标</div>
                    <div className="conv-detail-value">{rev.newGoal}</div>
                  </div>
                )}

              {rev.newAcceptanceCriteria !== undefined && rev.newAcceptanceCriteria.length === 0 && (
                <div className="conv-inline-alert conv-inline-alert--warning" role="alert">
                  本次调整将清空当前任务既有的验收标准，请确认是否符合预期。
                </div>
              )}

              {rev.newAcceptanceCriteria !== undefined && rev.newAcceptanceCriteria.length > 0 && (
                <div className="conv-meta-block">
                  <div className="conv-detail-label">更新后验收标准</div>
                  <ul className="conv-plain-list">
                    {rev.newAcceptanceCriteria.map((ac, idx) => (
                      <li key={`${turn.id}-rev-ac-${idx}`}>{ac}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="conv-diff-grid">
                {rev.reuseStepKeys.length > 0 && (
                  <div className="conv-diff-group conv-diff-group--reused">
                    <div className="conv-diff-label">保留复用（{rev.reuseStepKeys.length}）</div>
                    <ul>
                      {rev.reuseStepKeys.map((key, idx) => (
                        <li key={`${turn.id}-reuse-${idx}`}>
                          {resolveStepDisplayName(revTaskId, key)}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {rev.addSteps.length > 0 && (
                  <div className="conv-diff-group conv-diff-group--added">
                    <div className="conv-diff-label">新增 / 调整（{rev.addSteps.length}）</div>
                    <ul>
                      {rev.addSteps.map((step, idx) => (
                        <li key={`${turn.id}-add-${idx}`}>
                          <span>{step.title}</span>
                          {step.intensity !== undefined && (
                            <span className="conv-diff-meta">
                              {' '}
                              · {INTENSITY_LABELS[step.intensity]}
                            </span>
                          )}
                          {step.dimensions !== undefined && step.dimensions.length > 0 && (
                            <span className="conv-diff-meta">
                              {' '}
                              [{step.dimensions.join(' / ')}]
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {removedKeys.length > 0 && (
                  <div className="conv-diff-group conv-diff-group--removed">
                    <div className="conv-diff-label">取消 / 替换（{removedKeys.length}）</div>
                    <ul>
                      {removedKeys.map((key, idx) => (
                        <li key={`${turn.id}-rm-${idx}`}>
                          {resolveStepDisplayName(revTaskId, key)}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {isStaleRevision && (
                <div className="conv-stale-box" role="alert">
                  <p className="conv-stale-copy">
                    当前任务计划已有更新，该方案调整建议基于较早版本，无法直接应用。
                    {hasPlanVersionMismatch && currentPlanVersion !== undefined
                      ? `（建议基于第 ${rev.basePlanVersion} 版，当前已更新至第 ${currentPlanVersion} 版）`
                      : ''}
                  </p>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!canUseDesk || !isGuardActive || sendingChat}
                    onClick={() => onRequestFreshRevisionPreview(turn, revTaskId)}
                  >
                    重新生成最新调整预览
                  </Button>
                </div>
              )}

              {replanError !== undefined && !isStaleRevision && (
                <ErrorState compact title="方案调整未完成" message={replanError} />
              )}

              {appliedReplan !== undefined ? (
                <div className="conv-status-pill-banner conv-status-pill-banner--success">
                  <span>
                    已升级至第 {appliedReplan.planVersion} 版计划并继续执行
                    {appliedReplan.invalidatedApprovalsCount > 0
                      ? `（已自动作废 ${appliedReplan.invalidatedApprovalsCount} 项旧待审批）`
                      : ''}
                  </span>
                </div>
              ) : (
                <div className="conv-card-actions">
                  <Button
                    variant="success"
                    size="sm"
                    loading={isApplying}
                    disabled={
                      replanningTurnId !== null ||
                      !isGuardActive ||
                      !canUseDesk ||
                      revTaskId === null ||
                      isStaleRevision
                    }
                    onClick={() => onApplyPlanRevision(turn)}
                  >
                    确认更新计划并继续执行
                  </Button>
                  {revTaskId === null && (
                    <span className="conv-inline-hint">请先进入对应任务会话后再确认更新</span>
                  )}
                </div>
              )}
            </div>
          );
        })()}

      {/* 9. Editable / Dispatched Task Plan Proposal Card (capability blockers shown ONCE here) */}
      {hasProposalCard &&
        (() => {
          const isNotYetDispatched = dispatch === undefined || dispatch.phase !== 'DISPATCHED';
          const liveLinkedTask =
            dispatch?.taskId !== null && dispatch?.taskId !== undefined
              ? tasksById.get(dispatch.taskId)
              : undefined;
          const dispatchedStatusDisplay =
            liveLinkedTask !== undefined
              ? getTaskStatusDisplay(liveLinkedTask)
              : dispatch?.taskStatus !== null && dispatch?.taskStatus !== undefined
                ? mapRawStatus(dispatch.taskStatus)
                : null;
          const isConfirmingThis = confirmingProposalId === turn.proposalId;

          return (
            <div
              className={`conv-card conv-proposal-card${
                isProposalBlocked && isNotYetDispatched ? ' conv-card--danger' : ''
              }`}
              role="region"
              aria-label="任务执行方案"
            >
              <div className="conv-card-head">
                <div className="conv-card-head-left">
                  <Badge tone="primary" size="sm">
                    任务执行方案
                  </Badge>
                  {dispatch === undefined && proposalCandidateAttachmentIds.length > 0 && (
                    <Badge tone="info" size="sm">
                      将附带 {proposalCandidateAttachmentIds.length} 个已上传素材
                    </Badge>
                  )}
                  {dispatch !== undefined && dispatch.attachmentIds.length > 0 && (
                    <Badge tone="neutral" size="sm">
                      已附带 {dispatch.attachmentIds.length} 个素材
                    </Badge>
                  )}
                </div>

                {dispatch !== undefined && dispatch.phase === 'DISPATCHED' ? (
                  <Badge
                    tone={dispatchedStatusDisplay?.tone ?? 'info'}
                    size="sm"
                    dot
                  >
                    {liveLinkedTask?.status === 'READY' || dispatch.taskStatus === 'READY'
                      ? '已启动，等待接单'
                      : (dispatchedStatusDisplay?.userLabel ?? '已启动')}
                  </Badge>
                ) : isProposalBlocked ? (
                  <Badge tone="danger" size="sm">
                    能力受限 · 暂不可启动
                  </Badge>
                ) : isConfirmingThis ? (
                  <Badge tone="info" size="sm">
                    正在启动…
                  </Badge>
                ) : dispatch !== undefined ? (
                  <Badge tone="warning" size="sm">
                    待继续启动
                  </Badge>
                ) : (
                  <Badge tone="neutral" size="sm">
                    可编辑确认
                  </Badge>
                )}
              </div>

              {dispatch !== undefined ? (
                <div className="conv-proposal-readonly">
                  <div className="conv-meta-block">
                    <div className="conv-detail-label">任务名称</div>
                    <div className="conv-card-title">{dispatch.publicProposal.title}</div>
                  </div>
                  <div className="conv-meta-block">
                    <div className="conv-detail-label">核心目标</div>
                    <div className="conv-detail-value">{dispatch.publicProposal.goal}</div>
                  </div>
                  <div className="conv-meta-block">
                    <div className="conv-detail-label">执行强度</div>
                    <div className="conv-detail-value">
                      {INTENSITY_LABELS[dispatch.publicProposal.intensity]}
                    </div>
                  </div>
                  {dispatch.publicProposal.acceptanceCriteria.length > 0 && (
                    <div className="conv-meta-block">
                      <div className="conv-detail-label">验收标准</div>
                      <ul className="conv-plain-list">
                        {dispatch.publicProposal.acceptanceCriteria.map((item, idx) => (
                          <li key={`${dispatch.proposalId}-ac-${idx}`}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div className="conv-meta-block">
                    <div className="conv-detail-label">执行步骤</div>
                    <ol className="conv-ordered-list">
                      {dispatch.publicProposal.steps.map((step, idx) => (
                        <li key={`${dispatch.proposalId}-step-${idx}`}>{step.title}</li>
                      ))}
                    </ol>
                  </div>

                  {isProposalBlocked && dispatch.phase !== 'DISPATCHED' && (
                    <div className="conv-blocker-box" role="alert">
                      <p className="conv-blocker-intro">
                        该方案所需的工具、角色或能力当前不可用，请先按替代建议调整为可执行方案后再启动。
                      </p>
                      {blockers.length > 0 && renderBlockerItems(turn.id, blockers)}
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={!canUseDesk || !isGuardActive || sendingChat}
                        onClick={() => onRequestAlternativeProposal(turn)}
                      >
                        按替代建议生成可执行方案
                      </Button>
                    </div>
                  )}

                  {dispatch.phase !== 'DISPATCHED' && !isProposalBlocked && (
                    <ErrorState
                      compact
                      title="任务启动尚未完成"
                      message={
                        draftError?.message ??
                        dispatch.lastPublicError ??
                        '上次启动尚未完成，点击下方按钮即可安全继续，不会重复创建任务。'
                      }
                    />
                  )}

                  <div className="conv-card-actions">
                    {dispatch.phase === 'DISPATCHED' && dispatch.taskId !== null && (
                      <>
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => {
                            if (dispatch.taskId !== null) {
                              onSelectTaskThread(dispatch.taskId, dispatch.taskThreadId);
                            }
                          }}
                        >
                          进入任务会话
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            if (dispatch.taskId !== null) {
                              onOpenTaskDetail(dispatch.taskId);
                            }
                          }}
                        >
                          查看任务详情
                        </Button>
                      </>
                    )}
                    {dispatch.phase !== 'DISPATCHED' && (
                      <Button
                        variant="primary"
                        size="sm"
                        loading={isConfirmingThis}
                        disabled={
                          confirmingProposalId !== null ||
                          !isGuardActive ||
                          !canUseDesk ||
                          isProposalBlocked
                        }
                        onClick={() => onRetryProposalDispatch(turn)}
                      >
                        继续启动任务
                      </Button>
                    )}
                  </div>
                </div>
              ) : turn.draft !== undefined ? (
                <div className="conv-proposal-editor">
                  <Input
                    label="任务名称"
                    value={turn.draft.title}
                    disabled={confirmingProposalId !== null || !canUseDesk}
                    onChange={(e) =>
                      onUpdateProposalDraft(turn.id, (curr) => ({
                        ...curr,
                        title: e.target.value,
                      }))
                    }
                  />

                  <Textarea
                    label="核心目标"
                    rows={2}
                    value={turn.draft.goal}
                    disabled={confirmingProposalId !== null || !canUseDesk}
                    onChange={(e) =>
                      onUpdateProposalDraft(turn.id, (curr) => ({
                        ...curr,
                        goal: e.target.value,
                      }))
                    }
                  />

                  <Textarea
                    label="验收标准（每行一条）"
                    rows={3}
                    value={turn.draft.acceptanceCriteriaText}
                    disabled={confirmingProposalId !== null || !canUseDesk}
                    onChange={(e) =>
                      onUpdateProposalDraft(turn.id, (curr) => ({
                        ...curr,
                        acceptanceCriteriaText: e.target.value,
                      }))
                    }
                  />

                  <Select
                    label="执行强度"
                    value={turn.draft.intensity}
                    options={INTENSITY_OPTIONS}
                    disabled={confirmingProposalId !== null || !canUseDesk}
                    onChange={(e) => {
                      const nextIntensity = e.target.value as ProposalIntensity;
                      onUpdateProposalDraft(turn.id, (curr) => ({
                        ...curr,
                        intensity: nextIntensity,
                        steps: curr.steps.map((step) =>
                          step.intensity === undefined || step.intensity === curr.intensity
                            ? { ...step, intensity: nextIntensity }
                            : step,
                        ),
                      }));
                    }}
                  />

                  <div className="conv-steps-editor">
                    <div className="conv-steps-editor-head">
                      <span className="ds-field-label">执行步骤</span>
                      {turn.draft.steps.length < 5 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={confirmingProposalId !== null || !canUseDesk}
                          onClick={() =>
                            onUpdateProposalDraft(turn.id, (curr) => ({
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
                        </Button>
                      )}
                    </div>

                    <div className="conv-steps-list">
                      {turn.draft.steps.map((step, stepIndex) => (
                        <div
                          key={`${turn.id}-edit-step-${stepIndex}`}
                          className="conv-step-edit-row"
                        >
                          <span className="conv-step-num" aria-hidden="true">
                            {stepIndex + 1}
                          </span>
                          <Input
                            aria-label={`步骤 ${stepIndex + 1}`}
                            placeholder={`步骤 ${stepIndex + 1} 内容`}
                            value={step.title}
                            disabled={confirmingProposalId !== null || !canUseDesk}
                            onChange={(e) =>
                              onUpdateProposalDraft(turn.id, (curr) => ({
                                ...curr,
                                steps: curr.steps.map((s, i) =>
                                  i === stepIndex ? { ...s, title: e.target.value } : s,
                                ),
                              }))
                            }
                          />
                          {turn.draft !== undefined && turn.draft.steps.length > 1 && (
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={confirmingProposalId !== null || !canUseDesk}
                              onClick={() =>
                                onUpdateProposalDraft(turn.id, (curr) => {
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
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Single unified capability blocker notice inside the proposal card */}
                  {isProposalBlocked && (
                    <div className="conv-blocker-box" role="alert">
                      <p className="conv-blocker-intro">
                        当前方案所需的工具、角色或能力暂不可用，请先按替代建议调整为可执行方案后再启动。
                      </p>
                      {blockers.length > 0 && renderBlockerItems(turn.id, blockers)}
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={!canUseDesk || !isGuardActive || sendingChat}
                        onClick={() => onRequestAlternativeProposal(turn)}
                      >
                        按替代建议生成可执行方案
                      </Button>
                    </div>
                  )}

                  {draftError !== undefined && (
                    <ErrorState compact title="方案校验或启动失败" message={draftError.message} />
                  )}

                  <div className="conv-card-actions">
                    <Button
                      variant="primary"
                      size="sm"
                      loading={isConfirmingThis}
                      disabled={
                        confirmingProposalId !== null ||
                        !isGuardActive ||
                        !canUseDesk ||
                        isProposalBlocked
                      }
                      onClick={() => onConfirmProposal(turn)}
                    >
                      确认并启动任务
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })()}

      {/* 10. Referenced Task Cards */}
      {turn.referencedTasks !== undefined && turn.referencedTasks.length > 0 && (
        <div className="conv-ref-block">
          <div className="conv-sub-label">相关任务（点击进入协作会话）</div>
          <div className="conv-ref-list">
            {turn.referencedTasks.map((refTask) => {
              const liveTask = tasksById.get(refTask.taskId);
              const display =
                liveTask !== undefined ? getTaskStatusDisplay(liveTask) : mapRawStatus(refTask.status);
              const label =
                liveTask !== undefined
                  ? display.userLabel
                  : /[\u4e00-\u9fa5]/.test(refTask.businessStatus)
                    ? refTask.businessStatus
                    : display.userLabel;

              return (
                <button
                  key={refTask.taskId}
                  type="button"
                  className="conv-ref-card"
                  onClick={() => onSelectTaskThread(refTask.taskId)}
                >
                  <div className="conv-ref-card-head">
                    <span className="conv-ref-card-title">{refTask.title}</span>
                    <Badge tone={display.tone} size="sm" dot>
                      {label}
                    </Badge>
                  </div>
                  {refTask.summary !== null && refTask.summary.trim().length > 0 && (
                    <p className="conv-ref-card-summary">{refTask.summary.trim()}</p>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 11. Follow-up Suggestion Chips */}
      {turn.followUpQuestions !== undefined && turn.followUpQuestions.length > 0 && (
        <div className="conv-followup-block">
          <div className="conv-sub-label">快速补充或追问</div>
          <div className="conv-chip-row">
            {turn.followUpQuestions.map((question, idx) => (
              <button
                key={`${turn.id}-q-${idx}`}
                type="button"
                className="conv-chip"
                disabled={!canUseDesk || !isGuardActive || sendingChat}
                onClick={() => onFollowUpClick(question)}
              >
                {question}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
