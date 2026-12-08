import { useEffect, useId, useState } from 'react';
import type { ApprovalBusinessPreviewDto, PendingApprovalDto, SessionIdentityDto } from '../../api';
import {
  evaluateApprovalEligibility,
  getApprovalBusinessSummary,
  getApprovalBusinessTitle,
} from '../status/approval-policy';
import { formatFriendlyUsd } from '../status/status-map';
import { AgentAvatar } from './AgentAvatar';
import { Badge } from './Badge';
import { Button } from './Button';
import { ConfirmDialog } from './ConfirmDialog';
import './composites.css';

export interface ApprovalCardProps {
  readonly approval: PendingApprovalDto;
  readonly session: SessionIdentityDto | null;
  readonly taskTitle?: string | null | undefined;
  readonly companyStopped?: boolean | undefined;
  readonly guardBlockedReason?: string | null | undefined;
  readonly approving?: boolean | undefined;
  readonly onApprove: (approval: PendingApprovalDto, reviewRef: string) => void;
  readonly onOpenTask?: ((taskId: string) => void) | undefined;
  readonly showTechnicalDetails?: boolean | undefined;
  readonly className?: string | undefined;
}

const PREVIEW_KIND_LABELS: Readonly<Record<ApprovalBusinessPreviewDto['kind'], string>> = {
  payment: '资金与支付',
  email: '对外邮件',
  publish: '内容发布',
  file_diff: '文件变更',
  generic: '受控外部操作',
};

function formatDateTimeZh(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) {
    return iso;
  }
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatRequesterLabel(principalId: string): string {
  const trimmed = principalId.trim();
  if (trimmed.length === 0) {
    return '执行主体';
  }
  if (UUID_RE.test(trimmed)) {
    return `执行主体 #${trimmed.slice(0, 8).toUpperCase()}`;
  }
  if (trimmed.startsWith('agent:')) {
    const raw = trimmed.slice('agent:'.length).trim();
    if (raw.length === 0) {
      return 'AI 专员';
    }
    return UUID_RE.test(raw)
      ? `AI 专员 (#${raw.slice(0, 8).toUpperCase()})`
      : `AI 专员 (${raw})`;
  }
  if (trimmed.startsWith('service:')) {
    const raw = trimmed.slice('service:'.length).trim();
    if (raw.length === 0) {
      return '服务主体';
    }
    return UUID_RE.test(raw)
      ? `服务主体 #${raw.slice(0, 8).toUpperCase()}`
      : `服务 (${raw})`;
  }
  if (trimmed.startsWith('principal:')) {
    const raw = trimmed.slice('principal:'.length).trim();
    if (raw.length === 0) {
      return '执行主体';
    }
    return UUID_RE.test(raw) ? `执行主体 #${raw.slice(0, 8).toUpperCase()}` : raw;
  }
  return trimmed;
}

function resolveRequesterAvatarKind(principalId: string): 'agent' | 'human' | 'service' {
  const trimmed = principalId.trim();
  if (trimmed.startsWith('agent:')) {
    return 'agent';
  }
  if (
    trimmed.length === 0 ||
    UUID_RE.test(trimmed) ||
    trimmed.startsWith('service:') ||
    (trimmed.startsWith('principal:') && UUID_RE.test(trimmed.slice('principal:'.length).trim()))
  ) {
    return 'service';
  }
  return 'human';
}

function hasPositiveMicroUsd(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return false;
  }
  return Number(trimmed) > 0;
}

