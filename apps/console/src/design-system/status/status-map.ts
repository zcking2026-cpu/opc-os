import type {
  OverviewDto,
  PendingApprovalDto,
  TaskDeliverableStepUserDto,
  TaskDeliverablesUserDto,
  TaskDto,
  TaskStepDto,
} from '../../api';
import type { SemanticTone } from '../colors';

export interface UnifiedStatusDisplay {
  readonly rawStatus: string;
  readonly userLabel: string;
  readonly opsLabel: string;
  readonly tone: SemanticTone;
  readonly active?: boolean;
  readonly nextActionHint?: string;
}

export type MyTaskFilterBucket =
  | 'all'
  | 'running'
  | 'waiting_user'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const MY_TASK_FILTER_LABELS: Readonly<Record<MyTaskFilterBucket, string>> = {
  all: '全部任务',
  running: '正在执行',
  waiting_user: '等待用户',
  waiting_approval: '等待审批',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
};

const CORE_STATUS_MAP: Readonly<Record<string, Omit<UnifiedStatusDisplay, 'rawStatus'>>> = {
  DRAFT: {
    userLabel: '草稿（待启动）',
    opsLabel: 'DRAFT',
    tone: 'neutral',
    nextActionHint: '确认计划后点击开始执行',
  },
  READY: {
    userLabel: '等待开始',
    opsLabel: 'READY',
    tone: 'info',
    nextActionHint: 'AI 团队即将认领并开始处理',
  },
  LEASED: {
    userLabel: '正在准备',
    opsLabel: 'LEASED',
    tone: 'info',
    active: true,
    nextActionHint: '负责的 AI 专员已接单准备执行',
  },
  RUNNING: {
    userLabel: '正在执行',
    opsLabel: 'RUNNING',
    tone: 'primary',
    active: true,
    nextActionHint: 'AI 正在推进当前阶段',
  },
  ACTIVE: {
    userLabel: '正在执行',
    opsLabel: 'ACTIVE',
    tone: 'primary',
    active: true,
    nextActionHint: 'AI 团队正在协作推进中',
  },
  WAITING: {
    userLabel: '等待外部条件',
    opsLabel: 'WAITING',
    tone: 'warning',
    nextActionHint: '正在等待外部条件或你补充必要信息',
  },
  WAITING_APPROVAL: {
    userLabel: '等待审批',
    opsLabel: 'WAITING_APPROVAL',
    tone: 'warning',
    nextActionHint: '请前往「待我审批」确认授权操作',
  },
  READY_TO_RESUME: {
    userLabel: '等待继续',
    opsLabel: 'READY_TO_RESUME',
    tone: 'info',
    active: true,
    nextActionHint: '前置条件已满足，系统将自动恢复执行',
  },
  RETRY_READY: {
    userLabel: '正在准备重试',
    opsLabel: 'RETRY_READY',
    tone: 'warning',
    active: true,
    nextActionHint: '正在安排自动重试',
  },
  VERIFYING: {
    userLabel: '等待验收',
    opsLabel: 'VERIFYING',
    tone: 'warning',
    nextActionHint: '成果已产出，请查看并决定通过或修改',
  },
  BLOCKED: {
    userLabel: '存在卡点',
    opsLabel: 'BLOCKED',
    tone: 'danger',
    nextActionHint: '请查看阻塞原因并补充信息或调整方案',
  },
  STALE: {
    userLabel: '状态待刷新',
    opsLabel: 'STALE',
    tone: 'warning',
    nextActionHint: '点击刷新同步最新执行状态',
  },
  CANCELLING: {
    userLabel: '正在取消',
    opsLabel: 'CANCELLING',
    tone: 'neutral',
    nextActionHint: '正在安全中止执行',
  },
  SUCCEEDED: {
    userLabel: '已完成',
    opsLabel: 'SUCCEEDED',
    tone: 'success',
  },
  COMPLETED: {
    userLabel: '已完成',
    opsLabel: 'COMPLETED',
    tone: 'success',
  },
  FAILED: {
    userLabel: '执行失败',
    opsLabel: 'FAILED',
    tone: 'danger',
    nextActionHint: '请查看失败原因并决定重试或调整计划',
  },
  LOST: {
    userLabel: '执行中断',
    opsLabel: 'LOST',
    tone: 'danger',
    nextActionHint: '执行过程中断，可检查详情后重试',
  },
  CANCELLED: {
    userLabel: '已取消',
    opsLabel: 'CANCELLED',
    tone: 'neutral',
  },
  SUPERSEDED: {
    userLabel: '已替换（历史步骤）',
    opsLabel: 'SUPERSEDED',
    tone: 'neutral',
  },
  PAUSED: {
    userLabel: '已暂停',
    opsLabel: 'PAUSED',
    tone: 'warning',
    nextActionHint: '点击「恢复执行」即可继续推进',
  },
};

