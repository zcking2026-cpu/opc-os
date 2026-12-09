import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { MyTaskFilterBucket } from '../design-system/status/status-map';

export type OpsCategory =
  | 'agents'
  | 'capabilities'
  | 'models'
  | 'memory'
  | 'execution'
  | 'governance'
  | 'evolution'
  | 'system'
  | 'design-system';

export type ApprovalsTab = 'actions' | 'verifications' | 'clarifications' | 'history';

export type WorkspaceRoute =
  | { readonly space: 'workspace'; readonly page: 'home' }
  | {
      readonly space: 'workspace';
      readonly page: 'conversations';
      readonly threadId?: string;
      readonly taskId?: string;
      readonly draftGoal?: string;
    }
  | {
      readonly space: 'workspace';
      readonly page: 'tasks';
      readonly filter?: MyTaskFilterBucket;
    }
  | {
      readonly space: 'workspace';
      readonly page: 'task-detail';
      readonly taskId: string;
    }
  | {
      readonly space: 'workspace';
      readonly page: 'approvals';
      readonly tab?: ApprovalsTab;
    }
  | {
      readonly space: 'workspace';
      readonly page: 'deliverables';
      readonly taskId?: string;
    }
  | { readonly space: 'workspace'; readonly page: 'settings' };

export interface OpsRoute {
  readonly space: 'ops';
  readonly category: OpsCategory;
  readonly subTab?: string;
}

export type AppRoute = WorkspaceRoute | OpsRoute;

export const OPS_CATEGORIES: readonly OpsCategory[] = [
  'agents',
  'capabilities',
  'models',
  'memory',
  'execution',
  'governance',
  'evolution',
  'system',
  'design-system',
] as const;

export const APPROVALS_TABS: readonly ApprovalsTab[] = [
  'actions',
  'verifications',
  'clarifications',
  'history',
] as const;

export const MY_TASK_FILTER_BUCKETS: readonly MyTaskFilterBucket[] = [
  'all',
  'running',
  'waiting_user',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
] as const;

const OPS_CATEGORY_SET: ReadonlySet<string> = new Set(OPS_CATEGORIES);
const APPROVALS_TAB_SET: ReadonlySet<string> = new Set(APPROVALS_TABS);
const TASK_FILTER_SET: ReadonlySet<string> = new Set(MY_TASK_FILTER_BUCKETS);

