import { useState } from 'react';
import type { PendingApprovalDto, SessionIdentityDto, TaskDto } from '../../api';
import { TONE_TOKEN_MAP, type SemanticTone } from '../colors';
import { DS_TYPOGRAPHY } from '../typography';
import { AgentAvatar } from './AgentAvatar';
import { ApprovalCard } from './ApprovalCard';
import { Badge } from './Badge';
import { Button } from './Button';
import { ConfirmDialog } from './ConfirmDialog';
import { DataTable, type DataTableColumn } from './DataTable';
import { DeliverableCard } from './DeliverableCard';
import { Dialog } from './Dialog';
import { Drawer } from './Drawer';
import { Dropdown } from './Dropdown';
import { EmptyState } from './EmptyState';
import { ErrorState } from './ErrorState';
import { FilePreview, type DeliverableFileKind } from './FilePreview';
import { IconButton } from './IconButton';
import { Input } from './Input';
import { LoadingState } from './LoadingState';
import { Progress } from './Progress';
import { Select } from './Select';
import { StatusIndicator } from './StatusIndicator';
import { Tabs } from './Tabs';
import { TaskCard } from './TaskCard';
import { Textarea } from './Textarea';
import { Timeline, type TimelineStageItem } from './Timeline';
import { Tooltip } from './Tooltip';
import './components.css';
import './composites.css';

interface DemoTableRow {
  readonly id: string;
  readonly role: string;
  readonly task: string;
  readonly statusLabel: string;
  readonly statusTone: SemanticTone;
  readonly cost: string;
}

const COLOR_SWATCHES: readonly {
  readonly name: string;
  readonly token: string;
}[] = [
  { name: '页面背景 Canvas', token: '--ds-bg' },
  { name: '卡片表面 Surface', token: '--ds-surface' },
  { name: '次级表面 Secondary', token: '--ds-surface-secondary' },
  { name: '品牌主色 Primary', token: '--ds-primary' },
  { name: '成功状态 Success', token: '--ds-success' },
  { name: '警告状态 Warning', token: '--ds-warning' },
  { name: '危险状态 Danger', token: '--ds-danger' },
  { name: '信息状态 Info', token: '--ds-info' },
  { name: '运维强调 Ops Accent', token: '--ds-ops-accent' },
];

const DEMO_STATUS_ITEMS: readonly {
  readonly label: string;
  readonly subtitle: string;
  readonly tone: SemanticTone;
  readonly pulse?: boolean;
}[] = [
  { label: '正在执行', subtitle: 'RUNNING', tone: 'primary', pulse: true },
  { label: '等待验收', subtitle: 'VERIFYING', tone: 'warning' },
  { label: '等待审批', subtitle: 'WAITING_APPROVAL', tone: 'warning' },
  { label: '已完成', subtitle: 'COMPLETED', tone: 'success' },
  { label: '存在卡点', subtitle: 'BLOCKED', tone: 'danger' },
  { label: '等待开始', subtitle: 'READY', tone: 'info' },
  { label: '已取消', subtitle: 'CANCELLED', tone: 'neutral' },
];

const DEMO_TABLE_ROWS: readonly DemoTableRow[] = [
  {
    id: 'row-1',
    role: '增长研究专员',
    task: 'Q4 竞品定价与差异化调研',
    statusLabel: '正在执行',
    statusTone: 'primary',
    cost: '$0.42',
  },
  {
    id: 'row-2',
    role: '财务合规助手',
    task: '供应商月度账单核对与付款申请',
    statusLabel: '等待审批',
    statusTone: 'warning',
    cost: '$0.18',
  },
  {
    id: 'row-3',
    role: '产品文档专员',
    task: '新版本发布说明与帮助中心更新',
    statusLabel: '已完成',
    statusTone: 'success',
    cost: '$0.31',
  },
];

const DEMO_TABLE_COLUMNS: readonly DataTableColumn<DemoTableRow>[] = [
  {
    key: 'role',
    header: '执行角色',
    render: (row) => (
      <span className="ds-showcase-row">
        <AgentAvatar name={row.role} size="sm" />
        <span>{row.role}</span>
      </span>
    ),
  },
  {
    key: 'task',
    header: '所属业务任务',
    render: (row) => row.task,
  },
  {
    key: 'status',
    header: '当前状态',
    render: (row) => <StatusIndicator label={row.statusLabel} tone={row.statusTone} size="sm" />,
  },
  {
    key: 'cost',
    header: '累计消耗',
    align: 'right',
    render: (row) => row.cost,
  },
];

