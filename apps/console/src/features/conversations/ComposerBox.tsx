import {
  useRef,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { ProposalIntensity } from '../../api';
import { Badge, Button, ErrorState, IconButton } from '../../design-system/components';
import {
  COMPOSER_ACCEPT_ATTR,
  INTENSITY_LABELS,
  formatFileSize,
  type FocusedReviewTarget,
  type PendingUploadItem,
} from './conversation-types';
import type { PreservedHomeHandoffAttachment } from './useConversationWorkspace';

export interface ComposerBoxProps {
  readonly composerText: string;
  readonly onComposerTextChange: (next: string) => void;
  readonly preferredIntensity: ProposalIntensity;
  readonly onIntensityChange: (next: ProposalIntensity) => void;
  readonly pendingUploads: readonly PendingUploadItem[];
  readonly hasPreservedHomeHandoff?: boolean | undefined;
  readonly preservedHandoffAttachments?: readonly PreservedHomeHandoffAttachment[] | undefined;
  readonly onRemovePreservedHandoffAttachment?: ((attachmentId: string) => void) | undefined;
  readonly onDiscardPreservedHandoff?: (() => void) | undefined;
  readonly onRetryPreservedHandoff?: (() => void) | undefined;
  readonly isDragOver: boolean;
  readonly focusedReview: FocusedReviewTarget | null;
  readonly onClearFocusedReview: () => void;
  readonly canUseDesk: boolean;
  readonly isGuardActive: boolean;
  readonly sendingChat: boolean;
  readonly hasUploadingAttachments: boolean;
  readonly canSendMessage: boolean;
  readonly chatError: string | null;
  readonly onDismissChatError: () => void;
  readonly onSend: (text: string) => void;
  readonly onFileInputChange: (e: ChangeEvent<HTMLInputElement>) => void;
  readonly onRemoveUpload: (localId: string) => void;
  readonly onRetryUpload: (localId: string) => void;
  readonly onDragEnter: (e: DragEvent<HTMLElement>) => void;
  readonly onDragOver: (e: DragEvent<HTMLElement>) => void;
  readonly onDragLeave: (e: DragEvent<HTMLElement>) => void;
  readonly onDrop: (e: DragEvent<HTMLElement>) => void;
  readonly onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
}

export function ComposerBox({
  composerText,
  onComposerTextChange,
  preferredIntensity,
  onIntensityChange,
  pendingUploads,
  hasPreservedHomeHandoff = false,
  preservedHandoffAttachments = [],
  onRemovePreservedHandoffAttachment,
  onDiscardPreservedHandoff,
  onRetryPreservedHandoff,
  isDragOver,
  focusedReview,
  onClearFocusedReview,
  canUseDesk,
  isGuardActive,
  sendingChat,
  hasUploadingAttachments,
  canSendMessage,
  chatError,
  onDismissChatError,
  onSend,
  onFileInputChange,
  onRemoveUpload,
  onRetryUpload,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
  onPaste,
  textareaRef,
}: ComposerBoxProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const effectiveTextareaRef = textareaRef ?? internalTextareaRef;

  const isDisabled = !canUseDesk || !isGuardActive;

  const handleSubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    if (canSendMessage) {
      onSend(composerText);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (canSendMessage) {
        onSend(composerText);
      }
    }
  };

  return (
    <form
      className={`conv-composer${isDragOver ? ' conv-composer--dragover' : ''}${
        isDisabled ? ' conv-composer--disabled' : ''
      }`}
      onSubmit={handleSubmit}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={COMPOSER_ACCEPT_ATTR}
        className="conv-sr-only"
        tabIndex={-1}
        aria-hidden="true"
        disabled={isDisabled || sendingChat}
        onChange={onFileInputChange}
      />

      {isDragOver && (
        <div className="conv-composer-drop-overlay" aria-live="polite">
          <span>松开鼠标即可上传素材到当前会话</span>
        </div>
      )}

      {chatError !== null && (
        <ErrorState
          compact
          title="发送未完成"
          message={chatError}
          onDismiss={onDismissChatError}
        />
      )}

      {/* Active review focus chip */}
      {focusedReview !== null && (
        <div className="conv-focus-chip" role="status">
          <Badge tone="info" size="sm" dot>
            正在讨论验收步骤
          </Badge>
          <span className="conv-focus-chip-text" title={`${focusedReview.taskTitle} · ${focusedReview.stepTitle}`}>
            {focusedReview.taskTitle} · {focusedReview.stepTitle}
          </span>
          <IconButton
            label="取消步骤聚焦"
            size="sm"
            variant="ghost"
            onClick={onClearFocusedReview}
            icon={
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path
                  d="M4 4l8 8M12 4l-8 8"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            }
          />
        </div>
      )}

      {/* Preserved Home Composer handoff banner & attachment chips */}
      {hasPreservedHomeHandoff && (
        <div className="conv-focus-chip" role="status">
          <Badge tone="info" size="sm" dot>
            工作台待发草稿
          </Badge>
          <span className="conv-focus-chip-text">
            {preservedHandoffAttachments.length > 0
              ? `已保留 ${preservedHandoffAttachments.length} 个已上传附件，可直接重试发送或放弃`
              : '已保留从工作台首页带入的待发送内容'}
          </span>
          {canSendMessage && onRetryPreservedHandoff !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              loading={sendingChat}
              onClick={onRetryPreservedHandoff}
            >
              重试发送
            </Button>
          )}
          {onDiscardPreservedHandoff !== undefined && (
            <Button
              variant="ghost"
              size="sm"
              disabled={sendingChat}
              onClick={onDiscardPreservedHandoff}
            >
              放弃草稿
            </Button>
          )}
        </div>
      )}

      {/* Pending / uploading / failed / preserved-handoff upload chips */}
      {(pendingUploads.length > 0 || preservedHandoffAttachments.length > 0) && (
        <div className="conv-upload-chips" role="list" aria-label="待发送附件">
          {preservedHandoffAttachments.map((att) => (
            <div
              key={`handoff-${att.attachmentId}`}
              role="listitem"
              className="conv-upload-chip conv-upload-chip--ready"
            >
              <span className="conv-upload-file-icon" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M4 2.5h5.5L13 6v7.5H4V2.5z"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>

              <div className="conv-upload-chip-info">
                <span className="conv-upload-chip-name" title={att.filename}>
                  {att.filename}
                </span>
                <span className="conv-upload-chip-meta">
                  {att.byteLength !== null
                    ? `${formatFileSize(att.byteLength)} · 来自工作台草稿`
                    : '已上传 · 来自工作台草稿'}
                </span>
              </div>

              {onRemovePreservedHandoffAttachment !== undefined && (
                <IconButton
                  label={`移除附件 ${att.filename}`}
                  size="sm"
                  variant="ghost"
                  disabled={sendingChat}
                  onClick={() => onRemovePreservedHandoffAttachment(att.attachmentId)}
                  icon={
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                      <path
                        d="M4 4l8 8M12 4l-8 8"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                      />
                    </svg>
                  }
                />
              )}
            </div>
          ))}
          {pendingUploads.map((item) => (
            <div
              key={item.localId}
              role="listitem"
              className={`conv-upload-chip conv-upload-chip--${item.status}`}
            >
              {item.previewUrl !== null ? (
                <img
                  src={item.previewUrl}
                  alt={item.filename}
                  className="conv-upload-thumb"
                />
              ) : (
                <span className="conv-upload-file-icon" aria-hidden="true">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <path
                      d="M4 2.5h5.5L13 6v7.5H4V2.5z"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
              )}

              <div className="conv-upload-chip-info">
                <span className="conv-upload-chip-name" title={item.filename}>
                  {item.filename}
                </span>
                <span className="conv-upload-chip-meta">
                  {item.status === 'uploading'
                    ? `上传中 ${item.progress}%`
                    : item.status === 'ready'
                      ? `${formatFileSize(item.byteLength)} · 已就绪`
                      : (item.errorMessage ?? '上传失败')}
                </span>
              </div>

              {item.status === 'error' && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={isDisabled || sendingChat}
                  onClick={() => onRetryUpload(item.localId)}
                >
                  重试
                </Button>
              )}

              <IconButton
                label={`移除附件 ${item.filename}`}
                size="sm"
                variant="ghost"
                onClick={() => onRemoveUpload(item.localId)}
                icon={
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                    <path
                      d="M4 4l8 8M12 4l-8 8"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  </svg>
                }
              />
            </div>
          ))}
        </div>
      )}

      <div className="conv-composer-box">
        <textarea
          ref={effectiveTextareaRef}
          className="conv-composer-textarea"
          rows={2}
          value={composerText}
          disabled={isDisabled}
          placeholder={
            !canUseDesk
              ? '当前账号暂不支持发起对话'
              : !isGuardActive
                ? '工作空间未处于可运行状态，暂不可发送消息'
                : '描述你想完成的目标，或拖拽/粘贴图片、文档、音视频素材…（Enter 发送，Shift+Enter 换行）'
          }
          aria-label="输入消息"
          onChange={(e) => onComposerTextChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={onPaste}
        />

        <div className="conv-composer-toolbar">
          <div className="conv-composer-tools-left">
            <Button
              variant="ghost"
              size="sm"
              disabled={isDisabled || sendingChat}
              onClick={() => fileInputRef.current?.click()}
              icon={
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M11.5 5.2L6.4 10.3a1.8 1.8 0 01-2.6-2.6l5.6-5.6a3 3 0 014.3 4.3l-5.8 5.8a4.2 4.2 0 01-6-6L7 1.1"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                  />
                </svg>
              }
            >
              添加素材
            </Button>

            <label className="conv-intensity-picker">
              <span className="conv-intensity-label">深度</span>
              <select
                className="conv-intensity-select"
                aria-label="默认执行深度"
                value={preferredIntensity}
                disabled={isDisabled || sendingChat}
                onChange={(e) => onIntensityChange(e.target.value as ProposalIntensity)}
              >
                <option value="light">{INTENSITY_LABELS.light}</option>
                <option value="standard">{INTENSITY_LABELS.standard}</option>
                <option value="deep">{INTENSITY_LABELS.deep}</option>
              </select>
            </label>

            {hasUploadingAttachments && (
              <span className="conv-composer-status-hint">正在上传素材…</span>
            )}
          </div>

          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={sendingChat}
            disabled={!canSendMessage}
          >
            发送
          </Button>
        </div>
      </div>
    </form>
  );
}
