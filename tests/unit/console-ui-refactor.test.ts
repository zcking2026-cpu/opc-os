import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type {
  ApprovalBusinessPreviewDto,
  PendingApprovalDto,
  SessionIdentityDto,
  TaskDto,
  TaskStepDto,
} from '../../apps/console/src/api.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '../..');
const CONSOLE_DIR = resolve(REPO_ROOT, 'apps/console');
const CONSOLE_DIST_DIR = resolve(CONSOLE_DIR, 'dist');
const CONSOLE_SRC_REL_PREFIX = '../../apps/console/src/';

async function loadConsoleModule<T>(relativeFromSrc: string): Promise<T> {
  const specifier = `${CONSOLE_SRC_REL_PREFIX}${relativeFromSrc}`;
  return (await import(specifier)) as T;
}

const consoleRequire = createRequire(resolve(CONSOLE_DIR, 'package.json'));
const React = consoleRequire('react') as {
  readonly createElement: (
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: readonly unknown[]
  ) => unknown;
};
const ReactDomServer = consoleRequire('react-dom/server') as {
  readonly renderToStaticMarkup: (element: unknown) => string;
};

type SemanticTone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info';

type MyTaskFilterBucket =
  | 'all'
  | 'running'
  | 'waiting_user'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

type OpsCategory =
  | 'agents'
  | 'capabilities'
  | 'models'
  | 'memory'
  | 'execution'
  | 'governance'
  | 'evolution'
  | 'system'
  | 'design-system';

type ApprovalsTab = 'actions' | 'verifications' | 'clarifications';

type WorkspaceRoute =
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

interface OpsRoute {
  readonly space: 'ops';
  readonly category: OpsCategory;
  readonly subTab?: string;
}

type AppRoute = WorkspaceRoute | OpsRoute;

interface RouterModule {
  readonly OPS_CATEGORIES: readonly OpsCategory[];
  readonly APPROVALS_TABS: readonly ApprovalsTab[];
  readonly MY_TASK_FILTER_BUCKETS: readonly MyTaskFilterBucket[];
  readonly parseHashRoute: (hash: string) => AppRoute;
  readonly serializeHashRoute: (route: AppRoute) => string;
  readonly routesEqual: (a: AppRoute, b: AppRoute) => boolean;
}

interface UnifiedStatusDisplay {
  readonly rawStatus: string;
  readonly userLabel: string;
  readonly opsLabel: string;
  readonly tone: SemanticTone;
  readonly active?: boolean;
  readonly nextActionHint?: string;
}

interface TaskProgressInfo {
  readonly totalActiveSteps: number;
  readonly completedSteps: number;
  readonly verifyingSteps: number;
  readonly runningSteps: number;
  readonly percent: number | null;
}

interface StatusMapModule {
  readonly MY_TASK_FILTER_LABELS: Readonly<Record<MyTaskFilterBucket, string>>;
  readonly isTerminalStatus: (status: string) => boolean;
  readonly mapRawStatus: (status: string) => UnifiedStatusDisplay;
  readonly getStepStatusDisplay: (
    step: Pick<TaskStepDto, 'status' | 'inActivePlan'> & {
      readonly businessStatus?: string | null;
    },
  ) => UnifiedStatusDisplay;
  readonly getTaskStatusDisplay: (
    task: Pick<TaskDto, 'status' | 'paused' | 'steps'> & {
      readonly businessStatus?: string | null;
    },
    ctx?: { readonly pendingApprovalCount?: number; readonly openClarificationCount?: number },
  ) => UnifiedStatusDisplay;
  readonly classifyTaskBucket: (
    task: Pick<TaskDto, 'taskId' | 'status' | 'paused' | 'steps'>,
    approvals: readonly PendingApprovalDto[],
    hydratedClarificationCount?: number,
  ) => Exclude<MyTaskFilterBucket, 'all'>;
  readonly computeRealTaskProgress: (task: Pick<TaskDto, 'steps'>) => TaskProgressInfo;
  readonly sanitizeBlockedReasonForUser: (reason: string | null | undefined) => string | null;
  readonly formatFriendlyUsd: (formattedOrMicroUsd: string | null | undefined) => string;
  readonly formatUnavailableDeliverableMessage: (reason: string | null | undefined) => string;
  readonly mergeClarificationOptionDraft: (
    currentDraft: string | undefined,
    option: string,
    allOptions?: readonly string[],
  ) => string;
}

interface WorkspaceLayoutModule {
  readonly DRAWER_OPS_QUICK_ITEMS: readonly {
    readonly key: OpsCategory;
    readonly label: string;
    readonly route: OpsRoute;
  }[];
}

interface CapabilitiesTabModule {
  readonly CapabilitiesTab: unknown;
  readonly parseCredentialKeyValueInput: (
    raw: string,
    fieldLabel: string,
  ) =>
    | { readonly ok: true; readonly record: Record<string, string> | undefined }
    | { readonly ok: false; readonly message: string };
  readonly parseStdioReconnectArgsInput: (
    raw: string,
  ) =>
    | { readonly ok: true; readonly args: readonly string[] | undefined }
    | { readonly ok: false; readonly message: string };
}

interface TaskContextRailModule {
  readonly TaskContextRail: unknown;
}

interface MaturityContinuityTabModule {
  readonly MaturityContinuityTab: unknown;
}

type ApprovalEligibilityState =
  | 'reviewable'
  | 'incomplete'
  | 'expired'
  | 'redacted_or_ineligible_human'
  | 'service_principal_console_disabled';

interface ApprovalEligibilityEvaluation {
  readonly state: ApprovalEligibilityState;
  readonly canApproveInConsole: boolean;
  readonly requiresExpansion: boolean;
  readonly reviewKey: string;
  readonly reasonText: string | null;
  readonly riskLabel: string;
  readonly riskTone: 'warning' | 'danger' | 'info';
}

interface ApprovalPolicyModule {
  readonly buildApprovalReviewKey: (approval: PendingApprovalDto) => string;
  readonly isApprovalExpired: (
    approval: Pick<PendingApprovalDto, 'expiresAt'>,
    nowMs?: number,
  ) => boolean;
  readonly classifyApprovalRisk: (approval: PendingApprovalDto) => {
    readonly label: string;
    readonly tone: 'warning' | 'danger' | 'info';
  };
  readonly evaluateApprovalEligibility: (
    approval: PendingApprovalDto,
    session: SessionIdentityDto | null,
    nowMs?: number,
  ) => ApprovalEligibilityEvaluation;
  readonly getApprovalBusinessTitle: (approval: PendingApprovalDto) => string;
  readonly getApprovalBusinessSummary: (approval: PendingApprovalDto) => string;
}

interface ComponentsBarrelModule {
  readonly Button: unknown;
  readonly Badge: unknown;
  readonly StatusIndicator: unknown;
  readonly Progress: unknown;
  readonly Tabs: unknown;
  readonly DataTable: unknown;
  readonly EmptyState: unknown;
  readonly ErrorState: unknown;
  readonly TaskCard: unknown;
  readonly ApprovalCard: unknown;
  readonly DeliverableCard: unknown;
  readonly FilePreview: unknown;
  readonly Timeline: unknown;
}

interface MarkdownViewModule {
  readonly MarkdownView: unknown;
}

const VALID_SEMANTIC_TONES = new Set<SemanticTone>([
  'neutral',
  'primary',
  'success',
  'warning',
  'danger',
  'info',
]);

const CHINESE_CHAR_RE = /[\u4e00-\u9fa5]/;

function makeStep(overrides: Partial<TaskStepDto> = {}): TaskStepDto {
  return {
    stepId: 'step-1',
    stepKey: 's1',
    title: '准备研究资料',
    executionTier: 'T1',
    capabilityRef: null,
    status: 'RUNNING',
    epoch: 1,
    maxRetries: 3,
    retryCount: 0,
    assignedPrincipalId: 'agent:researcher',
    envelopeId: null,
    version: 1,
    planVersion: 1,
    inActivePlan: true,
    blockedReason: null,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    taskId: 'task-100',
    companyId: 'company-1',
    orgId: 'org-1',
    createdByPrincipalId: 'principal:founder',
    title: '季度市场竞品分析报告',
    goal: '整理目标赛道前五家竞品定价与差异化卖点',
    status: 'ACTIVE',
    priority: 1,
    version: 1,
    planVersion: 1,
    paused: false,
    pausedReason: null,
    blockedReason: null,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-03T09:30:00.000Z',
    completedAt: null,
    steps: [],
    ...overrides,
  };
}

