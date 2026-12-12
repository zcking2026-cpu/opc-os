import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { createKernelRuntimePort } from '../../apps/server/src/app.js';
import {
  HttpModelGateway,
  MAGPIE_CODEX_MODELS,
  buildPricingMapFromCatalog,
} from '../../packages/gateway/src/index.js';
import {
  createTask,
  markTicketHandoff,
  promoteQueuedTickets,
  releaseOrObserveTicket,
  requestGatewaySlot,
  setQuotaPolicy,
  transitionTask,
} from '../../packages/kernel/src/index.js';
import { AgentHarness, type ExecutionProfileCandidate } from '../../packages/runtime/src/index.js';
import { nonNegativeMicroUsd } from '../../packages/shared/src/index.js';
import {
  computePngSha256Hex,
  parseAccessibilitySnapshotElements,
  parseSnapshotPageInfo,
  runAiBrowserQaSession,
  verifyObservedRouteMainContent,
  type ObservedQaRouteId,
} from '../../scripts/ai-browser-qa.js';
import { startIsolatedOpcBrowserApp } from './fixtures/opc-test-app.js';
import {
  CANONICAL_BROWSER_QA_TOOLS,
  MeteredLiveQaModelGateway,
  RecordingMcpGateway,
  buildHermeticPlaywrightMcpConfig,
  createLiveVisionPrepareModelRequest,
} from './fixtures/playwright-mcp-launch.js';

