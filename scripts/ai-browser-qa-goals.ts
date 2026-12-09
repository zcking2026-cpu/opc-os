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
 * - When `allowedUrl === null` (Goals A–E, G): blocks ALL outbound HTTP MCP fetches.
 * - When `allowedUrl` is set (Goal F): allows ONLY the exact ephemeral loopback
 *   `origin + pathname` with `redirect: 'error'`.
 */
export function createScopedExternalMcpFetchFn(allowedUrl: string | null): ExternalMcpFetchFn {
  if (allowedUrl === null) {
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

  const parsedAllowed = new URL(allowedUrl);
  if (parsedAllowed.protocol !== 'http:' || parsedAllowed.hostname !== '127.0.0.1') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `QA scoped external MCP fetch allowlist must be an http://127.0.0.1 loopback URL, got "${allowedUrl}"`,
    );
  }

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
    if (
      parsedTarget.protocol !== 'http:' ||
      parsedTarget.origin !== parsedAllowed.origin ||
      parsedTarget.pathname !== parsedAllowed.pathname
    ) {
      throw new OpcError(
        'FORBIDDEN',
        `Blocked external HTTP MCP fetch to "${rawTarget}" (allowed: ${parsedAllowed.origin}${parsedAllowed.pathname})`,
      );
    }
    return await globalThis.fetch(input, {
      ...(init ?? {}),
      redirect: 'error',
    });
  };
}

// ---------------------------------------------------------------------------
// Goal F Ephemeral Loopback HTTP JSON-RPC MCP Server
// ---------------------------------------------------------------------------

export interface EphemeralLoopbackMcpServerStats {
  readonly initializeCount: number;
  readonly toolsListCount: number;
  readonly toolsCallCount: number;
}

export interface EphemeralLoopbackMcpServerHandle {
  readonly url: string;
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
    if (req.method !== 'POST' || reqUrl.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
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

  return {
    url,
    origin,
    serverId,
    toolNames: ['qa_health_ping', 'qa_list_sample_metrics'],
    getStats: () => ({
      initializeCount,
      toolsListCount,
      toolsCallCount,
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
// Goals A–G Definitions & Independent Machine Verifiers
// ---------------------------------------------------------------------------

export type AiQaGoalId = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G';
export const ALL_AI_QA_GOAL_IDS: readonly AiQaGoalId[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'] as const;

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
  readonly userGoalPrompt: string;
  prepareBeforeApp?: () => Promise<{
    readonly allowedHttpOrigins?: readonly string[];
    readonly allowedExternalMcpUrl?: string | null;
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
      '作为新上手的业务负责人，请完整走通从交办任务到查看最终交付成果的全链路，并在每个关键页面调用 browser_snapshot 与 browser_take_screenshot 留存 PNG 截图（中途若发现任何体验问题，请记录下来并在最终报告中汇总，切勿在点击「确认并启动任务」与查看交付成果之前提前结束）：1）先观察工作台首页（#/home）并调用 browser_take_screenshot 截图；2）点击左侧导航「AI 总台」（#/conversations）进入对话工作区，在提交前先对 AI 总台总入口调用 browser_snapshot 与 browser_take_screenshot 截图，随后在对话框提交一项调研任务（例如「帮我调研 3 家主流 AI 协作平台的核心能力与定价，并输出产品建议」）；3）在对话中看到 AI 规划方案后，务必点击「确认并启动任务」按钮启动执行，并在进入任务专属对话线程（#/conversations/:threadId）后调用 browser_snapshot 与 browser_take_screenshot 截图；4）等待团队完成推进后，进入新创建任务的详情页（#/tasks/:id）查看进展与产物并调用 browser_take_screenshot 截图；5）最后务必前往交付中心（#/deliverables）打开生成的调研报告正文，调用 browser_snapshot 与 browser_take_screenshot 留存 PNG 截图确认后再调用 complete 结束任务。',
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
      '作为具备独立审批权限的审批人（与任务发起人职责分离），请前往待我审批页面查看待授权的高风险外部邮件发送动作，展开核对完整业务条款后完成批准决定，然后前往 AI 运维空间的「治理与安全控制」（#/ops/governance）核实审批记录与安全护栏状态。',
    setup: async (app) => {
      const seeded = await app.seedPendingApprovalAction({
        taskTitle: '外部合作伙伴简报邮件发送审批',
      });
      return {
        state: {
          seededTaskId: seeded.taskId,
          approvalId: seeded.approvalId,
          actionIntentId: seeded.actionIntentId,
          title: seeded.title,
        },
      };
    },
    verify: async (ctx) => {
      const checks: Array<{ readonly name: string; readonly passed: boolean; readonly detail: string }> =
        [];
      const approvalId = String(ctx.setupState['approvalId'] ?? '');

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
      '有一项任务执行失败了，请依次巡检并在全部 4 个页面调用 browser_snapshot 与 browser_take_screenshot 留存 PNG 截图：1）先到「我的任务」（#/tasks）定位到失败任务并截图；2）点击进入该失败任务的详情页（#/tasks/:id），确认失败原因是否面向业务用户清晰可读且提供明确恢复路径并截图；3）随后巡检「执行与运行时」（#/ops/execution）并截图；4）最后前往「系统运维」（#/ops/system）评估故障排查与系统可靠性信息，务必在 #/ops/system 调用 browser_snapshot 和 browser_take_screenshot 留存 PNG 截图后再结束任务！',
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
      const failureReason = String(ctx.setupState['failureReason'] ?? '');
      const boundPages = getBoundPagesWithText(ctx);
      const result = verifyGoalEUiEvidence({
        failedTaskId,
        failureReason,
        boundPages,
      });
      return {
        passed: result.passed,
        checks: result.checks,
        failureReasons: result.failureReasons,
      };
    },
  },

  F: {
    id: 'F',
    title: '在运维空间接入外部 HTTP MCP 服务并巡检演进实验室',
    authRole: 'founder',
    needsPostClaimWorkerTicker: false,
    targetRoutes: ['ops-capabilities', 'ops-evolution'],
    userGoalPrompt:
      '请先从调用 mcp.qa_browser.browser_snapshot 开始获取当前页面快照，再导航前往 AI 运维空间的「能力注册表与外部 MCP」（#/ops/capabilities）；在自定义 MCP 服务器表单中选择 HTTP 传输方式，填入下方提供的 Server ID 与 URL 并点击连接，等待连接完成后调用 browser_snapshot 和 browser_take_screenshot 留存 PNG 截图，确认界面显示 qa_test_mcp 已连接并暴露出 qa_health_ping 和 qa_list_sample_metrics 工具；随后务必导航前往「演进实验室」（#/ops/evolution），巡检界面可读性并调用 browser_snapshot 和 browser_take_screenshot 留存 PNG 截图后再结束任务！',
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
};
