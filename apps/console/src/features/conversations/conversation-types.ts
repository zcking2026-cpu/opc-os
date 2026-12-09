import type {
  CancelExternalActionItemDto,
  CancelTaskInDeskResponseDto,
  CapabilityBlockerDto,
  FounderDeskChatMode,
  FounderDeskReferencedTaskDto,
  FounderThreadMessageDto,
  MediaAttachmentPublicDto,
  MediaStreamTicketDto,
  NormalizedFounderProposalDto,
  PlanRevisionProposalDto,
  ProposalIntensity,
  PublicDispatchSnapshotDto,
  PublicProposalDto,
  SendFounderDeskChatInput,
  SessionIdentityDto,
  TaskControlSuggestionDto,
} from '../../api';
import { ACTIVE_THREAD_STORAGE_PREFIX } from '../../app/providers/AuthProvider';

export type ConversationTurnState = 'CLAIMED' | 'HANDED_OFF' | 'INTERRUPTED' | 'COMPLETED';

export interface EditableProposalStep {
  readonly title: string;
  readonly intensity?: ProposalIntensity;
  readonly dependsOnStepIndexes: readonly number[];
}

export interface EditableProposalDraft {
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteriaText: string;
  readonly orgName: string | null;
  readonly intensity: ProposalIntensity;
  readonly steps: readonly EditableProposalStep[];
}

export interface FocusedReviewTarget {
  readonly taskId: string;
  readonly taskTitle: string;
  readonly stepId: string;
  readonly stepTitle: string;
}

export interface AppliedReplanState {
  readonly planVersion: number;
  readonly invalidatedApprovalsCount: number;
}

export interface PendingUploadItem {
  readonly localId: string;
  readonly file: File;
  readonly filename: string;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly previewUrl: string | null;
  readonly status: 'uploading' | 'ready' | 'error';
  readonly progress: number;
  readonly attachment: MediaAttachmentPublicDto | null;
  readonly errorMessage: string | null;
}

/**
 * Complete frozen outgoing payload for POST /api/founder-desk/chat.
 * Preserves every server-recognized field (including optional answerClarificationId)
 * so retries replay the exact identical request with the same requestId (INV-5 / INV-6).
 */
export interface FrozenFounderDeskChatBody extends SendFounderDeskChatInput {
  readonly answerClarificationId?: string;
}

export interface PendingChatSend {
  readonly sessionGen: number;
  readonly threadId: string;
  readonly requestId: string;
  readonly optimisticTurnId: string;
  readonly body: Readonly<FrozenFounderDeskChatBody>;
  readonly draftText: string;
  readonly attachmentIds: readonly string[];
  readonly createdAtIso: string;
  readonly errorMessage: string;
  readonly serverProcessing: boolean;
}

export type ThreadLoadFailureTarget =
  | { readonly kind: 'thread'; readonly threadId: string }
  | { readonly kind: 'task'; readonly taskId: string; readonly knownThreadId?: string | null }
  | { readonly kind: 'inbox' };

export interface ThreadLoadFailure {
  readonly target: ThreadLoadFailureTarget;
  readonly message: string;
}

export interface DraftProposalError {
  readonly message: string;
  readonly retryable: boolean;
}

export interface TaskNotice {
  readonly tone: 'info' | 'warn';
  readonly text: string;
}

export interface ChatTurnItem {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAtIso: string;
  readonly requestId?: string;
  readonly turnState?: ConversationTurnState;
  readonly mode?: FounderDeskChatMode;
  readonly followUpQuestions?: readonly string[];
  readonly proposalId?: string;
  readonly draft?: EditableProposalDraft;
  readonly dispatch?: PublicDispatchSnapshotDto;
  readonly seeded?: boolean;
  readonly referencedTasks?: readonly FounderDeskReferencedTaskDto[];
  readonly degraded?: boolean;
  readonly focusTaskId?: string;
  readonly focusStepId?: string;
  readonly focusStepTitle?: string;
  readonly planRevision?: PlanRevisionProposalDto | null;
  readonly canDispatch?: boolean;
  readonly capabilityBlockers?: readonly CapabilityBlockerDto[];
  readonly taskControlSuggestion?: TaskControlSuggestionDto | null;
  readonly clarificationId?: string | null;
  readonly clarificationAnsweredId?: string | null;
  readonly attachments: readonly MediaAttachmentPublicDto[];
  readonly optimisticPending?: boolean;
}

export interface WireMessageMeta {
  readonly requestId?: string;
  readonly turnState?: ConversationTurnState;
  readonly clarificationId?: string;
}

export const QUICK_STARTERS: readonly string[] = [
  '我想交办一个新需求',
  '帮我看看目前所有任务的进度',
  '有哪些成果正在等我验收？',
];