export function ApprovalCard({
  approval,
  session,
  taskTitle,
  companyStopped = false,
  guardBlockedReason,
  approving = false,
  onApprove,
  onOpenTask,
  showTechnicalDetails = false,
  className,
}: ApprovalCardProps) {
  const detailsPanelId = useId();
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [expandedReviewKey, setExpandedReviewKey] = useState<string | null>(null);
  const [confirmOpenKey, setConfirmOpenKey] = useState<string | null>(null);

  // Schedule exact boundary refresh when expiresAt passes so expired approvals invalidate immediately
  useEffect(() => {
    const expMs = Date.parse(approval.expiresAt);
    if (!Number.isFinite(expMs)) {
      return undefined;
    }
    const remainingMs = expMs - Date.now();
    if (remainingMs <= 0) {
      setNowMs(Date.now());
      return undefined;
    }
    const delayMs = Math.min(remainingMs + 50, 30 * 60 * 1000);
    const timer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [approval.expiresAt, nowMs]);

  const evaluation = evaluateApprovalEligibility(approval, session, nowMs);
  const preview = approval.businessPreview ?? null;
  const reviewRef =
    typeof approval.reviewRef === 'string' && approval.reviewRef.trim().length > 0
      ? approval.reviewRef.trim()
      : null;

  const isExpired = evaluation.state === 'expired' || (Number.isFinite(Date.parse(approval.expiresAt)) && nowMs >= Date.parse(approval.expiresAt));
  const isIncomplete = evaluation.state === 'incomplete' || preview?.incomplete === true;

  // Authoritative policy + defense-in-depth checks against guard/reviewRef/preview
  const hasGuardBlock =
    companyStopped ||
    (guardBlockedReason !== undefined &&
      guardBlockedReason !== null &&
      guardBlockedReason.trim().length > 0);
  const canReviewAndApprove =
    evaluation.canApproveInConsole &&
    evaluation.state === 'reviewable' &&
    !isExpired &&
    !isIncomplete &&
    preview !== null &&
    reviewRef !== null &&
    !hasGuardBlock;

  // Composite key binds expanded & confirm states strictly to reviewKey, state, paramsHash, reviewRef, and expiresAt.
  // Any refresh mutation or expiry invalidates prior expansion automatically.
  const effectiveReviewKey = `${evaluation.reviewKey}|${evaluation.state}|${approval.paramsHash}|${reviewRef ?? ''}|${approval.expiresAt}`;
  const hasPreviewDetails = preview !== null;

  // Reset expansion and confirmation whenever the binding key changes or review eligibility flips,
  // so losing and regaining eligibility for the same approval always requires fresh expansion and confirmation.
  useEffect(() => {
    setExpandedReviewKey(null);
    setConfirmOpenKey(null);
  }, [effectiveReviewKey, canReviewAndApprove]);

  const isExpanded = hasPreviewDetails && !isExpired && expandedReviewKey === effectiveReviewKey;
  const isConfirmOpen = canReviewAndApprove && isExpanded && confirmOpenKey === effectiveReviewKey;

  const title =
    preview !== null && preview.title.trim().length > 0
      ? preview.title.trim()
      : getApprovalBusinessTitle(approval);

  const summary =
    preview !== null && preview.summary.trim().length > 0
      ? preview.summary.trim()
      : approval.businessSummary !== undefined && approval.businessSummary.trim().length > 0
        ? approval.businessSummary.trim()
        : getApprovalBusinessSummary(approval);

  const requesterLabel = formatRequesterLabel(approval.requesterPrincipalId);
  const displayTaskLabel =
    taskTitle !== undefined && taskTitle !== null && taskTitle.trim().length > 0
      ? taskTitle.trim()
      : UUID_RE.test(approval.taskId.trim())
        ? `关联任务 #${approval.taskId.trim().slice(0, 8).toUpperCase()}`
        : approval.taskId;
  const missingTerms = preview?.missingTerms ?? [];

  let blockBannerText: string | null = null;
  let blockBannerTone: 'danger' | 'warning' = 'warning';
  if (companyStopped) {
    blockBannerText =
      guardBlockedReason !== undefined &&
      guardBlockedReason !== null &&
      guardBlockedReason.trim().length > 0
        ? guardBlockedReason.trim()
        : '当前工作空间已触发紧急暂停，已禁止所有外部操作批准，恢复运行后方可继续。';
    blockBannerTone = 'danger';
  } else if (
    guardBlockedReason !== undefined &&
    guardBlockedReason !== null &&
    guardBlockedReason.trim().length > 0
  ) {
    blockBannerText = guardBlockedReason.trim();
    blockBannerTone = 'danger';
  } else if (evaluation.reasonText !== null) {
    blockBannerText = evaluation.reasonText;
    blockBannerTone =
      evaluation.state === 'expired' || evaluation.state === 'incomplete' ? 'danger' : 'warning';
  } else if (isIncomplete) {
    blockBannerText =
      '该操作的关键业务条款（如金额、收款方或用途）不完整或存在冲突，系统已禁止一键批准。';
    blockBannerTone = 'danger';
  } else if (reviewRef === null) {
    blockBannerText = '缺少服务端审批核验凭据（reviewRef），请刷新页面后重试。';
    blockBannerTone = 'warning';
  }

  const cardClasses = [
    'ds-approval-card',
    evaluation.riskTone === 'danger' ? 'ds-approval-card--danger' : '',
    evaluation.riskTone === 'info' ? 'ds-approval-card--info' : '',
    !canReviewAndApprove ? 'ds-approval-card--disabled' : '',
    className?.trim() ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const handleToggleDetails = (): void => {
    if (!hasPreviewDetails || isExpired) {
      return;
    }
    setExpandedReviewKey((prev) => (prev === effectiveReviewKey ? null : effectiveReviewKey));
  };

  const handleOpenConfirm = (): void => {
    if (!canReviewAndApprove || !isExpanded || approving) {
      return;
    }
    setConfirmOpenKey(effectiveReviewKey);
  };

  const handleConfirmApprove = (): void => {
    if (!canReviewAndApprove || !isExpanded || reviewRef === null || approving) {
      setConfirmOpenKey(null);
      return;
    }
    setConfirmOpenKey(null);
    onApprove(approval, reviewRef);
  };

  return (
    <article className={cardClasses} data-approval-id={approval.approvalId}>
      <header className="ds-approval-header">
        <div className="ds-approval-title-group">
          <div className="ds-approval-badges">
            <Badge tone={evaluation.riskTone} size="sm" dot>
              {evaluation.riskLabel}
            </Badge>
            {preview !== null && (
              <Badge tone="neutral" size="sm">
                {PREVIEW_KIND_LABELS[preview.kind]}
              </Badge>
            )}
            {isIncomplete && (
              <Badge tone="danger" size="sm">
                关键条款缺失
              </Badge>
            )}
            {isExpired && (
              <Badge tone="danger" size="sm">
                已过期
              </Badge>
            )}
          </div>
          <h3 className="ds-approval-title">{title}</h3>
        </div>

        <span className={`ds-approval-expiry${isExpired ? ' ds-approval-expiry--expired' : ''}`}>
          {isExpired ? '已过期 · ' : '有效期至 '}
          {formatDateTimeZh(approval.expiresAt)}
        </span>
      </header>

      <p className="ds-approval-summary">{summary}</p>

      <div className="ds-approval-meta-strip">
        <div className="ds-approval-meta-item">
          <span className="ds-approval-meta-label">发起方</span>
          <span className="ds-approval-meta-value" title={approval.requesterPrincipalId}>
            <AgentAvatar
              name={requesterLabel}
              kind={resolveRequesterAvatarKind(approval.requesterPrincipalId)}
              size="sm"
              decorative
            />
            <span>{requesterLabel}</span>
          </span>
        </div>

        <div className="ds-approval-meta-item">
          <span className="ds-approval-meta-label">关联任务</span>
          <span className="ds-approval-meta-value">
            {onOpenTask !== undefined ? (
              <button
                type="button"
                className="ds-approval-task-link"
                onClick={() => onOpenTask(approval.taskId)}
              >
                {displayTaskLabel}
              </button>
            ) : (
              <span>{displayTaskLabel}</span>
            )}
          </span>
        </div>

        {hasPositiveMicroUsd(approval.estimatedCostMicroUsd) && (
          <div className="ds-approval-meta-item">
            <span className="ds-approval-meta-label">预估成本</span>
            <span className="ds-approval-meta-value">
              {formatFriendlyUsd(approval.estimatedCostMicroUsd)}
            </span>
          </div>
        )}

        <div className="ds-approval-meta-item">
          <span className="ds-approval-meta-label">剩余授权名额</span>
          <span className="ds-approval-meta-value">需 {approval.remaining} 人确认</span>
        </div>
      </div>

      {blockBannerText !== null && (
        <div className={`ds-approval-banner ds-approval-banner--${blockBannerTone}`} role="alert">
          <span className="ds-approval-banner-title">
            {blockBannerTone === 'danger' ? '当前不可批准执行' : '审批权限提示'}
          </span>
          <span>{blockBannerText}</span>
          {isIncomplete && missingTerms.length > 0 && (
            <span>缺失条款：{missingTerms.join('、')}</span>
          )}
        </div>
      )}

      {hasPreviewDetails && isExpanded && (
        <section
          id={detailsPanelId}
          className="ds-approval-details-panel"
          aria-label="完整业务审批条款"
        >
          <div className="ds-approval-details-heading">
            <span>完整业务审批条款（已绑定当前核验版本）</span>
            <span>有效期至 {formatDateTimeZh(approval.expiresAt)}</span>
          </div>

          {preview.fields.length > 0 ? (
            <div className="ds-approval-fields-grid">
              {preview.fields.map((field, idx) => (
                <div
                  key={`${approval.approvalId}-field-${idx}`}
                  className={`ds-approval-field${
                    field.multiline === true ? ' ds-approval-field--multiline' : ''
                  }`}
                >
                  <span className="ds-approval-field-label">{field.label}</span>
                  {field.multiline === true ? (
                    <pre className="ds-approval-field-pre">{field.value}</pre>
                  ) : (
                    <span className="ds-approval-field-value">{field.value}</span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="ds-approval-summary">
              本次操作未附带额外结构化参数字段，请依据上方业务摘要与风险等级审慎确认。
            </p>
          )}
        </section>
      )}

      {showTechnicalDetails ? (
        <details className="ds-approval-tech">
          <summary>查看技术审计参数（运维模式）</summary>
          <div className="ds-approval-tech-grid">
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">approvalId</span>
              <span className="ds-approval-tech-val">{approval.approvalId}</span>
            </div>
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">requesterPrincipalId</span>
              <span className="ds-approval-tech-val">{approval.requesterPrincipalId}</span>
            </div>
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">taskId</span>
              <span className="ds-approval-tech-val">{approval.taskId}</span>
            </div>
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">capabilityRef</span>
              <span className="ds-approval-tech-val">{approval.capabilityRef}</span>
            </div>
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">targetRef</span>
              <span className="ds-approval-tech-val">{approval.targetRef}</span>
            </div>
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">paramsHash</span>
              <span className="ds-approval-tech-val">{approval.paramsHash}</span>
            </div>
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">actionIntentId</span>
              <span className="ds-approval-tech-val">{approval.actionIntentId}</span>
            </div>
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">stepId / runId</span>
              <span className="ds-approval-tech-val">
                {approval.stepId} / {approval.runId}
              </span>
            </div>
          </div>
        </details>
      ) : (
        <details className="ds-approval-tech ds-approval-tech-details">
          <summary>技术标识</summary>
          <div className="ds-approval-tech-grid">
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">发起主体标识</span>
              <span className="ds-approval-tech-val">{approval.requesterPrincipalId}</span>
            </div>
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">关联任务标识</span>
              <span className="ds-approval-tech-val">{approval.taskId}</span>
            </div>
            <div className="ds-approval-tech-item">
              <span className="ds-approval-tech-key">审批单标识</span>
              <span className="ds-approval-tech-val">{approval.approvalId}</span>
            </div>
          </div>
        </details>
      )}

      <footer className="ds-approval-footer">
        <div className="ds-approval-review-gate">
          {hasPreviewDetails && !isExpired && (
            <Button
              variant="secondary"
              size="sm"
              aria-expanded={isExpanded}
              aria-controls={detailsPanelId}
              onClick={handleToggleDetails}
            >
              {isExpanded ? '收起业务条款' : '展开核对完整业务条款'}
            </Button>
          )}
          {canReviewAndApprove && !isExpanded && (
            <span className="ds-approval-gate-hint">请先展开核对完整业务条款后再批准执行</span>
          )}
          {canReviewAndApprove && isExpanded && (
            <span className="ds-approval-gate-hint ds-approval-gate-hint--ready">
              已展开核对当前版本条款，可确认批准
            </span>
          )}
        </div>

        <Button
          variant={evaluation.riskTone === 'danger' ? 'danger' : 'primary'}
          size="sm"
          loading={approving}
          disabled={!canReviewAndApprove || !isExpanded || approving}
          onClick={handleOpenConfirm}
        >
          确认批准执行
        </Button>
      </footer>

      <ConfirmDialog
        open={isConfirmOpen}
        onClose={() => setConfirmOpenKey(null)}
        onConfirm={handleConfirmApprove}
        title="确认批准该外部操作？"
        description={`即将授权执行「${title}」（${evaluation.riskLabel}）。该操作将由服务端依据当前核验凭据执行，确认后不可撤回。`}
        confirmLabel="确认批准执行"
        cancelLabel="再检查一下"
        tone={evaluation.riskTone === 'danger' ? 'danger' : 'primary'}
        busy={approving}
      >
        <p className="ds-approval-summary">{summary}</p>
      </ConfirmDialog>
    </article>
  );
}
