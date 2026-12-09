import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { startLoopbackAllowlistProxy } from './fixtures/loopback-proxy.js';
import {
  startIsolatedOpcBrowserApp,
  type IsolatedOpcBrowserApp,
} from './fixtures/opc-test-app.js';

const SCREENSHOT_DIR =
  process.env['OPC_QA_SCREENSHOT_DIR']?.trim() ||
  process.env['OPC_UI_CAPTURE_DIR']?.trim() ||
  '';

async function maybeCapture(page: Page, filename: string): Promise<void> {
  if (SCREENSHOT_DIR.length === 0) {
    return;
  }
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SCREENSHOT_DIR, filename), fullPage: true });
}

async function createGuardedContext(
  browser: Browser,
  allowedOrigin: string,
  viewport = { width: 1440, height: 900 },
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

async function loginViaUi(page: Page, origin: string, token: string): Promise<void> {
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: '登录 OPC OS' })).toBeVisible();
  await page.getByLabel(/访问令牌/).fill(token);
  await page.getByRole('button', { name: '进入工作空间' }).click();
  await expect(page.getByText('OPC Browser QA Co').first()).toBeVisible({ timeout: 20_000 });
}

test.describe('Batch 5.2 — Core User Journeys (A–E) & Fail-Closed Loopback Boundary', () => {
  let opcApp: IsolatedOpcBrowserApp;
  let browser: Browser;

  test.beforeAll(async () => {
    opcApp = await startIsolatedOpcBrowserApp();
    browser = await chromium.launch({
      headless: true,
      proxy: {
        server: opcApp.proxy.proxyUrl,
        bypass: '<-loopback>',
      },
    });
  });

  test.afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await opcApp?.close().catch(() => undefined);
  });

  test('Loopback Isolation: proxy enforces fixtureOrigin-only traffic across direct, 302 redirect, and subresource probes', async () => {
    // 1. Verify real OPC Console app traffic traverses the fail-closed proxy positively
    opcApp.proxy.resetStats();
    const normalCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await normalCtx.newPage();
      await page.goto(`${opcApp.origin}/`, { waitUntil: 'networkidle' });
      await expect(page.getByRole('heading', { name: '登录 OPC OS' })).toBeVisible();
      expect(opcApp.proxy.getStats().allowedCount).toBeGreaterThan(0);
    } finally {
      await normalCtx.close();
    }

    // 2. Spin up a dedicated allowed server + denied listener with NO context.route masking proxy attribution
    let deniedHits = 0;
    const deniedServer = createServer((_req, res) => {
      deniedHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('denied-listener-reached');
    });
    await new Promise<void>((r) => deniedServer.listen(0, '127.0.0.1', () => r()));
    const deniedPort = (deniedServer.address() as AddressInfo).port;
    const deniedOrigin = `http://127.0.0.1:${deniedPort}`;

    const probeAllowedServer = createServer((req, res) => {
      if (req.url === '/redirect-out') {
        res.writeHead(302, { Location: `${deniedOrigin}/redirected` });
        res.end();
        return;
      }
      if (req.url === '/subresource-page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <h1>Probe Page</h1>
          <img id="blocked-img" src="${deniedOrigin}/pixel.png" />
          <script>
            window.__fetchResult = fetch('${deniedOrigin}/api').then(r => r.status).catch(e => 'err:' + e.message);
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((r) => probeAllowedServer.listen(0, '127.0.0.1', () => r()));
    const probeAllowedPort = (probeAllowedServer.address() as AddressInfo).port;
    const probeAllowedOrigin = `http://127.0.0.1:${probeAllowedPort}`;

    const isolatedProxy = await startLoopbackAllowlistProxy({ allowedPort: probeAllowedPort });
    const probeBrowser = await chromium.launch({
      headless: true,
      proxy: {
        server: isolatedProxy.proxyUrl,
        bypass: '<-loopback>',
      },
    });
    try {
      const ctx = await probeBrowser.newContext();
      const page = await ctx.newPage();

      // Direct navigation to denied origin -> proxy returns 403, denied listener receives 0 requests
      const directRes = await page.goto(`${deniedOrigin}/direct`, { waitUntil: 'domcontentloaded' });
      expect(directRes?.status()).toBe(403);
      expect(deniedHits).toBe(0);

      // 302 redirect from allowed origin toward denied origin -> proxy returns 403 on follow-up target
      const redirectRes = await page.goto(`${probeAllowedOrigin}/redirect-out`, {
        waitUntil: 'domcontentloaded',
      });
      expect(redirectRes?.status()).toBe(403);
      expect(deniedHits).toBe(0);

      // Subresource <img> + fetch from allowed origin toward denied origin -> proxy blocks with 403
      await page.goto(`${probeAllowedOrigin}/subresource-page`, { waitUntil: 'networkidle' });
      const fetchOutcome = await page.evaluate(async () => {
        const win = globalThis as unknown as { __fetchResult?: Promise<unknown> };
        return await win.__fetchResult;
      });
      expect([403, 'err:Failed to fetch'].some((v) => String(fetchOutcome).startsWith(String(v)))).toBe(
        true,
      );
      expect(deniedHits).toBe(0);

      const proxyStats = isolatedProxy.getStats();
      expect(proxyStats.allowedCount).toBeGreaterThanOrEqual(2);
      const deniedForTarget = proxyStats.deniedEntries.filter(
        (entry) => entry.status === 403 && entry.targetHostPort === `127.0.0.1:${deniedPort}`,
      );
      expect(deniedForTarget.length).toBeGreaterThanOrEqual(3);
      await ctx.close();
    } finally {
      await probeBrowser.close();
      await isolatedProxy.close();
      await new Promise<void>((r) => probeAllowedServer.close(() => r()));
      await new Promise<void>((r) => deniedServer.close(() => r()));
    }
  });

  test('Journey A — User Workspace: Login -> Home -> AI总台 -> Create Research Task -> Execute -> Verify PASS -> Close COMPLETED -> Open Deliverable', async () => {
    const context = await createGuardedContext(browser, opcApp.origin);
    const page = await context.newPage();
    try {
      await loginViaUi(page, opcApp.origin, opcApp.founderToken);
      await maybeCapture(page, 'journey-a-01-home.png');

      // Submit preliminary request from Home Composer -> hands off into AI 总台 (#/conversations)
      const composer = page.getByLabel('描述你想交给 AI 团队完成的工作');
      await expect(composer).toBeVisible();
      await composer.fill('帮我先起草一份 AI 竞品初版方案');
      await page.getByRole('button', { name: /交给 AI 团队规划|交办给 AI 团队|立即提交/ }).first().click();

      // Should land inside AI 总台对话 and receive first structured task proposal
      await expect(page).toHaveURL(/#\/conversations/);
      const launchButtons = page.getByRole('button', { name: '确认并启动任务' });
      await expect(launchButtons).toHaveCount(1, { timeout: 25_000 });

      // Generate a SECOND proposal in the same general conversation BEFORE launching the second one
      const generalChatInput = page.getByLabel('输入消息');
      await expect(generalChatInput).toBeVisible({ timeout: 10_000 });
      await generalChatInput.fill('帮我做一份 AI 竞品深度调研报告，对比 3 家主流平台并给出定价建议');
      await page.getByRole('button', { name: '发送' }).click();
      await expect(launchButtons).toHaveCount(2, { timeout: 25_000 });
      await maybeCapture(page, 'journey-a-02-conversations-proposal.png');

      // Confirm ONLY the second structured proposal to create & start task
      const generalThreadUrl = page.url();
      await launchButtons.nth(1).click();
      await expect(page.getByText('已确认并启动').first()).toBeVisible({ timeout: 20_000 });
      await expect(page).toHaveURL(/#\/conversations\/[0-9a-f-]{36}/i, { timeout: 15_000 });
      expect(page.url()).not.toBe(generalThreadUrl);

      // Reload the launched task thread to verify server persistence of per-turn dispatch binding
      await page.reload({ waitUntil: 'domcontentloaded' });

      // Regression (UX-53-01 / F-001): ONLY the selected proposal shows "已确认并启动" + "查看任务详情";
      // the earlier unselected draft copied into the task thread renders as read-only "历史草案 · 未启动"
      const taskThreadProposalCards = page.locator('.conv-proposal-card');
      await expect(taskThreadProposalCards).toHaveCount(2, { timeout: 15_000 });

      const unselectedDraftCard = taskThreadProposalCards.nth(0);
      await expect(unselectedDraftCard).toContainText('历史草案 · 未启动');
      await expect(unselectedDraftCard).not.toContainText('已确认并启动');
      await expect(unselectedDraftCard.getByRole('button', { name: '确认并启动任务' })).toHaveCount(0);
      await expect(unselectedDraftCard.getByRole('button', { name: '查看任务详情' })).toHaveCount(0);

      const selectedLaunchedCard = taskThreadProposalCards.nth(1);
      await expect(selectedLaunchedCard).toContainText('已确认并启动');
      await expect(selectedLaunchedCard).not.toContainText('历史草案 · 未启动');
      await expect(selectedLaunchedCard.getByRole('button', { name: '查看任务详情' })).toHaveCount(1);
      await expect(selectedLaunchedCard.getByRole('button', { name: '确认并启动任务' })).toHaveCount(0);

      await expect(page.getByText('已确认并启动')).toHaveCount(1);
      await expect(page.getByRole('button', { name: '确认并启动任务' })).toHaveCount(0);

      // Regression (F-002): a fresh proposal generated inside an active task conversation must keep
      // interactive launch controls ("确认并启动任务") instead of being mislabeled as "历史草案 · 未启动"
      const taskThreadChatInput = page.getByLabel('输入消息');
      await expect(taskThreadChatInput).toBeVisible({ timeout: 10_000 });
      await taskThreadChatInput.fill('请另外规划一份开发者生态定价分析报告');
      await page.getByRole('button', { name: '发送' }).click();

      await expect(taskThreadProposalCards).toHaveCount(3, { timeout: 25_000 });
      const freshProposalCard = taskThreadProposalCards.nth(2);
      await expect(freshProposalCard).not.toContainText('历史草案 · 未启动');
      await expect(freshProposalCard).not.toContainText('已确认并启动');
      await expect(
        freshProposalCard.getByRole('button', { name: '确认并启动任务' }),
      ).toBeVisible();
      await expect(
        freshProposalCard.getByRole('button', { name: '确认并启动任务' }),
      ).toBeEnabled();

      // Reload the active task thread to verify server persistence preserves seeded vs fresh distinction
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(taskThreadProposalCards).toHaveCount(3, { timeout: 15_000 });
      await expect(taskThreadProposalCards.nth(0)).toContainText('历史草案 · 未启动');
      await expect(
        taskThreadProposalCards.nth(0).getByRole('button', { name: '确认并启动任务' }),
      ).toHaveCount(0);
      await expect(taskThreadProposalCards.nth(1)).toContainText('已确认并启动');
      await expect(
        taskThreadProposalCards.nth(1).getByRole('button', { name: '确认并启动任务' }),
      ).toHaveCount(0);
      await expect(taskThreadProposalCards.nth(2)).not.toContainText('历史草案 · 未启动');
      await expect(taskThreadProposalCards.nth(2)).not.toContainText('已确认并启动');
      await expect(
        taskThreadProposalCards.nth(2).getByRole('button', { name: '确认并启动任务' }),
      ).toBeVisible();
      await expect(
        taskThreadProposalCards.nth(2).getByRole('button', { name: '确认并启动任务' }),
      ).toBeEnabled();

      // Deterministically execute background worker step so deliverable is produced -> VERIFYING
      await opcApp.tickWorkersOnce();

      // Open Task Detail and verify produced deliverable & verification workflow
      await page.getByRole('button', { name: /查看完整任务详情|查看任务详情|任务详情/ }).first().click();
      await expect(page).toHaveURL(/#\/tasks\//);
      const taskDetailUrl = page.url();
      const createdTaskId = taskDetailUrl.match(/#\/tasks\/([^/?#]+)/)?.[1] ?? '';
      expect(createdTaskId.length).toBeGreaterThan(0);
      await expect(page.getByText('AI 竞品深度调研').first()).toBeVisible({ timeout: 15_000 });
      await maybeCapture(page, 'journey-a-03-task-verifying.png');

      // Approve step verification via Task Detail directly, or via Approvals -> Verifications tab
      const passBtnInDetail = page.getByRole('button', { name: '验收通过' }).first();
      if (await passBtnInDetail.isVisible({ timeout: 5_000 }).catch(() => false)) {
        await passBtnInDetail.click();
      } else {
        await page.goto(`${opcApp.origin}/#/approvals?tab=verifications`, {
          waitUntil: 'domcontentloaded',
        });
        const verifyBtn = page.getByRole('button', { name: '验收通过' }).first();
        await expect(verifyBtn).toBeVisible({ timeout: 15_000 });
        await verifyBtn.click();
        await expect(verifyBtn).toBeHidden({ timeout: 15_000 });
        await page.goto(taskDetailUrl, { waitUntil: 'domcontentloaded' });
      }

      // Exercise real Task Detail closure action ("确认结案") to reach terminal COMPLETED
      const closeTaskBtn = page.getByRole('button', { name: '确认结案' });
      await expect(closeTaskBtn).toBeVisible({ timeout: 15_000 });
      const closeRespPromise = page.waitForResponse(
        (resp) =>
          resp.request().method() === 'POST' &&
          resp.url().includes(`/tasks/${createdTaskId}`) &&
          resp.status() >= 200 &&
          resp.status() < 300,
        { timeout: 15_000 },
      );
      await closeTaskBtn.click();
      await closeRespPromise;
      await expect(closeTaskBtn).toBeHidden({ timeout: 15_000 });
      await expect(page.getByText('已完成').first()).toBeVisible({ timeout: 15_000 });
      const completedTaskDbRes = await opcApp.pool.query<{
        readonly status: string;
        readonly paused: boolean;
      }>(`SELECT status, paused FROM opc.task WHERE company_id = $1 AND id = $2`, [
        opcApp.companyId,
        createdTaskId,
      ]);
      expect(completedTaskDbRes.rows[0]).toEqual({ status: 'COMPLETED', paused: false });
      await maybeCapture(page, 'journey-a-04-task-completed.png');

      // Open the task-specific deliverable preview ON Task Detail (#/tasks/:id) and record its identity & rendered body
      const detailDeliverableSection = page.locator('section[aria-label="成果交付与后续操作"]');
      const detailDeliverableCard = detailDeliverableSection
        .locator('article.td-deliverable-item')
        .filter({ hasText: '整理竞品分析报告' })
        .first();
      await expect(detailDeliverableCard).toBeVisible({ timeout: 15_000 });
      await detailDeliverableCard.getByRole('button', { name: '预览成果' }).click();

      const detailPreviewDialog = page.getByRole('dialog');
      await expect(detailPreviewDialog).toBeVisible({ timeout: 10_000 });
      await expect(detailPreviewDialog.locator('h2.ds-drawer-title')).toContainText(
        '整理竞品分析报告',
      );
      await expect(detailPreviewDialog.getByText('AI 竞品深度调研报告').first()).toBeVisible({
        timeout: 10_000,
      });
      await expect(detailPreviewDialog.getByText('竞品核心对比').first()).toBeVisible();
      await expect(detailPreviewDialog.getByText('竞品 A（对话助手型）').first()).toBeVisible();
      const detailPreviewBodyText = (
        await detailPreviewDialog.locator('.ds-file-preview-body').innerText()
      ).trim();
      expect(detailPreviewBodyText).toContain('AI 竞品深度调研报告');
      expect(detailPreviewBodyText).toContain('竞品核心对比');
      expect(detailPreviewBodyText).toContain('竞品 A（对话助手型）');
      await detailPreviewDialog.getByRole('button', { name: '关闭' }).first().click();
      await expect(detailPreviewDialog).toBeHidden({ timeout: 5_000 });

      // Navigate to Deliverables Center (#/deliverables), locate the SAME created task's deliverable card,
      // open its preview, and verify identical deliverable title, task origin, and preview content
      await page.getByRole('link', { name: '交付中心' }).first().click();
      await expect(page).toHaveURL(/#\/deliverables/);
      const taskDeliverableCard = page
        .locator(`article[data-deliverable-id^="text::${createdTaskId}::"]`)
        .first();
      await expect(taskDeliverableCard).toBeVisible({ timeout: 15_000 });
      await expect(taskDeliverableCard).toContainText('AI 竞品深度调研');
      await expect(taskDeliverableCard).toContainText('整理竞品分析报告');
      await taskDeliverableCard.getByRole('button', { name: '预览成果' }).click();

      const deliverablesPreviewDialog = page.getByRole('dialog');
      await expect(deliverablesPreviewDialog).toBeVisible({ timeout: 10_000 });
      await expect(deliverablesPreviewDialog.locator('h2.ds-drawer-title')).toContainText(
        '整理竞品分析报告',
      );
      await expect(deliverablesPreviewDialog.getByText('AI 竞品深度调研').first()).toBeVisible();
      await expect(
        deliverablesPreviewDialog.getByText('AI 竞品深度调研报告').first(),
      ).toBeVisible({ timeout: 15_000 });
      await expect(deliverablesPreviewDialog.getByText('竞品核心对比').first()).toBeVisible();
      const deliverablesPreviewBodyText = (
        await deliverablesPreviewDialog.locator('.ds-file-preview-body').innerText()
      ).trim();
      expect(deliverablesPreviewBodyText).toBe(detailPreviewBodyText);

      // Regression (UX-531-08): open preview drawer keeps 复制内容 and strictly 1 primary download button
      await expect(
        deliverablesPreviewDialog.getByRole('button', { name: '复制内容' }),
      ).toBeVisible();
      await expect(deliverablesPreviewDialog.getByRole('button', { name: /下载/ })).toHaveCount(1);
      await expect(
        deliverablesPreviewDialog.getByRole('button', { name: '下载文档' }),
      ).toBeVisible();

      await page.waitForTimeout(250);
      await maybeCapture(page, 'journey-a-05-deliverables.png');
    } finally {
      await context.close();
    }
  });

  test('Journey B — Long-Running Task Management: My Tasks -> Detail -> Answer Clarification -> Follow-up -> Pause -> Resume -> Cancel', async () => {
    const seeded = await opcApp.seedWaitingUserClarificationTask({
      title: '长期客户增长战略任务',
      question: '本季度优先聚焦哪一类目标客户群体？',
      options: ['中大型 SaaS 企业', '开发者工具团队'],
    });

    const context = await createGuardedContext(browser, opcApp.origin);
    const page = await context.newPage();
    try {
      await loginViaUi(page, opcApp.origin, opcApp.founderToken);

      // Navigate to My Tasks (#/tasks) and open seeded task
      await page.getByRole('link', { name: '我的任务' }).first().click();
      await expect(page).toHaveURL(/#\/tasks/);
      await expect(page.getByText(seeded.title).first()).toBeVisible({ timeout: 15_000 });
      await maybeCapture(page, 'journey-b-01-my-tasks.png');

      // Exercise on-demand historical search expand -> search -> collapse & focus return (UX-010 / F-004)
      const archiveToggleBtn = page.getByRole('button', { name: '历史全量检索' });
      await expect(archiveToggleBtn).toHaveAttribute('aria-expanded', 'false');
      await archiveToggleBtn.click();
      const archiveRegion = page.locator('section[aria-label="跨全量任务会话分页检索"]');
      await expect(archiveRegion).toBeVisible({ timeout: 5_000 });
      await archiveRegion.getByRole('button', { name: '搜索全量任务' }).click();
      await expect(archiveRegion.getByText(/共匹配/).first()).toBeVisible({ timeout: 10_000 });
      await archiveRegion.getByRole('button', { name: '收起' }).click();
      await expect(archiveRegion).toBeHidden({ timeout: 5_000 });
      await expect(archiveToggleBtn).toHaveAttribute('aria-expanded', 'false');
      await expect(archiveToggleBtn).toBeFocused();

      await page.getByText(seeded.title).first().click();
      await expect(page).toHaveURL(new RegExp(`#/tasks/${seeded.taskId}`));
      await expect(page.getByText('本季度优先聚焦哪一类目标客户群体？')).toBeVisible({
        timeout: 15_000,
      });
      await maybeCapture(page, 'journey-b-02-waiting-clarification.png');

      // Click quick option chip and submit clarification answer
      await page.getByRole('button', { name: '开发者工具团队' }).click();
      await page.getByRole('button', { name: '提交回答并继续执行' }).click();
      await expect(page.getByText('本季度优先聚焦哪一类目标客户群体？')).toBeHidden({
        timeout: 15_000,
      });

      // Verify submitted clarification answer is durably stored in PostgreSQL (`opc.clarification_request`)
      const clarDbRes = await opcApp.pool.query<{
        readonly status: string;
        readonly answer_text: string | null;
        readonly answered_by_principal_id: string | null;
      }>(
        `SELECT status, answer_text, answered_by_principal_id
         FROM opc.clarification_request
         WHERE company_id = $1 AND id = $2`,
        [opcApp.companyId, seeded.clarificationId],
      );
      expect(clarDbRes.rows[0]).toEqual({
        status: 'ANSWERED',
        answer_text: '开发者工具团队',
        answered_by_principal_id: opcApp.founderPrincipalId,
      });

      // Open task conversation to modify/supplement requirements, then return to Task Detail
      await page.getByRole('button', { name: '进入 AI 对话协作' }).first().click();
      await expect(page).toHaveURL(/#\/conversations/);
      await expect(page.getByRole('heading', { name: seeded.title }).first()).toBeVisible({
        timeout: 15_000,
      });
      const chatInput = page.getByLabel('输入消息');
      await expect(chatInput).toBeVisible({ timeout: 15_000 });
      await chatInput.fill('补充要求：请增加开发者社区增长指标与首月转化漏斗。');
      await page.getByRole('button', { name: '发送' }).click();
      await expect(page.getByText(/已记录您的补充要求/).first()).toBeVisible({ timeout: 15_000 });

      await page.goto(`${opcApp.origin}/#/tasks/${seeded.taskId}`, {
        waitUntil: 'domcontentloaded',
      });
      await expect(page.getByRole('heading', { name: seeded.title })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByText('本季度优先聚焦哪一类目标客户群体？')).toHaveCount(0);

      // Pause -> Resume -> Cancel (with fresh DB + reload persistence verification on every state transition)
      await expect(page.getByRole('button', { name: '暂停执行' })).toBeVisible({ timeout: 15_000 });
      const beforePauseDbRes = await opcApp.pool.query<{
        readonly paused: boolean;
        readonly status: string;
      }>(`SELECT paused, status FROM opc.task WHERE company_id = $1 AND id = $2`, [
        opcApp.companyId,
        seeded.taskId,
      ]);
      const statusBeforePause = beforePauseDbRes.rows[0]?.status ?? '';
      expect(beforePauseDbRes.rows[0]?.paused).toBe(false);
      expect(statusBeforePause.length).toBeGreaterThan(0);
      expect(statusBeforePause).not.toBe('CANCELLED');

      await page.getByRole('button', { name: '暂停执行' }).click();
      await expect(page.getByRole('button', { name: '恢复执行' })).toBeVisible({ timeout: 15_000 });
      const pausedDbRes = await opcApp.pool.query<{
        readonly paused: boolean;
        readonly status: string;
      }>(`SELECT paused, status FROM opc.task WHERE company_id = $1 AND id = $2`, [
        opcApp.companyId,
        seeded.taskId,
      ]);
      expect(pausedDbRes.rows[0]).toEqual({
        paused: true,
        status: statusBeforePause,
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: seeded.title })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByRole('button', { name: '恢复执行' })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('已暂停').first()).toBeVisible({ timeout: 10_000 });
      await maybeCapture(page, 'journey-b-03-paused.png');

      await page.getByRole('button', { name: '恢复执行' }).click();
      await expect(page.getByRole('button', { name: '暂停执行' })).toBeVisible({ timeout: 15_000 });
      const resumedDbRes = await opcApp.pool.query<{
        readonly paused: boolean;
        readonly status: string;
      }>(`SELECT paused, status FROM opc.task WHERE company_id = $1 AND id = $2`, [
        opcApp.companyId,
        seeded.taskId,
      ]);
      expect(resumedDbRes.rows[0]).toEqual({
        paused: false,
        status: statusBeforePause,
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: seeded.title })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByRole('button', { name: '暂停执行' })).toBeVisible({ timeout: 15_000 });

      await page.getByRole('button', { name: '取消任务' }).click();
      const confirmDialog = page.getByRole('dialog');
      await expect(confirmDialog).toBeVisible({ timeout: 10_000 });
      await expect(confirmDialog.getByRole('button', { name: /确认取消/ })).toBeVisible();
      await page.waitForTimeout(250);
      await maybeCapture(page, 'journey-b-03b-cancel-confirm-dialog.png');
      await maybeCapture(page, 'confirm-dialog-01-cancel-task.png');
      await confirmDialog.getByRole('button', { name: /确认取消/ }).click();

      await expect(page.getByText('任务取消回执（实际执行记录）')).toBeVisible({ timeout: 15_000 });
      await maybeCapture(page, 'journey-b-04-cancelled.png');
      const cancelledDbRes = await opcApp.pool.query<{
        readonly paused: boolean;
        readonly status: string;
      }>(`SELECT paused, status FROM opc.task WHERE company_id = $1 AND id = $2`, [
        opcApp.companyId,
        seeded.taskId,
      ]);
      expect(cancelledDbRes.rows[0]?.status).toBe('CANCELLED');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: seeded.title })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByText('已取消').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('button', { name: '取消任务' })).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('Journey C — Agent Organization Management: Switch to Operations -> Inspect Org, Capabilities, Execution -> Controlled Org Mutation', async () => {
    const failedSeed = await opcApp.seedFailedTask({
      title: '运维异常观测演练任务',
      failureReason: '模拟外部数据源超时，需人工复核。',
    });

    const context = await createGuardedContext(browser, opcApp.origin);
    const page = await context.newPage();
    try {
      await loginViaUi(page, opcApp.origin, opcApp.founderToken);

      // Navigate into Operations -> Agent & Organization (#/ops/agents)
      await page.goto(`${opcApp.origin}/#/ops/agents`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText(/Organization Tree|组织架构|部门与组织/).first()).toBeVisible({
        timeout: 15_000,
      });
      await maybeCapture(page, 'journey-c-01-ops-agents.png');

      // Perform a controlled management action: create a new department node
      const deptName = `QA Research Guild ${Date.now().toString().slice(-4)}`;
      await page.getByPlaceholder(/Media-Video|例如|部门名称/i).fill(deptName);
      await page
        .getByPlaceholder(/Department responsibility|核心职责|职责说明/i)
        .fill('Browser QA & UX quality governance');
      await page.getByRole('button', { name: /Create Department|创建部门/ }).click();
      await expect(page.getByText(deptName).first()).toBeVisible({ timeout: 15_000 });

      // Verify newly created department persists in PostgreSQL (`opc.organization`) and survives a full page reload
      const orgDbRes = await opcApp.pool.query<{
        readonly id: string;
        readonly name: string;
        readonly status: string;
      }>(
        `SELECT id, name, status
         FROM opc.organization
         WHERE company_id = $1 AND name = $2`,
        [opcApp.companyId, deptName],
      );
      expect(orgDbRes.rows).toHaveLength(1);
      expect(orgDbRes.rows[0]?.name).toBe(deptName);
      expect(orgDbRes.rows[0]?.status).toBe('ACTIVE');

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Root Organization').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(deptName).first()).toBeVisible({ timeout: 15_000 });
      await maybeCapture(page, 'journey-c-02-org-created.png');

      // Inspect Capabilities & MCP (#/ops/capabilities)
      await page.goto(`${opcApp.origin}/#/ops/capabilities`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('main')).toBeVisible({ timeout: 15_000 });
      await maybeCapture(page, 'journey-c-03-ops-capabilities.png');

      // Inspect Execution & Runtime (#/ops/execution) and confirm seeded failed task anomaly is observable
      await page.goto(`${opcApp.origin}/#/ops/execution`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText(failedSeed.title).first()).toBeVisible({ timeout: 15_000 });

      // Regression (UX-531-04 / F-004): at 1440x900, live Tasks & Steps table and seeded FAILED status cell
      // render strictly above Create Task form and within the 1440x900 viewport BEFORE any scrolling
      const tasksTableWrap = page.getByTestId('ops-tasks-table');
      const createTaskForm = page.getByTestId('ops-create-task-form');
      await expect(tasksTableWrap).toBeVisible({ timeout: 10_000 });
      await expect(createTaskForm).toBeVisible({ timeout: 10_000 });

      const failedTaskRow = tasksTableWrap
        .locator('tbody tr', { hasText: failedSeed.taskId })
        .first();
      await expect(failedTaskRow).toBeVisible({ timeout: 10_000 });
      await expect(failedTaskRow).toContainText(failedSeed.title);
      const taskStatusCell = failedTaskRow.locator('td').nth(1);
      const failedStepStatusCell = failedTaskRow.locator('td').nth(2);
      const failedStatusBadge = failedStepStatusCell.getByText('FAILED', { exact: true });
      await expect(taskStatusCell).toBeVisible({ timeout: 10_000 });
      await expect(failedStatusBadge).toBeVisible({ timeout: 10_000 });

      const scrollYBeforeMeasure = await page.evaluate(() => {
        const g = globalThis as unknown as { readonly scrollY?: number };
        return g.scrollY ?? 0;
      });
      expect(scrollYBeforeMeasure).toBe(0);

      const tasksTableBox = await tasksTableWrap.boundingBox();
      const taskStatusBox = await taskStatusCell.boundingBox();
      const failedStatusCellBox = await failedStepStatusCell.boundingBox();
      const failedStatusBadgeBox = await failedStatusBadge.boundingBox();
      const createTaskFormBox = await createTaskForm.boundingBox();
      expect(tasksTableBox).not.toBeNull();
      expect(taskStatusBox).not.toBeNull();
      expect(failedStatusCellBox).not.toBeNull();
      expect(failedStatusBadgeBox).not.toBeNull();
      expect(createTaskFormBox).not.toBeNull();
      expect(tasksTableBox!.y).toBeLessThan(createTaskFormBox!.y);
      for (const box of [taskStatusBox!, failedStatusCellBox!, failedStatusBadgeBox!]) {
        expect(box.y + box.height).toBeLessThanOrEqual(createTaskFormBox!.y);
        expect(box.width).toBeGreaterThan(0);
        expect(box.height).toBeGreaterThan(0);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(1440);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(900);
      }

      await maybeCapture(page, 'journey-c-04-ops-execution.png');
    } finally {
      await context.close();
    }
  });

  test('Journey D — Approvals & Security: Expand-and-Confirm External Action + Reject/Retry Verification + Durable DB & Audit Proof', async () => {
    const seededApproval = await opcApp.seedPendingApprovalAction({
      taskTitle: '外部合作简报邮件审批任务',
      recipient: 'partner-qa@example.invalid',
      subject: 'Q4 竞品调研摘要同步',
      body: '您好，附件为本季度调研结论摘要，请审阅。',
    });
    const seededVerify = await opcApp.seedVerifyingTask({
      title: '待复核市场分析交付',
      stepTitle: '生成市场分析初稿',
      maxAttempts: 3,
    });

    const context = await createGuardedContext(browser, opcApp.origin);
    const page = await context.newPage();
    try {
      await loginViaUi(page, opcApp.origin, opcApp.founderToken);

      // 0. Before approving, verify exact pending approval appears in a cleanly loaded #/ops/governance queue
      await page.goto(`${opcApp.origin}/#/ops/governance`, { waitUntil: 'domcontentloaded' });
      await expect(
        page.getByRole('heading', { name: 'Pending Action Approvals (SoD Enforced)' }),
      ).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText(/无权读取审批或概览|同步异常/)).toHaveCount(0);
      const govPendingCardBefore = page.locator(
        `article[data-approval-id="${seededApproval.approvalId}"]`,
      );
      await expect(govPendingCardBefore).toBeVisible({ timeout: 15_000 });
      await expect(
        govPendingCardBefore.getByRole('heading', { name: '发送邮件：Q4 竞品调研摘要同步' }),
      ).toBeVisible();

      // 1. Open Approvals -> External Actions tab
      await page.goto(`${opcApp.origin}/#/approvals?tab=actions`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('发送邮件：Q4 竞品调研摘要同步').first()).toBeVisible({
        timeout: 15_000,
      });
      await maybeCapture(page, 'journey-d-01-approval-pending.png');

      // Approve button MUST stay disabled until business terms are expanded (anti-misclick invariant)
      const approveBtn = page.getByRole('button', { name: '确认批准执行' }).first();
      await expect(approveBtn).toBeDisabled();

      // Expand full business terms -> Approve button becomes enabled -> open ConfirmDialog -> confirm
      await page.getByRole('button', { name: '展开核对完整业务条款' }).first().click();
      await expect(page.getByText('partner-qa@example.invalid').first()).toBeVisible();
      await expect(approveBtn).toBeEnabled();
      await approveBtn.click();

      const confirmDialog = page.getByRole('dialog');
      await expect(confirmDialog).toBeVisible();
      await page.waitForTimeout(250);
      await maybeCapture(page, 'journey-d-02-approval-confirm-dialog.png');
      await maybeCapture(page, 'confirm-dialog-03-approval-action.png');
      await confirmDialog.getByRole('button', { name: '确认批准执行' }).click();

      await expect(page.getByText(/已授权执行「发送邮件：Q4 竞品调研摘要同步」/)).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        page.getByRole('heading', { name: '发送邮件：Q4 竞品调研摘要同步' }),
      ).toBeHidden({ timeout: 15_000 });

      // 1b. Switch to Approval History archive tab (UX-011) -> verify real PG-backed approved record
      const historyRespPromise = page.waitForResponse(
        (res) => res.url().includes('/api/approvals/history') && res.status() === 200,
        { timeout: 15_000 },
      );
      await page.getByRole('tab', { name: /已处理归档/ }).click();
      await expect(page).toHaveURL(/#\/approvals\?tab=history/, { timeout: 10_000 });
      const historyResp = await historyRespPromise;
      expect(historyResp.status()).toBe(200);

      const approvedHistoryCard = page
        .locator(
          `article[data-history-category="action"][data-history-task-id="${seededApproval.taskId}"]`,
        )
        .first();
      await expect(approvedHistoryCard).toBeVisible({ timeout: 15_000 });
      await expect(
        page.getByText(/已展示最近 \d+ 条归档（本分类共 \d+ 条）/).first(),
      ).toBeVisible({ timeout: 10_000 });
      await expect(approvedHistoryCard).toContainText('已批准');
      await expect(approvedHistoryCard).toContainText('Founder QA');
      await expect(approvedHistoryCard).toContainText('外部合作简报邮件审批任务');
      // Regression (UX-531-05): rendered archive card visibly displays the sanitized email subject
      await expect(approvedHistoryCard).toContainText('Q4 竞品调研摘要同步');
      await maybeCapture(page, 'journey-d-02b-approval-history.png');

      // 2. Switch to Verifications tab -> verify Reject ConfirmDialog opens & cancels safely, then submit RETRY with explicit notes
      await page.goto(`${opcApp.origin}/#/approvals?tab=verifications`, {
        waitUntil: 'domcontentloaded',
      });
      const verifyCard = page.locator(`[data-verify-step-id="${seededVerify.stepId}"]`);
      await expect(verifyCard).toBeVisible({ timeout: 15_000 });
      await maybeCapture(page, 'journey-d-03-verification-pending.png');

      await verifyCard.getByRole('button', { name: '驳回' }).click();
      const rejectDialog = page.getByRole('dialog');
      await expect(rejectDialog).toBeVisible({ timeout: 5_000 });
      await expect(
        rejectDialog.getByRole('heading', { name: '确认驳回该阶段成果？' }),
      ).toBeVisible();
      await expect(rejectDialog).toContainText('标记为验收未通过（驳回）吗？');
      await expect(rejectDialog.getByRole('button', { name: '确认驳回' })).toBeVisible();
      const cancelRejectBtn = rejectDialog.getByRole('button', { name: '再检查一下' });
      await expect(cancelRejectBtn).toBeVisible();
      await page.waitForTimeout(250);
      await maybeCapture(page, 'confirm-dialog-02-verification-reject.png');
      await cancelRejectBtn.click();
      await expect(rejectDialog).toBeHidden({ timeout: 5_000 });
      await expect(verifyCard).toBeVisible();

      const reviewNotes = '请补充竞品定价区间表与年度成本估算后再提交复核。';
      await verifyCard.getByLabel(/验收说明/).fill(reviewNotes);
      await maybeCapture(page, 'journey-d-03b-verification-retry-confirm.png');
      await verifyCard.getByRole('button', { name: '要求修改重试' }).click();
      await expect(verifyCard).toBeHidden({ timeout: 15_000 });

      // 2b. Regression (UX-531-05): once all pending queues are empty, #/approvals?tab=history displays
      //     the unambiguous '待办队列已清空' badge AND continues showing the sanitized email subject on the archive card
      await page.goto(`${opcApp.origin}/#/approvals?tab=history`, {
        waitUntil: 'domcontentloaded',
      });
      await expect(page.locator('.appr-title-row .ds-badge')).toHaveText('待办队列已清空', {
        timeout: 15_000,
      });
      const historyEmailCardAfterClear = page
        .locator(
          `article[data-history-category="action"][data-history-task-id="${seededApproval.taskId}"]`,
        )
        .first();
      await expect(historyEmailCardAfterClear).toBeVisible({ timeout: 15_000 });
      await expect(historyEmailCardAfterClear).toContainText('Q4 竞品调研摘要同步');

      // 3. Return to Operations -> Governance & Security (#/ops/governance), force a fresh HTTP 200 load,
      //    and assert zero error state plus exact approved item is ABSENT from the pending queue
      await page.goto(`${opcApp.origin}/#/ops/governance`, { waitUntil: 'domcontentloaded' });
      await expect(
        page.getByRole('heading', { name: 'Pending Action Approvals (SoD Enforced)' }),
      ).toBeVisible({ timeout: 15_000 });
      const freshGovPendingPromise = page.waitForResponse(
        (res) => res.url().includes('/api/approvals/pending') && res.status() === 200,
        { timeout: 15_000 },
      );
      await page.getByRole('button', { name: '刷新治理状态' }).click();
      const freshGovPendingRes = await freshGovPendingPromise;
      expect(freshGovPendingRes.status()).toBe(200);
      await expect(page.getByText(/无权读取审批或概览|同步异常/)).toHaveCount(0);
      await expect(
        page.locator(`article[data-approval-id="${seededApproval.approvalId}"]`),
      ).toHaveCount(0);
      await expect(
        page.getByRole('heading', { name: '发送邮件：Q4 竞品调研摘要同步' }),
      ).toHaveCount(0);
      await maybeCapture(page, 'journey-d-04-ops-governance.png');

      // 4. Verify authoritative durable state in PostgreSQL (mutable decision tables + immutable audit_log)
      const approvalRow = await opcApp.queryApprovalState(seededApproval.approvalId);
      expect(approvalRow).toEqual({
        id: seededApproval.approvalId,
        status: 'ACTIVE',
        issuerId: opcApp.founderPrincipalId,
      });

      const stepResultRow = await opcApp.queryStepResultState(seededVerify.stepResultId);
      expect(stepResultRow).toEqual({
        id: seededVerify.stepResultId,
        verdict: 'RETRY',
        verifierPrincipalId: opcApp.founderPrincipalId,
        verificationNotes: reviewNotes,
      });

      const approvalAudits = await opcApp.queryAllowAuditEntries({
        operation: 'ApproveAction',
        targetType: 'approval',
        targetId: seededApproval.approvalId,
        principalId: opcApp.founderPrincipalId,
      });
      expect(approvalAudits.length).toBeGreaterThanOrEqual(1);

      const verifyAudits = await opcApp.queryAllowAuditEntries({
        operation: 'VerifyStep',
        targetType: 'step_result',
        targetId: seededVerify.stepResultId,
        principalId: opcApp.founderPrincipalId,
      });
      expect(verifyAudits.length).toBeGreaterThanOrEqual(1);
    } finally {
      await context.close();
    }
  });

  test('Journey E — Failure & Recovery: 503 Overview Failure + Retry -> Reload Continuity -> 401 Session Expiry + Re-Login -> Failed Task UX', async () => {
    const failedTask = await opcApp.seedFailedTask({
      title: '异常恢复验证失败任务',
      failureReason: '上游外部接口返回维护中状态，请稍后重试或调整采集来源。',
    });
    // Separate submitted_at (2 days ago) from verified_at (just now) to verify failure timestamp accuracy (F-002)
    await opcApp.pool.query(
      `UPDATE opc.step_result
       SET submitted_at = clock_timestamp() - interval '2 days'
       WHERE company_id = $1 AND step_id = $2`,
      [opcApp.companyId, failedTask.stepId],
    );

    const context = await createGuardedContext(browser, opcApp.origin);
    const page = await context.newPage();
    try {
      await loginViaUi(page, opcApp.origin, opcApp.founderToken);

      // 1. Simulate HTTP 503 on GET /api/overview -> assert actual 503 response, explicit alert banner, and banner-only Retry recovery
      let overview503Count = 0;
      const failOverviewHandler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
        overview503Count += 1;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'SERVICE_UNAVAILABLE', message: 'Temporary upstream outage' }),
        });
      };
      await page.route('**/api/overview**', failOverviewHandler);

      const overview503ResponsePromise = page.waitForResponse(
        (res) => res.url().includes('/api/overview') && res.status() === 503,
        { timeout: 15_000 },
      );
      await page.goto(`${opcApp.origin}/#/tasks`, { waitUntil: 'domcontentloaded' });
      const refreshWorkspaceBtn = page.getByRole('button', { name: '刷新工作区状态' });
      await expect(refreshWorkspaceBtn).toBeVisible({ timeout: 5_000 });
      if (overview503Count === 0 && (await refreshWorkspaceBtn.isEnabled())) {
        await refreshWorkspaceBtn.click();
      }
      const overview503Response = await overview503ResponsePromise;
      expect(overview503Response.status()).toBe(503);
      expect(overview503Count).toBeGreaterThan(0);

      const errorBanner = page
        .locator('.ws-banner--error, [role="alert"]')
        .filter({ hasText: /状态同步异常|Service Unavailable/ })
        .first();
      await expect(errorBanner).toBeVisible({ timeout: 10_000 });
      await maybeCapture(page, 'journey-e-01-overview-503.png');

      // Remove 503 fault and click ONLY the error banner's explicit "立即重试" button -> verify banner disappears & Workspace recovers
      await page.unroute('**/api/overview**', failOverviewHandler);
      const overview200ResponsePromise = page.waitForResponse(
        (res) => res.url().includes('/api/overview') && res.status() === 200,
        { timeout: 15_000 },
      );
      const retryBannerBtn = errorBanner.getByRole('button', { name: '立即重试' });
      await expect(retryBannerBtn).toBeVisible({ timeout: 5_000 });
      await retryBannerBtn.click();
      const overview200Response = await overview200ResponsePromise;
      expect(overview200Response.status()).toBe(200);
      await expect(errorBanner).toBeHidden({ timeout: 15_000 });
      await expect(page.getByText(failedTask.title).first()).toBeVisible({ timeout: 15_000 });

      // 2. Page reload mid-journey -> verify session and route continuity
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page).toHaveURL(/#\/tasks/);
      await expect(page.getByText(failedTask.title).first()).toBeVisible({ timeout: 15_000 });

      // 3. Inspect failed Agent task detail -> verify user-friendly failure explanation, zero raw stack trace,
      //    and actually operate the failed step's recovery affordance ("提出修改意见") into matching conversation
      await page.getByText(failedTask.title).first().click();
      await expect(page).toHaveURL(new RegExp(`#/tasks/${failedTask.taskId}`));
      await expect(page.getByText(/失败|需处理/).first()).toBeVisible({ timeout: 15_000 });
      const bodyText = await page.locator('main').innerText();
      expect(bodyText).not.toMatch(/TypeError:|at\s+\S+\s+\(.+:\d+:\d+\)|FENCING_EPOCH_STALE/);
      await maybeCapture(page, 'journey-e-02-failed-task-detail.png');

      const failedTimelineSection = page.locator('section[aria-label="动态执行时间线"]');
      // Regression (UX-53-04 / F-002): failed step card must NOT say "交付于", must use verified_at for "失败于"
      // (never mislabeling submitted_at), and must fall back to neutral "记录于" when verified_at is absent
      await expect(
        failedTimelineSection
          .getByText('上游外部接口返回维护中状态，请稍后重试或调整采集来源。')
          .first(),
      ).toBeVisible({ timeout: 15_000 });
      const failedTimelineText = await failedTimelineSection.innerText();
      expect(failedTimelineText).not.toContain('交付于');
      expect(failedTimelineText).toContain('失败于 刚刚');
      expect(failedTimelineText).not.toContain('2 天前');

      // Also verify an earlier RETRY verification timestamp is NOT mislabeled as a later execution failure time
      await opcApp.pool.query(
        `UPDATE opc.step_result
         SET verdict = 'RETRY'
         WHERE company_id = $1 AND step_id = $2`,
        [opcApp.companyId, failedTask.stepId],
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(
        failedTimelineSection
          .getByText('上游外部接口返回维护中状态，请稍后重试或调整采集来源。')
          .first(),
      ).toBeVisible({ timeout: 15_000 });
      const failedAfterRetryVerdictText = await failedTimelineSection.innerText();
      expect(failedAfterRetryVerdictText).not.toContain('交付于');
      expect(failedAfterRetryVerdictText).not.toContain('失败于');
      expect(failedAfterRetryVerdictText).toContain('记录于 2 天前');

      await opcApp.pool.query(
        `UPDATE opc.step_result
         SET verdict = 'FAIL', verified_at = NULL
         WHERE company_id = $1 AND step_id = $2`,
        [opcApp.companyId, failedTask.stepId],
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(
        failedTimelineSection
          .getByText('上游外部接口返回维护中状态，请稍后重试或调整采集来源。')
          .first(),
      ).toBeVisible({ timeout: 15_000 });
      const failedNoVerifiedAtText = await failedTimelineSection.innerText();
      expect(failedNoVerifiedAtText).not.toContain('交付于');
      expect(failedNoVerifiedAtText).not.toContain('失败于');
      expect(failedNoVerifiedAtText).toContain('记录于 2 天前');

      // Regression (F-001): a failed step WITH submitted deliverable text must STILL show "失败于 刚刚"
      // (using verified_at) and NEVER mislabel the rejected submission as "交付于"
      await opcApp.pool.query(
        `UPDATE opc.step_result
         SET output_json = jsonb_build_object(
               'summary', '步骤返回不完整结果，等待复核判定。',
               'outputText', '已提交但被验收驳回的报告初稿正文'
             ),
             verdict = 'FAIL',
             verified_at = clock_timestamp()
         WHERE company_id = $1 AND step_id = $2`,
        [opcApp.companyId, failedTask.stepId],
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(
        failedTimelineSection.getByText('已提交但被验收驳回的报告初稿正文').first(),
      ).toBeVisible({ timeout: 15_000 });
      const failedWithDeliverableText = await failedTimelineSection.innerText();
      expect(failedWithDeliverableText).not.toContain('交付于');
      expect(failedWithDeliverableText).toContain('失败于 刚刚');
      expect(failedWithDeliverableText).not.toContain('2 天前');
      const statusNarrativeSection = page.locator('section[aria-label="状态说明与待补充信息"]');
      await expect(
        statusNarrativeSection.getByText(/上游外部接口返回维护中状态/).first(),
      ).toBeVisible({ timeout: 10_000 });
      const recoveryAffordanceBtn = failedTimelineSection
        .getByRole('button', { name: '提出修改意见' })
        .first();
      await expect(recoveryAffordanceBtn).toBeVisible({ timeout: 10_000 });
      await recoveryAffordanceBtn.click();

      await expect(page).toHaveURL(/#\/conversations/, { timeout: 15_000 });
      await expect(page.getByRole('heading', { name: failedTask.title }).first()).toBeVisible({
        timeout: 15_000,
      });
      const recoveryComposer = page.getByLabel('输入消息');
      await expect(recoveryComposer).toBeVisible({ timeout: 15_000 });
      await expect(recoveryComposer).toBeEnabled({ timeout: 10_000 });
      await expect(recoveryComposer).toHaveValue(/采集第三方公开指标/, { timeout: 15_000 });

      // 4. Session expiry: revoke active token -> reload -> assert actual HTTP 401 + explicit session-expired alert -> re-login
      await opcApp.revokeToken(opcApp.founderToken);
      const unauthorizedResponsePromise = page.waitForResponse(
        (res) => res.url().includes('/api/') && res.status() === 401,
        { timeout: 15_000 },
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
      const unauthorizedResponse = await unauthorizedResponsePromise;
      expect(unauthorizedResponse.status()).toBe(401);

      await expect(page.getByRole('heading', { name: '登录 OPC OS' })).toBeVisible({
        timeout: 15_000,
      });
      const sessionExpiredAlert = page
        .getByRole('alert')
        .filter({ hasText: /凭据无效或已过期|会话已过期|令牌已失效|重新登录/ })
        .first();
      await expect(sessionExpiredAlert).toBeVisible({ timeout: 10_000 });
      await maybeCapture(page, 'journey-e-03-session-expired.png');

      const freshToken = await opcApp.issueFreshFounderToken();
      await page.getByLabel(/访问令牌/).fill(freshToken);
      await page.getByRole('button', { name: '进入工作空间' }).click();
      await expect(page.getByText('OPC Browser QA Co').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('heading', { name: '登录 OPC OS' })).toBeHidden({
        timeout: 10_000,
      });
    } finally {
      await context.close();
    }
  });

  test('Confirmation Modals — Sign Out Confirm Dialog (Cancel preserves session & Open-Dialog Evidence)', async () => {
    const freshFounderToken = await opcApp.issueFreshFounderToken();
    const context = await createGuardedContext(browser, opcApp.origin);
    const page = await context.newPage();
    try {
      await loginViaUi(page, opcApp.origin, freshFounderToken);
      await expect(page).toHaveURL(/\/(?:#\/home)?$/);

      const accountMenuBtn = page.getByRole('button', { name: 'Founder QA 账号菜单' });
      await expect(accountMenuBtn).toBeVisible({ timeout: 10_000 });
      await accountMenuBtn.click();

      const signOutMenuItem = page.getByRole('menuitem', { name: '退出登录' });
      await expect(signOutMenuItem).toBeVisible({ timeout: 5_000 });
      await signOutMenuItem.click();

      const signOutDialog = page.getByRole('dialog');
      await expect(signOutDialog).toBeVisible({ timeout: 5_000 });
      await expect(signOutDialog.getByRole('heading', { name: '确认退出登录？' })).toBeVisible();
      await expect(signOutDialog.getByRole('button', { name: '退出登录' })).toBeVisible();
      const cancelBtn = signOutDialog.getByRole('button', { name: '取消' });
      await expect(cancelBtn).toBeVisible();
      await page.waitForTimeout(250);
      await maybeCapture(page, 'confirm-dialog-04-sign-out.png');

      await cancelBtn.click();
      await expect(signOutDialog).toBeHidden({ timeout: 5_000 });
      await expect(page).toHaveURL(/\/(?:#\/home)?$/);
      await expect(page.getByText('OPC Browser QA Co').first()).toBeVisible();
      await expect(page.getByRole('heading', { name: '登录 OPC OS' })).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('F-005 Regression: Approvals header badge never shows 待办队列已清空 when initial overview fails (503/403), and shows it only after a successful zero-pending load', async () => {
    const freshFounderToken = await opcApp.issueFreshFounderToken();

    // 1. Initial 503 failure on GET /api/overview -> badge shows '待办状态暂不可用' (NEVER '待办队列已清空'),
    //    then recovers to '待办队列已清空' after fault removal + retry
    const ctx503 = await createGuardedContext(browser, opcApp.origin);
    try {
      await ctx503.addInitScript((tok: string) => {
        (
          globalThis as unknown as {
            readonly sessionStorage: { setItem(k: string, v: string): void };
          }
        ).sessionStorage.setItem('opc_founder_token', tok);
      }, freshFounderToken);
      const page = await ctx503.newPage();
      const fail503Handler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'SERVICE_UNAVAILABLE', message: 'Overview temporarily unavailable' },
          }),
        });
      };
      await page.route('**/api/overview**', fail503Handler);
      const overview503Promise = page.waitForResponse(
        (res) => res.url().includes('/api/overview') && res.status() === 503,
        { timeout: 15_000 },
      );
      await page.goto(`${opcApp.origin}/#/approvals?tab=history`, {
        waitUntil: 'domcontentloaded',
      });
      await overview503Promise;

      const headerBadge = page.locator('.appr-title-row .ds-badge');
      await expect(headerBadge).toHaveText('待办状态暂不可用', { timeout: 10_000 });
      await expect(headerBadge).not.toHaveText('待办队列已清空');

      // Remove 503 fault and retry -> successful zero-pending load shows '待办队列已清空'
      await page.unroute('**/api/overview**', fail503Handler);
      const overview200Promise = page.waitForResponse(
        (res) => res.url().includes('/api/overview') && res.status() === 200,
        { timeout: 15_000 },
      );
      await page.getByRole('button', { name: '刷新待办队列' }).click();
      await overview200Promise;
      await expect(headerBadge).toHaveText('待办队列已清空', { timeout: 15_000 });
    } finally {
      await ctx503.close();
    }

    // 2. Initial 403 FORBIDDEN on GET /api/overview -> badge shows '待办状态暂不可用' (NEVER '待办队列已清空')
    const ctx403 = await createGuardedContext(browser, opcApp.origin);
    try {
      await ctx403.addInitScript((tok: string) => {
        (
          globalThis as unknown as {
            readonly sessionStorage: { setItem(k: string, v: string): void };
          }
        ).sessionStorage.setItem('opc_founder_token', tok);
      }, freshFounderToken);
      const page = await ctx403.newPage();
      await page.route('**/api/overview**', async (route) => {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'FORBIDDEN', message: 'Missing view.query permission' },
          }),
        });
      });
      const overview403Promise = page.waitForResponse(
        (res) => res.url().includes('/api/overview') && res.status() === 403,
        { timeout: 15_000 },
      );
      await page.goto(`${opcApp.origin}/#/approvals`, { waitUntil: 'domcontentloaded' });
      await overview403Promise;

      const headerBadge = page.locator('.appr-title-row .ds-badge');
      await expect(headerBadge).toHaveText('待办状态暂不可用', { timeout: 10_000 });
      await expect(headerBadge).not.toHaveText('待办队列已清空');
    } finally {
      await ctx403.close();
    }
  });
});
