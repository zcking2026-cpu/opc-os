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
import {
  fetchSessionIdentity,
  OpcApiError,
  type SessionIdentityDto,
} from '../../api';

export type AuthStatus =
  | 'disconnected'
  | 'connecting'
  | 'authenticated'
  | 'unauthorized'
  | 'error';

export interface AuthContextValue {
  readonly token: string;
  readonly session: SessionIdentityDto | null;
  readonly authStatus: AuthStatus;
  readonly authError: string | null;
  readonly sessionGen: number;
  readonly getLiveSessionGen: () => number;
  readonly connect: (token: string) => Promise<boolean>;
  readonly disconnect: () => void;
  /**
   * ONLY call on HTTP 401 / UNAUTHORIZED returned by authenticated Bearer API calls.
   * NEVER invoke for isolated media-ticket content 401 errors (INV-7).
   */
  readonly handleUnauthorized: (message?: string, expectedSessionGen?: number) => void;
  readonly retryConnect: () => Promise<boolean>;
}

export const FOUNDER_TOKEN_STORAGE_KEY = 'opc_founder_token';
export const ACTIVE_THREAD_STORAGE_PREFIX = 'opc_desk_active_thread::';

export function isUnauthorizedApiError(err: unknown): boolean {
  return err instanceof OpcApiError && (err.status === 401 || err.code === 'UNAUTHORIZED');
}

function readStoredToken(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  try {
    return (window.sessionStorage.getItem(FOUNDER_TOKEN_STORAGE_KEY) ?? '').trim();
  } catch {
    return '';
  }
}

function writeStoredToken(token: string): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.sessionStorage.setItem(FOUNDER_TOKEN_STORAGE_KEY, token);
  } catch {
    // Ignore storage quota or restricted context exceptions
  }
}

function clearActiveThreadKeys(): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (key !== null && key.startsWith(ACTIVE_THREAD_STORAGE_PREFIX)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access exceptions
  }
}

function clearSessionSecrets(): void {
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(FOUNDER_TOKEN_STORAGE_KEY);
    } catch {
      // Ignore storage access exceptions
    }
  }
  clearActiveThreadKeys();
}

function formatAuthFailureMessage(err: unknown): string {
  if (err instanceof OpcApiError) {
    if (err.status === 401 || err.code === 'UNAUTHORIZED') {
      return '登录凭据无效或已过期，请重新输入有效的访问令牌。';
    }
    if (err.status === 403 || err.code === 'FORBIDDEN') {
      return '当前访问令牌无权访问控制台会话信息。';
    }
    return err.message.trim().length > 0
      ? err.message
      : `认证请求失败（HTTP ${err.status}），请稍后重试。`;
  }
  return '无法连接到服务端验证身份，请检查网络或服务状态后重试。';
}

