import { Component, useEffect, useRef, type ErrorInfo, type ReactNode } from 'react';
import { AuthProvider, useAuth } from './providers/AuthProvider';
import { ThemeProvider, useWorkspacePrefs } from './providers/ThemeProvider';
import { WorkspaceDataProvider } from './providers/WorkspaceDataProvider';
import { RouterProvider, useRouter } from './router';
import { DesignSystemShowcase, ErrorState, LoadingState } from '../design-system/components';
import { OperationsLayout, useOpsRefresh } from '../layouts/OperationsLayout';
import { WorkspaceLayout } from '../layouts/WorkspaceLayout';
import { LoginScreen } from '../features/auth/LoginScreen';
import { HomePage } from '../features/home/HomePage';
import { ConversationWorkspacePage } from '../features/conversations';
import { MyTasksPage } from '../features/tasks/MyTasksPage';
import { TaskDetailPage } from '../features/tasks/TaskDetailPage';
import { ApprovalsPage } from '../features/approvals/ApprovalsPage';
import { DeliverablesPage } from '../features/deliverables/DeliverablesPage';
import { SettingsPage } from '../features/settings/SettingsPage';
import { OpsAgentsOrgPage } from '../features/ops/OpsAgentsOrgPage';
import { OpsCapabilitiesMcpPage } from '../features/ops/OpsCapabilitiesMcpPage';
import { OpsModelsRoutingPage } from '../features/ops/OpsModelsRoutingPage';
import { OpsMemoryKnowledgePage } from '../features/ops/OpsMemoryKnowledgePage';
import { OpsExecutionRuntimePage } from '../features/ops/OpsExecutionRuntimePage';
import { OpsGovernanceSecurityPage } from '../features/ops/OpsGovernanceSecurityPage';
import { OpsEvolutionLabPage } from '../features/ops/OpsEvolutionLabPage';
import { OpsSystemOpsPage } from '../features/ops/OpsSystemOpsPage';

interface BoundaryProps {
  readonly resetKey: string;
  readonly children: ReactNode;
}

interface BoundaryState {
  readonly error: Error | null;
}

class RouteErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  override componentDidUpdate(prevProps: BoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error !== null) {
      this.setState({ error: null });
    }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error state is surfaced cleanly to the user via fallback UI.
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div style={{ padding: '24px' }}>
          <ErrorState
            title="页面渲染遇到意外错误"
            message={this.state.error.message || '未知前端异常，请尝试重新加载本页面。'}
            onRetry={() => this.setState({ error: null })}
            retryLabel="重新渲染页面"
          />
        </div>
      );
    }
    return this.props.children;
  }
}

function OpsRouteContent() {
  const { route } = useRouter();
  const { opsRefreshSeq } = useOpsRefresh();
  if (route.space !== 'ops') {
    return null;
  }
  switch (route.category) {
    case 'agents':
      return <OpsAgentsOrgPage />;
    case 'capabilities':
      return <OpsCapabilitiesMcpPage />;
    case 'models':
      return <OpsModelsRoutingPage />;
    case 'memory':
      return <OpsMemoryKnowledgePage />;
    case 'execution':
      return <OpsExecutionRuntimePage refreshTrigger={opsRefreshSeq} />;
    case 'governance':
      return <OpsGovernanceSecurityPage refreshTrigger={opsRefreshSeq} />;
    case 'evolution':
      return <OpsEvolutionLabPage refreshTrigger={opsRefreshSeq} />;
    case 'system':
      return <OpsSystemOpsPage refreshTrigger={opsRefreshSeq} />;
    case 'design-system':
      return <DesignSystemShowcase />;
  }
}

function WorkspaceRouteContent() {
  const { route } = useRouter();
  if (route.space !== 'workspace') {
    return null;
  }
  switch (route.page) {
    case 'home':
      return <HomePage />;
    case 'conversations':
      return <ConversationWorkspacePage />;
    case 'tasks':
      return <MyTasksPage />;
    case 'task-detail':
      return <TaskDetailPage taskId={route.taskId} />;
    case 'approvals':
      return <ApprovalsPage />;
    case 'deliverables':
      return <DeliverablesPage />;
    case 'settings':
      return <SettingsPage />;
  }
}

function AuthenticatedApp() {
  const { authStatus, session, sessionGen } = useAuth();
  const { route, replace } = useRouter();
  const { defaultLanding } = useWorkspacePrefs();
  const appliedLandingGenRef = useRef<number>(-1);

  // Respect local defaultLanding preference once on fresh login when URL has no explicit hash route
  useEffect(() => {
    if (authStatus !== 'authenticated' || session === null) {
      return;
    }
    if (appliedLandingGenRef.current === sessionGen) {
      return;
    }
    appliedLandingGenRef.current = sessionGen;
    const rawHash = typeof window !== 'undefined' ? window.location.hash.trim() : '';
    if ((rawHash === '' || rawHash === '#' || rawHash === '#/') && defaultLanding !== 'home') {
      replace({ space: 'workspace', page: defaultLanding });
    }
  }, [authStatus, defaultLanding, replace, session, sessionGen]);

  if (authStatus === 'connecting' && session === null) {
    return (
      <div className="app-boot-loading">
        <LoadingState label="正在验证工作空间身份…" rows={3} />
      </div>
    );
  }

  if (authStatus !== 'authenticated' || session === null) {
    return <LoginScreen />;
  }

  const routeResetKey = `${sessionGen}:${route.space}:${route.space === 'workspace' ? route.page : route.category}`;

  if (route.space === 'ops') {
    return (
      <OperationsLayout>
        <RouteErrorBoundary resetKey={routeResetKey}>
          <OpsRouteContent />
        </RouteErrorBoundary>
      </OperationsLayout>
    );
  }

  return (
    <WorkspaceLayout>
      <RouteErrorBoundary resetKey={routeResetKey}>
        <WorkspaceRouteContent />
      </RouteErrorBoundary>
    </WorkspaceLayout>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <RouterProvider>
        <AuthProvider>
          <WorkspaceDataProvider>
            <AuthenticatedApp />
          </WorkspaceDataProvider>
        </AuthProvider>
      </RouterProvider>
    </ThemeProvider>
  );
}