function hasChineseText(value: string | null | undefined): value is string {
  return typeof value === 'string' && /[\u4e00-\u9fa5]/.test(value.trim());
}

export function isTerminalStatus(status: string): boolean {
  const upper = status.toUpperCase();
  return upper === 'COMPLETED' || upper === 'SUCCEEDED' || upper === 'FAILED' || upper === 'CANCELLED';
}

export function mapRawStatus(status: string): UnifiedStatusDisplay {
  const upper = status.trim().toUpperCase();
  const entry = CORE_STATUS_MAP[upper];
  if (entry !== undefined) {
    return { rawStatus: upper, ...entry };
  }
  return {
    rawStatus: upper || 'UNKNOWN',
    userLabel: '处理中',
    opsLabel: upper || 'UNKNOWN',
    tone: 'neutral',
  };
}

export function getStepStatusDisplay(
  step: Pick<TaskStepDto, 'status' | 'inActivePlan'> & { readonly businessStatus?: string | null },
): UnifiedStatusDisplay {
  if (step.inActivePlan === false) {
    return {
      rawStatus: step.status,
      userLabel: '已替换（历史步骤）',
      opsLabel: `SUPERSEDED (${step.status})`,
      tone: 'neutral',
    };
  }
  const base = mapRawStatus(step.status);
  if (hasChineseText(step.businessStatus)) {
    return {
      ...base,
      userLabel: step.businessStatus.trim(),
    };
  }
  return base;
}

export interface TaskStatusContext {
  readonly pendingApprovalCount?: number;
  readonly openClarificationCount?: number;
}

function hasActiveFailedStep(
  activeSteps: readonly Pick<TaskStepDto, 'status'>[],
): boolean {
  return activeSteps.some((s) => {
    const st = s.status.toUpperCase();
    return st === 'FAILED' || st === 'LOST' || st === 'BLOCKED';
  });
}

export function getTaskStatusDisplay(
  task: Pick<TaskDto, 'status' | 'paused' | 'steps'> & { readonly businessStatus?: string | null },
  ctx?: TaskStatusContext,
): UnifiedStatusDisplay {
  const upper = task.status.toUpperCase();
  if (upper === 'CANCELLED' || upper === 'CANCELLING') {
    return mapRawStatus(upper);
  }
  if (upper === 'COMPLETED' || upper === 'SUCCEEDED') {
    return mapRawStatus(upper);
  }
  if (upper === 'FAILED' || upper === 'BLOCKED' || upper === 'LOST') {
    return mapRawStatus(upper);
  }
  const activeSteps = task.steps.filter((s) => s.inActivePlan !== false);
  if (!isTerminalStatus(upper) && hasActiveFailedStep(activeSteps)) {
    return {
      rawStatus: upper,
      userLabel: '部分步骤遇阻',
      opsLabel: upper,
      tone: 'danger',
      nextActionHint: '请进入任务详情查看卡点或发起重试',
    };
  }
  if (
    (ctx?.pendingApprovalCount ?? 0) > 0 ||
    upper === 'WAITING_APPROVAL' ||
    activeSteps.some((s) => s.status.toUpperCase() === 'WAITING_APPROVAL')
  ) {
    return mapRawStatus('WAITING_APPROVAL');
  }
  if (task.paused === true) {
    return mapRawStatus('PAUSED');
  }
  if ((ctx?.openClarificationCount ?? 0) > 0) {
    return {
      rawStatus: upper,
      userLabel: '等待你补充信息',
      opsLabel: upper,
      tone: 'warning',
      nextActionHint: 'AI 需要你回答澄清问题后才能继续',
    };
  }
  if (upper === 'VERIFYING' || activeSteps.some((s) => s.status.toUpperCase() === 'VERIFYING')) {
    return mapRawStatus('VERIFYING');
  }
  const base = mapRawStatus(upper);
  if (hasChineseText(task.businessStatus)) {
    return { ...base, userLabel: task.businessStatus.trim() };
  }
  return base;
}

