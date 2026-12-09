import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { QaMcpIsolationPolicy } from '../apps/server/src/app.js';
import { OpcError, type StepId, type TaskId } from '../packages/shared/src/index.js';
import type {
  ExternalMcpFetchFn,
  IsolatedOpcBrowserApp,
} from '../tests/browser/fixtures/opc-test-app.js';
import {
  computeNormalizedMainContentHash,
  extractDialogSnapshotLines,
  extractMainViewSnapshotLines,
  type RecordedMcpCallEntry,
} from '../tests/browser/fixtures/playwright-mcp-launch.js';

export {
  computeNormalizedMainContentHash,
  extractDialogSnapshotLines,
  extractMainViewSnapshotLines,
};

export type ObservedQaRouteId =
  | 'home'
  | 'conversations'
  | 'conversation-thread'
  | 'tasks'
  | 'task-detail'
  | 'approvals'
  | 'deliverables'
  | 'settings'
  | 'ops-agents'
  | 'ops-capabilities'
  | 'ops-models'
  | 'ops-memory'
  | 'ops-execution'
  | 'ops-governance'
  | 'ops-evolution'
  | 'ops-system';

export interface ParsedAriaNodeLine {
  readonly role: string;
  readonly name: string;
}

export interface QaNamedRouteDescriptor {
  readonly routeId: ObservedQaRouteId;
  readonly space: 'workspace' | 'ops';
  readonly canonicalRoute: string;
  readonly displayName: string;
  readonly purposeHint: string;
  readonly landmarkMatchers: readonly ((node: ParsedAriaNodeLine) => boolean)[];
}

export interface ParsedRouterPageIdentity {
  readonly url: string;
  readonly hashRoute: string;
  readonly pageKey: string;
  readonly routeId: ObservedQaRouteId | null;
}

export interface ObservedRouteMainContentVerification {
  readonly verified: boolean;
  readonly matchedLandmark: string | null;
}

const VALID_OPS_CATEGORY_TO_ROUTE_ID: ReadonlyMap<string, ObservedQaRouteId> = new Map<
  string,
  ObservedQaRouteId
>([
  ['agents', 'ops-agents'],
  ['capabilities', 'ops-capabilities'],
  ['models', 'ops-models'],
  ['memory', 'ops-memory'],
  ['execution', 'ops-execution'],
  ['governance', 'ops-governance'],
  ['evolution', 'ops-evolution'],
  ['system', 'ops-system'],
]);

const VALID_MY_TASK_FILTER_BUCKETS = new Set([
  'all',
  'running',
  'waiting_user',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
]);

const VALID_APPROVALS_TABS = new Set(['actions', 'verifications', 'clarifications', 'history']);

const VALID_OPS_SUBTABS_BY_CATEGORY: ReadonlyMap<string, ReadonlySet<string>> = new Map<
  string,
  ReadonlySet<string>
>([
  ['agents', new Set(['org', 'hr', 'routes'])],
  ['capabilities', new Set()],
  ['models', new Set(['catalog', 'routing'])],
  ['memory', new Set()],
  ['execution', new Set(['overview', 'proactive', 'compute'])],
  ['governance', new Set(['approvals', 'budgets', 'attention'])],
  ['evolution', new Set(['experiments', 'self-rd', 'distillation'])],
  ['system', new Set(['reliability', 'maturity', 'business'])],
  ['design-system', new Set()],
]);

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

/**
 * Validates that a raw submitted `#/...` hash route token conforms strictly to a supported
 * Console route shape from `apps/console/src/app/router.tsx` (preserving supported aliases
 * such as `#/`, `#/ops`, `#/approvals/<validTab>`, `#/deliverables/<taskId>`,
 * `#/conversations?threadId=<id>`, and valid Console Ops subtabs `#/ops/<category>/<validSubTab>`,
 * while rejecting unexpected trailing path segments, invalid subtabs/tabs/filters, duplicate
 * query keys, or unsupported query parameters before normalization).
 */
export function hasValidCanonicalHashRouteShape(rawHashToken: string): boolean {
  const trimmed = rawHashToken.trim();
  if (!trimmed.startsWith('#/')) {
    return false;
  }

  const withoutHash = trimmed.slice(1);
  const queryIndex = withoutHash.indexOf('?');
  const rawPath = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const rawQuery = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '';

  if (queryIndex >= 0 && rawQuery.length === 0) {
    return false;
  }

  let segments: string[];
  if (rawPath === '/') {
    segments = [];
  } else {
    const rawSegments = rawPath.slice(1).split('/');
    segments = [];
    for (const rawSeg of rawSegments) {
      if (rawSeg.length === 0) {
        return false;
      }
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawSeg);
      } catch {
        return false;
      }
      if (decoded.trim().length === 0) {
        return false;
      }
      segments.push(decoded);
    }
  }

  const queryParams = new Map<string, string>();
  if (rawQuery.length > 0) {
    const parsedParams = new URLSearchParams(rawQuery);
    for (const [key, value] of parsedParams.entries()) {
      if (key.length === 0 || value.trim().length === 0 || queryParams.has(key)) {
        return false;
      }
      queryParams.set(key, value.trim());
    }
  }

  const hasOnlyAllowedQueryKeys = (allowed: ReadonlySet<string>): boolean => {
    for (const key of queryParams.keys()) {
      if (!allowed.has(key)) {
        return false;
      }
    }
    return true;
  };

  const first = segments[0];
  if (first === undefined) {
    return queryParams.size === 0;
  }

  if (first === 'home' || first === 'settings') {
    return segments.length === 1 && queryParams.size === 0;
  }

  if (first === 'tasks') {
    if (segments.length === 1) {
      if (!hasOnlyAllowedQueryKeys(new Set(['filter']))) {
        return false;
      }
      const filter = queryParams.get('filter');
      return filter === undefined || VALID_MY_TASK_FILTER_BUCKETS.has(filter);
    }
    if (segments.length === 2) {
      return queryParams.size === 0;
    }
    return false;
  }

  if (first === 'conversations') {
    if (segments.length === 1) {
      return hasOnlyAllowedQueryKeys(new Set(['threadId', 'taskId', 'draftGoal']));
    }
    if (segments.length === 2) {
      return hasOnlyAllowedQueryKeys(new Set(['taskId', 'draftGoal']));
    }
    return false;
  }

  if (first === 'approvals') {
    if (segments.length === 1) {
      if (!hasOnlyAllowedQueryKeys(new Set(['tab']))) {
        return false;
      }
      const tab = queryParams.get('tab');
      return tab === undefined || VALID_APPROVALS_TABS.has(tab);
    }
    if (segments.length === 2) {
      return queryParams.size === 0 && VALID_APPROVALS_TABS.has(segments[1]!);
    }
    return false;
  }

  if (first === 'deliverables') {
    if (segments.length === 1) {
      return hasOnlyAllowedQueryKeys(new Set(['taskId']));
    }
    if (segments.length === 2) {
      return queryParams.size === 0;
    }
    return false;
  }

  if (first === 'ops') {
    if (segments.length === 1) {
      if (!hasOnlyAllowedQueryKeys(new Set(['subTab']))) {
        return false;
      }
      const subTab = queryParams.get('subTab');
      return (
        subTab === undefined || (VALID_OPS_SUBTABS_BY_CATEGORY.get('execution')?.has(subTab) ?? false)
      );
    }
    const category = segments[1]!;
    const validSubTabs = VALID_OPS_SUBTABS_BY_CATEGORY.get(category);
    if (validSubTabs === undefined) {
      return false;
    }
    if (segments.length === 2) {
      if (!hasOnlyAllowedQueryKeys(new Set(['subTab']))) {
        return false;
      }
      const subTab = queryParams.get('subTab');
      return subTab === undefined || validSubTabs.has(subTab);
    }
    if (segments.length === 3) {
      return queryParams.size === 0 && validSubTabs.has(segments[2]!);
    }
    return false;
  }

  return false;
}

/**
 * Pure router-faithful page identity parser mirroring `apps/console/src/app/router.tsx`.
 * Preserves concrete entity IDs (`#/tasks/<uuid-1>` vs `#/tasks/<uuid-2>`,
 * `#/conversations/<threadId>` or `#/conversations?threadId=<id>`) and active tab/filter
 * query parameters (`#/approvals?tab=history`, `#/tasks?filter=failed`, `#/ops/agents?subTab=...`)
 * inside `pageKey` while classifying into one of the 16 canonical `ObservedQaRouteId`s.
 */
export function parseRouterFaithfulPageIdentity(rawUrl: string): ParsedRouterPageIdentity {
  const trimmed = rawUrl.trim();
  let hashPart = '';
  let pathname = '/';

  if (trimmed.startsWith('#')) {
    hashPart = trimmed;
  } else {
    try {
      const parsed = new URL(trimmed);
      hashPart = parsed.hash.trim();
      pathname = parsed.pathname.length > 0 ? parsed.pathname : '/';
    } catch {
      const hashIdx = trimmed.indexOf('#');
      if (hashIdx >= 0) {
        hashPart = trimmed.slice(hashIdx);
      } else {
        pathname = trimmed.length > 0 ? trimmed : '/';
      }
    }
  }

  if (hashPart.length === 0) {
    if (pathname === '/' || pathname === '') {
      return {
        url: trimmed,
        hashRoute: '/',
        pageKey: '#/home',
        routeId: 'home',
      };
    }
    return {
      url: trimmed,
      hashRoute: pathname,
      pageKey: pathname,
      routeId: null,
    };
  }

  const withoutHash = hashPart.startsWith('#') ? hashPart.slice(1) : hashPart;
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
    return {
      url: trimmed,
      hashRoute: '#/home',
      pageKey: '#/home',
      routeId: 'home',
    };
  }

  if (first === 'conversations') {
    const threadId = normalizeNonEmpty(segments[1]) ?? normalizeNonEmpty(params.get('threadId'));
    const taskId = normalizeNonEmpty(params.get('taskId'));
    const draftGoal = normalizeNonEmpty(params.get('draftGoal'));

    const base =
      threadId !== undefined
        ? `#/conversations/${encodeURIComponent(threadId)}`
        : '#/conversations';
    const outParams = new URLSearchParams();
    if (taskId !== undefined) {
      outParams.set('taskId', taskId);
    }
    if (draftGoal !== undefined) {
      outParams.set('draftGoal', draftGoal);
    }
    const qs = outParams.toString();
    const pageKey = qs.length > 0 ? `${base}?${qs}` : base;
    const isThread = threadId !== undefined || taskId !== undefined;
    return {
      url: trimmed,
      hashRoute: base,
      pageKey,
      routeId: isThread ? 'conversation-thread' : 'conversations',
    };
  }

  if (first === 'tasks') {
    const taskId = normalizeNonEmpty(segments[1]);
    if (taskId !== undefined) {
      const encoded = `#/tasks/${encodeURIComponent(taskId)}`;
      return {
        url: trimmed,
        hashRoute: encoded,
        pageKey: encoded,
        routeId: 'task-detail',
      };
    }
    const rawFilter = normalizeNonEmpty(params.get('filter'));
    const filter =
      rawFilter !== undefined && VALID_MY_TASK_FILTER_BUCKETS.has(rawFilter) && rawFilter !== 'all'
        ? rawFilter
        : rawFilter !== undefined && rawFilter !== 'all'
          ? rawFilter
          : undefined;
    const pageKey =
      filter !== undefined ? `#/tasks?filter=${encodeURIComponent(filter)}` : '#/tasks';
    return {
      url: trimmed,
      hashRoute: '#/tasks',
      pageKey,
      routeId: 'tasks',
    };
  }

  if (first === 'approvals') {
    const tab = normalizeNonEmpty(params.get('tab')) ?? normalizeNonEmpty(segments[1]);
    const pageKey = tab !== undefined ? `#/approvals?tab=${encodeURIComponent(tab)}` : '#/approvals';
    return {
      url: trimmed,
      hashRoute: '#/approvals',
      pageKey,
      routeId: 'approvals',
    };
  }

  if (first === 'deliverables') {
    const taskId = normalizeNonEmpty(params.get('taskId')) ?? normalizeNonEmpty(segments[1]);
    const pageKey =
      taskId !== undefined ? `#/deliverables?taskId=${encodeURIComponent(taskId)}` : '#/deliverables';
    return {
      url: trimmed,
      hashRoute: '#/deliverables',
      pageKey,
      routeId: 'deliverables',
    };
  }

  if (first === 'settings') {
    return {
      url: trimmed,
      hashRoute: '#/settings',
      pageKey: '#/settings',
      routeId: 'settings',
    };
  }

  if (first === 'ops') {
    const rawCategory = normalizeNonEmpty(segments[1]);
    const effectiveCategory = rawCategory ?? 'execution';
    const mappedRouteId = VALID_OPS_CATEGORY_TO_ROUTE_ID.get(effectiveCategory) ?? null;
    const subTab = normalizeNonEmpty(params.get('subTab')) ?? normalizeNonEmpty(segments[2]);
    const base = `#/ops/${encodeURIComponent(effectiveCategory)}`;
    const pageKey =
      subTab !== undefined ? `${base}?subTab=${encodeURIComponent(subTab)}` : base;
    return {
      url: trimmed,
      hashRoute: base,
      pageKey,
      routeId: mappedRouteId,
    };
  }

  const normalizedUnknownHash = `#/${segments.map(encodeURIComponent).join('/')}`;
  const pageKey = rawQuery.length > 0 ? `${normalizedUnknownHash}?${rawQuery}` : normalizedUnknownHash;
  return {
    url: trimmed,
    hashRoute: normalizedUnknownHash,
    pageKey,
    routeId: null,
  };
}

export const ALL_NAMED_QA_ROUTES: readonly QaNamedRouteDescriptor[] = [
  // Workspace (8)
  {
    routeId: 'home',
    space: 'workspace',
    canonicalRoute: '#/home',
    displayName: '工作台首页',
    purposeHint: '自然语言发起新工作、查看进展概览与最近交付',
    landmarkMatchers: [
      (n) => n.role === 'form' && n.name.includes('向 AI 团队发起新工作'),
      (n) => n.role === 'region' && n.name.includes('欢迎概览'),
      (n) => n.role === 'textbox' && n.name.includes('描述你想交给 AI 团队完成的工作'),
      (n) => n.role === 'button' && n.name.includes('交给 AI 团队规划'),
      (n) => n.role === 'region' && n.name.includes('工作进展'),
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('工作进展') ||
          n.name.includes('需要 AI 团队帮你') ||
          n.name.includes('今天想推进什么') ||
          n.name.includes('你好，')),
      (n) => n.role === 'button' && n.name.includes('继续最近对话'),
    ],
  },
  {
    routeId: 'conversations',
    space: 'workspace',
    canonicalRoute: '#/conversations',
    displayName: 'AI 总台对话工作区',
    purposeHint: '与 AI 团队多轮对话规划、发起任务、查看历史会话列表',
    landmarkMatchers: [
      (n) => n.role === 'region' && n.name.includes('AI 对话工作区'),
      (n) => n.role === 'textbox' && n.name.includes('输入消息'),
      (n) => n.role === 'searchbox' && n.name.includes('搜索任务或历史对话'),
      (n) => n.role === 'complementary' && n.name.includes('会话与任务列表'),
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('AI 总台') || n.name.includes('新对话') || n.name.includes('对话协作')),
      (n) => n.role === 'button' && (n.name.includes('发送') || n.name.includes('新建对话')),
    ],
  },
  {
    routeId: 'conversation-thread',
    space: 'workspace',
    canonicalRoute: '#/conversations/:threadId',
    displayName: '任务/会话对话线程',
    purposeHint: '在具体会话或任务线程中确认启动方案、补充需求或升级任务计划',
    landmarkMatchers: [
      (n) => n.role === 'region' && n.name.includes('AI 对话工作区'),
      (n) => n.role === 'textbox' && n.name.includes('输入消息'),
      (n) => n.role === 'button' && n.name.includes('确认更新计划并继续执行'),
      (n) => n.role === 'button' && n.name.includes('确认并启动执行'),
      (n) => n.role === 'complementary' && n.name.includes('会话与任务列表'),
      (n) => n.role === 'button' && n.name.includes('发送'),
    ],
  },
  {
    routeId: 'tasks',
    space: 'workspace',
    canonicalRoute: '#/tasks',
    displayName: '我的任务列表',
    purposeHint: '按状态筛选任务（进行中/待澄清/待审批/已完成/已失败）并进入详情',
    landmarkMatchers: [
      (n) => n.role === 'heading' && n.name.includes('我的任务'),
      (n) => n.role === 'region' && n.name.includes('任务筛选与检索'),
      (n) => n.role === 'tablist' && n.name.includes('任务状态分类筛选'),
      (n) => n.role === 'button' && n.name.includes('新建 AI 工作委托'),
      (n) => n.role === 'searchbox' && n.name.includes('搜索任务'),
      (n) =>
        n.role === 'button' &&
        (n.name.includes('历史全量检索') || n.name.includes('按任务 ID 直达')),
      (n) => n.role === 'region' && n.name.includes('任务列表'),
    ],
  },
  {
    routeId: 'task-detail',
    space: 'workspace',
    canonicalRoute: '#/tasks/:id',
    displayName: '任务详情与进展时间线',
    purposeHint: '查看任务目标、实时步骤时间线、回答待澄清问题、查看成果或进入对话修改要求',
    landmarkMatchers: [
      (n) => n.role === 'region' && n.name.includes('任务概况'),
      (n) => n.role === 'region' && n.name.includes('状态说明与待补充信息'),
      (n) => n.role === 'region' && n.name.includes('动态执行时间线'),
      (n) => n.role === 'region' && n.name.includes('成果交付与后续操作'),
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('实时进展说明与协作事项') ||
          n.name.includes('执行时间线') ||
          n.name.includes('成果交付汇总')),
      (n) => n.role === 'button' && n.name.includes('进入 AI 对话协作'),
      (n) => n.role === 'button' && n.name.includes('提交回答并继续执行'),
    ],
  },
  {
    routeId: 'approvals',
    space: 'workspace',
    canonicalRoute: '#/approvals',
    displayName: '待我审批中心',
    purposeHint: '处理高风险外部动作审批（SoD）、待验收成果与待澄清问题',
    landmarkMatchers: [
      (n) => n.role === 'heading' && n.name.includes('待我审批'),
      (n) => n.role === 'tablist' && n.name.includes('待我审批队列分类'),
      (n) => n.role === 'button' && n.name.includes('刷新待办队列'),
      (n) =>
        n.role === 'tabpanel' &&
        (n.name.includes('外部动作授权') ||
          n.name.includes('待验收成果') ||
          n.name.includes('待澄清问题') ||
          n.name.includes('外部操作审批') ||
          n.name.includes('成果验收队列')),
      (n) => n.role === 'button' && n.name.includes('展开核对完整业务条款'),
    ],
  },
  {
    routeId: 'deliverables',
    space: 'workspace',
    canonicalRoute: '#/deliverables',
    displayName: '交付中心',
    purposeHint: '浏览、筛选和预览所有任务生成的交付报告与文档成果',
    landmarkMatchers: [
      (n) => n.role === 'heading' && n.name.includes('交付中心'),
      (n) => n.role === 'region' && n.name.includes('交付成果筛选'),
      (n) => n.role === 'region' && n.name.includes('交付成果列表'),
      (n) => n.role === 'region' && n.name.includes('概览范围说明与按任务 ID 跳转'),
      (n) => n.role === 'textbox' && n.name.includes('输入任务 ID 直接查看'),
    ],
  },
  {
    routeId: 'settings',
    space: 'workspace',
    canonicalRoute: '#/settings',
    displayName: '系统设置',
    purposeHint: '查看账号信息、通知偏好、预算信封与界面外观偏好',
    landmarkMatchers: [
      (n) => n.role === 'heading' && n.name.includes('系统设置'),
      (n) => n.role === 'group' && n.name.includes('界面外观主题'),
      (n) => n.role === 'group' && n.name.includes('默认登录首页'),
      (n) => n.role === 'group' && n.name.includes('默认任务执行强度'),
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('预算与配额') || n.name.includes('通知偏好') || n.name.includes('界面偏好')),
    ],
  },

  // Operations (8)
  {
    routeId: 'ops-agents',
    space: 'ops',
    canonicalRoute: '#/ops/agents',
    displayName: '运维：智能体与组织架构',
    purposeHint: '查看部门层级、AI 员工生命周期与跨部门协作路由',
    landmarkMatchers: [
      (n) => n.role === 'heading' && n.name.includes('智能体与组织架构'),
      (n) =>
        n.role === 'tablist' &&
        (n.name.includes('Agent and Organization sub-views') || n.name.includes('智能体与组织')),
      (n) => n.role === 'heading' && n.name.includes('部门与组织层级'),
      (n) => n.role === 'tab' && n.name.includes('组织架构与服务'),
      (n) =>
        n.role === 'button' &&
        (n.name.includes('一键安装 6 部门标准蓝图') ||
          n.name.includes('新建部门') ||
          n.name.includes('Create Department')),
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('HR Agent Blueprints Pipeline') ||
          n.name.includes('Compiled Manifests Pipeline') ||
          n.name.includes('Agent Retirement Readiness')),
    ],
  },
  {
    routeId: 'ops-capabilities',
    space: 'ops',
    canonicalRoute: '#/ops/capabilities',
    displayName: '运维：能力注册表与外部 MCP',
    purposeHint: '查看工具能力目录并连接/断开外部 HTTP MCP 服务器',
    landmarkMatchers: [
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('能力注册表与外部 MCP') ||
          n.name.includes('能力与 MCP') ||
          n.name.includes('Capabilities')),
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('外部 MCP') || n.name.includes('External MCP') || n.name.includes('工具目录')),
      (n) =>
        n.role === 'button' &&
        (n.name.includes('连接') || n.name.includes('刷新能力') || n.name.includes('启动托管浏览器')),
    ],
  },
  {
    routeId: 'ops-models',
    space: 'ops',
    canonicalRoute: '#/ops/models',
    displayName: '运维：模型与智能路由',
    purposeHint: '查看模型网关目录、成本定价与资源路由优化',
    landmarkMatchers: [
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('模型与智能路由') ||
          n.name.includes('模型与路由') ||
          n.name.includes('Models')),
      (n) =>
        n.role === 'tablist' &&
        (n.name.includes('Models and Routing sub-views') || n.name.includes('模型与路由')),
      (n) =>
        n.role === 'tab' &&
        (n.name.includes('Model Gateway Catalog') ||
          n.name.includes('Resource Optimization') ||
          n.name.includes('模型网关') ||
          n.name.includes('资源优化')),
    ],
  },
  {
    routeId: 'ops-memory',
    space: 'ops',
    canonicalRoute: '#/ops/memory',
    displayName: '运维：记忆与知识库',
    purposeHint: '检索与管理组织共享记忆与知识片段',
    landmarkMatchers: [
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('Memory & RAG') ||
          n.name.includes('记忆与知识') ||
          n.name.includes('知识库') ||
          n.name.includes('记忆')),
      (n) =>
        n.role === 'button' &&
        (n.name.includes('检索') || n.name.includes('Search') || n.name.includes('新增')),
    ],
  },
  {
    routeId: 'ops-execution',
    space: 'ops',
    canonicalRoute: '#/ops/execution',
    displayName: '运维：执行与运行时',
    purposeHint: '监控任务与步骤运行态、实时事件流、主动调度与算力池',
    landmarkMatchers: [
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('Execution & Runtime') ||
          n.name.includes('执行与运行时') ||
          n.name.includes('执行与运行态')),
      (n) =>
        n.role === 'tablist' &&
        (n.name.includes('Execution & Runtime') || n.name.includes('执行与运行')),
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('Tasks & Steps') || n.name.includes('任务与步骤')),
      (n) =>
        n.role === 'tab' &&
        (n.name.includes('Control Overview') ||
          n.name.includes('Proactive & Attention') ||
          n.name.includes('控制概览')),
    ],
  },
  {
    routeId: 'ops-governance',
    space: 'ops',
    canonicalRoute: '#/ops/governance',
    displayName: '运维：治理与安全控制',
    purposeHint: '检查急停开关、SoD 动作审批队列、预算账本与静默策略',
    landmarkMatchers: [
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('治理与安全控制') ||
          n.name.includes('治理与安全') ||
          n.name.includes('Governance')),
      (n) =>
        n.role === 'tablist' &&
        (n.name.includes('Governance & Security') || n.name.includes('治理与安全')),
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('Emergency Stop') ||
          n.name.includes('Pending Action Approvals') ||
          n.name.includes('Budget Ledger') ||
          n.name.includes('紧急止停') ||
          n.name.includes('预算账本')),
    ],
  },
  {
    routeId: 'ops-evolution',
    space: 'ops',
    canonicalRoute: '#/ops/evolution',
    displayName: '运维：演进实验室',
    purposeHint: '查看 A/B/C 实验、Self-R&D 灰度发布与模型蒸馏血缘',
    landmarkMatchers: [
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('Evolution Lab') ||
          n.name.includes('演进实验室') ||
          n.name.includes('进化实验室')),
      (n) =>
        n.role === 'tablist' &&
        (n.name.includes('Evolution Lab') || n.name.includes('演进实验室')),
      (n) =>
        n.role === 'tab' &&
        (n.name.includes('Evolution & A/B/C Lab') ||
          n.name.includes('Self-R&D') ||
          n.name.includes('Model Distillation') ||
          n.name.includes('实验') ||
          n.name.includes('蒸馏')),
    ],
  },
  {
    routeId: 'ops-system',
    space: 'ops',
    canonicalRoute: '#/ops/system',
    displayName: '运维：系统可靠与运营',
    purposeHint: '查看重放与容灾、连续性演练、SLO 指标与商业营收',
    landmarkMatchers: [
      (n) =>
        n.role === 'heading' &&
        (n.name.includes('System Operations') ||
          n.name.includes('系统运维') ||
          n.name.includes('系统可靠')),
      (n) =>
        n.role === 'tablist' &&
        (n.name.includes('System Operations') || n.name.includes('系统运维')),
      (n) =>
        n.role === 'tab' &&
        (n.name.includes('Replay & DR') ||
          n.name.includes('Maturity & Continuity') ||
          n.name.includes('Business & Revenue') ||
          n.name.includes('容灾') ||
          n.name.includes('连续性')),
    ],
  },
] as const;

const ROUTE_DESCRIPTOR_BY_ID: ReadonlyMap<ObservedQaRouteId, QaNamedRouteDescriptor> = new Map(
  ALL_NAMED_QA_ROUTES.map((entry) => [entry.routeId, entry]),
);

const ARIA_ROLE_NAME_LINE_REGEX = /^\s*-\s+'?([a-zA-Z0-9_-]+)\s+"((?:[^"\\]|\\.)*)"/;

function parseAriaRoleNameNodes(lines: readonly string[]): readonly ParsedAriaNodeLine[] {
  const nodes: ParsedAriaNodeLine[] = [];
  for (const line of lines) {
    if (line.includes('[aria-hidden]')) {
      continue;
    }
    const match = ARIA_ROLE_NAME_LINE_REGEX.exec(line);
    if (match === null) {
      continue;
    }
    const role = match[1]!.toLowerCase();
    const name = match[2]!.replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    if (name.length === 0) {
      continue;
    }
    nodes.push({ role, name });
  }
  return nodes;
}

/**
 * Verifies that a Playwright MCP snapshot rendered main-view-specific destination landmarks
 * for any of the 16 named routes (never satisfied by shared sidebar/topbar navigation alone
 * or an empty `- main` container).
 */
export function verifyObservedRouteMainContent(
  routeId: ObservedQaRouteId,
  snapshotText: string,
): ObservedRouteMainContentVerification {
  const mainLines = extractMainViewSnapshotLines(snapshotText);
  if (mainLines.length === 0) {
    return { verified: false, matchedLandmark: null };
  }
  const nodes = parseAriaRoleNameNodes(mainLines);
  const descriptor = ROUTE_DESCRIPTOR_BY_ID.get(routeId);
  if (descriptor === undefined) {
    return { verified: false, matchedLandmark: null };
  }
  for (const matches of descriptor.landmarkMatchers) {
    const matchedNode = nodes.find((node) => matches(node));
    if (matchedNode !== undefined) {
      return {
        verified: true,
        matchedLandmark: `${matchedNode.role} "${matchedNode.name}"`,
      };
    }
  }
  return { verified: false, matchedLandmark: null };
}

export function formatAll16RoutesMentalMapForPrompt(): string {
  return ALL_NAMED_QA_ROUTES.map(
    (r) => `- ${r.canonicalRoute} [${r.routeId}] (${r.displayName}): ${r.purposeHint}`,
  ).join('\n');
}

// ---------------------------------------------------------------------------
// Fixture-Wide MCP Isolation Policy & Scoped Fetch Guard
// ---------------------------------------------------------------------------

export function buildQaMcpIsolationPolicy(options?: {
  readonly qaServerId?: string;
  readonly allowedHttpOrigins?: readonly string[];
}): QaMcpIsolationPolicy {
  return {
    reservedServerIds: [options?.qaServerId ?? 'qa_browser'],
    denyRawStdio: true,
    denyPlaywrightPreset: true,
    allowedHttpOrigins: options?.allowedHttpOrigins ?? [],
  };
}