const DEMO_TIMELINE_STAGES: readonly TimelineStageItem[] = [
  {
    id: 'st-1',
    index: 1,
    title: '需求拆解与资料收集',
    statusLabel: '已完成',
    statusTone: 'success',
    assigneeName: '市场研究专员',
    assigneeRole: 'Researcher',
    summary: '已汇总 12 份公开竞品资料与近 90 天价格变化记录。',
    metaText: '耗时 2 分 18 秒',
    expandableContent: (
      <div>
        <p style={{ margin: '0 0 8px' }}>调用工具：网页检索、知识库召回、结构化表格整理。</p>
        <p style={{ margin: 0 }}>验收结论：所有引用来源均已附上原始链接与采集时间。</p>
      </div>
    ),
  },
  {
    id: 'st-2',
    index: 2,
    title: '撰写定价对比与建议报告',
    statusLabel: '正在执行',
    statusTone: 'primary',
    active: true,
    assigneeName: '商业策略负责人',
    assigneeRole: 'Strategist',
    summary: '正在生成面向创始人的对比表格与三套阶梯定价测算方案。',
    metaText: '已推进 65%',
    defaultExpanded: true,
    expandableContent: (
      <div>
        <p style={{ margin: 0 }}>当前输入：竞品功能矩阵 CSV + 上季度客户成交转化数据。</p>
      </div>
    ),
  },
  {
    id: 'st-3',
    index: 3,
    title: '创始人验收与对外发布',
    statusLabel: '等待审批',
    statusTone: 'warning',
    assigneeName: '发布协调员',
    assigneeRole: 'Publisher',
    blockedReason: '对外官网定价页更新需要人工审批确认后才会生效。',
    metaText: '待前序阶段完成',
  },
];

const DEMO_MARKDOWN_CONTENT = `# Q4 竞品定价策略摘要

以下是 AI 研究团队整理的核心结论：

- **定位差异**：主流竞品采用按席位收费，我们建议采用「基础订阅 + 按量弹性包」。
- **安全外链图片测试**：![定价对比图](https://example.com/pricing-chart.png)

\`\`\`typescript
export function calculatePlanMargin(revenueUsd: number, modelCostUsd: number): number {
  if (revenueUsd <= 0) return 0;
  return Number((((revenueUsd - modelCostUsd) / revenueUsd) * 100).toFixed(1));
}
\`\`\`
`;

const DEMO_CSV_CONTENT = `方案名称,月费(USD),包含额度,目标客户
基础版,$29,500 次执行,个人创业者
专业版,$99,3000 次执行,成长型小团队
企业版,$399,不限并发+专属审批流,中大型组织`;

const DEMO_DIFF_CONTENT = `@@ -12,6 +12,8 @@ export function resolveApprovalGate(state: ApprovalState) {
-  if (state === 'redacted') {
-    return { allowQuickApprove: true };
-  }
+  if (state === 'redacted_or_ineligible_human' || state === 'service_principal_console_disabled') {
+    return { allowQuickApprove: false, reason: 'INV-2: 禁止未完整核验条款的一键批准' };
+  }
   return { allowQuickApprove: state === 'reviewable' };
 }`;

const DEMO_NOW_ISO = new Date().toISOString();
const DEMO_FUTURE_ISO = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

const DEMO_TASK: TaskDto = {
  taskId: 'task-demo-q4-pricing',
  companyId: 'cmp-demo',
  orgId: 'org-growth',
  createdByPrincipalId: 'human:founder',
  title: '完成 Q4 产品定价策略调研与官网改版方案',
  goal: '输出竞品价格对比表、毛利测算模型与最终定价页文案草稿，供创始人验收后发布。',
  status: 'RUNNING',
  priority: 1,
  version: 3,
  planVersion: 1,
  paused: false,
  createdAt: DEMO_NOW_ISO,
  updatedAt: DEMO_NOW_ISO,
  completedAt: null,
  steps: [
    {
      stepId: 's1',
      stepKey: 'research',
      title: '收集竞品定价资料',
      executionTier: 'standard',
      capabilityRef: null,
      status: 'SUCCEEDED',
      epoch: 1,
      maxRetries: 2,
      retryCount: 0,
      assignedPrincipalId: 'agent:researcher',
      envelopeId: null,
      version: 2,
      inActivePlan: true,
    },
    {
      stepId: 's2',
      stepKey: 'analysis',
      title: '生成对比表与毛利测算',
      executionTier: 'standard',
      capabilityRef: null,
      status: 'VERIFYING',
      epoch: 1,
      maxRetries: 2,
      retryCount: 0,
      assignedPrincipalId: 'agent:strategist',
      envelopeId: null,
      version: 2,
      inActivePlan: true,
    },
    {
      stepId: 's3',
      stepKey: 'publish',
      title: '发布官网更新',
      executionTier: 'high',
      capabilityRef: 'web.publish',
      status: 'READY',
      epoch: 1,
      maxRetries: 1,
      retryCount: 0,
      assignedPrincipalId: 'agent:publisher',
      envelopeId: null,
      version: 1,
      inActivePlan: true,
    },
  ],
};

