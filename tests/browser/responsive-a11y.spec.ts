import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import {
  chromium,
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import {
  startIsolatedOpcBrowserApp,
  type IsolatedOpcBrowserApp,
} from './fixtures/opc-test-app.js';

const SCREENSHOT_DIR =
  process.env['OPC_QA_SCREENSHOT_DIR']?.trim() ||
  process.env['OPC_UI_CAPTURE_DIR']?.trim() ||
  '';
const BASELINE_AUDIT_MODE = process.env['OPC_QA_AUDIT_MODE'] === 'baseline';

const VIEWPORTS = [
  { id: 'desktop-1440', label: 'Desktop 1440x900', width: 1440, height: 900, mobile: false },
  { id: 'desktop-1280', label: 'Desktop 1280x800', width: 1280, height: 800, mobile: false },
  { id: 'tablet-768', label: 'Tablet 768x1024', width: 768, height: 1024, mobile: false },
  { id: 'mobile-390', label: 'Mobile 390x844', width: 390, height: 844, mobile: true },
] as const;

/**
 * Strict Zero-Regression Baseline Exceptions (target after Batch 5.2 fixes: empty `[]`).
 * Each entry must pin exact `(ruleId, routeId, viewportId, selector, issueId)`.
 */
const ALLOWED_AXE_EXCEPTIONS: readonly {
  readonly ruleId: string;
  readonly routeId: string;
  readonly viewportId: string;
  readonly selector: string;
  readonly issueId: string;
}[] = [];

interface AxeIssueSummary {
  readonly routeId: string;
  readonly viewportId: string;
  readonly ruleId: string;
  readonly impact: string;
  readonly help: string;
  readonly selectors: readonly string[];
}

interface OverflowFinding {
  readonly routeId: string;
  readonly viewportId: string;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}

interface TouchTargetFinding {
  readonly routeId: string;
  readonly viewportId: string;
  readonly label: string;
  readonly width: number;
  readonly height: number;
}

interface JargonFinding {
  readonly routeId: string;
  readonly viewportId: string;
  readonly matches: readonly string[];
}

interface ComposerOcclusionFinding {
  readonly viewportId: string;
  readonly sendBottom: number;
  readonly navTop: number;
}

interface ResponsiveAuditReport {
  readonly generatedAtIso: string;
  readonly mode: 'baseline' | 'strict';
  readonly axeSeriousOrCritical: readonly AxeIssueSummary[];
  readonly overflowFindings: readonly OverflowFinding[];
  readonly touchTargetFindings: readonly TouchTargetFinding[];
  readonly composerOcclusionFindings: readonly ComposerOcclusionFinding[];
  readonly workspaceJargonFindings: readonly JargonFinding[];
  readonly mixedLanguageOpsRoutes: readonly {
    readonly routeId: string;
    readonly englishHeadingOrNavMatches: readonly string[];
  }[];
}

async function createGuardedContext(
  browser: Browser,
  allowedOrigin: string,
  viewport: { readonly width: number; readonly height: number },
): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport });
  await context.route('**/*', async (route) => {
    const reqUrl = route.request().url();
    if (
      reqUrl.startsWith(allowedOrigin) ||
      reqUrl.startsWith('data:') ||
      reqUrl.startsWith('blob:')
    ) {
      await route.continue();
      return;
    }
    await route.abort('blockedbyclient');
  });
  return context;
}

type AxePageArg = ConstructorParameters<typeof AxeBuilder>[0]['page'];

interface ComputedStyleLike {
  readonly visibility: string;
  readonly display: string;
  readonly color: string;
  readonly outlineStyle: string;
  readonly outlineWidth: string;
  readonly outlineColor: string;
  readonly boxShadow: string;
  readonly borderColor: string;
}

interface DomRectLike {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface DomElementLike {
  readonly tagName: string;
  readonly innerText?: string;
  readonly tabIndex?: number;
  readonly scrollWidth?: number;
  readonly clientWidth?: number;
  scrollLeft?: number;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): DomRectLike;
  contains(other: unknown): boolean;
  matches?(selector: string): boolean;
  closest?(selector: string): DomElementLike | null;
  focus(): void;
}

interface DomGlobalLike {
  readonly sessionStorage: { setItem(k: string, v: string): void };
  readonly document: {
    readonly activeElement: DomElementLike | null;
    readonly documentElement: { readonly scrollWidth: number; readonly clientWidth: number };
    querySelector(sel: string): DomElementLike | null;
    querySelectorAll(sel: string): ArrayLike<DomElementLike>;
  };
  getComputedStyle(el: unknown): ComputedStyleLike;
}

interface FocusVisualSnapshot {
  readonly tagName: string;
  readonly outlineStyle: string;
  readonly outlineWidthPx: number;
  readonly outlineColor: string;
  readonly boxShadow: string;
  readonly borderColor: string;
  readonly wrapperBoxShadow: string | null;
  readonly wrapperBorderColor: string | null;
  readonly matchesFocusVisible: boolean;
}

function isVisibleOutline(
  outlineStyle: string,
  outlineWidthPx: number,
  outlineColor: string,
): boolean {
  if (outlineStyle === 'none' || outlineStyle === 'hidden' || !(outlineWidthPx >= 1)) {
    return false;
  }
  const normalized = outlineColor.trim().toLowerCase();
  return normalized !== 'transparent' && normalized !== 'rgba(0, 0, 0, 0)';
}

function isVisibleBoxShadow(boxShadow: string | null): boolean {
  if (boxShadow === null) {
    return false;
  }
  const trimmed = boxShadow.trim().toLowerCase();
  return (
    trimmed.length > 0 &&
    trimmed !== 'none' &&
    !/^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)/.test(trimmed)
  );
}

async function captureLocatorStyleSnapshot(locator: Locator): Promise<FocusVisualSnapshot> {
  return await locator.evaluate((el) => {
    const g = globalThis as unknown as DomGlobalLike;
    const node = el as unknown as DomElementLike;
    const style = g.getComputedStyle(node);
    const wrap = node.closest?.('.ds-input-wrap') ?? null;
    const wrapStyle = wrap !== null ? g.getComputedStyle(wrap) : null;
    return {
      tagName: node.tagName,
      outlineStyle: style.outlineStyle,
      outlineWidthPx: Number.parseFloat(style.outlineWidth) || 0,
      outlineColor: style.outlineColor,
      boxShadow: style.boxShadow,
      borderColor: style.borderColor,
      wrapperBoxShadow: wrapStyle?.boxShadow ?? null,
      wrapperBorderColor: wrapStyle?.borderColor ?? null,
      matchesFocusVisible: Boolean(node.matches?.(':focus-visible')),
    };
  });
}

async function readActiveFocusSnapshot(page: Page): Promise<FocusVisualSnapshot | null> {
  return await page.evaluate(() => {
    const g = globalThis as unknown as DomGlobalLike;
    const active = g.document.activeElement;
    if (active === null) {
      return null;
    }
    const style = g.getComputedStyle(active);
    const wrap = active.closest?.('.ds-input-wrap') ?? null;
    const wrapStyle = wrap !== null ? g.getComputedStyle(wrap) : null;
    return {
      tagName: active.tagName,
      outlineStyle: style.outlineStyle,
      outlineWidthPx: Number.parseFloat(style.outlineWidth) || 0,
      outlineColor: style.outlineColor,
      boxShadow: style.boxShadow,
      borderColor: style.borderColor,
      wrapperBoxShadow: wrapStyle?.boxShadow ?? null,
      wrapperBorderColor: wrapStyle?.borderColor ?? null,
      matchesFocusVisible: Boolean(active.matches?.(':focus-visible')),
    };
  });
}

function hasVisibleFocusStyle(
  snap: FocusVisualSnapshot,
  resting?: FocusVisualSnapshot,
): boolean {
  const hasIndicator =
    isVisibleOutline(snap.outlineStyle, snap.outlineWidthPx, snap.outlineColor) ||
    isVisibleBoxShadow(snap.boxShadow) ||
    isVisibleBoxShadow(snap.wrapperBoxShadow);
  if (!hasIndicator) {
    return false;
  }
  if (resting === undefined) {
    return true;
  }
  return (
    snap.outlineStyle !== resting.outlineStyle ||
    snap.outlineWidthPx !== resting.outlineWidthPx ||
    snap.outlineColor !== resting.outlineColor ||
    snap.boxShadow !== resting.boxShadow ||
    snap.borderColor !== resting.borderColor ||
    snap.wrapperBoxShadow !== resting.wrapperBoxShadow ||
    snap.wrapperBorderColor !== resting.wrapperBorderColor
  );
}

/**
 * Verifies the active element reached via real keyboard Tab displays a visible,
 * focus-specific indicator (non-none outline >= 1px or visible box-shadow focus ring),
 * polling briefly so short CSS focus-ring transitions settle deterministically.
 */
async function assertVisibleFocusIndicator(
  page: Page,
  contextLabel: string,
  restingSnapshot?: FocusVisualSnapshot,
): Promise<FocusVisualSnapshot> {
  let latest: FocusVisualSnapshot | null = null;
  await expect
    .poll(
      async () => {
        latest = await readActiveFocusSnapshot(page);
        return latest !== null && hasVisibleFocusStyle(latest, restingSnapshot);
      },
      {
        timeout: 2_000,
        message: `Expected visible focus-specific indicator (${contextLabel}); resting=${JSON.stringify(restingSnapshot ?? null)} latest=${JSON.stringify(latest)}`,
      },
    )
    .toBe(true);
  return latest!;
}

async function authenticateContext(
  context: BrowserContext,
  origin: string,
  token: string,
): Promise<void> {
  await context.addInitScript((tok: string) => {
    (globalThis as unknown as DomGlobalLike).sessionStorage.setItem('opc_founder_token', tok);
  }, token);
  const page = await context.newPage();
  await page.goto(`${origin}/#/home`, { waitUntil: 'networkidle' });
  await expect(page.getByText('OPC Browser QA Co').first()).toBeVisible({ timeout: 20_000 });
  await page.close();
}

async function maybeSaveScreenshot(
  page: Page,
  filename: string,
  opts?: { readonly fullPage?: boolean },
): Promise<void> {
  if (SCREENSHOT_DIR.length === 0) {
    return;
  }
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({
    path: join(SCREENSHOT_DIR, filename),
    fullPage: opts?.fullPage ?? true,
  });
}

