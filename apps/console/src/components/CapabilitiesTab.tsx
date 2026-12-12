import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  CAPABILITY_KINDS_LIST,
  formatMicroUsdString,
  type CapabilityKindDto,
  type CapabilityListEntryDto,
  type ConnectExternalMcpServerInput,
  type ExternalMcpServerDto,
  type OpenBrowserMcpLoginResponseDto,
  type ReconnectExternalMcpServerInput,
} from '../api';
import { formatBpsPercent } from '../form-utils';
import { ConfirmDialog } from '../design-system/components';

export interface McpCredentialResupplyPrompt {
  readonly serverId: string;
  readonly message: string;
  readonly redactedKeys: readonly string[];
  readonly seq: number;
}

export interface CapabilitiesTabProps {
  readonly capabilities: readonly CapabilityListEntryDto[];
  readonly mcpServers: readonly ExternalMcpServerDto[];
  readonly browserProfilesBaseDir: string;
  readonly busyAction: boolean;
  readonly guardBlocked?: boolean | undefined;
  readonly onValidationError: (message: string) => void;
  readonly onPublishCapability: (
    capabilityId: string,
    capabilityVersionId: string,
    targetStatus: 'CANARY' | 'ACTIVE',
  ) => Promise<boolean>;
  readonly onQuarantineCapability: (
    capabilityId: string,
    action: 'QUARANTINE' | 'REVOKE',
    reason: string,
    versionId?: string,
  ) => Promise<boolean>;
  readonly onConnectMcpServer: (
    input: ConnectExternalMcpServerInput,
  ) => Promise<ExternalMcpServerDto | null>;
  readonly onReconnectMcpServer?: (
    serverId: string,
    input?: ReconnectExternalMcpServerInput,
  ) => Promise<ExternalMcpServerDto | null>;
  readonly credentialResupplyPrompt?: McpCredentialResupplyPrompt | null | undefined;
  readonly onDismissCredentialResupplyPrompt?: () => void;
  readonly onDisconnectMcpServer: (serverId: string) => Promise<boolean>;
  readonly onOpenBrowserLogin: (
    serverId: string,
    url: string,
  ) => Promise<OpenBrowserMcpLoginResponseDto | null>;
}

const MCP_SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const FORBIDDEN_CREDENTIAL_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function parseCredentialKeyValueInput(
  raw: string,
  fieldLabel: string,
):
  | { readonly ok: true; readonly record: Record<string, string> | undefined }
  | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, record: undefined };
  }
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        message: `${fieldLabel} JSON 格式无效，请输入 JSON 对象或每行 KEY=VALUE。`,
      };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        ok: false,
        message: `${fieldLabel} JSON 必须是键值对对象（例如 {"KEY": "value"}）。`,
      };
    }
    const result: Record<string, string> = {};
    for (const key of Object.getOwnPropertyNames(parsed)) {
      if (FORBIDDEN_CREDENTIAL_RECORD_KEYS.has(key)) {
        return { ok: false, message: `${fieldLabel} 包含保留字段名「${key}」。` };
      }
      const trimmedKey = key.trim();
      if (trimmedKey.length === 0 || trimmedKey.includes('\0')) {
        return { ok: false, message: `${fieldLabel} 包含无效的键名。` };
      }
      const val = (parsed as Record<string, unknown>)[key];
      if (typeof val !== 'string') {
        return { ok: false, message: `${fieldLabel} 字段「${trimmedKey}」的值必须是字符串。` };
      }
      if (val.includes('\0')) {
        return { ok: false, message: `${fieldLabel} 字段「${trimmedKey}」包含非法控制字符。` };
      }
      result[trimmedKey] = val;
    }
    if (Object.keys(result).length === 0) {
      return {
        ok: false,
        message: `${fieldLabel} JSON 对象不能为空，请填写至少一个键值对或留空。`,
      };
    }
    return { ok: true, record: result };
  }

  const lines = trimmed.split(/\r?\n/);
  const result: Record<string, string> = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line.length === 0) {
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) {
      return {
        ok: false,
        message: `${fieldLabel} 第 ${i + 1} 行格式无效，每行需使用 KEY=VALUE 格式。`,
      };
    }
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (key.length === 0 || FORBIDDEN_CREDENTIAL_RECORD_KEYS.has(key)) {
      return {
        ok: false,
        message: `${fieldLabel} 第 ${i + 1} 行包含空键名或保留字段名。`,
      };
    }
    if (key.includes('\0') || val.includes('\0')) {
      return {
        ok: false,
        message: `${fieldLabel} 第 ${i + 1} 行包含非法控制字符。`,
      };
    }
    result[key] = val;
  }
  if (Object.keys(result).length === 0) {
    return { ok: true, record: undefined };
  }
  return { ok: true, record: result };
}

const DEFAULT_LOGIN_URL = 'https://creator.xiaohongshu.com';

function parseCustomArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const args: string[] = [];
  let current = '';
  let quoteChar: '"' | "'" | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quoteChar !== null) {
      if (ch === quoteChar) {
        quoteChar = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      continue;
    }
    if (ch === ',' || /\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

export function parseStdioReconnectArgsInput(
  raw: string,
): { readonly ok: true; readonly args: readonly string[] | undefined } | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, args: undefined };
  }
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, message: 'Stdio Args JSON 数组格式无效，请提供字符串数组（如 ["--flag", ""]）。' };
    }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
      return { ok: false, message: 'Stdio Args JSON 必须为字符串数组（每个元素均为 string）。' };
    }
    if (parsed.length === 0) {
      return { ok: false, message: 'Stdio Args 数组不能为空。' };
    }
    if (parsed.length > 64) {
      return { ok: false, message: 'Stdio Args 最多支持 64 个参数。' };
    }
    return { ok: true, args: parsed };
  }
  const parsedArgs = parseCustomArgs(raw);
  if (parsedArgs.length === 0) {
    return { ok: false, message: 'Stdio Args 格式无效。' };
  }
  if (parsedArgs.length > 64) {
    return { ok: false, message: 'Stdio Args 最多支持 64 个参数。' };
  }
  return { ok: true, args: parsedArgs };
}