const DEFAULT_HOME_ROUTE: AppRoute = { space: 'workspace', page: 'home' };

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function normalizeNonEmpty(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isOpsCategory(value: string | undefined): value is OpsCategory {
  return value !== undefined && OPS_CATEGORY_SET.has(value);
}

function isApprovalsTab(value: string | undefined): value is ApprovalsTab {
  return value !== undefined && APPROVALS_TAB_SET.has(value);
}

function isMyTaskFilterBucket(value: string | undefined): value is MyTaskFilterBucket {
  return value !== undefined && TASK_FILTER_SET.has(value);
}

/**
 * Pure hash parser mapping `window.location.hash` to a typed `AppRoute`.
 * Never throws on malformed percent-encoding or unknown paths.
 */
export function parseHashRoute(hash: string): AppRoute {
  const trimmed = hash.trim();
  const withoutHash = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  const queryIndex = withoutHash.indexOf('?');
  const rawPath = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const rawQuery = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '';
  const params = new URLSearchParams(rawQuery);

  const segments = rawPath
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(safeDecodeSegment);

  const first = segments[0];
  if (first === undefined || first === 'home') {
    return DEFAULT_HOME_ROUTE;
  }

  if (first === 'conversations') {
    const threadId = normalizeNonEmpty(segments[1]) ?? normalizeNonEmpty(params.get('threadId'));
    const taskId = normalizeNonEmpty(params.get('taskId'));
    const draftGoal = normalizeNonEmpty(params.get('draftGoal'));
    return {
      space: 'workspace',
      page: 'conversations',
      ...(threadId !== undefined ? { threadId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      ...(draftGoal !== undefined ? { draftGoal } : {}),
    };
  }

  if (first === 'tasks') {
    const taskId = normalizeNonEmpty(segments[1]);
    if (taskId !== undefined) {
      return {
        space: 'workspace',
        page: 'task-detail',
        taskId,
      };
    }
    const rawFilter = normalizeNonEmpty(params.get('filter'));
    return {
      space: 'workspace',
      page: 'tasks',
      ...(isMyTaskFilterBucket(rawFilter) ? { filter: rawFilter } : {}),
    };
  }

  if (first === 'approvals') {
    const rawTab = normalizeNonEmpty(params.get('tab')) ?? normalizeNonEmpty(segments[1]);
    return {
      space: 'workspace',
      page: 'approvals',
      ...(isApprovalsTab(rawTab) ? { tab: rawTab } : {}),
    };
  }

  if (first === 'deliverables') {
    const taskId = normalizeNonEmpty(params.get('taskId')) ?? normalizeNonEmpty(segments[1]);
    return {
      space: 'workspace',
      page: 'deliverables',
      ...(taskId !== undefined ? { taskId } : {}),
    };
  }

  if (first === 'settings') {
    return { space: 'workspace', page: 'settings' };
  }

  if (first === 'ops') {
    const rawCategory = normalizeNonEmpty(segments[1]);
    const category: OpsCategory = isOpsCategory(rawCategory) ? rawCategory : 'execution';
    const subTab = normalizeNonEmpty(params.get('subTab')) ?? normalizeNonEmpty(segments[2]);
    return {
      space: 'ops',
      category,
      ...(subTab !== undefined ? { subTab } : {}),
    };
  }

  return DEFAULT_HOME_ROUTE;
}

/**
 * Pure serializer converting a typed `AppRoute` to a canonical `#/...` hash string.
 */
export function serializeHashRoute(route: AppRoute): string {
  if (route.space === 'ops') {
    const base = `#/ops/${encodeURIComponent(route.category)}`;
    const subTab = normalizeNonEmpty(route.subTab);
    if (subTab === undefined) {
      return base;
    }
    const params = new URLSearchParams();
    params.set('subTab', subTab);
    return `${base}?${params.toString()}`;
  }

  switch (route.page) {
    case 'home':
      return '#/home';

    case 'conversations': {
      const threadId = normalizeNonEmpty(route.threadId);
      const base =
        threadId !== undefined
          ? `#/conversations/${encodeURIComponent(threadId)}`
          : '#/conversations';
      const params = new URLSearchParams();
      const taskId = normalizeNonEmpty(route.taskId);
      const draftGoal = normalizeNonEmpty(route.draftGoal);
      if (taskId !== undefined) {
        params.set('taskId', taskId);
      }
      if (draftGoal !== undefined) {
        params.set('draftGoal', draftGoal);
      }
      const query = params.toString();
      return query.length > 0 ? `${base}?${query}` : base;
    }

    case 'tasks': {
      if (route.filter === undefined || route.filter === 'all') {
        return '#/tasks';
      }
      const params = new URLSearchParams();
      params.set('filter', route.filter);
      return `#/tasks?${params.toString()}`;
    }

    case 'task-detail':
      return `#/tasks/${encodeURIComponent(route.taskId)}`;

    case 'approvals': {
      if (route.tab === undefined) {
        return '#/approvals';
      }
      const params = new URLSearchParams();
      params.set('tab', route.tab);
      return `#/approvals?${params.toString()}`;
    }

    case 'deliverables': {
      const taskId = normalizeNonEmpty(route.taskId);
      if (taskId === undefined) {
        return '#/deliverables';
      }
      const params = new URLSearchParams();
      params.set('taskId', taskId);
      return `#/deliverables?${params.toString()}`;
    }

    case 'settings':
      return '#/settings';
  }
}

export function routesEqual(a: AppRoute, b: AppRoute): boolean {
  if (a.space !== b.space) {
    return false;
  }
  if (a.space === 'ops' && b.space === 'ops') {
    return a.category === b.category && a.subTab === b.subTab;
  }
  if (a.space === 'workspace' && b.space === 'workspace') {
    if (a.page !== b.page) {
      return false;
    }
    switch (a.page) {
      case 'home':
      case 'settings':
        return true;
      case 'conversations':
        return (
          b.page === 'conversations' &&
          a.threadId === b.threadId &&
          a.taskId === b.taskId &&
          a.draftGoal === b.draftGoal
        );
      case 'tasks':
        return b.page === 'tasks' && a.filter === b.filter;
      case 'task-detail':
        return b.page === 'task-detail' && a.taskId === b.taskId;
      case 'approvals':
        return b.page === 'approvals' && a.tab === b.tab;
      case 'deliverables':
        return b.page === 'deliverables' && a.taskId === b.taskId;
    }
  }
  return false;
}

export interface RouterContextValue {
  readonly route: AppRoute;
  readonly navigate: (next: AppRoute) => void;
  readonly replace: (next: AppRoute) => void;
  readonly goBack: (fallback?: AppRoute) => void;
}

const RouterContext = createContext<RouterContextValue | null>(null);

function readWindowHashRoute(): AppRoute {
  if (typeof window === 'undefined') {
    return DEFAULT_HOME_ROUTE;
  }
  return parseHashRoute(window.location.hash);
}

export interface RouterProviderProps {
  readonly children: ReactNode;
  readonly initialRoute?: AppRoute;
}

export function RouterProvider({ children, initialRoute }: RouterProviderProps) {
  const [route, setRoute] = useState<AppRoute>(() => initialRoute ?? readWindowHashRoute());
  const internalNavDepthRef = useRef<number>(0);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const syncFromHash = () => {
      const parsed = parseHashRoute(window.location.hash);
      setRoute((prev) => (routesEqual(prev, parsed) ? prev : parsed));
    };

    window.addEventListener('hashchange', syncFromHash);
    window.addEventListener('popstate', syncFromHash);
    return () => {
      window.removeEventListener('hashchange', syncFromHash);
      window.removeEventListener('popstate', syncFromHash);
    };
  }, []);

  const navigate = useCallback((next: AppRoute) => {
    const nextHash = serializeHashRoute(next);
    const normalized = parseHashRoute(nextHash);

    if (typeof window !== 'undefined') {
      if (window.location.hash !== nextHash) {
        internalNavDepthRef.current += 1;
        window.location.hash = nextHash;
      }
    }

    setRoute((prev) => (routesEqual(prev, normalized) ? prev : normalized));
  }, []);

  const replace = useCallback((next: AppRoute) => {
    const nextHash = serializeHashRoute(next);
    const normalized = parseHashRoute(nextHash);

    if (typeof window !== 'undefined' && window.location.hash !== nextHash) {
      try {
        window.history.replaceState(window.history.state, '', nextHash);
      } catch {
        window.location.replace(nextHash);
      }
    }

    setRoute((prev) => (routesEqual(prev, normalized) ? prev : normalized));
  }, []);

  const goBack = useCallback(
    (fallback?: AppRoute) => {
      if (typeof window !== 'undefined' && internalNavDepthRef.current > 0) {
        internalNavDepthRef.current -= 1;
        window.history.back();
        return;
      }
      navigate(fallback ?? DEFAULT_HOME_ROUTE);
    },
    [navigate],
  );

  const value = useMemo<RouterContextValue>(
    () => ({
      route,
      navigate,
      replace,
      goBack,
    }),
    [route, navigate, replace, goBack],
  );

  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useRouter(): RouterContextValue {
  const ctx = useContext(RouterContext);
  if (ctx === null) {
    throw new Error('useRouter must be used within a RouterProvider');
  }
  return ctx;
}