const DEMO_HUMAN_SESSION: SessionIdentityDto = {
  companyId: 'cmp-demo',
  principalId: 'human:founder-01',
  principalName: '林致远（创始人）',
  kind: 'human',
  canUseFounderDesk: true,
};

const DEMO_SERVICE_SESSION: SessionIdentityDto = {
  companyId: 'cmp-demo',
  principalId: 'service:ci-runner',
  principalName: 'CI 自动化服务凭证',
  kind: 'service',
  canUseFounderDesk: false,
};

const DEMO_APPROVAL_REVIEWABLE: PendingApprovalDto = {
  approvalId: 'apr-demo-001',
  companyId: 'cmp-demo',
  actionIntentId: 'act-demo-001',
  taskId: 'task-demo-q4-pricing',
  stepId: 's3',
  runId: 'run-demo-001',
  capabilityRef: 'finance.payment.transfer',
  businessKey: 'vendor-invoice-2026-12',
  targetRef: 'vendor:cloud-infra',
  params: { amountUsd: 480, recipient: 'CloudInfra Ltd.' },
  paramsHash: 'sha256:9f2c8b14e0a1',
  requesterPrincipalId: 'agent:finance-ops',
  remaining: 1,
  estimatedCostMicroUsd: '480000000',
  status: 'PENDING',
  expiresAt: DEMO_FUTURE_ISO,
  createdAt: DEMO_NOW_ISO,
  reviewRef: 'rev_demo_verified_token_001',
  businessPreview: {
    kind: 'payment',
    title: '向云基础设施供应商支付 12 月账单',
    summary: '核对账单无误，申请通过企业美元账户支付本月算力与存储费用。',
    fields: [
      { label: '收款方', value: 'CloudInfra Ltd.' },
      { label: '支付金额', value: '$480.00 USD' },
      { label: '出款账户', value: 'OPC 主运营账户（尾号 4821）' },
      { label: '付款用途', value: '2026 年 12 月生产集群算力账单结算' },
      { label: '风险与影响', value: '资金划转实时生效，提交后无法通过控制台撤回', multiline: true },
    ],
  },
};

const DEMO_APPROVAL_INCOMPLETE: PendingApprovalDto = {
  ...DEMO_APPROVAL_REVIEWABLE,
  approvalId: 'apr-demo-002',
  businessPreview: {
    kind: 'payment',
    title: '供应商加急打款申请（条款缺失示例）',
    summary: '检测到收款账户与币种缺失，系统依据安全策略已锁定批准按钮。',
    fields: [{ label: '付款用途', value: '临时展会物料采购' }],
    incomplete: true,
    missingTerms: ['收款方账户', '确切金额与币种'],
  },
};

