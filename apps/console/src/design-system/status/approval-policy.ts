import type { PendingApprovalDto, SessionIdentityDto } from '../../api';

export type ApprovalEligibilityState =
  | 'reviewable'
  | 'incomplete'
  | 'expired'
  | 'redacted_or_ineligible_human'
  | 'service_principal_console_disabled';

export interface ApprovalEligibilityEvaluation {
  readonly state: ApprovalEligibilityState;
  readonly canApproveInConsole: boolean;
  readonly requiresExpansion: boolean;
  readonly reviewKey: string;
  readonly reasonText: string | null;
  readonly riskLabel: string;
  readonly riskTone: 'warning' | 'danger' | 'info';
}

/**
 * Exact binding key for expansion/review state. Any refresh that mutates reviewRef,
 * paramsHash, or expiresAt invalidates prior expansion automatically.
 */
export function buildApprovalReviewKey(approval: PendingApprovalDto): string {
  const ref = approval.reviewRef ?? approval.paramsHash;
  return `${approval.approvalId}:${ref}:${approval.expiresAt}`;
}

export function isApprovalExpired(
  approval: Pick<PendingApprovalDto, 'expiresAt'>,
  nowMs = Date.now(),
): boolean {
  const exp = Date.parse(approval.expiresAt);
  return Number.isFinite(exp) && nowMs >= exp;
}

export function classifyApprovalRisk(approval: PendingApprovalDto): {
  readonly label: string;
  readonly tone: 'warning' | 'danger' | 'info';
} {
  const kind = approval.businessPreview?.kind;
  const cap = approval.capabilityRef.toLowerCase();
  if (
    kind === 'payment' ||
    cap.includes('payment') ||
    cap.includes('transfer') ||
    cap.includes('refund') ||
    cap.includes('charge')
  ) {
    return { label: '资金与支付操作（高风险）', tone: 'danger' };
  }
  if (
    kind === 'publish' ||
    cap.includes('delete') ||
    cap.includes('revoke') ||
    cap.includes('publish') ||
    cap.includes('deploy')
  ) {
    return { label: '对外发布 / 不可逆操作（高风险）', tone: 'danger' };
  }
  if (
    kind === 'email' ||
    cap.includes('email') ||
    cap.includes('message') ||
    cap.includes('webhook') ||
    cap.includes('post')
  ) {
    return { label: '外部发送操作（中风险）', tone: 'warning' };
  }
  return { label: '受控外部操作', tone: 'info' };
}

/**
 * Single authoritative approval eligibility policy shared across User Workspace AND AI Operations.
 * Enforces INV-2:
 * - Service credentials are disabled in console UI because server omits businessPreview for service
 *   principals and cannot rule out incomplete payment/action terms.
 * - Incomplete previews are strictly disabled in both spaces.
 * - Missing/redacted previews for human principals are strictly disabled (never treated as simple).
 * - Reviewable human approvals require explicit detail expansion bound to exact reviewRef + expiresAt.
 */
export function evaluateApprovalEligibility(
  approval: PendingApprovalDto,
  session: SessionIdentityDto | null,
  nowMs = Date.now(),
): ApprovalEligibilityEvaluation {
  const reviewKey = buildApprovalReviewKey(approval);
  const risk = classifyApprovalRisk(approval);

  if (isApprovalExpired(approval, nowMs)) {
    return {
      state: 'expired',
      canApproveInConsole: false,
      requiresExpansion: false,
      reviewKey,
      reasonText: '该审批请求已过有效期，无法继续批准。',
      riskLabel: risk.label,
      riskTone: risk.tone,
    };
  }

  if (session?.kind === 'service') {
    return {
      state: 'service_principal_console_disabled',
      canApproveInConsole: false,
      requiresExpansion: false,
      reviewKey,
      reasonText:
        '当前为服务凭证，控制台无法获取完整业务条款校验结果。为防止误批不完整条款，请由具备 action.approve 权限的人工负责人登录审核。',
      riskLabel: risk.label,
      riskTone: risk.tone,
    };
  }

  const preview = approval.businessPreview ?? null;
  if (preview === null) {
    return {
      state: 'redacted_or_ineligible_human',
      canApproveInConsole: false,
      requiresExpansion: false,
      reviewKey,
      reasonText:
        '当前账号无权查看完整业务审批条款（例如您是该操作的发起人触发了职责分离，或缺少 action.approve 审批权限），无法执行批准。',
      riskLabel: risk.label,
      riskTone: risk.tone,
    };
  }

  if (preview.incomplete) {
    const missingDetail =
      preview.missingTerms && preview.missingTerms.length > 0
        ? `（缺失或冲突项：${preview.missingTerms.join('、')}）`
        : '';
    return {
      state: 'incomplete',
      canApproveInConsole: false,
      requiresExpansion: false,
      reviewKey,
      reasonText: `该操作的关键业务参数不完整或存在冲突${missingDetail}，系统已禁止一键批准。请核实任务上下文或取消后重新发起。`,
      riskLabel: risk.label,
      riskTone: risk.tone,
    };
  }

  if (!approval.reviewRef || approval.reviewRef.trim().length === 0) {
    return {
      state: 'redacted_or_ineligible_human',
      canApproveInConsole: false,
      requiresExpansion: false,
      reviewKey,
      reasonText: '缺少服务端审批核验凭据（reviewRef），请刷新后重试。',
      riskLabel: risk.label,
      riskTone: risk.tone,
    };
  }

  return {
    state: 'reviewable',
    canApproveInConsole: true,
    requiresExpansion: true,
    reviewKey,
    reasonText: null,
    riskLabel: risk.label,
    riskTone: risk.tone,
  };
}

export function getApprovalBusinessTitle(approval: PendingApprovalDto): string {
  const title = approval.businessPreview?.title?.trim();
  if (title && title.length > 0) {
    return title;
  }
  const cap = approval.capabilityRef.toLowerCase();
  if (cap.includes('payment')) return '对外付款授权申请';
  if (cap.includes('email')) return '对外邮件发送授权';
  if (cap.includes('webhook')) return '外部系统回调通知授权';
  if (cap.includes('publish')) return '内容对外发布授权';
  return '受控外部操作授权申请';
}

export function getApprovalBusinessSummary(approval: PendingApprovalDto): string {
  const previewSummary = approval.businessPreview?.summary?.trim();
  if (previewSummary && previewSummary.length > 0) {
    return previewSummary;
  }
  const topSummary = approval.businessSummary?.trim();
  if (topSummary && topSummary.length > 0) {
    return topSummary;
  }
  return 'AI 团队准备执行一项具有外部影响的受控动作，请展开核对完整业务详情后再决定是否授权。';
}
