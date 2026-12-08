import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  fetchAttentionInbox,
  formatMicroUsdString,
  formatUserFacingError,
  OpcApiError,
  updateAttentionSilencePolicyApi,
  updateQuotaPolicy,
  type AttentionInboxDto,
  type BudgetAccountDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import {
  useTheme,
  useWorkspacePrefs,
  type DefaultLandingPage,
  type ThemeMode,
  type WorkspaceIntensity,
} from '../../app/providers/ThemeProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Progress,
  StatusIndicator,
} from '../../design-system/components';
import { formatFriendlyUsd, formatRelativeTime } from '../../design-system/status/status-map';
import {
  parseOptionalNonNegSafeIntInput,
  parseSilencePrioritiesInput,
  type SilenceablePriorityDto,
} from '../../form-utils';
import './settings.css';

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function isForbiddenError(err: unknown): boolean {
  return err instanceof OpcApiError && (err.status === 403 || err.code === 'FORBIDDEN');
}

function isCompanyStoppedError(err: unknown): boolean {
  return err instanceof OpcApiError && err.code === 'COMPANY_STOPPED';
}

function isConflictError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    !isCompanyStoppedError(err) &&
    (err.status === 409 || err.code === 'CONFLICT_CAS')
  );
}

function parseStrictNonNegInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function computeBudgetAllocationPercent(account: BudgetAccountDto): number | null {
  try {
    const cap = BigInt(account.totalCapMicroUsd);
    if (cap <= 0n) {
      return null;
    }
    const allocated = BigInt(account.allocatedMicroUsd);
    if (allocated <= 0n) {
      return 0;
    }
    const pct = Number((allocated * 100n) / cap);
    return Math.min(100, Math.max(0, pct));
  } catch {
    return null;
  }
}

function formatPrincipalKindLabel(kind: 'human' | 'agent' | 'service'): string {
  switch (kind) {
    case 'human':
      return '人工负责人（Human）';
    case 'agent':
      return 'AI 智能体（Agent）';
    case 'service':
      return '服务凭证（Service）';
  }
}

const LANDING_OPTIONS: readonly { readonly value: DefaultLandingPage; readonly label: string }[] = [
  { value: 'home', label: '工作台' },
  { value: 'tasks', label: '我的任务' },
  { value: 'conversations', label: 'AI 对话' },
];

const INTENSITY_OPTIONS: readonly { readonly value: WorkspaceIntensity; readonly label: string }[] =
  [
    { value: 'light', label: '轻度' },
    { value: 'standard', label: '标准' },
    { value: 'deep', label: '深度' },
  ];

const THEME_OPTIONS: readonly { readonly value: ThemeMode; readonly label: string }[] = [
  { value: 'light', label: '浅色模式' },
  { value: 'dark', label: '深色模式' },
];