export const COMPLETED_TASK_QUICK_STARTERS: readonly string[] = [
  '请帮我总结这项任务的最终核心结论',
  '基于这份成果，帮我规划下一阶段的跟进任务',
];

export const INTENSITY_LABELS: Readonly<Record<ProposalIntensity, string>> = {
  light: '轻量快速',
  standard: '标准均衡',
  deep: '深度分析',
};

export const COMPOSER_ACCEPT_ATTR =
  'image/*,video/*,audio/*,.pdf,.doc,.docx,.txt,.md,.csv,.json,.zip';

export const THREAD_PAGE_SIZE = 50;

const VALID_TURN_STATES: ReadonlySet<string> = new Set([
  'CLAIMED',
  'HANDED_OFF',
  'INTERRUPTED',
  'COMPLETED',
]);

export function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { readonly name?: unknown }).name === 'AbortError'
  );
}

export function getActiveThreadStorageKey(session: SessionIdentityDto): string {
  return `${ACTIVE_THREAD_STORAGE_PREFIX}${session.companyId}::${session.principalId}`;
}

export function isSafeMediaUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.length === 0 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith('//')) {
    return false;
  }
  if (trimmed.startsWith('/api/media/')) {
    return true;
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    try {
      const parsed = new URL(trimmed, window.location.origin);
      return parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/media/');
    } catch {
      return false;
    }
  }
  return false;
}

export function isTicketFresh(ticket: MediaStreamTicketDto | null): ticket is MediaStreamTicketDto {
  if (ticket === null) {
    return false;
  }
  const expMs = Date.parse(ticket.expiresAtIso);
  if (Number.isNaN(expMs)) {
    return true;
  }
  return Date.now() < expMs - 10_000;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function getMediaKindLabel(kind: MediaAttachmentPublicDto['mediaKind']): string {
  switch (kind) {
    case 'image':
      return '图片';
    case 'video':
      return '视频';
    case 'audio':
      return '音频';
    case 'document':
      return '文档';
    default:
      return '文件';
  }
}

export function isPdfAttachment(attachment: MediaAttachmentPublicDto): boolean {
  return (
    attachment.mimeType.toLowerCase() === 'application/pdf' ||
    attachment.filename.toLowerCase().endsWith('.pdf')
  );
}

export function formatChineseTime(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso.trim().length === 0) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function readWireMessageMeta(msg: FounderThreadMessageDto): WireMessageMeta {
  const raw = msg as unknown as Readonly<Record<string, unknown>>;
  const rawRequestId = raw['requestId'];
  const rawTurnState = raw['turnState'];
  const rawClarificationId = raw['clarificationId'];

  const requestId =
    typeof rawRequestId === 'string' && rawRequestId.trim().length > 0
      ? rawRequestId.trim()
      : undefined;
  const turnState =
    typeof rawTurnState === 'string' && VALID_TURN_STATES.has(rawTurnState)
      ? (rawTurnState as ConversationTurnState)
      : undefined;
  const clarificationId =
    typeof rawClarificationId === 'string' && rawClarificationId.trim().length > 0
      ? rawClarificationId.trim()
      : undefined;

  return {
    ...(requestId !== undefined ? { requestId } : {}),
    ...(turnState !== undefined ? { turnState } : {}),
    ...(clarificationId !== undefined ? { clarificationId } : {}),
  };
}

export function toPublicProposal(
  proposal: PublicProposalDto | NormalizedFounderProposalDto,
): PublicProposalDto {
  return {
    title: proposal.title,
    goal: proposal.goal,
    acceptanceCriteria: [...proposal.acceptanceCriteria],
    orgName: proposal.orgName,
    intensity: proposal.intensity,
    steps: proposal.steps.map((step) => ({
      title: step.title,
      intensity: step.intensity,
      dependsOnStepIndexes: [...step.dependsOnStepIndexes],
    })),
    ...(proposal.canDispatch !== undefined ? { canDispatch: proposal.canDispatch } : {}),
    ...(proposal.capabilityBlockers !== undefined && proposal.capabilityBlockers.length > 0
      ? { capabilityBlockers: [...proposal.capabilityBlockers] }
      : {}),
  };
}

export function buildDraftFromProposal(proposal: PublicProposalDto): EditableProposalDraft {
  return {
    title: proposal.title,
    goal: proposal.goal,
    acceptanceCriteriaText: proposal.acceptanceCriteria.join('\n'),
    orgName: proposal.orgName,
    intensity: proposal.intensity,
    steps: proposal.steps.map((step) => ({
      title: step.title,
      intensity: step.intensity,
      dependsOnStepIndexes: [...step.dependsOnStepIndexes],
    })),
  };
}

export function buildProposalDraftFromTurn(turn: ChatTurnItem): EditableProposalDraft | null {
  if (turn.draft !== undefined) {
    return {
      ...turn.draft,
      steps: turn.draft.steps.map((step) => ({
        ...step,
        dependsOnStepIndexes: [...step.dependsOnStepIndexes],
      })),
    };
  }
  if (turn.dispatch !== undefined) {
    return buildDraftFromProposal(turn.dispatch.publicProposal);
  }
  return null;
}

export type NormalizeProposalDraftResult =
  | { readonly ok: true; readonly proposal: PublicProposalDto }
  | { readonly ok: false; readonly message: string };

export function normalizeProposalDraft(
  draft: EditableProposalDraft,
): NormalizeProposalDraftResult {
  const trimmedTitle = draft.title.trim();
  const trimmedGoal = draft.goal.trim();
  const criteria = draft.acceptanceCriteriaText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const cleanedSteps = draft.steps.map((step, index) => ({
    title: step.title.trim(),
    intensity: step.intensity ?? draft.intensity,
    dependsOnStepIndexes: step.dependsOnStepIndexes.filter(
      (dep) => Number.isInteger(dep) && dep >= 0 && dep < index,
    ),
  }));

  if (trimmedTitle.length === 0 || trimmedGoal.length === 0) {
    return { ok: false, message: '请先填写任务名称和核心目标。' };
  }
  if (criteria.length === 0) {
    return { ok: false, message: '请至少填写一条验收标准（每行一条）。' };
  }
  if (cleanedSteps.length === 0 || cleanedSteps.some((step) => step.title.length === 0)) {
    return { ok: false, message: '请确保每个执行步骤都有清晰的名称。' };
  }

  return {
    ok: true,
    proposal: {
      title: trimmedTitle,
      goal: trimmedGoal,
      acceptanceCriteria: criteria,
      orgName: draft.orgName,
      intensity: draft.intensity,
      steps: cleanedSteps,
    },
  };
}

export function getCapabilityBlockerAlternatives(blocker: CapabilityBlockerDto): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (val: string | undefined): void => {
    if (val === undefined) {
      return;
    }
    const trimmed = val.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  };
  if (Array.isArray(blocker.alternatives)) {
    for (const alt of blocker.alternatives) {
      if (typeof alt === 'string') {
        push(alt);
      }
    }
  }
  push(blocker.alternative);
  return result;
}