/**
 * Deterministic primary-bucket classifier guaranteeing every legal TaskStatus maps
 * to at least one operational bucket alongside 'all'.
 */
export function classifyTaskBucket(
  task: Pick<TaskDto, 'taskId' | 'status' | 'paused' | 'steps'>,
  approvals: readonly PendingApprovalDto[],
  hydratedClarificationCount?: number,
): Exclude<MyTaskFilterBucket, 'all'> {
  const upper = task.status.toUpperCase();
  if (upper === 'CANCELLED' || upper === 'CANCELLING') {
    return 'cancelled';
  }
  const activeSteps = task.steps.filter((s) => s.inActivePlan !== false);
  if (
    upper === 'FAILED' ||
    upper === 'BLOCKED' ||
    upper === 'LOST' ||
    (!isTerminalStatus(upper) && hasActiveFailedStep(activeSteps))
  ) {
    return 'failed';
  }
  if (upper === 'COMPLETED' || upper === 'SUCCEEDED') {
    return 'completed';
  }
  const hasApproval =
    upper === 'WAITING_APPROVAL' ||
    approvals.some((a) => a.taskId === task.taskId) ||
    activeSteps.some((s) => s.status.toUpperCase() === 'WAITING_APPROVAL');
  if (hasApproval) {
    return 'waiting_approval';
  }
  if (
    (hydratedClarificationCount ?? 0) > 0 ||
    upper === 'VERIFYING' ||
    activeSteps.some((s) => s.status.toUpperCase() === 'VERIFYING') ||
    task.paused === true ||
    upper === 'DRAFT'
  ) {
    return 'waiting_user';
  }
  return 'running';
}

export interface TaskProgressInfo {
  readonly totalActiveSteps: number;
  readonly completedSteps: number;
  readonly verifyingSteps: number;
  readonly runningSteps: number;
  readonly percent: number | null;
}

/**
 * Computes real step-based progress ONLY when active steps exist (never fabricates fake percentages).
 */
export function computeRealTaskProgress(task: Pick<TaskDto, 'steps'>): TaskProgressInfo {
  const activeSteps = task.steps.filter((s) => s.inActivePlan !== false);
  const totalActiveSteps = activeSteps.length;
  if (totalActiveSteps === 0) {
    return {
      totalActiveSteps: 0,
      completedSteps: 0,
      verifyingSteps: 0,
      runningSteps: 0,
      percent: null,
    };
  }
  let completedSteps = 0;
  let verifyingSteps = 0;
  let runningSteps = 0;
  for (const s of activeSteps) {
    const st = s.status.toUpperCase();
    if (st === 'SUCCEEDED' || st === 'COMPLETED') {
      completedSteps += 1;
    } else if (st === 'VERIFYING') {
      verifyingSteps += 1;
    } else if (st === 'RUNNING' || st === 'LEASED' || st === 'READY_TO_RESUME' || st === 'RETRY_READY') {
      runningSteps += 1;
    }
  }
  return {
    totalActiveSteps,
    completedSteps,
    verifyingSteps,
    runningSteps,
    percent: Math.round((completedSteps / totalActiveSteps) * 100),
  };
}