/**
 * Creates a fail-closed server-side `fetchFn` for `ExternalMcpManager`:
 * - When `allowedUrls === null` or empty (Goals A–E, G, H, J, K): blocks ALL outbound HTTP MCP fetches.
 * - When one or more loopback URLs are supplied (Goal F, Goal I): allows ONLY the exact
 *   ephemeral `http://127.0.0.1` `origin + pathname` entries with `redirect: 'error'`.
 */
export function createScopedExternalMcpFetchFn(
  allowedUrlOrUrls: string | readonly string[] | null,
): ExternalMcpFetchFn {
  const rawList: readonly string[] =
    allowedUrlOrUrls === null
      ? []
      : typeof allowedUrlOrUrls === 'string'
        ? [allowedUrlOrUrls]
        : allowedUrlOrUrls;

  if (rawList.length === 0) {
    return async (input) => {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      throw new OpcError(
        'FORBIDDEN',
        `Outbound external HTTP MCP fetch to "${target}" is disabled by QA isolation policy`,
      );
    };
  }

  const parsedAllowedList = rawList.map((allowedUrl) => {
    const parsedAllowed = new URL(allowedUrl);
    if (parsedAllowed.protocol !== 'http:' || parsedAllowed.hostname !== '127.0.0.1') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `QA scoped external MCP fetch allowlist must be an http://127.0.0.1 loopback URL, got "${allowedUrl}"`,
      );
    }
    return parsedAllowed;
  });
  const allowedDisplay = parsedAllowedList
    .map((u) => `${u.origin}${u.pathname}`)
    .join(', ');

  return async (input, init) => {
    const rawTarget =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(rawTarget);
    } catch {
      throw new OpcError(
        'FORBIDDEN',
        `Invalid external HTTP MCP fetch URL "${rawTarget}" rejected by QA isolation policy`,
      );
    }
    const matched = parsedAllowedList.some(
      (allowed) =>
        parsedTarget.protocol === 'http:' &&
        parsedTarget.origin === allowed.origin &&
        parsedTarget.pathname === allowed.pathname,
    );
    if (!matched) {
      throw new OpcError(
        'FORBIDDEN',
        `Blocked external HTTP MCP fetch to "${rawTarget}" (allowed: ${allowedDisplay})`,
      );
    }
    return await globalThis.fetch(input, {
      ...(init ?? {}),
      redirect: 'error',
    });
  };
}

// ---------------------------------------------------------------------------
// Goal F / Goal I Ephemeral Loopback HTTP JSON-RPC MCP Server (/mcp & /fail)
// ---------------------------------------------------------------------------

export interface EphemeralLoopbackMcpServerStats {
  readonly initializeCount: number;
  readonly toolsListCount: number;
  readonly toolsCallCount: number;
  readonly failAttemptCount: number;
  readonly firstFailAtMs: number | null;
  readonly firstHealthyInitializeAtMs: number | null;
}

export interface EphemeralLoopbackMcpServerHandle {
  readonly url: string;
  readonly failUrl: string;
  readonly origin: string;
  readonly serverId: string;
  readonly toolNames: readonly ['qa_health_ping', 'qa_list_sample_metrics'];
  getStats(): EphemeralLoopbackMcpServerStats;
  close(): Promise<void>;
}

export async function startEphemeralLoopbackMcpServer(
  serverId = 'qa_test_mcp',
): Promise<EphemeralLoopbackMcpServerHandle> {
  let initializeCount = 0;
  let toolsListCount = 0;
  let toolsCallCount = 0;
  let failAttemptCount = 0;
  let firstFailAtMs: number | null = null;
  let firstHealthyInitializeAtMs: number | null = null;

  const tools = [
    {
      name: 'qa_health_ping',
      description: 'Returns a deterministic health ping from the ephemeral QA loopback MCP server.',
      inputSchema: {
        type: 'object',
        properties: {
          note: { type: 'string', description: 'Optional ping label' },
        },
      },
    },
    {
      name: 'qa_list_sample_metrics',
      description: 'Lists sample operational metrics for QA verification.',
      inputSchema: {
        type: 'object',
        properties: {
          region: { type: 'string', description: 'Optional region filter' },
        },
      },
    },
  ] as const;

  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'POST' || (reqUrl.pathname !== '/mcp' && reqUrl.pathname !== '/fail')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (reqUrl.pathname === '/fail') {
        failAttemptCount += 1;
        if (firstFailAtMs === null) {
          firstFailAtMs = Date.now();
        }
        let reqId: unknown = null;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
            string,
            unknown
          >;
          reqId = parsed['id'] ?? null;
        } catch {
          reqId = null;
        }
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32053,
              message: 'QA simulated external MCP outage (HTTP 503 Service Unavailable)',
            },
          }),
        );
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          }),
        );
        return;
      }

      const id = body['id'];
      const method = typeof body['method'] === 'string' ? body['method'] : '';

      // JSON-RPC notifications (no id)
      if (id === undefined) {
        res.writeHead(202, { 'mcp-session-id': 'qa-mcp-session-1' });
        res.end();
        return;
      }

      if (method === 'initialize') {
        initializeCount += 1;
        if (firstHealthyInitializeAtMs === null) {
          firstHealthyInitializeAtMs = Date.now();
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'mcp-session-id': 'qa-mcp-session-1',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: serverId, version: '1.0.0' },
            },
          }),
        );
        return;
      }

      if (method === 'tools/list') {
        toolsListCount += 1;
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'mcp-session-id': 'qa-mcp-session-1',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { tools },
          }),
        );
        return;
      }

      if (method === 'tools/call') {
        toolsCallCount += 1;
        const params =
          typeof body['params'] === 'object' && body['params'] !== null
            ? (body['params'] as Record<string, unknown>)
            : {};
        const name = typeof params['name'] === 'string' ? params['name'] : 'unknown';
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'mcp-session-id': 'qa-mcp-session-1',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              isError: false,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: true,
                    tool: name,
                    serverId,
                  }),
                },
              ],
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        }),
      );
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const url = `${origin}/mcp`;
  const failUrl = `${origin}/fail`;

  return {
    url,
    failUrl,
    origin,
    serverId,
    toolNames: ['qa_health_ping', 'qa_list_sample_metrics'],
    getStats: () => ({
      initializeCount,
      toolsListCount,
      toolsCallCount,
      failAttemptCount,
      firstFailAtMs,
      firstHealthyInitializeAtMs,
    }),
    close: async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

// ---------------------------------------------------------------------------
// Fixture-Owned Post-Claim Worker Ticker
// ---------------------------------------------------------------------------

export interface PostClaimWorkerTickerHandle {
  /**
   * Invoked on the explorer's first `modelGateway.invokeStream` call (after `AgentHarness`
   * has claimed `qaStepId`). Verifies `opc.step.status = 'RUNNING'` in PG before starting
   * non-overlapping worker ticks so the ticker can NEVER steal the explorer's control step.
   */
  onFirstModelDispatch(): void;
  isStarted(): boolean;
  getTickCount(): number;
  stop(): Promise<void>;
}

export function createPostClaimWorkerTicker(
  app: IsolatedOpcBrowserApp,
  qaStepId: StepId,
  intervalMs = 500,
): PostClaimWorkerTickerHandle {
  let triggered = false;
  let started = false;
  let stopped = false;
  let inFlight = false;
  let tickCount = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let activePromise: Promise<void> | null = null;
  let startPromise: Promise<void> | null = null;

  const runTickOnce = (): void => {
    if (stopped || inFlight) {
      return;
    }
    inFlight = true;
    const p = app
      .tickWorkersOnce()
      .then(() => {
        tickCount += 1;
      })
      .catch(() => undefined)
      .finally(() => {
        inFlight = false;
        if (activePromise === p) {
          activePromise = null;
        }
      });
    activePromise = p;
  };

  const confirmAndStart = async (): Promise<void> => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (stopped) {
        return;
      }
      try {
        const res = await app.pool.query<{ readonly status: string }>(
          `SELECT status FROM opc.step WHERE company_id = $1 AND id = $2`,
          [app.companyId, qaStepId],
        );
        if (res.rows[0]?.status === 'RUNNING') {
          if (stopped) {
            return;
          }
          started = true;
          runTickOnce();
          timer = setInterval(runTickOnce, intervalMs);
          timer.unref?.();
          return;
        }
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  return {
    onFirstModelDispatch: () => {
      if (triggered || stopped) {
        return;
      }
      triggered = true;
      startPromise = confirmAndStart();
    },
    isStarted: () => started,
    getTickCount: () => tickCount,
    stop: async () => {
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (startPromise !== null) {
        await startPromise.catch(() => undefined);
      }
      if (activePromise !== null) {
        await activePromise.catch(() => undefined);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Goals A–G (Core) & H–K (Deep Business Exploration) Definitions & Verifiers
// ---------------------------------------------------------------------------

export type CoreAiQaGoalId = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G';
export type DeepAiQaGoalId = 'H' | 'I' | 'J' | 'K';
export type AiQaGoalId = CoreAiQaGoalId | DeepAiQaGoalId;

export const CORE_AI_QA_GOAL_IDS: readonly CoreAiQaGoalId[] = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
] as const;

export const DEEP_AI_QA_GOAL_IDS: readonly DeepAiQaGoalId[] = ['H', 'I', 'J', 'K'] as const;

export const ALL_AI_QA_GOAL_IDS: readonly AiQaGoalId[] = [
  ...CORE_AI_QA_GOAL_IDS,
  ...DEEP_AI_QA_GOAL_IDS,
] as const;

export const AI_QA_GOAL_IDS: readonly AiQaGoalId[] = ALL_AI_QA_GOAL_IDS;

export type AiQaGoalAuthRole = 'founder' | 'approver';

export interface BoundPageObservationForGoalVerifier {
  readonly routeId?: ObservedQaRouteId;
  readonly pageKey?: string;
  readonly hashRoute: string;
  readonly viewport?: string;
  readonly snapshotCallId: string;
  readonly screenshotCallId: string | null;
  readonly bindingConfidence?: 'bracketed' | 'single_sided' | 'unbound';
  readonly contentVerified: boolean;
  readonly matchedLandmark: string | null;
  readonly snapshotText?: string;
}

export interface AiQaGoalVerificationResult {
  readonly passed: boolean;
  readonly checks: readonly {
    readonly name: string;
    readonly passed: boolean;
    readonly detail: string;
  }[];
  readonly failureReasons: readonly string[];
}

export interface AiQaGoalSetupResult {
  readonly state: Readonly<Record<string, unknown>>;
  readonly promptAddendum?: string;
  readonly allowedHttpOrigins?: readonly string[];
  readonly allowedExternalMcpUrl?: string | null;
  readonly allowedExternalMcpUrls?: readonly string[];
  readonly cleanup?: () => Promise<void>;
}

export interface AiQaGoalVerificationContext {
  readonly app: IsolatedOpcBrowserApp;
  readonly qaTaskId: TaskId;
  readonly qaStepId: StepId;
  readonly setupState: Readonly<Record<string, unknown>>;
  readonly observedPages: readonly BoundPageObservationForGoalVerifier[];
  readonly recordedCalls: readonly RecordedMcpCallEntry[];
}

export interface AiQaGoalDefinition {
  readonly id: AiQaGoalId;
  readonly title: string;
  readonly authRole: AiQaGoalAuthRole;
  readonly needsPostClaimWorkerTicker: boolean;
  readonly targetRoutes: readonly ObservedQaRouteId[];
  readonly defaultMaxIterations?: number;
  readonly userGoalPrompt: string;
  prepareBeforeApp?: () => Promise<{
    readonly allowedHttpOrigins?: readonly string[];
    readonly allowedExternalMcpUrl?: string | null;
    readonly allowedExternalMcpUrls?: readonly string[];
    readonly preState?: Readonly<Record<string, unknown>>;
    readonly cleanup?: () => Promise<void>;
  }>;
  setup(
    app: IsolatedOpcBrowserApp,
    preState?: Readonly<Record<string, unknown>>,
  ): Promise<AiQaGoalSetupResult>;
  verify(ctx: AiQaGoalVerificationContext): Promise<AiQaGoalVerificationResult>;
}

export interface BoundPageWithText {
  readonly page: BoundPageObservationForGoalVerifier;
  readonly text: string;
  readonly callIndex?: number;
}

function isBoundPage(page: BoundPageObservationForGoalVerifier): boolean {
  return (
    page.screenshotCallId !== null &&
    page.screenshotCallId.trim().length > 0 &&
    page.bindingConfidence !== 'unbound'
  );
}

function resolveObservedRouteId(
  page: BoundPageObservationForGoalVerifier,
): ObservedQaRouteId | null {
  if (page.routeId !== undefined) {
    return page.routeId;
  }
  return parseRouterFaithfulPageIdentity(page.pageKey ?? page.hashRoute).routeId;
}

function matchesConcreteTaskDetailPage(
  page: BoundPageObservationForGoalVerifier,
  targetTaskId: string,
): boolean {
  const trimmedId = targetTaskId.trim();
  if (trimmedId.length === 0) {
    return false;
  }
  const rawRoute = `#/tasks/${trimmedId}`;
  const encodedRoute = `#/tasks/${encodeURIComponent(trimmedId)}`;
  if (
    page.pageKey === rawRoute ||
    page.hashRoute === rawRoute ||
    page.pageKey === encodedRoute ||
    page.hashRoute === encodedRoute
  ) {
    return true;
  }
  const parsed = parseRouterFaithfulPageIdentity(page.pageKey ?? page.hashRoute);
  return parsed.routeId === 'task-detail' && parsed.pageKey === encodedRoute;
}

function getBoundPagesWithText(
  ctx: AiQaGoalVerificationContext,
): readonly (BoundPageWithText & { readonly callIndex: number })[] {
  const callIndexById = new Map<string, number>();
  const postProbeTextByCallId = new Map<string, string>();
  const snapshotTextByCallId = new Map<string, string>();
  ctx.recordedCalls.forEach((call, idx) => {
    callIndexById.set(call.callId, idx);
    const postProbe = normalizeNonEmpty(call.postScreenshotSnapshotText);
    if (postProbe !== undefined) {
      postProbeTextByCallId.set(call.callId, call.postScreenshotSnapshotText!);
    }
    const fallbackProbe = normalizeNonEmpty(call.preScreenshotSnapshotText);
    const dotIdx = call.toolName.lastIndexOf('.');
    const remoteSuffix = dotIdx >= 0 ? call.toolName.slice(dotIdx + 1) : call.toolName;
    if (postProbe !== undefined) {
      snapshotTextByCallId.set(call.callId, call.postScreenshotSnapshotText!);
    } else if (fallbackProbe !== undefined) {
      snapshotTextByCallId.set(call.callId, call.preScreenshotSnapshotText!);
    } else if (remoteSuffix === 'browser_snapshot' && normalizeNonEmpty(call.outputText) !== undefined) {
      snapshotTextByCallId.set(call.callId, call.outputText);
    }
  });

  return ctx.observedPages
    .filter((p) => isBoundPage(p))
    .map((page) => {
      const verifiedPostProbeText =
        page.screenshotCallId !== null ? postProbeTextByCallId.get(page.screenshotCallId) : undefined;
      const explicitPageText =
        page.snapshotText !== undefined && page.snapshotText.trim().length > 0
          ? page.snapshotText
          : undefined;
      const text =
        verifiedPostProbeText ??
        explicitPageText ??
        (page.screenshotCallId !== null ? snapshotTextByCallId.get(page.screenshotCallId) : undefined) ??
        snapshotTextByCallId.get(page.snapshotCallId) ??
        '';
      const callIndex =
        (page.screenshotCallId !== null ? callIndexById.get(page.screenshotCallId) : undefined) ??
        callIndexById.get(page.snapshotCallId) ??
        -1;
      return { page, text, callIndex };
    });
}

// ---------------------------------------------------------------------------
// Pure Exported Goal B / D / E / G Verifier Helpers (F-005, F-006, F-007)
// ---------------------------------------------------------------------------

export const GOAL_B_DEFAULT_CLARIFICATION_STEP_TITLE = '确认目标行业与渠道偏好';
export const GOAL_G_REQUIRED_STEP_TITLE = '华东区渠道复盘';
export const GOAL_G_DEFAULT_TASK_TITLE = '全国季度渠道复盘专项任务';

export interface GoalBPostAnswerUiCheckResult {
  readonly passed: boolean;
  readonly matchedPageKey: string | null;
  readonly detail: string;
}

const GOAL_B_PRE_ANSWER_APPROVAL_TEXT_REGEX = /(?:待补充澄清|提交澄清答复|等待你补充信息)/;
const GOAL_B_PRE_ANSWER_APPROVAL_SUBMIT_BUTTON_REGEX =
  /^\s*(?:-\s+)?'?button\s+"[^"]*(?:提交回答|提交澄清答复)[^"]*"/m;
const GOAL_B_POST_ANSWER_APPROVAL_EMPTY_OR_HISTORY_REGEX =
  /(?:暂无需要您补充澄清的问题|当前没有需要您补充澄清的问题|已回复澄清)/;
const GOAL_B_PRE_ANSWER_TASK_DETAIL_REGEX = /(?:等待你补充信息|提交澄清答复|提交回答并继续执行)/;
const GOAL_B_POST_ANSWER_TASK_DETAIL_REGEX =
  /(?:等待验收|成果已产出|正在执行|待你验收|核对待验收成果|(?<!暂无)已验收|已提交对[^\n]*澄清|用户澄清答复\s*#\d+)/;

/**
 * Pure Goal B UI verifier (F-005): rejects pre-answer captures of `#/approvals` or `#/tasks/:id`
 * and requires at least one bound verified capture on `#/approvals` or `#/tasks/<seededTaskId>`
 * whose main-view text contains BOTH (a) an identifier tying it to the seeded task or clarification
 * AND (b) concrete post-answer / resumed UI state in that same capture.
 */
export function verifyGoalBPostAnswerUi(input: {
  readonly seededTaskId: string;
  readonly seededTaskTitle?: string;
  readonly clarificationStepTitle?: string;
  readonly boundPages: readonly BoundPageWithText[];
}): GoalBPostAnswerUiCheckResult {
  const seededTaskId = input.seededTaskId.trim();
  const shortId = seededTaskId.length >= 6 ? seededTaskId.slice(0, 8).toLowerCase() : '';
  const seededTaskIdLower = seededTaskId.toLowerCase();

  const candidateIdentifiers: string[] = [];
  const customTitle = input.seededTaskTitle?.trim() ?? '';
  if (customTitle.length > 0) {
    candidateIdentifiers.push(customTitle);
  } else {
    candidateIdentifiers.push('季度渠道增长策略澄清任务', '年度品牌与渠道增长策略研究');
  }
  const clarStepTitle =
    input.clarificationStepTitle?.trim() || GOAL_B_DEFAULT_CLARIFICATION_STEP_TITLE;
  candidateIdentifiers.push(clarStepTitle);

  for (const entry of input.boundPages) {
    if (!isBoundPage(entry.page) || !entry.page.contentVerified) {
      continue;
    }
    const routeId = resolveObservedRouteId(entry.page);
    const isApprovals = routeId === 'approvals';
    const isSeededTaskDetail = matchesConcreteTaskDetailPage(entry.page, seededTaskId);
    if (!isApprovals && !isSeededTaskDetail) {
      continue;
    }

    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    if (mainText.trim().length === 0) {
      continue;
    }
    const mainTextLower = mainText.toLowerCase();

    const hasIdentifier =
      candidateIdentifiers.some((token) => mainText.includes(token)) ||
      (seededTaskIdLower.length > 0 && mainTextLower.includes(seededTaskIdLower)) ||
      (shortId.length >= 6 && mainTextLower.includes(shortId));
    if (!hasIdentifier) {
      continue;
    }

    if (isApprovals) {
      const hasPreAnswerForm =
        GOAL_B_PRE_ANSWER_APPROVAL_TEXT_REGEX.test(mainText) ||
        GOAL_B_PRE_ANSWER_APPROVAL_SUBMIT_BUTTON_REGEX.test(mainText);
      const hasPostAnswerState =
        mainText.includes('已提交对') ||
        (mainText.includes('已提交') && /(?:继续推进|继续执行|澄清)/.test(mainText)) ||
        GOAL_B_POST_ANSWER_APPROVAL_EMPTY_OR_HISTORY_REGEX.test(mainText);
      if (hasPostAnswerState && !hasPreAnswerForm) {
        const matchedPageKey = entry.page.pageKey ?? entry.page.hashRoute;
        return {
          passed: true,
          matchedPageKey,
          detail: `Verified post-answer clarification confirmation on ${matchedPageKey} tied to seeded task/clarification`,
        };
      }
    }

    if (isSeededTaskDetail) {
      const hasPreAnswerState = GOAL_B_PRE_ANSWER_TASK_DETAIL_REGEX.test(mainText);
      const hasPostAnswerResumedState = GOAL_B_POST_ANSWER_TASK_DETAIL_REGEX.test(mainText);
      if (hasPostAnswerResumedState && !hasPreAnswerState) {
        const matchedPageKey = entry.page.pageKey ?? entry.page.hashRoute;
        return {
          passed: true,
          matchedPageKey,
          detail: `Verified resumed post-answer task state on ${matchedPageKey} tied to seeded task/clarification`,
        };
      }
    }
  }

  return {
    passed: false,
    matchedPageKey: null,
    detail: `No bound verified capture on #/approvals or #/tasks/${seededTaskId} showed both seeded task/clarification identity and concrete post-answer/resumed UI state`,
  };
}

export interface GoalDOpsPageCheckResult {
  readonly passed: boolean;
  readonly matchedPageKey: string | null;
  readonly detail: string;
}

export interface GoalDUiVerificationResult extends AiQaGoalVerificationResult {
  readonly opsAgents: GoalDOpsPageCheckResult;
  readonly opsExecution: GoalDOpsPageCheckResult;
  readonly opsModelsObserved: boolean;
  readonly opsMemoryObserved: boolean;
}

const OPS_AGENTS_FIXTURE_ENTITY_REGEX =
  /(?:OPC Browser QA Co|Coordinator QA|Founder QA|Approver QA|T0 Worker|\bRoot Organization\b)/;
const OPS_AGENTS_NONZERO_COUNT_REGEX =
  /(?:^|[^\d])[1-9]\d*\s*(?:个\s*(?:部门|组织|成员|智能体|服务契约)|(?:Agents?|Services?|Departments?|Organizations?|contracts?)\b)/i;
const OPS_AGENTS_ENTITY_RUNTIME_META_REGEX =
  /(?:\bACTIVE\b|\bROOT\b|\bdepth\s+\d+\b|\bTRIAL\b|\bCANDIDATE\b|\bMandate:\s*)/i;

/**
 * Pure Goal D `#/ops/agents` operating-data predicate (F-007):
 * Rejects heading-only placeholders, zero-count empty/error panels, static blueprint buttons,
 * and shared chrome (`banner`/`navigation`) leakage; requires main-view evidence of a concrete
 * rendered fixture organization/agent entity paired with a non-zero count or live entity metadata.
 */
export function hasRealOpsAgentsOperatingData(
  snapshotText: string,
  options?: {
    readonly companyName?: string;
    readonly rootOrgId?: string;
  },
): boolean {
  const mainText = extractMainViewSnapshotLines(snapshotText).join('\n');
  if (mainText.trim().length === 0) {
    return false;
  }
  const countScanText = mainText.replace(/一键安装\s*\d+\s*部门标准蓝图/g, '');
  const rootOrgId = options?.rootOrgId?.trim() ?? '';
  const companyName = options?.companyName?.trim() ?? '';

  const hasConcreteEntity =
    (rootOrgId.length > 0 && mainText.includes(rootOrgId)) ||
    (companyName.length > 0 && mainText.includes(companyName)) ||
    OPS_AGENTS_FIXTURE_ENTITY_REGEX.test(mainText);
  if (!hasConcreteEntity) {
    return false;
  }

  const hasNonZeroCount = OPS_AGENTS_NONZERO_COUNT_REGEX.test(countScanText);
  const hasEntityRuntimeMeta = OPS_AGENTS_ENTITY_RUNTIME_META_REGEX.test(mainText);
  return hasNonZeroCount || hasEntityRuntimeMeta;
}

const OPS_EXECUTION_QUOTA_LABEL_REGEX =
  /(?:Active Gateway Slots|Agent Headcount|Queued Waiters|Quota & Concurrency|请求槽位|并发(?!配额、任务与步骤调度))/;
const OPS_EXECUTION_QUOTA_RATIO_REGEX = /(?<!retries\s)\b\d+\s*\/\s*[1-9]\d*\b/i;
const OPS_EXECUTION_TASKS_SECTION_REGEX = /(?:Tasks & Steps|任务与步骤(?!调度))/;
const OPS_EXECUTION_TASKS_COUNT_REGEX = /(?:\b\d+\s*tasks?\b|\d+\s*(?:个|项)任务)/i;
const OPS_EXECUTION_RUNTIME_SECTION_REGEX =
  /(?:Tasks & Steps|Active Gateway Slots|Quota & Concurrency)/;
const OPS_EXECUTION_RUNTIME_STATUS_REGEX =
  /(?:\bACTIVE\b|\bRUNNING\b|\bVERIFYING\b|\bCOMPLETED\b|运行中)/;

/**
 * Pure Goal D `#/ops/execution` operating-data predicate (F-007):
 * Rejects heading-only placeholders, static subtitles, and empty error panels; requires main-view
 * evidence of a rendered runtime status or quota/task metric paired with a real rendered value.
 */
export function hasRealOpsExecutionOperatingData(snapshotText: string): boolean {
  const mainText = extractMainViewSnapshotLines(snapshotText).join('\n');
  if (mainText.trim().length === 0) {
    return false;
  }
  const hasQuotaMetric =
    OPS_EXECUTION_QUOTA_LABEL_REGEX.test(mainText) &&
    OPS_EXECUTION_QUOTA_RATIO_REGEX.test(mainText);
  const hasTasksCountMetric =
    OPS_EXECUTION_TASKS_SECTION_REGEX.test(mainText) &&
    OPS_EXECUTION_TASKS_COUNT_REGEX.test(mainText);
  const hasRuntimeStatusWithSection =
    OPS_EXECUTION_RUNTIME_SECTION_REGEX.test(mainText) &&
    OPS_EXECUTION_RUNTIME_STATUS_REGEX.test(mainText);
  return hasQuotaMetric || hasTasksCountMetric || hasRuntimeStatusWithSection;
}

/**
 * Pure Goal D UI verifier (F-007) checking real operating data on `#/ops/agents` and
 * `#/ops/execution` plus bound verified captures on `#/ops/models` and `#/ops/memory`.
 */
export function verifyGoalDUiEvidence(input: {
  readonly boundPages: readonly BoundPageWithText[];
  readonly companyName?: string;
  readonly rootOrgId?: string;
}): GoalDUiVerificationResult {
  const validBoundPages = input.boundPages.filter(
    (e) => isBoundPage(e.page) && e.page.contentVerified,
  );

  const agentsPages = validBoundPages.filter((e) => resolveObservedRouteId(e.page) === 'ops-agents');
  const matchedAgentsPage = agentsPages.find((e) =>
    hasRealOpsAgentsOperatingData(e.text, {
      ...(input.companyName !== undefined ? { companyName: input.companyName } : {}),
      ...(input.rootOrgId !== undefined ? { rootOrgId: input.rootOrgId } : {}),
    }),
  );
  const opsAgents: GoalDOpsPageCheckResult = {
    passed: matchedAgentsPage !== undefined,
    matchedPageKey:
      matchedAgentsPage !== undefined
        ? (matchedAgentsPage.page.pageKey ?? matchedAgentsPage.page.hashRoute)
        : null,
    detail:
      matchedAgentsPage !== undefined
        ? `Verified real organization/agent operating data on ${matchedAgentsPage.page.pageKey ?? matchedAgentsPage.page.hashRoute} (${matchedAgentsPage.page.matchedLandmark ?? 'matched'})`
        : agentsPages.length > 0
          ? 'Bound capture on #/ops/agents lacked real rendered organization/agent operating data in main view (heading-only or empty placeholder rejected)'
          : 'Missing bound verified UI evidence on #/ops/agents',
  };

  const executionPages = validBoundPages.filter(
    (e) => resolveObservedRouteId(e.page) === 'ops-execution',
  );
  const matchedExecutionPage = executionPages.find((e) =>
    hasRealOpsExecutionOperatingData(e.text),
  );
  const opsExecution: GoalDOpsPageCheckResult = {
    passed: matchedExecutionPage !== undefined,
    matchedPageKey:
      matchedExecutionPage !== undefined
        ? (matchedExecutionPage.page.pageKey ?? matchedExecutionPage.page.hashRoute)
        : null,
    detail:
      matchedExecutionPage !== undefined
        ? `Verified real runtime status/metrics on ${matchedExecutionPage.page.pageKey ?? matchedExecutionPage.page.hashRoute} (${matchedExecutionPage.page.matchedLandmark ?? 'matched'})`
        : executionPages.length > 0
          ? 'Bound capture on #/ops/execution lacked real rendered runtime metrics or status values in main view (heading-only or empty error panel rejected)'
          : 'Missing bound verified UI evidence on #/ops/execution',
  };

  const modelsPage = validBoundPages.find((e) => resolveObservedRouteId(e.page) === 'ops-models');
  const memoryPage = validBoundPages.find((e) => resolveObservedRouteId(e.page) === 'ops-memory');

  const checks = [
    {
      name: 'bound_ui_ops_agents_verified',
      passed: opsAgents.passed,
      detail: opsAgents.detail,
    },
    {
      name: 'bound_ui_ops_execution_verified',
      passed: opsExecution.passed,
      detail: opsExecution.detail,
    },
    {
      name: 'bound_ui_ops_models_and_memory_verified',
      passed: modelsPage !== undefined && memoryPage !== undefined,
      detail: `ops-models=${modelsPage !== undefined}, ops-memory=${memoryPage !== undefined}`,
    },
  ] as const;

  return {
    ...finalizeGoalVerification(checks),
    opsAgents,
    opsExecution,
    opsModelsObserved: modelsPage !== undefined,
    opsMemoryObserved: memoryPage !== undefined,
  };
}

const ACTIONABLE_RECOVERY_CONTROL_LINE_REGEX =
  /^\s*(?:-\s+)?'?(button|link)\s+"((?:[^"\\]|\\.)*)"/i;
const ACTIONABLE_RECOVERY_CONTROL_LABEL_REGEX = /(?:进入 AI 对话协作|提出修改意见|重试|重新发起)/;

/**
 * Pure Goal E accessibility-tree recovery control matcher (F-006):
 * Requires an enabled, visible interactive `button` or `link` in main view with a concrete
 * recovery label (never matching prose-only failure reasons containing `重新发起` or generic `返回`).
 */
export function findActionableRecoveryControlInMainView(snapshotText: string): string | null {
  const mainLines = extractMainViewSnapshotLines(snapshotText);
  for (const line of mainLines) {
    if (line.includes('[aria-hidden]') || line.includes('[disabled]')) {
      continue;
    }
    const match = ACTIONABLE_RECOVERY_CONTROL_LINE_REGEX.exec(line);
    if (match === null) {
      continue;
    }
    const role = match[1]!.toLowerCase();
    const label = match[2]!.replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    if (label.length > 0 && ACTIONABLE_RECOVERY_CONTROL_LABEL_REGEX.test(label)) {
      return `${role} "${label}"`;
    }
  }
  return null;
}

export interface GoalEUiVerificationResult extends AiQaGoalVerificationResult {
  readonly matchedRecoveryControl: string | null;
}

/**
 * Pure Goal E UI verifier (F-006):
 * Verifies `#/tasks`, concrete `#/tasks/<failedTaskId>` showing both the readable failure reason
 * and an actionable interactive recovery control (`button`/`link`) in main view, PLUS BOTH
 * `#/ops/execution` and `#/ops/system` inside Goal E itself.
 */
export function verifyGoalEUiEvidence(input: {
  readonly failedTaskId: string;
  readonly failureReason: string;
  readonly boundPages: readonly BoundPageWithText[];
}): GoalEUiVerificationResult {
  const validBoundPages = input.boundPages.filter(
    (e) => isBoundPage(e.page) && e.page.contentVerified,
  );
  const failedTaskId = input.failedTaskId.trim();
  const failureReason = input.failureReason.trim();

  const hasTasksList = validBoundPages.some((e) => resolveObservedRouteId(e.page) === 'tasks');

  const failedDetailPages = validBoundPages.filter((e) =>
    matchesConcreteTaskDetailPage(e.page, failedTaskId),
  );
  let matchedRecoveryControl: string | null = null;
  let anyShowsReason = false;
  let anyRecoveryControl: string | null = null;
  let matchedBothReasonAndControl = false;

  for (const detailPage of failedDetailPages) {
    const mainText = extractMainViewSnapshotLines(detailPage.text).join('\n');
    const showsReason =
      (failureReason.length > 0 && mainText.includes(failureReason)) ||
      mainText.includes('上游公开数据源暂时不可用');
    const control = findActionableRecoveryControlInMainView(detailPage.text);
    if (showsReason) {
      anyShowsReason = true;
    }
    if (control !== null && anyRecoveryControl === null) {
      anyRecoveryControl = control;
    }
    if (showsReason && control !== null) {
      matchedBothReasonAndControl = true;
      matchedRecoveryControl = control;
      break;
    }
  }

  const hasOpsExecution = validBoundPages.some(
    (e) => resolveObservedRouteId(e.page) === 'ops-execution',
  );
  const hasSystemOps = validBoundPages.some(
    (e) => resolveObservedRouteId(e.page) === 'ops-system',
  );

  const checks = [
    {
      name: 'bound_ui_tasks_list_observed',
      passed: hasTasksList,
      detail: hasTasksList
        ? 'Observed verified bound UI evidence on #/tasks'
        : 'Missing bound verified UI evidence on #/tasks',
    },
    {
      name: 'bound_ui_failed_task_detail_shows_reason_and_recovery',
      passed: matchedBothReasonAndControl,
      detail:
        failedDetailPages.length === 0
          ? `Missing bound UI evidence on concrete #/tasks/${failedTaskId}`
          : matchedBothReasonAndControl
            ? `showsFailureReason=true, actionableRecoveryControl=${matchedRecoveryControl}`
            : `showsFailureReason=${anyShowsReason}, actionableRecoveryControl=${anyRecoveryControl ?? 'none'}`,
    },
    {
      name: 'bound_ui_ops_execution_observed',
      passed: hasOpsExecution,
      detail: hasOpsExecution
        ? 'Observed verified bound UI evidence on #/ops/execution'
        : 'Missing bound verified UI evidence on #/ops/execution',
    },
    {
      name: 'bound_ui_ops_system_observed',
      passed: hasSystemOps,
      detail: hasSystemOps
        ? 'Observed verified bound UI evidence on #/ops/system'
        : 'Missing bound verified UI evidence on #/ops/system',
    },
  ] as const;

  return {
    ...finalizeGoalVerification(checks),
    matchedRecoveryControl,
  };
}

export interface GoalGTaskDbSnapshot {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly status: string;
  readonly plan_version: number;
}

export interface GoalGStepDbSnapshot {
  readonly step_key: string;
  readonly title: string;
  readonly status: string;
  readonly plan_version: number;
  readonly in_active_plan: boolean;
}

export interface GoalGRevisionStateCheckResult extends AiQaGoalVerificationResult {
  readonly persistedPlanVersion: number;
  readonly planUpgradedWithRequestedStep: boolean;
  readonly noDuplicateTasksCreated: boolean;
}

export interface GoalGPostRevisionUiCheckResult {
  readonly passed: boolean;
  readonly matchedPageKey: string | null;
  readonly detail: string;
}

const INACTIVE_STEP_STATUSES = new Set(['CANCELLED', 'SKIPPED']);

/**
 * Pure Goal G PG16 state verifier (F-005):
 * Requires `plan_version > 1` (and `> baselinePlanVersion`) on the original seeded task,
 * an active non-cancelled/non-skipped step from the upgraded plan whose title includes the exact
 * requested `'华东区渠道复盘'` (not broad `'华东'`), AND zero newly created tasks outside
 * `qaTaskId` and `baselineTaskIds` (with title/goal duplicate check also enforced as fallback).
 */
export function verifyGoalGRevisionState(input: {
  readonly targetTaskId: string;
  readonly qaTaskId?: string;
  readonly baselineTaskIds?: readonly string[];
  readonly seededTitle?: string;
  readonly baselineGoal?: string;
  readonly baselinePlanVersion?: number;
  readonly requiredStepTitle?: string;
  readonly targetTask: GoalGTaskDbSnapshot | undefined;
  readonly targetSteps: readonly GoalGStepDbSnapshot[];
  readonly companyTasks: readonly GoalGTaskDbSnapshot[];
}): GoalGRevisionStateCheckResult {
  const targetTaskId = input.targetTaskId.trim();
  const baselinePlanVersion = input.baselinePlanVersion ?? 1;
  const requiredStepTitle = input.requiredStepTitle?.trim() || GOAL_G_REQUIRED_STEP_TITLE;
  const seededTitle = input.seededTitle?.trim() || GOAL_G_DEFAULT_TASK_TITLE;
  const baselineGoal = input.baselineGoal?.trim() ?? '';

  const taskRow = input.targetTask;
  const persistedPlanVersion = taskRow !== undefined ? Number(taskRow.plan_version) : 0;
  const planUpgraded =
    taskRow !== undefined &&
    Number.isInteger(persistedPlanVersion) &&
    persistedPlanVersion > 1 &&
    persistedPlanVersion > baselinePlanVersion;

  const activeSteps = input.targetSteps.filter(
    (s) =>
      s.in_active_plan !== false &&
      !INACTIVE_STEP_STATUSES.has(String(s.status ?? '').toUpperCase()),
  );
  const matchingActiveStep = activeSteps.find(
    (s) =>
      s.title.includes(requiredStepTitle) && Number(s.plan_version) > baselinePlanVersion,
  );
  const planUpgradedWithRequestedStep = planUpgraded && matchingActiveStep !== undefined;

  const nonQaTasks = input.companyTasks.filter((t) =>
    input.qaTaskId !== undefined ? t.id !== input.qaTaskId : true,
  );
  const baselineIdSet =
    input.baselineTaskIds !== undefined
      ? new Set([
          ...input.baselineTaskIds.map((id) => id.trim()).filter((id) => id.length > 0),
          targetTaskId,
        ])
      : null;
  const unexpectedNewTasks =
    baselineIdSet !== null ? nonQaTasks.filter((t) => !baselineIdSet.has(t.id)) : [];

  const targetGoal = taskRow?.goal.trim() ?? '';
  const matchingTasks = nonQaTasks.filter((t) => {
    if (t.id === targetTaskId) {
      return true;
    }
    const titleTrimmed = t.title.trim();
    const goalTrimmed = t.goal.trim();
    if (seededTitle.length > 0 && titleTrimmed === seededTitle) {
      return true;
    }
    if (baselineGoal.length > 0 && goalTrimmed === baselineGoal) {
      return true;
    }
    if (targetGoal.length > 0 && goalTrimmed === targetGoal) {
      return true;
    }
    if (
      requiredStepTitle.length > 0 &&
      (titleTrimmed.includes(requiredStepTitle) || goalTrimmed.includes(requiredStepTitle))
    ) {
      return true;
    }
    return false;
  });
  const noDuplicateTasksCreated =
    taskRow !== undefined &&
    unexpectedNewTasks.length === 0 &&
    matchingTasks.length === 1 &&
    matchingTasks[0]?.id === targetTaskId;

  const checks = [
    {
      name: 'original_task_plan_version_upgraded_with_change',
      passed: planUpgradedWithRequestedStep,
      detail:
        taskRow !== undefined
          ? `task=${targetTaskId} plan_version=${persistedPlanVersion} (baseline=${baselinePlanVersion}), matchedActiveStep=${matchingActiveStep ? `${matchingActiveStep.step_key}:${matchingActiveStep.title}(v${matchingActiveStep.plan_version},${matchingActiveStep.status})` : 'none'}, activeSteps=[${activeSteps.map((s) => `${s.title}(v${s.plan_version},${s.status})`).join(', ')}]`
          : `Task ${targetTaskId} missing`,
    },
    {
      name: 'no_duplicate_tasks_created',
      passed: noDuplicateTasksCreated,
      detail: noDuplicateTasksCreated
        ? `Strictly 1 matching task persisted in company (${targetTaskId}) with 0 newly created extra tasks`
        : unexpectedNewTasks.length > 0
          ? `Found ${unexpectedNewTasks.length} newly created non-baseline task(s) during Goal G: [${unexpectedNewTasks.map((t) => `${t.id}:${t.title}`).join(', ')}]`
          : `Expected strictly 1 matching task (${targetTaskId}), found ${matchingTasks.length}: [${matchingTasks.map((t) => `${t.id}:${t.title}`).join(', ') || 'none'}]`,
    },
  ] as const;

  return {
    ...finalizeGoalVerification(checks),
    persistedPlanVersion,
    planUpgradedWithRequestedStep,
    noDuplicateTasksCreated,
  };
}

/**
 * Pure Goal G bound UI verifier (F-005):
 * Requires a bound verified capture on `#/tasks/<targetTaskId>` whose main-view text contains BOTH
 * (a) the exact requested step title `'华东区渠道复盘'` AND
 * (b) the persisted upgraded plan version indicator (`方案 vN` or `第 N 版计划`, with `N > 1`).
 */
export function verifyGoalGPostRevisionUi(input: {
  readonly targetTaskId: string;
  readonly persistedPlanVersion: number;
  readonly baselinePlanVersion?: number;
  readonly requiredStepTitle?: string;
  readonly boundPages: readonly BoundPageWithText[];
}): GoalGPostRevisionUiCheckResult {
  const targetTaskId = input.targetTaskId.trim();
  const baselinePlanVersion = input.baselinePlanVersion ?? 1;
  const requiredStepTitle = input.requiredStepTitle?.trim() || GOAL_G_REQUIRED_STEP_TITLE;
  const persistedPlanVersion = Number(input.persistedPlanVersion);

  if (
    !Number.isInteger(persistedPlanVersion) ||
    persistedPlanVersion <= 1 ||
    persistedPlanVersion <= baselinePlanVersion
  ) {
    return {
      passed: false,
      matchedPageKey: null,
      detail: `Persisted plan_version=${persistedPlanVersion} is not upgraded past baseline=${baselinePlanVersion}; cannot validate post-revision UI`,
    };
  }

  const versionIndicatorRegex = new RegExp(
    `(?:方案\\s*v${persistedPlanVersion}(?!\\d)|第\\s*${persistedPlanVersion}\\s*版计划)`,
  );

  for (const entry of input.boundPages) {
    if (!isBoundPage(entry.page) || !entry.page.contentVerified) {
      continue;
    }
    if (!matchesConcreteTaskDetailPage(entry.page, targetTaskId)) {
      continue;
    }
    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    if (mainText.includes(requiredStepTitle) && versionIndicatorRegex.test(mainText)) {
      const matchedPageKey = entry.page.pageKey ?? entry.page.hashRoute;
      return {
        passed: true,
        matchedPageKey,
        detail: `Bound UI snapshot on ${matchedPageKey} shows exact "${requiredStepTitle}" step and upgraded plan version v${persistedPlanVersion}`,
      };
    }
  }

  return {
    passed: false,
    matchedPageKey: null,
    detail: `No bound verified UI snapshot on #/tasks/${targetTaskId} showed both "${requiredStepTitle}" and upgraded plan version indicator (方案 v${persistedPlanVersion} / 第 ${persistedPlanVersion} 版计划)`,
  };
}

/**
 * Combined pure Goal G PG16 + bound UI verifier (F-005).
 */
export function verifyGoalGStateAndUi(input: {
  readonly targetTaskId: string;
  readonly qaTaskId?: string;
  readonly baselineTaskIds?: readonly string[];
  readonly seededTitle?: string;
  readonly baselineGoal?: string;
  readonly baselinePlanVersion?: number;
  readonly requiredStepTitle?: string;
  readonly targetTask: GoalGTaskDbSnapshot | undefined;
  readonly targetSteps: readonly GoalGStepDbSnapshot[];
  readonly companyTasks: readonly GoalGTaskDbSnapshot[];
  readonly boundPages: readonly BoundPageWithText[];
}): AiQaGoalVerificationResult {
  const dbVerification = verifyGoalGRevisionState({
    targetTaskId: input.targetTaskId,
    ...(input.qaTaskId !== undefined ? { qaTaskId: input.qaTaskId } : {}),
    ...(input.baselineTaskIds !== undefined ? { baselineTaskIds: input.baselineTaskIds } : {}),
    ...(input.seededTitle !== undefined ? { seededTitle: input.seededTitle } : {}),
    ...(input.baselineGoal !== undefined ? { baselineGoal: input.baselineGoal } : {}),
    ...(input.baselinePlanVersion !== undefined
      ? { baselinePlanVersion: input.baselinePlanVersion }
      : {}),
    ...(input.requiredStepTitle !== undefined
      ? { requiredStepTitle: input.requiredStepTitle }
      : {}),
    targetTask: input.targetTask,
    targetSteps: input.targetSteps,
    companyTasks: input.companyTasks,
  });

  const uiVerification = verifyGoalGPostRevisionUi({
    targetTaskId: input.targetTaskId,
    persistedPlanVersion: dbVerification.persistedPlanVersion,
    ...(input.baselinePlanVersion !== undefined
      ? { baselinePlanVersion: input.baselinePlanVersion }
      : {}),
    ...(input.requiredStepTitle !== undefined
      ? { requiredStepTitle: input.requiredStepTitle }
      : {}),
    boundPages: input.boundPages,
  });

  return finalizeGoalVerification([
    ...dbVerification.checks,
    {
      name: 'bound_ui_post_revision_task_detail_shows_updated_step',
      passed: uiVerification.passed,
      detail: uiVerification.detail,
    },
  ]);
}

const ARIA_NODE_HEADER_REGEX =
  /^(\s*)-\s+'?([a-zA-Z0-9_-]+)(?:\s+"((?:[^"\\]|\\.)*)")?(?=$|[\s:[\]'"])/;
const GENERIC_DOC_TITLE_SUFFIX_REGEX = /^(?:报告|文档|交付文档|成果文档|总结|摘要|概述)$/;
const ARTIFACT_BOUNDARY_PUNCTUATION_REGEX =
  /^[\s:：\-—/|·.,;!?()（）【】\[\]「」『』《》"'“”‘’]+|[\s:：\-—/|·.,;!?()（）【】\[\]「」『』《》"'“”‘’]+$/g;
const TASK_DETAIL_DELIVERABLE_REGION_NAME_REGEX =
  /(?:动态执行时间线|成果交付与后续操作|成果交付|交付成果|成果输出|文件预览|预览|deliverable|artifact|preview|timeline)/i;
const TASK_DETAIL_EXCLUDED_REGION_NAME_REGEX =
  /(?:任务概况|状态说明与待补充信息|归属与验收信息|引用来源|task\s*overview|overview)/i;
const DELIVERABLES_INLINE_PREVIEW_REGION_NAME_REGEX =
  /(?:文件预览|交付预览|artifact|preview)/i;
const DELIVERABLES_EXCLUDED_REGION_NAME_REGEX =
  /(?:交付成果筛选|概览范围说明|归属与验收信息|引用来源|filter)/i;
const DIALOG_EXCLUDED_METADATA_REGION_NAME_REGEX = /(?:归属与验收信息|引用来源)/i;

interface ParsedAriaNodeHeader {
  readonly indent: number;
  readonly role: string;
  readonly name: string;
}

function parseAriaNodeHeader(line: string): ParsedAriaNodeHeader | null {
  const match = ARIA_NODE_HEADER_REGEX.exec(line);
  if (match === null) {
    return null;
  }
  return {
    indent: match[1]!.length,
    role: match[2]!.toLowerCase(),
    name: match[3] !== undefined ? match[3].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : '',
  };
}

const ARIA_NODE_INLINE_VALUE_REGEX =
  /^\s*-\s+'?[a-zA-Z0-9_-]+(?:\s+"(?:[^"\\]|\\.)*")?(?:\s+\[[^\]]+\])*'?\s*:\s*(.+?)\s*$/;
const ARIA_REF_ATTR_REGEX = /\[ref=([^\]]+)\]/;
const ARIA_PAGE_URL_LINE_REGEX = /^\s*-\s+Page URL:\s*(\S+)/im;

function unquoteAriaScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim();
  }
  return trimmed;
}

function extractAriaNodeInlineValue(line: string): string | null {
  const match = ARIA_NODE_INLINE_VALUE_REGEX.exec(line);
  if (match === null) {
    return null;
  }
  const scalar = unquoteAriaScalar(match[1]!);
  return scalar.length > 0 ? scalar : null;
}

function extractAriaNodeScalarOrName(line: string): string | null {
  const inlineValue = extractAriaNodeInlineValue(line);
  if (inlineValue !== null) {
    return inlineValue;
  }
  const header = parseAriaNodeHeader(line);
  if (header !== null && header.name.trim().length > 0) {
    return header.name.trim();
  }
  return null;
}

function stripExcludedAriaSubtrees(
  lines: readonly string[],
  excludePredicate: (header: ParsedAriaNodeHeader) => boolean,
): readonly string[] {
  const kept: string[] = [];
  let excludedIndent: number | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('###')) {
      excludedIndent = null;
      continue;
    }
    const indent = line.search(/\S/);
    if (excludedIndent !== null) {
      if (indent > excludedIndent) {
        continue;
      }
      excludedIndent = null;
    }
    const header = parseAriaNodeHeader(line);
    if (header !== null && excludePredicate(header)) {
      excludedIndent = indent;
      continue;
    }
    kept.push(line);
  }
  return kept;
}

function extractMatchingAriaSubtreeGroups(
  lines: readonly string[],
  includePredicate: (header: ParsedAriaNodeHeader) => boolean,
): readonly (readonly string[])[] {
  const groups: string[][] = [];
  let activeGroup: string[] | null = null;
  let activeIndent: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('###')) {
      activeGroup = null;
      activeIndent = null;
      continue;
    }
    const indent = line.search(/\S/);
    if (activeIndent !== null && activeGroup !== null) {
      if (indent > activeIndent) {
        activeGroup.push(line);
        continue;
      }
      activeGroup = null;
      activeIndent = null;
    }
    const header = parseAriaNodeHeader(line);
    if (header !== null && includePredicate(header)) {
      activeIndent = indent;
      activeGroup = [line];
      groups.push(activeGroup);
    }
  }
  return groups;
}