test.describe('Batch 5.2 — Multi-Viewport (4x) Responsive, Keyboard, Touch & WCAG 2.1 AA Gate', () => {
  let opcApp: IsolatedOpcBrowserApp;
  let browser: Browser;
  let seededTaskId = '';
  const axeViolationsAll: AxeIssueSummary[] = [];
  const overflowFindingsAll: OverflowFinding[] = [];
  const touchTargetFindingsAll: TouchTargetFinding[] = [];
  const composerOcclusionFindingsAll: ComposerOcclusionFinding[] = [];
  const jargonFindingsAll: JargonFinding[] = [];
  const mixedLanguageOps: Array<{
    readonly routeId: string;
    readonly englishHeadingOrNavMatches: readonly string[];
  }> = [];

  test.beforeAll(async () => {
    opcApp = await startIsolatedOpcBrowserApp();
    const seededClar = await opcApp.seedWaitingUserClarificationTask({
      title: '多视口检查任务',
    });
    seededTaskId = seededClar.taskId;
    await opcApp.seedPendingApprovalAction({
      taskTitle: '多视口待审批操作',
    });
    await opcApp.seedVerifyingTask({
      title: '多视口待验收成果',
    });
    await opcApp.seedMultiVerifyingStepsTask({
      title: '多视口双步骤待验收成果',
      stepTitles: ['汇总竞品功能对比报告', '整理季度定价与渠道分析'],
    });

    browser = await chromium.launch({
      headless: true,
      proxy: {
        server: opcApp.proxy.proxyUrl,
        bypass: '<-loopback>',
      },
    });
  });

  test.afterAll(async () => {
    if (SCREENSHOT_DIR.length > 0) {
      const report: ResponsiveAuditReport = {
        generatedAtIso: new Date().toISOString(),
        mode: BASELINE_AUDIT_MODE ? 'baseline' : 'strict',
        axeSeriousOrCritical: axeViolationsAll,
        overflowFindings: overflowFindingsAll,
        touchTargetFindings: touchTargetFindingsAll,
        composerOcclusionFindings: composerOcclusionFindingsAll,
        workspaceJargonFindings: jargonFindingsAll,
        mixedLanguageOpsRoutes: mixedLanguageOps,
      };
      await mkdir(SCREENSHOT_DIR, { recursive: true });
      await writeFile(
        join(SCREENSHOT_DIR, 'responsive-a11y-audit.json'),
        JSON.stringify(report, null, 2),
        'utf8',
      );
    }
    await browser?.close().catch(() => undefined);
    await opcApp?.close().catch(() => undefined);
  });

  test('Login screen: ARIA labels, accessible empty-form error, keyboard Tab focus, and 4-viewport WCAG 2.1 AA', async () => {
    for (const vp of VIEWPORTS) {
      const ctx = await createGuardedContext(browser, opcApp.origin, vp);
      const page = await ctx.newPage();
      try {
        await page.goto(`${opcApp.origin}/`, { waitUntil: 'networkidle' });
        await expect(page.getByRole('heading', { name: '登录 OPC OS' })).toBeVisible();

        // Empty-form submission produces clear accessible validation error with role="alert"
        const loginSubmitBtn = page.getByRole('button', { name: '进入工作空间' });
        await loginSubmitBtn.click();
        const emptyTokenAlert = page
          .getByRole('alert')
          .filter({ hasText: /请输入有效的访问令牌/ })
          .first();
        await expect(emptyTokenAlert).toBeVisible();

        // Keyboard Tab focus traverses intended login controls with visible focus-specific indicators
        const themeToggleBtn = page.getByRole('button', {
          name: /切换为深色模式|切换为浅色模式/,
        });
        const tokenInput = page.getByLabel(/访问令牌/);
        const toggleTokenBtn = page.getByRole('button', { name: /显示令牌|隐藏令牌/ });

        await themeToggleBtn.focus();
        await page.waitForTimeout(160);
        const tokenInputResting = await captureLocatorStyleSnapshot(tokenInput);
        const toggleBtnResting = await captureLocatorStyleSnapshot(toggleTokenBtn);
        const submitBtnResting = await captureLocatorStyleSnapshot(loginSubmitBtn);

        await page.keyboard.press('Tab');
        await expect(tokenInput).toBeFocused();
        await assertVisibleFocusIndicator(page, `login-token-input (${vp.id})`, tokenInputResting);

        await page.keyboard.press('Tab');
        await expect(toggleTokenBtn).toBeFocused();
        await assertVisibleFocusIndicator(page, `login-token-toggle (${vp.id})`, toggleBtnResting);

        await page.keyboard.press('Tab');
        await expect(loginSubmitBtn).toBeFocused();
        await assertVisibleFocusIndicator(page, `login-submit-btn (${vp.id})`, submitBtnResting);

        // Horizontal overflow check
        const dims = await page.evaluate(() => {
          const docEl = (globalThis as unknown as DomGlobalLike).document.documentElement;
          return { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth };
        });
        if (dims.scrollWidth > dims.clientWidth + 1) {
          overflowFindingsAll.push({
            routeId: 'login',
            viewportId: vp.id,
            scrollWidth: dims.scrollWidth,
            clientWidth: dims.clientWidth,
          });
        }

        // axe-core WCAG 2.1 AA check
        const axeRes = await new AxeBuilder({ page: page as unknown as AxePageArg })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        const seriousOrCritical = axeRes.violations.filter(
          (v) => v.impact === 'critical' || v.impact === 'serious',
        );
        for (const v of seriousOrCritical) {
          axeViolationsAll.push({
            routeId: 'login',
            viewportId: vp.id,
            ruleId: v.id,
            impact: v.impact ?? 'serious',
            help: v.help,
            selectors: v.nodes.map((n) => n.target.join(' ')),
          });
        }

        if (vp.id === 'desktop-1440' || vp.id === 'mobile-390') {
          await maybeSaveScreenshot(page, `vp-${vp.id}-login.png`);
        }

        if (!BASELINE_AUDIT_MODE) {
          expect(dims.scrollWidth).toBeLessThanOrEqual(dims.clientWidth + 1);
          expect(seriousOrCritical).toEqual([]);
        }
      } finally {
        await ctx.close();
      }
    }
  });

  test('Authenticated Workspace & Operations routes across 4 viewports: overflow, mobile nav/touch targets, jargon, and WCAG 2.1 AA', async () => {
    const routes: readonly {
      readonly id: string;
      readonly hash: string;
      readonly space: 'workspace' | 'ops';
    }[] = [
      { id: 'home', hash: '#/home', space: 'workspace' },
      { id: 'conversations', hash: '#/conversations', space: 'workspace' },
      { id: 'tasks', hash: '#/tasks', space: 'workspace' },
      { id: 'task-detail', hash: `#/tasks/${seededTaskId}`, space: 'workspace' },
      { id: 'approvals', hash: '#/approvals', space: 'workspace' },
      { id: 'approvals-history', hash: '#/approvals?tab=history', space: 'workspace' },
      { id: 'deliverables', hash: '#/deliverables', space: 'workspace' },
      { id: 'settings', hash: '#/settings', space: 'workspace' },
      { id: 'ops-agents', hash: '#/ops/agents', space: 'ops' },
      { id: 'ops-capabilities', hash: '#/ops/capabilities', space: 'ops' },
      { id: 'ops-models', hash: '#/ops/models', space: 'ops' },
      { id: 'ops-governance', hash: '#/ops/governance', space: 'ops' },
    ];

    const unapprovedAxeFailures: AxeIssueSummary[] = [];
    const overflowFailures: OverflowFinding[] = [];

    for (const vp of VIEWPORTS) {
      const ctx = await createGuardedContext(browser, opcApp.origin, vp);
      try {
        await authenticateContext(ctx, opcApp.origin, opcApp.founderToken);
        const page = await ctx.newPage();

        for (const r of routes) {
          await page.goto(`${opcApp.origin}/${r.hash}`, { waitUntil: 'networkidle' });
          await page.waitForTimeout(250);

          // 1. Horizontal overflow check
          const dims = await page.evaluate(() => {
            const docEl = (globalThis as unknown as DomGlobalLike).document.documentElement;
            return { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth };
          });
          if (dims.scrollWidth > dims.clientWidth + 1) {
            const finding: OverflowFinding = {
              routeId: r.id,
              viewportId: vp.id,
              scrollWidth: dims.scrollWidth,
              clientWidth: dims.clientWidth,
            };
            overflowFindingsAll.push(finding);
            overflowFailures.push(finding);
          }

          // 2. Tablet (768x1024) & Mobile (390x844) navigation drawer reachability, visible Tab focus, click-close & Escape dismissal
          if (vp.width <= 768 && r.id === 'home') {
            const menuBtn = page.getByRole('button', { name: '打开导航菜单' });
            const drawerShotName = vp.mobile
              ? `vp-${vp.id}-mobile-nav-drawer.png`
              : `vp-${vp.id}-nav-drawer.png`;
            if (!BASELINE_AUDIT_MODE) {
              await expect(menuBtn).toBeVisible({ timeout: 5_000 });
              await menuBtn.click();
              const drawer = page.getByRole('dialog');
              await expect(drawer).toBeVisible({ timeout: 5_000 });
              const drawerAiDeskLink = drawer.getByRole('link', { name: 'AI 总台' });
              await expect(drawerAiDeskLink).toBeVisible();
              await expect(drawer.getByRole('link', { name: '我的任务' })).toBeVisible();
              await expect(drawer.getByRole('link', { name: /待我审批/ })).toBeVisible();
              await expect(drawer.getByRole('link', { name: '系统设置' })).toBeVisible();
              // Allow 180ms .ds-drawer slide-in + .ds-overlay fade animation to settle cleanly
              await page.waitForTimeout(280);
              await maybeSaveScreenshot(page, drawerShotName, { fullPage: false });

              // Verify keyboard Tab lands on the intended interactive drawer link with a visible focus indicator
              const wsDrawerLinkResting = await captureLocatorStyleSnapshot(drawerAiDeskLink);
              await page.keyboard.press('Tab');
              await expect(drawerAiDeskLink).toBeFocused();
              const focusState = await page.evaluate(() => {
                const g = globalThis as unknown as DomGlobalLike;
                const dialog = g.document.querySelector('[role="dialog"]');
                const active = g.document.activeElement;
                return {
                  insideDialog: dialog !== null && active !== null && dialog.contains(active),
                  tagName: active?.tagName ?? '',
                };
              });
              expect(focusState.insideDialog).toBe(true);
              expect(focusState.tagName).toBe('A');
              await assertVisibleFocusIndicator(
                page,
                `ws-drawer-ai-desk-link (${vp.id})`,
                wsDrawerLinkResting,
              );

              // Verify reachable, unoccluded close button inside Workspace drawer dismisses it cleanly
              const wsDrawerCloseBtn = drawer.getByRole('button', { name: '关闭' });
              await expect(wsDrawerCloseBtn).toBeVisible({ timeout: 5_000 });
              const wsCloseBox = await wsDrawerCloseBtn.boundingBox();
              expect(
                wsCloseBox,
                `Expected bounding box for Workspace drawer close button on ${vp.id}`,
              ).not.toBeNull();
              expect(wsCloseBox!.width).toBeGreaterThan(0);
              expect(wsCloseBox!.height).toBeGreaterThan(0);
              expect(wsCloseBox!.x).toBeGreaterThanOrEqual(0);
              expect(wsCloseBox!.y).toBeGreaterThanOrEqual(0);
              expect(wsCloseBox!.x + wsCloseBox!.width).toBeLessThanOrEqual(vp.width + 1);
              expect(wsCloseBox!.y + wsCloseBox!.height).toBeLessThanOrEqual(vp.height + 1);
              await wsDrawerCloseBtn.click();
              await expect(drawer).toBeHidden({ timeout: 5_000 });

              // Re-open drawer and follow a navigation link -> route transitions & drawer closes automatically
              await menuBtn.click();
              await expect(drawer).toBeVisible({ timeout: 5_000 });
              await drawer.getByRole('link', { name: '我的任务' }).click();
              await expect(drawer).toBeHidden({ timeout: 5_000 });
              await expect(page).toHaveURL(/#\/tasks$/, { timeout: 5_000 });
              await expect(page.getByRole('heading', { name: '我的任务', level: 1 })).toBeVisible({
                timeout: 10_000,
              });

              // Re-open drawer and verify Escape dismisses it cleanly
              await expect(menuBtn).toBeVisible({ timeout: 5_000 });
              await menuBtn.click();
              await expect(drawer).toBeVisible({ timeout: 5_000 });
              await page.keyboard.press('Escape');
              await expect(drawer).toBeHidden({ timeout: 5_000 });

              // Return cleanly to #/home so subsequent Home checks run on Home DOM
              await page.goto(`${opcApp.origin}/${r.hash}`, { waitUntil: 'networkidle' });
              await expect(page).toHaveURL(/#\/home$/, { timeout: 5_000 });
              await expect(page.locator('main button[type="submit"]').first()).toBeVisible({
                timeout: 10_000,
              });
              await page.waitForTimeout(250);
            } else if (await menuBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
              await menuBtn.click();
              await expect(page.getByRole('dialog')).toBeVisible({ timeout: 5_000 });
              await page.waitForTimeout(280);
              await maybeSaveScreenshot(page, drawerShotName, { fullPage: false });
              await page.keyboard.press('Escape');
              await expect(page.getByRole('dialog')).toBeHidden({ timeout: 5_000 });
            }
          }

          // 2-ops. Tablet (768x1024) & Mobile (390x844) Operations drawer reachability, visible Tab focus, click-close & Escape dismissal
          if (vp.width <= 768 && r.id === 'ops-agents' && !BASELINE_AUDIT_MODE) {
            const opsMenuBtn = page.getByRole('button', { name: '打开运维导航菜单' });
            await expect(opsMenuBtn).toBeVisible({ timeout: 5_000 });
            await opsMenuBtn.click();
            const drawer = page.getByRole('dialog');
            await expect(drawer).toBeVisible({ timeout: 5_000 });
            await expect(drawer.getByRole('link', { name: '智能体与组织' })).toBeVisible();
            const opsCapLink = drawer.getByRole('link', { name: '能力与 MCP' });
            await expect(opsCapLink).toBeVisible();
            await expect(drawer.getByRole('link', { name: '模型与路由' })).toBeVisible();
            await expect(drawer.getByRole('link', { name: /治理与安全/ })).toBeVisible();

            // Verify keyboard Tab lands on the intended Operations drawer link with a visible focus indicator
            const opsDrawerLinkResting = await captureLocatorStyleSnapshot(opsCapLink);
            await page.keyboard.press('Tab');
            await expect(opsCapLink).toBeFocused();
            const focusState = await page.evaluate(() => {
              const g = globalThis as unknown as DomGlobalLike;
              const dialog = g.document.querySelector('[role="dialog"]');
              const active = g.document.activeElement;
              return {
                insideDialog: dialog !== null && active !== null && dialog.contains(active),
                tagName: active?.tagName ?? '',
              };
            });
            expect(focusState.insideDialog).toBe(true);
            expect(focusState.tagName).toBe('A');
            await assertVisibleFocusIndicator(
              page,
              `ops-drawer-capabilities-link (${vp.id})`,
              opsDrawerLinkResting,
            );

            // Verify reachable, unoccluded close button inside Operations drawer dismisses it cleanly
            const opsDrawerCloseBtn = drawer.getByRole('button', { name: '关闭' });
            await expect(opsDrawerCloseBtn).toBeVisible({ timeout: 5_000 });
            const opsCloseBox = await opsDrawerCloseBtn.boundingBox();
            expect(
              opsCloseBox,
              `Expected bounding box for Operations drawer close button on ${vp.id}`,
            ).not.toBeNull();
            expect(opsCloseBox!.width).toBeGreaterThan(0);
            expect(opsCloseBox!.height).toBeGreaterThan(0);
            expect(opsCloseBox!.x).toBeGreaterThanOrEqual(0);
            expect(opsCloseBox!.y).toBeGreaterThanOrEqual(0);
            expect(opsCloseBox!.x + opsCloseBox!.width).toBeLessThanOrEqual(vp.width + 1);
            expect(opsCloseBox!.y + opsCloseBox!.height).toBeLessThanOrEqual(vp.height + 1);
            await opsDrawerCloseBtn.click();
            await expect(drawer).toBeHidden({ timeout: 5_000 });

            // Re-open Operations drawer and follow link -> route transitions & drawer closes automatically
            await opsMenuBtn.click();
            await expect(drawer).toBeVisible({ timeout: 5_000 });
            await drawer.getByRole('link', { name: '能力与 MCP' }).click();
            await expect(drawer).toBeHidden({ timeout: 5_000 });
            await expect(page).toHaveURL(/#\/ops\/capabilities$/, { timeout: 5_000 });
            await expect(
              page.locator('.ops-page-heading').getByRole('heading').first(),
            ).toContainText('Capabilities & Skills', { timeout: 10_000 });

            // Re-open Operations drawer and verify Escape dismisses it cleanly
            await expect(opsMenuBtn).toBeVisible({ timeout: 5_000 });
            await opsMenuBtn.click();
            await expect(drawer).toBeVisible({ timeout: 5_000 });
            await page.keyboard.press('Escape');
            await expect(drawer).toBeHidden({ timeout: 5_000 });

            // Return cleanly to #/ops/agents so subsequent checks run on #/ops/agents DOM
            await page.goto(`${opcApp.origin}/${r.hash}`, { waitUntil: 'networkidle' });
            await expect(page).toHaveURL(/#\/ops\/agents$/, { timeout: 5_000 });
            await expect(
              page.locator('.ops-page-heading').getByRole('heading').first(),
            ).toContainText('智能体与组织架构', { timeout: 10_000 });
            await expect(page.getByText('Root Organization').first()).toBeVisible({
              timeout: 10_000,
            });
            await page.waitForTimeout(250);
          }

          // 2-modal. Real Modal Dialog (Operations Emergency Stop) reachability, bounds, click-cancel & Escape dismissal
          if (
            !BASELINE_AUDIT_MODE &&
            r.id === 'ops-agents' &&
            (vp.id === 'desktop-1440' || vp.id === 'tablet-768' || vp.id === 'mobile-390')
          ) {
            const stopTriggerBtn = page.locator('header button.ops-kill-switch-btn').first();
            await expect(stopTriggerBtn).toBeVisible({ timeout: 10_000 });
            await expect(stopTriggerBtn).toBeEnabled({ timeout: 10_000 });
            await stopTriggerBtn.click();

            const stopDialog = page.getByRole('dialog', { name: '确认紧急止停公司' });
            await expect(stopDialog).toBeVisible({ timeout: 5_000 });
            const dialogBox = await stopDialog.boundingBox();
            expect(
              dialogBox,
              `Expected bounding box for Emergency Stop modal on ${vp.id}`,
            ).not.toBeNull();
            expect(dialogBox!.width).toBeGreaterThan(0);
            expect(dialogBox!.height).toBeGreaterThan(0);
            expect(dialogBox!.x).toBeGreaterThanOrEqual(0);
            expect(dialogBox!.y).toBeGreaterThanOrEqual(0);
            expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(vp.width + 1);
            expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(vp.height + 1);

            const dialogCloseBtn = stopDialog.getByRole('button', { name: '关闭' });
            await expect(dialogCloseBtn).toBeVisible();
            const dialogCloseBox = await dialogCloseBtn.boundingBox();
            expect(dialogCloseBox).not.toBeNull();
            expect(dialogCloseBox!.x + dialogCloseBox!.width).toBeLessThanOrEqual(vp.width + 1);

            const dialogCancelBtn = stopDialog.getByRole('button', { name: '取消' });
            await expect(dialogCancelBtn).toBeVisible();
            const cancelBox = await dialogCancelBtn.boundingBox();
            expect(cancelBox).not.toBeNull();
            expect(cancelBox!.x).toBeGreaterThanOrEqual(0);
            expect(cancelBox!.y).toBeGreaterThanOrEqual(0);
            expect(cancelBox!.x + cancelBox!.width).toBeLessThanOrEqual(vp.width + 1);
            expect(cancelBox!.y + cancelBox!.height).toBeLessThanOrEqual(vp.height + 1);
            if (vp.id === 'desktop-1440' || vp.id === 'mobile-390') {
              await page.waitForTimeout(250);
              await maybeSaveScreenshot(page, `vp-${vp.id}-ops-emergency-stop-dialog.png`);
            }
            await dialogCancelBtn.click();
            await expect(stopDialog).toBeHidden({ timeout: 5_000 });

            // Re-open modal and verify Escape dismissal without triggering an actual stop
            await stopTriggerBtn.click();
            await expect(stopDialog).toBeVisible({ timeout: 5_000 });
            await page.keyboard.press('Escape');
            await expect(stopDialog).toBeHidden({ timeout: 5_000 });
            await expect(stopTriggerBtn).toBeVisible({ timeout: 5_000 });
          }

          // 2a. Touch-target audit (>= 40px) across Workspace (#/home) & Operations (#/ops/agents) at BOTH tablet-768 and mobile-390 (5.2-B F-002)
          if (vp.width <= 768 && (r.id === 'home' || r.id === 'ops-agents')) {
            if (r.id === 'ops-agents' && !BASELINE_AUDIT_MODE) {
              const opsMenuBtn = page.getByRole('button', { name: '打开运维导航菜单' });
              await expect(opsMenuBtn).toBeVisible({ timeout: 5_000 });
              const opsMenuBox = await opsMenuBtn.boundingBox();
              expect(
                opsMenuBox,
                `Expected bounding box for Operations drawer trigger on ${vp.id}`,
              ).not.toBeNull();
              expect(
                opsMenuBox!.width,
                `Expected Operations drawer trigger width >= 40px on ${vp.id}`,
              ).toBeGreaterThanOrEqual(40);
              expect(
                opsMenuBox!.height,
                `Expected Operations drawer trigger height >= 40px on ${vp.id}`,
              ).toBeGreaterThanOrEqual(40);
            }

            const audit = await page.evaluate((includeHomeSubmitCheck: boolean) => {
              const g = globalThis as unknown as DomGlobalLike;
              const topbarNavEls = Array.from(
                g.document.querySelectorAll('header button, header a, nav button, nav a'),
              );
              const smallTargets: Array<{ label: string; width: number; height: number }> = [];
              let checkedTopbarOrNav = 0;

              for (const el of topbarNavEls) {
                const rect = el.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) continue;
                const style = g.getComputedStyle(el);
                if (style.visibility === 'hidden' || style.display === 'none') continue;
                checkedTopbarOrNav += 1;
                if (rect.height < 40 || rect.width < 40) {
                  smallTargets.push({
                    label: (el.getAttribute('aria-label') || el.innerText || el.tagName)
                      .trim()
                      .slice(0, 40),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                  });
                }
              }

              let checkedMainSubmit = 0;
              if (includeHomeSubmitCheck) {
                const submitEls = Array.from(
                  g.document.querySelectorAll('main button[type="submit"]'),
                );
                for (const el of submitEls) {
                  const rect = el.getBoundingClientRect();
                  if (rect.width === 0 || rect.height === 0) continue;
                  const style = g.getComputedStyle(el);
                  if (style.visibility === 'hidden' || style.display === 'none') continue;
                  checkedMainSubmit += 1;
                  if (rect.height < 40 || rect.width < 40) {
                    smallTargets.push({
                      label: (el.getAttribute('aria-label') || el.innerText || el.tagName)
                        .trim()
                        .slice(0, 40),
                      width: Math.round(rect.width),
                      height: Math.round(rect.height),
                    });
                  }
                }
              }

              return { checkedTopbarOrNav, checkedMainSubmit, smallTargets };
            }, r.id === 'home');

            if (!BASELINE_AUDIT_MODE) {
              expect(
                audit.checkedTopbarOrNav,
                `Expected >= 3 visible primary topbar/nav controls on ${r.id} (${vp.id})`,
              ).toBeGreaterThanOrEqual(3);
              if (r.id === 'home') {
                expect(
                  audit.checkedMainSubmit,
                  `Expected >= 1 visible primary submit button on ${r.id} (${vp.id})`,
                ).toBeGreaterThanOrEqual(1);
              }
            }
            for (const t of audit.smallTargets) {
              touchTargetFindingsAll.push({
                routeId: r.id,
                viewportId: vp.id,
                ...t,
              });
            }
          }

          // 2b. Verify chat composer send button is >= 40x40px, strictly above fixed bottom nav, and clickable on <= 768px (UX-001 & 5.2-B F-002)
          if (r.id === 'conversations' && vp.width <= 768) {
            const sendBtn = page.getByRole('button', { name: '发送' }).first();
            const bottomNav = page.locator('.ws-bottom-nav');
            if (!BASELINE_AUDIT_MODE) {
              await expect(sendBtn).toBeVisible({ timeout: 5_000 });
              await expect(bottomNav).toBeVisible({ timeout: 5_000 });
              const sendBox = await sendBtn.boundingBox();
              const navBox = await bottomNav.boundingBox();
              expect(sendBox, `Expected bounding box for 发送 button on ${vp.id}`).not.toBeNull();
              expect(navBox, `Expected bounding box for .ws-bottom-nav on ${vp.id}`).not.toBeNull();
              if (sendBox && navBox && sendBox.y + sendBox.height > navBox.y + 1) {
                composerOcclusionFindingsAll.push({
                  viewportId: vp.id,
                  sendBottom: Math.round(sendBox.y + sendBox.height),
                  navTop: Math.round(navBox.y),
                });
              }
              expect(sendBox!.y + sendBox!.height).toBeLessThanOrEqual(navBox!.y + 1);

              if (sendBox && (sendBox.width < 40 || sendBox.height < 40)) {
                touchTargetFindingsAll.push({
                  routeId: r.id,
                  viewportId: vp.id,
                  label: '发送',
                  width: Math.round(sendBox.width),
                  height: Math.round(sendBox.height),
                });
              }
              expect(
                sendBox!.width,
                `Expected Conversations primary submit button width >= 40px on ${vp.id}`,
              ).toBeGreaterThanOrEqual(40);
              expect(
                sendBox!.height,
                `Expected Conversations primary submit button height >= 40px on ${vp.id}`,
              ).toBeGreaterThanOrEqual(40);

              // Type a non-empty draft to prove 发送 becomes enabled and hit-test clickable (not occluded)
              const composerInput = page.getByLabel('输入消息');
              await expect(composerInput).toBeVisible({ timeout: 5_000 });
              await composerInput.fill('移动端发送按钮可达性验证');
              await expect(sendBtn).toBeEnabled({ timeout: 5_000 });
              await sendBtn.click({ trial: true });
              await composerInput.fill('');
            } else if (
              (await sendBtn.isVisible({ timeout: 3_000 }).catch(() => false)) &&
              (await bottomNav.isVisible({ timeout: 3_000 }).catch(() => false))
            ) {
              const sendBox = await sendBtn.boundingBox();
              const navBox = await bottomNav.boundingBox();
              if (sendBox && navBox && sendBox.y + sendBox.height > navBox.y + 1) {
                composerOcclusionFindingsAll.push({
                  viewportId: vp.id,
                  sendBottom: Math.round(sendBox.y + sendBox.height),
                  navTop: Math.round(navBox.y),
                });
              }
              if (sendBox && (sendBox.width < 40 || sendBox.height < 40)) {
                touchTargetFindingsAll.push({
                  routeId: r.id,
                  viewportId: vp.id,
                  label: '发送',
                  width: Math.round(sendBox.width),
                  height: Math.round(sendBox.height),
                });
              }
            }
          }

          // 2c. Verify Desktop 1440 has direct AI 总台 nav and hides mobile/tablet conversation toggles (UX-007 guard)
          if (vp.id === 'desktop-1440' && r.id === 'home' && !BASELINE_AUDIT_MODE) {
            await expect(page.getByRole('link', { name: 'AI 总台' }).first()).toBeVisible();
          }
          if (vp.id === 'desktop-1440' && r.id === 'conversations' && !BASELINE_AUDIT_MODE) {
            await expect(page.locator('.conv-center-header .conv-mobile-only-btn')).toBeHidden();
            await expect(page.locator('.conv-center-header .conv-tablet-rail-toggle')).toBeHidden();
          }

          // 2d-desktop. Regression (UX-531-06): #/ops/models Quality / Latency cells display explicit scales while preserving Model Gateway Catalog tab
          if (vp.id === 'desktop-1440' && r.id === 'ops-models' && !BASELINE_AUDIT_MODE) {
            const catalogTab = page.getByRole('tab', { name: /Model Gateway Catalog/ });
            await expect(catalogTab).toBeVisible({ timeout: 10_000 });
            const firstModelRow = page.locator('.ds-table tbody tr').first();
            await expect(firstModelRow).toBeVisible({ timeout: 10_000 });
            await expect(firstModelRow).toContainText(/质量分\s+\d+\/100/);
            await expect(firstModelRow).toContainText(/延迟\s+\d+\s*ms/);
          }

          // 2d. Verify scrollable DataTable keyboard Tab focus indicator, genuine horizontal scroll containment & unclipped primary controls on <= 768px (#/ops/models)
          if (
            !BASELINE_AUDIT_MODE &&
            r.id === 'ops-models' &&
            (vp.id === 'tablet-768' || vp.id === 'mobile-390')
          ) {
            const tableScroll = page.locator('.ds-table-scroll[role="region"]').first();
            await expect(tableScroll).toBeVisible({ timeout: 10_000 });
            const tableResting = await captureLocatorStyleSnapshot(tableScroll);

            // Reach the focusable DataTable scroll region via real keyboard Tab so :focus-visible engages
            const catalogTab = page.getByRole('tab', { name: /Model Gateway Catalog/ });
            await expect(catalogTab).toBeVisible({ timeout: 10_000 });
            await catalogTab.focus();
            let reachedTableByTab = false;
            for (let step = 0; step < 6; step += 1) {
              await page.keyboard.press('Tab');
              const isTableActive = await tableScroll.evaluate((el) => {
                const g = globalThis as unknown as DomGlobalLike;
                return g.document.activeElement === (el as unknown as DomElementLike);
              });
              if (isTableActive) {
                reachedTableByTab = true;
                break;
              }
            }
            expect(
              reachedTableByTab,
              `Expected keyboard Tab from Model Gateway Catalog tab to reach .ds-table-scroll on #/ops/models (${vp.id})`,
            ).toBe(true);
            await expect(tableScroll).toHaveAttribute('tabindex', '0');
            await assertVisibleFocusIndicator(page, `ops-models-datatable (${vp.id})`, tableResting);

            // Verify genuine internal horizontal overflow and programmatic scroll with zero page overflow
            const scrollMetrics = await tableScroll.evaluate((el) => {
              const g = globalThis as unknown as DomGlobalLike;
              const htmlEl = el as unknown as DomElementLike;
              htmlEl.scrollLeft = 80;
              return {
                afterScrollLeft: htmlEl.scrollLeft ?? 0,
                tableScrollWidth: htmlEl.scrollWidth ?? 0,
                tableClientWidth: htmlEl.clientWidth ?? 0,
                docScrollWidth: g.document.documentElement.scrollWidth,
                docClientWidth: g.document.documentElement.clientWidth,
              };
            });
            expect(
              scrollMetrics.tableScrollWidth,
              `Expected .ds-table-scroll to overflow horizontally on #/ops/models (${vp.id})`,
            ).toBeGreaterThan(scrollMetrics.tableClientWidth);
            expect(
              scrollMetrics.afterScrollLeft,
              `Expected programmatic scrollLeft = 80 to advance horizontal scroll on #/ops/models (${vp.id})`,
            ).toBeGreaterThan(0);
            expect(scrollMetrics.docScrollWidth).toBeLessThanOrEqual(
              scrollMetrics.docClientWidth + 1,
            );

            // Verify scroll container stays within viewport, cells remain rendered, and visible primary controls are unclipped & operable
            const tableBox = await tableScroll.boundingBox();
            expect(tableBox).not.toBeNull();
            expect(tableBox!.width).toBeGreaterThan(0);
            expect(tableBox!.x + tableBox!.width).toBeLessThanOrEqual(vp.width + 1);

            const firstRowCellBox = await tableScroll
              .locator('tbody tr')
              .first()
              .locator('td')
              .nth(1)
              .boundingBox();
            expect(firstRowCellBox).not.toBeNull();
            expect(firstRowCellBox!.width).toBeGreaterThan(0);
            expect(firstRowCellBox!.height).toBeGreaterThan(0);

            const primaryControls = [
              page.getByRole('button', { name: '打开运维导航菜单' }),
              page.locator('header button.ops-kill-switch-btn').first(),
              page.getByRole('button', { name: '刷新视图' }),
              catalogTab,
            ];
            for (const ctrl of primaryControls) {
              await expect(ctrl).toBeVisible();
              const ctrlBox = await ctrl.boundingBox();
              expect(ctrlBox).not.toBeNull();
              expect(ctrlBox!.width).toBeGreaterThan(0);
              expect(ctrlBox!.height).toBeGreaterThan(0);
              expect(ctrlBox!.x).toBeGreaterThanOrEqual(0);
              expect(ctrlBox!.x + ctrlBox!.width).toBeLessThanOrEqual(vp.width + 1);
              await ctrl.click({ trial: true });
            }

            // Reset scroll position before axe & screenshot checks
            await tableScroll.evaluate((el) => {
              (el as unknown as DomElementLike).scrollLeft = 0;
            });
          }

          // 2e. Verify Desktop 1440 #/ops/capabilities heading contract (5.2-B F-002) & Dark Mode .btn-emerald AA contrast (5.2-B F-006)
          if (vp.id === 'desktop-1440' && r.id === 'ops-capabilities' && !BASELINE_AUDIT_MODE) {
            const capHeading = page.locator('.ops-page-heading').getByRole('heading').first();
            await expect(capHeading).toBeVisible({ timeout: 10_000 });
            await expect(capHeading).toContainText('Capabilities & Skills');

            const emeraldBtn = page.locator('.btn-emerald').first();
            await expect(emeraldBtn).toBeVisible({ timeout: 10_000 });
            await expect(emeraldBtn).toBeEnabled({ timeout: 10_000 });

            const toDarkBtn = page.getByRole('button', { name: '切换至深色模式' });
            await expect(toDarkBtn).toBeVisible({ timeout: 5_000 });
            await toDarkBtn.click();
            await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

            try {
              const darkEmeraldAxe = await new AxeBuilder({ page: page as unknown as AxePageArg })
                .include('.btn-emerald')
                .withRules(['color-contrast'])
                .analyze();
              expect(
                darkEmeraldAxe.passes.some((p) => p.id === 'color-contrast'),
                'Expected axe color-contrast check to evaluate .btn-emerald in dark mode',
              ).toBe(true);
              expect(
                darkEmeraldAxe.violations,
                `Dark mode .btn-emerald color-contrast violations: ${JSON.stringify(darkEmeraldAxe.violations, null, 2)}`,
              ).toEqual([]);
            } finally {
              const toLightBtn = page.getByRole('button', { name: '切换至浅色模式' });
              if (await toLightBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
                await toLightBtn.click();
                await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
              }
            }
          }

          // 2f. Verify Desktop 1440 #/approvals sidebar badge strictly matches page header pending count across multi-step verifying tasks (5.2-B F-003)
          if (vp.id === 'desktop-1440' && r.id === 'approvals' && !BASELINE_AUDIT_MODE) {
            const sidebarBadge = page.locator('.ws-sidebar a[href="#/approvals"] .ds-badge');
            const headerBadge = page.locator('.appr-title-row .ds-badge');
            await expect(sidebarBadge).toBeVisible({ timeout: 10_000 });
            await expect(headerBadge).toBeVisible({ timeout: 10_000 });
            await expect(headerBadge).toHaveText(/共\s+\d+\s+项待处理/, { timeout: 10_000 });

            // Wait for background hydration of clarifications + multi-step verifying deliverables
            // Seeded total: 1 pending approval + 1 single-step verifying + 2 multi-step verifying + 1 open clarification = 5
            await expect
              .poll(
                async () => {
                  const text = (await headerBadge.innerText()).trim();
                  const match = text.match(/共\s*(\d+)\s*项待处理/);
                  return match ? Number(match[1]) : 0;
                },
                { timeout: 10_000 },
              )
              .toBeGreaterThanOrEqual(5);

            const sidebarCount = Number((await sidebarBadge.innerText()).trim());
            const headerText = (await headerBadge.innerText()).trim();
            const headerMatch = headerText.match(/共\s*(\d+)\s*项待处理/);
            const headerCount = headerMatch ? Number(headerMatch[1]) : -1;
            expect(Number.isFinite(sidebarCount) && sidebarCount >= 5).toBe(true);
            expect(sidebarCount).toBe(headerCount);
          }

          // 2g. Verify Approval History category filter pills meet >= 40px touch target on narrow screens (UX-011)
          if (vp.width <= 768 && r.id === 'approvals-history' && !BASELINE_AUDIT_MODE) {
            const filterPills = page.locator('.appr-history-filters button[aria-pressed]');
            const pillCount = await filterPills.count();
            expect(pillCount).toBe(4);
            for (let i = 0; i < pillCount; i += 1) {
              const pillBox = await filterPills.nth(i).boundingBox();
              expect(pillBox, `Expected bounding box for history filter pill #${i} on ${vp.id}`).not.toBeNull();
              expect(
                pillBox!.height,
                `Expected history filter pill #${i} height >= 40px on ${vp.id}`,
              ).toBeGreaterThanOrEqual(40);
            }
          }

          // 2h. Regression (UX-53-05): #/settings must use plain Chinese quota labels and never expose raw maxAgents/maxRequests/maxQueued/maxWaitMs/CAS
          if (r.id === 'settings' && !BASELINE_AUDIT_MODE) {
            await expect(page.getByText('最大并发 AI 成员数').first()).toBeVisible({
              timeout: 10_000,
            });
            const settingsMainText = await page.locator('main').innerText();
            expect(settingsMainText).not.toMatch(
              /\b(maxAgents|maxRequests|maxQueued|maxWaitMs|CAS)\b/,
            );
          }

          // 3. Workspace jargon scan & Operations language audit on 1440x900
          if (vp.id === 'desktop-1440') {
            const visibleText = await page.locator('body').innerText();
            if (r.space === 'workspace') {
              const jargonRegex =
                /\b(FENCING_EPOCH|CONFLICT_CAS|WAITING_APPROVAL|PENDING_REVIEW|principalId|companyId|actionIntentId|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/g;
              const matches = [...new Set(visibleText.match(jargonRegex) ?? [])];
              if (matches.length > 0) {
                jargonFindingsAll.push({ routeId: r.id, viewportId: vp.id, matches });
              }
            } else {
              const englishOpsPatterns = [
                'Agent & Organization',
                'Capabilities & MCP',
                'Models & Budget',
                'Governance & Security',
                'Organization Tree & Hierarchy',
                'Create Department',
                'AI Operations',
              ];
              const hitTerms = englishOpsPatterns.filter((term) => visibleText.includes(term));
              if (hitTerms.length > 0) {
                mixedLanguageOps.push({
                  routeId: r.id,
                  englishHeadingOrNavMatches: hitTerms,
                });
              }
            }
          }

          // 4. axe-core WCAG 2.1 AA scan (wait for any transient button refresh/opacity transition to settle)
          await expect(page.locator('button[aria-busy="true"]')).toHaveCount(0, { timeout: 10_000 });
          await page.waitForTimeout(200);
          const axeRes = await new AxeBuilder({ page: page as unknown as AxePageArg })
            .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
            .analyze();
          const seriousOrCritical = axeRes.violations.filter(
            (v) => v.impact === 'critical' || v.impact === 'serious',
          );
          for (const v of seriousOrCritical) {
            const selectors = v.nodes.map((n) => n.target.join(' '));
            const summary: AxeIssueSummary = {
              routeId: r.id,
              viewportId: vp.id,
              ruleId: v.id,
              impact: v.impact ?? 'serious',
              help: v.help,
              selectors,
            };
            axeViolationsAll.push(summary);

            const isAllowlisted = selectors.every((sel) =>
              ALLOWED_AXE_EXCEPTIONS.some(
                (ex) =>
                  ex.ruleId === v.id &&
                  ex.routeId === r.id &&
                  ex.viewportId === vp.id &&
                  ex.selector === sel,
              ),
            );
            if (!isAllowlisted) {
              unapprovedAxeFailures.push(summary);
            }
          }

          // Capture screenshots across all 4 viewports for key pages
          if (
            ['home', 'conversations', 'tasks', 'approvals', 'ops-agents', 'ops-capabilities'].includes(
              r.id,
            )
          ) {
            await maybeSaveScreenshot(page, `vp-${vp.id}-${r.id}.png`);
          }
        }
      } finally {
        await ctx.close();
      }
    }

    if (!BASELINE_AUDIT_MODE) {
      expect(
        overflowFailures,
        `Horizontal overflow detected: ${JSON.stringify(overflowFailures, null, 2)}`,
      ).toEqual([]);
      expect(
        unapprovedAxeFailures,
        `Unapproved WCAG 2.1 AA serious/critical violations: ${JSON.stringify(unapprovedAxeFailures, null, 2)}`,
      ).toEqual([]);
      expect(
        composerOcclusionFindingsAll,
        `Chat composer occluded by bottom nav: ${JSON.stringify(composerOcclusionFindingsAll, null, 2)}`,
      ).toEqual([]);
      expect(
        touchTargetFindingsAll,
        `Touch targets below minimum 40px threshold (topbar/nav, Home submit & Conversations submit): ${JSON.stringify(touchTargetFindingsAll, null, 2)}`,
      ).toEqual([]);
      expect(
        jargonFindingsAll,
        `Raw UUID or technical jargon leaked in Workspace UI: ${JSON.stringify(jargonFindingsAll, null, 2)}`,
      ).toEqual([]);
      expect(
        mixedLanguageOps,
        `Mixed-language English Operations chrome remaining: ${JSON.stringify(mixedLanguageOps, null, 2)}`,
      ).toEqual([]);
    }
  });

  test('Accessible form error feedback: Task ID lookup, Task submission rejection, and Approval / Verification rejection paths', async () => {
    test.skip(BASELINE_AUDIT_MODE, 'Strict form error feedback checks run outside baseline audit mode');

    const ctx = await createGuardedContext(browser, opcApp.origin, { width: 1440, height: 900 });
    try {
      await authenticateContext(ctx, opcApp.origin, opcApp.founderToken);
      const page = await ctx.newPage();

      // 1. Task ID lookup empty-form client validation error (aria-invalid + role="alert") on #/tasks
      await page.goto(`${opcApp.origin}/#/tasks`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: '按任务 ID 直达' }).click();
      const jumpInput = page.getByLabel('按任务 ID 直达详情');
      await expect(jumpInput).toBeVisible({ timeout: 5_000 });
      await page.getByRole('button', { name: '打开任务详情' }).click();
      await expect(jumpInput).toHaveAttribute('aria-invalid', 'true');
      const jumpAlert = page
        .getByRole('alert')
        .filter({ hasText: '请输入完整的任务 ID 后再直达详情。' })
        .first();
      await expect(jumpAlert).toBeVisible({ timeout: 5_000 });
      await page.locator('.tasks-jump-panel').getByRole('button', { name: '收起' }).click();
      await expect(jumpAlert).toBeHidden({ timeout: 5_000 });

      // 2. Task submission API rejection path (Home -> Conversations POST /api/founder-desk/chat HTTP 422)
      const rejectChatHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
        if (route.request().method() === 'POST') {
          await route.fulfill({
            status: 422,
            contentType: 'application/json',
            body: JSON.stringify({
              error: {
                code: 'VALIDATION_ERROR',
                message: '任务目标缺少必要验收条件，请补充后重试。',
              },
            }),
          });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/founder-desk/chat', rejectChatHandler);
      try {
        await page.goto(`${opcApp.origin}/#/home`, { waitUntil: 'networkidle' });
        const homeComposer = page.getByLabel('描述你想交给 AI 团队完成的工作');
        await expect(homeComposer).toBeVisible({ timeout: 10_000 });
        await homeComposer.fill('提交一份用于验证表单拒绝提示的调研任务');
        const chat422Promise = page.waitForResponse(
          (res) => res.url().includes('/api/founder-desk/chat') && res.status() === 422,
          { timeout: 15_000 },
        );
        await page.getByRole('button', { name: /交给 AI 团队规划|交办给 AI 团队|立即提交/ }).first().click();
        await expect(page).toHaveURL(/#\/conversations/, { timeout: 15_000 });
        const chat422Res = await chat422Promise;
        expect(chat422Res.status()).toBe(422);

        const taskSubmitAlert = page
          .locator('.conv-pending-recovery-bar[role="alert"]')
          .filter({ hasText: /填写的内容格式不完整或存在冲突/ })
          .first();
        await expect(taskSubmitAlert).toBeVisible({ timeout: 10_000 });
        await taskSubmitAlert.getByRole('button', { name: '放弃' }).click();
        await expect(taskSubmitAlert).toBeHidden({ timeout: 5_000 });
      } finally {
        await page.unroute('**/api/founder-desk/chat', rejectChatHandler);
      }

      // 3a. Approval rejection API error path (#/approvals?tab=actions -> POST /api/approvals/:id/approve HTTP 422)
      const rejectApprovalHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
        if (route.request().method() === 'POST') {
          await route.fulfill({
            status: 422,
            contentType: 'application/json',
            body: JSON.stringify({
              error: {
                code: 'VALIDATION_ERROR',
                message: '审批业务条款校验失败，请重新核对后提交。',
              },
            }),
          });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/approvals/*/approve', rejectApprovalHandler);
      try {
        await page.goto(`${opcApp.origin}/#/approvals?tab=actions`, { waitUntil: 'networkidle' });
        const pendingCard = page.locator('article[data-approval-id]').first();
        await expect(pendingCard).toBeVisible({ timeout: 15_000 });
        await pendingCard.getByRole('button', { name: '展开核对完整业务条款' }).click();
        const approveBtn = pendingCard.getByRole('button', { name: '确认批准执行' });
        await expect(approveBtn).toBeEnabled({ timeout: 5_000 });
        await approveBtn.click();

        const confirmDialog = page.getByRole('dialog');
        await expect(confirmDialog).toBeVisible({ timeout: 5_000 });
        const approve422Promise = page.waitForResponse(
          (res) => res.url().includes('/approve') && res.status() === 422,
          { timeout: 15_000 },
        );
        await confirmDialog.getByRole('button', { name: '确认批准执行' }).click();
        const approve422Res = await approve422Promise;
        expect(approve422Res.status()).toBe(422);

        const approvalAlert = page
          .getByRole('alert')
          .filter({ hasText: /审批提交失败.*填写的内容格式不完整或存在冲突/ })
          .first();
        await expect(approvalAlert).toBeVisible({ timeout: 10_000 });
        await expect(approvalAlert).toHaveAttribute('aria-live', 'polite');
        await approvalAlert.getByRole('button', { name: '关闭' }).click();
        await expect(approvalAlert).toBeHidden({ timeout: 5_000 });
        await expect(pendingCard).toBeVisible();
      } finally {
        await page.unroute('**/api/approvals/*/approve', rejectApprovalHandler);
      }

      // 3b. Verification rejection API error path (#/approvals?tab=verifications -> POST /api/steps/:id/verify HTTP 422)
      // Preserves optional verification notes (left empty) and renders scoped accessible ErrorState alert
      const rejectVerifyHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
        if (route.request().method() === 'POST') {
          await route.fulfill({
            status: 422,
            contentType: 'application/json',
            body: JSON.stringify({
              error: {
                code: 'VALIDATION_ERROR',
                message: '交付物验收参数校验未通过。',
              },
            }),
          });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/steps/*/verify', rejectVerifyHandler);
      try {
        await page.goto(`${opcApp.origin}/#/approvals?tab=verifications`, {
          waitUntil: 'networkidle',
        });
        const verifyCard = page.locator('article[data-verify-step-id]').first();
        await expect(verifyCard).toBeVisible({ timeout: 15_000 });
        const verify422Promise = page.waitForResponse(
          (res) => res.url().includes('/verify') && res.status() === 422,
          { timeout: 15_000 },
        );
        await verifyCard.getByRole('button', { name: '验收通过' }).click();
        const verify422Res = await verify422Promise;
        expect(verify422Res.status()).toBe(422);

        const verifyAlert = verifyCard
          .getByRole('alert')
          .filter({ hasText: /提交验收未成功/ })
          .first();
        await expect(verifyAlert).toBeVisible({ timeout: 10_000 });
        await expect(verifyAlert).toContainText('填写的内容格式不完整或存在冲突');
        await verifyAlert.getByRole('button', { name: '关闭错误提示' }).click();
        await expect(verifyAlert).toBeHidden({ timeout: 5_000 });
      } finally {
        await page.unroute('**/api/steps/*/verify', rejectVerifyHandler);
      }
    } finally {
      await ctx.close();
    }
  });

  test('Narrow-screen (768x1024 & 390x844) cross-space navigation depth: 2 clicks from Workspace Home to Operations Capabilities with >= 40px touch target, 0 overflow & WCAG 2.1 AA', async () => {
    test.skip(
      BASELINE_AUDIT_MODE,
      'Strict 2-click narrow-screen cross-space navigation checks run outside baseline audit mode',
    );

    const narrowViewports = VIEWPORTS.filter((vp) => vp.width <= 768);
    expect(narrowViewports.map((vp) => vp.id)).toEqual(['tablet-768', 'mobile-390']);

    // Regression (F-004): above the 768px narrow breakpoint (e.g. 900x900 where the drawer still exists),
    // the 6 narrow-screen Operations shortcuts MUST stay hidden
    const midTabletCtx = await createGuardedContext(browser, opcApp.origin, {
      width: 900,
      height: 900,
    });
    try {
      await authenticateContext(midTabletCtx, opcApp.origin, opcApp.founderToken);
      const page = await midTabletCtx.newPage();

      await page.goto(`${opcApp.origin}/#/home`, { waitUntil: 'networkidle' });
      await expect(page).toHaveURL(/#\/home$/);

      const menuBtn = page.getByRole('button', { name: '打开导航菜单' });
      await expect(menuBtn).toBeVisible({ timeout: 5_000 });
      await menuBtn.click();

      const drawer = page.getByRole('dialog');
      await expect(drawer).toBeVisible({ timeout: 5_000 });
      await expect(drawer.locator('.ws-drawer-ops-section')).not.toBeVisible();
      await expect(drawer.getByRole('navigation', { name: 'AI 运维快捷入口' })).not.toBeVisible();
      for (const label of [
        '智能体与组织',
        '能力与 MCP',
        '模型与路由',
        '执行与运行态',
        '治理与安全',
        '系统运维',
      ]) {
        await expect(drawer.getByRole('link', { name: label })).not.toBeVisible();
      }
    } finally {
      await midTabletCtx.close();
    }

    for (const vp of narrowViewports) {
      const ctx = await createGuardedContext(browser, opcApp.origin, vp);
      try {
        await authenticateContext(ctx, opcApp.origin, opcApp.founderToken);
        const page = await ctx.newPage();

        await page.goto(`${opcApp.origin}/#/home`, { waitUntil: 'networkidle' });
        await expect(page).toHaveURL(/#\/home$/);

        // Click 1: open narrow-screen navigation drawer
        const menuBtn = page.getByRole('button', { name: '打开导航菜单' });
        await expect(menuBtn).toBeVisible({ timeout: 5_000 });
        await menuBtn.click();

        const drawer = page.getByRole('dialog');
        await expect(drawer).toBeVisible({ timeout: 5_000 });

        const opsQuickNav = drawer.getByRole('navigation', { name: 'AI 运维快捷入口' });
        await expect(opsQuickNav).toBeVisible({ timeout: 5_000 });
        for (const label of [
          '智能体与组织',
          '能力与 MCP',
          '模型与路由',
          '执行与运行态',
          '治理与安全',
          '系统运维',
        ]) {
          await expect(opsQuickNav.getByRole('link', { name: label })).toBeVisible();
        }

        const capQuickLink = opsQuickNav.getByRole('link', { name: '能力与 MCP' });
        const capLinkBox = await capQuickLink.boundingBox();
        expect(
          capLinkBox,
          `Expected bounding box for AI 运维快捷入口 link 能力与 MCP on ${vp.id}`,
        ).not.toBeNull();
        expect(
          capLinkBox!.height,
          `Expected 能力与 MCP touch target height >= 40px on ${vp.id}`,
        ).toBeGreaterThanOrEqual(40);
        expect(
          capLinkBox!.width,
          `Expected 能力与 MCP touch target width >= 40px on ${vp.id}`,
        ).toBeGreaterThanOrEqual(40);

        const drawerDims = await page.evaluate(() => {
          const docEl = (globalThis as unknown as DomGlobalLike).document.documentElement;
          return { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth };
        });
        expect(drawerDims.scrollWidth).toBeLessThanOrEqual(drawerDims.clientWidth + 1);

        const drawerAxe = await new AxeBuilder({ page: page as unknown as AxePageArg })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        expect(
          drawerAxe.violations,
          `WCAG 2.1 AA violations with narrow-screen drawer open on ${vp.id}: ${JSON.stringify(drawerAxe.violations, null, 2)}`,
        ).toEqual([]);

        // Click 2: jump directly into Operations -> Capabilities & MCP (#/ops/capabilities)
        await capQuickLink.click();
        await expect(drawer).toBeHidden({ timeout: 5_000 });
        await expect(page).toHaveURL(/#\/ops\/capabilities$/, { timeout: 10_000 });

        const capHeading = page.locator('.ops-page-heading').getByRole('heading').first();
        await expect(capHeading).toBeVisible({ timeout: 10_000 });
        await expect(capHeading).toContainText('Capabilities & Skills');
        await expect(page.locator('button[aria-busy="true"]')).toHaveCount(0, { timeout: 10_000 });
        await page.waitForTimeout(200);

        const destDims = await page.evaluate(() => {
          const docEl = (globalThis as unknown as DomGlobalLike).document.documentElement;
          return { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth };
        });
        expect(destDims.scrollWidth).toBeLessThanOrEqual(destDims.clientWidth + 1);

        const destAxe = await new AxeBuilder({ page: page as unknown as AxePageArg })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        expect(
          destAxe.violations,
          `WCAG 2.1 AA violations on #/ops/capabilities via 2-click nav (${vp.id}): ${JSON.stringify(destAxe.violations, null, 2)}`,
        ).toEqual([]);
      } finally {
        await ctx.close();
      }
    }
  });

  test('Batch 5.3.1 Deep UX Regression Matrix: UX-531-01 (DR Drill), UX-531-02 (Capabilities Contrast & Failed MCP), UX-531-03 (Evolution Live Previews), UX-531-06 (Models Scale), UX-531-07 (Memory Hints & Empty CTA)', async () => {
    test.skip(
      BASELINE_AUDIT_MODE,
      'Strict Batch 5.3.1 UX regression assertions run outside baseline audit mode',
    );

    const desktopCtx = await createGuardedContext(browser, opcApp.origin, {
      width: 1440,
      height: 900,
    });
    try {
      await authenticateContext(desktopCtx, opcApp.origin, opcApp.founderToken);
      const page = await desktopCtx.newPage();

      // 1. UX-531-01: #/ops/system with 0 backups -> Execute DR Drill disabled, backup guidance + Fence Old Site warning + Replay task helper visible
      await page.goto(`${opcApp.origin}/#/ops/system`, { waitUntil: 'networkidle' });
      const executeDrillBtn = page.getByRole('button', { name: 'Execute DR Drill' });
      await expect(executeDrillBtn).toBeVisible({ timeout: 15_000 });
      await expect(executeDrillBtn).toBeDisabled();
      await expect(page.getByTestId('dr-drill-no-backup-hint')).toContainText('请先创建快照备份');
      await expect(page.getByTestId('dr-fence-old-site-warning')).toContainText('脑裂');
      await expect(page.getByTestId('replay-recent-task-helper')).toBeVisible();
      const recentTaskSelect = page.getByLabel('选择近期任务');
      await expect(recentTaskSelect).toBeVisible();
      await recentTaskSelect.selectOption(seededTaskId);
      await expect(page.getByLabel('From ISO (Opt)')).toHaveValue(/^\d{4}-\d{2}-\d{2}T/);

      const systemAxe = await new AxeBuilder({ page: page as unknown as AxePageArg })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(
        systemAxe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious'),
        `WCAG 2.1 AA violations on #/ops/system: ${JSON.stringify(systemAxe.violations, null, 2)}`,
      ).toEqual([]);

      // 2. UX-531-02: #/ops/capabilities -> expanded tool description high contrast (not #cbd5e1), risk/write hints, failed MCP connect never says "已连接"
      const mockHealthyServer = {
        serverId: 'qa_ui_mcp',
        displayName: 'QA UI Verification MCP',
        transport: 'http' as const,
        preset: null,
        status: 'connected' as const,
        url: 'http://127.0.0.1:41000/mcp',
        toolCount: 2,
        tools: [
          {
            name: 'mcp.qa_ui_mcp.qa_health_ping',
            remoteName: 'qa_health_ping',
            description: 'Read-only health probe returning deterministic QA status.',
            riskTier: 'T1' as const,
            sideEffect: 'read' as const,
          },
          {
            name: 'mcp.qa_ui_mcp.qa_publish_note',
            remoteName: 'qa_publish_note',
            description: 'Writes an external note requiring operator review.',
            riskTier: 'T3' as const,
            sideEffect: 'write' as const,
          },
        ],
        lastError: null,
        connectedAtIso: '2026-12-09T00:00:00.000Z',
      };
      const mockFailedServer = {
        serverId: 'qa_fail_mcp',
        displayName: 'QA Failing MCP',
        transport: 'http' as const,
        preset: null,
        status: 'error' as const,
        url: 'http://127.0.0.1:41000/fail',
        toolCount: 0,
        tools: [],
        lastError: 'HTTP 503 Service Unavailable',
        connectedAtIso: null,
      };
      let includeFailedServer = false;

      const mcpRouteHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
        const req = route.request();
        if (req.method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              servers: includeFailedServer
                ? [mockHealthyServer, mockFailedServer]
                : [mockHealthyServer],
              totalExternalTools: 2,
              browserProfilesBaseDir: '/tmp/qa-profiles',
            }),
          });
          return;
        }
        if (req.method() === 'POST') {
          includeFailedServer = true;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ server: mockFailedServer }),
          });
          return;
        }
        await route.continue();
      };
      await page.route('**/api/mcp/servers', mcpRouteHandler);
      try {
        await page.goto(`${opcApp.origin}/#/ops/capabilities`, { waitUntil: 'networkidle' });
        const expandToolsBtn = page.getByRole('button', { name: '查看已发现工具 (2)' });
        await expect(expandToolsBtn).toBeVisible({ timeout: 15_000 });
        await expandToolsBtn.click();

        const descCells = page.getByTestId('mcp-tool-description');
        await expect(descCells).toHaveCount(2);
        await expect(descCells.first()).toContainText('Read-only health probe');

        const computedDescColor = await descCells.first().evaluate((el) => {
          const g = globalThis as unknown as DomGlobalLike;
          return g.getComputedStyle(el).color;
        });
        expect(computedDescColor).not.toBe('rgb(203, 213, 225)');

        // Risk tier & side-effect hints visible
        const toolsTable = page.locator('.mcp-tools-table');
        await expect(toolsTable).toContainText('T1 低风险');
        await expect(toolsTable).toContainText('read (只读)');
        await expect(toolsTable).toContainText('T3 高风险需审批');
        await expect(toolsTable).toContainText('write (可写入)');

        const capTableAxe = await new AxeBuilder({ page: page as unknown as AxePageArg })
          .include('.mcp-tools-table')
          .withRules(['color-contrast'])
          .analyze();
        expect(
          capTableAxe.violations,
          `MCP tools table color-contrast violations: ${JSON.stringify(capTableAxe.violations, null, 2)}`,
        ).toEqual([]);

        // Attempt failed HTTP MCP connect -> banner must report failure and NEVER say "已连接"
        await page.getByRole('tab', { name: 'HTTP' }).click();
        await page.getByLabel('Server ID *').fill('qa_fail_mcp');
        await page.getByLabel('Endpoint URL *').fill('http://127.0.0.1:41000/fail');
        await page.getByRole('button', { name: '连接 HTTP MCP Server' }).click();

        const connectNotice = page.getByTestId('mcp-connect-notice');
        await expect(connectNotice).toBeVisible({ timeout: 10_000 });
        await expect(connectNotice).toContainText('连接失败');
        await expect(connectNotice).toContainText('HTTP 503 Service Unavailable');
        await expect(connectNotice).not.toContainText('已连接');
      } finally {
        await page.unroute('**/api/mcp/servers', mcpRouteHandler);
      }

      // 3. UX-531-03: #/ops/evolution -> live trafficCapBps & Cost Cap previews + empty A/B/C experiments guidance
      await page.goto(`${opcApp.origin}/#/ops/evolution`, { waitUntil: 'networkidle' });
      const trafficPreview = page.getByTestId('evolution-traffic-cap-preview');
      const costPreview = page.getByTestId('evolution-cost-cap-preview');
      await expect(trafficPreview).toBeVisible({ timeout: 15_000 });
      await expect(trafficPreview).toContainText('10.00%');
      await expect(costPreview).toContainText('$0.50');

      await page.getByLabel('trafficCapBps').fill('2500');
      await expect(trafficPreview).toContainText('25.00%');
      await page.getByLabel('Cost Cap (µUSD)').fill('750000');
      await expect(costPreview).toContainText('$0.75');

      const emptyExperiments = page.getByTestId('evolution-experiments-empty-guidance');
      await expect(emptyExperiments).toBeVisible();
      await expect(emptyExperiments).toContainText('POST /api/experiments');
      await expect(emptyExperiments).toContainText('name');
      await expect(emptyExperiments).toContainText('protocolHash');
      await expect(emptyExperiments).toContainText('datasetRef');
      await expect(emptyExperiments).toContainText('holdoutHash');
      await expect(emptyExperiments).toContainText('rubricHash');
      await expect(emptyExperiments).toContainText('BASELINE');
      await expect(emptyExperiments).toContainText('VARIANT');

      const evolutionAxe = await new AxeBuilder({ page: page as unknown as AxePageArg })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(
        evolutionAxe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious'),
        `WCAG 2.1 AA violations on #/ops/evolution: ${JSON.stringify(evolutionAxe.violations, null, 2)}`,
      ).toEqual([]);

      // 4. UX-531-07: #/ops/memory -> Chinese hints for scopeRef/rightsRef/Tombstone, widened inputs, empty catalog CTA focuses creation input
      await page.goto(`${opcApp.origin}/#/ops/memory`, { waitUntil: 'networkidle' });
      await expect(page.getByTestId('memory-scope-hint')).toContainText(
        '记忆作用域，例如 company / team / project',
      );
      await expect(page.getByTestId('memory-rights-hint')).toContainText(
        '访问权限范围，例如 internal / public',
      );
      await expect(page.getByTestId('memory-tombstone-hint')).toContainText('软删除并追溯引用链');

      const scopeInputBox = await page.getByLabel('scopeRef').boundingBox();
      expect(scopeInputBox).not.toBeNull();
      expect(scopeInputBox!.width).toBeGreaterThanOrEqual(220);

      const createFirstMemoryBtn = page.getByRole('button', { name: '去录入第一条记忆' });
      await expect(createFirstMemoryBtn).toBeVisible({ timeout: 10_000 });
      await createFirstMemoryBtn.click();
      await expect(page.getByLabel('Title (EN / 中文)')).toBeFocused();

      const memoryAxe = await new AxeBuilder({ page: page as unknown as AxePageArg })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(
        memoryAxe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious'),
        `WCAG 2.1 AA violations on #/ops/memory: ${JSON.stringify(memoryAxe.violations, null, 2)}`,
      ).toEqual([]);
    } finally {
      await desktopCtx.close();
    }

    // 5. Verify zero horizontal overflow at mobile 390x844 on modified Ops routes (#/ops/system, #/ops/evolution, #/ops/memory)
    const mobileCtx = await createGuardedContext(browser, opcApp.origin, {
      width: 390,
      height: 844,
    });
    try {
      await authenticateContext(mobileCtx, opcApp.origin, opcApp.founderToken);
      const page = await mobileCtx.newPage();
      for (const hash of ['#/ops/system', '#/ops/evolution', '#/ops/memory'] as const) {
        await page.goto(`${opcApp.origin}/${hash}`, { waitUntil: 'networkidle' });
        await page.waitForTimeout(200);
        const dims = await page.evaluate(() => {
          const docEl = (globalThis as unknown as DomGlobalLike).document.documentElement;
          return { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth };
        });
        expect(
          dims.scrollWidth,
          `Horizontal overflow on ${hash} at 390x844 (scrollWidth=${dims.scrollWidth}, clientWidth=${dims.clientWidth})`,
        ).toBeLessThanOrEqual(dims.clientWidth + 1);
      }
    } finally {
      await mobileCtx.close();
    }
  });

  test('F-002 Regression: Offline Replay recent-task picker lists newest task first even with >100 older same-priority tasks while overview.tasks keeps priority-first order', async () => {
    test.skip(
      BASELINE_AUDIT_MODE,
      'Strict F-002 newest-first replay picker assertion runs outside baseline audit mode',
    );

    // Seed 105 older same-priority tasks (exceeding both the 12-item picker and the 100-row overview.tasks cap)
    const olderIds: string[] = [];
    for (let i = 1; i <= 105; i += 1) {
      olderIds.push(randomUUID());
    }
    await opcApp.pool.query(
      `INSERT INTO opc.task (
         company_id, id, created_by_principal_id, title, goal, status, priority, created_at, updated_at
       )
       SELECT
         $1::uuid,
         u.id,
         $2::uuid,
         '历史同优先级任务 #' || u.ord,
         '验证超过 100 条历史任务时离线回放选择器仍优先显示最新任务',
         'DRAFT',
         500,
         clock_timestamp() - interval '3 hours' + make_interval(secs => u.ord),
         clock_timestamp() - interval '3 hours' + make_interval(secs => u.ord)
       FROM unnest($3::uuid[]) WITH ORDINALITY AS u(id, ord)`,
      [opcApp.companyId, opcApp.founderPrincipalId, olderIds],
    );

    const newestTaskId = randomUUID();
    const newestTaskTitle = '最新离线回放定位目标任务';
    await opcApp.pool.query(
      `INSERT INTO opc.task (
         company_id, id, created_by_principal_id, title, goal, status, priority, created_at, updated_at
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4, 'Newest task for replay picker verification', 'READY', 500,
         clock_timestamp() + interval '1 minute',
         clock_timestamp() + interval '1 minute'
       )`,
      [opcApp.companyId, newestTaskId, opcApp.founderPrincipalId, newestTaskTitle],
    );

    // Verify GET /api/overview preserves priority-first overview.tasks (omitting newest beyond 100 older same-priority rows)
    // while returning bounded newest-first recentTasks with newestTaskId at index 0
    const overviewRes = await fetch(`${opcApp.origin}/api/overview`, {
      headers: { authorization: `Bearer ${opcApp.founderToken}` },
    });
    expect(overviewRes.status).toBe(200);
    const overviewJson = (await overviewRes.json()) as {
      readonly tasks: readonly { readonly taskId: string }[];
      readonly recentTasks: readonly { readonly taskId: string; readonly title: string }[];
    };
    expect(overviewJson.tasks).toHaveLength(100);
    expect(overviewJson.tasks[0]?.taskId).toBe(olderIds[0]);
    expect(overviewJson.tasks.some((t) => t.taskId === newestTaskId)).toBe(false);
    expect(overviewJson.recentTasks).toHaveLength(12);
    expect(overviewJson.recentTasks[0]).toMatchObject({
      taskId: newestTaskId,
      title: newestTaskTitle,
    });

    const ctx = await createGuardedContext(browser, opcApp.origin, {
      width: 1440,
      height: 900,
    });
    try {
      await authenticateContext(ctx, opcApp.origin, opcApp.founderToken);
      const page = await ctx.newPage();
      await page.goto(`${opcApp.origin}/#/ops/system`, { waitUntil: 'networkidle' });

      const recentTaskSelect = page.getByLabel('选择近期任务');
      await expect(recentTaskSelect).toBeVisible({ timeout: 15_000 });

      const options = recentTaskSelect.locator('option');
      await expect(options).toHaveCount(13, { timeout: 10_000 });
      await expect(options.nth(1)).toHaveAttribute('value', newestTaskId);
      await expect(options.nth(1)).toContainText(newestTaskTitle);

      await recentTaskSelect.selectOption(newestTaskId);
      await expect(page.getByLabel('From ISO (Opt)')).toHaveValue(/^\d{4}-\d{2}-\d{2}T/);
    } finally {
      await ctx.close();
    }
  });

  test('F-006 Regression: Seeded open memory conflict on #/ops/memory resolves via Keep A to RESOLVED and displays the winner', async () => {
    test.skip(
      BASELINE_AUDIT_MODE,
      'Strict F-006 memory conflict resolution assertion runs outside baseline audit mode',
    );

    const seededMem = await opcApp.seedModelsAndMemoryGoalFixture({
      scopeRef: 'org:qa-conflict-retest',
      factKey: 'qa.dedup.threshold',
    });
    // PG16 opc.memory_conflict stores pair canonically with memory_id_a < memory_id_b
    const [canonicalMemoryIdA, canonicalMemoryIdB] = [
      seededMem.memoryIdA,
      seededMem.memoryIdB,
    ].sort() as [string, string];

    const ctx = await createGuardedContext(browser, opcApp.origin, {
      width: 1440,
      height: 900,
    });
    try {
      await authenticateContext(ctx, opcApp.origin, opcApp.founderToken);
      const page = await ctx.newPage();
      await page.goto(`${opcApp.origin}/#/ops/memory`, { waitUntil: 'networkidle' });

      const conflictCard = page
        .locator('.ledger-card')
        .filter({ hasText: `${seededMem.scopeRef} · ${seededMem.factKey}` })
        .first();
      await expect(conflictCard).toBeVisible({ timeout: 15_000 });
      await expect(conflictCard).toContainText('OPEN');
      await expect(conflictCard).toContainText(`A: ${canonicalMemoryIdA}`);
      await expect(conflictCard).toContainText(`B: ${canonicalMemoryIdB}`);

      const keepAButton = conflictCard.getByRole('button', { name: 'Keep A (Archive B)' });
      await expect(keepAButton).toBeVisible();
      await expect(keepAButton).toBeEnabled();

      const resolveRespPromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/memory/conflicts/${seededMem.conflictId}/resolve`) &&
          res.request().method() === 'POST' &&
          res.status() === 200,
        { timeout: 15_000 },
      );
      await keepAButton.click();
      const resolveResp = await resolveRespPromise;
      expect(resolveResp.status()).toBe(200);

      await expect(conflictCard).toContainText('RESOLVED', { timeout: 15_000 });
      await expect(conflictCard).toContainText(`Winner: ${canonicalMemoryIdA}`);
      await expect(conflictCard.getByRole('button', { name: /Keep [AB]/ })).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Open Memory Conflicts (0)' })).toBeVisible({
        timeout: 10_000,
      });

      // Verify resolved conflict & winner persist after full page reload
      await page.reload({ waitUntil: 'networkidle' });
      const reloadedCard = page
        .locator('.ledger-card')
        .filter({ hasText: `${seededMem.scopeRef} · ${seededMem.factKey}` })
        .first();
      await expect(reloadedCard).toBeVisible({ timeout: 15_000 });
      await expect(reloadedCard).toContainText('RESOLVED');
      await expect(reloadedCard).toContainText(`Winner: ${canonicalMemoryIdA}`);
    } finally {
      await ctx.close();
    }
  });

  test('Batch 3 Migrated Ops Sub-Tabs & 8/8 Drawer Quick Nav: smoke, overflow, and WCAG 2.1 AA', async () => {
    test.skip(
      BASELINE_AUDIT_MODE,
      'Strict migrated Ops sub-tab smoke and a11y assertions run outside baseline audit mode',
    );

    const migratedSubTabs = [
      {
        id: 'proactive',
        hash: '#/ops/execution?subTab=proactive',
        tabName: /Proactive & Attention/,
        headingText: 'Bounded Fixed-UTC Proactive Missions',
      },
      {
        id: 'compute',
        hash: '#/ops/execution?subTab=compute',
        tabName: /Compute Pools & GPU Leases/,
        headingText: 'Heterogeneous Compute Pools, Worker Nodes & GPU Leases',
      },
      {
        id: 'attention',
        hash: '#/ops/governance?subTab=attention',
        tabName: /注意力收件箱与静默策略/,
        headingText: 'Founder Attention Inbox',
      },
      {
        id: 'distillation',
        hash: '#/ops/evolution?subTab=distillation',
        tabName: /Model Distillation & Lineage/,
        headingText: 'Vertical Model Distillation Research',
      },
      {
        id: 'routing',
        hash: '#/ops/models?subTab=routing',
        tabName: /Resource Optimization/,
        headingText: 'Resource Optimization — Routing Weight Policies',
      },
    ] as const;

    const desktopCtx = await createGuardedContext(browser, opcApp.origin, {
      width: 1440,
      height: 900,
    });
    const desktopErrors: string[] = [];
    try {
      await authenticateContext(desktopCtx, opcApp.origin, opcApp.founderToken);
      const page = await desktopCtx.newPage();
      page.on('pageerror', (err) => desktopErrors.push(err.message));

      for (const item of migratedSubTabs) {
        await page.goto(`${opcApp.origin}/${item.hash}`, { waitUntil: 'networkidle' });
        await page.waitForTimeout(200);

        const activeTab = page.getByRole('tab', { name: item.tabName });
        await expect(activeTab).toBeVisible({ timeout: 15_000 });
        await expect(activeTab).toHaveAttribute('aria-selected', 'true');
        await expect(page.getByText(item.headingText).first()).toBeVisible({ timeout: 15_000 });

        const dims = await page.evaluate(() => {
          const docEl = (globalThis as unknown as DomGlobalLike).document.documentElement;
          return { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth };
        });
        expect(
          dims.scrollWidth,
          `Desktop overflow on ${item.hash}`,
        ).toBeLessThanOrEqual(dims.clientWidth + 1);

        const axeRes = await new AxeBuilder({ page: page as unknown as AxePageArg })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
          .analyze();
        const seriousOrCritical = axeRes.violations.filter(
          (v) => v.impact === 'critical' || v.impact === 'serious',
        );
        expect(
          seriousOrCritical,
          `WCAG 2.1 AA violations on ${item.hash}: ${JSON.stringify(seriousOrCritical, null, 2)}`,
        ).toEqual([]);
      }
      expect(desktopErrors).toEqual([]);
    } finally {
      await desktopCtx.close();
    }

    const mobileCtx = await createGuardedContext(browser, opcApp.origin, {
      width: 390,
      height: 844,
    });
    const mobileErrors: string[] = [];
    try {
      await authenticateContext(mobileCtx, opcApp.origin, opcApp.founderToken);
      const page = await mobileCtx.newPage();
      page.on('pageerror', (err) => mobileErrors.push(err.message));

      // Verify mobile Workspace drawer covers all 8/8 Ops quick-entry categories (incl. memory & evolution)
      // and clicking the two newly added entries actually navigates & dismisses the drawer
      await page.goto(`${opcApp.origin}/#/home`, { waitUntil: 'networkidle' });
      const menuBtn = page.getByRole('button', { name: '打开导航菜单' });
      await expect(menuBtn).toBeVisible({ timeout: 10_000 });
      await menuBtn.click();
      const drawer = page.getByRole('dialog');
      await expect(drawer).toBeVisible({ timeout: 5_000 });
      const opsQuickLinks = drawer.getByRole('navigation', { name: 'AI 运维快捷入口' }).getByRole('link');
      await expect(opsQuickLinks).toHaveCount(8);
      const memoryQuickLink = drawer.getByRole('link', { name: '记忆与知识库' });
      const evolutionQuickLink = drawer.getByRole('link', { name: '演进实验室' });
      await expect(memoryQuickLink).toBeVisible();
      await expect(evolutionQuickLink).toBeVisible();

      await memoryQuickLink.click();
      await expect(page).toHaveURL(/#\/ops\/memory$/, { timeout: 10_000 });
      await expect(drawer).toBeHidden({ timeout: 5_000 });

      await page.goto(`${opcApp.origin}/#/home`, { waitUntil: 'networkidle' });
      await expect(menuBtn).toBeVisible({ timeout: 10_000 });
      await menuBtn.click();
      await expect(drawer).toBeVisible({ timeout: 5_000 });
      await drawer.getByRole('link', { name: '演进实验室' }).click();
      await expect(page).toHaveURL(/#\/ops\/evolution$/, { timeout: 10_000 });
      await expect(drawer).toBeHidden({ timeout: 5_000 });

      for (const item of migratedSubTabs) {
        await page.goto(`${opcApp.origin}/${item.hash}`, { waitUntil: 'networkidle' });
        await page.waitForTimeout(200);
        await expect(page.getByText(item.headingText).first()).toBeVisible({ timeout: 15_000 });

        const dims = await page.evaluate(() => {
          const docEl = (globalThis as unknown as DomGlobalLike).document.documentElement;
          return { scrollWidth: docEl.scrollWidth, clientWidth: docEl.clientWidth };
        });
        expect(
          dims.scrollWidth,
          `Mobile 390x844 overflow on ${item.hash}`,
        ).toBeLessThanOrEqual(dims.clientWidth + 1);
      }
      expect(mobileErrors).toEqual([]);
    } finally {
      await mobileCtx.close();
    }
  });
});