function getMcpStatusPillClass(status: ExternalMcpServerDto['status']): string {
  switch (status) {
    case 'connected':
      return 'pill-emerald';
    case 'connecting':
      return 'pill-sky';
    case 'error':
      return 'pill-crimson';
    case 'disconnected':
    default:
      return 'pill-muted';
  }
}

function buildMcpConnectNotice(
  transportLabel: string,
  server: ExternalMcpServerDto,
): { readonly tone: 'info' | 'warn'; readonly text: string } {
  if (server.status === 'connected') {
    return {
      tone: 'info',
      text: `已连接 ${transportLabel} MCP「${server.displayName}」(${server.serverId})，注册 ${server.toolCount} 个工具。`,
    };
  }
  const statusLabel = server.status === 'error' ? '连接失败' : `未连接（${server.status}）`;
  const detail =
    typeof server.lastError === 'string' && server.lastError.trim().length > 0
      ? `：${server.lastError.trim()}`
      : '';
  return {
    tone: 'warn',
    text: `${transportLabel} MCP「${server.displayName}」(${server.serverId})${statusLabel}${detail}`,
  };
}

function describeCapabilityRiskTierHint(riskTier: string): string {
  switch (riskTier.trim().toUpperCase()) {
    case 'T0':
      return '本地只读';
    case 'T1':
      return '低风险';
    case 'T2':
      return '中风险';
    case 'T3':
      return '高风险需审批';
    case 'T4':
    case 'T5':
      return '极高风险需审批';
    default:
      return '需核验风险';
  }
}

function describeCapabilitySideEffectHint(sideEffect: string): string {
  return sideEffect.trim().toLowerCase() === 'write' ? '可写入' : '只读';
}