const KNOWN_BLOCKED_CODE_MESSAGES: Readonly<Record<string, string>> = {
  FENCING_EPOCH_STALE: '上一次执行连接超时已安全中断，系统将自动重新续接执行。',
  BUDGET_INSUFFICIENT: '当前预算余额不足或预算账户已暂停，请检查系统设置中的预算状态。',
  BUDGET_EXCEEDED: '当前预算余额不足或预算账户已暂停，请检查系统设置中的预算状态。',
  QUOTA_EXCEEDED: '当前工作空间并发或配额已达上限，请稍后重试或联系管理员调整配额限制。',
  RATE_LIMIT_EXCEEDED: '当前请求触发了频控限制，系统将在稍后自动重试或请稍候再试。',
  NO_FEASIBLE_PROFILE: '当前没有可用的 AI 模型满足本步骤要求，请联系管理员检查模型配置。',
  ORCHESTRATION_PERMISSION_MISSING: '当前步骤缺少必要授权，需要管理员或具备相应权限的人员确认。',
  FORBIDDEN: '当前步骤缺少必要授权，需要管理员或具备相应权限的人员确认。',
  SEPARATION_OF_DUTIES: '当前步骤缺少必要授权，需要管理员或具备相应权限的人员确认。',
  SEPARATION_OF_DUTIES_VIOLATION: '当前步骤缺少必要授权，需要管理员或具备相应权限的人员确认。',
  UNAUTHORIZED: '当前会话凭据已失效或权限不足，请刷新页面或重新登录后再试。',
  HALTED_LOOP: 'AI 在当前步骤尝试多次后已自动暂停，建议在任务详情中补充说明或调整要求后重试。',
  HALTED_MAX_ITERATIONS:
    'AI 在当前步骤尝试多次后已自动暂停，建议在任务详情中补充说明或调整要求后重试。',
  COMPANY_STOPPED: '工作空间已触发紧急暂停，恢复运行后将继续执行。',
  EXECUTION_FAILED:
    '步骤执行过程中遇到内部或外部工具异常，暂未完成本次处理。请查看任务详情，可尝试重试或调整指令。',
  TOOL_EXECUTION_FAILED:
    '步骤执行过程中遇到内部或外部工具异常，暂未完成本次处理。请查看任务详情，可尝试重试或调整指令。',
  INTERNAL_ERROR:
    '步骤执行过程中遇到内部异常，已安全暂停。请查看任务详情，可尝试重试或调整指令。',
  VALIDATION_ERROR: '步骤执行参数或上下文校验未通过，建议在任务详情中检查输入条件后重试。',
  CONFLICT_CAS: '任务状态已发生更新，系统已安全中止本次变更，请刷新后重试。',
  NOT_FOUND_OR_FORBIDDEN: '关联上下文暂不可访问或已变更，请刷新任务详情后核查。',
  TIMEOUT: '步骤执行超时已安全中断，请稍后重试或在任务详情中调整要求。',
  STEP_TIMEOUT: '步骤执行超时已安全中断，请稍后重试或在任务详情中调整要求。',
};

const GENERIC_WRAPPED_PRECHECK_USER_MESSAGE =
  '步骤执行前置检查未通过，当前无法继续执行。请检查任务配置或联系管理员排查。';
const GENERIC_WRAPPED_EXECUTION_USER_MESSAGE =
  '步骤执行过程中遇到系统异常，已安全暂停。请刷新任务状态，或尝试重试与调整任务要求。';
const GENERIC_UNRECOGNIZED_BLOCKER_USER_MESSAGE =
  '当前步骤遇到执行或依赖异常，已安全暂停。请查看任务详情后尝试重试或调整要求。';

