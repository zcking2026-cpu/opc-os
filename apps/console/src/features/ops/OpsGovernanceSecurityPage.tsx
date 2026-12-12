import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  approvePendingActionByReviewRef,
  ATTENTION_PRIORITIES_LIST,
  enqueueAttentionItemApi,
  fetchAttentionInbox,
  formatMicroUsdString,
  markAttentionItemStateApi,
  newIdempotencyKey,
  OpcApiError,
  rearmCompanyApi,
  stopCompanyApi,
  updateAttentionSilencePolicyApi,
  type AttentionInboxDto,
  type AttentionPriorityDto,
  type PendingApprovalDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import {
  ApprovalCard,
  Badge,
  Button,
  Dialog,
  EmptyState,
  ErrorState,
  LoadingState,
  StatusIndicator,
  Tabs,
  type TabItem,
} from '../../design-system/components';
import {
  evaluateApprovalEligibility,
  getApprovalBusinessTitle,
} from '../../design-system/status/approval-policy';
import {
  parseOptionalNonNegSafeIntInput,
  parseOptionalUuidInput,
  parseSha256HexInput,
  parseSilencePrioritiesInput,
  parseStrictIsoWithTzInput,
  type SilenceablePriorityDto,
} from '../../form-utils';
import './ops-pages.css';

export interface OpsGovernanceSecurityPageProps {
  readonly refreshTrigger?: number | undefined;
}

type GovernanceSubTab = 'approvals' | 'budgets' | 'attention';

interface BannerFeedback {
  readonly tone: 'success' | 'warning' | 'danger' | 'info';
  readonly text: string;
}

interface CapturedRearmEpochs {
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function isConflictOrStoppedError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 409 || err.code === 'CONFLICT_CAS' || err.code === 'COMPANY_STOPPED')
  );
}

function isConflictCasError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    err.code !== 'COMPANY_STOPPED' &&
    (err.status === 409 || err.code === 'CONFLICT_CAS')
  );
}

function isForbiddenApiError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 403 ||
      err.code === 'FORBIDDEN' ||
      err.code === 'SEPARATION_OF_DUTIES_VIOLATION' ||
      err.code === 'NOT_FOUND_OR_FORBIDDEN')
  );
}