export function DesignSystemShowcase() {
  const [darkTheme, setDarkTheme] = useState<boolean>(() => {
    if (typeof document === 'undefined') {
      return false;
    }
    return document.documentElement.dataset['theme'] === 'dark';
  });
  const [activeTab, setActiveTab] = useState<string>('overview');
  const [inputValue, setInputValue] = useState<string>('Q4 增长复盘');
  const [selectValue, setSelectValue] = useState<string>('standard');
  const [textareaValue, setTextareaValue] = useState<string>('请汇总本周关键交付成果与待审批事项。');
  const [dialogOpen, setDialogOpen] = useState<boolean>(false);
  const [confirmOpen, setConfirmOpen] = useState<boolean>(false);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [previewMode, setPreviewMode] = useState<DeliverableFileKind>('markdown');
  const [approvalScenario, setApprovalScenario] = useState<'reviewable' | 'incomplete' | 'service'>(
    'reviewable',
  );
  const [lastActionNote, setLastActionNote] = useState<string>('');

  const handleToggleTheme = (): void => {
    const nextDark = !darkTheme;
    setDarkTheme(nextDark);
    if (typeof document !== 'undefined') {
      if (nextDark) {
        document.documentElement.dataset['theme'] = 'dark';
      } else {
        delete document.documentElement.dataset['theme'];
      }
    }
  };

  const activeApproval =
    approvalScenario === 'incomplete'
      ? DEMO_APPROVAL_INCOMPLETE
      : approvalScenario === 'service'
        ? { ...DEMO_APPROVAL_REVIEWABLE, businessPreview: null }
        : DEMO_APPROVAL_REVIEWABLE;

  const activeSession =
    approvalScenario === 'service' ? DEMO_SERVICE_SESSION : DEMO_HUMAN_SESSION;

  return (
    <div className="ds-showcase">
      <header className="ds-showcase-header">
        <div>
          <h1 className="ds-showcase-title">OPC OS Design System 组件规范画廊</h1>
          <p className="ds-showcase-subtitle">
            默认现代极简亮色主题（支持一键切换暗色模式），覆盖语义令牌、统一状态语言、18 个基础原语与 6 个业务复合组件。
          </p>
        </div>
        <div className="ds-showcase-row">
          <Badge tone={darkTheme ? 'info' : 'primary'} dot>
            {darkTheme ? '当前：暗色主题' : '当前：亮色主题（默认）'}
          </Badge>
          <Button variant="secondary" onClick={handleToggleTheme}>
            切换为{darkTheme ? '亮色主题' : '暗色主题'}
          </Button>
        </div>
      </header>

      {lastActionNote.length > 0 && (
        <div className="ds-showcase-panel">
          <div className="ds-showcase-row">
            <Badge tone="success">交互反馈</Badge>
            <span>{lastActionNote}</span>
            <Button variant="ghost" size="sm" onClick={() => setLastActionNote('')}>
              清除
            </Button>
          </div>
        </div>
      )}

      {/* 1. Tokens & Colors */}
      <section className="ds-showcase-section">
        <div className="ds-showcase-section-head">
          <h2 className="ds-showcase-section-title">1. 语义色彩令牌（Color Tokens）</h2>
          <p className="ds-showcase-section-desc">
            全部组件严格引用 --ds-* 令牌，切换主题时自动保持文字对比度与层级秩序。
          </p>
        </div>
        <div className="ds-showcase-grid">
          {COLOR_SWATCHES.map((swatch) => (
            <div key={swatch.token} className="ds-swatch-card">
              <div
                className="ds-swatch-color"
                style={{ background: `var(${swatch.token})` }}
              />
              <div className="ds-swatch-info">
                <span className="ds-swatch-name">{swatch.name}</span>
                <span className="ds-swatch-token">{swatch.token}</span>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 2. Typography */}
      <section className="ds-showcase-section">
        <div className="ds-showcase-section-head">
          <h2 className="ds-showcase-section-title">2. 排版层级（Typography Scale）</h2>
          <p className="ds-showcase-section-desc">
            中文优先字体栈，数字指标与时间戳默认启用 tabular-nums 等宽数字对齐。
          </p>
        </div>
        <div className="ds-showcase-panel">
          {(
            Object.entries(DS_TYPOGRAPHY.roles) as readonly [
              string,
              {
                readonly size: string;
                readonly weight: number;
                readonly lineHeight: number;
                readonly family?: string;
                readonly fontVariantNumeric?: string;
              },
            ][]
          ).map(([roleName, spec]) => (
            <div key={roleName} className="ds-type-row">
              <span
                style={{
                  fontSize: spec.size,
                  fontWeight: spec.weight,
                  lineHeight: spec.lineHeight,
                  fontFamily: spec.family ?? DS_TYPOGRAPHY.fontSans,
                  fontVariantNumeric: spec.fontVariantNumeric,
                }}
              >
                OPC OS 企业 AI 工作台 · {roleName} 2026-12-03
              </span>
              <span className="ds-type-meta">
                {spec.size} / {spec.weight} / lh {spec.lineHeight}
              </span>
            </div>
          ))}
        </div>
      </section>

      {/* 3. Unified Status & Badges */}
      <section className="ds-showcase-section">
        <div className="ds-showcase-section-head">
          <h2 className="ds-showcase-section-title">3. 统一状态语言与徽章（Status &amp; Badge）</h2>
          <p className="ds-showcase-section-desc">
            全局统一的状态色调与人类可读中文标签，确保首页、任务、审批与对话完全一致。
          </p>
        </div>
        <div className="ds-showcase-panel">
          <div className="ds-showcase-row">
            {(Object.keys(TONE_TOKEN_MAP) as readonly SemanticTone[]).map((tone) => (
              <Badge key={tone} tone={tone} dot>
                {tone}
              </Badge>
            ))}
          </div>
          <div className="ds-showcase-row">
            {DEMO_STATUS_ITEMS.map((item) => (
              <StatusIndicator
                key={item.subtitle}
                label={item.label}
                subtitle={item.subtitle}
                tone={item.tone}
                pulse={item.pulse === true}
              />
            ))}
          </div>
        </div>
      </section>

      {/* 4. Buttons, IconButton & Form Inputs */}
      <section className="ds-showcase-section">
        <div className="ds-showcase-section-head">
          <h2 className="ds-showcase-section-title">4. 按钮与表单控件（Actions &amp; Inputs）</h2>
        </div>
        <div className="ds-showcase-panel">
          <div className="ds-showcase-row">
            <Button variant="primary">主要操作</Button>
            <Button variant="secondary">次级操作</Button>
            <Button variant="ghost">幽灵按钮</Button>
            <Button variant="success">确认通过</Button>
            <Button variant="danger">危险操作</Button>
            <Button variant="primary" loading>
              提交中
            </Button>
            <Button variant="secondary" disabled>
              已禁用
            </Button>
            <Tooltip content="快捷刷新工作台数据">
              <IconButton
                label="刷新"
                variant="secondary"
                onClick={() => setLastActionNote('点击了 IconButton（刷新）')}
                icon={
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                    <path d="M13 8a5 5 0 1 1-1.4-3.5" strokeLinecap="round" />
                    <path d="M13 3.5v2.8h-2.8" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                }
              />
            </Tooltip>
          </div>

          <div className="ds-showcase-grid--3">
            <Input
              label="任务名称"
              value={inputValue}
              onChange={(event) => setInputValue(event.target.value)}
              hint="建议用简短中文描述业务目标"
            />
            <Select
              label="执行强度"
              value={selectValue}
              onChange={(event) => setSelectValue(event.target.value)}
              options={[
                { value: 'fast', label: '快速响应（低成本）' },
                { value: 'standard', label: '均衡推进（推荐）' },
                { value: 'deep', label: '深度严谨（高质检）' },
              ]}
            />
            <Textarea
              label="补充说明"
              rows={2}
              value={textareaValue}
              onChange={(event) => setTextareaValue(event.target.value)}
            />
          </div>
        </div>
      </section>

      {/* 5. Navigation & Overlays */}
      <section className="ds-showcase-section">
        <div className="ds-showcase-section-head">
          <h2 className="ds-showcase-section-title">5. 导航与浮层组件（Tabs / Dropdown / Dialog / Drawer）</h2>
          <p className="ds-showcase-section-desc">
            支持键盘 ArrowLeft/ArrowRight 切换标签页、Escape 关闭并自动恢复焦点。
          </p>
        </div>
        <div className="ds-showcase-panel">
          <Tabs
            ariaLabel="组件画廊标签示例"
            activeId={activeTab}
            onChange={setActiveTab}
            items={[
              { id: 'overview', label: '全部任务', count: 12 },
              { id: 'running', label: '正在执行', count: 3, badgeTone: 'primary' },
              { id: 'approval', label: '等待审批', count: 2, badgeTone: 'warning' },
              { id: 'done', label: '已完成', count: 7, badgeTone: 'success' },
            ]}
          />
          <div className="ds-showcase-row">
            <Button variant="secondary" onClick={() => setDialogOpen(true)}>
              打开 Dialog
            </Button>
            <Button variant="secondary" onClick={() => setConfirmOpen(true)}>
              打开 ConfirmDialog
            </Button>
            <Button variant="secondary" onClick={() => setDrawerOpen(true)}>
              打开右侧 Drawer
            </Button>
            <Dropdown
              trigger={<span className="ds-btn ds-btn--ghost ds-btn--sm">更多操作 ▾</span>}
              triggerLabel="更多任务操作"
              align="left"
              items={[
                {
                  id: 'export',
                  label: '导出周报摘要',
                  description: '生成 Markdown 汇总文件',
                  onSelect: () => setLastActionNote('选择了「导出周报摘要」'),
                },
                {
                  id: 'pause',
                  label: '暂停当前任务',
                  danger: true,
                  onSelect: () => setLastActionNote('选择了「暂停当前任务」'),
                },
              ]}
            />
          </div>
        </div>
      </section>

      {/* 6. Progress, DataTable & Feedback States */}
      <section className="ds-showcase-section">
        <div className="ds-showcase-section-head">
          <h2 className="ds-showcase-section-title">6. 进度、数据表与反馈态（Progress / DataTable / States）</h2>
        </div>
        <div className="ds-showcase-panel">
          <div className="ds-showcase-grid--2">
            <Progress value={68} label="任务步骤进度" detail="2/3 步已完成" tone="primary" />
            <Progress value={null} label="正在生成阶段方案" detail="AI 团队规划中…" tone="info" />
          </div>
          <DataTable
            columns={DEMO_TABLE_COLUMNS}
            rows={DEMO_TABLE_ROWS}
            rowKey={(row) => row.id}
          />
          <div className="ds-showcase-grid--3">
            <EmptyState
              compact
              title="暂无待处理事项"
              description="所有审批与验收均已完成，AI 团队正在自动推进其余任务。"
            />
            <ErrorState
              compact
              title="接口暂时不可达"
              message="无法获取最新执行状态，请检查网络连接后重试。"
              onRetry={() => setLastActionNote('点击了 ErrorState 重试按钮')}
            />
            <LoadingState label="正在同步工作台状态…" rows={2} />
          </div>
        </div>
      </section>

      {/* 7. Avatars & Timeline */}
      <section className="ds-showcase-section">
        <div className="ds-showcase-section-head">
          <h2 className="ds-showcase-section-title">7. 角色头像与业务时间线（AgentAvatar &amp; Timeline）</h2>
        </div>
        <div className="ds-showcase-panel">
          <div className="ds-showcase-row">
            <AgentAvatar name="商业策略负责人" role="AI Strategist" kind="agent" size="sm" />
            <AgentAvatar name="商业策略负责人" role="AI Strategist" kind="agent" size="md" />
            <AgentAvatar name="林致远" role="创始人" kind="human" size="lg" />
            <AgentAvatar name="Webhook Service" role="受控服务" kind="service" size="md" />
            <AgentAvatar name="增长与市场团队" role="AI Team" kind="team" size="md" />
          </div>
          <Timeline stages={DEMO_TIMELINE_STAGES} />
        </div>
      </section>

      {/* 8. FilePreview */}
      <section className="ds-showcase-section">
        <div className="ds-showcase-section-head">
          <h2 className="ds-showcase-section-title">8. 统一安全交付预览（FilePreview）</h2>
          <p className="ds-showcase-section-desc">
            支持 Markdown（含代码块复制按钮与非自动加载外链图片）、CSV/JSON 表格解析与 Diff 差异高亮。
          </p>
        </div>
        <div className="ds-showcase-row">
          <Button
            variant={previewMode === 'markdown' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setPreviewMode('markdown')}
          >
            Markdown 文档
          </Button>
          <Button
            variant={previewMode === 'table' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setPreviewMode('table')}
          >
            CSV 数据表
          </Button>
          <Button
            variant={previewMode === 'code' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setPreviewMode('code')}
          >
            Diff 代码变更
          </Button>
        </div>
        <FilePreview
          kind={previewMode}
          title={
            previewMode === 'markdown'
              ? 'Q4-pricing-report.md'
              : previewMode === 'table'
                ? 'pricing-tiers.csv'
                : 'approval-gate.diff'
          }
          language={previewMode === 'code' ? 'diff' : null}
          textContent={
            previewMode === 'markdown'
              ? DEMO_MARKDOWN_CONTENT
              : previewMode === 'table'
                ? DEMO_CSV_CONTENT
                : DEMO_DIFF_CONTENT
          }
          fileSizeBytes={previewMode === 'markdown' ? 1420 : 620}
        />
      </section>

      {/* 9. Workspace Cards: TaskCard, ApprovalCard, DeliverableCard */}
      <section className="ds-showcase-section">
        <div className="ds-showcase-section-head">
          <h2 className="ds-showcase-section-title">
            9. 业务工作台卡片（TaskCard / ApprovalCard / DeliverableCard）
          </h2>
          <p className="ds-showcase-section-desc">
            ApprovalCard 严格执行 INV-2：可审批项必须先展开核对条款；条款缺失或服务凭证自动禁用批准按钮。
          </p>
        </div>

        <div className="ds-showcase-grid--2">
          <TaskCard
            task={DEMO_TASK}
            openClarificationCount={0}
            assigneeLabel="商业策略负责人"
            deliverableSummary="已生成《Q4 竞品定价策略摘要》v2，包含三档订阅阶梯测算模型。"
            onOpenDetail={(taskId) => setLastActionNote(`打开任务详情：${taskId}`)}
            onOpenConversation={(taskId) => setLastActionNote(`进入任务对话：${taskId}`)}
          />
          <DeliverableCard
            id="deliv-demo-1"
            title="Q4 竞品定价对比与毛利测算报告"
            taskTitle="完成 Q4 产品定价策略调研与官网改版方案"
            taskId={DEMO_TASK.taskId}
            stepTitle="生成对比表与毛利测算"
            kind="markdown"
            versionLabel="v2"
            verdict="PENDING_REVIEW"
            sourceCount={5}
            updatedAt={DEMO_NOW_ISO}
            summary="完整拆解 6 家头部竞品订阅结构，并给出毛利率 > 78% 的定价建议与迁移路径。"
            canDownload
            onPreview={() => setLastActionNote('预览交付成果：Q4 竞品定价对比与毛利测算报告')}
            onDownload={() => setLastActionNote('下载交付成果：Q4-pricing-report.md')}
            onOpenTask={(taskId) => setLastActionNote(`跳转关联任务：${taskId}`)}
          />
        </div>

        <div className="ds-showcase-row">
          <Button
            variant={approvalScenario === 'reviewable' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setApprovalScenario('reviewable')}
          >
            场景 A：完整可核验（需先展开）
          </Button>
          <Button
            variant={approvalScenario === 'incomplete' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setApprovalScenario('incomplete')}
          >
            场景 B：关键条款缺失（强制禁用）
          </Button>
          <Button
            variant={approvalScenario === 'service' ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setApprovalScenario('service')}
          >
            场景 C：服务凭证登录（强制禁用）
          </Button>
        </div>

        <ApprovalCard
          approval={activeApproval}
          session={activeSession}
          taskTitle="完成 Q4 产品定价策略调研与官网改版方案"
          showTechnicalDetails
          onApprove={(item, ref) =>
            setLastActionNote(`已通过核验凭据 ${ref} 批准审批单 ${item.approvalId}`)
          }
          onOpenTask={(taskId) => setLastActionNote(`打开关联任务：${taskId}`)}
        />
      </section>

      {/* Interactive Overlays */}
      <Dialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        title="任务配置预览"
        description="这是一个支持 Escape 关闭与焦点回弹的标准模态框。"
        footer={
          <div className="ds-showcase-row">
            <Button variant="secondary" onClick={() => setDialogOpen(false)}>
              关闭
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setDialogOpen(false);
                setLastActionNote('已保存 Dialog 中的配置');
              }}
            >
              保存设置
            </Button>
          </div>
        }
      >
        <p style={{ margin: 0, color: 'var(--ds-text-secondary)' }}>
          所有弹窗均通过门户挂载至 body，自动锁定背景滚动并维持清晰的视觉对比度。
        </p>
      </Dialog>

      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          setLastActionNote('已确认执行高风险操作');
        }}
        title="确认暂停全部执行任务？"
        description="暂停后正在推进中的阶段将安全挂起，您可随时一键恢复运行。"
        confirmLabel="确认暂停"
        tone="warning"
      />

      <Drawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title="步骤执行详情"
        subtitle="阶段 2 · 撰写定价对比与建议报告"
        footer={
          <Button variant="secondary" onClick={() => setDrawerOpen(false)}>
            关闭抽屉
          </Button>
        }
      >
        <p style={{ margin: 0, color: 'var(--ds-text-secondary)' }}>
          侧边抽屉适合承载交付成果预览、工具调用明细与引用来源溯源，在不打断主工作流的前提下提供深度信息。
        </p>
      </Drawer>
    </div>
  );
}
