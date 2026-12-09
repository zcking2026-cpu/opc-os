import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  FounderThreadSummaryDto,
  OpenClarificationDto,
  SessionIdentityDto,
  TaskDeliverablesUserDto,
  TaskDto,
} from '../../api';
import type { GuardState } from '../../app/providers/WorkspaceDataProvider';
import { MarkdownView } from '../../components/MarkdownView';
import {
  AgentAvatar,
  Badge,
  Button,
  ErrorState,
  LoadingState,
} from '../../design-system/components';
import {
  COMPLETED_TASK_QUICK_STARTERS,
  INTENSITY_LABELS,
  QUICK_STARTERS,
  formatChineseTime,
  type AppliedReplanState,
  type ChatTurnItem,
  type DraftProposalError,
  type EditableProposalDraft,
  type FocusedReviewTarget,
  type PendingChatSend,
  type ThreadLoadFailure,
} from './conversation-types';
import { MediaAttachmentCard } from './MediaAttachmentCard';
import { StructuredTurnCards, type FillReviewTarget } from './StructuredTurnCards';

const NEAR_BOTTOM_THRESHOLD_PX = 96;

const ACTIVE_TASK_QUICK_STARTERS: readonly string[] = [
  '修改或补充当前任务要求',
  '查看当前任务进展与交付',
  '调整当前任务的执行步骤',
];

export interface MessageStreamProps {
  readonly session: SessionIdentityDto | null;
  readonly canUseDesk: boolean;
  readonly guardState: GuardState;
  readonly guardStale: boolean;
  readonly isGuardActive: boolean;
  readonly guardBlockedReason: string | null;
  readonly onRefreshCore: () => void;

  readonly activeThread: FounderThreadSummaryDto | null;
  readonly activeTaskId: string | null;
  readonly isCompletedTaskThread: boolean;
  readonly loadingThread: boolean;
  readonly threadLoadFailure: ThreadLoadFailure | null;
  readonly onRetryThreadLoad: () => void;

  readonly chatTurns: readonly ChatTurnItem[];
  readonly sendingChat: boolean;
  readonly retryingPendingId: string | null;
  readonly activePendingSends: readonly PendingChatSend[];
  readonly onRetryPendingSend: (pending: PendingChatSend) => void;
  readonly onDiscardPendingSend: (threadId: string, requestId: string) => void;
  readonly onSendStarter: (text: string) => void;