export function mergeCapabilityBlockers(
  ...lists: readonly (readonly CapabilityBlockerDto[] | undefined)[]
): readonly CapabilityBlockerDto[] {
  const merged: CapabilityBlockerDto[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const item of list) {
      const key = `${item.capability}::${item.reason}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
  }
  return merged;
}

export function isProposalTurnBlocked(
  turn: Pick<ChatTurnItem, 'canDispatch' | 'capabilityBlockers'>,
): boolean {
  return (
    turn.canDispatch === false ||
    (turn.capabilityBlockers !== undefined && turn.capabilityBlockers.length > 0)
  );
}

export function hasValidRevisionBaseVersions(
  rev: PlanRevisionProposalDto,
): rev is PlanRevisionProposalDto & {
  readonly baseTaskVersion: number;
  readonly basePlanVersion: number;
} {
  return (
    typeof rev.baseTaskVersion === 'number' &&
    Number.isInteger(rev.baseTaskVersion) &&
    rev.baseTaskVersion > 0 &&
    typeof rev.basePlanVersion === 'number' &&
    Number.isInteger(rev.basePlanVersion) &&
    rev.basePlanVersion > 0
  );
}

export function resolveRevisionTargetTaskId(
  rev: PlanRevisionProposalDto,
  turnFocusTaskId: string | undefined,
  activeThreadTaskId: string | null,
  selectedTaskId: string | null,
): string | null {
  if (rev.targetTaskId !== undefined && rev.targetTaskId.trim().length > 0) {
    return rev.targetTaskId.trim();
  }
  if (turnFocusTaskId !== undefined && turnFocusTaskId.trim().length > 0) {
    return turnFocusTaskId.trim();
  }
  if (activeThreadTaskId !== null && activeThreadTaskId.trim().length > 0) {
    return activeThreadTaskId.trim();
  }
  if (selectedTaskId !== null && selectedTaskId.trim().length > 0) {
    return selectedTaskId.trim();
  }
  return null;
}

export function mapThreadMessageToTurn(msg: FounderThreadMessageDto): ChatTurnItem {
  const wireMeta = readWireMessageMeta(msg);
  const draft = msg.proposal !== undefined ? buildDraftFromProposal(msg.proposal) : undefined;
  const mergedBlockers = mergeCapabilityBlockers(
    msg.capabilityBlockers,
    msg.proposal?.capabilityBlockers,
  );
  const resolvedCanDispatch =
    msg.proposal?.canDispatch === false || msg.canDispatch === false
      ? false
      : (msg.proposal?.canDispatch ?? msg.canDispatch);

  return {
    id: msg.messageId,
    role: msg.role,
    content: msg.content,
    createdAtIso: msg.createdAtIso,
    ...(wireMeta.requestId !== undefined ? { requestId: wireMeta.requestId } : {}),
    ...(wireMeta.turnState !== undefined ? { turnState: wireMeta.turnState } : {}),
    ...(msg.mode !== undefined ? { mode: msg.mode } : {}),
    ...(msg.followUpQuestions !== undefined && msg.followUpQuestions.length > 0
      ? { followUpQuestions: [...msg.followUpQuestions] }
      : {}),
    ...(msg.proposalId !== undefined ? { proposalId: msg.proposalId } : {}),
    ...(draft !== undefined ? { draft } : {}),
    ...(msg.dispatch !== undefined ? { dispatch: msg.dispatch } : {}),
    ...(msg.seeded === true ? { seeded: true } : {}),
    ...(msg.referencedTasks !== undefined && msg.referencedTasks.length > 0
      ? { referencedTasks: [...msg.referencedTasks] }
      : {}),
    ...(msg.degraded === true ? { degraded: true } : {}),
    ...(msg.focusTaskId !== undefined ? { focusTaskId: msg.focusTaskId } : {}),
    ...(msg.focusStepId !== undefined ? { focusStepId: msg.focusStepId } : {}),
    ...(msg.focusStepTitle !== undefined ? { focusStepTitle: msg.focusStepTitle } : {}),
    ...(msg.planRevision !== undefined && msg.planRevision !== null
      ? { planRevision: msg.planRevision }
      : {}),
    ...(resolvedCanDispatch !== undefined ? { canDispatch: resolvedCanDispatch } : {}),
    ...(mergedBlockers.length > 0 ? { capabilityBlockers: mergedBlockers } : {}),
    ...(msg.taskControlSuggestion !== undefined && msg.taskControlSuggestion !== null
      ? { taskControlSuggestion: msg.taskControlSuggestion }
      : {}),
    ...(wireMeta.clarificationId !== undefined ? { clarificationId: wireMeta.clarificationId } : {}),
    ...(msg.clarificationAnsweredId !== undefined && msg.clarificationAnsweredId !== null
      ? { clarificationAnsweredId: msg.clarificationAnsweredId }
      : {}),
    attachments: [...msg.attachments],
  };
}

export function mergeAttachmentsUnique(
  base: readonly MediaAttachmentPublicDto[],
  extra: readonly MediaAttachmentPublicDto[],
): readonly MediaAttachmentPublicDto[] {
  const seen = new Set<string>();
  const merged: MediaAttachmentPublicDto[] = [];
  for (const item of base) {
    if (!seen.has(item.attachmentId)) {
      seen.add(item.attachmentId);
      merged.push(item);
    }
  }
  for (const item of extra) {
    if (!seen.has(item.attachmentId)) {
      seen.add(item.attachmentId);
      merged.push(item);
    }
  }
  return merged;
}

export function formatCancelExternalActionItem(item: CancelExternalActionItemDto): string {
  if (typeof item === 'string') {
    return item;
  }
  if (item.summary !== undefined && item.summary.trim().length > 0) {
    return item.summary.trim();
  }
  const parts = [item.capabilityRef, item.targetRef, item.status].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  if (parts.length > 0) {
    return parts.join(' · ');
  }
  return item.actionIntentId ?? '外部操作';
}

export function mergeCancelExternalActions(
  receipt: CancelTaskInDeskResponseDto,
): readonly string[] {
  const raw = [
    ...(receipt.confirmedExternalActions ?? []),
    ...(receipt.committedExternalActions ?? []),
  ];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const item of raw) {
    const label = formatCancelExternalActionItem(item);
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}

export function formatTaskControlActionLabel(action: TaskControlSuggestionDto['action']): string {
  switch (action) {
    case 'pause':
      return '暂停任务';
    case 'resume':
      return '继续执行';
    case 'cancel':
      return '取消任务';
  }
}

export function formatUnavailableDeliverableMessage(reason: string): string {
  switch (reason) {
    case 'unverified_provenance':
      return '该成果暂未通过可信来源校验，当前不展示正文内容。';
    case 'artifact_missing':
    case 'read_failed':
      return '成果正文暂时无法读取，请稍后刷新查看。';
    case 'no_artifact':
      return '该步骤未生成附加正文，请查看上方成果摘要。';
    default:
      return '成果正文暂不可预览，请参考摘要或稍后刷新。';
  }
}
