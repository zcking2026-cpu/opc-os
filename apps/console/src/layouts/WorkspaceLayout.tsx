import { useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { useAuth } from '../app/providers/AuthProvider';
import { useTheme } from '../app/providers/ThemeProvider';
import { useWorkspaceData, type GuardState } from '../app/providers/WorkspaceDataProvider';
import {
  serializeHashRoute,
  useRouter,
  type AppRoute,
  type OpsRoute,
  type WorkspaceRoute,
} from '../app/router';
import {
  AgentAvatar,
  Badge,
  Button,
  ConfirmDialog,
  Drawer,
  Dropdown,
  IconButton,
  StatusIndicator,
  type DropdownItem,
} from '../design-system/components';
import type { SemanticTone } from '../design-system/colors';
import {
  countPendingVerifyingItems,
  formatRelativeTime,
  isTerminalStatus,
} from '../design-system/status/status-map';
import './layouts.css';

export interface WorkspaceLayoutProps {
  readonly children: ReactNode;
  readonly className?: string | undefined;
}

type PrimaryNavKey =
  | 'home'
  | 'conversations'
  | 'tasks'
  | 'approvals'
  | 'deliverables'
  | 'settings';

interface PrimaryNavItem {
  readonly key: PrimaryNavKey;
  readonly label: string;
  readonly route: WorkspaceRoute;
  readonly icon: ReactNode;
}

interface DrawerOpsQuickItem {
  readonly key: OpsRoute['category'];
  readonly label: string;
  readonly route: OpsRoute;
  readonly icon: ReactNode;
}

export const DRAWER_OPS_QUICK_ITEMS: readonly DrawerOpsQuickItem[] = [
  {
    key: 'agents',
    label: '智能体与组织',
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
    key: 'capabilities',
    label: '能力与 MCP',
    route: { space: 'ops', category: 'capabilities' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M7.5 3.5h3v2.2a1.8 1.8 0 0 1 1.8 1.8h2.2v3h-2.2a1.8 1.8 0 0 1-1.8 1.8v2.2h-3v-2.2a1.8 1.8 0 0 1-1.8-1.8H3.5v-3h2.2a1.8 1.8 0 0 1 1.8-1.8V3.5Z" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    key: 'models',
    label: '模型与路由',
    route: { space: 'ops', category: 'models' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M3 5h5.5L11 9l-2.5 4H3" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M11 9h4M13.2 7l2 2-2 2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    key: 'memory',
    label: '记忆与知识库',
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
    key: 'execution',
    label: '执行与运行态',
    route: { space: 'ops', category: 'execution' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <rect x="2.6" y="3" width="12.8" height="12" rx="2" />
        <path d="M5.6 7.4 7.8 9.2 5.6 11M9.5 11h3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    key: 'governance',
    label: '治理与安全',
    route: { space: 'ops', category: 'governance' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M9 2.4 14.5 4.8v4c0 3.3-2.3 5.7-5.5 6.8C5.8 14.5 3.5 12.1 3.5 8.8v-4L9 2.4Z" strokeLinejoin="round" />
        <path d="m6.6 9 1.7 1.7 3.2-3.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    key: 'evolution',
    label: '演进实验室',
    route: { space: 'ops', category: 'evolution' },
    icon: (
      <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M7 3h4M8 3v4.1L4.4 13.4A1.5 1.5 0 0 0 5.7 15.5h6.6a1.5 1.5 0 0 0 1.3-2.1L10 7.1V3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    key: 'system',
    label: '系统运维',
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

function renderBrandIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <rect x="2.2" y="2.2" width="5.8" height="5.8" rx="1.5" fill="currentColor" />
      <rect x="10" y="2.2" width="5.8" height="5.8" rx="1.5" fill="currentColor" opacity="0.65" />
      <rect x="2.2" y="10" width="5.8" height="5.8" rx="1.5" fill="currentColor" opacity="0.65" />
      <rect x="10" y="10" width="5.8" height="5.8" rx="2.9" fill="currentColor" />
    </svg>
  );
}

const PRIMARY_NAV_ITEMS: readonly PrimaryNavItem[] = [
  {
    key: 'home',
    label: '工作台',
    route: { space: 'workspace', page: 'home' },
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M2.5 8.2 9 3l6.5 5.2" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M4.5 7.4V15h9V7.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    key: 'conversations',
    label: 'AI 总台',
    route: { space: 'workspace', page: 'conversations' },
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M3.2 4.4A1.6 1.6 0 0 1 4.8 2.8h8.4a1.6 1.6 0 0 1 1.6 1.6v6.8a1.6 1.6 0 0 1-1.6 1.6H7.2L4 15.2v-2.4h-.8A1.6 1.6 0 0 1 1.6 11.2V4.4Z" strokeLinejoin="round" />
        <path d="M6 6.8h6M6 9.6h4" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    key: 'tasks',
    label: '我的任务',
    route: { space: 'workspace', page: 'tasks' },
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <rect x="2.8" y="2.8" width="12.4" height="12.4" rx="2.4" />
        <path d="m6 9.1 2 2 4-4.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    key: 'approvals',
    label: '待我审批',
    route: { space: 'workspace', page: 'approvals' },
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M9 2.4 14.5 4.8v4c0 3.3-2.3 5.7-5.5 6.8C5.8 14.5 3.5 12.1 3.5 8.8v-4L9 2.4Z" strokeLinejoin="round" />
        <path d="m6.6 9 1.7 1.7 3.2-3.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    key: 'deliverables',
    label: '交付中心',
    route: { space: 'workspace', page: 'deliverables' },
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M3 5.5A1.8 1.8 0 0 1 4.8 3.7h2.8l1.6 1.6h4A1.8 1.8 0 0 1 15 7.1v5.6a1.8 1.8 0 0 1-1.8 1.8H4.8A1.8 1.8 0 0 1 3 12.7V5.5Z" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    key: 'settings',
    label: '系统设置',
    route: { space: 'workspace', page: 'settings' },
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <circle cx="9" cy="9" r="2.6" />
        <path
          d="M9 2.5v1.6M9 13.9v1.6M2.5 9h1.6M13.9 9h1.6M4.4 4.4l1.1 1.1M12.5 12.5l1.1 1.1M13.6 4.4l-1.1 1.1M5.5 12.5l-1.1 1.1"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
];

function resolveActiveNavKey(route: AppRoute): PrimaryNavKey | null {
  if (route.space !== 'workspace') {
    return null;
  }
  switch (route.page) {
    case 'home':
      return 'home';
    case 'conversations':
      return 'conversations';
    case 'tasks':
    case 'task-detail':
      return 'tasks';
    case 'approvals':
      return 'approvals';
    case 'deliverables':
      return 'deliverables';
    case 'settings':
      return 'settings';
  }
}

function resolveHealthPill(
  guardState: GuardState,
  guardStale: boolean,
): {
  readonly label: string;
  readonly tone: SemanticTone;
  readonly pulse: boolean;
  readonly mod: 'active' | 'stopped' | 'loading' | 'error';
} {
  if (guardState === 'stopped') {
    return { label: '已紧急暂停', tone: 'danger', pulse: false, mod: 'stopped' };
  }
  if (guardState === 'error') {
    return { label: '连接异常', tone: 'danger', pulse: false, mod: 'error' };
  }
  if (guardState === 'loading' || guardStale) {
    return { label: '同步中', tone: 'info', pulse: true, mod: 'loading' };
  }
  return { label: '运行中', tone: 'success', pulse: true, mod: 'active' };
}

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

export function WorkspaceLayout({ children, className }: WorkspaceLayoutProps) {
  const { session, disconnect } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const {
    overview,
    approvals,
    guardState,
    guardStale,
    coreError,
    coreForbidden,
    lastRefreshedAt,
    refreshing,
    refreshCore,
    userDeliverablesByTask,
    clarificationCountByTask,
  } = useWorkspaceData();
  const { route, navigate } = useRouter();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [signOutConfirmOpen, setSignOutConfirmOpen] = useState(false);

  const activeNavKey = resolveActiveNavKey(route);
  const healthPill = resolveHealthPill(guardState, guardStale);

  const pendingAttentionBadgeCount = useMemo(() => {
    const verifyingItemsCount = countPendingVerifyingItems(overview, userDeliverablesByTask);
    let openClarificationsCount = 0;
    if (overview !== null) {
      for (const task of overview.tasks) {
        if (isTerminalStatus(task.status)) {
          continue;
        }
        openClarificationsCount += clarificationCountByTask[task.taskId] ?? 0;
      }
    }
    return approvals.length + verifyingItemsCount + openClarificationsCount;
  }, [approvals.length, clarificationCountByTask, overview, userDeliverablesByTask]);

  const companyName = overview?.company.name?.trim() || session?.companyId || 'OPC OS';
  const principalName = session?.principalName?.trim() || '当前用户';
  const principalKind = session?.kind ?? 'human';

  const handleNavClick = (event: MouseEvent<HTMLAnchorElement>, target: AppRoute) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    setMobileMenuOpen(false);
    navigate(target);
  };

  const profileMenuItems = useMemo<readonly DropdownItem[]>(
    () => [
      {
        id: 'identity',
        label: principalName,
        description:
          principalKind === 'human'
            ? '人工负责人账号'
            : principalKind === 'service'
              ? '服务凭证账号'
              : 'AI 智能体账号',
        disabled: true,
        onSelect: () => undefined,
      },
      {
        id: 'settings',
        label: '系统设置',
        description: '偏好、配额与会话安全',
        onSelect: () => navigate({ space: 'workspace', page: 'settings' }),
      },
      {
        id: 'sign-out',
        label: '退出登录',
        danger: true,
        onSelect: () => setSignOutConfirmOpen(true),
      },
    ],
    [navigate, principalKind, principalName],
  );

  const renderSidebarNavLinks = () =>
    PRIMARY_NAV_ITEMS.map((item) => {
      const isActive = activeNavKey === item.key;
      const showCount = item.key === 'approvals' && pendingAttentionBadgeCount > 0;
      return (
        <a
          key={item.key}
          href={serializeHashRoute(item.route)}
          className={`ws-nav-item${isActive ? ' ws-nav-item--active' : ''}`}
          {...(isActive ? { 'aria-current': 'page' as const } : {})}
          onClick={(event) => handleNavClick(event, item.route)}
        >
          <span className="ws-nav-item-main">
            <span className="ws-nav-item-icon">{item.icon}</span>
            <span className="ws-nav-item-label">{item.label}</span>
          </span>
          {showCount ? (
            <Badge tone="warning" size="sm">
              {formatBadgeCount(pendingAttentionBadgeCount)}
            </Badge>
          ) : null}
        </a>
      );
    });

  const renderFooterControls = () => (
    <>
      <button
        type="button"
        className="ws-sidebar-footer-btn"
        onClick={toggleTheme}
        aria-label={theme === 'dark' ? '切换至浅色模式' : '切换至深色模式'}
      >
        <span className="ws-sidebar-footer-btn-left">
          {theme === 'dark' ? (
            <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <circle cx="9" cy="9" r="3.2" />
              <path d="M9 2v1.6M9 14.4V16M2 9h1.6M14.4 9H16M4.1 4.1l1.1 1.1M12.8 12.8l1.1 1.1M13.9 4.1l-1.1 1.1M5.2 12.8l-1.1 1.1" strokeLinecap="round" />
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M14.2 11.4A5.8 5.8 0 0 1 6.6 3.8a6 6 0 1 0 7.6 7.6Z" strokeLinejoin="round" />
            </svg>
          )}
          <span>{theme === 'dark' ? '浅色模式' : '深色模式'}</span>
        </span>
      </button>

      {session !== null ? (
        <a
          href={serializeHashRoute({ space: 'ops', category: 'execution' })}
          className="ws-sidebar-footer-btn ws-sidebar-footer-btn--ops"
          onClick={(event) => handleNavClick(event, { space: 'ops', category: 'execution' })}
        >
          <span className="ws-sidebar-footer-btn-left">
            <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <rect x="2.5" y="3" width="13" height="4.5" rx="1.2" />
              <rect x="2.5" y="10.5" width="13" height="4.5" rx="1.2" />
              <circle cx="5.2" cy="5.25" r="0.8" fill="currentColor" stroke="none" />
              <circle cx="5.2" cy="12.75" r="0.8" fill="currentColor" stroke="none" />
            </svg>
            <span>AI 运维空间</span>
          </span>
          <span className="ws-sidebar-footer-arrow" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
              <path d="M6 3.5 10.5 8 6 12.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        </a>
      ) : null}
    </>
  );

  const shellClasses = ['ws-shell', className?.trim() ?? ''].filter(Boolean).join(' ');

  return (
    <div className={shellClasses}>
      {/* Desktop Fixed Sidebar (240px) */}
      <aside className="ws-sidebar" aria-label="主导航">
        <div className="ws-sidebar-brand">
          <span className="ws-brand-mark">{renderBrandIcon()}</span>
          <div className="ws-brand-text">
            <span className="ws-brand-name">OPC OS</span>
            <span className="ws-brand-caption">智能工作空间</span>
          </div>
        </div>

        <nav className="ws-sidebar-nav" aria-label="工作空间页面">
          {renderSidebarNavLinks()}
        </nav>

        <div className="ws-sidebar-footer">{renderFooterControls()}</div>
      </aside>

      {/* Tablet & Mobile Slide-Out Drawer */}
      <Drawer
        open={mobileMenuOpen}
        onClose={() => setMobileMenuOpen(false)}
        title="OPC OS"
        subtitle={companyName}
        side="left"
        width="sm"
      >
        <div className="ws-drawer-nav-wrap">
          <div className="ws-drawer-nav-groups">
            <nav className="ws-drawer-nav-list" aria-label="移动端导航">
              {renderSidebarNavLinks()}
            </nav>

            {session !== null ? (
              <div className="ws-drawer-ops-section">
                <div className="ws-drawer-section-header">
                  <span className="ws-drawer-section-title">AI 运维快捷入口</span>
                </div>
                <nav className="ws-drawer-ops-nav" aria-label="AI 运维快捷入口">
                  {DRAWER_OPS_QUICK_ITEMS.map((item) => (
                    <a
                      key={item.key}
                      href={serializeHashRoute(item.route)}
                      className="ws-drawer-ops-link"
                      onClick={(event) => handleNavClick(event, item.route)}
                    >
                      <span className="ws-nav-item-main">
                        <span className="ws-nav-item-icon">{item.icon}</span>
                        <span className="ws-nav-item-label">{item.label}</span>
                      </span>
                      <span className="ws-drawer-ops-arrow" aria-hidden="true">
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                          <path d="M6 3.5 10.5 8 6 12.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </span>
                    </a>
                  ))}
                </nav>
              </div>
            ) : null}
          </div>
          <div className="ws-drawer-footer">{renderFooterControls()}</div>
        </div>
      </Drawer>

      {/* Main Content Frame */}
      <div className="ws-main-frame">
        <header className="ws-topbar">
          <div className="ws-topbar-left">
            <div className="ws-topbar-menu-btn">
              <IconButton
                label="打开导航菜单"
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

            <div className="ws-topbar-company">
              <h1 className="ws-topbar-company-name" title={companyName}>
                {companyName}
              </h1>
            </div>

            <div
              className={`ws-topbar-health ws-topbar-health--${healthPill.mod}`}
              title={
                lastRefreshedAt !== null
                  ? `最近同步：${formatRelativeTime(lastRefreshedAt)}`
                  : 'AI 团队运行状态'
              }
            >
              <StatusIndicator
                label={healthPill.label}
                tone={healthPill.tone}
                pulse={healthPill.pulse}
                size="sm"
              />
            </div>
          </div>

          <div className="ws-topbar-right">
            <Button
              variant="ghost"
              size="sm"
              loading={refreshing}
              onClick={() => void refreshCore()}
              aria-label="刷新工作区状态"
              title={
                lastRefreshedAt !== null
                  ? `刷新（上次同步：${formatRelativeTime(lastRefreshedAt)}）`
                  : '刷新工作区状态'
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
              <span className="ws-topbar-refresh-label">刷新</span>
            </Button>

            <Dropdown
              triggerLabel={`${principalName} 账号菜单`}
              align="right"
              items={profileMenuItems}
              trigger={
                <span className="ws-profile-trigger">
                  <AgentAvatar name={principalName} kind={principalKind} size="sm" decorative />
                  <span className="ws-profile-name">{principalName}</span>
                  <span className="ws-profile-chevron" aria-hidden="true">
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                      <path d="M4.5 6.2 8 9.8l3.5-3.6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </span>
                </span>
              }
            />
          </div>
        </header>

        {/* System Status & Access Banners */}
        <div className="ws-banners">
          {guardState === 'stopped' ? (
            <div className="ws-banner ws-banner--stopped" role="alert">
              <div className="ws-banner-content">
                <span className="ws-banner-icon" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.7">
                    <circle cx="9" cy="9" r="7.2" />
                    <path d="M9 5.5v4.2" strokeLinecap="round" />
                    <circle cx="9" cy="12.6" r="0.9" fill="currentColor" stroke="none" />
                  </svg>
                </span>
                <div className="ws-banner-text">
                  <span className="ws-banner-title">工作空间已紧急暂停</span>
                  <span>
                    当前所有 AI 任务推进与敏感写操作已暂停。如需恢复运行，请由管理员前往 AI 运维治理中心确认恢复。
                  </span>
                </div>
              </div>
              <div className="ws-banner-actions">
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => navigate({ space: 'ops', category: 'governance' })}
                >
                  前往治理中心
                </Button>
              </div>
            </div>
          ) : null}

          {session !== null && !session.canUseFounderDesk ? (
            <div className="ws-banner ws-banner--readonly" role="status">
              <div className="ws-banner-content">
                <span className="ws-banner-icon" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <circle cx="9" cy="9" r="7.2" />
                    <path d="M9 8.2v4.1" strokeLinecap="round" />
                    <circle cx="9" cy="5.7" r="0.85" fill="currentColor" stroke="none" />
                  </svg>
                </span>
                <div className="ws-banner-text">
                  <span className="ws-banner-title">只读协作模式</span>
                  <span>
                    对话式任务交办仅对具备负责人权限的人工账号开放；您仍可正常查看任务进度、待审批事项与交付成果。
                  </span>
                </div>
              </div>
            </div>
          ) : null}

          {guardState === 'error' && coreError !== null ? (
            <div className="ws-banner ws-banner--error" role="alert">
              <div className="ws-banner-content">
                <span className="ws-banner-icon" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
                    <path d="M9 2.6 15.8 14.8H2.2L9 2.6Z" strokeLinejoin="round" />
                    <path d="M9 7.2v3.3" strokeLinecap="round" />
                    <circle cx="9" cy="12.7" r="0.8" fill="currentColor" stroke="none" />
                  </svg>
                </span>
                <div className="ws-banner-text">
                  <span className="ws-banner-title">
                    {coreForbidden ? '权限受限' : '状态同步异常'}
                  </span>
                  <span>{coreError}</span>
                </div>
              </div>
              {!coreForbidden ? (
                <div className="ws-banner-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={refreshing}
                    onClick={() => void refreshCore()}
                  >
                    立即重试
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <main className="ws-content">{children}</main>
      </div>

      {/* Mobile Compact Bottom Tab Bar (5 Primary Entries; Settings lives in drawer & profile menu) */}
      <nav className="ws-bottom-nav" aria-label="快捷导航">
        {PRIMARY_NAV_ITEMS.filter((item) => item.key !== 'settings').map((item) => {
          const isActive = activeNavKey === item.key;
          const showCount = item.key === 'approvals' && pendingAttentionBadgeCount > 0;
          return (
            <a
              key={item.key}
              href={serializeHashRoute(item.route)}
              className={`ws-bottom-tab${isActive ? ' ws-bottom-tab--active' : ''}`}
              {...(isActive ? { 'aria-current': 'page' as const } : {})}
              onClick={(event) => handleNavClick(event, item.route)}
            >
              <span className="ws-bottom-tab-icon-wrap">
                {item.icon}
                {showCount ? (
                  <span className="ws-bottom-tab-badge">
                    {formatBadgeCount(pendingAttentionBadgeCount)}
                  </span>
                ) : null}
              </span>
              <span className="ws-bottom-tab-label">{item.label}</span>
            </a>
          );
        })}
      </nav>

      {/* Sign-Out Confirmation */}
      <ConfirmDialog
        open={signOutConfirmOpen}
        onClose={() => setSignOutConfirmOpen(false)}
        onConfirm={() => {
          setSignOutConfirmOpen(false);
          disconnect();
        }}
        title="确认退出登录？"
        description="退出后将立即清除当前浏览器标签页中保存的访问令牌，并断开工作空间连接。"
        confirmLabel="退出登录"
        cancelLabel="取消"
        tone="danger"
      />
    </div>
  );
}