  // Structured turn card props
  readonly tasksById: ReadonlyMap<string, TaskDto>;
  readonly getDeliverablesForTask: (taskId: string) => TaskDeliverablesUserDto | undefined;
  readonly activeOpenClarifications: readonly OpenClarificationDto[];
  readonly focusedReview: FocusedReviewTarget | null;
  readonly lastAssistantTurnId: string | null;
  readonly filledFeedbackTurnId: string | null;
  readonly confirmingProposalId: string | null;
  readonly draftErrorByProposal: Readonly<Record<string, DraftProposalError>>;
  readonly proposalCandidateAttachmentIds: readonly string[];
  readonly replanningTurnId: string | null;
  readonly appliedReplanByTurnId: Readonly<Record<string, AppliedReplanState>>;
  readonly replanErrorByTurnId: Readonly<Record<string, string>>;
  readonly staleReplanByTurnId: Readonly<Record<string, boolean>>;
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

export function MessageStream({
  session,
  canUseDesk,
  guardState,
  guardStale,
  isGuardActive,
  guardBlockedReason,
  onRefreshCore,
  activeThread,
  activeTaskId,
  isCompletedTaskThread,
  loadingThread,
  threadLoadFailure,
  onRetryThreadLoad,
  chatTurns,
  sendingChat,
  retryingPendingId,
  activePendingSends,
  onRetryPendingSend,
  onDiscardPendingSend,
  onSendStarter,
  tasksById,
  getDeliverablesForTask,
  activeOpenClarifications,
  focusedReview,
  lastAssistantTurnId,
  filledFeedbackTurnId,
  confirmingProposalId,
  draftErrorByProposal,
  proposalCandidateAttachmentIds,
  replanningTurnId,
  appliedReplanByTurnId,
  replanErrorByTurnId,
  staleReplanByTurnId,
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
}: MessageStreamProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const prevThreadIdRef = useRef<string | null>(null);
  const prevTurnCountRef = useRef<number>(0);

  const [showScrollToBottom, setShowScrollToBottom] = useState<boolean>(false);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto'): void => {
    const el = scrollRef.current;
    if (el === null) {
      return;
    }
    el.scrollTo({ top: el.scrollHeight, behavior });
    isNearBottomRef.current = true;
    setShowScrollToBottom(false);
  }, []);

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (el === null) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setShowScrollToBottom(false);
    }
  }, []);

  // Smart auto-scroll:
  // 1. Always jump to bottom on thread switch.
  // 2. When turns append or sending starts, auto-scroll ONLY if user is near bottom
  //    or just submitted a new user turn — NEVER yank user while reading earlier proposals!
  useEffect(() => {
    const currentThreadId = activeThread?.threadId ?? null;
    const threadSwitched = prevThreadIdRef.current !== currentThreadId;
    const turnCountGrew = chatTurns.length > prevTurnCountRef.current;
    const latestTurn = chatTurns[chatTurns.length - 1];
    const userJustSent = turnCountGrew && latestTurn?.role === 'user';

    prevThreadIdRef.current = currentThreadId;
    prevTurnCountRef.current = chatTurns.length;

    if (threadSwitched) {
      scrollToBottom('auto');
      return;
    }

    if (userJustSent || isNearBottomRef.current) {
      scrollToBottom('smooth');
      return;
    }

    if (turnCountGrew) {
      setShowScrollToBottom(true);
    }
  }, [activeThread?.threadId, chatTurns, scrollToBottom, sendingChat]);

  const boundTaskId =
    (activeThread?.kind === 'task' && activeThread.taskId !== null ? activeThread.taskId : null) ??
    activeTaskId;
  const isTaskLinkedThread = activeThread?.kind === 'task' || boundTaskId !== null;
  const starterChips = isCompletedTaskThread
    ? COMPLETED_TASK_QUICK_STARTERS
    : isTaskLinkedThread
      ? ACTIVE_TASK_QUICK_STARTERS
      : QUICK_STARTERS;
  const userName = session?.principalName?.trim() || '我';

  return (
    <div className="conv-stream-shell">
      {/* Inline top banners (non-overlapping, restrained) */}
      <div className="conv-stream-banners">
        {!canUseDesk && (
          <div className="conv-banner conv-banner--warning" role="status">
            <span>当前账号仅具备浏览权限，不支持在总台发起对话或启动新任务。</span>
          </div>
        )}

        {canUseDesk && guardBlockedReason !== null && (
          <div
            className={`conv-banner ${
              guardState === 'stopped' || guardState === 'error'
                ? 'conv-banner--danger'
                : 'conv-banner--warning'
            }`}
            role="status"
          >
            <span>{guardBlockedReason}</span>
            {(guardState === 'error' || guardStale) && (
              <Button variant="secondary" size="sm" onClick={onRefreshCore}>
                立即刷新
              </Button>
            )}
          </div>
        )}

        {isCompletedTaskThread && (
          <div className="conv-banner conv-banner--info" role="status">
            <span>
              该任务已完成。你可以继续在此追问成果细节、上传新素材，或基于这份成果规划下一阶段任务。
            </span>
          </div>
        )}

        {threadLoadFailure !== null && (
          <ErrorState
            compact
            title="会话加载失败"
            message={threadLoadFailure.message}
            retryLabel="重试加载"
            onRetry={onRetryThreadLoad}
          />
        )}
      </div>

      {/* Scrollable conversation stream */}
      <div
        ref={scrollRef}
        className="conv-stream-scroll"
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
        aria-label="对话消息记录"
      >
        {loadingThread && chatTurns.length === 0 ? (
          <div className="conv-stream-center-state">
            <LoadingState label="正在加载会话历史…" rows={4} />
          </div>
        ) : chatTurns.length === 0 ? (
          <div className="conv-welcome">
            <div className="conv-welcome-avatar">
              <AgentAvatar name="业务助理" kind="agent" size="lg" />
            </div>
            <h2 className="conv-welcome-title">
              {activeThread?.kind === 'task'
                ? `任务专属对话 · ${activeThread.title}`
                : '今天想推进哪件事？'}
            </h2>
            <p className="conv-welcome-desc">
              {activeThread?.kind === 'task'
                ? isCompletedTaskThread
                  ? '你可以围绕这项已完成任务的产出继续追问细节、补充材料，或起草下一阶段跟进方案。'
                  : '你可以围绕这项任务随时追问进展、补充图片/视频/文档素材，或讨论某一步交付成果的调整方向。'
                : '直接用自然语言说明你的目标，也可以拖拽、粘贴或上传图片、音视频及文档；AI 助理会先与你对齐方案，在你确认后再启动执行。'}
            </p>
            <div className="conv-chip-row conv-chip-row--centered">
              {starterChips.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  className="conv-chip conv-chip--starter"
                  disabled={!canUseDesk || !isGuardActive || sendingChat}
                  onClick={() => onSendStarter(starter)}
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="conv-messages-list">
            {chatTurns.map((turn) => {
              const isUser = turn.role === 'user';
              const draftError =
                turn.proposalId !== undefined ? draftErrorByProposal[turn.proposalId] : undefined;
              const isMatchingPending =
                turn.optimisticPending === true &&
                activePendingSends.some((p) => p.optimisticTurnId === turn.id);

              const hasTurnProposal =
                turn.proposalId !== undefined &&
                (turn.draft !== undefined || turn.dispatch !== undefined);
              const isAlreadyDispatched = turn.dispatch?.phase === 'DISPATCHED';
              const isBoundTaskDispatchedProposal =
                boundTaskId !== null &&
                isAlreadyDispatched &&
                (turn.dispatch?.taskId === null ||
                  turn.dispatch?.taskId === undefined ||
                  turn.dispatch.taskId === boundTaskId);
              const launchedTaskId = isBoundTaskDispatchedProposal
                ? (turn.dispatch?.taskId ?? boundTaskId)
                : null;
              const renderConfirmedProposalReadonly =
                !isUser &&
                hasTurnProposal &&
                isBoundTaskDispatchedProposal &&
                launchedTaskId !== null;
              const renderHistoricalDraftReadonly =
                !isUser &&
                hasTurnProposal &&
                boundTaskId !== null &&
                turn.dispatch === undefined &&
                turn.seeded === true;
              const renderReadonlyProposalCard =
                renderConfirmedProposalReadonly || renderHistoricalDraftReadonly;

              const {
                proposalId: _omitProposalId,
                draft: _omitDraft,
                dispatch: _omitDispatch,
                capabilityBlockers: _omitBlockers,
                ...turnWithoutProposal
              } = turn;
              const structuredTurn: ChatTurnItem = renderReadonlyProposalCard
                ? turnWithoutProposal
                : turn;

              const confirmedTitle =
                turn.dispatch?.publicProposal.title ??
                turn.draft?.title ??
                activeThread?.title ??
                '已启动任务';
              const confirmedGoal = turn.dispatch?.publicProposal.goal ?? turn.draft?.goal ?? '';
              const confirmedIntensity =
                turn.dispatch?.publicProposal.intensity ?? turn.draft?.intensity ?? 'standard';
              const confirmedCriteria =
                turn.dispatch !== undefined
                  ? turn.dispatch.publicProposal.acceptanceCriteria
                  : (turn.draft?.acceptanceCriteriaText ?? '')
                      .split(/\r?\n/)
                      .map((line) => line.trim())
                      .filter((line) => line.length > 0);
              const confirmedSteps =
                turn.dispatch !== undefined
                  ? turn.dispatch.publicProposal.steps
                  : (turn.draft?.steps ?? []);

              return (
                <article
                  key={turn.id}
                  className={`conv-turn ${isUser ? 'conv-turn--user' : 'conv-turn--assistant'}`}
                >
                  {!isUser && (
                    <div className="conv-turn-avatar">
                      <AgentAvatar name="业务助理" kind="agent" size="sm" />
                    </div>
                  )}

                  <div className="conv-turn-body">
                    <div className="conv-turn-meta">
                      <span className="conv-turn-author">{isUser ? userName : 'AI 业务助理'}</span>
                      <span className="conv-turn-time">{formatChineseTime(turn.createdAtIso)}</span>
                      {turn.optimisticPending === true && (
                        <Badge tone={isMatchingPending ? 'warning' : 'info'} size="sm">
                          {isMatchingPending ? '未确认送达' : '发送中…'}
                        </Badge>
                      )}
                    </div>

                    <div
                      className={`conv-bubble ${
                        isUser ? 'conv-bubble--user' : 'conv-bubble--assistant'
                      }`}
                    >
                      {isUser ? (
                        <div className="conv-bubble-user-text">{turn.content}</div>
                      ) : (
                        <div className="conv-bubble-md">
                          <MarkdownView content={turn.content} />
                        </div>
                      )}

                      {turn.attachments.length > 0 && (
                        <div className="conv-bubble-attachments">
                          {turn.attachments.map((att) => (
                            <MediaAttachmentCard
                              key={`${turn.id}-att-${att.attachmentId}`}
                              attachment={att}
                              variant="chat"
                            />
                          ))}
                        </div>
                      )}
                    </div>

                    {renderReadonlyProposalCard && (
                      <div className="conv-structured-stack">
                        <div
                          className="conv-card conv-proposal-card"
                          role="region"
                          aria-label={
                            renderConfirmedProposalReadonly
                              ? '已确认的任务执行方案'
                              : '历史任务方案草案（未启动）'
                          }
                        >
                          <div className="conv-card-head">
                            <div className="conv-card-head-left">
                              <Badge tone="primary" size="sm">
                                任务执行方案
                              </Badge>
                              {turn.dispatch !== undefined && turn.dispatch.attachmentIds.length > 0 && (
                                <Badge tone="neutral" size="sm">
                                  已附带 {turn.dispatch.attachmentIds.length} 个素材
                                </Badge>
                              )}
                            </div>
                            {renderConfirmedProposalReadonly ? (
                              <Badge tone="success" size="sm" dot>
                                已确认并启动
                              </Badge>
                            ) : (
                              <Badge tone="neutral" size="sm">
                                历史草案 · 未启动
                              </Badge>
                            )}
                          </div>

                          <div className="conv-proposal-readonly">
                            <div className="conv-meta-block">
                              <div className="conv-detail-label">任务名称</div>
                              <div className="conv-card-title">{confirmedTitle}</div>
                            </div>
                            {confirmedGoal.trim().length > 0 && (
                              <div className="conv-meta-block">
                                <div className="conv-detail-label">核心目标</div>
                                <div className="conv-detail-value">{confirmedGoal}</div>
                              </div>
                            )}
                            <div className="conv-meta-block">
                              <div className="conv-detail-label">执行强度</div>
                              <div className="conv-detail-value">
                                {INTENSITY_LABELS[confirmedIntensity]}
                              </div>
                            </div>
                            {confirmedCriteria.length > 0 && (
                              <div className="conv-meta-block">
                                <div className="conv-detail-label">验收标准</div>
                                <ul className="conv-plain-list">
                                  {confirmedCriteria.map((item, idx) => (
                                    <li key={`${turn.id}-confirmed-ac-${idx}`}>{item}</li>
                                  ))}
                                </ul>
                              </div>
                            )}
                            {confirmedSteps.length > 0 && (
                              <div className="conv-meta-block">
                                <div className="conv-detail-label">执行步骤</div>
                                <ol className="conv-ordered-list">
                                  {confirmedSteps.map((step, idx) => (
                                    <li key={`${turn.id}-confirmed-step-${idx}`}>{step.title}</li>
                                  ))}
                                </ol>
                              </div>
                            )}

                            {renderConfirmedProposalReadonly && launchedTaskId !== null && (
                              <div className="conv-card-actions">
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => onOpenTaskDetail(launchedTaskId)}
                                >
                                  查看任务详情
                                </Button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    )}

                    {!isUser && (
                      <StructuredTurnCards
                        turn={structuredTurn}
                        session={session}
                        activeThread={activeThread}
                        activeTaskId={activeTaskId}
                        canUseDesk={canUseDesk}
                        isGuardActive={isGuardActive}
                        sendingChat={sendingChat}
                        tasksById={tasksById}
                        getDeliverablesForTask={getDeliverablesForTask}
                        activeOpenClarifications={activeOpenClarifications}
                        focusedReview={focusedReview}
                        lastAssistantTurnId={lastAssistantTurnId}
                        filledFeedbackTurnId={filledFeedbackTurnId}
                        confirmingProposalId={confirmingProposalId}
                        draftError={draftError}
                        proposalCandidateAttachmentIds={proposalCandidateAttachmentIds}
                        replanningTurnId={replanningTurnId}
                        appliedReplan={appliedReplanByTurnId[turn.id]}
                        replanError={replanErrorByTurnId[turn.id]}
                        isReplanMarkedStale={staleReplanByTurnId[turn.id] === true}
                        taskActionBusyId={taskActionBusyId}
                        verifyingStepId={verifyingStepId}
                        resolveStepDisplayName={resolveStepDisplayName}
                        onFillReviewNotes={onFillReviewNotes}
                        onUpdateProposalDraft={onUpdateProposalDraft}
                        onConfirmProposal={onConfirmProposal}
                        onRetryProposalDispatch={onRetryProposalDispatch}
                        onRequestAlternativeProposal={onRequestAlternativeProposal}
                        onApplyPlanRevision={onApplyPlanRevision}
                        onRequestFreshRevisionPreview={onRequestFreshRevisionPreview}
                        onPauseOrResumeTask={onPauseOrResumeTask}
                        onCancelTask={onCancelTask}
                        onFollowUpClick={onFollowUpClick}
                        onSelectTaskThread={onSelectTaskThread}
                        onOpenTaskDetail={onOpenTaskDetail}
                        onOpenApprovalsPage={onOpenApprovalsPage}
                        {...(onFocusClarification !== undefined ? { onFocusClarification } : {})}
                      />
                    )}
                  </div>
                </article>
              );
            })}

            {(sendingChat || retryingPendingId !== null) && (
              <div className="conv-turn conv-turn--assistant conv-turn--thinking" role="status">
                <div className="conv-turn-avatar">
                  <AgentAvatar name="业务助理" kind="agent" size="sm" />
                </div>
                <div className="conv-turn-body">
                  <div className="conv-bubble conv-bubble--assistant conv-bubble--thinking">
                    <span className="ds-spinner ds-spinner--sm" aria-hidden="true" />
                    <span>
                      {retryingPendingId !== null
                        ? '正在核对服务端记录并恢复本次发送…'
                        : 'AI 业务助理正在整理回复与方案…'}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Floating scroll-to-bottom button when user is reading earlier turns */}
      {showScrollToBottom && (
        <div className="conv-scroll-bottom-wrap">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => scrollToBottom('smooth')}
          >
            ↓ 有新消息，回到底部
          </Button>
        </div>
      )}

      {/* Immutable PendingChatSend Recovery Bar (INV-5 / INV-6) */}
      {activePendingSends.length > 0 && (
        <div className="conv-pending-recovery-stack" role="region" aria-label="待恢复的未完成发送">
          {activePendingSends.map((pending) => {
            const isRetrying = retryingPendingId === pending.requestId;
            return (
              <div
                key={pending.requestId}
                className={`conv-pending-recovery-bar${
                  pending.serverProcessing ? ' conv-pending-recovery-bar--busy' : ''
                }`}
                role="alert"
              >
                <div className="conv-pending-recovery-info">
                  <div className="conv-pending-recovery-head">
                    <Badge tone={pending.serverProcessing ? 'info' : 'warning'} size="sm" dot>
                      {pending.serverProcessing ? '服务端处理中' : '待恢复的未完成发送'}
                    </Badge>
                    {pending.attachmentIds.length > 0 && (
                      <Badge tone="neutral" size="sm">
                        附带 {pending.attachmentIds.length} 个素材
                      </Badge>
                    )}
                  </div>
                  <p className="conv-pending-recovery-excerpt" title={pending.draftText}>
                    “{pending.draftText.slice(0, 120)}
                    {pending.draftText.length > 120 ? '…' : ''}”
                  </p>
                  <p className="conv-pending-recovery-error">{pending.errorMessage}</p>
                </div>

                <div className="conv-pending-recovery-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    loading={isRetrying}
                    disabled={
                      !canUseDesk ||
                      !isGuardActive ||
                      sendingChat ||
                      (retryingPendingId !== null && !isRetrying)
                    }
                    onClick={() => onRetryPendingSend(pending)}
                  >
                    重试本次发送
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={isRetrying}
                    onClick={() => onDiscardPendingSend(pending.threadId, pending.requestId)}
                  >
                    放弃
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
