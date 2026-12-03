import { useEffect, useRef } from 'react';
import { AuthProvider, useAuth } from './providers/AuthProvider';
import { ThemeProvider, useWorkspacePrefs } from './providers/ThemeProvider';
import { WorkspaceDataProvider } from './providers/WorkspaceDataProvider';
import { RouterProvider, useRouter } from './router';
import { LoadingState } from '../design-system/components';
import { OperationsLayout } from '../layouts/OperationsLayout';
import { WorkspaceLayout } from '../layouts/WorkspaceLayout';
import { LoginScreen } from '../features/auth/LoginScreen';
import { RouteErrorBoundary } from './RouteErrorBoundary';
import { OpsRouteContent, WorkspaceRouteContent } from './AppRoutes';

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
