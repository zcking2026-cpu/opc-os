import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { OpcApiError, rearmCompanyApi, stopCompanyApi } from '../api';
import { isUnauthorizedApiError, useAuth } from '../app/providers/AuthProvider';
import { useTheme } from '../app/providers/ThemeProvider';
import { useWorkspaceData, type GuardState } from '../app/providers/WorkspaceDataProvider';
import {
  serializeHashRoute,
  useRouter,
  type AppRoute,
  type OpsCategory,
  type OpsRoute,
} from '../app/router';
import type { SemanticTone } from '../design-system/colors';
import {
  AgentAvatar,
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  Drawer,
  Dropdown,
  ErrorState,
  IconButton,
  Input,
  StatusIndicator,
  type DropdownItem,
} from '../design-system/components';
import { formatRelativeTime } from '../design-system/status/status-map';
import './ops-layout.css';

export interface OpsRefreshContextValue {
  readonly opsRefreshSeq: number;
  readonly triggerOpsRefresh: () => void;
}

export const OpsRefreshContext = createContext<OpsRefreshContextValue>({
  opsRefreshSeq: 0,
  triggerOpsRefresh: () => undefined,
});

export function useOpsRefresh(): OpsRefreshContextValue {
  return useContext(OpsRefreshContext);
}

export interface OperationsLayoutProps {
  readonly children: ReactNode;
  readonly className?: string | undefined;
}

type PrimaryOpsCategory = Exclude<OpsCategory, 'design-system'>;

interface OpsNavItem {
  readonly category: PrimaryOpsCategory;
  readonly label: string;
  readonly route: OpsRoute;
  readonly icon: ReactNode;
}