const GENERIC_FALLBACK_CODES = new Set([
  'EXECUTION_FAILED',
  'INTERNAL_ERROR',
  'VALIDATION_ERROR',
  'UNKNOWN_ERROR',
]);

function mapKnownBlockedTokens(text: string): string | null {
  if (/FENCING_EPOCH_STALE|SubmitStepOutcome|worker lease/i.test(text)) {
    return KNOWN_BLOCKED_CODE_MESSAGES['FENCING_EPOCH_STALE']!;
  }
  if (/BUDGET_INSUFFICIENT|BUDGET_EXCEEDED|\benvelope\b/i.test(text)) {
    return KNOWN_BLOCKED_CODE_MESSAGES['BUDGET_INSUFFICIENT']!;
  }
  if (/QUOTA_EXCEEDED|CONCURRENCY_LIMIT/i.test(text)) {
    return KNOWN_BLOCKED_CODE_MESSAGES['QUOTA_EXCEEDED']!;
  }
  if (/NO_FEASIBLE_PROFILE/i.test(text)) {
    return KNOWN_BLOCKED_CODE_MESSAGES['NO_FEASIBLE_PROFILE']!;
  }
  if (/ORCHESTRATION_PERMISSION_MISSING|SEPARATION_OF_DUTIES|FORBIDDEN/i.test(text)) {
    return KNOWN_BLOCKED_CODE_MESSAGES['ORCHESTRATION_PERMISSION_MISSING']!;
  }
  if (/HALTED_LOOP|HALTED_MAX_ITERATIONS/i.test(text)) {
    return KNOWN_BLOCKED_CODE_MESSAGES['HALTED_LOOP']!;
  }
  if (/COMPANY_STOPPED/i.test(text)) {
    return KNOWN_BLOCKED_CODE_MESSAGES['COMPANY_STOPPED']!;
  }
  if (/EXECUTION_FAILED/i.test(text)) {
    return KNOWN_BLOCKED_CODE_MESSAGES['EXECUTION_FAILED']!;
  }
  return null;
}

/**
 * Redacts raw backend error strings into plain Chinese user-friendly explanations for User Workspace.
 */
