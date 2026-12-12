import { useCallback, useEffect, useRef, useState } from 'react';
import {
  connectExternalMcpServerApi,
  disconnectExternalMcpServerApi,
  fetchCapabilities,
  fetchExternalMcpServers,
  OpcApiError,
  openBrowserMcpLoginApi,
  publishCapabilityApi,
  quarantineCapabilityApi,
  reconnectExternalMcpServerApi,
  type CapabilityListEntryDto,
  type ConnectExternalMcpServerInput,
  type ExternalMcpServerDto,
  type OpenBrowserMcpLoginResponseDto,
  type ReconnectExternalMcpServerInput,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import {
  CapabilitiesTab,
  type McpCredentialResupplyPrompt,
} from '../../components/CapabilitiesTab';
import { Badge, Button, ErrorState, LoadingState } from '../../design-system/components';
import { useOpsRefresh } from '../../layouts/OperationsLayout';
import './ops-shared.css';

interface InlineErrorNotice {
  readonly title: string;
  readonly message: string;
  readonly isForbidden?: boolean;
}

function isAbortException(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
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

function isConflictOrStoppedError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 409 || err.code === 'CONFLICT_CAS' || err.code === 'COMPANY_STOPPED')
  );
}

function extractCredentialResupplyKeys(details: unknown): readonly string[] {
  if (typeof details !== 'object' || details === null || !('redactedKeys' in details)) {
    return [];
  }
  const rawKeys = (details as { readonly redactedKeys?: unknown }).redactedKeys;
  if (!Array.isArray(rawKeys)) {
    return [];
  }
  return rawKeys.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function isCredentialResupplyError(err: unknown): err is OpcApiError {
  if (!(err instanceof OpcApiError) || err.status !== 400 || err.code !== 'VALIDATION_ERROR') {
    return false;
  }
  if (/requires fresh operator credentials/i.test(err.message)) {
    return true;
  }
  return (
    typeof err.details === 'object' &&
    err.details !== null &&
    'redactedKeys' in err.details &&
    Array.isArray((err.details as { readonly redactedKeys?: unknown }).redactedKeys)
  );
}

function formatApiErrorNotice(label: string, err: unknown): InlineErrorNotice {
  if (err instanceof OpcApiError) {
    if (isForbiddenApiError(err)) {
      return {
        title: `${label}: Access Denied (${err.code})`,
        message: err.message,
        isForbidden: true,
      };
    }
    return {
      title: `${label}: ${err.code} (HTTP ${err.status})`,
      message: err.message,
    };
  }
  return {
    title: `${label}: Request Failed`,
    message: err instanceof Error ? err.message : 'Unable to complete request. Please retry.',
  };
}

export function OpsCapabilitiesMcpPage() {
  const { token, authStatus, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const { guardState, guardStale, markGuardStale } = useWorkspaceData();
  const { opsRefreshSeq } = useOpsRefresh();

  const [capabilities, setCapabilities] = useState<readonly CapabilityListEntryDto[]>([]);
  const [mcpServers, setMcpServers] = useState<readonly ExternalMcpServerDto[]>([]);
  const [browserProfilesBaseDir, setBrowserProfilesBaseDir] = useState<string>('');

  const [loading, setLoading] = useState<boolean>(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState<boolean>(false);
  const [loadErrors, setLoadErrors] = useState<readonly InlineErrorNotice[]>([]);
  const [actionError, setActionError] = useState<InlineErrorNotice | null>(null);
  const [busyAction, setBusyAction] = useState<boolean>(false);
  const [credentialResupplyPrompt, setCredentialResupplyPrompt] =
    useState<McpCredentialResupplyPrompt | null>(null);
  const resupplyPromptSeqRef = useRef<number>(0);

  const tokenRef = useRef<string>(token);
  tokenRef.current = token;

  const loadSeqRef = useRef<number>(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  const isGuardActive = guardState === 'active' && !guardStale;
  const mutationsBlocked = !isGuardActive;

  useEffect(() => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    loadSeqRef.current += 1;

    setCapabilities([]);
    setMcpServers([]);
    setBrowserProfilesBaseDir('');
    setLoadErrors([]);
    setActionError(null);
    setBusyAction(false);
    setCredentialResupplyPrompt(null);
    setHasLoadedOnce(false);
    setLoading(true);
  }, [sessionGen]);

  const loadCategoryData = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (authStatus !== 'authenticated' || reqToken.length === 0) {
      setLoading(false);
      return;
    }

    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const reqSeq = ++loadSeqRef.current;

    setLoading(true);

    try {
      const [capsRes, mcpRes] = await Promise.allSettled([
        fetchCapabilities(reqToken, controller.signal),
        fetchExternalMcpServers(reqToken, controller.signal),
      ]);

      if (
        controller.signal.aborted ||
        getLiveSessionGen() !== reqGen ||
        loadSeqRef.current !== reqSeq
      ) {
        return;
      }

      if (
        (capsRes.status === 'rejected' && isUnauthorizedApiError(capsRes.reason)) ||
        (mcpRes.status === 'rejected' && isUnauthorizedApiError(mcpRes.reason))
      ) {
        handleUnauthorized(undefined, reqGen);
        return;
      }

      const nextErrors: InlineErrorNotice[] = [];

      if (capsRes.status === 'fulfilled') {
        setCapabilities(capsRes.value);
      } else if (!isAbortException(capsRes.reason)) {
        if (isForbiddenApiError(capsRes.reason)) {
          setCapabilities([]);
        }
        nextErrors.push(formatApiErrorNotice('Capabilities Registry', capsRes.reason));
      }

      if (mcpRes.status === 'fulfilled') {
        setMcpServers(mcpRes.value.servers);
        setBrowserProfilesBaseDir(mcpRes.value.browserProfilesBaseDir);
      } else if (!isAbortException(mcpRes.reason)) {
        if (isForbiddenApiError(mcpRes.reason)) {
          setMcpServers([]);
          setBrowserProfilesBaseDir('');
        }
        nextErrors.push(formatApiErrorNotice('External MCP Servers', mcpRes.reason));
      }

      setLoadErrors(nextErrors);
      setHasLoadedOnce(true);
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen && loadSeqRef.current === reqSeq) {
        setLoading(false);
      }
    }
  }, [authStatus, getLiveSessionGen, handleUnauthorized]);

  useEffect(() => {
    void loadCategoryData();
    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
    };
  }, [loadCategoryData, sessionGen, opsRefreshSeq]);

  const reportValidationError = useCallback((message: string) => {
    setActionError({ title: 'Validation Error', message });
  }, []);

  const runMutation = useCallback(
    async <T,>(
      actionLabel: string,
      fn: (reqToken: string) => Promise<T>,
    ): Promise<
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly err?: unknown }
    > => {
      if (mutationsBlocked) {
        setActionError({
          title: 'Mutation Blocked by Guard State',
          message:
            guardState === 'stopped'
              ? 'Company is currently STOPPED. Rearm the company before publishing, quarantining, or connecting MCP servers.'
              : 'Guard state is currently syncing or unavailable. Wait for sync to complete before mutating.',
        });
        return { ok: false };
      }

      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0) {
        return { ok: false };
      }

      setBusyAction(true);
      setActionError(null);

      try {
        const value = await fn(reqToken);
        if (getLiveSessionGen() !== reqGen) {
          return { ok: false };
        }
        await loadCategoryData();
        return { ok: true, value };
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen || isAbortException(err)) {
          return { ok: false };
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return { ok: false };
        }
        if (isConflictOrStoppedError(err)) {
          markGuardStale(reqGen);
          void loadCategoryData();
        }
        setActionError(formatApiErrorNotice(actionLabel, err));
        return { ok: false, err };
      } finally {
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [
      getLiveSessionGen,
      guardState,
      handleUnauthorized,
      loadCategoryData,
      markGuardStale,
      mutationsBlocked,
    ],
  );

  const handleConnectMcpServer = useCallback(
    async (input: ConnectExternalMcpServerInput): Promise<ExternalMcpServerDto | null> => {
      const res = await runMutation('Connect MCP Server', async (reqToken) =>
        await connectExternalMcpServerApi(reqToken, input),
      );
      return res.ok ? res.value : null;
    },
    [runMutation],
  );

  const handleOpenBrowserLogin = useCallback(
    async (serverId: string, url: string): Promise<OpenBrowserMcpLoginResponseDto | null> => {
      const res = await runMutation('Open Browser Login', async (reqToken) =>
        await openBrowserMcpLoginApi(reqToken, serverId, url),
      );
      return res.ok ? res.value : null;
    },
    [runMutation],
  );

  const handleReconnectMcpServer = useCallback(
    async (
      serverId: string,
      input?: ReconnectExternalMcpServerInput,
    ): Promise<ExternalMcpServerDto | null> => {
      const res = await runMutation('Reconnect MCP Server', async (reqToken) =>
        await reconnectExternalMcpServerApi(reqToken, serverId, input ?? {}),
      );
      if (res.ok) {
        setCredentialResupplyPrompt(null);
        return res.value;
      }
      if (isCredentialResupplyError(res.err)) {
        resupplyPromptSeqRef.current += 1;
        setCredentialResupplyPrompt({
          serverId,
          message: res.err.message,
          redactedKeys: extractCredentialResupplyKeys(res.err.details),
          seq: resupplyPromptSeqRef.current,
        });
      }
      return null;
    },
    [runMutation],
  );

  return (
    <div className="ops-page">
      <div className="ops-page-header">
        <div className="ops-page-heading">
          <div className="ops-page-title-row">
            <h2 className="ops-page-title">能力注册表与外部 MCP（Capabilities &amp; Skills）</h2>
            <Badge tone="info" size="sm">
              {capabilities.length} 项能力 · {mcpServers.length} 个 MCP 连接器
            </Badge>
          </div>
          <p className="ops-page-subtitle">
            管理外部 MCP 连接器、托管浏览器登录配置，以及 8 类能力注册表的灰度发布（CANARY / ACTIVE）与隔离控制。
          </p>
        </div>
        <div className="ops-page-actions">
          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            onClick={() => void loadCategoryData()}
          >
            刷新视图
          </Button>
        </div>
      </div>

      <div className="ops-page-banners">
        {mutationsBlocked ? (
          <div className="ops-guard-notice" role="status">
            {guardState === 'stopped'
              ? 'Company is STOPPED: capability publishing, quarantine, and MCP connector mutations are blocked until Rearm.'
              : 'Company guard state is syncing or unavailable: mutating actions are temporarily blocked.'}
          </div>
        ) : null}

        {actionError !== null ? (
          <ErrorState
            compact
            title={actionError.title}
            message={actionError.message}
            onDismiss={() => setActionError(null)}
          />
        ) : null}

        {loadErrors.map((err, idx) => (
          <ErrorState
            key={`${err.title}-${idx}`}
            compact
            title={err.title}
            message={err.message}
            {...(err.isForbidden !== true ? { onRetry: () => void loadCategoryData() } : {})}
          />
        ))}
      </div>

      {loading && !hasLoadedOnce ? (
        <LoadingState label="Loading capabilities registry and MCP server connectors..." rows={4} />
      ) : (
        <div className="ops-section-stack">
          <CapabilitiesTab
            capabilities={capabilities}
            mcpServers={mcpServers}
            browserProfilesBaseDir={browserProfilesBaseDir}
            busyAction={busyAction}
            guardBlocked={!isGuardActive}
            onValidationError={reportValidationError}
            onPublishCapability={async (capId, capVersionId, targetStatus) => {
              const res = await runMutation('Publish Capability', async (reqToken) => {
                await publishCapabilityApi(
                  reqToken,
                  capId,
                  capVersionId,
                  targetStatus,
                  `Published ${targetStatus} via Founder Console v1.3`,
                );
              });
              return res.ok;
            }}
            onQuarantineCapability={async (capId, action, reason, versionId) => {
              const res = await runMutation('Quarantine Capability', async (reqToken) => {
                await quarantineCapabilityApi(reqToken, capId, action, reason, versionId);
              });
              return res.ok;
            }}
            onConnectMcpServer={handleConnectMcpServer}
            onReconnectMcpServer={handleReconnectMcpServer}
            credentialResupplyPrompt={credentialResupplyPrompt}
            onDismissCredentialResupplyPrompt={() => setCredentialResupplyPrompt(null)}
            onDisconnectMcpServer={async (serverId) => {
              const res = await runMutation('Disconnect MCP Server', async (reqToken) => {
                await disconnectExternalMcpServerApi(reqToken, serverId);
              });
              return res.ok;
            }}
            onOpenBrowserLogin={handleOpenBrowserLogin}
          />
        </div>
      )}
    </div>
  );
}