const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps {
  readonly children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const initialTokenRef = useRef<string>(readStoredToken());
  const hasInitialToken = initialTokenRef.current.length > 0;

  const [token, setToken] = useState<string>(() => initialTokenRef.current);
  const [session, setSession] = useState<SessionIdentityDto | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus>(() =>
    hasInitialToken ? 'connecting' : 'disconnected',
  );
  const [authError, setAuthError] = useState<string | null>(null);
  const [sessionGen, setSessionGen] = useState<number>(() => (hasInitialToken ? 1 : 0));

  const sessionGenRef = useRef<number>(hasInitialToken ? 1 : 0);
  const activeTokenRef = useRef<string>(initialTokenRef.current);
  const authAbortRef = useRef<AbortController | null>(null);
  const manualActionRef = useRef<boolean>(false);

  const abortPendingAuth = useCallback(() => {
    if (authAbortRef.current !== null) {
      authAbortRef.current.abort();
      authAbortRef.current = null;
    }
  }, []);

  const verifyToken = useCallback(
    async (
      trimmedToken: string,
      reqGen: number,
      controller: AbortController,
    ): Promise<boolean> => {
      try {
        const identity = await fetchSessionIdentity(trimmedToken, controller.signal);
        if (controller.signal.aborted || sessionGenRef.current !== reqGen) {
          return false;
        }
        if (authAbortRef.current === controller) {
          authAbortRef.current = null;
        }
        setSession(identity);
        setAuthStatus('authenticated');
        setAuthError(null);
        return true;
      } catch (err: unknown) {
        if (controller.signal.aborted || sessionGenRef.current !== reqGen) {
          return false;
        }
        if (authAbortRef.current === controller) {
          authAbortRef.current = null;
        }
        if (isUnauthorizedApiError(err)) {
          clearSessionSecrets();
          const evictedGen = sessionGenRef.current + 1;
          sessionGenRef.current = evictedGen;
          activeTokenRef.current = '';
          setSessionGen(evictedGen);
          setToken('');
          setSession(null);
          setAuthStatus('unauthorized');
          setAuthError(formatAuthFailureMessage(err));
          return false;
        }
        setSession(null);
        setAuthStatus('error');
        setAuthError(formatAuthFailureMessage(err));
        return false;
      }
    },
    [],
  );

  // Hydrate an existing sessionStorage token once on mount (StrictMode-safe).
  useEffect(() => {
    const initialToken = initialTokenRef.current;
    if (initialToken.length === 0 || manualActionRef.current) {
      return;
    }
    abortPendingAuth();
    const controller = new AbortController();
    authAbortRef.current = controller;
    const reqGen = sessionGenRef.current;

    void verifyToken(initialToken, reqGen, controller);

    return () => {
      controller.abort();
      if (authAbortRef.current === controller) {
        authAbortRef.current = null;
      }
    };
  }, [abortPendingAuth, verifyToken]);

  const connect = useCallback(
    async (rawToken: string): Promise<boolean> => {
      const trimmed = rawToken.trim();
      if (trimmed.length === 0) {
        setAuthError('请输入有效的访问令牌。');
        return false;
      }

      manualActionRef.current = true;
      abortPendingAuth();

      if (activeTokenRef.current.length > 0 && activeTokenRef.current !== trimmed) {
        clearActiveThreadKeys();
      }
      writeStoredToken(trimmed);

      const nextGen = sessionGenRef.current + 1;
      sessionGenRef.current = nextGen;
      activeTokenRef.current = trimmed;

      setSessionGen(nextGen);
      setToken(trimmed);
      setSession(null);
      setAuthStatus('connecting');
      setAuthError(null);

      const controller = new AbortController();
      authAbortRef.current = controller;

      return await verifyToken(trimmed, nextGen, controller);
    },
    [abortPendingAuth, verifyToken],
  );

  const disconnect = useCallback(() => {
    manualActionRef.current = true;
    abortPendingAuth();
    clearSessionSecrets();

    const nextGen = sessionGenRef.current + 1;
    sessionGenRef.current = nextGen;
    activeTokenRef.current = '';

    setSessionGen(nextGen);
    setToken('');
    setSession(null);
    setAuthStatus('disconnected');
    setAuthError(null);
  }, [abortPendingAuth]);

  const getLiveSessionGen = useCallback((): number => sessionGenRef.current, []);

  const handleUnauthorized = useCallback(
    (message?: string, expectedSessionGen?: number) => {
      if (expectedSessionGen !== undefined && expectedSessionGen !== sessionGenRef.current) {
        return;
      }

      manualActionRef.current = true;
      abortPendingAuth();
      clearSessionSecrets();

      const nextGen = sessionGenRef.current + 1;
      sessionGenRef.current = nextGen;
      activeTokenRef.current = '';

      setSessionGen(nextGen);
      setToken('');
      setSession(null);
      setAuthStatus('unauthorized');
      setAuthError(
        message !== undefined && message.trim().length > 0
          ? message.trim()
          : '登录凭据已失效或未授权，请重新连接。',
      );
    },
    [abortPendingAuth],
  );

  const retryConnect = useCallback(async (): Promise<boolean> => {
    const current = activeTokenRef.current;
    if (current.length === 0) {
      return false;
    }
    return await connect(current);
  }, [connect]);

  const value = useMemo<AuthContextValue>(
    () => ({
      token,
      session,
      authStatus,
      authError,
      sessionGen,
      getLiveSessionGen,
      connect,
      disconnect,
      handleUnauthorized,
      retryConnect,
    }),
    [
      token,
      session,
      authStatus,
      authError,
      sessionGen,
      getLiveSessionGen,
      connect,
      disconnect,
      handleUnauthorized,
      retryConnect,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (ctx === null) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
