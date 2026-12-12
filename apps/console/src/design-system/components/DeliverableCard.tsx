import type { SemanticTone } from '../colors';
import { formatRelativeTime } from '../status/status-map';
import { Badge } from './Badge';
import { Button } from './Button';
import type { DeliverableFileKind } from './FilePreview';
import './composites.css';

export interface DeliverableCardProps {
  readonly id: string;
  readonly title: string;
  readonly taskTitle: string;
  readonly taskId: string;
  readonly stepTitle: string;
  readonly kind: DeliverableFileKind;
  readonly summary?: string | null | undefined;
  readonly versionLabel?: string | null | undefined;
  readonly verdict?: string | null | undefined;
  readonly sourceCount?: number | undefined;
  readonly updatedAt?: string | null | undefined;
  readonly canDownload?: boolean | undefined;
  readonly onPreview: () => void;
  readonly onDownload?: (() => void) | undefined;
  readonly onOpenTask: (taskId: string) => void;
  readonly className?: string | undefined;
}

const KIND_META: Readonly<
  Record<DeliverableFileKind, { readonly label: string; readonly iconMod: string }>
> = {
  markdown: { label: 'Markdown 文档', iconMod: '' },
  table: { label: '数据表格', iconMod: 'ds-deliverable-icon--table' },
  pdf: { label: 'PDF 文档', iconMod: 'ds-deliverable-icon--pdf' },
  image: { label: '图片文件', iconMod: 'ds-deliverable-icon--media' },
  video: { label: '视频文件', iconMod: 'ds-deliverable-icon--media' },
  audio: { label: '音频文件', iconMod: 'ds-deliverable-icon--media' },
  code: { label: '代码文件', iconMod: 'ds-deliverable-icon--code' },
  text: { label: '文本文件', iconMod: '' },
  file: { label: '交付附件', iconMod: '' },
};

function mapVerdictDisplay(
  verdict: string | null | undefined,
): { readonly label: string; readonly tone: SemanticTone } | null {
  if (verdict === undefined || verdict === null) {
    return null;
  }
  const trimmed = verdict.trim();
  if (trimmed.length === 0 || trimmed.toUpperCase() === 'NONE') {
    return null;
  }
  const upper = trimmed.toUpperCase();
  if (upper === 'APPROVED' || upper === 'PASSED' || upper === 'PASS' || upper === 'AUTO_PASSED') {
    return { label: '已通过验收', tone: 'success' };
  }
  if (upper === 'PENDING_REVIEW' || upper === 'VERIFYING' || upper === 'NEEDS_USER_REVIEW') {
    return { label: '待验收', tone: 'warning' };
  }
  if (upper === 'NEEDS_REWORK' || upper === 'RETRY') {
    return { label: '待修订', tone: 'warning' };
  }
  if (upper === 'FAILED' || upper === 'REJECTED' || upper === 'FAIL') {
    return { label: '未通过', tone: 'danger' };
  }
  return { label: trimmed, tone: 'neutral' };
}

function renderKindIcon(kind: DeliverableFileKind) {
  switch (kind) {
    case 'table':
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <rect x="2.5" y="3" width="13" height="12" rx="1.5" />
          <line x1="2.5" y1="7" x2="15.5" y2="7" />
          <line x1="7" y1="7" x2="7" y2="15" />
          <line x1="11.5" y1="7" x2="11.5" y2="15" />
        </svg>
      );
    case 'code':
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M6.2 5.5 2.7 9l3.5 3.5" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M11.8 5.5 15.3 9l-3.5 3.5" strokeLinecap="round" strokeLinejoin="round" />
          <line x1="10.2" y1="4.5" x2="7.8" y2="13.5" strokeLinecap="round" />
        </svg>
      );
    case 'image':
    case 'video':
    case 'audio':
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <rect x="2.5" y="3.5" width="13" height="11" rx="1.5" />
          <circle cx="6.2" cy="7.2" r="1.1" />
          <path d="M3 13l3.6-3.4 2.7 2.5 2.2-2 3.5 2.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    default:
      return (
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M4.5 2.5h6l3 3v10h-9v-13Z" strokeLinejoin="round" />
          <path d="M10.5 2.5v3h3" strokeLinejoin="round" />
          <line x1="6.8" y1="9" x2="11.2" y2="9" strokeLinecap="round" />
          <line x1="6.8" y1="12" x2="10.2" y2="12" strokeLinecap="round" />
        </svg>
      );
  }
}

export function DeliverableCard({
  id,
  title,
  taskTitle,
  taskId,
  stepTitle,
  kind,
  summary,
  versionLabel,
  verdict,
  sourceCount,
  updatedAt,
  canDownload = false,
  onPreview,
  onDownload,
  onOpenTask,
  className,
}: DeliverableCardProps) {
  const kindMeta = KIND_META[kind];
  const verdictDisplay = mapVerdictDisplay(verdict);
  const showDownload = canDownload && onDownload !== undefined;
  const hasSummary = summary !== undefined && summary !== null && summary.trim().length > 0;
  const hasVersion =
    versionLabel !== undefined && versionLabel !== null && versionLabel.trim().length > 0;
  const hasSources = typeof sourceCount === 'number' && sourceCount > 0;
  const relativeUpdated = updatedAt !== undefined && updatedAt !== null ? formatRelativeTime(updatedAt) : null;

  const classes = ['ds-deliverable-card', className?.trim() ?? ''].filter(Boolean).join(' ');

  return (
    <article className={classes} data-deliverable-id={id}>
      <div className="ds-deliverable-header">
        <div className="ds-deliverable-heading">
          <span
            className={`ds-deliverable-icon ${kindMeta.iconMod}`.trim()}
            role="img"
            aria-label={kindMeta.label}
          >
            {renderKindIcon(kind)}
          </span>

          <div className="ds-deliverable-titles">
            <div className="ds-deliverable-title-row">
              <h4 className="ds-deliverable-title">{title}</h4>
              {hasVersion && <span className="ds-deliverable-version">{versionLabel.trim()}</span>}
            </div>

            <div className="ds-deliverable-origin">
              <button
                type="button"
                className="ds-deliverable-task-btn"
                onClick={() => onOpenTask(taskId)}
              >
                {taskTitle}
              </button>
              <span aria-hidden="true">/</span>
              <span>{stepTitle}</span>
            </div>
          </div>
        </div>

        {verdictDisplay !== null && (
          <Badge tone={verdictDisplay.tone} size="sm" dot>
            {verdictDisplay.label}
          </Badge>
        )}
      </div>

      {hasSummary && <p className="ds-deliverable-summary">{summary.trim()}</p>}

      <div className="ds-deliverable-footer">
        <div className="ds-deliverable-meta">
          <span>{kindMeta.label}</span>
          {hasSources && <span>引用 {sourceCount} 个来源</span>}
          {relativeUpdated !== null && relativeUpdated !== '—' && <span>更新于 {relativeUpdated}</span>}
        </div>

        <div className="ds-deliverable-actions">
          <Button variant="secondary" size="sm" onClick={onPreview}>
            预览成果
          </Button>
          {showDownload && (
            <Button variant="ghost" size="sm" onClick={onDownload}>
              下载
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={() => onOpenTask(taskId)}>
            查看任务
          </Button>
        </div>
      </div>
    </article>
  );
}