function formatOpsError(err: unknown): string {
  if (err instanceof OpcApiError) {
    return `[${err.code} / HTTP ${err.status}] ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function resolveGovernanceSubTab(raw: string | undefined): GovernanceSubTab {
  if (raw === 'budgets' || raw === 'attention' || raw === 'approvals') {
    return raw;
  }
  return 'approvals';
}

export function OpsGovernanceSecurityPage({ refreshTrigger }: OpsGovernanceSecurityPageProps) {
  const { token, session, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const {
    overview,
    approvals,
    guardState,
    guardStale,
    stopEpoch,
    recoveryEpoch,
    coreError,
    coreForbidden,
    refreshing,
    refreshCore,
    markGuardStale,
    applyGuardUpdate,
  } = useWorkspaceData();
  const { route, navigate } = useRouter();

  const activeSubTab: GovernanceSubTab =
    route.space === 'ops' && route.category === 'governance'
      ? resolveGovernanceSubTab(route.subTab)
      : 'approvals';

  const tokenRef = useRef<string>(token);
  tokenRef.current = token;

  // Guard lifecycle (INV-4)
  const isGuardActive = guardState === 'active' && !guardStale;
  const isGuardBlocked = !isGuardActive;
  const guardBlockedReason = useMemo<string | null>(() => {
    if (guardState === 'stopped') {
      return '公司已处于紧急暂停状态（STOPPED），已禁止所有外部操作批准与常规治理修改；请先完成对账并在上方执行 Rearm Company 恢复运行。';
    }
    if (guardState === 'loading') {
      return '正在同步公司守卫状态与纪元，完成前暂停审批与变更操作。';
    }
    if (guardState === 'error') {
      return '守卫状态同步失败，请先点击刷新确认最新纪元后再执行操作。';
    }
    if (guardStale) {
      return '守卫状态已过期，正在重新核验最新纪元，请稍候完成后再操作。';
    }
    return null;
  }, [guardState, guardStale]);

  const canStopCompany = guardState === 'active' && !guardStale;
  const canRearmCompany =
    guardState === 'stopped' && !guardStale && stopEpoch !== null && recoveryEpoch !== null;

  // Action feedback & modals
  const [busyAction, setBusyAction] = useState<boolean>(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<BannerFeedback | null>(null);

  const [stopDialogOpen, setStopDialogOpen] = useState<boolean>(false);
  const [stopReason, setStopReason] = useState<string>('Founder emergency stop from Console v1.3');
  const [rearmDialogOpen, setRearmDialogOpen] = useState<boolean>(false);
  const [capturedRearmEpochs, setCapturedRearmEpochs] = useState<CapturedRearmEpochs | null>(null);
  const [rearmApprovalRef, setRearmApprovalRef] = useState<string>('');
  const [rearmInventoryRef, setRearmInventoryRef] = useState<string>('');

  // ── Sub-tab 3: Attention Inbox & Silence Policy ──
  const [inbox, setInbox] = useState<AttentionInboxDto | null>(null);
  const [inboxLoading, setInboxLoading] = useState<boolean>(false);
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [inboxForbidden, setInboxForbidden] = useState<boolean>(false);
  const attentionAbortRef = useRef<AbortController | null>(null);

  const [silenceP1, setSilenceP1] = useState<boolean>(false);
  const [silenceP2, setSilenceP2] = useState<boolean>(false);
  const [silenceP3, setSilenceP3] = useState<boolean>(false);
  const [digestWindowInput, setDigestWindowInput] = useState<string>('900');
  const [silenceBaseVersion, setSilenceBaseVersion] = useState<number | null>(null);
  const [silenceDirty, setSilenceDirty] = useState<boolean>(false);
  const [silenceConflict, setSilenceConflict] = useState<boolean>(false);
  const silenceDirtyRef = useRef<boolean>(silenceDirty);
  silenceDirtyRef.current = silenceDirty;
  const silenceConflictRef = useRef<boolean>(silenceConflict);
  silenceConflictRef.current = silenceConflict;

  const [attnRecipient, setAttnRecipient] = useState<string>('');
  const [attnCategory, setAttnCategory] = useState<string>('approvals');
  const [attnPriority, setAttnPriority] = useState<AttentionPriorityDto>('P1');
  const [attnDedupKey, setAttnDedupKey] = useState<string>('');
  const [attnTitle, setAttnTitle] = useState<string>('');
  const [attnDecisionRef, setAttnDecisionRef] = useState<string>('');
  const [attnParamsHash, setAttnParamsHash] = useState<string>('');
  const [attnDeadlineIso, setAttnDeadlineIso] = useState<string>('');

  const mutationAbortRef = useRef<AbortController | null>(null);

  // Reset all scoped state on session switch / disconnect
  useEffect(() => {
    attentionAbortRef.current?.abort();
    attentionAbortRef.current = null;
    mutationAbortRef.current?.abort();
    mutationAbortRef.current = null;

    silenceDirtyRef.current = false;
    silenceConflictRef.current = false;

    setBusyAction(false);
    setApprovingId(null);
    setFeedback(null);
    setStopDialogOpen(false);
    setRearmDialogOpen(false);
    setCapturedRearmEpochs(null);
    setRearmApprovalRef('');
    setRearmInventoryRef('');

    setInbox(null);
    setInboxError(null);
    setInboxForbidden(false);
    setSilenceP1(false);
    setSilenceP2(false);
    setSilenceP3(false);
    setDigestWindowInput('900');
    setSilenceBaseVersion(null);
    setSilenceDirty(false);
    setSilenceConflict(false);
    setAttnRecipient('');
  }, [sessionGen]);

  useEffect(() => {
    return () => {
      attentionAbortRef.current?.abort();
      mutationAbortRef.current?.abort();
    };
  }, []);

  // Task title lookup for ApprovalCard context
  const taskTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const task of overview?.tasks ?? []) {
      map.set(task.taskId, task.title);
    }
    return map;
  }, [overview?.tasks]);

  // ── Scoped Mount Fetch: Attention Inbox & Silence Policy (loaded on category mount) ──
  const fetchAttentionScoped = useCallback(
    async (opts?: { readonly reloadSilencePolicy?: boolean }): Promise<boolean> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0 || session === null) {
        return false;
      }

      attentionAbortRef.current?.abort();
      const controller = new AbortController();
      attentionAbortRef.current = controller;

      setInboxLoading(true);
      setInboxError(null);
      setInboxForbidden(false);

      try {
        const nextInbox = await fetchAttentionInbox(reqToken, false, controller.signal);
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return false;
        }
        setInbox(nextInbox);
        if (
          opts?.reloadSilencePolicy === true ||
          (!silenceDirtyRef.current && !silenceConflictRef.current)
        ) {
          const silenced = new Set<string>(nextInbox.preference.silencedPriorities);
          setSilenceP1(silenced.has('P1'));
          setSilenceP2(silenced.has('P2'));
          setSilenceP3(silenced.has('P3'));
          setDigestWindowInput(String(nextInbox.preference.digestBatchWindowSeconds));
          setSilenceBaseVersion(nextInbox.preference.version);
          silenceDirtyRef.current = false;
          silenceConflictRef.current = false;
          setSilenceDirty(false);
          setSilenceConflict(false);
        }
        return true;
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
          return false;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return false;
        }
        if (isForbiddenApiError(err)) {
          setInbox(null);
          setSilenceBaseVersion(null);
          setInboxForbidden(true);
          setInboxError('当前凭据无权读取注意力收件箱与静默策略（HTTP 403），会话状态未受影响。');
          return false;
        }
        setInboxError(formatOpsError(err));
        return false;
      } finally {
        if (attentionAbortRef.current === controller) {
          attentionAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setInboxLoading(false);
        }
      }
    },
    [getLiveSessionGen, handleUnauthorized, session],
  );

  useEffect(() => {
    if (token.length === 0 || session === null) {
      return;
    }
    void fetchAttentionScoped();
    return () => {
      attentionAbortRef.current?.abort();
      attentionAbortRef.current = null;
    };
  }, [fetchAttentionScoped, refreshTrigger, session, sessionGen, token]);

  // Invalidate open Rearm confirmation immediately if live guard state or epochs change
  useEffect(() => {
    if (!rearmDialogOpen) {
      return;
    }
    if (
      guardState !== 'stopped' ||
      capturedRearmEpochs === null ||
      stopEpoch === null ||
      recoveryEpoch === null ||
      stopEpoch !== capturedRearmEpochs.stopEpoch ||
      recoveryEpoch !== capturedRearmEpochs.recoveryEpoch
    ) {
      setRearmDialogOpen(false);
      setCapturedRearmEpochs(null);
      setRearmApprovalRef('');
      setRearmInventoryRef('');
      setFeedback({
        tone: 'warning',
        text: '公司安全纪元已变更（或已恢复运行），原恢复确认已失效，请重新核对后再次打开恢复确认。',
      });
    }
  }, [rearmDialogOpen, guardState, stopEpoch, recoveryEpoch, capturedRearmEpochs]);

  // ── Kill-Switch Mutations (Stop & Rearm with applyGuardUpdate + refreshCore) ──
  const closeRearmDialog = useCallback(() => {
    setRearmDialogOpen(false);
    setCapturedRearmEpochs(null);
    setRearmApprovalRef('');
    setRearmInventoryRef('');
  }, []);

  const openRearmDialog = useCallback(() => {
    if (
      guardState !== 'stopped' ||
      guardStale ||
      stopEpoch === null ||
      recoveryEpoch === null
    ) {
      setFeedback({
        tone: 'warning',
        text: '公司必须处于 STOPPED 状态且已同步最新 stopEpoch / recoveryEpoch 后才能打开恢复确认。',
      });
      return;
    }
    setCapturedRearmEpochs({ stopEpoch, recoveryEpoch });
    setFeedback(null);
    setRearmDialogOpen(true);
  }, [guardStale, guardState, recoveryEpoch, stopEpoch]);

  const handleStopConfirm = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!canStopCompany || busyAction || tokenRef.current.length === 0) {
      return;
    }
    const trimmedReason = stopReason.trim();
    if (trimmedReason.length === 0) {
      setFeedback({ tone: 'warning', text: '请填写紧急暂停原因（Stop Reason）。' });
      return;
    }

    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();

    setBusyAction(true);
    setFeedback(null);
    try {
      const res = await stopCompanyApi(reqToken, trimmedReason);
      if (getLiveSessionGen() !== reqGen) {
        return;
      }
      setStopDialogOpen(false);
      const applied = applyGuardUpdate(
        {
          stopped: res.stopped,
          stopEpoch: res.stopEpoch,
          recoveryEpoch: res.recoveryEpoch,
        },
        reqGen,
      );
      if (applied) {
        setFeedback({
          tone: 'warning',
          text: `StopCompany 已执行（stopEpoch=${res.stopEpoch}, recoveryEpoch=${res.recoveryEpoch}）：已原子置位 stopped=${String(res.stopped)}，正在同步服务端最新守卫状态。`,
        });
        await refreshCore(reqGen);
      } else {
        setFeedback({
          tone: 'info',
          text: '检测到更新的守卫纪元，正在同步最新公司状态…',
        });
      }
    } catch (err: unknown) {
      if (getLiveSessionGen() !== reqGen) {
        return;
      }
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized(undefined, reqGen);
        return;
      }
      if (isConflictOrStoppedError(err)) {
        markGuardStale(reqGen);
        setStopDialogOpen(false);
      }
      setFeedback({ tone: 'danger', text: `StopCompany 失败：${formatOpsError(err)}` });
    } finally {
      if (getLiveSessionGen() === reqGen) {
        setBusyAction(false);
      }
    }
  };

  const handleRearmConfirm = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busyAction || tokenRef.current.length === 0) {
      return;
    }
    if (
      capturedRearmEpochs === null ||
      guardState !== 'stopped' ||
      stopEpoch === null ||
      recoveryEpoch === null ||
      stopEpoch !== capturedRearmEpochs.stopEpoch ||
      recoveryEpoch !== capturedRearmEpochs.recoveryEpoch
    ) {
      closeRearmDialog();
      setFeedback({
        tone: 'warning',
        text: '公司安全纪元已变更（或已恢复运行），原恢复确认已失效，请重新核对后再次打开恢复确认。',
      });
      return;
    }
    if (guardStale) {
      setFeedback({
        tone: 'warning',
        text: '守卫状态正在重新校验，请待同步完成后再执行恢复确认。',
      });
      return;
    }
    const trimmedApproval = rearmApprovalRef.trim();
    if (trimmedApproval.length === 0) {
      setFeedback({
        tone: 'warning',
        text: 'Approval reference is required to rearm the company.',
      });
      return;
    }

    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    const expectedStopEpoch = capturedRearmEpochs.stopEpoch;
    const expectedRecoveryEpoch = capturedRearmEpochs.recoveryEpoch;
    const trimmedInventory = rearmInventoryRef.trim();

    setBusyAction(true);
    setFeedback(null);
    try {
      const res = await rearmCompanyApi(reqToken, expectedStopEpoch, trimmedApproval, {
        expectedRecoveryEpoch,
        ...(trimmedInventory.length > 0 ? { reconciliationInventoryRef: trimmedInventory } : {}),
      });
      if (getLiveSessionGen() !== reqGen) {
        return;
      }
      closeRearmDialog();
      const applied = applyGuardUpdate(
        {
          stopped: res.stopped,
          stopEpoch: res.stopEpoch,
          recoveryEpoch: res.recoveryEpoch,
        },
        reqGen,
      );
      if (applied) {
        setFeedback({
          tone: 'success',
          text: `RearmCompany 已通过 CAS 核验（expected stopEpoch=${expectedStopEpoch}, recoveryEpoch=${expectedRecoveryEpoch} → 新纪元 stopEpoch=${res.stopEpoch}, recoveryEpoch=${res.recoveryEpoch}），公司已恢复运行。`,
        });
        await refreshCore(reqGen);
      } else {
        setFeedback({
          tone: 'info',
          text: '检测到更新的守卫纪元，正在同步最新公司状态…',
        });
      }
    } catch (err: unknown) {
      if (getLiveSessionGen() !== reqGen) {
        return;
      }
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized(undefined, reqGen);
        return;
      }
      if (isConflictOrStoppedError(err)) {
        markGuardStale(reqGen);
        closeRearmDialog();
        setFeedback({
          tone: 'warning',
          text: `恢复确认已失效（${formatOpsError(err)}）：守卫纪元已变更或状态冲突，正在重新同步最新纪元，请重新核对后再次打开恢复确认。`,
        });
        return;
      }
      setFeedback({ tone: 'danger', text: `RearmCompany 失败：${formatOpsError(err)}` });
    } finally {
      if (getLiveSessionGen() === reqGen) {
        setBusyAction(false);
      }
    }
  };

  // ── Pending Action Approval Mutation (INV-2: reviewRef-bound via ApprovalCard) ──
  const handleApproveAction = useCallback(
    async (approval: PendingApprovalDto, reviewRef: string): Promise<void> => {
      if (approvingId !== null || busyAction || isGuardBlocked || tokenRef.current.length === 0) {
        return;
      }
      const evaluation = evaluateApprovalEligibility(approval, session);
      const trimmedRef = reviewRef.trim();
      if (
        !evaluation.canApproveInConsole ||
        evaluation.state !== 'reviewable' ||
        trimmedRef.length === 0
      ) {
        setFeedback({
          tone: 'warning',
          text: evaluation.reasonText ?? '当前审批条目不满足控制台批准条件，请刷新后核对。',
        });
        return;
      }

      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      mutationAbortRef.current?.abort();
      const controller = new AbortController();
      mutationAbortRef.current = controller;

      setApprovingId(approval.approvalId);
      setFeedback(null);

      try {
        await approvePendingActionByReviewRef(reqToken, approval.approvalId, trimmedRef, {
          reason: 'Approved via Founder Console v1.3',
          idempotencyKey: newIdempotencyKey(),
          signal: controller.signal,
        });
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return;
        }
        setFeedback({
          tone: 'success',
          text: `已授权执行「${getApprovalBusinessTitle(approval)}」（approvalId=${approval.approvalId.slice(0, 8)}）。`,
        });
        await refreshCore(reqGen);
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isConflictOrStoppedError(err)) {
          markGuardStale(reqGen);
        }
        setFeedback({ tone: 'danger', text: `审批提交失败：${formatOpsError(err)}` });
      } finally {
        if (mutationAbortRef.current === controller) {
          mutationAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setApprovingId((curr) => (curr === approval.approvalId ? null : curr));
        }
      }
    },
    [
      approvingId,
      busyAction,
      getLiveSessionGen,
      handleUnauthorized,
      isGuardBlocked,
      markGuardStale,
      refreshCore,
      session,
    ],
  );

  // ── Attention Inbox Mutations ──
  const runAttentionMutation = useCallback(
    async (
      fn: (reqToken: string, reqGen: number) => Promise<string>,
      opts?: {
        readonly reloadSilencePolicy?: boolean;
        readonly onConflictCas?: (reqGen: number) => void;
      },
    ): Promise<boolean> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0 || busyAction || isGuardBlocked) {
        return false;
      }
      setBusyAction(true);
      setFeedback(null);
      try {
        const message = await fn(reqToken, reqGen);
        if (getLiveSessionGen() !== reqGen) {
          return false;
        }
        setFeedback({ tone: 'success', text: message });
        await fetchAttentionScoped(
          opts?.reloadSilencePolicy === true ? { reloadSilencePolicy: true } : undefined,
        );
        return true;
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen) {
          return false;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return false;
        }
        if (isConflictOrStoppedError(err)) {
          markGuardStale(reqGen);
          if (isConflictCasError(err)) {
            opts?.onConflictCas?.(reqGen);
          }
        }
        setFeedback({ tone: 'danger', text: formatOpsError(err) });
        return false;
      } finally {
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [
      busyAction,
      fetchAttentionScoped,
      getLiveSessionGen,
      handleUnauthorized,
      isGuardBlocked,
      markGuardStale,
    ],
  );

  const handleReloadSilencePolicy = useCallback((): void => {
    setFeedback(null);
    void fetchAttentionScoped({ reloadSilencePolicy: true });
  }, [fetchAttentionScoped]);

  const isSilenceSaveDisabled =
    !isGuardActive || inbox === null || silenceBaseVersion === null || silenceConflict || busyAction;

  const handleSaveSilencePolicy = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (isSilenceSaveDisabled || silenceBaseVersion === null) {
      return;
    }
    const chosen: SilenceablePriorityDto[] = [];
    if (silenceP1) chosen.push('P1');
    if (silenceP2) chosen.push('P2');
    if (silenceP3) chosen.push('P3');

    const validated = parseSilencePrioritiesInput(chosen);
    if (!validated.ok) {
      setFeedback({ tone: 'warning', text: validated.message });
      return;
    }
    const parsedDigest = parseOptionalNonNegSafeIntInput(
      digestWindowInput,
      'digestBatchWindowSeconds',
    );
    if (!parsedDigest.ok) {
      setFeedback({ tone: 'warning', text: parsedDigest.message });
      return;
    }
    const expectedVersion = silenceBaseVersion;
    const ok = await runAttentionMutation(
      async (reqToken, reqGen) => {
        await updateAttentionSilencePolicyApi(reqToken, {
          silencedPriorities: validated.value,
          digestBatchWindowSeconds: parsedDigest.value,
          expectedVersion,
        });
        if (getLiveSessionGen() === reqGen) {
          silenceDirtyRef.current = false;
          silenceConflictRef.current = false;
          setSilenceBaseVersion(null);
          setSilenceDirty(false);
          setSilenceConflict(false);
        }
        return `Attention silence policy updated from CAS v${expectedVersion} (P0 remains strictly immune).`;
      },
      {
        reloadSilencePolicy: true,
        onConflictCas: (reqGen) => {
          if (getLiveSessionGen() === reqGen) {
            silenceConflictRef.current = true;
            setSilenceConflict(true);
          }
        },
      },
    );
    if (ok) {
      silenceDirtyRef.current = false;
      setSilenceDirty(false);
    }
  };

  const defaultRecipientPrincipalId = inbox?.recipientPrincipalId ?? session?.principalId ?? '';

  const handleEnqueueSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (isGuardBlocked) {
      return;
    }
    const targetRecipient = attnRecipient.trim() || defaultRecipientPrincipalId;
    const parsedRecip = parseOptionalUuidInput(targetRecipient, 'recipientPrincipalId');
    if (!parsedRecip.ok || parsedRecip.value === undefined) {
      setFeedback({
        tone: 'warning',
        text: parsedRecip.ok ? 'recipientPrincipalId is required.' : parsedRecip.message,
      });
      return;
    }
    if (
      attnCategory.trim().length === 0 ||
      attnDedupKey.trim().length === 0 ||
      attnTitle.trim().length === 0
    ) {
      setFeedback({ tone: 'warning', text: 'category, dedupKey, and title are required.' });
      return;
    }
    let verifiedHash: string | undefined;
    if (attnParamsHash.trim().length > 0) {
      const parsedHash = parseSha256HexInput(attnParamsHash, 'paramsHash');
      if (!parsedHash.ok) {
        setFeedback({ tone: 'warning', text: parsedHash.message });
        return;
      }
      verifiedHash = parsedHash.value;
    }
    let verifiedDeadline: string | undefined;
    if (attnDeadlineIso.trim().length > 0) {
      const parsedDl = parseStrictIsoWithTzInput(attnDeadlineIso, 'deadlineIso');
      if (!parsedDl.ok) {
        setFeedback({ tone: 'warning', text: parsedDl.message });
        return;
      }
      verifiedDeadline = parsedDl.value;
    }

    const recipientPrincipalId = parsedRecip.value;
    const ok = await runAttentionMutation(async (reqToken) => {
      await enqueueAttentionItemApi(reqToken, {
        recipientPrincipalId,
        category: attnCategory.trim(),
        priority: attnPriority,
        ...(attnDecisionRef.trim().length > 0 ? { decisionRef: attnDecisionRef.trim() } : {}),
        ...(verifiedHash !== undefined ? { paramsHash: verifiedHash } : {}),
        dedupKey: attnDedupKey.trim(),
        title: attnTitle.trim(),
        ...(verifiedDeadline !== undefined ? { deadlineIso: verifiedDeadline } : {}),
      });
      return 'Attention item enqueued.';
    });
    if (ok) {
      setAttnDedupKey('');
      setAttnTitle('');
    }
  };

  const tabItems: readonly TabItem[] = [
    {
      id: 'approvals',
      label: '外部动作审批与护栏',
      count: approvals.length,
      badgeTone: approvals.length > 0 ? 'warning' : 'neutral',
    },
    {
      id: 'budgets',
      label: '预算账本',
      ...(overview !== null
        ? { count: overview.budgets.accounts.length + overview.budgets.envelopes.length }
        : {}),
    },
    {
      id: 'attention',
      label: '注意力收件箱与静默策略',
      ...(inbox !== null ? { count: inbox.items.length } : {}),
    },
  ];

  const handleSubTabChange = (nextId: string): void => {
    setFeedback(null);
    navigate({ space: 'ops', category: 'governance', subTab: resolveGovernanceSubTab(nextId) });
  };

  const handleManualRefresh = (): void => {
    setFeedback(null);
    const reqGen = getLiveSessionGen();
    void Promise.all([refreshCore(reqGen), fetchAttentionScoped()]);
  };

  const stopProjectionState = inbox?.stopProjectionState ?? 'UNKNOWN_OR_PENDING';
  const stopProjectionTone: 'success' | 'warning' | 'info' =
    stopProjectionState === 'STOPPED_VERIFIED'
      ? 'success'
      : stopProjectionState === 'FENCED_RECONCILING'
        ? 'warning'
        : 'info';

  const guardIndicatorTone =
    guardState === 'active'
      ? guardStale
        ? 'warning'
        : 'success'
      : guardState === 'stopped' || guardState === 'error'
        ? 'danger'
        : 'info';

  const guardIndicatorLabel =
    guardState === 'active'
      ? guardStale
        ? '运行中（核验中）'
        : '运行中'
      : guardState === 'stopped'
        ? '已急停'
        : guardState === 'error'
          ? '同步异常'
          : '加载中';

  return (
    <div className="ops-page">
      <header className="ops-page-header">
        <div className="ops-page-heading">
          <div className="ops-page-title-row">
            <h1 className="ops-page-title">治理与安全控制</h1>
            <Badge tone="info" size="sm">
              安全治理中心
            </Badge>
          </div>
          <p className="ops-page-subtitle">
            紧急急停 / 纪元恢复开关（Stop / Rearm）、职责分离外部动作审批（SoD &amp; reviewRef 强绑定）、微美元预算守恒账本与注意力静默策略。
          </p>
        </div>
        <div className="ops-page-actions">
          <Button
            variant="secondary"
            size="sm"
            loading={refreshing || inboxLoading}
            onClick={handleManualRefresh}
          >
            刷新治理状态
          </Button>
        </div>
      </header>

      {feedback !== null && (
        <div className={`ops-banner ops-banner--${feedback.tone}`} role="status">
          <div className="ops-banner-body">{feedback.text}</div>
          <Button variant="ghost" size="sm" onClick={() => setFeedback(null)}>
            关闭
          </Button>
        </div>
      )}

      <div className="ops-subtab-bar">
        <Tabs
          items={tabItems}
          activeId={activeSubTab}
          onChange={handleSubTabChange}
          ariaLabel="Governance & Security 子模块"
        />
      </div>

      {/* ==================================================================== */}
      {/* Sub-tab 1: Action Approvals & Guard                                  */}
      {/* ==================================================================== */}
      {activeSubTab === 'approvals' && (
        <>
          {/* Kill-Switch Summary Card */}
          <section
            className={`ops-kill-switch-card${
              guardState === 'stopped' ? ' ops-kill-switch-card--stopped' : ''
            }`}
          >
            <div className="ops-kill-switch-top">
              <div className="ops-page-heading">
                <div className="ops-page-title-row">
                  <h2 className="ops-section-title">紧急止停与纪元恢复护栏</h2>
                  <StatusIndicator
                    tone={guardIndicatorTone}
                    label={guardIndicatorLabel}
                    pulse={guardState === 'active' && !guardStale}
                  />
                  {guardStale && (
                    <Badge tone="warning" size="sm">
                      待核验
                    </Badge>
                  )}
                </div>
                <p className="ops-page-subtitle">
                  紧急止停将原子置位暂停状态并围栏化所有执行租约；恢复运行须通过 stopEpoch 与 recoveryEpoch 双重核验后方可生效。
                </p>
              </div>

              <div className="ops-kill-switch-actions">
                <Button
                  variant="danger"
                  size="sm"
                  disabled={!canStopCompany || busyAction}
                  onClick={() => setStopDialogOpen(true)}
                >
                  紧急止停
                </Button>
                <Button
                  variant="success"
                  size="sm"
                  disabled={!canRearmCompany || busyAction}
                  onClick={openRearmDialog}
                >
                  恢复公司运行
                </Button>
              </div>
            </div>

            {(guardState === 'loading' || guardState === 'error' || guardStale) && (
              <div
                className={`ops-banner ${
                  guardState === 'error' ? 'ops-banner--danger' : 'ops-banner--warning'
                }`}
                role="alert"
              >
                <div className="ops-banner-body">
                  <span className="ops-banner-title">
                    {guardState === 'error'
                      ? '守卫纪元同步失败'
                      : '正在同步最新守卫纪元（Stop / Rearm 已保护性锁定）'}
                  </span>
                  <span>
                    {coreError ??
                      '在获取服务端最新 stopEpoch 与 recoveryEpoch 之前，已禁用常规变更与 Rearm 操作。'}
                  </span>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void refreshCore(getLiveSessionGen())}
                >
                  重新同步
                </Button>
              </div>
            )}

            <div className="ops-kpi-grid">
              <div className="ops-kpi-card">
                <div className="ops-kpi-label">
                  <span>守卫状态（guardState）</span>
                </div>
                <div className="ops-kpi-value">{guardIndicatorLabel}</div>
                <div className="ops-kpi-sub">
                  {overview?.company.name ?? '未加载公司信息'}
                </div>
              </div>
              <div className="ops-kpi-card">
                <div className="ops-kpi-label">
                  <span>止停纪元（stopEpoch）</span>
                </div>
                <div className="ops-kpi-value">{stopEpoch ?? '—'}</div>
                <div className="ops-kpi-sub">活跃执行租约围栏纪元</div>
              </div>
              <div className="ops-kpi-card">
                <div className="ops-kpi-label">
                  <span>恢复纪元（recoveryEpoch）</span>
                </div>
                <div className="ops-kpi-value">{recoveryEpoch ?? '—'}</div>
                <div className="ops-kpi-sub">恢复运行防并发冲突计数</div>
              </div>
              <div className="ops-kpi-card">
                <div className="ops-kpi-label">
                  <span>事件序号（eventSeq）</span>
                </div>
                <div className="ops-kpi-value">{overview?.guard.eventSeq ?? '—'}</div>
                <div className="ops-kpi-sub">
                  {overview?.guard.updatedAtIso ?? '等待状态同步'}
                </div>
              </div>
            </div>
          </section>

          {/* Pending Action Approvals (INV-2 shared ApprovalCard with technical details) */}
          <section className="ops-section">
            <div className="ops-section-header">
              <h2 className="ops-section-title">Pending Action Approvals (SoD Enforced)</h2>
              <div className="ops-header-meta">
                <Badge tone={approvals.length > 0 ? 'warning' : 'neutral'} size="sm">
                  {approvals.length} 项待审批
                </Badge>
                {approvals.length > 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      navigate({ space: 'workspace', page: 'approvals', tab: 'history' })
                    }
                  >
                    查看已处理审批归档
                  </Button>
                )}
              </div>
            </div>

            {coreForbidden && (
              <ErrorState
                compact
                title="无权读取审批或概览（403）"
                message={coreError ?? '当前账号缺少必要查询权限，会话保持有效。'}
                onRetry={() => void refreshCore(getLiveSessionGen())}
              />
            )}

            {!coreForbidden && approvals.length === 0 ? (
              <EmptyState
                compact
                title="暂无待审批外部动作"
                description="当 AI 发起需要人工确认的高影响外部操作时将在此展示；已处理的审批记录可随时在归档中回溯。"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      navigate({ space: 'workspace', page: 'approvals', tab: 'history' })
                    }
                  >
                    查看已处理审批归档
                  </Button>
                }
              />
            ) : (
              <div className="ops-approvals-stack">
                {approvals.map((item) => (
                  <ApprovalCard
                    key={item.approvalId}
                    approval={item}
                    session={session}
                    taskTitle={taskTitleById.get(item.taskId)}
                    companyStopped={guardState === 'stopped'}
                    guardBlockedReason={guardBlockedReason}
                    approving={approvingId === item.approvalId}
                    onApprove={(approval, reviewRef) => void handleApproveAction(approval, reviewRef)}
                    onOpenTask={(taskId) =>
                      navigate({ space: 'workspace', page: 'task-detail', taskId })
                    }
                    showTechnicalDetails
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {/* ==================================================================== */}
      {/* Sub-tab 2: Budget Ledger (Exact Micro-USD)                           */}
      {/* ==================================================================== */}
      {activeSubTab === 'budgets' && (
        <section className="ops-section">
          <div className="ops-section-header">
            <h2 className="ops-section-title">Budget Ledger (Exact Micro-USD)</h2>
            {overview !== null && (
              <Badge tone="neutral" size="sm">
                {overview.budgets.accounts.length} acct · {overview.budgets.envelopes.length} env
              </Badge>
            )}
          </div>

          {coreForbidden ? (
            <ErrorState
              compact
              title="无权查看预算账本（403）"
              message={coreError ?? '当前凭据缺少 view.query 权限。'}
              onRetry={() => void refreshCore(getLiveSessionGen())}
            />
          ) : overview === null ? (
            <LoadingState compact label="正在加载预算账户与预算包…" />
          ) : overview.budgets.accounts.length === 0 && overview.budgets.envelopes.length === 0 ? (
            <EmptyState
              compact
              title="暂无预算账本数据"
              description="当前工作空间尚未配置预算账户或预算包。"
            />
          ) : (
            <div className="ops-budget-list">
              <h3 className="ops-subsection-title">
                Budget Accounts ({overview.budgets.accounts.length})
              </h3>
              {overview.budgets.accounts.map((acct) => (
                <div key={acct.accountId} className="ops-budget-card">
                  <div className="ops-deliverables-header">
                    <div className="ops-header-meta">
                      <strong>{acct.name}</strong>
                      <span className="ops-mono ops-muted">
                        {acct.accountId.slice(0, 8)} · {acct.currency} · v{acct.version}
                      </span>
                    </div>
                    <div className="ops-header-meta">
                      {acct.frozen && (
                        <Badge tone="danger" size="sm">
                          FROZEN
                        </Badge>
                      )}
                    </div>
                  </div>
                  <div className="ops-budget-metrics">
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Total Cap</span>
                      <span className="ops-metric-v">
                        {formatMicroUsdString(acct.totalCapMicroUsd)}
                      </span>
                    </div>
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Allocated</span>
                      <span className="ops-metric-v">
                        {formatMicroUsdString(acct.allocatedMicroUsd)}
                      </span>
                    </div>
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Available</span>
                      <span className="ops-metric-v">
                        {formatMicroUsdString(acct.availableMicroUsd)}
                      </span>
                    </div>
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Net Overspend</span>
                      <span className="ops-metric-v">
                        {formatMicroUsdString(acct.totalNetOverspendMicroUsd)}
                      </span>
                    </div>
                  </div>
                </div>
              ))}

              <h3 className="ops-subsection-title">
                Budget Envelopes ({overview.budgets.envelopes.length})
              </h3>
              {overview.budgets.envelopes.map((env) => (
                <div key={env.envelopeId} className="ops-budget-card">
                  <div className="ops-deliverables-header">
                    <div className="ops-header-meta">
                      <strong>{env.label ?? 'Envelope'}</strong>
                      <span className="ops-mono ops-muted">
                        {env.envelopeId.slice(0, 8)} · v{env.version}
                      </span>
                      {env.ownerPrincipalId !== null && (
                        <span className="ops-mono ops-muted">
                          owner: {env.ownerPrincipalId.slice(0, 8)}
                        </span>
                      )}
                    </div>
                    <div className="ops-header-meta">
                      {env.frozen && (
                        <Badge tone="danger" size="sm">
                          FROZEN
                        </Badge>
                      )}
                      {env.closed && (
                        <Badge tone="neutral" size="sm">
                          CLOSED
                        </Badge>
                      )}
                    </div>
                  </div>
                  <div className="ops-budget-metrics">
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Cap</span>
                      <span className="ops-metric-v">{formatMicroUsdString(env.capMicroUsd)}</span>
                    </div>
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Free</span>
                      <span className="ops-metric-v">{formatMicroUsdString(env.freeMicroUsd)}</span>
                    </div>
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Delegated</span>
                      <span className="ops-metric-v">
                        {formatMicroUsdString(env.delegatedMicroUsd)}
                      </span>
                    </div>
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Held</span>
                      <span className="ops-metric-v">{formatMicroUsdString(env.heldMicroUsd)}</span>
                    </div>
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Risk</span>
                      <span className="ops-metric-v">{formatMicroUsdString(env.riskMicroUsd)}</span>
                    </div>
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Actual</span>
                      <span className="ops-metric-v">
                        {formatMicroUsdString(env.actualMicroUsd)}
                      </span>
                    </div>
                    <div className="ops-metric-cell">
                      <span className="ops-metric-k">Net Overspend</span>
                      <span className="ops-metric-v">
                        {formatMicroUsdString(env.netOverspendMicroUsd)}
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* ==================================================================== */}
      {/* Sub-tab 3: Attention Inbox & Silence Policy                          */}
      {/* ==================================================================== */}
      {activeSubTab === 'attention' && (
        <section className="ops-section">
          <div className="ops-section-header">
            <h2 className="ops-section-title">
              Founder Attention Inbox (Display-Only Grouping · sent != read != acknowledged !=
              approved)
            </h2>
            <div className="ops-header-meta">
              <Badge tone={stopProjectionTone} size="sm">
                stopProjection: {stopProjectionState}
              </Badge>
              {inbox !== null && (
                <Badge tone="neutral" size="sm">
                  {inbox.silencedCount} silenced
                </Badge>
              )}
            </div>
          </div>

          <div className="ops-banner ops-banner--warning">
            <div className="ops-banner-body">
              <span>
                Critical Alert Immunity: <strong>P0</strong> alerts can NEVER be silenced. Marking
                an item <code>READ</code>, <code>ACKNOWLEDGED</code>, or <code>DISMISSED</code>{' '}
                updates attention state only and <strong>NEVER approves</strong> any underlying
                action or commitment.
              </span>
            </div>
          </div>

          {inboxError !== null && (
            <ErrorState
              compact
              title={inboxForbidden ? '无权访问注意力收件箱（403）' : '注意力收件箱加载失败'}
              message={inboxError}
              onRetry={() => void fetchAttentionScoped()}
            />
          )}

          {!inboxForbidden && (
            <>
              {inbox !== null && (
                <div className="ops-kpi-grid">
                  <div className="ops-kpi-card">
                    <div className="ops-kpi-label">
                      <span>Active Leases</span>
                    </div>
                    <div className="ops-kpi-value">{inbox.stopProjection.activeLeaseCount}</div>
                    <div className="ops-kpi-sub">Stop projection active step leases</div>
                  </div>
                  <div className="ops-kpi-card">
                    <div className="ops-kpi-label">
                      <span>In-Flight Actions</span>
                    </div>
                    <div className="ops-kpi-value">{inbox.stopProjection.inFlightActionCount}</div>
                    <div className="ops-kpi-sub">Currently executing external intents</div>
                  </div>
                  <div className="ops-kpi-card">
                    <div className="ops-kpi-label">
                      <span>UNKNOWN Actions</span>
                    </div>
                    <div className="ops-kpi-value">{inbox.stopProjection.unknownActionCount}</div>
                    <div className="ops-kpi-sub">Pending reconciliation before rearm</div>
                  </div>
                  <div className="ops-kpi-card">
                    <div className="ops-kpi-label">
                      <span>Current Silenced</span>
                    </div>
                    <div className="ops-kpi-value">
                      {inbox.preference.silencedPriorities.length > 0
                        ? inbox.preference.silencedPriorities.join(', ')
                        : 'none'}
                    </div>
                    <div className="ops-kpi-sub">Preference v{inbox.preference.version}</div>
                  </div>
                </div>
              )}

              <div className="ops-two-col">
                <form
                  className="ops-budget-card"
                  onSubmit={(e) => void handleSaveSilencePolicy(e)}
                >
                  <div className="ops-deliverables-header">
                    <strong>Silence Policy (PUT /api/attention/preferences)</strong>
                    <div className="ops-header-meta">
                      {silenceDirty && (
                        <Badge tone="warning" size="sm">
                          Unsaved edits
                        </Badge>
                      )}
                      <Badge tone="neutral" size="sm">
                        CAS v{silenceBaseVersion ?? '—'}
                      </Badge>
                      <Badge tone="danger" size="sm">
                        P0 LOCKED (IMMUNE)
                      </Badge>
                    </div>
                  </div>
                  {silenceConflict && (
                    <div className="ops-banner ops-banner--warning" role="alert">
                      <div className="ops-banner-body">
                        <span className="ops-banner-title">
                          通知静默策略版本冲突（409 CONFLICT_CAS）
                        </span>
                        <span>
                          通知策略已被其他会话更新（当前表单基线 v{silenceBaseVersion ?? '—'} 已过期
                          {inbox !== null
                            ? `；当前列表已加载为 v${inbox.preference.version}`
                            : ''}
                          ）。请先重新加载通知策略后再重新编辑并保存。
                        </span>
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={inboxLoading}
                        disabled={inboxLoading}
                        onClick={handleReloadSilencePolicy}
                      >
                        重新加载通知策略
                      </Button>
                    </div>
                  )}
                  <div className="ops-form-row ops-form-row--borderless">
                    <label className="ops-checkbox-label">
                      <input
                        type="checkbox"
                        checked={silenceP1}
                        disabled={!isGuardActive || silenceConflict || busyAction}
                        onChange={(e) => {
                          silenceDirtyRef.current = true;
                          setSilenceDirty(true);
                          setSilenceP1(e.target.checked);
                        }}
                      />
                      Silence P1
                    </label>
                    <label className="ops-checkbox-label">
                      <input
                        type="checkbox"
                        checked={silenceP2}
                        disabled={!isGuardActive || silenceConflict || busyAction}
                        onChange={(e) => {
                          silenceDirtyRef.current = true;
                          setSilenceDirty(true);
                          setSilenceP2(e.target.checked);
                        }}
                      />
                      Silence P2
                    </label>
                    <label className="ops-checkbox-label">
                      <input
                        type="checkbox"
                        checked={silenceP3}
                        disabled={!isGuardActive || silenceConflict || busyAction}
                        onChange={(e) => {
                          silenceDirtyRef.current = true;
                          setSilenceDirty(true);
                          setSilenceP3(e.target.checked);
                        }}
                      />
                      Silence P3
                    </label>
                    <label className="ops-field">
                      <span>Digest Window (s)</span>
                      <input
                        type="number"
                        min={0}
                        value={digestWindowInput}
                        disabled={!isGuardActive || silenceConflict || busyAction}
                        onChange={(e) => {
                          silenceDirtyRef.current = true;
                          setSilenceDirty(true);
                          setDigestWindowInput(e.target.value);
                        }}
                      />
                    </label>
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={isSilenceSaveDisabled}
                    >
                      Update Silence Policy
                    </Button>
                  </div>
                </form>

                <form
                  className="ops-budget-card"
                  onSubmit={(e) => void handleEnqueueSubmit(e)}
                >
                  <div className="ops-deliverables-header">
                    <strong>Enqueue Attention Item (POST /api/attention/items)</strong>
                  </div>
                  <div className="ops-form-row ops-form-row--borderless">
                    <label className="ops-field ops-field--wide">
                      <span>Recipient UUID</span>
                      <input
                        type="text"
                        className="ops-mono-input"
                        value={attnRecipient}
                        onChange={(e) => setAttnRecipient(e.target.value)}
                        placeholder={defaultRecipientPrincipalId}
                      />
                    </label>
                    <label className="ops-field">
                      <span>Category</span>
                      <input
                        type="text"
                        value={attnCategory}
                        onChange={(e) => setAttnCategory(e.target.value)}
                      />
                    </label>
                    <label className="ops-field">
                      <span>Priority</span>
                      <select
                        value={attnPriority}
                        onChange={(e) => setAttnPriority(e.target.value as AttentionPriorityDto)}
                      >
                        {ATTENTION_PRIORITIES_LIST.map((p) => (
                          <option key={p} value={p}>
                            {p}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="ops-field">
                      <span>Dedup Key</span>
                      <input
                        type="text"
                        placeholder="appr:001"
                        value={attnDedupKey}
                        onChange={(e) => setAttnDedupKey(e.target.value)}
                      />
                    </label>
                    <label className="ops-field ops-field--wide">
                      <span>Title</span>
                      <input
                        type="text"
                        placeholder="Approve Payout..."
                        value={attnTitle}
                        onChange={(e) => setAttnTitle(e.target.value)}
                      />
                    </label>
                    <label className="ops-field">
                      <span>Decision Ref (Opt)</span>
                      <input
                        type="text"
                        value={attnDecisionRef}
                        onChange={(e) => setAttnDecisionRef(e.target.value)}
                      />
                    </label>
                    <label className="ops-field">
                      <span>Params Hash (Opt)</span>
                      <input
                        type="text"
                        className="ops-mono-input"
                        value={attnParamsHash}
                        onChange={(e) => setAttnParamsHash(e.target.value)}
                      />
                    </label>
                    <label className="ops-field">
                      <span>Deadline ISO (Opt)</span>
                      <input
                        type="text"
                        className="ops-mono-input"
                        value={attnDeadlineIso}
                        onChange={(e) => setAttnDeadlineIso(e.target.value)}
                      />
                    </label>
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={busyAction || isGuardBlocked}
                    >
                      Enqueue Item
                    </Button>
                  </div>
                </form>
              </div>

              {inboxLoading && inbox === null ? (
                <LoadingState compact label="正在加载注意力收件箱…" />
              ) : inbox === null || inbox.displayGroups.length === 0 ? (
                <EmptyState
                  compact
                  title="暂无活跃注意力条目"
                  description="No active attention items in inbox."
                />
              ) : (
                <div className="ops-budget-list">
                  {inbox.displayGroups.map((group) => (
                    <div
                      key={`${group.recipientPrincipalId}:${group.category}`}
                      className="ops-budget-card"
                    >
                      <div className="ops-deliverables-header">
                        <div className="ops-header-meta">
                          <strong className="ops-mono">{group.category}</strong>
                          <Badge tone={group.hasCriticalP0 ? 'danger' : 'warning'} size="sm">
                            {group.highestPriority}
                          </Badge>
                          <Badge tone="neutral" size="sm">
                            {group.itemCount} items · {group.distinctApprovalCount} distinct
                            approvals
                          </Badge>
                        </div>
                      </div>

                      <div className="ops-steps-list">
                        {group.items.map((gItem) => {
                          const fullItem = inbox.items.find((i) => i.itemId === gItem.id);
                          const ver = fullItem?.version ?? 1;
                          return (
                            <div key={gItem.id} className="ops-step-item">
                              <div>
                                <div className="ops-header-meta">
                                  <Badge
                                    tone={gItem.priority === 'P0' ? 'danger' : 'info'}
                                    size="sm"
                                  >
                                    {gItem.priority}
                                  </Badge>
                                  <strong>{gItem.title}</strong>
                                  <Badge tone="neutral" size="sm">
                                    {gItem.status}
                                  </Badge>
                                </div>
                                <div className="ops-mono ops-muted">
                                  id: {gItem.id.slice(0, 8)} · ref: {gItem.decisionRef ?? '—'} ·
                                  hash: {gItem.paramsHash.slice(0, 12)}… · dl:{' '}
                                  {gItem.deadlineIso ?? '—'}
                                </div>
                              </div>

                              <div className="ops-task-actions">
                                {gItem.status === 'OPEN' && (
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    disabled={busyAction || isGuardBlocked}
                                    onClick={() =>
                                      void runAttentionMutation(async (reqToken) => {
                                        await markAttentionItemStateApi(
                                          reqToken,
                                          gItem.id,
                                          'READ',
                                          ver,
                                        );
                                        return `Attention item ${gItem.id.slice(0, 8)} marked READ.`;
                                      })
                                    }
                                  >
                                    Mark READ
                                  </Button>
                                )}
                                {(gItem.status === 'OPEN' || gItem.status === 'READ') && (
                                  <Button
                                    variant="primary"
                                    size="sm"
                                    disabled={busyAction || isGuardBlocked}
                                    onClick={() =>
                                      void runAttentionMutation(async (reqToken) => {
                                        await markAttentionItemStateApi(
                                          reqToken,
                                          gItem.id,
                                          'ACKNOWLEDGED',
                                          ver,
                                        );
                                        return `Attention item ${gItem.id.slice(0, 8)} acknowledged (no underlying action approved).`;
                                      })
                                    }
                                  >
                                    Acknowledge (No Auto-Approve)
                                  </Button>
                                )}
                                {gItem.status !== 'DISMISSED' && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={busyAction || isGuardBlocked}
                                    onClick={() =>
                                      void runAttentionMutation(async (reqToken) => {
                                        await markAttentionItemStateApi(
                                          reqToken,
                                          gItem.id,
                                          'DISMISSED',
                                          ver,
                                        );
                                        return `Attention item ${gItem.id.slice(0, 8)} dismissed.`;
                                      })
                                    }
                                  >
                                    Dismiss
                                  </Button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Emergency Stop Dialog */}
      <Dialog
        open={stopDialogOpen}
        onClose={() => {
          if (!busyAction) setStopDialogOpen(false);
        }}
        title="确认紧急止停公司"
        description="原子触发公司急停，递增 stop_epoch 并拦截所有常规变更请求。"
        size="sm"
      >
        <form className="ops-dialog-form" onSubmit={(e) => void handleStopConfirm(e)}>
          <p className="ops-dialog-note">
            执行后将原子置位 <code>stopped = true</code>、递增 <code>stop_epoch</code>，围栏化所有活跃执行租约，并以{' '}
            <code>409 COMPANY_STOPPED</code> 拦截常规变更请求。
          </p>
          <label className="ops-field ops-field--full">
            <span>止停原因</span>
            <input
              type="text"
              data-autofocus
              value={stopReason}
              onChange={(e) => setStopReason(e.target.value)}
              required
            />
          </label>
          <div className="ops-kill-switch-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={busyAction}
              onClick={() => setStopDialogOpen(false)}
            >
              取消
            </Button>
            <Button
              type="submit"
              variant="danger"
              size="sm"
              loading={busyAction}
              disabled={!canStopCompany || stopReason.trim().length === 0}
            >
              确认执行紧急止停
            </Button>
          </div>
        </form>
      </Dialog>

      {/* Rearm Company Dialog */}
      <Dialog
        open={rearmDialogOpen}
        onClose={() => {
          if (!busyAction) closeRearmDialog();
        }}
        title="恢复公司运行（Rearm）"
        description="基于最新 stopEpoch 与 recoveryEpoch 执行版本核验后恢复运行。"
        size="sm"
      >
        <form className="ops-dialog-form" onSubmit={(e) => void handleRearmConfirm(e)}>
          <p className="ops-dialog-note">
            将按当前捕获纪元{' '}
            <code>expectedStopEpoch = {capturedRearmEpochs?.stopEpoch ?? '—'}</code> 与{' '}
            <code>expectedRecoveryEpoch = {capturedRearmEpochs?.recoveryEpoch ?? '—'}</code>{' '}
            执行恢复校验；旧围栏租约不会被复活。
          </p>
          <label className="ops-field ops-field--full">
            <span>审批或工单凭据（必填）</span>
            <input
              type="text"
              data-autofocus
              placeholder="例如：founder-incident-review-001"
              value={rearmApprovalRef}
              onChange={(e) => setRearmApprovalRef(e.target.value)}
              required
            />
          </label>
          <label className="ops-field ops-field--full">
            <span>对账清单引用（选填）</span>
            <input
              type="text"
              placeholder="例如：dr:inv-2026-12-01"
              value={rearmInventoryRef}
              onChange={(e) => setRearmInventoryRef(e.target.value)}
            />
          </label>
          <div className="ops-kill-switch-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={busyAction}
              onClick={closeRearmDialog}
            >
              取消
            </Button>
            <Button
              type="submit"
              variant="success"
              size="sm"
              loading={busyAction}
              disabled={
                !canRearmCompany ||
                capturedRearmEpochs === null ||
                stopEpoch !== capturedRearmEpochs.stopEpoch ||
                recoveryEpoch !== capturedRearmEpochs.recoveryEpoch ||
                rearmApprovalRef.trim().length === 0
              }
            >
              确认恢复运行
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