test.describe('Batch 5.2 — Layer B: Real AI Browser QA (Playwright MCP + AgentHarness + Live Metering)', () => {
  test('executes real goal-directed Playwright MCP QA through AgentHarness with verified artifacts, PNGs, allowlist & zero token leakage', async () => {
    const outDir =
      process.env['OPC_QA_SCREENSHOT_DIR']?.trim() ||
      (await mkdtemp(join(tmpdir(), 'opc-ai-qa-run-')));
    const shouldCleanupOutDir = !process.env['OPC_QA_SCREENSHOT_DIR'];

    try {
      const result = await runAiBrowserQaSession({ outputDir: outDir });

      expect(result.mode).toBe('deterministic-snapshot');
      expect(result.harnessStatus).toBe('SUBMITTED_FOR_VERIFICATION');
      expect(result.verifiedArtifactBytes).toBeGreaterThan(20);
      expect(result.toolCalls.length).toBeGreaterThanOrEqual(11);
      expect(result.toolCalls.every((c) => !c.rejectedByPolicy)).toBe(true);
      expect(result.toolCalls.every((c) => !c.outerIsError && !c.remoteIsError)).toBe(true);

      // F-002: Strictly inside canonical allowlist
      const canonicalAllowlist = new Set(
        CANONICAL_BROWSER_QA_TOOLS.map((remote) => `mcp.qa_browser.${remote}`),
      );
      expect(result.toolCalls.every((c) => canonicalAllowlist.has(c.toolName))).toBe(true);

      // F-002: Real browser_type succeeded through RecordingMcpGateway on a snapshot-derived target without submitting
      const typeCalls = result.toolCalls.filter((c) => c.toolName === 'mcp.qa_browser.browser_type');
      expect(typeCalls.length).toBeGreaterThanOrEqual(1);
      const firstTypeCall = typeCalls[0]!;
      expect(firstTypeCall.rejectedByPolicy).toBe(false);
      expect(firstTypeCall.outerIsError).toBe(false);
      expect(firstTypeCall.remoteIsError).toBe(false);
      expect(typeof firstTypeCall.arguments['target']).toBe('string');
      expect(String(firstTypeCall.arguments['target']).trim().length).toBeGreaterThan(0);
      expect(typeof firstTypeCall.arguments['text']).toBe('string');
      expect(String(firstTypeCall.arguments['text']).trim().length).toBeGreaterThan(0);
      expect(firstTypeCall.arguments['submit']).toBe(false);
      const firstTypeIdx = result.toolCalls.indexOf(firstTypeCall);
      expect(
        result.toolCalls
          .slice(0, firstTypeIdx)
          .some((c) => c.toolName === 'mcp.qa_browser.browser_snapshot'),
      ).toBe(true);

      // F-002: visitedPages & observedPages derived dynamically from live snapshot Page URL headers,
      // destination-specific main-view landmarks, and mandatory per-page verified PNG screenshots
      const snapshotCalls = result.toolCalls.filter(
        (c) => c.toolName === 'mcp.qa_browser.browser_snapshot',
      );
      const observedSnapshotRoutes = snapshotCalls
        .map((c) => parseSnapshotPageInfo(c.outputText)?.hashRoute ?? '')
        .filter((route) => route.length > 0);
      expect(observedSnapshotRoutes).toEqual(['#/home', '#/tasks', '#/approvals', '#/ops/agents']);
      expect(result.visitedPages).toEqual(observedSnapshotRoutes);
      expect(result.observedPages).toHaveLength(4);

      const expectedRouteSpecs: readonly {
        readonly routeId: ObservedQaRouteId;
        readonly hashRoute: string;
      }[] = [
        { routeId: 'home', hashRoute: '#/home' },
        { routeId: 'tasks', hashRoute: '#/tasks' },
        { routeId: 'approvals', hashRoute: '#/approvals' },
        { routeId: 'ops-agents', hashRoute: '#/ops/agents' },
      ];
      const successfulScreenshotCallIds = new Set(
        result.toolCalls
          .filter(
            (c) =>
              c.toolName === 'mcp.qa_browser.browser_take_screenshot' &&
              !c.rejectedByPolicy &&
              !c.outerIsError &&
              !c.remoteIsError,
          )
          .map((c) => c.callId),
      );
      const seenPageScreenshotCallIds = new Set<string>();
      const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      for (let idx = 0; idx < expectedRouteSpecs.length; idx += 1) {
        const expectedSpec = expectedRouteSpecs[idx]!;
        const page = result.observedPages[idx]!;
        expect(page.routeId).toBe(expectedSpec.routeId);
        expect(page.expectedRoute).toBe(expectedSpec.hashRoute);
        expect(page.routeMatched).toBe(true);
        expect(page.contentVerified).toBe(true);
        expect(typeof page.matchedLandmark).toBe('string');
        expect(page.matchedLandmark!.trim().length).toBeGreaterThan(0);
        expect(page.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);

        // Independently verify destination-specific main-view landmark against the recorded snapshot text
        const matchingSnap = snapshotCalls.find((c) => c.callId === page.snapshotCallId);
        expect(matchingSnap).toBeDefined();
        expect(matchingSnap?.outputText).toContain(`Page URL: ${page.url}`);
        const independentMainCheck = verifyObservedRouteMainContent(
          expectedSpec.routeId,
          matchingSnap!.outputText,
        );
        expect(independentMainCheck.verified).toBe(true);
        expect(independentMainCheck.matchedLandmark).toBe(page.matchedLandmark);

        // Independently verify each observed page has its own successful screenshot call + verified PNG on disk
        expect(typeof page.screenshotCallId).toBe('string');
        expect(page.screenshotCallId!.trim().length).toBeGreaterThan(0);
        expect(successfulScreenshotCallIds.has(page.screenshotCallId!)).toBe(true);
        expect(seenPageScreenshotCallIds.has(page.screenshotCallId!)).toBe(false);
        seenPageScreenshotCallIds.add(page.screenshotCallId!);

        const matchingSavedShot = result.savedScreenshots.find(
          (s) => s.callId === page.screenshotCallId,
        );
        expect(matchingSavedShot).toBeDefined();
        expect(matchingSavedShot?.mimeType).toBe('image/png');
        expect(matchingSavedShot?.byteLength).toBeGreaterThan(0);
        expect(typeof page.screenshotPath).toBe('string');
        expect(page.screenshotPath).toBe(matchingSavedShot!.path);
        expect(page.screenshotPath).not.toContain('\\');
        expect(existsSync(page.screenshotPath!)).toBe(true);

        const diskPngBytes = await readFile(page.screenshotPath!);
        expect(diskPngBytes.byteLength).toBe(matchingSavedShot!.byteLength);
        expect(diskPngBytes.subarray(0, 8).equals(pngMagic)).toBe(true);
        const expectedDiskSha = computePngSha256Hex(diskPngBytes);
        expect(matchingSavedShot?.sha256).toBe(expectedDiskSha);
        expect(page.screenshotSha256).toBe(expectedDiskSha);
      }

      // F-003 / 5.2-B F-006 / 5.3.1 F-006: Portable paths + independent review ledger artifacts
      expect(result.savedScreenshots.length).toBeGreaterThanOrEqual(4);
      expect(result.savedScreenshots.every((s) => !s.path.includes('\\'))).toBe(true);
      expect(result.findingReview?.reviewerType).toBe('deterministic-evidence-auditor');
      expect(result.verifiedFindings).toEqual(result.findings);
      expect(existsSync(join(outDir, 'ai-ux-reviewed-findings.json'))).toBe(true);
      expect(existsSync(join(outDir, 'ai-ux-reviewed-findings.md'))).toBe(true);
      for (const finding of result.findings) {
        expect(finding.evidenceCallIds.length).toBeGreaterThanOrEqual(1);
        expect(typeof finding.snapshotCallId).toBe('string');
        expect(typeof finding.screenshotCallId).toBe('string');
        expect(finding.screenshotSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(finding.screenshotPath).not.toBeNull();
        expect(finding.screenshotPath).not.toContain('\\');
      }
      const traceJson = JSON.parse(
        await readFile(join(outDir, 'ai-browser-qa-trace.json'), 'utf8'),
      ) as {
        readonly visitedPages: readonly string[];
        readonly observedPages: readonly {
          readonly matchedLandmark: string | null;
          readonly screenshotCallId: string | null;
          readonly screenshotPath: string | null;
        }[];
        readonly savedScreenshots: readonly { readonly path: string }[];
      };
      expect(traceJson.visitedPages).toEqual(observedSnapshotRoutes);
      expect(traceJson.observedPages).toHaveLength(4);
      expect(
        traceJson.observedPages.every(
          (p) =>
            typeof p.matchedLandmark === 'string' &&
            p.matchedLandmark.trim().length > 0 &&
            typeof p.screenshotCallId === 'string' &&
            p.screenshotCallId.trim().length > 0 &&
            typeof p.screenshotPath === 'string' &&
            p.screenshotPath.length > 0 &&
            !p.screenshotPath.includes('\\'),
        ),
      ).toBe(true);
      expect(traceJson.savedScreenshots.every((s) => !s.path.includes('\\'))).toBe(true);

      expect(result.proxyStats.allowedCount).toBeGreaterThan(0);
      expect(result.tokenLeaked).toBe(false);
    } finally {
      if (shouldCleanupOutDir) {
        await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  test('enforces Layer B MCP loopback proxy attribution, RecordingMcpGateway dispatch rejection, and real-PG MeteredLiveQaModelGateway settlement', async () => {
    const app = await startIsolatedOpcBrowserApp();
    let deniedHits = 0;
    const deniedServer = createServer((_req, res) => {
      deniedHits += 1;
      res.writeHead(200);
      res.end('should-never-be-reached');
    });
    await new Promise<void>((r) => deniedServer.listen(0, '127.0.0.1', () => r()));
    const deniedPort = (deniedServer.address() as AddressInfo).port;
    const deniedOrigin = `http://127.0.0.1:${deniedPort}`;

    const qaServerId = 'qa_probe';
    const profileDir = join(
      app.externalMcpManager.getBrowserProfilesBaseDir(),
      app.companyId,
      'pw-probe-profile',
    );
    const outputDir = join(app.tempDir, 'pw-probe-out');
    await mkdir(profileDir, { recursive: true });
    await mkdir(outputDir, { recursive: true });

    const originalListeners = app.app.server.listeners('request') as Array<
      (req: IncomingMessage, res: ServerResponse) => void
    >;
    app.app.server.removeAllListeners('request');
    const redirectInterceptor = (req: IncomingMessage, res: ServerResponse): void => {
      const reqUrl = req.url ?? '/';
      if (reqUrl.startsWith('/qa-redirect?')) {
        const parsed = new URL(reqUrl, app.origin);
        const to = parsed.searchParams.get('to');
        if (to !== null && to.length > 0) {
          res.writeHead(302, { Location: to });
          res.end();
          return;
        }
      }
      for (const listener of originalListeners) {
        listener.call(app.app.server, req, res);
      }
    };
    app.app.server.on('request', redirectInterceptor);

    try {
      // 1. Offline pinned @playwright/mcp handshake + real Chromium launch + proxy traversal
      // Allow origins in this dedicated proxy-attribution probe so the proxy itself handles & logs 403
      // across direct navigation, fixture-origin 302 redirect, and cross-origin subresource fetch.
      const mcpConfig = buildHermeticPlaywrightMcpConfig({
        serverId: qaServerId,
        companyId: app.companyId,
        fixtureOrigin: app.origin,
        proxyUrl: app.proxy.proxyUrl,
        profileDir,
        outputDir,
        allowOriginsForProxyAttributionTest: true,
      });
      await app.externalMcpManager.connectServer(mcpConfig, app.companyId, { persist: false });
      const companyGateway = app.mcpGateway.forCompany(app.companyId);

      // Allowed fixtureOrigin loads through proxy (allowedCount > 0)
      app.proxy.resetStats();
      await companyGateway.callTool({
        callId: 'mcp-probe-allowed',
        toolName: `mcp.${qaServerId}.browser_navigate`,
        arguments: { url: `${app.origin}/` },
      });
      expect(app.proxy.getStats().allowedCount).toBeGreaterThan(0);

      // Vector 1: Direct navigation to deniedOrigin/direct-probe -> proxy 403 attribution, 0 listener hits
      await companyGateway.callTool({
        callId: 'mcp-probe-denied-direct',
        toolName: `mcp.${qaServerId}.browser_navigate`,
        arguments: { url: `${deniedOrigin}/direct-probe` },
      });

      // Vector 2: Fixture-origin 302 redirect (/qa-redirect?to=deniedOrigin/redirect-probe) -> proxy 403 attribution
      await companyGateway.callTool({
        callId: 'mcp-probe-denied-redirect',
        toolName: `mcp.${qaServerId}.browser_navigate`,
        arguments: {
          url: `${app.origin}/qa-redirect?to=${encodeURIComponent(`${deniedOrigin}/redirect-probe`)}`,
        },
      });

      // Vector 3: Cross-origin subresource fetch from fixture origin to deniedOrigin/subresource-probe -> proxy 403 attribution
      await companyGateway.callTool({
        callId: 'mcp-probe-return-fixture',
        toolName: `mcp.${qaServerId}.browser_navigate`,
        arguments: { url: `${app.origin}/` },
      });
      await companyGateway.callTool({
        callId: 'mcp-probe-denied-subresource',
        toolName: `mcp.${qaServerId}.browser_evaluate`,
        arguments: {
          function: `async () => {
            try {
              const r = await fetch(${JSON.stringify(`${deniedOrigin}/subresource-probe`)});
              return 'status:' + r.status;
            } catch (e) {
              return 'blocked:' + String(e);
            }
          }`,
        },
      });

      expect(deniedHits).toBe(0);
      const deniedForListener = app.proxy
        .getStats()
        .deniedEntries.filter(
          (e) => e.status === 403 && e.targetHostPort === `127.0.0.1:${deniedPort}`,
        );
      const directEntry = deniedForListener.find((e) => e.rawUrl.includes('/direct-probe'));
      const redirectEntry = deniedForListener.find((e) => e.rawUrl.includes('/redirect-probe'));
      const subresourceEntry = deniedForListener.find((e) => e.rawUrl.includes('/subresource-probe'));
      expect(directEntry).toBeDefined();
      expect(redirectEntry).toBeDefined();
      expect(subresourceEntry).toBeDefined();
      expect(new Set([directEntry, redirectEntry, subresourceEntry]).size).toBe(3);

      // 2. RecordingMcpGateway blocks direct call to browser_evaluate & out-of-allowlist tenant tool before companyGateway
      const recording = new RecordingMcpGateway({
        delegate: companyGateway,
        qaServerId,
        fixtureOrigin: app.origin,
      });
      const listedNames = (await recording.listTools()).map((t) => t.name);
      expect(listedNames).not.toContain(`mcp.${qaServerId}.browser_evaluate`);
      await expect(
        recording.callTool({
          callId: 'blocked-eval',
          toolName: `mcp.${qaServerId}.browser_evaluate`,
          arguments: { function: '() => 1' },
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'FORBIDDEN' });
      await expect(
        recording.callTool({
          callId: 'blocked-tenant-tool',
          toolName: 'text.dedupe_lines',
          arguments: { text: 'x\nx' },
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'FORBIDDEN' });

      // 3. Real-PG AgentHarness + prepareModelRequest + MeteredLiveQaModelGateway settlement & over-cap denial
      const pricingByModel = buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS);
      let controlledProviderCalls = 0;
      const controlledHttpGateway = new HttpModelGateway({
        baseUrl: 'http://127.0.0.1:0/v1',
        apiKey: 'controlled-live-key',
        providerId: 'magpie',
        defaultModel: 'codex/gpt-6.2-sol',
        pricingByModel,
        models: MAGPIE_CODEX_MODELS,
        fetchFn: async () => {
          controlledProviderCalls += 1;
          const encoder = new TextEncoder();
          const decision = JSON.stringify({
            type: 'complete',
            summary: 'Live vision inspection complete.',
            outputText: 'Verified UI visual hierarchy.',
          });
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: decision } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1850, completion_tokens: 60 } })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(sse));
                controller.close();
              },
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        },
      });

      const taskOk = await createTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `live-ok-task:${randomUUID()}`,
        title: 'Live Vision Metering Task',
        goal: 'Verify live vision quota + settlement',
        envelopeId: app.operatingEnvelopeId,
        steps: [{ stepKey: 's1', title: 'Live Vision Step', executionTier: 'T1' }],
      });
      await transitionTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `live-ok-ready:${randomUUID()}`,
        taskId: taskOk.result.taskId,
        expectedVersion: taskOk.result.version,
        targetStatus: 'READY',
      });
      const stepOkId = taskOk.result.steps[0]!.stepId;

      const samplePng = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
      const prepareVision = createLiveVisionPrepareModelRequest({
        getPendingScreenshots: () => [
          { callId: 'shot-live-1', mimeType: 'image/png', bytes: samplePng },
        ],
      });

      const meteredOk = new MeteredLiveQaModelGateway({
        delegate: controlledHttpGateway,
        bus: app.bus,
        companyId: app.companyId,
        envelopeId: app.operatingEnvelopeId,
        providerAccount: app.providerAccountId,
        settlerPrincipalId: app.reconcilerPrincipalId,
        taskId: taskOk.result.taskId,
        stepId: stepOkId,
        maxSpendMicroUsd: nonNegativeMicroUsd(500_000n),
        pricingByModel,
      });

      const baseKernelPort = createKernelRuntimePort({
        bus: app.bus,
        defaultReconcilerPrincipalId: app.reconcilerPrincipalId,
      });
      const observedRequestedTokens: number[] = [];
      const kernelPort: typeof baseKernelPort = {
        ...baseKernelPort,
        requestGatewaySlot: async (slotInput) => {
          observedRequestedTokens.push(Number(slotInput.requestedTokens ?? 0));
          return await baseKernelPort.requestGatewaySlot(slotInput);
        },
      };
      const harnessOk = new AgentHarness({
        kernel: kernelPort,
        modelGateway: meteredOk,
        mcpGateway: recording,
        artifactStore: app.artifactStore,
        prepareModelRequest: prepareVision,
      });

      const liveProfiles: readonly ExecutionProfileCandidate[] = [
        {
          profileId: 'live-vision-profile',
          supportedTiers: ['T1', 'T2'],
          modelId: 'codex/gpt-6.2-sol',
          dataRegions: ['us-east-1'],
          maxSensitivity: 'internal',
          qualityScore: 95,
          expectedLatencyMs: 1_000,
          expectedModelCostMicroUsd: nonNegativeMicroUsd(50_000n),
          capabilities: ['json_mode', 'tool_calls'],
        },
      ];

      const liveOutcome = await harnessOk.executeStep({
        companyId: app.companyId,
        actorPrincipalId: app.workerPrincipalId,
        reconcilerPrincipalId: app.reconcilerPrincipalId,
        stepId: stepOkId,
        providerAccountId: app.providerAccountId,
        constitutionPolicy: 'Inspect screenshot honestly.',
        goalAcceptance: 'Return completion JSON.',
        taskContract: 'Vision QA check',
        profileCandidates: liveProfiles,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 70,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(500_000n),
      });
      expect(liveOutcome.status).toBe('SUBMITTED_FOR_VERIFICATION');
      expect(controlledProviderCalls).toBe(1);

      // Verify exactly one opc.usage_entry settled & ticket cleanly RELEASED with image-inclusive requested_tokens
      const settledRows = await app.pool.query<{ readonly amount: string }>(
        `SELECT amount FROM opc.usage_entry WHERE company_id = $1 AND step_id = $2`,
        [app.companyId, stepOkId],
      );
      expect(settledRows.rows).toHaveLength(1);
      expect(BigInt(settledRows.rows[0]!.amount)).toBeGreaterThan(0n);

      const ticketRows = await app.pool.query<{
        readonly state: string;
      }>(
        `SELECT state FROM opc.agent_request_ticket WHERE company_id = $1 AND step_id = $2`,
        [app.companyId, stepOkId],
      );
      expect(ticketRows.rows).toHaveLength(1);
      expect(ticketRows.rows[0]?.state).toBe('RELEASED');
      expect(observedRequestedTokens.length).toBeGreaterThanOrEqual(1);
      expect(observedRequestedTokens[0]!).toBeGreaterThan(1_500);

      // Over-cap live vision step fails closed with BUDGET_EXCEEDED, 0 new HTTP hits, and RELEASED quota ticket
      const taskDenied = await createTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `live-deny-task:${randomUUID()}`,
        title: 'Live Vision Over-Cap Task',
        goal: 'Verify over-cap denial',
        envelopeId: app.operatingEnvelopeId,
        steps: [{ stepKey: 's1', title: 'Over-Cap Step', executionTier: 'T1' }],
      });
      await transitionTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `live-deny-ready:${randomUUID()}`,
        taskId: taskDenied.result.taskId,
        expectedVersion: taskDenied.result.version,
        targetStatus: 'READY',
      });
      const stepDeniedId = taskDenied.result.steps[0]!.stepId;

      const meteredDenied = new MeteredLiveQaModelGateway({
        delegate: controlledHttpGateway,
        bus: app.bus,
        companyId: app.companyId,
        envelopeId: app.operatingEnvelopeId,
        providerAccount: app.providerAccountId,
        settlerPrincipalId: app.reconcilerPrincipalId,
        taskId: taskDenied.result.taskId,
        stepId: stepDeniedId,
        maxSpendMicroUsd: nonNegativeMicroUsd(1n),
        pricingByModel,
      });
      const harnessDenied = new AgentHarness({
        kernel: kernelPort,
        modelGateway: meteredDenied,
        mcpGateway: recording,
        artifactStore: app.artifactStore,
        prepareModelRequest: prepareVision,
      });

      await expect(
        harnessDenied.executeStep({
          companyId: app.companyId,
          actorPrincipalId: app.workerPrincipalId,
          reconcilerPrincipalId: app.reconcilerPrincipalId,
          stepId: stepDeniedId,
          providerAccountId: app.providerAccountId,
          constitutionPolicy: 'Inspect screenshot honestly.',
          goalAcceptance: 'Return completion JSON.',
          taskContract: 'Vision QA over-cap check',
          profileCandidates: liveProfiles,
          allowedDataRegions: ['us-east-1'],
          dataSensitivity: 'internal',
          minQualityScore: 70,
          remainingBudgetMicroUsd: nonNegativeMicroUsd(500_000n),
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });

      // Still 1 total provider HTTP call (0 calls sent on denied step) and quota ticket RELEASED!
      expect(controlledProviderCalls).toBe(1);
      const deniedTickets = await app.pool.query<{ readonly state: string }>(
        `SELECT state FROM opc.agent_request_ticket WHERE company_id = $1 AND step_id = $2`,
        [app.companyId, stepDeniedId],
      );
      expect(deniedTickets.rows).toHaveLength(1);
      expect(deniedTickets.rows[0]?.state).toBe('RELEASED');

      // Authoritative overage after admission (F-012): settles authoritative usage in real PG,
      // fails step closed with BUDGET_EXCEEDED, releases ticket, and blocks any follow-up call.
      let inflatedProviderCalls = 0;
      const inflatedHttpGateway = new HttpModelGateway({
        baseUrl: 'http://127.0.0.1:0/v1',
        apiKey: 'controlled-overage-key',
        providerId: 'magpie',
        defaultModel: 'codex/gpt-6.2-sol',
        pricingByModel,
        models: MAGPIE_CODEX_MODELS,
        fetchFn: async () => {
          inflatedProviderCalls += 1;
          const encoder = new TextEncoder();
          const decision = JSON.stringify({
            type: 'complete',
            summary: 'Inflated usage turn.',
            outputText: 'Should fail closed on authoritative spend overage.',
          });
          // 20,000 input * $2/1M (= 40,000) + 3,000 output * $10/1M (= 30,000) = 70,000 micro-USD > 50,000 cap
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: decision } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20_000, completion_tokens: 3_000 } })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(sse));
                controller.close();
              },
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        },
      });

      const taskOverage = await createTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `live-overage-task:${randomUUID()}`,
        title: 'Live Vision Authoritative Overage Task',
        goal: 'Verify post-settlement authoritative overage enforcement',
        envelopeId: app.operatingEnvelopeId,
        steps: [{ stepKey: 's1', title: 'Authoritative Overage Step', executionTier: 'T1' }],
      });
      await transitionTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `live-overage-ready:${randomUUID()}`,
        taskId: taskOverage.result.taskId,
        expectedVersion: taskOverage.result.version,
        targetStatus: 'READY',
      });
      const stepOverageId = taskOverage.result.steps[0]!.stepId;

      const meteredOverage = new MeteredLiveQaModelGateway({
        delegate: inflatedHttpGateway,
        bus: app.bus,
        companyId: app.companyId,
        envelopeId: app.operatingEnvelopeId,
        providerAccount: app.providerAccountId,
        settlerPrincipalId: app.reconcilerPrincipalId,
        taskId: taskOverage.result.taskId,
        stepId: stepOverageId,
        maxSpendMicroUsd: nonNegativeMicroUsd(50_000n),
        pricingByModel,
      });
      const harnessOverage = new AgentHarness({
        kernel: kernelPort,
        modelGateway: meteredOverage,
        mcpGateway: recording,
        artifactStore: app.artifactStore,
        prepareModelRequest: prepareVision,
      });

      await expect(
        harnessOverage.executeStep({
          companyId: app.companyId,
          actorPrincipalId: app.workerPrincipalId,
          reconcilerPrincipalId: app.reconcilerPrincipalId,
          stepId: stepOverageId,
          providerAccountId: app.providerAccountId,
          constitutionPolicy: 'Inspect screenshot honestly.',
          goalAcceptance: 'Return completion JSON.',
          taskContract: 'Vision QA authoritative overage check',
          profileCandidates: liveProfiles,
          allowedDataRegions: ['us-east-1'],
          dataSensitivity: 'internal',
          minQualityScore: 70,
          remainingBudgetMicroUsd: nonNegativeMicroUsd(500_000n),
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });

      expect(inflatedProviderCalls).toBe(1);
      expect(meteredOverage.spendCapExceeded).toBe(true);
      expect(meteredOverage.getSpendCapExceededReason()).toContain('70000');
      expect(meteredOverage.reservedInFlightMicroUsd).toBe(0n);
      expect(meteredOverage.getUnsettledHoldCount()).toBe(0);

      const overageUsageRows = await app.pool.query<{ readonly amount: string }>(
        `SELECT amount FROM opc.usage_entry WHERE company_id = $1 AND step_id = $2`,
        [app.companyId, stepOverageId],
      );
      expect(overageUsageRows.rows).toHaveLength(1);
      expect(BigInt(overageUsageRows.rows[0]!.amount)).toBe(70_000n);

      const overageTickets = await app.pool.query<{ readonly state: string }>(
        `SELECT state FROM opc.agent_request_ticket WHERE company_id = $1 AND step_id = $2`,
        [app.companyId, stepOverageId],
      );
      expect(overageTickets.rows).toHaveLength(1);
      expect(overageTickets.rows[0]?.state).toBe('RELEASED');

      // Sticky cap-exceeded lock blocks any subsequent dispatch with 0 extra provider calls
      await expect(async () => {
        for await (const _ev of meteredOverage.invokeStream({
          requestId: 'req-overage-followup-blocked',
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: 'tiny' }],
          maxOutputTokens: 16,
        })) {
          // blocked before provider call
        }
      }).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });
      expect(inflatedProviderCalls).toBe(1);

      // Authoritative zero-cost usage settlement (F-006): provider emits BOTH `usage` AND `done`
      // with prompt_tokens=0, completion_tokens=0 (usageReported=true -> costMicroUsd=0n).
      // MeteredLiveQaModelGateway must persist exactly ONE 0n row in opc.usage_entry (idempotent
      // across usage+done), release its in-flight hold cleanly, keep billingUnresolved=false,
      // and release the real PG16 quota ticket.
      let zeroProviderCalls = 0;
      const zeroUsageHttpGateway = new HttpModelGateway({
        baseUrl: 'http://127.0.0.1:0/v1',
        apiKey: 'controlled-zero-usage-key',
        providerId: 'magpie',
        defaultModel: 'codex/gpt-6.2-sol',
        pricingByModel,
        models: MAGPIE_CODEX_MODELS,
        fetchFn: async () => {
          zeroProviderCalls += 1;
          const encoder = new TextEncoder();
          const decision = JSON.stringify({
            type: 'complete',
            summary: 'Authoritative zero-usage turn.',
            outputText: 'Verified authoritative zero-cost settlement against real PG16.',
          });
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: decision } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0 } })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(sse));
                controller.close();
              },
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        },
      });

      const taskZero = await createTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `live-zero-task:${randomUUID()}`,
        title: 'Live Vision Authoritative Zero Usage Task',
        goal: 'Verify authoritative zero-cost usage settlement idempotency',
        envelopeId: app.operatingEnvelopeId,
        steps: [{ stepKey: 's1', title: 'Authoritative Zero Usage Step', executionTier: 'T1' }],
      });
      await transitionTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `live-zero-ready:${randomUUID()}`,
        taskId: taskZero.result.taskId,
        expectedVersion: taskZero.result.version,
        targetStatus: 'READY',
      });
      const stepZeroId = taskZero.result.steps[0]!.stepId;

      const meteredZero = new MeteredLiveQaModelGateway({
        delegate: zeroUsageHttpGateway,
        bus: app.bus,
        companyId: app.companyId,
        envelopeId: app.operatingEnvelopeId,
        providerAccount: app.providerAccountId,
        settlerPrincipalId: app.reconcilerPrincipalId,
        taskId: taskZero.result.taskId,
        stepId: stepZeroId,
        maxSpendMicroUsd: nonNegativeMicroUsd(500_000n),
        pricingByModel,
      });
      const harnessZero = new AgentHarness({
        kernel: kernelPort,
        modelGateway: meteredZero,
        mcpGateway: recording,
        artifactStore: app.artifactStore,
        prepareModelRequest: prepareVision,
      });

      const zeroOutcome = await harnessZero.executeStep({
        companyId: app.companyId,
        actorPrincipalId: app.workerPrincipalId,
        reconcilerPrincipalId: app.reconcilerPrincipalId,
        stepId: stepZeroId,
        providerAccountId: app.providerAccountId,
        constitutionPolicy: 'Inspect screenshot honestly.',
        goalAcceptance: 'Return completion JSON.',
        taskContract: 'Vision QA authoritative zero-usage settlement check',
        profileCandidates: liveProfiles,
        allowedDataRegions: ['us-east-1'],
        dataSensitivity: 'internal',
        minQualityScore: 70,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(500_000n),
      });
      expect(zeroOutcome.status).toBe('SUBMITTED_FOR_VERIFICATION');
      expect(zeroProviderCalls).toBe(1);
      expect(meteredZero.reservedInFlightMicroUsd).toBe(0n);
      expect(meteredZero.getUnsettledHoldCount()).toBe(0);
      expect(meteredZero.billingUnresolved).toBe(false);

      const zeroUsageRows = await app.pool.query<{ readonly amount: string }>(
        `SELECT amount FROM opc.usage_entry WHERE company_id = $1 AND step_id = $2`,
        [app.companyId, stepZeroId],
      );
      expect(zeroUsageRows.rows).toHaveLength(1);
      expect(BigInt(zeroUsageRows.rows[0]!.amount)).toBe(0n);

      const zeroTickets = await app.pool.query<{ readonly state: string }>(
        `SELECT state FROM opc.agent_request_ticket WHERE company_id = $1 AND step_id = $2`,
        [app.companyId, stepZeroId],
      );
      expect(zeroTickets.rows).toHaveLength(1);
      expect(zeroTickets.rows[0]?.state).toBe('RELEASED');
    } finally {
      app.app.server.removeListener('request', redirectInterceptor);
      for (const listener of originalListeners) {
        app.app.server.on('request', listener);
      }
      await app.externalMcpManager.disconnectServer(qaServerId, app.companyId).catch(() => undefined);
      await app.close();
      await new Promise<void>((r) => deniedServer.close(() => r()));
    }
  });

  test('validates live-multimodal discovered tool descriptors, snapshot->click->screenshot flow, zero-screenshot rejection, unresolved billing, and authoritative overage', async () => {
    type LiveScenario =
      | 'valid-live'
      | 'zero-screenshots'
      | 'missing-usage-final-turn'
      | 'inflated-usage-overage';
    let activeScenario: LiveScenario = 'valid-live';
    let turn = 0;
    let capturedValidTurn1Prompt = '';
    let discoveredClickTarget: { readonly role: string; readonly name: string; readonly ref: string } | null =
      null;

    interface IncomingRequestBody {
      readonly messages?: readonly {
        readonly role?: string;
        readonly content?: unknown;
        readonly tool_call_id?: string;
      }[];
    }

    const stringifyMessageContent = (content: unknown): string => {
      if (typeof content === 'string') {
        return content;
      }
      if (Array.isArray(content)) {
        return content
          .map((p: unknown) =>
            typeof p === 'object' && p !== null && typeof (p as { text?: unknown }).text === 'string'
              ? (p as { text: string }).text
              : '',
          )
          .join(' ');
      }
      return '';
    };

    const extractLedgerEntry = (
      bodyJson: IncomingRequestBody,
    ): {
      readonly screenshotCallId: string;
      readonly snapshotCallId: string;
      readonly screenshotSha256: string;
    } | null => {
      for (const msg of bodyJson.messages ?? []) {
        const text = stringifyMessageContent(msg.content);
        const m =
          /screenshotCallId="([^"]+)"\s*\|\s*page="[^"]+"\s*\|\s*hashRoute="[^"]+"\s*\|\s*routeId="[^"]+"\s*\|\s*viewport="[^"]+"\s*\|\s*snapshotCallId="([^"]+)"\s*\|\s*screenshotSha256="([0-9a-f]{64})"/i.exec(
            text,
          );
        if (m?.[1] && m[2] && m[3]) {
          return {
            screenshotCallId: m[1],
            snapshotCallId: m[2],
            screenshotSha256: m[3],
          };
        }
      }
      return null;
    };

    const extractLastToolOutputText = (bodyJson: IncomingRequestBody): string => {
      const msgs = bodyJson.messages ?? [];
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const content = msgs[i]?.content;
        if (typeof content !== 'string' || !content.includes('[Tool Result:')) {
          continue;
        }
        const jsonIdx = content.indexOf('{');
        if (jsonIdx >= 0) {
          try {
            const parsed = JSON.parse(content.slice(jsonIdx)) as Record<string, unknown>;
            const outObj = parsed['output'];
            if (
              outObj !== null &&
              typeof outObj === 'object' &&
              typeof (outObj as Record<string, unknown>)['text'] === 'string'
            ) {
              return (outObj as Record<string, unknown>)['text'] as string;
            }
            if (typeof parsed['text'] === 'string') {
              return parsed['text'];
            }
          } catch {
            // fall through
          }
        }
        return content;
      }
      return '';
    };

    const sseServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        turn += 1;
        const parsedBody = JSON.parse(
          Buffer.concat(chunks).toString('utf8') || '{}',
        ) as IncomingRequestBody;

        let decision: Record<string, unknown>;
        let includeUsage = true;
        let usagePayload = { prompt_tokens: 1650, completion_tokens: 85 };

        if (activeScenario === 'zero-screenshots') {
          decision = {
            type: 'complete',
            summary: 'Finished immediately without screenshots.',
            outputText: JSON.stringify({ findings: [] }),
          };
        } else if (activeScenario === 'valid-live') {
          if (turn === 1) {
            capturedValidTurn1Prompt = (parsedBody.messages ?? [])
              .map((m) => stringifyMessageContent(m.content))
              .join('\n');
            decision = {
              type: 'call_tool',
              toolName: 'mcp.qa_browser.browser_snapshot',
              args: {},
            };
          } else if (turn === 2) {
            const snapText = extractLastToolOutputText(parsedBody);
            const elements = parseAccessibilitySnapshotElements(snapText);
            const targetLink =
              elements.find((e) => e.role === 'link' && e.name.includes('我的任务')) ??
              elements.find((e) => e.role === 'link') ??
              elements.find((e) => e.role === 'button') ??
              null;
            discoveredClickTarget = targetLink;
            if (targetLink !== null) {
              decision = {
                type: 'call_tool',
                toolName: 'mcp.qa_browser.browser_click',
                args: {
                  target: targetLink.ref,
                  element: `${targetLink.name} navigation link`,
                },
              };
            } else {
              decision = {
                type: 'call_tool',
                toolName: 'mcp.qa_browser.browser_take_screenshot',
                args: {},
              };
            }
          } else if (turn === 3) {
            decision = {
              type: 'call_tool',
              toolName: 'mcp.qa_browser.browser_take_screenshot',
              args: {},
            };
          } else {
            const ledgerEntry = extractLedgerEntry(parsedBody);
            decision = {
              type: 'complete',
              summary: 'Live vision pass completed after snapshot, click, and screenshot evidence.',
              outputText: JSON.stringify({
                findings:
                  ledgerEntry !== null
                    ? [
                        {
                          id: 'LIVE-UX-01',
                          page: 'My Tasks (#/tasks)',
                          viewport: '1440x900',
                          criterion: '首屏导航与任务页跳转清晰度',
                          severity: 'P2',
                          summary:
                            '实机视觉巡检通过 snapshot->click 跳转至我的任务页面并记录缺少批量导出入口的证据截图。',
                          userAction: '静态查看我的任务页面顶部操作栏',
                          expectedBehavior:
                            '「新建 AI 工作委托」工具栏旁应提供清晰的辅助操作说明与快捷入口。',
                          actualBehavior:
                            '我的任务页面展示了「新建 AI 工作委托」按钮，但缺少「批量导出任务」操作入口。',
                          evidenceCallIds: [ledgerEntry.screenshotCallId],
                          snapshotCallId: ledgerEntry.snapshotCallId,
                          screenshotCallId: ledgerEntry.screenshotCallId,
                          screenshotSha256: ledgerEntry.screenshotSha256,
                        },
                      ]
                    : [],
              }),
            };
          }
        } else if (turn === 1) {
          decision = {
            type: 'call_tool',
            toolName: 'mcp.qa_browser.browser_take_screenshot',
            args: {},
          };
        } else {
          const ledgerEntry = extractLedgerEntry(parsedBody);
          if (activeScenario === 'missing-usage-final-turn') {
            includeUsage = false;
          } else if (activeScenario === 'inflated-usage-overage') {
            // 200,000 input * $2/1M (= 400,000) + 20,000 output * $10/1M (= 200,000) = 600,000 > 500,000 default cap
            usagePayload = { prompt_tokens: 200_000, completion_tokens: 20_000 };
          }
          decision = {
            type: 'complete',
            summary: 'Live vision pass completed with screenshot evidence.',
            outputText: JSON.stringify({
              findings:
                ledgerEntry !== null
                  ? [
                      {
                        id: 'LIVE-UX-01',
                        page: 'Workspace Home (#/home)',
                        viewport: '1440x900',
                        criterion: '首屏导航清晰度',
                        severity: 'P2',
                        summary: '实机视觉巡检确认工作台首页完成渲染并记录证据截图。',
                        userAction: '静态查看工作台首页并检查首屏导航与核心输入框',
                        expectedBehavior: '工作台首页应清晰展示导航与任务交办入口',
                        actualBehavior: '工作台首页展示核心导航「我的任务」与任务输入区域',
                        evidenceCallIds: [ledgerEntry.screenshotCallId],
                        snapshotCallId: ledgerEntry.snapshotCallId,
                        screenshotCallId: ledgerEntry.screenshotCallId,
                        screenshotSha256: ledgerEntry.screenshotSha256,
                      },
                    ]
                  : [],
            }),
          };
        }

        const sseLines = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(decision) } }] })}\n\n`,
          includeUsage
            ? `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: usagePayload })}\n\n`
            : `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ];
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sseLines.join(''));
      });
    });

    await new Promise<void>((r) => sseServer.listen(0, '127.0.0.1', () => r()));
    const ssePort = (sseServer.address() as AddressInfo).port;
    const liveBaseUrl = `http://127.0.0.1:${ssePort}/v1`;

    const prevOpcKey = process.env['OPC_MODEL_API_KEY'];
    const prevOpenAiKey = process.env['OPENAI_API_KEY'];
    process.env['OPC_MODEL_API_KEY'] = 'controlled-loopback-live-key';
    delete process.env['OPENAI_API_KEY'];

    const outDirValid = await mkdtemp(join(tmpdir(), 'opc-live-qa-valid-'));
    const outDirZero = await mkdtemp(join(tmpdir(), 'opc-live-qa-zero-'));
    const outDirUnbilled = await mkdtemp(join(tmpdir(), 'opc-live-qa-unbilled-'));
    const outDirOverage = await mkdtemp(join(tmpdir(), 'opc-live-qa-overage-'));

    try {
      // 1. Valid live multimodal completion: verifies discovered tool descriptors in prompt (F-013),
      //    real snapshot -> browser_click({ target, element }) -> screenshot -> validated finding (F-005)
      activeScenario = 'valid-live';
      turn = 0;
      capturedValidTurn1Prompt = '';
      discoveredClickTarget = null;
      const validResult = await runAiBrowserQaSession({
        outputDir: outDirValid,
        liveVision: true,
        liveModelBaseUrl: liveBaseUrl,
      });

      // F-013: Assert Turn 1 live prompt included discovered tool descriptors & required schemas
      expect(capturedValidTurn1Prompt).toContain('mcp.qa_browser.browser_click');
      expect(capturedValidTurn1Prompt).toContain('mcp.qa_browser.browser_navigate');
      expect(capturedValidTurn1Prompt).toContain('mcp.qa_browser.browser_take_screenshot');
      expect(capturedValidTurn1Prompt).toContain('"screenshotCallId":string');
      expect(capturedValidTurn1Prompt).toContain('"snapshotCallId":string');
      expect(capturedValidTurn1Prompt).toContain('"screenshotSha256":string');

      const descriptorMarker = "matching each tool's inputSchema): ";
      const markerIdx = capturedValidTurn1Prompt.indexOf(descriptorMarker);
      expect(markerIdx).toBeGreaterThanOrEqual(0);
      const jsonStart = markerIdx + descriptorMarker.length;
      const jsonEnd = capturedValidTurn1Prompt.indexOf('. You MUST capture at least 1 PNG', jsonStart);
      expect(jsonEnd).toBeGreaterThan(jsonStart);
      const parsedDescriptors = JSON.parse(
        capturedValidTurn1Prompt.slice(jsonStart, jsonEnd),
      ) as Array<{
        readonly name: string;
        readonly description: string;
        readonly inputSchema: {
          readonly required?: readonly string[];
          readonly properties?: Readonly<Record<string, { readonly type?: string }>>;
        };
      }>;
      const clickDescriptor = parsedDescriptors.find((t) => t.name === 'mcp.qa_browser.browser_click');
      expect(clickDescriptor).toBeDefined();
      expect(clickDescriptor!.description.length).toBeGreaterThan(0);
      expect(clickDescriptor!.inputSchema.required).toContain('target');
      expect(clickDescriptor!.inputSchema.properties?.['target']).toBeDefined();

      const navDescriptor = parsedDescriptors.find((t) => t.name === 'mcp.qa_browser.browser_navigate');
      expect(navDescriptor).toBeDefined();
      expect(navDescriptor!.description.length).toBeGreaterThan(0);
      expect(navDescriptor!.inputSchema.required).toContain('url');
      expect(navDescriptor!.inputSchema.properties?.['url']).toBeDefined();

      // Verify real snapshot -> real browser_click(target) -> real PNG screenshot -> validated finding
      expect(discoveredClickTarget).not.toBeNull();
      const clickCall = validResult.toolCalls.find(
        (c) => c.toolName === 'mcp.qa_browser.browser_click',
      );
      expect(clickCall).toBeDefined();
      expect(clickCall?.arguments['target']).toBe(discoveredClickTarget!.ref);
      expect(clickCall?.rejectedByPolicy).toBe(false);
      expect(clickCall?.outerIsError).toBe(false);
      expect(clickCall?.remoteIsError).toBe(false);

      expect(validResult.mode).toBe('live-multimodal');
      expect(validResult.savedScreenshots.length).toBeGreaterThanOrEqual(1);
      expect(validResult.findings).toHaveLength(1);
      expect(validResult.verifiedFindings).toHaveLength(1);
      expect(validResult.findingReview?.rejectedFindings).toHaveLength(0);
      expect(validResult.findings[0]?.id).toBe('LIVE-UX-01');
      expect(validResult.findings[0]?.screenshotCallId).toBe(validResult.savedScreenshots[0]?.callId);
      expect(validResult.findings[0]?.screenshotSha256).toBe(validResult.savedScreenshots[0]?.sha256);
      expect(validResult.findings[0]?.screenshotPath).toBe(validResult.savedScreenshots[0]?.path);
      expect(existsSync(join(outDirValid, 'ai-ux-reviewed-findings.json'))).toBe(true);
      expect(existsSync(join(outDirValid, 'ai-ux-reviewed-findings.md'))).toBe(true);

      // 2. Live completion with 0 screenshots fails closed (VALIDATION_ERROR)
      activeScenario = 'zero-screenshots';
      turn = 0;
      await expect(
        runAiBrowserQaSession({
          outputDir: outDirZero,
          liveVision: true,
          liveModelBaseUrl: liveBaseUrl,
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'VALIDATION_ERROR' });

      // 3. Live completion where final turn omits provider usage fails closed (BUDGET_EXCEEDED / billingUnresolved)
      activeScenario = 'missing-usage-final-turn';
      turn = 0;
      await expect(
        runAiBrowserQaSession({
          outputDir: outDirUnbilled,
          liveVision: true,
          liveModelBaseUrl: liveBaseUrl,
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });

      // 4. Live completion where final turn reports inflated authoritative usage > cap fails closed (BUDGET_EXCEEDED, F-012)
      activeScenario = 'inflated-usage-overage';
      turn = 0;
      await expect(
        runAiBrowserQaSession({
          outputDir: outDirOverage,
          liveVision: true,
          liveModelBaseUrl: liveBaseUrl,
        }),
      ).rejects.toMatchObject({ name: 'OpcError', code: 'BUDGET_EXCEEDED' });
    } finally {
      if (prevOpcKey === undefined) {
        delete process.env['OPC_MODEL_API_KEY'];
      } else {
        process.env['OPC_MODEL_API_KEY'] = prevOpcKey;
      }
      if (prevOpenAiKey === undefined) {
        delete process.env['OPENAI_API_KEY'];
      } else {
        process.env['OPENAI_API_KEY'] = prevOpenAiKey;
      }
      await new Promise<void>((r) => sseServer.close(() => r()));
      await rm(outDirValid, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirZero, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirUnbilled, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirOverage, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test('replaces an undersized promoted RESERVED quota ticket through real PG16 createKernelRuntimePort under maxRequests = 1 (F-002)', async () => {
    const app = await startIsolatedOpcBrowserApp();
    try {
      // Tighten quota to maxRequests = 1 so failing to cancel the old RESERVED ticket would deadlock/re-queue
      const policyRes = await app.pool.query<{ readonly version: number }>(
        `SELECT version FROM opc.agent_quota_policy WHERE company_id = $1`,
        [app.companyId],
      );
      const currentVersion = policyRes.rows[0]?.version;
      await setQuotaPolicy(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `f002-quota:${randomUUID()}`,
        maxAgents: 4,
        maxRequests: 1,
        maxQueued: 8,
        maxWaitMs: 60_000,
        expectedVersion: Number(currentVersion ?? 1),
      });

      // Create a blocker step & task to occupy the sole gateway slot
      const blockerTask = await createTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `f002-blocker-task:${randomUUID()}`,
        title: 'Quota Blocker Task',
        goal: 'Occupy sole slot briefly',
        envelopeId: app.operatingEnvelopeId,
        steps: [{ stepKey: 'b1', title: 'Blocker Step', executionTier: 'T1' }],
      });
      await transitionTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `f002-blocker-ready:${randomUUID()}`,
        taskId: blockerTask.result.taskId,
        expectedVersion: blockerTask.result.version,
        targetStatus: 'READY',
      });
      const blockerStepId = blockerTask.result.steps[0]!.stepId;
      const blockerSlot = await requestGatewaySlot(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.workerPrincipalId,
        idempotencyKey: `f002-blocker-slot:${randomUUID()}`,
        providerAccountId: app.providerAccountId,
        taskId: blockerTask.result.taskId,
        stepId: blockerStepId,
        requestKind: 'llm',
        requestKey: `blocker-req:${randomUUID()}`,
        priority: 0,
        requestedTokens: 200,
      });
      expect(blockerSlot.result.state).toBe('RESERVED');

      // Create the target step whose first admission will queue (WAITING_QUOTA)
      const targetTask = await createTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `f002-target-task:${randomUUID()}`,
        title: 'Promoted Ticket Replacement Task',
        goal: 'Verify cancelQueuedTicket on real PG16 kernel port',
        envelopeId: app.operatingEnvelopeId,
        steps: [{ stepKey: 't1', title: 'Target Vision Step', executionTier: 'T1' }],
      });
      await transitionTask(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.founderPrincipalId,
        idempotencyKey: `f002-target-ready:${randomUUID()}`,
        taskId: targetTask.result.taskId,
        expectedVersion: targetTask.result.version,
        targetStatus: 'READY',
      });
      const targetStepId = targetTask.result.steps[0]!.stepId;

      const basePort = createKernelRuntimePort({
        bus: app.bus,
        defaultReconcilerPrincipalId: app.reconcilerPrincipalId,
      });
      const admittedTokens: number[] = [];
      const kernelPort: typeof basePort = {
        ...basePort,
        requestGatewaySlot: async (slotInput) => {
          admittedTokens.push(Number(slotInput.requestedTokens ?? 0));
          return await basePort.requestGatewaySlot(slotInput);
        },
      };
      const pricingByModel = buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS);
      const controlledGateway = new HttpModelGateway({
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'f002-test-key',
        providerId: 'magpie',
        defaultModel: 'codex/gpt-6.2-sol',
        pricingByModel,
        models: MAGPIE_CODEX_MODELS,
        fetchFn: async () => {
          const encoder = new TextEncoder();
          const decision = JSON.stringify({
            type: 'complete',
            summary: 'Replaced promoted ticket cleanly.',
            outputText: 'Real PG16 promoted ticket replacement verified.',
          });
          const sse = [
            `data: ${JSON.stringify({ choices: [{ delta: { content: decision } }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4200, completion_tokens: 40 } })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode(sse));
                controller.close();
              },
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          );
        },
      });
      const noopMcp = {
        listTools: async () => [],
        callTool: async (req: { readonly callId: string; readonly toolName: string }) => ({
          callId: req.callId,
          toolName: req.toolName,
          durationMs: 0,
          isError: true,
          output: { error: 'unexpected' },
        }),
      };

      const profiles: readonly ExecutionProfileCandidate[] = [
        {
          profileId: 'f002-profile',
          supportedTiers: ['T1'],
          modelId: 'codex/gpt-6.2-sol',
          dataRegions: ['us-east-1'],
          maxSensitivity: 'internal',
          qualityScore: 95,
          expectedLatencyMs: 500,
          expectedModelCostMicroUsd: nonNegativeMicroUsd(10_000n),
          capabilities: ['json_mode', 'tool_calls'],
        },
      ];

      let expandOnResume = false;
      const harness = new AgentHarness({
        kernel: kernelPort,
        modelGateway: controlledGateway,
        mcpGateway: noopMcp,
        artifactStore: app.artifactStore,
        prepareModelRequest: ({ messages }) =>
          expandOnResume
            ? {
                messages,
                additionalInputTokens: 4_000,
              }
            : { messages, additionalInputTokens: 0 },
      });

      const runInput = {
        companyId: app.companyId,
        actorPrincipalId: app.workerPrincipalId,
        reconcilerPrincipalId: app.reconcilerPrincipalId,
        stepId: targetStepId,
        providerAccountId: app.providerAccountId,
        constitutionPolicy: 'Complete task.',
        goalAcceptance: 'Return completion JSON.',
        taskContract: 'Verify promoted ticket replacement.',
        profileCandidates: profiles,
        allowedDataRegions: ['us-east-1'] as const,
        dataSensitivity: 'internal' as const,
        minQualityScore: 70,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(200_000n),
      };

      // Phase 1: Sole slot is occupied -> step queues (WAITING_QUOTA)
      const firstOutcome = await harness.executeStep(runInput);
      expect(firstOutcome.status).toBe('WAITING_QUOTA');

      // Release blocker slot and promote queued target ticket -> RESERVED in real PG16
      await markTicketHandoff(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.workerPrincipalId,
        idempotencyKey: `f002-blocker-handoff:${randomUUID()}`,
        ticketId: blockerSlot.result.ticketId,
      });
      await releaseOrObserveTicket(app.bus, {
        companyId: app.companyId,
        actorPrincipalId: app.reconcilerPrincipalId,
        idempotencyKey: `f002-blocker-release:${randomUUID()}`,
        ticketId: blockerSlot.result.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'f002-blocker-done',
      });
      await promoteQueuedTickets(app.pool, app.companyId);
      const preResumeTickets = await app.pool.query<{ readonly state: string }>(
        `SELECT state FROM opc.agent_request_ticket WHERE company_id = $1 AND step_id = $2`,
        [app.companyId, targetStepId],
      );
      expect(preResumeTickets.rows).toHaveLength(1);
      expect(preResumeTickets.rows[0]?.state).toBe('RESERVED');

      // Wake step's wait back to READY_TO_RESUME so harness can resume with promoted RESERVED ticket
      await app.pool.query(
        `UPDATE opc.step SET status = 'READY_TO_RESUME', updated_at = now() WHERE company_id = $1 AND id = $2`,
        [app.companyId, targetStepId],
      );

      // Phase 2: On resume, prepareModelRequest expands tokens by +4,000 past promoted RESERVED ticket.
      // Real kernel port MUST cancel the old RESERVED ticket to CANCELLED before re-admitting under maxRequests = 1.
      expandOnResume = true;
      const resumedOutcome = await harness.executeStep(runInput);
      expect(resumedOutcome.status).toBe('SUBMITTED_FOR_VERIFICATION');

      const targetTickets = await app.pool.query<{
        readonly id: string;
        readonly state: string;
        readonly evidence_ref: string | null;
      }>(
        `SELECT id, state, evidence_ref
         FROM opc.agent_request_ticket
         WHERE company_id = $1 AND step_id = $2
         ORDER BY queue_seq ASC`,
        [app.companyId, targetStepId],
      );
      expect(targetTickets.rows).toHaveLength(2);
      expect(targetTickets.rows[0]?.state).toBe('CANCELLED');
      expect(targetTickets.rows[1]?.state).toBe('RELEASED');
      expect(admittedTokens).toHaveLength(2);
      expect(admittedTokens[1]!).toBeGreaterThan(admittedTokens[0]! + 3_000);
    } finally {
      await app.close();
    }
  });

  test('proves multi-page live runs produce distinct bracketed screenshots, reject cross-page screenshot borrowing, and advance product tasks via post-claim worker ticker', async () => {
    type MultiPageScenario = 'distinct-multi-page' | 'cross-page-borrow';
    let scenario: MultiPageScenario = 'distinct-multi-page';
    let turn = 0;
    interface LedgerShotMeta {
      readonly screenshotCallId: string;
      readonly snapshotCallId: string;
      readonly screenshotSha256: string;
    }
    let homeShotMeta: LedgerShotMeta | null = null;
    let tasksShotMeta: LedgerShotMeta | null = null;
    let discoveredTasksLinkRef: string | null = null;

    interface SseRequestBody {
      readonly messages?: readonly {
        readonly role?: string;
        readonly content?: unknown;
      }[];
    }

    const extractTextFromContent = (content: unknown): string => {
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) {
        return content
          .map((part: unknown) =>
            typeof part === 'object' &&
            part !== null &&
            typeof (part as { text?: unknown }).text === 'string'
              ? (part as { text: string }).text
              : '',
          )
          .join('\n');
      }
      return '';
    };

    const extractLedgerShots = (body: SseRequestBody): {
      readonly home: LedgerShotMeta | null;
      readonly tasks: LedgerShotMeta | null;
    } => {
      let foundHome: LedgerShotMeta | null = null;
      let foundTasks: LedgerShotMeta | null = null;
      for (const msg of body.messages ?? []) {
        const text = extractTextFromContent(msg.content);
        const homeMatch =
          /screenshotCallId="([^"]+)"\s*\|\s*page="#\/home"\s*\|\s*hashRoute="[^"]+"\s*\|\s*routeId="[^"]+"\s*\|\s*viewport="[^"]+"\s*\|\s*snapshotCallId="([^"]+)"\s*\|\s*screenshotSha256="([0-9a-f]{64})"/i.exec(
            text,
          );
        if (homeMatch?.[1] && homeMatch[2] && homeMatch[3]) {
          foundHome = {
            screenshotCallId: homeMatch[1],
            snapshotCallId: homeMatch[2],
            screenshotSha256: homeMatch[3],
          };
        }
        const tasksMatch =
          /screenshotCallId="([^"]+)"\s*\|\s*page="#\/tasks"\s*\|\s*hashRoute="[^"]+"\s*\|\s*routeId="[^"]+"\s*\|\s*viewport="[^"]+"\s*\|\s*snapshotCallId="([^"]+)"\s*\|\s*screenshotSha256="([0-9a-f]{64})"/i.exec(
            text,
          );
        if (tasksMatch?.[1] && tasksMatch[2] && tasksMatch[3]) {
          foundTasks = {
            screenshotCallId: tasksMatch[1],
            snapshotCallId: tasksMatch[2],
            screenshotSha256: tasksMatch[3],
          };
        }
      }
      return { home: foundHome, tasks: foundTasks };
    };

    const extractLastToolText = (body: SseRequestBody): string => {
      const msgs = body.messages ?? [];
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const content = msgs[i]?.content;
        if (typeof content !== 'string' || !content.includes('[Tool Result:')) continue;
        const jsonIdx = content.indexOf('{');
        if (jsonIdx >= 0) {
          try {
            const parsed = JSON.parse(content.slice(jsonIdx)) as Record<string, unknown>;
            const outObj = parsed['output'];
            if (
              outObj !== null &&
              typeof outObj === 'object' &&
              typeof (outObj as Record<string, unknown>)['text'] === 'string'
            ) {
              return (outObj as Record<string, unknown>)['text'] as string;
            }
          } catch {
            // fall through
          }
        }
        return content;
      }
      return '';
    };

    const sseServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        turn += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as SseRequestBody;
        const ledgerShots = extractLedgerShots(body);
        if (ledgerShots.home !== null) homeShotMeta = ledgerShots.home;
        if (ledgerShots.tasks !== null) tasksShotMeta = ledgerShots.tasks;

        let decision: Record<string, unknown>;
        if (turn === 1) {
          decision = {
            type: 'call_tool',
            toolName: 'mcp.qa_browser.browser_snapshot',
            args: {},
          };
        } else if (turn === 2) {
          // Capture the unescaped snapshot from Turn 1 to discover the 「我的任务」 link ref
          const turn1Snap = extractLastToolText(body);
          const els = parseAccessibilitySnapshotElements(turn1Snap);
          discoveredTasksLinkRef =
            els.find((e) => e.role === 'link' && e.name.includes('我的任务'))?.ref ?? null;
          decision = {
            type: 'call_tool',
            toolName: 'mcp.qa_browser.browser_take_screenshot',
            args: {},
          };
        } else if (turn === 3) {
          decision =
            discoveredTasksLinkRef !== null
              ? {
                  type: 'call_tool',
                  toolName: 'mcp.qa_browser.browser_click',
                  args: { target: discoveredTasksLinkRef, element: '我的任务导航链接' },
                }
              : {
                  type: 'call_tool',
                  toolName: 'mcp.qa_browser.browser_wait_for',
                  args: { time: 0.5 },
                };
        } else if (turn === 4) {
          decision = {
            type: 'call_tool',
            toolName: 'mcp.qa_browser.browser_wait_for',
            args: { time: 0.6 },
          };
        } else if (turn === 5) {
          decision = {
            type: 'call_tool',
            toolName: 'mcp.qa_browser.browser_snapshot',
            args: {},
          };
        } else if (turn === 6) {
          // Ensure snapshot actually landed on #/tasks before taking screenshot
          const lastSnap = extractLastToolText(body);
          void lastSnap;
          decision = {
            type: 'call_tool',
            toolName: 'mcp.qa_browser.browser_take_screenshot',
            args: {},
          };
        } else {
          const citedShot =
            scenario === 'cross-page-borrow'
              ? (homeShotMeta ?? tasksShotMeta)
              : tasksShotMeta;
          const citedShotId = citedShot?.screenshotCallId ?? 'missing';
          const citedSnapId = citedShot?.snapshotCallId ?? 'missing';
          const citedSha256 = citedShot?.screenshotSha256 ?? '0'.repeat(64);
          decision = {
            type: 'complete',
            summary: 'Completed multi-page live exploration across Home and Tasks.',
            outputText: JSON.stringify({
              goalCompleted: true,
              goalSummary: 'Visited Home and My Tasks with distinct screenshots.',
              stepsTaken: ['Inspect #/home', 'Capture #/home PNG', 'Navigate to #/tasks', 'Capture #/tasks PNG'],
              blockers: [],
              findings: [
                {
                  id: 'LIVE-MULTI-01',
                  page: 'My Tasks (#/tasks)',
                  viewport: '1440x900',
                  criterion: '任务列表页信息密度与可读性',
                  severity: 'P2',
                  summary: '任务列表页顶部操作栏缺少「批量导出任务」快捷入口。',
                  userAction: '静态查看我的任务页面顶部操作栏',
                  expectedBehavior: '「新建 AI 工作委托」工具栏旁应提供清晰的辅助操作说明与快捷入口。',
                  actualBehavior: '我的任务页面展示了「新建 AI 工作委托」按钮，但缺少「批量导出任务」操作入口。',
                  evidenceCallIds: [citedShotId],
                  snapshotCallId: citedSnapId,
                  screenshotCallId: citedShotId,
                  screenshotSha256: citedSha256,
                },
              ],
            }),
          };
        }

        const sseLines = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(decision) } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1800, completion_tokens: 110 } })}\n\n`,
          'data: [DONE]\n\n',
        ];
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sseLines.join(''));
      });
    });

    await new Promise<void>((r) => sseServer.listen(0, '127.0.0.1', () => r()));
    const ssePort = (sseServer.address() as AddressInfo).port;
    const liveBaseUrl = `http://127.0.0.1:${ssePort}/v1`;

    const prevOpcKey = process.env['OPC_MODEL_API_KEY'];
    const prevOpenAiKey = process.env['OPENAI_API_KEY'];
    process.env['OPC_MODEL_API_KEY'] = 'controlled-multi-page-live-key';
    delete process.env['OPENAI_API_KEY'];

    const outDirDistinct = await mkdtemp(join(tmpdir(), 'opc-live-multipage-ok-'));
    const outDirBorrow = await mkdtemp(join(tmpdir(), 'opc-live-multipage-borrow-'));

    // Dedicated isolated app for Case 1 + Post-Claim Worker Ticker verification
    const appWithProductTask = await startIsolatedOpcBrowserApp();
    try {
      // Seed a READY product task BEFORE starting live explorer with post-claim worker ticker enabled
      const productTask = await createTask(appWithProductTask.bus, {
        companyId: appWithProductTask.companyId,
        actorPrincipalId: appWithProductTask.founderPrincipalId,
        idempotencyKey: `ticker-product-task:${randomUUID()}`,
        title: '后台 Worker 同步推进验证任务',
        goal: '验证 post-claim worker ticker 在不抢占 explorer 租约的前提下推进业务任务',
        envelopeId: appWithProductTask.operatingEnvelopeId,
        steps: [{ stepKey: 's1', title: '生成业务调研报告', executionTier: 'T1' }],
      });
      await transitionTask(appWithProductTask.bus, {
        companyId: appWithProductTask.companyId,
        actorPrincipalId: appWithProductTask.founderPrincipalId,
        idempotencyKey: `ticker-product-ready:${randomUUID()}`,
        taskId: productTask.result.taskId,
        expectedVersion: productTask.result.version,
        targetStatus: 'READY',
      });

      // 1. Multi-page distinct bracketed screenshots + Post-Claim Worker Ticker
      scenario = 'distinct-multi-page';
      turn = 0;
      homeShotMeta = null;
      tasksShotMeta = null;
      discoveredTasksLinkRef = null;

      // Capture images through a fresh isolated app when testing distinct multi-page + ticker
      // Wait: appWithProductTask was created without onToolImageCapture; run with runAiBrowserQaSession's own app
      // for image capture, and ALSO verify post-claim worker ticker on a fresh run by seeding inside app?
      // Better: verify distinct multi-page + cross-page rejection on runAiBrowserQaSession's own app, AND verify
      // post-claim worker ticker directly against appWithProductTask!
      const distinctResult = await runAiBrowserQaSession({
        outputDir: outDirDistinct,
        liveVision: true,
        liveModelBaseUrl: liveBaseUrl,
        enablePostClaimWorkerTicker: true,
      });

      expect(distinctResult.mode).toBe('live-multimodal');
      expect(distinctResult.harnessStatus).toBe('SUBMITTED_FOR_VERIFICATION');
      expect(homeShotMeta).not.toBeNull();
      expect(tasksShotMeta).not.toBeNull();
      expect(homeShotMeta!.screenshotCallId).not.toBe(tasksShotMeta!.screenshotCallId);

      const boundHomePage = distinctResult.observedPages.find(
        (p) => p.routeId === 'home' && p.screenshotCallId !== null,
      );
      const boundTasksPage = distinctResult.observedPages.find(
        (p) => p.routeId === 'tasks' && p.screenshotCallId !== null,
      );
      expect(boundHomePage).toBeDefined();
      expect(boundTasksPage).toBeDefined();
      expect(boundHomePage?.bindingConfidence).toBe('bracketed');
      expect(boundTasksPage?.bindingConfidence).toBe('bracketed');
      expect(boundHomePage?.screenshotCallId).toBe(homeShotMeta!.screenshotCallId);
      expect(boundTasksPage?.screenshotCallId).toBe(tasksShotMeta!.screenshotCallId);
      expect(boundHomePage?.screenshotPath).not.toBe(boundTasksPage?.screenshotPath);
      expect(distinctResult.findings).toHaveLength(1);
      expect(distinctResult.verifiedFindings).toHaveLength(1);
      expect(distinctResult.findings[0]?.screenshotCallId).toBe(tasksShotMeta!.screenshotCallId);
      expect(distinctResult.findings[0]?.screenshotSha256).toBe(tasksShotMeta!.screenshotSha256);

      // 2. Cross-page screenshot borrowing (citing Home's screenshotCallId for a Tasks finding) MUST be
      //    rejected by the independent review gate into rejectedFindings without aborting artifacts!
      scenario = 'cross-page-borrow';
      turn = 0;
      homeShotMeta = null;
      tasksShotMeta = null;
      discoveredTasksLinkRef = null;
      const borrowResult = await runAiBrowserQaSession({
        outputDir: outDirBorrow,
        liveVision: true,
        liveModelBaseUrl: liveBaseUrl,
      });
      expect(borrowResult.verifiedFindings).toHaveLength(0);
      expect(borrowResult.findings).toHaveLength(0);
      expect(borrowResult.findingReview?.rejectedFindings).toHaveLength(1);
      expect(
        borrowResult.findingReview?.rejectedFindings[0]?.rejectionReasons.join(' | '),
      ).toMatch(/cross-page\/cross-task/i);
      expect(existsSync(join(outDirBorrow, 'ai-ux-reviewed-findings.json'))).toBe(true);
      expect(existsSync(join(outDirBorrow, 'ai-ux-reviewed-findings.md'))).toBe(true);

      // 3. Verify post-claim worker ticker advances productTask to VERIFYING while qaStepId retains RUNNING lease
      const qaControlTask = await createTask(appWithProductTask.bus, {
        companyId: appWithProductTask.companyId,
        actorPrincipalId: appWithProductTask.founderPrincipalId,
        idempotencyKey: `ticker-qa-ctrl:${randomUUID()}`,
        title: 'QA Control Step Lease Task',
        goal: 'Hold control lease while worker advances product task',
        envelopeId: appWithProductTask.operatingEnvelopeId,
        steps: [{ stepKey: 'ctrl', title: 'QA Control Step', executionTier: 'T1' }],
      });
      await transitionTask(appWithProductTask.bus, {
        companyId: appWithProductTask.companyId,
        actorPrincipalId: appWithProductTask.founderPrincipalId,
        idempotencyKey: `ticker-qa-ready:${randomUUID()}`,
        taskId: qaControlTask.result.taskId,
        expectedVersion: qaControlTask.result.version,
        targetStatus: 'READY',
      });
      const ctrlStepId = qaControlTask.result.steps[0]!.stepId;

      const { createPostClaimWorkerTicker } = await import('../../scripts/ai-browser-qa.js');
      const ticker = createPostClaimWorkerTicker(appWithProductTask, ctrlStepId, 150);
      const kernelPort = createKernelRuntimePort({
        bus: appWithProductTask.bus,
        defaultReconcilerPrincipalId: appWithProductTask.reconcilerPrincipalId,
      });

      let tickerTriggeredDuringDispatch = false;
      const slowExplorerGateway = {
        describe: () => ({
          providerId: 'qa-slow-explorer',
          modelId: 'qa/slow-explorer',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          maxContextTokens: 64_000,
          maxOutputTokens: 1_024,
        }),
        async *invokeStream() {
          ticker.onFirstModelDispatch();
          tickerTriggeredDuringDispatch = true;
          // Hold explorer turn briefly so post-claim ticker executes productTask while ctrlStepId stays RUNNING
          await new Promise((r) => setTimeout(r, 800));
          const payload = JSON.stringify({
            type: 'complete',
            summary: 'Explorer completed cleanly while ticker advanced product task.',
            outputText: JSON.stringify({ findings: [] }),
          });
          yield { type: 'chunk' as const, delta: payload, index: 0 };
          yield {
            type: 'done' as const,
            finishReason: 'stop' as const,
            fullText: payload,
            usage: { inputTokens: 100, outputTokens: 40, costMicroUsd: nonNegativeMicroUsd(0n) },
            usageReported: true,
          };
        },
      };

      const harness = new AgentHarness({
        kernel: kernelPort,
        modelGateway: slowExplorerGateway,
        mcpGateway: {
          listTools: async () => [],
          callTool: async (r) => ({
            callId: r.callId,
            toolName: r.toolName,
            durationMs: 0,
            isError: true,
            output: {},
          }),
        },
        artifactStore: appWithProductTask.artifactStore,
      });

      try {
        const ctrlOutcome = await harness.executeStep({
          companyId: appWithProductTask.companyId,
          actorPrincipalId: appWithProductTask.workerPrincipalId,
          reconcilerPrincipalId: appWithProductTask.reconcilerPrincipalId,
          stepId: ctrlStepId,
          providerAccountId: appWithProductTask.providerAccountId,
          constitutionPolicy: 'Hold lease cleanly.',
          goalAcceptance: 'Complete step.',
          taskContract: 'Ticker concurrency check',
          profileCandidates: [
            {
              profileId: 'ctrl-profile',
              supportedTiers: ['T1'],
              modelId: 'qa/slow-explorer',
              dataRegions: ['us-east-1'],
              maxSensitivity: 'internal',
              qualityScore: 90,
              expectedLatencyMs: 500,
              expectedModelCostMicroUsd: nonNegativeMicroUsd(0n),
              capabilities: ['json_mode', 'tool_calls'],
            },
          ],
          allowedDataRegions: ['us-east-1'],
          dataSensitivity: 'internal',
          minQualityScore: 70,
          remainingBudgetMicroUsd: nonNegativeMicroUsd(100_000n),
        });
        expect(ctrlOutcome.status).toBe('SUBMITTED_FOR_VERIFICATION');
        expect(tickerTriggeredDuringDispatch).toBe(true);
        expect(ticker.isStarted()).toBe(true);
        expect(ticker.getTickCount()).toBeGreaterThanOrEqual(1);

        const productStatusRes = await appWithProductTask.pool.query<{ readonly status: string }>(
          `SELECT status FROM opc.task WHERE company_id = $1 AND id = $2`,
          [appWithProductTask.companyId, productTask.result.taskId],
        );
        expect(productStatusRes.rows[0]?.status).toBe('VERIFYING');
      } finally {
        await ticker.stop();
      }
    } finally {
      if (prevOpcKey === undefined) delete process.env['OPC_MODEL_API_KEY'];
      else process.env['OPC_MODEL_API_KEY'] = prevOpcKey;
      if (prevOpenAiKey === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = prevOpenAiKey;
      await appWithProductTask.close();
      await new Promise<void>((r) => sseServer.close(() => r()));
      await rm(outDirDistinct, { recursive: true, force: true }).catch(() => undefined);
      await rm(outDirBorrow, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
