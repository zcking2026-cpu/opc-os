import { useState, type FormEvent } from 'react';
import { useAuth } from '../../app/providers/AuthProvider';
import { useTheme } from '../../app/providers/ThemeProvider';
import { Badge, Button, ErrorState, Input } from '../../design-system/components';
import '../../layouts/layouts.css';

export function LoginScreen() {
  const { token, authStatus, authError, connect, retryConnect } = useAuth();
  const { theme, toggleTheme } = useTheme();

  const [tokenInput, setTokenInput] = useState<string>(() => token);
  const [showToken, setShowToken] = useState<boolean>(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const isConnecting = authStatus === 'connecting';
  const effectiveError = localError ?? authError;
  const canRetryCurrent = authStatus === 'error' && token.length > 0;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const trimmed = tokenInput.trim();
    if (trimmed.length === 0) {
      setLocalError('请输入有效的访问令牌（Bearer Token）。');
      return;
    }
    setLocalError(null);
    await connect(trimmed);
  };

  return (
    <div className="ws-login-page">
      <header className="ws-login-topbar">
        <div className="ws-login-brand-mini">
          <span className="ws-brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 18 18" fill="none">
              <rect x="2.2" y="2.2" width="5.8" height="5.8" rx="1.5" fill="currentColor" />
              <rect x="10" y="2.2" width="5.8" height="5.8" rx="1.5" fill="currentColor" opacity="0.65" />
              <rect x="2.2" y="10" width="5.8" height="5.8" rx="1.5" fill="currentColor" opacity="0.65" />
              <rect x="10" y="10" width="5.8" height="5.8" rx="2.9" fill="currentColor" />
            </svg>
          </span>
          <span>OPC OS</span>
        </div>

        <Button
          variant="ghost"
          size="sm"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? '切换为浅色模式' : '切换为深色模式'}
          icon={
            theme === 'dark' ? (
              <svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
                <circle cx="9" cy="9" r="3.2" />
                <path
                  d="M9 2v1.6M9 14.4V16M2 9h1.6M14.4 9H16M4.1 4.1l1.1 1.1M12.8 12.8l1.1 1.1M13.9 4.1l-1.1 1.1M5.2 12.8l-1.1 1.1"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
                <path d="M14.2 11.4A5.8 5.8 0 0 1 6.6 3.8a6 6 0 1 0 7.6 7.6Z" strokeLinejoin="round" />
              </svg>
            )
          }
        >
          {theme === 'dark' ? '浅色模式' : '深色模式'}
        </Button>
      </header>

      <main className="ws-login-center">
        <div className="ws-login-shell">
          <section className="ws-login-card" aria-labelledby="ws-login-heading">
            <div className="ws-login-header">
              <div className="ws-login-logo-row">
                <span className="ws-login-logo-mark" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 18 18" fill="none">
                    <rect x="2.2" y="2.2" width="5.8" height="5.8" rx="1.5" fill="currentColor" />
                    <rect x="10" y="2.2" width="5.8" height="5.8" rx="1.5" fill="currentColor" opacity="0.65" />
                    <rect x="2.2" y="10" width="5.8" height="5.8" rx="1.5" fill="currentColor" opacity="0.65" />
                    <rect x="10" y="10" width="5.8" height="5.8" rx="2.9" fill="currentColor" />
                  </svg>
                </span>
                <div>
                  <h1 id="ws-login-heading" className="ws-login-title">
                    登录 OPC OS
                  </h1>
                </div>
              </div>
              <p className="ws-login-subtitle">
                输入由租户管理员或 CLI 签发的访问令牌，安全进入您的 AI 协作工作空间。
              </p>
            </div>

            {effectiveError !== null ? (
              <ErrorState
                compact
                title={authStatus === 'unauthorized' ? '凭据无效或已过期' : '无法连接到工作空间'}
                message={effectiveError}
                {...(canRetryCurrent
                  ? {
                      onRetry: () => {
                        void retryConnect();
                      },
                      retryLabel: '重试连接',
                    }
                  : {})}
              />
            ) : null}

            <form className="ws-login-form" onSubmit={(e) => void handleSubmit(e)} noValidate>
              <div className="ws-login-token-row">
                <Input
                  label="访问令牌（Bearer Token）"
                  type={showToken ? 'text' : 'password'}
                  value={tokenInput}
                  onChange={(event) => {
                    setTokenInput(event.target.value);
                    if (localError !== null) {
                      setLocalError(null);
                    }
                  }}
                  placeholder="粘贴您的访问令牌…"
                  autoComplete="current-password"
                  autoFocus
                  required
                  disabled={isConnecting}
                  prefixIcon={
                    <svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
                      <circle cx="6.5" cy="9" r="3" />
                      <path d="M9.5 9H16M13.2 9v2.2M15.4 9v1.6" strokeLinecap="round" />
                    </svg>
                  }
                />

                <div className="ws-login-token-toggle-row">
                  <span className="ws-login-security-note">
                    令牌仅暂存于当前标签页会话，关闭后自动销毁。
                  </span>
                  <button
                    type="button"
                    className="ws-login-token-toggle"
                    onClick={() => setShowToken((prev) => !prev)}
                    disabled={isConnecting}
                  >
                    {showToken ? '隐藏令牌' : '显示令牌'}
                  </button>
                </div>
              </div>

              <Button
                type="submit"
                variant="primary"
                size="lg"
                fullWidth
                loading={isConnecting}
              >
                {isConnecting ? '正在验证身份…' : '进入工作空间'}
              </Button>
            </form>
          </section>

          <section className="ws-login-spaces" aria-label="空间说明">
            <div className="ws-login-space-card">
              <div className="ws-login-space-head">
                <Badge tone="primary" size="sm">
                  默认进入
                </Badge>
                <h2 className="ws-login-space-title">用户工作空间</h2>
              </div>
              <p className="ws-login-space-desc">
                面向业务负责人与成员，通过自然语言向 AI 团队布置任务、跟踪进展、确认审批并验收交付成果。
              </p>
            </div>

            <div className="ws-login-space-card">
              <div className="ws-login-space-head">
                <Badge tone="neutral" size="sm">
                  按需切换
                </Badge>
                <h2 className="ws-login-space-title">AI 运维空间</h2>
              </div>
              <p className="ws-login-space-desc">
                面向系统管理员，提供智能体治理、模型与能力配置、预算审计、回放诊断及紧急止停控制。
              </p>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