const OPS_NAV_ITEMS: readonly OpsNavItem[] = [
  {
    category: 'agents',
    label: 'Agent & Organization',
    route: { space: 'ops', category: 'agents' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <circle cx="9" cy="4.2" r="2.2" />
        <circle cx="4.2" cy="13.2" r="2" />
        <circle cx="13.8" cy="13.2" r="2" />
        <path d="M9 6.4V9.5M9 9.5H4.2v1.7M9 9.5h4.8v1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    category: 'capabilities',
    label: 'Capabilities & MCP',
    route: { space: 'ops', category: 'capabilities' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M7.5 3.5h3v2.2a1.8 1.8 0 0 1 1.8 1.8h2.2v3h-2.2a1.8 1.8 0 0 1-1.8 1.8v2.2h-3v-2.2a1.8 1.8 0 0 1-1.8-1.8H3.5v-3h2.2a1.8 1.8 0 0 1 1.8-1.8V3.5Z" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    category: 'models',
    label: 'Models & Routing',
    route: { space: 'ops', category: 'models' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M3 5h5.5L11 9l-2.5 4H3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M11 9h4M13.2 7l2 2-2 2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    category: 'memory',
    label: 'Memory & Knowledge',
    route: { space: 'ops', category: 'memory' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <ellipse cx="9" cy="4.6" rx="5.5" ry="2.2" />
        <path d="M3.5 4.6v4.4c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2V4.6" />
        <path d="M3.5 9v4.4c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2V9" />
      </svg>
    ),
  },
  {
    category: 'execution',
    label: 'Execution & Runtime',
    route: { space: 'ops', category: 'execution' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <rect x="2.6" y="3" width="12.8" height="12" rx="2" />
        <path d="M5.6 7.4 7.8 9.2 5.6 11M9.5 11h3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    category: 'governance',
    label: 'Governance & Security',
    route: { space: 'ops', category: 'governance' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M9 2.4 14.5 4.8v4c0 3.3-2.3 5.7-5.5 6.8C5.8 14.5 3.5 12.1 3.5 8.8v-4L9 2.4Z" strokeLinejoin="round" />
        <path d="m6.6 9 1.7 1.7 3.2-3.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    category: 'evolution',
    label: 'Evolution Lab',
    route: { space: 'ops', category: 'evolution' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M7 3h4M8 3v4.1L4.4 13.4A1.5 1.5 0 0 0 5.7 15.5h6.6a1.5 1.5 0 0 0 1.3-2.1L10 7.1V3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    category: 'system',
    label: 'System Operations',
    route: { space: 'ops', category: 'system' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <rect x="2.6" y="3" width="12.8" height="4.8" rx="1.2" />
        <rect x="2.6" y="10.2" width="12.8" height="4.8" rx="1.2" />
        <circle cx="5.4" cy="5.4" r="0.8" fill="currentColor" stroke="none" />
        <circle cx="5.4" cy="12.6" r="0.8" fill="currentColor" stroke="none" />
      </svg>
    ),
  },
];

function renderOpsBrandIcon(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <rect x="2.2" y="2.6" width="13.6" height="5" rx="1.4" fill="currentColor" />
      <rect x="2.2" y="10.4" width="13.6" height="5" rx="1.4" fill="currentColor" opacity="0.72" />
    </svg>
  );
}

function resolveGuardPill(
  guardState: GuardState,
  guardStale: boolean,
): {
  readonly label: 'ACTIVE' | 'STOPPED' | 'SYNCING' | 'ERROR';
  readonly tone: SemanticTone;
  readonly pulse: boolean;
  readonly mod: 'active' | 'stopped' | 'syncing' | 'error';
} {
  if (guardState === 'stopped') {
    return { label: 'STOPPED', tone: 'danger', pulse: false, mod: 'stopped' };
  }
  if (guardState === 'error') {
    return { label: 'ERROR', tone: 'danger', pulse: false, mod: 'error' };
  }
  if (guardState === 'loading' || guardStale) {
    return { label: 'SYNCING', tone: 'info', pulse: true, mod: 'syncing' };
  }
  return { label: 'ACTIVE', tone: 'success', pulse: true, mod: 'active' };
}

function isConflictOrStoppedError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 409 || err.code === 'CONFLICT_CAS' || err.code === 'COMPANY_STOPPED')
  );
}

interface CapturedRearmEpochs {
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
}

function formatKillSwitchError(err: unknown): { readonly title: string; readonly message: string } {
  if (err instanceof OpcApiError) {
    if (err.status === 409 || err.code === 'CONFLICT_CAS') {
      return {
        title: `CAS Conflict (${err.code})`,
        message: `${err.message} Guard epochs have been refreshed; review the latest stopEpoch / recoveryEpoch before retrying.`,
      };
    }
    if (err.status === 403 || err.code === 'FORBIDDEN') {
      return {
        title: `Permission Denied (${err.code})`,
        message: err.message,
      };
    }
    return {
      title: `${err.code} (HTTP ${err.status})`,
      message: err.message,
    };
  }
  return {
    title: 'Guard Operation Failed',
    message: err instanceof Error ? err.message : 'Unable to reach server. Please retry.',
  };
}

export function OperationsLayout({ children, className }: OperationsLayoutProps) {
  const { token, session, sessionGen, disconnect, handleUnauthorized, getLiveSessionGen } =
    useAuth();
  const { theme, toggleTheme } = useTheme();
  const {
    overview,
    approvals,
    guardState,
    guardStale,
    stopEpoch,
    recoveryEpoch,
    coreError,
    coreForbidden,
    lastRefreshedAt,
    refreshing,
    refreshCore,
    markGuardStale,
    applyGuardUpdate,
  } = useWorkspaceData();
  const { route, navigate } = useRouter();

  const [opsRefreshSeq, setOpsRefreshSeq] = useState<number>(0);
  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = useState<boolean>(false);

  // Stop & Rearm modal state
  const [controlModal, setControlModal] = useState<'stop' | 'rearm' | null>(null);
  const [capturedRearmEpochs, setCapturedRearmEpochs] = useState<CapturedRearmEpochs | null>(null);
  const [stopReason, setStopReason] = useState<string>(
    'Emergency stop initiated via Founder Console v1.3',
  );
  const [rearmApprovalRef, setRearmApprovalRef] = useState<string>('');
  const [rearmInventoryRef, setRearmInventoryRef] = useState<string>('');
  const [guardActionBusy, setGuardActionBusy] = useState<boolean>(false);
  const [guardModalError, setGuardModalError] = useState<{
    readonly title: string;
    readonly message: string;
  } | null>(null);
  const [guardBannerNotice, setGuardBannerNotice] = useState<{
    readonly tone: 'info' | 'warning' | 'danger';
    readonly title: string;
    readonly message: string;
  } | null>(null);

  // Reset modal state on session change / logout
  useEffect(() => {
    setControlModal(null);
    setCapturedRearmEpochs(null);
    setGuardModalError(null);
    setGuardBannerNotice(null);
    setGuardActionBusy(false);
    setRearmApprovalRef('');
    setRearmInventoryRef('');
  }, [sessionGen]);

  // Invalidate open Rearm confirmation immediately if live guard state or epochs change
  useEffect(() => {
    if (controlModal !== 'rearm') {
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
      setControlModal(null);
      setCapturedRearmEpochs(null);
      setRearmApprovalRef('');
      setRearmInventoryRef('');
      setGuardModalError(null);
      setGuardBannerNotice({
        tone: 'warning',
        title: 'REARM INVALIDATED',
        message: '公司安全纪元已变更（或已恢复运行），原恢复确认已失效，请重新核对后再次打开恢复确认。',
      });
    }
  }, [controlModal, guardState, stopEpoch, recoveryEpoch, capturedRearmEpochs]);

  const triggerOpsRefresh = useCallback(() => {
    setOpsRefreshSeq((prev) => prev + 1);
  }, []);

  const opsRefreshValue = useMemo<OpsRefreshContextValue>(
    () => ({
      opsRefreshSeq,
      triggerOpsRefresh,
    }),
    [opsRefreshSeq, triggerOpsRefresh],
  );

  const handleGlobalRefresh = useCallback(() => {
    const reqGen = getLiveSessionGen();
    void refreshCore(reqGen);
    triggerOpsRefresh();
  }, [getLiveSessionGen, refreshCore, triggerOpsRefresh]);

  const activeCategory: OpsCategory | null = route.space === 'ops' ? route.category : null;
  const guardPill = resolveGuardPill(guardState, guardStale);
  const companyName = overview?.company.name?.trim() || session?.companyId || 'OPC OS';
  const principalName = session?.principalName?.trim() || 'Operator';
  const principalKind = session?.kind ?? 'human';
  const eventSeqDisplay = overview?.guard.eventSeq ?? '—';
  const epochsLoaded = stopEpoch !== null && recoveryEpoch !== null;

  const handleNavClick = (event: MouseEvent<HTMLAnchorElement>, target: AppRoute) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    setMobileMenuOpen(false);
    navigate(target);
  };

  const openStopModal = () => {
    setGuardModalError(null);
    setGuardBannerNotice(null);
    setControlModal('stop');
  };

  const closeRearmModal = () => {
    setControlModal(null);
    setCapturedRearmEpochs(null);
    setRearmApprovalRef('');
    setRearmInventoryRef('');
    setGuardModalError(null);
  };

  const openRearmModal = () => {
    if (
      guardState !== 'stopped' ||
      guardStale ||
      stopEpoch === null ||
      recoveryEpoch === null
    ) {
      setGuardBannerNotice({
        tone: 'warning',
        title: 'GUARD NOT READY',
        message:
          'Company must be STOPPED with fresh stopEpoch and recoveryEpoch before opening Rearm confirmation.',
      });
      return;
    }
    setCapturedRearmEpochs({ stopEpoch, recoveryEpoch });
    setGuardModalError(null);
    setGuardBannerNotice(null);
    setControlModal('rearm');
  };

  const handleStopConfirm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (guardState !== 'active' || guardStale) {
      setGuardModalError({
        title: 'Guard State Changed',
        message: 'Company must be in fresh ACTIVE state to execute Emergency Stop.',
      });
      return;
    }
    const trimmedReason = stopReason.trim();
    if (trimmedReason.length === 0) {
      setGuardModalError({
        title: 'Validation Error',
        message: 'Stop reason is required before executing Emergency Stop.',
      });
      return;
    }
    if (token.length === 0) {
      return;
    }

    const reqGen = getLiveSessionGen();

    setGuardActionBusy(true);
    setGuardModalError(null);

    try {
      const res = await stopCompanyApi(token, trimmedReason);
      if (getLiveSessionGen() !== reqGen) {
        return;
      }
      setControlModal(null);
      setGuardModalError(null);
      const applied = applyGuardUpdate(
        {
          stopped: res.stopped,
          stopEpoch: res.stopEpoch,
          recoveryEpoch: res.recoveryEpoch,
        },
        reqGen,
      );
      if (applied) {
        setGuardBannerNotice(null);
        await refreshCore(reqGen);
        if (getLiveSessionGen() === reqGen) {
          triggerOpsRefresh();
        }
      } else {
        setGuardBannerNotice({
          tone: 'info',
          title: 'GUARD STATE SYNCING',
          message: '检测到更新的守卫纪元，正在同步最新公司状态…',
        });
        triggerOpsRefresh();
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
        setControlModal(null);
        setGuardModalError(null);
        const formatted = formatKillSwitchError(err);
        setGuardBannerNotice({
          tone: 'warning',
          title: formatted.title,
          message: formatted.message,
        });
        return;
      }
      setGuardModalError(formatKillSwitchError(err));
    } finally {
      if (getLiveSessionGen() === reqGen) {
        setGuardActionBusy(false);
      }
    }
  };

  const handleRearmConfirm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      capturedRearmEpochs === null ||
      guardState !== 'stopped' ||
      stopEpoch === null ||
      recoveryEpoch === null ||
      stopEpoch !== capturedRearmEpochs.stopEpoch ||
      recoveryEpoch !== capturedRearmEpochs.recoveryEpoch
    ) {
      closeRearmModal();
      setGuardBannerNotice({
        tone: 'warning',
        title: 'REARM INVALIDATED',
        message: '公司安全纪元已变更（或已恢复运行），原恢复确认已失效，请重新核对后再次打开恢复确认。',
      });
      return;
    }
    if (guardStale) {
      setGuardModalError({
        title: 'Guard Epochs Not Ready',
        message:
          'Company must be STOPPED with fresh stopEpoch and recoveryEpoch before rearming. Please wait for sync or click Refresh.',
      });
      return;
    }
    const trimmedApproval = rearmApprovalRef.trim();
    if (trimmedApproval.length === 0) {
      setGuardModalError({
        title: 'Validation Error',
        message: 'Approval reference is required to rearm the company.',
      });
      return;
    }
    if (token.length === 0) {
      return;
    }

    const reqGen = getLiveSessionGen();
    const expectedStopEpoch = capturedRearmEpochs.stopEpoch;
    const expectedRecoveryEpoch = capturedRearmEpochs.recoveryEpoch;
    const trimmedInventory = rearmInventoryRef.trim();

    setGuardActionBusy(true);
    setGuardModalError(null);

    try {
      const res = await rearmCompanyApi(token, expectedStopEpoch, trimmedApproval, {
        expectedRecoveryEpoch,
        ...(trimmedInventory.length > 0 ? { reconciliationInventoryRef: trimmedInventory } : {}),
      });
      if (getLiveSessionGen() !== reqGen) {
        return;
      }
      closeRearmModal();
      const applied = applyGuardUpdate(
        {
          stopped: res.stopped,
          stopEpoch: res.stopEpoch,
          recoveryEpoch: res.recoveryEpoch,
        },
        reqGen,
      );
      if (applied) {
        setGuardBannerNotice(null);
        await refreshCore(reqGen);
        if (getLiveSessionGen() === reqGen) {
          triggerOpsRefresh();
        }
      } else {
        setGuardBannerNotice({
          tone: 'info',
          title: 'GUARD STATE SYNCING',
          message: '检测到更新的守卫纪元，正在同步最新公司状态…',
        });
        triggerOpsRefresh();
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
        closeRearmModal();
        const codeTag = err instanceof OpcApiError ? `${err.code} / HTTP ${err.status}` : '409';
        setGuardBannerNotice({
          tone: 'warning',
          title: 'REARM CONFIRMATION EXPIRED',
          message: `恢复确认已失效（${codeTag}）：公司安全纪元已变更或状态冲突，正在重新同步最新纪元，请重新核对后再次打开恢复确认。`,
        });
        return;
      }
      setGuardModalError(formatKillSwitchError(err));
    } finally {
      if (getLiveSessionGen() === reqGen) {
        setGuardActionBusy(false);
      }
    }
  };

  const profileMenuItems = useMemo<readonly DropdownItem[]>(
    () => [
      {
        id: 'identity',
        label: principalName,
        description: `${principalKind} · ${session?.companyId ?? companyName}`,
        disabled: true,
        onSelect: () => undefined,
      },
      {
        id: 'workspace-home',
        label: '返回用户工作台',
        description: 'Switch back to User Workspace',
        onSelect: () => navigate({ space: 'workspace', page: 'home' }),
      },
      {
        id: 'disconnect',
        label: 'Disconnect',
        description: 'Clear local Bearer session token',
        danger: true,
        onSelect: () => setDisconnectConfirmOpen(true),
      },
    ],
    [companyName, navigate, principalKind, principalName, session?.companyId],
  );

  const renderCategoryLinks = () =>
    OPS_NAV_ITEMS.map((item) => {
      const isActive = activeCategory === item.category;
      const showApprovalsCount = item.category === 'governance' && approvals.length > 0;
      return (
        <a
          key={item.category}
          href={serializeHashRoute(item.route)}
          className={`ops-nav-item${isActive ? ' ops-nav-item--active' : ''}`}
          {...(isActive ? { 'aria-current': 'page' as const } : {})}
          onClick={(event) => handleNavClick(event, item.route)}
        >
          <span className="ops-nav-item-main">
            <span className="ops-nav-item-icon">{item.icon}</span>
            <span className="ops-nav-item-label">{item.label}</span>
          </span>
          {showApprovalsCount ? (
            <Badge tone="warning" size="sm">
              {approvals.length > 99 ? '99+' : approvals.length}
            </Badge>
          ) : null}
        </a>
      );
    });

  const renderSidebarFooter = () => {
    const isDesignSystemActive = activeCategory === 'design-system';
    const designSystemRoute: OpsRoute = { space: 'ops', category: 'design-system' };
    const homeRoute: AppRoute = { space: 'workspace', page: 'home' };

    return (
      <>
        <a
          href={serializeHashRoute(designSystemRoute)}
          className={`ops-footer-btn${isDesignSystemActive ? ' ops-footer-btn--active' : ''}`}
          {...(isDesignSystemActive ? { 'aria-current': 'page' as const } : {})}
          onClick={(event) => handleNavClick(event, designSystemRoute)}
        >
          <span className="ops-footer-btn-left">
            <svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <rect x="2.5" y="2.5" width="5.5" height="5.5" rx="1.2" />
              <rect x="10" y="2.5" width="5.5" height="5.5" rx="1.2" />
              <rect x="2.5" y="10" width="5.5" height="5.5" rx="1.2" />
              <circle cx="12.75" cy="12.75" r="2.75" />
            </svg>
            <span>Design System</span>
          </span>
        </a>

        <button
          type="button"
          className="ops-footer-btn"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? 'Switch to Light theme' : 'Switch to Dark theme'}
        >
          <span className="ops-footer-btn-left">
            {theme === 'dark' ? (
              <svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <circle cx="9" cy="9" r="3.2" />
                <path d="M9 2v1.6M9 14.4V16M2 9h1.6M14.4 9H16M4.1 4.1l1.1 1.1M12.8 12.8l1.1 1.1M13.9 4.1l-1.1 1.1M5.2 12.8l-1.1 1.1" strokeLinecap="round" />
              </svg>
            ) : (
              <svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <path d="M14.2 11.4A5.8 5.8 0 0 1 6.6 3.8a6 6 0 1 0 7.6 7.6Z" strokeLinejoin="round" />
              </svg>
            )}
            <span>{theme === 'dark' ? 'Light Theme' : 'Dark Theme'}</span>
          </span>
        </button>

        <a
          href={serializeHashRoute(homeRoute)}
          className="ops-footer-btn ops-footer-btn--return"
          onClick={(event) => handleNavClick(event, homeRoute)}
        >
          <span className="ops-footer-btn-left">
            <svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <path d="M11 4.2 6.2 9l4.8 4.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>返回用户工作台</span>
          </span>
        </a>
      </>
    );
  };

  const shellClasses = ['ops-shell', className?.trim() ?? ''].filter(Boolean).join(' ');

  return (
    <OpsRefreshContext.Provider value={opsRefreshValue}>
      <div className={shellClasses}>
        {/* Desktop Fixed Operations Sidebar (256px) */}
        <aside className="ops-sidebar" aria-label="AI Operations Navigation">
          <div className="ops-sidebar-header">
            <div className="ops-sidebar-brand-row">
              <span className="ops-brand-mark">{renderOpsBrandIcon()}</span>
              <div className="ops-brand-text">
                <span className="ops-brand-name">OPC OS</span>
                <span className="ops-brand-caption">AI Operations Console</span>
              </div>
            </div>
            <div className="ops-mode-banner" title="AI Operations · Founder Console v1.3">
              <span className="ops-mode-dot" aria-hidden="true" />
              <span className="ops-mode-banner-text">AI Operations · Founder Console v1.3</span>
            </div>
          </div>

          <nav className="ops-sidebar-nav" aria-label="Operations Categories">
            <div className="ops-nav-section-label">Operations</div>
            {renderCategoryLinks()}
          </nav>

          <div className="ops-sidebar-footer">{renderSidebarFooter()}</div>
        </aside>

        {/* Tablet & Mobile Slide-Out Drawer (<= 1024px) */}
        <Drawer
          open={mobileMenuOpen}
          onClose={() => setMobileMenuOpen(false)}
          title="OPC OS · AI Operations"
          subtitle="Founder Console v1.3"
          side="left"
          width="sm"
        >
          <div className="ops-drawer-wrap">
            <div className="ops-drawer-top">
              <div className="ops-mode-banner">
                <span className="ops-mode-dot" aria-hidden="true" />
                <span className="ops-mode-banner-text">AI Operations · Founder Console v1.3</span>
              </div>

              <div className="ops-drawer-epoch-meta">
                <span>stopEpoch: {stopEpoch ?? '—'}</span>
                <span>recoveryEpoch: {recoveryEpoch ?? '—'}</span>
                <span>eventSeq: {eventSeqDisplay}</span>
              </div>

              <nav className="ops-drawer-nav-list" aria-label="Mobile Operations Categories">
                {renderCategoryLinks()}
              </nav>
            </div>

            <div className="ops-drawer-footer">{renderSidebarFooter()}</div>
          </div>
        </Drawer>

        {/* Main Operations Frame */}
        <div className="ops-main-frame">
          <header className="ops-topbar">
            <div className="ops-topbar-left">
              <div className="ops-topbar-menu-btn">
                <IconButton
                  label="Open operations navigation"
                  variant="ghost"
                  size="md"
                  onClick={() => setMobileMenuOpen(true)}
                  icon={
                    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
                      <path d="M3 5h12M3 9h12M3 13h12" strokeLinecap="round" />
                    </svg>
                  }
                />
              </div>

              <h1 className="ops-topbar-company-name" title={companyName}>
                {companyName}
              </h1>

              <div
                className={`ops-guard-pill ops-guard-pill--${guardPill.mod}`}
                title={
                  lastRefreshedAt !== null
                    ? `Guard state: ${guardPill.label} (last synced ${formatRelativeTime(lastRefreshedAt)})`
                    : `Guard state: ${guardPill.label}`
                }
              >
                <StatusIndicator
                  label={guardPill.label}
                  tone={guardPill.tone}
                  pulse={guardPill.pulse}
                  size="sm"
                />
              </div>

              <div
                className="ops-epoch-chip"
                title={`stopEpoch=${stopEpoch ?? '—'}, recoveryEpoch=${recoveryEpoch ?? '—'}, eventSeq=${eventSeqDisplay}`}
              >
                <span>stop #{stopEpoch ?? '—'}</span>
                <span className="ops-epoch-sep" aria-hidden="true">
                  /
                </span>
                <span>rec #{recoveryEpoch ?? '—'}</span>
                <span className="ops-epoch-sep" aria-hidden="true">
                  /
                </span>
                <span>seq {eventSeqDisplay}</span>
              </div>
            </div>

            <div className="ops-topbar-right">
              <Button
                variant="ghost"
                size="sm"
                loading={refreshing}
                onClick={handleGlobalRefresh}
                aria-label="Refresh core and active operations category"
                title={
                  lastRefreshedAt !== null
                    ? `Refresh (last synced ${formatRelativeTime(lastRefreshedAt)})`
                    : 'Refresh'
                }
                icon={
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path
                      d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 2.5v2.6h-2.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                }
              >
                <span className="ops-topbar-refresh-label">Refresh</span>
              </Button>

              {guardState === 'active' ? (
                <Button
                  variant="danger"
                  size="sm"
                  className="ops-kill-switch-btn"
                  disabled={guardStale || guardActionBusy}
                  onClick={openStopModal}
                >
                  <span className="ops-kill-label-full">EMERGENCY STOP</span>
                  <span className="ops-kill-label-short">STOP</span>
                </Button>
              ) : null}

              {guardState === 'stopped' && epochsLoaded ? (
                <Button
                  variant="success"
                  size="sm"
                  className="ops-kill-switch-btn"
                  disabled={guardStale || guardActionBusy}
                  onClick={openRearmModal}
                >
                  <span className="ops-kill-label-full">REARM COMPANY</span>
                  <span className="ops-kill-label-short">REARM</span>
                </Button>
              ) : null}

              <Dropdown
                triggerLabel={`Account menu: ${principalName}`}
                align="right"
                items={profileMenuItems}
                trigger={
                  <span className="ops-profile-trigger">
                    <AgentAvatar name={principalName} kind={principalKind} size="sm" />
                    <span className="ops-profile-name">{principalName}</span>
                    <span className="ops-profile-chevron" aria-hidden="true">
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                        <path d="M4.5 6.2 8 9.8l3.5-3.6" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </span>
                  </span>
                }
              />
            </div>
          </header>

          {/* Compact Guard & Sync Status Banners */}
          <div className="ops-banners">
            {guardState === 'stopped' ? (
              <div className="ops-banner ops-banner--stopped" role="alert">
                <div className="ops-banner-content">
                  <span className="ops-banner-title">COMPANY STOPPED</span>
                  <span>
                    Ordinary mutating commands are blocked (409 COMPANY_STOPPED). Read-only
                    inspection and Rearm remain available.
                  </span>
                  <span className="ops-banner-mono">
                    [stopEpoch={stopEpoch ?? '—'} · recoveryEpoch={recoveryEpoch ?? '—'}]
                  </span>
                </div>
                {epochsLoaded ? (
                  <div className="ops-banner-actions">
                    <Button
                      variant="success"
                      size="sm"
                      disabled={guardStale || guardActionBusy}
                      onClick={openRearmModal}
                    >
                      REARM COMPANY
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {guardStale && guardState !== 'loading' ? (
              <div className="ops-banner ops-banner--syncing" role="status">
                <div className="ops-banner-content">
                  <span className="ops-banner-title">SYNCING</span>
                  <span>
                    Reconciling live company guard state after tab resume; mutating controls are
                    briefly paused until fresh epochs commit.
                  </span>
                </div>
              </div>
            ) : null}

            {guardState === 'error' && coreError !== null ? (
              <div className="ops-banner ops-banner--error" role="alert">
                <div className="ops-banner-content">
                  <span className="ops-banner-title">
                    {coreForbidden ? 'ACCESS RESTRICTED' : 'SYNC ERROR'}
                  </span>
                  <span>{coreError}</span>
                </div>
                {!coreForbidden ? (
                  <div className="ops-banner-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={refreshing}
                      onClick={handleGlobalRefresh}
                    >
                      Retry
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {guardBannerNotice !== null ? (
              <div
                className={`ops-banner ${
                  guardBannerNotice.tone === 'danger'
                    ? 'ops-banner--stopped'
                    : guardBannerNotice.tone === 'info'
                      ? 'ops-banner--syncing'
                      : 'ops-banner--error'
                }`}
                role={guardBannerNotice.tone === 'info' ? 'status' : 'alert'}
              >
                <div className="ops-banner-content">
                  <span className="ops-banner-title">{guardBannerNotice.title}</span>
                  <span>{guardBannerNotice.message}</span>
                </div>
                <div className="ops-banner-actions">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setGuardBannerNotice(null)}
                  >
                    Dismiss
                  </Button>
                </div>
              </div>
            ) : null}
          </div>

          <main className="ops-content">{children}</main>
        </div>

        {/* Emergency Stop Dialog */}
        <Dialog
          open={controlModal === 'stop'}
          onClose={() => {
            if (!guardActionBusy) {
              setControlModal(null);
              setGuardModalError(null);
            }
          }}
          title="Confirm Emergency Company Stop"
          description="Founder Console v1.3 Kill-Switch"
          size="sm"
          footer={
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={guardActionBusy}
                onClick={() => {
                  setControlModal(null);
                  setGuardModalError(null);
                }}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                form="ops-emergency-stop-form"
                variant="danger"
                size="sm"
                loading={guardActionBusy}
                disabled={guardState !== 'active' || stopReason.trim().length === 0 || guardStale}
              >
                Execute StopCompany
              </Button>
            </>
          }
        >
          <form
            id="ops-emergency-stop-form"
            className="ops-modal-form"
            onSubmit={(event) => void handleStopConfirm(event)}
          >
            <p className="ops-modal-notice ops-modal-notice--danger">
              This atomically sets <code>stopped = true</code>, increments <code>stop_epoch</code>,
              fences active execution leases, and blocks all normal mutations with{' '}
              <code>409 COMPANY_STOPPED</code>.
            </p>

            {guardModalError !== null ? (
              <ErrorState
                compact
                title={guardModalError.title}
                message={guardModalError.message}
                onDismiss={() => setGuardModalError(null)}
              />
            ) : null}

            <Input
              label="Stop Reason"
              value={stopReason}
              onChange={(event) => setStopReason(event.target.value)}
              placeholder="Reason for emergency company stop"
              required
              disabled={guardActionBusy}
              data-autofocus="true"
            />
          </form>
        </Dialog>

        {/* Rearm Company Dialog */}
        <Dialog
          open={controlModal === 'rearm'}
          onClose={() => {
            if (!guardActionBusy) {
              closeRearmModal();
            }
          }}
          title="Rearm Stopped Company"
          description="CAS-guarded recovery with explicit approval reference"
          size="sm"
          footer={
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={guardActionBusy}
                onClick={closeRearmModal}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                form="ops-rearm-company-form"
                variant="success"
                size="sm"
                loading={guardActionBusy}
                disabled={
                  guardState !== 'stopped' ||
                  !epochsLoaded ||
                  capturedRearmEpochs === null ||
                  stopEpoch !== capturedRearmEpochs.stopEpoch ||
                  recoveryEpoch !== capturedRearmEpochs.recoveryEpoch ||
                  guardStale ||
                  rearmApprovalRef.trim().length === 0
                }
              >
                Execute RearmCompany
              </Button>
            </>
          }
        >
          <form
            id="ops-rearm-company-form"
            className="ops-modal-form"
            onSubmit={(event) => void handleRearmConfirm(event)}
          >
            <p className="ops-modal-notice ops-modal-notice--success">
              CAS check against captured{' '}
              <code>expectedStopEpoch = {capturedRearmEpochs?.stopEpoch ?? '—'}</code> and{' '}
              <code>expectedRecoveryEpoch = {capturedRearmEpochs?.recoveryEpoch ?? '—'}</code>. Old
              fenced leases are never revived.
            </p>

            {guardModalError !== null ? (
              <ErrorState
                compact
                title={guardModalError.title}
                message={guardModalError.message}
                onDismiss={() => setGuardModalError(null)}
              />
            ) : null}

            <Input
              label="Approval Reference"
              placeholder="e.g. founder-incident-review-001"
              value={rearmApprovalRef}
              onChange={(event) => setRearmApprovalRef(event.target.value)}
              required
              disabled={guardActionBusy}
              data-autofocus="true"
            />

            <Input
              label="Reconciliation Inventory Ref (Optional)"
              placeholder="e.g. dr:inv-2026-12-01"
              value={rearmInventoryRef}
              onChange={(event) => setRearmInventoryRef(event.target.value)}
              disabled={guardActionBusy}
            />
          </form>
        </Dialog>

        {/* Disconnect Confirmation Dialog */}
        <ConfirmDialog
          open={disconnectConfirmOpen}
          onClose={() => setDisconnectConfirmOpen(false)}
          onConfirm={() => {
            setDisconnectConfirmOpen(false);
            disconnect();
          }}
          title="Disconnect Session?"
          description="This clears the Bearer access token stored in this browser tab and returns to the Login screen."
          confirmLabel="Disconnect"
          cancelLabel="Cancel"
          tone="danger"
        />
      </div>
    </OpsRefreshContext.Provider>
  );
}