export function SettingsPage() {
  const { token, session, sessionGen, disconnect, handleUnauthorized, getLiveSessionGen } =
    useAuth();
  const { theme, setTheme } = useTheme();
  const { defaultLanding, defaultIntensity, setDefaultLanding, setDefaultIntensity } =
    useWorkspacePrefs();
  const {
    overview,
    guardState,
    guardStale,
    coreError,
    refreshing,
    overviewRefreshSeq,
    refreshCore,
    markGuardStale,
  } = useWorkspaceData();
  const { navigate } = useRouter();

  const isGuardActive = guardState === 'active' && !guardStale;

  const isMountedRef = useRef<boolean>(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // ── Section 2: Attention / Notification Silence Preferences ──
  const [attentionInbox, setAttentionInbox] = useState<AttentionInboxDto | null>(null);
  const [attentionLoading, setAttentionLoading] = useState<boolean>(false);
  const [attentionLoadError, setAttentionLoadError] = useState<string | null>(null);
  const [attentionForbidden, setAttentionForbidden] = useState<boolean>(false);

  const [silenceP1, setSilenceP1] = useState<boolean>(false);
  const [silenceP2, setSilenceP2] = useState<boolean>(false);
  const [silenceP3, setSilenceP3] = useState<boolean>(false);
  const [digestWindowInput, setDigestWindowInput] = useState<string>('900');
  const [attentionDirty, setAttentionDirty] = useState<boolean>(false);
  const [attentionSaving, setAttentionSaving] = useState<boolean>(false);
  const [attentionSaveError, setAttentionSaveError] = useState<string | null>(null);
  const [attentionConflict, setAttentionConflict] = useState<boolean>(false);
  const [attentionSuccess, setAttentionSuccess] = useState<string | null>(null);

  const attentionAbortRef = useRef<AbortController | null>(null);

  const loadAttentionPreferences = useCallback(
    async (resetDirty = false): Promise<void> => {
      if (token.length === 0 || session === null) {
        return;
      }
      if (attentionAbortRef.current !== null) {
        attentionAbortRef.current.abort();
      }
      const controller = new AbortController();
      attentionAbortRef.current = controller;
      const reqGen = getLiveSessionGen();

      setAttentionLoading(true);
      setAttentionLoadError(null);
      setAttentionForbidden(false);

      try {
        const inbox = await fetchAttentionInbox(token, false, controller.signal);
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen || !isMountedRef.current) {
          return;
        }
        setAttentionInbox(inbox);
        const silenced = new Set<string>(inbox.preference.silencedPriorities);
        setSilenceP1(silenced.has('P1'));
        setSilenceP2(silenced.has('P2'));
        setSilenceP3(silenced.has('P3'));
        setDigestWindowInput(String(inbox.preference.digestBatchWindowSeconds));
        setAttentionDirty(false);
        if (resetDirty) {
          setAttentionConflict(false);
          setAttentionSaveError(null);
        }
      } catch (err: unknown) {
        if (controller.signal.aborted || isAbortError(err) || getLiveSessionGen() !== reqGen) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (!isMountedRef.current) {
          return;
        }
        if (isForbiddenError(err)) {
          setAttentionForbidden(true);
          setAttentionInbox(null);
          setAttentionLoadError(
            '当前账号无权读取或配置注意力通知偏好（HTTP 403），您的会话状态不受影响。',
          );
          return;
        }
        setAttentionLoadError(formatUserFacingError(err));
      } finally {
        if (isMountedRef.current && getLiveSessionGen() === reqGen) {
          setAttentionLoading(false);
        }
        if (attentionAbortRef.current === controller) {
          attentionAbortRef.current = null;
        }
      }
    },
    [getLiveSessionGen, handleUnauthorized, session, token],
  );

  useEffect(() => {
    setAttentionInbox(null);
    setAttentionSaveError(null);
    setAttentionSuccess(null);
    setAttentionConflict(false);
    void loadAttentionPreferences(true);

    return () => {
      if (attentionAbortRef.current !== null) {
        attentionAbortRef.current.abort();
        attentionAbortRef.current = null;
      }
    };
  }, [loadAttentionPreferences, sessionGen]);

  const handleSaveAttentionPreferences = async (
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    event.preventDefault();
    if (token.length === 0 || attentionSaving || !isGuardActive || attentionConflict) {
      return;
    }

    setAttentionSaveError(null);
    setAttentionSuccess(null);
    setAttentionConflict(false);

    const chosen: SilenceablePriorityDto[] = [];
    if (silenceP1) chosen.push('P1');
    if (silenceP2) chosen.push('P2');
    if (silenceP3) chosen.push('P3');

    const validatedPriorities = parseSilencePrioritiesInput(chosen);
    if (!validatedPriorities.ok) {
      setAttentionSaveError(validatedPriorities.message);
      return;
    }

    const parsedWindow = parseOptionalNonNegSafeIntInput(
      digestWindowInput,
      '摘要汇总窗口（秒）',
    );
    if (!parsedWindow.ok) {
      setAttentionSaveError('摘要汇总窗口必须是非负整数（单位：秒）。');
      return;
    }

    const reqGen = getLiveSessionGen();
    setAttentionSaving(true);
    try {
      await updateAttentionSilencePolicyApi(token, {
        silencedPriorities: validatedPriorities.value,
        digestBatchWindowSeconds: parsedWindow.value,
        ...(attentionInbox !== null
          ? { expectedVersion: attentionInbox.preference.version }
          : {}),
      });
      if (getLiveSessionGen() !== reqGen || !isMountedRef.current) {
        return;
      }
      setAttentionDirty(false);
      setAttentionSuccess('通知与静默偏好已保存并生效。');
      await loadAttentionPreferences(true);
    } catch (err: unknown) {
      if (getLiveSessionGen() !== reqGen) {
        return;
      }
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized(undefined, reqGen);
        return;
      }
      if (isCompanyStoppedError(err)) {
        markGuardStale(reqGen);
        if (isMountedRef.current) {
          setAttentionSaveError(
            '工作空间已处于紧急暂停状态，通知偏好修改被拒绝，正在同步最新状态。',
          );
        }
        return;
      }
      if (isConflictError(err)) {
        markGuardStale(reqGen);
        if (isMountedRef.current) {
          setAttentionConflict(true);
          setAttentionSaveError(
            '通知偏好已被其他会话更新（版本冲突 409），请重新加载最新配置后再保存。',
          );
        }
        return;
      }
      if (!isMountedRef.current) {
        return;
      }
      if (isForbiddenError(err)) {
        setAttentionSaveError(
          '当前账号无权修改通知与静默偏好（HTTP 403），您的登录会话不受影响。',
        );
        return;
      }
      setAttentionSaveError(formatUserFacingError(err));
    } finally {
      if (isMountedRef.current && getLiveSessionGen() === reqGen) {
        setAttentionSaving(false);
      }
    }
  };

  const attentionWriteBlockedReason: string | null =
    guardState === 'stopped'
      ? '工作空间当前处于紧急暂停状态，通知偏好修改已临时禁用。'
      : guardStale
        ? '正在同步最新工作区守卫状态，请稍候再修改通知偏好。'
        : guardState === 'loading'
          ? '正在加载工作区运行状态，请稍候再修改通知偏好…'
          : guardState === 'error'
            ? '当前无法确认工作区最新状态，请先刷新工作区后再修改通知偏好。'
            : null;

  // ── Section 3: Concurrency Quota Form ──
  const [maxAgentsInput, setMaxAgentsInput] = useState<string>('');
  const [maxRequestsInput, setMaxRequestsInput] = useState<string>('');
  const [maxQueuedInput, setMaxQueuedInput] = useState<string>('');
  const [maxWaitMsInput, setMaxWaitMsInput] = useState<string>('');
  const [quotaBaseVersion, setQuotaBaseVersion] = useState<number | null>(null);
  const [quotaDirty, setQuotaDirty] = useState<boolean>(false);
  const [quotaSaving, setQuotaSaving] = useState<boolean>(false);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [quotaConflict, setQuotaConflict] = useState<boolean>(false);
  const [quotaSuccess, setQuotaSuccess] = useState<string | null>(null);
  const [quotaRefreshRequested, setQuotaRefreshRequested] = useState<boolean>(false);
  const [quotaRefreshInFlight, setQuotaRefreshInFlight] = useState<boolean>(false);
  const quotaRefreshStartSeqRef = useRef<number>(overviewRefreshSeq);

  // Reset quota feedback and captured base version on session change
  // (Declared before the untouched-sync effect so initial mount with loaded overview still populates quotaBaseVersion.)
  useEffect(() => {
    setQuotaBaseVersion(null);
    setQuotaDirty(false);
    setQuotaError(null);
    setQuotaConflict(false);
    setQuotaSuccess(null);
    setQuotaRefreshRequested(false);
    setQuotaRefreshInFlight(false);
  }, [sessionGen]);

  // Sync quota form fields and base version atomically from overview.quota while untouched
  useEffect(() => {
    if (overview === null || quotaDirty) {
      return;
    }
    setMaxAgentsInput(String(overview.quota.maxAgents));
    setMaxRequestsInput(String(overview.quota.maxRequests));
    setMaxQueuedInput(String(overview.quota.maxQueued));
    setMaxWaitMsInput(String(overview.quota.maxWaitMs));
    setQuotaBaseVersion(overview.quota.version);
  }, [overview, quotaDirty]);

  const handleRefreshQuota = useCallback(async (): Promise<void> => {
    const reqGen = getLiveSessionGen();
    quotaRefreshStartSeqRef.current = overviewRefreshSeq;
    setQuotaRefreshInFlight(true);
    setQuotaRefreshRequested(true);
    try {
      await refreshCore(reqGen);
    } finally {
      if (isMountedRef.current && getLiveSessionGen() === reqGen) {
        setQuotaRefreshInFlight(false);
      }
    }
  }, [getLiveSessionGen, overviewRefreshSeq, refreshCore]);

  useEffect(() => {
    if (!quotaRefreshRequested || quotaRefreshInFlight || refreshing) {
      return;
    }
    setQuotaRefreshRequested(false);
    if (
      overview !== null &&
      guardState !== 'error' &&
      (overviewRefreshSeq > quotaRefreshStartSeqRef.current || coreError === null)
    ) {
      if (quotaConflict || !quotaDirty) {
        setMaxAgentsInput(String(overview.quota.maxAgents));
        setMaxRequestsInput(String(overview.quota.maxRequests));
        setMaxQueuedInput(String(overview.quota.maxQueued));
        setMaxWaitMsInput(String(overview.quota.maxWaitMs));
        setQuotaBaseVersion(overview.quota.version);
        setQuotaDirty(false);
      }
      setQuotaConflict(false);
      setQuotaError(null);
      setQuotaSuccess(null);
    } else if (quotaConflict) {
      setQuotaError('刷新最新并发配额失败，请检查网络连接后重试。');
    }
  }, [
    coreError,
    guardState,
    overview,
    overviewRefreshSeq,
    quotaConflict,
    quotaDirty,
    quotaRefreshInFlight,
    quotaRefreshRequested,
    refreshing,
  ]);

  const quotaWriteBlockedReason: string | null =
    guardState === 'stopped'
      ? '工作空间当前处于紧急暂停状态，配额修改已临时禁用。'
      : guardStale
        ? '正在同步最新工作区守卫状态，请稍候再执行修改。'
        : guardState === 'loading'
          ? '正在加载工作区配额与运行状态…'
          : guardState === 'error' || overview === null
            ? '当前无法确认工作区最新状态，请先刷新工作区后再修改配额。'
            : null;

  const isQuotaFormDisabled =
    guardState !== 'active' ||
    guardStale ||
    overview === null ||
    quotaBaseVersion === null ||
    quotaSaving ||
    quotaConflict;

  const handleSaveQuota = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (
      isQuotaFormDisabled ||
      overview === null ||
      quotaBaseVersion === null ||
      token.length === 0
    ) {
      return;
    }

    setQuotaError(null);
    setQuotaConflict(false);
    setQuotaSuccess(null);

    const maxAgents = parseStrictNonNegInt(maxAgentsInput);
    const maxRequests = parseStrictNonNegInt(maxRequestsInput);
    const maxQueued = parseStrictNonNegInt(maxQueuedInput);
    const maxWaitMs = parseStrictNonNegInt(maxWaitMsInput);

    if (
      maxAgents === null ||
      maxRequests === null ||
      maxQueued === null ||
      maxWaitMs === null
    ) {
      setQuotaError('所有配额参数均须为非空非负整数，请检查输入格式。');
      return;
    }

    const reqGen = getLiveSessionGen();
    const expectedVersion = quotaBaseVersion;
    setQuotaSaving(true);

    try {
      await updateQuotaPolicy(token, {
        expectedVersion,
        maxAgents,
        maxRequests,
        maxQueued,
        maxWaitMs,
      });
      if (getLiveSessionGen() !== reqGen) {
        return;
      }
      if (isMountedRef.current) {
        setQuotaDirty(false);
        setQuotaSuccess('并发配额策略已更新。');
      }
      await refreshCore(reqGen);
    } catch (err: unknown) {
      if (getLiveSessionGen() !== reqGen) {
        return;
      }
      if (isUnauthorizedApiError(err)) {
        handleUnauthorized(undefined, reqGen);
        return;
      }
      if (isCompanyStoppedError(err)) {
        markGuardStale(reqGen);
        if (isMountedRef.current) {
          setQuotaError(
            '工作空间已处于紧急暂停状态，并发配额修改被拒绝，正在同步最新状态。',
          );
        }
        return;
      }
      if (isConflictError(err)) {
        markGuardStale(reqGen);
        if (isMountedRef.current) {
          setQuotaConflict(true);
          setQuotaError(
            '并发配额已被其他会话修改（版本冲突 409），请刷新同步最新配额版本后再提交。',
          );
        }
        return;
      }
      if (!isMountedRef.current) {
        return;
      }
      if (isForbiddenError(err)) {
        setQuotaError(
          '当前账号无权修改工作空间并发配额（HTTP 403，需管理员或配额治理权限），您的登录会话不受影响。',
        );
        return;
      }
      setQuotaError(formatUserFacingError(err));
    } finally {
      if (isMountedRef.current && getLiveSessionGen() === reqGen) {
        setQuotaSaving(false);
      }
    }
  };

  // ── Section 6: Sign-out confirmation ──
  const [signOutOpen, setSignOutOpen] = useState<boolean>(false);

  const accounts = overview?.budgets.accounts ?? [];
  const envelopes = overview?.budgets.envelopes ?? [];

  return (
    <div className="settings-page">
      <header className="settings-header">
        <h2 className="settings-title">系统设置</h2>
        <p className="settings-subtitle">
          管理个人工作空间偏好、通知静默策略、预算配额状态与会话安全。
        </p>
      </header>

      {/* 1. 个人资料与工作空间身份 (Read-only) */}
      <section className="settings-card" aria-labelledby="settings-profile-title">
        <div className="settings-card-header">
          <div className="settings-card-heading">
            <div className="settings-card-title-row">
              <h3 id="settings-profile-title" className="settings-card-title">
                个人资料与工作空间身份
              </h3>
              <Badge tone="neutral" size="sm">
                只读信息
              </Badge>
            </div>
            <p className="settings-card-desc">
              展示当前有效会话对应的账号主体与所属工作空间。
            </p>
          </div>
        </div>

        <div className="settings-kv-grid">
          <div className="settings-kv-item">
            <span className="settings-kv-label">显示名称</span>
            <span className="settings-kv-value">{session?.principalName ?? '—'}</span>
          </div>

          <div className="settings-kv-item">
            <span className="settings-kv-label">账号类型</span>
            <span className="settings-kv-value">
              {session !== null ? formatPrincipalKindLabel(session.kind) : '—'}
            </span>
          </div>

          <div className="settings-kv-item">
            <span className="settings-kv-label">所属工作空间</span>
            <span className="settings-kv-value">
              {overview?.company.name ?? session?.companyId ?? '—'}
            </span>
          </div>

          <div className="settings-kv-item">
            <span className="settings-kv-label">对话式任务交办（Founder Desk）</span>
            <div>
              {session !== null ? (
                <Badge tone={session.canUseFounderDesk ? 'success' : 'warning'} size="sm" dot>
                  {session.canUseFounderDesk ? '已开通（可发起任务）' : '受限 / 只读访问'}
                </Badge>
              ) : (
                <span className="settings-kv-value">—</span>
              )}
            </div>
          </div>
        </div>

        <details style={{ marginTop: 'var(--ds-space-3)' }}>
          <summary className="settings-kv-label" style={{ cursor: 'pointer' }}>
            查看技术标识（账号与工作空间 ID）
          </summary>
          <div className="settings-kv-grid" style={{ marginTop: 'var(--ds-space-2)' }}>
            <div className="settings-kv-item">
              <span className="settings-kv-label">主体标识（Principal ID）</span>
              <span className="settings-kv-value settings-kv-value--mono">
                {session?.principalId ?? '—'}
              </span>
            </div>

            <div className="settings-kv-item">
              <span className="settings-kv-label">工作空间 ID</span>
              <span className="settings-kv-value settings-kv-value--mono">
                {overview?.company.companyId ?? session?.companyId ?? '—'}
              </span>
            </div>
          </div>
        </details>

        <p className="settings-note">
          个人身份、名称及工作空间隶属关系由租户管理员或服务端 CLI 统一维护，控制台中不支持直接编辑。
        </p>
      </section>

      {/* 2. 通知与静默偏好 (GET /api/attention/inbox & PUT /api/attention/preferences) */}
      <section className="settings-card" aria-labelledby="settings-notifications-title">
        <div className="settings-card-header">
          <div className="settings-card-heading">
            <div className="settings-card-title-row">
              <h3 id="settings-notifications-title" className="settings-card-title">
                通知与静默偏好
              </h3>
              {attentionInbox !== null ? (
                <Badge tone="neutral" size="sm">
                  策略 v{attentionInbox.preference.version}
                </Badge>
              ) : null}
            </div>
            <p className="settings-card-desc">
              控制不同优先级提醒的静默规则与摘要聚合窗口，设置实时同步至服务端。
            </p>
          </div>

          <Button
            variant="ghost"
            size="sm"
            loading={attentionLoading}
            onClick={() => void loadAttentionPreferences(true)}
          >
            刷新配置
          </Button>
        </div>

        {attentionLoading && attentionInbox === null ? (
          <LoadingState label="正在读取通知偏好配置…" rows={2} />
        ) : attentionLoadError !== null && attentionInbox === null ? (
          <ErrorState
            compact
            title={attentionForbidden ? '通知配置访问受限' : '读取通知偏好失败'}
            message={attentionLoadError}
            {...(!attentionForbidden
              ? {
                  onRetry: () => {
                    void loadAttentionPreferences(true);
                  },
                }
              : {})}
          />
        ) : (
          <form
            className="settings-form"
            onSubmit={(event) => void handleSaveAttentionPreferences(event)}
          >
            {attentionWriteBlockedReason !== null ? (
              <p className="settings-note settings-note--warning" role="status">
                {attentionWriteBlockedReason}
              </p>
            ) : null}

            {attentionLoadError !== null && attentionInbox !== null ? (
              <ErrorState
                compact
                title="刷新通知偏好失败"
                message={attentionLoadError}
                onRetry={() => {
                  void loadAttentionPreferences(true);
                }}
                retryLabel="重试加载"
              />
            ) : null}

            {attentionConflict && attentionSaveError === null ? (
              <p className="settings-note settings-note--warning" role="status">
                通知偏好版本已过期，请先点击「刷新配置」重新加载最新配置后再保存。
              </p>
            ) : null}

            {attentionSaveError !== null ? (
              <ErrorState
                compact
                title={attentionConflict ? '配置版本冲突' : '保存通知偏好失败'}
                message={attentionSaveError}
                {...(attentionConflict
                  ? {
                      onRetry: () => {
                        void loadAttentionPreferences(true);
                      },
                      retryLabel: '重新加载最新配置',
                    }
                  : { onDismiss: () => setAttentionSaveError(null) })}
              />
            ) : null}

            {attentionSuccess !== null ? (
              <div className="settings-success-banner" role="status">
                <span>{attentionSuccess}</span>
                <Button variant="ghost" size="sm" onClick={() => setAttentionSuccess(null)}>
                  关闭
                </Button>
              </div>
            ) : null}

            <div className="settings-priority-list">
              {/* P0 Locked Immune */}
              <div className="settings-priority-row settings-priority-row--locked">
                <div className="settings-priority-info">
                  <div className="settings-priority-title-row">
                    <span className="settings-priority-title">P0 · 紧急安全与止停告警</span>
                    <Badge tone="danger" size="sm">
                      不可静默（系统保护）
                    </Badge>
                  </div>
                  <span className="settings-priority-desc">
                    紧急暂停、资金安全及关键系统阻断提醒受保护，始终即时送达，不可关闭。
                  </span>
                </div>
                <label className="settings-toggle-label settings-toggle-label--disabled">
                  <input
                    type="checkbox"
                    className="settings-checkbox"
                    checked={false}
                    disabled
                    aria-label="P0 紧急告警不可静默"
                  />
                  <span>始终提醒</span>
                </label>
              </div>

              {/* P1 */}
              <div className="settings-priority-row">
                <div className="settings-priority-info">
                  <div className="settings-priority-title-row">
                    <span className="settings-priority-title">P1 · 重要审批与高优阻塞</span>
                    <Badge tone={silenceP1 ? 'neutral' : 'warning'} size="sm">
                      {silenceP1 ? '已静默' : '即时提醒'}
                    </Badge>
                  </div>
                  <span className="settings-priority-desc">
                    外部动作授权申请、重要任务阻塞或需要负责人及时介入的提醒。
                  </span>
                </div>
                <label className="settings-toggle-label">
                  <input
                    type="checkbox"
                    className="settings-checkbox"
                    checked={silenceP1}
                    disabled={!isGuardActive || attentionSaving || attentionConflict}
                    onChange={(event) => {
                      setSilenceP1(event.target.checked);
                      setAttentionDirty(true);
                      setAttentionSuccess(null);
                    }}
                  />
                  <span>静默此级别</span>
                </label>
              </div>

              {/* P2 */}
              <div className="settings-priority-row">
                <div className="settings-priority-info">
                  <div className="settings-priority-title-row">
                    <span className="settings-priority-title">P2 · 常规进展与验收通知</span>
                    <Badge tone={silenceP2 ? 'neutral' : 'info'} size="sm">
                      {silenceP2 ? '已静默' : '正常提醒'}
                    </Badge>
                  </div>
                  <span className="settings-priority-desc">
                    阶段交付成果待验收、常规澄清提问与任务状态变更通知。
                  </span>
                </div>
                <label className="settings-toggle-label">
                  <input
                    type="checkbox"
                    className="settings-checkbox"
                    checked={silenceP2}
                    disabled={!isGuardActive || attentionSaving || attentionConflict}
                    onChange={(event) => {
                      setSilenceP2(event.target.checked);
                      setAttentionDirty(true);
                      setAttentionSuccess(null);
                    }}
                  />
                  <span>静默此级别</span>
                </label>
              </div>

              {/* P3 */}
              <div className="settings-priority-row">
                <div className="settings-priority-info">
                  <div className="settings-priority-title-row">
                    <span className="settings-priority-title">P3 · 低优先级摘要信息</span>
                    <Badge tone={silenceP3 ? 'neutral' : 'success'} size="sm">
                      {silenceP3 ? '已静默' : '正常提醒'}
                    </Badge>
                  </div>
                  <span className="settings-priority-desc">
                    一般性周期简报、辅助建议与低紧迫度动态更新。
                  </span>
                </div>
                <label className="settings-toggle-label">
                  <input
                    type="checkbox"
                    className="settings-checkbox"
                    checked={silenceP3}
                    disabled={!isGuardActive || attentionSaving || attentionConflict}
                    onChange={(event) => {
                      setSilenceP3(event.target.checked);
                      setAttentionDirty(true);
                      setAttentionSuccess(null);
                    }}
                  />
                  <span>静默此级别</span>
                </label>
              </div>
            </div>

            <div className="settings-form-grid">
              <Input
                label="摘要合并窗口（秒）"
                type="number"
                min={0}
                step={60}
                value={digestWindowInput}
                disabled={!isGuardActive || attentionSaving || attentionConflict}
                hint="同类别非紧急通知将按该时间窗口合并汇总，0 表示不合并。"
                onChange={(event) => {
                  setDigestWindowInput(event.target.value);
                  setAttentionDirty(true);
                  setAttentionSuccess(null);
                }}
              />
            </div>

            <div className="settings-form-actions">
              <span className="settings-kv-label">
                {attentionInbox?.preference.updatedAtIso
                  ? `上次更新：${formatRelativeTime(attentionInbox.preference.updatedAtIso)}`
                  : '尚未自定义过静默策略'}
              </span>

              <div className="settings-form-actions-right">
                {attentionDirty && !attentionConflict ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={attentionSaving}
                    onClick={() => void loadAttentionPreferences(true)}
                  >
                    放弃修改
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={attentionSaving}
                  disabled={!isGuardActive || attentionSaving || attentionConflict}
                >
                  保存通知偏好
                </Button>
              </div>
            </div>
          </form>
        )}
      </section>

      {/* 3. 预算概览与并发配额 */}
      <section className="settings-card" aria-labelledby="settings-budget-quota-title">
        <div className="settings-card-header">
          <div className="settings-card-heading">
            <div className="settings-card-title-row">
              <h3 id="settings-budget-quota-title" className="settings-card-title">
                预算概览与并发配额
              </h3>
              {overview !== null ? (
                <Badge tone={overview.quota.overLimit ? 'danger' : 'success'} size="sm">
                  {overview.quota.overLimit ? '配额已达上限' : '配额运行正常'}
                </Badge>
              ) : null}
            </div>
            <p className="settings-card-desc">
              查看当前工作空间的资金预算账户、预算信封（只读），并调整 AI 团队并发执行配额。
            </p>
          </div>

          <Button
            variant="ghost"
            size="sm"
            loading={quotaRefreshInFlight || refreshing}
            disabled={quotaSaving}
            onClick={() => void handleRefreshQuota()}
          >
            刷新配额
          </Button>
        </div>

        {/* 3a. Budget Accounts & Envelopes (Read-only) */}
        <div className="settings-subsection">
          <div className="settings-subsection-title-row">
            <h4 className="settings-subsection-title">预算账户与信封（只读）</h4>
            <Badge tone="neutral" size="sm">
              {accounts.length} 个账户 · {envelopes.length} 个信封
            </Badge>
          </div>

          {overview === null && guardState === 'loading' ? (
            <LoadingState label="正在加载预算概览…" rows={2} />
          ) : accounts.length === 0 && envelopes.length === 0 ? (
            <EmptyState
              compact
              title="暂无预算账户数据"
              description="当前工作空间尚未配置预算账户或预算信封，或当前账号缺少查看权限。"
            />
          ) : (
            <>
              {accounts.length > 0 ? (
                <div className="settings-budget-grid">
                  {accounts.map((account) => {
                    const allocPercent = computeBudgetAllocationPercent(account);
                    return (
                      <div key={account.accountId} className="settings-budget-card">
                        <div className="settings-budget-head">
                          <span className="settings-budget-name" title={account.name}>
                            {account.name}
                          </span>
                          <Badge tone={account.frozen ? 'danger' : 'success'} size="sm" dot>
                            {account.frozen ? '已冻结' : account.currency}
                          </Badge>
                        </div>

                        <div className="settings-budget-metrics">
                          <div className="settings-budget-metric">
                            <span className="settings-budget-metric-label">总额度</span>
                            <span
                              className="settings-budget-metric-value"
                              title={formatMicroUsdString(account.totalCapMicroUsd)}
                            >
                              {formatFriendlyUsd(account.totalCapMicroUsd)}
                            </span>
                          </div>
                          <div className="settings-budget-metric">
                            <span className="settings-budget-metric-label">已分配</span>
                            <span
                              className="settings-budget-metric-value"
                              title={formatMicroUsdString(account.allocatedMicroUsd)}
                            >
                              {formatFriendlyUsd(account.allocatedMicroUsd)}
                            </span>
                          </div>
                          <div className="settings-budget-metric">
                            <span className="settings-budget-metric-label">可用余额</span>
                            <span
                              className="settings-budget-metric-value"
                              title={formatMicroUsdString(account.availableMicroUsd)}
                            >
                              {formatFriendlyUsd(account.availableMicroUsd)}
                            </span>
                          </div>
                        </div>

                        {allocPercent !== null ? (
                          <Progress
                            value={allocPercent}
                            label="额度分配占比"
                            tone={account.frozen ? 'danger' : allocPercent >= 90 ? 'warning' : 'primary'}
                            size="sm"
                          />
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {envelopes.length > 0 ? (
                <div className="settings-envelope-list" aria-label="预算信封列表">
                  {envelopes.map((envelope) => {
                    const label =
                      envelope.label !== null && envelope.label.trim().length > 0
                        ? envelope.label.trim()
                        : `预算信封 ${envelope.envelopeId.slice(0, 8)}`;
                    const statusBadge = envelope.closed
                      ? { label: '已关闭', tone: 'neutral' as const }
                      : envelope.frozen
                        ? { label: '已冻结', tone: 'danger' as const }
                        : { label: '活跃', tone: 'success' as const };
                    return (
                      <div key={envelope.envelopeId} className="settings-envelope-row">
                        <div className="settings-envelope-main">
                          <span className="settings-envelope-title">{label}</span>
                          <Badge tone={statusBadge.tone} size="sm">
                            {statusBadge.label}
                          </Badge>
                        </div>
                        <div className="settings-envelope-amounts">
                          <span title={formatMicroUsdString(envelope.capMicroUsd)}>
                            上限 {formatFriendlyUsd(envelope.capMicroUsd)}
                          </span>
                          <span title={formatMicroUsdString(envelope.actualMicroUsd)}>
                            已消耗 {formatFriendlyUsd(envelope.actualMicroUsd)}
                          </span>
                          <span title={formatMicroUsdString(envelope.heldMicroUsd)}>
                            预占 {formatFriendlyUsd(envelope.heldMicroUsd)}
                          </span>
                          <span title={formatMicroUsdString(envelope.freeMicroUsd)}>
                            剩余 {formatFriendlyUsd(envelope.freeMicroUsd)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </>
          )}

          <p className="settings-note">
            预算充值、冻结解冻与信封划拨属于财务治理操作，请在「AI 运维空间」或财务 CLI 中执行。
          </p>
        </div>

        {/* 3b. Concurrency Quota Form (Editable via PUT /api/quota with CAS expectedVersion) */}
        <div className="settings-subsection">
          <div className="settings-subsection-title-row">
            <h4 className="settings-subsection-title">并发配额策略</h4>
            {overview !== null ? (
              <Badge tone="neutral" size="sm">
                版本 v{overview.quota.version}
              </Badge>
            ) : null}
          </div>

          {overview !== null ? (
            <div className="settings-quota-usage">
              <div className="settings-quota-stat">
                <span className="settings-quota-stat-label">运行中智能体 / 上限</span>
                <span className="settings-quota-stat-value">
                  {overview.quota.runningDistinctAgents} / {overview.quota.maxAgents}
                </span>
              </div>
              <div className="settings-quota-stat">
                <span className="settings-quota-stat-label">已占用请求槽位 / 上限</span>
                <span className="settings-quota-stat-value">
                  {overview.quota.occupiedSlots} / {overview.quota.maxRequests}
                </span>
              </div>
              <div className="settings-quota-stat">
                <span className="settings-quota-stat-label">当前排队数 / 上限</span>
                <span className="settings-quota-stat-value">
                  {overview.quota.queuedCount} / {overview.quota.maxQueued}
                </span>
              </div>
            </div>
          ) : null}

          {quotaWriteBlockedReason !== null ? (
            <p className="settings-note settings-note--warning" role="status">
              {quotaWriteBlockedReason}
            </p>
          ) : null}

          {quotaError !== null ? (
            <ErrorState
              compact
              title={quotaConflict ? '配额版本冲突' : '保存并发配额失败'}
              message={quotaError}
              {...(quotaConflict
                ? {
                    onRetry: () => {
                      void handleRefreshQuota();
                    },
                    retryLabel: '刷新最新配额',
                  }
                : { onDismiss: () => setQuotaError(null) })}
            />
          ) : null}

          {quotaConflict && quotaError === null ? (
            <p className="settings-note settings-note--warning" role="status">
              并发配额版本已过期，请先点击「刷新配额」同步最新版本后再提交。
            </p>
          ) : null}

          {quotaSuccess !== null ? (
            <div className="settings-success-banner" role="status">
              <span>{quotaSuccess}</span>
              <Button variant="ghost" size="sm" onClick={() => setQuotaSuccess(null)}>
                关闭
              </Button>
            </div>
          ) : null}

          <form className="settings-form" onSubmit={(event) => void handleSaveQuota(event)}>
            <div className="settings-form-grid">
              <Input
                label="最大并行智能体数（maxAgents）"
                type="number"
                min={0}
                step={1}
                required
                value={maxAgentsInput}
                disabled={isQuotaFormDisabled}
                onChange={(event) => {
                  setMaxAgentsInput(event.target.value);
                  setQuotaDirty(true);
                  setQuotaSuccess(null);
                }}
              />
              <Input
                label="最大并发请求槽位（maxRequests）"
                type="number"
                min={0}
                step={1}
                required
                value={maxRequestsInput}
                disabled={isQuotaFormDisabled}
                onChange={(event) => {
                  setMaxRequestsInput(event.target.value);
                  setQuotaDirty(true);
                  setQuotaSuccess(null);
                }}
              />
              <Input
                label="最大排队请求数（maxQueued）"
                type="number"
                min={0}
                step={1}
                required
                value={maxQueuedInput}
                disabled={isQuotaFormDisabled}
                onChange={(event) => {
                  setMaxQueuedInput(event.target.value);
                  setQuotaDirty(true);
                  setQuotaSuccess(null);
                }}
              />
              <Input
                label="最大排队等待时长 / 毫秒（maxWaitMs）"
                type="number"
                min={0}
                step={1000}
                required
                value={maxWaitMsInput}
                disabled={isQuotaFormDisabled}
                onChange={(event) => {
                  setMaxWaitMsInput(event.target.value);
                  setQuotaDirty(true);
                  setQuotaSuccess(null);
                }}
              />
            </div>

            <div className="settings-form-actions">
              <span className="settings-kv-label">
                修改提交将携带乐观锁版本校验（CAS），防止多人并发覆盖。
              </span>

              <div className="settings-form-actions-right">
                {quotaDirty && !quotaConflict && overview !== null ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={quotaSaving}
                    onClick={() => {
                      setQuotaDirty(false);
                      setQuotaError(null);
                      setQuotaConflict(false);
                      setMaxAgentsInput(String(overview.quota.maxAgents));
                      setMaxRequestsInput(String(overview.quota.maxRequests));
                      setMaxQueuedInput(String(overview.quota.maxQueued));
                      setMaxWaitMsInput(String(overview.quota.maxWaitMs));
                      setQuotaBaseVersion(overview.quota.version);
                    }}
                  >
                    重置改动
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={quotaSaving}
                  disabled={isQuotaFormDisabled}
                >
                  更新并发配额
                </Button>
              </div>
            </div>
          </form>
        </div>
      </section>

      {/* 4. 本地工作区偏好 (Explicitly labeled local-only) */}
      <section className="settings-card" aria-labelledby="settings-local-prefs-title">
        <div className="settings-card-header">
          <div className="settings-card-heading">
            <div className="settings-card-title-row">
              <h3 id="settings-local-prefs-title" className="settings-card-title">
                本地工作区偏好
              </h3>
              <Badge tone="info" size="sm">
                仅保存于当前浏览器
              </Badge>
            </div>
            <p className="settings-card-desc">
              以下界面外观与常用交互习惯仅存储在当前浏览器的本地缓存中，不会同步至其他设备或影响团队其他成员。
            </p>
          </div>
        </div>

        <div>
          <div className="settings-pref-row">
            <div className="settings-pref-copy">
              <span className="settings-pref-title">界面外观主题</span>
              <span className="settings-pref-desc">切换浅色（默认）或深色企业视觉主题。</span>
            </div>
            <div className="settings-segmented" role="group" aria-label="界面外观主题">
              {THEME_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`settings-segmented-btn${theme === opt.value ? ' settings-segmented-btn--active' : ''}`}
                  aria-pressed={theme === opt.value}
                  onClick={() => setTheme(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-pref-row">
            <div className="settings-pref-copy">
              <span className="settings-pref-title">默认登录首页</span>
              <span className="settings-pref-desc">重新进入控制台时默认打开的工作空间页面。</span>
            </div>
            <div className="settings-segmented" role="group" aria-label="默认登录首页">
              {LANDING_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`settings-segmented-btn${defaultLanding === opt.value ? ' settings-segmented-btn--active' : ''}`}
                  aria-pressed={defaultLanding === opt.value}
                  onClick={() => setDefaultLanding(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-pref-row">
            <div className="settings-pref-copy">
              <span className="settings-pref-title">默认任务执行强度</span>
              <span className="settings-pref-desc">
                新建需求时默认选中的分析深度与步骤拆解强度，发送前仍可按需调整。
              </span>
            </div>
            <div className="settings-segmented" role="group" aria-label="默认任务执行强度">
              {INTENSITY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`settings-segmented-btn${defaultIntensity === opt.value ? ' settings-segmented-btn--active' : ''}`}
                  aria-pressed={defaultIntensity === opt.value}
                  onClick={() => setDefaultIntensity(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* 5. AI 工作授权说明 (Read-only policy summary) */}
      <section className="settings-card" aria-labelledby="settings-auth-policy-title">
        <div className="settings-card-header">
          <div className="settings-card-heading">
            <div className="settings-card-title-row">
              <h3 id="settings-auth-policy-title" className="settings-card-title">
                AI 工作授权说明
              </h3>
              <Badge tone="neutral" size="sm">
                治理策略
              </Badge>
            </div>
            <p className="settings-card-desc">
              了解 AI 团队执行外部受控操作时的安全护栏与审批职责边界。
            </p>
          </div>
        </div>

        <ul className="settings-policy-list">
          <li>
            <strong>高风险动作须显式核验批准：</strong>
            涉及对外付款、发送外部邮件、公开发布或不可逆变更的动作，均会暂停并进入「待我审批」，审批人须展开完整业务条款核对无误后方可放行。
          </li>
          <li>
            <strong>职责分离原则（SoD）：</strong>
            为防止越权与单点失误，受控操作的发起人不可自行批准该操作，须由具备{' '}
            <code>action.approve</code> 权限的其他人工负责人完成审核。
          </li>
          <li>
            <strong>服务凭证保护限制：</strong>
            服务凭证（Service Principal）在控制台中无法执行一键审批，高风险审批必须由人工负责人登录核验。
          </li>
        </ul>

        <div className="settings-action-row">
          <Button
            variant="primary"
            size="sm"
            onClick={() => navigate({ space: 'workspace', page: 'approvals' })}
          >
            前往「待我审批」
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => navigate({ space: 'ops', category: 'governance' })}
          >
            前往 AI 运维治理中心
          </Button>
        </div>

        <p className="settings-note">
          角色权限分配（RBAC）与审批策略规则由管理员在「AI 运维空间」或服务端 CLI 统一治理。
        </p>
      </section>

      {/* 6. 账户与连接安全 */}
      <section className="settings-card" aria-labelledby="settings-security-title">
        <div className="settings-card-header">
          <div className="settings-card-heading">
            <div className="settings-card-title-row">
              <h3 id="settings-security-title" className="settings-card-title">
                账户与连接安全
              </h3>
              <StatusIndicator label="当前会话有效" tone="success" size="sm" />
            </div>
            <p className="settings-card-desc">
              管理当前浏览器的访问令牌会话状态与本地凭证清理。
            </p>
          </div>
        </div>

        <p className="settings-note settings-note--info">
          当前访问令牌仅保存在此浏览器标签页的 <code>sessionStorage</code> 中，不会写入持久化存储。访问令牌的签发、轮换与吊销仅支持通过服务端 CLI 执行。
        </p>

        <div className="settings-security-row">
          <div className="settings-security-copy">
            <span className="settings-security-title">退出当前工作空间</span>
            <span className="settings-security-desc">
              立即断开与工作空间的连接，并清除当前标签页保存的访问令牌及临时草稿缓存。
            </span>
          </div>
          <Button variant="danger" size="sm" onClick={() => setSignOutOpen(true)}>
            退出登录并清除本地凭证
          </Button>
        </div>
      </section>

      <ConfirmDialog
        open={signOutOpen}
        onClose={() => setSignOutOpen(false)}
        onConfirm={() => {
          setSignOutOpen(false);
          disconnect();
        }}
        title="确认退出登录并清除本地凭证？"
        description="执行后将立即清除当前浏览器标签页中保存的访问令牌与会话缓存，并返回登录页面。"
        confirmLabel="退出并清除凭证"
        cancelLabel="取消"
        tone="danger"
      />
    </div>
  );
}