export function sanitizeBlockedReasonForUser(reason: string | null | undefined): string | null {
  if (!reason) {
    return null;
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // 1. Detect localized runtime-wrapped error strings such as:
  //    "步骤执行出错（EXECUTION_FAILED）：<raw exception>"
  //    "步骤执行前置检查失败（NO_FEASIBLE_PROFILE）：<raw exception>"
  const wrappedMatch = trimmed.match(
    /^(步骤执行出错|步骤执行前置检查失败|执行异常中断|执行前置阶段异常中断)\s*[（(]\s*([A-Z][A-Z0-9_]{2,})\s*[）)]\s*[：:]\s*(.*)$/s,
  );
  if (wrappedMatch !== null) {
    const prefix = wrappedMatch[1]!;
    const embeddedCode = wrappedMatch[2]!;
    const innerRaw = wrappedMatch[3] ?? '';
    const isPreflight =
      prefix === '步骤执行前置检查失败' || prefix === '执行前置阶段异常中断';

    if (!GENERIC_FALLBACK_CODES.has(embeddedCode)) {
      const directMapped = KNOWN_BLOCKED_CODE_MESSAGES[embeddedCode];
      if (directMapped !== undefined) {
        return directMapped;
      }
      const innerSpecific = mapKnownBlockedTokens(innerRaw);
      if (innerSpecific !== null) {
        return innerSpecific;
      }
      return isPreflight
        ? GENERIC_WRAPPED_PRECHECK_USER_MESSAGE
        : GENERIC_WRAPPED_EXECUTION_USER_MESSAGE;
    }

    const innerSpecific = mapKnownBlockedTokens(innerRaw);
    if (innerSpecific !== null) {
      return innerSpecific;
    }
    return (
      KNOWN_BLOCKED_CODE_MESSAGES[embeddedCode] ??
      (isPreflight ? GENERIC_WRAPPED_PRECHECK_USER_MESSAGE : GENERIC_WRAPPED_EXECUTION_USER_MESSAGE)
    );
  }

  // 2. Detect any other string embedding an uppercase error code inside parentheses
  const embeddedCodeMatch = trimmed.match(/[（(]\s*([A-Z][A-Z0-9_]{2,})\s*[）)]/);
  if (embeddedCodeMatch !== null) {
    const code = embeddedCodeMatch[1]!;
    const directMapped = KNOWN_BLOCKED_CODE_MESSAGES[code];
    if (directMapped !== undefined) {
      return directMapped;
    }
    const tokenMapped = mapKnownBlockedTokens(trimmed);
    if (tokenMapped !== null) {
      return tokenMapped;
    }
    return GENERIC_UNRECOGNIZED_BLOCKER_USER_MESSAGE;
  }

  // 3. Detect known backend codes / keywords in unwrapped strings
  const knownMapped = mapKnownBlockedTokens(trimmed);
  if (knownMapped !== null) {
    return knownMapped;
  }
  if (
    /\bmodel\b/i.test(trimmed) &&
    !/\b(?:TypeError|ReferenceError|SyntaxError|RangeError|Error)\s*:/i.test(trimmed)
  ) {
    return KNOWN_BLOCKED_CODE_MESSAGES['NO_FEASIBLE_PROFILE']!;
  }

  // 4. Remove leading raw uppercase error codes like "SOME_CODE: ..."
  const stripped = trimmed.replace(/^[A-Z][A-Z0-9_]{2,}:\s*/, '').trim();
  if (stripped.length === 0) {
    return GENERIC_UNRECOGNIZED_BLOCKER_USER_MESSAGE;
  }

  // 5. Never leak raw non-Chinese runtime exceptions or stack traces
  if (!hasChineseText(stripped)) {
    return GENERIC_UNRECOGNIZED_BLOCKER_USER_MESSAGE;
  }
  if (
    /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|OpcError|ECONNREFUSED|ETIMEDOUT|SQLSTATE)\b/.test(
      stripped,
    ) ||
    /\bat\s+[^\s]+\s*\([^)]*:\d+:\d+\)/.test(stripped)
  ) {
    return GENERIC_UNRECOGNIZED_BLOCKER_USER_MESSAGE;
  }

  return stripped;
}

export function formatFriendlyUsd(formattedOrMicroUsd: string | null | undefined): string {
  if (!formattedOrMicroUsd) {
    return '暂无费用';
  }
  const trimmed = formattedOrMicroUsd.trim();
  if (trimmed.startsWith('$')) {
    const numeric = Number(trimmed.slice(1));
    if (Number.isFinite(numeric)) {
      if (numeric === 0) return '$0.00';
      if (numeric < 0.01) return '< $0.01';
      return `$${numeric.toFixed(2)}`;
    }
    return trimmed;
  }
  if (/^-?\d+$/.test(trimmed)) {
    const val = Number(trimmed) / 1_000_000;
    if (Number.isFinite(val)) {
      if (val === 0) return '$0.00';
      if (Math.abs(val) < 0.01) return '< $0.01';
      return `$${val.toFixed(2)}`;
    }
  }
  return trimmed;
}

export function formatRelativeTime(isoString: string | null | undefined): string {
  if (!isoString) {
    return '—';
  }
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) {
    return isoString;
  }
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  return new Date(ts).toLocaleDateString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function isVerifyingTaskCandidate(task: Pick<TaskDto, 'status' | 'steps'>): boolean {
  const upper = task.status.toUpperCase();
  if (isTerminalStatus(upper)) {
    return false;
  }
  if (upper === 'VERIFYING') {
    return true;
  }
  return task.steps.some(
    (step) => step.inActivePlan !== false && step.status.toUpperCase() === 'VERIFYING',
  );
}