function makePreview(
  overrides: Partial<ApprovalBusinessPreviewDto> = {},
): ApprovalBusinessPreviewDto {
  return {
    kind: 'payment',
    title: '向云服务供应商支付账单',
    summary: '拟支付 2026 年 12 月 GPU 算力账单 $120.00',
    fields: [
      { label: '收款方', value: 'Cloud Compute Inc.' },
      { label: '金额', value: '$120.00 USD' },
    ],
    incomplete: false,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<PendingApprovalDto> = {}): PendingApprovalDto {
  return {
    approvalId: 'apr-001',
    companyId: 'company-1',
    actionIntentId: 'intent-001',
    taskId: 'task-100',
    stepId: 'step-1',
    runId: 'run-001',
    capabilityRef: 'finance.payment.transfer',
    businessKey: 'pay-2026-12',
    targetRef: 'vendor:cloud-compute',
    params: { amountUsd: 120 },
    paramsHash: 'a'.repeat(64),
    requesterPrincipalId: 'agent:finance-bot',
    remaining: 1,
    estimatedCostMicroUsd: '120000000',
    status: 'PENDING',
    expiresAt: '2099-01-01T00:00:00.000Z',
    createdAt: '2026-12-03T09:00:00.000Z',
    businessSummary: '向 Cloud Compute Inc. 支付 120 美元算力账单',
    businessPreview: makePreview(),
    reviewRef: 'rev-valid-001',
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionIdentityDto> = {}): SessionIdentityDto {
  return {
    companyId: 'company-1',
    principalId: 'principal:founder',
    principalName: 'Founder Alice',
    kind: 'human',
    canUseFounderDesk: true,
    ...overrides,
  };
}

function renderHtml(
  component: unknown,
  props: Record<string, unknown> | null,
  ...children: readonly unknown[]
): string {
  return ReactDomServer.renderToStaticMarkup(React.createElement(component, props, ...children));
}

function findButtonOpenTagByLabel(html: string, label: string): string | null {
  const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
  for (const match of html.matchAll(buttonRe)) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    if (inner.includes(label)) {
      return attrs;
    }
  }
  return null;
}

describe('OPC OS Console UI Refactor (Phase 2-4)', () => {
  let routerMod: RouterModule;
  let statusMod: StatusMapModule;
  let approvalMod: ApprovalPolicyModule;
  let componentsMod: ComponentsBarrelModule;
  let markdownMod: MarkdownViewModule;
  let workspaceLayoutMod: WorkspaceLayoutModule;
  let capabilitiesTabMod: CapabilitiesTabModule;
  let taskContextRailMod: TaskContextRailModule;
  let maturityTabMod: MaturityContinuityTabModule;

  beforeAll(async () => {
    [
      routerMod,
      statusMod,
      approvalMod,
      componentsMod,
      markdownMod,
      workspaceLayoutMod,
      capabilitiesTabMod,
      taskContextRailMod,
      maturityTabMod,
    ] = await Promise.all([
      loadConsoleModule<RouterModule>('app/router.tsx'),
      loadConsoleModule<StatusMapModule>('design-system/status/status-map.ts'),
      loadConsoleModule<ApprovalPolicyModule>('design-system/status/approval-policy.ts'),
      loadConsoleModule<ComponentsBarrelModule>('design-system/components/index.ts'),
      loadConsoleModule<MarkdownViewModule>('components/MarkdownView.tsx'),
      loadConsoleModule<WorkspaceLayoutModule>('layouts/WorkspaceLayout.tsx'),
      loadConsoleModule<CapabilitiesTabModule>('components/CapabilitiesTab.tsx'),
      loadConsoleModule<TaskContextRailModule>('features/conversations/TaskContextRail.tsx'),
      loadConsoleModule<MaturityContinuityTabModule>('components/MaturityContinuityTab.tsx'),
    ]);
  });

  // ── 1. Hash SPA Router ─────────────────────────────────────────────────────
  describe('1. Hash SPA Router (parseHashRoute, serializeHashRoute, routesEqual)', () => {
    it('maps empty, root, and explicit home hashes to #/home', () => {
      const homeRoute: AppRoute = { space: 'workspace', page: 'home' };
      for (const raw of ['', '   ', '#', '#/', '#/home', '/home', '#/home?ignored=1']) {
        expect(routerMod.parseHashRoute(raw)).toEqual(homeRoute);
      }
      expect(routerMod.serializeHashRoute(homeRoute)).toBe('#/home');
    });

    it('parses and serializes all 7 User Workspace routes including query params', () => {
      // 1. home
      expect(routerMod.parseHashRoute('#/home')).toEqual({ space: 'workspace', page: 'home' });

      // 2. conversations (base, segment id, query params, combined)
      expect(routerMod.parseHashRoute('#/conversations')).toEqual({
        space: 'workspace',
        page: 'conversations',
      });
      expect(routerMod.parseHashRoute('#/conversations/thread-42')).toEqual({
        space: 'workspace',
        page: 'conversations',
        threadId: 'thread-42',
      });
      expect(
        routerMod.parseHashRoute(
          '#/conversations/thread%2F42?taskId=task-9&draftGoal=%E7%94%9F%E6%88%90%E5%91%A8%E6%8A%A5',
        ),
      ).toEqual({
        space: 'workspace',
        page: 'conversations',
        threadId: 'thread/42',
        taskId: 'task-9',
        draftGoal: '生成周报',
      });
      expect(routerMod.parseHashRoute('#/conversations?threadId=t-query&taskId=tk-1')).toEqual({
        space: 'workspace',
        page: 'conversations',
        threadId: 't-query',
        taskId: 'tk-1',
      });

      // 3. tasks + filter buckets
      expect(routerMod.parseHashRoute('#/tasks')).toEqual({ space: 'workspace', page: 'tasks' });
      expect(routerMod.parseHashRoute('#/tasks?filter=waiting_user')).toEqual({
        space: 'workspace',
        page: 'tasks',
        filter: 'waiting_user',
      });
      for (const bucket of routerMod.MY_TASK_FILTER_BUCKETS) {
        expect(routerMod.parseHashRoute(`#/tasks?filter=${bucket}`)).toEqual({
          space: 'workspace',
          page: 'tasks',
          filter: bucket,
        });
      }
      // Invalid filter is ignored safely
      expect(routerMod.parseHashRoute('#/tasks?filter=bogus_status')).toEqual({
        space: 'workspace',
        page: 'tasks',
      });
      // Canonical serialization omits default 'all' filter
      expect(
        routerMod.serializeHashRoute({ space: 'workspace', page: 'tasks', filter: 'all' }),
      ).toBe('#/tasks');
      expect(
        routerMod.serializeHashRoute({
          space: 'workspace',
          page: 'tasks',
          filter: 'waiting_user',
        }),
      ).toBe('#/tasks?filter=waiting_user');

      // 4. task-detail
      expect(routerMod.parseHashRoute('#/tasks/task-abc-123')).toEqual({
        space: 'workspace',
        page: 'task-detail',
        taskId: 'task-abc-123',
      });
      expect(
        routerMod.serializeHashRoute({
          space: 'workspace',
          page: 'task-detail',
          taskId: 'task/special id',
        }),
      ).toBe('#/tasks/task%2Fspecial%20id');

      // 5. approvals + tabs
      expect(routerMod.parseHashRoute('#/approvals')).toEqual({
        space: 'workspace',
        page: 'approvals',
      });
      expect(routerMod.parseHashRoute('#/approvals?tab=verifications')).toEqual({
        space: 'workspace',
        page: 'approvals',
        tab: 'verifications',
      });
      expect(routerMod.parseHashRoute('#/approvals/clarifications')).toEqual({
        space: 'workspace',
        page: 'approvals',
        tab: 'clarifications',
      });
      expect(routerMod.parseHashRoute('#/approvals?tab=unknown')).toEqual({
        space: 'workspace',
        page: 'approvals',
      });
      expect(
        routerMod.serializeHashRoute({
          space: 'workspace',
          page: 'approvals',
          tab: 'verifications',
        }),
      ).toBe('#/approvals?tab=verifications');

      // 6. deliverables + taskId
      expect(routerMod.parseHashRoute('#/deliverables')).toEqual({
        space: 'workspace',
        page: 'deliverables',
      });
      expect(routerMod.parseHashRoute('#/deliverables?taskId=task-777')).toEqual({
        space: 'workspace',
        page: 'deliverables',
        taskId: 'task-777',
      });
      expect(routerMod.parseHashRoute('#/deliverables/task-888')).toEqual({
        space: 'workspace',
        page: 'deliverables',
        taskId: 'task-888',
      });
      expect(
        routerMod.serializeHashRoute({
          space: 'workspace',
          page: 'deliverables',
          taskId: 'task-777',
        }),
      ).toBe('#/deliverables?taskId=task-777');

      // 7. settings
      expect(routerMod.parseHashRoute('#/settings')).toEqual({
        space: 'workspace',
        page: 'settings',
      });
      expect(routerMod.serializeHashRoute({ space: 'workspace', page: 'settings' })).toBe(
        '#/settings',
      );
    });

    it('parses and serializes all 9 AI Operations routes including subTab', () => {
      expect(routerMod.OPS_CATEGORIES).toEqual([
        'agents',
        'capabilities',
        'models',
        'memory',
        'execution',
        'governance',
        'evolution',
        'system',
        'design-system',
      ]);

      for (const category of routerMod.OPS_CATEGORIES) {
        const parsedBase = routerMod.parseHashRoute(`#/ops/${category}`);
        expect(parsedBase).toEqual({ space: 'ops', category });
        expect(routerMod.serializeHashRoute(parsedBase)).toBe(`#/ops/${category}`);

        const parsedSubQuery = routerMod.parseHashRoute(`#/ops/${category}?subTab=panel-a`);
        expect(parsedSubQuery).toEqual({ space: 'ops', category, subTab: 'panel-a' });
        expect(routerMod.serializeHashRoute(parsedSubQuery)).toBe(
          `#/ops/${category}?subTab=panel-a`,
        );

        const parsedSubSeg = routerMod.parseHashRoute(`#/ops/${category}/panel-b`);
        expect(parsedSubSeg).toEqual({ space: 'ops', category, subTab: 'panel-b' });
      }

      // Unknown or missing ops category falls back safely to 'execution'
      expect(routerMod.parseHashRoute('#/ops')).toEqual({ space: 'ops', category: 'execution' });
      expect(routerMod.parseHashRoute('#/ops/nonexistent-category')).toEqual({
        space: 'ops',
        category: 'execution',
      });
    });

    it('handles malformed hashes safely without throwing and roundtrips all canonical routes', () => {
      // Malformed percent-encoding never throws
      expect(() => routerMod.parseHashRoute('#/conversations/%E0%A4%A')).not.toThrow();
      expect(routerMod.parseHashRoute('#/conversations/%E0%A4%A')).toEqual({
        space: 'workspace',
        page: 'conversations',
        threadId: '%E0%A4%A',
      });
      expect(() => routerMod.parseHashRoute('#/tasks/%ZZ')).not.toThrow();
      expect(routerMod.parseHashRoute('#/tasks/%ZZ')).toEqual({
        space: 'workspace',
        page: 'task-detail',
        taskId: '%ZZ',
      });
      expect(() => routerMod.parseHashRoute('#/ops/%E0%A4%A/%FF')).not.toThrow();
      expect(routerMod.parseHashRoute('#/ops/%E0%A4%A/%FF')).toEqual({
        space: 'ops',
        category: 'execution',
        subTab: '%FF',
      });

      // Unknown paths safely fall back to home
      expect(routerMod.parseHashRoute('#/does-not-exist/foo/bar')).toEqual({
        space: 'workspace',
        page: 'home',
      });

      // Extra slashes and missing leading hash
      expect(routerMod.parseHashRoute('#///tasks///task-55')).toEqual({
        space: 'workspace',
        page: 'task-detail',
        taskId: 'task-55',
      });
      expect(routerMod.parseHashRoute('/approvals?tab=actions')).toEqual({
        space: 'workspace',
        page: 'approvals',
        tab: 'actions',
      });

      // Full roundtrip verification across all workspace & ops route shapes
      const canonicalRoutes: readonly AppRoute[] = [
        { space: 'workspace', page: 'home' },
        { space: 'workspace', page: 'conversations' },
        {
          space: 'workspace',
          page: 'conversations',
          threadId: 'thread:abc/1',
          taskId: 'task-1',
          draftGoal: '准备发布计划',
        },
        { space: 'workspace', page: 'tasks' },
        { space: 'workspace', page: 'tasks', filter: 'waiting_approval' },
        { space: 'workspace', page: 'task-detail', taskId: 'task-xyz-99' },
        { space: 'workspace', page: 'approvals' },
        { space: 'workspace', page: 'approvals', tab: 'verifications' },
        { space: 'workspace', page: 'deliverables' },
        { space: 'workspace', page: 'deliverables', taskId: 'task-deliv-1' },
        { space: 'workspace', page: 'settings' },
        ...routerMod.OPS_CATEGORIES.map((category): OpsRoute => ({ space: 'ops', category })),
        { space: 'ops', category: 'agents', subTab: 'hr' },
        { space: 'ops', category: 'evolution', subTab: 'self-rd' },
        { space: 'ops', category: 'system', subTab: 'business' },
      ];

      for (const route of canonicalRoutes) {
        const serialized = routerMod.serializeHashRoute(route);
        expect(serialized.startsWith('#/')).toBe(true);
        const reparsed = routerMod.parseHashRoute(serialized);
        expect(routerMod.routesEqual(route, reparsed)).toBe(true);
      }

      // routesEqual negative checks across workspace and ops variants
      expect(
        routerMod.routesEqual(
          { space: 'workspace', page: 'home' },
          { space: 'ops', category: 'execution' },
        ),
      ).toBe(false);
      expect(
        routerMod.routesEqual(
          { space: 'workspace', page: 'home' },
          { space: 'workspace', page: 'settings' },
        ),
      ).toBe(false);
      expect(
        routerMod.routesEqual(
          { space: 'workspace', page: 'tasks', filter: 'running' },
          { space: 'workspace', page: 'tasks', filter: 'failed' },
        ),
      ).toBe(false);
      expect(
        routerMod.routesEqual(
          { space: 'workspace', page: 'task-detail', taskId: 't1' },
          { space: 'workspace', page: 'task-detail', taskId: 't2' },
        ),
      ).toBe(false);
      expect(
        routerMod.routesEqual(
          { space: 'workspace', page: 'approvals', tab: 'actions' },
          { space: 'workspace', page: 'approvals', tab: 'verifications' },
        ),
      ).toBe(false);
      expect(
        routerMod.routesEqual(
          { space: 'workspace', page: 'deliverables', taskId: 't1' },
          { space: 'workspace', page: 'deliverables', taskId: 't2' },
        ),
      ).toBe(false);
      expect(
        routerMod.routesEqual(
          { space: 'workspace', page: 'conversations', threadId: 't1' },
          { space: 'workspace', page: 'conversations', threadId: 't2' },
        ),
      ).toBe(false);
      expect(
        routerMod.routesEqual(
          { space: 'ops', category: 'agents', subTab: 'org' },
          { space: 'ops', category: 'agents', subTab: 'hr' },
        ),
      ).toBe(false);

      // Whitespace-only optional params are stripped on serialization
      expect(
        routerMod.serializeHashRoute({
          space: 'workspace',
          page: 'conversations',
          threadId: '   ',
          taskId: '',
          draftGoal: '  ',
        }),
      ).toBe('#/conversations');
      expect(
        routerMod.serializeHashRoute({ space: 'ops', category: 'models', subTab: '   ' }),
      ).toBe('#/ops/models');
    });
  });

  // ── 2. Unified Status Map & Deterministic 7-Bucket Task Filter Precedence ──
  describe('2. Unified Status Map & Deterministic 7-Bucket Task Filter Precedence', () => {
    const ALL_DOMAIN_STATUSES = [
      'DRAFT',
      'READY',
      'LEASED',
      'RUNNING',
      'ACTIVE',
      'WAITING',
      'WAITING_APPROVAL',
      'READY_TO_RESUME',
      'RETRY_READY',
      'VERIFYING',
      'BLOCKED',
      'STALE',
      'CANCELLING',
      'SUCCEEDED',
      'COMPLETED',
      'FAILED',
      'LOST',
      'CANCELLED',
    ] as const;

    it('maps every domain status to a clean Chinese userLabel and valid semantic tone', () => {
      for (const raw of ALL_DOMAIN_STATUSES) {
        const mapped = statusMod.mapRawStatus(raw);
        expect(mapped.rawStatus).toBe(raw);
        expect(mapped.opsLabel).toBe(raw);
        expect(VALID_SEMANTIC_TONES.has(mapped.tone)).toBe(true);
        expect(CHINESE_CHAR_RE.test(mapped.userLabel)).toBe(true);
        // Never leak raw uppercase enum as userLabel
        expect(mapped.userLabel).not.toBe(raw);
        expect(mapped.userLabel).not.toMatch(/^[A-Z0-9_]+$/);

        // Case-insensitive and whitespace-tolerant normalization
        const normalized = statusMod.mapRawStatus(`  ${raw.toLowerCase()}  `);
        expect(normalized).toEqual(mapped);
      }

      // Unknown status falls back safely to neutral Chinese label
      const unknown = statusMod.mapRawStatus('FUTURE_EXPERIMENTAL_STATE');
      expect(unknown.tone).toBe('neutral');
      expect(CHINESE_CHAR_RE.test(unknown.userLabel)).toBe(true);
      expect(unknown.userLabel).not.toContain('FUTURE_EXPERIMENTAL_STATE');
    });

    it('maps inactive/superseded steps to "已替换（历史步骤）" without leaking raw enums', () => {
      for (const rawStatus of ['RUNNING', 'FAILED', 'BLOCKED', 'SUCCEEDED', 'WAITING_APPROVAL']) {
        const display = statusMod.getStepStatusDisplay({
          status: rawStatus,
          inActivePlan: false,
          businessStatus: 'RAW_ENUM_SHOULD_NOT_LEAK',
        });
        expect(display.userLabel).toBe('已替换（历史步骤）');
        expect(display.tone).toBe('neutral');
        expect(display.userLabel).not.toMatch(/[A-Z_]{3,}/);
      }

      // Active step preserves Chinese businessStatus override, ignores raw ASCII businessStatus
      const activeWithZh = statusMod.getStepStatusDisplay({
        status: 'RUNNING',
        inActivePlan: true,
        businessStatus: '正在汇总财报数据',
      });
      expect(activeWithZh.userLabel).toBe('正在汇总财报数据');
      expect(activeWithZh.tone).toBe('primary');

      const activeWithRaw = statusMod.getStepStatusDisplay({
        status: 'VERIFYING',
        inActivePlan: true,
        businessStatus: 'VERIFYING',
      });
      expect(activeWithRaw.userLabel).toBe('等待验收');
      expect(activeWithRaw.tone).toBe('warning');
    });

    it('classifies tasks deterministically across all 7 operational filter buckets with strict precedence', () => {
      const approvalForTask = makeApproval({ taskId: 'task-100' });

      // Task-level BLOCKED -> 'failed' (even if paused or has approval/clarification)
      expect(
        statusMod.classifyTaskBucket(
          makeTask({ status: 'BLOCKED', paused: true }),
          [approvalForTask],
          2,
        ),
      ).toBe('failed');
      expect(statusMod.classifyTaskBucket(makeTask({ status: 'FAILED' }), [])).toBe('failed');
      expect(statusMod.classifyTaskBucket(makeTask({ status: 'LOST' }), [])).toBe('failed');

      // Active non-terminal task with active FAILED/BLOCKED/LOST step -> 'failed'
      expect(
        statusMod.classifyTaskBucket(
          makeTask({
            status: 'ACTIVE',
            steps: [makeStep({ status: 'BLOCKED', inActivePlan: true })],
          }),
          [],
        ),
      ).toBe('failed');
      // Superseded historical failed step must NOT poison active task into 'failed'
      expect(
        statusMod.classifyTaskBucket(
          makeTask({
            status: 'ACTIVE',
            steps: [
              makeStep({ stepId: 'old', status: 'FAILED', inActivePlan: false }),
              makeStep({ stepId: 'new', status: 'RUNNING', inActivePlan: true }),
            ],
          }),
          [],
        ),
      ).toBe('running');

      // paused === true -> 'waiting_user'
      expect(
        statusMod.classifyTaskBucket(makeTask({ status: 'ACTIVE', paused: true }), []),
      ).toBe('waiting_user');

      // Pending approval match -> 'waiting_approval' (takes precedence over paused / clarifications / DRAFT)
      expect(
        statusMod.classifyTaskBucket(
          makeTask({ status: 'ACTIVE', paused: true }),
          [approvalForTask],
          3,
        ),
      ).toBe('waiting_approval');
      expect(
        statusMod.classifyTaskBucket(
          makeTask({
            status: 'ACTIVE',
            steps: [makeStep({ status: 'WAITING_APPROVAL', inActivePlan: true })],
          }),
          [],
        ),
      ).toBe('waiting_approval');

      // Hydrated clarification count > 0 -> 'waiting_user'
      expect(statusMod.classifyTaskBucket(makeTask({ status: 'ACTIVE' }), [], 1)).toBe(
        'waiting_user',
      );

      // DRAFT & VERIFYING -> 'waiting_user'
      expect(statusMod.classifyTaskBucket(makeTask({ status: 'DRAFT' }), [])).toBe('waiting_user');
      expect(statusMod.classifyTaskBucket(makeTask({ status: 'VERIFYING' }), [])).toBe(
        'waiting_user',
      );
      expect(
        statusMod.classifyTaskBucket(
          makeTask({
            status: 'ACTIVE',
            steps: [makeStep({ status: 'VERIFYING', inActivePlan: true })],
          }),
          [],
        ),
      ).toBe('waiting_user');

      // CANCELLED / CANCELLING -> 'cancelled' (highest precedence even if steps failed or approvals exist)
      expect(
        statusMod.classifyTaskBucket(
          makeTask({
            status: 'CANCELLED',
            steps: [makeStep({ status: 'FAILED', inActivePlan: true })],
          }),
          [approvalForTask],
          1,
        ),
      ).toBe('cancelled');
      expect(statusMod.classifyTaskBucket(makeTask({ status: 'CANCELLING' }), [])).toBe(
        'cancelled',
      );

      // COMPLETED / SUCCEEDED -> 'completed'
      expect(statusMod.classifyTaskBucket(makeTask({ status: 'COMPLETED' }), [])).toBe('completed');
      expect(statusMod.classifyTaskBucket(makeTask({ status: 'SUCCEEDED' }), [])).toBe('completed');

      // Active running tasks -> 'running'
      expect(
        statusMod.classifyTaskBucket(
          makeTask({
            status: 'ACTIVE',
            steps: [makeStep({ status: 'RUNNING', inActivePlan: true })],
          }),
          [],
        ),
      ).toBe('running');
      expect(statusMod.classifyTaskBucket(makeTask({ status: 'READY' }), [])).toBe('running');
    });

    it('computes real step progress strictly from active steps and never fabricates percentages', () => {
      // Zero steps -> percent: null
      expect(statusMod.computeRealTaskProgress(makeTask({ steps: [] }))).toEqual({
        totalActiveSteps: 0,
        completedSteps: 0,
        verifyingSteps: 0,
        runningSteps: 0,
        percent: null,
      });

      // Only superseded historical steps -> percent: null
      expect(
        statusMod.computeRealTaskProgress(
          makeTask({
            steps: [
              makeStep({ stepId: 'old-1', status: 'SUCCEEDED', inActivePlan: false }),
              makeStep({ stepId: 'old-2', status: 'FAILED', inActivePlan: false }),
            ],
          }),
        ),
      ).toEqual({
        totalActiveSteps: 0,
        completedSteps: 0,
        verifyingSteps: 0,
        runningSteps: 0,
        percent: null,
      });

      // Mix of active and superseded steps -> exact ratio of active steps only
      expect(
        statusMod.computeRealTaskProgress(
          makeTask({
            steps: [
              makeStep({ stepId: 'old-1', status: 'SUCCEEDED', inActivePlan: false }),
              makeStep({ stepId: 's-1', status: 'SUCCEEDED', inActivePlan: true }),
              makeStep({ stepId: 's-2', status: 'COMPLETED', inActivePlan: true }),
              makeStep({ stepId: 's-3', status: 'VERIFYING', inActivePlan: true }),
              makeStep({ stepId: 's-4', status: 'RUNNING', inActivePlan: true }),
            ],
          }),
        ),
      ).toEqual({
        totalActiveSteps: 4,
        completedSteps: 2,
        verifyingSteps: 1,
        runningSteps: 1,
        percent: 50,
      });

      // 1 of 3 completed -> 33%
      expect(
        statusMod.computeRealTaskProgress(
          makeTask({
            steps: [
              makeStep({ stepId: 's-1', status: 'SUCCEEDED', inActivePlan: true }),
              makeStep({ stepId: 's-2', status: 'LEASED', inActivePlan: true }),
              makeStep({ stepId: 's-3', status: 'READY', inActivePlan: true }),
            ],
          }),
        ),
      ).toEqual({
        totalActiveSteps: 3,
        completedSteps: 1,
        verifyingSteps: 0,
        runningSteps: 1,
        percent: 33,
      });
    });

    it('redacts raw backend blocked reasons into plain Chinese user explanations', () => {
      expect(statusMod.sanitizeBlockedReasonForUser(null)).toBeNull();
      expect(statusMod.sanitizeBlockedReasonForUser(undefined)).toBeNull();
      expect(statusMod.sanitizeBlockedReasonForUser('   ')).toBeNull();

      const fencing = statusMod.sanitizeBlockedReasonForUser(
        'FENCING_EPOCH_STALE: SubmitStepOutcome rejected worker lease epoch 3',
      );
      expect(fencing).not.toBeNull();
      expect(CHINESE_CHAR_RE.test(fencing!)).toBe(true);
      expect(fencing).not.toContain('FENCING_EPOCH_STALE');
      expect(fencing).not.toContain('SubmitStepOutcome');

      const submitOnly = statusMod.sanitizeBlockedReasonForUser('SubmitStepOutcome timed out');
      expect(submitOnly).toBe(fencing);

      const budget = statusMod.sanitizeBlockedReasonForUser(
        'BUDGET_INSUFFICIENT: envelope env-9 has 0 microUsd remaining',
      );
      expect(budget).not.toBeNull();
      expect(CHINESE_CHAR_RE.test(budget!)).toBe(true);
      expect(budget).not.toContain('BUDGET_INSUFFICIENT');

      const model = statusMod.sanitizeBlockedReasonForUser(
        'NO_FEASIBLE_PROFILE: cannot select routing profile for tier T3',
      );
      expect(model).not.toBeNull();
      expect(CHINESE_CHAR_RE.test(model!)).toBe(true);
      expect(model).not.toContain('NO_FEASIBLE_PROFILE');

      const perm = statusMod.sanitizeBlockedReasonForUser(
        'ORCHESTRATION_PERMISSION_MISSING: principal lacks approval role',
      );
      expect(perm).not.toBeNull();
      expect(CHINESE_CHAR_RE.test(perm!)).toBe(true);
      expect(perm).not.toContain('ORCHESTRATION_PERMISSION_MISSING');

      const loop = statusMod.sanitizeBlockedReasonForUser('HALTED_LOOP: exceeded max iterations');
      expect(loop).not.toBeNull();
      expect(CHINESE_CHAR_RE.test(loop!)).toBe(true);
      expect(loop).not.toContain('HALTED_LOOP');

      const stopped = statusMod.sanitizeBlockedReasonForUser('COMPANY_STOPPED: emergency halt');
      expect(stopped).not.toBeNull();
      expect(CHINESE_CHAR_RE.test(stopped!)).toBe(true);
      expect(stopped).not.toContain('COMPANY_STOPPED');

      const stripped = statusMod.sanitizeBlockedReasonForUser('CUSTOM_BACKEND_CODE: 外部接口暂不可用');
      expect(stripped).toBe('外部接口暂不可用');

      // Wrapped runtime exceptions (A2:F-004): must redact embedded codes & raw exception strings
      const wrappedExecFailed = statusMod.sanitizeBlockedReasonForUser(
        "步骤执行出错（EXECUTION_FAILED）：TypeError: Cannot read properties of undefined (reading 'model') at runStep (file:///app/packages/runtime/src/runner.ts:123:9)",
      );
      expect(wrappedExecFailed).not.toBeNull();
      expect(CHINESE_CHAR_RE.test(wrappedExecFailed!)).toBe(true);
      expect(wrappedExecFailed).not.toContain('EXECUTION_FAILED');
      expect(wrappedExecFailed).not.toContain('TypeError');
      expect(wrappedExecFailed).not.toContain('runner.ts');
      expect(wrappedExecFailed).not.toContain('可用的 AI 模型');

      const wrappedNoProfile = statusMod.sanitizeBlockedReasonForUser(
        '步骤执行前置检查失败（NO_FEASIBLE_PROFILE）：No model profile satisfies tier T3',
      );
      expect(wrappedNoProfile).not.toBeNull();
      expect(wrappedNoProfile).toContain('可用的 AI 模型');
      expect(wrappedNoProfile).not.toContain('NO_FEASIBLE_PROFILE');
      expect(wrappedNoProfile).not.toContain('satisfies tier T3');

      const wrappedBudget = statusMod.sanitizeBlockedReasonForUser(
        '步骤执行前置检查失败（BUDGET_INSUFFICIENT）：envelope env-1 remaining 0 microUsd',
      );
      expect(wrappedBudget).toContain('预算');
      expect(wrappedBudget).not.toContain('BUDGET_INSUFFICIENT');
      expect(wrappedBudget).not.toContain('env-1');

      const wrappedQuota = statusMod.sanitizeBlockedReasonForUser(
        '步骤执行出错（QUOTA_EXCEEDED）：429 concurrency limit reached',
      );
      expect(wrappedQuota).toContain('并发或配额');
      expect(wrappedQuota).not.toContain('QUOTA_EXCEEDED');
      expect(wrappedQuota).not.toContain('429');

      const wrappedForbidden = statusMod.sanitizeBlockedReasonForUser(
        '步骤执行出错（FORBIDDEN）：principal lacks capability permission',
      );
      expect(wrappedForbidden).toContain('缺少必要授权');
      expect(wrappedForbidden).not.toContain('FORBIDDEN');
      expect(wrappedForbidden).not.toContain('principal');

      const wrappedUnknown = statusMod.sanitizeBlockedReasonForUser(
        '步骤执行出错（PG_POOL_PANIC）：ECONNREFUSED 10.0.0.8:5432 password auth failed',
      );
      expect(wrappedUnknown).not.toBeNull();
      expect(CHINESE_CHAR_RE.test(wrappedUnknown!)).toBe(true);
      expect(wrappedUnknown).not.toContain('PG_POOL_PANIC');
      expect(wrappedUnknown).not.toContain('ECONNREFUSED');
      expect(wrappedUnknown).not.toContain('10.0.0.8');
      expect(wrappedUnknown).not.toContain('password');

      const wrappedUnknownPreflight = statusMod.sanitizeBlockedReasonForUser(
        '步骤执行前置检查失败（WEIRD_PREFLIGHT_ERR）：SQLSTATE 42P01 missing relation',
      );
      expect(wrappedUnknownPreflight).toContain('前置检查未通过');
      expect(wrappedUnknownPreflight).not.toContain('WEIRD_PREFLIGHT_ERR');
      expect(wrappedUnknownPreflight).not.toContain('SQLSTATE');

      const embeddedArbitrary = statusMod.sanitizeBlockedReasonForUser(
        '任务受阻（VENDOR_GATEWAY_502）：Upstream Bad Gateway at api.vendor.internal',
      );
      expect(embeddedArbitrary).not.toContain('VENDOR_GATEWAY_502');
      expect(embeddedArbitrary).not.toContain('Bad Gateway');
      expect(embeddedArbitrary).not.toContain('api.vendor.internal');

      const rawUnwrappedJsError = statusMod.sanitizeBlockedReasonForUser(
        "TypeError: Cannot read properties of null (reading 'id')",
      );
      expect(rawUnwrappedJsError).not.toBeNull();
      expect(CHINESE_CHAR_RE.test(rawUnwrappedJsError!)).toBe(true);
      expect(rawUnwrappedJsError).not.toContain('TypeError');
      expect(rawUnwrappedJsError).not.toContain('Cannot read properties');
    });

    it('derives task status display accurately for paused, approvals, clarifications, and blocked steps', () => {
      const pausedDisplay = statusMod.getTaskStatusDisplay(
        makeTask({ status: 'ACTIVE', paused: true }),
      );
      expect(pausedDisplay.userLabel).toBe('已暂停');
      expect(pausedDisplay.tone).toBe('warning');

      const approvalDisplay = statusMod.getTaskStatusDisplay(makeTask({ status: 'ACTIVE' }), {
        pendingApprovalCount: 1,
      });
      expect(approvalDisplay.userLabel).toBe('等待审批');
      expect(approvalDisplay.tone).toBe('warning');

      const clarificationDisplay = statusMod.getTaskStatusDisplay(makeTask({ status: 'ACTIVE' }), {
        openClarificationCount: 2,
      });
      expect(clarificationDisplay.userLabel).toBe('等待你补充信息');
      expect(clarificationDisplay.tone).toBe('warning');

      const blockedStepDisplay = statusMod.getTaskStatusDisplay(
        makeTask({
          status: 'ACTIVE',
          steps: [makeStep({ status: 'FAILED', inActivePlan: true })],
        }),
      );
      expect(blockedStepDisplay.userLabel).toBe('部分步骤遇阻');
      expect(blockedStepDisplay.tone).toBe('danger');
    });

    it('aligns failed-step primary badge with failed bucket while keeping secondary alert chips for open clarifications and pending approvals', () => {
      const approvalForTask = makeApproval({ taskId: 'task-mixed-approval' });

      // 1. Active task with BOTH a failed active step AND open clarifications
      const failedWithClarificationTask = makeTask({
        taskId: 'task-mixed-clar',
        status: 'ACTIVE',
        steps: [
          makeStep({ stepId: 's-fail', status: 'FAILED', inActivePlan: true }),
          makeStep({ stepId: 's-wait', status: 'WAITING', inActivePlan: true }),
        ],
      });
      expect(statusMod.classifyTaskBucket(failedWithClarificationTask, [], 2)).toBe('failed');
      const failedClarDisplay = statusMod.getTaskStatusDisplay(failedWithClarificationTask, {
        openClarificationCount: 2,
      });
      expect(failedClarDisplay.userLabel).toBe('部分步骤遇阻');
      expect(failedClarDisplay.tone).toBe('danger');

      const failedClarCardHtml = renderHtml(componentsMod.TaskCard, {
        task: failedWithClarificationTask,
        approvals: [],
        openClarificationCount: 2,
        onOpenDetail: () => undefined,
      });
      expect(failedClarCardHtml).toContain('ds-status--danger');
      expect(failedClarCardHtml).toContain('部分步骤遇阻');
      expect(failedClarCardHtml).toContain('2 项待补充');

      // 2. Active task with BOTH a failed active step AND a pending approval (even when paused)
      const failedWithApprovalTask = makeTask({
        taskId: 'task-mixed-approval',
        status: 'ACTIVE',
        paused: true,
        steps: [
          makeStep({ stepId: 's-fail', status: 'FAILED', inActivePlan: true }),
          makeStep({ stepId: 's-appr', status: 'WAITING_APPROVAL', inActivePlan: true }),
        ],
      });
      expect(statusMod.classifyTaskBucket(failedWithApprovalTask, [approvalForTask], 1)).toBe(
        'failed',
      );
      const failedApprovalDisplay = statusMod.getTaskStatusDisplay(failedWithApprovalTask, {
        pendingApprovalCount: 1,
        openClarificationCount: 1,
      });
      expect(failedApprovalDisplay.userLabel).toBe('部分步骤遇阻');
      expect(failedApprovalDisplay.tone).toBe('danger');

      const failedApprovalCardHtml = renderHtml(componentsMod.TaskCard, {
        task: failedWithApprovalTask,
        approvals: [approvalForTask],
        openClarificationCount: 1,
        onOpenDetail: () => undefined,
      });
      expect(failedApprovalCardHtml).toContain('ds-status--danger');
      expect(failedApprovalCardHtml).toContain('部分步骤遇阻');
      expect(failedApprovalCardHtml).toContain('1 项待审批');

      // 3. Paused task with pending approval (and NO failed steps) aligns with waiting_approval bucket
      const pausedApprovalTask = makeTask({
        taskId: 'task-mixed-approval',
        status: 'ACTIVE',
        paused: true,
        steps: [makeStep({ stepId: 's-appr', status: 'WAITING_APPROVAL', inActivePlan: true })],
      });
      expect(statusMod.classifyTaskBucket(pausedApprovalTask, [approvalForTask], 0)).toBe(
        'waiting_approval',
      );
      const pausedApprovalDisplay = statusMod.getTaskStatusDisplay(pausedApprovalTask, {
        pendingApprovalCount: 1,
      });
      expect(pausedApprovalDisplay.userLabel).toBe('等待审批');
      expect(pausedApprovalDisplay.tone).toBe('warning');
    });

    it('formats every unavailable deliverable reason including artifact store errors cleanly in Chinese', () => {
      const reasons = [
        'unverified_provenance',
        'artifact_store_unconfigured',
        'artifact_unreadable',
        'artifact_missing',
        'read_failed',
        'no_artifact',
        'unknown_reason_code',
        null,
        undefined,
      ] as const;

      const rendered = reasons.map((reason) =>
        statusMod.formatUnavailableDeliverableMessage(reason),
      );
      for (const [idx, msg] of rendered.entries()) {
        expect(msg.trim().length).toBeGreaterThan(0);
        expect(CHINESE_CHAR_RE.test(msg)).toBe(true);
        const raw = reasons[idx];
        if (typeof raw === 'string') {
          expect(msg).not.toContain(raw);
        }
      }
      expect(statusMod.formatUnavailableDeliverableMessage('artifact_store_unconfigured')).toContain(
        '制品存储',
      );
      expect(statusMod.formatUnavailableDeliverableMessage('artifact_unreadable')).toContain(
        '无法读取',
      );
      expect(statusMod.formatUnavailableDeliverableMessage('unverified_provenance')).toContain(
        '可信来源校验',
      );
    });

    it('merges clarification quick-option chips deterministically without overwriting custom user drafts or duplicating options', () => {
      const options = ['保留标准版报价', '补充年度企业折扣方案'] as const;

      // Empty or whitespace draft selects clicked chip directly
      expect(statusMod.mergeClarificationOptionDraft('', '保留标准版报价', options)).toBe(
        '保留标准版报价',
      );
      expect(statusMod.mergeClarificationOptionDraft('   ', '补充年度企业折扣方案', options)).toBe(
        '补充年度企业折扣方案',
      );

      // Clicking another quick option when current draft is an exact quick option replaces cleanly
      expect(
        statusMod.mergeClarificationOptionDraft(
          '保留标准版报价',
          '补充年度企业折扣方案',
          options,
        ),
      ).toBe('补充年度企业折扣方案');

      // Custom typed user draft is preserved and clicked option appends on a new line
      expect(
        statusMod.mergeClarificationOptionDraft('预算控制在 5 万元以内', '保留标准版报价', options),
      ).toBe('预算控制在 5 万元以内\n保留标准版报价');

      // Re-clicking an already appended option line is idempotent
      expect(
        statusMod.mergeClarificationOptionDraft(
          '预算控制在 5 万元以内\n保留标准版报价',
          '保留标准版报价',
          options,
        ),
      ).toBe('预算控制在 5 万元以内\n保留标准版报价');

      // Blank option does not mutate draft
      expect(statusMod.mergeClarificationOptionDraft('现有草稿', '   ', options)).toBe('现有草稿');
    });

    it('exposes all 8/8 AI Operations categories in WorkspaceLayout DRAWER_OPS_QUICK_ITEMS', () => {
      const primaryOpsCategories = routerMod.OPS_CATEGORIES.filter(
        (category) => category !== 'design-system',
      );
      expect(primaryOpsCategories).toHaveLength(8);
      expect(workspaceLayoutMod.DRAWER_OPS_QUICK_ITEMS).toHaveLength(8);

      const keys = workspaceLayoutMod.DRAWER_OPS_QUICK_ITEMS.map((item) => item.key);
      expect(keys).toEqual(primaryOpsCategories);
      expect(keys).toContain('memory');
      expect(keys).toContain('evolution');

      for (const item of workspaceLayoutMod.DRAWER_OPS_QUICK_ITEMS) {
        expect(item.label.trim().length).toBeGreaterThan(0);
        expect(item.route).toEqual({ space: 'ops', category: item.key });
        expect(routerMod.serializeHashRoute(item.route)).toBe(`#/ops/${item.key}`);
      }
    });
  });

  // ── 3. Unified 4-State Approval Eligibility ────────────────────────────────
  describe('3. Unified 4-State Approval Eligibility (evaluateApprovalEligibility, buildApprovalReviewKey)', () => {
    const FIXED_NOW = Date.parse('2026-12-03T10:00:00.000Z');
    const FUTURE_ISO = '2026-12-03T12:00:00.000Z';
    const PAST_ISO = '2026-12-03T09:00:00.000Z';

    it('evaluates all 5 approval eligibility states accurately', () => {
      const humanSession = makeSession({ kind: 'human' });
      const serviceSession = makeSession({
        kind: 'service',
        principalId: 'service:ci-bot',
        principalName: 'CI Bot',
      });

      // 1. 'reviewable': eligible human + complete preview + valid reviewRef + unexpired
      const reviewable = approvalMod.evaluateApprovalEligibility(
        makeApproval({
          expiresAt: FUTURE_ISO,
          businessPreview: makePreview({ incomplete: false }),
          reviewRef: 'rev-12345',
        }),
        humanSession,
        FIXED_NOW,
      );
      expect(reviewable.state).toBe('reviewable');
      expect(reviewable.canApproveInConsole).toBe(true);
      expect(reviewable.requiresExpansion).toBe(true);
      expect(reviewable.reasonText).toBeNull();
      expect(reviewable.riskTone).toBe('danger');

      // 2. 'incomplete': incomplete preview strictly disabled
      const incomplete = approvalMod.evaluateApprovalEligibility(
        makeApproval({
          expiresAt: FUTURE_ISO,
          businessPreview: makePreview({
            incomplete: true,
            missingTerms: ['收款账户', '币种'],
          }),
          reviewRef: 'rev-12345',
        }),
        humanSession,
        FIXED_NOW,
      );
      expect(incomplete.state).toBe('incomplete');
      expect(incomplete.canApproveInConsole).toBe(false);
      expect(incomplete.requiresExpansion).toBe(false);
      expect(incomplete.reasonText).toContain('收款账户');
      expect(incomplete.reasonText).toContain('币种');

      // 3. 'expired': past expiresAt disabled (even if preview is valid or session is service)
      const expired = approvalMod.evaluateApprovalEligibility(
        makeApproval({
          expiresAt: PAST_ISO,
          businessPreview: makePreview({ incomplete: false }),
          reviewRef: 'rev-12345',
        }),
        humanSession,
        FIXED_NOW,
      );
      expect(expired.state).toBe('expired');
      expect(expired.canApproveInConsole).toBe(false);
      expect(expired.requiresExpansion).toBe(false);
      expect(expired.reasonText).toContain('已过有效期');

      // Exact boundary: nowMs === Date.parse(expiresAt) is expired
      const exactBoundaryExpired = approvalMod.evaluateApprovalEligibility(
        makeApproval({ expiresAt: '2026-12-03T10:00:00.000Z' }),
        humanSession,
        FIXED_NOW,
      );
      expect(exactBoundaryExpired.state).toBe('expired');
      expect(exactBoundaryExpired.canApproveInConsole).toBe(false);

      // 4. 'redacted_or_ineligible_human': human with null/missing preview OR missing reviewRef
      const redactedNull = approvalMod.evaluateApprovalEligibility(
        makeApproval({
          expiresAt: FUTURE_ISO,
          businessPreview: null,
          reviewRef: 'rev-12345',
        }),
        humanSession,
        FIXED_NOW,
      );
      expect(redactedNull.state).toBe('redacted_or_ineligible_human');
      expect(redactedNull.canApproveInConsole).toBe(false);

      const { businessPreview: _omittedPreview, ...approvalWithoutPreview } = makeApproval({
        expiresAt: FUTURE_ISO,
      });
      const redactedUndefined = approvalMod.evaluateApprovalEligibility(
        approvalWithoutPreview,
        humanSession,
        FIXED_NOW,
      );
      expect(redactedUndefined.state).toBe('redacted_or_ineligible_human');
      expect(redactedUndefined.canApproveInConsole).toBe(false);

      const missingReviewRef = approvalMod.evaluateApprovalEligibility(
        makeApproval({
          expiresAt: FUTURE_ISO,
          businessPreview: makePreview({ incomplete: false }),
          reviewRef: '   ',
        }),
        humanSession,
        FIXED_NOW,
      );
      expect(missingReviewRef.state).toBe('redacted_or_ineligible_human');
      expect(missingReviewRef.canApproveInConsole).toBe(false);

      // 5. 'service_principal_console_disabled': service principal strictly disabled in console UI
      const serviceDisabled = approvalMod.evaluateApprovalEligibility(
        makeApproval({
          expiresAt: FUTURE_ISO,
          businessPreview: null,
        }),
        serviceSession,
        FIXED_NOW,
      );
      expect(serviceDisabled.state).toBe('service_principal_console_disabled');
      expect(serviceDisabled.canApproveInConsole).toBe(false);
      expect(serviceDisabled.requiresExpansion).toBe(false);
      expect(serviceDisabled.reasonText).toContain('服务凭证');

      // Defense in depth: service principal remains disabled even if preview & reviewRef are populated
      const serviceWithPreview = approvalMod.evaluateApprovalEligibility(
        makeApproval({
          expiresAt: FUTURE_ISO,
          businessPreview: makePreview({ incomplete: false }),
          reviewRef: 'rev-12345',
        }),
        serviceSession,
        FIXED_NOW,
      );
      expect(serviceWithPreview.state).toBe('service_principal_console_disabled');
      expect(serviceWithPreview.canApproveInConsole).toBe(false);

      // Expiry precedence: expired approval reports 'expired' even for service principal
      const expiredService = approvalMod.evaluateApprovalEligibility(
        makeApproval({ expiresAt: PAST_ISO, businessPreview: null }),
        serviceSession,
        FIXED_NOW,
      );
      expect(expiredService.state).toBe('expired');
      expect(expiredService.canApproveInConsole).toBe(false);
    });

    it('invalidates buildApprovalReviewKey whenever reviewRef, paramsHash, or expiresAt mutates', () => {
      const base = makeApproval({
        approvalId: 'apr-001',
        reviewRef: 'rev-v1',
        paramsHash: '1'.repeat(64),
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      const baseKey = approvalMod.buildApprovalReviewKey(base);

      // Mutating reviewRef changes key immediately
      const mutatedReviewRef = approvalMod.buildApprovalReviewKey({
        ...base,
        reviewRef: 'rev-v2',
      });
      expect(mutatedReviewRef).not.toBe(baseKey);

      // Mutating expiresAt changes key immediately
      const mutatedExpiry = approvalMod.buildApprovalReviewKey({
        ...base,
        expiresAt: '2099-01-02T00:00:00.000Z',
      });
      expect(mutatedExpiry).not.toBe(baseKey);

      // When reviewRef is absent, paramsHash drives the key and mutating paramsHash changes it
      const { reviewRef: _noRef, ...withoutReviewRef } = base;
      const hashKey1 = approvalMod.buildApprovalReviewKey(withoutReviewRef);
      const hashKey2 = approvalMod.buildApprovalReviewKey({
        ...withoutReviewRef,
        paramsHash: '2'.repeat(64),
      });
      expect(hashKey1).not.toBe(baseKey);
      expect(hashKey2).not.toBe(hashKey1);
    });
  });

  // ── 4. Component SSR Markup Verification ───────────────────────────────────
  describe('4. Design System & Composite Component SSR Markup Verification', () => {
    it('renders Button, Badge, StatusIndicator, and Progress with accurate accessibility & indeterminate markup', () => {
      const buttonHtml = renderHtml(
        componentsMod.Button,
        { variant: 'primary', size: 'md', loading: true },
        '提交审批',
      );
      expect(buttonHtml).toContain('ds-btn ds-btn--primary ds-btn--md ds-btn--loading');
      expect(buttonHtml).toContain('aria-busy="true"');
      expect(buttonHtml).toContain('disabled=""');
      expect(buttonHtml).toContain('ds-spinner');
      expect(buttonHtml).toContain('提交审批');

      const badgeHtml = renderHtml(
        componentsMod.Badge,
        { tone: 'warning', size: 'sm', dot: true },
        '等待审批',
      );
      expect(badgeHtml).toContain('ds-badge ds-badge--warning ds-badge--sm');
      expect(badgeHtml).toContain('ds-badge-dot');
      expect(badgeHtml).toContain('等待审批');

      const statusHtml = renderHtml(componentsMod.StatusIndicator, {
        label: '正在执行',
        tone: 'primary',
        pulse: true,
        subtitle: '步骤 2/4',
      });
      expect(statusHtml).toContain('ds-status ds-status--primary');
      expect(statusHtml).toContain('ds-status-dot--pulse');
      expect(statusHtml).toContain('正在执行');
      expect(statusHtml).toContain('步骤 2/4');

      // Progress: determinate
      const detProgressHtml = renderHtml(componentsMod.Progress, {
        value: 75,
        label: '步骤进度',
        detail: '3/4 步已完成',
        tone: 'success',
      });
      expect(detProgressHtml).toContain('role="progressbar"');
      expect(detProgressHtml).toContain('aria-valuenow="75"');
      expect(detProgressHtml).toContain('75%');
      expect(detProgressHtml).toContain('width:75%');

      // Progress: indeterminate (value={null}) MUST omit '%' and aria-valuenow
      const indetProgressHtml = renderHtml(componentsMod.Progress, {
        value: null,
        label: '同步进度',
        detail: '正在准备执行计划',
      });
      expect(indetProgressHtml).toContain('role="progressbar"');
      expect(indetProgressHtml).toContain('ds-progress-fill--indeterminate');
      expect(indetProgressHtml).toContain('aria-valuetext="正在准备执行计划"');
      expect(indetProgressHtml).not.toContain('%');
      expect(indetProgressHtml).not.toContain('aria-valuenow');
      expect(indetProgressHtml).not.toContain('ds-progress-percent');
    });

    it('renders Tabs, DataTable, EmptyState, and ErrorState with proper ARIA semantics', () => {
      const tabsHtml = renderHtml(componentsMod.Tabs, {
        ariaLabel: '审批分类',
        activeId: 'verifications',
        onChange: () => undefined,
        items: [
          { id: 'actions', label: '操作审批', count: 2, badgeTone: 'warning' },
          { id: 'verifications', label: '成果验收', count: 1, badgeTone: 'info' },
          { id: 'clarifications', label: '待我回答', disabled: true },
        ],
      });
      expect(tabsHtml).toContain('role="tablist"');
      expect(tabsHtml).toContain('aria-label="审批分类"');
      expect(tabsHtml).toContain('role="tab"');
      expect(tabsHtml).toContain('aria-selected="true"');
      expect(tabsHtml).toContain('aria-selected="false"');
      expect(tabsHtml).toContain('tabindex="0"');
      expect(tabsHtml).toContain('tabindex="-1"');
      expect(tabsHtml).toContain('成果验收');

      interface SampleRow {
        readonly id: string;
        readonly name: string;
        readonly cost: string;
      }
      const tableHtml = renderHtml(componentsMod.DataTable, {
        columns: [
          { key: 'name', header: '模型名称', render: (row: SampleRow) => row.name },
          { key: 'cost', header: '费用', align: 'right', render: (row: SampleRow) => row.cost },
        ],
        rows: [{ id: 'm1', name: 'gpt-5', cost: '$1.20' }],
        rowKey: (row: SampleRow) => row.id,
      });
      expect(tableHtml).toContain('ds-table-scroll');
      expect(tableHtml).toContain('scope="col"');
      expect(tableHtml).toContain('模型名称');
      expect(tableHtml).toContain('gpt-5');
      expect(tableHtml).toContain('$1.20');

      const emptyTableHtml = renderHtml(componentsMod.DataTable, {
        columns: [{ key: 'name', header: '名称', render: (row: SampleRow) => row.name }],
        rows: [],
        rowKey: (row: SampleRow) => row.id,
        emptyText: '当前筛选条件下无记录',
      });
      expect(emptyTableHtml).toContain('ds-table-empty');
      expect(emptyTableHtml).toContain('当前筛选条件下无记录');

      const emptyHtml = renderHtml(componentsMod.EmptyState, {
        title: '暂无待办任务',
        description: '可以在工作台直接向 AI 团队下达新目标。',
        action: React.createElement(componentsMod.Button, { variant: 'primary' }, '创建任务'),
      });
      expect(emptyHtml).toContain('ds-empty-title');
      expect(emptyHtml).toContain('暂无待办任务');
      expect(emptyHtml).toContain('可以在工作台直接向 AI 团队下达新目标。');
      expect(emptyHtml).toContain('创建任务');

      const errorHtml = renderHtml(componentsMod.ErrorState, {
        title: '数据同步失败',
        message: '服务器暂时不可用，请稍后重试。',
        detail: 'HTTP 503',
        onRetry: () => undefined,
        onDismiss: () => undefined,
      });
      expect(errorHtml).toContain('role="alert"');
      expect(errorHtml).toContain('数据同步失败');
      expect(errorHtml).toContain('HTTP 503');
      expect(errorHtml).toContain('重试');
      expect(errorHtml).toContain('关闭错误提示');
    });

    it('renders TaskCard with sanitized blocker, real progress, and single concise alert chip', () => {
      const taskWithSteps = makeTask({
        status: 'ACTIVE',
        blockedReason: 'FENCING_EPOCH_STALE: worker lease expired',
        steps: [
          makeStep({ stepId: 's1', status: 'SUCCEEDED', inActivePlan: true }),
          makeStep({ stepId: 's2', status: 'RUNNING', inActivePlan: true }),
        ],
      });
      const cardHtml = renderHtml(componentsMod.TaskCard, {
        task: taskWithSteps,
        approvals: [makeApproval({ taskId: taskWithSteps.taskId })],
        assigneeLabel: '研究专员',
        deliverableSummary: '竞品定价表 v1',
        onOpenDetail: () => undefined,
        onOpenConversation: () => undefined,
      });
      expect(cardHtml).toContain('季度市场竞品分析报告');
      expect(cardHtml).toContain('等待审批');
      expect(cardHtml).toContain('1 项待审批');
      expect(cardHtml).toContain('50%');
      expect(cardHtml).toContain('1/2 步已完成');
      expect(cardHtml).toContain('研究专员');
      expect(cardHtml).toContain('进入对话');
      expect(cardHtml).toContain('查看详情');
      // Raw backend error must be redacted
      expect(cardHtml).not.toContain('FENCING_EPOCH_STALE');
      expect(cardHtml).toContain('连接超时已安全中断');

      // Task with 0 active steps omits progress bar completely
      const zeroStepCardHtml = renderHtml(componentsMod.TaskCard, {
        task: makeTask({ steps: [] }),
        onOpenDetail: () => undefined,
      });
      expect(zeroStepCardHtml).not.toContain('ds-task-card-progress');
      expect(zeroStepCardHtml).not.toContain('role="progressbar"');
    });

    it('renders ApprovalCard with disabled Approve button on incomplete, service, and unexpanded reviewable cases', () => {
      const humanSession = makeSession({ kind: 'human' });
      const serviceSession = makeSession({ kind: 'service', principalId: 'service:worker' });

      // 1. Incomplete approval -> Approve button strictly disabled + alert banner + missing terms
      const incompleteHtml = renderHtml(componentsMod.ApprovalCard, {
        approval: makeApproval({
          businessPreview: makePreview({
            incomplete: true,
            missingTerms: ['收款账号', '交易金额'],
          }),
        }),
        session: humanSession,
        onApprove: () => undefined,
      });
      expect(incompleteHtml).toContain('关键条款缺失');
      expect(incompleteHtml).toContain('role="alert"');
      expect(incompleteHtml).toContain('收款账号');
      const incompleteApproveAttrs = findButtonOpenTagByLabel(incompleteHtml, '确认批准执行');
      expect(incompleteApproveAttrs).not.toBeNull();
      expect(incompleteApproveAttrs).toMatch(/\bdisabled(?:=""|(?=\s|$))/);

      // 2. Service principal -> Approve button strictly disabled + service warning banner
      const serviceHtml = renderHtml(componentsMod.ApprovalCard, {
        approval: makeApproval({ businessPreview: null }),
        session: serviceSession,
        onApprove: () => undefined,
      });
      expect(serviceHtml).toContain('role="alert"');
      expect(serviceHtml).toContain('服务凭证');
      const serviceApproveAttrs = findButtonOpenTagByLabel(serviceHtml, '确认批准执行');
      expect(serviceApproveAttrs).not.toBeNull();
      expect(serviceApproveAttrs).toMatch(/\bdisabled(?:=""|(?=\s|$))/);

      // 3. Expired approval -> hides expand button, Approve button strictly disabled
      const expiredHtml = renderHtml(componentsMod.ApprovalCard, {
        approval: makeApproval({ expiresAt: '2020-01-01T00:00:00.000Z' }),
        session: humanSession,
        onApprove: () => undefined,
      });
      expect(expiredHtml).toContain('已过期');
      expect(expiredHtml).not.toContain('展开核对完整业务条款');
      const expiredApproveAttrs = findButtonOpenTagByLabel(expiredHtml, '确认批准执行');
      expect(expiredApproveAttrs).not.toBeNull();
      expect(expiredApproveAttrs).toMatch(/\bdisabled(?:=""|(?=\s|$))/);

      // 4. Reviewable human approval -> starts collapsed, Approve button disabled until expanded
      const reviewableHtml = renderHtml(componentsMod.ApprovalCard, {
        approval: makeApproval(),
        session: humanSession,
        onApprove: () => undefined,
      });
      expect(reviewableHtml).toContain('展开核对完整业务条款');
      expect(reviewableHtml).toContain('请先展开核对完整业务条款后再批准执行');
      const reviewableApproveAttrs = findButtonOpenTagByLabel(reviewableHtml, '确认批准执行');
      expect(reviewableApproveAttrs).not.toBeNull();
      expect(reviewableApproveAttrs).toMatch(/\bdisabled(?:=""|(?=\s|$))/);
    });

    it('renders DeliverableCard omitting Download button when canDownload is false', () => {
      const noDownloadHtml = renderHtml(componentsMod.DeliverableCard, {
        id: 'deliv-1',
        title: 'Q4 营收复盘报告.md',
        taskTitle: '季度复盘',
        taskId: 'task-100',
        stepTitle: '撰写终稿',
        kind: 'markdown',
        verdict: 'APPROVED',
        canDownload: false,
        onPreview: () => undefined,
        onDownload: () => undefined,
        onOpenTask: () => undefined,
      });
      expect(noDownloadHtml).toContain('Q4 营收复盘报告.md');
      expect(noDownloadHtml).toContain('已通过验收');
      expect(noDownloadHtml).toContain('预览成果');
      expect(noDownloadHtml).toContain('查看任务');
      expect(noDownloadHtml).not.toContain('>下载<');

      const downloadableHtml = renderHtml(componentsMod.DeliverableCard, {
        id: 'deliv-2',
        title: 'Q4 营收明细.csv',
        taskTitle: '季度复盘',
        taskId: 'task-100',
        stepTitle: '导出明细',
        kind: 'table',
        verdict: 'PENDING_REVIEW',
        canDownload: true,
        onPreview: () => undefined,
        onDownload: () => undefined,
        onOpenTask: () => undefined,
      });
      expect(downloadableHtml).toContain('待验收');
      expect(downloadableHtml).toContain('>下载<');
    });

    it('renders FilePreview refusing untrusted external media URLs and permitting authenticated /api/media/ streams', () => {
      // Untrusted external HTTPS URL MUST NOT render <img>
      const untrustedExternalHtml = renderHtml(componentsMod.FilePreview, {
        kind: 'image',
        title: '恶意外部图片.png',
        mediaUrl: 'https://evil.example/x.png',
      });
      expect(untrustedExternalHtml).not.toContain('<img');
      expect(untrustedExternalHtml).not.toContain('https://evil.example/x.png');
      expect(untrustedExternalHtml).toContain('role="status"');
      expect(untrustedExternalHtml).toContain('未经认证的外部图片地址');

      // Protocol-relative and data: URLs MUST ALSO NOT render <img>
      const dataUriHtml = renderHtml(componentsMod.FilePreview, {
        kind: 'image',
        title: '内联数据图.png',
        mediaUrl: 'data:image/png;base64,iVBORw0KGgo=',
      });
      expect(dataUriHtml).not.toContain('<img');

      const protocolRelativeHtml = renderHtml(componentsMod.FilePreview, {
        kind: 'image',
        title: '协议相对图.png',
        mediaUrl: '//evil.example/x.png',
      });
      expect(protocolRelativeHtml).not.toContain('<img');

      // Authenticated same-origin /api/media/ URL IS permitted
      const safeMediaHtml = renderHtml(componentsMod.FilePreview, {
        kind: 'image',
        title: '安全架构图.png',
        mediaUrl: '/api/media/att-99?ticket=signed-token',
      });
      expect(safeMediaHtml).toContain('<img');
      expect(safeMediaHtml).toContain('src="/api/media/att-99?ticket=signed-token"');

      // Untrusted external URLs are also blocked for video, audio, and pdf
      const untrustedVideoHtml = renderHtml(componentsMod.FilePreview, {
        kind: 'video',
        title: '外部视频.mp4',
        mediaUrl: 'https://evil.example/v.mp4',
      });
      expect(untrustedVideoHtml).not.toContain('<video');
      expect(untrustedVideoHtml).toContain('未经认证的外部视频地址');

      // Tabular CSV and diff code preview rendering
      const csvTableHtml = renderHtml(componentsMod.FilePreview, {
        kind: 'table',
        title: '预算表.csv',
        textContent: '项目,金额\n算力,120\n存储,30',
      });
      expect(csvTableHtml).toContain('ds-file-preview-table');
      expect(csvTableHtml).toContain('算力');
      expect(csvTableHtml).toContain('120');

      const diffCodeHtml = renderHtml(componentsMod.FilePreview, {
        kind: 'code',
        title: 'patch.diff',
        language: 'diff',
        textContent: '@@ -1,2 +1,2 @@\n-oldLine\n+newLine',
      });
      expect(diffCodeHtml).toContain('ds-code-line--diff-hunk');
      expect(diffCodeHtml).toContain('ds-code-line--diff-del');
      expect(diffCodeHtml).toContain('ds-code-line--diff-add');
    });

    it('renders Timeline and MarkdownView (external image as clickable link, never <img>, plus code-block copy button)', () => {
      const emptyTimelineHtml = renderHtml(componentsMod.Timeline, {
        stages: [],
        emptyText: '暂无执行步骤',
      });
      expect(emptyTimelineHtml).toContain('暂无执行步骤');

      const timelineHtml = renderHtml(componentsMod.Timeline, {
        stages: [
          {
            id: 'st-1',
            index: 0,
            title: '收集行业资料',
            statusLabel: '已完成',
            statusTone: 'success',
            assigneeName: '研究专员',
            assigneeRole: 'Market Analyst',
            summary: '已完成 12 份公开年报整理',
          },
          {
            id: 'st-2',
            index: 1,
            title: '核对预算参数',
            statusLabel: '存在卡点',
            statusTone: 'danger',
            active: true,
            blockedReason: '缺少财务负责人补充确认',
            defaultExpanded: true,
            expandableContent: React.createElement('p', null, '详细卡点上下文'),
          },
        ],
      });
      expect(timelineHtml).toContain('<ol class="ds-timeline"');
      expect(timelineHtml).toContain('收集行业资料');
      expect(timelineHtml).toContain('核对预算参数');
      expect(timelineHtml).toContain('role="alert"');
      expect(timelineHtml).toContain('缺少财务负责人补充确认');
      expect(timelineHtml).toContain('aria-expanded="true"');
      expect(timelineHtml).toContain('详细卡点上下文');

      // MarkdownView: external image -> clickable <a> link, NEVER <img>; fenced code block -> copy button
      const mdHtml = renderHtml(markdownMod.MarkdownView, {
        content: [
          '# 交付摘要',
          '',
          '参考截图：![架构图](https://example.com/a.png)',
          '',
          '危险链接：![xss](javascript:alert(1)) 与 [坏链](javascript:void(0))',
          '',
          '```ts',
          'export const answer = 42;',
          '```',
        ].join('\n'),
      });
      expect(mdHtml).toContain('<h1 class="md-h1">交付摘要</h1>');
      expect(mdHtml).not.toContain('<img');
      expect(mdHtml).toContain('href="https://example.com/a.png"');
      expect(mdHtml).toContain('target="_blank"');
      expect(mdHtml).toContain('rel="noopener noreferrer"');
      expect(mdHtml).toContain('[图片链接] 架构图');
      expect(mdHtml).not.toContain('href="javascript:');
      expect(mdHtml).toContain('md-code-copy-btn');
      expect(mdHtml).toContain('aria-label="复制代码"');
      expect(mdHtml).toContain('>复制</button>');
      expect(mdHtml).toContain('export const answer = 42;');
    });

    it('parses MCP credential resupply inputs safely and renders reconnect credential triggers in CapabilitiesTab', () => {
      // Blank input -> undefined record
      expect(capabilitiesTabMod.parseCredentialKeyValueInput('   \n  ', 'HTTP Headers')).toEqual({
        ok: true,
        record: undefined,
      });

      // KEY=VALUE lines (preserving '=' inside token values)
      expect(
        capabilitiesTabMod.parseCredentialKeyValueInput(
          'Authorization=Bearer tok==\nX-API-Key=secret-123',
          'HTTP Headers',
        ),
      ).toEqual({
        ok: true,
        record: {
          Authorization: 'Bearer tok==',
          'X-API-Key': 'secret-123',
        },
      });

      // JSON object input
      expect(
        capabilitiesTabMod.parseCredentialKeyValueInput(
          '{"API_TOKEN":"abc","REGION":"cn"}',
          'Stdio Env',
        ),
      ).toEqual({
        ok: true,
        record: {
          API_TOKEN: 'abc',
          REGION: 'cn',
        },
      });

      // Rejects missing '=', empty JSON object, non-string JSON values, and prototype keys without echoing secret
      const missingEq = capabilitiesTabMod.parseCredentialKeyValueInput(
        'raw_secret_without_equals',
        'Stdio Env',
      );
      expect(missingEq.ok).toBe(false);
      if (!missingEq.ok) {
        expect(missingEq.message).not.toContain('raw_secret_without_equals');
      }
      expect(capabilitiesTabMod.parseCredentialKeyValueInput('{}', 'HTTP Headers').ok).toBe(false);
      expect(capabilitiesTabMod.parseCredentialKeyValueInput('{"K":123}', 'HTTP Headers').ok).toBe(
        false,
      );
      expect(
        capabilitiesTabMod.parseCredentialKeyValueInput('__proto__=pollute', 'Stdio Env').ok,
      ).toBe(false);

      // SSR markup preserves one-click reconnect AND exposes credential resupply triggers
      const capHtml = renderHtml(capabilitiesTabMod.CapabilitiesTab, {
        capabilities: [],
        mcpServers: [
          {
            serverId: 'secret_crm',
            displayName: 'Secret CRM',
            transport: 'http',
            preset: null,
            status: 'disconnected',
            url: 'https://crm.example.com/mcp',
            toolCount: 0,
            tools: [],
            lastError: null,
            connectedAtIso: null,
          },
        ],
        browserProfilesBaseDir: '/tmp/profiles',
        busyAction: false,
        onValidationError: () => undefined,
        onPublishCapability: async () => true,
        onQuarantineCapability: async () => true,
        onConnectMcpServer: async () => null,
        onReconnectMcpServer: async () => null,
        onDisconnectMcpServer: async () => true,
        onOpenBrowserLogin: async () => null,
      });
      expect(capHtml).toContain('重新连接');
      expect(capHtml).toContain('带凭证重连');
      expect(capHtml).toContain('按 Server ID 恢复连接（凭证重连）');

      // A2:F-008: JSON string array preserves exact empty-string positional stdio arguments
      const jsonArgs = capabilitiesTabMod.parseStdioReconnectArgsInput('["--prefix", "", "--mode", "strict"]');
      expect(jsonArgs).toEqual({ ok: true, args: ['--prefix', '', '--mode', 'strict'] });
      expect(capabilitiesTabMod.parseStdioReconnectArgsInput('[]').ok).toBe(false);
      expect(capabilitiesTabMod.parseStdioReconnectArgsInput('[123]').ok).toBe(false);
      expect(capabilitiesTabMod.parseStdioReconnectArgsInput('--flag value')).toEqual({
        ok: true,
        args: ['--flag', 'value'],
      });
    });

    it('redacts wrapped runtime error strings in TaskContextRail SSR and renders MaturityContinuityTab cleanly', () => {
      const task = makeTask({
        taskId: 'task-rail-1',
        status: 'BLOCKED',
        blockedReason: '步骤执行出错（EXECUTION_FAILED）：TypeError: model boom at stack.ts:10',
        steps: [
          makeStep({
            stepId: 'step-rail-1',
            status: 'BLOCKED',
            blockedReason: '步骤执行前置检查失败（NO_FEASIBLE_PROFILE）：tier T3 missing',
          }),
        ],
      });
      const railHtml = renderHtml(taskContextRailMod.TaskContextRail, {
        session: makeSession(),
        guardState: 'active',
        isGuardActive: true,
        guardBlockedReason: null,
        activeTaskId: 'task-rail-1',
        activeTask: task,
        activeDeliverables: {
          audience: 'user',
          taskId: 'task-rail-1',
          title: task.title,
          goal: task.goal,
          acceptanceCriteria: [],
          status: 'BLOCKED',
          version: 1,
          businessStatus: '存在卡点',
          waitingReason: null,
          canCompleteTask: false,
          hasFailedSteps: true,
          blockedReason:
            '步骤执行出错（EXECUTION_FAILED）：TypeError: Cannot read properties of null',
          steps: [
            {
              stepId: 'step-rail-1',
              title: '分析数据',
              status: 'BLOCKED',
              businessStatus: '存在卡点',
              reviewStatus: 'NONE',
              resultId: null,
              canRetry: false,
              retriesExhausted: false,
              summary: null,
              deliverableText: null,
              deliverableTruncated: false,
              deliverableUnavailableReason: null,
              submittedAtIso: null,
              blockedNextAction:
                '步骤执行前置检查失败（NO_FEASIBLE_PROFILE）：No model profile satisfies tier T3',
            },
          ],
        },
        loadingActiveDeliverables: false,
        activeDeliverablesError: null,
        activeTaskApprovals: [],
        allPendingApprovals: [],
        tasks: [task],
        activeTaskNotice: null,
        activeCancelReceipt: null,
        readyUploadCount: 0,
        verifyingStepId: null,
        taskActionBusyId: null,
        approvingId: null,
        approvalFeedback: null,
        reviewNotesByStepId: {},
        clarificationDraftById: {},
        clarificationAttachReadyById: {},
        answeringClarificationId: null,
        clarificationErrorById: {},
        onRefreshTaskContext: () => undefined,
        onOpenTaskDetail: () => undefined,
        onOpenApprovalsPage: () => undefined,
        onOpenTasksPage: () => undefined,
        onSelectTaskThread: () => undefined,
        onPauseOrResumeTask: () => undefined,
        onCancelTask: () => undefined,
        onTransitionTask: () => undefined,
        onApproveAction: () => undefined,
        onSetReviewNote: () => undefined,
        onStartReviewDiscussion: () => undefined,
        onVerifyStep: () => undefined,
        onSetClarificationDraft: () => undefined,
        onSetClarificationAttachReady: () => undefined,
        onAnswerClarification: () => undefined,
      });
      expect(railHtml).not.toContain('EXECUTION_FAILED');
      expect(railHtml).not.toContain('NO_FEASIBLE_PROFILE');
      expect(railHtml).not.toContain('TypeError');
      expect(railHtml).not.toContain('Cannot read properties');
      expect(railHtml).not.toContain('satisfies tier T3');
      expect(railHtml).toContain('步骤执行过程中遇到内部或外部工具异常');
      expect(railHtml).toContain('当前没有可用的 AI 模型满足本步骤要求');

      const maturityHtml = renderHtml(maturityTabMod.MaturityContinuityTab, {
        windows: [],
        snapshots: [],
        retrospectives: [],
        techDebtItems: [],
        assetInventory: null,
        retirementEvaluation: null,
        assetRetirements: [],
        continuityPlans: [
          {
            planId: 'plan-1',
            companyId: 'company-1',
            providerKey: 'openai',
            primaryAccountId: 'acct-1',
            degradationTier: 'FULL',
            max429BackoffMs: 15000,
            emergencyReserveSlots: 2,
            agingThresholdSeconds: 45,
            version: 1,
            createdAtIso: '2026-12-01T00:00:00.000Z',
            updatedAtIso: '2026-12-01T00:00:00.000Z',
          },
        ],
        continuityDrills: [],
        degradationState: null,
        busyAction: false,
        onValidationError: () => undefined,
        onRegisterWindow: async () => true,
        onTransitionWindow: async () => true,
        onCaptureSnapshot: async () => true,
        onRecordRetrospective: async () => true,
        onRegisterTechDebt: async () => true,
        onTransitionTechDebt: async () => true,
        onEvaluateRetirement: async () => true,
        onExecuteRetirement: async () => true,
        onRegisterContinuityPlan: async () => true,
        onTransitionDegradation: async () => true,
        onExecuteContinuityDrill: async () => true,
      });
      expect(maturityHtml).toContain('Transition Degradation Tier');
      expect(maturityHtml).toContain('Execute Continuity Drill');
      expect(maturityHtml).toContain('LEDGER_OR_AUTHZ_FAILURE');
    });
  });

  // ── 5. M1–M7 Built Bundle Contract Verification ────────────────────────────
  describe('5. M1-M7 Built Bundle Contract Verification', () => {
    const indexHtmlPath = resolve(CONSOLE_DIST_DIR, 'index.html');
    const hasBuiltBundle = existsSync(indexHtmlPath);
    const requireBuiltBundle = process.env['OPC_REQUIRE_CONSOLE_BUNDLE'] === '1';

    it.skipIf(!hasBuiltBundle && !requireBuiltBundle)(
      'verifies built Founder Console v1.3 bundle preserves all 13 M1-M7 modules and route contracts',
      async () => {
        expect(
          hasBuiltBundle,
          'Expected apps/console/dist/index.html to exist — run `pnpm verify:console` or `pnpm build:console`.',
        ).toBe(true);
        const indexHtml = await readFile(indexHtmlPath, 'utf8');
        expect(indexHtml).toContain('<title>OPC OS — Founder Console v1.3</title>');
        expect(indexHtml).toContain('<div id="root"></div>');

        const assetsDir = resolve(CONSOLE_DIST_DIR, 'assets');
        const assetFiles = await readdir(assetsDir);
        const jsAssets = assetFiles.filter((file) => file.endsWith('.js'));
        expect(jsAssets).toHaveLength(1);

        const primaryJs = jsAssets[0]!;
        expect(indexHtml).toContain(`/assets/${primaryJs}`);

        const jsText = await readFile(resolve(assetsDir, primaryJs), 'utf8');
        expect(jsText).toContain('Founder Console v1.3');
        expect(jsText).not.toContain('Founder Console v1.2');

        // All 13 preserved M1-M7 module labels
        const preservedModuleLabels = [
          'Control Overview',
          'Organization & Services',
          'Routes & Handoffs',
          'HR & Lifecycle',
          'Memory & RAG',
          'Capabilities & Skills',
          'Evolution & A/B/C Lab',
          'Business & Revenue',
          'Proactive & Attention',
          'Replay & DR Reliability',
          'Maturity & Continuity',
          'Resource Optimization',
          'Self-R&D & Canary',
        ] as const;
        for (const label of preservedModuleLabels) {
          expect(jsText, `Expected built bundle to contain module label "${label}"`).toContain(
            label,
          );
        }

        // All M6 & M7 API route contracts
        const requiredApiRoutes = [
          '/api/optimize/weight-policies',
          '/api/compute/pools',
          '/api/distill/datasets',
          '/api/self-rd/diagnose',
          '/api/self-rd/rollouts',
          '/api/self-rd/rollbacks',
        ] as const;
        for (const route of requiredApiRoutes) {
          expect(jsText, `Expected built bundle to contain API route "${route}"`).toContain(route);
        }
      },
    );
  });
});