export function CapabilitiesTab(props: CapabilitiesTabProps) {
  const {
    capabilities,
    mcpServers,
    browserProfilesBaseDir,
    busyAction,
    guardBlocked = false,
    onValidationError,
    onPublishCapability,
    onQuarantineCapability,
    onConnectMcpServer,
    onReconnectMcpServer,
    credentialResupplyPrompt,
    onDismissCredentialResupplyPrompt,
    onDisconnectMcpServer,
    onOpenBrowserLogin,
  } = props;

  const ordinaryMutationDisabled = Boolean(busyAction) || Boolean(guardBlocked);

  // Managed Browser MCP preset form state
  const [browserProfileName, setBrowserProfileName] = useState<string>('default');
  const [browserKind, setBrowserKind] = useState<'chrome' | 'msedge'>('chrome');
  const [browserServerId, setBrowserServerId] = useState<string>('browser');

  // Custom MCP Server form state
  const [customTransport, setCustomTransport] = useState<'stdio' | 'http'>('stdio');
  const [customServerId, setCustomServerId] = useState<string>('');
  const [customDisplayName, setCustomDisplayName] = useState<string>('');
  const [customCommand, setCustomCommand] = useState<string>('');
  const [customArgsRaw, setCustomArgsRaw] = useState<string>('');
  const [customUrl, setCustomUrl] = useState<string>('');

  // Ephemeral-only Credential Resupply Reconnect state (never persisted to storage or URL)
  const [resupplyOpen, setResupplyOpen] = useState<boolean>(false);
  const [resupplyServerId, setResupplyServerId] = useState<string>('');
  const [resupplyTransport, setResupplyTransport] = useState<'http' | 'stdio'>('http');
  const [resupplyUrl, setResupplyUrl] = useState<string>('');
  const [resupplyHeadersRaw, setResupplyHeadersRaw] = useState<string>('');
  const [resupplyEnvRaw, setResupplyEnvRaw] = useState<string>('');
  const [resupplyArgsRaw, setResupplyArgsRaw] = useState<string>('');
  const [resupplyHintKeys, setResupplyHintKeys] = useState<readonly string[]>([]);
  const [resupplyPromptMsg, setResupplyPromptMsg] = useState<string | null>(null);

  // Per-server UI state
  const [expandedToolsByServer, setExpandedToolsByServer] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [loginUrlByServer, setLoginUrlByServer] = useState<Readonly<Record<string, string>>>({});
  const [mcpNotice, setMcpNotice] = useState<{
    readonly tone: 'info' | 'warn';
    readonly text: string;
  } | null>(null);

  // Unified capability registry filters
  const [kindFilter, setKindFilter] = useState<'ALL' | CapabilityKindDto>('ALL');
  const [enabledOnly, setEnabledOnly] = useState<boolean>(false);
  const [selectedVersionByCap, setSelectedVersionByCap] = useState<Record<string, string>>({});
  const [reasonInput, setReasonInput] = useState<string>(
    'Operator governance action via Console v1.3',
  );
  const [pendingConfirm, setPendingConfirm] = useState<
    | {
        readonly kind: 'disconnect_mcp';
        readonly serverId: string;
        readonly displayName: string;
        readonly toolCount: number;
      }
    | {
        readonly kind: 'quarantine_cap';
        readonly capabilityId: string;
        readonly slug: string;
        readonly action: 'QUARANTINE' | 'REVOKE';
        readonly reason: string;
      }
    | null
  >(null);

  const totalExternalTools = useMemo(
    () => mcpServers.reduce((acc, s) => acc + s.toolCount, 0),
    [mcpServers],
  );

  const filteredCapabilities = useMemo(
    () =>
      capabilities.filter((entry) => {
        if (kindFilter !== 'ALL' && entry.capability.kind !== kindFilter) {
          return false;
        }
        if (enabledOnly && (!entry.head.enabled || entry.head.quarantined)) {
          return false;
        }
        return true;
      }),
    [capabilities, kindFilter, enabledOnly],
  );

  const handleLaunchManagedBrowser = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    const serverId = browserServerId.trim();
    const profileName = browserProfileName.trim();
    if (serverId.length === 0) {
      onValidationError('Server ID is required to launch Managed Browser MCP.');
      return;
    }
    if (profileName.length === 0) {
      onValidationError('Profile name is required to launch Managed Browser MCP.');
      return;
    }
    setMcpNotice(null);
    const server = await onConnectMcpServer({
      preset: 'playwright-browser',
      serverId,
      displayName: `Managed Browser (${profileName})`,
      profileName,
      browser: browserKind,
    });
    if (server !== null) {
      setMcpNotice(buildMcpConnectNotice('托管浏览器', server));
    }
  };

  const handleConnectCustomServer = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    const serverId = customServerId.trim();
    const displayName = customDisplayName.trim();
    if (serverId.length === 0) {
      onValidationError('Custom MCP Server ID is required.');
      return;
    }
    setMcpNotice(null);

    if (customTransport === 'stdio') {
      const command = customCommand.trim();
      if (command.length === 0) {
        onValidationError('Stdio MCP command is required.');
        return;
      }
      const parsedArgs = parseCustomArgs(customArgsRaw);
      const server = await onConnectMcpServer({
        transport: 'stdio',
        serverId,
        ...(displayName.length > 0 ? { displayName } : {}),
        command,
        ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
      });
      if (server !== null) {
        if (server.status === 'connected') {
          setCustomServerId('');
          setCustomDisplayName('');
          setCustomCommand('');
          setCustomArgsRaw('');
        }
        setMcpNotice(buildMcpConnectNotice('Stdio', server));
      }
      return;
    }

    const url = customUrl.trim();
    if (url.length === 0 || !/^https?:\/\//i.test(url)) {
      onValidationError('HTTP MCP URL must start with http:// or https://.');
      return;
    }
    const server = await onConnectMcpServer({
      transport: 'http',
      serverId,
      ...(displayName.length > 0 ? { displayName } : {}),
      url,
    });
    if (server !== null) {
      if (server.status === 'connected') {
        setCustomServerId('');
        setCustomDisplayName('');
        setCustomUrl('');
      }
      setMcpNotice(buildMcpConnectNotice('HTTP', server));
    }
  };

  const clearResupplySecrets = (): void => {
    setResupplyUrl('');
    setResupplyHeadersRaw('');
    setResupplyEnvRaw('');
    setResupplyArgsRaw('');
  };

  const closeResupplyPanel = (): void => {
    clearResupplySecrets();
    setResupplyServerId('');
    setResupplyHintKeys([]);
    setResupplyPromptMsg(null);
    setResupplyOpen(false);
    onDismissCredentialResupplyPrompt?.();
  };

  const openResupplyForServer = (srv?: ExternalMcpServerDto): void => {
    clearResupplySecrets();
    setResupplyHintKeys([]);
    setResupplyPromptMsg(null);
    if (srv !== undefined) {
      setResupplyServerId(srv.serverId);
      setResupplyTransport(srv.transport);
    } else {
      setResupplyServerId('');
      setResupplyTransport('http');
    }
    setResupplyOpen(true);
  };

  useEffect(() => {
    if (credentialResupplyPrompt === null || credentialResupplyPrompt === undefined) {
      return;
    }
    const matched = mcpServers.find((s) => s.serverId === credentialResupplyPrompt.serverId);
    const inferredTransport: 'http' | 'stdio' =
      matched?.transport ??
      (credentialResupplyPrompt.redactedKeys.some(
        (key) => key === 'args' || (!key.startsWith('url:') && /^[A-Z0-9_]+$/.test(key)),
      )
        ? 'stdio'
        : 'http');
    clearResupplySecrets();
    setResupplyServerId(credentialResupplyPrompt.serverId);
    setResupplyTransport(inferredTransport);
    setResupplyHintKeys(credentialResupplyPrompt.redactedKeys);
    setResupplyPromptMsg(credentialResupplyPrompt.message);
    setResupplyOpen(true);
  }, [credentialResupplyPrompt?.seq]);

  const handleReconnectServer = async (serverId: string): Promise<void> => {
    if (onReconnectMcpServer === undefined) {
      return;
    }
    setMcpNotice(null);
    const server = await onReconnectMcpServer(serverId);
    if (server !== null) {
      setMcpNotice(buildMcpConnectNotice('重连', server));
    }
  };

  const handleReconnectWithCredentials = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled || onReconnectMcpServer === undefined) {
      return;
    }
    const serverId = resupplyServerId.trim();
    if (serverId.length === 0) {
      onValidationError('请输入已保存的 MCP Server ID。');
      return;
    }
    if (!MCP_SERVER_ID_PATTERN.test(serverId)) {
      onValidationError(
        'Server ID 需为 1-32 位字母或数字开头，且仅包含字母、数字、连字符或下划线。',
      );
      return;
    }

    let payload: ReconnectExternalMcpServerInput;
    if (resupplyTransport === 'http') {
      const trimmedUrl = resupplyUrl.trim();
      if (trimmedUrl.length > 0 && !/^https?:\/\//i.test(trimmedUrl)) {
        onValidationError('HTTP 重连 Endpoint URL 必须以 http:// 或 https:// 开头。');
        return;
      }
      const parsedHeaders = parseCredentialKeyValueInput(resupplyHeadersRaw, 'HTTP Headers');
      if (!parsedHeaders.ok) {
        onValidationError(parsedHeaders.message);
        return;
      }
      if (trimmedUrl.length === 0 && parsedHeaders.record === undefined) {
        onValidationError('HTTP 凭证重连请至少填写 Endpoint URL 覆盖或 HTTP Headers。');
        return;
      }
      payload = {
        ...(trimmedUrl.length > 0 ? { url: trimmedUrl } : {}),
        ...(parsedHeaders.record !== undefined ? { headers: parsedHeaders.record } : {}),
      };
    } else {
      const parsedEnv = parseCredentialKeyValueInput(resupplyEnvRaw, 'Stdio Env');
      if (!parsedEnv.ok) {
        onValidationError(parsedEnv.message);
        return;
      }
      const parsedArgsResult = parseStdioReconnectArgsInput(resupplyArgsRaw);
      if (!parsedArgsResult.ok) {
        onValidationError(parsedArgsResult.message);
        return;
      }
      const parsedArgs = parsedArgsResult.args ?? [];
      if (parsedEnv.record === undefined && parsedArgs.length === 0) {
        onValidationError('Stdio 凭证重连请至少填写环境变量（Env）或 Args 覆盖。');
        return;
      }
      payload = {
        ...(parsedEnv.record !== undefined ? { env: parsedEnv.record } : {}),
        ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
      };
    }

    setMcpNotice(null);
    const server = await onReconnectMcpServer(serverId, payload);
    if (server !== null) {
      closeResupplyPanel();
      setMcpNotice(buildMcpConnectNotice('带凭证重连', server));
    }
  };

  const handleDisconnectServer = async (serverId: string): Promise<void> => {
    setMcpNotice(null);
    const ok = await onDisconnectMcpServer(serverId);
    if (ok) {
      setMcpNotice({
        tone: 'info',
        text: `已断开 MCP Server「${serverId}」并卸载其外部工具。`,
      });
    }
  };

  const handleOpenLogin = async (serverId: string): Promise<void> => {
    const rawUrl = (loginUrlByServer[serverId] ?? DEFAULT_LOGIN_URL).trim();
    if (rawUrl.length === 0 || !/^https?:\/\//i.test(rawUrl)) {
      onValidationError('请输入以 http:// 或 https:// 开头的平台登录页 URL。');
      return;
    }
    setMcpNotice(null);
    const res = await onOpenBrowserLogin(serverId, rawUrl);
    if (res !== null) {
      setMcpNotice({
        tone: 'info',
        text: res.message || `已在托管浏览器 (${res.serverId}) 中打开 ${res.url}，请手动完成登录或扫码。`,
      });
    }
  };

  return (
    <div className="stack-col">
      {/* Top Panel: External MCP Connectors & Managed Browser (AI Ops View Only) */}
      <section className="panel">
        <div className="section-header">
          <div>
            <h2 className="section-title">External MCP Connectors &amp; Managed Browser</h2>
            {browserProfilesBaseDir.trim().length > 0 && (
              <div className="mono mcp-profiles-base">
                Profiles Base Dir: {browserProfilesBaseDir}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="pill pill-sky">{mcpServers.length} servers</span>
            <span className="pill pill-violet">{totalExternalTools} external tools</span>
          </div>
        </div>

        {mcpNotice !== null && (
          <div
            className={mcpNotice.tone === 'info' ? 'banner-info' : 'banner-warn'}
            role={mcpNotice.tone === 'warn' ? 'alert' : 'status'}
            data-testid="mcp-connect-notice"
            style={{ marginBottom: '12px' }}
          >
            {mcpNotice.text}
          </div>
        )}

        <div className="mcp-setup-grid">
          {/* One-click Managed Browser MCP Card */}
          <form
            className="mcp-preset-card"
            onSubmit={(e) => void handleLaunchManagedBrowser(e)}
          >
            <div className="mcp-card-head">
              <div>
                <h3 className="mcp-card-title">Playwright Managed Browser MCP</h3>
                <p className="mcp-card-sub">
                  一键启动本地可见浏览器（隔离持久化 Profile），支持人工扫码/登录平台后复用会话。
                </p>
              </div>
              <span className="pill pill-emerald">Preset</span>
            </div>

            <div className="mcp-form-row">
              <label className="field">
                <span>Profile Name</span>
                <input
                  type="text"
                  value={browserProfileName}
                  onChange={(e) => setBrowserProfileName(e.target.value)}
                  placeholder="default"
                  disabled={busyAction}
                />
              </label>
              <label className="field">
                <span>Browser</span>
                <select
                  value={browserKind}
                  onChange={(e) => setBrowserKind(e.target.value as 'chrome' | 'msedge')}
                  disabled={busyAction}
                >
                  <option value="chrome">chrome</option>
                  <option value="msedge">msedge</option>
                </select>
              </label>
              <label className="field">
                <span>Server ID</span>
                <input
                  type="text"
                  value={browserServerId}
                  onChange={(e) => setBrowserServerId(e.target.value)}
                  placeholder="browser"
                  disabled={busyAction}
                />
              </label>
            </div>

            <div className="mcp-card-footer">
              <button
                type="submit"
                className="btn btn-emerald"
                disabled={
                  ordinaryMutationDisabled ||
                  browserProfileName.trim().length === 0 ||
                  browserServerId.trim().length === 0
                }
              >
                {busyAction ? '启动中...' : '启动托管浏览器 MCP (Playwright)'}
              </button>
            </div>
          </form>

          {/* Connect Custom MCP Server Form */}
          <form
            className="mcp-custom-card"
            onSubmit={(e) => void handleConnectCustomServer(e)}
          >
            <div className="mcp-card-head">
              <div>
                <h3 className="mcp-card-title">Connect Custom MCP Server</h3>
                <p className="mcp-card-sub">
                  支持标准 Stdio 或 Streamable HTTP 协议动态接入任意外部 MCP 工具集。
                </p>
              </div>
              <div className="mcp-transport-toggle" role="tablist" aria-label="MCP Transport">
                <button
                  type="button"
                  role="tab"
                  aria-selected={customTransport === 'stdio'}
                  className={`mcp-transport-btn ${
                    customTransport === 'stdio' ? 'mcp-transport-btn-active' : ''
                  }`}
                  onClick={() => setCustomTransport('stdio')}
                  disabled={busyAction}
                >
                  Stdio
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={customTransport === 'http'}
                  className={`mcp-transport-btn ${
                    customTransport === 'http' ? 'mcp-transport-btn-active' : ''
                  }`}
                  onClick={() => setCustomTransport('http')}
                  disabled={busyAction}
                >
                  HTTP
                </button>
              </div>
            </div>

            <div className="mcp-form-row">
              <label className="field">
                <span>Server ID *</span>
                <input
                  type="text"
                  value={customServerId}
                  onChange={(e) => setCustomServerId(e.target.value)}
                  placeholder="e.g. filesystem"
                  disabled={busyAction}
                />
              </label>
              <label className="field field-wide">
                <span>Display Name</span>
                <input
                  type="text"
                  value={customDisplayName}
                  onChange={(e) => setCustomDisplayName(e.target.value)}
                  placeholder="Optional friendly label"
                  disabled={busyAction}
                />
              </label>
            </div>

            {customTransport === 'stdio' ? (
              <div className="mcp-form-row">
                <label className="field">
                  <span>Command *</span>
                  <input
                    type="text"
                    value={customCommand}
                    onChange={(e) => setCustomCommand(e.target.value)}
                    placeholder="npx / node / uvx"
                    disabled={busyAction}
                  />
                </label>
                <label className="field mcp-field-grow">
                  <span>Args (space or comma separated)</span>
                  <input
                    type="text"
                    value={customArgsRaw}
                    onChange={(e) => setCustomArgsRaw(e.target.value)}
                    placeholder="-y @modelcontextprotocol/server-everything"
                    disabled={busyAction}
                  />
                </label>
              </div>
            ) : (
              <div className="mcp-form-row">
                <label className="field mcp-field-grow">
                  <span>Endpoint URL *</span>
                  <input
                    type="url"
                    value={customUrl}
                    onChange={(e) => setCustomUrl(e.target.value)}
                    placeholder="https://example.com/mcp"
                    disabled={busyAction}
                  />
                </label>
              </div>
            )}

            <div className="mcp-card-footer">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={
                  ordinaryMutationDisabled ||
                  customServerId.trim().length === 0 ||
                  (customTransport === 'stdio'
                    ? customCommand.trim().length === 0
                    : customUrl.trim().length === 0)
                }
              >
                {busyAction ? '连接中...' : `连接 ${customTransport.toUpperCase()} MCP Server`}
              </button>
            </div>
          </form>
        </div>

        {/* Connected Servers List */}
        <div className="mcp-servers-section">
          <div className="mcp-subhead">
            <span className="section-title">Connected External MCP Servers</span>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <span className="ops-meta-mini">
                Discovered tools are registered live as <code>mcp.&lt;serverId&gt;.&lt;tool&gt;</code>
              </span>
              {onReconnectMcpServer !== undefined && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={ordinaryMutationDisabled}
                  onClick={() => {
                    if (resupplyOpen && resupplyServerId.trim().length === 0) {
                      closeResupplyPanel();
                    } else {
                      openResupplyForServer();
                    }
                  }}
                >
                  按 Server ID 恢复连接（凭证重连）
                </button>
              )}
            </div>
          </div>

          {resupplyOpen && onReconnectMcpServer !== undefined && (
            <form
              className="mcp-custom-card"
              data-testid="mcp-reconnect-credentials-panel"
              onSubmit={(e) => void handleReconnectWithCredentials(e)}
            >
              <div className="mcp-card-head">
                <div>
                  <h3 className="mcp-card-title">
                    带凭证重连已保存的 MCP Server（Reconnect with Credentials）
                  </h3>
                  <p className="mcp-card-sub">
                    用于重新激活含敏感凭证的外部 MCP 连接器（包括服务启动时因缺少凭证而跳过未加载的已保存{' '}
                    <code>serverId</code>）。所有凭证仅在当前内存提交后立即清空，绝不写入浏览器本地存储。
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busyAction}
                  onClick={closeResupplyPanel}
                >
                  关闭
                </button>
              </div>

              {(resupplyPromptMsg !== null || resupplyHintKeys.length > 0) && (
                <div className="banner-warn" role="alert">
                  {resupplyPromptMsg !== null ? <div>{resupplyPromptMsg}</div> : null}
                  {resupplyHintKeys.length > 0 ? (
                    <div className="mono" style={{ marginTop: '4px' }}>
                      待补充凭证字段：{resupplyHintKeys.join(', ')}
                    </div>
                  ) : null}
                </div>
              )}

              <div className="mcp-form-row">
                <label className="field">
                  <span>已保存 Server ID *</span>
                  <input
                    type="text"
                    value={resupplyServerId}
                    onChange={(e) => setResupplyServerId(e.target.value)}
                    placeholder="例如 secret_crm"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busyAction}
                  />
                </label>
                <label className="field">
                  <span>重连传输协议</span>
                  <select
                    value={resupplyTransport}
                    onChange={(e) => {
                      const nextTransport = e.target.value as 'http' | 'stdio';
                      setResupplyTransport(nextTransport);
                      clearResupplySecrets();
                    }}
                    disabled={busyAction}
                  >
                    <option value="http">HTTP (URL / Headers)</option>
                    <option value="stdio">Stdio (Env / Args)</option>
                  </select>
                </label>
              </div>

              {resupplyTransport === 'http' ? (
                <div className="mcp-form-row">
                  <label className="field mcp-field-grow">
                    <span>Endpoint URL 覆盖（选填，含凭证 URL 时填写）</span>
                    <input
                      type="url"
                      value={resupplyUrl}
                      onChange={(e) => setResupplyUrl(e.target.value)}
                      placeholder="https://example.com/mcp?token=..."
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busyAction}
                    />
                  </label>
                  <label className="field mcp-field-grow">
                    <span>HTTP Headers（每行 KEY=VALUE 或 JSON 对象，选填）</span>
                    <textarea
                      rows={3}
                      value={resupplyHeadersRaw}
                      onChange={(e) => setResupplyHeadersRaw(e.target.value)}
                      placeholder={'Authorization=Bearer ...\nX-API-Key=...'}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busyAction}
                    />
                  </label>
                </div>
              ) : (
                <div className="mcp-form-row">
                  <label className="field mcp-field-grow">
                    <span>Stdio Env 环境变量（每行 KEY=VALUE 或 JSON 对象）</span>
                    <textarea
                      rows={3}
                      value={resupplyEnvRaw}
                      onChange={(e) => setResupplyEnvRaw(e.target.value)}
                      placeholder={'API_TOKEN=...\nTENANT_KEY=...'}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busyAction}
                    />
                  </label>
                  <label className="field mcp-field-grow">
                    <span>Stdio Args 覆盖（空格或逗号分隔，选填）</span>
                    <input
                      type="text"
                      value={resupplyArgsRaw}
                      onChange={(e) => setResupplyArgsRaw(e.target.value)}
                      placeholder="--api-key ..."
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busyAction}
                    />
                  </label>
                </div>
              )}

              <div className="mcp-card-footer">
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={ordinaryMutationDisabled || resupplyServerId.trim().length === 0}
                >
                  {busyAction ? '重连中...' : '提交凭证并重连'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busyAction}
                  onClick={closeResupplyPanel}
                >
                  取消并清空凭证
                </button>
              </div>
            </form>
          )}

          {mcpServers.length === 0 ? (
            <div className="empty-state">
              暂无已连接的外部 MCP Server。可使用上方卡片一键启动托管浏览器或接入自定义 MCP。
            </div>
          ) : (
            <div className="mcp-server-list">
              {mcpServers.map((srv) => {
                const isToolsExpanded = expandedToolsByServer[srv.serverId] === true;
                const loginUrl = loginUrlByServer[srv.serverId] ?? DEFAULT_LOGIN_URL;

                return (
                  <div key={srv.serverId} className="mcp-server-card">
                    <div className="mcp-server-head">
                      <div className="mcp-server-ident">
                        <strong>{srv.displayName}</strong>
                        <span className="mono ops-meta-mini">({srv.serverId})</span>
                        <span className="pill pill-muted">{srv.transport}</span>
                        {srv.preset !== null && (
                          <span className="pill pill-violet">{srv.preset}</span>
                        )}
                        <span className={`pill ${getMcpStatusPillClass(srv.status)}`}>
                          {srv.status}
                        </span>
                        <span className="pill pill-sky">{srv.toolCount} tools</span>
                      </div>

                      <div className="mcp-server-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            setExpandedToolsByServer((prev) => ({
                              ...prev,
                              [srv.serverId]: !isToolsExpanded,
                            }))
                          }
                        >
                          {isToolsExpanded
                            ? '收起工具列表'
                            : `查看已发现工具 (${srv.tools.length})`}
                        </button>
                        {onReconnectMcpServer !== undefined && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={ordinaryMutationDisabled}
                              onClick={() => void handleReconnectServer(srv.serverId)}
                            >
                              重新连接
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={ordinaryMutationDisabled}
                              onClick={() => openResupplyForServer(srv)}
                            >
                              带凭证重连
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={ordinaryMutationDisabled}
                          onClick={() =>
                            setPendingConfirm({
                              kind: 'disconnect_mcp',
                              serverId: srv.serverId,
                              displayName: srv.displayName,
                              toolCount: srv.toolCount,
                            })
                          }
                        >
                          断开连接
                        </button>
                      </div>
                    </div>

                    <div className="mcp-server-meta mono">
                      {srv.profileDir !== undefined && srv.profileDir.length > 0 && (
                        <div>profileDir: {srv.profileDir}</div>
                      )}
                      {srv.command !== undefined && srv.command.length > 0 && (
                        <div>
                          command: {srv.command}
                          {srv.args !== undefined && srv.args.length > 0
                            ? ` ${srv.args.join(' ')}`
                            : ''}
                        </div>
                      )}
                      {srv.url !== undefined && srv.url.length > 0 && <div>url: {srv.url}</div>}
                      {srv.connectedAtIso !== null && (
                        <div>connectedAt: {srv.connectedAtIso}</div>
                      )}
                    </div>

                    {srv.lastError !== null && srv.lastError.trim().length > 0 && (
                      <div className="banner-warn mono" style={{ fontSize: '12px' }}>
                        Last Error: {srv.lastError}
                      </div>
                    )}

                    {/* Managed Browser Manual Login Bar */}
                    {srv.preset === 'playwright-browser' && srv.status === 'connected' && (
                      <div className="mcp-login-bar">
                        <div className="mcp-login-title">
                          打开平台登录页（手动扫码 / 登录）
                        </div>
                        <div className="mcp-login-controls">
                          <input
                            type="url"
                            className="mcp-login-url-input"
                            value={loginUrl}
                            disabled={busyAction}
                            placeholder={DEFAULT_LOGIN_URL}
                            aria-label={`Platform login URL for ${srv.serverId}`}
                            onChange={(e) => {
                              const nextUrl = e.target.value;
                              setLoginUrlByServer((prev) => ({
                                ...prev,
                                [srv.serverId]: nextUrl,
                              }));
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={ordinaryMutationDisabled || loginUrl.trim().length === 0}
                            onClick={() => void handleOpenLogin(srv.serverId)}
                          >
                            在浏览器中打开登录页
                          </button>
                        </div>
                        <div className="mcp-login-helper">
                          登录会话将自动持久化保存在上述本地隔离 Profile 目录中供后续任务复用；所有扫码、短信与图形验证码（CAPTCHA）均须由人工在浏览器窗口内手动完成，系统不会自动绕过人机校验。
                        </div>
                      </div>
                    )}

                    {/* Expandable Discovered Tools Table */}
                    {isToolsExpanded && (
                      <div className="mcp-tools-drawer">
                        {srv.tools.length === 0 ? (
                          <div className="ops-meta-mini">No tools discovered for this server.</div>
                        ) : (
                          <div className="scroll-x">
                            <table className="mcp-tools-table">
                              <thead>
                                <tr>
                                  <th>Registered Tool Name</th>
                                  <th>Remote Name</th>
                                  <th>Risk / Side Effect</th>
                                  <th>Description</th>
                                </tr>
                              </thead>
                              <tbody>
                                {srv.tools.map((tool) => (
                                  <tr key={tool.name}>
                                    <td className="mono">{tool.name}</td>
                                    <td className="mono" style={{ color: 'var(--muted)' }}>
                                      {tool.remoteName}
                                    </td>
                                    <td>
                                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                                        <span className="pill pill-muted">
                                          {tool.riskTier} {describeCapabilityRiskTierHint(tool.riskTier)}
                                        </span>
                                        <span
                                          className={`pill ${
                                            tool.sideEffect === 'write'
                                              ? 'pill-amber'
                                              : 'pill-sky'
                                          }`}
                                        >
                                          {tool.sideEffect} ({describeCapabilitySideEffectHint(tool.sideEffect)})
                                        </span>
                                      </div>
                                    </td>
                                    <td
                                      data-testid="mcp-tool-description"
                                      style={{
                                        fontSize: '12px',
                                        color: 'var(--ds-text-secondary, #475569)',
                                      }}
                                    >
                                      {tool.description || '—'}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Existing Unified 8-Kind Capability & Skill Registry */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Unified 8-Kind Capability &amp; Skill Registry</h2>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
            <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: '6px' }}>
              <span>Kind</span>
              <select
                value={kindFilter}
                onChange={(e) => setKindFilter(e.target.value as 'ALL' | CapabilityKindDto)}
              >
                <option value="ALL">All (8 kinds)</option>
                {CAPABILITY_KINDS_LIST.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
            <label
              style={{
                fontSize: '12px',
                color: 'var(--muted)',
                display: 'flex',
                gap: '4px',
                alignItems: 'center',
              }}
            >
              <input
                type="checkbox"
                checked={enabledOnly}
                onChange={(e) => setEnabledOnly(e.target.checked)}
              />
              Enabled Only
            </label>
            <label
              className="field field-wide"
              style={{ flexDirection: 'row', alignItems: 'center', gap: '6px' }}
            >
              <span>Governance Reason</span>
              <input
                type="text"
                value={reasonInput}
                onChange={(e) => setReasonInput(e.target.value)}
                style={{ width: '240px' }}
              />
            </label>
            <span className="pill pill-muted">{filteredCapabilities.length} capabilities</span>
          </div>
        </div>

        {filteredCapabilities.length === 0 ? (
          <div className="empty-state">No matching capabilities registered yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Capability &amp; Kind</th>
                  <th>Head Status</th>
                  <th>Active / Latest Version</th>
                  <th>Profile Metrics</th>
                  <th>Governance Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredCapabilities.map((entry) => {
                  const capId = entry.capability.capabilityId;
                  const defaultVerId =
                    entry.activeVersion?.versionId ??
                    entry.latestVersion?.versionId ??
                    entry.versions[0]?.versionId ??
                    '';
                  const storedVerId = selectedVersionByCap[capId];
                  const selectedVersionId =
                    storedVerId !== undefined &&
                    entry.versions.some((v) => v.versionId === storedVerId)
                      ? storedVerId
                      : defaultVerId;
                  const selectedVersion = entry.versions.find(
                    (v) => v.versionId === selectedVersionId,
                  );
                  const metric = entry.latestProfileMetric;

                  return (
                    <tr key={capId}>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                          <strong className="mono">{entry.capability.slug}</strong>
                          <span className="pill pill-violet">{entry.capability.kind}</span>
                        </div>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {capId.slice(0, 8)} · {entry.versions.length} version(s)
                        </div>
                        {entry.capability.description && (
                          <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '2px' }}>
                            {entry.capability.description}
                          </div>
                        )}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          <span
                            className={`pill ${
                              entry.head.enabled && !entry.head.quarantined
                                ? 'pill-emerald'
                                : 'pill-muted'
                            }`}
                          >
                            {entry.head.enabled ? 'ENABLED' : 'DISABLED'}
                          </span>
                          {entry.head.quarantined && (
                            <span className="pill pill-crimson">QUARANTINED</span>
                          )}
                        </div>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
                          headCAS v{entry.head.headCasVersion}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: '12px' }}>
                        <div>
                          Active:{' '}
                          {entry.activeVersion !== null
                            ? `v${entry.activeVersion.version} (${entry.activeVersion.status})`
                            : '—'}
                        </div>
                        <div style={{ color: 'var(--muted)' }}>
                          Latest:{' '}
                          {entry.latestVersion !== null
                            ? `v${entry.latestVersion.version} (${entry.latestVersion.status})`
                            : '—'}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: '12px' }}>
                        {metric === null ? (
                          <span style={{ color: 'var(--muted)' }}>No eval metrics</span>
                        ) : (
                          <>
                            <div>
                              Pass: {formatBpsPercent(metric.passRateBps)} ({metric.observedPasses}/
                              {metric.sampleSize}, unk {metric.unknownCount})
                            </div>
                            <div style={{ color: 'var(--muted)' }}>
                              Avg: {formatMicroUsdString(metric.avgCostMicroUsd)} · p95:{' '}
                              {metric.p95LatencyMs}ms
                            </div>
                          </>
                        )}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                          {entry.versions.length > 0 && (
                            <select
                              aria-label={`Select version for ${entry.capability.slug}`}
                              value={selectedVersionId}
                              onChange={(e) =>
                                setSelectedVersionByCap((prev) => ({
                                  ...prev,
                                  [capId]: e.target.value,
                                }))
                              }
                            >
                              {entry.versions.map((v) => (
                                <option key={v.versionId} value={v.versionId}>
                                  v{v.version} ({v.status})
                                </option>
                              ))}
                            </select>
                          )}
                          {selectedVersion !== undefined && (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={ordinaryMutationDisabled}
                                onClick={() =>
                                  void onPublishCapability(
                                    capId,
                                    selectedVersion.versionId,
                                    'CANARY',
                                  )
                                }
                              >
                                Canary
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-emerald"
                                disabled={ordinaryMutationDisabled}
                                onClick={() =>
                                  void onPublishCapability(
                                    capId,
                                    selectedVersion.versionId,
                                    'ACTIVE',
                                  )
                                }
                              >
                                Publish ACTIVE
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={ordinaryMutationDisabled}
                            onClick={() => {
                              if (reasonInput.trim().length === 0) {
                                onValidationError('Governance reason is required for quarantine.');
                                return;
                              }
                              setPendingConfirm({
                                kind: 'quarantine_cap',
                                capabilityId: capId,
                                slug: entry.capability.slug,
                                action: 'QUARANTINE',
                                reason: reasonInput.trim(),
                              });
                            }}
                          >
                            Quarantine
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={ordinaryMutationDisabled}
                            onClick={() => {
                              if (reasonInput.trim().length === 0) {
                                onValidationError('Governance reason is required for revoke.');
                                return;
                              }
                              setPendingConfirm({
                                kind: 'quarantine_cap',
                                capabilityId: capId,
                                slug: entry.capability.slug,
                                action: 'REVOKE',
                                reason: reasonInput.trim(),
                              });
                            }}
                          >
                            Revoke
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={pendingConfirm !== null}
        onClose={() => setPendingConfirm(null)}
        onConfirm={() => {
          if (pendingConfirm === null) {
            return;
          }
          const target = pendingConfirm;
          setPendingConfirm(null);
          if (target.kind === 'disconnect_mcp') {
            void handleDisconnectServer(target.serverId);
          } else {
            void onQuarantineCapability(target.capabilityId, target.action, target.reason);
          }
        }}
        title={
          pendingConfirm?.kind === 'disconnect_mcp'
            ? '确认断开外部 MCP 连接器？'
            : pendingConfirm?.action === 'REVOKE'
              ? '确认永久吊销该能力（Revoke）？'
              : '确认隔离该能力（Quarantine）？'
        }
        description={
          pendingConfirm === null
            ? ''
            : pendingConfirm.kind === 'disconnect_mcp'
              ? `确认断开「${pendingConfirm.displayName}」（${pendingConfirm.serverId}）吗？断开后将立即卸载其注册的 ${pendingConfirm.toolCount} 个外部工具，依赖这些工具的步骤将无法继续调用。`
              : pendingConfirm.action === 'REVOKE'
                ? `即将永久吊销能力「${pendingConfirm.slug}」（${pendingConfirm.capabilityId.slice(0, 8)}），吊销后将不可逆禁用该能力及关联运行调度。原因：${pendingConfirm.reason}`
                : `即将隔离能力「${pendingConfirm.slug}」（${pendingConfirm.capabilityId.slice(0, 8)}），隔离后将立即暂停该能力对外调度执行。原因：${pendingConfirm.reason}`
        }
        confirmLabel={
          pendingConfirm?.kind === 'disconnect_mcp'
            ? '确认断开连接'
            : pendingConfirm?.action === 'REVOKE'
              ? '确认吊销'
              : '确认隔离'
        }
        cancelLabel="取消"
        tone="danger"
        busy={busyAction}
      />
    </div>
  );
}