export function isStepAwaitingVerification(
  step: Pick<TaskDeliverableStepUserDto, 'status' | 'reviewStatus'>,
): boolean {
  return step.status.toUpperCase() === 'VERIFYING' || step.reviewStatus === 'PENDING_REVIEW';
}

/**
 * Counts individual pending verification items consistently across both the Workspace sidebar badge
 * and the Approvals page (counting active VERIFYING steps pre-hydration and hydrated deliverable
 * steps awaiting verification post-hydration).
 */
export function countPendingVerifyingItems(
  overview: Pick<OverviewDto, 'tasks'> | null | undefined,
  userDeliverablesByTask: Readonly<Record<string, TaskDeliverablesUserDto | undefined>>,
): number {
  if (overview === null || overview === undefined) {
    return 0;
  }
  let count = 0;
  for (const task of overview.tasks) {
    if (!isVerifyingTaskCandidate(task)) {
      continue;
    }
    const dto = userDeliverablesByTask[task.taskId];
    if (dto === undefined) {
      const activeVerifying = task.steps.filter(
        (step) => step.inActivePlan !== false && step.status.toUpperCase() === 'VERIFYING',
      ).length;
      count += activeVerifying > 0 ? activeVerifying : 1;
    } else {
      for (const step of dto.steps) {
        if (isStepAwaitingVerification(step)) {
          count += 1;
        }
      }
    }
  }
  return count;
}

export function buildTaskFingerprint(task: TaskDto | undefined): string {
  if (task === undefined) {
    return '';
  }
  const stepDigest = task.steps
    .map(
      (s) =>
        `${s.stepId}:${s.status}:${s.version ?? ''}:${s.inActivePlan === false ? '0' : '1'}:${s.blockedReason ?? ''}`,
    )
    .join('|');
  return `${task.taskId}:${task.status}:${task.version}:${task.planVersion ?? 1}:${task.paused ? '1' : '0'}:${stepDigest}`;
}

/**
 * Formats deliverable unavailability codes into consistent, user-friendly Chinese guidance.
 */
export function formatUnavailableDeliverableMessage(reason: string | null | undefined): string {
  switch (reason) {
    case 'unverified_provenance':
      return '该成果暂未通过可信来源校验，当前不展示正文内容。';
    case 'artifact_store_unconfigured':
      return '制品存储服务暂未配置，正文文档暂不可在线预览，请查看上方成果摘要或交付附件。';
    case 'artifact_unreadable':
      return '制品内容当前暂时无法读取，请稍后刷新重试或查看上方成果摘要。';
    case 'artifact_missing':
    case 'read_failed':
      return '成果正文暂时无法读取，请稍后刷新查看。';
    case 'no_artifact':
      return '该步骤未生成附加正文，请查看上方成果摘要或交付附件。';
    default:
      return '成果正文暂不可预览，请参考摘要或稍后刷新。';
  }
}

/**
 * Merges a clicked clarification quick-option chip into an existing draft reply:
 * - Replaces an empty draft or a draft that matches another quick option exactly.
 * - Avoids duplicating an option already present as a line in the draft.
 * - Appends on a new line when preserving custom typed user context.
 */
export function mergeClarificationOptionDraft(
  currentDraft: string | undefined,
  option: string,
  allOptions: readonly string[] = [],
): string {
  const trimmedOption = option.trim();
  if (trimmedOption.length === 0) {
    return currentDraft ?? '';
  }
  const trimmedCurrent = (currentDraft ?? '').trim();
  if (trimmedCurrent.length === 0) {
    return trimmedOption;
  }
  const normalizedOptions = allOptions
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (normalizedOptions.includes(trimmedCurrent)) {
    return trimmedOption;
  }
  const existingLines = trimmedCurrent.split(/\r?\n/).map((line) => line.trim());
  if (existingLines.includes(trimmedOption)) {
    return trimmedCurrent;
  }
  return `${trimmedCurrent}\n${trimmedOption}`;
}