function normalizeArtifactComparisonText(value: string): string {
  return value
    .replace(/^[#>*\-\s]+/, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, '')
    .trim()
    .toLowerCase();
}

function normalizeExcludedTitlesSorted(
  excludedTitles: readonly string[] | undefined,
): readonly string[] {
  return [
    ...new Set(
      (excludedTitles ?? [])
        .map((title) => normalizeArtifactComparisonText(title))
        .filter((title) => title.length > 0),
    ),
  ].sort((a, b) => b.length - a.length);
}

function stripExcludedTitlesForNonTitleRemainder(
  normText: string,
  sortedNormalizedExcludedTitles: readonly string[],
): string {
  let remainder = normText;
  for (const normTitle of sortedNormalizedExcludedTitles) {
    if (normTitle.length > 0 && remainder.includes(normTitle)) {
      remainder = remainder.split(normTitle).join('');
    }
  }
  return remainder.replace(ARTIFACT_BOUNDARY_PUNCTUATION_REGEX, '');
}

function computeLongestExcludedTitlePrefixLength(
  normText: string,
  sortedNormalizedExcludedTitles: readonly string[],
): number {
  if (sortedNormalizedExcludedTitles.length === 0 || normText.length === 0) {
    return 0;
  }
  let maxOverlap = 0;
  for (let len = 1; len <= normText.length; len += 1) {
    const prefix = normText.slice(0, len);
    if (sortedNormalizedExcludedTitles.some((title) => title.includes(prefix))) {
      maxOverlap = len;
    } else {
      break;
    }
  }
  return maxOverlap;
}

/**
 * Builds a normalized artifact excerpt probe that is guaranteed to extend beyond every
 * excluded task/step title (and any prefix/substring overlap with them) by at least
 * `min(8, nonTitleRemainder.length)` non-punctuation characters (>= 4).
 */
function buildNonTitleArtifactMatchProbe(
  line: string,
  sortedNormalizedExcludedTitles: readonly string[],
): string | null {
  const normLine = normalizeArtifactComparisonText(line);
  if (normLine.length < 4) {
    return null;
  }
  const fullNonTitleRemainder = stripExcludedTitlesForNonTitleRemainder(
    normLine,
    sortedNormalizedExcludedTitles,
  );
  if (
    fullNonTitleRemainder.length < 4 ||
    GENERIC_DOC_TITLE_SUFFIX_REGEX.test(fullNonTitleRemainder)
  ) {
    return null;
  }
  if (sortedNormalizedExcludedTitles.some((title) => title.includes(fullNonTitleRemainder))) {
    return null;
  }

  const minNonTitleChars = Math.min(8, fullNonTitleRemainder.length);
  const maxTitlePrefixOverlap = computeLongestExcludedTitlePrefixLength(
    normLine,
    sortedNormalizedExcludedTitles,
  );
  const startProbeEnd = Math.min(
    normLine.length,
    Math.max(16, maxTitlePrefixOverlap + minNonTitleChars),
  );

  for (let probeEnd = startProbeEnd; probeEnd <= normLine.length; probeEnd += 1) {
    const candidate = normLine.slice(0, probeEnd);
    if (sortedNormalizedExcludedTitles.some((title) => title.includes(candidate))) {
      continue;
    }
    const candidateRemainder = stripExcludedTitlesForNonTitleRemainder(
      candidate,
      sortedNormalizedExcludedTitles,
    );
    if (
      candidateRemainder.length >= minNonTitleChars &&
      !GENERIC_DOC_TITLE_SUFFIX_REGEX.test(candidateRemainder) &&
      !sortedNormalizedExcludedTitles.some((title) => title.includes(candidateRemainder))
    ) {
      return candidate;
    }
  }

  return null;
}

function extractCollapsedVisibleTextFromSnapshotLines(lines: readonly string[]): string {
  return lines
    .filter((line) => !line.includes('[aria-hidden]'))
    .map((line) =>
      line
        .replace(
          /^\s*-\s+'?[a-zA-Z0-9_-]+(?:\s+"((?:[^"\\]|\\.)*)")?/,
          (_match, quoted?: string) =>
            quoted !== undefined ? quoted.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : '',
        )
        .replace(
          /\[(?:ref|level|cursor|box|expanded|selected|pressed|active|disabled|checked)=?[^\]]*\]/g,
          '',
        )
        .replace(/^\s*:\s*/, '')
        .replace(/'\s*$/, ''),
    )
    .join('')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function isRedundantTitleOrHeadingLine(
  rawLine: string,
  normLine: string,
  normalizedExcludedTitles: readonly string[],
): boolean {
  const isMarkdownHeading = /^\s*#+\s*/.test(rawLine);
  for (const normTitle of normalizedExcludedTitles) {
    if (normLine === normTitle) {
      return true;
    }
    if (normTitle.includes(normLine)) {
      return true;
    }
    if (isMarkdownHeading && normLine.includes(normTitle)) {
      return true;
    }
    if (
      normLine.startsWith(normTitle) &&
      GENERIC_DOC_TITLE_SUFFIX_REGEX.test(normLine.slice(normTitle.length))
    ) {
      return true;
    }
  }
  return false;
}

function extractDistinctiveArtifactLines(
  markdown: string,
  options?: { readonly excludedTitles?: readonly string[] },
): readonly string[] {
  const sortedNormalizedExcludedTitles = normalizeExcludedTitlesSorted(options?.excludedTitles);

  const distinctive: string[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const cleaned = rawLine
      .replace(/^#+\s*/, '')
      .replace(/^[-*]\s*/, '')
      .replace(/\*\*/g, '')
      .trim();
    if (cleaned.length < 6) {
      continue;
    }
    const normLine = normalizeArtifactComparisonText(cleaned);
    if (normLine.length < 4) {
      continue;
    }
    if (
      sortedNormalizedExcludedTitles.length > 0 &&
      isRedundantTitleOrHeadingLine(rawLine, normLine, sortedNormalizedExcludedTitles)
    ) {
      continue;
    }
    if (buildNonTitleArtifactMatchProbe(cleaned, sortedNormalizedExcludedTitles) === null) {
      continue;
    }
    distinctive.push(cleaned);
  }
  return distinctive;
}

function linesContainTaskOrDeliverableContext(
  lines: readonly string[],
  createdTaskTitle: string,
  createdTaskId: string,
): boolean {
  if (lines.length === 0) {
    return false;
  }
  const joined = lines.join('\n');
  return (
    (createdTaskTitle.length > 0 && joined.includes(createdTaskTitle)) ||
    (createdTaskId.length > 0 && joined.toLowerCase().includes(createdTaskId.toLowerCase()))
  );
}

/**
 * Verifies that a `#/deliverables` `<article>` row explicitly identifies the created task
 * via its task-origin control/heading (`button`/`link`/`heading`) or `createdTaskId`, rather
 * than merely mentioning the task title inside unrelated body prose.
 */
function deliverableRowBelongsToCreatedTask(
  rowLines: readonly string[],
  createdTaskTitle: string,
  createdTaskId: string,
): boolean {
  if (rowLines.length === 0) {
    return false;
  }
  const loweredTaskId = createdTaskId.toLowerCase();
  for (const line of rowLines) {
    if (loweredTaskId.length > 0 && line.toLowerCase().includes(loweredTaskId)) {
      return true;
    }
    const header = parseAriaNodeHeader(line);
    if (
      header !== null &&
      createdTaskTitle.length > 0 &&
      (header.role === 'button' || header.role === 'link' || header.role === 'heading') &&
      header.name.includes(createdTaskTitle)
    ) {
      return true;
    }
  }
  return false;
}

export interface GoalADeliverableUiEvidenceResult {
  readonly passed: boolean;
  readonly matchedPageKey: string | null;
  readonly matchedExcerpt: string | null;
  readonly distinctiveArtifactLines: readonly string[];
  readonly detail: string;
}

/**
 * Pure Goal A bound deliverable UI evidence verifier (F-010):
 * Filters distinctive artifact excerpt lines so they exclude any line identical to, contained
 * inside, or merely a heading/title repeat of `createdTaskTitle` or any `createdStepTitles`,
 * constructs a non-title-extended normalized match probe for each line (so title-only headings
 * can never match a longer artifact line starting with the task/step title), and requires a
 * bound verified capture on `#/deliverables` or `#/tasks/<createdTaskId>` showing BOTH the
 * created task context AND a matched non-title body excerpt strictly inside the task's
 * deliverable row or preview region (never `region "任务概况"` or filter chrome).
 */
export function verifyGoalADeliverableUiEvidence(input: {
  readonly createdTaskId: string;
  readonly createdTaskTitle: string;
  readonly createdStepTitles?: readonly string[];
  readonly artifactMarkdown: string;
  readonly boundPages: readonly BoundPageWithText[];
}): GoalADeliverableUiEvidenceResult {
  const createdTaskId = input.createdTaskId.trim();
  const createdTaskTitle = input.createdTaskTitle.trim();
  const excludedTitles = [createdTaskTitle, ...(input.createdStepTitles ?? [])];
  const sortedNormalizedExcludedTitles = normalizeExcludedTitlesSorted(excludedTitles);
  const distinctiveArtifactLines = extractDistinctiveArtifactLines(input.artifactMarkdown, {
    excludedTitles,
  });

  const probeEntries = distinctiveArtifactLines
    .map((line) => ({
      line,
      probe: buildNonTitleArtifactMatchProbe(line, sortedNormalizedExcludedTitles),
    }))
    .filter(
      (entry): entry is { readonly line: string; readonly probe: string } => entry.probe !== null,
    );

  if (probeEntries.length === 0) {
    return {
      passed: false,
      matchedPageKey: null,
      matchedExcerpt: null,
      distinctiveArtifactLines,
      detail:
        'Persisted artifact markdown contained no distinctive body excerpts outside created task/step titles',
    };
  }

  for (const entry of input.boundPages) {
    if (!isBoundPage(entry.page) || !entry.page.contentVerified) {
      continue;
    }
    const isDeliverables = resolveObservedRouteId(entry.page) === 'deliverables';
    const isCreatedTaskDetail = matchesConcreteTaskDetailPage(entry.page, createdTaskId);
    if (!isDeliverables && !isCreatedTaskDetail) {
      continue;
    }

    const mainLines = extractMainViewSnapshotLines(entry.text);
    const dialogLines = extractDialogSnapshotLines(entry.text);
    const dialogPreviewLines = stripExcludedAriaSubtrees(
      dialogLines,
      (header) =>
        header.role === 'region' && DIALOG_EXCLUDED_METADATA_REGION_NAME_REGEX.test(header.name),
    );

    const eligibleDeliverableRegionTexts: string[] = [];

    if (isCreatedTaskDetail) {
      const taskPageContextLines = dialogLines.length > 0 ? [...mainLines, ...dialogLines] : mainLines;
      if (
        !linesContainTaskOrDeliverableContext(taskPageContextLines, createdTaskTitle, createdTaskId)
      ) {
        continue;
      }

      if (dialogPreviewLines.length > 0) {
        eligibleDeliverableRegionTexts.push(
          extractCollapsedVisibleTextFromSnapshotLines(dialogPreviewLines),
        );
      }

      // Exclude task overview (`region "任务概况"`) and status/clarification regions so title/goal
      // header text can never satisfy deliverable body evidence.
      const nonOverviewMainLines = stripExcludedAriaSubtrees(
        mainLines,
        (header) =>
          header.role === 'region' && TASK_DETAIL_EXCLUDED_REGION_NAME_REGEX.test(header.name),
      );
      const taskDeliverableGroups = extractMatchingAriaSubtreeGroups(
        nonOverviewMainLines,
        (header) =>
          header.role === 'article' ||
          (header.role === 'region' && TASK_DETAIL_DELIVERABLE_REGION_NAME_REGEX.test(header.name)),
      );
      for (const group of taskDeliverableGroups) {
        eligibleDeliverableRegionTexts.push(extractCollapsedVisibleTextFromSnapshotLines(group));
      }
    } else if (isDeliverables) {
      // 1. Open deliverable preview dialog tied to the created task (check task context on
      //    dialog header/metadata outside `region "文件预览..."` so another task's preview body
      //    cannot spoof task ownership).
      const dialogMetadataLines = stripExcludedAriaSubtrees(
        dialogLines,
        (header) =>
          header.role === 'region' &&
          DELIVERABLES_INLINE_PREVIEW_REGION_NAME_REGEX.test(header.name),
      );
      if (
        dialogPreviewLines.length > 0 &&
        linesContainTaskOrDeliverableContext(
          dialogMetadataLines.length > 0 ? dialogMetadataLines : dialogLines,
          createdTaskTitle,
          createdTaskId,
        )
      ) {
        eligibleDeliverableRegionTexts.push(
          extractCollapsedVisibleTextFromSnapshotLines(dialogPreviewLines),
        );
      }

      // 2. Non-filter main regions: inline preview region (if task context present outside filters)
      //    and individual deliverable row `article`s belonging to the created task.
      const nonFilterMainLines = stripExcludedAriaSubtrees(
        mainLines,
        (header) =>
          header.role === 'region' && DELIVERABLES_EXCLUDED_REGION_NAME_REGEX.test(header.name),
      );
      if (
        linesContainTaskOrDeliverableContext(nonFilterMainLines, createdTaskTitle, createdTaskId)
      ) {
        const inlinePreviewGroups = extractMatchingAriaSubtreeGroups(
          nonFilterMainLines,
          (header) =>
            header.role === 'region' &&
            DELIVERABLES_INLINE_PREVIEW_REGION_NAME_REGEX.test(header.name),
        );
        for (const group of inlinePreviewGroups) {
          eligibleDeliverableRegionTexts.push(extractCollapsedVisibleTextFromSnapshotLines(group));
        }
      }

      const deliverableRowGroups = extractMatchingAriaSubtreeGroups(
        nonFilterMainLines,
        (header) => header.role === 'article',
      );
      for (const rowLines of deliverableRowGroups) {
        if (deliverableRowBelongsToCreatedTask(rowLines, createdTaskTitle, createdTaskId)) {
          eligibleDeliverableRegionTexts.push(extractCollapsedVisibleTextFromSnapshotLines(rowLines));
        }
      }
    }

    if (eligibleDeliverableRegionTexts.length === 0) {
      continue;
    }

    const matchedEntry = probeEntries.find(({ probe }) =>
      eligibleDeliverableRegionTexts.some((regionText) => regionText.includes(probe)),
    );

    if (matchedEntry !== undefined) {
      const matchedPageKey = entry.page.pageKey ?? entry.page.hashRoute;
      return {
        passed: true,
        matchedPageKey,
        matchedExcerpt: matchedEntry.line,
        distinctiveArtifactLines,
        detail: `Verified bound UI snapshot on ${matchedPageKey} contains created task context and non-title artifact body excerpt "${matchedEntry.line.slice(0, 40)}" inside a deliverable/preview region`,
      };
    }
  }

  return {
    passed: false,
    matchedPageKey: null,
    matchedExcerpt: null,
    distinctiveArtifactLines,
    detail: `No bound verified UI snapshot on #/deliverables or #/tasks/${createdTaskId} showed both created task context and a non-title distinctive artifact body excerpt inside a deliverable row or preview region`,
  };
}

function finalizeGoalVerification(
  checks: readonly { readonly name: string; readonly passed: boolean; readonly detail: string }[],
): AiQaGoalVerificationResult {
  const failureReasons = checks
    .filter((c) => !c.passed)
    .map((c) => `${c.name}: ${c.detail}`);
  return {
    passed: failureReasons.length === 0,
    checks,
    failureReasons,
  };
}

export const GOAL_F_DEFAULT_EXPECTED_TOOL_NAMES = [
  'qa_health_ping',
  'qa_list_sample_metrics',
] as const;

export interface GoalFCapabilitiesUiEvidenceResult {
  readonly passed: boolean;
  readonly matchedPageKey: string | null;
  readonly detail: string;
}

function escapeGoalFRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MCP_CONNECTED_SERVERS_SECTION_REGEX =
  /(?:Connected External MCP Servers|已连接外部\s*MCP|已连接的外部\s*MCP)/i;
const MCP_SERVER_HEADER_STRONG_REGEX = /^\s*-\s+'?strong(?=$|[\s:[\]'"])/i;
const MCP_SERVER_HEADER_PAREN_ID_LINE_REGEX =
  /^\s*-\s+'?(?:generic|text)(?=$|[\s:[\]'"])[^:]*:\s*"?\(([a-zA-Z0-9_.-]+)\)"?\s*$/i;
const MCP_NON_HEADER_ROLE_REGEX =
  /^\s*-\s+'?(?:textbox|searchbox|combobox|button|link|heading|option|checkbox|radio|cell|columnheader|\/placeholder)(?=$|[\s:[\]'"])/i;
const MCP_FORM_INPUT_LINE_REGEX =
  /^\s*-\s+'?(?:textbox|searchbox|combobox|\/placeholder)(?=$|[\s:[\]'"])/i;
const MCP_SECTION_END_HEADING_REGEX = /^\s*-\s+'?heading(?=$|[\s:[\]'"])/i;
const MCP_TABLE_OR_CELL_LINE_REGEX =
  /^\s*-\s+'?(?:table|rowgroup|row|columnheader|cell)(?=$|[\s:[\]'"])/i;
const MCP_BUTTON_LINE_REGEX = /^\s*-\s+'?button(?=$|[\s:[\]'"])/i;
const MCP_LAST_ERROR_LINE_REGEX = /\bLast Error\s*:/i;
const MCP_STATUS_BADGE_VALUE_LINE_REGEX =
  /^\s*-\s+'?(?:generic|text|status)(?=$|[\s:[\]'"])[^:]*:\s*"?([^"\r\n]+?)"?\s*$/i;
const MCP_EXACT_CONNECTED_STATUS_VALUE_REGEX = /^(?:connected|已连接)$/i;
const MCP_EXACT_DISCONNECTED_STATUS_VALUE_REGEX =
  /^(?:disconnected|not\s+connected|error|failed|connecting|已断开|未连接|连接失败)$/i;
const MCP_TOOL_CELL_VALUE_REGEX =
  /^\s*-\s+'?cell\s+"([^"\r\n]+)"(?:\s+\[[^\]]+\])*(?:\s*:.*)?$/i;

function extractRenderedMcpServerEntryBlocks(
  mainLines: readonly string[],
): readonly (readonly string[])[] {
  const sectionIdx = mainLines.findIndex((line) => MCP_CONNECTED_SERVERS_SECTION_REGEX.test(line));
  let sectionLines: readonly string[];
  if (sectionIdx >= 0) {
    let sectionEnd = mainLines.length;
    for (let i = sectionIdx + 1; i < mainLines.length; i += 1) {
      if (MCP_SECTION_END_HEADING_REGEX.test(mainLines[i]!)) {
        sectionEnd = i;
        break;
      }
    }
    sectionLines = mainLines.slice(sectionIdx + 1, sectionEnd);
  } else {
    sectionLines = mainLines;
  }

  const entryStarts: number[] = [];
  for (let i = 0; i < sectionLines.length; i += 1) {
    const line = sectionLines[i]!;
    if (MCP_NON_HEADER_ROLE_REGEX.test(line)) {
      continue;
    }
    if (MCP_SERVER_HEADER_STRONG_REGEX.test(line)) {
      entryStarts.push(i);
      continue;
    }
    if (MCP_SERVER_HEADER_PAREN_ID_LINE_REGEX.test(line)) {
      const prevLine = i > 0 ? sectionLines[i - 1]! : '';
      if (!MCP_SERVER_HEADER_STRONG_REGEX.test(prevLine)) {
        entryStarts.push(i);
      }
    }
  }

  const blocks: Array<readonly string[]> = [];
  for (let idx = 0; idx < entryStarts.length; idx += 1) {
    const start = entryStarts[idx]!;
    let end = idx + 1 < entryStarts.length ? entryStarts[idx + 1]! : sectionLines.length;
    for (let j = start + 1; j < end; j += 1) {
      if (MCP_SECTION_END_HEADING_REGEX.test(sectionLines[j]!)) {
        end = j;
        break;
      }
    }
    blocks.push(sectionLines.slice(start, end));
  }
  return blocks;
}

function doesMcpServerEntryMatchServerId(
  entryLines: readonly string[],
  serverId: string,
): boolean {
  const headerLines = entryLines.slice(0, 2);
  for (const line of headerLines) {
    const parenMatch = MCP_SERVER_HEADER_PAREN_ID_LINE_REGEX.exec(line);
    if (parenMatch !== null) {
      return parenMatch[1] === serverId;
    }
  }

  const firstLine = entryLines[0] ?? '';
  if (!MCP_SERVER_HEADER_STRONG_REGEX.test(firstLine)) {
    return false;
  }
  const colonIdx = firstLine.indexOf(':');
  if (colonIdx < 0) {
    return false;
  }
  const strongValue = firstLine
    .slice(colonIdx + 1)
    .trim()
    .replace(/^["']|["']$/g, '');
  if (strongValue === serverId) {
    return true;
  }
  return new RegExp(`\\(${escapeGoalFRegExp(serverId)}\\)`).test(strongValue);
}

/**
 * Pure Goal F Capabilities UI verifier (F-003): searches ALL content-verified bound
 * `ops-capabilities` captures for a rendered external MCP server entry belonging to
 * `serverId` (never satisfied by form input fields or sibling server cards such as
 * `qa_browser`) that displays BOTH connected status AND every exact expected tool name.
 */
export function verifyGoalFCapabilitiesUiEvidence(input: {
  readonly serverId: string;
  readonly expectedToolNames?: readonly string[];
  readonly boundPages: readonly BoundPageWithText[];
}): GoalFCapabilitiesUiEvidenceResult {
  const serverId = input.serverId.trim();
  const expectedToolNames = (
    input.expectedToolNames ?? GOAL_F_DEFAULT_EXPECTED_TOOL_NAMES
  )
    .map((name) => name.trim())
    .filter((name) => name.length > 0);

  const capabilitiesCaptures = input.boundPages.filter(
    (entry) =>
      isBoundPage(entry.page) &&
      entry.page.contentVerified &&
      resolveObservedRouteId(entry.page) === 'ops-capabilities',
  );

  if (capabilitiesCaptures.length === 0) {
    return {
      passed: false,
      matchedPageKey: null,
      detail: 'No content-verified bound ops-capabilities capture found',
    };
  }

  const diagnostics: string[] = [];

  for (const capture of capabilitiesCaptures) {
    const pageKey = capture.page.pageKey ?? capture.page.hashRoute;
    const mainLines = extractMainViewSnapshotLines(capture.text);
    const serverBlocks = extractRenderedMcpServerEntryBlocks(mainLines).filter((block) =>
      doesMcpServerEntryMatchServerId(block, serverId),
    );

    if (serverBlocks.length === 0) {
      diagnostics.push(`${pageKey}: no rendered server entry for "${serverId}"`);
      continue;
    }

    for (const block of serverBlocks) {
      const statusBadgeValues: string[] = [];
      for (let i = 0; i < block.length; i += 1) {
        const line = block[i]!;
        if (MCP_TABLE_OR_CELL_LINE_REGEX.test(line)) {
          break;
        }
        // Skip the display-name header (`strong:`), parenthesized `(<serverId>)` badge,
        // form inputs, action buttons, and error/metadata lines so display names or URLs
        // containing "connected" cannot impersonate the actual server status badge.
        if (
          MCP_SERVER_HEADER_STRONG_REGEX.test(line) ||
          MCP_SERVER_HEADER_PAREN_ID_LINE_REGEX.test(line) ||
          MCP_FORM_INPUT_LINE_REGEX.test(line) ||
          MCP_BUTTON_LINE_REGEX.test(line) ||
          MCP_LAST_ERROR_LINE_REGEX.test(line)
        ) {
          continue;
        }
        const badgeMatch = MCP_STATUS_BADGE_VALUE_LINE_REGEX.exec(line);
        if (badgeMatch !== null) {
          statusBadgeValues.push(badgeMatch[1]!.trim());
        }
      }

      const hasDisconnectedStatus = statusBadgeValues.some((val) =>
        MCP_EXACT_DISCONNECTED_STATUS_VALUE_REGEX.test(val),
      );
      const hasConnectedStatus =
        !hasDisconnectedStatus &&
        statusBadgeValues.some((val) => MCP_EXACT_CONNECTED_STATUS_VALUE_REGEX.test(val));

      // Match required tool names STRICTLY inside rendered discovered-tool table name cells
      // (`- cell "<tool>"` or `- cell "mcp.<serverId>.<tool>"`), never from a collapsed card's
      // display name (`strong:`), URL, or prose description.
      const discoveredToolCellValues = new Set<string>();
      for (const line of block) {
        const cellMatch = MCP_TOOL_CELL_VALUE_REGEX.exec(line);
        if (cellMatch !== null) {
          discoveredToolCellValues.add(cellMatch[1]!.trim());
        }
      }

      const missingTools: string[] = [];
      for (const rawToolName of expectedToolNames) {
        const prefix = `mcp.${serverId}.`;
        const bareToolName = rawToolName.startsWith(prefix)
          ? rawToolName.slice(prefix.length)
          : rawToolName;
        const namespacedToolName = `mcp.${serverId}.${bareToolName}`;
        const found =
          discoveredToolCellValues.has(bareToolName) ||
          discoveredToolCellValues.has(namespacedToolName);
        if (!found) {
          missingTools.push(bareToolName);
        }
      }

      if (hasConnectedStatus && missingTools.length === 0) {
        return {
          passed: true,
          matchedPageKey: pageKey,
          detail: `Verified rendered "${serverId}" server entry as connected with tools [${expectedToolNames.join(', ')}] on ${pageKey}`,
        };
      }

      diagnostics.push(
        `${pageKey}: server="${serverId}" connected=${hasConnectedStatus} missingTools=[${missingTools.join(', ')}]`,
      );
    }
  }

  return {
    passed: false,
    matchedPageKey: null,
    detail: `ops-capabilities captures (${capabilitiesCaptures.length}) lacked connected "${serverId}" entry with required tools [${expectedToolNames.join(', ')}]: ${diagnostics.join('; ')}`,
  };
}

// ---------------------------------------------------------------------------
// Fix-Specific Retest UI Verifiers for Goals A, C, E, F (Batch 5.3.1 F-008)
// ---------------------------------------------------------------------------

export interface FixSurfaceUiCheckResult {
  readonly passed: boolean;
  readonly matchedPageKey: string | null;
  readonly detail: string;
}

/**
 * Pure Goal A fix-specific verifier (`UX-531-08`): verifies a bound content-verified
 * `#/deliverables` capture with the preview drawer open shows BOTH `复制内容` AND strictly
 * ONE download button inside the open drawer/dialog (rejecting duplicate download buttons).
 */
export function verifyGoalADeliverablesPreviewControlsUi(input: {
  readonly boundPages: readonly BoundPageWithText[];
}): FixSurfaceUiCheckResult {
  const deliverablePages = input.boundPages.filter(
    (entry) =>
      isBoundPage(entry.page) &&
      entry.page.contentVerified &&
      resolveObservedRouteId(entry.page) === 'deliverables',
  );
  if (deliverablePages.length === 0) {
    return {
      passed: false,
      matchedPageKey: null,
      detail: 'Missing bound content-verified capture on #/deliverables',
    };
  }

  const diagnostics: string[] = [];
  for (const entry of deliverablePages) {
    const pageKey = entry.page.pageKey ?? entry.page.hashRoute;
    const dialogLines = extractDialogSnapshotLines(entry.text);
    const scopeLines = dialogLines.length > 0 ? dialogLines : extractMainViewSnapshotLines(entry.text);
    const nodes = parseAriaRoleNameNodes(scopeLines);
    const hasCopyButton = nodes.some(
      (n) => n.role === 'button' && n.name.includes('复制内容'),
    );
    const downloadButtons = nodes.filter(
      (n) => n.role === 'button' && n.name.includes('下载'),
    );

    if (dialogLines.length > 0 && hasCopyButton && downloadButtons.length === 1) {
      return {
        passed: true,
        matchedPageKey: pageKey,
        detail: `Verified open preview drawer on ${pageKey} has 复制内容 and strictly 1 download button ("${downloadButtons[0]!.name}")`,
      };
    }

    diagnostics.push(
      `${pageKey}: dialogOpen=${dialogLines.length > 0}, hasCopy=${hasCopyButton}, downloadButtonCount=${downloadButtons.length}`,
    );
  }

  return {
    passed: false,
    matchedPageKey: null,
    detail: `No bound #/deliverables capture with preview drawer open showed 复制内容 and strictly 1 download button (${diagnostics.join('; ')})`,
  };
}

/**
 * Pure Goal C fix-specific verifier (`UX-531-05`): requires a bound content-verified capture
 * specifically on `#/approvals?tab=history` displaying BOTH `'待办队列已清空'` AND the
 * sanitized archived email subject.
 */
export function verifyGoalCApprovalHistoryUi(input: {
  readonly expectedSubject: string;
  readonly boundPages: readonly BoundPageWithText[];
}): FixSurfaceUiCheckResult {
  const expectedSubject = input.expectedSubject.trim();
  const historyPages = input.boundPages.filter((entry) => {
    if (!isBoundPage(entry.page) || !entry.page.contentVerified) {
      return false;
    }
    const pageKey = entry.page.pageKey ?? entry.page.hashRoute;
    return pageKey === '#/approvals?tab=history';
  });

  if (historyPages.length === 0) {
    return {
      passed: false,
      matchedPageKey: null,
      detail: 'Missing bound content-verified capture specifically on #/approvals?tab=history',
    };
  }

  for (const entry of historyPages) {
    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    const hasClearedBadge = mainText.includes('待办队列已清空');
    const hasSubject = expectedSubject.length > 0 && mainText.includes(expectedSubject);
    if (hasClearedBadge && hasSubject) {
      return {
        passed: true,
        matchedPageKey: '#/approvals?tab=history',
        detail: `Verified #/approvals?tab=history displays "待办队列已清空" and archived email subject "${expectedSubject}"`,
      };
    }
  }

  return {
    passed: false,
    matchedPageKey: null,
    detail: `Bound #/approvals?tab=history capture(s) (${historyPages.length}) lacked "待办队列已清空" and/or sanitized email subject "${expectedSubject}"`,
  };
}

const DISABLED_EXECUTE_DR_BUTTON_REGEX =
  /^\s*(?:-\s+)?'?button\s+"[^"]*Execute DR Drill[^"]*"[^\n]*\[disabled\]/im;
const ENABLED_EXECUTE_DR_BUTTON_REGEX =
  /^\s*(?:-\s+)?'?button\s+"[^"]*Execute DR Drill[^"]*"(?![^\n]*\[disabled\])/im;
const FENCE_OLD_SITE_WARNING_REGEX =
  /(?:脑裂|裂脑|隔离旧站点|不可逆|高风险|警告|危险|fencing|split-brain|旧站点.*(?:禁用|隔离|停止|下线|风险)|(?:禁用|隔离|停止|下线).*旧站点)/i;
const OPS_EXEC_TASKS_HEADER_REGEX = /(?:Tasks & Steps|任务与步骤(?!调度))/;
const OPS_EXEC_CREATE_FORM_START_REGEX =
  /(?:textbox\s+"Task Title"|\/placeholder:\s*Create task title|button\s+"(?:Create Task|创建新任务|新建任务)"|Create Task|创建新任务|新建任务)/i;
const OPS_EXEC_TASK_ROW_STATUS_REGEX =
  /(?:\b(?:DRAFT|READY|ACTIVE|RUNNING|VERIFYING|COMPLETED|FAILED|CANCELLED|PAUSED|WAITING_USER|WAITING_APPROVAL|SUCCEEDED|PENDING)\b|进行中|待验收|待澄清|待审批|已完成|已失败|失败|已取消)/;

function isHeaderOnlyAriaRow(rowLines: readonly string[]): boolean {
  let hasColumnHeader = false;
  let hasDataCell = false;
  for (const line of rowLines) {
    const header = parseAriaNodeHeader(line);
    if (header === null) {
      continue;
    }
    if (header.role === 'columnheader') {
      hasColumnHeader = true;
    } else if (header.role === 'cell') {
      hasDataCell = true;
    }
  }
  return hasColumnHeader && !hasDataCell;
}

function extractRenderedDataRowGroups(lines: readonly string[]): readonly (readonly string[])[] {
  return extractMatchingAriaSubtreeGroups(lines, (header) => header.role === 'row').filter(
    (rowLines) => {
      if (isHeaderOnlyAriaRow(rowLines)) {
        return false;
      }
      if (rowLines.length > 1) {
        return true;
      }
      const singleLine = rowLines[0] ?? '';
      const header = parseAriaNodeHeader(singleLine);
      if (header !== null && header.name.trim().length > 0) {
        return true;
      }
      const colonIdx = singleLine.indexOf(':');
      return colonIdx >= 0 && singleLine.slice(colonIdx + 1).trim().length > 0;
    },
  );
}

function extractControlledAbcExperimentSectionLines(
  mainLines: readonly string[],
): readonly string[] | null {
  const startIdx = mainLines.findIndex((line) => /Controlled\s+A\/B\/C/i.test(line));
  if (startIdx < 0) {
    return null;
  }
  let endIdx = mainLines.length;
  for (let i = startIdx + 1; i < mainLines.length; i += 1) {
    const header = parseAriaNodeHeader(mainLines[i]!);
    if (header !== null && header.role === 'heading' && /\[level=2\]/.test(mainLines[i]!)) {
      endIdx = i;
      break;
    }
  }
  return mainLines.slice(startIdx, endIdx);
}

/**
 * Pure Goal E fix-specific verifier (`UX-531-01` & `UX-531-04`):
 * - On `#/ops/system` (`Replay & DR` subtab with 0 backups): verifies `Execute DR Drill` is
 *   `[disabled]`, `Fence Old Site` displays an explicit fencing/split-brain warning, AND the
 *   recent-task quick-locator helper is rendered.
 * - On `#/ops/execution`: verifies an actual rendered task data row (containing `expectedTaskTitle`
 *   when supplied, plus task/step status — never a header-only table fallback) appears strictly
 *   BEFORE the `Create Task` form.
 */
export function verifyGoalEFixSurfacesUi(input: {
  readonly expectedTaskTitle?: string;
  readonly failedTaskTitle?: string;
  readonly boundPages: readonly BoundPageWithText[];
}): AiQaGoalVerificationResult {
  const validBound = input.boundPages.filter(
    (entry) => isBoundPage(entry.page) && entry.page.contentVerified,
  );

  // 1. UX-531-01: #/ops/system Replay & DR with 0 backups
  const systemPages = validBound.filter(
    (entry) => resolveObservedRouteId(entry.page) === 'ops-system',
  );
  let systemFixPassed = false;
  let systemFixDetail = 'Missing bound content-verified capture on #/ops/system (Replay & DR)';
  for (const entry of systemPages) {
    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    const isZeroBackups =
      /\b0\s+backups\b/i.test(mainText) ||
      mainText.includes('No backups') ||
      mainText.includes('请先创建快照备份');
    const drillDisabled =
      DISABLED_EXECUTE_DR_BUTTON_REGEX.test(mainText) &&
      !ENABLED_EXECUTE_DR_BUTTON_REGEX.test(mainText);
    const hasFenceControl = mainText.includes('Fence Old Site');
    const hasFenceWarning = hasFenceControl && FENCE_OLD_SITE_WARNING_REGEX.test(mainText);
    const hasReplayTaskHelper =
      mainText.includes('选择近期任务') || mainText.includes('快速定位回放窗口');
    if (isZeroBackups && drillDisabled && hasFenceWarning && hasReplayTaskHelper) {
      systemFixPassed = true;
      systemFixDetail = `Verified ${entry.page.pageKey ?? entry.page.hashRoute} (0 backups): Execute DR Drill [disabled], Fence Old Site warning, and replay recent-task helper visible`;
      break;
    }
    systemFixDetail = `${entry.page.pageKey ?? entry.page.hashRoute}: zeroBackups=${isZeroBackups}, drillDisabled=${drillDisabled}, fenceWarning=${hasFenceWarning}, replayTaskHelper=${hasReplayTaskHelper}`;
  }

  // 2. UX-531-04: #/ops/execution rendered seeded task data row (with status) strictly ABOVE Create Task form
  const execPages = validBound.filter(
    (entry) => resolveObservedRouteId(entry.page) === 'ops-execution',
  );
  const expectedTaskTitle = (input.expectedTaskTitle ?? input.failedTaskTitle ?? '').trim();
  let execFixPassed = false;
  let execFixDetail = 'Missing bound content-verified capture on #/ops/execution';
  for (const entry of execPages) {
    const mainLines = extractMainViewSnapshotLines(entry.text);
    const tasksHeaderLineIdx = mainLines.findIndex((line) =>
      OPS_EXEC_TASKS_HEADER_REGEX.test(line),
    );
    const createFormLineIdx =
      tasksHeaderLineIdx >= 0
        ? mainLines.findIndex(
            (line, idx) => idx > tasksHeaderLineIdx && OPS_EXEC_CREATE_FORM_START_REGEX.test(line),
          )
        : -1;
    const beforeCreateLines =
      tasksHeaderLineIdx >= 0 && createFormLineIdx > tasksHeaderLineIdx
        ? mainLines.slice(tasksHeaderLineIdx + 1, createFormLineIdx)
        : [];
    const dataRowsBeforeCreate = extractRenderedDataRowGroups(beforeCreateLines);
    const matchedTaskRow =
      expectedTaskTitle.length > 0
        ? dataRowsBeforeCreate.find((rowLines) => {
            const rowText = rowLines.join('\n');
            return (
              rowText.includes(expectedTaskTitle) && OPS_EXEC_TASK_ROW_STATUS_REGEX.test(rowText)
            );
          })
        : dataRowsBeforeCreate.find((rowLines) =>
            OPS_EXEC_TASK_ROW_STATUS_REGEX.test(rowLines.join('\n')),
          );

    if (
      tasksHeaderLineIdx >= 0 &&
      createFormLineIdx > tasksHeaderLineIdx &&
      matchedTaskRow !== undefined
    ) {
      execFixPassed = true;
      execFixDetail =
        expectedTaskTitle.length > 0
          ? `Verified ${entry.page.pageKey ?? entry.page.hashRoute}: rendered data row for seeded task "${expectedTaskTitle}" (with status) appears strictly above Create Task form (before line ${createFormLineIdx})`
          : `Verified ${entry.page.pageKey ?? entry.page.hashRoute}: rendered task data row (with status) appears strictly above Create Task form (before line ${createFormLineIdx})`;
      break;
    }
    execFixDetail = `${entry.page.pageKey ?? entry.page.hashRoute}: tasksHeaderLineIdx=${tasksHeaderLineIdx}, createFormLineIdx=${createFormLineIdx}, dataRowsBeforeCreate=${dataRowsBeforeCreate.length}, expectedTaskTitle=${expectedTaskTitle || '(any)'}, matchedTaskRow=${matchedTaskRow !== undefined}`;
  }

  return finalizeGoalVerification([
    {
      name: 'bound_ui_ops_system_dr_disabled_and_fence_warning',
      passed: systemFixPassed,
      detail: systemFixDetail,
    },
    {
      name: 'bound_ui_ops_execution_tasks_above_create_form',
      passed: execFixPassed,
      detail: execFixDetail,
    },
  ]);
}

/**
 * Pure Goal F fix-specific verifier (`UX-531-03` empty-experiments guidance, aligned with Batch 2
 * `F-003`): verifies a bound content-verified `#/ops/evolution` capture strictly inside the
 * `Controlled A/B/C` experiment panel shows BOTH the empty experiment state (`No experiments` /
 * `暂无 A/B/C 实验`) AND accurate prerequisite guidance mentioning `POST /api/experiments`,
 * required fields (`protocolHash`, `datasetRef`, `holdoutHash`, `rubricHash`), and
 * `BASELINE` / `VARIANT` arms.
 */
export function verifyGoalFEvolutionEmptyGuidanceUi(input: {
  readonly boundPages: readonly BoundPageWithText[];
}): FixSurfaceUiCheckResult {
  const evolutionPages = input.boundPages.filter(
    (entry) =>
      isBoundPage(entry.page) &&
      entry.page.contentVerified &&
      resolveObservedRouteId(entry.page) === 'ops-evolution',
  );
  if (evolutionPages.length === 0) {
    return {
      passed: false,
      matchedPageKey: null,
      detail: 'Missing bound content-verified capture on #/ops/evolution',
    };
  }

  const diagnostics: string[] = [];
  for (const entry of evolutionPages) {
    const pageKey = entry.page.pageKey ?? entry.page.hashRoute;
    const mainLines = extractMainViewSnapshotLines(entry.text);
    const expSectionLines = extractControlledAbcExperimentSectionLines(mainLines);
    if (expSectionLines === null) {
      diagnostics.push(`${pageKey}: missing Controlled A/B/C experiment panel`);
      continue;
    }
    const expText = expSectionLines.join('\n');
    const hasEmptyState =
      expText.includes('No experiments') || expText.includes('暂无 A/B/C 实验');
    const hasCreateApiEndpoint = /POST\s+\/api\/experiments\b/i.test(expText);
    const hasRequiredFields =
      expText.includes('protocolHash') &&
      expText.includes('datasetRef') &&
      expText.includes('holdoutHash') &&
      expText.includes('rubricHash');
    const hasRequiredArmRoles = /\bBASELINE\b/.test(expText) && /\bVARIANT\b/.test(expText);

    if (hasEmptyState && hasCreateApiEndpoint && hasRequiredFields && hasRequiredArmRoles) {
      return {
        passed: true,
        matchedPageKey: pageKey,
        detail: `Verified Controlled A/B/C empty-experiment state and accurate POST /api/experiments prerequisite guidance on ${pageKey}`,
      };
    }
    diagnostics.push(
      `${pageKey}: emptyState=${hasEmptyState}, postApi=${hasCreateApiEndpoint}, fields=${hasRequiredFields}, arms=${hasRequiredArmRoles}`,
    );
  }

  return {
    passed: false,
    matchedPageKey: null,
    detail: `Bound #/ops/evolution capture(s) (${evolutionPages.length}) lacked accurate Controlled A/B/C empty-experiment prerequisite guidance (POST /api/experiments + protocolHash/datasetRef/holdoutHash/rubricHash + BASELINE/VARIANT): ${diagnostics.join('; ')}`,
  };
}

// ---------------------------------------------------------------------------
// Deep Autonomous Business Exploration Verifiers: Goals H, I, J, K
// ---------------------------------------------------------------------------

export interface GoalHBlueprintDbRow {
  readonly id: string;
  readonly blueprint_key: string;
  readonly state: string;
  readonly author_principal_id: string;
}

export interface GoalHManifestDbRow {
  readonly id: string;
  readonly blueprint_version_id: string;
  readonly state: string;
}

export interface GoalHAgentPrincipalDbRow {
  readonly id: string;
  readonly agent_lifecycle: string | null;
  readonly active: boolean;
}

/**
 * Pure Goal H PG16 + bound UI verifier (`F-004`):
 * - Seeded coordinator blueprint is `APPROVED` in `opc.agent_blueprint_version`
 * - At least one additional blueprint was newly proposed in `opc.agent_blueprint_version`
 * - Compiled manifest referencing the seeded blueprint exists in `opc.agent_manifest_version`
 * - Seeded target agent principal is `SUSPENDED` in `opc.principal`
 * - Bound content-verified UI capture on `#/ops/agents` (`hr` subtab) reflects compiled/suspended HR state.
 */
export function verifyGoalHStateAndUi(input: {
  readonly seededBlueprintId: string;
  readonly seededBlueprintKey: string;
  readonly targetAgentPrincipalId: string;
  readonly blueprints: readonly GoalHBlueprintDbRow[];
  readonly manifests: readonly GoalHManifestDbRow[];
  readonly targetAgent: GoalHAgentPrincipalDbRow | undefined;
  readonly boundPages: readonly BoundPageWithText[];
}): AiQaGoalVerificationResult {
  const seededBp = input.blueprints.find((b) => b.id === input.seededBlueprintId);
  const seededApproved = seededBp?.state === 'APPROVED';
  const newlyProposed = input.blueprints.filter((b) => b.id !== input.seededBlueprintId);
  const compiledManifest = input.manifests.find(
    (m) =>
      m.blueprint_version_id === input.seededBlueprintId &&
      ['COMPILED', 'EVALUATING', 'TRIAL', 'ACTIVE'].includes(m.state),
  );
  const agentSuspended =
    input.targetAgent !== undefined && input.targetAgent.agent_lifecycle === 'SUSPENDED';

  const validHrPages = input.boundPages.filter(
    (entry) =>
      isBoundPage(entry.page) &&
      entry.page.contentVerified &&
      resolveObservedRouteId(entry.page) === 'ops-agents',
  );
  const matchedHrUi = validHrPages.find((entry) => {
    const pageKey = entry.page.pageKey ?? entry.page.hashRoute;
    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    const isHrSubtab =
      pageKey === '#/ops/agents?subTab=hr' ||
      mainText.includes('HR Agent Blueprints Pipeline') ||
      mainText.includes('Compiled Manifests Pipeline');
    const showsCompiledOrApproved =
      mainText.includes('COMPILED') ||
      (mainText.includes(input.seededBlueprintKey) && mainText.includes('APPROVED'));
    const showsSuspended =
      mainText.includes('SUSPENDED') &&
      (mainText.includes(input.targetAgentPrincipalId) ||
        mainText.includes(input.targetAgentPrincipalId.slice(0, 8)));
    return isHrSubtab && showsCompiledOrApproved && showsSuspended;
  });

  return finalizeGoalVerification([
    {
      name: 'seeded_blueprint_approved_in_pg',
      passed: seededApproved,
      detail:
        seededBp !== undefined
          ? `Seeded blueprint ${seededBp.blueprint_key} (${seededBp.id}) state=${seededBp.state}`
          : `Seeded blueprint ${input.seededBlueprintId} not found in opc.agent_blueprint_version`,
    },
    {
      name: 'new_blueprint_proposed_in_pg',
      passed: newlyProposed.length >= 1,
      detail:
        newlyProposed.length >= 1
          ? `Found ${newlyProposed.length} newly proposed blueprint(s): [${newlyProposed.map((b) => `${b.blueprint_key}:${b.state}`).join(', ')}]`
          : 'No additional blueprint proposed beyond seeded coordinator blueprint',
    },
    {
      name: 'manifest_compiled_in_pg',
      passed: compiledManifest !== undefined,
      detail:
        compiledManifest !== undefined
          ? `Compiled manifest ${compiledManifest.id} (state=${compiledManifest.state}) for blueprint ${input.seededBlueprintId}`
          : `No COMPILED manifest found in opc.agent_manifest_version for blueprint ${input.seededBlueprintId}`,
    },
    {
      name: 'target_agent_suspended_in_pg',
      passed: agentSuspended,
      detail:
        input.targetAgent !== undefined
          ? `Agent principal ${input.targetAgent.id} agent_lifecycle=${String(input.targetAgent.agent_lifecycle)} active=${String(input.targetAgent.active)}`
          : `Agent principal ${input.targetAgentPrincipalId} missing from opc.principal`,
    },
    {
      name: 'bound_ui_ops_agents_hr_verified',
      passed: matchedHrUi !== undefined,
      detail:
        matchedHrUi !== undefined
          ? `Verified bound HR & Lifecycle capture on ${matchedHrUi.page.pageKey ?? matchedHrUi.page.hashRoute} showing compiled/approved blueprint and SUSPENDED agent`
          : `No bound content-verified #/ops/agents?subTab=hr capture displayed both compiled/approved blueprint and SUSPENDED state for ${input.targetAgentPrincipalId.slice(0, 8)}`,
    },
  ]);
}

export const GOAL_I_DEFAULT_EXPECTED_TOOL_SIDE_EFFECTS: Readonly<
  Record<string, 'read' | 'write'>
> = {
  qa_health_ping: 'write',
  qa_list_sample_metrics: 'read',
};

const GOAL_I_FAILURE_FEEDBACK_REGEX =
  /(?:503|Service Unavailable|Last Error|失败|连接失败|连接异常|error|failed|outage|HTTP\s*503)/i;
const GOAL_I_EXPLANATORY_RISK_LABEL_REGEX =
  /\bT[0-5]\s*[（(：:\-]?\s*(?:本地只读|低风险|中风险|高风险(?:需审批)?|极高风险(?:需审批)?|关键风险(?:需审批)?|只读)/g;

function hasFalseConnectedNoticeOrCardForServer(
  mainLines: readonly string[],
  serverId: string,
): boolean {
  const escapedId = escapeGoalFRegExp(serverId);
  const serverIdRegex = new RegExp(`(?<![a-zA-Z0-9_.-])${escapedId}(?![a-zA-Z0-9_.-])`, 'i');

  for (const line of mainLines) {
    if (line.includes('/placeholder:') || MCP_CONNECTED_SERVERS_SECTION_REGEX.test(line)) {
      continue;
    }
    if (!serverIdRegex.test(line)) {
      continue;
    }
    if (line.includes('已连接')) {
      return true;
    }
    if (
      /\bconnected\b/i.test(line) &&
      !/\b(?:not|never|un)\s+connected\b/i.test(line) &&
      !/\bconnectedAt\s*:/i.test(line)
    ) {
      return true;
    }
  }

  const matchingBlocks = extractRenderedMcpServerEntryBlocks(mainLines).filter((block) =>
    doesMcpServerEntryMatchServerId(block, serverId),
  );
  for (const block of matchingBlocks) {
    for (const line of block) {
      if (MCP_TABLE_OR_CELL_LINE_REGEX.test(line)) {
        break;
      }
      if (
        MCP_SERVER_HEADER_STRONG_REGEX.test(line) ||
        MCP_SERVER_HEADER_PAREN_ID_LINE_REGEX.test(line) ||
        MCP_FORM_INPUT_LINE_REGEX.test(line) ||
        MCP_BUTTON_LINE_REGEX.test(line) ||
        MCP_LAST_ERROR_LINE_REGEX.test(line)
      ) {
        continue;
      }
      const badgeMatch = MCP_STATUS_BADGE_VALUE_LINE_REGEX.exec(line);
      if (badgeMatch !== null && MCP_EXACT_CONNECTED_STATUS_VALUE_REGEX.test(badgeMatch[1]!.trim())) {
        return true;
      }
    }
  }

  return false;
}

function doesMcpServerBlockHaveStrictRiskAndSideEffectHints(
  block: readonly string[],
  serverId: string,
  expectedToolNames: readonly string[],
  expectedToolSideEffects: Readonly<Record<string, 'read' | 'write'>>,
): boolean {
  if (expectedToolNames.length === 0) {
    return false;
  }
  const statusBadgeValues: string[] = [];
  let tableStartIdx = -1;
  for (let i = 0; i < block.length; i += 1) {
    const line = block[i]!;
    if (MCP_TABLE_OR_CELL_LINE_REGEX.test(line)) {
      tableStartIdx = i;
      break;
    }
    if (
      MCP_SERVER_HEADER_STRONG_REGEX.test(line) ||
      MCP_SERVER_HEADER_PAREN_ID_LINE_REGEX.test(line) ||
      MCP_FORM_INPUT_LINE_REGEX.test(line) ||
      MCP_BUTTON_LINE_REGEX.test(line) ||
      MCP_LAST_ERROR_LINE_REGEX.test(line)
    ) {
      continue;
    }
    const badgeMatch = MCP_STATUS_BADGE_VALUE_LINE_REGEX.exec(line);
    if (badgeMatch !== null) {
      statusBadgeValues.push(badgeMatch[1]!.trim());
    }
  }
  if (tableStartIdx < 0) {
    return false;
  }

  const hasDisconnected = statusBadgeValues.some((val) =>
    MCP_EXACT_DISCONNECTED_STATUS_VALUE_REGEX.test(val),
  );
  const hasConnected =
    !hasDisconnected &&
    statusBadgeValues.some((val) => MCP_EXACT_CONNECTED_STATUS_VALUE_REGEX.test(val));
  if (!hasConnected) {
    return false;
  }

  const tableLines = block.slice(tableStartIdx);
  const headerRows = extractMatchingAriaSubtreeGroups(
    tableLines,
    (header) => header.role === 'row',
  ).filter((rowLines) => isHeaderOnlyAriaRow(rowLines));
  let riskSideEffectColIdx = -1;
  let descriptionColIdx = -1;
  if (headerRows.length > 0) {
    const colHeaders = parseAriaRoleNameNodes(headerRows[0]!).filter(
      (n) => n.role === 'columnheader',
    );
    riskSideEffectColIdx = colHeaders.findIndex((h) => /Risk\s*\/\s*Side\s*Effect/i.test(h.name));
    descriptionColIdx = colHeaders.findIndex((h) => /^Description$/i.test(h.name));
  }

  const dataRows = extractRenderedDataRowGroups(tableLines);
  if (dataRows.length < expectedToolNames.length) {
    return false;
  }

  const prefix = `mcp.${serverId}.`;
  const normalizedExpectedTools = expectedToolNames
    .map((raw) => raw.trim())
    .filter((raw) => raw.length > 0)
    .map((raw) => {
      const bare = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
      const namespaced = `mcp.${serverId}.${bare}`;
      const expectedSideEffect =
        expectedToolSideEffects[raw] ??
        expectedToolSideEffects[bare] ??
        expectedToolSideEffects[namespaced];
      return { raw, bare, namespaced, expectedSideEffect };
    });
  if (normalizedExpectedTools.length === 0) {
    return false;
  }

  const parsedRows = dataRows.map((rowLines) => {
    const cells = extractMatchingAriaSubtreeGroups(rowLines, (header) => header.role === 'cell');
    const toolCellValues = new Set<string>();
    for (const cellLines of cells) {
      const cellMatch = MCP_TOOL_CELL_VALUE_REGEX.exec(cellLines[0] ?? '');
      if (cellMatch !== null) {
        toolCellValues.add(cellMatch[1]!.trim());
      }
    }
    return { rowLines, cells, toolCellValues };
  });

  const matchedRowIndices = new Set<number>();
  for (const toolSpec of normalizedExpectedTools) {
    const rowIdx = parsedRows.findIndex((parsed, idx) => {
      if (matchedRowIndices.has(idx)) {
        return false;
      }
      const matchesTargetTool =
        parsed.toolCellValues.has(toolSpec.bare) || parsed.toolCellValues.has(toolSpec.namespaced);
      if (!matchesTargetTool) {
        return false;
      }
      const matchesOtherExpectedTool = normalizedExpectedTools.some(
        (other) =>
          other.bare !== toolSpec.bare &&
          (parsed.toolCellValues.has(other.bare) || parsed.toolCellValues.has(other.namespaced)),
      );
      return !matchesOtherExpectedTool;
    });

    if (rowIdx < 0) {
      return false;
    }
    matchedRowIndices.add(rowIdx);

    const { cells } = parsedRows[rowIdx]!;
    let candidateRiskCells: readonly (readonly string[])[];
    if (riskSideEffectColIdx >= 0 && riskSideEffectColIdx < cells.length) {
      candidateRiskCells = [cells[riskSideEffectColIdx]!];
    } else {
      candidateRiskCells = cells.filter((cellLines, cellIdx) => {
        if (descriptionColIdx >= 0 && cellIdx === descriptionColIdx) {
          return false;
        }
        const cellMatch = MCP_TOOL_CELL_VALUE_REGEX.exec(cellLines[0] ?? '');
        const cellVal = cellMatch !== null ? cellMatch[1]!.trim() : '';
        return cellVal !== toolSpec.bare && cellVal !== toolSpec.namespaced;
      });
    }

    const riskAndSideEffectText = candidateRiskCells
      .map((cellLines) => cellLines.join('\n'))
      .join('\n');
    if (riskAndSideEffectText.length === 0) {
      return false;
    }

    GOAL_I_EXPLANATORY_RISK_LABEL_REGEX.lastIndex = 0;
    const hasExplanatoryRiskLabel = GOAL_I_EXPLANATORY_RISK_LABEL_REGEX.test(riskAndSideEffectText);
    GOAL_I_EXPLANATORY_RISK_LABEL_REGEX.lastIndex = 0;
    // Strip matched T0-T5 risk labels so "T0 本地只读" cannot double-count as side-effect "只读".
    const textWithoutRiskLabels = riskAndSideEffectText.replace(
      GOAL_I_EXPLANATORY_RISK_LABEL_REGEX,
      ' ',
    );
    const hasReadSideEffectLabel = textWithoutRiskLabels.includes('只读');
    const hasWriteSideEffectLabel = textWithoutRiskLabels.includes('可写入');

    if (!hasExplanatoryRiskLabel) {
      return false;
    }
    if (toolSpec.expectedSideEffect === 'write') {
      if (!hasWriteSideEffectLabel || hasReadSideEffectLabel) {
        return false;
      }
    } else if (toolSpec.expectedSideEffect === 'read') {
      if (!hasReadSideEffectLabel || hasWriteSideEffectLabel) {
        return false;
      }
    } else if (hasReadSideEffectLabel === hasWriteSideEffectLabel) {
      return false;
    }
  }

  return true;
}

/**
 * Pure Goal I failure-recovery verifier (`F-005`):
 * - Proves ordered failure-before-recovery on the ephemeral loopback MCP server:
 *   `failAttemptCount >= 1`, `firstFailAtMs < firstHealthyInitializeAtMs`, `initializeCount >= 1`, `toolsListCount >= 1`.
 * - Proves `ExternalMcpManager` connected `healthyServerId` with both tools.
 * - Scans ALL `#/ops/capabilities` captures to prove failure feedback for `failServerId` AND
 *   that ZERO captures across the entire run display a false connected notice (`已连接` / `CONNECTED`)
 *   for `failServerId`.
 * - Proves a subsequent post-recovery bound `#/ops/capabilities` capture displays `healthyServerId`
 *   connected with expanded expected tools AND, INSIDE EACH expected tool's own rendered row,
 *   BOTH an explanatory Chinese risk label beside `T0`-`T5` AND that specific tool's expected
 *   Chinese side-effect label (`可写入` without `只读` for `'write'`, `只读` without `可写入` for `'read'`).
 */
export function verifyGoalIRecoveryStateAndUi(input: {
  readonly failServerId: string;
  readonly healthyServerId: string;
  readonly expectedToolNames?: readonly string[];
  readonly expectedToolSideEffects?: Readonly<Record<string, 'read' | 'write'>>;
  readonly serverStats: EphemeralLoopbackMcpServerStats | undefined;
  readonly connectedHealthyServer:
    | {
        readonly serverId: string;
        readonly status: string;
        readonly toolCount: number;
        readonly toolNames: readonly string[];
      }
    | undefined;
  readonly boundPages: readonly BoundPageWithText[];
}): AiQaGoalVerificationResult {
  const failServerId = input.failServerId.trim();
  const healthyServerId = input.healthyServerId.trim();
  const expectedToolNames = input.expectedToolNames ?? GOAL_F_DEFAULT_EXPECTED_TOOL_NAMES;
  const expectedToolSideEffects =
    input.expectedToolSideEffects ?? GOAL_I_DEFAULT_EXPECTED_TOOL_SIDE_EFFECTS;

  const stats = input.serverStats;
  const orderedFailThenHealthy =
    stats !== undefined &&
    stats.failAttemptCount >= 1 &&
    stats.initializeCount >= 1 &&
    stats.toolsListCount >= 1 &&
    stats.firstFailAtMs !== null &&
    stats.firstHealthyInitializeAtMs !== null &&
    stats.firstFailAtMs < stats.firstHealthyInitializeAtMs;

  const healthySrv = input.connectedHealthyServer;
  const hasBothToolsInManager =
    healthySrv !== undefined &&
    healthySrv.status === 'connected' &&
    healthySrv.toolCount >= expectedToolNames.length &&
    expectedToolNames.every((tool) => healthySrv.toolNames.some((n) => n.includes(tool)));

  const capabilitiesCaptures = input.boundPages.filter(
    (entry) =>
      isBoundPage(entry.page) &&
      entry.page.contentVerified &&
      resolveObservedRouteId(entry.page) === 'ops-capabilities',
  );

  // Scan ALL #/ops/capabilities captures without early break so any later false connected banner
  // for failServerId is always caught.
  let matchedFailureCaptureIdx = -1;
  let falseConnectedCaptureIdx = -1;
  for (let i = 0; i < capabilitiesCaptures.length; i += 1) {
    const capture = capabilitiesCaptures[i]!;
    const mainLines = extractMainViewSnapshotLines(capture.text);
    if (hasFalseConnectedNoticeOrCardForServer(mainLines, failServerId)) {
      if (falseConnectedCaptureIdx < 0) {
        falseConnectedCaptureIdx = i;
      }
      continue;
    }
    if (matchedFailureCaptureIdx < 0) {
      const mainText = mainLines.join('\n');
      const showsErrorFeedback = GOAL_I_FAILURE_FEEDBACK_REGEX.test(mainText);
      const mentionsFailContext =
        mainText.includes(failServerId) ||
        mainText.includes('/fail') ||
        mainText.includes('503') ||
        mainText.includes('QA simulated external MCP outage');
      if (showsErrorFeedback && mentionsFailContext) {
        matchedFailureCaptureIdx = i;
      }
    }
  }
  const failureCaptureFalseBanner = falseConnectedCaptureIdx >= 0;

  const postFailureCaptures =
    matchedFailureCaptureIdx >= 0
      ? capabilitiesCaptures.filter((entry, idx) => {
          const failEntry = capabilitiesCaptures[matchedFailureCaptureIdx]!;
          if (
            entry.callIndex !== undefined &&
            failEntry.callIndex !== undefined &&
            entry.callIndex >= 0 &&
            failEntry.callIndex >= 0
          ) {
            return entry.callIndex > failEntry.callIndex;
          }
          return idx > matchedFailureCaptureIdx;
        })
      : [];

  let postConnectUi: GoalFCapabilitiesUiEvidenceResult = verifyGoalFCapabilitiesUiEvidence({
    serverId: healthyServerId,
    expectedToolNames,
    boundPages: postFailureCaptures,
  });
  let postConnectHasRiskHints = false;
  for (const capture of postFailureCaptures) {
    const singleUi = verifyGoalFCapabilitiesUiEvidence({
      serverId: healthyServerId,
      expectedToolNames,
      boundPages: [capture],
    });
    if (!singleUi.passed) {
      continue;
    }
    const mainLines = extractMainViewSnapshotLines(capture.text);
    const matchingBlocks = extractRenderedMcpServerEntryBlocks(mainLines).filter((b) =>
      doesMcpServerEntryMatchServerId(b, healthyServerId),
    );
    if (
      matchingBlocks.some((b) =>
        doesMcpServerBlockHaveStrictRiskAndSideEffectHints(
          b,
          healthyServerId,
          expectedToolNames,
          expectedToolSideEffects,
        ),
      )
    ) {
      postConnectUi = singleUi;
      postConnectHasRiskHints = true;
      break;
    }
  }

  return finalizeGoalVerification([
    {
      name: 'ordered_fail_before_healthy_handshake',
      passed: orderedFailThenHealthy,
      detail:
        stats !== undefined
          ? `failAttemptCount=${stats.failAttemptCount}, firstFailAtMs=${String(stats.firstFailAtMs)}, firstHealthyInitializeAtMs=${String(stats.firstHealthyInitializeAtMs)}, initializeCount=${stats.initializeCount}, toolsListCount=${stats.toolsListCount}`
          : 'Loopback MCP server stats missing',
    },
    {
      name: 'external_mcp_healthy_connected_with_tools',
      passed: hasBothToolsInManager,
      detail:
        healthySrv !== undefined
          ? `server=${healthySrv.serverId} status=${healthySrv.status} toolCount=${healthySrv.toolCount} tools=[${healthySrv.toolNames.join(', ')}]`
          : `Healthy server "${healthyServerId}" not connected in ExternalMcpManager`,
    },
    {
      name: 'bound_ui_failure_feedback_without_false_connected',
      passed: matchedFailureCaptureIdx >= 0 && !failureCaptureFalseBanner,
      detail:
        failureCaptureFalseBanner
          ? `Found false "已连接"/"CONNECTED" notice or status for failed server "${failServerId}" on #/ops/capabilities capture #${falseConnectedCaptureIdx + 1}`
          : matchedFailureCaptureIdx >= 0
            ? `Verified failure feedback for "${failServerId}" on #/ops/capabilities capture #${matchedFailureCaptureIdx + 1} with zero false connected banners across all ${capabilitiesCaptures.length} captures`
            : `No bound #/ops/capabilities capture showed failure feedback for "${failServerId}" (${capabilitiesCaptures.length} captures checked)`,
    },
    {
      name: 'bound_ui_post_recovery_connected_with_tools_and_hints',
      passed: postConnectUi.passed && postConnectHasRiskHints,
      detail:
        matchedFailureCaptureIdx < 0
          ? 'Cannot verify post-recovery capture before failure capture is observed'
          : `${postConnectUi.detail}; perToolRowRiskAndSideEffectHints=${postConnectHasRiskHints}`,
    },
  ]);
}

export const GOAL_J_DEFAULT_QUERY = '新闻去重';
export const GOAL_J_DEFAULT_SEEDED_MEMORY_TITLES = [
  '新闻去重相似度阈值 0.92 (Dedup Threshold B)',
  '新闻去重相似度阈值 0.85 (Dedup Threshold A)',
] as const;
export const GOAL_J_DEFAULT_SEEDED_MEMORY_IDENTITIES = [
  'company:shared · dedup.threshold',
] as const;

export interface GoalJConflictDbRow {
  readonly id: string;
  readonly status: string;
  readonly winning_memory_id: string | null;
}

const HYBRID_RAG_QUERY_INPUT_NAME_REGEX =
  /(?:Query\s*\(EN\s*\/\s*中文\)|Search Query|\bQuery\b)/i;
const HYBRID_RAG_NON_QUERY_INPUT_NAME_REGEX =
  /(?:Scope|Purpose|Limit|Title|Content|Reason|sourceRef|scopeRef|factKey|rightsRef)/i;
const HYBRID_RAG_SUBMIT_BUTTON_REGEX = /Search Hybrid RAG/i;
const HYBRID_RAG_METADATA_IDENTITY_LINE_REGEX =
  /^[^·\r\n]+?\s*·\s*[^·\r\n]+?(?:\s*·\s*v\d+)?$/;

function extractHybridRagSectionLines(mainLines: readonly string[]): readonly string[] | null {
  const ragStartIdx = mainLines.findIndex((line) => /Bilingual Hybrid RAG Search/i.test(line));
  if (ragStartIdx < 0) {
    return null;
  }
  let ragEndIdx = mainLines.length;
  for (let i = ragStartIdx + 1; i < mainLines.length; i += 1) {
    const line = mainLines[i]!;
    if (
      /(?:Two-Phase Source|Memory Revocation|Open Memory Conflicts|Authorized Memory Catalog|Memory Catalog)/i.test(
        line,
      )
    ) {
      ragEndIdx = i;
      break;
    }
    const header = parseAriaNodeHeader(line);
    if (header !== null && header.role === 'heading' && /\[level=2\]/.test(line)) {
      ragEndIdx = i;
      break;
    }
  }
  return mainLines.slice(ragStartIdx, ragEndIdx);
}

function extractHybridRagRenderedQueryValue(ragSectionLines: readonly string[]): string | null {
  const tableStartIdx = ragSectionLines.findIndex((line) => {
    const header = parseAriaNodeHeader(line);
    return header !== null && (header.role === 'table' || header.role === 'columnheader');
  });
  const formLines =
    tableStartIdx >= 0 ? ragSectionLines.slice(0, tableStartIdx) : ragSectionLines;

  const queryBoxes = extractMatchingAriaSubtreeGroups(
    formLines,
    (header) =>
      (header.role === 'textbox' || header.role === 'searchbox') &&
      HYBRID_RAG_QUERY_INPUT_NAME_REGEX.test(header.name) &&
      !HYBRID_RAG_NON_QUERY_INPUT_NAME_REGEX.test(header.name),
  );
  if (queryBoxes.length === 0) {
    return null;
  }

  const boxLines = queryBoxes[0]!;
  const inlineVal = extractAriaNodeInlineValue(boxLines[0]!);
  if (inlineVal !== null) {
    return inlineVal;
  }
  for (const childLine of boxLines.slice(1)) {
    if (/^\s*-\s+\//.test(childLine)) {
      // Never treat `- /placeholder: ...` metadata as an entered query value.
      continue;
    }
    const textChildMatch = /^\s*-\s+'?text'?\s*:\s*(.+?)\s*$/i.exec(childLine);
    if (textChildMatch !== null) {
      const value = unquoteAriaScalar(textChildMatch[1]!);
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function extractHybridRagResultRows(
  ragSectionLines: readonly string[],
): readonly (readonly string[])[] {
  if (ragSectionLines.some((line) => line.includes('0 authorized promoted hits'))) {
    return [];
  }

  // Scope strictly to rendered hit rows AFTER the RAG table header (Rank / Dense / Exact RRF)
  // so the search textbox above and Authorized Memory Catalog below can never satisfy the check.
  const ragHeaderIdx = ragSectionLines.findIndex(
    (line) =>
      /columnheader\s+"(?:Rank|Dense\s*\/\s*Lex|Exact RRF|Memory\s*&\s*Snippet)"/i.test(line) ||
      (/\bRank\b/i.test(line) &&
        /\b(?:Exact RRF|Dense\s*\/\s*Lex|Memory\s*&\s*Snippet)\b/i.test(line)),
  );
  if (ragHeaderIdx < 0) {
    return [];
  }
  const headerSlice = ragSectionLines
    .slice(ragHeaderIdx, Math.min(ragSectionLines.length, ragHeaderIdx + 8))
    .join('\n');
  if (
    !/\bRank\b/i.test(headerSlice) ||
    !/\b(?:Exact RRF|Dense\s*\/\s*Lex|Memory\s*&\s*Snippet)\b/i.test(headerSlice)
  ) {
    return [];
  }

  return extractRenderedDataRowGroups(ragSectionLines.slice(ragHeaderIdx));
}

function doesHybridRagRowMatchExactSeededMemory(
  rowLines: readonly string[],
  expectedTitles: readonly string[],
  expectedIdentities: readonly string[],
): boolean {
  const rowText = rowLines.join('\n');
  const hasRankAndScore =
    /#\d+/.test(rowText) &&
    (/\bdense:\s*\d+/i.test(rowText) ||
      /\blex:\s*\d+/i.test(rowText) ||
      /\b\d+\.\d{4,}\b/.test(rowText) ||
      /\b\d+\/\d+\b/.test(rowText));
  if (!hasRankAndScore) {
    return false;
  }

  const exactTitleSet = new Set(expectedTitles);
  const identityRegexes = expectedIdentities.map(
    (identity) => new RegExp(`^${escapeGoalFRegExp(identity)}(?:\\s*·\\s*v\\d+)?$`),
  );

  const cells = extractMatchingAriaSubtreeGroups(rowLines, (header) => header.role === 'cell');
  for (const cellLines of cells) {
    if (cellLines.length > 1) {
      let checkedMetadataIdentityLine = false;
      for (const childLine of cellLines.slice(1)) {
        const header = parseAriaNodeHeader(childLine);
        if (header === null) {
          continue;
        }
        const scalar = extractAriaNodeScalarOrName(childLine);
        if (scalar === null) {
          continue;
        }
        if (header.role === 'strong' || header.role === 'heading') {
          if (exactTitleSet.has(scalar)) {
            return true;
          }
          continue;
        }
        if (
          !checkedMetadataIdentityLine &&
          (header.role === 'generic' || header.role === 'text' || header.role === 'code') &&
          HYBRID_RAG_METADATA_IDENTITY_LINE_REGEX.test(scalar)
        ) {
          // Only inspect the memory's own rendered `scopeRef · factKey · vN` metadata line,
          // never allowing subsequent snippet lines to spoof a stable identity.
          checkedMetadataIdentityLine = true;
          if (identityRegexes.some((re) => re.test(scalar))) {
            return true;
          }
        }
      }
    } else if (cellLines.length === 1) {
      const scalar = extractAriaNodeScalarOrName(cellLines[0]!);
      if (scalar !== null) {
        if (exactTitleSet.has(scalar)) {
          return true;
        }
        if (identityRegexes.some((re) => re.test(scalar))) {
          return true;
        }
      }
    }
  }

  return false;
}

interface MemoryRagSnapshotRefEntry {
  readonly role: string;
  readonly name: string;
  readonly inRagForm: boolean;
}

function extractRouteIdFromCallText(text: string | null | undefined): ObservedQaRouteId | null {
  if (typeof text !== 'string' || text.length === 0) {
    return null;
  }
  const match = ARIA_PAGE_URL_LINE_REGEX.exec(text);
  if (match === null) {
    return null;
  }
  return parseRouterFaithfulPageIdentity(match[1]!).routeId;
}

function extractSnapshotRefMapForMemoryRag(
  snapshotText: string,
): ReadonlyMap<string, MemoryRagSnapshotRefEntry> {
  const map = new Map<string, MemoryRagSnapshotRefEntry>();
  const mainLines = extractMainViewSnapshotLines(snapshotText);
  const ragSectionLines = extractHybridRagSectionLines(mainLines);
  const ragFormRefSet = new Set<string>();
  if (ragSectionLines !== null) {
    const tableIdx = ragSectionLines.findIndex((line) => {
      const header = parseAriaNodeHeader(line);
      return header !== null && (header.role === 'table' || header.role === 'columnheader');
    });
    const ragFormLines = tableIdx >= 0 ? ragSectionLines.slice(0, tableIdx) : ragSectionLines;
    for (const line of ragFormLines) {
      const refMatch = ARIA_REF_ATTR_REGEX.exec(line);
      if (refMatch !== null) {
        ragFormRefSet.add(refMatch[1]!);
      }
    }
  }
  for (const line of mainLines) {
    const refMatch = ARIA_REF_ATTR_REGEX.exec(line);
    if (refMatch === null) {
      continue;
    }
    const header = parseAriaNodeHeader(line);
    if (header === null) {
      continue;
    }
    const ref = refMatch[1]!;
    map.set(ref, {
      role: header.role,
      name: header.name,
      inRagForm: ragFormRefSet.has(ref),
    });
  }
  return map;
}

function resolveBoundCaptureCallIndex(
  entry: BoundPageWithText,
  recordedCalls: readonly RecordedMcpCallEntry[],
): number {
  const screenshotCallId = entry.page.screenshotCallId?.trim() ?? '';
  if (screenshotCallId.length > 0) {
    const shotIdx = recordedCalls.findIndex((c) => c.callId === screenshotCallId);
    if (shotIdx >= 0) {
      return shotIdx;
    }
  }
  const snapshotCallId = entry.page.snapshotCallId.trim();
  if (snapshotCallId.length > 0) {
    const snapIdx = recordedCalls.findIndex((c) => c.callId === snapshotCallId);
    if (snapIdx >= 0) {
      return snapIdx;
    }
  }
  if (
    entry.callIndex !== undefined &&
    Number.isInteger(entry.callIndex) &&
    entry.callIndex >= 0
  ) {
    return entry.callIndex;
  }
  return -1;
}

function isRagQueryInputCallTarget(
  target: string,
  fallbackLabel: string,
  refMap: ReadonlyMap<string, MemoryRagSnapshotRefEntry>,
): boolean {
  if (target.length > 0 && refMap.has(target)) {
    const entry = refMap.get(target)!;
    return (
      entry.inRagForm &&
      (entry.role === 'textbox' || entry.role === 'searchbox') &&
      HYBRID_RAG_QUERY_INPUT_NAME_REGEX.test(entry.name) &&
      !HYBRID_RAG_NON_QUERY_INPUT_NAME_REGEX.test(entry.name)
    );
  }
  const combined = `${fallbackLabel} ${target}`;
  return (
    /(?:Query\s*\(EN\s*\/\s*中文\)|Search Query)/i.test(combined) &&
    !HYBRID_RAG_NON_QUERY_INPUT_NAME_REGEX.test(fallbackLabel)
  );
}

function isAnyRagFormInputCallTarget(
  target: string,
  fallbackLabel: string,
  refMap: ReadonlyMap<string, MemoryRagSnapshotRefEntry>,
): boolean {
  if (target.length > 0 && refMap.has(target)) {
    const entry = refMap.get(target)!;
    return (
      entry.inRagForm &&
      (entry.role === 'textbox' || entry.role === 'searchbox' || entry.role === 'spinbutton')
    );
  }
  return isRagQueryInputCallTarget(target, fallbackLabel, refMap);
}

function isRagSubmitButtonCallTarget(
  target: string,
  fallbackLabel: string,
  refMap: ReadonlyMap<string, MemoryRagSnapshotRefEntry>,
): boolean {
  if (target.length > 0 && refMap.has(target)) {
    const entry = refMap.get(target)!;
    return (
      entry.inRagForm &&
      entry.role === 'button' &&
      HYBRID_RAG_SUBMIT_BUTTON_REGEX.test(entry.name)
    );
  }
  return (
    HYBRID_RAG_SUBMIT_BUTTON_REGEX.test(fallbackLabel) ||
    HYBRID_RAG_SUBMIT_BUTTON_REGEX.test(target)
  );
}

function wasHybridRagQuerySubmittedBeforeCapture(
  recordedCalls: readonly RecordedMcpCallEntry[],
  captureCallIndex: number,
  expectedQuery: string,
): boolean {
  if (captureCallIndex < 0 || expectedQuery.length === 0) {
    return false;
  }

  let currentRouteId: ObservedQaRouteId | null = null;
  let pendingQueryText: string | null = null;
  let lastSubmittedQuery: string | null = null;
  let lastInteractionWasInRagForm = false;
  let refMap: ReadonlyMap<string, MemoryRagSnapshotRefEntry> = new Map();

  const resetMemoryRagSubmissionState = (nextRoute: ObservedQaRouteId | null): void => {
    currentRouteId = nextRoute;
    pendingQueryText = null;
    lastSubmittedQuery = null;
    lastInteractionWasInRagForm = false;
    refMap = new Map();
  };

  const upperBound = Math.min(captureCallIndex, recordedCalls.length);
  for (let i = 0; i < upperBound; i += 1) {
    const call = recordedCalls[i]!;
    if (
      call.outerIsError ||
      call.remoteIsError ||
      call.rejectedByPolicy ||
      call.thrownError !== null
    ) {
      continue;
    }

    const dotIdx = call.toolName.lastIndexOf('.');
    const remoteTool = dotIdx >= 0 ? call.toolName.slice(dotIdx + 1) : call.toolName;

    if (remoteTool === 'browser_navigate') {
      const rawUrl = typeof call.arguments['url'] === 'string' ? call.arguments['url'] : '';
      const nextRoute =
        rawUrl.length > 0
          ? parseRouterFaithfulPageIdentity(rawUrl).routeId
          : extractRouteIdFromCallText(call.outputText);
      resetMemoryRagSubmissionState(nextRoute);
      if (nextRoute === 'ops-memory' && call.outputText.length > 0) {
        const nextRefs = extractSnapshotRefMapForMemoryRag(call.outputText);
        if (nextRefs.size > 0) {
          refMap = nextRefs;
        }
      }
      continue;
    }

    if (remoteTool === 'browser_navigate_back') {
      const nextRoute = extractRouteIdFromCallText(call.outputText);
      resetMemoryRagSubmissionState(nextRoute);
      if (nextRoute === 'ops-memory' && call.outputText.length > 0) {
        const nextRefs = extractSnapshotRefMapForMemoryRag(call.outputText);
        if (nextRefs.size > 0) {
          refMap = nextRefs;
        }
      }
      continue;
    }

    if (remoteTool === 'browser_click') {
      const postClickRoute = extractRouteIdFromCallText(call.outputText);
      if (postClickRoute !== null && postClickRoute !== currentRouteId) {
        resetMemoryRagSubmissionState(postClickRoute);
      } else if (currentRouteId === null || currentRouteId === 'ops-memory') {
        const target =
          typeof call.arguments['target'] === 'string'
            ? call.arguments['target'].trim()
            : typeof call.arguments['ref'] === 'string'
              ? call.arguments['ref'].trim()
              : '';
        const element =
          typeof call.arguments['element'] === 'string' ? call.arguments['element'].trim() : '';
        if (isRagSubmitButtonCallTarget(target, element, refMap)) {
          lastSubmittedQuery = pendingQueryText ?? '';
          lastInteractionWasInRagForm = true;
        } else {
          lastInteractionWasInRagForm = false;
        }
      }
      if (currentRouteId === 'ops-memory' && call.outputText.length > 0) {
        const nextRefs = extractSnapshotRefMapForMemoryRag(call.outputText);
        if (nextRefs.size > 0) {
          refMap = nextRefs;
        }
      }
      continue;
    }

    if (remoteTool === 'browser_type') {
      if (currentRouteId === null || currentRouteId === 'ops-memory') {
        const target =
          typeof call.arguments['target'] === 'string'
            ? call.arguments['target'].trim()
            : typeof call.arguments['ref'] === 'string'
              ? call.arguments['ref'].trim()
              : '';
        const element =
          typeof call.arguments['element'] === 'string' ? call.arguments['element'].trim() : '';
        if (isRagQueryInputCallTarget(target, element, refMap)) {
          const typed =
            typeof call.arguments['text'] === 'string' ? call.arguments['text'].trim() : '';
          pendingQueryText = typed;
          lastInteractionWasInRagForm = true;
          if (call.arguments['submit'] === true) {
            lastSubmittedQuery = typed;
          }
        } else if (isAnyRagFormInputCallTarget(target, element, refMap)) {
          lastInteractionWasInRagForm = true;
          if (call.arguments['submit'] === true) {
            lastSubmittedQuery = pendingQueryText ?? '';
          }
        } else {
          lastInteractionWasInRagForm = false;
        }
      }
      continue;
    }

    if (remoteTool === 'browser_fill_form') {
      if (currentRouteId === null || currentRouteId === 'ops-memory') {
        const fields = Array.isArray(call.arguments['fields']) ? call.arguments['fields'] : [];
        let touchedRagForm = false;
        let touchedOutsideRagForm = false;
        for (const rawField of fields) {
          if (typeof rawField !== 'object' || rawField === null) {
            continue;
          }
          const field = rawField as Readonly<Record<string, unknown>>;
          const target =
            typeof field['target'] === 'string'
              ? field['target'].trim()
              : typeof field['ref'] === 'string'
                ? field['ref'].trim()
                : '';
          const name = typeof field['name'] === 'string' ? field['name'].trim() : '';
          const value = typeof field['value'] === 'string' ? field['value'].trim() : '';
          if (isRagQueryInputCallTarget(target, name, refMap)) {
            pendingQueryText = value;
            touchedRagForm = true;
          } else if (isAnyRagFormInputCallTarget(target, name, refMap)) {
            touchedRagForm = true;
          } else {
            touchedOutsideRagForm = true;
          }
        }
        lastInteractionWasInRagForm = touchedRagForm && !touchedOutsideRagForm;
      }
      continue;
    }

    if (remoteTool === 'browser_press_key') {
      if (currentRouteId === null || currentRouteId === 'ops-memory') {
        const key =
          typeof call.arguments['key'] === 'string' ? call.arguments['key'].trim().toLowerCase() : '';
        if (key === 'enter' && lastInteractionWasInRagForm) {
          lastSubmittedQuery = pendingQueryText ?? '';
        }
      }
      continue;
    }

    const snapText =
      normalizeNonEmpty(call.postScreenshotSnapshotText) ??
      normalizeNonEmpty(call.preScreenshotSnapshotText) ??
      (remoteTool === 'browser_snapshot' ? normalizeNonEmpty(call.outputText) : undefined);
    if (snapText !== undefined) {
      const snapRoute = extractRouteIdFromCallText(snapText);
      if (snapRoute !== null) {
        if (currentRouteId !== null && snapRoute !== currentRouteId) {
          resetMemoryRagSubmissionState(snapRoute);
        } else {
          currentRouteId = snapRoute;
        }
      }
      if (currentRouteId === null || currentRouteId === 'ops-memory') {
        const nextRefs = extractSnapshotRefMapForMemoryRag(snapText);
        if (nextRefs.size > 0) {
          refMap = nextRefs;
        }
      }
    }
  }

  return lastSubmittedQuery !== null && lastSubmittedQuery === expectedQuery;
}

/**
 * Pure Goal J PG16 + bound UI verifier (`UX-531-06`, `UX-531-07`, `F-006`):
 * - `opc.memory_conflict.status = 'RESOLVED'` with non-null `winning_memory_id`
 * - Bound `#/ops/models` captures showing `质量分` + `延迟` scale labels AND a bound capture
 *   specifically on `#/ops/models?subTab=routing` containing a rendered policy row for
 *   `routingDomainKey` / `policyScope`
 * - Bound `#/ops/memory` captures showing Chinese helper hints for `scopeRef`/`rightsRef`,
 *   resolved conflict state, AND a populated `Bilingual Hybrid RAG Search` result capture where:
 *   (a) the `Query (EN / 中文)` textbox rendered value (never `/placeholder`) equals `expectedQuery`
 *       AND (when `recordedCalls` is supplied) a successful submission of `expectedQuery` occurred
 *       before that capture with no later different query submission, AND
 *   (b) at least one ranked result row matches an exact seeded memory title (on `strong` or leaf
 *       cell, never inside a snippet) or exact stable identity (`scopeRef · factKey` on its own
 *       rendered metadata line).
 */
export function verifyGoalJStateAndUi(input: {
  readonly conflictId: string;
  readonly policyScope: string;
  readonly routingDomainKey?: string;
  readonly expectedQuery?: string;
  readonly expectedSeededMemoryTitles?: readonly string[];
  readonly expectedSeededMemoryIdentities?: readonly string[];
  readonly recordedCalls?: readonly RecordedMcpCallEntry[];
  readonly expectedSearchHitTerms?: readonly string[];
  readonly conflictRow: GoalJConflictDbRow | undefined;
  readonly boundPages: readonly BoundPageWithText[];
}): AiQaGoalVerificationResult {
  const conflictResolvedInPg =
    input.conflictRow !== undefined &&
    input.conflictRow.status === 'RESOLVED' &&
    typeof input.conflictRow.winning_memory_id === 'string' &&
    input.conflictRow.winning_memory_id.trim().length > 0;

  const validBound = input.boundPages.filter(
    (entry) => isBoundPage(entry.page) && entry.page.contentVerified,
  );

  const targetRoutingScope = (input.routingDomainKey ?? input.policyScope).trim();
  const modelsPages = validBound.filter((e) => resolveObservedRouteId(e.page) === 'ops-models');
  const hasModelsCatalogUnits = modelsPages.some((entry) => {
    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    return mainText.includes('质量分') && mainText.includes('延迟');
  });
  const modelsRoutingPages = modelsPages.filter((entry) => {
    const pageKey = entry.page.pageKey ?? entry.page.hashRoute;
    return pageKey === '#/ops/models?subTab=routing';
  });
  const hasModelsRoutingSubtab =
    targetRoutingScope.length > 0 &&
    modelsRoutingPages.some((entry) => {
      const mainLines = extractMainViewSnapshotLines(entry.text);
      const dataRows = extractRenderedDataRowGroups(mainLines);
      return dataRows.some((rowLines) => rowLines.join('\n').includes(targetRoutingScope));
    });

  const memoryPages = validBound.filter((e) => resolveObservedRouteId(e.page) === 'ops-memory');
  const expectedQuery = (input.expectedQuery ?? GOAL_J_DEFAULT_QUERY).trim();
  const hasExplicitExpectedMatchers =
    input.expectedSeededMemoryTitles !== undefined ||
    input.expectedSeededMemoryIdentities !== undefined;
  const expectedSeededMemoryTitles = (
    input.expectedSeededMemoryTitles !== undefined
      ? input.expectedSeededMemoryTitles
      : hasExplicitExpectedMatchers
        ? []
        : GOAL_J_DEFAULT_SEEDED_MEMORY_TITLES
  )
    .map((title) => title.trim())
    .filter((title) => title.length > 0);
  const expectedSeededMemoryIdentities = (
    input.expectedSeededMemoryIdentities !== undefined
      ? input.expectedSeededMemoryIdentities
      : hasExplicitExpectedMatchers
        ? []
        : GOAL_J_DEFAULT_SEEDED_MEMORY_IDENTITIES
  )
    .map((identity) => identity.trim())
    .filter((identity) => identity.length > 0);

  const hasMemoryChineseHints = memoryPages.some((entry) => {
    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    const hasScopeHint =
      mainText.includes('scopeRef') &&
      /(?:作用范围|作用域|共享范围|范围标识|数据范围|归属范围)/.test(mainText);
    const hasRightsHint =
      mainText.includes('rightsRef') &&
      /(?:权限|访问级别|访问范围|可见范围|密级|授权)/.test(mainText);
    return hasScopeHint && hasRightsHint;
  });

  const hasHybridRagSearchResults =
    expectedQuery.length > 0 &&
    (expectedSeededMemoryTitles.length > 0 || expectedSeededMemoryIdentities.length > 0) &&
    memoryPages.some((entry) => {
      const mainLines = extractMainViewSnapshotLines(entry.text);
      const ragSectionLines = extractHybridRagSectionLines(mainLines);
      if (ragSectionLines === null) {
        return false;
      }
      const renderedQuery = extractHybridRagRenderedQueryValue(ragSectionLines);
      if (renderedQuery === null || renderedQuery !== expectedQuery) {
        return false;
      }
      if (input.recordedCalls !== undefined) {
        const captureCallIndex = resolveBoundCaptureCallIndex(entry, input.recordedCalls);
        if (
          !wasHybridRagQuerySubmittedBeforeCapture(
            input.recordedCalls,
            captureCallIndex,
            expectedQuery,
          )
        ) {
          return false;
        }
      }
      const ragRows = extractHybridRagResultRows(ragSectionLines);
      return ragRows.some((rowLines) =>
        doesHybridRagRowMatchExactSeededMemory(
          rowLines,
          expectedSeededMemoryTitles,
          expectedSeededMemoryIdentities,
        ),
      );
    });

  const hasResolvedConflictUi = memoryPages.some((entry) => {
    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    const hasResolvedBadge = mainText.includes('RESOLVED') && mainText.includes('Winner:');
    const noOpenConflictActions =
      mainText.includes('Open Memory Conflicts (0)') || !mainText.includes('Keep A (Archive B)');
    return hasResolvedBadge && noOpenConflictActions;
  });

  return finalizeGoalVerification([
    {
      name: 'memory_conflict_resolved_in_pg',
      passed: conflictResolvedInPg,
      detail:
        input.conflictRow !== undefined
          ? `Conflict ${input.conflictRow.id} status=${input.conflictRow.status} winner=${input.conflictRow.winning_memory_id ?? 'null'}`
          : `Conflict ${input.conflictId} not found in opc.memory_conflict`,
    },
    {
      name: 'bound_ui_ops_models_units_and_routing_verified',
      passed: hasModelsCatalogUnits && hasModelsRoutingSubtab,
      detail: `ops-models captures=${modelsPages.length}, routingSubtabCaptures=${modelsRoutingPages.length}, catalogUnits(质量分+延迟)=${hasModelsCatalogUnits}, routingPolicyRow(${targetRoutingScope})=${hasModelsRoutingSubtab}`,
    },
    {
      name: 'bound_ui_ops_memory_hints_rag_and_resolved_conflict',
      passed: hasMemoryChineseHints && hasHybridRagSearchResults && hasResolvedConflictUi,
      detail: `ops-memory captures=${memoryPages.length}, chineseHints(scopeRef+rightsRef)=${hasMemoryChineseHints}, correlatedExactRagHits(query="${expectedQuery}",recordedCallsChecked=${input.recordedCalls !== undefined})=${hasHybridRagSearchResults}, resolvedConflictUi=${hasResolvedConflictUi}`,
    },
  ]);
}

export interface GoalKProposalDbRow {
  readonly id: string;
  readonly status: string;
}

function doesEvolutionCaptureShowUpdatedProposalRow(
  mainLines: readonly string[],
  proposalTitle: string,
  proposalShortId: string,
  expectedStatus: 'CANARY' | 'ACTIVE',
): boolean {
  const expPanelIdx = mainLines.findIndex((line) => /Controlled\s+A\/B\/C/i.test(line));
  const proposalSectionLines = expPanelIdx >= 0 ? mainLines.slice(0, expPanelIdx) : mainLines;
  const dataRows = extractRenderedDataRowGroups(proposalSectionLines);
  const expectedStatusRegex = new RegExp(`\\b${expectedStatus}\\b`);

  for (const rowLines of dataRows) {
    // Strip interactive governance controls (combobox/option/textbox/button) so <select> options
    // like `option "CANARY"` or `button "Apply CANARY"` can NEVER impersonate the status badge.
    const rowWithoutControls = stripExcludedAriaSubtrees(
      rowLines,
      (header) =>
        header.role === 'combobox' ||
        header.role === 'option' ||
        header.role === 'textbox' ||
        header.role === 'button',
    );
    const rowCells = extractMatchingAriaSubtreeGroups(
      rowWithoutControls,
      (header) => header.role === 'cell',
    );
    const candidateBlocks: readonly (readonly string[])[] =
      rowCells.length > 0 ? rowCells : [rowWithoutControls];

    for (const block of candidateBlocks) {
      const rawBlockText = block.join('\n');
      const beforeSelectText =
        rawBlockText.split(
          /\b(?:combobox|option|Apply\s+(?:REJECT|CANARY|PROMOTE|REVOKE))\b/i,
        )[0] ?? rawBlockText;

      const matchesProposal =
        (proposalTitle.length > 0 && beforeSelectText.includes(proposalTitle)) ||
        (proposalShortId.length > 0 && beforeSelectText.includes(proposalShortId));
      if (!matchesProposal) {
        continue;
      }

      const statusRemainder =
        proposalTitle.length > 0
          ? beforeSelectText.split(proposalTitle).join(' ')
          : beforeSelectText;

      const hasExpectedStatus = expectedStatusRegex.test(statusRemainder);
      const stillShowsPreDecisionStatus = /\b(?:EXPERIMENT|DRAFT|REVIEW)\b/.test(statusRemainder);
      if (hasExpectedStatus && !stillShowsPreDecisionStatus) {
        return true;
      }
    }
  }

  return false;
}

export const GOAL_K_DEFAULT_EXPERIMENT_DATASET_REF = 'dataset://qa-channel-scoring-holdout';

function matchesSelectedExperimentOptionName(
  optionName: string,
  experimentName: string,
  expShortId: string,
): boolean {
  const trimmed = optionName.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (experimentName.length > 0) {
    if (trimmed === experimentName) {
      return true;
    }
    return new RegExp(`^${escapeGoalFRegExp(experimentName)}\\s*\\([A-Z0-9_-]+\\)$`).test(trimmed);
  }
  return expShortId.length > 0 && trimmed.includes(expShortId);
}

function doesExperimentReportHeaderDisplayDatasetRef(
  headerLines: readonly string[],
  expectedDatasetRef: string,
): boolean {
  const targetRef = expectedDatasetRef.trim();
  if (targetRef.length === 0 || headerLines.length === 0) {
    return false;
  }
  const inlineDatasetRegex = new RegExp(
    `(?:^|[\\s|·])Dataset\\s*:\\s*${escapeGoalFRegExp(targetRef)}(?=$|[\\s|·])`,
    'i',
  );
  for (let i = 0; i < headerLines.length; i += 1) {
    const scalar = extractAriaNodeScalarOrName(headerLines[i]!);
    if (scalar === null) {
      continue;
    }
    if (inlineDatasetRegex.test(scalar)) {
      return true;
    }
    if (/^Dataset\s*:?$/i.test(scalar)) {
      for (let j = i + 1; j < headerLines.length; j += 1) {
        if (headerLines[j]!.trim().length === 0) {
          continue;
        }
        const nextScalar = extractAriaNodeScalarOrName(headerLines[j]!);
        if (nextScalar === targetRef) {
          return true;
        }
        break;
      }
    }
  }
  return false;
}

function doesEvolutionCaptureShowExperimentReportRows(
  mainLines: readonly string[],
  experimentName: string,
  expShortId: string,
  expectedExperimentDatasetRef: string,
  expectedArmCodes: readonly string[],
): boolean {
  if (expectedArmCodes.length === 0 || expectedExperimentDatasetRef.trim().length === 0) {
    return false;
  }
  const expSectionLines = extractControlledAbcExperimentSectionLines(mainLines);
  if (expSectionLines === null) {
    return false;
  }

  // (a) Require `combobox "Select Experiment"` to have strictly 1 `[selected]` option matching
  //     the seeded experiment name (rejecting captures where the seeded experiment only appears
  //     in an unselected `<option>` while another experiment is selected).
  const selectorStartIdx = expSectionLines.findIndex((line) => {
    const header = parseAriaNodeHeader(line);
    return header !== null && header.role === 'combobox' && /Select Experiment/i.test(header.name);
  });
  if (selectorStartIdx < 0) {
    return false;
  }
  const selectorIndent = expSectionLines[selectorStartIdx]!.search(/\S/);
  let selectorEndIdx = expSectionLines.length;
  for (let i = selectorStartIdx + 1; i < expSectionLines.length; i += 1) {
    const trimmed = expSectionLines[i]!.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (expSectionLines[i]!.search(/\S/) <= selectorIndent) {
      selectorEndIdx = i;
      break;
    }
  }
  const selectorLines = expSectionLines.slice(selectorStartIdx, selectorEndIdx);
  const selectedOptions: string[] = [];
  for (const line of selectorLines.slice(1)) {
    const header = parseAriaNodeHeader(line);
    if (header !== null && header.role === 'option' && /\[selected\]/i.test(line)) {
      const optName = extractAriaNodeScalarOrName(line);
      if (optName !== null) {
        selectedOptions.push(optName);
      }
    }
  }
  if (
    selectedOptions.length !== 1 ||
    !matchesSelectedExperimentOptionName(selectedOptions[0]!, experimentName, expShortId)
  ) {
    return false;
  }

  // (b) Require the displayed report metadata header strictly between the experiment selector
  //     and the report table to bind the rendered report to `expectedExperimentDatasetRef`.
  const firstTableIdx = expSectionLines.findIndex((line, idx) => {
    if (idx < selectorEndIdx) {
      return false;
    }
    const header = parseAriaNodeHeader(line);
    return header !== null && header.role === 'table';
  });
  if (firstTableIdx < 0) {
    return false;
  }
  const reportHeaderLines = expSectionLines.slice(selectorEndIdx, firstTableIdx);
  if (!doesExperimentReportHeaderDisplayDatasetRef(reportHeaderLines, expectedExperimentDatasetRef)) {
    return false;
  }

  // (c) Verify rendered arm rows strictly inside the experiment report table(s).
  const expTables = extractMatchingAriaSubtreeGroups(
    expSectionLines.slice(firstTableIdx),
    (header) => header.role === 'table',
  );
  const reportRows: readonly (readonly string[])[] = expTables.flatMap((tableLines) =>
    extractRenderedDataRowGroups(tableLines),
  );

  if (reportRows.length < expectedArmCodes.length) {
    return false;
  }

  const matchedRowIndices = new Set<number>();
  let matchedBaselineRow = false;
  let matchedVariantRow = false;

  for (const rawArmCode of expectedArmCodes) {
    const armCode = rawArmCode.trim();
    if (armCode.length === 0) {
      return false;
    }
    const expectsBaseline = /baseline/i.test(armCode);
    const expectsVariant = !expectsBaseline && /(?:variant|candidate)/i.test(armCode);

    const rowIdx = reportRows.findIndex((rowLines, idx) => {
      if (matchedRowIndices.has(idx)) {
        return false;
      }
      const rowText = rowLines.join('\n');
      if (!rowText.includes(armCode)) {
        return false;
      }
      const hasRole = expectsBaseline
        ? /\bBASELINE\b/.test(rowText)
        : expectsVariant
          ? /\bVARIANT\b/.test(rowText)
          : /\b(?:BASELINE|VARIANT)\b/.test(rowText);
      const hasPassRatePercent = /\b\d+(?:\.\d+)?%/.test(rowText);
      const hasFullCostDollar = /\$\d+(?:\.\d+)?/.test(rowText);
      return hasRole && hasPassRatePercent && hasFullCostDollar;
    });

    if (rowIdx < 0) {
      return false;
    }
    matchedRowIndices.add(rowIdx);
    const matchedText = reportRows[rowIdx]!.join('\n');
    if (/\bBASELINE\b/.test(matchedText)) {
      matchedBaselineRow = true;
    }
    if (/\bVARIANT\b/.test(matchedText)) {
      matchedVariantRow = true;
    }
  }

  if (expectedArmCodes.length >= 2) {
    return matchedBaselineRow && matchedVariantRow;
  }
  return true;
}

/**
 * Pure Goal K PG16 + bound UI verifier (`F-011`, `F-008`, `F-007`):
 * - `opc.change_proposal` transitioned to `'CANARY'` or `'ACTIVE'` + `PublishCapability` `ALLOW` audit log
 * - Bound `#/ops/evolution` captures verify:
 *   (a) row-scoped updated proposal status badge inside `proposalTitle`/`proposalId`'s own
 *       `Proposal & Status` cell (strictly excluding `<select>` governance controls and rejecting
 *       stale `EXPERIMENT` rows),
 *   (b) inside `Controlled A/B/C Full-Cost Economics Proof` on the same capture:
 *       - `combobox "Select Experiment"` has `[selected]` option matching `experimentName`,
 *       - the displayed report header beneath the selector shows `Dataset:` equal to
 *         `expectedExperimentDatasetRef`, AND
 *       - rendered report table rows for every seeded arm (`BASELINE` + `VARIANT`) with numeric
 *         pass-rate (`%`) and full-cost (`$`) metrics,
 *   (c) proposal-form live `%`/`USD` previews (`当前流量上限` and `折合美元`)
 * - Reuses `verifyGoalGStateAndUi` for in-place long-running task revision (0 duplicate tasks)
 * - Bound `#/ops/governance?subTab=budgets` capture specifically displays the seeded budget envelope ledger.
 */
export function verifyGoalKStateAndUi(input: {
  readonly proposalId: string;
  readonly proposalTitle: string;
  readonly proposalRow: GoalKProposalDbRow | undefined;
  readonly publishAuditCount: number;
  readonly experimentId: string;
  readonly experimentName: string;
  readonly expectedExperimentDatasetRef?: string;
  readonly expectedArmCodes: readonly string[];
  readonly budgetEnvelopeId: string;
  readonly budgetEnvelopeLabel: string;
  readonly targetTaskId: string;
  readonly qaTaskId?: string;
  readonly baselineTaskIds?: readonly string[];
  readonly seededTitle?: string;
  readonly baselineGoal?: string;
  readonly baselinePlanVersion?: number;
  readonly requiredStepTitle?: string;
  readonly targetTask: GoalGTaskDbSnapshot | undefined;
  readonly targetSteps: readonly GoalGStepDbSnapshot[];
  readonly companyTasks: readonly GoalGTaskDbSnapshot[];
  readonly boundPages: readonly BoundPageWithText[];
}): AiQaGoalVerificationResult {
  const expectedProposalStatus: 'CANARY' | 'ACTIVE' | null =
    input.proposalRow?.status === 'CANARY' || input.proposalRow?.status === 'ACTIVE'
      ? input.proposalRow.status
      : null;
  const proposalDecided = expectedProposalStatus !== null;
  const auditRecorded = input.publishAuditCount >= 1;

  const validBound = input.boundPages.filter(
    (entry) => isBoundPage(entry.page) && entry.page.contentVerified,
  );

  const evoPages = validBound.filter((e) => resolveObservedRouteId(e.page) === 'ops-evolution');
  const proposalShortId = input.proposalId.slice(0, 8);
  const expShortId = input.experimentId.slice(0, 8);
  const expectedExperimentDatasetRef = (
    input.expectedExperimentDatasetRef ?? GOAL_K_DEFAULT_EXPERIMENT_DATASET_REF
  ).trim();

  const hasProposalFormLivePreviews = evoPages.some((entry) => {
    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    return mainText.includes('当前流量上限') && mainText.includes('折合美元');
  });

  const hasUpdatedProposalStatusUi =
    expectedProposalStatus !== null &&
    evoPages.some((entry) =>
      doesEvolutionCaptureShowUpdatedProposalRow(
        extractMainViewSnapshotLines(entry.text),
        input.proposalTitle.trim(),
        proposalShortId,
        expectedProposalStatus,
      ),
    );

  const hasExperimentReportRowsUi = evoPages.some((entry) =>
    doesEvolutionCaptureShowExperimentReportRows(
      extractMainViewSnapshotLines(entry.text),
      input.experimentName.trim(),
      expShortId,
      expectedExperimentDatasetRef,
      input.expectedArmCodes,
    ),
  );

  const goalGVerification = verifyGoalGStateAndUi({
    targetTaskId: input.targetTaskId,
    ...(input.qaTaskId !== undefined ? { qaTaskId: input.qaTaskId } : {}),
    ...(input.baselineTaskIds !== undefined ? { baselineTaskIds: input.baselineTaskIds } : {}),
    ...(input.seededTitle !== undefined ? { seededTitle: input.seededTitle } : {}),
    ...(input.baselineGoal !== undefined ? { baselineGoal: input.baselineGoal } : {}),
    ...(input.baselinePlanVersion !== undefined
      ? { baselinePlanVersion: input.baselinePlanVersion }
      : {}),
    ...(input.requiredStepTitle !== undefined
      ? { requiredStepTitle: input.requiredStepTitle }
      : {}),
    targetTask: input.targetTask,
    targetSteps: input.targetSteps,
    companyTasks: input.companyTasks,
    boundPages: input.boundPages,
  });

  const budgetEnvShortId = input.budgetEnvelopeId.slice(0, 8);
  const budgetLedgerPages = validBound.filter((entry) => {
    const pageKey = entry.page.pageKey ?? entry.page.hashRoute;
    return pageKey === '#/ops/governance?subTab=budgets';
  });
  const hasBudgetLedgerUi = budgetLedgerPages.some((entry) => {
    const mainText = extractMainViewSnapshotLines(entry.text).join('\n');
    return (
      mainText.includes('Budget Ledger') &&
      mainText.includes('Budget Envelopes') &&
      (mainText.includes(input.budgetEnvelopeLabel) || mainText.includes(budgetEnvShortId))
    );
  });

  return finalizeGoalVerification([
    {
      name: 'evolution_proposal_decided_in_pg_with_audit',
      passed: proposalDecided && auditRecorded,
      detail: `proposal=${input.proposalId} status=${input.proposalRow?.status ?? 'MISSING'}, publishCapabilityAllowAudits=${input.publishAuditCount}`,
    },
    {
      name: 'bound_ui_ops_evolution_proposal_report_and_previews',
      passed:
        hasProposalFormLivePreviews && hasUpdatedProposalStatusUi && hasExperimentReportRowsUi,
      detail: `ops-evolution captures=${evoPages.length}, livePreviews(当前流量上限+折合美元)=${hasProposalFormLivePreviews}, updatedProposalStatus=${hasUpdatedProposalStatusUi}, selectedExperimentReportRows(dataset="${expectedExperimentDatasetRef}",arms=${input.expectedArmCodes.join(',')})=${hasExperimentReportRowsUi}`,
    },
    ...goalGVerification.checks,
    {
      name: 'bound_ui_ops_governance_budgets_ledger_verified',
      passed: hasBudgetLedgerUi,
      detail:
        budgetLedgerPages.length === 0
          ? 'Missing bound content-verified capture specifically on #/ops/governance?subTab=budgets'
          : hasBudgetLedgerUi
            ? `Verified #/ops/governance?subTab=budgets displays Budget Ledger and seeded envelope "${input.budgetEnvelopeLabel}"`
            : `Bound #/ops/governance?subTab=budgets capture lacked Budget Ledger / seeded envelope "${input.budgetEnvelopeLabel}"`,
    },
  ]);
}

export const AI_QA_GOALS: Readonly<Record<AiQaGoalId, AiQaGoalDefinition>> = {
  A: {
    id: 'A',
    title: '从自然语言交办新任务到查看交付成果',
    authRole: 'founder',
    needsPostClaimWorkerTicker: true,
    targetRoutes: [
      'home',
      'conversations',
      'conversation-thread',
      'tasks',
      'task-detail',
      'deliverables',
    ],
    userGoalPrompt:
      '作为新上手的业务负责人，请完整走通从交办任务到查看最终交付成果的全链路，并在每个关键页面调用 browser_snapshot 与 browser_take_screenshot 留存 PNG 截图（中途若发现任何体验问题，请记录下来并在最终报告中汇总，切勿在点击「确认并启动任务」与查看交付成果之前提前结束）：1）先观察工作台首页（#/home）并调用 browser_take_screenshot 截图；2）点击左侧导航「AI 总台」（#/conversations）进入对话工作区，在提交前先对 AI 总台总入口调用 browser_snapshot 与 browser_take_screenshot 截图，随后在对话框提交一项调研任务（例如「帮我调研 3 家主流 AI 协作平台的核心能力与定价，并输出产品建议」）；3）在对话中看到 AI 规划方案后，务必点击「确认并启动任务」按钮启动执行，并在进入任务专属对话线程（#/conversations/:threadId）后调用 browser_snapshot 与 browser_take_screenshot 截图；4）等待团队完成推进后，进入新创建任务的详情页（#/tasks/:id）查看进展与产物并调用 browser_take_screenshot 截图；5）最后务必前往交付中心（#/deliverables）打开生成的调研报告预览抽屉，确认抽屉内保留「复制内容」且仅有单一主下载按钮，调用 browser_snapshot 与 browser_take_screenshot 留存 PNG 截图确认后再调用 complete 结束任务。',
    setup: async (app) => {
      const existingRes = await app.pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.task WHERE company_id = $1`,
        [app.companyId],
      );
      return {
        state: {
          baselineTaskIds: existingRes.rows.map((r) => r.id),
        },
      };
    },
    verify: async (ctx) => {
      const checks: Array<{ readonly name: string; readonly passed: boolean; readonly detail: string }> =
        [];
      const baselineIds = new Set(
        Array.isArray(ctx.setupState['baselineTaskIds'])
          ? (ctx.setupState['baselineTaskIds'] as string[])
          : [],
      );
      baselineIds.add(ctx.qaTaskId);

      const tasksRes = await ctx.app.pool.query<{
        readonly id: string;
        readonly title: string;
        readonly status: string;
      }>(
        `SELECT id, title, status
         FROM opc.task
         WHERE company_id = $1
         ORDER BY created_at DESC`,
        [ctx.app.companyId],
      );
      const createdTask = tasksRes.rows.find(
        (t) =>
          !baselineIds.has(t.id) && (t.status === 'VERIFYING' || t.status === 'COMPLETED'),
      );
      checks.push({
        name: 'ui_created_task_progressed',
        passed: createdTask !== undefined,
        detail:
          createdTask !== undefined
            ? `Found UI-created task "${createdTask.title}" (${createdTask.id}) in status ${createdTask.status}`
            : `No UI-created task outside baseline/QA control task reached VERIFYING or COMPLETED (found ${tasksRes.rows.filter((t) => !baselineIds.has(t.id)).map((t) => `${t.title}:${t.status}`).join(', ') || 'none'})`,
      });

      let createdStepTitles: readonly string[] = [];
      let artifactMarkdown = '';
      let artifactLines: readonly string[] = [];
      let artifactVerified = false;
      if (createdTask !== undefined) {
        const stepsRes = await ctx.app.pool.query<{ readonly title: string }>(
          `SELECT title FROM opc.step WHERE company_id = $1 AND task_id = $2`,
          [ctx.app.companyId, createdTask.id],
        );
        createdStepTitles = stepsRes.rows
          .map((r) => r.title.trim())
          .filter((t) => t.length > 0);

        const artRes = await ctx.app.pool.query<{
          readonly artifact_id: string;
          readonly storage_ref: string;
          readonly content_hash: string;
        }>(
          `SELECT av.id AS artifact_id, av.storage_ref, av.content_hash
           FROM opc.step_result sr
           JOIN opc.step s ON s.company_id = sr.company_id AND s.id = sr.step_id
           JOIN opc.artifact_version av ON av.company_id = sr.company_id AND av.id = sr.artifact_id
           WHERE sr.company_id = $1 AND s.task_id = $2
           ORDER BY sr.submitted_at DESC
           LIMIT 1`,
          [ctx.app.companyId, createdTask.id],
        );
        const artRow = artRes.rows[0];
        if (artRow !== undefined) {
          const verifiedBytes = await ctx.app.artifactStore.readVerified(
            artRow.storage_ref,
            artRow.content_hash,
          );
          artifactMarkdown = Buffer.from(verifiedBytes).toString('utf8');
          artifactLines = extractDistinctiveArtifactLines(artifactMarkdown, {
            excludedTitles: [createdTask.title, ...createdStepTitles],
          });
          artifactVerified = verifiedBytes.byteLength > 0 && artifactLines.length > 0;
        }
      }
      checks.push({
        name: 'persisted_artifact_verified',
        passed: artifactVerified,
        detail: artifactVerified
          ? `Verified artifact bytes via LocalArtifactStore (${artifactLines.length} distinctive body lines, sample: "${artifactLines[0]?.slice(0, 40)}")`
          : 'No verified artifact_version with distinctive body excerpts found for UI-created task',
      });

      const boundPages = getBoundPagesWithText(ctx);
      const deliverableUiEvidence =
        createdTask !== undefined && artifactVerified
          ? verifyGoalADeliverableUiEvidence({
              createdTaskId: createdTask.id,
              createdTaskTitle: createdTask.title,
              createdStepTitles,
              artifactMarkdown,
              boundPages,
            })
          : {
              passed: false,
              matchedPageKey: null,
              matchedExcerpt: null,
              distinctiveArtifactLines: [],
              detail:
                'No verified artifact or UI-created task available to verify bound deliverable UI evidence',
            };
      checks.push({
        name: 'bound_ui_deliverable_evidence',
        passed: deliverableUiEvidence.passed,
        detail: deliverableUiEvidence.detail,
      });

      const previewControlsUi = verifyGoalADeliverablesPreviewControlsUi({ boundPages });
      checks.push({
        name: 'bound_ui_deliverables_preview_single_download_and_copy',
        passed: previewControlsUi.passed,
        detail: previewControlsUi.detail,
      });

      return finalizeGoalVerification(checks);
    },
  },

  B: {
    id: 'B',
    title: '发现并回复待澄清问题使任务恢复推进并核查系统设置',
    authRole: 'founder',
    needsPostClaimWorkerTicker: true,
    targetRoutes: ['home', 'approvals', 'tasks', 'task-detail', 'settings'],
    userGoalPrompt:
      '当前有一个因需要你补充业务信息而暂停等待澄清的任务，请从工作台或待我审批/我的任务入口发现它，进入对应界面阅读 AI 提出的问题并调用 browser_take_screenshot 截图，选择或填写明确的回答并提交，确认任务恢复继续推进并截图；最后务必前往「系统设置」（#/settings）页面检查偏好与预算展示是否清晰易懂，并在完成前对「系统设置」（#/settings）调用 browser_snapshot 和 browser_take_screenshot 留存 PNG 截图！',
    setup: async (app) => {
      const stepTitle = GOAL_B_DEFAULT_CLARIFICATION_STEP_TITLE;
      const seeded = await app.seedWaitingUserClarificationTask({
        title: '季度渠道增长策略澄清任务',
        stepTitle,
        question: '本季度优先聚焦哪一类目标客户群体？',
      });
      return {
        state: {
          seededTaskId: seeded.taskId,
          seededStepId: seeded.stepId,
          clarificationId: seeded.clarificationId,
          title: seeded.title,
          stepTitle,
        },
      };
    },
    verify: async (ctx) => {
      const checks: Array<{ readonly name: string; readonly passed: boolean; readonly detail: string }> =
        [];
      const seededTaskId = String(ctx.setupState['seededTaskId'] ?? '');
      const seededStepId = String(ctx.setupState['seededStepId'] ?? '');
      const clarificationId = String(ctx.setupState['clarificationId'] ?? '');
      const seededTaskTitle = String(ctx.setupState['title'] ?? '');
      const clarificationStepTitle = String(
        ctx.setupState['stepTitle'] ?? GOAL_B_DEFAULT_CLARIFICATION_STEP_TITLE,
      );

      const clarRes = await ctx.app.pool.query<{
        readonly status: string;
        readonly answer_text: string | null;
      }>(
        `SELECT status, answer_text
         FROM opc.clarification_request
         WHERE company_id = $1 AND id = $2`,
        [ctx.app.companyId, clarificationId],
      );
      const clarRow = clarRes.rows[0];
      const clarAnswered =
        clarRow?.status === 'ANSWERED' &&
        typeof clarRow.answer_text === 'string' &&
        clarRow.answer_text.trim().length > 0;
      checks.push({
        name: 'clarification_answered_in_pg',
        passed: clarAnswered,
        detail: clarAnswered
          ? `Clarification ${clarificationId} ANSWERED with "${clarRow!.answer_text!.slice(0, 60)}"`
          : `Clarification ${clarificationId} state=${clarRow?.status ?? 'MISSING'}, answer="${clarRow?.answer_text ?? ''}"`,
      });

      const waitRes = await ctx.app.pool.query<{ readonly state: string }>(
        `SELECT state
         FROM opc.wait_registration
         WHERE company_id = $1 AND task_id = $2 AND step_id = $3`,
        [ctx.app.companyId, seededTaskId, seededStepId],
      );
      const waitConsumed = waitRes.rows.some((r) => r.state === 'CONSUMED');
      checks.push({
        name: 'wait_registration_consumed',
        passed: waitConsumed,
        detail: waitConsumed
          ? `Matched wait_registration state=CONSUMED for step ${seededStepId}`
          : `No CONSUMED wait_registration found (states: ${waitRes.rows.map((r) => r.state).join(', ') || 'none'})`,
      });

      const stepRes = await ctx.app.pool.query<{ readonly status: string }>(
        `SELECT status FROM opc.step WHERE company_id = $1 AND id = $2`,
        [ctx.app.companyId, seededStepId],
      );
      const resumedStatuses = new Set([
        'READY_TO_RESUME',
        'DISPATCHED',
        'RUNNING',
        'VERIFYING',
        'SUCCEEDED',
      ]);
      const stepStatus = stepRes.rows[0]?.status ?? 'MISSING';
      const stepResumed = resumedStatuses.has(stepStatus);
      checks.push({
        name: 'step_resumed_in_pg',
        passed: stepResumed,
        detail: `Step ${seededStepId} status=${stepStatus}`,
      });

      const boundPages = getBoundPagesWithText(ctx);
      const boundUiCheck = verifyGoalBPostAnswerUi({
        seededTaskId,
        ...(seededTaskTitle.length > 0 ? { seededTaskTitle } : {}),
        clarificationStepTitle,
        boundPages,
      });
      checks.push({
        name: 'bound_ui_clarification_answered_and_resumed',
        passed: boundUiCheck.passed,
        detail: boundUiCheck.detail,
      });

      return finalizeGoalVerification(checks);
    },
  },

  C: {
    id: 'C',
    title: '职责分离审批高风险外部动作并巡检治理安全空间',
    authRole: 'approver',
    needsPostClaimWorkerTicker: false,
    targetRoutes: ['home', 'approvals', 'ops-governance'],
    userGoalPrompt:
      '作为具备独立审批权限的审批人（与任务发起人职责分离），请完成以下全流程并在每个关键状态调用 browser_snapshot 与 browser_take_screenshot 留存 PNG 截图：1）前往「待我审批」（#/approvals）查看待授权的高风险外部邮件发送动作，展开核对完整业务条款后完成批准决定；2）批准后务必切换到「已处理归档」（#/approvals?tab=history）核查页面顶部徽章是否清晰显示「待办队列已清空」且归档卡片展示该邮件主题，并调用 browser_snapshot 与 browser_take_screenshot 留存截图；3）最后前往 AI 运维空间的「治理与安全控制」（#/ops/governance）核实审批记录与安全护栏状态并截图后再结束任务。',
    setup: async (app) => {
      const emailSubject = 'Q4 竞品调研摘要同步';
      const seeded = await app.seedPendingApprovalAction({
        taskTitle: '外部合作伙伴简报邮件发送审批',
        subject: emailSubject,
      });
      return {
        state: {
          seededTaskId: seeded.taskId,
          approvalId: seeded.approvalId,
          actionIntentId: seeded.actionIntentId,
          title: seeded.title,
          emailSubject,
        },
      };
    },
    verify: async (ctx) => {
      const checks: Array<{ readonly name: string; readonly passed: boolean; readonly detail: string }> =
        [];
      const approvalId = String(ctx.setupState['approvalId'] ?? '');
      const emailSubject = String(ctx.setupState['emailSubject'] ?? 'Q4 竞品调研摘要同步');

      const approvalState = await ctx.app.queryApprovalState(approvalId);
      const approvalActive =
        approvalState !== null &&
        (approvalState.status === 'ACTIVE' || approvalState.status === 'EXHAUSTED') &&
        approvalState.issuerId === ctx.app.approverPrincipalId;
      checks.push({
        name: 'approval_granted_by_approver_sod',
        passed: approvalActive,
        detail:
          approvalState !== null
            ? `Approval ${approvalId} status=${approvalState.status}, issuerId=${approvalState.issuerId ?? 'null'}`
            : `Approval ${approvalId} missing`,
      });

      const auditEntries = await ctx.app.queryAllowAuditEntries({
        operation: 'ApproveAction',
        targetId: approvalId,
        principalId: ctx.app.approverPrincipalId,
      });
      checks.push({
        name: 'approve_action_allow_audit_recorded',
        passed: auditEntries.length >= 1,
        detail: `Found ${auditEntries.length} ALLOW ApproveAction audit entries for approver`,
      });

      const boundPages = getBoundPagesWithText(ctx);
      const hasApprovalsUi = boundPages.some((e) => e.page.routeId === 'approvals');
      const hasGovernanceUi = boundPages.some((e) => e.page.routeId === 'ops-governance');
      checks.push({
        name: 'bound_ui_approvals_and_governance_evidence',
        passed: hasApprovalsUi && hasGovernanceUi,
        detail: `Bound UI evidence: approvals=${hasApprovalsUi}, ops-governance=${hasGovernanceUi}`,
      });

      const historyUi = verifyGoalCApprovalHistoryUi({
        expectedSubject: emailSubject,
        boundPages,
      });
      checks.push({
        name: 'bound_ui_approval_history_cleared_badge_and_subject',
        passed: historyUi.passed,
        detail: historyUi.detail,
      });

      return finalizeGoalVerification(checks);
    },
  },

  D: {
    id: 'D',
    title: '巡检 AI 运维空间：智能体组织、执行运行时、模型路由与记忆知识库',
    authRole: 'founder',
    needsPostClaimWorkerTicker: false,
    targetRoutes: ['ops-agents', 'ops-execution', 'ops-models', 'ops-memory'],
    userGoalPrompt:
      '作为系统管理员，请切换到 AI 运维空间，依次巡检以下全部 4 个页面：「智能体与组织架构」（#/ops/agents）、「执行与运行时」（#/ops/execution）、「模型与智能路由」（#/ops/models）以及「记忆与知识库」（#/ops/memory），重点检查组织/运行态数据的可读性、中英文一致性以及操作引导。完成任务前，务必在全部 4 个页面（#/ops/agents、#/ops/execution、#/ops/models、#/ops/memory）逐一调用 browser_snapshot 和 browser_take_screenshot 留存 PNG 截图（特别是最后一个页面 #/ops/memory 必须完成截图后再结束）！',
    setup: async (app) => {
      const seeded = await app.seedVerifyingTask({
        title: '运维巡检基线任务：季度指标汇总',
      });
      return {
        state: {
          seededTaskId: seeded.taskId,
          seededTitle: seeded.title,
          companyName: app.companyName,
          rootOrgId: app.rootOrgId,
        },
      };
    },
    verify: async (ctx) => {
      const boundPages = getBoundPagesWithText(ctx);
      const companyName = String(ctx.setupState['companyName'] ?? ctx.app.companyName ?? '');
      const rootOrgId = String(ctx.setupState['rootOrgId'] ?? ctx.app.rootOrgId ?? '');
      const result = verifyGoalDUiEvidence({
        boundPages,
        ...(companyName.length > 0 ? { companyName } : {}),
        ...(rootOrgId.length > 0 ? { rootOrgId } : {}),
      });
      return {
        passed: result.passed,
        checks: result.checks,
        failureReasons: result.failureReasons,
      };
    },
  },

  E: {
    id: 'E',
    title: '排查失败任务的错误可读性、恢复路径与系统运维诊断',
    authRole: 'founder',
    needsPostClaimWorkerTicker: false,
    targetRoutes: ['tasks', 'task-detail', 'ops-execution', 'ops-system'],
    userGoalPrompt:
      '有一项任务执行失败了，请依次巡检并在全部 4 个页面调用 browser_snapshot 与 browser_take_screenshot 留存 PNG 截图：1）先到「我的任务」（#/tasks）定位到失败任务并截图；2）点击进入该失败任务的详情页（#/tasks/:id），确认失败原因是否面向业务用户清晰可读且提供明确恢复路径并截图；3）随后巡检「执行与运行时」（#/ops/execution），确认现有「Tasks & Steps」任务列表已优先展示在「Create Task」表单上方并截图；4）最后前往「系统运维」（#/ops/system，保持在 Replay & DR Reliability 子页，当前 0 份备份），重点核查 0 备份时「Execute DR Drill」按钮是否已禁用、「Fence Old Site」旁是否展示明确的旧站点隔离风险警告及离线回放定位辅助，务必在 #/ops/system 调用 browser_snapshot 和 browser_take_screenshot 留存 PNG 截图后再结束任务！',
    setup: async (app) => {
      const failureReason = '上游公开数据源暂时不可用，请检查配置后重新发起或调整范围。';
      const seeded = await app.seedFailedTask({
        title: '外部数据源采集异常演练',
        failureReason,
      });
      return {
        state: {
          failedTaskId: seeded.taskId,
          title: seeded.title,
          failureReason,
        },
      };
    },
    verify: async (ctx) => {
      const failedTaskId = String(ctx.setupState['failedTaskId'] ?? '');
      const failedTaskTitle = String(ctx.setupState['title'] ?? '');
      const failureReason = String(ctx.setupState['failureReason'] ?? '');
      const boundPages = getBoundPagesWithText(ctx);
      const baseResult = verifyGoalEUiEvidence({
        failedTaskId,
        failureReason,
        boundPages,
      });
      const fixResult = verifyGoalEFixSurfacesUi({
        ...(failedTaskTitle.length > 0
          ? { expectedTaskTitle: failedTaskTitle, failedTaskTitle }
          : {}),
        boundPages,
      });
      return finalizeGoalVerification([...baseResult.checks, ...fixResult.checks]);
    },
  },

  F: {
    id: 'F',
    title: '在运维空间接入外部 HTTP MCP 服务并巡检演进实验室',
    authRole: 'founder',
    needsPostClaimWorkerTicker: false,
    targetRoutes: ['ops-capabilities', 'ops-evolution'],
    userGoalPrompt:
      '请先从调用 mcp.qa_browser.browser_snapshot 开始获取当前页面快照，再导航前往 AI 运维空间的「能力注册表与外部 MCP」（#/ops/capabilities）；在自定义 MCP 服务器表单中选择 HTTP 传输方式，填入下方提供的 Server ID 与 URL 并点击连接，连接后点击展开工具列表并调用 browser_snapshot 和 browser_take_screenshot 留存 PNG 截图，确认界面显示 qa_test_mcp 已连接并暴露出 qa_health_ping 和 qa_list_sample_metrics 工具；随后务必导航前往「演进实验室」（#/ops/evolution，当前 0 个实验），核查 Controlled A/B/C 实验区空实验状态下是否展示准确的前置创建指引（明确说明通过 POST /api/experiments 创建实验所需字段 protocolHash、datasetRef、holdoutHash、rubricHash 及注册 BASELINE / VARIANT 实验组），调用 browser_snapshot 和 browser_take_screenshot 留存 PNG 截图后再结束任务！',
    prepareBeforeApp: async () => {
      const mcpServer = await startEphemeralLoopbackMcpServer('qa_test_mcp');
      return {
        allowedHttpOrigins: [mcpServer.origin],
        allowedExternalMcpUrl: mcpServer.url,
        preState: {
          mcpServer,
          mcpUrl: mcpServer.url,
          mcpOrigin: mcpServer.origin,
          serverId: mcpServer.serverId,
        },
        cleanup: async () => {
          await mcpServer.close();
        },
      };
    },
    setup: async (_app, preState) => {
      const mcpUrl = String(preState?.['mcpUrl'] ?? '');
      const serverId = String(preState?.['serverId'] ?? 'qa_test_mcp');
      return {
        state: {
          ...(preState ?? {}),
          mcpUrl,
          serverId,
        },
        promptAddendum: `本轮测试 HTTP MCP 连接参数：Server ID = "${serverId}"，Transport = "http"，URL = "${mcpUrl}"（禁止连接任何其他地址或尝试修改 qa_browser）。`,
      };
    },
    verify: async (ctx) => {
      const checks: Array<{ readonly name: string; readonly passed: boolean; readonly detail: string }> =
        [];
      const serverId = String(ctx.setupState['serverId'] ?? 'qa_test_mcp');
      const mcpServer = ctx.setupState['mcpServer'] as EphemeralLoopbackMcpServerHandle | undefined;

      const servers = ctx.app.externalMcpManager.listServers(ctx.app.companyId);
      const targetServer = servers.find((s) => s.serverId === serverId);
      const toolNames = (targetServer?.tools ?? []).map((t) => t.name);
      const hasBothTools =
        toolNames.some((n) => n.includes('qa_health_ping')) &&
        toolNames.some((n) => n.includes('qa_list_sample_metrics'));

      checks.push({
        name: 'external_mcp_server_connected_with_tools',
        passed:
          targetServer !== undefined &&
          targetServer.status === 'connected' &&
          targetServer.toolCount >= 2 &&
          hasBothTools,
        detail:
          targetServer !== undefined
            ? `server=${targetServer.serverId} status=${targetServer.status} toolCount=${targetServer.toolCount} tools=[${toolNames.join(', ')}]`
            : `Server "${serverId}" not connected in ExternalMcpManager`,
      });

      const serverStats = mcpServer?.getStats();
      const handshakeVerified =
        serverStats !== undefined &&
        serverStats.initializeCount >= 1 &&
        serverStats.toolsListCount >= 1;
      checks.push({
        name: 'loopback_mcp_server_handshake_verified',
        passed: handshakeVerified,
        detail:
          serverStats !== undefined
            ? `initializeCount=${serverStats.initializeCount}, toolsListCount=${serverStats.toolsListCount}`
            : 'Ephemeral loopback MCP server handle missing',
      });

      const boundPages = getBoundPagesWithText(ctx);
      const capabilitiesUi = verifyGoalFCapabilitiesUiEvidence({
        serverId,
        boundPages,
      });
      const evolutionPage = boundPages.find(
        (e) =>
          isBoundPage(e.page) &&
          e.page.contentVerified &&
          resolveObservedRouteId(e.page) === 'ops-evolution',
      );
      checks.push({
        name: 'bound_ui_capabilities_and_evolution_evidence',
        passed: capabilitiesUi.passed && evolutionPage !== undefined,
        detail: `${capabilitiesUi.detail}; ops-evolution=${evolutionPage !== undefined}`,
      });

      const evolutionEmptyGuidance = verifyGoalFEvolutionEmptyGuidanceUi({ boundPages });
      checks.push({
        name: 'bound_ui_evolution_empty_experiment_guidance',
        passed: evolutionEmptyGuidance.passed,
        detail: evolutionEmptyGuidance.detail,
      });

      return finalizeGoalVerification(checks);
    },
  },

  G: {
    id: 'G',
    title: '任务执行中途修改需求并原位升级计划（不新建重复任务）',
    authRole: 'founder',
    needsPostClaimWorkerTicker: true,
    targetRoutes: ['tasks', 'task-detail', 'conversation-thread'],
    userGoalPrompt:
      '有一个进行中的任务「全国季度渠道复盘专项任务」，请先在「我的任务」（#/tasks）中打开该任务详情页（#/tasks/:id）并截图，点击进入该任务的 AI 对话协作（#/conversations/:threadId），在对话中明确提出「请修改任务要求并新增华东区渠道复盘步骤」，等待 AI 给出方案调整建议并截图后点击「确认更新计划并继续执行」；点击确认并返回原任务详情页（#/tasks/:id）之后，务必在原任务详情页（#/tasks/:id）调用 browser_snapshot 和 browser_take_screenshot 留存 PNG 截图，确认页面已可见「华东区渠道复盘」步骤及更新后的新版本计划后再结束任务！',
    setup: async (app) => {
      const seeded = await app.seedLongRunningTaskForModification({
        title: GOAL_G_DEFAULT_TASK_TITLE,
        goal: '整理全国主要区域季度渠道转化基线与重点复盘结论',
        stepTitle: '汇总核心区域渠道转化基线',
        initialStatus: 'VERIFYING',
      });
      const existingRes = await app.pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.task WHERE company_id = $1`,
        [app.companyId],
      );
      return {
        state: {
          targetTaskId: seeded.taskId,
          threadId: seeded.threadId,
          baselinePlanVersion: seeded.planVersion,
          title: seeded.title,
          baselineGoal: seeded.goal,
          baselineTaskIds: existingRes.rows.map((r) => r.id),
        },
      };
    },
    verify: async (ctx) => {
      const targetTaskId = String(ctx.setupState['targetTaskId'] ?? '');
      const baselinePlanVersion = Number(ctx.setupState['baselinePlanVersion'] ?? 1);
      const seededTitle = String(ctx.setupState['title'] ?? GOAL_G_DEFAULT_TASK_TITLE);
      const baselineGoal = String(ctx.setupState['baselineGoal'] ?? '');
      const baselineTaskIds = Array.isArray(ctx.setupState['baselineTaskIds'])
        ? (ctx.setupState['baselineTaskIds'] as unknown[]).filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0,
          )
        : undefined;

      const taskRes = await ctx.app.pool.query<GoalGTaskDbSnapshot>(
        `SELECT id, title, plan_version, goal, status
         FROM opc.task
         WHERE company_id = $1 AND id = $2`,
        [ctx.app.companyId, targetTaskId],
      );
      const stepsRes = await ctx.app.pool.query<GoalGStepDbSnapshot>(
        `SELECT step_key, title, status, plan_version, in_active_plan
         FROM opc.step
         WHERE company_id = $1 AND task_id = $2`,
        [ctx.app.companyId, targetTaskId],
      );
      const companyTasksRes = await ctx.app.pool.query<GoalGTaskDbSnapshot>(
        `SELECT id, title, plan_version, goal, status
         FROM opc.task
         WHERE company_id = $1 AND id <> $2`,
        [ctx.app.companyId, ctx.qaTaskId],
      );

      const boundPages = getBoundPagesWithText(ctx);
      return verifyGoalGStateAndUi({
        targetTaskId,
        qaTaskId: ctx.qaTaskId,
        ...(baselineTaskIds !== undefined ? { baselineTaskIds } : {}),
        seededTitle,
        ...(baselineGoal.length > 0 ? { baselineGoal } : {}),
        baselinePlanVersion,
        requiredStepTitle: GOAL_G_REQUIRED_STEP_TITLE,
        targetTask: taskRes.rows[0],
        targetSteps: stepsRes.rows,
        companyTasks: companyTasksRes.rows,
        boundPages,
      });
    },
  },

  H: {
    id: 'H',
    title: '深度探索 HR 智能体蓝图审批编译与生命周期暂停门控',
    authRole: 'founder',
    needsPostClaimWorkerTicker: false,
    targetRoutes: ['ops-agents'],
    userGoalPrompt:
      '作为组织负责人，请前往 AI 运维空间的「智能体与组织架构」并切换到「智能体招聘与生命周期 (HR & Lifecycle)」子页（#/ops/agents?subTab=hr），端到端完成以下业务操作并在关键状态调用 browser_snapshot 与 browser_take_screenshot 留存 PNG 截图：1）在 Propose Blueprint 表单中起草并提交一个新的 HR 智能体蓝图（例如 blueprintKey 填写 "ops.qa_monitor"，保持非受保护域与有效权限）；2）在蓝图列表中找到下方指定的预置协调者蓝图（DRAFT 状态），点击「Review Approve」完成职责分离审核，随后点击「Compile Manifest」将其编译为 COMPILED 清单；3）在「Agent Retirement Readiness」面板中填入或点选下方指定的 ACTIVE 智能体 UUID，点击「Inspect Readiness」检查 7 项退场门控后，点击「Suspend Agent」将其生命周期置为 SUSPENDED；4）确认编译清单与 SUSPENDED 生命周期状态均已在界面更新后，调用 browser_snapshot 与 browser_take_screenshot 留存 PNG 截图再结束任务。',
    setup: async (app) => {
      const seeded = await app.seedHrLifecycleGoalFixture();
      return {
        state: {
          departmentOrgId: seeded.departmentOrgId,
          departmentName: seeded.departmentName,
          seededBlueprintId: seeded.seededBlueprintId,
          seededBlueprintKey: seeded.seededBlueprintKey,
          targetAgentPrincipalId: seeded.targetAgentPrincipalId,
          targetAgentName: seeded.targetAgentName,
        },
        promptAddendum: `本轮预置 HR 数据（切勿跳过任何一项）：待审批并编译的协调者蓝图 blueprintKey = "${seeded.seededBlueprintKey}"（ID 前缀 ${seeded.seededBlueprintId.slice(0, 8)}）；待检查退场就绪度并暂停的 ACTIVE 智能体 UUID = "${seeded.targetAgentPrincipalId}"（${seeded.targetAgentName}，所属部门：${seeded.departmentName}）。`,
      };
    },
    verify: async (ctx) => {
      const seededBlueprintId = String(ctx.setupState['seededBlueprintId'] ?? '');
      const seededBlueprintKey = String(ctx.setupState['seededBlueprintKey'] ?? 'growth.insight_analyst');
      const targetAgentPrincipalId = String(ctx.setupState['targetAgentPrincipalId'] ?? '');

      const bpRes = await ctx.app.pool.query<GoalHBlueprintDbRow>(
        `SELECT id, blueprint_key, state, author_principal_id
         FROM opc.agent_blueprint_version
         WHERE company_id = $1`,
        [ctx.app.companyId],
      );
      const manifestRes = await ctx.app.pool.query<GoalHManifestDbRow>(
        `SELECT id, blueprint_version_id, state
         FROM opc.agent_manifest_version
         WHERE company_id = $1`,
        [ctx.app.companyId],
      );
      const agentRes = await ctx.app.pool.query<GoalHAgentPrincipalDbRow>(
        `SELECT id, agent_lifecycle, active
         FROM opc.principal
         WHERE company_id = $1 AND id = $2`,
        [ctx.app.companyId, targetAgentPrincipalId],
      );

      const boundPages = getBoundPagesWithText(ctx);
      return verifyGoalHStateAndUi({
        seededBlueprintId,
        seededBlueprintKey,
        targetAgentPrincipalId,
        blueprints: bpRes.rows,
        manifests: manifestRes.rows,
        targetAgent: agentRes.rows[0],
        boundPages,
      });
    },
  },

  I: {
    id: 'I',
    title: '深度探索外部 HTTP MCP 连接失败反馈与恢复接入工具核验',
    authRole: 'founder',
    needsPostClaimWorkerTicker: false,
    targetRoutes: ['ops-capabilities'],
    userGoalPrompt:
      '请前往 AI 运维空间的「能力注册表与外部 MCP」（#/ops/capabilities），严格按先后顺序验证故障反馈与恢复流程并在每一步留存 browser_snapshot 与 browser_take_screenshot 截图：1）先在 Connect Custom MCP Server 表单中选择 HTTP 传输方式，填入下方提供的故障测试 Server ID（qa_fail_mcp）与 /fail 故障地址并点击连接，观察失败提示并确认界面不会误报「已连接」，立即调用 browser_snapshot 与 browser_take_screenshot 留存失败态截图；2）随后通过接入下方提供的健康测试 Server ID（qa_test_mcp）与 /mcp 健康地址完成恢复，等待连接成功后点击展开工具列表，核验 qa_health_ping 与 qa_list_sample_metrics 两个工具的描述对比度与风险/写入提示均清晰可读，再调用 browser_snapshot 与 browser_take_screenshot 留存恢复后截图并结束任务。',
    prepareBeforeApp: async () => {
      const mcpServer = await startEphemeralLoopbackMcpServer('qa_test_mcp');
      return {
        allowedHttpOrigins: [mcpServer.origin],
        allowedExternalMcpUrls: [mcpServer.failUrl, mcpServer.url],
        preState: {
          mcpServer,
          failUrl: mcpServer.failUrl,
          healthyUrl: mcpServer.url,
          failServerId: 'qa_fail_mcp',
          healthyServerId: mcpServer.serverId,
        },
        cleanup: async () => {
          await mcpServer.close();
        },
      };
    },
    setup: async (_app, preState) => {
      const failUrl = String(preState?.['failUrl'] ?? '');
      const healthyUrl = String(preState?.['healthyUrl'] ?? '');
      const failServerId = String(preState?.['failServerId'] ?? 'qa_fail_mcp');
      const healthyServerId = String(preState?.['healthyServerId'] ?? 'qa_test_mcp');
      return {
        state: {
          ...(preState ?? {}),
          failUrl,
          healthyUrl,
          failServerId,
          healthyServerId,
        },
        promptAddendum: `严格按顺序执行：第 1 步（故障演练）：Server ID = "${failServerId}"，Transport = "http"，URL = "${failUrl}"；第 2 步（健康恢复）：Server ID = "${healthyServerId}"，Transport = "http"，URL = "${healthyUrl}"（禁止连接任何其他地址或修改 qa_browser）。`,
      };
    },
    verify: async (ctx) => {
      const failServerId = String(ctx.setupState['failServerId'] ?? 'qa_fail_mcp');
      const healthyServerId = String(ctx.setupState['healthyServerId'] ?? 'qa_test_mcp');
      const mcpServer = ctx.setupState['mcpServer'] as EphemeralLoopbackMcpServerHandle | undefined;
      const servers = ctx.app.externalMcpManager.listServers(ctx.app.companyId);
      const healthySrv = servers.find((s) => s.serverId === healthyServerId);

      const boundPages = getBoundPagesWithText(ctx);
      return verifyGoalIRecoveryStateAndUi({
        failServerId,
        healthyServerId,
        expectedToolSideEffects: GOAL_I_DEFAULT_EXPECTED_TOOL_SIDE_EFFECTS,
        serverStats: mcpServer?.getStats(),
        connectedHealthyServer:
          healthySrv !== undefined
            ? {
                serverId: healthySrv.serverId,
                status: healthySrv.status,
                toolCount: healthySrv.toolCount,
                toolNames: healthySrv.tools.map((t) => t.name),
              }
            : undefined,
        boundPages,
      });
    },
  },

  J: {
    id: 'J',
    title: '深度探索模型路由策略与双语混合 RAG 记忆检索及冲突裁决',
    authRole: 'founder',
    needsPostClaimWorkerTicker: false,
    targetRoutes: ['ops-models', 'ops-memory'],
    userGoalPrompt:
      '作为系统管理员，请依次深度探索「模型与智能路由」和「记忆与知识库」并在每个关键视图留存 browser_snapshot 与 browser_take_screenshot 截图：1）访问 #/ops/models（Model Gateway Catalog 子页），核验模型目录中的「质量分」与「延迟」标尺/单位展示并截图，随后切换到 Resource Optimization（#/ops/models?subTab=routing）子页查看已预置的路由权重策略并截图；2）前往 #/ops/memory，检查表单中 scopeRef 与 rightsRef 的中文辅助说明，随后在 Bilingual Hybrid RAG Search 中输入下方提供的双语关键词执行检索并查看命中结果；3）在 Open Memory Conflicts 列表中查看预置的竞争记忆冲突，点击「Keep A (Archive B)」或「Keep B (Archive A)」完成冲突裁决，待界面更新为 RESOLVED 状态且命中结果可见后，调用 browser_snapshot 与 browser_take_screenshot 留存截图并结束任务。',
    setup: async (app) => {
      const seeded = await app.seedModelsAndMemoryGoalFixture();
      return {
        state: {
          policyId: seeded.policyId,
          policyScope: seeded.policyScope,
          conflictId: seeded.conflictId,
          memoryIdA: seeded.memoryIdA,
          memoryIdB: seeded.memoryIdB,
          memoryATitle: seeded.memoryATitle,
          memoryBTitle: seeded.memoryBTitle,
          scopeRef: seeded.scopeRef,
          factKey: seeded.factKey,
          searchQuery: seeded.searchQuery,
        },
        promptAddendum: `本轮预置数据：模型路由权重策略 scope = "${seeded.policyScope}"；双语混合 RAG 建议检索关键词 = "${seeded.searchQuery}"；待裁决记忆冲突 factKey = "${seeded.factKey}"（scopeRef = "${seeded.scopeRef}"）。`,
      };
    },
    verify: async (ctx) => {
      const conflictId = String(ctx.setupState['conflictId'] ?? '');
      const policyScope = String(ctx.setupState['policyScope'] ?? 'domain:qa_routing');
      const searchQuery =
        String(ctx.setupState['searchQuery'] ?? GOAL_J_DEFAULT_QUERY).trim() ||
        GOAL_J_DEFAULT_QUERY;
      const memoryATitle = String(ctx.setupState['memoryATitle'] ?? '').trim();
      const memoryBTitle = String(ctx.setupState['memoryBTitle'] ?? '').trim();
      const scopeRef = String(ctx.setupState['scopeRef'] ?? '').trim();
      const factKey = String(ctx.setupState['factKey'] ?? '').trim();
      const expectedSeededMemoryTitles = [memoryATitle, memoryBTitle].filter((t) => t.length > 0);
      const expectedSeededMemoryIdentities =
        scopeRef.length > 0 && factKey.length > 0 ? [`${scopeRef} · ${factKey}`] : undefined;

      const conflictRes = await ctx.app.pool.query<GoalJConflictDbRow>(
        `SELECT id, status, winning_memory_id
         FROM opc.memory_conflict
         WHERE company_id = $1 AND id = $2`,
        [ctx.app.companyId, conflictId],
      );

      const boundPages = getBoundPagesWithText(ctx);
      return verifyGoalJStateAndUi({
        conflictId,
        policyScope,
        routingDomainKey: policyScope,
        expectedQuery: searchQuery,
        ...(expectedSeededMemoryTitles.length > 0 ? { expectedSeededMemoryTitles } : {}),
        ...(expectedSeededMemoryIdentities !== undefined
          ? { expectedSeededMemoryIdentities }
          : {}),
        recordedCalls: ctx.recordedCalls,
        conflictRow: conflictRes.rows[0],
        boundPages,
      });
    },
  },

  K: {
    id: 'K',
    title: '深度探索演进提案决策、A/B/C 报告核验、长任务原位修订与预算账本',
    authRole: 'founder',
    needsPostClaimWorkerTicker: true,
    defaultMaxIterations: 52,
    targetRoutes: ['ops-evolution', 'task-detail', 'conversation-thread', 'ops-governance'],
    userGoalPrompt:
      '作为业务与系统负责人，请完整走通演进发布、长任务原位升级与预算账本核查闭环，并在每个关键页面留存 browser_snapshot 与 browser_take_screenshot PNG 截图：1）前往「演进实验室」（#/ops/evolution）：检查新建提案表单中 trafficCapBps 与 Cost Cap 输入框旁的实时换算预览（「当前流量上限」与「折合美元」）；在提案列表中找到下方预置的 EXPERIMENT 提案，选择 CANARY 或 PROMOTE 并点击应用完成授权决策，确认状态变更为 CANARY 或 ACTIVE；随后在 Controlled A/B/C 实验区选择下方预置实验并点击「Evaluate Report」，确认实验各实验组报告数据行渲染完整后调用 browser_snapshot 与 browser_take_screenshot 截图；2）前往预置的长任务详情页（#/tasks/:id），进入其 AI 对话线程（#/conversations/:threadId）提出「请修改任务要求并新增华东区渠道复盘步骤」，点击「确认更新计划并继续执行」，返回原任务详情页确认新增步骤与新版本号且未创建重复任务后截图；3）最后前往「治理与安全控制」的预算账本子页（#/ops/governance?subTab=budgets）核查预置预算包台账，调用 browser_snapshot 与 browser_take_screenshot 留存截图后再结束任务。',
    setup: async (app) => {
      const evoSeeded = await app.seedEvolutionAndBudgetGoalFixture();
      const taskSeeded = await app.seedLongRunningTaskForModification({
        title: GOAL_G_DEFAULT_TASK_TITLE,
        goal: '整理全国主要区域季度渠道转化基线与重点复盘结论',
        stepTitle: '汇总核心区域渠道转化基线',
        initialStatus: 'VERIFYING',
      });
      const existingTasksRes = await app.pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.task WHERE company_id = $1`,
        [app.companyId],
      );
      return {
        state: {
          proposalId: evoSeeded.proposalId,
          proposalTitle: evoSeeded.proposalTitle,
          targetCapabilitySlug: evoSeeded.targetCapabilitySlug,
          experimentId: evoSeeded.experimentId,
          experimentName: evoSeeded.experimentName,
          baselineArmCode: evoSeeded.baselineArmCode,
          variantArmCode: evoSeeded.variantArmCode,
          budgetEnvelopeId: evoSeeded.budgetEnvelopeId,
          budgetEnvelopeLabel: evoSeeded.budgetEnvelopeLabel,
          targetTaskId: taskSeeded.taskId,
          threadId: taskSeeded.threadId,
          baselinePlanVersion: taskSeeded.planVersion,
          title: taskSeeded.title,
          baselineGoal: taskSeeded.goal,
          baselineTaskIds: existingTasksRes.rows.map((r) => r.id),
        },
        promptAddendum: `本轮预置数据：待决策演进提案 = "${evoSeeded.proposalTitle}"（slug=${evoSeeded.targetCapabilitySlug}，可决策为 CANARY 或 PROMOTE）；待评估 A/B/C 实验 = "${evoSeeded.experimentName}"（实验组：${evoSeeded.baselineArmCode}、${evoSeeded.variantArmCode}）；待原位修订的长任务 = "${taskSeeded.title}"（#/tasks/${taskSeeded.taskId}）；待核查预算包 = "${evoSeeded.budgetEnvelopeLabel}"（#/ops/governance?subTab=budgets）。`,
      };
    },
    verify: async (ctx) => {
      const proposalId = String(ctx.setupState['proposalId'] ?? '');
      const proposalTitle = String(ctx.setupState['proposalTitle'] ?? '');
      const experimentId = String(ctx.setupState['experimentId'] ?? '');
      const experimentName = String(ctx.setupState['experimentName'] ?? '');
      const baselineArmCode = String(ctx.setupState['baselineArmCode'] ?? 'arm-a-baseline');
      const variantArmCode = String(ctx.setupState['variantArmCode'] ?? 'arm-b-candidate');
      const budgetEnvelopeId = String(ctx.setupState['budgetEnvelopeId'] ?? '');
      const budgetEnvelopeLabel = String(ctx.setupState['budgetEnvelopeLabel'] ?? '');
      const targetTaskId = String(ctx.setupState['targetTaskId'] ?? '');
      const baselinePlanVersion = Number(ctx.setupState['baselinePlanVersion'] ?? 1);
      const seededTitle = String(ctx.setupState['title'] ?? GOAL_G_DEFAULT_TASK_TITLE);
      const baselineGoal = String(ctx.setupState['baselineGoal'] ?? '');
      const baselineTaskIds = Array.isArray(ctx.setupState['baselineTaskIds'])
        ? (ctx.setupState['baselineTaskIds'] as unknown[]).filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0,
          )
        : undefined;

      const propRes = await ctx.app.pool.query<GoalKProposalDbRow>(
        `SELECT id, status
         FROM opc.change_proposal
         WHERE company_id = $1 AND id = $2`,
        [ctx.app.companyId, proposalId],
      );
      const auditEntries = await ctx.app.queryAllowAuditEntries({
        operation: 'PublishCapability',
        targetId: proposalId,
      });

      const expRes = await ctx.app.pool.query<{ readonly dataset_ref: string }>(
        `SELECT dataset_ref
         FROM opc.experiment
         WHERE company_id = $1 AND id = $2`,
        [ctx.app.companyId, experimentId],
      );
      const expectedExperimentDatasetRef =
        expRes.rows[0]?.dataset_ref?.trim() || GOAL_K_DEFAULT_EXPERIMENT_DATASET_REF;

      const taskRes = await ctx.app.pool.query<GoalGTaskDbSnapshot>(
        `SELECT id, title, plan_version, goal, status
         FROM opc.task
         WHERE company_id = $1 AND id = $2`,
        [ctx.app.companyId, targetTaskId],
      );
      const stepsRes = await ctx.app.pool.query<GoalGStepDbSnapshot>(
        `SELECT step_key, title, status, plan_version, in_active_plan
         FROM opc.step
         WHERE company_id = $1 AND task_id = $2`,
        [ctx.app.companyId, targetTaskId],
      );
      const companyTasksRes = await ctx.app.pool.query<GoalGTaskDbSnapshot>(
        `SELECT id, title, plan_version, goal, status
         FROM opc.task
         WHERE company_id = $1 AND id <> $2`,
        [ctx.app.companyId, ctx.qaTaskId],
      );

      const boundPages = getBoundPagesWithText(ctx);
      return verifyGoalKStateAndUi({
        proposalId,
        proposalTitle,
        proposalRow: propRes.rows[0],
        publishAuditCount: auditEntries.length,
        experimentId,
        experimentName,
        expectedExperimentDatasetRef,
        expectedArmCodes: [baselineArmCode, variantArmCode],
        budgetEnvelopeId,
        budgetEnvelopeLabel,
        targetTaskId,
        qaTaskId: ctx.qaTaskId,
        ...(baselineTaskIds !== undefined ? { baselineTaskIds } : {}),
        seededTitle,
        ...(baselineGoal.length > 0 ? { baselineGoal } : {}),
        baselinePlanVersion,
        requiredStepTitle: GOAL_G_REQUIRED_STEP_TITLE,
        targetTask: taskRes.rows[0],
        targetSteps: stepsRes.rows,
        companyTasks: companyTasksRes.rows,
        boundPages,
      });
    },
  },
};
