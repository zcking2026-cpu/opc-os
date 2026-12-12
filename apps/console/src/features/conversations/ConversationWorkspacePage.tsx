import { useCallback, useRef, useState } from 'react';
import { Badge, Button, Drawer, IconButton } from '../../design-system/components';
import { getTaskStatusDisplay, mapRawStatus } from '../../design-system/status/status-map';
import { ComposerBox } from './ComposerBox';
import { MessageStream } from './MessageStream';
import type { FillReviewTarget } from './StructuredTurnCards';
import { TaskContextRail } from './TaskContextRail';
import { ThreadSidebar } from './ThreadSidebar';
import type { ChatTurnItem } from './conversation-types';
import { useConversationWorkspace } from './useConversationWorkspace';
import './conversations.css';

export function ConversationWorkspacePage() {
  const ws = useConversationWorkspace();

  const [railExpanded, setRailExpanded] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.innerWidth >= 1400,
  );
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState<boolean>(false);
  const [mobileRailOpen, setMobileRailOpen] = useState<boolean>(false);

  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const clarificationInputRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());

  const handleFollowUpClick = useCallback(
    (question: string): void => {
      const prefix = `关于「${question}」：`;
      const trimmed = ws.composerText.trim();
      ws.setComposerText(trimmed.length === 0 ? prefix : `${ws.composerText}\n${prefix}`);
      window.requestAnimationFrame(() => {
        composerTextareaRef.current?.focus();
      });
    },
    [ws],
  );

  const handleFillReviewNotes = useCallback(
    (turn: ChatTurnItem, target: FillReviewTarget): void => {
      ws.fillReviewNotesFromTurn(turn, target);
      if (!railExpanded) {
        setRailExpanded(true);
      }
      if (typeof window !== 'undefined' && window.innerWidth < 1200) {
        setMobileRailOpen(true);
      }
    },
    [railExpanded, ws],
  );

  const handleFocusClarification = useCallback(
    (clarificationId: string): void => {
      if (!railExpanded) {
        setRailExpanded(true);
      }
      if (typeof window !== 'undefined' && window.innerWidth < 1200) {
        setMobileRailOpen(true);
      }
      window.requestAnimationFrame(() => {
        const inputEl = clarificationInputRefs.current.get(clarificationId);
        if (inputEl !== undefined) {
          inputEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          inputEl.focus();
        }
      });
    },
    [railExpanded],
  );

  const handleStartReviewDiscussion = useCallback(
    (
      taskId: string,
      taskTitle: string,
      step: Parameters<typeof ws.startReviewDiscussion>[2],
    ): void => {
      ws.startReviewDiscussion(taskId, taskTitle, step);
      setMobileRailOpen(false);
      window.requestAnimationFrame(() => {
        composerTextareaRef.current?.focus();
      });
    },
    [ws],
  );

  const activeOpenClarifications = ws.activeDeliverables?.openClarifications ?? [];
  const verifyingCount = (ws.activeDeliverables?.steps ?? []).filter(
    (s) => s.status.toUpperCase() === 'VERIFYING' || s.reviewStatus === 'PENDING_REVIEW',
  ).length;
  const railAttentionCount =
    ws.activeTaskApprovals.length + activeOpenClarifications.length + verifyingCount;

  const activeHeaderStatus =
    ws.activeThread?.kind === 'task'
      ? ws.activeTask !== null
        ? getTaskStatusDisplay(ws.activeTask, {
            pendingApprovalCount: ws.activeTaskApprovals.length,
            openClarificationCount: activeOpenClarifications.length,
          })
        : ws.activeThreadTaskStatus !== null
          ? mapRawStatus(ws.activeThreadTaskStatus)
          : null
      : null;

  const sidebarContent = (closeDrawer?: () => void) => (
    <ThreadSidebar
      inboxThread={ws.inboxThread}
      activeThread={ws.activeThread}
      taskThreads={ws.taskThreads}
      totalTaskThreads={ws.totalTaskThreads}
      hasMoreTaskThreads={ws.hasMoreTaskThreads}
      threadSearchQuery={ws.threadSearchQuery}
      loadingThreadList={ws.loadingThreadList}
      loadingMoreThreads={ws.loadingMoreThreads}
      threadListError={ws.threadListError}
      archivingInbox={ws.archivingInbox}
      canUseDesk={ws.canUseDesk}
      isGuardActive={ws.isGuardActive}
      sendingChat={ws.sendingChat}
      tasksById={ws.tasksById}
      onSearchChange={ws.handleThreadSearchChange}
      onReloadList={() => void ws.reloadThreadList()}
      onLoadMore={() => void ws.loadMoreThreads()}
      onSelectInbox={() => void ws.selectInboxThread()}
      onSelectTaskThread={(taskId, knownThreadId) => void ws.selectTaskThread(taskId, knownThreadId)}
      onStartNewInbox={() => void ws.startNewInboxThread()}
      {...(closeDrawer !== undefined ? { onAfterSelect: closeDrawer } : {})}
    />
  );

  const railContent = (
    <TaskContextRail
      session={ws.session}
      guardState={ws.guardState}
      isGuardActive={ws.isGuardActive}
      guardBlockedReason={ws.guardBlockedReason}
      activeTaskId={ws.activeTaskId}
      activeTask={ws.activeTask}
      activeDeliverables={ws.activeDeliverables}
      loadingActiveDeliverables={ws.loadingActiveDeliverables}
      activeDeliverablesError={ws.activeDeliverablesError}
      activeTaskApprovals={ws.activeTaskApprovals}
      allPendingApprovals={ws.allPendingApprovals}
      tasks={ws.tasks}
      activeTaskNotice={ws.activeTaskNotice}
      activeCancelReceipt={ws.activeCancelReceipt}
      readyUploadCount={ws.readyUploadCount}
      verifyingStepId={ws.verifyingStepId}
      taskActionBusyId={ws.taskActionBusyId}
      approvingId={ws.approvingId}
      approvalFeedback={ws.approvalFeedback}
      reviewNotesByStepId={ws.reviewNotesByStepId}
      clarificationDraftById={ws.clarificationDraftById}
      clarificationAttachReadyById={ws.clarificationAttachReadyById}
      answeringClarificationId={ws.answeringClarificationId}
      clarificationErrorById={ws.clarificationErrorById}
      clarificationInputRefs={clarificationInputRefs}
      onRefreshTaskContext={() => void ws.refreshActiveTaskContext()}
      onOpenTaskDetail={ws.openTaskDetailPage}
      onOpenApprovalsPage={ws.openApprovalsPage}
      onOpenTasksPage={ws.openTasksPage}
      onSelectTaskThread={(taskId) => {
        setMobileRailOpen(false);
        void ws.selectTaskThread(taskId);
      }}
      onPauseOrResumeTask={(taskId, action, ver) => void ws.pauseOrResumeTask(taskId, action, ver)}
      onCancelTask={(taskId, ver, reason) => void ws.cancelTask(taskId, ver, reason)}
      onTransitionTask={(taskId, status, ver) => void ws.transitionTask(taskId, status, ver)}
      onApproveAction={(approval, ref) => void ws.approveAction(approval, ref)}
      onSetReviewNote={ws.setReviewNoteForStep}
      onStartReviewDiscussion={handleStartReviewDiscussion}
      onVerifyStep={(taskId, step, verdict) => void ws.verifyStep(taskId, step, verdict)}
      onSetClarificationDraft={ws.setClarificationDraft}
      onSetClarificationAttachReady={ws.setClarificationAttachReady}
      onAnswerClarification={(clar) => void ws.answerClarification(clar)}
    />
  );

  return (
    <section
      className={`conv-workspace${railExpanded ? ' conv-workspace--with-rail' : ' conv-workspace--rail-collapsed'}`}
      aria-label="AI 对话工作区"
    >
      {/* Left Pane: Desktop & Tablet Thread Sidebar */}
      <div className="conv-pane-left">{sidebarContent()}</div>

      {/* Center Pane: Header + MessageStream + ComposerBox */}
      <div className="conv-pane-center">
        <header className="conv-center-header">
          <div className="conv-center-header-left">
            <IconButton
              className="conv-mobile-only-btn"
              label="打开会话与任务列表"
              variant="secondary"
              size="sm"
              onClick={() => setMobileThreadsOpen(true)}
              icon={
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M2.5 4h11M2.5 8h11M2.5 12h7.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              }
            />

            <div className="conv-center-title-group">
              <h1 className="conv-center-title">
                {ws.activeThread?.kind === 'task'
                  ? ws.activeThread.title
                  : 'AI 总台对话'}
              </h1>
              <div className="conv-center-badges">
                {ws.activeThread?.kind === 'task' && activeHeaderStatus !== null ? (
                  <Badge tone={activeHeaderStatus.tone} size="sm" dot>
                    {activeHeaderStatus.userLabel}
                  </Badge>
                ) : (
                  <Badge tone="primary" size="sm">
                    总台入口
                  </Badge>
                )}
              </div>
            </div>
          </div>

          <div className="conv-center-header-right">
            {ws.activeTaskId !== null && (
              <Button
                variant="ghost"
                size="sm"
                className="conv-desktop-detail-btn"
                onClick={() => {
                  if (ws.activeTaskId !== null) {
                    ws.openTaskDetailPage(ws.activeTaskId);
                  }
                }}
              >
                任务详情
              </Button>
            )}

            {/* Desktop collapsible rail toggle */}
            <Button
              variant="secondary"
              size="sm"
              className="conv-desktop-rail-toggle"
              aria-expanded={railExpanded}
              onClick={() => setRailExpanded((prev) => !prev)}
            >
              {railExpanded ? '收起任务栏' : '展开任务栏'}
              {!railExpanded && railAttentionCount > 0 ? ` (${railAttentionCount})` : ''}
            </Button>

            {/* Tablet & mobile right drawer trigger */}
            <Button
              variant="secondary"
              size="sm"
              className="conv-tablet-rail-toggle"
              onClick={() => setMobileRailOpen(true)}
            >
              任务上下文
              {railAttentionCount > 0 ? ` (${railAttentionCount})` : ''}
            </Button>
          </div>
        </header>

        <MessageStream
          session={ws.session}
          canUseDesk={ws.canUseDesk}
          guardState={ws.guardState}
          guardStale={ws.guardStale}
          isGuardActive={ws.isGuardActive}
          guardBlockedReason={ws.guardBlockedReason}
          onRefreshCore={() => void ws.refreshCore()}
          activeThread={ws.activeThread}
          activeTaskId={ws.activeTaskId}
          isCompletedTaskThread={ws.isCompletedTaskThread}
          loadingThread={ws.loadingThread}
          threadLoadFailure={ws.threadLoadFailure}
          onRetryThreadLoad={() => void ws.retryThreadLoad()}
          chatTurns={ws.chatTurns}
          sendingChat={ws.sendingChat}
          retryingPendingId={ws.retryingPendingId}
          activePendingSends={ws.activePendingSends}
          onRetryPendingSend={(pending) => void ws.retryPendingChatSend(pending)}
          onDiscardPendingSend={ws.discardPendingChatSend}
          onSendStarter={(text) => void ws.sendChat(text)}
          tasksById={ws.tasksById}
          getDeliverablesForTask={ws.getDeliverablesForTask}
          activeOpenClarifications={activeOpenClarifications}
          focusedReview={ws.focusedReview}
          lastAssistantTurnId={ws.lastAssistantTurnId}
          filledFeedbackTurnId={ws.filledFeedbackTurnId}
          confirmingProposalId={ws.confirmingProposalId}
          draftErrorByProposal={ws.draftErrorByProposal}
          proposalCandidateAttachmentIds={ws.proposalCandidateAttachmentIds}
          replanningTurnId={ws.replanningTurnId}
          appliedReplanByTurnId={ws.appliedReplanByTurnId}
          replanErrorByTurnId={ws.replanErrorByTurnId}
          staleReplanByTurnId={ws.staleReplanByTurnId}
          taskActionBusyId={ws.taskActionBusyId}
          verifyingStepId={ws.verifyingStepId}
          resolveStepDisplayName={ws.resolveStepDisplayName}
          onFillReviewNotes={handleFillReviewNotes}
          onUpdateProposalDraft={ws.updateProposalDraft}
          onConfirmProposal={(turn) => void ws.confirmProposal(turn)}
          onRetryProposalDispatch={(turn) => void ws.retryProposalDispatch(turn)}
          onRequestAlternativeProposal={ws.requestAlternativeProposal}
          onApplyPlanRevision={(turn) => void ws.applyPlanRevision(turn)}
          onRequestFreshRevisionPreview={ws.requestFreshRevisionPreview}
          onPauseOrResumeTask={(taskId, action) => void ws.pauseOrResumeTask(taskId, action)}
          onCancelTask={(taskId, reason) => void ws.cancelTask(taskId, undefined, reason)}
          onFollowUpClick={handleFollowUpClick}
          onSelectTaskThread={(taskId, knownThreadId) => void ws.selectTaskThread(taskId, knownThreadId)}
          onOpenTaskDetail={ws.openTaskDetailPage}
          onOpenApprovalsPage={ws.openApprovalsPage}
          onFocusClarification={handleFocusClarification}
        />

        {ws.pendingTaskRevisionDraft !== null && (
          <div
            className="conv-pending-recovery-stack"
            role={ws.pendingTaskRevisionDraft.errorMessage !== null ? 'alert' : 'status'}
            aria-label="待恢复的任务修改意见草稿"
          >
            <div
              className={`conv-pending-recovery-bar${
                ws.pendingTaskRevisionDraft.loading ? ' conv-pending-recovery-bar--busy' : ''
              }`}
            >
              <div className="conv-pending-recovery-info">
                <div className="conv-pending-recovery-head">
                  <Badge
                    tone={ws.pendingTaskRevisionDraft.loading ? 'info' : 'warning'}
                    size="sm"
                    dot
                  >
                    {ws.pendingTaskRevisionDraft.loading
                      ? '正在打开目标任务会话'
                      : '待填入的任务修改意见'}
                  </Badge>
                  <Badge tone="neutral" size="sm">
                    任务 {ws.pendingTaskRevisionDraft.taskId}
                  </Badge>
                </div>
                <p
                  className="conv-pending-recovery-excerpt"
                  title={ws.pendingTaskRevisionDraft.draftGoal}
                >
                  “{ws.pendingTaskRevisionDraft.draftGoal.slice(0, 120)}
                  {ws.pendingTaskRevisionDraft.draftGoal.length > 120 ? '…' : ''}”
                </p>
                {ws.pendingTaskRevisionDraft.errorMessage !== null && (
                  <p className="conv-pending-recovery-error">
                    {ws.pendingTaskRevisionDraft.errorMessage}
                  </p>
                )}
              </div>

              <div className="conv-pending-recovery-actions">
                <Button
                  variant="primary"
                  size="sm"
                  loading={ws.pendingTaskRevisionDraft.loading}
                  disabled={!ws.canUseDesk}
                  onClick={() => void ws.retryPendingTaskRevisionDraft()}
                >
                  重试打开任务会话
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={ws.pendingTaskRevisionDraft.loading}
                  onClick={ws.discardPendingTaskRevisionDraft}
                >
                  放弃草稿
                </Button>
              </div>
            </div>
          </div>
        )}

        <ComposerBox
          composerText={ws.composerText}
          onComposerTextChange={ws.setComposerText}
          preferredIntensity={ws.preferredIntensity}
          onIntensityChange={ws.setPreferredIntensity}
          pendingUploads={ws.pendingUploads}
          hasPreservedHomeHandoff={ws.hasPreservedHomeHandoff}
          preservedHandoffAttachments={ws.preservedHandoffAttachments}
          onRemovePreservedHandoffAttachment={ws.removePreservedHandoffAttachment}
          onDiscardPreservedHandoff={ws.discardPreservedHomeHandoff}
          onRetryPreservedHandoff={ws.retryPreservedHomeHandoff}
          isDragOver={ws.isDragOver}
          focusedReview={ws.focusedReview}
          onClearFocusedReview={() => ws.setFocusedReview(null)}
          canUseDesk={ws.canUseDesk}
          isGuardActive={ws.isGuardActive}
          sendingChat={ws.sendingChat}
          hasUploadingAttachments={ws.hasUploadingAttachments}
          canSendMessage={ws.canSendMessage}
          chatError={ws.chatError}
          onDismissChatError={ws.dismissChatError}
          onSend={(text) => void ws.sendChat(text)}
          onFileInputChange={ws.handleFileInputChange}
          onRemoveUpload={ws.handleRemovePendingUpload}
          onRetryUpload={ws.handleRetryPendingUpload}
          onDragEnter={ws.handleComposerDragEnter}
          onDragOver={ws.handleComposerDragOver}
          onDragLeave={ws.handleComposerDragLeave}
          onDrop={ws.handleComposerDrop}
          onPaste={ws.handleComposerPaste}
          textareaRef={composerTextareaRef}
        />
      </div>

      {/* Right Pane: Desktop Collapsible Task Context Rail */}
      {railExpanded && <div className="conv-pane-right">{railContent}</div>}

      {/* Mobile Left Drawer: Thread Sidebar */}
      <Drawer
        open={mobileThreadsOpen}
        onClose={() => setMobileThreadsOpen(false)}
        title="对话与任务列表"
        side="left"
        width="sm"
      >
        {sidebarContent(() => setMobileThreadsOpen(false))}
      </Drawer>

      {/* Tablet / Mobile Right Drawer: Task Context Rail */}
      <Drawer
        open={mobileRailOpen}
        onClose={() => setMobileRailOpen(false)}
        title={ws.activeTaskId !== null ? '任务计划与执行状态' : '工作区上下文'}
        side="right"
        width="md"
      >
        {railContent}
      </Drawer>
    </section>
  );
}
